// 冷缓存的两种读法,同一个事实:发请求之前按声明的缓存寿命推断“可能已过期”,请求之后按报告的缓存读取实测“没命中”。
// 都是从事件数组推出来的显示,不进请求、不追加事件、不存状态。门槛沿用 pi 1.6.0 的未命中提示。
import { costOf, type Price } from "../src/cost.js";
import { type AgentEvent, isConversationRequest, type Usage } from "../src/events.js";
import { prefixBreak } from "./input-comparison.js";

/** 重读不到这么多 token、金额也不到 MIN_COST 时不提示。 */
export const COLD_CACHE_MIN_TOKENS = 20_000;
export const COLD_CACHE_MIN_COST = 0.1;

/** 下一次请求从头读这些 token 的价格:有缓存写入价按写入价,否则按输入价。 */
export function rereadCost(price: Price | undefined, tokens: number): number | undefined {
  if (!price) return undefined;
  const write = price.cacheWrite !== undefined && price.cacheWrite > 0;
  return costOf(
    { inputTokens: tokens, outputTokens: 0, ...(write && { cacheWriteTokens: tokens }) },
    price,
  );
}

const worth = (tokens: number, cost: number | undefined) =>
  tokens >= COLD_CACHE_MIN_TOKENS || (cost !== undefined && cost >= COLD_CACHE_MIN_COST);

/** 有意改变前缀的事实:之后的请求本来就要重读,不算缓存过期或未命中。 */
const prefixReset = (e: AgentEvent) => prefixBreak(e) !== undefined;

const time = (at: string) => {
  const t = Date.parse(at);
  return Number.isFinite(t) ? t : undefined;
};

/** 这次请求返回的用量与时刻;还没返回时没有。 */
function returned(
  events: readonly AgentEvent[],
  index: number,
): { usage: Usage | undefined; at: string } | undefined {
  for (let i = index + 1; i < events.length; i++) {
    const e = events[i] as AgentEvent;
    if (e.type === "request/usage" && e.request === index) return { usage: e.usage, at: e.at };
  }
  return undefined;
}

/** 最近一次正常请求的用量,与它或之后保活刷新的时刻。之后有意改了前缀、还没返回或没有用量时没有。 */
function lastCached(events: readonly AgentEvent[]): { usage: Usage; at: number } | undefined {
  let warmed: number | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as AgentEvent;
    if (prefixReset(e)) return undefined;
    if (e.type === "usage" && e.kind === "cache-warm" && warmed === undefined) warmed = time(e.at);
    if (e.type === "request" && isConversationRequest(e)) {
      const usage = returned(events, i)?.usage;
      const sent = time(e.at);
      return usage && sent !== undefined
        ? { usage, at: Math.max(warmed ?? sent, sent) }
        : undefined;
    }
  }
  return undefined;
}

/**
 * 现在换模型,下一次请求要按新模型的价格从头读多少。
 * 缓存已经过期、供应商不报缓存,或之后已经有意改过前缀时没有:不换也要重读。
 */
export function switchReread(opts: {
  events: readonly AgentEvent[];
  now: number;
  /** 当前模型的缓存寿命;未知时不判断过期。 */
  ttlMs: number | undefined;
  /** 新模型的价格。 */
  price: Price | undefined;
}): { tokens: number; cost?: number } | undefined {
  const last = lastCached(opts.events);
  if (!last || (opts.ttlMs !== undefined && opts.now - last.at > opts.ttlMs)) return undefined;
  const { usage } = last;
  if (usage.cacheReadTokens === undefined && usage.cacheWriteTokens === undefined) return undefined;
  const tokens = usage.inputTokens + usage.outputTokens;
  const cost = rereadCost(opts.price, tokens);
  return worth(tokens, cost) ? { tokens, ...(cost !== undefined && { cost }) } : undefined;
}

export type ColdCacheHint = { tokens: number; cost?: number; idleMs: number };

/**
 * 发请求之前:最近一次有用量的正常请求(或之后的保活刷新)距今超过缓存寿命,
 * 下一次请求要从头读 输入 + 输出 这么多 token。寿命未知、保活在保、之后有意改了前缀、没有用量时都不提示。
 * 计时从请求发出时刻算:缓存按读取时刻续期,发出时刻比回答结束更接近那一刻。
 */
export function coldCacheHint(opts: {
  events: readonly AgentEvent[];
  now: number;
  ttlMs: number | undefined;
  price: Price | undefined;
  /** 保活正排着或正在刷新时缓存是温的。 */
  warming: boolean;
}): ColdCacheHint | undefined {
  if (opts.ttlMs === undefined || opts.warming) return undefined;
  const last = lastCached(opts.events);
  if (!last) return undefined;
  const { usage } = last;
  const idleMs = opts.now - last.at;
  if (idleMs <= opts.ttlMs) return undefined;
  const tokens = usage.inputTokens + usage.outputTokens;
  const cost = rereadCost(opts.price, tokens);
  if (!worth(tokens, cost)) return undefined;
  return { tokens, ...(cost !== undefined && { cost }), idleMs };
}

/** 提示会变化的下一刻:最近一次使用 + 寿命。之后不再变化,直到新请求发出。 */
export function coldCacheExpiry(
  events: readonly AgentEvent[],
  ttlMs: number | undefined,
): number | undefined {
  if (ttlMs === undefined) return undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as AgentEvent;
    if (prefixReset(e)) return undefined;
    if (e.type === "usage" && e.kind === "cache-warm") {
      const t = time(e.at);
      return t === undefined ? undefined : t + ttlMs;
    }
    if (e.type === "request" && isConversationRequest(e)) {
      const t = time(e.at);
      return t === undefined ? undefined : t + ttlMs;
    }
  }
  return undefined;
}

/** 供应商报的命中率;没报缓存读取或输入为零时未知。 */
export function hitRate(u: Usage | undefined): number | undefined {
  return u?.cacheReadTokens !== undefined && u.inputTokens > 0
    ? u.cacheReadTokens / u.inputTokens
    : undefined;
}

/** 一次大的未命中:命中率掉到上一次正常请求的一半以下。状态栏与 /inspect usage 共用这个门槛。 */
export function sharpCacheDrop(previous: Usage | undefined, current: Usage | undefined): boolean {
  const before = hitRate(previous);
  const now = hitRate(current);
  return before !== undefined && now !== undefined && now < before / 2;
}

/**
 * 一次请求读到的缓存少的原因,从日志推出,不猜:
 * changed:与上一次正常请求之间有意改了前缀(压缩、编辑、换模型、换工具……),或消息正文前缀没保住;
 * expired:前缀没变,但离上一次使用超过了声明的缓存寿命;
 * provider:前缀没变、也没过期,供应商仍报了未命中,不归到 Clarook 的改动上;
 * unknown:没有上一次正常请求可比,或调用方给不出正文前缀的比较结果。
 */
export type MissCause =
  | { kind: "changed"; breaks: string[]; at?: number }
  | { kind: "expired"; idleMs: number }
  | { kind: "provider"; idleMs?: number }
  | { kind: "unknown" };

/**
 * 状态栏、/inspect usage 与对话里的 Cache miss 行共用的原因。prefix 是消息正文前缀的比较结果
 * (界面开这一步时已经比较过;检视器按请求比较);at 是第一条变了的消息,从 1 数。
 */
export function missCause(
  events: readonly AgentEvent[],
  requestIndex: number,
  opts: { prefix: { kept: boolean; at?: number } | undefined; ttlMs: number | undefined },
): MissCause {
  const current = events[requestIndex];
  if (current?.type !== "request" || !isConversationRequest(current)) return { kind: "unknown" };
  let previous: number | undefined;
  let warmedAt: number | undefined;
  const breaks = new Set<string>();
  for (let i = requestIndex - 1; i >= 0; i--) {
    const e = events[i] as AgentEvent;
    const reason = prefixBreak(e);
    if (reason) breaks.add(reason);
    if (e.type === "usage" && e.kind === "cache-warm" && warmedAt === undefined)
      warmedAt = time(e.at);
    if (e.type === "request" && isConversationRequest(e)) {
      previous = i;
      break;
    }
  }
  const before = previous === undefined ? undefined : events[previous];
  if (previous === undefined || before?.type !== "request") return { kind: "unknown" };
  // 没有切换事件也可能换了实际模型(路由);缓存按模型分开。
  if (before.model !== current.model) breaks.add("model changed");
  // 有意的改动在前,按发生顺序;事件是倒着收的。
  if (breaks.size) return { kind: "changed", breaks: [...breaks].reverse() };
  if (!opts.prefix) return { kind: "unknown" };
  if (!opts.prefix.kept)
    return {
      kind: "changed",
      breaks: [],
      ...(opts.prefix.at !== undefined && { at: opts.prefix.at }),
    };
  // 空闲从上一次返回(或之后的保活刷新)到本次发出。
  const end = Math.max(
    time(returned(events, previous)?.at ?? "") ?? Number.NaN,
    warmedAt ?? Number.NEGATIVE_INFINITY,
  );
  const sent = time(current.at);
  const idleMs = Number.isFinite(end) && sent !== undefined ? Math.max(0, sent - end) : undefined;
  if (idleMs !== undefined && opts.ttlMs !== undefined && idleMs > opts.ttlMs)
    return { kind: "expired", idleMs };
  return { kind: "provider", ...(idleMs !== undefined && { idleMs }) };
}

/** 原因的短句:状态栏与 /inspect usage 原样用,Cache miss 行取同一句。 */
export function missCauseText(cause: MissCause): string {
  switch (cause.kind) {
    case "changed":
      return cause.breaks.length
        ? cause.breaks.join(", ")
        : `prefix changed${cause.at !== undefined ? ` at message ${cause.at}` : ""}`;
    case "expired":
      return `cache expired, idle ${fmtIdle(cause.idleMs)}`;
    case "provider":
      return "provider miss, prefix kept";
    case "unknown":
      return "cause unknown";
  }
}

/** 命中率低于它才叫未命中;一半以上只是部分没读到。对话里的缓存说明共用。 */
export const LOW_HIT_RATE = 0.5;

/** rate 是本次的命中率,与状态栏的 last cache 同一个数。 */
export type CacheMiss = {
  tokens: number;
  rate: number;
  cost?: number;
  idleMs?: number;
  cause: MissCause;
};

/**
 * 请求之后:本次是上一次正常请求的延伸(原因是 provider 或 expired:消息正文前缀不变,中间没有压缩、编辑、换模型或换工具),
 * 却只读到少量缓存。未命中 = min(上次输入, 本次输入) − 本次缓存读取。没有用量或供应商不报缓存读取时不判断。
 * keptPrefix 由调用方给出:界面在开这一步时已经比较过消息正文。
 */
export function cacheMissAt(
  events: readonly AgentEvent[],
  requestIndex: number,
  opts: { keptPrefix: boolean; price: Price | undefined; ttlMs?: number | undefined },
): CacheMiss | undefined {
  const cause = missCause(events, requestIndex, {
    prefix: { kept: opts.keptPrefix },
    ttlMs: opts.ttlMs,
  });
  if (cause.kind !== "provider" && cause.kind !== "expired") return undefined;
  let previous = requestIndex - 1;
  while (previous >= 0) {
    const e = events[previous] as AgentEvent;
    if (e.type === "request" && isConversationRequest(e)) break;
    previous--;
  }
  const prior = returned(events, previous)?.usage;
  const now = returned(events, requestIndex)?.usage;
  if (!prior || !now || now.cacheReadTokens === undefined) return undefined;
  const tokens = Math.min(prior.inputTokens, now.inputTokens) - now.cacheReadTokens;
  if (tokens <= 0) return undefined;
  const cost = rereadCost(opts.price, tokens);
  if (!worth(tokens, cost)) return undefined;
  return {
    tokens,
    rate: hitRate(now) ?? 0,
    ...(cost !== undefined && { cost }),
    ...(cause.idleMs !== undefined && { idleMs: cause.idleMs }),
    cause,
  };
}

/** 空闲时长:秒、分、时,取最大的一级。 */
export function fmtIdle(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
}
