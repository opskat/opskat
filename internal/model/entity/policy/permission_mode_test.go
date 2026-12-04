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
	for _, m := range []string{SessionPermissionModeAsk, SessionPermissionModeReadOnly, SessionPermissionModeAssisted, SessionPermissionModeAuto} {
		assert.NoError(t, ValidateSessionPermissionMode(m), m)
		assert.Equal(t, m, NormalizeSessionPermissionMode(m))
	}
	assert.Error(t, ValidateSessionPermissionMode(""))
	assert.Error(t, ValidateSessionPermissionMode("allow_all"))
	assert.Equal(t, SessionPermissionModeReadOnly, NormalizeSessionPermissionMode(""))
	assert.Equal(t, SessionPermissionModeReadOnly, NormalizeSessionPermissionMode("bogus"))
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
		{"unset ceiling preserves read_only", SessionPermissionModeReadOnly, PermissionModeInherit, SessionPermissionModeReadOnly},
		{"unset ceiling preserves assisted", SessionPermissionModeAssisted, PermissionModeInherit, SessionPermissionModeAssisted},
		{"unset ceiling preserves auto", SessionPermissionModeAuto, PermissionModeInherit, SessionPermissionModeAuto},
		{"default ceiling allows ask", SessionPermissionModeAsk, PermissionModeDefault, SessionPermissionModeAsk},
		{"default ceiling keeps read_only", SessionPermissionModeReadOnly, PermissionModeDefault, SessionPermissionModeReadOnly},
		{"default ceiling caps assisted to read_only", SessionPermissionModeAssisted, PermissionModeDefault, SessionPermissionModeReadOnly},
		{"default ceiling caps auto to read_only", SessionPermissionModeAuto, PermissionModeDefault, SessionPermissionModeReadOnly},
		{"assisted ceiling allows ask", SessionPermissionModeAsk, PermissionModeAssisted, SessionPermissionModeAsk},
		{"assisted ceiling allows read_only", SessionPermissionModeReadOnly, PermissionModeAssisted, SessionPermissionModeReadOnly},
		{"assisted ceiling allows assisted", SessionPermissionModeAssisted, PermissionModeAssisted, SessionPermissionModeAssisted},
		{"assisted ceiling caps auto to assisted", SessionPermissionModeAuto, PermissionModeAssisted, SessionPermissionModeAssisted},
		{"autopilot ceiling keeps ask", SessionPermissionModeAsk, PermissionModeAutopilot, SessionPermissionModeAsk},
		{"autopilot ceiling keeps read_only", SessionPermissionModeReadOnly, PermissionModeAutopilot, SessionPermissionModeReadOnly},
		{"autopilot ceiling keeps autopilot review on assisted", SessionPermissionModeAssisted, PermissionModeAutopilot, PermissionModeAutopilot},
		{"autopilot ceiling keeps autopilot review on auto", SessionPermissionModeAuto, PermissionModeAutopilot, PermissionModeAutopilot},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, EffectiveSessionPermissionMode(tc.session, tc.ceiling))
		})
	}
}
