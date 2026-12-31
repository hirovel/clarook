// provider 错误归一:各家 status/body 形态不同,这里统一成一个可判定"能否重试 / 是否溢出"的错误对象。
import type { Usage } from "../events.js";

/** 保留原文,只补充规范错误码;不展开原因中的正文、地址或请求对象。 */
export function errorMessage(error: unknown): string {
  let message = "Unknown error";
  try {
    message = String(error instanceof Error ? error.message : error);
    const codes = errorCodes(error).filter((code) => !message.includes(code));
    return codes.length ? `${message} [${codes.join(", ")}]` : message;
  } catch {
    // 错误对象的转换和元数据 getter 也可能抛错;保留已经取得的原文。
    return message;
  }
}

/** 显示与网络判定读取同一条原因链,不依赖文案恰好包含错误码。 */
function errorCodes(error: unknown): string[] {
  const codes: string[] = [];
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  // 网络错误可能包含多地址 AggregateError,也可能形成循环原因链。
  while (pending.length && seen.size < 8) {
    const value = pending.shift();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    const entry = value as { code?: unknown; cause?: unknown; errors?: unknown };
    if (
      typeof entry.code === "string" &&
      /^[A-Z][A-Z0-9_]{1,63}$/.test(entry.code) &&
      !codes.includes(entry.code)
    )
      codes.push(entry.code);
    if (entry.cause) pending.push(entry.cause);
    if (Array.isArray(entry.errors)) pending.push(...entry.errors.slice(0, 8));
  }
  return codes;
}

export const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|x-api-key|api-key|cookie)$/i;

/** 有的端点在报错里回显请求头。错误文字随后会进会话日志、界面与导出页面:把请求发出的凭据换成占位。 */
export function redactCredentials(text: string, headers: Record<string, string>): string {
  let clean = text;
  for (const [name, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADER.test(name)) continue;
    const sent = value.trim();
    for (const secret of [sent, sent.replace(/^\S+\s+/, "")]) {
      if (secret.length < 8) continue;
      clean = clean.replaceAll(secret, "[redacted credential]");
      // 错误文字截断过:末尾可能只剩凭据的前一段。
      for (let n = secret.length - 1; n >= 8; n--)
        if (clean.endsWith(secret.slice(0, n)))
          clean = `${clean.slice(0, -n)}[redacted credential]`;
    }
  }
  return clean;
}

export class ProviderError extends Error {
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly body: string | undefined;
  /** 只补用量的包装保留原分类,避免把网络或宿主错误误报成流错误。 */
  readonly kind: ErrorKind | undefined;
  /** 供应商已返回的用量;输出失败也要让调用者保留已知开销。 */
  readonly usage: Usage | undefined;

  constructor(
    message: string,
    opts: {
      status?: number;
      retryable?: boolean;
      retryAfterMs?: number;
      body?: string;
      kind?: ErrorKind;
      usage?: Usage;
    } = {},
  ) {
    super(message);
    this.name = "ProviderError";
    this.status = opts.status;
    this.retryable =
      opts.retryable ?? (opts.status !== undefined && retryableStatus(opts.status, opts.body));
    this.retryAfterMs = opts.retryAfterMs;
    this.body = opts.body;
    this.kind = opts.kind;
    this.usage = opts.usage;
  }
}

/** 账户没有余额:402,或 OpenAI 用 429 加 insufficient_quota 表示的配额用尽。等多久都不会好。 */
function outOfCredit(status: number | undefined, body: string | undefined): boolean {
  return status === 402 || (status === 429 && /insufficient_quota/.test(body ?? ""));
}

/** 各家与两大 SDK 一致的可重试状态码集合。 */
function retryableStatus(status: number, body: string | undefined): boolean {
  if (outOfCredit(status, body)) return false;
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** 从响应头解析 retry-after(毫秒优先,其次秒或 HTTP 日期)。数字可带小数;负数没有意义,当作没给。 */
export function parseRetryAfter(headers: Headers): number | undefined {
  const number = /^-?\d+(?:\.\d+)?$/;
  const ms = headers.get("retry-after-ms");
  if (ms && number.test(ms) && Number(ms) >= 0) return Number(ms);
  const ra = headers.get("retry-after");
  if (!ra) return undefined;
  // 先认数字再认日期:Date.parse 会把 "1.5" 与 "-1" 读成过去的某一天,等于不等待。
  if (number.test(ra)) return Number(ra) >= 0 ? Number(ra) * 1000 : undefined;
  const date = Date.parse(ra);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** 网络层失败(连接拒绝、DNS、读流中断)与流提前结束都可重试。 */
export function isRetryable(err: unknown): boolean {
  if (err instanceof ProviderError) return err.retryable;
  if (err instanceof Error) {
    if (err.name === "AbortError") return false;
    return (
      /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|stream ended/i.test(
        err.message,
      ) ||
      errorCodes(err).some((code) =>
        /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_(SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT))$/.test(
          code,
        ),
      )
    );
  }
  return false;
}

// 文案表对照 pi 1.10.0 的 ai/src/utils/overflow.ts;宽的一条已覆盖 pi 的窄写法时不重复列。
const OVERFLOW = [
  /prompt (?:is )?too long/i, // Anthropic、z.ai;也覆盖 Ollama 的 "prompt too long; exceeded max context length"
  /prompt exceeds max length/i, // z.ai 国内端点
  /(?<![a-z0-9_])request_too_large(?![a-z0-9_])/i, // Anthropic 请求体超限的错误码;更长标识符里的不算
  /decoded body exceeds \d+ bytes/i, // OpenCode Go 请求体超限,以 400 返回
  /input (?:is )?too long/i, // Amazon Bedrock 等;不带 is 的是 "Input too long: model context limit …"
  /context window/i, // OpenAI "exceeds the context window"、LiteLLM "Context Window exceeded"、MiniMax
  /maximum context length/i, // OpenAI 与兼容代理、LiteLLM、OpenRouter、Mistral
  /exceeds? the (?:model(?:'?s)? )?(?:maximum )?context/i, // OpenAI 兼容服务的其他写法,如 "exceed the model context limit"
  /input token count.*exceeds the maximum/i, // Gemini
  /maximum prompt length is \d+/i, // xAI
  /reduce the length of the messages/i, // Groq
  /exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i, // OpenRouter 的 Poolside
  /input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i, // Together
  /token count of \d+ exceeds the limit of \d+/i, // GitHub Copilot
  /exceeds the available context size/i, // llama.cpp 服务器
  /greater than the context length/i, // LM Studio
  /exceeded model token limit/i, // Kimi For Coding
  /prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i, // DS4 服务器
  /model_context_window_exceeded/i, // z.ai、Anthropic 的结束理由出现在错误文案里
  /range of input length should be/i, // DashScope / Qwen
  /context[_ ]length[_ ]exceeded/i, // 通用
  /too many tokens/i, // 通用
  /token limit exceeded/i, // 通用
  // HTTP 413 只看开头的状态:Clarook 自己的 "provider 413:"、SDK 原文 "413 …"、"xxx API error (413):"。
  /^(?:[\w -]+ API error \(413\):|(?:provider )?413(?:\s|:|$))/i,
];
// 限流不是溢出:Bedrock 限流原文 "Too many tokens, please wait" 会撞上通用的 too many tokens。
const NOT_OVERFLOW = [/rate.?limit/i, /too many requests/i, /quota/i, /throttl/i];

/**
 * 上下文溢出识别:没有跨家统一错误码,只能靠文案库 + 反例排除。
 * 必须在重试判定之前处理 —— 溢出重试永远不会成功。
 * 状态码先于文案:429 是限流,不论正文写什么;413 是请求体超限,不论正文写什么。
 */
export function isContextOverflow(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const status = err instanceof ProviderError ? err.status : undefined;
  if (status === 429) return false;
  const text = `${err.message} ${err instanceof ProviderError ? (err.body ?? "") : ""}`;
  if (NOT_OVERFLOW.some((re) => re.test(text))) return false;
  return status === 413 || OVERFLOW.some((re) => re.test(text));
}

/**
 * 错误分类:每个失败都有一个名字,界面据此给出下一步。分类只看状态码、错误名与文案,不猜。
 * aborted 单列:它不是失败,是用户的决定。
 */
export type ErrorKind =
  | "auth"
  | "not_found"
  | "rate_limit"
  | "no_credit"
  | "overflow"
  | "bad_request"
  | "server"
  | "network"
  | "stream"
  | "aborted"
  | "unknown";

export function classifyError(err: unknown): ErrorKind {
  if (!(err instanceof Error)) return "unknown";
  if (err instanceof ProviderError && err.kind) return err.kind;
  if (err.name === "AbortError") return "aborted";
  if (isContextOverflow(err)) return "overflow";
  if (err instanceof ProviderError) {
    const s = err.status;
    if (s === 401 || s === 403) return "auth";
    if (s === 404) return "not_found";
    if (outOfCredit(s, err.body)) return "no_credit";
    if (s === 429) return "rate_limit";
    if (s !== undefined && s >= 500) return "server";
    if (s !== undefined && s >= 400) return "bad_request";
    if (/stream|stalled/i.test(err.message)) return "stream";
    if (/overloaded/i.test(err.message)) return "server";
    return "unknown";
  }
  if (isRetryable(err)) return "network";
  return "unknown";
}

/**
 * 供应商原话:响应体多半是 JSON,取 error.message(OpenAI / Anthropic / DeepSeek 都是这个形状);
 * 不是 JSON 就取正文前 300 字。给人看的是原话,不是我们的转述。
 */
export function providerMessage(err: unknown): string | undefined {
  return err instanceof ProviderError && err.body ? bodyMessage(err.body) : undefined;
}

/** 响应体里给人看的那一句。 */
export function bodyMessage(raw: string): string {
  const body = raw.trim();
  try {
    const j = JSON.parse(body) as { error?: { message?: string; type?: string; code?: string } };
    const m = j.error?.message;
    if (m)
      return `${m}${j.error?.type || j.error?.code ? ` (${j.error?.type ?? j.error?.code})` : ""}`;
  } catch {
    // 非 JSON:落到下面
  }
  // 网关与代理的出错页是 HTML:只取标题。
  const page = /^(?:<!doctype html|<html)/i.test(body)
    ? /<title[^>]*>([^<]{1,300})/i.exec(body.slice(0, 4096))?.[1]?.trim()
    : undefined;
  if (page) return page;
  return body.length > 300 ? `${body.slice(0, 300)}…` : body;
}

/** 下一步该做什么。英文,与界面一致;每条都指向一个具体动作。 */
export function hintFor(
  kind: ErrorKind,
  ctx: { providerName?: string; model?: string } = {},
): string {
  const p = ctx.providerName ?? "the provider";
  switch (kind) {
    case "auth":
      return `Check the API key for ${p}: open /login, or set its apiKeyEnv variable.`;
    case "not_found":
      return `Model ${ctx.model ?? ""} was not found. Open /model to choose an available model or query ${p}.`;
    case "rate_limit":
      return "Rate limited. Wait a moment and send again, or switch model.";
    case "no_credit":
      return `The account at ${p} has no credit or quota left. Add credit there, or switch model with /model.`;
    case "overflow":
      return "Context is too long. Open Alt+E to inspect or exclude messages; /compact can try another summary, or choose a larger model.";
    case "bad_request":
      return "The provider rejected the request body. Open Ctrl+R → wire JSON for this request and compare with the provider's docs; extraBody and effort are the usual suspects.";
    case "server":
      return "Provider-side failure. Try again later or switch model.";
    case "network":
      return "Network failure reaching the provider. Check connectivity, proxy, and baseUrl in the config.";
    case "stream":
      return "The stream stopped before the response was complete. Raise stallTimeoutMs for slow relays, or retry.";
    case "aborted":
      return "Interrupted by you.";
    default:
      return "Unclassified. The raw error is in Ctrl+R → received for this request.";
  }
}
