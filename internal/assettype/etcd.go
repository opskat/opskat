package assettype

import (
	"context"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/service/credential_resolver"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

type etcdHandler struct{}

func init() {
	Register(&etcdHandler{})
	policy.RegisterDefaultPolicy("etcd", func() any { return asset_entity.DefaultEtcdPolicy() })
}

func (h *etcdHandler) Type() string     { return asset_entity.AssetTypeEtcd }
func (h *etcdHandler) DefaultPort() int { return 2379 }

// SafeView 仅返回不敏感字段；TLS 证书/私钥/CA 路径都不暴露给前端 list 视图。
func (h *etcdHandler) SafeView(a *asset_entity.Asset) map[string]any {
	cfg, err := a.GetEtcdConfig()
	if err != nil || cfg == nil {
		return nil
	}
	view := map[string]any{
		"endpoints": cfg.Endpoints,
		"username":  cfg.Username,
		"tls":       cfg.TLS,
	}
	if cfg.TLSServerName != "" {
		view["tls_server_name"] = cfg.TLSServerName
	}
	if cfg.DialTimeoutSeconds > 0 {
		view["dial_timeout_seconds"] = cfg.DialTimeoutSeconds
	}
	if cfg.CommandTimeoutSeconds > 0 {
		view["command_timeout_seconds"] = cfg.CommandTimeoutSeconds
	}
	return view
}

func (h *etcdHandler) AuthenticationAssociation(a *asset_entity.Asset) (AuthenticationAssociation, bool, error) {
	cfg, err := a.GetEtcdConfig()
	if err != nil || cfg == nil {
		return AuthenticationAssociation{}, false, err
	}
	return passwordAuthenticationAssociation(cfg.CredentialID)
}

func (h *etcdHandler) ResolvePassword(ctx context.Context, a *asset_entity.Asset) (string, error) {
	cfg, err := a.GetEtcdConfig()
	if err != nil {
		return "", fmt.Errorf("get etcd config failed: %w", err)
	}
	return credential_resolver.Default().ResolvePasswordGeneric(ctx, cfg)
}

func (h *etcdHandler) ValidateCreateArgs(args map[string]any) error {
	eps := ArgStringSlice(args, "endpoints")
	if len(eps) == 0 {
		return fmt.Errorf("missing required parameter: endpoints")
	}
	return nil
}

func (h *etcdHandler) DefaultPolicy() any { return asset_entity.DefaultEtcdPolicy() }
func (h *etcdHandler) PolicyKind() string { return policy.PolicyKindEtcd }

func (h *etcdHandler) ApplyCreateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	cfg := &asset_entity.EtcdConfig{
		Endpoints:             ArgStringSlice(args, "endpoints"),
		Username:              ArgString(args, "username"),
		CredentialID:          ArgInt64(args, "credential_id"),
		TLS:                   ArgBool(args, "tls"),
		TLSInsecure:           ArgBool(args, "tls_insecure"),
		TLSServerName:         ArgString(args, "tls_server_name"),
		DialTimeoutSeconds:    ArgInt(args, "dial_timeout_seconds"),
		CommandTimeoutSeconds: ArgInt(args, "command_timeout_seconds"),
	}
	if err := applyTLSCertArgs(args, etcdTLSCertStore(cfg)); err != nil {
		return err
	}
	a.SSHTunnelID = ArgInt64(args, "ssh_asset_id")
	if password := ArgString(args, "password"); password != "" {
		encrypted, err := credential_svc.Default().Encrypt(password)
		if err != nil {
			return fmt.Errorf("encrypt etcd password: %w", err)
		}
		cfg.Password = encrypted
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain, &cfg.SSHAssetID); err != nil {
		return err
	}
	return a.SetEtcdConfig(cfg)
}

func (h *etcdHandler) ApplyUpdateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	cfg, err := a.GetEtcdConfig()
	if err != nil || cfg == nil {
		return err
	}
	if v := ArgStringSlice(args, "endpoints"); len(v) > 0 {
		cfg.Endpoints = v
	}
	if v := ArgString(args, "username"); v != "" {
		cfg.Username = v
	}
	if _, ok := args["tls"]; ok {
		cfg.TLS = ArgBool(args, "tls")
	}
	if _, ok := args["tls_insecure"]; ok {
		cfg.TLSInsecure = ArgBool(args, "tls_insecure")
	}
	if v := ArgString(args, "tls_server_name"); v != "" {
		cfg.TLSServerName = v
	}
	if err := applyTLSCertArgs(args, etcdTLSCertStore(cfg)); err != nil {
		return err
	}
	if v := ArgInt(args, "dial_timeout_seconds"); v > 0 {
		cfg.DialTimeoutSeconds = v
	}
	if v := ArgInt(args, "command_timeout_seconds"); v > 0 {
		cfg.CommandTimeoutSeconds = v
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
			return fmt.Errorf("encrypt etcd password: %w", err)
		}
		cfg.Password = encrypted
		cfg.CredentialID = 0
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain, &cfg.SSHAssetID); err != nil {
		return err
	}
	if err := a.SetEtcdConfig(cfg); err != nil {
		return err
	}
	return nil
}

func etcdTLSCertStore(cfg *asset_entity.EtcdConfig) tlsCertStore {
	return tlsCertStore{
		caFile: &cfg.TLSCAFile, certFile: &cfg.TLSCertFile, keyFile: &cfg.TLSKeyFile,
		caPEM: &cfg.TLSCAPEM, certPEM: &cfg.TLSCertPEM, keyPEM: &cfg.TLSKeyPEM,
	}
}

func (h *etcdHandler) VisitBackupCredentialRefs(a *asset_entity.Asset, fn BackupCredentialRefVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetEtcdConfig()
	if err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient backup traversal
	}
	changed := false
	visitCredentialRef(&cfg.CredentialID, false, fn, &changed)
	if !changed {
		return nil
	}
	return a.SetEtcdConfig(cfg)
}

func (h *etcdHandler) VisitBackupSecrets(_ context.Context, a *asset_entity.Asset, _ BackupCodecOptions, fn BackupSecretVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetEtcdConfig()
	if err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient backup traversal
	}
	changed := false
	if err := visitSecretField(BackupSecret{Field: "password"}, &cfg.Password, fn, &changed); err != nil {
		return err
	}
	if err := visitSecretField(BackupSecret{Field: "tls_key_pem"}, &cfg.TLSKeyPEM, fn, &changed); err != nil {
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
	return a.SetEtcdConfig(cfg)
}
