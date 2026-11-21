// 提示缓存保活:在缓存条目过期前按原样重发上一次会话请求,输出上限 1 token。
// 这是主动发起的付费请求,所以每次发送前都估算是否划算,并有固定的时限。策略常数与算式见 docs/architecture.html。
import { costOf, type Price } from "./cost.js";
import type { Usage } from "./events.js";

export type CacheWarmingMode = "off" | "streaming" | "idle";
export type CacheWarmingAction = "warm" | "stop";
/** streaming:发出请求的那次运行还没结束;idle:运行已结束,等用户下一条消息。 */
export type CacheWarmingPhase = "streaming" | "idle";

export type CacheWarmingDecision = {
  phase: CacheWarmingPhase;
  /** 这次刷新的花费:整段提示按缓存读取价,加 1 个输出 token。 */
  warmCost: number;
  /** 条目丢失后,下一次真实请求多付的部分。 */
  missCost: number;
  /** 条目过期前真实请求到来的估计概率。 */
  continuationProbability: number;
  /** continuationProbability × missCost − warmCost。 */
  expectedSavings: number;
  /** 提示大小或价格未知时为 false。 */
  economicsAvailable: boolean;
  action: CacheWarmingAction;
};

/** 运行中的保活自真实请求起最多持续一小时。 */
export const WARM_MAX_AGE_MS = 60 * 60_000;
/** 空闲时的续用估计随时间变差,时限更短。 */
export const WARM_MAX_IDLE_AGE_MS = 30 * 60_000;
/** 预期节省不到这个数(美元)就不发。 */
export const WARM_MINIMUM_SAVINGS = 0.05;
/** 空闲时条目过期前有真实请求到来的概率,取自参考实现的实测常数。 */
export const WARM_IDLE_CONTINUATION = 0.15;

/** 在存活期的 90% 处刷新,且至少留 10 秒余量;存活期太短则没有可用时刻。 */
export function warmDelayMs(ttlMs: number): number | undefined {
  if (ttlMs <= 10_000) return undefined;
  return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}

const usageOf = (tokens: Partial<Usage>): Usage => ({ inputTokens: 0, outputTokens: 0, ...tokens });

/** 刷新一个 promptTokens 大小的提示在 phase 下是否划算。 */
export function evaluateWarming(
  price: Price | undefined,
  promptTokens: number,
  phase: CacheWarmingPhase,
): CacheWarmingDecision {
  const priced = price ?? { input: 0, output: 0 };
  const hit = costOf(usageOf({ inputTokens: promptTokens, cacheReadTokens: promptTokens }), priced);
  // 有缓存写入单价的供应商,未命中的整段按写入价计;否则按普通输入价。
  const miss = costOf(
    usageOf({
      inputTokens: promptTokens,
      ...(priced.cacheWrite !== undefined &&
        priced.cacheWrite > 0 && { cacheWriteTokens: promptTokens }),
    }),
    priced,
  );
  const warmCost = costOf(
    usageOf({ inputTokens: promptTokens, cacheReadTokens: promptTokens, outputTokens: 1 }),
    priced,
  );
  const missCost = Math.max(0, miss - hit);
  const continuationProbability = phase === "idle" ? WARM_IDLE_CONTINUATION : 1;
  const expectedSavings = continuationProbability * missCost - warmCost;
  return {
    phase,
    warmCost,
    missCost,
    continuationProbability,
    expectedSavings,
    economicsAvailable: price !== undefined && promptTokens > 0 && (hit > 0 || miss > 0),
    action: expectedSavings >= WARM_MINIMUM_SAVINGS ? "warm" : "stop",
  };
}

/** 要保活的那次请求。send 按原样重发并返回用量;isCurrent 说明上下文是否仍是它的延伸。 */
export type WarmRequest = {
  model: string;
  provider?: string;
  /** 缓存条目的存活期;没有声明就没有资格。 */
  ttlMs?: number;
  price?: Price;
  /** 换成 1 token 输出上限重发会不会改变缓存键。 */
  replayable: boolean;
  /** 真实请求的输入 token 数(含缓存读写)。 */
  promptTokens: number;
  send(signal: AbortSignal): Promise<Usage | undefined>;
  isCurrent(): boolean;
};

export type CacheWarmingStatus = {
  state: "inactive" | "scheduled" | "refreshing";
  /** 没有安排刷新的原因。 */
  reason?: string;
  nextWarmAt?: number;
  /** 待定的决定,或让保活停下的那次决定。 */
  decision?: CacheWarmingDecision;
  /** 扩展改写了决定。 */
  extensionOverride?: boolean;
};

export type CacheWarmUsage = {
  model: string;
  provider?: string;
  usage?: Usage;
  note?: string;
};

type Timer = { clear(): void };
type Run = WarmRequest & {
  ttlMs: number;
  delayMs: number;
  startedAt: number;
  phase: CacheWarmingPhase;
  nextWarmAt: number;
  /** 最晚发送时刻:留下原定余量的一半给定时器迟到与派发。 */
  deadlineAt: number;
  controller: AbortController;
  timer?: Timer | undefined;
  extensionOverride: boolean;
};

export type CacheWarmerOptions = {
  mode: () => CacheWarmingMode;
  /** 每次成功刷新后记账。 */
  record: (entry: CacheWarmUsage) => void;
  /** 扩展改写决定;抛错时沿用原决定。 */
  decide?: (
    decision: CacheWarmingDecision,
  ) => CacheWarmingAction | undefined | Promise<CacheWarmingAction | undefined>;
  now?: () => number;
  setTimer?: (run: () => void, delayMs: number) => Timer;
};

/** 同一时刻只保一个条目:start 取代之前的保活,刷新不会延长固定时限。 */
export class CacheWarmer {
  private run: Run | undefined;
  private inactive: CacheWarmingStatus = {
    state: "inactive",
    reason: "waiting for first request",
  };
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, delayMs: number) => Timer;

  constructor(private readonly opts: CacheWarmerOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimer =
      opts.setTimer ??
      ((run, delayMs) => {
        const timer = setTimeout(run, delayMs);
        // 保活不该让进程活着:一次性模式结束时不等它。
        timer.unref?.();
        return { clear: () => clearTimeout(timer) };
      });
  }

  get status(): CacheWarmingStatus {
    if (this.opts.mode() === "off") return { state: "inactive", reason: "cache warming disabled" };
    const run = this.run;
    if (!run) return this.inactive;
    if (!run.isCurrent()) return { state: "inactive", reason: "conversation context changed" };
    const decision = evaluateWarming(run.price, run.promptTokens, run.phase);
    const refreshing = run.timer === undefined;
    if (!decision.economicsAvailable && !refreshing)
      return { state: "inactive", reason: "cache economics unavailable" };
    return {
      state: refreshing ? "refreshing" : "scheduled",
      nextWarmAt: run.nextWarmAt,
      decision,
      extensionOverride: run.extensionOverride,
    };
  }

  /** 真实请求成功返回后调用:从现在起为它写下的条目计时。 */
  start(request: WarmRequest): void {
    this.clear();
    if (this.opts.mode() === "off") {
      this.stop("cache warming disabled");
      return;
    }
    if (!request.replayable) {
      this.stop("request cannot be replayed safely");
      return;
    }
    const delayMs = request.ttlMs === undefined ? undefined : warmDelayMs(request.ttlMs);
    if (request.ttlMs === undefined || delayMs === undefined) {
      this.stop("cache lifetime unavailable");
      return;
    }
    this.run = {
      ...request,
      ttlMs: request.ttlMs,
      delayMs,
      startedAt: this.now(),
      phase: "streaming",
      nextWarmAt: 0,
      deadlineAt: 0,
      controller: new AbortController(),
      extensionOverride: false,
    };
    this.schedule(this.run);
  }

  /** 发出请求的那次运行结束了。 */
  onSettled(): void {
    const run = this.run;
    if (!run) return;
    if (this.opts.mode() === "streaming") {
      this.stop("agent run settled");
      return;
    }
    run.phase = "idle";
    const limit = run.startedAt + WARM_MAX_IDLE_AGE_MS;
    if (run.nextWarmAt > limit || this.now() >= limit)
      this.stop("30-minute idle safety limit reached");
  }

  onModeChanged(): void {
    const run = this.run;
    const reason = run && this.modeStop(run);
    if (reason) this.stop(reason);
  }

  /** 新的真实请求即将发出,或会话结束:旧条目不再需要保。 */
  cancel(reason = "inactive"): void {
    this.stop(reason);
  }

  private clear(): void {
    const run = this.run;
    if (!run) return;
    this.run = undefined;
    run.timer?.clear();
    run.controller.abort();
  }

  private stop(
    reason: string,
    stopped?: Pick<CacheWarmingStatus, "decision" | "extensionOverride">,
  ): void {
    this.clear();
    this.inactive = { state: "inactive", reason, ...stopped };
  }

  private schedule(run: Run): void {
    run.extensionOverride = false;
    run.nextWarmAt = this.now() + run.delayMs;
    // 定时器可能因休眠或事件循环阻塞而迟到;迟到的刷新多半是全价写入,不是续期。
    run.deadlineAt = run.nextWarmAt + Math.floor((run.ttlMs - run.delayMs) / 2);
    const limit = run.startedAt + (run.phase === "idle" ? WARM_MAX_IDLE_AGE_MS : WARM_MAX_AGE_MS);
    if (run.nextWarmAt > limit || this.now() >= limit) {
      this.stop(
        run.phase === "idle"
          ? "30-minute idle safety limit reached"
          : "one-hour safety limit reached",
      );
      return;
    }
    run.timer = this.setTimer(
      () => void this.refresh(run),
      Math.max(0, run.nextWarmAt - this.now()),
    );
  }

  private async refresh(run: Run): Promise<void> {
    run.timer = undefined;
    if (!this.valid(run) || this.late(run)) return;
    const decision = evaluateWarming(run.price, run.promptTokens, run.phase);
    let action = decision.action;
    try {
      action = (await this.opts.decide?.(decision)) ?? action;
    } catch {
      // 扩展出错时沿用原决定。
    }
    if (!this.valid(run) || this.late(run)) return;
    const extensionOverride = action !== decision.action;
    if (action === "stop") {
      this.stop(
        extensionOverride
          ? "stopped by extension"
          : decision.economicsAvailable
            ? "expected savings below threshold"
            : "cache economics unavailable",
        { decision, extensionOverride },
      );
      return;
    }
    run.extensionOverride = extensionOverride;
    try {
      const usage = await run.send(run.controller.signal);
      if (this.run !== run) return;
      this.opts.record({
        model: run.model,
        ...(run.provider && { provider: run.provider }),
        ...(usage && { usage }),
        ...(extensionOverride && { note: "extension override" }),
      });
    } catch {
      // 保活尽力而为,失败不影响正在进行的工作,也不重试。
    }
    if (this.run === run && this.valid(run)) this.schedule(run);
  }

  private late(run: Run): boolean {
    if (this.now() <= run.deadlineAt) return false;
    this.stop("cache refresh deadline missed");
    return true;
  }

  private valid(run: Run): boolean {
    if (this.run !== run) return false;
    const reason =
      this.modeStop(run) ?? (run.isCurrent() ? undefined : "conversation context changed");
    if (!reason) return true;
    this.stop(reason);
    return false;
  }

  private modeStop(run: Run): string | undefined {
    const mode = this.opts.mode();
    if (mode === "off") return "cache warming disabled";
    if (mode === "streaming" && run.phase === "idle") return "agent run settled";
    return undefined;
  }
}

const dollars = (value: number) =>
  value < 0 ? `-$${Math.abs(value).toFixed(3)}` : `$${value.toFixed(3)}`;

/** 给人看的一行状态:下一次决定在何时、依据是什么。 */
export function formatCacheWarmingStatus(status: CacheWarmingStatus, now = Date.now()): string {
  const decision = status.decision;
  if (
    !decision ||
    (status.state === "inactive" && !decision.economicsAvailable && !status.extensionOverride)
  )
    return `Inactive (${status.reason ?? "unknown reason"})`;
  const probability = Math.round(decision.continuationProbability * 100);
  const economics = decision.economicsAvailable
    ? `${probability}% continuation probability${decision.phase === "streaming" ? " while agent is running" : ""}, expected savings ${dollars(decision.expectedSavings)} ${decision.action === "warm" ? ">=" : "<"} ${dollars(WARM_MINIMUM_SAVINGS)}`
    : "cache economics unavailable";
  const details = status.extensionOverride
    ? `extension override, ${economics}`
    : `${economics} -> ${decision.action}`;
  if (status.state === "inactive") return `Stopped (${details})`;
  if (status.state === "refreshing") return `Warming cache (${details})`;
  const seconds = status.nextWarmAt === undefined ? 0 : Math.ceil((status.nextWarmAt - now) / 1000);
  if (seconds <= 0) return `Decision now (${details})`;
  const parts = [
    ...(seconds >= 3600 ? [`${Math.floor(seconds / 3600)}h`] : []),
    ...(seconds % 3600 >= 60 ? [`${Math.floor((seconds % 3600) / 60)}m`] : []),
    ...(seconds % 60 > 0 ? [`${seconds % 60}s`] : []),
  ];
  return `Decision in ${parts.join(" ")} (${details})`;
}
