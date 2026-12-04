package runner

import (
	"encoding/json"
	"fmt"
	"strings"

	"github.com/cago-frame/agents/agent"
)

// SplitForReplay 把 OpsKat 的消息列表切分为「需要灌进 cago Conversation 的历史」+「本轮要发给 LLM 的最后一条用户文本」。
//
// 调用约定：messages 来自 SendAIMessage 入参，包含全部历史 + 末尾的新 user message。
// 如果末尾不是 user message（边界场景，比如纯历史回放），则全部归入 history、lastUserText = ""。
func SplitForReplay(messages []Message) (history []Message, lastUserText string) {
	history, lastUserText, _ = SplitForReplayTurn(messages)
	return history, lastUserText
}

// SplitForReplayTurn 把消息列表切分为历史消息 + 末尾用户消息展开后的文本与图片块列表。
func SplitForReplayTurn(messages []Message) (history []Message, lastUserText string, lastUserImages []agent.ImageBlock) {
	if len(messages) == 0 {
		return nil, "", nil
	}
	last := messages[len(messages)-1]
	if last.Role == RoleUser {
		text, images := BuildUserTurn(last)
		return messages[:len(messages)-1], text, images
	}
	return messages, "", nil
}

// BuildUserTurn 把单条用户消息（含已水合的附件）展开为发给 LLM 的文本正文与图片内容块。
//   - 图片附件（Kind=="image" 且 Data 非空）转为 agent.ImageBlock（值类型，供 cago BuildRequest 投影到多模态 MultiContent）。
//   - 小文本附件（InlineText 非空）直接内联为结构化 <attached-file> 段，减少模型额外读盘往返。
//   - 大文本或二进制文件写入磁盘路径与元信息提示，供模型按需通过 local_read 读取。
func BuildUserTurn(m Message) (string, []agent.ImageBlock) {
	if len(m.Attachments) == 0 {
		return m.Content, nil
	}
	var sb strings.Builder
	if m.Content != "" {
		sb.WriteString(m.Content)
	}
	var images []agent.ImageBlock
	for _, att := range m.Attachments {
		if att.Kind == "image" && len(att.Data) > 0 {
			mt := att.MimeType
			if mt == "" {
				mt = "image/png"
			}
			images = append(images, agent.ImageBlock{
				MediaType: mt,
				Source:    agent.BlobSource{Inline: att.Data},
			})
			continue
		}
		if sb.Len() > 0 {
			sb.WriteString("\n\n")
		}
		if att.InlineText != "" {
			fmt.Fprintf(&sb, "<attached-file name=%q mime=%q size=%d path=%q>\n%s\n</attached-file>",
				att.Name, att.MimeType, att.Size, att.Path, att.InlineText)
			continue
		}
		if att.Path != "" {
			fmt.Fprintf(&sb, "<attached-file name=%q mime=%q size=%d path=%q>File saved on local disk; inspect with local_read if needed.</attached-file>",
				att.Name, att.MimeType, att.Size, att.Path)
			continue
		}
		fmt.Fprintf(&sb, "<attached-file name=%q mime=%q size=%d>Attachment file is no longer available on disk.</attached-file>",
			att.Name, att.MimeType, att.Size)
	}
	return sb.String(), images
}

// ToAgentMessages 把 OpsKat 的 []Message 转换为 cago agent.Message 切片。
//
// 转换规则：
//   - user        → agent.Message{Role: RoleUser,    Content: [TextBlock?, ImageBlock...]}
//   - assistant   → Content 依次包含 ThinkingBlock?（若 Thinking 非空）+ TextBlock?（若 Content 非空）
//   - 每个 ToolCall 转 ToolUseBlock（State=ToolUseReady，Input 来自 Arguments JSON）
//   - tool        → Content = [ToolResultBlock{ToolUseID, Content:[TextBlock]}]
//
// 块必须使用值类型（agent.TextBlock{} / agent.ImageBlock{}），cago 的 BuildRequest 与 Conversation 内部
// 一律用值类型 type switch（case TextBlock: / case ImageBlock:）；指针块满足 ContentBlock 接口但无法
// 匹配，会被 BuildRequest 静默丢弃，导致历史在 LLM 端完全消失。
//
// ReasoningContent（OpenAI/DeepSeek 风格）目前与 Thinking 合并处理——cago 的 ThinkingBlock 兼容两者。
// ThinkingBlock.Signature 仅在 Anthropic 流式 thinking 模式必填，DB schema 当前未持久化此字段；
// 重放时缺 Signature 可能导致 Anthropic 拒绝继续多轮 thinking——这是已知 follow-up（见 plan 风险章节）。
func ToAgentMessages(messages []Message) []agent.Message {
	out := make([]agent.Message, 0, len(messages))
	for _, m := range messages {
		switch m.Role {
		case RoleUser:
			text, images := BuildUserTurn(m)
			blocks := make([]agent.ContentBlock, 0, 1+len(images))
			if text != "" || len(images) == 0 {
				blocks = append(blocks, agent.TextBlock{Text: text})
			}
			for _, img := range images {
				blocks = append(blocks, img)
			}
			out = append(out, agent.Message{
				Role:    agent.RoleUser,
				Content: blocks,
			})

		case RoleAssistant:
			var blocks []agent.ContentBlock
			thinking := m.Thinking
			if thinking == "" {
				thinking = m.ReasoningContent
			}
			if thinking != "" {
				blocks = append(blocks, agent.ThinkingBlock{Text: thinking})
			}
			if m.Content != "" {
				blocks = append(blocks, agent.TextBlock{Text: m.Content})
			}
			for _, tc := range m.ToolCalls {
				var input map[string]any
				if tc.Function.Arguments != "" {
					if err := json.Unmarshal([]byte(tc.Function.Arguments), &input); err != nil {
						// 解析失败时仍记录 tool_use（State=ToolUseMalformed）让 cago 可识别
						blocks = append(blocks, agent.ToolUseBlock{
							ID:      tc.ID,
							Name:    tc.Function.Name,
							RawArgs: tc.Function.Arguments,
							State:   agent.ToolUseMalformed,
						})
						continue
					}
				}
				blocks = append(blocks, agent.ToolUseBlock{
					ID:      tc.ID,
					Name:    tc.Function.Name,
					Input:   input,
					RawArgs: tc.Function.Arguments,
					State:   agent.ToolUseReady,
				})
			}
			out = append(out, agent.Message{
				Role:    agent.RoleAssistant,
				Content: blocks,
			})

		case RoleTool:
			out = append(out, agent.Message{
				Role: agent.RoleTool,
				Content: []agent.ContentBlock{agent.ToolResultBlock{
					ToolUseID: m.ToolCallID,
					Content:   []agent.ContentBlock{agent.TextBlock{Text: m.Content}},
				}},
			})

		case RoleSystem:
			// cago 不在 Conversation 里存 system，由 agent.System(...) 配置——重放时跳过。
		}
	}
	return out
}
