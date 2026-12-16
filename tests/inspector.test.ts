import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { analyze } from "../cli/checkup.js";
import { RequestInspector } from "../cli/inspector.js";
import { receivedBlocks } from "../cli/inspector-bodies.js";
import {
  collectCompactions,
  compactionChanges,
  compactionLines,
  compactionRow,
} from "../cli/inspector-compactions.js";
import { eventSummary, projectionLines } from "../cli/inspector-events.js";
import { cacheUsageLines, fmtMs, fmtTok } from "../cli/inspector-format.js";
import { collectRequests, messageBodyLines, requestUsage } from "../cli/inspector-requests.js";
import { type RequestRecording, readRequestRecording } from "../cli/session-records.js";
import { unusedDefinitions } from "../cli/unused-definitions.js";
import { toolDefinitionTokens } from "../src/context.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { runTurn } from "../src/loop.js";
import { CLEARED_PLACEHOLDER, deriveMessages, requestMessages } from "../src/messages.js";
import type { AssistantTurn, NativeWindow, Provider, ToolDef } from "../src/provider.js";
import { anthropic } from "../src/providers/anthropic.js";
import { openaiResponses } from "../src/providers/openai-responses.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { stripAnsi } from "./helpers/virtual-terminal.js";

const echo = defineTool({
  name: "echo",
  description: "回显文本",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});
const defs: ToolDef[] = [
  { name: echo.name, description: echo.description, parameters: echo.parameters },
];

function scripted(turns: AssistantTurn[]): Provider {
  let i = 0;
  return {
    model: "fake",
    wire: ({ messages }, tools) => ({ model: "fake", messages, tools, stream: true }),
    async complete() {
      const t = turns[i++];
      if (!t) throw new Error("脚本越界");
      return t;
    },
  };
}

async function session(): Promise<{ log: EventLog; provider: Provider }> {
  const log = new EventLog();
  log.append({
    type: "session/start",
    at: "2026-09-01T09:00:00.000Z",
    model: "fake",
    system: [{ id: "role", name: "角色与规则", text: "你是助手", enabled: true }],
  });
  log.append({ type: "user/message", at: "2026-09-01T09:00:01.000Z", text: "读一下" });
  const provider = scripted([
    {
      text: "先看看",
      toolCalls: [{ id: "c1", name: "echo", args: { text: "hi" } }],
      stopReason: "tool",
      usage: { inputTokens: 1200, outputTokens: 30, cacheReadTokens: 800 },
      reasoning: "用户想读内容",
    },
    {
      text: "完成",
      toolCalls: [],
      stopReason: "end",
      usage: { inputTokens: 1500, outputTokens: 10 },
    },
  ]);
  await runTurn({
    log,
    provider,
    tools: [echo],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 20000 },
  });
  return { log, provider };
}

function build(log: EventLog, provider: Provider, rows = 30, currentDefs = defs) {
  let closed = 0;
  const insp = new RequestInspector({
    events: () => log.events,
    providerFor: () => provider,
    tools: () => currentDefs,
    rows: () => rows,
    sessions: () => [
      {
        name: "main",
        events: log.events,
        recordingFor: (i) =>
          i === log.events.findIndex((event) => event.type === "request")
            ? {
                bodies: [],
                attempts: [
                  { n: 1, status: 200, state: "complete", response: "data: {}\ndata: [DONE]" },
                ],
              }
            : undefined,
      },
    ],
    onClose: () => {
      closed += 1;
    },
    requestRender: () => {},
  });
  insp.reset();
  const text = (width = 100) => insp.render(width).map(stripAnsi).join("\n");
  return { insp, text, closed: () => closed };
}

describe("请求检视器", () => {
  it("格式化:token、耗时与图片实际字节数", () => {
    const imageBody = messageBodyLines(
      { role: "user", content: "Inspect this image", images: [testImage] },
      false,
    )
      .map(stripAnsi)
      .join("\n");
    expect(Buffer.from(testImage.data, "base64")).toHaveLength(68);
    expect(imageBody).toContain("68 bytes");
    const rich = [
      { type: "text" as const, text: "before image" },
      { type: "image" as const, ...testImage },
      { type: "text" as const, text: "after image" },
    ];
    const toolBody = messageBodyLines(
      { role: "tool", name: "read", callId: "rich", isError: false, content: rich },
      false,
    )
      .map(stripAnsi)
      .join("\n");
    expect(toolBody.indexOf("before image")).toBeLessThan(toolBody.indexOf("68 bytes"));
    expect(toolBody.indexOf("68 bytes")).toBeLessThan(toolBody.indexOf("after image"));
    expect(toolBody).not.toContain(testImage.data);
    const edits: AgentEvent[] = [
      { type: "context/edit", at: "", target: 9, field: "content", block: 0, value: "first" },
      { type: "context/edit", at: "", target: 9, field: "content", block: 2, value: "second" },
    ];
    expect(projectionLines(edits, 0).map(stripAnsi).join("\n")).not.toContain("Superseded");
    edits.push({
      type: "context/edit",
      at: "",
      target: 9,
      field: "content",
      block: 0,
      value: "first again",
    });
    expect(projectionLines(edits, 0).map(stripAnsi).join("\n")).toContain(
      "Superseded by the edit at #2",
    );
    const executionLog = new EventLog();
    executionLog.append({
      type: "request",
      at: "",
      model: "m",
      messages: 0,
      tools: [],
      estimatedTokens: 0,
      reason: "turn",
    });
    executionLog.append({
      type: "assistant/message",
      at: "",
      text: "",
      stopReason: "tool",
      toolCalls: [{ id: "rich", name: "read", args: {} }],
    });
    const executionEvent = executionLog.append({
      type: "tool/executed",
      at: "",
      callId: "rich",
      name: "read",
      callEvent: 1,
      content: rich,
      durationMs: 1,
      isError: false,
      details: { view: "raw only" },
    });
    executionLog.append({
      type: "tool/result",
      at: "",
      callId: "rich",
      name: "read",
      content: rich,
      isError: false,
      executionEvent,
    });
    const received = receivedBlocks(
      collectRequests(executionLog.events)[0] as ReturnType<typeof collectRequests>[number],
    );
    expect(
      received
        .find((block) => block.id === "details-rich")
        ?.lines()
        .join("\n"),
    ).toContain('"view": "raw only"');
    expect(
      received
        .find((block) => block.id === "model-rich")
        ?.lines()
        .join("\n"),
    ).not.toContain("raw only");
    expect(fmtTok(999)).toBe("999");
    expect(fmtTok(1200)).toBe("1.2k");
    expect(fmtTok(48200)).toBe("48k");
    expect(fmtTok(undefined)).toBe("—");
    expect(fmtMs(80)).toBe("80ms");
    expect(fmtMs(2340)).toBe("2.3s");
    expect(
      cacheUsageLines({ inputTokens: 1200, outputTokens: 5000, cacheReadTokens: 800 })[0],
    ).toContain("66.7%");
    expect(
      cacheUsageLines({ inputTokens: 1200, outputTokens: 0, cacheReadTokens: 0 })[0],
    ).toContain("0.0%");
    expect(cacheUsageLines({ inputTokens: 1200, outputTokens: 0 })).toEqual([
      "Cache hit: not reported",
    ]);
    expect(
      cacheUsageLines({ inputTokens: 100, outputTokens: 0, cacheReadTokens: 101 })[0],
    ).toContain("unavailable");
  });

  it("列表:一行一请求,含规模、实测、缓存、停止原因;行数恰为终端高度", async () => {
    const { log, provider } = await session();
    const { insp, text } = build(log, provider, 30);
    const doc = text();
    expect(insp.render(100)).toHaveLength(30);
    expect(doc).toContain("Requests");
    expect(doc).toContain("2 requests");
    expect(doc).toContain("#1");
    expect(doc).toContain("2 msgs");
    expect(doc).toContain("→ 1.2k  +30");
    expect(doc).toContain("first request · cache 67%");
    expect(doc).toContain("tool");
    expect(doc).toContain("#2");
    expect(doc).toContain("4 msgs");
    expect(doc).toContain("end");
    expect(doc).toContain("› #2"); // 打开时选中最新一条
    const narrow = text(60);
    expect(insp.render(60)).toHaveLength(30);
    expect(narrow).toContain("cache 67%");
    expect(narrow).toContain("+30");
    expect(narrow).toContain("tool");
    insp.handleInput("\x1b[H");
    text(60); // 窄屏每个请求占两行,分页使用实际可见的条目数。
    insp.handleInput("\x1b[6~");
    expect(text(60)).toContain("› #2");
    insp.handleInput("\x1b[5~");
    expect(text(60)).toContain("› #1");
    for (const summary of ["first summary", "second summary"])
      log.append({ type: "compaction", at: "t", summary, coversFrom: 1, coversUpTo: 2 });
    insp.showCompactions();
    insp.handleInput("\x1b[H");
    text(60);
    insp.handleInput("\x1b[6~");
    expect(text(60)).toMatch(/› #2\s/);
    insp.handleInput("\x1b[5~");
    expect(text(60)).toMatch(/› #1\s/);
  });

  it("详情六分区:概要 / 决策 / 发送(折叠可切) / 工具定义 / 线路 JSON / 接收", async () => {
    const { log, provider } = await session();
    const { insp, text } = build(log, provider, 40, [
      { name: "echo", description: "replacement description", parameters: { replacement: true } },
    ]);
    insp.handleInput("\x1b[H"); // 选到 #1
    insp.handleInput("\r");
    let doc = text();
    expect(insp.isDetail).toBe(true);
    expect(doc).toContain("Request #1");
    expect(doc).toContain("[1 summary]");
    expect(doc).toContain("HTTP body: 1 attempt(s) recorded before dispatch");
    expect(doc).not.toContain("HTTP body: not captured");
    expect(doc).toContain("2 messages · 1 tools");
    expect(doc).toContain("threshold 80000");
    expect(doc).toContain("measured in");
    expect(doc).toContain("cache hit 800 tok");
    expect(doc).toContain("stop reason");

    insp.handleInput("2");
    doc = text();
    expect(doc).toContain("[2 decisions]");
    expect(doc).toContain("recorded threshold");
    expect(doc).toContain("below threshold");

    insp.handleInput("3");
    doc = text();
    expect(doc).toContain("[3 sent]");
    expect(doc).toContain("Cache hit: 66.7%");
    expect(doc).toContain("exact text spans not reported");
    expect(doc).toContain("1. system");
    expect(doc).toContain("2. user");
    expect(doc).toContain("reconstructed from events");
    expect(doc).not.toContain("├ 角色与规则");
    insp.handleInput("\r");
    expect(text()).toContain("├ 角色与规则");
    expect(text()).toContain("[−] 1. system");
    expect(text()).toContain("[+] 2. user");
    insp.handleInput("\x1b[B");
    insp.handleInput("\r");
    expect(text()).toContain("[−] 2. user");
    expect(text()).toContain("[−] 1. system");
    const unchanged = text();
    for (const key of ["f", "j", "k", "g", "G", "q", "s", "h", "l"]) insp.handleInput(key);
    expect(text()).toBe(unchanged);
    expect(text()).toContain("[−] 2. user");

    insp.handleInput("4");
    doc = text();
    expect(doc).toContain("[4 tool defs]");
    expect(doc).toContain("echo");
    expect(doc).toContain("回显文本");
    expect(doc).toContain('"type": "object"');
    expect(doc).toContain('"text": {');
    expect(doc).not.toContain("replacement");

    insp.handleInput("5");
    doc = text();
    expect(doc).toContain("[5 wire JSON]");
    expect(doc).toContain("Reconstructed preview");
    expect(doc).toContain('"model": "fake"');
    expect(doc).toContain('"stream": true');

    insp.handleInput("6");
    doc = text();
    expect(doc).toContain("[6 received]");
    expect(doc).toContain("先看看");
    expect(doc).toContain("Model arguments");
    expect(doc).toContain("Prepared arguments");
    expect(doc).toContain("HTTP attempt 1");
    expect(doc).not.toContain("data: [DONE]");
    insp.handleInput("\x1b[B");
    insp.handleInput("\r");
    expect(text()).toContain('"text": "hi"');
    insp.handleInput("\x1b[B");
    insp.handleInput("\r");
    expect(text()).toContain("prepared; execution not implied");
    insp.handleInput("\x1b[B");
    insp.handleInput("\r");
    expect(text()).toContain("Execution result");
    expect(text()).toContain("echo:hi");
    insp.handleInput("\x1b[B");
    insp.handleInput("\r");
    expect(text()).toContain("Result for model");
    expect(text()).toContain("echo:hi");
    insp.handleInput("\x1b[B");
    insp.handleInput("\r");
    expect(text()).toContain("data: [DONE]");
    insp.handleInput("\x1b[B");
    insp.handleInput("\x1b[B");
    insp.handleInput("\r");
    expect(text()).toContain("用户想读内容");

    // 短窗口必须给选中目标和实际操作留位置,不能由固定统计挤出屏幕。
    for (const [width, height] of [
      [60, 12],
      [20, 8],
    ]) {
      const small = build(log, provider, height);
      small.insp.showRequest(1, 3);
      small.insp.handleInput("\r");
      const lines = small.insp.render(width as number);
      const screen = lines.map(stripAnsi).join("\n").replace(/\s+/g, " ");
      expect(lines.length).toBeLessThanOrEqual(height as number);
      expect(screen).toContain("Request #1");
      expect(screen).toContain("Selected");
      expect(screen).toContain("Enter collapse");
      expect(screen).toContain("Esc back");
      expect(screen).toContain("[−] 1. system");
    }

    // 重载不附带 Recording;旧请求不能借后来同名工具的描述与 schema。
    log.append({ type: "user/message", at: "t", text: "next task" });
    await runTurn({
      log,
      provider: scripted([{ text: "new result", toolCalls: [], stopReason: "end" }]),
      tools: [
        defineTool({
          name: "echo",
          description: "replacement description",
          parameters: Type.Object({ replacement: Type.Boolean() }),
          async execute() {
            return textResult("unused");
          },
        }),
      ],
    });
    const directory = mkdtempSync(join(tmpdir(), "clarook-inspector-history-"));
    try {
      const file = join(directory, "session.jsonl");
      writeFileSync(file, `${log.events.map((event) => JSON.stringify(event)).join("\n")}\n`);
      const loaded = EventLog.load(file);
      const restored = build(loaded, provider, 40, []);
      restored.insp.showRequest(1, 4);
      expect(restored.text()).toContain("回显文本");
      expect(restored.text()).toContain('"text": {');
      expect(restored.text()).not.toContain("replacement");
      restored.insp.showRequest(1, 6);
      expect(restored.text()).toContain("Model arguments");
      expect(restored.text()).toContain("Prepared arguments");
      expect(restored.text()).toContain("execution not implied");
      restored.insp.showRequest(3, 4);
      expect(restored.text()).toContain("replacement description");
      expect(restored.text()).toContain('"replacement": {');

      // 无附件重载必须复现实际清理输入,不能把 B 的新块或旧请求一起重写。
      const thinkingLog = new EventLog();
      thinkingLog.append({ type: "session/start", at: "t", model: "m", system: "S" });
      const adapter = anthropic({ apiKey: "", model: "m", promptCache: false });
      const inputs: Parameters<Provider["complete"]>[0]["messages"][] = [];
      const thinkingProvider: Provider = {
        model: "m",
        async complete({ messages }) {
          inputs.push(structuredClone(messages));
          const signature = `sig-${inputs.length}`;
          return {
            text: `answer-${inputs.length}`,
            toolCalls: [],
            stopReason: "end",
            opaque: {
              kind: "anthropic-thinking",
              model: "m",
              blocks: [
                { type: "thinking", thinking: "saved reasoning", signature },
                { type: "redacted_thinking", data: `redacted-${inputs.length}` },
              ],
            },
          };
        },
      };
      const changedEcho = { ...echo, description: "changed description" };
      for (const [i, tools] of [[echo], [echo], [changedEcho], [changedEcho]].entries()) {
        thinkingLog.append({ type: "user/message", at: "t", text: `prompt-${i + 1}` });
        await runTurn({ log: thinkingLog, provider: thinkingProvider, tools });
      }
      const thinkingFile = join(directory, "thinking.jsonl");
      writeFileSync(
        thinkingFile,
        `${thinkingLog.events.map((event) => JSON.stringify(event)).join("\n")}\n`,
      );
      const thinkingEvents = EventLog.load(thinkingFile).events;
      const thinkingInspector = new RequestInspector({
        events: () => thinkingEvents,
        providerFor: () => adapter,
        tools: () => [],
        rows: () => 40,
        onClose() {},
        requestRender() {},
      });
      for (const record of thinkingInspector.records()) {
        expect(requestMessages(thinkingEvents, record.index)).toEqual(inputs[record.n - 1]);
        const sent = stripAnsi(thinkingInspector.sectionLines(record, 3).join("\n"));
        const wire = stripAnsi(thinkingInspector.sectionLines(record, 5).join("\n"));
        expect(sent).toContain("reconstructed from recorded events");
        expect(wire).toContain("Reconstructed preview");
        if (record.n === 2) {
          expect(sent).toContain("sig-1");
          expect(wire).toContain("sig-1");
        } else {
          expect(sent).not.toContain("sig-1");
          expect(wire).not.toContain("sig-1");
        }
        if (record.n >= 3) {
          expect(sent).not.toContain("sig-2");
          expect(wire).not.toContain("sig-2");
        }
        if (record.n === 4) {
          expect(sent).toContain("sig-3");
          expect(wire).toContain("sig-3");
          expect(wire).toContain("redacted-3");
        }
      }
      // 捕获输入与 HTTP 是旧行为证据,其优先级高于当前重建规则。
      const records = thinkingInspector.records();
      const captured = new RequestInspector({
        events: () => thinkingEvents,
        sessions: () => [
          {
            name: "main",
            events: thinkingEvents,
            recordingFor: () => ({
              bodies: ['{"historical":"captured-dirty"}'],
              attempts: [],
            }),
          },
        ],
        providerFor: () => adapter,
        tools: () => [],
        rows: () => 40,
        onClose() {},
        requestRender() {},
      });
      const latest = records[3];
      if (!latest) throw new Error("Expected stable tool request");
      expect(stripAnsi(captured.sectionLines(latest, 5).join("\n"))).toContain("captured-dirty");

      // 摘要插入后才返回的调用,原输出仍按固定请求及文件身份读取。
      const attachedFile = join(directory, "interleaved.jsonl");
      const attached = new EventLog(attachedFile);
      try {
        const store = attached.recording;
        if (!store) throw new Error("缺少附件记录器");
        const output = store.open("ordinary original output");
        output.write("ordinary original bytes");
        const ordinary = attached.append({
          type: "request",
          at: "t",
          model: "fake",
          reason: "turn",
          messages: 1,
          tools: ["echo"],
          estimatedTokens: 1,
        });
        const summary = attached.append({
          type: "request",
          at: "t",
          model: "fake",
          reason: "compaction",
          messages: 1,
          tools: [],
          estimatedTokens: 1,
        });
        const call = attached.append({
          type: "assistant/message",
          at: "t",
          request: ordinary,
          text: "",
          toolCalls: [{ id: "same", name: "echo", args: {} }],
          stopReason: "tool",
        });
        const prepared = attached.append({
          type: "tool/arguments",
          at: "t",
          callEvent: call,
          callId: "same",
          name: "echo",
          args: {},
        });
        attached.append({
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "tool/output",
          payload: { callId: "same", output: { ...output.ref, bytes: output.bytes } },
        });
        expect(
          readRequestRecording(attachedFile, attached.events, summary, "received", store)
            ?.outputs ?? [],
        ).toEqual([]);
        attached.append({
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "tool/start",
          payload: { callId: "same", name: "echo", argumentsEvent: prepared },
        });
        const running = readRequestRecording(
          attachedFile,
          attached.events,
          ordinary,
          "received",
          store,
        );
        expect(running?.outputs?.[0]?.name).toBe("echo");
        expect(running?.outputs?.[0]?.body?.read()).toBe("ordinary original bytes");
        expect(
          readRequestRecording(attachedFile, attached.events, summary, "received", store)
            ?.outputs ?? [],
        ).toEqual([]);
        const execution = attached.append({
          type: "tool/executed",
          at: "t",
          callEvent: call,
          callId: "same",
          name: "echo",
          content: "ordinary model text",
          isError: false,
          durationMs: 1,
          output: { ...output.ref, bytes: output.bytes },
        });
        attached.append({
          type: "tool/result",
          at: "t",
          callId: "same",
          name: "echo",
          content: "ordinary model text",
          isError: false,
          executionEvent: execution,
        });
        const ordinaryEvent = attached.events[ordinary];
        if (ordinaryEvent?.type !== "request") throw new Error("缺少原请求");
        const independent = attached.append(ordinaryEvent);
        const secondOutput = store.open("independent original output");
        secondOutput.write("independent original bytes");
        const secondCall = attached.append({
          type: "assistant/message",
          at: "t",
          text: "",
          toolCalls: [{ id: "same", name: "echo", args: {} }],
          stopReason: "tool",
        });
        attached.append({
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "tool/output",
          payload: { callId: "same", output: { ...secondOutput.ref, bytes: secondOutput.bytes } },
        });
        attached.append({
          type: "tool/executed",
          at: "t",
          callEvent: secondCall,
          callId: "same",
          name: "echo",
          content: "independent model text",
          isError: false,
          durationMs: 1,
          output: { ...secondOutput.ref, bytes: secondOutput.bytes },
        });
        await attached.checkpoint();
        const restoredEvents = EventLog.load(attachedFile).events;
        expect(readRequestRecording(attachedFile, restoredEvents, ordinary)?.outputs).toEqual([
          expect.objectContaining({
            original: "ordinary original bytes",
            state: "model result recorded",
          }),
        ]);
        expect(readRequestRecording(attachedFile, restoredEvents, summary)?.outputs ?? []).toEqual(
          [],
        );
        expect(readRequestRecording(attachedFile, restoredEvents, independent)?.outputs).toEqual([
          expect.objectContaining({
            original: "independent original bytes",
            state: "execution recorded; model result pending",
          }),
        ]);
      } finally {
        attached.recording?.dispose();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("按键:方向切分区、[ ] 切请求、滚动有位置提示、Esc 逐级返回并关闭", async () => {
    const { log, provider } = await session();
    const { insp, text, closed } = build(log, provider, 12);
    insp.handleInput("\x1b[H");
    insp.handleInput("\r");
    insp.handleInput("\x1b[C"); // →
    expect(text()).toContain("[2 decisions]");
    insp.handleInput("]");
    expect(text()).toContain("Request #2");
    insp.handleInput("5");
    // 位置提示在页脚提示语之后;100 列下会被截断,用宽终端看它
    const before = text(160);
    expect(before).toMatch(/lines 1-\d+ of \d+/);
    insp.handleInput("\x1b[B"); // ↓
    expect(text(160)).toMatch(/lines 2-\d+ of \d+/);
    insp.handleInput("\x1b[F");
    expect(text(160)).not.toMatch(/lines 2-/);
    insp.handleInput("\x1b");
    expect(insp.isDetail).toBe(false);
    insp.handleInput("\x1b");
    expect(closed()).toBe(1);
  });

  it("第 7 分区 写入:本次请求之后追加的事件原样 JSON", async () => {
    const { log, provider } = await session();
    const { insp, text } = build(log, provider, 60);
    insp.handleInput("\x1b[H");
    insp.handleInput("\r");
    insp.handleInput("7");
    const doc = text();
    expect(doc).toContain("[7 written]");
    expect(doc).toContain("request/usage");
    expect(doc).toContain("assistant/message");
    expect(doc).toContain('"callId": "c1"');
    expect(doc).toContain("model-visible");
    expect(doc).not.toContain('"text": "完成"'); // 那是下一次请求的写入
    insp.handleInput("\x1b[6~");
    expect(text()).toContain("tool/result");
    expect(text()).not.toContain('"text": "完成"');
  });

  it("事件视图(Tab):内核维护的全部事件,逐条大小与可见性;Enter 看原样 JSON", async () => {
    const { log, provider } = await session();
    const { insp, text } = build(log, provider, 30);
    insp.handleInput("\t");
    let doc = text();
    expect(insp.currentMode).toBe("events");
    expect(doc).toContain("Events");
    expect(doc).toContain(`${log.events.length} events`);
    expect(doc).toContain("#0   ");
    expect(doc).toContain("session/start");
    expect(doc).toContain("request");
    // 右列:模型眼里的状态;request 行前空一行,一句人读的话
    expect(doc).toContain("kernel");
    expect(doc).toContain("sent");
    expect(doc).toMatch(/→ .+ · \d+ msgs · ≈/);
    expect(doc).toContain("[1 all]");
    // 筛选:3 kernel 只留 request 之类
    insp.handleInput("3");
    doc = text();
    expect(doc).not.toContain("session/start");
    expect(doc).toContain("request");
    insp.handleInput("1");
    insp.handleInput("\x1b[H");
    insp.handleInput("\r");
    doc = text();
    expect(insp.currentMode).toBe("event");
    expect(doc).toContain("Event #0");
    expect(doc).toContain("[1 view]");
    expect(doc).toContain("system prompt");
    insp.handleInput("2");
    doc = text();
    expect(doc).toContain('"type": "session/start"');
    expect(doc).toContain('"text": "你是助手"');
    insp.handleInput("3");
    expect(text()).toContain("position");
    insp.handleInput("1");
    insp.handleInput("]");
    expect(text()).toContain("Event #1");
    insp.handleInput("\x1b");
    expect(insp.currentMode).toBe("events");
    insp.handleInput("\t"); // 事件视图 → 压缩对照 → 请求视图
    expect(insp.currentMode).toBe("compactions");
    insp.handleInput("\t");
    expect(insp.currentMode).toBe("composition"); // 第四视图:组装
    insp.handleInput("	");
    expect(insp.currentMode).toBe("list");
  });

  it("摘要和普通返回按原请求归属,发送输入同源,已知用量不覆盖失败", () => {
    const events: AgentEvent[] = [
      {
        type: "session/start",
        at: "t",
        model: "fake",
        system: [{ id: "original", name: "Original", text: "S", enabled: true }],
      },
      { type: "user/message", at: "t", text: "U1" },
      { type: "assistant/message", at: "t", text: "A1", toolCalls: [], stopReason: "end" },
      { type: "user/message", at: "t", text: "U2" },
      {
        type: "context/edit",
        at: "t",
        target: 0,
        field: "system",
        value: [{ id: "later", name: "Later", text: "S", enabled: true }],
      },
      { type: "tools/snapshot", at: "t", tools: defs },
      {
        type: "request",
        at: "t",
        model: "fake",
        messages: 4,
        tools: [],
        estimatedTokens: 10,
        reason: "compaction",
        body: { prefixEvents: 3, tail: [{ role: "user", content: "请压缩以上对话" }] },
      },
      {
        type: "request",
        at: "t",
        model: "fake",
        messages: 1,
        tools: [],
        estimatedTokens: 10,
        reason: "compaction",
        body: { prefixEvents: 0, tail: [{ role: "user", content: "prefix" }] },
      },
      // 第一份返回故意晚到,必须按引用归属,不能偷配最近请求。
      {
        type: "request/usage",
        at: "t",
        request: 6,
        model: "fake",
        usage: { inputTokens: 90, outputTokens: 9 },
      },
      {
        type: "request/usage",
        at: "t",
        request: 7,
        model: "fake",
        usage: { inputTokens: 20, outputTokens: 2 },
      },
      {
        type: "compaction",
        at: "t",
        summary: "摘要",
        usage: { inputTokens: 110, outputTokens: 11 },
        coversFrom: 2,
        coversUpTo: 3,
        strategy: "llmSummarize(structuredFull, replay)",
      },
    ];
    const log = new EventLog();
    for (const e of events) log.append(e);
    const { insp, text } = build(log, scripted([]));
    const first = insp.records()[0];
    if (!first) throw new Error("missing request");
    expect(first.usage?.usage?.inputTokens).toBe(90);
    expect(insp.records()[1]?.usage?.usage?.inputTokens).toBe(20);
    const summary = insp.sectionLines(first, 1).map(stripAnsi).join("\n");
    expect(summary).toContain("90 tok (900% of estimate)");
    expect(summary).toContain("operation total");
    expect(summary).toContain("110 in · 11 out");
    const received = receivedBlocks(first)
      .flatMap((block) => [block.title, ...block.lines()])
      .map(stripAnsi)
      .join("\n");
    expect(received).toContain("Compaction operation total");
    expect(received).toContain('"inputTokens": 90');
    const historical = insp.sectionLines(first, 3).map(stripAnsi).join("\n");
    expect(historical).toContain("Original [original]");
    expect(historical).not.toContain("Later [later]");
    insp.showRequest(1, 3);
    const doc = text();
    expect(doc).toContain("请压缩以上对话");
    expect(doc).toContain("A1");
    expect(doc).not.toContain("U2"); // 前缀只到第 3 条事件
    insp.handleInput("5");
    expect(text()).toContain("请压缩以上对话");
    insp.handleInput("4");
    expect(text()).toContain("No tools were sent");
    expect(text()).not.toContain("回显文本");
    insp.handleInput("1");
    expect(text()).toContain("strategy");
    expect(text()).toContain("llmSummarize(structuredFull, replay)");
    log.append({
      type: "request",
      at: "t",
      model: "fake",
      messages: 2,
      tools: ["echo"],
      estimatedTokens: 10,
      reason: "compaction",
    });
    insp.showRequest(3, 4);
    expect(text()).toContain("Historical tool definitions are unavailable");
    expect(text()).not.toContain("回显文本");
    insp.handleInput("5");
    expect(text()).toContain("Cannot reconstruct");

    const ordinaryRequest: Extract<AgentEvent, { type: "request" }> = {
      type: "request",
      at: "t",
      model: "fake",
      messages: 2,
      tools: [],
      estimatedTokens: 10,
      reason: "turn",
    };
    const a = log.events.length;
    log.append(ordinaryRequest);
    const b = log.events.length;
    log.append(ordinaryRequest);
    const interleavedSummary = log.events.length;
    log.append({ ...ordinaryRequest, reason: "compaction" });
    log.append({
      type: "assistant/message",
      at: "t",
      request: interleavedSummary,
      text: "Invalid summary response reference",
      toolCalls: [],
      stopReason: "end",
    });
    log.append({
      type: "assistant/message",
      at: "t",
      request: a,
      text: "A returned after B started",
      toolCalls: [{ id: "rejected", name: "echo", args: {} }],
      stopReason: "end",
      usage: { inputTokens: 999, outputTokens: 999 },
    });
    log.append({
      type: "tool/result",
      at: "t",
      callId: "rejected",
      name: "echo",
      content: "Invalid arguments",
      isError: true,
    });
    const awaitingReceipt = insp.records().find((rec) => rec.index === a);
    if (!awaitingReceipt) throw new Error("缺少请求A");
    expect(requestUsage(awaitingReceipt)).toBeUndefined();
    log.append({
      type: "request/usage",
      at: "t",
      request: a,
      model: "fake",
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50 },
    });
    log.append({
      type: "request/usage",
      at: "t",
      request: a,
      model: "fake",
      usage: { inputTokens: 888, outputTokens: 888 },
    });
    log.append({ type: "request/usage", at: "t", request: b, model: "fake" });
    log.append({
      type: "assistant/message",
      at: "t",
      request: a + 3,
      text: "Invalid reference must not claim B",
      toolCalls: [],
      stopReason: "end",
    });
    log.append({
      type: "assistant/message",
      at: "t",
      request: b,
      text: "B omitted usage",
      toolCalls: [],
      stopReason: "end",
      usage: { inputTokens: 777, outputTokens: 777 },
    });
    const failure = log.events.length;
    log.append(ordinaryRequest);
    log.append({
      type: "request/usage",
      at: "t",
      request: failure,
      model: "fake",
      usage: { inputTokens: 200, outputTokens: 20 },
    });
    log.append({
      type: "request/error",
      at: "t",
      error: "Provider blocked response",
      kind: "unknown",
    });
    const ordinaryA = insp.records().find((rec) => rec.index === a);
    const ordinaryB = insp.records().find((rec) => rec.index === b);
    const failed = insp.records().find((rec) => rec.index === failure);
    if (!ordinaryA || !ordinaryB || !failed) throw new Error("缺少普通请求记录");
    expect(ordinaryA.response?.text).toBe("A returned after B started");
    expect(ordinaryB.response?.text).toBe("B omitted usage");
    expect(ordinaryA.results.map((result) => result.content)).toEqual(["Invalid arguments"]);
    expect(
      insp.records().find((rec) => rec.index === interleavedSummary)?.response,
    ).toBeUndefined();
    expect(insp.records().find((rec) => rec.index === interleavedSummary)?.results).toEqual([]);
    expect(requestUsage(ordinaryA)?.inputTokens).toBe(100);
    expect(requestUsage(ordinaryB)).toBeUndefined();
    expect(eventSummary(log.events, a).text).toContain("cache 50%");
    expect(
      receivedBlocks(ordinaryA)
        .find((block) => block.id === "usage")
        ?.lines()
        .join("\n"),
    ).toContain('"inputTokens": 100');
    expect(receivedBlocks(ordinaryB).some((block) => block.id === "usage-missing")).toBe(true);
    expect(receivedBlocks(failed).map((block) => block.id)).toEqual(
      expect.arrayContaining(["error", "usage"]),
    );
    const rows = analyze(log.events).rows.filter((row) =>
      [ordinaryA.n, ordinaryB.n, failed.n].includes(row.n),
    );
    expect(rows.map((row) => row.inTok)).toEqual([100, undefined, 200]);
    expect(rows[2]?.error).toBe("unknown");
    insp.reset();
    expect(text(110)).toContain("Provider blocked response");
    expect(text(60)).toContain("Provider blocked response");
    expect(
      text(60)
        .split("\n")
        .find((line) => line.includes("Provider blocked response")),
    ).not.toContain("returned");
    const compactions = collectCompactions(log.events).length;
    const branchRequest = log.append({
      ...ordinaryRequest,
      reason: "branch-summary",
      body: { prefixEvents: 0, tail: [{ role: "user", content: "LEFT_BRANCH_INPUT" }] },
    });
    log.append({
      type: "request/usage",
      at: "t",
      request: branchRequest,
      model: "fake",
      usage: { inputTokens: 33, outputTokens: 7 },
    });
    log.append({
      type: "context/branch",
      at: "t",
      target: 1,
      request: branchRequest,
      summary: "LEFT_BRANCH_FINDING",
      source: { position: 3 },
    });
    const branch = insp.records().find((record) => record.index === branchRequest);
    if (!branch) throw new Error("missing branch request");
    expect(branch.response).toBeUndefined();
    expect(branch.compaction).toBeUndefined();
    expect(branch.ended).toBe("branch summary applied");
    expect(requestUsage(branch)?.inputTokens).toBe(33);
    expect(collectCompactions(log.events)).toHaveLength(compactions);
    expect(
      receivedBlocks(branch)
        .find((block) => block.id === "branch-summary")
        ?.lines()
        .join("\n"),
    ).toContain("LEFT_BRANCH_FINDING");
    insp.showRequest(branch.n, 1);
    expect(text()).toContain("branch summary request");
    expect(text()).toContain("branch summary applied");
    insp.showRequest(branch.n, 3);
    expect(text()).toContain("LEFT_BRANCH_INPUT");
    expect(text()).not.toContain("U2");
    insp.reset();
    expect(text()).toContain("branch summary");
    expect(text()).not.toContain("in progress");
  });

  it("原生窗口无需Recording也能重建完整线路,未知占用不当作零,原生请求不套文字摘要参数", () => {
    const baseUrl = "http://unused";
    const native: NativeWindow = {
      protocol: "openai-responses",
      provider: "fixture",
      endpoint: createHash("sha256").update(baseUrl).digest("hex"),
      model: "fixture",
      output: [
        { type: "message", role: "user", content: "retained original" },
        { type: "compaction", encrypted_content: "opaque", extra: "unknown field kept" },
      ],
    };
    const log = new EventLog();
    const at = "2026-11-11T00:00:00Z";
    for (const event of [
      { type: "session/start", at, model: "fixture", system: "Current rules" },
      { type: "user/message", at, text: "old task" },
      {
        type: "request",
        at,
        model: "fixture",
        messages: 2,
        tools: [],
        estimatedTokens: 5,
        reason: "compaction",
        operation: "compact",
      },
      { type: "compaction", at, native, coversFrom: 1, coversUpTo: 2, strategy: "native" },
      { type: "user/message", at, text: "new task" },
      {
        type: "request",
        at,
        model: "fixture",
        messages: 2,
        tools: [],
        estimatedTokens: null,
        threshold: 5000,
        reason: "turn",
      },
    ] satisfies AgentEvent[])
      log.append(event);
    const provider = openaiResponses({
      apiKey: "fixture",
      baseUrl,
      providerName: "fixture",
      model: "fixture",
    });
    const { insp, text } = build(log, provider, 30, []);
    const records = collectRequests(log.events);
    const first = records[0],
      second = records[1];
    if (!first || !second) throw new Error("应有两次请求");
    const compactWire = stripAnsi(insp.sectionLines(first, 5).join("\n"));
    expect(compactWire).toContain("old task");
    expect(compactWire).not.toContain('"stream"');
    const continuedWire = stripAnsi(insp.sectionLines(second, 5).join("\n"));
    expect(continuedWire).toContain("retained original");
    expect(continuedWire).toContain("unknown field kept");
    expect(continuedWire).toContain("new task");
    expect(continuedWire).not.toContain("old task");
    expect(stripAnsi(insp.sectionLines(second, 1).join("\n"))).toContain(
      "native context size unknown",
    );
    expect(stripAnsi(insp.sectionLines(second, 2).join("\n"))).not.toContain("below threshold");
    insp.showRequest(2, 3);
    expect(text()).toContain("Native window");
    insp.handleInput("\r");
    expect(text()).toContain("full canonical input");
    const replacement = collectCompactions(log.events)[0];
    if (!replacement) throw new Error("应有原生替换记录");
    expect(stripAnsi(compactionLines(log.events, replacement, 3).join("\n"))).toContain(
      "unknown field kept",
    );
  });

  it("未调用定义:声明减调用;token 按携带它的请求逐次相加,缓存按各请求报告的比例拆;载入后才出现的只算之后;MCP 行给服务器的设置", () => {
    const def = (name: string, description: string): ToolDef => ({
      name,
      description,
      parameters: { type: "object", properties: {} } as ToolDef["parameters"],
    });
    const [read, bash, edit] = [def("read", "Read."), def("bash", "Run."), def("edit", "Edit.")];
    const editLonger = def("edit", "Edit a file; the description changed mid-session.");
    const search = def("mcp__docs__search", "Search the docs.");
    const T = (d: ToolDef) => toolDefinitionTokens([d]);
    const at = "2026-12-15T00:00:00.000Z";
    const request = (tools: ToolDef[]): AgentEvent => ({
      type: "request",
      at,
      model: "m",
      messages: 1,
      tools: tools.map((t) => t.name),
      estimatedTokens: 1000,
      reason: "turn",
    });
    const reply = (calls: { id: string; name: string; args: unknown }[]): AgentEvent => ({
      type: "assistant/message",
      at,
      text: "",
      toolCalls: calls,
      stopReason: calls.length ? "tool" : "end",
    });
    const skills =
      "# Skills\nUse a skill.\n- alpha: A.  Two spaces in the description.  /s/alpha/SKILL.md\n- beta: B  /s/beta/SKILL.md";
    const events: AgentEvent[] = [
      {
        type: "session/start",
        at,
        model: "m",
        system: [{ id: "skills", name: "Skills", text: skills, enabled: true }],
      },
      { type: "session/directory", at, cwd: "/s/project", environment: "" },
      { type: "tools/snapshot", at, tools: [read, bash, edit] },
      request([read, bash, edit]), // 3
      {
        type: "request/usage",
        at,
        request: 3,
        model: "m",
        usage: { inputTokens: 1000, outputTokens: 1, cacheReadTokens: 0 },
      },
      // 相对路径按会话目录解析:../alpha/SKILL.md 是 alpha;项目里另一个 SKILL.md 不算任何技能。
      reply([
        { id: "r1", name: "read", args: { path: "../alpha/SKILL.md" } },
        { id: "r2", name: "read", args: { path: "SKILL.md" } },
      ]), // 5
      request([read, bash, edit]), // 6
      {
        type: "request/usage",
        at,
        request: 6,
        model: "m",
        usage: { inputTokens: 1000, outputTokens: 1, cacheReadTokens: 1000 },
      },
      reply([{ id: "c1", name: "codemode", args: {} }]), // 8
      // 脚本里调用的 bash 也算调用过。
      {
        type: "tool/call",
        at,
        call: { id: "b1", name: "bash", args: {} },
        parent: { callEvent: 8, callId: "c1" },
      },
      // tool_search 载入 MCP 工具;同时 edit 的描述变了。
      { type: "tools/snapshot", at, tools: [read, bash, editLonger, search] },
      request([read, bash, editLonger, search]), // 11:没有用量
      reply([]),
    ];
    const report = unusedDefinitions(events, {
      priceFor: () => ({ input: 3, output: 0, cacheRead: 0.3 }),
      tools: [{ name: search.name, namespace: { name: "docs" } }],
    });
    expect(new Set(report.rows.map((row) => row.name))).toEqual(
      new Set(["edit", "mcp__docs__search", "beta"]),
    );
    const editRow = report.rows.find((row) => row.name === "edit");
    expect(editRow).toMatchObject({
      kind: "built-in",
      requests: 3,
      tokens: 2 * T(edit) + T(editLonger),
      fresh: T(edit),
      cached: T(edit),
      unreported: T(editLonger),
      setting: "tools.disable [edit]",
    });
    expect(editRow?.cost).toBeCloseTo((T(edit) * 3 + T(edit) * 0.3) / 1e6, 12);
    const mcp = report.rows.find((row) => row.name === "mcp__docs__search");
    expect(mcp).toMatchObject({
      kind: "mcp",
      requests: 1,
      tokens: T(search),
      unreported: T(search),
    });
    expect(mcp?.setting).toContain('mcp.servers.docs.toolExposure {"search": "hidden"}');
    expect(report.rows.find((row) => row.name === "beta")).toMatchObject({
      kind: "skill",
      requests: 3,
      setting: expect.stringContaining("prompt.skills.include"),
    });
    expect(report).toMatchObject({ requests: 3, unreportedRequests: 1, declared: 6 });
    // 排序按累计 token。
    const totals = report.rows.map((row) => row.tokens);
    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });

  it("没有请求时给出提示而不崩", () => {
    const log = new EventLog();
    const { text } = build(log, scripted([]));
    expect(text()).toContain("No requests yet. Send a message first.");
  });

  it("provider 未实现 wire 时线路分区如实说明", async () => {
    const { log } = await session();
    const bare: Provider = {
      model: "fake",
      async complete() {
        throw new Error("x");
      },
    };
    const { insp, text } = build(log, bare);
    insp.handleInput("\r");
    insp.handleInput("5");
    expect(text()).toContain("This provider has no wire()");
    // 旧日志没有完整声明,即使当前仍有同名工具也不能冒充历史。
    const legacy = new EventLog();
    for (const event of log.events) if (event.type !== "tools/snapshot") legacy.append(event);
    const missing = build(legacy, scripted([]), 30);
    missing.insp.handleInput("\r");
    missing.insp.handleInput("4");
    expect(missing.text()).toContain("Historical tool definitions are unavailable");
    expect(missing.text()).toContain("Recorded tool names: echo");
    expect(missing.text()).not.toContain("回显文本");
    expect(missing.text()).not.toContain("No tools were sent");
    missing.insp.handleInput("5");
    expect(missing.text()).not.toContain('"stream": true');
    expect(missing.text()).toContain("Cannot reconstruct");

    // 请求尚未返回时,旁路记录会变化而事件数不变;不能让缓存一直显示未捕获。
    const requestEnd = legacy.events.findIndex((event) => event.type === "request") + 1;
    expect(requestEnd).toBeGreaterThan(0);
    const events = legacy.events.slice(0, requestEnd);
    const trace: RequestRecording = { bodies: [], attempts: [] };
    const live = new RequestInspector({
      events: () => events,
      sessions: () => [{ name: "main", events, recordingFor: () => trace }],
      providerFor: () => undefined,
      tools: () => [],
      rows: () => 30,
      onClose: () => {},
      requestRender: () => {},
    });
    live.showRequest(1, 5);
    const render = () => live.render(100).map(stripAnsi).join("\n");
    expect(render()).toContain("Cannot reconstruct");
    trace.bodies.push('{"model":"historical","tools":[{"name":"echo"}]}');
    expect(render()).toContain('"model": "historical"');
    expect(render()).not.toContain("Cannot reconstruct");
    live.handleInput("6");
    expect(render()).toContain("No HTTP response captured");
    trace.attempts?.push({ n: 1, state: "unfinished", response: "data: live-chunk" });
    expect(render()).toContain("data: live-chunk");
    // 翻页后正文块的标题已经滚出视口,固定头仍需说明 Enter 操作谁。
    const attempt = trace.attempts?.[0];
    if (!attempt) throw new Error("missing attempt");
    attempt.response = Array.from({ length: 100 }, (_, i) => `data: chunk-${i}`).join("\n");
    live.handleInput("\r");
    render();
    live.handleInput("\x1b[6~");
    const page = live.render(60).map(stripAnsi).join("\n");
    expect(page).toContain("Selected · HTTP attempt 1");
    expect(page).not.toContain("data: chunk-0\n");
    // 调用、结果与原文在当前 HTTP 块之前加入,选择仍指向正在阅读的块。
    events.push({
      type: "assistant/message",
      at: "t",
      text: "checking",
      stopReason: "tool",
      toolCalls: [{ id: "waiting", name: "echo", args: { text: "waiting" } }],
    });
    trace.outputs = [
      {
        callId: "waiting",
        name: "echo",
        original: "partial output",
        state: "unfinished",
        source: "original output",
      },
    ];
    expect(render()).toContain("Selected · HTTP attempt 1");
    expect(render()).toContain("Enter collapse");
    events.push({
      type: "tool/result",
      at: "t",
      callId: "waiting",
      name: "echo",
      content: "External outcome unknown",
      isError: true,
      outcome: "unknown",
    });
    const expectedEvents = JSON.stringify(events);
    const expectedMessages = JSON.stringify(deriveMessages(events));
    expect(render()).toContain("Selected · HTTP attempt 1");
    expect(render()).toContain("Enter collapse");
    live.handleInput("\x1b[5~");
    render();
    live.handleInput("\x1b[6~");
    render();
    live.handleInput("\r"); // 仍折叠 HTTP 正文,不误折叠新加入的结果。
    expect(render()).not.toContain("data: chunk-99");
    expect(JSON.stringify(events)).toBe(expectedEvents);
    expect(JSON.stringify(deriveMessages(events))).toBe(expectedMessages);
    // 发送页只从事件重建,不读录制。
    live.handleInput("3");
    expect(live.render(60).map(stripAnsi).join("\n")).toContain("reconstructed from events");

    // 历史工具同名也可能改了定义;只比较实录,不借当前工具集猜测。
    const records = build(log, bare).insp.records();
    let capturePrevious = false;
    const recorded = new RequestInspector({
      events: () => log.events,
      providerFor: () => undefined,
      sessions: () => [
        {
          name: "main",
          events: log.events,
          recordingFor: (i, section) => {
            const rec = records.find((r) => r.index === i);
            return rec
              ? {
                  bodies:
                    section === "wire" && rec.n === 2
                      ? ['{"tools":[{"name":"echo","description":"captured HTTP definition"}]}']
                      : section === "wire" && capturePrevious
                        ? ['{"tools":[{"description":"captured HTTP definition","name":"echo"}]}']
                        : [],
                }
              : undefined;
          },
        },
      ],
      tools: () => [],
      rows: () => 40,
      onClose() {},
      requestRender() {},
    });
    recorded.showRequest(2, 3);
    const compared = recorded.render(100).map(stripAnsi).join("\n");
    expect(compared).toContain("prefix kept · cache not reported");
    expect(compared).toContain("Tool definitions: unchanged");
    expect(compared).toContain("Same message text prefix");
    expect(compared).toContain("Added since previous input");
    expect(compared).toContain("Cache hit: not reported");
    expect(compared).toContain("HTTP bytes: unknown");
    capturePrevious = true;
    const byteComparison = recorded.render(100).map(stripAnsi).join("\n");
    expect(byteComparison).toContain("HTTP bytes: changed · JSON structure: unchanged");
    capturePrevious = false;
    recorded.showRequest(2, 4);
    expect(recorded.render(100).map(stripAnsi).join("\n")).toContain("captured HTTP definition");
    recorded.showRequest(2, 5);
    const capturedBody = recorded.render(100).map(stripAnsi).join("\n");
    expect(capturedBody).toContain("captured HTTP definition");
    expect(capturedBody).not.toContain("Reconstructed preview");
    log.append({
      type: "context/edit",
      at: "t",
      target: 1,
      field: "content",
      value: "changed question",
    });
    log.append({
      type: "request",
      at: "t",
      model: "fake",
      messages: 5,
      tools: [],
      estimatedTokens: 50,
      reason: "turn",
    });
    recorded.showRequest(3, 3);
    const edited = recorded.render(100).map(stripAnsi).join("\n");
    expect(edited).toContain("prefix changed at message 2 (context edit)");
    expect(edited).toContain("Changed tail from here");
    expect(edited).not.toContain("Added since previous input");
    expect(edited).toContain("context/edit");
  });
});

describe("压缩对照", () => {
  const events: AgentEvent[] = [
    { type: "session/start", at: "t", model: "m", system: "S" },
    { type: "user/message", at: "t", text: "开始" },
    {
      type: "request",
      at: "t",
      model: "m",
      messages: 2,
      tools: [],
      estimatedTokens: 5,
      reason: "turn",
    },
    {
      type: "assistant/message",
      at: "t",
      text: "",
      toolCalls: [{ id: "c1", name: "bash", args: { command: "cat big" } }],
      stopReason: "tool",
    },
    {
      type: "tool/result",
      at: "t",
      callId: "c1",
      name: "bash",
      content: "x".repeat(4000),
      isError: false,
    },
    { type: "assistant/message", at: "t", text: "看完了", toolCalls: [], stopReason: "end" },
    { type: "user/message", at: "t", text: "继续" },
    {
      type: "compaction",
      at: "t",
      summary: "摘要:看过 big 文件。",
      coversFrom: 2,
      coversUpTo: 6,
      tokensBefore: 1200,
      usage: { inputTokens: 1100, outputTokens: 20 },
      latencyMs: 900,
      strategy: "llmSummarize(structuredFull, replay)",
    },
    {
      type: "tool/result",
      at: "t",
      callId: "c9",
      name: "read",
      content: "y".repeat(800),
      isError: false,
    },
    {
      type: "compaction",
      at: "t",
      cleared: [8],
      strategy: "clearToolResults(keepRecent=0, clearAtLeast=1)",
    },
  ];

  it("collectCompactions:覆盖的模型可见事件、token、摘要 token、清除条目", () => {
    const recs = collectCompactions(events).map((rec) => ({
      ...rec,
      ...compactionChanges(events, rec.index),
    }));
    expect(recs).toHaveLength(2);
    const [a, b] = recs;
    if (!a || !b) throw new Error("应有两条");
    expect(a.covered.map((source) => source.event)).toEqual([3, 4, 5]); // request(2) 只给人看,不算
    expect(a.coveredTokens).toBeGreaterThan(1000);
    expect(a.summaryTokens).toBeGreaterThan(0);
    expect(a.cleared).toEqual([]);
    expect(b.covered).toEqual([]);
    expect(b.cleared.map((source) => source.event)).toEqual([8]);
    expect(b.clearedTokens).toBe(200);

    // 同次 clear→summary 的左侧是整次操作前值,不冒充中间摘要请求的占位输入。
    const combined: AgentEvent[] = [...events.slice(0, 7), { ...a.event, cleared: [4] }];
    expect(
      contentText(
        compactionChanges(combined, 7).covered.find((source) => source.event === 4)?.message
          .content ?? "",
      ),
    ).toBe("x".repeat(4000));

    const modified: AgentEvent[] = [
      ...events.slice(0, 7),
      { type: "context/edit", at: "t", target: 4, field: "content", value: "EDITED_INPUT" },
      { type: "context/drop", at: "t", target: 5 },
      { ...a.event, summary: "FIRST_SUMMARY" },
      {
        type: "user/shell",
        at: "t",
        id: "s1",
        command: "echo shell",
        cwd: "/tmp",
        content: "SHELL_OUTPUT",
        excludeFromContext: false,
        isError: false,
        status: "completed",
      },
      {
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: [{ id: "missing", name: "read", args: { path: "pending" } }],
        stopReason: "tool",
      },
      {
        type: "tool/unresolved",
        at: "t",
        callEvent: 11,
        callId: "missing",
        name: "read",
        content: "UNKNOWN_RESULT",
      },
      { type: "user/message", at: "t", text: "DROPPED_NOTE" },
      { type: "context/drop", at: "t", target: 13 },
      {
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: [{ id: "c3", name: "read", args: { path: "c" } }],
        stopReason: "tool",
      },
      {
        type: "tool/result",
        at: "t",
        callId: "c3",
        name: "read",
        content: "RAW_RESULT",
        isError: false,
      },
      { type: "context/edit", at: "t", target: 16, field: "content", value: "EDITED_BEFORE_CLEAR" },
      { type: "compaction", at: "t", cleared: [16] },
      { type: "user/message", at: "t", text: "KEEP_TAIL" },
      { type: "compaction", at: "t", summary: "SECOND_SUMMARY", coversFrom: 2, coversUpTo: 19 },
    ];
    const readHistory = () =>
      collectCompactions(modified).map((rec) => ({
        ...rec,
        ...compactionChanges(modified, rec.index),
      }));
    const history = readHistory();
    const [first, clear, second] = history;
    if (!first || !clear || !second) throw new Error("应有编辑后摘要、清除与滚动摘要");
    expect(first.covered.map((source) => source.event)).toEqual([3, 4]);
    const before = compactionLines(modified, first, 2).map(stripAnsi).join("\n");
    expect(before).toContain("EDITED_INPUT");
    expect(before).not.toContain("x".repeat(100));
    expect(before).not.toContain("看完了");
    expect(compactionLines(modified, clear, 4).map(stripAnsi).join("\n")).toContain(
      "EDITED_BEFORE_CLEAR",
    );
    const repeated = compactionLines(modified, second, 2).map(stripAnsi).join("\n");
    for (const content of ["FIRST_SUMMARY", "SHELL_OUTPUT", "UNKNOWN_RESULT", CLEARED_PLACEHOLDER])
      expect(repeated).toContain(content);
    for (const absent of ["EDITED_INPUT", "DROPPED_NOTE", "RAW_RESULT", "EDITED_BEFORE_CLEAR"])
      expect(repeated).not.toContain(absent);
    modified.push({
      type: "context/edit",
      at: "t",
      target: 4,
      field: "content",
      value: "LATER_EDIT",
    });
    expect(readHistory()).toEqual(history);
  });

  it("列表行与四个分区:对照数字、原文全文、摘要、被清除的工具结果", () => {
    const [a, b] = collectCompactions(events);
    if (!a || !b) throw new Error("应有两条");
    const row = stripAnsi(compactionRow(events, a, true));
    expect(row).toContain("#1");
    expect(row).toContain("llmSummarize(structuredFull, replay)");
    expect(row).toContain("input (3 messages");
    expect(row).toContain("→ summary");
    const overview = compactionLines(events, a, 1).map(stripAnsi).join("\n");
    expect(overview).toContain("ratio");
    expect(overview).toContain("summary request");
    expect(overview).toContain("Raw originals remain in Events");
    const original = compactionLines(events, a, 2).map(stripAnsi).join("\n");
    expect(original).toContain("#4 tool:bash");
    expect(original).toContain("x".repeat(100));
    expect(original).toContain("看完了");
    expect(compactionLines(events, a, 3).map(stripAnsi).join("\n")).toContain(
      "摘要:看过 big 文件。",
    );
    expect(compactionLines(events, a, 4).map(stripAnsi).join("\n")).toContain(
      "cleared no tool results",
    );
    expect(compactionLines(events, b, 4).map(stripAnsi).join("\n")).toContain("#8 tool:read");
    expect(compactionLines(events, b, 2).map(stripAnsi).join("\n")).toContain(
      "has no summary (clear only)",
    );
    const control = "\u001b]52;c;dGVzdA==\u0007";
    const external: AgentEvent[] = [
      ...events.slice(0, 7),
      { type: "context/edit", at: "t", target: 4, field: "content", value: control },
      { ...a.event, summary: control },
    ];
    const record = collectCompactions(external)[0];
    if (!record) throw new Error("应有带原始控制字符的摘要");
    for (const section of [2, 3] as const) {
      const shown = compactionLines(external, record, section).join("\n");
      expect(shown).not.toContain(control);
      expect(shown).toContain("\\u001b]52;c;dGVzdA==\\u0007");
    }
    expect(external.at(-1)).toMatchObject({ summary: control });
  });

  it("检视器:Tab 两次进压缩对照,Enter 看详情,分区切换,Esc 返回", () => {
    const log = new EventLog();
    for (const e of events) log.append(e);
    const insp = new RequestInspector({
      events: () => log.events,
      providerFor: () => undefined,
      tools: () => [],
      rows: () => 30,
      onClose: () => {},
      requestRender: () => {},
    });
    insp.reset();
    insp.handleInput("\t");
    insp.handleInput("\t");
    expect(insp.currentMode).toBe("compactions");
    let doc = insp.render(120).map(stripAnsi).join("\n");
    expect(doc).toContain("Compactions");
    expect(doc).toContain("2 compactions");
    expect(doc).toContain("› #2");
    insp.handleInput("\x1b[H");
    insp.handleInput("\r");
    doc = insp.render(120).map(stripAnsi).join("\n");
    expect(insp.currentMode).toBe("compaction");
    expect(doc).toContain("Compaction #1");
    expect(doc).toContain("[1 compare]");
    insp.handleInput("2");
    expect(insp.render(120).map(stripAnsi).join("\n")).toContain(
      "Context before this compaction: 3 effective messages replaced",
    );
    insp.handleInput("\x1b[C");
    const replacement = insp.render(120).map(stripAnsi).join("\n");
    expect(replacement).toContain("[3 replacement]");
    expect(replacement).toContain("摘要:看过 big 文件。");
    insp.handleInput("\x1b");
    expect(insp.currentMode).toBe("compactions");
  });
});
