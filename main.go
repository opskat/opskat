package main

import (
	"context"
	"crypto/sha256"
	"embed"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"time"

	"github.com/opskat/opskat/internal/app/ai"
	"github.com/opskat/opskat/internal/app/customtype"
	"github.com/opskat/opskat/internal/app/etcd"
	"github.com/opskat/opskat/internal/app/extension"
	"github.com/opskat/opskat/internal/app/external_edit"
	"github.com/opskat/opskat/internal/app/k8s"
	"github.com/opskat/opskat/internal/app/kafka"
	"github.com/opskat/opskat/internal/app/local"
	"github.com/opskat/opskat/internal/app/localfs"
	"github.com/opskat/opskat/internal/app/opsctl"
	"github.com/opskat/opskat/internal/app/oss"
	"github.com/opskat/opskat/internal/app/query"
	quitapp "github.com/opskat/opskat/internal/app/quit"
	"github.com/opskat/opskat/internal/app/rdp"
	"github.com/opskat/opskat/internal/app/redis"
	"github.com/opskat/opskat/internal/app/serial"
	"github.com/opskat/opskat/internal/app/ssh"
	"github.com/opskat/opskat/internal/app/sshadapt"
	"github.com/opskat/opskat/internal/app/system"
	"github.com/opskat/opskat/internal/app/vnc"
	"github.com/opskat/opskat/internal/app/xfer"

	aipermission "github.com/opskat/opskat/internal/ai/permission"
	"github.com/opskat/opskat/internal/assetconn"
	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/extreg"
	"github.com/opskat/opskat/internal/pkg/appversion"
	"github.com/opskat/opskat/internal/pkg/portable"
	"github.com/opskat/opskat/internal/repository/asset_repo"
	"github.com/opskat/opskat/internal/repository/audit_repo"
	"github.com/opskat/opskat/internal/repository/extension_data_repo"
	"github.com/opskat/opskat/internal/repository/extension_settings_repo"
	"github.com/opskat/opskat/internal/repository/extension_state_repo"
	"github.com/opskat/opskat/internal/service/command_review_svc/reviewerreg"
	"github.com/opskat/opskat/internal/service/custom_type_svc"
	"github.com/opskat/opskat/internal/service/extension_svc"
	"github.com/opskat/opskat/internal/service/external_edit_svc"
	"github.com/opskat/opskat/internal/service/extstore_svc"
	"github.com/opskat/opskat/internal/service/localfs_svc"
	"github.com/opskat/opskat/internal/service/localterm_svc"
	"github.com/opskat/opskat/internal/service/oss_svc"
	"github.com/opskat/opskat/internal/service/serial_svc"
	"github.com/opskat/opskat/internal/service/sftp_svc"
	"github.com/opskat/opskat/internal/service/snippet_svc"
	"github.com/opskat/opskat/internal/service/ssh_svc"
	"github.com/opskat/opskat/internal/service/vnc_svc"
	"github.com/opskat/opskat/internal/sshpool"
	extpkg "github.com/opskat/opskat/pkg/extension"
	skillplugin "github.com/opskat/opskat/plugin"

	"github.com/cago-frame/cago/pkg/logger"
	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/options/mac"
	"github.com/wailsapp/wails/v2/pkg/options/windows"
	wailsRuntime "github.com/wailsapp/wails/v2/pkg/runtime"
	"go.uber.org/zap"
)

//go:embed all:frontend/dist
var assets embed.FS

const (
	defaultWindowWidth  = 1440
	defaultWindowHeight = 900
	minWindowWidth      = 1000
	minWindowHeight     = 640

	// 退出确认框的前端回执超时：超时说明 webview 已经弹不出对话框，直接放行退出。
	quitConfirmAckTimeout = 2 * time.Second
	// 等待前端把活跃 AI 会话落盘完成的超时。
	aiFlushAckTimeout = 2 * time.Second
	// k8sExecCleanupTimeout 限定退出时等待 Pod 终端会话清理容器内 shell 的时间。
	k8sExecCleanupTimeout = 2 * time.Second
)

// Lifecycle 是 binder 必须实现的生命周期接口（Wails 不会自动调用 bound struct 的 Startup/Cleanup，
// 由 main.go 的 OnStartup / OnShutdown 显式遍历调用）。
type Lifecycle interface {
	Startup(ctx context.Context)
	Cleanup()
}

// resolveBootstrap reads optional env overrides used by the GUI e2e harness and
// the interactive verification sandbox (OPSKAT_MASTER_KEY mirrors opsctl's env
// var; OPSKAT_DATA_DIR mirrors its --data-dir flag) and returns the resolved
// data dir, bootstrap options, and whether the single-instance lock must be
// disabled (so a verification instance does not collide with a running app).
//
// OPSKAT_E2E=1 marks the process as a verification run, and a verification run
// must never boot on the user's real data directory — that is where the real
// asset inventory, encrypted credentials, master.key and audit log live. The
// data dir is therefore checked here rather than left to convention, because a
// documented "back it up first" does not survive an agent driving the app.
func resolveBootstrap() (dataDir string, opts bootstrap.Options, disableSingleInstance bool, err error) {
	dataDir = bootstrap.AppDataDir()
	if env := os.Getenv("OPSKAT_DATA_DIR"); env != "" {
		dataDir = env
	}
	opts = bootstrap.Options{DataDir: dataDir, MasterKey: os.Getenv("OPSKAT_MASTER_KEY")}
	disableSingleInstance = os.Getenv("OPSKAT_E2E") == "1"
	if disableSingleInstance {
		// 字符串相等挡住「未覆盖」与「原样填入」，SameDir 再用文件系统身份挡住
		// 尾斜杠 / . / .. / symlink / Windows 大小写这些等价写法。
		if dataDir == bootstrap.AppDataDir() || portable.SameDir(dataDir, bootstrap.AppDataDir()) {
			return "", bootstrap.Options{}, false, fmt.Errorf(
				"OPSKAT_E2E=1 标记这是一次验证运行，但 OPSKAT_DATA_DIR 指向真实数据目录 %q；"+
					"请把 OPSKAT_DATA_DIR 指向隔离目录（见 docs/VERIFICATION.md）", dataDir)
		}
	}
	return dataDir, opts, disableSingleInstance, nil
}

// singleInstanceBaseID 是非便携安装的单实例锁 id，历史值不可改：改了会让
// 升级前后的两个版本互不感知，同时开出两个窗口。
const singleInstanceBaseID = "com.opskat.desktop"

// singleInstanceID 返回单实例锁 id：便携模式下把便携目录路径哈希进去，
// 使便携版与已安装版、以及两个不同的便携目录互不抢锁。
//
// 否则常量 id 会让"已装了 OpsKat 的用户双击便携版 opskat.exe"变成静默失败：
// bootstrap.Init 先跑完（便携目录里日志、master.key、opskat.db 都已落盘），
// 随后 Wails 发现同名 mutex 已存在，把已安装的窗口弹到前台并 os.Exit(0)——
// 便携版没有窗口也没有报错。
//
// 取 sha256 前 4 字节（8 个十六进制字符）：够短，且只含 [0-9a-f]，
// 对 Windows 命名 mutex 与 Linux 侧由该 id 派生的 dbus 名都是安全字符。
func singleInstanceID(portableRoot string) string {
	if portableRoot == "" {
		return singleInstanceBaseID
	}
	sum := sha256.Sum256([]byte(portableRoot))
	return fmt.Sprintf("%s.%x", singleInstanceBaseID, sum[:4])
}

// portableWindowsOptions 在便携模式下把 WebView2 的用户数据目录也收进便携目录：其中的 localStorage
// 存着真实用户内容（SQL 编辑器文本、etcd 命令历史、打开的标签页），Wails 默认
// 会写到 %APPDATA%\opskat.exe，既污染宿主机器（便携版承诺"不留痕迹"），
// UI 状态也无法随文件夹迁移。非便携时返回 nil：无条件设置会让已安装用户的
// WebView2 数据换一次位置，标签页/布局/主题被一次性清空。
func portableWindowsOptions() *windows.Options {
	portableRoot := portable.Dir()
	if portableRoot == "" {
		return nil
	}
	return &windows.Options{
		WebviewUserDataPath: filepath.Join(portableRoot, "webview2"),
		// Wails 只在 Windows 选项非 nil 时才下发缩放设置，且直接取字段值；
		// 保持 nil 时 WebView2 用自己的默认值（缩放开启）。这里显式置 true，
		// 否则零值 false 会把 Ctrl+滚轮缩放只在便携版上关掉。
		IsZoomControlEnabled: true,
	}
}

// showStartupError 用原生错误框说明启动失败的原因，关闭后返回。主界面依赖初始化结果，
// 此时开不出来；只写 stderr 的话，双击启动的用户看到的是毫无反应。
func showStartupError(cause error) {
	err := wails.Run(&options.App{
		Title:       "OpsKat",
		StartHidden: true,
		AssetServer: &assetserver.Options{Handler: http.NotFoundHandler()},
		Windows:     portableWindowsOptions(),
		OnStartup: func(ctx context.Context) {
			go func() {
				if _, err := wailsRuntime.MessageDialog(ctx, wailsRuntime.MessageDialogOptions{
					Type:    wailsRuntime.ErrorDialog,
					Title:   "OpsKat 无法启动 / OpsKat can't start",
					Message: cause.Error(),
				}); err != nil {
					log.Printf("显示启动错误失败: %v", err)
				}
				wailsRuntime.Quit(ctx)
			}()
		},
	})
	if err != nil {
		log.Printf("显示启动错误失败: %v", err)
	}
}

func main() {
	ctx := context.Background()

	// 初始化数据库、凭证、Repository、迁移（e2e 可经 env 覆盖数据目录/master key）
	dataDir, bootstrapOpts, disableSingleInstance, err := resolveBootstrap()
	if err != nil {
		log.Fatalf("启动参数无效: %v", err)
	}
	if err := bootstrap.Init(ctx, bootstrapOpts); err != nil {
		if !disableSingleInstance { // 验证运行无人值守，只写 stderr 后退出，不弹框等待
			showStartupError(err)
		}
		log.Fatalf("初始化失败: %v", err)
	}

	// 加载应用配置
	if _, err := bootstrap.LoadConfig(dataDir); err != nil {
		log.Printf("加载配置失败: %v", err)
	}
	windowWidth, windowHeight := initialWindowSize(bootstrap.GetConfig())

	// 把持久化的 SSH/TCP 连接调优注入全局，使首个连接即采用用户配置。
	system.ApplySSHTuning(bootstrap.GetConfig())

	// 初始化日志（读取 DebugMode 配置决定 level；桌面应用需要文件日志）
	if err := bootstrap.InitLogger(); err != nil {
		log.Fatalf("初始化日志失败: %v", err)
	}

	// 应用已保存的网络代理设置（放在日志初始化之后，使其信息日志进入文件）。
	// 密码解密失败时仍按其余设置应用（不带密码），不退回直连。
	if err := system.ApplyNetworkProxy(bootstrap.GetConfig()); err != nil {
		logger.Default().Error("apply network proxy settings", zap.Error(err))
	}

	// appCtx 在所有 binder 之间共享：cancel 后 wait loop 退出
	appCtx, cancelApp := context.WithCancel(ctx)

	authToken, err := bootstrap.GenerateAuthToken(dataDir)
	if err != nil {
		log.Printf("Failed to generate auth token: %v", err)
	}

	// 1. 共享基础设施
	sshMgr := ssh_svc.NewManager()
	sftpSvc := sftp_svc.NewService(sshMgr)
	// external edit 复用 sftp 通道读写远程文件，由 service 层把"全文读取阈值"
	// 通过 provider 反向注入给 sftp_svc：超过阈值的远程文件由 sftp 主动截断报错。
	sftpSvc.SetMaxReadFileSizeProvider(func() int64 {
		return external_edit_svc.MaxReadFileSizeBytesForConfig(bootstrap.GetConfig())
	})
	serialMgr := serial_svc.NewManager()
	localMgr := localterm_svc.NewManager()
	vncMgr := vnc_svc.NewManager(asset_repo.Asset())
	// serial / vnc 的管理器由 main 持有（binder 只拿到引用），所以在这里登记
	// 「资产被删除时断开它的会话」；ssh/rdp/kafka/query 等在各自 binder 里登记。
	assetconn.Register("serial", func(_ context.Context, assetID int64) error {
		serialMgr.CloseAsset(assetID)
		return nil
	})
	assetconn.Register("vnc", func(_ context.Context, assetID int64) error {
		vncMgr.CloseAsset(assetID)
		return nil
	})
	poolDialer := &sshadapt.PoolDialer{}
	pool := sshpool.NewPool(poolDialer, 5*time.Minute)

	skillContent := system.SkillContent{
		SkillMD:               skillplugin.SkillMD,
		CommandsMD:            skillplugin.CommandsMD,
		InitMD:                skillplugin.InitMD,
		PluginJSON:            skillplugin.PluginJSON,
		MarketplaceJSON:       skillplugin.MarketplaceJSON,
		PluginMarketplaceJSON: skillplugin.PluginMarketplaceJSON,
	}

	// 2. 构造 binder（system 先建，其它持有它做 LangProvider/WindowActivator）
	sys := system.New(appCtx, skillContent)
	// 测试连接经 SSH 隧道 / 代理链 SSH 层拨号时由 System 把连接池交给 tester。
	sys.SetSSHPool(pool)
	sshB := ssh.New(appCtx, sys, sshMgr, sftpSvc, pool)
	redisB := redis.New(appCtx, sys, pool)
	queryB := query.New(appCtx, sys, pool, redisB.Service()) // 面板的 Redis 命令与浏览器共用客户端缓存
	rdpB := rdp.New(sys, pool)
	etcdB := etcd.New(appCtx, sys, pool)
	ossB := oss.New(appCtx, sys)
	kafkaB := kafka.New(appCtx, sys, pool)
	k8sB := k8s.New(appCtx, sys, pool)
	serialB := serial.New(appCtx, sys, serialMgr)
	localB := local.New(appCtx, sys, localMgr)
	localfsB := localfs.New(appCtx)
	xferB := xfer.New(appCtx, sftpSvc, oss_svc.New(), localfs_svc.New())
	vncB := vnc.New(appCtx, vncMgr)
	aiB := ai.New(appCtx, sys, pool)
	opsctlB := opsctl.New(appCtx, sys, sys)
	opsctlB.SetAuthToken(authToken)
	customtypeB := customtype.New(sys)
	extB := extension.New(appCtx, sys, pool)
	extStore := extstore_svc.New(extstore_svc.Options{
		DownloadMirror:    sys.GetDownloadMirror,
		InstalledVersions: func() map[string]string { return extension.InstalledVersions(extB) },
		App:               appversion.Current,
	})
	extB.SetStoreService(extStore)
	sys.SetExtensionStoreRefresher(extStore.Refresh)
	opsctlB.SetExtStore(desktopExtStore{ext: extB, store: extStore})
	externalEditEmitter := external_edit.NewEventEmitter()
	externalEditSvc, err := external_edit_svc.NewService(external_edit_svc.Options{
		DataDir:        dataDir,
		ConfigProvider: bootstrap.GetConfig,
		ConfigSaver:    saveExternalEditConfig,
		Remote:         sftpSvc,
		FindSessions:   sshMgr.ListActiveSessionIDsByAsset,
		Assets:         asset_repo.Asset(),
		Audit:          audit_repo.Audit(),
		Emit:           externalEditEmitter.Emit,
	})
	if err != nil {
		logger.Default().Warn("init external edit service", zap.Error(err))
	}
	extEditB := external_edit.New(sys, externalEditSvc, externalEditEmitter)

	// 3. 注入跨 binder 依赖
	aiB.SetKafkaService(kafkaB.Service())
	aiB.SetSerialManager(serialMgr)
	aiB.SetWindowActivator(sys)

	// 保留类型名：自定义类型标识不能与内置类型、已加载扩展声明的类型重名。
	registerReservedTypeNames()

	binders := []Lifecycle{sys, sshB, queryB, redisB, rdpB, etcdB, kafkaB, k8sB, serialB, localB, localfsB, xferB, vncB, aiB, opsctlB, customtypeB, extB, extEditB, ossB}
	var forceQuit atomic.Bool
	sys.SetConfirmQuitHandler(func() { forceQuit.Store(true) })

	appOptions := &options.App{
		Title:     "OpsKat",
		Width:     windowWidth,
		Height:    windowHeight,
		MinWidth:  minWindowWidth,
		MinHeight: minWindowHeight,
		Frameless: runtime.GOOS == "windows",
		// 窗口隐藏启动，index.html 的加载界面进入 DOM 后再显示（System.BootScreenShown，带超时兜底），
		// 不再露出窗口出现到网页请求之间的空窗口。
		StartHidden: true,
		// 上次的主题背景色：窗口显示到网页首帧之间、以及网页透明处透出的是它，而不是 Wails 默认的白色。
		BackgroundColour: system.WindowBackgroundColor(bootstrap.GetConfig()),
		AssetServer: &assetserver.Options{
			Assets:  assets,
			Handler: opsctl.NewExtensionAssetHandler(filepath.Join(dataDir, "extensions"), nil),
		},
		OnStartup: func(wctx context.Context) {
			wailsRuntime.WindowCenter(wctx)
			for _, b := range binders {
				b.Startup(wctx)
			}

			// AI provider 之后才能注入 extension service：extension 异步 init 完成后会调用回调
			initExtensionSystem(wctx, appCtx, dataDir, pool, extB, aiB, opsctlB)
		},
		// OnBeforeClose 在窗口真正关闭前触发：拦下会丢进度的运行中任务，
		// 并在放行前 emit ai:flush-all 让前端落盘所有活跃会话。
		OnBeforeClose: func(wctx context.Context) bool {
			saveWindowSize(wctx)
			sshSessions := sshMgr.ActiveSessionDetails()
			localSessions := localMgr.ActiveSessions()
			serialSessions := serialMgr.ActiveSessions()
			rdpSessions := rdp.ActiveSessions(rdpB)
			vncSessions := vncMgr.ActiveSessions()
			sessions := make([]quitapp.Session, 0, len(sshSessions)+len(localSessions)+len(serialSessions)+len(rdpSessions)+len(vncSessions))
			for _, item := range sshSessions {
				sessions = append(sessions, quitapp.Session{Kind: "terminal", SessionID: item.SessionID, AssetID: item.AssetID, StartedAt: item.StartedAt})
			}
			for _, item := range localSessions {
				sessions = append(sessions, quitapp.Session{Kind: "terminal", SessionID: item.SessionID, AssetID: item.AssetID, StartedAt: item.StartedAt})
			}
			for _, item := range serialSessions {
				sessions = append(sessions, quitapp.Session{Kind: "terminal", SessionID: item.SessionID, AssetID: item.AssetID, StartedAt: item.StartedAt})
			}
			for _, item := range rdpSessions {
				sessions = append(sessions, quitapp.Session{Kind: "rdp", SessionID: item.SessionID, AssetID: item.AssetID, StartedAt: item.StartedAt})
			}
			for _, item := range vncSessions {
				sessions = append(sessions, quitapp.Session{Kind: "vnc", SessionID: item.SessionID, AssetID: item.AssetID, StartedAt: item.StartedAt})
			}
			activities := quitapp.BuildSessionActivities(wctx, sessions, asset_repo.Asset().Find)
			for _, convID := range ai.ActiveTasks(aiB) {
				activities = append(activities, quitapp.Activity{Kind: "ai", Category: "running", RefID: convID})
			}
			for range opsctl.ActiveApprovals(opsctlB) {
				activities = append(activities, quitapp.Activity{Kind: "opsctl", Category: "running"})
			}
			return quitapp.OnBeforeClose(forceQuit.Load(), activities, quitapp.Prompt{
				Show: func(activities []quitapp.Activity) bool {
					sys.DrainQuitConfirmShown()
					wailsRuntime.EventsEmit(wctx, "app:quit-confirm", map[string]any{"activities": activities})
					select {
					case <-sys.WaitQuitConfirmShown():
						return true
					case <-time.After(quitConfirmAckTimeout):
						zap.L().Warn("frontend did not acknowledge quit confirm dialog, quitting anyway")
						return false
					}
				},
				FlushAI: func() {
					aiB.DrainAIFlushAck()
					wailsRuntime.EventsEmit(wctx, "ai:flush-all")
					select {
					case <-aiB.WaitAIFlushAck():
					case <-time.After(aiFlushAckTimeout):
					}
				},
			})
		},
		OnShutdown: func(_ context.Context) {
			cancelApp() // 解除所有 wait loop
			// socket Stop 只做监听器/连接断开且不等待，先同步执行以保证在返回
			// Wails 前已向所有 opsctl 客户端广播关闭。
			opsctlB.Cleanup()
			// 打开的 Pod 终端要在容器里结束它们的 shell：这一步有界地同步等待，没有会话时立即返回。
			k8s.EndExecSessions(k8sB, k8sExecCleanupTimeout)
			// 用户已经确认退出后不再等待任何资源自然收尾。各 Cleanup 只负责
			// 广播取消和主动断开；放到独立 goroutine，避免异常远端或第三方库
			// 的 Close 阻塞 Wails 的进程退出。
			for i := len(binders) - 1; i >= 0; i-- {
				if binders[i] == opsctlB {
					continue
				}
				binder := binders[i]
				go binder.Cleanup()
			}
			go pool.Close()
		},
		Bind: []interface{}{
			sys, sshB, queryB, redisB, rdpB, etcdB, kafkaB, k8sB, serialB, localB, localfsB, xferB, vncB, aiB, opsctlB, customtypeB, extB, extEditB, ossB,
		},
		DragAndDrop: &options.DragAndDrop{
			EnableFileDrop:     true,
			DisableWebViewDrop: true,
		},
		Mac: &mac.Options{
			TitleBar:             mac.TitleBarHiddenInset(),
			WebviewIsTransparent: true,
		},
	}
	appOptions.Windows = portableWindowsOptions()

	if !disableSingleInstance {
		appOptions.SingleInstanceLock = &options.SingleInstanceLock{
			UniqueId: singleInstanceID(portable.Dir()),
			OnSecondInstanceLaunch: func(secondInstanceData options.SecondInstanceData) {
				sys.OnSecondInstanceLaunch()
			},
		}
	}

	err = wails.Run(appOptions)
	if err != nil {
		log.Fatalf("Wails启动失败: %v", err)
	}
}

// initExtensionSystem 复刻原 App.Startup 里扩展系统的初始化路径：可通过 OPSKAT_EXTENSIONS=0 禁用。
func initExtensionSystem(
	wctx context.Context,
	appCtx context.Context,
	dataDir string,
	pool *sshpool.Pool,
	extB *extension.Extension,
	aiB *ai.AI,
	opsctlB *opsctl.Opsctl,
) {
	if os.Getenv("OPSKAT_EXTENSIONS") == "0" {
		logger.Default().Info("extension system disabled via OPSKAT_EXTENSIONS=0")
		return
	}

	extDir := filepath.Join(dataDir, "extensions")
	// extSvc 在下面才构造：工厂只在扩展加载时调用，那时它已经赋值。
	var extSvc *extension_svc.Service
	mgr := extpkg.NewManager(extDir, func(extName string) extpkg.HostProvider {
		// 资产配置 / KV / 连接路径来自 extension_svc（与 opsctl 共用），文件对话框与
		// 工具事件只有桌面窗口能给。
		cfg := extSvc.HostConfig(extName)
		cfg.FileDialogs = extB.NewFileDialogOpener()
		cfg.ToolEvents = extB.NewToolEventHandler(extName)
		provider := extpkg.NewDefaultHostProvider(cfg)
		// The asset's cached HTTP client (kept for keep-alive reuse across calls)
		// is built from its connection settings; once those change or the asset
		// is gone, the cache must be dropped instead of reused on the next open.
		extension.RegisterHTTPCacheInvalidator(extName, provider)
		return provider
	}, extpkg.NewContributionRegistry(append(extreg.Points(), extension_svc.SettingsPoint(), reviewerreg.Default().Point())...), logger.Default()) // opsctl 注册同一组贡献点（cmd/opsctl/command/ext.go）

	extSvc = extension_svc.New(
		mgr,
		extension_state_repo.ExtensionState(),
		extension_data_repo.ExtensionData(),
		extension_settings_repo.ExtensionSettings(),
		asset_repo.Asset(),
		logger.Default(),
		func() { wailsRuntime.EventsEmit(wctx, "ext:reload", nil) },
		extension.SnippetExtensionHook{},
	)

	// 测试连接：declare()d 处理器要跑 WASM，由运行扩展的进程接线（桌面端在这里，
	// opsctl 在激活扩展时）。必须在任何扩展加载之前接好——extreg 加载期一遇到声明了
	// 处理器的类型就要拿它建 tester。
	extreg.SetConnTestRegistrar(extSvc.ConnTestRegistrar())
	// 审核缓存按审核器扩展的设置哈希区分：同样在任何扩展加载之前接好。审核器注册表按
	// 扩展管理给出的安装来源与包摘要判断审核器能不能用，按设置读取视图判断它的必填设置
	// 填没填完（opsctl 在 cmd/opsctl/command 里接同样三项，另加按需激活）。
	reviewerreg.Default().SetSettingsHasher(extSvc.SettingsHash)
	reviewerreg.Default().SetProvenance(extSvc.Provenance)
	reviewerreg.Default().SetSettingsReader(extSvc.SettingsView)

	extB.SetService(extSvc)
	aiB.SetExtensionService(extSvc)
	opsctlB.SetExtDevInstaller(desktopExtDevInstaller{ext: extB})

	// 接入 snippet 分类注册表
	if svc := snippet_svc.Snippet(); svc != nil {
		svc.Registry().SetExtensionProvider(snippet_svc.ExtensionCategoryProviderFunc(func() []snippet_svc.ExtensionCategory {
			return extension.CollectExtensionCategories(mgr)
		}))
	}

	// 异步初始化扩展，避免阻塞 Startup（WASM 编译较慢）
	go func() {
		if err := extSvc.Init(appCtx); err != nil {
			logger.Default().Error("extension init failed", zap.Error(err))
		}
		// 扩展 Init 完成后刷新 snippet 分类表
		if svc := snippet_svc.Snippet(); svc != nil {
			svc.RefreshCategories()
		}
		wailsRuntime.EventsEmit(wctx, "ext:ready", nil)
	}()
}

// registerReservedTypeNames 装 custom_type_svc 的保留类型名来源（reservedTypeNames）。
// custom_type_svc 不得 import internal/assettype（避免循环依赖），保留名只能由组合根注入；
// 闭包在每次创建类型时才求值，扩展异步加载、装卸后都能看到最新集合。
func registerReservedTypeNames() {
	custom_type_svc.CustomType().SetReservedNames(reservedTypeNames)
	// 反方向：扩展声明的类型与已有自定义类型标识重名时，该扩展类型注册失败。
	assettype.SetCustomTypeSlugLookup(assettype.CustomTypeSlugExists)
}

// reservedTypeNames 是不能用作自定义类型标识的类型名：资产类型注册表里的全部类型（扩展加载时
// 注册进同一张表，归属扩展的带上扩展名，重名时据此指出冲突对象），外加 --type / batch 前缀
// 认的内置别名与驱动名 permission.BuiltinDeclaredTypeNames()——同名标识会被它们遮蔽。
// 注册表名排在前面：custom_type_svc 取第一个命中，扩展类型的归属不会被同名别名盖掉。
func reservedTypeNames() []custom_type_svc.ReservedName {
	types := assettype.RegisteredTypes()
	aliases := aipermission.BuiltinDeclaredTypeNames()
	names := make([]custom_type_svc.ReservedName, 0, len(types)+len(aliases))
	for _, t := range types {
		ext, _ := assettype.ExtensionOwnerOf(t)
		names = append(names, custom_type_svc.ReservedName{Name: t, Extension: ext})
	}
	for _, n := range aliases {
		names = append(names, custom_type_svc.ReservedName{Name: n})
	}
	return names
}

// desktopExtDevInstaller 把 `opsctl ext dev` 的安装请求交回扩展 binder，跑的是
// "从目录安装"那一条 extension_svc.Install。
type desktopExtDevInstaller struct{ ext *extension.Extension }

func (i desktopExtDevInstaller) InstallExtensionDir(ctx context.Context, sourceDir string, confirm extension_svc.ConfirmInstallFunc) (string, string, error) {
	return extension.InstallExtensionDir(i.ext, ctx, sourceDir, confirm)
}

// desktopExtStore 把 `opsctl ext search / install / update` 交给扩展商店：列表来自
// extstore_svc，安装走商店页「安装」那一条 extension.InstallFromStore（含同一个安装确认）。
type desktopExtStore struct {
	ext   *extension.Extension
	store *extstore_svc.Service
}

func (s desktopExtStore) ListStore(ctx context.Context, lang string) ([]extstore_svc.Listing, error) {
	return s.store.List(ctx, lang)
}

func (s desktopExtStore) InstallFromStore(ctx context.Context, name string) (string, string, error) {
	return extension.InstallFromStore(s.ext, ctx, name)
}

func initialWindowSize(cfg *bootstrap.AppConfig) (int, int) {
	width := defaultWindowWidth
	height := defaultWindowHeight
	if cfg != nil {
		if cfg.WindowWidth >= minWindowWidth {
			width = cfg.WindowWidth
		}
		if cfg.WindowHeight >= minWindowHeight {
			height = cfg.WindowHeight
		}
	}
	return width, height
}

func saveWindowSize(ctx context.Context) {
	if !wailsRuntime.WindowIsNormal(ctx) {
		return
	}

	width, height := wailsRuntime.WindowGetSize(ctx)
	if width < minWindowWidth || height < minWindowHeight {
		return
	}

	cfg := bootstrap.GetConfig()
	if cfg == nil {
		return
	}

	cfg.WindowWidth = width
	cfg.WindowHeight = height
	if err := bootstrap.SaveConfig(cfg); err != nil {
		log.Printf("保存窗口大小失败: %v", err)
	}
}

// saveExternalEditConfig 仅原子更新 5 个外部编辑配置字段，避免保存外部编辑设置时
// 覆盖其他并发修改的 AppConfig 字段。
func saveExternalEditConfig(next *bootstrap.AppConfig) error {
	if next == nil {
		return nil
	}
	var customEditors []bootstrap.ExternalEditorConfig
	if next.ExternalEditCustomEditors != nil {
		customEditors = make([]bootstrap.ExternalEditorConfig, len(next.ExternalEditCustomEditors))
		for i, editor := range next.ExternalEditCustomEditors {
			customEditors[i] = bootstrap.ExternalEditorConfig{
				ID:   editor.ID,
				Name: editor.Name,
				Path: editor.Path,
				Args: append([]string(nil), editor.Args...),
			}
		}
	}
	return bootstrap.UpdateConfig(func(cfg *bootstrap.AppConfig) {
		cfg.ExternalEditDefaultEditorID = next.ExternalEditDefaultEditorID
		cfg.ExternalEditWorkspaceRoot = next.ExternalEditWorkspaceRoot
		cfg.ExternalEditCustomEditors = customEditors
		cfg.ExternalEditCleanupRetentionDays = next.ExternalEditCleanupRetentionDays
		cfg.ExternalEditMaxReadFileSizeMB = next.ExternalEditMaxReadFileSizeMB
	})
}
