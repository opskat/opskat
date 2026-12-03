package assettype

import (
	"context"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/service/credential_resolver"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

type vncHandler struct{}

func init() {
	Register(&vncHandler{})
}

func (h *vncHandler) Type() string     { return asset_entity.AssetTypeVNC }
func (h *vncHandler) DefaultPort() int { return 5900 }

func (h *vncHandler) SafeView(a *asset_entity.Asset) map[string]any {
	cfg, err := a.GetVNCConfig()
	if err != nil || cfg == nil {
		return nil
	}
	return map[string]any{
		"host":              cfg.Host,
		"port":              cfg.Port,
		"username":          cfg.Username,
		"file_ssh_asset_id": cfg.FileSSHAssetID,
		"encryption":        cfg.Encryption,
	}
}

func (h *vncHandler) AuthenticationAssociation(a *asset_entity.Asset) (AuthenticationAssociation, bool, error) {
	cfg, err := a.GetVNCConfig()
	if err != nil || cfg == nil {
		return AuthenticationAssociation{}, false, err
	}
	return passwordAuthenticationAssociation(cfg.CredentialID)
}

func (h *vncHandler) ResolvePassword(ctx context.Context, a *asset_entity.Asset) (string, error) {
	cfg, err := a.GetVNCConfig()
	if err != nil {
		return "", fmt.Errorf("get VNC config failed: %w", err)
	}
	return credential_resolver.Default().ResolvePasswordGeneric(ctx, cfg)
}

func (h *vncHandler) DefaultPolicy() any { return nil }
func (h *vncHandler) PolicyKind() string { return "" }

func (h *vncHandler) ValidateCreateArgs(args map[string]any) error {
	if ArgString(args, "host") == "" {
		return fmt.Errorf("missing required parameters: host")
	}
	return validateVNCEncryptionArg(args)
}

func (h *vncHandler) ValidateAutomationConfig(args map[string]any) error {
	return validateVNCEncryptionArg(args)
}

func validateVNCEncryptionArg(args map[string]any) error {
	value, ok := args["encryption"]
	if !ok {
		return nil
	}
	raw, ok := value.(string)
	if !ok {
		return fmt.Errorf("VNC encryption must be a string")
	}
	if _, err := asset_entity.NormalizeVNCEncryptionPolicy(asset_entity.VNCEncryptionPolicy(raw)); err != nil {
		return err
	}
	return nil
}

func (h *vncHandler) ApplyCreateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	if err := validateVNCEncryptionArg(args); err != nil {
		return err
	}
	cfg := &asset_entity.VNCConfig{
		Host:           ArgString(args, "host"),
		Port:           ArgInt(args, "port"),
		Username:       ArgString(args, "username"),
		CredentialID:   ArgInt64(args, "credential_id"),
		FileSSHAssetID: ArgInt64(args, "file_ssh_asset_id"),
		Encryption:     asset_entity.VNCEncryptionPolicy(ArgString(args, "encryption")),
	}
	if cfg.Port == 0 {
		cfg.Port = h.DefaultPort()
	}
	if password := ArgString(args, "password"); password != "" {
		encrypted, err := credential_svc.Default().Encrypt(password)
		if err != nil {
			return fmt.Errorf("encrypt VNC password: %w", err)
		}
		cfg.Password = encrypted
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain); err != nil {
		return err
	}
	return a.SetVNCConfig(cfg)
}

func (h *vncHandler) ApplyUpdateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	if err := validateVNCEncryptionArg(args); err != nil {
		return err
	}
	cfg, err := a.GetVNCConfig()
	if err != nil || cfg == nil {
		return err
	}
	if v := ArgString(args, "host"); v != "" {
		cfg.Host = v
	}
	if v := ArgInt(args, "port"); v > 0 {
		cfg.Port = v
	}
	if _, ok := args["username"]; ok {
		cfg.Username = ArgString(args, "username")
	}
	if _, ok := args["file_ssh_asset_id"]; ok {
		cfg.FileSSHAssetID = ArgInt64(args, "file_ssh_asset_id")
	}
	if _, ok := args["credential_id"]; ok {
		cfg.CredentialID = ArgInt64(args, "credential_id")
		cfg.Password = ""
	}
	if _, ok := args["encryption"]; ok {
		cfg.Encryption = asset_entity.VNCEncryptionPolicy(ArgString(args, "encryption"))
	}
	if password := ArgString(args, "password"); password != "" {
		encrypted, err := credential_svc.Default().Encrypt(password)
		if err != nil {
			return fmt.Errorf("encrypt VNC password: %w", err)
		}
		cfg.Password = encrypted
		cfg.CredentialID = 0
	}
	if err := applyProxyChainArg(a, args, &cfg.ProxyChain); err != nil {
		return err
	}
	return a.SetVNCConfig(cfg)
}

func (h *vncHandler) VisitBackupRefs(a *asset_entity.Asset, fn BackupRefVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetVNCConfig()
	if err != nil {
		return err
	}
	changed := false
	visitRef(BackupRefCredential, "credential_id", &cfg.CredentialID, fn, &changed)
	visitRef(BackupRefAsset, "file_ssh_asset_id", &cfg.FileSSHAssetID, fn, &changed)
	visitProxyChainRefs("proxy_chain", &cfg.ProxyChain, fn, &changed)
	if !changed {
		return nil
	}
	return a.SetVNCConfig(cfg)
}

func (h *vncHandler) VisitBackupSecrets(_ context.Context, a *asset_entity.Asset, _ BackupCodecOptions, fn BackupSecretVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	cfg, err := a.GetVNCConfig()
	if err != nil {
		return err
	}
	changed := false
	if err := visitSecretField(BackupSecret{Field: "password"}, &cfg.Password, fn, &changed); err != nil {
		return err
	}
	if err := visitProxyChainSecrets(cfg.ProxyChain, fn, &changed); err != nil {
		return err
	}
	if !changed {
		return nil
	}
	return a.SetVNCConfig(cfg)
}
