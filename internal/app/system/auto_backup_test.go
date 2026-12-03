package system

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode"

	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/service/auto_backup_svc"
	"github.com/opskat/opskat/internal/service/backup_svc"
)

func newAutoBackupTestSystem(t *testing.T) *System {
	t.Helper()
	initBootstrapForSystemTest(t)
	if err := bootstrap.SaveConfig(&bootstrap.AppConfig{}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	s := New(t.Context(), SkillContent{})
	s.emit = func(string, ...any) {}
	s.autoBackup = auto_backup_svc.New(auto_backup_svc.Options{
		Now:          time.Now,
		LoadSettings: func() (auto_backup_svc.Settings, error) { return auto_backup_svc.Settings{}, nil },
		Export: func(context.Context, auto_backup_svc.ClientSnapshot) (*backup_svc.BackupData, error) {
			return &backup_svc.BackupData{}, nil
		},
		Targets:   auto_backup_svc.Targets(),
		StatePath: filepath.Join(t.TempDir(), "state.json"),
	})
	return s
}

func validAutoBackupInput(dir string) AutoBackupSaveInput {
	return AutoBackupSaveInput{
		Enabled:         true,
		Password:        "backup-pw",
		IntervalMinutes: 5,
		Keep:            30,
		Targets:         []string{"local"},
		LocalDir:        dir,
	}
}

func TestSaveAutoBackupSettingsValidation(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	dir := t.TempDir()

	cases := []struct {
		name   string
		mutate func(*AutoBackupSaveInput)
		want   string
	}{
		{"没有密码", func(in *AutoBackupSaveInput) { in.Password = "" }, "密码"},
		{"没有勾选可用位置", func(in *AutoBackupSaveInput) { in.Targets = []string{"webdav"} }, "至少选择一个备份位置"},
		{"勾选本地但没选文件夹", func(in *AutoBackupSaveInput) { in.LocalDir = "" }, "文件夹"},
		{"间隔不在选项内", func(in *AutoBackupSaveInput) { in.IntervalMinutes = 7 }, "间隔"},
		{"份数不在选项内", func(in *AutoBackupSaveInput) { in.Keep = 3 }, "份数"},
		{"未知位置", func(in *AutoBackupSaveInput) { in.Targets = []string{"local", "ftp"} }, "ftp"},
	}
	for _, c := range cases {
		in := validAutoBackupInput(dir)
		c.mutate(&in)
		err := s.SaveAutoBackupSettings(in)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%s: want error containing %q, got %v", c.name, c.want, err)
		}
		if cfg := bootstrap.GetConfig(); cfg.AutoBackupEnabled || cfg.AutoBackupPassword != "" {
			t.Fatalf("%s: rejected save must not change config: %+v", c.name, cfg)
		}
	}
}

func TestSaveAutoBackupSettingsRoundTrip(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	dir := t.TempDir()

	if err := s.SaveAutoBackupSettings(validAutoBackupInput(dir)); err != nil {
		t.Fatalf("SaveAutoBackupSettings: %v", err)
	}
	cfg := bootstrap.GetConfig()
	if cfg.AutoBackupPassword == "" || cfg.AutoBackupPassword == "backup-pw" {
		t.Fatalf("password must be stored encrypted, got %q", cfg.AutoBackupPassword)
	}

	got, err := s.GetAutoBackupSettings()
	if err != nil {
		t.Fatalf("GetAutoBackupSettings: %v", err)
	}
	want := AutoBackupSettings{Enabled: true, PasswordSet: true, IntervalMinutes: 5, Keep: 30, Targets: []string{"local"}, LocalDir: dir}
	if got.Enabled != want.Enabled || got.PasswordSet != want.PasswordSet || got.IntervalMinutes != want.IntervalMinutes ||
		got.Keep != want.Keep || strings.Join(got.Targets, ",") != "local" || got.LocalDir != want.LocalDir {
		t.Fatalf("round trip mismatch: got %+v want %+v", got, want)
	}

	// 留空密码保留已保存的密码；未保存过的设置读到默认值。
	in := validAutoBackupInput(dir)
	in.Password = ""
	if err := s.SaveAutoBackupSettings(in); err != nil {
		t.Fatalf("save with empty password: %v", err)
	}
	if bootstrap.GetConfig().AutoBackupPassword != cfg.AutoBackupPassword {
		t.Fatalf("empty password must keep the stored one")
	}
}

func TestGetAutoBackupSettingsDefaults(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	got, err := s.GetAutoBackupSettings()
	if err != nil {
		t.Fatalf("GetAutoBackupSettings: %v", err)
	}
	if got.Enabled || got.PasswordSet || got.IntervalMinutes != 30 || got.Keep != 10 {
		t.Fatalf("defaults: %+v", got)
	}
}

func TestSaveAutoBackupKeepsUnavailableSelection(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	dir := t.TempDir()
	in := validAutoBackupInput(dir)
	in.Targets = []string{"webdav", "local"}
	if err := s.SaveAutoBackupSettings(in); err != nil {
		t.Fatalf("SaveAutoBackupSettings: %v", err)
	}
	got, _ := s.GetAutoBackupSettings()
	if strings.Join(got.Targets, ",") != "webdav,local" {
		t.Fatalf("unavailable selection must be kept: %v", got.Targets)
	}

	st, err := s.GetAutoBackupStatus()
	if err != nil {
		t.Fatalf("GetAutoBackupStatus: %v", err)
	}
	if avail := availability(st); avail["webdav"] || avail["gist"] || !avail["local"] {
		t.Fatalf("availability: %+v", avail)
	}

	if err := bootstrap.UpdateConfig(func(c *bootstrap.AppConfig) {
		c.WebDAVURL = "https://dav.example.com/opskat/"
		c.GitHubToken = "enc"
		c.GitHubUser = "octocat"
	}); err != nil {
		t.Fatal(err)
	}
	st, _ = s.GetAutoBackupStatus()
	if avail := availability(st); !avail["webdav"] || !avail["gist"] || st.WebDAVURL != "https://dav.example.com/opskat/" || st.GitHubUser != "octocat" {
		t.Fatalf("availability after configuring: %+v", st)
	}
}

func availability(st *AutoBackupStatus) map[string]bool {
	out := map[string]bool{}
	for _, t := range st.Targets {
		out[t.ID] = t.Available
	}
	return out
}

// 校验错误按界面语言返回（英文界面不应出现中文）。
func TestSaveAutoBackupSettingsErrorsFollowLanguage(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	dir := t.TempDir()
	cases := []func(*AutoBackupSaveInput){
		func(in *AutoBackupSaveInput) { in.Password = "" },
		func(in *AutoBackupSaveInput) { in.Targets = []string{"webdav"} },
		func(in *AutoBackupSaveInput) { in.LocalDir = "" },
		func(in *AutoBackupSaveInput) { in.IntervalMinutes = 7 },
		func(in *AutoBackupSaveInput) { in.Keep = 3 },
		func(in *AutoBackupSaveInput) { in.Targets = []string{"local", "ftp"} },
	}
	for _, lang := range []string{"en", "zh-CN"} {
		s.SetLanguage(lang)
		for i, mutate := range cases {
			in := validAutoBackupInput(dir)
			mutate(&in)
			err := s.SaveAutoBackupSettings(in)
			if err == nil {
				t.Fatalf("%s case %d: want error", lang, i)
			}
			if hasHan(err.Error()) != (lang != "en") {
				t.Fatalf("%s case %d: message language mismatch: %q", lang, i, err.Error())
			}
		}
	}
	s.SetLanguage("en")
	if err := s.RunAutoBackupNow(); err == nil || hasHan(err.Error()) {
		t.Fatalf("run now while disabled: want an English error, got %v", err)
	}
}

func hasHan(s string) bool {
	for _, r := range s {
		if unicode.Is(unicode.Han, r) {
			return true
		}
	}
	return false
}

func TestNotifyAutoBackupAvailabilityReschedules(t *testing.T) {
	initBootstrapForSystemTest(t)
	if err := bootstrap.SaveConfig(&bootstrap.AppConfig{}); err != nil {
		t.Fatalf("SaveConfig: %v", err)
	}
	now := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	s := New(t.Context(), SkillContent{})
	emitted := 0
	s.emit = func(event string, _ ...any) {
		if event == autoBackupStatusEvent {
			emitted++
		}
	}
	s.autoBackup = auto_backup_svc.New(auto_backup_svc.Options{
		Now: func() time.Time { return now },
		LoadSettings: func() (auto_backup_svc.Settings, error) {
			return auto_backup_svc.Settings{
				Enabled:  true,
				Password: "pw",
				Interval: 30 * time.Minute,
				Keep:     10,
				Targets:  []string{"webdav"},
			}, nil
		},
		Export: func(context.Context, auto_backup_svc.ClientSnapshot) (*backup_svc.BackupData, error) {
			return &backup_svc.BackupData{Version: "1.0"}, nil
		},
		Targets:   auto_backup_svc.Targets(),
		StatePath: filepath.Join(t.TempDir(), "state.json"),
	})
	s.autoBackup.SetClientSnapshot(auto_backup_svc.ClientSnapshot{})
	// First check runs while WebDAV is unavailable -> next check is scheduled 30 minutes later.
	s.autoBackup.RunCheck(context.Background(), false)
	before := s.autoBackup.Status().NextCheckAt
	if before != now.Add(30*time.Minute).Unix() {
		t.Fatalf("before configuring remote: want NextCheckAt=%d, got %d", now.Add(30*time.Minute).Unix(), before)
	}

	// Configuring WebDAV must reschedule auto backup immediately (NextCheckAt == now).
	if err := s.SaveWebDAVConfig(WebDAVSaveInput{
		URL:      "https://dav.example.com/opskat/",
		AuthType: string(backup_svc.WebDAVAuthNone),
	}); err != nil {
		t.Fatalf("SaveWebDAVConfig: %v", err)
	}
	after := s.autoBackup.Status().NextCheckAt
	if after != now.Unix() {
		t.Fatalf("after SaveWebDAVConfig: expected immediate reschedule NextCheckAt=%d, got %d", now.Unix(), after)
	}
	if emitted == 0 {
		t.Fatalf("expected autobackup:status event to be emitted")
	}

	// Similarly, SaveGitHubToken must reschedule after a subsequent check.
	s.autoBackup.RunCheck(context.Background(), false)
	if err := s.SaveGitHubToken("gho_token", "octocat"); err != nil {
		t.Fatalf("SaveGitHubToken: %v", err)
	}
	if got := s.autoBackup.Status().NextCheckAt; got != now.Unix() {
		t.Fatalf("after SaveGitHubToken: expected immediate reschedule NextCheckAt=%d, got %d", now.Unix(), got)
	}
}

func TestListLocalAutoBackups(t *testing.T) {
	s := newAutoBackupTestSystem(t)

	// 1. 未配置本地目录返回空切片而非错误
	list, err := s.ListLocalAutoBackups()
	if err != nil {
		t.Fatalf("unconfigured dir: %v", err)
	}
	if list == nil || len(list) != 0 {
		t.Fatalf("unconfigured dir: want empty non-nil slice, got %#v", list)
	}

	// 2. 目录不存在同样返回空切片而非错误
	missingDir := filepath.Join(t.TempDir(), "does-not-exist")
	if err := bootstrap.UpdateConfig(func(c *bootstrap.AppConfig) { c.AutoBackupLocalDir = missingDir }); err != nil {
		t.Fatal(err)
	}
	list, err = s.ListLocalAutoBackups()
	if err != nil {
		t.Fatalf("missing dir: %v", err)
	}
	if list == nil || len(list) != 0 {
		t.Fatalf("missing dir: want empty non-nil slice, got %#v", list)
	}

	// 3. 过滤非自动备份/临时文件/目录，并按修改时间倒序返回
	dir := t.TempDir()
	if err := bootstrap.UpdateConfig(func(c *bootstrap.AppConfig) { c.AutoBackupLocalDir = dir }); err != nil {
		t.Fatal(err)
	}

	writeSnap := func(name, body string, mtime time.Time) {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		if err := os.Chtimes(p, mtime, mtime); err != nil {
			t.Fatalf("chtimes %s: %v", name, err)
		}
	}

	t1 := time.Date(2026, 11, 29, 9, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 11, 30, 10, 0, 0, 0, time.UTC)
	t3 := time.Date(2026, 11, 30, 11, 0, 0, 0, time.UTC)

	legacyName := "opskat-backup-auto-20261129T090000Z.encrypted.json"
	olderName := backup_svc.AutoBackupName(t2)
	newestName := backup_svc.AutoBackupName(t3)

	writeSnap(legacyName, "legacy-body", t1)
	writeSnap(olderName, "older-body-123", t2)
	writeSnap(newestName, "newest", t3)
	// 不应入选的文件与目录
	writeSnap("opskat-backup.encrypted.json", "manual", t3.Add(time.Minute))
	writeSnap(backup_svc.AutoBackupTempName(newestName), "tmp", t3.Add(2*time.Minute))
	writeSnap("readme.txt", "note", t3.Add(3*time.Minute))
	if err := os.Mkdir(filepath.Join(dir, "opskat-backup-auto-20261201T000000.000Z.encrypted.json"), 0o700); err != nil {
		t.Fatal(err)
	}

	list, err = s.ListLocalAutoBackups()
	if err != nil {
		t.Fatalf("ListLocalAutoBackups: %v", err)
	}
	if len(list) != 3 {
		t.Fatalf("want 3 snapshots, got %d: %#v", len(list), list)
	}
	if list[0].Name != newestName || list[1].Name != olderName || list[2].Name != legacyName {
		t.Fatalf("unexpected order: %q, %q, %q", list[0].Name, list[1].Name, list[2].Name)
	}
	if list[0].Path != filepath.Join(dir, newestName) || list[0].Size != int64(len("newest")) || list[0].UpdatedAt != t3.Format(time.RFC3339) {
		t.Fatalf("unexpected newest snapshot metadata: %+v", list[0])
	}
	if list[1].Size != int64(len("older-body-123")) || list[1].UpdatedAt != t2.Format(time.RFC3339) {
		t.Fatalf("unexpected middle snapshot metadata: %+v", list[1])
	}
	if list[2].UpdatedAt != t1.Format(time.RFC3339) {
		t.Fatalf("unexpected legacy snapshot metadata: %+v", list[2])
	}
}

// 存储位置卡片只设置文件夹：自动备份已启用、只勾了当前不可用的 WebDAV 时也能保存，
// 且不改动开关、位置、间隔、份数与密码。
func TestSetAutoBackupLocalDirOnlyChangesFolder(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	dir := t.TempDir()
	if err := s.SaveAutoBackupSettings(validAutoBackupInput(dir)); err != nil {
		t.Fatalf("SaveAutoBackupSettings: %v", err)
	}
	if err := bootstrap.UpdateConfig(func(c *bootstrap.AppConfig) { c.AutoBackupTargets = []string{"webdav"} }); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	before := *bootstrap.GetConfig()

	picked := t.TempDir()
	if err := s.SetAutoBackupLocalDir(picked); err != nil {
		t.Fatalf("SetAutoBackupLocalDir: %v", err)
	}
	after := bootstrap.GetConfig()
	if after.AutoBackupLocalDir != picked {
		t.Fatalf("local dir = %q, want %q", after.AutoBackupLocalDir, picked)
	}
	if after.AutoBackupEnabled != before.AutoBackupEnabled || after.AutoBackupPassword != before.AutoBackupPassword ||
		after.AutoBackupIntervalMinutes != before.AutoBackupIntervalMinutes || after.AutoBackupKeep != before.AutoBackupKeep ||
		strings.Join(after.AutoBackupTargets, ",") != strings.Join(before.AutoBackupTargets, ",") {
		t.Fatalf("other settings changed: before %+v after %+v", before, after)
	}

	if err := s.SetAutoBackupLocalDir("  "); err == nil || !strings.Contains(err.Error(), "文件夹") {
		t.Fatalf("empty folder: want folder-required error, got %v", err)
	}
}
