import { errorMessage, ProviderError, parseRetryAfter } from "./errors.js";
import { readTextBody, type SseOptions, sseEvents } from "./sse.js";

// 记录发生在协议解析之前。三个适配器共用,正文错误与流中断也留下实际收到的部分。
export type HttpRecord = {
  response(status: number, contentType: string): void;
  chunk(data: Uint8Array): Promise<void>;
  end(state: "complete" | "interrupted", error?: string): Promise<void>;
};
export type HttpRecorder = (body: string) => Promise<HttpRecord>;

export async function recordedFetch(
  url: string,
  init: RequestInit,
  record?: HttpRecorder,
): Promise<{ response: Response; saved: Promise<void> }> {
  if (!record) return { response: await fetch(url, init), saved: Promise.resolve() };
  const capture = await record(String(init.body ?? ""));
  let ended = false;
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
    const res = await fetch(url, init);
    capture.response(res.status, res.headers.get("content-type") ?? "");
    if (!res.body) {
      end("complete");
      return { response: res, saved };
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
            end("interrupted", "Response reading stopped");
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
    };
  } catch (error) {
    end("interrupted", errorMessage(error));
    await saved;
    throw error;
  }
}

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
 * 三种流式协议共用的一次 POST:发出请求、拒绝非 2xx、逐个产出 SSE 事件。
 * 错误正文与事件流受同一停滞计时约束;saved 由调用方在 finally 里等,失败路径也留下录制。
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
  },
): { events: AsyncGenerator<unknown>; saved(): Promise<void> } {
  let saved: Promise<void> = Promise.resolve();
  async function* events(): AsyncGenerator<unknown> {
    const ac = linkedAbort(request.signal);
    const stall = {
      ...(request.stallTimeoutMs !== undefined && { stallTimeoutMs: request.stallTimeoutMs }),
      onStall: () => ac.abort(),
    };
    request.onRequest?.(request.body);
    const captured = await recordedFetch(
      url,
      { method: "POST", headers: request.headers, body: request.body, signal: ac.signal },
      request.record,
    );
    saved = captured.saved;
    const res = captured.response;
    if (!res.ok || !res.body)
      throw responseError(
        res,
        res.body ? await readTextBody(res.body as AsyncIterable<Uint8Array>, stall) : "",
      );
    yield* sseEvents(res.body as AsyncIterable<Uint8Array>, {
      ...stall,
      ...(request.onRaw && { onRaw: request.onRaw }),
    });
  }
  return { events: events(), saved: () => saved };
}

/** 所有适配器共用的 GET /models:返回 data[].id。 */
export async function fetchModelIds(
  url: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<string[]> {
  const res = await fetch(url, { headers, signal: signal ?? null });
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
