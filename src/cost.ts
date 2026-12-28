// 费用与用量汇总:聊天用目录单价,固定原生操作按供应商该操作费率。
import type { AgentEvent, ModelOperation, Usage } from "./events.js";

export type Price = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
};

/**
 * 一次请求的费用(美元)。input 计价时扣掉缓存命中与缓存写入的部分,那两部分各按自己的单价算;
 * 没给缓存单价就按 input 单价算(不少家不区分)。一小时保留的写入按 input 单价的两倍算。
 */
export function costOf(u: Usage, price: Price): number {
  const read = u.cacheReadTokens ?? 0;
  const write = u.cacheWriteTokens ?? 0;
  const longWrite = Math.min(write, u.cacheWrite1hTokens ?? 0);
  const plain = Math.max(0, u.inputTokens - read - write);
  const per = 1_000_000;
  return (
    (plain * price.input +
      read * (price.cacheRead ?? price.input) +
      (write - longWrite) * (price.cacheWrite ?? price.input) +
      longWrite * price.input * 2 +
      u.outputTokens * price.output) /
    per
  );
}

/** 官方 Decisions 端点的固定模型名;它的价目不在模型目录里,就是下面这张表。 */
export const DECISIONS_MODEL = "gpt-6-luna";

/** OpenAI 官方全球 Decisions Standard 基础估价,2026-11-17 核对。 */
function decisionsPrice(inputTokens: number): Price {
  const factor = inputTokens > 272_000 ? 2 : 1;
  return { input: 0.1 * factor, cacheRead: 0.01 * factor, cacheWrite: 0.125 * factor, output: 0 };
}

export type UsageTotals = {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** 全部用量与价格齐全时的累计估算。 */
  cost?: number;
  /** 已知且有价格部分的小计;缺失部分不估算。 */
  knownCost?: number;
  costStatus: "estimated" | "pending" | "missing usage" | "missing price" | "no usage";
  /** 有请求正常返回却不带用量(失败或被打断的请求不算)。花费上限据此判断估算不出来。 */
  unreported?: true;
  /** 有用量却查不到价格;costStatus 只报优先的一种缺失,这里单独给出。 */
  unpriced?: true;
  /** 用量缺口只来自没有返回事实就结束的请求(失败、被打断、进程中途退出),价格齐全:屏幕读数给已知小计。 */
  endedOnly?: true;
  /** 至少一次用量带了缓存读取;没有时命中率未知,不当作 0%。 */
  cacheReported?: true;
};

/** 一笔入账:哪次请求(没有请求引用的独立记录缺省)、按哪个模型计价、用量与估价;缺用量或缺价格时对应字段缺省。 */
export type UsageEntry = {
  request?: number;
  model: string | undefined;
  usage?: Usage;
  cost?: number;
};

/**
 * 会话累计的增量形态:界面每收到一条事件喂一次,状态栏读 totals() 是 O(1)。
 * 返回事实按原请求结算;无请求引用的独立消息及只有合计的摘要仍按其已有证据累计。
 */
export class UsageAccumulator {
  private readonly t: Omit<UsageTotals, "cost" | "costStatus"> = {
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  private cost = 0;
  private priced = false;
  private missingUsage = false;
  /** 缺用量却对不上任何一个请求:不能当作“只是请求没返回”。 */
  private unexplained = false;
  /** 正常返回却不带用量的请求;被打断(stopReason aborted)的不算,随后的回答把它移出。跨会话用量按请求读它。 */
  readonly unreported = new Set<number>();
  /** 没有返回事实就结束、至今未结算的请求;晚到的用量照常结算并把它移出。 */
  private readonly ended = new Set<number>();
  private unreportedLegacy = false;
  private missingPrice = false;
  private cacheReported = false;
  private index: number;
  private readonly requests = new Map<
    number,
    {
      model: string;
      reason: "compaction" | "ordinary" | ModelOperation;
      settled: boolean;
      price: Price | undefined;
      /** 官方 Decisions 分类:按回执里的输入量取它自己的价目档,不用 price。 */
      decisions?: true;
    }
  >();
  private readonly pending = new Set<number>();
  private readonly operations = new Set<number>();
  /** 旁问与进行中的请求并行:它的开始与失败不结束别人的等待。 */
  private readonly sides = new Set<number>();
  private settled = 0;
  private stopped = false;
  private summaryHasUsage = false;
  private summaryModel: string | undefined;
  private summaryActive = false;
  private model = "";

  /** 连续片段从原日志startIndex开始；整日志及普通增量流从0开始。onEntry 逐笔得到入账,与合计同一份计算。 */
  constructor(
    private readonly priceFor?: (model: string) => Price | undefined,
    startIndex = 0,
    private readonly onEntry?: (entry: UsageEntry) => void,
  ) {
    this.index = startIndex;
  }

  private finishSummary(): void {
    for (const index of this.pending) {
      if (this.requests.get(index)?.reason !== "compaction") continue;
      // 操作已结束不代表请求不会返回;保留身份,晚到用量仍按原请求结算。
      this.pending.delete(index);
    }
    this.summaryActive = false;
    this.summaryHasUsage = false;
    this.summaryModel = undefined;
  }

  private settle(index: number): void {
    const request = this.requests.get(index);
    if (!request || request.settled) return;
    this.pending.delete(index);
    this.operations.delete(index);
    this.ended.delete(index);
    request.settled = true;
    this.settled += 1;
  }

  private end(indexes: Iterable<number>): void {
    for (const index of indexes)
      if (this.requests.get(index)?.settled === false) this.ended.add(index);
  }

  private accumulate(
    u: Usage | undefined,
    price: Price | undefined,
    individual: boolean,
    source: Pick<UsageEntry, "request" | "model">,
    operation?: "generateImages",
  ): void {
    if (!u) {
      this.missingUsage = true;
      this.onEntry?.(source);
      return;
    }
    if (individual) this.t.requests += 1;
    this.t.inputTokens += u.inputTokens;
    this.t.outputTokens += u.outputTokens;
    this.t.cacheReadTokens += u.cacheReadTokens ?? 0;
    this.t.cacheWriteTokens += u.cacheWriteTokens ?? 0;
    if (u.cacheReadTokens !== undefined) this.cacheReported = true;
    // Flare 直连 PNG 标准费率，按已证实的输入与输出分量估价。
    const amount =
      operation === "generateImages"
        ? u.image &&
          (u.image.textInputTokens * 5 +
            u.image.imageInputTokens * 8 +
            u.image.imageOutputTokens * 30) /
            1_000_000
        : price && costOf(u, price);
    this.onEntry?.({ ...source, usage: u, ...(amount !== undefined && { cost: amount }) });
    if (amount === undefined) this.missingPrice = true;
    else {
      this.priced = true;
      this.cost += amount;
    }
  }

  add(e: AgentEvent): void {
    const index = this.index++;
    if (e.type === "session/start" || e.type === "session/model") this.model = e.model;
    if (e.type === "request") {
      const model = e.provider ? `${e.provider}/${e.model}` : e.model;
      if (this.stopped) {
        this.finishSummary();
        this.pending.clear();
        this.stopped = false;
      }
      // 上一个普通请求还在等就来了下一个:进程中途退出后续接,它不会再返回。
      if (e.reason !== "side" && e.reason !== "compaction") this.end(this.pending);
      if (e.reason === "side") {
        const price = this.priceFor?.(model);
        this.requests.set(index, {
          model,
          reason: "ordinary",
          settled: false,
          price: price && { ...price },
        });
        this.pending.add(index);
        this.sides.add(index);
        return;
      }
      if (e.reason === "compaction") {
        this.summaryModel = !this.summaryActive
          ? model
          : this.summaryModel === model
            ? model
            : undefined;
        this.summaryActive = true;
      } else {
        this.finishSummary();
        this.pending.clear();
      }
      const price = this.priceFor?.(model);
      this.requests.set(index, {
        model,
        reason: e.reason === "compaction" ? "compaction" : "ordinary",
        settled: false,
        // 同名登记可能在返回前调价;增量展示沿用请求开始时的估价,恢复仍用配置估算。
        price: price && { ...price },
      });
      this.pending.add(index);
      this.model = model;
      return;
    }
    if (e.type === "usage") {
      // 独立用量自成一笔:不占请求坐标,也不影响正在等待的请求。
      const model = e.provider ? `${e.provider}/${e.model}` : e.model;
      if (!e.usage) this.unexplained = true;
      this.accumulate(e.usage, this.priceFor?.(model), true, { model });
      return;
    }
    if (e.type === "model/operation") {
      const model = `${e.provider}/${e.model}`;
      // 官方 Decisions 只以这个固定模型名登记(cli/provider-registry.ts 的 openAIOperations);
      // 别家的分类器(聊天模型读下一个 token、决策端点)按该模型自己的价格。
      const decisions = e.operation === "classify" && e.model === DECISIONS_MODEL;
      const price = e.operation === "classify" && !decisions ? this.priceFor?.(model) : undefined;
      this.requests.set(index, {
        model,
        reason: e.operation,
        settled: false,
        price: price && { ...price },
        ...(decisions && { decisions: true as const }),
      });
      this.operations.add(index);
      return;
    }
    if (e.type === "model/operation-end") {
      this.operations.delete(e.request);
      // 失败或本地等待被打断的操作没有返回用量事实:与没返回就结束的请求同样对待,晚到的用量照常结算。
      if (e.status !== "success") {
        this.unreported.delete(e.request);
        this.end([e.request]);
      }
      return;
    }
    if (e.type === "request/usage") {
      // 固定引用防止晚到事实被算给最近请求,重复引用也不能重复计费。
      const request = this.requests.get(e.request);
      if (!request || request.settled) return;
      if (this.pending.has(e.request) && request.reason === "compaction")
        this.summaryHasUsage = true;
      this.settle(e.request);
      // 被打断的请求没有用量不算不报:主回合靠随后的 aborted 回答,旁问没有回答事件,靠这里的标记。
      if (!e.usage && !e.aborted) this.unreported.add(e.request);
      // Decisions 的计价独立于同名聊天模型,按已返回的完整输入决定长上下文档。
      const price =
        request.decisions && e.usage ? decisionsPrice(e.usage.inputTokens) : request.price;
      this.accumulate(
        e.usage,
        price,
        true,
        { request: e.request, model: request.model },
        request.reason === "generateImages" ? request.reason : undefined,
      );
      return;
    }
    if (e.type === "compaction") {
      if (!this.summaryHasUsage && e.usage) {
        const model = this.summaryActive ? this.summaryModel : this.model;
        const price = model === undefined ? undefined : this.priceFor?.(model);
        this.accumulate(e.usage, price, false, { model });
        for (const index of this.pending)
          if (this.requests.get(index)?.reason === "compaction") this.settle(index);
      }
      this.finishSummary();
      return;
    }
    if (e.type === "assistant/message") {
      this.finishSummary();
      if (e.request !== undefined) {
        const request = this.requests.get(e.request);
        if (request?.reason !== "ordinary") {
          this.missingUsage = true;
          this.unexplained = true;
        }
        if (e.stopReason === "aborted") {
          this.unreported.delete(e.request);
          this.end([e.request]);
        } else this.ended.delete(e.request);
        this.pending.delete(e.request);
      } else {
        if (!e.usage) this.unreportedLegacy = true;
        let model = this.model;
        for (const index of this.pending) {
          model = this.requests.get(index)?.model ?? model;
          this.settle(index);
        }
        this.accumulate(e.usage, this.priceFor?.(model), true, { model });
      }
      return;
    }
    if (e.type === "request/error" && e.request !== undefined && this.sides.has(e.request)) {
      // 失败的旁问不再等待;没有用量照常记为缺用量。
      this.end([e.request]);
      this.pending.delete(e.request);
      return;
    }
    if (e.type === "request/error" || e.type === "session/interrupt" || e.type === "session/exit") {
      // 宿主先写打断,适配器随后才返回usage;这里只结束等待展示,保留请求身份供结算。
      this.end(e.type === "request/error" && e.request !== undefined ? [e.request] : this.pending);
      this.stopped = true;
      return;
    }
    if (e.type === "decision" && e.slot === "compaction") {
      this.finishSummary();
    }
  }

  totals(): UsageTotals {
    const costStatus: UsageTotals["costStatus"] =
      (this.pending.size > 0 && !this.stopped) || this.operations.size > 0
        ? "pending"
        : this.missingUsage || this.requests.size > this.settled
          ? "missing usage"
          : this.missingPrice
            ? "missing price"
            : this.priced
              ? "estimated"
              : "no usage";
    return {
      ...this.t,
      costStatus,
      ...((this.unreported.size > 0 || this.unreportedLegacy) && { unreported: true }),
      ...(this.missingPrice && { unpriced: true }),
      ...(costStatus === "missing usage" &&
        !this.missingPrice &&
        !this.unexplained &&
        !this.unreportedLegacy &&
        this.unreported.size === 0 &&
        this.requests.size - this.settled === this.ended.size && { endedOnly: true }),
      ...(this.cacheReported && { cacheReported: true }),
      ...(this.priced && { knownCost: this.cost }),
      ...(costStatus === "estimated" && { cost: this.cost }),
    };
  }
}

/** 占住下标、不属于所算那一份的事件:累计器按下标认请求,只算一部分时用它顶掉其余事件。 */
export const PLACEHOLDER_EVENT: AgentEvent = {
  type: "ext/event",
  at: "",
  source: "",
  kind: "",
  payload: {},
};

/** 扫连续事件一次；片段须携原startIndex，且待统计的请求在片段内。界面用增量形态。 */
export function usageTotals(
  events: readonly AgentEvent[],
  priceFor?: (model: string) => Price | undefined,
  startIndex = 0,
): UsageTotals {
  const acc = new UsageAccumulator(priceFor, startIndex);
  for (const e of events) acc.add(e);
  return acc.totals();
}

/** 每份日志按(价格查询, 起点)各留一个累计器;日志只追加,下次只喂新事件。 */
const tallies = new WeakMap<
  object,
  {
    priceFor: ((model: string) => Price | undefined) | undefined;
    from: number;
    fed: number;
    acc: UsageAccumulator;
  }[]
>();

/**
 * 一份日志从 from 起的累计,按日志对象增量计算:状态栏每帧读、花费上限每次请求前读,都只喂上次之后追加的事件。
 * 价格在事件喂入时查,与界面累计同一语义。priceFor 要是同一个函数对象才共用累计器。
 */
export function logUsage(
  log: { readonly events: readonly AgentEvent[] },
  priceFor?: (model: string) => Price | undefined,
  from = 0,
): UsageTotals {
  let list = tallies.get(log);
  if (!list) {
    list = [];
    tallies.set(log, list);
  }
  const events = log.events;
  let entry = list.find((item) => item.priceFor === priceFor && item.from === from);
  // 日志变短只发生在写入失败回滚时:重算,不沿用已喂过的事件。
  if (!entry || entry.fed > Math.max(from, events.length)) {
    if (entry) list.splice(list.indexOf(entry), 1);
    entry = { priceFor, from, fed: from, acc: new UsageAccumulator(priceFor, from) };
    list.push(entry);
  }
  for (; entry.fed < events.length; entry.fed++) entry.acc.add(events[entry.fed] as AgentEvent);
  return entry.acc.totals();
}

/**
 * 屏幕上一段花费的读数:完整估算,或已结算部分(请求还在等返回,或缺口只是失败、被打断的请求);
 * 价格缺失、或有请求正常返回却不带用量时没有。
 */
export function costReading(total: UsageTotals): number | undefined {
  if (total.cost !== undefined) return total.cost;
  return total.costStatus === "pending" || total.endedOnly ? total.knownCost : undefined;
}

/** 美元金额的显示:小额保留到厘,大额到分。 */
export function fmtCost(usd: number): string {
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  if (usd < 1) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(2)}`;
}

/** 上限与对照它的估算:整分写两位小数,其余保留三位有效数字。 */
export function fmtUsd(usd: number): string {
  const cents = Math.round(usd * 100);
  return `$${Math.abs(usd * 100 - cents) < 1e-9 ? (cents / 100).toFixed(2) : Number(usd.toPrecision(3))}`;
}

/**
 * 费用的粗略形态:两位有效数字,前面带 ≈。费用是实测 token 乘目录单价算出来的,不是账单,
 * 屏幕上常驻的那份不该假装精确;四位小数留给检视器。
 */
export function fmtCostApprox(usd: number): string {
  if (usd <= 0) return "≈$0";
  if (usd < 0.0001) return "≈$0.0001";
  const s = usd < 1 ? Number(usd.toPrecision(2)).toString() : usd.toFixed(2);
  return `≈$${s}`;
}
