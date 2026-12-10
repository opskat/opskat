package policy

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestValidatePermissionMode(t *testing.T) {
	for _, m := range []string{PermissionModeInherit, PermissionModeDefault, PermissionModeAssisted, PermissionModeAutopilot} {
		assert.NoError(t, ValidatePermissionMode(m), m)
	}
	assert.Error(t, ValidatePermissionMode("allow_all"))
	assert.Error(t, ValidatePermissionMode("Autopilot"))
}

func TestValidateAndNormalizeSessionPermissionMode(t *testing.T) {
	for _, m := range []string{SessionPermissionModeAsk, SessionPermissionModeAllowlist, SessionPermissionModeAssisted} {
		assert.NoError(t, ValidateSessionPermissionMode(m), m)
		assert.Equal(t, m, NormalizeSessionPermissionMode(m))
	}
	assert.Error(t, ValidateSessionPermissionMode(""))
	assert.Error(t, ValidateSessionPermissionMode("allow_all"))
	assert.Equal(t, SessionPermissionModeAllowlist, NormalizeSessionPermissionMode(""))
	assert.Equal(t, SessionPermissionModeAllowlist, NormalizeSessionPermissionMode("bogus"))
}

func TestEffectiveSessionPermissionMode(t *testing.T) {
	cases := []struct {
		name    string
		session string
		ceiling string
		want    string
	}{
		{"empty session defers to asset mode", "", PermissionModeDefault, ""},
		{"unset ceiling preserves ask", SessionPermissionModeAsk, PermissionModeInherit, SessionPermissionModeAsk},
		{"unset ceiling preserves allowlist", SessionPermissionModeAllowlist, PermissionModeInherit, SessionPermissionModeAllowlist},
		{"unset ceiling preserves assisted", SessionPermissionModeAssisted, PermissionModeInherit, SessionPermissionModeAssisted},
		{"default ceiling allows ask", SessionPermissionModeAsk, PermissionModeDefault, SessionPermissionModeAsk},
		{"default ceiling keeps allowlist", SessionPermissionModeAllowlist, PermissionModeDefault, SessionPermissionModeAllowlist},
		{"default ceiling caps assisted to allowlist", SessionPermissionModeAssisted, PermissionModeDefault, SessionPermissionModeAllowlist},
		{"assisted ceiling allows ask", SessionPermissionModeAsk, PermissionModeAssisted, SessionPermissionModeAsk},
		{"assisted ceiling allows allowlist", SessionPermissionModeAllowlist, PermissionModeAssisted, SessionPermissionModeAllowlist},
		{"assisted ceiling allows assisted", SessionPermissionModeAssisted, PermissionModeAssisted, SessionPermissionModeAssisted},
		{"autopilot ceiling keeps ask", SessionPermissionModeAsk, PermissionModeAutopilot, SessionPermissionModeAsk},
		{"autopilot ceiling keeps allowlist", SessionPermissionModeAllowlist, PermissionModeAutopilot, SessionPermissionModeAllowlist},
		{"autopilot ceiling keeps autopilot review on assisted", SessionPermissionModeAssisted, PermissionModeAutopilot, PermissionModeAutopilot},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, EffectiveSessionPermissionMode(tc.session, tc.ceiling))
		})
	}
}
