// TUI 入口只解析参数并启动会话控制器;资源与切换不再散落在全局闭包中。

import { errorMessage } from "../src/providers/errors.js";
import { bootstrap, DEFAULT_CONFIG_PATH, parseCommonArgs, USAGE } from "./bootstrap.js";
import { extensionOptionsHelp, resolveExtensionArgs } from "./extension-options.js";
import { importExtensionModules, type LoadedExtensionModule } from "./extensions.js";
import { applyKeybindings, resolveKeybindings } from "./keybindings.js";
import { themeSources } from "./packages.js";
import {
  applyTheme,
  queryTerminalBackground,
  resolveTheme,
  setTerminalLook,
  terminalLook,
} from "./theme.js";
import { startTuiSession } from "./tui-session.js";
import { ProcessTerminal, setCapabilityOverrides } from "./ui/index.js";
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
const updateCheck = new AbortController();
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
  updateCheck.abort();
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
  updateCheck.abort();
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
const crash = (kind: string) => (error: unknown) => {
  updateCheck.abort();
  exitCode = 70;
  const detail = `${kind}: ${detailOf(error)}`;
  if (fatalDetail) {
    emergency(detail);
    return;
  }
  fatalDetail = detail;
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
for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)
  process.on(signal, () => {
    // 前台编辑器与宿主同属终端进程组。Ctrl+C 先由接管终端的编辑器处理。
    if (interrupted || (signal === "SIGINT" && controller?.app().editingExternally)) return;
    interrupted = true;
    exitCode = code;
    updateCheck.abort();
    if (controller) void controller.close().then(exit, emergency);
  });
try {
  let args = parseCommonArgs(process.argv.slice(2), { deferUnknown: true });
  if (args.help && !args.extensions.length) {
    console.log(USAGE);
    process.exit(0);
  }
  const boot = bootstrap();
  let preparedExtensions: readonly LoadedExtensionModule[] | undefined;
  const explicit = args;
  args = boot.resolve(args);
  if (!args.offline) boot.refreshCatalog();
  if (args.help) {
    preparedExtensions = await importExtensionModules(args.extensions, process.cwd());
    args = resolveExtensionArgs(
      process.argv.slice(2),
      boot.resolve,
      process.cwd(),
      preparedExtensions,
    );
    if (args.help) {
      console.log(`${USAGE}${extensionOptionsHelp(preparedExtensions)}`);
      process.exit(0);
    }
  }
  if (boot.configCreated) console.log(`config template created: ${DEFAULT_CONFIG_PATH}`);
  if (args.worktree !== undefined) {
    const opened = await openWorktree(
      process.cwd(),
      args.worktree === true ? undefined : args.worktree,
      args,
    );
    if (!opened.ok) {
      console.error(opened.message);
      process.exit(2);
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
  if (interrupted) {
    await controller.close();
    exit();
  } else if ((args.checkUpdates ?? true) && !args.offline) {
    void checkForUpdate({ signal: updateCheck.signal }).then((release) => {
      if (release && !updateCheck.signal.aborted)
        controller
          ?.app()
          .note(
            `Update available · ${release.current} → ${release.latest}\nExit Clarook, then run:\n${UPDATE_COMMAND}\n/settings checkUpdates to configure · /help update for instructions`,
          );
    });
  }
} catch (error) {
  console.error(errorMessage(error));
  await finishWorktree();
  process.exit(2);
}
