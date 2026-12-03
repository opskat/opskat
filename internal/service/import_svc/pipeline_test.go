package import_svc

import (
	"context"
	"errors"
	"testing"

	"github.com/opskat/opskat/internal/assetconn"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/pkg/dbutil"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	. "github.com/smartystreets/goconvey/convey"
)

func testTxCtx() context.Context {
	return dbutil.WithTransactionRunner(context.Background(), func(ctx context.Context, fn func(context.Context) error) error {
		return fn(ctx)
	})
}

func TestConflictPolicies(t *testing.T) {
	Convey("导入冲突策略（skip / overwrite / duplicate）", t, func() {
		Convey("duplicate 策略保留既有资产并自动追加去重后缀插入新副本", func() {
			assetRepo, _ := setupMemoryRepos(t)
			existing := newWindTermAsset(1, "prod-web", 0, &asset_entity.SSHConfig{
				Host: "10.0.0.1", Port: 22, Username: "deploy", AuthType: asset_entity.AuthTypePassword,
				Password: "old-secret",
			})
			existingCopy := newWindTermAsset(2, "prod-web (2)", 0, &asset_entity.SSHConfig{
				Host: "10.0.0.99", Port: 22, Username: "deploy", AuthType: asset_entity.AuthTypePassword,
			})
			assetRepo.assets = []*asset_entity.Asset{existing, existingCopy}
			assetRepo.nextID = 3

			env, err := PreviewSource(context.Background(), SourceIDSSHConfig, []SourceFile{{
				Name:    "config",
				Content: []byte("Host prod-web\n  HostName 10.0.0.1\n  User deploy\n"),
			}})
			So(err, ShouldBeNil)
			So(env.Preview.Items[0].Exists, ShouldBeTrue)

			res, err := ExecuteSession(testTxCtx(), env.SessionID, []int{0}, ImportOptions{
				ConflictPolicy: ConflictPolicyDuplicate,
			})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)
			So(res.Skipped, ShouldEqual, 0)
			So(res.Failed, ShouldEqual, 0)
			So(res.Items, ShouldHaveLength, 1)
			So(res.Items[0].Status, ShouldEqual, ImportStatusImported)
			// prod-web 与 prod-web (2) 均已占用，自动递增到 prod-web (3)
			So(res.Items[0].Name, ShouldEqual, "prod-web (3)")
			So(assetRepo.assets, ShouldHaveLength, 3)
			So(assetRepo.assets[2].Name, ShouldEqual, "prod-web (3)")
			// 原资产完好无损
			origCfg, _ := assetRepo.assets[0].GetSSHConfig()
			So(origCfg.Password, ShouldEqual, "old-secret")
		})

		Convey("非法冲突策略返回明确错误", func() {
			setupMemoryRepos(t)
			_, err := runImport(testTxCtx(), SourceIDSSHConfig, []SourceFile{{Name: "config", Content: []byte("Host a\n  HostName 10.0.0.1\n")}}, []int{0}, ImportOptions{
				ConflictPolicy: "invalid_policy",
			})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "冲突策略")
		})

		Convey("Agent 认证资产被携带新密钥的覆盖导入替换后仍通过 Asset.Validate", func() {
			assetRepo, _ := setupMemoryRepos(t)
			existing := newWindTermAsset(1, "agent-box", 0, &asset_entity.SSHConfig{
				Host: "10.0.0.5", Port: 22, Username: "ops",
				AuthType:                 asset_entity.AuthTypeAgent,
				AgentSourceID:            7,
				AgentKeyFingerprint:      "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
				KeepAliveIntervalSeconds: 45,
				RestoreCwdOnReconnect:    true,
				StartupCommand:           "cd /srv",
				Shell:                    asset_entity.SSHShellPowerShell,
				AgentForwarding:          true,
				AgentForwardSourceID:     8,
			})
			assetRepo.assets = []*asset_entity.Asset{existing}
			assetRepo.nextID = 2

			res, err := runImport(testTxCtx(), SourceIDSSHConfig, []SourceFile{{Name: "config", Content: []byte(
				"Host agent-box-new\n  HostName 10.0.0.5\n  User ops\n  IdentityFile ~/.ssh/id_ed25519\n",
			)}}, []int{0}, ImportOptions{ConflictPolicy: ConflictPolicyOverwrite})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)

			cfg, err := assetRepo.assets[0].GetSSHConfig()
			So(err, ShouldBeNil)
			So(cfg.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(cfg.AgentSourceID, ShouldEqual, 0)
			So(cfg.AgentKeyFingerprint, ShouldEqual, "")
			// 非认证类 OpsKat 高级配置全部保留
			So(cfg.KeepAliveIntervalSeconds, ShouldEqual, 45)
			So(cfg.RestoreCwdOnReconnect, ShouldBeTrue)
			So(cfg.StartupCommand, ShouldEqual, "cd /srv")
			So(cfg.Shell, ShouldEqual, asset_entity.SSHShellPowerShell)
			So(cfg.AgentForwarding, ShouldBeTrue)
			So(cfg.AgentForwardSourceID, ShouldEqual, 8)
		})

		Convey("RDP 覆盖保留未指定分辨率及 SSHAssetID/Proxy/ProxyChain", func() {
			assetRepo, _ := setupMemoryRepos(t)
			existing := &asset_entity.Asset{ID: 5, Name: "old-rdp", Type: asset_entity.AssetTypeRDP, Status: asset_entity.StatusActive}
			So(existing.SetRDPConfig(&asset_entity.RDPConfig{
				Host: "10.2.0.1", Port: 3389, Username: "admin",
				Password: "enc", CredentialID: 11,
				Width: 2560, Height: 1440, Clipboard: true,
				SSHAssetID: 33,
				Proxy:      &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080},
			}), ShouldBeNil)
			assetRepo.assets = []*asset_entity.Asset{existing}
			assetRepo.nextID = 6

			res, err := runImport(testTxCtx(), SourceIDRDPFile, []SourceFile{{
				Name:    "updated.rdp",
				Content: []byte("full address:s:10.2.0.1\nusername:s:admin\nredirectclipboard:i:0\n"),
			}}, []int{0}, ImportOptions{ConflictPolicy: ConflictPolicyOverwrite})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)

			cfg, _ := assetRepo.assets[0].GetRDPConfig()
			So(cfg.Width, ShouldEqual, 2560)
			So(cfg.Height, ShouldEqual, 1440)
			So(cfg.SSHAssetID, ShouldEqual, 33)
			So(cfg.Password, ShouldEqual, "enc")
			So(cfg.CredentialID, ShouldEqual, 11)
			So(cfg.Proxy, ShouldNotBeNil)
			So(cfg.Clipboard, ShouldBeFalse)
		})
	})
}

func TestTargetGroupIDMounting(t *testing.T) {
	Convey("TargetGroupID 目标父分组挂载", t, func() {
		Convey("非空 TargetGroupID 将源分组树与无分组资产全部挂载到父分组下", func() {
			assetRepo, groupRepo := setupMemoryRepos(t)
			groupRepo.groups = []*group_entity.Group{
				{ID: 100, Name: "外部迁移", ParentID: 0},
			}
			groupRepo.nextID = 101

			// WindTerm 既有嵌套分组又有无分组项
			data := []byte(`[
  {"session.group":"Dogyun>物理服务器","session.label":"K3S","session.protocol":"SSH","session.target":"ops@10.0.0.1"},
  {"session.label":"Standalone","session.protocol":"SSH","session.target":"ops@10.0.0.2"}
]`)
			env, err := PreviewSource(context.Background(), SourceIDWindTerm, []SourceFile{{
				Name:    "user.sessions",
				Content: data,
			}})
			So(err, ShouldBeNil)
			So(env.Preview.Items[0].GroupName, ShouldEqual, "Dogyun > 物理服务器")
			So(env.Preview.Items[0].Warning, ShouldBeEmpty) // 已从 target 提取用户名，不告警默认 root

			res, err := ExecuteSession(testTxCtx(), env.SessionID, []int{0, 1}, ImportOptions{
				TargetGroupID: 100,
			})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 2)

			// 顶层 "Dogyun" 挂在 100 下，"物理服务器" 挂在 "Dogyun" 下
			So(groupRepo.groups, ShouldHaveLength, 3)
			So(groupRepo.groups[1].Name, ShouldEqual, "Dogyun")
			So(groupRepo.groups[1].ParentID, ShouldEqual, 100)
			So(groupRepo.groups[2].Name, ShouldEqual, "物理服务器")
			So(groupRepo.groups[2].ParentID, ShouldEqual, groupRepo.groups[1].ID)

			// K3S 在 "物理服务器" 下；Standalone 直接在 100 下
			So(assetRepo.assets, ShouldHaveLength, 2)
			So(assetRepo.assets[0].GroupID, ShouldEqual, groupRepo.groups[2].ID)
			So(assetRepo.assets[1].GroupID, ShouldEqual, 100)
		})

		Convey("不存在的 TargetGroupID 在落库前拒绝，不创建任何资产或分组", func() {
			assetRepo, groupRepo := setupMemoryRepos(t)
			_, err := runImport(testTxCtx(), SourceIDSSHConfig, []SourceFile{{Name: "config", Content: []byte("Host web\n  HostName 10.0.0.1\n")}}, []int{0}, ImportOptions{
				TargetGroupID: 999,
			})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "目标分组不存在")
			So(assetRepo.assets, ShouldBeEmpty)
			So(groupRepo.groups, ShouldBeEmpty)
		})

		Convey("负数 TargetGroupID 立即拒绝", func() {
			setupMemoryRepos(t)
			_, err := runImport(testTxCtx(), SourceIDSSHConfig, []SourceFile{{Name: "config", Content: []byte("Host web\n  HostName 10.0.0.1\n")}}, []int{0}, ImportOptions{
				TargetGroupID: -1,
			})
			So(err, ShouldNotBeNil)
		})
	})
}

func TestPostCommitInvalidationAndJumpHostBackfill(t *testing.T) {
	Convey("覆盖更新后仅在事务提交后触发一次连接失效，且支持跳板机回填", t, func() {
		assetRepo, _ := setupMemoryRepos(t)
		existing := newWindTermAsset(10, "bastion", 0, &asset_entity.SSHConfig{
			Host: "10.0.0.1", Port: 22, Username: "ops", AuthType: asset_entity.AuthTypePassword,
		})
		assetRepo.assets = []*asset_entity.Asset{existing}
		assetRepo.nextID = 11

		var invalidated []int64
		const hookName = "test-import-invalidator"
		assetconn.RegisterInvalidator(hookName, func(_ context.Context, assetID int64) error {
			invalidated = append(invalidated, assetID)
			return nil
		})
		t.Cleanup(func() { assetconn.UnregisterForTest(hookName) })

		Convey("覆盖已有资产 + 跳板机回填在提交后仅触发一次 Invalidate", func() {
			cfg := []byte(`
Host bastion
  HostName 10.0.0.1
  User ops

Host internal
  HostName 10.0.0.2
  User deploy
  ProxyJump bastion
`)
			res, err := runImport(testTxCtx(), SourceIDSSHConfig, []SourceFile{{Name: "config", Content: cfg}}, []int{0, 1}, ImportOptions{
				ConflictPolicy: ConflictPolicyOverwrite,
			})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 2)
			So(invalidated, ShouldResemble, []int64{10})

			// 验证 internal 的 JumpHostID 已回填指向 bastion (ID=10)
			So(assetRepo.assets, ShouldHaveLength, 2)
			internalCfg, err := assetRepo.assets[1].GetSSHConfig()
			So(err, ShouldBeNil)
			So(internalCfg.JumpHostID, ShouldEqual, 10)
		})

		Convey("事务失败回滚时不触发 Invalidate", func() {
			rollbackCtx := dbutil.WithTransactionRunner(context.Background(), func(ctx context.Context, fn func(context.Context) error) error {
				_ = fn(ctx)
				return errors.New("tx commit failed")
			})

			_, err := runImport(rollbackCtx, SourceIDSSHConfig, []SourceFile{{Name: "config", Content: []byte("Host bastion\n  HostName 10.0.0.1\n  User ops\n")}}, []int{0}, ImportOptions{
				ConflictPolicy: ConflictPolicyOverwrite,
			})
			So(err, ShouldNotBeNil)
			So(invalidated, ShouldBeEmpty)
		})
	})
}

func TestWindTermCrossPlatformKeyAndUserWarnings(t *testing.T) {
	Convey("WindTerm 跨平台密钥路径与默认用户名告警矩阵", t, func() {
		Convey("macOS 优先 ssh.identityFilePath.macos，仅 Windows 路径时回退密码并告警", func() {
			entry := normalizeWindTermSessionForOS(windTermSession{
				Protocol:            "SSH",
				Target:              "10.0.0.1",
				User:                "alice",
				IdentityFileWindows: `C:\Users\alice\.ssh\id_rsa`,
				IdentityFileMacOS:   "/Users/alice/.ssh/id_ed25519",
			}, "darwin")
			So(entry.Username, ShouldEqual, "alice")
			So(entry.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(entry.PrivateKeys, ShouldResemble, []string{"/Users/alice/.ssh/id_ed25519"})
			So(entry.Warning, ShouldBeEmpty)

			winOnly := normalizeWindTermSessionForOS(windTermSession{
				Protocol:            "SSH",
				Target:              "10.0.0.1",
				User:                "alice",
				IdentityFileWindows: `C:\Users\alice\.ssh\id_rsa`,
			}, "darwin")
			So(winOnly.AuthType, ShouldEqual, asset_entity.AuthTypePassword)
			So(winOnly.PrivateKeys, ShouldBeEmpty)
			So(winOnly.Warning, ShouldContainSubstring, "密钥路径")
		})

		Convey("Linux 优先 ssh.identityFilePath.linux 并支持通用 ssh.identityFilePath 回退", func() {
			entry := normalizeWindTermSessionForOS(windTermSession{
				Protocol:          "SSH",
				Target:            "10.0.0.2",
				SSHUser:           "ubuntu",
				IdentityFileLinux: "/home/ubuntu/.ssh/id_rsa",
			}, "linux")
			So(entry.Username, ShouldEqual, "ubuntu")
			So(entry.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(entry.PrivateKeys, ShouldResemble, []string{"/home/ubuntu/.ssh/id_rsa"})

			generic := normalizeWindTermSessionForOS(windTermSession{
				Protocol:     "SSH",
				Target:       "10.0.0.3",
				IdentityFile: "~/.ssh/common_key",
			}, "linux")
			So(generic.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(generic.PrivateKeys, ShouldHaveLength, 1)
			// 未提供用户名时明确记录默认 root 提示
			So(generic.Username, ShouldEqual, "root")
			So(generic.Warning, ShouldContainSubstring, "root")
		})

		Convey("Windows 跳过纯 POSIX 绝对路径，保留 ~ 路径与 Windows 路径", func() {
			posixOnly := normalizeWindTermSessionForOS(windTermSession{
				Protocol:          "SSH",
				Target:            "ops@10.0.0.4",
				IdentityFileLinux: "/home/ops/.ssh/id_rsa",
			}, "windows")
			So(posixOnly.AuthType, ShouldEqual, asset_entity.AuthTypePassword)
			So(posixOnly.PrivateKeys, ShouldBeEmpty)
			So(posixOnly.Warning, ShouldContainSubstring, "密钥路径")

			tilde := normalizeWindTermSessionForOS(windTermSession{
				Protocol:          "SSH",
				Target:            "ops@10.0.0.4",
				IdentityFileMacOS: "~/.ssh/id_ed25519",
			}, "windows")
			So(tilde.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(tilde.PrivateKeys, ShouldHaveLength, 1)
			So(tilde.Warning, ShouldBeEmpty)
		})
	})
}

func effectiveSSHRoute(t *testing.T, asset *asset_entity.Asset) *asset_entity.ProxyChainConfig {
	t.Helper()
	cfg, err := asset.GetSSHConfig()
	So(err, ShouldBeNil)
	return asset_entity.EffectiveProxyChain(cfg.ProxyChain, cfg.JumpHostID, cfg.Proxy)
}

func TestOverwriteImportedRoutingTakesEffect(t *testing.T) {
	Convey("覆盖导入：导入项自带路由时以导入路由生效，不被旧代理链遮蔽", t, func() {
		assetRepo, _ := setupMemoryRepos(t)
		oldChain := &asset_entity.ProxyChainConfig{Layers: []asset_entity.ProxyChainLayer{{
			ID: "old-proxy", Type: asset_entity.ProxyChainLayerSOCKS5, Host: "old-proxy.example", Port: 1080,
		}}}
		bastion2 := newWindTermAsset(20, "bastion2", 0, &asset_entity.SSHConfig{
			Host: "10.0.0.20", Port: 22, Username: "ops", AuthType: asset_entity.AuthTypePassword,
		})
		web1 := newWindTermAsset(21, "web1", 0, &asset_entity.SSHConfig{
			Host: "10.0.0.21", Port: 22, Username: "ops", AuthType: asset_entity.AuthTypePassword,
			ProxyChain: oldChain,
		})
		assetRepo.assets = []*asset_entity.Asset{bastion2, web1}
		assetRepo.nextID = 22

		Convey("ssh_config 新 ProxyJump 生效（跳板机在第二轮回填）", func() {
			res, err := runImport(testTxCtx(), SourceIDSSHConfig, sshConfigFile(`
Host web1
  HostName 10.0.0.21
  User ops
  ProxyJump bastion2

Host bastion2
  HostName 10.0.0.20
  User ops
`), []int{0, 1}, ImportOptions{ConflictPolicy: ConflictPolicyOverwrite})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 2)

			route := effectiveSSHRoute(t, assetRepo.assets[1])
			So(route, ShouldNotBeNil)
			So(route.Layers, ShouldHaveLength, 1)
			So(route.Layers[0].Type, ShouldEqual, asset_entity.ProxyChainLayerSSH)
			So(route.Layers[0].SSHAssetID, ShouldEqual, 20)
		})

		Convey("Tabby SOCKS 代理生效", func() {
			res, err := runImport(testTxCtx(), SourceIDTabby, []SourceFile{{Name: "config.yaml", Content: []byte(`
profiles:
  - type: ssh
    name: web1
    options:
      host: 10.0.0.21
      user: ops
      socksProxyHost: new-proxy.example
      socksProxyPort: 1081
`)}}, []int{0}, ImportOptions{ConflictPolicy: ConflictPolicyOverwrite})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)

			route := effectiveSSHRoute(t, assetRepo.assets[1])
			So(route, ShouldNotBeNil)
			So(route.Layers, ShouldHaveLength, 1)
			So(route.Layers[0].Type, ShouldEqual, asset_entity.ProxyChainLayerSOCKS5)
			So(route.Layers[0].Host, ShouldEqual, "new-proxy.example")
			So(route.Layers[0].Port, ShouldEqual, 1081)
		})

		Convey("导入项不含路由时保留 OpsKat 中配置的代理链", func() {
			res, err := runImport(testTxCtx(), SourceIDSSHConfig, sshConfigFile(
				"Host web1\n  HostName 10.0.0.21\n  User ops\n",
			), []int{0}, ImportOptions{ConflictPolicy: ConflictPolicyOverwrite})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)

			route := effectiveSSHRoute(t, assetRepo.assets[1])
			So(route, ShouldNotBeNil)
			So(route.Layers, ShouldHaveLength, 1)
			So(route.Layers[0].Host, ShouldEqual, "old-proxy.example")
		})
	})
}

func TestSkippedEntryStillResolvesJumpHostReference(t *testing.T) {
	Convey("skip 策略下被跳过的已存在条目仍作为同批跳板机引用目标", t, func() {
		assetRepo, _ := setupMemoryRepos(t)
		// 与导入的 bastion 连接完全相同，但名字不同
		bastionProd := newWindTermAsset(1, "Bastion Prod", 0, &asset_entity.SSHConfig{
			Host: "10.0.0.1", Port: 22, Username: "ops", AuthType: asset_entity.AuthTypePassword,
		})
		// 名字恰好叫 bastion，但是一台无关主机
		unrelated := newWindTermAsset(2, "bastion", 0, &asset_entity.SSHConfig{
			Host: "10.9.9.9", Port: 22, Username: "other", AuthType: asset_entity.AuthTypePassword,
		})
		assetRepo.assets = []*asset_entity.Asset{bastionProd, unrelated}
		assetRepo.nextID = 3

		res, err := runImport(testTxCtx(), SourceIDSSHConfig, sshConfigFile(`
Host bastion
  HostName 10.0.0.1
  User ops

Host web
  HostName 10.0.0.2
  User ops
  ProxyJump bastion
`), []int{0, 1}, ImportOptions{ConflictPolicy: ConflictPolicySkip})
		So(err, ShouldBeNil)
		So(res.Skipped, ShouldEqual, 1)
		So(res.Success, ShouldEqual, 1)

		So(assetRepo.assets, ShouldHaveLength, 3)
		webCfg, err := assetRepo.assets[2].GetSSHConfig()
		So(err, ShouldBeNil)
		So(webCfg.JumpHostID, ShouldEqual, 1)
	})
}

// failingUpdateAssetRepo 让 Update 失败，模拟跳板机回填写库出错
type failingUpdateAssetRepo struct {
	*windTermAssetRepo
}

func (failingUpdateAssetRepo) Update(context.Context, *asset_entity.Asset) error {
	return errors.New("disk I/O error")
}

func TestJumpHostBackfillFailureIsSurfaced(t *testing.T) {
	Convey("跳板机回填写库失败时整批导入报错，不再记为导入成功", t, func() {
		memRepo, _ := setupMemoryRepos(t)
		asset_repo.RegisterAsset(failingUpdateAssetRepo{windTermAssetRepo: memRepo})

		res, err := runImport(testTxCtx(), SourceIDSSHConfig, sshConfigFile(`
Host bastion
  HostName 10.0.0.1
  User ops

Host web
  HostName 10.0.0.2
  User ops
  ProxyJump bastion
`), []int{0, 1}, ImportOptions{})
		So(err, ShouldNotBeNil)
		So(err.Error(), ShouldContainSubstring, "disk I/O error")
		So(res, ShouldBeNil)
	})
}

func TestRDPOverwriteUnreadableExistingConfig(t *testing.T) {
	Convey("覆盖 RDP 时已有配置无法解析则报错，不静默丢弃旧配置", t, func() {
		existing := &asset_entity.Asset{ID: 1, Name: "old", Type: asset_entity.AssetTypeRDP, Config: "{broken"}
		entry := &ParsedEntry{Name: "new", payload: &rdpImportPayload{Host: "10.0.0.1", Port: 3389, Username: "admin"}}

		err := rdpImportTarget{}.MergeOverwrite(existing, entry, "new", 0)
		So(err, ShouldNotBeNil)
		So(existing.Config, ShouldEqual, "{broken")
	})
}

func TestRDPOverwriteClipboardOwnedOnlyWhenSourceSpecifiesIt(t *testing.T) {
	Convey("覆盖 RDP 时剪贴板只在导入源明确给出时才覆盖", t, func() {
		seed := func(assetRepo *windTermAssetRepo) {
			existing := &asset_entity.Asset{ID: 5, Name: "old-rdp", Type: asset_entity.AssetTypeRDP, Status: asset_entity.StatusActive}
			So(existing.SetRDPConfig(&asset_entity.RDPConfig{
				Host: "10.2.0.1", Port: 3389, Username: "admin", Clipboard: false,
			}), ShouldBeNil)
			assetRepo.assets = []*asset_entity.Asset{existing}
			assetRepo.nextID = 6
		}
		clipboardAfter := func(sourceID string, files []SourceFile) bool {
			assetRepo, _ := setupMemoryRepos(t)
			seed(assetRepo)
			res, err := runImport(testTxCtx(), sourceID, files, []int{0}, ImportOptions{ConflictPolicy: ConflictPolicyOverwrite})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)
			cfg, err := assetRepo.assets[0].GetRDPConfig()
			So(err, ShouldBeNil)
			return cfg.Clipboard
		}

		Convey(".rdp 未写 redirectclipboard 时保留已关闭的剪贴板", func() {
			So(clipboardAfter(SourceIDRDPFile, []SourceFile{{
				Name: "a.rdp", Content: []byte("full address:s:10.2.0.1\nusername:s:admin\n"),
			}}), ShouldBeFalse)
		})

		Convey(".rdp 显式 redirectclipboard:i:1 时开启剪贴板", func() {
			So(clipboardAfter(SourceIDRDPFile, []SourceFile{{
				Name: "a.rdp", Content: []byte("full address:s:10.2.0.1\nusername:s:admin\nredirectclipboard:i:1\n"),
			}}), ShouldBeTrue)
		})

		Convey("Excel 没有剪贴板列时保留已关闭的剪贴板", func() {
			data := buildRDPExcel(t, []string{"地址", "用户名"}, [][]interface{}{{"10.2.0.1", "admin"}})
			So(clipboardAfter(SourceIDRDPExcel, []SourceFile{{Name: "rdp.xlsx", Content: data}}), ShouldBeFalse)
		})

		Convey("Excel 剪贴板列填「是」时开启剪贴板", func() {
			data := buildRDPExcel(t, []string{"地址", "用户名", "剪贴板"}, [][]interface{}{{"10.2.0.1", "admin", "是"}})
			So(clipboardAfter(SourceIDRDPExcel, []SourceFile{{Name: "rdp.xlsx", Content: data}}), ShouldBeTrue)
		})
	})
}

// rdpJumpHostStubImporter 产出声明了跳板机的 RDP 条目，模拟导入源与目标能力不匹配
type rdpJumpHostStubImporter struct{}

func (rdpJumpHostStubImporter) Descriptor() ImporterDescriptor {
	return ImporterDescriptor{ID: "rdp_jump_stub", MultiFile: true}
}

func (rdpJumpHostStubImporter) Parse([]SourceFile, ParseOptions) (*ParsedBatch, error) {
	return &ParsedBatch{
		Entries: []ParsedEntry{{
			Index: 0, Name: "win", JumpHostRef: "bastion",
			payload: &rdpImportPayload{Host: "10.3.0.1", Port: 3389, Username: "admin"},
		}},
		target: defaultRDPTarget,
	}, nil
}

func TestJumpHostRefOnTargetWithoutJumpHostSupportFails(t *testing.T) {
	Convey("导入目标不支持跳板机而条目声明了跳板机时整批报错，不静默丢弃引用", t, func() {
		setupMemoryRepos(t)

		res, err := executeImporter(testTxCtx(), rdpJumpHostStubImporter{}, []SourceFile{{Name: "x"}}, []int{0}, ImportOptions{})
		So(err, ShouldNotBeNil)
		So(err.Error(), ShouldContainSubstring, "跳板机")
		So(res, ShouldBeNil)
	})
}

func TestImportedAssetDefaults(t *testing.T) {
	Convey("导入源缺省端口 / 用户名 / 分辨率 / 图标与手工新建资产一致", t, func() {
		importOne := func(sourceID string, files []SourceFile) *asset_entity.Asset {
			assetRepo, _ := setupMemoryRepos(t)
			res, err := runImport(testTxCtx(), sourceID, files, []int{0}, ImportOptions{})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)
			So(assetRepo.assets, ShouldHaveLength, 1)
			return assetRepo.assets[0]
		}
		sshCases := map[string][]SourceFile{
			SourceIDSSHConfig: sshConfigFile("Host web\n  HostName 10.4.0.1\n"),
			SourceIDTabby:     {{Name: "config.yaml", Content: []byte("profiles:\n  - type: ssh\n    name: web\n    options:\n      host: 10.4.0.1\n")}},
			SourceIDWindTerm:  {{Name: "user.sessions", Content: []byte(`[{"session.protocol":"SSH","session.label":"web","session.target":"10.4.0.1"}]`)}},
		}
		for sourceID, files := range sshCases {
			Convey(sourceID+" 未写端口与用户名时用 22 / root，图标 server", func() {
				asset := importOne(sourceID, files)
				So(asset.Icon, ShouldEqual, "server")
				cfg, err := asset.GetSSHConfig()
				So(err, ShouldBeNil)
				So(cfg.Port, ShouldEqual, 22)
				So(cfg.Username, ShouldEqual, "root")
			})
		}

		rdpCases := map[string][]SourceFile{
			SourceIDRDPFile:  {{Name: "win.rdp", Content: []byte("full address:s:10.4.0.2\nusername:s:admin\n")}},
			SourceIDRDPExcel: {{Name: "rdp.xlsx", Content: buildRDPExcel(t, []string{"地址", "用户名"}, [][]interface{}{{"10.4.0.2", "admin"}})}},
		}
		for sourceID, files := range rdpCases {
			Convey(sourceID+" 未写端口与分辨率时用 3389 / 1280×720，图标 monitor-up", func() {
				asset := importOne(sourceID, files)
				So(asset.Icon, ShouldEqual, "monitor-up")
				cfg, err := asset.GetRDPConfig()
				So(err, ShouldBeNil)
				So(cfg.Port, ShouldEqual, 3389)
				So(cfg.Width, ShouldEqual, 1280)
				So(cfg.Height, ShouldEqual, 720)
			})
		}
	})
}
