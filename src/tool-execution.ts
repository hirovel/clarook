// 工具执行的准备、审批、调度和原始输出归同一个 module,循环只交付调用及其固定身份。
import { randomUUID } from "node:crypto";
import { scriptCallHint } from "./codemode.js";
import { type AgentEvent, now, type ToolCall } from "./events.js";
import { recordEvent, toolOutput } from "./exchange.js";
import { annotateResult, type FactsConfig } from "./facts.js";
import { originalCall } from "./history.js";
import { fitToolImages } from "./image-process.js";
import { jsonSnapshot } from "./json-snapshot.js";
import type { EventLog } from "./log.js";
import type { ApproveOrigin, ApprovePolicy, ExecutionPolicy } from "./loop.js";
import type { ResolvedModel } from "./model.js";
import type { ToolProgressUpdate } from "./provider.js";
import { errorMessage } from "./providers/errors.js";
import { RECORDING_FULL } from "./recording.js";
import {
  contentBlocks,
  contentText,
  patchToolResult,
  type ToolContent,
  type ToolResult,
  type ToolResultPatch,
  textResult,
} from "./tool-result.js";
import { cloneToolValue } from "./tool-values.js";
import { prepareArgs, type Tool, ToolOutcomeUnknownError } from "./tools.js";

/** 前置函数只通过返回值改参;观察输入不可变,原模型调用独立保留。 */
export type BeforeToolCall = (
  context: { call: Readonly<ToolCall>; args: unknown; origin?: ApproveOrigin },
  signal: AbortSignal,
  // biome-ignore lint/suspicious/noConfusingVoidType: 异步观察函数也可不返回替换值。
) => void | { args: unknown } | Promise<void | { args: unknown }>;

export type ToolExecutionResult = ToolResult & {
  isError: boolean;
  durationMs: number;
  outcome?: "unknown";
};

/** 后置显式替换模型内容/配套程序值和错误标记;原执行事实和元数据不变。 */
export type AfterToolCall = (
  context: {
    call: Readonly<ToolCall>;
    args: unknown;
    result: Readonly<ToolExecutionResult>;
    origin?: Readonly<ApproveOrigin>;
  },
  signal: AbortSignal,
  // biome-ignore lint/suspicious/noConfusingVoidType: 异步观察函数也可不返回替换值。
) => void | ToolResultPatch | Promise<void | ToolResultPatch>;

const WAIT_INTERRUPTED = Symbol("local wait interrupted");

/** 只结束本地等待;两路消费迟到结果,不强制终止扩展代码。 */
function waitForSignal<T>(
  invoke: () => T | Promise<T>,
  signal: AbortSignal,
): Promise<T | typeof WAIT_INTERRUPTED> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve(WAIT_INTERRUPTED);
      return;
    }
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      resolve(WAIT_INTERRUPTED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => (signal.aborted ? WAIT_INTERRUPTED : invoke()))
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}

const INTERRUPTED_NOTICE = "Interrupted by the user; not executed.";
const STORAGE_NOTICE = "Not executed: recording buffer filled while saving was unavailable.";
const interruptedNotice = (signal: AbortSignal) =>
  signal.reason === RECORDING_FULL ? STORAGE_NOTICE : INTERRUPTED_NOTICE;

export function appendResult(
  log: EventLog,
  callEvent: number,
  call: ToolCall,
  result: Executed,
): void {
  log.append({
    type: "tool/result",
    at: now(),
    callEvent,
    callId: call.id,
    name: call.name,
    content: result.content,
    isError: result.isError,
    ...(result.durationMs !== undefined && { durationMs: result.durationMs }),
    ...(result.outcome && { outcome: result.outcome }),
    ...(result.executionEvent !== undefined && { executionEvent: result.executionEvent }),
  });
}

type Prepared =
  | { call: ToolCall; immediate: string }
  | { call: ToolCall; tool: Tool; args: unknown; argumentsEvent: number };

type Executed = ToolResult & {
  isError: boolean;
  durationMs?: number;
  outcome?: "unknown";
  executionEvent?: number;
};

/** 只在执行捕获处检查新合同;旧string执行返回不会被转换为成功结果。 */
function checkContent(content: unknown): asserts content is ToolContent[] {
  if (
    !Array.isArray(content) ||
    content.some(
      (block) =>
        !block ||
        typeof block !== "object" ||
        (block.type === "text"
          ? typeof block.text !== "string"
          : block.type !== "image" ||
            typeof block.data !== "string" ||
            !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(block.mimeType) ||
            (block.name !== undefined && typeof block.name !== "string")),
    )
  )
    throw new TypeError("Tool content must be an ordered array of text or image blocks.");
}

function captureResult(result: ToolResult): ToolResult {
  const captured = jsonSnapshot(result).value;
  if (!captured || typeof captured !== "object" || Array.isArray(captured))
    throw new TypeError("Tools must return a ToolResult object with ordered content.");
  checkContent(captured.content);
  if (captured.isError !== undefined && typeof captured.isError !== "boolean")
    throw new TypeError("ToolResult isError must be a boolean.");
  // 扩展返回值只能提供公开结果字段;执行状态、耗时与历史引用归内核。
  return {
    content: captured.content,
    ...(captured.structuredContent !== undefined && {
      structuredContent: captured.structuredContent,
    }),
    ...(captured.details !== undefined && { details: captured.details }),
    ...(captured.isError !== undefined && { isError: captured.isError }),
  };
}

async function runOne(
  p: Extract<Prepared, { tool: Tool }>,
  signal: AbortSignal,
  log: EventLog,
  callEvent: number,
  model: ResolvedModel | undefined,
  invokeTool: NonNullable<import("./tools.js").ToolContext["invokeTool"]>,
  frame: ExecutionFrame,
  progress?: (content: ToolContent[]) => void,
): Promise<Executed> {
  // 审批与前一批执行都可能等待;真正调用执行器前重新检查取消。
  if (signal.aborted) return { ...textResult(interruptedNotice(signal)), isError: true };
  const startedAt = Date.now();
  const output = toolOutput(log, p.call.id, p.call.name);
  if (log.recording)
    recordEvent(log, "tool/start", {
      callId: p.call.id,
      name: p.call.name,
      argumentsEvent: p.argumentsEvent,
    });
  try {
    await log.checkpoint(signal);
  } catch (error) {
    if (!signal.aborted) throw error;
  }
  if (signal.aborted) return { ...textResult(interruptedNotice(signal)), isError: true };
  const args = structuredClone(p.args) as never;
  let result: Omit<Executed, "executionEvent"> & { durationMs: number };
  // 部分结果只在本次 execute 等待期间有效;观察者出错或内容不合形状都只丢掉这一条。
  let accepting = true;
  const onUpdate =
    progress &&
    ((partial: { content: ToolContent[] }) => {
      if (!accepting || signal.aborted) return;
      try {
        checkContent(partial?.content);
        progress(partial.content);
      } catch {
        // 临时通知不能影响工具执行。
      }
    });
  try {
    const execution = p.tool.execute(args, {
      signal,
      callId: p.call.id,
      callEvent,
      invokeTool,
      ...(model && { model }),
      ...(output && { output }),
      ...(onUpdate && { onUpdate }),
    });
    // 本地取消立即返回unknown,真实execute未结束前仍持锁,消费迟到返回且不追加第二结果。
    const settled = Promise.resolve(execution).finally(() => {
      delete frame.running;
    });
    frame.running = settled;
    const returned = frame.parent
      ? await new Promise<ToolResult>((resolve, reject) => {
          const abort = () =>
            reject(
              new ToolOutcomeUnknownError(
                "Local waiting was interrupted before the tool returned.",
              ),
            );
          if (signal.aborted) abort();
          else signal.addEventListener("abort", abort, { once: true });
          void settled.then(
            (value) => {
              signal.removeEventListener("abort", abort);
              resolve(value);
            },
            (error) => {
              signal.removeEventListener("abort", abort);
              reject(error);
            },
          );
        })
      : await settled;
    frame.active = false;
    accepting = false;
    await Promise.allSettled([...frame.pending]);
    const durationMs = Date.now() - startedAt;
    const captured = captureResult(returned);
    result = {
      ...captured,
      isError: captured.isError ?? false,
      durationMs,
    };
  } catch (err) {
    frame.active = false;
    accepting = false;
    if (!signal.aborted) await Promise.allSettled([...frame.pending]);
    const content = errorMessage(err);
    result = {
      ...textResult(content),
      isError: true,
      durationMs: Date.now() - startedAt,
      ...((err instanceof ToolOutcomeUnknownError || signal.reason === RECORDING_FULL) && {
        outcome: "unknown" as const,
      }),
    };
    if (err instanceof ToolOutcomeUnknownError && err.partial) {
      try {
        result.content = [...captureResult({ content: err.partial }).content, ...result.content];
      } catch {
        // 无效的部分输出不能抹去已知的未知终态。
      }
    }
  }
  if (frame.unknown && result.outcome !== "unknown") {
    result.outcome = "unknown";
    result.isError = true;
    result.content = [
      ...result.content,
      ...textResult(
        new ToolOutcomeUnknownError("One or more nested tool calls has no confirmed result.")
          .message,
      ).content,
    ];
  }
  // 捕获和保存失败不能改写执行器已经返回的结果。
  if (output && !output.written) {
    const onlyText = result.content.every((block) => block.type === "text");
    output.write(onlyText ? contentText(result.content) : JSON.stringify(result.content));
    recordEvent(log, "tool/output-source", {
      callId: p.call.id,
      file: output.ref.file,
      source: result.isError ? "error content" : "returned content",
      note: "No separate original output was provided by this tool",
    });
  }
  const executionEvent = log.append({
    type: "tool/executed",
    at: now(),
    callEvent,
    callId: p.call.id,
    name: p.call.name,
    content: result.content,
    isError: result.isError,
    durationMs: result.durationMs,
    ...(result.outcome && { outcome: result.outcome }),
    ...(result.details !== undefined && { details: result.details }),
    ...(output && {
      output: {
        file: output.ref.file,
        bytes: output.bytes,
        ...(output.ref.missingFrom !== undefined && { missingFrom: output.ref.missingFrom }),
      },
    }),
  });
  // 执行结果随本批结果追加后的持久点落盘(下一次发送前一定经过它);崩溃在这之前时调用按未知结果恢复。
  return { ...result, executionEvent };
}

type ExecuteContext = {
  log: EventLog;
  callEvent: number;
  tools: readonly Tool[];
  /** 本次scope已允许的完整快照;外层调用仍只从tools校验。 */
  callableTools?: readonly Tool[] | (() => readonly Tool[]);
  model?: ResolvedModel;
  beforeToolCall?: BeforeToolCall;
  afterToolCall?: AfterToolCall;
  approve: ApprovePolicy;
  execution: ExecutionPolicy;
  facts: FactsConfig;
  signal?: AbortSignal;
  origin?: ApproveOrigin;
  /** 执行中工具的部分结果;给了才向工具提供 onUpdate。间接调用沿用同一个观察者,带上父调用 id。 */
  onProgress?: (update: ToolProgressUpdate) => void;
};

type ExecutionFrame = {
  parent?: ExecutionFrame;
  active: boolean;
  unknown: boolean;
  pending: Set<Promise<ToolExecutionResult>>;
  running?: Promise<ToolResult>;
};

/** 锁只覆盖实际工具execute;等待者可越过被祖先阻塞的队首,兄弟仍按冲突等待。 */
class ToolScheduler {
  private preparation: Promise<unknown> = Promise.resolve();
  private holders = new Map<ExecutionFrame, boolean>();
  private waiting: (() => void)[] = [];

  prepare<T>(action: () => Promise<T>, signal?: AbortSignal): Promise<T | typeof WAIT_INTERRUPTED> {
    const result = this.preparation.then<T | typeof WAIT_INTERRUPTED>(() =>
      signal?.aborted ? WAIT_INTERRUPTED : action(),
    );
    this.preparation = result.catch(() => {});
    return signal ? waitForSignal(() => result, signal) : result;
  }

  async run<T>(
    frame: ExecutionFrame,
    parallel: boolean,
    signal: AbortSignal,
    action: () => Promise<T>,
  ): Promise<T> {
    const ancestors = new Set<ExecutionFrame>();
    for (let parent = frame.parent; parent; parent = parent.parent) ancestors.add(parent);
    const available = () =>
      [...this.holders].every(([holder, reader]) => ancestors.has(holder) || (parallel && reader));
    await new Promise<void>((resolve) => {
      const attempt = () => {
        if (!signal.aborted && !available()) return;
        this.waiting = this.waiting.filter((item) => item !== attempt);
        signal.removeEventListener("abort", attempt);
        if (!signal.aborted) this.holders.set(frame, parallel);
        resolve();
      };
      this.waiting.push(attempt);
      signal.addEventListener("abort", attempt, { once: true });
      attempt();
    });
    try {
      return await action();
    } finally {
      const release = () => {
        this.holders.delete(frame);
        for (const attempt of [...this.waiting]) attempt();
      };
      if (frame.running) void frame.running.then(release, release);
      else release();
    }
  }
}

const schedulers = new WeakMap<EventLog, ToolScheduler>();

export async function executeCalls(
  calls: readonly ToolCall[],
  ctx: ExecuteContext,
): Promise<ToolExecutionResult[]> {
  let scheduler = schedulers.get(ctx.log);
  if (!scheduler) {
    scheduler = new ToolScheduler();
    schedulers.set(ctx.log, scheduler);
  }
  return executeGroup(calls, ctx, scheduler);
}

async function executeGroup(
  calls: readonly ToolCall[],
  ctx: ExecuteContext,
  scheduler: ToolScheduler,
  parent?: ExecutionFrame,
): Promise<ToolExecutionResult[]> {
  const returned: ToolExecutionResult[] = [];
  const signal = ctx.signal ?? new AbortController().signal;

  // 准备阶段永远按顺序:找工具、校验、审批。审批与执行共用有效参数,不能并发弹出。
  const prepare = async (call: ToolCall): Promise<Prepared> => {
    if (signal.aborted) return { call, immediate: interruptedNotice(signal) };
    const tool = ctx.tools.find((t) => t.name === call.name);
    if (!tool || (parent && tool.exposure === "hidden")) {
      const { callableTools: reachable = [] } = ctx;
      const hint =
        !parent &&
        scriptCallHint(
          call.name,
          ctx.tools,
          typeof reachable === "function" ? reachable() : reachable,
        );
      return { call, immediate: hint || `Unknown tool "${call.name}".` };
    }
    if (parent && tool.modelOnly)
      return { call, immediate: `Tool "${call.name}" is only available for direct model calls.` };
    let checked: ReturnType<typeof prepareArgs>;
    try {
      checked = prepareArgs(tool.parameters, call.args, tool.prepareArguments);
      if (!checked.ok) return { call, immediate: checked.error };
      if (ctx.beforeToolCall) {
        const before = ctx.beforeToolCall;
        const args = checked.value;
        const observe = () =>
          before({ call, args, ...(ctx.origin && { origin: ctx.origin }) }, signal);
        // 顶层与嵌套调用都用可打断的等待:钩子不返回时,中止照样让这一轮结束。
        const replacement = await waitForSignal(observe, signal);
        if (replacement === WAIT_INTERRUPTED || signal.aborted)
          return { call, immediate: interruptedNotice(signal) };
        if (replacement !== undefined) {
          checked = prepareArgs(tool.parameters, replacement.args, tool.prepareArguments);
          if (!checked.ok) return { call, immediate: checked.error };
        }
      }
    } catch (error) {
      if (signal.aborted) return { call, immediate: interruptedNotice(signal) };
      return { call, immediate: `Tool argument preparation failed: ${errorMessage(error)}` };
    }
    if (signal.aborted) return { call, immediate: interruptedNotice(signal) };
    const argumentsEvent = ctx.log.append({
      type: "tool/arguments",
      at: now(),
      callEvent: ctx.callEvent,
      callId: call.id,
      name: call.name,
      args: checked.value,
    });
    const prepared = ctx.log.events[argumentsEvent] as Extract<
      AgentEvent,
      { type: "tool/arguments" }
    >;
    // 准备事实观察者可同步取消;审批只读该固定事实,不共享 hook 的返回对象。
    if (signal.aborted) return { call, immediate: interruptedNotice(signal) };
    const approve = () =>
      ctx.approve(Object.freeze({ ...call, args: prepared.args }), ctx.origin, signal);
    // 审批槽来自扩展:它抛错、返回不成形的值或不理会打断时,这个调用仍要有一条结果,
    // 否则下一次请求带着没有结果的调用,供应商会拒收。出错与不成形都按没有放行处理。
    // 读返回值也在 try 里:带 getter 的对象在读取时抛错,同样算检查失败。
    let allowed: boolean;
    let reason: string | undefined;
    try {
      const verdict: unknown = await waitForSignal(approve, signal);
      if (verdict === WAIT_INTERRUPTED || signal.aborted)
        return { call, immediate: interruptedNotice(signal) };
      const shaped = typeof verdict === "object" && verdict !== null;
      allowed = verdict === true || (shaped && (verdict as { allowed?: unknown }).allowed === true);
      reason = shaped && !allowed ? (verdict as { reason?: string }).reason : undefined;
    } catch (error) {
      return {
        call,
        immediate: `The approval check failed, so this call did not run: ${errorMessage(error)}`,
      };
    }
    if (!allowed)
      return {
        call,
        immediate: reason ? `The user denied this call: ${reason}` : "The user denied this call.",
      };
    return { call, tool, args: prepared.args, argumentsEvent };
  };

  // 并行批:相邻的、都声明了并行安全的调用。结果等整批完成后按顺序落盘。
  let batch: Extract<Prepared, { tool: Tool }>[] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    const items = batch;
    batch = [];
    if (items.length > 1) {
      ctx.log.append({
        type: "decision",
        at: now(),
        slot: "execution",
        parallel: items.length,
        tools: items.map((p) => p.call.name),
      });
    }
    const results = await Promise.all(
      items.map(async (p) => {
        const frame: ExecutionFrame = {
          ...(parent && { parent }),
          active: true,
          unknown: false,
          pending: new Set(),
        };
        const invokeNested = async (
          name: string,
          args: unknown,
          childSignal?: AbortSignal,
        ): Promise<ToolExecutionResult> => {
          if (!frame.active) throw new Error("The parent tool call has already finished.");
          if (originalCall(ctx.log.events, ctx.callEvent, p.call.id)?.name !== p.call.name)
            throw new Error("The parent tool call has no matching original event.");
          const available =
            typeof ctx.callableTools === "function"
              ? ctx.callableTools()
              : (ctx.callableTools ?? ctx.tools);
          const selected = available.find((tool) => tool.name === name);
          const tools = selected
            ? [{ ...selected, parameters: cloneToolValue(selected.parameters) }]
            : [];
          const call = { id: randomUUID(), name, args };
          const callEvent = ctx.log.append({
            type: "tool/call",
            at: now(),
            call,
            parent: { callEvent: ctx.callEvent, callId: p.call.id },
          });
          const recorded = ctx.log.events[callEvent] as Extract<AgentEvent, { type: "tool/call" }>;
          const child = await executeGroup(
            [recorded.call],
            {
              ...ctx,
              callEvent,
              tools,
              origin: Object.freeze({
                ...ctx.origin,
                parent: Object.freeze({
                  name: p.call.name,
                  callEvent: ctx.callEvent,
                  callId: p.call.id,
                }),
              }),
              signal: childSignal ? AbortSignal.any([signal, childSignal]) : signal,
            },
            scheduler,
            frame,
          );
          const result = child[0] as ToolExecutionResult;
          if (result.outcome === "unknown")
            for (let current: ExecutionFrame | undefined = frame; current; current = current.parent)
              current.unknown = true;
          return result;
        };
        const invokeTool: NonNullable<import("./tools.js").ToolContext["invokeTool"]> = (
          name,
          args,
          childSignal,
        ) => {
          const pending = invokeNested(name, args, childSignal);
          frame.pending.add(pending);
          void pending.then(
            () => frame.pending.delete(pending),
            () => frame.pending.delete(pending),
          );
          return pending;
        };
        const observe = ctx.onProgress;
        const parentCallId = parent && ctx.origin?.parent?.callId;
        const progress =
          observe &&
          ((content: ToolContent[]) =>
            observe({
              type: "tool/progress",
              callId: p.call.id,
              name: p.call.name,
              content,
              ...(parentCallId && { parentCallId }),
            }));
        const action = () =>
          runOne(p, signal, ctx.log, ctx.callEvent, ctx.model, invokeTool, frame, progress);
        try {
          return p.tool.coordinator
            ? await action()
            : await scheduler.run(
                frame,
                ctx.execution === "parallel" && p.tool.concurrency === "parallel",
                signal,
                action,
              );
        } finally {
          frame.active = false;
        }
      }),
    );
    for (const [i, p] of items.entries()) {
      const r = results[i] as Executed;
      let result: ToolResult = r;
      let annotate = r.durationMs !== undefined && r.outcome !== "unknown";
      if (ctx.afterToolCall && r.executionEvent !== undefined && r.outcome !== "unknown") {
        const executed = ctx.log.events[r.executionEvent] as Extract<
          AgentEvent,
          { type: "tool/executed" }
        >;
        const state = executed.isError ? "an error" : "success";
        const prefix = `Tool execution already returned (reported ${state}).`;
        try {
          const after = ctx.afterToolCall;
          const patch = await waitForSignal(
            () =>
              after(
                {
                  call: p.call,
                  args: p.args,
                  result: Object.freeze({
                    content: contentBlocks(executed.content),
                    isError: executed.isError,
                    durationMs: executed.durationMs,
                    ...(executed.details !== undefined && { details: executed.details }),
                    ...(r.structuredContent !== undefined && {
                      structuredContent: r.structuredContent,
                    }),
                    ...(executed.outcome && { outcome: executed.outcome }),
                  }),
                  ...(ctx.origin && { origin: Object.freeze({ ...ctx.origin }) }),
                },
                signal,
              ),
            signal,
          );
          if (patch !== WAIT_INTERRUPTED && patch !== undefined) {
            if (!patch || typeof patch !== "object" || Array.isArray(patch))
              throw new TypeError("afterToolCall must return a result patch or undefined.");
            const { content, isError, structuredContent } = jsonSnapshot(patch).value;
            if (content !== undefined) checkContent(content);
            if (isError !== undefined && typeof isError !== "boolean")
              throw new TypeError("afterToolCall isError must be a boolean.");
            result = patchToolResult(r, {
              ...(content !== undefined && { content }),
              ...(isError !== undefined && { isError }),
              ...(structuredContent !== undefined && { structuredContent }),
            });
          }
        } catch (error) {
          if (!signal.aborted)
            result = patchToolResult(r, {
              content: textResult(
                `${prefix} Result post-processing failed: ${errorMessage(error)}. The original execution result is recorded; no automatic tool retry was performed.`,
              ).content,
              isError: true,
            });
          annotate = false;
        }
        // 回调或 patch getter 可同步取消;取消优先于其返回值或异常。
        if (signal.aborted) {
          result = patchToolResult(r, {
            content: textResult(
              `${prefix} Result post-processing was interrupted. The original execution result is recorded; no automatic tool retry was performed.`,
            ).content,
            isError: true,
          });
          annotate = false;
        }
      }
      // 图片在结果钩子之后统一调到上限内(照 pi):工具自己产出的图(MCP、扩展)不经 read 的缩放,
      // 超限图进了历史会让供应商拒绝整段对话。没有图片或都没超限时原样返回。
      const images = await fitToolImages(result.content, signal);
      if (images !== result.content) result = { ...result, content: images };
      // 事实附注贴在这条结果上:此前同样的失败有几次、这次比中位耗时慢多少。附注进日志,模型看到的就是它。
      const content = annotate
        ? annotateResult(
            ctx.log.events,
            { ...p.call, args: p.args },
            {
              content: result.content,
              isError: result.isError ?? false,
              ...(r.durationMs !== undefined && { durationMs: r.durationMs }),
            },
            ctx.facts,
          )
        : result.content;
      returned.push({
        ...result,
        content,
        isError: result.isError ?? false,
        durationMs: r.durationMs ?? 0,
        ...(r.outcome && { outcome: r.outcome }),
      });
      appendResult(ctx.log, ctx.callEvent, p.call, {
        content,
        isError: result.isError ?? false,
        ...(r.durationMs !== undefined && { durationMs: r.durationMs }),
        ...(r.outcome && { outcome: r.outcome }),
        ...(r.executionEvent !== undefined && { executionEvent: r.executionEvent }),
      });
      if (ctx.log.recording)
        recordEvent(ctx.log, "tool/end", {
          callId: p.call.id,
          isError: result.isError,
          ...(r.outcome && { outcome: r.outcome }),
        });
    }
    // 结果不在这里单独同步:下一次请求发送前、下一个工具开始前与回合收尾的同步都先覆盖它。
  };

  for (const call of calls) {
    // 打断后剩余调用不再执行,但必须逐个补应答。
    if (signal.aborted) {
      await flush();
      const result = { ...textResult(interruptedNotice(signal)), isError: true };
      appendResult(ctx.log, ctx.callEvent, call, result);
      returned.push({ ...result, durationMs: 0 });
      continue;
    }
    const preparation = await scheduler.prepare(() => prepare(call), parent ? signal : undefined);
    const p: Prepared =
      preparation === WAIT_INTERRUPTED
        ? { call, immediate: interruptedNotice(signal) }
        : preparation;
    if ("immediate" in p) {
      await flush();
      const result = { ...textResult(p.immediate), isError: true };
      appendResult(ctx.log, ctx.callEvent, call, result);
      returned.push({ ...result, durationMs: 0 });
      continue;
    }
    const parallelSafe = ctx.execution === "parallel" && p.tool.concurrency === "parallel";
    if (!parallelSafe) await flush();
    batch.push(p);
    if (!parallelSafe) await flush();
  }
  await flush();
  return returned;
}
