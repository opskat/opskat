package system

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opskat/opskat/internal/bootstrap"
	"github.com/opskat/opskat/internal/service/auto_backup_svc"
	"github.com/opskat/opskat/internal/service/backup_svc"
	"github.com/opskat/opskat/internal/service/credential_svc"
)

// moveRejectingWebDAV 是一个支持 MKCOL / PUT / DELETE / PROPFIND、MOVE 按 moveStatus 答复的 WebDAV 服务器；
// moveStatus 为 0 时 MOVE 成功。
type moveRejectingWebDAV struct {
	moveStatus atomic.Int32
}

func (d *moveRejectingWebDAV) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case "MKCOL", http.MethodPut:
		w.WriteHeader(http.StatusCreated)
	case "MOVE":
		if st := d.moveStatus.Load(); st != 0 {
			w.WriteHeader(int(st))
			return
		}
		w.WriteHeader(http.StatusCreated)
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
	case "PROPFIND":
		w.WriteHeader(207)
		_, _ = w.Write([]byte(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>`))
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func newMoveRejectingWebDAV(t *testing.T, moveStatus int) (*moveRejectingWebDAV, string) {
	t.Helper()
	dav := &moveRejectingWebDAV{}
	dav.moveStatus.Store(int32(moveStatus))
	srv := httptest.NewServer(dav)
	t.Cleanup(srv.Close)
	return dav, srv.URL + "/dav/"
}

func webDAVInput(url string) WebDAVSaveInput {
	return WebDAVSaveInput{URL: url, AuthType: string(backup_svc.WebDAVAuthNone)}
}

func enableWebDAVAutoBackup() AutoBackupSaveInput {
	return AutoBackupSaveInput{
		Enabled:         true,
		Password:        "backup-pw",
		IntervalMinutes: 30,
		Keep:            10,
		Targets:         []string{"webdav"},
	}
}

func TestWebDAVWithoutMovePassesConnectionTestButCannotBeUsedForAutoBackup(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	_, url := newMoveRejectingWebDAV(t, http.StatusMethodNotAllowed)

	res, err := s.TestWebDAVConfig(webDAVInput(url))
	if err != nil {
		t.Fatalf("a server that only lacks MOVE must pass the connection test, got %v", err)
	}
	if res.MoveSupported {
		t.Fatalf("connection test must report MOVE as unsupported")
	}
	if err := s.SaveWebDAVConfig(webDAVInput(url)); err != nil {
		t.Fatalf("SaveWebDAVConfig: %v", err)
	}

	for _, c := range []struct{ lang, want string }{
		{"en", "doesn't support MOVE"},
		{"zh-CN", "不支持 MOVE"},
	} {
		s.SetLanguage(c.lang)
		err := s.SaveAutoBackupSettings(enableWebDAVAutoBackup())
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Fatalf("%s: enabling auto backup on a MOVE-less WebDAV must be rejected with %q, got %v", c.lang, c.want, err)
		}
	}
	if cfg := bootstrap.GetConfig(); cfg.AutoBackupEnabled {
		t.Fatalf("rejected save must not enable auto backup")
	}

	// 关掉自动备份不需要 MOVE：即使 WebDAV 仍勾选着也能保存。
	off := enableWebDAVAutoBackup()
	off.Enabled = false
	if err := s.SaveAutoBackupSettings(off); err != nil {
		t.Fatalf("turning auto backup off must not be blocked by the MOVE answer: %v", err)
	}
}

func TestAutoBackupSaveIsNotBlockedWithoutADefiniteMoveAnswer(t *testing.T) {
	t.Run("connection test hit a transient MOVE failure", func(t *testing.T) {
		s := newAutoBackupTestSystem(t)
		_, url := newMoveRejectingWebDAV(t, http.StatusBadGateway)
		if _, err := s.TestWebDAVConfig(webDAVInput(url)); err == nil {
			t.Fatalf("a 502 on MOVE is a failure, not a capability answer")
		}
		if err := s.SaveWebDAVConfig(webDAVInput(url)); err != nil {
			t.Fatalf("SaveWebDAVConfig: %v", err)
		}
		if err := s.SaveAutoBackupSettings(enableWebDAVAutoBackup()); err != nil {
			t.Fatalf("transient failure must not block saving: %v", err)
		}
	})

	t.Run("server is unreachable when saving", func(t *testing.T) {
		s := newAutoBackupTestSystem(t)
		srv := httptest.NewServer(http.NotFoundHandler())
		url := srv.URL + "/dav/"
		srv.Close()
		if err := s.SaveWebDAVConfig(webDAVInput(url)); err != nil {
			t.Fatalf("SaveWebDAVConfig: %v", err)
		}
		if err := s.SaveAutoBackupSettings(enableWebDAVAutoBackup()); err != nil {
			t.Fatalf("an unreachable server must not block saving: %v", err)
		}
	})

	t.Run("server gained MOVE support and was tested again", func(t *testing.T) {
		s := newAutoBackupTestSystem(t)
		dav, url := newMoveRejectingWebDAV(t, http.StatusNotImplemented)
		if _, err := s.TestWebDAVConfig(webDAVInput(url)); err != nil {
			t.Fatalf("TestWebDAVConfig: %v", err)
		}
		if err := s.SaveWebDAVConfig(webDAVInput(url)); err != nil {
			t.Fatalf("SaveWebDAVConfig: %v", err)
		}
		dav.moveStatus.Store(0)
		res, err := s.TestWebDAVConfig(webDAVInput(url))
		if err != nil || !res.MoveSupported {
			t.Fatalf("retest: res=%+v err=%v", res, err)
		}
		if err := s.SaveAutoBackupSettings(enableWebDAVAutoBackup()); err != nil {
			t.Fatalf("a server that now supports MOVE must not be blocked: %v", err)
		}
	})

	t.Run("switched to another server", func(t *testing.T) {
		s := newAutoBackupTestSystem(t)
		_, noMove := newMoveRejectingWebDAV(t, http.StatusMethodNotAllowed)
		_, other := newMoveRejectingWebDAV(t, 0)
		if _, err := s.TestWebDAVConfig(webDAVInput(noMove)); err != nil {
			t.Fatalf("TestWebDAVConfig: %v", err)
		}
		if err := s.SaveWebDAVConfig(webDAVInput(other)); err != nil {
			t.Fatalf("SaveWebDAVConfig: %v", err)
		}
		if err := s.SaveAutoBackupSettings(enableWebDAVAutoBackup()); err != nil {
			t.Fatalf("the MOVE answer of another server must not block saving: %v", err)
		}
	})
}

func TestAutoBackupRunReportsMoveUnsupportedWebDAV(t *testing.T) {
	s := newAutoBackupTestSystem(t)
	s.autoBackup = auto_backup_svc.New(auto_backup_svc.Options{
		Now: time.Now,
		LoadSettings: func() (auto_backup_svc.Settings, error) {
			return auto_backup_svc.LoadSettings(credential_svc.Default())
		},
		Export: func(context.Context, auto_backup_svc.ClientSnapshot) (*backup_svc.BackupData, error) {
			return &backup_svc.BackupData{Version: "1.0"}, nil
		},
		Targets:   auto_backup_svc.Targets(),
		StatePath: filepath.Join(t.TempDir(), "state.json"),
	})
	_, url := newMoveRejectingWebDAV(t, http.StatusMethodNotAllowed)
	// 没测过连接就直接保存：保存时不知道服务器不支持 MOVE，由运行结果报告。
	if err := s.SaveWebDAVConfig(webDAVInput(url)); err != nil {
		t.Fatalf("SaveWebDAVConfig: %v", err)
	}
	if err := s.SaveAutoBackupSettings(enableWebDAVAutoBackup()); err != nil {
		t.Fatalf("SaveAutoBackupSettings: %v", err)
	}
	s.autoBackup.SetClientSnapshot(auto_backup_svc.ClientSnapshot{})
	if err := s.RunAutoBackupNow(); err != nil {
		t.Fatalf("RunAutoBackupNow: %v", err)
	}

	st, err := s.GetAutoBackupStatus()
	if err != nil {
		t.Fatalf("GetAutoBackupStatus: %v", err)
	}
	for _, ts := range st.Targets {
		if ts.ID != "webdav" {
			continue
		}
		if ts.ErrorCode != auto_backup_svc.ErrCodeWebDAVMoveUnsupported {
			t.Fatalf("webdav target error code = %q (detail %q), want %q", ts.ErrorCode, ts.ErrorDetail, auto_backup_svc.ErrCodeWebDAVMoveUnsupported)
		}
		return
	}
	t.Fatalf("webdav target missing from status: %+v", st.Targets)
}
