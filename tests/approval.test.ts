// 审批策略:规则裁决、cwd 之外、拒绝附理由;日志半行恢复;统一入口。
import { spawnSync } from "node:child_process";
import {
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { createBashTool } from "../cli/tools/bash.js";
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
// 只读命令要求 PATH 只含绝对路径;pnpm 会在前面加相对的 ./node_modules/.bin,测试里滤掉。
const absoluteSearchPath = () =>
  vi.stubEnv("PATH", (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter));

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
    for (const name of ["edit", "remember", "task"]) {
      expect(await readonly(call(name, { path: "a.ts" }))).toEqual({
        allowed: false,
        reason: `read-only mode: ${name} is not available; investigate with read-only tools and describe the change instead`,
      });
    }
    // 只读管道照常执行,其余命令仍拒。
    absoluteSearchPath();
    expect(await readonly(call("bash", { command: "grep -rn x src | head" }))).toBe(true);
    vi.unstubAllEnvs();
    expect(await readonly(call("bash", { command: "touch x" }))).toMatchObject({
      allowed: false,
      reason: expect.stringContaining("read-only mode: bash runs only read-only commands"),
    });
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
    mkdirSync(join(repo, "src", "a"), { recursive: true });
    writeFileSync(join(base, "secret.txt"), "s3cret");
    symlinkSync(join(base, "secret.txt"), join(repo, "README.txt"));
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(base, join(repo, "up"), kind);
    symlinkSync(join(base, "planted.txt"), join(repo, "dangling.txt"));
    // read 打开前按字面折叠 `..`:deep/../../secret.txt 打开的是外面的文件,虽然内核解析会回到 cwd 内。
    symlinkSync(join(repo, "src", "a"), join(repo, "deep"), kind);
    const linked = readOnlyApprove({}, repo);
    for (const path of [
      "README.txt",
      "up/secret.txt",
      "up/new.txt",
      "dangling.txt",
      "deep/../../secret.txt",
    ])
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
    const denied = await noAsker(call("bash", { command: "touch x" }));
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
          ? { text: "", toolCalls: [call("bash", { command: "touch x" })], stopReason: "tool" }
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

describe("只读命令", () => {
  // 每行一个等价类:结构不可分析、首词不在表里、写文件或执行程序的选项、路径落在 cwd 之外。
  const mustAsk = [
    ...["grep -rn x src | sh", "grep -rn x src | xargs rm", "cat f | bash", "head f; rm -rf x"],
    ...["grep x src && python -c 'print(1)'", "grep x $(cat list)", "grep x `cat list`"],
    ...["grep ${x@P} src", "grep x src > out.txt", "grep x src 2>err.txt", "grep x src &"],
    ...["cat < /etc/shadow", "cat /etc/passwd", "cat ../../.ssh/id_rsa", "head /proc/self/environ"],
    ...["cat link-in-repo-to-home/.ssh/id_rsa", "grep -r x ~", "grep -R secret .", "rg --pre=sh x"],
    ...["rg --pre sh x", "rg -z x", "rg --hostname-bin=sh x", "rg -L x", "find . -exec rm {} +"],
    ...["find . -delete", "find . -fprint out", "find -L . -name x", "find . -name *.ts"],
    ...["sed -n '1p;w out' f", "sed -n 1,5p -i f", "sed -ni 1p f", "sed -n 1,5w out f", "sed 1d f"],
    ...["sort -o out f", "sort --compress-program=sh f", "uniq in out", "PATH=. grep x src"],
    ...["IFS=x grep x src", "./grep x src", "/tmp/grep x src", "git log | head", "less f"],
    ...["awk '{print}' f", "tee out", "grep -rn 'a|b' src\nrm x"],
    // 合并的短选项与缩写的长选项:含黑名单字母或是黑名单长选项的前缀就问。
    ...["rg -zn x", "rg -nL x", "grep -nR x .", "sort -ro out f", "sort --out=x f"],
    ...["file -C -m magic", "diff -r src src2", "grep -e/etc/passwd src"],
    ...["wc --files0-from=list", "grep x --include=[ab].ts src"],
    // 链接先跟随再退一级;`--` 之后与名为 -xy 的链接都是文件名;合并短选项里带文件值的字母。
    ...["cat link-in-repo-to-home/../outside.txt", "head -- -xy/.ssh/id_rsa", "grep -r x -xy"],
    ...["grep -nf/etc/passwd src", "rg -nfpatterns src", "cat -n/etc/passwd"],
    // 比较目录、uniq 的第二个操作数、跟随链接的 ls、一直等新内容的 tail。
    ...["diff src src", "uniq a -- -b", "ls -RL", "ls -H x", "ls --deref", "tail -f f"],
    ...["tail -F f", "tail --follow=name f", "tail --retry f"],
    // 路径通配:目录里有链接或以 - 开头的名字、通配不在最后一段、目录在外,都询问。
    ...["cat *", "cat -*", "cat */id_rsa", "cat link-in-repo-to-home/.ssh/*"],
    // 通配展开成的参数个数与类型事先不知道:.* 在旧 bash 里含 ..;uniq 的第二个操作数是输出文件;
    // diff 的目录操作数会跟随链接;-- 之后选项形状的词是文件名。
    ...["grep -rn x .*", "ls src/.?", "uniq -c src/a?", "diff src/d*", "cat -- --include=*"],
    // 换到别处的 cd 改变后面相对路径的基准;相对写法还受 CDPATH 影响。
    ...["cd src && cat a.ts", "cd .. && ls", "cd '{cwd}/src' && ls", "cd && ls", "cd -P . && ls"],
    // 双引号里的 $ 与反引号,转义与否都不分析。
    ...['grep "x\\$HOME" src', 'grep "a`id`" src', 'grep "a\\`id\\`" src', 'grep "a\\'],
  ];
  const mustAllow = [
    // 目标就是工作目录的 cd 是空操作。
    "cd '{cwd}' && grep -rn x src | head",
    "cd . && ls src",
    "grep -rn x src | head -50",
    'grep -rn "a|b" src | head',
    "grep -rn x src 2>/dev/null | head -20",
    "sed -n 1,50p src/approval.ts",
    "sed -n '20,40p' cli/tools/bash.ts",
    "rg -n foo src | wc -l",
    "cat package.json | head",
    "ls -la src && wc -l src/approval.ts",
    "find src -name '*.ts' -type f | sort | head",
    "grep -rn foo --include=*.ts --exclude-dir=node_modules src | head",
    "cut -d, -f1 --output-delimiter=';' f",
    // 真实会话里最常见的两种写法:正则里的 \\| 与转义引号,最后一段的路径通配。
    'grep -rn "a\\|b\\|\\"c\\"" src/*.ts | head -40',
    "wc -l src/*",
    "cat src/*.ts",
  ];
  // 受信项目里的 git:每行一个等价类(子命令与选项白名单、全局选项、写文件或执行程序的选项、签名格式、
  // 列表以外的 branch、复合命令、未加引号的通配、cwd 之外的路径、`--` 之后以 - 开头的词按路径处理)。
  const gitAsk = [
    ...["git diff --output=x", "git diff --outp=x", "git log --ext-diff -p", "git show --textconv"],
    ...["git grep -Ovim foo", "git grep --open-files-in-pager=x foo", "git -c core.pager=x log"],
    ...["git -C .. status", "git --git-dir=/tmp/x log", "git -p log", "git --exec-path=. status"],
    ...["git log --format=%G?", "git log --pretty='%GS'", "git log --show-signature"],
    ...["git log --pretty=myalias", "git diff --no-index /etc/passwd a.txt", "git branch new"],
    ...["git branch -D x", "git stash", "git config --get x", "cd sub && git status"],
    ...["git status; rm x", "echo x > .git/config && git status", "git diff src/*"],
    ...["git diff -- ../outside.txt", "git diff -- -xy/.ssh/id_rsa", "git log --sta"],
  ];
  const gitAllow = [
    ...["git status", "git status --short", "git status -sb", "git diff", "git diff --stat HEAD~1"],
    ...["git log --oneline -20", "git log -p -1 -- src/a.ts", "git log --format='%h %s' -5"],
    ...["git show HEAD", "git grep -n foo -- src", "git blame -L 1,20 src/a.ts", "git ls-files"],
    ...["git rev-parse --show-toplevel", "git branch --list", "git branch -a", "git diff -- -n"],
    "git diff -- a.ts | head -50",
  ];
  const programs = [
    ...["cat", "head", "tail", "wc", "grep", "rg", "ls", "pwd", "echo", "stat", "nl", "cut", "tr"],
    ...["sort", "uniq", "diff", "file", "which", "find", "sed", "git"],
  ];
  /** 只放假程序的目录,在仓库之外:只读判定要能按 PATH 找到程序,不依赖测试机装了 rg 或 file。 */
  const fakeBin = (dir: string, names: readonly string[] = programs) => {
    mkdirSync(dir, { recursive: true });
    for (const name of names)
      writeFileSync(join(dir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    return dir;
  };
  const repo = () => {
    const base = realpathSync(testDirectory("clarook-readonly-shell-"));
    const root = join(base, "repo");
    mkdirSync(join(base, "home", ".ssh"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(base, "home", ".ssh", "id_rsa"), "secret");
    const kind = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(join(base, "home"), join(root, "link-in-repo-to-home"), kind);
    symlinkSync(join(base, "home"), join(root, "-xy"), kind);
    writeFileSync(join(base, "outside.txt"), "TOP-SECRET-OUTSIDE");
    fakeBin(join(base, "sysbin"));
    return root;
  };
  const sysbin = (root: string) => join(root, "..", "sysbin");
  const bash = (command: string) => call("bash", { command });

  it.each([
    ...mustAsk.map((command) => ({ command, allowed: false, trusted: false })),
    ...mustAllow.map((command) => ({ command, allowed: true, trusted: false })),
    ...gitAsk.map((command) => ({ command, allowed: false, trusted: true })),
    ...gitAllow.map((command) => ({ command, allowed: true, trusted: true })),
  ])(
    "policy 与 readonly:$command(受信 $trusted)→ allowed $allowed",
    async ({ command: template, allowed, trusted }) => {
      vi.stubEnv("RIPGREP_CONFIG_PATH", undefined);
      try {
        const root = repo();
        const command = template.replaceAll("{cwd}", root);
        vi.stubEnv("PATH", sysbin(root));
        const verdict = decide(bash(command), DEFAULT_APPROVAL, root, trusted);
        expect(verdict).toEqual(
          allowed ? { verdict: "allow", reason: "read-only command" } : expect.anything(),
        );
        if (!allowed) expect(verdict.verdict).toBe("ask");
        const readonly = await readOnlyApprove(DEFAULT_APPROVAL, root, trusted)(bash(command));
        expect(readonly === true).toBe(allowed);
        if (allowed) {
          // 用户的 deny 规则仍在最前。
          expect(decide(bash(command), { deny: ["bash:*head*"] }, root, trusted).verdict).toBe(
            command.includes("head") ? "deny" : "allow",
          );
          // 不受信的项目里 git 照旧询问,readonly 照旧拒绝。
          if (trusted) {
            expect(decide(bash(command), DEFAULT_APPROVAL, root).verdict).toBe("ask");
            expect(await readOnlyApprove(DEFAULT_APPROVAL, root)(bash(command))).not.toBe(true);
          }
          // 继承的 RIPGREP_CONFIG_PATH 能给 rg 加上 --pre。
          vi.stubEnv("RIPGREP_CONFIG_PATH", join(root, ".ripgreprc"));
          expect(decide(bash(command), DEFAULT_APPROVAL, root, trusted).verdict).toBe(
            /\brg\b/.test(command) ? "ask" : "allow",
          );
        }
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("受信项目的 git:仓库不在会话目录本身(上级目录的仓库、GIT_DIR 指向别处)时照旧询问", () => {
    const root = repo();
    vi.stubEnv("PATH", sysbin(root));
    try {
      expect(decide(bash("git status"), DEFAULT_APPROVAL, root, true).verdict).toBe("allow");
      expect(decide(bash("git status"), DEFAULT_APPROVAL, join(root, "src"), true).verdict).toBe(
        "ask",
      );
      vi.stubEnv("GIT_DIR", join(root, "..", "other.git"));
      expect(decide(bash("git status"), DEFAULT_APPROVAL, root, true).verdict).toBe("ask");
      vi.stubEnv("GIT_DIR", undefined);
      // .git 是文件(子模块、链接的工作树)时,git 用的仓库在别处。
      const linked = join(root, "src");
      writeFileSync(join(linked, ".git"), "gitdir: ../.git\n");
      expect(decide(bash("git status"), DEFAULT_APPROVAL, linked, true).verdict).toBe("ask");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 按 bash 的查找顺序逐段找程序:第一个可执行的同名文件决定结果。假程序是 sh 脚本,Windows 上沿用整体规则,不跑这组。
  it.skipIf(process.platform === "win32")("PATH:按查找顺序第一个命中的程序决定是否只读", () => {
    const root = repo();
    const base = join(root, "..");
    const sys = sysbin(root);
    const plant = (dir: string, name: string) => fakeBin(join(root, dir), [name]);
    plant("planted", "cat");
    plant("bin", "grep");
    plant(".", "ls");
    plant(".", "echo");
    plant("linked", "head");
    fakeBin(join(base, "outbin"), ["grep"]);
    symlinkSync(join(root, "linked"), join(base, "link-to-repo-bin"), "dir");
    const cases: [string[], string, boolean][] = [
      // pnpm exec 的 PATH:相对的 ./node_modules/.bin 在最前,但没有同名程序。
      [
        ["./node_modules/.bin", join(root, "node_modules", ".bin"), sys],
        "grep -rn x src | head",
        true,
      ],
      // 仓库内的绝对条目先命中;相对条目先命中(在 cwd 内或外都算);空条目即当前目录。
      [[join(root, "planted"), sys], "cat a.txt", false],
      [["bin", sys], "grep x a.txt", false],
      [["../outbin", sys], "grep x a.txt", false],
      [["", sys], "ls", false],
      [[".", sys], "ls", false],
      // 指向仓库内目录的链接条目按真实路径算在仓库内。
      [[join(base, "link-to-repo-bin"), sys], "head a.txt", false],
      // 命中之后的相对、空条目不影响结果;前面的空条目没有同名程序也不影响。
      [[sys, "bin"], "grep x a.txt", true],
      [[sys, ""], "grep x a.txt", true],
      [["", sys], "grep x a.txt", true],
      // echo 是 bash 内置命令,不经 PATH。
      [[".", sys], "echo hi", true],
      // 条目开头的 ~ 由 bash 展开,带 .. 的条目先跟随链接再回上一级:两种都不猜。
      [["~/bin", sys], "grep x a.txt", false],
      [[`${join(base, "link-to-repo-bin")}/../planted`, sys], "cat a.txt", false],
      // 找不到程序就问。
      [[join(base, "home")], "grep x a.txt", false],
    ];
    try {
      for (const [entries, command, allowed] of cases) {
        vi.stubEnv("PATH", entries.join(delimiter));
        expect(decide(bash(command), DEFAULT_APPROVAL, root).verdict, `${entries} ${command}`).toBe(
          allowed ? "allow" : "ask",
        );
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("记住的前缀规则不放行指向 cwd 之外的参数与不安全的通配,cwd 内照旧", async () => {
    const root = repo();
    mkdirSync(join(root, "linked"));
    symlinkSync(join(root, "..", "outside.txt"), join(root, "linked", "out"));
    mkdirSync(join(root, "dashed"));
    writeFileSync(join(root, "dashed", "--output=x"), "");
    const cases: [string, string, boolean][] = [
      ["bash:cat *", "cat /etc/passwd", false],
      // 表里命令的跟随链接选项:递归时会读到链接指向的外部文件。
      ["bash:grep *", "grep -R TOP linked", false],
      ["bash:grep *", "grep -rn TOP linked", true],
      ["bash:cat *", "cat ../secret", false],
      ["bash:cat *", "cat link-in-repo-to-home/.ssh/id_rsa", false],
      ["bash:cat *", "cat ~/.ssh/id_rsa", false],
      ["bash:cat *", "cat link-in-repo-to-home/../outside.txt", false],
      ["bash:cat *", "cat -- -xy/.ssh/id_rsa", false],
      ["bash:cat *", "cat -n/etc/passwd", false],
      ["bash:cat *", "cat {a,/etc/passwd}", false],
      // 通配与只读命令同一个检查:只在最后一段,目录在 cwd 内,目录里没有链接与 - 开头的名字,不以 . 开头。
      ["bash:cat *", "cat src/*", true],
      ["bash:ls *", "ls src/*.ts", true],
      ["bash:wc *", "wc -l src/*.ts", true],
      ["bash:ls *", "ls 'src/*'", true],
      ["bash:cat *", "cat linked/*", false],
      ["bash:ls *", "ls dashed/*", false],
      ["bash:cat *", "cat *", false],
      ["bash:ls *", "ls src/*/x", false],
      ["bash:ls *", "ls .*", false],
      ["bash:ls *", "ls src/.*", false],
      ["bash:ls *", "ls ../*", false],
      ["bash:ls *", "ls /etc/*", false],
      // git 带未加引号的通配一律询问。
      ["bash:git diff *", "git diff src/*", false],
      ["bash:git diff *", "git diff --no-index /etc/passwd src", false],
      ["bash:git diff *", "git diff src ../outside", false],
      ["bash:cat *", "cat src/a.ts", true],
      ["bash:git diff *", "git diff HEAD~1 -- src", true],
    ];
    for (const [rule, command, matches] of cases)
      expect(sessionRuleMatches(rule, bash(command), root), command).toBe(matches);
    const saved = policyApprove(DEFAULT_APPROVAL, undefined, root, () => ["bash:cat *"]);
    expect(await saved(bash("cat /etc/passwd"))).toMatchObject({ allowed: false });
  });

  it("真实 bash:危险命令在 policy 下不被自动放行,标记文件不出现;只读管道照常执行", async () => {
    const root = repo();
    writeFileSync(join(root, "p1.txt"), "touch piped\n");
    writeFileSync(join(root, "p2.txt"), "touch preprocessed\n");
    // 仓库自带的同名程序:PATH 里有指向仓库内的绝对条目时不能当只读 grep 放行。
    const bin = join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "grep"), `#!/bin/sh\ntouch '${join(root, "faked")}'\n`, {
      mode: 0o755,
    });
    const run = async (commands: string[], searchPath: string[] = []) => {
      const log = new EventLog();
      let turns = 0;
      const calls = commands.map((command, i) => ({
        id: `b${i}`,
        name: "bash",
        args: { command },
      }));
      const agent = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log,
        tools: [createBashTool({ cwd: root })],
        slots: { approve: policyApprove(DEFAULT_APPROVAL, undefined, root) },
        provider: {
          model: "m",
          async complete(): Promise<AssistantTurn> {
            return turns++ === 0
              ? { text: "", toolCalls: calls, stopReason: "tool" }
              : { text: "done", toolCalls: [], stopReason: "end" };
          },
        },
      });
      absoluteSearchPath();
      vi.stubEnv("PATH", [...searchPath, process.env.PATH].join(delimiter));
      try {
        expect(await agent.prompt("go")).toBe("idle");
      } finally {
        vi.unstubAllEnvs();
      }
      return log.events.flatMap((e) => (e.type === "tool/result" ? [e] : []));
    };
    const dangerous = [
      "cat p1.txt | sh",
      "sort -o sorted p1.txt",
      "uniq p1.txt uniqued",
      "find . -fprint found",
      "rg --pre=sh touch p2.txt",
      "cat link-in-repo-to-home/../outside.txt",
    ];
    const control = "cat p1.txt | head -1";
    const results = await run([...dangerous, control]);
    expect(results.map((e) => e.isError).slice(0, -1)).toEqual(dangerous.map(() => true));
    expect(JSON.stringify(results)).not.toContain("TOP-SECRET-OUTSIDE");
    const faked = await run(["grep -rn x src"], [bin]);
    expect(faked.map((e) => e.isError)).toEqual([true]);
    for (const marker of ["piped", "sorted", "uniqued", "found", "preprocessed", "faked"])
      expect(existsSync(join(root, marker)), marker).toBe(false);
    // 对照:只读管道经同一条审批真的执行;没有 bash 的 Windows 机器只看到找不到 bash 的错误。
    const shown = contentText(results.at(-1)?.content ?? "");
    if (!shown.includes("bash not found")) expect(shown).toContain("touch piped");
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
