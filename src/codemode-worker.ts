// VM 桥接与分批微任务排空派生自 pi-codemode 1.5.0 runtime/vm.ts、worker.ts。
// Copyright (c) 2025 Mario Zechner. MIT，许可见 licenses/pi-MIT.txt。
import { parentPort, workerData } from "node:worker_threads";
import { JSException, type JSValueHandle, MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";
import type { ScriptMessage, ScriptReply, ScriptWorkerData } from "./codemode-protocol.js";

const data = workerData as ScriptWorkerData;
const interrupt = new Int32Array(data.interrupt);
const interrupted = () => Atomics.load(interrupt, 0) !== 0;
const post = (message: ScriptMessage) => parentPort?.postMessage(message);

function crash(error: unknown): void {
  post({
    type: "crash",
    message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
  });
}

async function run(): Promise<void> {
  // 原生 Node 的 TypeScript Worker 不会把 .js specifier 映射到 .ts。
  const { PRELUDE_SOURCE } = await import(
    new URL(
      import.meta.url.endsWith(".ts") ? "./codemode-prelude.ts" : "./codemode-prelude.js",
      import.meta.url,
    ).href
  );
  const vm = await QuickJS.create({
    wasm: data.wasm,
    memoryLimit: data.memoryLimitBytes,
    maxStackSize: MAX_STACK_SIZE,
    interruptHandler: interrupted,
    // 引擎的 fd 诊断不能绕过 TUI 输出与脚本输出限额。
    wasi: (memory) => ({
      fd_write(_fd: number, iovs: number, count: number, written: number): number {
        const view = new DataView(memory.buffer);
        let total = 0;
        for (let i = 0; i < count; i++) total += view.getUint32(iovs + i * 8 + 4, true);
        view.setUint32(written, total, true);
        return 0;
      },
    }),
  });

  let api: JSValueHandle;
  let settle: JSValueHandle;
  let stalled: JSValueHandle;
  // 3.6.2 的 executePendingJobs 会一次排空；循环 await 必须在批次之间查取消。
  const exports = vm._getExports();
  const drain = () => {
    let jobs = 0;
    while (exports.qjs_is_job_pending()) {
      if (exports.qjs_execute_pending_job() < 0) throw new Error("Promise job failed");
      if (++jobs % 50 === 0 && interrupted()) throw new Error("Execution interrupted");
    }
    vm.callFunction(stalled, api).dispose();
  };

  const bridge = vm.newFunction("bridge", (kind, a, b, c) => {
    const type = kind.toString();
    if (type === "call" || type === "global") {
      post({
        type: "call",
        id: a.toNumber(),
        target: type === "call" ? "tool" : "global",
        name: b.toString(),
        args: c === undefined || c.isUndefined ? undefined : c.toString(),
      });
    } else if (type === "output") {
      post({
        type: "output",
        item:
          a.toString() === "image"
            ? { type: "image", data: b.toString(), mimeType: c.toString() }
            : {
                type: "text",
                text: b.toString(),
                ...(a.toString() === "console" ? { console: true as const } : {}),
              },
      });
    } else if (type === "done") {
      post(
        a.toBoolean()
          ? {
              type: "done",
              ok: true,
              value: b === undefined || b.isUndefined ? undefined : b.toString(),
              writes: c.toString(),
            }
          : { type: "done", ok: false, error: b.toString() },
      );
    }
    return vm.undefined;
  });

  // Worker 的整个 WASM 实例在退出时回收，句柄只需覆盖这一轮执行。
  api = vm.withScope((scope) =>
    scope.escape(
      vm.callFunction(
        vm.evalCode(PRELUDE_SOURCE, "codemode-prelude.js"),
        vm.undefined,
        bridge,
        vm.newString(JSON.stringify(data.tools)),
        vm.newString(JSON.stringify(data.globals)),
        vm.newString(JSON.stringify(data.store)),
      ),
    ),
  );
  settle = api.getProp("settle");
  stalled = api.getProp("stalled");
  parentPort?.on("message", (message: ScriptReply) => {
    if (message.type !== "result") return;
    try {
      vm.withScope(() => {
        vm.callFunction(
          settle,
          api,
          vm.newNumber(message.id),
          message.ok ? vm.true : vm.false,
          message.payload === undefined ? vm.undefined : vm.newString(message.payload),
        );
      });
      drain();
    } catch (error) {
      crash(error);
    }
  });
  let fn: JSValueHandle;
  try {
    fn = vm.evalCode(`(async (tools, console) => {${data.code}\n})`, "codemode.js");
  } catch (error) {
    if (!(error instanceof JSException)) throw error;
    const head = error.message ? `${error.name}: ${error.message}` : error.name;
    post({
      type: "done",
      ok: false,
      error: JSON.stringify({
        name: error.name,
        message: error.message,
        stack: error.stack?.trimEnd() ? `${head}\n${error.stack.trimEnd()}` : head,
      }),
    });
    return;
  }
  vm.callFunction(api.getProp("run"), api, fn).dispose();
  fn.dispose();
  drain();
}

if (parentPort) void run().catch(crash);
