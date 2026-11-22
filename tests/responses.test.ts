import { textResult } from "../src/tool-result.js";
// OpenAI Responses 适配器:推理项(摘要给人看、密文回传)、input 项翻译、流式累积、假服务器全链路;
// 推理来源标记(full / summary)与字段清单表。

import { writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { receivedBlocks } from "../cli/inspector-bodies.js";
import { collectRequests } from "../cli/inspector-requests.js";
import { readRequestRecording } from "../cli/session-records.js";
import { createProvider, loadConfig } from "../src/config.js";
import { EventLog } from "../src/log.js";
import { runTurn } from "../src/loop.js";
import { deriveMessages } from "../src/messages.js";
import type { GenerationUpdate, NativeWindow, PreparedInput } from "../src/provider.js";
import {
  ANTHROPIC_FIELDS,
  feedAnthropicEvent,
  finishAnthropicAcc,
  newAnthropicAcc,
} from "../src/providers/anthropic.js";
import { ProviderError } from "../src/providers/errors.js";
import type { HttpRecorder } from "../src/providers/http.js";
import {
  feedChunk,
  finishAcc,
  newAcc,
  OPENAI_COMPAT_FIELDS,
} from "../src/providers/openai-chat.js";
import {
  feedResponsesEvent,
  finishResponsesAcc,
  newResponsesAcc,
  OPENAI_RESPONSES_FIELDS,
  openaiResponses,
  type ResponsesEvent,
  toResponsesInput,
} from "../src/providers/openai-responses.js";
import { defineTool } from "../src/tools.js";
import { testDirectory } from "./helpers/setup.js";
import { wsServer } from "./helpers/ws-server.js";

describe("Responses 流式累积", () => {
  it("推理项摘要 + 密文、文本与拒绝、函数调用按 output_index 归位;done 项全量覆盖增量", () => {
    const acc = newResponsesAcc();
    const updates: GenerationUpdate[] = [];
    const feed = (event: ResponsesEvent) =>
      feedResponsesEvent(acc, event, (update) => updates.push(update));
    const message = {
      type: "message",
      id: "msg_1",
      content: [
        { type: "output_text", text: "好" },
        { type: "refusal", refusal: "I cannot help with that request." },
        { type: "output_text", text: " I can explain safer alternatives." },
      ],
    };
    feed({
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "reasoning", id: "rs_1" },
    });
    feed({
      type: "response.reasoning_summary_text.delta",
      output_index: 0,
      delta: "先看目录",
    });
    feed({
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "reasoning",
        id: "rs_1",
        summary: [{ type: "summary_text", text: "先看目录,再读文件" }],
        encrypted_content: "ENC",
      },
    });
    feed({
      type: "response.output_item.added",
      output_index: 1,
      item: { type: "message", id: "msg_1" },
    });
    expect(feed({ type: "response.output_text.delta", output_index: 1, delta: "好" })).toBe("好");
    expect(
      feed({
        type: "response.output_text.done",
        output_index: 1,
        content_index: 0,
        text: "好",
      }),
    ).toBe("");
    expect(
      feed({
        type: "response.refusal.delta",
        output_index: 1,
        content_index: 1,
        delta: "I cannot ",
      }),
    ).toBe("I cannot ");
    expect(
      feed({
        type: "response.refusal.done",
        output_index: 1,
        content_index: 1,
        refusal: "I cannot help with that request.",
      }),
    ).toBe("help with that request.");
    expect(
      feed({
        type: "response.output_item.done",
        output_index: 1,
        item: message,
      }),
    ).toBe(" I can explain safer alternatives.");
    feed({
      type: "response.output_item.added",
      output_index: 2,
      item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "ls" },
    });
    feed({
      type: "response.function_call_arguments.delta",
      output_index: 2,
      delta: '{"path":',
    });
    feed({
      type: "response.output_item.done",
      output_index: 2,
      item: {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "ls",
        arguments: '{"path":"."}',
      },
    });
    expect(
      feed({
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            { type: "reasoning", id: "rs_1" },
            message,
            { type: "function_call", id: "fc_1", call_id: "call_1", name: "ls" },
          ],
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            input_tokens_details: { cached_tokens: 60, cache_write_tokens: 15 },
            output_tokens_details: { reasoning_tokens: 30 },
          },
        },
      }),
    ).toBe("");
    expect(updates.filter((update) => update.type === "tool/start")).toEqual([
      { type: "tool/start", index: 2, id: "call_1", name: "ls" },
    ]);
    expect(
      updates
        .filter((update) => update.type === "tool/delta")
        .map((update) => update.delta)
        .join(""),
    ).toBe('{"path":');
    expect(
      updates
        .flatMap((update) => (update.type === "reasoning/delta" ? [update.delta] : []))
        .join(""),
    ).toBe("先看目录,再读文件");
    const turn = finishResponsesAcc(acc, false, "gpt-5.5");
    expect(turn).toMatchObject({
      text: "好I cannot help with that request. I can explain safer alternatives.",
      toolCalls: [{ id: "call_1", name: "ls", args: { path: "." } }],
      stopReason: "tool",
      usage: {
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 60,
        cacheWriteTokens: 15,
        reasoningTokens: 30,
      },
      reasoning: "先看目录,再读文件",
      reasoningKind: "summary",
      opaque: {
        kind: "openai-reasoning",
        model: "gpt-5.5",
        items: [
          {
            id: "rs_1",
            summary: [{ type: "summary_text", text: "先看目录,再读文件" }],
            encrypted_content: "ENC",
          },
        ],
      },
    });
  });

  it.each(["response.refusal.done", "response.output_item.done", "response.completed"])(
    "只有 %s 携带拒绝正文时补齐显示,后续完整响应不重复正文",
    (type) => {
      const acc = newResponsesAcc();
      const refusal = "I cannot help with that request.";
      const item = { type: "message", id: "msg", content: [{ type: "refusal", refusal }] };
      const completed: ResponsesEvent = {
        type: "response.completed",
        response: {
          status: "completed",
          output: [item],
          usage: { input_tokens: 12, output_tokens: 7 },
        },
      };
      const first =
        type === "response.completed"
          ? completed
          : type === "response.output_item.done"
            ? { type, output_index: 0, item }
            : { type, output_index: 0, content_index: 0, refusal };
      expect(feedResponsesEvent(acc, first)).toBe(refusal);
      expect(feedResponsesEvent(acc, completed)).toBe("");
      expect(finishResponsesAcc(acc, false)).toMatchObject({
        text: refusal,
        toolCalls: [],
        stopReason: "end",
        usage: { inputTokens: 12, outputTokens: 7 },
      });
    },
  );

  it("max_output_tokens 截断 → length;打断 → 无工具调用、无回传物", () => {
    const acc = newResponsesAcc();
    feedResponsesEvent(acc, {
      type: "response.output_item.added",
      output_index: 0,
      item: { type: "reasoning", id: "rs" },
    });
    feedResponsesEvent(acc, {
      type: "response.incomplete",
      response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
    });
    expect(finishResponsesAcc(acc, false).stopReason).toBe("length");
    expect(finishResponsesAcc(acc, true)).not.toHaveProperty("opaque");
  });
});

describe("Responses input 翻译", () => {
  it("system → instructions;assistant 拆成 推理项 → 文本 → 调用;工具结果是 function_call_output;跨模型族丢推理项", () => {
    const opaque = {
      kind: "openai-reasoning",
      model: "gpt-5.5",
      items: [{ id: "rs", summary: [], encrypted_content: "E" }],
    };
    const msgs = [
      { role: "system" as const, content: "S" },
      { role: "user" as const, content: "u" },
      {
        role: "assistant" as const,
        content: "a",
        toolCalls: [{ id: "c1", name: "ls", args: { path: "." } }],
        opaque,
      },
      {
        role: "tool" as const,
        callId: "c1",
        name: "ls",
        content: textResult("").content,
        isError: false,
      },
    ];
    const same = toResponsesInput(msgs, { model: "gpt-5.6" });
    expect(same.instructions).toBe("S");
    expect(same.input.map((i) => i.type)).toEqual([
      "message",
      "reasoning",
      "message",
      "function_call",
      "function_call_output",
    ]);
    expect(same.input[4]).toEqual({
      type: "function_call_output",
      call_id: "c1",
      output: "(empty)",
    });
    const other = toResponsesInput(msgs, { model: "gpt-6.0" });
    expect(other.input.map((i) => i.type)).toEqual([
      "message",
      "message",
      "function_call",
      "function_call_output",
    ]);
  });

  it("wire:扁平工具定义、store: false、reasoning{effort, summary}、max_output_tokens", () => {
    const p = openaiResponses({
      apiKey: "k",
      model: "gpt-5.5",
      maxTokens: 500,
      effortLevels: ["low", "high"],
      extraBody: { reasoning: { effort: "high", summary: "concise" } },
    });
    const body = p.wire?.(
      { messages: [{ role: "user", content: "hi" }] },
      [{ name: "ls", description: "d", parameters: { type: "object" } }],
      {
        effort: "medium",
      },
    ) as Record<string, unknown>;
    expect(body.tools).toEqual([
      { type: "function", name: "ls", description: "d", parameters: { type: "object" } },
    ]);
    expect(body.store).toBe(false);
    // medium 不在支持集合里,向下回退到 low。
    expect(body.reasoning).toEqual({ effort: "low", summary: "concise" });
    expect(p.wire?.({ messages: [] }, [])).toMatchObject({
      reasoning: { effort: "high", summary: "concise" },
    });
    expect(body.max_output_tokens).toBe(500);
    const none = openaiResponses({ apiKey: "k", model: "m", reasoningSummary: "none" }).wire?.(
      { messages: [] },
      [],
    ) as Record<string, unknown>;
    expect(none.reasoning).toBeUndefined();
    // 保留档位:缺省不发字段,long 发 24h;摘要请求不带主动缓存策略。
    expect(none).not.toHaveProperty("prompt_cache_retention");
    const long = openaiResponses({ apiKey: "k", model: "m", cacheRetention: "long" });
    expect(long.wire?.({ messages: [] }, [])).toMatchObject({ prompt_cache_retention: "24h" });
    expect(long.wire?.({ messages: [] }, [], { purpose: "summary" })).not.toHaveProperty(
      "prompt_cache_retention",
    );
  });
});

describe("推理来源标记", () => {
  it("chat completions 的 reasoning_content 是 full;Anthropic 预算模式 full、自适应 summary", () => {
    const acc = newAcc();
    feedChunk(acc, { choices: [{ delta: { reasoning_content: "想" }, finish_reason: "stop" }] });
    expect(finishAcc(acc, false)).toMatchObject({ reasoning: "想", reasoningKind: "full" });
    const a = newAnthropicAcc();
    feedAnthropicEvent(a, {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking" },
    });
    feedAnthropicEvent(a, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "t" },
    });
    feedAnthropicEvent(a, { type: "message_delta", delta: { stop_reason: "end_turn" } });
    expect(finishAnthropicAcc(a, false, "m", { mode: "budget" }).reasoningKind).toBe("full");
    expect(finishAnthropicAcc(a, false, "m", { mode: "adaptive" }).reasoningKind).toBe("summary");
    expect(finishAnthropicAcc(a, false, "m").reasoningKind).toBe("summary");
  });

  it("reasoningKind 经投影原样回到消息", () => {
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "m", system: "s" });
    log.append({
      type: "assistant/message",
      at: "",
      text: "",
      toolCalls: [],
      stopReason: "end",
      reasoning: "r",
      reasoningKind: "summary",
    });
    expect(deriveMessages(log.events)[1]).toMatchObject({
      reasoning: "r",
      reasoningKind: "summary",
    });
  });
});

describe("字段清单表", () => {
  it("三个适配器都带 fields,三张表非空,且 provider 对象暴露它", () => {
    for (const f of [OPENAI_COMPAT_FIELDS, ANTHROPIC_FIELDS, OPENAI_RESPONSES_FIELDS]) {
      expect(f.sends.length).toBeGreaterThan(3);
      expect(f.reads.length).toBeGreaterThan(3);
      expect(f.ignores.length).toBeGreaterThan(0);
    }
    expect(openaiResponses({ apiKey: "k", model: "m" }).fields?.protocol).toBe("openai-responses");
  });
});

describe("Responses 假服务器全链路", () => {
  it("Responses 全链路:推理回传、可见拒绝与用量;失败终止不执行工具", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const refusal = "I cannot help with that request.";
    const refusalItem = { type: "message", id: "m", content: [{ type: "refusal", refusal }] };
    let failed: "failed" | "incomplete" | undefined;
    let failedRequest = 0;
    const sse = (res: http.ServerResponse, events: unknown[]) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of events)
        res.write(`event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    };
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        calls.push({ url: req.url ?? "", body: JSON.parse(raw) });
        if (failed && calls.length === failedRequest) {
          sse(res, [
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "function_call",
                id: "unsafe",
                call_id: "unsafe",
                name: "echo",
                arguments: '{"s":"must not execute"}',
              },
            },
            {
              type: `response.${failed}`,
              response: {
                status: failed,
                ...(failed === "incomplete" && {
                  incomplete_details: { reason: "max_time_limit" },
                }),
              },
            },
          ]);
          return;
        }
        if (calls.length === 1) {
          sse(res, [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { type: "reasoning", id: "rs_1" },
            },
            { type: "response.reasoning_summary_text.delta", output_index: 0, delta: "看看" },
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                type: "reasoning",
                id: "rs_1",
                summary: [{ type: "summary_text", text: "看看" }],
                encrypted_content: "ENC1",
              },
            },
            {
              type: "response.output_item.added",
              output_index: 1,
              item: { type: "function_call", id: "fc", call_id: "c1", name: "echo" },
            },
            { type: "response.function_call_arguments.delta", output_index: 1, delta: '{"s":"x"}' },
            {
              type: "response.output_item.done",
              output_index: 1,
              item: {
                type: "function_call",
                id: "fc",
                call_id: "c1",
                name: "echo",
                arguments: '{"s":"x"}',
              },
            },
            {
              type: "response.completed",
              response: {
                status: "completed",
                usage: {
                  input_tokens: 50,
                  output_tokens: 10,
                  output_tokens_details: { reasoning_tokens: 5 },
                },
              },
            },
          ]);
        } else {
          sse(res, [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { type: "message", id: "m" },
            },
            {
              type: "response.refusal.delta",
              output_index: 0,
              content_index: 0,
              delta: "I cannot ",
            },
            {
              type: "response.refusal.delta",
              output_index: 0,
              content_index: 0,
              delta: "help with that request.",
            },
            { type: "response.refusal.done", output_index: 0, content_index: 0, refusal },
            { type: "response.output_item.done", output_index: 0, item: refusalItem },
            {
              type: "response.completed",
              response: {
                status: "completed",
                output: [refusalItem],
                usage: { input_tokens: 12, output_tokens: 7 },
              },
            },
          ]);
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const dir = testDirectory("ak-resp-");
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        default: "gpt-5.5",
        providers: {
          openai: {
            protocol: "openai-responses",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "k",
            models: ["gpt-5.5"],
          },
        },
      }),
    );
    const { config } = loadConfig(cfgPath);
    const provider = createProvider(
      {
        providerName: "openai",
        provider: config.providers.openai as never,
        model: "gpt-5.5",
        contextWindow: 1000,
      },
      "k",
    );
    let executions = 0;
    const echo = defineTool({
      name: "echo",
      description: "",
      parameters: Type.Object({ s: Type.String() }),
      async execute(a) {
        executions++;
        return textResult(a.s);
      },
    });
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "gpt-5.5", system: "sys" });
    log.append({ type: "user/message", at: "", text: "go" });
    let visible = "";
    try {
      expect(
        await runTurn({
          log,
          provider,
          tools: [echo],
          onStream: (update) => {
            if (update.type === "text/delta") visible += update.delta;
          },
        }),
      ).toBe("idle");
      expect(visible).toBe(refusal);
      expect(calls).toHaveLength(2);
      expect(log.events.filter((event) => event.type === "assistant/message").at(-1)).toMatchObject(
        {
          text: refusal,
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 12, outputTokens: 7 },
        },
      );
      expect(executions).toBe(1);
      for (const outcome of ["failed", "incomplete"] as const) {
        failed = outcome;
        const previous = calls.length;
        failedRequest = previous + 1;
        const failure = new EventLog();
        failure.append({ type: "session/start", at: "", model: "gpt-5.5", system: "sys" });
        failure.append({ type: "user/message", at: "", text: "go" });
        await expect(runTurn({ log: failure, provider, tools: [echo] })).rejects.toThrow(
          outcome === "failed" ? "response failed" : "max_time_limit",
        );
        expect(calls.length).toBe(previous + 1);
        expect(executions).toBe(1);
        expect(failure.events.find((event) => event.type === "request/error")).toMatchObject({
          kind: "stream",
        });
        expect(failure.events.find((event) => event.type === "request/error")).not.toHaveProperty(
          "body",
        );
        expect(
          failure.events.some(
            (event) => event.type === "tool/result" || event.type === "assistant/message",
          ),
        ).toBe(false);
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(calls[0]?.url).toBe("/responses");
    expect(calls[0]?.body.instructions).toBe("sys");
    // 第二次请求把推理项(含密文)原样放回,位于函数调用之前,然后是函数结果。
    const input2 = calls[1]?.body.input as { type: string; encrypted_content?: string }[];
    expect(input2.map((i) => i.type)).toEqual([
      "message",
      "reasoning",
      "function_call",
      "function_call_output",
    ]);
    expect(input2[1]?.encrypted_content).toBe("ENC1");
    const first = log.events.find((e) => e.type === "assistant/message");
    expect(first).toMatchObject({
      reasoning: "看看",
      reasoningKind: "summary",
      usage: { reasoningTokens: 5 },
    });
  });
});

describe("Responses 独立原生压缩", () => {
  it("WebSocket 传输:复用连接并在连接内续接,只发新增项;改写过的历史、找不到上一响应、握手失败与取消各有去处", async () => {
    type Create = Record<string, unknown> & { input: { role?: string; type?: string }[] };
    const creates: Create[] = [];
    let notFoundOnce = false;
    let limitOnce = false;
    let hold = false;
    let dropMidStream = false;
    let rejectHandshake = false;
    let handshakes = 0;
    let httpRequests = 0;
    const answer = (n: number) => [
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: `m${n}` },
      },
      { type: "response.output_text.delta", output_index: 0, delta: `A${n}` },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: { type: "message", id: `m${n}`, content: [{ type: "output_text", text: `A${n}` }] },
      },
      {
        type: "response.completed",
        response: {
          id: `resp_${n}`,
          status: "completed",
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      },
    ];
    const server = await wsServer(
      (socket, message) => {
        creates.push(message as Create);
        if (notFoundOnce && message.previous_response_id) {
          notFoundOnce = false;
          socket.send({
            type: "error",
            status: 400,
            error: {
              type: "invalid_request_error",
              code: "previous_response_not_found",
              message: "gone",
            },
          });
          return;
        }
        if (limitOnce) {
          limitOnce = false;
          socket.send({
            type: "error",
            status: 400,
            error: {
              type: "invalid_request_error",
              code: "websocket_connection_limit_reached",
              message: "connection limit reached",
            },
          });
          return;
        }
        const events = answer(creates.length);
        if (dropMidStream) {
          dropMidStream = false;
          for (const event of events.slice(0, 2)) socket.send(event);
          socket.close();
          return;
        }
        // hold:只发前两个事件,留着等取消。
        for (const event of hold ? events.slice(0, 2) : events) socket.send(event);
      },
      {
        reject: () => {
          handshakes += 1;
          return rejectHandshake;
        },
        onHttp: (_req, res) => {
          httpRequests += 1;
          res.writeHead(200, { "content-type": "text/event-stream" });
          for (const event of answer(100 + httpRequests))
            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          res.end();
        },
      },
    );
    const system = { role: "system" as const, content: "sys" };
    const user = (content: string) => ({ role: "user" as const, content });
    const said = (content: string) => ({ role: "assistant" as const, content, toolCalls: [] });
    try {
      const cached = openaiResponses({
        baseUrl: server.url,
        apiKey: "fixture-key",
        model: "gpt-fixture",
        transport: "websocket-cached",
      });
      const deltas: string[] = [];
      const first = await cached.complete({ messages: [system, user("one")] }, [], {
        onStream: (update) => {
          if (update.type === "text/delta") deltas.push(update.delta);
        },
      });
      expect(first).toMatchObject({ text: "A1", stopReason: "end", usage: { inputTokens: 5 } });
      expect(deltas).toEqual(["A1"]);
      expect(server.connections[0]?.headers.authorization).toBe("Bearer fixture-key");
      expect(creates[0]).toMatchObject({
        type: "response.create",
        model: "gpt-fixture",
        store: false,
      });
      expect(creates[0]).not.toHaveProperty("stream");
      expect(creates[0]).not.toHaveProperty("previous_response_id");
      expect(creates[0]?.input).toHaveLength(1);

      // 历史是上次输入加上次回答的延伸:同一条连接,只发新增的一项。
      const history = [system, user("one"), said("A1"), user("two")];
      await cached.complete({ messages: history }, []);
      expect(server.connections).toHaveLength(1);
      expect(creates[1]).toMatchObject({ previous_response_id: "resp_1" });
      expect(creates[1]?.input).toEqual([expect.objectContaining({ role: "user" })]);

      // 上一条回答被改写过:服务端缓存的不是日志里的内容,发完整输入。
      await cached.complete({ messages: [...history, said("A2 edited"), user("three")] }, []);
      expect(creates[2]).not.toHaveProperty("previous_response_id");
      expect(creates[2]?.input).toHaveLength(5);

      // 服务端说找不到上一次响应:用完整输入重发一次,调用者只看到成功。
      notFoundOnce = true;
      const recovered = await cached.complete(
        { messages: [...history, said("A2 edited"), user("three"), said("A3"), user("four")] },
        [],
      );
      expect(recovered.text).toBe("A5");
      expect(creates[3]).toMatchObject({ previous_response_id: "resp_3" });
      expect(creates[4]).not.toHaveProperty("previous_response_id");
      expect(creates[4]?.input).toHaveLength(7);

      // 取消:保留已收到的文字,关闭连接;下一次请求重新握手并发完整输入。
      hold = true;
      const abort = new AbortController();
      const cancelled = cached.complete({ messages: [system, user("stop me")] }, [], {
        signal: abort.signal,
        onStream: (update) => {
          if (update.type === "text/delta") abort.abort();
        },
      });
      await expect(cancelled).resolves.toMatchObject({ text: "A6", stopReason: "aborted" });
      hold = false;
      const before = server.connections.length;
      await cached.complete({ messages: [system, user("stop me"), said("A6"), user("again")] }, []);
      expect(server.connections.length).toBe(before + 1);
      expect(creates.at(-1)).not.toHaveProperty("previous_response_id");

      // 连接到了时限:换一条连接用完整输入重发;日志里仍是一次请求、一条回答,两次线路都留着。
      const file = join(testDirectory("ws-limit-"), "session.jsonl");
      const log = new EventLog(file);
      try {
        log.append({ type: "user/message", at: "t", text: "one" });
        await runTurn({ log, provider: cached, tools: [] });
        log.append({ type: "user/message", at: "t", text: "two" });
        const sent = creates.length;
        const open = server.connections.length;
        limitOnce = true;
        const visible: string[] = [];
        await runTurn({
          log,
          provider: cached,
          tools: [],
          onStream: (update) => {
            if (update.type === "text/delta") visible.push(update.delta);
          },
        });
        expect(server.connections.length).toBe(open + 1);
        expect(creates.slice(sent)).toHaveLength(2);
        expect(creates[sent]).toHaveProperty("previous_response_id");
        expect(creates[sent + 1]).not.toHaveProperty("previous_response_id");
        expect(creates[sent + 1]?.input).toHaveLength(3);
        const answerText = `A${sent + 2}`;
        expect(visible).toEqual([answerText]);
        expect(log.events.filter((e) => e.type === "assistant/message").map((e) => e.text)).toEqual(
          [`A${sent}`, answerText],
        );
        await log.checkpoint();
        const request = collectRequests(log.events).at(-1);
        if (!request) throw new Error("missing request record");
        expect(collectRequests(log.events)).toHaveLength(2);
        const saved = readRequestRecording(file, log.events, request.index);
        expect(saved?.attempts?.map((attempt) => [attempt.status, attempt.state])).toEqual([
          [101, "complete"],
          [101, "complete"],
        ]);
        expect(saved?.bodies.map((sentBody) => JSON.parse(sentBody).type)).toEqual([
          "response.create",
          "response.create",
        ]);
        // 检视器的响应正文按帧一行原样显示:第一次是错误帧,第二次以完成帧收尾。
        const frames = receivedBlocks(request, saved)
          .filter((block) => block.id.startsWith("http-"))
          .map((block) => block.lines().filter(Boolean));
        expect(frames[0]).toHaveLength(1);
        expect(frames[0]?.[0]).toContain("websocket_connection_limit_reached");
        expect(frames[1]).toHaveLength(answer(0).length);
        expect(JSON.parse(frames[1]?.at(-1) ?? "")).toMatchObject({ type: "response.completed" });
      } finally {
        log.recording?.dispose();
      }

      // 换了模型:同一适配器里请求被改写到另一个模型,或换成另一个适配器,都不接上一次响应,发完整输入。
      const chain = [system, user("m1")];
      await cached.complete({ messages: chain }, []);
      const extended = [...chain, said(`A${creates.length}`), user("m2")];
      await cached.complete({ messages: extended }, [], {
        rewrite: ({ body }) => ({ body: { ...(body as object), model: "gpt-other" } }),
      });
      expect(creates.at(-1)).toMatchObject({ model: "gpt-other" });
      expect(creates.at(-1)).not.toHaveProperty("previous_response_id");
      expect(creates.at(-1)?.input).toHaveLength(3);
      const switched = openaiResponses({
        baseUrl: server.url,
        apiKey: "fixture-key",
        model: "gpt-switched",
        transport: "websocket-cached",
      });
      const connectionsBefore = server.connections.length;
      await switched.complete(
        { messages: [...extended, said(`A${creates.length}`), user("m3")] },
        [],
      );
      expect(server.connections.length).toBe(connectionsBefore + 1);
      expect(creates.at(-1)).toMatchObject({ model: "gpt-switched" });
      expect(creates.at(-1)).not.toHaveProperty("previous_response_id");
      expect(creates.at(-1)?.input).toHaveLength(5);

      // 开始应答之后断线:auto 不换 SSE 重来,也不重试;已显示的文字只有一份,错误照流中断上报。
      const steady = openaiResponses({
        baseUrl: server.url,
        apiKey: "k",
        model: "gpt-fixture",
        transport: "auto",
      });
      const sentBefore = creates.length;
      const shown: string[] = [];
      dropMidStream = true;
      await expect(
        steady.complete({ messages: [system, user("drop")] }, [], {
          onStream: (update) => {
            if (update.type === "text/delta") shown.push(update.delta);
          },
        }),
      ).rejects.toMatchObject({
        retryable: false,
        message: expect.stringContaining("WebSocket closed"),
      });
      expect(creates).toHaveLength(sentBefore + 1);
      expect(shown).toEqual([`A${sentBefore + 1}`]);
      expect(httpRequests).toBe(0);
      // 传输没有被降级:下一次仍走 WebSocket,新连接、完整输入。
      const reopened = server.connections.length;
      await steady.complete({ messages: [system, user("drop"), user("after")] }, []);
      expect(httpRequests).toBe(0);
      expect(server.connections.length).toBe(reopened + 1);
      expect(creates.at(-1)).not.toHaveProperty("previous_response_id");

      // 握手被拒:显式 websocket 报可重试的错误;auto 改走 SSE,之后不再尝试握手。
      rejectHandshake = true;
      const strict = openaiResponses({
        baseUrl: server.url,
        apiKey: "k",
        model: "gpt-fixture",
        transport: "websocket",
      });
      await expect(
        strict.complete({ messages: [system, user("x")] }, [], { maxRetries: 0 }),
      ).rejects.toMatchObject({ name: "SocketTransportError", retryable: true });
      const auto = openaiResponses({
        baseUrl: server.url,
        apiKey: "k",
        model: "gpt-fixture",
        transport: "auto",
      });
      const attempts = handshakes;
      expect((await auto.complete({ messages: [system, user("x")] }, [])).text).toBe("A101");
      expect(handshakes).toBe(attempts + 1);
      expect((await auto.complete({ messages: [system, user("y")] }, [])).text).toBe("A102");
      expect(handshakes).toBe(attempts + 1);
    } finally {
      await server.close();
    }
  });

  it("实际HTTP保留完整窗口及录制,同源续做与再压缩只追加新tail,异源在发送前拒绝", async () => {
    const output = [
      { type: "message", role: "user", id: "kept", content: "original", extra: { keep: true } },
      { type: "function_call", call_id: "old", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "old", output: "old result" },
      { type: "compaction", id: "cmp", encrypted_content: "ENC✓", unknown: [1, { x: 2 }] },
      { type: "future_item", data: { opaque: "preserved" } },
    ];
    const calls: { path: string; raw: string; body: Record<string, unknown> }[] = [];
    const captures: { request: string; chunks: Uint8Array[]; end?: string }[] = [];
    const record: HttpRecorder = async (request) => {
      const capture = { request, chunks: [] as Uint8Array[], end: "" };
      captures.push(capture);
      return {
        response: () => {},
        chunk: async (chunk) => {
          capture.chunks.push(chunk);
        },
        end: async (state) => {
          capture.end = state;
        },
      };
    };
    const server = http.createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      calls.push({ path: req.url ?? "", raw, body: JSON.parse(raw) });
      if (calls.length === 1) {
        res.writeHead(503, { "retry-after-ms": "0" });
        res.end("temporarily unavailable");
      } else if (req.url === "/responses/compact") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "response.compaction",
            id: "compact",
            output,
            usage: {
              input_tokens: 100,
              output_tokens: 10,
              input_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 },
              output_tokens_details: { reasoning_tokens: 4 },
            },
            extra: "metadata",
          }),
        );
      } else {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `data: ${JSON.stringify({
            type: "response.completed",
            response: {
              status: "completed",
              output: [{ type: "message", content: [{ type: "output_text", text: "continued" }] }],
            },
          })}\n\n`,
        );
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const provider = openaiResponses({
      apiKey: "fixture",
      model: "m",
      providerName: "configured",
      baseUrl: `${baseUrl}/`,
      maxTokens: 80,
      retry: { maxRetries: 1, sleep: async () => {} },
      extraBody: {
        model: "wrong",
        input: [],
        instructions: "wrong",
        stream: false,
        store: true,
        previous_response_id: "old",
        conversation: "old",
        prompt: { id: "old" },
        context_management: [{ type: "compaction" }],
        background: true,
        text: { format: { type: "text" } },
        prompt_cache_key: "ordinary-cache",
      },
    });
    const initial: PreparedInput = {
      messages: [
        { role: "system", content: "current system" },
        { role: "user", content: "original" },
      ],
    };
    let retries = 0;
    try {
      const result = await provider.compact?.(initial, {
        record,
        onRetry: () => {
          retries++;
        },
      });
      expect(result).toMatchObject({
        window: { protocol: "openai-responses", provider: "configured", model: "m", output },
        usage: {
          inputTokens: 100,
          outputTokens: 10,
          cacheReadTokens: 30,
          cacheWriteTokens: 20,
          reasoningTokens: 4,
        },
        extras: { id: "compact", extra: "metadata" },
      });
      const window = result?.window as NativeWindow;
      expect(window.endpoint).toMatch(/^[a-f0-9]{64}$/);
      expect(retries).toBe(1);
      const input: PreparedInput = {
        native: window,
        messages: [
          { role: "system", content: "current system" },
          { role: "user", content: "next" },
          {
            role: "assistant",
            content: "checking",
            toolCalls: [{ id: "new", name: "read", args: {} }],
          },
          {
            role: "tool",
            callId: "new",
            name: "read",
            content: textResult("new result").content,
            isError: false,
          },
        ],
      };
      const tools = [{ name: "read", description: "Read", parameters: { type: "object" } }];
      const wire = provider.wire?.(input, tools) as Record<string, unknown>;
      expect(wire).toMatchObject({
        model: "m",
        instructions: "current system",
        stream: true,
        store: false,
        text: { format: { type: "text" } },
        prompt_cache_key: "ordinary-cache",
        tools,
      });
      for (const key of [
        "previous_response_id",
        "conversation",
        "prompt",
        "context_management",
        "background",
      ])
        expect(wire).not.toHaveProperty(key);
      const expected = [...output, ...toResponsesInput(input.messages).input];
      expect(wire.input).toEqual(expected);
      expect(provider.wireMap?.(input)).toEqual([-1, 5, 6, 8]);
      expect(await provider.complete(input, tools, { record })).toMatchObject({
        text: "continued",
        stopReason: "end",
      });
      expect((await provider.compact?.(input, { record }))?.window.output).toEqual(output);
      expect(calls.map((call) => call.path)).toEqual([
        "/responses/compact",
        "/responses/compact",
        "/responses",
        "/responses/compact",
      ]);
      expect(calls[0]?.body).toEqual({
        model: "m",
        input: toResponsesInput(initial.messages).input,
      });
      expect(calls[1]?.raw).toBe(calls[0]?.raw);
      expect(calls[2]?.body).toEqual(wire);
      expect(calls[3]?.body).toEqual({ model: "m", input: expected });
      expect(captures.map((capture) => capture.request)).toEqual(calls.map((call) => call.raw));
      expect(captures.every((capture) => capture.end === "complete")).toBe(true);
      expect(JSON.parse(Buffer.concat(captures[1]?.chunks ?? []).toString()).output).toEqual(
        output,
      );
      for (const key of ["protocol", "provider", "endpoint", "model"] as const) {
        const foreign = { ...input, native: { ...window, [key]: "different" } as NativeWindow };
        expect(() => provider.wire?.(foreign, tools)).toThrow("different provider");
        expect(() => provider.wireMap?.(foreign)).toThrow("different provider");
        expect(() => provider.compactWire?.(foreign)).toThrow("different provider");
        await expect(provider.complete(foreign, tools)).rejects.toThrow("different provider");
        await expect(provider.compact?.(foreign)).rejects.toThrow("different provider");
      }
      expect(calls).toHaveLength(4);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("无效200保留已返回用量,HTTP错误不降级,取消和JSON停滞均结束实际读流", async () => {
    const usage = { input_tokens: 40, output_tokens: 5 };
    let response: unknown = { output: [], usage };
    let status = 200;
    let waiting: (() => void) | undefined;
    let requests = 0;
    let hang = false;
    const server = http.createServer(async (req, res) => {
      for await (const _chunk of req) {
        /* 完整接收本次请求后再触发取消。 */
      }
      requests++;
      res.writeHead(status, { "content-type": "application/json" });
      if (hang) {
        res.write('{"output":');
        waiting?.();
      } else res.end(JSON.stringify(response));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const options = {
      apiKey: "fixture",
      model: "m",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      retry: { maxRetries: 0 },
    };
    const provider = openaiResponses(options);
    const input: PreparedInput = { messages: [{ role: "user", content: "go" }] };
    try {
      for (const output of [
        [],
        [{ type: "message" }],
        [null, { type: "compaction", encrypted_content: "E" }],
      ]) {
        response = { output, usage };
        await expect(provider.compact?.(input)).rejects.toMatchObject({
          name: "ProviderError",
          status: 200,
          retryable: false,
          usage: { inputTokens: 40, outputTokens: 5 },
        });
      }
      status = 404;
      response = { error: { message: "unknown route" } };
      await expect(provider.compact?.(input)).rejects.toMatchObject({
        status: 404,
        retryable: false,
      });
      status = 200;
      hang = true;
      const ac = new AbortController();
      const reached = new Promise<void>((resolve) => {
        waiting = resolve;
      });
      const pending = provider.compact?.(input, { signal: ac.signal });
      await reached;
      ac.abort();
      await expect(pending).rejects.toHaveProperty("name", "AbortError");
      await expect(
        openaiResponses({ ...options, stallTimeoutMs: 10 }).compact?.(input),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(requests).toBe(6);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
