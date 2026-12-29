// 运行界面的固定状态与输入提示。只投影已有事件与状态,不改变 Agent 的执行策略。

import { existsSync } from "node:fs";
import { type ContextSize, contextSize } from "../src/context.js";
import {
  costReading,
  fmtCost,
  fmtCostApprox,
  logUsage,
  type Price,
  type UsageTotals,
} from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import type { ToolDef } from "../src/provider.js";
import { settingDef } from "../src/settings.js";
import { setupValue } from "../src/setup.js";
import { DEFAULT_STATUS_WIDGETS, type StatusStyle, type StatusWidget } from "../src/status-bar.js";
import { isActiveTask, sessionSpend } from "../src/subagent.js";
import { backgroundProcesses, byHand } from "./background-processes.js";
import { coldCacheHint } from "./cache-cold.js";
import { shortcutLines, summaryLine } from "./cards.js";
import { headBranch } from "./git-head.js";
import { fmtDuration, fmtTok, pctOf, plural } from "./inspector-format.js";
import { K, keyLabel, pairLabel, pressed } from "./keybindings.js";
import { attention, runningMark, type WorkKind, workLabel } from "./motion.js";
import { renderStatusLayout } from "./status-layout.js";
import { c, G, selectedText } from "./theme.js";
import { currentDispatch, displayContextWindow, type TuiContext } from "./tui-context.js";
import { goalStatusLine } from "./tui-goal.js";
import { loopStatusLine } from "./tui-loop.js";
import { DetailPager } from "./tui-palette.js";
import { codeReviewStatusLine } from "./tui-review.js";
import { shellDraft, shellInput } from "./tui-shell.js";
import {
  type Component,
  truncateToWidth,
  visibleFormatChars,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

/** 按优先级取完整片段;次要信息放不下就留在检视器,不截出半个操作。 */
export function fitParts(parts: string[], width: number): string {
  let out = "";
  for (const part of parts.filter((part) => visibleWidth(part) > 0)) {
    const next = out ? `${out} · ${part}` : part;
    if (visibleWidth(next) <= width) out = next;
    else if (!out) out = truncateToWidth(part, width);
  }
  return out;
}

const METER_CELLS = 10;

/**
 * 十格画已取得 usage 基准的容量比例;半格以下用细块表示,不把 5% 画成空。
 * mark 是压缩线:画在它所在的那一格,已经用到的格子不盖住它。
 */
function capacityMeter(used: number, window: number, mark?: number): string {
  const share = (n: number) => Math.min(1, Math.max(0, n / window));
  const units = Math.round(share(used) * METER_CELLS * 8);
  const line =
    mark === undefined ? -1 : Math.min(METER_CELLS - 1, Math.floor(share(mark) * METER_CELLS));
  return Array.from({ length: METER_CELLS }, (_, cell) => {
    if (cell === line) return c.text("╎");
    const filled = Math.min(8, Math.max(0, units - cell * 8));
    return filled ? c.notice("▏▎▍▌▋▊▉█"[filled - 1] ?? "") : c.subtle("░");
  }).join("");
}

/** 推理强度的读数:设置页与状态栏共用 setupValue,没设时都写同一句。 */
function effortLabel(effort: string | undefined): string {
  const def = settingDef("effort");
  return def ? setupValue(def, effort) : (effort ?? "");
}

export class RuntimeStatus implements Component {
  private phase = "Ready";
  /** 重试等待到什么时候:断流后已有半截回复,等待期间仍写重试,不写正在接收。 */
  private retryUntil = 0;
  private working: {
    message?: string | undefined;
    visible?: boolean;
    indicator?: { frames?: readonly string[]; intervalMs?: number } | undefined;
  } = {};
  setWorking(value: typeof this.working): void {
    this.working = { ...this.working, ...value };
  }
  private work: string | undefined;
  private outcome: "failed" | "local-failed" | "interrupted" | undefined;
  private pending = new Map<string, string>();
  /** 正在执行的调用从什么时候开始(毫秒);还在排队的不在里面。 */
  private started = new Map<string, number>();
  private waitCalls = new Set<string>();
  private unknown = 0;
  /** 状态行是否有连续动效;由界面按 animation 设置打开。 */
  sweeping = false;
  /** 分支读数:状态行每帧都画,文件最多两秒读一次;切换分支两秒内跟上。 */
  private branch: { cwd: string; at: number; name: string | undefined } | undefined;
  private branchOf(cwd: string): string | undefined {
    const now = Date.now();
    if (this.branch?.cwd !== cwd || now - this.branch.at > 2000)
      this.branch = { cwd, at: now, name: headBranch(cwd) };
    return this.branch.name;
  }
  private shown: { label: string; at: number; kept: number } | undefined;
  /**
   * 每帧都要上下文估算,它随事件数线性增长。只依赖事件与模型可见工具声明:
   * 事件数组冻结、追加即换新引用;声明每次读取都是新数组,所以按序列化内容比较。
   */
  private sized: { events: readonly AgentEvent[]; tools: string; size: ContextSize } | undefined;

  private contextSize(events: readonly AgentEvent[], tools: readonly ToolDef[]): ContextSize {
    // 与 contextSize 内部读取的字段一致;内容相同则估算相同。
    const key = JSON.stringify(
      tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    );
    if (this.sized?.events !== events || this.sized.tools !== key)
      this.sized = { events, tools: key, size: contextSize(events, tools) };
    return this.sized.size;
  }

  private moving(busy: boolean, startedAt: number | undefined): boolean {
    return busy && this.sweeping && startedAt !== undefined;
  }

  /** 每种状态一种节奏:等待慢、收正文快、跑工具带副色;要用户处理时朱色起伏,不扫光。 */
  private animated(mark: string, label: string, urgent: boolean, elapsedMs: number): string {
    if (urgent) return attention(elapsedMs, `${mark} ${label}`);
    const now = Date.now();
    if (this.shown?.label !== label) {
      // 只显现变了的部分:与上一个标签相同的开头留在原处。
      const previous = this.shown?.label ?? "";
      let kept = 0;
      while (kept < label.length && label[kept] === previous[kept]) kept++;
      this.shown = { label, at: now, kept };
    }
    const kind: WorkKind = /^(Tools|Waiting for task)/.test(label)
      ? "tool"
      : /^Receiving/.test(label)
        ? "flow"
        : "waiting";
    return `${runningMark(elapsedMs, mark)} ${workLabel(label, { elapsedMs, sinceChangeMs: now - this.shown.at, kind, kept: this.shown.kept })}`;
  }
  constructor(private readonly context: () => TuiContext) {}

  begin(message: string): void {
    this.work = message;
    this.phase = message === "thinking" ? "Waiting for model" : message;
    this.outcome = undefined;
    this.pending.clear();
    this.started.clear();
    this.waitCalls.clear();
    this.unknown = 0;
  }
  end(): void {
    this.work = undefined;
  }

  get waitingForTask(): boolean {
    return this.waitCalls.size > 0;
  }

  observe(e: AgentEvent): void {
    switch (e.type) {
      case "user/message":
        this.outcome = undefined;
        break;
      case "request":
        // 旁问不是主回合的一步,不改主回合的状态。
        if (e.reason === "side") break;
        this.unknown = 0;
        this.phase =
          e.reason === "branch-summary"
            ? "Summarizing departing route"
            : e.reason === "compaction"
              ? "Compacting context"
              : "Waiting for model";
        this.pending.clear();
        this.started.clear();
        this.waitCalls.clear();
        this.outcome = undefined;
        break;
      case "assistant/message":
        this.pending = new Map(e.toolCalls.map((t) => [t.id, t.name]));
        this.waitCalls = new Set(
          e.toolCalls
            .filter(
              (call) =>
                call.name === "task" &&
                typeof call.args === "object" &&
                call.args !== null &&
                "action" in call.args &&
                call.args.action === "wait",
            )
            .map((call) => call.id),
        );
        if (e.stopReason === "aborted") this.outcome = "interrupted";
        break;
      case "tool/arguments":
        if (this.pending.has(e.callId)) this.started.set(e.callId, Date.parse(e.at));
        break;
      case "ext/event": {
        // 参数备好之后可能还要等扩展放行;有记录时以真正开始执行的那一刻为准。
        const id = String(e.payload.callId);
        if (e.source === "recording" && e.kind === "tool/start" && this.started.has(id))
          this.started.set(id, Date.parse(e.at));
        break;
      }
      case "tool/executed":
        // 一批并行调用的结果等全部执行完才落盘,执行完的不再计时。
        this.started.delete(e.callId);
        break;
      case "tool/result":
        this.pending.delete(e.callId);
        this.started.delete(e.callId);
        this.waitCalls.delete(e.callId);
        if (e.outcome === "unknown") this.unknown++;
        break;
      case "user/shell":
        if (e.outcome === "unknown") this.unknown++;
        else if (e.isError && this.outcome !== "interrupted") this.outcome = "local-failed";
        break;
      case "retry":
        this.retryUntil = Date.now() + e.delayMs;
        this.phase = `Retry ${e.attempt} · waiting ${Math.ceil(e.delayMs / 1000)}s`;
        break;
      case "request/error":
        this.outcome = e.kind === "aborted" ? "interrupted" : "failed";
        break;
      case "session/interrupt":
        this.outcome = "interrupted";
        break;
      case "tool/unresolved":
        this.waitCalls.delete(e.callId);
        this.unknown++;
        break;
    }
  }

  invalidate(): void {}
  render(width: number, preview?: { style?: StatusStyle; widgets?: string[] }): string[] {
    const ctx = this.context();
    const { agent, view } = ctx;
    const inner = Math.max(1, width - 2);
    const logs = ctx.logs();
    const unsaved =
      logs.find((log) => log.recording?.full) ?? logs.find((log) => log.recording?.error);
    const busy = ctx.work.busy || this.work !== undefined;
    let label = "Ready";
    /** 跑得最久的那个工具已跑多久;不写进标签,标签变了动效会重新显现。 */
    let toolTime = "";
    if (!busy && this.unknown)
      label = `${this.outcome === "interrupted" ? "Interrupted · " : ""}${this.unknown} ${this.unknown === 1 ? "result" : "results"} unknown`;
    else if (this.outcome === "failed") label = "Request failed";
    else if (this.outcome === "local-failed") label = "Shell failed";
    else if (this.outcome === "interrupted") label = agent.running ? "Interrupting" : "Interrupted";
    else if (ctx.work.preparing && !agent.running)
      label = ctx.work.preparingResources
        ? "Loading extension resources"
        : ctx.work.preparingOperation
          ? "Checking session operation"
          : "Preparing input";
    else if (busy) {
      const names = [...new Set(this.pending.values())];
      label = this.waitingForTask
        ? "Waiting for task result"
        : names.length
          ? `Tools · ${names.join(", ")} (${this.pending.size} pending)`
          : Date.now() < this.retryUntil
            ? this.phase
            : view.streaming
              ? "Receiving reply"
              : view.reasoningView
                ? "Receiving thinking"
                : this.phase;
      const ran =
        this.waitingForTask || names.length ? Date.now() - Math.min(...this.started.values()) : 0;
      if (ran >= 1000) toolTime = fmtDuration(ran);
      // 第一次请求前在等声明给模型的 MCP 服务器,还没有发给模型。
      const servers = ctx.deps.mcp?.waitingFor?.() ?? [];
      if (servers.length) {
        label = `Connecting MCP server ${servers.join(", ")}`;
        toolTime = "";
      }
    }
    const urgent = this.outcome === "failed" || this.outcome === "local-failed";
    if (busy && !urgent && this.working.message !== undefined) {
      label = this.working.message;
      toolTime = "";
    }
    const frames = this.working.indicator?.frames;
    const mark =
      busy && frames
        ? (frames[
            Math.floor(Date.now() / Math.max(1, this.working.indicator?.intervalMs ?? 500)) %
              frames.length
          ] ?? "")
        : busy
          ? G.running
          : G.idle;
    const state =
      busy && !urgent && this.working.visible === false
        ? ""
        : this.moving(busy, view.turnStartedAt)
          ? this.animated(mark, label, urgent, Date.now() - (view.turnStartedAt ?? 0))
          : (urgent ? c.danger : busy ? c.text : c.muted)(`${mark} ${label}`);
    const elapsed =
      busy && view.turnStartedAt !== undefined
        ? `${Math.round((Date.now() - view.turnStartedAt) / 1000)}s`
        : "";
    const runs = ctx.deps.tasks?.runs();
    const children = runs
      ? runs.filter((run) => isActiveTask(run)).length
      : ctx.children.views.filter((v) => v.running).length;
    const background = runs?.filter((run) => run.background && isActiveTask(run)) ?? [];
    const reports =
      runs?.filter(
        (run) => run.background && !isActiveTask(run) && run.status !== "unknown" && !run.reported,
      ).length ?? 0;
    const processes = backgroundProcesses().length;
    const other = ctx.deps.backgroundInOtherSessions?.() ?? 0;
    const goal = preview ? undefined : goalStatusLine(ctx);
    const codeReview = preview ? undefined : codeReviewStatusLine(ctx);
    const loop = preview ? undefined : loopStatusLine(ctx);
    const selected =
      view.selectedStep !== undefined
        ? `request ${view.selectedStep + 1}/${ctx.steps.length}`
        : ctx.scroll && !ctx.scroll.isFollowingEnd
          ? "Reading history"
          : "";
    const first = wrapTextWithAnsi(
      [
        state,
        state && toolTime ? c.muted(toolTime) : "",
        !busy && this.unknown ? c.notice("/session recovery") : "",
        ctx.deps.inputs?.error ? c.danger("Inputs not saved · /session inputs") : "",
        this.outcome === "failed" ? c.muted("/inspect raw") : "",
      ]
        .filter(Boolean)
        .join(" · "),
      inner,
    );
    // 主会话与子会话各自按日志增量累计,这里每帧只取合计,不走事件。
    const spend = treeSpend(ctx);
    const total = spend.rows[0]?.totals ?? mainUsage(ctx);
    const cost = costReading(total);
    const sub = childSpend(spend.rows);
    const size = this.contextSize(ctx.log.events, ctx.agent.declaredTools);
    const used = size.tokens;
    const actual = currentDispatch(ctx);
    const window = displayContextWindow(ctx);
    const threshold = Math.max(1, ctx.threshold());
    const trigger = ctx.compaction.trigger ?? "threshold";
    // 带用量基准仍是估算;窗口与压缩触发点是两件事,不把手动模式写成自动倒计时。
    let context =
      size.basis === "unknown"
        ? "native context size unknown"
        : size.basis === "usage"
          ? `context ~${fmtTok(used)}/${fmtTok(window)}`
          : `text + tools ~${fmtTok(used)}${window ? `/${fmtTok(window)}` : ""} (estimate)`;
    let compaction = !window
      ? "budget after model selection"
      : trigger === "threshold"
        ? `auto-compact ~${fmtTok(threshold)}`
        : trigger === "manual"
          ? "compact manual"
          : `remind ~${fmtTok(threshold)}`;
    const suggested = window > 0 && used !== null && used >= threshold && trigger !== "threshold";
    if (suggested) compaction = "/compact suggested";
    const pulse =
      view.pulse.length > 1
        ? view.pulse
            .map((ratio) => "▁▂▃▄▅▆▇█"[Math.min(7, Math.max(0, Math.round(ratio * 7)))])
            .join("")
        : "";
    const usage = view.lastUsage;
    const cause = view.cacheCause?.();
    const cache = usage
      ? usage.cacheReadTokens !== undefined && usage.inputTokens > 0
        ? `cache ${pctOf(usage.cacheReadTokens, usage.inputTokens)}${cause ? ` · ${cause}` : ""}`
        : "cache not reported"
      : ctx.req.count > 0
        ? "cache not reported"
        : "";
    const style = preview?.style ?? ctx.deps.statusStyle ?? "rail";
    const widgets = preview?.widgets ?? ctx.deps.statusWidgets ?? DEFAULT_STATUS_WIDGETS;
    // 用量与压缩线在同一根轴上:画成一条,刻度 ╎ 就是压缩的位置,不再另写一项。窄屏与还没有实测用量时照旧两项。
    if (used !== null && size.basis === "usage" && inner >= 70 && window > 0) {
      const marked = trigger !== "manual" && threshold < window && widgets.includes("compaction");
      context = `${context} ${capacityMeter(used, window, marked ? threshold : undefined)}`;
      if (marked && !suggested) compaction = "";
    }
    const values: Partial<Record<StatusWidget, string>> = {
      context,
      model: actual
        ? `model ${ctx.model.info.model} → ${actual.provider ? `${actual.provider}/` : ""}${actual.model}`
        : `model ${ctx.model.info.model}`,
      // 与 /settings 同一个取值函数:没设时同一种说法。
      // 没设过强度又没有换成别的,就没有可说的。
      ...((agent.effort !== undefined || actual?.effort !== undefined) && {
        effort: actual
          ? `effort ${effortLabel(agent.effort)} → ${effortLabel(actual.effort)}`
          : `effort ${effortLabel(agent.effort)}`,
      }),
      ...(cache && { cache }),
      ...(compaction && { compaction }),
      ...(total.requests && {
        tokens: `session ↑${fmtTok(total.inputTokens)} ↓${fmtTok(total.outputTokens)}`,
      }),
      // 有子会话花过钱时两段并列,前一个 ≈ 管整条;两段相加就是花费上限比较的数。
      ...(cost !== undefined && {
        cost: costWithSub(cost, sub),
      }),
      ...(pulse && { trend: pulse }),
      ...(agent.queued && {
        queue: `${agent.pending.filter((p) => p.paused).length} paused · ${agent.pending.filter((p) => !p.paused).length} queued`,
      }),
      ...(elapsed && { elapsed }),
      ...(children && {
        children:
          children === 1 && runs?.some((run) => run.type === "review" && isActiveTask(run))
            ? "review running"
            : `${children} sub-agents`,
      }),
      ...(selected && { position: selected }),
    };
    if (widgets.includes("branch")) {
      const branch = this.branchOf(ctx.cwd);
      if (branch) values.branch = `branch ${branch}`;
    }
    const gaps = logs.reduce(
      (n, log) =>
        n +
        log.events.filter(
          (e) => e.type === "ext/event" && e.source === "recording" && e.kind === "body/gap",
        ).length,
      0,
    );
    const saving = unsaved
      ? unsaved.recording?.full
        ? `${agent.running ? "Stopping" : "Work paused"} · recording buffer full · ${keyLabel("app.save")} retry`
        : `Not saved · ${keyLabel("app.save")} retry · auto retry active`
      : gaps
        ? `${gaps} recording gap(s) · ${keyLabel("app.inspector")} details`
        : undefined;
    const important = [
      ...first.map((line) => ` ${line}`),
      ...(busy && this.waitingForTask
        ? wrapTextWithAnsi(
            c.subtle(`${keyLabel("app.interrupt")} cancels this wait · /tasks stops the task`),
            inner,
          ).map((line) => ` ${line}`)
        : []),
      ...(background.length || reports || processes
        ? wrapTextWithAnsi(
            c.muted(
              `Background: ${[
                ...(background.length ? [`${background.length} active`] : []),
                ...(reports ? [`${reports} reports pending`] : []),
                ...(processes ? [processes === 1 ? "1 process" : `${processes} processes`] : []),
                "/tasks to view or stop",
              ].join(" · ")}`,
            ),
            inner,
          ).map((line) => ` ${line}`)
        : []),
      // 目标会自己开下一轮并花钱:和后台任务一样常驻,不受 statusWidgets 的选择影响。
      ...(goal ? wrapTextWithAnsi(c.notice(goal), inner).map((line) => ` ${line}`) : []),
      // /review 在花钱:审查者跑完之前常驻一行,说怎样停。
      ...(codeReview
        ? wrapTextWithAnsi(c.notice(codeReview), inner).map((line) => ` ${line}`)
        : []),
      // 循环同理:到点会自己开一轮。
      ...(loop ? wrapTextWithAnsi(c.notice(loop), inner).map((line) => ` ${line}`) : []),
      ...(other
        ? wrapTextWithAnsi(c.subtle(`Other sessions: ${other} active background tasks`), inner).map(
            (line) => ` ${line}`,
          )
        : []),
      ...(saving ? wrapTextWithAnsi(c.danger(saving), inner).map((line) => ` ${line}`) : []),
    ];
    // 备用屏给标题两行、正文至少两行,其余留给当前编辑器和操作提示。
    // 主屏回滚文档和设置预览不受此预算影响;不修改用户的小组件选择。
    const budget =
      ctx.scroll && !preview
        ? Math.max(
            1,
            ctx.deps.terminal.rows -
              ctx.editor.render(width).length -
              inputHintLines(ctx, width).length -
              4,
          )
        : Number.POSITIVE_INFINITY;
    // 严重故障优先保留恢复入口,不让普通 Ready 行挤掉保存失败。
    const required =
      saving && important.length > budget
        ? [
            ` ${c.danger(
              truncateToWidth(
                unsaved
                  ? `${unsaved.recording?.full ? "Buffer full" : "Not saved"} · ${keyLabel("app.save")} retry`
                  : `Recording gaps · ${keyLabel("app.inspector")} details`,
                inner,
              ),
            )}`,
            ...first.map((line) => ` ${line}`),
          ].slice(0, budget)
        : important.slice(0, budget);
    const remaining = Math.max(0, budget - required.length);
    // 工作状态只有一行时,读数与它同行;放在它下面的提醒(目标、后台进程等)次序不变。
    const joins = first.length === 1 && required[0] === ` ${first[0]}`;
    const [head = "", ...below] = renderStatusLayout(
      style,
      widgets,
      values,
      width,
      remaining,
      joins ? first[0] : "",
    );
    if (joins) return [head, ...required.slice(1), ...below];
    return [...required, ...(head ? [head] : []), ...below];
  }
}

/** 会话树花费用的查价:宿主给了花费上限用的那一个就用它,与上限共用同一份累计;独立界面用自己的。 */
export function spendPrice(ctx: TuiContext): (model: string) => Price | undefined {
  return ctx.deps.priceOf ?? ctx.priceFor;
}

/** 主会话的用量合计;按日志增量累计,每帧读不重扫。 */
export function mainUsage(ctx: TuiContext): UsageTotals {
  return logUsage(ctx.log, spendPrice(ctx));
}

/** 会话树:主会话加本进程开着的子会话;合计就是花费上限比较的那个数。 */
export function treeSpend(ctx: TuiContext): ReturnType<typeof sessionSpend> {
  return sessionSpend(ctx.log, ctx.logs(), spendPrice(ctx));
}

/** 一段子会话用量的花费,读数规则与主会话同一个 costReading:没花过钱是 0,读不出是 undefined。 */
export function childCost(totals: UsageTotals): number | undefined {
  if (totals.costStatus === "no usage") return 0;
  // 第一个请求还在路上时还没有已结算部分:记 0,读数不因此消失。
  return totals.costStatus === "pending" ? (totals.knownCost ?? 0) : costReading(totals);
}

/** 子会话花费的合计:每个有用量的子会话都有读数才给,缺一个就不给,不猜;没有子会话花过钱时是 0。 */
export function childSpend(rows: ReturnType<typeof sessionSpend>["rows"]): number | undefined {
  let sum = 0;
  for (const row of rows) {
    if (!row.child) continue;
    const cost = childCost(row.totals);
    if (cost === undefined) return undefined;
    sum += cost;
  }
  return sum;
}

/** 主会话花费加子会话花费的写法,状态栏、回合结束行与退出行共用。 */
export function costWithSub(cost: number, sub: number | undefined): string {
  return `${fmtCostApprox(cost)}${sub ? ` + sub ${fmtCostApprox(sub).slice(1)}` : ""}`;
}

/** 后台进程那条命令的一行写法:换行与连续空白收成一个空格。 */
export const processCommand = (command: string, max?: number): string =>
  summaryLine(visibleFormatChars(command.replace(/\s+/g, " ")), max);

/** 退出时每个还在跑的后台进程一行,带停掉它的命令。在容器里时写明:组号只在容器里有效,拿到宿主机上会停掉别的进程。 */
export function runningProcessLines(
  container = ["/run/.containerenv", "/.dockerenv"].some((file) => existsSync(file)),
): string[] {
  return backgroundProcesses(true).map(
    (entry) =>
      `Still running${container ? " in this container" : ""}: ${processCommand(entry.command)} · ${fmtDuration(Date.now() - entry.startedAt)} · ${container ? "inside the container, " : ""}${byHand(entry)}`,
  );
}

/** 交互会话退出时打印的一行;没有发过请求时不打印。请求数与 token 是主会话的,花费与状态栏同一种写法。 */
export function exitSummary(
  requests: number,
  total: UsageTotals,
  sub?: number,
): string | undefined {
  if (!requests) return undefined;
  const cost = costReading(total);
  return [
    `Session: ${plural(requests, "request")}`,
    `${fmtTok(total.inputTokens)} in`,
    `${fmtTok(total.outputTokens)} out tokens`,
    ...(cost !== undefined ? [`estimated ${costWithSub(cost, sub)}`] : []),
  ].join(" · ");
}

/** 每次渲染读编辑器状态,提示与 Enter 的真实行为保持一致。 */
export class InputHints implements Component {
  constructor(private readonly context: () => TuiContext) {}
  invalidate(): void {}
  render(width: number): string[] {
    return inputHintLines(this.context(), width);
  }
}

/** 当前模型声明的缓存寿命(毫秒);没声明就是未知。与缓存保活读同一份。 */
export function cacheTtlMs(ctx: TuiContext): number | undefined {
  const { providerName, model } = ctx.model.info;
  const seconds = ctx.deps.settings?.cacheFor?.(`${providerName}/${model}`)?.ttlSeconds;
  return seconds === undefined ? undefined : seconds * 1000;
}

/** 输入框上方的冷缓存提示:空闲时才算,发出请求后自然消失(最近一次使用变成了现在)。 */
export class ColdCacheLine implements Component {
  constructor(private readonly context: () => TuiContext) {}
  invalidate(): void {}
  render(width: number): string[] {
    const ctx = this.context();
    if (ctx.agent.running || ctx.work.busy) return [];
    const { model } = ctx.model.info;
    const state = ctx.agent.cacheWarmingStatus.state;
    const hint = coldCacheHint({
      events: ctx.log.events,
      now: ctx.deps.clock?.now() ?? Date.now(),
      ttlMs: cacheTtlMs(ctx),
      price: ctx.priceFor(model),
      warming: state === "scheduled" || state === "refreshing",
    });
    if (!hint) return [];
    const cost = hint.cost !== undefined ? ` ≈ ${fmtCost(hint.cost)}` : "";
    return [
      ` ${truncateToWidth(c.notice(`Cache likely expired · next request re-reads ~${fmtTok(hint.tokens)} tokens${cost}`), Math.max(1, width - 2))}`,
    ];
  }
}

/** 状态栏与提示使用同一份实际行数,不另存高度。 */
function inputHintLines(ctx: TuiContext, width: number): string[] {
  const text = ctx.editor.getExpandedText();
  const shell = shellDraft(ctx, text);
  const history = ctx.view.selectedStep !== undefined || (ctx.scroll && !ctx.scroll.isFollowingEnd);
  const step = ctx.steps[ctx.view.selectedStep ?? -1];
  // 运行中 Enter 把消息排进当前这一轮;step 在下一步之前送达,turn 等模型不再调用工具时送达。
  const boundary = ctx.slots.state.steering === "turn" ? "add when tools stop" : "add to this turn";
  const send = ctx.work.preparingResources
    ? "Loading resources · draft kept"
    : ctx.work.preparing
      ? ctx.work.preparingOperation
        ? "Checking operation · draft kept"
        : "Preparing input · draft kept"
      : ctx.agent.localRunning
        ? `Wait or ${keyLabel("app.interrupt")} first · draft kept`
        : text.startsWith("/")
          ? `${K.submit} command`
          : ctx.agent.running
            ? `${K.submit} ${boundary}`
            : `${K.submit} send`;
  // 取回键只撤用户自己排队或暂停的消息。
  const queued = ctx.agent.queued > 0 && ctx.agent.pending.some((item) => !item.custom);
  let parts: string[];
  if (shell) {
    const selected = (label: string, excluded: boolean) =>
      shell.excludeFromContext === excluded ? selectedText(`[${label}]`) : c.muted(label);
    // 按完整操作换行,窄屏不能把按键和作用拆开。
    const actions = ctx.work.busy
      ? [`Wait / ${keyLabel("app.interrupt")} interrupt`, "draft kept"]
      : [
          `${K.submit} run`,
          `${keyLabel("app.shell.scope")} scope`,
          `${keyLabel("app.interrupt")} chat`,
        ];
    const actionLines: string[] = [];
    for (const action of actions) {
      const previous = actionLines.at(-1);
      const next = previous ? `${previous} · ${action}` : action;
      if (previous && visibleWidth(next) <= Math.max(1, width - 2))
        actionLines[actionLines.length - 1] = next;
      else actionLines.push(action);
    }
    const lines = [
      `${c.notice(c.bold("SHELL"))} ${c.subtle("· No API request")}`,
      `${selected("Include context", false)}  ${selected("Exclude context", true)}`,
      ...actionLines,
    ].flatMap((line) => wrapTextWithAnsi(line, Math.max(1, width - 2)).map((row) => ` ${row}`));
    if (ctx.draftImages.length)
      lines.push(
        ` ${c.subtle(truncateToWidth(`${ctx.draftImages.length} image(s) kept for chat · not sent to shell`, Math.max(1, width - 2)))}`,
      );
    return lines;
  } else if (ctx.editor.isShowingAutocomplete())
    parts = [`${K.move} choose`, `${keyLabel("tui.input.tab")} complete`, `${K.esc} dismiss`];
  else if (ctx.work.preparing)
    parts = [
      ctx.work.preparingResources
        ? `${keyLabel("app.interrupt")} cancel loading`
        : ctx.work.preparingOperation
          ? `${keyLabel("app.interrupt")} cancel check`
          : `${keyLabel("app.interrupt")} cancel input`,
      send,
    ];
  else if (ctx.agent.localRunning) parts = [`${keyLabel("app.interrupt")} interrupt shell`, send];
  else if (history)
    parts = [
      text || ctx.draftImages.length
        ? send
        : step
          ? `${K.submit} ${step.folded ? "expand" : "collapse"}`
          : "",
      `${keyLabel("app.interrupt")} return live`,
      `${pairLabel("tui.altScreen.pageUp", "tui.altScreen.pageDown")} page`,
      ...(step ? [`${keyLabel("app.inspector")} received`] : []),
      ...(ctx.steps.length
        ? [`${pairLabel("app.request.previous", "app.request.next")} request`]
        : []),
    ];
  else if (ctx.view.shellAsText && shellInput(text)) parts = ["Chat text", send, "/shell to run"];
  else if (text.startsWith("/")) parts = [send, `${keyLabel("app.palette")} palette`];
  else if (ctx.agent.running) {
    parts = [
      ctx.status.waitingForTask
        ? `${keyLabel("app.interrupt")} cancel wait`
        : `${keyLabel("app.interrupt")} interrupt`,
      send,
      queued
        ? `${keyLabel("app.message.dequeue")} edit queued`
        : `${keyLabel("app.message.followUp")} follow-up`,
    ];
  } else
    parts = [
      send,
      `${keyLabel("app.inspector")} sent`,
      `${keyLabel("app.context")} next`,
      queued
        ? `${keyLabel("app.message.dequeue")} edit queued`
        : ctx.deps.inputs?.error
          ? "/session inputs"
          : `${keyLabel("app.palette")} palette`,
      "/help",
    ];
  const attachments = ctx.inputReading
    ? `Preparing input… ${K.esc} cancels`
    : ctx.draftImages.length
      ? `${ctx.draftImages.length} image(s) ${shell ? "kept for chat · not sent to shell" : `attached · ${keyLabel("app.images")} inspect/remove · ${K.submit} sends`}`
      : "";
  return [
    ...(attachments ? [` ${c.notice(truncateToWidth(attachments, Math.max(1, width - 2)))}`] : []),
    ` ${c.subtle(fitParts(parts, Math.max(1, width - 2)))}`,
  ];
}

/** 帮助占用独立焦点,不把反复查看的说明追加到工作记录。 */
export function openShortcutHelp(ctx: TuiContext): void {
  const pager = new DetailPager();
  const help: Component = {
    invalidate() {},
    render(width) {
      const lines = shortcutLines(Math.max(1, width - 2));
      const visible = pager.fit(lines, Math.max(1, ctx.deps.terminal.rows - 5));
      return [
        c.bold(c.text(" Shortcuts")),
        "",
        ...visible.map((line) => ` ${line}`),
        "",
        c.subtle(` ${K.move} scroll · ${K.esc} back · ${pager.position}`),
      ];
    },
    handleInput(data) {
      if (pressed(data, "tui.select.cancel")) ctx.dialog.close();
      else {
        pager.line(data) || pager.scroll(data);
        ctx.tui.requestRender();
      }
    },
  };
  ctx.dialog.open(help);
}
