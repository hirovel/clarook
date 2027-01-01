// 目标模式:用户给一个完成条件,每一轮自然结束后用同一前缀发一次评估(Agent.ask,记为 side 请求),
// 未达成就以一条 source goal 的自定义消息开下一轮。每次变化追加一条 ext/event(source goal);
// 重新打开会话时,日志里没结束的目标以暂停状态接回,不发请求,等用户下一条消息。
// 控制器不认识界面:依赖由宿主注入,现在只有 TUI 接线。
import type { Agent, AgentRunNotice } from "../src/agent.js";
import { type AgentEvent, now, sideRequestAsking, sideRequestText } from "../src/events.js";
import { isNavigation } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import type { TaskSessions } from "../src/subagent.js";
import { firstLine, lastVerdict, looseBoolean, oneLine } from "./review.js";

export const GOAL_SOURCE = "goal";
/** 连续这么多个目标轮没有成功的工具调用就暂停。 */
const GOAL_IDLE_ROUNDS = 3;

const GOAL_CHECK_LEAD = "Goal check from the harness, not a message from the user.";

/** 重新打开的会话接回目标时记下的暂停原因。 */
const GOAL_REOPENED = "the session was reopened";

/** 评估请求末尾那条 user 消息。 */
export const goalCheckPrompt = (condition: string) =>
  `${GOAL_CHECK_LEAD} Judge only from the conversation so far whether this condition now holds. Do not call tools.\nCondition: ${condition}\nReply with JSON only: {"met": boolean, "impossible": boolean, "reason": string}`;

/** 未达成时开下一轮的消息。 */
export const goalContinuation = (reason: string, condition: string) =>
  `Automated goal check, not a message from the user. The goal is not met yet: ${reason}\nGoal: ${condition}\nContinue working toward it. Stop when it holds, or say why it cannot.`;

/** 这条请求是不是目标评估:请求事件尾部记着它问的那句话,发出那一刻就认得出,不等结论。 */
export const isGoalCheck = (request: AgentEvent | undefined): boolean =>
  sideRequestText(request)?.startsWith(GOAL_CHECK_LEAD) === true;

export type GoalVerdict = { met: boolean; impossible: boolean; reason: string };

/** 评估理由的上限(字符);超出的截断,末尾一个省略号。 */
const GOAL_REASON_MAX = 500;

/**
 * 理由是模型输出,会进下一轮的自动消息,也上屏幕:所有空白(含换行)压成一个空格,截到上限。
 * 一行写不出能冒充 Goal: 或 User: 的新行;很长的理由也不会每轮原样再发。
 */
const goalReason = (text: string) => oneLine(text, GOAL_REASON_MAX);

/** met 必须有;impossible 缺省为假;reason 缺省为空。最后一个形状对的对象算数。 */
function parseGoalVerdict(text: string): GoalVerdict | undefined {
  return lastVerdict(text, (value) => {
    const v = value as Record<string, unknown> | null;
    const met = looseBoolean(v?.met);
    if (met === undefined) return undefined;
    const impossible = v?.impossible === undefined ? false : looseBoolean(v.impossible);
    if (impossible === undefined) return undefined;
    if (v?.reason !== undefined && typeof v.reason !== "string") return undefined;
    return { met, impossible, reason: goalReason((v?.reason as string | undefined) ?? "") };
  });
}

export type GoalEnd = "met" | "impossible" | "cleared" | "navigated";
export type GoalState = {
  condition: string;
  phase: "active" | "checking" | "paused" | "ended";
  /** 目标开着时以 idle 结束的轮数。 */
  round: number;
  /** 连续没有成功工具调用的轮数。 */
  idle: number;
  /** paused 或 ended 的原因。 */
  reason?: string;
  ended?: GoalEnd;
  /** 子任务还在跑,这一轮的评估等它们回报之后的那一轮。 */
  waiting: boolean;
  last?: GoalVerdict & { round: number };
  /** 评估请求在日志里的下标,花费从日志里这些请求的用量算。 */
  checks: number[];
};

export type GoalDeps = {
  log: EventLog;
  agent: Pick<Agent, "ask" | "sendMessage" | "allowExtensionWork" | "running" | "activityReceipt">;
  /**
   * 本会话的子任务持有者。还有没结束的子任务,或有结束了却还没投递的回报(Esc 之后内核扣住、不开回合),
   * 都不评估:评估看不到回报。它的变化通知让 notify 模式下回报之后没有回合跟上时也能补评。
   */
  tasks?: Pick<TaskSessions, "busy" | "pendingReports" | "subscribe">;
  /** 状态变了:宿主重画状态栏。 */
  changed?: () => void;
  /** 记录失败之类没有别处可报的错误。 */
  report?: (message: string) => void;
  /** 一次自然结束之后目标这边已经办完、而且没有开新一轮:宿主可以让别的自动工作(循环提示)接着开工。 */
  settled?: () => void;
};

/** 由用户明确发起的工作:只有它能让暂停的目标或循环恢复。 */
export const USER_WORK: ReadonlySet<AgentRunNotice["source"]> = new Set([
  "user",
  "queued",
  "retry",
]);

/** 结束通知是被等待的:run 放到活动彻底清空之后,接着跑的排队消息或后台回报先开工。 */
export function afterActivity(
  agent: Pick<Agent, "activityReceipt">,
  notice: AgentRunNotice,
  run: () => void,
): void {
  const next = () => queueMicrotask(run);
  const receipt = agent.activityReceipt;
  if (receipt?.id === notice.id) receipt.completion.then(next, next);
  else next();
}

export class GoalController {
  private goal: GoalState | undefined;
  private check: AbortController | undefined;
  private from = 0;
  /** 评估被一项不是回合的活动(用户 shell、手动压缩)打断:那项活动结束后重评。 */
  private dropped = false;
  /** 已排定、还没开始的评估;与 checking 一起算作目标在占用这次空闲。 */
  private scheduled = false;
  private stopped = false;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeTasks: (() => void) | undefined;

  constructor(private readonly deps: GoalDeps) {
    // 换到历史上的另一处:对话不再是设目标时那条,目标就此结束。
    this.unsubscribe = deps.log.subscribe((event) => {
      if (isNavigation(event) && this.live) queueMicrotask(() => this.end("navigated"));
    });
    this.unsubscribeTasks = deps.tasks?.subscribe(() => this.tasksChanged());
  }

  get state(): Readonly<GoalState> | undefined {
    return this.goal;
  }

  /** 这次空闲归目标:评估已排定或正在进行。循环提示据此让路。 */
  get busy(): boolean {
    return this.scheduled || this.goal?.phase === "checking";
  }

  /** 进行中或暂停中的目标。 */
  get live(): boolean {
    return this.goal !== undefined && this.goal.phase !== "ended";
  }

  /** 设目标(替换旧的)并授予自动接续许可;开第一轮由调用方以普通用户消息完成。 */
  set(condition: string): void {
    this.deps.agent.allowExtensionWork();
    this.abortCheck();
    this.goal = { condition, phase: "active", round: 0, idle: 0, waiting: false, checks: [] };
    this.record("set", { condition });
  }

  /**
   * 重新打开的会话里接回日志中没结束的目标:暂停状态,轮数与评估花费从零算,不授予自动接续许可。
   * 记一条带 restored 的 pause,对话据它画“接回”那一行;下一条用户消息照常恢复。
   */
  restore(condition: string): void {
    this.goal = {
      condition,
      phase: "paused",
      round: 0,
      idle: 0,
      reason: GOAL_REOPENED,
      waiting: false,
      checks: [],
    };
    this.record("pause", { round: 0, reason: GOAL_REOPENED, condition, restored: true });
  }

  clear(): boolean {
    if (!this.live) return false;
    const occupied = this.busy;
    this.end("cleared");
    // 清除取消了一次进行中或已排定的评估:目标不再占着这次空闲,欠着的循环提示现在补跑。
    if (occupied && !this.deps.agent.running) this.deps.settled?.();
    return true;
  }

  /** 评估进行中按 Esc:取消评估并暂停。 */
  interrupt(): boolean {
    if (this.goal?.phase !== "checking") return false;
    this.abortCheck();
    this.pause("the check was cancelled with Esc");
    return true;
  }

  /** 界面停止:取消进行中的评估,此后不再动作。日志里不追加,重新打开时以暂停接回。 */
  stop(): void {
    this.stopped = true;
    this.abortCheck();
    this.unsubscribe();
    this.unsubscribeTasks?.();
  }

  /**
   * 子任务有变化。因子任务没结束而推迟的评估,等它们都结束、会话空闲时补做一次。
   * 持有者的通知先唤醒 Agent(continue 模式下回报会开一轮),这里再排一个微任务:
   * 那一轮已经开始就不评,留给它结束时;notify 模式下没有回合跟上,这里评。
   */
  private tasksChanged(): void {
    const g = this.goal;
    if (this.stopped || !g?.waiting || g.phase !== "active") return;
    queueMicrotask(() => {
      if (this.goal !== g || !g.waiting || this.tasksBusy() || this.deps.agent.running) return;
      this.evaluate(g);
    });
  }

  onRun(notice: AgentRunNotice): void {
    if (this.stopped) return;
    if (notice.phase === "start") {
      // 任何新活动开始时进行中的评估都作废:它看的是旧前缀,新一轮结束时再评。
      if (this.goal?.phase === "checking") {
        this.abortCheck();
        this.goal.phase = "active";
        this.dropped = notice.purpose !== "turn";
        this.deps.changed?.();
      }
      if (notice.purpose === "turn") this.from = this.deps.log.events.length;
      return;
    }
    const g = this.goal;
    if (!g || g.phase === "ended" || g.phase === "checking") return;
    if (notice.purpose !== "turn") {
      // 只有那项活动正常结束才重评;被 Esc 停下时内核已撤销自动接续,照被停下的一轮暂停目标。
      if (this.dropped && g.phase === "active") {
        if (notice.error === undefined && notice.outcome === "idle") this.settle(g, notice);
        else this.pause(stopReason(notice));
      }
      this.dropped = false;
      return;
    }
    this.dropped = false;
    const finished = notice.error === undefined && notice.outcome === "idle";
    if (g.phase === "paused") {
      if (!finished || !USER_WORK.has(notice.source)) return;
      g.phase = "active";
      g.idle = 0;
      delete g.reason;
      this.record("resume", { round: g.round });
    }
    if (!finished) {
      this.pause(stopReason(notice));
      return;
    }
    g.round++;
    g.idle = this.progressed() ? 0 : g.idle + 1;
    this.deps.changed?.();
    this.settle(g, notice);
  }

  private settle(g: GoalState, notice: AgentRunNotice): void {
    this.scheduled = true;
    afterActivity(this.deps.agent, notice, () => this.evaluate(g));
  }

  private tasksBusy(): boolean {
    const tasks = this.deps.tasks;
    return tasks !== undefined && (tasks.busy || tasks.pendingReports);
  }

  private progressed(): boolean {
    const events = this.deps.log.events;
    for (let i = this.from; i < events.length; i++) {
      const e = events[i];
      if (e?.type === "tool/result" && !e.isError && e.outcome !== "unknown") return true;
    }
    return false;
  }

  private evaluate(g: GoalState): void {
    this.scheduled = false;
    if (this.stopped) return;
    // 另一项活动已经接着开始(排队的消息、后台回报):它结束时再评。
    if (this.deps.agent.running) return;
    if (this.goal !== g || g.phase !== "active") {
      this.deps.settled?.();
      return;
    }
    if (this.tasksBusy()) {
      g.waiting = true;
      this.deps.changed?.();
      this.deps.settled?.();
      return;
    }
    g.waiting = false;
    g.phase = "checking";
    this.deps.changed?.();
    const abort = new AbortController();
    this.check = abort;
    const log = this.deps.log;
    const from = log.events.length;
    const discarded = () =>
      abort.signal.aborted || this.stopped || this.goal !== g || g.phase !== "checking";
    const prompt = goalCheckPrompt(g.condition);
    this.deps.agent.ask(prompt, abort.signal).then(
      ({ request, turn }) => {
        if (discarded() || turn.stopReason === "aborted" || this.deps.agent.running) return;
        this.check = undefined;
        g.checks.push(request);
        const verdict = turn.toolCalls.length ? undefined : parseGoalVerdict(turn.text);
        if (turn.toolCalls.length)
          this.pause("the check replied with a tool call instead of a verdict", request);
        else if (!verdict) this.pause("the check reply had no readable verdict", request);
        else this.judged(g, verdict, request);
        if (!this.deps.agent.running) this.deps.settled?.();
      },
      (error: unknown) => {
        if (discarded()) return;
        this.check = undefined;
        // 同时在路上的 /btw 也是 side 请求:按问的原文认自己那条。
        const index = sideRequestAsking(log.events, from, prompt);
        if (index !== undefined) g.checks.push(index);
        this.pause(`the check failed: ${firstLine(errorMessage(error))}`, index);
        this.deps.settled?.();
      },
    );
  }

  private judged(g: GoalState, verdict: GoalVerdict, request: number): void {
    g.last = { ...verdict, round: g.round };
    this.record("verdict", { round: g.round, ...verdict, request });
    if (verdict.met || verdict.impossible) {
      this.end(verdict.met ? "met" : "impossible", verdict.reason);
      return;
    }
    if (g.idle >= GOAL_IDLE_ROUNDS) {
      this.pause(`${GOAL_IDLE_ROUNDS} rounds in a row without a successful tool call`);
      return;
    }
    g.phase = "active";
    try {
      this.deps.agent.sendMessage(
        {
          source: GOAL_SOURCE,
          customType: "continue",
          display: true,
          text: goalContinuation(verdict.reason || "no reason given", g.condition),
          details: { round: g.round + 1 },
        },
        { triggerTurn: true },
      );
    } catch {
      // 内核的拒绝原文是给扩展作者的,不当暂停原因;这里实际是自动接续被撤销或会话不能开工。
      this.pause(
        "the next round could not start: automatic work is paused until your next message",
      );
      return;
    }
    this.deps.changed?.();
  }

  private pause(reason: string, request?: number): void {
    const g = this.goal;
    if (!g || g.phase === "ended") return;
    g.phase = "paused";
    g.reason = reason;
    g.waiting = false;
    this.record("pause", { round: g.round, reason, ...(request !== undefined && { request }) });
    this.deps.changed?.();
  }

  private end(how: GoalEnd, reason?: string): void {
    const g = this.goal;
    if (!g || g.phase === "ended") return;
    this.abortCheck();
    g.phase = "ended";
    g.ended = how;
    g.waiting = false;
    if (reason) g.reason = reason;
    else delete g.reason;
    this.record("end", { how, rounds: g.round, ...(reason && { reason }) });
    this.deps.changed?.();
  }

  private abortCheck(): void {
    this.check?.abort();
    this.check = undefined;
  }

  private record(kind: string, payload: Record<string, unknown>): void {
    try {
      this.deps.log.append({ type: "ext/event", at: now(), source: GOAL_SOURCE, kind, payload });
    } catch (error) {
      this.deps.report?.(`Goal ${kind} was not saved: ${errorMessage(error)}`);
    }
  }
}

/** 暂停原因里点名停下的是什么:评估中跑的 shell 或压缩不是一轮。 */
const WORK: Record<AgentRunNotice["purpose"], string> = {
  turn: "the turn",
  local: "the shell command",
  compact: "the compaction",
  "branch-summary": "the branch summary",
};

function stopReason(notice: AgentRunNotice): string {
  const work = WORK[notice.purpose];
  if (notice.error !== undefined) return `${work} failed: ${firstLine(errorMessage(notice.error))}`;
  const outcome = notice.outcome;
  if (outcome === "aborted") return `${work} was stopped with Esc`;
  if (outcome && typeof outcome === "object") return `${work} stopped: ${outcome.stopped}`;
  return `${work} did not finish`;
}

type GoalEvent = Extract<AgentEvent, { type: "ext/event" }>;

/** 日志里最后一个目标还没结束时返回它的条件;重新打开的会话据此接回。日志只追加,压缩不删这些事件。 */
export function unfinishedGoal(events: readonly AgentEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type !== "ext/event" || e.source !== GOAL_SOURCE) continue;
    if (e.kind === "end") return undefined;
    if (e.kind === "set") return String(e.payload.condition);
  }
  return undefined;
}

/** 对话里的一行;主屏与检视器共用。 */
export function goalLine(
  e: GoalEvent,
): { tone: "notice" | "danger" | "subtle"; text: string } | undefined {
  const p = e.payload;
  const reason = typeof p.reason === "string" && p.reason ? `: ${p.reason}` : "";
  switch (e.kind) {
    case "set":
      return { tone: "notice", text: `· Goal set: ${String(p.condition)}` };
    case "verdict":
      return p.met
        ? { tone: "subtle", text: `· Goal check · round ${p.round} · met${reason}` }
        : p.impossible
          ? { tone: "danger", text: `· Goal check · round ${p.round} · impossible${reason}` }
          : { tone: "notice", text: `· Goal check · round ${p.round} · not met${reason}` };
    case "pause":
      if (p.restored === true)
        return {
          tone: "notice",
          text: `· Goal restored, paused: ${String(p.condition)} · your next message resumes it · /goal clear drops it`,
        };
      return {
        tone: "notice",
        text: `· Goal paused${reason} · your next message resumes it · /goal clear ends it`,
      };
    case "resume":
      return { tone: "subtle", text: "· Goal resumed · checked again when this turn ends" };
    case "end": {
      const rounds = `${p.rounds} round${p.rounds === 1 ? "" : "s"}`;
      if (p.how === "met") return { tone: "subtle", text: `· Goal met after ${rounds}` };
      if (p.how === "impossible")
        return { tone: "danger", text: `· Goal ended as impossible after ${rounds}${reason}` };
      if (p.how === "navigated")
        return {
          tone: "notice",
          text: "· Goal ended: the session moved to another point in its history · /goal CONDITION sets it again",
        };
      return { tone: "subtle", text: "· Goal cleared" };
    }
  }
  return undefined;
}

/** /pipeline 的 Loop 站第二行:盒子窄,只给阶段与轮次;没有进行中或暂停的目标时为空。 */
export function goalReading(g: Readonly<GoalState> | undefined): string | undefined {
  if (!g || g.phase === "ended") return undefined;
  if (g.phase === "paused") return "goal paused";
  if (g.phase === "checking") return `goal check ${g.round}`;
  if (g.waiting) return "goal waiting";
  return `goal round ${g.round + 1}`;
}
