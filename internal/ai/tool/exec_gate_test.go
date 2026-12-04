package tool

import (
	"context"
	"testing"
)

// DocGate 只有一条契约：某个会话是否已经看过某个类型的帮助文档。未标记、标记后
// 可见、按类型隔离、按会话隔离、Reset 清空，都落在这同一条契约上，只是参数不同，
// 合成一张表。
func TestDocGateTracksDocumentedTypesPerConversation(t *testing.T) {
	type mark struct {
		conv int64
		typ  string
	}
	cases := []struct {
		name   string
		marks  []mark
		reset  []int64
		conv   int64
		typ    string
		expect bool
	}{
		{"unmarked type is not documented", nil, nil, 1, "redis", false},
		{"marked type is documented", []mark{{1, "redis"}}, nil, 1, "redis", true},
		{"marking redis must not document database", []mark{{1, "redis"}}, nil, 1, "database", false},
		{"marking conversation 1 must not document conversation 2", []mark{{1, "redis"}}, nil, 2, "redis", false},
		{"Reset must clear the conversation", []mark{{1, "redis"}}, []int64{1}, 1, "redis", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			g := NewDocGate()
			for _, m := range c.marks {
				g.MarkDocumented(m.conv, m.typ)
			}
			for _, conv := range c.reset {
				g.Reset(conv)
			}
			if got := g.IsDocumented(c.conv, c.typ); got != c.expect {
				t.Fatalf("IsDocumented(%d, %q) = %v, want %v", c.conv, c.typ, got, c.expect)
			}
		})
	}
}

// GetDocGate returns nil when ctx carries no injected gate — there is no process-wide
// default. There used to be one (a package-level singleton every conversation shared),
// but it made GetDocGate's result depend on which test/conversation happened to run
// first: two tests using bare context.Background() would silently read and write the
// same gate, so `go test -shuffle=on` failed 5 of 6 runs depending on ordering. Callers
// must treat nil as "allow" — DocGate is a guidance mechanism, not the security
// boundary; the permission check is. Production injects a per-conversation gate via
// WithDocGate on each Send (internal/app/ai); callers without one — opsctl, tests — get
// no gating at all, which is safe precisely because it is not the boundary.
//
// Callers must also be able to explicitly opt out of gating (e.g. a call site that wants
// no guidance behavior) by injecting a nil gate; GetDocGate must return that nil rather
// than treating "found a nil value" differently from "found nothing" — both mean allow.
func TestGetDocGateReadsOnlyTheInjectedGate(t *testing.T) {
	t.Run("no injected gate returns nil", func(t *testing.T) {
		if got := GetDocGate(context.Background()); got != nil {
			t.Fatalf("GetDocGate must return nil when ctx has no injected gate, got %v", got)
		}
	})

	t.Run("injected gate is returned", func(t *testing.T) {
		injected := NewDocGate()
		ctx := WithDocGate(context.Background(), injected)
		if got := GetDocGate(ctx); got != injected {
			t.Fatal("GetDocGate must return the ctx-injected gate")
		}
	})

	t.Run("explicitly injected nil is respected", func(t *testing.T) {
		ctx := WithDocGate(context.Background(), nil)
		if got := GetDocGate(ctx); got != nil {
			t.Fatal("GetDocGate must return nil for an explicitly injected nil gate")
		}
	})
}
