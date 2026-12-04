package runner

import (
	"bytes"
	"strings"
	"testing"

	"github.com/cago-frame/agents/agent"
	cagoProvider "github.com/cago-frame/agents/provider"
)

func TestBuildUserTurnAndReplay_MultimodalAndTextAttachments(t *testing.T) {
	pngBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}

	msgs := []Message{
		{
			Role:    RoleUser,
			Content: "check this error",
			Attachments: []Attachment{
				{
					ID:         "0123456789abcdef01234567.log",
					Name:       "error.log",
					MimeType:   "text/plain",
					Kind:       "text",
					Size:       20,
					Path:       "/tmp/conv_1/error.log",
					InlineText: "ERROR: timeout 504",
				},
				{
					ID:       "0123456789abcdef01234568.png",
					Name:     "shot.png",
					MimeType: "image/png",
					Kind:     "image",
					Size:     int64(len(pngBytes)),
					Data:     pngBytes,
				},
			},
		},
		{Role: RoleAssistant, Content: "I see the 504 timeout."},
		{
			Role:    RoleUser,
			Content: "",
			Attachments: []Attachment{
				{
					ID:       "0123456789abcdef01234569.png",
					Name:     "next.png",
					MimeType: "image/png",
					Kind:     "image",
					Size:     int64(len(pngBytes)),
					Data:     pngBytes,
				},
				{
					ID:       "0123456789abcdef0123456a.bin",
					Name:     "heap.prof",
					MimeType: "application/octet-stream",
					Kind:     "file",
					Size:     999999,
					Path:     "/tmp/conv_1/heap.prof",
				},
			},
		},
	}

	history, lastText, lastImages := SplitForReplayTurn(msgs)
	if len(history) != 2 {
		t.Fatalf("history len = %d, want 2", len(history))
	}
	if !strings.Contains(lastText, `name="heap.prof"`) || !strings.Contains(lastText, `/tmp/conv_1/heap.prof`) {
		t.Fatalf("expected large/binary file path note in lastText, got %q", lastText)
	}
	if len(lastImages) != 1 || lastImages[0].MediaType != "image/png" || !bytes.Equal(lastImages[0].Source.Inline, pngBytes) {
		t.Fatalf("unexpected lastImages: %+v", lastImages)
	}

	// Verify historical multimodal turn converts cleanly to cago agent.Message and BuildRequest MultiContent.
	agentMsgs := ToAgentMessages(history)
	if len(agentMsgs) != 2 {
		t.Fatalf("agentMsgs len = %d, want 2", len(agentMsgs))
	}
	req := agent.BuildRequest(agent.RequestSpec{Model: "gpt-5", Messages: agentMsgs})
	if len(req.Messages) != 2 {
		t.Fatalf("req.Messages len = %d, want 2", len(req.Messages))
	}
	first := req.Messages[0]
	if len(first.MultiContent) != 2 {
		t.Fatalf("expected 2 MultiContent parts (text + image), got %d: %+v", len(first.MultiContent), first.MultiContent)
	}
	if first.MultiContent[0].Type != cagoProvider.MessagePartText ||
		!strings.Contains(first.MultiContent[0].Text, "check this error") ||
		!strings.Contains(first.MultiContent[0].Text, "ERROR: timeout 504") {
		t.Fatalf("unexpected text part: %+v", first.MultiContent[0])
	}
	if first.MultiContent[1].Type != cagoProvider.MessagePartImage ||
		first.MultiContent[1].Image == nil ||
		first.MultiContent[1].Image.MediaType != "image/png" ||
		!bytes.Equal(first.MultiContent[1].Image.Inline, pngBytes) {
		t.Fatalf("unexpected image part: %+v", first.MultiContent[1])
	}
}
