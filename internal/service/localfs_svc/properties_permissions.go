package localfs_svc

import (
	"context"
	"fmt"
	"io/fs"
	"os"
	"os/user"
	"path/filepath"
	"strconv"
)

// 目录递归统计上限：超过上限或 ctx 取消时提前返回，Truncated 标记结果为下界。
const localDirCountLimit = 50000

// Properties 返回本机路径的属性；目录会递归统计项数与总大小。
func (s *Service) Properties(ctx context.Context, path string) (FileProperties, error) {
	info, err := os.Stat(path)
	if err != nil {
		return FileProperties{}, fmt.Errorf("读取本地路径属性失败: %w", err)
	}
	props := FileProperties{
		Path:    path,
		Name:    info.Name(),
		Size:    info.Size(),
		IsDir:   info.IsDir(),
		ModTime: info.ModTime().Unix(),
		Mode:    fmt.Sprintf("%04o", uint32(info.Mode().Perm())|specialBitsFromMode(info.Mode())),
	}
	props.UID, props.GID = ownershipFromInfo(info)
	if info.IsDir() {
		children, size, truncated, err := countLocalDir(ctx, path, localDirCountLimit)
		if err != nil {
			return FileProperties{}, err
		}
		props.ChildCount = children
		props.Size = size
		props.Truncated = truncated
	}
	return props, nil
}

func contextDone(ctx context.Context) bool {
	return ctx != nil && ctx.Err() != nil
}

func countLocalDir(ctx context.Context, dir string, limit int64) (int64, int64, bool, error) {
	if contextDone(ctx) {
		return 0, 0, true, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, 0, false, fmt.Errorf("读取本地目录 %s 失败: %w", dir, err)
	}
	var count int64
	var size int64
	for _, entry := range entries {
		if contextDone(ctx) {
			return count, size, true, nil
		}
		count++
		fullPath := filepath.Join(dir, entry.Name())
		if entry.IsDir() {
			var remaining int64
			if limit > 0 {
				remaining = limit - count
				if remaining <= 0 {
					return count, size, true, nil
				}
			}
			childCount, childSize, childTruncated, err := countLocalDir(ctx, fullPath, remaining)
			if err != nil {
				return count, size, false, err
			}
			count += childCount
			size += childSize
			if childTruncated {
				return count, size, true, nil
			}
		} else {
			info, err := entry.Info()
			if err != nil {
				return count, size, false, fmt.Errorf("读取 %s 信息失败: %w", fullPath, err)
			}
			size += info.Size()
		}
		if limit > 0 && count >= limit {
			return count, size, true, nil
		}
	}
	return count, size, false, nil
}

// ApplyPermissions 修改本机路径的权限与属主/属组；失败照实返回错误。
func (s *Service) ApplyPermissions(req PermissionApplyRequest) error {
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
	if !permissionsSupported() {
		return fmt.Errorf("当前平台不支持修改权限")
	}

	var mode os.FileMode
	if req.Mode != "" {
		parsed, err := parseModeString(req.Mode)
		if err != nil {
			return fmt.Errorf("invalid mode %q: %w", req.Mode, err)
		}
		mode = parsed
	}
	uid, gid := -1, -1
	if req.Owner != "" {
		resolved, err := resolveUID(req.Owner)
		if err != nil {
			return err
		}
		uid = resolved
	}
	if req.Group != "" {
		resolved, err := resolveGID(req.Group)
		if err != nil {
			return err
		}
		gid = resolved
	}

	apply := func(p string) error {
		if req.Mode != "" {
			if err := os.Chmod(p, mode); err != nil {
				return fmt.Errorf("修改 %s 权限失败: %w", p, err)
			}
		}
		if uid != -1 || gid != -1 {
			if err := os.Chown(p, uid, gid); err != nil {
				return fmt.Errorf("修改 %s 属主/属组失败: %w", p, err)
			}
		}
		return nil
	}

	if !req.Recursive {
		if _, err := os.Stat(req.Path); err != nil {
			return fmt.Errorf("读取 %s 失败: %w", req.Path, err)
		}
		return apply(req.Path)
	}

	target := req.RecursiveTarget
	if target == "" {
		target = "all"
	}
	return filepath.WalkDir(req.Path, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		switch target {
		case "files":
			if d.IsDir() {
				return nil
			}
		case "dirs":
			if !d.IsDir() {
				return nil
			}
		}
		return apply(p)
	})
}

func resolveUID(value string) (int, error) {
	if n, err := strconv.Atoi(value); err == nil && n >= 0 {
		return n, nil
	}
	u, err := user.Lookup(value)
	if err != nil {
		return 0, fmt.Errorf("查找用户 %q 失败: %w", value, err)
	}
	id, err := strconv.Atoi(u.Uid)
	if err != nil {
		return 0, fmt.Errorf("解析用户 %q 的 uid 失败: %w", value, err)
	}
	return id, nil
}

func resolveGID(value string) (int, error) {
	if n, err := strconv.Atoi(value); err == nil && n >= 0 {
		return n, nil
	}
	g, err := user.LookupGroup(value)
	if err != nil {
		return 0, fmt.Errorf("查找用户组 %q 失败: %w", value, err)
	}
	id, err := strconv.Atoi(g.Gid)
	if err != nil {
		return 0, fmt.Errorf("解析用户组 %q 的 gid 失败: %w", value, err)
	}
	return id, nil
}
