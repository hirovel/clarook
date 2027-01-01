// 文件历史:write 与 edit 改动文件之前,把原字节压缩存进本会话的 Recording,再记一条 files/change。
// 主会话的 shell 命令运行期间变了的文件也记在这里(by: "shell"),由 shell-changes.ts 对照 git 状态得出。
// 只给人用:事件是 ext/event,不投影给模型;系统提示词、工具描述与工具结果都不变。
// 恢复把所选位置之后每个文件最早一份改前内容写回;当前内容与 Clarook 最后写下的不同就默认跳过。
// 恢复本身也按同样方式先存被覆盖的内容,所以可以撤销。用户、子代理和其他工具的改动不在范围内。
// 路径按真实路径记:经符号链接、".." 或大小写不同的写法改同一个文件,落在同一条历史上。
import { createHash, randomUUID } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, normalize, relative, resolve } from "node:path";
import { type AgentEvent, now } from "../src/events.js";
import { history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import type { ContentRef, Recording } from "../src/recording.js";
import { pathKey } from "./resource-paths.js";
import { commonEnds, type DiffLine, diffLines } from "./tools/diff.js";
import {
  type BeforeWrite,
  inside,
  isBinary,
  MAX_READ_BYTES,
  overwrite,
  readCurrent,
  realPath,
} from "./tools/fs.js";
import { DEFAULT_BYTES } from "./tools/truncate.js";

export const FILES_SOURCE = "files";

/** 一次写入的事实。before 缺省表示改前内容没有保存(skipped 说明原因);null 表示文件原本不存在。 */
export type FileChange = {
  by: "write" | "edit" | "restore" | "shell";
  /** by 是 shell 时的工具名(bash、powershell):文件在它运行期间变了,不断言是它改的。 */
  tool?: string;
  callId?: string;
  /** 恢复或撤销写入时,所属 files/restore 的 id。 */
  restore?: string;
  /** 真实绝对路径;cwd 是写入时的会话目录,恢复只处理在当前目录里做的改动。 */
  path: string;
  cwd: string;
  before?: ContentRef | null;
  beforeHash?: string | null;
  /** shell 改动之前的权限位;恢复一个已经不在的文件时按它新建。 */
  mode?: number;
  /** shell 改动之前就在、而 git 没有跟踪:可能是密钥一类,内容不主动发给审查者。 */
  untracked?: true;
  /** 写入后的内容;null 表示这次写入删除了文件。shell 改动没能读到之后的内容时是一句不等于任何摘要的文字。 */
  afterHash: string | null;
  skipped?:
    | "too large"
    | "read failed"
    | "save failed"
    | "over the limit for one command"
    | "the exact bytes are not in git"
    | "a symbolic link"
    | "it was there before the command";
};

/** 一次 shell 调用改动的文件太多,没有逐个记(kind: overflow)。 */
export type ShellOverflow = Pick<FileChange, "tool" | "callId" | "cwd"> & {
  by: "shell";
  files: number;
};

export type RestoreRecord = {
  id: string;
  point: string;
  undoes?: string;
  files: { path: string; action: "wrote" | "deleted" | "skipped"; reason?: string }[];
};

const enabled = new WeakMap<EventLog, { on: boolean; chosen: boolean }>();

/**
 * 准备会话资源时按启动参数给 fileHistory 赋初值。换目录与重载复用同一份日志并重新准备资源,
 * 这时保留 /settings 里为本会话选过的值。
 */
export function configureFileHistory(log: EventLog, on: boolean): void {
  if (!enabled.get(log)?.chosen) enabled.set(log, { on, chosen: false });
}

/** /settings 为本会话改的值;下一次 write 或 edit 就生效。 */
export function chooseFileHistory(log: EventLog, on: boolean): void {
  enabled.set(log, { on, chosen: true });
}

export function fileHistoryEnabled(log: EventLog): boolean {
  return enabled.get(log)?.on ?? true;
}

export const hash = (bytes: Buffer | null): string | null =>
  bytes ? createHash("sha256").update(bytes).digest("hex") : null;
export const label = (path: string) => `file before ${path}`;

/** 文件历史的事件都从这里进日志。 */
export const appendFiles = (
  log: EventLog,
  kind: "change" | "restore" | "overflow",
  payload: FileChange | RestoreRecord | ShellOverflow,
): number => log.append({ type: "ext/event", at: now(), source: FILES_SOURCE, kind, payload });

/** 目录比较用的键:真实路径;Windows 路径不分大小写,统一小写(与 projectTrustKey 一致,但目录不存在时不报错)。 */
const directoryKey = (path: string): string => pathKey(realPath(path));

/**
 * 会话目录能不能当作用户自己的项目。它来自会话文件,别人可以把它写成 / 或用户目录,让哪里都算“项目内”;
 * 启动目录才是用户自己选的。包着用户目录的目录不是项目。
 */
function isOwnProject(cwd: string, startedIn: string): boolean {
  const root = realPath(cwd);
  return inside(realPath(startedIn), root) && !inside(root, realPath(homedir()));
}

/**
 * 只差大小写的两个路径在不分大小写的卷上是同一个文件:再按设备与 inode 认。名字不同的从不合并:
 * 记下的是写入时的真实路径,现在指到一处的是后来换上的符号链接或硬链接,原来是两个文件。文件不在时按路径。
 */
function fileKey(path: string): string {
  try {
    const st = lstatSync(path, { bigint: true });
    return `${path.toLowerCase()} ${st.dev}:${st.ino}`;
  } catch {
    return path;
  }
}

/**
 * 交给 write 与 edit 的回调。改前正文先存并落盘;返回的 commit 由工具在写盘成功后调用,才追加引用它的事件。
 * 写盘失败就没有事件,/files 里不会出现没发生的改动。正文总在事件之前落盘,事件不会指向未落盘的正文。
 * 断电窗口:文件已写、事件还没追加时,这次改动不可恢复,但记录与文件都不会错。
 * 没有 Recording(内存会话)时什么都不记。
 */
export function fileHistoryHook(log: EventLog): BeforeWrite {
  return async ({ tool, path, cwd, after, before, callId }) => {
    const store = log.recording;
    if (!store || !fileHistoryEnabled(log)) return;
    try {
      const key = realPath(path);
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
        path: key,
        cwd: realPath(cwd),
        afterHash: hash(after),
      };
      if (skipped) change.skipped = skipped;
      else {
        const bytes = prior as Buffer | null;
        try {
          change.before = bytes ? store.put(label(key), bytes, { bounded: true }) : null;
          change.beforeHash = hash(bytes);
          if (bytes) await store.checkpointBodies();
        } catch {
          // 存不进去也要留下记录,恢复时据此说明这个文件没有保存。
          delete change.before;
          delete change.beforeHash;
          change.skipped = "save failed";
        }
      }
      return () => {
        try {
          appendFiles(log, "change", change);
        } catch {
          // 文件已经写好;记录失败只让这次改动不可恢复。
        }
      };
    } catch {
      // 文件历史是附加记录,失败不能阻止工具写入。
      return undefined;
    }
  };
}

const fileEvent = (event: AgentEvent | undefined, kind: string) =>
  event?.type === "ext/event" && event.source === FILES_SOURCE && event.kind === kind
    ? event.payload
    : undefined;

export const changeAt = (events: readonly AgentEvent[], index: number) =>
  fileEvent(events[index], "change") as FileChange | undefined;

export const overflowAt = (events: readonly AgentEvent[], index: number) =>
  fileEvent(events[index], "overflow") as ShellOverflow | undefined;

/** 当前路线上改动太多而没有逐个记的 shell 调用。 */
export function shellOverflows(events: readonly AgentEvent[]): ShellOverflow[] {
  return [...history(events).entries()].flatMap(([index]) => overflowAt(events, index) ?? []);
}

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
  mode?: number;
  /** 改动时的会话目录。 */
  cwd: string;
  /** 所选改动里有 shell 命令运行期间的:工具名。恢复会连同那时用户自己存的一起放回。 */
  shell?: string;
  /** 显示用:恢复前这个文件相对改前状态的变化。 */
  change: "modified" | "created" | "deleted";
  /** 在会话目录之外:确认时排在最前,光标停在 Cancel。 */
  outside?: true;
  /**
   * ready 可直接恢复;changed 需用户明确包含;unsaved、incomplete、elsewhere(在别的会话目录里改的)
   * 与 unfixed(记录的路径不固定)无法恢复。
   */
  state: "ready" | "changed" | "unsaved" | "incomplete" | "elsewhere" | "unfixed";
  reason?: string;
};
export type RestorePlan = { files: RestoreFile[]; directory?: string };

/**
 * 记录的路径在哪个进程里读都指同一处。文件历史记的是真实路径,总是这样;别人给的会话文件可以写相对路径、
 * 带 ".." 的路径或 /proc/self/cwd,它们按打开会话的进程解析,不必知道用户的目录就能对上。
 * 不要求与现在的真实路径相同:项目搬走后留下链接的、早先按链接路径记的,仍然指同一批文件。
 */
const fixedPath = (path: string): boolean =>
  isAbsolute(path) && !path.split(/[\\/]/).includes("..") && !normalize(path).startsWith("/proc/");

/**
 * 记录里的真实路径现在是不是链接,或经过后来换成链接的目录。只看会话目录与它的共同上级之下的几层:
 * 再往上是项目整个搬了家,记录仍然指向同一批文件。
 */
export function relinked(path: string, cwd: string): "file" | "folder" | undefined {
  // 与会话目录不在同一个盘时没有共同上级,到盘根为止。
  for (let at = path; !inside(at, cwd) && dirname(at) !== at; at = dirname(at))
    try {
      if (lstatSync(at).isSymbolicLink()) return at === path ? "file" : "folder";
    } catch {
      // 不存在、上级成了普通文件或读不到:往上一层看。
    }
  return undefined;
}

/**
 * 写下去会落到别的文件上的项及原因;做计划与写入前用同一个判断。
 * 记录的是真实路径,用户本来就经链接编辑时记的是链接指到的文件;所以现在是符号链接的路径是后来换上的。
 * 几项指到同一个文件(后来连成的硬链接)而要写的内容不同时,后写的会盖掉先写的,一项都不写;内容相同就没有冲突。
 */
function misdirected(files: readonly RestoreFile[]): Map<string, string> {
  const reasons = new Map<string, string>();
  const shared = new Map<string, RestoreFile[]>();
  for (const file of files) {
    if (relinked(file.path, file.cwd) === "folder") {
      reasons.set(file.path, "changed since Clarook wrote it: its folder is now a symbolic link");
      continue;
    }
    let st: BigIntStats;
    try {
      st = lstatSync(file.path, { bigint: true });
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      reasons.set(file.path, "changed since Clarook wrote it: now a symbolic link");
      continue;
    }
    // 恢复成“不存在”只去掉这个名字,不碰内容。有的文件系统不给 inode。
    if (!file.before || !st.ino) continue;
    // 命令可以把它换成仓库外文件的硬链接:写进去改的是那个文件。
    if (file.shell && st.isFile() && st.nlink > 1n) {
      reasons.set(
        file.path,
        "changed since Clarook wrote it: now has more than one name (hard link)",
      );
      continue;
    }
    const key = `${st.dev}:${st.ino}`;
    shared.set(key, [...(shared.get(key) ?? []), file]);
  }
  for (const group of shared.values())
    if (group.some((file) => file.beforeHash !== group[0]?.beforeHash))
      for (const file of group)
        reasons.set(
          file.path,
          `changed since Clarook wrote it: now the same file as ${group
            .filter((other) => other !== file)
            .map((other) => other.path)
            .join(", ")}`,
        );
  return reasons;
}

/**
 * 每个文件(同一文件的不同写法算一个)取所给写入里最早一条的改前内容作为恢复目标;期望的当前内容是整份日志里
 * Clarook 最后一次写下的内容(日志顺序就是时间顺序,跨路线也成立)。磁盘已等于目标的不列出。
 * 撤销(undo)时期望的是那次恢复自己写下的内容:恢复之后 Clarook 又改过的文件算作 changed。
 * 在别的会话目录里做的改动列为 elsewhere;全部在别处时整体拒绝,directory 说明在哪里。
 * startedIn 是用户启动 Clarook 的目录:会话目录不在它里面时,全部文件算作 outside。
 */
export function planRestore(
  events: readonly AgentEvent[],
  indices: readonly number[],
  cwd: string,
  opts: { undo?: boolean; startedIn?: string } = {},
): RestorePlan {
  const same = new Map<string, string>();
  const fileOf = (path: string) => {
    const key = same.get(path) ?? fileKey(path);
    same.set(path, key);
    return key;
  };
  const earliest = new Map<string, FileChange>();
  const shells = new Map<string, string>();
  for (const index of [...indices].sort((a, b) => a - b)) {
    const change = changeAt(events, index);
    if (change?.by === "shell") shells.set(fileOf(change.path), change.tool ?? "a command");
    if (change && !earliest.has(fileOf(change.path))) earliest.set(fileOf(change.path), change);
  }
  const root = directoryKey(cwd);
  const own = isOwnProject(cwd, opts.startedIn ?? cwd);
  const keys = new Map<string, string>();
  const fixed = (change: FileChange) => fixedPath(change.cwd) && fixedPath(change.path);
  const here = (change: FileChange) => {
    const key = keys.get(change.cwd) ?? directoryKey(change.cwd);
    keys.set(change.cwd, key);
    return key === root;
  };
  const elsewhere = [...earliest.values()].filter((change) => fixed(change) && !here(change));
  if (elsewhere.length && elsewhere.length === earliest.size)
    return { files: [], directory: (elsewhere[0] as FileChange).cwd };
  const expected = new Map<string, string | null>();
  if (opts.undo) for (const [file, change] of earliest) expected.set(file, change.afterHash);
  else
    events.forEach((_, index) => {
      const change = changeAt(events, index);
      if (change) expected.set(fileOf(change.path), change.afterHash);
    });
  const files: RestoreFile[] = [];
  for (const change of earliest.values()) {
    const known = fixed(change);
    if (!known || !here(change)) {
      files.push({
        path: change.path,
        cwd: change.cwd,
        before: change.before ?? null,
        beforeHash: change.beforeHash ?? null,
        change: known && change.before === null ? "created" : "modified",
        ...(known
          ? { state: "elsewhere", reason: `made in ${change.cwd}` }
          : { state: "unfixed", reason: "recorded without a fixed full path" }),
      });
      continue;
    }
    let current: string | null | undefined;
    try {
      const bytes = readCurrent(change.path);
      current = bytes === "too large" ? undefined : hash(bytes);
    } catch {
      current = undefined;
    }
    const before = change.before ?? null;
    const beforeHash = change.beforeHash ?? null;
    const shell = shells.get(fileOf(change.path));
    const shape = {
      path: change.path,
      cwd: change.cwd,
      ...(shell && { shell }),
      ...((!own || !inside(change.cwd, change.path)) && { outside: true as const }),
      ...(change.mode !== undefined && { mode: change.mode }),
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
    else if (current !== expected.get(fileOf(change.path)))
      files.push({
        ...shape,
        state: "changed",
        reason: opts.undo ? "changed since the restore" : "changed since Clarook wrote it",
      });
    else files.push({ ...shape, state: "ready" });
  }
  const redirected = misdirected(files.filter((file) => file.state === "ready"));
  return {
    files: files.map((file) => {
      const reason = redirected.get(file.path);
      return reason ? { ...file, state: "changed", reason } : file;
    }),
  };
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
  const blocked = misdirected(plan.filter((file) => include.has(file.path)));
  // 先删后写:文件与同名目录互换过时,要先把后来的那个拿走。
  const order = [...plan].sort((a, b) => Number(Boolean(a.before)) - Number(Boolean(b.before)));
  for (const file of order) {
    // 没有存下改前内容的,before 也是空:照“原来不存在”处理会删掉它。
    if (!include.has(file.path) || (file.state !== "ready" && file.state !== "changed")) {
      record.files.push({
        path: file.path,
        action: "skipped",
        reason: file.reason ?? "not chosen",
      });
      continue;
    }
    const reason = blocked.get(file.path);
    if (reason) {
      record.files.push({ path: file.path, action: "skipped", reason });
      continue;
    }
    try {
      const data = file.before ? Buffer.from(store.readBytes(file.before)) : null;
      if (hash(data) !== file.beforeHash) throw new Error("saved copy does not match its hash");
      // 原来是文件、现在是目录:空的才拿走,里面有东西就停在这一项。
      if (data && lstatSync(file.path, { throwIfNoEntry: false })?.isDirectory())
        rmdirSync(file.path);
      const current = readCurrent(file.path);
      if (current === "too large") throw new Error("current file is too large to keep a copy");
      // 先存被覆盖的内容并让它落盘,改文件成功后再记事件:恢复本身可以撤销,失败的写入不留事件。
      // 断电窗口与 write、edit 相同:文件已改、事件未落盘时,这一处不可撤销。
      const saved = current ? store.put(label(file.path), current, { bounded: true }) : null;
      if (current) await store.checkpointBodies();
      // 删掉的文件撤销时要新建,权限从这里取。
      const mode = current && !data ? lstatSync(file.path).mode & 0o777 : undefined;
      const change: FileChange = {
        by: "restore",
        restore: record.id,
        path: file.path,
        cwd: realPath(opts.cwd),
        before: saved,
        beforeHash: hash(current),
        afterHash: hash(data),
        ...(mode !== undefined && { mode }),
      };
      if (data) {
        mkdirSync(dirname(file.path), { recursive: true });
        if (!current && file.mode !== undefined) closeSync(openSync(file.path, "wx", file.mode));
        overwrite(file.path, data, current);
      } else rmSync(file.path, { force: true });
      appendFiles(log, "change", change);
      record.files.push({ path: file.path, action: data ? "wrote" : "deleted" });
    } catch (error) {
      record.files.push({ path: file.path, action: "skipped", reason: errorMessage(error) });
    }
  }
  const listed = new Map(plan.map((file, index) => [file.path, index]));
  record.files.sort((a, b) => (listed.get(a.path) ?? 0) - (listed.get(b.path) ?? 0));
  appendFiles(log, "restore", record);
  await log.checkpoint();
  return record;
}

/**
 * 当前路线上最近一次没被撤销、确实写过文件的恢复,以及它的写入。撤销按栈逐次往回走;
 * 撤销本身只在它覆盖了那次恢复之后的别的内容时(用户选了覆盖)才能再撤销,被覆盖的内容不会失去入口。
 */
export function lastRestore(
  events: readonly AgentEvent[],
): { record: RestoreRecord; changes: number[] } | undefined {
  const route = [...history(events).entries(true)];
  const changes = new Map<string, number[]>();
  for (const [index] of route) {
    const id = changeAt(events, index)?.restore;
    if (id) changes.set(id, [index, ...(changes.get(id) ?? [])]);
  }
  const undone = new Set<string>();
  // 撤销覆盖了那次恢复没写下的内容:某个文件撤销前的内容不是恢复留下的。
  const overwrote = (record: RestoreRecord) => {
    const left = new Map<string, string | null>();
    for (const index of changes.get(record.undoes as string) ?? []) {
      const change = changeAt(events, index) as FileChange;
      left.set(change.path, change.afterHash);
    }
    return (changes.get(record.id) ?? []).some((index) => {
      const change = changeAt(events, index) as FileChange;
      return left.get(change.path) !== change.beforeHash;
    });
  };
  for (const [, event] of route) {
    const record = fileEvent(event, "restore") as RestoreRecord | undefined;
    if (!record || undone.has(record.id)) continue;
    // 什么都没写也没删的恢复或撤销不算数,不挡住更早那次。
    const own = changes.get(record.id) ?? [];
    if (!own.length) continue;
    if (record.undoes) {
      undone.add(record.undoes);
      if (!overwrote(record)) continue;
    }
    return { record, changes: own };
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

/** 目录内的路径相对显示,目录外的保留绝对路径。记录里是真实路径,会话目录经符号链接时按它的真实路径比较。 */
export function displayPath(path: string, cwd: string): string {
  for (const root of new Set([resolve(cwd), realPath(cwd)])) {
    const rel = relative(root, path);
    if (rel && inside(root, path)) return rel;
  }
  return path;
}

/** 一侧不存在时整段算增或删;末尾换行不另算一行,与两侧都在时 diffLines 的计法一致。 */
const whole = (kind: "+" | "-", text: string): DiffLine[] =>
  text
    ? text
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => ({ kind, text: line }))
    : [];

/**
 * 一个文件会话前(最早一份改前副本)对现在的磁盘内容。内容相同返回 undefined,不列出;
 * 没存、副本不全、读不出、二进制或超过工具输出上限(50 KiB)时只给一句说明。
 */
export function sessionDiff(
  store: Recording,
  change: FileChange,
  limit = DEFAULT_BYTES,
): DiffLine[] | string | undefined {
  if (change.before === undefined)
    return `Earlier contents were not saved (${change.skipped ?? "unknown"}).`;
  if (relinked(change.path, change.cwd)) return "Symbolic link; not followed.";
  if (change.before?.missingFrom !== undefined) return "The saved copy is incomplete.";
  let before: Buffer | null;
  let after: Buffer | null | "too large";
  try {
    before = change.before ? Buffer.from(store.readBytes(change.before)) : null;
    after = readCurrent(change.path);
  } catch (error) {
    return `Cannot read it: ${errorMessage(error)}`;
  }
  return contentDiff(before, after, limit);
}

export const tooLarge = (limit: number) => `Content not shown: over ${limit / 1024} KiB.`;

/** 两段内容的逐行改动;相同返回 undefined,不能逐行比较的给一句说明。null 表示文件不存在。 */
export function contentDiff(
  before: Buffer | null,
  after: Buffer | null | "too large",
  limit = DEFAULT_BYTES,
): DiffLine[] | string | undefined {
  if (after !== "too large" && (after === before || (after && before?.equals(after))))
    return undefined;
  const sides = [before, after].filter((side): side is Buffer => Buffer.isBuffer(side));
  if (after === "too large" || sides.some((side) => side.length > limit)) return tooLarge(limit);
  if (sides.some(isBinary)) return "Content not shown: binary file.";
  // 空文件没有行,和没有文件一样按整份增删。
  if (!before?.length) return whole("+", after?.toString("utf8") ?? "");
  if (!after?.length) return whole("-", before.toString("utf8"));
  // 先去掉两侧相同的开头与结尾行,只比较中间。
  const a = before.toString("utf8").replace(/\n$/, "").split("\n");
  const b = after.toString("utf8").replace(/\n$/, "").split("\n");
  const [head, tail] = commonEnds(a, b);
  const same = (lines: string[]): DiffLine[] => lines.map((text) => ({ kind: " ", text }));
  const [was, now] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  if (!was.length && !now.length)
    return before.toString("utf8") === after.toString("utf8")
      ? "Content not shown: the bytes that changed are not UTF-8 text."
      : "Only the line ending at the end of the file differs.";
  return [
    ...same(a.slice(0, head)),
    // 中间这段已经是行数组:一侧为空时逐行标增删。空行也是一行,不走 whole 的整段文本规则。
    ...(!was.length
      ? now.map((text): DiffLine => ({ kind: "+", text }))
      : !now.length
        ? was.map((text): DiffLine => ({ kind: "-", text }))
        : diffLines(was.join("\n"), now.join("\n"))),
    ...same(a.slice(a.length - tail)),
  ];
}
