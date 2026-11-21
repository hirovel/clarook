// llama.cpp 路由器的管理接口:模型目录、加载、卸载、下载与状态事件。
// 推理仍走 OpenAI 兼容的 /v1;这里只管路由器自己的端点。
import { errorMessage } from "../../src/providers/errors.js";

export type LlamaStatus = "unloaded" | "loading" | "loaded" | "downloading" | "sleeping";
export type LlamaModel = {
  id: string;
  status: {
    value: LlamaStatus;
    args?: string[];
    failed?: boolean;
    exit_code?: number;
    progress?: Record<string, { done: number; total: number }>;
  };
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  meta?: { n_ctx?: number; n_ctx_train?: number; size?: number };
};
export type LlamaProgress = { message: string; ratio?: number; detail?: string };
type ModelEvent = { model: string; event: string; data?: unknown };

export const DEFAULT_LLAMA_URL = "http://127.0.0.1:8080";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
const serverError = (payload: unknown, fallback: string): string => {
  const message = record(record(payload)?.error)?.message;
  return typeof message === "string" && message ? message : fallback;
};

/** 服务地址写成不带 /v1 的根;用户贴推理地址也认。 */
export function llamaServerUrl(value: string): string {
  const url = new URL(value.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("Server URL must use http or https");
  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "") || "/";
  return url.toString().replace(/\/$/, "");
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes / 1024;
  let unit = 0;
  while (unit < units.length - 1 && value >= 1024) {
    value /= 1024;
    unit++;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unit]}`;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("Cancelled"));
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function loadProgress(data: unknown): LlamaProgress | undefined {
  const progress = record(record(data)?.progress);
  if (!progress) return undefined;
  const stage =
    typeof progress.current === "string"
      ? progress.current
      : typeof progress.stage === "string"
        ? progress.stage
        : undefined;
  const stages = Array.isArray(progress.stages)
    ? progress.stages.filter((entry): entry is string => typeof entry === "string")
    : [];
  const within =
    typeof progress.value === "number" ? Math.max(0, Math.min(1, progress.value)) : undefined;
  const index = stage ? stages.indexOf(stage) : -1;
  const ratio = index >= 0 ? (index + (within ?? 0)) / stages.length : within;
  return {
    message: stage ? `Loading ${stage.replaceAll("_", " ")}` : "Loading model",
    ...(ratio !== undefined && { ratio }),
  };
}

function downloadProgress(data: unknown): LlamaProgress | undefined {
  const files = record(record(data)?.progress) ?? record(data);
  if (!files) return undefined;
  let done = 0;
  let total = 0;
  for (const value of Object.values(files)) {
    const entry = record(value);
    if (typeof entry?.done !== "number" || typeof entry.total !== "number") continue;
    done += entry.done;
    total += entry.total;
  }
  if (total <= 0) return undefined;
  return {
    message: "Downloading model",
    ratio: done / total,
    detail: `${formatBytes(done)} / ${formatBytes(total)}`,
  };
}

export class LlamaClient {
  readonly serverUrl: string;

  constructor(
    serverUrl: string,
    private readonly apiKey?: string,
    /** 状态轮询的间隔;测试里调小。 */
    private readonly pollMs = 250,
  ) {
    this.serverUrl = llamaServerUrl(serverUrl);
  }

  private async send(path: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(`${this.serverUrl}${path}`, {
        ...init,
        headers: {
          ...(init.body !== undefined && { "content-type": "application/json" }),
          ...(this.apiKey && { authorization: `Bearer ${this.apiKey}` }),
        },
      });
    } catch (error) {
      if (init.signal?.aborted) throw error;
      const cause = (error as { cause?: { message?: string; code?: string } }).cause;
      throw new Error(
        `Could not reach llama.cpp server at ${this.serverUrl}: ${cause?.message || cause?.code || errorMessage(error)}`,
      );
    }
  }

  private async request(
    path: string,
    init: { method?: string; body?: string; signal?: AbortSignal | undefined } = {},
  ): Promise<unknown> {
    const timeout = AbortSignal.timeout(15_000);
    const response = await this.send(path, {
      ...(init.method && { method: init.method }),
      ...(init.body !== undefined && { body: init.body }),
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    });
    const payload = await response.json().catch(() => undefined);
    if (!response.ok)
      throw new Error(serverError(payload, `llama.cpp returned HTTP ${response.status}`));
    return payload;
  }

  async list(options: { reload?: boolean; signal?: AbortSignal | undefined } = {}) {
    const payload = record(
      await this.request(`/models${options.reload ? "?reload=1" : ""}`, { signal: options.signal }),
    );
    if (!Array.isArray(payload?.data))
      throw new Error("llama.cpp returned an invalid model catalog");
    const valid = (value: unknown): value is LlamaModel =>
      typeof record(value)?.id === "string" &&
      typeof record(record(value)?.status)?.value === "string";
    // 单模型模式的 /models 没有 status 字段。
    if (!payload.data.every(valid))
      throw new Error("Server is not running in llama.cpp router mode");
    return payload.data as LlamaModel[];
  }

  /** 路由器是否在首次请求时自动加载未加载的模型。 */
  async autoload(signal?: AbortSignal): Promise<boolean> {
    return record(await this.request("/props", { signal }))?.models_autoload === true;
  }

  private post(path: string, model: string, signal?: AbortSignal): Promise<unknown> {
    return this.request(path, { method: "POST", body: JSON.stringify({ model }), signal });
  }

  async unload(model: string, signal?: AbortSignal): Promise<void> {
    await this.post("/models/unload", model, signal);
    for (;;) {
      const entry = (await this.list({ signal })).find((candidate) => candidate.id === model);
      if (!entry || entry.status.value === "unloaded") return;
      await sleep(Math.min(100, this.pollMs), signal);
    }
  }

  /** 取消进行中的加载或下载:路由器用同一个卸载请求停掉它。 */
  async cancel(model: string): Promise<void> {
    await this.post("/models/unload", model);
  }

  /** 状态事件流。断开或格式不对都不报错:目录轮询才是依据,事件只用来报进度。 */
  private async watch(onEvent: (event: ModelEvent) => void, signal: AbortSignal): Promise<void> {
    const response = await this.send("/models/sse", { signal });
    if (!response.ok || !response.body) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return;
      buffer += decoder.decode(chunk.value, { stream: true }).replaceAll("\r\n", "\n");
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const data = buffer
          .slice(0, end)
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        buffer = buffer.slice(end + 2);
        try {
          const event = JSON.parse(data) as ModelEvent;
          if (typeof event?.model === "string" && typeof event.event === "string") onEvent(event);
        } catch {
          // 坏帧跳过。
        }
      }
    }
  }

  private async watching<T>(
    model: string,
    onEvent: (event: ModelEvent) => void,
    signal: AbortSignal | undefined,
    work: () => Promise<T>,
  ): Promise<T> {
    const watcher = new AbortController();
    const abort = () => watcher.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    void this.watch((event) => event.model === model && onEvent(event), watcher.signal).catch(
      () => {},
    );
    try {
      return await work();
    } finally {
      signal?.removeEventListener("abort", abort);
      watcher.abort();
    }
  }

  async load(
    model: string,
    onProgress: (progress: LlamaProgress) => void = () => {},
    signal?: AbortSignal,
  ): Promise<void> {
    let failed: string | undefined;
    await this.watching(
      model,
      (event) => {
        if (event.event !== "model_status" && event.event !== "status_change") return;
        if (record(event.data)?.status === "unloaded") failed = "Model failed to load";
        const progress = loadProgress(event.data);
        if (progress) onProgress(progress);
      },
      signal,
      async () => {
        await this.post("/models/load", model, signal);
        onProgress({ message: "Loading model" });
        for (;;) {
          const entry = (await this.list({ signal })).find((candidate) => candidate.id === model);
          if (entry?.status.value === "loaded") return;
          if (entry?.status.failed || failed)
            throw new Error(
              entry?.status.exit_code === undefined
                ? (failed ?? "Model failed to load")
                : `Model exited with code ${entry.status.exit_code}`,
            );
          await sleep(this.pollMs, signal);
        }
      },
    );
  }

  /** 让路由器从 Hugging Face 下载 owner/repository[:quant];下载由服务端进程执行。 */
  async download(
    model: string,
    onProgress: (progress: LlamaProgress) => void = () => {},
    signal?: AbortSignal,
  ): Promise<void> {
    let finished = false;
    let failure: string | undefined;
    let seen = false;
    await this.watching(
      model,
      (event) => {
        if (event.event === "download_finished") finished = true;
        if (event.event === "download_failed") failure = serverError(event.data, "Download failed");
        if (event.event !== "download_progress") return;
        seen = true;
        const progress = downloadProgress(event.data);
        if (progress) onProgress(progress);
      },
      signal,
      async () => {
        await this.post("/models", model, signal);
        onProgress({ message: "Downloading model" });
        for (let polls = 1; ; polls++) {
          if (failure) throw new Error(failure);
          const entry = (await this.list({ signal })).find((candidate) => candidate.id === model);
          if (entry?.status.value === "downloading") {
            seen = true;
            const progress = downloadProgress(entry.status.progress);
            if (progress) onProgress(progress);
          } else if (finished || (entry && (seen || polls >= 2))) {
            await this.list({ reload: true, signal });
            return;
          }
          await sleep(this.pollMs * 2, signal);
        }
      },
    );
  }
}
