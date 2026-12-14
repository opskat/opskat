package policy

import (
	"path"
	"strings"
)

// --- 命令规则匹配 ---

// ParsedCommand 解析后的命令结构
type ParsedCommand struct {
	Program     string
	SubCommands []string
	Flags       map[string]string
	Wildcard    bool
}

// ParseCommandRule 将规则字符串解析为结构化表示
func ParseCommandRule(rule string) *ParsedCommand {
	tokens := tokenize(rule)
	if len(tokens) == 0 {
		return &ParsedCommand{}
	}

	result := &ParsedCommand{
		Program: tokens[0],
		Flags:   make(map[string]string),
	}

	i := 1
	for i < len(tokens) {
		t := tokens[i]
		if isFlag(t) {
			if strings.Contains(t, "=") {
				// --flag=value
				parts := strings.SplitN(t, "=", 2)
				result.Flags[parts[0]] = parts[1]
			} else if i+1 < len(tokens) && !isFlag(tokens[i+1]) {
				// -f value（* 在 flag 后面作为值，不是通配符）
				result.Flags[t] = tokens[i+1]
				i++
			} else {
				// 布尔 flag
				result.Flags[t] = ""
			}
		} else if t == "*" {
			// 只有非 flag 值位置的 * 才是通配符
			result.Wildcard = true
		} else {
			result.SubCommands = append(result.SubCommands, t)
		}
		i++
	}

	return result
}

// ParseActualCommand 解析实际命令。rule 参数当前未参与判定（保留以备未来按规则提示
// 区分 flag 是否带值），现行规则是：下一个 token 不是 flag 就视为该 flag 的值。
func ParseActualCommand(command string, _ *ParsedCommand) *ParsedCommand {
	tokens := stripLeadingAssigns(tokenize(command))
	if len(tokens) == 0 {
		return &ParsedCommand{}
	}

	result := &ParsedCommand{
		Program: tokens[0],
		Flags:   make(map[string]string),
	}

	i := 1
	for i < len(tokens) {
		t := tokens[i]
		if isFlag(t) {
			switch {
			case strings.Contains(t, "="):
				parts := strings.SplitN(t, "=", 2)
				result.Flags[parts[0]] = parts[1]
			case i+1 < len(tokens) && !isFlag(tokens[i+1]):
				// 下一个 token 不是 flag，视为带值
				result.Flags[t] = tokens[i+1]
				i++
			default:
				// 布尔 flag
				result.Flags[t] = ""
			}
		} else {
			result.SubCommands = append(result.SubCommands, t)
		}
		i++
	}

	return result
}

// MatchCommandRule 检查实际命令是否匹配规则字符串
func MatchCommandRule(rule, command string) bool {
	// 单独 "*" 作为规则匹配任意非空命令（含带环境变量前缀的命令）
	if isWildcardAll(rule) {
		return strings.TrimSpace(command) != ""
	}

	parsedRule := ParseCommandRule(rule)
	if parsedRule.Program == "" {
		return false
	}

	parsedCmd := ParseActualCommand(command, parsedRule)
	if parsedCmd.Program == "" {
		return false
	}

	// 1. 程序名必须相同
	if parsedRule.Program != parsedCmd.Program {
		return false
	}

	// 2. 规则中所有子命令必须出现（顺序无关）
	for _, sub := range parsedRule.SubCommands {
		if !matchSubCommand(sub, parsedCmd.SubCommands) {
			return false
		}
	}

	// 3. 规则中所有 flag 必须匹配
	for flag, ruleVal := range parsedRule.Flags {
		actualVal, ok := parsedCmd.Flags[flag]
		if !ok {
			return false
		}
		if ruleVal != "" && ruleVal != "*" && !matchGlobPattern(ruleVal, actualVal) {
			return false
		}
	}

	// 4. 无通配符时，不允许多余子命令和多余 flag
	if !parsedRule.Wildcard {
		if len(parsedCmd.SubCommands) > len(parsedRule.SubCommands) {
			return false
		}
		// 检查是否有规则中未定义的 flag
		for flag := range parsedCmd.Flags {
			if _, ok := parsedRule.Flags[flag]; !ok {
				return false
			}
		}
	}

	return true
}

// --- 辅助函数 ---

func tokenize(s string) []string {
	fields := strings.Fields(s)
	result := make([]string, 0, len(fields))
	for _, f := range fields {
		result = append(result, expandShortFlag(f)...)
	}
	return result
}

// expandShortFlag 展开组合短 flag（如 -rf → -r, -f）
// 不展开：单字符 flag（-n）、长 flag（--verbose）、含 = 的 flag（-n=val）、非 flag
func expandShortFlag(token string) []string {
	if !strings.HasPrefix(token, "-") || strings.HasPrefix(token, "--") {
		return []string{token}
	}
	chars := token[1:]
	if len(chars) <= 1 || strings.Contains(token, "=") {
		return []string{token}
	}
	result := make([]string, len(chars))
	for i, c := range chars {
		result[i] = "-" + string(c)
	}
	return result
}

func isFlag(s string) bool {
	return strings.HasPrefix(s, "-")
}

// dangerousEnvAssigns 列出会改变命令解析或解释器行为的环境变量。
// 这些变量出现在命令头部时，绝不能像 DEBIAN_FRONTEND 那样被静默剥离 ——
// 否则 `PATH=/tmp/evil ls` 这种攻击载荷会被 `ls *` 规则放行。
var dangerousEnvAssigns = map[string]struct{}{
	"PATH":                       {},
	"LD_PRELOAD":                 {},
	"LD_LIBRARY_PATH":            {},
	"LD_AUDIT":                   {},
	"LD_DEBUG":                   {},
	"DYLD_INSERT_LIBRARIES":      {}, // macOS 等价 LD_PRELOAD
	"DYLD_LIBRARY_PATH":          {},
	"DYLD_FALLBACK_LIBRARY_PATH": {},
	"IFS":                        {},
	"BASH_ENV":                   {},
	"ENV":                        {},
	"SHELLOPTS":                  {},
	"BASHOPTS":                   {},
	"BASH_FUNC":                  {}, // shellshock 类
	"PROMPT_COMMAND":             {},
	"PS4":                        {},
	"GIT_CONFIG_GLOBAL":          {},
	"GIT_CONFIG_SYSTEM":          {},
	"NIX_PATH":                   {},
	"PYTHONPATH":                 {},
	"PERL5LIB":                   {},
	"RUBYLIB":                    {},
	"NODE_OPTIONS":               {},
}

// stripLeadingAssigns 剥掉实际命令头部的 NAME=VALUE 环境变量赋值，
// 让 `DEBIAN_FRONTEND=noninteractive apt-get update` 与规则 `apt-get *` 匹配。
// 遇到危险变量（PATH、LD_PRELOAD 等）立刻停止剥离，保留前缀让 Program 比较失败，
// 上层会落到 aictx.NeedConfirm，迫使用户明确审批一次。
func stripLeadingAssigns(tokens []string) []string {
	i := 0
	for i < len(tokens) && looksLikeEnvAssign(tokens[i]) {
		if isDangerousEnvAssign(tokens[i]) {
			return tokens[i:]
		}
		i++
	}
	return tokens[i:]
}

// isDangerousEnvAssign 判断 token 是否是危险环境变量赋值（NAME 在黑名单）。
func isDangerousEnvAssign(t string) bool {
	eq := strings.IndexByte(t, '=')
	if eq <= 0 {
		return false
	}
	if _, ok := dangerousEnvAssigns[t[:eq]]; ok {
		return true
	}
	return false
}

func looksLikeEnvAssign(t string) bool {
	eq := strings.IndexByte(t, '=')
	if eq <= 0 {
		return false
	}
	for i := range eq {
		c := t[i]
		if i == 0 {
			if c != '_' && (c < 'A' || c > 'Z') && (c < 'a' || c > 'z') {
				return false
			}
		} else {
			if c != '_' && (c < 'A' || c > 'Z') && (c < 'a' || c > 'z') && (c < '0' || c > '9') {
				return false
			}
		}
	}
	return true
}

func matchSubCommand(pattern string, subs []string) bool {
	for _, sub := range subs {
		if matchGlobPattern(pattern, sub) {
			return true
		}
	}
	return false
}

// matchGlobPattern 使用固定的 POSIX 路径分隔符语义做 glob 匹配，避免规则随本机 OS 改变。
func matchGlobPattern(pattern, value string) bool {
	matched, err := path.Match(pattern, value)
	if err != nil {
		return pattern == value
	}
	return matched
}

// AllSubCommandsAllowed 检查所有子命令是否都匹配 allow 规则，返回是否全部匹配及命中的规则
func AllSubCommandsAllowed(subCmds []string, allowRules []string) (bool, string) {
	return AllSubCommandsAllowedWith(subCmds, allowRules, MatchCommandRule)
}

// AllSubCommandsAllowedWith 同 AllSubCommandsAllowed，按 match 匹配规则。
func AllSubCommandsAllowedWith(subCmds []string, allowRules []string, match MatchFunc) (bool, string) {
	if len(allowRules) == 0 {
		return false, ""
	}
	matchedRules := make(map[string]struct{})
	for _, cmd := range subCmds {
		matched := false
		for _, rule := range allowRules {
			if match(rule, cmd) {
				matched = true
				matchedRules[rule] = struct{}{}
				break
			}
		}
		if !matched {
			return false, ""
		}
	}
	// 收集去重的匹配规则
	rules := make([]string, 0, len(matchedRules))
	for r := range matchedRules {
		rules = append(rules, r)
	}
	return true, strings.Join(rules, ", ")
}

// UnmatchedSubCommandsWith 返回 subCmds 中未命中任何 allowRules 的子命令（去重并保持首次出现顺序），
// 用于在审批提示中明确标出是什么子命令触发了人工确认。
func UnmatchedSubCommandsWith(subCmds []string, allowRules []string, match MatchFunc) []string {
	var unmatched []string
	seen := make(map[string]struct{}, len(subCmds))
	for _, cmd := range subCmds {
		matched := false
		for _, rule := range allowRules {
			if match(rule, cmd) {
				matched = true
				break
			}
		}
		if !matched {
			if _, ok := seen[cmd]; !ok {
				seen[cmd] = struct{}{}
				unmatched = append(unmatched, cmd)
			}
		}
	}
	return unmatched
}

// FindHintRules 从 allow 规则中找同程序名的规则作为提示
func FindHintRules(command string, allowRules []string) []string {
	tokens := stripLeadingAssigns(tokenize(command))
	if len(tokens) == 0 {
		return nil
	}
	program := tokens[0]

	var hints []string
	for _, rule := range allowRules {
		ruleTokens := tokenize(rule)
		if len(ruleTokens) > 0 && ruleTokens[0] == program {
			hints = append(hints, rule)
		}
	}
	return hints
}
