// TUI 入口只解析参数并启动会话控制器;资源与切换不再散落在全局闭包中。

import { resolve } from "node:path";
import { errorMessage } from "../src/providers/errors.js";
import { bootstrap, defaultConfigPath, parseCommonArgs, sessionsDir, USAGE } from "./bootstrap.js";
import { crashNotice, recordCrash, takeUnnotifiedCrash } from "./crash-log.js";
import { resolveStartupArgs } from "./extension-options.js";
import { applyKeybindings, resolveKeybindings } from "./keybindings.js";
import { themeSources } from "./packages.js";
import { useProxyFromEnv } from "./proxy.js";
import {
  applyTheme,
  queryTerminalBackground,
  resolveTheme,
  setColorDepth,
  setTerminalLook,
  terminalLook,
} from "./theme.js";
import { startTuiSession } from "./tui-session.js";
import { getCapabilities, ProcessTerminal, setCapabilityOverrides } from "./ui/index.js";
import { checkForUpdate, UPDATE_COMMAND } from "./update-check.js";
import {
  closeWorktree,
  enterWorktree,
  openWorktree,
  type WorktreeRun,
  worktreeStartNote,
} from "./worktree.js";

let controller: Awaited<ReturnType<typeof startTuiSession>> | undefined;
let terminal: ProcessTerminal | undefined;
let exitCode = 0;
let fatalDetail: string | undefined;
let interrupted = false;
let summarized = false;
/** --worktree 建好或复用的工作树;退出时检查一次。 */
let worktree: WorktreeRun | undefined;
/** 开始退出时中止:还在建的工作树与更新检查。 */
const leaving = new AbortController();
const detailOf = (error: unknown) => (error as Error)?.stack ?? String(error);
/** 等排队中的终端输出写完再退出,最多 1 秒。Windows 的终端写入是异步的,直接退出会丢掉关鼠标与键盘协议的复位序列。 */
const flushOutput = () =>
  new Promise<void>((resolve) => {
    if (!process.stdout.writableLength && !process.stderr.writableLength) return resolve();
    const timer = setTimeout(resolve, 1000);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    process.stdout.write("", () => process.stderr.write("", done));
  });
const exit = () => {
  leaving.abort();
  // 退出行只打一次;界面已经失效时不让它挡住退出。
  if (!summarized) {
    summarized = true;
    try {
      const line = controller?.app().exitSummary();
      if (line) console.log(line);
    } catch {}
  }
  if (fatalDetail) {
    console.error(`\n${fatalDetail}`);
    if (controller) console.error(`session log: ${controller.file()}`);
  }
  void finishWorktree()
    .then(flushOutput)
    .then(() => process.exit(exitCode));
};
/** 退出时查工作树:没有改动就删,否则留着;结果一行打在退出摘要之后。 */
const finishWorktree = async () => {
  const run = worktree;
  worktree = undefined;
  if (!run) return;
  try {
    console.log(await closeWorktree(run));
  } catch (error) {
    console.error(`Worktree kept: ${run.dir} on branch ${run.branch} (${errorMessage(error)})`);
  }
};
const emergency = (error: unknown) => {
  leaving.abort();
  const errors = [`Shutdown failed: ${detailOf(error)}`];
  const attempt = (label: string, action: () => void) => {
    try {
      action();
    } catch (error) {
      errors.push(`${label}: ${detailOf(error)}`);
    }
  };
  attempt("Cancellation failed", () => controller?.app().agent.interrupt());
  attempt("Input saving failed", () => controller?.app().flushInputs());
  attempt("Interface cleanup failed", () => controller?.app().stop());
  // 引擎或保存代码已经失效时,直接恢复终端模式,不再依赖一次 UI 渲染。
  attempt("Terminal modes could not be restored", () =>
    terminal?.write(
      "\x1b[?2026l\x1b[?2031l\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l\x1b[0m\x1b[?25h",
    ),
  );
  attempt("Terminal input could not be restored", () => terminal?.stop());
  console.error(
    `\n${errors.join("\n")}\nExternal work may continue. Missing results remain unknown.`,
  );
  exit();
};
/** 当前会话文件;界面没起来或已经失效时是 undefined。 */
const sessionFile = () => {
  try {
    return controller?.file();
  } catch {
    return undefined;
  }
};
/** 照 pi:崩溃与终端丢失记进 crashes.json,下次启动界面时说一次。每次运行只记第一条原因。 */
const recordExit = (kind: "crash" | "terminal_lost", error: unknown) =>
  recordCrash({ kind, error, sessionFile: sessionFile() });
const crash = (kind: string) => (error: unknown) => {
  leaving.abort();
  exitCode = 70;
  const detail = `${kind}: ${detailOf(error)}`;
  if (fatalDetail) {
    emergency(detail);
    return;
  }
  fatalDetail = detail;
  if (!interrupted) recordExit("crash", error);
  if (!controller) {
    emergency("Session initialization did not complete.");
    return;
  }
  try {
    void controller.close(detail).then(exit, emergency);
  } catch (error) {
    emergency(error);
  }
};
process.on("uncaughtException", crash("uncaught exception"));
process.on("unhandledRejection", crash("unhandled promise rejection"));
/** 信号与终端失效共用的优雅关闭:会话收尾、扩展收到 session_shutdown,再退出。 */
const shutdown = (code: number) => {
  if (interrupted) return;
  interrupted = true;
  exitCode = code;
  leaving.abort();
  if (controller) void controller.close().then(exit, emergency);
};
// 关终端窗口发 SIGHUP;Windows 关控制台窗口时 Node 也以 SIGHUP 通知(照 pi,走同一条优雅关闭)。
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const)
  process.on(signal, () => {
    // 前台编辑器与宿主同属终端进程组。Ctrl+C 先由接管终端的编辑器处理。
    if (signal === "SIGINT" && controller?.app().editingExternally) return;
    // pi 只在终端读写报错时记;关窗口与 kill -HUP 常常在报错之前就退完了,所以 SIGHUP 也记。
    if (signal === "SIGHUP" && !interrupted && !fatalDetail) recordExit("terminal_lost", "SIGHUP");
    shutdown(code);
  });
/**
 * 终端没了(EIO:挂断后的读写;EPIPE:读端已关,Windows 上控制台宿主退出就是这样;ENOTTY:终端被收回)。
 * 这些错误出现在标准流上,没有监听就成了未捕获异常。照 pi:当作终端丢失,走优雅关闭并以 129 退出,
 * 收尾最多等 5 秒;之后的写入失败不再抛。
 */
const DEAD_TERMINAL = new Set(["EIO", "EPIPE", "ENOTCONN", "ENOTTY"]);
let terminalLost = false;
const terminalGone = (reason: unknown) => {
  if (terminalLost) return;
  terminalLost = true;
  // 已经在关(信号、崩溃)时照 pi 不另记,记录留给第一个原因。
  if (!interrupted && !fatalDetail) recordExit("terminal_lost", reason);
  // 输入流结束后可能没有别的句柄撑着事件循环:收尾没走完就自然退出时也要是 129。
  process.exitCode = 129;
  setTimeout(() => process.exit(129), 5000).unref();
  shutdown(129);
};
for (const stream of [process.stdin, process.stdout, process.stderr])
  stream.on("error", (error: NodeJS.ErrnoException) => {
    if (DEAD_TERMINAL.has(error.code ?? "")) terminalGone(error);
    else crash("terminal stream error")(error);
  });
// 伪终端的主端一关,输入先读到 EOF,SIGHUP 与读写错误常常都来不及出现(实测三种关法都是这样)。
// 界面只在终端上运行,原始模式下 Ctrl+D 是一个字节,所以输入结束只能是终端没了。
process.stdin.on("end", () => terminalGone("terminal input closed"));
/**
 * 命令行上交给界面的事:--name 起名,--resume 不带文件时打开会话选择器,
 * 其余文字作为第一条消息(同一次性模式)。文字先放进输入框:界面还在准备时它留在那里,不会丢。
 */
async function startupActions(args: ReturnType<typeof parseCommonArgs>): Promise<void> {
  if (!controller) return;
  // 恢复的会话先以只读视图打开,准备完成后换成新视图;准备期间改输入框会让切换放弃,所以等它换完。
  // 准备失败或被取消时不起名、不发送,文字留在输入框里作为草稿。
  const ready = await controller.ready;
  const app = interrupted ? undefined : controller.app();
  if (!app) return;
  if (!ready) {
    // 准备没完成时参数可能还是第一遍解析的:有没认出的选项时,文字里混着旗标的值,不放草稿。
    const kept = controller.args();
    if (!kept.unknownDeferred && kept.rest.length) app.setDraft(kept.rest.join(" "));
    return;
  }
  // 选择器等用户、第一条消息等整轮跑完:都不挡住启动,出错写进对话流。
  const report = (error: unknown) => controller?.app().note(errorMessage(error));
  if (args.name !== undefined) await app.command(`/session name ${args.name}`).catch(report);
  if (args.resumePicker) void app.command("/session resume").catch(report);
  // 文字取会话准备好之后的那份:启动时的第一遍解析不认识扩展旗标,旗标的值会混在里面。
  const rest = controller.args().rest;
  if (!args.resumePicker && rest.length) {
    const text = rest.join(" ");
    app.setDraft(text);
    void app.submit(text, { asText: true }).catch(report);
  }
}
try {
  let args = parseCommonArgs(process.argv.slice(2), { deferUnknown: true });
  if (args.help && !args.extensions.length) {
    console.log(USAGE);
    process.exit(0);
  }
  await useProxyFromEnv();
  const launchCwd = process.cwd();
  const boot = bootstrap();
  const explicit = args;
  const startup = await resolveStartupArgs(process.argv.slice(2), args, boot);
  args = startup.args;
  const { preparedExtensions } = startup;
  if (startup.help) {
    console.log(startup.help);
    process.exit(0);
  }
  if (boot.configCreated) console.log(`config template created: ${defaultConfigPath()}`);
  if (args.worktree !== undefined) {
    const opened = await openWorktree(
      process.cwd(),
      args.worktree === true ? undefined : args.worktree,
      args,
      { signal: leaving.signal },
    );
    if (!opened.ok) {
      console.error(opened.message);
      process.exit(interrupted ? exitCode : 2);
    }
    worktree = opened.run;
    enterWorktree(worktree);
    // 项目设置层按新的工作目录重新解析;许可经映射仍按主检出查。
    args = boot.resolve(explicit);
  }
  // 色板与按键在画出第一行之前定下;配置有错时在进入界面前报错。
  try {
    // 先问终端的底色:主题按它选深浅两组里的一组,并核对每个颜色的对比度。问不到就看环境变量。
    setTerminalLook(terminalLook(await queryTerminalBackground()));
    applyTheme(
      resolveTheme(
        args.theme ?? "eagle",
        themeSources(boot.config.packages, undefined, process.cwd(), args),
      ),
    );
    applyKeybindings(resolveKeybindings(boot.config.keybindings));
    // auto 按环境探测;其余三种覆盖探测结果。
    if (args.inlineImages && args.inlineImages !== "auto")
      setCapabilityOverrides({ images: args.inlineImages === "off" ? null : args.inlineImages });
    // 终端不认 24 位色(探测结果)时,颜色画成最近的 256 色序号。
    setColorDepth(getCapabilities().trueColor);
  } catch (error) {
    console.error(errorMessage(error));
    await finishWorktree();
    process.exit(2);
  }
  controller = await startTuiSession({
    boot,
    args,
    argv: process.argv.slice(2),
    ...(preparedExtensions && { preparedExtensions }),
    terminal: () => {
      terminal = new ProcessTerminal();
      return terminal;
    },
    onExit: exit,
    ...(worktree && { worktree }),
  });
  if (worktree) controller.app().note(worktreeStartNote(worktree));
  // 上次崩溃或终端丢失:说一次,标为已提示。只有界面显示,once 与 RPC 不读这份记录。
  const lastExit = interrupted ? undefined : takeUnnotifiedCrash();
  if (lastExit) {
    const sessions = resolve(launchCwd, sessionsDir(boot.config, launchCwd));
    controller.app().note(crashNotice(lastExit, controller.file(), sessions));
  }
  for (const line of boot.notices ?? []) controller.app().note(line);
  if (interrupted) {
    await controller.close();
    exit();
  } else {
    void startupActions(args).catch((error) => controller?.app().note(errorMessage(error)));
    if ((args.checkUpdates ?? true) && !args.offline) {
      void checkForUpdate({ signal: leaving.signal }).then((release) => {
        if (release && !leaving.signal.aborted)
          controller
            ?.app()
            .note(
              `Update available · ${release.current} → ${release.latest}\nExit Clarook, then run:\n${UPDATE_COMMAND}\n/settings checkUpdates to configure · /help update for instructions`,
            );
      });
    }
  }
} catch (error) {
  console.error(errorMessage(error));
  await finishWorktree();
  process.exit(2);
}
