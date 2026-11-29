// 审批策略:规则裁决、cwd 之外、拒绝附理由;日志半行恢复;统一入口。
import { spawnSync } from "node:child_process";
import {
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { createReadTool } from "../cli/tools/fs.js";
import { createTuiApp } from "../cli/tui-app.js";
import { ApprovalPrompt } from "../cli/tui-slots.js";
import { Agent } from "../src/agent.js";
import {
  bashPrefixRule,
  DEFAULT_APPROVAL,
  decide,
  describeApproval,
  isBashPrefixRule,
  policyApprove,
  readOnlyApprove,
  sessionRuleMatches,
} from "../src/approval.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testDirectory } from "./helpers/setup.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, ftruncateSync: vi.fn(fs.ftruncateSync) };
});

const ansi = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const plain = (s: string) => s.replace(ansi, "");
const cwd = "C:/work/repo";
const call = (name: string, args: unknown) => ({ id: "c", name, args });

describe("规则裁决", () => {
  it("缺省:只读放行、其余问人;deny 优先;bash 模式匹配整条命令;路径模式匹配相对路径", () => {
    expect(decide(call("read", { path: "a.ts" }), DEFAULT_APPROVAL, cwd).verdict).toBe("allow");
    expect(decide(call("tool_search", { query: "docs" }), DEFAULT_APPROVAL, cwd).verdict).toBe(
      "allow",
    );
    expect(decide(call("mcp__docs__read", {}), DEFAULT_APPROVAL, cwd).verdict).toBe("ask");
    expect(decide(call("bash", { command: "git status" }), DEFAULT_APPROVAL, cwd)).toEqual({
      verdict: "ask",
      reason: "no rule for bash",
    });
    const cfg = {
      ...DEFAULT_APPROVAL,
      allow: [...(DEFAULT_APPROVAL.allow ?? []), "bash:git *", "edit:src/**"],
      deny: ["bash:rm -rf *", "bash:git push*"],
    };
    expect(decide(call("bash", { command: "git status" }), cfg, cwd).verdict).toBe("allow");
    expect(decide(call("bash", { command: "git push origin main" }), cfg, cwd)).toEqual({
      verdict: "deny",
      reason: "deny rule bash:git push*",
    });
    expect(decide(call("bash", { command: "rm -rf /" }), cfg, cwd).verdict).toBe("deny");
    expect(decide(call("edit", { path: "src/a/b.ts" }), cfg, cwd).verdict).toBe("allow");
    expect(decide(call("edit", { path: "tests/a.ts" }), cfg, cwd).verdict).toBe("ask");
    expect(decide(call("edit", { path: "src/../tests/a.ts" }), cfg, cwd).verdict).toBe("ask");
    expect(decide(call("edit", { path: "src/nested/../a.ts" }), cfg, cwd).verdict).toBe("allow");
    expect(
      decide(
        call("read", { path: "src/../README.md" }),
        { allow: ["read"], deny: ["read:src/**"] },
        cwd,
      ).verdict,
    ).toBe("allow");
    expect(
      decide(
        call("edit", { path: "src/a.ts" }),
        { allow: [`edit:${resolve(cwd, "src/**").split("\\").join("/")}`] },
        cwd,
      ).verdict,
    ).toBe("allow");
    expect(decide(call("write", { path: "x" }), { default: "allow" }, cwd).verdict).toBe("allow");
  });

  it("cwd 之外:缺省问,就算 allow 命中;outsideCwd allow 时照规则;deny 时直接拒", () => {
    const outside = call("read", { path: "../secrets.txt" });
    expect(decide(outside, DEFAULT_APPROVAL, cwd)).toEqual({
      verdict: "ask",
      reason: "path outside the working directory",
    });
    expect(decide(outside, { ...DEFAULT_APPROVAL, outsideCwd: "allow" }, cwd).verdict).toBe(
      "allow",
    );
    expect(decide(outside, { ...DEFAULT_APPROVAL, outsideCwd: "deny" }, cwd).verdict).toBe("deny");
    expect(
      decide(call("read", { path: "C:/work/repo/src/a.ts" }), DEFAULT_APPROVAL, cwd).verdict,
    ).toBe("allow");
    const confined = { ...DEFAULT_APPROVAL, outsideCwd: "deny" as const };
    expect(decide(call("read", { path: "..cache/file.txt" }), confined, cwd).verdict).toBe("allow");
    expect(decide(call("read", { path: ".." }), confined, cwd).verdict).toBe("deny");
    expect(describeApproval(DEFAULT_APPROVAL)).toContain("default ask");
  });

  it("命令前缀会话规则:同前缀放行、别的命令不放、复合命令不放;手写规则含义不变", () => {
    const bash = (command: string) => call("bash", { command });
    expect(bashPrefixRule("git status --short")).toBe("bash:git status *");
    expect(bashPrefixRule("ls -la src")).toBe("bash:ls *");
    for (const refused of ["git -C . push", "FOO=1 make", "git status; rm -rf x", "ls | sh"])
      expect(bashPrefixRule(refused)).toBeUndefined();
    // 首词是包装器、shell、解释器或参数能执行与写任意东西的命令,前缀等于放行一切,不给。
    for (const refused of [
      "find . -name x",
      "env FOO=1 ls",
      "/bin/sh -c id",
      "python3.12 -c 1",
      "sudo ls",
      "xargs rm",
      "sed -n 1p f",
      "npx foo",
      "make",
      ". x.sh",
      "trap 'rm x' EXIT",
    ])
      expect(bashPrefixRule(refused), refused).toBeUndefined();
    // 多用途命令里能执行、改写或外发的子命令也不给。
    for (const refused of [
      "npm exec x",
      "pnpm dlx x",
      "bun x.ts",
      "docker run x",
      "kubectl exec x",
      "gh api x",
      "gh repo delete x",
      "git config x",
      "git push",
      "git submodule foreach x",
      "go run .",
      "npm run",
      "npm run -s",
    ])
      expect(bashPrefixRule(refused), refused).toBeUndefined();
    // 跑脚本取到第三个词:npm run build 不等于放行全部 npm run。
    expect(bashPrefixRule("npm run build -- --watch")).toBe("bash:npm run build *");
    expect(bashPrefixRule("gh repo view x")).toBe("bash:gh repo view *");
    expect(
      [
        "bash:git status *",
        "bash:ls *",
        "bash:npm run build *",
        "bash:git *",
        "bash:ls -la *",
        "bash:npm run *",
        "bash:find *",
      ].map(isBashPrefixRule),
    ).toEqual([true, true, true, false, false, false, false]);
    const rule = "bash:git status *";
    expect(sessionRuleMatches(rule, bash("git status"), cwd)).toBe(true);
    expect(sessionRuleMatches(rule, bash("git status -- src"), cwd)).toBe(true);
    expect(sessionRuleMatches(rule, bash("git push"), cwd)).toBe(false);
    for (const compound of [
      "git status; rm -rf x",
      "git status && rm -rf x",
      "git status | sh",
      "git status $(rm -rf x)",
      "git status `rm -rf x`",
      "git status > .git/config",
      "git status\nrm -rf x",
      "git status\\\nrm -rf x",
      "git status & rm -rf x",
      // 参数展开在运行时拼出命令替换:${x@P}、下标与 $[…] 算术都会执行。
      "git status ${x:=\\$\\(touch\\ p\\)} ${x@P}",
      "git status ${x:=a[\\$\\(touch\\ p\\)]} ${a[x]}",
      "git status ${x:=a[\\$\\(touch\\ p\\)]} $[x]",
      "git status $HOME",
      "git status *(e:'touch p':)",
    ])
      expect(sessionRuleMatches(rule, bash(compound), cwd), compound).toBe(false);
    // 记住的前缀遇到写文件或执行程序的选项照常询问(git 认长选项缩写,shell 会去掉引号)。
    const diff = "bash:git diff *";
    expect(sessionRuleMatches(diff, bash("git diff --stat"), cwd)).toBe(true);
    for (const writing of [
      "git diff --output=/tmp/x",
      "git diff --outp=/tmp/x",
      'git diff "--output"=/tmp/x',
      "git diff --ext-diff",
      "git diff -c x",
    ])
      expect(sessionRuleMatches(diff, bash(writing), cwd), writing).toBe(false);
    expect(sessionRuleMatches("bash:rg *", bash("rg --pre=sh x"), cwd)).toBe(false);
    expect(sessionRuleMatches(rule, bash("git\tstatus  --short"), cwd)).toBe(true);
    // 同一条文字写进 allow 规则时仍是普通通配符;守卫只属于会话名单。
    expect(decide(bash("git status -s; rm -rf x"), { allow: [rule] }, cwd).verdict).toBe("allow");
  });

  it("readonly:只读工具放行;改、跑命令、记忆、子 agent 直接拒并说明;deny 规则与 cwd 之外照样拒", async () => {
    const readonly = readOnlyApprove({ ...DEFAULT_APPROVAL, deny: ["read:.env"] }, cwd);
    expect(await readonly(call("read", { path: "src/a.ts" }))).toBe(true);
    expect(await readonly(call("grep", { pattern: "x" }))).toBe(true);
    for (const name of ["edit", "bash", "remember", "task"]) {
      expect(await readonly(call(name, { path: "a.ts", command: "ls" }))).toEqual({
        allowed: false,
        reason: `read-only mode: ${name} is not available; investigate with read-only tools and describe the change instead`,
      });
    }
    expect(await readonly(call("read", { path: ".env" }))).toEqual({
      allowed: false,
      reason: "read-only mode: deny rule read:.env",
    });
    expect(await readonly(call("read", { path: "../secrets.txt" }))).toEqual({
      allowed: false,
      reason: "read-only mode: path outside the working directory",
    });
    // 符号链接按真实位置判断:仓库里指到外面的文件、目录与断链(写入会顺着它建出目标)都算 cwd 之外。
    const base = testDirectory("clarook-approval-link-");
    const repo = join(base, "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(base, "secret.txt"), "s3cret");
    symlinkSync(join(base, "secret.txt"), join(repo, "README.txt"));
    symlinkSync(base, join(repo, "up"), process.platform === "win32" ? "junction" : "dir");
    symlinkSync(join(base, "planted.txt"), join(repo, "dangling.txt"));
    const linked = readOnlyApprove({}, repo);
    for (const path of ["README.txt", "up/secret.txt", "up/new.txt", "dangling.txt"])
      expect(await linked(call("read", { path })), path).toMatchObject({ allowed: false });
    expect(decide(call("write", { path: "up/new.txt" }), DEFAULT_APPROVAL, repo).verdict).toBe(
      "ask",
    );
    expect(decide(call("edit", { path: "README.txt" }), { allow: ["edit:*.txt"] }, repo)).toEqual({
      verdict: "ask",
      reason: "path outside the working directory",
    });
    // 普通路径不变:cwd 内的新文件、经过链接到达 cwd 内的路径照规则放行;deny 规则也认链接本身的名字。
    expect(await linked(call("write", { path: "src/new/a.ts" }))).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("write is not available"),
    });
    expect(decide(call("read", { path: "src/new/a.ts" }), DEFAULT_APPROVAL, repo).verdict).toBe(
      "allow",
    );
    expect(
      decide(call("read", { path: "README.txt" }), { deny: ["read:README.txt"] }, repo).verdict,
    ).toBe("deny");
  });

  it("policyApprove:没有人可问时 ask 按拒绝并说明;拒绝理由进工具结果", async () => {
    const noAsker = policyApprove(DEFAULT_APPROVAL, undefined, cwd);
    expect(await noAsker(call("read", { path: "a" }))).toBe(true);
    const denied = await noAsker(call("bash", { command: "ls" }));
    expect(denied).toMatchObject({ allowed: false });
    expect((denied as { reason: string }).reason).toContain("no one to ask");
    // 按项目保存的前缀规则:没人可问时照样放行同前缀;复合命令与 deny 规则不被它放宽。
    const saved = policyApprove(
      { ...DEFAULT_APPROVAL, deny: ["bash:git status --porcelain*"] },
      undefined,
      cwd,
      () => ["bash:git status *"],
    );
    expect(await saved(call("bash", { command: "git status -s" }))).toBe(true);
    expect(await saved(call("bash", { command: "git status; rm -rf x" }))).toMatchObject({
      allowed: false,
    });
    expect(await saved(call("bash", { command: "git status --porcelain" }))).toMatchObject({
      allowed: false,
    });

    let calls = 0;
    const provider: Provider = {
      model: "m",
      async complete(): Promise<AssistantTurn> {
        calls++;
        return calls === 1
          ? { text: "", toolCalls: [call("bash", { command: "ls" })], stopReason: "tool" }
          : { text: "done", toolCalls: [], stopReason: "end" };
      },
    };
    const bash = defineTool({
      name: "bash",
      description: "run",
      parameters: Type.Object({ command: Type.String() }),
      async execute() {
        return textResult("ran");
      },
    });
    const log = new EventLog();
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider,
      tools: [bash],
      slots: { approve: policyApprove(DEFAULT_APPROVAL, undefined, cwd) },
    });
    await agent.prompt("go");
    const result = log.events.find((e) => e.type === "tool/result");
    expect(result).toMatchObject({ isError: true });
    expect(contentText(result?.type === "tool/result" ? result.content : "")).toContain(
      "Call denied by approval policy: no rule for bash",
    );

    // 审批必须看到执行器实际使用的路径;标量转换不能绕过文件拒绝规则。
    const directory = testDirectory("clarook-approval-args-");
    writeFileSync(join(directory, "123"), "denied file marker");
    writeFileSync(join(directory, "456"), "allowed file marker");
    const rawCalls = [
      call("read", { path: "123" }),
      call("read", { path: 123 }),
      call("read", { path: 456 }),
    ].map((item, index) => ({ ...item, id: `read-${index}` }));
    let reads = 0;
    const readLog = new EventLog();
    const reader = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: readLog,
      tools: [createReadTool({ cwd: directory })],
      slots: {
        approve: policyApprove({ allow: ["read"], deny: ["read:123"] }, undefined, directory),
      },
      provider: {
        model: "m",
        async complete({ messages }) {
          if (reads++ === 0) return { text: "", toolCalls: rawCalls, stopReason: "tool" };
          const results = messages.filter((message) => message.role === "tool");
          expect(results.map((message) => message.isError)).toEqual([true, true, false]);
          expect(JSON.stringify(results)).not.toContain("denied file marker");
          expect(contentText(results[2]?.content ?? "")).toContain("allowed file marker");
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
    });
    expect(await reader.prompt("read the files")).toBe("idle");
    expect(readLog.events.find((event) => event.type === "assistant/message")?.toolCalls).toEqual(
      rawCalls,
    );
    expect(rawCalls[1]?.args).toEqual({ path: 123 });
    expect(reads).toBe(2);
  });
});

describe("界面:策略提示、选择理由、/approve 规则", () => {
  it("非只读工具弹提示并写明原因;选择第三项 + 理由 → 拒绝结果带理由;/approve allow 后不再问", async () => {
    const bashPrompt = (args: unknown) =>
      new ApprovalPrompt(call("bash", args), "needs approval", () => {})
        .render(80)
        .map(plain)
        .join("\n");
    // 摘要行已经给出命令;参数只有 command 时不再整体回显 JSON。
    const onlyCommand = bashPrompt({ command: "git status" });
    expect(onlyCommand).toContain("git status");
    expect(onlyCommand).not.toContain('"command"');
    // 其他参数(如 timeout)仍要在 JSON 回显里可见,审批时能核对完整调用。
    const timed = bashPrompt({ command: "pnpm test", timeout: 60000 });
    expect(timed).toContain('"command": "pnpm test"');
    expect(timed).toContain('"timeout": 60000');
    // 命令里有显示时会被去掉的控制字符:仍回显转义后的 JSON,审批人看到的不比执行的少。
    expect(bashPrompt({ command: "echo ok\u001b[2K\u0008rm -rf x" })).toContain("\\u001b");

    let rows = 12;
    let decision: { kind: string; reason?: string } | undefined;
    const prompt = new ApprovalPrompt(
      call(`mcp__server__${"long_tool_name_".repeat(5)}`, {
        command: `review-start ${"long argument ".repeat(100)}review-end`,
      }),
      "needs approval",
      (value) => {
        decision = value;
      },
      () => {},
      () => rows,
    );
    const narrow = prompt.render(36).map(plain);
    expect(narrow.length).toBeLessThanOrEqual(rows);
    expect(narrow.join("\n")).toContain("Enter confirm");
    for (let i = 0; i < 150; i++) prompt.handleInput("\x1b[6~");
    const parameterEnd = prompt.render(36).map(plain).join("\n");
    expect(parameterEnd).toContain("review-end");
    expect(parameterEnd).toContain("mcp__server__");
    prompt.handleInput("3");
    prompt.handleInput("\r");
    const reason = `reason-start ${"中文理由 ".repeat(200)}reason-end`;
    prompt.handleInput(reason);
    const reasonEnd = prompt.render(36).map(plain);
    expect(reasonEnd.length).toBeLessThanOrEqual(rows);
    expect(reasonEnd.join("\n")).toContain("reason-end");
    expect(reasonEnd.join("\n")).toContain("Enter deny");
    for (let i = 0; i < 150; i++) prompt.handleInput("\x1b[5~");
    expect(prompt.render(36).map(plain).join("\n")).toContain("reason-start");
    rows = 18;
    expect(prompt.render(60).length).toBeLessThanOrEqual(rows);
    prompt.handleInput("\x1b");
    rows = 12;
    expect(prompt.render(36).map(plain).join("\n")).toContain("review-end");
    expect(decision).toBeUndefined();
    prompt.handleInput("\r");
    prompt.handleInput(reason);
    prompt.handleInput("\r");
    expect(decision).toEqual({ kind: "deny", reason });

    let n = 0;
    const provider: Provider = {
      model: "m",
      async complete(): Promise<AssistantTurn> {
        n++;
        return n % 2 === 1
          ? {
              text: "",
              toolCalls: [
                call("echo", { text: `review-start ${"long argument ".repeat(100)}review-end` }),
              ],
              stopReason: "tool",
            }
          : { text: "ok", toolCalls: [], stopReason: "end" };
      },
    };
    const echo = defineTool({
      name: "echo",
      description: "Echo.",
      parameters: Type.Object({ text: Type.String() }),
      async execute(a) {
        return textResult(a.text);
      },
    });
    const log = new EventLog();
    const term = new VirtualTerminal(60, 24);
    const app = createTuiApp({
      terminal: term,
      log,
      provider,
      tools: [echo],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
      reserveTokens: 1000,
      info: { model: "m", providerName: "p", sessionFile: "s" },
      systemPrompt: "s",
      approve: DEFAULT_APPROVAL,
      onExit: () => {},
    });
    const pending = app.submit("one");
    await new Promise((r) => setTimeout(r, 20));
    let lines = plain(app.approvalLines().join("\n"));
    expect(lines).toContain("? echo");
    expect(lines).toContain("1. Allow once");
    expect(lines).toContain("no rule for echo");
    expect(lines).toContain("3. Deny and tell the model why");
    expect(plain(app.lines(60).join("\n"))).toContain("Waiting for approval");
    term.feed("\x12");
    term.feed("\x05");
    expect(app.inspector.isOpen()).toBe(false);
    app.tui.renderNow(true);
    expect((await term.screen()).join("\n")).toContain("Enter confirm");
    term.feed("\x1b[6~");
    term.feed("\x1b[6~");
    app.tui.renderNow(true);
    const reviewed = await term.screen();
    expect(reviewed.length).toBeLessThanOrEqual(24);
    expect(reviewed.join("\n")).toContain("review-end");
    expect(reviewed.join("\n")).toContain("Enter confirm");
    const eventCount = log.events.length;
    const unchanged = plain(app.approvalLines().join("\n"));
    for (const key of ["y", "a", "r", "n", "j", "k", "Y"]) app.approvalInput(key);
    expect(log.events).toHaveLength(eventCount);
    expect(plain(app.approvalLines().join("\n"))).toBe(unchanged);
    app.approvalInput("3");
    expect(log.events).toHaveLength(eventCount);
    app.approvalInput("\r");
    for (const ch of "not now") app.approvalInput(ch);
    lines = plain(app.approvalLines().join("\n"));
    expect(lines).toContain("reason: not now");
    app.approvalInput("\r");
    await pending;
    const denied = log.events.find((e) => e.type === "tool/result");
    expect(contentText(denied?.type === "tool/result" ? denied.content : "")).toBe(
      "The user denied this call: not now",
    );
    expect(plain(app.lines(120).join("\n"))).toContain("· approve: denied echo: not now");

    await app.command("/set approve allow echo");
    const slot = log.events.at(-1);
    expect(slot).toMatchObject({ type: "session/slot", slot: "approve" });
    expect((slot as { value: string }).value).toContain("echo");
    await app.submit("two");
    const results = log.events.filter((e) => e.type === "tool/result");
    expect(results).toHaveLength(2);
    expect((results[1] as { content: string; isError: boolean }).isError).toBe(false);
    await app.command("/set approve");
    expect(plain(app.dialogLines().join("\n"))).toContain("now policy");
    app.dialogInput("\x1b");
    await app.command("/set approve ask");
    const cancelling = app.submit("three");
    try {
      await vi.waitFor(() => expect(app.approvalLines().length).toBeGreaterThan(0));
      app.setDraft("Keep this draft");
      app.agent.interrupt();
      await vi.waitFor(() => expect(app.agent.running).toBe(false), { timeout: 150 });
      await cancelling;
      expect(app.approvalLines()).toEqual([]);
      expect(app.draft()).toBe("Keep this draft");
      expect(log.events.filter((e) => e.type === "tool/result").at(-1)).toMatchObject({
        isError: true,
        content: textResult("Interrupted by the user; not executed.").content,
      });
      expect(n).toBe(5);
    } finally {
      // 失败的取消复现也释放旧审批,不让测试留下悬挂任务或计时器。
      app.approvalInput("\x1b");
      await cancelling;
      app.stop();
    }
  });
});

describe("日志半行恢复", () => {
  it("恢复保留完整末行并隔开新事件,半行明确恢复;中间坏行仍报错", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-log-"));
    const file = join(dir, "s.jsonl");
    const good = JSON.stringify({ type: "session/start", at: "t", model: "m", system: "s" });
    const attached: EventLog[] = [];
    try {
      const complete = join(dir, "complete.jsonl");
      for (const ending of ["", "\r\n"]) {
        const original = good + ending;
        writeFileSync(complete, original);
        const before = EventLog.load(complete).events;
        expect(readFileSync(complete, "utf8")).toBe(original);
        const resumed = EventLog.load(complete, { attach: true });
        attached.push(resumed);
        resumed.append({ type: "user/message", at: "next", text: "继续工作" });
        resumed.recording?.flush();
        expect(EventLog.load(complete).events).toEqual([
          ...before,
          { type: "user/message", at: "next", text: "继续工作" },
        ]);
        expect(readFileSync(complete, "utf8").startsWith(original)).toBe(true);
        resumed.recording?.dispose();
      }
      const half = '{"type":"user/message","at":"t","te';
      writeFileSync(file, `${good}\n${half}`);
      vi.mocked(ftruncateSync).mockImplementationOnce(() => {
        throw new Error("repair disk unavailable");
      });
      const log = EventLog.load(file, { attach: true });
      attached.push(log);
      expect(log.events.map((e) => e.type)).toEqual(["session/start", "session/recovered"]);
      expect(log.events[1]).toMatchObject({ droppedBytes: Buffer.byteLength(half), preview: half });
      expect(log.recording?.error).toBe("repair disk unavailable");
      expect(readFileSync(file, "utf8")).toBe(`${good}\n${half}`);
      log.append({ type: "user/message", at: "next", text: "continue during repair" });
      expect(log.events).toHaveLength(3);
      log.recording?.flush();
      expect(log.recording?.error).toBeUndefined();
      expect(EventLog.load(file).events).toEqual(log.events);
      expect(readFileSync(file, "utf8").startsWith(`${good}\n`)).toBe(true);
      const rewritten = readFileSync(file, "utf8").split("\n").filter(Boolean);
      expect(rewritten).toHaveLength(3);
      expect(JSON.parse(rewritten[1] as string).type).toBe("session/recovered");

      const bad = join(dir, "bad.jsonl");
      writeFileSync(bad, `{"broken\n${good}\n`);
      expect(() => EventLog.load(bad)).toThrow(/corrupt event log .*:1/);
      // 合法 JSON 但不是事件不能当成崩溃尾行删除。
      writeFileSync(bad, `${good}\nnull`);
      expect(() => EventLog.load(bad, { attach: true })).toThrow("Invalid event record");
      expect(readFileSync(bad, "utf8")).toBe(`${good}\nnull`);
    } finally {
      for (const log of attached) log.recording?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("统一入口", () => {
  it("clarook once --help 走一次性入口,exit 0", () => {
    // 直接用本机 node 跑 tsx 的入口:npx 的解析本身要 4 秒多,会撞上测试的 5 秒上限。
    const r = spawnSync(
      process.execPath,
      ["node_modules/tsx/dist/cli.mjs", "cli/main.ts", "once", "--help"],
      { cwd: process.cwd(), encoding: "utf8", timeout: 60000 },
    );
    expect(r.status).toBe(0);
    expect(r.stdout.length).toBeGreaterThan(0);
  }, 30000);
});
