package policy

import "fmt"

// 权限模式：命令没被规则放行、原本要问人时怎么处理。资产和分组上都可以设置。
const (
	// PermissionModeInherit 表示沿用上级分组的设置，都没设置时就是默认模式。
	PermissionModeInherit = ""
	// PermissionModeDefault 问人（同时作为资产/分组级权限上限时，将 AI 会话限制在只读放行以内）。
	PermissionModeDefault = "default"
	// PermissionModeAssisted 辅助审批：模型审核通过就自动执行，否则问人。
	PermissionModeAssisted = "assisted"
	// PermissionModeAutopilot 模型审核通过就自动执行，否则直接拒绝，不等人。
	PermissionModeAutopilot = "autopilot"
)

// ValidatePermissionMode 校验资产/分组权限模式取值。
func ValidatePermissionMode(mode string) error {
	switch mode {
	case PermissionModeInherit, PermissionModeDefault, PermissionModeAssisted, PermissionModeAutopilot:
		return nil
	}
	return fmt.Errorf("无效的权限模式: %q", mode)
}

// AI 助手会话级权限模式：控制当前会话如何处理命令放行与审批，受资产/分组显式权限上限约束。
const (
	// SessionPermissionModeAsk 每次询问：跳过策略白名单自动放行，仅显式会话授权可免确认；拒绝规则仍生效。
	SessionPermissionModeAsk = "ask"
	// SessionPermissionModeReadOnly 只读放行（默认）：命中白名单/授权自动放行，其余人工确认。
	SessionPermissionModeReadOnly = "read_only"
	// SessionPermissionModeAssisted 辅助审批：未命中白名单/授权时交给审核模型判定，不通过或失败时转人工确认。
	SessionPermissionModeAssisted = "assisted"
	// SessionPermissionModeAuto 自动执行：未命中白名单/授权时交给审核模型，通过就执行、不通过直接拒绝；
	// 没有审核器、审核失败或不能送审时转人工确认，删除操作始终问人。
	SessionPermissionModeAuto = "auto"
)

// ValidateSessionPermissionMode 校验 AI 会话权限模式取值。
func ValidateSessionPermissionMode(mode string) error {
	switch mode {
	case SessionPermissionModeAsk, SessionPermissionModeReadOnly, SessionPermissionModeAssisted, SessionPermissionModeAuto:
		return nil
	}
	return fmt.Errorf("无效的会话权限模式: %q", mode)
}

// NormalizeSessionPermissionMode 将会话权限模式归一化；空或非法值回退为默认的只读放行（fail-closed）。
func NormalizeSessionPermissionMode(mode string) string {
	if ValidateSessionPermissionMode(mode) == nil {
		return mode
	}
	return SessionPermissionModeReadOnly
}

// EffectiveSessionPermissionMode 结合会话模式与资产/分组显式上限，计算实际生效的执行模式。
//   - sessionMode 为空表示非会话调用（如 opsctl / MCP），返回空串交由既有资产模式逻辑处理。
//   - assetCeiling 为空（资产及所有上级分组均未显式设置权限模式）时，不额外收紧，直接使用归一化后的 sessionMode。
//   - 资产/分组显式设置了权限模式时作为安全上限：
//   - default   → 上限为 read_only（禁止 assisted / auto 提权）
//   - assisted  → 上限为 assisted（禁止 auto 绕过审核）
//   - autopilot → 保持模型审核门禁（assisted/auto 均走 autopilot 审核，拒绝即拦截）
func EffectiveSessionPermissionMode(sessionMode, assetCeiling string) string {
	if sessionMode == "" {
		return ""
	}
	effective := NormalizeSessionPermissionMode(sessionMode)
	switch assetCeiling {
	case PermissionModeInherit:
		return effective
	case PermissionModeDefault:
		if effective == SessionPermissionModeAsk {
			return SessionPermissionModeAsk
		}
		return SessionPermissionModeReadOnly
	case PermissionModeAssisted:
		if effective == SessionPermissionModeAuto {
			return SessionPermissionModeAssisted
		}
		return effective
	case PermissionModeAutopilot:
		if effective == SessionPermissionModeAssisted || effective == SessionPermissionModeAuto {
			return PermissionModeAutopilot
		}
		return effective
	default:
		if effective == SessionPermissionModeAsk {
			return SessionPermissionModeAsk
		}
		return SessionPermissionModeReadOnly
	}
}
