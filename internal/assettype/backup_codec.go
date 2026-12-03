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
	// Unclassified marks a value inside a config region whose secret schema is not available
	// (database driver, extension asset type or generic custom type missing): it may or may
	// not be a secret, so backup_svc decides from the value itself (export) or from what the
	// backup records about it (import).
	Unclassified bool
}

// BackupSecretVisitor transforms a single non-empty secret value owned by an asset config
// (e.g., decrypt on export, return "" to strip, or encrypt on import). Returning an error
// aborts traversal immediately so callers never swallow encryption/decryption failures.
type BackupSecretVisitor func(s BackupSecret, value string) (string, error)

// BackupRefKind identifies the table a BackupRef points into.
type BackupRefKind int

const (
	// BackupRefCredential is a managed credential (credential_id > 0).
	BackupRefCredential BackupRefKind = iota + 1
	// BackupRefAsset is another asset the config routes through: an SSH jump host, SSH tunnel,
	// file-transfer SSH asset or proxy-chain SSH hop.
	BackupRefAsset
	// BackupRefAgentSource is an SSH agent source the config authenticates or forwards with.
	BackupRefAgentSource
)

// BackupRef is one reference (ID > 0) from an asset config to another backed-up entity.
type BackupRef struct {
	Kind BackupRefKind
	// Field is the reference's path inside the asset config (e.g. "credential_id",
	// "proxy_chain.layers[0].ssh_asset_id"), for logs.
	Field string
	ID    int64
}

// BackupRefVisitor inspects or rewrites a reference stored inside an asset config. Returning
// ref.ID leaves the config untouched; returning another ID rewrites the reference; returning 0
// clears it. Clearing a proxy-chain SSH hop removes the whole layer (a hop without its SSH asset
// cannot dial), and a chain left without layers is removed.
type BackupRefVisitor func(ref BackupRef) int64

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
// backup_svc can collect/remap the references a config holds to other entities and
// decrypt/strip/re-encrypt all type-owned secret fields without branching on asset type
// strings.
type BackupCodec interface {
	VisitBackupSecrets(ctx context.Context, a *asset_entity.Asset, opts BackupCodecOptions, fn BackupSecretVisitor) error
	// VisitBackupRefs visits every reference the asset's config holds (managed credentials,
	// SSH assets, SSH agent sources). The asset's own SSHTunnelID column is not config and is
	// left to the caller.
	VisitBackupRefs(a *asset_entity.Asset, fn BackupRefVisitor) error
}

// BackupImportReconciler is implemented by codecs whose config schema is resolved at runtime
// (generic assets bound to a custom type). Before an imported asset is stored, backup_svc lets
// it drop values the schema it will be stored under (opts) no longer accepts.
type BackupImportReconciler interface {
	ReconcileBackupImport(ctx context.Context, a *asset_entity.Asset, opts BackupCodecOptions) error
}

// BackupImportValidator is implemented by codecs whose config carries a contract that must
// hold before anything is written (e.g. the SSH agent fields). backup_svc calls it on every
// imported asset during the pre-write check; an error rejects the whole import.
type BackupImportValidator interface {
	ValidateBackupImport(a *asset_entity.Asset) error
}

// BackupCustomTypeReferrer is implemented by codecs whose config binds the asset to a custom
// type (generic assets). It reports the type's slug ("" when none), so backup_svc can export
// the type definitions the selected assets use and keep the ones surviving assets still use.
type BackupCustomTypeReferrer interface {
	BackupCustomTypeSlug(a *asset_entity.Asset) (string, error)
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

// visitRef invokes fn on *slot when > 0 and marks *changed if mutated.
func visitRef(kind BackupRefKind, field string, slot *int64, fn BackupRefVisitor, changed *bool) {
	if *slot <= 0 {
		return
	}
	next := fn(BackupRef{Kind: kind, Field: field, ID: *slot})
	if next != *slot {
		*slot = next
		*changed = true
	}
}

// visitProxyChainRefs visits the SSH asset of every SSH layer in *chain (stored under field).
// A remapped hop whose layer ID was derived from the old asset ID (legacy-ssh-<id>) gets the
// matching new layer ID; a cleared hop is removed, and so is a chain left without layers.
func visitProxyChainRefs(field string, chain **asset_entity.ProxyChainConfig, fn BackupRefVisitor, changed *bool) {
	if *chain == nil {
		return
	}
	layers := (*chain).Layers
	kept := make([]asset_entity.ProxyChainLayer, 0, len(layers))
	mutated, dropped := false, false
	for i, layer := range layers {
		if layer.Type != asset_entity.ProxyChainLayerSSH || layer.SSHAssetID <= 0 {
			kept = append(kept, layer)
			continue
		}
		oldID := layer.SSHAssetID
		next := fn(BackupRef{Kind: BackupRefAsset, Field: fmt.Sprintf("%s.layers[%d].ssh_asset_id", field, i), ID: oldID})
		switch {
		case next == 0:
			dropped, mutated = true, true
			continue
		case next != oldID:
			layer.SSHAssetID = next
			if layer.ID == asset_entity.LegacySSHProxyLayerID(oldID) {
				layer.ID = asset_entity.LegacySSHProxyLayerID(next)
			}
			mutated = true
		}
		kept = append(kept, layer)
	}
	if !mutated {
		return
	}
	*changed = true
	if dropped && len(kept) == 0 {
		*chain = nil
		return
	}
	(*chain).Layers = kept
}

// visitProxySecrets visits the password field on a legacy SOCKS5 ProxyConfig.
func visitProxySecrets(proxy *asset_entity.ProxyConfig, fn BackupSecretVisitor, changed *bool) error {
	if proxy == nil {
		return nil
	}
	return visitSecretField(BackupSecret{Field: "proxy.password"}, &proxy.Password, fn, changed)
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
		return fmt.Errorf("decode extension config: %w", err)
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

// VisitUnregisteredExtensionRefs is the BackupCodec reference traversal for an extension
// asset whose asset type is not registered: only the host-owned connection config under
// connKey has a known schema, so its proxy chain is the only place a reference can be found.
func VisitUnregisteredExtensionRefs(a *asset_entity.Asset, connKey string, fn BackupRefVisitor) error {
	if a == nil || a.Config == "" {
		return nil
	}
	var cfg map[string]any
	if err := json.Unmarshal([]byte(a.Config), &cfg); err != nil {
		return fmt.Errorf("decode extension config: %w", err)
	}
	changed, err := visitExtensionConnectionRefs(cfg, connKey, fn)
	if err != nil || !changed {
		return err
	}
	encoded, err := json.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("encode extension config: %w", err)
	}
	a.Config = string(encoded)
	return nil
}

// visitExtensionConnectionRefs visits the proxy chain of the host-owned connection config
// under connKey; a connection config left empty is removed.
func visitExtensionConnectionRefs(cfg map[string]any, connKey string, fn BackupRefVisitor) (bool, error) {
	conn, ok, err := decodeExtensionConnection(cfg, connKey)
	if err != nil || !ok {
		return false, err
	}
	changed := false
	visitProxyChainRefs(connKey+".proxyChain", &conn.ProxyChain, fn, &changed)
	if !changed {
		return false, nil
	}
	if conn.ProxyChain == nil && conn.TLS == nil {
		delete(cfg, connKey)
	} else {
		cfg[connKey] = conn
	}
	return true, nil
}

// decodeExtensionConnection reads the host-owned connection config stored under connKey.
func decodeExtensionConnection(cfg map[string]any, connKey string) (*asset_entity.ExtensionConnectionConfig, bool, error) {
	stored, ok := cfg[connKey]
	if !ok || stored == nil {
		return nil, false, nil
	}
	rawBytes, err := json.Marshal(stored)
	if err != nil {
		return nil, false, fmt.Errorf("encode %s: %w", connKey, err)
	}
	var conn asset_entity.ExtensionConnectionConfig
	if err := json.Unmarshal(rawBytes, &conn); err != nil {
		return nil, false, fmt.Errorf("decode %s: %w", connKey, err)
	}
	return &conn, true, nil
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
	conn, ok, err := decodeExtensionConnection(cfg, connKey)
	if err != nil || !ok {
		return false, err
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
