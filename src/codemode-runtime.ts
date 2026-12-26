// 宿主一侧:起一个 Worker 跑一段脚本,替它执行工具与宿主函数,等到一个结局。
// 一次运行只有一个取消信号:脚本结束、出错、超时或被用户打断,都让它触发,未完成的宿主调用随之取消。
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { ScriptMessage, ScriptReply, ScriptWorkerData } from "./codemode-protocol.js";
import type { CodemodeOutputItem, CodemodeTool } from "./codemode-types.js";
import { errorMessage } from "./providers/errors.js";

export interface ScriptOptions {
  code: string;
  tools: readonly CodemodeTool[];
  globals: readonly CodemodeTool[];
  /** 哪些来源的工具现在不在;脚本用了不存在的工具时一并告诉它。 */
  missing?: string;
  store: Readonly<Record<string, unknown>>;
  memoryLimitBytes: number;
  /** Infinity 表示不限时。 */
  timeoutMs: number;
  signal: AbortSignal;
  /** Worker 真正退出时调用,没起来也调用;恰好一次。结果会比它先到。 */
  onExit(): void;
}

type Ending =
  | { ok: true; value: unknown; set: Record<string, unknown>; deleted: string[] }
  | { ok: false; kind: "script" | "timeout" | "aborted" | "sandbox"; message: string };
/** 失败也带着已经产生的输出;只有成功才有写集。 */
export type ScriptResult = Ending & { output: CodemodeOutputItem[] };

/** Node 直接跑源码时没有编译产物,扩展名跟着本文件走。 */
const WORKER = new URL(
  `./codemode-worker.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`,
  import.meta.url,
);

type Engine = { compile(bytes: Uint8Array): Promise<object> };
let compiled: Promise<object> | undefined;
/** 引擎只编译一次,各次运行用它各建实例;失败不记住,下次重试。 */
function engineModule(): Promise<object> {
  compiled ??= (async () => {
    const { WebAssembly } = globalThis as unknown as { WebAssembly: Engine };
    const file = createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm");
    return WebAssembly.compile(await readFile(file));
  })();
  compiled.catch(() => {
    compiled = undefined;
  });
  return compiled;
}

export async function runScript(options: ScriptOptions): Promise<ScriptResult> {
  const { tools, globals, signal, timeoutMs } = options;
  const output: CodemodeOutputItem[] = [];
  const interrupt = new SharedArrayBuffer(4);
  const over = new AbortController();
  let worker: Worker | undefined;
  let resolve!: (ending: Ending) => void;
  const ending = new Promise<Ending>((done) => {
    resolve = done;
  });
  /** 先到的结局算数。 */
  const end = (how: Ending) => {
    if (over.signal.aborted) return;
    over.abort();
    resolve(how);
  };
  const broken = (error: unknown) =>
    end({ ok: false, kind: "sandbox", message: errorMessage(error) });

  const answer = async ({ id, target, name, args }: Extract<ScriptMessage, { type: "call" }>) => {
    let reply: ScriptReply;
    try {
      const callee = (target === "tool" ? tools : globals).find((entry) => entry.name === name);
      if (!callee) throw new Error(`Unknown ${target} "${name}"`);
      const input: unknown = args === undefined ? undefined : JSON.parse(args);
      const value = await callee.execute(input, { signal: over.signal });
      reply = { id, ok: true, payload: value === undefined ? undefined : JSON.stringify(value) };
    } catch (error) {
      reply = { id, ok: false, payload: errorMessage(error) };
    }
    if (!over.signal.aborted) worker?.postMessage(reply);
  };

  const receive = (message: ScriptMessage) => {
    if (over.signal.aborted) return;
    // node --watch 也用这条通道报告依赖,不认识的消息略过。
    if (message.type === "output") output.push(message.item);
    else if (message.type === "call") void answer(message);
    else if (message.type === "crash") broken(message.message);
    else if (message.type === "done") {
      if (!message.ok) return end({ ok: false, kind: "script", message: message.message });
      const written = message.writes.filter(([, json]) => json !== undefined);
      end({
        ok: true,
        value: message.value === undefined ? undefined : JSON.parse(message.value),
        // fromEntries 对 __proto__ 也建自有属性。
        set: Object.fromEntries(written.map(([key, json]) => [key, JSON.parse(json as string)])),
        deleted: message.writes.flatMap(([key, json]) => (json === undefined ? [key] : [])),
      });
    }
  };

  const start = async () => {
    const wasm = await engineModule();
    if (over.signal.aborted) return options.onExit();
    const workerData: ScriptWorkerData = {
      code: options.code,
      wasm,
      interrupt,
      memoryLimitBytes: options.memoryLimitBytes,
      store: Object.fromEntries(
        Object.entries(options.store).map(([key, value]) => [key, JSON.stringify(value)]),
      ),
      tools: tools.map(({ name, description = "" }) => ({ name, description })),
      globals: globals.map(({ name, spread = false }) => ({ name, spread })),
      ...(options.missing && { missing: options.missing }),
    };
    worker = new Worker(WORKER, { workerData });
    worker.on("message", (message: ScriptMessage) => {
      try {
        receive(message);
      } catch (error) {
        broken(error);
      }
    });
    worker.on("error", broken);
    worker.on("exit", (code) => {
      options.onExit();
      broken(`Worker exited with code ${code} before the script settled`);
    });
  };

  const interrupted = () =>
    end({
      ok: false,
      kind: "aborted",
      message: signal.reason instanceof Error ? signal.reason.message : "Execution aborted",
    });
  signal.addEventListener("abort", interrupted, { once: true });
  if (signal.aborted) interrupted();
  const timer = Number.isFinite(timeoutMs)
    ? setTimeout(
        () =>
          end({
            ok: false,
            kind: "timeout",
            message: `Execution timed out after ${timeoutMs} ms`,
          }),
        timeoutMs,
      )
    : undefined;
  start().catch((error: unknown) => {
    options.onExit();
    broken(error);
  });

  const how = await ending;
  clearTimeout(timer);
  signal.removeEventListener("abort", interrupted);
  // 引擎每隔若干指令看一次这个标志;terminate 等不到正在跑的 WASM 自己让出。
  Atomics.store(new Int32Array(interrupt), 0, 1);
  worker?.unref();
  void worker?.terminate();
  return { ...how, output };
}
