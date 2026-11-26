import { join } from "node:path";
import { now, type Usage } from "./events.js";
import type { EventLog } from "./log.js";
import type {
  AssistantTurn,
  CompactOptions,
  CompactResult,
  CompleteOptions,
  PreparedInput,
  Provider,
  ToolDef,
} from "./provider.js";
import { classifyError, errorMessage, ProviderError, providerMessage } from "./providers/errors.js";
import type { HttpRecorder } from "./providers/http.js";
import type { ContentRef } from "./recording.js";

export type RecordedFailure = Readonly<{ source: "provider" | "host"; error: unknown }>;

/** 调用者交付已追加请求的固定下标;这里负责请求与记录,不从后续可变尾部推断身份。 */
export async function completeRecorded(
  log: EventLog,
  request: number,
  provider: Provider,
  input: PreparedInput,
  tools: ToolDef[],
  opts: CompleteOptions = {},
  onFailure?: (failure: RecordedFailure) => void,
): Promise<AssistantTurn> {
  return recordedRequest(
    log,
    request,
    input,
    tools,
    opts,
    (options) => provider.complete(input, tools, options),
    onFailure,
  );
}

/** 原生与文字请求共用录制和用量事实,调用方负责是否提交返回的窗口。 */
export async function compactRecorded(
  log: EventLog,
  request: number,
  provider: Provider,
  input: PreparedInput,
  opts: CompactOptions = {},
): Promise<CompactResult> {
  return recordedRequest(log, request, input, [], opts, (options) => {
    if (!provider.compact) throw new Error("This provider has no native compaction support.");
    return provider.compact(input, options);
  });
}

async function recordedRequest<T extends { usage?: Usage }>(
  log: EventLog,
  request: number,
  input: PreparedInput,
  tools: ToolDef[],
  opts: CompleteOptions,
  run: (options: CompleteOptions) => Promise<T>,
  onFailure?: (failure: RecordedFailure) => void,
): Promise<T> {
  let invocationFailed = false;
  let hostFailed = false;
  const host =
    <A extends unknown[], R>(fn: (...args: A) => R) =>
    (...args: A): R => {
      try {
        return fn(...args);
      } catch (error) {
        hostFailed = true;
        throw error;
      }
    };
  const hostAsync =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await fn(...args);
      } catch (error) {
        hostFailed = true;
        throw error;
      }
    };
  const returnedUsage = (usage?: Usage) => {
    const requested = log.events[request];
    if (requested?.type === "request")
      log.append({
        type: "request/usage",
        at: now(),
        request,
        model: requested.model,
        ...(requested.provider && { provider: requested.provider }),
        ...(requested.selectedModel && { selectedModel: requested.selectedModel }),
        ...(requested.contextWindow !== undefined && { contextWindow: requested.contextWindow }),
        ...(usage && { usage }),
      });
  };
  try {
    if (log.recording) {
      const captured = log.recording.put(
        "Adapter input: prepared input and tools",
        JSON.stringify({ ...input, tools }),
      );
      await log.checkpoint(opts.signal);
      recordEvent(log, "request/input", { request, input: captured });
    }
    await log.checkpoint(opts.signal);
    opts.signal?.throwIfAborted();
    const recorder = exchangeRecorder(log, request, opts.signal) ?? opts.record;
    const record =
      recorder &&
      hostAsync(async (body: string) => {
        const captured = await recorder(body);
        return {
          response: host(captured.response.bind(captured)),
          chunk: hostAsync(captured.chunk.bind(captured)),
          end: hostAsync(captured.end.bind(captured)),
        };
      });
    const options: CompleteOptions = {
      ...opts,
      ...(record && { record }),
      ...(opts.onStream && { onStream: host(opts.onStream) }),
      ...(opts.onRaw && { onRaw: host(opts.onRaw) }),
      ...(opts.onRequest && { onRequest: host(opts.onRequest) }),
      onRetry: host((info) => {
        opts.onRetry?.(info);
        const status = info.error instanceof ProviderError ? info.error.status : undefined;
        log.append({
          type: "retry",
          at: now(),
          attempt: info.attempt,
          delayMs: info.delayMs,
          error: errorMessage(info.error),
          ...(status !== undefined && { status }),
        });
      }),
    };
    let result: T;
    try {
      result = await run(options);
    } catch (error) {
      invocationFailed = true;
      throw error;
    }
    returnedUsage(result.usage);
    return result;
  } catch (err) {
    if (err instanceof ProviderError && err.usage) returnedUsage(err.usage);
    const status = err instanceof ProviderError ? err.status : undefined;
    const provider = providerMessage(err);
    const body = err instanceof ProviderError ? err.body?.slice(0, 4096) : undefined;
    log.append({
      type: "request/error",
      at: now(),
      error: errorMessage(err),
      ...(status !== undefined && { status }),
      kind: classifyError(err),
      ...(provider && { provider }),
      ...(body && { body }),
    });
    onFailure?.({ source: invocationFailed && !hostFailed ? "provider" : "host", error: err });
    throw err;
  }
}

export function recordEvent(log: EventLog, kind: string, payload: Record<string, unknown>): void {
  log.append({ type: "ext/event", at: now(), source: "recording", kind, payload });
}

export function exchangeRecorder(
  log: EventLog,
  request: number,
  signal?: AbortSignal,
): HttpRecorder | undefined {
  const store = log.recording;
  if (!store) return undefined;
  let attempt = 0;
  return async (body) => {
    const n = ++attempt;
    const sent = store.put("HTTP request JSON", body);
    const received = store.open("HTTP response body");
    await store.checkpoint(signal);
    recordEvent(log, "http/start", { request, attempt: n, sent, received: received.ref });
    await log.checkpoint(signal);
    return {
      response(status, contentType) {
        recordEvent(log, "http/response", { request, attempt: n, status, contentType });
      },
      async chunk(data) {
        received.write(data);
        // 网络读取不等待保存恢复;缺口由正文引用明确标记。
      },
      async end(state, error) {
        // 收尾保留收到的字节数和缺口;写盘失败不阻断完成事件。
        // 收完的响应压缩另存(SSE 每个增量块一整段 JSON,压缩后约为原来的 1/90),
        // 记下压缩副本之后才删明文;任何一步失败都保留明文。
        await store.checkpoint();
        const raw = { ...received.ref, bytes: received.bytes };
        const stored = store.compress(raw);
        if (stored) await store.checkpoint();
        const kept = stored && !store.error ? stored : undefined;
        recordEvent(log, "http/end", {
          request,
          attempt: n,
          state,
          bytes: received.bytes,
          ...(received.ref.missingFrom !== undefined && { missingFrom: received.ref.missingFrom }),
          ...(kept && { stored: kept }),
          ...(error && { error }),
        });
        await log.checkpoint();
        if (kept && !log.recording?.error) store.removeBody(raw);
      },
    };
  };
}

export type ToolOutput = {
  write(data: string | Uint8Array): void;
  readonly ref: ContentRef;
  readonly path: string;
  readonly written: boolean;
  readonly bytes: number;
};
export function toolOutput(log: EventLog, callId: string, name: string): ToolOutput | undefined {
  const output = openOutput(log, `${name} original output`);
  if (output) recordEvent(log, "tool/output", { callId, output: output.ref });
  return output;
}

/** 输出捕获与所属事件分开,用户命令不应被请求检视器当成模型工具结果。 */
export function openOutput(log: EventLog, label: string): ToolOutput | undefined {
  const store = log.recording;
  if (!store) return undefined;
  const output = store.open(label);
  let written = false;
  return {
    ref: output.ref,
    path: join(store.directory, output.ref.file),
    get bytes() {
      return output.bytes;
    },
    get written() {
      return written;
    },
    write(data) {
      written = true;
      output.write(data);
    },
  };
}
