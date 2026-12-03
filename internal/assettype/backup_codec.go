package assettype

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"

	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/custom_type_entity"
)

// BackupSecret identifies one secret value a BackupCodec visits.
type BackupSecret struct {
	// Field is the value's path inside the asset config (e.g. "password",
	// "proxy_chain.layers[0].token", "driver_options.wallet"). backup_svc records it in the
	// backup's secret layout, so it must be stable for a given config.
	Field string
	// V1Plaintext marks secrets that backup format 1.0 carried decrypted (and cleared when
	// exported without credentials). Format 1.0 carried every other secret as the exporting
	// machine's local ciphertext, so an importer must leave those values verbatim.
	V1Plaintext bool
	// Unclassified marks a value inside a config region whose secret schema is not loaded
	// (database driver or extension asset type unavailable): it may or may not be a secret.
	// Exporters carry it verbatim; importers transform it only when the backup records it
	// as a plaintext secret.
	Unclassified bool
}

// BackupSecretVisitor transforms a single non-empty secret value owned by an asset config
// (e.g., decrypt on export, return "" to strip, or encrypt on import). Returning an error
// aborts traversal immediately so callers never swallow encryption/decryption failures.
type BackupSecretVisitor func(s BackupSecret, value string) (string, error)

// BackupCredentialRef is one managed credential_id (> 0) stored inside an asset config.
type BackupCredentialRef struct {
	ID int64
	// V1Exported marks references whose credentials backup format 1.0 exported (SSH and
	// generic assets only). Format 1.0 kept every other reference pointing at the exporting
	// machine's credential table.
	V1Exported bool
}

// BackupCredentialRefVisitor inspects or rewrites a managed credential reference stored
// inside an asset config. Returning the original ID leaves the config untouched; returning
// 0 clears the reference.
type BackupCredentialRefVisitor func(ref BackupCredentialRef) int64

// BackupCodecOptions supplies optional context for dynamic asset types (such as generic).
type BackupCodecOptions struct {
	// Strip indicates the caller is stripping secrets (e.g., exporting/importing without
	// credentials). Handlers may also clear non-encrypted sensitive metadata such as local
	// SSH private key file paths.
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

// BackupImportReconciler is implemented by codecs whose config schema is resolved at runtime
// (generic assets bound to a custom type). Before an imported asset is stored, backup_svc lets
// it drop values the schema it will be stored under (opts) no longer accepts.
type BackupImportReconciler interface {
	ReconcileBackupImport(ctx context.Context, a *asset_entity.Asset, opts BackupCodecOptions) error
}

// BackupCodecOf returns the BackupCodec implemented by h, if any.
func BackupCodecOf(h AssetTypeHandler) (BackupCodec, bool) {
	c, ok := h.(BackupCodec)
	return c, ok
}

// visitSecretField invokes fn on *slot when non-empty and marks *changed if mutated.
func visitSecretField(s BackupSecret, slot *string, fn BackupSecretVisitor, changed *bool) error {
	if slot == nil || *slot == "" {
		return nil
	}
	next, err := fn(s, *slot)
	if err != nil {
		return fmt.Errorf("field %s: %w", s.Field, err)
	}
	if next != *slot {
		*slot = next
		*changed = true
	}
	return nil
}

// visitCredentialRef invokes fn on *slot when > 0 and marks *changed if mutated.
func visitCredentialRef(slot *int64, v1Exported bool, fn BackupCredentialRefVisitor, changed *bool) {
	if slot == nil || *slot <= 0 {
		return
	}
	next := fn(BackupCredentialRef{ID: *slot, V1Exported: v1Exported})
	if next != *slot {
		*slot = next
		*changed = true
	}
}

// visitProxySecrets visits the password field on a legacy SOCKS5 ProxyConfig; v1Plaintext
// tells whether backup format 1.0 decrypted it for this asset type.
func visitProxySecrets(proxy *asset_entity.ProxyConfig, v1Plaintext bool, fn BackupSecretVisitor, changed *bool) error {
	if proxy == nil {
		return nil
	}
	return visitSecretField(BackupSecret{Field: "proxy.password", V1Plaintext: v1Plaintext}, &proxy.Password, fn, changed)
}

// visitProxyChainSecrets visits Password and Token across all ProxyChain layers.
func visitProxyChainSecrets(chain *asset_entity.ProxyChainConfig, fn BackupSecretVisitor, changed *bool) error {
	if chain == nil {
		return nil
	}
	for i := range chain.Layers {
		layer := &chain.Layers[i]
		if err := visitSecretField(BackupSecret{Field: fmt.Sprintf("proxy_chain.layers[%d].password", i)}, &layer.Password, fn, changed); err != nil {
			return err
		}
		if err := visitSecretField(BackupSecret{Field: fmt.Sprintf("proxy_chain.layers[%d].token", i)}, &layer.Token, fn, changed); err != nil {
			return err
		}
	}
	return nil
}

// VisitUnregisteredExtensionSecrets is the BackupCodec traversal for an extension asset
// whose asset type is not registered (owning extension disabled or not installed). The
// host-owned connection secrets under connKey keep their known schema; every other top-level
// string value may or may not be an extension secret, so it is visited as Unclassified.
func VisitUnregisteredExtensionSecrets(a *asset_entity.Asset, connKey string, fn BackupSecretVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	var cfg map[string]any
	if err := json.Unmarshal([]byte(a.Config), &cfg); err != nil {
		return nil //nolint:nilerr // malformed config preserves lenient backup traversal
	}
	changed := false
	keys := make([]string, 0, len(cfg))
	for key := range cfg {
		if key != connKey {
			keys = append(keys, key)
		}
	}
	slices.Sort(keys)
	for _, key := range keys {
		keyChanged, err := visitConfigMapString(cfg, key, BackupSecret{Field: key, Unclassified: true}, fn)
		if err != nil {
			return err
		}
		changed = changed || keyChanged
	}
	connChanged, err := visitExtensionConnectionMap(cfg, connKey, fn)
	if err != nil {
		return err
	}
	if !changed && !connChanged {
		return nil
	}
	encoded, err := json.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("encode extension config: %w", err)
	}
	a.Config = string(encoded)
	return nil
}

// visitConfigMapString invokes fn on m[key] when it is a non-empty string; an empty result
// deletes the key.
func visitConfigMapString(m map[string]any, key string, s BackupSecret, fn BackupSecretVisitor) (bool, error) {
	val, ok := m[key].(string)
	if !ok || val == "" {
		return false, nil
	}
	next, err := fn(s, val)
	if err != nil {
		return false, fmt.Errorf("field %s: %w", s.Field, err)
	}
	if next == val {
		return false, nil
	}
	if next == "" {
		delete(m, key)
	} else {
		m[key] = next
	}
	return true, nil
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
		if err := visitSecretField(BackupSecret{Field: connKey + ".tls.clientKey"}, &conn.TLS.ClientKey, fn, &changed); err != nil {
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
