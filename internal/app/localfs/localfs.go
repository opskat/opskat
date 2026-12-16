// Package localfs 实现 localfs binder：本机文件浏览与操作。
package localfs

import (
	"context"
	"fmt"
	"time"

	"github.com/opskat/opskat/internal/service/localfs_svc"
)

// LocalFS binder：本机文件系统。
type LocalFS struct {
	appCtx  context.Context
	ctx     context.Context
	service *localfs_svc.Service
}

// New 构造 localfs binder。
func New(appCtx context.Context) *LocalFS {
	return &LocalFS{appCtx: appCtx, service: localfs_svc.New()}
}

// Startup 保存 Wails ctx。
func (l *LocalFS) Startup(ctx context.Context) { l.ctx = ctx }

// Cleanup 占位。
func (l *LocalFS) Cleanup() {}

func requireAbsPath(p string) error {
	if p == "" || !isAcceptedPath(p) {
		return fmt.Errorf("invalid local path %q: must be absolute", p)
	}
	return nil
}

// ListDir 列出本机目录内容。
func (l *LocalFS) ListDir(dirPath string) ([]localfs_svc.FileEntry, error) {
	if err := requireAbsPath(dirPath); err != nil {
		return nil, err
	}
	return l.service.ListDir(dirPath)
}

// Mkdir 新建文件夹。
func (l *LocalFS) Mkdir(path string) error {
	if err := requireAbsPath(path); err != nil {
		return err
	}
	return l.service.Mkdir(path)
}

// CreateFile 新建空文件。
func (l *LocalFS) CreateFile(path string) error {
	if err := requireAbsPath(path); err != nil {
		return err
	}
	return l.service.CreateFile(path)
}

// Rename 重命名或移动路径；目标已存在时保持原名并报错。
func (l *LocalFS) Rename(oldPath, newPath string) error {
	if err := requireAbsPath(oldPath); err != nil {
		return err
	}
	if err := requireAbsPath(newPath); err != nil {
		return err
	}
	return l.service.Rename(oldPath, newPath)
}

// Copy 复制文件或文件夹。
func (l *LocalFS) Copy(srcPath, dstPath string) error {
	if err := requireAbsPath(srcPath); err != nil {
		return err
	}
	if err := requireAbsPath(dstPath); err != nil {
		return err
	}
	return l.service.Copy(srcPath, dstPath)
}

// Move 移动文件或文件夹。
func (l *LocalFS) Move(srcPath, dstPath string) error {
	if err := requireAbsPath(srcPath); err != nil {
		return err
	}
	if err := requireAbsPath(dstPath); err != nil {
		return err
	}
	return l.service.Move(srcPath, dstPath)
}

// StatTargets 检查一组本机目标路径是否已被占用。非绝对路径逐项记 Error，不当空位。
func (l *LocalFS) StatTargets(paths []string) ([]localfs_svc.TargetStat, error) {
	result := make([]localfs_svc.TargetStat, 0, len(paths))
	for _, p := range paths {
		if err := requireAbsPath(p); err != nil {
			result = append(result, localfs_svc.TargetStat{Path: p, Error: err.Error()})
			continue
		}
		stats, err := l.service.StatTargets([]string{p})
		if err != nil {
			return nil, err
		}
		result = append(result, stats...)
	}
	return result, nil
}

// ApplyPermissions 修改本机路径的权限与属主/属组。
func (l *LocalFS) ApplyPermissions(req localfs_svc.PermissionApplyRequest) error {
	if err := requireAbsPath(req.Path); err != nil {
		return err
	}
	return l.service.ApplyPermissions(req)
}

// Properties 获取本机文件/目录属性；目录递归统计有 5s 超时保护，超时返回近似值并置 truncated。
func (l *LocalFS) Properties(path string) (localfs_svc.FileProperties, error) {
	if err := requireAbsPath(path); err != nil {
		return localfs_svc.FileProperties{}, err
	}
	base := l.ctx
	if base == nil {
		base = l.appCtx
	}
	if base == nil {
		base = context.Background()
	}
	ctx, cancel := context.WithTimeout(base, 5*time.Second)
	defer cancel()
	return l.service.Properties(ctx, path)
}

// Capabilities 返回本机能力（是否支持修改权限）。
func (l *LocalFS) Capabilities() localfs_svc.Capabilities {
	return l.service.Capabilities()
}

// HomeDir 返回本机用户主目录；供前端文件传输标签页确定起始目录与「主目录」按钮。
func (l *LocalFS) HomeDir() (string, error) {
	return l.service.HomeDir()
}

// Trash 将一组本机路径移入系统废纸篓/回收站，逐项返回结果；单项失败不中断其它项。
func (l *LocalFS) Trash(paths []string) []localfs_svc.TrashItemResult {
	results := make([]localfs_svc.TrashItemResult, 0, len(paths))
	for _, p := range paths {
		if err := requireAbsPath(p); err != nil {
			results = append(results, localfs_svc.TrashItemResult{Path: p, Error: err.Error()})
			continue
		}
		results = append(results, l.service.Trash([]string{p})...)
	}
	return results
}

// OpenDefault 用系统默认程序打开本机路径。
func (l *LocalFS) OpenDefault(path string) error {
	if err := requireAbsPath(path); err != nil {
		return err
	}
	return l.service.OpenDefault(path)
}

// Reveal 在访达/资源管理器中显示本机路径。
func (l *LocalFS) Reveal(path string) error {
	if err := requireAbsPath(path); err != nil {
		return err
	}
	return l.service.Reveal(path)
}
