import i18n from "../i18n";

// ErrorKind: AI 对话错误分类。
// proxy                 — 连网络代理失败（连不上、认证被拒、代理返回错误），文案指向「设置 → 网络」
// rate_limit            — 429 / 限流
// server                — 5xx / 服务暂不可用
// network               — 连接抖动、超时、TLS 握手失败、EOF
// auth                  — 401/403 / API Key 无效（cago 默认不重试，UI 直接呈现）
// unsupported_reasoning — 400 / 上游不支持思考参数或所选思考等级无效，引导调低或关闭后重试
// interrupted           — 重试进行中被用户关闭 tab / 切会话 / 应用退出 时落盘的中断标记
// unknown               — 未命中任何模式，按原文展示
export type ErrorKind =
  "proxy" | "rate_limit" | "server" | "network" | "auth" | "unsupported_reasoning" | "interrupted" | "unknown";

const I18N_KEY_BY_KIND: Record<ErrorKind, string> = {
  proxy: "ai.error.proxy",
  rate_limit: "ai.error.rate_limit",
  server: "ai.error.server",
  network: "ai.error.network",
  auth: "ai.error.auth",
  unsupported_reasoning: "ai.error.unsupported_reasoning",
  interrupted: "ai.error.interrupted",
  unknown: "ai.error.unknown",
};

const REASONING_PARAM_RE =
  /reasoning_effort|reasoning\.effort|reasoning\.summary|output_config|budget_tokens|extended\s+thinking|adaptive\s+thinking|thinking\.type|thinking\s+(?:is\s+)?not\s+supported|reasoning\s+(?:is\s+)?not\s+supported|["'`]reasoning["'`]/i;
const REASONING_REJECT_RE =
  /\b400\b|bad\s+request|unsupported|invalid|not\s+supported|unknown\s+(?:parameter|field)|unrecognized|extra\s+inputs?\s+are\s+not\s+permitted|not\s+permitted|input\s+should\s+be/i;

// 匹配优先级遵循 README 的从高到低顺序：
// proxy 最先（Go 的代理错误带 proxyconnect / socks connect 前缀，认证失败的原文含 authentication，会被 auth 误捞；
// HTTP 代理拒绝 CONNECT 时 net/http 只报代理给的原因短语，如 `Post "url": Bad Gateway`，会被 server 误捞；
// 状态行没有原因短语时报 `unknown status code`，短语为空时冒号后什么也没有——
// 服务端自己的响应不会是这个形状：SDK 报成 `POST "url": 502 ...`，传输层错误按 Go 惯例小写，唯一的例外 EOF 留给 network），
// auth 优先于 rate_limit/server（避免 401 被 5xx 关键字误捞），
// rate_limit/network 优先于 unsupported_reasoning/server，
// unsupported_reasoning 优先于 server/unknown（上游返回 400 且指明思考参数不支持/无效时，引导调低思考深度或改为「默认」）。
const PATTERNS: Array<{ kind: ErrorKind; match: (text: string) => boolean }> = [
  { kind: "proxy", match: (text) => /proxyconnect|socks connect|proxy authentication required/i.test(text) },
  {
    kind: "proxy",
    match: (text) => /^[A-Z][a-z]+ "[^"]*":(?: (?!EOF$)[A-Z][^:"]*| unknown status code)?$/.test(text),
  },
  {
    kind: "auth",
    match: (text) => /\b(401|403)\b|api[\s._-]?key|invalid_api|authentication|unauthorized/i.test(text),
  },
  { kind: "rate_limit", match: (text) => /\b429\b|too many|rate[\s._-]?limit/i.test(text) },
  {
    kind: "network",
    match: (text) => /timeout|EOF|connection reset|broken pipe|i\/o timeout|tls handshake/i.test(text),
  },
  {
    kind: "unsupported_reasoning",
    match: (text) => REASONING_PARAM_RE.test(text) && REASONING_REJECT_RE.test(text),
  },
  {
    kind: "server",
    match: (text) => /\b5\d{2}\b|service unavailable|bad gateway|gateway timeout|server error/i.test(text),
  },
];

export interface ClassifiedError {
  kind: ErrorKind;
  message: string;
}

// classifyError 把原始 error 文本归类成 ErrorKind + 友好标题。
// 显式传入 kind 时跳过正则（用于 interrupted 路径），message 仍走 i18n。
export function classifyError(raw: string | undefined | null, explicitKind?: ErrorKind): ClassifiedError {
  const text = (raw ?? "").trim();
  let kind: ErrorKind = explicitKind ?? "unknown";
  if (!explicitKind) {
    for (const { kind: k, match } of PATTERNS) {
      if (match(text)) {
        kind = k;
        break;
      }
    }
  }
  const message = i18n.t(I18N_KEY_BY_KIND[kind]);
  return { kind, message };
}
