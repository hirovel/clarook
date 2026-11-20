import type { Usage } from "../events.js";
import type { ModelOperationResult } from "../model.js";

export const OPENAI_OPERATIONS_BASE = "https://api.openai.com/v1";

async function boundedText(response: Response, limit: number): Promise<string> {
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
        throw new Error("OpenAI Images response exceeded the byte limit.");
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
}

/** 两条非聊天协议共用单次宿主 HTTP 请求，先取用量再解释产物。 */
export async function openAIModelOperation(options: {
  key: string;
  endpoint: "decisions" | "images/generations" | "images/edits";
  input: object;
  signal: AbortSignal;
  usage(value: unknown): Usage | undefined;
  result(body: Record<string, unknown> | undefined): object;
  maxBytes?: number;
}): Promise<ModelOperationResult> {
  const label = options.endpoint === "decisions" ? "OpenAI Decisions" : "OpenAI Images";
  let response: Response | undefined;
  let text: string | undefined;
  let readError: unknown;
  try {
    response = await fetch(`${OPENAI_OPERATIONS_BASE}/${options.endpoint}`, {
      method: "POST",
      redirect: "error",
      signal: options.signal,
      headers: { Authorization: `Bearer ${options.key}`, "Content-Type": "application/json" },
      body: JSON.stringify(options.input),
    });
    text =
      options.maxBytes === undefined
        ? await response.text()
        : await boundedText(response, options.maxBytes);
  } catch (error) {
    readError = error;
  }
  const responseId = response?.headers.get("x-request-id");
  // 正文中断不抹去已经收到的 HTTP 拒绝和服务端请求号。
  if (!response || (response.ok && text === undefined))
    return {
      status: "unknown",
      error:
        readError instanceof Error &&
        readError.message === "OpenAI Images response exceeded the byte limit."
          ? readError.message
          : `No complete response was received from ${label}.`,
      ...(responseId && { responseId }),
    };
  let body: Record<string, unknown> | undefined;
  if (text) {
    try {
      const decoded: unknown = JSON.parse(text);
      if (decoded && typeof decoded === "object" && !Array.isArray(decoded))
        body = decoded as Record<string, unknown>;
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
      error: `${label} returned HTTP ${response.status}.`,
    };
  try {
    return { ...receipt, status: "success", value: options.result(body) };
  } catch (error) {
    return { ...receipt, status: "error", error: (error as Error).message };
  }
}
