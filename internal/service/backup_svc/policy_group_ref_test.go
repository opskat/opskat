package backup_svc

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/cago-frame/cago/database/db"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/opskat/opskat/internal/model/entity/group_entity"
	"github.com/opskat/opskat/internal/model/entity/policy_group_entity"
	"github.com/opskat/opskat/internal/repository/group_repo"
	"github.com/opskat/opskat/internal/repository/policy_group_repo"
)

// roundTrip serializes a backup the way it travels (file / WebDAV / Gist) and reads it back.
func roundTrip(t *testing.T, data *BackupData) *BackupData {
	t.Helper()
	raw, err := json.Marshal(data)
	require.NoError(t, err)
	var out BackupData
	require.NoError(t, json.Unmarshal(raw, &out))
	return &out
}

func TestImport_MergeKeepsRefsToSurvivingLocalPolicyGroups(t *testing.T) {
	seed := func(t *testing.T) (context.Context, *policy_group_entity.PolicyGroup) {
		ctx := setupFullBackupTest(t)
		deny := &policy_group_entity.PolicyGroup{Name: "deny-rm", PolicyType: policy_group_entity.PolicyTypeCommand, Policy: `{"deny_list":["rm *"]}`}
		require.NoError(t, policy_group_repo.PolicyGroup().Create(ctx, deny))
		policyJSON := fmt.Sprintf(`{"groups":["%d"]}`, deny.ID)
		require.NoError(t, group_repo.Group().Create(ctx, &group_entity.Group{Name: "prod", CmdPolicy: policyJSON, MgoPolicy: policyJSON}))
		return ctx, deny
	}
	ref := func(id int64) string { return fmt.Sprintf(`"%d"`, id) }

	for _, tc := range []struct {
		name          string
		includeGroups bool
	}{
		{name: "backup without policy groups", includeGroups: false},
		{name: "backup with policy groups, import unchecked", includeGroups: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, deny := seed(t)
			data, err := Export(ctx, &ExportOptions{IncludePolicyGroups: tc.includeGroups}, nil)
			require.NoError(t, err)

			_, err = Import(ctx, roundTrip(t, data), &ImportOptions{ImportAssets: true, ImportPolicyGroups: false, Mode: "merge"}, taggedCredentialCrypto{tag: "dst:"})
			require.NoError(t, err)

			var groups []*group_entity.Group
			require.NoError(t, db.Ctx(ctx).Where("name = ?", "prod").Find(&groups).Error)
			require.Len(t, groups, 2)
			for _, g := range groups {
				assert.Contains(t, g.CmdPolicy, ref(deny.ID), "deny group must keep applying after a merge restore")
				assert.Contains(t, g.MgoPolicy, ref(deny.ID))
			}
		})
	}
}
