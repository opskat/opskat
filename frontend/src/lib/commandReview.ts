import type { TFunction } from "i18next";

// 命令的模型审核（辅助审批 / Autopilot）在前端用到的类型与纯函数。
// 取值与后端 internal/model/entity/policy/permission_mode.go、internal/ai/aictx/review.go 一致。

/** 资产 / 分组上的权限模式；空字符串表示沿用上级分组。 */
export type PermissionMode = "" | "default" | "assisted" | "autopilot";
/** 生效的权限模式（沿用已经解析过）。 */
export type EffectivePermissionMode = Exclude<PermissionMode, "">;

/** AI 助手会话级权限模式，与后端 policy.SessionPermissionMode* 一致。 */
export type SessionPermissionMode = "ask" | "allowlist" | "assisted";

export const SESSION_PERMISSION_MODES: readonly SessionPermissionMode[] = ["ask", "allowlist", "assisted"];

/** 会话上选定的权限模式；空字符串表示没选过，跟随资产（见 followedPermissionMode）。 */
export type SessionPermissionChoice = "" | SessionPermissionMode;

export const SESSION_PERMISSION_CHOICES: readonly SessionPermissionChoice[] = ["", ...SESSION_PERMISSION_MODES];

const VALID_SESSION_PERMISSION_MODES = new Set<string>(SESSION_PERMISSION_MODES);

export function isValidSessionPermissionMode(mode?: string | null): mode is SessionPermissionMode {
  return typeof mode === "string" && VALID_SESSION_PERMISSION_MODES.has(mode);
}

export function normalizeSessionPermissionMode(mode?: string | null): SessionPermissionMode {
  return isValidSessionPermissionMode(mode) ? mode : "allowlist";
}

/** 一次模型审核的结果，对应后端 aictx.ReviewInfo 的 JSON。 */
export interface ReviewInfo {
  mode: "assisted" | "autopilot"; // 触发审核的权限模式
  outcome: string; // pass / reject / fail / skipped（没有送审）
  reason?: string; // 审核失败、没有送审的原因
  failed?: string[]; // 审核未通过时没满足条件的题目
  scores?: Record<string, number>; // 未通过题目回答"是"的概率
  duration_ms?: number;
  cached?: boolean;
  attempts?: number; // 调用模型的次数，超时或连接出错时会重试
  extension?: string; // 做出判断的审核扩展
  version?: string;
  failed_names?: Record<string, Record<string, string>>; // 审核扩展为未通过的题目声明的名称：题目 id → 语言 → 名称
}

const REVIEW_FAIL_REASONS: readonly string[] = [
  "not_configured",
  "invalid_api_key",
  "timeout",
  "too_long",
  "unparseable",
  "undecodable",
  "unavailable",
  "invalid_result",
  "no_reviewer",
  "reviewer_unavailable",
  "policy_unparseable",
  "no_command",
  "secret_value",
  "unclassified",
  "piped_input",
];

/**
 * 题目的显示名：按界面语言取审核扩展声明的名称（没有这种语言时用英文，与后端 reviewQuestionLabel 一致），
 * 都没有就显示题目 id。
 */
export function questionLabel(review: ReviewInfo, question: string, lang: string): string {
  return localizedName(review.failed_names?.[question], lang) ?? question;
}

/** 审核扩展声明的题目名称按界面语言取：中文界面优先 zh-CN，否则用英文；都没有时为 undefined。 */
export function localizedName(names: Record<string, string> | undefined, lang: string): string | undefined {
  if (!names) return undefined;
  if (lang.startsWith("zh") && names["zh-CN"]) return names["zh-CN"];
  return names.en || undefined;
}

/** 把审核结果写成一句话，例如"模型审核未通过（可能中断服务）"。lang 是界面语言，用来取审核扩展声明的题目名称。 */
export function reviewSummary(t: TFunction, review: ReviewInfo, lang: string): string {
  if (review.outcome === "pass") return t("commandReview.summary.pass");
  if (review.outcome === "reject") {
    const detail = (review.failed ?? [])
      .map((q) => questionLabel(review, q, lang))
      .join(t("commandReview.listSeparator"));
    return t("commandReview.summary.reject", { detail });
  }
  if (review.outcome === "skipped")
    return t("commandReview.summary.skipped", { detail: failReasonLabel(t, review.reason) });
  return t("commandReview.summary.fail", { detail: failReasonLabel(t, review.reason) });
}

/** 在审核结果前写上触发审核的权限模式，例如"Autopilot · 模型审核通过"，审计里用来区分是哪种模式审的。 */
export function reviewWithMode(t: TFunction, review: ReviewInfo, lang: string): string {
  return t("commandReview.withMode", {
    mode: t(`commandReview.mode.${review.mode}`),
    summary: reviewSummary(t, review, lang),
  });
}

/** 解析审计记录里存的审核结果 JSON；不是合法的审核结果时返回 null，由调用方原样显示。 */
export function parseReviewInfo(raw: string): ReviewInfo | null {
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && typeof (v as ReviewInfo).outcome === "string") return v as ReviewInfo;
  } catch {
    // 不是合法 JSON：交给调用方原样显示
  }
  return null;
}

/** 审核失败原因的文案；未知原因按服务不可用显示。 */
export function failReasonLabel(t: TFunction, reason: string | undefined): string {
  const known = reason && REVIEW_FAIL_REASONS.includes(reason) ? reason : "unavailable";
  return t(`commandReview.reason.${known}`);
}

// 审核器在这里用不了的原因，与后端 reviewerreg.Unusable* 一致。
const REVIEWER_UNUSABLE_REASONS: readonly string[] = [
  "not_running",
  "digest_mismatch",
  "store_required",
  "no_install_record",
  "check_failed",
];

/** 审核器用不了的原因的文案；未知原因按资格检查失败显示。 */
export function unusableReasonLabel(t: TFunction, reason: string | undefined): string {
  const known = reason && REVIEWER_UNUSABLE_REASONS.includes(reason) ? reason : "check_failed";
  return t(`commandReview.settings.unusableReason.${known}`);
}

interface GroupLike {
  ID: number;
  ParentID: number;
  Name: string;
  permissionMode?: string;
}

/** 沿用得到的权限模式，以及它来自哪个分组；没有分组设置时 from 为 null，按默认处理。 */
export interface InheritedPermissionMode<G extends GroupLike = GroupLike> {
  mode: EffectivePermissionMode;
  from: G | null;
}

/** 从 groupId 起沿分组链向上找第一个设置了权限模式的分组；通过 visited 集合防止成环死循环，都没有就是默认。 */
export function resolveInheritedPermissionMode<G extends GroupLike>(
  groupId: number,
  groups: readonly G[]
): InheritedPermissionMode<G> {
  const byId = new Map(groups.map((g) => [g.ID, g]));
  const visited = new Set<number>();
  let id = groupId;
  while (id > 0 && !visited.has(id)) {
    visited.add(id);
    const g = byId.get(id);
    if (!g) break;
    if (g.permissionMode) return { mode: g.permissionMode as EffectivePermissionMode, from: g };
    id = g.ParentID;
  }
  return { mode: "default", from: null };
}

const PERMISSION_MODE_PERMISSIVENESS: Record<EffectivePermissionMode, number> = {
  default: 0,
  assisted: 1,
  autopilot: 2,
};

/** 解析资产当前生效的权限模式（自身显式配置优先，否则沿所属分组链向上继承）。 */
export function resolveEffectivePermissionMode<G extends GroupLike>(
  asset: { GroupID?: number; permissionMode?: string },
  groups: readonly G[]
): EffectivePermissionMode {
  if (asset.permissionMode) return asset.permissionMode as EffectivePermissionMode;
  return resolveInheritedPermissionMode(asset.GroupID || 0, groups).mode;
}

/** 判断迁移后的权限模式是否比之前更宽松（default < assisted < autopilot）。 */
export function isMorePermissiveMode(before: EffectivePermissionMode, after: EffectivePermissionMode): boolean {
  return PERMISSION_MODE_PERMISSIVENESS[after] > PERMISSION_MODE_PERMISSIVENESS[before];
}

/**
 * 解析资产或上级分组链上是否显式设置了权限上限；均未设置时返回 null（跟随会话权限模式）。
 */
export function resolveAssetExplicitPermissionMode<G extends GroupLike>(
  asset: { GroupID?: number; permissionMode?: string } | undefined | null,
  groups: readonly G[]
): EffectivePermissionMode | null {
  if (!asset) return null;
  if (asset.permissionMode) return asset.permissionMode as EffectivePermissionMode;
  const inherited = resolveInheritedPermissionMode(asset.GroupID || 0, groups);
  return inherited.from ? inherited.mode : null;
}

/**
 * 结合会话模式与资产/分组显式权限上限，计算实际生效模式（与后端 EffectiveSessionPermissionMode 保持一致）。
 */
export function effectiveSessionPermissionMode(
  sessionMode: SessionPermissionMode,
  assetCeiling: EffectivePermissionMode | null
): SessionPermissionMode | "autopilot" {
  const mode = normalizeSessionPermissionMode(sessionMode);
  if (assetCeiling == null || assetCeiling === "assisted") return mode;
  if (assetCeiling === "autopilot") {
    return mode === "assisted" ? "autopilot" : mode;
  }
  return mode === "ask" ? "ask" : "allowlist";
}

/**
 * 会话没选权限模式时资产实际按什么执行：资产或分组设置了模型审核就照它的来，其余用默认会话模式
 * （与后端 permission.effectivePermissionModeOf 保持一致）。
 */
export function followedPermissionMode(
  defaultMode: SessionPermissionMode,
  assetMode: EffectivePermissionMode | null
): SessionPermissionMode | "autopilot" {
  if (assetMode === "assisted" || assetMode === "autopilot") return assetMode;
  return effectiveSessionPermissionMode(defaultMode, assetMode);
}

/** 当前会话权限模式是否被资产/分组显式权限上限收紧。 */
export function isSessionModeCapped(
  sessionMode: SessionPermissionMode,
  assetCeiling: EffectivePermissionMode | null
): boolean {
  if (assetCeiling == null) return false;
  return effectiveSessionPermissionMode(sessionMode, assetCeiling) !== normalizeSessionPermissionMode(sessionMode);
}
