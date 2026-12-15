package ssh

import (
	"sync"
	"testing"
	"time"

	"github.com/opskat/opskat/internal/service/sftp_svc"
	"github.com/opskat/opskat/internal/service/ssh_svc"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestOpenTransferSessionReusesConnectedTerminal(t *testing.T) {
	host, port, _, allowShellReply := startControllableSSHServer(t)
	close(allowShellReply)

	mgr := ssh_svc.NewManager()
	s := &SSH{manager: mgr, sftp: sftp_svc.NewService(mgr), lang: stubLang("zh-CN")}
	var mu sync.Mutex
	var events []string
	s.emit = func(event string, _ any) {
		mu.Lock()
		events = append(events, event)
		mu.Unlock()
	}

	terminalID, err := mgr.Connect(ssh_svc.ConnectConfig{
		Host:     host,
		Port:     port,
		Username: "tester",
		AuthType: "password",
		Password: "secret",
		AssetID:  7,
		Cols:     80,
		Rows:     24,
	})
	require.NoError(t, err)
	t.Cleanup(func() { mgr.Disconnect(terminalID) })

	info, err := s.OpenTransferSession(7)
	require.NoError(t, err)
	assert.True(t, info.Reused)
	assert.NotEmpty(t, info.SessionID)
	assert.NotEqual(t, terminalID, info.SessionID)

	terminal, ok := mgr.GetSession(terminalID)
	require.True(t, ok)
	reused, ok := mgr.GetSession(info.SessionID)
	require.True(t, ok)
	assert.Same(t, terminal.Client(), reused.Client())

	s.DisconnectSSH(info.SessionID)
	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		for _, e := range events {
			if e == "ssh:closed:"+info.SessionID {
				return true
			}
		}
		return false
	}, time.Second, 10*time.Millisecond, "关闭复用会话应发出 ssh:closed 事件")
	assert.False(t, terminal.IsClosed(), "关闭传输会话不影响原终端")
}
