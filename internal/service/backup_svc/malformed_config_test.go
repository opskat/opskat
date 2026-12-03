package backup_svc

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
)

// malformedAssets are asset configs that do not parse as their type's schema. The codec cannot
// tell which of their values are secrets, so neither export nor import may pass them through.
var malformedAssets = []struct {
	assetType string
	config    string
}{
	{asset_entity.AssetTypeSSH, `{"host":"h","port":"22","password":"plain-secret"}`},
	{asset_entity.AssetTypeRDP, `{"host":"h","port":"3389","password":"plain-secret"}`},
	{asset_entity.AssetTypeVNC, `{"host":"h","port":"5900","password":"plain-secret"}`},
	{asset_entity.AssetTypeDatabase, `{"driver":"mysql","port":"3306","password":"plain-secret"}`},
	{asset_entity.AssetTypeRedis, `{"host":"h","port":"6379","password":"plain-secret"}`},
	{asset_entity.AssetTypeMongoDB, `{"host":"h","port":"27017","password":"plain-secret"}`},
	{asset_entity.AssetTypeKafka, `["plain-secret"]`},
	{asset_entity.AssetTypeK8s, `["plain-secret"]`},
	{asset_entity.AssetTypeEtcd, `["plain-secret"]`},
	{asset_entity.AssetTypeOSS, `["plain-secret"]`},
	{asset_entity.AssetTypeGeneric, `{"custom_type":"grafana","values":{"token":"plain-secret"}}`},
	{unloadedExtType, `["plain-secret"]`},
	{unloadedExtType, `{"api_token":"plain-secret","__opskat_connection":{"tls":"not-an-object"}}`},
}

func TestImport_MalformedAssetConfigIsRejected(t *testing.T) {
	for _, tc := range malformedAssets {
		for _, importCreds := range []bool{true, false} {
			name := tc.assetType + "/import credentials"
			if !importCreds {
				name = tc.assetType + "/skip credentials"
			}
			t.Run(name, func(t *testing.T) {
				ctx := setupFullBackupTest(t)
				data := &BackupData{
					Version:             BackupFormatVersion,
					IncludesCredentials: true,
					Assets: []*asset_entity.Asset{{
						ID: 7, Name: "broken-" + tc.assetType, Type: tc.assetType, Status: asset_entity.StatusActive, Config: tc.config,
					}},
				}
				_, err := Import(ctx, data, &ImportOptions{ImportAssets: true, ImportCredentials: importCreds, Mode: "merge"}, taggedCredentialCrypto{tag: "dst:"})
				require.Error(t, err, "a config the codec cannot parse must not be stored with its secrets untouched")
				assert.Contains(t, err.Error(), "broken-"+tc.assetType)

				stored, err := asset_repo.Asset().List(ctx, asset_repo.ListOptions{})
				require.NoError(t, err)
				assert.Empty(t, stored)
			})
		}
	}
}

func TestExport_MalformedAssetConfigFailsNamingTheAsset(t *testing.T) {
	local := taggedCredentialCrypto{tag: "loc:"}
	for _, tc := range malformedAssets {
		for _, includeCreds := range []bool{true, false} {
			name := tc.assetType + "/with credentials"
			if !includeCreds {
				name = tc.assetType + "/without credentials"
			}
			t.Run(name, func(t *testing.T) {
				ctx := setupFullBackupTest(t)
				require.NoError(t, asset_repo.Asset().Create(ctx, &asset_entity.Asset{
					Name: "broken-" + tc.assetType, Type: tc.assetType, Status: asset_entity.StatusActive, Config: tc.config,
				}))
				_, err := Export(ctx, &ExportOptions{IncludeCredentials: includeCreds}, local)
				require.Error(t, err, "a config the codec cannot parse must not be exported with its secrets untouched")
				assert.Contains(t, err.Error(), "broken-"+tc.assetType)
			})
		}
	}
}
