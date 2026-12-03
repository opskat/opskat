package system

import (
	"context"
	"testing"
)

func TestActivateWindowRestoresMinimisedWindowBeforeShowing(t *testing.T) {
	for _, tc := range []struct {
		name      string
		minimized bool
		want      []string
	}{
		{name: "already visible", minimized: false, want: []string{"isMinimised", "show", "top", "notTop"}},
		{name: "minimized", minimized: true, want: []string{"isMinimised", "unminimise", "show", "top", "notTop"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			orig := windowOps
			t.Cleanup(func() { windowOps = orig })

			var calls []string
			windowOps = windowRuntimeOps{
				IsMinimised: func(context.Context) bool {
					calls = append(calls, "isMinimised")
					return tc.minimized
				},
				Unminimise: func(context.Context) {
					calls = append(calls, "unminimise")
				},
				Show: func(context.Context) {
					calls = append(calls, "show")
				},
				SetAlwaysOnTop: func(_ context.Context, onTop bool) {
					if onTop {
						calls = append(calls, "top")
						return
					}
					calls = append(calls, "notTop")
				},
			}

			s := New(context.Background(), SkillContent{})
			s.ctx = context.Background()
			s.ActivateWindow()

			if !equalStringSlices(calls, tc.want) {
				t.Fatalf("calls = %v, want %v", calls, tc.want)
			}
		})
	}
}

func equalStringSlices(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}
