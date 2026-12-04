package auto_backup_svc

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

	. "github.com/smartystreets/goconvey/convey"

	"github.com/opskat/opskat/internal/service/backup_svc"
)

type fakeTarget struct {
	mu        sync.Mutex
	id        string
	available bool
	err       error
	writes    []WriteRequest
	ref       string
	dest      string
	onWrite   func() // 在写入时调用，用来模拟写入进行中发生的操作
	onWriteCx func(ctx context.Context) error
}

func (f *fakeTarget) ID() string                  { return f.id }
func (f *fakeTarget) Available(Settings) bool     { return f.available }
func (f *fakeTarget) Validate(Settings) error     { return nil }
func (f *fakeTarget) Destination(Settings) string { f.mu.Lock(); defer f.mu.Unlock(); return f.dest }
func (f *fakeTarget) setDest(d string)            { f.mu.Lock(); defer f.mu.Unlock(); f.dest = d }
func (f *fakeTarget) count() int                  { f.mu.Lock(); defer f.mu.Unlock(); return len(f.writes) }
func (f *fakeTarget) last() WriteRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.writes[len(f.writes)-1]
}
func (f *fakeTarget) setErr(err error) { f.mu.Lock(); defer f.mu.Unlock(); f.err = err }
func (f *fakeTarget) Write(ctx context.Context, req WriteRequest) (string, error) {
	if f.onWriteCx != nil {
		if err := f.onWriteCx(ctx); err != nil {
			return req.Ref, err
		}
	}
	if f.onWrite != nil {
		f.onWrite()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.writes = append(f.writes, req)
	if f.err != nil {
		return req.Ref, f.err
	}
	if f.ref != "" {
		return f.ref, nil
	}
	return req.Ref, nil
}

type fixture struct {
	svc       *Service
	now       time.Time
	settings  Settings
	data      *backup_svc.BackupData
	exportErr error
	exports   int
	onExport  func() // 在生成备份数据时调用，用来观察 / 操作进行中的一轮
	a, b      *fakeTarget
	statePath string
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{
		now: time.Date(2026, 11, 17, 6, 0, 0, 0, time.UTC),
		settings: Settings{
			Enabled:  true,
			Password: "pw",
			Interval: 30 * time.Minute,
			Keep:     10,
			Targets:  []string{"a", "b"},
		},
		data:      &backup_svc.BackupData{Version: "1.0"},
		a:         &fakeTarget{id: "a", available: true},
		b:         &fakeTarget{id: "b", available: true},
		statePath: filepath.Join(t.TempDir(), "auto_backup_state.json"),
	}
	f.svc = New(Options{
		Now:          func() time.Time { return f.now },
		LoadSettings: func() (Settings, error) { return f.settings, nil },
		Export: func(context.Context, ClientSnapshot) (*backup_svc.BackupData, error) {
			f.exports++
			if f.onExport != nil {
				f.onExport()
			}
			if f.exportErr != nil {
				return nil, f.exportErr
			}
			clone := *f.data
			return &clone, nil
		},
		Targets:   []Target{f.a, f.b},
		StatePath: f.statePath,
	})
	f.svc.SetClientSnapshot(ClientSnapshot{})
	return f
}

func (f *fixture) check() { f.svc.RunCheck(context.Background(), false) }

func TestRunCheck(t *testing.T) {
	Convey("自动备份检查", t, func() {
		f := newFixture(t)

		Convey("首次检查写入所有勾选且可用的位置，内容用密码加密", func() {
			f.check()
			So(f.a.count(), ShouldEqual, 1)
			So(f.b.count(), ShouldEqual, 1)
			req := f.a.last()
			So(req.Keep, ShouldEqual, 10)
			So(req.At, ShouldEqual, f.now)
			plain, err := backup_svc.DecryptBackup(req.Content, "pw")
			So(err, ShouldBeNil)
			So(string(plain), ShouldContainSubstring, `"version":"1.0"`)
			st := f.svc.Status()
			So(st.Targets["a"].LastSuccessAt, ShouldEqual, f.now.Unix())
			So(st.LastCheckResult, ShouldEqual, CheckWritten)
		})

		Convey("数据未变化时跳过，导出时间不算变化", func() {
			f.check()
			f.now = f.now.Add(30 * time.Minute)
			f.check()
			So(f.a.count(), ShouldEqual, 1)
			So(f.svc.Status().LastCheckResult, ShouldEqual, CheckUnchanged)
		})

		Convey("数据变化后写入新版本", func() {
			f.check()
			f.data.Version = "1.1"
			f.check()
			So(f.a.count(), ShouldEqual, 2)
		})

		Convey("一个位置失败不影响另一个，失败的按退避重试", func() {
			f.a.setErr(errors.New("507 Insufficient Storage"))
			f.check()
			So(f.b.count(), ShouldEqual, 1)
			st := f.svc.Status()
			// 外部错误不翻译：通用失败码 + 原始细节，前端按界面语言显示失败码。
			So(st.Targets["a"].ErrorCode, ShouldEqual, ErrCodeFailed)
			So(st.Targets["a"].ErrorDetail, ShouldContainSubstring, "507")
			So(st.Targets["a"].RetryAt, ShouldEqual, f.now.Add(time.Minute).Unix())
			So(st.LastCheckResult, ShouldEqual, CheckFailed)

			Convey("退避未到期时不重试", func() {
				f.now = f.now.Add(30 * time.Second)
				f.check()
				So(f.a.count(), ShouldEqual, 1)
			})

			Convey("连续失败退避翻倍，且不超过检查间隔", func() {
				for i := 0; i < 8; i++ {
					f.now = time.Unix(f.svc.Status().Targets["a"].RetryAt, 0).UTC()
					f.check()
				}
				st := f.svc.Status()
				So(st.Targets["a"].RetryAt-f.now.Unix(), ShouldEqual, int64((30 * time.Minute).Seconds()))
				So(f.b.count(), ShouldEqual, 1)
			})

			Convey("到期重试成功后清除错误并重置退避", func() {
				f.a.setErr(nil)
				f.now = f.now.Add(time.Minute)
				f.check()
				st := f.svc.Status()
				So(f.a.count(), ShouldEqual, 2)
				So(st.Targets["a"].ErrorCode, ShouldBeEmpty)
				So(st.Targets["a"].RetryAt, ShouldEqual, 0)
				So(st.Targets["a"].LastSuccessAt, ShouldEqual, f.now.Unix())
			})
		})

		Convey("位置返回的已知失败按失败码记录，细节保留原文", func() {
			f.a.setErr(&Error{Code: ErrCodeFolderMissing, Detail: "/Volumes/Backup"})
			f.check()
			st := f.svc.Status()
			So(st.Targets["a"].ErrorCode, ShouldEqual, ErrCodeFolderMissing)
			So(st.Targets["a"].ErrorDetail, ShouldEqual, "/Volumes/Backup")
		})

		Convey("不可用的位置跳过且不记错误", func() {
			f.b.available = false
			f.check()
			So(f.b.count(), ShouldEqual, 0)
			So(f.svc.Status().Targets["b"].ErrorCode, ShouldBeEmpty)
			So(f.svc.Status().LastCheckResult, ShouldEqual, CheckWritten)
		})

		Convey("未勾选的位置不写", func() {
			f.settings.Targets = []string{"a"}
			f.check()
			So(f.b.count(), ShouldEqual, 0)
		})

		Convey("修改密码后指纹失效，下一次检查用新密码写新版本", func() {
			f.check()
			f.svc.ResetFingerprints()
			f.settings.Password = "new-pw"
			f.check()
			So(f.a.count(), ShouldEqual, 2)
			_, err := backup_svc.DecryptBackup(f.a.last().Content, "new-pw")
			So(err, ShouldBeNil)
		})

		Convey("写入进行中修改了密码：这一轮的旧密码内容不算数，下一轮用新密码重写", func() {
			f.a.onWrite = func() {
				f.a.onWrite = nil
				f.settings.Password = "new-pw"
				f.svc.ResetFingerprints()
			}
			f.check()
			f.check()
			So(f.a.count(), ShouldEqual, 2)
			_, err := backup_svc.DecryptBackup(f.a.last().Content, "new-pw")
			So(err, ShouldBeNil)
		})

		Convey("位置的写入目标变了（换文件夹 / WebDAV 地址 / GitHub 账号）视为新位置：数据未变也写，不沿用旧引用", func() {
			f.a.dest = "/old"
			f.a.ref = "gist-1"
			f.check()
			f.a.ref = ""
			f.a.setDest("/new")
			f.check()
			So(f.a.count(), ShouldEqual, 2)
			So(f.a.last().Ref, ShouldBeEmpty)
			So(f.b.count(), ShouldEqual, 1)

			Convey("新目标写入后同样按数据去重", func() {
				f.check()
				So(f.a.count(), ShouldEqual, 2)
			})
		})

		Convey("旧目标还在退避中时换了目标，新目标立即写", func() {
			f.a.dest = "/old"
			f.a.setErr(errors.New("boom"))
			f.check()
			f.a.setErr(nil)
			f.a.setDest("/new")
			f.check()
			So(f.a.count(), ShouldEqual, 2)
			So(f.svc.Status().Targets["a"].ErrorCode, ShouldBeEmpty)
		})

		Convey("没有可写的位置时不生成备份数据", func() {
			f.a.available = false
			f.b.available = false
			f.check()
			So(f.exports, ShouldEqual, 0)
			So(f.svc.Status().LastCheckResult, ShouldEqual, CheckUnchanged)
		})

		Convey("立即备份忽略「无变化」", func() {
			f.check()
			f.svc.RunCheck(context.Background(), true)
			So(f.a.count(), ShouldEqual, 2)
		})

		Convey("关闭后不写", func() {
			f.settings.Enabled = false
			f.check()
			So(f.a.count(), ShouldEqual, 0)
		})

		Convey("一轮进行中（含生成备份数据阶段）状态为检查中，结束后恢复", func() {
			var during bool
			f.onExport = func() { during = f.svc.Status().Running }
			f.check()
			So(during, ShouldBeTrue)
			So(f.svc.Status().Running, ShouldBeFalse)

			Convey("数据无变化的一轮同样显示检查中", func() {
				during = false
				f.check()
				So(f.svc.Status().LastCheckResult, ShouldEqual, CheckUnchanged)
				So(during, ShouldBeTrue)
				So(f.svc.Status().Running, ShouldBeFalse)
			})
		})

		Convey("一轮进行中收到的多次检查请求合并为本轮结束后的一轮", func() {
			f.onExport = func() {
				f.svc.Nudge()
				f.svc.Nudge()
			}
			f.check()
			f.onExport = nil
			at, ok := f.svc.nextWake()
			So(ok, ShouldBeTrue)
			So(at, ShouldEqual, f.now.Add(2*time.Second))
			f.now = at
			f.check()
			at, _ = f.svc.nextWake()
			So(at, ShouldEqual, f.now.Add(30*time.Minute))
		})

		Convey("生成备份数据失败时所有位置都不写并记录原因", func() {
			f.exportErr = errors.New("decrypt credential failed")
			f.check()
			So(f.a.count(), ShouldEqual, 0)
			st := f.svc.Status()
			So(st.LastCheckResult, ShouldEqual, CheckFailed)
			So(st.LastCheckErrorCode, ShouldEqual, ErrCodeExportFailed)
			So(st.LastCheckErrorDetail, ShouldContainSubstring, "decrypt credential failed")
		})

		Convey("凭据无法解密时记录专门的失败码，细节写明是哪个凭据", func() {
			f.exportErr = fmt.Errorf("导出凭据失败: %w", &backup_svc.UndecryptableCredentialError{
				ID: 7, Name: "old-laptop-key", Field: "password", Err: errors.New("cipher: message authentication failed"),
			})
			f.check()
			So(f.a.count(), ShouldEqual, 0)
			st := f.svc.Status()
			So(st.LastCheckResult, ShouldEqual, CheckFailed)
			So(st.LastCheckErrorCode, ShouldEqual, ErrCodeCredentialUndecryptable)
			So(st.LastCheckErrorDetail, ShouldEqual, "old-laptop-key (ID 7)")
		})

		Convey("位置返回的引用（Gist ID）被记住并在下次传回", func() {
			f.a.ref = "gist-1"
			f.check()
			f.a.ref = ""
			f.data.Version = "2"
			f.check()
			So(f.a.last().Ref, ShouldEqual, "gist-1")
		})

		Convey("状态持久化：重启后不因重启重复上传", func() {
			f.check()
			g := &fixture{}
			*g = *f
			g.a = &fakeTarget{id: "a", available: true}
			g.b = &fakeTarget{id: "b", available: true}
			g.svc = New(Options{
				Now:          func() time.Time { return f.now },
				LoadSettings: func() (Settings, error) { return f.settings, nil },
				Export: func(context.Context, ClientSnapshot) (*backup_svc.BackupData, error) {
					clone := *f.data
					return &clone, nil
				},
				Targets:   []Target{g.a, g.b},
				StatePath: f.statePath,
			})
			g.svc.SetClientSnapshot(ClientSnapshot{})
			g.check()
			So(g.a.count(), ShouldEqual, 0)
			So(g.svc.Status().Targets["a"].LastSuccessAt, ShouldEqual, f.now.Unix())
		})
	})
}

func TestNextWake(t *testing.T) {
	Convey("下一次唤醒时间", t, func() {
		f := newFixture(t)

		Convey("未收到前端快照前不安排检查", func() {
			svc := New(Options{
				Now:          func() time.Time { return f.now },
				LoadSettings: func() (Settings, error) { return f.settings, nil },
				Targets:      []Target{f.a},
				StatePath:    filepath.Join(t.TempDir(), "s.json"),
			})
			_, ok := svc.nextWake()
			So(ok, ShouldBeFalse)
		})

		Convey("收到快照后立即检查一次，此后按间隔", func() {
			at, ok := f.svc.nextWake()
			So(ok, ShouldBeTrue)
			So(at, ShouldEqual, f.now)
			f.check()
			at, _ = f.svc.nextWake()
			So(at, ShouldEqual, f.now.Add(30*time.Minute))
		})

		Convey("重试时间早于下一次检查时提前唤醒", func() {
			f.a.setErr(errors.New("boom"))
			f.check()
			at, _ := f.svc.nextWake()
			So(at, ShouldEqual, f.now.Add(time.Minute))
		})

		Convey("失败后变为不可用的位置不再安排重试", func() {
			f.a.setErr(errors.New("boom"))
			f.check()
			f.a.available = false
			f.now = f.now.Add(2 * time.Minute)
			f.check()
			at, ok := f.svc.nextWake()
			So(ok, ShouldBeTrue)
			So(at, ShouldEqual, f.now.Add(30*time.Minute))
		})

		Convey("请求检查在 2 秒防抖后唤醒", func() {
			f.check()
			f.svc.Nudge()
			at, _ := f.svc.nextWake()
			So(at, ShouldEqual, f.now.Add(2*time.Second))
		})

		Convey("关闭时不安排检查", func() {
			f.settings.Enabled = false
			_, ok := f.svc.nextWake()
			So(ok, ShouldBeFalse)
		})
	})
}

func TestLoopRunsAfterFirstSnapshot(t *testing.T) {
	Convey("后台调度：收到前端快照后执行第一次检查", t, func() {
		a := &fakeTarget{id: "a", available: true}
		svc := New(Options{
			Now: time.Now,
			LoadSettings: func() (Settings, error) {
				return Settings{Enabled: true, Password: "pw", Interval: time.Hour, Keep: 10, Targets: []string{"a"}}, nil
			},
			Export: func(context.Context, ClientSnapshot) (*backup_svc.BackupData, error) {
				return &backup_svc.BackupData{Version: "1.0"}, nil
			},
			Targets:   []Target{a},
			StatePath: filepath.Join(t.TempDir(), "s.json"),
		})
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		svc.Start(ctx)

		time.Sleep(200 * time.Millisecond)
		So(a.count(), ShouldEqual, 0)

		svc.SetClientSnapshot(ClientSnapshot{Shortcuts: `{"k":1}`})
		deadline := time.Now().Add(20 * time.Second)
		for (a.count() == 0 || svc.Status().Running) && time.Now().Before(deadline) {
			time.Sleep(50 * time.Millisecond)
		}
		So(a.count(), ShouldEqual, 1)
		svc.Stop()
	})
}

func TestRunCheck_ConcurrentTargetsAndEmptyPassword(t *testing.T) {
	Convey("自动备份并发写入与空密码校验", t, func() {
		Convey("多个启用目标并发执行，单目标阻塞不阻塞其他目标且透传 ctx", func() {
			f := newFixture(t)
			bStarted := make(chan struct{})
			aDone := make(chan struct{})
			type serviceTestCtxKey struct{}
			ctxWithVal := context.WithValue(context.Background(), serviceTestCtxKey{}, "trace")
			var gotCtxA, gotCtxB context.Context

			f.a.onWriteCx = func(ctx context.Context) error {
				gotCtxA = ctx
				select {
				case <-bStarted:
					close(aDone)
					return nil
				case <-time.After(3 * time.Second):
					return errors.New("target a blocked waiting for target b (targets not concurrent)")
				}
			}
			f.b.onWriteCx = func(ctx context.Context) error {
				gotCtxB = ctx
				close(bStarted)
				<-aDone
				return nil
			}

			f.svc.RunCheck(ctxWithVal, false)
			So(f.a.count(), ShouldEqual, 1)
			So(f.b.count(), ShouldEqual, 1)
			So(gotCtxA, ShouldEqual, ctxWithVal)
			So(gotCtxB, ShouldEqual, ctxWithVal)
			So(f.svc.Status().LastCheckResult, ShouldEqual, CheckWritten)
		})

		Convey("空密码时拒绝执行备份并记录加密失败码", func() {
			f := newFixture(t)
			f.settings.Password = ""
			f.check()
			So(f.a.count(), ShouldEqual, 0)
			So(f.b.count(), ShouldEqual, 0)
			st := f.svc.Status()
			So(st.LastCheckResult, ShouldEqual, CheckFailed)
			So(st.LastCheckErrorCode, ShouldEqual, ErrCodeEncryptFailed)
		})
	})
}
