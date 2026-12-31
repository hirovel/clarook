// SSE 读流:按空行分帧、逐行旁路(trace)、停滞超时;供应商适配器再解释 data 中的 JSON。
// 网络层的三种失败在这里归一成 ProviderError:停滞(可重试)、烂 JSON(不可重试)、打断(交给调用方判定)。

import type { Usage } from "../events.js";
import {
  classifyError,
  errorMessage,
  isRetryable,
  ProviderError,
  redactCredentials,
} from "./errors.js";

const DEFAULT_STALL_MS = 90_000;
/** 回答已收全、只等连接收尾时,一共最多再等这么久:用量可能晚一点到。期间来的心跳不延长它。 */
const SETTLED_STALL_MS = 5_000;

export class StreamStall extends ProviderError {
  constructor(ms: number) {
    super(`stream stalled: no bytes received for ${ms}ms`, { retryable: true });
    this.name = "StreamStall";
  }
}

export type SseOptions = {
  /** 每收到一行(含空行之外的所有行)回调一次,未解析。 */
  onRaw?: (line: string) => void;
  /** 连续这么久没有字节就判停滞;0 = 不限。 */
  stallTimeoutMs?: number;
  /** 停滞时调用,用来撤销底层请求。 */
  onStall?: () => void;
  /** 回答是否已经收全。 */
  settled?: (() => boolean) | undefined;
  /** 读到 [DONE] 时调用:协议已收全,随后的取消读取是正常结束。 */
  onDone?: () => void;
};

/** JSON与SSE共用字节停滞及释放逻辑,不把录制落盘等待计入网络停滞。 */
async function* bodyChunks(
  body: AsyncIterable<Uint8Array>,
  opts: Pick<SseOptions, "stallTimeoutMs" | "onStall" | "settled"> = {},
): AsyncGenerator<Uint8Array> {
  const it = body[Symbol.asyncIterator]();
  const limit = opts.stallTimeoutMs ?? DEFAULT_STALL_MS;
  const last = Math.min(limit || SETTLED_STALL_MS, SETTLED_STALL_MS);
  let until: number | undefined;
  try {
    while (true) {
      if (opts.settled?.()) until ??= Date.now() + last;
      const wait = until === undefined ? limit : Math.max(1, until - Date.now());
      const step = await nextChunk(it, wait, opts.onStall);
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await it.return?.(undefined);
  }
}

export async function readTextBody(
  body: AsyncIterable<Uint8Array>,
  opts: Pick<SseOptions, "stallTimeoutMs" | "onStall"> = {},
): Promise<string> {
  const decoder = new TextDecoder();
  const parts: string[] = [];
  for await (const chunk of bodyChunks(body, opts))
    parts.push(decoder.decode(chunk, { stream: true }));
  parts.push(decoder.decode());
  return parts.join("");
}

/** 只解释 SSE 分帧;同一事件的 data 行以换行拼接,未收到空行的尾部不派发。 */
export async function* sseData(
  body: AsyncIterable<Uint8Array>,
  opts: SseOptions = {},
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  const it = bodyChunks(body, opts);
  try {
    let line = "";
    let skipLf = false;
    let data: string[] = [];
    while (true) {
      const step = await it.next();
      if (step.done) break;
      const text = decoder.decode(step.value, { stream: true });
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (skipLf) {
          skipLf = false;
          if (char === "\n") {
            start = i + 1;
            continue;
          }
        }
        if (char !== "\r" && char !== "\n") continue;
        line += text.slice(start, i);
        start = i + 1;
        skipLf = char === "\r";
        if (opts.onRaw && line.trim()) opts.onRaw(line);
        if (line === "") {
          if (data.length) yield data.join("\n");
          data = [];
        } else if (line === "data") {
          data.push("");
        } else if (line.startsWith("data:")) {
          // SSE 字段只去掉冒号后的一个空格,其余空白属于载荷。
          data.push(line.slice(line[5] === " " ? 6 : 5));
        }
        line = "";
      }
      line += text.slice(start);
    }
    line += decoder.decode();
    if (opts.onRaw && line.trim()) opts.onRaw(line);
  } finally {
    await it.return?.(undefined);
  }
}

/** 逐个产出完整事件的 JSON 载荷;空 data 跳过,[DONE] 先通知 onDone,再结束读取并释放 reader。 */
export async function* sseEvents(
  body: AsyncIterable<Uint8Array>,
  opts: SseOptions = {},
): AsyncGenerator<unknown> {
  for await (const data of sseData(body, opts)) {
    if (data.trim() === "[DONE]") {
      opts.onDone?.();
      return;
    }
    if (!data.trim()) continue;
    yield parseData(data);
  }
}

function parseData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    // 完整事件仍解析不了:不猜、不跳过。原文随错误一起进日志。
    throw new ProviderError(`provider stream: invalid JSON data event ${data.slice(0, 200)}`, {
      retryable: false,
      body: data,
    });
  }
}

async function nextChunk(
  it: AsyncIterator<Uint8Array>,
  stallMs: number,
  onStall: (() => void) | undefined,
): Promise<IteratorResult<Uint8Array>> {
  if (stallMs <= 0) return it.next();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stall = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new StreamStall(stallMs));
      // 先确定停滞归属,再中止底层;否则fetch的AbortError可能抢先遮掉停滞原因。
      onStall?.();
    }, stallMs);
  });
  try {
    return await Promise.race([it.next(), stall]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 三个流式适配器的错误都从这里出去(WebSocket 帧、状态 200 的流里的 error 事件、解析失败)。
 * 断流都按可重试的网络错误处理,不论已经流出了文字、思考还是工具调用参数:
 * 半截输出随这次尝试作废,半截的工具调用从未交给执行,新尝试开始时界面清掉预览。
 * 这里只负责把已收到的用量挂到错误上,并把文字里回显的凭据换成占位;错误的可重试性与归属不变。
 */
export function streamError(
  err: unknown,
  usage?: Usage,
  headers: Record<string, string> = {},
): unknown {
  const original = err instanceof ProviderError ? err : undefined;
  const text = errorMessage(err);
  const message = redactCredentials(text, headers);
  const body = original?.body && redactCredentials(original.body, headers);
  const echoed = message !== text || body !== original?.body;
  const known = original?.usage ?? usage;
  if (!echoed && known === original?.usage) return err;
  const error = new ProviderError(message, {
    retryable: isRetryable(err),
    kind: classifyError(err),
    ...(original?.status !== undefined && { status: original.status }),
    ...(original?.retryAfterMs !== undefined && { retryAfterMs: original.retryAfterMs }),
    ...(body !== undefined && { body }),
    ...(known && { usage: known }),
  });
  // 原错误带着凭据时不留。
  if (!echoed) error.cause = err;
  return error;
}
