package backup_svc

import (
	"fmt"
	"slices"

	"github.com/opskat/opskat/internal/assettype"
)

// layoutRecorder 在导出时按资产收集 BackupSecretLayout。
type layoutRecorder map[int64]*BackupSecretLayout

func (r layoutRecorder) layout(assetID int64) *BackupSecretLayout {
	l, ok := r[assetID]
	if !ok {
		l = &BackupSecretLayout{}
		r[assetID] = l
	}
	return l
}

// layouts 返回非空的记录；没有任何记录时返回 nil（不写进备份）。
func (r layoutRecorder) layouts() map[int64]*BackupSecretLayout {
	if len(r) == 0 {
		return nil
	}
	return r
}

// secretImportPolicy 判断备份里一个被访问到的密钥值是否是导入端需要加密（或剥离）的明文；
// 其余的值（导出端原样携带的本地密文、未识别区域里的非密钥值）一律原样保留，既不把明文
// 落库，也不对密文二次加密。
type secretImportPolicy struct {
	legacy  bool
	layouts map[int64]*BackupSecretLayout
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

func (p secretImportPolicy) isPlaintext(assetID int64, s assettype.BackupSecret) bool {
	if p.legacy {
		return s.V1Plaintext && !s.Unclassified
	}
	l := p.layouts[assetID]
	if s.Unclassified {
		return l != nil && slices.Contains(l.Plaintext, s.Field)
	}
	return l == nil || !slices.Contains(l.Opaque, s.Field)
}

// keepsCredentialRef 报告导入时映射不到新凭据的引用是否原样保留：格式 1.0 只导出了 SSH 与
// 通用资产引用的凭据，其余引用一直指向本机凭据表，保留它与旧版行为一致。
func (p secretImportPolicy) keepsCredentialRef(ref assettype.BackupCredentialRef) bool {
	return p.legacy && !ref.V1Exported
}

// visitor 包装 fn：只把属于明文的值交给 fn，其余原样返回。
func (p secretImportPolicy) visitor(assetID int64, fn assettype.BackupSecretVisitor) assettype.BackupSecretVisitor {
	return func(s assettype.BackupSecret, value string) (string, error) {
		if !p.isPlaintext(assetID, s) {
			return value, nil
		}
		return fn(s, value)
	}
}
