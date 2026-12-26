// 任务面板只读运行所有者与原日志;浏览不投递报告、不恢复任务、不调用模型。

import { costReading, fmtCostApprox, type UsageTotals, usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { isActiveTask, type TaskRun, unreadableChildNotice } from "../src/subagent.js";
import { eventSummary } from "./inspector-events.js";
import { imageSlots, pctOf, plural } from "./inspector-format.js";
import { collectRequests, type RequestRecord } from "./inspector-requests.js";
import { K, keyLabel, pressed } from "./keybindings.js";
import { c, G, selectedText } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { plainDisplayText } from "./tui-format.js";
import { DetailPager } from "./tui-palette.js";
import { spendPrice } from "./tui-status.js";
import {
  type Component,
  expandImageSlots,
  sliceImageLines,
  truncateToWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

/** 子 agent 的名字:对话卡片、检视器标签与 /tasks 共用;审查者带 review 前缀。前台后台是属性,不进名字。 */
export function subName(info: { index: number | string; type: string }): string {
  return info.type === "review" ? `review · sub #${info.index}` : `sub #${info.index}`;
}

/**
 * 子会话在界面上的名字 sub #N:卡片、/tasks、/inspect usage、检视器标签与时间线同一个序号(`childDisplayOrder`)。
 * 本进程没有它的卡片时(续接之前跑的,或子会话再派出的)取任务持有者定好的序号,再下一级写成 sub #1.2;
 * 都没有的用会话 id 的前五位。
 */
export function childName(
  ctx: TuiContext,
  child: { id: string; type: string },
  run?: string,
): string {
  const views = ctx.children.views;
  const view =
    (run === undefined ? undefined : views.find((v) => v.info.run === run)) ??
    views.find((v) => v.info.id === child.id);
  if (view) return subName(view.info);
  const index = ctx.deps.tasks?.displayNumber(child.id);
  if (index !== undefined) return subName({ index, type: child.type });
  const short = `sub ${child.id.replace(/^sub-/, "").slice(0, 5)}`;
  return child.type === "review" ? `review · ${short}` : short;
}

/**
 * 本会话的直接子会话的事件数组:任务持有者打开会话时从磁盘读到的与本进程开的,和 /tasks 同一来源。
 * 时间线与 HTML 导出共用。宿主没给任务持有者时取对话里的子卡片,续聊同一子会话的几张卡片只算一份。
 */
export function childSessionEvents(ctx: TuiContext): (readonly AgentEvent[])[] {
  const logs = ctx.deps.tasks?.childLogs() ?? new Set(ctx.children.views.map((v) => v.info.log));
  return Array.from(logs, (log) => log.events);
}

function runName(ctx: TuiContext, run: TaskRun): string {
  return childName(ctx, run, run.run);
}

/**
 * 日志页的一行:类型加检视器事件页同一句人读的话;原文 JSON 在检视器里。正文显示前去掉终端控制。
 * records 由调用方每帧算一次传入:不传时 eventSummary 会对每条请求事件重算整份请求表,帧耗时随日志长度平方增长。
 */
function logLine(
  events: readonly AgentEvent[],
  index: number,
  records: readonly RequestRecord[],
): string {
  const s = eventSummary(events, index, records);
  return `${(events[index] as AgentEvent).type} ${s.sign} ${s.text}`;
}

export function taskStatus(run: TaskRun): string {
  return run.status[0]?.toUpperCase() + run.status.slice(1);
}

function elapsed(run: TaskRun): string {
  const milliseconds = run.durationMs ?? Date.now() - Date.parse(run.startedAt);
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function reportState(run: TaskRun): string {
  if (!run.background || isActiveTask(run)) return "";
  if (run.status === "unknown") return "Interrupted · no final result";
  return run.reported ? "Reported" : "Report pending";
}

/** 一次运行在子日志里的那一段:task/start 之后到 task/end,还没结束就到末尾;from 是这一段在原日志的起点。 */
function runEvents(ctx: TuiContext, run: TaskRun): { own: readonly AgentEvent[]; from: number } {
  const events = ctx.deps.tasks?.logFor(run.run)?.events ?? [];
  let start = -1;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === "task/start" && event.run === run.run) {
      start = index;
      break;
    }
  }
  if (start < 0) return { own: [], from: 0 };
  const end = events.findIndex((event) => event.type === "task/end" && event.run === run.run);
  return { own: events.slice(start + 1, end >= 0 ? end : undefined), from: start + 1 };
}

/** 一段用量的读数:请求数 · 花费 · 缓存命中率。花费按状态栏同一规则,缺价格或用量就不写;没报缓存读取就不写命中率。 */
function usageReading(totals: UsageTotals, requests: number): string {
  const cost = costReading(totals);
  return [
    `${requests} req`,
    ...(cost !== undefined ? [fmtCostApprox(cost)] : []),
    ...(totals.cacheReported && totals.inputTokens > 0
      ? [`cache ${pctOf(totals.cacheReadTokens, totals.inputTokens)}`]
      : []),
  ].join(" · ");
}

/** 一次运行自己的请求读数;还没发请求时为空。/tasks 的行、审查者的子卡片与结论卡片共用。 */
export function runUsage(ctx: TuiContext, run: TaskRun): string {
  return spanUsage(ctx, runEvents(ctx, run));
}

function spanUsage(ctx: TuiContext, span: ReturnType<typeof runEvents>): string {
  const requests = span.own.filter((event) => event.type === "request").length;
  return requests ? usageReading(usageTotals(span.own, spendPrice(ctx), span.from), requests) : "";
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

/** 单一列表/详情状态;实时重画从TaskSessions取得新快照,不复制运行状态。 */
export class TasksView implements Component {
  private selected = 0;
  /** 选中的那次运行:行序变化(新任务插在审查者之前)时光标跟着它走。 */
  private selectedRun: string | undefined;
  private mode: "list" | "result" | "log" | "stop-all" = "list";
  private readonly pager = new DetailPager();

  constructor(private readonly ctx: TuiContext) {}

  invalidate(): void {}

  /** 模型派的任务按开始时间在前,审查者在后:打开时选中的是派出去的任务。 */
  private runs(): TaskRun[] {
    const all = this.ctx.deps.tasks?.runs() ?? [];
    const runs = [
      ...all.filter((run) => run.type !== "review"),
      ...all.filter((run) => run.type === "review"),
    ];
    const at = runs.findIndex((run) => run.run === this.selectedRun);
    this.selected = at >= 0 ? at : Math.min(this.selected, Math.max(0, runs.length - 1));
    this.selectedRun = runs[this.selected]?.run;
    return runs;
  }

  private select(runs: readonly TaskRun[], index: number): void {
    this.selected = Math.max(0, Math.min(runs.length - 1, index));
    this.selectedRun = runs[this.selected]?.run;
  }

  render(width: number): string[] {
    const inner = Math.max(1, width - 2);
    const height = Math.max(4, this.ctx.deps.terminal.rows - 2);
    const wrap = (value: string) =>
      plainDisplayText(value)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(line, inner));
    const line = (value: string) => truncateToWidth(value, inner, "…");
    const runs = this.runs();
    const run = runs[this.selected];
    const running = runs.filter((item) => isActiveTask(item)).length;
    const pending = runs.filter((item) => reportState(item) === "Report pending").length;
    const heading = [
      c.bold(c.text("Tasks · current session")),
      c.subtle(line(`${running} active · ${pending} reports pending · ${runs.length} total`)),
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
      // 先给结果与花费;编号与路径放在后面,矮终端的首屏是结果。
      const summary = [
        `${name} · ${taskStatus(run)} · ${run.background ? "Background" : "Foreground"} · ${elapsed(run)}${usage ? ` · ${usage}` : ""}`,
        run.task,
        ...(state ? [state] : []),
        ...(run.reason ? [`Reason: ${run.reason}`] : []),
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
      ];
      const events = this.ctx.deps.tasks?.logFor(run.run)?.events;
      const logNote = `Each record in full: /inspect events, then ${K.sides} to ${name}`;
      // 日志行每帧只算一次:纯文字与带图两种排版共用。
      const records = this.mode === "log" && events ? collectRequests(events) : [];
      const logLines =
        this.mode === "log" && events
          ? events.map((_, index) => logLine(events, index, records))
          : [];
      const content =
        this.mode === "log"
          ? events
            ? [...logLines, "", logNote].join("\n")
            : "Log is not open in this process."
          : run.text ||
            (isActiveTask(run)
              ? "No final result yet. The task is still active."
              : "No output was recorded.");
      const controls = wrap(
        `${K.move} scroll · ${keyLabel("app.tasks.log")} ${this.mode === "log" ? "result" : "log"}${isActiveTask(run) ? ` · ${keyLabel("app.tasks.stop")} Stop task` : ""} · ${K.esc} list`,
      );
      const page = Math.max(1, height - heading.length - controls.length - 2);
      // 日志里带图片的记录:图片接在那条记录的文字下面,一张图最高占满这一页。
      const slots = this.mode === "log" ? (events ?? []).map(eventImageSlots) : [];
      const body = slots.some((each) => each.length > 0)
        ? expandImageSlots(
            [
              ...summary.flatMap(wrap),
              ...logLines.flatMap((text, index) => [...wrap(text), ...(slots[index] as string[])]),
              ...wrap(logNote),
              ...details.flatMap(wrap),
            ],
            inner,
            page,
            this.ctx.deps.imageWidthCells,
          )
        : [...summary, content, ...details].flatMap(wrap);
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
    // 停止只对还在跑的任务有意义:选中的任务已结束时不提示。
    const controls = [
      ...wrap(
        `${K.move} choose · ${K.enter} result · ${keyLabel("app.tasks.log")} log${run && isActiveTask(run) ? ` · ${keyLabel("app.tasks.stop")} Stop task` : ""}`,
      ),
      ...wrap(
        `${runs.some(isActiveTask) ? `${keyLabel("app.tasks.stopAll")} Stop all tasks in this session · ` : ""}${K.esc} back`,
      ),
    ];
    // 打开会话时读不了的子会话文件:不是任务行,选不中;原因里有文件与行号,折行不截断。
    const unreadable = (this.ctx.deps.tasks?.unreadable() ?? []).flatMap((child) =>
      wrap(`✗ ${unreadableChildNotice(child)}`).map(c.danger),
    );
    const perRun = width >= 90 ? 2 : 3;
    const page = Math.max(
      1,
      Math.floor((height - heading.length - controls.length - unreadable.length - 2) / perRun),
    );
    const start = Math.max(0, Math.min(this.selected - Math.floor(page / 2), runs.length - page));
    const rows = runs.slice(start, start + page).flatMap((item, offset) => {
      const index = start + offset;
      const selected = index === this.selected;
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
      ...(rows.length ? rows : [c.muted("No tasks in this session yet.")]),
      ...unreadable,
      c.subtle(
        line(
          `Selected ${runs.length ? this.selected + 1 : 0}/${runs.length} · ${K.enter} shows full source and result`,
        ),
      ),
      ...controls.map(c.subtle),
    ].slice(0, height);
  }

  handleInput(data: string): void {
    const runs = this.runs();
    const run = runs[this.selected];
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
    } else if (pressed(data, "app.tasks.stopAll") && runs.some(isActiveTask))
      this.mode = "stop-all";
    else if (pressed(data, "app.tasks.stop") && run && isActiveTask(run)) {
      this.ctx.deps.tasks?.cancel(run.run);
      this.ctx.updateStatus();
    } else if (this.mode !== "list") {
      if (log) {
        this.mode = this.mode === "log" ? "result" : "log";
        this.pager.offset = 0;
      } else this.pager.line(data) || this.pager.scroll(data);
    } else if (pressed(data, "tui.select.up")) this.select(runs, this.selected - 1);
    else if (pressed(data, "tui.select.down")) this.select(runs, this.selected + 1);
    else if (run && (pressed(data, "tui.select.confirm") || log)) {
      this.mode = log ? "log" : "result";
      this.pager.offset = 0;
    }
    this.ctx.tui.requestRender();
  }
}
