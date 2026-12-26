// 代码模式的工具一侧:列出脚本可用的工具,排队取得 Worker,把脚本的调用转给工具执行层,把结果交回模型。

import { createHash } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { renderDeclarations, renderToolSample } from "./codemode-declarations.js";
import { type CodemodeModelCatalog, modelGlobals, modelGuidance } from "./codemode-models.js";
import { runScript } from "./codemode-runtime.js";
import { parseCodemodeSource } from "./codemode-source.js";
import { assertCodemodeCall, prepareCodemodeStore } from "./codemode-store.js";
import type { CodemodeOutputItem, CodemodeTool } from "./codemode-types.js";
import { estimateTokens } from "./context.js";
import { now } from "./events.js";
import type { EventLog } from "./log.js";
import {
  contentText,
  type JsonValue,
  type ToolContent,
  type ToolResult,
  textResult,
} from "./tool-result.js";
import { rankToolSearch } from "./tool-search.js";
import {
  missingSources,
  SOURCE_WAIT_MS,
  sourcesUsedBy,
  type ToolSource,
  waitForSources,
  withSources,
} from "./tool-sources.js";
import { defineTool, type Tool, type ToolContext, ToolOutcomeUnknownError } from "./tools.js";

export type CodemodeSettings = {
  availability: "auto" | "on" | "off";
  mode: "on" | "only";
  store: "branch" | "ephemeral";
  memoryLimitMiB: number;
  timeoutMs: number;
  maxWorkers: number;
  queueTimeoutMs: number;
  maxOutputTokens: number;
  inlineBudget: number;
};

export const DEFAULT_CODEMODE_SETTINGS: Readonly<CodemodeSettings> = Object.freeze({
  availability: "auto",
  mode: "on",
  store: "branch",
  memoryLimitMiB: 256,
  timeoutMs: 0,
  maxWorkers: 2,
  queueTimeoutMs: 60_000,
  maxOutputTokens: 10_000,
  inlineBudget: 3_000,
});

const CORE_CODEMODE = Symbol("core codemode");
type CoreCodemode = Tool & {
  [CORE_CODEMODE]?: {
    settings: Readonly<CodemodeSettings>;
    tools: () => readonly Tool[];
    models?: CodemodeModelCatalog;
  };
};

/** 私有身份随描述浅复制保留;扩展同名工具不获得核心投影。 */
export function codemodeSettings(tool: Tool): Readonly<CodemodeSettings> | undefined {
  return (tool as CoreCodemode)[CORE_CODEMODE]?.settings;
}

/** 模型投影时显式形成描述快照,浅复制与用户提示覆盖不触发目录递归。 */
export function prepareCodemodeTool(tool: Tool): Tool {
  const core = (tool as CoreCodemode)[CORE_CODEMODE];
  const guidance = modelGuidance(core?.models?.() ?? []);
  return core
    ? {
        ...tool,
        description: description(
          core.settings.mode === "only"
            ? catalog(
                core
                  .tools()
                  .filter(
                    (entry) => entry.exposure !== "deferred" && entry.exposure !== "codemode",
                  ),
              )
            : [],
          core.settings,
          [tool.description, ...guidance].join("\n\n"),
        ),
      }
    : tool;
}

// 此处计数的是仍存活的 worker,不是已返回的脚本。所有 scope 共用同一队列。
let workers = 0;
let workerLimit: number | undefined;
type Waiter = { grant(): void };
const waiters: Waiter[] = [];

function admit(): void {
  while (waiters[0] && workers < (workerLimit ?? 0)) {
    workers++;
    waiters.shift()?.grant();
  }
}

function release(): void {
  workers--;
  admit();
}

function reserve(signal: AbortSignal, timeoutMs: number): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      if (error !== undefined) reject(error);
      else resolve();
      admit();
    };
    const abort = () => finish(signal.reason ?? new Error("Execution aborted"));
    const waiter: Waiter = { grant: () => finish() };
    const timer = setTimeout(
      () =>
        finish(
          new Error(
            `No codemode worker became free within ${timeoutMs} ms. The script did not start.`,
          ),
        ),
      timeoutMs,
    );
    waiters.push(waiter);
    signal.addEventListener("abort", abort, { once: true });
    admit();
  });
}

type Entry = { tool: Tool; name: string; declaration: CodemodeTool; sample: string };
const identifier = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

const scriptable = (tool: Tool): boolean =>
  !tool.modelOnly && !tool.coordinator && tool.exposure !== "hidden";

/** 工具在脚本里的名字。保留可读词干,用原名摘要消歧;库只收到唯一canonical名,没有旧名别名。 */
function scriptName(name: string): string {
  if (identifier.test(name)) return name;
  const normalized = name.replace(/[^A-Za-z0-9_$]/g, "_");
  const stem = /^[A-Za-z_$]/.test(normalized) ? normalized : `_${normalized}`;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 12);
  return `${stem.slice(0, 51)}_${hash}`;
}

/** 模型直接调用了只有脚本能用的工具:告诉它怎么调。没有脚本工具、或脚本也用不了它时不给说明。 */
export function scriptCallHint(
  name: string,
  declared: readonly Tool[],
  reachable: readonly Tool[],
): string | undefined {
  const runner = declared.find((tool) => codemodeSettings(tool));
  return runner && reachable.some((tool) => tool.name === name && scriptable(tool))
    ? `Tool "${name}" cannot be called directly. Call it from a ${runner.name} script: await tools.${scriptName(name)}(args).`
    : undefined;
}

function catalog(tools: readonly Tool[]): Entry[] {
  const names = new Set<string>();
  return tools.filter(scriptable).map((tool) => {
    const name = scriptName(tool.name);
    if (names.has(name)) throw new Error(`Ambiguous codemode identifier: ${name}`);
    names.add(name);
    const declaration: CodemodeTool = {
      name,
      description:
        name === tool.name ? tool.description : `Wire tool: ${tool.name}. ${tool.description}`,
      inputSchema: tool.parameters,
      ...(tool.outputSchema && { outputSchema: tool.outputSchema }),
      execute: () => undefined,
    };
    return { tool, name, declaration, sample: renderToolSample(declaration) };
  });
}

const RUNTIME_DESCRIPTION = [
  "Execute JavaScript in a fresh QuickJS VM inside a worker. Input is an async function body: await, return, and exit() are supported.",
  "The VM has no Node, file, network, timer, or import capabilities. All external actions use the permitted tools below through the normal validation, approval, hooks, and execution rules.",
  "Call tools.<name>(args) and await the result. Use text(value), image({data,mimeType}), console.log(value), or return value to show output; other tool results remain outside model context. Output keeps its original order. Failures keep partial output; external side effects are not rolled back.",
  "ALL_TOOLS lists this script's tool catalog. await searchTools(query, {limit?,namespace?}), await describeTool(name), and await describeNamespace(name) discover metadata without loading model declarations. Model-only coordinators are unavailable to scripts.",
  "store(key,value) saves a JSON snapshot; load(key) returns a copy; store(key,undefined) deletes. Keys must be strings. Each value is limited to 262144 UTF-16 units and the VM-local total to 1048576.",
  'An optional first line // @options: {"timeout_ms":30000,"max_output_tokens":2000} sets this run\'s deadline and text output budget. A configured hard deadline can only be shortened. The deadline includes worker queue time. Cancelled scripts stop accepting calls and cancel pending work; host side effects may still finish.',
].join("\n");

function description(
  entries: readonly Entry[],
  settings: Readonly<CodemodeSettings>,
  intro: string,
): string {
  const shown: CodemodeTool[] = [];
  let remaining = settings.inlineBudget;
  for (const entry of entries) {
    const cost = estimateTokens(renderDeclarations({ tools: [entry.declaration] }));
    if (cost <= remaining) {
      shown.push(entry.declaration);
      remaining -= cost;
    }
  }
  return `${intro}\n\nRuntime limits: ${settings.memoryLimitMiB} MiB QuickJS heap; ${settings.timeoutMs ? `${settings.timeoutMs} ms hard deadline` : "no default deadline"}; ${settings.maxWorkers} process workers; ${settings.queueTimeoutMs} ms FIFO queue wait; ${settings.maxOutputTokens} estimated text output tokens.\n\n${renderDeclarations({ tools: shown })}\nUse discovery for additional permitted tool declarations.`;
}

function discovery(entries: readonly Entry[], assertActive: () => void): CodemodeTool[] {
  const entryValue = (entry: Entry) => ({
    name: entry.name,
    wireName: entry.tool.name,
    description: entry.sample,
  });
  return [
    {
      name: "searchTools",
      spread: true,
      execute(args) {
        assertActive();
        const [query, options] = args as [
          unknown,
          { limit?: unknown; namespace?: unknown } | undefined,
        ];
        if (typeof query !== "string") throw new Error("searchTools() expects a query string");
        if (
          options !== undefined &&
          (!options || typeof options !== "object" || Array.isArray(options))
        )
          throw new Error("searchTools() options must be an object");
        const limit = options?.limit ?? 8;
        if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit <= 0)
          throw new Error("searchTools() limit must be a positive integer");
        const namespace = options?.namespace;
        if (namespace !== undefined && typeof namespace !== "string")
          throw new Error("searchTools() namespace must be a string");
        const selected = entries.filter(
          (entry) => !namespace || entry.tool.namespace?.name === namespace,
        );
        return rankToolSearch(
          query,
          selected.map((entry) => entry.tool),
          limit,
        ).map((tool) => entryValue(selected.find((entry) => entry.tool === tool) as Entry));
      },
    },
    {
      name: "describeTool",
      spread: true,
      execute(args) {
        assertActive();
        const [name] = args as unknown[];
        if (typeof name !== "string") throw new Error("describeTool() expects a tool name");
        return entries.find((entry) => entry.name === name)?.sample;
      },
    },
    {
      name: "describeNamespace",
      spread: true,
      execute(args) {
        assertActive();
        const [name] = args as unknown[];
        if (typeof name !== "string")
          throw new Error("describeNamespace() expects a namespace name");
        const selected = entries.filter((entry) => entry.tool.namespace?.name === name);
        if (!selected.length) return undefined;
        return { ...selected[0]?.tool.namespace, tools: selected.map(entryValue) };
      },
    },
  ];
}

function valueText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "undefined");
}

function outputContent(items: readonly CodemodeOutputItem[]): ToolContent[] {
  return items.map((item) => {
    if (item.type === "text") return { type: "text", text: item.text };
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(item.mimeType))
      return { type: "text", text: `[Unsupported image MIME type: ${item.mimeType}]` };
    return {
      type: "image",
      data: item.data,
      mimeType: item.mimeType as "image/png" | "image/jpeg" | "image/webp" | "image/gif",
    };
  });
}

function limitOutput(
  content: ToolContent[],
  budget: number,
  ctx: ToolContext,
  diagnostics: ToolContent[] = [],
): ToolContent[] {
  // 全文先交原 Recording output,截断只是模型投影。图像保原顺序,不计未知视觉 token。
  const full = [...content, ...diagnostics];
  ctx.output?.write(
    full.every((item) => item.type === "text") ? contentText(full) : JSON.stringify(full),
  );
  let remaining = budget;
  let truncated = false;
  const visible = content.flatMap((item): ToolContent[] => {
    if (item.type === "image") return [item];
    const cost = estimateTokens(item.text);
    if (cost <= remaining) {
      remaining -= cost;
      return [item];
    }
    truncated = true;
    if (remaining <= 0) return [];
    let low = 0;
    let high = item.text.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (estimateTokens(item.text.slice(0, middle)) <= remaining) low = middle;
      else high = middle - 1;
    }
    remaining = 0;
    return low ? [{ type: "text", text: item.text.slice(0, low) }] : [];
  });
  if (truncated)
    visible.push({
      type: "text",
      text: `[Output truncated to ${budget} estimated text tokens.${ctx.output ? ` Full output: ${ctx.output.path}` : " Full output recording is unavailable."}]`,
    });
  return [
    ...visible,
    ...diagnostics.map((item) =>
      item.type === "text" ? { ...item, text: clippedError(item.text) } : item,
    ),
  ];
}

/** 错误不占输出预算,但脚本可以把整份工具输出塞进错误里。开头是原因,末尾是行号,都留下。 */
function clippedError(text: string): string {
  const [head, tail] = [3000, 1000];
  const omitted = text.length - head - tail;
  if (omitted <= 0) return text;
  // 不留下切开的半个代理对。
  const start = text.slice(0, head).replace(/[\ud800-\udbff]$/, "");
  const end = text.slice(-tail).replace(/^[\udc00-\udfff]/, "");
  return `${start}\n[${omitted} characters omitted]\n${end}`;
}

function checkedSettings(input?: Partial<CodemodeSettings>): Readonly<CodemodeSettings> {
  const settings = { ...DEFAULT_CODEMODE_SETTINGS, ...input };
  if (
    !["auto", "on", "off"].includes(settings.availability) ||
    !["on", "only"].includes(settings.mode) ||
    !["branch", "ephemeral"].includes(settings.store)
  )
    throw new Error("Invalid codemode availability, mode, or store");
  for (const key of [
    "memoryLimitMiB",
    "timeoutMs",
    "maxWorkers",
    "queueTimeoutMs",
    "maxOutputTokens",
    "inlineBudget",
  ] as const) {
    const value = settings[key];
    if (
      !Number.isSafeInteger(value) ||
      value < 0 ||
      ((key === "memoryLimitMiB" || key === "maxWorkers") && value === 0)
    )
      throw new Error(`Invalid codemode setting: ${key}`);
  }
  if (settings.timeoutMs > 2_147_483_647 || settings.queueTimeoutMs > 2_147_483_647)
    throw new Error("Codemode timeout settings must be at most 2147483647 ms");
  return Object.freeze(settings);
}

export function createCodemode(options: {
  log?: EventLog;
  tools: () => readonly Tool[];
  /** 工具还可能陆续到齐的来源;脚本开始前只等它用到的那些。 */
  sources?: () => readonly ToolSource[];
  active?: () => boolean;
  models?: CodemodeModelCatalog;
  settings?: Partial<CodemodeSettings>;
}): Tool {
  const modelScope = options.log &&
    options.models && {
      log: options.log,
      catalog: options.models,
    };
  const settings = checkedSettings(options.settings);
  // 宿主在启动时选定全进程容量;后来的scope不得悄悄改大或改小。
  workerLimit ??= settings.maxWorkers;
  if (workerLimit !== settings.maxWorkers)
    throw new Error(
      `Codemode maxWorkers is fixed at ${workerLimit} for this process. All scopes must use the same value. Restart the process to change this limit.`,
    );
  const assertActive = () => {
    if (options.active && !options.active()) throw new Error("Codemode scope is inactive.");
  };
  const tool = defineTool({
    name: "codemode",
    modelOnly: true,
    coordinator: true,
    concurrency: "parallel",
    description: `${RUNTIME_DESCRIPTION}\n${
      settings.store === "branch"
        ? "Store values persist on the current session branch across scripts, compaction, and resume. Only successful scripts with confirmed nested outcomes commit changes. Concurrent scripts read their own startup snapshots; the last committed write to a key wins, so increments are not transactional. Later result-processing failures do not undo committed values. Stored data enters model context only if explicitly printed or returned."
        : "Store values exist only within this script and are discarded when it ends. Existing branch values are neither read nor deleted."
    }`,
    parameters: Type.Object({
      code: Type.String({
        description:
          "JavaScript async function body, optionally preceded by a first-line // @options: JSON directive.",
      }),
    }),
    async execute({ code }, ctx) {
      if (!ctx.invokeTool) throw new Error("Codemode requires the host tool execution gateway.");
      const log = settings.store === "branch" ? options.log : undefined;
      if (settings.store === "branch") {
        if (!log) throw new Error("Codemode branch store requires the session EventLog.");
        assertCodemodeCall(log.events, ctx.callEvent, ctx.callId);
      }
      const invokeTool = ctx.invokeTool;
      const source = parseCodemodeSource(code);
      ctx.signal.throwIfAborted();
      assertActive();
      const started = performance.now();
      const configured = settings.timeoutMs || Number.POSITIVE_INFINITY;
      const deadline = Math.min(configured, source.options.timeoutMs ?? Number.POSITIVE_INFINITY);
      const sources = () => options.sources?.() ?? [];
      const arrived = await waitForSources(
        () => sourcesUsedBy(source.code, sources()),
        ctx.signal,
        Math.min(SOURCE_WAIT_MS, deadline),
      );
      ctx.signal.throwIfAborted();
      if (!arrived && deadline <= SOURCE_WAIT_MS)
        return {
          ...textResult(
            `Script failed: its ${deadline} ms limit passed while it waited for tools, so it did not start. ${missingSources(sources()) ?? ""}`.trim(),
          ),
          isError: true,
        };
      assertActive();
      const entries = catalog(options.tools());
      const unknown = new Set<string>();
      const pending = new Set<Promise<unknown>>();
      const track = (operation: Promise<unknown>) => {
        pending.add(operation);
        void operation.finally(() => pending.delete(operation)).catch(() => undefined);
        return operation;
      };
      let modelUnknown = false;
      const sandboxTools = entries.map(
        (entry): CodemodeTool => ({
          ...entry.declaration,
          description: entry.sample,
          execute(args, { signal }) {
            assertActive();
            // 目录快照不能把已撤回/替换的实现重投新地址。
            if (
              !options
                .tools()
                .some(
                  (live) =>
                    live.name === entry.tool.name &&
                    live.execute === entry.tool.execute &&
                    !live.modelOnly &&
                    !live.coordinator &&
                    live.exposure !== "hidden",
                )
            )
              throw new Error(`Tool is no longer available: ${entry.tool.name}`);
            const operation = (async () => {
              try {
                const outcome = await invokeTool(entry.tool.name, args, signal);
                if (outcome.outcome === "unknown") {
                  unknown.add(entry.tool.name);
                  throw new ToolOutcomeUnknownError(
                    `Nested tool ${entry.tool.name} has no confirmed result.`,
                  );
                }
                if (entry.tool.outputSchema && outcome.structuredContent !== undefined)
                  return outcome.structuredContent;
                const text = contentText(outcome.content);
                if (outcome.isError) throw new Error(text || `Tool ${entry.tool.name} failed`);
                return text;
              } catch (error) {
                if (error instanceof ToolOutcomeUnknownError) unknown.add(entry.tool.name);
                throw error;
              }
            })();
            return track(operation);
          },
        }),
      );
      const globals = discovery(entries, assertActive);
      const availableModels = modelScope?.catalog() ?? [];
      if (modelScope && availableModels.length) {
        const { log: sessionLog, catalog: models } = modelScope;
        globals.push(
          ...modelGlobals({
            available: availableModels,
            catalog: (provider) => {
              assertActive();
              return models(provider);
            },
            log: sessionLog,
            origin: () => {
              assertActive();
              assertCodemodeCall(sessionLog.events, ctx.callEvent, ctx.callId);
              return { callEvent: ctx.callEvent, callId: ctx.callId as string };
            },
            track,
            unknown: () => {
              modelUnknown = true;
            },
          }),
        );
      }
      try {
        await reserve(ctx.signal, Math.min(deadline, settings.queueTimeoutMs));
      } catch (error) {
        return {
          ...textResult(`Script failed: ${error instanceof Error ? error.message : String(error)}`),
          isError: true,
        };
      }
      let store: Readonly<Record<string, unknown>> = {};
      try {
        // 在真正取得worker槽后取快照,排队时间不冻结旧值。
        ctx.signal.throwIfAborted();
        assertActive();
        if (log) store = prepareCodemodeStore(log.events, ctx.callEvent, ctx.callId);
      } catch (error) {
        release();
        throw error;
      }
      const missing = missingSources(sources());
      const result = await runScript({
        code: source.code,
        ...(missing && { missing }),
        tools: sandboxTools,
        globals,
        store,
        memoryLimitBytes: settings.memoryLimitMiB * 1024 * 1024,
        timeoutMs: Math.max(1, deadline - (performance.now() - started)),
        signal: ctx.signal,
        onExit: release,
      });
      // 脚本结束时未await的宿主调用已取消;gateway先写unknown,然后才形成外层可见结果。
      await Promise.allSettled([...pending]);
      if (log && result.ok && !ctx.signal.aborted && !unknown.size && !modelUnknown) {
        assertActive();
        assertCodemodeCall(log.events, ctx.callEvent, ctx.callId);
        if (Object.keys(result.set).length || result.deleted.length)
          log.append({
            type: "codemode/store",
            at: now(),
            callEvent: ctx.callEvent,
            callId: ctx.callId as string,
            set: result.set as Record<string, JsonValue>,
            delete: result.deleted,
          });
      }
      const content = outputContent(result.output);
      if (result.ok && result.value !== undefined)
        content.push({ type: "text", text: valueText(result.value) });
      const diagnostics: ToolContent[] = [];
      if (!result.ok)
        diagnostics.push({
          type: "text",
          text: `Script error (${result.kind}): ${result.message}`,
        });
      // 失败诊断不受脚本输出预算影响;unknown固定正文由gateway统一追加。
      const visible = limitOutput(
        content,
        source.options.maxOutputTokens ?? settings.maxOutputTokens,
        ctx,
        diagnostics,
      );
      if (modelUnknown)
        throw new ToolOutcomeUnknownError("A model operation has no confirmed result.", {
          partial: visible,
        });
      return {
        content: visible,
        ...(!result.ok || unknown.size ? { isError: true } : {}),
      } satisfies ToolResult;
    },
  });
  return Object.assign(withSources(tool, options.sources), {
    [CORE_CODEMODE]: {
      settings,
      tools: options.tools,
      ...(modelScope && { models: modelScope.catalog }),
    },
  });
}
