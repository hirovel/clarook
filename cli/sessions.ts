// 会话文件:目录、新建、恢复、分叉,以及列表与清理。
// 会话目录里每个 .jsonl 是一份事件数组,旁边可能有 .trace.jsonl(原始流)与 .mcp/(MCP 图片结果)。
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
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clarookHome, type KernelConfig } from "../src/config.js";
import type { AgentEvent } from "../src/events.js";
import { lockFile } from "../src/file-lock.js";
import { EventLog } from "../src/log.js";
import { requestInput } from "../src/messages.js";
import { errorMessage } from "../src/providers/errors.js";
import { type ContentRef, Recording } from "../src/recording.js";
import { recordUnresolvedCalls } from "../src/recovery.js";
import { copyHistory, type SessionCopy } from "../src/session-copy.js";
import { identifyNewSession } from "../src/session-identity.js";
import { toolDefinitionsForRequest } from "../src/tool-definitions.js";
import { recordedToolMessage } from "../src/tool-result.js";
import type { CommonArgs } from "./args.js";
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
  let sessionId: string | undefined;
  let parentSession: string | undefined;
  let startedAt: string | undefined;
  let model: string | undefined;
  let lastUser: string | undefined;
  let displayName: string | undefined;
  let modifiedAt: string | undefined;
  let modifiedTime = Number.NEGATIVE_INFINITY;
  let cwd: string | undefined;
  const messages: string[] | undefined = options.includeMessages ? [] : undefined;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e: {
      type?: string;
      at?: string;
      model?: string;
      text?: string;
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
      lastUser = (e.text ?? "").split("\n")[0]?.trim() || lastUser;
    } else if (e.type === "request") requests += 1;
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

/** 目录里全部会话,新的在前。trace 文件不是会话。 */
export function listSessions(
  dir: string,
  options: { includeMessages?: boolean } = {},
): SessionSummary[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl") && !f.endsWith(".trace.jsonl"))
    .sort()
    .reverse()
    .map((f) => summarizeSession(join(dir, f), options));
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 一行一会话:开始时间、模型、请求数、大小、旁车、最后一条用户消息。 */
export function sessionRows(list: SessionSummary[], width = 100): string[] {
  const text = (value: string) => plainDisplayText(value).replace(/\s+/g, " ").trim();
  return list.map((s) => {
    const when = text(s.startedAt).slice(0, 16).replace("T", " ");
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
    const tail = [s.displayName, s.lastUser]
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
      const paths = [...sidecarsOf(file), file];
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
    for (const side of s.sidecars) {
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

/** 最近一次会话文件(按文件名排序,文件名即时间戳)。 */
export function latestSession(dir = sessionsDir()): string | undefined {
  if (!existsSync(dir)) return undefined;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl") && !f.endsWith(".trace.jsonl"))
    .sort();
  const last = files.at(-1);
  return last ? join(dir, last) : undefined;
}

export function newSessionPath(dir = sessionsDir(), suffix = ""): string {
  return join(
    dir,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}${suffix}.jsonl`,
  );
}

/** 命令按原文件路径或唯一文件名前缀定位，显示用 UUID 不参与匹配。 */
export function resolveSessionFile(reference: string, dir: string, cwd = process.cwd()): string {
  if (!reference.trim()) throw new Error("Session file prefix is empty.");
  if (existsSync(resolve(cwd, reference)) || /[/\\]/.test(reference)) return reference;
  const files = existsSync(dir)
    ? readdirSync(dir).filter((file) => file.endsWith(".jsonl") && !file.endsWith(".trace.jsonl"))
    : [];
  const exact = files.find((file) => file === reference || file.slice(0, -6) === reference);
  if (exact) return resolve(dir, exact);
  const matches = files.filter((file) => file.slice(0, -6).startsWith(reference));
  if (matches.length === 1) return resolve(dir, matches[0] as string);
  if (matches.length > 1)
    throw new Error(
      `Ambiguous session file prefix "${plainDisplayText(reference)}":\n${matches
        .sort()
        .map((file) => `  ${plainDisplayText(file)}`)
        .join("\n")}\nUse a longer prefix or an explicit path.`,
    );
  throw new Error(`session file not found: ${plainDisplayText(reference)}`);
}

/**
 * 打开会话:新建,或恢复并沿用同一文件继续追加。
 * 恢复时不重算系统提示词,日志里那份是唯一真相。
 */
export function openSession(
  args: Pick<CommonArgs, "resume" | "continue">,
  dir = sessionsDir(),
): {
  log: EventLog;
  sessionFile: string;
  resumed: boolean;
} {
  const target =
    args.resume !== undefined
      ? resolveSessionFile(args.resume, dir)
      : args.continue
        ? latestSession(dir)
        : undefined;
  if (target) {
    if (!existsSync(target)) throw new Error(`session file not found: ${target}`);
    const log = EventLog.load(target, { attach: true });
    recordUnresolvedCalls(log);
    return { log, sessionFile: target, resumed: true };
  }
  if (args.continue) throw new Error(`no session to resume in ${dir}/`);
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
  if (scope.kind === "route") verifyCopiedInputs(copied, source);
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
function verifyCopiedInputs(events: readonly AgentEvent[], source?: Recording): void {
  const gaps = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "ext/event" || event.source !== "recording" || event.kind !== "body/gap")
      continue;
    const ref = event.payload.ref as { file?: string; missingFrom?: number } | undefined;
    if (ref?.file && ref.missingFrom !== undefined) gaps.set(ref.file, ref.missingFrom);
  }
  for (const event of events) {
    if (
      event.type !== "ext/event" ||
      event.source !== "recording" ||
      event.kind !== "request/input"
    )
      continue;
    if (!source) throw new Error("Extracting recorded history requires its source recording.");
    const ref = event.payload.input as ContentRef;
    const request = event.payload.request;
    const fail = () =>
      new Error(
        "Cannot extract history route: recorded adapter input cannot be verified. Duplicate the session tree instead.",
      );
    if (typeof request !== "number" || events[request]?.type !== "request") throw fail();
    let saved: { messages?: unknown; native?: unknown; tools?: unknown };
    try {
      const gap = ref.missingFrom ?? gaps.get(ref.file);
      saved = JSON.parse(source.read(gap === undefined ? ref : { ...ref, missingFrom: gap }));
    } catch {
      throw fail();
    }
    const input = requestInput(events, request);
    const expected = JSON.parse(JSON.stringify(input));
    const actual = {
      messages: Array.isArray(saved.messages)
        ? saved.messages.map(recordedToolMessage)
        : saved.messages,
      ...(saved.native !== undefined && { native: saved.native }),
    };
    const tools = toolDefinitionsForRequest(events, request);
    if (
      !isDeepStrictEqual(actual, expected) ||
      (tools !== undefined && !isDeepStrictEqual(saved.tools, tools))
    )
      throw fail();
  }
}
