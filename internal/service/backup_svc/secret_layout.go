package backup_svc

import (
	"errors"
	"fmt"
	"slices"

	"github.com/opskat/opskat/internal/assettype"
)

// exportSecretVisitor 在导出时把资产密钥字段转成备份里的形态，保证备份不带任何本机密文：
// 含凭据时解密为明文并记进 layouts，不含凭据时清空。
//
// 导出端无法识别的值（BackupSecret.Unclassified）用本机密钥试解密：AES-GCM 带认证，只有本机
// 加密的密文才能解开——解开的是密钥，按上面的规则处理；解不开的是普通配置，原样携带。
type exportSecretVisitor struct {
	crypto         CredentialCrypto
	includeSecrets bool
	layouts        map[int64][]string
	cryptoChecked  bool
}

func newExportSecretVisitor(crypto CredentialCrypto, includeSecrets bool) *exportSecretVisitor {
	return &exportSecretVisitor{crypto: crypto, includeSecrets: includeSecrets, layouts: map[int64][]string{}}
}

func (e *exportSecretVisitor) visitor(assetID int64) assettype.BackupSecretVisitor {
	return func(s assettype.BackupSecret, value string) (string, error) {
		var plain string
		if s.Unclassified {
			p, isSecret, err := e.trialDecrypt(value)
			if err != nil || !isSecret {
				return value, err
			}
			plain = p
		} else if e.includeSecrets {
			p, err := e.crypto.Decrypt(value)
			if err != nil {
				return "", err
			}
			plain = p
		}
		if !e.includeSecrets {
			return "", nil
		}
		e.layouts[assetID] = append(e.layouts[assetID], s.Field)
		return plain, nil
	}
}

// trialDecrypt 报告 value 是否是本机加密的密文。先确认本机密钥可用（加解密一次），否则
// 密钥不可用导致的解密失败会被误判成“不是密文”，把本机密文原样带进备份。
func (e *exportSecretVisitor) trialDecrypt(value string) (string, bool, error) {
	if e.crypto == nil {
		return "", false, errors.New("无法判断该值是否是密钥: 缺少加密服务")
	}
	if !e.cryptoChecked {
		probe, err := e.crypto.Encrypt("opskat-backup-probe")
		if err == nil {
			_, err = e.crypto.Decrypt(probe)
		}
		if err != nil {
			return "", false, fmt.Errorf("本机密钥不可用，无法判断该值是否是密钥: %w", err)
		}
		e.cryptoChecked = true
	}
	// 本机密钥可用时解不开，说明不是本机密文：按普通配置处理。
	if plain, err := e.crypto.Decrypt(value); err == nil {
		return plain, true, nil
	}
	return "", false, nil
}

// result 返回逐资产的明文密钥字段；没有任何记录时返回 nil（不写进备份）。
func (e *exportSecretVisitor) result() map[int64][]string {
	if len(e.layouts) == 0 {
		return nil
	}
	return e.layouts
}

// secretImportPolicy 判断备份里一个被访问到的密钥值是否是导入端需要加密（或剥离）的明文；
// 其余的值（格式 1.0 原样携带的本地密文、无法识别区域里的普通配置）一律原样保留，既不把
// 明文落库，也不对密文二次加密。
type secretImportPolicy struct {
	legacy  bool
	layouts map[int64][]string
}

func newSecretImportPolicy(data *BackupData) (secretImportPolicy, error) {
	switch data.Version {
	case backupFormatV1:
		return secretImportPolicy{legacy: true}, nil
	case BackupFormatVersion:
		return secretImportPolicy{layouts: data.SecretLayouts}, nil
	default:
		return secretImportPolicy{}, fmt.Errorf("不支持的备份格式版本: %q", data.Version)
	}
}

// isPlaintext: 格式 1.0 按 legacy_v1.go 冻结的规则判断；格式 2.0 不带本机密文，导入端能识别
// 的密钥字段一定是明文，无法识别的值只有列在 SecretLayouts 里才是明文密钥。
func (p secretImportPolicy) isPlaintext(assetType string, assetID int64, s assettype.BackupSecret) bool {
	if p.legacy {
		return legacyV1Plaintext(assetType, s)
	}
	return !s.Unclassified || slices.Contains(p.layouts[assetID], s.Field)
}

// keepsCredentialRef 报告导入时映射不到新凭据的引用是否原样保留：格式 1.0 没有导出的凭据
// 引用一直指向本机凭据表，保留它与旧版行为一致；格式 2.0 导出了全部引用的凭据。
func (p secretImportPolicy) keepsCredentialRef(assetType string) bool {
	return p.legacy && !legacyV1ExportedCredentialRefs[assetType]
}

// visitor 包装 fn：只把属于明文的值交给 fn，其余原样返回。
func (p secretImportPolicy) visitor(assetType string, assetID int64, fn assettype.BackupSecretVisitor) assettype.BackupSecretVisitor {
	return func(s assettype.BackupSecret, value string) (string, error) {
		if !p.isPlaintext(assetType, assetID, s) {
			return value, nil
		}
		return fn(s, value)
	}
}
