package auto_backup_svc

import (
	"context"
	"errors"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/service/backup_svc"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

// webdavTarget 复用「WebDAV 备份」卡片里配置的连接。
type webdavTarget struct{}

func init() { RegisterTarget(webdavTarget{}) }

func (webdavTarget) ID() string { return "webdav" }

// Validate 拒绝在开启自动备份时勾选连接测试已明确答复不支持 MOVE 的服务器：自动备份要先 PUT 临时文件
// 再 MOVE 成正式名。只认 TestWebDAVConfig 记下的明确答复，不在这里发请求，保存设置不依赖网络；
// 关闭自动备份时不拦，免得用户关不掉。
func (webdavTarget) Validate(s Settings) error {
	if !s.Enabled {
		return nil
	}
	cfg := bootstrap.GetConfig()
	if cfg != nil && cfg.WebDAVURL != "" && cfg.WebDAVMoveUnsupportedURL == cfg.WebDAVURL {
		return &Error{Code: ErrCodeWebDAVMoveUnsupported, Detail: cfg.WebDAVURL}
	}
	return nil
}

func (webdavTarget) Available(Settings) bool {
	cfg := bootstrap.GetConfig()
	return cfg != nil && cfg.WebDAVURL != ""
}

func (webdavTarget) Destination(Settings) string {
	cfg := bootstrap.GetConfig()
	if cfg == nil {
		return ""
	}
	return cfg.WebDAVURL
}

func (webdavTarget) Write(ctx context.Context, req WriteRequest) (string, error) {
	cfg, err := backup_svc.StoredWebDAVConfig(credential_svc.Default())
	if err != nil {
		return "", err
	}
	if _, err := backup_svc.UploadWebDAVAutoBackupContext(ctx, cfg, req.Content, req.At); err != nil {
		if errors.Is(err, backup_svc.ErrWebDAVMoveUnsupported) {
			return "", &Error{Code: ErrCodeWebDAVMoveUnsupported, Detail: err.Error()}
		}
		return "", err
	}
	// 清理失败不算本次失败：新版本已经写好，旧版本多留几份无害。
	if err := backup_svc.PruneWebDAVAutoBackupsContext(ctx, cfg, req.Keep); err != nil {
		logger.Ctx(ctx).Warn("auto backup: prune WebDAV", zap.Error(err))
	}
	return "", nil
}
