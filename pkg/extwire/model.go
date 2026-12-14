package extwire

import (
	"fmt"
	"strconv"
	"strings"
)

// FormatModel is the format of a settings field whose value is one of the
// models the user configured under Settings › AI, as a ModelRef's String: the
// settings form offers those models to choose from, and the extension passes
// the value on to the host's model call (opskat.CallModel), which needs
// permissions.ai.
const FormatModel = "model"

// ModelRef names one model the user configured: the AI provider's ID and the
// model's ID under that provider. Written as "<provider ID>:<model ID>"; the
// model ID is what the provider calls it, a ":" in it included.
type ModelRef struct {
	ProviderID int64
	Model      string
}

// String writes the ref as a format:"model" field holds it.
func (r ModelRef) String() string {
	return strconv.FormatInt(r.ProviderID, 10) + ":" + r.Model
}

// ParseModelRef reads a format:"model" field's value. A value naming no model —
// empty, without a provider or a model, or a provider ID that is not a positive
// decimal number as String writes it — is an error.
func ParseModelRef(value string) (ModelRef, error) {
	provider, model, ok := strings.Cut(value, ":")
	if !ok || model == "" {
		return ModelRef{}, fmt.Errorf("model %q: want \"<provider ID>:<model ID>\"", value)
	}
	id, err := strconv.ParseInt(provider, 10, 64)
	if err != nil || id <= 0 || strconv.FormatInt(id, 10) != provider {
		return ModelRef{}, fmt.Errorf("model %q: the provider ID %q is not a positive number", value, provider)
	}
	return ModelRef{ProviderID: id, Model: model}, nil
}
