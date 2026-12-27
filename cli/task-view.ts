// 子 agent 运行的名字与读数:对话卡片、检视器、时间线、审查卡片与任务面板(tui-tasks.ts)共用。

import { costReading, fmtCostApprox, type UsageTotals, usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import type { TaskRun } from "../src/subagent.js";
import { pctOf } from "./inspector-format.js";
import type { TuiContext } from "./tui-context.js";
import { spendPrice } from "./tui-status.js";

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

/** 一次运行在子日志里的那一段:task/start 之后到 task/end,还没结束就到末尾;from 是这一段在原日志的起点。 */
export function runEvents(
  ctx: TuiContext,
  run: TaskRun,
): { own: readonly AgentEvent[]; from: number } {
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

export function spanUsage(ctx: TuiContext, span: ReturnType<typeof runEvents>): string {
  const requests = span.own.filter((event) => event.type === "request").length;
  return requests ? usageReading(usageTotals(span.own, spendPrice(ctx), span.from), requests) : "";
}
