// 崩溃与终端丢失的记录(照 pi 的 crash-log):界面异常退出时记一条,下次启动界面时说一次上次为什么退出。
// 只记时间、类型、错误信息那一行、会话文件路径与版本;不记提示词、模型输出、文件内容、环境变量或堆栈。
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { clarookHome, writeFileAtomic } from "../src/config.js";
import { stripTerminalSequences } from "./ui/text.js";
import { installedVersion } from "./update-check.js";

export type CrashRecord = {
  timestamp: string;
  version: string | null;
  /** terminal_lost:终端没了(SIGHUP、EIO/EPIPE 等),不是 Clarook 的缺陷,记下来让下次启动能说明。 */
  kind: "crash" | "terminal_lost";
  reason: string;
  sessionFile: string | null;
  notified?: boolean;
};

// 与 pi 相同:最多留 5 条,超过 7 天的不再提示。
const MAX_RECORDS = 5;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_REASON = 200;
/** 五条记录远小于此;更大的不是这里写的,不读。 */
const MAX_BYTES = 1024 * 1024;

export const crashLogPath = (home = clarookHome()) => join(home, "crashes.json");

/** 只留第一行,去掉终端控制序列、其余控制字符与改变显示方向的字符。 */
const plainLine = (text: string) =>
  stripTerminalSequences(text.split(/\r?\n/, 1)[0] ?? "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: 正是要去掉控制字符。
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .trim();

// 错误信息里可能带着凭据的几种写法,按形状遮掉。认不出形状的保不住,所以原因只留一行并限长。
const SECRETS: readonly [RegExp, string][] = [
  // 网址里的 用户:口令@
  [/(:\/\/)[^/\s:@]+:[^/\s@]+@/g, "$1[redacted]@"],
  // Bearer / Basic 之后的那一段
  [/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 [redacted]"],
  // 名字像凭据的 键=值 / 键: 值
  [
    /\b([\w-]*(?:key|token|secret|password|passwd|authorization)[\w-]*)(\s*[=:]\s*)(?!Bearer\b|Basic\b)[^\s"',;]{8,}/gi,
    "$1$2[redacted]",
  ],
  // 常见供应商前缀
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{6,}/g, "[redacted]"],
  [/\b(?:gh[pousr]_|github_pat_|hf_|xox[abprs]-|AIza)[A-Za-z0-9_-]{6,}/g, "[redacted]"],
  // 32 位以上、字母数字混排的长串
  [/\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}/g, "[redacted]"],
];

/** 一行原因:错误信息的第一行,遮掉形状像凭据的部分,限长。 */
export function crashReason(value: unknown, limit = MAX_REASON): string {
  const raw = value instanceof Error ? value.message || value.name : String(value);
  let line = plainLine(raw);
  for (const [pattern, replacement] of SECRETS) line = line.replace(pattern, replacement);
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line || "unknown error";
}

/**
 * 要用户复制执行的命令里的一个参数:只有安全字符时原样;否则按所在平台的 shell 加引号。
 * POSIX 用单引号(里面什么都不展开),Windows 用双引号(路径里不会有双引号)。
 */
export const shellArg = (text: string) => {
  const windows = process.platform === "win32";
  if ((windows ? /^[A-Za-z0-9_/.:@+=,~\\-]+$/ : /^[A-Za-z0-9_/.:@%+=,-]+$/).test(text)) return text;
  return windows ? `"${text}"` : `'${text.replaceAll("'", "'\\''")}'`;
};

export function readCrashLog(path = crashLogPath()): CrashRecord[] {
  try {
    // 被换成 FIFO 或特别大的文件时读它会卡住启动:只读大小正常的普通文件。
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_BYTES) return [];
    const records: unknown = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(records)
      ? records.filter(
          (record): record is CrashRecord =>
            typeof record === "object" &&
            record !== null &&
            typeof record.timestamp === "string" &&
            typeof record.reason === "string",
        )
      : [];
  } catch {
    // 文件不在或坏了都当没有记录;下次写入会整份替换掉。
    return [];
  }
}

// 原子替换:并发的两个进程最多丢一条,不会留下半份 JSON。
function writeCrashLog(records: readonly CrashRecord[], path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, `${JSON.stringify(records, null, 2)}\n`);
}

/** 已经在崩溃的调用方用:只尽力写,从不抛,记不下不能盖住原来的错误。 */
export function recordCrash(
  crash: { kind: CrashRecord["kind"]; error: unknown; sessionFile?: string | undefined },
  path = crashLogPath(),
): boolean {
  try {
    const record: CrashRecord = {
      timestamp: new Date().toISOString(),
      version: installedVersion() ?? null,
      kind: crash.kind,
      reason: crashReason(crash.error),
      sessionFile: crash.sessionFile ?? null,
    };
    writeCrashLog([...readCrashLog(path), record].slice(-MAX_RECORDS), path);
    return true;
  } catch {
    return false;
  }
}

/** 取最近一条没提示过、7 天内的记录,并把所有待提示的标为已提示。时间在未来的不提示。 */
export function takeUnnotifiedCrash(
  path = crashLogPath(),
  now = Date.now(),
): CrashRecord | undefined {
  const records = readCrashLog(path);
  const crash = [...records].reverse().find((record) => {
    const age = now - Date.parse(record.timestamp);
    return !record.notified && age >= 0 && age <= MAX_AGE_MS;
  });
  if (!crash) return undefined;
  try {
    writeCrashLog(
      records.map((record) => (record.notified ? record : { ...record, notified: true })),
      path,
    );
  } catch {
    // 标不上就下次再提示一遍,无害。
  }
  return crash;
}

/**
 * 启动提示。currentFile 是这次打开的会话:就是上次那份时不再教怎么恢复。
 * 恢复命令自己占一行;会话在 --resume 按名字找的目录(sessionsDir)里时只写文件名,窄屏上也不折行。
 */
export function crashNotice(
  crash: CrashRecord,
  currentFile?: string,
  sessionsDir?: string,
): string {
  const when = new Date(crash.timestamp).toLocaleString();
  // 文件可能被手改过:显示前再清一遍。
  const reason = crashReason(crash.reason);
  const head =
    crash.kind === "terminal_lost"
      ? `Clarook exited on ${when} because its terminal went away (${reason}).`
      : `Clarook crashed on ${when} (${reason}).`;
  const file = crash.sessionFile ? plainLine(crash.sessionFile) : undefined;
  if (!file || !existsSync(file) || file === currentFile) return head;
  const reference = dirname(file) === sessionsDir ? basename(file, ".jsonl") : file;
  return `${head} Resume that session with:\nclarook --resume ${shellArg(reference)}`;
}
