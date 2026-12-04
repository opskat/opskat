import { useState, useEffect } from "react";
import { create } from "zustand";
import { toast } from "sonner";
import { SendAIMessage } from "../../wailsjs/go/ai/AI";
import {
  StopAIGeneration,
  QueueAIMessage,
  RemoveQueuedAIMessage,
  ClearQueuedAIMessages,
  GetActiveAIProvider,
  ListAIProviders,
  SetConversationModel,
  SetConversationPermissionMode,
  SetConversationReasoningEffort,
  CreateConversation,
  ListConversations,
  LoadConversationMessages,
  DeleteConversation,
  SaveConversationMessages,
  UpdateConversationTitle,
} from "../../wailsjs/go/ai/AI";
import { GetCommandReviewSettings } from "../../wailsjs/go/system/System";
import { ai, conversation_entity, runner } from "../../wailsjs/go/models";
import { EventsOn, EventsEmit } from "../../wailsjs/runtime/runtime";
import i18n from "../i18n";
import {
  useTabStore,
  registerTabCloseHook,
  registerTabReplaceHook,
  registerTabRestoreHook,
  type AITabMeta,
  type Tab,
} from "./tabStore";
import { useAssetStore } from "./assetStore";
import { stripMentionTags, extractMentions } from "@/lib/mentionXml";
import { tabToAssetRef } from "@/lib/tabAsset";
import { classifyError, type ErrorKind } from "@/lib/aiError";
import { errorMessage } from "@/lib/errorMessage";
import {
  isValidSessionPermissionMode,
  normalizeSessionPermissionMode,
  type ReviewInfo,
  type SessionPermissionMode,
} from "@/lib/commandReview";
import {
  isKnownNonReasoningModel,
  normalizeReasoningEffortForProtocol,
  resolveProviderModels,
  type ReasoningEffort,
} from "@/components/ai/protocols";
import {
  attachmentToContentBlock,
  extractAttachmentsFromBlocks,
  type ChatAttachment,
  type ChatAttachmentKind,
} from "@/lib/aiAttachments";

// 内容块：文本、工具调用、Sub Agent、审批、错误（持久化字段）。
// "error" 块由 EventError 推入，或在 retry 中途退出落盘时由 retryStatus 物化而来。
// 不会作为历史回放发给 LLM —— ToAgentMessages 后端侧需过滤。
export interface ContentBlock {
  // interjected：被「立即插话」中断的回复末尾的标注，只供界面显示，不进入发给模型的历史。
  type: "text" | "tool" | "agent" | "approval" | "thinking" | "error" | "interjected" | "attachment";
  content: string;
  toolName?: string;
  toolInput?: string;
  toolCallId?: string; // 跨 turn 还原 tool_calls 历史；老数据无此字段，发送时退化为塌缩消息
  status?: "running" | "completed" | "error" | "pending_confirm" | "cancelled";
  confirmId?: string;
  // agent 块专用
  agentRole?: string;
  agentTask?: string;
  childBlocks?: ContentBlock[];
  // approval 块专用
  approvalKind?: "single" | "once" | "batch" | "grant" | "local_tool" | "delete";
  approvalItems?: Array<{
    type: string;
    asset_id: number;
    asset_name: string;
    group_id?: number;
    group_name?: string;
    command: string;
    detail?: string;
    // 仅扩展类型（后端 ClassifyFunc 注册）填充：check_policy 分类出的 (action, resource)，
    // 与命令一起展示，让"批准"批的是一个可读的动作+资源，而不只是一串不透明的 exec 文本。
    action?: string;
    resource?: string;
    // 这次调用触及的全部资源（扩展返回的原样）；多资源时 resource 为空。
    resources?: string[];
    // 与 action 同时出现：「记住」实际落库的 <action>:<resource-glob>，编辑器预填并编辑它而不是命令。
    remember_pattern?: string;
    // 模型审核结果：辅助审批下审核未通过或审核失败时才有，说明为什么要人确认。
    review?: ReviewInfo;
    // 复合命令中未命中放行规则的子命令列表，用于解释为何整条命令需要人工确认。
    unmatched_sub_cmds?: string[];
  }>;
  approvalDescription?: string;
  approvalSessionId?: string;
  approvalToolName?: string; // local_tool: "local_bash" | "local_write" | "local_edit"
  approvalPatterns?: string[]; // local_tool: 默认 pattern 列表，本次会话允许时预填可编辑
  // error 块专用：
  //   kind   — classifyError 输出的归类标签，UI 据此显示标题/图标
  //   detail — 原始错误正文（content 保留为空或拼接版，前端展示用 detail 优先）
  errorKind?: ErrorKind;
  errorDetail?: string;
  // attachment 块专用（仅持久化磁盘 ID 与元信息，不把 base64 写进 SQLite）：
  attachmentId?: string;
  attachmentName?: string;
  attachmentMime?: string;
  attachmentKind?: ChatAttachmentKind;
  attachmentSize?: number;
}

// Assistant 消息累计 token 使用量；单次用户 turn 可能跨多轮 LLM 调用，前端按 usage 事件累加。
export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}

// retry 期间的 transient 状态：cago EventRetry 时设置，下一条非 retry 事件到达时清掉。
// 不持久化到 DB —— toDisplayMessages 序列化时直接 omit。
// 应用退出 / 关 tab 时若该字段仍存在，会被 materializeRetryStatusAsError 物化成
// 一个 ErrorBlock(kind=interrupted) 落盘，下次打开仍可见。
export interface ChatMessageRetryStatus {
  attempt: number;
  delayMs: number;
  startedAt: number; // Date.now()，前端做倒计时 countdown 用
  cause?: string;
}

export interface ChatMessage {
  // 前端会话内稳定 ID（仅前端使用，不随后端持久化往返）。
  // 用作 React list key，避免编辑重发 / queue_consumed 截断重插时按 index 复用错误的子组件实例
  // （ToolBlock / ThinkingBlock 的 expanded 等本地 state 串到别的消息）。
  id?: string;
  role: "user" | "assistant" | "tool";
  content: string;
  blocks: ContentBlock[];
  streaming?: boolean;
  tokenUsage?: TokenUsage;
  retryStatus?: ChatMessageRetryStatus;
}

export interface PendingQueueItem {
  id: string;
  text: string;
  attachments?: ChatAttachment[];
  // 只在前端队列里（后端没收下，或已随停止的这一轮丢弃）：删除不经后端，
  // 由这一轮终态后的 drainQueue 发出。
  heldLocally?: boolean;
}

interface StreamEventData {
  type: string;
  content?: string;
  queue_id?: string;
  tool_name?: string;
  tool_input?: string;
  tool_call_id?: string;
  is_error?: boolean;
  confirm_id?: string;
  error?: string;
  agent_role?: string;
  agent_task?: string;
  // approval_request 专用
  kind?: "single" | "batch" | "grant" | "local_tool" | "delete";
  items?: Array<{
    type: string;
    asset_id: number;
    asset_name: string;
    group_id?: number;
    group_name?: string;
    command: string;
    detail?: string;
    action?: string;
    resource?: string;
    resources?: string[];
    remember_pattern?: string;
    review?: ReviewInfo;
    unmatched_sub_cmds?: string[];
  }>;
  description?: string;
  session_id?: string;
  patterns?: string[]; // local_tool: 默认 pattern 列表，前端在"本次会话允许"时预填到可编辑文本框
  // usage 事件：后端下发每轮 LLM 调用的 token 使用量
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_tokens?: number;
    cache_read_tokens?: number;
  };
  // retry 事件：下一次重试前的等待毫秒（Retry-After 头或指数退避）；attempt 序号放在 content 字段
  retryDelayMs?: number;
}

// Sidebar 专用 UI 态（inputDraft / scrollTop / editTarget）。workspace tab 不使用这些字段，
// 工作区 tab 只在 tabStates 里放一个空占位对象标记 "该 tab 已注册"。
interface SidebarTabUIState {
  inputDraft: {
    content: string;
  };
  scrollTop: number;
  editTarget: {
    conversationId: number;
    messageIndex: number;
    draft: {
      content: string;
    };
  } | null;
}

export interface SidebarAITab {
  id: string;
  conversationId: number | null;
  title: string;
  createdAt: number;
  uiState: SidebarTabUIState;
  linkedTabId?: string | null;
  linkedAssetId?: number | null;
  linkedAssetName?: string;
  linkedAssetType?: string;
  syncTab?: boolean;
}

export type SidebarTabStatus = "waiting_approval" | "error" | "running" | "done" | null;

const SIDEBAR_TABS_STORAGE_KEY = "ai_sidebar_tabs";
const SIDEBAR_ACTIVE_TAB_STORAGE_KEY = "ai_sidebar_active_tab_id";
const LEGACY_SIDEBAR_CONVERSATION_KEY = "ai_sidebar_conversation_id";
const LEGACY_SIDEBAR_INPUT_DRAFT_KEY = "ai_sidebar_input_draft";
const LEGACY_SIDEBAR_LAST_BOUND_KEY = "ai_sidebar_last_bound";
export interface LastSelectedModel {
  providerId: number;
  model: string;
}

const DEFAULT_REASONING_EFFORT_STORAGE_KEY = "ai_default_reasoning_effort";
const LAST_SELECTED_MODEL_STORAGE_KEY = "ai_last_selected_model";
const VALID_REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "low", "medium", "high", "xhigh", "max"]);

function loadDefaultReasoningEffort(): ReasoningEffort {
  const raw = localStorage.getItem(DEFAULT_REASONING_EFFORT_STORAGE_KEY)?.trim().toLowerCase();
  if (raw && VALID_REASONING_EFFORTS.has(raw as ReasoningEffort)) {
    return raw as ReasoningEffort;
  }
  return "none";
}

function persistDefaultReasoningEffort(effort: ReasoningEffort) {
  localStorage.setItem(DEFAULT_REASONING_EFFORT_STORAGE_KEY, effort);
}

export function loadLastSelectedModel(): LastSelectedModel | null {
  const raw = localStorage.getItem(LAST_SELECTED_MODEL_STORAGE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const candidate = parsed as Partial<LastSelectedModel>;
    if (
      typeof candidate.providerId !== "number" ||
      !Number.isFinite(candidate.providerId) ||
      candidate.providerId <= 0 ||
      typeof candidate.model !== "string"
    ) {
      return null;
    }
    return { providerId: candidate.providerId, model: candidate.model.trim() };
  } catch {
    return null;
  }
}

function persistLastSelectedModel(selection: LastSelectedModel) {
  localStorage.setItem(LAST_SELECTED_MODEL_STORAGE_KEY, JSON.stringify(selection));
}

function resolveDefaultModelForProvider(provider?: ai.AIProviderInfo): string {
  if (!provider) return "";
  const models = resolveProviderModels(provider);
  if (models.length > 0) return models[0].id;
  return provider.model?.trim() ?? "";
}

function resolveValidLastSelectedModel(
  providers: ai.AIProviderInfo[],
  lastSelectedModel: LastSelectedModel | null | undefined
): { provider: ai.AIProviderInfo; model: string } | null {
  if (!lastSelectedModel) return null;
  const provider = providers.find((p) => p.id === lastSelectedModel.providerId);
  if (!provider) return null;
  const models = resolveProviderModels(provider);
  const trimmedModel = lastSelectedModel.model.trim();
  if (models.length === 0) {
    return trimmedModel === "" ? { provider, model: "" } : null;
  }
  const matched = models.find((m) => m.id === trimmedModel);
  if (!matched) return null;
  return { provider, model: matched.id };
}

function resolveDefaultProviderModel(
  providers: ai.AIProviderInfo[],
  lastSelectedModel: LastSelectedModel | null | undefined
): { provider: ai.AIProviderInfo; model: string } | null {
  const validLast = resolveValidLastSelectedModel(providers, lastSelectedModel);
  if (validLast) return validLast;

  const firstWithModel = providers.find((p) => resolveProviderModels(p).length > 0);
  if (firstWithModel) {
    return { provider: firstWithModel, model: resolveDefaultModelForProvider(firstWithModel) };
  }

  const first = providers[0];
  if (!first) return null;
  return { provider: first, model: "" };
}

export interface ResolvedConversationSelection {
  provider: ai.AIProviderInfo | undefined;
  providerId: number;
  model: string;
  protocolType: string | undefined;
  reasoningEffort: ReasoningEffort;
  permissionMode: SessionPermissionMode;
}

export function resolveConversationSelection(
  state: Pick<
    AIState,
    | "providers"
    | "activeProviderId"
    | "conversations"
    | "pendingProviderByTab"
    | "pendingModelByTab"
    | "pendingReasoningByTab"
    | "defaultReasoningEffort"
  > & {
    lastSelectedModel?: LastSelectedModel | null;
    pendingPermissionModeByTab?: Record<string, SessionPermissionMode>;
    defaultPermissionMode?: SessionPermissionMode;
  },
  conversationId: number | null,
  hostTabId: string
): ResolvedConversationSelection {
  const conv = conversationId != null ? state.conversations.find((c) => c.ID === conversationId) : undefined;
  const defaultChoice = resolveDefaultProviderModel(state.providers, state.lastSelectedModel);

  let provider: ai.AIProviderInfo | undefined;
  let providerId: number;
  let model: string;

  if (conversationId != null) {
    const explicitProvider = conv?.ProviderID ? state.providers.find((p) => p.id === conv.ProviderID) : undefined;
    if (explicitProvider) {
      provider = explicitProvider;
      providerId = explicitProvider.id;
      model = conv?.Model?.trim() || resolveDefaultModelForProvider(explicitProvider);
    } else {
      provider = defaultChoice?.provider;
      providerId = provider?.id ?? (conv?.ProviderID || state.activeProviderId);
      model = defaultChoice?.model ?? "";
    }
  } else {
    const pendingProviderId = state.pendingProviderByTab[hostTabId];
    const pendingProvider =
      pendingProviderId != null ? state.providers.find((p) => p.id === pendingProviderId) : undefined;
    if (pendingProvider) {
      provider = pendingProvider;
      providerId = pendingProvider.id;
      model = state.pendingModelByTab[hostTabId]?.trim() || resolveDefaultModelForProvider(pendingProvider);
    } else {
      provider = defaultChoice?.provider;
      providerId = provider?.id ?? state.activeProviderId;
      model = defaultChoice?.model ?? "";
    }
  }

  const protocolType = provider?.type || conv?.ProviderType;

  let reasoningEffort: ReasoningEffort;
  if (conversationId != null) {
    if (conv?.ReasoningEffort?.trim()) {
      reasoningEffort = normalizeReasoningEffortForProtocol(protocolType, conv.ReasoningEffort);
    } else if (provider?.reasoningEnabled && provider.reasoningEffort) {
      reasoningEffort = normalizeReasoningEffortForProtocol(protocolType, provider.reasoningEffort);
    } else {
      reasoningEffort = "none";
    }
  } else if (state.pendingReasoningByTab[hostTabId] != null) {
    reasoningEffort = normalizeReasoningEffortForProtocol(protocolType, state.pendingReasoningByTab[hostTabId]);
  } else if (isKnownNonReasoningModel(model)) {
    reasoningEffort = "none";
  } else {
    reasoningEffort = normalizeReasoningEffortForProtocol(protocolType, state.defaultReasoningEffort);
  }

  const fallbackPermissionMode = normalizeSessionPermissionMode(state.defaultPermissionMode);
  const permissionMode: SessionPermissionMode =
    conversationId != null
      ? isValidSessionPermissionMode(conv?.PermissionMode)
        ? conv.PermissionMode
        : fallbackPermissionMode
      : (state.pendingPermissionModeByTab?.[hostTabId] ?? fallbackPermissionMode);

  return {
    provider,
    providerId,
    model,
    protocolType,
    reasoningEffort,
    permissionMode,
  };
}

function createDefaultSidebarUiState(overrides?: Partial<SidebarTabUIState> | null): SidebarTabUIState {
  return {
    inputDraft: {
      content: overrides?.inputDraft?.content ?? "",
    },
    scrollTop: typeof overrides?.scrollTop === "number" ? overrides.scrollTop : 0,
    editTarget: overrides?.editTarget
      ? {
          conversationId: overrides.editTarget.conversationId,
          messageIndex: overrides.editTarget.messageIndex,
          draft: {
            content: overrides.editTarget.draft.content ?? "",
          },
        }
      : null,
  };
}

// 选项里 activate 明确为 false 才保留旧 active，否则把 active 切到新 tab。
function resolveNextActiveId(prevActive: string | null, candidate: string, activate: boolean | undefined): string {
  return activate === false && prevActive ? prevActive : candidate;
}

interface PendingConversationSelection {
  providerId?: number;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  permissionMode?: SessionPermissionMode;
}

// 统一的"如果 host 没 conversation 就新建一个"小助手：只负责 CreateConversation + 落库模型与思考等级 + try/catch。
// 更新 store 的工作交给 attach 回调——sendToTab 需要更新 workspace tab meta，
// sendFromSidebarTab 需要更新 sidebar tab + 预置 conversations/messages/streaming。
async function createConversationForEmptyHost(
  attach: (conv: conversation_entity.Conversation) => void,
  pending?: PendingConversationSelection
): Promise<number | null> {
  try {
    const conv = await CreateConversation();
    const state = useAIStore.getState();

    const pendingProviderId = pending?.providerId;
    const pendingModel = pending?.model?.trim() || "";
    const defaultChoice = resolveDefaultProviderModel(state.providers, state.lastSelectedModel);

    let targetProvider: ai.AIProviderInfo | undefined;
    let targetProviderId = 0;
    let targetModel = "";

    if (pendingProviderId != null) {
      const pendingProvider = state.providers.find((p) => p.id === pendingProviderId);
      if (pendingProvider) {
        targetProvider = pendingProvider;
        targetProviderId = pendingProvider.id;
        targetModel = pendingModel || resolveDefaultModelForProvider(pendingProvider);
      } else if (state.providers.length === 0) {
        targetProviderId = pendingProviderId;
        targetModel = pendingModel;
      }
    }

    if (targetProviderId === 0 && defaultChoice) {
      targetProvider = defaultChoice.provider;
      targetProviderId = defaultChoice.provider.id;
      targetModel = defaultChoice.model;
    }

    if (targetProviderId === 0) {
      targetProviderId = conv.ProviderID;
      targetProvider = state.providers.find((p) => p.id === targetProviderId);
      targetModel = pendingModel || (conv.Model?.trim() ?? "");
    }

    const originalProviderId = conv.ProviderID;
    const convModel = conv.Model?.trim() ?? "";
    const needsModelUpdate =
      targetProviderId > 0 &&
      (targetProviderId !== originalProviderId || (targetModel !== "" && targetModel !== convModel));

    // 会话创建时将目标供应商/模型（当前 tab 预选 > 上次选中默认 > 首个有效供应商首模型）落库，
    // 确保发给后端的默认模型与 AI 助手最后选择的模型一致。
    if (needsModelUpdate) {
      try {
        await SetConversationModel(conv.ID, targetProviderId, targetModel);
        conv.ProviderID = targetProviderId;
        if (targetModel || targetProviderId !== originalProviderId) {
          conv.Model = targetModel;
        }
        if (targetProvider?.type) conv.ProviderType = targetProvider.type;
      } catch {
        // 切换失败不阻断新会话创建：退回默认 Provider 即可，用户可再切一次。
      }
    }

    const finalProvider = state.providers.find((p) => p.id === conv.ProviderID) ?? targetProvider;
    const protocolType = finalProvider?.type || conv.ProviderType;
    const finalModel = conv.Model?.trim() || resolveDefaultModelForProvider(finalProvider);

    // 始终显式落库新会话的思考等级（默认 "none"），避免回退到老 Provider 上的旧思考配置。
    const targetEffort: ReasoningEffort =
      pending?.reasoningEffort != null
        ? normalizeReasoningEffortForProtocol(protocolType, pending.reasoningEffort)
        : isKnownNonReasoningModel(finalModel)
          ? "none"
          : normalizeReasoningEffortForProtocol(protocolType, state.defaultReasoningEffort);

    try {
      await SetConversationReasoningEffort(conv.ID, targetEffort);
      conv.ReasoningEffort = targetEffort;
    } catch {
      // 思考等级落库失败不阻断新会话创建。
    }

    if (pending?.permissionMode && pending.permissionMode !== conv.PermissionMode) {
      try {
        await SetConversationPermissionMode(conv.ID, pending.permissionMode);
        conv.PermissionMode = pending.permissionMode;
      } catch {
        // 权限模式落库失败不阻断新会话创建。
      }
    }

    attach(conv);
    return conv.ID;
  } catch {
    return null;
  }
}

// clearPendingTabSelection 清除某个 host tab 已消费的预选 Provider / 模型 / 思考等级 / 权限模式（会话创建或绑定后即失效）。
function clearPendingTabSelection(set: (partial: (state: AIState) => Partial<AIState>) => void, hostTabId: string) {
  set((state) => {
    const hasProvider = state.pendingProviderByTab[hostTabId] != null;
    const hasModel = state.pendingModelByTab[hostTabId] != null;
    const hasReasoning = state.pendingReasoningByTab[hostTabId] != null;
    const hasPermissionMode = state.pendingPermissionModeByTab[hostTabId] != null;
    if (!hasProvider && !hasModel && !hasReasoning && !hasPermissionMode) return {};
    const partial: Partial<AIState> = {};
    if (hasProvider) {
      const next = { ...state.pendingProviderByTab };
      delete next[hostTabId];
      partial.pendingProviderByTab = next;
    }
    if (hasModel) {
      const next = { ...state.pendingModelByTab };
      delete next[hostTabId];
      partial.pendingModelByTab = next;
    }
    if (hasReasoning) {
      const next = { ...state.pendingReasoningByTab };
      delete next[hostTabId];
      partial.pendingReasoningByTab = next;
    }
    if (hasPermissionMode) {
      const next = { ...state.pendingPermissionModeByTab };
      delete next[hostTabId];
      partial.pendingPermissionModeByTab = next;
    }
    return partial;
  });
}

function getDefaultSidebarTitle() {
  return i18n.t("ai.newConversation");
}

function createSidebarTabId() {
  return `sidebar-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createPendingQueueId() {
  const randomUUID = globalThis.crypto?.randomUUID?.bind(globalThis.crypto);
  if (randomUUID) return `queue-${randomUUID()}`;
  return `queue-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// 记录用户手动绑定或清除过绑定的未发送空白会话，切工作区标签时不再自动覆盖用户选择；
// 会话发送落库、关闭或用户显式点击「新对话」重关联时清理。
const manualBlankLinkTabs = new Set<string>();

type AutoLinkBinding = Pick<SidebarAITab, "linkedTabId" | "linkedAssetId" | "linkedAssetName" | "linkedAssetType">;

function resolveAutoLinkForActiveWorkspaceTab(
  existingSidebarTabs: readonly SidebarAITab[],
  targetTabId?: string
): AutoLinkBinding | null {
  const { tabs, activeTabId } = useTabStore.getState();
  if (!activeTabId) return null;
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  if (!activeTab) return null;
  const ref = tabToAssetRef(activeTab, useAssetStore.getState().assets);
  if (!ref) return null;
  // 已有其它侧栏会话显式开启「联动此 tab」时不抢占，保持用户主动固定的双向联动归属。
  if (
    existingSidebarTabs.some(
      (tab) => tab.id !== targetTabId && tab.linkedTabId === activeTab.id && tab.syncTab === true
    )
  ) {
    return null;
  }
  return {
    linkedTabId: activeTab.id,
    linkedAssetId: ref.assetId,
    linkedAssetName: ref.assetName,
    linkedAssetType: ref.assetType,
  };
}

// 1:1 独占让位：把 workspaceTabId 让给目标侧栏会话时，旧非联动会话保留其资产上下文，仅断开 tab 链。
function yieldNonSyncTabLink(
  tabs: readonly SidebarAITab[],
  workspaceTabId: string,
  exceptSidebarTabId?: string
): SidebarAITab[] {
  return tabs.map((tab) =>
    tab.id !== exceptSidebarTabId && tab.linkedTabId === workspaceTabId
      ? { ...tab, linkedTabId: null, syncTab: false }
      : tab
  );
}

function createSidebarTab(overrides?: Partial<SidebarAITab>): SidebarAITab {
  return {
    id: overrides?.id ?? createSidebarTabId(),
    conversationId: overrides?.conversationId ?? null,
    title: overrides?.title ?? getDefaultSidebarTitle(),
    createdAt: overrides?.createdAt ?? Date.now(),
    uiState: createDefaultSidebarUiState(overrides?.uiState),
    linkedTabId: typeof overrides?.linkedTabId === "string" ? overrides.linkedTabId : undefined,
    linkedAssetId: typeof overrides?.linkedAssetId === "number" ? overrides.linkedAssetId : undefined,
    linkedAssetName: overrides?.linkedAssetName,
    linkedAssetType: overrides?.linkedAssetType,
    syncTab: overrides?.syncTab,
  };
}

// localStorage 是不可信存储，回填草稿时把 <mention> 标签降级为内部纯文本，
// 防止用户或第三方篡改 storage 后伪造发送时的资产引用。
function sanitizeSidebarUiStateForPersistence(
  uiState: Partial<SidebarTabUIState> | null | undefined
): SidebarTabUIState | undefined {
  if (!uiState) return undefined;
  return createDefaultSidebarUiState({
    ...uiState,
    inputDraft: {
      content: stripMentionTags(uiState.inputDraft?.content ?? ""),
    },
    editTarget: uiState.editTarget
      ? {
          conversationId: uiState.editTarget.conversationId,
          messageIndex: uiState.editTarget.messageIndex,
          draft: {
            content: stripMentionTags(uiState.editTarget.draft.content ?? ""),
          },
        }
      : null,
  });
}

function sanitizeSidebarTab(raw: unknown): SidebarAITab | null {
  if (!raw || typeof raw !== "object") return null;
  const tab = raw as Partial<SidebarAITab>;
  if (typeof tab.id !== "string" || tab.id.length === 0) return null;
  const conversationId =
    typeof tab.conversationId === "number" && Number.isFinite(tab.conversationId) ? tab.conversationId : null;
  return createSidebarTab({
    id: tab.id,
    conversationId,
    title: typeof tab.title === "string" && tab.title.length > 0 ? tab.title : undefined,
    createdAt: typeof tab.createdAt === "number" && Number.isFinite(tab.createdAt) ? tab.createdAt : undefined,
    uiState: sanitizeSidebarUiStateForPersistence(tab.uiState),
    linkedTabId: typeof tab.linkedTabId === "string" ? tab.linkedTabId : undefined,
    linkedAssetId:
      typeof tab.linkedAssetId === "number" && Number.isFinite(tab.linkedAssetId) ? tab.linkedAssetId : undefined,
    linkedAssetName: typeof tab.linkedAssetName === "string" ? tab.linkedAssetName : undefined,
    linkedAssetType: typeof tab.linkedAssetType === "string" ? tab.linkedAssetType : undefined,
    syncTab: typeof tab.syncTab === "boolean" ? tab.syncTab : undefined,
  });
}

function clearLegacySidebarKeys() {
  localStorage.removeItem(LEGACY_SIDEBAR_CONVERSATION_KEY);
  localStorage.removeItem(LEGACY_SIDEBAR_INPUT_DRAFT_KEY);
  localStorage.removeItem(LEGACY_SIDEBAR_LAST_BOUND_KEY);
}

function persistSidebarTabs(tabs: SidebarAITab[], activeSidebarTabId: string | null) {
  if (tabs.length === 0) {
    localStorage.removeItem(SIDEBAR_TABS_STORAGE_KEY);
    localStorage.removeItem(SIDEBAR_ACTIVE_TAB_STORAGE_KEY);
    clearLegacySidebarKeys();
    return;
  }
  localStorage.setItem(
    SIDEBAR_TABS_STORAGE_KEY,
    JSON.stringify(
      tabs.map((tab) => ({
        ...tab,
        uiState: sanitizeSidebarUiStateForPersistence(tab.uiState),
      }))
    )
  );
  localStorage.setItem(SIDEBAR_ACTIVE_TAB_STORAGE_KEY, activeSidebarTabId ?? tabs[0].id);
  clearLegacySidebarKeys();
}

function loadInitialSidebarState() {
  const storedTabs = localStorage.getItem(SIDEBAR_TABS_STORAGE_KEY);
  const storedActive = localStorage.getItem(SIDEBAR_ACTIVE_TAB_STORAGE_KEY);
  if (storedTabs) {
    try {
      const parsed = JSON.parse(storedTabs);
      const tabs = Array.isArray(parsed)
        ? parsed.map(sanitizeSidebarTab).filter((tab): tab is SidebarAITab => !!tab)
        : [];
      const activeSidebarTabId = tabs.some((tab) => tab.id === storedActive) ? storedActive : (tabs[0]?.id ?? null);
      return {
        tabs,
        activeSidebarTabId,
        migratedLegacy: false,
      };
    } catch {
      // ignore invalid persisted data and fall back to sidebar state migration
    }
  }

  const legacyConversation = localStorage.getItem(LEGACY_SIDEBAR_CONVERSATION_KEY);
  const legacyLastBound = localStorage.getItem(LEGACY_SIDEBAR_LAST_BOUND_KEY);
  const legacyDraft = localStorage.getItem(LEGACY_SIDEBAR_INPUT_DRAFT_KEY) || "";
  const parsedConversationId = legacyConversation ? Number.parseInt(legacyConversation, 10) : Number.NaN;
  const conversationId = Number.isFinite(parsedConversationId) ? parsedConversationId : null;
  const hasLegacyState =
    legacyConversation !== null ||
    legacyLastBound !== null ||
    localStorage.getItem(LEGACY_SIDEBAR_INPUT_DRAFT_KEY) !== null;

  // 从单 sidebar key 平滑迁移到多 tab 模型：
  // 只要检测到任意旧 key，就恢复成一个初始侧边 tab，避免升级后直接丢上下文。
  if (!hasLegacyState) {
    return {
      tabs: [] as SidebarAITab[],
      activeSidebarTabId: null as string | null,
      migratedLegacy: false,
    };
  }

  const initialTab = createSidebarTab({
    conversationId,
    title: conversationId == null ? getDefaultSidebarTitle() : undefined,
    uiState: createDefaultSidebarUiState({
      inputDraft: {
        content: legacyDraft,
      },
    }),
  });

  return {
    tabs: [initialTab],
    activeSidebarTabId: initialTab.id,
    migratedLegacy: true,
  };
}

// 模块级 per-conversation 事件监听管理（不放 zustand，因为含函数引用）
const conversationListeners = new Map<number, { cancel: (() => void) | null; generation: number }>();
const conversationStopRequests = new Set<number>();
// 正在「立即插话」的会话 → 被点的排队消息 id 与这一轮是否已被停止。点击时登记；stopped 只打标记，
// 由随后的终态 done 取走并发出（cago 取消后仍会补发 done，在 stopped 时就续发会被 done 的 drainQueue
// 抢先把整队一起发出）。done 到达时未被停止 = 这一轮在停止生效前已自行结束，登记作废；error 同样作废。
const conversationInterjections = new Map<number, { queueId: string; stopped: boolean }>();
// 用户已请求停止、这一轮的终态事件还没到的会话（停止按钮、插话、关闭最后一个宿主、重放前停止都经
// requestStop）。此后到达的失败工具结果是被中断的工具（cago 先等工具因 ctx 取消报错返回，再发 stopped），
// 按已取消显示。终态事件或下一轮开始时清除。
const conversationUserStops = new Set<number>();

async function requestStop(convId: number) {
  conversationUserStops.add(convId);
  // 停止的这一轮收尾时，后端连同它已收下的排队消息一起丢弃（运行表里也立即没有这一轮）：队列此后
  // 只在前端，删除 / 清空 / 插话不再经后端，由终态后的 drainQueue 发出。
  holdQueueLocally(convId);
  try {
    await StopAIGeneration(convId);
  } catch (e) {
    conversationUserStops.delete(convId);
    throw e;
  }
}

const conversationRenameVersions = new Map<number, number>();
const conversationRenameInFlight = new Set<number>();
let conversationListBarrier = 0;
let conversationListRequestId = 0;
let latestAppliedConversationListRequestId = 0;

type ConversationListRequestToken = {
  requestId: number;
  barrier: number;
};

function getOrCreateConvListener(convId: number) {
  if (!conversationListeners.has(convId)) {
    conversationListeners.set(convId, { cancel: null, generation: 0 });
  }
  return conversationListeners.get(convId)!;
}

function cleanupConvListener(convId: number) {
  const listener = conversationListeners.get(convId);
  if (listener?.cancel) listener.cancel();
  conversationListeners.delete(convId);
  conversationStopRequests.delete(convId);
  conversationUserStops.delete(convId);
  cleanupStreamBuffer(convId);
}

function invalidateConvListenerForReplay(convId: number) {
  const listener = getOrCreateConvListener(convId);
  // 先 bump generation，再解绑旧订阅，避免停流后的迟到事件回写到新分支。
  listener.generation++;
  if (listener.cancel) {
    listener.cancel();
    listener.cancel = null;
  }
  cleanupStreamBuffer(convId);
}

// === 会话落盘：只写变化的尾部 ===
// 后端契约是「从 from 起替换」：删除 sort_order >= from 的行，再写入尾部。
// 每个会话记住上次成功落盘的逐条序列化结果，只发送第一个不同位置之后的消息。
// 同一会话同时只有一次保存在途：在途期间的新快照只保留最新一份，等在途结束后
// 再和已确认的落盘结果比较，这样尾部的起点永远对应数据库里的真实状态。
type ConversationPersistState = {
  // 上次成功落盘的逐条序列化结果；null 表示未知（首次保存从 0 全量覆盖）。
  persisted: string[] | null;
  pending: ai.ConversationDisplayMessage[] | null;
  draining: boolean;
  idle: Promise<void>;
};
const conversationPersistStates = new Map<number, ConversationPersistState>();

function getConversationPersistState(convId: number): ConversationPersistState {
  let state = conversationPersistStates.get(convId);
  if (!state) {
    state = { persisted: null, pending: null, draining: false, idle: Promise.resolve() };
    conversationPersistStates.set(convId, state);
  }
  return state;
}

function serializeDisplayMessages(msgs: ai.ConversationDisplayMessage[]): string[] {
  return msgs.map((m) => JSON.stringify(m));
}

// rememberLoadedConversation 在 store 采用了从数据库加载的消息后，把它记为「上次落盘」，
// 让加载后的第一次保存也只写尾部。有保存在途时由在途保存完成后更新记录。
function rememberLoadedConversation(convId: number, messages: ChatMessage[]) {
  if (useAIStore.getState().conversationMessages[convId] !== messages) return;
  const state = getConversationPersistState(convId);
  if (state.draining) return;
  state.persisted = serializeDisplayMessages(toDisplayMessages(messages));
}

async function drainConversationPersist(convId: number, state: ConversationPersistState) {
  while (state.pending) {
    const snapshot = state.pending;
    state.pending = null;
    const next = serializeDisplayMessages(snapshot);
    const prev = state.persisted;
    let from = 0;
    if (prev) {
      const common = Math.min(prev.length, next.length);
      while (from < common && prev[from] === next[from]) from++;
      if (from === next.length && next.length === prev.length) continue;
    }
    try {
      await SaveConversationMessages(convId, from, snapshot.slice(from));
      state.persisted = next;
    } catch (e) {
      // 不更新落盘记录：下次保存仍从这里重发。
      console.error(`保存会话 ${convId} 消息失败:`, e);
    }
  }
  state.draining = false;
}

// saveConversationMessages 把序列化好的快照排进该会话的保存队列，返回队列清空时 resolve 的 Promise。
function saveConversationMessages(convId: number, snapshot: ai.ConversationDisplayMessage[]): Promise<void> {
  const state = getConversationPersistState(convId);
  state.pending = snapshot;
  if (!state.draining) {
    state.draining = true;
    state.idle = drainConversationPersist(convId, state);
  }
  return state.idle;
}

// persistConversationSnapshot 将当前 conversation 的消息快照保存到持久化存储。
function persistConversationSnapshot(convId: number, includeStreaming = false): Promise<void> {
  const msgs = useAIStore.getState().conversationMessages[convId];
  if (!msgs) return Promise.resolve();
  return saveConversationMessages(convId, toDisplayMessages(msgs, includeStreaming));
}

// persistNow 立即落盘一次。
// 用于低频关键事件（用户发送、工具调用、审批、终态等）。
function persistNow(convId: number, includeStreaming = false) {
  persistConversationSnapshot(convId, includeStreaming);
}

// === 流式事件缓冲（性能优化：合并高频 content/thinking 事件，降低主线程刷新压力）===

const STREAM_FLUSH_INTERVAL_MS = 50;
type StreamBuffer = { content: string; thinking: string; timer: ReturnType<typeof setTimeout> | null };
const streamBuffers = new Map<number, StreamBuffer>();

function getOrCreateStreamBuffer(convId: number) {
  let buf = streamBuffers.get(convId);
  if (!buf) {
    buf = { content: "", thinking: "", timer: null };
    streamBuffers.set(convId, buf);
  }
  return buf;
}

function flushStreamBuffer(convId: number) {
  const buf = streamBuffers.get(convId);
  if (!buf) return;
  if (buf.timer !== null) {
    clearTimeout(buf.timer);
    buf.timer = null;
  }
  const cd = buf.content;
  const td = buf.thinking;
  buf.content = "";
  buf.thinking = "";
  if (!cd && !td) return;

  useAIStore.setState((state) => {
    const msgs = state.conversationMessages[convId];
    if (!msgs) return state;
    const updated = updateLastAssistant(msgs, (msg) => {
      let blocks = msg.blocks;
      let content = msg.content;
      if (td) {
        blocks = [...blocks];
        const last = blocks[blocks.length - 1];
        if (last && last.type === "thinking" && last.status === "running") {
          blocks[blocks.length - 1] = { ...last, content: last.content + td };
        } else {
          blocks.push({ type: "thinking" as const, content: td, status: "running" as const });
        }
      }
      if (cd) {
        blocks = appendText(blocks, cd);
        content += cd;
      }
      return { ...msg, content, blocks };
    });
    if (!updated) return state;

    return {
      conversationMessages: { ...state.conversationMessages, [convId]: updated },
    };
  });
}

function scheduleStreamBufferFlush(convId: number) {
  const buf = getOrCreateStreamBuffer(convId);
  if (buf.timer !== null) return;
  buf.timer = setTimeout(() => {
    const b = streamBuffers.get(convId);
    if (b) b.timer = null;
    flushStreamBuffer(convId);
  }, STREAM_FLUSH_INTERVAL_MS);
}

function cleanupStreamBuffer(convId: number) {
  const buf = streamBuffers.get(convId);
  if (buf?.timer != null) clearTimeout(buf.timer);
  streamBuffers.delete(convId);
}

// === 辅助函数 ===

function updateLastAssistant(msgs: ChatMessage[], updater: (msg: ChatMessage) => ChatMessage): ChatMessage[] | null {
  const lastIdx = msgs.length - 1;
  if (lastIdx < 0 || msgs[lastIdx].role !== "assistant") return null;
  const updated = [...msgs];
  updated[lastIdx] = updater(updated[lastIdx]);
  return updated;
}

function appendText(blocks: ContentBlock[], text: string): ContentBlock[] {
  const newBlocks = [...blocks];
  const last = newBlocks[newBlocks.length - 1];
  if (last && last.type === "text") {
    newBlocks[newBlocks.length - 1] = {
      ...last,
      content: last.content + text,
    };
  } else {
    newBlocks.push({ type: "text", content: text });
  }
  return newBlocks;
}

// 持久化 streaming 快照时需要归一化的中间态 → 终态。
// 应用异常退出后重启，这些 block 不会再收到后端事件来结束，保留 running/pending_confirm
// 会让 UI 上长期显示"运行中/待确认"的 spinner 而没有任何进展。统一归一化为 cancelled。
const STREAMING_SNAPSHOT_STATUS_OVERRIDES: Record<string, ContentBlock["status"]> = {
  running: "cancelled",
  pending_confirm: "cancelled",
};

function normalizeSnapshotStatus(status: ContentBlock["status"]): ContentBlock["status"] {
  if (!status) return status;
  return STREAMING_SNAPSHOT_STATUS_OVERRIDES[status] ?? status;
}

// materializeRetryStatusAsError 把 retry 进行中的 transient 状态物化成一个
// kind="interrupted" 的 ErrorBlock。在 includeStreaming=true 的落盘路径调用
// （关闭 tab / 切会话 / Wails OnBeforeClose 应用退出），保证下次打开仍能看到
// "重试中被中断"的错误线索，而不是只看到一段灰色 cancelled 文本。
//
// 没有 retryStatus 时原样返回，避免无意义的对象拷贝。
function materializeRetryStatusAsError(msg: ChatMessage): ChatMessage {
  if (!msg.retryStatus) return msg;
  const { kind, message } = classifyError(msg.retryStatus.cause, "interrupted");
  const errBlock: ContentBlock = {
    type: "error",
    content: message,
    errorKind: kind,
    errorDetail: msg.retryStatus.cause || "",
  };
  return {
    ...msg,
    blocks: [...msg.blocks, errBlock],
    retryStatus: undefined,
  };
}

// toDisplayContentBlock 把 store 的 ContentBlock 转成持久化 DTO，并递归携带嵌套
// agent child blocks。Wails 生成的 ContentBlock 构造器只拷贝已声明字段（models.ts 由
// make dev 重新生成后才声明 childBlocks），因此 childBlocks 在构造后附加；
// conversation_entity.SetBlocks 原样持久化嵌套块，不做脱敏。
function toDisplayContentBlock(b: ContentBlock, includeStreaming: boolean): conversation_entity.ContentBlock {
  const wb = new conversation_entity.ContentBlock({
    type: b.type,
    content: b.content,
    toolName: b.toolName,
    toolInput: b.toolInput,
    toolCallId: b.toolCallId,
    status: includeStreaming ? normalizeSnapshotStatus(b.status) : b.status,
    errorKind: b.errorKind,
    errorDetail: b.errorDetail,
    attachmentId: b.attachmentId,
    attachmentName: b.attachmentName,
    attachmentMime: b.attachmentMime,
    attachmentKind: b.attachmentKind,
    attachmentSize: b.attachmentSize,
  });
  if (b.childBlocks && b.childBlocks.length > 0) {
    (wb as unknown as { childBlocks: conversation_entity.ContentBlock[] }).childBlocks = b.childBlocks.map((c) =>
      toDisplayContentBlock(c, includeStreaming)
    );
  }
  return wb;
}

// fromDisplayContentBlock 把后端返回的 ContentBlock DTO 还原成 store 的 ContentBlock，
// 递归恢复嵌套 agent child blocks（该字段由后端序列化提供，models.ts 尚未声明）。
function fromDisplayContentBlock(b: conversation_entity.ContentBlock): ContentBlock {
  const children = (b as unknown as { childBlocks?: conversation_entity.ContentBlock[] }).childBlocks;
  const block: ContentBlock = {
    type: b.type as ContentBlock["type"],
    content: b.content,
    toolName: b.toolName,
    toolInput: b.toolInput,
    toolCallId: b.toolCallId, // #230: 还原 toolCallId 以便重载后仍能展开 tool_calls 历史
    status: b.status as ContentBlock["status"],
    errorKind: b.errorKind as ErrorKind | undefined,
    errorDetail: b.errorDetail,
    attachmentId: b.attachmentId,
    attachmentName: b.attachmentName,
    attachmentMime: b.attachmentMime,
    attachmentKind: b.attachmentKind as ChatAttachmentKind | undefined,
    attachmentSize: b.attachmentSize,
  };
  if (children && children.length > 0) {
    block.childBlocks = children.map((c) => fromDisplayContentBlock(c));
  }
  return block;
}

function toDisplayMessages(msgs: ChatMessage[], includeStreaming = false): ai.ConversationDisplayMessage[] {
  // includeStreaming=true 的路径都是"非自然终态落盘"（tab 关闭 / 切会话 / 应用退出），
  // 在这里把 retryStatus 物化为 interrupted ErrorBlock；其余路径 retryStatus 自动 omit
  // （ChatMessage 顶层字段不进入 ConversationDisplayMessage）。
  const prepared = includeStreaming ? msgs.map(materializeRetryStatusAsError) : msgs;
  return prepared
    .filter((m) => includeStreaming || !m.streaming)
    .map((m) => {
      const dm = new ai.ConversationDisplayMessage({
        role: m.role,
        content: m.content,
        tokenUsage: m.tokenUsage ? new conversation_entity.TokenUsage(m.tokenUsage) : undefined,
      });
      // blocks 在构造后覆盖：Wails 构造器的 convertValues 会把 childBlocks 丢掉，
      // 嵌套 agent 子块必须随 DTO 一起序列化，后端 SetBlocks 原样持久化。
      (dm as unknown as { blocks: conversation_entity.ContentBlock[] }).blocks = m.blocks.map((b) =>
        toDisplayContentBlock(b, includeStreaming)
      );
      return dm;
    });
}

function convertDisplayMessages(displayMsgs: ai.ConversationDisplayMessage[]): ChatMessage[] {
  return (displayMsgs || []).map((dm: ai.ConversationDisplayMessage) => ({
    id: crypto.randomUUID(),
    role: dm.role as "user" | "assistant" | "tool",
    content: dm.content,
    blocks: (dm.blocks || []).map((b) => fromDisplayContentBlock(b)),
    tokenUsage: dm.tokenUsage
      ? {
          inputTokens: dm.tokenUsage.inputTokens,
          outputTokens: dm.tokenUsage.outputTokens,
          cacheCreationTokens: dm.tokenUsage.cacheCreationTokens,
          cacheReadTokens: dm.tokenUsage.cacheReadTokens,
        }
      : undefined,
    streaming: false,
  }));
}

// 单次加载会话历史消息：仅当当前 store 尚未持有该 convId 的消息时才触发后端拉取。
// 侧边绑定 / localStorage 恢复走这条路径，避免侧边显示已有会话时"消息为空"的表现。
// 走 LoadConversationMessages（只读），不会修改后端 currentConversationID。
async function ensureConversationMessagesLoaded(convId: number) {
  if (useAIStore.getState().conversationMessages[convId] !== undefined) return;
  try {
    const displayMsgs = await LoadConversationMessages(convId);
    const messages = convertDisplayMessages(displayMsgs);
    useAIStore.setState((s) => ({
      conversationMessages:
        s.conversationMessages[convId] !== undefined
          ? s.conversationMessages
          : { ...s.conversationMessages, [convId]: messages },
      conversationStreaming: s.conversationStreaming[convId]
        ? s.conversationStreaming
        : { ...s.conversationStreaming, [convId]: { sending: false, pendingQueue: [] } },
    }));
    rememberLoadedConversation(convId, messages);
  } catch {
    // ignore — 保持原状态；下次再绑定时会重试
  }
}

// 与后端标题规范保持一致，避免本地乐观更新和持久化后的标题不一致。
const DEFAULT_CONVERSATION_TITLE = "新对话";
const CONVERSATION_TITLE_MAX_CHARS = 50;

// 编辑首条消息时要先得到最终标题，供前端和后端复用同一套裁剪规则。
function buildConversationTitle(content: string) {
  const trimmed = content.trim();
  if (!trimmed) return DEFAULT_CONVERSATION_TITLE;
  const chars = Array.from(trimmed);
  if (chars.length <= CONVERSATION_TITLE_MAX_CHARS) return trimmed;
  return chars.slice(0, CONVERSATION_TITLE_MAX_CHARS).join("");
}

function beginConversationRenameVersion(convId: number) {
  const nextVersion = (conversationRenameVersions.get(convId) || 0) + 1;
  conversationRenameVersions.set(convId, nextVersion);
  return nextVersion;
}

function isLatestConversationRename(convId: number, version: number) {
  return conversationRenameVersions.get(convId) === version;
}

function invalidateConversationListRequests() {
  conversationListBarrier += 1;
  return conversationListBarrier;
}

function beginConversationListRequest(): ConversationListRequestToken {
  conversationListRequestId += 1;
  return { requestId: conversationListRequestId, barrier: conversationListBarrier };
}

function canApplyConversationListRequest(request: ConversationListRequestToken) {
  if (request.barrier !== conversationListBarrier) {
    return false;
  }
  return request.requestId >= latestAppliedConversationListRequestId;
}

function markConversationListRequestApplied(request: ConversationListRequestToken) {
  latestAppliedConversationListRequestId = request.requestId;
}

function applyConversationListSnapshot(convs: conversation_entity.Conversation[]) {
  useAIStore.setState({ conversations: convs || [] });
  useAIStore.getState().validateSidebarTabs();
  const sidebarConversationIds = Array.from(
    new Set(
      useAIStore
        .getState()
        .sidebarTabs.map((tab) => tab.conversationId)
        .filter((convId): convId is number => convId != null)
    )
  );
  for (const convId of sidebarConversationIds) {
    void ensureConversationMessagesLoaded(convId);
  }
}

// 先同步当前内存里的会话列表和标签页标题，避免用户编辑后侧栏仍短暂显示旧标题。
function syncConversationTitleLocally(convId: number, title: string) {
  useAIStore.setState((state) => ({
    conversations: state.conversations.map((conv) => (conv.ID === convId ? { ...conv, Title: title } : conv)),
    sidebarTabs: state.sidebarTabs.map((tab) => (tab.conversationId === convId ? { ...tab, title } : tab)),
  }));

  const tabStore = useTabStore.getState();
  for (const tab of tabStore.tabs) {
    if (tab.type !== "ai") continue;
    const meta = tab.meta as AITabMeta;
    if (meta.conversationId !== convId) continue;
    tabStore.updateTab(tab.id, {
      label: title,
      meta: { ...meta, title },
    });
  }
}

function getConversationTitleFallback(convId: number) {
  const sidebarTabTitle = useAIStore.getState().sidebarTabs.find((tab) => tab.conversationId === convId)?.title;
  if (sidebarTabTitle) return sidebarTabTitle;

  const tab = useTabStore
    .getState()
    .tabs.find((item) => item.type === "ai" && (item.meta as AITabMeta).conversationId === convId);
  if (!tab) return DEFAULT_CONVERSATION_TITLE;
  const meta = tab.meta as AITabMeta;
  return meta.title || tab.label || DEFAULT_CONVERSATION_TITLE;
}

function shouldAutoRenameAfterFirstTurnEdit(convId: number, previousFirstUserContent: string) {
  const currentTitle =
    useAIStore.getState().conversations.find((conv) => conv.ID === convId)?.Title ??
    getConversationTitleFallback(convId);
  return currentTitle === buildConversationTitle(previousFirstUserContent);
}

async function refreshConversationListAfterRename(convId: number, renameVersion: number) {
  try {
    const refreshRequest = beginConversationListRequest();
    const convs = await ListConversations();
    if (!isLatestConversationRename(convId, renameVersion)) {
      return;
    }
    if (!canApplyConversationListRequest(refreshRequest)) {
      return;
    }
    if (!Array.isArray(convs)) {
      return;
    }
    markConversationListRequestApplied(refreshRequest);
    applyConversationListSnapshot(convs || []);
  } catch (refreshError) {
    if (isLatestConversationRename(convId, renameVersion)) {
      console.warn("刷新会话列表失败，保留本地重命名结果:", refreshError);
    }
  }
}

async function renameConversationInternal(
  convId: number,
  title: string,
  options: { waitForListRefresh?: boolean } = {}
) {
  const normalizedTitle = buildConversationTitle(title);
  const previousTitle = useAIStore.getState().conversations.find((conv) => conv.ID === convId)?.Title;
  const rollbackTitle = previousTitle ?? getConversationTitleFallback(convId);
  if (previousTitle === normalizedTitle) {
    return true;
  }
  if (conversationRenameInFlight.has(convId)) {
    return false;
  }
  conversationRenameInFlight.add(convId);
  const renameVersion = beginConversationRenameVersion(convId);

  // 显式重命名先做本地乐观更新，避免历史列表 / 上下文条 / 已打开宿主短暂显示旧标题。
  invalidateConversationListRequests();
  syncConversationTitleLocally(convId, normalizedTitle);

  try {
    await UpdateConversationTitle(convId, normalizedTitle);
    if (!isLatestConversationRename(convId, renameVersion)) {
      return true;
    }
    const refreshPromise = refreshConversationListAfterRename(convId, renameVersion);
    if (options.waitForListRefresh === false) {
      void refreshPromise;
      return true;
    }
    await refreshPromise;
    return true;
  } catch (error) {
    if (isLatestConversationRename(convId, renameVersion)) {
      syncConversationTitleLocally(convId, rollbackTitle);
      console.error("重命名会话失败:", error);
    }
    return false;
  } finally {
    conversationRenameInFlight.delete(convId);
  }
}

function visitBlockStatuses(blocks: ContentBlock[] | undefined, visitor: (status: ContentBlock["status"]) => boolean) {
  for (const block of blocks || []) {
    if (visitor(block.status)) return true;
    if (visitBlockStatuses(block.childBlocks, visitor)) return true;
  }
  return false;
}

/** 所有处于等待审批状态的会话 id（含未在侧栏打开的会话）。返回基本类型数组，可配合 useShallow 订阅。 */
export function selectWaitingApprovalConversationIds(state: {
  conversationMessages: Record<number, unknown>;
}): number[] {
  return Object.keys(state.conversationMessages)
    .map(Number)
    .filter((id) => getConversationStatus(id) === "waiting_approval");
}

/** 会话标题：会话列表优先，其次侧栏/标签页标题。 */
export function getConversationDisplayTitle(convId: number): string {
  return (
    useAIStore.getState().conversations.find((c) => c.ID === convId)?.Title || getConversationTitleFallback(convId)
  );
}

function getConversationStatus(convId: number | null): SidebarTabStatus {
  if (convId == null) return null;
  const state = useAIStore.getState();
  const messages = state.conversationMessages[convId] || [];
  const streaming = state.conversationStreaming[convId] || { sending: false, pendingQueue: [] };
  let lastAssistantMessage: (typeof messages)[number] | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === "assistant") {
      lastAssistantMessage = message;
      break;
    }
  }
  if (!lastAssistantMessage && messages.length === 0) return null;

  if (visitBlockStatuses(lastAssistantMessage?.blocks, (status) => status === "pending_confirm")) {
    return "waiting_approval";
  }
  if (visitBlockStatuses(lastAssistantMessage?.blocks, (status) => status === "error")) {
    return "error";
  }
  if (
    streaming.sending ||
    !!lastAssistantMessage?.streaming ||
    visitBlockStatuses(lastAssistantMessage?.blocks, (status) => status === "running")
  ) {
    return "running";
  }
  return messages.length > 0 ? "done" : null;
}

function getConversationHostCount(convId: number, options?: { ignoreSidebarTabId?: string; ignoreMainTabId?: string }) {
  const sidebarHostCount = useAIStore
    .getState()
    .sidebarTabs.filter((tab) => tab.id !== options?.ignoreSidebarTabId && tab.conversationId === convId).length;
  const mainTabHostCount = useTabStore
    .getState()
    .tabs.filter(
      (tab) =>
        tab.id !== options?.ignoreMainTabId && tab.type === "ai" && (tab.meta as AITabMeta).conversationId === convId
    ).length;
  return sidebarHostCount + mainTabHostCount;
}

function hasConversationHosts(convId: number, options?: { ignoreSidebarTabId?: string; ignoreMainTabId?: string }) {
  return getConversationHostCount(convId, options) > 0;
}

function cleanupConversationIfUnused(
  convId: number,
  options?: { ignoreSidebarTabId?: string; ignoreMainTabId?: string }
) {
  if (hasConversationHosts(convId, options)) {
    conversationStopRequests.delete(convId);
    return;
  }

  const streaming = useAIStore.getState().conversationStreaming[convId] || { sending: false, pendingQueue: [] };
  if (streaming.sending) {
    // 最后一个宿主关闭/改绑时，不能立刻解绑 listener；
    // 否则 stop/done 等迟到事件会丢失，最后一段响应和终态快照也无法落盘。
    if (!conversationStopRequests.has(convId)) {
      conversationStopRequests.add(convId);
      requestStop(convId).catch(() => {
        conversationStopRequests.delete(convId);
      });
    }
    return;
  }

  cleanupConvListener(convId);
}

// 所有“首条消息决定标题”的场景都走同一条同步链路，避免首次发送和编辑重发出现两套规则。
async function updateConversationTitleForMessage(convId: number, content: string) {
  await renameConversationInternal(convId, content, { waitForListRefresh: false });
}

function shouldSyncConversationTitleBeforeSend(convId: number, content: string) {
  if (!content.trim()) return false;
  const streaming = useAIStore.getState().conversationStreaming[convId] || { sending: false, pendingQueue: [] };
  if (streaming.sending) return false;
  const messages = useAIStore.getState().conversationMessages[convId] || [];
  return messages.length === 0;
}

// === 模块级 conversation 操作（被 sendToTab / sendFromSidebar / regenerate 等共用）===

function updateConversation(
  convId: number,
  updates: { messages?: ChatMessage[]; sending?: boolean; pendingQueue?: PendingQueueItem[] }
) {
  useAIStore.setState((state) => {
    const newConvMessages =
      updates.messages !== undefined
        ? { ...state.conversationMessages, [convId]: updates.messages }
        : state.conversationMessages;

    const currentStreaming = state.conversationStreaming[convId] || { sending: false, pendingQueue: [] };
    const newConvStreaming =
      updates.sending !== undefined || updates.pendingQueue !== undefined
        ? {
            ...state.conversationStreaming,
            [convId]: {
              sending: updates.sending ?? currentStreaming.sending,
              pendingQueue: updates.pendingQueue ?? currentStreaming.pendingQueue,
            },
          }
        : state.conversationStreaming;

    return {
      conversationMessages: newConvMessages,
      conversationStreaming: newConvStreaming,
    };
  });
}

// 记录排队消息是否只在前端（后端拒收），见 PendingQueueItem.heldLocally。
function setQueuedHeldLocally(convId: number, queueId: string, heldLocally: boolean) {
  const current = useAIStore.getState().conversationStreaming[convId];
  if (!current?.pendingQueue.some((item) => item.id === queueId)) return;
  updateConversation(convId, {
    pendingQueue: current.pendingQueue.map((item) =>
      item.id === queueId ? { ...item, heldLocally: heldLocally || undefined } : item
    ),
  });
}

function holdQueueLocally(convId: number) {
  const current = useAIStore.getState().conversationStreaming[convId];
  if (!current?.pendingQueue.some((item) => !item.heldLocally)) return;
  updateConversation(convId, {
    pendingQueue: current.pendingQueue.map((item) => ({ ...item, heldLocally: true })),
  });
}

function drainQueue(convId: number) {
  const streaming = useAIStore.getState().conversationStreaming[convId];
  if (!streaming || streaming.pendingQueue.length === 0) return;
  if (!hasConversationHosts(convId)) return;

  const queue = [...streaming.pendingQueue];
  updateConversation(convId, { pendingQueue: [] });

  // 将队列中所有消息作为独立 user message 追加
  const currentMsgs = useAIStore.getState().conversationMessages[convId] || [];
  const newMsgs = [...currentMsgs];
  for (const item of queue) {
    newMsgs.push({
      id: crypto.randomUUID(),
      role: "user" as const,
      content: item.text,
      blocks: (item.attachments ?? []).map((att) => attachmentToContentBlock(att) as ContentBlock),
      streaming: false,
    });
  }
  updateConversation(convId, { messages: newMsgs });

  // 触发新一轮发送（空内容表示使用已有消息）
  setTimeout(() => {
    _sendForConversation(convId, "").catch(() => {});
  }, 0);
}

// 插话中断后的续发：只把被点的那条作为新一轮发出；其余排队消息在新一轮开始后重新交给后端排队
// （cago 取消时已丢弃它们，前端队列里的条目一直保留显示）。
async function sendInterjection(convId: number, queueId: string) {
  const streaming = useAIStore.getState().conversationStreaming[convId];
  const item = streaming?.pendingQueue.find((queued) => queued.id === queueId);
  if (!streaming || !item) {
    drainQueue(convId);
    return;
  }
  const rest = streaming.pendingQueue.filter((queued) => queued.id !== queueId);
  updateConversation(convId, { pendingQueue: rest });

  await _sendForConversation(convId, item.text, item.attachments);
  for (const queued of rest) {
    // 新一轮若已结束，drainQueue 已把它们发出并清出队列——只重排仍留在队列里的条目，避免重复发送。
    const current = useAIStore.getState().conversationStreaming[convId];
    if (!current?.sending || !current.pendingQueue.some((q) => q.id === queued.id)) continue;
    // 带附件的排队项无法走纯文本 Steer，保持在前端队列待本轮结束后 drainQueue 发出。
    if (queued.attachments && queued.attachments.length > 0) {
      setQueuedHeldLocally(convId, queued.id, true);
      continue;
    }
    // 失败（运行器恰好结束）时条目仍留在前端队列里，由这一轮的终态 drainQueue 发出。
    await QueueAIMessage(convId, queued.id, queued.text).then(
      () => setQueuedHeldLocally(convId, queued.id, false),
      () => setQueuedHeldLocally(convId, queued.id, true)
    );
  }
}

// replay 前先让旧 listener 和 pending queue 失效，避免 stop 产生的迟到事件回放到新分支。
function prepareConversationForReplay(convId: number) {
  conversationStopRequests.delete(convId);
  conversationInterjections.delete(convId);
  invalidateConvListenerForReplay(convId);
  updateConversation(convId, { sending: false, pendingQueue: [] });
}

// 先把会话消息截断到编辑点之前，再以统一发送链路重建 assistant 占位消息。
function resetConversationForReplay(convId: number, messages: ChatMessage[]) {
  updateConversation(convId, { messages, sending: false, pendingQueue: [] });
}

// 把“编辑并重发”和“重新生成”统一到一条 replay 流程里，避免两套截断逻辑继续分叉。
async function replayConversation(
  convId: number,
  nextMessages: ChatMessage[],
  content: string,
  attachments?: ChatAttachment[]
) {
  const streaming = useAIStore.getState().conversationStreaming[convId] || { sending: false, pendingQueue: [] };
  prepareConversationForReplay(convId);
  if (streaming.sending) {
    await useAIStore.getState().stopConversation(convId);
  }

  resetConversationForReplay(convId, nextMessages);

  if (content.trim() || (attachments && attachments.length > 0)) {
    await _sendForConversation(convId, content, attachments);
    return;
  }

  if (nextMessages.length === 0) return;
  await _sendForConversation(convId, "");
}

// 清掉 lastAssistant 上的 retryStatus —— 任何非 retry 事件到达都意味着"流恢复"了
// （要么是 cago handleRetry 后 ChatStream 重新出 delta，要么是 EventError/stopped/done 终止）。
// 没有 retryStatus 时不触发额外 setState，避免高频事件产生空 update。
function clearRetryStatusOnLastAssistant(convId: number) {
  const msgs = useAIStore.getState().conversationMessages[convId];
  if (!msgs || msgs.length === 0) return;
  const lastIdx = msgs.length - 1;
  const last = msgs[lastIdx];
  if (last.role !== "assistant" || !last.retryStatus) return;
  const updated = [...msgs];
  updated[lastIdx] = { ...last, retryStatus: undefined };
  updateConversation(convId, { messages: updated });
}

// 事件处理：核心流式状态机，完全基于 convId
function handleStreamEvent(convId: number, event: StreamEventData) {
  const currentMsgs = useAIStore.getState().conversationMessages[convId] || [];
  if (!currentMsgs) return;

  // 任何非 retry 事件都视为"流恢复"，立即清掉 lastAssistant 上的 retryStatus。
  // 重试成功后下一帧 content/thinking 一到就把 RetryBanner 关掉，无须 UI 自行判定。
  if (event.type !== "retry") {
    clearRetryStatusOnLastAssistant(convId);
  }

  // 高频事件缓冲：content/thinking 通过固定时间窗合并，避免每帧重解析 Markdown 抢占输入。
  if (event.type === "content" || event.type === "thinking") {
    const buf = getOrCreateStreamBuffer(convId);
    if (event.type === "content") {
      buf.content += event.content || "";
    } else {
      buf.thinking += event.content || "";
    }
    scheduleStreamBufferFlush(convId);
    return;
  }

  // 非流式事件：先刷新缓冲区保证顺序，再处理
  flushStreamBuffer(convId);
  const msgs = useAIStore.getState().conversationMessages[convId] || currentMsgs;

  switch (event.type) {
    case "usage": {
      if (!event.usage) break;
      const delta = event.usage;
      const updated = updateLastAssistant(msgs, (msg) => {
        const prev = msg.tokenUsage || {};
        const merged: TokenUsage = {
          inputTokens: (prev.inputTokens || 0) + (delta.input_tokens || 0),
          outputTokens: (prev.outputTokens || 0) + (delta.output_tokens || 0),
          cacheCreationTokens: (prev.cacheCreationTokens || 0) + (delta.cache_creation_tokens || 0),
          cacheReadTokens: (prev.cacheReadTokens || 0) + (delta.cache_read_tokens || 0),
        };
        return { ...msg, tokenUsage: merged };
      });
      if (updated) {
        updateConversation(convId, { messages: updated });
      }
      break;
    }

    case "agent_start": {
      const updated = updateLastAssistant(msgs, (msg) => ({
        ...msg,
        blocks: [
          ...msg.blocks,
          {
            type: "agent" as const,
            content: "",
            agentRole: event.agent_role || "",
            agentTask: event.agent_task || "",
            status: "running" as const,
            childBlocks: [],
          },
        ],
      }));
      if (updated) {
        updateConversation(convId, { messages: updated });
        persistNow(convId, true);
      }
      break;
    }

    case "agent_end": {
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = [...msg.blocks];
        for (let i = newBlocks.length - 1; i >= 0; i--) {
          if (newBlocks[i].type === "agent" && newBlocks[i].status === "running") {
            newBlocks[i] = { ...newBlocks[i], content: event.content || "", status: "completed" };
            break;
          }
        }
        return { ...msg, blocks: newBlocks };
      });
      if (updated) {
        updateConversation(convId, { messages: updated });
        persistNow(convId, true);
      }
      break;
    }

    case "tool_start": {
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = [...msg.blocks];
        const toolBlock: ContentBlock = {
          type: "tool" as const,
          content: "",
          toolName: event.tool_name || "Tool",
          toolInput: event.tool_input || "",
          toolCallId: event.tool_call_id,
          status: "running" as const,
        };

        // 如果有 running 的 agent 块，嵌套到 childBlocks
        let agentIdx = -1;
        for (let i = newBlocks.length - 1; i >= 0; i--) {
          if (newBlocks[i].type === "agent" && newBlocks[i].status === "running") {
            agentIdx = i;
            break;
          }
        }
        if (agentIdx !== -1) {
          const agentBlock = { ...newBlocks[agentIdx] };
          agentBlock.childBlocks = [...(agentBlock.childBlocks || []), toolBlock];
          newBlocks[agentIdx] = agentBlock;
        } else {
          newBlocks.push(toolBlock);
        }

        return { ...msg, blocks: newBlocks };
      });
      if (updated) {
        updateConversation(convId, { messages: updated });
        persistNow(convId, true);
      }
      break;
    }

    case "tool_result": {
      const resultStatus: ContentBlock["status"] = event.is_error
        ? conversationUserStops.has(convId)
          ? "cancelled"
          : "error"
        : "completed";
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = [...msg.blocks];

        // 先检查是否在 running 的 agent 块内
        let agentIdx = -1;
        for (let i = newBlocks.length - 1; i >= 0; i--) {
          if (newBlocks[i].type === "agent" && newBlocks[i].status === "running") {
            agentIdx = i;
            break;
          }
        }
        // 匹配优先级：toolCallId 精确匹配 > toolName + running > 任意 running
        const findToolMatch = (arr: ContentBlock[]): number => {
          if (event.tool_call_id) {
            for (let i = arr.length - 1; i >= 0; i--) {
              if (arr[i].type === "tool" && arr[i].toolCallId === event.tool_call_id) return i;
            }
          }
          for (let i = arr.length - 1; i >= 0; i--) {
            const b = arr[i];
            if (b.type === "tool" && b.status === "running" && b.toolName === event.tool_name) return i;
          }
          for (let i = arr.length - 1; i >= 0; i--) {
            if (arr[i].type === "tool" && arr[i].status === "running") return i;
          }
          return -1;
        };

        if (agentIdx !== -1 && newBlocks[agentIdx].childBlocks) {
          const agentBlock = { ...newBlocks[agentIdx] };
          const children = [...(agentBlock.childBlocks || [])];
          const matchIdx = findToolMatch(children);
          if (matchIdx !== -1) {
            children[matchIdx] = { ...children[matchIdx], content: event.content || "", status: resultStatus };
            agentBlock.childBlocks = children;
            newBlocks[agentIdx] = agentBlock;
            return { ...msg, blocks: newBlocks };
          }
        }

        // 顶层工具块匹配
        const matchIdx = findToolMatch(newBlocks);
        if (matchIdx !== -1) {
          newBlocks[matchIdx] = { ...newBlocks[matchIdx], content: event.content || "", status: resultStatus };
        }
        return { ...msg, blocks: newBlocks };
      });
      if (updated) {
        updateConversation(convId, { messages: updated });
        persistNow(convId, true);
      }
      break;
    }

    case "approval_request": {
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = [...msg.blocks];
        newBlocks.push({
          type: "approval" as const,
          content: "",
          status: "pending_confirm" as const,
          confirmId: event.confirm_id,
          agentRole: event.agent_role,
          approvalKind: event.kind,
          approvalItems: event.items,
          approvalDescription: event.description,
          approvalSessionId: event.session_id,
          approvalToolName: event.tool_name,
          approvalPatterns: event.patterns,
        });
        return { ...msg, blocks: newBlocks };
      });
      if (updated) {
        updateConversation(convId, { messages: updated });
        persistNow(convId, true);
      }

      if (document.hidden) {
        try {
          new Notification("OpsKat", {
            body: i18n.t("ai.notificationPermissionNeeded"),
            tag: `confirm-${event.confirm_id}`,
          });
        } catch {
          // 通知权限未授予，忽略
        }
      }
      break;
    }

    case "approval_result": {
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = msg.blocks.map((b) =>
          b.confirmId === event.confirm_id && b.status === "pending_confirm"
            ? { ...b, status: event.content === "deny" ? ("error" as const) : ("running" as const) }
            : b
        );
        return { ...msg, blocks: newBlocks };
      });
      if (updated) {
        updateConversation(convId, { messages: updated });
        persistNow(convId, true);
      }
      break;
    }

    case "thinking_done": {
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = msg.blocks.map((b) =>
          b.type === "thinking" && b.status === "running" ? { ...b, status: "completed" as const } : b
        );
        return { ...msg, blocks: newBlocks };
      });
      if (updated) {
        updateConversation(convId, { messages: updated });
        persistNow(convId, true);
      }
      break;
    }

    case "queue_consumed": {
      // 后端在工具调用间隙消费了一条排队消息
      // 结束当前 assistant 消息，插入 user 消息（含内联 <mention> XML），开启新 assistant 流
      //
      // 注意：cago 一次 drainSteer 可能批量消费多条 Steer，连续 emit N 个
      // queue_consumed 事件——LLM 此时还没开始新一轮，前一个新开的 assistant
      // 气泡是空壳。若直接续 streaming:false 留下，UI 会出现 N-1 个空气泡。
      // 因此遇到"前一个 assistant 没有任何内容"时直接丢弃它再插 user + 新流。
      const curQueue = useAIStore.getState().conversationStreaming[convId]?.pendingQueue || [];
      let nextMsgs = [...msgs];
      const lastIdx = nextMsgs.length - 1;
      if (lastIdx >= 0 && nextMsgs[lastIdx].role === "assistant") {
        const last = nextMsgs[lastIdx];
        const isEmpty = !last.content && (!last.blocks || last.blocks.length === 0);
        if (isEmpty) {
          nextMsgs = nextMsgs.slice(0, lastIdx);
        } else {
          nextMsgs[lastIdx] = { ...last, streaming: false };
        }
      }
      nextMsgs.push({
        id: crypto.randomUUID(),
        role: "user" as const,
        content: event.content || "",
        blocks: [],
        streaming: false,
      });
      nextMsgs.push({
        id: crypto.randomUUID(),
        role: "assistant" as const,
        content: "",
        blocks: [],
        streaming: true,
      });
      const newQueue = event.queue_id
        ? curQueue.filter((item) => item.id !== event.queue_id)
        : curQueue.length > 0
          ? curQueue.slice(1)
          : [];
      updateConversation(convId, { messages: nextMsgs, pendingQueue: newQueue });
      // 排队消息被消费（插入新 user + 开启新 assistant）属于低频关键事件，立即落盘。
      persistNow(convId, true);
      break;
    }

    case "stopped": {
      cleanupStreamBuffer(convId);
      conversationUserStops.delete(convId);
      const interjection = conversationInterjections.get(convId);
      if (interjection) interjection.stopped = true;
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = msg.blocks.map((b) => {
          if (b.type === "tool" && b.status === "running") {
            return { ...b, status: "cancelled" as const };
          }
          if (b.type === "thinking" && b.status === "running") {
            return { ...b, status: "completed" as const };
          }
          if (b.type === "agent" && b.status === "running") {
            return {
              ...b,
              status: "cancelled" as const,
              childBlocks: b.childBlocks?.map((c) =>
                c.status === "running" ? { ...c, status: "cancelled" as const } : c
              ),
            };
          }
          return b;
        });
        if (interjection) newBlocks.push({ type: "interjected", content: "" });
        return { ...msg, blocks: newBlocks, streaming: false };
      });
      if (updated) {
        updateConversation(convId, { messages: updated, sending: false });
      } else {
        updateConversation(convId, { sending: false });
      }

      // 终态立即落盘
      persistConversationSnapshot(convId);
      useAIStore.getState().fetchConversations();

      // 排队消息（含插话）一律等这一轮随后的 done 再发出（cago 取消与后端停止宽限兜底都保证
      // stopped 之后跟 done）：新一轮与这一轮共用事件名，若在这里就开始新一轮，这一轮的 done
      // 会落到新一轮上，把它误判为已结束。
      if (!hasConversationHosts(convId)) {
        conversationInterjections.delete(convId);
        cleanupConversationIfUnused(convId);
      }
      break;
    }

    case "retry": {
      // Attempt 序号放在 content 字段（后端 strconv.Itoa）；解析失败时退化为 0，
      // RetryBanner 仍能显示 "正在重试..." 文案。
      const attempt = parseInt(event.content || "0", 10) || 0;
      const updated = updateLastAssistant(msgs, (msg) => ({
        ...msg,
        retryStatus: {
          attempt,
          delayMs: event.retryDelayMs ?? 0,
          startedAt: Date.now(),
          cause: event.error,
        },
      }));
      if (updated) updateConversation(convId, { messages: updated });
      break;
    }

    case "done": {
      cleanupStreamBuffer(convId);
      conversationUserStops.delete(convId);
      // 插话已停止这一轮 → 只续发被点的那条；未停止 = 这一轮在停止生效前已自行结束，
      // 被点的消息还在队列里，随下面的 drainQueue 发出。
      const interjection = conversationInterjections.get(convId);
      conversationInterjections.delete(convId);
      const updated = updateLastAssistant(msgs, (msg) => {
        const newBlocks = msg.blocks.map((b) =>
          b.type === "tool" && (b.status === "running" || b.status === "pending_confirm")
            ? { ...b, status: "completed" as const }
            : b
        );
        return { ...msg, blocks: newBlocks, streaming: false };
      });
      if (updated) {
        updateConversation(convId, { messages: updated, sending: false });
      } else {
        updateConversation(convId, { sending: false });
      }

      // 终态立即落盘，保证标题刷新前后都能恢复到完整会话内容。
      persistConversationSnapshot(convId);
      // Refresh conversations (title may have updated); sync any open tab bound to this conv.
      useAIStore
        .getState()
        .fetchConversations()
        .then(() => {
          const convs = useAIStore.getState().conversations;
          const currentTab = useTabStore
            .getState()
            .tabs.find((t) => t.type === "ai" && (t.meta as AITabMeta).conversationId === convId);
          if (currentTab) {
            const meta = currentTab.meta as AITabMeta;
            const conv = convs.find((c) => c.ID === convId);
            if (conv && conv.Title !== currentTab.label) {
              useTabStore.getState().updateTab(currentTab.id, {
                label: conv.Title,
                meta: { ...meta, title: conv.Title },
              });
            }
          }
        });

      if (hasConversationHosts(convId)) {
        if (interjection?.stopped) {
          setTimeout(() => {
            void sendInterjection(convId, interjection.queueId);
          }, 0);
        } else {
          drainQueue(convId);
        }
      } else {
        cleanupConversationIfUnused(convId);
      }
      break;
    }

    case "error": {
      cleanupStreamBuffer(convId);
      conversationUserStops.delete(convId);
      conversationInterjections.delete(convId);
      const { kind, message } = classifyError(event.error);
      const errBlock: ContentBlock = {
        type: "error",
        content: message,
        errorKind: kind,
        errorDetail: event.error || "",
      };
      const updated = updateLastAssistant(msgs, (msg) => ({
        ...msg,
        blocks: [...msg.blocks, errBlock],
        streaming: false,
      }));
      if (updated) {
        updateConversation(convId, { messages: updated, sending: false });
      } else {
        updateConversation(convId, { sending: false });
      }

      // 错误态同样需要落盘，否则强制重启后会丢掉最后一次失败上下文。
      persistConversationSnapshot(convId, true);
      cleanupConversationIfUnused(convId);
      break;
    }
  }
}

// 把前端塌缩的 ChatMessage 还原成 OpenAI/Anthropic 标准的多条 LLM 消息：
//   - 一次 user turn 对应一条 ChatMessage(assistant)，blocks 顺序为
//     thinking_n -> tool_n(含 input/result) -> ... -> text(最终回复)
//   - 展开后变成：assistant(thinking? + tool_calls) + tool(result) + ... + assistant(text)
//   - 前置约束：tool block 必须带 toolCallId 才能展开；缺失的（旧数据）直接忽略 tool 块，回退到塌缩
//
// 所有支持工具调用的 provider 都需要看到上一 turn 的 tool_calls 与结果，否则模型跨 turn
// 看不到自己曾经调过工具，长对话里会被自身"直接作答"的历史带偏、编造工具结果（issue #230）。
// 因此 tool 结构无条件展开；而 reasoning_content/thinking 仅在 includeThinking=true 时回放
// ——只有 DeepSeek thinking 模式强制要求"带 tool_calls 的 assistant 必须回传 reasoning_content"，
// 其它 provider 不需要，且 Anthropic 会因缺 signature 拒绝未签名的 thinking，故默认不回放。
function expandToAPIMessages(messages: ChatMessage[], includeThinking: boolean): runner.Message[] {
  const out: runner.Message[] = [];
  for (const m of messages) {
    if (m.role !== "assistant") {
      const attachments = extractAttachmentsFromBlocks(m.blocks).map(
        (att) =>
          new runner.Attachment({
            id: att.id,
            name: att.name,
            mimeType: att.mimeType,
            kind: att.kind,
            size: att.size,
          })
      );
      out.push(
        new runner.Message({
          role: m.role,
          content: m.content,
          attachments: attachments.length > 0 ? attachments : undefined,
        })
      );
      continue;
    }

    // content-only 的 assistant 历史（无 block，如内存里刚构造或旧塌缩数据）：直接按 content
    // 塌缩发送，避免下面基于 block 的展开把 content 丢掉（text 只从 text block 累加）。
    if (m.blocks.length === 0) {
      out.push(new runner.Message({ role: "assistant", content: m.content }));
      continue;
    }

    // assistant 累加器：在遇到 tool block 时刷出当前 assistant + 跟一条 tool 消息
    let thinking = "";
    let text = "";
    let sawText = false;
    const pendingToolCalls: { id: string; type: string; function: { name: string; arguments: string } }[] = [];

    const flushAssistant = () => {
      if (!thinking && !text && pendingToolCalls.length === 0) return;
      const payload: Record<string, unknown> = { role: "assistant", content: text };
      if (includeThinking && thinking) {
        payload.thinking = thinking;
        payload.reasoning_content = thinking;
      }
      if (pendingToolCalls.length > 0) payload.tool_calls = pendingToolCalls.slice();
      out.push(new runner.Message(payload));
      thinking = "";
      text = "";
      pendingToolCalls.length = 0;
    };

    let canExpand = true; // 老数据若有 tool block 缺 toolCallId，全消息回退到塌缩
    for (const b of m.blocks) {
      if (b.type === "tool" && !b.toolCallId) {
        canExpand = false;
        break;
      }
    }

    if (!canExpand) {
      // 兼容旧数据：仅发最终 content + thinking 拼接（thinking 拼接也无害）
      const allThinking = m.blocks
        .filter((b) => b.type === "thinking")
        .map((b) => b.content)
        .join("");
      const payload: Record<string, unknown> = { role: "assistant", content: m.content };
      if (includeThinking && allThinking) {
        payload.thinking = allThinking;
        payload.reasoning_content = allThinking;
      }
      out.push(new runner.Message(payload));
      continue;
    }

    for (const b of m.blocks) {
      if (b.type === "thinking") {
        thinking += b.content;
      } else if (b.type === "text") {
        text += b.content;
        sawText = true;
      } else if (b.type === "tool" && b.toolCallId) {
        pendingToolCalls.push({
          id: b.toolCallId,
          type: "function",
          function: { name: b.toolName || "", arguments: b.toolInput || "{}" },
        });
        flushAssistant();
        out.push(
          new runner.Message({
            role: "tool",
            content: b.content,
            tool_call_id: b.toolCallId,
          })
        );
      }
      // approval / agent / error / interjected 块不参与 LLM 历史还原，跳过。
      // error 块的归类标签和原始错误正文是 UI 显示用，不应作为历史 prompt 影响 LLM。
    }
    // blocks 里没有 text block 但 content 有值（少见：最终回复只落在 content 上）时，
    // 用 m.content 兜底最终 assistant 文本，避免把回复丢掉。
    if (!sawText && !text && m.content) text = m.content;
    flushAssistant();
  }
  return out;
}

// 核心发送：完全基于 convId，共享给 sendToTab / sendFromSidebar / regenerate
// content 中可能包含内联 <mention asset-id=...>@name</mention> 标签，前端不再单独维护 mentions 数组。
async function _sendForConversation(convId: number, content: string, attachments?: ChatAttachment[]) {
  conversationStopRequests.delete(convId);
  const state = useAIStore.getState();
  const streaming = state.conversationStreaming[convId] || { sending: false, pendingQueue: [] };
  const validAttachments = attachments && attachments.length > 0 ? attachments : undefined;

  // 生成中时排队：推送到后端 runner 队列 + 本地队列（用于 UI 显示）
  if (streaming.sending) {
    const text = content.trim();
    if (text || validAttachments) {
      const queueID = createPendingQueueId();
      if (validAttachments) {
        // 含附件的排队消息无法走纯文本 Steer，保留在前端队列，待当前轮次结束后由 drainQueue 完整发出。
        updateConversation(convId, {
          pendingQueue: [
            ...streaming.pendingQueue,
            { id: queueID, text: text || validAttachments[0].name, attachments: validAttachments, heldLocally: true },
          ],
        });
      } else {
        updateConversation(convId, {
          pendingQueue: [...streaming.pendingQueue, { id: queueID, text }],
        });
        // 后端没收下（这一轮已不在，例如刚点停止、正在收尾）时仍留在本地队列：这一轮的终态
        // （后端保证停止后一定会发出）到达后由 drainQueue 照常发出，不丢消息。
        QueueAIMessage(convId, queueID, text).catch(() => setQueuedHeldLocally(convId, queueID, true));
      }
    }
    return;
  }

  // 新一轮：上一轮的停止请求（如重放前停止，其终态事件随旧监听一起作废）不能带进来。
  conversationUserStops.delete(convId);

  // 空内容且无附件 = drain/regen 发送（消息已经在 state 中）
  const isDrainSend = !content.trim() && !validAttachments;
  const currentMsgs = state.conversationMessages[convId] || [];
  const newMessages = [...currentMsgs];

  if (isDrainSend) {
    if (newMessages.length === 0) return;
    updateConversation(convId, { sending: true });
  } else {
    newMessages.push({
      id: crypto.randomUUID(),
      role: "user",
      content,
      blocks: (validAttachments ?? []).map((att) => attachmentToContentBlock(att) as ContentBlock),
    });
    updateConversation(convId, { messages: newMessages, sending: true });
    // 用户消息是用户亲手输入的内容，最不应该丢；发送后立即落盘。
    // includeStreaming=true 保留历史未完成 block（如有）。
    persistNow(convId, true);
  }

  const assistantMsg: ChatMessage = {
    id: crypto.randomUUID(),
    role: "assistant",
    content: "",
    blocks: [],
    streaming: true,
  };
  updateConversation(convId, {
    messages: [...newMessages, assistantMsg],
  });

  // Set up event listener (keyed by conversationId)
  const listener = getOrCreateConvListener(convId);
  listener.generation++;
  const myGeneration = listener.generation;

  if (listener.cancel) {
    listener.cancel();
    listener.cancel = null;
  }

  const eventName = `ai:event:${convId}`;
  listener.cancel = EventsOn(eventName, (event: StreamEventData) => {
    if (myGeneration !== listener.generation) return;
    handleStreamEvent(convId, event);
  });

  // #230: 每一轮都把上一 turn 的 tool_calls + 工具结果回放给 LLM（对所有 provider 生效）。
  // 旧实现只对 deepseek-v4 展开、其余塌缩成 {role,content}，丢掉了工具结构——模型跨 turn
  // 看不到自己调过工具，长对话里会被自身"直接作答"的历史带偏，从而不再发起真正的工具调用、
  // 直接编造结果。reasoning_content 仍只对 deepseek-v4 回放（它强制要求带 tool_calls 时回传
  // reasoning_content），其它 provider 不需要，Anthropic 还会拒绝未签名 thinking。
  // 用**会话自身**的模型判断（#246 会话可选与全局激活不同的模型）；老会话 Model 为空时回退全局。
  const convModel = useAIStore.getState().conversations.find((c) => c.ID === convId)?.Model;
  const modelName = convModel || useAIStore.getState().modelName;
  const apiMessages = expandToAPIMessages(newMessages, modelName.startsWith("deepseek-v4"));

  // 收集当前 Tab 上下文
  const assets = useAssetStore.getState().assets;
  const openTabs = useTabStore
    .getState()
    .tabs.map((tab) => tabToAssetRef(tab, assets))
    .filter((ref): ref is NonNullable<typeof ref> => ref != null)
    .map(
      (ref) =>
        new runner.TabInfo({
          type: ref.assetType,
          assetId: ref.assetId,
          assetName: ref.assetName,
        })
    );

  // 会话若绑定了资产，保证它在上下文里且置顶（即使对应 tab 未打开）。
  const boundTab = useAIStore.getState().sidebarTabs.find((tab) => tab.conversationId === convId);
  if (boundTab?.linkedAssetId != null) {
    const rest = openTabs.filter((t) => t.assetId !== boundTab.linkedAssetId);
    openTabs.length = 0;
    openTabs.push(
      new runner.TabInfo({
        type: boundTab.linkedAssetType || "",
        assetId: boundTab.linkedAssetId,
        assetName: boundTab.linkedAssetName || "",
      }),
      ...rest
    );
  }

  const latestState = useAIStore.getState();
  const conv = latestState.conversations.find((c) => c.ID === convId);
  const permissionMode = isValidSessionPermissionMode(conv?.PermissionMode)
    ? conv.PermissionMode
    : normalizeSessionPermissionMode(latestState.defaultPermissionMode);

  const aiContext = new runner.AIContext({ openTabs, permissionMode });

  try {
    await SendAIMessage(convId, apiMessages, aiContext);
  } catch {
    updateConversation(convId, { sending: false });
    cleanupConvListener(convId);
  }
}

// === Store ===

// workspace tab 只需要一个空占位："此 tab 已注册"。实际 draft/scrollTop/editTarget 在组件内部管理。
type WorkspaceTabPlaceholder = Record<string, unknown>;

interface AIState {
  tabStates: Record<string, WorkspaceTabPlaceholder>;
  conversationMessages: Record<number, ChatMessage[]>;
  conversationStreaming: Record<number, { sending: boolean; pendingQueue: PendingQueueItem[] }>;

  // 全局状态
  conversations: conversation_entity.Conversation[];
  configured: boolean;
  providerName: string;
  modelName: string;

  // 已配置的模型（AI Provider）列表 + 全局激活的 Provider id（用于「按会话切换模型」#246）。
  providers: ai.AIProviderInfo[];
  activeProviderId: number;
  // 尚未创建会话的 host tab（sidebar/workspace）预选的 Provider / 模型 / 思考深度 / 权限模式，key = host tab id。
  // 会话一旦创建即落库（见 createConversationForEmptyHost），随后这里的条目失效。
  pendingProviderByTab: Record<string, number>;
  pendingModelByTab: Record<string, string>;
  pendingReasoningByTab: Record<string, ReasoningEffort>;
  pendingPermissionModeByTab: Record<string, SessionPermissionMode>;
  // 待发送附件按 hostTabId（侧栏 tabId 或主区 AI tabId）暂存，切 tab 不丢，发送/关闭时清空。
  pendingAttachmentsByTab: Record<string, ChatAttachment[]>;
  // 用户上次在对话中选择的默认思考深度偏好（localStorage 记忆，默认 "none"）。
  defaultReasoningEffort: ReasoningEffort;
  // 全局默认会话权限模式（由后端 command review settings 加载，默认 "read_only"）。
  defaultPermissionMode: SessionPermissionMode;
  // 用户上次在 AI 助手中选择的供应商与模型（localStorage 记忆，新建会话默认使用）。
  lastSelectedModel: LastSelectedModel | null;

  // 侧边助手状态
  sidebarTabs: SidebarAITab[];
  activeSidebarTabId: string | null;

  // 配置
  checkConfigured: () => Promise<void>;
  loadProviders: () => Promise<void>;
  loadDefaultPermissionMode: () => Promise<void>;
  setDefaultPermissionMode: (mode: SessionPermissionMode) => void;
  // 按会话切换供应商/模型：已存在会话→落库；尚未创建→暂存到 pendingProviderByTab / pendingModelByTab。
  selectConversationProvider: (params: {
    conversationId: number | null;
    hostTabId: string;
    providerId: number;
    model?: string;
  }) => Promise<void>;
  // 按会话切换思考深度：已存在会话→落库；尚未创建→暂存到 pendingReasoningByTab，并记忆默认偏好。
  selectConversationReasoningEffort: (params: {
    conversationId: number | null;
    hostTabId: string;
    effort: ReasoningEffort;
  }) => Promise<void>;
  // 按会话切换权限模式：已存在会话→落库；尚未创建→暂存到 pendingPermissionModeByTab。
  selectConversationPermissionMode: (params: {
    conversationId: number | null;
    hostTabId: string;
    mode: SessionPermissionMode;
  }) => Promise<void>;

  // 附件暂存
  addPendingAttachments: (hostTabId: string, attachments: ChatAttachment[]) => void;
  removePendingAttachment: (hostTabId: string, attachmentId: string) => void;
  setPendingAttachments: (hostTabId: string, attachments: ChatAttachment[]) => void;
  clearPendingAttachments: (hostTabId: string) => void;

  // 发送
  sendToTab: (tabId: string, content: string, attachments?: ChatAttachment[]) => Promise<void>;
  sendFromSidebarTab: (tabId: string, content: string, attachments?: ChatAttachment[]) => Promise<void>;
  editAndResendConversation: (
    convId: number,
    messageIndex: number,
    content: string,
    attachments?: ChatAttachment[]
  ) => Promise<void>;
  stopConversation: (convId: number) => Promise<void>;
  stopGeneration: (tabId: string) => Promise<void>;
  regenerate: (tabId: string, messageIndex: number) => Promise<void>;
  regenerateConversation: (convId: number, messageIndex: number) => Promise<void>;
  removeFromQueue: (convId: number, index: number) => Promise<void>;
  clearQueue: (convId: number) => Promise<void>;
  // 立即插话：中断当前步骤，只把这条排队消息作为新一轮发出，其余继续排队（issue #366）。
  interjectQueuedMessage: (convId: number, queueId: string) => Promise<void>;

  // Tab 管理 (delegates to tabStore)
  openConversationTab: (conversationId: number) => Promise<string>;
  openNewConversationTab: () => string;

  // 会话管理
  fetchConversations: () => Promise<void>;
  renameConversation: (id: number, title: string) => Promise<boolean>;
  deleteConversation: (id: number) => Promise<void>;

  // 侧边助手 actions
  getActiveSidebarTab: () => SidebarAITab | null;
  getActiveSidebarConversationId: () => number | null;
  getSidebarTabState: (tabId: string) => SidebarTabUIState;
  getSidebarTabStatus: (tabId: string) => SidebarTabStatus;
  openNewSidebarTab: (options?: { activate?: boolean; autoLink?: boolean }) => string;
  bindSidebarTabToConversation: (tabId: string, conversationId: number, options?: { activate?: boolean }) => string;
  openSidebarConversationInSidebar: (
    conversationId: number,
    options?: { activate?: boolean; reuseIfOpen?: boolean }
  ) => string;
  activateSidebarTab: (tabId: string) => void;
  closeSidebarTab: (tabId: string) => void;
  promoteSidebarToTab: (tabId?: string) => Promise<string | null>;
  validateSidebarTabs: () => void;
  setSidebarTabInputDraft: (tabId: string, draft: { content: string }) => void;
  setSidebarTabScrollTop: (tabId: string, scrollTop: number) => void;
  setSidebarTabEditTarget: (
    tabId: string,
    editTarget: {
      conversationId: number;
      messageIndex: number;
      draft: { content: string };
    } | null
  ) => void;
  stopSidebarTab: (tabId: string) => Promise<void>;
  bindSidebarTab: (sidebarTabId: string, binding: { workspaceTabId: string }) => void;
  unbindSidebarTab: (sidebarTabId: string) => void;
  setSidebarTabSync: (sidebarTabId: string, on: boolean) => void;

  // 查询
  isAnySending: () => boolean;

  // NEW — 派生 getter
  getMessagesByConversationId: (convId: number) => ChatMessage[];
  getStreamingByConversationId: (convId: number) => { sending: boolean; pendingQueue: PendingQueueItem[] };
}

// 联动方向 A/B 共享的重入 guard —— 防止 tab↔会话互相激活形成回环。
let syncingTabBinding = false;

export const useAIStore = create<AIState>((set, get) => {
  const initialSidebarState = loadInitialSidebarState();

  // 侧边 tab uiState 的浅 merge：只替换 patch 里出现的字段，其余保持原引用。
  // 引用稳定性很重要——仅改动 inputDraft 时，editTarget/scrollTop 的引用不变，
  // 使得按 editTarget 订阅的组件不会因键盘输入而重渲染。
  const patchSidebarTabUiState = (tabId: string, patch: Partial<SidebarTabUIState>) => {
    set((state) => ({
      sidebarTabs: state.sidebarTabs.map((tab) =>
        tab.id === tabId ? { ...tab, uiState: { ...tab.uiState, ...patch } } : tab
      ),
    }));
  };

  return {
    tabStates: {},
    conversationMessages: {},
    conversationStreaming: {},

    conversations: [],
    configured: false,
    providerName: "",
    modelName: "",
    providers: [],
    activeProviderId: 0,
    pendingProviderByTab: {},
    pendingModelByTab: {},
    pendingReasoningByTab: {},
    pendingPermissionModeByTab: {},
    pendingAttachmentsByTab: {},
    defaultReasoningEffort: loadDefaultReasoningEffort(),
    defaultPermissionMode: "read_only",
    lastSelectedModel: loadLastSelectedModel(),

    sidebarTabs: initialSidebarState.tabs,
    activeSidebarTabId: initialSidebarState.activeSidebarTabId,

    checkConfigured: async () => {
      try {
        const active = await GetActiveAIProvider();
        if (active) {
          set({ configured: true, providerName: active.name, modelName: active.model, activeProviderId: active.id });
        } else {
          set({ configured: false, providerName: "", modelName: "", activeProviderId: 0 });
        }
      } catch {
        set({ configured: false });
      }
      // 刷新可切换的模型列表（与 configured 同源刷新：启动 + 增删改激活 Provider 后都会走到）。
      await get().loadProviders();
      // 启动时同步加载全局默认会话权限模式（静默失败回退 read_only）。
      void get().loadDefaultPermissionMode();
    },

    loadProviders: async () => {
      try {
        const providers = await ListAIProviders();
        set({ providers: providers ?? [] });
      } catch {
        set({ providers: [] });
      }
    },

    loadDefaultPermissionMode: async () => {
      try {
        const settings = await GetCommandReviewSettings();
        set({ defaultPermissionMode: normalizeSessionPermissionMode(settings?.defaultPermissionMode) });
      } catch {
        // 忽略读取失败，保留现有默认值。
      }
    },

    setDefaultPermissionMode: (mode) => {
      set({ defaultPermissionMode: normalizeSessionPermissionMode(mode) });
    },

    selectConversationProvider: async ({ conversationId, hostTabId, providerId, model }) => {
      const provider = get().providers.find((p) => p.id === providerId);
      const resolvedModel = model?.trim() || resolveDefaultModelForProvider(provider);
      const isNonReasoning = resolvedModel ? isKnownNonReasoningModel(resolvedModel) : false;
      const nextLastSelected: LastSelectedModel = { providerId, model: resolvedModel };

      if (conversationId != null) {
        try {
          await SetConversationModel(conversationId, providerId, resolvedModel);
        } catch {
          toast.error(i18n.t("ai.switchModelFailed"));
          return;
        }

        persistLastSelectedModel(nextLastSelected);

        const currentConv = get().conversations.find((c) => c.ID === conversationId);
        let nextReasoningEffort = currentConv?.ReasoningEffort;
        if (isNonReasoning) {
          try {
            await SetConversationReasoningEffort(conversationId, "none");
            nextReasoningEffort = "none";
          } catch {
            toast.error(i18n.t("ai.switchReasoningFailed"));
          }
        } else if (nextReasoningEffort && nextReasoningEffort !== "none") {
          const normalized = normalizeReasoningEffortForProtocol(provider?.type, nextReasoningEffort);
          if (normalized !== nextReasoningEffort) {
            try {
              await SetConversationReasoningEffort(conversationId, normalized);
              nextReasoningEffort = normalized;
            } catch {
              toast.error(i18n.t("ai.switchReasoningFailed"));
            }
          }
        }

        set((state) => ({
          lastSelectedModel: nextLastSelected,
          conversations: state.conversations.map((c) =>
            c.ID === conversationId
              ? conversation_entity.Conversation.createFrom({
                  ...c,
                  ProviderID: providerId,
                  Model: resolvedModel || c.Model,
                  ProviderType: provider?.type ?? c.ProviderType,
                  ReasoningEffort: nextReasoningEffort ?? c.ReasoningEffort,
                })
              : c
          ),
        }));
      } else {
        // 会话尚未创建：暂存选择，等首次发送创建会话时落库，同时记录为全局最后选中默认模型。
        persistLastSelectedModel(nextLastSelected);
        set((state) => {
          const nextPendingModelByTab = { ...state.pendingModelByTab };
          if (resolvedModel) {
            nextPendingModelByTab[hostTabId] = resolvedModel;
          } else {
            delete nextPendingModelByTab[hostTabId];
          }

          const nextPendingReasoningByTab = { ...state.pendingReasoningByTab };
          if (isNonReasoning) {
            nextPendingReasoningByTab[hostTabId] = "none";
          } else if (nextPendingReasoningByTab[hostTabId] != null) {
            nextPendingReasoningByTab[hostTabId] = normalizeReasoningEffortForProtocol(
              provider?.type,
              nextPendingReasoningByTab[hostTabId]
            );
          }

          return {
            lastSelectedModel: nextLastSelected,
            pendingProviderByTab: { ...state.pendingProviderByTab, [hostTabId]: providerId },
            pendingModelByTab: nextPendingModelByTab,
            pendingReasoningByTab: nextPendingReasoningByTab,
          };
        });
      }
    },

    selectConversationReasoningEffort: async ({ conversationId, hostTabId, effort }) => {
      const state = get();
      const selection = resolveConversationSelection(state, conversationId, hostTabId);
      const normalizedEffort = normalizeReasoningEffortForProtocol(selection.protocolType, effort);

      if (conversationId != null) {
        try {
          await SetConversationReasoningEffort(conversationId, normalizedEffort);
        } catch {
          toast.error(i18n.t("ai.switchReasoningFailed"));
          return;
        }
        persistDefaultReasoningEffort(normalizedEffort);
        set((current) => ({
          defaultReasoningEffort: normalizedEffort,
          conversations: current.conversations.map((c) =>
            c.ID === conversationId
              ? conversation_entity.Conversation.createFrom({
                  ...c,
                  ReasoningEffort: normalizedEffort,
                })
              : c
          ),
        }));
      } else {
        persistDefaultReasoningEffort(normalizedEffort);
        set((current) => ({
          defaultReasoningEffort: normalizedEffort,
          pendingReasoningByTab: { ...current.pendingReasoningByTab, [hostTabId]: normalizedEffort },
        }));
      }
    },

    selectConversationPermissionMode: async ({ conversationId, hostTabId, mode }) => {
      const normalizedMode = normalizeSessionPermissionMode(mode);
      if (conversationId != null) {
        try {
          await SetConversationPermissionMode(conversationId, normalizedMode);
        } catch {
          toast.error(i18n.t("ai.switchPermissionModeFailed"));
          return;
        }
        set((current) => ({
          conversations: current.conversations.map((c) =>
            c.ID === conversationId
              ? conversation_entity.Conversation.createFrom({
                  ...c,
                  PermissionMode: normalizedMode,
                })
              : c
          ),
        }));
      } else {
        set((current) => ({
          pendingPermissionModeByTab: { ...current.pendingPermissionModeByTab, [hostTabId]: normalizedMode },
        }));
      }
    },

    fetchConversations: async () => {
      const request = beginConversationListRequest();
      try {
        const convs = await ListConversations();
        if (!canApplyConversationListRequest(request)) {
          return;
        }
        markConversationListRequestApplied(request);
        applyConversationListSnapshot(convs || []);
      } catch {
        // 临时失败保留现有列表，避免把刚完成的本地乐观标题或会话条目清空。
        if (!canApplyConversationListRequest(request)) {
          return;
        }
      }
    },

    renameConversation: async (id: number, title: string) => {
      return renameConversationInternal(id, title, { waitForListRefresh: true });
    },

    deleteConversation: async (id: number) => {
      try {
        await DeleteConversation(id);
        const tabStore = useTabStore.getState();
        const openAITabIds = tabStore.tabs
          .filter((tab) => tab.type === "ai" && (tab.meta as AITabMeta).conversationId === id)
          .map((tab) => tab.id);

        invalidateConversationListRequests();

        set((state) => {
          const nextSidebarTabs = state.sidebarTabs.filter((tab) => tab.conversationId !== id);
          const activeSidebarTabIndex = state.sidebarTabs.findIndex((tab) => tab.id === state.activeSidebarTabId);
          const activeSidebarTabWasRemoved =
            activeSidebarTabIndex !== -1 && state.sidebarTabs[activeSidebarTabIndex]?.conversationId === id;
          const findFallbackSidebarTabId = () => {
            if (activeSidebarTabIndex === -1) {
              return nextSidebarTabs[0]?.id ?? null;
            }
            // 以原数组里 active tab 的位置为基准，先向右再向左扫描第一个未被删除的 tab，
            // 避免 filter 后用旧 index 去索引新数组带来的偏移错误。
            for (let i = activeSidebarTabIndex + 1; i < state.sidebarTabs.length; i += 1) {
              const candidate = state.sidebarTabs[i];
              if (candidate && candidate.conversationId !== id) return candidate.id;
            }
            for (let i = activeSidebarTabIndex - 1; i >= 0; i -= 1) {
              const candidate = state.sidebarTabs[i];
              if (candidate && candidate.conversationId !== id) return candidate.id;
            }
            return null;
          };
          const nextActiveSidebarTabId = nextSidebarTabs.some((tab) => tab.id === state.activeSidebarTabId)
            ? state.activeSidebarTabId
            : activeSidebarTabWasRemoved
              ? findFallbackSidebarTabId()
              : (nextSidebarTabs[0]?.id ?? null);
          const { [id]: _removedMessages, ...conversationMessages } = state.conversationMessages;
          const { [id]: _removedStreaming, ...conversationStreaming } = state.conversationStreaming;
          return {
            conversations: state.conversations.filter((conv) => conv.ID !== id),
            sidebarTabs: nextSidebarTabs,
            activeSidebarTabId: nextActiveSidebarTabId,
            conversationMessages,
            conversationStreaming,
          };
        });

        for (const tabId of openAITabIds) {
          tabStore.closeTab(tabId);
        }
        cleanupConvListener(id);
        conversationPersistStates.delete(id);

        await get().fetchConversations();
      } catch (e) {
        console.error("删除会话失败:", e);
      }
    },

    // === 侧边助手 ===

    getActiveSidebarTab: () => {
      const { sidebarTabs, activeSidebarTabId } = get();
      return sidebarTabs.find((tab) => tab.id === activeSidebarTabId) ?? null;
    },

    getActiveSidebarConversationId: () => {
      return get().getActiveSidebarTab()?.conversationId ?? null;
    },

    getSidebarTabState: (tabId: string) => {
      return get().sidebarTabs.find((tab) => tab.id === tabId)?.uiState ?? createDefaultSidebarUiState();
    },

    getSidebarTabStatus: (tabId: string) => {
      const tab = get().sidebarTabs.find((item) => item.id === tabId);
      return getConversationStatus(tab?.conversationId ?? null);
    },

    openNewSidebarTab: (options) => {
      const shouldAutoLink = options?.autoLink ?? getAIAutoLinkActiveTab();
      // 已经存在空白会话宿主时直接复用，避免重复创建未使用的新会话 tab；
      // 若开启自动关联且当前左侧工作区停在另一个资产标签页，同步刷新空白会话的默认关联。
      const blankTab = get().sidebarTabs.find((tab) => tab.conversationId == null);
      if (blankTab) {
        if (shouldAutoLink) {
          const autoLink = resolveAutoLinkForActiveWorkspaceTab(get().sidebarTabs, blankTab.id);
          if (autoLink && blankTab.linkedTabId !== autoLink.linkedTabId) {
            manualBlankLinkTabs.delete(blankTab.id);
            set((state) => ({
              sidebarTabs: yieldNonSyncTabLink(state.sidebarTabs, autoLink.linkedTabId!, blankTab.id).map((tab) =>
                tab.id === blankTab.id ? { ...tab, ...autoLink, syncTab: false } : tab
              ),
            }));
          }
        }
        if (options?.activate !== false || !get().activeSidebarTabId) {
          get().activateSidebarTab(blankTab.id);
        }
        return blankTab.id;
      }
      // 新建空白侧栏会话时，按设置默认关联左侧当前激活的资产标签页（不抢占已开双向联动的会话）。
      const autoLink = shouldAutoLink ? resolveAutoLinkForActiveWorkspaceTab(get().sidebarTabs) : null;
      const nextTab = createSidebarTab(autoLink ?? undefined);
      set((state) => {
        const baseTabs = autoLink?.linkedTabId
          ? yieldNonSyncTabLink(state.sidebarTabs, autoLink.linkedTabId)
          : state.sidebarTabs;
        return {
          sidebarTabs: [...baseTabs, nextTab],
          activeSidebarTabId: resolveNextActiveId(state.activeSidebarTabId, nextTab.id, options?.activate),
        };
      });
      return nextTab.id;
    },

    bindSidebarTabToConversation: (tabId: string, conversationId: number, options) => {
      const targetTab = get().sidebarTabs.find((tab) => tab.id === tabId);
      if (!targetTab) {
        return get().openSidebarConversationInSidebar(conversationId, {
          activate: options?.activate,
          reuseIfOpen: true,
        });
      }

      // 当前 blank tab 绑定到一个已在侧边打开的会话时，直接复用现有宿主，
      // 避免同一个 conversationId 在侧边产生重复 tab。
      const reusedTab = get().sidebarTabs.find((tab) => tab.id !== tabId && tab.conversationId === conversationId);
      if (reusedTab) {
        if (options?.activate !== false || !get().activeSidebarTabId) {
          get().activateSidebarTab(reusedTab.id);
        }
        return reusedTab.id;
      }

      const previousConversationId = targetTab.conversationId;
      const title = get().conversations.find((conv) => conv.ID === conversationId)?.Title || targetTab.title;
      set((state) => ({
        sidebarTabs: state.sidebarTabs.map((tab) =>
          tab.id === tabId
            ? {
                ...tab,
                conversationId,
                title,
                uiState: createDefaultSidebarUiState(),
              }
            : tab
        ),
        activeSidebarTabId: resolveNextActiveId(state.activeSidebarTabId, tabId, options?.activate),
      }));
      conversationStopRequests.delete(conversationId);
      manualBlankLinkTabs.delete(tabId);
      clearPendingTabSelection(set, tabId);
      void ensureConversationMessagesLoaded(conversationId);
      if (previousConversationId != null && previousConversationId !== conversationId) {
        cleanupConversationIfUnused(previousConversationId, { ignoreSidebarTabId: tabId });
      }
      return tabId;
    },

    openSidebarConversationInSidebar: (conversationId: number, options) => {
      const existingTab = get().sidebarTabs.find((tab) => tab.conversationId === conversationId);
      if (existingTab && options?.reuseIfOpen !== false) {
        if (options?.activate !== false || !get().activeSidebarTabId) {
          get().activateSidebarTab(existingTab.id);
        }
        void ensureConversationMessagesLoaded(conversationId);
        return existingTab.id;
      }

      const title = get().conversations.find((conv) => conv.ID === conversationId)?.Title || getDefaultSidebarTitle();
      const nextTab = createSidebarTab({ conversationId, title });
      set((state) => ({
        sidebarTabs: [...state.sidebarTabs, nextTab],
        activeSidebarTabId: resolveNextActiveId(state.activeSidebarTabId, nextTab.id, options?.activate),
      }));
      conversationStopRequests.delete(conversationId);
      void ensureConversationMessagesLoaded(conversationId);
      return nextTab.id;
    },

    activateSidebarTab: (tabId: string) => {
      if (!get().sidebarTabs.some((tab) => tab.id === tabId)) return;
      set({ activeSidebarTabId: tabId });
      // 联动方向 B：激活开了联动的会话 → 激活其绑定的工作区 tab（tab 已关则不动）。
      if (syncingTabBinding) return;
      const tab = get().sidebarTabs.find((t) => t.id === tabId);
      if (!tab?.syncTab || !tab.linkedTabId) return;
      const ts = useTabStore.getState();
      if (ts.activeTabId === tab.linkedTabId || !ts.tabs.some((t) => t.id === tab.linkedTabId)) return;
      syncingTabBinding = true;
      try {
        ts.activateTab(tab.linkedTabId);
      } finally {
        syncingTabBinding = false;
      }
    },

    bindSidebarTab: (sidebarTabId, binding) => {
      const workspaceTab = useTabStore.getState().tabs.find((tab) => tab.id === binding.workspaceTabId);
      const ref = workspaceTab ? tabToAssetRef(workspaceTab, useAssetStore.getState().assets) : null;
      if (!ref) return;
      const targetTab = get().sidebarTabs.find((tab) => tab.id === sidebarTabId);
      if (targetTab && targetTab.conversationId == null) {
        manualBlankLinkTabs.add(sidebarTabId);
      }
      set((state) => ({
        sidebarTabs: state.sidebarTabs.map((tab) => {
          // 1:1 独占：其它绑到同一 workspace tab 的会话让位（保留其资产上下文，仅断 tab 链 + 关联动）。
          if (tab.id !== sidebarTabId && tab.linkedTabId === binding.workspaceTabId) {
            return { ...tab, linkedTabId: null, syncTab: false };
          }
          if (tab.id === sidebarTabId) {
            return {
              ...tab,
              linkedTabId: binding.workspaceTabId,
              linkedAssetId: ref.assetId,
              linkedAssetName: ref.assetName,
              linkedAssetType: ref.assetType,
            };
          }
          return tab;
        }),
      }));
    },
    unbindSidebarTab: (sidebarTabId) => {
      const targetTab = get().sidebarTabs.find((tab) => tab.id === sidebarTabId);
      if (targetTab && targetTab.conversationId == null) {
        manualBlankLinkTabs.add(sidebarTabId);
      }
      set((state) => ({
        sidebarTabs: state.sidebarTabs.map((tab) =>
          tab.id === sidebarTabId
            ? {
                ...tab,
                linkedTabId: null,
                linkedAssetId: undefined,
                linkedAssetName: undefined,
                linkedAssetType: undefined,
                syncTab: false,
              }
            : tab
        ),
      }));
    },
    setSidebarTabSync: (sidebarTabId, on) => {
      set((state) => ({
        sidebarTabs: state.sidebarTabs.map((tab) =>
          tab.id === sidebarTabId
            ? { ...tab, syncTab: on && tab.linkedTabId != null } // 无 tab 链不可联动
            : tab
        ),
      }));
    },

    closeSidebarTab: (tabId: string) => {
      const state = get();
      const index = state.sidebarTabs.findIndex((tab) => tab.id === tabId);
      if (index === -1) return;

      const closingTab = state.sidebarTabs[index];
      if (closingTab.conversationId != null) {
        // 侧边宿主关闭前先把当前会话快照刷盘；
        // 但真正的 listener 回收要等到确认没有其它宿主仍引用该会话。
        persistConversationSnapshot(closingTab.conversationId, true);
      }

      set((currentState) => {
        const nextSidebarTabs = currentState.sidebarTabs.filter((tab) => tab.id !== tabId);
        let nextActiveSidebarTabId = currentState.activeSidebarTabId;
        if (currentState.activeSidebarTabId === tabId) {
          // 关闭当前 tab 时优先激活右邻居，其次左邻居，最后退化到首个剩余 tab。
          nextActiveSidebarTabId =
            nextSidebarTabs[index]?.id ?? nextSidebarTabs[index - 1]?.id ?? nextSidebarTabs[0]?.id ?? null;
        }
        return {
          sidebarTabs: nextSidebarTabs,
          activeSidebarTabId: nextActiveSidebarTabId,
        };
      });

      manualBlankLinkTabs.delete(tabId);
      clearPendingTabSelection(set, tabId);
      get().clearPendingAttachments(tabId);
      if (closingTab.conversationId != null) {
        cleanupConversationIfUnused(closingTab.conversationId, { ignoreSidebarTabId: tabId });
      }
    },

    promoteSidebarToTab: async (tabId?: string) => {
      const targetTab = tabId
        ? (get().sidebarTabs.find((tab) => tab.id === tabId) ?? null)
        : get().getActiveSidebarTab();
      if (!targetTab?.conversationId) return null;
      return get().openConversationTab(targetTab.conversationId);
    },

    validateSidebarTabs: () => {
      const conversationsById = new Map(
        get().conversations.map((conversation) => [conversation.ID, conversation] as const)
      );
      const removedConversationIds = get()
        .sidebarTabs.filter((tab) => tab.conversationId != null && !conversationsById.has(tab.conversationId))
        .map((tab) => tab.conversationId)
        .filter((conversationId): conversationId is number => conversationId != null);

      set((state) => {
        const nextSidebarTabs = state.sidebarTabs
          .filter((tab) => tab.conversationId == null || conversationsById.has(tab.conversationId))
          .map((tab) => {
            if (tab.conversationId == null) return tab;
            const conversation = conversationsById.get(tab.conversationId);
            return conversation && conversation.Title !== tab.title ? { ...tab, title: conversation.Title } : tab;
          });
        return {
          sidebarTabs: nextSidebarTabs,
          activeSidebarTabId: nextSidebarTabs.some((tab) => tab.id === state.activeSidebarTabId)
            ? state.activeSidebarTabId
            : (nextSidebarTabs[0]?.id ?? null),
        };
      });

      for (const conversationId of new Set(removedConversationIds)) {
        cleanupConversationIfUnused(conversationId);
      }
    },

    setSidebarTabInputDraft: (tabId: string, draft) => {
      patchSidebarTabUiState(tabId, {
        inputDraft: {
          content: draft.content ?? "",
        },
      });
    },

    setSidebarTabScrollTop: (tabId: string, scrollTop: number) => {
      patchSidebarTabUiState(tabId, { scrollTop });
    },

    setSidebarTabEditTarget: (tabId: string, editTarget) => {
      patchSidebarTabUiState(tabId, {
        editTarget: editTarget
          ? {
              conversationId: editTarget.conversationId,
              messageIndex: editTarget.messageIndex,
              draft: {
                content: editTarget.draft.content ?? "",
              },
            }
          : null,
      });
    },

    stopSidebarTab: async (tabId: string) => {
      const conversationId = get().sidebarTabs.find((tab) => tab.id === tabId)?.conversationId;
      if (conversationId != null) {
        await get().stopConversation(conversationId);
      }
    },

    // === Tab 管理 ===

    openConversationTab: async (conversationId: number) => {
      const tabStore = useTabStore.getState();

      // If already open, activate
      const existing = tabStore.tabs.find(
        (t) => t.type === "ai" && (t.meta as AITabMeta).conversationId === conversationId
      );
      if (existing) {
        tabStore.activateTab(existing.id);
        return existing.id;
      }

      const tabId = `ai-${conversationId}`;
      const state = get();
      const conv = state.conversations.find((c) => c.ID === conversationId);
      const title = conv?.Title || "对话";
      let loadedMessages = state.conversationMessages[conversationId];

      // 同一 conversation 可能已经在侧边栏 live streaming。
      // 主工作区打开时优先复用内存里的消息/队列状态，避免重新加载后把 pendingQueue 和 sending 状态清空。
      const loadedFromDB = loadedMessages === undefined;
      if (loadedMessages === undefined) {
        try {
          const displayMsgs = await LoadConversationMessages(conversationId);
          loadedMessages = convertDisplayMessages(displayMsgs);
        } catch (e) {
          console.error("打开会话失败:", e);
          throw e;
        }
      }

      conversationStopRequests.delete(conversationId);
      tabStore.openTab({
        id: tabId,
        type: "ai",
        label: title,
        meta: { type: "ai", conversationId, title },
      });

      set((currentState) => ({
        tabStates: {
          ...currentState.tabStates,
          [tabId]: {},
        },
        conversationMessages:
          currentState.conversationMessages[conversationId] !== undefined || loadedMessages === undefined
            ? currentState.conversationMessages
            : { ...currentState.conversationMessages, [conversationId]: loadedMessages },
        conversationStreaming: currentState.conversationStreaming[conversationId]
          ? currentState.conversationStreaming
          : { ...currentState.conversationStreaming, [conversationId]: { sending: false, pendingQueue: [] } },
      }));
      if (loadedFromDB) rememberLoadedConversation(conversationId, loadedMessages);

      return tabId;
    },

    openNewConversationTab: () => {
      const tabId = `ai-new-${Date.now()}`;
      const title = i18n.t("ai.newConversation");

      useTabStore.getState().openTab({
        id: tabId,
        type: "ai",
        label: title,
        meta: { type: "ai", conversationId: null, title },
      });

      set((state) => ({
        tabStates: {
          ...state.tabStates,
          [tabId]: {},
        },
      }));

      return tabId;
    },

    // === 附件暂存 ===

    addPendingAttachments: (hostTabId: string, attachments: ChatAttachment[]) => {
      if (!hostTabId || attachments.length === 0) return;
      set((state) => {
        const existing = state.pendingAttachmentsByTab[hostTabId] || [];
        const seen = new Set(existing.map((item) => item.id));
        const next = [...existing];
        for (const att of attachments) {
          if (!seen.has(att.id)) {
            seen.add(att.id);
            next.push(att);
          }
        }
        return {
          pendingAttachmentsByTab: {
            ...state.pendingAttachmentsByTab,
            [hostTabId]: next,
          },
        };
      });
    },

    removePendingAttachment: (hostTabId: string, attachmentId: string) => {
      if (!hostTabId || !attachmentId) return;
      set((state) => {
        const existing = state.pendingAttachmentsByTab[hostTabId];
        if (!existing) return {};
        const next = existing.filter((item) => item.id !== attachmentId);
        if (next.length === existing.length) return {};
        const updated = { ...state.pendingAttachmentsByTab };
        if (next.length === 0) {
          delete updated[hostTabId];
        } else {
          updated[hostTabId] = next;
        }
        return { pendingAttachmentsByTab: updated };
      });
    },

    setPendingAttachments: (hostTabId: string, attachments: ChatAttachment[]) => {
      if (!hostTabId) return;
      set((state) => {
        const updated = { ...state.pendingAttachmentsByTab };
        if (attachments.length === 0) {
          delete updated[hostTabId];
        } else {
          updated[hostTabId] = attachments;
        }
        return { pendingAttachmentsByTab: updated };
      });
    },

    clearPendingAttachments: (hostTabId: string) => {
      if (!hostTabId) return;
      set((state) => {
        if (!(hostTabId in state.pendingAttachmentsByTab)) return {};
        const updated = { ...state.pendingAttachmentsByTab };
        delete updated[hostTabId];
        return { pendingAttachmentsByTab: updated };
      });
    },

    // === 核心发送 ===

    sendToTab: async (tabId: string, content: string, attachments?: ChatAttachment[]) => {
      const state = get();
      const tabState = state.tabStates[tabId];
      if (!tabState) return;

      const existingTab = useTabStore.getState().tabs.find((t) => t.id === tabId);
      if (!existingTab) return;
      let convId = (existingTab.meta as AITabMeta).conversationId;

      const validAttachments = attachments && attachments.length > 0 ? attachments : undefined;
      // drain 模式 + 没有历史消息且无附件时直接返回，避免创建空会话
      const existingMessages = convId != null ? state.conversationMessages[convId] || [] : [];
      if (!content.trim() && !validAttachments && existingMessages.length === 0) return;

      // Ensure tab has a conversation ID *before* writing any message state —
      // conversationMessages / conversationStreaming are keyed by convId.
      if (convId == null) {
        const current = get();
        const newId = await createConversationForEmptyHost(
          (conv) => {
            const curTab = useTabStore.getState().tabs.find((t) => t.id === tabId);
            useTabStore.getState().updateTab(tabId, {
              meta: {
                type: "ai",
                conversationId: conv.ID,
                title: curTab?.label || conv.Title || DEFAULT_CONVERSATION_TITLE,
              },
            });
            set((currentState) => ({
              conversations: currentState.conversations.some((item) => item.ID === conv.ID)
                ? currentState.conversations
                : [conv, ...currentState.conversations],
              conversationMessages: currentState.conversationMessages[conv.ID]
                ? currentState.conversationMessages
                : { ...currentState.conversationMessages, [conv.ID]: [] },
              conversationStreaming: currentState.conversationStreaming[conv.ID]
                ? currentState.conversationStreaming
                : {
                    ...currentState.conversationStreaming,
                    [conv.ID]: { sending: false, pendingQueue: [] },
                  },
            }));
          },
          {
            providerId: current.pendingProviderByTab[tabId],
            model: current.pendingModelByTab[tabId],
            reasoningEffort: current.pendingReasoningByTab[tabId],
            permissionMode: current.pendingPermissionModeByTab[tabId],
          }
        );
        if (newId == null) return;
        convId = newId;
        clearPendingTabSelection(set, tabId);
      }

      const titleSource = content.trim() || validAttachments?.[0]?.name || "";
      if (shouldSyncConversationTitleBeforeSend(convId, titleSource)) {
        await updateConversationTitleForMessage(convId, titleSource);
      }

      await _sendForConversation(convId, content, validAttachments);
    },

    sendFromSidebarTab: async (tabId: string, content: string, attachments?: ChatAttachment[]) => {
      const sidebarTab = get().sidebarTabs.find((tab) => tab.id === tabId);
      if (!sidebarTab) return;
      let convId = sidebarTab.conversationId;
      const validAttachments = attachments && attachments.length > 0 ? attachments : undefined;
      const existingMessages = convId != null ? get().conversationMessages[convId] || [] : [];
      if (!content.trim() && !validAttachments && existingMessages.length === 0) return;

      // 未绑定会话首次 @已打开资产 → 自动绑定其工作区 tab（不覆盖已有绑定）。
      if (sidebarTab.linkedAssetId == null && content.trim()) {
        const mentions = extractMentions(content);
        const assets = useAssetStore.getState().assets;
        const openMentionTab = useTabStore.getState().tabs.find((tab) => {
          const ref = tabToAssetRef(tab, assets);
          return ref != null && mentions.some((mention) => mention.assetId === ref.assetId);
        });
        if (openMentionTab) {
          get().bindSidebarTab(tabId, { workspaceTabId: openMentionTab.id });
        }
      }

      if (convId == null) {
        const current = get();
        const newId = await createConversationForEmptyHost(
          (conv) => {
            set((state) => ({
              conversations: state.conversations.some((item) => item.ID === conv.ID)
                ? state.conversations
                : [conv, ...state.conversations],
              conversationMessages: state.conversationMessages[conv.ID]
                ? state.conversationMessages
                : { ...state.conversationMessages, [conv.ID]: [] },
              conversationStreaming: state.conversationStreaming[conv.ID]
                ? state.conversationStreaming
                : {
                    ...state.conversationStreaming,
                    [conv.ID]: { sending: false, pendingQueue: [] },
                  },
              sidebarTabs: state.sidebarTabs.map((tab) =>
                tab.id === tabId
                  ? {
                      ...tab,
                      conversationId: conv.ID,
                      title: conv.Title || tab.title,
                      uiState: createDefaultSidebarUiState(),
                    }
                  : tab
              ),
            }));
          },
          {
            providerId: current.pendingProviderByTab[tabId],
            model: current.pendingModelByTab[tabId],
            reasoningEffort: current.pendingReasoningByTab[tabId],
            permissionMode: current.pendingPermissionModeByTab[tabId],
          }
        );
        if (newId == null) return;
        convId = newId;
        manualBlankLinkTabs.delete(tabId);
        clearPendingTabSelection(set, tabId);
      }

      const titleSource = content.trim() || validAttachments?.[0]?.name || "";
      if (shouldSyncConversationTitleBeforeSend(convId, titleSource)) {
        await updateConversationTitleForMessage(convId, titleSource);
      }
      await _sendForConversation(convId, content, validAttachments);
    },

    editAndResendConversation: async (
      convId: number,
      messageIndex: number,
      content: string,
      attachments?: ChatAttachment[]
    ) => {
      const messages = get().conversationMessages[convId] || [];
      if (messages.length === 0) return;
      if (messageIndex < 0 || messageIndex >= messages.length) return;

      const target = messages[messageIndex];
      if (!target || target.role !== "user") return;

      const effectiveAttachments = attachments ?? extractAttachmentsFromBlocks(target.blocks);
      if (!content.trim() && effectiveAttachments.length === 0) return;

      const titleSource = content.trim() || effectiveAttachments[0]?.name || "";
      const firstUserIndex = messages.findIndex((message) => message.role === "user");
      if (firstUserIndex === messageIndex && shouldAutoRenameAfterFirstTurnEdit(convId, target.content)) {
        // 只有当前标题仍等于旧首条规范化标题时，首条编辑才继续自动改名；
        // 若用户已手工改名，则保留用户自定义标题。
        await updateConversationTitleForMessage(convId, titleSource);
      }

      const truncated = messages.slice(0, messageIndex);
      // 从被编辑消息之前的稳定历史重新发送，确保后续分支完全替换。
      await replayConversation(convId, truncated, content, effectiveAttachments);
    },

    stopConversation: async (convId: number) => {
      try {
        await requestStop(convId);
      } catch {
        // ignore
      }
    },

    // === 停止/重新生成/队列 ===

    stopGeneration: async (tabId: string) => {
      const tabStore = useTabStore.getState();
      const tab = tabStore.tabs.find((t) => t.id === tabId);
      if (!tab) return;
      const convId = (tab.meta as AITabMeta).conversationId;
      if (convId) {
        await requestStop(convId);
      }
    },

    regenerate: async (tabId: string, messageIndex: number) => {
      const tab = useTabStore.getState().tabs.find((t) => t.id === tabId);
      if (!tab) return;
      const convId = (tab.meta as AITabMeta).conversationId;
      if (convId == null) return;

      await get().regenerateConversation(convId, messageIndex);
    },

    regenerateConversation: async (convId: number, messageIndex: number) => {
      const messages = get().conversationMessages[convId] || [];
      if (messageIndex < 0 || messageIndex >= messages.length) return;

      const truncated = messages.slice(0, messageIndex);
      await replayConversation(convId, truncated, "");
    },

    removeFromQueue: async (convId: number, index: number) => {
      const streaming = get().conversationStreaming[convId];
      if (!streaming) return;
      const item = streaming.pendingQueue[index];
      if (!item) return;
      let removed = item.heldLocally === true;
      if (!removed) {
        try {
          removed = await RemoveQueuedAIMessage(convId, item.id);
        } catch {
          return;
        }
      }
      if (!removed) return;
      const current = get().conversationStreaming[convId];
      if (!current) return;
      updateConversation(convId, { pendingQueue: current.pendingQueue.filter((queued) => queued.id !== item.id) });
    },

    interjectQueuedMessage: async (convId: number, queueId: string) => {
      const streaming = get().conversationStreaming[convId];
      if (!streaming?.sending || conversationInterjections.has(convId)) return;
      if (!streaming.pendingQueue.some((item) => item.id === queueId)) return;
      // 先登记再移除：移除期间这一轮若自行结束，done / error 会清掉登记，下面据此放弃停止。
      const interjection = { queueId, stopped: false };
      conversationInterjections.set(convId, interjection);
      // 只在前端的那条不必向后端取回。
      let removed = streaming.pendingQueue.some((item) => item.id === queueId && item.heldLocally);
      if (!removed) {
        try {
          // 必须在停止之前：StopAIGeneration 会释放运行器，之后就无法从后端队列里取出这条了。
          removed = await RemoveQueuedAIMessage(convId, queueId);
        } catch (e) {
          conversationInterjections.delete(convId);
          toast.error(`${i18n.t("ai.interjectFailed")}: ${errorMessage(e)}`);
          return;
        }
      }
      // 没移除成功 = 已在安全点注入（消息已生效）或这一轮已结束，都不必再中断。
      if (!removed || conversationInterjections.get(convId) !== interjection) {
        conversationInterjections.delete(convId);
        return;
      }
      try {
        await requestStop(convId);
      } catch (e) {
        // 停止失败时这条仍在前端队列里，会在这一轮结束时随队列发出。
        conversationInterjections.delete(convId);
        toast.error(`${i18n.t("ai.interjectFailed")}: ${errorMessage(e)}`);
      }
    },

    clearQueue: async (convId: number) => {
      const streaming = get().conversationStreaming[convId];
      if (!streaming || streaming.pendingQueue.length === 0) return;
      let removedIDs: string[];
      try {
        removedIDs = (await ClearQueuedAIMessages(convId)) ?? [];
      } catch {
        return;
      }
      const removed = new Set(removedIDs);
      const current = get().conversationStreaming[convId];
      if (!current) return;
      const rest = current.pendingQueue.filter((item) => !item.heldLocally && !removed.has(item.id));
      if (rest.length === current.pendingQueue.length) return;
      updateConversation(convId, { pendingQueue: rest });
    },

    // === 查询 ===

    isAnySending: () => {
      const { conversationStreaming } = get();
      return Object.values(conversationStreaming).some((s) => s.sending);
    },

    getMessagesByConversationId: (convId: number) => {
      return get().conversationMessages[convId] || [];
    },

    getStreamingByConversationId: (convId: number) => {
      return get().conversationStreaming[convId] || { sending: false, pendingQueue: [] };
    },
  };
});

const SIDEBAR_PERSIST_DEBOUNCE_MS = 300;
let sidebarPersistTimer: ReturnType<typeof setTimeout> | null = null;
let sidebarPersistPending: { tabs: SidebarAITab[]; activeSidebarTabId: string | null } | null = null;

function flushSidebarPersist() {
  if (sidebarPersistTimer) {
    clearTimeout(sidebarPersistTimer);
    sidebarPersistTimer = null;
  }
  if (sidebarPersistPending) {
    const { tabs, activeSidebarTabId } = sidebarPersistPending;
    sidebarPersistPending = null;
    persistSidebarTabs(tabs, activeSidebarTabId);
  }
}

function scheduleSidebarPersist(tabs: SidebarAITab[], activeSidebarTabId: string | null) {
  sidebarPersistPending = { tabs, activeSidebarTabId };
  if (sidebarPersistTimer) return;
  sidebarPersistTimer = setTimeout(() => {
    sidebarPersistTimer = null;
    flushSidebarPersist();
  }, SIDEBAR_PERSIST_DEBOUNCE_MS);
}

function didSidebarStructureChange(next: SidebarAITab[], prev: SidebarAITab[]) {
  if (next.length !== prev.length) return true;
  for (let i = 0; i < next.length; i += 1) {
    const a = next[i];
    const b = prev[i];
    if (
      a.id !== b.id ||
      a.conversationId !== b.conversationId ||
      a.title !== b.title ||
      a.linkedAssetId !== b.linkedAssetId ||
      a.linkedTabId !== b.linkedTabId ||
      a.syncTab !== b.syncTab
    )
      return true;
  }
  return false;
}

persistSidebarTabs(useAIStore.getState().sidebarTabs, useAIStore.getState().activeSidebarTabId);
useAIStore.subscribe((state, prevState) => {
  if (state.sidebarTabs === prevState.sidebarTabs && state.activeSidebarTabId === prevState.activeSidebarTabId) {
    return;
  }
  // 结构性变更（增删 tab/切换激活）需要立刻落盘，避免刷新丢失；
  // 仅 uiState 字段变化（滚动位置、输入草稿）走 debounce，避免高频 localStorage 写入阻塞主线程。
  if (
    state.activeSidebarTabId !== prevState.activeSidebarTabId ||
    didSidebarStructureChange(state.sidebarTabs, prevState.sidebarTabs)
  ) {
    flushSidebarPersist();
    persistSidebarTabs(state.sidebarTabs, state.activeSidebarTabId);
  } else {
    scheduleSidebarPersist(state.sidebarTabs, state.activeSidebarTabId);
  }
});

// 联动方向 A：激活工作区 tab 变化 → 激活绑定它且开了联动的会话；
// 若没有已开联动的会话且当前侧栏停在「未发送、未输入草稿、未手工改过绑定」的空白会话，
// 按 autoLink 设置同步刷新到新激活的工作区资产标签，避免切标签后还得重新手选。
let __lastActiveTabId: string | null = useTabStore.getState().activeTabId;
useTabStore.subscribe((state) => {
  if (state.activeTabId === __lastActiveTabId) return;
  __lastActiveTabId = state.activeTabId;
  if (syncingTabBinding) return;
  const store = useAIStore.getState();
  const target = store.sidebarTabs.find(
    (t) => t.syncTab === true && t.linkedTabId != null && t.linkedTabId === state.activeTabId
  );
  if (target) {
    if (target.id === store.activeSidebarTabId) return;
    syncingTabBinding = true;
    try {
      store.activateSidebarTab(target.id);
    } finally {
      syncingTabBinding = false;
    }
    return;
  }

  if (!getAIAutoLinkActiveTab()) return;
  const activeSidebarTab = store.sidebarTabs.find((t) => t.id === store.activeSidebarTabId);
  if (
    !activeSidebarTab ||
    activeSidebarTab.conversationId != null ||
    manualBlankLinkTabs.has(activeSidebarTab.id) ||
    activeSidebarTab.uiState.inputDraft.content.trim() !== ""
  ) {
    return;
  }
  const autoLink = resolveAutoLinkForActiveWorkspaceTab(store.sidebarTabs, activeSidebarTab.id);
  if (!autoLink || activeSidebarTab.linkedTabId === autoLink.linkedTabId) return;
  useAIStore.setState((current) => ({
    sidebarTabs: yieldNonSyncTabLink(current.sidebarTabs, autoLink.linkedTabId!, activeSidebarTab.id).map((tab) =>
      tab.id === activeSidebarTab.id ? { ...tab, ...autoLink, syncTab: false } : tab
    ),
  }));
});

// 终端重连换 id（connectionId→sessionId）时迁移绑定，使 linkedTabId 跨重连/重启存活。
registerTabReplaceHook((oldId, newId) => {
  const store = useAIStore.getState();
  let changed = false;
  const next = store.sidebarTabs.map((tab) => {
    if (tab.linkedTabId === oldId) {
      changed = true;
      return { ...tab, linkedTabId: newId };
    }
    return tab;
  });
  if (changed) useAIStore.setState({ sidebarTabs: next });
});

if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushSidebarPersist);
  window.addEventListener("pagehide", flushSidebarPersist);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushSidebarPersist();
  });
}

// === Close Hook: clean up when tabStore closes an AI tab ===

registerTabCloseHook((tab) => {
  if (tab.type !== "ai") return;

  const meta = tab.meta as AITabMeta;

  if (meta.conversationId) {
    // 关闭标签前补一次最终快照，避免最后一段对话未落盘。
    // 关闭时流式输出可能仍在进行（streaming=true），必须传 includeStreaming=true 才能
    // 把最后一段 assistant 消息一起落盘；toDisplayMessages 会把未完结的 block 归一为 cancelled。
    persistConversationSnapshot(meta.conversationId, true);
    cleanupConversationIfUnused(meta.conversationId, { ignoreMainTabId: tab.id });
  }

  useAIStore.setState((s) => {
    const { [tab.id]: _, ...newTabStates } = s.tabStates;
    const { [tab.id]: _p, ...pendingProviderByTab } = s.pendingProviderByTab;
    const { [tab.id]: _m, ...pendingModelByTab } = s.pendingModelByTab;
    const { [tab.id]: _r, ...pendingReasoningByTab } = s.pendingReasoningByTab;
    const { [tab.id]: _pm, ...pendingPermissionModeByTab } = s.pendingPermissionModeByTab;
    const { [tab.id]: _att, ...pendingAttachmentsByTab } = s.pendingAttachmentsByTab;
    return {
      tabStates: newTabStates,
      pendingProviderByTab,
      pendingModelByTab,
      pendingReasoningByTab,
      pendingPermissionModeByTab,
      pendingAttachmentsByTab,
    };
  });
});

// === Restore Hook: load AI settings and restore conversation tabs ===

async function restoreAITabs(tabs: Tab[]) {
  // 启动时统一走 checkConfigured：一处加载 configured / providerName / modelName /
  // activeProviderId 以及可切换的 providers 列表（#246 的模型切换器依赖它在启动时就绪；
  // 从前这里只内联判定 GetActiveAIProvider 并置 configured，providers 永远不会在启动时加载）。
  await useAIStore.getState().checkConfigured();
  if (!useAIStore.getState().configured) {
    return;
  }

  const store = useAIStore.getState();
  await store.fetchConversations();

  if (tabs.length > 0) {
    const { conversations } = store;
    const tabStore = useTabStore.getState();
    for (const tab of tabs) {
      const meta = tab.meta as AITabMeta;
      if (meta.conversationId) {
        if (!conversations.some((c) => c.ID === meta.conversationId)) {
          tabStore.closeTab(tab.id);
          continue;
        }
        try {
          const displayMsgs = await LoadConversationMessages(meta.conversationId);
          const messages = convertDisplayMessages(displayMsgs);
          useAIStore.setState((s) => ({
            tabStates: { ...s.tabStates, [tab.id]: {} },
            conversationMessages: { ...s.conversationMessages, [meta.conversationId!]: messages },
            conversationStreaming: {
              ...s.conversationStreaming,
              [meta.conversationId!]: { sending: false, pendingQueue: [] },
            },
          }));
          rememberLoadedConversation(meta.conversationId, messages);
          const conv = conversations.find((c) => c.ID === meta.conversationId);
          if (conv && conv.Title !== tab.label) {
            tabStore.updateTab(tab.id, { label: conv.Title, meta: { ...meta, title: conv.Title } });
          }
        } catch {
          tabStore.closeTab(tab.id);
        }
      } else {
        useAIStore.setState((s) => ({
          tabStates: { ...s.tabStates, [tab.id]: {} },
        }));
      }
    }
  }
}

registerTabRestoreHook("ai", (tabs) => {
  restoreAITabs(tabs).catch(() => {});
});

// === Shutdown Flush: 关窗前兜底落盘所有活跃会话 ===

// flushAllConversations 同步发起所有会话落盘（fire-and-forget）。
// beforeunload 场景用这个：页面即将销毁，没法 await Promise，只能靠 postMessage 已经送达 Go 端。
function flushAllConversations() {
  const allMsgs = useAIStore.getState().conversationMessages;
  for (const convIdStr of Object.keys(allMsgs)) {
    const convId = Number(convIdStr);
    if (!convId) continue;
    persistNow(convId, true);
  }
}

// flushAllConversationsAsync 等待所有会话落盘完成后返回。
// Wails OnBeforeClose 场景用这个：后端在等 ai:flush-done 回执再放行。
async function flushAllConversationsAsync(): Promise<void> {
  const allMsgs = useAIStore.getState().conversationMessages;
  const promises: Promise<void>[] = [];
  for (const convIdStr of Object.keys(allMsgs)) {
    const convId = Number(convIdStr);
    if (!convId) continue;
    promises.push(persistConversationSnapshot(convId, true));
  }
  await Promise.all(promises);
}

// beforeunload 在 Wails v2 WebView 里通常不会触发（WebView 被直接销毁，不走 navigation 卸载流程），
// 但保留作为兜底：极端场景（开发者工具刷新、devserver 热更新、WebView 异常重启）下仍可能派发。
// 主路径是 OnBeforeClose 的 ai:flush-all/ai:flush-done ack 机制，不要依赖 beforeunload。
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", flushAllConversations);
}

// Wails OnBeforeClose 会 emit ai:flush-all，前端等所有 IPC 回执到位后
// 再 emit ai:flush-done 通知后端放行，避免后端暴力 sleep。
EventsOn("ai:flush-all", () => {
  flushAllConversationsAsync().finally(() => {
    EventsEmit("ai:flush-done");
  });
});

// === AI Send on Enter 设置 ===

const SEND_ON_ENTER_KEY = "ai_send_on_enter";

export function getAISendOnEnter(): boolean {
  const val = localStorage.getItem(SEND_ON_ENTER_KEY);
  return val === null ? true : val === "true";
}

export function setAISendOnEnter(value: boolean) {
  localStorage.setItem(SEND_ON_ENTER_KEY, String(value));
  window.dispatchEvent(new Event("ai-send-on-enter-change"));
}

export function useAISendOnEnter(): boolean {
  const [value, setValue] = useState(getAISendOnEnter);
  useEffect(() => {
    const handler = () => setValue(getAISendOnEnter());
    window.addEventListener("ai-send-on-enter-change", handler);
    return () => window.removeEventListener("ai-send-on-enter-change", handler);
  }, []);
  return value;
}

// === 新建对话自动关联当前工作区标签设置（默认开启） ===

const AUTO_LINK_ACTIVE_TAB_KEY = "ai_auto_link_active_tab";

export function getAIAutoLinkActiveTab(): boolean {
  const val = localStorage.getItem(AUTO_LINK_ACTIVE_TAB_KEY);
  return val === null ? true : val === "true";
}

export function setAIAutoLinkActiveTab(value: boolean) {
  localStorage.setItem(AUTO_LINK_ACTIVE_TAB_KEY, String(value));
  window.dispatchEvent(new Event("ai-auto-link-active-tab-change"));
}

export function useAIAutoLinkActiveTab(): boolean {
  const [value, setValue] = useState(getAIAutoLinkActiveTab);
  useEffect(() => {
    const handler = () => setValue(getAIAutoLinkActiveTab());
    window.addEventListener("ai-auto-link-active-tab-change", handler);
    return () => window.removeEventListener("ai-auto-link-active-tab-change", handler);
  }, []);
  return value;
}
