// 任务面板只读运行所有者与原日志;浏览不投递报告、不恢复任务、不调用模型。

import type { AgentEvent } from "../src/events.js";
import { isActiveTask, type TaskRun, unreadableChildNotice } from "../src/subagent.js";
import {
  type BackgroundProcess,
  backgroundProcesses,
  byHand,
  stopBackgroundProcess,
} from "./background-processes.js";
import { resultLines, resultView, summaryLine } from "./cards.js";
import { eventSummary } from "./inspector-events.js";
import { fmtDuration, imageSlots, plural } from "./inspector-format.js";
import { collectRequests } from "./inspector-requests.js";
import { K, keyLabel, pressed } from "./keybindings.js";
import { childName, runEvents, spanUsage } from "./task-view.js";
import { c, G, selectedText } from "./theme.js";
import { hangLine } from "./tui-block.js";
import { childEventLines } from "./tui-child.js";
import type { TuiContext } from "./tui-context.js";
import { plainDisplayText } from "./tui-format.js";
import { DetailPager } from "./tui-palette.js";
import { processCommand } from "./tui-status.js";
import {
  type Component,
  expandImageSlots,
  sliceImageLines,
  truncateToWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

function runName(ctx: TuiContext, run: TaskRun): string {
  return childName(ctx, run, run.run);
}

/** 日志里按子 agent 卡片画全文的对话事件;其余(请求用量、重试、压缩、工具目录等)写成检视器事件页的那一句。 */
const CARD_EVENTS = new Set<AgentEvent["type"]>([
  "user/message",
  "assistant/message",
  "tool/call",
  "user/shell",
  "context/branch",
]);

/** 每步都有、内容已在标题行或结果卡片里的记录:用量回执、HTTP 记录、执行回执与准备好的参数。 */
const isReceipt = (e: AgentEvent): boolean =>
  e.type === "request/usage" ||
  e.type === "tool/executed" ||
  e.type === "tool/arguments" ||
  (e.type === "ext/event" && e.source === "recording");

/**
 * 日志页:每次请求一段,标题行之后是这次请求的回复、调用与结果,画法与对话里相同。
 * folded 时工具结果按对话的可见度折叠,回执不列;展开后结果写全,每条事件都有自己的行。原文 JSON 在检视器里。
 */
function logCards(
  ctx: TuiContext,
  events: readonly AgentEvent[],
  folded: boolean,
  width: number,
): string[] {
  const records = collectRequests(events);
  const numbers = new Map(records.map((record) => [record.index, record.n]));
  let cwd: string | undefined;
  const card = (e: AgentEvent, index: number): string[] => {
    if (e.type === "tool/result")
      return resultLines(e, {
        folded,
        head: ctx.view.foldLines,
        view: resultView(ctx.view.results, e.name),
      });
    if (CARD_EVENTS.has(e.type)) return childEventLines(e, cwd, events);
    const { sign, text } = eventSummary(events, index, records);
    const line = plainDisplayText(text);
    return e.type === "request"
      ? ["", c.muted(`── Request #${numbers.get(index)} · ${line}`)]
      : [c.subtle(`${e.type} ${sign} ${line}`)];
  };
  return events.flatMap((e, index) => {
    if (e.type === "session/directory") cwd = e.cwd;
    if (folded && isReceipt(e)) return [];
    // 图片的占位行不折行,接在它的记录后面。
    return [...card(e, index).flatMap((line) => hangLine(line, width)), ...eventImageSlots(e)];
  });
}

/** 还没有结果的任务此刻在做什么,接着是最近一步的回复与调用。 */
function activity(ctx: TuiContext, run: TaskRun): string[] {
  const { own } = runEvents(ctx, run);
  const types = own.map((event) => event.type);
  const step = types.lastIndexOf("assistant/message");
  const reply = own[step];
  const answered = own.slice(step).flatMap((e) => (e.type === "tool/result" ? [e.callId] : []));
  const pending =
    reply?.type === "assistant/message"
      ? reply.toolCalls.filter((call) => !answered.includes(call.id)).map((call) => call.name)
      : [];
  const now =
    run.status !== "running"
      ? run.status
      : types.lastIndexOf("request") > step
        ? "waiting for the model's reply"
        : pending.length > 0
          ? `running ${plainDisplayText(pending.join(", "))}`
          : "between requests";
  return [
    c.text(`No final result yet · ${now}`),
    ...(reply ? ["", c.subtle("Latest step"), ...childEventLines(reply)] : []),
  ];
}

function taskStatus(run: TaskRun): string {
  return run.status[0]?.toUpperCase() + run.status.slice(1);
}

function elapsed(run: TaskRun): string {
  return fmtDuration(run.durationMs ?? Date.now() - Date.parse(run.startedAt));
}

function reportState(run: TaskRun): string {
  if (!run.background || isActiveTask(run)) return "";
  if (run.status === "unknown") return "Interrupted · no final result";
  return run.reported ? "Reported" : "Report pending";
}

/** 步数与工具数(说明行),以及请求读数(放进标题行:60 列时说明行还要放报告状态)。 */
function progress(ctx: TuiContext, run: TaskRun): { note: string; usage: string } {
  const span = runEvents(ctx, run);
  const steps = span.own.filter((event) => event.type === "assistant/message").length;
  const tools = span.own.filter((event) => event.type === "tool/result").length;
  return {
    note: `${plural(steps, "step")} · ${plural(tools, "tool")}`,
    usage: spanUsage(ctx, span),
  };
}

/** 一条日志记录带的图片的占位行;没有图片或终端没有 Kitty 协议时为空。 */
function eventImageSlots(event: AgentEvent): string[] {
  switch (event.type) {
    case "user/message":
    case "custom/message":
      return imageSlots(event.images, "");
    case "tool/result":
    case "tool/executed":
    case "user/shell":
      return imageSlots(event.content, "");
    default:
      return [];
  }
}

/** 列表里的一行:一次任务运行,或一个仍在跑的后台进程组。 */
type Row = { key: string; run: TaskRun } | { key: string; process: BackgroundProcess };

/** 单一列表/详情状态;实时重画从TaskSessions取得新快照,不复制运行状态。 */
export class TasksView implements Component {
  private selected = 0;
  /** 选中的那一行:行序变化(新任务插在审查者之前)时光标跟着它走。 */
  private selectedKey: string | undefined;
  /** 停后台进程没有成功的原因;下一次按键清掉。 */
  private refusal: string | undefined;
  private mode: "list" | "result" | "log" | "stop-all" = "list";
  private readonly pager = new DetailPager();
  /** 日志里的工具结果与对话此刻的折叠状态相反;只在这一页切换,不动对话。 */
  private flipped = false;

  constructor(private readonly ctx: TuiContext) {}

  invalidate(): void {}

  /** 模型派的任务按开始时间在前,审查者其次,后台进程最后:打开时选中的是派出去的任务。 */
  private rows(): Row[] {
    const all = this.ctx.deps.tasks?.runs() ?? [];
    const rows: Row[] = [
      ...all.filter((run) => run.type !== "review"),
      ...all.filter((run) => run.type === "review"),
    ].map((run) => ({ key: run.run, run }));
    for (const process of backgroundProcesses())
      rows.push({ key: `group ${process.group}`, process });
    const at = rows.findIndex((row) => row.key === this.selectedKey);
    this.select(rows, at >= 0 ? at : this.selected);
    return rows;
  }

  private select(rows: readonly Row[], index: number): void {
    this.selected = Math.max(0, Math.min(rows.length - 1, index));
    this.selectedKey = rows[this.selected]?.key;
  }

  render(width: number): string[] {
    const inner = Math.max(1, width - 2);
    const height = Math.max(4, this.ctx.deps.terminal.rows - 2);
    const wrap = (value: string) =>
      plainDisplayText(value)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(line, inner));
    const line = (value: string) => truncateToWidth(value, inner, "…");
    const rows = this.rows();
    const current = rows[this.selected];
    const run = current && "run" in current ? current.run : undefined;
    const runs = rows.flatMap((row) => ("run" in row ? row.run : []));
    const processes = rows.length - runs.length;
    const running = runs.filter((item) => isActiveTask(item)).length;
    const pending = runs.filter((item) => reportState(item) === "Report pending").length;
    const heading = [
      c.bold(c.text("Tasks · current session")),
      c.subtle(
        line(
          `${running} active · ${pending} reports pending · ${runs.length} total${processes ? ` · ${processes === 1 ? "1 process" : `${processes} processes`}` : ""}`,
        ),
      ),
    ];
    if (this.mode === "stop-all")
      return [
        ...heading,
        "",
        ...wrap("Stop the foreground work and all child tasks in this session?"),
        ...wrap("Other sessions keep running. Task output already received is preserved."),
        "",
        c.danger(`${K.enter} stop all · ${K.esc} back`),
      ].slice(0, height);
    if (this.mode !== "list" && run) {
      const state = reportState(run);
      const name = runName(this.ctx, run);
      const { usage } = progress(this.ctx, run);
      const folded = this.ctx.view.foldResults !== this.flipped;
      // 首屏是结论:状态、用时、请求数、花费、原因,接着正文;简报只留一行,全文与编号、路径在后面。
      const summary = [
        ...wrap(
          `${name} · ${taskStatus(run)} · ${run.background ? "Background" : "Foreground"} · ${elapsed(run)}${usage ? ` · ${usage}` : ""}`,
        ),
        c.muted(summaryLine(run.task, inner)),
        ...(state ? wrap(state) : []),
        ...(run.reason ? wrap(`Reason: ${run.reason}`) : []),
        "",
      ];
      const details = [
        "",
        "Details",
        `Task: ${run.id}`,
        `Run: ${run.run}`,
        `Source session: ${run.parentPath ?? this.ctx.deps.info.sessionFile}`,
        `Context: ${run.scope} · type: ${run.type}`,
        `Log: ${run.sessionPath ?? "In memory"}`,
        "",
        "Brief",
        run.task,
      ].flatMap(wrap);
      const log = this.mode === "log";
      const events = log ? this.ctx.deps.tasks?.logFor(run.run)?.events : undefined;
      const content = log
        ? events
          ? [
              ...logCards(this.ctx, events, folded, inner),
              "",
              ...wrap(`Each record in full: /inspect events, then ${K.sides} to ${name}`),
            ]
          : wrap("Log is not open in this process.")
        : run.text
          ? wrap(run.text)
          : isActiveTask(run)
            ? activity(this.ctx, run).flatMap((text) => hangLine(text, inner))
            : wrap("No output was recorded.");
      const controls = wrap(
        `${K.move} scroll${log ? ` · ${keyLabel("app.tools.expand")} ${folded ? "full log" : "short log"}` : ""} · ${keyLabel("app.tasks.log")} ${log ? "result" : "log"}${isActiveTask(run) ? ` · ${keyLabel("app.tasks.stop")} Stop task` : ""} · ${K.esc} list`,
      );
      const page = Math.max(1, height - heading.length - controls.length - 2);
      // 日志里带图片的记录:占位行换成图片,一张图最高占满这一页;没有占位行时原样返回。
      const body = expandImageSlots(
        [...summary, ...content, ...details],
        inner,
        page,
        this.ctx.deps.imageWidthCells,
      );
      // 夹住位置;图片占位行要按 sliceImageLines 切,不用 fit 返回的那一页。
      this.pager.fit(body, page);
      const offset = this.pager.offset;
      return [
        ...heading,
        "",
        ...sliceImageLines(body, offset, offset + page),
        ...controls.map(c.subtle),
      ];
    }
    // 停止只对还在跑的任务有意义:选中的任务已结束时不提示。后台进程没有结果与日志可看。
    const stop = run
      ? isActiveTask(run) && "Stop task"
      : current && "process" in current && "Stop process and its children";
    const controls = [
      ...wrap(
        [
          `${K.move} choose`,
          ...(run || !current ? [`${K.enter} result`, `${keyLabel("app.tasks.log")} log`] : []),
          ...(stop ? [`${keyLabel("app.tasks.stop")} ${stop}`] : []),
        ].join(" · "),
      ),
      ...wrap(
        `${runs.some(isActiveTask) ? `${keyLabel("app.tasks.stopAll")} Stop all tasks in this session · ` : ""}${K.esc} back`,
      ),
    ];
    // 打开会话时读不了的子会话文件:不是任务行,选不中;原因里有文件与行号,折行不截断。
    const notices = [
      ...(this.ctx.deps.tasks?.unreadable() ?? []).map(
        (child) => `✗ ${unreadableChildNotice(child)}`,
      ),
      ...(this.refusal ? [`✗ ${this.refusal}`] : []),
    ].flatMap((text) => wrap(text).map(c.danger));
    const perRun = width >= 90 ? 2 : 3;
    const page = Math.max(
      1,
      Math.floor((height - heading.length - controls.length - notices.length - 2) / perRun),
    );
    const start = Math.max(0, Math.min(this.selected - Math.floor(page / 2), rows.length - page));
    const listed = rows.slice(start, start + page).flatMap((row, offset) => {
      const selected = start + offset === this.selected;
      if ("process" in row) return this.processRow(row.process, selected, width, line);
      const item = row.run;
      const state = taskStatus(item);
      const { note: done, usage } = progress(this.ctx, item);
      const title = `${runName(this.ctx, item)} · ${state} · ${item.background ? "background" : "foreground"} · ${elapsed(item)}${usage ? ` · ${usage}` : ""}`;
      const mark =
        item.status === "completed"
          ? G.ok
          : isActiveTask(item)
            ? G.running
            : item.status === "unknown"
              ? "?"
              : item.status === "stopped"
                ? G.note
                : "✗";
      const paint =
        item.status === "completed"
          ? c.muted
          : item.status === "failed" || item.status === "partial"
            ? c.danger
            : item.status === "unknown" || item.status === "stopped"
              ? c.notice
              : c.text;
      const first = `${selected ? selectedText(G.cursor) : " "} ${selected ? selectedText(`${mark} ${title}`) : paint(`${mark} ${title}`)}`;
      const note = [done, reportState(item)].filter(Boolean).join(" · ");
      return [
        line(first + (width >= 90 ? `  ${c.muted(plainDisplayText(item.task))}` : "")),
        ...(width < 90 ? [line(`  ${c.muted(plainDisplayText(item.task))}`)] : []),
        line(`  ${c.subtle(note)}`),
      ];
    });
    return [
      ...heading,
      "",
      ...(listed.length ? listed : [c.muted("No tasks in this session yet.")]),
      ...notices,
      c.subtle(
        line(
          `Selected ${rows.length ? this.selected + 1 : 0}/${rows.length}${run ? ` · ${K.enter} shows full source and result` : ""}`,
        ),
      ),
      ...controls.map(c.subtle),
    ].slice(0, height);
  }

  /** 一个后台进程组:标题、命令,以及不经过 Clarook 时怎样停或怎样查。 */
  private processRow(
    item: BackgroundProcess,
    selected: boolean,
    width: number,
    line: (value: string) => string,
  ): string[] {
    const title = `${G.running} Process · ${item.verified ? "running" : "not verified"} · ${fmtDuration(Date.now() - item.startedAt)} · pid ${item.pid}`;
    const first = `${selected ? selectedText(G.cursor) : " "} ${selected ? selectedText(title) : (item.verified ? c.text : c.notice)(title)}`;
    const command = c.muted(processCommand(item.command, width));
    return [
      line(first + (width >= 90 ? `  ${command}` : "")),
      ...(width < 90 ? [line(`  ${command}`)] : []),
      line(`  ${c.subtle(byHand(item))}`),
    ];
  }

  handleInput(data: string): void {
    const rows = this.rows();
    const current = rows[this.selected];
    const run = current && "run" in current ? current.run : undefined;
    this.refusal = undefined;
    const log = pressed(data, "app.tasks.log");
    if (pressed(data, "tui.select.cancel")) {
      if (this.mode === "list") this.ctx.dialog.close();
      else this.mode = "list";
    } else if (this.mode === "stop-all") {
      if (pressed(data, "tui.select.confirm")) {
        this.ctx.work.interrupt();
        this.ctx.deps.tasks?.stopAll();
        this.mode = "list";
        this.ctx.updateStatus();
      }
    } else if (
      pressed(data, "app.tasks.stopAll") &&
      rows.some((row) => "run" in row && isActiveTask(row.run))
    )
      this.mode = "stop-all";
    else if (pressed(data, "app.tasks.stop") && current && "process" in current)
      this.refusal = stopBackgroundProcess(current.process.group);
    else if (pressed(data, "app.tasks.stop") && run && isActiveTask(run)) {
      this.ctx.deps.tasks?.cancel(run.run);
      this.ctx.updateStatus();
    } else if (this.mode !== "list") {
      if (log) {
        this.mode = this.mode === "log" ? "result" : "log";
        this.pager.offset = 0;
      } else if (this.mode === "log" && pressed(data, "app.tools.expand"))
        this.flipped = !this.flipped;
      else this.pager.line(data) || this.pager.scroll(data);
    } else if (pressed(data, "tui.select.up")) this.select(rows, this.selected - 1);
    else if (pressed(data, "tui.select.down")) this.select(rows, this.selected + 1);
    else if (run && (pressed(data, "tui.select.confirm") || log)) {
      this.mode = log ? "log" : "result";
      this.pager.offset = 0;
    }
    this.ctx.tui.requestRender();
  }
}
