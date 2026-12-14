//go:build !wasip1

package opskat

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"
)

// TestEvent represents a captured tool event.
type TestEvent struct {
	Type string          `json:"type"`
	Data json.RawMessage `json:"data"`
}

// TestOption configures a TestHost.
type TestOption func(*TestHost)

// WithAssetConfig pre-loads an asset config for the given asset ID.
func WithAssetConfig(assetID int64, config any) TestOption {
	return func(h *TestHost) {
		data, _ := json.Marshal(config)
		h.assetConfigs[assetID] = data
	}
}

// WithSettings sets the extension's settings as ctx.Settings reads them in a
// call without an asset: values are the non-secret fields, secrets whether each
// format:"password" field is set. Without it the view is empty, as for an
// extension that saved none.
func WithSettings(values map[string]any, secrets map[string]bool) TestOption {
	return func(h *TestHost) { h.settings = SettingsView{Values: values, Secrets: secrets} }
}

// WithMockHTTP sets an HTTP mock handler for all HTTP requests.
func WithMockHTTP(handler http.HandlerFunc) TestOption {
	return func(h *TestHost) { h.httpHandler = handler }
}

// WithMockTCP installs a TCP dialer for IOOpen(type=tcp). The dialer receives
// the requested addr and returns a net.Conn that backs the TestHost's IO
// operations for the resulting handle.
func WithMockTCP(dial func(addr string) (net.Conn, error)) TestOption {
	return func(h *TestHost) { h.mockTCP = dial }
}

// WithToolCancel marks the TestHost as already-canceled, so ToolContext.ShouldStop
// returns true. Used to exercise cooperative-cancel paths in tool handlers.
func WithToolCancel() TestOption {
	return func(h *TestHost) { h.toolStopped.Store(true) }
}

// WithKerberosTickets installs the source KerberosTicket answers from, standing
// in for the host's Kerberos client: it gets the SPN the driver asked for.
func WithKerberosTickets(source func(spn string) ([]byte, error)) TestOption {
	return func(h *TestHost) { h.kerberosTickets = source }
}

// WithModel stands in for the user's model: CallModel answers what model returns
// for the request the extension made — an error as the host's refusal (no
// permissions.ai, a malformed request) would come back.
func WithModel(model func(req ModelRequest) (ModelAnswer, error)) TestOption {
	return func(h *TestHost) { h.model = model }
}

// TestHost simulates the host environment for extension unit testing.
type TestHost struct {
	assetConfigs map[int64]json.RawMessage
	settings     SettingsView
	callAsset    Asset // the asset of the call in progress (CallTool)
	kv           map[string][]byte
	httpHandler  http.HandlerFunc
	mockTCP      func(addr string) (net.Conn, error)
	mockTCPMu    sync.Mutex
	mockTCPConns map[uint32]net.Conn
	toolStopped  atomic.Bool
	events       []TestEvent
	mu           sync.Mutex

	// kerberosTickets is the source set via WithKerberosTickets.
	kerberosTickets func(spn string) ([]byte, error)
	// model is the fake set via WithModel.
	model func(req ModelRequest) (ModelAnswer, error)
}

// NewTestHost creates a TestHost and installs it as the active host.
func NewTestHost(opts ...TestOption) *TestHost {
	h := &TestHost{
		assetConfigs: make(map[int64]json.RawMessage),
		kv:           make(map[string][]byte),
	}
	for _, o := range opts {
		o(h)
	}
	SetHostStub(h)
	return h
}

// Close resets the host stub.
func (h *TestHost) Close() {
	SetHostStub(nil)
}

// CallTool invokes a registered tool handler against asset, the way the host
// invokes it for `exec <asset> -- <tool>` or a page's call. Pass the zero Asset
// for a call that is not scoped to one. The events the call emits are what
// Events returns afterwards.
func (h *TestHost) CallTool(asset Asset, name string, args any) (any, error) {
	h.mu.Lock()
	h.events = nil
	h.callAsset = asset
	h.mu.Unlock()

	argsJSON, _ := json.Marshal(args)
	input, _ := json.Marshal(map[string]any{
		"tool":  name,
		"args":  json.RawMessage(argsJSON),
		"asset": asset,
	})
	result, err := dispatch("execute_tool", input)
	if err != nil {
		return nil, err
	}
	var out any
	if err := json.Unmarshal(result, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// CheckPolicy invokes the registered policy checker and reports the resources
// the call touches as the host reads them: a single-resource reply (Policy/
// Resource, PolicyFunc) is a one-element list — none when the resource is empty —
// and a PolicyResources reply is its list as-is. A call the tool's RejectArgs
// refuses returns an *ArgsRejectedError carrying its reason, which the host turns
// into a deny.
func (h *TestHost) CheckPolicy(tool string, args any) (action string, resources []string, err error) {
	argsJSON, _ := json.Marshal(args)
	input, _ := json.Marshal(map[string]any{
		"tool": tool,
		"args": json.RawMessage(argsJSON),
	})
	result, err := dispatch("check_policy", input)
	if err != nil {
		return "", nil, err
	}
	var out struct {
		Action    string    `json:"action"`
		Resource  string    `json:"resource"`
		Resources *[]string `json:"resources"`
		Reject    *string   `json:"reject"`
	}
	if err := json.Unmarshal(result, &out); err != nil {
		return "", nil, err
	}
	if out.Reject != nil {
		return "", nil, &ArgsRejectedError{Reason: *out.Reject}
	}
	if out.Resources != nil {
		return out.Action, *out.Resources, nil
	}
	if out.Resource == "" {
		return out.Action, nil, nil
	}
	return out.Action, []string{out.Resource}, nil
}

// Events returns the events the last CallTool emitted.
func (h *TestHost) Events() []TestEvent {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]TestEvent(nil), h.events...)
}

// --- hostCaller implementation ---

func (h *TestHost) Log(level, msg string) {}

func (h *TestHost) AssetGetConfig(assetID int64) (json.RawMessage, error) {
	v, ok := h.assetConfigs[assetID]
	if !ok {
		return nil, fmt.Errorf("config not found for asset %d", assetID)
	}
	return v, nil
}

// ConfigGet answers config.get as the host does: in a call without an asset the
// settings set via WithSettings (an empty view without it); a call scoped to an
// asset is refused.
func (h *TestHost) ConfigGet() (json.RawMessage, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.callAsset != (Asset{}) {
		return nil, fmt.Errorf("config.get: this call is scoped to the asset %q, whose scope carries no config; read the asset's own with AssetConfig", h.callAsset.Name)
	}
	view := h.settings
	if view.Values == nil {
		view.Values = map[string]any{}
	}
	if view.Secrets == nil {
		view.Secrets = map[string]bool{}
	}
	return json.Marshal(view)
}

func (h *TestHost) FileDialog(params []byte) (string, error) {
	return "", fmt.Errorf("file dialog not available in test")
}

func (h *TestHost) KVGet(key string) ([]byte, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	v, ok := h.kv[key]
	if !ok {
		return nil, nil
	}
	return v, nil
}

func (h *TestHost) KVSet(key string, value []byte) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.kv[key] = value
	return nil
}

func (h *TestHost) ToolEvent(eventType string, data []byte) {
	h.mu.Lock()
	defer h.mu.Unlock()
	e := TestEvent{Type: eventType, Data: data}
	h.events = append(h.events, e)
}

// IOSetDeadline applies a deadline to a TCP mock handle registered via WithMockTCP.
// For non-TCP handles (HTTP mocks) it is a no-op returning nil.
func (h *TestHost) IOSetDeadline(handleID uint32, kind string, unixNanos int64) error {
	h.mockTCPMu.Lock()
	conn, ok := h.mockTCPConns[handleID]
	h.mockTCPMu.Unlock()
	if !ok {
		return nil
	}
	var t time.Time
	if unixNanos != 0 {
		t = time.Unix(0, unixNanos)
	}
	switch kind {
	case "read":
		return conn.SetReadDeadline(t)
	case "write":
		return conn.SetWriteDeadline(t)
	case "both":
		return conn.SetDeadline(t)
	default:
		return fmt.Errorf("unknown deadline kind: %q", kind)
	}
}

// KerberosTicket answers from the source set via WithKerberosTickets; without
// one it refuses, as the host does for an asset that does not use Kerberos.
func (h *TestHost) KerberosTicket(spn string) ([]byte, error) {
	if h.kerberosTickets == nil {
		return nil, fmt.Errorf("kerberos ticket refused: no ticket source in test (use WithKerberosTickets)")
	}
	return h.kerberosTickets(spn)
}

// CallModel answers from the fake set via WithModel; without one it refuses.
func (h *TestHost) CallModel(req ModelRequest) (ModelAnswer, error) {
	if h.model == nil {
		return ModelAnswer{}, fmt.Errorf("model call refused: no model in test (use WithModel)")
	}
	return h.model(req)
}

// ToolShouldStop returns the cancellation flag (default false; set via WithToolCancel).
func (h *TestHost) ToolShouldStop() bool {
	return h.toolStopped.Load()
}
