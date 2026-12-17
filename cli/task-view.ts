// 任务面板只读运行所有者与原日志;浏览不投递报告、不恢复任务、不调用模型。

import { costReading, fmtCostApprox, type UsageTotals, usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { isActiveTask, type TaskRun } from "../src/subagent.js";
import { imageSlots } from "./inspector-format.js";
import { K, keyLabel, pressed } from "./keybindings.js";
import { c, G, selectedText } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { plainDisplayText } from "./tui-format.js";
import { spendPrice } from "./tui-status.js";
import { expandImageSlots, sliceImageLines } from "./ui/image.js";
import { type Component, truncateToWidth, wrapTextWithAnsi } from "./ui/index.js";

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
      ? [`cache ${Math.round((totals.cacheReadTokens / totals.inputTokens) * 100)}%`]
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
    note: `${steps} ${steps === 1 ? "step" : "steps"} · ${tools} ${tools === 1 ? "tool" : "tools"}`,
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
  private mode: "list" | "result" | "log" | "stop-all" = "list";
  private offset = 0;
  private page = 1;

  constructor(private readonly ctx: TuiContext) {}

  invalidate(): void {}

  render(width: number): string[] {
    const inner = Math.max(1, width - 2);
    const height = Math.max(4, this.ctx.deps.terminal.rows - 2);
    const wrap = (value: string) =>
      plainDisplayText(value)
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(line, inner));
    const line = (value: string) => truncateToWidth(value, inner, "…");
    const runs = this.ctx.deps.tasks?.runs() ?? [];
    this.selected = Math.min(this.selected, Math.max(0, runs.length - 1));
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
      const metadata = [
        `${taskStatus(run)} · ${run.background ? "Background" : "Foreground"} · ${elapsed(run)}`,
        run.task,
        `Task: ${run.id}`,
        `Run: ${run.run}`,
        `Source session: ${run.parentPath ?? this.ctx.deps.info.sessionFile}`,
        `Context: ${run.scope} · type: ${run.type}`,
        `Log: ${run.sessionPath ?? "In memory"}`,
        ...(state ? [state] : []),
        ...(run.reason ? [`Reason: ${run.reason}`] : []),
        "",
      ];
      const events = this.ctx.deps.tasks?.logFor(run.run)?.events;
      const content =
        this.mode === "log"
          ? (events?.map((event) => JSON.stringify(event)).join("\n") ??
            "Log is not open in this process.")
          : run.text ||
            (isActiveTask(run)
              ? "No final result yet. The task is still active."
              : "No output was recorded.");
      const text = [...metadata, content].flatMap(wrap);
      const controls = wrap(
        `${K.move} scroll · ${keyLabel("app.tasks.log")} log/result · ${keyLabel("app.tasks.stop")} Stop task · ${K.esc} list`,
      );
      this.page = Math.max(1, height - heading.length - controls.length - 2);
      // 日志里带图片的记录:图片接在那条记录的文字下面,一张图最高占满这一页。
      const slots = this.mode === "log" ? (events ?? []).map(eventImageSlots) : [];
      const body = slots.some((each) => each.length > 0)
        ? expandImageSlots(
            [
              ...metadata.flatMap(wrap),
              ...(events ?? []).flatMap((event, index) => [
                ...wrap(JSON.stringify(event)),
                ...(slots[index] as string[]),
              ]),
            ],
            inner,
            this.page,
            this.ctx.deps.imageWidthCells,
          )
        : text;
      this.offset = Math.min(this.offset, Math.max(0, body.length - this.page));
      return [
        ...heading,
        "",
        ...sliceImageLines(body, this.offset, this.offset + this.page),
        ...controls.map(c.subtle),
      ];
    }
    const controls = [
      ...wrap(
        `${K.move} choose · ${K.enter} result · ${keyLabel("app.tasks.log")} log · ${keyLabel("app.tasks.stop")} Stop task`,
      ),
      ...wrap(`${keyLabel("app.tasks.stopAll")} Stop all tasks in this session · ${K.esc} back`),
    ];
    const perRun = width >= 90 ? 2 : 3;
    const page = Math.max(1, Math.floor((height - heading.length - controls.length - 2) / perRun));
    const start = Math.max(0, Math.min(this.selected - Math.floor(page / 2), runs.length - page));
    const rows = runs.slice(start, start + page).flatMap((item, offset) => {
      const index = start + offset;
      const selected = index === this.selected;
      const state = taskStatus(item);
      const { note: done, usage } = progress(this.ctx, item);
      const title = `${item.background ? "BG" : "FG"} ${index + 1} · ${state} · ${elapsed(item)}${usage ? ` · ${usage}` : ""}`;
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
      c.subtle(
        line(
          `Selected ${runs.length ? this.selected + 1 : 0}/${runs.length} · ${K.enter} shows full source and result`,
        ),
      ),
      ...controls.map(c.subtle),
    ].slice(0, height);
  }

  handleInput(data: string): void {
    const runs = this.ctx.deps.tasks?.runs() ?? [];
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
    } else if (pressed(data, "app.tasks.stopAll")) this.mode = "stop-all";
    else if (pressed(data, "app.tasks.stop") && run && isActiveTask(run)) {
      this.ctx.deps.tasks?.cancel(run.run);
      this.ctx.updateStatus();
    } else if (this.mode !== "list") {
      if (log) {
        this.mode = this.mode === "log" ? "result" : "log";
        this.offset = 0;
      } else if (pressed(data, "tui.select.up")) this.offset = Math.max(0, this.offset - 1);
      else if (pressed(data, "tui.select.down")) this.offset += 1;
      else if (pressed(data, "tui.select.pageUp"))
        this.offset = Math.max(0, this.offset - this.page);
      else if (pressed(data, "tui.select.pageDown")) this.offset += this.page;
    } else if (pressed(data, "tui.select.up")) this.selected = Math.max(0, this.selected - 1);
    else if (pressed(data, "tui.select.down"))
      this.selected = Math.min(runs.length - 1, this.selected + 1);
    else if (run && (pressed(data, "tui.select.confirm") || log)) {
      this.mode = log ? "log" : "result";
      this.offset = 0;
    }
    this.ctx.tui.requestRender();
  }
}
