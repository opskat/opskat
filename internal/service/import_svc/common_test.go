package import_svc

import (
	"context"
	"testing"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/pkg/dbutil"
	. "github.com/smartystreets/goconvey/convey"
)

func testTxCtx() context.Context {
	return dbutil.WithTransactionRunner(context.Background(), func(ctx context.Context, fn func(context.Context) error) error {
		return fn(ctx)
	})
}

func TestMergeSSHConfigOnOverwrite(t *testing.T) {
	Convey("覆盖导入时补齐缺失的敏感字段", t, func() {
		Convey("新导入不含任何认证材料时，整体保留旧凭证与认证方式", func() {
			oldCfg := &asset_entity.SSHConfig{
				AuthType: asset_entity.AuthTypeKey, CredentialID: 42,
				PrivateKeys: []string{"/home/u/.ssh/id_rsa"}, PrivateKeyPassphrase: "enc-pass",
			}
			newCfg := &asset_entity.SSHConfig{AuthType: asset_entity.AuthTypePassword}

			mergeSSHConfigOnOverwrite(oldCfg, newCfg, false)

			So(newCfg.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(newCfg.CredentialID, ShouldEqual, 42)
			So(newCfg.PrivateKeys, ShouldResemble, []string{"/home/u/.ssh/id_rsa"})
			So(newCfg.PrivateKeyPassphrase, ShouldEqual, "enc-pass")
		})

		Convey("新导入自带密钥时，保留旧密码但不复活旧统一凭证", func() {
			oldCfg := &asset_entity.SSHConfig{
				AuthType: asset_entity.AuthTypePassword, Password: "old-pass", CredentialID: 99,
			}
			newCfg := &asset_entity.SSHConfig{AuthType: asset_entity.AuthTypeKey, PrivateKeys: []string{"/k/new"}}

			mergeSSHConfigOnOverwrite(oldCfg, newCfg, false)

			So(newCfg.AuthType, ShouldEqual, asset_entity.AuthTypeKey)
			So(newCfg.PrivateKeys, ShouldResemble, []string{"/k/new"})
			So(newCfg.Password, ShouldEqual, "old-pass") // 旧密码补齐
			So(newCfg.CredentialID, ShouldEqual, 0)      // 不遮蔽新密钥
		})

		Convey("新导入自带密码时以新密码为准，不复活旧统一凭证", func() {
			oldCfg := &asset_entity.SSHConfig{AuthType: asset_entity.AuthTypePassword, Password: "old", CredentialID: 7}
			newCfg := &asset_entity.SSHConfig{AuthType: asset_entity.AuthTypePassword, Password: "new"}

			mergeSSHConfigOnOverwrite(oldCfg, newCfg, false)

			So(newCfg.Password, ShouldEqual, "new")
			So(newCfg.CredentialID, ShouldEqual, 0)
		})

		Convey("新导入缺失 passphrase 时补齐", func() {
			oldCfg := &asset_entity.SSHConfig{PrivateKeyPassphrase: "old-pp"}
			newCfg := &asset_entity.SSHConfig{AuthType: asset_entity.AuthTypeKey, PrivateKeys: []string{"/k"}}

			mergeSSHConfigOnOverwrite(oldCfg, newCfg, false)

			So(newCfg.PrivateKeyPassphrase, ShouldEqual, "old-pp")
		})

		Convey("覆盖导入非破坏性保留 OpsKat 高级配置字段", func() {
			oldCfg := &asset_entity.SSHConfig{
				Host: "10.0.0.1", Port: 22, Username: "ops",
				AuthType:                 asset_entity.AuthTypeAgent,
				AgentSourceID:            5,
				AgentKeyFingerprint:      "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
				JumpHostID:               12,
				Proxy:                    &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080},
				ProxyChain:               &asset_entity.ProxyChainConfig{Layers: []asset_entity.ProxyChainLayer{{Type: asset_entity.ProxyChainLayerSSH, SSHAssetID: 88}}},
				AgentForwarding:          true,
				AgentForwardSourceID:     6,
				KeepAliveIntervalSeconds: 30,
				RestoreCwdOnReconnect:    true,
				StartupCommand:           "tmux attach || tmux",
				Shell:                    asset_entity.SSHShellPowerShell,
			}
			newCfg := &asset_entity.SSHConfig{
				Host: "10.0.0.1", Port: 22, Username: "ops",
				AuthType: asset_entity.AuthTypePassword,
			}

			mergeSSHConfigOnOverwrite(oldCfg, newCfg, false)

			So(newCfg.AuthType, ShouldEqual, asset_entity.AuthTypeAgent)
			So(newCfg.AgentSourceID, ShouldEqual, 5)
			So(newCfg.AgentKeyFingerprint, ShouldEqual, "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
			So(newCfg.JumpHostID, ShouldEqual, 12)
			So(newCfg.Proxy, ShouldNotBeNil)
			So(newCfg.Proxy.Host, ShouldEqual, "127.0.0.1")
			So(newCfg.ProxyChain, ShouldNotBeNil)
			So(newCfg.ProxyChain.Layers, ShouldHaveLength, 1)
			So(newCfg.AgentForwarding, ShouldBeTrue)
			So(newCfg.AgentForwardSourceID, ShouldEqual, 6)
			So(newCfg.KeepAliveIntervalSeconds, ShouldEqual, 30)
			So(newCfg.RestoreCwdOnReconnect, ShouldBeTrue)
			So(newCfg.StartupCommand, ShouldEqual, "tmux attach || tmux")
			So(newCfg.Shell, ShouldEqual, asset_entity.SSHShellPowerShell)
		})
	})
}
