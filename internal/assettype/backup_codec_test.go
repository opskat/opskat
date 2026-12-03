package assettype

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/dbdriver/dbdrivertest"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
	"github.com/opskat/opskat/pkg/dbdriver"
)

func srcEnc(v string) string { return "src:" + v }

func testProxyChainWithSecrets() *asset_entity.ProxyChainConfig {
	return &asset_entity.ProxyChainConfig{
		Layers: []asset_entity.ProxyChainLayer{
			{Type: asset_entity.ProxyChainLayerHTTPTunnel, URL: "https://tun.internal", Token: srcEnc("tun-tok")},
			{Type: asset_entity.ProxyChainLayerSOCKS5, Host: "10.0.0.1", Port: 1080, Password: srcEnc("socks-pw")},
		},
	}
}

func testDecryptVisitor(prefix string) BackupSecretVisitor {
	return func(s BackupSecret, value string) (string, error) {
		plain, ok := strings.CutPrefix(value, prefix)
		if !ok {
			return "", fmt.Errorf("unexpected ciphertext for %s: %q", s.Field, value)
		}
		return plain, nil
	}
}

func testEncryptVisitor(prefix string) BackupSecretVisitor {
	return func(_ BackupSecret, value string) (string, error) {
		return prefix + value, nil
	}
}

func testStripVisitor() BackupSecretVisitor {
	return func(BackupSecret, string) (string, error) {
		return "", nil
	}
}

// visitCredentialRefsOf visits only the managed credential references c finds in a.
func visitCredentialRefsOf(c BackupCodec, a *asset_entity.Asset, fn BackupRefVisitor) error {
	return c.VisitBackupRefs(a, func(ref BackupRef) int64 {
		if ref.Kind != BackupRefCredential {
			return ref.ID
		}
		return fn(ref)
	})
}

func TestBackupCodec_AllBuiltinHandlersImplementContract(t *testing.T) {
	handlers := All()
	require.NotEmpty(t, handlers)
	for _, h := range handlers {
		_, ok := BackupCodecOf(h)
		assert.True(t, ok, "asset type handler %q must implement BackupCodec", h.Type())
	}
}

func TestBackupCodec_SSH(t *testing.T) {
	h, ok := Get(asset_entity.AssetTypeSSH)
	require.True(t, ok)
	codec, ok := BackupCodecOf(h)
	require.True(t, ok)

	makeAsset := func() *asset_entity.Asset {
		a := &asset_entity.Asset{Name: "ssh-1", Type: asset_entity.AssetTypeSSH}
		require.NoError(t, a.SetSSHConfig(&asset_entity.SSHConfig{
			Host:                 "10.0.0.1",
			Port:                 22,
			Username:             "root",
			AuthType:             asset_entity.AuthTypePassword,
			Password:             srcEnc("ssh-pw"),
			PrivateKeyPassphrase: srcEnc("key-pass"),
			PrivateKeys:          []string{"/home/user/.ssh/id_ed25519"},
			CredentialID:         11,
			Proxy:                &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("proxy-pw")},
			ProxyChain:           testProxyChainWithSecrets(),
		}))
		return a
	}

	t.Run("collect and remap credential ref", func(t *testing.T) {
		a := makeAsset()
		var collected []int64
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 {
			collected = append(collected, ref.ID)
			return ref.ID
		}))
		assert.Equal(t, []int64{11}, collected)

		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 100 }))
		cfg, err := a.GetSSHConfig()
		require.NoError(t, err)
		assert.Equal(t, int64(111), cfg.CredentialID)
	})

	t.Run("decrypt and re-encrypt all secrets", func(t *testing.T) {
		a := makeAsset()
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		cfg, err := a.GetSSHConfig()
		require.NoError(t, err)
		assert.Equal(t, "ssh-pw", cfg.Password)
		assert.Equal(t, "key-pass", cfg.PrivateKeyPassphrase)
		assert.Equal(t, "proxy-pw", cfg.Proxy.Password)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
		assert.Equal(t, "socks-pw", cfg.ProxyChain.Layers[1].Password)

		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testEncryptVisitor("dst:")))
		cfg, err = a.GetSSHConfig()
		require.NoError(t, err)
		assert.Equal(t, "dst:ssh-pw", cfg.Password)
		assert.Equal(t, "dst:key-pass", cfg.PrivateKeyPassphrase)
		assert.Equal(t, "dst:proxy-pw", cfg.Proxy.Password)
		assert.Equal(t, "dst:tun-tok", cfg.ProxyChain.Layers[0].Token)
		assert.Equal(t, "dst:socks-pw", cfg.ProxyChain.Layers[1].Password)
	})

	t.Run("strip clears all secrets and private key paths", func(t *testing.T) {
		a := makeAsset()
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{Strip: true}, testStripVisitor()))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(BackupRef) int64 { return 0 }))
		cfg, err := a.GetSSHConfig()
		require.NoError(t, err)
		assert.Empty(t, cfg.Password)
		assert.Empty(t, cfg.PrivateKeyPassphrase)
		assert.Empty(t, cfg.PrivateKeys)
		assert.Zero(t, cfg.CredentialID)
		assert.Empty(t, cfg.Proxy.Password)
		assert.Empty(t, cfg.ProxyChain.Layers[0].Token)
		assert.Empty(t, cfg.ProxyChain.Layers[1].Password)
	})

	t.Run("visitor error aborts immediately", func(t *testing.T) {
		a := makeAsset()
		err := codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, func(s BackupSecret, _ string) (string, error) {
			if s.Field == "private_key_passphrase" {
				return "", errors.New("boom")
			}
			return "ok", nil
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "private_key_passphrase")
	})
}

func TestBackupCodec_Database(t *testing.T) {
	fake := dbdrivertest.NewFake()
	fake.Desc.DriverFields = []dbdriver.DriverField{
		{Key: "wallet_secret", Type: dbdriver.FieldTypePassword, Tab: dbdriver.TabConnection},
		{Key: "tenant", Type: dbdriver.FieldTypeText, Tab: dbdriver.TabConnection},
	}
	dbdrivertest.Register(t, fake)
	testDriverID := fake.Desc.ID

	h, ok := Get(asset_entity.AssetTypeDatabase)
	require.True(t, ok)
	codec, ok := BackupCodecOf(h)
	require.True(t, ok)

	makeAsset := func() *asset_entity.Asset {
		a := &asset_entity.Asset{Name: "db-1", Type: asset_entity.AssetTypeDatabase}
		require.NoError(t, a.SetDatabaseConfig(&asset_entity.DatabaseConfig{
			Driver:       testDriverID,
			Host:         "10.0.0.2",
			Port:         5432,
			Username:     "admin",
			Password:     srcEnc("db-pw"),
			CredentialID: 22,
			TLSKeyPEM:    srcEnc("db-tls-key"),
			KrbPassword:  srcEnc("krb-pw"),
			DriverOptions: map[string]any{
				"wallet_secret": srcEnc("wallet-pw"),
				"tenant":        "prod",
			},
			Proxy:      &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("db-proxy-pw")},
			ProxyChain: testProxyChainWithSecrets(),
		}))
		return a
	}

	a := makeAsset()
	var refs []int64
	require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 {
		refs = append(refs, ref.ID)
		return 222
	}))
	assert.Equal(t, []int64{22}, refs)

	require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
	cfg, err := a.GetDatabaseConfig()
	require.NoError(t, err)
	assert.Equal(t, int64(222), cfg.CredentialID)
	assert.Equal(t, "db-pw", cfg.Password)
	assert.Equal(t, "db-tls-key", cfg.TLSKeyPEM)
	assert.Equal(t, "krb-pw", cfg.KrbPassword)
	assert.Equal(t, "wallet-pw", cfg.DriverOptions["wallet_secret"])
	assert.Equal(t, "prod", cfg.DriverOptions["tenant"])
	assert.Equal(t, "db-proxy-pw", cfg.Proxy.Password)
	assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
	assert.Equal(t, "socks-pw", cfg.ProxyChain.Layers[1].Password)

	// Strip removes only secret driver_options while keeping plain driver_options.
	a2 := makeAsset()
	require.NoError(t, codec.VisitBackupSecrets(context.Background(), a2, BackupCodecOptions{Strip: true}, testStripVisitor()))
	cfg2, err := a2.GetDatabaseConfig()
	require.NoError(t, err)
	assert.Empty(t, cfg2.Password)
	assert.Empty(t, cfg2.TLSKeyPEM)
	assert.Empty(t, cfg2.KrbPassword)
	_, hasSecretOpt := cfg2.DriverOptions["wallet_secret"]
	assert.False(t, hasSecretOpt)
	assert.Equal(t, "prod", cfg2.DriverOptions["tenant"])
	assert.Empty(t, cfg2.Proxy.Password)
	assert.Empty(t, cfg2.ProxyChain.Layers[0].Token)
	assert.Empty(t, cfg2.ProxyChain.Layers[1].Password)
}

func TestBackupCodec_AllRemainingAssetTypes(t *testing.T) {
	t.Run("redis", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeRedis)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeRedis}
		require.NoError(t, a.SetRedisConfig(&asset_entity.RedisConfig{
			Host: "10.0.0.3", Port: 6379, Password: srcEnc("r-pw"), SentinelPassword: srcEnc("s-pw"),
			CredentialID: 33, TLSKeyPEM: srcEnc("r-key"),
			Proxy:      &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("r-proxy")},
			ProxyChain: testProxyChainWithSecrets(),
		}))
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 10 }))
		cfg, err := a.GetRedisConfig()
		require.NoError(t, err)
		assert.Equal(t, "r-pw", cfg.Password)
		assert.Equal(t, "s-pw", cfg.SentinelPassword)
		assert.Equal(t, "r-key", cfg.TLSKeyPEM)
		assert.Equal(t, "r-proxy", cfg.Proxy.Password)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
		assert.Equal(t, "socks-pw", cfg.ProxyChain.Layers[1].Password)
		assert.Equal(t, int64(43), cfg.CredentialID)
	})

	t.Run("rdp", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeRDP)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeRDP}
		require.NoError(t, a.SetRDPConfig(&asset_entity.RDPConfig{
			Host: "10.0.0.4", Port: 3389, Username: "admin", Password: srcEnc("rdp-pw"), CredentialID: 44,
			Proxy:      &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("rdp-proxy")},
			ProxyChain: testProxyChainWithSecrets(),
		}))
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 10 }))
		cfg, err := a.GetRDPConfig()
		require.NoError(t, err)
		assert.Equal(t, "rdp-pw", cfg.Password)
		assert.Equal(t, "rdp-proxy", cfg.Proxy.Password)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
		assert.Equal(t, int64(54), cfg.CredentialID)
	})

	t.Run("vnc", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeVNC)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeVNC}
		require.NoError(t, a.SetVNCConfig(&asset_entity.VNCConfig{
			Host: "10.0.0.5", Port: 5900, Password: srcEnc("vnc-pw"), CredentialID: 55,
			ProxyChain: testProxyChainWithSecrets(),
		}))
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 10 }))
		cfg, err := a.GetVNCConfig()
		require.NoError(t, err)
		assert.Equal(t, "vnc-pw", cfg.Password)
		assert.Equal(t, "socks-pw", cfg.ProxyChain.Layers[1].Password)
		assert.Equal(t, int64(65), cfg.CredentialID)
	})

	t.Run("mongodb", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeMongoDB)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeMongoDB}
		require.NoError(t, a.SetMongoDBConfig(&asset_entity.MongoDBConfig{
			Host: "10.0.0.6", Port: 27017, Password: srcEnc("mgo-pw"), CredentialID: 66,
			Proxy:      &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("mgo-proxy")},
			ProxyChain: testProxyChainWithSecrets(),
		}))
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 10 }))
		cfg, err := a.GetMongoDBConfig()
		require.NoError(t, err)
		assert.Equal(t, "mgo-pw", cfg.Password)
		assert.Equal(t, "mgo-proxy", cfg.Proxy.Password)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
		assert.Equal(t, int64(76), cfg.CredentialID)
	})

	t.Run("kafka with schema registry and connect clusters", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeKafka)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeKafka}
		require.NoError(t, a.SetKafkaConfig(&asset_entity.KafkaConfig{
			Brokers:      []string{"10.0.0.7:9092"},
			Password:     srcEnc("kfk-pw"),
			CredentialID: 71,
			TLSKeyPEM:    srcEnc("kfk-tls"),
			SchemaRegistry: asset_entity.KafkaSchemaRegistryConfig{
				Enabled: true, URL: "https://sr", Password: srcEnc("sr-pw"), CredentialID: 72,
			},
			Connect: asset_entity.KafkaConnectConfig{
				Enabled: true,
				Clusters: []asset_entity.KafkaConnectClusterConfig{
					{Name: "c1", URL: "https://c1", Password: srcEnc("c1-pw"), CredentialID: 73},
					{Name: "c2", URL: "https://c2", Password: srcEnc("c2-pw"), CredentialID: 74},
				},
			},
			Proxy:      &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("kfk-proxy")},
			ProxyChain: testProxyChainWithSecrets(),
		}))
		var refs []int64
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 {
			refs = append(refs, ref.ID)
			return ref.ID + 100
		}))
		assert.Equal(t, []int64{71, 72, 73, 74}, refs)

		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		cfg, err := a.GetKafkaConfig()
		require.NoError(t, err)
		assert.Equal(t, "kfk-pw", cfg.Password)
		assert.Equal(t, "kfk-tls", cfg.TLSKeyPEM)
		assert.Equal(t, "sr-pw", cfg.SchemaRegistry.Password)
		assert.Equal(t, "c1-pw", cfg.Connect.Clusters[0].Password)
		assert.Equal(t, "c2-pw", cfg.Connect.Clusters[1].Password)
		assert.Equal(t, "kfk-proxy", cfg.Proxy.Password)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
		assert.Equal(t, int64(171), cfg.CredentialID)
		assert.Equal(t, int64(172), cfg.SchemaRegistry.CredentialID)
		assert.Equal(t, int64(173), cfg.Connect.Clusters[0].CredentialID)
		assert.Equal(t, int64(174), cfg.Connect.Clusters[1].CredentialID)
	})

	t.Run("k8s", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeK8s)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeK8s}
		require.NoError(t, a.SetK8sConfig(&asset_entity.K8sConfig{
			Kubeconfig: srcEnc("apiVersion: v1"),
			Proxy:      &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("k8s-proxy")},
			ProxyChain: testProxyChainWithSecrets(),
		}))
		require.NoError(t, codec.VisitBackupRefs(a, func(BackupRef) int64 { t.Fatal("unexpected ref"); return 0 }))
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		cfg, err := a.GetK8sConfig()
		require.NoError(t, err)
		assert.Equal(t, "apiVersion: v1", cfg.Kubeconfig)
		assert.Equal(t, "k8s-proxy", cfg.Proxy.Password)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
	})

	t.Run("etcd", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeEtcd)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeEtcd}
		require.NoError(t, a.SetEtcdConfig(&asset_entity.EtcdConfig{
			Endpoints:    []string{"10.0.0.8:2379"},
			Password:     srcEnc("etd-pw"),
			CredentialID: 88,
			TLSKeyPEM:    srcEnc("etd-tls"),
			Proxy:        &asset_entity.ProxyConfig{Type: "socks5", Host: "127.0.0.1", Port: 1080, Password: srcEnc("etd-proxy")},
			ProxyChain:   testProxyChainWithSecrets(),
		}))
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 10 }))
		cfg, err := a.GetEtcdConfig()
		require.NoError(t, err)
		assert.Equal(t, "etd-pw", cfg.Password)
		assert.Equal(t, "etd-tls", cfg.TLSKeyPEM)
		assert.Equal(t, "etd-proxy", cfg.Proxy.Password)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
		assert.Equal(t, int64(98), cfg.CredentialID)
	})

	t.Run("oss", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeOSS)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		a := &asset_entity.Asset{Type: asset_entity.AssetTypeOSS}
		require.NoError(t, a.SetOSSConfig(&asset_entity.OSSConfig{
			Provider: "s3", Endpoint: "https://s3.internal", AccessKeyID: "AK",
			SecretAccessKey: srcEnc("oss-sk"), CredentialID: 99, ProxyChain: testProxyChainWithSecrets(),
		}))
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 10 }))
		cfg, err := a.GetOSSConfig()
		require.NoError(t, err)
		assert.Equal(t, "oss-sk", cfg.SecretAccessKey)
		assert.Equal(t, "socks-pw", cfg.ProxyChain.Layers[1].Password)
		assert.Equal(t, int64(109), cfg.CredentialID)
	})

	t.Run("generic", func(t *testing.T) {
		h, _ := Get(asset_entity.AssetTypeGeneric)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		ct := &custom_type_entity.CustomType{
			Slug: "demo",
			Fields: []custom_type_entity.Field{
				{Name: "host"},
				{Name: "api_key", Secret: true},
				{Name: "managed_tok", Secret: true},
			},
		}
		a := &asset_entity.Asset{Type: asset_entity.AssetTypeGeneric}
		require.NoError(t, a.SetGenericConfig(&asset_entity.GenericConfig{
			CustomType: "demo",
			Values: map[string]asset_entity.GenericValue{
				"host":        {Value: "demo.internal"},
				"api_key":     {Value: srcEnc("key-1")},
				"managed_tok": {CredentialID: 123},
			},
			GenericConnection: asset_entity.GenericConnection{
				TLSKeyPEM:  srcEnc("gen-tls"),
				ProxyChain: testProxyChainWithSecrets(),
			},
		}))
		opts := BackupCodecOptions{CustomType: func(slug string) (*custom_type_entity.CustomType, error) {
			if slug == "demo" {
				return ct, nil
			}
			return nil, nil
		}}
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, opts, testDecryptVisitor("src:")))
		require.NoError(t, visitCredentialRefsOf(codec, a, func(ref BackupRef) int64 { return ref.ID + 1 }))
		cfg, err := a.GetGenericConfig()
		require.NoError(t, err)
		assert.Equal(t, "demo.internal", cfg.Values["host"].Value)
		assert.Equal(t, "key-1", cfg.Values["api_key"].Value)
		assert.Equal(t, int64(124), cfg.Values["managed_tok"].CredentialID)
		assert.Equal(t, "gen-tls", cfg.TLSKeyPEM)
		assert.Equal(t, "tun-tok", cfg.ProxyChain.Layers[0].Token)
	})

	t.Run("local and serial are explicit no-ops", func(t *testing.T) {
		for _, typ := range []string{asset_entity.AssetTypeLocal, asset_entity.AssetTypeSerial} {
			h, ok := Get(typ)
			require.True(t, ok)
			codec, ok := BackupCodecOf(h)
			require.True(t, ok)
			a := &asset_entity.Asset{Type: typ, Config: `{}`}
			require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, func(BackupSecret, string) (string, error) {
				t.Fatalf("%s should not visit any secrets", typ)
				return "", nil
			}))
			require.NoError(t, codec.VisitBackupRefs(a, func(BackupRef) int64 {
				t.Fatalf("%s should not visit any refs", typ)
				return 0
			}))
		}
	})

	t.Run("extension", func(t *testing.T) {
		const extType = "backup-codec-ext"
		require.NoError(t, RegisterExtensionType(ExtensionTypeSpec{
			Type:          extType,
			ExtensionName: "acme",
			ConfigFields:  []string{"endpoint", "api_token"},
			SecretFields:  []string{"api_token"},
			Connection: ExtensionConnectionSpec{
				ConfigKey:  "__opskat_connection",
				ProxyChain: true,
				TLS:        true,
			},
		}))
		t.Cleanup(func() { Unregister(extType) })

		h, ok := Get(extType)
		require.True(t, ok)
		codec, ok := BackupCodecOf(h)
		require.True(t, ok)

		rawCfg, err := json.Marshal(map[string]any{
			"endpoint":  "https://acme.internal",
			"api_token": srcEnc("ext-tok"),
			"__opskat_connection": asset_entity.ExtensionConnectionConfig{
				TLS:        &asset_entity.ExtensionTLSConfig{Enabled: true, ClientKey: srcEnc("ext-tls-key")},
				ProxyChain: testProxyChainWithSecrets(),
			},
		})
		require.NoError(t, err)
		a := &asset_entity.Asset{Type: extType, ExtensionName: "acme", Config: string(rawCfg)}
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{}, testDecryptVisitor("src:")))

		var decoded map[string]any
		require.NoError(t, json.Unmarshal([]byte(a.Config), &decoded))
		assert.Equal(t, "https://acme.internal", decoded["endpoint"])
		assert.Equal(t, "ext-tok", decoded["api_token"])
		connBytes, err := json.Marshal(decoded["__opskat_connection"])
		require.NoError(t, err)
		var conn asset_entity.ExtensionConnectionConfig
		require.NoError(t, json.Unmarshal(connBytes, &conn))
		require.NotNil(t, conn.TLS)
		assert.Equal(t, "ext-tls-key", conn.TLS.ClientKey)
		require.NotNil(t, conn.ProxyChain)
		assert.Equal(t, "tun-tok", conn.ProxyChain.Layers[0].Token)
		assert.Equal(t, "socks-pw", conn.ProxyChain.Layers[1].Password)

		// Strip clears extension secret fields and host connection secrets.
		require.NoError(t, codec.VisitBackupSecrets(context.Background(), a, BackupCodecOptions{Strip: true}, testStripVisitor()))
		decoded = map[string]any{}
		require.NoError(t, json.Unmarshal([]byte(a.Config), &decoded))
		assert.Equal(t, "https://acme.internal", decoded["endpoint"])
		assert.Empty(t, decoded["api_token"])
		connBytes, err = json.Marshal(decoded["__opskat_connection"])
		require.NoError(t, err)
		conn = asset_entity.ExtensionConnectionConfig{}
		require.NoError(t, json.Unmarshal(connBytes, &conn))
		assert.Empty(t, conn.TLS.ClientKey)
		assert.Empty(t, conn.ProxyChain.Layers[0].Token)
		assert.Empty(t, conn.ProxyChain.Layers[1].Password)
	})
}

func TestBackupCodec_ProxyChainRefs(t *testing.T) {
	h, ok := Get(asset_entity.AssetTypeRedis)
	require.True(t, ok)
	codec, ok := BackupCodecOf(h)
	require.True(t, ok)
	makeAsset := func() *asset_entity.Asset {
		a := &asset_entity.Asset{Type: asset_entity.AssetTypeRedis}
		require.NoError(t, a.SetRedisConfig(&asset_entity.RedisConfig{Host: "h", Port: 6379, ProxyChain: &asset_entity.ProxyChainConfig{
			Layers: []asset_entity.ProxyChainLayer{
				{ID: asset_entity.LegacySSHProxyLayerID(5), Type: asset_entity.ProxyChainLayerSSH, SSHAssetID: 5},
				{ID: "socks", Type: asset_entity.ProxyChainLayerSOCKS5, Host: "127.0.0.1", Port: 1080},
				{ID: "named", Type: asset_entity.ProxyChainLayerSSH, SSHAssetID: 6},
				{ID: asset_entity.LegacySSHProxyLayerID(7), Type: asset_entity.ProxyChainLayerSSH, SSHAssetID: 7},
			},
		}}))
		return a
	}

	t.Run("remapped hops keep their layer, cleared hops lose it", func(t *testing.T) {
		a := makeAsset()
		require.NoError(t, codec.VisitBackupRefs(a, func(ref BackupRef) int64 {
			return map[int64]int64{5: 50, 6: 60}[ref.ID]
		}))
		cfg, err := a.GetRedisConfig()
		require.NoError(t, err)
		require.NotNil(t, cfg.ProxyChain)
		assert.Equal(t, []asset_entity.ProxyChainLayer{
			{ID: asset_entity.LegacySSHProxyLayerID(50), Type: asset_entity.ProxyChainLayerSSH, SSHAssetID: 50},
			{ID: "socks", Type: asset_entity.ProxyChainLayerSOCKS5, Host: "127.0.0.1", Port: 1080},
			{ID: "named", Type: asset_entity.ProxyChainLayerSSH, SSHAssetID: 60},
		}, cfg.ProxyChain.Layers)
	})

	t.Run("a chain left without layers is removed", func(t *testing.T) {
		a := &asset_entity.Asset{Type: asset_entity.AssetTypeRedis}
		require.NoError(t, a.SetRedisConfig(&asset_entity.RedisConfig{Host: "h", Port: 6379, ProxyChain: &asset_entity.ProxyChainConfig{
			Layers: []asset_entity.ProxyChainLayer{{Type: asset_entity.ProxyChainLayerSSH, SSHAssetID: 5}},
		}}))
		require.NoError(t, codec.VisitBackupRefs(a, func(BackupRef) int64 { return 0 }))
		cfg, err := a.GetRedisConfig()
		require.NoError(t, err)
		assert.Nil(t, cfg.ProxyChain)
	})

	t.Run("unchanged refs leave the config byte-identical", func(t *testing.T) {
		a := makeAsset()
		before := a.Config
		require.NoError(t, codec.VisitBackupRefs(a, func(ref BackupRef) int64 { return ref.ID }))
		assert.Equal(t, before, a.Config)
	})
}

func TestBackupCodec_SSHAgentSourceRefsFollowTheirMode(t *testing.T) {
	h, ok := Get(asset_entity.AssetTypeSSH)
	require.True(t, ok)
	codec, ok := BackupCodecOf(h)
	require.True(t, ok)
	visitAgentRefs := func(cfg *asset_entity.SSHConfig) []string {
		a := &asset_entity.Asset{Type: asset_entity.AssetTypeSSH}
		require.NoError(t, a.SetSSHConfig(cfg))
		var fields []string
		require.NoError(t, codec.VisitBackupRefs(a, func(ref BackupRef) int64 {
			if ref.Kind == BackupRefAgentSource {
				fields = append(fields, ref.Field)
			}
			return ref.ID
		}))
		return fields
	}

	assert.Equal(t, []string{"agent_source_id", "agent_forward_source_id"}, visitAgentRefs(&asset_entity.SSHConfig{
		AuthType: asset_entity.AuthTypeAgent, AgentSourceID: 3, AgentForwarding: true, AgentForwardSourceID: 4,
	}))
	assert.Empty(t, visitAgentRefs(&asset_entity.SSHConfig{
		AuthType: asset_entity.AuthTypePassword, AgentSourceID: 3, AgentForwardSourceID: 4,
	}), "source IDs outside their mode are not references")
}
