// bash 与 powershell 工具:Windows 找 Git Bash 或 PowerShell,打断杀进程树。两者共用同一套执行、捕获与截断。
// 截断策略可换:默认保尾,自定义策略经 createBashTool 注入。
// 每条命令从构造目录开始;cd 只影响本条命令,不从输出恢复运行状态。
import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { Socket } from "node:net";
import { constants as osConstants, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { Type } from "@sinclair/typebox";
import type { ToolOutput } from "../../src/exchange.js";
import { textResult } from "../../src/tool-result.js";
import type { ToolContext } from "../../src/tools.js";
import { defineTool, described, ToolOutcomeUnknownError } from "../../src/tools.js";
import {
  type GroupMembers,
  stillGroup,
  survivingGroup,
  trackProcessGroup,
} from "../background-processes.js";
import { stopProcessTree } from "../process-tree.js";
import { DEFAULT_BYTES, foldRepeats, keepTail, type TruncationPolicy } from "./truncate.js";

/** 缺省超时与模型可见的输出尾部预算。完整原文流式写入 Recording。 */
export const DEFAULT_TIMEOUT_S = 120;
const PREVIEW_BYTES = DEFAULT_BYTES;
const PROGRAM_BYTES = 1024 * 1024;
/** 执行中部分输出的最小间隔:输出再密也只按这个节奏交出当前尾部。 */
const UPDATE_THROTTLE_MS = 100;
/** shell 退出后输出管道静默多久就返回;与 pi 的 EXIT_STDIO_GRACE_MS 相同。 */
const EXIT_IDLE_MS = 100;
/** 调用返回后替后台进程读并丢弃的输出上限;满了收起管道,它的下一次写失败。 */
const DRAIN_CAP_BYTES = 64 * 1024 * 1024;
/** 调用返回时还有后台进程占着输出管道:模型据此知道它在跑、输出不再读。 */
const BACKGROUND_RUNNING =
  "A background process started by this command is still running. Its output after this point is not read, and its next write after Clarook exits will stop it. To keep it running and keep its output, redirect it to a file";
export const BACKGROUND_NOTE = `[${BACKGROUND_RUNNING}, for example: cmd > out.log 2>&1 &]`;
/** 结果正文末尾按需加上后台进程的说明。 */
const withBackgroundNote = (text: string, r: RunResult, note = BACKGROUND_NOTE) =>
  r.background ? `${text}\n${note}` : text;

/** 有人观察才准备部分输出;没有 onUpdate 时 run 不做任何额外工作。 */
const partialOutput = (ctx: ToolContext) =>
  ctx.onUpdate && {
    onUpdate: (text: string) => ctx.onUpdate?.(textResult(text)),
  };

/** 用户命令从显式目录开始,不读取或改变模型工具实例的工作目录。 */
export async function executeUserShell(
  command: string,
  cwd: string,
  ctx: ToolContext,
  onPreview?: (text: string) => void,
  truncate: TruncationPolicy = keepTail(),
): Promise<{ content: string; isError: boolean; status: string }> {
  const shell = localBash();
  if (!shell) throw new Error("bash not found. Install Git for Windows or set CLAROOK_SHELL.");
  const result = await run(bashLaunch(shell), command, ctx.signal, {
    cwd,
    timeoutMs: DEFAULT_TIMEOUT_S * 1000,
    truncate,
    ...(onPreview && { onPreview }),
    ...(ctx.output && { output: ctx.output }),
  });
  const status = `Exit code: ${result.exitCode}`;
  return {
    content: withBackgroundNote(`${result.output || "(no output)"}\n[${status}]`, result),
    isError: result.exitCode !== 0,
    status,
  };
}

/** 描述里的上限照实际的策略写;没有标明上限的自定义策略照旧写缺省值。 */
const keepsLast = ({ maxBytes = DEFAULT_BYTES }: TruncationPolicy) =>
  `Long output keeps the last ${Number((maxBytes / 1024).toFixed(1))} KiB.`;

/** 超时后模型的下一步:改 timeout 参数。实测它会去改 shell 的 timeout 包装,而那超不过这里的上限。 */
const TIMEOUT_HINT = "; to allow more time, rerun with a larger timeout parameter";

export function createBashTool(
  opts: {
    truncate?: TruncationPolicy;
    defaultTimeoutS?: number;
    /** 每次调用的工作目录;缺省构造时的进程目录。 */
    cwd?: string;
    /** grep 与 glob 工具同时提供时为 true;描述据此指向搜索工具或 bash 自带的搜索命令。 */
    search?: boolean;
  } = {},
) {
  const truncate = opts.truncate ?? keepTail();
  const defaultTimeout = opts.defaultTimeoutS ?? DEFAULT_TIMEOUT_S;
  const cwd = opts.cwd ?? process.cwd();
  return defineTool({
    name: "bash",
    outputSchema: SHELL_OUTPUT_SCHEMA,
    ...described({
      core:
        "Run a bash command; returns stdout and stderr combined. Each call already starts in the working directory, so do not prefix commands with cd; a cd inside a command lasts for that call only. " +
        `Default timeout ${defaultTimeout} s. Set the timeout parameter for a command that may run longer; a shell timeout wrapper cannot extend it. ` +
        keepsLast(truncate),
      // 描述只提当前确实提供的工具:搜索工具缺省不开,开了才指向 grep 与 glob。
      guidance: opts.search
        ? "Read files with the read tool and search with the grep and glob tools instead of cat, grep or find; use bash for builds, tests, git and other commands. " +
          "Quote paths that contain spaces."
        : "Read files with the read tool instead of cat, head or sed; use its offset and limit for a line range.",
      rules: opts.search
        ? "NEVER use bash to read or search files (cat, head, grep, find, ls); use read, grep and glob."
        : "NEVER use bash to read files (cat, head, sed); use read. Search with rg, grep or find in bash.",
    }),
    parameters: Type.Object({
      command: Type.String(),
      timeout: Type.Optional(
        Type.Number({
          description: "seconds; 0 = unlimited",
        }),
      ),
    }),
    async execute(args, ctx) {
      const shell = localBash();
      if (!shell) {
        throw new Error(
          "bash not found. Options: 1. install Git for Windows; 2. set CLAROOK_SHELL to a bash executable.",
        );
      }
      const timeoutS = args.timeout ?? defaultTimeout;
      const recording = ctx.output;
      const startedAt = performance.now();
      const r = await run(bashLaunch(shell), args.command, ctx.signal, {
        timeoutMs: timeoutS > 0 ? timeoutS * 1000 : 0,
        cwd,
        truncate,
        timeoutHint: TIMEOUT_HINT,
        ...(recording && { output: recording }),
        ...partialOutput(ctx),
      });
      return shellResult(r, startedAt);
    },
  });
}

function shellResult(r: RunResult, startedAt: number, note?: string) {
  return {
    ...textResult(
      withBackgroundNote(
        r.exitCode !== 0
          ? `${r.output}\ncommand exited with code ${r.exitCode}${r.signal ? ` (${r.signal})` : ""}`
          : r.output || "(no output)",
        r,
        note,
      ),
    ),
    ...(r.exitCode !== 0 && { isError: true }),
    structuredContent: {
      ...r.program,
      exit_code: r.exitCode,
      wall_time_seconds: Math.round((performance.now() - startedAt) / 100) / 10,
    },
  };
}

const SHELL_OUTPUT_SCHEMA = Type.Object({
  output: Type.String({ description: "Combined stdout and stderr, at most 1 MiB." }),
  truncated: Type.Boolean(),
  full_output_path: Type.Optional(Type.String()),
  exit_code: Type.Number(),
  wall_time_seconds: Type.Number(),
});

/** 一次启动:可执行文件,加上放在命令文本之前的参数。 */
type Launch = { file: string; args: string[] };
const bashLaunch = (file: string): Launch => ({ file, args: ["-c"] });

const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];
/** Windows PowerShell 缺省按系统代码页输出;先改成 UTF-8,否则非 ASCII 字符到这边是乱码。 */
const UTF8_OUTPUT_PREFIX =
  "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";

/** 探测所需的环境。测试注入,缺省读本机。 */
export type ShellProbe = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (path: string) => boolean;
  /** 在 PATH 里找可执行文件,按 where.exe 的顺序返回存在的全部结果。 */
  onPath: (name: string) => string[];
  /** `git var GIT_SHELL_PATH` 的输出(Git 2.47 起);问不到返回 undefined。 */
  gitShell: (git: string) => string | undefined;
};

/** Windows 上 where.exe 按 PATH 顺序列出的结果(不核对文件在不在);找不到或超时是空表。 */
export const whereOnPath = (program: string): string[] =>
  (spawnSync("where.exe", [program], { encoding: "utf8", timeout: 5000 }).stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

const localProbe = (): ShellProbe => ({
  platform: process.platform,
  env: process.env,
  exists: existsSync,
  onPath: (name) => whereOnPath(name).filter((line) => existsSync(line)),
  gitShell: (git) => {
    const result = spawnSync(git, ["var", "GIT_SHELL_PATH"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    return result.status === 0 ? result.stdout.trim() : undefined;
  },
});

/**
 * 找 PowerShell:PATH 上的 pwsh.exe、安装目录里的 PowerShell 7、PATH 上的 powershell.exe、系统自带的 Windows PowerShell。
 * 只在原生 Windows 上可用;其他系统上 bash 已经覆盖同样的用途。
 */
export function findPowerShell(probe: ShellProbe = localProbe()): string {
  if (probe.env.CLAROOK_POWERSHELL) return probe.env.CLAROOK_POWERSHELL;
  if (probe.platform !== "win32")
    throw new Error("The powershell tool is only available on Windows.");
  const installed = (root: string | undefined, ...rest: string[]) => {
    const path = root ? win32.join(root, ...rest) : undefined;
    return path && probe.exists(path) ? path : undefined;
  };
  const found =
    probe.onPath("pwsh.exe")[0] ??
    installed(probe.env.ProgramFiles, "PowerShell", "7", "pwsh.exe") ??
    probe.onPath("powershell.exe")[0] ??
    installed(probe.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!found)
    throw new Error(
      "No PowerShell executable found. Install PowerShell or add powershell.exe or pwsh.exe to PATH.",
    );
  return found;
}

/** 这台机器能不能提供 powershell 工具。 */
export function powerShellAvailable(): boolean {
  return process.platform === "win32" || Boolean(process.env.CLAROOK_POWERSHELL);
}

export function createPowerShellTool(
  opts: { truncate?: TruncationPolicy; defaultTimeoutS?: number; cwd?: string } = {},
) {
  const truncate = opts.truncate ?? keepTail();
  const defaultTimeout = opts.defaultTimeoutS ?? DEFAULT_TIMEOUT_S;
  const cwd = opts.cwd ?? process.cwd();
  return defineTool({
    name: "powershell",
    outputSchema: SHELL_OUTPUT_SCHEMA,
    ...described({
      core:
        "Run a PowerShell command; returns stdout and stderr combined. Each call starts a new PowerShell process in the configured working directory, " +
        "without the user profile; variables and location changes apply only to that call. " +
        `Default timeout ${defaultTimeout} s. Set the timeout parameter for a command that may run longer; a shell timeout wrapper cannot extend it. ` +
        keepsLast(truncate),
      guidance:
        "Read files with the read tool; use powershell to search and for builds, tests, git and Windows-native commands. " +
        "Quote paths that contain spaces. The exit code is 0 when the last statement succeeded and 1 otherwise; end the command with exit $LASTEXITCODE to keep a native program's own code.",
      rules:
        "NEVER use powershell to read or search files (Get-Content, Select-String, Get-ChildItem); use read, grep and glob.",
    }),
    parameters: Type.Object({
      command: Type.String({ description: "PowerShell command to run" }),
      timeout: Type.Optional(
        Type.Number({
          description: "seconds; 0 = unlimited",
        }),
      ),
    }),
    async execute(args, ctx) {
      const file = findPowerShell();
      const timeoutS = args.timeout ?? defaultTimeout;
      const recording = ctx.output;
      const startedAt = performance.now();
      const r = await run(
        { file, args: POWERSHELL_ARGS },
        `${UTF8_OUTPUT_PREFIX}${args.command}`,
        ctx.signal,
        {
          timeoutMs: timeoutS > 0 ? timeoutS * 1000 : 0,
          cwd,
          truncate,
          timeoutHint: TIMEOUT_HINT,
          ...(recording && { output: recording }),
          ...partialOutput(ctx),
        },
      );
      // 例子是 bash 的写法,这里不带。
      return shellResult(r, startedAt, `[${BACKGROUND_RUNNING}.]`);
    },
  });
}

function applyTruncation(
  output: string,
  truncate: TruncationPolicy,
  capture: {
    path: string | undefined;
    omitted: boolean;
    bytes: number;
    missingFrom: number | undefined;
    exitCode: number;
    /** 全文临时文件写不了的原因。 */
    error?: string;
    /** 内存里留的是开头的窗口。 */
    head?: boolean;
  },
): string {
  // 先按原文截取窗口,范围说明的行号与字节数才对得上全文文件;再折叠窗口里的连续重复,只缩小给模型看的文字。
  const t = truncate(output);
  const shown = foldRepeats(t.text).trimEnd();
  if (!t.truncated && !capture.omitted && capture.missingFrom === undefined) return shown;
  // 仅截断展示;无 Recording 的直接调用只在需要时写临时原文。写不了时与采集途中失败一样,说明原因而不报错。
  let fullPath = capture.path;
  let error = capture.error;
  if (!fullPath && error === undefined) {
    try {
      fullPath = join(mkdtempSync(join(tmpdir(), "kernel-bash-")), "output.txt");
      writeFileSync(fullPath, output, "utf8");
    } catch (cause) {
      fullPath = undefined;
      error = (cause as Error).message;
    }
  }
  const range = capture.omitted
    ? `showing ${capture.head ? "first" : "last"} ${Buffer.byteLength(t.text, "utf8")} of ${capture.bytes} captured bytes`
    : t.truncated
      ? (t.note ?? "output truncated")
      : "output shown in full";
  const location = !fullPath
    ? `The full output could not be saved: ${error}. To see more, rerun the command with its output narrowed or redirected to a file.`
    : capture.missingFrom === undefined
      ? `Full output: ${fullPath}`
      : `Recording incomplete from byte ${capture.missingFrom}; available prefix: ${fullPath}`;
  // 截断时说明下一步:带这句话时,下一步更常去查全文而不是重跑命令(观察数据,见架构文档第十七代)。路径留在末尾。
  const next =
    fullPath && (t.truncated || capture.omitted)
      ? "To see the rest, search the full output or read part of it instead of rerunning the command. "
      : "";
  return `${shown}\n[${range}. ${capture.exitCode === 0 ? "Exit code: 0. " : ""}${next}${location}]`;
}

/**
 * WSL 的启动器:%SystemRoot%\System32(或 Sysnative)\bash.exe,以及 WindowsApps 下的同名别名。
 * 它们把命令交给 Linux 子系统,Windows 的环境变量与路径都不过去;PATH 里它们通常排在用户装的 Git 之前。
 */
function isWslLauncher(path: string, env: NodeJS.ProcessEnv): boolean {
  const normalized = win32.normalize(path).toLowerCase();
  if (normalized.split("\\").includes("windowsapps")) return true;
  const root = env.SystemRoot ?? "C:\\Windows";
  return ["System32", "Sysnative"].some(
    (dir) => normalized === win32.join(root, dir, "bash.exe").toLowerCase(),
  );
}

/** Git for Windows 报告的 POSIX shell 是 <根>\usr\bin\sh.exe。 */
const GIT_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

/**
 * 找 bash,顺序照 pi 的 getShellConfig(utils/shell.ts):CLAROOK_SHELL;非 Windows 用 PATH 上的 bash;
 * Windows 上先看 Program Files 与 Program Files (x86) 里的 Git Bash,再问 PATH 上的 git.exe 自己装在哪
 * (`git var GIT_SHELL_PATH`,任何安装目录都对),最后才在 PATH 上找 bash.exe,并跳过 WSL 启动器。
 * 取 <根>\bin\bash.exe 而不是 git 报告的 sh.exe:前者设好 MSYSTEM 与 PATH,ls 之类才找得到。
 */
export function findBash(probe: ShellProbe): string | null {
  if (probe.env.CLAROOK_SHELL) return probe.env.CLAROOK_SHELL;
  if (probe.platform !== "win32") return "bash";
  for (const root of [probe.env.ProgramFiles, probe.env["ProgramFiles(x86)"]]) {
    const path = root && win32.join(root, "Git", "bin", "bash.exe");
    if (path && probe.exists(path)) return path;
  }
  const git = probe.onPath("git.exe")[0];
  const reported = git && probe.gitShell(git);
  if (reported) {
    const shell = win32.normalize(reported);
    if (shell.toLowerCase().endsWith(`\\${GIT_SHELL_SUFFIX}`)) {
      const bash = win32.join(shell.slice(0, -GIT_SHELL_SUFFIX.length), "bin", "bash.exe");
      if (probe.exists(bash)) return bash;
    }
  }
  return probe.onPath("bash.exe").find((path) => !isWslLauncher(path, probe.env)) ?? null;
}

/**
 * Windows 上的查找要同步起 where.exe 与 git(上百毫秒),结果记下来,直到那个文件不在了再找;
 * 找不到不记。CLAROOK_SHELL 与非 Windows 每次直接取,不缓存。
 */
export function bashLookup(probe: () => ShellProbe = localProbe): () => string | null {
  let found: string | undefined;
  return () => {
    const local = probe();
    if (local.env.CLAROOK_SHELL || local.platform !== "win32") return findBash(local);
    if (!found || !local.exists(found)) found = findBash(local) ?? undefined;
    return found ?? null;
  };
}

const localBash = bashLookup();

type RunResult = {
  output: string;
  exitCode: number;
  /** shell 被信号终止时的信号名;此时 exitCode 按 shell 惯例为 128 + 信号号。 */
  signal?: string;
  /** 返回时 close 没来:后台进程还占着输出管道,之后的输出读了丢弃。 */
  background?: true;
  program: { output: string; truncated: boolean; full_output_path?: string };
};

/** 被信号终止的进程没有退出码;按 shell 惯例报 128 + 信号号(SIGTERM 为 143,SIGKILL 为 137)。 */
function exitStatus(
  code: number | null,
  signal: NodeJS.Signals | null,
): { exitCode: number; signal?: string } {
  if (code !== null) return { exitCode: code };
  if (signal) return { exitCode: 128 + (osConstants.signals[signal] ?? 0), signal };
  return { exitCode: -1 };
}

function run(
  launch: Launch,
  command: string,
  signal: AbortSignal,
  limits: {
    timeoutMs: number;
    cwd: string;
    truncate: TruncationPolicy;
    output?: ToolOutput;
    onPreview?: (text: string) => void;
    /** 与 onPreview 同一份尾部文本,但按 UPDATE_THROTTLE_MS 节流;结束时不补发,最终结果另行返回。 */
    onUpdate?: (text: string) => void;
    /** 超时说明后附给模型的下一步;用户自己的 shell 命令不带。 */
    timeoutHint?: string;
  },
): Promise<RunResult> {
  if (signal.aborted) return Promise.reject(new Error("command interrupted before starting"));
  // 照 pi:目录被删或移走时 spawn 报 ENOENT 并带着 shell 的名字,看起来像没装 bash。
  if (!existsSync(limits.cwd))
    return Promise.reject(
      new Error(`Working directory does not exist: ${limits.cwd}. The command did not run.`),
    );
  return new Promise((resolvePromise, rejectPromise) => {
    // POSIX 下 detached 开进程组,打断时整组杀掉;Windows 用 taskkill /T 杀进程树。
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(launch.file, [...launch.args, command], {
        cwd: limits.cwd,
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      // 系统限制一个参数的长度(Linux 128 KiB,Windows 整行约 32 KiB):多半是把文件内容写进了命令。
      const tooLong = ["E2BIG", "ENAMETOOLONG"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      );
      rejectPromise(
        tooLong
          ? new Error(
              `The command did not run: at ${Math.ceil(Buffer.byteLength(command) / 1024)} KiB it is longer than the system allows. Save long content with the write tool, then run a short command that uses the file.`,
            )
          : error,
      );
      return;
    }
    // 没有人在另一端输入:关掉 stdin,等输入的命令立刻读到 EOF,不挂到超时。
    child.stdin.end();
    let tail = Buffer.alloc(0);
    // 保头的策略(编辑后的检查)另留开头的一个窗口:只留结尾时,第一条错误不在给模型的文字里。
    const keepsHead = limits.truncate.side === "head";
    // 上限比缺省大时窗口跟着放大;更小时不缩,超出上限的部分仍按行说明范围。
    const window = Math.max(PREVIEW_BYTES, limits.truncate.maxBytes ?? 0);
    let head = Buffer.alloc(0);
    let bytes = 0;
    let omitted = false;
    let outputPath: string | undefined;
    let outputFd: number | undefined;
    /** 全文临时文件写不了的原因;此后只采集尾部,命令照常跑完。 */
    let fullOutputError: string | undefined;
    let captureError: Error | undefined;
    let aborted = false;
    let timedOut = false;
    let killed = false;
    let killError: Error | undefined;
    let updateTimer: NodeJS.Timeout | undefined;
    let lastUpdateAt = 0;
    /** shell 退出后的静默计时;到时按 shell 的退出码返回。 */
    let idleTimer: NodeJS.Timeout | undefined;
    let finished = false;
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => shellExit && finish(shellExit, true), EXIT_IDLE_MS);
    };
    // shell 本身先退出、而它启动的后台进程还占着输出管道时,超时报告要说清这一点。
    let shellExit: { exitCode: number; signal?: string; afterMs: number } | undefined;
    const startedAt = Date.now();

    // 实时文本可以不含尾部尚未收齐的 UTF-8 字符;原始捕获始终先收到完整字节。
    const tailText = () => {
      let start = 0;
      while (start < tail.length && ((tail[start] as number) & 0xc0) === 0x80) start++;
      return new TextDecoder().decode(tail.subarray(start), { stream: true });
    };
    const emitUpdate = () => {
      updateTimer = undefined;
      lastUpdateAt = Date.now();
      try {
        limits.onUpdate?.(tailText());
      } catch {
        // 部分输出只是通知;接收方出错不能变成命令的捕获失败。
      }
    };

    const formatOutput = (exitCode: number) => {
      let start = 0;
      while (start < tail.length && ((tail[start] as number) & 0xc0) === 0x80) start++;
      const fromHead = keepsHead && omitted;
      const raw = fromHead
        ? new TextDecoder().decode(head, { stream: true })
        : tail.subarray(start).toString("utf8");
      let shown = raw;
      try {
        shown = applyTruncation(raw, limits.truncate, {
          path: limits.output?.path ?? outputPath,
          omitted,
          ...(fromHead && { head: true }),
          bytes,
          missingFrom: limits.output?.ref.missingFrom,
          exitCode,
          ...(fullOutputError !== undefined && { error: fullOutputError }),
        });
      } catch (error) {
        if (!killed) throw error;
        // 展示策略或临时落盘失败也不能阻止取消完成。
        shown += `\n[Output preview failed: ${(error as Error).message}]`;
      }
      return shown;
    };

    /** shell 退出那一刻组里剩下的进程。 */
    let survivors: GroupMembers;
    const killTree = () => {
      if (killed) return;
      killed = true;
      let stopDetail: string | undefined;
      try {
        // shell 退出之后组号可能已经空出来、分给了别人:认得出留下的那些进程才停。
        if (!shellExit || stillGroup(child.pid as number, survivors))
          stopProcessTree(child, process.platform !== "win32");
        else
          stopDetail =
            "nothing was stopped, because none of the processes left in the command's group could be identified; processes it started may still be running";
      } catch (error) {
        stopDetail = (error as Error).message;
      }
      // 后代可能脱离进程组并继续持管道;停止请求后结束本地等待。
      // 未核实全部后代退出,统一报告 unknown,只保留此前收到的输出。
      const reason = aborted
        ? "command interrupted"
        : timedOut
          ? shellExit
            ? `the shell exited with code ${shellExit.exitCode}${shellExit.signal ? ` (${shellExit.signal})` : ""} after ${(shellExit.afterMs / 1000).toFixed(1)} s, but background processes it started kept the output open until the ${limits.timeoutMs / 1000} s timeout`
            : `command did not finish within ${limits.timeoutMs / 1000} s${limits.timeoutHint ?? ""}`
          : (captureError?.message ?? "command stop requested");
      cleanup();
      child.stdout.removeListener("data", onData);
      child.stderr.removeListener("data", onData);
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      killError = new ToolOutcomeUnknownError(
        `${reason}; ${stopDetail ?? "stop requested; local wait ended; descendant termination not verified"}. Output so far:\n${formatOutput(-1)}`,
      );
      rejectPromise(killError);
    };
    const onData = (d: Buffer) => {
      if (killed || captureError) return;
      try {
        limits.output?.write(d);
        if (keepsHead && head.length < window) head = Buffer.concat([head, d]).subarray(0, window);
        const combined = Buffer.concat([tail, d]);
        if (!limits.output && fullOutputError === undefined) {
          try {
            if (outputFd !== undefined) writeFileSync(outputFd, d);
            else if (combined.length > window) {
              outputPath = join(mkdtempSync(join(tmpdir(), "kernel-bash-")), "output.txt");
              outputFd = openSync(outputPath, "w");
              writeFileSync(outputFd, combined);
            }
          } catch (error) {
            // 照 pi(1.6.1):临时目录不可写或满时只放弃全文文件,尾部照收。写了一半的文件会被当成全文,不给出它的路径。
            fullOutputError = (error as Error).message;
            try {
              if (outputFd !== undefined) closeSync(outputFd);
              if (outputPath) rmSync(dirname(outputPath), { recursive: true, force: true });
            } catch {}
            outputFd = undefined;
            outputPath = undefined;
          }
        }
        omitted ||= combined.length > window;
        tail = combined.subarray(Math.max(0, combined.length - window));
        bytes += d.length;
        if (shellExit) armIdle();
        limits.onPreview?.(tailText());
        if (limits.onUpdate && !updateTimer) {
          const delay = UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
          if (delay <= 0) emitUpdate();
          else updateTimer = setTimeout(emitUpdate, delay);
        }
      } catch (error) {
        captureError = new Error(
          `command output could not be captured: ${(error as Error).message}`,
        );
        killTree();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const onAbort = () => {
      aborted = true;
      killTree();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const timer =
      limits.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            killTree();
          }, limits.timeoutMs)
        : undefined;

    const cleanup = () => {
      signal.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
      if (updateTimer) clearTimeout(updateTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (outputFd !== undefined) {
        try {
          closeSync(outputFd);
        } catch (error) {
          captureError ??= new Error(
            `command output could not be closed: ${(error as Error).message}`,
          );
        }
        outputFd = undefined;
      }
    };
    // 管道留给后台进程:读到的输出计数后丢弃,它的写照常成功;丢满上限收起管道,回到 pi 的做法。
    // 管道与子进程 unref,不拖住本进程退出;之后的流错误只吞掉,不能变成未处理的 error 事件。
    const drainAfterReturn = () => {
      let drained = 0;
      const discard = (d: Buffer) => {
        drained += d.length;
        if (drained < DRAIN_CAP_BYTES) return;
        child.stdout.destroy();
        child.stderr.destroy();
      };
      for (const stream of [child.stdout, child.stderr] as Socket[]) {
        stream.on("data", discard);
        stream.on("error", () => {});
        stream.unref();
      }
    };
    child.on("error", (err) => {
      cleanup();
      rejectPromise(err);
    });
    // 照 pi(utils/child-process.ts waitForChildProcess):shell 退出后不等管道关闭,等输出静默 EXIT_IDLE_MS;
    // 每来一块输出重新计时,还在写的后台进程不会被截掉尾部。静默到时正常返回,后台进程继续跑。
    child.on("exit", (code, sig) => {
      shellExit = { ...exitStatus(code, sig), afterMs: Date.now() - startedAt };
      if (child.pid !== undefined) survivors = survivingGroup(child.pid);
      armIdle();
    });
    child.on("close", (code, sig) => finish(exitStatus(code, sig), false));
    /** 静默计时到时 close 还没来,说明后代进程占着管道。 */
    const finish = (
      { exitCode, signal: exitSignal }: { exitCode: number; signal?: string },
      background: boolean,
    ) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (killError) return;
      child.stdout.removeListener("data", onData);
      child.stderr.removeListener("data", onData);
      if (background && !captureError) drainAfterReturn();
      else {
        child.stdout.destroy();
        child.stderr.destroy();
      }
      child.unref();
      // 这次调用到此为止;组里还有活着的,就是命令留在后台的进程。
      if (child.pid !== undefined) trackProcessGroup(child.pid, command, startedAt, survivors);
      if (captureError) return rejectPromise(captureError);
      try {
        const path = limits.output?.path ?? outputPath;
        let programText = tail.toString("utf8");
        let truncated = omitted;
        if (path) {
          // 只读取本工具已经捕获的原输出;单次程序值与pi一样最多1MiB。
          const fd = openSync(path, "r");
          try {
            const buffer = Buffer.alloc(Math.min(bytes, PROGRAM_BYTES) + 1);
            const length = readSync(fd, buffer, 0, buffer.length, 0);
            truncated = length > PROGRAM_BYTES || bytes > length;
            programText = new TextDecoder().decode(
              buffer.subarray(0, Math.min(length, PROGRAM_BYTES)),
              { stream: truncated },
            );
          } finally {
            closeSync(fd);
          }
        }
        resolvePromise({
          output: formatOutput(exitCode),
          exitCode,
          ...(exitSignal && { signal: exitSignal }),
          ...(background && { background: true as const }),
          program: {
            output: programText,
            truncated,
            ...(truncated && path ? { full_output_path: path } : {}),
          },
        });
      } catch (error) {
        rejectPromise(error);
      }
    };
  });
}
