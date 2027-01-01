// 回合结束行:用时、时刻、请求数与花费。全部从事件日志算出,实时与重开会话画在同一处,不落新事件。
// 每条事件只认一次边界;回合结束时才读这一回合的那一段日志,不按帧扫。
import { usageTotals } from "../src/cost.js";
import { type AgentEvent, isConversationRequest, isSideRequest } from "../src/events.js";
import type { TaskSessions } from "../src/subagent.js";
import { fmtDuration, plural } from "./inspector-format.js";
import { c, G } from "./theme.js";
import { childRuns, claimedMessages, missingChild, partCost, startedBy } from "./timeline.js";
import { Block } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { diffCommand } from "./tui-files.js";
import { childCost, costWithSub, fitParts, spendPrice } from "./tui-status.js";
import { type CommandEnd, ranAfterChange, turnsSeen, turnTotals } from "./turn-changes.js";
import { type Component, visibleWidth } from "./ui/index.js";

/** 短于这个时长的回合不留行:人一直看着,多一行只是占地方。 */
const SHOWN_FROM_MS = 10_000;
/**
 * 回合结束后这么久以内开始的压缩与续跑仍算这一回合。日志不记一次运行的起止,只能凭间隔:
 * 自动压缩紧跟着回答发出,手动压缩与下一次唤醒隔着人的动作或后台任务的时间。
 */
const NEAR_MS = 2_000;

type Turn = {
  /** 开始的那条消息,没有消息时是第一次请求。 */
  start: number;
  /** 最后一条属于这一回合的事件;用时与时刻取它的 at。 */
  last: number;
  /** 晚到的用量也归它,但不延长用时。 */
  to: number;
  /** 下一回合开始处;最后一个回合没有。 */
  end?: number;
  outcome?: "Done in" | "Interrupted after" | "Failed after" | "Stopped after";
  /** 回答之后还在做这一回合的收尾(自动压缩、独立审查)。 */
  tail: boolean;
  /** 根容器里属于这一回合的最后一块;结束行插在它后面。 */
  anchor?: Component | undefined;
  line?: Block | undefined;
};

const time = (event: AgentEvent | undefined): number => Date.parse(event?.at ?? "");

/** [from, to] 里开始的各次运行连同它们再派出的运行的花费;有一份读不出就不给。running:还有没跑完的。 */
function subCost(
  children: readonly TaskSessions[],
  from: number,
  to: number,
  priceFor: ReturnType<typeof spendPrice>,
): { cost: number | undefined; running: boolean } {
  let cost: number | undefined = 0;
  let running = false;
  const add = (part: number | undefined) => {
    cost = cost === undefined || part === undefined ? undefined : cost + part;
  };
  for (const child of children) {
    const events = child.log.events;
    for (const run of childRuns(events)) {
      const begin = time(run.start);
      if (!(begin >= from && begin <= to)) continue;
      // 没有下一条起止事实的还在跑。
      const end = run.to < events.length ? time(events[run.to]) : Number.POSITIVE_INFINITY;
      running ||= end === Number.POSITIVE_INFINITY;
      add(childCost(usageTotals(events.slice(run.from, run.to), priceFor, run.from)));
      const nested = subCost(child.childSessions(), begin, end, priceFor);
      add(nested.cost);
      running ||= nested.running;
    }
  }
  return { cost, running };
}

/** 结束时刻:当天只写时分,别的日子带日期;不随系统区域变。 */
function endedAt(at: number, today: Date): string {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  const clock = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return clock;
  const month = d.toLocaleString("en-US", { month: "short" });
  const year = d.getFullYear() === today.getFullYear() ? "" : ` ${d.getFullYear()}`;
  return `${month} ${d.getDate()}${year}, ${clock}`;
}

/** 与工具卡同一套记号:成功淡色,失败用朱,结果不明用副色的问号。 */
const ENDS: Record<CommandEnd, () => string> = {
  ok: () => G.ok,
  failed: () => c.danger(G.err),
  unknown: () => c.notice("?"),
  running: () => "left running",
};

/** 改完文件之后跑了几条命令、最后一条怎样。只说跑了什么,不说改对了没有。 */
function ranAfter(ran: ReturnType<typeof ranAfterChange>): string {
  if (!ran) return "";
  if (!ran.last) return "then no commands";
  const end = ENDS[ran.last]();
  if (ran.commands > 1) return `then ${ran.commands} commands, last ${end}`;
  return `then 1 command${ran.last === "running" ? "," : ""} ${end}`;
}

export class TurnLines {
  private claimed = 0;
  /** 可能开始下一回合的事件;下一次对话请求发出才算开始。 */
  private next: number | undefined;
  private turn: Turn | undefined;
  /** 后台子 agent 还在跑的回合:它们的花费归派出它们的回合,结束后重写那一行。 */
  private readonly unsettled = new Set<Turn>();
  private readonly lines = new Set<Block>();
  private readonly starts: number[] = [];
  private day = new Date().toDateString();

  constructor(private readonly ctx: TuiContext) {
    turnsSeen.set(ctx.log, this.starts);
  }

  private get events(): readonly AgentEvent[] {
    return this.ctx.log.events;
  }

  private near(turn: Turn, index: number): boolean {
    return time(this.ctx.log.at(index)) - time(this.ctx.log.at(turn.last)) <= NEAR_MS;
  }

  /** 事件画完之后喂进来:此刻根容器的末尾就是它所在的那一块。 */
  observe(e: AgentEvent, index: number): void {
    const { turn } = this;
    this.claimed += claimedMessages(e);
    switch (e.type) {
      case "user/message":
      case "custom/message":
        if (this.claimed > 0) this.claimed -= 1;
        else this.offer(index, e.type === "user/message");
        return;
      case "task/report":
        // 后台报告在回合之外送到时唤醒模型,是新的一段;运行途中送到的归当前回合。
        if (turn?.outcome && !this.near(turn, index)) this.offer(index, false);
        return;
      case "context/drop":
        if (e.note === "retry") this.offer(index, false);
        return;
      case "request":
        this.request(e, index);
        return;
    }
    if (!turn) return;
    if (e.type === "request/usage" && e.request >= turn.start) {
      turn.to = index;
      if (turn.line) this.draw(turn);
    }
    // 旁问与回合并行,它的用量与失败不属于回合。
    if ("request" in e && isSideRequest(this.ctx.log.at(e.request))) return;
    if (e.type === "ext/event") {
      // 独立审查由运行自己在结束前发起,/review 用的是另外两种 kind。
      if (e.source !== "review" || (e.kind !== "start" && e.kind !== "verdict")) return;
      if (e.kind === "start") turn.tail = true;
      this.touch(turn, index);
      if (e.kind === "verdict") turn.tail = false;
      return;
    }
    if (turn.outcome && !turn.tail) {
      // 打断先落盘,被打断的回答与工具结果随后才到:位置跟着走,用时不变。
      if ((e.type === "assistant/message" || e.type === "tool/result") && this.next === undefined)
        this.place(turn);
      return;
    }
    switch (e.type) {
      case "assistant/message":
        this.touch(turn, index);
        if (e.stopReason === "end") turn.outcome = "Done in";
        else if (e.stopReason === "aborted") turn.outcome = "Interrupted after";
        return;
      case "tool/executed":
      case "tool/result":
      case "request/usage":
      case "retry":
        this.touch(turn, index);
        return;
      case "compaction":
        this.touch(turn, index);
        turn.tail = false;
        return;
      case "request/error":
        this.close(turn, index, "Failed after");
        return;
      case "session/interrupt":
        this.close(turn, index, "Interrupted after");
        return;
      case "decision":
        if (e.slot === "termination") this.close(turn, index, "Stopped after");
        return;
    }
  }

  /** 一次运行结束,或历史回放到了末尾:写最后一回合的行。返回它怎样结束的;它在 from 之前就结束了(这次运行只是手动压缩之类)时为空。 */
  settle(from = 0): Turn["outcome"] {
    const today = new Date().toDateString();
    if (today !== this.day) {
      this.day = today;
      for (const line of this.lines) line.invalidate();
    }
    if (this.turn) this.draw(this.turn);
    return this.turn && this.turn.last >= from ? (this.turn.outcome ?? "Stopped after") : undefined;
  }

  /** 后台任务有变化。 */
  refresh(): void {
    for (const turn of [...this.unsettled]) this.draw(turn);
  }

  /** 与时间线同一条规则:连着几条消息时用户消息优先;隔开了的是另一回事,取后来的。 */
  private offer(index: number, user: boolean): void {
    const held = this.next === undefined ? undefined : this.events[this.next];
    if (user || held?.type !== "user/message" || time(this.events[index]) - time(held) > NEAR_MS)
      this.next = index;
  }

  private request(e: Extract<AgentEvent, { type: "request" }>, index: number): void {
    this.claimed = 0;
    if (e.reason === "side" || e.reason === "branch-summary") return;
    const { turn } = this;
    const conversation = isConversationRequest(e);
    if (this.next === undefined && turn && (!turn.outcome || this.near(turn, index))) {
      this.touch(turn, index);
      turn.tail = !conversation && turn.outcome !== undefined;
      if (conversation) delete turn.outcome;
    } else if (conversation) {
      // 同一次运行里接着开始的下一回合:上一行在这里补上。
      const start = this.next ?? index;
      if (turn) {
        turn.end = start;
        this.draw(turn);
      }
      this.turn = { start, last: index, to: index, tail: false };
      this.starts.push(start);
      this.next = undefined;
      this.place(this.turn);
    } else if (turn) turn.tail = false;
  }

  private touch(turn: Turn, index: number): void {
    turn.last = index;
    turn.to = index;
    this.place(turn);
  }

  private close(turn: Turn, index: number, outcome: NonNullable<Turn["outcome"]>): void {
    this.touch(turn, index);
    turn.outcome ??= outcome;
    turn.tail = false;
  }

  private place(turn: Turn): void {
    const tail = this.ctx.root.children.at(-1);
    if (tail !== turn.line) turn.anchor = tail;
  }

  private draw(turn: Turn): void {
    const { root } = this.ctx;
    if (turn.line) {
      root.removeChild(turn.line);
      this.lines.delete(turn.line);
      turn.line = undefined;
    }
    this.unsettled.delete(turn);
    const ended = time(this.events[turn.last]);
    const duration = ended - time(this.events[turn.start]);
    if (!(duration >= SHOWN_FROM_MS)) return;
    const { requests, cost } = this.account(turn, ended);
    const changes = this.changes(turn);
    const line = new Block(
      (width) => {
        const { files, ran } = changes();
        const head = `${turn.outcome ?? "Stopped after"} ${fmtDuration(duration)}`;
        const at = endedAt(ended, new Date());
        const sent = plural(requests, "request");
        const spent = cost ?? "";
        // 放不下时先省请求数,再省时刻,然后是命令段;它接着文件段说,不单独出现。
        const full = [files && ran, ""]
          .flatMap((last) => [
            [head, at, sent, spent, files, last],
            [head, at, spent, files, last],
            [head, spent, files, last],
          ])
          .map((parts) => parts.filter(Boolean).join(" · "))
          .find((line) => visibleWidth(line) <= width);
        return c.subtle(full ?? fitParts([head, files], width));
      },
      // 改了几行要读副本再比较:这一行没露出来就不算。
      { rows: () => 1 },
    );
    line.onClick = () => {
      if (!changes().files) return false;
      diffCommand(this.ctx, turn.start);
      return true;
    };
    turn.line = line;
    this.lines.add(line);
    root.insertAfter(turn.anchor, line, turn.last);
  }

  /** 这一回合改了几个文件、几行,改完之后跑了什么。算过就记着,折行与重画不再读盘。 */
  private changes(turn: Turn): () => { files: string; ran: string } {
    let known: { files: string; ran: string } | undefined;
    return () => {
      if (known) return known;
      const { log } = this.ctx;
      const span = { from: turn.start, to: turn.end ?? log.events.length };
      const files = turnTotals(log, span);
      known = { files, ran: files && ranAfter(ranAfterChange(log, span)) };
      return known;
    };
  }

  /** 请求数是主会话自己的;花费分主会话与子 agent 两段,与状态栏、退出行同一种写法。 */
  private account(turn: Turn, ended: number): { requests: number; cost: string | undefined } {
    const { events, ctx } = this;
    const { start, to } = turn;
    // 旁问、目标评估与缓存保活不是这一回合引起的。
    const owned = (index: number) => {
      const e = events[index] as AgentEvent;
      if (e.type === "usage" || (e.type === "request" && e.reason === "side")) return false;
      const request = "request" in e ? e.request : undefined;
      return request === undefined || (request >= start && !isSideRequest(events[request]));
    };
    let requests = 0;
    for (let i = start; i <= to; i++) if (events[i]?.type === "request" && owned(i)) requests += 1;
    const priceFor = spendPrice(ctx);
    const own = partCost(events, start, to, owned, priceFor);
    const children = ctx.deps.tasks?.childSessions() ?? [];
    const sub = subCost(children, time(events[start]), ended, priceFor);
    if (sub.running) this.unsettled.add(turn);
    const started = new Set(
      children.flatMap((child) => childRuns(child.log.events).flatMap(startedBy)),
    );
    const whole =
      own !== undefined && sub.cost !== undefined && !missingChild(events, start, to + 1, started);
    return { requests, cost: whole ? costWithSub(own, sub.cost) : undefined };
  }
}
