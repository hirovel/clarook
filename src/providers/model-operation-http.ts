import type { Usage } from "../events.js";
import type { ModelOperationResult } from "../model.js";
import { requestBody } from "./http.js";

// 非聊天模型操作共用的一次 HTTP 请求:OpenAI 的 Decisions 与 Images、聊天模型作分类器、决策模型端点都走这里。
// 结果分三种:success、error(服务端明确拒绝)、unknown(没有收到完整回应,请求可能已被执行并计费)。
export const OPENAI_OPERATIONS_BASE = "https://api.openai.com/v1";

export function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 用量字段:非负安全整数。 */
export function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const LIMIT_EXCEEDED = "response exceeded the byte limit.";

async function boundedText(response: Response, limit: number, label: string): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  const parts: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return parts.join("") + decoder.decode();
      bytes += value.byteLength;
      if (bytes > limit) {
        void reader.cancel().catch(() => undefined);
        throw new Error(`${label} ${LIMIT_EXCEEDED}`);
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
}

function serverReason(body: Record<string, unknown> | undefined): string {
  const error = body?.error;
  const message = typeof error === "string" ? error : jsonObject(error)?.message;
  return typeof message === "string" && message ? ` ${message.slice(0, 200)}` : "";
}

/** 单次宿主 HTTP 请求,先取用量再解释产物。apiKey 为空时不带认证头(本地服务)。 */
export async function modelOperationRequest(options: {
  url: string;
  /** 出错信息里的服务名。 */
  label: string;
  apiKey: string;
  extraHeaders?: Record<string, string> | undefined;
  input: object;
  signal: AbortSignal;
  usage(value: unknown): Usage | undefined;
  result(body: Record<string, unknown> | undefined): object;
  maxBytes?: number;
  /** 拒绝时把服务端给的原因接在后面;本地服务的原因(模型未加载等)是用户下一步的依据。 */
  errorDetail?: boolean;
}): Promise<ModelOperationResult> {
  const { label } = options;
  let response: Response | undefined;
  let text: string | undefined;
  let readError: unknown;
  try {
    response = await fetch(options.url, {
      method: "POST",
      redirect: "error",
      signal: options.signal,
      headers: {
        "Content-Type": "application/json",
        ...(options.apiKey && { Authorization: `Bearer ${options.apiKey}` }),
        ...options.extraHeaders,
      },
      body: requestBody(options.input),
    });
    text =
      options.maxBytes === undefined
        ? await response.text()
        : await boundedText(response, options.maxBytes, label);
    // 端点在正文里回显请求头时,key 不进错误信息与结果。
    if (options.apiKey.length >= 8) text = text.replaceAll(options.apiKey, "[redacted credential]");
  } catch (error) {
    readError = error;
  }
  const responseId = response?.headers.get("x-request-id");
  // 正文中断不抹去已经收到的 HTTP 拒绝和服务端请求号。
  if (!response || (response.ok && text === undefined))
    return {
      status: "unknown",
      error:
        readError instanceof Error && readError.message.endsWith(LIMIT_EXCEEDED)
          ? readError.message
          : `No complete response was received from ${label}.`,
      ...(responseId && { responseId }),
    };
  let body: Record<string, unknown> | undefined;
  if (text) {
    try {
      body = jsonObject(JSON.parse(text));
    } catch {
      // 非 JSON 回应仍保留可识别的 HTTP 终态。
    }
  }
  const usage = options.usage(body?.usage);
  const receipt = { ...(usage && { usage }), ...(responseId && { responseId }) };
  if (!response.ok)
    return {
      ...receipt,
      status: response.status >= 500 || response.status === 408 ? "unknown" : "error",
      error: `${label} returned HTTP ${response.status}.${options.errorDetail ? serverReason(body) : ""}`,
    };
  try {
    return { ...receipt, status: "success", value: options.result(body) };
  } catch (error) {
    return { ...receipt, status: "error", error: (error as Error).message };
  }
}
