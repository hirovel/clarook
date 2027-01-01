// 会话文件:目录、新建、恢复、分叉,以及列表与清理。
// 会话目录里每个 .jsonl 是一份事件数组,旁边可能有 .records/(请求录制)、.mcp/(MCP 图片结果)、.inputs.json(待发输入),
// 以及 0.2.0 以前留下的 .trace.jsonl。旧 trace 文件也以 .jsonl 结尾:不滤掉就会被当成会话列出、被 --continue 选中,
// 按条数清理时还会占掉一个保留名额,所以列表照旧跳过它,清理时随会话一起删。
// 列表从各会话文件概括;清理按开始时间或保留条数,连同旁车文件一起删,不加 --yes 只打印计划。
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { clarookHome, type KernelConfig } from "../src/config.js";
import type { AgentEvent } from "../src/events.js";
import { isFileLocked, lockFile } from "../src/file-lock.js";
import { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import { Recording } from "../src/recording.js";
import { recordUnresolvedCalls } from "../src/recovery.js";
import { copyHistory, type SessionCopy } from "../src/session-copy.js";
import { identifyNewSession } from "../src/session-identity.js";
import type { CommonArgs } from "./args.js";
import { shellArg } from "./crash-log.js";
import { hasSavedInputs } from "./session-inputs.js";
import { normalizeSessionSearch } from "./session-search.js";
import { plainDisplayText } from "./tui-format.js";

export type SessionSummary = {
  file: string;
  sessionId?: string;
  parentSession?: string;
  /** 不含目录的文件名。 */
  name: string;
  /** 原日志中的全会话显示名;与文件名和路径分开。 */
  displayName?: string;
  bytes: number;
  /** session/start 的时间;文件里没有就用 mtime。 */
  startedAt: string;
  /** 最后有效的用户/助手消息时间;元数据修改不算对话活动。 */
  modifiedAt: string;
  /** 最后一次明确绑定的根目录;旧日志缺失时不猜。 */
  cwd?: string;
  model?: string;
  events: number;
  userMessages: number;
  requests: number;
  /** 第一条用户消息的首行;列表拿它作标题。用户消息形式的指令前言在它前面,不算。 */
  firstUser?: string;
  /** 最后一条用户消息的首行。 */
  lastUser?: string;
  /** 本次恢复列表的规范化原始正文;普通列表不保留这份派生值。 */
  conversationText?: string;
  /** 仅恢复列表的原始用户与助手文字,正则逐条读取以保留消息边界与换行。 */
  messageTexts?: string[];
  /** 存在的旁车:trace / mcp。 */
  sidecars: string[];
  fork: boolean;
};

function sidecarsOf(file: string): string[] {
  const base = file.replace(/\.jsonl$/, "");
  const out: string[] = [];
  if (existsSync(`${base}.trace.jsonl`)) out.push(`${base}.trace.jsonl`);
  if (existsSync(`${base}.mcp`)) out.push(`${base}.mcp`);
  if (existsSync(`${base}.records`)) out.push(`${base}.records`);
  if (existsSync(`${base}.inputs.json`)) out.push(`${base}.inputs.json`);
  if (existsSync(`${base}.inputs.json.tmp`)) out.push(`${base}.inputs.json.tmp`);
  return out;
}

/**
 * 这份会话的子 agent 留下的全部路径:各级子会话文件与它们的旁车,都以 <会话名>-sub- 开头(src/subagent.ts)。
 * 它们属于父会话:列表与清理不把它们当独立会话,删父会话时一起删。
 */
function subSessionPaths(file: string): string[] {
  const prefix = `${basename(file).replace(/\.jsonl$/, "")}-sub-`;
  try {
    return readdirSync(dirname(file))
      .filter((name) => name.startsWith(prefix))
      .map((name) => join(dirname(file), name));
  } catch {
    return [];
  }
}

/** 概括要读字段的事件;其余的只计数。 */
const SUMMARIZED = new Set([
  "session/start",
  "session/identity",
  "session/directory",
  "session/name",
  "session/model",
  "user/message",
  "user/shell",
  "assistant/message",
]);

/** 用户一条输入的第一行有字的文字,用作会话标题;`!` 命令写成用户打的样子。只有图片时没有。 */
export function userLine(event: {
  type?: string;
  text?: string;
  command?: string;
}): string | undefined {
  const text = event.type === "user/shell" ? `!${event.command ?? ""}` : (event.text ?? "");
  return text
    .split("\n")
    .find((part) => part.trim())
    ?.trim();
}

/** 读一份会话并概括;坏行跳过,不抛。 */
export function summarizeSession(
  file: string,
  options: { includeMessages?: boolean } = {},
): SessionSummary {
  const st = statSync(file);
  const text = readFileSync(file, "utf8");
  let events = 0;
  let userMessages = 0;
  let requests = 0;
  /** 主对话已经发过请求;旁问(/btw)也是请求,但第一条消息可能还没来。 */
  let started = false;
  let sessionId: string | undefined;
  let parentSession: string | undefined;
  let startedAt: string | undefined;
  let model: string | undefined;
  let firstUser: string | undefined;
  let lastUser: string | undefined;
  let displayName: string | undefined;
  let modifiedAt: string | undefined;
  let modifiedTime = Number.NEGATIVE_INFINITY;
  let cwd: string | undefined;
  const messages: string[] | undefined = options.includeMessages ? [] : undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    // 概括用不到的事件占了大半字节(工具结果、录制引用),本程序写的行都以 type 开头:只数条数,不解析。
    const type = line.endsWith("}") ? /^\{"type":"([^"\\]+)"/.exec(line)?.[1] : undefined;
    if (type !== undefined && !SUMMARIZED.has(type)) {
      events += 1;
      if (type === "request") {
        requests += 1;
        started ||= !/"reason":"side"/.test(line);
      }
      continue;
    }
    let e: {
      type?: string;
      at?: string;
      model?: string;
      text?: string;
      command?: string;
      reason?: string;
      name?: string;
      sessionId?: string;
      parentSession?: string;
      cwd?: string;
    };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.type !== "string") continue;
    events += 1;
    if (
      messages &&
      (e.type === "user/message" || e.type === "assistant/message") &&
      typeof e.text === "string" &&
      e.text.length > 0
    )
      messages.push(e.text);
    if (e.type === "session/start") {
      startedAt = startedAt ?? e.at;
      model = e.model ?? model;
    } else if (e.type === "session/identity") {
      sessionId = typeof e.sessionId === "string" ? e.sessionId : undefined;
      parentSession = typeof e.parentSession === "string" ? e.parentSession : undefined;
    } else if (e.type === "session/directory") cwd = e.cwd;
    else if (e.type === "session/name") displayName = e.name || undefined;
    else if (e.type === "session/model") model = e.model ?? model;
    else if (e.type === "user/message" || e.type === "user/shell") {
      userMessages += 1;
      const said = userLine(e);
      lastUser = said ?? lastUser;
      // 与回合划分同一规则:请求之前连着几条时取最后一条,前面的是 --instructions-as user 的前言。
      if (!started) firstUser = said ?? "(image)";
    } else if (e.type === "request") {
      requests += 1;
      started ||= e.reason !== "side";
    }
    if (
      (e.type === "user/message" || e.type === "user/shell" || e.type === "assistant/message") &&
      e.at
    ) {
      const time = Date.parse(e.at);
      if (Number.isFinite(time) && time > modifiedTime) {
        modifiedTime = time;
        modifiedAt = e.at;
      }
    }
  }
  const name = file.split(/[\\/]/).at(-1) ?? file;
  return {
    file,
    name,
    ...(sessionId && { sessionId }),
    ...(parentSession && { parentSession }),
    bytes: st.size,
    startedAt: startedAt ?? st.mtime.toISOString(),
    modifiedAt:
      modifiedAt ??
      (startedAt && Number.isFinite(Date.parse(startedAt)) ? startedAt : st.mtime.toISOString()),
    ...(cwd && { cwd }),
    ...(model && { model }),
    events,
    userMessages,
    requests,
    ...(firstUser && { firstUser }),
    ...(lastUser && { lastUser }),
    ...(displayName && { displayName }),
    ...(messages && {
      messageTexts: messages,
      conversationText: messages.map(normalizeSessionSearch).filter(Boolean).join(" "),
    }),
    sidecars: sidecarsOf(file),
    fork: /-(?:fork|route|tree)\b/.test(name),
  };
}

/** 目录里全部会话,新的在前。旧版 trace 文件不是会话。 */
export function listSessions(
  dir: string,
  options: { includeMessages?: boolean } = {},
): SessionSummary[] {
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter(isSessionFile);
  const present = new Set(names);
  // 子会话文件跟着父会话走,不单列;父会话已经不在的孤儿照列,好让清理看得见。
  const parentOf = (name: string) => `${name.slice(0, name.indexOf("-sub-"))}.jsonl`;
  return names
    .filter((name) => !isSubagentFile(name) || !present.has(parentOf(name)))
    .sort()
    .reverse()
    .map((f) => summarizeSession(join(dir, f), options));
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 列表里的标题:显示名,没有就用第一条用户消息;都没有时是 undefined。续接列表与 clarook sessions 共用。 */
export function sessionTitle(
  session: Pick<SessionSummary, "displayName" | "firstUser" | "lastUser">,
): string | undefined {
  return session.displayName?.trim()
    ? session.displayName
    : (session.firstUser ?? session.lastUser);
}

/**
 * 一行一会话:不带 .jsonl 的文件名(可原样作 --resume 的前缀)、开始时间、模型、请求数、大小、旁车、
 * 标题(显示名,没有就用第一条用户消息),最后一条用户消息与标题不同时接在后面。
 * 文件名以建立时间开头;与开始时间同一分钟时不再另列时间,复制件的开始时间不同,照列。
 */
export function sessionRows(list: SessionSummary[], width = 100): string[] {
  const text = (value: string) => plainDisplayText(value).replace(/\s+/g, " ").trim();
  return list.map((s) => {
    // 子会话的文件名是父会话名加完整 id,有 70 多个字符:只写到 id 前八位,仍可作 --resume 的前缀。
    const stem = text(s.name.replace(/\.jsonl$/, "").replace(/(-sub-[^-]{8}).*$/, "$1"));
    const started = text(s.startedAt).slice(0, 16);
    const when = stem.startsWith(started.replace(":", "-"))
      ? stem
      : `${stem}  ${started.replace("T", " ")}`;
    const tags = [
      ...(s.fork ? ["copy"] : []),
      ...s.sidecars.map((p) =>
        p.endsWith(".records")
          ? "records"
          : p.endsWith(".mcp")
            ? "mcp"
            : p.includes(".inputs.json")
              ? "inputs"
              : "trace",
      ),
    ];
    const model = text(s.model ?? "?")
      .padEnd(24)
      .slice(0, 24);
    const head = `${when}  ${model} ${String(s.requests).padStart(4)} req ${fmtBytes(s.bytes).padStart(9)}${tags.length ? `  [${tags.join(" ")}]` : ""}`;
    const heading = sessionTitle(s);
    const tail = [heading, s.lastUser !== heading && s.lastUser]
      .map((value) => (value ? text(value) : ""))
      .filter(Boolean)
      .join(" · ");
    const line = `${head}${tail ? `  ${tail}` : ""}`;
    return line.length > width ? `${line.slice(0, width - 1)}…` : line;
  });
}

export type PruneOptions = {
  /** 开始时间早于这么多天前的删。 */
  olderThanDays?: number;
  /** 只留最新的这么多份。 */
  keep?: number;
  /** false = 只算计划,不删。 */
  apply: boolean;
  now?: Date;
};

function storedBytes(path: string): number {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return 0;
  return stat.isDirectory()
    ? readdirSync(path).reduce((n, name) => n + storedBytes(join(path, name)), 0)
    : stat.size;
}

/** 单会话与批量清理共用写入资格和旁车范围;保护名单由宿主在执行时提供。 */
export function deleteSession(file: string, protectedFiles: readonly string[] = []): void {
  const key = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
  const target = key(file);
  if (protectedFiles.some((path) => key(path) === target))
    throw new Error("Cannot delete a session held by this app. Close its writer first.");
  let removed = 0;
  let total = 0;
  try {
    const writer = lockFile(file);
    try {
      // 旁车在取锁后发现;先清旁车,主日志留到最后,不追日志里的外部引用。
      const paths = [...sidecarsOf(file), ...subSessionPaths(file), file];
      total = paths.length;
      for (const path of paths) {
        writer.assertHeld();
        rmSync(path, { recursive: path !== file, force: true });
        removed++;
      }
    } finally {
      writer.release();
    }
  } catch (error) {
    if (!removed) throw error;
    throw new Error(
      `Session deletion stopped after removing ${removed}/${total} paths: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

/** 选出要删的会话并(apply 时)连旁车一起删。两个条件都给时取并集。 */
export function pruneSessions(
  dir: string,
  opts: PruneOptions,
): { removed: SessionSummary[]; kept: number; bytes: number } {
  // 删除集合只能由明确的计数产生;NaN进入slice会被当成0,不能静默全删。
  if (opts.keep !== undefined && (!Number.isSafeInteger(opts.keep) || opts.keep < 0))
    throw new Error("keep must be a non-negative safe integer.");
  const all = listSessions(dir);
  const now = opts.now ?? new Date();
  const doomed = new Set<string>();
  if (opts.olderThanDays !== undefined) {
    const cutoff = now.getTime() - opts.olderThanDays * 86400000;
    for (const s of all) if (new Date(s.startedAt).getTime() < cutoff) doomed.add(s.file);
  }
  if (opts.keep !== undefined) for (const s of all.slice(opts.keep)) doomed.add(s.file);
  const removed = all.filter((s) => doomed.has(s.file));
  let bytes = 0;
  for (const s of removed) {
    bytes += s.bytes;
    for (const side of [...s.sidecars, ...subSessionPaths(s.file)]) {
      try {
        bytes += storedBytes(side);
      } catch {}
    }
    if (opts.apply) deleteSession(s.file);
  }
  return { removed, kept: all.length - removed.length, bytes };
}

/** "30d" / "12h" / "90" (天) → 天数。 */
export function parseAge(s: string): number {
  const m = s.trim().match(/^(\d+(?:\.\d+)?)\s*([dh]?)$/);
  if (!m)
    throw new Error(`--older-than takes a number of days like 30d (or hours like 12h), got "${s}"`);
  const n = Number(m[1]);
  return m[2] === "h" ? n / 24 : n;
}

// ---------- 目录、新建、恢复、分叉 ----------

/** 一个工作目录在用户目录下的会话子目录名:目录名加绝对路径的短散列,读得出是哪个项目,也不会重名。 */
export function projectSessionsKey(cwd: string): string {
  const absolute = resolve(cwd);
  const name =
    basename(absolute)
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .slice(0, 40) || "root";
  return `${name}-${createHash("sha256").update(absolute).digest("hex").slice(0, 10)}`;
}

/**
 * 会话目录:环境变量 CLAROOK_SESSIONS > 配置 sessionsDir > 用户目录下按工作目录分开的子目录。
 * 缺省不放在工作目录里:会话日志与线路记录出现在项目中,模型会去翻它们,也会弄脏代码仓库。
 */
export function sessionsDir(
  config?: Pick<KernelConfig, "sessionsDir">,
  cwd = process.cwd(),
): string {
  return (
    process.env.CLAROOK_SESSIONS?.trim() ||
    config?.sessionsDir ||
    join(clarookHome(), "sessions", projectSessionsKey(cwd))
  );
}

/** 会话文件:.jsonl,但不是 0.2.0 之前的 .trace.jsonl。 */
export function isSessionFile(name: string): boolean {
  return name.endsWith(".jsonl") && !name.endsWith(".trace.jsonl");
}
/** 子 agent 的会话文件名:<父会话文件名>-sub-<id>.jsonl(src/subagent.ts)。 */
export const isSubagentFile = (name: string): boolean => /-sub-[^/\\]*\.jsonl$/.test(name);

/**
 * --continue 的目标:最近写入(mtime)且有用户输入的会话文件。
 * 文件名是建立时间,旧会话恢复后继续写入时文件名不变;打开就退出的会话只有启动事件,接着它没有意义。
 * drafts:没发过消息但留着草稿或排队消息的会话也算,退出时说好了留到下次。只有界面用得上草稿;
 * 正被另一个界面开着的那份不算,它的草稿还在写。
 * 按 mtime 从新到旧逐个读,遇到第一份有用户输入的就停,通常只读一份。
 * 子 agent 的会话文件(<父>-sub-<id>.jsonl)与父会话同目录,简报在里面是一条用户消息;
 * 进程被杀时它可能比父会话晚写,接上它等于在子任务的提示词上继续,所以不选。
 * 给了 cwd 时跳过记录了别的目录的会话:CLAROOK_SESSIONS 与绝对 sessionsDir 让所有项目共用一个目录,
 * 接上别处的会话等于让工具在那个项目里跑。没记录目录的旧会话不猜,照旧可选。
 */
export function latestSession(
  dir = sessionsDir(),
  cwd?: string,
  drafts = false,
): string | undefined {
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir)
    .filter((f) => isSessionFile(f) && !isSubagentFile(f))
    .flatMap((f) => {
      const file = join(dir, f);
      try {
        return [{ file, mtime: statSync(file).mtimeMs }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.mtime - a.mtime);
  const here = cwd === undefined ? undefined : realDirectory(cwd);
  for (const { file } of files) {
    try {
      const summary = summarizeSession(file);
      if (summary.userMessages === 0 && !(drafts && hasSavedInputs(file) && !isFileLocked(file)))
        continue;
      if (here !== undefined && summary.cwd !== undefined && realDirectory(summary.cwd) !== here)
        continue;
      return file;
    } catch {}
  }
  return undefined;
}

/**
 * 0.2.0 以前缺省把会话写在工作目录的 sessions/ 里,现在缺省在用户目录下。会话目录里找不到会话、
 * 而工作目录下的 sessions/ 有会话文件时,报错后多一行说出那里有旧会话与能直接用的命令;
 * 会话目录就是它时不提示。只是一次目录探测,不搬文件、不记状态。
 */
export function legacySessionsHint(dir: string, cwd = process.cwd()): string | undefined {
  const legacy = join(cwd, "sessions");
  if (realDirectory(resolve(cwd, dir)) === realDirectory(legacy)) return undefined;
  try {
    if (!readdirSync(legacy).some(isSessionFile)) return undefined;
  } catch {
    return undefined;
  }
  return "Older Clarook versions kept sessions in sessions/ under this directory: list them with clarook sessions --dir sessions, resume one with clarook --resume sessions/FILE.jsonl";
}

const withLegacyHint = (message: string, dir: string, cwd: string): Error => {
  const hint = legacySessionsHint(dir, cwd);
  return new Error(hint ? `${message}\n${hint}` : message);
};

/** 两侧走同一种真实路径解析;目录已不存在时退回绝对路径。 */
function realDirectory(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

export function newSessionPath(dir = sessionsDir(), suffix = ""): string {
  return join(
    dir,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}${suffix}.jsonl`,
  );
}

/**
 * 命令按原文件路径或唯一文件名前缀定位。文件名一个都不匹配时,再按界面、检视器与 RPC 显示的会话 ID
 * (全文或唯一前缀)找;这一步要读每份会话,只在文件名找不到时做。
 */
export function resolveSessionFile(reference: string, dir: string, cwd = process.cwd()): string {
  if (!reference.trim()) throw new Error("Session file prefix is empty.");
  if (existsSync(resolve(cwd, reference)) || /[/\\]/.test(reference)) return reference;
  const files = existsSync(dir) ? readdirSync(dir).filter(isSessionFile) : [];
  const exact = files.find((file) => file === reference || file.slice(0, -6) === reference);
  if (exact) return resolve(dir, exact);
  const matches = files.filter((file) => file.slice(0, -6).startsWith(reference));
  if (matches.length === 1) return resolve(dir, matches[0] as string);
  // 父会话的前缀也是它的子 agent 文件的前缀:只剩一份不是子 agent 文件时就是它。
  const parents = matches.filter((file) => !isSubagentFile(file));
  if (parents.length === 1) return resolve(dir, parents[0] as string);
  const ambiguous = (kind: string, names: string[]) =>
    new Error(
      `Ambiguous session ${kind} prefix "${plainDisplayText(reference)}":\n${names
        .sort()
        .map((file) => `  ${plainDisplayText(file)}`)
        .join("\n")}\nUse a longer prefix or an explicit path.`,
    );
  if (matches.length > 1) throw ambiguous("file", matches);
  const ids = files.flatMap((file) => {
    try {
      const id = summarizeSession(join(dir, file)).sessionId;
      return id?.startsWith(reference) ? [{ file, full: id === reference }] : [];
    } catch {
      return [];
    }
  });
  const fullId = ids.filter((entry) => entry.full);
  const byId = fullId.length === 1 ? fullId : ids;
  if (byId.length === 1) return resolve(dir, (byId[0] as { file: string }).file);
  if (byId.length > 1)
    throw ambiguous(
      "ID",
      byId.map((entry) => entry.file),
    );
  throw withLegacyHint(`session file not found: ${plainDisplayText(reference)}`, dir, cwd);
}

/** 打开已有会话来继续写。别处正开着它时,除了等还可以只读地看。 */
export function loadForWriting(file: string): EventLog {
  try {
    return EventLog.load(file, { attach: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ELOCKED") throw error;
    throw Object.assign(
      new Error(
        `${errorMessage(error)}\nTo look at it without changing it: clarook inspect ${shellArg(resolve(file))}`,
        { cause: error },
      ),
      { code: "ELOCKED" },
    );
  }
}

const isText = (value: unknown) => typeof value === "string";
/**
 * 投影、状态行与各页都直接读的字段。缺了要到画的时候才出错,那时界面已经换过去了,所以打开时就核对。
 * 只列这些:不认识的事件和其余字段照旧放过。
 */
const REQUIRED: Record<string, Record<string, (value: unknown) => boolean>> = {
  "session/directory": { cwd: isText, environment: isText },
  // 没有名字就是清掉名字。
  "session/name": { name: (value) => (value ?? undefined) === undefined || isText(value) },
  "user/message": { text: isText },
  "user/shell": { content: isText },
  "assistant/message": { text: isText, toolCalls: Array.isArray },
  "tool/result": { content: (value) => isText(value) || Array.isArray(value) },
  retry: { error: isText },
  "request/error": { error: isText },
  "files/change": { path: isText, cwd: isText },
};

/** 第一条缺了必需字段的事件;都读得了就是 undefined。 */
function unreadableEvent(events: readonly AgentEvent[]): string | undefined {
  for (const [index, event] of events.entries()) {
    const files = event.type === "ext/event" && event.source === "files";
    const type = files ? `files/${event.kind}` : event.type;
    const fields = Object.hasOwn(REQUIRED, type) ? REQUIRED[type] : undefined;
    const values = ((files ? event.payload : event) ?? {}) as Record<string, unknown>;
    for (const [name, valid] of Object.entries(fields ?? {}))
      if (!valid(values[name])) return `event ${index + 1} (${type}) has no valid ${name}`;
  }
  return undefined;
}

/**
 * 打开会话:新建,或恢复并沿用同一文件继续追加。
 * 恢复时不重算系统提示词,日志里那份是唯一真相。
 */
export function openSession(
  args: Pick<CommonArgs, "resume" | "continue">,
  dir = sessionsDir(),
  cwd = process.cwd(),
  drafts = false,
): {
  log: EventLog;
  sessionFile: string;
  resumed: boolean;
} {
  const target =
    args.resume !== undefined
      ? resolveSessionFile(args.resume, dir)
      : args.continue
        ? latestSession(dir, cwd, drafts)
        : undefined;
  if (target) {
    if (!existsSync(target)) throw new Error(`session file not found: ${target}`);
    const log = loadForWriting(target);
    const unreadable = unreadableEvent(log.events);
    if (unreadable) {
      log.recording?.dispose();
      throw new Error(
        `Invalid event record ${target}: ${unreadable}. Open an intact copy of the file, or start a new session.`,
      );
    }
    recordUnresolvedCalls(log);
    return { log, sessionFile: target, resumed: true };
  }
  if (args.continue)
    throw withLegacyHint(`no session to resume for ${plainDisplayText(cwd)} in ${dir}/`, dir, cwd);
  const sessionFile = newSessionPath(dir);
  return { log: new EventLog(sessionFile), sessionFile, resumed: false };
}

/**
 * 双范围复制共用文件owner。语义校验在取得新文件前完成,原会话保持不变。
 */
export function copySession(
  events: readonly AgentEvent[],
  scope: SessionCopy,
  dir = sessionsDir(),
  source?: Recording,
): { file: string; events: number } {
  const copied = copyHistory(events, scope);
  if (!copied.length) throw new Error("Cannot copy an empty session log.");
  identifyNewSession(copied, source?.journal);
  const file = newSessionPath(dir, `-${scope.kind}`);
  const recording = new Recording(file);
  recording.claimNew();
  try {
    recording.copyAttachments(copied, source);
    // copyHistory已经捕获独立JSON快照;写入不再为每条事件重复克隆和构建中间日志。
    for (const event of copied) recording.appendEvent(JSON.stringify(event));
    recording.flush();
    if (recording.error) throw new Error(recording.error);
    return { file, events: copied.length };
  } catch (error) {
    try {
      recording.discard();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Session copy and cleanup failed: ${errorMessage(error)}; ${errorMessage(cleanupError)}`,
      );
    }
    throw error;
  } finally {
    recording.dispose();
  }
}

/** 原字节不改写;有录制证据时须与副本输入一致,不能把重建等价冒充实录等价。 */
