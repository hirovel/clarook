// 启动 git 的唯一入口。只在用户的命令要求、或模型的 shell 命令前后要对照改动时,仓库根本身受信、根上的 .git 是真实目录时运行。
// 受信项目已经能运行扩展代码,下面的参数不是安全边界:作用是不写索引、不跑钩子、不挂起、不联网,
// 让屏幕上的补丁是 git 自己的输出,而不是外部 diff 工具或转换器的文本。仓库的过滤器照常运行(LFS 一类定义了内容是什么)。
// 证据与实验见 docs/architecture.html 第二十代小节。
import { type ChildProcess, spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { errorMessage } from "../src/providers/errors.js";
import { gitdirLink, readSmall } from "./git-head.js";
import { stopProcessTree } from "./process-tree.js";
import { type ProjectTrustChoice, projectTrustDecision } from "./project-trust.js";
import { findGitRoot } from "./prompt.js";
import type { NumberedLine } from "./tools/diff.js";
import { inside, realPath } from "./tools/fs.js";
import { DEFAULT_BYTES } from "./tools/truncate.js";

/** 每条 git 命令的时限与标准输出上限。 */
export const GIT_TIMEOUT_MS = 30_000;
export const GIT_MAX_OUTPUT = 8 * 1024 * 1024;
/** 未跟踪文件由本进程读;一页读入的正文合计不超过这么多,其余只列路径。 */
export const UNTRACKED_TOTAL_BYTES = 2 * 1024 * 1024;

/** git 钉住的仓库:root 是工作树,gitDir 是它的 git 目录,main 是主检出(主检出里三者同根)。 */
export type GitRepo = { root: string; gitDir: string; main: string };
export type GitAccess = ({ ok: true } & GitRepo) | { ok: false; message: string };

/** 主检出:git 目录就是根下的 .git。 */
export const mainCheckout = (root: string): GitRepo => ({
  root,
  gitDir: join(root, ".git"),
  main: root,
});

/**
 * 链接工作树的 .git 文件 → 主检出。纯文件系统,不启动进程。条件全部成立才认:
 * gitdir 指向 MAIN/.git/worktrees/X(真实路径),那个目录的 commondir 解析回 MAIN/.git,
 * gitdir 文件指回这个工作树,MAIN/.git 是真实目录。子模块(.git/modules/X)与其余形状都拒绝并说明。
 */
export function linkedWorktree(root: string): GitRepo | { message: string } {
  const dotGit = join(root, ".git");
  const target = gitdirLink(readSmall(dotGit));
  if (!target)
    return { message: `${dotGit} is not a folder and not a readable gitdir link of up to 64 KiB.` };
  const gitDir = realPath(resolve(root, target));
  const parent = dirname(gitDir);
  const commonDir = dirname(parent);
  const main = dirname(commonDir);
  if (basename(parent) !== "worktrees" || basename(commonDir) !== ".git")
    return {
      message: `${dotGit} points to ${gitDir}, which is not inside a repository's .git/worktrees folder (a submodule checkout or another layout). Git runs here only in a main checkout or a linked worktree.`,
    };
  if (
    !lstatSync(commonDir, { throwIfNoEntry: false })?.isDirectory() ||
    !statSync(gitDir, { throwIfNoEntry: false })?.isDirectory()
  )
    return { message: `${commonDir} is not a folder; the linked worktree cannot be checked.` };
  const common = readSmall(join(gitDir, "commondir"))?.trim();
  if (!common || realPath(resolve(gitDir, common)) !== commonDir)
    return {
      message: `${join(gitDir, "commondir")} does not lead back to ${commonDir}; the link is not trusted.`,
    };
  const back = readSmall(join(gitDir, "gitdir"))?.trim();
  if (!back || realPath(dirname(resolve(gitDir, back))) !== realPath(root))
    return {
      message: `${join(gitDir, "gitdir")} does not point back to ${root}; the link is not trusted.`,
    };
  return { root, gitDir, main };
}

/**
 * 门槛,不启动任何进程:找仓库根(纯文件系统),根上的 .git 是真实目录时看根本身受不受信;
 * 是链接工作树时按 linkedWorktree 找到主检出,看主检出受不受信(只信工作树目录不够:配置与钩子在主检出的 .git 里)。
 */
export function gitAccess(cwd: string, choice: ProjectTrustChoice | undefined): GitAccess {
  const root = findGitRoot(cwd);
  if (!root) return { ok: false, message: `No git repository: no .git in ${cwd} or above it.` };
  const dotGit = join(root, ".git");
  const real = lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory();
  const repo = real ? mainCheckout(root) : linkedWorktree(root);
  if ("message" in repo) return { ok: false, message: repo.message };
  let trusted = false;
  try {
    trusted = projectTrustDecision(repo.main, choice) === "trust";
  } catch {
    // 读不到许可表或目录:按未受信处理。
  }
  if (!trusted)
    return {
      ok: false,
      message: real
        ? `Git runs only in trusted projects. ${root} is not trusted. ${resolve(cwd) === root ? "Use /trust, or start" : "Start"} Clarook in ${root} with --trust, or set projectTrust to always.${resolve(cwd) !== root ? " Trusting a subfolder does not cover the repository's own configuration." : ""}`
        : `Git runs only in trusted projects. ${root} is a linked worktree of ${repo.main}, which is not trusted. Start Clarook in ${repo.main} with --trust, or set projectTrust to always. Trusting the worktree folder does not cover the repository's own configuration.`,
    };
  return { ok: true, ...repo };
}

/** 按 PATH 顺序找 git 的绝对路径;跳过空条目、相对条目和落在工作树或主检出里的条目。 */
export function findGit(repo: GitRepo, path: string | undefined): string | undefined {
  const roots = [repo.root, repo.main].map((root) => {
    try {
      return realpathSync.native(root);
    } catch {
      return root;
    }
  });
  const within = (path: string) => roots.some((root) => inside(root, path));
  const name = process.platform === "win32" ? "git.exe" : "git";
  for (const dir of (path ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      const real = realpathSync.native(file);
      if (within(real) || within(realpathSync.native(dir))) continue;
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
  // Windows 上它解析成当前盘根下不存在的 \dev\null\钩子名,同样什么都不运行。
  "core.hooksPath=/dev/null",
  // git 2.54 起钩子还能写在配置里(hook.NAME.command),hooksPath 管不到;按事件关掉这些命令会触发的(2.55 起认)。
  "hook.post-checkout.enabled=false",
  "hook.post-index-change.enabled=false",
  "hook.reference-transaction.enabled=false",
  "safe.bareRepository=explicit",
  "log.showSignature=false",
  "core.quotePath=false",
];

/** 钉住仓库、关掉会改变输出或写文件的路径;子命令接在后面。 */
function gitArgs({ root, gitDir }: GitRepo, args: readonly string[], discover = false): string[] {
  return [
    "--no-pager",
    "--no-optional-locks",
    "-C",
    root,
    ...(discover ? [] : [`--git-dir=${gitDir}`, `--work-tree=${root}`]),
    // 路径按字面:改动文件所在目录名以 :( 或 :! 开头时,ls-tree 不把它当 pathspec 魔法。
    "--literal-pathspecs",
    ...GIT_CONFIG.flatMap((setting) => ["-c", setting]),
    ...args,
  ];
}

/** 继承用户环境,去掉全部 GIT_* (它们能改用哪个仓库、哪个索引),再设三项。 */
function gitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_"))),
    // 报错按英文认出原因那一行;只换界面文字的语言,不动字符集。
    LANGUAGE: "en",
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
  /** 中止时杀掉进程组,结果与超时同形。 */
  signal?: AbortSignal;
  /** 写进标准输入后关闭(成批的路径或对象名);不给时标准输入不打开。 */
  input?: string;
  /** 不指定 git 目录,让 git 自己找:只有这样它才按 safe.directory 核对仓库的属主。 */
  discover?: boolean;
};
export type GitResult = { ok: true; stdout: Buffer } | { ok: false; message: string };

/** stdin 不打开,或写完 input 就关闭;超时、输出超限或中止时杀掉整个进程组并说明。 */
export function runGit(
  repo: GitRepo,
  args: readonly string[],
  opts: GitRunOptions = {},
): Promise<GitResult> {
  const env = opts.env ?? process.env;
  const git = findGit(repo, env.PATH);
  const sub = args[0] ?? "";
  if (!git)
    return Promise.resolve({
      ok: false,
      message:
        "git was not found on PATH (relative entries and entries inside the project are skipped).",
    });
  const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? GIT_MAX_OUTPUT;
  const signal = opts.signal;
  if (signal?.aborted) return Promise.resolve(stoppedGit(sub));
  return new Promise((done) => {
    let child: ChildProcess;
    try {
      child = (opts.spawn ?? nodeSpawn)(git, gitArgs(repo, args, opts.discover), {
        cwd: repo.root,
        env: gitEnv(env),
        stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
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
      signal?.removeEventListener("abort", onAbort);
      process.off("exit", kill);
      done(result);
    };
    const kill = () => {
      try {
        // POSIX 下杀整个进程组,Windows 下用 taskkill 杀进程树:过滤器之类的子进程一起停。
        if (child.pid === undefined) child.kill("SIGKILL");
        else stopProcessTree(child, true);
      } catch {
        // 结果已按超时、超限或中止说明;停不掉的进程没有别处可报。
      }
    };
    const timer = setTimeout(() => {
      kill();
      finish({
        ok: false,
        message: `git ${sub} did not finish within ${timeoutMs / 1000} s and was stopped.`,
      });
    }, timeoutMs);
    const onAbort = () => {
      kill();
      finish(stoppedGit(sub));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // git 自成进程组,不随 Clarook 结束:没等它就退出(崩溃、第二个信号)时一起停。
    process.once("exit", kill);
    // git 没读完就退出时写会报 EPIPE:原因看它的退出码与报错。
    child.stdin?.on("error", () => {});
    child.stdin?.end(opts.input);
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
              message: `git ${sub} failed (exit ${code}): ${gitReason(stderr)}`,
            },
      ),
    );
  });
}

/** 出错那一行;有的命令先写进度(worktree add 的 Preparing worktree),第一行不是原因。 */
const gitReason = (stderr: string): string => {
  const lines = stderr.trim().split("\n");
  return lines.find((line) => /^(fatal|error):/.test(line)) ?? lines[0] ?? "";
};

const stoppedGit = (sub: string): GitResult => ({
  ok: false,
  message: `git ${sub} was stopped before it finished.`,
});

// ---------- 工作树 ----------

export type TreeFile = {
  /** 相对仓库根。 */
  path: string;
  /** git 的状态字母(M、A、D、R…);未跟踪文件是 ?。 */
  status: string;
  added: number;
  removed: number;
  /** 改动段;二进制、过大或只改了权限时没有,note 说明原因。 */
  hunks?: NumberedLine[][];
  note?: string;
};

export type WorkingTree = { staged: TreeFile[]; unstaged: TreeFile[]; untracked: TreeFile[] };

const DIFF = [
  // 段头前缀钉成 a/ 与 b/:用户配置里的 diff.noprefix、diff.mnemonicPrefix 会改它,补丁就对不上文件。
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--submodule=short",
  "--ignore-submodules=dirty",
  "-M",
];

/** name-status -z:状态与路径交替;改名与复制多一个旧路径,取新路径,旧路径只用来认补丁段头。 */
function nameStatus(out: Buffer): Named[] {
  const parts = out.toString("utf8").split("\0");
  const entries: Named[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const status = parts[i] as string;
    if (!status) break;
    const twoPaths = status.startsWith("R") || status.startsWith("C");
    const path = parts[i + (twoPaths ? 2 : 1)] as string;
    const from = twoPaths ? (parts[i + 1] as string) : path;
    i += twoPaths ? 3 : 2;
    // 未合并的路径在工作树 diff 里先列 U 再列 M,补丁只有一段 diff --cc:只留 U 那条。
    const last = entries.at(-1);
    if (last?.status === "U" && last.path === path) continue;
    entries.push({ status: status.slice(0, 1), path, from });
  }
  return entries;
}

/** git 段头里的路径写法(core.quotePath=false):控制字符、双引号、反斜杠要转义并整体加引号。 */
const NAMED_ESCAPES: Record<string, string> = {
  "\x07": "a",
  "\b": "b",
  "\t": "t",
  "\n": "n",
  "\v": "v",
  "\f": "f",
  "\r": "r",
  '"': '"',
  "\\": "\\",
};
function quoted(path: string): string {
  let body = "";
  let escaped = false;
  for (const ch of path) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code !== 0x7f && ch !== '"' && ch !== "\\") {
      body += ch;
      continue;
    }
    escaped = true;
    body += `\\${NAMED_ESCAPES[ch] ?? code.toString(8).padStart(3, "0")}`;
  }
  return escaped ? `"${body}"` : path;
}

/** 这个文件的补丁段可能的段头:普通的 diff --git,未合并时的 diff --cc / --combined。 */
const headers = ({ from, path }: Named) => [
  `diff --git ${quoted(`a/${from}`)} ${quoted(`b/${path}`)}`,
  `diff --cc ${quoted(path)}`,
  `diff --combined ${quoted(path)}`,
];

/** 补丁段不给正文的原因:二进制或超过单文件上限。工作树页与 /review 共用。 */
function withheld(section: string): string | undefined {
  if (
    section
      .split("\n")
      .some((line) => /^Binary files .* differ$/.test(line) || line === "GIT binary patch")
  )
    return "binary file";
  if (Buffer.byteLength(section) > DEFAULT_BYTES) return `over ${DEFAULT_BYTES / 1024} KiB`;
  return undefined;
}

/** 一个文件的补丁段 → 改动段;超过单文件上限或是二进制时只给说明。 */
function patchFile(section: string, entry: Entry): TreeFile {
  const file: TreeFile = { ...entry, added: 0, removed: 0 };
  const skip = withheld(section);
  if (skip) return { ...file, note: `Content not shown: ${skip}.` };
  const lines = section.split("\n");
  const hunks: NumberedLine[][] = [];
  // 合并冲突的 diff --cc 每行前面有每个父提交一列(@@@ 是两列):任一列是 + 记新增,是 - 记删除。
  let columns = 1;
  let hunk: NumberedLine[] | undefined;
  /** 段头给的行号:每个父提交各一个旧行号,加一个新行号。 */
  let was: number[] = [];
  let now = 0;
  for (const line of lines) {
    if (line.startsWith("@@")) {
      hunk = [];
      hunks.push(hunk);
      columns = (/^@+/.exec(line)?.[0].length ?? 2) - 1;
      const head = line.slice(0, line.indexOf("@@", columns + 1));
      was = [...head.matchAll(/ -(\d+)/g)].map((match) => Number(match[1]));
      now = Number(/ \+(\d+)/.exec(head)?.[1] ?? 0);
      continue;
    }
    // 类型变更合成的段里,第二段的段头(---、+++)不属于上一段的改动。
    if (line.startsWith("diff --")) hunk = undefined;
    if (!hunk) continue;
    const prefix = line.slice(0, columns);
    if (prefix.length === columns && /^[-+ ]+$/.test(prefix)) {
      const kind = prefix.includes("+") ? "+" : prefix.includes("-") ? "-" : " ";
      // 删行写它所在的那个父提交里的行号,其余写新行号。
      const old = was[prefix.indexOf("-")] ?? 0;
      hunk.push({ kind, text: line.slice(columns), line: kind === "-" ? old : now });
      if (kind !== "-") now++;
      // 某个父提交里有这一行:删行看 -,其余看不是 +。
      was = was.map((at, i) => at + Number(kind === "-" ? prefix[i] === "-" : prefix[i] !== "+"));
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

type Entry = { status: string; path: string };
/** name-status 的一条;from 是改名前的路径(没改名时等于 path)。 */
type Named = Entry & { from: string };
export type Run = (args: string[]) => Promise<GitResult>;
export type Failed = { ok: false; message: string };

/**
 * 一组 diff:先 name-status,再补丁。补丁按段头切段,每个文件按自己的段头找段:
 * 类型变更是两段同头的 diff --git,合成一段;未合并的路径是 diff --cc。
 * 找不到段的文件 sections[i] 为 undefined,调用方只列名字。
 */
async function diffPair(
  run: Run,
  before: string[],
  context: string,
  after: string[] = [],
): Promise<{ ok: true; entries: Entry[]; sections: (string | undefined)[] } | Failed> {
  const names = await run(["diff", ...before, "--name-status", "-z", ...DIFF, ...after]);
  if (!names.ok) return names;
  const named = nameStatus(names.stdout);
  const entries = named.map(({ status, path }) => ({ status, path }));
  if (!entries.length) return { ok: true, entries, sections: [] };
  const patch = await run(["diff", ...before, context, ...DIFF, ...after]);
  if (!patch.ok) return patch;
  const byHeader = new Map<string, string>();
  for (const part of patch.stdout.toString("utf8").split(/^(?=diff --(?:git|cc|combined) )/m)) {
    if (!/^diff --(?:git|cc|combined) /.test(part)) continue;
    const end = part.indexOf("\n");
    const header = end < 0 ? part : part.slice(0, end);
    byHeader.set(header, (byHeader.get(header) ?? "") + part);
  }
  const sections = named.map((entry) =>
    headers(entry)
      .map((header) => byHeader.get(header))
      .find((section) => section !== undefined),
  );
  return { ok: true, entries, sections };
}

const UNMATCHED = "Content not shown: the patch could not be matched to this file.";

type Untracked = { path: string; text?: string; note?: string; bytes: number };

/** 未跟踪文件由本进程读,不经 git diff --no-index(那条路径会运行仓库的过滤器)。 */
function readUntracked(root: string, paths: string[]): Untracked[] {
  let budget = UNTRACKED_TOTAL_BYTES;
  return paths.map((path) => {
    const full = join(root, path);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return { path, bytes: 0, note: "Symbolic link; not followed." };
      if (!st.isFile())
        return {
          path,
          bytes: 0,
          note: "Not a regular file (a nested repository or directory).",
        };
      if (st.size > DEFAULT_BYTES)
        return {
          path,
          bytes: st.size,
          note: `Content not shown: over ${DEFAULT_BYTES / 1024} KiB.`,
        };
      if (st.size > budget)
        return {
          path,
          bytes: st.size,
          note: `Content not shown: ${UNTRACKED_TOTAL_BYTES / 1024 / 1024} MiB of untracked files are already shown.`,
        };
      const bytes = readFileSync(full);
      if (bytes.subarray(0, 8192).includes(0))
        return { path, bytes: bytes.length, note: "Content not shown: binary file." };
      budget -= bytes.length;
      return { path, bytes: bytes.length, text: bytes.toString("utf8") };
    } catch (error) {
      return { path, bytes: 0, note: `Cannot read it: ${errorMessage(error)}` };
    }
  });
}

function untrackedFiles(root: string, paths: string[]): TreeFile[] {
  return readUntracked(root, paths).map(({ path, text, note }) => {
    const file: TreeFile = { path, status: "?", added: 0, removed: 0 };
    if (text === undefined) return { ...file, ...(note && { note }) };
    const body = text.replace(/\n$/, "");
    const lines: NumberedLine[] = body
      ? body.split("\n").map((text, i) => ({ kind: "+", text, line: i + 1 }))
      : [];
    return {
      ...file,
      added: lines.length,
      ...(lines.length ? { hunks: [lines] } : { note: "Empty file." }),
    };
  });
}

/**
 * 第一条命令:git 自己找到的工作树与 git 目录必须就是门槛找到的那一对,否则什么都不显示。
 * 之后的命令都指定 git 目录,git 就不再查属主;别的用户放在上级目录里的仓库只在这里被拒绝。
 */
export async function pinned(repo: GitRepo, opts: GitRunOptions = {}): Promise<Failed | undefined> {
  const { root, gitDir } = repo;
  const where = await runGit(repo, ["rev-parse", "--show-toplevel", "--absolute-git-dir"], {
    ...opts,
    discover: true,
  });
  if (!where.ok) return where;
  const [top, dir] = where.stdout.toString("utf8").trim().split(/\r?\n/);
  // 两边都取系统给的真实路径:Windows 上 git 报正斜杠与长文件名,根可能是 8.3 短名。
  const real = (path: string | undefined) => (path === undefined ? undefined : realPath(path));
  if (real(top) !== real(root) || real(dir) !== real(gitDir))
    return { ok: false, message: `git reports a different repository (${top}); nothing is shown.` };
  return undefined;
}

/** scope 给了就只列这些路径下的(/review -- PATH)。 */
const untrackedPaths = async (
  run: Run,
  scope: readonly string[] = [],
): Promise<{ ok: true; paths: string[] } | Failed> => {
  const others = await run([
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
    ...(scope.length ? ["--", ...scope] : []),
  ]);
  if (!others.ok) return others;
  return { ok: true, paths: others.stdout.toString("utf8").split("\0").filter(Boolean) };
};

/** 一组 diff 里的每个文件配上自己的补丁段。 */
const treeFiles = ({
  entries,
  sections,
}: {
  entries: Entry[];
  sections: (string | undefined)[];
}): TreeFile[] =>
  entries.map((entry, i) => {
    const patch = sections[i];
    return patch === undefined
      ? { ...entry, added: 0, removed: 0, note: UNMATCHED }
      : patchFile(patch, entry);
  });

/** 已暂存(索引对 HEAD)、未暂存(工作树对索引)、未跟踪。调用方先过 gitAccess。 */
export async function workingTree(
  repo: GitRepo,
  opts: GitRunOptions = {},
): Promise<{ ok: true; tree: WorkingTree } | Failed> {
  const { root } = repo;
  const run: Run = (args) => runGit(repo, args, opts);
  const wrong = await pinned(repo, opts);
  if (wrong) return wrong;
  const section = async (cached: boolean) => {
    const pair = await diffPair(run, cached ? ["--cached"] : [], "-U2");
    if (!pair.ok) return pair;
    return { ok: true as const, files: treeFiles(pair) };
  };
  const staged = await section(true);
  if (!staged.ok) return staged;
  const unstaged = await section(false);
  if (!unstaged.ok) return unstaged;
  const others = await untrackedPaths(run);
  if (!others.ok) return others;
  return {
    ok: true,
    tree: {
      staged: staged.files,
      unstaged: unstaged.files,
      untracked: untrackedFiles(root, others.paths),
    },
  };
}

/** HEAD 与 refs 的合并基准;给了几个时取离 HEAD 最近的那个。/review base 与 /diff 的分支页共用。 */
async function mergeBase(
  run: Run,
  refs: readonly string[],
  name: string,
): Promise<{ ok: true; commit: string } | Failed> {
  const merged = await run(["merge-base", "HEAD", ...refs]);
  if (!merged.ok)
    return { ok: false, message: `${name} and HEAD have no common ancestor to compare from.` };
  return { ok: true, commit: merged.stdout.toString("utf8").trim() };
}

export type BranchChanges = {
  /** 基准分支的名字与合并基准的提交。 */
  base: string;
  commit: string;
  files: TreeFile[];
  /** 不在补丁里的未跟踪文件有几个。 */
  untracked: number;
};

/**
 * 整个分支的改动:合并基准到工作树,已暂存与未暂存一起,和 git diff $(git merge-base HEAD main) 相同。
 * 基准分支是 origin/HEAD 指着的那个,没有就是 main、master。本地与 origin 上都有时一起给 merge-base,
 * 取离 HEAD 近的:本地的那份常常很久没更新,只看它会把别人的提交算进来。当前就在基准分支上时只和 origin 上的比。
 */
export async function branchChanges(
  repo: GitRepo,
  opts: GitRunOptions = {},
): Promise<{ ok: true; changes: BranchChanges } | Failed> {
  const run: Run = (args) => runGit(repo, args, opts);
  const wrong = await pinned(repo, opts);
  if (wrong) return wrong;
  const prefix = "refs/remotes/origin/";
  const remote = await run(["symbolic-ref", "--quiet", `${prefix}HEAD`]);
  const names = remote.ok ? [remote.stdout.toString("utf8").trim().slice(prefix.length)] : [];
  names.push("main", "master");
  const listed = await run([
    "for-each-ref",
    "--format=%(HEAD)%(refname)",
    ...names.flatMap((name) => [`refs/heads/${name}`, prefix + name]),
  ]);
  if (!listed.ok) return listed;
  // %(HEAD) 是一个字符:当前分支是 *,其余是空格。
  const found = new Map(
    listed.stdout
      .toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => [line.slice(1), line[0] === "*"]),
  );
  const base = names.find((name) => found.has(`refs/heads/${name}`) || found.has(prefix + name));
  if (!base) {
    const head = await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    return {
      ok: false,
      message: !head.ok
        ? "This repository has no commits yet."
        : "No base branch found: origin/HEAD is not set and there is no main or master. /review base REF compares with any commit.",
    };
  }
  const refs = [`refs/heads/${base}`, prefix + base].filter((ref) => found.get(ref) === false);
  if (!refs.length)
    return {
      ok: false,
      message: `You are on ${base}, the base branch, and origin has no ${base} to compare with.`,
    };
  const merged = await mergeBase(run, refs, base);
  if (!merged.ok) return merged;
  const pair = await diffPair(run, [], "-U3", [merged.commit, "--"]);
  if (!pair.ok) return pair;
  const others = await untrackedPaths(run);
  if (!others.ok) return others;
  return {
    ok: true,
    changes: {
      base,
      commit: merged.commit,
      files: treeFiles(pair),
      untracked: others.paths.length,
    },
  };
}

// ---------- shell 命令前后的对照(shell-changes.ts) ----------

export type TreeStatus = {
  /** 与 HEAD 或索引不同的跟踪文件在前,未跟踪的在后;相对仓库根、用 / 分隔。 */
  files: string[];
  /** 里面有什么 git 不说的路径:被忽略的文件、被忽略的目录与嵌套仓库(以 / 结尾)。 */
  hidden: string[];
};

/**
 * 一次 git status。--ignored=matching 只列匹配到的那一层,不进被忽略的目录:命令改了忽略规则之后新露面的文件,
 * 据此认出是早就有的,不当成新建(恢复会删掉新建的文件)。子模块不看,也就不在它里面启动 git。
 */
export async function treeStatus(
  repo: GitRepo,
  opts: GitRunOptions = {},
): Promise<{ ok: true; status: TreeStatus } | Failed> {
  const result = await runGit(
    repo,
    [
      "status",
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
      "--no-renames",
      "--ignore-submodules=all",
    ],
    opts,
  );
  if (!result.ok) return result;
  const status: TreeStatus = { files: [], hidden: [] };
  for (const line of result.stdout.toString("utf8").split("\0")) {
    const kind = line[0];
    if (kind === "!" || (kind === "?" && line.endsWith("/"))) status.hidden.push(line.slice(2));
    else if (kind === "?") status.files.push(line.slice(2));
    else if (kind === "1" || kind === "u") {
      // 路径前的字段数固定:普通改动 8 个,未合并 10 个;路径自己可以有空格。
      let at = 0;
      for (let i = 0; i < (kind === "1" ? 8 : 10); i++) at = line.indexOf(" ", at) + 1;
      status.files.push(line.slice(at));
    }
  }
  return { ok: true, status };
}

export type IndexEntry = {
  oid: string;
  mode: number;
  /** 登记时工作树文件的字节数(低 32 位)、修改时间与 inode;0 字节可能是“没有登记”。 */
  size: number;
  mtimeNs: bigint;
  ino: number;
  /** git 按约定不看工作树里的这个文件(assume-unchanged、skip-worktree、intent-to-add):状态里的“干净”不算数。 */
  unchecked: boolean;
};

/**
 * 索引文件(gitformat-index,版本 2 到 4)里没有冲突的条目。只取需要的字段,不启动进程。
 * 对象名是 20 还是 32 字节文件里不写:哪一种能正好解析到末尾的校验和就是哪一种。
 * 拆分索引的条目在另一个文件里,连同认不出的内容一起返回 undefined。
 */
export function parseIndex(data: Buffer): Map<string, IndexEntry> | undefined {
  for (const oidBytes of [20, 32]) {
    try {
      const entries = parseIndexAs(data, oidBytes);
      if (entries) return entries;
    } catch {
      // 按这个长度读出界了。
    }
  }
  return undefined;
}

function parseIndexAs(data: Buffer, oidBytes: number): Map<string, IndexEntry> | undefined {
  const version = data.readUInt32BE(4);
  if (data.toString("latin1", 0, 4) !== "DIRC" || version < 2 || version > 4) return undefined;
  const entries = new Map<string, IndexEntry>();
  let at = 12;
  let path = Buffer.alloc(0);
  for (let left = data.readUInt32BE(8); left > 0; left--) {
    const flagsAt = at + 40 + oidBytes;
    const flags = data.readUInt16BE(flagsAt);
    const extended = version >= 3 && (flags & 0x4000) !== 0;
    let name = flagsAt + (extended ? 4 : 2);
    let keep = 0;
    if (version === 4) {
      // 与上一条路径共用的开头:变长整数写的是要从上一条末尾去掉几个字节。
      let byte = data.readUInt8(name++);
      let strip = byte & 0x7f;
      while (byte & 0x80) {
        byte = data.readUInt8(name++);
        strip = ((strip + 1) << 7) | (byte & 0x7f);
      }
      keep = path.length - strip;
    }
    const end = data.indexOf(0, name);
    if (end < 0 || keep < 0) return undefined;
    path = Buffer.concat([path.subarray(0, keep), data.subarray(name, end)]);
    // 冲突的路径有 1 到 3 号阶段,状态里另有列出。
    if (!(flags & 0x3000))
      entries.set(path.toString("utf8"), {
        oid: data.toString("hex", at + 40, flagsAt),
        mode: data.readUInt32BE(at + 24),
        size: data.readUInt32BE(at + 36),
        mtimeNs:
          BigInt(data.readUInt32BE(at + 8)) * 1_000_000_000n + BigInt(data.readUInt32BE(at + 12)),
        ino: data.readUInt32BE(at + 20),
        unchecked:
          (flags & 0x8000) !== 0 || (extended && (data.readUInt16BE(flagsAt + 2) & 0x6000) !== 0),
      });
    at = version === 4 ? end + 1 : at + ((end - at + 8) & ~7);
  }
  while (at < data.length - oidBytes) {
    if (data.toString("latin1", at, at + 4) === "link") return undefined;
    at += 8 + data.readUInt32BE(at + 4);
  }
  return at === data.length - oidBytes ? entries : undefined;
}

/** 这些路径里检出时内容会被改写的(filter、ident、working-tree-encoding 任一属性在用);换行转换不算。 */
export async function rewrittenPaths(
  repo: GitRepo,
  paths: readonly string[],
  opts: GitRunOptions = {},
): Promise<{ ok: true; paths: Set<string> } | Failed> {
  const result = await runGit(
    repo,
    ["check-attr", "-z", "--stdin", "filter", "ident", "working-tree-encoding"],
    { ...opts, input: paths.map((path) => `${path}\0`).join("") },
  );
  if (!result.ok) return result;
  const found = new Set<string>();
  const parts = result.stdout.toString("utf8").split("\0");
  for (let i = 0; i + 2 < parts.length; i += 3)
    if (parts[i + 2] !== "unspecified" && parts[i + 2] !== "unset") found.add(parts[i] as string);
  return { ok: true, paths: found };
}

/** 按对象名成批取原样内容,不经过滤器;仓库里没有的对象不在结果里。 */
export async function readBlobs(
  repo: GitRepo,
  oids: readonly string[],
  opts: GitRunOptions = {},
): Promise<{ ok: true; blobs: Map<string, Buffer> } | Failed> {
  const result = await runGit(repo, ["cat-file", "--batch"], {
    ...opts,
    input: oids.map((oid) => `${oid}\n`).join(""),
  });
  if (!result.ok) return result;
  const blobs = new Map<string, Buffer>();
  const out = result.stdout;
  for (let at = 0; at < out.length; ) {
    const end = out.indexOf(10, at);
    if (end < 0) break;
    const [oid, type, size] = out.toString("utf8", at, end).split(" ");
    at = end + 1;
    if (size === undefined) continue;
    const next = at + Number(size);
    if (oid && type === "blob") blobs.set(oid, out.subarray(at, next));
    at = next + 1;
  }
  return { ok: true, blobs };
}

// ---------- /review 的材料 ----------

/** 审查规则文件的合计上限(字符);超出的只列路径。 */
export const REVIEW_RULES_CHARS = 20_000;
/** 最多查这么多个目录里的 REVIEW.md。 */
const REVIEW_RULE_DIRS = 200;

export type ReviewFile = {
  /** 相对仓库根。 */
  path: string;
  /** git 的状态字母;未跟踪文件是 ?。 */
  status: string;
  /** 已跟踪:这个文件的补丁段;未跟踪:文件正文。不给时 note 说明原因。 */
  text?: string;
  note?: string;
  /** 补丁段或文件的字节数。 */
  bytes: number;
};
export type ReviewRule = { path: string; text?: string; bytes: number };
export type ReviewChanges = {
  /** 比较起点:HEAD 或 merge base 的提交;仓库还没有提交时为 undefined(对空树比较)。 */
  commit: string | undefined;
  /** /review base 给的名字。 */
  ref: string | undefined;
  /** /review -- PATH 的范围:相对仓库根、用 / 分隔;没给范围时为 undefined。 */
  paths?: string[];
  tracked: ReviewFile[];
  untracked: ReviewFile[];
  /** 起点提交里的 REVIEW.md:仓库根一份,加每个改动文件所在目录到根之间的。 */
  rules: ReviewRule[];
};

/** 改动文件的各级目录里可能有的 REVIEW.md,根的在前。 */
function ruleCandidates(paths: string[]): string[] {
  const dirs = new Set<string>([""]);
  for (const path of paths) {
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return [...dirs]
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
    .map((dir) => (dir ? `${dir}/REVIEW.md` : "REVIEW.md"))
    .slice(0, REVIEW_RULE_DIRS);
}

/** 规则从起点提交里读(ls-tree 找、cat-file 取),不读工作树:被审的改动改不了审它的规则。 */
async function reviewRules(
  run: Run,
  commit: string,
  paths: string[],
): Promise<{ ok: true; rules: ReviewRule[] } | Failed> {
  const listed = await run(["ls-tree", "-z", "-l", commit, "--", ...ruleCandidates(paths)]);
  if (!listed.ok) return listed;
  const rules: ReviewRule[] = [];
  let budget = REVIEW_RULES_CHARS;
  for (const line of listed.stdout.toString("utf8").split("\0")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, sha, size] = line.slice(0, tab).split(/\s+/);
    const path = line.slice(tab + 1);
    if (type !== "blob" || mode === "120000" || !sha) continue;
    const bytes = Number(size);
    if (!(bytes <= budget)) {
      rules.push({ path, bytes });
      continue;
    }
    const blob = await run(["cat-file", "blob", sha]);
    if (!blob.ok) return blob;
    const text = blob.stdout.toString("utf8");
    budget -= text.length;
    rules.push({ path, text, bytes });
  }
  return { ok: true, rules };
}

export type ReviewTarget = {
  /** /review base 给的名字。 */
  base?: string;
  /** /review -- 之后的路径,相对 cwd;目录表示它下面的全部文件。 */
  paths?: readonly string[];
  /** 路径的起点,缺省是仓库根。 */
  cwd?: string;
};

/**
 * 范围路径换成相对仓库根、用 / 分隔的字面路径;有一个落在根外就拒绝。纯文件系统,不启动进程。
 * 两侧都取 realpathSync.native 的真实路径再比;最后一段不展开:git 不跟随符号链接,链接本身就是要审的条目。
 */
function reviewScope(
  root: string,
  cwd: string,
  paths: readonly string[],
): { ok: true; paths: string[] } | Failed {
  const top = realPath(root);
  const scope: string[] = [];
  for (const path of paths) {
    const full = resolve(cwd, path);
    const real = realPath(full) === top ? top : join(realPath(dirname(full)), basename(full));
    if (!inside(top, real))
      return {
        ok: false,
        message: `${path} is outside the repository ${root}; /review takes paths inside it only.`,
      };
    scope.push(relative(top, real).split(sep).join("/") || ".");
  }
  return { ok: true, paths: scope };
}

/**
 * /review 的材料:起点到工作树的补丁(已暂存与未暂存一起)、未跟踪文件的正文、起点提交里的 REVIEW.md。
 * 起点是 HEAD;给了 base 时是 base 与 HEAD 的 merge base。给了 paths 时补丁与未跟踪文件都只取这些路径下的,
 * 路径放在 -- 之后,连同全局的 --literal-pathspecs 一起按字面匹配。调用方先过 gitAccess。
 */
export async function reviewChanges(
  repo: GitRepo,
  target: ReviewTarget,
  opts: GitRunOptions = {},
): Promise<{ ok: true; changes: ReviewChanges } | Failed> {
  const { root } = repo;
  const { base } = target;
  const run: Run = (args) => runGit(repo, args, opts);
  // 名字只当修订号:不能以 - 开头被读成选项,也不能带空白或控制字符。
  if (base !== undefined && (!base || base.startsWith("-") || /[\s\p{Cc}]/u.test(base)))
    return { ok: false, message: `${base} is not a branch, tag or commit name.` };
  let scope: string[] = [];
  if (target.paths?.length) {
    const resolved = reviewScope(root, target.cwd ?? root, target.paths);
    if (!resolved.ok) return resolved;
    scope = resolved.paths;
  }
  const wrong = await pinned(repo, opts);
  if (wrong) return wrong;
  let commit: string | undefined;
  if (base !== undefined) {
    const target = await run([
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${base}^{commit}`,
    ]);
    if (!target.ok) return { ok: false, message: `${base} is not a commit in this repository.` };
    const merged = await mergeBase(run, [target.stdout.toString("utf8").trim()], base);
    if (!merged.ok) return merged;
    commit = merged.commit;
  } else {
    const head = await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    if (head.ok) commit = head.stdout.toString("utf8").trim();
  }
  // 还没有提交:对空树比较,索引里的文件都算新增。空树的名字由 git 算(sha1 与 sha256 仓库不同)。
  let from = commit;
  if (!from) {
    const empty = await run(["hash-object", "-t", "tree", "--stdin"]);
    if (!empty.ok) return empty;
    from = empty.stdout.toString("utf8").trim();
  }
  const pair = await diffPair(run, [], "-U3", [from, "--", ...scope]);
  if (!pair.ok) return pair;
  const tracked: ReviewFile[] = pair.entries.map((entry, i) => {
    const section = pair.sections[i];
    if (section === undefined) return { ...entry, bytes: 0, note: UNMATCHED };
    const skip = withheld(section);
    const bytes = Buffer.byteLength(section);
    return skip
      ? { ...entry, bytes, note: `Content not shown: ${skip}.` }
      : { ...entry, bytes, text: section };
  });
  const others = await untrackedPaths(run, scope);
  if (!others.ok) return others;
  const untracked: ReviewFile[] = readUntracked(root, others.paths).map((file) => ({
    ...file,
    status: "?",
  }));
  let rules: ReviewRule[] = [];
  if (commit) {
    const read = await reviewRules(
      run,
      commit,
      [...tracked, ...untracked].map((f) => f.path),
    );
    if (!read.ok) return read;
    rules = read.rules;
  }
  return {
    ok: true,
    changes: {
      commit,
      ref: base,
      ...(scope.length && { paths: scope }),
      tracked,
      untracked,
      rules,
    },
  };
}
