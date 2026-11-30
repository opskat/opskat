package assettype

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
)

// BackupSecretVisitor transforms a single non-empty secret value owned by an asset config
// (e.g., decrypt on export, return "" to strip, or encrypt on import). Returning an error
// aborts traversal immediately so callers never swallow encryption/decryption failures.
type BackupSecretVisitor func(field, value string) (string, error)

// BackupCredentialRefVisitor inspects or rewrites a managed credential_id (> 0) stored
// inside an asset config. Returning the original ID leaves the config untouched; returning
// 0 clears the reference.
type BackupCredentialRefVisitor func(credID int64) int64

// BackupCodecOptions supplies optional context for dynamic asset types (such as generic).
type BackupCodecOptions struct {
	// Strip indicates the caller is stripping secrets (e.g., exporting/importing without
	// credentials). Handlers may also clear non-encrypted sensitive metadata such as local
	// SSH private key file paths or opaque driver options when a driver is unavailable.
	Strip bool
	// CustomType resolves a generic asset's custom type definition by slug. When nil,
	// genericHandler falls back to custom_type_svc.CustomType().GetBySlug(ctx, slug).
	CustomType func(slug string) (*custom_type_entity.CustomType, error)
}

// BackupCodec is the OCP contract every registered AssetTypeHandler implements so
// backup_svc can collect/remap credential references and decrypt/strip/re-encrypt all
// type-owned secret fields without branching on asset type strings.
type BackupCodec interface {
	VisitBackupSecrets(ctx context.Context, a *asset_entity.Asset, opts BackupCodecOptions, fn BackupSecretVisitor) error
	VisitBackupCredentialRefs(a *asset_entity.Asset, fn BackupCredentialRefVisitor) error
}

// BackupCodecOf returns the BackupCodec implemented by h, if any.
func BackupCodecOf(h AssetTypeHandler) (BackupCodec, bool) {
	c, ok := h.(BackupCodec)
	return c, ok
}

// visitSecretField invokes fn on *slot when non-empty and marks *changed if mutated.
func visitSecretField(field string, slot *string, fn BackupSecretVisitor, changed *bool) error {
	if slot == nil || *slot == "" {
		return nil
	}
	next, err := fn(field, *slot)
	if err != nil {
		return fmt.Errorf("field %s: %w", field, err)
	}
	if next != *slot {
		*slot = next
		*changed = true
	}
	return nil
}

// visitCredentialRef invokes fn on *slot when > 0 and marks *changed if mutated.
func visitCredentialRef(slot *int64, fn BackupCredentialRefVisitor, changed *bool) {
	if slot == nil || *slot <= 0 {
		return
	}
	next := fn(*slot)
	if next != *slot {
		*slot = next
		*changed = true
	}
}

// visitProxySecrets visits the password field on a legacy SOCKS5 ProxyConfig.
func visitProxySecrets(proxy *asset_entity.ProxyConfig, fn BackupSecretVisitor, changed *bool) error {
	if proxy == nil {
		return nil
	}
	return visitSecretField("proxy.password", &proxy.Password, fn, changed)
}

// visitProxyChainSecrets visits Password and Token across all ProxyChain layers.
func visitProxyChainSecrets(chain *asset_entity.ProxyChainConfig, fn BackupSecretVisitor, changed *bool) error {
	if chain == nil {
		return nil
	}
	for i := range chain.Layers {
		layer := &chain.Layers[i]
		if err := visitSecretField(fmt.Sprintf("proxy_chain.layers[%d].password", i), &layer.Password, fn, changed); err != nil {
			return err
		}
		if err := visitSecretField(fmt.Sprintf("proxy_chain.layers[%d].token", i), &layer.Token, fn, changed); err != nil {
			return err
		}
	}
	return nil
}

// VisitExtensionConnectionSecrets visits host-owned connection secrets stored under
// connKey (e.g. "__opskat_connection": tls.clientKey and proxyChain layer passwords/tokens).
// Used both by extensionHandler and as a fallback in backup_svc when an extension asset's
// owning extension is not currently loaded.
func VisitExtensionConnectionSecrets(a *asset_entity.Asset, connKey string, fn BackupSecretVisitor) error {
	if a == nil || a.Config == "" || connKey == "" {
		return nil
	}
	var raw map[string]any
	if err := json.Unmarshal([]byte(a.Config), &raw); err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient backup traversal
	}
	changed, err := visitExtensionConnectionMap(raw, connKey, fn)
	if err != nil || !changed {
		return err
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return fmt.Errorf("encode extension connection config: %w", err)
	}
	a.Config = string(encoded)
	return nil
}

func visitExtensionConnectionMap(cfg map[string]any, connKey string, fn BackupSecretVisitor) (bool, error) {
	stored, ok := cfg[connKey]
	if !ok || stored == nil {
		return false, nil
	}
	rawBytes, err := json.Marshal(stored)
	if err != nil {
		return false, fmt.Errorf("encode %s: %w", connKey, err)
	}
	var conn asset_entity.ExtensionConnectionConfig
	if err := json.Unmarshal(rawBytes, &conn); err != nil {
		return false, nil //nolint:nilerr // malformed config preserves lenient backup traversal
	}
	changed := false
	if conn.TLS != nil {
		if err := visitSecretField(connKey+".tls.clientKey", &conn.TLS.ClientKey, fn, &changed); err != nil {
			return false, err
		}
	}
	if err := visitProxyChainSecrets(conn.ProxyChain, fn, &changed); err != nil {
		return false, err
	}
	if changed {
		cfg[connKey] = conn
	}
	return changed, nil
}
