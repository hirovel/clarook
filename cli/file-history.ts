// 文件历史:write 与 edit 改动文件之前,把原字节压缩存进本会话的 Recording,再记一条 files/change。
// 只给人用:事件是 ext/event,不投影给模型;系统提示词、工具描述与工具结果都不变。
// 恢复把所选位置之后每个文件最早一份改前内容写回;当前内容与 Clarook 最后写下的不同就默认跳过。
// 恢复本身也按同样方式先存被覆盖的内容,所以可以撤销。bash、用户、子代理和其他工具的改动不在范围内。
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { type AgentEvent, now } from "../src/events.js";
import { history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import type { ContentRef } from "../src/recording.js";
import { type BeforeWrite, MAX_READ_BYTES } from "./tools/fs.js";

export const FILES_SOURCE = "files";

/** 一次写入的事实。before 缺省表示改前内容没有保存(skipped 说明原因);null 表示文件原本不存在。 */
export type FileChange = {
  by: "write" | "edit" | "restore";
  callId?: string;
  /** 恢复或撤销写入时,所属 files/restore 的 id。 */
  restore?: string;
  /** 绝对路径;cwd 是写入时的会话目录,换目录后据此拒绝恢复。 */
  path: string;
  cwd: string;
  before?: ContentRef | null;
  beforeHash?: string | null;
  /** 写入后的内容;null 表示这次写入删除了文件。 */
  afterHash: string | null;
  skipped?: "too large" | "read failed";
};

export type RestoreRecord = {
  id: string;
  point: string;
  undoes?: string;
  files: { path: string; action: "wrote" | "deleted" | "skipped"; reason?: string }[];
};

const enabled = new WeakMap<EventLog, boolean>();

/** fileHistory 设置的运行值;按会话日志记,/settings 改了下一次 write 或 edit 就生效。 */
export function configureFileHistory(log: EventLog, on: boolean): void {
  enabled.set(log, on);
}

export function fileHistoryEnabled(log: EventLog): boolean {
  return enabled.get(log) ?? true;
}

const hash = (bytes: Buffer | null): string | null =>
  bytes ? createHash("sha256").update(bytes).digest("hex") : null;
const label = (path: string) => `file before ${path}`;

/** 不存在返回 null;超过读取上限返回 "too large",不把大文件整份读进内存。 */
function readCurrent(path: string): Buffer | null | "too large" {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Error(`${path} is not a regular file`);
  if (st.size > MAX_READ_BYTES) return "too large";
  return readFileSync(path);
}

/**
 * 交给 write 与 edit 的回调。改前正文先落盘,再追加引用它的事件,然后工具才写文件;
 * 断电时不会留下指向未落盘正文的事件。没有 Recording(内存会话)时什么都不记。
 */
export function fileHistoryHook(log: EventLog): BeforeWrite {
  return async ({ tool, path, cwd, after, before, callId }) => {
    const store = log.recording;
    if (!store || !fileHistoryEnabled(log)) return;
    try {
      let prior: Buffer | null | "too large" | undefined;
      let skipped: FileChange["skipped"];
      try {
        prior = before
          ? before.length > MAX_READ_BYTES
            ? "too large"
            : before
          : readCurrent(path);
      } catch {
        skipped = "read failed";
      }
      if (prior === "too large") skipped = "too large";
      const change: FileChange = {
        by: tool,
        ...(callId && { callId }),
        path,
        cwd,
        afterHash: hash(after),
      };
      if (skipped) change.skipped = skipped;
      else {
        const bytes = prior as Buffer | null;
        change.before = bytes ? store.put(label(path), bytes) : null;
        change.beforeHash = hash(bytes);
        if (bytes) await store.checkpointBodies();
      }
      log.append({
        type: "ext/event",
        at: now(),
        source: FILES_SOURCE,
        kind: "change",
        payload: change,
      });
    } catch {
      // 文件历史是附加记录,失败不能阻止工具写入。
    }
  };
}

const fileEvent = (event: AgentEvent | undefined, kind: string) =>
  event?.type === "ext/event" && event.source === FILES_SOURCE && event.kind === kind
    ? event.payload
    : undefined;

export const changeAt = (events: readonly AgentEvent[], index: number) =>
  fileEvent(events[index], "change") as FileChange | undefined;

/** 当前路线上位置之后的文件写入;position 为 -1 表示整条路线。 */
export function changesAfter(events: readonly AgentEvent[], position: number): number[] {
  const out: number[] = [];
  for (const [index] of history(events).entries())
    if (index > position && changeAt(events, index)) out.push(index);
  return out;
}

export type RestoreFile = {
  path: string;
  before: ContentRef | null;
  beforeHash: string | null;
  /** 显示用:恢复前这个文件相对改前状态的变化。 */
  change: "modified" | "created" | "deleted";
  /** ready 可直接恢复;changed 需用户明确包含;unsaved 与 incomplete 无法恢复。 */
  state: "ready" | "changed" | "unsaved" | "incomplete";
  reason?: string;
};
export type RestorePlan = { files: RestoreFile[]; directory?: string };

/**
 * 每个路径取所给写入里最早一条的改前内容作为恢复目标;期望的当前内容是整份日志里
 * Clarook 最后一次写下的内容(日志顺序就是时间顺序,跨路线也成立)。磁盘已等于目标的不列出。
 */
export function planRestore(
  events: readonly AgentEvent[],
  indices: readonly number[],
  cwd: string,
): RestorePlan {
  const earliest = new Map<string, FileChange>();
  for (const index of [...indices].sort((a, b) => a - b)) {
    const change = changeAt(events, index);
    if (change && !earliest.has(change.path)) earliest.set(change.path, change);
  }
  const root = resolve(cwd);
  const elsewhere = [...earliest.values()].find((change) => change.cwd !== root);
  if (elsewhere) return { files: [], directory: elsewhere.cwd };
  const latest = new Map<string, string | null>();
  events.forEach((_, index) => {
    const change = changeAt(events, index);
    if (change) latest.set(change.path, change.afterHash);
  });
  const files: RestoreFile[] = [];
  for (const change of earliest.values()) {
    let current: string | null | undefined;
    try {
      const bytes = readCurrent(change.path);
      current = bytes === "too large" ? undefined : hash(bytes);
    } catch {
      current = undefined;
    }
    const before = change.before ?? null;
    const beforeHash = change.beforeHash ?? null;
    const shape = {
      path: change.path,
      before,
      beforeHash,
      change:
        change.before === null
          ? ("created" as const)
          : current === null
            ? ("deleted" as const)
            : ("modified" as const),
    };
    if (change.before === undefined)
      files.push({
        ...shape,
        state: "unsaved",
        reason: `not saved: ${change.skipped ?? "unknown"}`,
      });
    else if (current === beforeHash) continue;
    else if (before?.missingFrom !== undefined)
      files.push({ ...shape, state: "incomplete", reason: "saved copy incomplete" });
    else if (current !== latest.get(change.path))
      files.push({ ...shape, state: "changed", reason: "changed since Clarook wrote it" });
    else files.push({ ...shape, state: "ready" });
  }
  return { files };
}

/** 计划里没有选中的文件也写进恢复记录,结果提示据此说明跳过原因。 */
export async function restoreFiles(
  log: EventLog,
  plan: readonly RestoreFile[],
  include: ReadonlySet<string>,
  opts: { cwd: string; point: string; undoes?: string },
): Promise<RestoreRecord> {
  const store = log.recording;
  if (!store) throw new Error("This session is not saved to disk; files cannot be restored.");
  const record: RestoreRecord = {
    id: randomUUID(),
    point: opts.point,
    ...(opts.undoes && { undoes: opts.undoes }),
    files: [],
  };
  for (const file of plan) {
    if (!include.has(file.path)) {
      record.files.push({
        path: file.path,
        action: "skipped",
        reason: file.reason ?? "not chosen",
      });
      continue;
    }
    try {
      const data = file.before ? Buffer.from(store.readBytes(file.before)) : null;
      if (hash(data) !== file.beforeHash) throw new Error("saved copy does not match its hash");
      const current = readCurrent(file.path);
      if (current === "too large") throw new Error("current file is too large to keep a copy");
      // 先存被覆盖的内容并让它落盘,再记事件,最后改文件:恢复本身可以撤销。
      const saved = current ? store.put(label(file.path), current) : null;
      if (current) await store.checkpointBodies();
      const change: FileChange = {
        by: "restore",
        restore: record.id,
        path: file.path,
        cwd: resolve(opts.cwd),
        before: saved,
        beforeHash: hash(current),
        afterHash: hash(data),
      };
      log.append({
        type: "ext/event",
        at: now(),
        source: FILES_SOURCE,
        kind: "change",
        payload: change,
      });
      if (data) {
        mkdirSync(dirname(file.path), { recursive: true });
        writeFileSync(file.path, data);
      } else rmSync(file.path, { force: true });
      record.files.push({ path: file.path, action: data ? "wrote" : "deleted" });
    } catch (error) {
      record.files.push({ path: file.path, action: "skipped", reason: errorMessage(error) });
    }
  }
  log.append({
    type: "ext/event",
    at: now(),
    source: FILES_SOURCE,
    kind: "restore",
    payload: record,
  });
  await log.checkpoint();
  return record;
}

/** 当前路线上最近一次没被撤销的恢复,以及它的写入。撤销本身不再作为撤销对象。 */
export function lastRestore(
  events: readonly AgentEvent[],
): { record: RestoreRecord; changes: number[] } | undefined {
  const undone = new Set<string>();
  const route = [...history(events).entries(true)];
  for (const [, event] of route) {
    const record = fileEvent(event, "restore") as RestoreRecord | undefined;
    if (!record) continue;
    if (record.undoes) undone.add(record.undoes);
    else if (!undone.has(record.id)) {
      const changes = route
        .filter(([index]) => changeAt(events, index)?.restore === record.id)
        .map(([index]) => index);
      return { record, changes };
    }
  }
  return undefined;
}

/** 当前路线上的写入按之前最近的用户消息分组;-1 是第一条消息之前。 */
export function fileGroups(
  events: readonly AgentEvent[],
): { position: number; text: string; paths: string[] }[] {
  const groups: { position: number; text: string; paths: string[] }[] = [];
  let group = { position: -1, text: "Session start", paths: [] as string[] };
  for (const [index, event] of history(events).entries()) {
    if (event.type === "user/message") {
      if (group.paths.length) groups.push(group);
      group = { position: index, text: event.text, paths: [] };
    }
    const change = changeAt(events, index);
    if (change && change.by !== "restore" && !group.paths.includes(change.path))
      group.paths.push(change.path);
  }
  if (group.paths.length) groups.push(group);
  return groups.reverse();
}

/** 目录内的路径相对显示,目录外的保留绝对路径。 */
export function displayPath(path: string, cwd: string): string {
  const rel = relative(resolve(cwd), path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}
