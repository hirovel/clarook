// 只读地跟着一份正在写的会话文件:不拿锁、不修复、不写任何文件。
// 每次只读新增的字节;写到一半的末行留到下次,等它的换行到了再解析。

import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fmtCostApprox, type Price, usageTotals } from "../src/cost.js";
import { type AgentEvent, isSideRequest, type ToolCall } from "../src/events.js";
import { isFileLocked } from "../src/file-lock.js";
import { errorMessage } from "../src/providers/errors.js";
import { pendingUserShells } from "../src/recovery.js";
import { childDisplayOrder } from "../src/subagent.js";
import { fmtIdle } from "./cache-cold.js";
import { crashReason } from "./crash-log.js";
import { isSessionFile, isSubagentFile, sessionTitle, userLine } from "./sessions.js";
import { G } from "./theme.js";
import { brief, formatArgs, plainDisplayText } from "./tui-format.js";
import { sliceByColumn, visibleFormatChars, visibleWidth } from "./ui/index.js";

/** 一份会话文件与已经读到的位置。events 每次增加都换新数组,检视器的缓存据此失效。 */
export class FollowedLog {
  events: readonly AgentEvent[] = Object.freeze([]);
  private offset = 0;
  private lines = 0;
  /** 上次看到的文件大小:没有变就不重读写到一半的末行。 */
  private seen = 0;

  constructor(readonly file: string) {}

  /** 读新增的整行;有新事件或从头重读过就返回 true。坏行抛错并写明位置。 */
  refresh(): boolean {
    // 管道与设备打开时会一直等。
    if (!statSync(this.file).isFile()) throw new Error(`${this.file} is not a regular file`);
    const fd = openSync(this.file, "r");
    try {
      const { size } = fstatSync(fd);
      let restarted = false;
      // 变短了:写入者恢复时裁掉了写坏的末行。已读的可能不再成立,从头读。
      if (size < this.offset) {
        this.offset = 0;
        this.lines = 0;
        this.events = Object.freeze([]);
        restarted = true;
      }
      if (size === this.offset || size === this.seen) return restarted;
      const bytes = Buffer.alloc(size - this.offset);
      let read = 0;
      while (read < bytes.length) {
        const n = readSync(fd, bytes, read, bytes.length - read, this.offset + read);
        if (n === 0) break;
        read += n;
      }
      const end = bytes.lastIndexOf(10, read - 1) + 1;
      if (end === 0) {
        this.seen = size;
        return restarted;
      }
      const added: AgentEvent[] = [];
      // 位置与行数一起前进:坏行抛错后下次仍从同一处读,报的行号不变。
      let lines = this.lines;
      for (const line of bytes.subarray(0, end).toString("utf8").split("\n").slice(0, -1)) {
        lines += 1;
        if (!line.trim()) continue;
        try {
          added.push(JSON.parse(line) as AgentEvent);
        } catch (error) {
          throw new Error(
            `Cannot read ${this.file}:${lines}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
      this.offset += end;
      this.lines = lines;
      this.seen = this.offset - end + read;
      this.events = Object.freeze([...this.events, ...added]);
      return restarted || added.length > 0;
    } finally {
      closeSync(fd);
    }
  }
}

/** 一场会话与它在磁盘上的子会话(文件名是 <父文件名>-sub-<id>.jsonl),跑到一半新派出的也跟上。 */
export class FollowedSession {
  readonly main: FollowedLog;
  private readonly found = new Map<string, FollowedLog>();
  /** 读不了的子会话与原因;不挡住主会话。 */
  readonly unreadable = new Map<string, string>();
  private readonly prefix: string;

  constructor(file: string) {
    this.main = new FollowedLog(resolve(file));
    this.prefix = `${basename(this.main.file, ".jsonl")}-sub-`;
  }

  refresh(): boolean {
    let changed = this.main.refresh();
    const directory = dirname(this.main.file);
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(this.prefix) || !name.endsWith(".jsonl")) continue;
      if (name.endsWith(".trace.jsonl") || this.found.has(name)) continue;
      if (this.unreadable.has(name)) continue;
      this.found.set(name, new FollowedLog(join(directory, name)));
    }
    for (const [name, log] of this.found)
      try {
        changed = log.refresh() || changed;
      } catch (error) {
        // 子会话文件可以被单独删掉或写坏;主会话照看。
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          this.unreadable.set(name, errorMessage(error));
        this.found.delete(name);
        changed = true;
      }
    return changed;
  }

  /** 直接的子会话;子会话再派出的文件名里还有一段 -sub-。 */
  get children(): FollowedLog[] {
    return [...this.found.entries()]
      .filter(([name]) => !name.slice(this.prefix.length).includes("-sub-"))
      .map(([, log]) => log);
  }

  /** 全部子会话与显示名;直接的按序号写,更深的写 id 前几位。 */
  get named(): { name: string; log: FollowedLog }[] {
    const children = this.children;
    const order = childDisplayOrder(children.map((child) => child.events));
    const number = new Map(children.map((child, index) => [child, order[index]]));
    return [...this.found.entries()].map(([file, log]) => {
      const n = number.get(log);
      const id = file.slice(file.lastIndexOf("-sub-") + "-sub-".length).slice(0, 5);
      const start = log.events.filter((event) => event.type === "task/start").at(-1);
      return {
        name: `sub ${n === undefined ? id : `#${n}`}${start?.type === "task/start" ? ` ${brief(start.task)}` : ""}`,
        log,
      };
    });
  }
}

/** 一场会话此刻在做什么,从日志推出;at 是进入这个状态的时刻。 */
export type SessionActivity = {
  state: "waiting" | "running" | "compacting" | "idle" | "failed" | "interrupted";
  /** 正在跑的工具;用户自己的命令是 shell。 */
  tool?: string;
  /** 工具的参数摘要,或失败的首行。 */
  detail?: string;
  at: string;
};

/**
 * 请求发出是等模型,回答里没有结果的第一个调用是在跑的工具,回答不再调工具就是空闲。
 * 打断与失败之后迟到的回答和结果不算又开工,下一次请求才算。
 * 工具在等用户填表单时日志里没有事实,照样写成在跑。
 */
export function sessionActivity(events: readonly AgentEvent[]): SessionActivity {
  let now: SessionActivity = { state: "idle", at: events[0]?.at ?? "" };
  let calls: ToolCall[] = [];
  const running = (at: string): SessionActivity => {
    const [call] = calls;
    return call
      ? { state: "running", tool: call.name, detail: formatArgs(call.args), at }
      : { state: "waiting", at };
  };
  for (const e of events) {
    if (e.type === "request") {
      // 旁问与主对话并行,不改它的状态。
      if (isSideRequest(e)) continue;
      calls = [];
      now = { state: e.reason === "compaction" ? "compacting" : "waiting", at: e.at };
    } else if (e.type === "session/interrupt" || e.type === "tool/unresolved")
      now = { state: "interrupted", at: e.at };
    else if (now.state === "interrupted" || now.state === "failed") continue;
    else if (e.type === "request/error") {
      if (e.request === undefined || !isSideRequest(events[e.request]))
        now = { state: "failed", detail: crashReason(e.error), at: e.at };
    } else if (e.type === "assistant/message") {
      calls = [...e.toolCalls];
      if (e.stopReason === "aborted") now = { state: "interrupted", at: e.at };
      else now = calls.length ? running(e.at) : { state: "idle", at: e.at };
    } else if (e.type === "tool/result") {
      const [first] = calls;
      calls = calls.filter((call) => call.id !== e.callId);
      if (first && calls[0] !== first) now = running(e.at);
    } else if (
      e.type === "compaction" ||
      e.type === "context/branch" ||
      (e.type === "decision" && (e.slot === "termination" || e.slot === "compaction"))
    )
      now = { state: "idle", at: e.at };
  }
  const shell = [...pendingUserShells(events).values()].at(-1);
  if (shell && Date.parse(shell.at) >= Date.parse(now.at))
    return {
      state: "running",
      tool: "shell",
      detail: formatArgs({ command: String(shell.payload.command ?? "") }),
      at: shell.at,
    };
  return now;
}

const BUSY: ReadonlySet<string> = new Set(["waiting", "running", "compacting"]);

export type OpenSession = Omit<SessionActivity, "at" | "state"> & {
  file: string;
  name?: string;
  state: SessionActivity["state"] | "unreadable";
  /** 进入这个状态的时刻与到现在的秒数。 */
  since?: string;
  seconds?: number;
  /** 主会话自己的估算花费,不含子会话;价格或用量不全时是已知部分。 */
  cost?: number;
  directory?: string;
};

/**
 * 锁是这次打开时建的:它建好之前的“在跑”属于被杀掉的上一个进程,现在没有人在跑。
 * 文件系统不记建立时间时拿到的是心跳时刻或零,那时不下这个结论。
 */
function lockedSince(file: string): number | undefined {
  try {
    const lock = statSync(`${realpathSync(file)}.lock`);
    // Windows 总记建立时间,锁刚建好时两个时刻相同。
    return process.platform === "win32" || lock.birthtimeMs !== lock.ctimeMs
      ? lock.birthtimeMs
      : undefined;
  } catch {
    return undefined;
  }
}

/** 正被某个进程打开的会话,在忙的在前。只读:先看锁,只读有锁的那几份;子会话跟着父会话,不单列。 */
export function openSessions(
  directories: readonly string[],
  options: { priceFor?: (model: string) => Price | undefined; now?: number } = {},
): OpenSession[] {
  const now = options.now ?? Date.now();
  const text = (value: string) =>
    visibleFormatChars(plainDisplayText(value)).replace(/\s+/g, " ").trim();
  const list: OpenSession[] = [];
  for (const directory of directories) {
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    for (const name of names.sort()) {
      const file = join(directory, name);
      if (!isSessionFile(name) || isSubagentFile(name) || !isFileLocked(file)) continue;
      const log = new FollowedLog(file);
      try {
        log.refresh();
      } catch (error) {
        list.push({ file, state: "unreadable", detail: text(errorMessage(error)) });
        continue;
      }
      const { events } = log;
      const { at, ...found } = sessionActivity(events);
      const time = Date.parse(at);
      const opened = lockedSince(file);
      const stale = BUSY.has(found.state) && opened !== undefined && time < opened;
      const activity = stale ? { state: "interrupted" as const } : found;
      let displayName: string | undefined;
      let firstUser: string | undefined;
      let cwd: string | undefined;
      let started = false;
      for (const e of events) {
        if (e.type === "session/name") displayName = e.name;
        else if (e.type === "session/directory") cwd = e.cwd;
        else if (e.type === "request") started ||= !isSideRequest(e);
        // 第一次请求之前连着几条时取最后一条,与会话列表相同:前面的是指令前言。
        else if ((e.type === "user/message" || e.type === "user/shell") && !started)
          firstUser = userLine(e);
      }
      const title = sessionTitle({
        ...(displayName && { displayName }),
        ...(firstUser && { firstUser }),
      });
      const usage = usageTotals(events, options.priceFor);
      const cost = usage.cost ?? usage.knownCost;
      list.push({
        file,
        ...(title && { name: text(title) }),
        ...activity,
        ...("tool" in activity && activity.tool && { tool: text(activity.tool) }),
        ...("detail" in activity && activity.detail && { detail: text(activity.detail) }),
        ...(Number.isFinite(time) && {
          since: at,
          seconds: Math.max(0, Math.round((now - time) / 1000)),
        }),
        ...(cost !== undefined && { cost }),
        ...(cwd && { directory: text(cwd) }),
      });
    }
  }
  const rank = (session: OpenSession) => (BUSY.has(session.state) ? 0 : 1);
  return list.sort(
    (a, b) =>
      rank(a) - rank(b) || (a.seconds ?? 0) - (b.seconds ?? 0) || (a.file < b.file ? -1 : 1),
  );
}

const STATE_WORDS: Record<OpenSession["state"], string> = {
  waiting: "waiting for the model",
  running: "running",
  compacting: "compacting",
  idle: "idle",
  failed: "failed",
  interrupted: "interrupted",
  unreadable: "unreadable",
};

/** 按列截断并补齐;不带颜色,输出可能进管道。 */
const cell = (text: string, columns: number): string => {
  const over = visibleWidth(text) > columns;
  const shown = over ? `${sliceByColumn(text, 0, columns - 1)}…` : text;
  return shown + " ".repeat(Math.max(0, columns - visibleWidth(shown)));
};

/** 一行一份:名字、在做什么、多久、花费、目录。放不下时先截说明,再省目录与花费;状态与时间总在。 */
export function openSessionRows(
  list: readonly OpenSession[],
  width: number,
  shortPath: (path: string) => string = (path) => path,
): string[] {
  const rows = list.map((session) => ({
    mark: BUSY.has(session.state)
      ? G.running
      : session.state === "failed" || session.state === "unreadable"
        ? G.err
        : G.idle,
    name: session.name ?? basename(session.file, ".jsonl"),
    state: `${STATE_WORDS[session.state]}${session.tool ? ` ${cell(session.tool, Math.min(20, visibleWidth(session.tool)))}` : ""}`,
    detail: session.detail ?? "",
    time: session.seconds === undefined ? "" : fmtIdle(session.seconds * 1000),
    cost: session.cost === undefined ? "" : fmtCostApprox(session.cost),
    directory: session.directory ? shortPath(session.directory) : "",
  }));
  const widest = (value: (row: (typeof rows)[number]) => string) =>
    Math.max(0, ...rows.map((row) => visibleWidth(value(row))));
  const time = widest((row) => row.time);
  const words = widest((row) => row.state);
  // 名字让给状态与时间,至少留 4 列。
  const name = Math.min(
    widest((row) => row.name),
    24,
    Math.max(8, Math.floor(width / 4)),
    Math.max(4, width - (3 + 2 + words + 2 + time)),
  );
  const full = (row: (typeof rows)[number]) =>
    row.detail ? `${row.state} · ${row.detail}` : row.state;
  let room = width - (3 + name + 2 + words + 2 + time);
  const cost = widest((row) => row.cost);
  const priced = cost > 0 && cost + 2 <= room;
  if (priced) room -= cost + 2;
  // 目录要占的列,连同它前面的空格;长目录至少留 10 列,再窄就不写。
  const wanted =
    Math.min(
      30,
      widest((row) => row.directory),
    ) + 2;
  const place = wanted > 2 && room >= Math.min(wanted, 12) ? Math.min(room, wanted) : 0;
  const state = words + Math.max(0, Math.min(room - place, widest(full) - words, 40));
  room = place - 2;
  const right = (text: string, columns: number) =>
    " ".repeat(Math.max(0, columns - visibleWidth(text))) + text;
  return rows.map((row) => {
    // 说明只剩几列时不如不写。
    const doing = state - visibleWidth(row.state) >= 8 ? full(row) : row.state;
    const over = visibleWidth(row.directory) - room;
    return [
      ` ${row.mark} ${cell(row.name, name)}`,
      cell(doing, state),
      right(row.time, time),
      ...(priced ? [right(row.cost, cost)] : []),
      // 目录从左边截,留住最后一级。
      ...(!place
        ? []
        : [over > 0 ? `…${sliceByColumn(row.directory, over + 1, room - 1)}` : row.directory]),
    ]
      .join("  ")
      .trimEnd();
  });
}
