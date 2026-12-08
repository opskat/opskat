package system

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/service/backup_svc"
)

func TestPreviewWebDAVBackupDecryptsSummaryWithoutImporting(t *testing.T) {
	initBootstrapForSystemTest(t)

	plain, err := json.Marshal(&backup_svc.BackupData{
		Version:    "1.0",
		ExportedAt: "2026-11-10T00:00:00Z",
		Forwards:   []*backup_svc.BackupForward{{}, {}},
		Shortcuts:  json.RawMessage(`{"page.home":"mod+shift+H"}`),
	})
	if err != nil {
		t.Fatalf("marshal backup: %v", err)
	}
	encrypted, err := backup_svc.EncryptBackup(plain, "right-password")
	if err != nil {
		t.Fatalf("EncryptBackup: %v", err)
	}

	const name = "opskat-backup-20261110.encrypted.json"
	var requests []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests = append(requests, r.Method+" "+r.URL.Path)
		if r.Method == http.MethodGet && r.URL.Path == "/dav/opskat/"+name {
			_, _ = w.Write(encrypted)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	if err := bootstrap.SaveConfig(&bootstrap.AppConfig{
		WebDAVURL:      srv.URL + "/dav/",
		WebDAVAuthType: string(backup_svc.WebDAVAuthNone),
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}

	s := New(t.Context(), SkillContent{})

	summary, err := s.PreviewWebDAVBackup(name, "right-password")
	if err != nil {
		t.Fatalf("PreviewWebDAVBackup: %v", err)
	}
	if !summary.Encrypted || summary.ForwardCount != 2 || !summary.HasShortcuts || summary.ExportedAt != "2026-11-10T00:00:00Z" {
		t.Fatalf("unexpected summary: %#v", summary)
	}

	if _, err := s.PreviewWebDAVBackup(name, "wrong-password"); err == nil {
		t.Fatalf("a wrong password must fail the preview")
	}

	for _, req := range requests {
		if req != http.MethodGet+" /dav/opskat/"+name {
			t.Fatalf("preview must only download the backup, got request %q", req)
		}
	}
}

func TestExportToFileReturnsSavedPathOrEmptyOnCancel(t *testing.T) {
	initBootstrapForSystemTest(t)
	s := New(t.Context(), SkillContent{})

	prevDialog := saveBackupFileDialog
	prevExport := exportBackupData
	t.Cleanup(func() {
		saveBackupFileDialog = prevDialog
		exportBackupData = prevExport
	})

	exportBackupData = func(context.Context, *backup_svc.ExportOptions, backup_svc.CredentialCrypto) (*backup_svc.BackupData, error) {
		return &backup_svc.BackupData{Version: "1.0", ExportedAt: "2026-11-30T00:00:00Z"}, nil
	}

	t.Run("user cancels dialog returns empty path and nil error", func(t *testing.T) {
		saveBackupFileDialog = func(context.Context, wailsRuntime.SaveDialogOptions) (string, error) {
			return "", nil
		}
		got, err := s.ExportToFile("secret-pw", backup_svc.ExportOptions{IncludeCredentials: true})
		if err != nil {
			t.Fatalf("ExportToFile cancel: %v", err)
		}
		if got != "" {
			t.Fatalf("expected empty path on cancel, got %q", got)
		}
	})

	t.Run("successful export returns file path and writes 0600 encrypted file", func(t *testing.T) {
		dst := filepath.Join(t.TempDir(), "out.encrypted.json")
		saveBackupFileDialog = func(context.Context, wailsRuntime.SaveDialogOptions) (string, error) {
			return dst, nil
		}
		got, err := s.ExportToFile("secret-pw", backup_svc.ExportOptions{IncludeCredentials: true})
		if err != nil {
			t.Fatalf("ExportToFile: %v", err)
		}
		if got != dst {
			t.Fatalf("expected path %q, got %q", dst, got)
		}
		raw, err := os.ReadFile(dst) //nolint:gosec // test temp dir
		if err != nil {
			t.Fatalf("ReadFile: %v", err)
		}
		plain, err := backup_svc.DecryptBackup(raw, "secret-pw")
		if err != nil {
			t.Fatalf("DecryptBackup: %v", err)
		}
		if !strings.Contains(string(plain), `"version": "1.0"`) {
			t.Fatalf("unexpected decrypted payload: %s", string(plain))
		}
		if runtime.GOOS != "windows" {
			info, err := os.Stat(dst)
			if err != nil {
				t.Fatalf("Stat: %v", err)
			}
			if perm := info.Mode().Perm(); perm != 0o600 {
				t.Fatalf("expected 0600 perms, got %o", perm)
			}
		}
	})
}

func TestExportToGistRejectsEmptyPassword(t *testing.T) {
	initBootstrapForSystemTest(t)
	s := New(t.Context(), SkillContent{})
	prevExport := exportBackupData
	called := false
	exportBackupData = func(context.Context, *backup_svc.ExportOptions, backup_svc.CredentialCrypto) (*backup_svc.BackupData, error) {
		called = true
		return &backup_svc.BackupData{}, nil
	}
	t.Cleanup(func() { exportBackupData = prevExport })

	_, err := s.ExportToGist("", "tok", "", backup_svc.ExportOptions{})
	if err == nil {
		t.Fatalf("expected error for empty Gist backup password")
	}
	if called {
		t.Fatalf("ExportToGist must reject empty password before running Export")
	}
}

func TestWaitAndCancelGitHubDeviceAuthReturnsStructuredMarker(t *testing.T) {
	s := New(t.Context(), SkillContent{})

	errCh := make(chan error, 1)
	go func() {
		_, err := s.WaitGitHubDeviceAuth("device-code-123", 60)
		errCh <- err
	}()

	// Wait briefly until githubAuthCancel is registered, then cancel concurrently.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		s.githubAuthMu.Lock()
		active := s.githubAuthCancel != nil
		s.githubAuthMu.Unlock()
		if active {
			break
		}
		time.Sleep(5 * time.Millisecond)
	}
	s.CancelGitHubAuth()

	select {
	case err := <-errCh:
		if err == nil {
			t.Fatalf("expected cancel error")
		}
		if !errors.Is(err, backup_svc.ErrGitHubAuthCanceled) || !strings.Contains(err.Error(), backup_svc.GitHubAuthCanceledMarker) {
			t.Fatalf("expected %s marker, got %v", backup_svc.GitHubAuthCanceledMarker, err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("WaitGitHubDeviceAuth did not return after CancelGitHubAuth")
	}
}

func TestBackupConfigWritersPreserveConcurrentUnrelatedFields(t *testing.T) {
	initBootstrapForSystemTest(t)
	if err := bootstrap.SaveConfig(&bootstrap.AppConfig{
		KDFSalt:     "keep-salt",
		WindowWidth: 1440,
	}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	s := New(t.Context(), SkillContent{})

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		for range 10 {
			if err := s.SaveGitHubToken("gho_tok", "octocat"); err != nil {
				t.Errorf("SaveGitHubToken: %v", err)
			}
		}
	}()
	go func() {
		defer wg.Done()
		for range 10 {
			if err := s.SaveWebDAVConfig(WebDAVSaveInput{
				URL:      "https://dav.example.com/opskat/",
				AuthType: string(backup_svc.WebDAVAuthNone),
			}); err != nil {
				t.Errorf("SaveWebDAVConfig: %v", err)
			}
		}
	}()
	wg.Wait()

	cfg := bootstrap.GetConfig()
	if cfg.KDFSalt != "keep-salt" || cfg.WindowWidth != 1440 {
		t.Fatalf("unrelated fields clobbered: %+v", cfg)
	}
	if cfg.GitHubUser != "octocat" || cfg.GitHubToken == "" {
		t.Fatalf("GitHub token update lost: %+v", cfg)
	}
	if cfg.WebDAVURL != "https://dav.example.com/opskat/" {
		t.Fatalf("WebDAV config update lost: %+v", cfg)
	}

	if err := s.ClearWebDAVConfig(); err != nil {
		t.Fatalf("ClearWebDAVConfig: %v", err)
	}
	cfg = bootstrap.GetConfig()
	if cfg.GitHubUser != "octocat" || cfg.KDFSalt != "keep-salt" {
		t.Fatalf("ClearWebDAVConfig clobbered unrelated fields: %+v", cfg)
	}
}

// A backup without credentials still needs the local key: Export uses it to tell this
// machine's ciphertext from plain config in values it cannot classify.
func TestExportToFileWithoutCredentialsPassesLocalKey(t *testing.T) {
	initBootstrapForSystemTest(t)
	s := New(t.Context(), SkillContent{})

	prevDialog := saveBackupFileDialog
	prevExport := exportBackupData
	t.Cleanup(func() {
		saveBackupFileDialog = prevDialog
		exportBackupData = prevExport
	})
	saveBackupFileDialog = func(context.Context, wailsRuntime.SaveDialogOptions) (string, error) { return "", nil }

	var got backup_svc.CredentialCrypto
	exportBackupData = func(_ context.Context, _ *backup_svc.ExportOptions, crypto backup_svc.CredentialCrypto) (*backup_svc.BackupData, error) {
		got = crypto
		return &backup_svc.BackupData{Version: backup_svc.BackupFormatVersion}, nil
	}
	if _, err := s.ExportToFile("", backup_svc.ExportOptions{IncludeCredentials: false}); err != nil {
		t.Fatalf("ExportToFile: %v", err)
	}
	if got == nil {
		t.Fatalf("Export must receive the local credential crypto even without credentials")
	}
}

func TestExportNamesUndecryptableCredentialInUILanguage(t *testing.T) {
	initBootstrapForSystemTest(t)
	s := New(t.Context(), SkillContent{})

	prevDialog := saveBackupFileDialog
	prevExport := exportBackupData
	t.Cleanup(func() {
		saveBackupFileDialog = prevDialog
		exportBackupData = prevExport
	})
	saveBackupFileDialog = func(context.Context, wailsRuntime.SaveDialogOptions) (string, error) {
		t.Fatalf("a failed export must not open the save dialog")
		return "", nil
	}
	exportBackupData = func(context.Context, *backup_svc.ExportOptions, backup_svc.CredentialCrypto) (*backup_svc.BackupData, error) {
		return nil, fmt.Errorf("导出凭据失败: %w", &backup_svc.UndecryptableCredentialError{
			ID: 7, Name: "old-laptop-key", Field: "password", Err: errors.New("cipher: message authentication failed"),
		})
	}

	cases := []struct {
		lang string
		want []string
	}{
		{"en", []string{`"old-laptop-key"`, "ID 7", "Delete it or re-enter", "Credentials"}},
		{"zh-CN", []string{"「old-laptop-key」", "ID 7", "删除它", "密钥管理"}},
	}
	for _, c := range cases {
		s.SetLanguage(c.lang)
		exports := map[string]func() error{
			"file": func() error {
				_, err := s.ExportToFile("pw", backup_svc.ExportOptions{IncludeCredentials: true})
				return err
			},
			"gist": func() error {
				_, err := s.ExportToGist("pw", "token", "", backup_svc.ExportOptions{IncludeCredentials: true})
				return err
			},
		}
		for name, export := range exports {
			err := export()
			if err == nil {
				t.Fatalf("%s/%s: export must fail", c.lang, name)
			}
			for _, w := range c.want {
				if !strings.Contains(err.Error(), w) {
					t.Fatalf("%s/%s: error %q should contain %q", c.lang, name, err.Error(), w)
				}
			}
		}
	}
}
