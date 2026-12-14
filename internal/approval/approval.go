package approval

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"path/filepath"
	"sync"
	"sync/atomic"

	"github.com/cago-frame/cago/pkg/logger"
	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/localipc"
	"go.uber.org/zap"
)

// BatchItem 批量执行中的单条操作
type BatchItem struct {
	Type string `json:"type"` // 审批类型，由 permission.ApprovalTypeFor(资产类型) 得出：
	// "exec"|"serial"|"sql"|"redis"|"etcd"|"mongo"|"kafka"|"k8s"|"oss"，扩展资产是它的扩展类型名
	AssetID   int64  `json:"asset_id"`
	AssetName string `json:"asset_name"`
	Command   string `json:"command"`
	// Detail 是这一条的补充说明，供折叠摘要展示"两端基点"一类信息（如 cp 的
	// "opsctl cp <src> → <dst>"）；batch_exec 的命令条目不产出，留空。
	Detail string `json:"detail"`
	// Action / Resource / Resources / RememberPattern: the same classification
	// ApprovalRequest carries, set only for an item on an extension asset its extension
	// classified (permission.ApprovalItemFor). The approver sees the action and
	// resources; RememberPattern is the item's rule subject (the policy allow line of
	// NEEDS AUTHORIZATION) — batch itself offers no "always allow".
	Action          string   `json:"action,omitempty"`
	Resource        string   `json:"resource,omitempty"`
	Resources       []string `json:"resources,omitempty"`
	RememberPattern string   `json:"remember_pattern,omitempty"`
	// Review 是这一条的模型审核结果（辅助审批下审核未通过或失败时才有）。
	Review *aictx.ReviewInfo `json:"review,omitempty"`
	// UnmatchedSubCmds 记录 shell 复合命令中未命中放行规则的子命令，供审批界面精准提示原因。
	UnmatchedSubCmds []string `json:"unmatched_sub_cmds,omitempty"`
}

// ApprovalRequest is sent from opsctl to the desktop app.
type ApprovalRequest struct {
	Token       string        `json:"token,omitempty"`      // 认证 token
	Type        string        `json:"type"`                 // "exec"|"cp"|"create"|"update"|"delete"|"grant"|"batch"|"ext_dev_install"|"ext_store_search"|"ext_store_install"
	Kind        string        `json:"kind,omitempty"`       // 可选审批能力收窄（如 "once" / "delete"），服务端只允许收窄不允许放宽
	CheckType   string        `json:"check_type,omitempty"` // internal permission face; cp keeps read/write direction while Type stays "cp"
	AssetID     int64         `json:"asset_id,omitempty"`
	AssetName   string        `json:"asset_name,omitempty"`
	GroupID     int64         `json:"group_id,omitempty"`
	GroupName   string        `json:"group_name,omitempty"`
	Command     string        `json:"command,omitempty"`
	Detail      string        `json:"detail"`
	SessionID   string        `json:"session_id,omitempty"`  // 统一 session 标识（审批 session 或 grant session）
	GrantItems  []GrantItem   `json:"grant_items,omitempty"` // type="grant" 时使用
	BatchItems  []BatchItem   `json:"batch_items,omitempty"` // type="batch" 时使用
	Description string        `json:"description,omitempty"` // 授权描述
	Extension   string        `json:"extension,omitempty"`   // type="ext_store_install": extension name
	Path        string        `json:"path,omitempty"`        // type="ext_dev_install": extension source directory
	MFA         *MFAChallenge `json:"mfa,omitempty"`         // type="mfa": SSH keyboard-interactive challenge
	Lang        string        `json:"lang,omitempty"`        // type="ext_store_search": index language tag ("en", "zh-CN") for display text
	// Action / Resource / Resources / RememberPattern are set only for a call on an
	// extension asset that its extension classified: the fields of the shared approval
	// item (permission.ApprovalItemFor), so the desktop shows the same action and
	// resources the terminal prompt does and "always allow" saves the extension grant
	// ext:<policyType>:<RememberPattern> rather than the command text.
	Action          string   `json:"action,omitempty"`
	Resource        string   `json:"resource,omitempty"`
	Resources       []string `json:"resources,omitempty"`
	RememberPattern string   `json:"remember_pattern,omitempty"`
	// Review 是模型审核结果（辅助审批下审核未通过或失败时才有），审批提示据此说明为什么要确认。
	Review *aictx.ReviewInfo `json:"review,omitempty"`
	// UnmatchedSubCmds 记录 shell 复合命令中未命中放行规则的子命令，供审批界面精准提示原因。
	UnmatchedSubCmds []string `json:"unmatched_sub_cmds,omitempty"`
	// PipedInput 表示命令执行时还会从管道读入内容（opsctl exec 转发 stdin），只在 opsctl
	// 本地做权限检查时用（见 permission.PermissionRequest.PipedInput），不发给桌面端。
	PipedInput bool `json:"-"`
	// RawCommand 是调用方写的原始命令（Command 是规范化后的匹配形状），只在 opsctl 本地做
	// 权限检查时交给模型审核用（见 permission.PermissionRequest.RawCommand），不发给桌面端。
	RawCommand string `json:"-"`
}

// MFACanceledReason 是桌面端在用户取消 / 关闭 MFA 对话框时回给 opsctl 的
// ApprovalResponse.Reason；opsctl 据此区分「人取消了」与其它拒绝原因。
const MFACanceledReason = "mfa canceled"

// MFAChallenge 是 opsctl 请桌面端代为回答的一轮 SSH keyboard-interactive 挑战，
// 字段与服务器发来的原样一致（名称 / 说明 / 逐条提示与回显标记）。
type MFAChallenge struct {
	Name        string   `json:"name"`
	Instruction string   `json:"instruction"`
	Prompts     []string `json:"prompts"`
	Echo        []bool   `json:"echo"`
}

// GrantItem 授权中的单条操作
type GrantItem struct {
	Type      string `json:"type"` // "exec", "cp", "create", "update"
	AssetID   int64  `json:"asset_id"`
	AssetName string `json:"asset_name"`
	GroupID   int64  `json:"group_id"`
	GroupName string `json:"group_name"`
	Command   string `json:"command"`
	Detail    string `json:"detail"`
}

// ApprovalResponse is sent from the desktop app back to opsctl.
type ApprovalResponse struct {
	Approved       bool        `json:"approved"`
	Reason         string      `json:"reason,omitempty"`
	SessionID      string      `json:"session_id,omitempty"`      // grant 审批返回 / session 标识
	ApproveGrant   bool        `json:"approve_grant,omitempty"`   // 用户选择了"记住并允许"
	MatchedPattern string      `json:"matched_pattern,omitempty"` // session 匹配时命中的规则模式
	EditedItems    []GrantItem `json:"edited_items,omitempty"`    // 用户编辑后的 grant items
	Extension      string      `json:"extension,omitempty"`       // type="ext_dev_install" / "ext_store_install": installed extension name
	Version        string      `json:"version,omitempty"`         // type="ext_dev_install" / "ext_store_install": installed extension version
	MFAAnswers     []string    `json:"mfa_answers,omitempty"`     // type="mfa": answers in prompt order; never logged
	// type="ext_store_search": the store's extensions, in index order.
	StoreExtensions []ExtStoreEntry `json:"store_extensions,omitempty"`
	// type="ext_store_install": why nothing was installed — ExtStoreInstallCanceled,
	// ExtStoreInstallUpToDate, or the store's failure kind (network, digest, …).
	ErrorKind string `json:"error_kind,omitempty"`
}

// Request types of the official extension store (opsctl ext search / install /
// update).
const (
	// TypeExtStoreSearch lists the store; read-only, no dialog.
	TypeExtStoreSearch = "ext_store_search"
	// TypeExtStoreInstall installs one extension from the store through the
	// app's install confirm, which is the user's approval.
	TypeExtStoreInstall = "ext_store_install"
)

// ExtStoreEntry is one extension of the official store as `opsctl ext search`
// lists it.
type ExtStoreEntry struct {
	Name        string `json:"name"`
	DisplayName string `json:"display_name"`
	Description string `json:"description"`
	// Latest is the newest version this app can install; "" when none can.
	Latest string `json:"latest"`
	// Installed is the installed version; "" when not installed.
	Installed string `json:"installed"`
	// Status is one of the ExtStoreStatus* values.
	Status string `json:"status"`
	// Reason says, for ExtStoreStatusUnavailable, what this OpsKat lacks.
	Reason string `json:"reason,omitempty"`
}

// ExtStoreEntry.Status values.
const (
	ExtStoreStatusInstall     = "install"     // not installed; Latest can be installed
	ExtStoreStatusUpdate      = "update"      // Installed is older than Latest
	ExtStoreStatusInstalled   = "installed"   // installed, nothing newer this app can run
	ExtStoreStatusUnavailable = "unavailable" // not installed and no version runs here
)

// ApprovalResponse.ErrorKind values of an ext_store_install that opsctl treats
// specially; any other kind is a failure.
const (
	// ExtStoreInstallCanceled: the user declined the install confirm, or it was
	// abandoned.
	ExtStoreInstallCanceled = "canceled"
	// ExtStoreInstallUpToDate: the installed version is already the newest the
	// store offers, so nothing was installed.
	ExtStoreInstallUpToDate = "installed"
)

// SocketPath returns the approval socket path for the given data directory.
func SocketPath(dataDir string) string {
	return filepath.Join(dataDir, "approval.sock")
}

// --- Server ---

// ApprovalHandler processes an approval request and returns a response. ctx ends
// when the requesting client disconnects or the server stops.
type ApprovalHandler func(ctx context.Context, req ApprovalRequest) ApprovalResponse

// Server listens on a local IPC endpoint for approval requests from opsctl.
type Server struct {
	handler   ApprovalHandler
	listener  net.Listener
	done      chan struct{}
	wg        sync.WaitGroup
	authToken string // 认证 token，非空时校验
	mu        sync.Mutex
	conns     map[net.Conn]struct{}
	stopping  bool
	stopOnce  sync.Once
	active    atomic.Int64
}

// NewServer creates a new approval server.
func NewServer(handler ApprovalHandler, authToken string) *Server {
	return &Server{
		handler:   handler,
		done:      make(chan struct{}),
		authToken: authToken,
		conns:     make(map[net.Conn]struct{}),
	}
}

// Start begins listening at the platform-specific endpoint for socketPath.
func (s *Server) Start(socketPath string) error {
	listener, err := localipc.Listen(socketPath)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", socketPath, err)
	}
	s.listener = listener

	s.wg.Add(1)
	go s.acceptLoop()

	logger.Default().Info("approval server listening", zap.Stringer("address", listener.Addr()))
	return nil
}

// Stop prevents new clients and interrupts every accepted connection. It does
// not wait for request handlers, so application shutdown can never be held up
// by a remote client or an in-flight handler.
func (s *Server) Stop() {
	s.stopOnce.Do(func() {
		close(s.done)
		if s.listener != nil {
			if err := s.listener.Close(); err != nil {
				logger.Default().Warn("close listener", zap.Error(err))
			}
		}
		s.mu.Lock()
		s.stopping = true
		for conn := range s.conns {
			if err := conn.Close(); err != nil {
				logger.Default().Warn("close active client connection", zap.Error(err))
			}
		}
		s.mu.Unlock()
	})
}

// ActiveRequests returns authenticated approvals that have started and would
// be interrupted by shutting down the desktop app.
func (s *Server) ActiveRequests() int { return int(s.active.Load()) }

func (s *Server) acceptLoop() {
	defer s.wg.Done()
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			select {
			case <-s.done:
				return
			default:
				continue
			}
		}
		s.mu.Lock()
		if s.stopping {
			s.mu.Unlock()
			_ = conn.Close()
			continue
		}
		s.conns[conn] = struct{}{}
		s.wg.Add(1)
		s.mu.Unlock()
		go s.handleConn(conn)
	}
}

func (s *Server) handleConn(conn net.Conn) {
	defer s.wg.Done()
	defer func() {
		s.mu.Lock()
		delete(s.conns, conn)
		s.mu.Unlock()
		if err := conn.Close(); err != nil {
			logger.Default().Warn("close client connection", zap.Error(err))
		}
	}()

	const maxApprovalRequestBytes = 4 << 20 // 4 MiB
	var req ApprovalRequest
	decoder := json.NewDecoder(io.LimitReader(conn, maxApprovalRequestBytes))
	if err := decoder.Decode(&req); err != nil {
		resp := ApprovalResponse{Approved: false, Reason: "invalid request"}
		if err := json.NewEncoder(conn).Encode(resp); err != nil {
			logger.Default().Warn("encode error response", zap.Error(err))
		}
		return
	}

	// 校验认证 token（常量时间比较，避免侧信道）
	if s.authToken != "" && subtle.ConstantTimeCompare([]byte(req.Token), []byte(s.authToken)) != 1 {
		resp := ApprovalResponse{Approved: false, Reason: "authentication failed"}
		if err := json.NewEncoder(conn).Encode(resp); err != nil {
			logger.Default().Warn("encode auth error response", zap.Error(err))
		}
		return
	}
	s.active.Add(1)
	defer s.active.Add(-1)

	// 请求方只写一个请求就等待响应；此后连接上的任何读返回错误（EOF / 被关闭）都
	// 意味着请求方已离开（进程退出、Ctrl-C）或服务端正在关停。据此结束 handler 的
	// ctx，让等人操作的桌面弹窗随之关闭，而不是对着已经不在的调用方挂起。
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_, _ = io.Copy(io.Discard, conn)
		cancel()
	}()

	resp := s.handler(ctx, req)
	if err := json.NewEncoder(conn).Encode(resp); err != nil {
		logger.Default().Warn("encode approval response", zap.Error(err))
	}
}

// --- Client ---

// SendNotification sends a data-change notification to the desktop app (fire-and-forget).
// resource indicates what changed, e.g. "asset".
func SendNotification(socketPath, token, resource string) {
	if _, err := RequestApprovalWithToken(socketPath, token, ApprovalRequest{
		Type:   "notify",
		Detail: resource,
	}); err != nil {
		logger.Default().Warn("send notification", zap.String("resource", resource), zap.Error(err))
	}
}

// RequestApprovalWithToken connects to the local IPC endpoint and sends an approval request with auth token.
func RequestApprovalWithToken(socketPath, token string, req ApprovalRequest) (ApprovalResponse, error) {
	return RequestApprovalWithTokenContext(context.Background(), socketPath, token, req)
}

// RequestApprovalWithTokenContext sends an approval request with auth token and aborts
// the blocking IPC read if ctx is canceled, closing the connection so the desktop dialog closes too.
func RequestApprovalWithTokenContext(ctx context.Context, socketPath, token string, req ApprovalRequest) (ApprovalResponse, error) {
	req.Token = token
	return RequestApprovalContext(ctx, socketPath, req)
}

// RequestApproval connects to the local IPC endpoint and sends an approval request.
// Blocks until a response is received.
func RequestApproval(socketPath string, req ApprovalRequest) (ApprovalResponse, error) {
	return RequestApprovalContext(context.Background(), socketPath, req)
}

// RequestApprovalContext connects to the local IPC endpoint and sends an approval request,
// closing the connection to unblock the read if ctx is canceled.
func RequestApprovalContext(ctx context.Context, socketPath string, req ApprovalRequest) (ApprovalResponse, error) {
	if err := ctx.Err(); err != nil {
		return ApprovalResponse{}, err
	}
	conn, err := localipc.Dial(socketPath)
	if err != nil {
		return ApprovalResponse{}, fmt.Errorf("cannot connect to desktop app (is it running?): %w", err)
	}
	done := make(chan struct{})
	var closeOnce sync.Once
	closeConn := func() {
		closeOnce.Do(func() {
			if err := conn.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
				logger.Ctx(ctx).Warn("close request connection", zap.Error(err))
			}
		})
	}
	go func() {
		select {
		case <-ctx.Done():
			closeConn()
		case <-done:
		}
	}()
	defer func() {
		close(done)
		closeConn()
	}()

	if err := json.NewEncoder(conn).Encode(req); err != nil {
		if ctx.Err() != nil {
			return ApprovalResponse{}, ctx.Err()
		}
		return ApprovalResponse{}, fmt.Errorf("send request: %w", err)
	}

	var resp ApprovalResponse
	if err := json.NewDecoder(conn).Decode(&resp); err != nil {
		if ctx.Err() != nil {
			return ApprovalResponse{}, ctx.Err()
		}
		return ApprovalResponse{}, fmt.Errorf("read response: %w", err)
	}

	return resp, nil
}
