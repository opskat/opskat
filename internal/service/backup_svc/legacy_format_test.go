package backup_svc

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/credential_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/credential_repo"
)

// legacyV1Backup builds a backup the way format 1.0 (before the BackupCodec refactor) wrote
// it on the machine whose local crypto is local: it only decrypted the SSH password and proxy
// password, the database password, the Redis password and sentinel password, and generic-asset
// secret values; every other secret stayed the exporting machine's local ciphertext. Without
// credentials, those decrypted fields (plus SSH credential refs) were cleared and the rest kept.
func legacyV1Backup(t *testing.T, local taggedCredentialCrypto, includesCredentials bool, rdpCredID int64) *BackupData {
	t.Helper()
	plain := func(v string) string {
		if includesCredentials {
			return v
		}
		return ""
	}
	sshA := &asset_entity.Asset{ID: 101, Name: "v1-ssh", Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive}
	require.NoError(t, sshA.SetSSHConfig(&asset_entity.SSHConfig{
		Host: "h", Port: 22, Username: "u", AuthType: asset_entity.AuthTypePassword,
		Password:             plain("ssh-pw"),
		PrivateKeyPassphrase: local.tag + "ssh-pp",
		Proxy:                &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: plain("ssh-ppw")},
	}))
	rdpA := &asset_entity.Asset{ID: 102, Name: "v1-rdp", Type: asset_entity.AssetTypeRDP, Status: asset_entity.StatusActive}
	require.NoError(t, rdpA.SetRDPConfig(&asset_entity.RDPConfig{
		Host: "h", Port: 3389, Username: "u", Password: local.tag + "rdp-pw", CredentialID: rdpCredID,
	}))
	mgoA := &asset_entity.Asset{ID: 103, Name: "v1-mgo", Type: asset_entity.AssetTypeMongoDB, Status: asset_entity.StatusActive}
	require.NoError(t, mgoA.SetMongoDBConfig(&asset_entity.MongoDBConfig{Host: "h", Port: 27017, Password: local.tag + "mgo-pw"}))
	dbA := &asset_entity.Asset{ID: 104, Name: "v1-db", Type: asset_entity.AssetTypeDatabase, Status: asset_entity.StatusActive}
	require.NoError(t, dbA.SetDatabaseConfig(&asset_entity.DatabaseConfig{
		Driver: asset_entity.DriverPostgreSQL, Host: "h", Port: 5432, Username: "u",
		Password:  plain("db-pw"),
		TLSKeyPEM: local.tag + "db-tls",
		Proxy:     &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: local.tag + "db-ppw"},
	}))
	redisA := &asset_entity.Asset{ID: 105, Name: "v1-redis", Type: asset_entity.AssetTypeRedis, Status: asset_entity.StatusActive}
	require.NoError(t, redisA.SetRedisConfig(&asset_entity.RedisConfig{
		Host: "h", Port: 6379, Password: plain("r-pw"), SentinelPassword: plain("r-spw"), TLSKeyPEM: local.tag + "r-tls",
	}))
	genA := createGenericAsset(t, "v1-gen", "grafana", map[string]asset_entity.GenericValue{
		"host":  {Value: "g.internal"},
		"token": {Value: plain("gen-tok")},
	})
	genA.ID = 106
	genCfg, err := genA.GetGenericConfig()
	require.NoError(t, err)
	genCfg.TLSKeyPEM = local.tag + "gen-tls"
	require.NoError(t, genA.SetGenericConfig(genCfg))

	return &BackupData{
		Version:             "1.0",
		IncludesCredentials: includesCredentials,
		Assets:              []*asset_entity.Asset{sshA, rdpA, mgoA, dbA, redisA, genA},
		CustomTypes:         []*custom_type_entity.CustomType{grafanaCustomType("grafana")},
	}
}

func TestImport_LegacyV1BackupKeepsLocalCiphertextVerbatim(t *testing.T) {
	local := taggedCredentialCrypto{tag: "dst:"}

	t.Run("with credentials: only format-1.0 plaintext fields are re-encrypted", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		localCred := &credential_entity.Credential{Name: "rdp-cred", Type: credential_entity.TypePassword, Password: local.tag + "x"}
		require.NoError(t, credential_repo.Credential().Create(ctx, localCred))

		data := legacyV1Backup(t, local, true, localCred.ID)
		_, err := Import(ctx, data, &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, local)
		require.NoError(t, err)

		sshCfg, err := findAssetByName(t, ctx, "v1-ssh").GetSSHConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:ssh-pw", sshCfg.Password)
		assert.Equal(t, "dst:ssh-ppw", sshCfg.Proxy.Password)
		assert.Equal(t, "dst:ssh-pp", sshCfg.PrivateKeyPassphrase, "format 1.0 carried the passphrase as local ciphertext")

		rdpCfg, err := findAssetByName(t, ctx, "v1-rdp").GetRDPConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:rdp-pw", rdpCfg.Password)
		assert.Equal(t, localCred.ID, rdpCfg.CredentialID, "format 1.0 never exported RDP credentials; the local binding must survive")

		mgoCfg, err := findAssetByName(t, ctx, "v1-mgo").GetMongoDBConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:mgo-pw", mgoCfg.Password)

		dbCfg, err := findAssetByName(t, ctx, "v1-db").GetDatabaseConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:db-pw", dbCfg.Password)
		assert.Equal(t, "dst:db-tls", dbCfg.TLSKeyPEM)
		assert.Equal(t, "dst:db-ppw", dbCfg.Proxy.Password)

		redisCfg, err := findAssetByName(t, ctx, "v1-redis").GetRedisConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:r-pw", redisCfg.Password)
		assert.Equal(t, "dst:r-spw", redisCfg.SentinelPassword)
		assert.Equal(t, "dst:r-tls", redisCfg.TLSKeyPEM)

		genCfg, err := findAssetByName(t, ctx, "v1-gen").GetGenericConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:gen-tok", genCfg.Values["token"].Value)
		assert.Equal(t, "g.internal", genCfg.Values["host"].Value)
		assert.Equal(t, "dst:gen-tls", genCfg.TLSKeyPEM)
	})

	t.Run("without credentials: local ciphertext format 1.0 kept is not stripped", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		localCred := &credential_entity.Credential{Name: "rdp-cred", Type: credential_entity.TypePassword, Password: local.tag + "x"}
		require.NoError(t, credential_repo.Credential().Create(ctx, localCred))

		data := legacyV1Backup(t, local, false, localCred.ID)
		_, err := Import(ctx, data, &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, local)
		require.NoError(t, err)

		rdpCfg, err := findAssetByName(t, ctx, "v1-rdp").GetRDPConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:rdp-pw", rdpCfg.Password)
		assert.Equal(t, localCred.ID, rdpCfg.CredentialID)

		sshCfg, err := findAssetByName(t, ctx, "v1-ssh").GetSSHConfig()
		require.NoError(t, err)
		assert.Empty(t, sshCfg.Password)
		assert.Equal(t, "dst:ssh-pp", sshCfg.PrivateKeyPassphrase)
	})
}

func TestBackupFormatVersion(t *testing.T) {
	t.Run("new exports are distinguishable from format 1.0", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		data, err := Export(ctx, &ExportOptions{}, nil)
		require.NoError(t, err)
		assert.NotEqual(t, "1.0", data.Version)
	})

	t.Run("unknown format versions are rejected before any write", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		a := &asset_entity.Asset{ID: 1, Name: "future", Type: asset_entity.AssetTypeRDP, Status: asset_entity.StatusActive}
		require.NoError(t, a.SetRDPConfig(&asset_entity.RDPConfig{Host: "h", Port: 3389, Password: "pw"}))
		_, err := Import(ctx, &BackupData{Version: "99.0", IncludesCredentials: true, Assets: []*asset_entity.Asset{a}},
			&ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, taggedCredentialCrypto{tag: "dst:"})
		require.Error(t, err)
		assets, err := asset_repo.Asset().List(ctx, asset_repo.ListOptions{})
		require.NoError(t, err)
		assert.Empty(t, assets)
	})
}
