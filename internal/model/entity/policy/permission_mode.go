package policy

import "fmt"

// 权限模式：命令没被规则放行、原本要问人时怎么处理。资产和分组上都可以设置。
const (
	// PermissionModeInherit 表示沿用上级分组的设置，都没设置时就是默认模式。
	PermissionModeInherit = ""
	// PermissionModeDefault 问人（同时作为资产/分组级权限上限时，将 AI 会话限制在规则放行以内）。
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
// 会话上存空串表示用户没选过：资产/分组设置了审核模式的按其设置，其余用设置里的默认会话模式。
const (
	// SessionPermissionModeAsk 每次询问：跳过策略白名单自动放行，仅显式会话授权可免确认；拒绝规则仍生效。
	SessionPermissionModeAsk = "ask"
	// SessionPermissionModeAllowlist 规则放行：命中命令白名单/会话授权自动放行，其余人工确认。
	SessionPermissionModeAllowlist = "allowlist"
	// SessionPermissionModeAssisted 辅助审批：未命中白名单/授权时交给审核模型判定，不通过或失败时转人工确认。
	SessionPermissionModeAssisted = "assisted"
)

// ValidateSessionPermissionMode 校验 AI 会话权限模式取值。
func ValidateSessionPermissionMode(mode string) error {
	switch mode {
	case SessionPermissionModeAsk, SessionPermissionModeAllowlist, SessionPermissionModeAssisted:
		return nil
	}
	return fmt.Errorf("无效的会话权限模式: %q", mode)
}

// NormalizeSessionPermissionMode 将会话权限模式归一化；空或非法值回退为默认的规则放行（fail-closed）。
func NormalizeSessionPermissionMode(mode string) string {
	if ValidateSessionPermissionMode(mode) == nil {
		return mode
	}
	return SessionPermissionModeAllowlist
}

// EffectiveSessionPermissionMode 结合用户选定的会话模式与资产/分组显式上限，计算实际生效的执行模式。
//   - sessionMode 为空表示非会话调用（如 opsctl / MCP），返回空串交由既有资产模式逻辑处理。
//   - assetCeiling 为空（资产及所有上级分组均未显式设置权限模式）时，不额外收紧，直接使用归一化后的 sessionMode。
//   - 资产/分组显式设置了权限模式时作为安全上限：
//   - default   → 上限为 allowlist（禁止 assisted 送审放行）
//   - assisted  → 不额外收紧
//   - autopilot → assisted 走 autopilot 审核（拒绝即拦截），ask / allowlist 不变
func EffectiveSessionPermissionMode(sessionMode, assetCeiling string) string {
	if sessionMode == "" {
		return ""
	}
	effective := NormalizeSessionPermissionMode(sessionMode)
	switch assetCeiling {
	case PermissionModeInherit, PermissionModeAssisted:
		return effective
	case PermissionModeAutopilot:
		if effective == SessionPermissionModeAssisted {
			return PermissionModeAutopilot
		}
		return effective
	default: // PermissionModeDefault 及无法识别的取值：最严
		if effective == SessionPermissionModeAsk {
			return SessionPermissionModeAsk
		}
		return SessionPermissionModeAllowlist
	}
}
