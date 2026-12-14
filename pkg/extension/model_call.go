package extension

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"
)

// ModelCaller makes the model calls of extensions declaring permissions.ai
// (host call ai.complete): one non-streaming completion without tools, with the
// saved configuration of the provider the request names — its decrypted key,
// headers and the app's network proxy, none of which reach the extension. The
// host's extension management implements it (DefaultHostConfig.Models); the
// runtime only admits the call.
type ModelCaller interface {
	// CallModel calls the model req names for extension and answers its text.
	// Every failure is an answer carrying its Reason — the names the command
	// review's failures use (extwire.ReviewReason*: not_configured,
	// invalid_api_key, timeout, unavailable) so a reviewer can report it as it is —
	// never a failed host call. It runs under ctx, the extension call's: canceling
	// or timing out that call cancels the model request.
	CallModel(ctx context.Context, extension string, req ModelRequest) ModelAnswer
}

// ModelRequest is one model call, as the guest sends it (opskat.CallModel).
type ModelRequest struct {
	// Model names the model as a format:"model" settings field holds it
	// ("<provider ID>:<model ID>", extwire.ModelRef); the caller answers
	// not_configured for one naming no configured model, empty included.
	Model string `json:"model"`
	// System is the system prompt; User the one user message, never empty.
	System string `json:"system"`
	User   string `json:"user"`
	// ReasoningEffort is "" (off), "low", "medium" or "high"; the caller maps it
	// onto the provider's protocol.
	ReasoningEffort string `json:"reasoningEffort"`
	// MaxTokens caps the answer's output tokens; 0 or one above the host's own
	// limit leaves the host's limit.
	MaxTokens int `json:"maxTokens"`
}

// ModelAnswer is a model call's answer: the model's text, or the Reason there is
// none.
type ModelAnswer struct {
	Text   string `json:"text,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// modelReasoningEfforts are the reasoning efforts a guest may ask for.
var modelReasoningEfforts = []string{"", "low", "medium", "high"}

// validate refuses a request no model call could serve as the guest meant it.
func (r ModelRequest) validate() error {
	switch {
	case r.User == "":
		return errors.New("model call: user is required")
	case !slices.Contains(modelReasoningEfforts, r.ReasoningEffort):
		return fmt.Errorf("model call: reasoningEffort %q is not one of \"\" (off), low, medium, high", r.ReasoningEffort)
	case r.MaxTokens < 0:
		return fmt.Errorf("model call: maxTokens %d is negative", r.MaxTokens)
	}
	return nil
}

// modelSource is an inner provider that makes model calls (DefaultHostProvider,
// through its ModelCaller).
type modelSource interface {
	callModel(ctx context.Context, extension string, req ModelRequest) (ModelAnswer, error)
}

func (h *DefaultHostProvider) callModel(ctx context.Context, extension string, req ModelRequest) (ModelAnswer, error) {
	if h.cfg.Models == nil {
		return ModelAnswer{}, errors.New("model call refused: this host has no model caller")
	}
	return h.cfg.Models.CallModel(ctx, extension, req), nil
}

// callModel answers ai.complete: only an extension declaring permissions.ai gets
// its call to the inner provider's model caller. A refusal is logged naming the
// extension and the model it asked for, never the prompts.
func (c *capHost) callModel(ctx context.Context, inv *invocation, req ModelRequest) (ModelAnswer, error) {
	var refused error
	src, ok := c.HostProvider.(modelSource)
	switch {
	case !c.manifest.Permissions.AI:
		refused = fmt.Errorf("model call refused: extension %q does not declare permissions.ai", c.manifest.Name)
	case !ok:
		refused = errors.New("model call refused: this host makes no model calls")
	}
	if refused != nil {
		logger.Ctx(ctx).Warn("extension model call refused",
			append(c.callFields(inv, nil), zap.String("model", req.Model), zap.Error(refused))...)
		return ModelAnswer{}, refused
	}
	return src.callModel(ctx, c.manifest.Name, req)
}
