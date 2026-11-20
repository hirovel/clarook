// 生命周期与 JSON 桥接语义参考 pi-codemode 1.5.0 runtime/{host,execution}.ts。
// Copyright (c) 2025 Mario Zechner. MIT，许可见 licenses/pi-MIT.txt。
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { ScriptMessage, ScriptReply, ScriptWorkerData } from "./codemode-protocol.js";
import type {
  CodemodeCall,
  CodemodeError,
  CodemodeOutputItem,
  CodemodeResult,
  CodemodeStoreWrites,
  CodemodeTool,
} from "./codemode-types.js";

// 同一进程共用编译结果，每次执行仍创建独立 Worker 和 WASM 实例。
let wasm: Promise<object> | undefined;
function compiledWasm(): Promise<object> {
  if (!wasm) {
    const path = createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");
    const engine = (
      globalThis as unknown as {
        WebAssembly: { compile(bytes: Uint8Array): Promise<object> };
      }
    ).WebAssembly;
    wasm = readFile(path)
      .then((bytes) => engine.compile(bytes))
      .catch((error: unknown) => {
        wasm = undefined;
        throw error;
      });
  }
  return wasm;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function storeSnapshot(store?: Readonly<Record<string, unknown>>): Record<string, string> {
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(store ?? {})) {
    const json = JSON.stringify(value);
    if (json !== undefined) entries.push([key, json]);
  }
  // fromEntries 对 __proto__ 也创建自有数据属性。
  return Object.fromEntries(entries);
}

function storeWrites(json: string): CodemodeStoreWrites {
  const entries: unknown = JSON.parse(json);
  if (!Array.isArray(entries)) throw new Error("Store writes are not an array");
  const set: [string, unknown][] = [];
  const deleted: string[] = [];
  for (const entry of entries) {
    if (
      !Array.isArray(entry) ||
      typeof entry[0] !== "string" ||
      (entry.length === 2 ? typeof entry[1] !== "string" : entry.length !== 1)
    )
      throw new Error("Store writes contain a malformed entry");
    if (entry.length === 1) deleted.push(entry[0]);
    else set.push([entry[0], JSON.parse(entry[1])]);
  }
  return { set: Object.fromEntries(set), delete: deleted };
}

function scriptError(json: string): CodemodeError {
  const error: unknown = JSON.parse(json);
  if (!error || typeof error !== "object") throw new Error("Script error is not an object");
  const { name, message: detail, stack } = error as Record<string, unknown>;
  if (
    typeof detail !== "string" ||
    (name !== undefined && typeof name !== "string") ||
    (stack !== undefined && typeof stack !== "string")
  )
    throw new Error("Script error is malformed");
  return {
    kind: "script",
    message: detail,
    ...(name === undefined ? {} : { name }),
    ...(stack === undefined ? {} : { stack }),
  };
}

function globalsTable(globals: readonly CodemodeTool[]): Map<string, CodemodeTool> {
  const reserved = new Set([
    "tools",
    "ALL_TOOLS",
    "console",
    "text",
    "image",
    "exit",
    "globalThis",
    "store",
    "load",
  ]);
  const result = new Map<string, CodemodeTool>();
  const namespaces = new Set<string>();
  for (const global of globals) {
    const parts = global.name.split(".");
    if (
      parts.length > 2 ||
      !parts.every((part) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part)) ||
      reserved.has(parts[0] as string)
    )
      throw new Error(`Invalid global name "${global.name}"`);
    if (result.has(global.name)) throw new Error(`Global "${global.name}" is already registered`);
    if (parts.length === 2) namespaces.add(parts[0] as string);
    result.set(global.name, global);
  }
  for (const name of namespaces) {
    if (result.has(name)) throw new Error(`Global "${name}" conflicts with its namespace`);
  }
  return result;
}

type RuntimeOptions = {
  tools?: CodemodeTool[];
  globals?: CodemodeTool[];
  memoryLimitBytes?: number;
  timeoutMs?: number;
  /** 只在 Worker 真正退出时释放；构造失败则立即归还。 */
  acquireWorker?: () => () => void;
};
type ExecuteOptions = { signal?: AbortSignal; store?: Readonly<Record<string, unknown>> };
type Pending = { controller: AbortController; record?: CodemodeCall; started: number };
type Running = { cancel(): void; result: Promise<CodemodeResult> };

/** 执行一轮隔离脚本；close 取消本地等待，不等待不合作的宿主调用。 */
export class ScriptRuntime {
  private readonly running = new Set<Running>();
  private closed = false;

  constructor(private readonly options: RuntimeOptions = {}) {}

  async execute(code: string, options: ExecuteOptions = {}): Promise<CodemodeResult> {
    if (this.closed) throw new Error("Script runtime is closed");
    const tools = new Map<string, CodemodeTool>();
    for (const tool of this.options.tools ?? []) {
      if (tools.has(tool.name)) throw new Error(`Tool "${tool.name}" is already registered`);
      tools.set(tool.name, tool);
    }
    const globals = globalsTable(this.options.globals ?? []);
    const store = storeSnapshot(options.store);
    const output: CodemodeOutputItem[] = [];
    const calls: CodemodeCall[] = [];
    const pending = new Map<number, Pending>();
    let worker: Worker | undefined;
    let interrupt: Int32Array | undefined;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolve!: (result: CodemodeResult) => void;
    const result = new Promise<CodemodeResult>((done) => {
      resolve = done;
    });
    const stop = () => {
      if (interrupt) Atomics.store(interrupt, 0, 1);
      if (worker) {
        void worker.terminate().catch(() => undefined);
        worker.unref();
      }
    };
    const finish = (error?: CodemodeError, value?: unknown, writes?: CodemodeStoreWrites) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", aborted);
      const ended = performance.now();
      for (const call of pending.values()) {
        if (call.record) call.record.durationMs = ended - call.started;
        call.controller.abort();
      }
      pending.clear();
      stop();
      resolve(
        error
          ? { ok: false, error, output, calls }
          : { ok: true, value, output, calls, storeWrites: writes ?? { set: {}, delete: [] } },
      );
    };
    const aborted = () =>
      finish({
        kind: "aborted",
        message:
          options.signal?.reason instanceof Error
            ? options.signal.reason.message
            : "Execution aborted",
      });
    const run: Running = {
      cancel: () => finish({ kind: "aborted", message: "Script runtime closed" }),
      result,
    };
    this.running.add(run);
    const failure = (error: unknown) => finish({ kind: "sandbox", message: message(error) });
    const reply = (value: ScriptReply) => {
      if (finished) return;
      try {
        worker?.postMessage(value);
      } catch (error) {
        failure(error);
      }
    };
    const callHost = async (call: Extract<ScriptMessage, { type: "call" }>) => {
      const record: CodemodeCall | undefined =
        call.target === "tool"
          ? { name: call.name, status: "cancelled", durationMs: 0 }
          : undefined;
      if (record) calls.push(record);
      const waiting: Pending = {
        controller: new AbortController(),
        started: performance.now(),
        ...(record && { record }),
      };
      pending.set(call.id, waiting);
      let response: ScriptReply;
      try {
        const target = (call.target === "tool" ? tools : globals).get(call.name);
        if (!target) throw new Error(`Unknown ${call.target} "${call.name}"`);
        const args: unknown = call.args === undefined ? undefined : JSON.parse(call.args);
        const value = await target.execute(args, { signal: waiting.controller.signal });
        response = {
          type: "result",
          id: call.id,
          ok: true,
          payload: value === undefined ? undefined : JSON.stringify(value),
        };
      } catch (error) {
        response = { type: "result", id: call.id, ok: false, payload: message(error) };
      }
      if (!pending.delete(call.id)) return;
      if (record) {
        record.status = response.ok ? "ok" : "error";
        record.durationMs = performance.now() - waiting.started;
      }
      reply(response);
    };
    const receive = (value: unknown) => {
      if (finished) return;
      // Node --watch 的依赖报告复用 Worker 通道。
      if (
        value &&
        typeof value === "object" &&
        ("watch:import" in value || "watch:require" in value)
      )
        return;
      try {
        if (!value || typeof value !== "object") throw new Error("Unknown Worker message");
        const incoming = value as ScriptMessage;
        switch (incoming.type) {
          case "output":
            output.push(incoming.item);
            break;
          case "call":
            if (pending.has(incoming.id)) throw new Error("Duplicate call id");
            void callHost(incoming);
            break;
          case "done":
            if (incoming.ok)
              finish(
                undefined,
                incoming.value === undefined ? undefined : JSON.parse(incoming.value),
                storeWrites(incoming.writes),
              );
            else finish(scriptError(incoming.error));
            break;
          case "crash":
            failure(new Error(incoming.message));
            break;
          default:
            throw new Error("Unknown Worker message");
        }
      } catch (error) {
        failure(error);
      }
    };
    if (options.signal?.aborted) aborted();
    else options.signal?.addEventListener("abort", aborted, { once: true });
    const timeout = this.options.timeoutMs ?? Number.POSITIVE_INFINITY;
    if (!finished && Number.isFinite(timeout)) {
      timer = setTimeout(
        () => finish({ kind: "timeout", message: `Execution timed out after ${timeout} ms` }),
        timeout,
      );
    }
    if (!finished)
      void Promise.resolve()
        .then(compiledWasm)
        .then((module) => {
          if (finished) return;
          const shared = new SharedArrayBuffer(4);
          interrupt = new Int32Array(shared);
          const data: ScriptWorkerData = {
            code,
            store,
            wasm: module,
            interrupt: shared,
            memoryLimitBytes: this.options.memoryLimitBytes,
            tools: [...tools.values()].map((tool) => ({
              name: tool.name,
              description: tool.description ?? "",
            })),
            globals: [...globals.values()].map((global) => ({
              name: global.name,
              spread: global.spread === true,
            })),
          };
          const release = this.options.acquireWorker?.();
          try {
            worker = new Worker(
              new URL(
                import.meta.url.endsWith(".ts") ? "./codemode-worker.ts" : "./codemode-worker.js",
                import.meta.url,
              ),
              { workerData: data },
            );
          } catch (error) {
            release?.();
            throw error;
          }
          if (release) worker.once("exit", release);
          worker.on("message", receive);
          worker.on("error", failure);
          worker.on("exit", (code) =>
            failure(new Error(`Worker exited with code ${code} before the script settled`)),
          );
        })
        .catch(failure);
    try {
      return await result;
    } finally {
      this.running.delete(run);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const run of this.running) run.cancel();
    await Promise.all([...this.running].map((run) => run.result));
  }
}
