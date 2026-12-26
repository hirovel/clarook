import { contentText } from "../src/tool-result.js";
// 内核与工具的低分支(重构块 7):配置文件的每种坏形态与写回、模型解析的猜测与报错、key 的三条路;
// bash 的 shell 不可用 / 打断 / 非零退出 / 截断落盘;搜索结果上限;参数解析的每个开关。

import * as childProcess from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { applyPreset, parseCommonArgs, userSettings } from "../cli/args.js";
import { projectTrustDecision } from "../cli/project-trust.js";
import { createBashTool } from "../cli/tools/bash.js";
import { createGrepTool, globTool } from "../cli/tools/search.js";
import { keepTail } from "../cli/tools/truncate.js";
import {
  CONFIG_TEMPLATE,
  commandLineModel,
  createProvider,
  findApiKey,
  type KernelConfig,
  loadConfig,
  loadCredentials,
  resolveApiKey,
  resolveModel,
  saveCredential,
  setApiKey,
  updateConfig,
} from "../src/config.js";
import { toolOutput } from "../src/exchange.js";
import { EventLog } from "../src/log.js";
import { ToolOutcomeUnknownError } from "../src/tools.js";

const ctx = (signal = new AbortController().signal) => ({ signal }) as never;

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
  delete process.env.CLAROOK_SHELL;
});

const base: KernelConfig = {
  default: "m",
  providers: {
    fake: { protocol: "openai", baseUrl: "http://x/v1", apiKeyEnv: "FAKE_KEY", models: ["m"] },
  },
};

describe("配置文件", () => {
  it("不存在就写模板并标 created;再读不标;坏 JSON 报路径;四种缺字段各自报错", () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-cfg-"));
    const path = join(tmp, "deep", "config.json");
    const first = loadConfig(path);
    expect(first.created).toBe(true);
    expect(first.config.default).toBe(CONFIG_TEMPLATE.default);
    expect(existsSync(path)).toBe(true);
    expect(loadConfig(path).created).toBe(false);
    writeFileSync(path, "{ not json");
    expect(() => loadConfig(path)).toThrow(/failed to parse config .*config\.json/);
    const bad = (obj: unknown, message: RegExp) => {
      writeFileSync(path, JSON.stringify(obj));
      expect(() => loadConfig(path)).toThrow(message);
    };
    bad({ providers: {} }, /missing default or providers/);
    bad({ default: "m" }, /missing default or providers/);
    bad({ default: "m", providers: {}, subagents: { depth: 2 } }, /moved to defaults.subagents/);
    bad(
      { default: "m", providers: {}, defaults: { subagents: { maxSteps: "3" } } },
      /positive whole number/,
    );
    bad(
      { default: "m", providers: { p: { protocol: "grpc", baseUrl: "x", models: [] } } },
      /protocol must be/,
    );
    bad(
      {
        default: "m",
        providers: { p: { protocol: "openai", dialect: "vllm", baseUrl: "x", models: [] } },
      },
      /provider p: dialect must be openai, deepseek, openrouter, qwen, zai, together, string-thinking, enable-thinking, baseten or chat-template/,
    );
    bad(
      { default: "m", providers: { p: { protocol: "openai", models: [] } } },
      /missing baseUrl or models/,
    );
    bad(
      { default: "m", providers: { p: { protocol: "openai", baseUrl: "x", models: [42] } } },
      /models entries/,
    );
    // 模板参数的引用写错会让强度设置悄悄失效,启动时就报。
    bad(
      {
        default: "m",
        providers: {
          p: {
            protocol: "openai",
            dialect: "chat-template",
            baseUrl: "x",
            models: [{ name: "m", chatTemplateArgs: { on: { $var: "thinking.budget" } } }],
          },
        },
      },
      /provider p, model m: chatTemplateArgs\.on takes a string, number, boolean, null or \{ "\$var": "thinking\.enabled" or "thinking\.effort" \}/,
    );
    // 旧字段名不做别名,启动时指向新写法;存活期必须是正的秒数。
    const model = (fields: object) => ({
      default: "m",
      providers: { p: { protocol: "openai", baseUrl: "x", models: [{ name: "m", ...fields }] } },
    });
    bad(model({ cacheTtlSeconds: 300 }), /cacheTtlSeconds was replaced by promptCache/);
    bad(model({ promptCache: { long: 0 } }), /promptCache takes positive seconds/);
    // 删掉的审批配置启动即报错,说出键名与原因。
    bad(
      { default: "m", providers: {}, projectApproval: {} },
      /Remove projectApproval .*no longer approves tool calls/,
    );
    bad({ default: "m", providers: {}, defaults: { approve: "ask" } }, /Remove defaults\.approve /);
    bad(
      { default: "m", providers: {}, mcp: { trustedProjects: {} } },
      /Remove mcp\.trustedProjects .*project trust/,
    );
  });

  it("setApiKey 写进凭据文件并去空白,配置不动,未知供应商报错列出选项", () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-cfg-"));
    const path = join(tmp, "config.json");
    const creds = join(tmp, "credentials.json");
    expect(() => setApiKey(base, "nope", "k", creds)).toThrow(
      /unknown provider "nope"; options: fake/,
    );
    setApiKey(base, "fake", "  sk-1  ", creds);
    expect(JSON.parse(readFileSync(creds, "utf8")).fake.apiKey).toBe("sk-1");
    expect(loadCredentials(creds).fake?.apiKey).toBe("sk-1");
    saveCredential("other", "sk-2", creds);
    expect(Object.keys(loadCredentials(creds))).toEqual(["fake", "other"]);
    writeFileSync(creds, `\uFEFF${readFileSync(creds, "utf8")}`);
    expect(Object.keys(loadCredentials(creds))).toEqual(["fake", "other"]);
    saveCredential("third", "local-fixture", creds);
    expect(Object.keys(loadCredentials(creds))).toEqual(["fake", "other", "third"]);
    writeFileSync(creds, "not-json-local-private-fixture");
    expect(() => loadCredentials(creds)).toThrow(/failed to parse credentials/);
    try {
      loadCredentials(creds);
    } catch (error) {
      expect(String(error)).not.toContain("local-private-fixture");
    }
    writeFileSync(path, JSON.stringify(base));
    writeFileSync(path, `\uFEFF${readFileSync(path, "utf8")}`);
    expect(loadConfig(path).config.default).toBe(base.default);
    const saveFromChild = () =>
      childProcess.spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `import { updateConfig } from './src/config.ts';
       updateConfig(c => ({...c, defaults:{...c.defaults, execution:'parallel'}}), process.argv[1]);`,
          path,
        ],
        { encoding: "utf8", timeout: 10000 },
      );
    updateConfig((current) => {
      const busy = saveFromChild();
      expect(busy.status).not.toBe(0);
      expect(busy.stderr).toContain("File is in use");
      expect(loadConfig(path).config.default).toBe(base.default);
      return { ...current, defaults: { ...current.defaults, steering: "turn" } };
    }, path);
    const child = saveFromChild();
    expect(child.status, child.stderr).toBe(0);
    expect(loadConfig(path).config.defaults).toMatchObject({
      steering: "turn",
      execution: "parallel",
    });
    const saved = readFileSync(path, "utf8");
    expect(() =>
      updateConfig(() => {
        throw new Error("cancel save");
      }, path),
    ).toThrow("cancel save");
    expect(readFileSync(path, "utf8")).toBe(saved);
  });
});

describe("模型解析与 key", () => {
  const cfg: KernelConfig = {
    default: "deepseek-v4-pro",
    providers: {
      deepseek: {
        protocol: "openai",
        baseUrl: "https://api.deepseek.com",
        models: ["deepseek-v4-pro"],
        extraBody: { a: 1 },
        contextWindow: 100,
      },
      anthropic: {
        protocol: "anthropic",
        baseUrl: "https://api.anthropic.com",
        models: [
          { name: "claude-x", maxTokens: 5, price: { input: 1, output: 2 }, extraBody: { b: 2 } },
        ],
        thinkingMode: "adaptive",
        promptCache: false,
        stallTimeoutMs: 0,
        retry: { maxRetries: 1 },
        extraHeaders: { "x-h": "1" },
      },
      openai: {
        protocol: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
        models: [],
        reasoningSummary: "auto",
      },
    },
  };

  it("不给名字取 default;显式 供应商/模型;未知供应商报错;models 列表命中先于前缀猜;按前缀猜到 anthropic / deepseek / openai;猜不到列出全部", () => {
    expect(resolveModel(cfg).model).toBe("deepseek-v4-pro");
    expect(resolveModel(cfg, "anthropic/claude-y").model).toBe("claude-y");
    const listed = {
      ...cfg,
      providers: {
        ...cfg.providers,
        relay: { protocol: "openai" as const, baseUrl: "x", models: ["deepseek-relay"] },
      },
    };
    expect(resolveModel(listed, "deepseek-relay").providerName).toBe("relay");
    expect(() => resolveModel(cfg, "nope/x")).toThrow(/unknown provider "nope"/);
    expect(resolveModel(cfg, "claude-z").providerName).toBe("anthropic");
    expect(resolveModel(cfg, "deepseek-new").providerName).toBe("deepseek");
    expect(resolveModel(cfg, "gpt-9").providerName).toBe("openai");
    expect(resolveModel(cfg, "o5-mini").providerName).toBe("openai");
    expect(() => resolveModel(cfg, "llama")).toThrow(
      /no provider matches model "llama"[\s\S]*deepseek\/deepseek-v4-pro/,
    );
  });

  it("命令行 --model:只有原来会报错的名字才模糊匹配;一家之内别名优先、字典序最大;命中落在几家报歧义", () => {
    const relay = (models: string[]) => ({
      ...cfg,
      providers: { ...cfg.providers, relay: { protocol: "openai" as const, baseUrl: "x", models } },
    });
    const dated = relay(["claude-sonnet-5-20261101", "claude-sonnet-5", "claude-sonnet-4-5"]);
    expect(commandLineModel(dated, "Sonnet")).toEqual({
      model: "relay/claude-sonnet-5",
      notice: 'Using relay/claude-sonnet-5 for "Sonnet".',
    });
    // 空名字不匹配所有模型,留给原来的报错。
    expect(commandLineModel(dated, "")).toEqual({ model: "" });
    // 前缀猜仍在模糊之前:上游新名字原样发给 anthropic 协议那家。
    expect(commandLineModel(dated, "claude-sonnet")).toEqual({ model: "claude-sonnet" });
    expect(() => commandLineModel(relay(["deepseek-v4-max"]), "v4")).toThrow(
      'Model "v4" matches models of several providers: deepseek/deepseek-v4-pro, relay/deepseek-v4-max. Use provider/model.',
    );
  });

  it("finish 合并:模型级 maxTokens / price / extraBody 与供应商级 extraBody、thinkingMode;窗口回落 128000", () => {
    const r = resolveModel(cfg, "anthropic/claude-x");
    expect(r).toMatchObject({
      maxTokens: 5,
      price: { input: 1, output: 2 },
      extraBody: { b: 2 },
      thinkingMode: "adaptive",
      contextWindow: 128000,
    });
    expect(resolveModel(cfg, "deepseek-v4-pro")).toMatchObject({
      extraBody: { a: 1 },
      contextWindow: 100,
    });
    expect(resolveModel(cfg, "openai/gpt-9").extraBody).toBeUndefined();
  });

  it("key:环境变量 > 凭据文件 > 配置字段,都去空白;缺失时的提示指向 /login、环境变量与凭据文件", () => {
    const p = cfg.providers.deepseek as NonNullable<KernelConfig["providers"]["x"]>;
    tmp = mkdtempSync(join(tmpdir(), "clarook-cred-"));
    const creds = join(tmp, "credentials.json");
    const env = { CLAROOK_CREDENTIALS: creds };
    expect(resolveApiKey("deepseek", { ...p, apiKey: " k1 " }, env)).toBe("k1");
    saveCredential("deepseek", " k3 ", creds);
    expect(findApiKey("deepseek", { ...p, apiKey: "k1" }, env)).toEqual({
      key: "k3",
      source: "credentials",
    });
    expect(resolveApiKey("deepseek", { ...p, apiKeyEnv: "K" }, { ...env, K: " k2 " })).toBe("k2");
    const none = { CLAROOK_CREDENTIALS: join(tmp, "none.json") };
    expect(findApiKey("deepseek", p, none)).toBeUndefined();
    expect(() => resolveApiKey("deepseek", { ...p, apiKeyEnv: "K" }, none)).toThrow(
      /Run \/login in the TUI, set env var K, or add it to .*none\.json/,
    );
    expect(() => resolveApiKey("deepseek", p, none)).toThrow(
      /Run \/login in the TUI, or add it to/,
    );
  });

  it("createProvider:三种协议各自带上供应商级选项;手工 Resolved 回落到供应商字段", () => {
    const a = createProvider(resolveModel(cfg, "anthropic/claude-x"), "k");
    expect(a.model).toBe("claude-x");
    expect(a.fields?.protocol.startsWith("anthropic")).toBe(true);
    const o = createProvider(resolveModel(cfg, "openai/gpt-9"), "k");
    expect(o.fields?.protocol).toContain("responses");
    const d = createProvider(
      {
        providerName: "deepseek",
        provider: cfg.providers.deepseek as never,
        model: "x",
        contextWindow: 1,
      },
      "k",
    );
    expect(d.model).toBe("x");
    expect(d.fields?.protocol.startsWith("openai")).toBe(true);
  });
});

describe("bash 工具的其它边界", () => {
  it("CLAROOK_SHELL 指向不存在的程序 → 启动失败报错;非零退出带输出;无输出说明;截断落盘", async () => {
    process.env.CLAROOK_SHELL = join(tmpdir(), "no-such-shell-xyz.exe");
    const broken = createBashTool();
    await expect(broken.execute({ command: "echo hi" }, ctx())).rejects.toThrow();
    delete process.env.CLAROOK_SHELL;
    const tool = createBashTool({ truncate: keepTail({ maxLines: 3 }) });
    const failed = await tool.execute({ command: "echo out; exit 3" }, ctx());
    expect(failed.isError).toBe(true);
    expect(contentText(failed.content)).toMatch(/out[\s\S]*exited with code 3/);
    expect(failed.structuredContent).toMatchObject({
      output: "out\n",
      exit_code: 3,
      truncated: false,
    });
    expect(contentText((await tool.execute({ command: "true" }, ctx())).content)).toBe(
      "(no output)",
    );
    const spilled = await tool.execute({ command: "printf 'a\\nb\\nc\\nd\\n'" }, ctx());
    expect(contentText(spilled.content)).toContain("c\nd");
    expect(contentText(spilled.content)).not.toContain("a\nb");
    const file = contentText(spilled.content).match(/Full output: (.+)\]/)?.[1];
    expect(file && readFileSync(file, "utf8")).toBe("a\nb\nc\nd\n");
    // 截断的说明带下一步怎么做;没截断的结果不带。
    expect(contentText(spilled.content)).toContain(
      "instead of rerunning the command. Full output:",
    );
    expect(contentText((await tool.execute({ command: "printf 'c\\n'" }, ctx())).content)).toBe(
      "c",
    );
    const large = await createBashTool().execute(
      { command: "yes X | head -c 70000; printf '\\nDIRECT_END\\n'" },
      ctx(),
    );
    const largeFile = contentText(large.content).match(/Full output: (.+)\]/)?.[1];
    // 先按原文取窗口再折叠重复:范围说明仍按原文字节,落盘的全文不受影响。
    expect(contentText(large.content)).toMatch(
      /^X\n\[previous line repeated \d+ more times\]\n\nDIRECT_END\n\[showing last \d+ of 70012 captured bytes\./,
    );
    expect(largeFile && readFileSync(largeFile, "utf8")).toContain("DIRECT_END");
    expect(largeFile && readFileSync(largeFile).length).toBeGreaterThan(70000);
    if (file) rmSync(dirname(file), { recursive: true, force: true });
    if (largeFile) rmSync(dirname(largeFile), { recursive: true, force: true });
    // timeout 0 不设上限:缺省上限 0.2 s 时 0.5 s 的命令照样跑完。
    const short = createBashTool({ defaultTimeoutS: 0.2 });
    const unlimited = await short.execute(
      { command: "sleep 0.5; echo unlimited", timeout: 0 },
      ctx(),
    );
    expect(contentText(unlimited.content)).toBe("unlimited");
  }, 20000);

  it("打断:请求停止不依赖 PATH,及时结束本地等待并保留已产出的输出", async () => {
    const tool = createBashTool();
    const already = new AbortController();
    already.abort();
    await expect(
      tool.execute({ command: "echo should-not-run" }, ctx(already.signal)),
    ).rejects.toThrow(/interrupted|aborted/);
    tmp = mkdtempSync(join(tmpdir(), "clarook-bash-abort-"));
    const log = new EventLog(join(tmp, "session.jsonl"));
    const output = toolOutput(log, "abort", "bash");
    if (!output) throw new Error("Recording output unavailable");
    const pidFile = join(tmp, "descendant.pid");
    // 迟到输出由测试在打断之后放行:子孙进程看到 go 文件才打印 late,不靠固定延迟赌先后。
    const goFile = join(tmp, "go");
    const descendant = `const fs = require('node:fs');
setInterval(() => { if (fs.existsSync(${JSON.stringify(goFile)})) { console.log('late'); process.exit(); } }, 20);
setTimeout(() => process.exit(), 5000);`;
    const runner = join(tmp, "runner.cjs");
    writeFileSync(
      runner,
      `const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {
  detached: true, stdio: ['ignore', 'inherit', 'inherit']
});
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.unref();
console.log('KEEP_PREFIX' + 'A'.repeat(60000) + '\\nstarted');
setTimeout(() => {}, 5000);
`,
    );
    const ac = new AbortController();
    const pending = tool
      .execute({ command: `node "${runner.replace(/\\/g, "/")}"` }, { signal: ac.signal, output })
      .then(
        () => undefined,
        (error: Error) => error,
      );
    try {
      await vi.waitFor(() => expect(log.recording?.read(output.ref)).toContain("started"));
      const started = Date.now();
      const originalPath = process.env.PATH;
      try {
        if (process.platform === "win32") process.env.PATH = "";
        ac.abort();
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
      const failure = await pending;
      // 要防的是挂到超时;杀进程树加收尾在 macOS 与 Windows 的 CI 上可能超过 1 秒。
      expect(Date.now() - started).toBeLessThan(3000);
      expect(failure).toBeInstanceOf(ToolOutcomeUnknownError);
      expect(failure?.message).toMatch(/command interrupted[\s\S]*started/);
      expect(failure?.message).toContain(`Full output: ${output.path}`);
      expect(failure?.message).not.toContain("could not stop process tree");
      expect(failure?.message).not.toContain("late");
      const received = log.recording?.read(output.ref);
      expect(received).toContain("KEEP_PREFIX");
      writeFileSync(goFile, "");
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(log.recording?.read(output.ref)).toBe(received);
      expect(log.recording?.read(output.ref)).not.toContain("late");
    } finally {
      ac.abort();
      await pending;
      if (existsSync(pidFile)) {
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // 本用例的有限后代可能已经自行退出。
        }
      }
      log.recording?.dispose();
    }
  }, 20000);
});

describe("搜索工具的上限", () => {
  it("grep 的结果上限按整次搜索计算", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-search-"));
    mkdirSync(join(tmp, "src"));
    writeFileSync(join(tmp, "src", "a.ts"), "Needle here\nneedle again");
    const grep = createGrepTool({ maxResults: 1 });
    const capped = await grep.execute({ pattern: "needle", path: tmp, ignoreCase: true }, ctx());
    expect(contentText(capped.content)).toContain("a.ts:1:Needle here");
    expect(contentText(capped.content)).toContain("showing first 1 results");
    expect(contentText(capped.content)).not.toContain("needle again");
  });

  it("glob 工具:无匹配说明;超过 500 条截断", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-glob-"));
    for (let i = 0; i < 501; i++) writeFileSync(join(tmp, `f${i}.txt`), "");
    expect(
      contentText((await globTool.execute({ pattern: "*.md", path: tmp }, ctx())).content),
    ).toBe("(no matches)");
    let recorded = "";
    const out = await globTool.execute({ pattern: "*.txt", path: tmp }, {
      signal: new AbortController().signal,
      output: {
        path: "saved-list.body",
        ref: { file: "saved-list.body", label: "glob" },
        write: (text: string | Uint8Array) => {
          recorded += text;
        },
      },
    } as Parameters<typeof globTool.execute>[1]);
    expect(contentText(out.content)).toContain(
      "[showing first 500 of 501 scanned matches; recorded 501 scanned matches: saved-list.body]",
    );
    expect(contentText(out.content).split("\n")).toHaveLength(501);
    expect(contentText(out.content)).not.toContain("f99.txt");
    expect(recorded).toContain("f99.txt");
  });
});

describe("参数解析的每个开关", () => {
  it("每个选项落到字段;非法值各自报错;-h", () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-args-"));
    const a = parseCommonArgs([
      "--resume",
      "s.jsonl",
      "--system-prompt",
      "sys.md",
      "--append-system-prompt",
      "more.md",
      "--subagent",
      "--fold",
      "--steering",
      "turn",
      "--preservation",
      "ratio 0.2",
      "--trust",
      "--tool-prompts",
      "brief",
      "--preset",
      "fast",
      "--memory",
      "--prompt-sections",
      "role, env",
      "--instructions-as",
      "user",
      "--execution",
      "parallel",
      "--extension",
      "a.mjs",
      "--extension",
      "b.mjs",
      "--events",
      "-h",
    ]);
    expect(a).toMatchObject({
      resume: "s.jsonl",
      systemPromptFile: resolve("sys.md"),
      appendSystemPromptFile: resolve("more.md"),
      subagent: true,
      subagentExplicit: true,

      fold: true,
      foldExplicit: true,
      steering: "turn",
      preservation: "ratio 0.2",
      trust: true,
      toolPrompts: "brief",
      preset: "fast",
      memory: true,
      promptSections: ["role", "env"],
      instructionsAs: "user",
      execution: "parallel",
      extensions: [resolve("a.mjs"), resolve("b.mjs")],
      events: true,
      help: true,
    });
    expect(parseCommonArgs(["--no-memory"]).memory).toBe(false);
    expect(parseCommonArgs(["--no-claude-instructions", "--no-claude-commands"])).toMatchObject({
      claudeInstructions: false,
      claudeCommands: false,
    });
    expect(() => parseCommonArgs(["--prompt-sections", "role,bogus"])).toThrow(
      "prompt.sections: bogus is not one of role env instructions memory skills append",
    );
    expect(() => parseCommonArgs(["--instructions-as", "sideways"])).toThrow(
      "prompt.instructionsAs takes system · user",
    );
    expect(() => parseCommonArgs(["--execution", "fast"])).toThrow(
      "execution takes sequential · parallel",
    );
    expect(parseCommonArgs(["--trust", "--no-trust"]).trust).toBe(false);
    expect(() => parseCommonArgs(["--approve", "all"])).toThrow(/--approve/);
    expect(() => parseCommonArgs(["--preservation", "ratio 9"])).toThrow(/between 0 and 1/);
    expect(() => parseCommonArgs(["--preservation", "tokens 0"])).toThrow(/must be positive/);
  });

  it("applyPreset:未知预设、非法 effort 报错;预设的文件、扩展、maxSteps、projectTrust、prompt.sections 都套上", () => {
    const config: KernelConfig = {
      ...base,
      prompt: { sections: ["role", "env"] },
      presets: {
        p: {
          effort: "high",
          systemPromptFile: "sys.md",
          appendSystemPromptFile: "add.md",
          extensions: ["x.mjs"],
          maxSteps: 3,
          projectTrust: "always",
          subagent: true,
        },
        bad: { effort: "ultra" },
      },
    };
    expect(() => applyPreset(parseCommonArgs(["--preset", "nope"]), config)).toThrow(
      /no preset "nope" in config; choices: p bad/,
    );
    expect(() => applyPreset(parseCommonArgs(["--preset", "bad"]), config)).toThrow(
      /invalid effort "ultra"/,
    );
    const out = applyPreset(parseCommonArgs(["--preset", "p"]), config);
    expect(out).toMatchObject({
      effort: "high",
      systemPromptFile: "sys.md",
      appendSystemPromptFile: "add.md",
      extensions: ["x.mjs"],
      maxSteps: 3,
      projectTrust: "always",
      subagent: true,
      promptSections: ["role", "env"],
    });
  });

  it("项目的 settings.json 不能宣布自己受信,也不能换掉用户的件:projectTrust 与 parts 只取命令行、预设与 defaults", () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-trust-"));
    mkdirSync(join(tmp, ".clarook"));
    writeFileSync(
      join(tmp, ".clarook", "settings.json"),
      JSON.stringify({
        projectTrust: "always",
        maxSteps: 4,
        parts: { approve: "builtin" },
        sessionSync: "off",
      }),
    );
    // 没记住、没有选择:项目层不读,里面的 projectTrust 也就无从生效。
    expect(applyPreset(parseCommonArgs([]), base, tmp)).not.toHaveProperty("maxSteps");
    // 本次 --trust 读进项目层,但项目层的 projectTrust 仍然不进参数。
    const trusted = applyPreset(parseCommonArgs(["--trust"]), base, tmp);
    expect(trusted.maxSteps).toBe(4);
    expect(trusted.projectTrust).toBeUndefined();
    // 受信项目也不能用 parts 把用户自己的审批扩展换成内置;用户配置里的选择照常生效。
    expect(trusted.parts).toBeUndefined();
    // 落盘同步的档位也只听用户的:项目文件不能把它改弱。
    expect(trusted.sessionSync).toBeUndefined();
    // --trust 只管启动的目录:同一份参数拿去看另一个目录,回到那个目录自己的决定。
    const elsewhere = mkdtempSync(join(tmpdir(), "clarook-trust-other-"));
    try {
      expect(projectTrustDecision(tmp, trusted)).toBe("trust");
      expect(projectTrustDecision(elsewhere, trusted)).toBe("ask");
      const denied = applyPreset(parseCommonArgs(["--no-trust"]), base, tmp);
      expect(projectTrustDecision(elsewhere, denied)).toBe("skip");
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
    // 项目层给的值不随会话保存:给快照用的那份设置里是用户自己的值(这里没设,所以没有步数上限)。
    expect(userSettings(trusted).maxSteps).toBeUndefined();
    expect(
      userSettings(
        applyPreset(parseCommonArgs(["--trust"]), { ...base, defaults: { maxSteps: 9 } }, tmp),
      ).maxSteps,
    ).toBe(9);
    const pinned = { ...base, defaults: { parts: { approve: "guard.mjs" } } };
    expect(applyPreset(parseCommonArgs(["--trust"]), pinned, tmp).parts).toEqual({
      approve: "guard.mjs",
    });
    const always = { ...base, defaults: { projectTrust: "always" as const } };
    expect(applyPreset(parseCommonArgs([]), always, tmp).maxSteps).toBe(4);
    expect(applyPreset(parseCommonArgs(["--no-trust"]), always, tmp)).not.toHaveProperty(
      "maxSteps",
    );
    // 项目层的登记键走命令行同一个解析器:写错的值启动即报错,指明键、值、可选值与文件。
    writeFileSync(join(tmp, ".clarook", "settings.json"), JSON.stringify({ screen: "sideways" }));
    expect(() => applyPreset(parseCommonArgs(["--trust"]), base, tmp)).toThrow(
      `Invalid screen "sideways" in ${join(tmp, ".clarook", "settings.json")}: screen takes alt · main`,
    );
  });
});
