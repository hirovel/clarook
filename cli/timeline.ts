// 回合时间线:从事件数组算出一个回合里每段活动的起止,检视器与 HTML 导出共用。
// 只读已有事实,不存状态,不进模型。进行中的回合只算已经结束的活动。
import {
  costReading,
  fmtCost,
  fmtCostApprox,
  PLACEHOLDER_EVENT,
  type Price,
  usageTotals,
} from "../src/cost.js";
import { type AgentEvent, isConversationRequest } from "../src/events.js";
import { originalCall } from "../src/history.js";
import { childDisplayOrder, isOwnIdentity } from "../src/subagent.js";
import { isGoalCheck } from "./goal.js";
import { fmtMs } from "./inspector-format.js";
import { c } from "./theme.js";
import { truncateToWidth, visibleWidth } from "./ui/index.js";

type TimelineKind = "model" | "tool" | "retry" | "compaction" | "side" | "child" | "prepare";

export type TimelineRow = {
  kind: TimelineKind;
  label: string;
  /** 相对回合开始的毫秒。 */
  start: number;
  duration: number;
  /** 模型行里等首段输出的那一段;日志没有首字时间时缺省,整行画成一段。 */
  wait?: number;
  failed?: true;
  /** 这一行的花费;没有价格或用量时缺省。 */
  cost?: number;
  /** 子会话行:这次运行发出的请求数。 */
  requests?: number;
  /** 起点事件的下标;prepare 行是它之后那段活动的。 */
  event: number;
};

/** 主线上各类活动占回合总时长的比例(0 到 1);重叠的部分只算一次。 */
type TimelineShares = {
  model: number;
  tools: number;
  retry: number;
  compaction: number;
  other: number;
};

export type Timeline = {
  /** 第几个回合,从 1 起。 */
  turn: number;
  /** 回合开始那条消息的下标。 */
  event: number;
  at: string;
  /** 回合开始到主线上最后一段活动结束的毫秒数。 */
  total: number;
  shares: TimelineShares;
  cost?: number;
  /** 回合被用户打断:范围里有打断事实,或有一次回答以 aborted 结束。 */
  interrupted?: true;
  rows: TimelineRow[];
};

export type TimelineOptions = {
  priceFor?: (model: string) => Price | undefined;
  /**
   * 本会话的直接子会话的事件数组,含续接前跑的(磁盘上的),每个一份,顺序不论。
   * 不给就没有子会话行,也不核对子会话是否齐全。
   */
  children?: readonly (readonly AgentEvent[])[];
};

/** 这条决定认领随后几条消息:它们是插话、计划复述或事实附注,不另起回合。 */
export function claimedMessages(e: AgentEvent): number {
  if (e.type !== "decision") return 0;
  return e.slot === "steering" ? e.injected : e.slot === "plan" || e.slot === "facts" ? 1 : 0;
}

/** 主线上相邻活动之间短于这个值的空隙不单列,算进汇总的 other。 */
const GAP_MS = 50;

/** 子日志里的一次运行:task/start 在 from,到 to 之前为止;正常结束时 to 是它的 task/end。 */
export type ChildRun = {
  start: Extract<AgentEvent, { type: "task/start" }>;
  end?: Extract<AgentEvent, { type: "task/end" }>;
  from: number;
  to: number;
};

/** 事件数组冻结、追加即换新引用,所以按数组记住,回放与逐帧渲染不重扫。 */
const runsMemo = new WeakMap<readonly AgentEvent[], ChildRun[]>();

/** 一份子日志里的各次运行。一次接一次;没有结束事实的(进程被杀)到下一次开始为止。派发时抄进来的历史不算。 */
export function childRuns(events: readonly AgentEvent[]): ChildRun[] {
  const known = runsMemo.get(events);
  if (known) return known;
  const runs: ChildRun[] = [];
  let open: ChildRun | undefined;
  for (let i = Math.max(0, events.findIndex(isOwnIdentity)); i < events.length; i++) {
    const e = events[i] as AgentEvent;
    if (e.type !== "task/start" && e.type !== "task/end") continue;
    if (open) Object.assign(open, { to: i, ...(e.type === "task/end" && { end: e }) });
    open = undefined;
    if (e.type === "task/end") continue;
    open = { start: e, from: i, to: events.length };
    runs.push(open);
  }
  runsMemo.set(events, runs);
  return runs;
}

/** 派发这次运行的调用:origin 是父日志里调用所在的下标。 */
export const startedBy = ({ start }: ChildRun): string[] =>
  start.callId === undefined ? [] : [`${start.origin}:${start.callId}`];

/**
 * 每个回合开始的那条消息的下标。一个回合从发出请求之前的那条消息算起:
 * - 插话、计划复述、事实附注由先落盘的决定认领,不另起回合;认领数在下一次请求时清零。
 * - 请求之前连着几条消息时取最后一条用户消息(`--instructions-as user` 的前言、排队的留言在它前面);
 *   没有用户消息时取最后一条扩展消息。空闲时只显示的扩展消息后面没有请求,不起回合。
 * - 压缩与旁问的请求不起回合:手动压缩归前一个回合,回合前的自动压缩归随后的那次请求所在的回合。
 * - 末尾还没发出请求的用户消息,在已有回合的会话里算一个刚开始的回合。
 */
export function turnStarts(events: readonly AgentEvent[]): number[] {
  const starts: number[] = [];
  let claimed = 0;
  let pending: number | undefined;
  // 子会话日志开头是派发时复制的继承历史,不是它自己的回合:从它自己的身份事件数起。
  const own = events.findIndex(isOwnIdentity);
  events.forEach((e, i) => {
    if (i < own) return;
    claimed += claimedMessages(e);
    if (e.type === "request") {
      claimed = 0;
      if (pending !== undefined && isConversationRequest(e)) {
        starts.push(pending);
        pending = undefined;
      }
    } else if (e.type === "user/message" || e.type === "custom/message") {
      if (claimed > 0) claimed -= 1;
      else if (e.type === "user/message" || events[pending ?? i]?.type === "custom/message")
        pending = i;
    }
  });
  if (pending !== undefined && starts.length > 0 && events[pending]?.type === "user/message")
    starts.push(pending);
  return starts;
}

const time = (at: string): number => Date.parse(at);

/** 只算 owned 认领的事件的花费:其余换成顶位事件,计价规则与会话合计同一个累计器。 */
export function partCost(
  events: readonly AgentEvent[],
  from: number,
  to: number,
  owned: (index: number) => boolean,
  priceFor: ((model: string) => Price | undefined) | undefined,
): number | undefined {
  if (!priceFor) return undefined;
  const part: AgentEvent[] = [];
  for (let i = from; i <= to; i++)
    part.push(owned(i) ? (events[i] as AgentEvent) : PLACEHOLDER_EVENT);
  const totals = usageTotals(part, priceFor, from);
  return totals.costStatus === "no usage" ? undefined : costReading(totals);
}

type Reply = {
  reply?: { index: number; event: Extract<AgentEvent, { type: "assistant/message" }> };
  error?: { index: number; at: string };
  usage?: { index: number; at: string };
  retries: { index: number; at: string; delayMs: number }[];
};

type Span = Omit<TimelineRow, "start" | "duration"> & { from: number; to: number; main: boolean };

/**
 * 一份日志里各回合共用的归拢,整份只扫一遍;逐回合重扫时导出的耗时随回合数平方增长。
 * replies 按请求下标归拢回答、失败、用量与重试;runs 是各子会话的运行,started 是它们记下的派发调用。
 */
export type TimelineIndex = {
  starts: readonly number[];
  replies: ReadonlyMap<number, Reply>;
  runs: (ChildRun & { events: readonly AgentEvent[]; number?: number })[];
  started: ReadonlySet<string>;
};

export function timelineIndex(
  events: readonly AgentEvent[],
  children: readonly (readonly AgentEvent[])[] = [],
): TimelineIndex {
  // 旁问可能在下一个回合的范围里才返回,所以按请求认领,不按位置。
  // 旧日志的重试与失败不带请求下标,归给最近的一次请求。
  const replies = new Map<number, Reply>();
  let latest = -1;
  events.forEach((e, i) => {
    // 脚本里的模型操作不上时间轴,但它的用量同样可能晚到:登记进来,花费按同一规则认领。
    if (e.type === "request" || e.type === "model/operation") {
      if (e.type === "request") latest = i;
      replies.set(i, { retries: [] });
      return;
    }
    if (
      e.type !== "assistant/message" &&
      e.type !== "retry" &&
      e.type !== "request/error" &&
      e.type !== "request/usage"
    )
      return;
    const owner = replies.get(e.request ?? latest);
    if (!owner) return;
    if (e.type === "assistant/message") owner.reply ??= { index: i, event: e };
    else if (e.type === "retry") owner.retries.push({ index: i, at: e.at, delayMs: e.delayMs });
    else if (e.type === "request/error") owner.error ??= { index: i, at: e.at };
    else owner.usage ??= { index: i, at: e.at };
  });
  // 编号与卡片、/tasks 同一条规则。
  const numbers = childDisplayOrder(children);
  const runs: TimelineIndex["runs"] = [];
  const started = new Set<string>();
  children.forEach((list, child) => {
    const number = numbers[child];
    for (const run of childRuns(list)) {
      for (const call of startedBy(run)) started.add(call);
      runs.push({ ...run, events: list, ...(number !== undefined && { number }) });
    }
  });
  return { starts: turnStarts(events), replies, runs, started };
}

/**
 * 本回合里开始了运行的 task 调用,在给出的子会话里找不到对应的 task/start:那个子会话的文件不在或没读到。
 * 子日志的 task/start 记着派发它的调用(origin 是父日志里调用所在的下标,callId 是调用 id)。
 * 失败的调用多半没开始运行,查询、等待、取消不开新运行,这几种不算缺。
 */
export function missingChild(
  events: readonly AgentEvent[],
  from: number,
  to: number,
  started: ReadonlySet<string>,
): boolean {
  for (let i = from; i < to; i++) {
    const e = events[i];
    // 旧日志的结果不带调用下标,对不上派发记录,不核对。
    if (e?.type !== "tool/result" || e.name !== "task" || e.isError || e.callEvent === undefined)
      continue;
    const args = originalCall(events, e.callEvent, e.callId)?.args;
    if (typeof args === "object" && args !== null && "action" in args) continue;
    if (!started.has(`${e.callEvent}:${e.callId}`)) return true;
  }
  return false;
}

/**
 * 子会话在 [from, to) 里开始并已结束的运行。运行的起止事实(task/start、task/end)记在子日志里,
 * 父日志没有;请求数与花费取子日志里这两条事实之间的事件。
 */
function childSpans(
  runs: TimelineIndex["runs"],
  from: number,
  to: number,
  priceFor: ((model: string) => Price | undefined) | undefined,
): Span[] {
  const spans: Span[] = [];
  for (const { start, end, events, from: i, to: j, number } of runs) {
    const begin = time(start.at);
    if (!(begin >= from && begin < to) || !end) continue;
    const requests = events.slice(i, j).filter((e) => e.type === "request").length;
    const cost = partCost(events, i, j, () => true, priceFor);
    spans.push({
      kind: "child",
      label: `sub #${number ?? "?"}`,
      from: begin,
      to: time(end.at),
      ...(end.status === "failed" && { failed: true as const }),
      requests,
      ...(cost !== undefined && { cost }),
      event: i,
      main: false,
    });
  }
  return spans;
}

/** 区间并集的总长,裁到 [lo, hi]。 */
function covered(spans: readonly { from: number; to: number }[], lo: number, hi: number): number {
  let sum = 0;
  let edge = lo;
  for (const s of [...spans].sort((a, b) => a.from - b.from)) {
    const from = Math.max(edge, s.from);
    const to = Math.min(hi, s.to);
    if (to > from) sum += to - from;
    edge = Math.max(edge, to);
  }
  return sum;
}

/** 请求的结束时刻:回答、失败、用量依次取有的那个;都没有就是还没结束。 */
function requestEnd(e: AgentEvent, r: Reply): number | undefined {
  if (r.reply)
    return r.reply.event.latencyMs !== undefined
      ? time(e.at) + r.reply.event.latencyMs
      : time(r.reply.event.at);
  const at = r.error?.at ?? r.usage?.at;
  return at === undefined ? undefined : time(at);
}

/**
 * 一次请求画成的几段:每次失败的尝试一行,随后一行重试等待;最后一次尝试从最后一次等待结束算起。
 * 等待中被打断或放弃时请求就此结束:等待只画到那里,后面没有再一次尝试。
 */
function attemptSpans(
  what: Pick<Span, "kind" | "label" | "event" | "main">,
  begin: number,
  end: number,
  r: Reply,
): Span[] {
  const spans: Span[] = [];
  let attempt = begin;
  for (const retry of r.retries) {
    const at = time(retry.at);
    spans.push({ ...what, from: attempt, to: at, failed: true });
    attempt = Math.min(at + retry.delayMs, Math.max(at, end));
    spans.push({
      kind: "retry",
      label: "retry",
      from: at,
      to: attempt,
      event: retry.index,
      main: what.main,
    });
  }
  if (spans.length > 0 && attempt >= end) return spans;
  const firstMs = r.reply?.event.firstMs;
  const first = firstMs === undefined ? undefined : begin + firstMs;
  const last = Math.max(attempt, end);
  spans.push({
    ...what,
    from: attempt,
    to: last,
    ...(first !== undefined && first >= attempt && first <= last && { wait: first - attempt }),
    // 旁问与压缩的请求不落 assistant/message:失败只认失败事实。
    ...(!r.reply && r.error && { failed: true as const }),
  });
  return spans;
}

/** 归这次请求的事件的下标:回答、失败、用量与各次重试。 */
const replyEvents = (r: Reply): number[] =>
  [r.reply?.index, r.error?.index, r.usage?.index, ...r.retries.map((retry) => retry.index)].filter(
    (x): x is number => x !== undefined,
  );

function requestCost(
  events: readonly AgentEvent[],
  request: number,
  r: Reply,
  priceFor: TimelineOptions["priceFor"],
): number | undefined {
  const owned = new Set([request, ...replyEvents(r)]);
  return partCost(events, request, Math.max(...owned), (i) => owned.has(i), priceFor);
}

/**
 * 本日志这一段的花费。回合之间的缓存保活(usage 事件)不是这个回合的活动,不算进来。
 * 按请求认领:本回合发出的请求,回答与用量落在下一个回合开始之后(晚回来的旁问)也归本回合;
 * 落在本回合范围里、却属于更早请求的,归那个更早的回合。
 */
function turnCost(
  events: readonly AgentEvent[],
  from: number,
  upTo: number,
  replies: TimelineIndex["replies"],
  priceFor: TimelineOptions["priceFor"],
): number | undefined {
  const late = new Set<number>();
  for (let i = from; i < upTo; i++) {
    const r = replies.get(i);
    if (r) for (const x of replyEvents(r)) late.add(x);
  }
  const earlier = (e: AgentEvent | undefined) =>
    e !== undefined && "request" in e && typeof e.request === "number" && e.request < from;
  // 不用展开参数:一个回合几万次请求时会超出参数个数上限。
  let last = upTo - 1;
  for (const i of late) if (i > last) last = i;
  return partCost(
    events,
    from,
    last,
    (i) => (i < upTo ? events[i]?.type !== "usage" && !earlier(events[i]) : late.has(i)),
    priceFor,
  );
}

/** 第 turn 个回合(从 0 起)的时间线;没有这个回合时返回 undefined。 */
export function turnTimeline(
  events: readonly AgentEvent[],
  turn: number,
  opts: TimelineOptions = {},
  index: TimelineIndex = timelineIndex(events, opts.children),
): Timeline | undefined {
  const { starts, replies } = index;
  const from = starts[turn];
  const head = from === undefined ? undefined : events[from];
  if (from === undefined || !head) return undefined;
  const upTo = starts[turn + 1] ?? events.length;
  const t0 = time(head.at);
  // 没有可读时间的日志(手写或损坏)画不出时间线。
  if (!Number.isFinite(t0)) return undefined;

  const spans: Span[] = [];
  let step = 0;
  let compactionRequests = 0;
  let interrupted = false;
  for (let i = from; i < upTo; i++) {
    const e = events[i] as AgentEvent;
    if (e.type === "session/interrupt") interrupted = true;
    if (e.type === "request") {
      const r = replies.get(i);
      const kind: TimelineKind =
        e.reason === "side"
          ? "side"
          : e.reason === "compaction" || e.reason === "branch-summary"
            ? "compaction"
            : "model";
      const end = r && requestEnd(e, r);
      if (!r || end === undefined) continue;
      if (kind === "compaction") compactionRequests += 1;
      if (kind === "model") step += 1;
      if (kind === "model" && r.reply?.event.stopReason === "aborted") interrupted = true;
      const label =
        kind === "side"
          ? isGoalCheck(e)
            ? "goal check"
            : "/btw"
          : kind === "compaction"
            ? e.reason === "branch-summary"
              ? "branch summary"
              : "compaction"
            : `model ${step}`;
      const what = { kind, label, event: i, main: kind !== "side" };
      const requested = attemptSpans(what, time(e.at), end, r);
      const last = requested.at(-1);
      const cost = requestCost(events, i, r, opts.priceFor);
      // 整次请求的花费记在最后一次尝试上;等待中放弃的,最后一次尝试是等待前失败的那次。
      const attempt = last?.kind === "retry" ? requested.at(-2) : last;
      if (attempt && cost !== undefined) attempt.cost = cost;
      spans.push(...requested);
      continue;
    }
    if (e.type === "compaction") {
      // 不发请求的压缩策略只有这条事件的耗时;发了请求的已经由请求行画出。
      if (compactionRequests === 0 && e.latencyMs !== undefined && e.latencyMs > 0) {
        const to = time(e.at);
        spans.push({
          kind: "compaction",
          label: "compaction",
          from: to - e.latencyMs,
          to,
          event: i,
          main: true,
        });
      }
      compactionRequests = 0;
      continue;
    }
    if (e.type === "tool/result" && e.durationMs !== undefined) {
      // 一批工具的结果在全部执行完后才依次落盘;执行事实在各自结束时落盘,结束时刻取它。
      const executed = e.executionEvent === undefined ? undefined : events[e.executionEvent];
      const to = time(executed?.type === "tool/executed" ? executed.at : e.at);
      spans.push({
        kind: "tool",
        label: e.name,
        from: to - e.durationMs,
        to,
        ...(e.isError && { failed: true as const }),
        event: i,
        main: true,
      });
    }
  }
  if (opts.children) {
    // 窗口到下一个回合开始为止;回合结束后才起的后台运行也归这个回合。
    const next = events[upTo];
    spans.push(
      ...childSpans(index.runs, t0, next ? time(next.at) : Number.POSITIVE_INFINITY, opts.priceFor),
    );
  }

  // 时钟回拨或乱序的日志会给出早于回合开始、或结束早于开始的时刻:裁到回合开始,画不出的丢掉。
  for (const s of spans) s.from = Math.max(t0, s.from);
  const drawable = spans.filter((s) => Number.isFinite(s.from) && s.to >= s.from);
  const main = drawable.filter((s) => s.main);
  // 回合的最后一次模型请求或工具结束之后才做的压缩(手动压缩)与回合隔着用户的空闲:
  // 空闲不上时间轴,这些活动接在回合结束处画。回合中途的压缩后面还有请求,不受影响。
  let edge = main.filter((s) => s.kind !== "compaction").reduce((m, s) => Math.max(m, s.to), t0);
  for (const s of main.filter((x) => x.from >= edge).sort((a, b) => a.from - b.from)) {
    const idle = s.from - edge;
    s.from -= idle;
    s.to -= idle;
    edge = Math.max(edge, s.to);
  }
  const finish = main.reduce((m, s) => Math.max(m, s.to), t0);
  // 主线之外的(旁问、目标评估、子会话)不进总时长;回合结束后才开始的画在右边缘。
  const kept = [...main, ...drawable.filter((s) => !s.main)];
  // 主线上没有记录的空隙:请求前的本地准备、工具之间的处理。不并进模型等待。
  let cursor = t0;
  for (const s of [...main].sort((a, b) => a.from - b.from)) {
    if (s.from - cursor >= GAP_MS)
      kept.push({
        kind: "prepare",
        label: "prepare",
        from: cursor,
        to: s.from,
        event: s.event,
        main: true,
      });
    cursor = Math.max(cursor, s.to);
  }
  const total = finish - t0;
  const share = (kinds: TimelineKind[]) =>
    total > 0
      ? covered(
          main.filter((s) => kinds.includes(s.kind)),
          t0,
          finish,
        ) / total
      : 0;
  const model = share(["model"]);
  const tools = share(["tool"]);
  const retry = share(["retry"]);
  const compaction = share(["compaction"]);
  const other = total > 0 ? Math.max(0, 1 - model - tools - retry - compaction) : 0;

  // 回合花费:本日志这一段加上各子会话这次运行的;有一个子会话花了钱却算不出来、或没读到,就不给合计,不猜。
  const own = turnCost(events, from, upTo, replies, opts.priceFor);
  const children = kept.filter((s) => s.kind === "child" && (s.requests ?? 0) > 0);
  // 有子会话没读到时,它这次运行的花费不知道:合计按不完整处理,不写。
  const cost =
    own === undefined && children.length === 0
      ? undefined
      : children.some((s) => s.cost === undefined) ||
          (opts.children !== undefined && missingChild(events, from, upTo, index.started))
        ? undefined
        : children.reduce((sum, s) => sum + (s.cost ?? 0), own ?? 0);

  const rows = kept
    .map(({ from: s, to, main: _, ...row }) => ({
      ...row,
      start: s - t0,
      duration: Math.max(0, to - s),
    }))
    .sort((a, b) => a.start - b.start || a.event - b.event);
  return {
    turn: turn + 1,
    event: from,
    at: head.at,
    total,
    shares: { model, tools, retry, compaction, other },
    ...(cost !== undefined && { cost }),
    ...(interrupted && { interrupted: true as const }),
    rows,
  };
}

const pct = (x: number) => Math.round(x * 100);

/** 顶部汇总一行:总时长、主线各类占比、回合花费、是否被打断。model 与 tools 总写出来,其余不到 1% 不写。 */
export function timelineSummary(t: Timeline): string {
  const s = t.shares;
  const parts = [
    fmtMs(t.total),
    `model ${pct(s.model)}%`,
    `tools ${pct(s.tools)}%`,
    ...(pct(s.retry) > 0 ? [`retry ${pct(s.retry)}%`] : []),
    ...(pct(s.compaction) > 0 ? [`compaction ${pct(s.compaction)}%`] : []),
    ...(pct(s.other) > 0 ? [`other ${pct(s.other)}%`] : []),
    ...(t.cost !== undefined ? [fmtCostApprox(t.cost)] : []),
    ...(t.interrupted ? ["interrupted"] : []),
  ];
  return parts.join(" · ");
}

/** 横条用的字符、颜色与图例里的名字:没有颜色时也靠字符分得开。图例与横条都从这张表取。 */
const GLYPH: Record<TimelineKind, { cell: string; paint: (s: string) => string; name: string }> = {
  model: { cell: "█", paint: c.accent, name: "model output" },
  tool: { cell: "▓", paint: c.success, name: "tool" },
  retry: { cell: "▒", paint: c.notice, name: "retry" },
  compaction: { cell: "█", paint: c.muted, name: "compaction" },
  side: { cell: "▒", paint: c.muted, name: "side question" },
  child: { cell: "▒", paint: c.muted, name: "sub-agent" },
  prepare: { cell: "·", paint: c.subtle, name: "prepare" },
};

/** 图例:只列这个回合里画出来的几种,每种用它在条里的颜色;失败的条不论种类都是红的。 */
export function timelineLegend(t: Timeline): string[] {
  const kinds = (Object.keys(GLYPH) as TimelineKind[]).filter((kind) =>
    t.rows.some((row) => row.kind === kind && !row.failed),
  );
  const failed = t.rows.find((row) => row.failed);
  return [
    ...(t.rows.some((row) => row.wait !== undefined) ? [`${GLYPH.model.paint("░")} wait`] : []),
    ...kinds.map((kind) => `${GLYPH[kind].paint(GLYPH[kind].cell)} ${GLYPH[kind].name}`),
    ...(failed ? [`${c.danger(GLYPH[failed.kind].cell)} failed`] : []),
  ];
}

/** 横条画的那一段时间:相对回合开始的毫秒。 */
export type TimelineWindow = { from: number; span: number };

/** 放大一次是四倍;一段短于这个值就不再放大。 */
const ZOOM_STEP = 4;
const MIN_SPAN_MS = 100;

/** 还能放大几次。 */
export const maxZoom = (t: Timeline): number =>
  Math.max(0, Math.floor(Math.log(t.total / MIN_SPAN_MS) / Math.log(ZOOM_STEP)) || 0);

/** 放大 zoom 次后的那一段:选中的行居中;行比这一段还长时从行的开头看起。两头不越出回合。 */
export function timelineWindow(t: Timeline, row: number, zoom: number): TimelineWindow {
  const span = t.total / ZOOM_STEP ** zoom;
  const at = t.rows[row];
  if (!at || zoom === 0) return { from: 0, span: t.total };
  const from = at.start - Math.max(0, span - at.duration) / 2;
  return { from: Math.max(0, Math.min(t.total - span, from)), span };
}

/** 一行:标签、按 window 缩放的横条、耗时、花费。伸出这一段的那头画到边上,以 ‹ 或 › 收尾。 */
function rowLine(
  row: TimelineRow,
  window: TimelineWindow,
  width: number,
  costs: boolean,
  requests: boolean,
): string {
  const labelWidth = width < 70 ? 10 : 14;
  const costWidth = costs ? 8 : 0;
  const durWidth = 7;
  // 子会话行尾的请求数占一栏:有这样的行时每行都让出来,不超出可用宽度。
  const reqWidth = requests ? 7 : 0;
  const cells = Math.max(8, width - labelWidth - 1 - 1 - durWidth - costWidth - reqWidth);
  const scale = window.span > 0 ? cells / window.span : 0;
  const start = row.start - window.from;
  const at = Math.max(0, Math.min(cells - 1, Math.floor(start * scale)));
  const end = Math.max(at + 1, Math.round((start + row.duration) * scale));
  const clipped = end > cells;
  const stop = Math.min(cells, end);
  const glyph = GLYPH[row.kind];
  const paint = row.failed ? c.danger : glyph.paint;
  // 有输出时至少留一格给它,窄屏上短的输出段不被等待段吞掉。
  const waitEnd =
    row.wait === undefined
      ? at
      : Math.min(
          row.duration > row.wait || clipped ? stop - 1 : stop,
          Math.max(at, Math.round((start + row.wait) * scale)),
        );
  const drawn = [
    ..."░".repeat(waitEnd - at),
    ...glyph.cell.repeat(Math.max(0, stop - waitEnd - (clipped ? 1 : 0))),
    ...(clipped ? "›" : ""),
  ];
  if (start < 0) drawn[0] = "‹";
  const bar = " ".repeat(at) + paint(drawn.join("")) + " ".repeat(cells - stop);
  const label = truncateToWidth(`${row.failed ? "✗ " : ""}${row.label}`, labelWidth);
  const dur = fmtMs(Math.round(row.duration)).padStart(durWidth);
  const extra = (row.requests !== undefined ? ` ${row.requests} req` : "").padStart(reqWidth);
  const cost = costs ? (row.cost !== undefined ? fmtCost(row.cost) : "").padStart(costWidth) : "";
  const text = (s: string) => (row.kind === "prepare" ? c.subtle(s) : c.text(s));
  // 按显示宽度补齐:宽字符的工具名占两格。
  const padded = label + " ".repeat(Math.max(0, labelWidth - visibleWidth(label)));
  return `${text(padded)} ${bar} ${c.muted(dur)}${c.subtle(cost)}${c.subtle(extra)}`;
}

/** 检视器一页的正文行;width 是可用列数。不给 window 时画整个回合;rows 是要画的那几行。 */
export function timelineLines(
  t: Timeline,
  width: number,
  window: TimelineWindow = { from: 0, span: t.total },
  rows: readonly TimelineRow[] = t.rows,
): string[] {
  if (t.rows.length === 0) return [c.subtle("Nothing in this turn has finished yet.")];
  const costs = t.rows.some((r) => r.cost !== undefined);
  const requests = t.rows.some((r) => r.requests !== undefined);
  return rows.map((r) => rowLine(r, window, width, costs, requests));
}
