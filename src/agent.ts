import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type BranchSummaryAdmission,
  type BranchSummaryDirection,
  summarizeBranch,
} from "./branch-summary.js";
import {
  CacheWarmer,
  type CacheWarmerOptions,
  type CacheWarmingMode,
  type CacheWarmingStatus,
} from "./cache-warming.js";
import { waitForHook } from "./cancellable.js";
import { estimateInput, rewritesPrefix } from "./context.js";
import { type ContextAccess, changeContext } from "./context-edit.js";
import type { Price } from "./cost.js";
import { type AgentEvent, now } from "./events.js";
import { completeRecorded } from "./exchange.js";
import { history } from "./history.js";
import {
  type HistoryPreview,
  previewHistory,
  selectedHistory,
  validateHistoryInput,
} from "./history-input.js";
import { fitImages } from "./image-limit.js";
import { checkedImages, type ImageInput } from "./images.js";
import type { EventLog } from "./log.js";
import {
  buildRequestContext,
  type CompletedRequest,
  describeRequestBody,
  type ManualCompactionAdmission,
  providerHooks,
  resolveFor,
  runTurn,
  type TerminalTurnFailure,
  type TurnDeps,
  type TurnOutcome,
} from "./loop.js";
import type { Message } from "./messages.js";
import { compactionState } from "./messages.js";
import { assertNativeSource, type ModelResolver, modelRequestFacts } from "./model.js";
import type { AssistantTurn, CompleteOptions, EffortLevel, Provider } from "./provider.js";
import { errorMessage } from "./providers/errors.js";
import { RECORDING_FULL } from "./recording.js";
import type { TaskSessions } from "./subagent.js";
import { modelToolDefinitions, toolDefinitionsForRequest } from "./tool-definitions.js";
import { declaredTools } from "./tool-discovery.js";
import type { Tool } from "./tools.js";
import { VERSION } from "./version.js";

export type AgentOptions = {
  tasks?: TaskSessions;
  /** 异步输入或会话动作准备期间不自动开父回合。 */
  backgroundReady?: () => boolean;
  log: EventLog;
  provider: Provider;
  resolveModel?: ModelResolver;
  /** 虚拟选择在下一次请求才有实际供应商，导航不能触发路由。 */
  virtualModel?: () => boolean;
  onRequestModel?: TurnDeps["onRequestModel"];
  tools: Tool[] | (() => readonly Tool[]);
  slots?: TurnDeps["slots"];
  compaction?: TurnDeps["compaction"];
  beforeCompaction?: TurnDeps["beforeCompaction"];
  onCompaction?: TurnDeps["onCompaction"];
  onRun?: (notice: AgentRunNotice) => void | Promise<void>;
  onStream?: CompleteOptions["onStream"];
  onRaw?: (line: string) => void;
  onRequest?: (body: string) => void;
  /** 强度级别,缺省不传;setEffort 会话中切换,下一请求生效。 */
  effort?: EffortLevel;
  /** 这个 agent 的名字(子 agent 用);审批提示据此标明是谁在问。 */
  agent?: string;
  facts?: TurnDeps["facts"];
  planReminder?: number;
  autoRetry?: boolean;
  /**
   * 提示缓存保活。facts 给出这次请求所用模型的缓存存活期与价格;没有存活期就不保活。
   * mode 缺省 off:刷新是主动发起的付费请求。
   */
  cacheWarming?: {
    mode?: CacheWarmingMode;
    facts: (request: CompletedRequest) => {
      ttlMs?: number;
      price?: Price;
      replayable?: boolean;
      providerName?: string;
    };
    /** 当前所选供应商的名字:两家可能配了同名模型,换过去之后旧请求不再保活。 */
    providerName?: () => string;
    decide?: CacheWarmerOptions["decide"];
    now?: CacheWarmerOptions["now"];
    setTimer?: CacheWarmerOptions["setTimer"];
  };
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
  pending?: readonly PendingInput[];
  onPendingChange?: (pending: readonly PendingInput[]) => void;
  /** 自动后继活动没有prompt调用者,其最终错误必须交回宿主诊断。 */
  onContinuationError: (error: unknown) => void;
  /** 只限制自动后继登记与派发,不打断已经运行的活动。 */
  active?: () => boolean;
  beforeIdle?: TurnDeps["beforeIdle"];
};

/** 留言的投递方式:steer = 下一个步边界就注入(缺省);followUp = 等模型把手头的事做完再给。 */
export type DeliverAs = "steer" | "followUp";
export type QueueMode = "one-at-a-time" | "all";
export type AgentRunSource =
  | "user"
  | "retry"
  | "queued"
  | "provider-continuation"
  | "background"
  | "extension"
  | "manual-compaction"
  | "branch-summary"
  | "local";
export type AgentRunNotice = Readonly<{
  phase: "start" | "end";
  id: string;
  source: AgentRunSource;
  purpose: ActivityReceipt["purpose"];
  signal: AbortSignal;
  outcome?: TurnOutcome;
  error?: unknown;
}>;
export type CustomMessage = Omit<
  Extract<AgentEvent, { type: "custom/message" }>,
  "type" | "at" | "inputId" | "run"
>;

export type ActivityReceipt = Readonly<{
  id: string;
  source: AgentRunSource;
  purpose: "turn" | "compact" | "branch-summary" | "local";
  phase: "working" | "finalizing";
  signal: AbortSignal;
  completion: Promise<TurnOutcome>;
}>;

export type PendingInput = {
  id: string;
  text: string;
  deliverAs: DeliverAs;
  paused: boolean;
  images?: ImageInput[];
  custom?: Pick<CustomMessage, "source" | "customType" | "display" | "details">;
  triggerTurn?: boolean;
  nextTurn?: boolean;
  origin?: number;
};

/**
 * 薄类层:持有留言队列与 AbortController,把 runTurn 串成会话。
 * 已投递内容在事件日志里;尚未投递的输入由宿主选择是否持久化。
 */
export class Agent {
  private queue: PendingInput[] = [];
  /** 初建只收通知;显式工作才可续跑;停止后拒收迟到的扩展消息。 */
  private backgroundPermission: "initial" | "active" | "stopped" = "initial";
  private taskWakeScheduled = false;
  private activity:
    | {
        id: string;
        source: AgentRunSource;
        purpose: ActivityReceipt["purpose"];
        phase: ActivityReceipt["phase"];
        controller: AbortController;
        completion: Promise<TurnOutcome>;
        terminalFailure?: TerminalTurnFailure;
        reportFailure?: AggregateError;
      }
    | undefined;

  constructor(private opts: AgentOptions) {
    if (typeof opts.onContinuationError !== "function")
      throw new Error("Agent requires a synchronous onContinuationError handler");
    this.queue = (opts.pending ?? [])
      .filter((item) => !item.custom)
      .map((item) => ({
        ...item,
        ...(item.images && { images: item.images.map((image) => ({ ...image })) }),
        paused: true,
      }));
    opts.tasks?.attach(this, { ...(opts.backgroundReady && { ready: opts.backgroundReady }) });
    const warming = opts.cacheWarming;
    this.warmer = new CacheWarmer({
      mode: () => this.opts.cacheWarming?.mode ?? "off",
      record: (entry) =>
        this.opts.log.append({ type: "usage", at: now(), kind: "cache-warm", ...entry }),
      decide: (decision) => this.opts.cacheWarming?.decide?.(decision),
      ...(warming?.now && { now: warming.now }),
      ...(warming?.setTimer && { setTimer: warming.setTimer }),
    });
  }

  private readonly warmer: CacheWarmer;
  /** 换模型时触发并换新:正在等重试的请求据此让位给新模型。 */
  private modelChange = new AbortController();

  /** 缓存保活的当前状态与下一次决定。 */
  get cacheWarmingStatus(): CacheWarmingStatus {
    return this.warmer.status;
  }

  get cacheWarming(): CacheWarmingMode {
    return this.opts.cacheWarming?.mode ?? "off";
  }

  /** 会话被替换或关闭时由宿主调用:不再为它发任何请求。 */
  stopCacheWarming(): void {
    this.warmer.cancel();
  }

  private warm(request: CompletedRequest): void {
    const warming = this.opts.cacheWarming;
    if (!warming) return;
    const log = this.opts.log;
    const facts = warming.facts(request);
    const from = log.events.length;
    this.warmer.start({
      model: request.provider.model,
      ...(facts.providerName && { provider: facts.providerName }),
      ...(facts.ttlMs !== undefined && { ttlMs: facts.ttlMs }),
      ...((facts.price ?? request.price) && { price: facts.price ?? request.price }),
      // 路由到别处的请求下一次未必还去那里;带原生窗口的请求重发会替换供应商一侧的线程状态。
      replayable: !request.routed && !request.input.native && (facts.replayable ?? true),
      promptTokens: request.usage?.inputTokens ?? 0,
      send: async (signal) => {
        const turn = await request.provider.complete(request.input, request.tools, {
          ...request.hooks,
          ...(request.effort && { effort: request.effort }),
          maxTokens: 1,
          maxRetries: 0,
          signal,
        });
        if (turn.stopReason === "aborted") throw new Error("cache warm aborted");
        return turn.usage;
      },
      // 日志只追加:新的回答与工具结果只会延长前缀,只有这几类事件会改写它。
      isCurrent: () => {
        if (this.provider.model !== request.provider.model) return false;
        const selected = warming.providerName?.();
        if (request.providerName && selected && selected !== request.providerName) return false;
        for (let index = from; index < log.events.length; index++) {
          const event = log.events[index];
          if (event && rewritesPrefix(event)) return false;
        }
        // 这次请求记下的工具声明;adapter 拿到的对象可能被改过,以日志事实为准。
        // 日志只追加,查询只看那次请求之前:到判断时再查,不在每次回答后扫一遍历史。
        const declared = toolDefinitionsForRequest(log.events, request.request);
        // 工具声明排在消息之前,变了整段不命中。搜索加载、MCP 刷新与改描述都不一定有改写事件,
        // 按下一次请求的同一投影直接比对;只增删隐藏或未加载的工具时声明不变,保活照常。
        return (
          declared === undefined ||
          isDeepStrictEqual(modelToolDefinitions(this.declaredTools), declared)
        );
      },
    });
  }

  /**
   * 旁问:与下一次正常请求同一份准备(模型、工具声明、消息、强度),末尾多一条 user 消息,发一次。
   * 记成 reason 为 side 的请求与用量,照常计费;回答不写成会话消息,工具调用不执行。
   * 不占运行周期,主回合进行中也能问;模型解析沿用宿主的 resolveModel(花费上限等检查在那里)。
   */
  async ask(
    content: string,
    signal?: AbortSignal,
  ): Promise<{ request: number; turn: AssistantTurn }> {
    const log = this.opts.log;
    const deps: TurnDeps = {
      log,
      provider: this.provider,
      tools: () => this.tools,
      effort: () => this.opts.effort,
      ...(this.opts.resolveModel && { resolveModel: this.opts.resolveModel }),
      ...(this.opts.compaction && { compaction: this.opts.compaction }),
      ...(this.opts.slots && { slots: this.opts.slots }),
      ...(signal && { signal }),
    };
    const prepared = buildRequestContext(deps);
    const model = await resolveFor(deps, prepared.input, "direct");
    signal?.throwIfAborted();
    const provider = model?.provider ?? this.provider;
    const effort = model ? model.effort : prepared.effort;
    // 工具正在执行时,末尾那条带调用的 assistant 还没有结果,协议不允许其后直接跟 user:
    // 旁问只带到它之前为止,前缀仍与主请求一致。
    const sofar = prepared.input.messages;
    let end = sofar.length;
    for (let i = sofar.length - 1; i >= 0; i--) {
      const m = sofar[i];
      if (m?.role !== "assistant" || !m.toolCalls.length) continue;
      const answered = new Set(
        sofar.slice(i + 1).flatMap((x) => (x.role === "tool" ? [x.callId] : [])),
      );
      if (!m.toolCalls.every((call) => answered.has(call.id))) end = i;
      break;
    }
    const messages: Message[] = [...sofar.slice(0, end), { role: "user", content }];
    const { input, images } = fitImages(
      log.events,
      provider,
      { ...prepared.input, messages },
      model,
    );
    if (model) this.opts.onRequestModel?.(model, log.events.length);
    const request = log.append({
      type: "request",
      at: now(),
      version: VERSION,
      model: provider.model,
      ...(model && modelRequestFacts(model)),
      messages: messages.length,
      tools: prepared.defs.map((def) => def.name),
      estimatedTokens: input.native ? null : estimateInput(messages, prepared.defs),
      reason: "side",
      ...(effort && { effort }),
      body: describeRequestBody(log.events, messages),
      ...(images && { images }),
    });
    const turn = await completeRecorded(log, request, provider, input, prepared.defs, {
      ...(signal && { signal }),
      ...(effort && { effort }),
      ...(this.opts.autoRetry === false && { maxRetries: 0 }),
      ...providerHooks(this.opts.slots),
    });
    return { request, turn };
  }

  /** 用户停止、导航和上限撤销自动接续许可;下一明确工作重新授予。 */
  pauseBackground(): void {
    this.backgroundPermission = "stopped";
    this.queue = this.queue.filter((item) => !item.custom);
  }

  /** 任务owner只通知变化,登记新活动仍归同一个Agent。 */
  backgroundChanged(): void {
    if (this.taskWakeScheduled) return;
    this.taskWakeScheduled = true;
    queueMicrotask(() => {
      this.taskWakeScheduled = false;
      const tasks = this.opts.tasks;
      if (
        !tasks ||
        this.running ||
        this.backgroundPermission !== "active" ||
        !this.active ||
        !tasks.ready ||
        this.storagePaused
      )
        return;
      try {
        const delivered = tasks.deliver(this);
        if (
          delivered &&
          tasks.completion === "continue" &&
          !this.running &&
          this.backgroundPermission === "active" &&
          this.active
        )
          this.run(undefined, undefined, true, undefined, "background");
      } catch (error) {
        this.backgroundPermission = "stopped";
        this.opts.onContinuationError(error);
      }
    });
  }

  get pending(): readonly PendingInput[] {
    return this.queue.map((item) => ({
      ...item,
      ...(item.images && { images: item.images.map((image) => ({ ...image })) }),
      ...(item.custom && { custom: structuredClone(item.custom) }),
    }));
  }

  private changed(): void {
    this.opts.onPendingChange?.(this.pending);
  }

  /** 两类留言独立限量;自然边界仍先处理纠正消息,不把后续任务混进同一批。 */
  private selectPending(boundary: "step" | "turn"): PendingInput[] {
    this.discardStaleMessages();
    let selected = this.queue.filter(
      (item) => !item.paused && !item.nextTurn && item.deliverAs === "steer",
    );
    let mode = this.steeringMode;
    if (selected.length === 0 && boundary === "turn") {
      selected = this.queue.filter(
        (item) => !item.paused && !item.nextTurn && item.deliverAs === "followUp",
      );
      mode = this.followUpMode;
    }
    return mode === "all" ? selected : selected.slice(0, 1);
  }

  private appendPending(items: readonly PendingInput[]): void {
    for (const item of items) {
      if (this.stopping || item.paused) break;
      if (!this.queue.includes(item)) continue;
      const content = {
        at: now(),
        text: item.text,
        inputId: item.id,
        ...(item.images?.length && { images: item.images }),
      };
      this.opts.log.append(
        item.custom
          ? {
              type: "custom/message",
              ...content,
              ...item.custom,
              ...(this.activity && { run: this.activity.id }),
            }
          : { type: "user/message", ...content },
      );
    }
  }

  private discardStaleMessages(): void {
    if (!this.queue.some((item) => item.custom)) return;
    if (!this.active || this.backgroundPermission === "stopped") {
      this.queue = this.queue.filter((item) => !item.custom);
      return;
    }
    const route = history(this.opts.log.events);
    this.queue = this.queue.filter(
      (item) => !item.custom || (item.origin !== undefined && route.has(item.origin)),
    );
  }

  cancelExtensionMessages(source?: string): void {
    const retained = this.queue.filter(
      (item) => !item.custom || (source !== undefined && item.custom.source !== source),
    );
    if (retained.length === this.queue.length) return;
    this.queue = retained;
    this.changed();
  }

  allowExtensionWork(): void {
    if (this.stopping || !this.active)
      throw new Error("Extension work is unavailable while stopping or inactive");
    this.backgroundPermission = "active";
  }

  removePending(id: string): void {
    this.queue = this.queue.filter((item) => item.id !== id);
    this.changed();
  }

  editPending(id: string, text: string): void {
    const item = this.queue.find((item) => item.id === id);
    if (!item) throw new Error("This input has already been delivered");
    if (!text.trim() && !item.images?.length) throw new Error("Input cannot be empty");
    item.text = text;
    this.changed();
  }

  async continuePending(): Promise<TurnOutcome | undefined> {
    if (this.localRunning) throw new Error("User shell is running; wait or press Esc first");
    if (!this.queue.length) return;
    if (this.stopping) throw new Error("cannot continue pending while stopping; wait for idle");
    if (this.activity?.phase === "finalizing")
      throw new Error("cannot continue pending while finalizing; wait for idle");
    if (this.activity?.purpose === "branch-summary")
      throw new Error("Cannot continue pending during a branch summary; wait for idle.");
    this.ensureStorage();
    if (this.activity?.completion) {
      for (const item of this.queue) item.paused = false;
      this.changed();
      return this.activity?.completion;
    }
    return this.run(
      () => {
        // 先解除已有留言的暂停;投递回调中的取消或新输入不能被后续批量改写。
        for (const item of this.queue) item.paused = false;
        this.appendPending(this.selectPending("turn"));
      },
      undefined,
      false,
      undefined,
      "queued",
    );
  }

  /** 快照只描述这次活动;Promise沿用原周期身份,不另建运行表。 */
  get activityReceipt(): ActivityReceipt | undefined {
    const activity = this.activity;
    return (
      activity &&
      Object.freeze({
        id: activity.id,
        source: activity.source,
        purpose: activity.purpose,
        phase: activity.phase,
        signal: activity.controller.signal,
        completion: activity.completion,
      })
    );
  }

  get active(): boolean {
    return this.opts.active?.() !== false;
  }

  get running(): boolean {
    return this.activity?.completion !== undefined;
  }

  get localRunning(): boolean {
    return this.activity?.purpose === "local";
  }

  get stopping(): boolean {
    return this.running && (this.activity?.controller.signal.aborted ?? false);
  }

  get storagePaused(): boolean {
    return this.opts.log.recording?.full ?? false;
  }

  private ensureStorage(): void {
    if (!this.storagePaused) return;
    this.opts.log.recording?.flush();
    if (this.storagePaused)
      throw new Error("Recording buffer full; saving must recover before new work can start");
  }

  async waitForIdle(): Promise<void> {
    let failed = false;
    let firstError: unknown;
    while (this.activity) {
      try {
        await this.activity.completion;
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
    if (failed) throw firstError;
  }

  previewHistory(position: number): HistoryPreview {
    return previewHistory(selectedHistory(this.opts.log.events, position), this.tools);
  }

  private get historyProvider(): Provider | undefined {
    return this.opts.virtualModel?.() ? undefined : this.provider;
  }

  /** 校验位置与线路后返回实际叶子，供选择提交判断是否需要写日志。 */
  assertHistoryTarget(position: number): number {
    const route = history(this.opts.log.events);
    route.assertPosition(position);
    const provider = this.historyProvider;
    if (provider)
      validateHistoryInput(
        selectedHistory(this.opts.log.events, position),
        provider,
        this.tools,
        this.effort,
      );
    return route.head;
  }

  /** 只选择已完成的历史位置;资源选择保持当前值,未发送输入不自动投递。 */
  selectHistory(position: number): void {
    if (this.running)
      throw new Error("Cannot select history while running; wait or press Esc first");
    this.ensureStorage();
    if (this.assertHistoryTarget(position) === position) return;
    this.pauseBackground();
    this.opts.log.append({ type: "context/select", at: now(), target: position });
  }

  /** 显式分支摘要复用现有运行归属;生成时不投递留言,成功后单事实切换。 */
  async summarizeHistory(
    position: number,
    validate?: () => void,
    admission?: BranchSummaryAdmission,
    direction?: BranchSummaryDirection,
  ): Promise<TurnOutcome> {
    if (this.running) throw new Error("Cannot summarize active work; wait or press Esc first");
    this.ensureStorage();
    const events = this.opts.log.events;
    const route = history(events);
    if (route.head === position && (!admission || admission.events === events)) {
      route.assertPosition(position);
      validate?.();
      return "idle";
    }
    this.pauseBackground();
    return this.runActivity("branch-summary", (signal) =>
      summarizeBranch(this.opts.log, this.opts.provider, position, {
        signal,
        tools: () => this.tools,
        routeProvider: () => this.historyProvider,
        ...(this.opts.resolveModel && { resolveModel: this.opts.resolveModel }),
        ...(this.opts.onRequestModel && { onRequestModel: this.opts.onRequestModel }),
        ...(this.opts.effort !== undefined && { effort: this.opts.effort }),
        ...(this.opts.compaction && {
          window: this.opts.compaction.window,
          ...(this.opts.compaction.reserveTokens !== undefined && {
            reserveTokens: this.opts.compaction.reserveTokens,
          }),
        }),
        ...(this.opts.onRaw && { onRaw: this.opts.onRaw }),
        ...(this.opts.onRequest && { onRequest: this.opts.onRequest }),
        ...(validate && { validate }),
        ...(admission && { admission }),
        ...(direction && { direction }),
        ...providerHooks(this.opts.slots),
      }),
    );
  }

  /** 等待注入的留言条数(UI 状态栏用)。 */
  get queued(): number {
    return this.queue.length;
  }

  get provider(): Provider {
    return this.opts.provider;
  }

  get tools(): readonly Tool[] {
    return typeof this.opts.tools === "function" ? this.opts.tools() : this.opts.tools;
  }

  /** 当前模型声明与请求准备共用投影;全集继续供子首次身份和目录诊断。 */
  get declaredTools(): readonly Tool[] {
    return declaredTools(this.tools, this.opts.log.events);
  }

  get effort(): EffortLevel | undefined {
    return this.opts.effort;
  }

  /** 切换强度级别;undefined = 恢复不传。每条 request 事件都记着当时的级别,不另记事件。 */
  setEffort(level: EffortLevel | undefined): void {
    if (level === undefined) delete this.opts.effort;
    else this.opts.effort = level;
  }

  /** 当前策略槽实现(界面显示用)。 */
  get slots(): NonNullable<TurnDeps["slots"]> {
    return this.opts.slots ?? {};
  }

  /**
   * 会话中切换一个策略槽:runTurn 开跑时取槽实现,所以下一次 turn 起生效。
   * undefined = 恢复内置缺省。事件(session/slot)由调用方记,因为只有调用方知道实现的名字。
   */
  setSlot<K extends keyof NonNullable<TurnDeps["slots"]>>(
    name: K,
    impl: NonNullable<TurnDeps["slots"]>[K] | undefined,
  ): void {
    const slots = { ...this.opts.slots };
    if (impl === undefined) delete slots[name];
    else slots[name] = impl;
    this.opts.slots = slots;
  }

  /** 下一请求读取工具集;进行中的请求保留它发出时的工具版本。 */
  setTools(tools: AgentOptions["tools"]): void {
    this.opts.tools = tools;
  }

  /** 数量策略下次选取生效;事实附注与计划复述下一次 turn 起生效。 */
  configure(next: {
    facts?: TurnDeps["facts"];
    planReminder?: number;
    autoRetry?: boolean;
    cacheWarming?: CacheWarmingMode;
    steeringMode?: QueueMode;
    followUpMode?: QueueMode;
  }): void {
    if (next.facts !== undefined) this.opts.facts = next.facts;
    if (next.planReminder !== undefined) this.opts.planReminder = next.planReminder;
    if (next.autoRetry !== undefined) this.opts.autoRetry = next.autoRetry;
    if (next.cacheWarming !== undefined && this.opts.cacheWarming) {
      this.opts.cacheWarming = { ...this.opts.cacheWarming, mode: next.cacheWarming };
      this.warmer.onModeChanged();
    }
    if (next.steeringMode !== undefined) this.opts.steeringMode = next.steeringMode;
    if (next.followUpMode !== undefined) this.opts.followUpMode = next.followUpMode;
  }

  get steeringMode(): QueueMode {
    return this.opts.steeringMode ?? "one-at-a-time";
  }

  get followUpMode(): QueueMode {
    return this.opts.followUpMode ?? "one-at-a-time";
  }

  get facts(): TurnDeps["facts"] | undefined {
    return this.opts.facts;
  }

  get planReminder(): number | undefined {
    return this.opts.planReminder;
  }

  get autoRetry(): boolean {
    return this.opts.autoRetry ?? true;
  }

  /**
   * 切换模型并记录选择事实。回合进行中也能切:已发出的请求仍用自己的适配器,从下一次请求起用新的。
   * 正在写摘要时不能切:摘要的多次请求要用同一个模型。
   */
  setProvider(provider: Provider): void {
    if (this.running) {
      const purpose = this.activity?.purpose;
      if (purpose === "compact" || purpose === "branch-summary")
        throw new Error(
          "Cannot switch models while a summary is being written; wait or interrupt it first.",
        );
      // 加密的压缩结果只有原来的模型能读;现在换掉,正在跑的回合下一次请求就会失败。
      const { native } = compactionState(this.opts.log.events);
      if (native) assertNativeSource(provider, { messages: [], native });
    }
    const previous = this.opts.provider;
    this.opts.provider = provider;
    try {
      this.opts.log.append({ type: "session/model", at: now(), model: provider.model });
    } catch (error) {
      // 同步拒收没有形成model事实;恢复原运行值,成功订阅重入仍保留最后一次切换。
      this.opts.provider = previous;
      throw error;
    }
    const superseded = this.modelChange;
    this.modelChange = new AbortController();
    superseded.abort();
  }

  /** 同一模型的运行时登记可立即更新;已发请求仍持有自己的适配器。 */
  refreshProvider(provider: Provider): void {
    if (provider.model !== this.provider.model)
      throw new Error("Provider refresh must preserve the selected model");
    this.opts.provider = provider;
  }

  /** 只确认入原队列;执行结果由实际活动的receipt负责。 */
  enqueue(
    text: string,
    opts: {
      deliverAs?: DeliverAs;
      inputId?: string;
      images?: ImageInput[];
      paused?: boolean;
      /** 显式 steer/follow_up 在空闲时只入队，下一次任务开始后按原边界交付。 */
      waitForPrompt?: boolean;
    } = {},
  ): { id: string; paused: boolean } {
    if (this.localRunning) throw new Error("User shell is running; wait or press Esc first");
    this.ensureStorage();
    const item: PendingInput = {
      id: opts.inputId ?? randomUUID(),
      text,
      deliverAs: opts.deliverAs ?? "steer",
      paused:
        opts.paused === true ||
        (!this.activity && !opts.waitForPrompt) ||
        this.stopping ||
        this.activity?.phase === "finalizing" ||
        this.activity?.purpose === "branch-summary",
      ...(opts.images?.length && { images: structuredClone(opts.images) }),
    };
    this.queue.push(item);
    this.changed();
    return { id: item.id, paused: item.paused };
  }

  /** 仅确认接纳;扩展正文与用户输入共用原队列,实际交付才成为会话事实。 */
  sendMessage(
    message: CustomMessage,
    opts: { triggerTurn?: boolean; deliverAs?: DeliverAs | "nextTurn" } = {},
  ): { id: string; paused: boolean } {
    if (!message.source.trim() || !message.customType.trim())
      throw new Error("Custom messages require a source and customType");
    if (
      (this.localRunning && this.activity?.phase !== "finalizing") ||
      this.stopping ||
      this.backgroundPermission === "stopped" ||
      !this.active
    )
      throw new Error("Custom messages are unavailable while stopping, local work, or inactive");
    this.ensureStorage();
    const triggerTurn = opts.triggerTurn ?? false;
    const nextTurn = opts.deliverAs === "nextTurn";
    if (
      triggerTurn &&
      (this.backgroundPermission !== "active" || this.opts.backgroundReady?.() === false)
    )
      throw new Error("Extension work requires an explicit active command or user turn");
    const item: PendingInput = {
      id: randomUUID(),
      text: message.text,
      ...(message.images?.length && { images: structuredClone(message.images) }),
      custom: structuredClone({
        source: message.source,
        customType: message.customType,
        display: message.display,
        ...(message.details !== undefined && { details: message.details }),
      }),
      deliverAs: opts.deliverAs === "followUp" ? "followUp" : "steer",
      paused: false,
      triggerTurn,
      nextTurn,
      origin: history(this.opts.log.events).position,
    };
    this.queue.push(item);
    this.changed();
    if (!this.queue.includes(item)) return { id: item.id, paused: true };
    if (!nextTurn && (!this.activity || (this.activity.phase === "finalizing" && !triggerTurn))) {
      if (!triggerTurn) {
        try {
          this.appendPending([item]);
        } catch (error) {
          this.queue = this.queue.filter((candidate) => candidate !== item);
          this.changed();
          throw error;
        }
        this.queue = this.queue.filter((candidate) => candidate !== item);
        this.changed();
      } else {
        this.run(
          () => this.appendPending(this.selectPending("turn")),
          undefined,
          true,
          undefined,
          "extension",
        );
      }
    }
    return { id: item.id, paused: item.paused };
  }

  /** 扩展代用户发言。运行中入原队列;空闲时须在已获准的扩展工作内,并开始一轮。 */
  sendUserMessage(
    text: string,
    opts: { deliverAs?: DeliverAs; images?: readonly ImageInput[] } = {},
  ): { id: string; paused: boolean } {
    if (typeof text !== "string") throw new Error("User message text must be a string");
    // 图片来自扩展,与输入变换替换的图片同一检查:声明的 MIME 必须与文件头一致。
    let images: ImageInput[] = [];
    if (opts.images !== undefined) {
      try {
        images = checkedImages(opts.images);
      } catch (error) {
        throw new Error(`User message images were rejected: ${errorMessage(error)}`);
      }
    }
    if (!text.trim() && !images.length) throw new Error("User message cannot be empty");
    if (this.activity) {
      if (!opts.deliverAs)
        throw new Error("Work is running; specify deliverAs to steer or follow up.");
      return this.enqueue(text, { deliverAs: opts.deliverAs, ...(images.length && { images }) });
    }
    if (
      this.stopping ||
      !this.active ||
      this.backgroundPermission !== "active" ||
      this.opts.backgroundReady?.() === false
    )
      throw new Error("Extension work requires an explicit active command or user turn");
    this.ensureStorage();
    const id = randomUUID();
    this.run(
      () => {
        this.opts.log.append({
          type: "user/message",
          at: now(),
          text,
          inputId: id,
          ...(images.length && { images }),
        });
      },
      undefined,
      true,
      undefined,
      "extension",
    );
    return { id, paused: false };
  }

  /** 空闲时开始一项工作;运行中调用必须明确改用enqueue。 */
  async prompt(
    text: string,
    opts: { inputId?: string; images?: ImageInput[] } = {},
  ): Promise<TurnOutcome> {
    return (await this.startPrompt(text, opts)).completion;
  }

  /** 入库后才交付启动回执。活动的原始结束或失败继续由 completion 表示。 */
  async startPrompt(
    text: string,
    opts: { inputId?: string; images?: ImageInput[] } = {},
  ): Promise<{ completion: Promise<TurnOutcome> }> {
    if ("deliverAs" in opts || "paused" in opts)
      throw new Error("prompt no longer accepts deliverAs or paused; use enqueue instead");
    if (this.running) throw new Error("Work is running; use enqueue or wait for idle");
    this.ensureStorage();
    const images = opts.images?.length ? structuredClone(opts.images) : undefined;
    let committed = false;
    const completion = this.run(() => {
      this.changed();
      this.opts.log.append({
        type: "user/message",
        at: now(),
        text,
        ...(opts.inputId && { inputId: opts.inputId }),
        ...(images && { images }),
      });
      committed = true;
    });
    if (!committed) await completion;
    return { completion };
  }

  /**
   * 重跑一步:丢掉最后一条(仍在投影里的)助手消息及其工具结果,不加新用户消息,
   * 从当前投影再发一次请求。编辑上下文之后立刻看效果的入口。丢弃以 context/drop 事件落盘,原文不动。
   */
  async retry(access: ContextAccess = {}): Promise<TurnOutcome> {
    this.ensureStorage();
    const contextAccess = { ...access, running: this.running || access.running === true };
    return this.run(
      () => changeContext(this.opts.log, { type: "retry" }, contextAccess),
      undefined,
      false,
      undefined,
      "retry",
    );
  }

  /** 手动压缩也占用同一个运行周期:Esc、退出等待和排队输入与普通 turn 一致。 */
  async compact(instructions = "", admission?: ManualCompactionAdmission): Promise<TurnOutcome> {
    if (this.activity?.completion) throw new Error("cannot compact while running; interrupt first");
    if (!this.opts.compaction) throw new Error("Compaction is not configured");
    this.ensureStorage();
    return this.run(undefined, instructions, false, admission, "manual-compaction");
  }

  private run(
    initialize?: () => void,
    manualCompaction?: string,
    automatic = false,
    manualCompactionAdmission?: ManualCompactionAdmission,
    source: AgentRunSource = "user",
  ): Promise<TurnOutcome> {
    const log = this.opts.log;
    const agent = this;
    if (!automatic && manualCompaction === undefined) this.backgroundPermission = "active";
    return this.runActivity(
      manualCompaction === undefined ? "turn" : "compact",
      (signal) =>
        runTurn({
          log,
          get provider() {
            return agent.provider;
          },
          get superseded() {
            return agent.modelChange.signal;
          },
          onTerminalFailure: (failure) => {
            if (this.activity?.controller.signal === signal)
              this.activity.terminalFailure = failure;
          },
          tools: () => this.tools,
          ...(this.opts.resolveModel && { resolveModel: this.opts.resolveModel }),
          ...(this.opts.onRequestModel && { onRequestModel: this.opts.onRequestModel }),
          signal,
          drainTasks: () => {
            if (this.backgroundPermission !== "active" || signal.aborted) return 0;
            const count = this.opts.tasks?.deliver(this) ?? 0;
            return this.opts.tasks?.completion === "notify" ? 0 : count;
          },
          drainQueue: (boundary) =>
            this.selectPending(boundary).map((q) => ({
              text: q.text,
              inputId: q.id,
              canDeliver: () =>
                this.queue.includes(q) && !q.paused && !this.stopping && (!q.custom || this.active),
              ...(q.images?.length && { images: q.images }),
              ...(q.custom && {
                custom: q.custom,
                triggerTurn: q.triggerTurn === true,
                ...(this.activity && { run: this.activity.id }),
              }),
            })),
          ...(this.opts.slots && { slots: this.opts.slots }),
          ...(this.opts.compaction && { compaction: this.opts.compaction }),
          ...(this.opts.beforeIdle && { beforeIdle: this.opts.beforeIdle }),
          ...(this.opts.beforeCompaction && { beforeCompaction: this.opts.beforeCompaction }),
          ...(this.opts.onCompaction && { onCompaction: this.opts.onCompaction }),
          ...(manualCompaction !== undefined && { manualCompaction }),
          ...(manualCompactionAdmission && { manualCompactionAdmission }),
          ...(this.opts.onStream && { onStream: this.opts.onStream }),
          ...(this.opts.onRaw && { onRaw: this.opts.onRaw }),
          ...(this.opts.onRequest && { onRequest: this.opts.onRequest }),
          effort: () => this.opts.effort,
          ...(this.opts.agent && { agent: this.opts.agent }),
          ...(this.opts.facts && { facts: this.opts.facts }),
          ...(this.opts.planReminder !== undefined && { planReminder: this.opts.planReminder }),
          ...(this.opts.autoRetry === false && { autoRetry: false }),
          ...(this.opts.cacheWarming && {
            cacheWarmth: {
              dispatched: () => this.warmer.cancel("request in progress"),
              completed: (request) => this.warm(request),
            },
          }),
        }),
      () => {
        initialize?.();
        if (!automatic && manualCompaction === undefined) {
          this.discardStaleMessages();
          const nextTurn = this.queue.filter((item) => item.custom && item.nextTurn);
          for (const item of nextTurn) item.paused = false;
          this.appendPending(nextTurn);
        }
      },
      automatic,
      source,
    );
  }

  /** 用户本地操作不请求模型、不消费留言;取消、保存与退出等待复用普通运行周期。 */
  async runLocal(operation: (signal: AbortSignal) => Promise<void>): Promise<TurnOutcome> {
    this.ensureStorage();
    return this.runActivity("local", async (signal) => {
      await operation(signal);
      return signal.aborted ? "aborted" : "idle";
    });
  }

  private runActivity(
    purpose: ActivityReceipt["purpose"],
    operation: (signal: AbortSignal) => Promise<TurnOutcome>,
    initialize?: () => void,
    automatic = false,
    source: AgentRunSource = purpose === "branch-summary" ? "branch-summary" : "local",
  ): Promise<TurnOutcome> {
    if (this.activity) throw new Error("Work is running; wait or press Esc first");
    const log = this.opts.log;
    const controller = new AbortController();
    let resolveCompletion!: (outcome: TurnOutcome) => void;
    let rejectCompletion!: (error: unknown) => void;
    const completion = new Promise<TurnOutcome>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    const activity: NonNullable<Agent["activity"]> = {
      id: randomUUID(),
      source,
      purpose,
      phase: "working",
      controller,
      completion,
    };
    // 自动活动在任何初始化回调前已有错误归属;只有报告器自身故障交现宿主fatal。
    if (automatic)
      void completion.catch(() => {
        if (activity.reportFailure) throw activity.reportFailure;
      });
    this.activity = activity;
    let stopWatching: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    const pause = () => {
      for (const item of this.queue) item.paused = true;
    };
    const stopIfFull = () => {
      if (!log.recording?.full || controller.signal.aborted) return;
      pause();
      controller.abort(RECORDING_FULL);
      this.changed();
    };
    type Result = { ok: true; outcome: TurnOutcome } | { ok: false; error: unknown };
    let started = false;
    const notify = async (phase: AgentRunNotice["phase"], result?: Result) => {
      if (!this.opts.onRun) return;
      const signal = controller.signal;
      try {
        await waitForHook(
          () =>
            this.opts.onRun?.({
              phase,
              id: activity.id,
              source: activity.source,
              purpose,
              signal,
              ...(result && (result.ok ? { outcome: result.outcome } : { error: result.error })),
            }),
          signal,
        );
      } catch (error) {
        // 通知失败只记诊断,不重写已完成工作的结果或触发provider错误接续。
        try {
          log.append({
            type: "ext/event",
            at: now(),
            source: "agent",
            kind: "run/notification-error",
            payload: { phase, error: errorMessage(error) },
          });
        } catch {
          /* 保存失败仍由原checkpoint或宿主诊断负责。 */
        }
      }
    };
    const finish = async (initial: Result): Promise<void> => {
      let result = initial;
      let finalizationFailed = false;
      const fail = (error: unknown) => {
        result = result.ok
          ? { ok: false, error }
          : {
              ok: false,
              error: new AggregateError([result.error, error], "Activity and finalization failed"),
            };
        finalizationFailed = true;
      };
      // provider失败仍可接后继;先落不续跑的通知,防止它们挡住后方真正的工作。
      if (
        !result.ok &&
        activity.terminalFailure?.error === result.error &&
        !controller.signal.aborted
      ) {
        try {
          if (this.active && !this.storagePaused) {
            for (;;) {
              const batch = this.selectPending("turn");
              if (batch.length === 0 || batch.some((item) => !item.custom || item.triggerTurn))
                break;
              this.appendPending(batch);
              if (controller.signal.aborted) break;
            }
          }
        } catch (error) {
          fail(error);
        }
      }
      activity.phase = "finalizing";
      try {
        if (controller.signal.reason === RECORDING_FULL)
          log.append({
            type: "ext/event",
            at: now(),
            source: "recording",
            kind: "buffer/full",
            payload: { pendingBytes: log.recording?.pendingBytes },
          });
      } catch (error) {
        fail(error);
      }
      try {
        await log.checkpoint(undefined, "turn");
      } catch (error) {
        fail(error);
      }
      const completed = log.events;
      try {
        if (
          finalizationFailed ||
          controller.signal.aborted ||
          this.storagePaused ||
          !this.active ||
          (result.ok
            ? result.outcome !== "idle"
            : purpose !== "turn" || activity.terminalFailure?.error !== result.error)
        )
          this.pauseBackground();
      } catch (error) {
        fail(error);
        this.pauseBackground();
      }
      if (started) await notify("end", result);
      if (log.events !== completed) {
        try {
          await log.checkpoint(undefined, "turn");
        } catch (error) {
          fail(error);
        }
      }
      for (const release of [stopWatching, unsubscribe]) {
        try {
          release?.();
        } catch (error) {
          fail(error);
        }
      }
      const eligible = () => {
        if (
          finalizationFailed ||
          (result.ok
            ? result.outcome !== "idle" ||
              !this.queue.some(
                (item) => item.custom && item.triggerTurn && !item.paused && !item.nextTurn,
              )
            : purpose !== "turn" || activity.terminalFailure?.error !== result.error) ||
          controller.signal.aborted ||
          this.storagePaused
        )
          return false;
        try {
          return this.active;
        } catch (error) {
          fail(error);
          return false;
        }
      };
      if (!eligible()) pause();
      try {
        this.changed();
      } catch (error) {
        fail(error);
        pause();
      }
      if (automatic && !result.ok) {
        try {
          const returned: unknown = this.opts.onContinuationError(result.error);
          if (
            returned &&
            (typeof returned === "object" || typeof returned === "function") &&
            "then" in returned
          ) {
            // 已判定同步合同错误;只回收迟到拒绝,不等待错误的异步诊断。
            void Promise.resolve(returned).catch(() => {});
            throw new Error("onContinuationError must be synchronous");
          }
        } catch (error) {
          activity.reportFailure = new AggregateError(
            [result.error, error],
            "Continuation reporting failed",
          );
          result = { ok: false, error: activity.reportFailure };
          finalizationFailed = true;
          pause();
        }
      }
      const handingOff = eligible();
      if (purpose === "turn" && (!result.ok || result.outcome !== "idle") && !handingOff)
        this.pauseBackground();
      if (!handingOff) pause();
      const next = handingOff ? this.selectPending("turn") : [];
      if (purpose === "turn" && (!result.ok || result.outcome !== "idle") && next.length === 0)
        this.pauseBackground();
      // 旧completion先结算;无await或通知窗口暴露两活动之间的空闲状态。
      if (result.ok) resolveCompletion(result.outcome);
      else rejectCompletion(result.error);
      if (this.activity === activity) this.activity = undefined;
      // 接着还有留言要跑时,这次运行没有真正结束。
      if (purpose === "turn" && !next.length) this.warmer.onSettled();
      if (next.length) {
        this.backgroundPermission = "active";
        this.run(
          () => {
            this.changed();
            this.appendPending(next);
          },
          undefined,
          true,
          undefined,
          result.ok ? "extension" : "provider-continuation",
        );
      }
      this.backgroundChanged();
    };
    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready
      .then(async () => {
        if (automatic && !this.active) return "aborted" as const;
        started = true;
        await notify("start");
        return operation(controller.signal);
      })
      .then(
        (outcome) => finish({ ok: true, outcome }),
        (error) => finish({ ok: false, error }),
      );
    try {
      stopWatching = log.recording?.subscribe(stopIfFull);
      stopIfFull();
      unsubscribe = log.subscribe((event) => {
        if ((event.type !== "user/message" && event.type !== "custom/message") || !event.inputId)
          return;
        this.queue = this.queue.filter((item) => item.id !== event.inputId);
        this.changed();
      });
      if (automatic && !this.active) {
        controller.abort();
        rejectReady(new Error("Session is inactive; continuation was not started"));
      } else {
        initialize?.();
        resolveReady();
      }
    } catch (error) {
      rejectReady(error);
    }
    return completion;
  }

  /** 即时打断:interrupt 事件只给人看,模型看到的是打断的后果。 */
  interrupt(): void {
    this.pauseBackground();
    if (!this.running || this.activity?.controller.signal.aborted) return;
    for (const item of this.queue) item.paused = true;
    // 先提交取消状态,回调重入直接返回;通知或记录失败也不能撤销取消。
    this.activity?.controller.abort();
    this.changed();
    this.opts.log.append({ type: "session/interrupt", at: now() });
  }
}
