// 某一回合改了哪些文件、改成什么样。只读已有的文件记录:改前副本、写下内容的摘要、write 与 edit 的调用。
// 不写事件。一回合可能有别处的改动夹在中间,接不上的地方断开,各段分别比较,别处的改动不算进回合。
import { eventIndex } from "../src/event-index.js";
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import type { ContentRef } from "../src/recording.js";
import { contentText } from "../src/tool-result.js";
import {
  changeAt,
  contentDiff,
  type FileChange,
  hash,
  overflowAt,
  type ShellOverflow,
  tooLarge,
} from "./file-history.js";
import { plural } from "./inspector-format.js";
import { BACKGROUND_NOTE } from "./tools/bash.js";
import type { DiffLine } from "./tools/diff.js";
import { readCurrent } from "./tools/fs.js";
import { DEFAULT_BYTES } from "./tools/truncate.js";

/** 回合结束行认出的各回合开始处,升序。它跟着日志走,只在内存里:/diff 的回合与那一行说的是同一段。 */
export const turnsSeen = new WeakMap<EventLog, number[]>();

type Entry = { index: number; change: FileChange };
type Records = {
  changes: Entry[];
  overflows: { index: number; overflow: ShellOverflow }[];
  /** 同一路径的改动,按先后;所有路线与恢复都在内,日志顺序就是时间顺序。 */
  byPath: Map<string, Entry[]>;
  /** 存下的副本,按内容的摘要找。 */
  copies: Map<string, ContentRef>;
};

/** 事件数组冻结、追加即换新引用,所以按数组记住:一屏有几行回合结束行时只归拢一次。 */
const recordsMemo = new WeakMap<readonly AgentEvent[], Records>();

function records(events: readonly AgentEvent[]): Records {
  const known = recordsMemo.get(events);
  if (known) return known;
  const found: Records = { changes: [], overflows: [], byPath: new Map(), copies: new Map() };
  for (const index of eventIndex(events).positions(events.length, "ext/event")) {
    const overflow = overflowAt(events, index);
    if (overflow) found.overflows.push({ index, overflow });
    const change = changeAt(events, index);
    if (!change) continue;
    const entry = { index, change };
    found.changes.push(entry);
    const same = found.byPath.get(change.path);
    if (same) same.push(entry);
    else found.byPath.set(change.path, [entry]);
    if (change.before && change.beforeHash && change.before.missingFrom === undefined)
      found.copies.set(change.beforeHash, change.before);
  }
  recordsMemo.set(events, found);
  return found;
}

/** 一段事件;to 不含在内。 */
export type Span = { from: number; to: number };

/** 这一段里属于当前路线的改动。恢复不是回合做的。 */
function own(events: readonly AgentEvent[], { from, to }: Span) {
  const route = history(events);
  const inside = ({ index }: { index: number }) => index >= from && index < to && route.has(index);
  const { changes, overflows } = records(events);
  return {
    changes: changes.filter((entry) => entry.change.by !== "restore" && inside(entry)),
    overflows: overflows.filter(inside),
  };
}

export const overflowsIn = (log: EventLog, span: Span): ShellOverflow[] =>
  own(log.events, span).overflows.map(({ overflow }) => overflow);

export type Turn = Span & {
  /** 当前路线上的第几回合,从 1 数。 */
  n: number;
};

/** 当前路线上有文件改动的回合,和路线上一共几个回合。 */
export function changedTurns(log: EventLog): { turns: Turn[]; total: number } {
  const { events } = log;
  const route = history(events);
  const starts = (turnsSeen.get(log) ?? []).filter((start) => route.has(start));
  const turns = starts.map((from, i) => ({ from, to: starts[i + 1] ?? events.length, n: i + 1 }));
  const { changes, overflows } = own(events, { from: 0, to: events.length });
  const at = [...changes, ...overflows].map(({ index }) => index);
  return {
    turns: turns.filter(({ from, to }) => at.some((i) => i >= from && i < to)),
    total: turns.length,
  };
}

export type TurnFile = {
  path: string;
  /** 有一次是 shell 命令运行期间变的:那个工具。 */
  shell?: string;
  /** 依次是逐行的改动,或一句说明。 */
  parts: (DiffLine[] | string)[];
  /** 回合写下的最后内容的摘要。 */
  version: string | null;
  /** 这一回合前后,记录之外的改动与恢复。 */
  around: string[];
};

const ELSEWHERE = "Something else changed this file here. That change is not included.";
const NOT_KEPT =
  "Content not shown: the file has changed since, and what this turn wrote was not saved.";

/** 摘要是真的摘要:shell 改动读不到之后的内容时记的是一句话。 */
const known = (value: string | null | undefined): value is string | null =>
  value === null || (value !== undefined && /^[0-9a-f]{64}$/.test(value));

/** 磁盘上现在的内容的摘要;读不到或太大时返回 undefined。 */
export function diskHash(path: string): string | null | undefined {
  try {
    const bytes = readCurrent(path);
    return bytes === "too large" ? undefined : hash(bytes);
  } catch {
    return undefined;
  }
}

/** 当前路线上这一段事件改过的文件,按第一次改动的先后;改回原样的不列。 */
export function turnFiles(log: EventLog, span: Span): TurnFile[] {
  const { events, recording: store } = log;
  if (!store) return [];
  const { byPath, copies } = records(events);
  const groups = new Map<string, Entry[]>();
  for (const entry of own(events, span).changes) {
    const group = groups.get(entry.change.path);
    if (group) group.push(entry);
    else groups.set(entry.change.path, [entry]);
  }

  /** 这次改动写下的内容。每个来源都要与记下的摘要相同才算,所以不会拿到别人改过的。 */
  const written = ({ index, change }: Entry): Buffer | null | undefined => {
    const { afterHash } = change;
    if (afterHash === null) return null;
    const exact = (read: () => Uint8Array | string | null | undefined) => {
      try {
        const data = read();
        if (data === null || data === undefined) return undefined;
        const bytes = Buffer.from(data as Uint8Array);
        return hash(bytes) === afterHash ? bytes : undefined;
      } catch {
        // 读不到:换下一个来源。
        return undefined;
      }
    };
    const { before, by, callId } = change;
    const copy = copies.get(afterHash);
    return (
      // write 的正文就在日志里,不用读盘。
      exact(() => (by === "write" ? writtenText(events, index, span.from, callId) : undefined)) ??
      (copy && exact(() => store.readBytes(copy))) ??
      exact(() => {
        const disk = readCurrent(change.path);
        return disk === "too large" ? undefined : disk;
      }) ??
      // 之后被别处改掉、又没有副本:照 edit 的执行记录重做一遍。
      exact(() =>
        by === "edit" && before
          ? editedText(Buffer.from(store.readBytes(before)).toString("utf8"), events, index, callId)
          : undefined,
      )
    );
  };

  const compare = (first: FileChange, last: Entry): DiffLine[] | string | undefined => {
    if (first.before === undefined)
      return `Earlier contents were not saved (${first.skipped ?? "unknown"}).`;
    if (first.beforeHash === last.change.afterHash) return undefined;
    if (first.before?.missingFrom !== undefined) return "The saved copy is incomplete.";
    if ((first.before?.bytes ?? 0) > DEFAULT_BYTES) return tooLarge(DEFAULT_BYTES);
    const after = written(last);
    if (after === undefined) return NOT_KEPT;
    try {
      return contentDiff(first.before && Buffer.from(store.readBytes(first.before)), after);
    } catch {
      return "The saved copy cannot be read.";
    }
  };

  const files: TurnFile[] = [];
  for (const [path, group] of groups) {
    const parts: (DiffLine[] | string)[] = [];
    let first = group[0] as Entry;
    let gap = false;
    group.forEach((entry, i) => {
      const next = group[i + 1];
      // 下一次接着这一次写下的内容改:中间没有别人,合成一段。
      if (
        next &&
        next.change.before !== undefined &&
        next.change.beforeHash === entry.change.afterHash
      )
        return;
      const part = compare(first.change, entry);
      if (part !== undefined) {
        if (gap && parts.length) parts.push(ELSEWHERE);
        parts.push(part);
        gap = false;
      }
      if (!next) return;
      gap ||= next.change.before !== undefined && known(entry.change.afterHash);
      first = next;
    });
    if (!parts.length) continue;

    const last = group.at(-1) as Entry;
    const all = byPath.get(path) as Entry[];
    const start = (group[0] as Entry).change;
    const before = all[all.indexOf(group[0] as Entry) - 1]?.change;
    const later = all.slice(all.indexOf(last) + 1).map(({ change }) => change);
    const now = later[0] ? later[0].beforeHash : diskHash(path);
    const around = [
      ...(before &&
      known(before.afterHash) &&
      known(start.beforeHash) &&
      before.afterHash !== start.beforeHash
        ? ["edited elsewhere before"]
        : []),
      ...(later.some((change) => change.by === "restore")
        ? ["restored since"]
        : known(last.change.afterHash) && known(now) && now !== last.change.afterHash
          ? ["edited elsewhere since"]
          : []),
    ];
    const shell = group.filter(({ change }) => change.by === "shell").at(-1)?.change;
    files.push({
      path,
      ...(shell && { shell: shell.tool ?? "a command" }),
      parts,
      version: last.change.afterHash,
      around,
    });
  }
  return files;
}

/** write 的正文就是调用参数。 */
function writtenText(
  events: readonly AgentEvent[],
  index: number,
  from: number,
  callId: string | undefined,
): string | undefined {
  for (let i = index - 1; i >= from; i--) {
    const e = events[i];
    const calls =
      e?.type === "assistant/message" ? e.toolCalls : e?.type === "tool/call" ? [e.call] : [];
    const args = calls.find((call) => call.id === callId)?.args as
      | { content?: unknown }
      | undefined;
    if (args) return typeof args.content === "string" ? args.content : undefined;
  }
  return undefined;
}

/** edit 在执行记录里留了实际改动;贴回改前的内容。 */
function editedText(
  before: string,
  events: readonly AgentEvent[],
  index: number,
  callId: string | undefined,
): string | undefined {
  for (let i = index + 1; i < events.length; i++) {
    const e = events[i];
    if (e?.type !== "tool/executed" || e.callId !== callId) continue;
    const diff = (e.details as { diff?: unknown } | undefined)?.diff;
    return typeof diff === "string" ? applyDiff(before, diff) : undefined;
  }
  return undefined;
}

function applyDiff(before: string, diff: string): string {
  // 执行记录里的行以 LF 结尾;原文是 CRLF 时,新增的行也写成 CRLF。
  const ending = before.includes("\r\n") ? "\r" : "";
  const old = before.split("\n");
  const out: string[] = [];
  let at = 0;
  for (const row of diff.split("\n")) {
    const head = /^@@ -(\d+),/.exec(row);
    if (head) while (at < Number(head[1]) - 1) out.push(old[at++] as string);
    else if (row[0] === "+") out.push(row.slice(1) + ending);
    else if (row[0] === "-") at++;
    else if (row[0] === " ") out.push(old[at++] as string);
  }
  return [...out, ...old.slice(at)].join("\n");
}

/** 一组文件的增删行数。二进制、过大或没存下的文件数不出行:只说有几个,不当成 0 行。 */
export function tally(files: readonly { parts: readonly (DiffLine[] | string)[] }[]): {
  added: number;
  removed: number;
  uncounted: number;
} {
  let added = 0;
  let removed = 0;
  let uncounted = 0;
  for (const { parts } of files) {
    if (parts.every((part) => typeof part === "string")) uncounted++;
    for (const part of parts)
      if (typeof part !== "string")
        for (const { kind } of part) {
          if (kind === "+") added++;
          else if (kind === "-") removed++;
        }
  }
  return { added, removed, uncounted };
}

/** 界面里叫命令的那两个工具。用户自己的 ! 命令记成 user/shell,不在内。 */
const SHELL_TOOLS = new Set(["bash", "powershell"]);
/** 结果里说明“还有后台进程占着输出”的那一行,两个工具开头相同(cli/tools/bash.ts)。 */
const STILL_RUNNING = BACKGROUND_NOTE.slice(0, BACKGROUND_NOTE.indexOf("."));
/** 放到后台的那个 &;2>&1、&> 与 && 不是。 */
const BACKGROUND = /(?<![&>\\])&(?![&>\d])/g;
/**
 * 命令最后一件事是把进程放到后台,之后至多 disown 或打印进程号。输出重定向了的,结果里没有说明,
 * shell 的成功只说明它启动过。
 */
function startsOnly(command: string): boolean {
  // 括号与花括号收在最后,不是另一件事。
  const body = command.replace(/[\s)}]+$/, "");
  const last = [...body.matchAll(BACKGROUND)].at(-1);
  return (
    last !== undefined &&
    body
      .slice(last.index + 1)
      .split(/[;\n|]|&&/)
      .every((part) => /^\s*(?:$|(?:disown|echo)\b)/.test(part))
  );
}

/** 最后一条命令怎样:unknown 是被打断、超时或没有结果;running 是它启动的进程留在后台。 */
export type CommandEnd = "ok" | "failed" | "unknown" | "running";

/**
 * 这一段里最后一次改动文件之后,模型跑了几条命令、最后一条怎样。代码模式脚本里调用的也算。
 * 没有改动时是 undefined;最后一次改动就是命令做出、之后没有别的命令时也是:那条命令可能正是测试,不能说没有跑。
 * 命令从开始执行算起:改动之前开始的不算。没有执行的调用(被拒、参数不对、没轮到就被打断)不算跑过。
 */
export function ranAfterChange(
  log: EventLog,
  span: Span,
): { commands: number; last?: CommandEnd } | undefined {
  const { events } = log;
  const { changes, overflows } = own(events, span);
  const change = changes.at(-1);
  const at = Math.max(change?.index ?? -1, overflows.at(-1)?.index ?? -1);
  if (at < 0) return undefined;
  const route = history(events);
  const index = eventIndex(events);
  const key = (e: { callEvent?: number; callId: string }) => `${e.callEvent}:${e.callId}`;
  const results = new Map<string, Extract<AgentEvent, { type: "tool/result" }>>();
  for (const i of index.between(at, span.to, "tool/result")) {
    const e = events[i];
    if (e?.type === "tool/result") results.set(key(e), e);
  }
  const executed = (result: Extract<AgentEvent, { type: "tool/result" }>) =>
    result.durationMs !== undefined || result.executionEvent !== undefined;
  let commands = 0;
  let last: CommandEnd | undefined;
  for (const i of index.between(at, span.to, "tool/arguments")) {
    const e = events[i];
    if (e?.type !== "tool/arguments" || !SHELL_TOOLS.has(e.name) || !route.has(i)) continue;
    const result = results.get(key(e));
    if (result && !executed(result)) continue;
    commands++;
    const done = result?.executionEvent === undefined ? undefined : events[result.executionEvent];
    last = commandEnd(
      result,
      // 原结果的末行才是说明:给模型的那份后面可能接着附注,或被扩展改写。
      done?.type === "tool/executed" ? done.content : result?.content,
      (e.args as { command?: unknown } | null)?.command,
    );
  }
  if (last) return { commands, last };
  // 脚本里与改动并行的命令可能排在改动之前、之后才跑完:说不准,就不说没有跑。
  for (const result of results.values())
    if (SHELL_TOOLS.has(result.name) && executed(result)) return undefined;
  return change?.index === at && change.change.by !== "shell" ? { commands } : undefined;
}

function commandEnd(
  result: Extract<AgentEvent, { type: "tool/result" }> | undefined,
  content: Extract<AgentEvent, { type: "tool/result" }>["content"] = [],
  command?: unknown,
): CommandEnd {
  if (!result || result.outcome === "unknown") return "unknown";
  if (result.isError) return "failed";
  const note = contentText(content, { images: true }).trimEnd().split("\n").at(-1);
  return note?.startsWith(STILL_RUNNING) || (typeof command === "string" && startsOnly(command))
    ? "running"
    : "ok";
}

/** 超过这么多文件只写个数:那一行画的时候才算,不能让一屏卡住。 */
const COUNTED_FILES = 40;

/** 回合结束行里的一项:`2 files +3 −1`。没有改动时是空串。 */
export function turnTotals(log: EventLog, span: Span): string {
  const { changes, overflows } = own(log.events, span);
  if (!changes.length && !overflows.length) return "";
  const paths = new Set(changes.map(({ change }) => change.path)).size;
  const many = overflows.reduce((sum, { overflow }) => sum + overflow.files, 0);
  if (many || paths > COUNTED_FILES) return plural(many + paths, "file");
  const files = turnFiles(log, span);
  if (!files.length) return "";
  const { added, removed, uncounted } = tally(files);
  const lines =
    uncounted === files.length
      ? ""
      : ` +${added} −${removed}${uncounted ? ` (${uncounted} not counted)` : ""}`;
  return `${plural(files.length, "file")}${lines}`;
}
