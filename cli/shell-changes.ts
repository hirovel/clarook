// 模型的 shell 命令(bash、powershell)前后各取一次 git status,把这期间内容变了的文件记进文件历史(by: "shell")。
// 只在 /diff 工作树页同样的门槛下运行 git;门槛不过、fileHistory 关着或会话不落盘时一个进程都不启动。
// 归属只到“命令运行期间变了”:用户同时存的文件分不出来。结束后仍在后台写的进程不在范围内。
// 只给人用:工具结果、工具说明与命令本身都不变;这里的任何失败只停掉本会话的跟踪并留下原因。
// 改前内容要与原来逐字节相同:已脏和未跟踪的在命令前读进内存;干净的跟踪文件从 git 取,证明不了就标成没有保存。
import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { now } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import type { Tool } from "../src/tools.js";
import {
  changeAt,
  FILES_SOURCE,
  type FileChange,
  fileHistoryEnabled,
  label,
  type ShellOverflow,
} from "./file-history.js";
import {
  type GitRepo,
  type GitRunOptions,
  gitAccess,
  type IndexEntry,
  parseIndex,
  pinned,
  readBlobs,
  rewrittenPaths,
  treeStatus,
} from "./git-run.js";
import type { ProjectTrustChoice } from "./project-trust.js";
import { MAX_READ_BYTES, realPath } from "./tools/fs.js";

/** 每条 git 命令的时限:超过就停用,不让每次 shell 调用都等它。 */
export const SHELL_GIT_TIMEOUT_MS = 2000;
/** 一次最多留这么多个文件的内容、逐个记这么多处改动。 */
export const SHELL_MAX_FILES = 500;
export const SHELL_MAX_BYTES = 64 * 1024 * 1024;
/** 每次都要逐个看一眼的文件(已脏加未跟踪)的上限:2 万个时每条命令卡住界面约四分之一秒。 */
const MAX_LISTED = 5000;
/** 刚改过的文件可能在同一个时钟刻度里再被改而 stat 不变:这么近的不凭 stat 认作没变。 */
const RACY_MS = 20;
/** 没有读到命令之后的内容;不等于任何摘要,恢复时按“之后被改过”处理。 */
const NOT_READ = "not read";
const LINK = "a symbolic link";
const NOT_IN_GIT = "the exact bytes are not in git";
const OVER_LIMIT = "over the limit for one command";
const BEFORE = "it was there before the command";
/** 文件系统与本机的时钟可能差一点,刻度也可能粗到一两秒。 */
const CLOCK_MS = 2000;

/** 一个文件某一刻的样子。stat 为空串表示不存在;bytes 缺省表示没有留下内容,skipped 说明原因。 */
type Saved = {
  stat: string;
  bytes?: Buffer | null;
  hash?: string | null;
  skipped?: FileChange["skipped"];
  racy?: boolean;
  mode?: number;
};
type IndexFile = { stat: string; mtimeNs: bigint; entries: () => Map<string, IndexEntry> };
type Snapshot = {
  /** 已脏与未跟踪的文件;不在里面的跟踪文件是干净的,内容由索引与对象库决定。 */
  files: Map<string, Saved>;
  hidden: Set<string>;
  index: IndexFile;
  /** 取这份快照之前的事件数:之后的 write 与 edit 可能不在快照里。 */
  since: number;
  at: number;
};
export type ShellCall = { tool: string; callId?: string };
export type ShellTracker = {
  /** 命令执行前调用;返回命令结束后要调用的收尾。跟踪没开时返回 undefined。两者都不抛错。 */
  open(): Promise<((call: ShellCall) => Promise<void>) | undefined>;
};

const stopped = new WeakMap<EventLog, string>();

/** shell 改动为什么没有记;在跟踪时返回 undefined。只看文件系统与设置,不启动 git。 */
export function shellTrackingOff(
  log: EventLog,
  cwd: string,
  choice: ProjectTrustChoice | undefined,
): string | undefined {
  if (!log.recording) return "This session is not saved to disk.";
  if (!fileHistoryEnabled(log)) return "File history is off.";
  const reason = stopped.get(log);
  if (reason) return `Tracking them stopped for this session: ${reason}`;
  const access = gitAccess(cwd, choice);
  return access.ok ? undefined : access.message;
}

const statKey = (st: BigIntStats) => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
/** 上级目录后来成了普通文件时,这个路径同样不存在。 */
const lstat = (path: string): BigIntStats | undefined => {
  try {
    return lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw error;
  }
};
const failed = (result: { message: string }) => new Error(result.message);

function hashOf(saved: Saved): string | null | undefined {
  if (saved.bytes === undefined) return undefined;
  saved.hash ??= saved.bytes && createHash("sha256").update(saved.bytes).digest("hex");
  return saved.hash;
}

/** 每个 LF 前加 CR。 */
function toCrlf(bytes: Buffer): Buffer {
  return Buffer.from(bytes.toString("latin1").replaceAll("\n", "\r\n"), "latin1");
}

/**
 * 干净的跟踪文件原来的字节。对象里是规范化之后的内容,工作树里那份的长度登记在索引中(长度不同 git 就不会报干净)。
 * 换行转换只去掉 LF 前的 CR:长度等于对象的就是对象本身,正好多出 LF 的个数就是每行都带 CR;其余情况(混用换行、
 * 长度没有登记)推不出来。
 */
function original(blob: Buffer, size: number): Buffer | undefined {
  if (blob.length === size) return blob;
  if (size < blob.length || size > blob.length * 2) return undefined;
  const crlf = toCrlf(blob);
  return crlf.length === size ? crlf : undefined;
}

export function createShellTracker(opts: {
  log: EventLog;
  cwd: string;
  trust: ProjectTrustChoice | undefined;
  /** 测试注入启动函数与环境。 */
  git?: GitRunOptions;
}): ShellTracker {
  const { log, cwd } = opts;
  const git: GitRunOptions = { timeoutMs: SHELL_GIT_TIMEOUT_MS, ...opts.git };
  let checked: string | undefined;
  let windows = 0;
  let baseline: Snapshot | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  /** 开与关逐个进行:后开的等前一个的基线,后关的拿前一个关闭时的现状作对照。出错只停用。 */
  const inTurn = <T>(work: () => Promise<T>): Promise<T | undefined> => {
    const result = queue.then(work).catch((error) => {
      if (!stopped.has(log)) stopped.set(log, errorMessage(error));
      baseline = undefined;
      return undefined;
    });
    queue = result;
    return result;
  };

  const access = () =>
    log.recording && fileHistoryEnabled(log) && !stopped.has(log)
      ? gitAccess(cwd, opts.trust)
      : undefined;

  /** 一次读取里的路径判断:经过符号链接目录的路径不是仓库里的文件,git 当它已删除。 */
  const reader = (repo: GitRepo) => {
    const root = realPath(repo.root);
    const links = new Map<string, boolean>();
    const linked = (dir: string): boolean => {
      if (!dir) return false;
      let known = links.get(dir);
      if (known === undefined) {
        known =
          linked(dir.slice(0, Math.max(0, dir.lastIndexOf("/")))) ||
          (lstat(join(root, dir))?.isSymbolicLink() ?? false);
        links.set(dir, known);
      }
      return known;
    };
    const stat = (rel: string): BigIntStats | undefined => {
      if (linked(rel.slice(0, Math.max(0, rel.lastIndexOf("/"))))) return undefined;
      const st = lstat(join(root, rel));
      return st?.isDirectory() ? undefined : st;
    };
    /** 只看 stat:能定下来的(不存在、不是普通文件、过大)直接给,其余由 fill 读内容。 */
    const look = (rel: string): Saved => {
      let st: BigIntStats | undefined;
      try {
        st = stat(rel);
      } catch {
        // 命令收走了所在目录的权限:只有它读不到,别的照记。
        return { stat: "unreadable", skipped: "read failed" };
      }
      if (!st) return { stat: "", bytes: null };
      const saved: Saved = { stat: statKey(st), mode: Number(st.mode & 0o777n) };
      if (st.isSymbolicLink()) saved.skipped = LINK;
      else if (!st.isFile()) saved.skipped = "read failed";
      else if (st.size > BigInt(MAX_READ_BYTES)) saved.skipped = "too large";
      if (Math.abs(Date.now() - Number(st.ctimeMs)) < RACY_MS) saved.racy = true;
      return saved;
    };
    const fill = async (rel: string, saved: Saved): Promise<void> => {
      try {
        saved.bytes = await readFile(join(root, rel));
      } catch {
        saved.skipped = "read failed";
      }
    };
    return { root, stat, look, fill };
  };
  type Reader = ReturnType<typeof reader>;

  /** 分批读,不同时打开几百个文件。 */
  const fillAll = async (files: Reader, wanted: [string, Saved][]) => {
    for (let i = 0; i < wanted.length; i += 16)
      await Promise.all(wanted.slice(i, i + 16).map(([rel, saved]) => files.fill(rel, saved)));
  };

  const sizeOf = (saved: Saved) => Number(saved.stat.split(":")[2] ?? 0);

  /** 总量之内挑出要读的;放不下的标明。 */
  const within = (wanted: [string, Saved][], used = { files: 0, bytes: 0 }) =>
    wanted.filter(([, saved]) => {
      const size = sizeOf(saved);
      if (used.files >= SHELL_MAX_FILES || used.bytes + size > SHELL_MAX_BYTES) {
        saved.skipped = OVER_LIMIT;
        return false;
      }
      used.files++;
      used.bytes += size;
      return true;
    });

  const readIndex = (repo: GitRepo, previous: IndexFile | undefined): IndexFile => {
    const path = join(repo.gitDir, "index");
    const st = lstat(path);
    const stat = st ? statKey(st) : "";
    if (previous?.stat === stat) return previous;
    // 正文现在就读下来:命令会换掉这个文件。解析留到真有改动要对照时。
    const data = st && readFileSync(path);
    let entries: Map<string, IndexEntry> | undefined;
    return {
      stat,
      mtimeNs: st?.mtimeNs ?? 0n,
      entries: () => {
        entries ??= data ? parseIndex(data) : new Map();
        if (!entries) throw new Error("this repository's index is split or in an unknown format.");
        return entries;
      },
    };
  };

  const capture = async (repo: GitRepo, previous: Snapshot | undefined): Promise<Snapshot> => {
    const since = log.events.length;
    const at = Date.now();
    const result = await treeStatus(repo, git);
    if (!result.ok) throw failed(result);
    const { files: listed, hidden } = result.status;
    if (listed.length > MAX_LISTED)
      throw new Error(
        `git lists more than ${MAX_LISTED} changed or untracked files. Add generated files to .gitignore, then restart.`,
      );
    const index = readIndex(repo, previous?.index);
    const files = reader(repo);
    // 会话文件放在仓库里时,每条命令都会改它们。
    const own = realPath((log.path as string).replace(/\.jsonl$/, ""));
    const saved = new Map<string, Saved>();
    const used = { files: 0, bytes: 0 };
    const wanted: [string, Saved][] = [];
    for (const rel of listed) {
      const full = join(files.root, rel);
      if (full.startsWith(`${own}.`) || full.startsWith(`${own}-sub-`)) continue;
      const seen = files.look(rel);
      const old = previous?.files.get(rel);
      if (old?.bytes && old.stat === seen.stat && !old.racy) {
        saved.set(rel, old);
        used.files++;
        used.bytes += old.bytes.length;
        continue;
      }
      saved.set(rel, seen);
      if (seen.bytes === undefined && !seen.skipped) wanted.push([rel, seen]);
    }
    await fillAll(files, within(wanted, used));
    return { files: saved, hidden: new Set(hidden), index, since, at };
  };

  /** 之前就在那里、只是 git 没说内容的路径:被忽略的、嵌套仓库与子模块里的、稀疏检出收起来的。 */
  const concealed = (before: Snapshot, rel: string): boolean => {
    const entries = before.index.entries();
    if (before.hidden.has(rel)) return true;
    for (let at = rel.indexOf("/"); at > 0; at = rel.indexOf("/", at + 1)) {
      const dir = rel.slice(0, at);
      if (before.hidden.has(`${dir}/`) || entries.has(`${dir}/`)) return true;
      if (entries.get(dir)?.mode === 0o160000) return true;
    }
    return false;
  };

  /** 可能变了的路径与它们现在的样子;凭 stat 就能断定没变的已经去掉。 */
  const candidates = (files: Reader, before: Snapshot, after: Snapshot): Map<string, Saved> => {
    const changed = new Map<string, Saved>();
    const unsure = new Map<string, Saved>();
    const consider = (rel: string) => {
      if (changed.has(rel) || unsure.has(rel)) return;
      // 名字不是 UTF-8 的文件:解码后的路径指不到它,会被当成已经删除。
      if (rel.includes("\uFFFD")) return;
      const is = after.files.get(rel) ?? files.look(rel);
      const was = before.files.get(rel);
      if (was) {
        if (was.stat !== is.stat) changed.set(rel, is);
        else if (was.racy) unsure.set(rel, is);
        return;
      }
      const entry = before.index.entries().get(rel);
      if (entry?.mode === 0o160000 || (!entry && concealed(before, rel))) return;
      // 与索引登记的 stat 一致,而且不是刚登记的:之后没有人写过它(git reset --soft、git rm --cached 之类)。
      const st =
        is.stat !== "unreadable" && entry?.size && entry.mtimeNs < before.index.mtimeNs
          ? files.stat(rel)
          : undefined;
      if (
        entry &&
        st &&
        Number(st.size) === entry.size &&
        st.mtimeNs === entry.mtimeNs &&
        Number(st.ino & 0xffffffffn) === entry.ino
      )
        return;
      changed.set(rel, is);
    };
    for (const rel of before.files.keys()) consider(rel);
    for (const rel of after.files.keys()) consider(rel);
    // 命令里提交、切分支或重置过:改过的文件可能又是干净的,状态里没有,从两份索引的差别里找。
    if (before.index.stat !== after.index.stat) {
      const [old, fresh] = [before.index.entries(), after.index.entries()];
      for (const [rel, entry] of old) {
        const next = fresh.get(rel);
        if (
          next?.oid !== entry.oid ||
          next.mode !== entry.mode ||
          (next.size && entry.size && next.size !== entry.size)
        )
          consider(rel);
      }
      for (const rel of fresh.keys()) if (!old.has(rel)) consider(rel);
    }
    if (changed.size + unsure.size <= SHELL_MAX_FILES)
      for (const [rel, is] of unsure) changed.set(rel, is);
    return changed;
  };

  /** 命令前干净或不存在的文件原来的内容。 */
  const originals = async (
    repo: GitRepo,
    before: Snapshot,
    rels: string[],
    attributesChanged: boolean,
  ): Promise<Map<string, Saved>> => {
    const out = new Map<string, Saved>();
    const wanted: [string, IndexEntry][] = [];
    let bytes = 0;
    for (const rel of rels) {
      const entry = before.index.entries().get(rel);
      if (!entry) out.set(rel, { stat: "", bytes: null });
      else {
        // 索引只记可执行与否,其余由 umask 决定,与 git 检出时相同。
        const saved: Saved = { stat: "clean", mode: entry.mode & 0o111 ? 0o777 : 0o666 };
        out.set(rel, saved);
        if (entry.mode === 0o120000) saved.skipped = LINK;
        else if (entry.size > MAX_READ_BYTES) saved.skipped = "too large";
        // 属性文件自己也变了:现在查到的属性不是命令前的。
        else if (entry.unchecked || attributesChanged) saved.skipped = NOT_IN_GIT;
        else if (bytes + entry.size > SHELL_MAX_BYTES) saved.skipped = OVER_LIMIT;
        else {
          bytes += entry.size;
          wanted.push([rel, entry]);
        }
      }
    }
    if (!wanted.length) return out;
    const rewritten = await rewrittenPaths(
      repo,
      wanted.map(([rel]) => rel),
      git,
    );
    if (!rewritten.ok) throw failed(rewritten);
    const plain = wanted.filter(([rel]) => !rewritten.paths.has(rel));
    const read = plain.length
      ? await readBlobs(repo, [...new Set(plain.map(([, entry]) => entry.oid))], {
          ...git,
          maxBytes: SHELL_MAX_BYTES * 2,
        })
      : { ok: true as const, blobs: new Map<string, Buffer>() };
    if (!read.ok) throw failed(read);
    for (const [rel, entry] of wanted) {
      const saved = out.get(rel) as Saved;
      const blob = read.blobs.get(entry.oid);
      const content = blob && original(blob, entry.size);
      if (content) saved.bytes = content;
      else saved.skipped = NOT_IN_GIT;
    }
    return out;
  };

  /**
   * 第一次看到、却比命令早就有的文件:在读不到的目录里、命令挂载上来的、从仓库外移进来的。当成新建的话,恢复会删掉
   * 唯一的一份。原来认识的文件换了名字不算(按 inode 认)。没有创建时间的文件系统上认不出,仍按新建记。
   */
  const older = (before: Snapshot, st: BigIntStats | undefined): boolean => {
    if (!st || Number(st.birthtimeMs) <= 0 || Number(st.birthtimeMs) > before.at - CLOCK_MS)
      return false;
    const ino = `${st.dev}:${st.ino}:`;
    for (const saved of before.files.values()) if (saved.stat.startsWith(ino)) return false;
    const low = Number(st.ino & 0xffffffffn);
    for (const entry of before.index.entries().values()) if (entry.ino === low) return false;
    return true;
  };

  const append = (kind: string, payload: FileChange | ShellOverflow) =>
    log.append({ type: "ext/event", at: now(), source: FILES_SOURCE, kind, payload });

  const record = async (repo: GitRepo, before: Snapshot, after: Snapshot, call: ShellCall) => {
    const store = log.recording;
    if (!store || !fileHistoryEnabled(log)) return;
    const files = reader(repo);
    const changed = candidates(files, before, after);
    if (!changed.size) return;
    const from = {
      by: "shell" as const,
      tool: call.tool,
      ...(call.callId && { callId: call.callId }),
      cwd: realPath(cwd),
    };
    if (changed.size > SHELL_MAX_FILES) {
      append("overflow", { ...from, files: changed.size });
      return;
    }
    // 快照里放不下的在这里另读一遍,只用来算摘要,不留在快照里。
    for (const [rel, is] of changed)
      if (is.skipped === OVER_LIMIT) changed.set(rel, { stat: is.stat });
    await fillAll(
      files,
      within([...changed].filter(([, is]) => is.bytes === undefined && !is.skipped)),
    );
    const clean = [...changed.keys()].filter((rel) => !before.files.has(rel));
    const attributes = [...changed.keys()].some((rel) => /(^|\/)\.gitattributes$/.test(rel));
    const found = await originals(repo, before, clean, attributes);
    // 从这里到追加事件不再等待:write 与 edit 写盘和记事件在同一刻完成,看得到前者就看得到后者。
    const recorded = new Map<string, string | null>();
    for (let i = before.since; i < log.events.length; i++) {
      const change = changeAt(log.events, i);
      if (change && change.by !== "shell") recorded.set(change.path, change.afterHash);
    }
    const changes: FileChange[] = [];
    for (const [rel, is] of changed) {
      const was = before.files.get(rel) ?? (found.get(rel) as Saved);
      const [old, fresh] = [hashOf(was), hashOf(is)];
      const full = join(files.root, rel);
      // 大小写不同的写法落在同一条历史上;链接本身与已经不在的文件按名字记。
      const path = is.stat && is.skipped !== LINK ? realPath(full) : full;
      // 同时跑的 write 写过、命令又改回去的也要记:最后写下的不是 write 那份。
      const written = recorded.get(path);
      if (fresh !== undefined && fresh === (written === undefined ? old : written)) continue;
      const change: FileChange = {
        ...from,
        path,
        afterHash: fresh === undefined ? NOT_READ : fresh,
      };
      // 新出现的链接不当成新建的文件:恢复不删链接。原来是文件的照存,链接还在时恢复会跳过它。
      if (is.skipped === LINK && !was.bytes) change.skipped = is.skipped;
      else if (was.bytes === undefined) change.skipped = was.skipped ?? "read failed";
      else if (was.bytes === null && older(before, files.stat(rel))) change.skipped = BEFORE;
      else
        try {
          change.before = was.bytes && store.put(label(path), was.bytes, { bounded: true });
          change.beforeHash = old ?? null;
          if (was.bytes && was.mode !== undefined) change.mode = was.mode;
          if (was.bytes && !before.index.entries().has(rel)) change.untracked = true;
        } catch {
          change.skipped = "save failed";
        }
      changes.push(change);
    }
    if (!changes.length) return;
    // 顺序不随 git 分组变:/diff 与 /files 按记下的先后列。
    changes.sort((a, b) => (a.path < b.path ? -1 : 1));
    // 正文先落盘再记引用它的事件,与 write、edit 相同。
    await store.checkpointBodies();
    for (const change of changes) append("change", change);
  };

  return {
    open: () =>
      inTurn(async () => {
        const allowed = access();
        if (!allowed?.ok) return undefined;
        const repo: GitRepo = { root: allowed.root, gitDir: allowed.gitDir, main: allowed.main };
        if (checked !== repo.gitDir) {
          const wrong = await pinned(repo, git);
          if (wrong) throw failed(wrong);
          checked = repo.gitDir;
        }
        // 没有别的命令在跑:两次命令之间的改动不是命令做的,重取基线。
        if (windows === 0 || !baseline) baseline = await capture(repo, baseline);
        windows++;
        return async (call: ShellCall) => {
          await inTurn(async () => {
            windows--;
            const before = baseline;
            if (!before || stopped.has(log)) return;
            // 命令可以换掉 .git:指向别处的仓库要重过门槛。
            const still = access();
            if (!still?.ok || still.gitDir !== repo.gitDir) {
              baseline = undefined;
              return;
            }
            const after = await capture(repo, before);
            await record(repo, before, after, call);
            baseline = after;
          });
        };
      }),
  };
}

/** 包过的执行函数 → 原来的;完成时审查的审查者借用主会话的 shell 工具,它的改动不记进主会话。 */
const wrapped = new WeakMap<object, Tool["execute"]>();

export function trackShell(tool: Tool, tracker: ShellTracker): Tool {
  const execute: Tool["execute"] = async (args, ctx) => {
    const close = ctx.signal.aborted ? undefined : await tracker.open();
    try {
      return await tool.execute(args, ctx);
    } finally {
      // 打断、超时与报错也收尾:那之前写下的改动同样要能恢复。
      await close?.({ tool: tool.name, ...(ctx.callId && { callId: ctx.callId }) });
    }
  };
  wrapped.set(execute, tool.execute);
  return { ...tool, execute };
}

export function untracked(tool: Tool): Tool {
  const execute = wrapped.get(tool.execute);
  return execute ? { ...tool, execute } : tool;
}
