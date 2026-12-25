// 跨会话找重复出现的问题:读会话文件里的工具结果与请求错误,按签名归类,只报在多份会话里出现的。
// 离线、只读:不联网、不调模型、不写文件。次数、首末出现与证据每次从日志重算;
// 人的决定(记过没有、哪天修好)只在 docs/backlog.md:待办行里写 signal:编号,修好后写 signal:编号@日期。
// 用法:pnpm signals <会话目录或文件…> [--min 3] [--all] [--json]
//      pnpm signals <新版会话目录> --against <旧版会话目录>   同一批题新旧两版各跑一遍后,比较每个问题的出现率
//
// 重开看代码的时间:会话里的版本带构建戳时用它的提交时间,修好之后再跑旧产物不算复发(照 Sentry 按版本判断回归)。
//
// 签名的归一规则取自 agentlog(MIT,d27647e8,src/sig.rs:21-56);错误类别照 Cursor 2026-04-30 的公开做法,
// 另加 program(模型自己写的程序失败)与 probe(末尾探测可能不存在的文件)。
// user、program、probe 是正常情况,缺省不列,--all 才列。
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent } from "../src/events.js";

export type SignalClass =
  | "environment"
  | "arguments"
  | "provider"
  | "timeout"
  | "tool"
  | "user"
  | "program"
  | "probe";
type Outcome = {
  session: string;
  line: number;
  at: string;
  tool: string;
  model: string;
  /** 产物所含代码的时间:有构建戳用提交时间,没有就用事件时间。 */
  code: number;
  command: string;
  text: string;
  isError: boolean;
  unknown: boolean;
};
export type Signal = {
  id: string;
  class: SignalClass;
  signature: string;
  state: "new" | "open" | "fixed" | "reopened";
  /** docs/backlog.md 里记着它的那一行。 */
  item?: string;
  sessions: number;
  count: number;
  /** 退出码被后续命令盖住、没有标成错误的次数。 */
  masked: number;
  first: string;
  last: string;
  /** 每份会话取最近一条,最多三条;重开的只列修好之后的。 */
  evidence: string[];
};

/** 用户打断或拒绝、程序试错、探测:正常使用里都有,不是要修的问题。 */
const EXPECTED: ReadonlySet<SignalClass> = new Set(["user", "program", "probe"]);
const REQUEST = "(request)";

const normalize = (text: string) =>
  text
    .replace(/~?[\w.@-]*(?:\/[\w.@-]+)+\/?/g, "<path>")
    .replace(/\b[0-9a-f]{7,}\b/g, "<id>")
    .replace(/\d+/g, "N")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 110);

// 行首限定为 shell 自己的报错,避免把打印出来的文件正文算进去;系统语言是中文时 bash 的措辞也是中文。
const MISSING_COMMAND =
  /^(?:\S*\/)?(?:bash|sh|dash|zsh): (?:.*?: )??([^\s:]+): (?:command not found|not found|未找到命令)$/m;
const MISSING_MODULE = /^ModuleNotFoundError: No module named '([^'.]+)/m;
const EXCEPTION = /^(?:\w+\.)*(\w*(?:Error|Exception|Violation|Interrupt))(?::|$)/gm;
const TEMP_PATH = /(?:^|[\s"'=(])\/(?:private\/)?(?:var\/)?tmp(?=[/\s;&|"')]|$)/;

export function classify(o: Omit<Outcome, "session" | "line" | "at" | "model" | "code">): {
  class: SignalClass;
  detail: string;
} | null {
  const shell = o.tool === "bash";
  // 命令不存在常被管道或后续命令盖住退出码,所以不看 isError。
  const missing = shell ? MISSING_COMMAND.exec(o.text)?.[1] : undefined;
  if (missing) return { class: "environment", detail: `command not found: ${missing}` };
  const module = shell ? MISSING_MODULE.exec(o.text)?.[1] : undefined;
  if (module) {
    // 脚本在临时目录里、模块在项目里:每题的模块名不同,原因相同,归成一条。
    return TEMP_PATH.test(o.command)
      ? { class: "environment", detail: "script in a temporary directory cannot import a module" }
      : { class: "environment", detail: `python module not found: ${module}` };
  }
  if (!o.isError) return null;
  if (o.tool === REQUEST) return { class: "provider", detail: normalize(o.text) };
  if (/^(?:Interrupted by the user|The user denied)/.test(o.text))
    return { class: "user", detail: normalize(o.text.split("\n")[0] ?? "") };
  if (o.unknown) return { class: "timeout", detail: "execution outcome unknown" };
  if (o.text.startsWith("Tool argument validation failed"))
    return {
      class: "arguments",
      detail: normalize(o.text.split("\nReceived arguments:")[0] ?? ""),
    };
  if (!shell) return { class: "tool", detail: normalize(o.text.split("\n")[0] ?? "") };
  const exception = [...o.text.matchAll(EXCEPTION)].at(-1)?.[1];
  if (exception) return { class: "program", detail: exception };
  if (/2>\s*\/dev\/null\s*$/.test(o.command))
    return { class: "probe", detail: "optional file or command is absent" };
  return { class: "program", detail: "non-zero exit" };
}

/** 版本里的构建戳(写法见 src/version.ts)换成毫秒。 */
function builtAt(version: string | undefined): number | undefined {
  const m = /\+(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\./.exec(version ?? "");
  return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : undefined;
}

function outcomes(file: string, name: string): { rows: Outcome[]; unreadable: number } {
  const rows: Outcome[] = [];
  const commands = new Map<string, string>();
  let model = "unknown";
  let built: number | undefined;
  let unreadable = 0;
  const lines = readFileSync(file, "utf8").split("\n");
  // 事件按数组下标互相引用;坏行也占一个下标。
  for (const [index, raw] of lines.entries()) {
    if (!raw.trim()) continue;
    let e: AgentEvent;
    try {
      e = JSON.parse(raw) as AgentEvent;
    } catch {
      unreadable++;
      continue;
    }
    const base = {
      session: name,
      line: index + 1,
      at: e.at,
      model,
      code: built ?? Date.parse(e.at),
      unknown: false,
    };
    if (e.type === "session/start" || e.type === "session/model") model = e.model;
    else if (e.type === "request") built = builtAt(e.version);
    else if (e.type === "assistant/message")
      for (const call of e.toolCalls) {
        const command = (call.args as { command?: unknown } | undefined)?.command;
        if (typeof command === "string") commands.set(`${index}/${call.id}`, command);
      }
    else if (e.type === "request/error")
      rows.push({ ...base, tool: REQUEST, command: "", text: e.error, isError: true });
    else if (e.type === "tool/result")
      rows.push({
        ...base,
        tool: e.name,
        command: commands.get(`${e.callEvent}/${e.callId}`) ?? "",
        text:
          typeof e.content === "string"
            ? e.content
            : e.content.map((part) => ("text" in part ? part.text : "")).join("\n"),
        isError: e.isError,
        unknown: e.outcome === "unknown",
      });
  }
  return { rows, unreadable };
}

/** 待办行里的 signal:编号 与 signal:编号@日期。只写日期时,当天的出现不算复发。 */
export function decisions(backlog: string): Map<string, { item: string; fixedAt?: number }> {
  const found = new Map<string, { item: string; fixedAt?: number }>();
  for (const row of backlog.split("\n")) {
    const item = /^\|\s*(B-\d+)\s*\|/.exec(row)?.[1];
    if (!item) continue;
    for (const [, id, date] of row.matchAll(/signal:([0-9a-f]{8})(?:@([\dT:.Z+-]+))?/g)) {
      if (!id) continue;
      if (date === undefined) {
        found.set(id, { item });
        continue;
      }
      const at = Date.parse(date);
      if (Number.isNaN(at)) throw new Error(`${item}: signal:${id}@${date} is not a date`);
      found.set(id, { item, fixedAt: date.includes("T") ? at : at + 86_400_000 });
    }
  }
  return found;
}

export function collectSignals(files: { path: string; name: string }[], backlog = "") {
  const known = decisions(backlog);
  const groups = new Map<string, { class: SignalClass; signature: string; hits: Outcome[] }>();
  const rates = new Map<string, { tool: string; model: string; calls: number; errors: number }>();
  let unreadable = 0;
  for (const file of files) {
    const read = outcomes(file.path, file.name);
    unreadable += read.unreadable;
    for (const o of read.rows) {
      const key = `${o.tool}\n${o.model}`;
      const rate = rates.get(key) ?? { tool: o.tool, model: o.model, calls: 0, errors: 0 };
      rate.calls++;
      if (o.isError) rate.errors++;
      rates.set(key, rate);
      const c = classify(o);
      if (!c) continue;
      const signature = `${o.tool} · ${c.class} · ${c.detail}`;
      const id = createHash("sha256").update(signature).digest("hex").slice(0, 8);
      const group = groups.get(id) ?? { class: c.class, signature, hits: [] };
      group.hits.push(o);
      groups.set(id, group);
    }
  }
  const signals = [...groups].map(([id, group]): Signal => {
    const hits = group.hits.sort((a, b) => a.at.localeCompare(b.at));
    const decision = known.get(id);
    const fixedAt = decision?.fixedAt;
    const after = fixedAt === undefined ? [] : hits.filter((o) => o.code >= fixedAt);
    const latest = new Map((after.length ? after : hits).map((o) => [o.session, o]));
    return {
      id,
      class: group.class,
      signature: group.signature,
      state: !decision
        ? "new"
        : fixedAt === undefined
          ? "open"
          : after.length
            ? "reopened"
            : "fixed",
      ...(decision && { item: decision.item }),
      sessions: new Set(hits.map((o) => o.session)).size,
      count: hits.length,
      masked: hits.filter((o) => !o.isError).length,
      first: hits[0]?.at ?? "",
      last: hits.at(-1)?.at ?? "",
      evidence: [...latest.values()].slice(-3).map((o) => `${o.session}:${o.line}`),
    };
  });
  signals.sort((a, b) => b.sessions - a.sessions || b.count - a.count);
  // 归一规则一改编号就变,待办里的旧编号再也对不上;列出来让人去改,不静默失效。
  const unseen = [...known].filter(([id]) => !groups.has(id)).map(([id, d]) => ({ id, ...d }));
  return { files: files.length, unreadable, rates: [...rates.values()], signals, unseen };
}

/**
 * 旧版 a/n 份会话出现、新版 b/m 份出现:没有真实差别时,新版碰巧这么少或更少的概率(单侧 Fisher 精确检验)。
 * 用出现率而不用通过率判断:34 题各跑一遍时,没用的改动有三成到七成会被“通过数更高就收”收下。
 */
export function fisher(a: number, n: number, b: number, m: number): number {
  const logs = [0];
  for (let i = 1; i <= n + m; i++) logs.push((logs[i - 1] as number) + Math.log(i));
  const choose = (x: number, y: number) =>
    (logs[x] as number) - (logs[y] as number) - (logs[x - y] as number);
  let p = 0;
  for (let k = Math.max(0, a + b - n); k <= b; k++)
    p += Math.exp(choose(m, k) + choose(n, a + b - k) - choose(n + m, a + b));
  return Math.min(1, p);
}

export function compareSignals(
  before: ReturnType<typeof collectSignals>,
  after: ReturnType<typeof collectSignals>,
) {
  const all = new Map([...before.signals, ...after.signals].map((s) => [s.id, s]));
  const sessions = (report: typeof before, id: string) =>
    report.signals.find((s) => s.id === id)?.sessions ?? 0;
  return [...all.values()]
    .filter((s) => !EXPECTED.has(s.class))
    .map((s) => {
      const old = sessions(before, s.id);
      const now = sessions(after, s.id);
      return {
        id: s.id,
        signature: s.signature,
        before: old,
        after: now,
        less: fisher(old, before.files, now, after.files),
        more: fisher(now, after.files, old, before.files),
      };
    })
    .sort((a, b) => Math.min(a.less, a.more) - Math.min(b.less, b.more));
}

/** 重开的一律报;其余要够会话数,而且不是正常试错。 */
export const worthReporting = (s: Signal, min: number) =>
  s.state === "reopened" || (s.sessions >= min && s.state !== "fixed" && !EXPECTED.has(s.class));

function sessionFiles(path: string): { path: string; name: string }[] {
  if (!statSync(path).isDirectory()) return [{ path, name: path }];
  return readdirSync(path, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => ({ path: join(path, name), name }));
}

function main(argv: string[]): void {
  const usage =
    "Usage: pnpm signals <session directory or file...> [--min 3] [--all] [--json] [--against <sessions of the old version>]";
  const paths: string[] = [];
  let against: string | undefined;
  let min = 3;
  let all = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === "--all") all = true;
    else if (arg === "--json") json = true;
    else if (arg === "--min") min = Number(argv[++i]);
    else if (arg === "--against") against = argv[++i];
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}. ${usage}`);
    else paths.push(arg);
  }
  if (!paths.length || !Number.isInteger(min) || min < 1) throw new Error(usage);
  const files = paths.flatMap(sessionFiles);
  // 公开仓库不带 docs/:没有待办时所有问题都算新的。
  const list = new URL("../docs/backlog.md", import.meta.url);
  const backlog = existsSync(list) ? readFileSync(list, "utf8") : "";
  const report = collectSignals(files, backlog);
  if (against) {
    const before = collectSignals(sessionFiles(against), backlog);
    const rows = compareSignals(before, report);
    if (json) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    console.log(
      `${before.files} old sessions, ${report.files} new sessions; chance = probability of a difference this large when nothing changed`,
    );
    for (const r of rows) {
      const chance = Math.min(r.less, r.more);
      const verdict =
        chance >= 0.05 ? "no evidence" : r.less < r.more ? "LESS OFTEN" : "MORE OFTEN";
      console.log(
        `${verdict.padEnd(11)} ${r.before}/${before.files} -> ${r.after}/${report.files}  chance ${chance.toFixed(4)}  signal:${r.id}\n            ${r.signature}`,
      );
    }
    return;
  }
  const shown = report.signals.filter((s) => all || worthReporting(s, min));
  if (json) {
    console.log(JSON.stringify({ ...report, signals: shown }, null, 2));
    return;
  }
  console.log(
    `${report.files} session files${report.unreadable ? `, ${report.unreadable} unreadable lines` : ""}; showing ${shown.length} of ${report.signals.length} signals${all ? "" : ` (at least ${min} sessions, or reopened)`}`,
  );
  for (const s of shown) {
    console.log(`\n${s.state.toUpperCase().padEnd(8)} signal:${s.id}${s.item ? ` ${s.item}` : ""}`);
    console.log(`  ${s.signature}`);
    console.log(
      `  ${s.sessions} sessions, ${s.count} times${s.masked ? `, ${s.masked} not marked as errors` : ""}; ${s.first.slice(0, 10)} to ${s.last.slice(0, 10)}`,
    );
    for (const e of s.evidence) console.log(`  ${e}`);
  }
  if (report.unseen.length)
    console.log(
      `\nIn docs/backlog.md but not in these sessions (check the number if the grouping rules changed): ${report.unseen.map((u) => `${u.item} signal:${u.id}`).join(", ")}`,
    );
  console.log("\nTool results by model:");
  for (const r of report.rates.sort((a, b) => b.calls - a.calls))
    console.log(
      `  ${r.tool.padEnd(12)} ${r.model.padEnd(24)} ${String(r.calls).padStart(6)} results ${((100 * r.errors) / r.calls).toFixed(1).padStart(5)}% errors`,
    );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
