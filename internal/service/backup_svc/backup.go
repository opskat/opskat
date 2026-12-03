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
	// backupFormatV1 是 BackupCodec 重构之前写出的格式：含凭据时只解密了 SSH 密码与代理密码、
	// 数据库密码、Redis 密码与哨兵密码、通用资产密钥字段，其余密钥字段原样带着导出机器的本地
	// 密文；不含凭据时只清空了上述字段。各字段属于哪一类由 assettype.BackupSecret.V1Plaintext
	// 声明。
	backupFormatV1 = "1.0"
	// BackupFormatVersion 是 Export 写出的格式：能识别的密钥字段全部解密（不含凭据时全部清空），
	// 无法识别的（驱动 / 扩展资产类型未加载）原样携带，并在 SecretLayouts 里逐字段记录。
	BackupFormatVersion = "2.0"
)

// BackupSecretLayout 记录单个资产配置中密钥字段在备份里的形态（格式 2.0 起）。字段名即
// assettype.BackupSecret.Field。
type BackupSecretLayout struct {
	// Plaintext 是导出时解密为明文的密钥字段。导入端无法识别该字段所在区域时（驱动 / 扩展
	// 资产类型未加载），靠它判断哪些值必须加密后才能落库。
	Plaintext []string `json:"plaintext,omitempty"`
	// Opaque 是导出端无法识别、原样携带（可能是导出机器本地密文）的值；导入端不得对其再加密。
	Opaque []string `json:"opaque,omitempty"`
}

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
	// SecretLayouts 按备份中的资产 ID 记录密钥字段形态（格式 2.0 起），见 BackupSecretLayout。
	SecretLayouts map[int64]*BackupSecretLayout `json:"secret_layouts,omitempty"`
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
