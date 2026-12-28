package ssh

import (
	"context"
	"testing"

	"github.com/cago-frame/cago/database/db"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/credential_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/credential_repo"
	"github.com/opskat/opskat/internal/service/credential_mgr_svc"
	"github.com/opskat/opskat/internal/service/credential_resolver"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

// setupPasswordAssets 建两个引用同一份统一凭据（密码 old-pw）的 SSH 资产。
func setupPasswordAssets(t *testing.T, authType string) (s *SSH, credID int64, asset, sibling *asset_entity.Asset) {
	t.Helper()
	gdb, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, gdb.AutoMigrate(&asset_entity.Asset{}, &credential_entity.Credential{}))
	db.SetDefault(gdb)

	origAsset, origCred, origCrypto := asset_repo.Asset(), credential_repo.Credential(), credential_svc.Default()
	asset_repo.RegisterAsset(asset_repo.NewAsset())
	credential_repo.RegisterCredential(credential_repo.NewCredential())
	credential_svc.SetDefault(credential_svc.New("test-master-key", []byte("0123456789abcdef")))
	t.Cleanup(func() {
		asset_repo.RegisterAsset(origAsset)
		credential_repo.RegisterCredential(origCred)
		credential_svc.SetDefault(origCrypto)
	})

	ctx := context.Background()
	cred, err := credential_mgr_svc.CreatePassword(ctx, credential_mgr_svc.CreatePasswordRequest{Name: "shared", Password: "old-pw"})
	require.NoError(t, err)

	newAsset := func(name string) *asset_entity.Asset {
		a := &asset_entity.Asset{Name: name, Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive}
		require.NoError(t, a.SetSSHConfig(&asset_entity.SSHConfig{
			Host: "h", Port: 22, Username: "root", AuthType: authType, CredentialID: cred.ID,
		}))
		require.NoError(t, asset_repo.Asset().Create(ctx, a))
		return a
	}
	s = &SSH{ctx: ctx, lang: stubLang("en"), emit: func(string, any) {}}
	return s, cred.ID, newAsset("web-1"), newAsset("web-2")
}

func storedPassword(t *testing.T, assetID int64) string {
	t.Helper()
	ctx := context.Background()
	a, err := asset_repo.Asset().Find(ctx, assetID)
	require.NoError(t, err)
	cfg, err := a.GetSSHConfig()
	require.NoError(t, err)
	password, _, _, err := credential_resolver.Default().ResolveSSHCredentials(ctx, cfg)
	require.NoError(t, err)
	return password
}

// 重试连接时输入的新密码只针对这个资产：下次连接要用上它，共用同一凭据的其他资产不受影响。
func TestUpdateAssetPasswordTakesEffectOnAssetUsingSharedCredential(t *testing.T) {
	s, _, asset, sibling := setupPasswordAssets(t, asset_entity.AuthTypePassword)
	var events []string
	s.emit = func(event string, _ any) { events = append(events, event) }

	require.NoError(t, s.UpdateAssetPassword(asset.ID, "new-pw"))

	assert.Equal(t, "new-pw", storedPassword(t, asset.ID))
	assert.Equal(t, "old-pw", storedPassword(t, sibling.ID))
	// 前端据此刷新资产列表，否则编辑表单仍拿旧配置，保存时会把旧凭据写回去。
	assert.Equal(t, []string{"data:changed"}, events)
}

// 密钥认证的资产重试时输入的密码只用于应答服务器，不能把它引用的密钥凭据解绑。
func TestUpdateAssetPasswordKeepsKeyCredential(t *testing.T) {
	s, credID, asset, _ := setupPasswordAssets(t, asset_entity.AuthTypeKey)

	require.NoError(t, s.UpdateAssetPassword(asset.ID, "typed"))

	got, err := asset_repo.Asset().Find(context.Background(), asset.ID)
	require.NoError(t, err)
	cfg, err := got.GetSSHConfig()
	require.NoError(t, err)
	assert.Equal(t, credID, cfg.CredentialID)
}
