import http from "node:http";
import { describe, expect, it, vi } from "vitest";
import { CONFIG_TEMPLATE, modelNames, type ProviderConfig, resolveModel } from "../src/config.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { recordingProvider } from "../src/loop.js";
import {
  deriveMessages,
  type Message,
  TOOL_IMAGE_PLACEHOLDER,
  USER_IMAGE_PLACEHOLDER,
} from "../src/messages.js";
import {
  clampEffort,
  type GenerationUpdate,
  type PreparedInput,
  parseEffort,
  type WireOptions,
} from "../src/provider.js";
import {
  ANTHROPIC_FIELDS,
  type AnthropicEvent,
  anthropic,
  anthropicEffortParams,
  feedAnthropicEvent,
  finishAnthropicAcc,
  newAnthropicAcc,
  thinkingText,
  toAnthropicWire,
} from "../src/providers/anthropic.js";
import { ProviderError } from "../src/providers/errors.js";
import { requestBody } from "../src/providers/http.js";
import {
  OPENAI_COMPAT_FIELDS,
  openaiCompat,
  openaiEffortParams,
  toWire,
} from "../src/providers/openai-chat.js";
import {
  OPENAI_RESPONSES_FIELDS,
  openaiResponses,
  toResponsesInput,
} from "../src/providers/openai-responses.js";
import { textResult } from "../src/tool-result.js";

it("其他协议拒绝原生窗口,不能只发送窗口后的消息", async () => {
  const input: PreparedInput = {
    messages: [{ role: "user", content: "new input" }],
    native: {
      protocol: "openai-responses",
      provider: "fixture",
      endpoint: "fixture",
      model: "fixture",
      output: [{ type: "compaction", encrypted_content: "opaque" }],
    },
  };
  for (const provider of [
    openaiCompat({ apiKey: "fixture", baseUrl: "http://unused", model: "fixture" }),
    anthropic({ apiKey: "fixture", baseUrl: "http://unused", model: "fixture" }),
  ]) {
    expect(() => provider.wire?.(input, [])).toThrow("cannot replay");
    expect(() => provider.wireMap?.(input)).toThrow("cannot replay");
    await expect(provider.complete(input, [])).rejects.toThrow("cannot replay");
    expect(provider.compact).toBeUndefined();
  }
});

describe("摘要请求隔离", () => {
  it("三个协议的 complete/实录使用相同富工具投影,摘要隔离与失败用量保留", async () => {
    const bodies: Record<string, unknown>[] = [];
    let fail = false;
    const headers: http.IncomingHttpHeaders[] = [];
    const server = http.createServer((req, res) => {
      const [, moved, rest] = /^\/(here|elsewhere)(\/.*)$/.exec(req.url ?? "") ?? [];
      if (moved) {
        const host = moved === "here" ? "" : `http://localhost:${req.socket.localPort}`;
        req.resume();
        res.writeHead(307, { location: `${host}${rest}?token=secret` }).end();
        return;
      }
      headers.push(req.headers);
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        const events = fail
          ? req.url?.startsWith("/chat/")
            ? [
                {
                  choices: [{ delta: {}, finish_reason: "content_filter" }],
                  usage: { prompt_tokens: 100, completion_tokens: 10 },
                },
              ]
            : req.url?.startsWith("/responses/")
              ? [
                  {
                    type: "response.failed",
                    response: { status: "failed", usage: { input_tokens: 100, output_tokens: 10 } },
                  },
                ]
              : [
                  {
                    type: "message_start",
                    message: { usage: { input_tokens: 100, output_tokens: 10 } },
                  },
                  {
                    type: "error",
                    error: { type: "invalid_request_error", message: "fixture failure" },
                  },
                ]
          : req.url?.startsWith("/chat/")
            ? [{ choices: [{ delta: { content: "summary" }, finish_reason: "stop" }] }]
            : req.url?.startsWith("/responses/")
              ? [
                  {
                    type: "response.output_item.done",
                    output_index: 0,
                    item: { type: "message", content: [{ type: "output_text", text: "summary" }] },
                  },
                  { type: "response.completed", response: { status: "completed" } },
                ]
              : [
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "summary" },
                  },
                  { type: "message_delta", delta: { stop_reason: "end_turn" } },
                  { type: "message_stop" },
                ];
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
        res.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      for (const protocol of ["chat", "responses", "anthropic"] as const) {
        const options = {
          baseUrl: `http://127.0.0.1:${port}/${protocol}`,
          apiKey: "",
          model: "actual",
        };
        const provider =
          protocol === "chat"
            ? openaiCompat(options)
            : protocol === "responses"
              ? openaiResponses(options)
              : anthropic(options);
        const turn = await provider.complete(
          { messages: [{ role: "user", content: "history" }] },
          [],
          { purpose: "summary" },
        );
        expect(turn.text).toBe("summary");
        expect(headers.at(-1)).not.toHaveProperty("authorization");
        expect(headers.at(-1)).not.toHaveProperty("x-api-key");
        // 重定向只在同一来源内跟随:密钥与对话不到别处,报错写出目标地址,不带查询串。
        const make = { chat: openaiCompat, responses: openaiResponses, anthropic }[protocol];
        const via = (path: string) =>
          make({
            ...options,
            apiKey: "fixture-key",
            baseUrl: `http://127.0.0.1:${port}/${path}/${protocol}`,
          }).complete({ messages: [{ role: "user", content: "history" }] }, []);
        expect((await via("here")).text).toBe("summary");
        bodies.pop();
        const reached = headers.length;
        await expect(via("elsewhere")).rejects.toThrow(
          /redirected to http:\/\/localhost:\d+\/[\w/]+ \(HTTP 307\), which was not followed/,
        );
        expect(headers).toHaveLength(reached);
        // extraBody 在摘要请求里的剔除由下面逐协议的 wire 用例覆盖;complete 走同一个 wire。
        expect(bodies.at(-1)).toMatchObject({ model: "actual", stream: true });
        // 一次真实本机HTTP同时验证协议顺序、位置映射和实录正文接线。
        const image = { type: "image" as const, mimeType: "image/png" as const, data: "AQID" };
        const input: PreparedInput = {
          messages: [
            { role: "system", content: "S" },
            { role: "user", content: "U", images: [image] },
            {
              role: "assistant",
              content: "",
              toolCalls: [
                { id: "a", name: "read", args: {} },
                { id: "b", name: "read", args: {} },
                { id: "c", name: "bash", args: {} },
              ],
            },
            {
              role: "tool",
              callId: "a",
              name: "read",
              isError: true,
              content: [{ type: "text", text: "before" }, image, { type: "text", text: "after" }],
            },
            {
              role: "tool",
              callId: "b",
              name: "read",
              isError: false,
              content: [image, { type: "text", text: "middle" }, { ...image, data: "BAUG" }],
            },
            { role: "tool", callId: "c", name: "bash", isError: false, content: [] },
            { role: "assistant", content: "done", toolCalls: [] },
          ],
        };
        const original = structuredClone(input);
        let recorded = "";
        const rich = await provider.complete(input, [], {
          record: async (body) => {
            recorded = body;
            return { response() {}, async chunk() {}, async end() {} };
          },
        });
        expect(rich.text).toBe("summary");
        expect(JSON.parse(recorded)).toEqual(provider.wire?.(input, []));
        expect(bodies.at(-1)).toEqual(JSON.parse(recorded));
        expect(input).toEqual(original);
        const body = bodies.at(-1) as {
          messages: { role: string; content: unknown }[];
          input: unknown[];
        };
        if (protocol === "chat") {
          expect(body.messages.map((m) => m.role)).toEqual([
            "system",
            "user",
            "assistant",
            "tool",
            "tool",
            "tool",
            "user",
            "assistant",
          ]);
          expect(provider.wireMap?.(input)).toEqual([0, 1, 2, 3, 4, 5, 7]);
          expect(body.messages[3]).toMatchObject({
            content: "before\n[Image at content block 2 attached below]\nafter",
          });
          expect(body.messages[5]).toMatchObject({ content: "(no tool output)" });
          expect(body.messages[6]?.content).toEqual([
            { type: "text", text: "Image from tool read (a), content block 2:" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
            { type: "text", text: "Image from tool read (b), content block 1:" },
            { type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
            { type: "text", text: "Image from tool read (b), content block 3:" },
            { type: "image_url", image_url: { url: "data:image/png;base64,BAUG" } },
          ]);
        } else if (protocol === "responses") {
          expect(provider.wireMap?.(input)).toEqual([-1, 0, 1, 4, 5, 6, 7]);
          expect(body.input[4]).toEqual({
            type: "function_call_output",
            call_id: "a",
            output: [
              { type: "input_text", text: "before" },
              { type: "input_image", image_url: "data:image/png;base64,AQID", detail: "auto" },
              { type: "input_text", text: "after" },
            ],
          });
          expect(body.input[5]).toEqual({
            type: "function_call_output",
            call_id: "b",
            output: [
              { type: "input_image", image_url: "data:image/png;base64,AQID", detail: "auto" },
              { type: "input_text", text: "middle" },
              { type: "input_image", image_url: "data:image/png;base64,BAUG", detail: "auto" },
            ],
          });
          expect(body.input[6]).toMatchObject({ output: "(empty)" });
        } else {
          expect(provider.wireMap?.(input)).toEqual([-1, 0, 1, 2, 2, 2, 3]);
          const blocks = body.messages[2]?.content as { type: string; content?: unknown }[];
          expect(blocks.map((b) => b.type)).toEqual([
            "tool_result",
            "tool_result",
            "tool_result",
            "text",
            "image",
          ]);
          expect(blocks[0]).toEqual({
            type: "tool_result",
            tool_use_id: "a",
            is_error: true,
            content: "before\n[Image at content block 2 attached below]\nafter",
          });
          expect(blocks[1]?.content).toEqual([
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
            { type: "text", text: "middle" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: "BAUG" } },
          ]);
          expect(blocks[2]).toMatchObject({ content: "(empty)" });
        }
        // 输出失败不等于没有开销；已有摘要事实必须保住供应商已返回的用量。
        fail = true;
        const log = new EventLog();
        let failure: unknown;
        try {
          await recordingProvider(log, provider).complete(
            { messages: [{ role: "user", content: "history" }] },
            [],
          );
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(ProviderError);
        expect((failure as ProviderError).usage).toEqual({ inputTokens: 100, outputTokens: 10 });
        expect(log.events.find((event) => event.type === "request/usage")).toMatchObject({
          request: 0,
          model: "actual",
          usage: { inputTokens: 100, outputTokens: 10 },
        });
        expect(log.events.at(-1)?.type).toBe("request/error");
        expect(log.events.some((event) => event.type === "assistant/message")).toBe(false);
        fail = false;
      }
      expect(bodies).toHaveLength(9);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it.each(["chat", "responses", "anthropic"] as const)(
    "%s:摘要只用本次投影和模型,普通请求仍透传 extraBody,历史工具业务参数保留",
    (protocol) => {
      const extraBody = {
        model: "injected",
        stream: false,
        messages: [{ role: "user", content: "injected" }],
        input: "injected",
        system: "injected",
        instructions: "injected",
        tools: [{ type: "web_search" }],
        tool_choice: "required",
        parallel_tool_calls: true,
        max_tool_calls: 5,
        functions: [{ name: "injected" }],
        function_call: { name: "injected" },
        previous_response_id: "remote-response",
        conversation: "remote-conversation",
        prompt: { id: "remote-prompt" },
        store: true,
        context_management: [{ type: "compaction" }],
        background: true,
        mcp_servers: [{ name: "remote", type: "url", url: "https://example.invalid" }],
        container: "remote-container",
        cache_control: { type: "ephemeral" },
        prompt_cache_key: "shared-key",
        prompt_cache_retention: "24h",
        prompt_cache_options: { prewarm: true },
        web_search_options: { search_context_size: "low" },
        temperature: 0.2,
        response_format: { type: "json_object" },
        text: { format: { type: "json_object" } },
        modalities: ["text"],
      };
      const options = { apiKey: "fixture", model: "actual", extraBody };
      const provider =
        protocol === "chat"
          ? openaiCompat({ ...options, baseUrl: "http://unused" })
          : protocol === "responses"
            ? openaiResponses(options)
            : anthropic(options);
      const business = { cache_control: "business", prompt_cache_options: { prewarm: "business" } };
      const messages: Message[] = [
        { role: "system", content: "summary system" },
        { role: "user", content: "history" },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "call", name: "read", args: business }],
        },
        {
          role: "tool",
          callId: "call",
          name: "read",
          content: textResult("result").content,
          isError: false,
        },
      ];
      const original = structuredClone(messages);
      const purpose = { purpose: "summary" } satisfies WireOptions;
      const body = provider.wire?.(
        { messages },
        [{ name: "read", description: "", parameters: { type: "object" } }],
        purpose,
      ) as Record<string, unknown>;
      expect(body).toMatchObject({
        model: "actual",
        stream: true,
        temperature: 0.2,
        response_format: { type: "json_object" },
        text: { format: { type: "json_object" } },
        modalities: ["text"],
      });
      const removed = [
        "tools",
        "tool_choice",
        "cache_control",
        "prompt_cache_key",
        "prompt_cache_retention",
        "prompt_cache_options",
        ...(protocol === "chat" ? ["functions", "function_call", "parallel_tool_calls"] : []),
        ...(protocol === "responses"
          ? [
              "previous_response_id",
              "conversation",
              "prompt",
              "context_management",
              "background",
              "parallel_tool_calls",
              "max_tool_calls",
            ]
          : []),
        ...(protocol === "anthropic" ? ["mcp_servers", "container", "context_management"] : []),
      ];
      for (const key of removed) expect(body).not.toHaveProperty(key);
      if (protocol === "chat") {
        expect(body).not.toHaveProperty("web_search_options");
        const search = openaiCompat({
          apiKey: "fixture",
          model: "gpt-5-search-api",
          baseUrl: "http://unused",
        });
        expect(() => search.wire?.({ messages }, [], purpose)).toThrow("always searches");
        expect(search.wire?.({ messages }, [])).toMatchObject({ model: "gpt-5-search-api" });
        expect(body.messages).toMatchObject([
          { role: "system", content: "summary system" },
          { role: "user", content: "history" },
          { tool_calls: [{ function: { arguments: JSON.stringify(business) } }] },
          { content: "result" },
        ]);
      } else if (protocol === "responses") {
        expect(body).toMatchObject({
          instructions: "summary system",
          store: false,
          input: [
            { type: "message", content: "history" },
            { type: "function_call", arguments: JSON.stringify(business) },
            { type: "function_call_output", output: "result" },
          ],
        });
        expect(provider.wire?.({ messages: [] }, [], purpose)).not.toHaveProperty("instructions");
      } else {
        expect(body.system).toEqual([{ type: "text", text: "summary system" }]);
        expect(body.messages).toEqual([
          { role: "user", content: [{ type: "text", text: "history" }] },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "call", name: "read", input: business }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", tool_use_id: "call", content: "result" }],
          },
        ]);
        expect(provider.wire?.({ messages: [] }, [], purpose)).not.toHaveProperty("system");
        // 无工具摘要不能使用交错思考例外，预算必须给最终正文留出空间。
        const budget = anthropic({
          apiKey: "fixture",
          model: "budget-model",
          thinkingMode: "budget",
        });
        expect(() =>
          budget.wire?.({ messages }, [], { ...purpose, effort: "high", maxTokens: 1024 }),
        ).toThrow("Summary output limit");
        expect(
          budget.wire?.({ messages }, [], { ...purpose, effort: "high", maxTokens: 1025 }),
        ).toMatchObject({
          max_tokens: 1025,
          thinking: { type: "enabled", budget_tokens: 1024 },
        });
      }
      expect(messages).toEqual(original);
      expect(provider.wire?.({ messages }, [])).toMatchObject(extraBody);
    },
  );
});

describe("模型不收图片", () => {
  it("三种协议的请求里图片换成占位文字,连续几张只留一句;输入与接受图片的模型不受影响", () => {
    const image = (data: string) => ({ type: "image" as const, mimeType: "image/png", data });
    const input = {
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "look", images: [{ mimeType: "image/png", data: "AQID" }] },
        { role: "assistant", content: "", toolCalls: [{ id: "a", name: "read", args: {} }] },
        {
          role: "tool",
          callId: "a",
          name: "read",
          isError: false,
          content: [{ type: "text", text: "before" }, image("AQID"), image("BAUG")],
        },
      ] as Message[],
    };
    const original = structuredClone(input);
    const options = { baseUrl: "http://127.0.0.1:9", apiKey: "k", model: "m" };
    for (const provider of [
      openaiCompat({ ...options, imageInput: false }),
      anthropic({ ...options, imageInput: false }),
      openaiResponses({ ...options, imageInput: false }),
    ]) {
      const body = JSON.stringify(provider.wire?.(input, []));
      expect(body).not.toMatch(/AQID|BAUG/);
      expect(body).toContain(USER_IMAGE_PLACEHOLDER);
      expect(body.split(TOOL_IMAGE_PLACEHOLDER)).toHaveLength(2);
      expect(provider.wireMap?.(input)).toHaveLength(input.messages.length);
    }
    expect(input).toEqual(original);
    expect(JSON.stringify(openaiCompat(options).wire?.(input, []))).toContain("BAUG");
  });
});

describe("Anthropic 流式累积", () => {
  it("文本 + 工具调用分块累积,usage 来自 message_start 与 message_delta", () => {
    const acc = newAnthropicAcc();
    const updates: GenerationUpdate[] = [];
    const events: AnthropicEvent[] = [
      { type: "message_start", message: { usage: { input_tokens: 120, output_tokens: 7 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "先看" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "文件" } },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "tu_1", name: "read" },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"pa' },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: 'th":"a.ts"}' },
      },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 30 } },
      { type: "message_stop" },
    ];
    const deltas = events
      .map((e) => feedAnthropicEvent(acc, e, (update) => updates.push(update)))
      .filter(Boolean);
    expect(deltas).toEqual(["先看", "文件"]);
    expect(
      updates.flatMap((update) => (update.type === "text/delta" ? [update.delta] : [])).join(""),
    ).toBe("先看文件");
    expect(updates.filter((update) => update.type === "tool/start")).toEqual([
      { type: "tool/start", index: 1, id: "tu_1", name: "read" },
    ]);
    expect(
      updates
        .filter((update) => update.type === "tool/delta")
        .map((update) => update.delta)
        .join(""),
    ).toBe('{"path":"a.ts"}');

    const turn = finishAnthropicAcc(acc, false);
    expect(turn).toEqual({
      text: "先看文件",
      toolCalls: [{ id: "tu_1", name: "read", args: { path: "a.ts" } }],
      stopReason: "tool",
      usage: { inputTokens: 120, outputTokens: 30 },
      extras: { stop_reason: "tool_use" },
    });
  });

  it("max_tokens → length;aborted 丢弃调用保留文本", () => {
    const acc = newAnthropicAcc();
    feedAnthropicEvent(acc, {
      type: "message_start",
      message: { usage: { input_tokens: 120, output_tokens: 7 } },
    });
    feedAnthropicEvent(acc, {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "半" },
    });
    feedAnthropicEvent(acc, { type: "message_delta", delta: { stop_reason: "max_tokens" } });
    expect(finishAnthropicAcc(acc, false).stopReason).toBe("length");
    expect(finishAnthropicAcc(acc, true)).toMatchObject({
      text: "半",
      stopReason: "aborted",
      usage: { inputTokens: 120, outputTokens: 7 },
    });
    feedAnthropicEvent(acc, { type: "message_delta", delta: {}, usage: {} });
    expect(finishAnthropicAcc(acc, true).usage?.outputTokens).toBe(7);
    feedAnthropicEvent(acc, { type: "message_delta", delta: {}, usage: { output_tokens: 0 } });
    expect(finishAnthropicAcc(acc, true).usage?.outputTokens).toBe(0);
  });
});

describe("字段表", () => {
  it("/inspect fields 直接显示这三张表:界面文案只用英文", () => {
    for (const table of [OPENAI_COMPAT_FIELDS, ANTHROPIC_FIELDS, OPENAI_RESPONSES_FIELDS])
      for (const line of [...table.sends, ...table.reads, ...table.ignores])
        expect(line).not.toMatch(/[\u3000-\u9fff\uff00-\uffef]/);
  });
});

it("回答收全之后连接停住或被重置:按完成交付,不重试;没收全的照旧重来", async () => {
  const usage = { input_tokens: 10, output_tokens: 5 };
  const text = { choices: [{ delta: { content: "done" } }] };
  const call = (args: string) => ({
    choices: [
      {
        delta: { tool_calls: [{ index: 0, id: "c", function: { name: "read", arguments: args } }] },
        finish_reason: "tool_calls",
      },
    ],
  });
  const message = [
    { type: "message_start", message: { id: "x", usage } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
  ];
  const item = { type: "message", id: "m", content: [{ type: "output_text", text: "done" }] };
  const output = { type: "response.output_item.done", output_index: 0, item };
  const options = {
    baseUrl: "http://fixture",
    apiKey: "k",
    model: "m",
    stallTimeoutMs: 20,
    retry: { maxRetries: 1, baseDelayMs: 1 },
  };
  /** 发完事件之后连接停住或报错;返回结果与请求数。 */
  const attempt = async (
    make: (o: typeof options) => ReturnType<typeof anthropic>,
    events: object[],
    ending: "stall" | "reset" | "heartbeat",
  ) => {
    let requests = 0;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      requests++;
      let sent = false;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (!sent) {
              sent = true;
              const frames = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
              controller.enqueue(new TextEncoder().encode(frames));
              return;
            }
            // 中转站一直发注释行,从不关连接。
            if (ending === "heartbeat" && !init.signal?.aborted)
              return new Promise<void>((next) =>
                setTimeout(() => {
                  controller.enqueue(new TextEncoder().encode(": keep-alive\n\n"));
                  next();
                }, 5),
              );
            // 停住的连接只在请求被撤销时结束,与真实 fetch 相同。
            if (ending === "stall")
              return new Promise<void>((_, reject) => {
                init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
              });
            controller.error(
              new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } as unknown }),
            );
          },
        }),
      );
    });
    try {
      const turn = await make(options).complete(
        { messages: [{ role: "user", content: "hi" }] },
        [],
      );
      return [turn.text, turn.toolCalls.length, turn.usage?.outputTokens, requests];
    } catch (error) {
      return [(error as Error).name, requests];
    } finally {
      vi.unstubAllGlobals();
    }
  };
  for (const ending of ["stall", "reset", "heartbeat"] as const) {
    const full = [...message, { type: "message_stop" }];
    expect(await attempt(anthropic, full, ending)).toEqual(["done", 0, 5, 1]);
    const completed = { type: "response.completed", response: { id: "r", output: [], usage } };
    expect(await attempt(openaiResponses, [output, completed], ending)).toEqual(["done", 0, 5, 1]);
    // Chat 的用量在结束理由之后才到:没到就不记。
    const stop = { choices: [{ delta: {}, finish_reason: "stop" }] };
    const chat = await attempt(openaiCompat, [text, stop], ending);
    expect(chat).toEqual(["done", 0, undefined, 1]);
    expect(await attempt(openaiCompat, [call('{"path":"a"}')], ending)).toEqual([
      "",
      1,
      undefined,
      1,
    ]);
    // 停在输出上限的调用本来就是半截:已经收全,不重来。
    const cut = [call('{"pa'), { choices: [{ delta: {}, finish_reason: "length" }] }];
    expect(await attempt(openaiCompat, cut, ending)).toEqual(["", 1, undefined, 1]);
  }
  const failed = [expect.any(String), 2];
  expect(await attempt(anthropic, message, "reset")).toEqual(failed);
  expect(await attempt(openaiResponses, [output], "reset")).toEqual(failed);
  expect(await attempt(openaiCompat, [text], "reset")).toEqual(failed);
  expect(await attempt(openaiCompat, [call('{"pa')], "reset")).toEqual(failed);
});

it("别的模型给的工具调用 id:不合规的在线路上换成稳定的短 id,调用与结果同改;合规的与自己的不动", () => {
  const long = `call_${"s".repeat(1200)}`;
  const ids = [long, `${long}2`, "functions.read:0", "toolu_ok-1"];
  const history = (model: string, provider = "here"): Message[] => [
    {
      role: "assistant",
      content: "",
      model,
      provider,
      toolCalls: ids.map((id) => ({ id, name: "read", args: {} })),
    },
    ...ids.map(
      (callId): Message => ({
        role: "tool",
        callId,
        name: "read",
        content: textResult("ok").content,
        isError: false,
      }),
    ),
  ];
  const sent = {
    anthropic(messages: Message[]) {
      const blocks = toAnthropicWire(messages, { model: "now", provider: "here" }).messages.flatMap(
        (m) => m.content,
      );
      return [
        blocks.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])),
        blocks.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])),
      ];
    },
    chat(messages: Message[]) {
      const [head, ...results] = toWire(messages, undefined, "now", "here").messages;
      return [
        ((head?.tool_calls ?? []) as { id: string }[]).map((call) => call.id),
        results.map((m) => m.tool_call_id as string),
      ];
    },
    responses(messages: Message[]) {
      const { input } = toResponsesInput(messages, { model: "now", provider: "here" });
      return [
        input.flatMap((item) => (item.type === "function_call" ? [item.call_id] : [])),
        input.flatMap((item) => (item.type === "function_call_output" ? [item.call_id] : [])),
      ];
    },
  };
  for (const [protocol, read] of Object.entries(sent)) {
    const [calls = [], results] = read(history("before"));
    expect(results).toEqual(calls);
    expect(new Set(calls).size).toBe(ids.length);
    expect(calls.every((id) => /^[\w.:-]{1,40}$/.test(id))).toBe(true);
    // 点与冒号只有 Anthropic 不收。
    expect(calls[2] === ids[2]).toBe(protocol !== "anthropic");
    expect(calls[3]).toBe(ids[3]);
    expect(read(history("before"))).toEqual([calls, results]);
    expect(read(history("now"))).toEqual([ids, ids]);
    // 同名模型在另一家供应商下:编号不是自己的。
    expect(read(history("now", "elsewhere"))).toEqual([calls, results]);
  }
  // 有的端点每轮都从同一个 id 编起,一条回答里也会重复。Anthropic 一次请求里不许重复:后来的换成稳定的新 id,
  // 调用与它自己的结果同改;先出现的不动,历史变长时前面的也不变。自己的 id 仍不动。
  ids.push("toolu_ok-1");
  const once = history("before");
  const [first = []] = sent.anthropic(once);
  const [calls = [], results] = sent.anthropic([...once, ...once]);
  expect(results).toEqual(calls);
  expect(new Set(calls).size).toBe(ids.length * 2);
  expect(calls.every((id) => /^[\w-]{1,64}$/.test(id))).toBe(true);
  expect(calls.slice(0, ids.length)).toEqual(first);
  expect(first[3]).toBe("toolu_ok-1");
  expect(sent.anthropic([...once, ...once])).toEqual([calls, results]);
  expect(sent.anthropic(history("now"))).toEqual([ids, ids]);
});

describe("toAnthropicWire", () => {
  it("system 抽顶层;连续工具结果合并进一条 user 消息;空 assistant 补占位", () => {
    const wire = toAnthropicWire([
      { role: "system", content: "S" },
      { role: "user", content: "U" },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "a", name: "read", args: { path: "x" } },
          { id: "b", name: "bash", args: { command: "ls" } },
        ],
      },
      { role: "tool", callId: "a", name: "read", content: textResult("R").content, isError: false },
      { role: "tool", callId: "b", name: "bash", content: textResult("E").content, isError: true },
      { role: "assistant", content: "", toolCalls: [] },
    ]);
    expect(wire.system).toEqual([{ type: "text", text: "S" }]);
    expect(wire.messages).toHaveLength(4);
    expect(wire.messages[1]?.content.map((b) => b.type)).toEqual(["tool_use", "tool_use"]);
    expect(wire.messages[2]?.role).toBe("user");
    expect(wire.messages[2]?.content).toEqual([
      { type: "tool_result", tool_use_id: "a", content: "R" },
      { type: "tool_result", tool_use_id: "b", content: "E", is_error: true },
    ]);
    expect(wire.messages[3]?.content).toEqual([{ type: "text", text: "(empty)" }]);
    // tool_use.input 只能是对象:别的 JSON 包一层,原文留着。
    const inputs = [[1], "ls", 5, null, { path: "x" }].map((args) => {
      const calls = [{ id: "a", name: "read", args }];
      const sent = toAnthropicWire([{ role: "assistant", content: "", toolCalls: calls }]);
      return (sent.messages[0]?.content[0] as { input?: unknown } | undefined)?.input;
    });
    expect(inputs).toEqual([
      { __unparsed: "[1]" },
      { __unparsed: '"ls"' },
      { __unparsed: "5" },
      {},
      { path: "x" },
    ]);
    // 只有空白的文字块会被拒收:系统提示词与调用前的空白不发,别处换成占位。
    const blank: Message[] = [
      { role: "system", content: " \n" },
      { role: "user", content: "\n" },
      { role: "assistant", content: "\n\n", toolCalls: [{ id: "a", name: "read", args: {} }] },
      { role: "tool", callId: "a", name: "read", content: textResult(" ").content, isError: false },
    ];
    const cleaned = toAnthropicWire(blank, { cache: true });
    expect(cleaned.system).toBeUndefined();
    expect(cleaned.messages[0]?.content).toEqual([{ type: "text", text: "(empty)" }]);
    expect(cleaned.messages[1]?.content.map((b) => b.type)).toEqual(["tool_use"]);
    expect(cleaned.messages[2]?.content[0]).toMatchObject({ content: "(empty)" });
    // Chat 线路:正文与调用都没有的回答(出字前被打断)也用占位。
    const chat = toWire([{ role: "assistant", content: "", toolCalls: [] }]).messages;
    expect(chat).toEqual([{ role: "assistant", content: "(empty)" }]);
  });

  it("请求正文里的半个 emoji 与 NUL 换成替换字符,写成文字的转义与完整 emoji 不动", () => {
    const text = "a\0b\ud83d c\\u0000 \\\0 😀";
    expect(JSON.parse(requestBody({ [text]: [text] }))).toEqual({
      "a\ufffdb\ufffd c\\u0000 \\\ufffd 😀": ["a\ufffdb\ufffd c\\u0000 \\\ufffd 😀"],
    });
    // 工具参数在正文里是 JSON 字符串,里层也要换。
    const call: Message[] = [
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "bash", args: { text } }] },
    ];
    for (const wire of [toWire(call), toResponsesInput(call)])
      expect(JSON.stringify(wire)).not.toMatch(/a\\+u0000/);
  });
});

describe("按模型的能力数据与强度映射", () => {
  it("模型对象:强度集合与 thinking 模式取模型级;模板不预填窗口,配置层只给内置缺省,真值由登记簿层给", () => {
    const r = resolveModel(CONFIG_TEMPLATE, "claude-haiku-4-5-20251001");
    expect(r.contextWindow).toBe(128000);
    expect(r.maxTokens).toBeUndefined();
    expect(r.thinkingMode).toBe("budget");
    expect(r.effortLevels).toEqual(["off", "low", "medium", "high"]);
    const d = resolveModel(CONFIG_TEMPLATE, "deepseek-flash");
    expect(d.contextWindow).toBe(128000);
    expect(d.provider.dialect).toBe("deepseek");
    expect(modelNames(CONFIG_TEMPLATE.providers.openai as ProviderConfig)).toEqual([
      "gpt-5.5",
      "gpt-5.6",
    ]);
  });

  it("clampEffort:不支持的级别向下回退,没有更低的取最低", () => {
    expect(clampEffort("xhigh", ["off", "low", "high", "max"])).toBe("high");
    expect(clampEffort("medium", ["high", "max"])).toBe("high");
    expect(clampEffort("high", undefined)).toBe("high");
    expect(parseEffort("minimal")).toBe("low");
    expect(parseEffort("ultra")).toBeUndefined();
  });

  it("openai 方言:reasoning_effort 直传,off→none;deepseek 方言:thinking 开关 + 三档", () => {
    expect(openaiEffortParams(undefined, "openai")).toEqual({});
    expect(openaiEffortParams("xhigh", "openai")).toEqual({ reasoning_effort: "xhigh" });
    expect(openaiEffortParams("off", "openai")).toEqual({ reasoning_effort: "none" });
    expect(openaiEffortParams("off", "deepseek")).toEqual({ thinking: { type: "disabled" } });
    expect(openaiEffortParams("medium", "deepseek")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "high",
    });
    expect(openaiEffortParams("max", "deepseek")).toEqual({
      thinking: { type: "enabled" },
      reasoning_effort: "max",
    });
    // 其余兼容写法:未设一律不发,off 与开启各一行;qwen、zai、together、enable-thinking 不分级别。
    for (const dialect of [
      "openrouter",
      "qwen",
      "zai",
      "together",
      "string-thinking",
      "enable-thinking",
    ] as const)
      expect(openaiEffortParams(undefined, dialect)).toEqual({});
    expect(openaiEffortParams("high", "together")).toEqual({ reasoning: { enabled: true } });
    expect(openaiEffortParams("off", "together")).toEqual({ reasoning: { enabled: false } });
    expect(openaiEffortParams("high", "string-thinking")).toEqual({ thinking: "high" });
    expect(openaiEffortParams("off", "string-thinking")).toEqual({ thinking: "none" });
    expect(openaiEffortParams("high", "enable-thinking")).toEqual({ enable_thinking: true });
    expect(openaiEffortParams("off", "enable-thinking")).toEqual({ enable_thinking: false });
    // 模板参数由配置给:常量原样发,引用按这次请求的强度解析;没设强度时引用不发。
    const template = {
      enable_thinking: { $var: "thinking.enabled" },
      budget_mode: { $var: "thinking.enabled", omitWhenOff: true },
      reasoning_effort: { $var: "thinking.effort" },
      keep: "all",
    } as const;
    expect(openaiEffortParams("low", "chat-template", template)).toEqual({
      chat_template_kwargs: {
        enable_thinking: true,
        budget_mode: true,
        reasoning_effort: "low",
        keep: "all",
      },
    });
    expect(openaiEffortParams("off", "chat-template", template)).toEqual({
      chat_template_kwargs: { enable_thinking: false, keep: "all" },
    });
    expect(openaiEffortParams(undefined, "chat-template", template)).toEqual({
      chat_template_kwargs: { keep: "all" },
    });
    expect(openaiEffortParams("high", "chat-template")).toEqual({});
    expect(openaiEffortParams("off", "baseten", template)).toEqual({
      chat_template_args: { enable_thinking: false, keep: "all" },
    });
    // 声明了级别的模型另收 reasoning_effort。
    expect(
      openaiEffortParams("high", "baseten", { on: template.enable_thinking }, ["high"]),
    ).toEqual({ chat_template_args: { on: true }, reasoning_effort: "high" });
    expect(openaiEffortParams("xhigh", "openrouter")).toEqual({ reasoning: { effort: "xhigh" } });
    expect(openaiEffortParams("off", "openrouter")).toEqual({ reasoning: { effort: "none" } });
    expect(openaiEffortParams("low", "qwen")).toEqual({
      chat_template_kwargs: { enable_thinking: true, preserve_thinking: true },
    });
    expect(openaiEffortParams("off", "qwen")).toEqual({
      chat_template_kwargs: { enable_thinking: false, preserve_thinking: true },
    });
    expect(openaiEffortParams("high", "zai")).toEqual({
      thinking: { type: "enabled", clear_thinking: false },
    });
    expect(openaiEffortParams("off", "zai")).toEqual({ thinking: { type: "disabled" } });
  });

  it("anthropic:adaptive 发 output_config.effort;budget 按级别给 budget_tokens 且小于 max_tokens", () => {
    expect(anthropicEffortParams(undefined, "adaptive", 8192)).toEqual({});
    expect(anthropicEffortParams("xhigh", "adaptive", 8192)).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    });
    expect(anthropicEffortParams("off", "adaptive", 8192)).toEqual({
      thinking: { type: "disabled" },
    });
    expect(anthropicEffortParams("high", "budget", 8192)).toEqual({
      thinking: { type: "enabled", budget_tokens: 8191 },
    });
    expect(anthropicEffortParams("low", "budget", 8192)).toEqual({
      thinking: { type: "enabled", budget_tokens: 2048 },
    });
    const provider = anthropic({
      apiKey: "fixture",
      model: "m",
      maxTokens: 8192,
      thinkingMode: "budget",
      extraBody: { max_tokens: 4096, thinking: { type: "disabled" } },
    });
    expect(
      provider.wire?.({ messages: [] }, [], { effort: "high", maxTokens: 2048 }),
    ).toMatchObject({
      max_tokens: 2048,
      thinking: { type: "enabled", budget_tokens: 2047 },
    });
    expect(provider.wire?.({ messages: [] }, [], { effort: "high" })).toMatchObject({
      max_tokens: 4096,
      thinking: { type: "enabled", budget_tokens: 4095 },
    });
    expect(provider.wire?.({ messages: [] }, [])).toMatchObject({ thinking: { type: "disabled" } });
    const adaptive = anthropic({
      apiKey: "fixture",
      model: "m",
      extraBody: {
        thinking: { type: "disabled" },
        output_config: { effort: "low", format: "kept" },
      },
    });
    expect(adaptive.wire?.({ messages: [] }, [], { effort: "high" })).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high", format: "kept" },
    });
    expect(adaptive.wire?.({ messages: [] }, [])).toMatchObject({
      thinking: { type: "disabled" },
      output_config: { effort: "low", format: "kept" },
    });
  });

  it("wire 层:显式强度与输出额度优先于 extraBody,未选择时保留供应商配置", () => {
    const p = openaiCompat({
      baseUrl: "http://x",
      apiKey: "k",
      model: "m",
      dialect: "deepseek",
      effortLevels: ["off", "low", "high", "max"],
      extraBody: { temperature: 0.2, reasoning_effort: "low", thinking: { type: "disabled" } },
    });
    const body = p.wire?.({ messages: [{ role: "user", content: "hi" }] }, [], {
      effort: "xhigh",
    }) as Record<string, unknown>;
    expect(body.reasoning_effort).toBe("high"); // xhigh 向下回退到 high
    expect(body.thinking).toEqual({ type: "enabled" });
    expect(body.temperature).toBe(0.2);
    const bare = p.wire?.({ messages: [{ role: "user", content: "hi" }] }, []) as Record<
      string,
      unknown
    >;
    expect(bare.reasoning_effort).toBe("low");
    expect(bare.thinking).toEqual({ type: "disabled" });
    const summary = p.wire?.({ messages: [] }, [], { maxTokens: 321 }) as Record<string, unknown>;
    expect(summary.max_tokens).toBe(321);
    expect(summary.max_completion_tokens).toBeUndefined();
    expect(bare.max_tokens).toBeUndefined();
    // 配置里的输出上限同样按方言取字段名。
    const configured = (dialect?: "deepseek") =>
      openaiCompat({
        baseUrl: "http://x",
        apiKey: "k",
        model: "m",
        maxTokens: 100,
        ...(dialect && { dialect }),
      }).wire?.({ messages: [] }, []);
    expect(configured()).toMatchObject({ max_completion_tokens: 100 });
    expect(configured()).not.toHaveProperty("max_tokens");
    expect(configured("deepseek")).toMatchObject({ max_tokens: 100 });
    expect(configured("deepseek")).not.toHaveProperty("max_completion_tokens");
  });
});

describe("Anthropic thinking 块", () => {
  it("流式累积 thinking 与签名;finish 产出可读 reasoning 与 opaque 回传物;打断丢弃块", () => {
    const acc = newAnthropicAcc();
    const events: AnthropicEvent[] = [
      { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "先想" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "一下" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig1" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: { type: "redacted_thinking", data: "opaque-bytes" },
      },
      { type: "content_block_start", index: 2, content_block: { type: "text" } },
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "答" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
    ];
    for (const e of events) feedAnthropicEvent(acc, e);
    expect(thinkingText(acc)).toBe("先想一下");
    const turn = finishAnthropicAcc(acc, false, "claude-sonnet-5");
    expect(turn.reasoning).toBe("先想一下");
    expect(turn.opaque).toEqual({
      kind: "anthropic-thinking",
      model: "claude-sonnet-5",
      blocks: [
        { type: "thinking", thinking: "先想一下", signature: "sig1" },
        { type: "redacted_thinking", data: "opaque-bytes" },
      ],
    });
    const aborted = finishAnthropicAcc(acc, true, "claude-sonnet-5");
    expect(aborted.reasoning).toBe("先想一下");
    expect("opaque" in aborted).toBe(false);
    // 到输出上限时最后一块还没有签名:与打断相同,只留可读文本。
    feedAnthropicEvent(acc, {
      type: "content_block_start",
      index: 3,
      content_block: { type: "thinking" },
    });
    feedAnthropicEvent(acc, {
      type: "content_block_delta",
      index: 3,
      delta: { type: "thinking_delta", thinking: ",再想" },
    });
    feedAnthropicEvent(acc, { type: "message_delta", delta: { stop_reason: "max_tokens" } });
    const cut = finishAnthropicAcc(acc, false, "claude-sonnet-5");
    expect(cut).toMatchObject({ stopReason: "length", reasoning: "先想一下,再想" });
    expect(cut.opaque).toEqual(turn.opaque);
  });

  it("wire:同模型的 thinking 块原样放在 assistant 内容之首;换模型后丢弃", () => {
    const opaque = {
      kind: "anthropic-thinking",
      model: "claude-sonnet-5",
      blocks: [
        { type: "thinking", thinking: "t", signature: "s" },
        // 旧会话里存下的无签名块:发出去会被拒。
        { type: "thinking", thinking: "cut", signature: "" },
      ],
    };
    const messages: Message[] = [
      { role: "user", content: "U" },
      { role: "assistant", content: "A", toolCalls: [{ id: "x", name: "read", args: {} }], opaque },
      { role: "tool", callId: "x", name: "read", content: textResult("R").content, isError: false },
    ];
    const same = toAnthropicWire(messages, { model: "claude-sonnet-5" });
    expect(same.messages[1]?.content.map((b) => b.type)).toEqual(["thinking", "text", "tool_use"]);
    expect(same.messages[1]?.content[0]).toEqual({
      type: "thinking",
      thinking: "t",
      signature: "s",
    });
    // 别家模型走这个协议时可能从不签名:照原样回传。
    const unsigned = { ...opaque, model: "qwen", blocks: opaque.blocks.slice(1) };
    const kept = toAnthropicWire(
      messages.map((m) => (m.role === "assistant" ? { ...m, opaque: unsigned } : m)),
      { model: "qwen" },
    );
    expect(kept.messages[1]?.content[0]).toEqual(unsigned.blocks[0]);
    const other = toAnthropicWire(messages, { model: "claude-opus-5" });
    expect(other.messages[1]?.content.map((b) => b.type)).toEqual(["text", "tool_use"]);
    // 非 Anthropic 的 opaque(如别家适配器留下的)一律忽略
    const foreign = toAnthropicWire(
      [{ role: "assistant", content: "A", toolCalls: [], opaque: { kind: "other" } }],
      { model: "claude-sonnet-5" },
    );
    expect(foreign.messages[0]?.content).toEqual([{ type: "text", text: "A" }]);
  });

  it("opaque、reasoning 与 reasoningKind 经事件日志投影原样回到消息里", () => {
    const events: AgentEvent[] = [
      { type: "session/start", at: "t", model: "m", system: "s" },
      {
        type: "assistant/message",
        at: "t",
        text: "A",
        toolCalls: [],
        stopReason: "end",
        reasoning: "r",
        reasoningKind: "summary",
        opaque: { kind: "anthropic-thinking", model: "m", blocks: [] },
      },
    ];
    const m = deriveMessages(events)[1];
    expect(m).toMatchObject({ reasoning: "r", reasoningKind: "summary" });
    expect(m?.role === "assistant" && m.opaque).toEqual({
      kind: "anthropic-thinking",
      model: "m",
      blocks: [],
    });
  });
});
