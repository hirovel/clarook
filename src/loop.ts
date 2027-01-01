import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HOOK_CANCELLED, waitForHook } from "./cancellable.js";
import {
  type CompactionInput,
  type CompactionPayload,
  type CompactionStrategy,
  contextPosition,
  estimateAfter,
  logPointerLine,
  nothingBeforeKept,
  type PreservationPolicy,
  stripLogPointer,
  validateCompactionPayload,
} from "./compaction.js";
import { type CompactionAcceptance, DEFAULT_COMPACTION_SETTINGS } from "./compaction-presets.js";
import { contextTokens, estimateInput, rewritesPrefix } from "./context.js";
import type { Price } from "./cost.js";
import {
  type AgentEvent,
  isConversationRequest,
  now,
  type ToolCall,
  type Usage,
} from "./events.js";
import { compactRecorded, completeRecorded, type RecordedFailure } from "./exchange.js";
import { DEFAULT_FACTS, dateNote, type FactsConfig } from "./facts.js";
import { history, walkBack } from "./history.js";
import { fitImages, omittedBefore } from "./image-limit.js";
import { jsonSnapshot } from "./json-snapshot.js";
import type { EventLog } from "./log.js";
import {
  type Composition,
  composeContext,
  deriveMessages,
  type Message,
  prepareToolReplay,
  toolReplayEvidence,
} from "./messages.js";
import {
  assertNativeSource,
  type ModelResolveRequest,
  type ModelResolver,
  modelRequestFacts,
  type ResolvedModel,
} from "./model.js";
import { DEFAULT_PLAN_REMINDER, planOpen, planState, planText, stepsSincePlan } from "./plan.js";
import type {
  AssistantTurn,
  CompleteOptions,
  EffortLevel,
  GenerationUpdate,
  PreparedInput,
  Provider,
  ProviderRequestRewrite,
  ProviderResponseInfo,
  ToolDef,
} from "./provider.js";
import { errorMessage, isContextOverflow, isRetryable, ProviderError } from "./providers/errors.js";
import { captureToolDefinitions } from "./tool-definitions.js";
import { declaredTools, reconcileToolSelection, selection } from "./tool-discovery.js";
import {
  type AfterToolCall,
  appendResult,
  type BeforeToolCall,
  executeCalls,
} from "./tool-execution.js";
import { type JsonValue, textResult } from "./tool-result.js";
import { cloneToolValue } from "./tool-values.js";
import type { Tool } from "./tools.js";
import { VERSION } from "./version.js";

// ---------- 策略槽(全部是开放接口,内置实现无特权,自定义实现从外部注入) ----------

/** 终止策略:每个 step 结束后询问。返回 null 继续,返回字符串 = 停下的理由。 */
export type TerminationPolicy = ((state: { steps: number }) => string | null) & {
  /** 内置步数限制的实际数值,供子任务持久记录;自定义策略不序列化函数。 */
  readonly maxSteps?: number;
  /** 宿主给的花费上限(美元),只供展示;估算由宿主闭包提供,内核不懂价格。 */
  readonly maxCost?: number;
  /** 同一个策略换一个步数上限(null 为不限),其余检查原样保留。子 agent 的步数上限与父不同时用它,花费检查才不丢。 */
  readonly withSteps?: (limit: number | null) => TerminationPolicy | undefined;
};

/** 缺省不设步数上限,循环到模型不再调工具为止。 */
const untilIdle: TerminationPolicy = () => null;

/** 步数上限停下时的理由;判断“是不是被步数上限停下”只拿它逐字比较,不在别处匹配前缀。 */
export const stepLimitReason = (limit: number) => `step limit ${limit} reached`;

/** 显式步数上限。 */
export function maxSteps(limit: number): TerminationPolicy {
  return Object.assign(
    ({ steps }: { steps: number }) => (steps >= limit ? stepLimitReason(limit) : null),
    { maxSteps: limit },
  );
}

/** 插话策略:在给定边界要不要排空留言队列。 */
export type SteeringPolicy = (boundary: "step" | "turn") => boolean;

/** 缺省在步边界注入。 */
export const steer: SteeringPolicy = () => true;

/** 只在 turn 结束时投递。 */
export const queueToTurnEnd: SteeringPolicy = (boundary) => boundary === "turn";

/** 谁在问:子 agent 的调用带上自己的名字,审批提示据此标明来源。主会话不带。 */
export type ApproveOrigin = Readonly<{
  agent?: string;
  parent?: Readonly<{ name: string; callEvent: number; callId: string }>;
}>;

/** 审批槽的返回:true / false,或带理由的对象;理由原样进工具结果。 */
export type ApproveDecision = boolean | { allowed: boolean; reason?: string };

/**
 * 审批槽:内核不自带审批,缺省全部放行;扩展或 SDK 宿主给了这个槽才逐个调用裁决。
 * 拿到的是校验后的实际执行参数;拒绝以错误结果回喂。异步交互使用当前轮信号取消等待。
 */
export type ApprovePolicy = (
  call: ToolCall,
  origin?: ApproveOrigin,
  signal?: AbortSignal,
) => ApproveDecision | Promise<ApproveDecision>;

/** 缺省不弹确认;隔离由运行环境负责。 */
const allowAll: ApprovePolicy = () => true;

/**
 * 执行策略:sequential = 一批调用逐个跑(默认,行为最可预测);
 * parallel = 声明了并行安全的相邻调用同时跑(只读工具批量读取时省时间),其余仍逐个。
 * 结果按调用顺序落盘,两种策略下模型看到的序列一致。
 */
export type ExecutionPolicy = "sequential" | "parallel";

// ---------- runTurn(会话编排;换循环形态 = 用同一批原语另写一个函数) ----------

export type TurnOutcome = "idle" | "aborted" | { stopped: string };
export type TerminalTurnFailure = Readonly<{ source: "provider"; error: unknown }>;
/** 用户与扩展共用原投递队列，正文身份在真正接纳时写入各自事实。 */
export type QueuedMessage =
  | string
  | {
      text: string;
      inputId: string;
      images?: import("./images.js").ImageInput[];
      custom?: { source: string; customType: string; display: boolean; details?: JsonValue };
      triggerTurn?: boolean;
      run?: string;
      canDeliver?: () => boolean;
    };

export type CompactionReason = "manual" | "threshold" | "overflow";
export type CompactionBoundary = "manual" | "before-request" | "after-turn" | "overflow";
export type BeforeCompactionResult =
  | undefined
  | { action: "continue" }
  | { action: "veto" }
  | { action: "replace"; compaction: CompactionPayload; source: string };
export type BeforeCompaction = (
  input: Readonly<Omit<CompactionInput, "provider">> &
    Readonly<{
      reason: CompactionReason;
      boundary: CompactionBoundary;
      willRetry: boolean;
    }>,
) => BeforeCompactionResult | Promise<BeforeCompactionResult>;
/** 手动前置仍归宿主单预约，携带检查前依据，避免再次触发或接受过期候选。 */
export type ManualCompactionAdmission = Readonly<{
  events: readonly AgentEvent[];
  result: BeforeCompactionResult;
}>;
type CompactionNoticeBase = Readonly<{
  reason: CompactionReason;
  boundary: CompactionBoundary;
  willRetry: boolean;
}>;
export type CompactionNotice = CompactionNoticeBase &
  (
    | Readonly<{ phase: "start" }>
    | Readonly<{
        phase: "end";
        status:
          | "applied"
          | "vetoed"
          | "no-result"
          | "no-gain"
          | "input-changed"
          | "aborted"
          | "failed";
        fromExtension: boolean;
        extensionSource?: string;
        event?: number;
        error?: string;
      }>
  );

/** 一次成功返回的普通请求:适配器、已准备的输入与工具定义就是当时发出的那一份。 */
export type CompletedRequest = {
  provider: Provider;
  input: PreparedInput;
  tools: ToolDef[];
  /** request 事件的下标。 */
  request: number;
  routed: boolean;
  /** 这次请求发给了哪家供应商;宿主没有给出模型定位符时没有。 */
  providerName?: string;
  /** 这次请求实际所用模型的价格,路由结果带来时才有。 */
  price?: Price;
  effort?: EffortLevel;
  usage?: Usage;
  hooks: Pick<CompleteOptions, "rewrite" | "onResponse">;
};

export type TurnDeps = {
  log: EventLog;
  provider: Provider;
  /** 用户换掉当前模型时触发;换过之后读到的是给新模型的那一个。 */
  readonly superseded?: AbortSignal;
  resolveModel?: ModelResolver;
  /** 复用宿主原有request适配器证据表;不形成会话状态。 */
  onRequestModel?: (model: ResolvedModel, request: number) => void;
  /** 缓存保活的两个时点:普通请求即将发出;普通请求成功返回,附带按原样重发所需的一切。 */
  cacheWarmth?: {
    dispatched(): void;
    completed(request: CompletedRequest): void;
  };
  tools: Tool[] | (() => readonly Tool[]);
  slots?: {
    termination?: TerminationPolicy;
    steering?: SteeringPolicy;
    approve?: ApprovePolicy;
    execution?: ExecutionPolicy;
    /** 显式返回替换参数,最终校验和审批仍由同一执行准备流程负责。 */
    beforeToolCall?: BeforeToolCall;
    /** 原执行已留证后,显式替换给模型的正文和错误标记。 */
    afterToolCall?: AfterToolCall;
    /**
     * 组装槽:事件数组 → 发给模型的消息。缺省就是 deriveMessages;给了就用它的结果发请求,
     * 差异部分记进 request.body(前缀投影 + 尾部),检视器仍能逐字节重建。扩展可在末尾追加一条提醒之类。
     */
    assemble?: (events: readonly AgentEvent[]) => Message[];
    /** 每次供应商请求发出前的改写与收到响应头后的观察;主请求与摘要请求都经过。 */
    providerRequest?: ProviderRequestRewrite;
    providerResponse?: (response: ProviderResponseInfo) => void;
    /** 与宿主相同的生成增量与执行中工具的部分结果;只观察。 */
    stream?: NonNullable<CompleteOptions["onStream"]>;
  };
  /** 后台报告只在完整工具批之外进入原历史;返回是否需要沿当前预算继续。 */
  drainTasks?: () => number;
  /** 排空留言队列,返回待注入的用户消息。注入时点由 steering 决定;边界告诉队列该放哪些。 */
  drainQueue?: (boundary: "step" | "turn") => QueuedMessage[];
  /**
   * 自然结束前问一次(每个 turn 至多一次):返回文字就按 turn 边界留言注入并继续,空就结束。
   * start 是本 turn 开始时的事件数;等待随本轮信号取消。stopping() 问终止策略此刻会不会停,
   * 宿主真要花钱时才调用;给出理由时这一轮不会再有一步,返回的文字也不注入。
   */
  beforeIdle?: (
    start: number,
    signal?: AbortSignal,
    stopping?: () => string | undefined,
  ) => Promise<string | undefined>;
  signal?: AbortSignal;
  onStream?: CompleteOptions["onStream"];
  /** 非空 SSE 行的实时观察回调;完整响应独立保存到会话附件。 */
  onRaw?: (line: string) => void;
  onRequest?: (body: string) => void;
  /** 强度级别。给函数则每次请求前取值,会话中切换下一请求即生效。缺省不传。 */
  effort?: EffortLevel | (() => EffortLevel | undefined);
  /** 压缩配置:给了就启用自动触发与溢出恢复。 */
  compaction?: CompactionConfig;
  /** 只执行一次手动压缩;若期间有新输入排队,压缩后沿同一 turn 继续处理。 */
  manualCompaction?: string;
  manualCompactionAdmission?: ManualCompactionAdmission;
  beforeCompaction?: BeforeCompaction;
  /** 已提交结果的通知不能回滚事实；宿主将扩展错误交诊断渠道。 */
  onCompaction?: (notice: CompactionNotice) => void | Promise<void>;
  /** 运行这个 turn 的 agent 名(子 agent 用);审批提示据此标明是谁在问。主会话不填。 */
  agent?: string;
  /** 事实附注的开关(重复失败、慢调用、日期变化);缺省全开。 */
  facts?: FactsConfig;
  /** 计划复述:连续这么多步没碰计划且还有未完成项就复述一次;0 = 关闭超时复述(缺省)。 */
  planReminder?: number;
  /** 主请求遇到瞬时错误是否自动重试;缺省开。关闭后首个错误直接结束本轮。 */
  autoRetry?: boolean;
  /** 仅主请求不再恢复、即将原错退出时报告来源;整理和宿主错误不授接续资格。 */
  onTerminalFailure?: (failure: TerminalTurnFailure) => void;
};

export type CompactionTrigger = "threshold" | "manual" | "remind";
export const COMPACTION_TRIGGERS: CompactionTrigger[] = ["threshold", "manual", "remind"];
export type CompactionTiming = "before-request" | "before-and-after-turn";

export type CompactionConfig = {
  strategy: CompactionStrategy;
  window: number;
  /**
   * 阈值 = window − reserveTokens(绝对余量制)。
   * 余量的用途:装下一次模型输出 + 摘要调用的开销,不随窗口变大而变大。
   */
  reserveTokens?: number;
  /** 额外的窗口比例触发线;0 或未设置表示关闭,与余量线取较早者。 */
  ratio?: number;
  preservation?: PreservationPolicy;
  /** complete 接受完整摘要;其它模式还要求组合后的上下文变小。 */
  acceptance?: CompactionAcceptance;
  /** 文字摘要末尾追加一行原日志路径与覆盖行号;缺省开,仅内存会话没有路径时不加。 */
  logPointer?: boolean;
  /**
   * 什么时候压:threshold(缺省)= 每次请求前占用超阈值就压;manual = 只在 /compact 时压;
   * remind = 不自动压,界面到阈值提示一行。三档下溢出恢复都会强制压缩一次。
   */
  trigger?: CompactionTrigger;
  /** 自动检查的边界;手动/提醒模式不因该设置增加自动请求。 */
  timing?: CompactionTiming;
  /** 识别 provider 的上下文溢出错误。默认按常见错误文案匹配。 */
  isOverflow?: (err: Error) => boolean;
};

const DEFAULT_RESERVE = DEFAULT_COMPACTION_SETTINGS.compactionReserve;

/**
 * 自动压缩阈值 = window − reserve,但余量不许吃掉超过一半窗口:小窗口(或演示用的假窗口)下
 * 阈值否则会变成负数,每一步都触发压缩。显式比例线可更早触发,两者取较早者。
 */
export function compactionThreshold(
  window: number,
  reserveTokens = DEFAULT_RESERVE,
  ratio = 0,
): number {
  const reserveThreshold = Math.max(Math.floor(window / 2), window - reserveTokens);
  return ratio > 0 ? Math.min(reserveThreshold, Math.floor(window * ratio)) : reserveThreshold;
}

const defaultIsOverflow = (err: Error): boolean => isContextOverflow(err);

/** 槽里的供应商钩子转成一次调用的选项。 */
export function providerHooks(
  slots: TurnDeps["slots"],
): Pick<CompleteOptions, "rewrite" | "onResponse"> {
  return {
    ...(slots?.providerRequest && { rewrite: slots.providerRequest }),
    ...(slots?.providerResponse && { onResponse: slots.providerResponse }),
  };
}

/**
 * 给策略用的 provider 包装:策略每发一次模型请求,日志里就多一条 reason 为 compaction 的 request
 * (以及其间的 retry / request/error)。摘要请求把整段上下文发给了模型,和正常步一样必须可见。
 * 响应不是 assistant/message —— 它不进投影;随后的 compaction 事件就是它的结果。
 */
export function recordingProvider(
  log: EventLog,
  source: Provider | (() => Provider),
  opts: {
    threshold?: number;
    effort?: EffortLevel;
    onRaw?: (line: string) => void;
    onRequest?: (body: string) => void;
    model?: ResolvedModel;
    onRequestModel?: TurnDeps["onRequestModel"];
    hooks?: Pick<CompleteOptions, "rewrite" | "onResponse">;
  } = {},
): Provider {
  const current = () => (typeof source === "function" ? source() : source);
  // 登记可能在准备或重试期间改变，含原生窗口的输入只交给本次实际取得的适配器。
  const providerFor = (input: PreparedInput) => {
    const provider = current();
    assertNativeSource(provider, input);
    return provider;
  };
  /** 发送前的请求事实;facts 是文字与原生两种调用各自多记的几项。 */
  const recordRequest = (
    provider: Provider,
    messages: Message[],
    estimatedTokens: number | null,
    facts: Pick<
      Extract<AgentEvent, { type: "request" }>,
      "operation" | "effort" | "maxTokens" | "images"
    >,
  ): number => {
    if (opts.model) opts.onRequestModel?.(opts.model, log.events.length);
    return log.append({
      type: "request",
      at: now(),
      version: VERSION,
      model: provider.model,
      ...(opts.model && modelRequestFacts(opts.model)),
      messages: messages.length,
      tools: [],
      estimatedTokens,
      ...(opts.threshold !== undefined && { threshold: opts.threshold }),
      reason: "compaction",
      ...facts,
      body: describeRequestBody(log.events, messages),
    });
  };
  const compact: NonNullable<Provider["compact"]> = async (input, callOpts = {}) => {
    const provider = providerFor(input);
    const estimated = input.native ? null : estimateInput(input.messages);
    const fitted = fitImages(log.events, provider, input, opts.model);
    const request = recordRequest(provider, input.messages, estimated, {
      operation: "compact",
      ...(fitted.images && { images: fitted.images }),
    });
    return compactRecorded(log, request, provider, fitted.input, {
      ...callOpts,
      ...(opts.onRequest && { onRequest: opts.onRequest }),
      ...opts.hooks,
    });
  };
  const wire: NonNullable<Provider["wire"]> = (input, _tools, options = {}) => {
    const { effort: requestedEffort, ...rest } = options;
    const effort = opts.model ? opts.model.effort : (requestedEffort ?? opts.effort);
    return providerFor(input).wire?.(input, [], {
      ...rest,
      ...(effort !== undefined && { effort }),
      purpose: "summary",
    });
  };
  const compactWire: NonNullable<Provider["compactWire"]> = (input) =>
    providerFor(input).compactWire?.(input);
  return Object.defineProperties(
    {
      get model() {
        return current().model;
      },
      async complete(input, _tools, callOpts = {}) {
        const provider = providerFor(input);
        const { messages } = input;
        const { effort: requestedEffort, ...rest } = callOpts;
        const effort = opts.model ? opts.model.effort : (requestedEffort ?? opts.effort);
        const fitted = fitImages(log.events, provider, input, opts.model);
        const request = recordRequest(provider, messages, estimateInput(messages), {
          ...(fitted.images && { images: fitted.images }),
          ...(effort !== undefined && { effort }),
          ...(callOpts.maxTokens !== undefined && { maxTokens: callOpts.maxTokens }),
        });
        return completeRecorded(log, request, provider, fitted.input, [], {
          ...rest,
          ...(effort !== undefined && { effort }),
          purpose: "summary",
          ...(opts.onRaw && { onRaw: opts.onRaw }),
          ...(opts.onRequest && { onRequest: opts.onRequest }),
          ...opts.hooks,
        });
      },
    } satisfies Provider,
    {
      // 能力检查读取当前登记,实际调用再捕获一次;不让旧登记决定下一请求是否支持原生压缩。
      compact: { get: () => (current().compact ? compact : undefined) },
      compactWire: { get: () => (current().compactWire ? compactWire : undefined) },
      wire: { get: () => (current().wire ? wire : undefined) },
    },
  );
}

type CompactionOutcome = { applied: boolean; retryable: boolean };

/** 新尾部不改变摘要依据;晚到的未知结果仍归属于原调用,必须一起核对。 */
function compactionInputUnchanged(
  original: Composition,
  current: Composition,
  events: readonly AgentEvent[],
  boundary: number,
): boolean {
  if (!isDeepStrictEqual(original.native, current.native)) return false;
  let originalIndex = 0;
  for (const [index, message] of current.messages.entries()) {
    const source = current.provenance[index]?.event;
    if (source === undefined) return false;
    if (contextPosition(events, source) >= boundary) continue;
    if (
      original.provenance[originalIndex]?.event !== source ||
      !isDeepStrictEqual(original.messages[originalIndex], message)
    )
      return false;
    originalIndex++;
  }
  return originalIndex === original.messages.length;
}

/** 原生接受完整替换,文字仍需已知收益;两者都只授予现有一次溢出重发资格。 */
async function compactContext(
  deps: TurnDeps,
  cfg: CompactionConfig,
  boundary: CompactionBoundary,
  instructions?: string,
  executed?: ResolvedModel,
): Promise<CompactionOutcome> {
  const admission = boundary === "manual" ? deps.manualCompactionAdmission : undefined;
  const events = admission?.events ?? deps.log.events;
  const original = composeContext(events);
  const reason: CompactionReason =
    boundary === "manual" ? "manual" : boundary === "overflow" ? "overflow" : "threshold";
  const base = { reason, boundary, willRetry: boundary === "overflow" };
  let fromExtension = false;
  let extensionSource: string | undefined;
  const notify = async (notice: CompactionNotice) => {
    try {
      await waitForHook(() => deps.onCompaction?.(Object.freeze(notice)), deps.signal);
    } catch (error) {
      // 通知失败只能留下诊断，不能改写已提交的压缩或授予第二次执行。
      if (!deps.signal?.aborted)
        deps.log.append({
          type: "ext/event",
          at: now(),
          source: "extension",
          kind: "lifecycle-error",
          payload: { operation: "compaction", phase: notice.phase, error: errorMessage(error) },
        });
    }
  };
  const finish = async (
    status: Extract<CompactionNotice, { phase: "end" }>["status"],
    outcome: CompactionOutcome,
    extra: { event?: number; error?: string } = {},
  ) => {
    await notify({
      ...base,
      phase: "end",
      status,
      willRetry: outcome.retryable && base.willRetry,
      fromExtension,
      ...(extensionSource && { extensionSource }),
      ...extra,
    });
    return outcome;
  };
  const unchanged = { applied: false, retryable: false };
  if (deps.signal?.aborted) return unchanged;
  await notify({ ...base, phase: "start" });
  let threshold = compactionThreshold(cfg.window, cfg.reserveTokens, cfg.ratio);
  let effort = typeof deps.effort === "function" ? deps.effort() : deps.effort;
  try {
    if (deps.signal?.aborted) return finish("aborted", unchanged);
    const input = {
      events,
      window: cfg.window,
      targetTokens: threshold,
      ...(cfg.preservation && { preservation: cfg.preservation }),
      ...(instructions && { instructions }),
      ...(deps.signal && { signal: deps.signal }),
    };
    const result = admission
      ? admission.result
      : await waitForHook(
          () => deps.beforeCompaction?.(Object.freeze({ ...input, ...base })),
          deps.signal,
        );
    if (result === HOOK_CANCELLED || deps.signal?.aborted) return finish("aborted", unchanged);
    if (result?.action === "veto") return finish("vetoed", unchanged);
    fromExtension = result?.action === "replace";
    if (result?.action === "replace") extensionSource = result.source;
    const model =
      result?.action === "replace" || cfg.strategy.usesModel === false
        ? undefined
        : cfg.strategy.native && executed
          ? executed
          : await resolveFor(deps, original, "direct");
    if (deps.signal?.aborted) return finish("aborted", unchanged);
    // 原生压缩沿本次普通目标;文字摘要拥有独立窗口和保留预算。
    const summaryCfg = !cfg.strategy.native && model ? (model.compaction ?? cfg) : cfg;
    const window = model?.contextWindow ?? cfg.window;
    if (model) {
      assertNativeSource(model.provider, original);
      effort = model.effort;
    }
    threshold = compactionThreshold(window, summaryCfg.reserveTokens, summaryCfg.ratio);
    const payload =
      result?.action === "replace"
        ? jsonSnapshot(result.compaction).value
        : await cfg.strategy({
            ...input,
            window,
            targetTokens: threshold,
            ...(summaryCfg.preservation && { preservation: summaryCfg.preservation }),
            provider: recordingProvider(deps.log, model?.provider ?? (() => deps.provider), {
              threshold,
              ...(model && { model }),
              ...(deps.onRequestModel && { onRequestModel: deps.onRequestModel }),
              ...(effort !== undefined && { effort }),
              ...(deps.onRaw && { onRaw: deps.onRaw }),
              ...(deps.onRequest && { onRequest: deps.onRequest }),
              hooks: providerHooks(deps.slots),
            }),
          });
    if (result?.action === "replace" && payload) validateCompactionPayload(events, payload);
    if (deps.signal?.aborted) return finish("aborted", unchanged);
    const currentEvents = deps.log.events;
    const current = currentEvents === events ? original : composeContext(currentEvents);
    const noProgress = async (reason: "no-result" | "no-gain" | "input-changed") => {
      deps.log.append({
        type: "decision",
        at: now(),
        slot: "compaction",
        reason,
        ...(boundary === "manual" && { manual: true as const }),
        ...(reason === "no-result" &&
          nothingBeforeKept(events, window, summaryCfg.preservation) && {
            nothingOlder: true as const,
          }),
        images: current.messages.some((m) => m.role === "user" && !!m.images?.length),
      });
      return finish(reason, unchanged);
    };
    if (!payload) return noProgress("no-result");
    const originalHead = history(events).head;
    if (
      (originalHead >= 0 && !history(currentEvents).has(originalHead)) ||
      !compactionInputUnchanged(original, current, currentEvents, events.length)
    )
      return noProgress("input-changed");
    // 摘要模型可能照抄上一份摘要里的指针;先去掉,只剩指针等于空摘要。
    const bare =
      payload.summary && !payload.native
        ? { ...payload, summary: stripLogPointer(payload.summary) }
        : payload;
    if (bare.summary === "") return noProgress("no-result");
    // 收益按不含指针的摘要判断:策略自己的收益门也只量摘要正文,两处口径一致;
    // 指针是固定的一行开销,不随历史增长,不应让刚好有收益的压缩变成 no-gain。
    // 收益小于这一行的压缩不会反复触发:下一次切点不前进时策略返回空。
    const reduced = estimateAfter(currentEvents, bare) < estimateInput(current.messages);
    if (
      !bare.native &&
      !reduced &&
      (!bare.summary?.trim() || (cfg.acceptance ?? "complete") !== "complete")
    )
      return noProgress("no-gain");
    const journal = deps.log.path;
    const stored =
      bare.summary &&
      journal &&
      bare.coversUpTo !== undefined &&
      (cfg.logPointer ?? DEFAULT_COMPACTION_SETTINGS.compactionLogPointer)
        ? {
            ...bare,
            summary: `${bare.summary}\n\n${logPointerLine(resolve(journal), bare.coversUpTo)}`,
          }
        : bare;
    // 扩展报告的外部用量没有本地request身份，不能按当前provider猜测费用。
    const { usage, ...suppliedPayload } = stored;
    const event = deps.log.append({
      type: "compaction",
      at: now(),
      ...(fromExtension ? { ...suppliedPayload, ...(usage && { reportedUsage: usage }) } : stored),
      ...(extensionSource && { extensionSource }),
    });
    await deps.log.checkpoint(deps.signal);
    return finish(
      "applied",
      { applied: true, retryable: Boolean(payload.native) || reduced },
      { event },
    );
  } catch (err) {
    if (deps.signal?.aborted) return finish("aborted", unchanged);
    await finish("failed", unchanged, { error: errorMessage(err) });
    throw err;
  }
}

/** 日期附注属于本次输入，必须在准备和阈值判断之前接纳。 */
function injectDate(deps: TurnDeps): void {
  if (!(deps.facts?.date ?? DEFAULT_FACTS.date)) return;
  const note = dateNote(deps.log.events);
  if (!note) return;
  deps.log.append({ type: "decision", at: now(), slot: "facts", note: "date" });
  deps.log.append({ type: "user/message", at: now(), text: note });
}

/** 一次请求边界的临时快照；只在实际发送后提交回传限制。 */
export function buildRequestContext(deps: TurnDeps, model?: ResolvedModel) {
  const { log } = deps;
  const allowed = typeof deps.tools === "function" ? deps.tools() : deps.tools;
  const selected = selection(log.events);
  const tools = declaredTools(allowed, log.events, selected).map((tool) => ({
    ...tool,
    parameters: cloneToolValue(tool.parameters),
  }));
  // 选择事实的同步观察者也能改目录,先固定本请求版本再广播事实。
  reconcileToolSelection(log, allowed, selected);
  // 新目录先成为已观察事实，回传资格与实际发送采用相同版本。
  const defs = captureToolDefinitions(log, tools);
  const events = log.events;
  const assemble = deps.slots?.assemble;
  const prepared = prepareToolReplay(events, assemble);
  const input = {
    messages: prepared.messages,
    ...(prepared.native && { native: prepared.native }),
  };
  const description =
    assemble || prepared.changed ? describeRequestBody(events, input.messages) : undefined;
  // 同步回调追加正文也不能倒灌已准备输入，空tail仍可固定原前缀边界。
  const body =
    description &&
    (description.tail.length > 0 ||
      description.prefixEvents !== events.length ||
      log.events !== events)
      ? description
      : undefined;
  const { threshold } = requestCompaction(deps, model);
  return {
    tools,
    defs,
    input,
    body,
    replay: prepared.replay,
    estimatedTokens: body
      ? input.native
        ? null
        : estimateInput(input.messages, defs)
      : contextTokens(events, defs, prepared.standard),
    threshold,
    effort: model ? model.effort : typeof deps.effort === "function" ? deps.effort() : deps.effort,
  };
}

/** 本次请求用哪份压缩配置:解析出的模型自带的优先,窗口取该模型的。 */
function requestCompaction(
  deps: TurnDeps,
  model?: ResolvedModel,
): { cfg: CompactionConfig | undefined; threshold: number | undefined } {
  const base = model?.compaction ?? deps.compaction;
  const cfg = base && model ? { ...base, window: model.contextWindow } : base;
  return {
    cfg,
    threshold: cfg ? compactionThreshold(cfg.window, cfg.reserveTokens, cfg.ratio) : undefined,
  };
}

/** 活动取消只结束本地等待;路由器负责接纳前核对登记和输入仍有效。 */
export async function resolveFor(
  deps: TurnDeps,
  input: import("./provider.js").PreparedInput,
  reason: ModelResolveRequest["reason"],
  failed?: ModelResolveRequest["failed"],
): Promise<ResolvedModel | undefined> {
  if (!deps.resolveModel) return undefined;
  const effort = typeof deps.effort === "function" ? deps.effort() : deps.effort;
  const resolved = await waitForHook(
    () =>
      deps.resolveModel?.({
        events: deps.log.events,
        input,
        reason,
        ...(effort !== undefined && { effort }),
        ...(deps.signal && { signal: deps.signal }),
        ...(deps.compaction && { compaction: deps.compaction }),
        ...(failed && { failed }),
      }),
    deps.signal,
  );
  if (resolved === HOOK_CANCELLED || deps.signal?.aborted) return undefined;
  if (!resolved) throw new Error("Model resolver returned no physical model.");
  if (resolved.virtual) throw new Error("Model resolver returned a virtual model.");
  assertNativeSource(resolved.provider, input);
  return resolved;
}

function exceedsThreshold(prepared: ReturnType<typeof buildRequestContext>): boolean {
  return (
    prepared.estimatedTokens !== null &&
    prepared.threshold !== undefined &&
    prepared.estimatedTokens > prepared.threshold
  );
}

/**
 * 上次压缩之后占用最低的那次请求起,还没长出阈值的 10%,却又超了阈值:系统提示词、工具与保留的近期历史
 * 本身就快占满它,再压一次只多付一次摘要。占用取回复里的实测,没有实测才用发送前的估算:估算按字符数算,
 * 中文会少算一半以上。阈值、压缩策略或保留量在这之后变过不算。说明每次压缩后只记一次。
 */
function compactionStuck(log: EventLog, prepared: ReturnType<typeof buildRequestContext>): boolean {
  const { threshold, estimatedTokens } = prepared;
  if (threshold === undefined || estimatedTokens === null) return false;
  let firstThreshold: number | undefined;
  let lowest = Number.POSITIVE_INFINITY;
  let measured: number | undefined;
  let explained = false;
  for (const [, event] of history(log.events).entries(true)) {
    if (event.type === "compaction") {
      if (firstThreshold !== threshold || estimatedTokens - lowest >= threshold * 0.1) return false;
      if (!explained)
        log.append({
          type: "decision",
          at: now(),
          slot: "compaction",
          reason: "still-over",
          images: prepared.input.messages.some((m) => m.role === "user" && !!m.images?.length),
        });
      return true;
    }
    if (event.type === "session/slot" && ["compaction", "preservation"].includes(event.slot))
      return false;
    // 倒着走,回复先于它的请求出现。
    if (event.type === "assistant/message") measured = event.usage?.inputTokens || undefined;
    if (event.type === "request" && isConversationRequest(event)) {
      firstThreshold = event.threshold;
      lowest = Math.min(lowest, measured ?? event.estimatedTokens ?? lowest);
      measured = undefined;
    }
    if (event.type === "decision" && event.slot === "compaction" && event.reason === "still-over")
      explained = true;
  }
  return false;
}

function routeReason(events: readonly AgentEvent[]): "user" | "continuation" {
  let reason: "user" | "continuation" = "continuation";
  walkBack(events, (event, index) => {
    if (event.type === "user/message") {
      const before = events[index - 1];
      if (before?.type === "decision" && (before.slot === "facts" || before.slot === "plan"))
        return false;
      reason = "user";
      return true;
    }
    return (
      event.type === "assistant/message" ||
      event.type === "custom/message" ||
      event.type === "tool/result" ||
      event.type === "task/report" ||
      (event.type === "request" && isConversationRequest(event))
    );
  });
  return reason;
}

/** 算作首段输出的流更新;尝试的开始与结束不算。 */
const FIRST_OUTPUT: ReadonlySet<GenerationUpdate["type"]> = new Set([
  "text/delta",
  "reasoning/delta",
  "tool/start",
]);

const LENGTH_NOTICE =
  "Not executed: the response reached the token or context limit, so the arguments may be incomplete. Issue this tool call again.";

const FILLED_WINDOW =
  "Response incomplete: the input filled the context window and no output was generated.";

/**
 * 截断且零输出、输入(含缓存读)占满 99% 窗口:服务端先把输入截到窗口再停,按溢出处理(照 pi 的 MiMo 判据)。
 * 其他截断不算;pi 的"低于期望输出上限就重试"不采用,那会给正常截断多付一次。
 */
function filledWindow(turn: AssistantTurn, window: number): boolean {
  return (
    turn.stopReason === "length" &&
    window > 0 &&
    turn.usage?.outputTokens === 0 &&
    turn.usage.inputTokens >= window * 0.99
  );
}

/**
 * 跑一个 turn:从当前日志出发,循环 step 直到无事可欠(模型不调工具且队列为空)、
 * 被打断、或终止策略叫停。所有状态变化都以事件落盘,函数本身不持有状态。
 */
export async function runTurn(deps: TurnDeps): Promise<TurnOutcome> {
  const { log, signal } = deps;
  const observe = deps.slots?.stream;
  const onStream: CompleteOptions["onStream"] =
    deps.onStream && observe
      ? (update) => {
          deps.onStream?.(update);
          observe(update);
        }
      : (deps.onStream ?? observe);
  const termination = deps.slots?.termination ?? untilIdle;
  const steering = deps.slots?.steering ?? steer;
  const approve = deps.slots?.approve ?? allowAll;
  const execution = deps.slots?.execution ?? "sequential";
  const beforeToolCall = deps.slots?.beforeToolCall;
  const afterToolCall = deps.slots?.afterToolCall;
  const drainQueue = deps.drainQueue ?? (() => []);
  // 纯通知只落事实,不占一次模型回答;继续取同边界直到遇到真实工作或队列为空。
  const drain = (boundary: "step" | "turn"): number => {
    while (!signal?.aborted) {
      const batch = drainQueue(boundary);
      if (batch.length === 0) return 0;
      if (batch.every((entry) => typeof entry !== "string" && entry.canDeliver?.() === false))
        return 0;
      const continuing = inject(log, boundary, batch);
      if (continuing > 0) return continuing;
    }
    return 0;
  };
  /** 步边界能送的都送:后台报告、纠正消息。返回模型还欠几条要答。 */
  const drainStep = () => (deps.drainTasks?.() ?? 0) + (steering("step") ? drain("step") : 0);
  /** 自然结束前等过别的事:等待期间到的留言先按步边界送,没有再按回合边界送。 */
  const drainLate = () => {
    const injected = drainStep();
    return injected === 0 && steering("turn") ? drain("turn") : injected;
  };
  const facts = { ...DEFAULT_FACTS, ...deps.facts };
  const planReminder = deps.planReminder ?? DEFAULT_PLAN_REMINDER;
  let steps = 0;
  let skipAutoCompaction = false;
  const start = log.events.length;
  let beforeIdle = deps.beforeIdle;
  /** 这一步已问过的终止结论(undefined 是还没问);扩展的策略可能有状态,同一步不问第二次。 */
  let stopping: string | null | undefined;
  const stopReason = (): string | null => {
    if (stopping === undefined) stopping = termination({ steps });
    return stopping;
  };

  if (deps.manualCompaction !== undefined) {
    if (!deps.compaction) throw new Error("Compaction is not configured");
    if (signal?.aborted) return "aborted";
    const compacted = await compactContext(deps, deps.compaction, "manual", deps.manualCompaction);
    if (signal?.aborted) return "aborted";
    if (compacted.applied) restatePlan(log, "compacted", steps);
    if (drain("turn") === 0) return signal?.aborted ? "aborted" : "idle";
    skipAutoCompaction = true;
  }

  let overflowRecovered = false;
  let requestReason: "turn" | "overflow-retry" = "turn";
  let failed: ModelResolveRequest["failed"];
  /** 上一次因为请求体太大被拒,这一次靠少带图片重发。 */
  let rejected: true | undefined;
  while (true) {
    if (signal?.aborted) return "aborted";
    deps.drainTasks?.();
    if (signal?.aborted) return "aborted";
    injectDate(deps);
    let prepared = buildRequestContext(deps);
    const model = await resolveFor(
      deps,
      prepared.input,
      failed ? "retry" : routeReason(log.events),
      failed,
    );
    if (signal?.aborted) return "aborted";
    // 这一步用的模型;途中换过之后,不再按旧窗口压缩,下一次请求前的检查会按新模型判断。
    const selected = deps.provider;
    const superseded = deps.superseded;
    const { cfg, threshold } = requestCompaction(deps, model);
    if (model) prepared = { ...prepared, threshold, effort: model.effort };
    // 预算与发送消费同一份准备。未执行压缩时不让异步空检查拆开这个边界。
    if (
      !skipAutoCompaction &&
      cfg &&
      (cfg.trigger ?? "threshold") === "threshold" &&
      exceedsThreshold(prepared) &&
      !compactionStuck(log, prepared)
    ) {
      const compacted = await compactContext(deps, cfg, "before-request", undefined, model);
      if (signal?.aborted) return "aborted";
      if (compacted.applied) restatePlan(log, "compacted", steps);
      // 无结果或过时候选也曾等待，期间的新正文和工具必须重新准备。
      injectDate(deps);
      prepared = buildRequestContext(deps, model);
    }
    skipAutoCompaction = false;
    const { tools, defs, body, effort } = prepared;
    // 路由目标贯穿预算和压缩;物理低层仍在发送时捕获自己的适配器。
    const provider = model?.provider ?? deps.provider;
    // SDK物理调用也须继承本次实际强度;目录外的窗口与定位符不能凭空补全。
    const executionModel: ResolvedModel = model ?? {
      provider,
      modelLocator: provider.model,
      contextWindow: cfg?.window ?? 0,
      ...(cfg && { compaction: { ...cfg } }),
      ...(effort !== undefined && { effort }),
    };
    const { input, images } = fitImages(log.events, provider, prepared.input, model);
    assertNativeSource(provider, input);
    if (images?.omitted && images.omitted !== omittedBefore(log.events))
      log.append({
        type: "decision",
        at: now(),
        slot: "images",
        omitted: images.omitted,
        ...(rejected && { rejected }),
      });
    rejected = undefined;
    if (model) deps.onRequestModel?.(model, log.events.length);
    const request = log.append({
      type: "request",
      at: now(),
      version: VERSION,
      model: provider.model,
      ...(model && modelRequestFacts(model)),
      messages: input.messages.length,
      tools: defs.map((d) => d.name),
      estimatedTokens: prepared.estimatedTokens,
      ...(prepared.threshold !== undefined && { threshold: prepared.threshold }),
      reason: requestReason,
      ...(effort && { effort }),
      ...(body && { body }),
      ...(images && { images }),
    });
    if (prepared.replay) log.append({ type: "tools/replay", at: now(), ...prepared.replay });
    deps.cacheWarmth?.dispatched();
    requestReason = "turn";
    failed = undefined;
    const startedAt = Date.now();
    // 首段输出时刻:每次尝试开始时清掉,留下的是最终那次尝试的。只给时间线看。
    let firstAt: number | undefined;
    const timed: NonNullable<CompleteOptions["onStream"]> = (update) => {
      if (update.type === "attempt/start") firstAt = undefined;
      else if (firstAt === undefined && FIRST_OUTPUT.has(update.type)) firstAt = Date.now();
      onStream?.(update);
    };

    let turn: AssistantTurn;
    let requestFailure: RecordedFailure | undefined;
    const terminal = (error: unknown): never => {
      if (requestFailure?.source === "provider" && requestFailure.error === error)
        deps.onTerminalFailure?.({ source: "provider", error });
      throw error;
    };
    let filled: ProviderError | undefined;
    try {
      turn = await completeRecorded(
        log,
        request,
        provider,
        input,
        defs,
        {
          onStream: timed,
          ...(signal && { signal }),
          ...(deps.onRaw && { onRaw: deps.onRaw }),
          ...(deps.onRequest && { onRequest: deps.onRequest }),
          ...(effort && { effort }),
          ...(deps.autoRetry === false && { maxRetries: 0 }),
          ...(superseded && { superseded }),
          ...providerHooks(deps.slots),
        },
        (failure) => {
          requestFailure = failure;
        },
      );
      if (cfg && !overflowRecovered && filledWindow(turn, cfg.window)) {
        // 空回答不记成助手消息,重发里不带它;用量已由 request/usage 计入。
        filled = new ProviderError(FILLED_WINDOW, { kind: "overflow" });
        log.append({
          type: "request/error",
          at: now(),
          request,
          error: FILLED_WINDOW,
          kind: "overflow",
        });
        throw filled;
      }
    } catch (err) {
      if (signal?.aborted) return "aborted";
      // 溢出恢复:压缩取得进展才许重试,且只重试一次。
      const overflow =
        cfg && (err === filled || (cfg.isOverflow ?? defaultIsOverflow)(err as Error));
      // 等重试时用户换了模型:剩下的重试不再发给原来的,用新模型重发这一次。每换一次最多接手一次。
      const handedOver =
        superseded?.aborted === true &&
        deps.autoRetry !== false &&
        requestFailure?.source === "provider" &&
        !overflow &&
        isRetryable(err);
      // 请求体太大而里面有图:照刚记下的拒收再算一遍,能多省几张就直接重发,不先花一次摘要。
      // 每次都比上次少带,最新一张总留着,所以次数有限;省不动了才压缩。
      const retry = fitImages(log.events, provider, prepared.input, model).images;
      if (!handedOver && retry && images && retry.omitted > images.omitted) rejected = true;
      if (!handedOver && !rejected && (!cfg || !overflow || overflowRecovered))
        return terminal(err);
      if (!handedOver && !rejected && cfg && deps.provider === selected) {
        overflowRecovered = true;
        const progressed = await compactContext(deps, cfg, "overflow", undefined, model);
        if (signal?.aborted) return "aborted";
        if (!progressed.retryable) terminal(err);
        restatePlan(log, "compacted", steps);
      }
      if (!handedOver) requestReason = "overflow-retry";
      failed = {
        modelLocator: model?.modelLocator ?? provider.model,
        ...(effort && { effort }),
        error: err,
      };
      continue;
    }
    const callEvent = log.append({
      type: "assistant/message",
      at: now(),
      ...turn,
      request,
      latencyMs: Date.now() - startedAt,
      ...(firstAt !== undefined && { firstMs: firstAt - startedAt }),
    });
    const sentTo = model && modelRequestFacts(model).provider;
    if (deps.cacheWarmth && turn.stopReason !== "aborted" && !signal?.aborted)
      deps.cacheWarmth.completed({
        provider,
        input,
        tools: defs,
        request,
        // 虚拟选择路由出去的请求,下一次未必还去同一个模型。
        routed: model?.selectedModel !== undefined,
        ...(sentTo && { providerName: sentTo }),
        ...(model?.price && { price: model.price }),
        ...(effort && { effort }),
        ...(turn.usage && { usage: turn.usage }),
        hooks: providerHooks(deps.slots),
      });
    // 助手消息不在这里单独同步:工具执行前、下一次发送前和活动收尾各有一个持久点会带上它。
    steps += 1;

    if (turn.stopReason === "aborted" || (signal?.aborted && turn.stopReason === "end"))
      return "aborted";

    if (turn.stopReason === "length") {
      // 截断响应的调用一个都不执行,逐个补错误应答(协议要求每个 call 有应答)。
      for (const call of turn.toolCalls)
        appendResult(log, callEvent, call, { ...textResult(LENGTH_NOTICE), isError: true });
      if (turn.toolCalls.length === 0) {
        // 无调用时没有可回喂结果;保留不完整回答后停止,避免裸重发同一助手末消息。
        const reason = "Response incomplete: generation reached the token or context limit.";
        log.append({ type: "decision", at: now(), slot: "termination", steps, reason });
        return { stopped: reason };
      }
    } else if (turn.stopReason === "tool") {
      const recorded = log.at(callEvent) as Extract<AgentEvent, { type: "assistant/message" }>;
      await executeCalls(recorded.toolCalls, {
        log,
        callEvent,
        tools,
        callableTools: () => (typeof deps.tools === "function" ? deps.tools() : deps.tools),
        approve,
        execution,
        facts,
        model: executionModel,
        ...(beforeToolCall && { beforeToolCall }),
        ...(afterToolCall && { afterToolCall }),
        ...(signal && { signal }),
        ...(deps.agent && { origin: { agent: deps.agent } }),
        ...(onStream && { onProgress: onStream }),
      });
      if (signal?.aborted) return "aborted";
    }

    // step 边界。审批等待发生在上面的执行阶段,此处才排队列 —— 留言永不落进确认窗口(硬规矩)。
    // 计划久未更新且还有未完成项:复述一次,算作这一步边界的注入。
    let injected = drainStep();
    if (signal?.aborted) return "aborted";
    if (
      turn.stopReason === "tool" &&
      planReminder > 0 &&
      stepsSincePlan(log.events) >= planReminder &&
      restatePlan(log, "stale", steps)
    )
      injected += 1;

    if (turn.stopReason === "end") {
      if (injected === 0 && steering("turn")) injected = drain("turn");
      if (signal?.aborted) return "aborted";
      if (
        injected === 0 &&
        cfg &&
        deps.provider === selected &&
        (cfg.trigger ?? "threshold") === "threshold" &&
        (cfg.timing ?? "before-and-after-turn") === "before-and-after-turn"
      ) {
        await compactAfterTurn(deps, cfg, model, steps);
        if (signal?.aborted) return "aborted";
        // 整理的await期间仍可收到新留言，不能直接以idle结束并把它们遗留在队列。
        injected = drainLate();
        if (signal?.aborted) return "aborted";
      }
      if (injected === 0 && beforeIdle) {
        const ask = beforeIdle;
        beforeIdle = undefined;
        // 终止策略只在宿主要花钱时(或有文字要注入时)问,结果留给下面的继续判断。
        const text = await waitForHook(
          () => ask(start, signal, () => stopReason() ?? undefined),
          signal,
        );
        if (text === HOOK_CANCELLED || signal?.aborted) return "aborted";
        if (text && stopReason() === null) injected = inject(log, "turn", [text]);
        // 会停:这一轮没有下一步,返回的文字不注入。
        if (stopping != null) return "idle";
        // 等待期间收到的留言与整理之后一样排空;之后送达的不再审查。
        if (injected === 0) {
          injected = drainLate();
          if (signal?.aborted) return "aborted";
        }
      }
      if (injected === 0) return "idle"; // 无事可欠,turn 结束
    }

    const reason = stopping !== undefined ? stopping : termination({ steps });
    stopping = undefined;
    if (reason !== null) {
      log.append({ type: "decision", at: now(), slot: "termination", steps, reason });
      return { stopped: reason };
    }
  }
}

/** 自然结束后的检查:下一次请求已会超阈值就先整理。回答已保存,整理失败只记下来,不把任务或工具再跑一次。 */
async function compactAfterTurn(
  deps: TurnDeps,
  cfg: CompactionConfig,
  model: ResolvedModel | undefined,
  steps: number,
): Promise<void> {
  const { log } = deps;
  try {
    const next = buildRequestContext(deps, model);
    if (!exceedsThreshold(next) || compactionStuck(log, next)) return;
    const compacted = await compactContext(deps, cfg, "after-turn", undefined, model);
    if (compacted.applied) restatePlan(log, "compacted", steps);
  } catch (err) {
    if (deps.signal?.aborted) return;
    log.append({
      type: "decision",
      at: now(),
      slot: "compaction",
      reason: "failed",
      error: errorMessage(err),
      images: deriveMessages(log.events).some(
        (message) => message.role === "user" && !!message.images?.length,
      ),
    });
  }
}

/** 把模型自己写的计划复述到末尾(有计划且有未完成项才复述)。决定先于内容落盘。返回是否复述了。 */
function restatePlan(log: EventLog, reason: "compacted" | "stale", steps: number): boolean {
  const plan = planState(log.events);
  if (!plan || !planOpen(plan)) return false;
  log.append({ type: "decision", at: now(), slot: "plan", reason, steps });
  log.append({ type: "user/message", at: now(), text: planText(plan) });
  return true;
}

/** 注入留言。决定先于内容落盘:检视器读到 decision 就知道随后几条 user/message 是插话而非新 turn。 */
function inject(log: EventLog, boundary: "step" | "turn", texts: QueuedMessage[]): number {
  if (texts.length === 0) return 0;
  log.append({ type: "decision", at: now(), slot: "steering", boundary, injected: texts.length });
  let continuing = 0;
  for (const entry of texts) {
    if (typeof entry !== "string" && entry.canDeliver?.() === false) continue;
    if (typeof entry !== "string" && entry.custom) {
      log.append({
        type: "custom/message",
        at: now(),
        text: entry.text,
        inputId: entry.inputId,
        ...entry.custom,
        ...(entry.images?.length && { images: entry.images }),
        ...(entry.run && { run: entry.run }),
      });
      if (entry.triggerTurn === true) continuing++;
    } else {
      log.append({
        type: "user/message",
        at: now(),
        ...(typeof entry === "string"
          ? { text: entry }
          : {
              text: entry.text,
              inputId: entry.inputId,
              ...(entry.images?.length && { images: entry.images }),
            }),
      });
      continuing++;
    }
  }
  return continuing;
}

/**
 * 把一次请求的消息表示成"前缀投影 + 尾部":优先复用当前有效投影,
 * 独立输入首条已不同时完整存为 tail,不为偶合旧版本回扫历史。普通追加指示只存新增尾部。
 * 紧凑描述用于投影比较;实际适配器输入另存附件,不依赖未来投影实现重建。
 */
export function describeRequestBody(
  events: readonly AgentEvent[],
  messages: Message[],
): { prefixEvents: number; tail: Message[] } {
  const same = (a: Message, b: Message) => a === b || JSON.stringify(a) === JSON.stringify(b);
  /** 这段投影是正文的开头时,正文就是“它加上余下的尾部”。 */
  const from = (prefixEvents: number, prefix: Message[]) =>
    prefix.length <= messages.length &&
    prefix.every((message, index) => same(message, messages[index] as Message))
      ? { prefixEvents, tail: messages.slice(prefix.length) }
      : undefined;
  const current = composeContext(events);
  const whole = from(events.length, current.messages);
  if (whole) return whole;
  const route = history(events);
  const first = current.messages.findIndex(
    (message, index) => !same(message, messages[index] as Message),
  );
  if (first === 0) return { prefixEvents: 0, tail: messages };
  const opaqueOnly =
    current.messages.length === messages.length &&
    current.messages.every((message, index) => {
      const actual = messages[index];
      return (
        same(message, actual as Message) ||
        (message.role === "assistant" &&
          message.opaque !== undefined &&
          actual?.role === "assistant" &&
          actual.opaque === undefined &&
          same({ ...message, opaque: undefined }, actual))
      );
    });
  const candidate = current.provenance[first]?.event;
  if (opaqueOnly && candidate !== undefined && candidate >= 0) {
    const found = from(candidate, composeContext(events, candidate).messages);
    if (found) return found;
  }
  // 分叉点之后前缀没被改写时,更晚的投影在 first 处仍是当前那一条,与正文不等,回扫必然越过它们;
  // 分叉消息的来源事件 candidate 处的投影若是正文前缀,它就是回扫的答案,只需验这一次。
  // 另有两类改动不写改写事实,同样会动到较早的消息,有它们就走回扫:未解决调用的合成结果
  // (迟到的结果会让它消失),和由带正文的请求推出的回传省略。
  if (
    candidate !== undefined &&
    candidate >= 0 &&
    !events.some(
      (event, index) =>
        event.type === "tool/unresolved" || (index >= candidate && rewritesPrefix(event)),
    ) &&
    ![...toolReplayEvidence(events).omittedAt.values()].some((at) => at >= candidate)
  ) {
    const head = history(events, candidate).head;
    const found = from(candidate, composeContext(events, candidate).messages);
    if (found && (head < 0 || route.has(head))) return found;
  }
  for (let k = events.length; k >= 0; k--) {
    const head = history(events, k).head;
    if (head >= 0 && !route.has(head)) continue;
    const found = from(k, composeContext(events, k).messages);
    if (found) return found;
  }
  return { prefixEvents: 0, tail: messages };
}
