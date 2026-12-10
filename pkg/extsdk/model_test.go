package opskat

import (
	"errors"
	"testing"

	. "github.com/smartystreets/goconvey/convey"
)

// An extension's test stands in for the user's model with WithModel: CallModel
// reaches the fake with the request as the extension made it, and returns the
// fake's answer — or its error, as the host's refusal would come back.
func TestTestHostModel(t *testing.T) {
	Convey("Given a tool that asks a model", t, func() {
		resetRegistries()
		Tool("ask", func(_ *ToolContext, args struct {
			User string `json:"user"`
		}) (any, error) {
			return CallModel(ModelRequest{Model: "3:gpt-4o", System: "judge", User: args.User, ReasoningEffort: ReasoningLow, MaxTokens: 64})
		}).Policy("read")

		Convey("WithModel's fake gets the request and its answer is the tool's", func() {
			var got []ModelRequest
			th := NewTestHost(WithModel(func(req ModelRequest) (ModelAnswer, error) {
				got = append(got, req)
				return ModelAnswer{Reason: "timeout"}, nil
			}))
			defer th.Close()

			out, err := th.CallTool(Asset{}, "ask", map[string]string{"user": "ls"})
			So(err, ShouldBeNil)
			So(out, ShouldResemble, map[string]any{"reason": "timeout"})
			So(got, ShouldResemble, []ModelRequest{{Model: "3:gpt-4o", System: "judge", User: "ls", ReasoningEffort: "low", MaxTokens: 64}})
		})

		Convey("the fake's error is the call's", func() {
			th := NewTestHost(WithModel(func(ModelRequest) (ModelAnswer, error) {
				return ModelAnswer{}, errors.New("model call refused: no permissions.ai")
			}))
			defer th.Close()

			_, err := th.CallTool(Asset{}, "ask", map[string]string{"user": "ls"})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "permissions.ai")
		})

		Convey("without WithModel the call is refused", func() {
			th := NewTestHost()
			defer th.Close()

			_, err := th.CallTool(Asset{}, "ask", map[string]string{"user": "ls"})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "WithModel")
		})
	})
}
