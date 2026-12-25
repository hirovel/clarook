// 提示缓存保活:在缓存条目过期前按原样重发上一次会话请求,输出上限 1 token。
// 这是主动发起的付费请求,所以每次发送前都估算是否划算,并有固定的时限。策略常数与算式见 docs/architecture.html。
//
// 一个条目对应一次 keep():睡到刷新时刻、判断、发送,再睡。停下的理由集中在 obstacle(),每次醒来和每次等待之后都问它。
import { costOf, type Price } from "./cost.js";
import type { Usage } from "./events.js";

const MINUTE = 60_000;
/** 自真实请求起最多保多久。空闲时用户回来的可能随时间变小,时限更短。 */
const LIMITS = {
  streaming: { ms: 60 * MINUTE, reason: "one-hour safety limit reached" },
  idle: { ms: 30 * MINUTE, reason: "30-minute idle safety limit reached" },
} as const;
/** 条目过期前有真实请求到来的概率:运行中几乎必然;空闲的 0.15 是参考实现公布的实测值。 */
const CONTINUATION = { streaming: 1, idle: 0.15 } as const;
/** 预期节省不到这个数(美元)就不发。 */
const MINIMUM_SAVINGS = 0.05;
/** 刷新时刻离过期至少留这么多毫秒。 */
const MARGIN_MS = 10_000;

export type CacheWarmingMode = "off" | "streaming" | "idle";
export type CacheWarmingAction = "warm" | "stop";
/** streaming:发出请求的那次运行还没结束;idle:运行已结束,等用户下一条消息。 */
export type CacheWarmingPhase = keyof typeof LIMITS;

export interface CacheWarmingDecision {
  phase: CacheWarmingPhase;
  action: CacheWarmingAction;
  /** 刷新一次的花费:整段提示按缓存读取价,加 1 个输出 token。 */
  warmCost: number;
  /** 条目丢失后,下一次真实请求多付的部分。 */
  missCost: number;
  continuationProbability: number;
  /** continuationProbability × missCost − warmCost。 */
  expectedSavings: number;
  /** 提示大小或价格未知时为 false。 */
  economicsAvailable: boolean;
}

/** 写下条目之后隔多久刷新:存活期的九成。存活期短到留不出余量时没有可用时刻。 */
export function warmDelayMs(ttlMs: number): number | undefined {
  const latest = ttlMs - MARGIN_MS;
  return latest > 0 ? Math.max(1, Math.floor(Math.min(latest, ttlMs * 0.9))) : undefined;
}

/** 刷新一段 promptTokens 大小的提示在 phase 下是否划算。 */
export function evaluateWarming(
  price: Price | undefined,
  promptTokens: number,
  phase: CacheWarmingPhase,
): CacheWarmingDecision {
  const bill = (usage: Partial<Usage>) =>
    price ? costOf({ inputTokens: promptTokens, outputTokens: 0, ...usage }, price) : 0;
  const read = bill({ cacheReadTokens: promptTokens });
  // 有缓存写入单价的供应商,未命中的整段按写入价计;否则按普通输入价。
  const full = bill(price?.cacheWrite ? { cacheWriteTokens: promptTokens } : {});
  const warmCost = bill({ cacheReadTokens: promptTokens, outputTokens: 1 });
  const missCost = Math.max(0, full - read);
  const continuationProbability = CONTINUATION[phase];
  const expectedSavings = continuationProbability * missCost - warmCost;
  return {
    phase,
    action: expectedSavings < MINIMUM_SAVINGS ? "stop" : "warm",
    warmCost,
    missCost,
    continuationProbability,
    expectedSavings,
    economicsAvailable: read > 0 || full > 0,
  };
}

/** 要保活的那次请求。send 按原样重发并返回用量;isCurrent 说明上下文是否仍是它的延伸。 */
export interface WarmRequest {
  model: string;
  provider?: string;
  /** 真实请求的输入 token 数(含缓存读写)。 */
  promptTokens: number;
  price?: Price;
  /** 缓存条目的存活期;没有声明就不保。 */
  ttlMs?: number;
  /** 换成 1 token 输出上限重发会不会改变缓存键。 */
  replayable: boolean;
  isCurrent(): boolean;
  send(signal: AbortSignal): Promise<Usage | undefined>;
}

export interface CacheWarmUsage {
  model: string;
  provider?: string;
  usage?: Usage;
  note?: string;
}

export interface CacheWarmingStatus {
  state: "inactive" | "scheduled" | "refreshing";
  /** 没有安排刷新的原因。 */
  reason?: string;
  nextWarmAt?: number;
  /** 待定的决定,或让保活停下的那次决定。 */
  decision?: CacheWarmingDecision;
  /** 扩展改写了决定。 */
  extensionOverride?: boolean;
}

type Timer = { clear(): void };

export interface CacheWarmerOptions {
  mode: () => CacheWarmingMode;
  /** 扩展改写决定;抛错时沿用原决定。 */
  decide?: (
    decision: CacheWarmingDecision,
  ) => CacheWarmingAction | undefined | Promise<CacheWarmingAction | undefined>;
  /** 每次成功刷新后记账。 */
  record: (entry: CacheWarmUsage) => void;
  now?: () => number;
  setTimer?: (run: () => void, delayMs: number) => Timer;
}

/** 正在保的条目。 */
interface Entry {
  request: WarmRequest;
  phase: CacheWarmingPhase;
  startedAt: number;
  nextWarmAt: number;
  /** 睡眠中的定时器;没有就是正在判断或发送。 */
  timer?: Timer | undefined;
  overridden: boolean;
  abort: AbortController;
}

const systemTimer = (run: () => void, delayMs: number): Timer => {
  const timer = setTimeout(run, delayMs);
  // 保活不该让进程活着:一次性模式结束时不等它。
  timer.unref?.();
  return { clear: () => clearTimeout(timer) };
};

/** 同一时刻只保一个条目:start 取代之前的,刷新不会延长固定时限。 */
export class CacheWarmer {
  private entry: Entry | undefined;
  /** 没有条目时对外报的状态。 */
  private halted: CacheWarmingStatus = { state: "inactive", reason: "waiting for first request" };

  constructor(private readonly opts: CacheWarmerOptions) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  get status(): CacheWarmingStatus {
    const entry = this.entry;
    if (!entry && this.opts.mode() !== "off") return this.halted;
    const reason = this.obstacle(entry);
    if (!entry || reason) return { state: "inactive", ...(reason && { reason }) };
    const decision = this.judge(entry);
    if (entry.timer && !decision.economicsAvailable)
      return { state: "inactive", reason: "cache economics unavailable" };
    return {
      state: entry.timer ? "scheduled" : "refreshing",
      nextWarmAt: entry.nextWarmAt,
      decision,
      extensionOverride: entry.overridden,
    };
  }

  /** 真实请求成功返回后调用:从现在起为它写下的条目计时。 */
  start(request: WarmRequest): void {
    const delayMs = request.ttlMs === undefined ? undefined : warmDelayMs(request.ttlMs);
    this.cancel(
      this.opts.mode() === "off"
        ? "cache warming disabled"
        : !request.replayable
          ? "request cannot be replayed safely"
          : "cache lifetime unavailable",
    );
    if (this.opts.mode() === "off" || !request.replayable) return;
    if (request.ttlMs === undefined || delayMs === undefined) return;
    const startedAt = this.now();
    const entry: Entry = {
      request,
      phase: "streaming",
      startedAt,
      nextWarmAt: startedAt,
      overridden: false,
      abort: new AbortController(),
    };
    this.entry = entry;
    // 定时器会因休眠或事件循环阻塞而迟到;剩下的余量用掉一半还没醒,刷新多半已是全价写入。
    void this.keep(entry, delayMs, Math.floor((request.ttlMs - delayMs) / 2));
  }

  /** 发出请求的那次运行结束了。 */
  onSettled(): void {
    if (!this.entry) return;
    this.entry.phase = "idle";
    this.halt(this.obstacle(this.entry) ?? this.expired(this.entry));
  }

  onModeChanged(): void {
    if (this.entry) this.halt(this.barred(this.entry));
  }

  /** 新的真实请求即将发出,或会话结束:旧条目不再需要保。 */
  cancel(reason = "inactive"): void {
    this.halt(reason);
  }

  /** 有理由才停:放下条目,记住为什么。 */
  private halt(reason: string | undefined, last?: Partial<CacheWarmingStatus>): void {
    if (reason === undefined) return;
    const entry = this.entry;
    this.entry = undefined;
    this.halted = { state: "inactive", reason, ...last };
    entry?.timer?.clear();
    entry?.abort.abort();
  }

  /** 设置不允许再保的理由。 */
  private barred(entry: Entry | undefined): string | undefined {
    const mode = this.opts.mode();
    if (mode === "off") return "cache warming disabled";
    return mode === "streaming" && entry?.phase === "idle" ? "agent run settled" : undefined;
  }

  /** 此刻不该保这个条目的理由;没有就可以继续。 */
  private obstacle(entry: Entry | undefined): string | undefined {
    const reason = this.barred(entry);
    if (reason || !entry) return reason;
    try {
      if (entry.request.isCurrent()) return undefined;
    } catch {
      // 判断不了就不保:发一次付费请求要有把握,何况这里抛错没有人接。
    }
    return "conversation context changed";
  }

  private expired(entry: Entry): string | undefined {
    const limit = LIMITS[entry.phase];
    const next = Math.max(entry.nextWarmAt, this.now());
    return next > entry.startedAt + limit.ms ? limit.reason : undefined;
  }

  private judge({ request, phase }: Entry): CacheWarmingDecision {
    return evaluateWarming(request.price, request.promptTokens, phase);
  }

  private async keep(entry: Entry, delayMs: number, graceMs: number): Promise<void> {
    // 等待期间条目可能被换掉或变得不该保;被换掉的不碰现任的状态。
    const alive = (): boolean => {
      if (this.entry === entry) this.halt(this.obstacle(entry));
      return this.entry === entry;
    };
    const onTime = (): boolean => {
      if (alive() && this.now() > entry.nextWarmAt + graceMs)
        this.halt("cache refresh deadline missed");
      return this.entry === entry;
    };
    while (alive()) {
      entry.overridden = false;
      entry.nextWarmAt = this.now() + delayMs;
      this.halt(this.expired(entry));
      if (this.entry !== entry) return;
      await new Promise<void>((wake) => {
        entry.timer = (this.opts.setTimer ?? systemTimer)(wake, delayMs);
      });
      entry.timer = undefined;
      if (!onTime()) return;

      const decision = this.judge(entry);
      const action = await this.consult(decision);
      if (!onTime()) return;
      entry.overridden = action !== decision.action;
      if (action === "stop") {
        const why = decision.economicsAvailable
          ? "expected savings below threshold"
          : "cache economics unavailable";
        this.halt(entry.overridden ? "stopped by extension" : why, {
          decision,
          extensionOverride: entry.overridden,
        });
        return;
      }
      await this.refresh(entry);
    }
  }

  private async consult(decision: CacheWarmingDecision): Promise<CacheWarmingAction> {
    try {
      return (await this.opts.decide?.(decision)) ?? decision.action;
    } catch {
      return decision.action;
    }
  }

  private async refresh(entry: Entry): Promise<void> {
    const { model, provider } = entry.request;
    try {
      const usage = await entry.request.send(entry.abort.signal);
      if (this.entry !== entry) return;
      this.opts.record({
        model,
        ...(provider && { provider }),
        ...(usage && { usage }),
        ...(entry.overridden && { note: "extension override" }),
      });
    } catch {
      // 保活尽力而为:失败不影响正在进行的工作,也不重试,等下一个刷新时刻。
    }
  }
}

const dollars = (value: number) => `${value < 0 ? "-" : ""}$${Math.abs(value).toFixed(3)}`;

function countdown(ms: number): string {
  const total = Math.ceil(ms / 1000);
  const units = { h: Math.floor(total / 3600), m: Math.floor(total / 60) % 60, s: total % 60 };
  return Object.entries(units)
    .flatMap(([unit, count]) => (count ? `${count}${unit}` : []))
    .join(" ");
}

/** 决定的依据,一句话。 */
function grounds(decision: CacheWarmingDecision, overridden: boolean): string {
  const chance = `${Math.round(decision.continuationProbability * 100)}% continuation probability`;
  const running = decision.phase === "streaming" ? " while agent is running" : "";
  const compared = decision.action === "warm" ? ">=" : "<";
  const economics = decision.economicsAvailable
    ? `${chance}${running}, expected savings ${dollars(decision.expectedSavings)} ${compared} ${dollars(MINIMUM_SAVINGS)}`
    : "cache economics unavailable";
  return overridden ? `extension override, ${economics}` : `${economics} -> ${decision.action}`;
}

/** 给人看的一行状态:下一次决定在何时、依据是什么。 */
export function formatCacheWarmingStatus(status: CacheWarmingStatus, now = Date.now()): string {
  const { state, decision, extensionOverride = false } = status;
  const idle = state === "inactive";
  if (!decision || (idle && !decision.economicsAvailable && !extensionOverride))
    return `Inactive (${status.reason ?? "unknown reason"})`;
  const left = (status.nextWarmAt ?? now) - now;
  const what = idle
    ? "Stopped"
    : state === "refreshing"
      ? "Warming cache"
      : left > 0
        ? `Decision in ${countdown(left)}`
        : "Decision now";
  return `${what} (${grounds(decision, extensionOverride)})`;
}
