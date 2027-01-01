// 每条工具结果被多少次请求带着、累计多少输入、花了多少:/inspect usage 的构成条与最贵结果表。
// 纯投影:只读事件数组与按它切好的请求,不进请求、不加状态。
import { estimateTokens } from "../src/context.js";
import { costOf, type Price } from "../src/cost.js";
import { eventIndex } from "../src/event-index.js";
import { type AgentEvent, isConversationRequest, type ToolCall } from "../src/events.js";
import { history, nestedCall } from "../src/history.js";
import { compactionState, editState } from "../src/messages.js";
import { contentBlocks, contentText, type RecordedToolContent } from "../src/tool-result.js";
import { type RequestRecord, requestUsage } from "./inspector-requests.js";
import { shellTail } from "./tools/truncate.js";

export type ResultCost = {
  /** tool/result 在日志中的下标。 */
  event: number;
  name: string;
  /** 产生它的调用;旧日志可能找不到。 */
  call?: ToolCall;
  /** 首次发出时的估算大小;还没发出过的是下一次会带的大小。 */
  size: number;
  /** 首次带上它的请求,编号与检视器一致;还没发出过时缺省。 */
  first?: number;
  /** 带着它的对话请求数,含没有返回用量的。 */
  requests: number;
  /** 其中返回了用量的,与返回了用量却查不到价格的。 */
  reported: number;
  unpriced: number;
  /** 各次发出的大小之和;中途被编辑过时不等于 size × requests。 */
  tokens: number;
  /** 返回了用量的那些请求合计的估价;一次用量也没有、或其中有一次查不到价格时没有。 */
  cost: number | undefined;
};

export type ResultCosts = {
  /** 发出过的在前,按累计 token 从大到小;还没发出的在后,按大小。 */
  rows: ResultCost[];
  /** 返回了用量的对话请求数。 */
  requests: number;
  /** 没有返回用量的对话请求数:失败、被打断、还在等,或供应商不报。 */
  unreported: number;
  /** 供应商报的输入 token 之和。恒有 input = results + rest - over。 */
  input: number;
  /** 同一批请求里工具结果的估算之和。 */
  results: number;
  rest: number;
  /** 估算超出供应商报数的部分;大于 0 时占比没有意义。 */
  over: number;
};

/** 截断说明约占的 token;一条原来没截断的输出改成截断后会多出这一段。 */
const NOTE_TOKENS = 60;

/**
 * 假如命令输出的上限是 kib,有用量的那些请求合计少带多少 token。步骤按原样算:
 * 模型为了看全文多走的步数不算。只算工具结果,用户自己的 `!` 命令不在内;
 * 中途被编辑或被扩展改短过的结果不算,按首次的大小乘会多报。
 */
export function shellCapSaving(
  events: readonly AgentEvent[],
  rows: readonly ResultCost[],
  kib: number,
): number {
  const cut = shellTail(kib);
  let saved = 0;
  for (const row of rows) {
    if (!row.reported || (row.name !== "bash" && row.name !== "powershell")) continue;
    if (row.tokens !== row.size * row.requests) continue;
    const result = events[row.event];
    if (result?.type !== "tool/result") continue;
    const { text, truncated } = cut(contentText(result.content));
    if (truncated)
      saved += Math.max(0, row.size - estimateTokens(text) - NOTE_TOKENS) * row.reported;
  }
  return saved;
}

/** 事件下标 → 此刻随请求发出的估算大小。 */
type Carried = Map<number, number>;

const textTokens = (content: RecordedToolContent): number => estimateTokens(contentText(content));

/**
 * before 处的请求带着哪些工具结果:与 composeContext 同一套规则,只看工具结果。
 * 完整投影在几千步的会话里要几毫秒一次,改写几十次就超出这一页的预算;用例拿 requestMessages 核对两边一致。
 */
function carriedAt(events: readonly AgentEvent[], before: number): Carried {
  const route = history(events, before);
  const { summary, native, coversFrom, coversUpTo, cleared } = compactionState(events, before);
  const covers = summary !== undefined || native !== undefined;
  const { edits, dropped } = editState(events, before);
  const carried: Carried = new Map();
  // 覆盖区整段跳过,开销不随压缩过的历史变长。
  const located = eventIndex(events);
  const places = covers
    ? [
        ...located.between(0, Math.min(coversFrom, coversUpTo), "tool/result"),
        ...located.between(coversUpTo, before, "tool/result"),
      ]
    : located.between(0, before, "tool/result");
  for (const index of places) {
    const e = events[index];
    if (e?.type !== "tool/result" || !route.has(index)) continue;
    if (dropped.has(index) || cleared.has(index)) continue;
    if (nestedCall(e, events) !== undefined) continue;
    // 明确引用的调用在别的路线上:结果不随本路线发出。
    if (
      e.callEvent !== undefined &&
      !route.has(e.callEvent) &&
      route.callOwner(index) !== undefined
    )
      continue;
    const edit = edits.get(index);
    carried.set(
      index,
      edit?.content !== undefined
        ? estimateTokens(edit.content)
        : edit?.blocks?.size
          ? textTokens(
              contentBlocks(e.content).map((block, i) =>
                block.type === "text"
                  ? { ...block, text: edit.blocks?.get(i) ?? block.text }
                  : block,
              ),
            )
          : textTokens(e.content),
    );
  }
  return carried;
}

/**
 * 口径:只算对话请求(正常步与溢出重发)。旁问、目标评估、保活与摘要请求也带着这些结果,
 * 但它们在分子和分母里都不算,两边才对得上。
 * 路线:每次请求按它发出那一刻的路线算,不按现在的路线筛。回退前花的钱已经花了,会话总量也含它;
 * 回退之后的请求不再带着旧路线上的结果,于是不再累计,走回那条路线又接着累计。
 * 计价:首次按未缓存的输入单价,之后按该请求报告的缓存读取比例。没有返回用量的请求不计价,
 * 首次指第一次有用量的那次。缓存写入的加价不算,与“Declared, never called”同一口径。
 *
 * 一遍扫完:请求只推进几个累计数,结果进出上下文时取差,不随“请求数 × 结果数”增长。
 * 只有改写上下文的事件(压缩、编辑、丢弃、换路线)之后的第一次请求才重新数一遍带着哪些。
 */
export function resultCosts(
  events: readonly AgentEvent[],
  records: readonly RequestRecord[],
  priceFor?: (model: string) => Price | undefined,
): ResultCosts {
  const rows = new Map<number, ResultCost>();
  const calls = new Map<string, ToolCall>();
  // 会话里的模型只有几个,目录只各查一次。
  const prices = new Map<string, Price | undefined>();
  const priceOf = (model: string) => {
    if (!prices.has(model)) prices.set(model, priceFor?.(model));
    return prices.get(model);
  };
  const byIndex = new Map(records.map((record) => [record.index, record]));
  // 到此为止的累计数;usd 是“每个 token 一直被带着”的花费。
  let sent = { requests: 0, reported: 0, unpriced: 0, usd: 0 };
  /** 此刻带着的:大小,与它进来时的累计数。 */
  const carried = new Map<number, { tokens: number; from: typeof sent }>();
  let carriedTokens = 0;
  /** 进了上下文、还没有被任何请求带过的;以及还没有被有用量的请求带过的。 */
  const unsent = new Set<number>();
  const unpaid = new Set<number>();
  let stale = false;
  /** 最近一次改写上下文的事件,与最近一条结果。 */
  let rewritten = -1;
  let newest = -1;
  let input = 0;
  let results = 0;

  const enter = (event: number, tokens: number) => {
    const row = rows.get(event) as ResultCost;
    carried.set(event, { tokens, from: sent });
    carriedTokens += tokens;
    if (row.first === undefined) unsent.add(event);
    if (row.reported === 0) unpaid.add(event);
  };
  /** 离开上下文时结清:这段时间里的请求都带着它。 */
  const leave = (event: number) => {
    const { tokens, from } = carried.get(event) as { tokens: number; from: typeof sent };
    const row = rows.get(event) as ResultCost;
    row.requests += sent.requests - from.requests;
    row.tokens += tokens * (sent.requests - from.requests);
    row.reported += sent.reported - from.reported;
    row.unpriced += sent.unpriced - from.unpriced;
    row.cost = (row.cost ?? 0) + tokens * (sent.usd - from.usd);
    carried.delete(event);
    carriedTokens -= tokens;
    unsent.delete(event);
    unpaid.delete(event);
  };
  /** 换成另一批:只动进出的与大小变了的。 */
  const carry = (next: Carried) => {
    for (const [event, { tokens }] of carried) if (next.get(event) !== tokens) leave(event);
    for (const [event, tokens] of next) if (!carried.has(event)) enter(event, tokens);
  };
  const sizes = (): Carried =>
    new Map([...carried].map(([event, { tokens }]) => [event, tokens] as const));
  const refresh = (before: number) => {
    if (stale) carry(carriedAt(events, before));
    stale = false;
  };

  const send = (record: RequestRecord) => {
    for (const event of unsent) {
      const row = rows.get(event) as ResultCost;
      row.first = record.n;
      row.size = carried.get(event)?.tokens ?? row.size;
    }
    unsent.clear();
    const usage = requestUsage(record);
    if (!usage) {
      sent = { ...sent, requests: sent.requests + 1 };
      return;
    }
    input += usage.inputTokens;
    results += carriedTokens;
    const { provider, model } = record.request;
    const price = priceOf(provider ? `${provider}/${model}` : model);
    const share =
      usage.inputTokens > 0
        ? Math.min(1, Math.max(0, (usage.cacheReadTokens ?? 0) / usage.inputTokens))
        : 0;
    const perToken = (cacheReadTokens: number) =>
      price ? costOf({ inputTokens: 1, outputTokens: 0, cacheReadTokens }, price) : 0;
    const again = perToken(share);
    for (const event of unpaid) {
      const row = rows.get(event) as ResultCost;
      row.cost = (row.cost ?? 0) + (carried.get(event)?.tokens ?? 0) * (perToken(0) - again);
    }
    unpaid.clear();
    sent = {
      requests: sent.requests + 1,
      reported: sent.reported + 1,
      unpriced: sent.unpriced + (price ? 0 : 1),
      usd: sent.usd + again,
    };
  };

  /** 扩展改过正文的请求:前缀是某处的标准投影,尾部原样记着,其中的结果按调用编号从后往前认领。 */
  const sentBy = (body: NonNullable<RequestRecord["request"]["body"]>): Carried | undefined => {
    const tail = body.tail.filter((message) => message.role === "tool");
    // 只在末尾接了话,或与标准投影相同:带着的没有变。
    if (!tail.length && rewritten < body.prefixEvents && newest < body.prefixEvents)
      return undefined;
    const standard = [...sizes()].sort(([a], [b]) => a - b);
    const next: Carried =
      rewritten < body.prefixEvents
        ? new Map(standard.filter(([event]) => event < body.prefixEvents))
        : carriedAt(events, body.prefixEvents);
    const known = standard.map(([event]) => event).filter((event) => !next.has(event));
    const isResultOf = (event: number | undefined, callId: string) => {
      const result = events[event ?? -1];
      return result?.type === "tool/result" && result.callId === callId;
    };
    let end = known.length;
    for (const message of tail.reverse()) {
      let at = end - 1;
      while (at >= 0 && !isResultOf(known[at], message.callId)) at--;
      // 扩展自己加的、或标准投影里已没有的结果,归其余部分。
      if (at < 0) continue;
      end = at;
      next.set(known[at] as number, textTokens(message.content));
    }
    return next;
  };

  events.forEach((e, index) => {
    switch (e.type) {
      case "assistant/message":
        for (const call of e.toolCalls) calls.set(call.id, call);
        break;
      case "tool/result": {
        // 脚本里的嵌套结果交给脚本,不发给模型。
        if (nestedCall(e, events) !== undefined) break;
        const call = calls.get(e.callId);
        const size = textTokens(e.content);
        newest = index;
        rows.set(index, {
          event: index,
          name: e.name,
          ...(call && { call }),
          size,
          requests: 0,
          reported: 0,
          unpriced: 0,
          tokens: 0,
          cost: 0,
        });
        // 调用早于最近一次改写:它可能在别的路线上,或调用已被丢弃,交给 carriedAt 判断。
        if ((e.callEvent ?? e.executionEvent ?? index) < rewritten) stale = true;
        if (!stale) enter(index, size);
        break;
      }
      case "context/edit":
        if (events[e.target]?.type !== "tool/result") break;
        rewritten = index;
        stale = true;
        break;
      case "compaction":
      case "context/drop":
      case "context/select":
      case "context/branch":
        rewritten = index;
        stale = true;
        break;
      case "request": {
        const record = byIndex.get(index);
        if (!record || !isConversationRequest(e)) break;
        refresh(index);
        const own = e.body && sentBy(e.body);
        if (!own) {
          send(record);
          break;
        }
        const standard = sizes();
        carry(own);
        send(record);
        carry(standard);
        break;
      }
    }
  });
  refresh(events.length);
  const waiting = new Set(unsent);
  for (const event of waiting) {
    const row = rows.get(event) as ResultCost;
    row.size = carried.get(event)?.tokens ?? row.size;
  }
  carry(new Map());

  const shown: ResultCost[] = [];
  for (const row of rows.values()) {
    if (row.requests === 0 && !waiting.has(row.event)) continue;
    if (row.reported === 0 || row.unpriced > 0) row.cost = undefined;
    shown.push(row);
  }
  return {
    rows: shown.sort((a, b) => b.tokens - a.tokens || b.size - a.size),
    requests: sent.reported,
    unreported: sent.requests - sent.reported,
    input,
    results,
    rest: Math.max(0, input - results),
    over: Math.max(0, results - input),
  };
}
