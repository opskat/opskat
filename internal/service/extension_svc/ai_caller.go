package extension_svc

import (
	"context"
	"errors"
	"net/http"
	"time"

	cagoProvider "github.com/cago-frame/agents/provider"
	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/service/ai_provider_svc"
	"github.com/opskat/opskat/pkg/extension"
	"github.com/opskat/opskat/pkg/extwire"
)

// modelCallMaxTokens is the host's cap on the output tokens of an extension's
// model call: an extension asking for more gets this. It is the room the command
// review's verdict (one short JSON object) needed with reasoning on.
const modelCallMaxTokens = 1024

// modelCaller makes the model calls of extensions with permissions.ai
// (extension.ModelCaller) with the providers saved under Settings › AI.
type modelCaller struct{}

var _ extension.ModelCaller = modelCaller{}

// CallModel resolves req.Model to a configured provider and model, calls it with
// the provider's saved configuration (decrypted key, extra headers, the app's
// network proxy; runner.BuildProvider) and answers its text — or the reason it
// has none. One log line per call names the extension, provider, model, duration
// and outcome, never the prompts or the answer.
func (modelCaller) CallModel(ctx context.Context, extName string, req extension.ModelRequest) extension.ModelAnswer {
	start := time.Now()
	ref, refErr := extwire.ParseModelRef(req.Model)
	ans, err := callModel(ctx, ref, refErr, req)

	outcome := "ok"
	if ans.Reason != "" {
		outcome = ans.Reason
	}
	fields := []zap.Field{
		zap.String("extension", extName),
		zap.Int64("provider_id", ref.ProviderID),
		zap.String("model", ref.Model),
		zap.Duration("duration", time.Since(start)),
		zap.String("outcome", outcome),
	}
	if err != nil {
		fields = append(fields, zap.Error(err))
	}
	if ans.Reason == "" {
		logger.Ctx(ctx).Info("extension model call", fields...)
	} else {
		logger.Ctx(ctx).Warn("extension model call failed", fields...)
	}
	return ans
}

func callModel(ctx context.Context, ref extwire.ModelRef, refErr error, req extension.ModelRequest) (extension.ModelAnswer, error) {
	if refErr != nil {
		return extension.ModelAnswer{Reason: extwire.ReviewReasonNotConfigured}, refErr
	}
	p, err := ai_provider_svc.ResolveModelRef(ctx, ref)
	if errors.Is(err, ai_provider_svc.ErrModelNotFound) {
		return extension.ModelAnswer{Reason: extwire.ReviewReasonNotConfigured}, err
	}
	if err != nil {
		return extension.ModelAnswer{Reason: extwire.ReviewReasonUnavailable}, err
	}
	apiKey, err := ai_provider_svc.AIProvider().DecryptAPIKey(p)
	if err != nil {
		return extension.ModelAnswer{Reason: extwire.ReviewReasonUnavailable}, err
	}
	prov, err := runner.BuildProvider(runner.ProviderOptions{Entity: p, APIKey: apiKey})
	if err != nil {
		return extension.ModelAnswer{Reason: extwire.ReviewReasonNotConfigured}, err
	}

	maxTokens := modelCallMaxTokens
	if req.MaxTokens > 0 && req.MaxTokens < maxTokens {
		maxTokens = req.MaxTokens
	}
	var thinking *cagoProvider.ThinkingConfig
	if effort := runner.NormalizeReasoningEffort(p.Type, req.ReasoningEffort); effort != "" {
		thinking = &cagoProvider.ThinkingConfig{Effort: cagoProvider.ThinkingEffort(effort)}
	}
	// System is optional: an empty one is left out rather than sent as a system
	// message without content, which OpenAI-compatible services refuse.
	var msgs []cagoProvider.Message
	if req.System != "" {
		msgs = append(msgs, cagoProvider.Message{Role: cagoProvider.RoleSystem, Content: req.System})
	}
	msgs = append(msgs, cagoProvider.Message{Role: cagoProvider.RoleUser, Content: req.User})
	resp, err := prov.ChatCompletion(ctx, &cagoProvider.CompletionRequest{
		Model:     ref.Model,
		Messages:  msgs,
		MaxTokens: &maxTokens,
		Thinking:  thinking,
	})
	if err != nil {
		return extension.ModelAnswer{Reason: failureReason(err)}, err
	}
	return extension.ModelAnswer{Text: resp.Content}, nil
}

// failureReason names why a provider call failed, as the command review does:
// a refused key, a missed deadline, or anything else the service could not do.
func failureReason(err error) string {
	var provErr *cagoProvider.ProviderError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return extwire.ReviewReasonTimeout
	case errors.As(err, &provErr) &&
		(provErr.StatusCode == http.StatusUnauthorized || provErr.StatusCode == http.StatusForbidden):
		return extwire.ReviewReasonInvalidAPIKey
	default:
		return extwire.ReviewReasonUnavailable
	}
}
