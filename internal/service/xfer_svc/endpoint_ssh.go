package xfer_svc

import (
	"context"
	"fmt"
	"io"
	"os"
	"path"
	"time"

	"github.com/cago-frame/cago/pkg/logger"
	"github.com/pkg/sftp"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/helper"
	"github.com/opskat/opskat/internal/pkg/sftpio"
	"github.com/opskat/opskat/internal/pkg/transfer"
)

type sshEndpoint struct {
	provider  SFTPProvider
	sessionID string
	client    *sftp.Client
}

func newSSHEndpoint(s *Service, src Source) (endpoint, error) {
	client, err := s.sftp.Client(src.SessionID)
	if err != nil {
		return nil, err
	}
	return &sshEndpoint{
		provider:  s.sftp,
		sessionID: src.SessionID,
		client:    client,
	}, nil
}

func (e *sshEndpoint) Expand(_ context.Context, srcPath string) (expandedItem, error) {
	info, err := e.client.Lstat(srcPath)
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
	if err := helper.WalkSFTP(e.client, srcPath, srcPath, res); err != nil {
		return expandedItem{}, err
	}
	return expandedItem{
		entries: res.Entries,
		skipped: res.SkippedSymlinks,
		isDir:   true,
	}, nil
}

func (e *sshEndpoint) OpenRead(_ context.Context, srcPath string) (io.ReadCloser, int64, error) {
	f, err := e.client.Open(srcPath)
	if err != nil {
		return nil, 0, fmt.Errorf("打开远程文件失败: %w", err)
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, 0, fmt.Errorf("获取远程文件信息失败: %w", err)
	}
	return f, info.Size(), nil
}

// trackedWriterTo 把 SFTP 源的 WriteTo 并发读挂接上进度跟踪与 ctx 取消，供 sftpio.Relay 使用。
type trackedWriterTo struct {
	ctx  context.Context
	src  io.WriterTo
	file *transfer.TrackedFile
}

func (t trackedWriterTo) WriteTo(w io.Writer) (int64, error) {
	return t.src.WriteTo(t.file.Writer(t.ctx, w))
}

// Write 经 sftpio 并发写入远端临时文件并原子提交，与 sftp_svc.uploadFile 保持一致；
// 取消或写入失败时删除临时文件，避免并发写留下空洞半成品。
func (e *sshEndpoint) Write(
	ctx context.Context, dstPath string, r io.Reader, size int64, file *transfer.TrackedFile,
) error {
	dir := path.Dir(dstPath)
	if err := e.client.MkdirAll(dir); err != nil {
		return fmt.Errorf("创建远程目录失败: %w", err)
	}

	var (
		hasExisting bool
		perm        os.FileMode
	)
	if info, err := e.client.Stat(dstPath); err == nil {
		hasExisting = true
		perm = info.Mode().Perm()
	}

	baseName := path.Base(dstPath)
	tempPath := path.Join(dir, fmt.Sprintf(".%s%s%d", baseName, partFileMarker, time.Now().UnixNano()))
	remoteFile, err := e.client.OpenFile(tempPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return fmt.Errorf("创建远程临时文件失败: %w", err)
	}

	committed := false
	defer func() {
		_ = remoteFile.Close()
		if !committed {
			if rmErr := e.client.Remove(tempPath); rmErr != nil && !os.IsNotExist(rmErr) {
				logger.Ctx(ctx).Warn("cleanup remote temp file", zap.String("path", tempPath), zap.Error(rmErr))
			}
		}
	}()

	var writeErr error
	if srcFile, ok := r.(*sftp.File); ok {
		// SSH -> SSH：读写双端经 sftpio.Relay 流水线直传，不落本机磁盘。
		_, writeErr = sftpio.Relay(remoteFile, trackedWriterTo{ctx: ctx, src: srcFile, file: file})
	} else {
		_, writeErr = sftpio.Upload(remoteFile, file.Reader(ctx, r))
	}
	if writeErr != nil {
		return fmt.Errorf("写入远程文件失败: %w", writeErr)
	}
	if err := remoteFile.Close(); err != nil {
		return fmt.Errorf("关闭远程临时文件失败: %w", err)
	}

	// 复核落盘大小：防御 pkg/sftp ReadFrom 短读丢弃末片错误的上游缺陷。
	if size >= 0 {
		info, err := e.client.Stat(tempPath)
		if err != nil {
			return fmt.Errorf("校验远程文件失败: %w", err)
		}
		if info.Size() != size {
			return fmt.Errorf("远程文件大小校验失败：期望 %d 字节，实际写入 %d 字节", size, info.Size())
		}
	}

	if hasExisting {
		if err := e.client.Chmod(tempPath, perm); err != nil {
			logger.Ctx(ctx).Warn("preserve remote file permissions", zap.String("path", dstPath), zap.Error(err))
		}
	}

	if err := commitSFTPTempFile(e.client, tempPath, dstPath); err != nil {
		return err
	}
	committed = true
	cleanupStaleRemotePartFiles(ctx, e.client, dir, baseName)
	return nil
}

// cleanupStaleRemotePartFiles 在同名目标原子提交成功后，清理远端同目录下该目标名早先断线留下的 part 残留。
// 目标文件已完整落盘，残留清理属于尽力而为的善后恢复：失败只记日志，不把已完成的传输误标为失败。
func cleanupStaleRemotePartFiles(ctx context.Context, client *sftp.Client, dir, baseName string) {
	infos, err := client.ReadDir(dir)
	if err != nil {
		logger.Ctx(ctx).Warn("list remote dir for stale part cleanup", zap.String("dir", dir), zap.Error(err))
		return
	}
	for _, info := range infos {
		if info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !isStalePartFile(info.Name(), baseName) {
			continue
		}
		stalePath := path.Join(dir, info.Name())
		if rmErr := client.Remove(stalePath); rmErr != nil && !os.IsNotExist(rmErr) {
			logger.Ctx(ctx).Warn("remove stale remote part file", zap.String("path", stalePath), zap.Error(rmErr))
		}
	}
}

func commitSFTPTempFile(client *sftp.Client, tempPath, dstPath string) error {
	if err := client.PosixRename(tempPath, dstPath); err == nil {
		return nil
	}
	// 部分 SFTP 服务端不支持 posix-rename 扩展，先删旧目标再普通 rename。
	if rmErr := client.Remove(dstPath); rmErr != nil && !os.IsNotExist(rmErr) {
		return fmt.Errorf("替换远程文件失败: %w", rmErr)
	}
	if err := client.Rename(tempPath, dstPath); err != nil {
		return fmt.Errorf("提交远程文件失败: %w", err)
	}
	return nil
}

func (e *sshEndpoint) EnsureDir(_ context.Context, dstPath string) error {
	return e.client.MkdirAll(dstPath)
}

func (e *sshEndpoint) JoinPath(dstBase, relPath string) string {
	if relPath == "" {
		return dstBase
	}
	return path.Join(dstBase, relPath)
}

func (e *sshEndpoint) DeleteSource(ctx context.Context, srcPath string, exp expandedItem) error {
	if !exp.isDir || len(exp.skipped) == 0 {
		if exp.isDir {
			return e.provider.RemoveDir(ctx, e.sessionID, srcPath)
		}
		return e.provider.Remove(e.sessionID, srcPath)
	}
	for _, entry := range exp.entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := e.provider.Remove(e.sessionID, entry.Path); err != nil {
			return err
		}
	}
	for _, dir := range ancestorDirsDeepestFirst(srcPath, exp.entries, path.Clean, path.Dir) {
		if err := ctx.Err(); err != nil {
			return err
		}
		infos, err := e.client.ReadDir(dir)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if len(infos) == 0 {
			if err := e.client.RemoveDirectory(dir); err != nil {
				return err
			}
		}
	}
	return nil
}
