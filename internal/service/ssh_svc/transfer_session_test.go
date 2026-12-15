package ssh_svc

import (
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/opskat/opskat/internal/pkg/sftpio/sftpiotest"
	"github.com/pkg/sftp"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/ssh"
)

// startSFTPCapableSSHServer 起一个进程内 sshd：交互式会话应答 pty-req/shell，
// subsystem sftp 请求交给真实的 pkg/sftp 服务端（根目录为临时目录）。
func startSFTPCapableSSHServer(t *testing.T) (string, string) {
	t.Helper()
	root := t.TempDir()
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(newTestHostKey(t))
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				sc, chans, reqs, err := ssh.NewServerConn(raw, cfg)
				if err != nil {
					_ = raw.Close()
					return
				}
				defer func() { _ = sc.Close() }()
				go ssh.DiscardRequests(reqs)
				for nc := range chans {
					if nc.ChannelType() != "session" {
						_ = nc.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					ch, chReqs, err := nc.Accept()
					if err != nil {
						continue
					}
					go serveSFTPTestChannel(ch, chReqs, root)
				}
			}()
		}
	}()
	return ln.Addr().String(), root
}

func serveSFTPTestChannel(ch ssh.Channel, reqs <-chan *ssh.Request, root string) {
	for req := range reqs {
		switch req.Type {
		case "pty-req", "env":
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "shell":
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
			go func() { _, _ = io.Copy(ch, ch) }()
		case "subsystem":
			if len(req.Payload) >= 4 && string(req.Payload[4:]) == "sftp" {
				if req.WantReply {
					_ = req.Reply(true, nil)
				}
				server, err := sftp.NewServer(ch, sftp.WithServerWorkingDirectory(root))
				if err == nil {
					_ = server.Serve()
					_ = server.Close()
				}
				_ = ch.Close()
				return
			}
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}
}

func readSFTPFile(t *testing.T, client *sftp.Client, remotePath string) string {
	t.Helper()
	f, err := client.Open(remotePath)
	require.NoError(t, err)
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(f)
	require.NoError(t, err)
	return string(data)
}

func TestNewSFTPSessionFromReusesSharedConnectionAndSurvivesTerminalClose(t *testing.T) {
	addr, root := startSFTPCapableSSHServer(t)
	client, err := ssh.Dial("tcp", addr, &ssh.ClientConfig{
		User:            "u",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	})
	require.NoError(t, err)
	shared := newSharedClient(client, nil, 0)
	m := NewManager()
	terminal, err := m.createSession(shared, 42, 80, 24, func(string, []byte) {}, nil, nil, "")
	require.NoError(t, err)
	t.Cleanup(func() { m.Disconnect(terminal.ID) })

	var mu sync.Mutex
	var closedIDs []string
	sftpSessionID, err := m.NewSFTPSessionFrom(terminal.ID, func(sid string) {
		mu.Lock()
		closedIDs = append(closedIDs, sid)
		mu.Unlock()
	})
	require.NoError(t, err)
	sftpSess, ok := m.GetSession(sftpSessionID)
	require.True(t, ok)
	assert.False(t, sftpSess.interactive, "复用会话不是交互式终端")
	assert.Nil(t, sftpSess.session, "复用会话不持有自己的 SSH channel")
	assert.Same(t, terminal.Client(), sftpSess.Client(), "复用会话与终端共享同一底层连接")

	require.NoError(t, os.WriteFile(filepath.Join(root, "before.txt"), []byte("before"), 0o644))
	require.NoError(t, os.WriteFile(filepath.Join(root, "after.txt"), []byte("after"), 0o644))
	sftpClient, err := sftp.NewClient(sftpSess.Client())
	require.NoError(t, err)
	t.Cleanup(func() { _ = sftpClient.Close() })

	assert.Equal(t, "before", readSFTPFile(t, sftpClient, sftpiotest.RemotePath(filepath.Join(root, "before.txt"))))

	done := clientDone(client)
	m.Disconnect(terminal.ID)
	assert.True(t, terminal.IsClosed())
	select {
	case <-done:
		t.Fatal("关闭原终端后底层共享连接不应被关闭")
	default:
	}

	assert.Equal(t, "after", readSFTPFile(t, sftpClient, sftpiotest.RemotePath(filepath.Join(root, "after.txt"))),
		"关闭原终端后复用会话上的 SFTP 仍应可用")

	m.Disconnect(sftpSessionID)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("全部会话关闭后底层连接应被关闭")
	}
	require.Eventually(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(closedIDs) == 1 && closedIDs[0] == sftpSessionID
	}, time.Second, 10*time.Millisecond, "关闭复用会话应触发 onClosed 回调")
}

func TestFindInteractiveSessionByAssetSkipsSFTPOnlyAndClosed(t *testing.T) {
	m := NewManager()
	m.sessions.Store("closed", &Session{ID: "closed", AssetID: 1, interactive: true, closed: true})
	m.sessions.Store("sftp-only", &Session{ID: "sftp-only", AssetID: 1})
	m.sessions.Store("b", &Session{ID: "b", AssetID: 1, interactive: true})
	m.sessions.Store("a", &Session{ID: "a", AssetID: 1, interactive: true})
	m.sessions.Store("other-asset", &Session{ID: "other-asset", AssetID: 2, interactive: true})

	id, ok := m.FindInteractiveSessionByAsset(1)
	require.True(t, ok)
	assert.Equal(t, "a", id, "按资产找到活跃交互终端，跳过 SFTP-only 与已关闭会话")

	_, ok = m.FindInteractiveSessionByAsset(3)
	assert.False(t, ok, "没有会话的资产不应命中")
	_, ok = m.FindInteractiveSessionByAsset(0)
	assert.False(t, ok, "非法资产 ID 不应命中")
}

func TestNewSFTPSessionFromNotifiesOnUnderlyingDisconnect(t *testing.T) {
	addr, _ := startSFTPCapableSSHServer(t)
	client, err := ssh.Dial("tcp", addr, &ssh.ClientConfig{
		User:            "u",
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	})
	require.NoError(t, err)
	shared := newSharedClient(client, nil, 0)
	m := NewManager()
	terminal, err := m.createSession(shared, 42, 80, 24, func(string, []byte) {}, nil, nil, "")
	require.NoError(t, err)
	t.Cleanup(func() { m.Disconnect(terminal.ID) })

	closedCh := make(chan string, 1)
	sftpSessionID, err := m.NewSFTPSessionFrom(terminal.ID, func(sid string) {
		closedCh <- sid
	})
	require.NoError(t, err)

	// 模拟底层 SSH 传输中途断开
	require.NoError(t, client.Close())

	select {
	case sid := <-closedCh:
		assert.Equal(t, sftpSessionID, sid)
	case <-time.After(2 * time.Second):
		t.Fatal("底层 SSH 连接断开后，无 PTY 的 SFTP 会话应触发 onClosed")
	}

	require.Eventually(t, func() bool {
		_, exists := m.GetSession(sftpSessionID)
		return !exists
	}, time.Second, 10*time.Millisecond, "底层断开后会话应从 Manager 移除")
}

func TestNewSFTPSessionFromRejectsClosedSharedClient(t *testing.T) {
	m := NewManager()
	shared := &sharedClient{closed: true, refCount: 0}
	m.sessions.Store("raced", &Session{ID: "raced", AssetID: 7, shared: shared})

	id, err := m.NewSFTPSessionFrom("raced", nil)
	require.Error(t, err, "底层 sharedClient 已关闭时不得继续增加引用并注册死会话")
	assert.Empty(t, id)
	assert.Equal(t, 0, shared.refCount)
}
