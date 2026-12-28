package bootstrap

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// UpdateConfig must serialize concurrent read-modify-write so no update is lost,
// and must not race with concurrent GetConfig reads. This is the root-cause fix
// for the background auto-backup timer goroutine racing with other config writers.
// runtime.Gosched widens the read-modify-write window; with a correct lock the
// total is still exact. (The memory race itself is caught by `go test -race`.)
func TestUpdateConfigConcurrentNoLostUpdates(t *testing.T) {
	configPath = filepath.Join(t.TempDir(), "config.json")
	appConfig = &AppConfig{}

	const n = 200
	var wg sync.WaitGroup
	wg.Add(n)
	for i := 0; i < n; i++ {
		go func() {
			defer wg.Done()
			if err := UpdateConfig(func(c *AppConfig) {
				v := c.WindowWidth
				runtime.Gosched()
				c.WindowWidth = v + 1
			}); err != nil {
				t.Error(err)
			}
			_ = GetConfig() // exercise reads concurrent with writes
		}()
	}
	wg.Wait()
	if got := GetConfig().WindowWidth; got != n {
		t.Fatalf("lost concurrent updates: got %d want %d", got, n)
	}
}

// GetConfig returns an isolated copy: mutating the returned struct (including its
// slice fields) must not leak into the stored config.
func TestGetConfigReturnsIsolatedCopy(t *testing.T) {
	configPath = filepath.Join(t.TempDir(), "config.json")
	appConfig = &AppConfig{
		WebDAVURL:                 "https://example.com/dav/",
		ExternalEditCustomEditors: []ExternalEditorConfig{{ID: "a", Args: []string{"--wait"}}},
		NetworkProxy:              &NetworkProxyConfig{Mode: "custom", Host: "proxy.example.com"},
		AutoBackupTargets:         []string{"webdav"},
	}

	snap := GetConfig()
	snap.NetworkProxy.Host = "mutated"
	if cur := GetConfig(); cur.NetworkProxy.Host != "proxy.example.com" {
		t.Fatalf("pointer field aliased: %q", cur.NetworkProxy.Host)
	}
	snap.AutoBackupTargets[0] = "mutated"
	if cur := GetConfig(); cur.AutoBackupTargets[0] != "webdav" {
		t.Fatalf("targets slice aliased: %v", cur.AutoBackupTargets)
	}
	snap.WebDAVURL = "mutated"
	snap.ExternalEditCustomEditors[0].ID = "mutated"
	snap.ExternalEditCustomEditors[0].Args[0] = "mutated"
	snap.ExternalEditCustomEditors = append(snap.ExternalEditCustomEditors, ExternalEditorConfig{ID: "b"})

	cur := GetConfig()
	if cur.WebDAVURL != "https://example.com/dav/" {
		t.Fatalf("scalar field leaked: %q", cur.WebDAVURL)
	}
	if len(cur.ExternalEditCustomEditors) != 1 ||
		cur.ExternalEditCustomEditors[0].ID != "a" ||
		cur.ExternalEditCustomEditors[0].Args[0] != "--wait" {
		t.Fatalf("slice field aliased: %+v", cur.ExternalEditCustomEditors)
	}
}

// UpdateConfig persists changes so a subsequent GetConfig observes them, and
// reports an error when config was never loaded.
func TestUpdateConfig(t *testing.T) {
	configPath = filepath.Join(t.TempDir(), "config.json")
	appConfig = &AppConfig{}
	if err := UpdateConfig(func(c *AppConfig) { c.DebugMode = true }); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if !GetConfig().DebugMode {
		t.Fatalf("update not persisted")
	}

	appConfig = nil
	if err := UpdateConfig(func(c *AppConfig) { c.DebugMode = false }); err == nil {
		t.Fatalf("expected error when config not loaded")
	}
}

func TestSaveConfigFileAtomicPreservesKDFSaltAndCleansTempFiles(t *testing.T) {
	dir := t.TempDir()
	configPath = filepath.Join(dir, "config.json")
	appConfig = &AppConfig{KDFSalt: "c2FsdC12YWx1ZQ==", WindowWidth: 1200}

	if err := SaveConfig(appConfig); err != nil {
		t.Fatalf("initial SaveConfig: %v", err)
	}

	// Concurrent reads directly from disk during rapid writes must always see valid JSON with KDFSalt intact.
	stop := make(chan struct{})
	errCh := make(chan error, 1)
	var readerWG sync.WaitGroup
	readerWG.Add(1)
	go func() {
		defer readerWG.Done()
		for {
			select {
			case <-stop:
				return
			default:
				raw, err := os.ReadFile(configPath) //nolint:gosec // test temp dir
				if err != nil {
					// On Windows, NTFS may briefly refuse open during MoveFileEx swap.
					time.Sleep(2 * time.Millisecond)
					continue
				}
				var parsed AppConfig
				if err := json.Unmarshal(raw, &parsed); err != nil {
					select {
					case errCh <- err:
					default:
					}
					return
				}
				if parsed.KDFSalt != "c2FsdC12YWx1ZQ==" {
					select {
					case errCh <- os.ErrInvalid:
					default:
					}
					return
				}
				time.Sleep(2 * time.Millisecond)
			}
		}
	}()

	for i := 0; i < 40; i++ {
		if err := UpdateConfig(func(c *AppConfig) {
			c.WindowWidth = 1200 + i
		}); err != nil {
			close(stop)
			readerWG.Wait()
			t.Fatalf("UpdateConfig #%d: %v", i, err)
		}
	}
	close(stop)
	readerWG.Wait()

	select {
	case err := <-errCh:
		t.Fatalf("concurrent reader observed truncated or invalid config.json: %v", err)
	default:
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("unexpected leftover temp file: %s", e.Name())
		}
	}

	// If rename target is an existing directory, writeFileAtomic must fail and clean up its temp file.
	badDir := filepath.Join(dir, "occupied-as-dir")
	if err := os.Mkdir(badDir, 0o700); err != nil {
		t.Fatalf("Mkdir: %v", err)
	}
	if err := writeFileAtomic(badDir, []byte(`{"kdf_salt":"x"}`), 0o600); err == nil {
		t.Fatalf("expected error renaming onto directory")
	}
	entries, err = os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir after failed rename: %v", err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("temp file leaked after failed atomic write: %s", e.Name())
		}
	}
}

func resetConfigForLoad(t *testing.T) (dir string) {
	t.Helper()
	origConfig, origPath, origErr := appConfig, configPath, appConfigErr
	appConfig, configPath, appConfigErr, appConfigOnce = nil, "", nil, sync.Once{}
	t.Cleanup(func() {
		appConfig, configPath, appConfigErr, appConfigOnce = origConfig, origPath, origErr, sync.Once{}
	})
	return t.TempDir()
}

// config.json 保存着主密钥派生的 salt：读不懂它时绝不能写回默认值，否则已保存的密码全部无法解密。
func TestLoadConfigKeepsExistingFileItCannotUse(t *testing.T) {
	cases := []struct {
		name    string
		content string
		perm    os.FileMode
	}{
		{name: "truncated", content: `{"kdf_salt":"c2FsdC12YWx1ZQ==","update_channel":"beta"`, perm: 0o600},
		{name: "empty", content: "", perm: 0o600},
		{name: "unreadable", content: `{"kdf_salt":"c2FsdC12YWx1ZQ=="}`, perm: 0o000},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.perm == 0 && (runtime.GOOS == "windows" || os.Geteuid() == 0) {
				t.Skip("file permissions do not block reads here")
			}
			dir := resetConfigForLoad(t)
			path := filepath.Join(dir, "config.json")
			if err := os.WriteFile(path, []byte(tc.content), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(path, tc.perm); err != nil {
				t.Fatal(err)
			}

			// 第二次调用同样要报错，不能因为只加载一次而返回空结果当成功。
			for i := range 2 {
				if _, err := LoadConfig(dir); err == nil || !strings.Contains(err.Error(), path) {
					t.Errorf("LoadConfig call %d error = %v, want one naming %s", i+1, err, path)
				}
			}

			if err := os.Chmod(path, 0o600); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(path) //nolint:gosec // test temp dir
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.content {
				t.Errorf("config.json was rewritten to %q", got)
			}
		})
	}
}

func TestLoadConfigCreatesFileOnFirstRun(t *testing.T) {
	dir := resetConfigForLoad(t)
	cfg, err := LoadConfig(dir)
	if err != nil || cfg == nil {
		t.Fatalf("LoadConfig = %v, %v", cfg, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "config.json")); err != nil {
		t.Fatal(err)
	}
}
