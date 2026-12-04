package credential_resolver

import (
	"context"
	"testing"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/service/credential_svc"
	"github.com/stretchr/testify/assert"
)

func setupCredentialSvc(t *testing.T) *credential_svc.CredentialSvc {
	svc := credential_svc.New("test-master-key-1234567890abcdef", []byte("test-salt-16byte"))
	credential_svc.SetDefault(svc)
	t.Cleanup(func() { credential_svc.SetDefault(nil) })
	return svc
}

// 数据库 / Redis / MongoDB 三类资产的口令解析是同一条契约：空值原样返回空、
// 密文解密回明文、非密文报错并点名是哪一类密码。
func TestResolvePasswordPerAssetType(t *testing.T) {
	cases := []struct {
		name     string
		errLabel string
		resolve  func(password string) (string, error)
	}{
		{
			name:     "database",
			errLabel: "解密数据库密码失败",
			resolve: func(password string) (string, error) {
				return Default().ResolveDatabasePassword(context.Background(), &asset_entity.DatabaseConfig{Password: password})
			},
		},
		{
			name:     "redis",
			errLabel: "解密 Redis 密码失败",
			resolve: func(password string) (string, error) {
				return Default().ResolveRedisPassword(context.Background(), &asset_entity.RedisConfig{Password: password})
			},
		},
		{
			name:     "mongodb",
			errLabel: "解密 MongoDB 密码失败",
			resolve: func(password string) (string, error) {
				return Default().ResolveMongoDBPassword(context.Background(), &asset_entity.MongoDBConfig{Password: password})
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := setupCredentialSvc(t)
			plain := tc.name + "-secret"

			got, err := tc.resolve("")
			assert.NoError(t, err)
			assert.Equal(t, "", got)

			encrypted, err := svc.Encrypt(plain)
			assert.NoError(t, err)
			got, err = tc.resolve(encrypted)
			assert.NoError(t, err)
			assert.Equal(t, plain, got)

			_, err = tc.resolve("plain-text-not-encrypted")
			assert.Error(t, err)
			assert.Contains(t, err.Error(), tc.errLabel)
		})
	}
}

func TestResolveRedisSentinelPassword(t *testing.T) {
	svc := setupCredentialSvc(t)
	r := Default()

	password, err := r.ResolveRedisSentinelPassword(&asset_entity.RedisConfig{})
	assert.NoError(t, err)
	assert.Equal(t, "", password)

	encrypted, err := svc.Encrypt("sentinel-secret")
	assert.NoError(t, err)
	// 哨兵密码独立于数据节点密码/托管凭据,只取 SentinelPassword。
	password, err = r.ResolveRedisSentinelPassword(&asset_entity.RedisConfig{SentinelPassword: encrypted, CredentialID: 7})
	assert.NoError(t, err)
	assert.Equal(t, "sentinel-secret", password)

	_, err = r.ResolveRedisSentinelPassword(&asset_entity.RedisConfig{SentinelPassword: "not-encrypted"})
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "哨兵密码")
}
