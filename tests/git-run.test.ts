// 受信项目里按命令运行 git:/diff 的工作树页。门槛不过时一个进程都不启动;
// 受信时三组文件与本会话标记正确;仓库配置里的 fsmonitor 与外部 diff 不运行;超时与输出上限给出说明。
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type GitSpawn, reviewChanges, runGit, workingTree } from "../cli/git-run.js";
import { projectTrustKey } from "../cli/project-trust.js";
import { createTuiApp } from "../cli/tui-app.js";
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

function boot(cwd: string, deps: { trust?: string; env: NodeJS.ProcessEnv; spawned: string[][] }) {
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
    return spawn(file, args, options);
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
    expect(text).toMatch(/Untracked · 1 file\n c\.txt {2}\+1 −0 · outside this session\n \+ new/);
    expect(text).toContain("3 files · +3 −0 · git in");
    // 每条命令都钉住仓库并带上固定参数。
    expect(spawned.map((args) => args[args.indexOf("core.quotePath=false") + 1])).toEqual([
      "rev-parse",
      "diff",
      "diff",
      "diff",
      "diff",
      "ls-files",
    ]);
    for (const args of spawned)
      expect(args.slice(0, 6)).toEqual([
        "--no-pager",
        "--no-optional-locks",
        "-C",
        root,
        `--git-dir=${join(root, ".git")}`,
        `--work-tree=${root}`,
      ]);
    app.stop();

    const refused = async (cwd: string, trust: string | undefined, message: string) => {
      const count: string[][] = [];
      const view = boot(cwd, { ...(trust && { trust }), env, spawned: count });
      await view.app.command("/diff");
      view.app.dialogInput("\t");
      await settle(view.page);
      expect(view.page()).toContain(message);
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
    const worktree = testDirectory("git-worktree-");
    writeFileSync(join(worktree, ".git"), `gitdir: ${join(root, ".git")}\n`);
    await refused(worktree, projectTrustKey(worktree), "is not a folder (a linked worktree");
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
    const result = await workingTree(root, { env });
    expect(result.ok && result.tree.unstaged.map((file) => file.path)).toEqual(["b.txt"]);
    // /review 的命令(rev-parse、diff 对提交、ls-files、ls-tree、cat-file)同样不运行它们;
    // 过大的未跟踪文件只给大小,不读正文。
    expect(existsSync(marker)).toBe(false);
    // 准备提交本身不能跑仓库里埋的程序:关掉 fsmonitor 与钩子再提交。
    writeFileSync(join(root, "REVIEW.md"), "rules\n");
    const safe = (...args: string[]) =>
      execFileSync(
        "git",
        ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
        { cwd: root, env: { ...env, GIT_CONFIG_NOSYSTEM: "1" } },
      );
    safe("add", "REVIEW.md");
    safe("commit", "-qm", "rules");
    writeFileSync(join(root, "big.txt"), "x".repeat(60 * 1024));
    const review = await reviewChanges(root, undefined, { env });
    if (!review.ok) throw new Error(review.message);
    // 那次提交带走了暂存的 a.txt:对 HEAD 只剩未暂存的 b.txt。
    expect(review.changes.tracked.map((f) => [f.status, f.path])).toEqual([["M", "b.txt"]]);
    expect(review.changes.untracked).toContainEqual({
      path: "big.txt",
      status: "?",
      bytes: 60 * 1024,
      note: "Content not shown: over 50 KiB.",
    });
    expect(review.changes.rules).toEqual([{ path: "REVIEW.md", text: "rules\n", bytes: 6 }]);
    expect(existsSync(marker)).toBe(false);
    // 还没有提交的仓库:对空树比较,暂存的文件算新增,没有规则可读。
    const fresh = testDirectory("git-fresh-");
    execFileSync("git", ["init", "-q"], { cwd: fresh, env });
    writeFileSync(join(fresh, "n.txt"), "n\n");
    execFileSync("git", ["add", "n.txt"], { cwd: fresh, env });
    const first = await reviewChanges(fresh, undefined, { env });
    expect(
      first.ok && [first.changes.commit, first.changes.tracked.map((f) => f.status + f.path)],
    ).toEqual([undefined, ["An.txt"]]);
  });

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
    const waiting = runGit(root, ["diff"], { spawn: () => slow });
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
    const reading = runGit(root, ["diff"], { spawn: () => loud });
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
