package backup_svc

import (
	"slices"
	"strings"

	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
)

// 本文件冻结了备份格式 1.0（BackupCodec 重构之前的导出代码）的历史事实，导入 1.0 备份时用它
// 判断哪些值是明文、哪些凭据引用随备份导出了。
//
// 这里按资产类型匹配，是 AGENTS.md「不按类型字符串分支」规则的有意例外：它描述的是一份已经
// 冻结的历史格式，而不是某个类型的行为——1.0 只由当时的导出代码写出，以后新增的资产类型
// 永远不会出现在 1.0 备份的这些规则里，所以这张表只会删、不会加。新类型的备份行为一律走
// assettype.BackupCodec 与格式 2.0。

// legacyV1PlaintextFields 是格式 1.0 含凭据时解密成明文（不含凭据时清空）的密钥字段；其余
// 密钥字段都原样带着导出机器的本地密文，导入时必须原样保留。
var legacyV1PlaintextFields = map[string]func(field string) bool{
	asset_entity.AssetTypeSSH:      fieldIn("password", "proxy.password"),
	asset_entity.AssetTypeDatabase: fieldIn("password"),
	asset_entity.AssetTypeRedis:    fieldIn("password", "sentinel_password"),
	// 通用资产：自定义类型声明为密钥的字段值。
	asset_entity.AssetTypeGeneric: func(field string) bool { return strings.HasPrefix(field, "values.") },
}

// legacyV1ExportedCredentialRefs 是格式 1.0 导出了所引用凭据的资产类型；其余类型的凭据引用
// 一直指向本机凭据表。
var legacyV1ExportedCredentialRefs = map[string]bool{
	asset_entity.AssetTypeSSH:     true,
	asset_entity.AssetTypeGeneric: true,
}

func fieldIn(fields ...string) func(string) bool {
	return func(field string) bool { return slices.Contains(fields, field) }
}

// legacyV1Plaintext 报告格式 1.0 备份里 assetType 资产的密钥值 s 是否是明文。导入端无法识别的
// 值（Unclassified）1.0 从未解密过。
func legacyV1Plaintext(assetType string, s assettype.BackupSecret) bool {
	if s.Unclassified {
		return false
	}
	isPlain, ok := legacyV1PlaintextFields[assetType]
	return ok && isPlain(s.Field)
}
