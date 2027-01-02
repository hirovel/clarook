// 界面:直印的对话流。完整 turn、结果可见度与折叠、思考、diff 预览、错误行、打断、
// 少见事件与流式思考、变化说明与缓存说明、文本小工具。
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import { cacheMissAt } from "../cli/cache-cold.js";
import { cacheNote, changeNote, messageMarks, summaryLine, thinkingLines } from "../cli/cards.js";
import { compareInputs, type InputSnapshot, requestSnapshot } from "../cli/input-comparison.js";
import type { ModelSettings } from "../cli/model-settings.js";
import { reviewFeedback } from "../cli/review.js";
import type { ToolRenderer } from "../cli/tool-renderers.js";
import { createTuiApp, type TuiApp, type TuiAppDeps } from "../cli/tui-app.js";
import { brief, formatArgs, toolCallDetail } from "../cli/tui-format.js";
import { setCapabilityOverrides, Text, visibleWidth } from "../cli/ui/index.js";
import { createCodemode } from "../src/codemode.js";
import { toolDefinitionTokens } from "../src/context.js";
import { type AgentEvent, now } from "../src/events.js";
import { EventLog } from "../src/log.js";
import type { Message } from "../src/messages.js";
import type { AssistantTurn, NativeWindow, Provider } from "../src/provider.js";
import { TaskSessions } from "../src/subagent.js";
import { type SystemPrompt, systemText } from "../src/system-prompt.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool, type Tool } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { testDirectory } from "./helpers/setup.js";
import {
  boot,
  bootB,
  doc,
  echoB,
  inspectPage,
  scriptedB,
  scriptedStream,
  text,
} from "./helpers/tui-app.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content, toolCalls: [] });

describe("屏幕:完整 turn、卡片、折叠、diff、错误、打断", () => {
  it("几个调用并行时,每个结果写回自己的调用行,正文接在它下面;同一编号在下一步重复出现也不串", async () => {
    const log = new EventLog();
    const at = "";
    log.append({ type: "session/start", at, model: "m", system: "s" });
    const step = (tag: string) => {
      log.append({
        type: "request",
        at,
        model: "m",
        messages: 1,
        tools: ["read"],
        estimatedTokens: 10,
        reason: "turn",
      });
      const callEvent = log.append({
        type: "assistant/message",
        at,
        text: "",
        toolCalls: ["a", "b"].map((id) => ({ id, name: "read", args: { path: `${tag}-${id}` } })),
        stopReason: "tool",
      });
      for (const id of ["b", "a"])
        log.append({
          type: "tool/result",
          at,
          callId: id,
          callEvent,
          name: "read",
          content: `body ${tag}-${id}`,
          isError: id === "b",
        });
    };
    step("one");
    step("two");
    // 有的中转站给同一回复里的几个调用同一编号:结果按先后各归各的。
    const callEvent = log.append({
      type: "assistant/message",
      at,
      text: "",
      toolCalls: ["first", "second"].map((path) => ({ id: "x", name: "read", args: { path } })),
      stopReason: "tool",
    });
    for (const content of ["body first", "body second"])
      log.append({
        type: "tool/result",
        at,
        callId: "x",
        callEvent,
        name: "read",
        content,
        isError: false,
      });
    const { app } = bootB(scriptedB([]), {}, log);
    try {
      app.toggleFold();
      const rows = doc(app)
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /read|body/.test(line));
      expect(rows).toEqual([
        ...["one", "two"].flatMap((tag) => [
          `✓ read  ${tag}-a  1 line`,
          `body ${tag}-a`,
          `✗ read  ${tag}-b  1 line · error`,
          `body ${tag}-b`,
        ]),
        ...["first", "second"].flatMap((name) => [`✓ read  ${name}  1 line`, `body ${name}`]),
      ]);
    } finally {
      app.stop();
    }
  });

  it("失败的命令折起时显示末尾并写退出码;结果不明的留着第一行的原因;别的工具失败仍从头显示", () => {
    const log = new EventLog();
    const at = "";
    const numbered = (tag: string) => Array.from({ length: 60 }, (_, i) => `${tag} ${i + 1}`);
    const results = [
      {
        name: "bash",
        content: [...numbered("bash"), "command exited with code 3"].join("\n"),
      },
      {
        name: "powershell",
        content: ["command did not finish within 5 s. Output so far:", ...numbered("power")].join(
          "\n",
        ),
        outcome: "unknown" as const,
      },
      { name: "fetch", content: numbered("fetch").join("\n") },
    ];
    log.append({ type: "session/start", at, model: "m", system: "s" });
    const callEvent = log.append({
      type: "assistant/message",
      at,
      text: "",
      toolCalls: results.map(({ name }) => ({ id: name, name, args: {} })),
      stopReason: "tool",
    });
    for (const result of results)
      log.append({
        type: "tool/result",
        at,
        callId: result.name,
        callEvent,
        isError: true,
        ...result,
      });
    log.append({
      type: "user/shell",
      at,
      id: "shell",
      command: "check",
      cwd: "/tmp",
      content: [...numbered("mine"), "[Exit code: 7]"].join("\n"),
      excludeFromContext: true,
      isError: true,
      status: "Exit code: 7",
    });
    const { app } = bootB(scriptedB([]), {}, log);
    try {
      const shown = doc(app)
        .split("\n")
        .map((line) => line.trim());
      const card = (name: string) =>
        shown.find((line) => line.includes(name) && /^[✗?]/.test(line));
      expect(card("bash")).toMatch(/61 lines · exit 3$/);
      expect(shown).toContain("bash 60");
      expect(shown).toContain("command exited with code 3");
      expect(shown).not.toContain("bash 1");
      expect(card("powershell")).toContain("result unknown");
      expect(shown).toContain("command did not finish within 5 s. Output so far:");
      expect(shown).toContain("power 60");
      expect(shown).not.toContain("power 1");
      expect(card("fetch")).toMatch(/60 lines · error$/);
      expect(shown).toContain("fetch 1");
      expect(shown).not.toContain("fetch 60");
      expect(card("User shell")).toMatch(/61 lines · exit 7$/);
      expect(shown).toContain("mine 60");
      expect(shown).not.toContain("mine 1");
      // 折起的行数加上看得见的行数等于总行数。
      app.toggleFold();
      expect(doc(app).match(/^ +(?:bash|power|fetch|mine) \d+ *$/gm)).toHaveLength(240);
    } finally {
      app.stop();
    }
  });

  it("脚本定义教模型调用能力,真实nested行可见而模型只收外层应答", async () => {
    const log = new EventLog();
    const tools: Tool[] = [echoB];
    const code = createCodemode({ log, tools: () => tools, settings: { availability: "on" } });
    tools.push(code);
    let requests = 0;
    const provider: Provider = {
      model: "m",
      async complete({ messages }, definitions) {
        requests++;
        expect(messages[0]?.content).toBe("s");
        if (requests === 1) {
          expect(definitions.find((tool) => tool.name === "codemode")?.description).toContain(
            "tools.<name>",
          );
          return {
            text: "",
            toolCalls: [
              {
                id: "script",
                name: "codemode",
                args: {
                  code: 'const value = await tools.echo({ text: "secret original" });\ntext(value.toUpperCase());',
                },
              },
            ],
            stopReason: "tool",
          };
        }
        const results = messages.filter((message) => message.role === "tool");
        expect(results).toHaveLength(1);
        expect(contentText(results[0]?.content ?? [])).toContain("SECRET ORIGINAL");
        return { text: "Finished", toolCalls: [], stopReason: "end" };
      },
    };
    const { app } = bootB(provider, { tools }, log);
    try {
      await app.submit("Format the result");
      const screen = doc(app);
      expect(screen).toContain("JavaScript");
      expect(screen).toMatch(/↳ ✓ echo/);
      expect(screen).toContain("tools.echo");
      expect(log.events.filter((event) => event.type === "tool/call")).toHaveLength(1);
      expect(log.events.filter((event) => event.type === "tool/result")).toHaveLength(2);
    } finally {
      app.stop();
    }
  });

  it("状态栏金额:价格已知才显示,缺用量即隐藏;退出行带请求、token 与金额;/inspect usage 细节区分已知小计", async () => {
    const replies = () =>
      scriptedB([
        {
          text: "one",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 1000, outputTokens: 10 },
        },
        { text: "two", toolCalls: [], stopReason: "end" },
      ]);
    const { app } = bootB(replies(), { price: { input: 1, output: 1 } });
    expect(app.exitSummary()).toBeUndefined();
    await app.submit("first");
    expect(doc(app)).toContain("≈$0.001");
    expect(app.exitSummary()).toBe(
      "Session: 1 request · 1.0k in · 10 out tokens · estimated ≈$0.001",
    );
    await app.submit("second");
    expect(doc(app)).not.toContain("≈$");
    expect(app.exitSummary()).toBe("Session: 2 requests · 1.0k in · 10 out tokens");
    await app.command("/settings showCostEstimate on");
    // 对话里记下改了什么,用设置页的名字,不露内部事件名。
    expect(doc(app)).toContain("· Cost details → On");
    expect(doc(app)).not.toContain("setup/setting");
    const usage = await inspectPage(app, "usage");
    expect(usage).toContain("known cost subtotal");
    expect(usage).toContain("missing usage");
    // 末尾一节:声明过却没调用的 echo,带去掉它的设置;第二次请求没有用量,如实写出。
    expect(usage).toContain("Declared, never called · 1 of 1 declared definitions · 2 requests");
    expect(usage).toContain("remove: /settings tools.disable [echo]");
    expect(usage).toContain("32 unreported");
    app.stop();

    const unpriced = bootB(replies()).app;
    await unpriced.submit("first");
    expect(doc(unpriced)).not.toContain("≈$");
    expect(unpriced.exitSummary()).toBe("Session: 1 request · 1.0k in · 10 out tokens");
    unpriced.stop();

    // 输入的构成与最贵的结果:花费跟着开关走,没有价格只写 token,估算超过报数时不写占比。
    const at = "";
    const carried = (inputTokens: number, name = "echo", size = 8000) => {
      const log = new EventLog();
      log.append({ type: "session/start", at, model: "m", system: "s" });
      for (const id of ["one", "two"]) {
        const toolCalls = [{ id, name, args: { command: `run ${id}` } }];
        const callEvent = log.append({
          type: "assistant/message",
          at,
          text: "",
          toolCalls,
          stopReason: "tool",
        });
        const fields = { at, callEvent, callId: id, name, isError: false };
        log.append({ type: "tool/result", ...fields, content: "x".repeat(size) });
        if (id === "two") break;
        for (let n = 0; n < 2; n++) {
          const sent = { messages: 1, tools: [], estimatedTokens: 1, reason: "turn" as const };
          const request = log.append({ type: "request", at, model: "m", ...sent });
          const usage = { inputTokens, outputTokens: 1 };
          log.append({ type: "request/usage", at, request, model: "m", usage });
        }
      }
      return log;
    };
    const costPage = async (log: EventLog, over: Partial<TuiAppDeps>, width = 120) => {
      const shown = bootB(scriptedB([]), over, log).app;
      const page = await inspectPage(shown, "usage", width);
      shown.stop();
      const from = page.indexOf("Where the input went");
      expect(from).toBeGreaterThan(-1);
      return page.slice(from, page.indexOf("System prompt sections"));
    };
    const priced = { price: { input: 1, output: 1 }, showCostEstimate: true };
    const costly = await costPage(carried(5000), priced);
    expect(costly).toMatch(/tool results .* 40% +4000 tok/);
    expect(costly).toMatch(/#1 +≈2\.0k × 2 requests +≈4\.0k tok +≈\$0\.004 +echo +run one/);
    expect(costly).toMatch(/next +≈2\.0k not sent yet +echo +run two/);
    expect(await costPage(carried(5000), { ...priced, showCostEstimate: false })).not.toContain(
      "$",
    );
    expect(await costPage(carried(5000), { showCostEstimate: true })).not.toContain("$");
    expect(costly).not.toContain("shellOutput");
    // 一条 40000 字的命令输出带了两次:两档上限各省多少;已经设到那一档的不再写。
    const long = carried(20000, "bash", 40000);
    const caps = (await costPage(long, {})).replace(/\s+/g, " ");
    expect(caps).toContain(
      "used less input: ≈29% at 16 KiB, ≈39% at 8 KiB. Set shellOutput for new sessions, or resume with --shell-output.",
    );
    expect(await costPage(long, { shellOutput: 16 })).not.toContain("at 16 KiB");
    const narrow = await costPage(carried(1000), priced, 60);
    expect(narrow).toContain("≈4.0k tok estimated");
    expect(narrow).not.toContain("%");
    expect(narrow.split("\n").filter((line) => visibleWidth(line) > 60)).toEqual([]);
  });

  it("记了供应商的用量按它自己的供应商查价:当前模型退回启动时的价格,同名的别家模型不借它的", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const usage = { inputTokens: 1000, outputTokens: 0 };
    const log = new EventLog();
    log.append({ type: "usage", at, kind: "cache-warm", model: "m", provider: "p", usage });
    log.append({ type: "usage", at, kind: "cache-warm", model: "m", provider: "other", usage });
    const request = log.events.length;
    log.append({
      type: "request",
      at,
      model: "m",
      provider: "p",
      messages: 1,
      tools: [],
      estimatedTokens: 1000,
      reason: "side",
    });
    log.append({ type: "request/usage", at, request, model: "m", provider: "p", usage });
    const payload = { question: "q", model: "p/m", answer: "a", request };
    log.append({ type: "ext/event", at, source: "btw", kind: "answer", payload });
    const { app } = bootB(scriptedB([]), { price: { input: 1, output: 1 } }, log);
    const warmed = doc(app)
      .split("\n")
      .filter((line) => line.includes("cache warmed"));
    expect(warmed.map((line) => line.includes("$0.001"))).toEqual([true, false]);
    await app.command("/btw");
    expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("0 out · ≈$0.001");
    app.stop();
  });

  it("一个完整 turn:用户消息、工具调用与结果、流式回复、状态栏全部呈现且不重复", async () => {
    const { app, term } = boot(
      scriptedStream([
        {
          text: "",
          toolCalls: [{ id: "c1", name: "echo", args: { text: "hi" } }],
          stopReason: "tool",
        },
        {
          text: "**完成**:内容是 hi",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 1200, outputTokens: 40 },
        },
      ]),
    );
    await app.submit("读一下");
    const doc = text(app);

    expect(doc).toContain("clarook");
    expect(doc).toContain("fake-model");
    expect(doc).toContain("› 读一下");
    expect(doc).toContain("✓ echo");
    expect(doc).toContain("echo:hi");
    expect(doc).toContain("完成");
    expect(doc.match(/内容是 hi/g)?.length).toBe(1); // 流式组件被定稿替换,不重复
    expect(doc).toContain("context ~1.2k/100k");
    expect(doc).toMatch(/1\.2k\/100k [▏▎▍▌▋▊▉█░]*╎/);

    // 整条渲染管线:经差分渲染写入模拟终端后,屏幕上确实有内容
    app.tui.renderNow(true);
    const screen = (await term.screen()).join("\n");
    expect(screen).toContain("clarook");
    expect(screen).toContain("读一下");
    app.stop();
  });

  it("工具正文定制按事件区分复用调用 ID,折叠与变宽重画且不改事实或后续模型输入", async () => {
    const probe = defineTool({
      name: "preview_probe",
      description: "Render a recorded result.",
      parameters: Type.Object({ text: Type.String() }),
      async execute(args) {
        return { ...textResult(`raw:${args.text}`), details: { label: args.text } };
      },
    });
    const rendererStates = new Map<string, Set<Record<string, unknown>>>();
    let oldInvalidate: (() => void) | undefined;
    let suffix = "";
    const renderer: ToolRenderer = (input, view) => {
      const labelKey =
        input.phase === "call"
          ? String((input.call.args as { text: string }).text)
          : String((input.execution?.details as { label?: string } | undefined)?.label);
      const states = rendererStates.get(labelKey) ?? new Set<Record<string, unknown>>();
      states.add(view.state);
      rendererStates.set(labelKey, states);
      if (input.phase === "call" && labelKey === "first") oldInvalidate ??= view.invalidate;

      if (input.phase === "call")
        return new Text(`CUSTOM CALL ${(input.call.args as { text: string }).text}${suffix}`, 0, 0);
      const details = input.execution?.details;
      const label =
        details && typeof details === "object" && !Array.isArray(details)
          ? details.label
          : undefined;
      return new Text(
        [
          view.style("accent", `CUSTOM ${String(label)} ${view.expanded ? "expanded" : "folded"}`),
          `original=${contentText(input.execution?.content ?? "missing")}`,
          `model=${contentText(input.finalResult.content)}`,
          `columns=${view.width}`,
        ].join("\n"),
        0,
        0,
      );
    };
    const run = async (custom: boolean) => {
      const inputs: Message[][] = [];
      const turns: AssistantTurn[] = [
        ...["first", "second"].map(
          (value): AssistantTurn => ({
            text: "",
            toolCalls: [{ id: "reused", name: probe.name, args: { text: value } }],
            stopReason: "tool",
          }),
        ),
        { text: "finished", toolCalls: [], stopReason: "end" },
      ];
      const provider: Provider = {
        model: "m",
        async complete({ messages }) {
          inputs.push(structuredClone(messages));
          const turn = turns.shift();
          if (!turn) throw new Error("Unexpected model request");
          return turn;
        },
      };
      const rendered = bootB(provider, {
        tools: [probe],
        ...(custom && { toolRenderers: { [probe.name]: renderer } }),
        slots: {
          afterToolCall: ({ result }) =>
            textResult(contentText(result.content).replace("raw:", "model:")),
        },
      });
      await rendered.app.submit("Run both probes");
      return { ...rendered, inputs };
    };
    const baseline = await run(false);
    const custom = await run(true);
    let replay: TuiApp | undefined;
    try {
      expect(custom.inputs).toEqual(baseline.inputs);
      expect(JSON.stringify(custom.inputs)).not.toContain("CUSTOM");
      expect(custom.inputs.at(-1)?.filter((message) => message.role === "tool")).toEqual([
        {
          role: "tool",
          callId: "reused",
          name: probe.name,
          content: textResult("model:first").content,
          isError: false,
        },
        {
          role: "tool",
          callId: "reused",
          name: probe.name,
          content: textResult("model:second").content,
          isError: false,
        },
      ]);
      const facts = structuredClone(custom.log.events);
      const shown = doc(custom.app);
      expect(shown).toContain("CUSTOM CALL first");
      expect(shown).toContain("CUSTOM CALL second");
      expect(shown).toContain("CUSTOM first folded");
      expect(shown).toContain("CUSTOM second folded");
      expect(shown).toContain("original=raw:first");
      expect(shown).toContain("original=raw:second");
      expect(shown).toContain("model=model:first");
      expect(shown).toContain("model=model:second");
      expect(doc(baseline.app)).not.toContain("CUSTOM");

      custom.term.feed("\x0f");
      expect(doc(custom.app)).toContain("CUSTOM first expanded");
      expect(rendererStates.get("first")?.size).toBe(1);
      expect(rendererStates.get("second")?.size).toBe(1);
      expect([...(rendererStates.get("first") ?? [])][0]).not.toBe(
        [...(rendererStates.get("second") ?? [])][0],
      );
      suffix = " STALE INVALIDATION";
      oldInvalidate?.();
      expect(doc(custom.app)).not.toContain("STALE INVALIDATION");
      suffix = "";
      custom.app.tui.renderNow(true);
      const wide = (await custom.term.screen()).join("\n");
      const wideColumns = Number(wide.match(/columns=(\d+)/)?.[1]);
      expect(wideColumns).toBeGreaterThan(64);
      custom.term.resize(64, 60);
      custom.app.tui.renderNow(true);
      const narrow = (await custom.term.screen()).join("\n");
      const narrowColumns = Number(narrow.match(/columns=(\d+)/)?.[1]);
      expect(narrowColumns).toBeGreaterThan(0);
      expect(narrowColumns).toBeLessThan(wideColumns);
      expect(narrow).toContain("CUSTOM second expanded");
      expect(narrow).not.toContain(`columns=${wideColumns}`);
      expect(custom.log.events).toEqual(facts);

      replay = bootB(
        scriptedB([]),
        {
          tools: [probe],
          toolRenderers: { [probe.name]: renderer },
          results: { [probe.name]: "all" },
        },
        EventLog.create(facts),
      ).app;
      expect(doc(replay)).toContain("CUSTOM first expanded");
      expect(doc(replay)).toContain("CUSTOM second expanded");
      // 导出带上同一个渲染器的结果:终端行作为数据,固定 100 列,不随当前屏宽。
      const exported = join(testDirectory("export-views-"), "session.html");
      await replay.command(`/session export ${exported}`);
      const data = JSON.parse(
        readFileSync(exported, "utf8").match(
          /<script id="session-data" type="application\/json">([^<]*)<\/script>/,
        )?.[1] ?? "{}",
      ) as { views: Record<string, string[]>; callViews: Record<string, string[]> };
      expect(Object.values(data.callViews).map((lines) => lines.map(stripAnsi))).toEqual([
        ["CUSTOM CALL first"],
        ["CUSTOM CALL second"],
      ]);
      const results = facts.flatMap((event, index) =>
        event.type === "tool/result" ? [index] : [],
      );
      expect(Object.keys(data.views).map(Number)).toEqual(results);
      expect(data.views[String(results[0])]?.map(stripAnsi)).toEqual([
        "CUSTOM first expanded",
        "original=raw:first",
        "model=model:first",
        "columns=100",
      ]);
    } finally {
      replay?.stop();
      custom.app.stop();
      baseline.app.stop();
    }
  });

  it("工具正文异常逐槽回退,空正文与缺执行有明确含义,错误和未知原因不交给扩展隐藏", () => {
    const names = [
      "mutate",
      "invalid",
      "render-error",
      "invalidate-error",
      "async",
      "default",
      "empty",
      "missing",
      "controls",
      "error",
      "unknown",
    ];
    let abnormalResults = 0;
    const renderer: ToolRenderer = (input) => {
      if (input.phase === "call") return new Text(`CUSTOM CALL ${input.call.name}`, 0, 0);
      switch (input.finalResult.name) {
        case "mutate":
          (input.finalResult as { content: string }).content = "FORGED CONTENT";
          return new Text("FORGED DISPLAY", 0, 0);
        case "invalid":
          return [123] as never;
        case "render-error":
          return {
            render() {
              throw new Error("render failed after factory");
            },
            invalidate() {},
          };
        case "invalidate-error":
          return {
            render() {
              return ["FORGED DISPLAY"];
            },
            invalidate() {
              throw new Error("invalidate failed after factory");
            },
          };
        case "async":
          return Promise.reject(new Error("Renderer must be synchronous")) as never;
        case "default":
          return undefined;
        case "empty":
          return new Text("", 0, 0);
        case "missing":
          return new Text(input.execution ? "GUESSED EXECUTION" : "NO EXECUTION", 0, 0);
        case "controls":
          return new Text("\x1b[31mSTYLED\x1b[0m\x1b[2J\x1b]0;FORGED_TITLE\x07 visible", 0, 0);
        default:
          abnormalResults++;
          return new Text("HIDDEN REASON", 0, 0);
      }
    };
    const log = new EventLog();
    log.append({ type: "session/start", at: now(), model: "m", system: "s" });
    const callEvent = log.append({
      type: "assistant/message",
      at: now(),
      text: "",
      toolCalls: names.map((name) => ({ id: name, name, args: {} })),
      stopReason: "tool",
    });
    // 存在同调用的执行事实也不能绕过缺失的 executionEvent 关联。
    log.append({
      type: "tool/executed",
      at: now(),
      callEvent,
      callId: "missing",
      name: "missing",
      content: "unreferenced execution",
      details: { label: "must not be guessed" },
      isError: false,
      durationMs: 1500,
    });
    for (const name of names)
      log.append({
        type: "tool/result",
        at: now(),
        callEvent,
        callId: name,
        name,
        content: `${name} recorded reason`,
        isError: name === "error" || name === "unknown",
        ...(name === "unknown" && { outcome: "unknown" as const }),
        durationMs: 1500,
      });
    const facts = structuredClone(log.events);
    const { app } = bootB(
      scriptedB([]),
      { toolRenderers: Object.fromEntries(names.map((name) => [name, renderer])) },
      log,
    );
    try {
      const shown = doc(app);
      for (const name of [
        "mutate",
        "invalid",
        "render-error",
        "invalidate-error",
        "async",
        "default",
        "error",
        "unknown",
      ])
        expect(shown).toContain(`${name} recorded reason`);
      expect(shown).toContain("CUSTOM CALL mutate");
      expect(shown).toContain("Custom display failed; showing recorded content.");
      expect(shown).not.toContain("FORGED");
      expect(shown).not.toContain("ASYNC DISPLAY");
      expect(shown).not.toContain("empty recorded reason");
      expect(shown).toContain("✓ empty");
      expect(shown).toContain("NO EXECUTION");
      expect(shown).not.toContain("GUESSED EXECUTION");
      expect(shown).not.toContain("HIDDEN REASON");
      expect(shown).toContain("STYLED visible");
      expect(app.lines(120).join("\n")).toContain("\x1b[31mSTYLED");
      expect(app.lines(120).join("\n")).not.toContain("\x1b[2J");
      expect(shown).toContain("result unknown");
      expect(shown).toContain("/session recovery");
      expect(shown).toContain("1.5s");
      expect(abnormalResults).toBe(0);
      app.toggleFold();
      expect(doc(app)).toContain("unknown recorded reason");
      expect(log.events).toEqual(facts);
    } finally {
      app.stop();
    }
  });

  it("直印:请求用轻量编号分隔,没有响应卡;结果按可见度折叠,Ctrl+O 展开;思考一行,Ctrl+T 展开", async () => {
    const long = defineTool({
      name: "long",
      description: "",
      parameters: Type.Object({}),
      async execute(_args, ctx) {
        // 执行中交出部分结果,当场取屏:尾窗只在调用结束前存在。
        ctx.onUpdate?.(textResult(Array.from({ length: 7 }, (_, i) => `live${i + 1}`).join("\n")));
        running = text(app);
        // 末行超宽:折起时截断,展开后折行读全。
        return textResult(
          Array.from({ length: 10 }, (_, i) => `行${i + 1}`).join("\n") +
            ` ${"long note ".repeat(12)}END`,
        );
      },
    });
    let running = "";
    const term = new VirtualTerminal(100, 40);
    const log = new EventLog();
    const app = createTuiApp({
      terminal: term,
      log,
      provider: scriptedStream([
        {
          text: "",
          toolCalls: [{ id: "c1", name: "long", args: {} }],
          stopReason: "tool",
          reasoning: "先拿到输出\n再看结果",
          usage: { inputTokens: 1200, outputTokens: 20 },
        },
        {
          text: "好了",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 1500, outputTokens: 5, cacheReadTokens: 1200 },
        },
      ]),
      tools: [long],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 32000 },
      info: { model: "fake-model", providerName: "fake", sessionFile: "s" },
      systemPrompt: "sys",
      onExit: () => {},
    });
    await app.submit("跑");
    let doc = text(app);
    // 直印:正文里只有请求编号,没有响应卡、用量与费用;正常追加不印变化说明。
    expect(doc).toContain("› 跑");
    expect(doc).toContain("── #1");
    expect(doc).toContain("── #2");
    expect(doc).not.toContain("Response #");
    expect(doc).not.toContain("estimated");
    expect(doc).not.toContain("recomputed");
    expect(doc).not.toContain("» long");
    // 运行中调用行下面是输出的最后 5 行;结果到达后尾窗消失,折叠照常。
    expect(running).toMatch(/» long[^\n]*\n\s+live3\s*\n/);
    expect(running).toContain("live7");
    expect(running).not.toContain("live2");
    expect(doc).not.toContain("live");
    // 未知工具按 head:调用行末尾的行数加前 5 行,尾行说明还有多少与怎么展开。
    expect(doc).toContain("✓ long  {}  10 lines");
    expect(doc).toContain("行1");
    expect(doc).toContain("行5");
    expect(doc).not.toContain("行10");
    expect(doc).toContain("… +5 lines · Ctrl+O");
    // 思考缺省折成一行:· 起头的淡斜体首句加行数;第二行不显示。
    expect(doc).toContain("· 先拿到输出");
    expect(doc).toContain("(2 lines · Ctrl+T)");
    expect(doc).not.toContain("再看结果");

    term.feed("\x0f"); // Ctrl+O
    doc = text(app);
    expect(doc).toContain("行10");
    expect(doc).toContain("END");
    expect(doc).not.toContain("+5 lines");
    expect(doc).toContain("· tool results unfolded");
    term.feed("\x0f");
    doc = text(app);
    expect(doc).not.toContain("行10");
    expect(doc).toContain("· tool results folded (Ctrl+O to unfold)");

    term.feed("\x14"); // Ctrl+T:展开全文
    doc = text(app);
    expect(doc).toContain("先拿到输出");
    expect(doc).toContain("再看结果");
    expect(doc).toContain("· thinking expanded");
    term.feed("\x14"); // 再按:收回一行
    doc = text(app);
    expect(doc).toContain("先拿到输出");
    expect(doc).not.toContain("再看结果");
    expect(doc).toContain("· thinking collapsed to one line (Ctrl+T)");
    expect(
      app
        .lines(60)
        .map(stripAnsi)
        .find((line) => line.includes("cache ")),
    ).toContain("cache 80%");
    app.agent.setProvider(
      scriptedStream([
        { text: "usage unavailable", toolCalls: [], stopReason: "end" },
        {
          text: "no cache hit",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 },
        },
      ]),
    );
    await app.submit("one");
    expect(text(app)).toContain("cache not reported");
    await app.submit("two");
    expect(text(app)).toContain("cache 0%");

    const control = "\x1b]52;c;dGVzdA==\x07\x1b[2J\x1b[H";
    const unknown = Array.from({ length: 25 }, (_, i) => `Unknown detail ${i + 1}`)
      .join("\n")
      .replace("Unknown detail 1\n", `Unknown detail 1${control}\n`);
    log.append({
      type: "tool/result",
      at: now(),
      callId: "unknown-call",
      name: "remote-change",
      content: unknown,
      isError: true,
      outcome: "unknown",
      durationMs: 1500,
    });
    expect(text(app)).toContain("result unknown");
    expect(text(app)).toContain("Unknown detail 20");
    expect(app.lines(100).join("\n")).not.toContain(control);
    expect(text(app)).not.toContain("Unknown detail 25");
    expect(text(app)).toContain("… +5 lines · Ctrl+O");
    term.feed("\x0f");
    expect(text(app)).toContain("Unknown detail 25");
    expect(app.lines(100).join("\n")).not.toContain(control);
    expect(text(app)).toContain("result unknown");
    expect(text(app)).toContain("/session recovery");
    term.feed("\x0f");
    expect(text(app)).not.toContain("Unknown detail 25");
    expect(log.events.at(-1)).toMatchObject({ content: unknown, outcome: "unknown" });

    app.stop();
  });

  it("edit 调用显示行级 diff,write 显示前几行与总行数", async () => {
    const control = "\x1b]52;c;dGVzdA==\x07\x1b[2J\x1b[H";
    const edits = [
      { oldText: "x = 1\ny = 2", newText: `x = 1\ny = 3${control}` },
      { oldText: "old-name", newText: `new-name${control}`, replaceAll: true },
      {
        oldText: Array.from({ length: 70 }, (_, i) => `old-${i}`).join("\n"),
        newText: Array.from({ length: 70 }, (_, i) => `new-${i}`).join("\n"),
        replaceAll: false,
      },
    ];
    const writeContent = Array.from({ length: 20 }, (_, i) => `L${i}`)
      .join("\n")
      .replace("L0\n", `L0${control}\n`);
    const { app, log } = boot(
      scriptedStream([
        {
          text: "",
          toolCalls: [
            {
              id: "c1",
              name: "edit",
              args: { path: "a.ts", edits },
            },
            {
              id: "c2",
              name: "write",
              args: {
                path: "b.txt",
                content: writeContent,
              },
            },
            {
              id: "c3",
              name: "bash",
              args: { command: `echo before${control}after\n✓ bash  fake` },
            },
          ],
          stopReason: "tool",
        },
        {
          text: `Reply before${control}after\r\nProgress 10%\rProgress 100%`,
          toolCalls: [],
          stopReason: "end",
        },
      ]),
    );
    await app.submit("改");
    const doc = text(app);
    expect(doc).toContain("Parameter preview · not a full-file diff");
    expect(doc).toContain("Edit 1/3 · unique match required");
    expect(doc).toContain("Edit 2/3 · all occurrences requested");
    expect(doc).toContain("Edit 3/3 · unique match required");
    expect(doc).toContain("- y = 2");
    expect(doc).toContain("+ y = 3");
    expect(doc).toContain("+ new-name");
    expect(doc).toContain("more changed lines");
    expect(toolCallDetail("edit", { edits }).split("\n")).toHaveLength(61);
    expect(doc).not.toContain("+ new-69");
    expect(doc).toContain("+ L0");
    expect(doc).toContain("+ L11");
    expect(doc).not.toContain("+ L12");
    expect(doc).toContain("… 20 lines total");
    // 结尾的换行不另算一行;看不见的字符写成编号。
    const preview = (name: string, args: object) => stripAnsi(toolCallDetail(name, args));
    expect(preview("write", { content: "one\n\ntwo\n" })).toBe("+ one\n+ \n+ two");
    const hidden = "a\u202eb\u00ad\u3164\u{e0068}";
    const seen = "a\\u202eb\\u00ad\\u3164\\u{e0068}";
    expect(preview("write", { content: hidden })).toBe(`+ ${seen}`);
    expect(preview("edit", { edits: [{ oldText: "x", newText: hidden }] })).toContain(`+ ${seen}`);
    // 参数里的换行缩到正文列,不能冒充另一次调用。
    expect(doc).toMatch(/^ {3}✓ bash {2}fake/m);
    expect(doc).toContain("Reply beforeafter");
    expect(doc).toContain("Progress 10%");
    expect(doc).toContain("Progress 100%");
    expect(doc).not.toContain("Progress 10%Progress 100%");
    expect(app.lines(100).join("\n")).not.toContain(control);
    const assistant = log.events.find((event) => event.type === "assistant/message");
    if (assistant?.type !== "assistant/message") throw new Error("Missing assistant message");
    expect(assistant.toolCalls.find((call) => call.id === "c1")?.args).toEqual({
      path: "a.ts",
      edits,
    });
    expect(assistant.toolCalls.find((call) => call.id === "c2")?.args).toEqual({
      path: "b.txt",
      content: writeContent,
    });
    expect(assistant.toolCalls.find((call) => call.id === "c3")?.args).toEqual({
      command: `echo before${control}after\n✓ bash  fake`,
    });
    expect(log.events.filter((event) => event.type === "assistant/message").at(-1)?.text).toContain(
      control,
    );
    // 真的改了文件以后,参数预览换成带行号的实际改动;失败的调用仍显示参数。
    const callEvent = log.append({
      type: "assistant/message",
      at: now(),
      text: "",
      toolCalls: ["applied", "refused"].map((id) => ({
        id,
        name: "edit",
        args: { path: `${id}.ts`, edits: [{ oldText: `was ${id}`, newText: `now ${id}` }] },
      })),
      stopReason: "tool",
    });
    for (const id of ["applied", "refused"]) {
      const same = { at: now(), callEvent, callId: id, name: "edit", content: id, durationMs: 1 };
      const isError = id === "refused";
      const executionEvent = log.append({
        type: "tool/executed",
        ...same,
        isError,
        ...(!isError && {
          details: {
            diff: "@@ -41,3 +41,3 @@\n context\n-was applied\n\\ No newline at end of file\n+now applied",
          },
        }),
      });
      log.append({ type: "tool/result", ...same, isError, executionEvent });
    }
    const [, shown = "", refused = ""] = text(app).split(/(?:applied|refused)\.ts/);
    expect(shown).toMatch(
      /41 {3}context *\n.*42 - was applied {2}\(no newline at end of file\) *\n.*42 \+ now applied/,
    );
    expect(shown).not.toContain("Parameter preview");
    expect(refused).toContain("Parameter preview");
    app.stop();
  });

  it("请求失败保留错误和恢复入口,执行结束后仍可继续输入", async () => {
    let attempt = 0;
    let midFrame = "";
    const provider: Provider = {
      model: "fake-model",
      async complete({ messages: _messages }, _tools, opts) {
        opts?.onStream?.({ type: "attempt/start" });
        if (attempt++ === 0) {
          opts?.onStream?.({
            type: "tool/start",
            index: 0,
            id: "pending",
            name: "unfinished_tool",
          });
          opts?.onStream?.({
            type: "tool/delta",
            index: 0,
            id: "pending",
            name: "unfinished_tool",
            delta: '{"text":"partial',
          });
          opts?.onStream?.({ type: "reasoning/delta", delta: "FAILED_THINKING\n" });
          opts?.onStream?.({ type: "reasoning/delta", delta: "FAILED_TAIL" });
          opts?.onStream?.({ type: "text/delta", delta: "FAILED_REPLY " });
          opts?.onStream?.({ type: "text/delta", delta: "LAST_FRAGMENT" });
          midFrame = text(app);
          opts?.onStream?.({ type: "attempt/end", state: "error" });
          throw new Error("网络断了");
        }
        opts?.onStream?.({ type: "reasoning/delta", delta: "NEW_THINKING" });
        opts?.onStream?.({ type: "text/delta", delta: "NEW_REPLY" });
        opts?.onStream?.({ type: "attempt/end", state: "complete" });
        return { text: "NEW_REPLY", reasoning: "NEW_THINKING", toolCalls: [], stopReason: "end" };
      },
    };
    const { app, term, log } = boot(provider);
    try {
      await app.submit("x");
      // 同一帧里后到的增量先攒着,不逐个重排累计全文;请求结束时补齐。
      expect(midFrame).toContain("FAILED_REPLY");
      expect(midFrame).not.toContain("LAST_FRAGMENT");
      let shown = text(app);
      expect(shown).toContain("✗ request #1 failed");
      expect(shown).toContain("网络断了");
      expect(shown).toContain("Request failed");
      expect(shown).toContain("/inspect raw");
      expect(shown).toContain("FAILED_REPLY LAST_FRAGMENT");
      expect(shown).toContain("Partial response");
      expect(shown).not.toContain("unfinished_tool");
      expect(shown).not.toContain("bytes received");
      expect(app.agent.running).toBe(false);
      term.feed("\x14");
      expect(text(app)).toContain("FAILED_TAIL");
      await app.submit("continue after failure");
      shown = text(app);
      expect(shown.indexOf("FAILED_REPLY LAST_FRAGMENT")).toBeGreaterThan(-1);
      expect(shown.indexOf("FAILED_REPLY LAST_FRAGMENT")).toBeLessThan(
        shown.indexOf("continue after failure"),
      );
      expect(shown).toContain("FAILED_TAIL");
      expect(shown).toContain("NEW_REPLY");
      expect(shown).toContain("NEW_THINKING");
      expect(log.events.filter((event) => event.type === "assistant/message")).toMatchObject([
        { text: "NEW_REPLY", reasoning: "NEW_THINKING" },
      ]);
    } finally {
      app.stop();
    }
  });

  it("Esc 通过终端输入通道打断运行中的 turn", async () => {
    const provider: Provider = {
      model: "fake-model",
      async complete({ messages: _m }, _t, opts) {
        opts?.onStream?.({ type: "attempt/start" });
        opts?.onStream?.({ type: "tool/start", index: 0, id: "pending", name: "edit" });
        opts?.onStream?.({
          type: "tool/delta",
          index: 0,
          id: "pending",
          name: "edit",
          delta: '{"path":"a.ts"',
        });
        await new Promise<void>((r) =>
          opts?.signal?.addEventListener("abort", () => r(), { once: true }),
        );
        opts?.onStream?.({ type: "attempt/end", state: "aborted" });
        return { text: "半截", toolCalls: [], stopReason: "aborted" };
      },
    };
    const { app, term } = boot(provider);
    const running = app.submit("长任务");
    await new Promise((r) => setImmediate(r));
    expect(text(app)).toContain("Waiting for model");
    expect(text(app)).toContain("generating edit");
    term.feed("\x1b[5;2~");
    expect(text(app)).toContain("Esc return live");
    term.feed("\x1b");
    expect(app.agent.running).toBe(true);
    expect(text(app)).not.toContain("step 1/1");
    term.feed("\x1b");
    await running;
    const doc = text(app);
    expect(doc).toContain("— interrupted —");
    expect(doc).toContain("Interrupted");
    expect(doc).not.toContain("generating edit");
    expect(app.agent.running).toBe(false);
    app.stop();
  });
});

describe("少见事件与流式思考的渲染", () => {
  it("恢复日志与新事件正常呈现,停止界面后不再消费日志或迟到增量", async () => {
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "m", system: "s" });
    log.append({ type: "session/recovered", at: "", droppedBytes: 12, preview: "{" });
    log.append({
      type: "ext/event",
      at: "",
      source: "mcp",
      kind: "server",
      payload: {
        server: "s1",
        phase: "ready",
        transport: "stdio",
        era: "modern",
        protocolVersion: "2026-07-28",
        toolCount: 2,
        listed: 3,
        ms: 7,
      },
    });
    log.append({
      type: "ext/event",
      at: "",
      source: "mcp",
      kind: "rpc",
      payload: { server: "s1", direction: "send", bytes: 1, body: "{}" },
    });
    log.append({ type: "ext/event", at: "", source: "other", kind: "thing", payload: {} });
    log.append({ type: "session/slot", at: "", slot: "execution", value: "parallel" });
    log.append({
      type: "decision",
      at: "",
      slot: "termination",
      steps: 4,
      reason: "step limit 4 reached",
    });
    log.append({
      type: "decision",
      at: "",
      slot: "termination",
      steps: 5,
      reason: "cost limit $0.50 reached (estimated $0.52)",
    });
    log.append({ type: "user/message", at: "", text: "inspect", images: [testImage] });
    log.append({
      type: "decision",
      at: "",
      slot: "compaction",
      reason: "no-gain",
      images: true,
    });
    const fresh = new EventLog();
    for (const e of log.events.filter((e) => e.type === "session/start" || e.type === "ext/event"))
      fresh.append(e);
    const starting = bootB(scriptedB([]), {}, fresh);
    expect(doc(starting.app)).not.toContain("resumed:");
    starting.app.stop();
    // 审查记成 ext/event:恢复时照样画出开始一行、结论卡片与清单行;窄终端里每行都不超宽。
    const review = (kind: string, payload: Record<string, unknown>): AgentEvent => ({
      type: "ext/event",
      at: "",
      source: "review",
      kind,
      payload,
    });
    const item = (met: boolean, n: number) => ({
      requirement: `requirement ${n} that is long enough to need more than sixty columns`,
      met,
      evidence: `ran probe ${n} and observed its output`,
    });
    const reviewed = EventLog.create([
      ...fresh.events,
      review("start", { files: 2 }),
      review("verdict", { status: "passed", checklist: [item(true, 1)] }),
      review("verdict", {
        status: "objected",
        feedback: "requirement 2 fails",
        checklist: [item(true, 1), item(false, 2), item(false, 3)],
      }),
      review("verdict", { status: "failed", reason: "step limit 20 reached" }),
    ]);
    const cards = bootB(scriptedB([]), {}, reviewed);
    const screen = doc(cards.app);
    expect(screen).toContain("· Review · checking 2 changed files");
    expect(screen).toContain("✓ Review · passed");
    expect(screen).toContain("✓ requirement 1 that is long");
    expect(screen).toContain("✗ Review · 2 of 3 requirements unmet");
    expect(screen).toContain("✗ requirement 2 that is long");
    expect(screen).toContain("· Review did not finish: step limit 20 reached");
    for (const cols of [80, 60])
      expect(cards.app.lines(cols).every((line) => stripAnsi(line).length <= cols)).toBe(true);
    cards.app.stop();
    // 审查过的那一步折起之后结论仍在;注入给模型的反馈不画成用户自己打的一条消息。
    const request = (): AgentEvent => ({
      type: "request",
      at: "",
      model: "m",
      messages: 2,
      tools: [],
      estimatedTokens: 1,
      reason: "turn",
    });
    const reply = (text: string): AgentEvent => ({
      type: "assistant/message",
      at: "",
      text,
      toolCalls: [],
      stopReason: "end",
    });
    const objection = review("verdict", {
      status: "objected",
      feedback: "requirement 2 fails",
      checklist: [item(true, 1), item(false, 2)],
    });
    const folded = bootB(
      scriptedB([]),
      { foldSteps: 1 },
      EventLog.create([
        { type: "user/message", at: "", text: "do the task" },
        request(),
        reply("first attempt"),
        review("start", { files: 1 }),
        objection,
        { type: "user/message", at: "", text: reviewFeedback("requirement 2 fails") },
        request(),
        reply("second attempt"),
        { type: "user/message", at: "", text: "next task" },
        request(),
        reply("done"),
      ]),
    );
    const history = doc(folded.app);
    expect(history).not.toContain("first attempt\n");
    expect(history).toContain("✗ Review · 1 of 2 requirements unmet");
    expect(history).toContain("· sent to the model as a message · the turn continues");
    expect(history).not.toContain("› A strict verification pass");
    folded.app.stop();
    // 终端有图片协议时图片画进正文,文字摘要仍在;没有协议时输出里没有图片序列。
    // 工具结果的图把文件头里的尺寸改成 400×400:按 20 格宽占 10 行,检视器一屏放不下,才有裁剪。
    const header = Buffer.from(testImage.data, "base64");
    header.writeUInt32BE(400, 16);
    header.writeUInt32BE(400, 20);
    const withShot = EventLog.create([
      ...log.events.filter((e) => e.type === "user/message"),
      {
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [{ id: "shot", name: "read", args: { path: "pixel.png" } }],
        stopReason: "tool",
      },
      {
        type: "tool/result",
        at: "",
        callId: "shot",
        name: "read",
        content: [
          { type: "text", text: "shot" },
          { type: "image", ...testImage, data: header.toString("base64") },
        ],
        isError: false,
      },
    ]);
    // 任务面板读同一份日志:一个已结束的任务,日志里有那条带图的工具结果。
    const tasks = () =>
      Object.assign(new TaskSessions(withShot), {
        runs: () => [
          {
            run: "r1",
            id: "t1",
            task: "look",
            scope: "taskOnly",
            type: "default",
            background: false,
            reported: true,
            status: "completed" as const,
            startedAt: now(),
            durationMs: 5,
            text: "done",
          },
        ],
        logFor: () => withShot,
      });
    try {
      setCapabilityOverrides({ images: "kitty" });
      const terminal = new VirtualTerminal(100, 23);
      const shown = bootB(
        scriptedB([]),
        { imageWidthCells: 20, terminal, tasks: tasks() },
        withShot,
      );
      const raw = shown.app.lines(100).join("\n");
      // 用户消息一张,工具结果一张。
      expect(raw.split("\x1b_clarook:image;")).toHaveLength(3);
      expect(raw).toContain("pixel.png");
      const frame = () => {
        const from = terminal.raw.length;
        shown.app.tui.renderNow();
        return terminal.raw.slice(from).join("");
      };
      frame();
      // 检视器里看那条工具结果:图片接在文字说明下面,传一次;视口放不下的下沿被裁掉。
      shown.app.inspector.openEvents();
      shown.app.inspector.key("\r");
      const opened = frame();
      const id = /a=T,f=100,q=2,C=1,i=(\d+),c=20,r=9,y=0,h=\d+;/.exec(opened)?.[1];
      expect(id).toBeDefined();
      expect(opened.split("a=T").length - 1).toBe(1);
      expect(shown.app.inspector.lines(100).join("\n")).toContain("[Image 1: pixel.png");
      // 往下滚一行:整张图露出来,只重新摆放,不重传。
      shown.app.inspector.key("\x1b[B");
      const scrolled = frame();
      expect(scrolled).not.toContain("a=T");
      expect(scrolled).toContain(`a=p,q=2,C=1,i=${id},c=20,r=10\x1b`);
      // 关掉检视器:摆放全部撤掉,这张图不再摆;正文自己的图摆回去。
      shown.app.inspector.close();
      const closed = frame();
      expect(closed).toContain("a=d,d=a");
      expect(closed).not.toContain(`i=${id},`);
      expect(closed).toContain("a=p");
      // 任务日志里往下滚到同一张图:数据已经在终端里,只摆放;退出面板后撤掉。
      await shown.app.command("/tasks");
      shown.app.dialogInput("l");
      let listed = frame();
      for (let n = 0; n < 40 && !listed.includes(`i=${id},`); n++) {
        shown.app.dialogInput("\x1b[B");
        listed = frame();
      }
      expect(listed).toContain(`a=p,q=2,C=1,i=${id},`);
      expect(listed).not.toContain(`a=T,f=100,q=2,C=1,i=${id},`);
      shown.app.dialogInput("\x1b");
      shown.app.dialogInput("\x1b");
      expect(frame()).not.toContain(`i=${id},`);
      // 子会话块里的工具结果带图:折起与尾窗只有文字,展开全部时图片接在说明文字下面、带引导线缩进。
      const shot = withShot.events.find((e) => e.type === "tool/result");
      if (!shot) throw new Error("missing image result");
      const attach = (app: typeof shown.app) => {
        const child = new EventLog();
        app.attachChild({
          log: child,
          id: "kid",
          task: "look",
          scope: "taskOnly",
          type: "default",
          resumed: false,
          index: 1,
          state: { status: "completed" },
        });
        child.append(shot);
      };
      const marks = (app: typeof shown.app) =>
        app.lines(100).join("\n").split("\x1b_clarook:image;").length - 1;
      attach(shown.app);
      expect(marks(shown.app)).toBe(2);
      shown.app.toggleFold();
      const open = shown.app.lines(100);
      expect(marks(shown.app)).toBe(3);
      const inChild = open.findIndex(
        (line) => line.includes("┆") && /clarook:image;\d+;20;10/.test(line),
      );
      expect(stripAnsi(open[inChild - 1] ?? "")).toContain("[Image 1: pixel.png");
      shown.app.toggleFold();
      expect(marks(shown.app)).toBe(2);
      shown.app.stop();
      setCapabilityOverrides({ images: null });
      const hidden = bootB(scriptedB([]), { tasks: tasks() }, withShot);
      attach(hidden.app);
      hidden.app.toggleFold();
      const text = hidden.app.lines(100).join("\n");
      expect(text).not.toContain("\x1b_clarook:");
      expect(stripAnsi(text)).toContain("┆   [Image 1: pixel.png");
      // 没有协议:检视器与任务日志只有文字,没有图片记号或占位行。
      hidden.app.inspector.openEvents();
      hidden.app.inspector.key("\r");
      const inspected = hidden.app.inspector.lines(100).join("\n");
      expect(inspected).toContain("[Image 1: pixel.png");
      expect(inspected).not.toContain("\x1b_clarook:");
      hidden.app.inspector.close();
      await hidden.app.command("/tasks");
      hidden.app.dialogInput("l");
      expect(hidden.app.dialogLines().join("\n")).not.toContain("\x1b_clarook:");
      hidden.app.stop();
    } finally {
      setCapabilityOverrides({});
    }
    let release!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app, term } = bootB(
      {
        model: "m",
        async complete({ messages: _messages }, _tools, opts) {
          started();
          await wait;
          opts?.onStream?.({ type: "reasoning/delta", delta: "late thinking after stop" });
          opts?.onStream?.({ type: "text/delta", delta: "late reply after stop" });
          return { text: "late reply after stop", toolCalls: [], stopReason: "end" };
        },
      },
      {
        info: { model: "m", providerName: "p", sessionFile: "s", resumed: true },
      },
      log,
    );
    const d = doc(app);
    expect(d).toContain("recovered: dropped 12 bytes");
    expect(d).toContain(
      "mcp s1: ready · stdio · modern 2026-07-28 · 2 catalog tools · 3 remote tools listed · 7ms",
    );
    expect(d).toContain("· other/thing");
    expect(d).not.toContain("rpc");
    expect(d).toContain("stopped · step limit 4 reached · send to continue");
    // 到花费上限后再发会在请求前被拒,提示不写“发送即可继续”。
    expect(d).toContain("cost limit $0.50 reached (estimated $0.52) · raise maxCost to continue");
    expect(d).toContain("compact unchanged: candidate did not reduce text");
    expect(d).toContain("images kept, visual tokens unknown");
    expect(d).toContain("resumed: 10 events");
    // 原因随事件落盘;一轮里每一步重复的自动尝试只写一行,用户自己要求的那次总有回执。
    const unchanged = {
      type: "decision",
      at: "",
      slot: "compaction",
      reason: "no-result",
      images: false,
      nothingOlder: true,
    } as const;
    const shown = () =>
      doc(app).split("compact unchanged: nothing is older than the recent history kept").length - 1;
    log.append(unchanged);
    log.append(unchanged);
    expect(shown()).toBe(1);
    log.append({ ...unchanged, manual: true });
    expect(shown()).toBe(2);
    log.append({ type: "user/message", at: "", text: "live before stop" });
    expect(doc(app)).toContain("live before stop");
    const pending = app.submit("run before stop");
    await ready;
    app.stop();
    const writes = term.raw.length;
    const titles = term.titles.length;
    log.append({ type: "user/message", at: "", text: "late after stop" });
    expect(doc(app)).not.toContain("late after stop");
    release();
    await pending;
    expect(doc(app)).not.toContain("late after stop");
    expect(doc(app)).not.toContain("late thinking after stop");
    expect(doc(app)).not.toContain("late reply after stop");
    expect(term.titles).toHaveLength(titles);
    expect(term.raw).toHaveLength(writes);
    expect(log.events.at(-1)).toMatchObject({
      type: "assistant/message",
      text: "late reply after stop",
    });
  });

  it("网络请求的重试按发生顺序显示在最终错误之前", () => {
    const control = "\x1b]52;c;dGVzdA==\x07\x1b[2J\x1b[H";
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "m", system: "s" });
    log.append({ type: "user/message", at: "", text: "hi" });
    log.append({
      type: "request",
      at: "",
      model: "m",
      messages: 2,
      tools: [],
      estimatedTokens: 10,
      reason: "turn",
    });
    log.append({
      type: "retry",
      at: "",
      attempt: 1,
      delayMs: 500,
      error: `fetch failed${control}`,
    });
    log.append({ type: "request/error", at: "", error: `fetch failed${control}`, kind: "network" });
    log.append({
      type: "ext/event",
      at: "",
      source: "skills",
      kind: "load-error",
      payload: { message: `Skill load failed${control}` },
    });
    const { app } = bootB(scriptedB([]), {}, log);
    const failed = doc(app);
    expect(failed.indexOf("retry 1:")).toBeLessThan(failed.indexOf("request #1 failed"));
    expect(failed).toContain("Skill load failed");
    expect(app.lines(120).join("\n")).not.toContain("\x1b]52;");
    expect(app.lines(120).join("\n")).not.toContain("\x1b[2J");
    app.stop();
  });

  it("生成流:重试清理工具预览,完整事实接管正文、思考与调用;task 调用留槽", async () => {
    let step = 0;
    let continueStep!: () => void;
    let firstStarted!: () => void;
    const ready = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      continueStep = resolve;
    });
    const { app, term, log } = bootB({
      model: "m",
      async complete({ messages: _messages }, _tools, opts) {
        opts?.onStream?.({ type: "attempt/start" });
        if (step++ > 0) {
          opts?.onStream?.({ type: "reasoning/delta", delta: "discarded thinking\n" });
          opts?.onStream?.({ type: "reasoning/delta", delta: "discarded tail" });
          opts?.onStream?.({ type: "attempt/end", state: "complete" });
          return { text: "final", toolCalls: [], stopReason: "end", reasoning: "" };
        }
        opts?.onStream?.({ type: "tool/start", index: 0, id: "discard", name: "discarded_tool" });
        opts?.onStream?.({
          type: "tool/delta",
          index: 0,
          id: "discard",
          name: "discarded_tool",
          delta: "x".repeat(1000),
        });
        opts?.onStream?.({ type: "attempt/end", state: "error" });
        opts?.onRetry?.({ attempt: 1, delayMs: 0, error: new Error("Retry fixture") });
        opts?.onStream?.({ type: "attempt/start" });
        opts?.onStream?.({ type: "tool/start", index: 0, id: "", name: "" });
        opts?.onStream?.({
          type: "tool/delta",
          index: 0,
          id: "t1",
          name: "task",
          delta: '{"task":"子任务',
        });
        opts?.onStream?.({ type: "reasoning/delta", delta: "thinking\n" });
        opts?.onStream?.({ type: "reasoning/delta", delta: "hard about it" });
        opts?.onStream?.({ type: "text/delta", delta: "reply " });
        opts?.onStream?.({ type: "text/delta", delta: "in progress" });
        firstStarted();
        await paused;
        opts?.onStream?.({ type: "reasoning/delta", delta: "\nFINAL_REASONING" });
        opts?.onStream?.({ type: "text/delta", delta: "LATE_DRAFT" });
        opts?.onStream?.({
          type: "tool/end",
          index: 0,
          id: "t1",
          name: "task",
          input: '{"task":"sub job"}',
        });
        opts?.onStream?.({ type: "attempt/end", state: "complete" });
        return {
          text: "first reply",
          toolCalls: [{ id: "t1", name: "task", args: { task: "sub job" } }],
          stopReason: "tool",
          reasoning: "thinking\nhard about it\nFINAL_REASONING",
          reasoningKind: "full",
        };
      },
    });
    const running = app.submit("go");
    await ready;
    expect(doc(app)).toContain("thinking");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(doc(app)).toContain("reply in progress");
    expect(doc(app)).toContain(
      `generating task · ${Buffer.byteLength('{"task":"子任务')} bytes received`,
    );
    expect(doc(app)).not.toContain("discarded_tool");
    expect(log.events.some((event) => event.type === "assistant/message")).toBe(false);
    expect(log.events.some((event) => event.type === "tool/result")).toBe(false);
    term.feed("\x14");
    expect(doc(app)).toContain("hard about it");
    continueStep();
    await running;
    let d = doc(app);
    expect(d).toContain("thinking");
    expect(d).toMatch(/[✓✗] task/);
    term.feed("\x14");
    term.feed("\x14");
    d = doc(app);
    expect(d).toContain("hard about it");
    expect(d).toContain("FINAL_REASONING");
    expect(d).toContain("first reply");
    expect(d).toContain("final");
    expect(d).not.toContain("LATE_DRAFT");
    expect(d).not.toContain("discarded thinking");
    expect(d).not.toContain("generating task");
    expect(d.match(/[»✓✗] task/g)).toHaveLength(1);
    expect(log.events.find((event) => event.type === "assistant/message")).toMatchObject({
      reasoning: "thinking\nhard about it\nFINAL_REASONING",
      text: "first reply",
    });
    app.stop();
  });
});

describe("变化说明与缓存说明", () => {
  it("输入比较分别说明文档、正文位置、完整工具、回传状态和捕获字节;缺历史证据保持未知", () => {
    const prompt: SystemPrompt = [
      { id: "head", name: "Rules", text: "S".repeat(7000), enabled: true },
      { id: "tail", name: "Skills", text: "Tail", enabled: true },
      { id: "off", name: "Hidden", text: "Stored but disabled", enabled: false },
    ];
    const tools = [
      {
        name: "read",
        description: "Read text.",
        parameters: { properties: { path: { type: "string" } } },
      },
    ];
    const before: InputSnapshot = {
      origin: "history-projection",
      system: prompt,
      model: "m",
      tools,
      messages: [{ role: "system", content: systemText(prompt) }, user("question")],
    };
    const metadata = prompt.map((section) =>
      section.id === "tail"
        ? { ...section, name: "Renamed", source: "another source" }
        : section.id === "off"
          ? { ...section, text: "Changed while disabled" }
          : section,
    );
    const marked: InputSnapshot = {
      ...before,
      origin: "current-candidate",
      system: metadata,
      messages: [
        { role: "system", content: systemText(metadata), edited: true, prefixChanged: true },
        user("question"),
      ],
    };
    const sameText = compareInputs(before, marked);
    expect(sameText).toMatchObject({
      document: { status: "changed", sections: ["Renamed", "Hidden"] },
      text: { status: "same", sameMessages: 2 },
      tools: "same",
      providerState: "changed",
      wire: { bytes: "unknown", json: "unknown" },
    });
    expect(sameText.text.first).toBeUndefined();
    const toolInput: InputSnapshot = {
      ...before,
      messages: [
        {
          role: "tool",
          callId: "rich",
          name: "read",
          isError: false,
          content: [
            { type: "text", text: "first" },
            { type: "image", ...testImage },
            { type: "text", text: "second" },
          ],
        },
      ],
    };
    const imageChanged: InputSnapshot = {
      ...toolInput,
      messages: [
        {
          role: "tool",
          callId: "rich",
          name: "read",
          isError: false,
          content: [
            { type: "text", text: "first" },
            { type: "image", ...testImage, data: "AA==" },
            { type: "text", text: "second" },
          ],
        },
      ],
    };
    expect(compareInputs(toolInput, imageChanged)).toMatchObject({
      text: { status: "same" },
      providerState: "changed",
    });
    const blockChanged: InputSnapshot = {
      ...toolInput,
      messages: [
        {
          role: "tool",
          callId: "rich",
          name: "read",
          isError: false,
          content: [
            { type: "text", text: "first" },
            { type: "image", ...testImage },
            { type: "text", text: "sequel" },
          ],
        },
      ],
    };
    expect(compareInputs(toolInput, blockChanged).text.first).toMatchObject({
      block: 2,
      sameChars: 2,
      oldChars: 6,
      newChars: 6,
    });
    expect(marked.messages[0]?.edited).toBe(true);
    const edited = prompt.map((section) =>
      section.id === "tail" ? { ...section, text: "Tale" } : section,
    );
    const tail = compareInputs(before, {
      ...before,
      system: edited,
      messages: [{ role: "system", content: systemText(edited), edited: true }, user("question")],
    });
    expect(tail.text).toMatchObject({
      status: "changed",
      sameMessages: 0,
      first: {
        message: 0,
        sameChars: 7004,
        oldChars: 7006,
        newChars: 7006,
        section: { name: "Skills", char: 3 },
      },
    });
    const changedTools = [
      {
        name: "read",
        description: "Read file.",
        parameters: { properties: { file: { type: "string" } } },
      },
    ];
    expect(toolDefinitionTokens(changedTools)).toBe(toolDefinitionTokens(tools));
    expect(
      compareInputs(before, { ...before, tools: changedTools, model: "another" }),
    ).toMatchObject({
      text: { status: "same" },
      tools: "changed",
      model: "changed",
    });
    // JSON 结构相等不能消除字节顺序差异,重建预览也不能证明实际捕获相等。
    const firstBody = {
      ...before,
      wire: { origin: "captured" as const, body: '{"model":"m","tools":["a","b"]}' },
    };
    const secondBody = {
      ...marked,
      wire: { origin: "captured" as const, body: '{"tools":["a","b"],"model":"m"}' },
    };
    expect(compareInputs(firstBody, secondBody).wire).toEqual({ bytes: "changed", json: "same" });
    expect(
      compareInputs(firstBody, {
        ...secondBody,
        wire: { origin: "captured", body: '{"tools":["b","a"],"model":"m"}' },
      }).wire,
    ).toEqual({ bytes: "changed", json: "changed" });
    expect(
      compareInputs(firstBody, {
        ...firstBody,
        wire: { ...firstBody.wire, origin: "reconstructed" },
      }).wire,
    ).toEqual({ bytes: "unknown", json: "unknown" });
    expect(compareInputs(firstBody, firstBody).wire).toEqual({ bytes: "same", json: "same" });
    expect(
      compareInputs(firstBody, { ...firstBody, wire: { origin: "captured", body: "broken" } }).wire,
    ).toEqual({ bytes: "changed", json: "unknown" });
    const history: AgentEvent[] = [
      { type: "session/start", at: now(), model: "m", system: prompt },
      { type: "tools/snapshot", at: now(), tools },
      { type: "user/message", at: now(), text: "question" },
      {
        type: "request",
        at: now(),
        model: "m",
        messages: 2,
        tools: ["read"],
        estimatedTokens: 1,
        reason: "turn",
      },
      { type: "context/edit", at: now(), target: 0, field: "system", value: edited },
      { type: "tools/snapshot", at: now(), tools: changedTools },
    ];
    expect(requestSnapshot(history, 3)).toMatchObject({ system: prompt, tools, model: "m" });
    const native: NativeWindow = {
      protocol: "openai-responses",
      provider: "fixture",
      endpoint: "fixture",
      model: "m",
      output: [{ type: "compaction", encrypted_content: "first" }],
    };
    const saved = requestSnapshot(history, 3, {
      origin: "history-projection",
      messages: before.messages,
      native,
    });
    expect(saved).toMatchObject({ origin: "history-projection", system: prompt, tools, native });
    expect(compareInputs(saved, { ...saved }).providerState).toBe("same");
    const changedWindow = {
      ...saved,
      native: { ...native, output: [{ type: "compaction", encrypted_content: "second" }] },
    };
    expect(compareInputs(saved, changedWindow)).toMatchObject({
      text: { status: "same" },
      providerState: "changed",
    });
    const legacy = history.filter((event) => event.type !== "tools/snapshot");
    const unknown = requestSnapshot(legacy, 2);
    expect(unknown.tools).toBeUndefined();
    expect(compareInputs(unknown, before).tools).toBe("unknown");
    expect(compareInputs(unknown, before).wire.bytes).toBe("unknown");
    // 临时 assemble 文本没有对应文档段,不能用同字符位置猜归属。
    expect(
      compareInputs(before, { ...before, messages: [{ role: "system", content: "assembled" }] })
        .text.first?.section,
    ).toBeUndefined();
    const restored = compareInputs(
      { ...before, messages: [{ role: "system", content: "assembled" }] },
      before,
    ).text.first;
    expect(restored).toMatchObject({ message: 0, sameChars: 0, oldChars: 9, newChars: 7006 });
    expect(restored?.section).toBeUndefined();
  });

  it("只在有事时印:编辑、压缩、前缀重算、摘要请求、假设的窗口;第一次请求与正常追加不印", () => {
    const prev = [user("a"), assistant("b"), user("c"), assistant("d"), user("e")];
    const cur = [
      ...prev,
      { ...assistant("d2"), edited: true as const },
      user("f"),
      { ...user("[summary]"), edited: true as const },
    ];
    const provenance = cur.map((_, i) => ({
      event: i + 1,
      stages: i === 5 ? ["edited:text"] : i === 7 ? ["summary(covers #1–#3)"] : [],
    }));
    expect(messageMarks(cur, prev, provenance).map((r) => r.state)).toEqual([
      "same",
      "same",
      "same",
      "same",
      "same",
      "edited",
      "new",
      "summary",
    ]);
    const request = {
      type: "request" as const,
      at: now(),
      model: "m",
      reason: "turn" as const,
      messages: cur.length,
      tools: [],
      estimatedTokens: 40,
      threshold: 1000,
    };
    const note = (input: Parameters<typeof changeNote>[0]) => stripAnsi(changeNote(input) ?? "");
    // 编辑与压缩同时在:写明编辑和摘要,相同文本估算不冒充缓存上限。
    const changed = note({ n: 2, request, messages: cur, previous: prev, provenance });
    expect(changed.startsWith("✎ ")).toBe(true);
    expect(changed).toContain("1 edited (#6)");
    expect(changed).toContain("compacted · 1 summary");
    expect(changed).toContain("→ 3 after prefix");
    expect(changed).toMatch(/unchanged ≈\S+ tok/);
    // 第一次请求、正常追加:不印。
    expect(changeNote({ n: 1, request, messages: cur })).toBeUndefined();
    expect(
      changeNote({ n: 2, request, messages: [...prev, user("f")], previous: prev }),
    ).toBeUndefined();
    // 上次发过的消息没了(丢弃、回退):前缀重算,≈ 起头。
    const broke = note({ n: 2, request, messages: prev.slice(0, 3), previous: prev });
    expect(broke.startsWith("≈ ")).toBe(true);
    expect(broke).toContain("prefix recomputed from #4");
    // 摘要请求与溢出重发各一行;第一次请求时窗口是假设值多一行 ?。
    expect(note({ n: 3, request: { ...request, reason: "compaction" }, messages: cur })).toContain(
      "summary request · 8 messages",
    );
    expect(
      note({ n: 3, request: { ...request, reason: "overflow-retry" }, messages: cur }),
    ).toContain("overflow retry");
    const assumed = note({
      n: 1,
      request,
      messages: cur,
      limitSource: "assumed",
      contextWindow: 65536,
    });
    expect(assumed.startsWith("? ")).toBe(true);
    expect(assumed).toContain("context window assumed 66k");
    expect(
      changeNote({ n: 2, request, messages: cur, limitSource: "assumed", contextWindow: 65536 }),
    ).toBeUndefined();
  });

  it("缓存说明:命中率低于一半才印;预计太少或供应商不报命中时不评判", () => {
    const low = stripAnsi(
      cacheNote({ inputTokens: 4000, outputTokens: 5, cacheReadTokens: 400 }, 3000) ?? "",
    );
    expect(low.startsWith("≈ cache hit 10%")).toBe(true);
    expect(low).toContain("unchanged text ≈3.0k tok");
    expect(
      cacheNote({ inputTokens: 4000, outputTokens: 5, cacheReadTokens: 3000 }, 3000),
    ).toBeUndefined();
    expect(
      cacheNote({ inputTokens: 4000, outputTokens: 5, cacheReadTokens: 0 }, 500),
    ).toBeUndefined();
    expect(cacheNote({ inputTokens: 4000, outputTokens: 5 }, 3000)).toBeUndefined();
  });

  it("冷缓存提示:声明的寿命已过、保活不在保、重读够多时输入框上方一行;一个到期定时器;发出请求后消失", async () => {
    let clock = 0;
    const timers: { at: number; run: () => void }[] = [];
    const fakeClock = {
      now: () => clock,
      setTimer: (run: () => void, delayMs: number) => {
        const timer = { at: clock + delayMs, run };
        timers.push(timer);
        return { clear: () => timers.splice(timers.indexOf(timer), 1) };
      },
    };
    const price = { input: 2, output: 0 };
    const turn = (inputTokens: number): AssistantTurn => ({
      text: "ok",
      toolCalls: [],
      stopReason: "end",
      usage: { inputTokens, outputTokens: 100, cacheReadTokens: 0 },
    });
    const start = async (
      ttlSeconds: number | undefined,
      inputTokens = 30_000,
      over: Partial<TuiAppDeps> = {},
    ) => {
      const settings = {
        listModels: () => ["p/m", "p/new", "p/unpriced"],
        cacheFor: () => (ttlSeconds === undefined ? {} : { ttlSeconds }),
        priceFor: (name: string) =>
          name === "p/new" ? { input: 4, output: 0 } : name === "p/unpriced" ? undefined : price,
      } as unknown as ModelSettings;
      const { app, log } = bootB(scriptedB([turn(inputTokens), turn(inputTokens)]), {
        settings,
        clock: fakeClock,
        ...over,
      });
      timers.length = 0;
      await app.submit("first");
      return { app, log, sentAt: lastSent(log) };
    };
    // 事件时刻是真实时间;假时钟对齐到它上面。
    function lastSent(log: EventLog): number {
      const sent = [...log.events].reverse().find((e) => e.type === "request");
      return Date.parse(sent?.at ?? "");
    }
    const HINT = "Cache likely expired · next request re-reads ~30k tokens ≈ $0.060";

    // 换模型的确认页:缓存还热时写按新模型的价格要重读多少;价格未知只写 token,已冷或选回当前模型不写。
    const confirmPage = async (view: TuiApp, name: string) => {
      await view.command("/model");
      view.dialogInput(name);
      view.dialogInput("\r");
      const page = view.dialogLines().map(stripAnsi).join("\n");
      view.dialogInput("\x1b");
      return page;
    };

    const { app, log, sentAt } = await start(300);
    // 只排一个定时器,在“发出时刻 + 寿命”之后一毫秒。
    expect(timers.map((timer) => timer.at)).toEqual([sentAt + 300_000 + 1]);
    clock = sentAt + 299_000;
    expect(doc(app)).not.toContain("Cache likely expired");
    expect(await confirmPage(app, "new")).toContain("re-reads ~30k tokens ≈ $0.120.");
    expect(await confirmPage(app, "unpriced")).toContain("re-reads ~30k tokens. ");
    clock = sentAt + 301_000;
    expect(doc(app)).toContain(HINT);
    const cold = await confirmPage(app, "new");
    expect(cold).toContain("Use model  p/new");
    expect(cold).not.toContain("re-reads");
    // 提示在输入框上方。
    const lines = doc(app).split("\n");
    const hint = lines.findIndex((line) => line.includes("Cache likely expired"));
    expect(lines.slice(hint + 1).some((line) => line.includes("Enter send"))).toBe(true);
    await app.submit("again");
    clock = lastSent(log) + 1_000;
    expect(doc(app)).not.toContain("Cache likely expired");
    app.stop();

    // 寿命未知、重读太少、保活正在保:都不显示。
    for (const [ttl, tokens, over] of [
      [undefined, 30_000, {}],
      [300, 5_000, {}],
      [300, 30_000, { cacheWarming: "idle" }],
    ] as const) {
      const view = await start(ttl, tokens, over);
      clock = view.sentAt + 10 * 3_600_000;
      if (ttl !== undefined && tokens === 30_000)
        expect(view.app.agent.cacheWarmingStatus.state).toBe("scheduled");
      expect(doc(view.app)).not.toContain("Cache likely expired");
      view.app.stop();
    }
  });

  it("缓存未命中行:前缀保留却只读到少量缓存时,在那一步下面写重读量、金额与空闲;重开会话一样;不够门槛、压缩之后或没有用量时没有", async () => {
    const turn = (inputTokens: number, cacheReadTokens?: number): AssistantTurn => ({
      text: "ok",
      toolCalls: [],
      stopReason: "end",
      usage: {
        inputTokens,
        outputTokens: 10,
        ...(cacheReadTokens !== undefined && { cacheReadTokens }),
      },
    });
    const run = async (second: AssistantTurn, first = turn(30_000, 0)) => {
      const { app, log } = bootB(scriptedB([first, second]), {
        price: { input: 2, output: 0 },
      });
      await app.submit("first");
      await app.submit("second");
      const screen = doc(app);
      app.stop();
      return { screen, log };
    };
    const { screen, log } = await run(turn(31_000, 0));
    const missLine = /Cache miss · hit 0% · re-read ~30k tokens ≈ \$0\.060 · idle \d+s/;
    expect(screen.match(new RegExp(missLine, "g"))).toHaveLength(1);
    // 重开:同一份日志回放,同一行。
    const reopened = bootB(
      scriptedB([]),
      { price: { input: 2, output: 0 } },
      EventLog.create(log.events),
    );
    expect(doc(reopened.app)).toMatch(missLine);
    reopened.app.stop();

    // 输入变大、命中一半以上但漏读过门槛:说部分没读到,不叫未命中,命中率与状态栏同一个数。
    const partly = (await run(turn(66_000, 40_000), turn(70_000, 0))).screen;
    expect(partly).toMatch(/Cache partly reused · hit 61% · re-read ~26k tokens/);
    expect(partly).not.toContain("Cache miss");
    expect(partly).toContain("cache 61%");
    // 漏读不到门槛、没有缓存读取字段:没有这一行。
    expect((await run(turn(31_000, 15_000))).screen).not.toContain("Cache miss");
    expect((await run(turn(31_000))).screen).not.toContain("Cache miss");
    // 两次请求之间有压缩:前缀是有意换掉的。
    const events = [...log.events];
    const second = events.map((e) => e.type).lastIndexOf("request");
    const compacted = [
      ...events.slice(0, second),
      { type: "compaction", at: now(), summary: "s", coversFrom: 1, coversUpTo: 2 } as AgentEvent,
      ...events.slice(second),
    ];
    expect(
      cacheMissAt(compacted, second + 1, { keptPrefix: true, price: undefined }),
    ).toBeUndefined();
    expect(cacheMissAt(events, second, { keptPrefix: true, price: undefined })).toMatchObject({
      tokens: 30_000,
    });
  });

  it("思考缺省一行带行数提示,只有一行时不提示;摘要展开说明模型读的是不透明块", () => {
    const collapsed = stripAnsi(thinkingLines("line one\nline two", "full", false).join("\n"));
    expect(collapsed).toContain("(2 lines · Ctrl+T)");
    expect(stripAnsi(thinkingLines("one line only", "full", false).join("\n"))).not.toContain(
      "Ctrl+T",
    );
    // 折叠的一行按显示宽度截:中文不超出给定列数(加一个省略号),表情不切开代理对。
    const han = stripAnsi(thinkingLines(`${"思".repeat(70)}\nmore`, "full", false, 60)[0] ?? "");
    expect(visibleWidth(han.split("  (")[0] ?? "")).toBe(2 + 61);
    const emoji = stripAnsi(thinkingLines(`ok ${"😀".repeat(40)}`, "full", false, 60)[0] ?? "");
    expect(emoji).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    // 折叠步与检视器的摘要直接取模型或工具的文字:写剪贴板的终端序列不能进屏,长短两种都一样。
    for (const text of [
      "\x1b]52;c;ZXZpbA==\x07 done",
      `\x1b]52;c;ZXZpbA==\x07 ${"long ".repeat(30)}`,
    ])
      expect(summaryLine(text, 50)).not.toContain("\x1b");
    const expanded = stripAnsi(thinkingLines("line one\nline two", "summary", true).join("\n"));
    expect(expanded).toContain("summary · the model reads the opaque block");
    expect(expanded).toContain("line two");
  });
});

describe("文本小工具", () => {
  it("formatArgs 的四种形态与截断;brief;toolCallDetail 的旧顶层参数超长 diff", () => {
    expect(formatArgs({ command: "ls -la" })).toBe("ls -la");
    // 路径带 OSC 8 链接;剥掉序列后是人读的形态
    expect(stripAnsi(formatArgs({ path: "a.ts", offset: 5, limit: 3 }))).toBe(
      "a.ts  from line 5, 3 lines",
    );
    expect(stripAnsi(formatArgs({ path: "a.ts", limit: 3 }))).toBe("a.ts  from line 1, 3 lines");
    expect(formatArgs({ task: `${"x".repeat(30)}\nmore`, scope: "fork" })).toBe(
      `scope=fork  ${"x".repeat(24)}…`,
    );
    expect(formatArgs({ other: "y".repeat(200) }).endsWith("…")).toBe(true);
    expect(formatArgs(undefined)).toBe("");
    expect(brief("short")).toBe("short");
    const oldText = Array.from({ length: 70 }, (_, i) => `a${i}`).join("\n");
    const newText = Array.from({ length: 70 }, (_, i) => `b${i}`).join("\n");
    // 历史记录的旧顶层参数仍可阅读,执行 schema 不因此接受它。
    const big = stripAnsi(toolCallDetail("edit", { oldText, newText }));
    expect(big).toContain("more changed lines");
    const scalarFlag = stripAnsi(
      toolCallDetail("edit", { edits: [{ oldText: "a", newText: "b", replaceAll: "true" }] }),
    );
    expect(scalarFlag).toContain('Edit 1/1 · replaceAll="true" (raw)');
    expect(scalarFlag).not.toContain("unique match required");
    expect(scalarFlag).not.toContain("all occurrences requested");
    expect(toolCallDetail("bash", { command: "x" })).toBe("");
  });
});
