package opskat

// Reasoning efforts a model call may ask for (ModelRequest.ReasoningEffort); the
// host maps each onto the chosen provider's protocol.
const (
	ReasoningOff    = ""
	ReasoningLow    = "low"
	ReasoningMedium = "medium"
	ReasoningHigh   = "high"
)

// ModelRequest is one model call: a single non-streaming completion without
// tools.
type ModelRequest struct {
	// Model is the model to call, as a settings field tagged format:"model"
	// holds the user's choice ("<provider ID>:<model ID>", extwire.ModelRef) —
	// pass that value on as it is. One naming no model the user configured,
	// empty included, is answered with Reason "not_configured".
	Model string `json:"model"`
	// System is the system prompt, User the one user message (required).
	System string `json:"system"`
	User   string `json:"user"`
	// ReasoningEffort is one of the Reasoning* constants; ReasoningOff by default.
	ReasoningEffort string `json:"reasoningEffort"`
	// MaxTokens caps the answer's output tokens. The host has its own limit,
	// which applies when this is 0 or larger.
	MaxTokens int `json:"maxTokens"`
}

// ModelAnswer is a model call's answer: the model's text, or the Reason there is
// none — one of the names the command review's failures use (extwire.ReviewReason*):
// "not_configured" (no model chosen, or it was deleted), "invalid_api_key" (the
// provider refused its key), "timeout", or "unavailable" (any other failure).
type ModelAnswer struct {
	Text   string `json:"text,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// CallModel asks the host (host call ai.complete) to call a model the user
// configured under Settings › AI with the provider's saved configuration; the
// extension gets the answer and never the provider's key, address or headers,
// and the call counts towards that provider's usage. Only an extension whose
// manifest declares permissions.ai (hostABI 1.2 or later) may call it; otherwise,
// or for a malformed request, it returns an error. The model request runs under
// the extension call: canceling the call cancels it. In tests, WithModel stands
// in for the model.
func CallModel(req ModelRequest) (ModelAnswer, error) {
	return hostCallModel(req)
}
