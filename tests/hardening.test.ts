import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import type { GenerationUpdate } from "../src/provider.js";
import {
  anthropic,
  feedAnthropicEvent,
  finishAnthropicAcc,
  newAnthropicAcc,
} from "../src/providers/anthropic.js";
import { isRetryable, ProviderError, parseRetryAfter } from "../src/providers/errors.js";
import { linkedAbort, withoutCredentials } from "../src/providers/http.js";
import {
  feedChunk,
  finishAcc,
  newAcc,
  openaiCompat,
  toWire,
} from "../src/providers/openai-chat.js";
import { openaiResponses } from "../src/providers/openai-responses.js";
import { withRetry } from "../src/providers/retry.js";

it("请求取消不累积整轮监听器;本地超时不取消兄弟请求,整轮取消向下传递;模型列表校验返回并可打断", async () => {
  const turn = new AbortController();
  const requests = Array.from({ length: 12 }, () => linkedAbort(turn.signal));
  expect(getEventListeners(turn.signal, "abort")).toHaveLength(0);
  requests[0]?.abort();
  expect(requests[0]?.signal.aborted).toBe(true);
  expect(turn.signal.aborted).toBe(false);
  expect(requests[1]?.signal.aborted).toBe(false);
  turn.abort();
  expect(requests.every((request) => request.signal.aborted)).toBe(true);
  expect(linkedAbort(turn.signal).signal.aborted).toBe(true);
  let started = () => {};
  let closed = () => {};
  let hold = false;
  let body = '{"data":[{"id":"fixture-model"}]}';
  const server = createServer((_req, res) => {
    if (hold) {
      res.once("close", () => closed());
      started();
    } else res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  const options = {
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKey: "local-fixture",
    model: "fixture-model",
  };
  try {
    for (const provider of [openaiCompat(options), openaiResponses(options), anthropic(options)]) {
      hold = false;
      body = '{"data":[{"id":"fixture-model"}]}';
      expect(await provider.listModels?.()).toEqual(["fixture-model"]);
      body = "{}";
      await expect(provider.listModels?.()).rejects.toThrow("Invalid model list");
      hold = true;
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      const disconnected = new Promise<void>((resolve) => {
        closed = resolve;
      });
      const controller = new AbortController();
      const interrupted = expect(provider.listModels?.(controller.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      await ready;
      controller.abort();
      await interrupted;
      await disconnected;
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("原生生成流隔离尝试、分片工具与最终权威参数;取消不交付完整调用", async () => {
  let protocol: "chat" | "anthropic" | "responses" = "chat";
  let attempt = 0;
  let cancelling = false;
  const input = '{"text":"你好"}';
  const server = createServer((_req, res) => {
    const first = ++attempt === 1 && !cancelling;
    if (protocol === "responses" && first) {
      res.writeHead(503);
      res.end("retry");
      return;
    }
    let events: unknown[];
    if (protocol === "chat") {
      events = [
        {
          choices: [
            {
              // 第一次只流出文字就断:没开始工具调用,整次重来;第二次给出完整工具调用。
              delta: first
                ? { content: "discarded draft" }
                : { tool_calls: [{ index: 0, function: { arguments: '{"text":' } }] },
            },
          ],
        },
        ...(!first
          ? [
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        { index: 0, id: "c1", function: { name: "echo", arguments: '"你好"}' } },
                      ],
                    },
                  },
                ],
              },
              { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
            ]
          : []),
      ];
    } else if (protocol === "anthropic") {
      events = first
        ? [
            { type: "content_block_start", index: 0, content_block: { type: "text" } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "draft" } },
            { type: "error", error: { type: "timeout_error", message: "retry" } },
          ]
        : [
            {
              type: "content_block_start",
              index: 2,
              content_block: { type: "tool_use", id: "c1", name: "echo" },
            },
            {
              type: "content_block_delta",
              index: 2,
              delta: { type: "input_json_delta", partial_json: input },
            },
            { type: "message_delta", delta: { stop_reason: "tool_use" } },
          ];
    } else {
      events = [
        {
          type: "response.function_call_arguments.delta",
          output_index: 1,
          delta: '{"text":"draft"}',
        },
        {
          type: "response.output_item.done",
          output_index: 1,
          item: {
            type: "function_call",
            id: "item",
            call_id: "c1",
            name: "echo",
            arguments: input,
          },
        },
        { type: "response.completed", response: { status: "completed" } },
      ];
    }
    if (cancelling) {
      const tail =
        protocol === "chat"
          ? [
              {
                choices: [
                  {
                    delta: {
                      content: "late text",
                      reasoning_content: "late thinking",
                      tool_calls: [
                        { index: 3, id: "late", function: { name: "echo", arguments: "{}" } },
                      ],
                    },
                  },
                ],
              },
            ]
          : protocol === "anthropic"
            ? [
                {
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "text_delta", text: "late text" },
                },
                { type: "content_block_start", index: 1, content_block: { type: "thinking" } },
                {
                  type: "content_block_delta",
                  index: 1,
                  delta: { type: "thinking_delta", thinking: "late thinking" },
                },
                {
                  type: "content_block_start",
                  index: 3,
                  content_block: { type: "tool_use", id: "late", name: "echo" },
                },
                {
                  type: "content_block_delta",
                  index: 3,
                  delta: { type: "input_json_delta", partial_json: "{}" },
                },
              ]
            : [
                { type: "response.output_text.delta", output_index: 0, delta: "late text" },
                {
                  type: "response.reasoning_summary_text.delta",
                  output_index: 2,
                  delta: "late thinking",
                },
                {
                  type: "response.output_item.added",
                  output_index: 3,
                  item: { type: "function_call", id: "late-item", call_id: "late", name: "echo" },
                },
                { type: "response.function_call_arguments.delta", output_index: 3, delta: "{}" },
              ];
      // 同一 write 中的后续帧已经可读;abort 不能只依赖 fetch 停止下一次网络读取。
      events.splice(events.length - 1, 0, ...tail);
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const options = {
    baseUrl: `http://127.0.0.1:${port}`,
    apiKey: "local-fixture",
    model: "fixture-model",
    retry: { sleep: async () => {} },
  };
  try {
    for (const [name, provider] of [
      ["chat", openaiCompat(options)],
      ["anthropic", anthropic(options)],
      ["responses", openaiResponses(options)],
    ] as const) {
      protocol = name;
      attempt = 0;
      cancelling = false;
      const updates: GenerationUpdate[] = [];
      const turn = await provider.complete({ messages: [] }, [], {
        onStream: (update) => updates.push(update),
      });
      expect(turn.toolCalls).toEqual([{ id: "c1", name: "echo", args: { text: "你好" } }]);
      expect(attempt).toBe(2);
      expect(updates.filter((update) => update.type === "attempt/start")).toHaveLength(2);
      expect(
        updates.filter((update) => update.type === "attempt/end").map((update) => update.state),
      ).toEqual(["error", "complete"]);
      expect(updates.filter((update) => update.type === "tool/end")).toEqual([
        {
          type: "tool/end",
          index: name === "chat" ? 0 : name === "anthropic" ? 2 : 1,
          id: "c1",
          name: "echo",
          input,
        },
      ]);
      expect(updates.at(-1)).toEqual({ type: "attempt/end", state: "complete" });
      for (const cancelAt of ["tool/delta", "tool/end"] as const) {
        const controller = new AbortController();
        const cancelled: GenerationUpdate[] = [];
        attempt = 0;
        cancelling = true;
        const stopped = await provider.complete({ messages: [] }, [], {
          signal: controller.signal,
          onStream(update) {
            cancelled.push(update);
            if (update.type === cancelAt) controller.abort();
          },
        });
        expect(stopped.stopReason).toBe("aborted");
        expect(stopped.toolCalls).toEqual([]);
        if (cancelAt === "tool/delta")
          expect(cancelled.some((update) => update.type === "tool/end")).toBe(false);
        const cancelledAt = cancelled.findIndex((update) => update.type === cancelAt);
        expect(cancelledAt).toBeGreaterThanOrEqual(0);
        expect(
          cancelled.slice(cancelledAt + 1).filter((update) => update.type !== "attempt/end"),
        ).toEqual([]);
        expect(cancelled.at(-1)).toEqual({ type: "attempt/end", state: "aborted" });
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("withRetry", () => {
  const noSleep = { sleep: async () => {} };

  it("可重试错误重试到成功,次数与退避可观测", async () => {
    let calls = 0;
    const delays: number[] = [];
    const out = await withRetry(
      async () => {
        calls++;
        if (calls < 3) throw new ProviderError("provider 503: busy", { status: 503 });
        return "ok";
      },
      { sleep: async (ms) => void delays.push(ms), baseDelayMs: 100 },
    );
    expect(out).toBe("ok");
    expect(calls).toBe(3);
    expect(delays).toHaveLength(2);
    expect(delays[1]).toBeGreaterThan(delays[0] ?? 0); // 指数退避
  });

  it("上下文溢出不重试(交给压缩恢复);400 不重试;打断不重试", async () => {
    let calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new ProviderError("provider 400: prompt is too long", { status: 400 });
      }, noSleep),
    ).rejects.toThrow("prompt is too long");
    expect(calls).toBe(1);

    calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new ProviderError("provider 400: bad", { status: 400 });
      }, noSleep),
    ).rejects.toThrow("bad");
    expect(calls).toBe(1);

    // 在实际退避等待期间取消,应立即结束且不发出下一次请求。
    const controller = new AbortController();
    let ready!: () => void;
    const waiting = new Promise<void>((resolve) => {
      ready = resolve;
    });
    calls = 0;
    const pending = withRetry(
      async () => {
        calls++;
        throw new ProviderError("429", { status: 429, retryAfterMs: 30000 });
      },
      { signal: controller.signal, onRetry: ready },
    );
    const interrupted = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await waiting;
    controller.abort();
    await interrupted;
    expect(calls).toBe(1);
    await expect(
      withRetry(async () => calls++, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(1);
  });

  it("缺省预算 3 次、2 秒起 ×2;服务端要求的等待 60 秒内照等,更长直接失败", async () => {
    const delays: number[] = [];
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          if (calls === 1) throw new ProviderError("429", { status: 429, retryAfterMs: 40_000 });
          throw new ProviderError("provider 503", { status: 503 });
        },
        { sleep: async (ms) => void delays.push(ms) },
      ),
    ).rejects.toThrow("provider 503");
    expect(calls).toBe(4);
    expect(delays[0]).toBe(40_000);
    expect(delays[1]).toBeGreaterThanOrEqual(3200);
    expect(delays[1]).toBeLessThanOrEqual(4800);
    expect(delays[2]).toBeGreaterThanOrEqual(6400);
    expect(delays[2]).toBeLessThanOrEqual(9600);

    calls = 0;
    await expect(
      withRetry(async () => {
        calls++;
        throw new ProviderError("429", { status: 429, retryAfterMs: 60_001 });
      }, noSleep),
    ).rejects.toThrow("429");
    expect(calls).toBe(1);

    // 响应头里的数字可带小数;Date.parse 会把 "1.5" 与 "-1" 当成过去的日期,变成不等待。
    const wait = (headers: Record<string, string>) => parseRetryAfter(new Headers(headers));
    expect([wait({ "retry-after": "1.5" }), wait({ "retry-after": "20.0" })]).toEqual([
      1500, 20_000,
    ]);
    expect(wait({ "retry-after": "-1" })).toBeUndefined();
    expect(wait({ "retry-after-ms": "1500.5", "retry-after": "9" })).toBe(1500.5);
    expect(wait({ "retry-after-ms": "-5", "retry-after": "20" })).toBe(20_000);
    expect(wait({ "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" })).toBe(0);
  });

  it("用尽 maxRetries 后抛出最后一次错误", async () => {
    let calls = 0;
    await expect(
      withRetry(
        async () => {
          calls++;
          throw new ProviderError("provider 500", { status: 500 });
        },
        { ...noSleep, maxRetries: 2 },
      ),
    ).rejects.toThrow("provider 500");
    expect(calls).toBe(3);
  });
});

describe("错误归一", () => {
  it("失败响应回显请求头时,凭据换成占位再往下传;成功的响应不动", async () => {
    const key = "sk-test-FAKE1234567890";
    const init = { headers: { authorization: `Bearer ${key}`, "x-api-key": key } };
    const failed = await withoutCredentials(
      new Response(`you sent Bearer ${key} and ${key}`, { status: 400 }),
      init,
    );
    expect(failed.status).toBe(400);
    expect(await failed.text()).toBe("you sent [redacted credential] and [redacted credential]");
    const ok = new Response(key, { status: 200 });
    expect(await withoutCredentials(ok, init)).toBe(ok);
    // 状态 200 的流里用 error 事件回显的,三种协议都换掉;正文与 body 字段一样处理。
    const server = createServer((req, res) => {
      // 列模型:失败正文里回显请求头。
      if (req.method === "GET") {
        res.writeHead(401).end(`denied ${JSON.stringify(req.headers)}`);
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      // 后一次出现正好跨过 300 字的截断处:留在末尾的半截也算凭据。
      const message = `you sent ${key} ${".".repeat(255)} ${key}`;
      const error = { type: "auth", code: "auth", message };
      res.end(`data: ${JSON.stringify({ type: "error", error })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      for (const create of [openaiCompat, openaiResponses, anthropic]) {
        const error = await create({ baseUrl, apiKey: key, model: "m" })
          .complete({ messages: [] }, [], { maxRetries: 0 })
          .catch((reason: ProviderError) => reason);
        expect(error).toMatchObject({
          message: expect.stringContaining("you sent [redacted credential]"),
        });
        expect(`${error} ${JSON.stringify(error)}`).not.toContain(key.slice(0, 8));
        const listing = create({ baseUrl, apiKey: key, model: "m" }).listModels?.();
        const refused = await Promise.resolve(listing).catch((reason: Error) => reason.message);
        expect(refused).toContain("provider 401: denied");
        expect(refused).not.toContain(key.slice(0, 8));
      }
    } finally {
      server.close();
    }
  });
  it("密钥里夹着换行时不发请求,报错只有请求头的名字;列模型与生成都一样", async () => {
    const provider = openaiResponses({
      baseUrl: "http://127.0.0.1:9",
      apiKey: "sk-test\nINNER",
      model: "m",
    });
    const attempts: (() => Promise<unknown> | undefined)[] = [
      () => provider.complete({ messages: [] }, []),
      () => provider.listModels?.(),
    ];
    for (const attempt of attempts) {
      const error = await Promise.resolve()
        .then(attempt)
        .then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
      expect(String(error)).toContain("authorization");
      expect(String(error)).not.toMatch(/sk-test|INNER/);
      // 重试同一个密钥没有用。
      expect(isRetryable(error)).toBe(false);
    }
  });
  it("可重试判定:网络层失败重试,打断不重试", () => {
    expect(isRetryable(new TypeError("fetch failed"))).toBe(true);
    expect(isRetryable(new Error("stream ended without finish_reason"))).toBe(true);
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isRetryable(abort)).toBe(false);
  });
});

describe("推理内容与用量归一(OpenAI 兼容)", () => {
  it("reasoning_content 单独累积,随 turn 返回;缓存命中与推理 token 归一", () => {
    const acc = newAcc();
    feedChunk(acc, { choices: [{ delta: { reasoning_content: "先想" } }] });
    feedChunk(acc, { choices: [{ delta: { reasoning_content: "一想" } }] });
    feedChunk(acc, { choices: [{ delta: { content: "答案" }, finish_reason: "stop" }] });
    feedChunk(acc, {
      choices: [],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        prompt_cache_hit_tokens: 640,
        completion_tokens_details: { reasoning_tokens: 30 },
      },
    });
    const turn = finishAcc(acc, false);
    expect(turn.reasoning).toBe("先想一想");
    expect(turn.text).toBe("答案");
    expect(turn.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      cacheReadTokens: 640,
      reasoningTokens: 30,
    });
  });

  it("toWire:给了 reasoningField 才回传推理,且每条 assistant 都带(缺失补空串)", () => {
    const withReasoning = toWire(
      [{ role: "assistant", content: "a", toolCalls: [], reasoning: "r" }],
      "reasoning_content",
    );
    expect(withReasoning.messages[0]).toMatchObject({ reasoning_content: "r" });
    const missing = toWire(
      [{ role: "assistant", content: "a", toolCalls: [] }],
      "reasoning_content",
    );
    expect(missing.messages[0]).toMatchObject({ reasoning_content: "" });
    const plain = toWire([{ role: "assistant", content: "a", toolCalls: [], reasoning: "r" }]);
    expect(plain.messages[0]).not.toHaveProperty("reasoning_content");
  });
});

describe("Anthropic 用量归一", () => {
  it("input_tokens 不含缓存,占窗输入 = 三者之和;缓存命中单列", () => {
    const acc = newAnthropicAcc();
    feedAnthropicEvent(acc, {
      type: "message_start",
      message: {
        usage: { input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100 },
      },
    });
    feedAnthropicEvent(acc, {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 7 },
    });
    expect(finishAnthropicAcc(acc, false).usage).toEqual({
      inputTokens: 115,
      outputTokens: 7,
      cacheReadTokens: 100,
      cacheWriteTokens: 5,
    });
    // 一小时档的写入量单列,计价不同。
    const long = newAnthropicAcc();
    feedAnthropicEvent(long, {
      type: "message_start",
      message: {
        usage: {
          input_tokens: 10,
          cache_creation_input_tokens: 5,
          cache_creation: { ephemeral_1h_input_tokens: 5 },
        },
      },
    });
    feedAnthropicEvent(long, { type: "message_delta", delta: { stop_reason: "end_turn" } });
    expect(finishAnthropicAcc(long, false).usage).toMatchObject({
      cacheWriteTokens: 5,
      cacheWrite1hTokens: 5,
    });
  });
});
