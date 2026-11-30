package assettype

import (
	"context"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/policy"
)

type serialHandler struct{}

func init() {
	Register(&serialHandler{})
}

func (h *serialHandler) Type() string     { return asset_entity.AssetTypeSerial }
func (h *serialHandler) DefaultPort() int { return 0 }

func (h *serialHandler) SafeView(a *asset_entity.Asset) map[string]any {
	cfg, err := a.GetSerialConfig()
	if err != nil || cfg == nil {
		return nil
	}
	return map[string]any{
		"port_path":    cfg.PortPath,
		"baud_rate":    cfg.BaudRate,
		"data_bits":    cfg.DataBits,
		"stop_bits":    cfg.StopBits,
		"parity":       cfg.Parity,
		"flow_control": cfg.FlowControl,
	}
}

// ResolvePassword 串口无密码，返回空。
func (h *serialHandler) ResolvePassword(_ context.Context, _ *asset_entity.Asset) (string, error) {
	return "", nil
}

func (h *serialHandler) DefaultPolicy() any { return asset_entity.DefaultCommandPolicy() }
func (h *serialHandler) PolicyKind() string { return policy.PolicyKindCommand }

func (h *serialHandler) ValidateCreateArgs(args map[string]any) error {
	if ArgString(args, "port_path") == "" {
		return fmt.Errorf("missing required parameter: port_path for serial type")
	}
	if ArgInt(args, "baud_rate") == 0 {
		return fmt.Errorf("missing required parameter: baud_rate for serial type")
	}
	return nil
}

func (h *serialHandler) ApplyCreateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	cfg := &asset_entity.SerialConfig{
		PortPath:    ArgString(args, "port_path"),
		BaudRate:    ArgInt(args, "baud_rate"),
		DataBits:    ArgInt(args, "data_bits"),
		StopBits:    ArgString(args, "stop_bits"),
		Parity:      ArgString(args, "parity"),
		FlowControl: ArgString(args, "flow_control"),
	}
	if cfg.DataBits == 0 {
		cfg.DataBits = 8
	}
	if cfg.StopBits == "" {
		cfg.StopBits = "1"
	}
	if cfg.Parity == "" {
		cfg.Parity = "none"
	}
	return a.SetSerialConfig(cfg)
}

func (h *serialHandler) ApplyUpdateArgs(_ context.Context, a *asset_entity.Asset, args map[string]any) error {
	cfg, err := a.GetSerialConfig()
	if err != nil {
		return err
	}
	// 现有 Config 为空（首次补齐配置）时给一个空壳，让下面的字段写入照常生效。
	if cfg == nil {
		cfg = &asset_entity.SerialConfig{}
	}
	if v := ArgString(args, "port_path"); v != "" {
		cfg.PortPath = v
	}
	if v := ArgInt(args, "baud_rate"); v != 0 {
		cfg.BaudRate = v
	}
	if v := ArgInt(args, "data_bits"); v != 0 {
		cfg.DataBits = v
	}
	if v := ArgString(args, "stop_bits"); v != "" {
		cfg.StopBits = v
	}
	if v := ArgString(args, "parity"); v != "" {
		cfg.Parity = v
	}
	if v := ArgString(args, "flow_control"); v != "" {
		cfg.FlowControl = v
	}
	return a.SetSerialConfig(cfg)
}

// VisitBackupCredentialRefs: serial assets hold no managed credentials.
func (h *serialHandler) VisitBackupCredentialRefs(_ *asset_entity.Asset, _ BackupCredentialRefVisitor) error {
	return nil
}

// VisitBackupSecrets: serial assets hold no secret fields.
func (h *serialHandler) VisitBackupSecrets(_ context.Context, _ *asset_entity.Asset, _ BackupCodecOptions, _ BackupSecretVisitor) error {
	return nil
}
