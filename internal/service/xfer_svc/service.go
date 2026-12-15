// Package xfer_svc 提供跨来源（本机 / SSH 会话 / 对象存储）的文件与目录传输编排服务。
package xfer_svc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/cago-frame/cago/pkg/logger"
	"github.com/pkg/sftp"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/helper"
	"github.com/opskat/opskat/internal/pkg/transfer"
	"github.com/opskat/opskat/internal/service/localfs_svc"
	"github.com/opskat/opskat/internal/service/oss_svc"
)

// 来源类型常量。
const (
	SourceKindLocal = "local"
	SourceKindSSH   = "ssh"
	SourceKindOSS   = "oss"
)

// Source 描述传输一侧的来源。
type Source struct {
	Kind      string `json:"kind"`      // "local" | "ssh" | "oss"
	SessionID string `json:"sessionId"` // ssh：传输标签页该侧已打开的会话 ID
	AssetID   int64  `json:"assetId"`   // oss：资产 ID
	Bucket    string `json:"bucket"`    // oss：桶名
}

// TransferItem 描述一次传输中的一个顶层条目（文件或文件夹/前缀）。
// DstPath 是前端已解决同名冲突后的具体目标路径。
type TransferItem struct {
	SrcPath string `json:"srcPath"`
	DstPath string `json:"dstPath"`
}

// StartTransferRequest 发起跨来源传输的请求。
type StartTransferRequest struct {
	Src        Source         `json:"src"`
	Dst        Source         `json:"dst"`
	Items      []TransferItem `json:"items"`
	MoveSource bool           `json:"moveSource"`
}

// FailedItem 记录部分失败时单个顶层条目的失败原因。
type FailedItem struct {
	SrcPath string `json:"srcPath"`
	DstPath string `json:"dstPath"`
	Error   string `json:"error"`
}

// Result 是整次传输的终态结果。
type Result struct {
	TransferID     string       `json:"transferId"`
	FilesCompleted int          `json:"filesCompleted"`
	FilesTotal     int          `json:"filesTotal"`
	BytesDone      int64        `json:"bytesDone"`
	BytesTotal     int64        `json:"bytesTotal"`
	Skipped        []string     `json:"skipped,omitempty"`
	Failed         []FailedItem `json:"failed,omitempty"`
	Err            error        `json:"-"`
}

// SFTPProvider 是跨来源传输对 sftp_svc 的窄依赖：按会话取客户端并支持删源。
type SFTPProvider interface {
	Client(sessionID string) (*sftp.Client, error)
	Remove(sessionID, path string) error
	RemoveDir(ctx context.Context, sessionID, path string) error
}

// OSSProvider 是跨来源传输对 oss_svc 的窄依赖。
type OSSProvider interface {
	ListObjects(ctx context.Context, req *oss_svc.ListObjectsRequest) (*oss_svc.ListObjectsResult, error)
	StatObject(ctx context.Context, req *oss_svc.ObjectRequest) (*oss_svc.ObjectItem, error)
	GetObject(ctx context.Context, assetID int64, bucket, key string) (io.ReadCloser, int64, error)
	PutObject(ctx context.Context, assetID int64, bucket, key string, r io.Reader, size int64, contentType string) error
	RemoveObject(ctx context.Context, req *oss_svc.ObjectRequest) error
	RemoveObjects(ctx context.Context, req *oss_svc.RemoveObjectsRequest) error
}

// LocalTrasher 是跨来源传输对 localfs_svc 废纸篓删除能力的窄依赖。
type LocalTrasher interface {
	Trash(paths []string) []localfs_svc.TrashItemResult
}

// expandedItem 是单个顶层 TransferItem 展开后的结果。
type expandedItem struct {
	entries   []helper.Entry
	skipped   []string
	isDir     bool
	isSymlink bool
}

// endpoint 抽象一侧传输端点的展开、流式读写与删源能力。
type endpoint interface {
	Expand(ctx context.Context, srcPath string) (expandedItem, error)
	OpenRead(ctx context.Context, srcPath string) (io.ReadCloser, int64, error)
	Write(ctx context.Context, dstPath string, r io.Reader, size int64, file *transfer.TrackedFile) error
	EnsureDir(ctx context.Context, dstPath string) error
	JoinPath(dstBase, relPath string) string
	DeleteSource(ctx context.Context, srcPath string, exp expandedItem) error
}

type endpointFactory func(s *Service, src Source) (endpoint, error)

var endpointFactories = map[string]endpointFactory{
	SourceKindLocal: newLocalEndpoint,
	SourceKindSSH:   newSSHEndpoint,
	SourceKindOSS:   newOSSEndpoint,
}

// Service 编排跨来源文件传输与取消状态。
type Service struct {
	sftp    SFTPProvider
	oss     OSSProvider
	trash   LocalTrasher
	cancels sync.Map // transferID -> context.CancelFunc
}

// New 构造跨来源传输服务。
func New(sftpProv SFTPProvider, ossProv OSSProvider, trash LocalTrasher) *Service {
	return &Service{
		sftp:  sftpProv,
		oss:   ossProv,
		trash: trash,
	}
}

// GenerateTransferID 生成唯一跨来源传输 ID。
func (s *Service) GenerateTransferID() string {
	return transfer.GenerateID("xfer")
}

// Cancel 取消指定传输。
func (s *Service) Cancel(transferID string) {
	if v, ok := s.cancels.Load(transferID); ok {
		v.(context.CancelFunc)()
	}
}

// CancelAll 取消所有进行中的传输（应用退出时调用）。
func (s *Service) CancelAll() {
	s.cancels.Range(func(key, value any) bool {
		value.(context.CancelFunc)()
		s.cancels.Delete(key)
		return true
	})
}

func (s *Service) resolveEndpoint(src Source) (endpoint, error) {
	factory, ok := endpointFactories[src.Kind]
	if !ok {
		return nil, fmt.Errorf("不支持的传输来源类型: %q", src.Kind)
	}
	return factory(s, src)
}

type plannedTransfer struct {
	item TransferItem
	exp  expandedItem
}

// Run 同步执行一次跨来源传输并通过 onProgress 回调上报进度。
func (s *Service) Run(
	ctx context.Context, transferID string, req StartTransferRequest, onProgress func(transfer.Progress),
) Result {
	ctx, cancel := context.WithCancel(ctx)
	s.cancels.Store(transferID, cancel)
	defer func() {
		s.cancels.Delete(transferID)
		cancel()
	}()

	srcEp, err := s.resolveEndpoint(req.Src)
	if err != nil {
		return Result{TransferID: transferID, Err: err}
	}
	dstEp, err := s.resolveEndpoint(req.Dst)
	if err != nil {
		return Result{TransferID: transferID, Err: err}
	}

	var (
		planned        []plannedTransfer
		skipped        []string
		failed         []FailedItem
		filesCompleted int
		filesTotal     int
		bytesDone      int64
		bytesTotal     int64
	)

	makeResult := func(runErr error) Result {
		return Result{
			TransferID:     transferID,
			FilesCompleted: filesCompleted,
			FilesTotal:     filesTotal,
			BytesDone:      bytesDone,
			BytesTotal:     bytesTotal,
			Skipped:        skipped,
			Failed:         failed,
			Err:            runErr,
		}
	}

	// 1. 扫描展开阶段：统计总文件数、总字节数并收集跳过的符号链接。
	for _, item := range req.Items {
		if ctx.Err() != nil {
			return makeResult(ctx.Err())
		}
		exp, expandErr := srcEp.Expand(ctx, item.SrcPath)
		if expandErr != nil {
			if errors.Is(expandErr, context.Canceled) || ctx.Err() != nil {
				return makeResult(context.Canceled)
			}
			failed = append(failed, FailedItem{SrcPath: item.SrcPath, DstPath: item.DstPath, Error: expandErr.Error()})
			continue
		}
		skipped = append(skipped, exp.skipped...)
		planned = append(planned, plannedTransfer{item: item, exp: exp})
		filesTotal += len(exp.entries)
		for _, e := range exp.entries {
			if e.Size > 0 {
				bytesTotal += e.Size
			}
		}
	}

	// 2. 传输阶段：逐项流式搬运，可选传成功后逐项删源。
	tracker := transfer.NewTracker(transferID, filesTotal, bytesTotal, onProgress)
	for _, p := range planned {
		if ctx.Err() != nil {
			return makeResult(ctx.Err())
		}
		if p.exp.isSymlink {
			continue
		}

		doneFiles, doneBytes, itemErr := transferPlannedItem(ctx, srcEp, dstEp, tracker, p)
		filesCompleted += doneFiles
		bytesDone += doneBytes
		if bytesDone > bytesTotal {
			bytesTotal = bytesDone
		}
		if itemErr != nil {
			if errors.Is(itemErr, context.Canceled) || ctx.Err() != nil {
				return makeResult(context.Canceled)
			}
			failed = append(failed, FailedItem{SrcPath: p.item.SrcPath, DstPath: p.item.DstPath, Error: itemErr.Error()})
			continue
		}

		if req.MoveSource {
			if ctx.Err() != nil {
				return makeResult(ctx.Err())
			}
			if delErr := srcEp.DeleteSource(ctx, p.item.SrcPath, p.exp); delErr != nil {
				if errors.Is(delErr, context.Canceled) || ctx.Err() != nil {
					return makeResult(context.Canceled)
				}
				failed = append(failed, FailedItem{SrcPath: p.item.SrcPath, DstPath: p.item.DstPath, Error: delErr.Error()})
			}
		}
	}

	return makeResult(nil)
}

func transferPlannedItem(
	ctx context.Context, srcEp, dstEp endpoint, tracker *transfer.Tracker, p plannedTransfer,
) (int, int64, error) {
	if p.exp.isDir && len(p.exp.entries) == 0 {
		return 0, 0, dstEp.EnsureDir(ctx, p.item.DstPath)
	}
	var (
		doneFiles int
		doneBytes int64
	)
	for _, entry := range p.exp.entries {
		if ctx.Err() != nil {
			return doneFiles, doneBytes, ctx.Err()
		}
		dstPath := dstEp.JoinPath(p.item.DstPath, entry.RelPath)
		currentFile := entry.RelPath
		if currentFile == "" {
			currentFile = path.Base(filepath.ToSlash(entry.Path))
		}
		n, err := transferSingleEntry(ctx, srcEp, dstEp, tracker, entry, dstPath, currentFile)
		if err != nil {
			return doneFiles, doneBytes, err
		}
		doneFiles++
		if n > 0 {
			doneBytes += n
		}
	}
	return doneFiles, doneBytes, nil
}

func transferSingleEntry(
	ctx context.Context, srcEp, dstEp endpoint, tracker *transfer.Tracker,
	entry helper.Entry, dstPath, currentFile string,
) (int64, error) {
	rc, size, err := srcEp.OpenRead(ctx, entry.Path)
	if err != nil {
		return 0, err
	}
	defer func() {
		if closeErr := rc.Close(); closeErr != nil && !helper.IsExpectedCloseErr(closeErr) {
			logger.Ctx(ctx).Warn("close transfer source", zap.String("path", entry.Path), zap.Error(closeErr))
		}
	}()
	if size < 0 {
		size = entry.Size
	}

	file := tracker.File(currentFile, size)
	if err := dstEp.Write(ctx, dstPath, rc, size, file); err != nil {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		return 0, err
	}
	file.Done()
	return size, nil
}

const partFileMarker = ".opskat-part-"

// isStalePartFile 判断目录项名是否为同一目标名遗留的 .<name>.opskat-part-<unixnano> 临时文件。
func isStalePartFile(entryName, baseName string) bool {
	suffix, ok := strings.CutPrefix(entryName, "."+baseName+partFileMarker)
	if !ok || suffix == "" {
		return false
	}
	for i := 0; i < len(suffix); i++ {
		if suffix[i] < '0' || suffix[i] > '9' {
			return false
		}
	}
	return true
}

// ancestorDirsDeepestFirst 收集 entries 在 root 之下的所有祖先目录（不含 root 本身），按深度从深到浅排序。
// 剪切含符号链接的文件夹时，先删已传文件，再按此顺序仅清理因此变空的子目录。
func ancestorDirsDeepestFirst(
	root string, entries []helper.Entry, cleanFn func(string) string, dirFn func(string) string,
) []string {
	cleanRoot := cleanFn(root)
	seen := make(map[string]struct{})
	for _, entry := range entries {
		d := cleanFn(dirFn(entry.Path))
		for d != cleanRoot {
			if _, ok := seen[d]; ok {
				break
			}
			seen[d] = struct{}{}
			parent := cleanFn(dirFn(d))
			if parent == d {
				break
			}
			d = parent
		}
	}
	dirs := make([]string, 0, len(seen))
	for d := range seen {
		dirs = append(dirs, d)
	}
	sort.Slice(dirs, func(i, j int) bool {
		if len(dirs[i]) != len(dirs[j]) {
			return len(dirs[i]) > len(dirs[j])
		}
		return dirs[i] > dirs[j]
	})
	return dirs
}
