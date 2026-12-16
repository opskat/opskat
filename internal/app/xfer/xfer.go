// Package xfer 实现跨来源文件传输的 Wails binder。
package xfer

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"

	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"

	"github.com/opskat/opskat/internal/pkg/transfer"
	"github.com/opskat/opskat/internal/service/xfer_svc"
)

// Xfer binder：跨来源（本机 / SSH 会话 / 对象存储）文件传输。
type Xfer struct {
	appCtx  context.Context
	ctx     context.Context
	service *xfer_svc.Service
}

// New 构造跨来源传输 binder。
func New(
	appCtx context.Context,
	sftpProv xfer_svc.SFTPProvider,
	ossProv xfer_svc.OSSProvider,
	trash xfer_svc.LocalTrasher,
) *Xfer {
	return &Xfer{
		appCtx:  appCtx,
		service: xfer_svc.New(sftpProv, ossProv, trash),
	}
}

// Startup 保存 Wails 运行时上下文。
func (x *Xfer) Startup(ctx context.Context) { x.ctx = ctx }

// Cleanup 应用退出时取消所有进行中的跨来源传输。
func (x *Xfer) Cleanup() { x.service.CancelAll() }

func (x *Xfer) emit(eventName string, data any) {
	if x.ctx == nil {
		return
	}
	wailsRuntime.EventsEmit(x.ctx, eventName, data)
}

// transferEvent 是跨来源传输终态事件：沿用 transfer.Progress，并补充跳过的符号链接与部分失败项。
type transferEvent struct {
	transfer.Progress
	Skipped []string              `json:"skipped,omitempty"`
	Failed  []xfer_svc.FailedItem `json:"failed,omitempty"`
}

func finalTransferEvent(res xfer_svc.Result) transferEvent {
	ev := transferEvent{
		Progress: transfer.Progress{
			TransferID:     res.TransferID,
			Status:         transfer.StatusDone,
			FilesCompleted: res.FilesCompleted,
			FilesTotal:     res.FilesTotal,
			BytesDone:      res.BytesDone,
			BytesTotal:     res.BytesTotal,
		},
		Skipped: res.Skipped,
		Failed:  res.Failed,
	}
	switch {
	case errors.Is(res.Err, context.Canceled):
		ev.Status = transfer.StatusCancelled
	case res.Err != nil:
		ev.Status = transfer.StatusError
		ev.Error = res.Err.Error()
	case len(res.Failed) > 0:
		ev.Status = transfer.StatusError
		if len(res.Failed) == 1 {
			ev.Error = res.Failed[0].Error
		} else {
			ev.Error = fmt.Sprintf("%d items failed: %s", len(res.Failed), res.Failed[0].Error)
		}
	}
	return ev
}

func validateSource(src xfer_svc.Source) error {
	switch src.Kind {
	case xfer_svc.SourceKindLocal:
		return nil
	case xfer_svc.SourceKindSSH:
		if src.SessionID == "" {
			return fmt.Errorf("SSH 来源缺少 sessionId")
		}
		return nil
	case xfer_svc.SourceKindOSS:
		if src.AssetID <= 0 {
			return fmt.Errorf("对象存储来源缺少有效的 assetId")
		}
		if src.Bucket == "" {
			return fmt.Errorf("对象存储来源缺少 bucket")
		}
		return nil
	default:
		return fmt.Errorf("不支持的传输来源类型: %q", src.Kind)
	}
}

func validateRequest(req xfer_svc.StartTransferRequest) error {
	if len(req.Items) == 0 {
		return fmt.Errorf("传输项不能为空")
	}
	if err := validateSource(req.Src); err != nil {
		return fmt.Errorf("源端参数无效: %w", err)
	}
	if err := validateSource(req.Dst); err != nil {
		return fmt.Errorf("目标端参数无效: %w", err)
	}
	if req.Src.Kind == xfer_svc.SourceKindLocal && req.Dst.Kind == xfer_svc.SourceKindLocal {
		return fmt.Errorf("不支持本机到本机的跨来源传输")
	}
	for i, item := range req.Items {
		if item.SrcPath == "" || item.DstPath == "" {
			return fmt.Errorf("第 %d 项缺少源路径或目标路径", i+1)
		}
		if req.Src.Kind == xfer_svc.SourceKindLocal && !filepath.IsAbs(item.SrcPath) {
			return fmt.Errorf("第 %d 项本机源路径必须为绝对路径: %q", i+1, item.SrcPath)
		}
		if req.Dst.Kind == xfer_svc.SourceKindLocal && !filepath.IsAbs(item.DstPath) {
			return fmt.Errorf("第 %d 项本机目标路径必须为绝对路径: %q", i+1, item.DstPath)
		}
	}
	return nil
}

// StartTransfer 发起异步跨来源传输，立即返回 transferID；进度与终态通过 transfer:progress:<id> 事件推送。
func (x *Xfer) StartTransfer(req xfer_svc.StartTransferRequest) (string, error) {
	if err := validateRequest(req); err != nil {
		return "", err
	}

	transferID := x.service.GenerateTransferID()
	baseCtx := x.ctx
	if baseCtx == nil {
		baseCtx = x.appCtx
	}
	if baseCtx == nil {
		baseCtx = context.Background()
	}

	eventName := "transfer:progress:" + transferID
	go func() {
		res := x.service.Run(baseCtx, transferID, req, func(p transfer.Progress) {
			x.emit(eventName, p)
		})
		x.emit(eventName, finalTransferEvent(res))
	}()

	return transferID, nil
}

// CancelTransfer 取消正在进行的跨来源传输。
func (x *Xfer) CancelTransfer(transferID string) {
	x.service.Cancel(transferID)
}
