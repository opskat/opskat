package permission

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/ai/audit"
	"github.com/opskat/opskat/internal/ai/policy"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	"github.com/opskat/opskat/internal/model/entity/grant_entity"
	"github.com/opskat/opskat/internal/model/entity/group_entity"
	policyent "github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/repository/grant_repo"
	"github.com/opskat/opskat/internal/service/asset_svc"
)

// CommandConfirmFunc 命令确认回调，发送审批请求并阻塞等待前端响应
// ctx 携带会话 ID 等上下文（通过 aictx.GetConversationID 获取）
// kind: ApprovalKind* 常量
// items: 审批项列表
// 返回 ApprovalResponse
type CommandConfirmFunc func(ctx context.Context, kind string, items []ApprovalItem) ApprovalResponse

// grantApprovalItemType 是 request_permission 给内置类型资产的审批项 Type：弹窗按它展示
// 「授权」，落库时由 SaveGrantPatternsForApproval 换回资产的真实审批面。扩展资产的条目
// 带扩展类型（见 SubmitGrantMulti）。
const grantApprovalItemType = "grant"

// GrantRequestFunc Grant 审批回调，创建 grant 并等待用户审批
// ctx 携带会话 ID 等上下文（通过 aictx.GetConversationID 获取）
// items 为多资产的审批条目列表，用户可能在审批弹窗中编辑
// 返回 (approved, 用户编辑后的 patterns)
type GrantRequestFunc func(ctx context.Context, items []ApprovalItem, reason string) (approved bool, finalPatterns []string)

// CommandPolicyChecker 命令权限检查器，通过 context 注入到两条执行路径
type CommandPolicyChecker struct {
	confirmFunc      CommandConfirmFunc
	grantRequestFunc GrantRequestFunc
}

// NewCommandPolicyChecker 创建权限检查器
func NewCommandPolicyChecker(confirmFunc CommandConfirmFunc) *CommandPolicyChecker {
	return &CommandPolicyChecker{
		confirmFunc: confirmFunc,
	}
}

// ConfirmFunc 返回确认回调，供 batch_exec 聚合多条审批项一次性调用。
func (c *CommandPolicyChecker) ConfirmFunc() CommandConfirmFunc {
	return c.confirmFunc
}

// SetGrantRequestFunc 设置 Grant 审批回调
func (c *CommandPolicyChecker) SetGrantRequestFunc(fn GrantRequestFunc) {
	c.grantRequestFunc = fn
}

// SubmitGrant 提交单资产 grant 审批请求（request_permission 工具调用）
func (c *CommandPolicyChecker) SubmitGrant(ctx context.Context, assetID int64, patterns []string, reason string) aictx.CheckResult {
	return c.SubmitGrantMulti(ctx, []GrantItem{{AssetID: assetID, Patterns: patterns}}, reason)
}

// GrantItem represents a single asset's patterns in a multi-asset grant request.
type GrantItem struct {
	AssetID  int64
	Patterns []string
}

// SubmitGrantMulti 提交多资产 grant 审批请求
//
// 扩展资产的 pattern 是 `<action>[:<resource-glob>]`（extensionGrantFor）：任何一条不合法
// 就整个请求拒绝——不弹框、不落库，也不回报"已批准"，因为那条 grant 永远匹配不上。
// 合法时审批项带扩展类型而不是 "grant"，用户在弹窗里的编辑按同一语法校验、落库。
func (c *CommandPolicyChecker) SubmitGrantMulti(ctx context.Context, items []GrantItem, reason string) aictx.CheckResult {
	if c.grantRequestFunc == nil {
		return aictx.CheckResult{Decision: aictx.Deny, Message: policy.PolicyMsg(ctx, "no grant approval mechanism", "无 Grant 审批机制")}
	}

	items, autopilot := splitAutopilotGrants(ctx, items)
	autopilotNote := ""
	if len(autopilot) > 0 {
		autopilotNote = autopilotGrantMessage(ctx, autopilot)
		if len(items) == 0 {
			return aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceAutopilotDeny, Message: autopilotNote}
		}
	}

	approvalItems := make([]ApprovalItem, 0)
	var allPatterns []string
	for _, item := range items {
		assetName := ""
		itemType := grantApprovalItemType
		if item.AssetID > 0 {
			asset, err := asset_svc.Asset().Get(ctx, item.AssetID)
			if err != nil {
				logger.Default().Warn("get asset for grant submission", zap.Int64("assetID", item.AssetID), zap.Error(err))
			}
			if asset != nil {
				assetName = asset.Name
				grant, isExt, err := extensionGrantFor(asset.Type, strings.Join(item.Patterns, "\n"))
				if err != nil {
					return aictx.CheckResult{
						Decision:       aictx.Deny,
						DecisionSource: aictx.SourceGrantDeny,
						MatchedPattern: strings.Join(item.Patterns, "; "),
						Message: policy.PolicyFmt(ctx,
							"GRANT REQUEST REFUSED for asset %s (nothing was granted): %v. Grant patterns for this extension asset are <action> or <action>:<resource-glob>, using the policy actions listed in its help.",
							"Grant 请求被拒绝（未授予任何权限），资产 %s：%v。该扩展资产的 grant pattern 是 <action> 或 <action>:<resource-glob>，动作见其帮助文档列出的策略动作。",
							asset.Name, err),
					}
				}
				if isExt {
					itemType = grant.Type
				}
			}
		}
		for _, p := range item.Patterns {
			approvalItems = append(approvalItems, ApprovalItem{
				Type:      itemType,
				AssetID:   item.AssetID,
				AssetName: assetName,
				Command:   p,
				Detail:    reason,
			})
			allPatterns = append(allPatterns, p)
		}
	}

	approved, finalPatterns := c.grantRequestFunc(ctx, approvalItems, reason)
	if !approved {
		return aictx.CheckResult{Decision: aictx.Deny, Message: joinNote(policy.PolicyMsg(ctx, "USER DENIED: The user has denied the grant approval request. Stop the current task immediately.", "用户拒绝：用户已拒绝 Grant 审批请求。请立即停止当前任务。"), autopilotNote), DecisionSource: aictx.SourceGrantDeny, MatchedPattern: strings.Join(allPatterns, "; ")}
	}

	return aictx.CheckResult{Decision: aictx.Allow, Message: joinNote(policy.PolicyFmt(ctx, "grant approved, %d patterns", "Grant 已批准，共 %d 条模式", len(finalPatterns)), autopilotNote), DecisionSource: aictx.SourceGrantAllow, MatchedPattern: strings.Join(finalPatterns, "; ")}
}

// joinNote 在消息后附上一段说明；说明为空时原样返回。
func joinNote(msg, note string) string {
	if note == "" {
		return msg
	}
	return msg + "\n" + note
}

// grantItemAppliesTo 判断一条 grant item 是否属于当前检查的工具面。
//
// 只在 cp 与非 cp 之间划线，不是按 toolName 严格相等：存量行的 tool_name 一律被旧版
// SaveGrantPattern 写死成 "exec"（含 redis/sql 等），严格相等会让它们集体失效。cp 行
// 只可能由新代码产生，因此这条线是准确的——而它正是必须划的那条：cp 的 pattern 是
// 路径、匹配走 policy.MatchPathRule，被命令面匹配到就意味着一条 `/opt/*` 授权能放行
// 任意命令，所以 cp 行永远不进命令面。
//
// 反方向留一个豁口：命令面的**整串通配 `*`** 跨面覆盖 cp。`*` 语义上就是"这个资产上
// 全权信任"，用户批了 `*` 之后 cp 还逐条弹框，拦的不是风险是他自己的耐心。非整串的
// 命令授权（`systemctl *` 一类）仍不进 cp 面——pattern 是命令形状，MatchPathRule 拿
// 路径去撞它只会误判。放行发生在 MatchPathRule 的 `rule == "*"` 分支，不会带进其他
// 命令形状的 pattern。
func grantItemAppliesTo(item *grant_entity.GrantItem, toolName string) bool {
	if toolName == GrantToolCp {
		return item.ToolName == GrantToolCp || item.Command == "*"
	}
	return item.ToolName != GrantToolCp
}

func matchGrantPatternsWith(ctx context.Context, assetID int64, groups []*group_entity.Group, subCmds []string, toolName string, matchFn policy.MatchFunc) string {
	if patterns := matchGrantPatternsEachWith(ctx, assetID, groups, subCmds, toolName, matchFn); patterns != nil {
		return patterns[0]
	}
	return ""
}

// matchGrantPatternsEachWith 要求每条子命令都匹配某个 grant item，按子命令顺序返回各自命中的
// pattern；任一条匹配不上（或没有会话 / 没有已批准的 item）返回 nil。
func matchGrantPatternsEachWith(ctx context.Context, assetID int64, groups []*group_entity.Group, subCmds []string, toolName string, matchFn policy.MatchFunc) []string {
	sessionID := aictx.GetSessionID(ctx)
	if sessionID == "" {
		return nil
	}
	repo := grant_repo.Grant()
	if repo == nil {
		return nil
	}
	items, err := repo.ListApprovedItems(ctx, sessionID)
	if err != nil || len(items) == 0 {
		return nil
	}

	// 构建资产所属的组 ID 集合，用于匹配 group 级 grant item
	groupIDs := make(map[int64]bool, len(groups))
	for _, g := range groups {
		groupIDs[g.ID] = true
	}

	// 所有子命令都必须匹配某个 grant item
	patterns := make([]string, 0, len(subCmds))
	for _, cmd := range subCmds {
		matched := false
		for _, item := range items {
			if !grantItemMatchesTarget(item, assetID, groupIDs) {
				continue
			}
			if !grantItemAppliesTo(item, toolName) {
				continue
			}
			if matchFn(item.Command, cmd) {
				matched = true
				patterns = append(patterns, item.Command)
				break
			}
		}
		if !matched {
			return nil
		}
	}
	if len(patterns) == 0 {
		return nil
	}
	return patterns
}

// grantItemMatchesTarget 检查 grant item 是否匹配目标资产
// AssetID=0 且 GroupID=0 → 匹配所有资产
// AssetID>0 → 精确匹配资产
// GroupID>0 → 匹配组内资产（检查资产所属组链）
func grantItemMatchesTarget(item *grant_entity.GrantItem, assetID int64, groupIDs map[int64]bool) bool {
	if item.AssetID != 0 {
		return item.AssetID == assetID
	}
	if item.GroupID != 0 {
		return groupIDs[item.GroupID]
	}
	// AssetID=0 且 GroupID=0，匹配所有资产
	return true
}

// GrantItemMatchesAsset 检查 grant item 是否匹配目标资产：AssetID 精确、GroupID 按
// 资产组链、两者皆 0 匹配所有资产。show 的 grant 过滤与运行时成员判定共用同一语义，
// 调用方不维护第二份实现。
func GrantItemMatchesAsset(ctx context.Context, item *grant_entity.GrantItem, asset *asset_entity.Asset) bool {
	if item.AssetID != 0 {
		return item.AssetID == asset.ID
	}
	if item.GroupID != 0 {
		for _, g := range policy.ResolveGroupChain(ctx, asset.GroupID) {
			if g.ID == item.GroupID {
				return true
			}
		}
		return false
	}
	return true
}

// Check 检查命令是否允许执行
func (c *CommandPolicyChecker) Check(ctx context.Context, assetID int64, command string) aictx.CheckResult {
	result := CheckPermission(ctx, asset_entity.AssetTypeSSH, assetID, command)
	if result.Decision != aictx.NeedConfirm {
		return result
	}
	return c.handleConfirm(ctx, assetID, asset_entity.AssetTypeSSH, command, result)
}

// CheckForAsset 按资产类型分发权限检查。
// detail 可选，透传给审批项供前端展示（cp 用它展示"本地 → 远端"的完整传输方向）。
func (c *CommandPolicyChecker) CheckForAsset(ctx context.Context, assetID int64, assetType, command string, detail ...string) aictx.CheckResult {
	return c.CheckRequest(ctx, PermissionRequest{AssetType: assetType, AssetID: assetID, Command: command}, detail...)
}

// CheckRequest 同 CheckForAsset，入参是完整的 PermissionRequest：调用方还有规则匹配之外的
// 输入（如交给模型审核的原始命令 RawCommand）时用它。
func (c *CommandPolicyChecker) CheckRequest(ctx context.Context, req PermissionRequest, detail ...string) aictx.CheckResult {
	result := CheckPermissions(ctx, []PermissionRequest{req})[0]
	if result.Decision != aictx.NeedConfirm {
		return result
	}
	return c.handleConfirm(ctx, req.AssetID, req.AssetType, req.Command, result, detail...)
}

// HandleConfirm 处理需要用户确认的情况。
// detail 是可选的展示补充（沿用本包 RegisterExecutor 的可选参数写法），
// 只影响审批项在前端的呈现，不参与任何匹配；审批项由 ApprovalItemFor 的同一构造给出。
func (c *CommandPolicyChecker) HandleConfirm(ctx context.Context, assetID int64, assetType, command string, detail ...string) aictx.CheckResult {
	return c.handleConfirm(ctx, assetID, assetType, command, aictx.CheckResult{}, detail...)
}

// handleConfirm 同 HandleConfirm，checkResult 携带检查阶段产出的模型审核结果（辅助审批下审核未通过
// 或失败时才有）以及 shell 复合命令中未命中放行规则的子命令列表：两者都会放进审批项给人看，
// 每一种结局（确认、拒绝、无从确认）的结果里也保留它们，审计据此记下"模型没通过、人批准了"。
func (c *CommandPolicyChecker) handleConfirm(ctx context.Context, assetID int64, assetType, command string, checkResult aictx.CheckResult, detail ...string) (result aictx.CheckResult) {
	defer func() {
		result.Review = checkResult.Review
		result.UnmatchedSubCmds = checkResult.UnmatchedSubCmds
	}()
	if c.confirmFunc == nil {
		return aictx.CheckResult{Decision: aictx.Deny, Message: policy.PolicyMsg(ctx, "command not authorized and no confirmation mechanism", "命令未授权且无确认机制"), DecisionSource: aictx.SourcePolicyDeny}
	}

	asset, err := asset_svc.Asset().Get(ctx, assetID)
	if err != nil {
		logger.Default().Warn("get asset for confirm", zap.Int64("assetID", assetID), zap.Error(err))
	}
	assetName := ""
	if asset != nil {
		assetName = asset.Name
	}

	item, cls := buildApprovalItem(ctx, assetID, assetName, assetType, command, detail...)
	item.Review = checkResult.Review
	item.UnmatchedSubCmds = checkResult.UnmatchedSubCmds
	approvalType := item.Type
	kind := ApprovalKindFor(ctx, assetID, approvalType, command)
	resp := c.confirmFunc(ctx, kind, []ApprovalItem{item})
	parsed, parseErr := ParseApprovalResponse(kind, resp, []ApprovalItem{item})
	if parseErr != nil || parsed.Decision == ApprovalDeny {
		return aictx.CheckResult{Decision: aictx.Deny, Message: policy.PolicyFmt(ctx, "USER DENIED: The user has denied execution of command: %s. Stop the current task immediately.", "用户拒绝：用户已拒绝执行命令: %s。请立即停止当前任务。", command), DecisionSource: aictx.SourceUserDeny}
	}
	switch parsed.Decision {
	case ApprovalAllow:
		return aictx.CheckResult{Decision: aictx.Allow, DecisionSource: aictx.SourceUserAllow}
	case ApprovalAllowAll:
		sessionID := aictx.GetSessionID(ctx)
		if sessionID == "" {
			return aictx.CheckResult{
				Decision: aictx.Deny, DecisionSource: aictx.SourceUserDeny,
				Message: policy.PolicyMsg(ctx, "allowAll requires a grant session; execution denied", "全部允许需要授权会话，拒绝执行"),
			}
		}
		// 三条 grant 落库路径（HandleConfirm / opsctl 单审批 / AI grant 流）共用 NormalizeGrantPatterns：
		// SSH/K8s shell 类按 AST 子命令拆，其他类型直通。这里既保持本路径行为一致，
		// 又保证编辑模式（多行/通配）后的每一行都按子命令分别落库。
		//
		// 来源在这条缝上是分得清的，必须原样透传（见 GrantOrigin）：EditedItems 是用户在
		// 弹窗里手写的 pattern，command 是系统交上来的主体（exec 的规范 DSL、cp 的
		// ApprovalSubject）。两者都是策略串形状，混成一种就等于把适配器给出的主体
		// 当用户 pattern 放行——设计 §4.3 记下的正是这个洞。
		//
		// 分支条件是"用户有没有编辑"，**不是**"归一化后是不是空"：空列表是正常答案
		// （OSS 的 D20、拆不出子命令的 shell 命令），按"是不是空"分支会让"编辑了但用不了"
		// 掉进兜底，把用户的编辑**静默换成系统主体**——用户改这一栏通常是想收窄，
		// 却反手拿到一条他没要的更宽授权。用不了就什么都不授权。
		var patterns []string
		if cls.isExtension {
			// Extension "always allow" never falls back to NormalizeGrantPatterns'
			// whole-command-string default: the grant is the check_policy
			// classification (extGrantKey), not the command text, so a later call
			// spelling the same request differently still matches (spec 参数级策略 ›
			// 审批展示) and matching stays keyed on (action, resource) — see
			// extGrantMatch / MatchExtensionGrant.
			patterns = extensionGrantPatterns(ctx, cls, item, parsed.EditedItems)
		} else if len(parsed.EditedItems) > 0 {
			for _, item := range parsed.EditedItems {
				patterns = append(patterns, NormalizeGrantPatternsFor(ctx, assetID, assetType, item.Command, GrantOriginUser)...)
			}
		} else {
			patterns = NormalizeGrantPatternsFor(ctx, assetID, assetType, command, GrantOriginSystem)
		}
		// 归一化交出空列表是一个**答案**，不是失败：OSS 会把"批准了但不该变成常驻授权"
		// 的串（决策 D20 的目录标记）全部丢掉。此处不能退回 []string{command} —— 那条串
		// 匹配不上任何策略串，落库只是在授权列表里显示一条用户其实没拿到的授权，
		// 外加一条同样不真实的 grant_submit 审计行。系统主体归一化为空时 ApprovalKindFor
		// 已经给出一次性审批、到不了 allowAll，走到这里的是用户编辑成用不了的 pattern。
		if len(patterns) > 0 {
			for _, cmd := range patterns {
				SaveGrantPattern(ctx, sessionID, assetID, assetName, approvalType, cmd)
			}
			audit.WriteGrantSubmitAudit(ctx, assetID, assetName, patterns)
		} else {
			// "什么都不落"不能等于"什么都不说"：命令本身仍然照常放行执行（下面的
			// return），用户点的却是"始终允许"——不留痕迹的话，用户会以为自己拿到了一条
			// 常驻授权，下次同样的命令还会再弹一次框，audit_logs 里也查不出原因。
			// 结构化日志只记 assetID/assetType correlation 供现场定位；独立 ToolName 的
			// 审计行把"为什么"（含 command）留在 audit_logs 里——不能复用
			// grant_submit：AuditLogPage 把那个 ToolName 的
			// Command 当已生效的 pattern 聚合展示给用户看，混进去就是本条要防的同一种
			// "显示一条没拿到的授权"，只是换了个地方发生。
			logger.Ctx(ctx).Warn("always-allow approved but normalized to zero grant patterns; nothing persisted",
				zap.Int64("assetID", assetID), zap.String("assetType", assetType))
			audit.WriteGrantDiscardedAudit(ctx, assetID, assetName, command)
		}
		return aictx.CheckResult{Decision: aictx.Allow, DecisionSource: aictx.SourceUserAllow}
	default:
		return aictx.CheckResult{Decision: aictx.Deny, Message: policy.PolicyMsg(ctx, "invalid approval response, execution denied", "审批响应无效，拒绝执行"), DecisionSource: aictx.SourceUserDeny}
	}
}

// extensionGrantPatterns builds the "always allow" grant patterns for a
// classify-registered extension type — never the raw command text — so matching a
// later call stays keyed on (action, resource) (see extGrantMatch /
// MatchExtensionGrant).
//
// A classified call persists classifiedItemGrants.
//
// An unclassified call's editor shows command text, so its edits are classified
// here: an item whose command no longer classifies (parse error, or an action the
// type never declared) contributes nothing — same "empty is an answer, not a
// failure" rule the generic NormalizeGrantPatterns path already follows — rather than
// a phantom, ungrantable pattern.
func extensionGrantPatterns(ctx context.Context, cls itemClassification, item ApprovalItem, edited []ApprovalItem) []string {
	if cls.classified {
		return classifiedItemGrants(cls.classification.PolicyType, item, edited)
	}
	var patterns []string
	for _, e := range edited {
		c, ok := cls.classify(ctx, e.Command)
		if !ok {
			continue
		}
		patterns = append(patterns, classificationGrantKeys(c)...)
	}
	return patterns
}

// classifiedItemGrants is the grant an "always allow" of a classified extension item
// persists, under policyType's namespace (extGrantRule). Unedited, the Remember
// pre-fill the item showed (ApprovalItem.RememberPattern): for one resource its exact
// grant key (extGrantKey) — the key the next identical call is matched as — and for
// several the one rule covering them all. A classified item's Remember editor edits
// that tail itself; ParseApprovalResponse has already held every edit to
// "<action>:<resource-glob>" with the classified action, so an edit is persisted
// verbatim — its glob characters are the user's intent.
func classifiedItemGrants(policyType string, item ApprovalItem, edited []ApprovalItem) []string {
	if len(edited) == 0 {
		return []string{extGrantRule(policyType, item.RememberPattern)}
	}
	patterns := make([]string, 0, len(edited))
	for _, e := range edited {
		patterns = append(patterns, extGrantRule(policyType, e.Command))
	}
	return patterns
}

// SaveExtensionItemGrant persists the "always allow" of a classified extension
// approval item (item.Action set) answered outside HandleConfirm — the desktop's
// answer to an opsctl single approval, whose item carries the classification opsctl
// made with ApprovalItemFor. It persists exactly what HandleConfirm persists for the
// same item and answer (classifiedItemGrants), so the next identical call is let
// through by MatchExtensionGrant whichever process runs it. edited is the
// ParseApprovalResponse output for item: empty when the user left the Remember value
// as shown.
func SaveExtensionItemGrant(ctx context.Context, sessionID string, item ApprovalItem, edited []ApprovalItem) error {
	landing, ok := ruleLandingFor(item.Type)
	if !ok || !landing.grantsAreRules || item.Action == "" {
		return fmt.Errorf("approval item of type %q is not a classified extension call", item.Type)
	}
	for _, p := range classifiedItemGrants(landing.refPolicyType, item, edited) {
		SaveGrantPattern(ctx, sessionID, item.AssetID, item.AssetName, item.Type, p)
	}
	return nil
}

// itemClassification is what buildApprovalItem learned about a call besides the
// item: whether its type is a classify-registered extension type and, if the call
// classified, the classification — HandleConfirm's "always allow" persists from it.
type itemClassification struct {
	classify       ClassifyFunc
	isExtension    bool
	classification ExtensionClassification
	classified     bool
}

// ApprovalItemFor builds the approval item for one call on an asset: the one builder
// every single approval shares — the AI's HandleConfirm, and opsctl's terminal
// prompt, desktop request and NEEDS AUTHORIZATION — so a human is asked about the
// same item wherever they are asked.
//
// assetType is the asset's type (an approval face such as "exec" or "cp" names the
// same entry); the item's Type is its approval face label (ApprovalTypeFor). For a
// built-in type the item is the plain {Type, AssetID, AssetName, Command, Detail}.
// For an extension type registered with a ClassifyFunc whose call classifies, it also
// carries the check_policy classification: Action, the Resources the call touches as
// the extension returned them (Resource when there is exactly one), the
// RememberPattern "always allow" persists, and Detail — the tool call (tool + args
// JSON), which the approval surfaces render as such and which therefore takes the
// place of the caller's detail. detail is the caller's optional display supplement
// (cp's "local → remote"); it never takes part in any matching.
func ApprovalItemFor(ctx context.Context, assetID int64, assetName, assetType, command string, detail ...string) ApprovalItem {
	item, _ := buildApprovalItem(ctx, assetID, assetName, assetType, command, detail...)
	return item
}

func buildApprovalItem(ctx context.Context, assetID int64, assetName, assetType, command string, detail ...string) (ApprovalItem, itemClassification) {
	// 与 ApprovalTypeFor 同一张表、同一条不变式：未注册类型回落到原样的 assetType，
	// 不是静默变成 "exec"（type_registry.go 的 ApprovalTypeFor doc comment 有论证）。
	item := ApprovalItem{
		Type:      ApprovalTypeFor(assetType),
		AssetID:   assetID,
		AssetName: assetName,
		Command:   command,
	}
	if len(detail) > 0 {
		item.Detail = detail[0]
	}

	// classify is non-nil only for extension types (RegisterPolicyCheck); every
	// built-in type falls through with classified=false and an approval item that
	// looks exactly as it did before this classification existed.
	var cls itemClassification
	cls.classify, cls.isExtension = classifyFor(assetType)
	if cls.isExtension {
		cls.classification, cls.classified = cls.classify(ctx, command)
	}
	if !cls.classified {
		return item, cls
	}
	c := cls.classification
	item.Action = c.Action
	for _, resource := range c.Resources {
		item.Resources = append(item.Resources, policy.DisplayExtensionResource(resource))
	}
	if resources := policy.ExtensionResources(c.Resources); len(resources) == 1 {
		item.Resource = policy.DisplayExtensionResource(resources[0])
		item.RememberPattern = extGrantTail(c.Action, resources[0])
	} else {
		item.RememberPattern = multiResourceRememberPattern(c.Action, resources)
	}
	item.Detail = formatExtensionRequestDetail(c)
	return item, cls
}

// ApprovalRuleSubjects returns the subjects of an approval of item as permanent-rule
// patterns — the shape `opsctl policy allow` takes on the asset: what a terminal
// prompt lists, what its "always allow" writes, and what NEEDS AUTHORIZATION tells a
// human to allow. face is the approval face the call was checked under (cp keeps its
// read/write direction; otherwise the item's own type).
//
// A classified extension call has one subject, its rule
// "<action>[:<resource-glob>]": the Remember pre-fill, except that a call touching
// no resource — whose exact tail "<action>:" no permanent rule can hold (the
// extension rule sink refuses an empty glob) — is covered by its bare action. An
// extension call that did not classify has none: no rule can match it. Every other
// call has its normalized command (NormalizeGrantPatternsFor on the item's asset, system origin).
func ApprovalRuleSubjects(ctx context.Context, face string, item ApprovalItem) []string {
	if item.Action != "" {
		if len(item.Resources) == 0 {
			return []string{item.Action}
		}
		return []string{item.RememberPattern}
	}
	if _, isExtension := classifyFor(face); isExtension {
		return nil
	}
	return NormalizeGrantPatternsFor(ctx, item.AssetID, face, item.Command, GrantOriginSystem)
}

// ApprovalKindForItem is ApprovalKindFor for an approval whose "always allow"
// persists ApprovalRuleSubjects(face, item) — opsctl's terminal prompt and the
// desktop dialog answering opsctl. An item with no subject (an extension call that
// did not classify) has nothing an "always allow" could persist, so it is approved
// once: persisting its command text instead would land as a rule spelled like the
// command, matching something other than what the user was shown.
func ApprovalKindForItem(ctx context.Context, face string, item ApprovalItem) string {
	kind := ApprovalKindFor(ctx, item.AssetID, face, item.Command)
	if kind == ApprovalKindSingle && len(ApprovalRuleSubjects(ctx, face, item)) == 0 {
		return ApprovalKindOnce
	}
	return kind
}

// classificationGrantKeys is the grant an unedited "always allow" persists: for a
// single resource its exact key, for several the one rule the approval item offered
// as its Remember pre-fill (multiResourceRememberPattern).
func classificationGrantKeys(c ExtensionClassification) []string {
	resources := policy.ExtensionResources(c.Resources)
	if len(resources) > 1 {
		return []string{extGrantRule(c.PolicyType, multiResourceRememberPattern(c.Action, resources))}
	}
	return []string{extGrantKey(c.PolicyType, c.Action, resources[0])}
}

// multiResourceRememberPattern is the Remember pre-fill of a call touching several
// resources: the narrowest "<action>:<common-prefix>*" covering every one, so one
// grant spans the family the user approved. resources are host-form globs, so the
// prefix is taken on that form — it ends before the first wildcard (an escaped
// character is a literal and is kept with its backslash) and the rule is verified
// with the host's own matcher; a prefix that is empty or whose '*' would not cross a
// '/' the resources contain falls back to the bare action, which covers any resource
// of that action. Identical resources keep their exact tail.
func multiResourceRememberPattern(action string, resources []string) string {
	prefix := literalGlobPrefix(resources[0])
	for _, r := range resources[1:] {
		prefix = commonGlobPrefix(prefix, literalGlobPrefix(r))
	}
	if prefix == "" {
		return action
	}
	rule := extGrantTail(action, prefix+"*")
	for _, r := range resources {
		if r == prefix {
			continue
		}
		if !policy.MatchExtensionRule(rule, action, r) {
			return action
		}
	}
	if slices.ContainsFunc(resources, func(r string) bool { return r != prefix }) {
		return rule
	}
	return extGrantTail(action, prefix)
}

// literalGlobPrefix is the leading run of a glob that matches only itself: up to the
// first unescaped '*', '?' or '['. A backslash pair stays whole.
func literalGlobPrefix(glob string) string {
	for i := 0; i < len(glob); i++ {
		switch glob[i] {
		case '*', '?', '[':
			return glob[:i]
		case '\\':
			i++
		}
	}
	return glob
}

// commonGlobPrefix is the longest shared prefix of a and b made of whole glob
// characters: a backslash pair is one unit and is never split.
func commonGlobPrefix(a, b string) string {
	n := 0
	for n < len(a) && n < len(b) {
		step := 1
		if a[n] == '\\' {
			step = 2
		}
		if n+step > len(a) || n+step > len(b) || a[n:n+step] != b[n:n+step] {
			break
		}
		n += step
	}
	return a[:n]
}

// formatExtensionRequestDetail renders an extension classification's underlying guest
// call as the collapsible "request" the approval dialog shows next to Action/Resource
// (spec 参数级策略 › 审批展示: "格式化后的请求（工具名 + 参数，长 JSON 可折叠）"). It reuses
// ApprovalItem.Detail — the same field cp/delete already render inside a <details> —
// rather than adding a second display channel.
func formatExtensionRequestDetail(c ExtensionClassification) string {
	payload := struct {
		Tool string          `json:"tool"`
		Args json.RawMessage `json:"args,omitempty"`
	}{Tool: c.Tool, Args: c.Args}
	b, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return ""
	}
	return string(b)
}

// --- 策略收集 ---

// resolveAssetForPolicy resolves the asset used as the root for policy checks.
func resolveAssetForPolicy(ctx context.Context, assetID int64) *asset_entity.Asset {
	asset, err := asset_svc.Asset().Get(ctx, assetID)
	if err != nil {
		logger.Default().Warn("get asset for policy check", zap.Int64("assetID", assetID), zap.Error(err))
		return nil
	}
	return asset
}

// collectPoliciesFromChain 从策略链中收集指定类型的策略
func collectPoliciesFromChain[T any](holders []policyent.Holder, getter func(policyent.Holder) (*T, error)) []*T {
	var policies []*T
	for _, h := range holders {
		if p, err := getter(h); err == nil && p != nil {
			policies = append(policies, p)
		}
	}
	return policies
}

func policyHoldersForAsset(ctx context.Context, asset *asset_entity.Asset) []policyent.Holder {
	if asset == nil {
		return nil
	}
	holders := []policyent.Holder{asset}
	if asset.GroupID > 0 {
		for _, g := range policy.ResolveGroupChain(ctx, asset.GroupID) {
			holders = append(holders, g)
		}
	}
	return holders
}

func collectPolicies(ctx context.Context, asset *asset_entity.Asset, groups []*group_entity.Group) []*asset_entity.CommandPolicy {
	var holders []policyent.Holder
	if asset != nil {
		holders = append(holders, asset)
	}
	for _, g := range groups {
		holders = append(holders, g)
	}
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.CommandPolicy, error) {
		return h.GetCommandPolicy()
	})
	// 解析每个策略引用的权限组，将组的规则合并进来
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllow, grpDeny := policy.ResolveCommandGroups(ctx, p.Groups)
			p.AllowList = append(p.AllowList, grpAllow...)
			p.DenyList = append(p.DenyList, grpDeny...)
		}
	}
	return policies
}

// collectQueryPolicies 收集资产 + 组链的 SQL 权限策略并合并
func collectQueryPolicies(ctx context.Context, asset *asset_entity.Asset) *asset_entity.QueryPolicy {
	holders := policyHoldersForAsset(ctx, asset)
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.QueryPolicy, error) {
		return h.GetQueryPolicy()
	})
	if len(policies) == 0 {
		return nil
	}
	// 解析引用的权限组
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllowTypes, grpDenyTypes, grpDenyFlags := policy.ResolveQueryGroups(ctx, p.Groups)
			p.AllowTypes = append(p.AllowTypes, grpAllowTypes...)
			p.DenyTypes = append(p.DenyTypes, grpDenyTypes...)
			p.DenyFlags = append(p.DenyFlags, grpDenyFlags...)
		}
	}
	// 合并：allow_types 取第一个非空（资产优先），deny_types/deny_flags 全部合并
	merged := &asset_entity.QueryPolicy{}
	for _, p := range policies {
		if len(merged.AllowTypes) == 0 && len(p.AllowTypes) > 0 {
			merged.AllowTypes = p.AllowTypes
		}
		merged.DenyTypes = policy.AppendUnique(merged.DenyTypes, p.DenyTypes...)
		merged.DenyFlags = policy.AppendUnique(merged.DenyFlags, p.DenyFlags...)
	}
	return merged
}

// collectRedisPolicies 收集资产 + 组链的 Redis 权限策略并合并
func collectRedisPolicies(ctx context.Context, asset *asset_entity.Asset) *asset_entity.RedisPolicy {
	holders := policyHoldersForAsset(ctx, asset)
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.RedisPolicy, error) {
		return h.GetRedisPolicy()
	})
	if len(policies) == 0 {
		return nil
	}
	// 解析引用的权限组
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllow, grpDeny := policy.ResolveRedisGroups(ctx, p.Groups)
			p.AllowList = append(p.AllowList, grpAllow...)
			p.DenyList = append(p.DenyList, grpDeny...)
		}
	}
	// 合并：allow_list 取第一个非空（资产优先），deny_list 全部合并
	merged := &asset_entity.RedisPolicy{}
	for _, p := range policies {
		if len(merged.AllowList) == 0 && len(p.AllowList) > 0 {
			merged.AllowList = p.AllowList
		}
		merged.DenyList = policy.AppendUnique(merged.DenyList, p.DenyList...)
	}
	return merged
}

// collectEtcdPolicies 收集资产 + 组链的 etcd 权限策略并合并
// EtcdPolicy 与 RedisPolicy 同构（类型别名），但策略组类型为 etcd，须用 ResolveEtcdGroups 解析。
func collectEtcdPolicies(ctx context.Context, asset *asset_entity.Asset) *asset_entity.EtcdPolicy {
	holders := policyHoldersForAsset(ctx, asset)
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.EtcdPolicy, error) {
		return h.GetEtcdPolicy()
	})
	if len(policies) == 0 {
		return nil
	}
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllow, grpDeny := policy.ResolveEtcdGroups(ctx, p.Groups)
			p.AllowList = append(p.AllowList, grpAllow...)
			p.DenyList = append(p.DenyList, grpDeny...)
		}
	}
	merged := &asset_entity.EtcdPolicy{}
	for _, p := range policies {
		if len(merged.AllowList) == 0 && len(p.AllowList) > 0 {
			merged.AllowList = p.AllowList
		}
		merged.DenyList = policy.AppendUnique(merged.DenyList, p.DenyList...)
	}
	return merged
}

// collectMongoDBPolicies 收集资产 + 组链的 MongoDB 权限策略并合并
func collectMongoDBPolicies(ctx context.Context, asset *asset_entity.Asset) *asset_entity.MongoPolicy {
	holders := policyHoldersForAsset(ctx, asset)
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.MongoPolicy, error) {
		return h.GetMongoPolicy()
	})
	if len(policies) == 0 {
		return nil
	}
	// 解析引用的权限组
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllowTypes, grpDenyTypes := policy.ResolveMongoGroups(ctx, p.Groups)
			p.AllowTypes = append(p.AllowTypes, grpAllowTypes...)
			p.DenyTypes = append(p.DenyTypes, grpDenyTypes...)
		}
	}
	// 合并：allow_types 取第一个非空（资产优先），deny_types 全部合并
	merged := &asset_entity.MongoPolicy{}
	for _, p := range policies {
		if len(merged.AllowTypes) == 0 && len(p.AllowTypes) > 0 {
			merged.AllowTypes = p.AllowTypes
		}
		merged.DenyTypes = policy.AppendUnique(merged.DenyTypes, p.DenyTypes...)
	}
	return merged
}

// collectKafkaPolicies 收集资产 + 组链的 Kafka 权限策略并合并
func collectKafkaPolicies(ctx context.Context, asset *asset_entity.Asset) *asset_entity.KafkaPolicy {
	holders := policyHoldersForAsset(ctx, asset)
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.KafkaPolicy, error) {
		return h.GetKafkaPolicy()
	})
	if len(policies) == 0 {
		return nil
	}
	// 解析引用的权限组
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllow, grpDeny := policy.ResolveKafkaGroups(ctx, p.Groups)
			p.AllowList = append(p.AllowList, grpAllow...)
			p.DenyList = append(p.DenyList, grpDeny...)
		}
	}
	// 合并：allow_list 取第一个非空（资产优先），deny_list 全部合并
	merged := &asset_entity.KafkaPolicy{}
	for _, p := range policies {
		if len(merged.AllowList) == 0 && len(p.AllowList) > 0 {
			merged.AllowList = p.AllowList
		}
		merged.DenyList = policy.AppendUnique(merged.DenyList, p.DenyList...)
	}
	return merged
}

// collectOSSPolicies 收集资产 + 组链的 OSS 权限策略并合并
func collectOSSPolicies(ctx context.Context, asset *asset_entity.Asset) *asset_entity.OSSPolicy {
	holders := policyHoldersForAsset(ctx, asset)
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.OSSPolicy, error) {
		return h.GetOSSPolicy()
	})
	if len(policies) == 0 {
		return nil
	}
	// 解析引用的权限组
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllow, grpDeny := policy.ResolveOSSGroups(ctx, p.Groups)
			p.AllowList = append(p.AllowList, grpAllow...)
			p.DenyList = append(p.DenyList, grpDeny...)
		}
	}
	// 合并：allow_list 取第一个非空（资产优先），deny_list 全部合并
	merged := &asset_entity.OSSPolicy{}
	for _, p := range policies {
		if len(merged.AllowList) == 0 && len(p.AllowList) > 0 {
			merged.AllowList = p.AllowList
		}
		merged.DenyList = policy.AppendUnique(merged.DenyList, p.DenyList...)
	}
	return merged
}

// collectK8sPolicies 收集资产 + 组链的 K8s 权限策略并合并
func collectK8sPolicies(ctx context.Context, asset *asset_entity.Asset) *asset_entity.K8sPolicy {
	holders := policyHoldersForAsset(ctx, asset)
	policies := collectPoliciesFromChain(holders, func(h policyent.Holder) (*asset_entity.K8sPolicy, error) {
		return h.GetK8sPolicy()
	})
	if len(policies) == 0 {
		return nil
	}
	for _, p := range policies {
		if len(p.Groups) > 0 {
			grpAllow, grpDeny := policy.ResolveCommandGroups(ctx, p.Groups)
			p.AllowList = append(p.AllowList, grpAllow...)
			p.DenyList = append(p.DenyList, grpDeny...)
		}
	}
	merged := &asset_entity.K8sPolicy{}
	for _, p := range policies {
		if len(merged.AllowList) == 0 && len(p.AllowList) > 0 {
			merged.AllowList = p.AllowList
		}
		merged.DenyList = policy.AppendUnique(merged.DenyList, p.DenyList...)
	}
	return merged
}

func collectDenyRules(policies []*asset_entity.CommandPolicy) []string {
	rules := make([]string, 0, len(policies))
	for _, p := range policies {
		rules = append(rules, p.DenyList...)
	}
	return rules
}

func collectAllowRules(policies []*asset_entity.CommandPolicy) []string {
	rules := make([]string, 0, len(policies))
	for _, p := range policies {
		rules = append(rules, p.AllowList...)
	}
	return rules
}

// --- context 注入 ---

type policyCheckerKeyType struct{}

// WithPolicyChecker 将 PolicyChecker 注入 context
func WithPolicyChecker(ctx context.Context, c *CommandPolicyChecker) context.Context {
	return context.WithValue(ctx, policyCheckerKeyType{}, c)
}

// getPolicyChecker 从 context 中取 PolicyChecker，可能为 nil。
//
// **故意不导出**：包外只能经 RequireChecker / RequireCheckerOrPreapproved 拿它，
// 这两个都在缺失时返回错误。`if checker := GetPolicyChecker(ctx); checker != nil { 检查 }`
// 这种"注入缺失 == 放行"的写法因此不再写得出来——这是 #249 的根因，靠评审和注释是
// 挡不住的，得让它在类型层面不可达。
func getPolicyChecker(ctx context.Context) *CommandPolicyChecker {
	c, _ := ctx.Value(policyCheckerKeyType{}).(*CommandPolicyChecker)
	return c
}

// RequireChecker 取出 PolicyChecker，缺失即报错。没有任何豁免。
//
// 给那些没有 opsctl 对应物的路径用：batch_exec（只对 AI 会话开放）、扩展策略确认
// （opsctl 的 requireApproval 不认识扩展 manifest 里的 action）、request_permission。
func RequireChecker(ctx context.Context) (*CommandPolicyChecker, error) {
	if c := getPolicyChecker(ctx); c != nil {
		return c, nil
	}
	return nil, errors.New("permission checker not available")
}

type preapprovedKeyType struct{}

// WithPreapproved 声明：本次调用的权限检查已经由调用方在工具之外完成，工具内不必再查。
//
// 唯一的合法使用者是 opsctl：它在 requireApproval 里跑完策略 / DB Grant / 桌面审批
// （cmd/opsctl/command/approval.go），拿到 ApprovalResult 之后才派发 handler，因此
// 派发时 context 里没有 PolicyChecker——那是桌面 AI 会话专属的。
//
// 存在的意义是把"没有 checker"这个状态一分为二：**声明过**的是 opsctl 已检查，
// **没声明过**的是接线漏了。后者必须失败（见 RequireChecker），否则漏接线等于放行。
func WithPreapproved(ctx context.Context) context.Context {
	return context.WithValue(ctx, preapprovedKeyType{}, true)
}

// RequireCheckerOrPreapproved 取出 PolicyChecker，fail-closed，但认 WithPreapproved 豁免。
//
// 返回 (nil, nil) **只**发生在 ctx 被 WithPreapproved 标记过时——调用方据此跳过检查。
// 既没有 checker 又没有标记，说明这条调用路径压根没接上权限系统，返回错误而不是放行：
// 从前这里写成 `if checker != nil { 检查 }`，语义是"注入缺失 == 放行"，安全不变式全靠
// internal/app/ai/chat.go 里两个字段的赋值顺序兜着，既没有类型表达也没有测试锁定。
func RequireCheckerOrPreapproved(ctx context.Context) (*CommandPolicyChecker, error) {
	if c := getPolicyChecker(ctx); c != nil {
		return c, nil
	}
	if preapproved, _ := ctx.Value(preapprovedKeyType{}).(bool); preapproved {
		return nil, nil
	}
	return nil, errors.New("permission checker not available")
}
