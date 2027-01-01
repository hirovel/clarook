import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { parsePreservation } from "../cli/args.js";
import {
  checkpointSummary,
  clearToolResults,
  estimateAfter,
  keepCheckpointTokens,
  keepRatio,
  keepRecentTokens,
  legalizeCut,
  llmSummarize,
  logPointerLine,
  nativeCompact,
  pipeline,
} from "../src/compaction.js";
import { summaryPrompt } from "../src/compaction-presets.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { type CompactionNotice, runTurn } from "../src/loop.js";
import { CLEARED_PLACEHOLDER, deriveMessages, type Message } from "../src/messages.js";
import type { ModelResolveRequest } from "../src/model.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { contentText, textResult } from "../src/tool-result.js";
import type { Tool } from "../src/tools.js";

function ev(events: Partial<AgentEvent>[]): AgentEvent[] {
  return events as AgentEvent[];
}

const BASE: AgentEvent[] = ev([
  { type: "session/start", at: "t", model: "m", system: "系统提示" },
  { type: "user/message", at: "t", text: "任务:修复测试" },
  {
    type: "assistant/message",
    at: "t",
    text: "",
    toolCalls: [{ id: "c1", name: "read", args: { path: "a.ts" } }],
    stopReason: "tool",
  },
  {
    type: "tool/result",
    at: "t",
    callId: "c1",
    name: "read",
    content: "x".repeat(400),
    isError: false,
  },
  {
    type: "assistant/message",
    at: "t",
    text: "",
    toolCalls: [{ id: "c2", name: "bash", args: { command: "pnpm test" } }],
    stopReason: "tool",
  },
  {
    type: "tool/result",
    at: "t",
    callId: "c2",
    name: "bash",
    content: "y".repeat(400),
    isError: false,
  },
  { type: "assistant/message", at: "t", text: "修好了", toolCalls: [], stopReason: "end" },
  { type: "user/message", at: "t", text: "继续下一个" },
]);

// 两段尾部恰好占 20000 与 2250 tokens,避免消息边界掩盖窗口预算差异。
const WINDOW_HISTORY = ev([
  { type: "session/start", at: "t", model: "fake", system: "" },
  { type: "user/message", text: "old task" },
  { type: "assistant/message", text: "o".repeat(80004), toolCalls: [], stopReason: "end" },
  { type: "user/message", text: "old continuation" },
  {
    type: "assistant/message",
    text: "PARENT_TAIL".padEnd(71000, "p"),
    toolCalls: [],
    stopReason: "end",
  },
  { type: "user/message", text: "CHILD_TAIL".padEnd(9000, "c") },
]);

describe("投影处理 compaction 事件", () => {
  it("摘要覆盖区被跳过,摘要在覆盖起点注入;首条用户消息豁免可见", () => {
    const events = [
      ...BASE,
      { type: "compaction", at: "t", summary: "前段摘要", coversFrom: 2, coversUpTo: 7 },
    ] as AgentEvent[];
    const msgs = deriveMessages(events);
    expect(msgs.map((m) => m.role)).toEqual(["system", "user", "user", "user"]);
    expect(msgs[1]).toMatchObject({ content: "任务:修复测试" });
    expect(msgs[2]?.content).toContain("前段摘要");
    expect(msgs[3]).toMatchObject({ content: "继续下一个" });
  });

  it("被清除的工具结果换成占位文本,其余原样", () => {
    const events = [...BASE, { type: "compaction", at: "t", cleared: [3] }] as AgentEvent[];
    const msgs = deriveMessages(events);
    const tools = msgs.filter((m) => m.role === "tool");
    expect(contentText(tools[0]?.content ?? "")).toBe(CLEARED_PLACEHOLDER);
    expect(contentText(tools[1]?.content ?? "")).toBe("y".repeat(400));

    const rich = events.map((event, index) =>
      (index === 3 || index === 5) && event.type === "tool/result"
        ? {
            ...event,
            content: [
              ...textResult(String(event.content)).content,
              { type: "image" as const, mimeType: "image/png" as const, data: "UE5H" },
            ],
          }
        : event,
    );
    const imageTools = deriveMessages(JSON.parse(JSON.stringify(rich))).filter(
      (message) => message.role === "tool",
    );
    expect(imageTools[0]?.content).toEqual(textResult(CLEARED_PLACEHOLDER).content);
    expect(imageTools[1]?.content.some((block) => block.type === "image")).toBe(true);
    expect(rich[3]).toHaveProperty("content.1.data", "UE5H");

    // 正文可清理,未知副作用的状态不能随详细输出消失;恢复也走同一投影。
    const unknown: AgentEvent[] = events.map((event, index) =>
      index === 3 && event.type === "tool/result"
        ? { ...event, content: "UNKNOWN_RAW_OUTPUT", isError: true, outcome: "unknown" }
        : event,
    );
    const restored = JSON.parse(JSON.stringify(unknown)) as AgentEvent[];
    const result = deriveMessages(restored).find((message) => message.role === "tool");
    expect(result).toMatchObject({ role: "tool", isError: true, edited: true });
    expect(contentText(result?.content ?? "")).toContain(CLEARED_PLACEHOLDER);
    expect(contentText(result?.content ?? "")).toContain("Execution outcome unknown");
    expect(contentText(result?.content ?? "")).not.toContain("UNKNOWN_RAW_OUTPUT");
    expect(unknown[3]).toMatchObject({ content: "UNKNOWN_RAW_OUTPUT", outcome: "unknown" });
  });

  it("多次压缩:取最新摘要,清除集合并集", () => {
    const events = [
      ...BASE,
      { type: "compaction", at: "t", cleared: [3] },
      {
        type: "compaction",
        at: "t",
        summary: "新摘要",
        coversFrom: 2,
        coversUpTo: 5,
        cleared: [5],
      },
    ] as AgentEvent[];
    const msgs = deriveMessages(events);
    expect(msgs.some((m) => contentText(m.content).includes("新摘要"))).toBe(true);
    const tools = msgs.filter((m) => m.role === "tool");
    expect(tools).toHaveLength(1); // idx3 被摘要覆盖,idx5 被清除但可见
    expect(contentText(tools[0]?.content ?? "")).toBe(CLEARED_PLACEHOLDER);
  });
});

describe("legalizeCut / keepRecentTokens", () => {
  it("切点不落在工具结果上(不拆调用对)", () => {
    expect(legalizeCut(BASE, 3)).toBe(2); // idx3 是 tool/result → 退到 assistant
    expect(legalizeCut(BASE, 7)).toBe(7); // idx7 是 assistant,合法
    const notice: AgentEvent = {
      type: "request",
      at: "t",
      model: "m",
      messages: 0,
      tools: [],
      estimatedTokens: 0,
      threshold: 100,
      reason: "turn",
    };
    const parallel: AgentEvent[] = [
      BASE[0] as AgentEvent,
      BASE[2] as AgentEvent,
      ...Array.from({ length: 20000 }, () => BASE[3] as AgentEvent),
      notice,
    ];
    expect(legalizeCut(parallel, parallel.length - 2)).toBe(1);
    expect(legalizeCut(parallel, parallel.length - 1)).toBe(parallel.length - 1);
    expect(legalizeCut(parallel, parallel.length)).toBe(parallel.length);
    // 不可见事件可留在切点,但其后的工具结果仍须回退到调用。
    expect(
      legalizeCut([BASE[0] as AgentEvent, BASE[2] as AgentEvent, notice, BASE[3] as AgentEvent], 2),
    ).toBe(1);
    expect(legalizeCut([BASE[0] as AgentEvent, notice, BASE[2] as AgentEvent], 1)).toBe(1);
  });

  it("固定与比例预算按当前投影累计,保留合法尾部", () => {
    const cut = keepRecentTokens(50)(BASE, 100000);
    expect(cut).toBeGreaterThan(1);
    expect(BASE[cut]?.type === "tool/result").toBe(false);

    // 保留预算应按当前内容计算,不能因修改前的长正文而少留近期原文。
    const original = ev([
      { type: "session/start", system: "s" },
      { type: "user/message", text: "task" },
      {
        type: "assistant/message",
        text: "old history ".repeat(10000),
        toolCalls: [],
        stopReason: "end",
      },
      { type: "user/message", text: "u".repeat(40000) },
      { type: "assistant/message", text: "a".repeat(40000), toolCalls: [], stopReason: "end" },
      { type: "user/message", text: "next" },
    ]);
    const edited = ev([
      ...original,
      { type: "context/edit", target: 4, field: "text", value: "short" },
    ]);
    const shortened = original.map((event, i) =>
      i === 4 ? ({ ...event, text: "short" } as AgentEvent) : event,
    );
    for (const policy of [keepRecentTokens(), keepRatio(0.5)]) {
      expect(policy(edited, 100000)).toBe(3);
      expect(policy(edited, 100000)).toBe(policy(shortened, 100000));
    }
    const dropped = ev([...original, { type: "context/drop", target: 4 }]);
    expect(keepRecentTokens()(dropped, 100000)).toBe(3);

    // 清除结果只占占位文本预算;合法化仍保留它对应的调用。
    const cleared = ev([...BASE, { type: "compaction", cleared: [3, 5] }]);
    expect(keepRecentTokens(100)(cleared, 100000)).toBe(1);
    const summarized = ev([
      ...original,
      { type: "compaction", summary: "short history", coversFrom: 2, coversUpTo: 5 },
    ]);
    expect(keepRecentTokens(100)(summarized, 100000)).toBe(1);
  });
});

describe("clearToolResults", () => {
  it("保最近 keepRecent 个,清除更旧的", async () => {
    const p = await clearToolResults({ keepRecent: 1, clearAtLeast: 10 })({
      events: BASE,
      window: 1000,
      targetTokens: 500,
    });
    expect(p).toMatchObject({ cleared: [3] });
  });

  it("清除量不足 clearAtLeast 不动手", async () => {
    const p = await clearToolResults({ keepRecent: 1, clearAtLeast: 99999 })({
      events: BASE,
      window: 1000,
      targetTokens: 500,
    });
    expect(p).toBeNull();
  });

  it("已清除过的不重复计入", async () => {
    const events = [...BASE, { type: "compaction", at: "t", cleared: [3] }] as AgentEvent[];
    const p = await clearToolResults({ keepRecent: 0, clearAtLeast: 10 })({
      events,
      window: 1000,
      targetTokens: 500,
    });
    expect(p).toMatchObject({ cleared: [5] });

    // 已排除或改短的结果不能凭旧文本触发清除,也不占近期结果名额。
    const boundary = ev([
      { type: "session/start", at: "t", model: "fake", system: "" },
      { type: "user/message", text: "OLD_REQUEST" },
      { type: "assistant/message", text: "old answer", toolCalls: [], stopReason: "end" },
      { type: "ext/event", source: "test", kind: "metadata", payload: {} },
      { type: "user/message", text: "RETAINED_REQUEST".repeat(30) },
    ]);
    const boundaryCapture: { messages?: Message[] } = {};
    const boundaryPayload = await checkpointSummary()({
      events: boundary,
      window: 200000,
      targetTokens: 100000,
      provider: fakeProvider("old turn checkpoint", boundaryCapture),
      preservation: keepCheckpointTokens(1),
    });
    expect(boundaryPayload?.coversUpTo).toBe(3);
    expect(boundaryCapture.messages?.[1]?.content).toMatch(
      /^# Conversation\n\[User\]: OLD_REQUEST/,
    );
    expect(boundaryCapture.messages?.[1]?.content).not.toContain("RETAINED_REQUEST");
    expect(boundaryPayload?.summary).toContain(
      "No prior history.\n\n---\n\n**Turn Context (split turn):**",
    );
    const revised = ev([
      ...BASE,
      { type: "context/drop", target: 2 },
      { type: "context/edit", target: 5, field: "content", value: "short" },
    ]);
    expect(
      await clearToolResults({ keepRecent: 0, clearAtLeast: 10 })({
        events: revised,
        window: 1000,
        targetTokens: 500,
      }),
    ).toBeNull();
  });
});

function fakeProvider(reply: string, capture?: { messages?: Message[] }): Provider {
  return {
    model: "fake",
    async complete({ messages }) {
      if (capture) capture.messages = messages;
      return { text: reply, toolCalls: [], stopReason: "end" };
    },
  };
}

describe("llmSummarize", () => {
  it("replay 模式:请求 = 前缀投影 + 指令;载荷含覆盖范围与程序化文件清单", async () => {
    const capture: { messages?: Message[] } = {};
    // 调用路径是确定事实;拒绝和恢复后缺结果都不能被清单说成写入完成。
    const attempted = ev([
      ...BASE.slice(0, 4),
      {
        type: "assistant/message",
        text: "",
        toolCalls: [
          { id: "denied", name: "write", args: { path: "denied.txt" } },
          { id: "missing", name: "edit", args: { path: "missing.txt" } },
        ],
        stopReason: "tool",
      },
      {
        type: "tool/result",
        callId: "denied",
        name: "write",
        content: "The user denied this call.",
        isError: true,
      },
      {
        type: "tool/unresolved",
        callEvent: 4,
        callId: "missing",
        name: "edit",
        content: "No result was recorded; execution outcome is unknown.",
      },
      ...BASE.slice(4),
    ]);
    const p = await llmSummarize({ appendCallPaths: true })({
      events: attempted,
      window: 100000,
      targetTokens: 50000,
      provider: fakeProvider("摘要内容", capture),
      preservation: () => attempted.length - 1,
    });
    expect(p).not.toBeNull();
    expect(p).toMatchObject({ coversFrom: 2, coversUpTo: 10 });
    expect(p?.summary).toContain("摘要内容");
    expect(p?.summary).not.toContain("Files written:");
    expect(p?.summary).toContain("Write/edit call paths: denied.txt, missing.txt");
    expect(p?.summary).toContain("Read call paths: a.ts");
    const plain = await llmSummarize()({
      events: attempted,
      window: 100000,
      targetTokens: 50000,
      provider: fakeProvider("  Summary retains a.ts as important.  "),
      preservation: () => attempted.length - 1,
    });
    expect(plain?.summary).toBe("Summary retains a.ts as important.");

    // 最后一条是摘要指令,其前是前缀投影
    const last = capture.messages?.at(-1);
    expect(last?.role).toBe("user");
    expect(last?.content).toBe(summaryPrompt("checkpoint"));
    expect(capture.messages?.[0]?.role).toBe("system");
    // 小窗口不能暗中缩减默认保留预算,让本来很短的历史又被摘要。
    const shortCapture: { messages?: Message[] } = {};
    const short = ev([
      ...BASE.slice(0, 5),
      {
        type: "tool/result",
        at: "t",
        callId: "c2",
        name: "bash",
        isError: false,
        content: "x".repeat(12000),
      },
      ...BASE.slice(6),
    ]);
    expect(
      await llmSummarize()({
        events: short,
        window: 4000,
        targetTokens: 2000,
        provider: fakeProvider("unused", shortCapture),
      }),
    ).toBeNull();
    expect(shortCapture.messages).toBeUndefined();

    // 同一 auto policy 跟随本次实际模型窗口,父 100k 留 20k,子 9k 留 2250。
    const preservation = parsePreservation("auto", "llm").policy;
    const summarize = llmSummarize();
    for (const [window, coversUpTo] of [
      [100000, 4],
      [9000, 5],
    ] as const) {
      const capture: { messages?: Message[] } = {};
      const payload = await summarize({
        events: WINDOW_HISTORY,
        window,
        targetTokens: window / 2,
        preservation,
        provider: fakeProvider("window summary", capture),
      });
      expect(payload).toMatchObject({ coversFrom: 2, coversUpTo });
      expect(
        capture.messages?.some((message) => contentText(message.content).includes("PARENT_TAIL")),
      ).toBe(window === 9000);
      expect(
        capture.messages?.some((message) => contentText(message.content).includes("CHILD_TAIL")),
      ).toBe(false);
      const retained = deriveMessages(ev([...WINDOW_HISTORY, { type: "compaction", ...payload }]));
      expect(retained.some((message) => contentText(message.content).includes("PARENT_TAIL"))).toBe(
        window === 100000,
      );
      expect(contentText(retained.at(-1)?.content ?? "")).toBe("CHILD_TAIL".padEnd(9000, "c"));
    }
  });

  it("手动指示拼进提示词", async () => {
    const capture: { messages?: Message[] } = {};
    await llmSummarize()({
      events: BASE,
      window: 100000,
      targetTokens: 50000,
      provider: fakeProvider("摘要", capture),
      preservation: () => 7,
      instructions: "重点保留报错",
    });
    expect(capture.messages?.at(-1)?.content).toContain("重点保留报错");
  });

  it("摘要完整读取当前长正文修订,排除的调用与文件不复活,保留尾部不发送", async () => {
    const corrected = `${"CORRECTED ".repeat(400)}\nPolicy exception: invoice.dispute.created requires manual_review, including transient 5xx.`;
    const events = ev([
      ...BASE,
      { type: "context/edit", target: 0, field: "system", value: "Current system" },
      { type: "context/edit", target: 5, field: "content", value: corrected },
      { type: "context/drop", target: 2 },
    ]);
    for (const callStyle of ["replay", "standalone"] as const) {
      const capture: { messages?: Message[] } = {};
      const p = await llmSummarize({ callStyle })({
        events,
        window: 100000,
        targetTokens: 50000,
        provider: fakeProvider("Updated summary", capture),
        preservation: () => 7,
      });
      expect(p).toMatchObject({ summary: "Updated summary", coversFrom: 2, coversUpTo: 7 });
      const input = JSON.stringify(capture.messages);
      expect(input).toContain("Current system");
      expect(input).toContain("CORRECTED");
      expect(capture.messages?.map((message) => contentText(message.content)).join("\n")).toContain(
        corrected,
      );
      expect(input).not.toContain("x".repeat(400));
      expect(input).not.toContain("y".repeat(400));
      expect(input).not.toContain("a.ts");
      expect(input).not.toContain("继续下一个");
      if (callStyle === "replay")
        expect(capture.messages?.slice(0, -1)).toEqual(deriveMessages(events).slice(0, -1));
      expect(
        deriveMessages([...events, { type: "compaction", at: "t", ...p }]).at(-1),
      ).toMatchObject({ role: "user", content: "继续下一个" });
    }
    expect(BASE[5]).toMatchObject({ content: "y".repeat(400) });
  });

  it("再次摘要携带旧摘要,晚到的未知结果跟随对应调用,恢复投影一致", async () => {
    const events = ev([
      ...BASE.slice(0, 5),
      ...BASE.slice(6, 8),
      { type: "compaction", summary: "PREVIOUS ".repeat(80), coversFrom: 2, coversUpTo: 4 },
      { type: "tool/unresolved", callEvent: 4, callId: "c2", name: "bash", content: "UNKNOWN" },
      { type: "context/edit", target: 8, field: "content", value: "UNKNOWN_REVISED" },
    ]);
    const capture: { messages?: Message[] } = {};
    const p = await llmSummarize()({
      events,
      window: 100000,
      targetTokens: 50000,
      provider: fakeProvider("Merged summary", capture),
      preservation: () => 6,
    });
    expect(p).toMatchObject({ coversFrom: 2, coversUpTo: 6 });
    expect(capture.messages?.slice(0, -1)).toEqual(deriveMessages(events).slice(0, -1));
    expect(capture.messages?.[2]?.content).toContain("PREVIOUS");
    expect(capture.messages?.[4]).toMatchObject({
      role: "tool",
      callId: "c2",
      content: textResult("UNKNOWN_REVISED").content,
    });
    expect(JSON.stringify(capture.messages)).not.toContain("x".repeat(400));
    const completed = [...events, { type: "compaction", at: "t", ...p }] as AgentEvent[];
    expect(deriveMessages(JSON.parse(JSON.stringify(completed)))).toEqual(
      deriveMessages(completed),
    );
    expect(deriveMessages(completed).map((m) => m.content)).toEqual([
      "系统提示",
      "任务:修复测试",
      "[Earlier conversation was compacted; summary follows]\nMerged summary",
      "继续下一个",
    ]);
  });

  it("完整性不可关闭;旧收益条件只在显式 reduced 策略下生效", async () => {
    for (const stopReason of ["length", "tool", "aborted"] as const) {
      await expect(
        llmSummarize()({
          events: BASE,
          window: 100000,
          targetTokens: 50000,
          provider: {
            model: "fake",
            async complete() {
              return { text: "残缺摘要", toolCalls: [], stopReason };
            },
          },
          preservation: () => 7,
        }),
      ).rejects.toThrow(`Summary did not finish (${stopReason})`);
    }
    await expect(
      llmSummarize()({
        events: BASE,
        window: 100000,
        targetTokens: 50000,
        provider: {
          model: "fake",
          async complete() {
            return {
              text: "Check the file before completing this summary.",
              toolCalls: [{ id: "summary-read", name: "read", args: { path: "a.ts" } }],
              stopReason: "end",
            };
          },
        },
        preservation: () => 7,
      }),
    ).rejects.toThrow("Summary attempted to call a tool");
    const p = await llmSummarize({ acceptance: "reduced" })({
      events: BASE,
      window: 100000,
      targetTokens: 50000,
      provider: fakeProvider("废".repeat(2000)),
      preservation: () => 7,
    });
    expect(p).toBeNull();
    // 原始正文很大,但当前有效内容很小;不能用旧大小放行一个反而变长的摘要。
    const revised = ev([
      ...BASE,
      { type: "context/drop", target: 2 },
      { type: "context/edit", target: 5, field: "content", value: "short" },
    ]);
    expect(
      await llmSummarize({ acceptance: "reduced" })({
        events: revised,
        window: 100000,
        targetTokens: 50000,
        provider: fakeProvider("s".repeat(200)),
        preservation: () => 7,
      }),
    ).toBeNull();
    expect(
      await llmSummarize({ acceptance: "smaller" })({
        events: revised,
        window: 100000,
        targetTokens: 50000,
        provider: fakeProvider("s".repeat(200)),
        preservation: () => 7,
      }),
    ).toBeNull();
  });
});

describe("checkpointSummary", () => {
  const longTurn = () =>
    ev([
      { type: "session/start", at: "t", model: "fake", system: "CURRENT_SYSTEM" },
      { type: "user/message", text: "old task" },
      { type: "assistant/message", text: "old answer", toolCalls: [], stopReason: "end" },
      { type: "user/message", text: "ACTIVE_TASK" },
      {
        type: "assistant/message",
        text: "step one",
        reasoning: "PRIVATE_THINKING",
        stopReason: "tool",
        toolCalls: [
          { id: "first", name: "read", args: { path: "one.ts" } },
          { id: "invalid", name: "read", args: null },
          { id: "missing", name: "read", args: undefined },
        ],
      },
      {
        type: "tool/result",
        callId: "first",
        name: "read",
        content: `${"R".repeat(1999)}😀TOOL_TAIL`,
        isError: false,
      },
      {
        type: "assistant/message",
        text: "step two",
        toolCalls: [{ id: "last", name: "read", args: { path: "two.ts" } }],
        stopReason: "tool",
      },
      {
        type: "tool/result",
        callId: "last",
        name: "read",
        content: "K".repeat(4000),
        isError: false,
      },
    ]);

  it("长turn分别摘要history和prefix，合并用量且只发送截断后的可见正文", async () => {
    const calls: Message[][] = [];
    const provider: Provider = {
      model: "fake",
      async complete({ messages }, tools) {
        calls.push(messages);
        expect(tools).toEqual([]);
        return {
          text: `summary ${calls.length}`,
          toolCalls: [],
          stopReason: "end",
          usage:
            calls.length === 1
              ? { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3 }
              : {
                  inputTokens: 4,
                  outputTokens: 5,
                  cacheReadTokens: 6,
                  cacheWriteTokens: 7,
                  reasoningTokens: 8,
                },
        };
      },
    };
    const payload = await checkpointSummary()({
      events: longTurn(),
      window: 200000,
      targetTokens: 100000,
      provider,
      preservation: keepCheckpointTokens(100),
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[1]?.content).toContain("old task");
    expect(calls[0]?.[1]?.content).not.toContain("ACTIVE_TASK");
    const prefix = calls[1]?.[1]?.content ?? "";
    expect(prefix).toContain("ACTIVE_TASK");
    expect(prefix).toContain(`${"R".repeat(1999)}\n\n[... 10 more characters truncated]`);
    expect(prefix).not.toContain("TOOL_TAIL");
    expect(prefix).toContain("read(null); read(undefined)");
    expect(prefix).not.toContain("PRIVATE_THINKING");
    expect(prefix).not.toContain("CURRENT_SYSTEM");
    expect(prefix).not.toContain("K".repeat(100));
    expect(payload).toMatchObject({
      coversFrom: 1,
      coversUpTo: 6,
      usage: {
        inputTokens: 5,
        outputTokens: 7,
        cacheReadTokens: 9,
        cacheWriteTokens: 7,
        reasoningTokens: 8,
      },
    });
    expect(payload?.summary).toContain(
      "summary 1\n\n---\n\n**Turn Context (split turn):**\n\nsummary 2",
    );
    expect(payload?.summary).toContain("<read-files>\none.ts\n</read-files>");

    // checkpoint 有独立入口,复用策略对象时也不能遗留父窗口的尾部预算。
    const preservation = parsePreservation("auto", "summary").policy;
    const summarize = checkpointSummary();
    for (const [window, coversUpTo] of [
      [100000, 4],
      [9000, 5],
    ] as const) {
      const capture: { messages?: Message[] } = {};
      const payload = await summarize({
        events: WINDOW_HISTORY,
        window,
        targetTokens: window / 2,
        preservation,
        provider: fakeProvider("window summary", capture),
      });
      expect(payload).toMatchObject({ coversFrom: 1, coversUpTo });
      expect(payload?.summary?.includes("**Turn Context (split turn):**")).toBe(window === 100000);
      expect(
        capture.messages?.some((message) => contentText(message.content).includes("PARENT_TAIL")),
      ).toBe(window === 9000);
      const retained = deriveMessages(ev([...WINDOW_HISTORY, { type: "compaction", ...payload }]));
      expect(retained.some((message) => contentText(message.content).includes("PARENT_TAIL"))).toBe(
        window === 100000,
      );
      expect(contentText(retained.at(-1)?.content ?? "")).toBe("CHILD_TAIL".padEnd(9000, "c"));
    }
  });

  it("再次摘要独立更新旧summary，文件引用冻结drop时点且写入覆盖已读", async () => {
    const events = ev([
      { type: "session/start", at: "t", model: "fake", system: "" },
      { type: "user/message", text: "old task" },
      {
        type: "assistant/message",
        text: "",
        toolCalls: [{ id: "drop", name: "read", args: { path: "dropped.ts" } }],
        stopReason: "tool",
      },
      { type: "tool/result", callId: "drop", name: "read", content: "gone", isError: false },
      {
        type: "assistant/message",
        text: "",
        toolCalls: [
          { id: "freeze", name: "read", args: { path: "frozen.ts" } },
          { id: "modify", name: "read", args: { path: "modified.ts" } },
        ],
        stopReason: "tool",
      },
      { type: "tool/result", callId: "freeze", name: "read", content: "kept", isError: false },
      {
        type: "tool/result",
        callId: "modify",
        name: "read",
        content: "read before write",
        isError: false,
      },
      { type: "user/message", text: "tail".repeat(100) },
      { type: "context/drop", target: 2 },
    ]);
    const first = await checkpointSummary()({
      events,
      window: 200000,
      targetTokens: 100000,
      provider: fakeProvider("first summary"),
      preservation: keepCheckpointTokens(5),
    });
    expect(first?.summary).toContain("<read-files>\nfrozen.ts\nmodified.ts\n</read-files>");
    expect(first?.summary).not.toContain("dropped.ts");
    const next = ev([
      ...events,
      { type: "compaction", at: "t", ...first },
      { type: "context/drop", target: 4 },
      {
        type: "assistant/message",
        text: "",
        toolCalls: [{ id: "write", name: "write", args: { path: "modified.ts" } }],
        stopReason: "tool",
      },
      { type: "tool/result", callId: "write", name: "write", content: "denied", isError: true },
      { type: "user/message", text: "latest".repeat(100) },
    ]);
    const capture: { messages?: Message[] } = {};
    const second = await checkpointSummary()({
      events: next,
      window: 200000,
      targetTokens: 100000,
      provider: fakeProvider("second summary", capture),
      preservation: keepCheckpointTokens(5),
    });
    const prompt = contentText(capture.messages?.[1]?.content ?? "");
    expect(prompt).toContain(`<previous-summary>\n${first?.summary}\n</previous-summary>`);
    expect(prompt.slice(0, prompt.indexOf("</conversation>"))).not.toContain("first summary");
    expect(second?.summary).toBe(
      "second summary\n\n<read-files>\nfrozen.ts\n</read-files>\n\n<modified-files>\nmodified.ts\n</modified-files>",
    );
    expect(
      deriveMessages(
        JSON.parse(JSON.stringify([...next, { type: "compaction", at: "t", ...second }])),
      ).at(-1)?.content,
    ).toBe("latest".repeat(100));

    // 同文件两条路线各有摘要。更新时只携带自己的旧摘要和原调用路径。
    const tree = ev([
      { type: "session/start", at: "t", model: "fake", system: "" },
      { type: "user/message", text: "ROOT" },
      {
        type: "assistant/message",
        text: "",
        toolCalls: [{ id: "read", name: "read", args: { path: "A.ts" } }],
        stopReason: "tool",
      },
      { type: "tool/result", callId: "read", name: "read", content: "A", isError: false },
      { type: "user/message", text: "A tail" },
      { type: "compaction", summary: "A checkpoint", coversFrom: 1, coversUpTo: 4 },
      { type: "context/select", target: 1 },
      {
        type: "assistant/message",
        text: "",
        toolCalls: [{ id: "read", name: "read", args: { path: "B.ts" } }],
        stopReason: "tool",
      },
      { type: "tool/result", callId: "read", name: "read", content: "B", isError: false },
      { type: "user/message", text: "B tail" },
      { type: "compaction", summary: "B checkpoint", coversFrom: 1, coversUpTo: 9 },
    ]);
    for (const [name, target, other] of [
      ["A", 5, "B"],
      ["B", 10, "A"],
    ] as const) {
      const branch = ev([
        ...tree,
        { type: "context/select", target },
        {
          type: "assistant/message",
          text: "",
          toolCalls: [{ id: "write", name: "write", args: { path: `${name}-new.ts` } }],
          stopReason: "tool",
        },
        { type: "tool/result", callId: "write", name: "write", content: "ok", isError: false },
        { type: "user/message", text: `${name} retained` },
      ]);
      const branchCapture: { messages?: Message[] } = {};
      const updated = await checkpointSummary()({
        events: branch,
        window: 200000,
        targetTokens: 100000,
        provider: fakeProvider(`${name} updated`, branchCapture),
        preservation: () => branch.length - 1,
      });
      expect(branchCapture.messages?.[1]?.content).toContain(`${name} checkpoint`);
      expect(branchCapture.messages?.[1]?.content).not.toContain(`${other} checkpoint`);
      expect(updated?.summary).toContain(`<read-files>\n${name}.ts\n</read-files>`);
      expect(updated?.summary).toContain(`<modified-files>\n${name}-new.ts\n</modified-files>`);
      expect(updated?.summary).not.toContain(`${other}.ts`);
      expect(
        deriveMessages([...branch, { type: "compaction", at: "t", ...updated }]).at(-1)?.content,
      ).toBe(`${name} retained`);
    }

    const gainEvents = ev([
      { type: "session/start", at: "t", model: "fake", system: "S".repeat(10000) },
      { type: "session/directory", at: "t", cwd: "/work", environment: "D".repeat(10000) },
      { type: "user/message", text: "old" },
      { type: "assistant/message", text: "old answer", toolCalls: [], stopReason: "end" },
      { type: "user/message", text: "a" },
      {
        type: "assistant/message",
        text: "b",
        reasoning: "R".repeat(10000),
        toolCalls: [],
        stopReason: "end",
      },
      { type: "user/message", text: "retained".repeat(1000) },
      {
        type: "compaction",
        at: "t",
        summary: "OLD_SUMMARY ".repeat(1000),
        coversFrom: 1,
        coversUpTo: 4,
      },
    ]);
    for (const acceptance of ["complete", "smaller", "reduced"] as const) {
      expect(
        await checkpointSummary({ acceptance })({
          events: gainEvents,
          window: 200000,
          targetTokens: 100000,
          provider: fakeProvider("updated ".repeat(100)),
          preservation: keepCheckpointTokens(5),
        }),
      ).not.toBeNull();
    }
    // 仅减少约5%时，固定system/目录、未覆盖尾部和思考不能替代10%的正文收益。
    const marginal = ev([
      ...gainEvents.slice(0, -1),
      { type: "compaction", at: "t", summary: "P".repeat(4000), coversFrom: 1, coversUpTo: 4 },
    ]);
    for (const acceptance of ["smaller", "reduced"] as const) {
      const result = await checkpointSummary({ acceptance })({
        events: marginal,
        window: 200000,
        targetTokens: 100000,
        provider: fakeProvider("N".repeat(3800)),
        preservation: keepCheckpointTokens(5),
      });
      expect(result === null).toBe(acceptance === "reduced");
    }
  });

  it("只推进闭合遗漏attempt的切点，单turn发prefix且metadata不吞未发送user", async () => {
    for (const oldHistory of [false, true]) {
      const events = ev([
        { type: "session/start", at: "t", model: "fake", system: "" },
        ...(oldHistory
          ? ev([
              { type: "user/message", text: "old task" },
              { type: "assistant/message", text: "old answer", toolCalls: [], stopReason: "end" },
            ])
          : []),
        { type: "user/message", text: "CURRENT_REQUEST".repeat(30) },
        { type: "assistant/message", text: "omitted attempt", toolCalls: [], stopReason: "length" },
      ]);
      const attempt = events.length - 1;
      events.push({ type: "context/drop", at: "t", target: attempt });
      const calls: Message[][] = [];
      const provider: Provider = {
        model: "fake",
        async complete({ messages }) {
          calls.push(messages);
          return { text: "checkpoint", toolCalls: [], stopReason: "end" };
        },
      };
      expect(keepCheckpointTokens(1)(events, 100000)).toBe(attempt);
      expect(keepCheckpointTokens(100000)(events, 100000)).toBe(1);
      const payload = await checkpointSummary()({
        events,
        window: 200000,
        targetTokens: 100000,
        provider,
        preservation: keepCheckpointTokens(1),
      });
      expect(calls).toHaveLength(oldHistory ? 2 : 1);
      expect(calls.at(-1)?.[1]?.content).toContain("CURRENT_REQUEST");
      expect(payload?.summary).toContain("**Turn Context (split turn):**");
      expect(deriveMessages([...events, { type: "compaction", at: "t", ...payload }])).toHaveLength(
        2,
      );
    }
    const metadata = ev([
      { type: "session/start", at: "t", model: "fake", system: "" },
      { type: "user/message", text: "UNSENT_REQUEST".repeat(30) },
      { type: "ext/event", source: "test", kind: "metadata", payload: {} },
    ]);
    const revised = ev([
      ...metadata.slice(0, 2),
      { type: "assistant/message", text: "omitted attempt", toolCalls: [], stopReason: "length" },
      { type: "context/drop", target: 2 },
      {
        type: "context/edit",
        target: 1,
        field: "content",
        value: "REVISED_UNSENT_REQUEST".repeat(30),
      },
    ]);
    expect(keepCheckpointTokens(1)(revised, 100000)).toBe(1);
    expect(keepCheckpointTokens(1)(metadata, 100000)).toBe(1);
    expect(
      await checkpointSummary()({
        events: metadata,
        window: 200000,
        targetTokens: 100000,
        provider: fakeProvider("unused"),
        preservation: keepCheckpointTokens(1),
      }),
    ).toBeNull();
  });

  it("近期预算按图片尺寸计:一张大照片就到预算,小图标不到", () => {
    const png = (width: number, height: number) => {
      const head = Buffer.alloc(24);
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(head);
      head.writeUInt32BE(13, 8);
      head.write("IHDR", 12, "ascii");
      head.writeUInt32BE(width, 16);
      head.writeUInt32BE(height, 20);
      return { mimeType: "image/png" as const, data: head.toString("base64") };
    };
    const cut = (width: number, height: number) =>
      keepCheckpointTokens(2000)(
        ev([
          { type: "session/start", at: "t", model: "fake", system: "" },
          { type: "user/message", text: "old task" },
          { type: "assistant/message", text: "old answer", toolCalls: [], stopReason: "end" },
          { type: "user/message", text: "look", images: [png(width, height)] },
          { type: "assistant/message", text: "seen", toolCalls: [], stopReason: "end" },
        ]),
        100000,
      );
    expect(cut(4000, 3000)).toBe(3);
    expect(cut(64, 64)).toBe(1);
  });

  it("摘要失败或取消不交付部分payload，已取消请求不发起，也不改写原事实", async () => {
    for (const failure of ["length", "abort"] as const) {
      const events = longTurn();
      const before = JSON.stringify(events);
      const controller = new AbortController();
      let requests = 0;
      const provider: Provider = {
        model: "fake",
        async complete() {
          requests++;
          if (requests === 2 && failure === "abort")
            controller.abort(new Error("cancel second summary"));
          return {
            text: "partial checkpoint",
            toolCalls: [],
            stopReason: requests === 2 && failure === "length" ? "length" : "end",
          };
        },
      };
      await expect(
        checkpointSummary()({
          events,
          window: 200000,
          targetTokens: 100000,
          provider,
          preservation: keepCheckpointTokens(100),
          signal: controller.signal,
        }),
      ).rejects.toThrow(
        failure === "length" ? "Summary did not finish (length)" : "cancel second summary",
      );
      expect(requests).toBe(2);
      expect(JSON.stringify(events)).toBe(before);
      expect(events.some((event) => event.type === "compaction")).toBe(false);
    }

    for (const strategy of [llmSummarize(), nativeCompact()]) {
      // 没有历史:不发请求(这个供应商一被调用就抛错)。
      const unused = async () => {
        throw new Error("no request expected");
      };
      await expect(
        strategy({
          events: BASE.slice(0, 1),
          window: 100000,
          targetTokens: 50000,
          provider: { model: "fake", complete: unused, compact: unused },
        }),
      ).resolves.toBeNull();
      for (const timing of ["before", "during"] as const) {
        const controller = new AbortController();
        const reason = new Error(`cancel ${timing}`);
        let calls = 0;
        const returned = () => {
          calls++;
          controller.abort(reason);
        };
        const provider: Provider = {
          model: "fake",
          async complete() {
            returned();
            return { text: "late summary", toolCalls: [], stopReason: "end" };
          },
          async compact() {
            returned();
            return {
              window: {
                protocol: "openai-responses",
                provider: "fixture",
                endpoint: "fixture",
                model: "fake",
                output: [{ type: "compaction", encrypted_content: "late window" }],
              },
            };
          },
        };
        if (timing === "before") controller.abort(reason);
        await expect(
          strategy({
            events: BASE,
            window: 100000,
            targetTokens: 50000,
            provider,
            preservation: () => 7,
            signal: controller.signal,
          }),
        ).rejects.toBe(reason);
        expect(calls).toBe(timing === "before" ? 0 : 1);
      }
    }
  });
});

describe("pipeline", () => {
  it("清除已达标则不再调用摘要", async () => {
    let summarizeCalled = 0;
    const spy: Provider = {
      model: "fake",
      async complete() {
        summarizeCalled++;
        return { text: "摘要", toolCalls: [], stopReason: "end" };
      },
    };
    const target = estimateAfter(BASE, { cleared: [3] }) + 1;
    const p = await pipeline(
      clearToolResults({ keepRecent: 1, clearAtLeast: 10 }),
      llmSummarize(),
    )({
      events: BASE,
      window: 100000,
      targetTokens: target,
      provider: spy,
      preservation: () => 7,
    });
    expect(p?.cleared).toEqual([3]);
    expect(p?.summary).toBeUndefined();
    expect(summarizeCalled).toBe(0);
  });

  it("清除不够则叠加摘要,载荷合并", async () => {
    const p = await pipeline(
      clearToolResults({ keepRecent: 1, clearAtLeast: 10 }),
      llmSummarize(),
    )({
      events: BASE,
      window: 100000,
      targetTokens: 1, // 永远不达标 → 两段都跑
      provider: fakeProvider("摘要内容"),
      preservation: () => 7,
    });
    expect(p?.cleared).toEqual([3]);
    expect(p?.summary).toContain("摘要内容");
    const combined = await pipeline(
      llmSummarize(),
      nativeCompact(),
    )({
      events: BASE,
      window: 100000,
      targetTokens: 1,
      preservation: () => BASE.length,
      provider: {
        model: "fake",
        async complete() {
          return {
            text: "First summary.",
            toolCalls: [],
            stopReason: "end",
            usage: { inputTokens: 100, outputTokens: 10 },
          };
        },
        async compact() {
          return {
            window: {
              protocol: "openai-responses",
              provider: "fixture",
              endpoint: "fixture",
              model: "fake",
              output: [{ type: "compaction", encrypted_content: "opaque" }],
            },
            usage: { inputTokens: 20, outputTokens: 3 },
          };
        },
      },
    });
    expect(combined?.native).toBeDefined();
    expect(combined?.summary).toBeUndefined();
    expect(combined?.usage).toEqual({ inputTokens: 120, outputTokens: 13 });
  });

  it("中间投影的虚拟下标不能覆盖等待期间追加的新输入", async () => {
    for (const mode of ["text", "native"] as const) {
      const log = EventLog.create(BASE);
      const boundary = log.events.length;
      const sent: Message[][] = [];
      const clear = clearToolResults({ keepRecent: 0, clearAtLeast: 1 });
      const strategy = pipeline(
        async (input) => {
          const result = await clear(input);
          log.append({ type: "user/message", at: "t", text: "NEW_TAIL_MUST_SURVIVE" });
          return result;
        },
        mode === "native" ? nativeCompact() : llmSummarize(),
      );
      await runTurn({
        log,
        tools: [],
        manualCompaction: "",
        compaction: {
          strategy,
          window: 1000,
          ratio: 0.001,
          preservation: (events) => events.length,
        },
        provider: {
          model: "fake",
          async complete(input) {
            sent.push(input.messages);
            return { text: "Old history summary.", toolCalls: [], stopReason: "end" };
          },
          async compact(input) {
            sent.push(input.messages);
            return {
              window: {
                protocol: "openai-responses",
                provider: "fixture",
                endpoint: "fixture",
                model: "fake",
                output: [{ type: "compaction", encrypted_content: "opaque" }],
              },
            };
          },
        },
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.some((message) => message.content === "NEW_TAIL_MUST_SURVIVE")).toBe(false);
      expect(log.events.filter((event) => event.type === "compaction").at(-1)?.coversUpTo).toBe(
        boundary,
      );
      expect(deriveMessages(log.events).at(-1)?.content).toBe("NEW_TAIL_MUST_SURVIVE");
    }
  });
});

describe("循环触发", () => {
  function log(): EventLog {
    const l = new EventLog();
    for (const e of BASE) l.append(e);
    return l;
  }

  it("工具声明使输入超阈值时自动压缩,压缩事件先于下一次请求落盘", async () => {
    const l = log();
    const turns: AssistantTurn[] = [{ text: "好", toolCalls: [], stopReason: "end" }];
    let availableTools: Tool[] = [
      {
        name: "read",
        description: "x".repeat(40000),
        parameters: Type.Object({}),
        async execute() {
          return textResult("unused");
        },
      },
    ];
    const provider: Provider = {
      model: "fake",
      async complete({ messages: _messages }, tools) {
        expect(tools).toHaveLength(0);
        const t = turns.shift();
        if (!t) throw new Error("越界");
        return t;
      },
    };
    await runTurn({
      log: l,
      provider,
      tools: () => availableTools,
      compaction: {
        strategy: async (input) => {
          const result = await clearToolResults({ keepRecent: 0, clearAtLeast: 10 })(input);
          availableTools = [];
          return result;
        },
        window: 3000, // 纯消息未达比例线,工具声明计入后才触发。
        reserveTokens: 100,
        ratio: 0.5,
      },
    });
    const types = l.events.map((e) => e.type);
    expect(types).toContain("compaction");
    expect(types.indexOf("compaction")).toBeLessThan(types.lastIndexOf("assistant/message"));
    expect(l.events.filter((e) => e.type === "request").at(-1)).toMatchObject({ threshold: 1500 });

    const sameName = log();
    const active: [Tool] = [
      {
        name: "read",
        description: "brief",
        parameters: Type.Object({}),
        async execute() {
          return textResult("unused");
        },
      },
    ];
    const measured: Provider = {
      model: "fake",
      async complete() {
        return {
          text: "done",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 1000, outputTokens: 20 },
        };
      },
    };
    await runTurn({
      log: sameName,
      provider: measured,
      tools: () => active,
      facts: { date: false },
    });
    const unchangedEvents = sameName.events.length;
    active[0].description = "x".repeat(40000);
    expect(sameName.events).toHaveLength(unchangedEvents);
    let attempted = 0;
    await runTurn({
      log: sameName,
      provider: measured,
      tools: () => active,
      facts: { date: false },
      compaction: {
        window: 5000,
        reserveTokens: 1000,
        strategy: async () => {
          attempted++;
          return null;
        },
      },
    });
    expect(attempted).toBe(1);
    const nextRequest = sameName.events.filter((event) => event.type === "request").at(-1);
    expect(nextRequest?.threshold).toBe(4000);
    expect(nextRequest?.estimatedTokens).toBeGreaterThan(10000);

    // 同一阈值边界：否决只跳本次整理，自供结果不再调用默认策略。
    for (const action of ["veto", "replace"] as const) {
      const controlled = log();
      let defaults = 0;
      let primary = 0;
      const notices: CompactionNotice[] = [];
      await runTurn({
        log: controlled,
        facts: { date: false },
        tools: [],
        provider: {
          model: "fake",
          async complete() {
            primary++;
            return { text: "Completed once.", toolCalls: [], stopReason: "end" };
          },
        },
        beforeCompaction(input) {
          expect(input.reason).toBe("threshold");
          expect(input.boundary).toBe("before-request");
          expect(input.willRetry).toBe(false);
          return action === "veto"
            ? { action }
            : {
                action,
                source: "fixture.mjs",
                compaction: {
                  summary: "Supplied findings.",
                  coversFrom: 1,
                  coversUpTo: input.events.length,
                  usage: { inputTokens: 20, outputTokens: 3 },
                },
              };
        },
        onCompaction(notice) {
          notices.push(notice);
          if (notice.phase === "end") throw new Error("Observer failed after completion");
        },
        compaction: {
          window: 100,
          timing: "before-request",
          async strategy() {
            defaults++;
            return null;
          },
        },
      });
      expect(primary).toBe(1);
      expect(defaults).toBe(0);
      expect(notices.at(-1)).toMatchObject({
        phase: "end",
        status: action === "veto" ? "vetoed" : "applied",
        fromExtension: action === "replace",
        willRetry: false,
      });
      const supplied = controlled.events.find((event) => event.type === "compaction");
      if (action === "replace") {
        expect(supplied).toMatchObject({
          extensionSource: "fixture.mjs",
          summary: "Supplied findings.",
          reportedUsage: { inputTokens: 20, outputTokens: 3 },
        });
        expect(supplied).not.toHaveProperty("usage");
      } else expect(supplied).toBeUndefined();
      expect(
        controlled.events.filter(
          (event) => event.type === "ext/event" && event.kind === "lifecycle-error",
        ),
      ).toHaveLength(1);
    }
  });

  it("溢出恢复:文字缩小或原生替换后只恢复一次,后续工具续做标记普通请求", async () => {
    for (const mode of ["clear", "native"] as const) {
      const l = log();
      let calls = 0;
      let nativeCalls = 0;
      const routes: ModelResolveRequest[] = [];
      const provider: Provider = {
        model: "fake",
        nativeSource: {
          protocol: "openai-responses",
          provider: "fixture",
          endpoint: "fixture",
          model: "fake",
        },
        async compact() {
          nativeCalls++;
          return {
            window: {
              protocol: "openai-responses",
              provider: "fixture",
              endpoint: "fixture",
              model: "fake",
              output: [{ type: "compaction", encrypted_content: "opaque" }],
            },
          };
        },
        async complete() {
          calls++;
          if (calls === 1) throw new Error("maximum context length exceeded");
          return calls === 2
            ? {
                text: "继续核实",
                toolCalls: [{ id: "check", name: "missing", args: {} }],
                stopReason: "tool",
              }
            : { text: "恢复了", toolCalls: [], stopReason: "end" };
        },
      };
      const outcome = await runTurn({
        log: l,
        provider,
        tools: [],
        facts: { date: false },
        resolveModel(request) {
          routes.push(request);
          if (request.reason === "direct")
            throw new Error("No independent summary model is available");
          return {
            provider,
            modelLocator: "fixture/fake",
            contextWindow: 100000,
            effort: "low",
            ...(request.compaction && { compaction: request.compaction }),
          };
        },
        compaction: {
          strategy:
            mode === "native"
              ? nativeCompact()
              : clearToolResults({ keepRecent: 0, clearAtLeast: 10 }),
          window: 100000, // 不触发自动,只走溢出路径
          reserveTokens: 100,
        },
      });
      expect(outcome).toBe("idle");
      expect(calls).toBe(3);
      expect(l.events.some((e) => e.type === "compaction")).toBe(true);
      expect(nativeCalls).toBe(mode === "native" ? 1 : 0);
      expect(routes.map((request) => request.reason)).toEqual(["user", "retry", "continuation"]);
      expect(routes[1]?.failed).toMatchObject({
        modelLocator: "fixture/fake",
        effort: "low",
        error: expect.any(Error),
      });
      expect(routes[2]?.failed).toBeUndefined();
      expect(l.events.filter((e) => e.type === "request").map((e) => e.reason)).toEqual(
        mode === "native"
          ? ["turn", "compaction", "overflow-retry", "turn"]
          : ["turn", "overflow-retry", "turn"],
      );
    }

    // 截断且零输出、输入(含缓存读)占满窗口:服务端截了输入,按溢出压缩重发一次。
    // 空回答不进投影,它的用量照记;有输出或远未占满的截断照旧停下。
    for (const [input, output, recovers] of [
      [99_000, 0, true],
      [99_000, 5, false],
      [500, 0, false],
    ] as const) {
      const l = log();
      const sent: Message[][] = [];
      const outcome = await runTurn({
        log: l,
        tools: [],
        facts: { date: false },
        provider: {
          model: "fake",
          async complete(prepared) {
            sent.push(prepared.messages);
            return sent.length === 1
              ? {
                  text: output ? "Partial" : "",
                  toolCalls: [],
                  stopReason: "length",
                  usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 90_000 },
                }
              : {
                  text: "Recovered",
                  toolCalls: [],
                  stopReason: "end",
                  usage: { inputTokens: 10, outputTokens: 2 },
                };
          },
        },
        compaction: {
          strategy: clearToolResults({ keepRecent: 0, clearAtLeast: 10 }),
          window: 100000,
          reserveTokens: 100,
        },
      });
      const replies = l.events
        .slice(BASE.length)
        .flatMap((e) => (e.type === "assistant/message" ? [e.text] : []));
      const billed = l.events.flatMap((e) => (e.type === "request/usage" ? [e.usage] : []));
      if (recovers) {
        expect(outcome).toBe("idle");
        expect(l.events.filter((e) => e.type === "request").map((e) => e.reason)).toEqual([
          "turn",
          "overflow-retry",
        ]);
        expect(l.events.some((e) => e.type === "compaction")).toBe(true);
        expect(l.events.find((e) => e.type === "request/error")).toMatchObject({
          request: l.events.findIndex((e) => e.type === "request"),
          kind: "overflow",
        });
        expect(replies).toEqual(["Recovered"]);
        expect(sent[1]?.at(-1)?.role).toBe("user");
        expect(billed[0]).toMatchObject({ inputTokens: 99_000, outputTokens: 0 });
      } else {
        expect(outcome).toEqual({
          stopped: "Response incomplete: generation reached the token or context limit.",
        });
        expect(sent).toHaveLength(1);
        expect(replies).toEqual([output ? "Partial" : ""]);
      }
    }
  });

  it("溢出但压缩无进展:原样抛出", async () => {
    const l = log();
    const provider: Provider = {
      model: "fake",
      async complete() {
        throw new Error("maximum context length exceeded");
      },
    };
    await expect(
      runTurn({
        log: l,
        provider,
        tools: [],
        compaction: {
          strategy: async () => null, // 无能为力的策略
          window: 100000,
          reserveTokens: 100,
        },
      }),
    ).rejects.toThrow("maximum context length");
    let requests = 0;
    let compactions = 0;
    const nativeLog = log();
    await expect(
      runTurn({
        log: nativeLog,
        tools: [],
        provider: {
          model: "fake",
          nativeSource: {
            protocol: "openai-responses",
            provider: "fixture",
            endpoint: "fixture",
            model: "fake",
          },
          async complete() {
            requests++;
            throw new Error("maximum context length exceeded");
          },
          async compact() {
            compactions++;
            return {
              window: {
                protocol: "openai-responses",
                provider: "fixture",
                endpoint: "fixture",
                model: "fake",
                output: [{ type: "compaction", encrypted_content: "opaque" }],
              },
            };
          },
        },
        compaction: { strategy: nativeCompact(), window: 100000, trigger: "manual" },
      }),
    ).rejects.toThrow("maximum context length");
    expect(requests).toBe(2);
    expect(compactions).toBe(1);

    const vetoed = log();
    const overflow = new Error("maximum context length exceeded");
    let vetoRequests = 0;
    let vetoStrategies = 0;
    let terminal: unknown;
    await expect(
      runTurn({
        log: vetoed,
        tools: [],
        facts: { date: false },
        provider: {
          model: "fake",
          async complete() {
            vetoRequests++;
            throw overflow;
          },
        },
        beforeCompaction(input) {
          expect(input).toMatchObject({
            reason: "overflow",
            boundary: "overflow",
            willRetry: true,
          });
          return { action: "veto" };
        },
        onTerminalFailure(failure) {
          terminal = failure.error;
        },
        compaction: {
          window: 100000,
          async strategy() {
            vetoStrategies++;
            return null;
          },
        },
      }),
    ).rejects.toBe(overflow);
    expect(terminal).toBe(overflow);
    expect(vetoRequests).toBe(1);
    expect(vetoStrategies).toBe(0);
    expect(vetoed.events.some((event) => event.type === "compaction")).toBe(false);
  });

  it("应用条件控制是否保留候选;完整但变长的摘要不能触发溢出重发", async () => {
    const events = ev([
      { type: "session/start", model: "m", system: "system" },
      { type: "user/message", text: "Keep this request" },
      { type: "assistant/message", text: "x".repeat(2000), toolCalls: [], stopReason: "end" },
      { type: "assistant/message", text: "x".repeat(2000), toolCalls: [], stopReason: "end" },
      { type: "user/message", text: "Continue" },
    ]);
    for (const acceptance of ["reduced", "smaller", "complete"] as const) {
      for (const length of [3800, 4500]) {
        const log = new EventLog();
        for (const event of events) log.append(event);
        let calls = 0;
        await runTurn({
          log,
          provider: {
            model: "summary",
            async complete({ messages: _messages }, _tools, options) {
              calls++;
              expect(options?.maxTokens).toBe(512);
              return { text: "s".repeat(length), toolCalls: [], stopReason: "end" };
            },
          },
          tools: [],
          manualCompaction: "",
          compaction: {
            strategy: llmSummarize({ acceptance, maxTokens: 512 }),
            acceptance,
            window: 100000,
            preservation: () => 4,
          },
        });
        expect(calls).toBe(1);
        const applied = acceptance === "complete" || (acceptance === "smaller" && length === 3800);
        expect(log.events.some((event) => event.type === "compaction")).toBe(applied);
        expect(log.events.find((event) => event.type === "request")).toMatchObject({
          reason: "compaction",
          maxTokens: 512,
        });
        expect(log.events.slice(0, events.length)).toEqual(events);
      }
    }

    const log = new EventLog();
    for (const event of events) log.append(event);
    let calls = 0;
    await expect(
      runTurn({
        log,
        provider: {
          model: "m",
          async complete({ messages: _messages }, _tools, options) {
            calls++;
            if (calls === 1) throw new Error("maximum context length exceeded");
            // 显式 0 继承 provider,不能恢复为内置摘要上限。
            expect(options?.maxTokens).toBeUndefined();
            return { text: "s".repeat(4500), toolCalls: [], stopReason: "end" };
          },
        },
        tools: [],
        compaction: {
          strategy: llmSummarize({ maxTokens: 0 }),
          acceptance: "complete",
          window: 100000,
          preservation: () => 4,
        },
      }),
    ).rejects.toThrow("maximum context length");
    expect(calls).toBe(2);
    expect(log.events.some((event) => event.type === "compaction")).toBe(true);
    expect(
      log.events.filter((event) => event.type === "request").map((event) => event.reason),
    ).toEqual(["turn", "compaction"]);
  });

  it("文件日志的文字摘要以一行指针结尾:行号对应真实日志,再次压缩只剩新范围,关闭或无路径不加", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-pointer-"));
    const journal = join(dir, "session.jsonl");
    const marker = "[Original history for this summary";
    const log = new EventLog(journal);
    const memory = new EventLog();
    try {
      for (const target of [log, memory])
        for (const event of ev([
          { type: "session/start", at: "t", model: "m", system: "system" },
          { type: "user/message", at: "t", text: "Keep this request" },
          {
            type: "assistant/message",
            at: "t",
            text: "a".repeat(2000),
            toolCalls: [],
            stopReason: "end",
          },
          {
            type: "assistant/message",
            at: "t",
            text: "b".repeat(2000),
            toolCalls: [],
            stopReason: "end",
          },
          { type: "user/message", at: "t", text: "Continue" },
        ]))
          target.append(event);
      const sent: string[] = [];
      const compact = async (
        target: EventLog,
        strategy: typeof llmSummarize | typeof checkpointSummary,
        reply: string,
        logPointer?: boolean,
      ) => {
        for (const event of ev([
          {
            type: "assistant/message",
            at: "t",
            text: "c".repeat(2000),
            toolCalls: [],
            stopReason: "end",
          },
          { type: "user/message", at: "t", text: "Next" },
        ]))
          if (target.events.length > 5) target.append(event);
        const keep = target.events.length - 1;
        await runTurn({
          log: target,
          provider: {
            model: "summary",
            async complete({ messages }) {
              sent.push(JSON.stringify(messages));
              return { text: reply, toolCalls: [], stopReason: "end" };
            },
          },
          tools: [],
          manualCompaction: "",
          compaction: {
            strategy: strategy(),
            window: 100000,
            preservation: () => keep,
            ...(logPointer !== undefined && { logPointer }),
          },
        });
        return target.events.filter((event) => event.type === "compaction").at(-1);
      };
      const first = await compact(log, llmSummarize, "First summary");
      const n = first?.coversUpTo ?? 0;
      expect(first?.summary).toBe(`First summary\n\n${logPointerLine(journal, n)}`);
      // 事件下标 i 是第 i+1 行:第 1..N 行正好是被覆盖终点之前的全部事件。
      const lines = readFileSync(journal, "utf8")
        .split("\n")
        .slice(0, n)
        .map((line) => JSON.parse(line));
      expect(lines).toEqual(log.events.slice(0, n));
      expect(lines.at(-1)).toMatchObject({ text: "b".repeat(2000) });

      // 模型照抄旧指针也只保留按新覆盖范围生成的一行;旧行不进入摘要模型的输入。
      for (const strategy of [llmSummarize, checkpointSummary]) {
        const previous = log.events.filter((event) => event.type === "compaction").at(-1);
        sent.length = 0;
        const next = await compact(
          log,
          strategy,
          `Updated summary\n\n${previous?.summary?.split("\n\n").at(-1)}`,
        );
        expect(next?.coversUpTo).toBeGreaterThan(previous?.coversUpTo ?? 0);
        expect(next?.summary?.split(marker)).toHaveLength(2);
        expect(next?.summary?.endsWith(logPointerLine(journal, next?.coversUpTo ?? 0))).toBe(true);
        expect(sent.join("")).not.toContain(marker);
      }
      expect(sent.join("")).toContain("<previous-summary>");

      expect((await compact(log, llmSummarize, "Off", false))?.summary).toBe("Off");
      expect((await compact(memory, llmSummarize, "Memory"))?.summary).toBe("Memory");
    } finally {
      log.recording?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
