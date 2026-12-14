package ai_attachment_svc

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// minimal valid 1x1 PNG header + chunks enough for http.DetectContentType("image/png").
var samplePNG = []byte{
	0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
	0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
	0x08, 0x06, 0x00, 0x00, 0x00, 0x1F, 0x15, 0xC4, 0x89,
}

func newTestAttachmentSvc(t *testing.T) (AttachmentSvc, string) {
	t.Helper()
	root := t.TempDir()
	return NewService(func() string { return root }), root
}

func TestAttachmentSvc_SaveClassifyPromoteAndRead(t *testing.T) {
	ctx := context.Background()
	svc, root := newTestAttachmentSvc(t)

	// 1. Pasted PNG saved as a draft
	imgMeta, err := svc.SaveBytes(ctx, "", "image/png", samplePNG)
	if err != nil {
		t.Fatalf("SaveBytes png: %v", err)
	}
	if imgMeta.Kind != KindImage || imgMeta.MimeType != "image/png" {
		t.Fatalf("unexpected image classification: %+v", imgMeta)
	}
	if !strings.HasSuffix(imgMeta.ID, ".png") {
		t.Fatalf("expected .png suffix in ID, got %q", imgMeta.ID)
	}
	if !strings.HasPrefix(imgMeta.Path, filepath.Join(root, draftsDirName)) {
		t.Fatalf("expected draft path, got %q", imgMeta.Path)
	}

	// Data URL works while still in drafts
	dataURL, err := svc.ReadDataURL(ctx, 0, imgMeta.ID)
	if err != nil {
		t.Fatalf("ReadDataURL draft: %v", err)
	}
	if !strings.HasPrefix(dataURL, "data:image/png;base64,") {
		t.Fatalf("unexpected data URL prefix: %q", dataURL)
	}

	// Promote draft into conv_42
	promotedPath, err := svc.PromoteDraft(ctx, 42, imgMeta.ID)
	if err != nil {
		t.Fatalf("PromoteDraft: %v", err)
	}
	if !strings.HasPrefix(promotedPath, filepath.Join(root, "conv_42")) {
		t.Fatalf("expected promoted conv_42 path, got %q", promotedPath)
	}
	if _, err := os.Stat(imgMeta.Path); !os.IsNotExist(err) {
		t.Fatalf("expected original draft file to be removed, stat err = %v", err)
	}

	// ReadBytes from conv_42 returns identical PNG payload
	gotBytes, gotMime, gotPath, err := svc.ReadBytes(ctx, 42, imgMeta.ID)
	if err != nil {
		t.Fatalf("ReadBytes conv_42: %v", err)
	}
	if !bytes.Equal(gotBytes, samplePNG) || gotMime != "image/png" || gotPath != promotedPath {
		t.Fatalf("unexpected read result: mime=%q path=%q len=%d", gotMime, gotPath, len(gotBytes))
	}

	// Once sent, the attachment belongs to the conversation: deleting the draft leaves it alone
	if err := svc.DeleteDraft(ctx, imgMeta.ID); err != nil {
		t.Fatalf("DeleteDraft after promote: %v", err)
	}
	if _, err := os.Stat(promotedPath); err != nil {
		t.Fatalf("sent attachment must survive DeleteDraft: %v", err)
	}

	// DeleteConversationDir removes entire conv_42 folder
	if err := svc.DeleteConversationDir(ctx, 42); err != nil {
		t.Fatalf("DeleteConversationDir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "conv_42")); !os.IsNotExist(err) {
		t.Fatalf("expected conv_42 dir removed, stat err = %v", err)
	}
}

func TestAttachmentSvc_TextAndBinaryFilesAndLimits(t *testing.T) {
	ctx := context.Background()
	svc, _ := newTestAttachmentSvc(t)

	// Text log file via SaveFromFile
	srcDir := t.TempDir()
	logPath := filepath.Join(srcDir, "nginx.error.log")
	if err := os.WriteFile(logPath, []byte("2026/12/03 [error] upstream timed out\n"), 0o600); err != nil {
		t.Fatalf("write temp log: %v", err)
	}
	textMeta, err := svc.SaveFromFile(ctx, logPath)
	if err != nil {
		t.Fatalf("SaveFromFile log: %v", err)
	}
	if textMeta.Kind != KindText || textMeta.Name != "nginx.error.log" {
		t.Fatalf("unexpected text meta: %+v", textMeta)
	}

	// Binary non-image file classified as KindFile
	binData := []byte{0x00, 0x01, 0x02, 0xFF, 0xFE, 0x00}
	binMeta, err := svc.SaveBytes(ctx, "dump.bin", "", binData)
	if err != nil {
		t.Fatalf("SaveBytes bin: %v", err)
	}
	if binMeta.Kind != KindFile {
		t.Fatalf("expected binary file kind=file, got %+v", binMeta)
	}

	// Oversized file rejected
	oversized := make([]byte, MaxAttachmentBytes+1)
	if _, err := svc.SaveBytes(ctx, "huge.log", "text/plain", oversized); err == nil {
		t.Fatal("expected error for oversized attachment")
	}

	// Empty file rejected
	if _, err := svc.SaveBytes(ctx, "empty.txt", "text/plain", nil); err == nil {
		t.Fatal("expected error for empty attachment")
	}

	// Directory rejected by SaveFromFile
	if _, err := svc.SaveFromFile(ctx, srcDir); err == nil {
		t.Fatal("expected error for directory path")
	}
}

func TestAttachmentSvc_RejectsPathTraversalIDs(t *testing.T) {
	ctx := context.Background()
	svc, _ := newTestAttachmentSvc(t)

	badIDs := []string{
		"",
		"../secret.txt",
		`..\..\Windows\win.ini`,
		"abc/def.png",
		"not-a-hex-id.png",
		"0123456789abcdef01234567.png/../../x",
	}
	for _, bad := range badIDs {
		if _, _, _, err := svc.ReadBytes(ctx, 1, bad); err == nil {
			t.Fatalf("ReadBytes should reject bad ID %q", bad)
		}
		if _, err := svc.PromoteDraft(ctx, 1, bad); err == nil {
			t.Fatalf("PromoteDraft should reject bad ID %q", bad)
		}
		if err := svc.DeleteDraft(ctx, bad); err == nil {
			t.Fatalf("DeleteDraft should reject bad ID %q", bad)
		}
	}
}

func TestAttachmentSvc_PruneStaleDraftsAndDeleteSingle(t *testing.T) {
	ctx := context.Background()
	svc, _ := newTestAttachmentSvc(t)

	oldMeta, err := svc.SaveBytes(ctx, "old.txt", "text/plain", []byte("old"))
	if err != nil {
		t.Fatalf("save old draft: %v", err)
	}
	freshMeta, err := svc.SaveBytes(ctx, "fresh.txt", "text/plain", []byte("fresh"))
	if err != nil {
		t.Fatalf("save fresh draft: %v", err)
	}
	staleTime := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(oldMeta.Path, staleTime, staleTime); err != nil {
		t.Fatalf("chtimes old draft: %v", err)
	}

	if removed := svc.PruneStaleDrafts(ctx, 24*time.Hour); removed != 1 {
		t.Fatalf("PruneStaleDrafts removed = %d, want 1", removed)
	}
	if _, err := os.Stat(oldMeta.Path); !os.IsNotExist(err) {
		t.Fatalf("expected old draft removed, err = %v", err)
	}
	if _, err := os.Stat(freshMeta.Path); err != nil {
		t.Fatalf("expected fresh draft preserved, err = %v", err)
	}

	if err := svc.DeleteDraft(ctx, freshMeta.ID); err != nil {
		t.Fatalf("DeleteDraft: %v", err)
	}
	if _, err := os.Stat(freshMeta.Path); !os.IsNotExist(err) {
		t.Fatalf("expected fresh draft deleted, err = %v", err)
	}
}
