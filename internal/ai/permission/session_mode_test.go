package permission

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/mock/gomock"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/grant_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	policyent "github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/repository/grant_repo"
)

func linuxReadOnlySSHAsset(id int64, mode string, groupID int64) *asset_entity.Asset {
	return &asset_entity.Asset{
		ID:             id,
		Name:           "web-01",
		Type:           asset_entity.AssetTypeSSH,
		GroupID:        groupID,
		PermissionMode: mode,
		CmdPolicy: mustJSON(asset_entity.CommandPolicy{
			Groups: []string{
				policyent.BuiltinLinuxReadOnly,
				policyent.BuiltinDockerReadOnly,
				policyent.BuiltinDangerousDeny,
			},
		}),
	}
}

func registerStubGrantRepoForTest(t *testing.T, sessionID string, items []*grant_entity.GrantItem) *stubGrantRepo {
	t.Helper()
	repo := newStubGrantRepo()
	repo.sessions[sessionID] = &grant_entity.GrantSession{
		ID:     sessionID,
		Status: grant_entity.GrantStatusApproved,
	}
	repo.items[sessionID] = items

	orig := grant_repo.Grant()
	grant_repo.RegisterGrant(repo)
	t.Cleanup(func() {
		grant_repo.RegisterGrant(orig)
	})
	return repo
}

func TestBuiltinReadOnlyExpansion_PipelinesAndSafetyInvariants(t *testing.T) {
	ctx, mockAsset, _ := setupPolicyTest(t)
	mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(linuxReadOnlySSHAsset(1, "", 0), nil).AnyTimes()
	mockAsset.EXPECT().Find(gomock.Any(), int64(2)).Return(&asset_entity.Asset{
		ID:   2,
		Name: "empty-policy-ssh",
		Type: asset_entity.AssetTypeSSH,
	}, nil).AnyTimes()

	allowed := []string{
		"du -sh /* 2>/dev/null | sort | head -n 20",
		"df -hT && lsblk -f && findmnt -D",
		"systemctl list-units --type=service",
		"systemctl list-unit-files --state=enabled && systemctl is-active nginx && systemctl is-enabled nginx && systemctl show nginx -p ActiveState",
		"cat /var/log/syslog | egrep -i err | cut -d' ' -f1-4 | sort | uniq -c | column -t",
		"zgrep -i error /var/log/app.log.gz | nl | tail -n 20",
		"hostname && hostname -f && hostname -I && hostname -i && hostname -s",
		"uptime -p && id -u && pwd -P && nproc && lscpu && lsmem && lspci && lsusb && getconf PAGE_SIZE",
		"sysctl -a && mount && mount -l && dmesg -T | tail -n 50 && dmesg | grep -i oom",
		"lvs && vgs && pvs",
		"echo hello | tr a-z A-Z | rev",
		"docker system df -v",
		"docker info --format '{{json .}}' && docker version --format '{{.Server.Version}}'",
	}
	for _, cmd := range allowed {
		t.Run("allow/"+cmd, func(t *testing.T) {
			res := CheckPermission(ctx, asset_entity.AssetTypeSSH, 1, cmd)
			assert.Equal(t, aictx.Allow, res.Decision)
			assert.Equal(t, aictx.SourcePolicyAllow, res.DecisionSource)
		})
	}

	mustConfirm := []string{
		"echo pwn > /etc/cron.d/x",
		"date -s 2026-01-01",
		"hostname evil",
		"env rm -rf /",
		"mount /dev/sda /mnt",
		"du -sh * | awk '{print $1}'",
		"cat /etc/hosts | sed -i 's/a/b/' /etc/hosts",
		"sysctl -w vm.swappiness=10",
		"docker system prune -f",
		"systemctl restart nginx",
		// 能靠参数写文件或执行程序：不能因为程序名在只读组里就放行
		"sort -o /etc/passwd /tmp/x",
		"uniq /tmp/a /etc/hosts",
		"tree -o /etc/crontab /",
		"xxd -r /tmp/a /usr/bin/ls",
		"rg --pre /tmp/evil.sh x /",
		"dmesg -C",
		"docker compose config -o /etc/passwd",
		"sysctl -n vm.swappiness=10",
		"sysctl -n -w vm.swappiness=10",
	}
	for _, cmd := range mustConfirm {
		t.Run("need_confirm/"+cmd, func(t *testing.T) {
			res := CheckPermission(ctx, asset_entity.AssetTypeSSH, 1, cmd)
			assert.Equal(t, aictx.NeedConfirm, res.Decision)
		})
	}

	t.Run("empty SSH CmdPolicy remains fail-closed", func(t *testing.T) {
		res := CheckPermission(ctx, asset_entity.AssetTypeSSH, 2, "ls -la")
		assert.Equal(t, aictx.NeedConfirm, res.Decision)
		assert.Empty(t, res.UnmatchedSubCmds, "single command with zero allow rules should not echo full command")
	})
}

func TestUnmatchedSubCmds_DiagnosticsAndPropagation(t *testing.T) {
	ctx, mockAsset, _ := setupPolicyTest(t)
	mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(linuxReadOnlySSHAsset(1, "", 0), nil).AnyTimes()

	t.Run("mixed pipeline reports only unmatched sub-commands", func(t *testing.T) {
		cmd := "du -sh * | sort | awk '{print $1}'"
		res := CheckPermission(ctx, asset_entity.AssetTypeSSH, 1, cmd)
		assert.Equal(t, aictx.NeedConfirm, res.Decision)
		assert.Equal(t, []string{"awk '{print $1}'"}, res.UnmatchedSubCmds)
	})

	t.Run("output redirection to real file is surfaced as unmatched sub-command", func(t *testing.T) {
		res := CheckPermission(ctx, asset_entity.AssetTypeSSH, 1, "echo pwn > /etc/cron.d/x")
		assert.Equal(t, aictx.NeedConfirm, res.Decision)
		assert.Equal(t, []string{"> /etc/cron.d/x"}, res.UnmatchedSubCmds)
	})

	t.Run("multiple unmatched sub-commands are deduplicated in appearance order", func(t *testing.T) {
		cmd := "ls -la && systemctl restart nginx && foo --bar && systemctl restart nginx"
		res := CheckPermission(ctx, asset_entity.AssetTypeSSH, 1, cmd)
		assert.Equal(t, aictx.NeedConfirm, res.Decision)
		assert.Equal(t, []string{"systemctl restart nginx", "foo --bar"}, res.UnmatchedSubCmds)
	})

	t.Run("handleConfirm propagates UnmatchedSubCmds to ApprovalItem and round-trips through wire structs", func(t *testing.T) {
		cmd := "du -sh * | sort | awk '{print $1}'"
		var shown []ApprovalItem
		checker := NewCommandPolicyChecker(func(_ context.Context, _ string, items []ApprovalItem) ApprovalResponse {
			shown = items
			return ApprovalResponse{Decision: "allow"}
		})

		res := checker.CheckForAsset(ctx, 1, asset_entity.AssetTypeSSH, cmd)
		require.Len(t, shown, 1)
		assert.Equal(t, []string{"awk '{print $1}'"}, shown[0].UnmatchedSubCmds)
		assert.Equal(t, aictx.Allow, res.Decision)
		assert.Equal(t, aictx.SourceUserAllow, res.DecisionSource)
		assert.Equal(t, []string{"awk '{print $1}'"}, res.UnmatchedSubCmds)

		req := RequestOfApprovalItem(shown[0])
		assert.Equal(t, []string{"awk '{print $1}'"}, req.UnmatchedSubCmds)
		assert.Equal(t, []string{"awk '{print $1}'"}, ApprovalItemOfRequest(req).UnmatchedSubCmds)

		batchItem := BatchItemOfApprovalItem(shown[0])
		assert.Equal(t, []string{"awk '{print $1}'"}, batchItem.UnmatchedSubCmds)
		assert.Equal(t, []string{"awk '{print $1}'"}, ApprovalItemOfBatchItem(batchItem).UnmatchedSubCmds)
	})
}

func TestSessionPermissionMode_Ask(t *testing.T) {
	ctx, mockAsset, _ := setupPolicyTest(t)
	askCtx := aictx.WithSessionPermissionMode(ctx, policyent.SessionPermissionModeAsk)

	sshA := linuxReadOnlySSHAsset(1, policyent.PermissionModeAutopilot, 0)
	mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(sshA, nil).AnyTimes()

	t.Run("SSH skips allow-list, honors DenyList, does not call reviewer, omits UnmatchedSubCmds", func(t *testing.T) {
		f := registerFakeReviewer(t, reviewPass)

		res := CheckPermission(askCtx, asset_entity.AssetTypeSSH, 1, "ls -la && cat /etc/hosts")
		assert.Equal(t, aictx.NeedConfirm, res.Decision)
		assert.Empty(t, res.UnmatchedSubCmds)
		assert.Empty(t, f.calls)
		assert.False(t, ReviewsCommands(askCtx, 1))

		denied := CheckPermission(askCtx, asset_entity.AssetTypeSSH, 1, "rm -rf /")
		assert.Equal(t, aictx.Deny, denied.Decision)
		assert.Equal(t, aictx.SourcePolicyDeny, denied.DecisionSource)
	})

	t.Run("SSH honors explicit session Grant in ask mode", func(t *testing.T) {
		const sid = "sess-ask-ssh"
		registerStubGrantRepoForTest(t, sid, []*grant_entity.GrantItem{
			{GrantSessionID: sid, ToolName: "exec", AssetID: 1, Command: "ls *"},
		})
		grantCtx := aictx.WithSessionID(askCtx, sid)

		allowed := CheckPermission(grantCtx, asset_entity.AssetTypeSSH, 1, "ls -la")
		assert.Equal(t, aictx.Allow, allowed.Decision)
		assert.Equal(t, aictx.SourceGrantAllow, allowed.DecisionSource)

		stillConfirm := CheckPermission(grantCtx, asset_entity.AssetTypeSSH, 1, "cat /etc/hosts")
		assert.Equal(t, aictx.NeedConfirm, stillConfirm.Decision)
	})

	t.Run("non-SSH types downgrade PolicyAllow to NeedConfirm while preserving Deny and session Grants", func(t *testing.T) {
		dbAsset := &asset_entity.Asset{ID: 10, Name: "db-1", Type: asset_entity.AssetTypeDatabase}
		redisAsset := &asset_entity.Asset{ID: 11, Name: "redis-1", Type: asset_entity.AssetTypeRedis}
		k8sAsset := &asset_entity.Asset{ID: 12, Name: "k8s-1", Type: asset_entity.AssetTypeK8s}
		cpAsset := &asset_entity.Asset{
			ID: 13, Name: "ssh-cp", Type: asset_entity.AssetTypeSSH,
			CmdPolicy: mustJSON(asset_entity.CommandPolicy{
				AllowList: []string{"cp:*"},
				DenyList:  []string{"cp:write:/etc/*"},
			}),
		}
		for _, a := range []*asset_entity.Asset{dbAsset, redisAsset, k8sAsset, cpAsset} {
			mockAsset.EXPECT().Find(gomock.Any(), a.ID).Return(a, nil).AnyTimes()
		}

		// PolicyAllow downgraded to NeedConfirm without grant
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(askCtx, asset_entity.AssetTypeDatabase, 10, "SELECT 1").Decision)
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(askCtx, asset_entity.AssetTypeRedis, 11, "GET k1").Decision)
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(askCtx, asset_entity.AssetTypeK8s, 12, "kubectl get pods").Decision)
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(askCtx, GrantToolCpRead, 13, "/var/log/app.log").Decision)

		// DenyList still blocks
		assert.Equal(t, aictx.Deny, CheckPermission(askCtx, asset_entity.AssetTypeDatabase, 10, "DROP TABLE users").Decision)
		assert.Equal(t, aictx.Deny, CheckPermission(askCtx, asset_entity.AssetTypeRedis, 11, "FLUSHALL").Decision)
		assert.Equal(t, aictx.Deny, CheckPermission(askCtx, asset_entity.AssetTypeK8s, 12, "kubectl delete pod x").Decision)
		assert.Equal(t, aictx.Deny, CheckPermission(askCtx, GrantToolCpWrite, 13, "/etc/passwd").Decision)

		// Explicit session grants still allow
		const sid = "sess-ask-multi"
		registerStubGrantRepoForTest(t, sid, []*grant_entity.GrantItem{
			{GrantSessionID: sid, ToolName: "sql", AssetID: 10, Command: "SELECT *"},
			{GrantSessionID: sid, ToolName: "redis", AssetID: 11, Command: "GET *"},
			{GrantSessionID: sid, ToolName: "k8s", AssetID: 12, Command: "kubectl get *"},
			{GrantSessionID: sid, ToolName: GrantToolCp, AssetID: 13, Command: "/var/log/*"},
		})
		grantCtx := aictx.WithSessionID(askCtx, sid)

		for _, tc := range []struct {
			assetType string
			assetID   int64
			cmd       string
		}{
			{asset_entity.AssetTypeDatabase, 10, "SELECT 1"},
			{asset_entity.AssetTypeRedis, 11, "GET k1"},
			{asset_entity.AssetTypeK8s, 12, "kubectl get pods"},
			{GrantToolCpRead, 13, "/var/log/app.log"},
		} {
			r := CheckPermission(grantCtx, tc.assetType, tc.assetID, tc.cmd)
			assert.Equal(t, aictx.Allow, r.Decision, tc.assetType)
			assert.Equal(t, aictx.SourceGrantAllow, r.DecisionSource, tc.assetType)
		}
	})

	t.Run("generic HTTP policy allow is downgraded by CheckPermissions safety net and honors Grants", func(t *testing.T) {
		genCtx := reviewedGenericAsset(t, policyent.PermissionModeAssisted)
		genAskCtx := aictx.WithSessionPermissionMode(genCtx, policyent.SessionPermissionModeAsk)
		f := registerFakeReviewer(t, reviewPass)

		r := CheckPermission(genAskCtx, asset_entity.AssetTypeGeneric, 1, "GET /api/dashboards")
		assert.Equal(t, aictx.NeedConfirm, r.Decision)
		assert.Empty(t, f.calls)

		const sid = "sess-ask-generic"
		registerStubGrantRepoForTest(t, sid, []*grant_entity.GrantItem{
			{GrantSessionID: sid, ToolName: "generic", AssetID: 1, Command: "GET /api/*"},
		})
		granted := CheckPermission(aictx.WithSessionID(genAskCtx, sid), asset_entity.AssetTypeGeneric, 1, "GET /api/dashboards")
		assert.Equal(t, aictx.Allow, granted.Decision)
		assert.Equal(t, aictx.SourceGrantAllow, granted.DecisionSource)
	})
}

func TestSessionPermissionMode_ReadOnlyAssistedAutoAndCeilings(t *testing.T) {
	const writeCmd = "systemctl restart nginx"

	t.Run("read_only honors allow-list, prompts on writes, never invokes reviewer even if asset is assisted/autopilot", func(t *testing.T) {
		ctx, mockAsset, _ := setupPolicyTest(t)
		mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(linuxReadOnlySSHAsset(1, policyent.PermissionModeAutopilot, 0), nil).AnyTimes()
		roCtx := aictx.WithSessionPermissionMode(ctx, policyent.SessionPermissionModeReadOnly)
		f := registerFakeReviewer(t, reviewPass)

		allow := CheckPermission(roCtx, asset_entity.AssetTypeSSH, 1, "ls -la")
		assert.Equal(t, aictx.Allow, allow.Decision)
		assert.Equal(t, aictx.SourcePolicyAllow, allow.DecisionSource)

		confirm := CheckPermission(roCtx, asset_entity.AssetTypeSSH, 1, writeCmd)
		assert.Equal(t, aictx.NeedConfirm, confirm.Decision)
		assert.Nil(t, confirm.Review)
		assert.Empty(t, f.calls)
		assert.False(t, ReviewsCommands(roCtx, 1))
	})

	t.Run("assisted invokes reviewer when ceiling is unset, clamps to read_only on explicit default ceiling", func(t *testing.T) {
		ctx, mockAsset, groups := setupPolicyTest(t)
		groups.groups[10] = &group_entity.Group{ID: 10, ParentID: 20}
		groups.groups[20] = &group_entity.Group{ID: 20, PermissionMode: policyent.PermissionModeDefault}

		mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(linuxReadOnlySSHAsset(1, "", 0), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(2)).Return(linuxReadOnlySSHAsset(2, policyent.PermissionModeDefault, 0), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(3)).Return(linuxReadOnlySSHAsset(3, "", 10), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(4)).Return(linuxReadOnlySSHAsset(4, policyent.PermissionModeAutopilot, 0), nil).AnyTimes()

		assistedCtx := aictx.WithSessionPermissionMode(ctx, policyent.SessionPermissionModeAssisted)

		// Unset ceiling -> assisted review pass
		f := registerFakeReviewer(t, reviewPass)
		assert.True(t, ReviewsCommands(assistedCtx, 1))
		r := CheckPermission(assistedCtx, asset_entity.AssetTypeSSH, 1, writeCmd)
		assert.Equal(t, aictx.Allow, r.Decision)
		assert.Equal(t, aictx.SourceAssistedAllow, r.DecisionSource)
		assert.Len(t, f.calls, 1)

		// Explicit asset default ceiling -> clamped to read_only (no review)
		f2 := registerFakeReviewer(t, reviewPass)
		assert.False(t, ReviewsCommands(assistedCtx, 2))
		r2 := CheckPermission(assistedCtx, asset_entity.AssetTypeSSH, 2, writeCmd)
		assert.Equal(t, aictx.NeedConfirm, r2.Decision)
		assert.Empty(t, f2.calls)

		// Explicit ancestor group default ceiling -> clamped to read_only (no review)
		assert.False(t, ReviewsCommands(assistedCtx, 3))
		r3 := CheckPermission(assistedCtx, asset_entity.AssetTypeSSH, 3, writeCmd)
		assert.Equal(t, aictx.NeedConfirm, r3.Decision)
		assert.Empty(t, f2.calls)

		// Explicit autopilot ceiling -> stays autopilot (reject becomes Deny)
		registerFakeReviewer(t, reviewReject)
		assert.True(t, ReviewsCommands(assistedCtx, 4))
		r4 := CheckPermission(assistedCtx, asset_entity.AssetTypeSSH, 4, writeCmd)
		assert.Equal(t, aictx.Deny, r4.Decision)
		assert.Equal(t, aictx.SourceAutopilotDeny, r4.DecisionSource)
	})

	t.Run("auto sends writes to the reviewer (reject → Deny), keeps Deny/unparseable/piped/secret/delete/ceilings safe", func(t *testing.T) {
		ctx, mockAsset, groups := setupPolicyTest(t)
		groups.groups[10] = &group_entity.Group{ID: 10, ParentID: 20}
		groups.groups[20] = &group_entity.Group{ID: 20, PermissionMode: policyent.PermissionModeDefault}

		mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(linuxReadOnlySSHAsset(1, "", 0), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(2)).Return(linuxReadOnlySSHAsset(2, policyent.PermissionModeDefault, 0), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(3)).Return(linuxReadOnlySSHAsset(3, "", 10), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(4)).Return(linuxReadOnlySSHAsset(4, policyent.PermissionModeAssisted, 0), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(5)).Return(linuxReadOnlySSHAsset(5, policyent.PermissionModeAutopilot, 0), nil).AnyTimes()
		mockAsset.EXPECT().Find(gomock.Any(), int64(999)).Return(nil, errors.New("asset lookup failed")).AnyTimes()

		autoCtx := aictx.WithSessionPermissionMode(ctx, policyent.SessionPermissionModeAuto)
		f := registerFakeReviewer(t, reviewReject)

		// Unset ceiling: allow-listed stays SourcePolicyAllow; writes go to the reviewer, a rejection blocks without asking
		readRes := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, "ls -la")
		assert.Equal(t, aictx.Allow, readRes.Decision)
		assert.Equal(t, aictx.SourcePolicyAllow, readRes.DecisionSource)

		writeRes := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, writeCmd)
		assert.Equal(t, aictx.Deny, writeRes.Decision)
		assert.Equal(t, aictx.SourceSessionAutoDeny, writeRes.DecisionSource)
		require.NotNil(t, writeRes.Review)
		assert.Equal(t, policyent.SessionPermissionModeAuto, writeRes.Review.Mode)
		assert.Len(t, f.calls, 1)
		assert.True(t, ReviewsCommands(autoCtx, 1))

		// DenyList still hard-denies in auto mode
		denyRes := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, "rm -rf /")
		assert.Equal(t, aictx.Deny, denyRes.Decision)
		assert.Equal(t, aictx.SourcePolicyDeny, denyRes.DecisionSource)

		// Unparseable shell, no-command shell, piped stdin, and delete approval type still require human confirmation
		unparseable := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, `echo "unterminated`)
		assert.Equal(t, aictx.NeedConfirm, unparseable.Decision)
		assert.Equal(t, aictx.ReviewReasonPolicyUnparseable, unparseable.UnreviewableReason)

		noCmd := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, "FOO=bar")
		assert.Equal(t, aictx.NeedConfirm, noCmd.Decision)
		assert.Equal(t, aictx.ReviewReasonNoCommand, noCmd.UnreviewableReason)

		piped := CheckPermissions(autoCtx, []PermissionRequest{{
			AssetType: asset_entity.AssetTypeSSH, AssetID: 1, Command: writeCmd, PipedInput: true,
		}})[0]
		assert.Equal(t, aictx.NeedConfirm, piped.Decision)

		delRes := CheckPermissions(autoCtx, []PermissionRequest{{
			AssetType: ApprovalTypeDelete, AssetID: 1, Command: "delete asset web-01",
		}})[0]
		assert.Equal(t, aictx.NeedConfirm, delRes.Decision)

		// Explicit asset default ceiling blocks auto
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 2, writeCmd).Decision)

		// Explicit group default ceiling blocks auto
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 3, writeCmd).Decision)

		// Explicit assisted ceiling clamps auto to assisted (must go through reviewer!)
		assert.True(t, ReviewsCommands(autoCtx, 4))
		assistedClamped := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 4, writeCmd)
		assert.Equal(t, aictx.NeedConfirm, assistedClamped.Decision)
		require.NotNil(t, assistedClamped.Review)
		assert.Equal(t, aictx.ReviewReject, assistedClamped.Review.Outcome)
		assert.Equal(t, policyent.PermissionModeAssisted, assistedClamped.Review.Mode)

		// Explicit autopilot ceiling clamps auto to autopilot (reject -> Deny)
		assert.True(t, ReviewsCommands(autoCtx, 5))
		autopilotClamped := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 5, writeCmd)
		assert.Equal(t, aictx.Deny, autopilotClamped.Decision)
		assert.Equal(t, aictx.SourceAutopilotDeny, autopilotClamped.DecisionSource)

		// Asset lookup error fails closed to read_only (does NOT auto-allow)
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 999, writeCmd).Decision)
	})

	t.Run("auto runs a write only when the reviewer passes it; no reviewer or a failed review asks the user", func(t *testing.T) {
		ctx, mockAsset, _ := setupPolicyTest(t)
		mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(linuxReadOnlySSHAsset(1, "", 0), nil).AnyTimes()
		autoCtx := aictx.WithSessionPermissionMode(ctx, policyent.SessionPermissionModeAuto)

		f := registerFakeReviewer(t, reviewPass)
		pass := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, writeCmd)
		assert.Equal(t, aictx.Allow, pass.Decision)
		assert.Equal(t, aictx.SourceSessionAutoAllow, pass.DecisionSource)
		assert.Len(t, f.calls, 1)

		registerFakeReviewer(t, reviewFail)
		failed := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, writeCmd)
		assert.Equal(t, aictx.NeedConfirm, failed.Decision)
		require.NotNil(t, failed.Review)
		assert.Equal(t, aictx.ReviewFail, failed.Review.Outcome)

		orig := reviewer
		SetReviewer(nil)
		t.Cleanup(func() { SetReviewer(orig) })
		noReviewer := CheckPermission(autoCtx, asset_entity.AssetTypeSSH, 1, writeCmd)
		assert.Equal(t, aictx.NeedConfirm, noReviewer.Decision)
		require.NotNil(t, noReviewer.Review)
		assert.Equal(t, aictx.ReviewReasonNoReviewer, noReviewer.Review.Reason)
	})

	t.Run("auto mode never auto-allows reading generic secret_value", func(t *testing.T) {
		genCtx := reviewedGenericAsset(t, policyent.PermissionModeInherit)
		autoGenCtx := aictx.WithSessionPermissionMode(genCtx, policyent.SessionPermissionModeAuto)
		f := registerFakeReviewer(t, reviewPass)

		res := CheckPermission(autoGenCtx, asset_entity.AssetTypeGeneric, 1, "secret:token")
		assert.Equal(t, aictx.NeedConfirm, res.Decision)
		assert.Equal(t, aictx.ReviewReasonSecretValue, res.UnreviewableReason)
		assert.Empty(t, f.calls)
	})

	t.Run("invalid session permission mode fails closed to read_only", func(t *testing.T) {
		ctx, mockAsset, _ := setupPolicyTest(t)
		mockAsset.EXPECT().Find(gomock.Any(), int64(1)).Return(linuxReadOnlySSHAsset(1, "", 0), nil).AnyTimes()
		badCtx := aictx.WithSessionPermissionMode(ctx, "yolo")
		f := registerFakeReviewer(t, reviewPass)

		assert.Equal(t, aictx.Allow, CheckPermission(badCtx, asset_entity.AssetTypeSSH, 1, "ls -la").Decision)
		assert.Equal(t, aictx.NeedConfirm, CheckPermission(badCtx, asset_entity.AssetTypeSSH, 1, writeCmd).Decision)
		assert.Empty(t, f.calls)
	})
}
