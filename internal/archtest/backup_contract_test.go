package archtest

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/service/backup_svc"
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
