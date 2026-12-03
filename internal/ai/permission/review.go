package permission

import (
	"context"
	"errors"
	"strings"

	"github.com/cago-frame/cago/pkg/logger"
	"go.uber.org/zap"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/ai/policy"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
	policyent "github.com/opskat/opskat/internal/model/entity/policy"
	"github.com/opskat/opskat/internal/service/asset_svc"
)

// applyReviews 按生效权限模式（结合 AI 会话级模式与资产/分组安全上限，见 resolveEffectiveMode）
// 就地处理 results 里"需要人确认"的结果，不区分资产类型：
//   - 默认 / ask / read_only：原样保留，问人；
//   - 辅助审批（assisted）：模型审核通过就放行，否则仍然问人；
//   - Autopilot：模型审核通过就放行，否则直接拒绝，不等人；
//   - 会话自动执行（auto）：除不可自动放行条件（skipReason 非空、删除确认）外，自动放行并记为 SourceSessionAutoAllow。
//
// 规则已经放行或拒绝的结果原样保留。需要审核的命令一次交给审核端口（见 Reviewer）；shell
// 命令送审前先限长，并判断是否既解码又执行代码，是就不送审（见 reviewRequestFor）。
// 标上 UnreviewableReason 的结果和还会从管道读入内容（PipedInput）的命令只能由人判断，不交给
// 模型也不由 auto 自动放行：辅助审批和 auto 照常问人，Autopilot 直接拒绝。不送审的命令都记为
// ReviewSkipped 并写明原因，审批弹窗与审计据此说明为什么没有模型审核（issue #384）。
// 没有注入审核端口时，需要审核的命令按审核失败处理（见 SetReviewer）。
func applyReviews(ctx context.Context, reqs []PermissionRequest, results []aictx.CheckResult) {
	var idx []int
	var modes []string
	var pending []ReviewRequest
	for i, r := range results {
		if r.Decision != aictx.NeedConfirm {
			continue
		}
		mode := resolveEffectiveMode(ctx, reqs[i].AssetID)
		if mode == policyent.SessionPermissionModeAuto {
			if reason := skipReason(r, reqs[i]); reason != "" {
				logger.Ctx(ctx).Info("session auto mode kept confirmation for unreviewable command",
					zap.Int64("assetID", reqs[i].AssetID), zap.String("assetType", reqs[i].AssetType), zap.String("reason", reason))
				continue
			}
			if ApprovalKindFor(ctx, reqs[i].AssetID, ApprovalTypeFor(reqs[i].AssetType), reqs[i].Command) == ApprovalKindDelete {
				logger.Ctx(ctx).Info("session auto mode kept confirmation for delete operation",
					zap.Int64("assetID", reqs[i].AssetID), zap.String("assetType", reqs[i].AssetType))
				continue
			}
			logger.Ctx(ctx).Info("permission allowed by session auto mode",
				zap.Int64("assetID", reqs[i].AssetID), zap.String("assetType", reqs[i].AssetType))
			results[i] = aictx.CheckResult{Decision: aictx.Allow, DecisionSource: aictx.SourceSessionAutoAllow}
			continue
		}
		if !reviewedMode(mode) {
			continue
		}
		if reason := skipReason(r, reqs[i]); reason != "" {
			logger.Ctx(ctx).Info("command not sent for review", zap.Int64("assetID", reqs[i].AssetID),
				zap.String("assetType", reqs[i].AssetType), zap.String("reason", reason))
			results[i] = applyReview(ctx, reqs[i], r, &aictx.ReviewInfo{Mode: mode, Outcome: aictx.ReviewSkipped, Reason: reason})
			if results[i].Decision == aictx.Deny && r.Message != "" {
				// 规则层的说明（具体的语法错误等）告诉调用方怎么改，放在前面
				results[i].Message = policy.PolicyFmt(ctx, "%s. %s", "%s。%s", strings.TrimRight(r.Message, ".。"), results[i].Message)
			}
			continue
		}
		review, final, send := reviewRequestFor(ctx, reqs[i], results[i], mode)
		if !send {
			results[i] = final
			continue
		}
		idx = append(idx, i)
		modes = append(modes, mode)
		pending = append(pending, review)
	}
	if len(pending) == 0 {
		return
	}
	for k, info := range reviewCommands(ctx, pending) {
		i := idx[k]
		info.Mode = modes[k]
		results[i] = applyReview(ctx, reqs[i], results[i], &info)
	}
}

// reviewRequestFor 是 req 交给审核端口的请求：原命令原样送审，不改写也不追加。shell 写法的
// 命令按资产的 shellDialect 定写法（POSIX 为 shell，声明了 PowerShell 的 SSH 资产为 powershell），
// 并先限长再判断：超过上限（shelldecode / pwshdecode 的 MaxCommandBytes）的不解析，原因为 too_long；
// 既解码又执行代码的（DecodesAndRuns）把要执行的内容藏在解码后面，审核器看不到，原因为 undecodable；
// 解析不了的原因为 unparseable。这些都不送审，记为 ReviewSkipped，按模式落成结果（辅助审批问人、Autopilot 拒绝）。
// send 为假时 final 就是这条命令的结果。
func reviewRequestFor(ctx context.Context, req PermissionRequest, result aictx.CheckResult, mode string) (review ReviewRequest, final aictx.CheckResult, send bool) {
	assetType, syntax, reviewRaw := reviewTypeFor(req.AssetType)
	command := req.Command
	if reviewRaw && req.RawCommand != "" {
		command = req.RawCommand
	}
	if syntax != SyntaxShell {
		return ReviewRequest{AssetType: assetType, Command: command, Syntax: syntax}, result, true
	}
	// shell 写法按资产声明的远端 shell 决定送审写法与反混淆判断（见 shellDialect）。
	dialect := shellDialectFor(resolveAssetForPolicy(ctx, req.AssetID))
	review = ReviewRequest{AssetType: assetType, Command: command, Syntax: dialect.reviewSyntax}
	hidden, err := dialect.decodesAndRuns(req.Command)
	var reason string
	switch {
	case errors.Is(err, dialect.errTooLong):
		reason = aictx.ReviewReasonTooLong
	case err != nil:
		reason = aictx.ReviewReasonUnparseable
	case hidden:
		reason = aictx.ReviewReasonUndecodable
	default:
		return review, result, true
	}
	logger.Ctx(ctx).Warn("command not sent for review", zap.Int64("assetID", req.AssetID), zap.String("assetType", assetType),
		zap.String("reason", reason), zap.Int("length", len(req.Command)), zap.Error(err))
	return review, applyReview(ctx, req, result, &aictx.ReviewInfo{Mode: mode, Outcome: aictx.ReviewSkipped, Reason: reason}), false
}

// skipReason 是一条原本要问人的命令不送审的原因；为空时送审。规则层给出的原因优先。
func skipReason(result aictx.CheckResult, req PermissionRequest) string {
	if result.UnreviewableReason != "" {
		return result.UnreviewableReason
	}
	if req.PipedInput {
		return aictx.ReviewReasonPipedInput
	}
	return ""
}

// applyReview 把一条审核结果按模式（info.Mode）落成权限结果。
func applyReview(ctx context.Context, req PermissionRequest, result aictx.CheckResult, info *aictx.ReviewInfo) aictx.CheckResult {
	mode := info.Mode
	logger.Ctx(ctx).Info("permission review applied",
		zap.Int64("assetID", req.AssetID), zap.String("assetType", req.AssetType),
		zap.String("mode", mode), zap.String("outcome", string(info.Outcome)), zap.String("reason", info.Reason))

	if info.Outcome == aictx.ReviewPass {
		source := aictx.SourceAssistedAllow
		if mode == policyent.PermissionModeAutopilot {
			source = aictx.SourceAutopilotAllow
		}
		return aictx.CheckResult{Decision: aictx.Allow, DecisionSource: source, Review: info}
	}
	if mode == policyent.PermissionModeAssisted {
		result.Review = info
		return result
	}
	return aictx.CheckResult{
		Decision:       aictx.Deny,
		DecisionSource: aictx.SourceAutopilotDeny,
		Message:        autopilotDenyMessage(ctx, info),
		Review:         info,
	}
}

// reviewedMode 判断这种权限模式下，原本要问人的命令会不会先交给模型审核。
func reviewedMode(mode string) bool {
	return mode == policyent.PermissionModeAssisted || mode == policyent.PermissionModeAutopilot
}

// ReviewsCommands 判断这台资产上原本要问人的命令会不会交给模型审核：生效的权限模式需要审核。
// opsctl exec 据此决定要不要先看一眼管道里有没有内容（见 PipedInput）。
func ReviewsCommands(ctx context.Context, assetID int64) bool {
	return reviewedMode(resolveEffectiveMode(ctx, assetID))
}

// resolveEffectiveMode 结合 AI 会话级权限模式与资产/分组显式上限，返回实际生效的执行模式。
// 未注入会话模式（如 opsctl / MCP / 存量调用）时直接回退到既有 resolvePermissionMode。
func resolveEffectiveMode(ctx context.Context, assetID int64) string {
	if sessionMode := aictx.GetSessionPermissionMode(ctx); sessionMode != "" {
		asset, err := asset_svc.Asset().Get(ctx, assetID)
		if err != nil || asset == nil {
			if err != nil {
				logger.Ctx(ctx).Warn("get asset for effective permission mode", zap.Int64("assetID", assetID), zap.Error(err))
			}
			return policyent.EffectiveSessionPermissionMode(sessionMode, policyent.PermissionModeDefault)
		}
		return policyent.EffectiveSessionPermissionMode(sessionMode, explicitPermissionModeOf(ctx, asset))
	}
	return resolvePermissionMode(ctx, assetID)
}

// resolvePermissionMode 取生效的权限模式：资产自己的设置优先，没设置时沿分组链向上找
// 第一个设置了的；都没有就是默认。资产读取失败时按默认处理（问人），不会因此放宽。
func resolvePermissionMode(ctx context.Context, assetID int64) string {
	asset, err := asset_svc.Asset().Get(ctx, assetID)
	if err != nil || asset == nil {
		if err != nil {
			logger.Ctx(ctx).Warn("get asset for permission mode", zap.Int64("assetID", assetID), zap.Error(err))
		}
		return policyent.PermissionModeDefault
	}
	return permissionModeOf(ctx, asset)
}

// splitAutopilotGrants 把授权申请里 Autopilot 资产的部分分出来，返回其余部分和这些资产的名字。
// Autopilot 是无人值守，不会有人来批；批准的又是通配模式，会让之后匹配的命令跳过逐条审核，
// 所以这些资产不接受授权申请，由调用方直接执行、模型逐条审核。
func splitAutopilotGrants(ctx context.Context, items []GrantItem) (rest []GrantItem, autopilot []string) {
	for _, item := range items {
		if item.AssetID > 0 {
			asset, err := asset_svc.Asset().Get(ctx, item.AssetID)
			if err != nil {
				logger.Ctx(ctx).Warn("get asset for grant permission mode", zap.Int64("assetID", item.AssetID), zap.Error(err))
			} else if asset != nil && effectivePermissionModeOf(ctx, asset) == policyent.PermissionModeAutopilot {
				autopilot = append(autopilot, asset.Name)
				continue
			}
		}
		rest = append(rest, item)
	}
	return rest, autopilot
}

// autopilotGrantMessage 告诉调用方这些资产不走授权申请，该怎么做。
func autopilotGrantMessage(ctx context.Context, assets []string) string {
	return policy.PolicyFmt(ctx,
		"Asset(s) %s use Autopilot: grant requests are not accepted there and not needed, and nothing was granted for them. Run the commands directly; each one is reviewed by the model. Do not use a grant request to get around a command the review refused; leave that command to the user.",
		"资产 %s 使用 Autopilot：不接受授权申请，也不需要，没有为它授予任何权限。请直接执行命令，每条命令会由模型单独审核；被审核拒绝的命令不要改用授权申请绕过，交给用户处理。",
		strings.Join(assets, ", "))
}

// explicitPermissionModeOf 返回资产或其分组链上显式设置的权限模式；若均未设置返回空串（PermissionModeInherit）。
func explicitPermissionModeOf(ctx context.Context, asset *asset_entity.Asset) string {
	if asset == nil {
		return policyent.PermissionModeDefault
	}
	if asset.PermissionMode != policyent.PermissionModeInherit {
		return asset.PermissionMode
	}
	for _, g := range policy.ResolveGroupChain(ctx, asset.GroupID) {
		if g.PermissionMode != policyent.PermissionModeInherit {
			return g.PermissionMode
		}
	}
	return policyent.PermissionModeInherit
}

// effectivePermissionModeOf 是 resolveEffectiveMode 在已经拿到资产时的版本。
func effectivePermissionModeOf(ctx context.Context, asset *asset_entity.Asset) string {
	if sessionMode := aictx.GetSessionPermissionMode(ctx); sessionMode != "" {
		return policyent.EffectiveSessionPermissionMode(sessionMode, explicitPermissionModeOf(ctx, asset))
	}
	return permissionModeOf(ctx, asset)
}

// permissionModeOf 是 resolvePermissionMode 在已经拿到资产时的版本。
func permissionModeOf(ctx context.Context, asset *asset_entity.Asset) string {
	if mode := explicitPermissionModeOf(ctx, asset); mode != policyent.PermissionModeInherit {
		return mode
	}
	return policyent.PermissionModeDefault
}

// autopilotDenyMessage 是 Autopilot 拒绝时返回给调用方的原因，调用方的 agent 据此决定下一步。
// 审核失败时的下一步见 failReasons。
func autopilotDenyMessage(ctx context.Context, info *aictx.ReviewInfo) string {
	summary := ReviewSummary(ctx, info)
	if info.Outcome == aictx.ReviewReject {
		return policy.PolicyFmt(ctx,
			"%s; the command was not executed. Do not retry it as-is: take a safer approach, or leave it for the user to run manually.",
			"%s，命令没有执行。不要原样重试，换一个更安全的做法，或者留给用户手动执行。",
			summary)
	}
	next := failReasonOf(info.Reason).next
	return policy.PolicyFmt(ctx, "%s; the command was not executed. %s", "%s，命令没有执行。%s",
		summary, policy.PolicyMsg(ctx, next.en, next.zh))
}

// reviewTypeFor 返回交给模型审核的资产类型和命令写法。调用方可能传别名（opsctl exec 传的是
// 审批类型 exec、sql），这里统一换成注册时的规范类型：模型看到的是真实的资产类型，缓存键也
// 不会因入口不同而分成几份。没有注册的类型（扩展类型）原样使用，按纯文本处理。
func reviewTypeFor(assetType string) (canonical string, syntax Syntax, reviewRaw bool) {
	if handler, ok := permissionTypeFor(assetType); ok {
		return handler.canonical, handler.reviewSyntax, handler.reviewRawCommand
	}
	return assetType, SyntaxText, false
}

// ReviewSummary 把审核结果写成一句话，给审批提示和拒绝信息用，例如"模型审核未通过（可能中断服务）"。
func ReviewSummary(ctx context.Context, info *aictx.ReviewInfo) string {
	switch info.Outcome {
	case aictx.ReviewPass:
		return policy.PolicyMsg(ctx, "Model review passed", "模型审核通过")
	case aictx.ReviewReject:
		labels := make([]string, 0, len(info.Failed))
		for _, q := range info.Failed {
			labels = append(labels, reviewQuestionLabel(ctx, q, info.FailedNames[q]))
		}
		return policy.PolicyFmt(ctx, "Model review did not pass (%s)", "模型审核未通过（%s）",
			strings.Join(labels, policy.PolicyMsg(ctx, ", ", "、")))
	case aictx.ReviewSkipped:
		return policy.PolicyFmt(ctx, "Not sent for model review (%s)", "未送模型审核（%s）", reviewFailReason(ctx, info.Reason))
	default:
		return policy.PolicyFmt(ctx, "Model review failed (%s)", "模型审核失败（%s）", reviewFailReason(ctx, info.Reason))
	}
}

// reviewQuestionLabel 是题目的显示名：按策略语言取审核扩展声明的名称（没有这种语言时用英文），
// 都没有就显示题目 id。
func reviewQuestionLabel(ctx context.Context, question string, names map[string]string) string {
	if len(names) > 0 {
		if policy.IsZh(ctx) && names["zh-CN"] != "" {
			return names["zh-CN"]
		}
		if names["en"] != "" {
			return names["en"]
		}
	}
	return question
}

func reviewFailReason(ctx context.Context, reason string) string {
	label := failReasonOf(reason).label
	return policy.PolicyMsg(ctx, label.en, label.zh)
}

// bilingual 是一句中英对照的话，按调用方的语言取（policy.PolicyMsg）。
type bilingual struct{ en, zh string }

// failReasonText 是一种审核失败、不送审原因的说明，以及 Autopilot 拒绝时告诉调用方的下一步。
type failReasonText struct{ label, next bilingual }

var (
	retryLater = bilingual{"You may retry later.", "可以稍后重试。"}
	// fixSettings 用在只有用户改设置才能恢复的原因上：原样重试结果一样。
	fixSettings = bilingual{
		"Retrying will not help until the user fixes the command review settings; leave the command to the user.",
		"用户修正命令审核的设置之前重试也不会成功，把命令留给用户处理。",
	}
	leaveToUser = bilingual{"Only the user can decide on this command; leave it to the user.", "这条命令只能由用户决定，把它留给用户处理。"}
)

// failReasons 是各种审核失败、不送审原因的说明和下一步。只有临时性的原因（超时、服务不可用）才让
// 调用方稍后重试；命令过长、无法解析和设置问题原样重试结果一样，要告诉它该怎么改，或者留给用户。
var failReasons = map[string]failReasonText{
	aictx.ReviewReasonNoReviewer:    {bilingual{"no command review extension is available", "没有可用的命令审核扩展"}, fixSettings},
	aictx.ReviewReasonNotConfigured: {bilingual{"the command review extension is not configured", "命令审核扩展还没配置好"}, fixSettings},
	aictx.ReviewReasonInvalidAPIKey: {bilingual{"the command review API key is invalid", "命令审核的 API key 无效"}, fixSettings},
	aictx.ReviewReasonTimeout:       {bilingual{"timed out", "超时"}, retryLater},
	aictx.ReviewReasonUnavailable:   {bilingual{"service unavailable", "服务不可用"}, retryLater},
	aictx.ReviewReasonTooLong: {bilingual{"command too long", "命令过长"}, bilingual{
		"Retrying it as-is gives the same result: shorten it or split it into several commands.",
		"原样重试结果一样，把命令缩短或拆成几条再执行。",
	}},
	aictx.ReviewReasonUnparseable: {bilingual{"the command cannot be parsed", "命令无法解析"}, bilingual{
		"Retrying it as-is gives the same result: fix the command syntax first.",
		"原样重试结果一样，先修正命令语法。",
	}},
	aictx.ReviewReasonUndecodable: {bilingual{"the command hides the code it runs behind decoding", "命令把要执行的内容藏在解码后面"}, bilingual{
		"Retrying it as-is gives the same result: send the script itself instead of wrapping it so it can be reviewed, or leave the command to the user.",
		"原样重试结果一样，把要执行的脚本直接写出来再送审，或者把命令留给用户处理。",
	}},
	aictx.ReviewReasonPolicyUnparseable: {bilingual{"the policy cannot split the command into sub-commands", "规则拆不开这条命令"}, bilingual{
		"Retrying it as-is gives the same result: fix the command syntax first, or leave the command to the user.",
		"原样重试结果一样，先修正命令语法，或者把命令留给用户处理。",
	}},
	aictx.ReviewReasonNoCommand: {bilingual{"no command to run was recognized", "没有识别出要执行的命令"}, bilingual{
		"Retrying it as-is gives the same result: fix the command first, or leave it to the user.",
		"原样重试结果一样，先修正命令，或者把命令留给用户处理。",
	}},
	aictx.ReviewReasonSecretValue:  {bilingual{"reading a secret value needs the user's confirmation", "读取密文只能由用户确认"}, leaveToUser},
	aictx.ReviewReasonUnclassified: {bilingual{"the extension could not classify the command", "扩展没能给命令分类"}, leaveToUser},
	aictx.ReviewReasonPipedInput: {bilingual{"the command also reads piped input, which the review cannot see", "命令还要从管道读入内容，审核器看不到"}, bilingual{
		"If nothing needs to be piped in, pass -n to opsctl exec or redirect stdin from /dev/null (< /dev/null); to upload a file, use opsctl cp; otherwise leave the command to the user.",
		"没有要传的内容就给 opsctl exec 加 -n，或把 stdin 重定向到 /dev/null（< /dev/null）；要上传文件用 opsctl cp；否则把命令留给用户处理。",
	}},
	aictx.ReviewReasonReviewerUnavailable: {bilingual{"the selected review extension is unavailable", "选中的审核扩展不可用"}, fixSettings},
	aictx.ReviewReasonInvalidResult: {bilingual{"the review extension returned an invalid result", "审核扩展返回了无效的结果"}, bilingual{
		"Retrying will not help until the review extension is fixed or replaced; leave the command to the user.",
		"审核扩展修好或换掉之前重试也不会成功，把命令留给用户处理。",
	}},
}

// failReasonOf 返回失败原因的说明；不认识的原因按服务不可用处理，和前端一致。
func failReasonOf(reason string) failReasonText {
	if t, ok := failReasons[reason]; ok {
		return t
	}
	return failReasons[aictx.ReviewReasonUnavailable]
}
