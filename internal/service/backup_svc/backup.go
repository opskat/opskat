package backup_svc

import (
	"encoding/json"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/credential_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
	"github.com/opskat/opskat/internal/model/entity/forward_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/model/entity/policy_group_entity"
	"github.com/opskat/opskat/internal/model/entity/ssh_agent_source_entity"
)

// CredentialCrypto 凭证加解密接口
type CredentialCrypto interface {
	Encrypt(plaintext string) (string, error)
	Decrypt(ciphertext string) (string, error)
}

// BackupCredential 凭据备份条目（含明文敏感字段）
type BackupCredential struct {
	credential_entity.Credential
	PlainPassword   string `json:"plain_password,omitempty"`
	PlainPrivateKey string `json:"plain_private_key,omitempty"`
	PlainPassphrase string `json:"plain_passphrase,omitempty"`
}

// BackupForward 端口转发备份条目（config + rules 打包）
type BackupForward struct {
	forward_entity.ForwardConfig
	Rules []*forward_entity.ForwardRule `json:"rules"`
}

// 备份数据格式版本（BackupData.Version）。
const (
	// backupFormatV1 是 BackupCodec 重构之前写出的格式：只解密了部分密钥字段，其余原样带着
	// 导出机器的本地密文。它带了哪些明文、导出了哪些凭据引用，冻结在 legacy_v1.go 里。
	backupFormatV1 = "1.0"
	// BackupFormatVersion 是 Export 写出的格式，不携带任何本机密文，可以在另一台机器（不同
	// master key）上恢复：密钥字段含凭据时解密为明文、不含凭据时清空；导出端无法识别的值
	// （驱动 / 扩展资产类型 / 自定义类型不可用）用本机密钥试解密，能解开的就是本机加密的
	// 密钥、按密钥处理，解不开的是普通配置、原样携带。导出为明文的密钥字段全部记在
	// SecretLayouts 里。
	BackupFormatVersion = "2.0"
)

// BackupData 备份数据结构
type BackupData struct {
	Version             string                `json:"version"`
	ExportedAt          string                `json:"exported_at"`
	IncludesCredentials bool                  `json:"includes_credentials,omitempty"`
	Groups              []*group_entity.Group `json:"groups,omitempty"`
	Assets              []*asset_entity.Asset `json:"assets,omitempty"`
	Credentials         []*BackupCredential   `json:"credentials,omitempty"`
	// AgentSources 是 SSH Agent 来源定义（端点类型 + 端点值 + 显示元数据），
	// 不含任何身份、公钥、签名或运行时 payload。
	AgentSources []*ssh_agent_source_entity.SSHAgentSource `json:"agent_sources,omitempty"`
	PolicyGroups []*policy_group_entity.PolicyGroup        `json:"policy_groups,omitempty"`
	Forwards     []*BackupForward                          `json:"forwards,omitempty"`
	Shortcuts    json.RawMessage                           `json:"shortcuts,omitempty"`
	CustomThemes json.RawMessage                           `json:"custom_themes,omitempty"`
	// CustomTypes 是通用资产用到的自定义类型定义（docs/specs/2026-09-28-generic-asset.md
	// 「导入、导出与备份」）。以标识（slug）而非自增 ID 跨库引用，见
	// asset_entity.GenericConfig.CustomType；导入时不需要像其他实体那样重映射 ID。
	CustomTypes []*custom_type_entity.CustomType `json:"custom_types,omitempty"`
	// SecretLayouts 按备份中的资产 ID 列出该资产以明文导出的全部密钥字段（格式 2.0 起，字段名
	// 即 assettype.BackupSecret.Field）。导入端无法识别某个值所在区域时（驱动 / 扩展资产类型 /
	// 自定义类型在导入机器上不可用），列在这里的值加密后落库，没列的原样落库。
	SecretLayouts map[int64][]string `json:"secret_layouts,omitempty"`
}

// BackupSummary 备份概览信息（用于导入前预览）
type BackupSummary struct {
	Version             string `json:"version"`
	ExportedAt          string `json:"exported_at"`
	Encrypted           bool   `json:"encrypted"`
	IncludesCredentials bool   `json:"includes_credentials"`
	AssetCount          int    `json:"asset_count"`
	GroupCount          int    `json:"group_count"`
	CredentialCount     int    `json:"credential_count"`
	AgentSourceCount    int    `json:"agent_source_count"`
	PolicyGroupCount    int    `json:"policy_group_count"`
	ForwardCount        int    `json:"forward_count"`
	HasShortcuts        bool   `json:"has_shortcuts"`
	HasCustomThemes     bool   `json:"has_custom_themes"`
	CustomTypeCount     int    `json:"custom_type_count"`
}

// Summary 返回备份概览
func (d *BackupData) Summary() *BackupSummary {
	return &BackupSummary{
		Version:             d.Version,
		ExportedAt:          d.ExportedAt,
		IncludesCredentials: d.IncludesCredentials,
		AssetCount:          len(d.Assets),
		GroupCount:          len(d.Groups),
		CredentialCount:     len(d.Credentials),
		AgentSourceCount:    len(d.AgentSources),
		PolicyGroupCount:    len(d.PolicyGroups),
		ForwardCount:        len(d.Forwards),
		HasShortcuts:        len(d.Shortcuts) > 0,
		HasCustomThemes:     len(d.CustomThemes) > 0,
		CustomTypeCount:     len(d.CustomTypes),
	}
}

// ExportOptions 导出选项
type ExportOptions struct {
	AssetIDs            []int64 `json:"asset_ids"`             // 空=全部
	IncludeCredentials  bool    `json:"include_credentials"`   // 包含凭据（强制加密）
	IncludeForwards     bool    `json:"include_forwards"`      // 包含端口转发
	IncludePolicyGroups bool    `json:"include_policy_groups"` // 包含策略组
	IncludeShortcuts    bool    `json:"include_shortcuts"`     // 包含快捷键
	IncludeThemes       bool    `json:"include_themes"`        // 包含终端主题
	Shortcuts           string  `json:"shortcuts,omitempty"`   // JSON 字符串
	CustomThemes        string  `json:"custom_themes,omitempty"`
}

// ImportOptions 导入选项
type ImportOptions struct {
	ImportAssets       bool   `json:"import_assets"`
	ImportCredentials  bool   `json:"import_credentials"`
	ImportForwards     bool   `json:"import_forwards"`
	ImportPolicyGroups bool   `json:"import_policy_groups"`
	ImportShortcuts    bool   `json:"import_shortcuts"`
	ImportThemes       bool   `json:"import_themes"`
	Mode               string `json:"mode"` // "replace" | "merge"
}

// ImportResult 导入结果
type ImportResult struct {
	AssetsImported       int    `json:"assets_imported"`
	GroupsImported       int    `json:"groups_imported"`
	CredentialsImported  int    `json:"credentials_imported"`
	AgentSourcesImported int    `json:"agent_sources_imported"`
	PolicyGroupsImported int    `json:"policy_groups_imported"`
	ForwardsImported     int    `json:"forwards_imported"`
	Shortcuts            string `json:"shortcuts,omitempty"` // JSON 字符串，前端处理
	CustomThemes         string `json:"custom_themes,omitempty"`
	CustomTypesImported  int    `json:"custom_types_imported"`
}
