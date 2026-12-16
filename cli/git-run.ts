// 启动 git 的唯一入口。只在用户的命令要求、仓库根本身受信、根上的 .git 是真实目录时运行。
// 受信项目已经能运行扩展代码,下面的参数不是安全边界:作用是不写索引、不跑钩子、不挂起、不联网,
// 让屏幕上的补丁是 git 自己的输出,而不是外部 diff 工具或转换器的文本。仓库的过滤器照常运行(LFS 一类定义了内容是什么)。
// 证据与实验见 docs/architecture.html 第二十代小节。
import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import { errorMessage } from "../src/providers/errors.js";
import { type ProjectTrustChoice, projectTrustDecision } from "./project-trust.js";
import { findGitRoot } from "./prompt.js";
import type { DiffLine } from "./tools/diff.js";
import { DEFAULT_BYTES } from "./tools/truncate.js";

/** 每条 git 命令的时限与标准输出上限。 */
export const GIT_TIMEOUT_MS = 30_000;
export const GIT_MAX_OUTPUT = 8 * 1024 * 1024;
/** 未跟踪文件由本进程读;一页读入的正文合计不超过这么多,其余只列路径。 */
export const UNTRACKED_TOTAL_BYTES = 2 * 1024 * 1024;

export type GitAccess = { ok: true; root: string } | { ok: false; message: string };

/** 门槛,不启动任何进程:找仓库根(纯文件系统)、看根本身受不受信、看根上的 .git 是不是真实目录。 */
export function gitAccess(cwd: string, choice: ProjectTrustChoice | undefined): GitAccess {
  const root = findGitRoot(cwd);
  if (!root) return { ok: false, message: `No git repository: no .git in ${cwd} or above it.` };
  let trusted = false;
  try {
    trusted = projectTrustDecision(root, choice) === "trust";
  } catch {
    // 读不到许可表或目录:按未受信处理。
  }
  if (!trusted)
    return {
      ok: false,
      message: `Git runs only in trusted projects. ${root} is not trusted. Start Clarook in ${root} with --trust, or set projectTrust to always.${resolve(cwd) !== root ? " Trusting a subfolder does not cover the repository's own configuration." : ""}`,
    };
  const dotGit = join(root, ".git");
  if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory())
    return {
      ok: false,
      message: `${dotGit} is not a folder (a linked worktree or submodule checkout has a .git file). Git runs here only in a main checkout for now.`,
    };
  return { ok: true, root };
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** 按 PATH 顺序找 git 的绝对路径;跳过空条目、相对条目和落在仓库里的条目。 */
export function findGit(root: string, path: string | undefined): string | undefined {
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    // 用原路径比较。
  }
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      const real = realpathSync(file);
      if (inside(realRoot, real) || inside(realRoot, realpathSync(dir))) continue;
      if (!statSync(real).isFile()) continue;
      accessSync(real, constants.X_OK);
      return file;
    } catch {
      // 这一项没有可用的 git。
    }
  }
  return undefined;
}

/** 命令行 -c 的优先级高于仓库与 includeIf 引入的配置。 */
const GIT_CONFIG = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "safe.bareRepository=explicit",
  "log.showSignature=false",
  "core.quotePath=false",
];

/** 钉住仓库、关掉会改变输出或写文件的路径;子命令接在后面。 */
function gitArgs(root: string, args: readonly string[]): string[] {
  return [
    "--no-pager",
    "--no-optional-locks",
    "-C",
    root,
    `--git-dir=${join(root, ".git")}`,
    `--work-tree=${root}`,
    ...GIT_CONFIG.flatMap((setting) => ["-c", setting]),
    ...args,
  ];
}

/** 继承用户环境,去掉全部 GIT_* (它们能改用哪个仓库、哪个索引),再设三项。 */
function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

/** 运行一个 git 子命令时交给 spawn 的形状;测试注入它来数进程。 */
export type GitSpawn = (file: string, args: string[], options: SpawnOptions) => ChildProcess;
export type GitRunOptions = {
  spawn?: GitSpawn;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBytes?: number;
};
export type GitResult = { ok: true; stdout: Buffer } | { ok: false; message: string };

/** stdin 关闭;超时或输出超限时杀掉整个进程组并说明。 */
export function runGit(
  root: string,
  args: readonly string[],
  opts: GitRunOptions = {},
): Promise<GitResult> {
  const env = opts.env ?? process.env;
  const git = findGit(root, env.PATH);
  const sub = args[0] ?? "";
  if (!git)
    return Promise.resolve({
      ok: false,
      message:
        "git was not found on PATH (relative entries and entries inside the project are skipped).",
    });
  const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? GIT_MAX_OUTPUT;
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = (opts.spawn ?? nodeSpawn)(git, gitArgs(root, args), {
        cwd: root,
        env: gitEnv(env),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      done({ ok: false, message: `git could not start: ${errorMessage(error)}` });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let finished = false;
    const finish = (result: GitResult) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(result);
    };
    const kill = () => {
      try {
        if (child.pid !== undefined && process.platform !== "win32")
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      kill();
      finish({
        ok: false,
        message: `git ${sub} did not finish within ${timeoutMs / 1000} s and was stopped.`,
      });
    }, timeoutMs);
    child.stdout?.on("data", (data: Buffer) => {
      size += data.length;
      if (size > maxBytes) {
        kill();
        finish({
          ok: false,
          message: `git ${sub} printed more than ${maxBytes / 1024 / 1024} MiB; stopped reading. Run it in a shell to see all of it.`,
        });
        return;
      }
      chunks.push(data);
    });
    child.stderr?.on("data", (data: Buffer) => {
      if (stderr.length < 4096) stderr += data.toString("utf8");
    });
    child.on("error", (error) =>
      finish({ ok: false, message: `git could not start: ${errorMessage(error)}` }),
    );
    child.on("close", (code) =>
      finish(
        code === 0
          ? { ok: true, stdout: Buffer.concat(chunks) }
          : {
              ok: false,
              message: `git ${sub} failed (exit ${code}): ${stderr.trim().split("\n")[0] ?? ""}`,
            },
      ),
    );
  });
}

// ---------- 工作树 ----------

export type TreeFile = {
  /** 相对仓库根。 */
  path: string;
  /** git 的状态字母(M、A、D、R…);未跟踪文件是 ?。 */
  status: string;
  added: number;
  removed: number;
  /** 改动段;二进制、过大或只改了权限时没有,note 说明原因。 */
  hunks?: DiffLine[][];
  note?: string;
};

export type WorkingTree = { staged: TreeFile[]; unstaged: TreeFile[]; untracked: TreeFile[] };

const DIFF = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--submodule=short",
  "--ignore-submodules=dirty",
  "-M",
];

/** name-status -z:状态与路径交替;改名与复制多一个旧路径,取新路径。 */
function nameStatus(out: Buffer): { status: string; path: string }[] {
  const parts = out.toString("utf8").split("\0");
  const entries: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const status = parts[i] as string;
    if (!status) break;
    const twoPaths = status.startsWith("R") || status.startsWith("C");
    const path = parts[i + (twoPaths ? 2 : 1)] as string;
    entries.push({ status: status.slice(0, 1), path });
    i += twoPaths ? 3 : 2;
  }
  return entries;
}

/** 一个文件的补丁段 → 改动段;超过单文件上限或是二进制时只给说明。 */
function patchFile(section: string, entry: { status: string; path: string }): TreeFile {
  const file: TreeFile = { ...entry, added: 0, removed: 0 };
  const lines = section.split("\n");
  if (lines.some((line) => /^Binary files .* differ$/.test(line) || line === "GIT binary patch"))
    return { ...file, note: "Content not shown: binary file." };
  if (Buffer.byteLength(section) > DEFAULT_BYTES)
    return { ...file, note: `Content not shown: over ${DEFAULT_BYTES / 1024} KiB.` };
  const hunks: DiffLine[][] = [];
  for (const line of lines) {
    if (line.startsWith("@@")) hunks.push([]);
    const hunk = hunks.at(-1);
    if (!hunk || line.startsWith("@@")) continue;
    const kind = line[0];
    if (kind === "+" || kind === "-" || kind === " ") {
      hunk.push({ kind, text: line.slice(1) });
      if (kind === "+") file.added++;
      if (kind === "-") file.removed++;
    }
  }
  if (!hunks.length) {
    const sub = lines.filter(
      (line) => line.startsWith("Submodule ") || line.includes("Subproject"),
    );
    return {
      ...file,
      note: sub.length ? sub.join("; ") : "No content change (mode or rename only).",
    };
  }
  return { ...file, hunks };
}

/** 补丁按 diff --git 切段;与 name-status 同序,对不上时只列名字。 */
function patchFiles(names: { status: string; path: string }[], patch: Buffer): TreeFile[] {
  const sections = patch
    .toString("utf8")
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith("diff --git "));
  if (sections.length !== names.length)
    return names.map((entry) => ({
      ...entry,
      added: 0,
      removed: 0,
      note: "Content not shown: the patch could not be matched to this file.",
    }));
  return names.map((entry, i) => patchFile(sections[i] as string, entry));
}

/** 未跟踪文件由本进程读,不经 git diff --no-index(那条路径会运行仓库的过滤器)。 */
function untrackedFiles(root: string, paths: string[]): TreeFile[] {
  let budget = UNTRACKED_TOTAL_BYTES;
  return paths.map((path) => {
    const file: TreeFile = { path, status: "?", added: 0, removed: 0 };
    const full = join(root, path);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return { ...file, note: "Symbolic link; not followed." };
      if (!st.isFile())
        return { ...file, note: "Not a regular file (a nested repository or directory)." };
      if (st.size > DEFAULT_BYTES)
        return { ...file, note: `Content not shown: over ${DEFAULT_BYTES / 1024} KiB.` };
      if (st.size > budget)
        return {
          ...file,
          note: `Content not shown: this page already shows ${UNTRACKED_TOTAL_BYTES / 1024 / 1024} MiB of untracked files.`,
        };
      const bytes = readFileSync(full);
      if (bytes.subarray(0, 8192).includes(0))
        return { ...file, note: "Content not shown: binary file." };
      budget -= bytes.length;
      const text = bytes.toString("utf8").replace(/\n$/, "");
      const lines: DiffLine[] = text ? text.split("\n").map((t) => ({ kind: "+", text: t })) : [];
      return {
        ...file,
        added: lines.length,
        ...(lines.length ? { hunks: [lines] } : { note: "Empty file." }),
      };
    } catch (error) {
      return { ...file, note: `Cannot read it: ${errorMessage(error)}` };
    }
  });
}

/** 已暂存(索引对 HEAD)、未暂存(工作树对索引)、未跟踪。调用方先过 gitAccess。 */
export async function workingTree(
  root: string,
  opts: GitRunOptions = {},
): Promise<{ ok: true; tree: WorkingTree } | { ok: false; message: string }> {
  const run = (args: string[]) => runGit(root, args, opts);
  const where = await run(["rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  if (!where.ok) return where;
  const [top, dir] = where.stdout.toString("utf8").trim().split("\n");
  const real = (path: string | undefined) => {
    try {
      return path === undefined ? undefined : realpathSync(path);
    } catch {
      return undefined;
    }
  };
  if (real(top) !== real(root) || real(dir) !== real(join(root, ".git")))
    return { ok: false, message: `git reports a different repository (${top}); nothing is shown.` };
  const section = async (cached: boolean) => {
    const flag = cached ? ["--cached"] : [];
    const names = await run(["diff", ...flag, "--name-status", "-z", ...DIFF]);
    if (!names.ok) return names;
    const entries = nameStatus(names.stdout);
    if (!entries.length) return { ok: true as const, files: [] };
    const patch = await run(["diff", ...flag, "-U2", ...DIFF]);
    if (!patch.ok) return patch;
    return { ok: true as const, files: patchFiles(entries, patch.stdout) };
  };
  const staged = await section(true);
  if (!staged.ok) return staged;
  const unstaged = await section(false);
  if (!unstaged.ok) return unstaged;
  const others = await run(["ls-files", "-z", "--others", "--exclude-standard"]);
  if (!others.ok) return others;
  const paths = others.stdout.toString("utf8").split("\0").filter(Boolean);
  return {
    ok: true,
    tree: {
      staged: staged.files,
      unstaged: unstaged.files,
      untracked: untrackedFiles(root, paths),
    },
  };
}
