package extwire

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// A format:"model" setting holds one model as "<provider ID>:<model ID>". The
// provider ID is a number and the model ID whatever the provider calls it — a
// ":" or "/" in it included — so the value splits at its first ":" only.
func TestModelRefRoundTrips(t *testing.T) {
	for value, want := range map[string]ModelRef{
		"3:gpt-4o":                   {ProviderID: 3, Model: "gpt-4o"},
		"12:openrouter/openai/gpt-5": {ProviderID: 12, Model: "openrouter/openai/gpt-5"},
		"7:qwen2.5:7b":               {ProviderID: 7, Model: "qwen2.5:7b"},
	} {
		ref, err := ParseModelRef(value)
		require.NoError(t, err, value)
		assert.Equal(t, want, ref)
		assert.Equal(t, value, ref.String())
	}
}

// A value naming no model — empty, no provider, no model, a provider that is not
// a positive decimal number as String writes one — is refused, never read as
// some model.
func TestParseModelRefRefusesAValueNamingNoModel(t *testing.T) {
	for _, value := range []string{"", "gpt-4o", ":gpt-4o", "3:", "0:gpt-4o", "-1:gpt-4o", "x:gpt-4o", "03:gpt-4o", "+3:gpt-4o", " 3:gpt-4o"} {
		_, err := ParseModelRef(value)
		assert.Error(t, err, "%q", value)
	}
}
