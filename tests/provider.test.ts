import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../src/events.js";
import { deriveMessages } from "../src/messages.js";
import type { GenerationUpdate } from "../src/provider.js";
import { feedChunk, finishAcc, newAcc, toWire } from "../src/providers/openai-chat.js";

// SSE 累积是纯函数,不碰网络即可测:这是把流解析从 fetch 里拆出来的全部理由。
describe("stream accumulation", () => {
  it("正文与可见拒绝按到达顺序拼接 + finish_reason=stop → end", () => {
    const acc = newAcc();
    expect(feedChunk(acc, { choices: [{ delta: { content: "你" } }] })).toBe("你");
    expect(feedChunk(acc, { choices: [{ delta: { content: "好" } }] })).toBe("好");
    feedChunk(acc, { choices: [{ delta: {}, finish_reason: "stop" }] });
    feedChunk(acc, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } });

    const turn = finishAcc(acc, false);
    expect(turn).toEqual({
      text: "你好",
      toolCalls: [],
      stopReason: "end",
      usage: { inputTokens: 10, outputTokens: 2 },
      extras: { finish_reason: "stop" },
    });
    for (const prefix of ["", "说明："]) {
      const refusal = newAcc();
      expect(
        feedChunk(refusal, { choices: [{ delta: { content: prefix, refusal: "不能" } }] }),
      ).toBe(`${prefix}不能`);
      expect(feedChunk(refusal, { choices: [{ delta: { refusal: "提供" } }] })).toBe("提供");
      feedChunk(refusal, { choices: [{ delta: {}, finish_reason: "stop" }] });
      expect(finishAcc(refusal, false)).toMatchObject({
        text: `${prefix}不能提供`,
        toolCalls: [],
        stopReason: "end",
      });
    }
  });

  it("tool_calls 按 index 分片累积,参数 JSON 跨 chunk 拼合", () => {
    const acc = newAcc();
    const updates: GenerationUpdate[] = [];
    const stream = (update: GenerationUpdate) => updates.push(update);
    feedChunk(
      acc,
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: '{"pa' } },
                { index: 1, id: "c2", function: { name: "echo", arguments: '{"text":"' } },
              ],
            },
          },
        ],
      },
      stream,
    );
    feedChunk(
      acc,
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 1, function: { arguments: '你好"}' } },
                { index: 0, id: "c1", function: { name: "read" } },
                { index: 0, function: { arguments: 'th":"a.txt"}' } },
              ],
            },
          },
        ],
      },
      stream,
    );
    feedChunk(acc, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });

    const turn = finishAcc(acc, false);
    expect(turn.stopReason).toBe("tool");
    expect(turn.toolCalls).toEqual([
      { id: "c1", name: "read", args: { path: "a.txt" } },
      { id: "c2", name: "echo", args: { text: "你好" } },
    ]);
    expect(
      updates.filter((update) => update.type === "tool/start").map((update) => update.index),
    ).toEqual([0, 1]);
    expect(updates).toContainEqual({
      type: "tool/delta",
      index: 0,
      id: "c1",
      name: "read",
      delta: "",
    });
    for (const [index, input] of [
      [0, '{"path":"a.txt"}'],
      [1, '{"text":"你好"}'],
    ] as const) {
      expect(
        updates
          .filter((update) => update.type === "tool/delta" && update.index === index)
          .map((update) => (update.type === "tool/delta" ? update.delta : ""))
          .join(""),
      ).toBe(input);
    }
  });

  it("并行调用共用一个 index 时不拼到一起;同一调用换 id、重发名字时不拆开", () => {
    type Delta = { index?: number; id?: string; function: { name?: string; arguments?: string } };
    const calls = (...deltas: Delta[]) => {
      const acc = newAcc();
      for (const delta of deltas) feedChunk(acc, { choices: [{ delta: { tool_calls: [delta] } }] });
      feedChunk(acc, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
      return finishAcc(acc, false).toolCalls.map((call) => [call.name, call.args]);
    };
    // Ollama:每个并行调用都写 index 0,各有新 id;后面不带 id 的分片归最近那个。
    expect(
      calls(
        { index: 0, id: "a", function: { name: "read", arguments: '{"path":"a"}' } },
        { index: 0, id: "b", function: { name: "read", arguments: '{"path":' } },
        { index: 0, function: { arguments: '"b"}' } },
        { index: 1, id: "c", function: { name: "bash", arguments: "{}" } },
      ),
    ).toEqual([
      ["read", { path: "a" }],
      ["read", { path: "b" }],
      ["bash", {}],
    ]);
    // 旧版 vLLM:同一调用的每一块都换随机 id,只有第一块带名字;index 也不一定从 0 起。
    expect(
      calls(
        { index: 1, id: "x1", function: { name: "read", arguments: '{"path":' } },
        { index: 1, id: "x2", function: { arguments: '"a"}' } },
      ),
    ).toEqual([["read", { path: "a" }]]);
    // 每一块都重发同一个 id 与整个名字,带不带 index 都一样。
    for (const at of [{ index: 0 }, {}])
      expect(
        calls(
          { ...at, id: "a", function: { name: "read", arguments: '{"path":' } },
          { ...at, id: "a", function: { name: "read", arguments: '"a"}' } },
        ),
      ).toEqual([["read", { path: "a" }]]);
    // 不带 index、每个完整调用都用同一个 id:各是各的调用。
    expect(
      calls(
        { id: "call_0", function: { name: "read", arguments: '{"path":"a"}' } },
        { id: "call_0", function: { name: "read", arguments: '{"path":"b"}' } },
        { id: "call_0", function: { name: "bash", arguments: "{}" } },
      ),
    ).toEqual([
      ["read", { path: "a" }],
      ["read", { path: "b" }],
      ["bash", {}],
    ]);
  });

  it("参数 JSON 残缺不抛错,包成 __unparsed 交给工具层回喂", () => {
    const acc = newAcc();
    feedChunk(acc, {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: "c1", function: { name: "read", arguments: '{"broken' } }],
          },
        },
      ],
    });
    expect(() => finishAcc(acc, false)).toThrow("stream ended without finish_reason");
    feedChunk(acc, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    const turn = finishAcc(acc, false);
    expect(turn.toolCalls[0]?.args).toEqual({ __unparsed: '{"broken' });
    // 无参工具送来空参数串:与另外两家一样当成 {}
    const empty = newAcc();
    feedChunk(empty, {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "now", arguments: "" } }] },
          finish_reason: "tool_calls",
        },
      ],
    });
    expect(finishAcc(empty, false).toolCalls[0]?.args).toEqual({});
  });

  it("流的结束:[DONE] 无 finish_reason 按工具调用推断;error 未开始工具调用才可重试", () => {
    const text = newAcc();
    feedChunk(text, { choices: [{ delta: { content: "hi" } }] });
    expect(() => finishAcc(text, false)).toThrow("stream ended without finish_reason");
    text.done = true;
    expect(finishAcc(text, false)).toMatchObject({ text: "hi", stopReason: "end" });
    // 有的网关把结束理由写成大写。
    feedChunk(text, { choices: [{ delta: {}, finish_reason: "LENGTH" }] });
    expect(finishAcc(text, false)).toMatchObject({ stopReason: "length" });
    const tool = newAcc();
    feedChunk(tool, {
      choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "now" } }] } }],
    });
    tool.done = true;
    expect(finishAcc(tool, false)).toMatchObject({ stopReason: "tool", toolCalls: [{ id: "c1" }] });

    const failed = newAcc();
    feedChunk(failed, { choices: [{ delta: { content: "par" }, finish_reason: "error" }] });
    expect(() => finishAcc(failed, false)).toThrow(expect.objectContaining({ retryable: true }));
    feedChunk(failed, {
      choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "now" } }] } }],
    });
    expect(() => finishAcc(failed, false)).toThrow(expect.objectContaining({ retryable: false }));

    // 说要调用工具却没有调用:没有文字时重来,有文字时照常结束;空的 stop 不算失败。
    const lost = newAcc();
    feedChunk(lost, { choices: [{ delta: { content: "" }, finish_reason: "tool_calls" }] });
    expect(() => finishAcc(lost, false)).toThrow(expect.objectContaining({ retryable: true }));
    feedChunk(lost, { choices: [{ delta: { content: "hi" } }] });
    expect(finishAcc(lost, false)).toMatchObject({ text: "hi", stopReason: "end" });
    const empty = newAcc();
    feedChunk(empty, { choices: [{ delta: {}, finish_reason: "stop" }] });
    expect(finishAcc(empty, false)).toMatchObject({ text: "", stopReason: "end" });
  });

  it("推理字段:先读配置的字段再读常见写法;别的模型产生的推理不回传", () => {
    for (const [field, configured] of [
      ["reasoning", undefined],
      ["reasoning_text", undefined],
      ["thinking", "thinking"],
    ] as const) {
      const acc = newAcc();
      feedChunk(
        acc,
        { choices: [{ delta: { [field]: "想", reasoning_content: "" } }] },
        undefined,
        configured,
      );
      feedChunk(acc, { choices: [{ delta: { content: "答" }, finish_reason: "stop" }] });
      expect(finishAcc(acc, false).reasoning).toBe("想");
    }

    const events: AgentEvent[] = [
      { type: "user/message", at: "", text: "q" },
      {
        type: "request",
        at: "",
        model: "claude",
        messages: 1,
        tools: [],
        estimatedTokens: 0,
        reason: "turn",
      },
      {
        type: "assistant/message",
        at: "",
        request: 1,
        text: "a",
        toolCalls: [],
        stopReason: "end",
        reasoning: "Claude thinking",
        reasoningKind: "summary",
      },
      { type: "user/message", at: "", text: "q2" },
      {
        type: "request",
        at: "",
        model: "deepseek",
        messages: 3,
        tools: [],
        estimatedTokens: 0,
        reason: "turn",
      },
      {
        type: "assistant/message",
        at: "",
        request: 4,
        text: "b",
        toolCalls: [],
        stopReason: "end",
        reasoning: "own thinking",
        reasoningKind: "full",
      },
    ];
    const wire = toWire(deriveMessages(events), "reasoning_content", "deepseek").messages;
    expect(wire.filter((m) => m.role === "assistant").map((m) => m.reasoning_content)).toEqual([
      "",
      "own thinking",
    ]);
  });

  it("aborted:保留半截文本,丢弃未完成的 toolCalls", () => {
    const acc = newAcc();
    feedChunk(acc, { choices: [{ delta: { content: "我正在" } }] });
    feedChunk(acc, {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{" } }],
          },
        },
      ],
    });
    const turn = finishAcc(acc, true);
    expect(turn).toMatchObject({ text: "我正在", toolCalls: [], stopReason: "aborted" });
  });
});
