// `clarook sessions`:列出会话目录,或按时间 / 条数清理。不加 --yes 只打印将要删什么。
// 用法:clarook sessions [--dir D]
//       clarook sessions --open [--json] [--dir D]
//       clarook sessions usage [--dir D]
//       clarook sessions prune (--older-than 30d | --keep 20) [--dir D] [--yes]

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import type { Price } from "../src/cost.js";
import { EventLog } from "../src/log.js";
import { Recording } from "../src/recording.js";
import { sessionName, setSessionName } from "../src/session-name.js";
import { TaskSessions, unreadableChildNotice } from "../src/subagent.js";
import { bootstrap, sessionsDir } from "./bootstrap.js";
import { environmentFor } from "./prompt.js";
import { prepareSessionDirectory } from "./session-directory.js";
import { defaultSessionHtmlPath, exportSessionFile } from "./session-export.js";
import { openSessionRows, openSessions } from "./session-follow.js";
import { scanUsage, usageDirectories, usageText } from "./session-usage.js";
import {
  copySession,
  legacySessionsHint,
  listSessions,
  loadForWriting,
  parseAge,
  pruneSessions,
  sessionRows,
} from "./sessions.js";
import { homePath, plainDisplayText } from "./tui-format.js";
import { wrapTextWithAnsi } from "./ui/index.js";

const argv = process.argv.slice(2);
const USAGE_SESSIONS = `Usage
  clarook sessions [--dir D]                                 list session files, newest first
  clarook sessions --open [--json] [--dir D]                 what the sessions open now are doing, in all projects or in D
  clarook sessions usage [--dir D]                           tokens and cost of all saved sessions by day, model and project
  clarook sessions prune --older-than 30d [--dir D] [--yes]  delete sessions started more than 30 days ago (12h = hours)
  clarook sessions prune --keep 20 [--dir D] [--yes]         keep only the 20 most recent
  clarook sessions directory FILE DIRECTORY                bind a session to this directory
  clarook sessions name FILE [NAME]                        show or set a display name; an empty NAME clears it
  clarook sessions extract FILE [POSITION] [--dir D]        extract one route; POSITION is after an original event
  clarook sessions duplicate FILE [--dir D]                 duplicate all routes and the saved selection
  clarook sessions export FILE [OUTPUT.html]               export the full session tree to a new local HTML file
  Without --yes, prune only prints what it would delete. Trace files and .mcp folders go with their session.`;

/** 子命令读会话文件:文件不在时与 --resume 同一句话。 */
function loadSession(file: string, attach = false): EventLog {
  if (!existsSync(file)) throw new Error(`session file not found: ${plainDisplayText(file)}`);
  return attach ? loadForWriting(file) : EventLog.load(file);
}

function flag(name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} requires a value`);
  return v;
}

/** 列表与 prune 的参数核对:只认给出的选项,带值的跳过其值;别的选项与多出的词报错(退出 2)。
 *  选项拼错时不能静默落到默认会话目录上。 */
function checkOptions(from: number, options: Record<string, "value" | "switch">): void {
  for (let index = from; index < argv.length; index++) {
    const word = argv[index] as string;
    // "--" 结束选项,与改前一样放过;查表只认自有的键,constructor 这类词不算选项。
    if (word === "--") continue;
    const kind = Object.hasOwn(options, word) ? options[word] : undefined;
    if (kind === "value") index++;
    else if (kind === undefined)
      throw new Error(
        word.startsWith("-")
          ? `unknown option ${word}\n${USAGE_SESSIONS}`
          : `unexpected argument "${word}"\n${USAGE_SESSIONS}`,
      );
  }
}

try {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE_SESSIONS);
    process.exit(0);
  }
  if (argv[0] === "export") {
    if (!argv[1] || argv.length > 3)
      throw new Error("Usage: clarook sessions export FILE [OUTPUT.html]");
    const file = resolve(argv[1]);
    const log = loadSession(file);
    const output = resolve(argv[2] ?? defaultSessionHtmlPath(file, process.cwd()));
    // 时间线的子会话行:与续接时同一个来源(会话文件旁的子会话文件),只读。
    // 有子会话文件读不了时导出照做,少那几行,并各说明一行;续接时也是同一句话。
    const tasks = new TaskSessions(log, undefined, undefined, file);
    for (const child of tasks.unreadable())
      console.error(plainDisplayText(unreadableChildNotice(child)));
    const children = tasks.childLogs().map((child) => child.events);
    // 扩展的显示随导出带上;带不上的原因单独一行,不影响导出本身。
    for (const notice of (await exportSessionFile(log, output, children)).notices)
      console.error(notice);
    console.log(
      `Exported HTML: ${plainDisplayText(output)}\nSource unchanged: ${plainDisplayText(file)}`,
    );
    process.exit(0);
  }
  if (argv[0] === "name") {
    if (!argv[1]) throw new Error("Usage: clarook sessions name FILE [NAME]");
    const log = loadSession(resolve(argv[1]), argv.length > 2);
    try {
      if (argv.length > 2) {
        setSessionName(log, argv.slice(2).join(" "));
        await log.checkpoint();
        if (log.recording?.error) throw new Error(`Saving failed: ${log.recording.error}`);
      }
      console.log(
        `Session name: ${plainDisplayText(sessionName(log.events) ?? "Unnamed")}\nSession file: ${log.path ?? resolve(argv[1])}`,
      );
    } finally {
      log.recording?.dispose();
    }
    process.exit(0);
  }
  if (argv[0] === "extract" || argv[0] === "duplicate") {
    const scope = argv[0];
    const positional: string[] = [];
    for (let index = 1; index < argv.length; index++) {
      const value = argv[index] as string;
      if (value === "--dir") {
        flag("--dir");
        index++;
      } else if (value.startsWith("--")) throw new Error(`Unknown copy option ${value}`);
      else positional.push(value);
    }
    if (
      !positional[0] ||
      positional.length > (scope === "extract" ? 2 : 1) ||
      (positional[1] !== undefined && !/^\d+$/.test(positional[1]))
    )
      throw new Error(
        `Usage: clarook sessions ${scope} FILE${scope === "extract" ? " [POSITION]" : ""} [--dir D]`,
      );
    const file = resolve(positional[0]);
    const log = loadSession(file);
    const source = new Recording(file);
    try {
      const copied = copySession(
        log.events,
        scope === "duplicate"
          ? { kind: "tree" }
          : {
              kind: "route",
              ...(positional[1] !== undefined && { position: Number(positional[1]) }),
            },
        flag("--dir") ?? dirname(file),
        source,
      );
      console.log(
        `${scope === "extract" ? "Extracted route" : "Duplicated session tree"}: ${copied.events} events\nSession file: ${copied.file}\nSource unchanged: ${file}`,
      );
    } finally {
      source.dispose();
    }
    process.exit(0);
  }
  if (argv[0] === "directory") {
    if (argv.length !== 3 || !argv[1] || !argv[2])
      throw new Error("Usage: clarook sessions directory FILE DIRECTORY");
    const log = loadSession(resolve(argv[1]), true);
    try {
      const directory = await prepareSessionDirectory(log, {
        entryCwd: process.cwd(),
        directory: argv[2],
        environment: environmentFor(),
      });
      if (!directory) throw new Error("Directory selection cancelled.");
      directory.commit();
      await log.checkpoint();
      if (log.recording?.error) throw new Error(`Saving failed: ${log.recording.error}`);
      console.log(`Session directory: ${directory.cwd}\nSession file: ${log.path}`);
    } finally {
      log.recording?.dispose();
    }
    process.exit(0);
  }
  const configuredDir = (): string => {
    try {
      return sessionsDir(loadConfig().config);
    } catch {
      return sessionsDir();
    }
  };
  /** 按配置算花费;配置读不了时只是没有花费。 */
  const prices = (): ((model: string) => Price | undefined) | undefined => {
    try {
      return bootstrap().settings.priceFor;
    } catch (error) {
      console.error(`Prices are not available: ${(error as Error).message}`);
      return undefined;
    }
  };
  const sub = argv[0];
  if (sub === "prune")
    checkOptions(1, {
      "--dir": "value",
      "--older-than": "value",
      "--keep": "value",
      "--yes": "switch",
    });
  else if (sub === undefined || sub === "list" || sub === "usage" || sub.startsWith("--"))
    checkOptions(sub === "list" || sub === "usage" ? 1 : 0, {
      "--dir": "value",
      ...(sub !== "usage" && { "--open": "switch" }),
      ...(argv.includes("--open") && { "--json": "switch" }),
    });
  const dir: string = flag("--dir") ?? configuredDir();
  if (sub === "prune") {
    const older = flag("--older-than");
    const keep = flag("--keep");
    if (older === undefined && keep === undefined)
      throw new Error("prune needs --older-than <age> or --keep <n>");
    const apply = argv.includes("--yes");
    const r = pruneSessions(dir, {
      ...(older !== undefined && { olderThanDays: parseAge(older) }),
      ...(keep !== undefined && { keep: keep.trim() ? Number(keep) : Number.NaN }),
      apply,
    });
    if (r.removed.length === 0) {
      console.log(`nothing to prune in ${dir}/ (${r.kept} sessions kept)`);
    } else {
      for (const line of sessionRows(r.removed)) console.log(`  ${line}`);
      const mb = (r.bytes / 1024 / 1024).toFixed(1);
      console.log(
        apply
          ? `deleted ${r.removed.length} sessions (${mb} MB) from ${dir}/; ${r.kept} kept`
          : `would delete ${r.removed.length} sessions (${mb} MB) from ${dir}/; ${r.kept} kept. Add --yes to delete.`,
      );
    }
  } else if (sub !== "usage" && argv.includes("--open")) {
    const priceFor = prices();
    // 几个工作树各有自己的会话目录:缺省看全部项目,明写的目录只看那一个。
    const open = openSessions(
      flag("--dir") === undefined ? await usageDirectories(dir) : [dir],
      priceFor && { priceFor },
    );
    if (argv.includes("--json")) console.log(JSON.stringify(open, null, 2));
    else if (!open.length) console.log("No session is open.");
    else {
      console.log(`${open.length} open session${open.length === 1 ? "" : "s"}`);
      for (const line of openSessionRows(open, process.stdout.columns || 120, homePath))
        console.log(line);
    }
  } else if (sub === "usage") {
    const priceFor = prices();
    // 明写的目录只读那一个;缺省的会话目录按项目分开,读全部项目。
    const report = await scanUsage(
      flag("--dir") === undefined ? await usageDirectories(dir) : [dir],
      { priceFor: (model) => priceFor?.(model) },
    );
    const width = Math.min(process.stdout.columns || 100, 120);
    if (report)
      for (const line of usageText(report, width).split("\n"))
        console.log(wrapTextWithAnsi(line, width).join("\n"));
  } else if (sub === undefined || sub === "list" || sub.startsWith("--")) {
    const list = listSessions(dir);
    if (list.length === 0) {
      console.log(`no sessions in ${dir}/`);
      const hint = legacySessionsHint(dir);
      if (hint) console.log(hint);
    } else {
      console.log(`${list.length} sessions in ${dir}/ (newest first)`);
      for (const line of sessionRows(list, 120)) console.log(`  ${line}`);
      // --resume 按名字找的是缺省的会话目录;用 --dir 列出的别的目录要给出文件路径。
      console.log(
        flag("--dir") === undefined
          ? "resume one with: clarook --resume NAME (the first column; a unique prefix works)"
          : `resume one with: clarook --resume ${dir}/NAME.jsonl (NAME is the first column)`,
      );
    }
  } else {
    throw new Error(`unknown sessions command "${sub}"\n${USAGE_SESSIONS}`);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exit(2);
}
