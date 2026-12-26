// llama.cpp 路由器的管理接口:列出、加载、卸载、下载。推理走 OpenAI 兼容的 /v1,不在这里。
// 照 ggml-org/llama.cpp 26d4e030 的 tools/server/README.md 与 server-models.cpp 写。
//
// 结果只看 GET /models:路由器在回应加载、下载请求之前就改好了状态,之后的每一步都能从目录读到。
// 事件流可能断开、可能漏:用来报进度,失败事件只作补充。
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage } from "../../src/providers/errors.js";
import { sendableHeaders } from "../../src/providers/http.js";
import { jsonObject } from "../../src/providers/model-operation-http.js";
import { sseData } from "../../src/providers/sse.js";

export const DEFAULT_LLAMA_URL = "http://127.0.0.1:8080";

export interface LlamaModel {
  id: string;
  aliases?: string[];
  status: {
    /** incomplete:没下完的下载,再下一次会从已有的部分接着来。downloaded:刚停下,成败要重读目录才知道。 */
    value:
      | "unloaded"
      | "loading"
      | "loaded"
      | "sleeping"
      | "downloading"
      | "downloaded"
      | "incomplete";
    args?: string[];
    failed?: boolean;
    exit_code?: number;
    /** 每个文件一项,可能同时下几个。 */
    progress?: Record<string, { done: number; total: number }>;
  };
  /** 模型本身在,附带文件(投影、草稿)没下完。 */
  incomplete_sidecars?: string[];
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  meta?: { n_ctx?: number; n_ctx_train?: number; size?: number };
}

export interface LlamaProgress {
  message: string;
  /** 0 到 1;不知道总量时没有。 */
  ratio?: number;
  detail?: string;
}
type Report = (progress: LlamaProgress) => void;

/** 服务的根地址。用户常贴推理地址,末尾的 /v1 去掉。 */
export function llamaServerUrl(value: string): string {
  const { protocol, origin, pathname } = new URL(value.trim());
  if (!/^https?:$/.test(protocol)) throw new Error("Server URL must use http or https");
  return origin + pathname.replace(/(\/v1)?\/*$/, "");
}

export function formatBytes(bytes: number): string {
  const power = bytes < 1024 ? 0 : Math.min(4, Math.floor(Math.log2(bytes) / 10));
  if (!power) return `${bytes} B`;
  const value = bytes / 1024 ** power;
  return `${value.toFixed(value < 10 ? 2 : 1)} ${"KMGT"[power - 1]}iB`;
}

/** 加载分几段,每段各报 0 到 1;合成一个总进度。 */
function loadingProgress(value: unknown): LlamaProgress {
  const { stages, current, value: within } = jsonObject(value) ?? {};
  const part = typeof within === "number" ? Math.min(1, Math.max(0, within)) : undefined;
  if (typeof current !== "string")
    return { message: "Loading model", ...(part !== undefined && { ratio: part }) };
  const index = Array.isArray(stages) ? stages.indexOf(current) : -1;
  const ratio = index < 0 ? part : (index + (part ?? 0)) / (stages as unknown[]).length;
  return {
    message: `Loading ${current.replaceAll("_", " ")}`,
    ...(ratio !== undefined && { ratio }),
  };
}

function downloadingProgress(files: unknown): LlamaProgress {
  const sum = { done: 0, total: 0 };
  for (const file of Object.values(jsonObject(files) ?? {})) {
    const { done, total } = jsonObject(file) ?? {};
    if (typeof done !== "number" || typeof total !== "number") continue;
    sum.done += done;
    sum.total += total;
  }
  return {
    message: "Downloading model",
    ...(sum.total > 0 && {
      ratio: sum.done / sum.total,
      detail: `${formatBytes(sum.done)} / ${formatBytes(sum.total)}`,
    }),
  };
}

export class LlamaClient {
  readonly serverUrl: string;

  constructor(
    serverUrl: string,
    private readonly apiKey?: string,
    /** 两次读目录之间等多久;测试里调小。 */
    private readonly pollMs = 250,
  ) {
    this.serverUrl = llamaServerUrl(serverUrl);
  }

  private async fetch(path: string, signal: AbortSignal, body?: object): Promise<Response> {
    const headers = sendableHeaders({
      ...(this.apiKey && { authorization: `Bearer ${this.apiKey}` }),
      ...(body && { "content-type": "application/json" }),
    });
    try {
      return await fetch(this.serverUrl + path, {
        signal,
        headers,
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      // fetch 自己只说 "fetch failed",原因在 cause 里。
      const reason = errorMessage((error as Error).cause ?? error);
      throw new Error(`Could not reach llama.cpp server at ${this.serverUrl}: ${reason}`);
    }
  }

  private async json(
    path: string,
    options: { signal?: AbortSignal | undefined; body?: object; timeoutMs?: number } = {},
  ): Promise<Record<string, unknown> | undefined> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const response = await this.fetch(path, signal, options.body);
    const payload = jsonObject(await response.json().catch(() => undefined));
    if (response.ok) return payload;
    const message = jsonObject(payload?.error)?.message;
    throw new Error(
      typeof message === "string" && message
        ? message
        : `llama.cpp returned HTTP ${response.status}`,
    );
  }

  async list(
    options: { reload?: boolean; signal?: AbortSignal | undefined } = {},
  ): Promise<LlamaModel[]> {
    const path = options.reload ? "/models?reload=1" : "/models";
    const models = (await this.json(path, { signal: options.signal }))?.data;
    if (!Array.isArray(models)) throw new Error("llama.cpp returned an invalid model catalog");
    for (const model of models) {
      const { id, status } = jsonObject(model) ?? {};
      // 只服务一个模型的 llama-server 也有 /models,但没有 status。
      if (typeof id !== "string" || typeof jsonObject(status)?.value !== "string")
        throw new Error("Server is not running in llama.cpp router mode");
    }
    return models;
  }

  private async find(
    name: string,
    options?: { reload?: boolean; signal?: AbortSignal | undefined },
  ): Promise<LlamaModel | undefined> {
    const models = await this.list(options);
    return (
      models.find(({ id }) => id === name) ?? models.find(({ aliases }) => aliases?.includes(name))
    );
  }

  /** 路由器是否在首次请求时自动加载未加载的模型。 */
  async autoload(signal?: AbortSignal): Promise<boolean> {
    return (await this.json("/props", { signal }))?.models_autoload === true;
  }

  /** 停下模型,等它的进程退出。对正在下载的模型是暂停:已下的部分留着。 */
  async unload(model: string, signal?: AbortSignal): Promise<void> {
    await this.cancel(model, signal);
    while (
      ["loading", "loaded", "sleeping", "downloading"].includes(
        (await this.find(model, { signal }))?.status.value ?? "",
      )
    )
      await delay(this.pollMs, undefined, { signal });
  }

  /** 只请求停下,不等结果。 */
  async cancel(model: string, signal?: AbortSignal): Promise<void> {
    await this.json("/models/unload", { body: { model }, signal });
  }

  async load(model: string, report: Report = () => {}, signal?: AbortSignal): Promise<void> {
    await this.following(model, signal, reportStatus, async () => {
      await this.json("/models/load", { body: { model }, signal });
      report({ message: "Loading model" });
      for (;;) {
        const status = (await this.find(model, { signal }))?.status;
        // 设了很短的空闲时限时,可能已经从 loaded 变成 sleeping。
        if (status?.value === "loaded" || status?.value === "sleeping") return;
        if (status?.value !== "loading")
          throw new Error(
            status?.failed && status.exit_code !== undefined
              ? `Model exited with code ${status.exit_code}`
              : "Model stopped before it finished loading",
          );
        await delay(this.pollMs, undefined, { signal });
      }
    });

    function reportStatus({ data }: RouterEvent): void {
      const progress = jsonObject(data)?.progress;
      if (progress) report(loadingProgress(progress));
    }
  }

  /** 让路由器从 Hugging Face 下载 owner/repository[:quant]。没下完的会接着下。 */
  async download(model: string, report: Report = () => {}, signal?: AbortSignal): Promise<void> {
    let failed = false;
    await this.following(model, signal, onEvent, async () => {
      // 路由器先向 Hugging Face 核对文件,登记之后才回应,比别的请求慢。
      // 登记之前它不认识这个模型,停不了;断开连接也拦不住。所以取消时等它回应,再由调用者去停。
      const stopping = () => report({ message: "Stopping when the server has checked the files" });
      signal?.throwIfAborted();
      signal?.addEventListener("abort", stopping, { once: true });
      try {
        await this.json("/models", { body: { model }, timeoutMs: 60_000 });
      } finally {
        signal?.removeEventListener("abort", stopping);
      }
      signal?.throwIfAborted();
      report({ message: "Downloading model" });
      for (;;) {
        const current = await this.find(model, { signal });
        if (current?.status.value !== "downloading") break;
        if (current.status.progress) report(downloadingProgress(current.status.progress));
        await delay(this.pollMs * 2, undefined, { signal });
      }
      // 停下时成败都叫 downloaded,重读之后才分得开。没下完的仍用请求里的名字列为 incomplete;
      // 下完的按缓存里的文件列为 仓库:档位,可能与请求的写法不同,所以找不到不算失败。
      const result = await this.find(model, { reload: true, signal });
      if (failed || result?.status.value === "incomplete" || result?.incomplete_sidecars?.length)
        throw new Error(
          "The download stopped before it finished. Download it again to continue from the files already there; the llama.cpp server log has the reason.",
        );
    });

    function onEvent({ event, data }: RouterEvent): void {
      if (event === "download_failed") failed = true;
      if (event === "download_progress")
        report(downloadingProgress(jsonObject(data)?.progress ?? data));
    }
  }

  /** 做 work 期间把这个模型的事件交给 onEvent。连不上或中途断开都不影响 work。 */
  private async following(
    model: string,
    signal: AbortSignal | undefined,
    onEvent: (event: RouterEvent) => void,
    work: () => Promise<void>,
  ): Promise<void> {
    const over = new AbortController();
    const listen = async () => {
      const response = await this.fetch("/models/sse", over.signal);
      if (!response.ok || !response.body) return;
      for await (const data of sseData(response.body, { stallTimeoutMs: 0 })) {
        const event = jsonObject(parsed(data));
        if (event?.model === model && !over.signal.aborted && !signal?.aborted)
          onEvent(event as unknown as RouterEvent);
      }
    };
    listen().catch(() => {});
    try {
      await work();
    } finally {
      over.abort();
    }
  }
}

/** 不是 JSON 的一帧跳过,后面的照常读。 */
function parsed(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}

interface RouterEvent {
  model: string;
  event: string;
  data?: unknown;
}
