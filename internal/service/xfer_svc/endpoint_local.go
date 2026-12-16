package xfer_svc

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/helper"
	"github.com/opskat/opskat/internal/pkg/transfer"
)

type localEndpoint struct {
	trash LocalTrasher
}

func newLocalEndpoint(s *Service, _ Source) (endpoint, error) {
	return &localEndpoint{trash: s.trash}, nil
}

func (e *localEndpoint) Expand(_ context.Context, srcPath string) (expandedItem, error) {
	info, err := os.Lstat(srcPath)
	if err != nil {
		return expandedItem{}, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return expandedItem{isSymlink: true, skipped: []string{srcPath}}, nil
	}
	if !info.IsDir() {
		return expandedItem{
			entries: []helper.Entry{{Path: srcPath, RelPath: "", Size: info.Size()}},
		}, nil
	}
	res := &helper.ListResult{}
	if err := helper.WalkLocal(srcPath, filepath.ToSlash(srcPath), res); err != nil {
		return expandedItem{}, err
	}
	return expandedItem{
		entries: res.Entries,
		skipped: res.SkippedSymlinks,
		isDir:   true,
	}, nil
}

func (e *localEndpoint) OpenRead(_ context.Context, srcPath string) (io.ReadCloser, int64, error) {
	f, err := os.Open(srcPath) //nolint:gosec // 路径已由 IPC 边界校验
	if err != nil {
		return nil, 0, fmt.Errorf("打开本机文件失败: %w", err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, fmt.Errorf("获取本机文件信息失败: %w", err)
	}
	return f, info.Size(), nil
}

// Write 写入本机文件：先写同目录临时文件再原子 rename，与 sftp_svc.downloadFile 保持一致；
// 取消或写入失败时清理临时文件，不留半截目标。
func (e *localEndpoint) Write(
	ctx context.Context, dstPath string, r io.Reader, _ int64, file *transfer.TrackedFile,
) error {
	dir := filepath.Dir(dstPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("创建本机目录失败: %w", err)
	}

	perm := os.FileMode(0o644)
	if info, err := os.Stat(dstPath); err == nil {
		perm = info.Mode().Perm()
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("获取本机目标文件信息失败: %w", err)
	}

	baseName := filepath.Base(dstPath)
	tempPath := filepath.Join(dir, fmt.Sprintf(".%s%s%d", baseName, partFileMarker, time.Now().UnixNano()))
	localFile, err := os.OpenFile(tempPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm) //nolint:gosec // 路径已由 IPC 边界校验，权限继承目标
	if err != nil {
		return fmt.Errorf("创建本机临时文件失败: %w", err)
	}
	committed := false
	defer func() {
		_ = localFile.Close()
		if !committed {
			if rmErr := os.Remove(tempPath); rmErr != nil && !os.IsNotExist(rmErr) {
				logger.Ctx(ctx).Warn("cleanup local temp file", zap.String("path", tempPath), zap.Error(rmErr))
			}
		}
	}()

	tw := file.Writer(ctx, localFile)
	if wt, ok := r.(io.WriterTo); ok {
		// SFTP 源经 *sftp.File.WriteTo 并发读直接写入，不退化为 32KB 串行往返。
		if _, err := wt.WriteTo(tw); err != nil {
			return err
		}
	} else {
		if _, err := io.Copy(tw, r); err != nil {
			return err
		}
	}

	if err := localFile.Close(); err != nil {
		return fmt.Errorf("关闭本机临时文件失败: %w", err)
	}
	if err := os.Rename(tempPath, dstPath); err != nil {
		return fmt.Errorf("提交本机文件失败: %w", err)
	}
	committed = true
	cleanupStaleLocalPartFiles(ctx, dir, baseName)
	return nil
}

// cleanupStaleLocalPartFiles 在同名目标原子提交成功后，清理同目录下该目标名早先断线/异常留下的 part 残留。
// 目标文件已完整落盘，残留清理属于尽力而为的善后恢复：失败只记日志，不把已完成的传输误标为失败。
func cleanupStaleLocalPartFiles(ctx context.Context, dir, baseName string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		logger.Ctx(ctx).Warn("list dir for stale local part cleanup", zap.String("dir", dir), zap.Error(err))
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || entry.Type()&os.ModeSymlink != 0 || !isStalePartFile(entry.Name(), baseName) {
			continue
		}
		stalePath := filepath.Join(dir, entry.Name())
		if rmErr := os.Remove(stalePath); rmErr != nil && !os.IsNotExist(rmErr) {
			logger.Ctx(ctx).Warn("remove stale local part file", zap.String("path", stalePath), zap.Error(rmErr))
		}
	}
}

func (e *localEndpoint) EnsureDir(_ context.Context, dstPath string) error {
	return os.MkdirAll(dstPath, 0o755)
}

func (e *localEndpoint) JoinPath(dstBase, relPath string) string {
	if relPath == "" {
		return dstBase
	}
	return filepath.Join(dstBase, filepath.FromSlash(relPath))
}

// DeleteSource 本机删源一律走系统废纸篓服务，移入失败直接报错，绝不改为永久删除。
// 当目录中存在被跳过的符号链接时，只逐项移入已传成功的文件与因此变空的子目录，保留符号链接及非空祖先目录。
func (e *localEndpoint) DeleteSource(ctx context.Context, srcPath string, exp expandedItem) error {
	if !exp.isDir || len(exp.skipped) == 0 {
		return trashLocalPaths(e.trash, []string{srcPath})
	}
	if len(exp.entries) > 0 {
		paths := make([]string, 0, len(exp.entries))
		for _, entry := range exp.entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			paths = append(paths, entry.Path)
		}
		if err := trashLocalPaths(e.trash, paths); err != nil {
			return err
		}
	}
	for _, dir := range ancestorDirsDeepestFirst(srcPath, exp.entries, filepath.Clean, filepath.Dir) {
		if err := ctx.Err(); err != nil {
			return err
		}
		entries, err := os.ReadDir(dir)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if len(entries) == 0 {
			if err := trashLocalPaths(e.trash, []string{dir}); err != nil {
				return err
			}
		}
	}
	return nil
}

func trashLocalPaths(trash LocalTrasher, paths []string) error {
	results := trash.Trash(paths)
	if len(results) != len(paths) {
		return fmt.Errorf("移入废纸篓失败: %s", paths[0])
	}
	for _, r := range results {
		if r.Error != "" {
			return fmt.Errorf("移入废纸篓失败: %s", r.Error)
		}
	}
	return nil
}
