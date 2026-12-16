// Package k8stest 提供测试用的假 K8s exec 端点：在 httptest 服务上接受 SPDY 升级，
// 按 kubelet 的 v4 协议收发 stdin / stdout / error / resize 流，让 exec 会话的测试走真实的 client-go 执行器。
// 交互式（TTY）exec 由 NewExecServer 的 run 处理，非 TTY 的 exec（如会话结束时的清理）由 RunNonTTY 处理。
package k8stest

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	remotecommandconsts "k8s.io/apimachinery/pkg/util/remotecommand"
	"k8s.io/streaming/pkg/httpstream"
	"k8s.io/streaming/pkg/httpstream/spdy"
)

// TerminalSize 是 resize 流上的一条尺寸消息。
type TerminalSize struct {
	Width  uint16
	Height uint16
}

// ExecSession 是一次被接受的 exec：Stdin / Stdout 已就绪（请求不带 stdin 时 Stdin 直接读到 EOF），
// Resizes 收到客户端发来的尺寸。
type ExecSession struct {
	Request *http.Request
	Stdin   io.Reader
	Stdout  io.Writer
	Resizes <-chan TerminalSize
	// Failure 非空时，会话返回后在 error 流上报告这条失败（而不是退出码），模拟运行时无法启动命令。
	Failure string
}

// Command 是请求里要运行的命令（exec 的 command 查询参数）。
func (s *ExecSession) Command() []string { return s.Request.URL.Query()["command"] }

// ExecFunc 运行一次会话并返回退出码；0 = 正常退出。
type ExecFunc func(s *ExecSession) int

// EchoUntilExit 把 stdin 按行回显到 stdout，读到 "exit" 一行时以 0 退出。
func EchoUntilExit(s *ExecSession) int {
	scanner := bufio.NewScanner(s.Stdin)
	for scanner.Scan() {
		line := scanner.Text()
		if line == "exit" {
			return 0
		}
		_, _ = fmt.Fprintf(s.Stdout, "%s\n", line)
	}
	return 0
}

// ExecServer 是假 exec 端点。
type ExecServer struct {
	Server *httptest.Server
	// Other 处理非 exec 的请求（例如读取 Pod 状态）；nil 时回 404。
	Other http.Handler
	// RunNonTTY 运行非 TTY 的 exec；nil 时立即以 0 退出。
	RunNonTTY ExecFunc

	mu       sync.Mutex
	requests []*http.Request
	run      ExecFunc
	ended    chan struct{}
}

// NewExecServer 启动假 exec 端点（TLS 时用 httptest 的自签证书）；run 为 nil 时使用 EchoUntilExit。
func NewExecServer(t *testing.T, tls bool, run ExecFunc) *ExecServer {
	if run == nil {
		run = EchoUntilExit
	}
	s := &ExecServer{run: run, ended: make(chan struct{}, 16)}
	handler := http.HandlerFunc(s.serve)
	if tls {
		s.Server = httptest.NewTLSServer(handler)
	} else {
		s.Server = httptest.NewServer(handler)
	}
	t.Cleanup(s.Server.Close)
	return s
}

// Host 是服务实际监听的 host:port，供测试拨号器把请求转到这里。
func (s *ExecServer) Host() string {
	u, _ := url.Parse(s.Server.URL)
	return u.Host
}

// CAPEM 是 TLS 服务自签证书的 PEM，用作 kubeconfig 的 CA。
func (s *ExecServer) CAPEM() []byte {
	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: s.Server.Certificate().Raw})
}

// Requests 返回收到的 exec 请求（升级前的原始请求）。
func (s *ExecServer) Requests() []*http.Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*http.Request(nil), s.requests...)
}

// Commands 按收到的顺序返回交互式（tty 为 true）或非交互式 exec 请求的命令。
func (s *ExecServer) Commands(tty bool) [][]string {
	var out [][]string
	for _, r := range s.Requests() {
		if isTTY(r) == tty {
			out = append(out, r.URL.Query()["command"])
		}
	}
	return out
}

func isTTY(r *http.Request) bool { return r.URL.Query().Get("tty") == "true" }

// WaitEnded 等一次交互式（TTY）会话在服务端结束（命令返回或客户端断开），超时返回 false；非 TTY 的 exec 不计。
func (s *ExecServer) WaitEnded(timeout time.Duration) bool {
	select {
	case <-s.ended:
		return true
	case <-time.After(timeout):
		return false
	}
}

func (s *ExecServer) serve(w http.ResponseWriter, req *http.Request) {
	if !strings.HasSuffix(req.URL.Path, "/exec") {
		if s.Other == nil {
			http.NotFound(w, req)
			return
		}
		s.Other.ServeHTTP(w, req)
		return
	}
	s.mu.Lock()
	s.requests = append(s.requests, req.Clone(req.Context()))
	s.mu.Unlock()
	run := s.run
	if !isTTY(req) {
		run = s.RunNonTTY
		if run == nil {
			run = func(*ExecSession) int { return 0 }
		}
	} else {
		defer func() { s.ended <- struct{}{} }()
	}

	if _, err := httpstream.Handshake(req, w, []string{remotecommandconsts.StreamProtocolV4Name}); err != nil {
		return
	}
	var (
		mu      sync.Mutex
		streams = map[string]httpstream.Stream{}
		replies = map[string]<-chan struct{}{}
		arrived = make(chan struct{}, 8)
	)
	resizes := make(chan TerminalSize, 16)
	conn := spdy.NewResponseUpgrader().UpgradeResponse(w, req, func(stream httpstream.Stream, replySent <-chan struct{}) error {
		kind := stream.Headers().Get(corev1.StreamType)
		if kind == corev1.StreamTypeResize {
			go decodeResizes(stream, resizes)
		}
		mu.Lock()
		streams[kind] = stream
		replies[kind] = replySent
		mu.Unlock()
		arrived <- struct{}{}
		return nil
	})
	if conn == nil {
		return
	}
	defer func() { _ = conn.Close() }()

	// 与 kubelet 一样按请求参数确定客户端要建哪些流（TTY 会话含 resize 流）。
	expected := []string{corev1.StreamTypeError}
	q := req.URL.Query()
	for param, kind := range map[string]string{
		"stdin": corev1.StreamTypeStdin, "stdout": corev1.StreamTypeStdout,
		"stderr": corev1.StreamTypeStderr, "tty": corev1.StreamTypeResize,
	} {
		if q.Get(param) == "true" {
			expected = append(expected, kind)
		}
	}
	ready := func() bool {
		mu.Lock()
		defer mu.Unlock()
		// 先等齐客户端要建的流再运行命令。
		for _, kind := range expected {
			if streams[kind] == nil {
				return false
			}
		}
		return true
	}
	for !ready() {
		select {
		case <-arrived:
		case <-conn.CloseChan():
			return
		case <-time.After(5 * time.Second):
			return
		}
	}
	// 与 kubelet 一样等所有流的 SYN_REPLY 真正发出（replySent 关闭）后再运行命令：
	// 否则命令瞬间结束会先拆连接，尚未收到回复的流在客户端变成 Stream reset。
	for _, kind := range expected {
		mu.Lock()
		replySent := replies[kind]
		mu.Unlock()
		select {
		case <-replySent:
		case <-conn.CloseChan():
			return
		case <-time.After(5 * time.Second):
			return
		}
	}

	var stdin io.Reader = strings.NewReader("")
	if streams[corev1.StreamTypeStdin] != nil {
		stdin = streams[corev1.StreamTypeStdin]
	}
	session := &ExecSession{
		Request: req,
		Stdin:   stdin,
		Stdout:  streams[corev1.StreamTypeStdout],
		Resizes: resizes,
	}
	done := make(chan int, 1)
	go func() { done <- run(session) }()
	select {
	case code := <-done:
		if session.Failure != "" {
			writeFailure(streams[corev1.StreamTypeError], session.Failure)
		} else {
			writeExitStatus(streams[corev1.StreamTypeError], code)
		}
		_ = streams[corev1.StreamTypeStdout].Close()
	case <-conn.CloseChan():
	}
}

func decodeResizes(stream io.Reader, out chan<- TerminalSize) {
	dec := json.NewDecoder(stream)
	for {
		var size TerminalSize
		if err := dec.Decode(&size); err != nil {
			return
		}
		out <- size
	}
}

// writeExitStatus 按 v4 协议在 error 流上写退出状态：0 为成功，否则带退出码的 NonZeroExitCode。
func writeExitStatus(stream io.WriteCloser, code int) {
	status := metav1.Status{Status: metav1.StatusSuccess}
	if code != 0 {
		status = metav1.Status{
			Status:  metav1.StatusFailure,
			Reason:  remotecommandconsts.NonZeroExitCodeReason,
			Message: fmt.Sprintf("command terminated with non-zero exit code: %d", code),
			Details: &metav1.StatusDetails{Causes: []metav1.StatusCause{{
				Type: remotecommandconsts.ExitCodeCauseType, Message: strconv.Itoa(code),
			}}},
		}
	}
	data, _ := json.Marshal(status)
	_, _ = stream.Write(data)
	_ = stream.Close()
}

// writeFailure 在 error 流上写一条非退出码的失败状态（运行时错误）。
func writeFailure(stream io.WriteCloser, message string) {
	data, _ := json.Marshal(metav1.Status{Status: metav1.StatusFailure, Reason: metav1.StatusReasonInternalError, Message: message})
	_, _ = stream.Write(data)
	_ = stream.Close()
}

// Kubeconfig 生成指向 server 的 kubeconfig；caPEM 非空时写入 certificate-authority-data 与 tls-server-name。
func Kubeconfig(server string, caPEM []byte, tlsServerName string) string {
	cluster := fmt.Sprintf("    server: %s\n", server)
	if len(caPEM) > 0 {
		cluster += fmt.Sprintf("    certificate-authority-data: %s\n", base64.StdEncoding.EncodeToString(caPEM))
	}
	if tlsServerName != "" {
		cluster += fmt.Sprintf("    tls-server-name: %s\n", tlsServerName)
	}
	return `apiVersion: v1
kind: Config
clusters:
- name: test
  cluster:
` + cluster + `contexts:
- name: test
  context:
    cluster: test
    user: test
current-context: test
users:
- name: test
  user:
    token: test-token
`
}
