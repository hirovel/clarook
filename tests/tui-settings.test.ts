import { contentText, textResult } from "../src/tool-result.js";
// 验证用户能完成的调整流程:作用域、真实请求、恢复、错误、窄屏与长列表。

import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { loadExtensions } from "../cli/extensions.js";
import type { McpPolicyEntry } from "../cli/mcp/policy.js";
import { PartRegistry } from "../cli/parts.js";
import type { ReviewControl } from "../cli/review.js";
import { SessionInputs } from "../cli/session-inputs.js";
import { restoreSessionSetup, type SessionSetup } from "../cli/session-setup.js";
import { renderStatusLayout } from "../cli/status-layout.js";
import { buildCompaction } from "../cli/strategies.js";
import { createTuiApp, type TuiAppDeps } from "../cli/tui-app.js";
import { visibleWidth } from "../cli/ui/index.js";
import {
  COMPACTION_REFERENCES,
  DEFAULT_COMPACTION_SETTINGS,
  summaryPrompt,
} from "../src/compaction-presets.js";
import type { Preset } from "../src/config.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { queueToTurnEnd } from "../src/loop.js";
import type { Message } from "../src/messages.js";
import { PIPELINE_STAGES } from "../src/pipeline.js";
import { planTool } from "../src/plan.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { setSetting, settingDef } from "../src/settings.js";
import { DEFAULT_STATUS_WIDGETS, STATUS_WIDGETS } from "../src/status-bar.js";
import { createToolSearch } from "../src/tool-discovery.js";
import { defineTool, type Tool } from "../src/tools.js";
import { tick } from "./helpers/async.js";
import { testDirectory } from "./helpers/setup.js";
import { inspectPage } from "./helpers/tui-app.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

const DOWN = "\x1b[B",
  ENTER = "\r",
  ESC = "\x1b",
  TAB = "\t";
const echo = defineTool({
  name: "echo",
  description: "Echo the text back.",
  parameters: Type.Object({ text: Type.String() }),
  async execute(a) {
    return textResult(a.text);
  },
});

function boot(over: Partial<TuiAppDeps> = {}, size = [120, 40]) {
  const saved: [string, unknown][] = [];
  let defaults: Preset = { foldSteps: 5 };
  const presets: { name: string; values: Preset }[] = [];
  const requests: string[][] = [];
  const provider: Provider = {
    model: "m",
    async complete({ messages: _messages }, tools): Promise<AssistantTurn> {
      requests.push(tools.map((t) => t.name));
      return { text: "ok", toolCalls: [], stopReason: "end" };
    },
  };
  const term = new VirtualTerminal(size[0], size[1]);
  const log = new EventLog();
  const app = createTuiApp({
    terminal: term,
    log,
    provider,
    tools: [echo, planTool],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "sys",
    foldSteps: 5,
    settings: {
      listModels: () => [],
      switchModel: () => {
        throw new Error("no");
      },
      setKey: () => {},
      setDefault: () => {},
      settingLayers: () => ({ defaults }),
      saveSetting: (key, value) => {
        saved.push([key, value]);
        defaults = setSetting(defaults, key, value);
      },
      saveSettings: (values) => {
        for (const [key, value] of Object.entries(values)) {
          saved.push([key, value]);
          defaults = setSetting(defaults, key, value);
        }
      },
      listPresets: () => presets,
      savePreset: (name, values) => {
        presets.push({ name, values });
      },
      usePreset: (name) => {
        defaults = presets.find((p) => p.name === name)?.values ?? {};
      },
    },
    onExit: () => {},
    ...over,
  });
  const doc = () => app.lines(size[0]).map(stripAnsi).join("\n");
  const menu = () => app.dialogLines().map(stripAnsi).join("\n");
  return { app, term, doc, menu, saved, presets, requests, log, defaults: () => defaults };
}

describe("Agent setup", () => {
  it("MCP设置使用原服务器目标，不写defaults；声明、发现和只读来源可区分", async () => {
    const policy: McpPolicyEntry = {
      name: "docs.v1",
      source: "config.json",
      editable: true,
      exposure: "deferred",
      toolExposure: {},
    };
    const updates: string[] = [];
    const log = new EventLog();
    const deferred = {
      ...echo,
      name: "mcp__docs_v1__echo",
      exposure: "deferred" as const,
      namespace: { name: policy.name },
    };
    const tools: Tool[] = [echo, deferred];
    tools.push(createToolSearch({ log, tools: () => tools }));
    const { app, doc, menu, saved, requests } = boot(
      {
        log,
        tools,
        resources: {
          extensions: [],
          diagnostics: [],
          mcp: [{ name: "offline", source: "config.json", skipped: true }],
        },
        mcp: {
          statuses: () => [
            {
              name: policy.name,
              source: policy.source,
              exposure: policy.exposure,
              phase: "ready",
              transport: "stdio",
              toolCount: 1,
              ms: 1,
              missingVars: [],
            },
          ],
        },
        mcpPolicy: {
          entries: () => [policy, { ...policy, name: "offline", enabled: false }],
          projectInUse: () => true,
          async update(name, field, value) {
            expect(name).toBe(policy.name);
            updates.push(field);
            Object.assign(policy, { [field]: value });
          },
        },
      },
      [60, 30],
    );
    app.setDraft("Keep this draft.");
    try {
      await app.command("/mcp");
      expect(doc()).toContain("1 discoverable");
      expect(doc()).toContain("Disabled");
      await app.command("/settings tools.disable");
      app.dialogInput("/");
      app.dialogInput("MCP docs.v1");
      expect(menu().replace(/\s+/g, " ")).toContain("Source: config.json");
      expect(menu()).toContain("Original server configuration");
      expect(menu()).not.toContain("temporary changes");
      app.dialogInput(ESC);
      app.dialogInput(ESC);
      await app.command("/settings mcp docs.v1 exposure");
      expect(menu()).toContain("Deferred");
      app.dialogInput("\x1b[A");
      app.dialogInput(ENTER);
      await tick();
      expect(policy.exposure).toBe("direct");
      await app.command('/settings mcp docs.v1 toolExposure {"delete_*":"hidden"}');
      expect(policy.toolExposure).toEqual({ "delete_*": "hidden" });
      policy.overriddenFields = ["exposure"];
      await app.command("/settings mcp docs.v1 exposure hidden");
      expect(policy.exposure).toBe("direct");
      policy.overriddenFields = [];
      policy.editable = false;
      await app.command("/settings mcp docs.v1 exposure hidden");
      expect(updates).toEqual(["exposure", "toolExposure"]);
      expect(saved).toEqual([]);
      expect(requests).toEqual([]);
      expect(app.draft()).toBe("Keep this draft.");
    } finally {
      app.stop();
    }
  });
  it("参考组合只修改压缩设置，预览零请求，单项调整控制实际摘要并保存恢复", async () => {
    const calls: { messages: Message[]; maxTokens?: number }[] = [];
    const provider: Provider = {
      model: "m",
      async complete({ messages }, _tools, opts) {
        calls.push({
          messages: structuredClone(messages),
          ...(opts?.maxTokens === undefined ? {} : { maxTokens: opts.maxTokens }),
        });
        if (calls.length === 2)
          return {
            text: "",
            toolCalls: [{ id: "file", name: "read", args: { path: "src/pay.ts" } }],
            stopReason: "tool",
          };
        return { text: "Summary ready.", toolCalls: [], stopReason: "end" };
      },
    };
    const read = defineTool({
      name: "read",
      description: "Read a fixture file.",
      parameters: Type.Object({ path: Type.String() }),
      async execute() {
        return textResult("Verified fixture content.");
      },
    });
    const { app, menu, defaults, log } = boot({ provider, tools: [echo, planTool, read] });
    try {
      app.setDraft("Keep my working draft.");
      await app.command("/settings compaction");
      app.dialogInput("\x1b[A");
      app.dialogInput(ENTER);
      expect(menu()).toContain("Structured summary");
      expect(calls).toEqual([]);
      app.dialogInput(ENTER);
      await tick();
      for (const [key, value] of Object.entries(DEFAULT_COMPACTION_SETTINGS))
        expect(app.setup().values[key as keyof Preset]).toEqual(value);
      expect(app.agent.provider.model).toBe("m");
      expect(app.setup().tools).toEqual(["echo", "plan", "read"]);
      expect(defaults()).toEqual({ foldSteps: 5 });
      expect(app.draft()).toBe("Keep my working draft.");
      app.dialogInput(TAB);
      app.dialogInput(ENTER);
      app.dialogInput(DOWN);
      app.dialogInput(DOWN);
      app.dialogInput(ENTER);
      await tick();
      const codex = COMPACTION_REFERENCES.find((reference) => reference.id === "codex");
      if (!codex) throw new Error("Codex reference is missing");
      for (const [key, value] of Object.entries(codex.values))
        expect(defaults()[key as keyof Preset]).toEqual(value);
      expect(defaults().foldSteps).toBe(5);
      expect(app.setup().values.compactionPrompt).toBe("checkpoint");
      expect(calls).toEqual([]);
      await app.command("/settings compaction llm");
      await app.command("/settings compactionPrompt minimal");
      await app.command("/settings compactionMaxTokens 222");
      await app.command("/settings compactionAppendCallPaths on");
      await app.command("/set preservation tokens 1");
      expect(app.setup().values.compactionPrompt).toBe("minimal");
      expect(restoreSessionSetup(log.events, {}).setup.values.compactionPrompt).toBe("minimal");
      await app.command("/settings compaction");
      app.dialogInput("\x1b[A");
      expect(menu()).toContain("Current: Custom");
      app.dialogInput(ESC);
      app.dialogInput(ESC);
      await app.submit("Keep this first request.");
      await app.submit("Record this subsequent request and verified work.");
      await app.command("/compact");
      expect(calls).toHaveLength(4);
      expect(calls.at(-1)?.maxTokens).toBe(222);
      expect(
        calls
          .at(-1)
          ?.messages.some((message) =>
            contentText(message.content).includes(summaryPrompt("minimal")),
          ),
      ).toBe(true);
      const compacted = structuredClone(log.events.filter((event) => event.type === "compaction"));
      expect(compacted.at(-1)?.summary).toContain("Read call paths: src/pay.ts");
      expect(restoreSessionSetup(log.events, {}).setup.values.compactionAppendCallPaths).toBe(true);
      await app.command("/settings compactionAppendCallPaths off");
      expect(app.setup().values.compactionAppendCallPaths).toBe(false);
      expect(log.events.filter((event) => event.type === "compaction")).toEqual(compacted);
      const restored = restoreSessionSetup(log.events, { compactionAppendCallPaths: true });
      expect(restored.setup.values.compactionAppendCallPaths).toBe(false);
      // 恢复后的 false 必须进入实际策略,不能被字符串 "false" 当成 true。
      const next = await buildCompaction(restored.setup.values, 100000);
      const result = await next.strategy({
        events: log.events.filter((event) => event.type !== "compaction"),
        window: 100000,
        targetTokens: 50000,
        provider,
        ...(next.preservation && { preservation: next.preservation }),
      });
      expect(result?.summary).toBe("Summary ready.");
    } finally {
      app.stop();
    }
  });

  it("运行中不能部分切换参考组合，保存默认值不影响当前任务", async () => {
    let finish: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { app, menu, defaults, log } = boot({
      provider: {
        model: "m",
        async complete() {
          await waiting;
          return { text: "Finished.", toolCalls: [], stopReason: "end" };
        },
      },
    });
    const run = app.submit("Work in progress.");
    try {
      await tick();
      app.setDraft("Unsent next request.");
      const before = app.setup().values;
      const changes = log.events.filter((event) => event.type === "ext/event").length;
      await app.command("/settings compaction");
      app.dialogInput("\x1b[A");
      app.dialogInput(ENTER);
      app.dialogInput(ENTER);
      await tick();
      expect(menu()).toContain("cannot change mid-turn");
      expect(app.setup().values).toEqual(before);
      expect(log.events.filter((event) => event.type === "ext/event")).toHaveLength(changes);
      expect(app.draft()).toBe("Unsent next request.");
      app.dialogInput(ESC);
      app.dialogInput(TAB);
      app.dialogInput(ENTER);
      app.dialogInput(ENTER);
      await tick();
      expect(defaults().compactionPrompt).toBe("checkpoint");
      expect(app.setup().values).toEqual(before);
    } finally {
      finish?.();
      await run;
      app.stop();
    }
  });

  it("窄屏参考组合模板可完整分页，阅读返回保留候选和草稿", async () => {
    const { app, menu, saved, requests, term } = boot({}, [60, 24]);
    try {
      app.setDraft("Draft stays outside setup.");
      await app.command("/settings compaction");
      app.dialogInput("\x1b[A");
      app.dialogInput(ENTER);
      app.dialogInput("\x1b[C");
      app.dialogInput(ENTER);
      const pages: string[] = [];
      for (let page = 0; page < 25; page++) {
        pages.push(menu());
        expect(app.dialogLines().length).toBeLessThanOrEqual(22);
        expect(app.dialogLines().every((line) => stripAnsi(line).length <= 60)).toBe(true);
        app.dialogInput("\x1b[6~");
      }
      const text = pages.join("\n").replace(/\s+/g, " ");
      // 翻到最后一页:模板正文与参考说明都读得到。
      expect(text).toContain("## Critical Context");
      expect(text).toContain(COMPACTION_REFERENCES[0]?.differences[0]);
      app.dialogInput(ESC);
      expect(menu()).toMatch(/›\s+Structured summary/);
      app.tui.renderNow(true);
      expect((await term.screen()).slice(-24).join("\n")).toContain("Esc back");
      app.dialogInput(ESC);
      app.dialogInput(ESC);
      app.dialogInput(ESC);
      expect(app.draft()).toBe("Draft stays outside setup.");
      expect(saved).toEqual([]);
      expect(requests).toEqual([]);
    } finally {
      app.stop();
    }
  });

  it("窄状态栏保留全部已选读数，隐藏读数仍保留保存故障和恢复入口", async () => {
    const lines = renderStatusLayout(
      "rail",
      STATUS_WIDGETS.map((widget) => widget.id),
      {
        context: "Context ~24k/128k",
        cache: "cache 73%",
        model: "model deepseek-flash",
        effort: "effort provider default",
        compaction: "compact manual",
      },
      28,
    ).map(stripAnsi);
    expect(lines.join("\n")).toContain("Context ~24k/128k");
    expect(lines.join("\n")).toContain("cache 73%");
    expect(lines.join("\n")).toContain("model deepseek-flash");
    expect(lines.join("\n")).toContain("effort provider default");
    expect(lines.join("\n")).toContain("compact manual");
    expect(lines.every((line) => line.length <= 28)).toBe(true);
    // 缺省那组读数让位给状态文字:文字占到行尾时一项都不放,不另起几行。
    for (const lead of [24, 25, 26])
      expect(
        renderStatusLayout(
          "rail",
          DEFAULT_STATUS_WIDGETS,
          { context: "context 1k/32k", cache: "cache 73%" },
          28,
          undefined,
          "x".repeat(lead),
        ),
      ).toHaveLength(1);
    const inputs = new SessionInputs(join(tmpdir(), `${randomUUID()}.jsonl`), false);
    const { app, term } = boot({ inputs, statusWidgets: [] }, [24, 24]);
    try {
      inputs.error = "Local save failed";
      app.tui.renderNow(true);
      const screen = (await term.screen()).join("\n").replace(/\s+/g, " ");
      expect(screen).toContain("Inputs not saved");
      expect(screen).toContain("/session inputs");
      expect(screen).not.toContain("model m");
    } finally {
      app.stop();
    }
  });
  it("状态栏样式可预览，内容在次级菜单勾选并立即生效", async () => {
    const { app, term, menu, doc, saved } = boot();
    app.setDraft("bar-location-check");
    app.tui.renderNow(true);
    const screen = (await term.screen()).join("\n");
    expect(screen.indexOf("bar-location-check")).toBeLessThan(screen.indexOf("Ready"));
    expect(doc().indexOf("bar-location-check")).toBeLessThan(doc().indexOf("Ready"));
    await app.command("/settings statusStyle");
    app.dialogInput(ENTER);
    app.dialogInput(DOWN);
    app.dialogInput(DOWN);
    expect(menu()).toContain("Live preview");
    expect(menu()).toContain("Instrument tiles");
    expect(menu()).toContain("▏ text + tools");
    app.dialogInput(ENTER);
    await tick();
    expect(doc()).toContain("▏ text + tools");
    app.dialogInput(ESC);
    app.dialogInput(ESC);

    await app.command("/settings statusWidgets");
    app.dialogInput(ENTER);
    expect(menu()).toContain("Context");
    expect(menu()).toContain("Shown [x]");
    app.dialogInput(ENTER);
    await tick();
    expect(doc()).not.toContain("text + tools");
    expect(doc()).toContain("▏ auto-compact");
    expect(saved).toEqual([]);
    app.dialogInput(ESC);
    app.dialogInput(ESC);
    await app.command("/settings statusStyle");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput(DOWN);
    app.dialogInput(DOWN);
    app.dialogInput(DOWN);
    app.dialogInput(ENTER);
    await tick();
    expect(saved).toEqual([["statusStyle", "classic"]]);
    expect(doc()).toContain("▏ auto-compact");
    app.stop();
  });
  it("同一模型入口区分当前切换与默认值保存,保存默认值不会创建供应商", async () => {
    let chosen = 0;
    let defaults: Preset = {};
    const cuts: number[] = [];
    const history: AgentEvent[] = [
      { type: "session/start", at: "", model: "m", system: "" },
      { type: "user/message", at: "", text: "x".repeat(80000) },
      {
        type: "assistant/message",
        at: "",
        text: "x".repeat(68000),
        toolCalls: [],
        stopReason: "end",
      },
    ];
    const { app, menu, log } = boot({
      compaction: {
        window: 100000,
        strategy: async (input) => {
          cuts.push(input.preservation?.(history, input.window) ?? -1);
          return null;
        },
      },
      settings: {
        listModels: () => ["p/m"],
        catalogueModels: () => ["p/other"],
        defaultModel: () => "p/m",
        switchModel: (name) => {
          chosen++;
          return {
            provider: {
              model: name.split("/")[1] as string,
              async complete() {
                return { text: "ok", toolCalls: [], stopReason: "end" };
              },
            },
            providerName: "p",
            model: name.split("/")[1] as string,
            contextWindow: 64000,
          };
        },
        setKey: () => {},
        setDefault: () => {},
        settingLayers: () => ({ defaults }),
        saveSetting: (key, value) => {
          defaults = setSetting(defaults, key, value);
        },
      },
    });
    await app.command("/settings preservation auto");
    await app.command("/compact");
    expect(cuts).toEqual([1]);
    await app.command("/settings model");
    app.dialogInput(ENTER);
    app.dialogInput("3");
    app.dialogInput(ENTER);
    await tick();
    expect(chosen).toBe(1);
    expect(app.agent.provider.model).toBe("other");
    expect(log.events.some((e) => e.type === "session/model" && e.model === "other")).toBe(true);
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("2");
    app.dialogInput(ENTER);
    await tick();
    expect(chosen).toBe(1);
    expect(defaults.model).toBe("p/m");
    expect(menu()).toContain("this session unchanged");
    await app.command("/compact");
    expect(cuts).toEqual([1, 2]);
    app.stop();
  });
  it("按组成导航,搜索后可以修改当前会话,不偷偷保存", async () => {
    const { app, menu, saved } = boot();
    await app.command("/settings");
    expect(menu()).toContain("Agent setup");
    for (const name of [
      "Model",
      "Instructions & memory",
      "Skills",
      "Tools & delegation",
      "Context management",
      "Execution & control",
      "Save as preset",
    ])
      expect(menu()).toContain(name);
    expect(menu()).toContain("p/m · effort Model default");
    expect(menu()).toContain("Automatic · read");
    expect(menu()).toContain("memory Off");
    const unchanged = menu();
    for (const key of ["e", "E", "i", "I", "r", "R"]) app.dialogInput(key);
    expect(menu()).toBe(unchanged);
    // 首页摘要和详情共用作用域,切到保存值不能继续显示运行值。
    app.dialogInput(TAB);
    expect(menu()).toContain("Configured default · effort Model default");
    expect(menu()).not.toContain("p/m · effort");
    app.dialogInput(TAB);
    app.dialogInput("/");
    app.dialogInput("foldLines");
    expect(menu()).toContain("Output preview lines");
    app.dialogInput(ENTER);
    app.dialogInput("\x1b[C");
    app.dialogInput(ENTER);
    app.dialogInput("\x15");
    app.dialogInput("9");
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toContain("this session only");
    expect(saved).toEqual([]);
    expect(menu()).toContain("9");
    app.dialogInput(ESC);
    app.dialogInput(ESC);
    expect(app.dialogLines()).toEqual([]);
    app.stop();
  });

  it("保存默认值不改当前会话;重新打开仍区分实际值与保存值", async () => {
    const { app, menu, saved, log, defaults } = boot();
    await app.command("/settings foldSteps");
    expect(menu()).toContain("matches config");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("5");
    app.dialogInput(ENTER);
    await tick();
    expect(saved).toEqual([["foldSteps", 10]]);
    expect(menu()).toContain("this session unchanged");
    app.dialogInput(TAB);
    expect(menu()).toMatch(/Expanded recent steps\s+5/);
    app.dialogInput(ESC);
    app.dialogInput(ESC);
    await app.command("/settings foldSteps");
    expect(menu()).toMatch(/Expanded recent steps\s+5/);
    expect(menu()).toContain("Current: 5");
    expect(menu()).toContain("Saved default: 10");
    app.dialogInput(ESC);
    app.dialogInput(ESC);
    await app.command("/settings prompt.skills.sources");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput(ENTER);
    await tick();
    expect(saved.at(-1)?.[0]).toBe("prompt.skills.sources");
    expect((saved.at(-1)?.[1] as Record<string, string> | undefined)?.["user-clarook"]).toBe("off");
    expect(app.setup().values.prompt?.skills?.sources?.["user-clarook"]).toBe("on");
    await app.command("/settings compactionRatio");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("2");
    app.dialogInput(ENTER);
    await tick();
    expect(defaults().compactionRatio).toBe(0.8);
    expect(app.setup().values.compactionRatio).toBe(0);
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("2");
    app.dialogInput(ENTER);
    await tick();
    expect(app.setup().values.compactionRatio).toBe(0.8);
    expect(restoreSessionSetup(log.events, {}).setup.values.compactionRatio).toBe(0.8);
    await app.command("/settings compactionTiming");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("2");
    app.dialogInput(ENTER);
    await tick();
    expect(defaults().compactionTiming).toBe("before-request");
    expect(app.setup().values.compactionTiming).toBe("before-and-after-turn");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("2");
    app.dialogInput(ENTER);
    await tick();
    expect(app.setup().values.compactionTiming).toBe("before-request");
    const restored = restoreSessionSetup(log.events, DEFAULT_COMPACTION_SETTINGS).setup;
    app.stop();
    const restarted = boot({
      startupSettings: restored.values,
      compaction: await buildCompaction(restored.values, 100000),
    });
    try {
      expect(restarted.app.setup().values.compactionTiming).toBe("before-request");
      await restarted.app.command("/settings compactionTiming");
      restarted.app.dialogInput(ENTER);
      restarted.app.dialogInput("1");
      restarted.app.dialogInput(ENTER);
      await tick();
      expect(restarted.app.setup().values.compactionTiming).toBe("before-and-after-turn");
      expect(restarted.saved).toEqual([]);
    } finally {
      restarted.app.stop();
    }
  });

  it("工具显示 Enabled/Disabled,开关改变下一轮实际发送的工具,并保留未知工具配置", async () => {
    const tools: Tool[] = [echo, planTool];
    // 供应商报的缓存读取依次是 0%、90%、3%、95%:换工具之后那一次掉到一半以下。
    const cached = [0, 900, 30, 950];
    const requests: string[][] = [];
    const provider: Provider = {
      model: "m",
      async complete(_input, sent): Promise<AssistantTurn> {
        requests.push(sent.map((t) => t.name));
        const cacheReadTokens = cached[requests.length - 1] ?? 0;
        return {
          text: "ok",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 1000, outputTokens: 5, cacheReadTokens },
        };
      },
    };
    const { app, menu, doc } = boot({ disabledTools: ["missing-mcp-tool"], tools, provider });
    const cacheReading = () =>
      doc()
        .split("\n")
        .find((line) => line.includes("cache"));
    // 宿主目录变化不一定伴随新事件:状态栏的估算不能停在旧目录上。
    const estimate = () => doc().match(/text \+ tools ~(\S+)/)?.[1];
    const before = estimate();
    tools.push(
      defineTool({
        name: "wide",
        description: "Wide description. ".repeat(300),
        parameters: Type.Object({}),
        async execute() {
          return textResult("");
        },
      }),
    );
    expect(estimate()).not.toBe(before);
    tools.pop();
    expect(estimate()).toBe(before);
    await app.submit("one");
    await app.submit("two");
    expect(cacheReading()).toContain("cache 90%");
    expect(cacheReading()).not.toMatch(/cache 90% ·/);
    await app.command("/settings tools.disable");
    app.dialogInput(ENTER);
    expect(menu()).toMatch(/echo\s+Enabled/);
    expect(menu()).toMatch(/missing-mcp-tool\s+Disabled/);
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toMatch(/echo\s+Disabled/);
    app.dialogInput(ESC);
    app.dialogInput(ESC);
    app.dialogInput(ESC);
    await app.submit("hi");
    expect(requests[2]).not.toContain("echo");
    expect(requests[2]).toContain("plan");
    // 命中率掉到上一次的一半以下:读数带上检视器同一套词汇的原因;下一次命中后原因消失。
    expect(cacheReading()).toContain("cache 3% · tools changed");
    await app.submit("again");
    expect(cacheReading()).toContain("cache 95%");
    expect(cacheReading()).not.toContain("tools changed");
    expect(await inspectPage(app, "usage")).toMatch(
      /Large cache misses[^\n]*\n\s*#3 [^\n]*3% after 90% · tools changed/,
    );
    app.stop();
  });

  it("自定义值报错留在编辑器,推荐值恢复有明确预览且可以取消", async () => {
    const { app, menu, saved } = boot();
    await app.command("/settings planReminder");
    app.dialogInput(ENTER);
    app.dialogInput("\x1b[C");
    app.dialogInput(ENTER);
    app.dialogInput("\x15");
    app.dialogInput("many");
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toContain("takes a whole number");
    app.dialogInput("\x15");
    app.dialogInput("12");
    app.dialogInput(ENTER);
    await tick();
    expect(app.agent.planReminder).toBe(12);
    app.dialogInput("\x1b[D");
    app.dialogInput(ENTER);
    expect(menu()).toContain("Restore recommended value");
    app.dialogInput(ESC);
    expect(app.agent.planReminder).toBe(12);
    app.dialogInput("\x1b[D");
    app.dialogInput(ENTER);
    app.dialogInput(ENTER);
    await tick();
    expect(app.agent.planReminder).toBe(0);
    // 存成缺省时恢复推荐值是清掉这个键:写入当前的内置值会钉住它,内置缺省以后再改就不跟着变。
    app.dialogInput(TAB);
    app.dialogInput("\x1b[D");
    app.dialogInput(ENTER);
    expect(menu()).toContain("Restore recommended value");
    app.dialogInput(ENTER);
    await tick();
    expect(saved.at(-1)).toEqual(["planReminder", undefined]);
    app.stop();
  });

  it("来源设置拒绝当前应用;空段列表可以保存且不改变当前选择", async () => {
    const { app, menu, saved, log } = boot();
    await app.command("/settings prompt.sections");
    const before = log.events.length;
    app.dialogInput(ENTER);
    expect(saved).toEqual([]);
    expect(log.events).toHaveLength(before);
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    for (let i = 0; i < 6; i++) {
      app.dialogInput(ENTER);
      await tick();
      app.dialogInput(DOWN);
    }
    expect(saved.at(-1)).toEqual(["prompt.sections", []]);
    app.dialogInput(ESC);
    app.dialogInput(TAB);
    expect(menu()).toMatch(/Prompt sections\s+6 selected/);
    app.stop();
  });

  it("运行中策略拒绝不保存;界面立即修改,来源只保存", async () => {
    let finish: ((turn: AssistantTurn) => void) | undefined;
    const provider: Provider = {
      model: "m",
      complete: () =>
        new Promise((r) => {
          finish = r;
        }),
    };
    const { app, doc, saved, log } = boot({ provider });
    const pending = app.submit("wait");
    await tick();
    await app.command("/settings execution parallel");
    await app.command("/settings compactionTiming before-request");
    expect(app.setup().values.compactionTiming).toBe("before-and-after-turn");
    expect(doc()).toContain("cannot change mid-turn");
    expect(saved).toEqual([]);
    await app.command("/settings foldLines 9");
    expect(saved).toEqual([["foldLines", 9]]);
    const before = log.events.length;
    await app.command("/settings prompt.skills.sources {}");
    expect(saved.at(-1)).toEqual(["prompt.skills.sources", {}]);
    expect(log.events).toHaveLength(before);
    expect(app.setup().values.prompt?.skills?.sources?.["user-clarook"]).toBe("on");
    finish?.({ text: "ok", toolCalls: [], stopReason: "end" });
    await pending;
    app.stop();
  });

  it("持久化失败有恢复说明,保留编辑状态,不关闭工作台", async () => {
    for (const failure of [new Error("disk full"), "save rejected", null]) {
      const reason = failure instanceof Error ? failure.message : String(failure);
      const { app, menu, doc } = boot({
        settings: {
          listModels: () => [],
          switchModel: () => {
            throw new Error("unused");
          },
          setKey: () => {},
          setDefault: () => {},
          saveSetting: () => {
            throw failure;
          },
        },
      });
      try {
        await app.command("/settings fold");
        app.dialogInput(TAB);
        app.dialogInput(ENTER);
        app.dialogInput("2");
        app.dialogInput(ENTER);
        await tick();
        expect(menu()).toContain(reason);
        expect(menu()).toContain("Fold tool output");
        expect(menu()).toContain("Enter apply");
        app.dialogInput(ESC);
        await app.command("/settings execution parallel");
        expect(app.agent.slots.execution).toBe("parallel");
        expect(app.setup().values.execution).toBe("parallel");
        expect(doc()).toContain(`changed for this session, but was not saved: ${reason}`);
      } finally {
        app.stop();
      }
    }
  });

  it("方案保存包含当前注册设置与模型,加载先预览再修改默认值", async () => {
    const { app, menu, presets } = boot();
    await app.command("/settings");
    app.dialogInput("\x1b[F");
    app.dialogInput("\x1b[A");
    app.dialogInput(ENTER);
    app.dialogInput("my-agent");
    app.dialogInput(ENTER);
    await tick();
    expect(presets[0]?.name).toBe("my-agent");
    expect(presets[0]?.values.model).toBe("p/m");
    expect(presets[0]?.values.planReminder).toBe(0);
    app.dialogInput("\x1b[F");
    app.dialogInput(ENTER);
    app.dialogInput(DOWN);
    app.dialogInput(ENTER);
    expect(menu()).toContain("Load my-agent");
    expect(menu()).toContain("Use for saved defaults");
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toContain("my-agent saved as defaults");
    expect(menu()).toContain("[Saved defaults]");
    app.stop();
  });

  it("窄终端与长工具列表:视口有边界,选中最后一项仍可见且可操作", async () => {
    const tools = Array.from({ length: 40 }, (_, i) => ({
      ...echo,
      name: `tool_${String(i).padStart(2, "0")}`,
    }));
    const { app, menu, term, saved } = boot({ tools }, [60, 24]);
    app.setDraft("unrelated draft");
    await app.command("/settings");
    // 矮终端里首页每组一行:十一组都在,说明栏只留几行;跳到末尾及返回仍指向正确的模块或操作。
    expect(menu()).toContain("Load preset");
    expect(menu()).not.toContain("of 11");
    app.dialogInput(DOWN);
    app.dialogInput(DOWN);
    expect(menu()).toMatch(/›\s+Instructions & memory/);
    app.dialogInput(ENTER);
    expect(menu()).toContain("Agent setup / Instructions & memory");
    app.dialogInput(ESC);
    expect(menu()).toMatch(/›\s+Instructions & memory/);
    app.dialogInput("\x1b[5~");
    expect(menu()).toMatch(/›\s+Model/);
    app.dialogInput("\x1b[F");
    expect(menu()).toMatch(/›\s+Load preset/);
    expect(app.dialogLines().length).toBeLessThanOrEqual(22);
    app.dialogInput(ENTER);
    expect(menu()).toContain("Recommended");
    app.dialogInput(ESC);
    app.dialogInput(ESC);
    expect(app.draft()).toBe("unrelated draft");
    await app.command("/settings tools.disable");
    app.dialogInput(ENTER);
    app.dialogInput("\x1b[F");
    expect(menu()).toMatch(/›\s+tool_39/);
    expect(menu()).toContain("of 40");
    expect(app.dialogLines().length).toBeLessThanOrEqual(22);
    expect(app.dialogLines().every((line) => stripAnsi(line).length <= 60)).toBe(true);
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toMatch(/tool_39\s+Disabled/);
    // 经过真实 TUI→ANSI→xterm 渲染链后,底部操作提示仍在可见窗口。
    app.tui.requestRender();
    await expect
      .poll(async () => (await term.screen()).slice(-24).join("\n"))
      .toContain("Esc back");
    // 选项详情不能丢掉光标候选,返回时仍可确认同一项;阅读本身不修改设置。
    await app.command("/settings compaction");
    app.dialogInput(ENTER);
    app.dialogInput(DOWN);
    app.dialogInput(DOWN);
    expect(menu()).toContain("No model call.");
    expect(menu()).toContain("Current: Structured summary");
    expect(menu()).toContain("Saved default: Structured summary");
    app.dialogInput("\x1b[D");
    app.dialogInput(ENTER);
    expect(menu()).toContain("Clear tool results");
    expect(menu()).toContain("No model call.");
    app.dialogInput("\x1b[6~");
    app.dialogInput(ESC);
    expect(menu()).toMatch(/›\s+Clear tool results/);
    expect(menu()).toContain("Current: Structured summary");
    expect(saved).toEqual([]);
    app.dialogInput(ENTER);
    await tick();
    app.dialogInput("\x1b[C");
    app.dialogInput(ENTER);
    expect(menu()).toContain("Current: Clear tool results (clear)");
    expect(menu()).toContain("Saved default: Structured summary (summary)");
    await app.command("/settings prompt.skills.sources");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("\x1b[F");
    app.dialogInput(ENTER);
    const longPath = `C:/skills/${"long-directory/".repeat(8)}visible-tail`;
    app.setDraft("unrelated draft");
    app.dialogInput(`\x1b[200~${longPath}\x1b[201~`);
    expect(menu()).toContain("visible-tail");
    expect(menu()).toContain("visible-tail▏");
    expect(app.dialogLines().every((line) => stripAnsi(line).length <= 60)).toBe(true);
    app.tui.requestRender();
    await expect
      .poll(async () => (await term.screen()).slice(-24).join("\n"))
      .toContain("visible-tail");
    app.dialogInput(ESC);
    expect(menu()).toMatch(/›\s+Add directory/);
    expect(app.draft()).toBe("unrelated draft");
    expect(saved).toEqual([]);
    app.stop();
  });

  it("打字入口保留应用并保存语义,错误与恢复都明确", async () => {
    const { app, doc, saved, log, defaults, menu } = boot();
    expect(app.setup().values.lifecycleErrorPolicy).toBe("continue");
    await app.command("/settings lifecycleErrorPolicy stop");
    expect(app.work.lifecycleErrorPolicy).toBe("stop");
    expect(saved.at(-1)).toEqual(["lifecycleErrorPolicy", "stop"]);
    await app.command("/settings lifecycleErrorPolicy continue");
    expect(app.work.lifecycleErrorPolicy).toBe("continue");
    expect(restoreSessionSetup(log.events, {}).setup.values.lifecycleErrorPolicy).toBe("continue");
    await app.command("/settings foldLines 9");
    expect(saved.at(-1)).toEqual(["foldLines", 9]);
    await app.command("/settings screen main");
    expect(doc()).toContain("screen → main · takes effect at the next start");
    await app.command("/settings checkUpdates off");
    expect(saved.at(-1)).toEqual(["checkUpdates", false]);
    app.setDraft("Keep this unsent draft.");
    await app.command("/help update");
    expect(doc()).toContain("clarook update");
    expect(app.draft()).toBe("Keep this unsent draft.");
    await app.command("/settings nope 1");
    expect(doc()).toContain("unknown setting nope");
    expect(log.events.some((e) => e.type === "ext/event" && e.source === "setup")).toBe(true);
    const savedBeforeFailure = [...saved];
    const eventsBeforeFailure = log.events.length;
    await app.command("/settings model p/unavailable");
    await app.command("/settings compaction ./missing-setting-strategy.mjs");
    await app.command("/settings compactionPrompt constructor");
    expect(saved).toEqual(savedBeforeFailure);
    expect(app.agent.provider.model).toBe("m");
    expect(app.setup().values.compaction).toBe("summary");
    expect(log.events.slice(eventsBeforeFailure).some((e) => e.type === "ext/event")).toBe(false);
    await app.command("/settings execution parallel");
    expect(app.agent.slots.execution).toBe("parallel");
    expect(saved.at(-1)).toEqual(["execution", "parallel"]);
    await app.command("/set execution sequential");
    expect(app.agent.slots.execution).toBe("sequential");
    expect(saved.at(-1)).toEqual(["execution", "parallel"]);
    await app.command('/settings prompt.skills.sources {"./custom  skills":"on"}');
    expect(saved.at(-1)).toEqual(["prompt.skills.sources", { "./custom  skills": "on" }]);
    await app.command("/set compaction clear");
    const beforeInvalidPrompt = [...saved];
    await app.command("/settings compactionPrompt invalid-template");
    expect(saved).toEqual(beforeInvalidPrompt);
    expect(app.setup().values.compactionPrompt).toBe("checkpoint");
    expect(
      restoreSessionSetup(log.events, DEFAULT_COMPACTION_SETTINGS).setup.values.compactionPrompt,
    ).toBe("checkpoint");
    await app.command("/set compaction llm");
    expect(app.setup().values.compaction).toBe("llm");

    await app.command("/settings compaction");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    app.dialogInput("\x1b[C");
    app.dialogInput(ENTER);
    app.dialogInput("\x15");
    app.dialogInput("not-a-strategy");
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toContain("unknown compaction strategy");
    expect(saved).toEqual(beforeInvalidPrompt);
    const strategyPath = join(testDirectory("setup-strategy-"), "deferred.mjs");
    writeFileSync(strategyPath, 'throw new Error("must not execute during save");');
    app.dialogInput("\x15");
    app.dialogInput(strategyPath);
    app.dialogInput(ENTER);
    await tick();
    expect(defaults().compaction).toBe(strategyPath);
    expect(app.setup().values.compaction).toBe("llm");
    expect(menu()).toContain("strategy loads at startup");

    defaults().compactionPrompt = "constructor";
    await app.command("/settings compactionPrompt");
    app.dialogInput(TAB);
    app.dialogInput(ENTER);
    expect(menu()).toContain("constructor");
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toContain("Unknown summary template");
    app.stop();
  });

  it("管线图:三种尺寸画出八站与回环,方向键走遍各站,Loop 列出扩展件并换成内置 turn,运行中拒绝", async () => {
    const log = new EventLog();
    const custom = () => true;
    const ext = await loadExtensions(
      [
        {
          source: join(tmpdir(), "steer.mjs"),
          flags: [],
          factory: () => ({ slots: { steering: custom } }),
        },
      ],
      { cwd: tmpdir(), log },
    );
    const parts = new PartRegistry(ext.providers, {}, {}, [], ext.contextChain);
    let finish: ((turn: AssistantTurn) => void) | undefined;
    const provider: Provider = {
      model: "m",
      complete: () =>
        new Promise((r) => {
          finish = r;
        }),
    };
    const setups: SessionSetup[] = [];
    const review: ReviewControl = {
      mode: "off",
      model: undefined,
      beforeIdle: async () => undefined,
      refusal: () => undefined,
      code: async () => ({ ok: false, reason: "unused", started: false }),
    };
    const { app, term, menu, doc } = boot(
      {
        log,
        provider,
        slots: parts.resolve(ext.slots),
        parts,
        onSetupChange: (setup) => setups.push(setup),
        review,
      },
      [100, 30],
    );
    // 扩展件在位时,快照记内置插话的配置值;不另造一个不在枚举里的词。
    expect(setups[0]?.values.steering).toBe("step");
    // 件在位时 /set 不换掉它:指到管线图,不写事件。恢复后因此仍是同一个件。
    await app.command("/set steering turn");
    expect(doc()).toContain("steering uses part steer.mjs");
    expect(app.agent.slots.steering).toBe(custom);
    expect(log.events.some((e) => e.type === "session/slot")).toBe(false);
    // 表里的键都已登记:设置改名后图不会悄悄少一组。
    for (const stage of PIPELINE_STAGES)
      for (const key of [...stage.choices, ...stage.params])
        expect(settingDef(key), key).toBeDefined();
    const titles = PIPELINE_STAGES.map((stage) => stage.title);
    const fits = (cols: number) => app.dialogLines().every((line) => visibleWidth(line) <= cols);
    const selected = (title: string) => expect(menu()).toContain(`›${title}`);
    await app.command("/pipeline");
    for (const [cols, rows] of [
      [120, 40],
      [100, 30],
    ] as const) {
      term.resize(cols, rows);
      for (const title of titles) expect(menu()).toContain(title);
      // 网格:七条前进连线与回到 Context 的 ↑,不超出终端宽度。
      expect(menu()).toMatch(/↓←─+┘/);
      expect(menu().match(/ → /g)?.length).toBeGreaterThanOrEqual(3);
      expect(menu()).toMatch(/↑ +↓/);
      expect(menu()).toMatch(/ ←─+ /);
      expect(fits(cols)).toBe(true);
    }
    // 网格内按方向找最近的站,八站都能到达。
    selected("Input");
    for (const [key, title] of [
      ["\x1b[C", "Instructions"],
      [DOWN, "Compaction"],
      ["\x1b[D", "Context"],
      ["\x1b[C", "Compaction"],
      ["\x1b[C", "Request"],
      ["\x1b[C", "Model"],
      [DOWN, "Tools"],
      ["\x1b[D", "Loop"],
    ] as const) {
      app.dialogInput(key);
      selected(title);
    }
    // 80 列的框装不下读数:换成列表,读数整行写全;工具站的审批与站下说明同一种说法。
    term.resize(80, 24);
    expect(menu()).toContain("┌→");
    expect(menu()).toContain("every call runs");
    expect(menu()).not.toContain("approve none");
    expect(fits(80)).toBe(true);
    term.resize(100, 30);
    // 60×20 换成列表与左侧回环线;上下走遍八站。
    term.resize(60, 20);
    expect(menu()).toContain("┌→");
    expect(menu()).toMatch(/└─›Loop/);
    expect(fits(60)).toBe(true);
    for (let i = 0; i < 7; i++) app.dialogInput("\x1b[A");
    selected("Input");
    for (const title of titles.slice(1)) {
      app.dialogInput(DOWN);
      selected(title);
    }
    expect(menu()).not.toContain("Loop ✎");
    // 参数行:未设置的文本项显示 Not set,而不是伪装成选中的 Automatic。
    app.dialogInput("\x1b[A");
    selected("Tools");
    app.dialogInput(ENTER);
    term.resize(100, 30);
    expect(menu()).toContain("Check after each edit  Not set");
    app.dialogInput(ESC);
    term.resize(60, 20);
    app.dialogInput(DOWN);
    selected("Loop");
    app.dialogInput(ENTER);
    expect(menu()).toContain("After each step");
    expect(menu()).toContain("After the turn");
    expect(menu()).toMatch(/› ● ◇ steer\.mjs/);
    expect(fits(60)).toBe(true);
    // 窄屏的提示先省别的,退出键留着。
    expect(menu()).toContain("Esc diagram");
    app.dialogInput("\x1b[A");
    app.dialogInput(ENTER);
    await tick();
    expect(app.agent.slots.steering).toBe(queueToTurnEnd);
    const slotEvents = log.events.filter((e) => e.type === "session/slot");
    expect(slotEvents).toMatchObject([
      { slot: "parts.steering", value: "builtin" },
      { slot: "steering", value: "turn" },
    ]);
    expect(restoreSessionSetup(log.events, {}).setup.values).toMatchObject({
      steering: "turn",
      parts: { steering: "builtin" },
    });
    expect(menu()).toMatch(/● After the turn/);
    expect(menu()).toContain("Pipeline / Loop ✎");
    // 运行中换件被拒绝,沿用设置页的原话,不写事件。
    const pending = app.submit("wait");
    await tick();
    const before = log.events.length;
    app.dialogInput("\x1b[A");
    app.dialogInput(ENTER);
    await tick();
    expect(menu()).toContain("cannot change mid-turn");
    expect(app.agent.slots.steering).toBe(queueToTurnEnd);
    expect(log.events.slice(before).some((e) => e.type === "session/slot")).toBe(false);
    finish?.({ text: "ok", toolCalls: [], stopReason: "end" });
    await pending;
    // 清掉选择:槽回到最后装载的件,记录里写 unset,标记消失。
    for (let i = 0; i < 3; i++) app.dialogInput(DOWN);
    expect(menu()).toMatch(/› . Clear this choice/);
    app.dialogInput(ENTER);
    await tick();
    expect(app.agent.slots.steering).toBe(custom);
    expect(log.events.filter((e) => e.type === "session/slot").at(-1)).toMatchObject({
      slot: "parts.steering",
      value: "unset",
    });
    expect(restoreSessionSetup(log.events, {}).setup.values.parts ?? {}).toEqual({});
    expect(menu()).not.toContain("Loop ✎");
    app.dialogInput("\x1b[A");
    app.dialogInput("\x1b[A");
    app.dialogInput(ENTER);
    await tick();
    app.dialogInput(ESC);
    expect(menu()).toContain("Loop ✎");
    // 审查:Loop 站的一组选项;关着时框里没有读数,选 Changes 后框里显示本会话的审查次数。
    expect(menu()).not.toContain("review");
    app.dialogInput(ENTER);
    expect(menu()).toContain("Review after a turn");
    for (let i = 0; i < 10 && !/› . Changes/.test(menu()); i++) app.dialogInput(DOWN);
    app.dialogInput(ENTER);
    await tick();
    expect(review.mode).toBe("changes");
    expect(menu()).toMatch(/● Changes/);
    app.dialogInput(ESC);
    term.resize(120, 40);
    expect(menu()).toMatch(/│ review 0✓ 0✗ +│/);
    expect(menu()).toContain("After the turn · review changes");
    expect(fits(120)).toBe(true);
    app.dialogInput(ESC);
    expect(app.dialogLines()).toEqual([]);
    app.stop();
  });
});
