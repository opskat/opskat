package permission

import (
	"context"
	"fmt"
	"strings"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/approval"
)

// ApprovalItem 统一审批项，AI 和 opsctl 共用
type ApprovalItem struct {
	Type      string `json:"type"` // "exec", "k8s", "sql", "redis", "mongo", "kafka", "cp", "grant", "delete"
	AssetID   int64  `json:"asset_id"`
	AssetName string `json:"asset_name"`
	GroupID   int64  `json:"group_id,omitempty"`
	GroupName string `json:"group_name,omitempty"`
	Command   string `json:"command"`
	Detail    string `json:"detail,omitempty"`
	// Action / Resource / Resources are set only for extension types registered
	// with a ClassifyFunc (type_registry.go): the check_policy classification of
	// Command, shown next to it so approving means approving a legible (action,
	// resources) pair rather than only an opaque exec string (spec 参数级策略 ›
	// 审批展示). Resources lists every resource the call touches as the extension
	// returned it; Resource is that resource when there is exactly one.
	Action    string   `json:"action,omitempty"`
	Resource  string   `json:"resource,omitempty"`
	Resources []string `json:"resources,omitempty"`
	// RememberPattern is set together with Action: the "<action>[:<resource-glob>]"
	// tail an "always allow" persists as ext:<type>:<tail>. One resource: its exact
	// tail (a literal resource glob-quoted, so untouched it grants only the resource
	// shown). Several: the narrowest "<action>:<common-prefix>*" covering all of
	// them, else the bare action (multiResourceRememberPattern). The "Remember"
	// editor pre-fills and edits this instead of Command; an edited value must keep
	// "<action>:", and echoing the pre-fill back unchanged is no edit.
	RememberPattern string `json:"remember_pattern,omitempty"`
	// Review 是模型审核结果：辅助审批下审核未通过或审核失败时带上，给人看为什么要确认。
	Review *aictx.ReviewInfo `json:"review,omitempty"`
	// UnmatchedSubCmds 记录 shell 复合命令中未命中放行规则的子命令，供审批界面精准提示原因。
	UnmatchedSubCmds []string `json:"unmatched_sub_cmds,omitempty"`
}

// ApprovalItemOfRequest is the approval item an opsctl single-approval request
// carries: the request is the item's wire form (internal/approval does not depend on
// this package), so opsctl's terminal prompt and the desktop dialog answering the
// request read the same item.
func ApprovalItemOfRequest(req approval.ApprovalRequest) ApprovalItem {
	return ApprovalItem{
		Type: req.Type, AssetID: req.AssetID, AssetName: req.AssetName,
		GroupID: req.GroupID, GroupName: req.GroupName,
		Command: req.Command, Detail: req.Detail,
		Action: req.Action, Resource: req.Resource, Resources: req.Resources, RememberPattern: req.RememberPattern,
		Review: req.Review, UnmatchedSubCmds: req.UnmatchedSubCmds,
	}
}

// ApprovalItemOfBatchItem is ApprovalItemOfRequest for one item of an opsctl batch
// approval.
func ApprovalItemOfBatchItem(item approval.BatchItem) ApprovalItem {
	return ApprovalItem{
		Type: item.Type, AssetID: item.AssetID, AssetName: item.AssetName, Command: item.Command, Detail: item.Detail,
		Action: item.Action, Resource: item.Resource, Resources: item.Resources, RememberPattern: item.RememberPattern,
		Review: item.Review, UnmatchedSubCmds: item.UnmatchedSubCmds,
	}
}

// RequestOfApprovalItem is ApprovalItemOfRequest's inverse: the wire request that asks
// the desktop dialog about item, for an approver holding an item rather than a request
// (opsctl mcp's desktop fallback). The caller sets Kind and SessionID.
func RequestOfApprovalItem(item ApprovalItem) approval.ApprovalRequest {
	return approval.ApprovalRequest{
		Type: item.Type, AssetID: item.AssetID, AssetName: item.AssetName,
		GroupID: item.GroupID, GroupName: item.GroupName,
		Command: item.Command, Detail: item.Detail,
		Action: item.Action, Resource: item.Resource, Resources: item.Resources, RememberPattern: item.RememberPattern,
		Review: item.Review, UnmatchedSubCmds: item.UnmatchedSubCmds,
	}
}

// BatchItemOfApprovalItem is ApprovalItemOfBatchItem's inverse.
func BatchItemOfApprovalItem(item ApprovalItem) approval.BatchItem {
	return approval.BatchItem{
		Type: item.Type, AssetID: item.AssetID, AssetName: item.AssetName, Command: item.Command, Detail: item.Detail,
		Action: item.Action, Resource: item.Resource, Resources: item.Resources, RememberPattern: item.RememberPattern,
		Review: item.Review, UnmatchedSubCmds: item.UnmatchedSubCmds,
	}
}

// ApprovalResponse 统一审批响应
type ApprovalResponse struct {
	Decision    string         `json:"decision"`               // "allow", "deny", "allowAll"
	EditedItems []ApprovalItem `json:"edited_items,omitempty"` // grant: 用户可能编辑了 items
}

const (
	// ApprovalKindSingle 是可选择本次允许或保存 grant pattern 的普通命令审批。
	ApprovalKindSingle = "single"
	// ApprovalKindOnce 是没有可复用 grant 契约的普通一次性审批。
	ApprovalKindOnce = "once"
	// ApprovalKindBatch 是聚合命令审批，只允许整批本次放行或拒绝。
	ApprovalKindBatch = "batch"
	// ApprovalKindGrant 是 request_permission 的显式 grant 审批。
	ApprovalKindGrant = "grant"
	// ApprovalKindLocalTool 是可保存会话内 pattern 的本地工具审批。
	ApprovalKindLocalTool = "local_tool"
	// ApprovalKindDelete 删除类审批不可 grant，前端不渲染 rememberMode。
	ApprovalKindDelete = "delete"
)

// KindAllowsSessionGrant reports whether an approval of kind may be answered with
// allowAll ("allow for this session"): only single and local_tool carry a pattern a
// grant can be saved under. ParseApprovalResponse enforces it; approvers that build
// their own choices (opsctl mcp's client prompt) offer the option from the same rule.
func KindAllowsSessionGrant(kind string) bool {
	return kind == ApprovalKindSingle || kind == ApprovalKindLocalTool
}

// ApprovalDecision 是经过 ParseApprovalResponse 白名单解析后的 typed 决策。
// Deny 是零值，使任何遗漏的 switch/default 都天然 fail-closed。
type ApprovalDecision uint8

const (
	ApprovalDeny ApprovalDecision = iota
	ApprovalAllow
	ApprovalAllowAll
)

// ParsedApprovalResponse 是唯一允许消费者使用的审批响应形态。
type ParsedApprovalResponse struct {
	Decision    ApprovalDecision
	EditedItems []ApprovalItem
}

// ParseApprovalResponse 在 permission seam 一次性校验所有 AI/opsctl 审批响应。
// 字符串必须精确命中白名单；不做 Trim/EqualFold，避免损坏/大小写漂移被解释成授权。
// allowAll 只属于真正支持 pattern grant 的 single/local_tool；delete/batch/extension
// 等普通审批只有 allow。edited_items 仅在 grant 或 allowAll 时有意义，并且每项必须
// 同时带 type 与非空 command，防止半解析/零值条目落成意外的宽授权。
func ParseApprovalResponse(kind string, resp ApprovalResponse, expectedItems ...[]ApprovalItem) (ParsedApprovalResponse, error) {
	parsed := ParsedApprovalResponse{Decision: ApprovalDeny}

	switch resp.Decision {
	case "deny":
		return parsed, nil
	case "allow":
		parsed.Decision = ApprovalAllow
	case "allowAll":
		if !KindAllowsSessionGrant(kind) {
			return ParsedApprovalResponse{Decision: ApprovalDeny},
				fmt.Errorf("approval kind %q does not support allowAll", kind)
		}
		parsed.Decision = ApprovalAllowAll
	default:
		return parsed, fmt.Errorf("invalid approval decision %q", resp.Decision)
	}

	switch kind {
	case ApprovalKindSingle, ApprovalKindOnce, ApprovalKindBatch, ApprovalKindGrant, ApprovalKindLocalTool,
		ApprovalKindDelete:
	default:
		return ParsedApprovalResponse{Decision: ApprovalDeny}, fmt.Errorf("invalid approval kind %q", kind)
	}

	mayEdit := parsed.Decision == ApprovalAllowAll ||
		(kind == ApprovalKindGrant && parsed.Decision == ApprovalAllow)
	if len(resp.EditedItems) > 0 && !mayEdit {
		return ParsedApprovalResponse{Decision: ApprovalDeny},
			fmt.Errorf("approval kind %q decision %q does not accept edited_items", kind, resp.Decision)
	}
	if mayEdit {
		for i, item := range resp.EditedItems {
			if strings.TrimSpace(item.Type) == "" {
				return ParsedApprovalResponse{Decision: ApprovalDeny},
					fmt.Errorf("approval edited_items[%d].type is required", i)
			}
			if strings.TrimSpace(item.Command) == "" {
				return ParsedApprovalResponse{Decision: ApprovalDeny},
					fmt.Errorf("approval edited_items[%d].command is required", i)
			}
		}
		if len(resp.EditedItems) > 0 && len(expectedItems) > 0 {
			expected := expectedItems[0]
			if len(resp.EditedItems) != len(expected) {
				return ParsedApprovalResponse{Decision: ApprovalDeny},
					fmt.Errorf("approval edited_items count %d does not match requested item count %d", len(resp.EditedItems), len(expected))
			}
			normalized := make([]ApprovalItem, len(resp.EditedItems))
			changed := false
			for i, item := range resp.EditedItems {
				want := expected[i]
				if item.Type != want.Type || item.AssetID != want.AssetID || item.GroupID != want.GroupID {
					return ParsedApprovalResponse{Decision: ApprovalDeny},
						fmt.Errorf("approval edited_items[%d] changes the requested scope", i)
				}
				normalized[i] = want
				normalized[i].Command = item.Command
				proposed := want.Command
				if want.Action != "" {
					// A classified extension item's Remember value is its grant tail,
					// not its command text (see ApprovalItem.RememberPattern).
					// Echoing the backend's own pre-fill is no edit and is trusted as
					// is — it may be the bare action, which a typed edit may not be.
					if err := validateExtGrantEdit(want.Action, item.Command); err != nil && item.Command != want.RememberPattern {
						return ParsedApprovalResponse{Decision: ApprovalDeny},
							fmt.Errorf("approval edited_items[%d]: %w", i, err)
					}
					proposed = want.RememberPattern
				}
				if kind == ApprovalKindGrant {
					// A grant request item for an extension asset carries the extension
					// type (SubmitGrantMulti / opsctl approval channel): its edit must stay in rule
					// syntax, or it would persist a grant nothing ever matches.
					if _, isExt, err := extensionGrantFor(want.Type, item.Command); isExt && err != nil {
						return ParsedApprovalResponse{Decision: ApprovalDeny},
							fmt.Errorf("approval edited_items[%d]: %w", i, err)
					}
				}
				changed = changed || item.Command != proposed
			}
			// EditedItems is also the origin signal for grant normalization. Old or
			// forged frontends may echo every unchanged item; treat that as no edit so
			// system-generated subjects still receive the stricter system projection.
			if changed {
				parsed.EditedItems = normalized
			}
			return parsed, nil
		}
	}
	parsed.EditedItems = resp.EditedItems
	return parsed, nil
}

// ApprovalTypeDelete 删除审批项的类型标签，前端 TypeBadge 按它取图标。
const ApprovalTypeDelete = "delete"

// ApprovalKindFor 返回一次审批允许的交互能力。审批语义由 permission 统一拥有，
// 桌面、CLI 与 AI 审批都必须调用这里，避免各条审批路径各自维护映射而漂移。
//
// 类型决定上限，命令决定能否达到：支持 pattern grant 的类型，只有这条命令归一化得出
// 至少一条 pattern 时才是 single（可"始终允许"）。归一化不出 pattern 的命令——拆不出
// 子命令的 shell 命令、拆不全的 PowerShell 命令、OSS 不落常驻授权的主体（决策 D20）——没有可落库的
// 规则，只能一次性审批。assetID 决定 shell 命令按哪种远端 shell 拆（NormalizeGrantPatternsFor）。
func ApprovalKindFor(ctx context.Context, assetID int64, approvalType, command string) string {
	switch approvalType {
	case ApprovalTypeDelete:
		return ApprovalKindDelete
	default:
		if SupportsGrantApproval(approvalType) && len(NormalizeGrantPatternsFor(ctx, assetID, approvalType, command, GrantOriginSystem)) > 0 {
			return ApprovalKindSingle
		}
		return ApprovalKindOnce
	}
}
