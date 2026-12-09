package sftp_svc

import (
	"context"
	"fmt"
	"os"
	pathpkg "path"
	"regexp"
	"strconv"
	"strings"

	"github.com/pkg/sftp"
	"go.uber.org/zap"

	"github.com/cago-frame/cago/pkg/logger"

	"github.com/opskat/opskat/internal/pkg/sftpio"
)

// PasteItem is one clipboard entry to paste. TargetName is the exact name it lands
// under in TargetDir: the caller has already resolved any same-name conflict (the
// existing name means overwrite, the KeepBothPath name from StatTargets means keep
// both, and skipped entries are simply not sent).
type PasteItem struct {
	SessionID  string `json:"sessionId"`
	Path       string `json:"path"`
	IsDir      bool   `json:"isDir"`
	TargetName string `json:"targetName"`
}

// PasteRequest asks the backend to paste clipboard items into TargetDir.
type PasteRequest struct {
	TargetSessionID string      `json:"targetSessionId"`
	TargetDir       string      `json:"targetDir"`
	Mode            string      `json:"mode"` // "copy" | "cut"
	Items           []PasteItem `json:"items"`
}

// TargetStat reports whether a destination path is already taken, so the caller can
// ask the user before overwriting it. Error is set when existence could not be
// determined; such a target must not be written.
type TargetStat struct {
	Path    string `json:"path"`
	Exists  bool   `json:"exists"`
	IsDir   bool   `json:"isDir"`
	Size    int64  `json:"size"`
	ModTime int64  `json:"modTime"`
	// KeepBothPath is the free _copy / _copy2 sibling used by "keep both"; set only when Exists.
	KeepBothPath string `json:"keepBothPath,omitempty"`
	Error        string `json:"error,omitempty"`
}

// FileProperties contains metadata displayed by the file-manager properties dialog.
type FileProperties struct {
	Path       string `json:"path"`
	Name       string `json:"name"`
	Size       int64  `json:"size"`
	IsDir      bool   `json:"isDir"`
	ModTime    int64  `json:"modTime"`
	Mode       string `json:"mode"`
	UID        uint32 `json:"uid"`
	GID        uint32 `json:"gid"`
	ChildCount int64  `json:"childCount,omitempty"`
	// Truncated 表示目录递归统计在达到上限/取消前提前结束，ChildCount/Size 为下界。
	Truncated bool `json:"truncated,omitempty"`
}

// PermissionApplyRequest updates chmod/chown data for one path.
type PermissionApplyRequest struct {
	Path            string `json:"path"`
	Mode            string `json:"mode"`
	Owner           string `json:"owner"`
	Group           string `json:"group"`
	Recursive       bool   `json:"recursive"`
	RecursiveTarget string `json:"recursiveTarget"` // "all" | "files" | "dirs"
}

var (
	modePattern  = regexp.MustCompile(`^[0-7]{3,4}$`)
	ownerPattern = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)
)

// Mkdir creates one remote directory.
func (s *Service) Mkdir(sessionID, remotePath string) error {
	client, err := s.getSFTPClient(sessionID)
	if err != nil {
		return err
	}
	return client.Mkdir(remotePath)
}

// CreateFile creates an empty remote file, failing if the server rejects creation.
func (s *Service) CreateFile(sessionID, remotePath string) error {
	client, err := s.getSFTPClient(sessionID)
	if err != nil {
		return err
	}
	file, err := client.Create(remotePath)
	if err != nil {
		return err
	}
	return file.Close()
}

// Rename renames or moves a remote path within the same SFTP session.
func (s *Service) Rename(sessionID, oldPath, newPath string) error {
	client, err := s.getSFTPClient(sessionID)
	if err != nil {
		return err
	}
	if err := client.PosixRename(oldPath, newPath); err == nil {
		return nil
	}
	return client.Rename(oldPath, newPath)
}

// StatTargets checks each destination path on the session. Only a not-exist answer
// counts as free; any other stat failure is reported per path in TargetStat.Error.
func (s *Service) StatTargets(sessionID string, paths []string) ([]TargetStat, error) {
	client, err := s.getSFTPClient(sessionID)
	if err != nil {
		return nil, err
	}
	result := make([]TargetStat, 0, len(paths))
	for _, p := range paths {
		result = append(result, statTarget(client, p))
	}
	return result, nil
}

func statTarget(client interface {
	Stat(string) (os.FileInfo, error)
}, p string) TargetStat {
	stat := TargetStat{Path: p}
	info, err := client.Stat(p)
	if err != nil {
		if !os.IsNotExist(err) {
			stat.Error = err.Error()
		}
		return stat
	}
	stat.Exists = true
	stat.IsDir = info.IsDir()
	stat.Size = info.Size()
	stat.ModTime = info.ModTime().Unix()
	keepBoth, err := keepBothPath(client, p)
	if err != nil {
		stat.Error = err.Error()
		return stat
	}
	stat.KeepBothPath = keepBoth
	return stat
}

// Paste copies or moves clipboard items into a target directory under each item's
// TargetName. An existing target is overwritten; conflicts are decided by the caller.
func (s *Service) Paste(ctx context.Context, req PasteRequest) error {
	if req.TargetSessionID == "" || strings.TrimSpace(req.TargetDir) == "" {
		return fmt.Errorf("target directory is required")
	}
	if req.Mode != "copy" && req.Mode != "cut" {
		return fmt.Errorf("unsupported paste mode %q", req.Mode)
	}
	if len(req.Items) == 0 {
		return fmt.Errorf("clipboard is empty")
	}

	for _, item := range req.Items {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if item.SessionID == "" || item.Path == "" {
			return fmt.Errorf("invalid clipboard item")
		}
		if !isBaseName(item.TargetName) {
			return fmt.Errorf("invalid target name %q", item.TargetName)
		}
		srcClient, err := s.getSFTPClient(item.SessionID)
		if err != nil {
			return err
		}
		dstClient, err := s.getSFTPClient(req.TargetSessionID)
		if err != nil {
			return err
		}

		dstPath := pathpkg.Join(req.TargetDir, item.TargetName)
		sameSession := item.SessionID == req.TargetSessionID
		if sameSession && sameRemotePath(item.Path, dstPath) {
			if req.Mode == "cut" {
				continue
			}
			return fmt.Errorf("copy %s: source and destination are the same", item.Path)
		}

		if req.Mode == "cut" && sameSession {
			if err := s.Rename(item.SessionID, item.Path, dstPath); err != nil {
				return fmt.Errorf("move %s: %w", item.Path, err)
			}
			continue
		}

		src, dst := sftpCopyClient{client: srcClient}, sftpCopyClient{client: dstClient}
		if item.IsDir {
			if err := copyRemoteDir(ctx, src, dst, item.Path, dstPath); err != nil {
				return fmt.Errorf("copy directory %s: %w", item.Path, err)
			}
		} else if err := copyRemoteFile(ctx, src, dst, item.Path, dstPath); err != nil {
			return fmt.Errorf("copy file %s: %w", item.Path, err)
		}
		if req.Mode == "cut" {
			if item.IsDir {
				if err := s.removeDirRecursive(ctx, srcClient, item.Path); err != nil {
					return fmt.Errorf("remove source directory %s: %w", item.Path, err)
				}
			} else if err := srcClient.Remove(item.Path); err != nil {
				return fmt.Errorf("remove source file %s: %w", item.Path, err)
			}
		}
	}
	return nil
}

func isBaseName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.Contains(name, "/")
}

// 目录递归统计上限：超过这个上限或 ctx 取消时，countRemoteDir 提前返回，
// Properties 弹窗也据此把结果标记为近似值，避免在巨大目录上阻塞 IPC。
const remoteDirCountLimit = 50000

// Properties returns detailed metadata for one remote path.
// 对于目录会递归统计子项数量和总大小，但有 ctx/上限保护，遇到大目录会提前返回近似值。
func (s *Service) Properties(ctx context.Context, sessionID, remotePath string) (FileProperties, error) {
	client, err := s.getSFTPClient(sessionID)
	if err != nil {
		return FileProperties{}, err
	}
	info, err := client.Stat(remotePath)
	if err != nil {
		return FileProperties{}, err
	}

	props := FileProperties{
		Path:    remotePath,
		Name:    info.Name(),
		Size:    info.Size(),
		IsDir:   info.IsDir(),
		ModTime: info.ModTime().Unix(),
		Mode:    fmt.Sprintf("%04o", uint32(info.Mode().Perm())|specialBitsFromMode(info.Mode())),
	}
	if stat, ok := info.Sys().(*sftp.FileStat); ok && stat != nil {
		props.UID = stat.UID
		props.GID = stat.GID
	}

	if info.IsDir() {
		children, size, truncated, err := countRemoteDir(ctx, client, remotePath, remoteDirCountLimit)
		if err == nil {
			props.ChildCount = children
			props.Size = size
			props.Truncated = truncated
		}
		return props, nil
	}

	return props, nil
}

// ApplyPermissions applies chmod and/or chown settings to a remote path.
func (s *Service) ApplyPermissions(sessionID string, req PermissionApplyRequest) error {
	if req.Path == "" {
		return fmt.Errorf("path is required")
	}
	if req.Mode != "" && !modePattern.MatchString(req.Mode) {
		return fmt.Errorf("invalid mode %q", req.Mode)
	}
	if err := validateOwnerPart(req.Owner); err != nil {
		return err
	}
	if err := validateOwnerPart(req.Group); err != nil {
		return err
	}
	if req.Mode == "" && req.Owner == "" && req.Group == "" {
		return nil
	}

	if !req.Recursive && req.Owner == "" && req.Group == "" && req.Mode != "" {
		client, err := s.getSFTPClient(sessionID)
		if err != nil {
			return err
		}
		parsed, err := strconv.ParseUint(req.Mode, 8, 32)
		if err != nil {
			return err
		}
		return client.Chmod(req.Path, os.FileMode(parsed))
	}

	sess, ok := s.sshManager.GetSession(sessionID)
	if !ok || sess.IsClosed() {
		return fmt.Errorf("SSH 会话不存在或已关闭: %s", sessionID)
	}
	cmds := buildPermissionCommands(req)
	if len(cmds) == 0 {
		return nil
	}
	sshSession, err := sess.Client().NewSession()
	if err != nil {
		return err
	}
	defer func() { _ = sshSession.Close() }()
	cmd := strings.Join(cmds, " && ")
	if out, err := sshSession.CombinedOutput(cmd); err != nil {
		return fmt.Errorf("%s: %w", strings.TrimSpace(string(out)), err)
	}
	return nil
}

func validateOwnerPart(value string) error {
	if value == "" {
		return nil
	}
	if !ownerPattern.MatchString(value) {
		return fmt.Errorf("invalid owner/group %q", value)
	}
	return nil
}

func buildPermissionCommands(req PermissionApplyRequest) []string {
	path := shellQuote(req.Path)
	target := req.RecursiveTarget
	if target == "" {
		target = "all"
	}
	var cmds []string
	add := func(base string, arg string) {
		if arg == "" {
			return
		}
		qarg := shellQuote(arg)
		if req.Recursive {
			switch target {
			case "files":
				cmds = append(cmds, "find "+path+" -type f -exec "+base+" "+qarg+" {} +")
			case "dirs":
				cmds = append(cmds, "find "+path+" -type d -exec "+base+" "+qarg+" {} +")
			default:
				cmds = append(cmds, base+" -R "+qarg+" "+path)
			}
			return
		}
		cmds = append(cmds, base+" "+qarg+" "+path)
	}
	add("chmod", req.Mode)
	if req.Owner != "" || req.Group != "" {
		spec := req.Owner
		if req.Group != "" {
			spec += ":" + req.Group
		}
		add("chown", spec)
	}
	return cmds
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

func specialBitsFromMode(mode os.FileMode) uint32 {
	var bits uint32
	if mode&os.ModeSetuid != 0 {
		bits |= 04000
	}
	if mode&os.ModeSetgid != 0 {
		bits |= 02000
	}
	if mode&os.ModeSticky != 0 {
		bits |= 01000
	}
	return bits
}

func sameRemotePath(a, b string) bool {
	return pathpkg.Clean(a) == pathpkg.Clean(b)
}

// keepBothPath returns the first free _copy / _copy2 / ... sibling of an existing path.
// Only a not-exist answer counts as free: a candidate whose check fails may well be an
// existing file, and offering it would turn "keep both" into a silent overwrite.
func keepBothPath(client interface {
	Stat(string) (os.FileInfo, error)
}, desired string) (string, error) {
	dir := pathpkg.Dir(desired)
	base := pathpkg.Base(desired)
	ext := pathpkg.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for i := 0; i < 10000; i++ {
		suffix := "_copy"
		if i > 0 {
			suffix = fmt.Sprintf("_copy%d", i+1)
		}
		candidate := pathpkg.Join(dir, stem+suffix+ext)
		_, err := client.Stat(candidate)
		if os.IsNotExist(err) {
			return candidate, nil
		}
		if err != nil {
			return "", fmt.Errorf("check %s: %w", candidate, err)
		}
	}
	return "", fmt.Errorf("cannot find available copy name for %s", desired)
}

// remoteCopyClient 是 SFTP 粘贴需要的远端操作集合。
// 用接口而不是具体的 *sftp.File，让失败清理路径能被 fake 驱动；读写两端都要求并发原语
// （WriteTo / ReadFromWithConcurrency），否则搬运会退化成每 32KB 一次往返。
type remoteCopyClient interface {
	Open(string) (sftpio.ReadCloser, error)
	Create(string) (sftpio.WriteCloser, error)
	Chmod(string, os.FileMode) error
	Stat(string) (os.FileInfo, error)
	Remove(string) error
	ReadDir(string) ([]os.FileInfo, error)
	MkdirAll(string) error
}

type sftpCopyClient struct {
	client *sftp.Client
}

func (c sftpCopyClient) Open(path string) (sftpio.ReadCloser, error) { return c.client.Open(path) }
func (c sftpCopyClient) Create(path string) (sftpio.WriteCloser, error) {
	return c.client.Create(path)
}
func (c sftpCopyClient) Chmod(path string, mode os.FileMode) error  { return c.client.Chmod(path, mode) }
func (c sftpCopyClient) Stat(path string) (os.FileInfo, error)      { return c.client.Stat(path) }
func (c sftpCopyClient) Remove(path string) error                   { return c.client.Remove(path) }
func (c sftpCopyClient) ReadDir(path string) ([]os.FileInfo, error) { return c.client.ReadDir(path) }
func (c sftpCopyClient) MkdirAll(path string) error                 { return c.client.MkdirAll(path) }

func copyRemoteFile(ctx context.Context, srcClient, dstClient remoteCopyClient, srcPath, dstPath string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	srcInfo, err := srcClient.Stat(srcPath)
	if err != nil {
		return err
	}
	src, err := srcClient.Open(srcPath)
	if err != nil {
		return err
	}
	defer func() { _ = src.Close() }()
	dst, err := dstClient.Create(dstPath)
	if err != nil {
		return err
	}

	// 客户端启用了并发写，出错时目标文件可能比成功写入的部分更长（中间留空洞）。
	// 粘贴失败必须把半成品删掉：留下一个同名、长度看似正确、内容却有空洞的文件，
	// 比直接报错危险得多。
	committed := false
	defer func() {
		_ = dst.Close()
		if !committed {
			if err := dstClient.Remove(dstPath); err != nil && !os.IsNotExist(err) {
				logger.Default().Warn("cleanup partial remote copy", zap.String("path", dstPath), zap.Error(err))
			}
		}
	}()

	// 不能用 io.Copy：它会选中 src.WriteTo(dst)，读腿并发、写腿却是一个包一次往返。
	// Relay 两条腿各自流水线。
	if _, err := sftpio.Relay(dst, src); err != nil {
		return err
	}
	if err := dst.Close(); err != nil {
		return err
	}
	// 复核落盘字节数：上游 ReadFrom/WriteTo 会吞掉最后一片的写入错误，
	// 详见 sftp.go 的 verifyRemoteSize。
	dstInfo, err := dstClient.Stat(dstPath)
	if err != nil {
		return err
	}
	if dstInfo.Size() != srcInfo.Size() {
		return fmt.Errorf("复制远程文件大小校验失败：期望 %d 字节，实际写入 %d 字节", srcInfo.Size(), dstInfo.Size())
	}

	_ = dstClient.Chmod(dstPath, srcInfo.Mode())
	committed = true
	return nil
}

// copyRemoteDir 并发复制一棵目录树（runTreeTasks）：每个目录在列出其子项之前建好、只建一次
// （MkdirAll，目标里已有的目录沿用），文件各自交给 copyRemoteFile，最多 transfer.Workers 个同时
// 在复制。第一个失败的条目取消其余复制并作为返回值。
func copyRemoteDir(ctx context.Context, srcClient, dstClient remoteCopyClient, srcDir, dstDir string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err := dstClient.MkdirAll(dstDir); err != nil {
		return err
	}
	if info, err := srcClient.Stat(srcDir); err == nil {
		_ = dstClient.Chmod(dstDir, info.Mode())
	}
	return runTreeTasks(ctx, copyTreeDir(srcClient, dstClient, srcDir, dstDir))
}

// copyTreeDir 列出 srcDir（对应的 dstDir 已建好）：子目录建好后在同一任务里接着列它，文件各派一个复制任务。
func copyTreeDir(srcClient, dstClient remoteCopyClient, srcDir, dstDir string) treeTask {
	return func(ctx context.Context, spawn func(treeTask)) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		entries, err := srcClient.ReadDir(srcDir)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			srcPath := pathpkg.Join(srcDir, entry.Name())
			dstPath := pathpkg.Join(dstDir, entry.Name())
			if !entry.IsDir() {
				spawn(func(ctx context.Context, _ func(treeTask)) error {
					return copyRemoteFile(ctx, srcClient, dstClient, srcPath, dstPath)
				})
				continue
			}
			spawn(func(ctx context.Context, spawn func(treeTask)) error {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if err := dstClient.MkdirAll(dstPath); err != nil {
					return err
				}
				// 条目是目录本身（ReadDir 不跟随符号链接），它的属性就是 Stat 会给出的，省一次往返。
				_ = dstClient.Chmod(dstPath, entry.Mode())
				return copyTreeDir(srcClient, dstClient, srcPath, dstPath)(ctx, spawn)
			})
		}
		return nil
	}
}

// countRemoteDir 递归统计目录下条目数与总大小。
// ctx 取消或累计 count 超过 limit (>0) 时提前返回，truncated=true 表示结果是下界。
func countRemoteDir(ctx context.Context, client interface {
	ReadDir(string) ([]os.FileInfo, error)
}, dir string, limit int64) (int64, int64, bool, error) {
	if ctx.Err() != nil {
		// ctx 取消视为截断，吞掉 err 并返回部分结果让调用方据 truncated 标注。
		return 0, 0, true, nil //nolint:nilerr
	}
	entries, err := client.ReadDir(dir)
	if err != nil {
		return 0, 0, false, err
	}
	var count int64
	var size int64
	for _, entry := range entries {
		if ctx.Err() != nil {
			return count, size, true, nil //nolint:nilerr
		}
		count++
		fullPath := pathpkg.Join(dir, entry.Name())
		if entry.IsDir() {
			var remaining int64
			if limit > 0 {
				remaining = limit - count
				if remaining <= 0 {
					return count, size, true, nil
				}
			}
			childCount, childSize, childTruncated, err := countRemoteDir(ctx, client, fullPath, remaining)
			if err != nil {
				return count, size, false, err
			}
			count += childCount
			size += childSize
			if childTruncated {
				return count, size, true, nil
			}
		} else {
			size += entry.Size()
		}
		if limit > 0 && count >= limit {
			return count, size, true, nil
		}
	}
	return count, size, false, nil
}
