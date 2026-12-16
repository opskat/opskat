//go:build windows

package localfs_svc

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	coinitApartmentThreaded = 0x2
	coinitDisableOLE1DDE    = 0x4
	clsctxAll               = 0x17

	fofSilent           = 0x0004
	fofNoConfirmation   = 0x0010
	fofAllowUndo        = 0x0040
	fofNoErrorUI        = 0x0400
	fofxNoSkipJunctions = 0x00010000
	fofxRecycleOnDelete = 0x00080000 // Windows 8+：无法移入回收站时直接失败，不回退为永久删除
	fofxEarlyFailure    = 0x00100000
)

var (
	ole32DLL   = windows.NewLazySystemDLL("ole32.dll")
	shell32DLL = windows.NewLazySystemDLL("shell32.dll")

	procCoInitializeEx              = ole32DLL.NewProc("CoInitializeEx")
	procCoUninitialize              = ole32DLL.NewProc("CoUninitialize")
	procCoCreateInstance            = ole32DLL.NewProc("CoCreateInstance")
	procSHCreateItemFromParsingName = shell32DLL.NewProc("SHCreateItemFromParsingName")

	clsidFileOperation = windows.GUID{
		Data1: 0x3ad05575,
		Data2: 0x8857,
		Data3: 0x4850,
		Data4: [8]byte{0x92, 0x77, 0x11, 0xb8, 0x5b, 0xdb, 0x8e, 0x09},
	}
	iidIFileOperation = windows.GUID{
		Data1: 0x947aab5f,
		Data2: 0x0a5c,
		Data3: 0x4c13,
		Data4: [8]byte{0xb4, 0xd6, 0x4b, 0xf7, 0x83, 0x6f, 0xc9, 0xf8},
	}
	iidIShellItem = windows.GUID{
		Data1: 0x43826d1e,
		Data2: 0xe718,
		Data3: 0x42ee,
		Data4: [8]byte{0xbc, 0x55, 0xa1, 0xe2, 0x61, 0xc3, 0x7b, 0xfe},
	}
)

type iFileOperation struct {
	vtbl *iFileOperationVtbl
}

type iFileOperationVtbl struct {
	QueryInterface          uintptr
	AddRef                  uintptr
	Release                 uintptr
	Advise                  uintptr
	Unadvise                uintptr
	SetOperationFlags       uintptr
	SetProgressMessage      uintptr
	SetProgressDialog       uintptr
	SetProperties           uintptr
	SetOwnerWindow          uintptr
	ApplyPropertiesToItem   uintptr
	ApplyPropertiesToItems  uintptr
	RenameItem              uintptr
	RenameItems             uintptr
	MoveItem                uintptr
	MoveItems               uintptr
	CopyItem                uintptr
	CopyItems               uintptr
	DeleteItem              uintptr
	DeleteItems             uintptr
	NewItem                 uintptr
	PerformOperations       uintptr
	GetAnyOperationsAborted uintptr
}

type iShellItem struct {
	vtbl *iShellItemVtbl
}

type iShellItemVtbl struct {
	QueryInterface uintptr
	AddRef         uintptr
	Release        uintptr
}

func trashPath(path string) (string, error) {
	absPath, err := filepath.Abs(path)
	if err != nil {
		return "", fmt.Errorf("解析路径失败: %w", err)
	}
	absPath = filepath.Clean(absPath)

	if _, err := os.Lstat(absPath); err != nil {
		return "", fmt.Errorf("读取目标失败: %w", err)
	}

	if err := ensureWindowsVolumeSupportsRecycleBin(absPath); err != nil {
		return "", err
	}

	// 在独立 OS 线程上初始化 STA COM，避免与调用线程的套间模式冲突。
	errCh := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		errCh <- recycleViaFileOperation(absPath)
	}()
	if err := <-errCh; err != nil {
		return "", err
	}
	return "", nil
}

func ensureWindowsVolumeSupportsRecycleBin(absPath string) error {
	// UNC 网络路径不支持回收站。
	if strings.HasPrefix(absPath, `\\`) && !strings.HasPrefix(absPath, `\\?\`) {
		return fmt.Errorf("所在卷不支持回收站: %s", absPath)
	}
	vol := strings.TrimPrefix(filepath.VolumeName(absPath), `\\?\`)
	if vol == "" {
		return fmt.Errorf("无法识别路径所在卷: %s", absPath)
	}
	rootPtr, err := windows.UTF16PtrFromString(vol + `\`)
	if err != nil {
		return fmt.Errorf("解析卷名失败: %w", err)
	}
	if driveType := windows.GetDriveType(rootPtr); driveType != windows.DRIVE_FIXED {
		return fmt.Errorf("所在卷不支持回收站: %s", vol)
	}
	return nil
}

func recycleViaFileOperation(absPath string) error {
	hr, _, _ := procCoInitializeEx.Call(0, coinitApartmentThreaded|coinitDisableOLE1DDE)
	if int32(hr) < 0 {
		return fmt.Errorf("初始化 COM 失败: HRESULT 0x%08x", uint32(hr))
	}
	defer procCoUninitialize.Call()

	pathPtr, err := windows.UTF16PtrFromString(absPath)
	if err != nil {
		return fmt.Errorf("转换路径编码失败: %w", err)
	}

	var item *iShellItem
	hr, _, _ = procSHCreateItemFromParsingName.Call(
		uintptr(unsafe.Pointer(pathPtr)),
		0,
		uintptr(unsafe.Pointer(&iidIShellItem)),
		uintptr(unsafe.Pointer(&item)),
	)
	if int32(hr) < 0 || item == nil {
		return fmt.Errorf("打开回收站目标失败: HRESULT 0x%08x", uint32(hr))
	}
	defer syscall.SyscallN(item.vtbl.Release, uintptr(unsafe.Pointer(item)))

	var op *iFileOperation
	hr, _, _ = procCoCreateInstance.Call(
		uintptr(unsafe.Pointer(&clsidFileOperation)),
		0,
		clsctxAll,
		uintptr(unsafe.Pointer(&iidIFileOperation)),
		uintptr(unsafe.Pointer(&op)),
	)
	if int32(hr) < 0 || op == nil {
		return fmt.Errorf("创建 IFileOperation 失败: HRESULT 0x%08x", uint32(hr))
	}
	defer syscall.SyscallN(op.vtbl.Release, uintptr(unsafe.Pointer(op)))

	flags := uintptr(fofAllowUndo | fofNoConfirmation | fofSilent | fofNoErrorUI | fofxRecycleOnDelete | fofxEarlyFailure | fofxNoSkipJunctions)
	hr, _, _ = syscall.SyscallN(op.vtbl.SetOperationFlags, uintptr(unsafe.Pointer(op)), flags)
	if int32(hr) < 0 {
		return fmt.Errorf("设置回收站标志失败: HRESULT 0x%08x", uint32(hr))
	}

	hr, _, _ = syscall.SyscallN(op.vtbl.DeleteItem, uintptr(unsafe.Pointer(op)), uintptr(unsafe.Pointer(item)), 0)
	if int32(hr) < 0 {
		return fmt.Errorf("加入回收站删除队列失败: HRESULT 0x%08x", uint32(hr))
	}

	hr, _, _ = syscall.SyscallN(op.vtbl.PerformOperations, uintptr(unsafe.Pointer(op)))
	if int32(hr) < 0 {
		return fmt.Errorf("移入回收站失败: HRESULT 0x%08x", uint32(hr))
	}

	var aborted int32
	hr, _, _ = syscall.SyscallN(op.vtbl.GetAnyOperationsAborted, uintptr(unsafe.Pointer(op)), uintptr(unsafe.Pointer(&aborted)))
	if int32(hr) >= 0 && aborted != 0 {
		return fmt.Errorf("移入回收站被中止（目标可能不支持回收站）")
	}
	return nil
}
