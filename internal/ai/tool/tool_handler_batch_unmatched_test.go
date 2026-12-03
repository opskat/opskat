package tool

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"

	"github.com/opskat/opskat/internal/ai/permission"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	policyent "github.com/opskat/opskat/internal/model/entity/policy"
)

func TestHandleBatchCommand_PropagatesUnmatchedSubCmds(t *testing.T) {
	m := setupUnified(t)
	replaceExecutorForTest(t, asset_entity.AssetTypeSSH, func(_ context.Context, _ *asset_entity.Asset, _, _ string) (string, error) {
		return "ok", nil
	})

	policyJSON, err := json.Marshal(asset_entity.CommandPolicy{
		Groups: []string{policyent.BuiltinLinuxReadOnly},
	})
	require.NoError(t, err)

	web1 := &asset_entity.Asset{
		ID:        301,
		Name:      "web-1",
		Type:      asset_entity.AssetTypeSSH,
		CmdPolicy: string(policyJSON),
	}
	m.EXPECT().FindByName(gomock.Any(), "web-1").Return([]*asset_entity.Asset{web1}, nil).AnyTimes()
	m.EXPECT().Find(gomock.Any(), int64(301)).Return(web1, nil).AnyTimes()

	var shown []permission.ApprovalItem
	checker := permission.NewCommandPolicyChecker(func(_ context.Context, _ string, items []permission.ApprovalItem) permission.ApprovalResponse {
		shown = append(shown, items...)
		return permission.ApprovalResponse{Decision: "allow"}
	})
	ctx := permission.WithPolicyChecker(context.Background(), checker)

	_, err = handleBatchCommand(ctx, map[string]any{
		"commands": `[{"asset":"web-1","command":"du -sh * | sort -hr | awk '{print $1}'"}]`,
	})
	require.NoError(t, err)
	require.Len(t, shown, 1)
	assert.Equal(t, []string{"awk '{print $1}'"}, shown[0].UnmatchedSubCmds)
}
