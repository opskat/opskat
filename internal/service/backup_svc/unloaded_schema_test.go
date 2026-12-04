package backup_svc

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/assettype"
	dbregistry "github.com/opskat/opskat/internal/dbdriver"
	"github.com/opskat/opskat/internal/dbdriver/dbdrivertest"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/pkg/dbdriver"
	"github.com/opskat/opskat/pkg/extension"
)

func walletDriver() *dbdrivertest.Fake {
	fake := dbdrivertest.NewFake()
	fake.Desc.ID = "walletdb"
	fake.Desc.Aliases = nil
	fake.Desc.DriverFields = []dbdriver.DriverField{
		{Key: "wallet_secret", Type: dbdriver.FieldTypePassword, Tab: dbdriver.TabConnection},
		{Key: "service_name", Type: dbdriver.FieldTypeText, Tab: dbdriver.TabConnection},
	}
	return fake
}

func seedWalletDB(t *testing.T, ctx context.Context, local taggedCredentialCrypto) {
	t.Helper()
	a := &asset_entity.Asset{Name: "ora", Type: asset_entity.AssetTypeDatabase, Status: asset_entity.StatusActive}
	require.NoError(t, a.SetDatabaseConfig(&asset_entity.DatabaseConfig{
		Driver: "walletdb", Host: "h", Port: 1521, Username: "u", Password: local.tag + "db-pw",
		DriverOptions: map[string]any{"wallet_secret": local.tag + "wallet", "service_name": "ORCL"},
	}))
	require.NoError(t, asset_repo.Asset().Create(ctx, a))
}

func TestBackup_DatabaseDriverNotLoaded(t *testing.T) {
	local := taggedCredentialCrypto{tag: "loc:"}

	t.Run("credentialed export succeeds and restoring with the driver does not double-encrypt", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		seedWalletDB(t, ctx, local)

		data, err := Export(ctx, &ExportOptions{IncludeCredentials: true}, local)
		require.NoError(t, err, "a missing extension driver must not fail the whole backup")

		dbdrivertest.Register(t, walletDriver())
		dst := setupFullBackupTest(t)
		_, err = Import(dst, roundTrip(t, data), &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, local)
		require.NoError(t, err)

		cfg, err := findAssetByName(t, dst, "ora").GetDatabaseConfig()
		require.NoError(t, err)
		assert.Equal(t, "loc:db-pw", cfg.Password)
		assert.Equal(t, "loc:wallet", cfg.DriverOptions["wallet_secret"], "unclassified driver option carried verbatim must not be re-encrypted")
		assert.Equal(t, "ORCL", cfg.DriverOptions["service_name"])
	})

	t.Run("export without credentials keeps non-secret driver options", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		seedWalletDB(t, ctx, local)

		data, err := Export(ctx, &ExportOptions{IncludeCredentials: false}, local)
		require.NoError(t, err)
		cfg, err := data.Assets[0].GetDatabaseConfig()
		require.NoError(t, err)
		assert.Empty(t, cfg.Password)
		assert.NotContains(t, cfg.DriverOptions, "wallet_secret", "local ciphertext must not leave the machine")
		assert.Equal(t, "ORCL", cfg.DriverOptions["service_name"])
	})

	t.Run("export cannot classify driver options without the local key", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		seedWalletDB(t, ctx, local)

		_, err := Export(ctx, &ExportOptions{IncludeCredentials: false}, nil)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "ora")

		_, err = Export(ctx, &ExportOptions{IncludeCredentials: false}, failingEncryptCrypto{})
		require.Error(t, err, "an unusable local key must not make local ciphertext look like plain config")
	})

	t.Run("restoring a plaintext backup without the driver never persists plaintext", func(t *testing.T) {
		fake := walletDriver()
		dbregistry.Register(fake)
		t.Cleanup(func() { dbregistry.Unregister(fake.Desc.ID) })
		ctx := setupFullBackupTest(t)
		seedWalletDB(t, ctx, local)
		data, err := Export(ctx, &ExportOptions{IncludeCredentials: true}, local)
		require.NoError(t, err)
		dbregistry.Unregister(fake.Desc.ID)

		dstCrypto := taggedCredentialCrypto{tag: "dst:"}
		dst := setupFullBackupTest(t)
		_, err = Import(dst, roundTrip(t, data), &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, dstCrypto)
		require.NoError(t, err)

		cfg, err := findAssetByName(t, dst, "ora").GetDatabaseConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:db-pw", cfg.Password)
		assert.Equal(t, "dst:wallet", cfg.DriverOptions["wallet_secret"])
		assert.Equal(t, "ORCL", cfg.DriverOptions["service_name"])
	})
}

const unloadedExtType = "backup-unloaded-ext"

func registerUnloadedExt(t *testing.T) {
	t.Helper()
	require.NoError(t, assettype.RegisterExtensionType(assettype.ExtensionTypeSpec{
		Type:          unloadedExtType,
		ExtensionName: "acme",
		ConfigFields:  []string{"endpoint", "api_token"},
		SecretFields:  []string{"api_token"},
		Connection:    assettype.ExtensionConnectionSpec{ConfigKey: extension.HostConnectionConfigKey, TLS: true},
	}))
}

func seedExtAsset(t *testing.T, ctx context.Context, local taggedCredentialCrypto) {
	t.Helper()
	cfg, err := json.Marshal(map[string]any{
		"endpoint":  "https://ext.internal",
		"api_token": local.tag + "ext-tok",
		extension.HostConnectionConfigKey: asset_entity.ExtensionConnectionConfig{
			TLS: &asset_entity.ExtensionTLSConfig{Enabled: true, ClientKey: local.tag + "ext-tls"},
		},
	})
	require.NoError(t, err)
	require.NoError(t, asset_repo.Asset().Create(ctx, &asset_entity.Asset{
		Name: "ext", Type: unloadedExtType, ExtensionName: "acme", Status: asset_entity.StatusActive, Config: string(cfg),
	}))
}

func extConfig(t *testing.T, a *asset_entity.Asset) (string, string, string) {
	t.Helper()
	var cfg struct {
		Endpoint string                                  `json:"endpoint"`
		APIToken string                                  `json:"api_token"`
		Conn     *asset_entity.ExtensionConnectionConfig `json:"__opskat_connection"`
	}
	require.NoError(t, json.Unmarshal([]byte(a.Config), &cfg))
	require.NotNil(t, cfg.Conn)
	require.NotNil(t, cfg.Conn.TLS)
	return cfg.Endpoint, cfg.APIToken, cfg.Conn.TLS.ClientKey
}

func TestBackup_ExtensionAssetTypeNotLoaded(t *testing.T) {
	local := taggedCredentialCrypto{tag: "loc:"}

	t.Run("exported while unloaded, restored while loaded: no double encryption", func(t *testing.T) {
		ctx := setupFullBackupTest(t)
		seedExtAsset(t, ctx, local)
		data, err := Export(ctx, &ExportOptions{IncludeCredentials: true}, local)
		require.NoError(t, err)

		registerUnloadedExt(t)
		t.Cleanup(func() { assettype.Unregister(unloadedExtType) })
		dst := setupFullBackupTest(t)
		_, err = Import(dst, roundTrip(t, data), &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, local)
		require.NoError(t, err)

		endpoint, token, tlsKey := extConfig(t, findAssetByName(t, dst, "ext"))
		assert.Equal(t, "https://ext.internal", endpoint)
		assert.Equal(t, "loc:ext-tok", token)
		assert.Equal(t, "loc:ext-tls", tlsKey)
	})

	t.Run("exported while loaded, restored while unloaded: no plaintext persisted", func(t *testing.T) {
		registerUnloadedExt(t)
		t.Cleanup(func() { assettype.Unregister(unloadedExtType) })
		ctx := setupFullBackupTest(t)
		seedExtAsset(t, ctx, local)
		data, err := Export(ctx, &ExportOptions{IncludeCredentials: true}, local)
		require.NoError(t, err)
		assettype.Unregister(unloadedExtType)

		dstCrypto := taggedCredentialCrypto{tag: "dst:"}
		dst := setupFullBackupTest(t)
		_, err = Import(dst, roundTrip(t, data), &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, dstCrypto)
		require.NoError(t, err)

		endpoint, token, tlsKey := extConfig(t, findAssetByName(t, dst, "ext"))
		assert.Equal(t, "https://ext.internal", endpoint)
		assert.Equal(t, "dst:ext-tok", token)
		assert.Equal(t, "dst:ext-tls", tlsKey)
	})
}
