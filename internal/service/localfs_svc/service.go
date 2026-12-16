// Package localfs_svc 实现本机文件浏览与文件操作业务逻辑。
package localfs_svc

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Service 提供本机文件系统操作。
type Service struct{}

// New 构造本机文件服务。
func New() *Service { return &Service{} }

// FileEntry 是目录中的一项，字段形状与 sftp_svc.FileEntry 一致以便前端复用。
type FileEntry struct {
	Name    string `json:"name"`
	Size    int64  `json:"size"`
	IsDir   bool   `json:"isDir"`
	ModTime int64  `json:"modTime"` // Unix 时间戳（秒）
}

// TargetStat 报告目标路径是否已被占用，形状与 sftp_svc.TargetStat 一致。
// Error 非空表示无法判断是否存在，这种目标绝不能写入。
type TargetStat struct {
	Path         string `json:"path"`
	Exists       bool   `json:"exists"`
	IsDir        bool   `json:"isDir"`
	Size         int64  `json:"size"`
	ModTime      int64  `json:"modTime"`
	KeepBothPath string `json:"keepBothPath,omitempty"`
	Error        string `json:"error,omitempty"`
}

// FileProperties 是属性对话框展示的元数据，形状与 sftp_svc.FileProperties 一致。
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
	Truncated  bool   `json:"truncated,omitempty"`
}

// PermissionApplyRequest 与 sftp_svc.PermissionApplyRequest 一致。
type PermissionApplyRequest struct {
	Path            string `json:"path"`
	Mode            string `json:"mode"`
	Owner           string `json:"owner"`
	Group           string `json:"group"`
	Recursive       bool   `json:"recursive"`
	RecursiveTarget string `json:"recursiveTarget"` // "all" | "files" | "dirs"
}

// Capabilities 告诉前端当前平台支持哪些本机能力。
type Capabilities struct {
	Permissions bool `json:"permissions"`
}

var (
	modePattern  = regexp.MustCompile(`^[0-7]{3,4}$`)
	ownerPattern = regexp.MustCompile(`^[A-Za-z0-9_.-]+$`)
)

// Capabilities 返回当前平台能力。
func (s *Service) Capabilities() Capabilities {
	return Capabilities{Permissions: permissionsSupported()}
}

// HomeDir 返回当前用户主目录；无法确定时照实上抛错误。
func (s *Service) HomeDir() (string, error) {
	return os.UserHomeDir()
}

// ListDir 列出目录内容：目录在前、文件在后，各自按名称排序。
// Windows 根层（传入 `\` 或 `/`）列出各盘符。
func (s *Service) ListDir(dirPath string) ([]FileEntry, error) {
	if entries, ok, err := listPlatformRoots(dirPath); ok || err != nil {
		return entries, err
	}
	dirEntries, err := os.ReadDir(dirPath)
	if err != nil {
		return nil, fmt.Errorf("读取本地目录失败: %w", err)
	}
	dirs := make([]FileEntry, 0, len(dirEntries))
	files := make([]FileEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		fullPath := filepath.Join(dirPath, de.Name())
		info, err := de.Info()
		if err != nil {
			return nil, fmt.Errorf("读取 %s 信息失败: %w", fullPath, err)
		}
		isDir := info.IsDir()
		size := info.Size()
		modTime := info.ModTime().Unix()
		// 符号链接按目标类型展示（与远程目录一致）；悬空链接沿用链接自身信息。
		if info.Mode()&os.ModeSymlink != 0 {
			if targetInfo, statErr := os.Stat(fullPath); statErr == nil {
				isDir = targetInfo.IsDir()
				size = targetInfo.Size()
				modTime = targetInfo.ModTime().Unix()
			}
		}
		entry := FileEntry{
			Name:    de.Name(),
			Size:    size,
			IsDir:   isDir,
			ModTime: modTime,
		}
		if isDir {
			dirs = append(dirs, entry)
		} else {
			files = append(files, entry)
		}
	}
	return append(dirs, files...), nil
}

// Mkdir 创建目录，已存在时由系统报错。
func (s *Service) Mkdir(path string) error {
	if err := os.Mkdir(path, 0o755); err != nil {
		return fmt.Errorf("新建文件夹失败: %w", err)
	}
	return nil
}

// CreateFile 创建空文件；目标已存在时失败，不覆盖已有内容。
func (s *Service) CreateFile(path string) error {
	file, err := os.OpenFile(filepath.Clean(path), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return fmt.Errorf("新建文件失败: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("新建文件失败: %w", err)
	}
	return nil
}

// Rename 重命名或移动路径；目标已存在时报错并保持原名与原内容。
func (s *Service) Rename(oldPath, newPath string) error {
	if newInfo, err := os.Lstat(newPath); err == nil {
		oldInfo, oldErr := os.Lstat(oldPath)
		// 大小写不敏感文件系统上，仅修改大小写时 newPath 与 oldPath 指向同一文件，应允许继续改名。
		if oldErr != nil || !os.SameFile(oldInfo, newInfo) || sameLocalPath(oldPath, newPath) {
			return fmt.Errorf("目标已存在: %s", newPath)
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("检查目标 %s 失败: %w", newPath, err)
	}
	if err := os.Rename(oldPath, newPath); err != nil {
		return fmt.Errorf("重命名失败: %w", err)
	}
	return nil
}

// Copy 复制文件、目录或符号链接到目标路径，目标与源相同或把目录复制进自身子树时报错。
func (s *Service) Copy(srcPath, dstPath string) error {
	srcInfo, err := os.Lstat(srcPath)
	if err != nil {
		return fmt.Errorf("读取源路径失败: %w", err)
	}
	if srcInfo.IsDir() {
		if isSameOrSubpath(srcPath, dstPath) {
			return fmt.Errorf("不能把目录复制到自身或其子目录: %s", dstPath)
		}
	} else if sameLocalPath(srcPath, dstPath) {
		return fmt.Errorf("源路径与目标路径相同: %s", srcPath)
	}
	if err := copyPath(srcPath, dstPath); err != nil {
		return fmt.Errorf("复制失败: %w", err)
	}
	return nil
}

// Move 移动文件或目录；跨卷时退化为复制后删除源。目标与源相同或把目录移入自身子树时报错。
func (s *Service) Move(srcPath, dstPath string) error {
	if sameLocalPath(srcPath, dstPath) {
		return fmt.Errorf("源路径与目标路径相同: %s", srcPath)
	}
	if srcInfo, err := os.Lstat(srcPath); err == nil && srcInfo.IsDir() && isSameOrSubpath(srcPath, dstPath) {
		return fmt.Errorf("不能把目录移动到自身或其子目录: %s", dstPath)
	}
	err := os.Rename(srcPath, dstPath)
	if err == nil {
		return nil
	}
	if !isCrossDeviceError(err) {
		return fmt.Errorf("移动失败: %w", err)
	}
	if err := copyPath(srcPath, dstPath); err != nil {
		return fmt.Errorf("移动失败: %w", err)
	}
	if err := os.RemoveAll(srcPath); err != nil {
		return fmt.Errorf("移动后删除源失败: %w", err)
	}
	return nil
}

func sameLocalPath(a, b string) bool {
	absA, errA := filepath.Abs(a)
	absB, errB := filepath.Abs(b)
	if errA != nil || errB != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return absA == absB
}

func isSameOrSubpath(parent, child string) bool {
	parentAbs, err := filepath.Abs(parent)
	if err != nil {
		return false
	}
	childAbs, err := filepath.Abs(child)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(parentAbs, childAbs)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func copyPath(srcPath, dstPath string) error {
	srcInfo, err := os.Lstat(srcPath)
	if err != nil {
		return err
	}
	if srcInfo.Mode()&os.ModeSymlink != 0 {
		target, err := os.Readlink(srcPath)
		if err != nil {
			return err
		}
		if err := os.Remove(dstPath); err != nil && !os.IsNotExist(err) {
			return err
		}
		return os.Symlink(target, dstPath)
	}
	if srcInfo.IsDir() {
		// 先确保属主可写，复制完所有子项后再用 Chmod 还原源目录权限（避免只读目录 0555 复制子项失败）。
		if err := os.MkdirAll(dstPath, srcInfo.Mode().Perm()|0o700); err != nil {
			return err
		}
		entries, err := os.ReadDir(srcPath)
		if err != nil {
			return err
		}
		for _, entry := range entries {
			if err := copyPath(filepath.Join(srcPath, entry.Name()), filepath.Join(dstPath, entry.Name())); err != nil {
				return err
			}
		}
		return os.Chmod(dstPath, srcInfo.Mode())
	}

	in, err := os.Open(filepath.Clean(srcPath))
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()
	out, err := os.OpenFile(filepath.Clean(dstPath), os.O_CREATE|os.O_WRONLY|os.O_TRUNC, srcInfo.Mode().Perm())
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		_ = out.Close()
		if !committed {
			_ = os.Remove(dstPath)
		}
	}()
	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := os.Chmod(dstPath, srcInfo.Mode()); err != nil {
		return err
	}
	committed = true
	return nil
}

// StatTargets 检查一组目标路径是否已被占用。只有 not-exist 算空位；
// 其它 stat 失败写在每项的 Error 上，绝不当成空位。
func (s *Service) StatTargets(paths []string) ([]TargetStat, error) {
	result := make([]TargetStat, 0, len(paths))
	for _, p := range paths {
		result = append(result, statTarget(os.Stat, p))
	}
	return result, nil
}

func statTarget(stat func(string) (os.FileInfo, error), p string) TargetStat {
	target := TargetStat{Path: p}
	info, err := stat(p)
	if err != nil {
		if !os.IsNotExist(err) {
			target.Error = err.Error()
		}
		return target
	}
	target.Exists = true
	target.IsDir = info.IsDir()
	target.Size = info.Size()
	target.ModTime = info.ModTime().Unix()
	keepBoth, err := keepBothPath(stat, p)
	if err != nil {
		target.Error = err.Error()
		return target
	}
	target.KeepBothPath = keepBoth
	return target
}

// keepBothPath 返回第一个空闲的 _copy / _copy2 ... 同级名称。
// 只有 not-exist 算空闲：检查失败的名字可能已被占用，不能当作「保留两者」目标。
func keepBothPath(stat func(string) (os.FileInfo, error), desired string) (string, error) {
	dir := filepath.Dir(desired)
	base := filepath.Base(desired)
	ext := filepath.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	for i := 0; i < 10000; i++ {
		suffix := "_copy"
		if i > 0 {
			suffix = fmt.Sprintf("_copy%d", i+1)
		}
		candidate := filepath.Join(dir, stem+suffix+ext)
		_, err := stat(candidate)
		if os.IsNotExist(err) {
			return candidate, nil
		}
		if err != nil {
			return "", fmt.Errorf("check %s: %w", candidate, err)
		}
	}
	return "", fmt.Errorf("cannot find available copy name for %s", desired)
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

func parseModeString(mode string) (os.FileMode, error) {
	raw, err := strconv.ParseUint(mode, 8, 32)
	if err != nil {
		return 0, err
	}
	result := os.FileMode(raw & 0o777)
	if raw&0o4000 != 0 {
		result |= os.ModeSetuid
	}
	if raw&0o2000 != 0 {
		result |= os.ModeSetgid
	}
	if raw&0o1000 != 0 {
		result |= os.ModeSticky
	}
	return result, nil
}

func specialBitsFromMode(mode os.FileMode) uint32 {
	var bits uint32
	if mode&os.ModeSetuid != 0 {
		bits |= 0o4000
	}
	if mode&os.ModeSetgid != 0 {
		bits |= 0o2000
	}
	if mode&os.ModeSticky != 0 {
		bits |= 0o1000
	}
	return bits
}
