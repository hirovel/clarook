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
import { childDisplayOrder, isIdentity } from "../src/subagent.js";
import { isGoalCheck } from "./goal.js";
import { fmtMs } from "./inspector-format.js";
import { c } from "./theme.js";
import { truncateToWidth, visibleWidth } from "./ui/index.js";

export type TimelineKind = "model" | "tool" | "retry" | "compaction" | "side" | "child" | "prepare";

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
export type TimelineShares = {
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

/** 主线上相邻活动之间短于这个值的空隙不单列,算进汇总的 other。 */
const GAP_MS = 50;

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
  const own = events.findIndex((e) => isIdentity(e) && e.payload.inherited !== true);
  events.forEach((e, i) => {
    if (i < own) return;
    if (e.type === "decision")
      claimed +=
        e.slot === "steering" ? e.injected : e.slot === "plan" || e.slot === "facts" ? 1 : 0;
    else if (e.type === "request") {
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
function partCost(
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
 * 本回合里开始了运行的 task 调用,在给出的子会话里找不到对应的 task/start:那个子会话的文件不在或没读到。
 * 子日志的 task/start 记着派发它的调用(origin 是父日志里调用所在的下标,callId 是调用 id)。
 * 失败的调用多半没开始运行,查询、等待、取消不开新运行,这几种不算缺。
 */
function missingChild(
  events: readonly AgentEvent[],
  from: number,
  to: number,
  children: readonly (readonly AgentEvent[])[],
): boolean {
  const started = new Set<string>();
  for (const list of children)
    for (const e of list)
      if (e.type === "task/start" && e.callId !== undefined) started.add(`${e.origin}:${e.callId}`);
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
  children: readonly (readonly AgentEvent[])[],
  from: number,
  to: number,
  priceFor: ((model: string) => Price | undefined) | undefined,
): Span[] {
  const spans: Span[] = [];
  // 编号与卡片、/tasks 同一条规则。
  const numbers = childDisplayOrder(children);
  children.forEach((events, child) => {
    events.forEach((e, i) => {
      if (e.type !== "task/start") return;
      const begin = time(e.at);
      if (!(begin >= from && begin < to)) return;
      const j = events.findIndex((x, k) => k > i && x.type === "task/end" && x.run === e.run);
      const end = events[j];
      if (end?.type !== "task/end") return;
      let requests = 0;
      for (let k = i; k <= j; k++) if (events[k]?.type === "request") requests += 1;
      const cost = partCost(events, i, j, () => true, priceFor);
      spans.push({
        kind: "child",
        label: `sub #${numbers[child] ?? "?"}`,
        from: begin,
        to: time(end.at),
        ...(end.status === "failed" && { failed: true as const }),
        requests,
        ...(cost !== undefined && { cost }),
        event: i,
        main: false,
      });
    });
  });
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

/** 第 turn 个回合(从 0 起)的时间线;没有这个回合时返回 undefined。 */
export function turnTimeline(
  events: readonly AgentEvent[],
  turn: number,
  opts: TimelineOptions = {},
  starts: readonly number[] = turnStarts(events),
): Timeline | undefined {
  const from = starts[turn];
  const head = from === undefined ? undefined : events[from];
  if (from === undefined || !head) return undefined;
  const upTo = starts[turn + 1] ?? events.length;
  const t0 = time(head.at);
  // 没有可读时间的日志(手写或损坏)画不出时间线。
  if (!Number.isFinite(t0)) return undefined;

  // 回答、失败、用量与重试按请求下标归拢。旁问可能在下一个回合的范围里才返回,所以扫到数组末尾。
  // 旧日志的重试与失败不带请求下标,归给最近的一次请求。
  const replies = new Map<number, Reply>();
  let latest: number | undefined;
  for (let i = from; i < events.length; i++) {
    const e = events[i] as AgentEvent;
    // 脚本里的模型操作不上时间轴,但它的用量同样可能晚到:登记进来,花费按同一规则认领。
    if (e.type === "request" || e.type === "model/operation") {
      if (e.type === "request") latest = i;
      if (i < upTo) replies.set(i, { retries: [] });
      continue;
    }
    if (
      e.type !== "assistant/message" &&
      e.type !== "retry" &&
      e.type !== "request/error" &&
      e.type !== "request/usage"
    )
      continue;
    const owner = replies.get(e.request ?? latest ?? -1);
    if (!owner) continue;
    if (e.type === "assistant/message") owner.reply ??= { index: i, event: e };
    else if (e.type === "retry") owner.retries.push({ index: i, at: e.at, delayMs: e.delayMs });
    else if (e.type === "request/error") owner.error ??= { index: i, at: e.at };
    else owner.usage ??= { index: i, at: e.at };
  }

  const spans: Span[] = [];
  let step = 0;
  let compactionRequests = 0;
  let interrupted = false;
  for (let i = from; i < upTo; i++) {
    const e = events[i] as AgentEvent;
    if (e.type === "session/interrupt") interrupted = true;
    if (e.type === "request") {
      const r = replies.get(i);
      const begin = time(e.at);
      const end = r?.reply
        ? r.reply.event.latencyMs !== undefined
          ? begin + r.reply.event.latencyMs
          : time(r.reply.event.at)
        : r?.error
          ? time(r.error.at)
          : r?.usage
            ? time(r.usage.at)
            : undefined;
      if (!r || end === undefined) continue;
      const kind: TimelineKind =
        e.reason === "side"
          ? "side"
          : e.reason === "compaction" || e.reason === "branch-summary"
            ? "compaction"
            : "model";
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
      const main = kind !== "side";
      // 每次失败的尝试一行,随后一行重试等待;最后一次尝试从最后一次等待结束算起。
      // 等待中被打断或放弃时请求就此结束:等待只画到那里,后面没有再一次尝试。
      let attempt = begin;
      let failedAttempt: Span | undefined;
      for (const retry of r.retries) {
        const at = time(retry.at);
        failedAttempt = { kind, label, from: attempt, to: at, failed: true, event: i, main };
        attempt = Math.min(at + retry.delayMs, Math.max(at, end));
        spans.push(failedAttempt, {
          kind: "retry",
          label: "retry",
          from: at,
          to: attempt,
          event: retry.index,
          main,
        });
      }
      const firstMs = r.reply?.event.firstMs;
      const first = firstMs === undefined ? undefined : begin + firstMs;
      const last = Math.max(attempt, end);
      const owned = new Set([i, r.reply?.index, r.error?.index, r.usage?.index]);
      for (const retry of r.retries) owned.add(retry.index);
      const to = Math.max(...[...owned].filter((x): x is number => x !== undefined));
      const cost = partCost(events, i, to, (x) => owned.has(x), opts.priceFor);
      if (failedAttempt && attempt >= end) {
        if (cost !== undefined) failedAttempt.cost = cost;
        continue;
      }
      spans.push({
        kind,
        label,
        from: attempt,
        to: last,
        ...(first !== undefined && first >= attempt && first <= last && { wait: first - attempt }),
        // 旁问与压缩的请求不落 assistant/message:失败只认失败事实。
        ...(!r.reply && r.error && { failed: true as const }),
        ...(cost !== undefined && { cost }),
        event: i,
        main,
      });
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
      ...childSpans(
        opts.children,
        t0,
        next ? time(next.at) : Number.POSITIVE_INFINITY,
        opts.priceFor,
      ),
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
  // 回合之间的缓存保活(usage 事件)不是这个回合的活动,不算进来。
  // 按请求认领:本回合发出的请求,回答与用量落在下一个回合开始之后(晚回来的旁问)也归本回合;
  // 落在本回合范围里、却属于更早请求的,归那个更早的回合。
  const late = new Set<number>();
  for (const r of replies.values()) {
    for (const x of [r.reply?.index, r.error?.index, r.usage?.index])
      if (x !== undefined) late.add(x);
    for (const retry of r.retries) late.add(retry.index);
  }
  const earlier = (e: AgentEvent | undefined) =>
    e !== undefined && "request" in e && typeof e.request === "number" && e.request < from;
  // 不用展开参数:一个回合几万次请求时会超出参数个数上限。
  let lastOwned = upTo - 1;
  for (const i of late) if (i > lastOwned) lastOwned = i;
  const own = partCost(
    events,
    from,
    lastOwned,
    (i) => (i < upTo ? events[i]?.type !== "usage" && !earlier(events[i]) : late.has(i)),
    opts.priceFor,
  );
  const children = kept.filter((s) => s.kind === "child" && (s.requests ?? 0) > 0);
  // 有子会话没读到时,它这次运行的花费不知道:合计按不完整处理,不写。
  const cost =
    own === undefined && children.length === 0
      ? undefined
      : children.some((s) => s.cost === undefined) ||
          (opts.children !== undefined && missingChild(events, from, upTo, opts.children))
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

/** 横条用的字符与颜色:没有颜色时也靠字符分得开。 */
const GLYPH: Record<TimelineKind, { cell: string; paint: (s: string) => string }> = {
  model: { cell: "█", paint: c.accent },
  tool: { cell: "▓", paint: c.success },
  retry: { cell: "▒", paint: c.notice },
  compaction: { cell: "█", paint: c.muted },
  side: { cell: "▒", paint: c.muted },
  child: { cell: "▒", paint: c.muted },
  prepare: { cell: "·", paint: c.subtle },
};

export const TIMELINE_LEGEND = "░ wait  █ model output  ▓ tool  ▒ retry, side  · prepare";

/** 一行:标签、按回合总时长缩放的横条、耗时、花费。超出回合结束的旁线画到边上并以 › 收尾。 */
function rowLine(
  row: TimelineRow,
  total: number,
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
  const scale = total > 0 ? cells / total : 0;
  const at = Math.max(0, Math.min(cells - 1, Math.floor(row.start * scale)));
  const end = Math.max(at + 1, Math.round((row.start + row.duration) * scale));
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
          Math.max(at, Math.round((row.start + row.wait) * scale)),
        );
  const bar =
    " ".repeat(at) +
    paint("░".repeat(waitEnd - at)) +
    paint(glyph.cell.repeat(Math.max(0, stop - waitEnd - (clipped ? 1 : 0)))) +
    (clipped ? paint("›") : "") +
    " ".repeat(cells - stop);
  const label = truncateToWidth(`${row.failed ? "✗ " : ""}${row.label}`, labelWidth, "…");
  const dur = fmtMs(Math.round(row.duration)).padStart(durWidth);
  const extra = (row.requests !== undefined ? ` ${row.requests} req` : "").padStart(reqWidth);
  const cost = costs ? (row.cost !== undefined ? fmtCost(row.cost) : "").padStart(costWidth) : "";
  const text = (s: string) => (row.kind === "prepare" ? c.subtle(s) : c.text(s));
  // 按显示宽度补齐:宽字符的工具名占两格。
  const padded = label + " ".repeat(Math.max(0, labelWidth - visibleWidth(label)));
  return `${text(padded)} ${bar} ${c.muted(dur)}${c.subtle(cost)}${c.subtle(extra)}`;
}

/** 检视器一页的正文行;width 是可用列数。 */
export function timelineLines(t: Timeline, width: number): string[] {
  if (t.rows.length === 0) return [c.subtle("Nothing in this turn has finished yet.")];
  const costs = t.rows.some((r) => r.cost !== undefined);
  const requests = t.rows.some((r) => r.requests !== undefined);
  return t.rows.map((r) => rowLine(r, t.total, width, costs, requests));
}
