package extension

import (
	"context"
	"sync"
	"testing"

	. "github.com/smartystreets/goconvey/convey"

	"github.com/opskat/opskat/pkg/extmanifest"
)

// fakeModels stands in for the host's model caller: it records each call and
// answers what answer gives.
type fakeModels struct {
	mu     sync.Mutex
	calls  []fakeModelCall
	answer func(ctx context.Context, req ModelRequest) ModelAnswer
}

type fakeModelCall struct {
	Extension string
	Request   ModelRequest
}

func (f *fakeModels) CallModel(ctx context.Context, extension string, req ModelRequest) ModelAnswer {
	f.mu.Lock()
	f.calls = append(f.calls, fakeModelCall{Extension: extension, Request: req})
	f.mu.Unlock()
	return f.answer(ctx, req)
}

func (f *fakeModels) called() []fakeModelCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]fakeModelCall(nil), f.calls...)
}

func answering(text string) *fakeModels {
	return &fakeModels{answer: func(context.Context, ModelRequest) ModelAnswer { return ModelAnswer{Text: text} }}
}

// ai.complete hands one model call to the host's model caller — only for an
// extension declaring permissions.ai, and with nothing but the answer coming
// back: the text, or the reason it has none.
func TestHostOpAIComplete(t *testing.T) {
	Convey("Given the capability layer over a host with a model caller", t, func() {
		manifest := &Manifest{Manifest: extmanifest.Manifest{Name: "reviewer", Version: "1.0.0", HostABI: extmanifest.AIHostABI}}
		models := answering("pass")
		host := NewCapabilityHost(NewDefaultHostProvider(DefaultHostConfig{Models: models}), manifest, "/tmp/ext")
		ask := func(ctx context.Context, params string) ([]byte, error) {
			return hostCall(withInvocation(ctx, newInvocation("t#1", nil)), host,
				[]byte(`{"op":"ai.complete","params":`+params+`}`))
		}
		request := `{"model":"3:gpt-4o","system":"judge","user":"rm -rf /","reasoningEffort":"low","maxTokens":512}`

		Convey("an extension not declaring permissions.ai is refused naming it, and no model is called", func() {
			_, err := ask(context.Background(), request)
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "permissions.ai")
			So(models.called(), ShouldBeEmpty)
		})

		Convey("with permissions.ai", func() {
			manifest.Permissions.AI = true

			Convey("the caller gets the request and the extension's name, and the answer is the model's text", func() {
				out, err := ask(context.Background(), request)
				So(err, ShouldBeNil)
				So(string(out), ShouldEqual, `{"text":"pass"}`)
				So(models.called(), ShouldResemble, []fakeModelCall{{Extension: "reviewer", Request: ModelRequest{
					Model: "3:gpt-4o", System: "judge", User: "rm -rf /", ReasoningEffort: "low", MaxTokens: 512,
				}}})
			})

			Convey("a failure comes back as its reason in the answer, not as a failed host call", func() {
				models.answer = func(context.Context, ModelRequest) ModelAnswer { return ModelAnswer{Reason: "invalid_api_key"} }
				out, err := ask(context.Background(), request)
				So(err, ShouldBeNil)
				So(string(out), ShouldEqual, `{"reason":"invalid_api_key"}`)
			})

			Convey("the model call runs under the extension call's context: canceling the call cancels it", func() {
				var seen error
				models.answer = func(ctx context.Context, _ ModelRequest) ModelAnswer {
					seen = ctx.Err()
					return ModelAnswer{Reason: "timeout"}
				}
				ctx, cancel := context.WithCancel(context.Background())
				cancel()
				_, err := ask(ctx, request)
				So(err, ShouldBeNil)
				So(seen, ShouldEqual, context.Canceled)
			})

			Convey("a request the host cannot make is refused before any model is called", func() {
				for _, bad := range []string{
					`{"model":"3:gpt-4o","user":"x","reasoningEffort":"max"}`,
					`{"model":"3:gpt-4o","user":"x","reasoningEffort":"extreme"}`,
					`{"model":"3:gpt-4o","user":"x","maxTokens":-1}`,
					`{"model":"3:gpt-4o","system":"judge"}`,
					`{"model":"3:gpt-4o","user":5}`,
				} {
					_, err := ask(context.Background(), bad)
					So(err, ShouldNotBeNil)
				}
				So(models.called(), ShouldBeEmpty)
			})

			Convey("an unset reasoning effort (off) and max tokens (the host's limit) are fine", func() {
				_, err := ask(context.Background(), `{"model":"3:gpt-4o","user":"x"}`)
				So(err, ShouldBeNil)
				So(models.called()[0].Request, ShouldResemble, ModelRequest{Model: "3:gpt-4o", User: "x"})
			})

			Convey("a host without a model caller refuses the call", func() {
				host = NewCapabilityHost(NewDefaultHostProvider(DefaultHostConfig{}), manifest, "/tmp/ext")
				_, err := ask(context.Background(), request)
				So(err, ShouldNotBeNil)
				So(err.Error(), ShouldContainSubstring, "model")
			})
		})

		Convey("a host enforcing no permissions makes no model calls", func() {
			bare := NewDefaultHostProvider(DefaultHostConfig{Models: models})
			_, err := hostCall(withInvocation(context.Background(), newInvocation("t#2", nil)), bare,
				[]byte(`{"op":"ai.complete","params":`+request+`}`))
			So(err, ShouldNotBeNil)
			So(models.called(), ShouldBeEmpty)
		})
	})
}

// End to end through the SDK: a guest's opskat.CallModel reaches the host's
// model caller and gets its answer — only with permissions.ai.
func TestFixtureCallsModel(t *testing.T) {
	Convey("Given the fixture extension over a host with a model caller", t, func() {
		models := answering("the model's answer")
		load := func(ai bool) *Plugin {
			manifest := fixtureManifest(t)
			manifest.HostABI = extmanifest.AIHostABI
			manifest.Permissions.AI = ai
			p, err := LoadPlugin(context.Background(), manifest, fixtureWasm(t),
				NewCapabilityHost(NewDefaultHostProvider(DefaultHostConfig{Models: models}), manifest, t.TempDir()), testWasmCache())
			So(err, ShouldBeNil)
			Reset(func() { So(p.Close(context.Background()), ShouldBeNil) })
			return p
		}
		args := map[string]any{"model": "3:gpt-4o", "system": "judge", "user": "ls", "reasoningEffort": "high", "maxTokens": 256}

		Convey("declaring ai, the guest gets the model's text", func() {
			out := callTool(t, load(true), "ask_model", args)
			So(out, ShouldResemble, map[string]any{"text": "the model's answer", "reason": ""})
			So(models.called(), ShouldResemble, []fakeModelCall{{Extension: "fixture-ext", Request: ModelRequest{
				Model: "3:gpt-4o", System: "judge", User: "ls", ReasoningEffort: "high", MaxTokens: 256,
			}}})
		})

		Convey("declaring ai, a failure reaches the guest as its reason", func() {
			models.answer = func(context.Context, ModelRequest) ModelAnswer { return ModelAnswer{Reason: "not_configured"} }
			out := callTool(t, load(true), "ask_model", args)
			So(out, ShouldResemble, map[string]any{"text": "", "reason": "not_configured"})
		})

		Convey("without ai, the call fails naming the permission and no model is called", func() {
			_, err := load(false).CallTool(context.Background(), ToolCall{Name: "ask_model", Args: mustJSON(t, args)})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "permissions.ai")
			So(models.called(), ShouldBeEmpty)
		})
	})
}
