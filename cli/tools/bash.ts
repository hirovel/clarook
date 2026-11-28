// bash 与 powershell 工具:Windows 找 Git Bash 或 PowerShell,打断杀进程树。两者共用同一套执行、捕获与截断。
// 截断策略可换:默认保尾,自定义策略经 createBashTool 注入。
// 每条命令从构造目录开始;cd 只影响本条命令,不从输出恢复运行状态。
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { Type } from "@sinclair/typebox";
import type { ToolOutput } from "../../src/exchange.js";
import { textResult } from "../../src/tool-result.js";
import type { ToolContext } from "../../src/tools.js";
import { defineTool, described, ToolOutcomeUnknownError } from "../../src/tools.js";
import { stopProcessTree } from "../process-tree.js";
import { keepTail, type TruncationPolicy } from "./truncate.js";

/** 缺省超时与模型可见的输出尾部预算。完整原文流式写入 Recording。 */
export const DEFAULT_TIMEOUT_S = 120;
const PREVIEW_BYTES = 50 * 1024;
const PROGRAM_BYTES = 1024 * 1024;
/** 执行中部分输出的最小间隔:输出再密也只按这个节奏交出当前尾部。 */
const UPDATE_THROTTLE_MS = 100;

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
): Promise<{ content: string; isError: boolean; status: string }> {
  const shell = findBash();
  if (!shell) throw new Error("bash not found. Install Git for Windows or set CLAROOK_SHELL.");
  const truncate = keepTail();
  const result = await run(bashLaunch(shell), command, ctx.signal, {
    cwd,
    timeoutMs: DEFAULT_TIMEOUT_S * 1000,
    truncate,
    ...(onPreview && { onPreview }),
    ...(ctx.output && { output: ctx.output }),
  });
  const status = `Exit code: ${result.exitCode}`;
  return {
    content: `${result.output || "(no output)"}\n[${status}]`,
    isError: result.exitCode !== 0,
    status,
  };
}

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
        "Run a bash command; returns stdout and stderr combined. Each call starts in the configured working directory; " +
        "cd applies only to that call. Use cd and the command together to work in another directory. " +
        `Default timeout ${defaultTimeout} s. Set the timeout parameter for a command that may run longer; a shell timeout wrapper cannot extend it. ` +
        "Long results show the last 50 KiB and a path to the complete captured output; output size does not stop the command.",
      // 描述只提当前确实提供的工具:搜索工具缺省不开,开了才指向 grep 与 glob。
      guidance: opts.search
        ? "Read files with the read tool and search with the grep and glob tools instead of cat, grep or find; use bash for builds, tests, git and other commands. " +
          "Quote paths that contain spaces."
        : "Read files with the read tool instead of cat or sed; use bash to search (rg, grep, find) and for builds, tests, git and other commands. " +
          "Quote paths that contain spaces.",
      rules: opts.search
        ? "NEVER use bash to read or search files (cat, head, grep, find, ls); use read, grep and glob."
        : "NEVER use bash to read files (cat, head, sed); use read. Search with rg, grep or find in bash.",
    }),
    parameters: Type.Object({
      command: Type.String({ description: "bash command to run" }),
      timeout: Type.Optional(
        Type.Number({
          description: `timeout in seconds, default ${defaultTimeout}; 0 = unlimited`,
        }),
      ),
    }),
    async execute(args, ctx) {
      const shell = findBash();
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

function shellResult(r: RunResult, startedAt: number) {
  return {
    ...textResult(
      r.exitCode !== 0
        ? `${r.output}\ncommand exited with code ${r.exitCode}${r.signal ? ` (${r.signal})` : ""}`
        : r.output || "(no output)",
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
export type PowerShellProbe = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (path: string) => boolean;
  /** 在 PATH 里找可执行文件,找不到返回 undefined。 */
  onPath: (name: string) => string | undefined;
};

const localProbe = (): PowerShellProbe => ({
  platform: process.platform,
  env: process.env,
  exists: existsSync,
  onPath: (name) => {
    const where = spawnSync("where.exe", [name], { encoding: "utf8", timeout: 5000 });
    const found = where.stdout?.split(/\r?\n/)[0]?.trim();
    return found && existsSync(found) ? found : undefined;
  },
});

/**
 * 找 PowerShell:PATH 上的 pwsh.exe、安装目录里的 PowerShell 7、PATH 上的 powershell.exe、系统自带的 Windows PowerShell。
 * 只在原生 Windows 上可用;其他系统上 bash 已经覆盖同样的用途。
 */
export function findPowerShell(probe: PowerShellProbe = localProbe()): string {
  if (probe.env.CLAROOK_POWERSHELL) return probe.env.CLAROOK_POWERSHELL;
  if (probe.platform !== "win32")
    throw new Error("The powershell tool is only available on Windows.");
  const installed = (root: string | undefined, ...rest: string[]) => {
    const path = root ? win32.join(root, ...rest) : undefined;
    return path && probe.exists(path) ? path : undefined;
  };
  const found =
    probe.onPath("pwsh.exe") ??
    installed(probe.env.ProgramFiles, "PowerShell", "7", "pwsh.exe") ??
    probe.onPath("powershell.exe") ??
    installed(probe.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!found)
    throw new Error(
      "No PowerShell executable found. Install PowerShell or add powershell.exe or pwsh.exe to PATH.",
    );
  return found;
}

/** 这台机器能不能提供 powershell 工具。 */
export function powerShellAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return process.platform === "win32" || Boolean(env.CLAROOK_POWERSHELL);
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
        "Long results show the last 50 KiB and a path to the complete captured output; output size does not stop the command.",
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
          description: `timeout in seconds, default ${defaultTimeout}; 0 = unlimited`,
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
      return shellResult(r, startedAt);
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
  },
): string {
  const t = truncate(output);
  if (!t.truncated && !capture.omitted && capture.missingFrom === undefined)
    return t.text.trimEnd();
  // 仅截断展示;无 Recording 的直接调用只在需要时写临时原文。
  const fullPath = capture.path ?? join(mkdtempSync(join(tmpdir(), "kernel-bash-")), "output.txt");
  if (!capture.path) writeFileSync(fullPath, output, "utf8");
  const range = capture.omitted
    ? `showing last ${Buffer.byteLength(t.text, "utf8")} of ${capture.bytes} captured bytes`
    : t.truncated
      ? (t.note ?? "output truncated")
      : "output shown in full";
  const location =
    capture.missingFrom === undefined
      ? `Full output: ${fullPath}`
      : `Recording incomplete from byte ${capture.missingFrom}; available prefix: ${fullPath}`;
  return `${t.text.trimEnd()}\n[${range}. ${capture.exitCode === 0 ? "Exit code: 0. " : ""}${location}]`;
}

function findBash(): string | null {
  if (process.env.CLAROOK_SHELL) return process.env.CLAROOK_SHELL;
  if (process.platform !== "win32") return "bash";
  const gitBash = join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "bin", "bash.exe");
  if (existsSync(gitBash)) return gitBash;
  const where = spawnSync("where.exe", ["bash.exe"], { encoding: "utf8" });
  const found = where.stdout?.split(/\r?\n/)[0]?.trim();
  return found || null;
}

type RunResult = {
  output: string;
  exitCode: number;
  /** shell 被信号终止时的信号名;此时 exitCode 按 shell 惯例为 128 + 信号号。 */
  signal?: string;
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
  return new Promise((resolvePromise, rejectPromise) => {
    // POSIX 下 detached 开进程组,打断时整组杀掉;Windows 用 taskkill /T 杀进程树。
    const child = spawn(launch.file, [...launch.args, command], {
      cwd: limits.cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    // 没有人在另一端输入:关掉 stdin,等输入的命令立刻读到 EOF,不挂到超时。
    child.stdin.end();
    let tail = Buffer.alloc(0);
    let bytes = 0;
    let omitted = false;
    let outputPath: string | undefined;
    let outputFd: number | undefined;
    let captureError: Error | undefined;
    let aborted = false;
    let timedOut = false;
    let killed = false;
    let killError: Error | undefined;
    let updateTimer: NodeJS.Timeout | undefined;
    let lastUpdateAt = 0;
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
      const raw = tail.subarray(start).toString("utf8");
      let shown = raw;
      try {
        shown = applyTruncation(raw, limits.truncate, {
          path: limits.output?.path ?? outputPath,
          omitted,
          bytes,
          missingFrom: limits.output?.ref.missingFrom,
          exitCode,
        });
      } catch (error) {
        if (!killed) throw error;
        // 展示策略或临时落盘失败也不能阻止取消完成。
        shown += `\n[Output preview failed: ${(error as Error).message}]`;
      }
      return shown;
    };

    const killTree = () => {
      if (killed) return;
      killed = true;
      let stopDetail: string | undefined;
      try {
        stopProcessTree(child, process.platform !== "win32");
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
        const combined = Buffer.concat([tail, d]);
        if (!limits.output) {
          if (outputFd !== undefined) writeFileSync(outputFd, d);
          else if (combined.length > PREVIEW_BYTES) {
            outputPath = join(mkdtempSync(join(tmpdir(), "kernel-bash-")), "output.txt");
            outputFd = openSync(outputPath, "w");
            writeFileSync(outputFd, combined);
          }
        }
        omitted ||= combined.length > PREVIEW_BYTES;
        tail = combined.subarray(Math.max(0, combined.length - PREVIEW_BYTES));
        bytes += d.length;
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
    child.on("error", (err) => {
      cleanup();
      rejectPromise(err);
    });
    child.on("exit", (code, sig) => {
      shellExit = { ...exitStatus(code, sig), afterMs: Date.now() - startedAt };
    });
    child.on("close", (code, sig) => {
      cleanup();
      if (killError) return;
      if (captureError) return rejectPromise(captureError);
      const { exitCode, signal: exitSignal } = exitStatus(code, sig);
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
          program: {
            output: programText,
            truncated,
            ...(truncated && path ? { full_output_path: path } : {}),
          },
        });
      } catch (error) {
        rejectPromise(error);
      }
    });
  });
}
