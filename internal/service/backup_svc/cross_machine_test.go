package backup_svc

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/dbdriver/dbdrivertest"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/custom_type_repo"
	"github.com/opskat/opskat/internal/service/credential_svc"
	"github.com/opskat/opskat/pkg/extension"
)

// Two machines with their own master keys: AES-GCM ciphertext written by one never decrypts
// on the other.
var (
	machineA = credential_svc.New("machine-a-master-key", []byte("machine-a-salt-1"))
	machineB = credential_svc.New("machine-b-master-key", []byte("machine-b-salt-2"))
)

func encryptOn(t *testing.T, c CredentialCrypto, plain string) string {
	t.Helper()
	v, err := c.Encrypt(plain)
	require.NoError(t, err)
	return v
}

func decryptOn(t *testing.T, c CredentialCrypto, v any) string {
	t.Helper()
	s, ok := v.(string)
	require.True(t, ok, "expected a stored string, got %#v", v)
	plain, err := c.Decrypt(s)
	require.NoError(t, err, "stored value %q is not ciphertext of the importing machine", s)
	return plain
}

// assertCarriesNone fails when the serialized backup contains any of the given values.
func assertCarriesNone(t *testing.T, data *BackupData, values ...string) {
	t.Helper()
	raw, err := json.Marshal(data)
	require.NoError(t, err)
	for _, v := range values {
		assert.NotContains(t, string(raw), v)
	}
}

type crossMachineCase struct {
	name string
	// seed stores the asset on machine A and returns the local ciphertexts it wrote.
	seed func(t *testing.T, ctx context.Context) []string
	// importerKnows makes the asset's secret schema available on the importing machine.
	importerKnows func(t *testing.T, ctx context.Context)
	// verify checks the restored asset on machine B.
	verify func(t *testing.T, ctx context.Context, withSecrets bool)
}

func crossMachineCases() []crossMachineCase {
	return []crossMachineCase{
		{
			name: "database driver not registered at export",
			seed: func(t *testing.T, ctx context.Context) []string {
				pw, wallet := encryptOn(t, machineA, "db-pw"), encryptOn(t, machineA, "wallet")
				a := &asset_entity.Asset{Name: "ora", Type: asset_entity.AssetTypeDatabase, Status: asset_entity.StatusActive}
				require.NoError(t, a.SetDatabaseConfig(&asset_entity.DatabaseConfig{
					Driver: "walletdb", Host: "h", Port: 1521, Username: "u", Password: pw,
					DriverOptions: map[string]any{"wallet_secret": wallet, "service_name": "ORCL"},
				}))
				require.NoError(t, asset_repo.Asset().Create(ctx, a))
				return []string{pw, wallet}
			},
			importerKnows: func(t *testing.T, _ context.Context) { dbdrivertest.Register(t, walletDriver()) },
			verify: func(t *testing.T, ctx context.Context, withSecrets bool) {
				cfg, err := findAssetByName(t, ctx, "ora").GetDatabaseConfig()
				require.NoError(t, err)
				assert.Equal(t, "ORCL", cfg.DriverOptions["service_name"])
				if !withSecrets {
					assert.Empty(t, cfg.Password)
					assert.NotContains(t, cfg.DriverOptions, "wallet_secret")
					return
				}
				assert.Equal(t, "db-pw", decryptOn(t, machineB, cfg.Password))
				assert.Equal(t, "wallet", decryptOn(t, machineB, cfg.DriverOptions["wallet_secret"]))
			},
		},
		{
			name: "extension asset type not registered at export",
			seed: func(t *testing.T, ctx context.Context) []string {
				tok, tlsKey := encryptOn(t, machineA, "ext-tok"), encryptOn(t, machineA, "ext-tls")
				cfg, err := json.Marshal(map[string]any{
					"endpoint":  "https://ext.internal",
					"api_token": tok,
					extension.HostConnectionConfigKey: asset_entity.ExtensionConnectionConfig{
						TLS: &asset_entity.ExtensionTLSConfig{Enabled: true, ClientKey: tlsKey},
					},
				})
				require.NoError(t, err)
				require.NoError(t, asset_repo.Asset().Create(ctx, &asset_entity.Asset{
					Name: "ext", Type: unloadedExtType, ExtensionName: "acme", Status: asset_entity.StatusActive, Config: string(cfg),
				}))
				return []string{tok, tlsKey}
			},
			importerKnows: func(t *testing.T, _ context.Context) {
				registerUnloadedExt(t)
				t.Cleanup(func() { assettype.Unregister(unloadedExtType) })
			},
			verify: func(t *testing.T, ctx context.Context, withSecrets bool) {
				var cfg map[string]any
				require.NoError(t, json.Unmarshal([]byte(findAssetByName(t, ctx, "ext").Config), &cfg))
				assert.Equal(t, "https://ext.internal", cfg["endpoint"])
				conn, ok := cfg[extension.HostConnectionConfigKey].(map[string]any)
				require.True(t, ok)
				tls, ok := conn["tls"].(map[string]any)
				require.True(t, ok)
				if !withSecrets {
					assert.NotContains(t, cfg, "api_token")
					assert.Empty(t, tls["clientKey"])
					return
				}
				assert.Equal(t, "ext-tok", decryptOn(t, machineB, cfg["api_token"]))
				assert.Equal(t, "ext-tls", decryptOn(t, machineB, tls["clientKey"]))
			},
		},
		{
			name: "generic asset whose custom type is missing at export",
			seed: func(t *testing.T, ctx context.Context) []string {
				tok := encryptOn(t, machineA, "gen-tok")
				a := createGenericAsset(t, "gen", "grafana", map[string]asset_entity.GenericValue{
					"host":  {Value: "g.internal"},
					"token": {Value: tok},
				})
				require.NoError(t, asset_repo.Asset().Create(ctx, a))
				return []string{tok}
			},
			importerKnows: func(t *testing.T, ctx context.Context) {
				require.NoError(t, custom_type_repo.CustomType().Create(ctx, grafanaCustomType("grafana")))
			},
			verify: func(t *testing.T, ctx context.Context, withSecrets bool) {
				cfg, err := findAssetByName(t, ctx, "gen").GetGenericConfig()
				require.NoError(t, err)
				assert.Equal(t, "g.internal", cfg.Values["host"].Value)
				if !withSecrets {
					assert.Empty(t, cfg.Values["token"].Value)
					return
				}
				assert.Equal(t, "gen-tok", decryptOn(t, machineB, cfg.Values["token"].Value))
			},
		},
	}
}

// TestBackup_CrossMachineRestoreOfUnclassifiedSecrets restores on machine B a backup machine A
// exported while it could not classify some of the asset's values (the owning driver,
// extension or custom type was not available). The backup must carry no machine-A
// ciphertext: secrets arrive as plaintext and are stored encrypted with machine B's key, and
// non-secret values survive, whether or not machine B can classify the values itself.
func TestBackup_CrossMachineRestoreOfUnclassifiedSecrets(t *testing.T) {
	for _, tc := range crossMachineCases() {
		for _, withSecrets := range []bool{true, false} {
			for _, importerKnows := range []bool{true, false} {
				name := tc.name
				if withSecrets {
					name += "/with credentials"
				} else {
					name += "/without credentials"
				}
				if importerKnows {
					name += "/importer can classify"
				} else {
					name += "/importer cannot classify"
				}
				t.Run(name, func(t *testing.T) {
					src := setupFullBackupTest(t)
					localCiphertexts := tc.seed(t, src)
					data, err := Export(src, &ExportOptions{IncludeCredentials: withSecrets}, machineA)
					require.NoError(t, err)
					assertCarriesNone(t, data, localCiphertexts...)

					dst := setupFullBackupTest(t)
					if importerKnows {
						tc.importerKnows(t, dst)
					}
					_, err = Import(dst, roundTrip(t, data), &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, machineB)
					require.NoError(t, err)
					tc.verify(t, dst, withSecrets)
				})
			}
		}
	}
}
