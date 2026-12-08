export type AIProtocolType = "openai" | "openai_responses" | "anthropic";

export type ReasoningEffort = "none" | "low" | "medium" | "high" | "xhigh" | "max";

export interface ProviderModelValue {
  id: string;
  displayName?: string;
  maxOutputTokens: number;
  contextWindow: number;
}

export function getModelDisplayName(m: { id: string; displayName?: string }): string {
  return m.displayName?.trim() || m.id;
}

export interface AIProtocolMeta {
  id: AIProtocolType;
  labelKey: string;
  shortLabelKey: string;
  defaultApiBase: string;
  supportsMaxReasoning: boolean;
}

export const AI_PROTOCOLS: readonly AIProtocolMeta[] = [
  {
    id: "openai",
    labelKey: "settings.openai",
    shortLabelKey: "settings.openaiShort",
    defaultApiBase: "https://api.openai.com/v1",
    supportsMaxReasoning: false,
  },
  {
    id: "openai_responses",
    labelKey: "settings.openaiResponses",
    shortLabelKey: "settings.openaiResponsesShort",
    defaultApiBase: "https://api.openai.com/v1",
    supportsMaxReasoning: false,
  },
  {
    id: "anthropic",
    labelKey: "settings.anthropic",
    shortLabelKey: "settings.anthropicShort",
    defaultApiBase: "https://api.anthropic.com",
    supportsMaxReasoning: true,
  },
] as const;

const BASE_REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh"];
const ANTHROPIC_REASONING_EFFORTS: readonly ReasoningEffort[] = ["none", "low", "medium", "high", "xhigh", "max"];

const KNOWN_NON_REASONING_PREFIXES: readonly string[] = [
  "gpt-4o",
  "gpt-4o-mini",
  "chatgpt-4o",
  "gpt-4-turbo",
  "gpt-4",
  "gpt-3.5",
  "claude-3-5-haiku",
  "claude-3.5-haiku",
  "claude-3-5-sonnet",
  "claude-3.5-sonnet",
  "claude-3-haiku",
  "claude-3-sonnet",
  "claude-3-opus",
  "deepseek-chat",
  "gemini-2.0-flash",
];

function matchesModelFamily(model: string, prefix: string): boolean {
  return model === prefix || model.startsWith(`${prefix}-`) || model.startsWith(`${prefix}:`);
}

export function getProtocolMeta(type?: string | null): AIProtocolMeta {
  const normalized = type?.trim().toLowerCase();
  return AI_PROTOCOLS.find((protocol) => protocol.id === normalized) ?? AI_PROTOCOLS[0];
}

export function getAllowedReasoningEfforts(protocolType?: string | null): readonly ReasoningEffort[] {
  return getProtocolMeta(protocolType).supportsMaxReasoning ? ANTHROPIC_REASONING_EFFORTS : BASE_REASONING_EFFORTS;
}

export function normalizeReasoningEffortForProtocol(
  protocolType: string | undefined | null,
  effort?: string | null
): ReasoningEffort {
  const normalized = effort?.trim().toLowerCase();
  if (!normalized) return "none";
  if (normalized === "max") {
    return getProtocolMeta(protocolType).supportsMaxReasoning ? "max" : "high";
  }
  if (BASE_REASONING_EFFORTS.includes(normalized as ReasoningEffort)) {
    return normalized as ReasoningEffort;
  }
  return "none";
}

export function isKnownNonReasoningModel(model: string): boolean {
  const normalized = model.trim().toLowerCase();
  if (!normalized) return false;
  const slashIdx = normalized.lastIndexOf("/");
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  if (!base || base.includes("thinking") || base.includes("reasoner")) {
    return false;
  }
  return KNOWN_NON_REASONING_PREFIXES.some((prefix) => matchesModelFamily(base, prefix));
}

export function resolveProviderModels(provider: {
  model?: string;
  models?: Array<{ id: string; displayName?: string; maxOutputTokens?: number; contextWindow?: number }>;
}): ProviderModelValue[] {
  const result: ProviderModelValue[] = [];
  const seen = new Set<string>();

  for (const item of provider.models ?? []) {
    const id = item.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const rawDisplayName = item.displayName?.trim();
    const displayName = rawDisplayName && rawDisplayName !== id ? rawDisplayName : undefined;
    result.push({
      id,
      ...(displayName ? { displayName } : {}),
      maxOutputTokens: item.maxOutputTokens ?? 0,
      contextWindow: item.contextWindow ?? 0,
    });
  }

  if (result.length > 0) {
    return result;
  }

  const defaultModel = provider.model?.trim() ?? "";
  if (defaultModel) {
    return [{ id: defaultModel, maxOutputTokens: 0, contextWindow: 0 }];
  }
  return [];
}
