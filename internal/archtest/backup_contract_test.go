package archtest

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/service/backup_svc"
	"github.com/opskat/opskat/pkg/extension"
)

// TestAllAssetTypeHandlersImplementBackupCodec enforces the OCP BackupCodec contract:
// every registered AssetTypeHandler (all built-ins plus dynamically registered extension
// asset types) must implement assettype.BackupCodec so backup_svc never drops secrets or
// credential references when a new asset type is introduced.
func TestAllAssetTypeHandlersImplementBackupCodec(t *testing.T) {
	handlers := assettype.All()
	if len(handlers) == 0 {
		t.Fatal("assettype.All() returned no registered handlers")
	}
	for _, h := range handlers {
		if _, ok := assettype.BackupCodecOf(h); !ok {
			t.Errorf("asset type handler %q does not implement assettype.BackupCodec", h.Type())
		}
	}

	const probeExtType = "archtest-backup-codec-ext"
	if err := assettype.RegisterExtensionType(assettype.ExtensionTypeSpec{
		Type:          probeExtType,
		ExtensionName: "archtest-ext",
		ConfigFields:  []string{"endpoint", "token"},
		SecretFields:  []string{"token"},
		Connection: assettype.ExtensionConnectionSpec{
			ConfigKey:  "__opskat_connection",
			ProxyChain: true,
			TLS:        true,
		},
	}); err != nil {
		t.Fatalf("RegisterExtensionType: %v", err)
	}
	t.Cleanup(func() { assettype.Unregister(probeExtType) })

	extHandler, ok := assettype.Get(probeExtType)
	if !ok {
		t.Fatalf("registered extension type %q not found", probeExtType)
	}
	if _, ok := assettype.BackupCodecOf(extHandler); !ok {
		t.Errorf("extension asset type handler %q does not implement assettype.BackupCodec", probeExtType)
	}
}

// TestBackupCodecVisitsEveryConfigRef enforces that each asset type's BackupCodec declares every
// reference its config schema holds. An int64 config field whose JSON name ends in "_id" points
// at another backed-up entity (managed credential, SSH asset, SSH agent source); a field the
// codec misses is exported without its target and left dangling — or pointing at an unrelated
// row — after a restore on another machine. The config structs are reflected independently of
// the handlers, so adding such a field without teaching the codec fails here.
func TestBackupCodecVisitsEveryConfigRef(t *testing.T) {
	sshChain := func() *asset_entity.ProxyChainConfig {
		return &asset_entity.ProxyChainConfig{Layers: []asset_entity.ProxyChainLayer{{Type: asset_entity.ProxyChainLayerSSH}}}
	}
	// Containers are non-empty and mode switches on so that every reference slot is live.
	configs := map[string]any{
		asset_entity.AssetTypeSSH: &asset_entity.SSHConfig{
			AuthType: asset_entity.AuthTypeAgent, AgentForwarding: true, ProxyChain: sshChain(),
		},
		asset_entity.AssetTypeRDP:      &asset_entity.RDPConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeVNC:      &asset_entity.VNCConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeDatabase: &asset_entity.DatabaseConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeRedis:    &asset_entity.RedisConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeEtcd:     &asset_entity.EtcdConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeMongoDB:  &asset_entity.MongoDBConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeKafka: &asset_entity.KafkaConfig{
			ProxyChain: sshChain(),
			Connect:    asset_entity.KafkaConnectConfig{Clusters: make([]asset_entity.KafkaConnectClusterConfig, 2)},
		},
		asset_entity.AssetTypeK8s: &asset_entity.K8sConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeOSS: &asset_entity.OSSConfig{ProxyChain: sshChain()},
		asset_entity.AssetTypeGeneric: &asset_entity.GenericConfig{
			CustomType:        "probe",
			Values:            map[string]asset_entity.GenericValue{"token": {}, "password": {}},
			GenericConnection: asset_entity.GenericConnection{ProxyChain: sshChain()},
		},
		asset_entity.AssetTypeLocal:  &asset_entity.LocalConfig{},
		asset_entity.AssetTypeSerial: &asset_entity.SerialConfig{},
	}
	for _, h := range assettype.All() {
		cfg, ok := configs[h.Type()]
		if !ok {
			t.Errorf("asset type %q has no config schema in this test; add it so its references are checked", h.Type())
			continue
		}
		codec, ok := assettype.BackupCodecOf(h)
		if !ok {
			continue // reported by TestAllAssetTypeHandlersImplementBackupCodec
		}
		t.Run(h.Type(), func(t *testing.T) {
			want := fillConfigRefs(t, reflect.ValueOf(cfg), "")
			raw, err := json.Marshal(cfg)
			if err != nil {
				t.Fatalf("marshal config: %v", err)
			}
			a := &asset_entity.Asset{Type: h.Type(), Config: string(raw)}
			assertVisitsRefs(t, want, func(fn assettype.BackupRefVisitor) error { return codec.VisitBackupRefs(a, fn) })
		})
	}

	// Extension assets hold references only in the host-owned connection config, whether or
	// not the asset type is registered.
	const probeExtType = "archtest-backup-ref-ext"
	if err := assettype.RegisterExtensionType(assettype.ExtensionTypeSpec{
		Type:          probeExtType,
		ExtensionName: "archtest-ext",
		ConfigFields:  []string{"endpoint"},
		Connection:    assettype.ExtensionConnectionSpec{ConfigKey: extension.HostConnectionConfigKey, ProxyChain: true, TLS: true},
	}); err != nil {
		t.Fatalf("RegisterExtensionType: %v", err)
	}
	t.Cleanup(func() { assettype.Unregister(probeExtType) })
	extHandler, ok := assettype.Get(probeExtType)
	if !ok {
		t.Fatalf("registered extension type %q not found", probeExtType)
	}
	extCodec, ok := assettype.BackupCodecOf(extHandler)
	if !ok {
		t.Fatalf("extension asset type handler %q does not implement assettype.BackupCodec", probeExtType)
	}
	extAsset := func(t *testing.T) (*asset_entity.Asset, map[string]int64) {
		conn := &asset_entity.ExtensionConnectionConfig{ProxyChain: sshChain()}
		want := fillConfigRefs(t, reflect.ValueOf(conn), extension.HostConnectionConfigKey)
		raw, err := json.Marshal(map[string]any{"endpoint": "https://probe", extension.HostConnectionConfigKey: conn})
		if err != nil {
			t.Fatalf("marshal config: %v", err)
		}
		return &asset_entity.Asset{Type: probeExtType, Config: string(raw)}, want
	}
	t.Run("extension", func(t *testing.T) {
		a, want := extAsset(t)
		assertVisitsRefs(t, want, func(fn assettype.BackupRefVisitor) error { return extCodec.VisitBackupRefs(a, fn) })
	})
	t.Run("extension not loaded", func(t *testing.T) {
		a, want := extAsset(t)
		assertVisitsRefs(t, want, func(fn assettype.BackupRefVisitor) error {
			return assettype.VisitUnregisteredExtensionRefs(a, extension.HostConnectionConfigKey, fn)
		})
	})
}

// fillConfigRefs gives every int64 field whose JSON name ends in "_id" under v a distinct ID and
// returns them by JSON path ("proxy_chain.layers[0].ssh_asset_id", "values.token.credential_id").
func fillConfigRefs(t *testing.T, v reflect.Value, path string) map[string]int64 {
	t.Helper()
	refs := make(map[string]int64)
	next := int64(1000)
	var walk func(v reflect.Value, path string)
	walk = func(v reflect.Value, path string) {
		switch v.Kind() {
		case reflect.Pointer:
			if !v.IsNil() {
				walk(v.Elem(), path)
			}
		case reflect.Struct:
			for i := 0; i < v.NumField(); i++ {
				f := v.Type().Field(i)
				name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
				if name == "-" || !f.IsExported() {
					continue
				}
				if f.Anonymous && name == "" {
					walk(v.Field(i), path)
					continue
				}
				if name == "" {
					name = f.Name
				}
				child := joinPath(path, name)
				if f.Type.Kind() == reflect.Int64 && strings.HasSuffix(name, "_id") {
					next++
					v.Field(i).SetInt(next)
					refs[child] = next
					continue
				}
				walk(v.Field(i), child)
			}
		case reflect.Slice:
			for i := 0; i < v.Len(); i++ {
				walk(v.Index(i), fmt.Sprintf("%s[%d]", path, i))
			}
		case reflect.Map:
			if v.Type().Key().Kind() != reflect.String || v.Type().Elem().Kind() == reflect.Interface {
				return
			}
			keys := v.MapKeys()
			slices.SortFunc(keys, func(a, b reflect.Value) int { return strings.Compare(a.String(), b.String()) })
			for _, k := range keys {
				elem := reflect.New(v.Type().Elem()).Elem()
				elem.Set(v.MapIndex(k))
				walk(elem, joinPath(path, k.String()))
				v.SetMapIndex(k, elem)
			}
		}
	}
	walk(v, path)
	return refs
}

func joinPath(parent, name string) string {
	if parent == "" {
		return name
	}
	return parent + "." + name
}

// refKindForField classifies a reference field by its JSON name.
func refKindForField(path string) (assettype.BackupRefKind, bool) {
	switch {
	case strings.HasSuffix(path, "credential_id"):
		return assettype.BackupRefCredential, true
	case strings.HasSuffix(path, "_source_id"):
		return assettype.BackupRefAgentSource, true
	case strings.HasSuffix(path, "asset_id"), strings.HasSuffix(path, "jump_host_id"):
		return assettype.BackupRefAsset, true
	}
	return 0, false
}

// assertVisitsRefs checks that visit reports exactly the want references with the right kind
// and JSON path, and writes back what the visitor returns.
func assertVisitsRefs(t *testing.T, want map[string]int64, visit func(assettype.BackupRefVisitor) error) {
	t.Helper()
	collect := func() map[string]int64 {
		got := make(map[string]int64)
		if err := visit(func(ref assettype.BackupRef) int64 {
			if kind, ok := refKindForField(ref.Field); !ok || kind != ref.Kind {
				t.Errorf("reference %s reported as kind %d", ref.Field, ref.Kind)
			}
			got[ref.Field] = ref.ID
			return ref.ID
		}); err != nil {
			t.Fatalf("VisitBackupRefs: %v", err)
		}
		return got
	}
	for field := range want {
		if _, ok := refKindForField(field); !ok {
			t.Errorf("config field %s looks like a reference but is neither a credential, an SSH asset nor an SSH agent source; classify it here and in the codec", field)
		}
	}
	if got := collect(); !reflect.DeepEqual(got, want) {
		t.Fatalf("visited references %v, want %v", got, want)
	}

	const offset = 100000
	if err := visit(func(ref assettype.BackupRef) int64 { return ref.ID + offset }); err != nil {
		t.Fatalf("VisitBackupRefs (remap): %v", err)
	}
	remapped := make(map[string]int64, len(want))
	for field, id := range want {
		remapped[field] = id + offset
	}
	if got := collect(); !reflect.DeepEqual(got, remapped) {
		t.Fatalf("after remapping, references are %v, want %v", got, remapped)
	}
}

// backupSvcDir is the backup service; per-type backup knowledge belongs to the BackupCodec
// (and its optional BackupImportReconciler / BackupImportValidator / BackupCustomTypeReferrer
// hooks), never to type branches here.
const backupSvcDir = "internal/service/backup_svc/"

// backupSvcTypeBranchExempt is the frozen description of backup format 1.0, keyed by asset
// type on purpose (see the file's header comment). Only shrinks.
var backupSvcTypeBranchExempt = map[string]bool{"internal/service/backup_svc/legacy_v1.go": true}

// assetTypePredicates are the *asset_entity.Asset methods that test the asset type (IsSSH,
// IsGeneric, ...), reflected so a new predicate is covered automatically.
func assetTypePredicates() map[string]bool {
	preds := make(map[string]bool)
	t := reflect.TypeOf(&asset_entity.Asset{})
	for i := 0; i < t.NumMethod(); i++ {
		m := t.Method(i)
		if strings.HasPrefix(m.Name, "Is") && m.Type.NumIn() == 1 && m.Type.NumOut() == 1 && m.Type.Out(0).Kind() == reflect.Bool {
			preds[m.Name] = true
		}
	}
	return preds
}

// checkAssetTypeBranch reports references to asset_entity.AssetType* constants and calls of
// asset type predicates.
func checkAssetTypeBranch(pf parsedFile, preds map[string]bool) []violation {
	var vs []violation
	ast.Inspect(pf.ast, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.SelectorExpr:
			if strings.HasPrefix(n.Sel.Name, "AssetType") {
				vs = append(vs, violation{file: pf.path, line: pf.fset.Position(n.Pos()).Line, message: "references " + n.Sel.Name})
			}
		case *ast.CallExpr:
			if sel, ok := n.Fun.(*ast.SelectorExpr); ok && preds[sel.Sel.Name] && len(n.Args) == 0 {
				vs = append(vs, violation{file: pf.path, line: pf.fset.Position(n.Pos()).Line, message: "calls " + sel.Sel.Name + "()"})
			}
		}
		return true
	})
	return vs
}

// TestBackupSvcDoesNotBranchOnAssetType keeps per-type backup behavior behind the codec
// registry (AGENTS.md OCP rule): a new asset type must not need edits in backup_svc.
func TestBackupSvcDoesNotBranchOnAssetType(t *testing.T) {
	preds := assetTypePredicates()
	if !preds["IsSSH"] || !preds["IsGeneric"] {
		t.Fatalf("asset type predicates not found by reflection: %v", preds)
	}
	// Guard: the checker must flag both forms and pass type-agnostic code.
	bad := parseSource(t, "x.go", `package x
import e "e"
func f(a *e.Asset) bool { return a.IsSSH() || a.Type == e.AssetTypeGeneric }`)
	if got := checkAssetTypeBranch(bad, preds); len(got) != 2 {
		t.Fatalf("checker should flag 2 branches, got %v", got)
	}
	good := parseSource(t, "x.go", `package x
func f(h interface{ VisitBackupRefs() error }) error { return h.VisitBackupRefs() }`)
	if got := checkAssetTypeBranch(good, preds); len(got) != 0 {
		t.Fatalf("checker flagged type-agnostic code: %v", got)
	}

	root := repoRoot(t)
	for _, rel := range collectGoFiles(t, root) {
		if !strings.HasPrefix(rel, backupSvcDir) || strings.HasSuffix(rel, "_test.go") || backupSvcTypeBranchExempt[rel] {
			continue
		}
		for _, v := range checkAssetTypeBranch(parseRepoFile(t, root, rel), preds) {
			t.Errorf("%s:%d: %s — backup_svc must not branch on asset type; declare it in the type's BackupCodec", v.file, v.line, v.message)
		}
	}
}

// TestBackupCoversAllGroupPolicyColumns uses reflection over group_entity.Group to ensure
// every persisted *_policy column (including CmdPolicy/QryPolicy/RdsPolicy/MgoPolicy/
// KfkPolicy/K8sPol/EtdPolicy/OssPolicy/ExtPolicy and any future protocol column) is
// covered by backup_svc collection and remapping (including stripping unmapped IDs).
func TestBackupCoversAllGroupPolicyColumns(t *testing.T) {
	groupType := reflect.TypeOf(group_entity.Group{})
	var policyFields []reflect.StructField
	for i := 0; i < groupType.NumField(); i++ {
		f := groupType.Field(i)
		gormTag := f.Tag.Get("gorm")
		if f.Type.Kind() == reflect.String &&
			(strings.Contains(gormTag, "_policy") || strings.Contains(f.Name, "Policy") || strings.HasSuffix(f.Name, "Pol")) {
			policyFields = append(policyFields, f)
		}
	}
	if len(policyFields) < 9 {
		t.Fatalf("expected at least 9 policy columns on group_entity.Group, found %d", len(policyFields))
	}

	for _, f := range policyFields {
		t.Run(f.Name, func(t *testing.T) {
			isExt := f.Name == "ExtPolicy"
			var sampleJSON string
			if isExt {
				sampleJSON = `{"ext_face":{"groups":["42","ext:ext_face:ro"]}}`
			} else {
				sampleJSON = `{"groups":["42","builtin:ro"]}`
			}

			// 1. Collection must discover custom policy group ID 42.
			g := &group_entity.Group{}
			reflect.ValueOf(g).Elem().FieldByName(f.Name).SetString(sampleJSON)
			collected := backup_svc.CollectGroupPolicyGroupIDs(g)
			found42 := false
			for _, id := range collected {
				if id == 42 {
					found42 = true
					break
				}
			}
			if !found42 {
				t.Errorf("group_entity.Group.%s: backup_svc.CollectGroupPolicyGroupIDs did not collect custom policy group ID 42 (got %v)", f.Name, collected)
			}

			// 2. Remapping with a resolver 42 -> 99 must rewrite 42 -> 99 while preserving builtin/ext IDs.
			backup_svc.RemapGroupPolicyGroupIDs(g, func(id int64) (int64, bool) { return 99, id == 42 })
			gotRemapped := reflect.ValueOf(g).Elem().FieldByName(f.Name).String()
			gotGroups := extractGroupsFromPolicyField(t, gotRemapped, isExt)
			if !containsString(gotGroups, "99") || containsString(gotGroups, "42") {
				t.Errorf("group_entity.Group.%s: expected ID 42 remapped to 99, got groups %v (raw=%s)", f.Name, gotGroups, gotRemapped)
			}
			wantPreserved := "builtin:ro"
			if isExt {
				wantPreserved = "ext:ext_face:ro"
			}
			if !containsString(gotGroups, wantPreserved) {
				t.Errorf("group_entity.Group.%s: expected %q preserved, got groups %v", f.Name, wantPreserved, gotGroups)
			}

			// 3. Remapping must strip numeric IDs the resolver cannot resolve while preserving builtin/ext IDs.
			gUnmapped := &group_entity.Group{}
			reflect.ValueOf(gUnmapped).Elem().FieldByName(f.Name).SetString(sampleJSON)
			backup_svc.RemapGroupPolicyGroupIDs(gUnmapped, func(int64) (int64, bool) { return 0, false })
			gotStripped := reflect.ValueOf(gUnmapped).Elem().FieldByName(f.Name).String()
			gotStrippedGroups := extractGroupsFromPolicyField(t, gotStripped, isExt)
			if containsString(gotStrippedGroups, "42") {
				t.Errorf("group_entity.Group.%s: expected unmapped ID 42 removed, got groups %v (raw=%s)", f.Name, gotStrippedGroups, gotStripped)
			}
			if !containsString(gotStrippedGroups, wantPreserved) {
				t.Errorf("group_entity.Group.%s: expected %q preserved when stripping unmapped IDs, got groups %v", f.Name, wantPreserved, gotStrippedGroups)
			}
		})
	}
}

func extractGroupsFromPolicyField(t *testing.T, raw string, isExt bool) []string {
	t.Helper()
	if isExt {
		var faces map[string]struct {
			Groups []string `json:"groups"`
		}
		if err := json.Unmarshal([]byte(raw), &faces); err != nil {
			t.Fatalf("unmarshal ext policy %q: %v", raw, err)
		}
		return faces["ext_face"].Groups
	}
	var p struct {
		Groups []string `json:"groups"`
	}
	if err := json.Unmarshal([]byte(raw), &p); err != nil {
		t.Fatalf("unmarshal policy %q: %v", raw, err)
	}
	return p.Groups
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}
