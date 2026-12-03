package import_svc

import (
	"testing"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	. "github.com/smartystreets/goconvey/convey"
)

func TestApplySSHImportOnOverwriteAuth(t *testing.T) {
	Convey("覆盖导入的认证组取舍", t, func() {
		Convey("导入项不含任何认证材料时，整体保留旧凭证与认证方式", func() {
			cfg := &asset_entity.SSHConfig{
				AuthType: asset_entity.AuthTypeKey, CredentialID: 42,
				PrivateKeys: []string{"/home/u/.ssh/id_rsa"}, PrivateKeyPassphrase: "enc-pass",
			}

			applySSHImportOnOverwrite(cfg, &sshImportPayload{AuthType: asset_entity.AuthTypePassword}, false)

			So(cfg.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(cfg.CredentialID, ShouldEqual, 42)
			So(cfg.PrivateKeys, ShouldResemble, []string{"/home/u/.ssh/id_rsa"})
			So(cfg.PrivateKeyPassphrase, ShouldEqual, "enc-pass")
		})

		Convey("导入项自带密钥时，保留旧密码但不复活旧统一凭证", func() {
			cfg := &asset_entity.SSHConfig{
				AuthType: asset_entity.AuthTypePassword, Password: "old-pass", CredentialID: 99,
			}

			applySSHImportOnOverwrite(cfg, &sshImportPayload{AuthType: asset_entity.AuthTypeKey, PrivateKeys: []string{"/k/new"}}, false)

			So(cfg.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(cfg.PrivateKeys, ShouldResemble, []string{"/k/new"})
			So(cfg.Password, ShouldEqual, "old-pass") // 旧密码补齐
			So(cfg.CredentialID, ShouldEqual, 0)      // 不遮蔽新密钥
		})

		Convey("导入项自带密码时以新密码为准，不复活旧统一凭证", func() {
			cfg := &asset_entity.SSHConfig{AuthType: asset_entity.AuthTypePassword, Password: "old", CredentialID: 7}

			applySSHImportOnOverwrite(cfg, &sshImportPayload{AuthType: asset_entity.AuthTypePassword, EncryptedPassword: "new"}, false)

			So(cfg.Password, ShouldEqual, "new")
			So(cfg.CredentialID, ShouldEqual, 0)
		})

		Convey("导入项缺失 passphrase 时沿用旧值", func() {
			cfg := &asset_entity.SSHConfig{PrivateKeyPassphrase: "old-pp"}

			applySSHImportOnOverwrite(cfg, &sshImportPayload{AuthType: asset_entity.AuthTypeKey, PrivateKeys: []string{"/k"}}, false)

			So(cfg.PrivateKeyPassphrase, ShouldEqual, "old-pp")
		})

		Convey("导入项带认证材料时清掉旧 Agent 认证字段", func() {
			cfg := &asset_entity.SSHConfig{
				AuthType:            asset_entity.AuthTypeAgent,
				AgentSourceID:       5,
				AgentKeyFingerprint: "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
			}

			applySSHImportOnOverwrite(cfg, &sshImportPayload{AuthType: asset_entity.AuthTypeKey, PrivateKeys: []string{"/k"}}, false)

			So(cfg.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(cfg.AgentSourceID, ShouldEqual, 0)
			So(cfg.AgentKeyFingerprint, ShouldEqual, "")
		})
	})
}
