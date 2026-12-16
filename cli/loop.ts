// 循环提示:用户给一个间隔和一段纯文本,到点时以一条普通 user 消息开一轮(前缀写明循环编号与间隔)。
// 提示是用户自己写、自己排的,所以按用户消息送给模型,不带扩展数据的前言;
// 那一轮的来源仍是自动的(extension),不算用户的下一条消息,不恢复暂停的目标与循环。
// 正在跑或自动接续被撤销(Esc、上限)时只记“欠一次”,空闲后一轮一轮补;错过多少次都只补一次。
// 状态只活在设它的界面里;开始、触发(被拒时另记 refused)、停止各追加一条 ext/event(source loop),只供显示,重新打开不恢复。
// 时钟与计时器可注入,测试用假时钟;不认识界面,宿主注入依赖。
import type { Agent, AgentRunNotice } from "../src/agent.js";
import { type AgentEvent, now as stamp } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";

export const LOOP_SOURCE = "loop";
export const LOOP_MIN_MS = 60_000;
export const LOOP_MAX_MS = 24 * 60 * 60_000;
/** 状态栏倒计时按分钟显示;每 30 秒重画一次就够,不逐秒重画。 */
export const LOOP_REFRESH_MS = 30_000;

export type Timer = { clear(): void };
export type LoopSpec = { intervalMs: number; label: string; prompt: string };

const UNIT = { s: 1000, m: 60_000, h: 3_600_000 } as const;

/** `5m PROMPT` → 间隔与提示;不合格时返回原因,不建任何东西。 */
export function parseLoop(arg: string): LoopSpec | { error: string } {
  const match = /^(\S+)\s+([\s\S]+)$/.exec(arg.trim());
  if (!match)
    return { error: "Usage: /loop INTERVAL PROMPT, for example /loop 5m check the build" };
  const [, interval = "", rest = ""] = match;
  const parts = /^(\d+)([smh])$/.exec(interval);
  if (!parts)
    return {
      error: `The interval ${interval} needs a whole number and a unit (s, m or h), for example 5m.`,
    };
  const intervalMs = Number(parts[1]) * UNIT[parts[2] as keyof typeof UNIT];
  if (intervalMs < LOOP_MIN_MS) return { error: "The interval must be at least 60s." };
  if (intervalMs > LOOP_MAX_MS) return { error: "The interval must be at most 24h." };
  const prompt = rest.trim();
  if (prompt.startsWith("/"))
    return {
      error: "Loop prompts are plain text. Commands, templates and skills are not run by a loop.",
    };
  return { intervalMs, label: interval, prompt };
}

/** 发给模型的正文:一条 user 消息的全文。 */
export const loopText = (id: number, label: string, prompt: string) =>
  `[Loop #${id} · every ${label}] ${prompt}`;

export type LoopState = {
  id: number;
  label: string;
  intervalMs: number;
  prompt: string;
  /** 下一个到点时刻(毫秒,注入的时钟)。 */
  nextAt: number;
  fired: number;
  /** 欠的那一次;错过多次也只欠一次。 */
  owed: boolean;
  /** 它开的每一轮在日志里的事件范围,用来算请求数与花费。 */
  runs: { from: number; to?: number }[];
};

export type LoopDeps = {
  log: EventLog;
  agent: Pick<Agent, "sendUserMessage" | "allowExtensionWork" | "running" | "activityReceipt">;
  now?: () => number;
  setTimer?: (run: () => void, delayMs: number) => Timer;
  /** 现在能不能开自动的一轮:界面在准备输入、会话不活跃时为假。 */
  ready?: () => boolean;
  /** 目标模式占着这次空闲(评估排定或进行中):先让目标。 */
  yieldTo?: () => boolean;
  changed?: () => void;
  report?: (message: string) => void;
};

const EXPLICIT: ReadonlySet<AgentRunNotice["source"]> = new Set(["user", "queued", "retry"]);
const NAVIGATION: ReadonlySet<string> = new Set(["context/select", "context/branch"]);

export class LoopController {
  private loops: LoopState[] = [];
  private timers = new Map<number, Timer>();
  private refresh: Timer | undefined;
  private nextId = 1;
  /** 自动接续被撤销(Esc、上限、错误):欠的等用户下一轮自然结束再补。 */
  private pausedFlag = false;
  /** 正在跑的那一轮是哪个循环开的。 */
  private current: { loop: LoopState; activity: string | undefined } | undefined;
  private stopped = false;
  private readonly now: () => number;
  private readonly setTimer: (run: () => void, delayMs: number) => Timer;
  private readonly unsubscribe: () => void;

  constructor(private readonly deps: LoopDeps) {
    this.now = deps.now ?? Date.now;
    this.setTimer =
      deps.setTimer ??
      ((run, delayMs) => {
        const timer = setTimeout(run, delayMs);
        timer.unref?.();
        return { clear: () => clearTimeout(timer) };
      });
    // 与目标一致:换到历史上的另一处,循环随设它时的那条对话一起结束。
    this.unsubscribe = deps.log.subscribe((event) => {
      if (NAVIGATION.has(event.type) && this.loops.length)
        queueMicrotask(() => this.stopAll("the session moved to another point in its history"));
    });
  }

  get list(): readonly Readonly<LoopState>[] {
    return this.loops;
  }

  get paused(): boolean {
    return this.pausedFlag;
  }

  clock(): number {
    return this.now();
  }

  /** 建一个循环,并立即按到点的同一条路径跑第一次。 */
  start(spec: LoopSpec): LoopState {
    this.deps.agent.allowExtensionWork();
    this.pausedFlag = false;
    const loop: LoopState = {
      id: this.nextId++,
      label: spec.label,
      intervalMs: spec.intervalMs,
      prompt: spec.prompt,
      nextAt: this.now() + spec.intervalMs,
      fired: 0,
      owed: false,
      runs: [],
    };
    this.loops.push(loop);
    this.record("start", {
      id: loop.id,
      interval: spec.label,
      intervalMs: spec.intervalMs,
      prompt: spec.prompt,
    });
    this.arm(loop);
    this.armRefresh();
    this.due(loop);
    return loop;
  }

  /** 停一个;id 缺省停全部。返回停了几个。 */
  stop(id?: number, reason = USER_STOP): number {
    const targets = this.loops.filter((loop) => id === undefined || loop.id === id);
    for (const loop of targets) this.remove(loop, reason);
    return targets.length;
  }

  /** 界面停止:清掉全部计时器,不写日志;重新打开时按“随上次运行结束”显示。 */
  /** 用户要求停下自动工作(空闲时按 Esc 取消了目标评估):与一轮被停下同样暂停,下一条消息之后恢复。 */
  pause(): void {
    if (this.pausedFlag) return;
    this.pausedFlag = true;
    this.deps.changed?.();
  }

  dispose(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) timer.clear();
    this.timers.clear();
    this.refresh?.clear();
    this.refresh = undefined;
    this.unsubscribe();
  }

  onRun(notice: AgentRunNotice): void {
    if (this.stopped) return;
    if (notice.phase === "start") {
      if (this.current && this.current.activity === undefined) this.current.activity = notice.id;
      return;
    }
    const mine = this.current?.activity === notice.id ? this.current : undefined;
    if (mine) {
      this.current = undefined;
      const run = mine.loop.runs.at(-1);
      if (run) run.to = this.deps.log.events.length;
    }
    const idle = notice.error === undefined && notice.outcome === "idle";
    if (mine && !idle && notice.outcome !== "aborted") {
      // 循环开的一轮出错或被上限停住:这个循环停下;用户的 Esc 只暂停。
      this.remove(mine.loop, stopReason(notice));
    }
    if (!idle) {
      // 内核此时撤销了自动接续:欠的等下一次明确的工作。
      if (notice.purpose === "turn" || notice.error !== undefined) this.pausedFlag = true;
      this.deps.changed?.();
      return;
    }
    if (EXPLICIT.has(notice.source)) this.pausedFlag = false;
    this.settle(notice);
  }

  /**
   * 空闲时补欠的一次:唯一决定循环能否开新一轮的地方。
   * 不在跑、目标不占这次空闲、没有暂停、界面就绪,才开编号最小的那个;一次只开一轮。
   */
  drain(): void {
    if (this.stopped || this.pausedFlag || this.deps.agent.running) return;
    if (this.deps.yieldTo?.() || this.deps.ready?.() === false) return;
    const loop = this.loops.find((candidate) => candidate.owed);
    if (loop) this.fire(loop);
  }

  private settle(notice: AgentRunNotice): void {
    const next = () => queueMicrotask(() => this.drain());
    const receipt = this.deps.agent.activityReceipt;
    if (receipt?.id === notice.id) receipt.completion.then(next, next);
    else next();
  }

  private arm(loop: LoopState): void {
    this.timers.get(loop.id)?.clear();
    this.timers.set(
      loop.id,
      this.setTimer(
        () => {
          // 从上一个到点时刻往后排,不从触发时刻算;跳过已经过去的点。
          const at = this.now();
          while (loop.nextAt <= at) loop.nextAt += loop.intervalMs;
          this.arm(loop);
          this.due(loop);
        },
        Math.max(0, loop.nextAt - this.now()),
      ),
    );
  }

  private armRefresh(): void {
    if (this.refresh || this.stopped) return;
    this.refresh = this.setTimer(() => {
      this.refresh = undefined;
      if (!this.loops.length) return;
      this.deps.changed?.();
      this.armRefresh();
    }, LOOP_REFRESH_MS);
  }

  private due(loop: LoopState): void {
    if (this.stopped || !this.loops.includes(loop)) return;
    loop.owed = true;
    this.deps.changed?.();
    this.drain();
  }

  private fire(loop: LoopState): void {
    const from = this.deps.log.events.length;
    const text = loopText(loop.id, loop.label, loop.prompt);
    // fire 记在 user 消息之前、紧挨着它,带同一段正文:对话与花费上限的拒绝据此认出这是循环的一轮。
    // 内核在追加 user 消息的同一次调用里才决定收不收,fire 只能先记;被拒时紧跟一条 refused 说明这次没发出,
    // 同一个编号留给下一次。
    const fired = loop.fired + 1;
    this.record("fire", { id: loop.id, fired, text });
    try {
      this.deps.agent.sendUserMessage(text);
    } catch {
      // 自动接续不被允许:仍欠着,等用户下一轮。内核的拒绝原文是给扩展作者的,不记。
      this.record("refused", { id: loop.id, fired, reason: REFUSED });
      this.pausedFlag = true;
      this.deps.changed?.();
      return;
    }
    loop.owed = false;
    loop.fired++;
    loop.runs.push({ from });
    this.current = { loop, activity: this.deps.agent.activityReceipt?.id };
    this.deps.changed?.();
  }

  private remove(loop: LoopState, reason: string): void {
    if (!this.loops.includes(loop)) return;
    this.loops = this.loops.filter((candidate) => candidate !== loop);
    this.timers.get(loop.id)?.clear();
    this.timers.delete(loop.id);
    if (!this.loops.length) {
      this.refresh?.clear();
      this.refresh = undefined;
    }
    this.record("stop", { id: loop.id, reason });
    this.deps.changed?.();
  }

  private stopAll(reason: string): void {
    for (const loop of [...this.loops]) this.remove(loop, reason);
  }

  private record(kind: string, payload: Record<string, unknown>): void {
    try {
      this.deps.log.append({ type: "ext/event", at: stamp(), source: LOOP_SOURCE, kind, payload });
    } catch (error) {
      this.deps.report?.(`Loop ${kind} was not saved: ${errorMessage(error)}`);
    }
  }
}

const firstLine = (text: string) => text.split("\n")[0] ?? text;

function stopReason(notice: AgentRunNotice): string {
  if (notice.error !== undefined) return `its run failed: ${firstLine(errorMessage(notice.error))}`;
  const outcome = notice.outcome;
  if (outcome && typeof outcome === "object") return `its run stopped: ${outcome.stopped}`;
  return "its run did not finish";
}

type LoopEvent = Extract<AgentEvent, { type: "ext/event" }>;

/** 日志里开始了、没停的循环编号;重新打开的会话据此显示一行说明。 */
export function unfinishedLoops(events: readonly AgentEvent[]): number[] {
  const open = new Set<number>();
  for (const e of events) {
    if (e.type !== "ext/event" || e.source !== LOOP_SOURCE) continue;
    const id = Number(e.payload.id);
    if (e.kind === "start") open.add(id);
    else if (e.kind === "stop") open.delete(id);
  }
  return [...open];
}

/** 这条 user 消息是不是循环开的一轮:紧挨在它前面的是循环的 fire 事件,记着同一段正文。 */
export function isLoopRun(events: readonly AgentEvent[], index: number): boolean {
  const e = events[index];
  const before = events[index - 1];
  return (
    e?.type === "user/message" &&
    before?.type === "ext/event" &&
    before.source === LOOP_SOURCE &&
    before.kind === "fire" &&
    before.payload.text === e.text
  );
}

/** 最近一条 user 消息是循环开的:请求被拒时不对它说“你的消息留在对话里”。 */
export function lastUserMessageIsLoopRun(events: readonly AgentEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--)
    if (events[i]?.type === "user/message") return isLoopRun(events, i);
  return false;
}

/** 到点那次没发出去时记下的原因。 */
const REFUSED = "automatic work is paused until your next message";

/** 用户自己停的:记在事件里的原因,对话里那一行据它换写法。 */
const USER_STOP = "/loop stop";

/** 对话里的一行;触发那一次由紧跟的 user 消息画成自动的一行,这里不重复。 */
export function loopLine(
  e: LoopEvent,
): { tone: "notice" | "danger" | "subtle"; text: string } | undefined {
  const p = e.payload;
  if (e.kind === "start")
    return {
      tone: "notice",
      text: `· Loop #${p.id} started · every ${String(p.interval)}: ${String(p.prompt)}`,
    };
  if (e.kind === "stop")
    return {
      tone: p.reason === USER_STOP ? "subtle" : "danger",
      text:
        p.reason === USER_STOP
          ? `· Loop #${p.id} stopped with /loop stop`
          : `· Loop #${p.id} stopped: ${String(p.reason)}`,
    };
  return undefined;
}

/** 剩余时间:分钟级,一小时以上带小时。 */
export function fmtWait(ms: number): string {
  if (ms < 60_000) return "<1m";
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/** /pipeline 的 Input 站第二行;没有循环时为空。 */
export function loopReading(loops: readonly Readonly<LoopState>[]): string | undefined {
  if (!loops.length) return undefined;
  const [first] = loops;
  return loops.length === 1 && first ? `1 loop · every ${first.label}` : `${loops.length} loops`;
}
