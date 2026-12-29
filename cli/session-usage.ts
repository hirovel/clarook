// 跨会话用量:从会话目录里的文件现算,不存汇总。/inspect usage-all 与 clarook sessions usage 共用。
// 记账与单个会话的用量页是同一个 UsageAccumulator;这里只做三件事:挑出带用量的行、认出复制来的请求、按日与模型与项目归类。
import { open, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { clarookHome } from "../src/config.js";
import {
  fmtCost,
  PLACEHOLDER_EVENT,
  type Price,
  UsageAccumulator,
  type UsageEntry,
} from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { isIdentity } from "../src/subagent.js";
import { fmtTok, heading, plural } from "./inspector-format.js";
import { isSessionFile, isSubagentFile, projectSessionsKey } from "./sessions.js";
import { c } from "./theme.js";
import { plainDisplayText } from "./tui-format.js";
import { sliceByColumn, visibleFormatChars, visibleWidth } from "./ui/index.js";

/** 累计器读的事件,加上项目目录;子 agent 的身份事件另按来源认。其余的行只占下标,不解析。 */
const READ = new Set([
  "session/start",
  "session/model",
  "session/directory",
  "session/interrupt",
  "session/exit",
  "request",
  "request/usage",
  "request/error",
  "usage",
  "model/operation",
  "model/operation-end",
  "assistant/message",
  "compaction",
  "decision",
]);
/** 判断一行要不要解析所看的开头:够放下类型、时刻与 ext/event 的来源。 */
const HEAD_BYTES = 128;
/** 一次读取的大小。处理一块只占几毫秒,块之间让出事件循环。 */
const CHUNK_BYTES = 1024 * 1024;
/** 要读的事件一行不会这么长;更长的是损坏的文件,跳过,不整行放进内存。 */
const MAX_LINE_BYTES = 32 * 1024 * 1024;

/** 一次请求(或一笔没有请求引用的旧记录)。复制到别的文件里的同一次请求共用一条。 */
type UsageRecord = Omit<UsageEntry, "request"> & {
  at: string;
  /** 单页按 request 与 usage 事件计请求数;脚本的模型操作只计 token 与花费。 */
  requests: 0 | 1;
  /** 发出时会话所在的目录;旧日志没有记录时不猜。 */
  directory: string | undefined;
  /** 正常返回却没报用量。 */
  unreported?: true;
};

export type UsageRow = {
  name: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** 报过缓存读取的那些请求的输入;命中率按它算,没报的不当作 0%。 */
  cacheInputTokens: number;
  /** 已知价格部分的合计。 */
  cost: number;
  priced: boolean;
  /** 有用量却查不到价格的 token。 */
  unpriced: number;
  /** 正常返回却没报用量的请求数。 */
  unreported: number;
};

export type UsageReport = {
  readAt: Date;
  /** 会话文件数,子 agent 的另计。 */
  sessions: number;
  children: number;
  unreadable: number;
  total: UsageRow;
  /** 按 token 从多到少。 */
  models: UsageRow[];
  projects: UsageRow[];
  /** 本地日 → 输入加输出 token。 */
  days: Map<string, number>;
};

const two = (n: number): string => String(n).padStart(2, "0");

/** 本地日期,2026-12-28 这样的写法。 */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

/** 目录还没建时当作空的;没有权限之类的照抛,不显示成“没有会话”。 */
const none = (error: NodeJS.ErrnoException): never[] => {
  if (error.code === "ENOENT") return [];
  throw error;
};

/**
 * 要读的目录。缺省布局把每个项目分在用户目录下 sessions/ 的一个子目录里:读全部项目,不然按项目的合计只有一行。
 * 自己设的 sessionsDir 或 CLAROOK_SESSIONS 就只读那一个。
 */
export async function usageDirectories(dir: string): Promise<string[]> {
  const root = join(clarookHome(), "sessions");
  if (dirname(resolve(dir)) !== resolve(root)) return [dir];
  const entries = await readdir(root, { withFileTypes: true }).catch(none);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
}

const isCount = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
/** 名字是文字、用量是非负有限数才算数;损坏或别处写的行按没有这条记录处理,不影响其余文件的合计。 */
function sound(value: unknown): value is AgentEvent {
  const event = value as Record<string, unknown> | null;
  if (!event || typeof event !== "object" || typeof event.type !== "string") return false;
  for (const key of ["at", "model", "provider", "cwd"])
    if (event[key] !== undefined && typeof event[key] !== "string") return false;
  if (event.usage === undefined) return true;
  const usage = event.usage as Record<string, unknown> | null;
  if (!usage || !isCount(usage.inputTokens) || !isCount(usage.outputTokens)) return false;
  return Object.values(usage).every((part) => typeof part === "object" || isCount(part));
}

/** 逐行交出一份文件的事件:用不到的行给 PLACEHOLDER_EVENT 占住下标。signal 中止时提前返回。 */
async function readUsageEvents(
  file: string,
  buffer: { bytes: Buffer },
  onEvent: (event: AgentEvent) => void,
  onBytes: (count: number) => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  const typeOf = (view: Buffer, start: number, end: number): string | undefined => {
    const head = view.toString("latin1", start, Math.min(end, start + HEAD_BYTES));
    const type = /^\{"type":"([^"\\]+)"/.exec(head)?.[1];
    return type === "ext/event" && head.includes('"source":"subagent"') ? undefined : type;
  };
  const line = (view: Buffer, start: number, end: number) => {
    const type = typeOf(view, start, end);
    if (type !== undefined && !READ.has(type)) {
      onEvent(PLACEHOLDER_EVENT);
      return;
    }
    const text = view.toString("utf8", start, end).trim();
    if (!text) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // 正在写的末行或坏行:照样占一个下标,后面的引用不错位。
    }
    onEvent(sound(value) ? value : PLACEHOLDER_EVENT);
  };
  const handle = await open(file, "r");
  try {
    let held = 0;
    let skipping = false;
    while (!signal?.aborted) {
      const { bytesRead } = await handle.read(buffer.bytes, held, buffer.bytes.length - held);
      onBytes(bytesRead);
      const view = buffer.bytes.subarray(0, held + bytesRead);
      let start = 0;
      if (skipping) {
        const newline = view.indexOf(10);
        if (newline < 0 && bytesRead) continue;
        skipping = false;
        start = newline < 0 ? view.length : newline + 1;
      }
      for (let end = view.indexOf(10, start); end >= 0; end = view.indexOf(10, start)) {
        line(view, start, end);
        start = end + 1;
      }
      if (!bytesRead) {
        if (start < view.length) line(view, start, view.length);
        return;
      }
      held = view.length - start;
      const type = held >= HEAD_BYTES ? typeOf(view, start, view.length) : undefined;
      if ((type !== undefined && !READ.has(type)) || held > MAX_LINE_BYTES) {
        onEvent(PLACEHOLDER_EVENT);
        skipping = true;
        held = 0;
        continue;
      }
      if (held < buffer.bytes.length) view.copy(buffer.bytes, 0, start);
      else buffer.bytes = Buffer.concat([view], view.length * 2);
    }
  } finally {
    await handle.close();
  }
}

const emptyRow = (name: string): UsageRow => ({
  name,
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheInputTokens: 0,
  cost: 0,
  priced: false,
  unpriced: 0,
  unreported: 0,
});

function addRecord(row: UsageRow, record: UsageRecord): void {
  row.requests += record.requests;
  const { usage, cost } = record;
  if (!usage) {
    if (record.unreported) row.unreported += 1;
    return;
  }
  row.inputTokens += usage.inputTokens;
  row.outputTokens += usage.outputTokens;
  if (usage.cacheReadTokens !== undefined) {
    row.cacheReadTokens += usage.cacheReadTokens;
    row.cacheInputTokens += usage.inputTokens;
  }
  if (cost === undefined) row.unpriced += usage.inputTokens + usage.outputTokens;
  else {
    row.priced = true;
    row.cost += cost;
  }
}

/** 表里的名字来自会话文件:去掉终端序列,改变显示顺序的字符写成编号,换行收成空格。 */
const tableName = (text: string): string =>
  visibleFormatChars(plainDisplayText(text)).replace(/\s+/g, " ").trim();

/** 项目写目录名;同名的几个目录用会话目录的写法(目录名加短散列)区分,不写全路径。 */
function nameProjects(rows: Map<string, UsageRow>): void {
  // Windows 上写的会话拿到别的系统上看,也只写目录名。
  const label = (path: string) =>
    tableName(/^([A-Za-z]:)?\\/.test(path) ? win32.basename(path) : basename(path)) ||
    projectSessionsKey(path);
  const seen = new Map<string, number>();
  for (const path of rows.keys()) seen.set(label(path), (seen.get(label(path)) ?? 0) + 1);
  for (const [path, row] of rows)
    row.name =
      path === ""
        ? "not recorded"
        : (seen.get(label(path)) ?? 0) > 1
          ? projectSessionsKey(path)
          : label(path);
}

/**
 * 读这些目录里的全部会话,给出合计;中止时没有结果。
 *
 * 复制:分叉、复制、提取的会话与 fork 范围的子会话都把旧事件原样抄进新文件,抄来的时刻不变。
 * 所以一次请求按“会话开始时刻 + 最近一个子 agent 身份 + 自己的时刻与模型”认,第一次见到才计;
 * 同一毫秒发出的几次(脚本并行调用)按在文件里的次序分开。只抄到一半的副本缺结算时,由另一份补上。
 * 原会话已经删掉而副本还在时,这次请求仍计一次。
 */
export async function scanUsage(
  directories: readonly string[],
  options: {
    priceFor: (model: string) => Price | undefined;
    signal?: AbortSignal;
    /** 每读完一块调用一次。 */
    onProgress?: (doneBytes: number, totalBytes: number) => void;
  },
): Promise<UsageReport | undefined> {
  const { signal } = options;
  const files: { path: string; bytes: number }[] = [];
  for (const directory of directories) {
    const names = await readdir(directory).catch(none);
    const found = await Promise.all(
      names.filter(isSessionFile).map(async (name) => {
        const path = join(directory, name);
        const info = await stat(path).catch(() => undefined);
        return info?.isFile() ? [{ path, bytes: info.size }] : [];
      }),
    );
    files.push(...found.flat());
  }
  const totalBytes = files.reduce((n, file) => n + file.bytes, 0);
  let doneBytes = 0;
  let unreadable = 0;
  const prices = new Map<string, Price | undefined>();
  const priceFor = (model: string) => {
    if (!prices.has(model)) prices.set(model, options.priceFor(model));
    return prices.get(model);
  };
  const records = new Map<string, UsageRecord>();
  const buffer = { bytes: Buffer.allocUnsafe(CHUNK_BYTES) };

  for (const { path } of files) {
    if (signal?.aborted) return undefined;
    const requests = new Map<number, UsageRecord>();
    const repeats = new Map<string, number>();
    let index = -1;
    let current: AgentEvent = PLACEHOLDER_EVENT;
    let started = "";
    let owner = "";
    let directory: string | undefined;
    const record = (count: 0 | 1, model: string | undefined): UsageRecord => {
      const call = "callId" in current ? current.callId : "reason" in current ? current.reason : "";
      const base = [current.type, started, owner, current.at, model, call].join("|");
      const nth = repeats.get(base) ?? 0;
      repeats.set(base, nth + 1);
      const key = `${base}|${nth}`;
      const known = records.get(key) ?? { at: current.at, model, requests: count, directory };
      records.set(key, known);
      return known;
    };
    const usage = new UsageAccumulator(priceFor, 0, (entry) => {
      const target =
        entry.request !== undefined
          ? requests.get(entry.request)
          : record(current.type === "usage" ? 1 : 0, entry.model);
      if (!target || target.usage) return;
      if (entry.usage) target.usage = entry.usage;
      else if (entry.request === undefined) target.unreported = true;
      if (entry.cost !== undefined) target.cost = entry.cost;
    });
    try {
      await readUsageEvents(
        path,
        buffer,
        (event) => {
          index++;
          current = event;
          if (event !== PLACEHOLDER_EVENT) {
            if (event.type === "session/start") started = event.at;
            else if (event.type === "session/directory") directory = event.cwd;
            else if (isIdentity(event)) owner = String(event.payload?.id);
            else if (event.type === "request")
              requests.set(
                index,
                record(1, event.provider ? `${event.provider}/${event.model}` : event.model),
              );
            else if (event.type === "model/operation")
              requests.set(index, record(0, `${event.provider}/${event.model}`));
          }
          usage.add(event);
        },
        (count) => {
          doneBytes += count;
          options.onProgress?.(doneBytes, totalBytes);
        },
        signal,
      );
    } catch (error) {
      // 读的途中被删掉的会话不算读不了。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") unreadable++;
    }
    for (const request of usage.unreported) {
      const target = requests.get(request);
      if (target) target.unreported = true;
    }
  }

  const total = emptyRow("total");
  const models = new Map<string, UsageRow>();
  const projects = new Map<string, UsageRow>();
  const days = new Map<string, number>();
  const rowOf = (rows: Map<string, UsageRow>, key: string) => {
    let row = rows.get(key);
    if (!row) {
      row = emptyRow(tableName(key));
      rows.set(key, row);
    }
    return row;
  };
  let folded = 0;
  for (const record of records.values()) {
    if (++folded % 2000 === 0) await nextTurn();
    if (signal?.aborted) return undefined;
    const model = record.model ?? "unknown model";
    addRecord(total, record);
    addRecord(rowOf(models, model), record);
    addRecord(rowOf(projects, record.directory ?? ""), record);
    const sent = new Date(record.at);
    if (record.usage && !Number.isNaN(sent.getTime())) {
      const day = localDay(sent);
      days.set(day, (days.get(day) ?? 0) + record.usage.inputTokens + record.usage.outputTokens);
    }
  }
  if (signal?.aborted) return undefined;
  nameProjects(projects);
  const ranked = (rows: Map<string, UsageRow>) =>
    [...rows.values()].sort(
      (a, b) =>
        b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens) ||
        b.requests - a.requests,
    );
  const children = files.filter((file) => isSubagentFile(file.path)).length;
  return {
    readAt: new Date(),
    sessions: files.length - children,
    children,
    unreadable,
    total,
    models: ranked(models),
    projects: ranked(projects),
    days,
  };
}

// ---------- 文字 ----------

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
/** 从少到多;深浅只靠字符,NO_COLOR 与 16 色下一样能读。 */
const SHADES = ["░", "▒", "▓", "█"];
/** 一张表最多列的行;其余合成一行。 */
const TABLE_ROWS = 12;

/** 格子图:一列一周(周一在上),最后一列是本周,列数由宽度定,最多 53 周。一档是上一档的三倍,最深一档到最忙的一天。 */
function calendarLines(days: ReadonlyMap<string, number>, width: number, now: Date): string[] {
  const weeks = Math.max(1, Math.min(53, Math.floor((width - 5) / 2)));
  const sinceMonday = (now.getDay() + 6) % 7;
  // 用日历加减,不用毫秒:夏令时切换的那天不是 24 小时。
  const dayAt = (week: number, weekday: number) =>
    new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() - sinceMonday - (weeks - 1 - week) * 7 + weekday,
    );
  const tokens = (week: number, weekday: number) => days.get(localDay(dayAt(week, weekday))) ?? 0;
  const columns = Array.from({ length: weeks }, (_, week) => week);
  const max = Math.max(
    ...columns.flatMap((week) => [0, 1, 2, 3, 4, 5, 6].map((d) => tokens(week, d))),
  );
  const limits = [27, 9, 3].map((part) => Math.ceil(max / part));
  let months = "";
  for (const week of columns) {
    // 月名写在含该月 1 日的那一周上,还没到的 1 日不算;第一列不足一个月也写,离下一个月名太近时不写。
    const last = dayAt(week, week === weeks - 1 ? sinceMonday : 6);
    if (last.getDate() > 7 && (week > 0 || last.getDate() > 21)) continue;
    months = `${months.padEnd(week * 2)}${MONTHS[last.getMonth()]}`;
  }
  const cell = (week: number, weekday: number) => {
    if (week === weeks - 1 && weekday > sinceMonday) return " ";
    const n = tokens(week, weekday);
    if (!n) return c.subtle("·");
    const level = limits.findIndex((limit) => n < limit);
    return c.notice(SHADES[level < 0 ? 3 : level] as string);
  };
  return [
    c.subtle(`     ${months}`),
    ...["Mon", "", "Wed", "", "Fri", "", ""].map(
      (name, weekday) =>
        `${c.subtle(name.padEnd(5))}${columns.map((week) => cell(week, weekday)).join(" ")}`,
    ),
    max
      ? `     ${c.subtle("· 0")}${SHADES.map((shade, i) => `  ${c.notice(shade)} ${c.subtle(i < 3 ? `<${fmtTok(limits[i])}` : `≤${fmtTok(max)}`)}`).join("")} ${c.subtle("tokens/day")}`
      : c.subtle(`     No tokens in these ${weeks} weeks.`),
  ];
}

function costCell(row: UsageRow): string {
  if (!row.priced) return row.unpriced ? "price unknown" : "no usage";
  return `${row.unpriced || row.unreported ? "≥" : ""}${fmtCost(row.cost)}`;
}

/** 前几行照列,其余合成一行。 */
function topRows(rows: readonly UsageRow[]): UsageRow[] {
  const rest = rows.slice(TABLE_ROWS);
  if (!rest.length) return [...rows];
  const more = emptyRow(`+${rest.length} more`);
  for (const row of rest)
    for (const key of Object.keys(more) as (keyof UsageRow)[]) {
      if (key === "priced") more.priced ||= row.priced;
      else if (key !== "name") more[key] += row[key];
    }
  return [...rows.slice(0, TABLE_ROWS), more];
}

function tableLines(head: string, rows: readonly UsageRow[], nameWidth: number): string[] {
  // 放不下时留末尾:模型名的版本在后面,前面是供应商。
  const clip = (text: string, to: number) => {
    const wide = visibleWidth(text);
    const cut = wide > to ? `…${sliceByColumn(text, wide - to + 1, to - 1, true)}` : text;
    return cut + " ".repeat(Math.max(0, to - visibleWidth(cut)));
  };
  const cells = (requests: string, tokens: string, cached: string, cost: string) =>
    `${requests.padStart(6)}${tokens.padStart(7)}${cached.padStart(7)}${cost.padStart(14)}`;
  return [
    `${heading(clip(head, nameWidth))}${c.subtle(cells("req", "tokens", "cached", "cost"))}`,
    ...rows.map(
      (row) =>
        `  ${c.text(clip(row.name, nameWidth - 2))}${c.subtle(
          cells(
            String(row.requests),
            fmtTok(row.inputTokens + row.outputTokens),
            row.cacheInputTokens
              ? `${Math.round((row.cacheReadTokens / row.cacheInputTokens) * 100)}%`
              : "—",
            costCell(row),
          ),
        )}`,
    ),
  ];
}

/** 用量页与命令行打印的正文;说明行不折,由调用方按宽度折。 */
export function usageText(report: UsageReport, width: number, now = new Date()): string {
  const { total } = report;
  const first = [...report.days.keys()].sort()[0];
  const head = c.text(
    [
      plural(report.sessions, "saved session"),
      ...(report.children ? [plural(report.children, "sub-agent")] : []),
      ...(first ? [`since ${first}`] : []),
    ].join(" · "),
  );
  if (!total.requests && !total.priced && !total.unpriced)
    return [head, c.subtle("No requests in these sessions yet.")].join("\n");
  const missing = [
    ...(total.unpriced ? [`${fmtTok(total.unpriced)} tokens with no known price`] : []),
    ...(total.unreported
      ? [`${plural(total.unreported, "request")} that came back without usage`]
      : []),
  ];
  const models = topRows(report.models);
  const projects = topRows(report.projects);
  // 两张表的列对齐。60 列也放得下:请求 6,token 与缓存各 7,花费 14,其余给名字。
  const nameWidth = Math.min(
    Math.max(12, width - 34),
    Math.max(10, ...[...models, ...projects].map((row) => visibleWidth(row.name) + 2)),
  );
  const time = `${two(report.readAt.getHours())}:${two(report.readAt.getMinutes())}`;
  return [
    head,
    c.text(
      `${plural(total.requests, "request")} · ${fmtTok(total.inputTokens + total.outputTokens)} tokens · ${costCell(total)}`,
    ),
    "",
    ...calendarLines(report.days, width, now),
    "",
    ...tableLines("By model", models, nameWidth),
    "",
    ...tableLines("By project", projects, nameWidth),
    "",
    ...(missing.length ? [c.notice(`Not in the cost: ${missing.join(", ")}.`)] : []),
    ...(report.unreadable
      ? [c.danger(`${plural(report.unreadable, "session file")} could not be read.`)]
      : []),
    c.subtle(
      `Counted at ${time} from the session files; no summary is stored. Each request counts once, on the local day it was sent, also when a fork, a copy or a sub-agent carries it again. Deleted sessions and sessions kept in other folders are not counted. Costs are reported tokens at current prices, not a bill.`,
    ),
  ].join("\n");
}
