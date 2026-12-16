package localfs_svc

import (
	"fmt"
	"os"
	"os/exec"
	stdpath "path"
	"runtime"
	"strings"

	"github.com/opskat/opskat/internal/pkg/executil"
)

// buildOpenCommand 构造「用默认程序打开」的平台命令（纯函数，便于跨平台单测）。
// Windows 选用 rundll32 url.dll,FileProtocolHandler：与 exec.Command 统一，
// 经 executil.HideConsoleWindow 抑制控制台闪窗，且不阻塞等待目标程序退出。
func buildOpenCommand(goos, targetPath string) (string, []string) {
	switch goos {
	case "darwin":
		return "open", []string{targetPath}
	case "windows":
		return "rundll32", []string{"url.dll,FileProtocolHandler", normalizeWindowsPath(targetPath)}
	default:
		return "xdg-open", []string{targetPath}
	}
}

// buildRevealCommand 构造「在访达/资源管理器中显示」的平台命令（纯函数，便于跨平台单测）。
func buildRevealCommand(goos, targetPath string) (string, []string) {
	switch goos {
	case "darwin":
		return "open", []string{"-R", targetPath}
	case "windows":
		return "explorer", []string{"/select," + normalizeWindowsPath(targetPath)}
	default:
		return "xdg-open", []string{stdpath.Dir(targetPath)}
	}
}

func normalizeWindowsPath(p string) string {
	return strings.ReplaceAll(p, "/", `\`)
}

// OpenDefault 用系统默认程序打开指定路径；命令启动后立即返回，启动失败时报错。
func (s *Service) OpenDefault(targetPath string) error {
	if _, err := os.Lstat(targetPath); err != nil {
		return fmt.Errorf("打开目标失败: %w", err)
	}
	name, args := buildOpenCommand(runtime.GOOS, targetPath)
	return startDetachedCommand(name, args)
}

// Reveal 在系统文件管理器（访达/资源管理器）中显示指定路径；命令启动后立即返回，启动失败时报错。
func (s *Service) Reveal(targetPath string) error {
	if _, err := os.Lstat(targetPath); err != nil {
		return fmt.Errorf("显示目标失败: %w", err)
	}
	name, args := buildRevealCommand(runtime.GOOS, targetPath)
	return startDetachedCommand(name, args)
}

func startDetachedCommand(name string, args []string) error {
	cmd := exec.Command(name, args...) //nolint:gosec
	executil.HideConsoleWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("启动系统命令失败: %w", err)
	}
	// 后台回收子进程，避免 Unix 僵尸进程，同时不阻塞调用方。
	go func() {
		_ = cmd.Wait()
	}()
	return nil
}
