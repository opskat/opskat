package tool

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"

	"github.com/opskat/opskat/internal/ai/aictx"
	"github.com/opskat/opskat/internal/ai/assetref"
	"github.com/opskat/opskat/internal/ai/audit"
	"github.com/opskat/opskat/internal/ai/permission"
	"github.com/opskat/opskat/internal/assettype"
	"github.com/opskat/opskat/internal/model/entity/asset_entity"
)

// batchCommandItem 是 LLM 提交的批量项：对 N 个资产并发跑同一类命令。
//
// Type 与 exec 的 type 参数同语义：可选的类型断言，不参与派发（派发永远由资产真实类型
// 决定），空值表示不声明，声明了就必须对得上（含协议别名，如 "sql"→database）。
type batchCommandItem struct {
	Asset   string `json:"asset"`
	Type    string `json:"type"`
	Command string `json:"command"`
}

// batchResultItem 是单条命令的执行结果（聚合后整体返回给 LLM）。
// Type 是资产的真实类型（asset.Type），不是调用方声明的类型断言——
// 断言从不参与派发，回显真实类型才能让模型看懂"为什么这条被按这个策略检查"。
type batchResultItem struct {
	AssetID   int64  `json:"asset_id"`
	AssetName string `json:"asset_name"`
	Type      string `json:"type"`
	Command   string `json:"command"`
	ExitCode  int    `json:"exit_code"`
	Stdout    string `json:"stdout"`
	Stderr    string `json:"stderr,omitempty"`
	Error     string `json:"error,omitempty"`
}

// parseBatchCommands 解析 batch_exec 的 commands 参数：JSON 数组，或 LLM 偶尔传成的
// 字符串形式的 JSON 数组。
func parseBatchCommands(args map[string]any) ([]batchCommandItem, error) {
	commandsRaw, ok := args["commands"]
	if !ok {
		return nil, fmt.Errorf("missing required parameter: commands")
	}
	commandsJSON, err := json.Marshal(commandsRaw)
	if err != nil {
		return nil, fmt.Errorf("invalid commands parameter: %w", err)
	}
	var commands []batchCommandItem
	if err := json.Unmarshal(commandsJSON, &commands); err != nil {
		var str string
		if jerr := json.Unmarshal(commandsJSON, &str); jerr != nil {
			return nil, fmt.Errorf("invalid commands format: %w", err)
		}
		if uerr := json.Unmarshal([]byte(str), &commands); uerr != nil {
			return nil, fmt.Errorf("invalid commands format: %w", uerr)
		}
	}
	return commands, nil
}

// BatchCommandAssets returns the asset references a batch_exec call names, parsed the
// way batch_exec parses them; a malformed call names none (batch_exec itself reports
// why). opsctl mcp reads it to activate the extensions those assets need first.
func BatchCommandAssets(args map[string]any) []string {
	commands, err := parseBatchCommands(args)
	if err != nil {
		return nil
	}
	refs := make([]string, 0, len(commands))
	for _, c := range commands {
		refs = append(refs, c.Asset)
	}
	return refs
}

// handleBatchCommand 并发执行多条命令并聚合返回。
// 单条 per-item 流程与 handleExec 同一顺序、同一理由（见 handleExec 的文档注释）：
// 解析 → 可选类型断言 → 执行器查找 → 门禁（IsDocumented）→ 规范化 → precheck →
// 权限检查。所有无副作用的判断都排在权限检查（可能弹审批、聚合成一次批量确认）之前。
// max 10 并发执行。与 opsctl batch 的审批/并发流程保持一致；派发按资产真实类型走
// permission.ExecutorFor，覆盖面与统一 exec 工具一致（含 database/redis/mongodb/etcd/
// kafka/k8s）。
func handleBatchCommand(ctx context.Context, args map[string]any) (string, error) {
	commands, err := parseBatchCommands(args)
	if err != nil {
		return "", err
	}

	if len(commands) == 0 {
		return "No commands to execute.", nil
	}

	// batch_exec 只对 AI 会话开放（不在 AllToolDefs 里，opsctl 走自己的 batch 子命令
	// 并在那边自行 CheckPermission），所以这里没有 WithPreapproved 那条豁免：checker
	// 缺失一定是接线漏了。从前它 nil 时每一项的 decision 都停在初值 "allow"，整批命令
	// 一条不查地打到所有资产上。
	checker, err := permission.RequireChecker(ctx)
	if err != nil {
		return "", err
	}

	type resolvedCmd struct {
		item         batchCommandItem
		asset        *asset_entity.Asset // 仅当资产解析成功时非 nil
		assetID      int64
		assetName    string
		checkCommand string // 权限检查用的（可能已规范化的）命令串
		detail       string // 审批展示补充（permission.ApprovalDetailFor，如通用资产的目标地址）
		decision     string // "allow" / "deny" / "needConfirm"
		denyMsg      string
		checkResult  aictx.CheckResult // 每项独立审计的授权/拒绝语义
	}
	resolved := make([]resolvedCmd, 0, len(commands))
	// permReqs 是通过前置检查、要做权限检查的命令；permIndices 是它们在 resolved 里的位置。
	var permReqs []permission.PermissionRequest
	var permIndices []int

	for _, cmd := range commands {
		asset, resolveErr := assetref.Resolve(ctx, cmd.Asset)
		if resolveErr != nil {
			// 原样透出解析错误，不再一律写成 "asset not found"：同名歧义
			// （assetref.ErrAmbiguous）会明确告诉模型改用数字 id，压成"找不到"
			// 只会让它换个名字重试，而重试同样歧义。
			resolved = append(resolved, resolvedCmd{
				item: cmd, assetName: cmd.Asset, decision: "deny", denyMsg: resolveErr.Error(),
				checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecResolveFailed, Message: resolveErr.Error()},
			})
			continue
		}

		// 可选类型断言——与 exec 同一个函数、同一条不变式（早于审批）。断言不参与
		// 派发：协议永远从 asset.Type 取，这里只把方言写错的情况提前变成一条点名
		// 双方类型的错误。
		if err := permission.AssertAssetType(asset, cmd.Type); err != nil {
			resolved = append(resolved, resolvedCmd{
				item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
				decision: "deny", denyMsg: err.Error(),
				checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecTypeMismatch, Message: err.Error()},
			})
			continue
		}

		// 空命令在执行器查找之前挡下——与 handleExec 同一顺序、同一理由。缺了它，空
		// command 会一路走到规范化 / precheck / 权限检查，报错更晚也更含糊。批处理按单项
		// deny 处理（不中断整批），文案与 handleExec 的 missing-command 错误对齐。
		if strings.TrimSpace(cmd.Command) == "" {
			resolved = append(resolved, resolvedCmd{
				item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
				decision: "deny", denyMsg: "missing required parameter: command",
				checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecInvalidInput, Message: "missing required parameter: command"},
			})
			continue
		}

		if _, ok := permission.ExecutorFor(asset.Type); !ok {
			resolved = append(resolved, resolvedCmd{
				item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
				decision: "deny",
				denyMsg:  fmt.Sprintf("asset %q (type=%s) has no exec support yet", asset.Name, asset.Type),
				checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecUnsupportedType,
					Message: fmt.Sprintf("asset %q (type=%s) has no exec support yet", asset.Name, asset.Type)},
			})
			continue
		}

		// 门禁：该资产类型的用法文档是否已到过模型面前——与 handleExec 同一道检查、
		// 同一个位置（执行器查找之后、规范化之前）。没有这道检查，batch 就是绕过它的
		// 通道：模型可以借 batch 执行一个从没查过语法的类型。deny 文案复用
		// execGuidance，措辞与 handleExec 的引导语一致（点名资产与类型、指引先调 help）。
		// 门禁键与 handleExec 同一约定（assettype.TypeName）：通用资产按自定义类型标识
		// 记录，其余类型等于 asset.Type 本身——见 tool_handlers_unified.go 的注释。
		if gate := GetDocGate(ctx); gate != nil {
			convID := aictx.GetConversationID(ctx)
			if !gate.IsDocumented(convID, assettype.TypeName(asset)) {
				resolved = append(resolved, resolvedCmd{
					item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
					decision: "deny", denyMsg: execGuidance(asset),
					checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecGateBlocked,
						Message: execGuidance(asset)},
				})
				continue
			}
		}

		// 权限检查用规范化后的命令：批的是这个，就该按这个匹配策略/审批弹窗/审计——
		// 与 handleExec 的第 8 步同一理由（kafka 的双 token 串就是靠这条才对得上）。
		checkCommand := cmd.Command
		if canonicalize, ok := permission.CanonicalizeFor(asset.Type); ok {
			canonical, cerr := canonicalize(ctx, asset, cmd.Command)
			if cerr != nil {
				resolved = append(resolved, resolvedCmd{
					item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
					decision: "deny", denyMsg: cerr.Error(),
					checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecCanonicalizeError,
						Message: cerr.Error()},
				})
				continue
			}
			checkCommand = canonical
		}

		// 前置条件检查（如该类型注册了 PrecheckFunc，目前只有 serial）：与 handleExec 第 7
		// 步同一理由，必须排在权限检查之前——没有这道检查，一个没有活跃会话的串口资产会
		// 先弹一次审批，批准之后才因为没有会话而失败。serial 在改造前根本进不了 batch
		// （旧的三路 switch 没有 serial 分支），是本次改造让它第一次可达，这道检查补上
		// 同时打开的洞。
		if precheck, ok := permission.PrecheckFor(asset.Type); ok {
			if err := precheck(ctx, asset); err != nil {
				resolved = append(resolved, resolvedCmd{
					item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
					checkCommand: checkCommand, decision: "deny", denyMsg: err.Error(),
					checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecPrecheckFailed,
						Message: err.Error()},
				})
				continue
			}
		}

		// 审批展示补充：与 handleExec 同一位置、同一理由——无副作用，失败说明命令必然执行
		// 失败，在权限检查之前按单项 deny 处理。
		var detail string
		if describe, ok := permission.ApprovalDetailFor(asset.Type); ok {
			d, err := describe(ctx, asset, cmd.Command)
			if err != nil {
				resolved = append(resolved, resolvedCmd{
					item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
					checkCommand: checkCommand, decision: "deny", denyMsg: err.Error(),
					checkResult: aictx.CheckResult{Decision: aictx.Deny, DecisionSource: aictx.SourceExecPrecheckFailed,
						Message: err.Error()},
				})
				continue
			}
			detail = d
		}

		// 权限检查放到循环之后一次做：需要模型审核的命令并行审核，不逐条等待。
		permIndices = append(permIndices, len(resolved))
		permReqs = append(permReqs, permission.PermissionRequest{AssetType: asset.Type, AssetID: asset.ID, Command: checkCommand, RawCommand: cmd.Command})
		resolved = append(resolved, resolvedCmd{
			item: cmd, asset: asset, assetID: asset.ID, assetName: asset.Name,
			checkCommand: checkCommand, detail: detail,
		})
	}

	for k, result := range permission.CheckPermissions(ctx, permReqs) {
		r := &resolved[permIndices[k]]
		r.checkResult = result
		switch result.Decision {
		case aictx.Deny:
			r.decision, r.denyMsg = "deny", result.Message
		case aictx.NeedConfirm:
			r.decision = "needConfirm"
		case aictx.Allow:
			r.decision = "allow"
		}
	}

	// 聚合 needConfirm，一次性弹审批。
	if checker.ConfirmFunc() != nil {
		var needConfirmItems []permission.ApprovalItem
		var needConfirmIndices []int
		for i, r := range resolved {
			if r.decision == "needConfirm" {
				needConfirmItems = append(needConfirmItems, permission.ApprovalItem{
					Type:             permission.ApprovalTypeFor(r.asset.Type),
					AssetID:          r.assetID,
					AssetName:        r.assetName,
					Command:          r.checkCommand,
					Detail:           r.detail,
					Review:           r.checkResult.Review,
					UnmatchedSubCmds: r.checkResult.UnmatchedSubCmds,
				})
				needConfirmIndices = append(needConfirmIndices, i)
			}
		}
		if len(needConfirmItems) > 0 {
			resp := checker.ConfirmFunc()(ctx, permission.ApprovalKindBatch, needConfirmItems)
			parsed, parseErr := permission.ParseApprovalResponse(permission.ApprovalKindBatch, resp, needConfirmItems)
			for _, idx := range needConfirmIndices {
				// 人确认后的结果保留模型审核结果，审计据此记下"模型没通过、人批准了"。
				review := resolved[idx].checkResult.Review
				switch {
				case parseErr != nil:
					resolved[idx].decision = "deny"
					resolved[idx].denyMsg = fmt.Sprintf("invalid approval response: %v", parseErr)
					resolved[idx].checkResult = aictx.CheckResult{
						Decision: aictx.Deny, DecisionSource: aictx.SourceUserDeny,
						Message: resolved[idx].denyMsg,
					}
				case parsed.Decision == permission.ApprovalDeny:
					resolved[idx].decision = "deny"
					resolved[idx].denyMsg = "user denied batch execution"
					resolved[idx].checkResult = aictx.CheckResult{
						Decision: aictx.Deny, DecisionSource: aictx.SourceUserDeny,
						Message: resolved[idx].denyMsg,
					}
				case parsed.Decision == permission.ApprovalAllow:
					resolved[idx].decision = "allow"
					resolved[idx].checkResult = aictx.CheckResult{
						Decision: aictx.Allow, DecisionSource: aictx.SourceUserAllow,
					}
				default:
					resolved[idx].decision = "deny"
					resolved[idx].denyMsg = "unsupported batch approval decision"
					resolved[idx].checkResult = aictx.CheckResult{
						Decision: aictx.Deny, DecisionSource: aictx.SourceUserDeny,
						Message: resolved[idx].denyMsg,
					}
				}
				resolved[idx].checkResult.Review = review
			}
		}
	}
	// A checker without a callback is still not authorization. Any item left in the
	// NeedConfirm state after the aggregation attempt is denied explicitly so neither
	// execution nor per-item audit can inherit a zero/default allow.
	for i := range resolved {
		if resolved[i].decision != "needConfirm" {
			continue
		}
		resolved[i].decision = "deny"
		resolved[i].denyMsg = "command requires confirmation but no approval mechanism is configured"
		resolved[i].checkResult = aictx.CheckResult{
			Decision: aictx.Deny, DecisionSource: aictx.SourcePolicyDeny,
			Message: resolved[i].denyMsg,
		}
	}

	var approved, denied []resolvedCmd
	for _, r := range resolved {
		if r.decision == "allow" {
			approved = append(approved, r)
		} else {
			denied = append(denied, r)
		}
	}

	const maxConcurrency = 10
	sem := make(chan struct{}, maxConcurrency)
	var mu sync.Mutex
	results := make([]batchResultItem, 0, len(commands))
	// auditResults 与 results 一一对应：条目的执行器记录了审计摘要（通用资产）时，该条目的
	// Stdout 换成摘要，其余与 results 相同。summarized 标记是否有任何条目被替换。
	auditResults := make([]batchResultItem, 0, len(commands))
	summarized := false

	for _, r := range denied {
		// 已解析出资产的条目回显真实类型；解析本身失败的条目没有类型可回显。
		resultType := r.item.Type
		if r.asset != nil {
			resultType = r.asset.Type
		}
		results = append(results, batchResultItem{
			AssetID: r.assetID, AssetName: r.assetName,
			Type: resultType, Command: r.item.Command,
			ExitCode: -1, Error: fmt.Sprintf("denied: %s", r.denyMsg),
		})
		auditResults = append(auditResults, results[len(results)-1])
		writeBatchItemAudit(ctx, r.assetID, r.assetName, resultType, r.item.Command,
			r.checkCommand, results[len(results)-1], r.checkResult)
	}

	var wg sync.WaitGroup
	for _, r := range approved {
		wg.Add(1)
		go func(r resolvedCmd) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			result, auditResult, hasSummary := executeBatchItem(ctx, r.item, r.asset)
			writeBatchItemAudit(ctx, r.assetID, r.assetName, r.asset.Type, r.item.Command,
				r.checkCommand, auditResult, r.checkResult)
			mu.Lock()
			results = append(results, result)
			auditResults = append(auditResults, auditResult)
			summarized = summarized || hasSummary
			mu.Unlock()
		}(r)
	}
	wg.Wait()

	var summaryParts []string
	for _, r := range resolved {
		command := r.checkCommand
		if command == "" {
			command = r.item.Command
		}
		summaryParts = append(summaryParts, fmt.Sprintf("%s: %s", r.assetName, command))
	}
	aictx.RecordAuditCommand(ctx, "batch ["+strings.Join(summaryParts, "; ")+"]")

	successCount := 0
	for _, result := range results {
		if result.Error == "" && result.ExitCode == 0 {
			successCount++
		}
	}
	switch {
	case successCount == len(results):
		aictx.RecordDecision(ctx, aictx.CheckResult{Decision: aictx.Allow, DecisionSource: aictx.SourceBatchComplete})
	case successCount > 0:
		aictx.RecordDecision(ctx, aictx.CheckResult{
			Decision: aictx.Deny, DecisionSource: aictx.SourceBatchPartialFailure,
			Message: fmt.Sprintf("batch partially failed: %d of %d items succeeded", successCount, len(results)),
		})
	default:
		source := aictx.SourceBatchFailed
		allUserDenied := len(denied) == len(resolved)
		for _, r := range denied {
			if r.checkResult.DecisionSource != aictx.SourceUserDeny {
				allUserDenied = false
				break
			}
		}
		if allUserDenied {
			source = aictx.SourceUserDeny
		}
		aictx.RecordDecision(ctx, aictx.CheckResult{
			Decision: aictx.Deny, DecisionSource: source,
			Message: fmt.Sprintf("batch failed: 0 of %d items succeeded", len(results)),
		})
	}

	output, err := json.MarshalIndent(map[string]any{"results": results}, "", "  ")
	if err != nil {
		return "", err
	}
	// 聚合的 batch_exec 审计行同样只存通用资产条目的摘要：输出原样返回给模型，审计 result
	// 换成同一结构、但这些条目的 Stdout 是摘要的版本。没有条目记录摘要时不覆盖。
	if summarized {
		auditOutput, err := json.MarshalIndent(map[string]any{"results": auditResults}, "", "  ")
		if err != nil {
			return "", err
		}
		aictx.RecordAuditResult(ctx, string(auditOutput))
	}
	return string(output), nil
}

func writeBatchItemAudit(ctx context.Context, assetID int64, assetName, assetType, rawCommand,
	checkCommand string, result batchResultItem, decision aictx.CheckResult) {
	command := checkCommand
	if command == "" {
		command = rawCommand
	}
	argsJSON, err := json.Marshal(map[string]any{
		"asset": assetName, "type": assetType, "command": rawCommand,
	})
	if err != nil {
		argsJSON = []byte(`{"error":"failed to marshal batch item audit request"}`)
	}
	resultJSON, marshalErr := json.Marshal(result)
	if marshalErr != nil {
		resultJSON = []byte(`{"error":"failed to marshal batch item audit result"}`)
	}
	var execErr error
	if result.Error != "" {
		execErr = fmt.Errorf("%s", result.Error)
	}
	audit.NewDefaultAuditWriter().WriteToolCall(ctx, audit.ToolCallInfo{
		ToolName: "batch_exec_item", ArgsJSON: string(argsJSON), Result: string(resultJSON),
		Error: execErr, Decision: &decision, AssetID: assetID, AssetName: assetName, Command: command,
	})
}

// executeBatchItem 把单条命令派发到资产真实类型对应的执行器（permission.ExecutorFor），
// 覆盖面与统一 exec 工具一致——不再是写死的 exec/sql/redis 三路 switch。
//
// result 总是完整输出（返回给模型）；auditResult 是写审计用的版本。每个条目在自己的审计
// 摘要槽里执行（条目并发执行，不能共用 batch_exec 调用本身的槽）：执行器记录了摘要（通用
// 资产：HTTP 状态行 / exit N）时 auditResult 的 Stdout 换成摘要、hasSummary=true，否则
// auditResult 就是 result。
func executeBatchItem(ctx context.Context, item batchCommandItem, asset *asset_entity.Asset) (result, auditResult batchResultItem, hasSummary bool) {
	result = batchResultItem{
		AssetID: asset.ID, AssetName: asset.Name,
		Type: asset.Type, Command: item.Command,
	}

	exec, ok := permission.ExecutorFor(asset.Type)
	if !ok {
		// 解析阶段已经拦过一次；这里是并发执行路径上的兜底，只可能在执行器被
		// 反注册（仅测试）时发生。
		result.ExitCode = -1
		result.Error = fmt.Sprintf("asset %q (type=%s) has no exec support yet", asset.Name, asset.Type)
		return result, result, false
	}

	// 执行用**原始**命令，不是规范化后的串——规范化结果是给策略/审批/审计看的展示形式，
	// 喂给执行器是有损的（引号与内部空格会被吃掉）。与 handleExec 第 8 步同一理由。
	itemCtx := aictx.WithAuditResultSlot(ctx, aictx.NewAuditResultSlot())
	output, err := exec(itemCtx, asset, item.Command, "")
	if err != nil {
		result.ExitCode = -1
		result.Error = err.Error()
		return result, result, false
	}
	result.ExitCode = 0
	result.Stdout = output
	auditResult = result
	if summary, ok := aictx.GetAuditResult(itemCtx); ok {
		auditResult.Stdout = summary
		hasSummary = true
	}
	return result, auditResult, hasSummary
}
