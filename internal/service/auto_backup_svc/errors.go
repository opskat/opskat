package auto_backup_svc

import (
	"errors"
	"fmt"

	"github.com/opskat/opskat/internal/service/backup_svc"
)

// 给用户看的失败码。服务在后台运行、没有界面语言，状态又会持久化后再显示，
// 所以只记录与语言无关的失败码，由界面按当前语言翻译；Detail 是原始细节（路径、
// 服务器返回、系统错误），原样显示、不翻译。
const (
	ErrCodeFailed          = "failed"          // 其他失败：Detail 为原始错误
	ErrCodeFolderMissing   = "folder_missing"  // Detail：文件夹路径
	ErrCodeNotAFolder      = "not_a_folder"    // Detail：路径
	ErrCodeWriteFailed     = "write_failed"    // Detail：系统错误
	ErrCodeFolderRequired  = "folder_required" // 勾选了本地文件夹但没选路径
	ErrCodeGitHubSignedOut = "github_signed_out"
	ErrCodeExportFailed    = "export_failed"  // Detail：原始错误
	ErrCodeEncryptFailed   = "encrypt_failed" // Detail：原始错误
	ErrCodeDisabled        = "disabled"       // 自动备份未开启
	// 有凭据无法用本机密钥解密（多为别的机器导入或主密钥变了）。Detail：凭据名与 ID
	// #nosec G101 -- 失败码字符串，不是凭据。
	ErrCodeCredentialUndecryptable = "credential_undecryptable"
	// WebDAV 服务器不支持 MOVE，不能用于自动备份（手动备份 / 恢复不受影响）。Detail：服务器答复
	ErrCodeWebDAVMoveUnsupported = "webdav_move_unsupported"
)

// Error 是带失败码的错误。
type Error struct {
	Code   string
	Detail string
}

func (e *Error) Error() string {
	if e.Detail == "" {
		return "auto backup: " + e.Code
	}
	return "auto backup: " + e.Code + ": " + e.Detail
}

// describe 把错误拆成失败码与原始细节；不是 *Error 的错误归为通用失败，细节为原文。
func describe(err error) (code, detail string) {
	var e *Error
	if errors.As(err, &e) {
		return e.Code, e.Detail
	}
	return ErrCodeFailed, err.Error()
}

// exportError 把生成备份数据的失败归类：凭据无法解密时细节只写凭据名与 ID，界面据此提示去密钥管理处理；
// 其他失败原样记为通用的导出失败。
func exportError(err error) *Error {
	var undecryptable *backup_svc.UndecryptableCredentialError
	if errors.As(err, &undecryptable) {
		return &Error{
			Code:   ErrCodeCredentialUndecryptable,
			Detail: fmt.Sprintf("%s (ID %d)", undecryptable.Name, undecryptable.ID),
		}
	}
	return &Error{Code: ErrCodeExportFailed, Detail: err.Error()}
}
