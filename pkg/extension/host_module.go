// pkg/extension/host_module.go
package extension

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

// The host exposes exactly two WASM imports, split by what they carry rather
// than by capability:
//
//	host_call(req_ptr, req_len) -> packed   control plane, JSON envelope
//	host_io(handle, op, ptr, len) -> packed data plane, raw bytes
//
// Every reply is a one-byte tag followed by an op-defined payload, allocated in
// guest memory through the guest's malloc; the guest frees it after copying.
// Tag 1 means the payload is an error message.
//
// The split exists because the two planes have opposite costs. A control call
// happens once per operation and benefits from being self-describing; a data
// call happens once per chunk of a file or HTTP body, where a JSON round trip
// per chunk would dominate the transfer. Adding a capability is one entry in
// hostOps below plus its typed wrapper in the guest SDK.
const (
	hostReplyTagOK  = 0
	hostReplyTagErr = 1
)

// host_io operation codes.
const (
	hostIOOpRead  = 0
	hostIOOpWrite = 1
	hostIOOpFlush = 2
	hostIOOpClose = 3
)

// hostRequest is the host_call envelope.
type hostRequest struct {
	Op     string          `json:"op"`
	Params json.RawMessage `json:"params"`
}

// hostCallEnv is what an op handler is allowed to reach: the extension's
// capabilities, and the invocation the call belongs to.
type hostCallEnv struct {
	ctx  context.Context
	host HostProvider
	inv  *invocation
}

type hostOpFunc func(env hostCallEnv, params json.RawMessage) ([]byte, error)

// hostOps is the control-plane dispatch table. A payload of nil means "no
// result"; the reply is then just the OK tag.
var hostOps = map[string]hostOpFunc{
	OpLog:            opLog,
	OpKVGet:          opKVGet,
	OpKVSet:          opKVSet,
	OpAssetGetConfig: opAssetGetConfig,
	OpConfigGet:      opConfigGet,
	OpFileDialog:     opFileDialog,
	OpIOOpen:         opIOOpen,
	OpIOSetDeadline:  opIOSetDeadline,
	OpToolEvent:      opToolEvent,
	OpKerberosTicket: opKerberosTicket,
	OpAIComplete:     opAIComplete,
	OpToolShouldStop: func(env hostCallEnv, _ json.RawMessage) ([]byte, error) {
		if env.inv.shouldStop() || stopSignaled(env.ctx) {
			return []byte{1}, nil
		}
		return []byte{0}, nil
	},
}

// registerHostModule registers the "opskat" host module the guest imports.
func registerHostModule(ctx context.Context, r wazero.Runtime, host HostProvider) error {
	b := r.NewHostModuleBuilder("opskat")

	b.NewFunctionBuilder().WithFunc(func(ctx context.Context, mod api.Module, reqPtr, reqLen uint32) uint64 {
		payload, err := hostCall(ctx, host, readGuestBytes(mod, reqPtr, reqLen))
		return writeHostReply(ctx, mod, payload, err)
	}).Export("host_call")

	b.NewFunctionBuilder().WithFunc(func(ctx context.Context, mod api.Module, handle, op, ptr, size uint32) uint64 {
		payload, err := hostIO(ctx, mod, handle, op, ptr, size)
		return writeHostReply(ctx, mod, payload, err)
	}).Export("host_io")

	_, err := b.Instantiate(ctx)
	return err
}

func hostCall(ctx context.Context, host HostProvider, req []byte) ([]byte, error) {
	inv, err := invocationFrom(ctx)
	if err != nil {
		return nil, err
	}
	var envelope hostRequest
	if err := json.Unmarshal(req, &envelope); err != nil {
		return nil, fmt.Errorf("parse host call: %w", err)
	}
	fn, ok := hostOps[envelope.Op]
	if !ok {
		return nil, fmt.Errorf("unknown host op %q", envelope.Op)
	}
	return fn(hostCallEnv{ctx: ctx, host: host, inv: inv}, envelope.Params)
}

func hostIO(ctx context.Context, mod api.Module, handle, op, ptr, size uint32) ([]byte, error) {
	inv, err := invocationFrom(ctx)
	if err != nil {
		return nil, err
	}
	switch op {
	case hostIOOpRead:
		data, err := readHandle(inv, handle, int(size))
		if err == io.EOF {
			// An empty reply is EOF. Reporting it as an error would surface on
			// the guest as a plain error value rather than io.EOF, which breaks
			// io.ReadAll and every SDK built on it.
			return nil, nil
		}
		return data, err
	case hostIOOpWrite:
		n, err := inv.io.Write(handle, readGuestBytes(mod, ptr, size))
		if err != nil {
			return nil, err
		}
		var out [4]byte
		binary.LittleEndian.PutUint32(out[:], uint32(n))
		return out[:], nil
	case hostIOOpFlush:
		meta, err := inv.io.Flush(handle)
		if err != nil {
			return nil, err
		}
		return json.Marshal(meta)
	case hostIOOpClose:
		return nil, inv.io.Close(handle)
	default:
		return nil, fmt.Errorf("unknown host_io op %d", op)
	}
}

func opLog(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		Level string `json:"level"`
		Msg   string `json:"msg"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	env.host.Log(p.Level, p.Msg)
	return nil, nil
}

func opKVGet(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		Key string `json:"key"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	return env.host.KVGet(p.Key)
}

func opKVSet(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		Key   string `json:"key"`
		Value []byte `json:"value"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	return nil, env.host.KVSet(p.Key, p.Value)
}

// opAssetGetConfig returns the config of the asset the host scoped this call to.
//
// It takes no asset id. The asset is named by the host in the call envelope —
// for a tool it is the exec target the policy was checked against — so letting
// the guest name one would let any extension read any asset, builtin ones and
// other extensions' included. A guest that still sends asset_id (an SDK from
// before this rule) is refused rather than silently served its own asset, so
// the mismatch surfaces instead of returning the wrong config.
func opAssetGetConfig(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		AssetID *int64 `json:"asset_id"`
	}
	if len(params) > 0 {
		if err := json.Unmarshal(params, &p); err != nil {
			return nil, err
		}
	}
	if p.AssetID != nil {
		return nil, fmt.Errorf("asset.get_config takes no asset_id: it returns the config of the asset this call is scoped to")
	}
	if env.inv.asset == nil || env.inv.asset.ID == 0 {
		return nil, fmt.Errorf("asset.get_config: this call is not scoped to an asset, so it has no config to read")
	}
	return env.host.GetAssetConfig(env.inv.asset.ID)
}

// configGate is the capability layer (capHost) as config.get reaches it: the
// config is the call's scope's, which it resolves.
type configGate interface {
	scopeConfig(ctx context.Context, inv *invocation) (json.RawMessage, error)
}

// opConfigGet returns the config of the call's scope (Scope.Config), whatever
// the guest sends: like asset.get_config it names nothing, since the host scopes
// the call. A scope carrying no config — an asset's — is refused.
func opConfigGet(env hostCallEnv, _ json.RawMessage) ([]byte, error) {
	gate, ok := env.host.(configGate)
	if !ok {
		return nil, fmt.Errorf("config.get refused: this host resolves no scopes, so it has no config to give")
	}
	return gate.scopeConfig(env.ctx, env.inv)
}

func opFileDialog(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		Type string        `json:"type"`
		Opts DialogOptions `json:"opts"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	path, err := env.host.FileDialog(p.Type, p.Opts)
	if err != nil {
		return nil, err
	}
	return []byte(path), nil
}

func opIOOpen(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p IOOpenParams
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	epoch := env.inv.io.Epoch()
	// The capability layer (capHost) admits the stream against the call's scope,
	// which it reads off the invocation env.ctx carries.
	res, err := env.host.OpenIO(env.ctx, env.inv.asset, p)
	if err != nil {
		return nil, err
	}
	handle, err := env.inv.io.RegisterSince(epoch, res)
	if err != nil {
		return nil, err
	}
	return json.Marshal(map[string]any{"handle": handle, "meta": res.Meta})
}

func opIOSetDeadline(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		Handle    uint32 `json:"handle"`
		Kind      string `json:"kind"`
		UnixNanos int64  `json:"unix_nanos"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	return nil, env.inv.io.SetDeadline(p.Handle, p.Kind, deadlineTime(p.UnixNanos))
}

// ticketGate is the capability layer (capHost) as auth.kerberos_ticket reaches
// it: the call's scope and the manifest's kerberos permission both decide.
type ticketGate interface {
	kerberosTicket(ctx context.Context, inv *invocation, spn string) ([]byte, error)
}

// opKerberosTicket hands the guest a Kerberos ticket — the AP-REQ for the
// service principal it names (service/host, as a login handshake gave them) —
// from its call's scope. It names no asset: the scope's is the only one whose
// tickets it may get.
func opKerberosTicket(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		SPN string `json:"spn"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	gate, ok := env.host.(ticketGate)
	if !ok {
		return nil, fmt.Errorf("kerberos ticket refused: this host enforces no permissions, so it issues no tickets")
	}
	return gate.kerberosTicket(env.ctx, env.inv, p.SPN)
}

// modelGate is the capability layer (capHost) as ai.complete reaches it: the
// manifest's ai permission decides.
type modelGate interface {
	callModel(ctx context.Context, inv *invocation, req ModelRequest) (ModelAnswer, error)
}

// opAIComplete makes one model call for the guest and answers its ModelAnswer.
// A failure of the call itself is the answer's reason; only a refused or
// malformed request fails the host call.
func opAIComplete(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var req ModelRequest
	if err := json.Unmarshal(params, &req); err != nil {
		return nil, fmt.Errorf("model call: %w", err)
	}
	if err := req.validate(); err != nil {
		return nil, err
	}
	gate, ok := env.host.(modelGate)
	if !ok {
		return nil, fmt.Errorf("model call refused: this host enforces no permissions, so it makes no model calls")
	}
	answer, err := gate.callModel(env.ctx, env.inv, req)
	if err != nil {
		return nil, err
	}
	return json.Marshal(answer)
}

// opToolEvent hands one event to the host stamped with the call's invocation id.
// Whether it reaches anyone is the host's call: only a page caller listens.
func opToolEvent(env hostCallEnv, params json.RawMessage) ([]byte, error) {
	var p struct {
		Type string          `json:"type"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, err
	}
	return nil, env.host.ToolEvent(env.inv.id, p.Type, p.Data)
}

// readHandle reads up to size bytes, keeping io.EOF distinguishable while never
// discarding bytes that were read alongside a real error.
func readHandle(inv *invocation, handleID uint32, size int) ([]byte, error) {
	buf := make([]byte, size)
	n, err := inv.io.Read(handleID, buf)
	if n > 0 {
		// Only io.EOF is safe to delay — the guest gets it on the next read when n==0.
		if err == nil || err == io.EOF {
			return buf[:n], nil
		}
		return nil, err
	}
	if err != nil {
		return nil, err
	}
	return nil, nil
}
