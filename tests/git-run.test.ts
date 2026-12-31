// 受信项目里按命令运行 git:/diff 的工作树页。门槛不过时一个进程都不启动;
// 受信时三组文件与本会话标记正确;仓库配置里的 fsmonitor 与外部 diff 不运行;超时与输出上限给出说明。
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCommonArgs } from "../cli/args.js";
import {
  changeAt,
  changesAfter,
  configureFileHistory,
  type FileChange,
  fileHistoryHook,
  lastRestore,
  planRestore,
  restoreFiles,
  sessionDiff,
} from "../cli/file-history.js";
import {
  type GitSpawn,
  gitAccess,
  mainCheckout,
  reviewChanges,
  runGit,
  workingTree,
} from "../cli/git-run.js";
import {
  mirrorWorktreeTrust,
  projectTrustDecision,
  projectTrustKey,
} from "../cli/project-trust.js";
import { createShellTracker, shellTrackingOff, trackShell } from "../cli/shell-changes.js";
import { createBashTool } from "../cli/tools/bash.js";
import { createWriteTool, realPath } from "../cli/tools/fs.js";
import { createTuiApp } from "../cli/tui-app.js";
import { closeWorktree, openWorktree } from "../cli/worktree.js";
import { EventLog } from "../src/log.js";
import type { Provider } from "../src/provider.js";
import { textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

/** git 读不到真实用户目录的配置。 */
function gitEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "", HOME: home };
}

function makeRepo(prefix: string): { root: string; env: NodeJS.ProcessEnv } {
  const root = testDirectory(prefix);
  const home = join(root, ".home-outside");
  mkdirSync(home);
  const env = { ...gitEnv(home), GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  writeFileSync(join(root, ".gitignore"), ".home-outside/\n");
  writeFileSync(join(root, "a.txt"), "one\n");
  writeFileSync(join(root, "b.txt"), "two\n");
  git("add", ".");
  git("commit", "-qm", "init");
  writeFileSync(join(root, "a.txt"), "one\nstaged\n");
  git("add", "a.txt");
  writeFileSync(join(root, "b.txt"), "two\nunstaged\n");
  writeFileSync(join(root, "c.txt"), "new\n");
  return { root, env: gitEnv(home) };
}

const write = defineTool({
  name: "write",
  description: "Write.",
  parameters: Type.Object({ path: Type.String() }),
  async execute() {
    return textResult("ok");
  },
});

function boot(
  cwd: string,
  deps: { trust?: string; env: NodeJS.ProcessEnv; spawned: string[][]; children?: ChildProcess[] },
) {
  const log = EventLog.create([
    { type: "session/start", at: "t", model: "m", system: "sys" },
    { type: "user/message", at: "t", text: "change b" },
    {
      type: "assistant/message",
      at: "t",
      text: "",
      toolCalls: [{ id: "w1", name: "write", args: { path: "b.txt" } }],
      stopReason: "tool",
    },
    { type: "tool/result", at: "t", callId: "w1", name: "write", content: "ok", isError: false },
  ]);
  const counting: GitSpawn = (file, args, options) => {
    deps.spawned.push(args);
    const child = spawn(file, args, options);
    deps.children?.push(child);
    return child;
  };
  const provider: Provider = {
    model: "m",
    async complete() {
      return { text: "ok", toolCalls: [], stopReason: "end" };
    },
  };
  const app = createTuiApp({
    terminal: new VirtualTerminal(110, 80),
    log,
    provider,
    tools: [write],
    cwd,
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    onExit: () => {},
    projectTrust: deps.trust ? { trust: true, trustRoot: deps.trust } : {},
    git: { spawn: counting, env: deps.env },
  });
  const page = () => app.dialogLines().map(stripAnsi).join("\n");
  return { app, page };
}

const settle = async (page: () => string) => {
  for (let i = 0; i < 200 && page().includes("Reading git…"); i++)
    await new Promise((r) => setTimeout(r, 10));
};

describe("/diff 工作树页", () => {
  afterEach(() => vi.useRealTimers());

  it("受信仓库:三组文件与本会话标记;不切页、未受信、只信子目录、.git 是文件时不启动 git", async () => {
    const { root, env } = makeRepo("git-trusted-");
    const spawned: string[][] = [];
    const { app, page } = boot(root, { trust: projectTrustKey(root), env, spawned });
    await app.command("/diff");
    expect(page()).toContain("[This session]");
    app.dialogInput("\x1b");
    // 只看会话页:一个 git 进程都没有。
    expect(spawned).toEqual([]);
    await app.command("/diff");
    app.dialogInput("\t");
    await settle(page);
    const text = page();
    expect(text).toContain("[Working tree]");
    expect(text).toMatch(/Staged · 1 file\n M a\.txt {2}\+1 −0 · outside this session\n/);
    expect(text).toMatch(/Unstaged · 1 file\n M b\.txt {2}\+1 −0 · this session\n/);
    expect(text).toMatch(
      /Untracked · 1 file\n c\.txt {2}\+1 −0 · outside this session\n +1 \+ new/,
    );
    expect(text).toContain("3 files · +3 −0 · git in");
    // 第一条让 git 自己找仓库:指定了 git 目录它就不查属主。之后每条命令都钉住仓库并带上固定参数。
    const looks = (args: string[]) => args.includes("--show-toplevel");
    const rest = spawned.filter((args) => !looks(args));
    expect(looks(spawned[0] ?? [])).toBe(true);
    for (const args of spawned.filter(looks)) expect(args.join(" ")).not.toContain("--git-dir=");
    expect(rest.length).toBeGreaterThan(0);
    for (const args of rest)
      expect(args.slice(0, 6)).toEqual([
        "--no-pager",
        "--no-optional-locks",
        "-C",
        root,
        `--git-dir=${join(root, ".git")}`,
        `--work-tree=${root}`,
      ]);
    // 同一个文件既有暂存的又有没暂存的改动:批注跟着写它的那一行,在那里删得掉。
    writeFileSync(join(root, "a.txt"), "one\nstaged\nlater\n");
    app.dialogInput("\x1b");
    await app.command("/diff");
    app.dialogInput("\t");
    await settle(page);
    for (let i = 0; i < 40 && !/›.*\+ later/.test(page()); i++) app.dialogInput("\x1b[B");
    for (const key of ["c", "my comment", "\r"]) app.dialogInput(key);
    expect(page()).toMatch(/\+ later\n +┃ my comment/);
    app.dialogInput("x");
    expect(page()).not.toContain("my comment");
    app.stop();

    const refused = async (cwd: string, trust: string | undefined, message: string) => {
      const count: string[][] = [];
      const view = boot(cwd, { ...(trust && { trust }), env, spawned: count });
      await view.app.command("/diff");
      view.app.dialogInput("\t");
      await settle(view.page);
      // 临时目录的路径长,提示会折行,也会从路径中间断开:比较时两边都去掉空白。
      expect(view.page().replace(/\s+/g, "")).toContain(message.replace(/\s+/g, ""));
      // 分支页同一道门槛。
      view.app.dialogInput("\t");
      expect(view.page()).toContain("[Branch]");
      expect(view.page().replace(/\s+/g, "")).toContain(message.replace(/\s+/g, ""));
      expect(count).toEqual([]);
      view.app.stop();
    };
    await refused(root, undefined, `Git runs only in trusted projects. ${root} is not trusted.`);
    const sub = join(root, "sub");
    mkdirSync(sub);
    await refused(
      sub,
      projectTrustKey(sub),
      "Trusting a subfolder does not cover the repository's own configuration.",
    );
    // 链接工作树:主检出受信时照常读;只信工作树目录、gitdir 不在 .git/worktrees 下、commondir 指向别处都拒绝。
    const linked = join(testDirectory("git-linked-"), "lw");
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", linked], {
      cwd: root,
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1" },
    });
    const seen: string[][] = [];
    const accepted = boot(linked, { trust: projectTrustKey(root), env, spawned: seen });
    await accepted.app.command("/diff");
    accepted.app.dialogInput("\t");
    await settle(accepted.page);
    expect(accepted.page()).toContain("[Working tree]");
    expect(seen[1]).toContain(`--git-dir=${realPath(join(root, ".git", "worktrees", "lw"))}`);
    accepted.app.stop();
    await refused(linked, projectTrustKey(linked), "Trusting the worktree folder does not cover");
    const outside = testDirectory("git-gitdir-");
    writeFileSync(join(outside, ".git"), `gitdir: ${join(root, ".git")}\n`);
    await refused(
      outside,
      projectTrustKey(root),
      "which is not inside a repository's .git/worktrees",
    );
    // commondir 伪造成另一个仓库的 .git:主检出受信也不认。
    const forged = testDirectory("git-forged-");
    const fakeDir = join(root, ".git", "worktrees", "fake");
    mkdirSync(fakeDir, { recursive: true });
    writeFileSync(join(fakeDir, "commondir"), `${join(forged, "evil", ".git")}\n`);
    writeFileSync(join(fakeDir, "gitdir"), `${join(forged, ".git")}\n`);
    mkdirSync(join(forged, "evil", ".git"), { recursive: true });
    writeFileSync(join(forged, ".git"), `gitdir: ${fakeDir}\n`);
    await refused(forged, projectTrustKey(root), "does not lead back to");
  });

  it("分支页等于 git diff $(git merge-base HEAD main):提交过与没提交的都在,未跟踪的只报数;本地与 origin 取近的;没有基准时说一行", async () => {
    const { root, env } = makeRepo("git-branch-");
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        env: { ...env, GIT_CONFIG_NOSYSTEM: "1" },
        stdio: "pipe",
      }).toString();
    git("commit", "-qam", "main work");
    git("checkout", "-qb", "topic");
    writeFileSync(join(root, "a.txt"), "one\ntopic\n");
    git("commit", "-qam", "topic work");
    writeFileSync(join(root, "b.txt"), "two\nunstaged\nnot committed\n");
    // main 之后又走了一步:那一步不在分支的改动里。
    git(
      "update-ref",
      "refs/heads/main",
      git("commit-tree", "-p", "main", "-m", "later", "main^{tree}").trim(),
    );
    const spawned: string[][] = [];
    const show = async () => {
      const { app, page } = boot(root, { trust: projectTrustKey(root), env, spawned });
      await app.command("/diff");
      app.dialogInput("\t");
      app.dialogInput("\t");
      await settle(page);
      const shown = page();
      app.stop();
      return shown;
    };
    const base = git("merge-base", "HEAD", "main").trim();
    const counts = (from: string) =>
      git("diff", "--numstat", from)
        .trim()
        .split("\n")
        .map((line) => line.split("\t"))
        .map(([added, removed, path]) => `M ${path}  +${added} −${removed}`);
    const heads = (page: string) => page.match(/^ M \S+ {2}\+\d+ −\d+/gm)?.map((row) => row.trim());
    const text = await show();
    expect(heads(text)).toEqual(counts(base));
    expect(heads(text)).toHaveLength(2);
    expect(text).toContain(`since main at ${base.slice(0, 8)}`);
    expect(text.replace(/\s+/g, " ")).toContain("1 untracked file not included");
    // origin/main 停在分支已有的提交上:离得更近,用它。
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(heads(await show())).toEqual(counts("HEAD"));
    git("update-ref", "-d", "refs/remotes/origin/main");
    git("branch", "-m", "main", "other");
    expect((await show()).replace(/\s+/g, " ")).toContain("No base branch found");
  });

  it("仓库配置里的 fsmonitor、外部 diff、pager 与钩子不运行", async () => {
    const { root, env } = makeRepo("git-hostile-");
    const marker = join(root, ".home-outside", "ran");
    const script = join(root, ".home-outside", "mark.sh");
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(script, 0o755);
    const config = (key: string) =>
      execFileSync("git", ["config", key, script], {
        cwd: root,
        env: { ...env, GIT_CONFIG_NOSYSTEM: "1" },
      });
    for (const key of ["core.fsmonitor", "diff.external", "core.pager", "pager.diff"]) config(key);
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "hooks", "post-index-change"), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(root, ".git", "hooks", "post-index-change"), 0o755);
    const result = await workingTree(mainCheckout(root), { env });
    expect(result.ok && result.tree.unstaged.map((file) => file.path)).toEqual(["b.txt"]);
    // /review 的命令(rev-parse、diff 对提交、ls-files、ls-tree、cat-file)同样不运行它们;
    // 过大的未跟踪文件只给大小,不读正文。
    expect(existsSync(marker)).toBe(false);
    // 准备提交本身不能跑仓库里埋的程序:关掉 fsmonitor 与钩子再提交。
    writeFileSync(join(root, "REVIEW.md"), "rules\n");
    // 目录名以 pathspec 魔法开头(:(glob)、:/):规则按字面路径查,不报错,也不读成顶层的 x/REVIEW.md。
    // Windows 的文件名不能带冒号,那里只查根的规则。
    const magic = process.platform !== "win32";
    const dirs = magic ? [":(glob)d", "x", ":/x"] : ["x"];
    for (const dir of dirs) mkdirSync(join(root, dir), { recursive: true });
    if (magic) writeFileSync(join(root, ":(glob)d", "REVIEW.md"), "glob rules\n");
    writeFileSync(join(root, "x", "REVIEW.md"), "top x rules\n");
    const safe = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
        { cwd: root, env: { ...env, GIT_CONFIG_NOSYSTEM: "1" } },
      );
    safe(
      "--literal-pathspecs",
      "add",
      "REVIEW.md",
      "x/REVIEW.md",
      ...(magic ? [":(glob)d/REVIEW.md"] : []),
    );
    safe("commit", "-qm", "rules");
    if (magic) {
      writeFileSync(join(root, ":(glob)d", "n.txt"), "n\n");
      writeFileSync(join(root, ":/x", "n.txt"), "n\n");
    }
    writeFileSync(join(root, "big.txt"), "x".repeat(60 * 1024));
    const review = await reviewChanges(mainCheckout(root), {}, { env });
    if (!review.ok) throw new Error(review.message);
    // 那次提交带走了暂存的 a.txt:对 HEAD 只剩未暂存的 b.txt。
    expect(review.changes.tracked.map((f) => [f.status, f.path])).toEqual([["M", "b.txt"]]);
    expect(review.changes.untracked).toContainEqual({
      path: "big.txt",
      status: "?",
      bytes: 60 * 1024,
      note: "Content not shown: over 50 KiB.",
    });
    // ls-tree 按树里的顺序列出。
    expect(review.changes.rules).toEqual([
      ...(magic ? [{ path: ":(glob)d/REVIEW.md", text: "glob rules\n", bytes: 11 }] : []),
      { path: "REVIEW.md", text: "rules\n", bytes: 6 },
    ]);
    expect(existsSync(marker)).toBe(false);
    // /review -- PATH:路径在 -- 之后按字面传,--output=… 不是选项,带 * 的名字不是通配(Windows 的文件名不能带 *)。
    writeFileSync(join(root, "--output=out.txt"), "o\n");
    if (magic) for (const name of ["s*.txt", "sa.txt"]) writeFileSync(join(root, name), "s\n");
    const literal = ["--output=out.txt", ...(magic ? ["s*.txt"] : [])];
    const scoped = await reviewChanges(mainCheckout(root), { paths: literal }, { env });
    if (!scoped.ok) throw new Error(scoped.message);
    expect(scoped.changes.tracked).toEqual([]);
    expect(scoped.changes.untracked.map((f) => f.path).sort()).toEqual(literal.sort());
    expect(existsSync(join(root, "out.txt"))).toBe(false);
    // 还没有提交的仓库:对空树比较,暂存的文件算新增,没有规则可读。
    const fresh = testDirectory("git-fresh-");
    execFileSync("git", ["init", "-q"], { cwd: fresh, env });
    writeFileSync(join(fresh, "n.txt"), "n\n");
    execFileSync("git", ["add", "n.txt"], { cwd: fresh, env });
    const first = await reviewChanges(mainCheckout(fresh), {}, { env });
    expect(
      first.ok && [first.changes.commit, first.changes.tracked.map((f) => f.status + f.path)],
    ).toEqual([undefined, ["An.txt"]]);
  });

  // Windows 上 git 缺省不建符号链接,类型变更造不出来:这一例只在 POSIX 上跑。
  it.skipIf(process.platform === "win32")(
    "类型变更、合并冲突与要加引号的路径:每个文件配自己的补丁段",
    async () => {
      const root = testDirectory("git-pairing-");
      const env = { ...gitEnv(join(root, ".git")), GIT_CONFIG_NOSYSTEM: "1" };
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: root, env, stdio: "pipe" });
      git("init", "-q", "-b", "main");
      git("config", "user.email", "t@example.invalid");
      git("config", "user.name", "t");
      // 双引号让 git 在段头里给路径加引号。
      const odd = 'q"t.txt';
      const files = { "a.txt": "base\n", "m.txt": "M-OLD\n", [odd]: "Q-OLD\n", t1: "T1\n" };
      for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
      git("add", ".");
      git("commit", "-qm", "init");
      git("checkout", "-qb", "side");
      writeFileSync(join(root, "a.txt"), "side\n");
      git("commit", "-qam", "side");
      git("checkout", "-q", "main");
      writeFileSync(join(root, "a.txt"), "main\n");
      git("commit", "-qam", "main");
      expect(() => git("merge", "-q", "side")).toThrow();
      unlinkSync(join(root, "m.txt"));
      symlinkSync("t1", join(root, "m.txt"));
      writeFileSync(join(root, odd), "Q-NEW\n");
      const tree = await workingTree(mainCheckout(root), { env });
      if (!tree.ok) throw new Error(tree.message);
      const shown = (file: { hunks?: { kind: string; text: string }[][]; note?: string }) =>
        file.hunks?.flat().map((line) => line.kind + line.text) ?? file.note;
      expect(tree.tree.unstaged.map((file) => [file.status, file.path, shown(file)])).toEqual([
        ["U", "a.txt", ["+<<<<<<< HEAD", "+main", "+=======", "+side", "+>>>>>>> side"]],
        ["T", "m.txt", ["-M-OLD", "+t1"]],
        ["M", odd, ["-Q-OLD", "+Q-NEW"]],
      ]);
      // 已暂存一侧的未合并路径没有补丁段:只有它说明配不上,其余照常。
      expect(tree.tree.staged.map((file) => [file.path, file.note])).toEqual([
        ["a.txt", "Content not shown: the patch could not be matched to this file."],
      ]);
      const review = await reviewChanges(mainCheckout(root), {}, { env });
      if (!review.ok) throw new Error(review.message);
      expect(
        review.changes.tracked.map((file) => [
          file.path,
          /^-M-OLD$[\s\S]*^\+t1$/m.test(file.text ?? ""),
        ]),
      ).toEqual([
        ["a.txt", false],
        ["m.txt", true],
        [odd, false],
      ]);
      expect(review.changes.tracked.every((file) => file.text !== undefined)).toBe(true);
    },
  );

  it("工作树页读到一半时离开这一页或关掉对话框:git 进程组被杀,切回来重读", async () => {
    const { root, env } = makeRepo("git-leave-");
    // 受信仓库的过滤器照常运行;这里只借它让 git diff 慢下来。
    writeFileSync(join(root, ".gitattributes"), "b.txt filter=slow\n");
    execFileSync("git", ["config", "filter.slow.clean", "sleep 20; cat"], {
      cwd: root,
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1" },
    });
    const spawned: string[][] = [];
    const children: ChildProcess[] = [];
    const { app, page } = boot(root, { trust: projectTrustKey(root), env, spawned, children });
    const slow = async () => {
      for (let i = 0; i < 400 && spawned.length < 4; i++)
        await new Promise((r) => setTimeout(r, 10));
      await new Promise((r) => setTimeout(r, 200));
      const child = children.at(-1);
      expect(child?.exitCode).toBe(null);
      return child as ChildProcess;
    };
    const killed = async (child: ChildProcess) => {
      for (let i = 0; i < 300 && child.signalCode === null && child.exitCode === null; i++)
        await new Promise((r) => setTimeout(r, 10));
      // Windows 用 taskkill 杀进程树,进程以退出码结束,没有信号名。
      if (process.platform === "win32") expect(child.exitCode).not.toBe(null);
      else expect(child.signalCode).toBe("SIGKILL");
    };
    await app.command("/diff");
    app.dialogInput("\t");
    const first = await slow();
    app.dialogInput("\x1b[Z");
    await killed(first);
    expect(page()).toContain("[This session]");
    spawned.length = 0;
    app.dialogInput("\t");
    const second = await slow();
    expect(spawned[0]?.[spawned[0].indexOf("core.quotePath=false") + 1]).toBe("rev-parse");
    app.dialogInput("\x1b");
    await killed(second);
    expect(spawned).toHaveLength(4);
    app.stop();
  }, 20000);

  it("超时 30 秒与 8 MiB 输出上限都停下进程并说明", async () => {
    const root = testDirectory("git-limits-");
    mkdirSync(join(root, ".git"));
    const fake = () => {
      const child = new EventEmitter() as ChildProcess & EventEmitter;
      Object.assign(child, {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        pid: undefined,
        kill: vi.fn(() => true),
      });
      return child;
    };
    vi.useFakeTimers();
    const slow = fake();
    const waiting = runGit(mainCheckout(root), ["diff"], { spawn: () => slow });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(slow.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toEqual({
      ok: false,
      message: "git diff did not finish within 30 s and was stopped.",
    });
    expect(slow.kill).toHaveBeenCalledWith("SIGKILL");
    vi.useRealTimers();

    const loud = fake();
    const reading = runGit(mainCheckout(root), ["diff"], { spawn: () => loud });
    loud.stdout?.emit("data", Buffer.alloc(8 * 1024 * 1024));
    loud.stdout?.emit("data", Buffer.alloc(1));
    expect(await reading).toEqual({
      ok: false,
      message:
        "git diff printed more than 8 MiB; stopped reading. Run it in a shell to see all of it.",
    });
    expect(loud.kill).toHaveBeenCalledWith("SIGKILL");
  });
});

describe("shell 命令前后的改动", () => {
  /** 真 git、真 bash:files 提交进一个受信仓库,会话文件在仓库外。 */
  function shellScene(files: Record<string, string>, config: Record<string, string> = {}) {
    const root = testDirectory("shell-");
    const outside = testDirectory("shell-session-");
    const env = gitEnv(outside);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, env, stdio: "pipe" }).toString();
    git("init", "-q", "-b", "main");
    const settings = { "user.email": "t@example.invalid", "user.name": "t", ...config };
    for (const [key, value] of Object.entries({ "core.autocrlf": "false", ...settings }))
      git("config", key, value);
    const put = (path: string, text: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    for (const [path, text] of Object.entries(files)) put(path, text);
    git("add", ".");
    git("commit", "-qm", "init");
    const log = new EventLog(join(outside, "s.jsonl"));
    const spawned: string[][] = [];
    const spawnGit: GitSpawn = (file, args, options) => {
      spawned.push(args);
      return spawn(file, args, options);
    };
    const tracked = (trust = projectTrustKey(root), cwd = root, run: GitSpawn = spawnGit) =>
      trackShell(
        createBashTool({ cwd }),
        createShellTracker({
          log,
          cwd,
          trust: { trust: true, trustRoot: trust },
          git: { env, spawn: run },
        }),
      );
    const tool = tracked();
    const sh = (command: string, signal = new AbortController().signal) =>
      tool.execute({ command }, { signal, callId: command });
    /** 从 from 起记下的改动:路径 → 改前内容;没有存的给原因。 */
    const changes = (from = 0) =>
      Object.fromEntries(
        log.events.slice(from).flatMap((_, i) => {
          const change = changeAt(log.events, from + i);
          if (change?.by !== "shell") return [];
          const before =
            change.before === undefined
              ? change.skipped
              : change.before && Buffer.from(log.recording?.readBytes(change.before) ?? []);
          return [
            [
              relative(realPath(root), change.path).replaceAll("\\", "/"),
              Buffer.isBuffer(before) ? before.toString("latin1") : before,
            ],
          ];
        }),
      );
    const text = (path: string) =>
      existsSync(join(root, path)) ? readFileSync(join(root, path), "latin1") : null;
    return { root, env, git, put, log, spawned, tracked, sh, changes, text };
  }

  it("改、删、改名、新建、提交与切分支都记下改前内容并能逐字节恢复;原来就脏的取命令前那份;被忽略的不记", async () => {
    const committed = {
      ".gitignore": "*.log\nsecret\n",
      "a.txt": "one\ntwo\n",
      "gone.txt": "gone\n",
      "old name.txt": "moved\n",
      "dirty.txt": "clean\n",
      "c.txt": "c\n",
    };
    const s = shellScene(committed);
    s.put("dirty.txt", "mine, not committed\n");
    s.put("notes.md", "untracked\n");
    s.put("secret", "KEY\n");
    const start = Object.fromEntries(
      [...Object.keys(committed), "notes.md", "secret", "new name.txt", "made.txt"].map((path) => [
        path,
        s.text(path),
      ]),
    );
    const plain = await createBashTool({ cwd: s.root }).execute({ command: "ls; exit 3" }, {
      signal: new AbortController().signal,
    } as never);
    const same = await s.sh("ls; exit 3");
    expect(same.content).toEqual(plain.content);
    expect(s.changes()).toEqual({});
    await s.sh(
      "sed -i.bak 's/two/TWO/' a.txt; rm a.txt.bak gone.txt; git mv 'old name.txt' 'new name.txt'; echo x >> dirty.txt; echo y >> notes.md; echo z > made.txt; echo l > run.log; touch c.txt",
    );
    expect(s.changes()).toEqual({
      "a.txt": "one\ntwo\n",
      "gone.txt": "gone\n",
      "old name.txt": "moved\n",
      "new name.txt": null,
      "dirty.txt": "mine, not committed\n",
      "notes.md": "untracked\n",
      "made.txt": null,
    });
    const restore = async (undoes?: string) => {
      const last = undoes ? lastRestore(s.log.events)?.changes : undefined;
      const plan = planRestore(s.log.events, last ?? changesAfter(s.log.events, -1), s.root, {
        undo: last !== undefined,
      });
      expect(plan.files.map((file) => file.reason)).toEqual(plan.files.map(() => undefined));
      return restoreFiles(s.log, plan.files, new Set(plan.files.map((file) => file.path)), {
        cwd: s.root,
        point: "start",
        ...(undoes && { undoes }),
      });
    };
    const asBefore = () => {
      for (const [path, text] of Object.entries(start))
        expect([path, s.text(path)]).toEqual([path, text]);
    };
    const { id, files } = await restore();
    expect(files).toHaveLength(7);
    asBefore();
    await restore(id);
    expect(s.text("made.txt")).toBe("z\n");
    // 改完就提交、切到另一个分支再回来:状态里是干净的,改动照样记下。只提交不算改动。
    let from = s.log.events.length;
    await s.sh("git add -A; git commit -qm all");
    expect(s.changes(from)).toEqual({});
    await s.sh("echo more >> c.txt; git commit -qam more");
    expect(s.changes(from)).toEqual({ "c.txt": "c\n" });
    from = s.log.events.length;
    await s.sh("git checkout -q -b side HEAD~2");
    expect(s.changes(from)).toMatchObject({ "c.txt": "c\nmore\n", "made.txt": "z\n" });
    // 不再忽略的文件早就在那里:当成新建的话,恢复会把它删掉。
    from = s.log.events.length;
    await s.sh("echo '*.log' > .gitignore; git add -f run.log");
    expect(s.changes(from)).toEqual({ ".gitignore": committed[".gitignore"] });

    await restore();
    asBefore();
    s.log.recording?.dispose();
  }, 20000);

  it("恢复不写到仓库外、不删命令前就有的文件,被删的文件照原来的权限放回", async () => {
    const s = shellScene({ "conf.txt": "old\n", "dir/x": "x\n", "to-dir": "file\n" });
    const outside = testDirectory("shell-outside-");
    writeFileSync(join(outside, "shared.txt"), "outside\n");
    mkdirSync(join(outside, "photos"));
    writeFileSync(join(outside, "photos", "only-copy"), "photo\n");
    s.put("key", "KEY\n");
    chmodSync(join(s.root, "key"), 0o600);
    await new Promise((done) => setTimeout(done, 2100));
    await s.sh(
      `ln -f '${join(outside, "shared.txt")}' conf.txt; mv '${join(outside, "photos")}' .; rm key; echo new > made`,
    );
    const plan = planRestore(s.log.events, changesAfter(s.log.events, -1), s.root);
    expect(plan.files.map((file) => [basename(file.path), file.state])).toEqual([
      ["conf.txt", "changed"],
      ["key", "ready"],
      ["made", "ready"],
      ["only-copy", "unsaved"],
    ]);
    await restoreFiles(s.log, plan.files, new Set(plan.files.map((file) => file.path)), {
      cwd: s.root,
      point: "start",
    });
    expect(readFileSync(join(outside, "shared.txt"), "utf8")).toBe("outside\n");
    expect([s.text("photos/only-copy"), s.text("key"), s.text("made")]).toEqual([
      "photo\n",
      "KEY\n",
      null,
    ]);
    if (process.platform !== "win32")
      expect(statSync(join(s.root, "key")).mode & 0o777).toBe(0o600);
    // 目录换成同名文件、文件换成同名目录:照样记下,/diff 读得出来,也放得回去。
    const from = s.log.events.length;
    await s.sh("rm -r dir to-dir; echo file > dir; mkdir to-dir; echo y > to-dir/y");
    expect(s.changes(from)).toEqual({
      dir: null,
      "dir/x": "x\n",
      "to-dir": "file\n",
      "to-dir/y": null,
    });
    const indices = changesAfter(s.log.events, from - 1);
    const store = s.log.recording as NonNullable<typeof s.log.recording>;
    for (const index of indices)
      expect(() => sessionDiff(store, changeAt(s.log.events, index) as FileChange)).not.toThrow();
    const swapped = planRestore(s.log.events, indices, s.root).files;
    await restoreFiles(s.log, swapped, new Set(swapped.map((file) => file.path)), {
      cwd: s.root,
      point: "swap",
    });
    expect([s.text("dir/x"), s.text("to-dir")]).toEqual(["x\n", "file\n"]);
    s.log.recording?.dispose();
  }, 20000);

  it("换行转换:只在能证明与原来逐字节相同时才存;过滤器改写过的标成没有保存", async () => {
    const s = shellScene(
      { "crlf.txt": "a\r\nb\r\n", "lf.txt": "a\nb\n", "mixed.txt": "a\r\nb\n", "f.dat": "x\n" },
      { "core.autocrlf": "true", "core.safecrlf": "false" },
    );
    s.put(".gitattributes", "*.dat filter=rot\n");
    s.git("config", "filter.rot.clean", "tr x y");
    s.git("config", "filter.rot.smudge", "tr y x");
    s.git("add", ".");
    s.git("add", "--renormalize", ".");
    s.git("commit", "-qm", "filter");
    await s.sh("for f in crlf.txt lf.txt mixed.txt f.dat; do echo more >> $f; done");
    expect(s.changes()).toEqual({
      "crlf.txt": "a\r\nb\r\n",
      "lf.txt": "a\nb\n",
      "mixed.txt": "the exact bytes are not in git",
      "f.dat": "the exact bytes are not in git",
    });
    s.log.recording?.dispose();
  }, 20000);

  it("并行的两次命令与 write:同一处改动只记一次;打断与超时的命令也收尾", async () => {
    const s = shellScene({ "a.txt": "a\n", "b.txt": "b\n", "w.txt": "w\n" });
    const write = createWriteTool(s.root, { beforeWrite: fileHistoryHook(s.log) });
    const both = Promise.all([
      s.sh("echo 1 >> a.txt; sleep 0.8"),
      s.sh("sleep 0.5; echo 2 >> b.txt"),
    ]);
    await vi.waitFor(() => expect(s.text("a.txt")).toBe("a\n1\n"), 10_000);
    await write.execute(
      { path: "w.txt", content: "written\n" },
      { signal: new AbortController().signal },
    );
    await both;
    const recorded = s.log.events.flatMap((_, i) => {
      const change = changeAt(s.log.events, i);
      return change ? [[change.by, basename(change.path)]] : [];
    });
    expect(recorded.sort()).toEqual([
      ["shell", "a.txt"],
      ["shell", "b.txt"],
      ["write", "w.txt"],
    ]);
    // 命令期间 write 写过、命令又改回原样:磁盘上最后那份仍是 Clarook 的,恢复时不当成用户改过。
    const back = s.sh(
      "touch started; until [ -e go ]; do sleep 0.05; done; rm go started; echo written > w.txt",
    );
    await vi.waitFor(() => expect(s.text("started")).toBe(""), 10_000);
    await write.execute(
      { path: "w.txt", content: "again\n" },
      { signal: new AbortController().signal },
    );
    s.put("go", "");
    await back;
    expect(
      planRestore(s.log.events, changesAfter(s.log.events, -1), s.root).files.map((f) => f.state),
    ).toEqual(["ready", "ready", "ready"]);
    // 两次命令之间用户自己的改动不算下一条命令的。
    const from = s.log.events.length;
    s.put("b.txt", "user\n");
    await s.sh("true");
    expect(s.changes(from)).toEqual({});
    const stop = new AbortController();
    const running = s.sh("echo late > stopped.txt; sleep 30", stop.signal);
    await vi.waitFor(() => expect(s.text("stopped.txt")).toBe("late\n"), 10_000);
    stop.abort();
    await expect(running).rejects.toThrow("command interrupted");
    expect(s.changes(from)).toEqual({ "stopped.txt": null });
    s.log.recording?.dispose();
  }, 20000);

  it("未受信、不是仓库、fileHistory 关着时不启动 git;一次改动过多只记一条;git 失败后停用,命令照常", async () => {
    const s = shellScene({ "a.txt": "a\n" });
    const signal = new AbortController().signal;
    const elsewhere = testDirectory("shell-plain-");
    await s.tracked("/not/this").execute({ command: "echo 1 >> a.txt" }, { signal });
    await s
      .tracked(projectTrustKey(elsewhere), elsewhere)
      .execute({ command: "echo 1 > n.txt" }, { signal });
    configureFileHistory(s.log, false);
    await s.sh("echo 1 >> a.txt");
    configureFileHistory(s.log, true);
    expect(s.spawned).toEqual([]);
    expect(s.log.events).toEqual([]);

    await s.sh("mkdir many; for i in $(seq 501); do : > many/$i; done");
    expect(s.log.events.map((e) => e.type === "ext/event" && [e.kind, e.payload.files])).toEqual([
      ["overflow", 501],
    ]);
    const trust = { trust: true, trustRoot: projectTrustKey(s.root) };
    expect(shellTrackingOff(s.log, s.root, trust)).toBeUndefined();
    const broken: GitSpawn = (_file, _args, options) =>
      spawn(process.execPath, ["-e", "console.error('fatal: broken'); process.exit(1)"], options);
    const out = await s
      .tracked(undefined, s.root, broken)
      .execute({ command: "echo still runs" }, { signal });
    expect(out.content).toEqual([{ type: "text", text: "still runs" }]);
    expect(shellTrackingOff(s.log, s.root, trust)).toContain("fatal: broken");
    const before = s.spawned.length;
    await s.sh("echo 2 >> a.txt");
    expect(s.spawned).toHaveLength(before);
    s.log.recording?.dispose();
  }, 20000);
});

describe("--worktree", () => {
  const home = process.cwd();
  // 退出检查会把进程目录切回主检出(Windows 删不掉当前目录):每例之后切回来。
  afterEach(() => process.chdir(home));
  const counting =
    (spawned: string[][]): GitSpawn =>
    (file, args, options) => {
      spawned.push(args);
      return spawn(file, args, options);
    };
  const plain =
    (root: string, env: NodeJS.ProcessEnv) =>
    (...args: string[]) => {
      const done = spawnSync("git", args, {
        cwd: root,
        env: { ...env, GIT_CONFIG_NOSYSTEM: "1" },
        encoding: "utf8",
      });
      if (done.status !== 0)
        throw new Error(
          `git ${args.join(" ")} exited ${done.status} ${done.error ?? ""}\nstdout: ${done.stdout}\nstderr: ${done.stderr}`,
        );
      return done.stdout.trim();
    };

  it("受信仓库:建在 .clarook/worktrees、从子目录进同一子目录;无改动退出删掉,有改动或新提交留下;同名复用", async () => {
    const { root, env } = makeRepo("wt-trusted-");
    const git = plain(root, env);
    mkdirSync(join(root, "d"));
    writeFileSync(join(root, "d", "f.txt"), "f\n");
    git("add", "d/f.txt");
    git("commit", "-qm", "d");
    const before = git("status", "--porcelain");
    const choice = { trust: true, trustRoot: projectTrustKey(root) };
    const spawned: string[][] = [];
    const opts = { env, spawn: counting(spawned) };
    const opened = await openWorktree(join(root, "d"), "a", choice, opts);
    if (!opened.ok) throw new Error(opened.message);
    const dir = join(root, ".clarook", "worktrees", "a");
    expect(opened.run).toMatchObject({
      dir,
      cwd: join(dir, "d"),
      branch: "worktree-a",
      from: "main",
      created: true,
    });
    expect(git("worktree", "list", "--porcelain")).toContain(`branch refs/heads/worktree-a`);
    expect(realPath(git("-C", dir, "rev-parse", "--show-toplevel"))).toBe(realPath(dir));
    // 主检出的 git status 一行都没多。
    expect(git("status", "--porcelain")).toBe(before);
    // 项目许可:这次运行里工作树内的目录按主检出的同一路径查;不映射时工作树是一个没记过的目录。
    expect(projectTrustDecision(dir, choice)).toBe("ask");
    mirrorWorktreeTrust(dir, root);
    expect(projectTrustKey(join(dir, "d"))).toBe(projectTrustKey(join(root, "d")));
    expect(projectTrustDecision(dir, choice)).toBe("trust");
    mirrorWorktreeTrust(undefined);
    expect(await closeWorktree(opened.run, opts)).toBe(
      "Worktree a removed: no changes and no new commits; branch worktree-a deleted.",
    );
    expect(existsSync(dir)).toBe(false);
    expect(git("branch", "--list", "worktree-a")).toBe("");

    // 未提交的文件:留下,说出路径与分支;同名再开是复用。
    const b = await openWorktree(root, "b", choice, opts);
    if (!b.ok) throw new Error(b.message);
    writeFileSync(join(b.run.dir, "new.txt"), "n\n");
    const kept = await closeWorktree(b.run, opts);
    expect(kept.split("\n")[0]).toBe(
      `Worktree kept (uncommitted or untracked files): ${b.run.dir} on branch worktree-b`,
    );
    expect(kept).toContain("merge worktree-b");
    const again = await openWorktree(root, "b", choice, opts);
    expect(again.ok && again.run.created).toBe(false);
    // 新提交:留下。
    const c = await openWorktree(root, "c", choice, opts);
    if (!c.ok) throw new Error(c.message);
    writeFileSync(join(c.run.dir, "c.txt"), "c\n");
    plain(c.run.dir, env)("add", "c.txt");
    plain(c.run.dir, env)("-c", "core.hooksPath=/dev/null", "commit", "-qm", "c");
    expect((await closeWorktree(c.run, opts)).split("\n")[0]).toBe(
      `Worktree kept (1 new commit): ${c.run.dir} on branch worktree-c`,
    );
    expect(git("branch", "--list", "worktree-c")).toContain("worktree-c");
    // 标了 assume-unchanged 的文件 git status 不报:改动不能随工作树一起删掉。
    const f = await openWorktree(root, "f", choice, opts);
    if (!f.ok) throw new Error(f.message);
    plain(f.run.dir, env)("update-index", "--assume-unchanged", "a.txt");
    writeFileSync(join(f.run.dir, "a.txt"), "edited\n");
    expect((await closeWorktree(f.run, opts)).split("\n")[0]).toContain(
      "Worktree kept (a.txt is marked assume-unchanged",
    );
    // .worktreeinclude:只带既匹配又被忽略的文件;没改过就不挡住退出时的删除,改过就留下。
    writeFileSync(join(root, ".gitignore"), ".home-outside/\n.env\nconfig/\n");
    writeFileSync(join(root, ".worktreeinclude"), ".env\nconfig/secret.json\nc.txt\nb.txt\n");
    writeFileSync(join(root, ".env"), "KEY=1\n");
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config", "secret.json"), "{}");
    writeFileSync(join(root, "config", "other.json"), "{}");
    const g = await openWorktree(root, "g", choice, opts);
    if (!g.ok) throw new Error(g.message);
    expect(g.run.copied).toEqual([".env", "config/secret.json"]);
    expect(g.run.notCopied).toBeUndefined();
    expect(readFileSync(join(g.run.dir, ".env"), "utf8")).toBe("KEY=1\n");
    // 新工作树里的 .gitignore 是提交里那份:先换成会忽略这些文件的一份,与用户提交过它时一样。
    plain(g.run.dir, env)("config", "core.excludesFile", join(root, ".gitignore"));
    expect(await closeWorktree(g.run, opts)).toContain("Worktree g removed");
    const h = await openWorktree(root, "h", choice, opts);
    if (!h.ok) throw new Error(h.message);
    writeFileSync(join(h.run.dir, ".env"), "KEY=2\n");
    expect(await closeWorktree(h.run, opts)).toContain("Worktree kept (uncommitted or untracked");
    // 同时起两个会话:自动名字各拿各的;同一个新名字只有一个建成,没建成的一方不动它。
    const pair = await Promise.all([
      openWorktree(root, undefined, choice, opts),
      openWorktree(root, undefined, choice, opts),
    ]);
    const dirs = pair.map((one) => (one.ok ? one.run.dir : one.message));
    expect(new Set(dirs).size).toBe(2);
    expect(dirs.every((dir) => existsSync(join(dir, ".git")))).toBe(true);
    const race = await Promise.all([
      openWorktree(root, "race", choice, opts),
      openWorktree(root, "race", choice, opts),
    ]);
    const winner = race.find((one) => one.ok);
    expect(winner?.ok && existsSync(join(winner.run.dir, ".git"))).toBe(true);
    // 游离 HEAD 上提交、再切回分支:提交只在工作树 HEAD 的 reflog 里,删掉工作树就丢了,所以留下。
    const e = await openWorktree(root, "e", choice, opts);
    if (!e.ok) throw new Error(e.message);
    const inE = plain(e.run.dir, env);
    inE("-c", "core.hooksPath=/dev/null", "checkout", "-q", "--detach");
    inE("-c", "core.hooksPath=/dev/null", "commit", "-q", "--allow-empty", "-m", "detached");
    inE("-c", "core.hooksPath=/dev/null", "checkout", "-q", "worktree-e");
    expect((await closeWorktree(e.run, opts)).split("\n")[0]).toBe(
      `Worktree kept (1 commit only in its reflog, made on a detached HEAD or undone with reset): ${e.run.dir} on branch worktree-e`,
    );
  });

  it("未受信、只信子目录、从链接工作树启动、名字不合法:一行原因,一个 git 进程都不启动;别的仓库的工作树、链接的名字与子目录不被接手", async () => {
    const { root, env } = makeRepo("wt-refused-");
    const spawned: string[][] = [];
    const opts = { env, spawn: counting(spawned) };
    const sub = join(root, "sub");
    mkdirSync(sub);
    const linked = join(testDirectory("wt-linked-"), "lw");
    plain(root, env)("-c", "core.hooksPath=/dev/null", "worktree", "add", "-q", linked);
    const cases: [string, string | undefined, object, string][] = [
      [root, "a", {}, `is not trusted`],
      [sub, "a", { trust: true, trustRoot: projectTrustKey(sub) }, "Trusting a subfolder"],
      [linked, "a", { trust: true }, "is a linked worktree or submodule checkout"],
      [root, "bad name", { trust: true }, "is not valid"],
    ];
    for (const [start, name, choice, reason] of cases) {
      const result = await openWorktree(start, name, choice, opts);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain(reason);
        expect(result.message).not.toContain("\n");
      }
    }
    expect(spawned).toEqual([]);
    expect(() => parseCommonArgs(["--worktree", "a..b"])).toThrow("is not valid");
    expect(parseCommonArgs(["--worktree", "--trust"])).toMatchObject({
      worktree: true,
      trust: true,
    });
    expect(parseCommonArgs(["--worktree", "x-1"]).worktree).toBe("x-1");

    // 主检出留着 .clarook/worktrees/s 的旧登记,文件夹却换成了另一个仓库的工作树:
    // 打开时拒绝,退出检查留着它,都不在那个仓库的 git 目录里跑命令。
    const choice = { trust: true, trustRoot: projectTrustKey(root) };
    const stale = await openWorktree(root, "s", choice, opts);
    if (!stale.ok) throw new Error(stale.message);
    rmSync(stale.run.dir, { recursive: true, force: true });
    const other = makeRepo("wt-other-");
    // 这一步在 Windows 的 CI 上无输出地失败过一次:带上 git 的跟踪,失败信息里能看到它停在哪。
    plain(other.root, { ...other.env, GIT_TRACE: "1" })(
      "-c",
      "core.hooksPath=/dev/null",
      "worktree",
      "add",
      "-b",
      "worktree-s",
      stale.run.dir,
    );
    spawned.length = 0;
    const foreign = await openWorktree(root, "s", choice, opts);
    expect(!foreign.ok && foreign.message).toContain(`belongs to the repository`);
    expect((await closeWorktree(stale.run, opts)).split("\n")[0]).toContain(
      "it belongs to the repository",
    );
    const otherGitDir = realPath(join(other.root, ".git"));
    expect(spawned.filter((args) => args.some((arg) => arg.includes(otherGitDir)))).toEqual([]);
    expect(existsSync(stale.run.dir)).toBe(true);

    // 符号链接在 Windows 上要管理员权限或开发者模式:这两种只在 POSIX 上造。
    if (process.platform !== "win32") {
      // 名字本身是指向别处工作树的链接:不当复用。
      symlinkSync(linked, join(root, ".clarook", "worktrees", "l"));
      const link = await openWorktree(root, "l", choice, opts);
      expect(!link.ok && link.message).toContain("is not a folder (a link or a file)");
      // 检出的子目录 d 是指向仓库外的链接:从 d/e 启动,会话目录不跟着链接走出工作树。
      const outside = testDirectory("wt-outside-");
      mkdirSync(join(outside, "e"));
      symlinkSync(outside, join(root, "d"));
      plain(root, env)("add", "d");
      plain(root, env)("-c", "core.hooksPath=/dev/null", "commit", "-qm", "link");
      const mapped = await openWorktree(join(root, "d", "e"), "m", choice, opts);
      if (!mapped.ok) throw new Error(mapped.message);
      expect(mapped.run.cwd).toBe(mapped.run.dir);
    }
  });

  it("仓库里埋的 post-checkout 钩子与 fsmonitor 在建、工作树页、删除时都不运行;普通 git worktree add 会运行钩子", async () => {
    const { root, env } = makeRepo("wt-hostile-");
    const marker = join(root, ".home-outside", "ran");
    const script = join(root, ".home-outside", "mark.sh");
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(script, 0o755);
    const git = plain(root, env);
    git("config", "core.fsmonitor", script);
    mkdirSync(join(root, ".git", "hooks"), { recursive: true });
    writeFileSync(join(root, ".git", "hooks", "post-checkout"), `#!/bin/sh\ntouch ${marker}\n`);
    chmodSync(join(root, ".git", "hooks", "post-checkout"), 0o755);
    // 写在配置里的钩子(git 2.54 起)不看 hooksPath;2.55 起才有按事件关的开关。
    const [major = 0, minor = 0] = (/\d+\.\d+/.exec(git("--version"))?.[0] ?? "")
      .split(".")
      .map(Number);
    if (major > 2 || minor !== 54)
      for (const event of ["post-checkout", "post-index-change", "reference-transaction"]) {
        git("config", `hook.mark-${event}.event`, event);
        git("config", `hook.mark-${event}.command`, `touch ${marker}`);
      }
    const choice = { trust: true, trustRoot: projectTrustKey(root) };
    const opened = await openWorktree(root, undefined, choice, {
      env,
      now: new Date(2026, 11, 16, 17, 30),
    });
    if (!opened.ok) throw new Error(opened.message);
    expect(opened.run.name).toBe("wt-1216-1730");
    const access = gitAccess(opened.run.cwd, choice);
    if (!access.ok) throw new Error(access.message);
    const tree = await workingTree(access, { env });
    expect(tree.ok && tree.tree.untracked).toEqual([]);
    expect(await closeWorktree(opened.run, { env })).toContain("removed");
    expect(existsSync(marker)).toBe(false);
    // 检出到一半被中止(Ctrl+C):马上返回,半成的工作树与刚建的分支都撤掉;本来就有的同名分支不动。
    // Windows 上强杀之后文件句柄何时放开不定,只在 POSIX 上断言。
    if (process.platform !== "win32") {
      git("branch", "worktree-mine");
      git("config", "filter.slow.smudge", "sleep 30; cat");
      writeFileSync(join(root, ".git", "info", "attributes"), "a.txt filter=slow\n");
      for (const name of ["half", "mine"]) {
        const stop = new AbortController();
        const slow = openWorktree(root, name, choice, { env, signal: stop.signal });
        const dir = join(root, ".clarook", "worktrees", name);
        if (name === "half") await vi.waitUntil(() => existsSync(join(dir, ".git")), 5000);
        stop.abort();
        expect((await slow).ok).toBe(false);
        expect(existsSync(dir)).toBe(false);
      }
      // git 在登记写到一半时被杀(.git 已有,登记里还缺 HEAD 与 commondir):它自己不肯删这样的工作树。
      const registry = join(root, ".git", "worktrees");
      const stop = new AbortController();
      let adding: ChildProcess | undefined;
      const cut = openWorktree(root, "cut", choice, {
        env,
        signal: stop.signal,
        spawn: (file, args, options) => {
          const child = spawn(file, args, options);
          if (args.includes("add")) adding = child;
          return child;
        },
      });
      await vi.waitUntil(() => existsSync(join(registry, "cut", "index.lock")), 5000);
      adding?.kill("SIGSTOP");
      for (const part of ["HEAD", "commondir"]) rmSync(join(registry, "cut", part));
      stop.abort();
      expect((await cut).ok).toBe(false);
      expect(existsSync(join(root, ".clarook", "worktrees", "cut"))).toBe(false);
      expect(existsSync(registry) ? readdirSync(registry) : []).toEqual([]);
      expect(git("branch", "--list", "worktree-*")).toBe("worktree-mine");
      git("config", "--remove-section", "filter.slow");
    }
    // 对照:同一个仓库里直接 git worktree add,钩子运行。Windows 上钩子要经 Git 自带的 sh,这里只在 POSIX 上断言。
    git("worktree", "add", "-q", join(testDirectory("wt-control-"), "ctl"));
    if (process.platform !== "win32") expect(existsSync(marker)).toBe(true);
  });
});
