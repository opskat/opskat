package main

import (
	"os"
	"path/filepath"
	"regexp"
	"testing"

	"github.com/opskat/opskat/internal/bootstrap"
	. "github.com/smartystreets/goconvey/convey"
)

// TestSingleInstanceID 锁定便携版与已安装版不抢同一把单实例锁：便携版若沿用
// 常量 id，会在 bootstrap.Init 写完便携目录后被 Wails 静默 os.Exit(0)。
func TestSingleInstanceID(t *testing.T) {
	t.Parallel()

	t.Run("非便携用历史常量 id", func(t *testing.T) {
		if got := singleInstanceID(""); got != singleInstanceBaseID {
			t.Errorf("singleInstanceID(\"\") = %q, 期望 %q", got, singleInstanceBaseID)
		}
	})

	t.Run("便携版与已安装版 id 不同", func(t *testing.T) {
		if got := singleInstanceID("/Volumes/USB/opskat/data"); got == singleInstanceBaseID {
			t.Errorf("便携 id 与已安装 id 相同 (%q)：会被静默 exit(0)", got)
		}
	})

	t.Run("不同便携目录 id 不同", func(t *testing.T) {
		a := singleInstanceID("/Volumes/USB/opskat/data")
		b := singleInstanceID("/Volumes/USB/opskat-2/data")
		if a == b {
			t.Errorf("两个便携目录 id 相同 (%q)", a)
		}
	})

	t.Run("同一目录 id 稳定", func(t *testing.T) {
		if a, b := singleInstanceID("/opt/opskat/data"), singleInstanceID("/opt/opskat/data"); a != b {
			t.Errorf("id 不稳定: %q != %q", a, b)
		}
	})

	// id 会被 Wails 用作 Windows 命名 mutex，并在 Linux 侧派生 dbus 名，
	// 必须只含安全字符且不能过长。
	t.Run("id 是文件名/mutex 安全的短字符串", func(t *testing.T) {
		got := singleInstanceID("/Volumes/USB/opskat/data")
		if !regexp.MustCompile(`^com\.opskat\.desktop\.[0-9a-f]{8}$`).MatchString(got) {
			t.Errorf("singleInstanceID = %q, 期望 com.opskat.desktop.<8位十六进制>", got)
		}
	})
}

func TestInitialWindowSizeUsesSavedSizeWithMinimumFallbacks(t *testing.T) {
	t.Parallel()

	width, height := initialWindowSize(&bootstrap.AppConfig{
		WindowWidth:  minWindowWidth + 120,
		WindowHeight: minWindowHeight + 80,
	})
	if width != minWindowWidth+120 {
		t.Fatalf("width = %d, want %d", width, minWindowWidth+120)
	}
	if height != minWindowHeight+80 {
		t.Fatalf("height = %d, want %d", height, minWindowHeight+80)
	}

	width, height = initialWindowSize(&bootstrap.AppConfig{
		WindowWidth:  minWindowWidth - 1,
		WindowHeight: minWindowHeight - 1,
	})
	if width != defaultWindowWidth {
		t.Fatalf("width below minimum = %d, want default %d", width, defaultWindowWidth)
	}
	if height != defaultWindowHeight {
		t.Fatalf("height below minimum = %d, want default %d", height, defaultWindowHeight)
	}
}

func TestResolveBootstrap(t *testing.T) {
	Convey("with e2e env overrides set", t, func() {
		t.Setenv("OPSKAT_DATA_DIR", "/tmp/opskat-e2e-xyz")
		t.Setenv("OPSKAT_MASTER_KEY", "test-master-key")
		t.Setenv("OPSKAT_E2E", "1")

		dataDir, opts, disableSingleInstance, err := resolveBootstrap()

		So(err, ShouldBeNil)
		So(dataDir, ShouldEqual, "/tmp/opskat-e2e-xyz")
		So(opts.DataDir, ShouldEqual, "/tmp/opskat-e2e-xyz")
		So(opts.MasterKey, ShouldEqual, "test-master-key")
		So(disableSingleInstance, ShouldBeTrue)
	})

	Convey("with no env overrides", t, func() {
		t.Setenv("OPSKAT_DATA_DIR", "")
		t.Setenv("OPSKAT_MASTER_KEY", "")
		t.Setenv("OPSKAT_E2E", "")

		dataDir, opts, disableSingleInstance, err := resolveBootstrap()

		So(err, ShouldBeNil)
		So(dataDir, ShouldEqual, bootstrap.AppDataDir())
		So(opts.DataDir, ShouldEqual, bootstrap.AppDataDir())
		So(opts.MasterKey, ShouldEqual, "")
		So(disableSingleInstance, ShouldBeFalse)
	})
}

// TestResolveBootstrapRefusesProductionDataDir 锁定数据隔离硬闸：OPSKAT_E2E=1 是
// 「这是一次验证运行」的标记，验证运行绝不能落在用户真实的数据目录上——那里有真实
// 资产清单、加密凭据、master.key 和审计日志。约定（"记得先备份"）挡不住这件事，
// 所以在 boot 前直接拒绝启动。
func TestResolveBootstrapRefusesProductionDataDir(t *testing.T) {
	Convey("OPSKAT_E2E=1 但没有覆盖数据目录时拒绝启动", t, func() {
		t.Setenv("OPSKAT_DATA_DIR", "")
		t.Setenv("OPSKAT_MASTER_KEY", "test-master-key")
		t.Setenv("OPSKAT_E2E", "1")

		_, _, _, err := resolveBootstrap()

		So(err, ShouldNotBeNil)
		So(err.Error(), ShouldContainSubstring, "OPSKAT_DATA_DIR")
	})

	Convey("OPSKAT_E2E=1 显式指向真实数据目录时拒绝启动", t, func() {
		t.Setenv("OPSKAT_DATA_DIR", bootstrap.AppDataDir())
		t.Setenv("OPSKAT_MASTER_KEY", "test-master-key")
		t.Setenv("OPSKAT_E2E", "1")

		_, _, _, err := resolveBootstrap()

		So(err, ShouldNotBeNil)
	})

	Convey("真实数据目录带尾斜杠 / . 段时同样拒绝启动", t, func() {
		// 字符串比较挡不住 `<dir>/.`——真正的判据是文件系统身份（portable.SameDir）。
		// 目录不存在的机器（全新 clone）上 os.Stat 失败，此断言无从谈起，跳过。
		productionDir := bootstrap.AppDataDir()
		if info, statErr := os.Stat(productionDir); statErr != nil || !info.IsDir() {
			SkipSo(nil, ShouldBeNil)
			return
		}
		t.Setenv("OPSKAT_DATA_DIR", filepath.Join(productionDir, "."))
		t.Setenv("OPSKAT_MASTER_KEY", "test-master-key")
		t.Setenv("OPSKAT_E2E", "1")

		_, _, _, err := resolveBootstrap()

		So(err, ShouldNotBeNil)
	})

	Convey("OPSKAT_E2E 未设置时不干预正常启动", t, func() {
		t.Setenv("OPSKAT_DATA_DIR", "")
		t.Setenv("OPSKAT_MASTER_KEY", "")
		t.Setenv("OPSKAT_E2E", "")

		dataDir, _, _, err := resolveBootstrap()

		So(err, ShouldBeNil)
		So(dataDir, ShouldEqual, bootstrap.AppDataDir())
	})
}

func TestSaveExternalEditConfigUpdatesOnlyExternalEditFields(t *testing.T) {
	_, err := bootstrap.LoadConfig(t.TempDir())
	if err != nil {
		t.Fatalf("LoadConfig: %v", err)
	}
	if err := bootstrap.UpdateConfig(func(cfg *bootstrap.AppConfig) {
		cfg.DebugMode = true
		cfg.WindowWidth = 1440
		cfg.UpdateChannel = "beta"
		cfg.ExternalEditDefaultEditorID = "system-text"
		cfg.ExternalEditCleanupRetentionDays = 7
	}); err != nil {
		t.Fatalf("seed config: %v", err)
	}

	// Pass a config struct whose non-external-edit fields differ (simulating a stale snapshot);
	// saveExternalEditConfig must update ONLY the 5 ExternalEdit* fields atomically.
	stale := &bootstrap.AppConfig{
		DebugMode:                        false,
		WindowWidth:                      800,
		UpdateChannel:                    "stable",
		ExternalEditDefaultEditorID:      "vscode",
		ExternalEditWorkspaceRoot:        "/custom/workspace",
		ExternalEditCustomEditors:        []bootstrap.ExternalEditorConfig{{ID: "custom-1", Name: "My Editor", Path: "/bin/ed", Args: []string{"-e"}}},
		ExternalEditCleanupRetentionDays: 14,
		ExternalEditMaxReadFileSizeMB:    32,
	}
	if err := saveExternalEditConfig(stale); err != nil {
		t.Fatalf("saveExternalEditConfig: %v", err)
	}

	got := bootstrap.GetConfig()
	if !got.DebugMode || got.WindowWidth != 1440 || got.UpdateChannel != "beta" {
		t.Fatalf("unrelated AppConfig fields were clobbered: debug=%v width=%d channel=%q", got.DebugMode, got.WindowWidth, got.UpdateChannel)
	}
	if got.ExternalEditDefaultEditorID != "vscode" ||
		got.ExternalEditWorkspaceRoot != "/custom/workspace" ||
		got.ExternalEditCleanupRetentionDays != 14 ||
		got.ExternalEditMaxReadFileSizeMB != 32 ||
		len(got.ExternalEditCustomEditors) != 1 ||
		got.ExternalEditCustomEditors[0].ID != "custom-1" {
		t.Fatalf("ExternalEdit fields were not saved accurately: %+v", got)
	}
}
