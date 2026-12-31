// 错误处理(P1):分类、供应商原话、下一步提示;request/error 事件带分类与响应体;界面画错误卡。
import http from "node:http";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { COMMANDS } from "../cli/command-catalogue.js";
import { readRequestRecording } from "../cli/session-records.js";
import { createTuiApp } from "../cli/tui-app.js";
import { EventLog } from "../src/log.js";
import { runTurn } from "../src/loop.js";
import { anthropic } from "../src/providers/anthropic.js";
import {
  classifyError,
  errorMessage,
  hintFor,
  isContextOverflow,
  isRetryable,
  ProviderError,
  providerMessage,
} from "../src/providers/errors.js";
import { openaiCompat } from "../src/providers/openai-chat.js";
import { openaiResponses } from "../src/providers/openai-responses.js";
import { withRetry } from "../src/providers/retry.js";
import { StreamStall } from "../src/providers/sse.js";
import { textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

describe("classifyError", () => {
  it("按状态码、错误名与文案分类,溢出优先于状态码", () => {
    expect(classifyError(new ProviderError("x", { status: 401 }))).toBe("auth");
    expect(classifyError(new ProviderError("x", { status: 403 }))).toBe("auth");
    expect(classifyError(new ProviderError("x", { status: 404 }))).toBe("not_found");
    expect(classifyError(new ProviderError("x", { status: 429 }))).toBe("rate_limit");
    // 没有余额:等待与重试都没有用,下一步是充值或换模型。
    for (const spent of [
      new ProviderError("x", { status: 402, body: "Insufficient Balance" }),
      new ProviderError("x", { status: 429, body: '{"error":{"code":"insufficient_quota"}}' }),
    ])
      expect([classifyError(spent), isRetryable(spent)]).toEqual(["no_credit", false]);
    expect(classifyError(new ProviderError("x", { status: 500 }))).toBe("server");
    expect(classifyError(new ProviderError("x", { status: 400 }))).toBe("bad_request");
    expect(
      classifyError(new ProviderError("provider 400: prompt is too long", { status: 400 })),
    ).toBe("overflow");
    expect(classifyError(new StreamStall(1000))).toBe("stream");
    expect(classifyError(new ProviderError("stream ended without finish_reason"))).toBe("stream");
    expect(classifyError(new Error("fetch failed"))).toBe("network");
    expect(classifyError(new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } }))).toBe(
      "network",
    );
    const aborted = new Error("x");
    aborted.name = "AbortError";
    expect(classifyError(aborted)).toBe("aborted");
    expect(classifyError(new Error("something else"))).toBe("unknown");
    expect(classifyError("not an error")).toBe("unknown");
  });

  it("溢出文案逐家识别,限流与相似标识符不算;溢出不按临时错误重试,限流照常重试", async () => {
    // 样例取 pi 测试与注释里各家的原文;每家一条。
    const overflow = [
      "400 `prompt too long; exceeded max context length by 100918 tokens`", // Ollama
      '400 {"code":"1261","message":"Prompt too long"}', // z.ai
      '400 {"code":"1261","message":"Prompt exceeds max length"}', // z.ai 国内
      '400 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}', // Anthropic
      '400: {"message":"Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes"}', // OpenCode Go
      "Input is too long for requested model.", // Bedrock
      "Your input exceeds the context window of this model", // OpenAI
      "litellm.ContextWindowExceededError: Context Window exceeded for given call.", // LiteLLM
      "Error: 400 Input length (265330) exceeds model's maximum context length (262144).", // OpenAI 兼容
      "Prompt contains 140000 tokens, too large for model with 131072 maximum context length", // Mistral
      "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)", // Gemini
      "This model's maximum prompt length is 131072 but the request contains 537812 tokens", // xAI
      "Please reduce the length of the messages or completion", // Groq
      "Provider returned error: Input length 131393 exceeds the maximum allowed input length of 131040 tokens.", // Poolside
      "400 The input (516368 tokens) is longer than the model's context length (262144 tokens).", // Together
      "prompt token count of 140000 exceeds the limit of 128000", // Copilot
      "the request exceeds the available context size, try increasing it", // llama.cpp
      "tokens to keep from the initial prompt is greater than the context length", // LM Studio
      "invalid params, context window exceeds limit", // MiniMax
      "Your request exceeded model token limit: 262144 (requested: 300000)", // Kimi
      "Prompt has 5,958,968 tokens, but the configured context size is 256,000 tokens", // DS4
      "Range of input length should be [1, 129024]", // DashScope
      "custom-provider API error (413): Payload Too Large", // 任意家的 413
      "413", // 只有状态
      '400 {"code":"context_length_exceeded"}', // OpenAI 错误码
      "prompt is too long: 210000 tokens > 200000", // Anthropic
      "This model's maximum context length is 131072 tokens", // OpenAI 旧文案
      // 同一网关的三种写法(opencode #75907)
      "[400001] Input tokens (210000) exceed the model context limit 200000.",
      "[400001] Input tokens (190000) plus max_tokens (32000) total 222000, which exceeds the model context limit 200000.",
      "[BadRequestError] Input too long: model context limit 200000 tokens exceeded",
    ];
    const ordinary = [
      "Throttling error: Too many tokens, please wait before trying again.", // Bedrock 限流
      "Service unavailable: The service is temporarily unavailable.",
      "Rate limit exceeded, please retry after 30 seconds.",
      '400 {"code":"plugin_request_too_large","message":"plugin input rejected"}',
      "Unknown error code request_too_large2",
      '400: {"message":"failed to parse request: invalid value 413"}', // 413 只在正文里
      "4130 failed to parse request",
      "500 `model runner crashed unexpectedly`",
      "file size exceeds the limit of 20 MB",
      "Rate limit reached for tokens per minute", // OpenAI 限流
      "Input tokens per minute exceed the model rate limit 200000.", // 句式相近的限流
      "fetch failed",
    ];
    expect(overflow.filter((text) => !isContextOverflow(new Error(text)))).toEqual([]);
    expect(ordinary.filter((text) => isContextOverflow(new Error(text)))).toEqual([]);
    // 状态码先于正文:413 一律是溢出,429 一律不是。
    const tooLarge = new ProviderError("provider 413: Payload Too Large", { status: 413 });
    const throttled = new ProviderError("provider 429: Too many tokens, please wait", {
      status: 429,
      body: '{"message":"Too many tokens, please wait before trying again."}',
    });
    expect([classifyError(tooLarge), classifyError(throttled)]).toEqual(["overflow", "rate_limit"]);

    // 503 包着的溢出不重试,交给压缩;429 限流照常重试。
    const attempts = async (error: ProviderError) => {
      let calls = 0;
      await withRetry(
        async () => {
          calls++;
          if (calls === 1) throw error;
          return "ok";
        },
        { sleep: async () => {} },
      ).catch(() => {});
      return calls;
    };
    const wrapped = new ProviderError(
      "provider 503: litellm.ServiceUnavailableError: Requested token count exceeds the model's maximum context length of 131072 tokens.",
      { status: 503 },
    );
    expect([await attempts(wrapped), await attempts(throttled)]).toEqual([1, 2]);
  });

  it("错误文案保留供应商正文,只补充安全且不重复的底层错误码", () => {
    expect(
      providerMessage(
        new ProviderError("provider 401: …", {
          status: 401,
          body: '{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}',
        }),
      ),
    ).toBe("Incorrect API key provided (invalid_request_error)");
    expect(
      providerMessage(new ProviderError("x", { status: 502, body: "<html>bad gateway</html>" })),
    ).toBe("<html>bad gateway</html>");
    expect(providerMessage(new Error("plain"))).toBeUndefined();
    const dns = Object.assign(new Error("Private diagnostic content"), { code: "ENOTFOUND" });
    expect(errorMessage(new TypeError("fetch failed", { cause: dns }))).toBe(
      "fetch failed [ENOTFOUND]",
    );
    const aggregate = new AggregateError(
      [dns, dns, Object.assign(new Error("Hidden detail"), { code: "ECONNREFUSED" })],
      "Hidden aggregate message",
    );
    expect(errorMessage(new TypeError("fetch failed", { cause: aggregate }))).toBe(
      "fetch failed [ENOTFOUND, ECONNREFUSED]",
    );
    const cyclic = Object.assign(new Error("fetch failed"), {
      code: "UND_ERR_SOCKET",
      cause: undefined as unknown,
    });
    cyclic.cause = cyclic;
    expect(errorMessage(cyclic)).toBe("fetch failed [UND_ERR_SOCKET]");
    expect(
      errorMessage(
        new TypeError("fetch failed", {
          cause: { code: "invalid-token secret", message: "Private diagnostic content" },
        }),
      ),
    ).toBe("fetch failed");
    expect(
      errorMessage(Object.assign(new Error("ECONNRESET already shown"), { code: "ECONNRESET" })),
    ).toBe("ECONNRESET already shown");
    expect(errorMessage(new Error("plain"))).toBe("plain");
    expect(errorMessage("plain value")).toBe("plain value");
    expect(errorMessage(Object.create(null))).toBe("Unknown error");
    const metadataError = Object.defineProperty(new Error("Known message"), "code", {
      get() {
        throw new Error("Unreadable metadata");
      },
    });
    expect(errorMessage(metadataError)).toBe("Known message");
  });

  it("hintFor 每类都指向一个动作,并带上供应商与模型名", () => {
    expect(hintFor("auth", { providerName: "deepseek" })).toContain("/login");
    expect(hintFor("not_found", { model: "gpt-9" })).toContain("gpt-9");
    expect(hintFor("overflow")).toContain("/compact");
    expect(hintFor("bad_request")).toContain("wire JSON");
    expect(hintFor("stream")).toContain("stallTimeoutMs");
    expect(hintFor("unknown")).toContain("received");
    const commands = new Set(COMMANDS.map((command) => command.name));
    for (const kind of ["auth", "not_found", "overflow"] as const) {
      for (const match of hintFor(kind).matchAll(/(?:^|\s)\/([a-z]+)\b/g))
        expect(commands.has(match[1] as string)).toBe(true);
    }
  });
});

describe("request/error 事件与错误卡", () => {
  it("HTTP鉴权、异常终止与网络断连:分类、执行边界、原始尝试和回放保持一致", async () => {
    let disconnected: false | "before" | "empty" | "partial" | "partial-once" | "partial-tool" =
      false;
    let networkCalls = 0;
    let finishReason: string | undefined;
    let finishProtocol: "chat" | "anthropic" = "chat";
    let finishWithTools = true;
    let finishCalls = 0;
    const server = http.createServer((_req, res) => {
      if (finishReason !== undefined) {
        finishCalls++;
        if (finishProtocol === "anthropic") {
          const events = [
            { type: "message_start", message: { usage: { input_tokens: 10 } } },
            { type: "content_block_start", index: 0, content_block: { type: "text" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: {
                type: "text_delta",
                text: finishCalls === 1 ? "Visible partial reply." : "Done.",
              },
            },
            ...(finishCalls === 1 && finishWithTools
              ? [
                  {
                    type: "content_block_start",
                    index: 1,
                    content_block: { type: "tool_use", id: "c1", name: "count" },
                  },
                  {
                    type: "content_block_delta",
                    index: 1,
                    delta: { type: "input_json_delta", partial_json: "{}" },
                  },
                ]
              : []),
            {
              type: "message_delta",
              delta: { stop_reason: finishCalls === 1 ? finishReason : "end_turn" },
            },
            { type: "message_stop" },
          ];
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
          return;
        }
        const unfinished = finishReason === "unfinished";
        const streamError = finishReason === "stream-error";
        const cutArguments = finishReason === "cut-arguments";
        const lateError = finishReason === "late-error";
        const noFinishReason =
          unfinished || streamError || cutArguments || finishReason === "sentinel-only";
        const choice =
          finishCalls === 1
            ? {
                delta: {
                  content: "Visible partial reply.",
                  ...(finishWithTools
                    ? {
                        tool_calls: [
                          {
                            index: 0,
                            id: "c1",
                            function: { name: "count", arguments: cutArguments ? '{"n":' : "{}" },
                          },
                        ],
                      }
                    : {}),
                },
                finish_reason: noFinishReason ? null : lateError ? "tool_calls" : finishReason,
              }
            : { delta: { content: "Done." }, finish_reason: "stop" };
        res.writeHead(200, { "content-type": "text/event-stream" });
        const ending = unfinished
          ? 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}'
          : `${(streamError || lateError) && finishCalls === 1 ? `data: {"error":{"message":"${finishReason}"}}\n\n` : ""}data: [DONE]\n\n`;
        res.end(`data: ${JSON.stringify({ choices: [choice] })}\n\n${ending}`);
        return;
      }
      if (disconnected) {
        _req.resume();
        _req.on("end", () => {
          networkCalls++;
          if (disconnected === "before") _req.socket.destroy();
          else if (disconnected === "partial-once" && networkCalls > 1) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              'data: {"choices":[{"delta":{"content":"Recovered."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
            );
          } else {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(
              disconnected === "empty"
                ? ": connected\n\n"
                : disconnected === "partial-tool"
                  ? 'data: {"choices":[{"delta":{"content":"Partial reply only.","tool_calls":[{"index":0,"id":"c1","function":{"name":"count","arguments":"{"}}]}}]}\n\n'
                  : 'data: {"choices":[{"delta":{"content":"Partial reply only."}}]}\n\n',
            );
            setTimeout(() => res.destroy(), 20);
          }
        });
        return;
      }
      res.writeHead(401, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "Incorrect API key provided", type: "invalid_request_error" },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const provider = openaiCompat({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "bad",
      model: "m",
      retry: { baseDelayMs: 1 },
    });
    try {
      // 内核层:事件字段
      const log = new EventLog();
      log.append({ type: "session/start", at: "", model: "m", system: "s" });
      log.append({ type: "user/message", at: "", text: "hi" });
      await expect(runTurn({ log, provider, tools: [] })).rejects.toBeInstanceOf(ProviderError);
      const err = log.events.find((e) => e.type === "request/error");
      expect(err).toMatchObject({
        status: 401,
        kind: "auth",
        provider: "Incorrect API key provided (invalid_request_error)",
      });
      expect(err && "body" in err && err.body).toContain("Incorrect API key");

      const directory = testDirectory("clarook-network-error-");
      for (const [protocol, reason, withTools] of [
        ["chat", "content_filter", true],
        ["chat", "network_error", true],
        ["chat", "unknown_reason", true],
        ["chat", "error", true],
        ["chat", "unfinished", true],
        ["chat", "sentinel-only", true],
        // 流里报了错再发 [DONE]:已有工具调用时不执行也不重试,没有时整次重来。
        ["chat", "stream-error", true],
        ["chat", "stream-error", false],
        // 结束理由之后才报错也一样:完整的工具调用不执行。
        ["chat", "late-error", true],
        // 调用参数是半截 JSON 时 [DONE] 不算正常结束。
        ["chat", "cut-arguments", true],
        ["chat", "tool_calls", true],
        ["chat", "length", true],
        ["anthropic", "refusal", true],
        ["anthropic", "pause_turn", true],
        ["anthropic", "unknown_reason", true],
        ["anthropic", "tool_use", true],
        ["anthropic", "max_tokens", true],
        ["anthropic", "model_context_window_exceeded", true],
        ["anthropic", "max_tokens", false],
        ["anthropic", "model_context_window_exceeded", false],
        ["anthropic", "end_turn", false],
        ["anthropic", "stop_sequence", false],
        ["anthropic", "end_turn", true],
        ["anthropic", "tool_use", false],
      ] as const) {
        finishReason = reason;
        finishProtocol = protocol;
        finishWithTools = withTools;
        finishCalls = 0;
        let executed = 0;
        const file = join(directory, `${protocol}-${reason}-${withTools ? "tools" : "text"}.jsonl`);
        const finishLog = new EventLog(file);
        const count = defineTool({
          name: "count",
          description: "Count executions",
          parameters: Type.Object({}),
          async execute() {
            executed++;
            return textResult("counted");
          },
        });
        try {
          finishLog.append({ type: "session/start", at: "", model: "m", system: "s" });
          finishLog.append({ type: "user/message", at: "", text: "count" });
          const turn = runTurn({
            log: finishLog,
            provider:
              protocol === "chat"
                ? provider
                : anthropic({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "bad", model: "m" }),
            tools: [count],
          });
          // 读到 [DONE] 却没有 finish_reason:按有工具调用推断为 tool_calls,照常执行。
          const executes =
            withTools &&
            (reason === "tool_calls" || reason === "tool_use" || reason === "sentinel-only");
          const truncated = ["length", "max_tokens", "model_context_window_exceeded"].includes(
            reason,
          );
          if (
            executes ||
            truncated ||
            (!withTools && (reason === "end_turn" || reason === "stop_sequence"))
          ) {
            const outcome = await turn;
            expect(executed).toBe(executes ? 1 : 0);
            expect(finishCalls).toBe(withTools ? 2 : 1);
            if (withTools) {
              expect(outcome).toBe("idle");
              expect(finishLog.events.find((e) => e.type === "tool/result")).toMatchObject({
                isError: truncated,
              });
            } else {
              expect(outcome).toEqual(
                truncated ? { stopped: expect.stringContaining("Response incomplete") } : "idle",
              );
              expect(finishLog.events.filter((e) => e.type === "assistant/message")).toEqual([
                expect.objectContaining({
                  text: "Visible partial reply.",
                  stopReason: truncated ? "length" : "end",
                  extras: { stop_reason: reason },
                }),
              ]);
            }
            expect(finishLog.events.some((e) => e.type === "request/error")).toBe(false);
          } else if (
            reason === "unfinished" ||
            reason === "cut-arguments" ||
            (reason === "stream-error" && !withTools)
          ) {
            // 流没有报告结束:当作断流整次重来。半截的工具调用不执行,第二次的回答成为事实。
            expect(await turn).toBe("idle");
            expect(executed).toBe(0);
            expect(finishCalls).toBe(2);
            expect(finishLog.events.filter((e) => e.type === "retry")).toHaveLength(1);
            expect(finishLog.events.filter((e) => e.type === "assistant/message")).toEqual([
              expect.objectContaining({ text: "Done.", toolCalls: [] }),
            ]);
          } else {
            await expect(turn).rejects.toMatchObject({ name: "ProviderError", retryable: false });
            expect(executed).toBe(0);
            expect(finishCalls).toBe(1);
            expect(finishLog.events.find((e) => e.type === "request/error")).toMatchObject({
              kind: "stream",
              body: reason,
            });
            expect(finishLog.events.some((e) => e.type === "assistant/message")).toBe(false);
          }
          await finishLog.checkpoint();
          const request = finishLog.events.findIndex((e) => e.type === "request");
          const recording = readRequestRecording(file, finishLog.events, request);
          expect(recording?.attempts?.[0]?.response).toContain("Visible partial reply.");
          expect(recording?.attempts?.[0]?.response).toContain(
            reason === "unfinished"
              ? '"finish_reason":"stop"'
              : reason === "sentinel-only" || reason === "cut-arguments"
                ? '"finish_reason":null'
                : reason,
          );
        } finally {
          finishLog.recording?.dispose();
        }
      }

      // 流式文字已显示后取消,异常终止分类也不能吞掉用户要求保留的半截回答。
      finishProtocol = "anthropic";
      finishReason = "refusal";
      finishWithTools = true;
      finishCalls = 0;
      const cancel = new AbortController();
      const cancelledLog = new EventLog();
      cancelledLog.append({ type: "user/message", at: "", text: "cancel after text" });
      expect(
        await runTurn({
          log: cancelledLog,
          provider: anthropic({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "bad", model: "m" }),
          tools: [],
          signal: cancel.signal,
          onStream: (update) => {
            if (update.type === "text/delta") cancel.abort();
          },
        }),
      ).toBe("aborted");
      expect(cancelledLog.events.find((e) => e.type === "assistant/message")).toMatchObject({
        text: "Visible partial reply.",
        toolCalls: [],
        stopReason: "aborted",
      });
      expect(cancelledLog.events.some((e) => e.type === "request/error")).toBe(false);
      expect(finishCalls).toBe(1);
      finishReason = undefined;

      // 界面层:错误卡
      const log2 = new EventLog();
      const app = createTuiApp({
        terminal: new VirtualTerminal(110, 30),
        log: log2,
        provider,
        tools: [],
        compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
        info: { model: "m", providerName: "deepseek", sessionFile: "s" },
        systemPrompt: "s",
        onExit: () => {},
      });
      await app.submit("hi");
      const doc = app.lines(110).map(stripAnsi).join("\n");
      expect(doc).toContain("✗ request #1 failed  auth · HTTP 401");
      expect(doc).toContain("Incorrect API key provided");
      expect(doc).toContain("/login");
      expect(doc).toContain("chars of response body saved · /inspect raw 1");
      // 不重复:submit 的 catch 不再另打一行
      expect(doc.match(/Incorrect API key provided/g)?.length).toBe(1);
      await app.command("/inspect raw 1");
      expect(app.inspector.isOpen()).toBe(true);
      app.stop();

      // 断流不论流出的是文字还是工具调用参数都整次重来;末项关掉自动重试,在第一次就结束本轮。
      for (const [scenario, autoRetry] of [
        ["before", true],
        ["empty", true],
        ["partial", true],
        ["partial-tool", true],
        ["before", false],
      ] as const) {
        disconnected = scenario;
        networkCalls = 0;
        const attempts = autoRetry ? 4 : 1;
        const message =
          scenario === "before" ? "fetch failed [UND_ERR_SOCKET]" : "terminated [UND_ERR_SOCKET]";
        const file = join(directory, `${scenario}-${autoRetry}.jsonl`);
        const networkLog = new EventLog(file);
        const networkApp = createTuiApp({
          terminal: new VirtualTerminal(60, 30),
          log: networkLog,
          provider,
          tools: [],
          autoRetry,
          compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
          info: { model: "m", providerName: "local", sessionFile: file },
          systemPrompt: "s",
          onExit: () => {},
        });
        try {
          await networkApp.submit("hi");
          await networkLog.checkpoint();
          expect(networkCalls).toBe(attempts);
          const retries = networkLog.events.filter((e) => e.type === "retry");
          expect(retries).toHaveLength(attempts - 1);
          expect(retries.every((e) => e.error.includes("UND_ERR_SOCKET"))).toBe(true);
          expect(networkLog.events.find((e) => e.type === "request/error")).toMatchObject({
            error: message,
            kind: "network",
          });
          expect(networkApp.lines(60).map(stripAnsi).join("\n")).toContain(message);
          const request = networkLog.events.findIndex((e) => e.type === "request");
          const recording = readRequestRecording(file, networkLog.events, request);
          expect(recording?.attempts).toHaveLength(attempts);
          if (scenario === "partial" || scenario === "partial-tool") {
            expect(recording?.attempts?.[0]?.response).toContain("Partial reply only.");
            expect(networkLog.events.some((e) => e.type === "assistant/message")).toBe(false);
            await networkApp.command("/inspect raw 1");
            const received = networkApp.inspector.lines(60).map(stripAnsi).join("\n");
            expect(received).toContain("Request failed · network");
            expect(received).toContain("HTTP attempt 1 · 200");
          }
          const ends = networkLog.events.filter(
            (e) => e.type === "ext/event" && e.source === "recording" && e.kind === "http/end",
          );
          expect(ends).toHaveLength(attempts);
          expect(
            ends.every(
              (e) => e.type === "ext/event" && String(e.payload.error).includes("UND_ERR_SOCKET"),
            ),
          ).toBe(true);
        } finally {
          networkApp.stop();
          networkLog.recording?.dispose();
        }
        const replay = createTuiApp({
          terminal: new VirtualTerminal(60, 30),
          log: EventLog.load(file),
          provider,
          tools: [],
          compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
          info: { model: "m", providerName: "local", sessionFile: file },
          systemPrompt: "s",
          onExit: () => {},
        });
        try {
          expect(replay.lines(60).map(stripAnsi).join("\n")).toContain("UND_ERR_SOCKET");
          expect(networkCalls).toBe(attempts);
        } finally {
          replay.stop();
        }
      }

      // 文字流到一半断开、重试成功:只留第二次的回答,半截文字不留在界面和事实里。
      disconnected = "partial-once";
      networkCalls = 0;
      const recoveredLog = new EventLog();
      const recoveredApp = createTuiApp({
        terminal: new VirtualTerminal(60, 30),
        log: recoveredLog,
        provider,
        tools: [],
        compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
        info: { model: "m", providerName: "local", sessionFile: "s" },
        systemPrompt: "s",
        onExit: () => {},
      });
      try {
        await recoveredApp.submit("hi");
        expect(networkCalls).toBe(2);
        expect(recoveredLog.events.filter((e) => e.type === "retry")).toHaveLength(1);
        expect(recoveredLog.events.filter((e) => e.type === "assistant/message")).toEqual([
          expect.objectContaining({ text: "Recovered." }),
        ]);
        const screen = recoveredApp.lines(60).map(stripAnsi).join("\n");
        expect(screen).toContain("Recovered.");
        expect(screen).not.toContain("Partial reply only.");
      } finally {
        recoveredApp.stop();
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }, 30000);

  it("换模型后剩下的重试不再发给原来的模型:正在等的立刻结束,用新模型重发", async () => {
    let calls = 0;
    let arrived = () => {};
    let held: Promise<void> | undefined;
    const server = http.createServer(async (_req, res) => {
      calls++;
      arrived();
      await held;
      // 照单等待会超过用例时限,只有提前结束等待才走得到下一步。
      res.writeHead(503, { "retry-after": "50" });
      res.end("busy");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as { port: number };
    const opts = { baseUrl: `http://127.0.0.1:${port}`, apiKey: "k", model: "old" };
    try {
      for (const [name, provider, inFlight, autoRetry] of [
        ["chat", openaiCompat(opts), false, true],
        ["anthropic", anthropic(opts), false, true],
        ["responses", openaiResponses(opts), false, true],
        // 换的时候请求还在路上:让它答完;答的是失败才换。
        ["in flight", openaiCompat(opts), true, true],
        // 关掉自动重试的会话照旧停下。
        ["no retry", openaiCompat(opts), true, false],
      ] as const) {
        calls = 0;
        const log = new EventLog();
        const app = createTuiApp({
          terminal: new VirtualTerminal(80, 30),
          log,
          provider,
          tools: [],
          autoRetry,
          compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
          info: { model: "old", providerName: "local", sessionFile: "s" },
          systemPrompt: "s",
          onExit: () => {},
        });
        const next = {
          model: "new",
          complete: async () => ({ text: "From new.", toolCalls: [], stopReason: "end" as const }),
        };
        let release = () => {};
        held = inFlight
          ? new Promise((r) => {
              release = r;
            })
          : undefined;
        const ready = new Promise<void>((r) => {
          if (inFlight) arrived = r;
          else
            log.subscribe((e) => {
              if (e.type === "retry") r();
            });
        });
        try {
          const turn = app.submit("hi");
          await ready;
          app.agent.setProvider(next);
          release();
          await turn;
          expect(calls, name).toBe(1);
          const requests = log.events.flatMap((e) => (e.type === "request" ? [e.model] : []));
          expect(requests, name).toEqual(autoRetry ? ["old", "new"] : ["old"]);
          expect(log.events.filter((e) => e.type === "request/error")).toHaveLength(1);
          expect(log.events.at(-1)?.type, name).toBe(
            autoRetry ? "assistant/message" : "request/error",
          );
        } finally {
          app.stop();
        }
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
