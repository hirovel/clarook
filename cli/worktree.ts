// --worktree [NAME]:在受信仓库里建一个 git 工作树,会话在里面跑;退出时没有改动就删掉。
// git 只经 git-run 的加固运行器启动(钩子与 fsmonitor 关掉,过滤器照常)。门槛不过时一个进程都不启动。
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cp, mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage } from "../src/providers/errors.js";
import { shellArg } from "./crash-log.js";
import {
  type Failed,
  type GitRepo,
  type GitRunOptions,
  gitAccess,
  linkedWorktree,
  mainCheckout,
  pinned,
  runGit,
} from "./git-run.js";
import { mirrorWorktreeTrust, type ProjectTrustChoice } from "./project-trust.js";
import { findGitRoot } from "./prompt.js";
import { inside, MAX_READ_BYTES, realPath } from "./tools/fs.js";
import { plainDisplayText } from "./tui-format.js";

/** 名字直接进目录名与分支名:字母或数字开头,最多 64 个字符;再排除 git 不认的分支名写法。 */
export function worktreeNameProblem(name: string): string | undefined {
  if (
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) &&
    !name.includes("..") &&
    !name.endsWith(".") &&
    !name.endsWith(".lock")
  )
    return undefined;
  return `--worktree name "${name}" is not valid: use 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.`;
}

/** 工作树放在仓库根的这个目录下;目录自带只含 * 的 .gitignore,主检出的 git status 看不到它。 */
export const WORKTREES_DIR = join(".clarook", "worktrees");
/** 建与删要检出或删掉整棵树,大仓库超过普通命令的 30 秒。 */
const CHECKOUT_TIMEOUT_MS = 300_000;
/** 退出检查最多把这么多个 reflog 提交放进一条命令。 */
const REFLOG_LIMIT = 400;
/** 列出全部文件的命令:大仓库的清单超过普通命令的 8 MiB。 */
const LIST_BYTES = 128 * 1024 * 1024;
/** 仓库根的这个文件用 .gitignore 写法列出要带进新工作树的被忽略文件(与 Claude Code 同名同义)。 */
const INCLUDE_FILE = ".worktreeinclude";

export type WorktreeRun = {
  name: string;
  branch: string;
  /** 主检出的根。 */
  main: string;
  /** 工作树的根。 */
  dir: string;
  /** 会话的工作目录:工作树根,或从子目录启动时工作树里的同一子目录。 */
  cwd: string;
  /** 建出时的提交;复用已有工作树时没有。 */
  base?: string;
  /** 主检出当时的分支名(游离 HEAD 时是短提交号)。 */
  from: string;
  created: boolean;
  /** 按 .worktreeinclude 复制进来的文件,与没复制成的(带原因)。 */
  copied?: string[];
  notCopied?: string[];
};

const text = (out: Buffer) => out.toString("utf8").trim();
const zeroList = (out: Buffer) => out.toString("utf8").split("\0").filter(Boolean);
const twoDigits = (n: number) => String(n).padStart(2, "0");

/** 门槛 → 钉住仓库 → 建或复用。返回会话该用的目录;任何一步不过都只给一行原因。 */
export async function openWorktree(
  start: string,
  requested: string | undefined,
  choice: ProjectTrustChoice | undefined,
  opts: GitRunOptions & { now?: Date } = {},
): Promise<{ ok: true; run: WorktreeRun } | Failed> {
  const fail = (message: string): Failed => ({ ok: false, message: `--worktree: ${message}` });
  if (requested !== undefined) {
    const problem = worktreeNameProblem(requested);
    if (problem) return { ok: false, message: problem };
  }
  const root = findGitRoot(start);
  if (!root) return fail(`no git repository: no .git in ${start} or above it.`);
  if (!lstatSync(join(root, ".git")).isDirectory())
    return fail(
      `${root} is a linked worktree or submodule checkout. Start Clarook in the main checkout to create a worktree.`,
    );
  const access = gitAccess(start, choice);
  if (!access.ok) return fail(access.message);
  const repo = mainCheckout(access.root);
  // .clarook 与 worktrees 若已存在,必须是真实目录:仓库里提交的链接不能把工作树带到别处。
  for (const folder of [join(root, ".clarook"), join(root, WORKTREES_DIR)]) {
    const st = lstatSync(folder, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) return fail(`${folder} is not a folder (a link or a file).`);
  }
  const run = (args: string[], timeoutMs?: number) =>
    runGit(repo, args, { ...opts, ...(timeoutMs && { timeoutMs }) });
  const wrong = await pinned(repo, opts);
  if (wrong) return fail(wrong.message);
  const head = await run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head.ok) return fail(`${root} has no commit yet; a worktree starts from HEAD.`);
  const base = text(head.stdout);
  const symbolic = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
  const from =
    symbolic.ok && text(symbolic.stdout) !== "HEAD" ? text(symbolic.stdout) : base.slice(0, 7);
  const branchExists = async (branch: string) =>
    (await run(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).ok;
  const prepare = (): string | undefined => {
    try {
      mkdirSync(join(root, WORKTREES_DIR), { recursive: true });
      const ignore = join(root, WORKTREES_DIR, ".gitignore");
      if (!existsSync(ignore)) writeFileSync(ignore, "*\n");
    } catch (error) {
      return `cannot prepare ${join(root, WORKTREES_DIR)}: ${errorMessage(error)}`;
    }
  };
  // 先占下目录再叫 git(空目录它照用):同时起的两个会话只有一个占得到,没建成时也只清理自己占的。
  const reserve = (name: string): boolean => {
    try {
      mkdirSync(join(root, WORKTREES_DIR, name));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  };
  let name = requested;
  let reserved = false;
  if (name === undefined) {
    const problem = prepare();
    if (problem) return fail(problem);
    const now = opts.now ?? new Date();
    const stem = `wt-${twoDigits(now.getMonth() + 1)}${twoDigits(now.getDate())}-${twoDigits(now.getHours())}${twoDigits(now.getMinutes())}`;
    for (let n = 1; ; n++) {
      const candidate = n === 1 ? stem : `${stem}-${n}`;
      if (
        !existsSync(join(root, WORKTREES_DIR, candidate)) &&
        !(await branchExists(`worktree-${candidate}`)) &&
        reserve(candidate)
      ) {
        reserved = true;
        name = candidate;
        break;
      }
    }
  }
  const dir = join(root, WORKTREES_DIR, name);
  const branch = `worktree-${name}`;
  let created = false;
  let undo: (() => Promise<void>) | undefined;
  // NAME 与上两级一样必须是真实目录:链接会把复用与退出时的删除带到它指向的工作树。
  const existing = reserved ? undefined : lstatSync(dir, { throwIfNoEntry: false });
  if (existing && !existing.isDirectory())
    return fail(`${dir} is not a folder (a link or a file).`);
  if (existing) {
    // 复用:必须是这个仓库登记过的工作树。
    const list = await run(["worktree", "list", "--porcelain", "-z"]);
    if (!list.ok) return fail(list.message);
    if (!worktreePaths(list.stdout).some((path) => realPath(path) === realPath(dir)))
      return fail(
        `${dir} exists but is not a worktree of ${root}. Choose another name or remove that folder.`,
      );
  } else {
    if (!reserved) {
      const problem = prepare();
      if (problem) return fail(problem);
      if (!reserve(name)) return fail(`${dir} was just created by another process. Try again.`);
    }
    const branchList = ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`];
    const before = await run(branchList);
    const registry = join(root, ".git", "worktrees");
    const registered = () => (existsSync(registry) ? readdirSync(registry) : []);
    const others = new Set(registered());
    let adding: ChildProcess | undefined;
    // 没建成(出错、超时或 Ctrl+C):被杀掉的 git 不自己清理。分支是这次建出来的,就连同半成的工作树一起撤掉。
    undo = async () => {
      const { signal: _, ...rest } = opts;
      // 杀掉的 git 真正退出之后再清理,否则它可能还在往里写。
      if (adding && adding.exitCode === null && adding.signalCode === null)
        await Promise.race([once(adding, "exit"), delay(2_000, undefined, { ref: false })]);
      const now = await runGit(repo, branchList, rest);
      if (before.ok && !text(before.stdout) && now.ok && text(now.stdout)) {
        await runGit(repo, ["worktree", "remove", "--force", "--force", dir], {
          ...rest,
          timeoutMs: CHECKOUT_TIMEOUT_MS,
        });
        // 登记写到一半的工作树 git 不肯删。目录是这次占下的,登记是这次多出来的,直接删。
        for (const id of registered()) {
          if (others.has(id) || !id.startsWith(name) || !/^\d*$/.test(id.slice(name.length)))
            continue;
          const link = join(registry, id, "gitdir");
          const target = existsSync(link) ? readFileSync(link, "utf8").trim() : "";
          // 写着别的目录的是别人的;还没写到这一步的只能是这次的。
          if (target && realPath(dirname(resolve(registry, id, target))) !== realPath(dir))
            continue;
          rmSync(join(registry, id), { recursive: true, force: true, maxRetries: 3 });
        }
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        await runGit(repo, ["branch", "-D", branch], rest);
      }
      try {
        // 只删得掉空目录:git 什么都没建时占下的那个。
        rmdirSync(dir);
      } catch {
        // 已经随工作树删掉,或里面有东西。
      }
    };
    const added = await runGit(repo, ["worktree", "add", "-b", branch, dir, base], {
      ...opts,
      timeoutMs: CHECKOUT_TIMEOUT_MS,
      spawn: (...args) => {
        adding = (opts.spawn ?? spawn)(...args);
        return adding;
      },
    });
    if (!added.ok) {
      await undo();
      return fail(added.message);
    }
    created = true;
  }
  // 建好或复用的目录必须过链接工作树的同一道检查,退出时才查得了它。
  const linked = linkedWorktree(dir);
  if ("message" in linked) return fail(linked.message);
  // 主检出可能留着这个路径的旧登记,而文件夹已换成别的仓库的工作树:那份内容与配置不归这里的许可管。
  if (realPath(linked.main) !== realPath(root))
    return fail(
      `${dir} belongs to the repository ${linked.main}, not ${root}. Choose another name.`,
    );
  const included = created ? await copyIncluded(repo, dir, opts) : {};
  if (opts.signal?.aborted) {
    await undo?.();
    return fail("stopped before it was ready.");
  }
  const sub = relative(root, resolve(start));
  const inner = sub ? join(dir, sub) : dir;
  // 同名子目录的真实路径必须在工作树里:任何一段是检出的链接都不能把会话带到外面。
  const cwd =
    sub &&
    lstatSync(inner, { throwIfNoEntry: false })?.isDirectory() &&
    inside(realPath(dir), realPath(inner))
      ? inner
      : dir;
  return {
    ok: true,
    run: {
      name,
      branch,
      main: root,
      dir,
      cwd,
      from,
      created,
      ...(created && { base }),
      ...included,
    },
  };
}

/**
 * 按主检出的 .worktreeinclude 把被忽略的文件(如 .env)复制进新工作树。两份清单都由 git 列:
 * 匹配这些模式的未跟踪文件,与被忽略的文件;只取两份都有的,所以跟踪的文件不会重复。
 * 工作树里已有的不覆盖;链接照原样复制,不跟随。复制不成只记下来,不影响建树。
 */
async function copyIncluded(
  repo: GitRepo,
  dir: string,
  opts: GitRunOptions,
): Promise<Pick<WorktreeRun, "copied" | "notCopied">> {
  const patterns = join(repo.root, INCLUDE_FILE);
  if (!lstatSync(patterns, { throwIfNoEntry: false })?.isFile()) return {};
  const list = (exclude: string) =>
    runGit(repo, ["ls-files", "-z", "--others", "--ignored", exclude], {
      ...opts,
      maxBytes: LIST_BYTES,
    });
  const wanted = await list(`--exclude-from=${patterns}`);
  if (!wanted.ok) return { notCopied: [wanted.message] };
  const ignored = await list("--exclude-standard");
  if (!ignored.ok) return { notCopied: [ignored.message] };
  const ignoredPaths = new Set(zeroList(ignored.stdout));
  const copied: string[] = [];
  const notCopied: string[] = [];
  for (const path of zeroList(wanted.stdout)) {
    if (opts.signal?.aborted) break;
    // 以 / 结尾的是嵌套的仓库;别的工作树里的文件也不带。
    if (!ignoredPaths.has(path) || path.endsWith("/") || path.startsWith(".clarook/worktrees/"))
      continue;
    const target = join(dir, path);
    try {
      if (lstatSync(target, { throwIfNoEntry: false })) continue;
      // 检出的目录可能是指向外面的链接。
      if (!inside(realPath(dir), realPath(dirname(target))))
        throw new Error("its folder is a link that leaves the worktree");
      await mkdir(dirname(target), { recursive: true });
      await cp(join(repo.root, path), target, { verbatimSymlinks: true });
      copied.push(path);
    } catch (error) {
      notCopied.push(`${path}: ${errorMessage(error)}`);
    }
  }
  return { ...(copied.length && { copied }), ...(notCopied.length && { notCopied }) };
}

/** 工作树里的这个文件与主检出里的一样:删掉工作树不丢东西。超过读取上限的不比,算不一样。 */
function sameInMain(run: WorktreeRun, path: string): boolean {
  const [a, b] = [join(run.dir, path), join(run.main, path)];
  try {
    const [x, y] = [lstatSync(a), lstatSync(b)];
    if (x.isSymbolicLink() && y.isSymbolicLink()) return readlinkSync(a) === readlinkSync(b);
    if (!x.isFile() || !y.isFile() || x.size !== y.size || x.size > MAX_READ_BYTES) return false;
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/** worktree list --porcelain -z:每条以 "worktree 路径" 开头。 */
const worktreePaths = (out: Buffer): string[] =>
  out
    .toString("utf8")
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => field.slice("worktree ".length));

/** 入口在建好之后调用:进程的工作目录换到工作树,项目许可跟着映射到主检出。 */
export function enterWorktree(run: WorktreeRun): void {
  process.chdir(run.cwd);
  mirrorWorktreeTrust(run.dir, run.main);
}

/** 会话开头的一条说明:在哪、从哪来、退出时会怎样。 */
export function worktreeStartNote(run: WorktreeRun): string {
  const origin = run.created
    ? `created from ${run.from} at ${run.base?.slice(0, 7)}`
    : "reused from an earlier run";
  const some = (items: string[]) =>
    `${items.slice(0, 5).join(", ")}${items.length > 5 ? ` and ${items.length - 5} more` : ""}`;
  return plainDisplayText(
    [
      `Worktree ${run.name} · branch ${run.branch} · ${origin}`,
      run.dir,
      ...(run.copied ? [`Copied from ${INCLUDE_FILE}: ${some(run.copied)}`] : []),
      ...(run.notCopied ? [`Not copied from ${INCLUDE_FILE}: ${some(run.notCopied)}`] : []),
      "On exit it is removed if it has no changes and no new commits; otherwise it is kept.",
    ].join("\n"),
  );
}

/**
 * 退出时检查:工作树属于这个仓库、还在自己的分支上,没有未提交、未跟踪或忽略的文件
 * (与主检出里同一文件相同的忽略文件不算),没有标了 assume-unchanged 或 skip-worktree 的文件,
 * 分支与工作树、分支的 reflog 里没有别的分支到不了的提交,
 * 就删掉工作树与分支。否则留着并给出合并与删除的命令。不询问;检查跑不了就留着并说明。
 */
export async function closeWorktree(run: WorktreeRun, opts: GitRunOptions = {}): Promise<string> {
  const main = mainCheckout(run.main);
  // dirty:留下的原因是没提交的文件。合并前要先在工作树里提交;不提交就删要 --force,改动随之丢掉。
  const kept = (why: string, dirty = false) =>
    plainDisplayText(
      [
        `Worktree kept (${why}): ${run.dir} on branch ${run.branch}`,
        ...(dirty
          ? [
              `  commit first: git -C ${shellArg(run.dir)} add -A && git -C ${shellArg(run.dir)} commit`,
              `  then merge:   git -C ${shellArg(run.main)} merge ${run.branch}`,
              `  or discard, losing the uncommitted files: git -C ${shellArg(run.main)} worktree remove --force ${shellArg(run.dir)} && git -C ${shellArg(run.main)} branch -D ${run.branch}`,
            ]
          : [
              `  merge:  git -C ${shellArg(run.main)} merge ${run.branch}`,
              `  remove: git -C ${shellArg(run.main)} worktree remove ${shellArg(run.dir)} && git -C ${shellArg(run.main)} branch -D ${run.branch}`,
            ]),
      ].join("\n"),
    );
  // Windows 删不掉进程当前所在的目录:先回到主检出。
  try {
    process.chdir(run.main);
  } catch {
    // 留在原处;删除失败时下面会说明。
  }
  const linked = linkedWorktree(run.dir);
  if ("message" in linked) return kept(`it could not be checked: ${linked.message}`);
  // 属于别的仓库的工作树不在它的 git 目录里跑任何命令。
  if (realPath(linked.main) !== realPath(run.main))
    return kept(`it belongs to the repository ${linked.main}; not checked`);
  const inTree = (args: string[]) => runGit(linked, args, opts);
  const inMain = (args: string[], timeoutMs?: number) =>
    runGit(main, args, { ...opts, ...(timeoutMs && { timeoutMs }) });
  const wrong = await pinned(linked, opts);
  if (wrong) return kept(`it could not be checked: ${wrong.message}`);
  const head = await inTree(["symbolic-ref", "--quiet", "HEAD"]);
  if (!head.ok || text(head.stdout) !== `refs/heads/${run.branch}`)
    return kept(`it is not on ${run.branch}`);
  const status = await inTree([
    "status",
    "--porcelain",
    "-z",
    "--untracked-files=all",
    "--ignored",
    "--ignore-submodules=none",
  ]);
  if (!status.ok) return kept(`it could not be checked: ${status.message}`);
  if (zeroList(status.stdout).some((e) => !e.startsWith("!! ") || !sameInMain(run, e.slice(3))))
    return kept("uncommitted or untracked files", true);
  // 标了 assume-unchanged(小写字母)或 skip-worktree(S)的文件 git status 不比较;新建的工作树没有这种标记,
  // 稀疏检出带来的那些不在磁盘上。
  const listed = await runGit(linked, ["ls-files", "-v", "-z"], { ...opts, maxBytes: LIST_BYTES });
  if (!listed.ok) return kept(`it could not be checked: ${listed.message}`);
  const flagged = zeroList(listed.stdout).find(
    (entry) =>
      /^[a-zS] /.test(entry) &&
      lstatSync(join(run.dir, entry.slice(2)), { throwIfNoEntry: false }) !== undefined,
  );
  if (flagged)
    return kept(
      `${flagged.slice(2)} is marked assume-unchanged or skip-worktree, so git does not show its changes`,
    );
  // 删了就找不回的提交:别的分支与建出时的提交都到不了的那些。先数分支上的,
  // 再把工作树 HEAD 与分支的 reflog 也算进来:游离 HEAD 上的提交、被 reset 退掉的提交只在那里,删工作树时随之消失。
  const count = async (tips: string[]) => {
    const counted = await inMain([
      "rev-list",
      "--count",
      ...tips,
      "--not",
      ...(run.base ? [run.base] : []),
      // 对 --branches 的排除模式不带 refs/heads/ 前缀(git rev-list 文档)。
      `--exclude=${run.branch}`,
      "--branches",
    ]);
    return counted.ok ? Number(text(counted.stdout)) : counted.message;
  };
  const onBranch = await count([`refs/heads/${run.branch}`]);
  if (typeof onBranch === "string") return kept(`it could not be checked: ${onBranch}`);
  if (onBranch !== 0) return kept(`${onBranch} new commit${onBranch === 1 ? "" : "s"}`);
  const logs = await Promise.all([
    inTree(["reflog", "show", "--format=%H", "HEAD"]),
    inMain(["reflog", "show", "--format=%H", `refs/heads/${run.branch}`]),
  ]);
  const failed = logs.find((log) => !log.ok);
  if (failed && !failed.ok) return kept(`it could not be checked: ${failed.message}`);
  const tips = [
    ...new Set(
      logs.flatMap((log) => (log.ok ? text(log.stdout).split(/\s+/).filter(Boolean) : [])),
    ),
  ];
  // 命令行长度有上限(Windows 约 32K 字符):历史太长就不数,留着。
  if (tips.length > REFLOG_LIMIT)
    return kept(`its reflog has over ${REFLOG_LIMIT} entries; not checked`);
  const fromLogs = tips.length ? await count(tips) : 0;
  if (typeof fromLogs === "string") return kept(`it could not be checked: ${fromLogs}`);
  if (fromLogs !== 0)
    return kept(
      `${fromLogs} commit${fromLogs === 1 ? "" : "s"} only in its reflog, made on a detached HEAD or undone with reset`,
    );
  const removed = await inMain(["worktree", "remove", run.dir], CHECKOUT_TIMEOUT_MS);
  if (!removed.ok) return kept(`removal failed: ${removed.message}`);
  const deleted = await inMain(["branch", "-D", run.branch]);
  if (!deleted.ok)
    return `Worktree ${run.name} removed; branch ${run.branch} kept: ${deleted.message}`;
  return `Worktree ${run.name} removed: no changes and no new commits; branch ${run.branch} deleted.`;
}
