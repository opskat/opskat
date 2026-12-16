//go:build !windows

package localfs_svc

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type freedesktopEnv struct {
	xdgDataHome string
	uid         int
	now         func() time.Time
	statDev     func(path string) (uint64, error)
}

func defaultFreedesktopEnv() (freedesktopEnv, error) {
	xdg := os.Getenv("XDG_DATA_HOME")
	if xdg == "" || !filepath.IsAbs(xdg) {
		home, err := os.UserHomeDir()
		if err != nil {
			return freedesktopEnv{}, fmt.Errorf("获取用户主目录失败: %w", err)
		}
		xdg = filepath.Join(home, ".local", "share")
	}
	return freedesktopEnv{
		xdgDataHome: xdg,
		uid:         os.Getuid(),
		now:         time.Now,
		statDev:     statDeviceID,
	}, nil
}

func statDeviceID(p string) (uint64, error) {
	info, err := os.Lstat(p)
	if err != nil {
		return 0, err
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st == nil {
		return 0, fmt.Errorf("无法读取设备号: %s", p)
	}
	return uint64(st.Dev), nil
}

func trashFreedesktop(path string) (string, error) {
	env, err := defaultFreedesktopEnv()
	if err != nil {
		return "", err
	}
	return trashFreedesktopWithEnv(path, env)
}

func trashFreedesktopWithEnv(path string, env freedesktopEnv) (string, error) {
	absPath, err := filepath.Abs(path)
	if err != nil {
		return "", fmt.Errorf("解析路径失败: %w", err)
	}
	absPath = filepath.Clean(absPath)

	if _, err := os.Lstat(absPath); err != nil {
		return "", fmt.Errorf("读取目标失败: %w", err)
	}
	srcDev, err := env.statDev(absPath)
	if err != nil {
		return "", fmt.Errorf("读取目标所在卷失败: %w", err)
	}

	homeTrashDir := filepath.Join(env.xdgDataHome, "Trash")
	homeDev, err := existingAncestorDev(homeTrashDir, env.statDev)
	if err != nil {
		return "", fmt.Errorf("检查主废纸篓目录失败: %w", err)
	}

	var trashDir string
	var infoRelOrAbsPath string
	if srcDev == homeDev {
		trashDir = homeTrashDir
		infoRelOrAbsPath = absPath
	} else {
		topdir := findMountTopDir(absPath, srcDev, env.statDev)
		resolved, resolveErr := resolveTopdirTrash(topdir, env.uid)
		if resolveErr != nil {
			return "", resolveErr
		}
		trashDir = resolved
		rel, relErr := filepath.Rel(topdir, absPath)
		if relErr != nil {
			return "", fmt.Errorf("计算相对卷路径失败: %w", relErr)
		}
		infoRelOrAbsPath = filepath.ToSlash(rel)
	}

	filesDir := filepath.Join(trashDir, "files")
	infoDir := filepath.Join(trashDir, "info")
	if err := os.MkdirAll(filesDir, 0o700); err != nil {
		return "", fmt.Errorf("创建废纸篓 files 目录失败: %w", err)
	}
	if err := os.MkdirAll(infoDir, 0o700); err != nil {
		return "", fmt.Errorf("创建废纸篓 info 目录失败: %w", err)
	}

	base := filepath.Base(absPath)
	infoBody := fmt.Sprintf("[Trash Info]\nPath=%s\nDeletionDate=%s\n",
		encodeTrashPath(infoRelOrAbsPath),
		env.now().Local().Format("2006-01-02T15:04:05"),
	)

	// 原子占位 info/<name>.trashinfo，避免并发或同名覆盖；同名追加 .2 / .3 序号。
	var candidate string
	var infoPath string
	var dstPath string
	for i := 1; ; i++ {
		if i == 1 {
			candidate = base
		} else {
			candidate = fmt.Sprintf("%s.%d", base, i)
		}
		dstPath = filepath.Join(filesDir, candidate)
		infoPath = filepath.Join(infoDir, candidate+".trashinfo")

		if _, err := os.Lstat(dstPath); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			return "", fmt.Errorf("检查废纸篓目标失败: %w", err)
		}

		f, err := os.OpenFile(filepath.Clean(infoPath), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if err != nil {
			if errors.Is(err, os.ErrExist) {
				continue
			}
			return "", fmt.Errorf("写入废纸篓元数据失败: %w", err)
		}
		_, writeErr := f.WriteString(infoBody)
		closeErr := f.Close()
		if writeErr != nil {
			_ = os.Remove(infoPath)
			return "", fmt.Errorf("写入废纸篓元数据失败: %w", writeErr)
		}
		if closeErr != nil {
			_ = os.Remove(infoPath)
			return "", fmt.Errorf("写入废纸篓元数据失败: %w", closeErr)
		}
		break
	}

	if err := os.Rename(absPath, dstPath); err != nil {
		// 仅清理刚创建的元数据文件，绝不删除原文件。
		_ = os.Remove(infoPath)
		return "", fmt.Errorf("移入废纸篓失败: %w", err)
	}
	return dstPath, nil
}

func existingAncestorDev(p string, statDev func(string) (uint64, error)) (uint64, error) {
	cur := filepath.Clean(p)
	for {
		dev, err := statDev(cur)
		if err == nil {
			return dev, nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return 0, err
		}
		cur = parent
	}
}

func findMountTopDir(absPath string, srcDev uint64, statDev func(string) (uint64, error)) string {
	cur := filepath.Dir(absPath)
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return cur
		}
		parentDev, err := statDev(parent)
		if err != nil || parentDev != srcDev {
			return cur
		}
		cur = parent
	}
}

// resolveTopdirTrash 按 freedesktop Trash spec 查找非主卷废纸篓：
// 方法 1：$topdir/.Trash/$uid（.Trash 必须存在、带 sticky 位、非符号链接）；
// 方法 2：$topdir/.Trash-$uid（若不存在则尝试创建）。
func resolveTopdirTrash(topdir string, uid int) (string, error) {
	uidStr := strconv.Itoa(uid)

	sharedTrash := filepath.Join(topdir, ".Trash")
	if info, err := os.Lstat(sharedTrash); err == nil {
		if info.Mode()&os.ModeSymlink == 0 && info.IsDir() && info.Mode()&os.ModeSticky != 0 {
			candidate := filepath.Join(sharedTrash, uidStr)
			if err := os.MkdirAll(candidate, 0o700); err == nil {
				return candidate, nil
			}
		}
	}

	userTrash := filepath.Join(topdir, ".Trash-"+uidStr)
	if info, err := os.Lstat(userTrash); err == nil {
		if info.Mode()&os.ModeSymlink == 0 && info.IsDir() {
			return userTrash, nil
		}
		return "", fmt.Errorf("卷 %s 的废纸篓路径不可用: %s", topdir, userTrash)
	} else if !os.IsNotExist(err) {
		return "", fmt.Errorf("检查卷 %s 废纸篓失败: %w", topdir, err)
	}

	if err := os.Mkdir(userTrash, 0o700); err != nil {
		return "", fmt.Errorf("卷 %s 不支持废纸篓: %w", topdir, err)
	}
	return userTrash, nil
}

// encodeTrashPath 按 freedesktop Trash spec（RFC 2396）对路径做百分号编码，保留 '/' 与非保留字符。
func encodeTrashPath(p string) string {
	var b strings.Builder
	b.Grow(len(p))
	for i := 0; i < len(p); i++ {
		c := p[i]
		if (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '-' || c == '.' || c == '_' || c == '~' || c == '/' {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}
