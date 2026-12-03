package ssh

import (
	"testing"

	"github.com/opskat/opskat/internal/pkg/dirsync"
	"github.com/opskat/opskat/internal/service/ssh_svc"
)

func TestSyncCallsReturnSessionNotFoundForUnknownID(t *testing.T) {
	s := &SSH{manager: ssh_svc.NewManager()}

	for name, call := range map[string]func() error{
		"ChangeSSHDirectory": func() error { return s.ChangeSSHDirectory("nonexistent", "/tmp") },
		"EnableSSHSync":      func() error { return s.EnableSSHSync("nonexistent") },
	} {
		err := call()
		if err == nil {
			t.Fatalf("%s: expected error, got nil", name)
		}
		if err.Error() != dirsync.CodeSessionNotFound {
			t.Fatalf("%s: expected SessionNotFound code, got %q", name, err.Error())
		}
	}
}

func TestGetSSHServerStatusReturnsSessionNotFoundForUnknownID(t *testing.T) {
	s := &SSH{manager: ssh_svc.NewManager()}
	_, err := s.GetSSHServerStatus("nonexistent")
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	if err.Error() != "会话不存在: nonexistent" {
		t.Fatalf("unexpected error: %v", err)
	}
}
