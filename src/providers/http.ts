import { cancellable } from "../cancellable.js";
import { fetchWithinOrigin } from "../origin-fetch.js";
import type { ProviderRequestRewrite, ProviderResponseInfo } from "../provider.js";
import {
  CREDENTIAL_HEADER,
  errorMessage,
  ProviderError,
  parseRetryAfter,
  redactCredentials,
} from "./errors.js";
import { readTextBody, type SseOptions, sseEvents } from "./sse.js";

// 记录发生在协议解析之前。三个适配器共用,正文错误与流中断也留下实际收到的部分。
export type HttpRecord = {
  response(status: number, contentType: string): void;
  chunk(data: Uint8Array): Promise<void>;
  end(state: "complete" | "interrupted", error?: string): Promise<void>;
};
export type HttpRecorder = (body: string) => Promise<HttpRecord>;

/**
 * 头的值含有不能发送的字符时(多半是密钥中间夹着换行)拒绝,只报头的名字。
 * 交给 fetch 去拒绝的话,它的错误里是整个值,密钥会跟着进终端与会话记录。
 */
export function sendableHeaders(headers: Record<string, string>): Record<string, string> {
  // 首尾的空格、制表符与换行由 fetch 自己去掉;只去这四种,与它一致。
  for (const [name, value] of Object.entries(headers))
    if (/[^\t -~\x80-\xff]/.test(value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, "")))
      throw new ProviderError(
        `The ${name} header contains a line break or another character that cannot be sent. Check the configured key or header value.`,
        { retryable: false },
      );
  return headers;
}

/** 密钥与对话内容只发给配置里的地址。 */
const send = (url: string, init: RequestInit) =>
  fetchWithinOrigin(
    url,
    init,
    (target, status) =>
      new ProviderError(
        `The provider redirected to ${target} (HTTP ${status}), which was not followed. If you trust that address, set it as this provider's baseUrl.`,
        { retryable: false },
      ),
  );

/** 读正文时的停滞计时:多久没有字节算停滞,停滞时撤销底层请求。 */
type Stall = Pick<SseOptions, "stallTimeoutMs" | "onStall">;

export async function recordedFetch(
  url: string,
  init: RequestInit & { headers?: Record<string, string> },
  record?: HttpRecorder,
  stall?: Stall,
): Promise<{ response: Response; saved: Promise<void>; done(): void }> {
  sendableHeaders(init.headers ?? {});
  if (!record)
    return {
      response: await withoutCredentials(await send(url, init), init, stall),
      saved: Promise.resolve(),
      done() {},
    };
  const capture = await record(String(init.body ?? ""));
  let ended = false;
  // 协议层读到结束标记后置位:之后的取消读取是正常收尾,不是中断。
  let finished = false;
  const done = () => {
    finished = true;
  };
  let savedResolve!: () => void;
  let savedReject!: (error: unknown) => void;
  const saved = new Promise<void>((resolve, reject) => {
    savedResolve = resolve;
    savedReject = reject;
  });
  // 调用者在解析结束后等待 saved;不能让磁盘等待触发网络停滞计时。
  void saved.catch(() => {});
  const end = (state: "complete" | "interrupted", error?: string) => {
    if (ended) return;
    ended = true;
    try {
      void capture.end(state, error).then(savedResolve, savedReject);
    } catch (error) {
      savedReject(error);
    }
  };
  try {
    init.signal?.throwIfAborted();
    const res = await withoutCredentials(await send(url, init), init, stall);
    capture.response(res.status, res.headers.get("content-type") ?? "");
    if (!res.body) {
      end("complete");
      return { response: res, saved, done };
    }
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          try {
            const result = await reader.read();
            if (result.done) {
              reader.releaseLock();
              end("complete");
              controller.close();
            } else {
              await capture.chunk(result.value);
              controller.enqueue(result.value);
            }
          } catch (error) {
            await reader.cancel(error).catch(() => {});
            reader.releaseLock();
            end("interrupted", errorMessage(error));
            controller.error(error);
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            reader.releaseLock();
            if (finished) end("complete");
            else end("interrupted", "Response reading stopped");
          }
        },
      },
      { highWaterMark: 0 },
    );
    return {
      response: new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      }),
      saved,
      done,
    };
  } catch (error) {
    end("interrupted", errorMessage(error));
    await saved;
    throw error;
  }
}

/**
 * 失败响应的正文里出现本次请求发出的凭据时换成占位:有的端点在报错里回显请求头,
 * 正文随后会进错误信息、会话日志、线路记录与导出页面。成功的流不动。
 * 正文在这里就要读完,所以停滞计时也在这里起作用。
 */
export async function withoutCredentials(
  res: Response,
  init: RequestInit,
  stall?: Stall,
): Promise<Response> {
  if (res.ok) return res;
  const headers = Object.fromEntries(new Headers(init.headers));
  if (!Object.keys(headers).some((name) => CREDENTIAL_HEADER.test(name))) return res;
  return new Response(redactCredentials(await bodyText(res, stall), headers), {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}

/** 读完正文;没有正文时是空串。 */
export const bodyText = async (res: Response, stall?: Stall): Promise<string> =>
  res.body ? readTextBody(res.body as AsyncIterable<Uint8Array>, stall) : "";

/** 非 2xx 响应连同正文与 retry-after 归一成 ProviderError。 */
export function responseError(res: Response, text: string): ProviderError {
  const retryAfterMs = parseRetryAfter(res.headers);
  return new ProviderError(`provider ${res.status}: ${text}`, {
    status: res.status,
    body: text,
    ...(retryAfterMs !== undefined && { retryAfterMs }),
  });
}

/**
 * 请求正文的唯一序列化出口。半个 emoji(孤立代理项)与 NUL 在 JSON 里合法,但有的服务器整份拒收;
 * 它们一旦进了历史,之后每次请求都会失败。JSON.stringify 只把这两类写成 \\u0000 与 \\ud8xx 至 \\udfxx,
 * 在这里换成替换字符;日志与工具的完整输出保留原文。
 */
export function requestBody(value: unknown): string {
  return JSON.stringify(value).replace(
    /(?<!\\)((?:\\\\)*)\\u(?:0000|d[89a-f][\da-f]{2})/g,
    "$1\ufffd",
  );
}

/**
 * 发出前改写:凭据头不交给改写器,也不接受它返回的同名头。
 * 改写器出错按不可重试的请求失败处理,不照原样发出。
 */
export async function rewrittenRequest(
  url: string,
  headers: Record<string, string>,
  body: string,
  rewrite?: ProviderRequestRewrite,
  signal?: AbortSignal,
): Promise<{ headers: Record<string, string>; body: string }> {
  if (!rewrite) return { headers, body };
  const visible = Object.fromEntries(
    Object.entries(headers).filter(([name]) => !CREDENTIAL_HEADER.test(name)),
  );
  let next: Awaited<ReturnType<ProviderRequestRewrite>>;
  try {
    // 改写器不理会信号也不返回时,取消先结束等待;迟到的结果不再使用。
    const run = () => rewrite({ url, headers: { ...visible }, body: JSON.parse(body) }, signal);
    next = await (signal ? cancellable(run, signal) : run());
    if (next?.headers !== undefined) {
      if (
        !next.headers ||
        typeof next.headers !== "object" ||
        Object.values(next.headers).some((value) => typeof value !== "string")
      )
        throw new Error("Rewritten headers must be a record of strings");
    }
  } catch (error) {
    signal?.throwIfAborted();
    throw new ProviderError(`Provider request rewrite failed: ${errorMessage(error)}`, {
      retryable: false,
    });
  }
  const credentials = Object.fromEntries(
    Object.entries(headers).filter(([name]) => CREDENTIAL_HEADER.test(name)),
  );
  const replaced = Object.fromEntries(
    Object.entries(next?.headers ?? visible).filter(([name]) => !CREDENTIAL_HEADER.test(name)),
  );
  return {
    headers: { ...replaced, ...credentials },
    body: next?.body === undefined ? body : requestBody(next.body),
  };
}

/** 响应头到达后通知观察者;观察者出错不影响请求。 */
export function reportResponse(
  url: string,
  res: Response,
  onResponse?: (response: ProviderResponseInfo) => void,
): void {
  if (!onResponse) return;
  try {
    onResponse({ url, status: res.status, headers: Object.fromEntries(res.headers) });
  } catch {
    // 观察者自己的错误不属于这次请求。
  }
}

/**
 * 三种流式协议共用的一次 POST:发出请求、拒绝非 2xx、逐个产出 SSE 事件。
 * 错误正文与事件流受同一停滞计时约束;saved 由调用方在 finally 里等,失败路径也留下录制。
 * done 表示读到了 [DONE]。
 */
export function postEvents(
  url: string,
  request: {
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal | undefined;
    record?: HttpRecorder | undefined;
    onRequest?: ((body: string) => void) | undefined;
    onRaw?: SseOptions["onRaw"] | undefined;
    stallTimeoutMs?: number | undefined;
    rewrite?: ProviderRequestRewrite | undefined;
    onResponse?: ((response: ProviderResponseInfo) => void) | undefined;
    /** 已读到的事件够不够一次完整回答。够了之后读流再停滞或出错,按读完处理。 */
    complete?: (() => boolean) | undefined;
  },
): { events: AsyncGenerator<unknown>; saved(): Promise<void>; done(): boolean } {
  let saved: Promise<void> = Promise.resolve();
  let finished = false;
  async function* events(): AsyncGenerator<unknown> {
    const ac = linkedAbort(request.signal);
    const stall = {
      ...(request.stallTimeoutMs !== undefined && { stallTimeoutMs: request.stallTimeoutMs }),
      onStall: () => ac.abort(),
    };
    const { headers, body } = await rewrittenRequest(
      url,
      request.headers,
      request.body,
      request.rewrite,
      ac.signal,
    );
    request.onRequest?.(body);
    const captured = await recordedFetch(
      url,
      { method: "POST", headers, body, signal: ac.signal },
      request.record,
      stall,
    );
    saved = captured.saved;
    const res = captured.response;
    reportResponse(url, res, request.onResponse);
    if (!res.ok || !res.body) throw responseError(res, await bodyText(res, stall));
    try {
      yield* sseEvents(res.body as AsyncIterable<Uint8Array>, {
        ...stall,
        settled: request.complete,
        ...(request.onRaw && { onRaw: request.onRaw }),
        onDone: () => {
          finished = true;
          captured.done();
        },
      });
    } catch (error) {
      // 回答已经收全并计费,重来只会再付一次。仍读到流结束才交付:提前断开会断掉 keep-alive 连接。
      if (!request.complete?.()) throw error;
    }
  }
  return { events: events(), saved: () => saved, done: () => finished };
}

/** 所有适配器共用的 GET /models:返回 data[].id。 */
export async function fetchModelIds(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<string[]> {
  const init = { headers: sendableHeaders(headers), signal: signal ?? null };
  const res = await withoutCredentials(await send(url, init), init);
  if (!res.ok) {
    throw new ProviderError(`provider ${res.status}: ${await res.text()}`, { status: res.status });
  }
  const body = (await res.json()) as { data?: unknown } | null;
  if (!body || !Array.isArray(body.data))
    throw new ProviderError("Invalid model list: expected a data array", {
      status: res.status,
      retryable: false,
    });
  return body.data
    .map((m: { id?: unknown } | null) => m?.id)
    .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
    .sort();
}

/**
 * 请求级中止控制:用户的 signal 之外,停滞超时也要能撤销底层 fetch。
 * 返回的 signal 给 fetch;abort() 只由停滞调用,不会被误判成用户打断(调用方看的仍是用户的 signal)。
 */
export function linkedAbort(signal?: AbortSignal): Pick<AbortController, "signal" | "abort"> {
  const ac = new AbortController();
  // 原生组合不在整轮 signal 上保留每次请求的手写监听器。
  return {
    signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal,
    abort: (reason?: unknown) => ac.abort(reason),
  };
}
