package extension

import (
	"context"
	"os"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo"
	"github.com/opskat/opskat/internal/repository/ai_provider_repo/mock_ai_provider_repo"
	"github.com/opskat/opskat/internal/service/command_review_svc"
	"github.com/opskat/opskat/internal/service/command_review_svc/builtinllm"
	"github.com/opskat/opskat/internal/service/command_review_svc/reviewerreg"
	"github.com/opskat/opskat/internal/service/extension_svc"
	"github.com/opskat/opskat/pkg/extension"
	"github.com/opskat/opskat/pkg/extension/extensiontest"
	"github.com/opskat/opskat/pkg/extmanifest"
	"github.com/opskat/opskat/pkg/extwire"
)

func TestCheckSelectableReviewer(t *testing.T) {
	reviewers := []command_review_svc.ReviewerInfo{
		{Name: "ok", Usable: true, Signed: true},
		{Name: "unsigned", Usable: true},
		{Name: "tampered", Reason: reviewerreg.UnusableDigestMismatch},
	}
	assert.NoError(t, checkSelectableReviewer(reviewers, "ok"))
	assert.NoError(t, checkSelectableReviewer(reviewers, "unsigned"))
	assert.Error(t, checkSelectableReviewer(reviewers, "tampered"))
	assert.Error(t, checkSelectableReviewer(reviewers, "missing"))
}

// loadConfigOnce loads the app config once per test binary (bootstrap.LoadConfig
// runs once per process) into a directory that outlives every test.
var loadConfigOnce sync.Once

func newReviewBindings(t *testing.T) *Extension {
	t.Helper()
	loadConfigOnce.Do(func() {
		dir, err := os.MkdirTemp("", "opskat-review-bindings-*")
		require.NoError(t, err)
		_, err = bootstrap.LoadConfig(dir)
		require.NoError(t, err)
	})
	// The install facts are extension management's; these tests stand in a local
	// install whose package still matches — usable, unsigned, on this (non-release) build.
	reviewerreg.Default().SetProvenance(func(context.Context, string) (extension_svc.Provenance, error) {
		return extension_svc.Provenance{Recorded: true, Source: extension_svc.InstallOriginLocal, PackageSHA256: "sum", DigestMatches: true}, nil
	})
	t.Cleanup(func() { reviewerreg.Default().SetProvenance(nil) })

	ctrl := gomock.NewController(t)
	mockProviderRepo := mock_ai_provider_repo.NewMockAIProviderRepo(ctrl)
	mockProviderRepo.EXPECT().GetActive(gomock.Any()).Return(nil, gorm.ErrRecordNotFound).AnyTimes()
	mockProviderRepo.EXPECT().List(gomock.Any()).Return(nil, nil).AnyTimes()
	mockProviderRepo.EXPECT().Find(gomock.Any(), gomock.Any()).Return(nil, gorm.ErrRecordNotFound).AnyTimes()
	origProviderRepo := ai_provider_repo.AIProvider()
	ai_provider_repo.RegisterAIProvider(mockProviderRepo)
	t.Cleanup(func() { ai_provider_repo.RegisterAIProvider(origProviderRepo) })

	cfg := bootstrap.GetConfig()
	cfg.CommandReviewExtension = ""
	cfg.CommandReviewProviderID = 0
	cfg.CommandReviewModel = ""
	cfg.CommandReviewReasoningEffort = ""
	require.NoError(t, bootstrap.SaveConfig(cfg))
	return &Extension{ctx: context.Background(), lang: fixedLang("zh-CN")}
}

// 没有审核扩展也没有配置 AI 供应商时：内置审核器 builtin:llm 自动成为候选与当前在用审核器（状态 not_configured）；
// 选用或测试不存在的扩展名仍报不可用。
func TestCommandReviewBindingsWithNoReviewer(t *testing.T) {
	e := newReviewBindings(t)

	st, err := e.GetCommandReviewState()
	require.NoError(t, err)
	require.Len(t, st.Reviewers, 1)
	assert.Equal(t, builtinllm.Name, st.Reviewers[0].Name)
	assert.True(t, st.Reviewers[0].Usable)
	assert.Equal(t, builtinllm.Name, st.Active)
	assert.Equal(t, aictx.ReviewReasonNotConfigured, st.Problem)

	assert.ErrorContains(t, e.SetCommandReviewer("jev-command-review"), "jev-command-review")

	r, err := e.TestCommandReviewer("jev-command-review")
	require.NoError(t, err)
	assert.Equal(t, aictx.ReviewFail, r.Outcome)
	assert.Equal(t, aictx.ReviewReasonReviewerUnavailable, r.Reason)
	assert.Equal(t, "jev-command-review", r.Extension)

	builtinRes, err := e.TestCommandReviewer(builtinllm.Name)
	require.NoError(t, err)
	assert.Equal(t, aictx.ReviewFail, builtinRes.Outcome)
	assert.Equal(t, aictx.ReviewReasonNotConfigured, builtinRes.Reason)
	assert.Equal(t, builtinllm.Name, builtinRes.Extension)
}

type runningView struct{ extension.ExtensionView }

func (runningView) Plugin() *extension.Plugin { return &extension.Plugin{} }

// attachReviewer attaches extension name, contributing a reviewer, to the
// process's reviewer registry — what loading it does — until the test ends.
func attachReviewer(t *testing.T, name string) {
	t.Helper()
	attachReviewerWith(t, name, nil)
}

// attachReviewerWith is attachReviewer for a reviewer declaring settings (nil: none).
func attachReviewerWith(t *testing.T, name string, settings *extwire.Settings) {
	t.Helper()
	contract := extmanifest.Manifest{Name: name, Version: "0.3.0"}
	contract.Contributes.CommandReviewer = true
	contributes := map[string]any{
		extwire.KeyTools: []extwire.Tool{{Name: "review", HostOnly: true, Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"assetType": map[string]any{"type": "string"}, "command": map[string]any{"type": "string"}, "syntax": map[string]any{"type": "string"},
			},
			"required": []any{"assetType", "command", "syntax"},
		}}},
		extwire.KeyCommandReviewer: extwire.CommandReviewer{Tool: "review", MaxCommandLen: 100,
			Questions: []extwire.ReviewQuestion{{ID: "destructive", Names: map[string]string{"en": "destructive"}}}},
	}
	if settings != nil {
		contributes[extwire.KeySettings] = settings
	}
	m := extensiontest.Described(contract, extensiontest.Describe{
		I18n:        extension.ManifestI18n{DisplayName: "displayName"},
		Contributes: contributes,
	})
	v := (&extension.ManifestInfo{Name: name, Manifest: m, Locales: map[string]map[string]string{
		"zh-cn": {"displayName": name + " 审核"},
	}}).View()
	registry := extension.NewContributionRegistry(reviewerreg.Default().Point(), extensiontestPass(extwire.KeyTools), extension_svc.SettingsPoint())
	require.NoError(t, registry.Attach(runningView{v}))
	t.Cleanup(func() { registry.Revoke(name) })
}

type extensiontestPass string

func (p extensiontestPass) Key() string                                  { return string(p) }
func (extensiontestPass) Check(extension.ExtensionView) error            { return nil }
func (extensiontestPass) Attach(extension.ExtensionView) (func(), error) { return func() {}, nil }

// The settings page reads and selects over the reviewer registry: an attached
// candidate is listed (display name in the app's language) and in use; selecting
// it saves the choice, selecting a name that is no candidate is refused.
func TestCommandReviewBindingsOverTheRegistry(t *testing.T) {
	e := newReviewBindings(t)
	attachReviewer(t, "alpha")

	st, err := e.GetCommandReviewState()
	require.NoError(t, err)
	require.Len(t, st.Reviewers, 2)
	assert.Equal(t, builtinllm.Name, st.Reviewers[0].Name)
	assert.Equal(t, command_review_svc.ReviewerInfo{Name: "alpha", DisplayName: "alpha 审核", Version: "0.3.0", Usable: true,
		Questions: []command_review_svc.Question{{ID: "destructive", Names: map[string]string{"en": "destructive"}}}}, st.Reviewers[1])
	assert.Equal(t, "alpha", st.Active)
	assert.Empty(t, st.Problem)

	attachReviewer(t, "beta")
	st, err = e.GetCommandReviewState()
	require.NoError(t, err)
	assert.Equal(t, builtinllm.Name, st.Active, "multiple extensions without selection fall back to builtin:llm")
	assert.Equal(t, aictx.ReviewReasonNotConfigured, st.Problem)

	require.NoError(t, e.SetCommandReviewer("beta"))
	assert.Equal(t, "beta", bootstrap.GetConfig().CommandReviewExtension)
	st, err = e.GetCommandReviewState()
	require.NoError(t, err)
	assert.Equal(t, "beta", st.Selected)
	assert.Equal(t, "beta", st.Active)

	require.NoError(t, e.SetCommandReviewer(builtinllm.Name))
	assert.Equal(t, builtinllm.Name, bootstrap.GetConfig().CommandReviewExtension)
	st, err = e.GetCommandReviewState()
	require.NoError(t, err)
	assert.Equal(t, builtinllm.Name, st.Selected)
	assert.Equal(t, builtinllm.Name, st.Active)

	assert.ErrorContains(t, e.SetCommandReviewer("gamma"), "gamma")
	assert.Equal(t, builtinllm.Name, bootstrap.GetConfig().CommandReviewExtension, "a refused selection keeps the old one")
}

// A reviewer whose required settings are not all filled in is still the one in
// use, reported as not configured; the settings page's test answers
// not_configured instead of calling it.
func TestCommandReviewBindingsWithAnUnconfiguredReviewer(t *testing.T) {
	e := newReviewBindings(t)
	reviewerreg.Default().SetSettingsHasher(func(context.Context, string) (string, error) { return "h", nil })
	t.Cleanup(func() { reviewerreg.Default().SetSettingsHasher(nil) })
	reviewerreg.Default().SetSettingsReader(func(context.Context, string) (*extwire.SettingsView, error) {
		return &extwire.SettingsView{Values: map[string]any{}, Secrets: map[string]bool{"apiKey": false}}, nil
	})
	t.Cleanup(func() { reviewerreg.Default().SetSettingsReader(nil) })
	attachReviewerWith(t, "alpha", &extwire.Settings{ConfigSchema: map[string]any{
		"type":       "object",
		"properties": map[string]any{"apiKey": map[string]any{"type": "string", "format": "password"}},
		"required":   []any{"apiKey"},
	}})

	st, err := e.GetCommandReviewState()
	require.NoError(t, err)
	assert.Equal(t, "alpha", st.Active)
	assert.Equal(t, aictx.ReviewReasonNotConfigured, st.Problem)

	r, err := e.TestCommandReviewer("alpha")
	require.NoError(t, err)
	assert.Equal(t, aictx.ReviewFail, r.Outcome)
	assert.Equal(t, aictx.ReviewReasonNotConfigured, r.Reason)
	assert.Equal(t, "alpha", r.Extension)
}
