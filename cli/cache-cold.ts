// 冷缓存的两种读法,同一个事实:发请求之前按声明的缓存寿命推断“可能已过期”,请求之后按报告的缓存读取实测“没命中”。
// 都是从事件数组推出来的显示,不进请求、不追加事件、不存状态。门槛沿用 pi 1.6.0 的未命中提示。
import { costOf, type Price } from "../src/cost.js";
import { type AgentEvent, isConversationRequest, type Usage } from "../src/events.js";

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
function prefixReset(e: AgentEvent): boolean {
  return (
    e.type === "compaction" ||
    e.type === "context/edit" ||
    e.type === "context/drop" ||
    e.type === "context/select" ||
    e.type === "context/branch" ||
    e.type === "session/model" ||
    e.type === "tools/snapshot" ||
    e.type === "tools/replay" ||
    (e.type === "session/slot" && (e.slot === "tools" || e.slot === "toolPrompts"))
  );
}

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
  const { events } = opts;
  if (opts.ttlMs === undefined || opts.warming) return undefined;
  let lastUse: number | undefined;
  let usage: Usage | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as AgentEvent;
    if (prefixReset(e)) return undefined;
    if (e.type === "usage" && e.kind === "cache-warm" && lastUse === undefined)
      lastUse = time(e.at);
    if (e.type === "request" && isConversationRequest(e)) {
      // 最近一次正常请求还没返回或没有用量:不推断。
      usage = returned(events, i)?.usage;
      if (!usage) return undefined;
      const sent = time(e.at);
      if (sent === undefined) return undefined;
      lastUse = Math.max(lastUse ?? sent, sent);
      break;
    }
  }
  if (!usage || lastUse === undefined) return undefined;
  const idleMs = opts.now - lastUse;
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

export type CacheMiss = { tokens: number; cost?: number; idleMs?: number };

/**
 * 请求之后:本次是上一次正常请求的延伸(消息正文前缀不变,中间没有压缩、编辑、换模型或换工具),
 * 却只读到少量缓存。未命中 = min(上次输入, 本次输入) − 本次缓存读取。没有用量或供应商不报缓存读取时不判断。
 * keptPrefix 由调用方给出:界面在开这一步时已经比较过消息正文。
 */
export function cacheMissAt(
  events: readonly AgentEvent[],
  requestIndex: number,
  opts: { keptPrefix: boolean; price: Price | undefined },
): CacheMiss | undefined {
  if (!opts.keptPrefix) return undefined;
  const current = events[requestIndex];
  if (current?.type !== "request" || !isConversationRequest(current)) return undefined;
  let previous: number | undefined;
  let warmedAt: number | undefined;
  for (let i = requestIndex - 1; i >= 0; i--) {
    const e = events[i] as AgentEvent;
    if (prefixReset(e)) return undefined;
    if (e.type === "usage" && e.kind === "cache-warm" && warmedAt === undefined)
      warmedAt = time(e.at);
    if (e.type === "request" && isConversationRequest(e)) {
      previous = i;
      break;
    }
  }
  const before = previous === undefined ? undefined : events[previous];
  if (previous === undefined || before?.type !== "request" || before.model !== current.model)
    return undefined;
  const prior = returned(events, previous);
  const now = returned(events, requestIndex)?.usage;
  if (!prior?.usage || !now || now.cacheReadTokens === undefined) return undefined;
  const tokens = Math.min(prior.usage.inputTokens, now.inputTokens) - now.cacheReadTokens;
  if (tokens <= 0) return undefined;
  const cost = rereadCost(opts.price, tokens);
  if (!worth(tokens, cost)) return undefined;
  // 空闲从上一次返回(或之后的保活刷新)到本次发出。
  const end = Math.max(time(prior.at) ?? Number.NaN, warmedAt ?? Number.NEGATIVE_INFINITY);
  const sent = time(current.at);
  return {
    tokens,
    ...(cost !== undefined && { cost }),
    ...(Number.isFinite(end) && sent !== undefined && { idleMs: Math.max(0, sent - end) }),
  };
}

/** 空闲时长:秒、分、时,取最大的一级。 */
export function fmtIdle(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`;
}
