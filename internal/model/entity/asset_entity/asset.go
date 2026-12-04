package asset_entity

import (
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"

	"github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/pkg/jsonfield"
	"github.com/opskat/opskat/pkg/dbdriver"
)

// 资产类型常量
const (
	AssetTypeSSH      = "ssh"
	AssetTypeDatabase = "database"
	AssetTypeRedis    = "redis"
	AssetTypeMongoDB  = "mongodb"
	AssetTypeKafka    = "kafka"
	AssetTypeK8s      = "k8s"
	AssetTypeSerial   = "serial"
	AssetTypeEtcd     = "etcd"
	AssetTypeLocal    = "local"
	AssetTypeVNC      = "vnc"
	AssetTypeRDP      = "rdp"
	AssetTypeOSS      = "oss"
	// AssetTypeGeneric 通用资产：必须基于一个自定义类型（custom_type_entity），
	// 配置在类型上，资产只存字段值（见 GenericConfig）。
	AssetTypeGeneric = "generic"
)

// DatabaseDriver 数据库驱动类型：就是驱动契约里的驱动 id。
type DatabaseDriver = dbdriver.DriverID

const (
	DriverMySQL      DatabaseDriver = "mysql"
	DriverPostgreSQL DatabaseDriver = "postgresql"
	DriverMSSQL      DatabaseDriver = "mssql"
	DriverSQLite     DatabaseDriver = "sqlite"
)

type SQLiteSource string

const (
	SQLiteSourceLocal        SQLiteSource = "local"
	SQLiteSourceRemoteSSHVFS SQLiteSource = "remote_ssh_vfs"
)

// 认证方式常量
const (
	AuthTypePassword = "password"
	AuthTypeKey      = "key"
	AuthTypeAgent    = "agent"
)

// 状态常量
const (
	StatusActive  = 1
	StatusDeleted = 2
)

// CommandPolicy 命令权限策略（类型别名，定义在 policy 包）
type CommandPolicy = policy.CommandPolicy

// DefaultCommandPolicy 返回默认命令权限策略
var DefaultCommandPolicy = policy.DefaultCommandPolicy

// Asset 通用资产实体（充血模型）
type Asset struct {
	ID            int64  `gorm:"column:id;primaryKey;autoIncrement"`
	Name          string `gorm:"column:name;type:varchar(255);not null"`
	Type          string `gorm:"column:type;type:varchar(50);not null;index"`
	GroupID       int64  `gorm:"column:group_id;index"`
	Icon          string `gorm:"column:icon;type:varchar(100)"`
	Tags          string `gorm:"column:tags;type:text"`
	Description   string `gorm:"column:description;type:text"`
	Config        string `gorm:"column:config;type:text"`
	CmdPolicy     string `gorm:"column:command_policy;type:text"`
	SortOrder     int    `gorm:"column:sort_order;default:0"`
	SSHTunnelID   int64  `gorm:"column:ssh_tunnel_id;default:0" json:"sshTunnelId"`
	ExtensionName string `gorm:"column:extension_name;type:varchar(64);index" json:"extensionName,omitempty"`
	// PermissionMode 见 policy.PermissionMode*；空表示沿用分组设置。
	PermissionMode string `gorm:"column:permission_mode;type:varchar(20);default:''" json:"permissionMode,omitempty"`
	Status         int    `gorm:"column:status;default:1"`
	Createtime     int64  `gorm:"column:createtime"`
	Updatetime     int64  `gorm:"column:updatetime"`
}

// TableName GORM表名
func (Asset) TableName() string {
	return "assets"
}

// SSHConfig SSH类型的特定配置
type SSHConfig struct {
	Host                 string            `json:"host"`
	Port                 int               `json:"port"`
	Username             string            `json:"username"`
	AuthType             string            `json:"auth_type"`
	Password             string            `json:"password,omitempty"`               // 加密后的密码（内联，向后兼容）
	CredentialID         int64             `json:"credential_id,omitempty"`          // 统一凭证 ID（密码或密钥）
	PrivateKeys          []string          `json:"private_keys,omitempty"`           // 本地密钥文件路径（向后兼容）
	PrivateKeyPassphrase string            `json:"private_key_passphrase,omitempty"` // 本地密钥密码（加密存储）
	JumpHostID           int64             `json:"jump_host_id,omitempty"`           // Deprecated: use Asset.SSHTunnelID
	Proxy                *ProxyConfig      `json:"proxy,omitempty"`
	ProxyChain           *ProxyChainConfig `json:"proxy_chain,omitempty"`
	// KeepAliveIntervalSeconds 覆盖该资产的 SSH 空闲保活心跳间隔（秒）。
	// 0/缺省 = 跟随全局默认（System 设置里的保活间隔）。
	KeepAliveIntervalSeconds int `json:"keepalive_interval_seconds,omitempty"`
	// RestoreCwdOnReconnect 开启后，该资产 SSH 终端断线手动重连时自动 cd 回上次目录，
	// 并在连接时自动启用目录同步以持续追踪 cwd（仅 bash/zsh/ksh/mksh）。
	RestoreCwdOnReconnect bool `json:"restore_cwd_on_reconnect,omitempty"`
	// StartupCommand 在 SSH 交互式 shell 建立后自动执行。支持以换行分隔的多条命令。
	StartupCommand string `json:"startup_command,omitempty"`
	// AgentSourceID 是 Agent 模式（AuthType=agent）选用的 SSH Agent 来源 ID，
	// 必须是正数且对应现存来源（引用完整性由服务/写入边界兜底）。
	AgentSourceID int64 `json:"agent_source_id,omitempty"`
	// AgentKeyFingerprint 是 Agent 模式选用的规范 SHA256 公钥指纹
	// （大写 SHA256: 前缀、32 字节、base64 无填充、重编码一致）。
	AgentKeyFingerprint string `json:"agent_key_fingerprint,omitempty"`
	// AgentForwarding 开启后，远端终端会话可通过 AgentForwardSourceID 使用本地 SSH Agent。
	AgentForwarding bool `json:"agent_forwarding,omitempty"`
	// AgentForwardSourceID 是 SSH Agent 转发使用的来源 ID；仅 AgentForwarding=true 时有效。
	AgentForwardSourceID int64 `json:"agent_forward_source_id,omitempty"`
	// Shell 指定远端 SSH 默认 shell 类型：空或 "posix" 表示 POSIX/Bash，"powershell" 表示 PowerShell。
	// 用于命令策略子命令拆分与模型审核反混淆路径选择。
	Shell string `json:"shell,omitempty"`
}

// SSH 远端 shell 类型常量。空值等同于 SSHShellPOSIX。
const (
	SSHShellPOSIX      = "posix"
	SSHShellPowerShell = "powershell"
)

// IsPowerShell 报告该 SSH 配置是否声明远端为 PowerShell。
func (c *SSHConfig) IsPowerShell() bool {
	return c != nil && c.Shell == SSHShellPowerShell
}

// IsPowerShellSSH 报告该资产是否为声明了 PowerShell 的 SSH 资产。
func (a *Asset) IsPowerShellSSH() bool {
	if a == nil || !a.IsSSH() {
		return false
	}
	cfg, err := a.GetSSHConfig()
	return err == nil && cfg.IsPowerShell()
}

// RDP 未指定分辨率时的默认宽高
const (
	RDPDefaultWidth  = 1280
	RDPDefaultHeight = 720
)

// 新建资产的类型默认图标（与前端 AssetForm 的类型默认图标一致）
const (
	SSHDefaultIcon = "server"
	RDPDefaultIcon = "monitor-up"
)

// RDPConfig RDP 类型的特定配置。
type RDPConfig struct {
	Host         string            `json:"host"`
	Port         int               `json:"port"`
	Username     string            `json:"username"`
	Password     string            `json:"password,omitempty"`      // credential_svc 加密（内联，向后兼容）
	CredentialID int64             `json:"credential_id,omitempty"` // 统一凭证 ID（密码）
	Domain       string            `json:"domain,omitempty"`
	Width        int               `json:"width,omitempty"`
	Height       int               `json:"height,omitempty"`
	Clipboard    bool              `json:"clipboard"`
	SSHAssetID   int64             `json:"ssh_asset_id,omitempty"` // 仅未保存配置的连接测试使用；已保存资产走 Asset.SSHTunnelID
	Proxy        *ProxyConfig      `json:"proxy,omitempty"`        // Deprecated: use ProxyChain
	ProxyChain   *ProxyChainConfig `json:"proxy_chain,omitempty"`
}

// ProxyConfig 代理配置
type ProxyConfig struct {
	Type     string `json:"type"` // "socks5"
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
}

const (
	ProxyChainLayerSSH        = "ssh"
	ProxyChainLayerSOCKS5     = "socks5"
	ProxyChainLayerHTTPTunnel = "http_tunnel"
)

type ProxyChainConfig struct {
	Layers []ProxyChainLayer `json:"layers,omitempty"`
}

type ProxyChainLayer struct {
	ID             string `json:"id,omitempty"`
	Name           string `json:"name,omitempty"`
	Enabled        *bool  `json:"enabled,omitempty"`
	Type           string `json:"type"`
	Order          int    `json:"order,omitempty"`
	SSHAssetID     int64  `json:"ssh_asset_id,omitempty"`
	Host           string `json:"host,omitempty"`
	Port           int    `json:"port,omitempty"`
	Username       string `json:"username,omitempty"`
	Password       string `json:"password,omitempty"`
	URL            string `json:"url,omitempty"`
	Token          string `json:"token,omitempty"`
	TimeoutSeconds int    `json:"timeout_seconds,omitempty"`
}

// DatabaseConfig 数据库类型的特定配置
type DatabaseConfig struct {
	Driver       DatabaseDriver `json:"driver"`
	Host         string         `json:"host"`
	Port         int            `json:"port"`
	Username     string         `json:"username"`
	Password     string         `json:"password,omitempty"`      // credential_svc 加密（内联，向后兼容）
	CredentialID int64          `json:"credential_id,omitempty"` // 统一凭证 ID（密码）
	Database     string         `json:"database,omitempty"`      // 默认数据库
	SSLMode      string         `json:"ssl_mode,omitempty"`      // postgresql: disable/require/verify-full
	TLS          bool           `json:"tls,omitempty"`           // mysql: 启用 TLS 加密连接；声明了证书字段组的驱动：启用证书 TLS
	// 证书字段组（dbdriver.FieldTLSCert），与 RedisConfig 同名同义；只有声明了它的驱动使用。
	TLSInsecure   bool   `json:"tls_insecure,omitempty"`    // 跳过 TLS 证书校验
	TLSServerName string `json:"tls_server_name,omitempty"` // TLS SNI / ServerName
	TLSCAFile     string `json:"tls_ca_file,omitempty"`     // CA 证书路径
	TLSCertFile   string `json:"tls_cert_file,omitempty"`   // 客户端证书路径
	TLSKeyFile    string `json:"tls_key_file,omitempty"`    // 客户端私钥路径
	TLSCAPEM      string `json:"tls_ca_pem,omitempty"`      // CA 证书内容（PEM），与路径二选一
	TLSCertPEM    string `json:"tls_cert_pem,omitempty"`    // 客户端证书内容（PEM），与路径二选一
	TLSKeyPEM     string `json:"tls_key_pem,omitempty"`     // 客户端私钥内容（PEM），credential_svc 加密，与路径二选一
	// Kerberos 字段组（dbdriver.FieldKerberos）：只有声明了它的驱动使用，空认证方式即口令。
	AuthMethod    string `json:"auth_method,omitempty"`     // 认证方式：空 = 口令，"kerberos"
	KrbPrincipal  string `json:"krb_principal,omitempty"`   // 主体 user@REALM
	KrbPassword   string `json:"krb_password,omitempty"`    // 主体口令，credential_svc 加密
	KrbKeytabFile string `json:"krb_keytab_file,omitempty"` // keytab 文件路径（只存路径），填了就用 keytab
	KrbKDC        string `json:"krb_kdc,omitempty"`         // KDC 地址，逗号分隔的 host[:port]，默认端口 88
	KrbSPN        string `json:"krb_spn,omitempty"`         // 固定的服务主体 service/host[@REALM]，空表示按驱动要的取
	Params        string `json:"params,omitempty"`          // 额外连接参数
	ReadOnly      bool   `json:"read_only,omitempty"`       // 连接级只读
	// QueryTimeoutSeconds 查询超时（秒），0 使用默认值 30s；元数据浏览与 SQL 查询共用。
	QueryTimeoutSeconds int               `json:"query_timeout_seconds,omitempty"`
	SSHAssetID          int64             `json:"ssh_asset_id,omitempty"`  // Deprecated: use Asset.SSHTunnelID
	SQLiteSource        SQLiteSource      `json:"sqlite_source,omitempty"` // SQLite 文件来源: local(默认) / remote_ssh_vfs
	Path                string            `json:"path,omitempty"`          // SQLite 文件路径;local 为本地绝对路径,remote_ssh_vfs 为远端绝对路径
	Proxy               *ProxyConfig      `json:"proxy,omitempty"`         // SOCKS5 代理（与 SSH 隧道互斥，隧道优先）
	ProxyChain          *ProxyChainConfig `json:"proxy_chain,omitempty"`
	// DriverOptions 是驱动专属字段的取值（Descriptor.DriverFields）；口令类的值 credential_svc 加密。
	// 驱动不可用时也原样保留。
	DriverOptions map[string]any `json:"driver_options,omitempty"`
}

// RedisConfig Redis类型的特定配置
type RedisConfig struct {
	// omitempty: 集群/哨兵模式不用 host/port(KeepModeFieldsOnly 清成零值),存储的 config
	// 不应带上这两个空键;单机模式下 host/port 恒非零,依旧照常写出。
	Host                  string            `json:"host,omitempty"`
	Port                  int               `json:"port,omitempty"`
	Username              string            `json:"username,omitempty"`
	Password              string            `json:"password,omitempty"`
	CredentialID          int64             `json:"credential_id,omitempty"`           // 统一凭证 ID（密码）
	Database              int               `json:"database,omitempty"`                // DB index
	TLS                   bool              `json:"tls,omitempty"`                     // 启用 TLS 加密连接
	TLSInsecure           bool              `json:"tls_insecure,omitempty"`            // 跳过 TLS 证书校验
	TLSServerName         string            `json:"tls_server_name,omitempty"`         // TLS SNI / ServerName
	TLSCAFile             string            `json:"tls_ca_file,omitempty"`             // CA 证书路径
	TLSCertFile           string            `json:"tls_cert_file,omitempty"`           // 客户端证书路径
	TLSKeyFile            string            `json:"tls_key_file,omitempty"`            // 客户端私钥路径
	TLSCAPEM              string            `json:"tls_ca_pem,omitempty"`              // CA 证书内容（PEM），与路径二选一
	TLSCertPEM            string            `json:"tls_cert_pem,omitempty"`            // 客户端证书内容（PEM），与路径二选一
	TLSKeyPEM             string            `json:"tls_key_pem,omitempty"`             // 客户端私钥内容（PEM），加密存储，与路径二选一
	CommandTimeoutSeconds int               `json:"command_timeout_seconds,omitempty"` // Redis 命令超时，0 使用默认值
	ScanPageSize          int               `json:"scan_page_size,omitempty"`          // Key 扫描分页大小，0 使用默认值
	KeySeparator          string            `json:"key_separator,omitempty"`           // 树形视图 key 分隔符，默认 ":"
	SSHAssetID            int64             `json:"ssh_asset_id,omitempty"`            // Deprecated: use Asset.SSHTunnelID
	Proxy                 *ProxyConfig      `json:"proxy,omitempty"`                   // SOCKS5 代理（与 SSH 隧道互斥，隧道优先）
	ProxyChain            *ProxyChainConfig `json:"proxy_chain,omitempty"`

	// 部署模式相关字段;Mode 为空按单机处理(旧资产无此字段)。
	Mode             string            `json:"mode,omitempty"`              // standalone / cluster / sentinel
	Nodes            []string          `json:"nodes,omitempty"`             // 集群种子节点或哨兵节点 host:port
	MasterName       string            `json:"master_name,omitempty"`       // 哨兵监控的主节点名称
	SentinelUsername string            `json:"sentinel_username,omitempty"` // 哨兵认证用户名
	SentinelPassword string            `json:"sentinel_password,omitempty"` // 哨兵认证密码(AES-256-GCM 密文)
	NodeAddressMap   map[string]string `json:"node_address_map,omitempty"`  // 宣告地址 → 实际地址
}

// EtcdConfig etcd类型的特定配置
type EtcdConfig struct {
	Endpoints    []string          `json:"endpoints"`          // 至少 1 个 host:port
	Username     string            `json:"username,omitempty"` // 留空 = 不启用 RBAC
	Password     string            `json:"password,omitempty"` // AES-256-GCM 密文
	CredentialID int64             `json:"credential_id,omitempty"`
	SSHAssetID   int64             `json:"ssh_asset_id,omitempty"` // Deprecated: use Asset.SSHTunnelID; kept for form test/backward compat
	Proxy        *ProxyConfig      `json:"proxy,omitempty"`        // SOCKS5 代理（与 SSH 隧道互斥，隧道优先）
	ProxyChain   *ProxyChainConfig `json:"proxy_chain,omitempty"`

	TLS           bool   `json:"tls,omitempty"`
	TLSInsecure   bool   `json:"tls_insecure,omitempty"`
	TLSServerName string `json:"tls_server_name,omitempty"`
	TLSCAFile     string `json:"tls_ca_file,omitempty"`
	TLSCertFile   string `json:"tls_cert_file,omitempty"`
	TLSKeyFile    string `json:"tls_key_file,omitempty"`
	TLSCAPEM      string `json:"tls_ca_pem,omitempty"`   // CA 证书内容（PEM），与路径二选一
	TLSCertPEM    string `json:"tls_cert_pem,omitempty"` // 客户端证书内容（PEM），与路径二选一
	TLSKeyPEM     string `json:"tls_key_pem,omitempty"`  // 客户端私钥内容（PEM），加密存储，与路径二选一

	DialTimeoutSeconds    int `json:"dial_timeout_seconds,omitempty"`
	CommandTimeoutSeconds int `json:"command_timeout_seconds,omitempty"`
}

// MongoDBConfig MongoDB类型的特定配置
type MongoDBConfig struct {
	ConnectionURI string            `json:"connection_uri,omitempty"` // 完整连接 URI（优先于手动配置）
	Host          string            `json:"host,omitempty"`
	Port          int               `json:"port,omitempty"`
	ReplicaSet    string            `json:"replica_set,omitempty"`
	Username      string            `json:"username,omitempty"`
	Password      string            `json:"password,omitempty"`
	CredentialID  int64             `json:"credential_id,omitempty"` // 统一凭证 ID（密码）
	Database      string            `json:"database,omitempty"`      // 默认数据库
	AuthSource    string            `json:"auth_source,omitempty"`   // 认证源数据库
	TLS           bool              `json:"tls,omitempty"`
	LegacyCompat  bool              `json:"legacy_compat,omitempty"` // 旧版兼容模式：使用 v1 驱动连接 MongoDB 3.6–4.0
	SSHAssetID    int64             `json:"ssh_asset_id,omitempty"`  // Deprecated: use Asset.SSHTunnelID
	Proxy         *ProxyConfig      `json:"proxy,omitempty"`         // SOCKS5 代理（与 SSH 隧道互斥，隧道优先）
	ProxyChain    *ProxyChainConfig `json:"proxy_chain,omitempty"`
}

// Kafka SASL 机制常量
const (
	KafkaSASLNone        = "none"
	KafkaSASLPlain       = "plain"
	KafkaSASLSCRAMSHA256 = "scram-sha-256"
	KafkaSASLSCRAMSHA512 = "scram-sha-512"
)

// KafkaConfig Kafka 类型的特定配置
type KafkaConfig struct {
	Brokers               []string                  `json:"brokers"`
	ClientID              string                    `json:"client_id,omitempty"`
	SASLMechanism         string                    `json:"sasl_mechanism,omitempty"`
	Username              string                    `json:"username,omitempty"`
	Password              string                    `json:"password,omitempty"`
	CredentialID          int64                     `json:"credential_id,omitempty"`
	TLS                   bool                      `json:"tls,omitempty"`
	TLSInsecure           bool                      `json:"tls_insecure,omitempty"`
	TLSServerName         string                    `json:"tls_server_name,omitempty"`
	TLSCAFile             string                    `json:"tls_ca_file,omitempty"`
	TLSCertFile           string                    `json:"tls_cert_file,omitempty"`
	TLSKeyFile            string                    `json:"tls_key_file,omitempty"`
	TLSCAPEM              string                    `json:"tls_ca_pem,omitempty"`   // CA 证书内容（PEM），与路径二选一
	TLSCertPEM            string                    `json:"tls_cert_pem,omitempty"` // 客户端证书内容（PEM），与路径二选一
	TLSKeyPEM             string                    `json:"tls_key_pem,omitempty"`  // 客户端私钥内容（PEM），加密存储，与路径二选一
	RequestTimeoutSeconds int                       `json:"request_timeout_seconds,omitempty"`
	MessagePreviewBytes   int                       `json:"message_preview_bytes,omitempty"`
	MessageFetchLimit     int                       `json:"message_fetch_limit,omitempty"`
	SSHAssetID            int64                     `json:"ssh_asset_id,omitempty"` // Deprecated: use Asset.SSHTunnelID
	Proxy                 *ProxyConfig              `json:"proxy,omitempty"`        // SOCKS5 代理（与 SSH 隧道互斥，隧道优先）
	ProxyChain            *ProxyChainConfig         `json:"proxy_chain,omitempty"`
	SchemaRegistry        KafkaSchemaRegistryConfig `json:"schema_registry,omitempty"`
	Connect               KafkaConnectConfig        `json:"connect,omitempty"`
}

// KafkaSchemaRegistryConfig Schema Registry companion 配置
type KafkaSchemaRegistryConfig struct {
	Enabled       bool   `json:"enabled,omitempty"`
	URL           string `json:"url,omitempty"`
	AuthType      string `json:"auth_type,omitempty"`
	Username      string `json:"username,omitempty"`
	Password      string `json:"password,omitempty"`
	CredentialID  int64  `json:"credential_id,omitempty"`
	TLSInsecure   bool   `json:"tls_insecure,omitempty"`
	TLSServerName string `json:"tls_server_name,omitempty"`
	TLSCAFile     string `json:"tls_ca_file,omitempty"`
	TLSCertFile   string `json:"tls_cert_file,omitempty"`
	TLSKeyFile    string `json:"tls_key_file,omitempty"`
}

// KafkaConnectConfig Kafka Connect companion 配置
type KafkaConnectConfig struct {
	Enabled  bool                        `json:"enabled,omitempty"`
	Clusters []KafkaConnectClusterConfig `json:"clusters,omitempty"`
}

// KafkaConnectClusterConfig 单个 Kafka Connect 集群配置
type KafkaConnectClusterConfig struct {
	Name          string `json:"name,omitempty"`
	URL           string `json:"url,omitempty"`
	AuthType      string `json:"auth_type,omitempty"`
	Username      string `json:"username,omitempty"`
	Password      string `json:"password,omitempty"`
	CredentialID  int64  `json:"credential_id,omitempty"`
	TLSInsecure   bool   `json:"tls_insecure,omitempty"`
	TLSServerName string `json:"tls_server_name,omitempty"`
	TLSCAFile     string `json:"tls_ca_file,omitempty"`
	TLSCertFile   string `json:"tls_cert_file,omitempty"`
	TLSKeyFile    string `json:"tls_key_file,omitempty"`
}

// K8sConfig K8S集群类型的特定配置
type K8sConfig struct {
	Kubeconfig string            `json:"kubeconfig,omitempty"` // kubeconfig YAML 内容
	Namespace  string            `json:"namespace,omitempty"`  // 默认命名空间
	Context    string            `json:"context,omitempty"`    // kubeconfig context 名称
	Proxy      *ProxyConfig      `json:"proxy,omitempty"`      // SOCKS5 代理（与 SSH 隧道互斥，隧道优先）
	ProxyChain *ProxyChainConfig `json:"proxy_chain,omitempty"`
}

// K8sConfig PasswordSource implementation.
// Kubeconfig 在落库时由 assettype/k8s.go 加密；返回密文走通用解密路径
// （credential_resolver.ResolvePasswordGeneric）。
func (c *K8sConfig) GetCredentialID() int64 { return 0 }
func (c *K8sConfig) GetPassword() string    { return c.Kubeconfig }

// SerialConfig 串口（COM/TTY）类型的特定配置
type SerialConfig struct {
	PortPath    string `json:"port_path"`              // 串口路径，如 COM3, /dev/ttyUSB0
	BaudRate    int    `json:"baud_rate"`              // 波特率，如 9600, 115200
	DataBits    int    `json:"data_bits"`              // 数据位: 5, 6, 7, 8
	StopBits    string `json:"stop_bits"`              // 停止位: "1", "1.5", "2"
	Parity      string `json:"parity"`                 // 校验位: "none", "odd", "even", "mark", "space"
	FlowControl string `json:"flow_control,omitempty"` // 流控制: "none", "hardware"（"software" / XON-XOFF 暂未支持）
}

// LocalConfig 本地终端(local)类型的特定配置。无 host/port/凭证。
type LocalConfig struct {
	Shell string   `json:"shell,omitempty"` // 为空时运行时按 OS 兜底
	Args  []string `json:"args,omitempty"`  // shell 参数
	Cwd   string   `json:"cwd,omitempty"`   // 工作目录
}

// VNCEncryptionPolicy is the stable serialized VNC session-encryption policy.
type VNCEncryptionPolicy string

const (
	VNCEncryptionServer        VNCEncryptionPolicy = "server"
	VNCEncryptionAlwaysMaximum VNCEncryptionPolicy = "always_maximum"
	VNCEncryptionAlwaysOn      VNCEncryptionPolicy = "always_on"
	VNCEncryptionPreferOn      VNCEncryptionPolicy = "prefer_on"
	VNCEncryptionPreferOff     VNCEncryptionPolicy = "prefer_off"
)

// NormalizeVNCEncryptionPolicy keeps legacy missing values server-compatible and
// rejects unknown non-empty serialized tokens.
func NormalizeVNCEncryptionPolicy(value VNCEncryptionPolicy) (VNCEncryptionPolicy, error) {
	if value == "" {
		return VNCEncryptionServer, nil
	}
	switch value {
	case VNCEncryptionServer,
		VNCEncryptionAlwaysMaximum,
		VNCEncryptionAlwaysOn,
		VNCEncryptionPreferOn,
		VNCEncryptionPreferOff:
		return value, nil
	default:
		return "", fmt.Errorf("未知VNC加密策略 %q", value)
	}
}

// VNCConfig VNC 远程桌面类型的特定配置。
type VNCConfig struct {
	Host           string              `json:"host"`
	Port           int                 `json:"port"`
	Username       string              `json:"username,omitempty"`
	Password       string              `json:"password,omitempty"`
	CredentialID   int64               `json:"credential_id,omitempty"`
	FileSSHAssetID int64               `json:"file_ssh_asset_id,omitempty"`
	Encryption     VNCEncryptionPolicy `json:"encryption,omitempty"`
	ProxyChain     *ProxyChainConfig   `json:"proxy_chain,omitempty"`
}

// DatabaseConfig PasswordSource implementation
func (c *DatabaseConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *DatabaseConfig) GetPassword() string    { return c.Password }

// RedisConfig PasswordSource implementation
func (c *RedisConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *RedisConfig) GetPassword() string    { return c.Password }

// EtcdConfig PasswordSource implementation
func (c *EtcdConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *EtcdConfig) GetPassword() string    { return c.Password }

// MongoDBConfig PasswordSource implementation
func (c *MongoDBConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *MongoDBConfig) GetPassword() string    { return c.Password }

// KafkaConfig PasswordSource implementation
func (c *KafkaConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *KafkaConfig) GetPassword() string    { return c.Password }

// KafkaSchemaRegistryConfig PasswordSource implementation
func (c *KafkaSchemaRegistryConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *KafkaSchemaRegistryConfig) GetPassword() string    { return c.Password }

// KafkaConnectClusterConfig PasswordSource implementation
func (c *KafkaConnectClusterConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *KafkaConnectClusterConfig) GetPassword() string    { return c.Password }

// QueryPolicy SQL 权限策略（类型别名，定义在 policy 包）
type QueryPolicy = policy.QueryPolicy

// DefaultQueryPolicy 返回默认 SQL 权限策略
var DefaultQueryPolicy = policy.DefaultQueryPolicy

// RedisPolicy Redis 权限策略（类型别名，定义在 policy 包）
type RedisPolicy = policy.RedisPolicy

// DefaultRedisPolicy 返回默认 Redis 权限策略
var DefaultRedisPolicy = policy.DefaultRedisPolicy

// MongoPolicy MongoDB 权限策略（类型别名，定义在 policy 包）
type MongoPolicy = policy.MongoPolicy

// DefaultMongoPolicy 返回默认 MongoDB 权限策略
var DefaultMongoPolicy = policy.DefaultMongoPolicy

// KafkaPolicy Kafka 权限策略（类型别名，定义在 policy 包）
type KafkaPolicy = policy.KafkaPolicy

// DefaultKafkaPolicy 返回默认 Kafka 权限策略
var DefaultKafkaPolicy = policy.DefaultKafkaPolicy

// K8sPolicy K8S 权限策略（类型别名，定义在 policy 包）
type K8sPolicy = policy.K8sPolicy

// DefaultK8sPolicy 返回默认 K8S 权限策略
var DefaultK8sPolicy = policy.DefaultK8sPolicy

// EtcdPolicy etcd 权限策略（类型别名，定义在 policy 包）
type EtcdPolicy = policy.EtcdPolicy

// DefaultEtcdPolicy 返回默认 etcd 权限策略
var DefaultEtcdPolicy = policy.DefaultEtcdPolicy

// OSSPolicy OSS 权限策略（类型别名，定义在 policy 包）
type OSSPolicy = policy.OSSPolicy

// ExtensionPolicy 扩展资产类型的权限策略
type ExtensionPolicy = policy.ExtensionPolicy

// DefaultOSSPolicy 返回默认 OSS 权限策略
var DefaultOSSPolicy = policy.DefaultOSSPolicy

// SerialConfig PasswordSource implementation（串口无密码，返回空）
func (c *SerialConfig) GetCredentialID() int64 { return 0 }
func (c *SerialConfig) GetPassword() string    { return "" }

// LocalConfig PasswordSource implementation（本地终端无密码，返回空）
func (c *LocalConfig) GetCredentialID() int64 { return 0 }
func (c *LocalConfig) GetPassword() string    { return "" }

// VNCConfig PasswordSource implementation
func (c *VNCConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *VNCConfig) GetPassword() string    { return c.Password }

// RDPConfig PasswordSource implementation
func (c *RDPConfig) GetCredentialID() int64 { return c.CredentialID }
func (c *RDPConfig) GetPassword() string    { return c.Password }

// --- 充血模型方法 ---

// IsSSH 判断是否SSH类型
func (a *Asset) IsSSH() bool {
	return a.Type == AssetTypeSSH
}

// IsDatabase 判断是否数据库类型
func (a *Asset) IsDatabase() bool {
	return a.Type == AssetTypeDatabase
}

// IsRedis 判断是否Redis类型
func (a *Asset) IsRedis() bool {
	return a.Type == AssetTypeRedis
}

// IsMongoDB 判断是否MongoDB类型
func (a *Asset) IsMongoDB() bool {
	return a.Type == AssetTypeMongoDB
}

// IsKafka 判断是否 Kafka 类型
func (a *Asset) IsKafka() bool {
	return a.Type == AssetTypeKafka
}

// IsK8s 判断是否K8S集群类型
func (a *Asset) IsK8s() bool {
	return a.Type == AssetTypeK8s
}

// IsSerial 判断是否串口类型
func (a *Asset) IsSerial() bool {
	return a.Type == AssetTypeSerial
}

// IsEtcd 判断是否etcd类型
func (a *Asset) IsEtcd() bool {
	return a.Type == AssetTypeEtcd
}

// IsLocal 判断是否本地终端类型
func (a *Asset) IsLocal() bool {
	return a.Type == AssetTypeLocal
}

// IsVNC 判断是否 VNC 类型
func (a *Asset) IsVNC() bool {
	return a.Type == AssetTypeVNC
}

// IsRDP 判断是否 RDP 类型
func (a *Asset) IsRDP() bool {
	return a.Type == AssetTypeRDP
}

// GetSSHConfig 解析SSH配置
func (a *Asset) GetSSHConfig() (*SSHConfig, error) {
	if !a.IsSSH() {
		return nil, errors.New("资产不是SSH类型")
	}
	return jsonfield.Unmarshal[SSHConfig](a.Config, "SSH配置")
}

// SetSSHConfig 序列化SSH配置到Config字段
func (a *Asset) SetSSHConfig(cfg *SSHConfig) error {
	s, err := jsonfield.Marshal(cfg, "SSH配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetDatabaseConfig 解析数据库配置
func (a *Asset) GetDatabaseConfig() (*DatabaseConfig, error) {
	if !a.IsDatabase() {
		return nil, errors.New("资产不是数据库类型")
	}
	return jsonfield.Unmarshal[DatabaseConfig](a.Config, "数据库配置")
}

// SetDatabaseConfig 序列化数据库配置到Config字段
func (a *Asset) SetDatabaseConfig(cfg *DatabaseConfig) error {
	s, err := jsonfield.Marshal(cfg, "数据库配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetRedisConfig 解析Redis配置
func (a *Asset) GetRedisConfig() (*RedisConfig, error) {
	if !a.IsRedis() {
		return nil, errors.New("资产不是Redis类型")
	}
	return jsonfield.Unmarshal[RedisConfig](a.Config, "Redis配置")
}

// SetRedisConfig 序列化Redis配置到Config字段
func (a *Asset) SetRedisConfig(cfg *RedisConfig) error {
	s, err := jsonfield.Marshal(cfg, "Redis配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetEtcdConfig 解析etcd配置
func (a *Asset) GetEtcdConfig() (*EtcdConfig, error) {
	if !a.IsEtcd() {
		return nil, errors.New("资产不是etcd类型")
	}
	return jsonfield.Unmarshal[EtcdConfig](a.Config, "etcd配置")
}

// SetEtcdConfig 序列化etcd配置到Config字段
func (a *Asset) SetEtcdConfig(cfg *EtcdConfig) error {
	s, err := jsonfield.Marshal(cfg, "etcd配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetMongoDBConfig 解析MongoDB配置
func (a *Asset) GetMongoDBConfig() (*MongoDBConfig, error) {
	if !a.IsMongoDB() {
		return nil, errors.New("资产不是MongoDB类型")
	}
	return jsonfield.Unmarshal[MongoDBConfig](a.Config, "MongoDB配置")
}

// SetMongoDBConfig 序列化MongoDB配置到Config字段
func (a *Asset) SetMongoDBConfig(cfg *MongoDBConfig) error {
	s, err := jsonfield.Marshal(cfg, "MongoDB配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetKafkaConfig 解析 Kafka 配置
func (a *Asset) GetKafkaConfig() (*KafkaConfig, error) {
	if !a.IsKafka() {
		return nil, errors.New("资产不是Kafka类型")
	}
	return jsonfield.Unmarshal[KafkaConfig](a.Config, "Kafka配置")
}

// SetKafkaConfig 序列化 Kafka 配置到 Config 字段
func (a *Asset) SetKafkaConfig(cfg *KafkaConfig) error {
	s, err := jsonfield.Marshal(cfg, "Kafka配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetK8sConfig 解析K8S配置
func (a *Asset) GetK8sConfig() (*K8sConfig, error) {
	if !a.IsK8s() {
		return nil, errors.New("资产不是K8S集群类型")
	}
	return jsonfield.Unmarshal[K8sConfig](a.Config, "K8S配置")
}

// SetK8sConfig 序列化K8S配置到Config字段
func (a *Asset) SetK8sConfig(cfg *K8sConfig) error {
	s, err := jsonfield.Marshal(cfg, "K8S配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetSerialConfig 解析串口配置
func (a *Asset) GetSerialConfig() (*SerialConfig, error) {
	if !a.IsSerial() {
		return nil, errors.New("资产不是串口类型")
	}
	return jsonfield.Unmarshal[SerialConfig](a.Config, "串口配置")
}

// SetSerialConfig 序列化串口配置到Config字段
func (a *Asset) SetSerialConfig(cfg *SerialConfig) error {
	s, err := jsonfield.Marshal(cfg, "串口配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetLocalConfig 解析本地终端配置
func (a *Asset) GetLocalConfig() (*LocalConfig, error) {
	if !a.IsLocal() {
		return nil, errors.New("资产不是本地终端类型")
	}
	return jsonfield.Unmarshal[LocalConfig](a.Config, "本地终端配置")
}

// SetLocalConfig 序列化本地终端配置到 Config 字段
func (a *Asset) SetLocalConfig(cfg *LocalConfig) error {
	s, err := jsonfield.Marshal(cfg, "本地终端配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetVNCConfig 解析 VNC 配置
func (a *Asset) GetVNCConfig() (*VNCConfig, error) {
	if !a.IsVNC() {
		return nil, errors.New("资产不是VNC类型")
	}
	cfg, err := jsonfield.Unmarshal[VNCConfig](a.Config, "VNC配置")
	if err != nil {
		return nil, err
	}
	if cfg.Port == 0 {
		cfg.Port = 5900
	}
	cfg.Encryption, err = NormalizeVNCEncryptionPolicy(cfg.Encryption)
	if err != nil {
		return nil, err
	}
	return cfg, nil
}

// SetVNCConfig 序列化 VNC 配置到 Config 字段
func (a *Asset) SetVNCConfig(cfg *VNCConfig) error {
	s, err := jsonfield.Marshal(cfg, "VNC配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetRDPConfig 解析 RDP 配置
func (a *Asset) GetRDPConfig() (*RDPConfig, error) {
	if !a.IsRDP() {
		return nil, errors.New("资产不是RDP类型")
	}
	return jsonfield.Unmarshal[RDPConfig](a.Config, "RDP配置")
}

// SetRDPConfig 序列化 RDP 配置到 Config 字段
func (a *Asset) SetRDPConfig(cfg *RDPConfig) error {
	s, err := jsonfield.Marshal(cfg, "RDP配置")
	if err != nil {
		return err
	}
	a.Config = s
	return nil
}

// GetQueryPolicy 解析SQL权限策略（database类型）
func (a *Asset) GetQueryPolicy() (*QueryPolicy, error) {
	return jsonfield.UnmarshalOrDefault[QueryPolicy](a.CmdPolicy, "SQL权限策略")
}

// SetQueryPolicy 序列化SQL权限策略
func (a *Asset) SetQueryPolicy(p *QueryPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *QueryPolicy) bool {
		return v.IsEmpty()
	}, "SQL权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// GetRedisPolicy 解析Redis权限策略
func (a *Asset) GetRedisPolicy() (*RedisPolicy, error) {
	return jsonfield.UnmarshalOrDefault[RedisPolicy](a.CmdPolicy, "Redis权限策略")
}

// SetRedisPolicy 序列化Redis权限策略
func (a *Asset) SetRedisPolicy(p *RedisPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *RedisPolicy) bool {
		return v.IsEmpty()
	}, "Redis权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// GetMongoPolicy 解析MongoDB权限策略
func (a *Asset) GetMongoPolicy() (*MongoPolicy, error) {
	return jsonfield.UnmarshalOrDefault[MongoPolicy](a.CmdPolicy, "MongoDB权限策略")
}

// SetMongoPolicy 序列化MongoDB权限策略
func (a *Asset) SetMongoPolicy(p *MongoPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *MongoPolicy) bool {
		return v.IsEmpty()
	}, "MongoDB权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// GetKafkaPolicy 解析 Kafka 权限策略
func (a *Asset) GetKafkaPolicy() (*KafkaPolicy, error) {
	return jsonfield.UnmarshalOrDefault[KafkaPolicy](a.CmdPolicy, "Kafka权限策略")
}

// SetKafkaPolicy 序列化 Kafka 权限策略
func (a *Asset) SetKafkaPolicy(p *KafkaPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *KafkaPolicy) bool {
		return v.IsEmpty()
	}, "Kafka权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// GetK8sPolicy 解析K8S权限策略
func (a *Asset) GetK8sPolicy() (*K8sPolicy, error) {
	return jsonfield.UnmarshalOrDefault[K8sPolicy](a.CmdPolicy, "K8S权限策略")
}

// SetK8sPolicy 序列化K8S权限策略
func (a *Asset) SetK8sPolicy(p *K8sPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *K8sPolicy) bool {
		return v.IsEmpty()
	}, "K8S权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// GetEtcdPolicy 解析etcd权限策略
func (a *Asset) GetEtcdPolicy() (*EtcdPolicy, error) {
	return jsonfield.UnmarshalOrDefault[EtcdPolicy](a.CmdPolicy, "etcd权限策略")
}

// SetEtcdPolicy 序列化etcd权限策略
func (a *Asset) SetEtcdPolicy(p *EtcdPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *EtcdPolicy) bool {
		return v.IsEmpty()
	}, "etcd权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// GetOSSPolicy 解析OSS权限策略
func (a *Asset) GetOSSPolicy() (*OSSPolicy, error) {
	return jsonfield.UnmarshalOrDefault[OSSPolicy](a.CmdPolicy, "OSS权限策略")
}

// SetOSSPolicy 序列化OSS权限策略
func (a *Asset) SetOSSPolicy(p *OSSPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *OSSPolicy) bool {
		return v.IsEmpty()
	}, "OSS权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// GetExtensionPolicy 解析扩展资产的权限策略。资产只有一种类型，它那一列就是这个类型
// 的策略，所以 policyType 不参与取值。
func (a *Asset) GetExtensionPolicy(string) (*ExtensionPolicy, error) {
	return jsonfield.UnmarshalOrDefault[ExtensionPolicy](a.CmdPolicy, "扩展权限策略")
}

// SetExtensionPolicy 序列化扩展资产的权限策略
func (a *Asset) SetExtensionPolicy(_ string, p *ExtensionPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *ExtensionPolicy) bool {
		return v.IsEmpty()
	}, "扩展权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}

// Validate 校验资产必填字段和类型配置的完整性
func (a *Asset) Validate() error {
	if a.Name == "" {
		return errors.New("资产名称不能为空")
	}
	if a.Type == "" {
		return errors.New("资产类型不能为空")
	}
	if err := policy.ValidatePermissionMode(a.PermissionMode); err != nil {
		return err
	}

	// 校验类型是否合法
	switch a.Type {
	case AssetTypeSSH:
		return a.validateSSH()
	case AssetTypeDatabase:
		return a.validateDatabase()
	case AssetTypeRedis:
		return a.validateRedis()
	case AssetTypeMongoDB:
		return a.validateMongoDB()
	case AssetTypeKafka:
		return a.validateKafka()
	case AssetTypeK8s:
		return a.validateK8s()
	case AssetTypeSerial:
		return a.validateSerial()
	case AssetTypeLocal:
		return a.validateLocal()
	case AssetTypeEtcd:
		return a.validateEtcd()
	case AssetTypeVNC:
		return a.validateVNC()
	case AssetTypeRDP:
		return a.validateRDP()
	case AssetTypeGeneric:
		return a.validateGeneric()
	default:
		// 扩展资产类型的配置由扩展运行期注册的校验器把关（RegisterConfigValidator），asset_svc 写入前调用
		return nil
	}
}

// validateSSH 校验SSH类型特定配置
func (a *Asset) validateSSH() error {
	cfg, err := a.GetSSHConfig()
	if err != nil {
		return fmt.Errorf("SSH配置无效: %w", err)
	}
	if cfg.Host == "" {
		return errors.New("SSH主机地址不能为空")
	}
	if cfg.Port <= 0 {
		return errors.New("SSH端口无效")
	}
	if cfg.Username == "" {
		return errors.New("SSH用户名不能为空")
	}
	if cfg.AuthType == "" {
		return errors.New("SSH认证方式不能为空")
	}
	if err := validateSSHAgentContract(cfg); err != nil {
		return err
	}
	if cfg.AgentForwarding {
		if cfg.AgentForwardSourceID <= 0 {
			return errors.New("SSH Agent 转发必须指定有效的来源 ID")
		}
	} else if cfg.AgentForwardSourceID != 0 {
		return errors.New("关闭 SSH Agent 转发时不得携带 Agent 转发来源字段")
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, a.SSHTunnelID, cfg.Proxy))
}

// validateDatabase 校验数据库类型特定配置
func (a *Asset) validateDatabase() error {
	cfg, err := a.GetDatabaseConfig()
	if err != nil {
		return fmt.Errorf("数据库配置无效: %w", err)
	}
	if cfg.Driver == "" {
		return errors.New("数据库驱动不能为空")
	}
	if databaseDriverConfigValidator == nil {
		// 没有链接驱动注册表（internal/dbdriver）的二进制里没有任何驱动可用。
		return fmt.Errorf("数据库驱动 %s 不可用：未链接驱动注册表", cfg.Driver)
	}
	if err := databaseDriverConfigValidator(cfg.DriverConfig(), a.databaseRoute(cfg)); err != nil {
		return err
	}
	if err := cfg.ValidateKerberos(); err != nil {
		return err
	}
	// 0 表示使用默认值（30s）；显式配置时限定 5~600s。
	if cfg.QueryTimeoutSeconds != 0 && (cfg.QueryTimeoutSeconds < 5 || cfg.QueryTimeoutSeconds > 600) {
		return errors.New("数据库查询超时时间无效")
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, firstNonZero(a.SSHTunnelID, cfg.SSHAssetID), cfg.Proxy))
}

// validateRedis 校验Redis类型特定配置
func (a *Asset) validateRedis() error {
	cfg, err := a.GetRedisConfig()
	if err != nil {
		return fmt.Errorf("redis配置无效: %w", err)
	}
	if err := cfg.ValidateMode(); err != nil {
		return err
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, firstNonZero(a.SSHTunnelID, cfg.SSHAssetID), cfg.Proxy))
}

// validateMongoDB 校验MongoDB类型特定配置
func (a *Asset) validateMongoDB() error {
	cfg, err := a.GetMongoDBConfig()
	if err != nil {
		return fmt.Errorf("MongoDB配置无效: %w", err)
	}
	// URI 模式：直接通过
	if cfg.ConnectionURI != "" {
		return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, firstNonZero(a.SSHTunnelID, cfg.SSHAssetID), cfg.Proxy))
	}
	// 手动配置模式：host 和 port 必填
	if cfg.Host == "" {
		return errors.New("MongoDB主机地址不能为空")
	}
	if cfg.Port <= 0 {
		return errors.New("MongoDB端口无效")
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, firstNonZero(a.SSHTunnelID, cfg.SSHAssetID), cfg.Proxy))
}

// validateKafka 校验 Kafka 类型特定配置
func (a *Asset) validateKafka() error {
	cfg, err := a.GetKafkaConfig()
	if err != nil {
		return fmt.Errorf("kafka配置无效: %w", err)
	}
	if len(cfg.Brokers) == 0 {
		return errors.New("kafka broker不能为空")
	}
	for _, broker := range cfg.Brokers {
		if err := validateKafkaBroker(broker); err != nil {
			return err
		}
	}
	switch normalizeKafkaSASLMechanism(cfg.SASLMechanism) {
	case KafkaSASLNone:
	case KafkaSASLPlain, KafkaSASLSCRAMSHA256, KafkaSASLSCRAMSHA512:
		if strings.TrimSpace(cfg.Username) == "" {
			return errors.New("kafka SASL用户名不能为空")
		}
		if cfg.CredentialID == 0 && strings.TrimSpace(cfg.Password) == "" {
			return errors.New("kafka SASL密码不能为空")
		}
	default:
		return fmt.Errorf("不支持的Kafka SASL机制: %s", cfg.SASLMechanism)
	}
	if (cfg.TLSCertFile == "" && cfg.TLSCertPEM == "") != (cfg.TLSKeyFile == "" && cfg.TLSKeyPEM == "") {
		return errors.New("kafka TLS客户端证书和私钥必须同时配置")
	}
	if cfg.RequestTimeoutSeconds < 0 || cfg.RequestTimeoutSeconds > 300 {
		return errors.New("kafka 请求超时时间无效")
	}
	if cfg.MessagePreviewBytes < 0 || cfg.MessagePreviewBytes > 1024*1024 {
		return errors.New("kafka 消息预览大小无效")
	}
	if cfg.MessageFetchLimit < 0 || cfg.MessageFetchLimit > 1000 {
		return errors.New("kafka 消息读取数量无效")
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, firstNonZero(a.SSHTunnelID, cfg.SSHAssetID), cfg.Proxy))
}

// validateK8s 校验K8S集群类型特定配置
func (a *Asset) validateK8s() error {
	cfg, err := a.GetK8sConfig()
	if err != nil {
		return fmt.Errorf("K8S配置无效: %w", err)
	}
	if cfg.Kubeconfig == "" {
		return errors.New("K8S集群kubeconfig不能为空")
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, a.SSHTunnelID, cfg.Proxy))
}

// validateSerial 校验串口类型特定配置
func (a *Asset) validateSerial() error {
	cfg, err := a.GetSerialConfig()
	if err != nil {
		return fmt.Errorf("串口配置无效: %w", err)
	}
	if cfg.PortPath == "" {
		return errors.New("串口路径不能为空")
	}
	if cfg.BaudRate <= 0 {
		return errors.New("串口波特率无效")
	}
	if cfg.DataBits < 5 || cfg.DataBits > 8 {
		return errors.New("串口数据位必须在5-8之间")
	}
	switch cfg.StopBits {
	case "1", "1.5", "2":
	default:
		return fmt.Errorf("不支持的串口停止位: %q", cfg.StopBits)
	}
	switch cfg.Parity {
	case "none", "odd", "even", "mark", "space":
	default:
		return fmt.Errorf("不支持的串口校验位: %q", cfg.Parity)
	}
	switch cfg.FlowControl {
	case "", "none", "hardware":
	default:
		return fmt.Errorf("不支持的串口流控模式: %q", cfg.FlowControl)
	}
	return nil
}

// validateLocal 校验本地终端配置(shell 可空,配置只需能解析)
func (a *Asset) validateLocal() error {
	if _, err := a.GetLocalConfig(); err != nil {
		return fmt.Errorf("本地终端配置无效: %w", err)
	}
	return nil
}

// validateVNC 校验 VNC 类型特定配置
func (a *Asset) validateVNC() error {
	cfg, err := a.GetVNCConfig()
	if err != nil {
		return fmt.Errorf("VNC配置无效: %w", err)
	}
	if strings.TrimSpace(cfg.Host) == "" {
		return errors.New("VNC主机地址不能为空")
	}
	if cfg.Port <= 0 || cfg.Port > 65535 {
		return errors.New("VNC端口无效")
	}
	return ValidateProxyChain(cfg.ProxyChain)
}

// validateEtcd 校验etcd类型特定配置
func (a *Asset) validateEtcd() error {
	cfg, err := a.GetEtcdConfig()
	if err != nil {
		return fmt.Errorf("etcd配置无效: %w", err)
	}
	if len(cfg.Endpoints) == 0 {
		return errors.New("etcd endpoints不能为空")
	}
	for _, ep := range cfg.Endpoints {
		host, portText, err := net.SplitHostPort(ep)
		if err != nil || strings.TrimSpace(host) == "" {
			return fmt.Errorf("etcd endpoint必须为host:port格式: %s", ep)
		}
		port, err := strconv.Atoi(portText)
		if err != nil || port <= 0 || port > 65535 {
			return fmt.Errorf("etcd endpoint端口无效: %s", ep)
		}
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, firstNonZero(a.SSHTunnelID, cfg.SSHAssetID), cfg.Proxy))
}

func firstNonZero(values ...int64) int64 {
	for _, value := range values {
		if value != 0 {
			return value
		}
	}
	return 0
}

// validateRDP 校验 RDP 类型特定配置
func (a *Asset) validateRDP() error {
	cfg, err := a.GetRDPConfig()
	if err != nil {
		return fmt.Errorf("RDP配置无效: %w", err)
	}
	if strings.TrimSpace(cfg.Host) == "" {
		return errors.New("RDP主机地址不能为空")
	}
	if cfg.Port <= 0 || cfg.Port > 65535 {
		return errors.New("RDP端口无效")
	}
	if strings.TrimSpace(cfg.Username) == "" {
		return errors.New("RDP用户名不能为空")
	}
	if cfg.Width < 0 || cfg.Height < 0 {
		return errors.New("RDP分辨率无效")
	}
	return ValidateProxyChain(EffectiveProxyChain(cfg.ProxyChain, a.SSHTunnelID, cfg.Proxy))
}

func validateKafkaBroker(broker string) error {
	broker = strings.TrimSpace(broker)
	if broker == "" {
		return errors.New("kafka broker不能为空")
	}
	host, portText, err := net.SplitHostPort(broker)
	if err != nil || strings.TrimSpace(host) == "" {
		return fmt.Errorf("kafka broker必须为host:port格式: %s", broker)
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port <= 0 || port > 65535 {
		return fmt.Errorf("kafka broker端口无效: %s", broker)
	}
	return nil
}

func normalizeKafkaSASLMechanism(v string) string {
	v = strings.ToLower(strings.TrimSpace(v))
	if v == "" {
		return KafkaSASLNone
	}
	return v
}

// CanConnect 判断资产是否处于可连接状态
func (a *Asset) CanConnect() bool {
	if a.Status != StatusActive {
		return false
	}
	switch a.Type {
	case AssetTypeSSH:
		cfg, err := a.GetSSHConfig()
		if err != nil {
			return false
		}
		return cfg.Host != "" && cfg.Port > 0
	case AssetTypeDatabase:
		cfg, err := a.GetDatabaseConfig()
		if err != nil {
			return false
		}
		return cfg.Host != "" && cfg.Port > 0
	case AssetTypeRedis:
		cfg, err := a.GetRedisConfig()
		if err != nil {
			return false
		}
		return cfg.ValidateMode() == nil
	case AssetTypeMongoDB:
		cfg, err := a.GetMongoDBConfig()
		if err != nil {
			return false
		}
		if cfg.ConnectionURI != "" {
			return true
		}
		return cfg.Host != "" && cfg.Port > 0
	case AssetTypeKafka:
		cfg, err := a.GetKafkaConfig()
		if err != nil {
			return false
		}
		return len(cfg.Brokers) > 0
	case AssetTypeK8s:
		cfg, err := a.GetK8sConfig()
		if err != nil {
			return false
		}
		return cfg.Kubeconfig != ""
	case AssetTypeSerial:
		cfg, err := a.GetSerialConfig()
		if err != nil {
			return false
		}
		return cfg.PortPath != ""
	case AssetTypeEtcd:
		cfg, err := a.GetEtcdConfig()
		if err != nil {
			return false
		}
		return len(cfg.Endpoints) > 0
	case AssetTypeLocal:
		return true
	case AssetTypeVNC:
		cfg, err := a.GetVNCConfig()
		if err != nil {
			return false
		}
		return cfg.Host != "" && cfg.Port > 0
	case AssetTypeRDP:
		cfg, err := a.GetRDPConfig()
		if err != nil {
			return false
		}
		return cfg.Host != "" && cfg.Port > 0 && cfg.Username != ""
	}
	return false
}

// SSHAddress 返回 host:port 格式地址
func (a *Asset) SSHAddress() (string, error) {
	cfg, err := a.GetSSHConfig()
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%s:%d", cfg.Host, cfg.Port), nil
}

// GetCommandPolicy 解析命令权限策略
func (a *Asset) GetCommandPolicy() (*CommandPolicy, error) {
	return jsonfield.UnmarshalOrDefault[CommandPolicy](a.CmdPolicy, "命令权限策略")
}

// SetCommandPolicy 序列化命令权限策略
func (a *Asset) SetCommandPolicy(p *CommandPolicy) error {
	s, err := jsonfield.MarshalOrClear(p, func(v *CommandPolicy) bool {
		return v.IsEmpty()
	}, "命令权限策略")
	if err != nil {
		return err
	}
	a.CmdPolicy = s
	return nil
}
