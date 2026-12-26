// 一个 Worker 跑一段脚本:建 VM、装前导脚本、逐个执行微任务、把调用与输出转给宿主。
// 输出上限、存储、图片检查、名字纠错和"结束只报一次"都在这一侧,脚本改写内建对象影响不到。
import { parentPort, workerData } from "node:worker_threads";
import { JSException, type JSValueHandle, MAX_STACK_SIZE, QuickJS } from "quickjs-wasi";
import type { ScriptMessage, ScriptReply, ScriptWorkerData } from "./codemode-protocol.js";
import type { CodemodeOutputItem } from "./codemode-types.js";

const PRELUDE_FILE = "clarook:codemode-prelude";
const SCRIPT_FILE = "script.js";
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const MAX_OUTPUT_ITEMS = 100_000;
const MAX_VALUE_CHARS = 256 * 1024;
const MAX_STORE_CHARS = 1024 * 1024;
/** 未返回的调用的参数留在宿主内存里,VM 的内存上限管不到。 */
const MAX_PENDING_CHARS = 16 * 1024 * 1024;
const LISTED_NAMES = 20;

const input = workerData as ScriptWorkerData;
const cancelled = new Int32Array(input.interrupt);
let ended = false;
const stopped = () => ended || Atomics.load(cancelled, 0) !== 0;
const send = (message: ScriptMessage) => parentPort?.postMessage(message);

// ---- 结束:三个出口共用一个标志,先到的算数 ----

function end(message: ScriptMessage): void {
  if (stopped()) return;
  ended = true;
  send(message);
}

/** 前导脚本自己的栈帧对写脚本的人没有意义。 */
function scriptFrames(stack: string): string {
  return stack
    .split("\n")
    .filter((line) => line.trim() && !line.includes(PRELUDE_FILE))
    .join("\n");
}

function fail(message: string, name = "", stack = ""): void {
  const title = [name, message].filter(Boolean).join(": ");
  const frames = scriptFrames(stack);
  end({ type: "done", ok: false, message: frames ? `${title}\n${frames}` : title });
}

function crash(error: unknown): void {
  end({ type: "crash", message: error instanceof Error ? error.message : String(error) });
}

// ---- 输出 ----

let outputChars = 0;
let outputItems = 0;

/** 返回文字表示被拒,前导脚本据此抛错离开;此时失败已经上报。 */
function output(item: CodemodeOutputItem): string | undefined {
  if (stopped()) return undefined;
  outputChars += item.type === "text" ? item.text.length : item.data.length;
  outputItems++;
  if (outputChars > MAX_OUTPUT_CHARS || outputItems > MAX_OUTPUT_ITEMS) {
    const problem = `The script output exceeds the limit of ${MAX_OUTPUT_CHARS} characters or ${MAX_OUTPUT_ITEMS} items. Print less.`;
    fail(problem, "RangeError");
    return problem;
  }
  send({ type: "output", item });
  return undefined;
}

/** 声明的类型常与内容不符,供应商按内容校验,所以只看文件头。 */
function imageType(head: Buffer): string | undefined {
  const ascii = head.toString("latin1");
  if (ascii.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (ascii.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (/^GIF8[79]a/.test(ascii)) return "image/gif";
  if (ascii.startsWith("RIFF") && ascii.startsWith("WEBP", 8)) return "image/webp";
  return undefined;
}

function imageData(data: string): string | undefined {
  const digits = data.replace(/={1,2}$/, "");
  if (!digits || data.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(digits))
    return "The image data is not valid base64: use the standard alphabet with padding and no line breaks.";
  const mimeType = imageType(Buffer.from(data.slice(0, 24), "base64"));
  if (!mimeType) return "The image data is not a PNG, JPEG, GIF or WebP file.";
  return output({ type: "image", data, mimeType });
}

function imageUri(uri: string): string | undefined {
  if (/^https?:/i.test(uri))
    return "image() cannot fetch URLs. Get the image through a tool and pass its image block.";
  const header = /^data:[^,]{0,200};base64,/i.exec(uri);
  if (!header) return 'image() needs a base64 data URI such as "data:image/png;base64,...".';
  return imageData(uri.slice(header[0].length));
}

// ---- 存储:VM 内没有副本,load 时才取 ----

const stored = new Map(Object.entries(input.store));
const writes = new Map<string, string | undefined>();
let storedChars = 0;
let changedChars = 0;
for (const [key, json] of stored) storedChars += key.length + json.length;

function save(key: string, json?: string): string | undefined {
  const previous = stored.get(key);
  // 删除也要写进会话事件,所以改动过的键另有总长。
  const changed = changedChars + (writes.has(key) ? 0 : key.length);
  if (changed > MAX_STORE_CHARS)
    return `The changed keys total more than ${MAX_STORE_CHARS} characters. Change fewer keys in one script.`;
  const without = storedChars - (previous === undefined ? 0 : key.length + previous.length);
  if (json === undefined) {
    stored.delete(key);
    storedChars = without;
  } else {
    if (json.length > MAX_VALUE_CHARS)
      return `The value for ${JSON.stringify(key.slice(0, 80))} is ${json.length} characters of JSON; one value may have ${MAX_VALUE_CHARS}. Store a summary or split it over several keys.`;
    const total = without + key.length + json.length;
    if (total > MAX_STORE_CHARS)
      return `The store would hold ${total} characters; the limit is ${MAX_STORE_CHARS}. Delete keys with store(key, undefined) first.`;
    stored.set(key, json);
    storedChars = total;
  }
  // Map 对已有的键保留首次写入的位置。
  writes.set(key, json);
  changedChars = changed;
  return undefined;
}

function finish(value?: string): void {
  const changes = [...writes].map(([key, json]): [string, string?] =>
    json === undefined ? [key] : [key, json],
  );
  end({ type: "done", ok: true, value, writes: changes });
}

// ---- 写错的成员名 ----

const squash = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function memberNames(owner: string): string[] {
  if (owner === "tools") return input.tools.map((tool) => tool.name);
  return input.globals
    .filter((entry) => entry.name.startsWith(`${owner}.`))
    .map((entry) => entry.name.slice(owner.length + 1));
}

/** 只差大小写与标点、且只有一个成员对得上时,就是那个成员。 */
function alias(owner: string, key: string): string | undefined {
  const wanted = squash(key);
  const matches = memberNames(owner).filter((name) => squash(name) === wanted);
  return wanted && matches.length === 1 ? matches[0] : undefined;
}

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++)
      next.push(
        Math.min(
          (next[j] as number) + 1,
          (row[j + 1] as number) + 1,
          (row[j] as number) + (a[i] === b[j] ? 0 : 1),
        ),
      );
    row = next;
  }
  return row[b.length] as number;
}

function unknownMember(owner: string, key: string): string {
  const names = memberNames(owner);
  // 键来自脚本,可以任意长;编辑距离按长度平方计。
  const wanted = squash(key.slice(0, 100));
  const near = names
    .map((name) => {
      const known = squash(name);
      const contained =
        Math.min(wanted.length, known.length) > 2 &&
        (known.includes(wanted) || wanted.includes(known));
      return { name, distance: contained ? 1 : editDistance(wanted, known), size: known.length };
    })
    .filter(({ distance, size }) => distance <= Math.max(1, Math.min(wanted.length, size) / 3))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 5)
    .map(({ name }) => name);
  return [
    `${owner}.${key.slice(0, 100)} does not exist.`,
    ...(near.length ? [`Similar names: ${near.join(", ")}.`] : []),
    ...(names.length && names.length <= LISTED_NAMES ? [`Available: ${names.join(", ")}.`] : []),
    ...(owner === "tools"
      ? [
          "ALL_TOOLS lists every tool and await searchTools(query) finds one.",
          ...(input.missing ? [input.missing] : []),
        ]
      : []),
  ].join(" ");
}

// ---- VM ----

/** 调用编号与它的参数长度。 */
const pendingCalls = new Map<number, number>();
let pendingChars = 0;

/** 前导脚本与 Worker 之间只传字符串和 undefined。 */
const hostFunctions: Record<string, (...args: string[]) => unknown> = {
  call(id, target, name, args) {
    if (stopped()) return;
    const size = args?.length ?? 0;
    pendingCalls.set(Number(id), size);
    pendingChars += size;
    if (pendingChars > MAX_PENDING_CHARS || pendingCalls.size > MAX_OUTPUT_ITEMS)
      return fail(
        `The unfinished calls exceed the limit of ${MAX_PENDING_CHARS} argument characters or ${MAX_OUTPUT_ITEMS} calls. Await calls before starting more.`,
        "RangeError",
      );
    send({ type: "call", id: Number(id), target: target as "tool" | "global", name, args });
  },
  text: (text) => output({ type: "text", text }),
  log: (text) => output({ type: "text", text, console: true }),
  imageUri,
  imageData,
  save,
  load: (key) => stored.get(key),
  alias,
  unknown: unknownMember,
  frames: scriptFrames,
  finish,
  fail,
};

function createVm(): Promise<QuickJS> {
  return QuickJS.create({
    wasm: input.wasm as WebAssembly.Module,
    maxStackSize: MAX_STACK_SIZE,
    ...(input.memoryLimitBytes !== undefined && { memoryLimit: input.memoryLimitBytes }),
    interruptHandler: stopped,
    // 引擎把诊断写到标准输出,会弄乱终端界面。字节数要报全,否则 libc 会一直重试。
    wasi: (memory) => ({
      fd_write(_fd: number, vectors: number, count: number, written: number) {
        const view = new DataView(memory.buffer);
        let bytes = 0;
        for (let i = 0; i < count; i++) bytes += view.getUint32(vectors + i * 8 + 4, true);
        view.setUint32(written, bytes, true);
        return 0;
      },
    }),
  });
}

function hostObject(vm: QuickJS): JSValueHandle {
  const host = vm.newObject();
  // 引擎复制返回值但不释放它的句柄;留到下一次调用时释放,循环 load 才不会占满内存。
  let returned: JSValueHandle | undefined;
  for (const [name, run] of Object.entries(hostFunctions))
    host.setProp(
      name,
      vm.newFunction(name, (...handles) => {
        returned?.dispose();
        returned = undefined;
        const args = handles.map((handle) => (handle.isUndefined ? undefined : handle.toString()));
        const result = run(...(args as string[]));
        if (typeof result !== "string") return vm.undefined;
        returned = vm.newString(result);
        return returned;
      }),
    );
  return host;
}

async function main(): Promise<void> {
  // Node 直接跑源码时没有编译产物,扩展名跟着本文件走。
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const preludeUrl = new URL(`./codemode-prelude.${extension}`, import.meta.url).href;
  const [vm, prelude] = await Promise.all([
    createVm(),
    import(preludeUrl) as Promise<typeof import("./codemode-prelude.js")>,
  ]);
  const kernel = vm.callFunction(
    vm.evalCode(prelude.PRELUDE_SOURCE, PRELUDE_FILE),
    vm.undefined,
    vm.global,
    hostObject(vm),
    vm.newString(JSON.stringify({ tools: input.tools, globals: input.globals })),
  );
  const run = kernel.getProp("run");
  const settle = kernel.getProp("settle");
  let completion: JSValueHandle | undefined;

  // 引擎自带的 executePendingJobs 一次排空,循环 await 时不会返回,也就看不到取消。
  const drain = () => {
    const engine = vm._getExports();
    while (!stopped() && engine.qjs_is_job_pending())
      if (engine.qjs_execute_pending_job() < 0) throw new JSException(vm.getException());
    if (stopped() || pendingCalls.size) return;
    if (completion?.promiseState === 2)
      fail("The script ended, but its result could not be passed to the host.");
    else
      fail(
        "The script is waiting for a promise that can never settle: no tool call is pending and the VM has no timers. Await tool calls, or promises that your own code resolves.",
      );
  };

  /** 从 VM 抛出来的算脚本失败,其余是运行环境出错。 */
  const guarded = (step: () => void) => {
    try {
      step();
      drain();
    } catch (error) {
      if (error instanceof JSException) fail(error.message, error.name, error.stack);
      else crash(error);
    }
  };

  parentPort?.on("message", (reply: ScriptReply) =>
    guarded(() => {
      const size = pendingCalls.get(reply.id);
      if (size === undefined) return;
      pendingCalls.delete(reply.id);
      pendingChars -= size;
      const payload = reply.payload === undefined ? vm.undefined : vm.newString(reply.payload);
      vm.callFunction(
        settle,
        vm.undefined,
        vm.newNumber(reply.id),
        reply.ok ? vm.true : vm.false,
        payload,
      ).dispose();
      if (payload !== vm.undefined) payload.dispose();
    }),
  );
  guarded(() => {
    // 开头不换行,报错的行号才对得上;结尾换行,最后一行可以是注释。
    const body = vm.evalCode(`(async (tools, console) => {${input.code}\n})`, SCRIPT_FILE);
    completion = vm.callFunction(run, vm.undefined, body);
  });
}

main().catch(crash);
