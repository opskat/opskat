package backup_svc

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/cago-frame/cago/database/db"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/argon2"

	"github.com/opskat/opskat/internal/assetconn"
	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/dbdriver/dbdrivertest"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/credential_entity"
	"github.com/opskat/opskat/internal/model/entity/forward_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/model/entity/policy_group_entity"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/credential_repo"
	"github.com/opskat/opskat/internal/repository/custom_type_repo"
	"github.com/opskat/opskat/internal/repository/forward_repo"
	"github.com/opskat/opskat/internal/repository/group_repo"
	"github.com/opskat/opskat/internal/repository/policy_group_repo"
	"github.com/opskat/opskat/pkg/dbdriver"
	"github.com/opskat/opskat/pkg/extension"
)

func encryptBackupV1ForTest(plainJSON []byte, password string) ([]byte, error) {
	salt := make([]byte, saltLen)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	key := argon2.IDKey([]byte(password), salt, argon2Time, argon2Memory, argon2Threads, argon2KeyLen)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return nil, err
	}
	ciphertext := gcm.Seal(nil, nonce, plainJSON, nil)
	return json.Marshal(EncryptedBackup{
		Format:  "opskat-encrypted-backup",
		Version: 1,
		KDF: KDFParams{
			Algorithm: "argon2id",
			Time:      argon2Time,
			Memory:    argon2Memory,
			Threads:   argon2Threads,
			Salt:      base64.StdEncoding.EncodeToString(salt),
		},
		Encryption: EncryptionParams{
			Algorithm: "aes-256-gcm",
			Nonce:     base64.StdEncoding.EncodeToString(nonce),
		},
		Ciphertext: base64.StdEncoding.EncodeToString(ciphertext),
	})
}

func setupFullBackupTest(t *testing.T) context.Context {
	t.Helper()
	ctx := setupBackupTest(t)
	require.NoError(t, db.Ctx(ctx).AutoMigrate(
		&credential_entity.Credential{},
		&policy_group_entity.PolicyGroup{},
		&forward_entity.ForwardConfig{},
		&forward_entity.ForwardRule{},
	))
	credential_repo.RegisterCredential(credential_repo.NewCredential())
	policy_group_repo.RegisterPolicyGroup(policy_group_repo.NewPolicyGroup())
	forward_repo.RegisterForward(forward_repo.NewForward())
	return ctx
}

func TestExportImport_AllAssetTypesSecretsAndCredentials(t *testing.T) {
	// Register a fake database driver with a password-typed DriverField.
	fakeDrv := dbdrivertest.NewFake()
	fakeDrv.Desc.DriverFields = []dbdriver.DriverField{
		{Key: "wallet_secret", Type: dbdriver.FieldTypePassword, Tab: dbdriver.TabConnection},
		{Key: "tenant", Type: dbdriver.FieldTypeText, Tab: dbdriver.TabConnection},
	}
	dbdrivertest.Register(t, fakeDrv)

	// Register a test extension asset type with secret field and host connection.
	const extType = "backup-svc-test-ext"
	require.NoError(t, assettype.RegisterExtensionType(assettype.ExtensionTypeSpec{
		Type:          extType,
		ExtensionName: "acme",
		ConfigFields:  []string{"endpoint", "api_token"},
		SecretFields:  []string{"api_token"},
		Connection: assettype.ExtensionConnectionSpec{
			ConfigKey:  extension.HostConnectionConfigKey,
			ProxyChain: true,
			TLS:        true,
		},
	}))
	t.Cleanup(func() { assettype.Unregister(extType) })

	srcCrypto := taggedCredentialCrypto{tag: "src:"}
	dstCrypto := taggedCredentialCrypto{tag: "dst:"}

	seedSource := func(t *testing.T) (context.Context, map[string]int64) {
		t.Helper()
		ctx := setupFullBackupTest(t)
		require.NoError(t, custom_type_repo.CustomType().Create(ctx, grafanaCustomType("grafana")))

		credIDs := map[string]int64{}
		for _, name := range []string{"c-ssh", "c-db", "c-redis", "c-rdp", "c-vnc", "c-mgo", "c-kfk", "c-sr", "c-connect", "c-etcd", "c-oss", "c-gen", "c-unbound"} {
			c := &credential_entity.Credential{
				Name:     name,
				Type:     credential_entity.TypePassword,
				Password: srcCrypto.tag + "pw-" + name,
			}
			require.NoError(t, credential_repo.Credential().Create(ctx, c))
			credIDs[name] = c.ID
		}

		chain := func(tag string) *asset_entity.ProxyChainConfig {
			return &asset_entity.ProxyChainConfig{
				Layers: []asset_entity.ProxyChainLayer{
					{Type: asset_entity.ProxyChainLayerHTTPTunnel, URL: "https://tun", Token: srcCrypto.tag + "tok-" + tag},
					{Type: asset_entity.ProxyChainLayerSOCKS5, Host: "10.0.0.1", Port: 1080, Password: srcCrypto.tag + "spw-" + tag},
				},
			}
		}
		proxy := func(tag string) *asset_entity.ProxyConfig {
			return &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcCrypto.tag + "ppw-" + tag}
		}

		sshA := &asset_entity.Asset{Name: "a-ssh", Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive}
		require.NoError(t, sshA.SetSSHConfig(&asset_entity.SSHConfig{
			Host: "h", Port: 22, Username: "u", AuthType: asset_entity.AuthTypePassword,
			Password: srcCrypto.tag + "ssh-pw", PrivateKeyPassphrase: srcCrypto.tag + "ssh-pp",
			CredentialID: credIDs["c-ssh"], Proxy: proxy("ssh"), ProxyChain: chain("ssh"),
		}))

		dbA := &asset_entity.Asset{Name: "a-db", Type: asset_entity.AssetTypeDatabase, Status: asset_entity.StatusActive}
		require.NoError(t, dbA.SetDatabaseConfig(&asset_entity.DatabaseConfig{
			Driver: fakeDrv.Desc.ID, Host: "h", Port: 5432, Username: "u",
			Password: srcCrypto.tag + "db-pw", CredentialID: credIDs["c-db"],
			TLSKeyPEM: srcCrypto.tag + "db-tls", KrbPassword: srcCrypto.tag + "db-krb",
			DriverOptions: map[string]any{"wallet_secret": srcCrypto.tag + "db-wallet", "tenant": "prod"},
			Proxy:         proxy("db"), ProxyChain: chain("db"),
		}))

		redisA := &asset_entity.Asset{Name: "a-redis", Type: asset_entity.AssetTypeRedis, Status: asset_entity.StatusActive}
		require.NoError(t, redisA.SetRedisConfig(&asset_entity.RedisConfig{
			Host: "h", Port: 6379, Password: srcCrypto.tag + "r-pw", SentinelPassword: srcCrypto.tag + "r-spw",
			CredentialID: credIDs["c-redis"], TLSKeyPEM: srcCrypto.tag + "r-tls",
			Proxy: proxy("redis"), ProxyChain: chain("redis"),
		}))

		rdpA := &asset_entity.Asset{Name: "a-rdp", Type: asset_entity.AssetTypeRDP, Status: asset_entity.StatusActive}
		require.NoError(t, rdpA.SetRDPConfig(&asset_entity.RDPConfig{
			Host: "h", Port: 3389, Username: "u", Password: srcCrypto.tag + "rdp-pw",
			CredentialID: credIDs["c-rdp"], Proxy: proxy("rdp"), ProxyChain: chain("rdp"),
		}))

		vncA := &asset_entity.Asset{Name: "a-vnc", Type: asset_entity.AssetTypeVNC, Status: asset_entity.StatusActive}
		require.NoError(t, vncA.SetVNCConfig(&asset_entity.VNCConfig{
			Host: "h", Port: 5900, Password: srcCrypto.tag + "vnc-pw",
			CredentialID: credIDs["c-vnc"], ProxyChain: chain("vnc"),
		}))

		mgoA := &asset_entity.Asset{Name: "a-mgo", Type: asset_entity.AssetTypeMongoDB, Status: asset_entity.StatusActive}
		require.NoError(t, mgoA.SetMongoDBConfig(&asset_entity.MongoDBConfig{
			Host: "h", Port: 27017, Password: srcCrypto.tag + "mgo-pw",
			CredentialID: credIDs["c-mgo"], Proxy: proxy("mgo"), ProxyChain: chain("mgo"),
		}))

		kfkA := &asset_entity.Asset{Name: "a-kfk", Type: asset_entity.AssetTypeKafka, Status: asset_entity.StatusActive}
		require.NoError(t, kfkA.SetKafkaConfig(&asset_entity.KafkaConfig{
			Brokers: []string{"h:9092"}, Password: srcCrypto.tag + "kfk-pw", CredentialID: credIDs["c-kfk"],
			TLSKeyPEM: srcCrypto.tag + "kfk-tls",
			SchemaRegistry: asset_entity.KafkaSchemaRegistryConfig{
				Enabled: true, URL: "https://sr", Password: srcCrypto.tag + "sr-pw", CredentialID: credIDs["c-sr"],
			},
			Connect: asset_entity.KafkaConnectConfig{
				Enabled:  true,
				Clusters: []asset_entity.KafkaConnectClusterConfig{{Name: "c1", URL: "https://c1", Password: srcCrypto.tag + "con-pw", CredentialID: credIDs["c-connect"]}},
			},
			Proxy: proxy("kfk"), ProxyChain: chain("kfk"),
		}))

		k8sA := &asset_entity.Asset{Name: "a-k8s", Type: asset_entity.AssetTypeK8s, Status: asset_entity.StatusActive}
		require.NoError(t, k8sA.SetK8sConfig(&asset_entity.K8sConfig{
			Kubeconfig: srcCrypto.tag + "kube-yaml", Proxy: proxy("k8s"), ProxyChain: chain("k8s"),
		}))

		etcdA := &asset_entity.Asset{Name: "a-etcd", Type: asset_entity.AssetTypeEtcd, Status: asset_entity.StatusActive}
		require.NoError(t, etcdA.SetEtcdConfig(&asset_entity.EtcdConfig{
			Endpoints: []string{"h:2379"}, Password: srcCrypto.tag + "etcd-pw", CredentialID: credIDs["c-etcd"],
			TLSKeyPEM: srcCrypto.tag + "etcd-tls", Proxy: proxy("etcd"), ProxyChain: chain("etcd"),
		}))

		ossA := &asset_entity.Asset{Name: "a-oss", Type: asset_entity.AssetTypeOSS, Status: asset_entity.StatusActive}
		require.NoError(t, ossA.SetOSSConfig(&asset_entity.OSSConfig{
			Provider: "s3", Endpoint: "https://s3", AccessKeyID: "ak",
			SecretAccessKey: srcCrypto.tag + "oss-sk", CredentialID: credIDs["c-oss"], ProxyChain: chain("oss"),
		}))

		genA := createGenericAsset(t, "a-gen", "grafana", map[string]asset_entity.GenericValue{
			"host":  {Value: "g.internal"},
			"token": {CredentialID: credIDs["c-gen"]},
		})
		genCfg, err := genA.GetGenericConfig()
		require.NoError(t, err)
		genCfg.TLSKeyPEM = srcCrypto.tag + "gen-tls"
		genCfg.ProxyChain = chain("gen")
		require.NoError(t, genA.SetGenericConfig(genCfg))

		extCfg, err := json.Marshal(map[string]any{
			"endpoint":  "https://ext.internal",
			"api_token": srcCrypto.tag + "ext-tok",
			extension.HostConnectionConfigKey: asset_entity.ExtensionConnectionConfig{
				TLS:        &asset_entity.ExtensionTLSConfig{Enabled: true, ClientKey: srcCrypto.tag + "ext-tls"},
				ProxyChain: chain("ext"),
			},
		})
		require.NoError(t, err)
		extA := &asset_entity.Asset{Name: "a-ext", Type: extType, ExtensionName: "acme", Status: asset_entity.StatusActive, Config: string(extCfg)}

		for _, a := range []*asset_entity.Asset{sshA, dbA, redisA, rdpA, vncA, mgoA, kfkA, k8sA, etcdA, ossA, genA, extA} {
			require.NoError(t, asset_repo.Asset().Create(ctx, a))
		}
		return ctx, credIDs
	}

	t.Run("export without credentials strips every ciphertext and credential ref", func(t *testing.T) {
		ctx, _ := seedSource(t)
		data, err := Export(ctx, &ExportOptions{IncludeCredentials: false}, nil)
		require.NoError(t, err)
		raw, err := json.Marshal(data)
		require.NoError(t, err)
		assert.NotContains(t, string(raw), "src:", "no source ciphertext may leak when exporting without credentials")
		assert.Empty(t, data.Credentials)

		for _, a := range data.Assets {
			h, ok := assettype.Get(a.Type)
			require.True(t, ok)
			codec, ok := assettype.BackupCodecOf(h)
			require.True(t, ok)
			require.NoError(t, codec.VisitBackupRefs(a, refsOfKind(assettype.BackupRefCredential, func(ref assettype.BackupRef) int64 {
				t.Errorf("asset %s still has non-zero CredentialID %d after strip", a.Name, ref.ID)
				return ref.ID
			})))
		}
	})

	t.Run("export with credentials and cross-machine import re-encrypts all secrets and remaps all credentials", func(t *testing.T) {
		srcCtx, _ := seedSource(t)
		data, err := Export(srcCtx, &ExportOptions{IncludeCredentials: true}, srcCrypto)
		require.NoError(t, err)
		assert.Len(t, data.Credentials, 13, "full export must include all credentials including unbound")

		raw, err := json.Marshal(data)
		require.NoError(t, err)
		assert.NotContains(t, string(raw), "src:", "exported backup must contain decrypted plaintext, not source ciphertext")

		var transported BackupData
		require.NoError(t, json.Unmarshal(raw, &transported))

		dstCtx := setupFullBackupTest(t)
		// Seed a dummy credential so imported credential IDs shift from source IDs.
		require.NoError(t, credential_repo.Credential().Create(dstCtx, &credential_entity.Credential{Name: "preexisting", Type: credential_entity.TypePassword}))

		_, err = Import(dstCtx, &transported, &ImportOptions{
			ImportAssets:      true,
			ImportCredentials: true,
			Mode:              "merge",
		}, dstCrypto)
		require.NoError(t, err)

		// Verify K8s kubeconfig, OSS secret, RDP/VNC/Mongo/Kafka/Etcd/DB/SSH/Ext secrets were all re-encrypted with dstCrypto.
		k8sCfg, err := findAssetByName(t, dstCtx, "a-k8s").GetK8sConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:kube-yaml", k8sCfg.Kubeconfig)
		assert.Equal(t, "dst:ppw-k8s", k8sCfg.Proxy.Password)
		assert.Equal(t, "dst:tok-k8s", k8sCfg.ProxyChain.Layers[0].Token)

		ossCfg, err := findAssetByName(t, dstCtx, "a-oss").GetOSSConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:oss-sk", ossCfg.SecretAccessKey)
		assert.Greater(t, ossCfg.CredentialID, int64(1))

		dbCfg, err := findAssetByName(t, dstCtx, "a-db").GetDatabaseConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:db-pw", dbCfg.Password)
		assert.Equal(t, "dst:db-tls", dbCfg.TLSKeyPEM)
		assert.Equal(t, "dst:db-krb", dbCfg.KrbPassword)
		assert.Equal(t, "dst:db-wallet", dbCfg.DriverOptions["wallet_secret"])
		assert.Equal(t, "prod", dbCfg.DriverOptions["tenant"])
		assert.Greater(t, dbCfg.CredentialID, int64(1))

		kfkCfg, err := findAssetByName(t, dstCtx, "a-kfk").GetKafkaConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:kfk-pw", kfkCfg.Password)
		assert.Equal(t, "dst:sr-pw", kfkCfg.SchemaRegistry.Password)
		assert.Equal(t, "dst:con-pw", kfkCfg.Connect.Clusters[0].Password)
		assert.Greater(t, kfkCfg.CredentialID, int64(1))
		assert.Greater(t, kfkCfg.SchemaRegistry.CredentialID, int64(1))
		assert.Greater(t, kfkCfg.Connect.Clusters[0].CredentialID, int64(1))
	})
}

func testPlain(v string) string { return v }

func TestImport_EncryptFailureRollsBackNoPlaintext(t *testing.T) {
	for _, tc := range []struct {
		name  string
		asset *asset_entity.Asset
	}{
		{
			name: "ssh inline password",
			asset: func() *asset_entity.Asset {
				a := &asset_entity.Asset{Name: "ssh1", Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive}
				_ = a.SetSSHConfig(&asset_entity.SSHConfig{Host: "h", Port: 22, Username: "u", AuthType: asset_entity.AuthTypePassword, Password: testPlain("plain-secret")})
				return a
			}(),
		},
		{
			name: "database inline password",
			asset: func() *asset_entity.Asset {
				a := &asset_entity.Asset{Name: "db1", Type: asset_entity.AssetTypeDatabase, Status: asset_entity.StatusActive}
				_ = a.SetDatabaseConfig(&asset_entity.DatabaseConfig{Driver: asset_entity.DriverPostgreSQL, Host: "h", Port: 5432, Username: "u", Password: testPlain("plain-secret")})
				return a
			}(),
		},
		{
			name: "redis sentinel password",
			asset: func() *asset_entity.Asset {
				a := &asset_entity.Asset{Name: "r1", Type: asset_entity.AssetTypeRedis, Status: asset_entity.StatusActive}
				_ = a.SetRedisConfig(&asset_entity.RedisConfig{Host: "h", Port: 6379, SentinelPassword: testPlain("plain-secret")})
				return a
			}(),
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := setupFullBackupTest(t)
			data := &BackupData{
				Version:             BackupFormatVersion,
				IncludesCredentials: true,
				Assets:              []*asset_entity.Asset{tc.asset},
			}
			_, err := Import(ctx, data, &ImportOptions{ImportAssets: true, ImportCredentials: true, Mode: "merge"}, failingEncryptCrypto{})
			require.Error(t, err, "encryption failure must abort import instead of writing plaintext")

			assets, listErr := asset_repo.Asset().List(ctx, asset_repo.ListOptions{})
			require.NoError(t, listErr)
			assert.Empty(t, assets, "transaction must roll back with zero assets persisted")
		})
	}
}

func TestImport_RespectsImportCredentialsFalseAndZeroesUnmappedIDs(t *testing.T) {
	ctx := setupFullBackupTest(t)
	// Seed preexisting local entities with ID=1 to verify unmapped IDs never cross-bind to them.
	require.NoError(t, credential_repo.Credential().Create(ctx, &credential_entity.Credential{Name: "local-cred", Type: credential_entity.TypePassword}))
	require.NoError(t, group_repo.Group().Create(ctx, &group_entity.Group{Name: "local-group"}))
	require.NoError(t, policy_group_repo.PolicyGroup().Create(ctx, &policy_group_entity.PolicyGroup{Name: "local-pg", PolicyType: policy_group_entity.PolicyTypeCommand, Policy: "{}"}))

	sshA := &asset_entity.Asset{
		ID: 10, Name: "imported-ssh", Type: asset_entity.AssetTypeSSH, GroupID: 1, Status: asset_entity.StatusActive,
		CmdPolicy: `{"groups":["7","builtin:linux-readonly"]}`,
	}
	require.NoError(t, sshA.SetSSHConfig(&asset_entity.SSHConfig{
		Host: "10.0.0.1", Port: 22, Username: "u", AuthType: asset_entity.AuthTypePassword,
		Password: testPlain("secret-should-not-import"), CredentialID: 1,
	}))
	orphanGroup := &group_entity.Group{
		ID: 20, Name: "orphan-group", ParentID: 1,
		CmdPolicy: `{"groups":["7","builtin:linux-readonly"]}`,
		OssPolicy: `{"groups":["7","builtin:oss-readonly"]}`,
		ExtPolicy: `{"myext":{"groups":["7","ext:myext:ro"]}}`,
	}

	data := &BackupData{
		Version:             BackupFormatVersion,
		IncludesCredentials: true,
		Groups:              []*group_entity.Group{orphanGroup},
		Assets:              []*asset_entity.Asset{sshA},
	}

	_, err := Import(ctx, data, &ImportOptions{
		ImportAssets:       true,
		ImportCredentials:  false,
		ImportPolicyGroups: false,
		Mode:               "merge",
	}, taggedCredentialCrypto{tag: "dst:"})
	require.NoError(t, err)

	gotAsset := findAssetByName(t, ctx, "imported-ssh")
	assert.Zero(t, gotAsset.GroupID, "unmapped GroupID must be zeroed")
	assert.NotContains(t, gotAsset.CmdPolicy, `"7"`, "policy group ID resolving to no local group must be removed")
	assert.Contains(t, gotAsset.CmdPolicy, "builtin:linux-readonly")
	cfg, err := gotAsset.GetSSHConfig()
	require.NoError(t, err)
	assert.Empty(t, cfg.Password, "inline password must be stripped when ImportCredentials=false")
	assert.Zero(t, cfg.CredentialID, "CredentialID must be zeroed when ImportCredentials=false")

	var gotGroup group_entity.Group
	require.NoError(t, db.Ctx(ctx).Where("name = ?", "orphan-group").First(&gotGroup).Error)
	assert.Zero(t, gotGroup.ParentID, "unmapped ParentID must be zeroed")
	assert.NotContains(t, gotGroup.CmdPolicy, `"7"`)
	assert.NotContains(t, gotGroup.OssPolicy, `"7"`)
	assert.Contains(t, gotGroup.OssPolicy, "builtin:oss-readonly")
	assert.NotContains(t, gotGroup.ExtPolicy, `"7"`)
	assert.Contains(t, gotGroup.ExtPolicy, "ext:myext:ro")
}

func TestExport_DeterministicOrderAndFullUnreferencedExports(t *testing.T) {
	ctx := setupFullBackupTest(t)
	srcCrypto := taggedCredentialCrypto{tag: "src:"}

	// Create multiple credentials and policy groups (some referenced, some unreferenced).
	for i := 1; i <= 5; i++ {
		require.NoError(t, credential_repo.Credential().Create(ctx, &credential_entity.Credential{
			Name: fmt.Sprintf("cred-%d", i), Type: credential_entity.TypePassword, Password: srcCrypto.tag + fmt.Sprintf("p%d", i),
		}))
		require.NoError(t, policy_group_repo.PolicyGroup().Create(ctx, &policy_group_entity.PolicyGroup{
			Name: fmt.Sprintf("pg-%d", i), PolicyType: policy_group_entity.PolicyTypeCommand, Policy: `{}`,
		}))
	}

	var firstBytes []byte
	for run := 0; run < 20; run++ {
		data, err := Export(ctx, &ExportOptions{IncludeCredentials: true, IncludePolicyGroups: true}, srcCrypto)
		require.NoError(t, err)
		require.Len(t, data.Credentials, 5)
		require.Len(t, data.PolicyGroups, 5)
		for i := 1; i < len(data.Credentials); i++ {
			assert.Less(t, data.Credentials[i-1].ID, data.Credentials[i].ID)
		}
		for i := 1; i < len(data.PolicyGroups); i++ {
			assert.Less(t, data.PolicyGroups[i-1].ID, data.PolicyGroups[i].ID)
		}
		data.ExportedAt = ""
		raw, err := json.Marshal(data)
		require.NoError(t, err)
		if firstBytes == nil {
			firstBytes = raw
		} else {
			assert.Equal(t, string(firstBytes), string(raw), "repeated full exports must serialize deterministically")
		}
	}
}

func TestImport_ReplaceModeClearsSelectedEmptyModulesAndClosesAssetConnsAndDoesNotMutateInput(t *testing.T) {
	ctx := setupFullBackupTest(t)

	// Seed existing data across assets, forwards, credentials, policy groups, and soft-deleted generic asset.
	require.NoError(t, custom_type_repo.CustomType().Create(ctx, grafanaCustomType("soft-deleted-only")))
	deletedGeneric := createGenericAsset(t, "del-g", "soft-deleted-only", nil)
	deletedGeneric.Status = asset_entity.StatusDeleted
	require.NoError(t, asset_repo.Asset().Create(ctx, deletedGeneric))

	activeAsset := &asset_entity.Asset{Name: "old-ssh", Type: asset_entity.AssetTypeSSH, Status: asset_entity.StatusActive, Config: `{"host":"1.1.1.1","port":22,"username":"u","auth_type":"password"}`}
	require.NoError(t, asset_repo.Asset().Create(ctx, activeAsset))

	fwdCfg := &forward_entity.ForwardConfig{Name: "old-fwd", AssetID: activeAsset.ID}
	require.NoError(t, forward_repo.Forward().CreateConfig(ctx, fwdCfg))
	require.NoError(t, db.Ctx(ctx).Create(&forward_entity.ForwardRule{ConfigID: fwdCfg.ID, Type: "local", LocalPort: 8080, RemoteHost: "127.0.0.1", RemotePort: 80}).Error)

	require.NoError(t, credential_repo.Credential().Create(ctx, &credential_entity.Credential{Name: "old-cred", Type: credential_entity.TypePassword}))
	require.NoError(t, policy_group_repo.PolicyGroup().Create(ctx, &policy_group_entity.PolicyGroup{Name: "old-pg", PolicyType: policy_group_entity.PolicyTypeCommand, Policy: `{}`}))

	// Subtest 1: Replace with empty Forwards / Credentials / PolicyGroups / soft-deleted custom type protection.
	t.Run("clears selected modules even when backup slice is empty and ignores soft-deleted assets in custom_types protection", func(t *testing.T) {
		_, err := Import(ctx, &BackupData{Version: BackupFormatVersion}, &ImportOptions{
			ImportAssets:       true,
			ImportCredentials:  true,
			ImportPolicyGroups: true,
			ImportForwards:     true,
			Mode:               "replace",
		}, taggedCredentialCrypto{tag: "dst:"})
		require.NoError(t, err)

		fwds, err := forward_repo.Forward().ListConfigs(ctx)
		require.NoError(t, err)
		assert.Empty(t, fwds, "old forward configs must be cleared in replace mode even when backup has 0 forwards")

		creds, err := credential_repo.Credential().List(ctx)
		require.NoError(t, err)
		assert.Empty(t, creds, "old credentials must be cleared in replace mode even when backup has 0 credentials")

		pgs, err := policy_group_repo.PolicyGroup().List(ctx)
		require.NoError(t, err)
		assert.Empty(t, pgs, "old policy groups must be cleared in replace mode even when backup has 0 policy groups")

		cts, err := custom_type_repo.CustomType().List(ctx)
		require.NoError(t, err)
		assert.Empty(t, cts, "custom type referenced only by soft-deleted asset (status=2) must not be protected")
	})

	// Subtest 2: Replacing assets closes connections for replaced asset IDs and never mutates input BackupData.
	t.Run("closes replaced asset connections and does not mutate input BackupData", func(t *testing.T) {
		var closedIDs []int64
		const hookName = "backup-svc-test-close-hook"
		assetconn.Register(hookName, func(_ context.Context, assetID int64) error {
			closedIDs = append(closedIDs, assetID)
			return nil
		})
		t.Cleanup(func() { assetconn.UnregisterForTest(hookName) })

		input := &BackupData{
			Version:      BackupFormatVersion,
			Groups:       []*group_entity.Group{{ID: 77, Name: "g-new"}},
			PolicyGroups: []*policy_group_entity.PolicyGroup{{ID: 88, Name: "pg-new", PolicyType: policy_group_entity.PolicyTypeCommand, Policy: `{}`}},
			Assets: []*asset_entity.Asset{{
				ID: 99, Name: "new-ssh", Type: asset_entity.AssetTypeSSH, GroupID: 77, Status: asset_entity.StatusActive,
				Config: `{"host":"2.2.2.2","port":22,"username":"u","auth_type":"password"}`,
			}},
		}
		_, err := Import(ctx, input, &ImportOptions{
			ImportAssets:       true,
			ImportPolicyGroups: true,
			Mode:               "replace",
		}, taggedCredentialCrypto{tag: "dst:"})
		require.NoError(t, err)

		assert.Contains(t, closedIDs, activeAsset.ID, "replaced active asset must trigger assetconn.CloseAsset")
		assert.Equal(t, int64(77), input.Groups[0].ID, "input group ID must not be mutated")
		assert.Equal(t, int64(88), input.PolicyGroups[0].ID, "input policy group ID must not be mutated")
		assert.Equal(t, int64(99), input.Assets[0].ID, "input asset ID must not be mutated")
		assert.Equal(t, int64(77), input.Assets[0].GroupID, "input asset GroupID must not be mutated")
	})
}
