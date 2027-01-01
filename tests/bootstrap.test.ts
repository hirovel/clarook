import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyPreset,
  type Bootstrap,
  beginSession,
  buildCompaction,
  latestSession,
  loadCompactionStrategy,
  MANUAL_PAGES,
  openSession,
  parseCommonArgs,
  parsePreservation,
  systemPromptFor,
} from "../cli/bootstrap.js";
import { COMMANDS } from "../cli/command-catalogue.js";
import { commandContext } from "../cli/extensions.js";
import { describeSlot } from "../cli/parts.js";
import { prepareSessionRuntime } from "../cli/session-runtime.js";
import { createTuiApp } from "../cli/tui-app.js";
import { Agent } from "../src/agent.js";
import { CHECKPOINT_PROMPTS, COMPACTION_REFERENCES } from "../src/compaction-presets.js";
import type { Preset } from "../src/config.js";
import type { Price } from "../src/cost.js";
import { lockFile } from "../src/file-lock.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { PRESET_SETTINGS } from "../src/settings.js";
import { TaskSessions } from "../src/subagent.js";
import { systemText } from "../src/system-prompt.js";
import { contentText } from "../src/tool-result.js";
import { until } from "./helpers/async.js";
import { scripted as script } from "./helpers/model.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const scripted = (model: string, turns: AssistantTurn[]) =>
  script(turns, { model, extra: { wire: ({ messages }, tools) => ({ model, messages, tools }) } });

describe("入口参数与会话文件", () => {
  it("parseCommonArgs:选项、-p、位置参数、非法值报错", () => {
    const a = parseCommonArgs([
      "--model",
      "x/y",
      "--effort",
      "minimal",
      "--compaction",
      "clear",
      "--max-steps",
      "3",
      "--json",
      "任务",
      "文本",
    ]);
    expect(a).toMatchObject({
      model: "x/y",
      effort: "low",
      compaction: "clear",
      maxSteps: 3,
      json: true,

      rest: ["任务", "文本"],
    });
    expect(parseCommonArgs(["-p", "hi", "--continue"]).rest).toEqual(["hi"]);
    expect(() => parseCommonArgs(["--effort", "ultra"])).toThrow("unknown effort level");
    expect(parseCommonArgs(["--compaction", "./x.mjs"]).compaction).toBe(resolve("./x.mjs"));
    expect(() => parseCommonArgs(["--bogus"])).toThrow("unknown option");
    expect(() => parseCommonArgs(["--model"])).toThrow("requires a value");
  });

  it("latestSession 取最近写入且有用户消息的会话,跳过 trace 文件;openSession 恢复时挂回同一文件", () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-boot-"));
    expect(latestSession(tmp)).toBeUndefined();
    const used = `${JSON.stringify({ type: "user/message", at: "t", text: "hi" })}\n`;
    const empty = `${JSON.stringify({ type: "session/start", at: "t", model: "m", system: "s" })}\n`;
    // 文件名较早的会话最后写入;文件名最新的会话没有用户消息(打开就退出)。
    writeFileSync(join(tmp, "2026-09-01T01.jsonl"), used);
    writeFileSync(join(tmp, "2026-09-02T02.jsonl"), used);
    writeFileSync(join(tmp, "2026-09-03T03.trace.jsonl"), used);
    writeFileSync(join(tmp, "2026-09-04T04.jsonl"), empty);
    // 子 agent 的会话文件比父会话晚写(进程被杀时会这样)也不选它。
    writeFileSync(join(tmp, "2026-09-01T01-sub-0c1d.jsonl"), used);
    const dir = tmp;
    const at = (file: string, seconds: number) => utimesSync(join(dir, file), seconds, seconds);
    at("2026-09-01T01.jsonl", 3_000_000);
    at("2026-09-02T02.jsonl", 2_000_000);
    at("2026-09-03T03.trace.jsonl", 5_000_000);
    at("2026-09-04T04.jsonl", 4_000_000);
    at("2026-09-01T01-sub-0c1d.jsonl", 6_000_000);
    // 旁车文件读不了时当它不存在,不挡住找会话。
    const inputs = join(tmp, "2026-09-04T04.inputs.json");
    writeFileSync(inputs, '{"draft":{"te');
    expect(latestSession(tmp)?.endsWith("2026-09-01T01.jsonl")).toBe(true);
    // 没发过消息但留着草稿或排队消息:退出时说好留到下次,接得上。
    const queued = { id: "q", text: "later", deliverAs: "followUp", paused: true };
    for (const saved of [
      { draft: { id: "d", text: "unsent" }, pending: [] },
      { draft: { id: "d", text: "" }, pending: [queued] },
    ]) {
      writeFileSync(inputs, JSON.stringify(saved));
      expect(latestSession(tmp, undefined, true)?.endsWith("2026-09-04T04.jsonl")).toBe(true);
      // 一次性运行用不上草稿,接上去等于丢掉上一次对话。
      expect(latestSession(tmp)?.endsWith("2026-09-01T01.jsonl")).toBe(true);
    }
    // 另一个界面正开着它写草稿:接上一次对话,不报被占用。
    const held = lockFile(join(tmp, "2026-09-04T04.jsonl"));
    expect(latestSession(tmp, undefined, true)?.endsWith("2026-09-01T01.jsonl")).toBe(true);
    held.release();
    rmSync(inputs);
    // 共用会话目录(CLAROOK_SESSIONS、绝对 sessionsDir)时只接当前目录的会话;没记目录的旧会话照旧可选。
    const here = join(tmp, "a");
    const there = join(tmp, "b");
    mkdirSync(here);
    mkdirSync(there);
    const bound = `${JSON.stringify({ type: "session/directory", at: "t", cwd: there, environment: "" })}\n${used}`;
    writeFileSync(join(tmp, "2026-09-05T05.jsonl"), bound);
    at("2026-09-05T05.jsonl", 7_000_000);
    expect(latestSession(tmp, here)?.endsWith("2026-09-01T01.jsonl")).toBe(true);
    expect(latestSession(tmp, there)?.endsWith("2026-09-05T05.jsonl")).toBe(true);
    const shared = join(tmp, "shared");
    mkdirSync(shared);
    writeFileSync(join(shared, "b.jsonl"), bound);
    expect(() => openSession({ continue: true }, shared, here)).toThrow("no session to resume");

    const file = join(tmp, "s.jsonl");
    const first = new EventLog(file);
    first.append({ type: "session/start", at: "t", model: "m", system: "sys" });
    // 别处开着:写明还能只读地看,命令可以直接粘贴。
    expect(() => openSession({ resume: file, continue: false })).toThrow(
      /File is in use[\s\S]*clarook inspect .*s\.jsonl/,
    );
    first.recording?.flush();
    first.recording?.dispose();
    const opened = openSession({ resume: file, continue: false });
    expect(opened.resumed).toBe(true);
    expect(opened.log.events).toHaveLength(1);
    opened.log.append({ type: "user/message", at: "t", text: "继续" });
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(2);
    opened.log.recording?.dispose();
    const source = readFileSync(file);
    writeFileSync(join(tmp, "s-extra.jsonl"), "");
    for (const reference of ["s", "s.jsonl", "2026-09-01"]) {
      const selected = openSession({ resume: reference, continue: false }, tmp);
      expect(selected.sessionFile).toBe(
        reference.startsWith("2026") ? join(tmp, "2026-09-01T01.jsonl") : file,
      );
      selected.log.recording?.dispose();
    }
    const ambiguous = () => openSession({ resume: "2026-09", continue: false }, tmp);
    expect(ambiguous).toThrow("Ambiguous session file prefix");
    expect(ambiguous).toThrow("2026-09-01T01.jsonl");
    expect(ambiguous).toThrow("2026-09-02T02.jsonl");
    expect(() => openSession({ resume: "2026-09-03", continue: false }, tmp)).toThrow("not found");
    // 界面、检视器与 RPC 显示的会话 ID:文件名都不匹配时按 ID 全文或唯一前缀找;前缀冲突报歧义。
    const identity = (sessionId: string) =>
      `${JSON.stringify({ type: "session/identity", at: "t", sessionId })}\n`;
    writeFileSync(join(tmp, "id-one.jsonl"), identity("0d8f2f9a-75a2-4340-bd49-ae599b52e569"));
    writeFileSync(join(tmp, "id-two.jsonl"), identity("0d8f7777-0000-4000-8000-000000000000"));
    for (const reference of ["0d8f2f9a-75a2-4340-bd49-ae599b52e569", "0d8f2f"]) {
      const selected = openSession({ resume: reference, continue: false }, tmp);
      expect(selected.sessionFile).toBe(join(tmp, "id-one.jsonl"));
      selected.log.recording?.dispose();
    }
    expect(() => openSession({ resume: "0d8f", continue: false }, tmp)).toThrow(
      /Ambiguous session ID prefix "0d8f":\n {2}id-one\.jsonl\n {2}id-two\.jsonl\n/,
    );
    expect(() => openSession({ resume: "", continue: false }, tmp)).toThrow("prefix is empty");
    expect(readFileSync(file)).toEqual(source);
    expect(() => openSession({ resume: join(tmp ?? "", "nope.jsonl"), continue: false })).toThrow(
      "session file not found",
    );
  });
});

describe("会话恢复", () => {
  it("历史渲染到屏幕、不重发 session/start、换模型记 session/model、检视器可重建同模型的线路正文", async () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-resume-"));
    const file = join(tmp, "s.jsonl");
    const term1 = new VirtualTerminal(100, 40);
    const firstLog = new EventLog(file);
    const app1 = createTuiApp({
      terminal: term1,
      log: firstLog,
      provider: scripted("m1", [
        {
          text: "第一轮回复",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 100, outputTokens: 5 },
        },
      ]),
      tools: [],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 20000 },
      info: { model: "m1", providerName: "p", sessionFile: file },
      systemPrompt: "原始系统提示词",
      onExit: () => {},
    });
    await app1.submit("第一轮");
    // 附件块是发送时拼上的,不是用户打的字;输入历史只取原文。
    firstLog.append({
      type: "user/message",
      at: "t",
      // 附件块后面还可能跟着缩放过的图片的说明句。
      text: 'see @a.txt @b.png\n\n<file name="a.txt">\nA\n</file>\n\n@b.png: Resized from 4000x3000 to 2000x1500 and sent as image/png (4096 bytes); multiply coordinates by 2.00 to map to the original.',
    });
    // 只附了一张缩放过的图片时没有附件块,说明句直接跟在正文后。
    firstLog.append({
      type: "user/message",
      at: "t",
      text: "look at @wide.png\n\n@wide.png: Resized from 3000x20 to 2000x13 and sent as image/jpeg (33707 bytes); multiply coordinates by 1.50 to map to the original.",
    });
    app1.stop();
    firstLog.recording?.dispose();
    const before = readFileSync(file, "utf8").trim().split("\n").length;

    // 启动时的只读画面:准备得久才画历史;画出来排在已有说明的上面,每条只画一次。先停下的不再画。
    const waiting = [true, false].map((stop) => {
      const app = createTuiApp({
        terminal: new VirtualTerminal(100, 40),
        log: EventLog.load(file),
        provider: scripted("m1", []),
        tools: [],
        compaction: { strategy: async () => null, window: 100000, reserveTokens: 20000 },
        info: { model: "m1", providerName: "p", sessionFile: file, resumed: true },
        readOnlyReason: "Preparing the session.",
        preview: (error) => {
          throw error;
        },
        onExit: () => {},
      });
      const screen = () => app.lines(100).map(stripAnsi).join("\n");
      app.note("NOTE BEFORE HISTORY");
      expect(screen()).not.toContain("第一轮回复");
      if (stop) app.stop();
      return { app, screen };
    });
    await until(() => waiting[1]?.screen().includes("第一轮回复") ?? false);
    expect(waiting[1]?.screen()).toMatch(/第一轮回复[\s\S]*resumed:[\s\S]*NOTE BEFORE HISTORY/);
    expect(waiting[1]?.screen().split("第一轮回复")).toHaveLength(2);
    expect(waiting[0]?.screen()).not.toContain("第一轮回复");
    waiting[1]?.app.stop();

    const log = EventLog.load(file, { attach: true });
    const term2 = new VirtualTerminal(100, 40);
    const app2 = createTuiApp({
      terminal: term2,
      log,
      provider: scripted("m1", [{ text: "第二轮回复", toolCalls: [], stopReason: "end" }]),
      tools: [],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 20000 },
      info: { model: "m1", providerName: "p", sessionFile: file, resumed: true },
      systemPrompt: "这份不该被用",
      onExit: () => {},
    });
    let doc = app2.lines(100).map(stripAnsi).join("\n");
    expect(doc).toContain("› 第一轮");
    expect(doc).toContain("第一轮回复");
    expect(doc).toContain(`· resumed: ${before} events, appending to`);
    expect(log.events.filter((e) => e.type === "session/start")).toHaveLength(1);
    expect(log.events.filter((e) => e.type === "session/model")).toHaveLength(0);
    // 恢复后 ↑ 依次取回这个会话以前的输入,由新到旧。
    term2.feed("\x1b[A");
    expect(app2.draft()).toBe("look at @wide.png");
    term2.feed("\x1b[A");
    expect(app2.draft()).toBe("see @a.txt @b.png");
    term2.feed("\x1b[A");
    expect(app2.draft()).toBe("第一轮");
    app2.setDraft("");

    await app2.submit("第二轮");
    doc = app2.lines(100).map(stripAnsi).join("\n");
    expect(doc).toContain("第二轮回复");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThan(before);
    expect(JSON.parse(lines[0] as string).system).toBe("原始系统提示词");
    const identity = log.events.find((event) => event.type === "session/identity");
    expect(identity?.sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(identity?.parentSession).toBeUndefined();

    // 旧请求的线路正文:模型相同,用当前 provider 重建
    app2.inspector.open();
    app2.inspector.key("\x1b[H");
    app2.inspector.key("\r");
    app2.inspector.key("5");
    const insp = app2.inspector.lines(100).map(stripAnsi).join("\n");
    expect(insp).toContain('"model": "m1"');
    app2.inspector.close();
    app2.stop();
    log.recording?.flush();
    log.recording?.dispose();

    // 换模型恢复:入口层(beginSession)记一条 session/model,界面层不再碰
    const s3 = beginSession({ resume: file, continue: false }, { model: "m2" });
    expect(s3.resumed).toBe(true);
    expect(s3.log.events.at(-1)).toMatchObject({ type: "session/model", model: "m2" });
    s3.log.recording?.flush();
    s3.log.recording?.dispose();
    // 同模型恢复不多记
    const s4 = beginSession({ resume: file, continue: false }, { model: "m2" });
    expect(s4.log.events.filter((e) => e.type === "session/model")).toHaveLength(1);
    expect(s4.log.events.filter((event) => event.type === "session/identity")).toEqual([identity]);
    s4.log.recording?.dispose();
  });

  it("压缩策略:内置名、外部模块路径(扩展点)、未知名报错", async () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-strategy-"));
    const file = join(tmp, "my-strategy.mjs");
    writeFileSync(
      file,
      "export default async (input) => ({ cleared: [], strategy: `mine(${input.events.length})` });\n",
    );
    const custom = await loadCompactionStrategy("my-strategy.mjs", undefined, tmp);
    const out = await custom({ events: [], window: 1, targetTokens: 1 });
    expect(out?.strategy).toBe("mine(0)");
    const cfg = await buildCompaction(
      {
        compaction: "clear",
        compactionReserve: 100,
        compactionTrigger: "remind",
        compactionTiming: "before-request",
        compactionRatio: 0.8,
      },
      1000,
    );
    expect(cfg).toMatchObject({
      window: 1000,
      reserveTokens: 100,
      trigger: "remind",
      ratio: 0.8,
      timing: "before-request",
    });
    await expect(loadCompactionStrategy("zip")).rejects.toThrow("unknown compaction strategy");
    writeFileSync(join(tmp, "bad.mjs"), "export const nothing = 1;\n");
    await expect(loadCompactionStrategy(join(tmp, "bad.mjs"))).rejects.toThrow(
      "must default-export a function",
    );
    // 文件模板、输出上限和保留策略必须真的送进摘要调用，不只是设置展示。
    const template = join(tmp, "summary.md");
    const instructions = "Keep exact paths.\n\n## Next action\nWrite the next step.";
    writeFileSync(template, instructions);
    const configured = await buildCompaction(
      {
        compaction: "llm",
        compactionPrompt: "summary.md",
        compactionMaxTokens: 73,
        preservation: "tokens 1",
      },
      100000,
      tmp,
    );
    expect(configured.timing).toBe("before-and-after-turn");
    for (const reference of COMPACTION_REFERENCES)
      expect((await buildCompaction(reference.values, 100000)).timing).toBe(
        "before-and-after-turn",
      );
    const log = new EventLog();
    log.append({ type: "session/start", at: "t", model: "m", system: "Work on code." });
    log.append({ type: "user/message", at: "t", text: "Keep the goal." });
    log.append({ type: "user/message", at: "t", text: "Older findings. ".repeat(80) });
    log.append({ type: "user/message", at: "t", text: "More findings. ".repeat(80) });
    log.append({ type: "user/message", at: "t", text: "Continue." });
    const provider: Provider = {
      model: "m",
      wire: ({ messages }) => ({ messages }),
      async complete({ messages }, tools, opts) {
        expect(messages.at(-1)).toEqual({ role: "user", content: instructions });
        expect(tools).toEqual([]);
        expect(opts?.maxTokens).toBe(73);
        return { text: "Next: verify the code.", toolCalls: [], stopReason: "end" };
      },
    };
    expect(
      await configured.strategy({
        events: log.events,
        window: configured.window,
        targetTokens: 50000,
        ...(configured.preservation && { preservation: configured.preservation }),
        provider,
      }),
    ).toMatchObject({ summary: "Next: verify the code." });
    // 真正summary组合须接入独立切点与更新协议，不能仅更换llm的显示名。
    const reference = COMPACTION_REFERENCES.find((item) => item.id === "structured-summary");
    if (!reference) throw new Error("Structured summary composition is missing");
    const summary = await buildCompaction({ preservation: "tokens 1" }, 100000);
    const captured: string[] = [];
    expect(
      await summary.strategy({
        events: log.events,
        window: summary.window,
        targetTokens: 50000,
        ...(summary.preservation && { preservation: summary.preservation }),
        provider: {
          model: "m",
          async complete({ messages }, tools, opts) {
            expect(messages[0]?.content).toBe(CHECKPOINT_PROMPTS.system);
            expect(tools).toEqual([]);
            expect(opts?.maxTokens).toBeUndefined();
            captured.push(contentText(messages[1]?.content ?? ""));
            return { text: "Structured handoff.", toolCalls: [], stopReason: "end" };
          },
        },
      }),
    ).toMatchObject({ summary: "Structured handoff.", coversFrom: 1, coversUpTo: 4 });
    expect(captured).toHaveLength(1);
    expect(captured[0]).toContain("[User]: Keep the goal.");
    expect(captured[0]).toContain(CHECKPOINT_PROMPTS.initial);
    expect(captured[0]).not.toContain("[User]: Continue.");
    await expect(buildCompaction({ compactionPrompt: "pi" }, 100000)).rejects.toThrow(
      'renamed to "checkpoint"',
    );
    writeFileSync(template, " ");
    await expect(buildCompaction({ compactionPrompt: template }, 100000)).rejects.toThrow("empty");
    await expect(buildCompaction({ compactionPrompt: "typo" }, 100000)).rejects.toThrow(
      "Unknown summary template",
    );
    await expect(
      buildCompaction({ compaction: "clear", compactionPrompt: "missing.md" }, 100000),
    ).resolves.toHaveProperty("strategy");
  });

  it("工厂先注册模型再初始化,即时更新同一选择,退役后不能修改新宿主", async () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-provider-host-"));
    const extension = join(tmp, "provider.mjs");
    writeFileSync(
      extension,
      `
      export const probe = { factories: 0, disposed: 0, context: undefined };
      export default (ctx) => {
        probe.factories++; probe.context = ctx;
        const register = (version, models = [{ name: "x", contextWindow: 64000 }]) =>
          ctx.registerProvider("plugin", { models, requiresApiKey: false,
            create(model) { return { model, async complete() {
              return { text: version, toolCalls: [], stopReason: "end" };
            } }; }
          });
        register("first");
        // 选路途中换了模型:这次选路作废,按新选的模型发。
        ctx.registerVirtualModel({ provider: "auto", id: "pick", route() {
          ctx.session.setModel("plugin", "x");
          return { model: "plugin/x" };
        } });
        return { commands: [{ name: "route", description: "Use the router",
          handler() { ctx.session.setModel("auto", "pick"); }
        }, { name: "update-provider", description: "Update provider",
          handler() { register("second", [{ name: "y", contextWindow: 128000 }]); }
        }, { name: "remove-provider", description: "Remove provider",
          handler() { ctx.unregisterProvider("plugin"); }
        }], dispose() { probe.disposed++; } };
      };
    `,
    );
    const { probe } = await import(pathToFileURL(extension).href);
    const args = {
      ...parseCommonArgs(["--extension", extension, "--model", "plugin/x"]),
      subagent: false,
    };
    const log = new EventLog();
    const boot: Bootstrap = {
      config: { default: "plugin/x", providers: {} },
      configCreated: false,
      refreshCatalog: () => {},
      settingsFor: () => boot.settings,
      choose() {
        throw new Error("Base chooser cannot select extension provider");
      },
      chooseOrNone() {
        throw new Error("Base chooser cannot select extension provider");
      },
      resolve: (value) => value,
      settings: {
        listModels: () => [],
        switchModel() {
          throw new Error("No base provider");
        },
        setKey() {},
        setDefault() {},
      },
    };
    const refreshed: string[] = [];
    const runtime = await prepareSessionRuntime({
      onContinuationError(error) {
        throw error;
      },
      boot,
      args,
      sessions: new TaskSessions(log),
      sessionFile: join(tmp, "session.jsonl"),
      entryCwd: tmp,
      argv: { values: ["--extension", extension, "--model", "plugin/x"], mode: "interactive" },
      onProviderChanged: (choice) => refreshed.push(choice.model),
    });
    if (!runtime) throw new Error("Expected a prepared runtime");
    const agent = new Agent({
      log,
      provider: runtime.choice.provider,
      tools: [],
      onContinuationError(error) {
        throw error;
      },
    });
    try {
      expect(probe.factories).toBe(1);
      expect(log.events.find((event) => event.type === "session/start")).toMatchObject({
        model: "x",
      });
      expect(runtime.settings.listModels()).toContain("plugin/x");
      runtime.activate();
      runtime.bindAgent(agent);
      await agent.prompt("First");
      await runtime.commands
        .find((command) => command.name === "route")
        ?.handler("", commandContext({ cwd: tmp, log }));
      expect(runtime.choice.virtual).toBe(true);
      const rerouted = await runtime.resolveModel({
        events: log.events,
        input: { messages: [] },
        reason: "user",
      });
      expect(rerouted).toMatchObject({ modelLocator: "plugin/x" });
      expect(rerouted).not.toHaveProperty("selectedModel");
      await runtime.commands
        .find((command) => command.name === "update-provider")
        ?.handler("", commandContext({ cwd: tmp, log }));
      expect(runtime.choice).toMatchObject({ model: "x", contextWindow: 64000 });
      expect(runtime.settings.listModels()).toContain("plugin/y");
      await agent.prompt("Second");
      const answers = log.events.filter((event) => event.type === "assistant/message");
      expect(JSON.stringify(answers)).toContain("first");
      expect(JSON.stringify(answers)).toContain("second");
      await runtime.commands
        .find((command) => command.name === "remove-provider")
        ?.handler("", commandContext({ cwd: tmp, log }));
      expect(runtime.choice.model).toBe("x");
      expect(runtime.choice.unavailable).toBeTruthy();
      await expect(agent.prompt("Unavailable")).rejects.toThrow(/provider/i);
      expect(refreshed).toEqual(["pick", "x", "x", "x"]);
    } finally {
      await runtime.dispose();
    }
    expect(probe.disposed).toBe(1);
    expect(() => probe.context.registerProvider("late", {})).toThrow(/inactive/);
    const rejected = new EventLog();
    await expect(
      prepareSessionRuntime({
        onContinuationError(error) {
          throw error;
        },
        boot,
        args: { ...args, model: "missing/x" },
        sessions: new TaskSessions(rejected),
        sessionFile: join(tmp, "rejected.jsonl"),
        entryCwd: tmp,
      }),
    ).rejects.toThrow();
    expect(probe.factories).toBe(2);
    expect(probe.disposed).toBe(2);
    expect(rejected.events.some((event) => event.type === "session/start")).toBe(false);
    expect(() => probe.context.unregisterProvider("plugin")).toThrow(/inactive/);
  });

  it("同一槽两个扩展:未选沿用后装载者,parts 选前者或内置;恢复时选中件缺失,在请求前失败;maxCost 到上限停下并拒绝新一轮", async () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-parts-"));
    const dir = tmp;
    const [a, b] = ["a.mjs", "b.mjs"].map((name) => {
      const file = join(dir, name);
      writeFileSync(
        file,
        `export default () => ({ slots: { approve: () => ({ allowed: false, reason: "denied by ${name}" }) } });`,
      );
      return file;
    }) as [string, string];
    writeFileSync(join(dir, "notes.txt"), "hello");
    const run = async (
      extensions: string[],
      defaults: Preset = {},
      scene: {
        log?: EventLog;
        provider?: Provider;
        price?: Price;
        subagent?: boolean;
        side?: boolean;
      } = {},
    ) => {
      const log = scene.log ?? new EventLog();
      const provider =
        scene.provider ??
        scripted("m", [
          {
            text: "",
            toolCalls: [{ id: "c1", name: "read", args: { path: "notes.txt" } }],
            stopReason: "tool",
          },
          { text: "done", toolCalls: [], stopReason: "end" },
        ]);
      const choice = {
        model: "m",
        providerName: "p",
        contextWindow: 100000,
        provider,
        ...(scene.price && { price: scene.price }),
      };
      const boot: Bootstrap = {
        config: { default: "p/m", providers: {} },
        configCreated: false,
        refreshCatalog: () => {},
        settingsFor: () => boot.settings,
        choose: () => choice,
        chooseOrNone: () => choice,
        resolve: (value) => value,
        settings: { listModels: () => [], switchModel: () => choice, setKey() {}, setDefault() {} },
      };
      // 与界面恢复同一条路:会话记下的设置值作为最低层,经 applyPreset 变成参数。
      const args = applyPreset(
        parseCommonArgs(extensions.flatMap((file) => ["--extension", file])),
        { default: "p/m", providers: {}, defaults },
        dir,
      );
      const runtime = await prepareSessionRuntime({
        onContinuationError(error) {
          throw error;
        },
        boot,
        args: { ...args, subagent: scene.subagent ?? false },
        sessions: new TaskSessions(log),
        sessionFile: join(dir, `${Math.random()}.jsonl`),
        entryCwd: dir,
      });
      if (!runtime) throw new Error("Expected a prepared runtime");
      const agent = new Agent({
        log,
        provider,
        resolveModel: runtime.resolveModel,
        tools: runtime.tools,
        slots: runtime.slots,
        onContinuationError(error) {
          throw error;
        },
      });
      runtime.activate();
      runtime.bindAgent(agent);
      let failure: unknown;
      try {
        await agent.prompt("Read notes.txt");
      } catch (error) {
        failure = error;
      }
      const result = log.events.find((e) => e.type === "tool/result");
      const outcome = {
        projectMcp: runtime.mcpPolicy.projectInUse(),
        untrusted: runtime.mcpPolicy.entries().flatMap((e) => (e.untrusted ? [e.name] : [])),
        rewritten: await runtime.slots?.providerRequest?.(
          { url: "u", headers: {}, body: {} },
          new AbortController().signal,
        ),
        parts: runtime.parts,
        // 缓存保活的最后一个处理器(设了上限时是内置的那个)此刻的决定。
        warming: await runtime.cacheWarmingHandlers?.at(-1)?.({
          warmCost: 0,
          missCost: 0,
          continuationProbability: 1,
          action: "warm",
        }),
        log,
        failure,
        result: result?.type === "tool/result" ? contentText(result.content) : undefined,
        // 旁问 /btw 走同一个 resolveModel:到了上限同样在请求之前拒绝。
        side: scene.side
          ? await agent.ask("q").then(
              () => "sent",
              (error: unknown) => String(error),
            )
          : undefined,
      };
      await runtime.dispose();
      return { ...outcome, refusal: runtime.switchRefusal(choice) };
    };
    // 未选:与改动前相同,后装载的 b 胜出;两个提供者都列出。
    const unset = await run([a, b]);
    expect(describeSlot(unset.parts, "approve")).toMatchObject({
      names: ["a.mjs", "b.mjs"],
      active: { kind: "part", name: "b.mjs" },
      chosen: false,
    });
    expect(unset.result).toContain("denied by b.mjs");
    // 选前者:即使后装载者也提供这个槽,调用的是 a 的审批。
    const first = await run([a, b], { parts: { approve: "a.mjs" } });
    expect(first.result).toContain("denied by a.mjs");
    // 选内置:不设门,调用照常执行。
    const builtin = await run([a, b], { parts: { approve: "builtin" } });
    expect(builtin.result).toContain("hello");
    // 恢复:会话记下的 parts 指向 a(恢复把记下的值放在最低层,见 tui-settings 测试),这次只装了 b。
    // 不回落到 b 或内置,也不发请求。
    const missing = await run([b], { parts: { approve: "a.mjs" } });
    expect(missing.parts.active("approve")).toEqual({ kind: "missing", name: "a.mjs" });
    expect(String(missing.failure)).toMatch(/approve → a\.mjs.*\/pipeline/);
    expect(missing.log.events.some((e) => e.type === "request")).toBe(false);
    // 设置只配置内置实现:扩展件在位时,steering、execution 给什么值都不换掉它(启动与恢复因此一致)。
    // maxSteps 是唯一的例外:给了步数上限就用内置终止,上限不会被扩展悄悄吃掉。
    const loop = join(dir, "loop.mjs");
    writeFileSync(
      loop,
      "export default () => ({ slots: { steering: () => false, execution: 'parallel', termination: () => false } });",
    );
    for (const defaults of [
      { steering: "turn" },
      { steering: "step" },
      { execution: "sequential" },
    ])
      for (const slot of ["steering", "execution", "termination"] as const)
        expect((await run([loop], defaults as Preset)).parts.active(slot).kind, slot).toBe("part");
    expect((await run([loop], { maxSteps: 3 })).parts.active("termination").kind).toBe("builtin");
    // maxCost 同理选内置终止;parts 明确选了件时用件。模型没有价格就算不出花费:请求之前拒绝。
    const unpriced = await run([loop], { maxCost: 1 });
    expect(unpriced.parts.active("termination").kind).toBe("builtin");
    expect(String(unpriced.failure)).toContain(
      "maxCost is set, but p/m has no price, so spending cannot be estimated. Set a price for the model or unset maxCost.",
    );
    expect(unpriced.log.events.some((e) => e.type === "request")).toBe(false);
    // 途中换到这样的模型,下一次请求必定发不出:换的时候就拒绝。没设上限时可以换。
    expect(unpriced.refusal).toMatch(/^maxCost is set, but p\/m has no price\./);
    expect((await run([loop])).refusal).toBeUndefined();
    const chosen = await run([loop], { maxCost: 1, parts: { termination: "loop.mjs" } });
    expect(chosen.parts.active("termination").kind).toBe("part");
    // 花费上限:每个请求 1000 输入 token × $10/百万 = $0.01。到 $0.035 时第 4 个请求之后停,不发第 5 个。
    let sent = 0;
    const spender: Provider = {
      model: "m",
      wire: ({ messages }, tools) => ({ model: "m", messages, tools }),
      async complete() {
        sent++;
        return {
          text: "",
          toolCalls: [{ id: `c${sent}`, name: "read", args: { path: "notes.txt" } }],
          stopReason: "tool",
          ...(sent !== 5 && { usage: { inputTokens: 1000, outputTokens: 0 } }),
        };
      },
    };
    const priced = { provider: spender, price: { input: 10, output: 0 } };
    const capped = await run([], { maxCost: 0.035 }, priced);
    expect(capped.failure).toBeUndefined();
    expect(capped.log.events.filter((e) => e.type === "request")).toHaveLength(4);
    expect(capped.log.events.at(-1)).toMatchObject({
      type: "decision",
      slot: "termination",
      steps: 4,
      reason: "cost limit $0.035 reached (estimated $0.04)",
    });
    // 到了上限,空闲时的缓存保活也停:下一轮发不出去,保活只会接着花钱。没到上限时不干预。
    expect(capped.warming).toEqual({ action: "stop" });
    const under = scripted("m", [
      { text: "", stopReason: "end", toolCalls: [], usage: { inputTokens: 1000, outputTokens: 0 } },
    ]);
    expect(
      (await run([], { maxCost: 5 }, { provider: under, price: { input: 10, output: 0 } })).warming,
    ).toBeUndefined();
    // 已到上限的会话(例如恢复后)不开新一轮:请求之前拒绝,说清估算、上限和怎么继续。
    // 被拒的用户消息已在日志里、会随下一条发出,报错照实说;旁问不进对话,不这么说。
    const atCap = await run([], { maxCost: 0.035 }, { ...priced, log: capped.log, side: true });
    for (const refused of [atCap.failure, atCap.side])
      expect(String(refused)).toContain(
        "This session's estimated cost $0.04 has reached maxCost $0.035, so nothing was sent. Raise maxCost",
      );
    const kept = "Your message stays in the conversation and is sent together with your next one.";
    expect(String(atCap.failure)).toContain(kept);
    expect(String(atCap.side)).not.toContain(kept);
    expect(capped.log.events.filter((e) => e.type === "request")).toHaveLength(4);
    // 调高上限就能继续。第 5 个请求没报用量:不停下,按已知小计继续算,第 7 个请求后到 $0.06。
    const raised = await run([], { maxCost: 0.055 }, { ...priced, log: capped.log });
    expect(raised.failure).toBeUndefined();
    expect(sent).toBe(7);
    expect(raised.log.events.at(-1)).toMatchObject({
      reason: "cost limit $0.055 reached (estimated $0.06)",
    });
    // 供应商从不回用量时估算不出来:第一步之后就停并说明,不当作没花钱一直跑。
    const silent = await run(
      [],
      { maxCost: 1 },
      {
        price: { input: 10, output: 0 },
        provider: scripted("m", [
          {
            text: "",
            stopReason: "tool",
            toolCalls: [{ id: "n", name: "read", args: { path: "notes.txt" } }],
          },
          { text: "never sent", stopReason: "end", toolCalls: [] },
        ]),
      },
    );
    expect(silent.log.events.filter((e) => e.type === "request")).toHaveLength(1);
    expect(silent.log.events.at(-1)).toMatchObject({
      reason: "cost limit $1.00 cannot be checked: a request has no usage or no price",
    });
    // 第一个请求失败(例如 key 填错)没有返回事实,不算“不回用量”:按零花费继续,修好后照常发送。
    let attempts = 0;
    const flaky: Provider = {
      model: "m",
      wire: ({ messages }, tools) => ({ model: "m", messages, tools }),
      async complete() {
        if (attempts++ === 0) throw new Error("provider 401: invalid key");
        return { text: "ok", stopReason: "end", toolCalls: [] };
      },
    };
    const failed = await run(
      [],
      { maxCost: 1 },
      { price: { input: 10, output: 0 }, provider: flaky },
    );
    expect(String(failed.failure)).toContain("invalid key");
    const retried = await run(
      [],
      { maxCost: 1 },
      { price: { input: 10, output: 0 }, provider: flaky, log: failed.log },
    );
    expect(retried.failure).toBeUndefined();
    expect(attempts).toBe(2);
    // 子会话花费也计入上限:父请求 $0.01,子会话 $0.03,这一步结束时合计 $0.04。
    const u = (inputTokens: number) => ({ inputTokens, outputTokens: 0 });
    const scene = {
      subagent: true,
      price: { input: 10, output: 0 },
      provider: scripted("m", [
        {
          text: "",
          stopReason: "tool",
          toolCalls: [{ id: "t", name: "task", args: { task: "x" } }],
          usage: u(1000),
        },
        { text: "ok", stopReason: "end", toolCalls: [], usage: u(3000) },
        { text: "ok", stopReason: "end", toolCalls: [] },
      ]),
    };
    const childCapped = await run([], { maxCost: 0.035 }, scene);
    expect(childCapped.log.events.at(-1)).toMatchObject({
      type: "decision",
      slot: "termination",
      reason: "cost limit $0.035 reached (estimated $0.04)",
    });
    // 请求改写是一条链:直接给 slots.providerRequest 的扩展与返回 onProviderRequest 的扩展按装载顺序都执行。
    const [direct, hook] = [
      [
        "direct.mjs",
        "slots: { providerRequest: ({ headers }) => ({ headers: { ...headers, 'x-direct': '1' } }) }",
      ],
      [
        "hook.mjs",
        "onProviderRequest: ({ headers }) => ({ headers: { ...headers, 'x-hook': headers['x-direct'] ?? 'not seen' } })",
      ],
    ].map(([name, body]) => {
      const file = join(dir, name as string);
      writeFileSync(file, `export default () => ({ ${body} });`);
      return file;
    }) as [string, string];
    expect((await run([direct, hook])).rewritten?.headers).toEqual({
      "x-direct": "1",
      "x-hook": "1",
    });
    // 只有禁用服务器的 .mcp.json 没有东西可审,也就没人问过:未受信目录里它仍不算在用,
    // 之后在设置里改它不会写文件,也不会按磁盘上的新内容连接。用户说了受信才在用。
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { off: { command: "true", enabled: false } } }),
    );
    expect(await run([])).toMatchObject({ projectMcp: false, untrusted: ["off"] });
    expect(await run([], { projectTrust: "always" })).toMatchObject({
      projectMcp: true,
      untrusted: [],
    });
  });

  it("新会话保存具名正文,初稿与能力共用发现结果,恢复不重建正文", async () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-prompt-"));
    const p = systemPromptFor({}, tmp);
    // 环境事实不进系统提示词:目录、日期这类会变的内容放在这里,会让后面的工具定义无法跨会话命中缓存。
    expect(p.system.map((s) => s.id)).toEqual(["role"]);
    expect(p.system.every((s) => s.enabled && s.text.length > 0)).toBe(true);
    expect(systemText(p.system)).not.toMatch(/working directory: |date: |os: /);
    // 提示词列出的文档页必须都在,两种语言都有,目录也都链到;否则模型被指向不存在的文件。
    const root = resolve(import.meta.dirname, "..");
    const pages = (dir: string) =>
      readdirSync(join(root, dir))
        .filter((f) => f.endsWith(".md"))
        .map((f) => f.slice(0, -3));
    expect(pages("manual").sort()).toEqual([...MANUAL_PAGES].sort());
    expect(pages("manual/zh-CN").sort()).toEqual([...MANUAL_PAGES].sort());
    for (const page of MANUAL_PAGES) {
      expect(systemText(p.system)).toContain(page);
      expect(readFileSync(join(root, "README.md"), "utf8")).toContain(`(manual/${page}.md)`);
      expect(readFileSync(join(root, "README.zh-CN.md"), "utf8")).toContain(
        `(manual/zh-CN/${page}.md)`,
      );
    }
    // 每个设置键与斜杠命令在两种语言的手册里都写到。
    for (const dir of ["manual", "manual/zh-CN"]) {
      const text = MANUAL_PAGES.map((page) =>
        readFileSync(join(root, dir, `${page}.md`), "utf8"),
      ).join("\n");
      const missing = [
        ...PRESET_SETTINGS.map(({ key }) => key),
        ...COMMANDS.map(({ name }) => `/${name}`),
      ];
      expect(missing.filter((word) => !text.includes(word))).toEqual([]);
    }
    const file = join(tmp, ".agents", "skills", "proof", "SKILL.md");
    mkdirSync(join(tmp, ".agents", "skills", "proof"), { recursive: true });
    writeFileSync(file, "---\nname: proof\ndescription: Original catalog\n---\nOriginal body");
    const extension = join(tmp, "runtime.mjs");
    writeFileSync(
      extension,
      `export const control = { name: "runtime-probe", disposed: 0, renders: 0, results: [] };
      export const toolRenderers = { read() { control.renders++; return ["runtime renderer"]; } };
      export default ({ cwd, log }) => ({
        toolRenderers,
        commands: [{ name: control.name, description: "Inspect command context",
          handler(args, ctx) {
            control.results.push({ args, cwd: ctx.cwd, ownLog: ctx.log === log, hasUI: ctx.hasUI });
          }
        }],
        dispose() { control.disposed++; }
      });`,
    );
    const { control, toolRenderers } = (await import(pathToFileURL(extension).href)) as {
      control: { name: string; disposed: number; renders: number; results: unknown[] };
      toolRenderers: Record<string, unknown>;
    };
    const args = {
      ...parseCommonArgs(["--extension", extension]),
      skillsMode: "auto" as const,
      subagent: false,
    };
    const choice = {
      model: "m",
      providerName: "p",
      contextWindow: 100000,
      provider: scripted("m", []),
    };
    const boot: Bootstrap = {
      config: { default: "p/m", providers: {} },
      configCreated: false,
      refreshCatalog: () => {},
      settingsFor() {
        return this.settings;
      },
      choose: () => choice,
      chooseOrNone: () => choice,
      resolve: (value) => value,
      settings: {
        listModels: () => [],
        switchModel: () => choice,
        setKey() {},
        setDefault() {},
      },
    };
    const session = beginSession(args, choice, tmp, join(tmp, "sessions"));
    writeFileSync(file, "---\nname: proof\ndescription: Changed catalog\n---\nChanged body");
    const runtime = await prepareSessionRuntime({
      onContinuationError: (error) => {
        throw error;
      },
      boot,
      args,
      ...session,
      sessions: new TaskSessions(session.log),
    });
    if (!runtime) throw new Error("Expected a prepared runtime");
    try {
      expect(runtime.toolRenderers?.read).toBe(toolRenderers.read);
      expect(control.renders).toBe(0);
      const command = runtime.commands.find((item) => item.name === "runtime-probe");
      if (!command) throw new Error("Expected the loaded extension command");
      const before = [...session.log.events];
      await command.handler(
        "raw  arguments",
        commandContext({ cwd: runtime.cwd, log: session.log }),
      );
      expect(control.results).toEqual([
        {
          args: "raw  arguments",
          cwd: tmp,
          ownLog: true,
          hasUI: false,
        },
      ]);
      expect(session.log.events).toEqual(before);
      expect(runtime.skills.items.find((skill) => skill.name === "proof")?.body).toBe(
        "Original body",
      );
      const start = session.log.events[0];
      expect(start?.type === "session/start" && systemText(start.system)).toContain(
        "Original catalog",
      );
      expect(
        systemText(systemPromptFor(args, tmp, { skillDiscovery: runtime.skills }).system),
      ).toContain("Original catalog");
    } finally {
      await runtime.dispose();
      await session.log.checkpoint();
      session.log.recording?.dispose();
    }
    const restored = beginSession({ ...args, resume: session.sessionFile }, choice, tmp);
    try {
      expect(restored.skillDiscovery).toBeUndefined();
      expect(restored.log.events).toEqual(session.log.events);
      expect(control.disposed).toBe(1);
      expect(control.renders).toBe(0);
      // 扩展命令与内置命令同名仍是启动错误,且在 MCP 启动前报出;与技能同名只是盖过技能,不算冲突。
      control.name = "help";
      const marker = join(tmp, "mcp-started");
      const server = join(tmp, "mcp.mjs");
      writeFileSync(
        server,
        `import { writeFileSync } from "node:fs";
        writeFileSync(${JSON.stringify(marker)}, "started");
        await import(${JSON.stringify(pathToFileURL(resolve("tests/helpers/mcp-server.mjs")).href)});`,
      );
      boot.config.mcp = {
        servers: { conflict: { command: process.execPath, args: [server], required: true } },
      };
      await expect(
        prepareSessionRuntime({
          onContinuationError: (error) => {
            throw error;
          },
          boot,
          args,
          ...restored,
          sessions: new TaskSessions(restored.log),
        }),
      ).rejects.toThrow(/built-in \/help/);
      expect(control.disposed).toBe(2);
      expect(control.renders).toBe(0);
      expect(existsSync(marker)).toBe(false);
    } finally {
      restored.log.recording?.dispose();
    }
  });
});

describe("配置里的可选项:命令行 > 预设 > defaults > 内置缺省", () => {
  it("defaults 给全局缺省,预设覆盖它,显式命令行再覆盖预设;prompt 段与 skills 同序", () => {
    const config = {
      default: "p/m",
      providers: {},
      defaults: {
        compaction: "clear",
        projectTrust: "never" as const,
        execution: "parallel" as const,
        steering: "turn" as const,
        preservation: "ratio 0.3",
        toolPrompts: "brief" as const,

        fold: true,
        subagent: true,
        prompt: {
          memory: true,
          instructionsAs: "user" as const,
          skills: { mode: "manual" as const },
        },
      },
      presets: {
        fast: {
          compaction: "llm",
          projectTrust: "always" as const,
          toolPrompts: "rules" as const,
          prompt: { memory: false },
        },
      },
    };
    // defaults 逐键进参数由 settings 的登记表用例覆盖;这里只看分层。
    const byPreset = applyPreset(parseCommonArgs(["--preset", "fast"]), config);
    expect(byPreset).toMatchObject({
      compaction: "llm",
      projectTrust: "always",
      toolPrompts: "rules",
      memory: false,
      execution: "parallel",
    });
    const byFlags = applyPreset(
      parseCommonArgs([
        "--preset",
        "fast",
        "--compaction",
        "pipeline",
        "--steering",
        "step",
        "--project-trust",
        "ask",
      ]),
      config,
    );
    expect(byFlags).toMatchObject({
      compaction: "pipeline",
      steering: "step",
      projectTrust: "ask",
    });
    expect(() =>
      applyPreset(parseCommonArgs([]), { ...config, defaults: { preservation: "lots" } }),
    ).toThrow("preservation must be");
    expect(() => parseCommonArgs(["--steering", "sideways"])).toThrow("steering takes step · turn");
    expect(parsePreservation("tokens 5000").label).toBe("keepCheckpointTokens(5000)");
    expect(parsePreservation("tokens 5000", "llm").label).toBe("keepRecentTokens(5000)");
    expect(parsePreservation("ratio 0.25").label).toBe("keepCheckpointRatio(0.25)");
    expect(() => parsePreservation("ratio 3")).toThrow("between 0 and 1");
    for (const spec of ["ratio .", "ratio 0.0.1", `tokens ${"9".repeat(310)}`])
      expect(() => parseCommonArgs(["--preservation", spec])).toThrow("finite number");
  });
});
