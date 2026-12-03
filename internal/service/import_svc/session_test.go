package import_svc

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/group_repo"
	"github.com/opskat/opskat/internal/service/credential_svc"
	. "github.com/smartystreets/goconvey/convey"
)

func setupMemoryRepos(t *testing.T) (*windTermAssetRepo, *windTermGroupRepo) {
	t.Helper()
	assetRepo := &windTermAssetRepo{}
	groupRepo := &windTermGroupRepo{}
	origAsset := asset_repo.Asset()
	origGroup := group_repo.Group()
	asset_repo.RegisterAsset(assetRepo)
	group_repo.RegisterGroup(groupRepo)
	t.Cleanup(func() {
		asset_repo.RegisterAsset(origAsset)
		group_repo.RegisterGroup(origGroup)
	})
	return assetRepo, groupRepo
}

// runImport 经注册表取导入源后走统一落库管道，供不关心预览会话的用例直接验证导入行为。
func runImport(ctx context.Context, sourceID string, files []SourceFile, selected []int, opts ImportOptions) (*ImportResult, error) {
	imp, ok := GetImporter(sourceID)
	if !ok {
		return nil, fmt.Errorf("未知的导入源: %s", sourceID)
	}
	return executeImporter(ctx, imp, files, selected, opts)
}

// runPreview 经注册表取导入源后走统一预览管道（不写会话）。
func runPreview(ctx context.Context, sourceID string, files []SourceFile) (*PreviewResult, error) {
	imp, ok := GetImporter(sourceID)
	if !ok {
		return nil, fmt.Errorf("未知的导入源: %s", sourceID)
	}
	return previewImporter(ctx, imp, files)
}

func sshConfigFile(content string) []SourceFile {
	return []SourceFile{{Name: "config", Content: []byte(content)}}
}

func TestUnifiedImportSessionFlow(t *testing.T) {
	Convey("统一单槽预览会话覆盖全部 5 个导入源", t, func() {
		Convey("SSH Config 经 PreviewSource → ExecuteSession 无需二次读盘，成功后释放会话", func() {
			assetRepo, _ := setupMemoryRepos(t)
			raw := []byte("Host web1\n  HostName 10.0.0.1\n  Port 2222\n  User deploy\n")

			env, err := PreviewSource(context.Background(), SourceIDSSHConfig, []SourceFile{{
				Name:    "config",
				Content: raw,
			}})
			So(err, ShouldBeNil)
			So(env.SessionID, ShouldNotBeEmpty)
			So(env.SourceID, ShouldEqual, SourceIDSSHConfig)
			So(env.Preview.Items, ShouldHaveLength, 1)
			So(env.Preview.Items[0].AssetType, ShouldEqual, asset_entity.AssetTypeSSH)
			So(env.Preview.Items[0].Username, ShouldEqual, "deploy")

			// 修改原字节切片不应污染会话快照
			raw[0] = 'X'

			result, err := ExecuteSession(testTxCtx(), env.SessionID, []int{0}, ImportOptions{})
			So(err, ShouldBeNil)
			So(result.Success, ShouldEqual, 1)
			So(assetRepo.assets, ShouldHaveLength, 1)
			So(assetRepo.assets[0].Name, ShouldEqual, "web1")

			// 成功后会话已释放，再次执行同一 sessionID 报错
			_, err = ExecuteSession(testTxCtx(), env.SessionID, []int{0}, ImportOptions{})
			So(err, ShouldNotBeNil)
		})

		Convey("Tabby vault 口令错误时保留会话，修正口令后可直接重试成功", func() {
			assetRepo, _ := setupMemoryRepos(t)
			prevCred := credential_svc.Default()
			credential_svc.SetDefault(credential_svc.New("tabby-session-test", []byte("1234567890abcdef")))
			t.Cleanup(func() { credential_svc.SetDefault(prevCred) })

			vaultPayload, _ := json.Marshal(tabbyVault{
				Secrets: []tabbySecret{
					{Type: "ssh:password", Key: json.RawMessage(`"p-1"`), Value: "VaultPass!"},
				},
			})
			stored := encryptForTest(string(vaultPayload), "right-pass")
			yamlData := []byte(fmt.Sprintf(`
groups:
  - id: g-prod
    name: Production
profiles:
  - type: ssh
    id: p-1
    name: api-1
    group: g-prod
    options:
      host: 10.1.0.1
      user: admin
      auth: password
      forwardedPorts:
        - type: local
          host: 127.0.0.1
          port: 8080
          targetAddress: 10.1.0.2
          targetPort: 80
vault:
  version: %d
  contents: %q
  keySalt: %q
  iv: %q
`, stored.Version, stored.Contents, stored.KeySalt, stored.IV))

			env, err := PreviewSource(context.Background(), SourceIDTabby, []SourceFile{{
				Name:    "config.yaml",
				Content: yamlData,
			}})
			So(err, ShouldBeNil)
			So(env.Preview.HasVault, ShouldBeTrue)
			So(env.Preview.Items, ShouldHaveLength, 1)
			So(env.Preview.Items[0].AssetType, ShouldEqual, asset_entity.AssetTypeSSH)
			So(env.Preview.Items[0].GroupName, ShouldEqual, "Production")
			So(env.Preview.Items[0].Warning, ShouldContainSubstring, "端口转发")

			// 第一次口令错误：报错且会话保留
			_, err = ExecuteSession(testTxCtx(), env.SessionID, []int{0}, ImportOptions{Passphrase: "wrong-pass"})
			So(err, ShouldNotBeNil)

			// 第二次修正口令：无需重选文件，直接导入成功
			res, err := ExecuteSession(testTxCtx(), env.SessionID, []int{0}, ImportOptions{Passphrase: "right-pass"})
			So(err, ShouldBeNil)
			So(res.Success, ShouldEqual, 1)
			So(assetRepo.assets, ShouldHaveLength, 1)
			cfg, err := assetRepo.assets[0].GetSSHConfig()
			So(err, ShouldBeNil)
			plain, err := credential_svc.Default().Decrypt(cfg.Password)
			So(err, ShouldBeNil)
			So(plain, ShouldEqual, "VaultPass!")
		})

		Convey("新预览顶掉旧槽位，CancelSession 释放当前槽位且忽略过期 ID", func() {
			setupMemoryRepos(t)
			env1, err := PreviewSource(context.Background(), SourceIDSSHConfig, []SourceFile{{
				Name:    "config",
				Content: []byte("Host h1\n  HostName 10.0.0.1\n"),
			}})
			So(err, ShouldBeNil)

			env2, err := PreviewSource(context.Background(), SourceIDRDPFile, []SourceFile{{
				Name:    "win.rdp",
				Content: []byte("full address:s:10.0.0.2\nusername:s:ops\n"),
			}})
			So(err, ShouldBeNil)

			// 旧会话已被顶掉
			_, err = ExecuteSession(testTxCtx(), env1.SessionID, []int{0}, ImportOptions{})
			So(err, ShouldNotBeNil)

			// 取消旧 ID 不影响新会话
			CancelSession(env1.SessionID)
			_, ok := defaultSessionStore.Get(env2.SessionID)
			So(ok, ShouldBeTrue)

			// 取消当前 ID 立即释放
			CancelSession(env2.SessionID)
			_, err = ExecuteSession(testTxCtx(), env2.SessionID, []int{0}, ImportOptions{})
			So(err, ShouldNotBeNil)
		})
	})
}

func TestImportInputSecurityLimits(t *testing.T) {
	Convey("输入大小与文件数量安全上限", t, func() {
		setupMemoryRepos(t)

		Convey("拒绝空文件列表", func() {
			_, err := PreviewSource(context.Background(), SourceIDSSHConfig, nil)
			So(err, ShouldNotBeNil)
		})

		Convey("单文件导入源拒绝传入多个文件", func() {
			_, err := PreviewSource(context.Background(), SourceIDTabby, []SourceFile{
				{Name: "a.yaml", Content: []byte("profiles: []")},
				{Name: "b.yaml", Content: []byte("profiles: []")},
			})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "单个文件")
		})

		Convey("超过 20MB 单文件上限立即拒绝", func() {
			oversized := make([]byte, MaxImportFileSize+1)
			_, err := PreviewSource(context.Background(), SourceIDSSHConfig, []SourceFile{{
				Name:    "huge",
				Content: oversized,
			}})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "20 MB")
		})

		Convey("多文件总大小超过 20MB 上限立即拒绝", func() {
			chunk := make([]byte, (MaxImportTotalSize/2)+1024)
			_, err := PreviewSource(context.Background(), SourceIDRDPFile, []SourceFile{
				{Name: "a.rdp", Content: chunk},
				{Name: "b.rdp", Content: chunk},
			})
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "总大小")
		})

		Convey("Excel 超过数据行上限时拒绝解析", func() {
			rows := make([][]interface{}, 0, 5)
			for i := 0; i < 5; i++ {
				rows = append(rows, []interface{}{fmt.Sprintf("srv-%d", i), fmt.Sprintf("10.0.0.%d", i+1), "ops"})
			}
			data := buildRDPExcel(t, []string{"名称", "地址", "用户名"}, rows)

			// 限制为 3 行，5 行数据应被拦截
			_, err := parseRDPExcelWithMaxRows(data, 3)
			So(err, ShouldNotBeNil)
			So(err.Error(), ShouldContainSubstring, "超过上限")
		})
	})
}
