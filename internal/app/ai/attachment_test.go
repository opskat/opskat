package ai

import (
	"bytes"
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opskat/opskat/internal/ai/runner"
	"github.com/opskat/opskat/internal/service/ai_attachment_svc"
)

type stubLangProvider struct{ lang string }

func (s stubLangProvider) Lang() string { return s.lang }

var testPNGHeader = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89,
}

func setupAttachmentTestAI(t *testing.T) (*AI, string) {
	t.Helper()
	root := t.TempDir()
	prev := ai_attachment_svc.Attachment()
	svc := ai_attachment_svc.NewService(func() string { return root })
	ai_attachment_svc.RegisterAttachment(svc)
	t.Cleanup(func() { ai_attachment_svc.RegisterAttachment(prev) })

	binder := &AI{
		ctx:  context.Background(),
		lang: stubLangProvider{lang: "zh-cn"},
	}
	return binder, root
}

func TestAI_UploadImportReadDeleteAndHydrateAttachments(t *testing.T) {
	binder, root := setupAttachmentTestAI(t)

	// 1. Upload pasted PNG as data URL as a draft
	dataURLInput := "data:image/png;base64," + base64.StdEncoding.EncodeToString(testPNGHeader)
	imgMeta, err := binder.UploadAIAttachment("clip.png", "", dataURLInput)
	if err != nil {
		t.Fatalf("UploadAIAttachment: %v", err)
	}
	if imgMeta.Kind != ai_attachment_svc.KindImage {
		t.Fatalf("expected image kind, got %+v", imgMeta)
	}

	gotDataURL, err := binder.ReadAIAttachmentDataURL(0, imgMeta.ID)
	if err != nil {
		t.Fatalf("ReadAIAttachmentDataURL: %v", err)
	}
	if !strings.HasPrefix(gotDataURL, "data:image/png;base64,") {
		t.Fatalf("unexpected data URL: %q", gotDataURL)
	}

	// 2. Import small text file + large text file via ImportAIAttachmentPaths
	srcDir := t.TempDir()
	smallFile := filepath.Join(srcDir, "nginx.conf")
	if err := os.WriteFile(smallFile, []byte("worker_processes auto;\n"), 0o600); err != nil {
		t.Fatalf("write smallFile: %v", err)
	}
	largeFile := filepath.Join(srcDir, "big.log")
	largeContent := bytes.Repeat([]byte("line of log output\n"), 3000) // > 32 KiB
	if err := os.WriteFile(largeFile, largeContent, 0o600); err != nil {
		t.Fatalf("write largeFile: %v", err)
	}

	imported, err := binder.ImportAIAttachmentPaths([]string{smallFile, largeFile})
	if err != nil {
		t.Fatalf("ImportAIAttachmentPaths: %v", err)
	}
	if len(imported) != 2 {
		t.Fatalf("imported len = %d, want 2", len(imported))
	}

	// 3. Hydrate into convID=55: promotes drafts to conv_55, populates image bytes & small inline text, keeps large text on disk
	msgs := []runner.Message{
		{
			Role:    runner.RoleUser,
			Content: "analyze",
			Attachments: []runner.Attachment{
				{ID: imgMeta.ID, Name: imgMeta.Name, MimeType: imgMeta.MimeType, Kind: imgMeta.Kind, Size: imgMeta.Size},
				{ID: imported[0].ID, Name: imported[0].Name, MimeType: imported[0].MimeType, Kind: imported[0].Kind, Size: imported[0].Size},
				{ID: imported[1].ID, Name: imported[1].Name, MimeType: imported[1].MimeType, Kind: imported[1].Kind, Size: imported[1].Size},
				{ID: "aaaaaaaaaaaaaaaaaaaaaaaa.png", Name: "deleted.png", MimeType: "image/png", Kind: "image", Size: 10},
			},
		},
	}

	hydrated, err := hydrateMessageAttachments(context.Background(), 55, msgs)
	if err != nil {
		t.Fatalf("hydrateMessageAttachments: %v", err)
	}
	atts := hydrated[0].Attachments
	if !bytes.Equal(atts[0].Data, testPNGHeader) {
		t.Fatalf("expected hydrated image bytes to match PNG")
	}
	if !strings.HasPrefix(atts[0].Path, filepath.Join(root, "conv_55")) {
		t.Fatalf("expected promoted conv_55 path, got %q", atts[0].Path)
	}
	if atts[1].InlineText != "worker_processes auto;\n" {
		t.Fatalf("expected small text inlined, got %q", atts[1].InlineText)
	}
	if atts[2].InlineText != "" || !strings.HasPrefix(atts[2].Path, filepath.Join(root, "conv_55")) {
		t.Fatalf("expected large text NOT inlined and kept at conv_55 path, got inline=%d path=%q", len(atts[2].InlineText), atts[2].Path)
	}
	if atts[3].Path != "" || len(atts[3].Data) != 0 {
		t.Fatalf("expected missing attachment to degrade gracefully, got %+v", atts[3])
	}

	// 4. Removing an attachment from the composer never touches one that was already sent
	if err := binder.DeleteAIAttachment(imgMeta.ID); err != nil {
		t.Fatalf("DeleteAIAttachment: %v", err)
	}
	if _, err := binder.ReadAIAttachmentDataURL(55, imgMeta.ID); err != nil {
		t.Fatalf("sent attachment must stay readable: %v", err)
	}
}

func TestAI_HydrateRejectsExcessAttachmentCount(t *testing.T) {
	setupAttachmentTestAI(t)

	tooMany := make([]runner.Attachment, ai_attachment_svc.MaxAttachmentsPerMessage+1)
	for i := range tooMany {
		tooMany[i] = runner.Attachment{ID: "0123456789abcdef01234567.txt", Name: "a.txt", Kind: "text"}
	}
	if _, err := hydrateMessageAttachments(context.Background(), 1, []runner.Message{{Role: runner.RoleUser, Attachments: tooMany}}); err == nil {
		t.Fatal("expected error when attachments exceed MaxAttachmentsPerMessage")
	}
}
