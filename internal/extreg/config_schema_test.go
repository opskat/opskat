package extreg

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestEndpointFieldsFromSchema(t *testing.T) {
	schema := map[string]any{"properties": map[string]any{
		"z":    map[string]any{"format": "endpoint"},
		"a":    map[string]any{"format": "endpoint"},
		"pass": map[string]any{"format": "password"},
		"name": map[string]any{"type": "string"},
	}}
	assert.Equal(t, []string{"a", "z"}, EndpointFieldsFromSchema(schema))
	assert.Empty(t, EndpointFieldsFromSchema(nil))
}

// A format:"model" field holds a model ref as a string: the host reads it with
// ParseModelRef, so a schema declaring it on another type is refused.
func TestCheckConfigSchemaConstrainsModelFormatToStrings(t *testing.T) {
	model := func(typ any) map[string]any {
		prop := map[string]any{"format": "model"}
		if typ != nil {
			prop["type"] = typ
		}
		return map[string]any{"properties": map[string]any{"judge": prop}}
	}
	assert.NoError(t, CheckConfigSchema(model("string"), nil))
	assert.NoError(t, CheckConfigSchema(model(nil), nil))
	assert.EqualError(t, CheckConfigSchema(model("integer"), nil),
		`configSchema.properties.judge: format "model" is only for a string field, not "integer"`)
	assert.Equal(t, []string{"judge"}, ModelFieldsFromSchema(model("string")))
}
