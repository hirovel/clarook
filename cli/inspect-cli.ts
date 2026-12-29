// `clarook inspect`:在另一个终端里打开检视器,跟着一场正在进行(或已结束)的会话。
// 只读:不拿会话的锁,不连供应商。回复要等写进日志才看得到,逐字输出不在日志里。

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { isConversationRequest } from "../src/events.js";
import { isFileLocked } from "../src/file-lock.js";
import { errorMessage } from "../src/providers/errors.js";
import { toolDefinitionsForRequest } from "../src/tool-definitions.js";
import { setupAppearance } from "./appearance.js";
import { bootstrap, latestSession, parseCommonArgs, sessionsDir } from "./bootstrap.js";
import { RequestInspector } from "./inspector.js";
import { collectRequests } from "./inspector-requests.js";
import { pressed } from "./keybindings.js";
import { FollowedSession } from "./session-follow.js";
import { readRequestRecording } from "./session-records.js";
import { legacySessionsHint, resolveSessionFile } from "./sessions.js";
import { plainDisplayText } from "./tui-format.js";
import { isKeyRelease, ProcessTerminal, RESTORE_SCREEN, TuiAltScreen } from "./ui/index.js";

const USAGE_INSPECT = `Usage
  clarook inspect [FILE] [--dir D]   watch a session from another terminal, read-only

  FILE is a session file or a unique prefix of its name; without it, the newest session of this directory.
  A reply appears once it is complete. The session is not changed and no request is sent.`;

/** 看文件有没有变长的间隔。 */
const POLL_MS = 500;

function parse(argv: readonly string[]): { file?: string; dir?: string } {
  let file: string | undefined;
  let dir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i] as string;
    if (word === "--dir") {
      dir = argv[++i];
      if (!dir) throw new Error("--dir requires a value");
    } else if (word.startsWith("-") || file !== undefined)
      throw new Error(
        `${word.startsWith("-") ? "unknown option" : "unexpected argument"} ${word}\n${USAGE_INSPECT}`,
      );
    else file = word;
  }
  return { ...(file !== undefined && { file }), ...(dir !== undefined && { dir }) };
}

function locate(options: { file?: string; dir?: string }, dir: string): string {
  if (options.file !== undefined) {
    const file = resolveSessionFile(options.file, dir);
    if (!existsSync(file)) throw new Error(`session file not found: ${plainDisplayText(file)}`);
    return resolve(file);
  }
  const latest = latestSession(dir, process.cwd());
  if (latest) return latest;
  const hint = legacySessionsHint(dir);
  throw new Error(
    `No session of this directory has a message yet in ${dir}. Send one in the other terminal, or name a session file.${hint ? `\n${hint}` : ""}`,
  );
}

async function run(argv: readonly string[]): Promise<void> {
  const options = parse(argv);
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error(
      "clarook inspect draws a screen and needs a terminal. Use clarook replay FILE to print a session.",
    );
  const boot = bootstrap();
  const file = locate(options, options.dir ?? sessionsDir(boot.config));
  const session = new FollowedSession(file);
  session.refresh();
  await setupAppearance(boot, boot.resolve(parseCommonArgs([])));

  const terminal = new ProcessTerminal();
  const tui = new TuiAltScreen(terminal, false, { mouse: true });
  let open = isFileLocked(file);
  let problem: string | undefined;
  const source = (log: FollowedSession["main"], name: string) => ({
    name,
    events: log.events,
    recordingFor: (index: number, section?: Parameters<typeof readRequestRecording>[3]) =>
      readRequestRecording(log.file, log.events, index, section),
  });
  const inspector = new RequestInspector({
    events: () => session.main.events,
    sessions: () => [
      source(session.main, "main"),
      ...session.named.map(({ name, log }) => source(log, name)),
    ],
    childLogs: () => session.children.map((child) => child.events),
    // 这里没有当时的适配器:线路正文只看录制到的。
    providerFor: () => undefined,
    // 下一次请求会带哪些工具只有那边的进程知道:按最近一次对话请求带的算。
    tools: () => {
      const { events } = session.main;
      const last = collectRequests(events)
        .filter((rec) => isConversationRequest(rec.request))
        .at(-1);
      return [...((last && toolDefinitionsForRequest(events, last.index)) ?? [])];
    },
    priceFor: (model) => boot.settings.priceFor?.(model),
    rows: () => terminal.rows,
    readOnlyReason: () => "Read-only here · edit in the session's own terminal",
    place: () =>
      problem ??
      [...session.unreadable.values()].map((reason) => `Sub-session left out: ${reason}`).at(-1) ??
      `${open ? "Live session, read-only · updates after each reply" : "Closed session, read-only"} · Ctrl+C exits`,
    onClose: () => leave(0),
    requestRender: () => tui.requestRender(),
  });
  inspector.reset();

  let left = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  function leave(code: number, message?: string): void {
    if (left) return;
    left = true;
    clearInterval(timer);
    try {
      tui.stop();
    } catch {
      // 画不出来的内容在收尾时还会再抛一次。
      terminal.write(RESTORE_SCREEN);
      terminal.stop();
    }
    if (message) console.error(plainDisplayText(message));
    process.exitCode = code;
    process.stdin.pause();
  }
  // 出错或被信号结束时先还原终端:停在备用屏与原始模式里,那个终端就没法用了。
  process.on("uncaughtException", (error) => leave(1, errorMessage(error)));
  process.on("unhandledRejection", (error) => leave(1, errorMessage(error)));
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)
    process.on(signal, () => leave(code));

  tui.addInputListener((data) => {
    if (isKeyRelease(data)) return undefined;
    if (pressed(data, "app.quit")) {
      leave(0);
      return { consume: true };
    }
    return undefined;
  });
  tui.setLayoutRoot(inspector);
  tui.setFocus(inspector);
  tui.start();
  timer = setInterval(() => {
    const before = `${open}${problem}`;
    let changed = false;
    try {
      open = isFileLocked(file);
      changed = inspector.follow(() => session.refresh());
      problem = undefined;
    } catch (error) {
      // 出错前可能已经读进一部分(比如坏的是子会话):照样重画。
      problem = errorMessage(error);
      changed = true;
    }
    if (changed || before !== `${open}${problem}`) tui.requestRender();
  }, POLL_MS);
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) console.log(USAGE_INSPECT);
else
  await run(argv).catch((error) => {
    console.error(plainDisplayText(errorMessage(error)));
    process.exitCode = 2;
  });
