package assettype

import (
	"context"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/service/credential_resolver"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

type mongodbHandler struct{}

func init() {
	Register(&mongodbHandler{})
	policy.RegisterDefaultPolicy("mongodb", func() any { return asset_entity.DefaultMongoPolicy() })
}

func (h *mongodbHandler) Type() string     { return asset_entity.AssetTypeMongoDB }
func (h *mongodbHandler) DefaultPort() int { return 27017 }

func (h *mongodbHandler) SafeView(a *asset_entity.Asset) map[string]any {
	cfg, err := a.GetMongoDBConfig()
	if err != nil || cfg == nil {
		return nil
	}
	return map[string]any{
		"host": cfg.Host, "port": cfg.Port,
		"username": cfg.Username, "database": cfg.Database,
		"legacy_compat": cfg.LegacyCompat,
	}
}

func (h *mongodbHandler) AuthenticationAssociation(a *asset_entity.Asset) (AuthenticationAssociation, bool, error) {
	cfg, err := a.GetMongoDBConfig()
	if err != nil || cfg == nil {
		return AuthenticationAssociation{}, false, err
	}
	return passwordAuthenticationAssociation(cfg.CredentialID)
}

func (h *mongodbHandler) ResolvePassword(ctx context.Context, a *asset_entity.Asset) (string, error) {
	cfg, err := a.GetMongoDBConfig()
	if err != nil {
		return "", fmt.Errorf("get MongoDB config failed: %w", err)
	}
	return credential_resolver.Default().ResolvePasswordGeneric(ctx, cfg)
}

func (h *mongodbHandler) ValidateCreateArgs(args map[string]any) error {
	return validateRemoteServerArgs(args)
}

func (h *mongodbHandler) DefaultPolicy() any { return asset_entity.DefaultMongoPolicy() }
func (h *mongodbHandler) PolicyKind() string { return policy.PolicyKindMongo }

func (h *mongodbHandler) ApplyCreateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	a.SSHTunnelID = ArgInt64(args, "ssh_asset_id")
	cfg := &asset_entity.MongoDBConfig{
		Host:         ArgString(args, "host"),
		Port:         ArgInt(args, "port"),
		Username:     ArgString(args, "username"),
		CredentialID: ArgInt64(args, "credential_id"),
		Database:     ArgString(args, "database"),
		LegacyCompat: ArgBool(args, "legacy_compat"),
		AuthSource:   "admin",
	}
	if password := ArgString(args, "password"); password != "" {
		encrypted, err := credential_svc.Default().Encrypt(password)
		if err != nil {
			return fmt.Errorf("encrypt MongoDB password: %w", err)
		}
		cfg.Password = encrypted
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain, &cfg.SSHAssetID); err != nil {
		return err
	}
	return a.SetMongoDBConfig(cfg)
}

func (h *mongodbHandler) ApplyUpdateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	cfg, err := a.GetMongoDBConfig()
	if err != nil || cfg == nil {
		return err
	}
	if v := ArgString(args, "host"); v != "" {
		cfg.Host = v
	}
	if v := ArgInt(args, "port"); v > 0 {
		cfg.Port = v
	}
	if v := ArgString(args, "username"); v != "" {
		cfg.Username = v
	}
	if _, ok := args["database"]; ok {
		cfg.Database = ArgString(args, "database")
	}
	if _, ok := args["legacy_compat"]; ok {
		cfg.LegacyCompat = ArgBool(args, "legacy_compat")
	}
	if _, ok := args["ssh_asset_id"]; ok {
		a.SSHTunnelID = ArgInt64(args, "ssh_asset_id")
	}
	if _, ok := args["credential_id"]; ok {
		cfg.CredentialID = ArgInt64(args, "credential_id")
		cfg.Password = ""
	}
	if password := ArgString(args, "password"); password != "" {
		encrypted, err := credential_svc.Default().Encrypt(password)
		if err != nil {
			return fmt.Errorf("encrypt MongoDB password: %w", err)
		}
		cfg.Password = encrypted
		cfg.CredentialID = 0
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain, &cfg.SSHAssetID); err != nil {
		return err
	}
	return a.SetMongoDBConfig(cfg)
}

func (h *mongodbHandler) VisitBackupCredentialRefs(a *asset_entity.Asset, fn BackupCredentialRefVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetMongoDBConfig()
	if err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient backup traversal
	}
	changed := false
	visitCredentialRef(&cfg.CredentialID, false, fn, &changed)
	if !changed {
		return nil
	}
	return a.SetMongoDBConfig(cfg)
}

func (h *mongodbHandler) VisitBackupSecrets(_ context.Context, a *asset_entity.Asset, _ BackupCodecOptions, fn BackupSecretVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetMongoDBConfig()
	if err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient backup traversal
	}
	changed := false
	if err := visitSecretField(BackupSecret{Field: "password"}, &cfg.Password, fn, &changed); err != nil {
		return err
	}
	if err := visitProxySecrets(cfg.Proxy, false, fn, &changed); err != nil {
		return err
	}
	if err := visitProxyChainSecrets(cfg.ProxyChain, fn, &changed); err != nil {
		return err
	}
	if !changed {
		return nil
	}
	return a.SetMongoDBConfig(cfg)
}
