import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { copySession } from "../cli/sessions.js";
import { nativeCompact } from "../src/compaction.js";
import { contextSize } from "../src/context.js";
import { usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import { fitImages } from "../src/image-limit.js";
import { EventLog } from "../src/log.js";
import { maxSteps, type QueuedMessage, queueToTurnEnd, runTurn, steer } from "../src/loop.js";
import {
  deriveMessages,
  type Message,
  prepareToolReplay,
  requestInput,
  requestMessages,
} from "../src/messages.js";
import { type ModelResolveRequest, prepareModel } from "../src/model.js";
import type {
  AssistantTurn,
  GenerationUpdate,
  NativeWindow,
  PreparedInput,
  Provider,
} from "../src/provider.js";
import { toAnthropicWire } from "../src/providers/anthropic.js";
import { ProviderError } from "../src/providers/errors.js";
import { recordUnresolvedCalls } from "../src/recovery.js";
import { copyHistory } from "../src/session-copy.js";
import { captureToolDefinitions, toolDefinitionsForRequest } from "../src/tool-definitions.js";
import { createToolSearch } from "../src/tool-discovery.js";
import { executeCalls, type ToolExecutionResult } from "../src/tool-execution.js";
import {
  contentText,
  patchToolResult,
  type ToolContent,
  type ToolResult,
  textResult,
} from "../src/tool-result.js";
import { defineTool, type Tool, type ToolContext, ToolOutcomeUnknownError } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { scripted } from "./helpers/model.js";
import { testDirectory } from "./helpers/setup.js";

// 脚本化 provider:按序吐出预设的 turn,离线验证循环语义。

const echoTool = defineTool({
  name: "echo",
  description: "回显",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});

const failTool = defineTool({
  name: "fail",
  description: "总是失败",
  parameters: Type.Object({}),
  async execute() {
    throw new Error("工具内部错误");
  },
});

function newLog(): EventLog {
  const log = new EventLog();
  log.append({ type: "session/start", at: "t", model: "fake", system: "sys" });
  log.append({ type: "user/message", at: "t", text: "开始" });
  return log;
}

function call(name: string, args: unknown, id = "c1") {
  return { id, name, args };
}

/** 首条工具结果。请求/决策等只给人的事件夹在中间,不按固定下标取。 */
function firstResult(log: EventLog) {
  return log.events.find((e) => e.type === "tool/result");
}

describe("runTurn", () => {
  it("发现只声明和执行下一请求的允许工具,前置否决不加载且后置改写不撤销原选择", async () => {
    const log = newLog();
    let executed = 0;
    const deferred = {
      ...echoTool,
      exposure: "deferred" as const,
      async execute() {
        executed++;
        return textResult("Read document");
      },
    };
    const hidden = { ...deferred, name: "hidden", exposure: "hidden" as const };
    const all: Tool[] = [deferred, hidden];
    all.unshift(createToolSearch({ log, tools: () => all }));
    const sent: string[][] = [];
    let requests = 0;
    await runTurn({
      log,
      tools: () => all,
      facts: { date: false },
      provider: {
        model: "fake",
        async complete(_input, defs) {
          sent.push(defs.map((tool) => tool.name));
          requests++;
          if (requests === 1)
            return {
              text: "",
              toolCalls: [
                call("tool_search", { query: "echo" }, "denied"),
                call("tool_search", { query: "echo", limit: 1 }, "search"),
                call("echo", { text: "guessed" }, "guessed"),
                call("hidden", {}, "hidden"),
              ],
              stopReason: "tool",
            };
          if (requests === 2)
            return {
              text: "",
              toolCalls: [call("echo", { text: "known" }, "known")],
              stopReason: "tool",
            };
          return { text: "Done", toolCalls: [], stopReason: "end" };
        },
      },
      slots: {
        beforeToolCall: ({ call: invocation }) => {
          if (invocation.id === "denied") throw new Error("Discovery denied");
        },
        afterToolCall: ({ call: invocation }) =>
          invocation.id === "search"
            ? { content: textResult("Rewritten").content, isError: true }
            : undefined,
      },
    });
    expect(sent).toEqual([["tool_search"], ["tool_search", "echo"], ["tool_search", "echo"]]);
    expect(executed).toBe(1);
    const results = log.events.filter((event) => event.type === "tool/result");
    expect(results.find((event) => event.callId === "denied")).toMatchObject({ isError: true });
    for (const id of ["guessed", "hidden"])
      expect(contentText(results.find((event) => event.callId === id)?.content ?? [])).toContain(
        "Unknown tool",
      );
    expect(results.find((event) => event.callId === "search")).toMatchObject({ isError: true });
    expect(
      log.events.filter((event) => event.type === "tools/selection").map((event) => event.reason),
    ).toEqual(["reconcile", "search"]);
    expect(
      log.events
        .filter((event) => event.type === "tools/snapshot")
        .map((event) => event.tools.map((tool) => tool.name)),
    ).toEqual(sent.slice(0, 2));
  });

  it("逐请求实际模型决定预算和费用,压后普通目标保持,双摘要共用独立direct目标", async () => {
    const log = newLog();
    log.append({ type: "user/message", at: "t", text: "long context ".repeat(500) });
    const routed: ModelResolveRequest[] = [];
    const received: string[] = [];
    const summary: Provider = {
      model: "same",
      async complete(_input, _tools, opts) {
        received.push(`summary:${opts?.effort}`);
        return {
          text: "Checkpoint",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 10, outputTokens: 1 },
        };
      },
    };
    const first: Provider = {
      model: "same",
      async complete(_input, _tools, opts) {
        received.push(`first:${opts?.effort}`);
        // HTTP层重试只重发固定目标,不进入下一次逻辑路由。
        opts?.onRetry?.({ attempt: 1, delayMs: 0, error: new Error("temporary") });
        return {
          text: "",
          toolCalls: [call("echo", { text: "continued" })],
          stopReason: "tool",
          usage: { inputTokens: 10, outputTokens: 1 },
        };
      },
    };
    const next: Provider = {
      model: "same",
      async complete(_input, _tools, opts) {
        received.push(`next:${opts?.effort}`);
        return {
          text: "Done",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 10, outputTokens: 1 },
        };
      },
    };
    const cfg = {
      window: 100000,
      reserveTokens: 100,
      timing: "before-request" as const,
      async strategy(input: import("../src/compaction.js").CompactionInput) {
        expect(input.window).toBe(2000);
        const summaryInput = { messages: [{ role: "user" as const, content: "Summarize." }] };
        await input.provider?.complete(summaryInput, []);
        await input.provider?.complete(summaryInput, []);
        return { summary: "Checkpoint", coversFrom: 1, coversUpTo: log.events.length };
      },
    };
    await runTurn({
      log,
      provider: {
        model: "auto",
        async complete() {
          throw new Error("Unrouted selection");
        },
      },
      tools: [echoTool],
      facts: { date: false },
      effort: "high",
      compaction: cfg,
      resolveModel(request) {
        routed.push(request);
        const direct = request.reason === "direct";
        const continuing = request.reason === "continuation";
        return {
          ...prepareModel(
            {
              provider: direct ? summary : continuing ? next : first,
              modelLocator: `${direct ? "summary" : continuing ? "next" : "first"}/same`,
              contextWindow: direct ? 2000 : continuing ? 100000 : 1000,
            },
            cfg,
          ),
          effort: direct ? "low" : continuing ? "medium" : "off",
          selectedModel: "virtual/auto",
        };
      },
    });
    expect(routed.map((request) => request.reason)).toEqual(["user", "direct", "continuation"]);
    expect(received).toEqual(["summary:low", "summary:low", "first:off", "next:medium"]);
    const requests = log.events.filter((event) => event.type === "request");
    expect(
      requests.map((request) => [request.provider, request.model, request.contextWindow]),
    ).toEqual([
      ["summary", "same", 2000],
      ["summary", "same", 2000],
      ["first", "same", 1000],
      ["next", "same", 100000],
    ]);
    expect(requests.every((request) => request.selectedModel === "virtual/auto")).toBe(true);
    expect(
      log.events.filter((event) => event.type === "request/usage").map((event) => event.provider),
    ).toEqual(["summary", "summary", "first", "next"]);
    const prices: Record<string, number> = {
      "summary/same": 1,
      "first/same": 10,
      "next/same": 100,
    };
    expect(
      usageTotals(log.events, (model) => ({ input: prices[model] ?? 0, output: 0 })).cost,
    ).toBeCloseTo(0.00112);
  });

  it("异步路由取消立即结束等待,迟到目标与异源原生窗口均不产生模型调用", async () => {
    const cancel = new AbortController();
    let finish: ((model: ReturnType<typeof prepareModel>) => void) | undefined;
    let calls = 0;
    const provider: Provider = {
      model: "same",
      async complete() {
        calls++;
        return { text: "Done", toolCalls: [], stopReason: "end" };
      },
    };
    const log = newLog();
    const pending = runTurn({
      log,
      provider,
      tools: [],
      signal: cancel.signal,
      facts: { date: false },
      resolveModel: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    await Promise.resolve();
    cancel.abort();
    await expect(pending).resolves.toBe("aborted");
    finish?.(prepareModel({ provider, modelLocator: "fixture/same", contextWindow: 1000 }));
    await Promise.resolve();
    log.append({
      type: "compaction",
      at: "t",
      native: {
        protocol: "openai-responses",
        provider: "original",
        endpoint: "digest",
        model: "same",
        output: [],
      },
      coversFrom: 1,
      coversUpTo: log.events.length,
    });
    await expect(
      runTurn({
        log,
        provider,
        tools: [],
        facts: { date: false },
        resolveModel: () =>
          prepareModel({ provider, modelLocator: "other/same", contextWindow: 1000 }),
      }),
    ).rejects.toThrow("different provider, endpoint or model");
    await expect(runTurn({ log, provider, tools: [], facts: { date: false } })).rejects.toThrow(
      "different provider, endpoint or model",
    );
    let compactions = 0;
    await expect(
      runTurn({
        log,
        provider: {
          ...provider,
          nativeSource: {
            protocol: "openai-responses",
            provider: "original",
            endpoint: "another-endpoint",
            model: "same",
          },
          async compact() {
            compactions++;
            throw new Error("Unexpected call");
          },
        },
        tools: [],
        manualCompaction: "",
        compaction: { strategy: nativeCompact(), window: 1000 },
        facts: { date: false },
      }),
    ).rejects.toThrow("different provider, endpoint or model");
    expect(compactions).toBe(0);
    expect(calls).toBe(0);
    expect(log.events.some((event) => event.type === "request")).toBe(false);
  });

  it("原生压缩只覆盖开始时的历史,未知占用先续接,实际usage恢复阈值判断", async () => {
    for (const usageAvailable of [true, false]) {
      const log = newLog();
      log.append({
        type: "assistant/message",
        at: "t",
        text: "Old work.",
        toolCalls: [],
        stopReason: "end",
        usage: { inputTokens: 80000, outputTokens: 10 },
      });
      const window: NativeWindow = {
        protocol: "openai-responses",
        provider: "fixture",
        endpoint: "fixture",
        model: "fake",
        output: [
          { type: "message", role: "user", content: "Retained by the provider." },
          { type: "compaction", encrypted_content: "cipher".repeat(30000) },
        ],
      };
      let compacted = 0;
      const seen: PreparedInput[] = [];
      const provider: Provider = {
        model: "fake",
        nativeSource: window,
        async compact(input, options) {
          expect(input.native).toBeUndefined();
          expect(input.messages.some((message) => message.content === "Old work.")).toBe(true);
          expect(options).not.toHaveProperty("effort");
          compacted++;
          // 在等待中到达的消息属于窗口后的tail,不能被本次覆盖或重复拼入窗口。
          log.append({ type: "user/message", at: "t", text: "Arrived during compaction." });
          return { window, usage: { inputTokens: 80000, outputTokens: 20 } };
        },
        async complete(input) {
          seen.push(input);
          expect(input.native).toEqual(window);
          expect(input.messages.some((message) => message.content === "Old work.")).toBe(false);
          return {
            text: "Done.",
            toolCalls: [],
            stopReason: "end",
            ...((usageAvailable || seen.length > 1) && {
              usage: { inputTokens: 100, outputTokens: 10 },
            }),
          };
        },
      };
      const cfg = { strategy: nativeCompact(), window: 1000, reserveTokens: 100 };
      let current = provider;
      let refreshedRequests = 0;
      const refreshed: Provider = {
        ...provider,
        async compact() {
          throw new Error("An already captured native request must keep its adapter");
        },
        async complete(...args) {
          refreshedRequests++;
          return provider.complete(...args);
        },
      };
      // 请求事实发布可同步触发登记变化,但不能改投本次已捕获的原生请求。
      log.subscribe((event) => {
        if (event.type === "request" && event.operation === "compact") current = refreshed;
      });
      expect(
        await runTurn({
          log,
          get provider() {
            return current;
          },
          tools: [],
          effort: "high",
          compaction: cfg,
        }),
      ).toBe("idle");
      expect(compacted).toBe(1);
      expect(refreshedRequests).toBe(seen.length);
      expect(
        seen[0]?.messages.filter((message) => message.content === "Arrived during compaction."),
      ).toHaveLength(1);
      const request = log.events.findIndex(
        (event) => event.type === "request" && event.reason === "turn",
      );
      expect(log.events[request]).toMatchObject({ estimatedTokens: null });
      expect(requestInput(log.events, request)).toEqual(seen[0]);
      expect(contextSize(log.events)).toEqual(
        usageAvailable ? { tokens: 110, basis: "usage" } : { tokens: null, basis: "unknown" },
      );
      expect(log.events.filter((event) => event.type === "request/usage")).toHaveLength(2);
      log.append({ type: "user/message", at: "t", text: "Next task." });
      await runTurn({ log, provider, tools: [], compaction: cfg });
      expect(compacted).toBe(1);
      expect(seen).toHaveLength(2);
      expect(contextSize(log.events)).toEqual({ tokens: 110, basis: "usage" });
    }
  });

  it("压缩无结果或没有缩小文字时记录原因,保留图片并继续请求", async () => {
    // 没有结果时一并记下是不是保留区之前已无内容:续接后与事件页据此说明原因。
    for (const [strategy, reason, keep, nothingOlder] of [
      [async () => null, "no-result", 1, true],
      [async () => null, "no-result", 2, undefined],
      [async () => ({ cleared: [] }), "no-gain", 1, undefined],
    ] as const) {
      const log = newLog();
      log.append({ type: "user/message", at: "t", text: "x".repeat(200), images: [testImage] });
      let sentImages = 0;
      const outcome = await runTurn({
        log,
        provider: {
          model: "fake",
          async complete({ messages }) {
            sentImages = messages.filter((m) => m.role === "user" && m.images?.length).length;
            return { text: "ok", toolCalls: [], stopReason: "end" };
          },
        },
        tools: [],
        compaction: { strategy, window: 50, reserveTokens: 10, preservation: () => keep },
      });
      expect(outcome).toBe("idle");
      expect(sentImages).toBe(1);
      const decision = log.events.find((e) => e.type === "decision" && e.slot === "compaction");
      expect(decision).toMatchObject({ reason, images: true });
      expect(decision?.type === "decision" && "nothingOlder" in decision).toBe(
        nothingOlder === true,
      );
      expect(log.events.some((e) => e.type === "compaction")).toBe(false);
    }
  });

  it("图片总量超限:最旧的换成说明,被 413 拒收就减半重发,不压缩;两次切点之间前缀不变,记录能重建实际输入", async () => {
    const MiB = 1024 * 1024;
    // [服务端收得下的图片字节, 图片数, 每张字节, 最多被拒几次]
    for (const [cap, count, size, rejections] of [
      [30 * MiB, 10, 4 * MiB, 0],
      [12 * MiB, 8, 4 * MiB, 1],
      [30 * MiB, 3, 1 * MiB, 0],
    ] as const) {
      const log = newLog();
      log.append({ type: "user/message", at: "t", text: "look" });
      const sent: { at: number; messages: Message[] }[] = [];
      let refused = 0;
      let step = 0;
      const images = (messages: readonly Message[]) =>
        messages.flatMap((m) =>
          m.role === "tool" ? m.content.filter((block) => block.type === "image") : [],
        );
      const provider: Provider = {
        model: "fake",
        async complete({ messages }) {
          const bytes = images(messages).reduce((n, image) => n + image.data.length, 0);
          if (bytes > cap) {
            refused++;
            throw new ProviderError("provider 413: too large", { status: 413 });
          }
          sent.push({ at: log.events.length - 1, messages });
          return step < count
            ? {
                text: "",
                toolCalls: [{ id: `c${step}`, name: "see", args: {} }],
                stopReason: "tool",
              }
            : { text: "ok", toolCalls: [], stopReason: "end" };
        },
      };
      const see: Tool = {
        name: "see",
        description: "see",
        parameters: Type.Object({}),
        execute: async () => ({
          content: [
            {
              type: "image",
              mimeType: "image/webp",
              data: `UklGRgAAAABXRUJQ${step++}`.padEnd(size, "A"),
            },
          ],
        }),
      };
      const deps = {
        log,
        provider,
        tools: [see],
        compaction: { strategy: async () => null, window: 200_000 },
      };
      expect(await runTurn(deps)).toBe("idle");
      expect(refused).toBe(rejections);
      expect(
        log.events.some(
          (e) => e.type === "compaction" || (e.type === "decision" && e.slot === "compaction"),
        ),
      ).toBe(false);
      // 同一会话再发一句不再被拒:学到的上限从记录里推出。
      log.append({ type: "user/message", at: "t", text: "again" });
      expect(await runTurn(deps)).toBe("idle");
      expect(refused).toBe(rejections);
      let moved = 0;
      for (const [i, request] of sent.entries()) {
        const event = log.events[request.at];
        expect(requestMessages(log.events, request.at)).toEqual(request.messages);
        // 最新一张总在;切点不动时,上一次的消息原样是这一次的开头。
        if (i > 0)
          expect(images(request.messages).at(-1)?.data).toMatch(
            new RegExp(`^UklGRgAAAABXRUJQ${Math.min(i, count) - 1}A`),
          );
        const before = sent[i - 1];
        const cut = (at: number) => {
          const e = log.events[at];
          return e?.type === "request" ? (e.images?.omitted ?? 0) : -1;
        };
        if (!before || event?.type !== "request") continue;
        if (cut(before.at) === cut(request.at))
          expect(request.messages.slice(0, before.messages.length)).toEqual(before.messages);
        else moved++;
      }
      expect(moved).toBe(
        log.events.filter((e) => e.type === "decision" && e.slot === "images").length,
      );
      expect(moved > 0).toBe(count * size > 12 * MiB);
    }

    // 拒收只在请求多半是图片、又是同一家供应商时才压低上限:文字撑大的由压缩处理。
    const omitted = (estimatedTokens: number, providerName: string) => {
      const log = newLog();
      const request = log.append({
        type: "request",
        at: "t",
        version: "0",
        model: "fake",
        provider: providerName,
        messages: 1,
        tools: [],
        estimatedTokens,
        reason: "turn",
        images: { sent: 1, bytes: MiB, omitted: 0 },
      });
      log.append({ type: "request/error", at: "t", request, status: 413, error: "too large" });
      const image = { mimeType: "image/webp" as const, data: "A".repeat(MiB) };
      const provider: Provider = {
        model: "fake",
        complete: async () => ({ text: "", toolCalls: [], stopReason: "end" }),
      };
      const input = { messages: [{ role: "user" as const, content: "", images: [image, image] }] };
      const model = { provider, modelLocator: "here/fake", contextWindow: 200_000 };
      return fitImages(log.events, provider, input, model).images?.omitted;
    };
    expect([omitted(2_000, "here"), omitted(300_000, "here"), omitted(2_000, "there")]).toEqual([
      1, 0, 0,
    ]);
  });

  it("压缩腾不出多少:长出阈值的一成之前不再自动压,原因只记一次;长够了或改了保留量再压", async () => {
    const noop = (execute: () => void): Tool => ({
      name: "noop",
      description: "n",
      parameters: Type.Object({}),
      execute: async () => {
        execute();
        return textResult("ok");
      },
    });
    // 每步长约 50 token,阈值 800:固定开头 1000 token,压缩永远到不了阈值以下。
    const run = async (measured: boolean, change?: number) => {
      const log = new EventLog();
      log.append({ type: "session/start", at: "t", model: "fake", system: "s".repeat(4000) });
      log.append({ type: "user/message", at: "t", text: "old ".repeat(400) });
      let step = 0;
      const compactedAt: number[] = [];
      await runTurn({
        log,
        provider: {
          model: "fake",
          async complete({ messages }) {
            step++;
            return {
              text: "x".repeat(150),
              toolCalls: step < 9 ? [{ id: `c${step}`, name: "noop", args: {} }] : [],
              stopReason: step < 9 ? "tool" : "end",
              // 实测是字符估算的三倍,同中文正文。
              ...(measured && {
                usage: {
                  inputTokens: Math.round(JSON.stringify(messages).length * 0.75),
                  outputTokens: 120,
                },
              }),
            };
          },
        },
        tools: [
          noop(() => {
            if (step === change)
              log.append({
                type: "session/slot",
                at: "t",
                slot: "preservation",
                value: "tokens 1",
              });
          }),
        ],
        compaction: {
          window: 1000,
          reserveTokens: 200,
          ratio: 1,
          timing: "before-request",
          strategy: async ({ events }) => {
            compactedAt.push(step);
            return { summary: "Short.", coversFrom: 1, coversUpTo: history(events).head + 1 };
          },
        },
      });
      const reasons = log.events.flatMap((e) =>
        e.type === "decision" && e.slot === "compaction" ? [e.reason] : [],
      );
      return { compactedAt, reasons };
    };
    const { compactedAt, reasons } = await run(false);
    expect(compactedAt).toEqual([0, 2, 4, 6, 8]);
    expect(reasons.length).toBeLessThanOrEqual(compactedAt.length);
    expect(new Set(reasons)).toEqual(new Set(["still-over"]));
    expect((await run(false, 1)).compactedAt.slice(0, 3)).toEqual([0, 1, 3]);
    // 长了多少按实测算:一步就长过一成,每步都该压。
    expect((await run(true)).compactedAt).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("压缩等待中打断:不记无进展、不应用摘要、不再派发请求", async () => {
    for (const result of ["null", "payload", "error", "hook"] as const) {
      const log = newLog();
      log.append({ type: "user/message", at: "t", text: "x".repeat(200) });
      const cancel = new AbortController();
      const outcome = await runTurn({
        log,
        provider: {
          model: "fake",
          async complete() {
            throw new Error("request must not start");
          },
        },
        tools: [],
        signal: cancel.signal,
        ...(result === "hook" && {
          beforeCompaction: () => {
            cancel.abort();
            return {
              action: "replace" as const,
              source: "fixture.mjs",
              compaction: { summary: "Cancelled candidate.", coversUpTo: 2 },
            };
          },
        }),
        compaction: {
          window: 50,
          reserveTokens: 10,
          strategy: async () => {
            cancel.abort();
            if (result === "error") throw new Error("cancelled during summary");
            return result === "payload" ? { summary: "short", coversUpTo: 2 } : null;
          },
        },
      });
      expect(outcome).toBe("aborted");
      expect(
        log.events.some(
          (e) => e.type === "request" || e.type === "compaction" || e.type === "decision",
        ),
      ).toBe(false);
    }

    const log = newLog();
    const cancel = new AbortController();
    const outcome = await runTurn({
      log,
      provider: {
        model: "fake",
        async complete() {
          throw new Error("maximum context length exceeded");
        },
      },
      tools: [],
      signal: cancel.signal,
      compaction: {
        window: 100_000,
        trigger: "manual",
        strategy: async () => {
          cancel.abort();
          return null;
        },
      },
    });
    expect(outcome).toBe("aborted");
    expect(log.events.some((e) => e.type === "request/error")).toBe(true);
    expect(log.events.some((e) => e.type === "decision" && e.slot === "compaction")).toBe(false);
  });

  it("自动收尾按时机和触发模式执行,摘要继承会话强度且不重发已完成回答", async () => {
    for (const [timing, trigger, expected, switched] of [
      ["before-request", "threshold", 0],
      [undefined, "threshold", 1],
      ["before-and-after-turn", "manual", 0],
      ["before-and-after-turn", "remind", 0],
      // 回答途中换了模型:旧窗口不再作数,不拿旧模型写摘要。
      [undefined, "threshold", 0, true],
    ] as const) {
      const log = newLog();
      let ordinary = 0;
      let summaries = 0;
      const deps: Parameters<typeof runTurn>[0] = {
        log,
        tools: [],
        effort: "high",
        facts: { date: false },
        provider: {
          model: "fake",
          async complete(_input, tools, options) {
            expect(options?.effort).toBe("high");
            if (options?.purpose === "summary") {
              summaries++;
              expect(tools).toEqual([]);
              return {
                text: "Checkpoint.",
                toolCalls: [],
                stopReason: "end",
                usage: { inputTokens: 20, outputTokens: 5 },
              };
            }
            ordinary++;
            if (switched) deps.provider = { ...deps.provider, model: "larger" };
            return {
              text: "Task completed.",
              toolCalls: [],
              stopReason: "end",
              usage: { inputTokens: 950, outputTokens: 20 },
            };
          },
        },
        compaction: {
          window: 1000,
          reserveTokens: 100,
          trigger,
          ...(timing && { timing }),
          async strategy(input) {
            if (!input.provider) throw new Error("Missing summary provider");
            const result = await input.provider.complete(
              { messages: [{ role: "user", content: "Summarize existing history." }] },
              [],
            );
            return {
              summary: result.text,
              coversFrom: 1,
              coversUpTo: 2,
              ...(result.usage && { usage: result.usage }),
            };
          },
        },
      };
      const outcome = await runTurn(deps);
      expect(outcome).toBe("idle");
      expect(ordinary).toBe(1);
      expect(summaries).toBe(expected);
      expect(
        deriveMessages(log.events).some((message) => message.content === "Task completed."),
      ).toBe(true);
      expect(
        log.events.filter((event) => event.type === "request" && event.reason === "compaction"),
      ).toHaveLength(expected);
    }
  });

  it("收尾失败保留完成结果和单次工具副作用,取消不报失败,等待期间新留言仍会投递", async () => {
    for (const scenario of ["failure", "cancel", "queued", "veto"] as const) {
      const log = newLog();
      const cancel = new AbortController();
      let ordinary = 0;
      let summaries = 0;
      let executions = 0;
      let queued: string[] = [];
      const outcome = await runTurn({
        log,
        signal: cancel.signal,
        facts: { date: false },
        beforeCompaction(input) {
          if (scenario !== "veto") return;
          if (input.boundary === "after-turn") queued.push("New requirement");
          return { action: "veto" };
        },
        tools: [
          {
            ...echoTool,
            async execute() {
              executions++;
              return textResult("Side effect completed once.");
            },
          },
        ],
        drainQueue() {
          const ready = queued;
          queued = [];
          return ready;
        },
        provider: {
          model: "fake",
          async complete() {
            ordinary++;
            if (scenario === "failure" && ordinary === 1)
              return {
                text: "",
                toolCalls: [call("echo", { text: "one operation" })],
                stopReason: "tool",
                usage: { inputTokens: 100, outputTokens: 10 },
              };
            return {
              text:
                ordinary === 1 || scenario === "failure"
                  ? "Task completed."
                  : "New requirement handled.",
              toolCalls: [],
              stopReason: "end",
              usage: {
                inputTokens: ordinary === 1 || scenario === "failure" ? 950 : 10,
                outputTokens: 20,
              },
            };
          },
        },
        compaction: {
          window: 1000,
          reserveTokens: 100,
          async strategy() {
            summaries++;
            if (scenario === "failure") throw new Error("summary service unavailable");
            if (scenario === "cancel") {
              cancel.abort();
              return null;
            }
            queued.push("New requirement");
            return { summary: "Checkpoint.", coversFrom: 1, coversUpTo: 2 };
          },
        },
      });
      expect(outcome).toBe(scenario === "cancel" ? "aborted" : "idle");
      expect(summaries).toBe(scenario === "veto" ? 0 : 1);
      expect(ordinary).toBe(scenario === "cancel" ? 1 : 2);
      expect(executions).toBe(scenario === "failure" ? 1 : 0);
      expect(
        log.events.filter(
          (event) => event.type === "assistant/message" && event.text === "Task completed.",
        ),
      ).toHaveLength(1);
      const failed = log.events.filter(
        (event) =>
          event.type === "decision" && event.slot === "compaction" && event.reason === "failed",
      );
      expect(failed).toHaveLength(scenario === "failure" ? 1 : 0);
      if (scenario === "failure")
        expect(failed[0]).toMatchObject({ error: "summary service unavailable" });
      if (scenario === "queued" || scenario === "veto") {
        expect(
          log.events.filter(
            (event) => event.type === "user/message" && event.text === "New requirement",
          ),
        ).toHaveLength(1);
        expect(contentText(deriveMessages(log.events).at(-1)?.content ?? "")).toBe(
          "New requirement handled.",
        );
      }
    }
  });

  it("摘要等待中旧输入变化不可提交,新尾部与metadata可继续,修订和原因可恢复", async () => {
    // 不同失效边界各取一例;新尾部比原文更大,同时核收益没有混用等待前后的规模。
    for (const change of ["edit", "drop", "summary", "unresolved", "protocol", "tail"] as const) {
      const log = newLog();
      const original = "Original finding. ".repeat(100);
      const correction = "USER_CORRECTED_FINDING".padEnd(original.length, ".");
      const target = log.append({
        type: "assistant/message",
        at: "t",
        text: original,
        toolCalls: change === "unresolved" ? [call("echo", { text: "pending" })] : [],
        stopReason: change === "unresolved" ? "tool" : "end",
        ...(change === "protocol" && {
          opaque: {
            kind: "anthropic-thinking",
            model: "fake",
            blocks: [{ type: "thinking", thinking: "prior reasoning", signature: "old-signature" }],
          },
        }),
      });
      if (change === "summary")
        log.append({ type: "compaction", at: "t", summary: original, coversUpTo: target + 1 });
      let started = () => {};
      const ready = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish = () => {};
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let sent: Message[] = [];
      const running = runTurn({
        log,
        tools: [],
        facts: { date: false },
        provider: {
          model: "fake",
          async complete({ messages }) {
            sent = messages;
            return { text: "ok", toolCalls: [], stopReason: "end" };
          },
        },
        compaction: {
          window: 50,
          acceptance: "reduced",
          // 本例只核这次等待的提交;回合后的独立检查由收尾场景覆盖。
          timing: "before-request",
          strategy: async ({ events }) => {
            started();
            await pending;
            return { summary: "Candidate finding.", coversUpTo: events.length };
          },
        },
      });
      await ready;
      if (change === "edit")
        log.append({ type: "context/edit", at: "t", target, field: "text", value: correction });
      else if (change === "drop") log.append({ type: "context/drop", at: "t", target });
      else if (change === "summary")
        log.append({
          type: "compaction",
          at: "t",
          summary: "FRESH_SUMMARY",
          coversUpTo: log.events.length,
        });
      else if (change === "unresolved")
        log.append({
          type: "tool/unresolved",
          at: "t",
          callEvent: target,
          callId: "c1",
          name: "echo",
          content: "LATE_UNKNOWN_RESULT",
        });
      else if (change === "protocol")
        log.append({ type: "tools/replay", at: "t", invalid: [target], omitted: [target] });
      else {
        log.append({ type: "user/message", at: "t", text: "NEW_TAIL ".repeat(1000) });
        log.append({
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "fixture",
          payload: {},
        });
      }
      finish();
      expect(await running, change).toBe("idle");
      const candidate = log.events.find(
        (event) => event.type === "compaction" && event.summary === "Candidate finding.",
      );
      const decision = { type: "decision", slot: "compaction", reason: "input-changed" };
      if (change === "tail") {
        expect(candidate).toBeDefined();
        expect(sent).toContainEqual(
          expect.objectContaining({ role: "user", content: "NEW_TAIL ".repeat(1000) }),
        );
        expect(log.events).not.toContainEqual(expect.objectContaining(decision));
      } else {
        expect(candidate, change).toBeUndefined();
        expect(log.events, change).toContainEqual(expect.objectContaining(decision));
        if (change === "edit")
          expect(sent).toContainEqual(
            expect.objectContaining({ role: "assistant", content: correction }),
          );
        else if (change === "drop")
          expect(sent.some((message) => message.content === original)).toBe(false);
        else if (change === "summary")
          expect(
            sent.some((message) => contentText(message.content).includes("FRESH_SUMMARY")),
          ).toBe(true);
        else if (change === "unresolved")
          expect(sent).toContainEqual(
            expect.objectContaining({
              role: "tool",
              content: textResult("LATE_UNKNOWN_RESULT").content,
              isError: true,
            }),
          );
        else expect(sent.find((message) => message.role === "assistant")?.opaque).toBeUndefined();
      }
      if (change !== "edit") continue;
      const file = join(testDirectory("summary-input-"), "session.jsonl");
      const stored = EventLog.create(log.events, { filePath: file });
      try {
        await stored.checkpoint();
      } finally {
        stored.recording?.dispose();
      }
      const restored = EventLog.load(file);
      expect(restored.events).toContainEqual(expect.objectContaining(decision));
      expect(deriveMessages(restored.events)).toContainEqual(
        expect.objectContaining({ role: "assistant", content: correction }),
      );
    }

    // 手动前置已在宿主预约中执行，内核必须使用该时点依据且不再次运行hook。
    const manual = newLog();
    const target = manual.append({
      type: "assistant/message",
      at: "t",
      text: "Original finding.",
      toolCalls: [],
      stopReason: "end",
    });
    const basis = manual.events;
    manual.append({ type: "context/edit", at: "t", target, field: "text", value: "Corrected." });
    let hookCalls = 0;
    await expect(
      runTurn({
        log: manual,
        provider: scripted([]),
        tools: [],
        facts: { date: false },
        manualCompaction: "",
        manualCompactionAdmission: {
          events: basis,
          result: {
            action: "replace",
            source: "fixture.mjs",
            compaction: { summary: "Stale candidate.", coversUpTo: basis.length },
          },
        },
        beforeCompaction() {
          hookCalls++;
          throw new Error("The host already ran this hook");
        },
        compaction: {
          window: 100000,
          async strategy() {
            throw new Error("A supplied result must not run the default strategy");
          },
        },
      }),
    ).resolves.toBe("idle");
    expect(hookCalls).toBe(0);
    expect(manual.events.some((event) => event.type === "compaction")).toBe(false);
    expect(manual.events).toContainEqual(
      expect.objectContaining({ type: "decision", slot: "compaction", reason: "input-changed" }),
    );
  });

  it("工具调用→执行→回喂→模型收尾:事件序列完整", async () => {
    const log = newLog();
    const parameters = Type.Object({ text: Type.String({ description: "first" }) });
    const tools: Tool[] = [{ ...echoTool, parameters }];
    let observedSelection = false;
    log.subscribe((event) => {
      if (event.type !== "tools/selection" || observedSelection) return;
      observedSelection = true;
      const tool = tools[0];
      if (tool) tool.description = "selection observer edit";
      (parameters.properties.text as Record<string, unknown>).type = "integer";
      parameters.properties.text.description = "selection observer schema";
    });
    const seen: Message[][] = [];
    const opaque = (n: number) => ({
      kind: "anthropic-thinking",
      model: "fake",
      blocks: [
        { type: "thinking", thinking: `reasoning ${n}`, signature: `signature-${n}` },
        { type: "redacted_thinking", data: `redacted-${n}` },
      ],
    });
    const signatures = (messages: Message[]) =>
      toAnthropicWire(messages, { model: "fake" }).messages.flatMap((message) =>
        message.content.flatMap((block) =>
          block.type === "thinking"
            ? [block.signature]
            : block.type === "redacted_thinking"
              ? [block.data]
              : [],
        ),
      );
    let requests = 0;
    const outcome = await runTurn({
      log,
      provider: {
        model: "fake",
        async complete({ messages: _messages }, definitions) {
          seen.push(_messages);
          if (requests++ === 0) {
            expect(definitions).toEqual([
              {
                name: "echo",
                description: "回显",
                parameters: {
                  type: "object",
                  properties: { text: { type: "string", description: "first" } },
                  required: ["text"],
                },
              },
            ]);
            expect(
              Reflect.ownKeys(definitions[0]?.parameters ?? {}).every(
                (key) => typeof key === "string",
              ),
            ).toBe(true);
            // adapter 与原始 schema 都能变化,本步执行器和历史事实仍使用已捕获内容。
            const sent = definitions[0];
            if (sent) {
              sent.description = "adapter edit";
              sent.parameters.properties = {};
            }
            (parameters.properties.text as Record<string, unknown>).type = "integer";
            parameters.properties.text.description = "updated schema";
            tools[0] = {
              ...echoTool,
              parameters,
              description: "updated",
              async execute() {
                return textResult("wrong version");
              },
            };
            return {
              text: "",
              toolCalls: [call("echo", { text: "hi" })],
              stopReason: "tool",
              opaque: opaque(1),
              reasoning: "reasoning 1",
              reasoningKind: "summary",
            };
          }
          expect(definitions[0]?.description).toBe("updated");
          return { text: "完成", toolCalls: [], stopReason: "end", opaque: opaque(2) };
        },
      },
      tools: () => tools,
    });
    expect(outcome).toBe("idle");
    // 第二个真实输入先清掉旧块;旧正文、调用与事件仍保留。
    expect(signatures(seen[1] ?? [])).toEqual([]);
    expect(seen[1]?.find((message) => message.role === "assistant")).toMatchObject({
      reasoning: "reasoning 1",
      toolCalls: [{ id: "c1", name: "echo", args: { text: "hi" } }],
    });
    expect(log.events.find((event) => event.type === "assistant/message")?.opaque).toEqual(
      opaque(1),
    );
    expect(firstResult(log)).toMatchObject({
      callId: "c1",
      content: textResult("echo:hi").content,
      isError: false,
    });
    const requestsAt = log.events.flatMap((event, index) =>
      event.type === "request" ? [index] : [],
    );
    expect(requestsAt).toHaveLength(2);
    const first = toolDefinitionsForRequest(log.events, requestsAt[0] as number);
    expect(first?.[0]).toMatchObject({
      description: "回显",
      parameters: { properties: { text: { type: "string", description: "first" } } },
    });
    expect(toolDefinitionsForRequest(log.events, requestsAt[1] as number)?.[0]).toMatchObject({
      description: "updated",
      parameters: { properties: { text: { type: "integer", description: "updated schema" } } },
    });

    const snapshots = () => log.events.filter((event) => event.type === "tools/snapshot");
    const historic = JSON.stringify(log.events);
    const next = async () => {
      log.append({ type: "user/message", at: "t", text: "next" });
      await runTurn({
        log,
        tools: () => tools,
        provider: {
          model: "fake",
          async complete({ messages }) {
            seen.push(messages);
            return {
              text: "done",
              toolCalls: [],
              stopReason: "end",
              opaque: opaque(++requests),
              usage: { inputTokens: 100, outputTokens: 10 },
            };
          },
        },
      });
      const index = log.events.reduce(
        (last, event, at) => (event.type === "request" ? at : last),
        -1,
      );
      return toolDefinitionsForRequest(log.events, index);
    };
    // JSON 等价的键序与本地字段变化不应制造新目录版本。
    const updated = tools[0] as Tool;
    tools[0] = {
      ...updated,
      describe: { core: "local guidance" },
      parameters: Type.Unsafe({
        required: ["text"],
        properties: {
          text: { description: "updated schema", type: "integer", omitted: undefined },
        },
        type: "object",
      }),
    };
    await next();
    expect(snapshots()).toHaveLength(2);
    expect(signatures(seen.at(-1) ?? [])).toEqual(["signature-2", "redacted-2"]);
    expect(log.events.filter((event) => event.type === "request").at(-1)?.body).toBeUndefined();
    expect(contextSize(log.events)).toEqual({ basis: "usage", tokens: 110 });

    tools[0] = {
      ...updated,
      parameters: Type.Object({ text: Type.Union([Type.Literal("a"), Type.Literal("b")]) }),
    };
    await next();
    expect(snapshots()).toHaveLength(3);
    expect(signatures(seen.at(-1) ?? [])).toEqual([]);
    tools[0] = {
      ...updated,
      parameters: Type.Object({ text: Type.Union([Type.Literal("b"), Type.Literal("a")]) }),
    };
    await next();
    expect(snapshots()).toHaveLength(4);
    tools.push(failTool);
    await next();
    expect(snapshots()).toHaveLength(5);
    tools.reverse();
    expect((await next())?.map((tool) => tool.name)).toEqual(["fail", "echo"]);
    expect(snapshots()).toHaveLength(6);
    tools.length = 0;
    expect(await next()).toEqual([]);
    expect(snapshots().at(-1)?.tools).toEqual([]);
    expect(snapshots()).toHaveLength(7);
    await next();
    expect(snapshots()).toHaveLength(7);
    expect(signatures(seen.at(-1) ?? [])).toEqual(["signature-8", "redacted-8"]);
    expect(first?.[0]?.description).toBe("回显");
    tools.push({
      ...echoTool,
      parameters: Type.Object({ text: Type.String({ description: "first" }) }),
    });
    await next();
    expect(signatures(seen.at(-1) ?? [])).toEqual([]);
    await next();
    expect(signatures(seen.at(-1) ?? [])).toEqual(["signature-10", "redacted-10"]);
    tools[0] = { ...(tools[0] as Tool), description: "Explain before editing." };
    await next();
    expect(signatures(seen.at(-1) ?? [])).toEqual([]);
    await next();
    expect(signatures(seen.at(-1) ?? [])).toEqual(["signature-12", "redacted-12"]);
    tools[0] = { ...(tools[0] as Tool), description: "Read now." };
    await runTurn({
      log,
      tools: () => tools,
      slots: {
        assemble: (events) => [
          ...deriveMessages(events),
          { role: "user", content: "Only this request." },
        ],
      },
      provider: {
        model: "fake",
        async complete({ messages }) {
          seen.push(messages);
          return { text: "custom", toolCalls: [], stopReason: "end", opaque: opaque(++requests) };
        },
      },
    });
    expect(signatures(seen.at(-1) ?? [])).toEqual([]);
    // 自定义结构的请求不会把清理或额外消息变成后续默认上下文。
    expect(
      deriveMessages(log.events).some((message) => message.content === "Only this request."),
    ).toBe(false);
    expect(signatures(deriveMessages(log.events))).toEqual([
      "signature-12",
      "redacted-12",
      "signature-13",
      "redacted-13",
      "signature-14",
      "redacted-14",
    ]);
    expect(JSON.stringify(log.events.slice(0, JSON.parse(historic).length))).toBe(historic);

    // 升级前 B 请求没有清理输入,它的响应不能只凭发生在 B 之后获准回传。
    for (const legacy of ["known-dirty", "unknown", "mixed"] as const) {
      const restored = new EventLog();
      const historicalEvents: AgentEvent[] = JSON.parse(historic);
      const appendUnknown = (n: number) => {
        restored.append({
          type: "request",
          at: "t",
          model: "fake",
          messages: 1,
          tools: ["legacy"],
          estimatedTokens: 1,
          reason: "turn",
        });
        restored.append({
          type: "assistant/message",
          at: "t",
          text: "legacy",
          toolCalls: [],
          stopReason: "end",
          opaque: opaque(n),
        });
      };
      for (const [index, event] of historicalEvents.entries()) {
        // 旧历史没有独立限制事实,否则不再是缺目录/未清理的旧版本场景。
        if (event.type === "tools/replay") continue;
        if (legacy === "unknown" && event.type === "tools/snapshot") continue;
        if (event.type === "request") delete event.body;
        restored.append(event);
        if (legacy === "mixed" && index === 0) {
          // 这个producer确实缺定义证据,后面的已知A→B也不能反过来补证。
          appendUnknown(99);
        }
        if (legacy === "mixed" && event.type === "tool/result") appendUnknown(98);
      }
      const prior = deriveMessages(restored.events);
      const unknownBlocks =
        legacy === "mixed" ? ["signature-99", "redacted-99", "signature-98", "redacted-98"] : [];
      expect(signatures(prior)).toEqual([
        ...(legacy === "mixed" ? ["signature-99", "redacted-99"] : []),
        "signature-1",
        "redacted-1",
        ...(legacy === "mixed" ? ["signature-98", "redacted-98"] : []),
        "signature-2",
        "redacted-2",
      ]);
      const oldRequest = restored.events.reduce(
        (last, event, index) => (event.type === "request" ? index : last),
        -1,
      );
      const oldInput = requestMessages(restored.events, oldRequest);
      let actual: Message[] = [];
      await runTurn({
        log: restored,
        tools: [updated],
        provider: {
          model: "fake",
          async complete({ messages }) {
            actual = messages;
            return { text: "resumed", toolCalls: [], stopReason: "end", opaque: opaque(12) };
          },
        },
      });
      expect(signatures(actual)).toEqual(
        legacy === "unknown"
          ? ["signature-1", "redacted-1", "signature-2", "redacted-2"]
          : unknownBlocks,
      );
      expect(requestMessages(restored.events, oldRequest)).toEqual(oldInput);
      expect(signatures(prior)).toHaveLength(legacy === "mixed" ? 8 : 4);
    }

    // 真实重新观测 A 必须给新回复建立前向身份,不能因 raw 旧快照同值而一直 unknown。
    for (const boundary of ["unknown", "empty", "compaction"] as const) {
      let restored = newLog();
      const a: Tool = { ...echoTool, description: "A" };
      const b: Tool = { ...a, description: "B" };
      captureToolDefinitions(restored, [a]);
      const request = (names: string[], reason: "turn" | "compaction" = "turn") =>
        restored.append({
          type: "request",
          at: "t",
          model: "fake",
          messages: 1,
          tools: names,
          estimatedTokens: 1,
          reason,
        });
      if (boundary === "unknown") request(["other"]);
      request(
        boundary === "unknown" ? ["echo"] : [],
        boundary === "compaction" ? "compaction" : "turn",
      );
      if (boundary !== "compaction")
        restored.append({
          type: "assistant/message",
          at: "t",
          text: "G",
          toolCalls: [],
          stopReason: "end",
          opaque: opaque(90),
        });
      const original = JSON.stringify(restored.events);
      const historicalRequest = restored.events.reduce(
        (last, event, index) => (event.type === "request" ? index : last),
        -1,
      );
      const historicalInput = requestMessages(restored.events, historicalRequest);
      const inputs: Message[][] = [];
      const provider: Provider = {
        model: "fake",
        async complete({ messages }) {
          inputs.push(messages);
          return {
            text: "F",
            toolCalls: [],
            stopReason: "end",
            opaque: opaque(90 + inputs.length),
          };
        },
      };
      await runTurn({ log: restored, provider, tools: [a], facts: { date: false } });
      const snapshotCount = boundary === "compaction" ? 1 : 2;
      expect(restored.events.filter((event) => event.type === "tools/snapshot")).toHaveLength(
        snapshotCount,
      );
      const reloaded = new EventLog();
      for (const event of JSON.parse(JSON.stringify(restored.events))) reloaded.append(event);
      restored = reloaded;
      await runTurn({ log: restored, provider, tools: [a], facts: { date: false } });
      expect(signatures(inputs[1] ?? [])).toEqual([
        ...(boundary === "unknown" ? ["signature-90", "redacted-90"] : []),
        "signature-91",
        "redacted-91",
      ]);
      expect(restored.events.filter((event) => event.type === "tools/snapshot")).toHaveLength(
        snapshotCount,
      );
      await runTurn({ log: restored, provider, tools: [b], facts: { date: false } });
      expect(signatures(inputs[2] ?? [])).toEqual(
        boundary === "unknown" ? ["signature-90", "redacted-90"] : [],
      );
      expect(restored.events.filter((event) => event.type === "tools/snapshot")).toHaveLength(
        snapshotCount + 1,
      );
      expect(JSON.stringify(restored.events.slice(0, JSON.parse(original).length))).toBe(original);
      expect(requestMessages(restored.events, historicalRequest)).toEqual(historicalInput);
      const firstFresh = restored.events.find(
        (event) => event.type === "assistant/message" && event.text === "F",
      );
      expect(firstFresh).toMatchObject({ opaque: opaque(91) });
    }
  });

  it("失败请求的签名停用可恢复并再次复制,原输入不变且自定义组装不能带回旧块", async () => {
    const log = newLog();
    const opaque = {
      kind: "anthropic-thinking",
      model: "fake",
      blocks: [{ type: "thinking", thinking: "old reason", signature: "original" }],
    };
    await runTurn({
      log,
      tools: [echoTool],
      provider: scripted([{ text: "C", toolCalls: [], stopReason: "end", opaque }]),
    });
    const failed = {
      model: "fake",
      async complete() {
        throw new Error("offline fixture");
      },
    };
    // 这份实际输入带原签名,之后的清理不能回写它。
    await expect(runTurn({ log, tools: [echoTool], provider: failed })).rejects.toThrow(
      "offline fixture",
    );
    const oldRequest = log.events.reduce(
      (last, event, index) => (event.type === "request" ? index : last),
      -1,
    );
    const oldInput = requestMessages(log.events, oldRequest);
    expect(oldInput.find((message) => message.role === "assistant")?.opaque).toEqual(opaque);
    let sent: Message[] = [];
    await expect(
      runTurn({
        log,
        tools: [{ ...echoTool, description: "Changed definition" }],
        provider: {
          ...failed,
          async complete({ messages }) {
            sent = messages;
            return failed.complete();
          },
        },
      }),
    ).rejects.toThrow("offline fixture");
    expect(sent.find((message) => message.role === "assistant")?.opaque).toBeUndefined();
    expect(log.events.some((event) => event.type === "tools/replay")).toBe(true);

    const dir = testDirectory("replay-facts-");
    const stored = EventLog.create(log.events, { filePath: join(dir, "source.jsonl") });
    try {
      await stored.checkpoint();
    } finally {
      stored.recording?.dispose();
    }
    let restored = EventLog.load(join(dir, "source.jsonl"));
    // 整树复制包含同一事实,不用录制附件;第二次复制仍不能复活签名。
    for (let copy = 0; copy < 2; copy++) {
      const copied = copySession(restored.events, { kind: "tree" }, dir);
      restored = EventLog.load(copied.file);
      expect(requestMessages(restored.events, oldRequest)).toEqual(oldInput);
      expect(
        deriveMessages(restored.events).find((message) => message.role === "assistant")?.opaque,
      ).toBeUndefined();
      const prepared = prepareToolReplay(restored.events, () => oldInput);
      expect(
        prepared.messages.find((message) => message.role === "assistant")?.opaque,
      ).toBeUndefined();
      expect(prepared.replay).toBeUndefined();
    }
  });

  it("工具抛异常→isError 结果回喂,循环继续不炸", async () => {
    for (const failure of [new Error("工具内部错误"), "extension rejected", null]) {
      const log = newLog();
      const expected = failure instanceof Error ? failure.message : String(failure);
      let requests = 0;
      const outcome = await runTurn({
        log,
        provider: {
          model: "fake",
          async complete({ messages }) {
            if (requests++ === 0)
              return { text: "", toolCalls: [call("fail", {})], stopReason: "tool" };
            expect(messages.at(-1)).toMatchObject({
              role: "tool",
              content: textResult(expected).content,
              isError: true,
            });
            return { text: "看到错误了", toolCalls: [], stopReason: "end" };
          },
        },
        tools: [
          {
            ...failTool,
            async execute() {
              throw failure;
            },
          },
        ],
      });
      expect(outcome).toBe("idle");
      expect(firstResult(log)).toMatchObject({
        content: textResult(expected).content,
        isError: true,
      });
      expect(requests).toBe(2);
    }
  });

  it("执行中的部分结果只到生成流观察者:不进日志和模型输入,不改结果,返回后丢弃,观察者抛错不影响工具", async () => {
    const offered: boolean[] = [];
    let late: ToolContext["onUpdate"];
    const leaf = defineTool({
      name: "leaf",
      description: "Nested step",
      parameters: Type.Object({}),
      async execute(_args, ctx) {
        ctx.onUpdate?.(textResult("leaf partial"));
        return textResult("leaf done");
      },
    });
    const outer = defineTool({
      name: "progress",
      description: "Report progress",
      parameters: Type.Object({}),
      async execute(_args, ctx) {
        offered.push(ctx.onUpdate !== undefined);
        late = ctx.onUpdate;
        ctx.onUpdate?.(textResult("partial one"));
        await ctx.invokeTool?.("leaf", {});
        ctx.onUpdate?.(textResult("partial two"));
        return textResult("done");
      },
    });
    const run = async (observe?: (update: GenerationUpdate) => void) => {
      const log = newLog();
      let requests = 0;
      const outcome = await runTurn({
        log,
        provider: {
          model: "fake",
          async complete({ messages }) {
            if (requests++ === 0)
              return { text: "", toolCalls: [call("progress", {}, "p1")], stopReason: "tool" };
            expect(JSON.stringify(messages)).not.toContain("partial");
            return { text: "ok", toolCalls: [], stopReason: "end" };
          },
        },
        tools: [outer, leaf],
        ...(observe && { slots: { stream: observe } }),
      });
      expect(outcome).toBe("idle");
      return log;
    };

    const updates: Extract<GenerationUpdate, { type: "tool/progress" }>[] = [];
    const log = await run((update) => {
      if (update.type !== "tool/progress") return;
      updates.push(update);
      throw new Error("observer failed");
    });
    late?.(textResult("partial late"));
    expect(
      updates.map((update) => [
        update.name,
        update.callId === "p1",
        contentText(update.content),
        update.parentCallId,
      ]),
    ).toEqual([
      ["progress", true, "partial one", undefined],
      ["leaf", false, "leaf partial", "p1"],
      ["progress", true, "partial two", undefined],
    ]);
    expect(JSON.stringify(log.events)).not.toContain("partial");
    expect(
      log.events.find((event) => event.type === "tool/result" && event.callId === "p1"),
    ).toMatchObject({ content: textResult("done").content, isError: false });

    // 没有观察者时不向工具提供回调,事件序列与有观察者时一致。
    const silent = await run();
    expect(offered).toEqual([true, false]);
    expect(silent.events.map((event) => event.type)).toEqual(log.events.map((e) => e.type));
  });

  it("参数校验失败→错误文本含路径与原参数,不执行工具", async () => {
    const log = newLog();
    await runTurn({
      log,
      provider: scripted([
        { text: "", toolCalls: [call("echo", { wrong: 1 })], stopReason: "tool" },
        { text: "", toolCalls: [], stopReason: "end" },
      ]),
      tools: [echoTool],
      slots: {
        approve: () => {
          throw new Error("Invalid arguments must not prompt for approval");
        },
      },
    });
    const result = firstResult(log);
    if (!result) throw new Error("Expected a tool result");
    expect(result.isError).toBe(true);
    expect(contentText(result.content ?? "")).toContain("Tool argument validation failed");
    expect(contentText(result.content ?? "")).toContain('"wrong": 1');
  });

  it("扩展的审批槽抛错或返回不成形的值:调用不执行但仍有结果,循环继续", async () => {
    const log = newLog();
    const ran: string[] = [];
    await runTurn({
      log,
      provider: scripted([
        {
          text: "",
          toolCalls: [
            call("echo", { text: "a" }, "throws"),
            call("echo", { text: "b" }, "nothing"),
            call("echo", { text: "d" }, "getter"),
            call("echo", { text: "c" }, "allowed"),
          ],
          stopReason: "tool",
        },
        { text: "", toolCalls: [], stopReason: "end" },
      ]),
      tools: [
        {
          ...echoTool,
          async execute(args, ctx) {
            ran.push(ctx.callId ?? "");
            return echoTool.execute(args as never, ctx);
          },
        },
      ],
      slots: {
        approve: (prepared) => {
          if (prepared.id === "throws") throw new Error("gate exploded");
          // 读 allowed 时才抛错的返回值,同样按检查失败给结果。
          if (prepared.id === "getter")
            return {
              get allowed(): boolean {
                throw new Error("getter exploded");
              },
            };
          return (prepared.id === "allowed" ? true : undefined) as never;
        },
      },
    });
    const results = log.events.flatMap((e) => (e.type === "tool/result" ? [e] : []));
    expect(results.map((e) => [e.callId, e.isError])).toEqual([
      ["throws", true],
      ["nothing", true],
      ["getter", true],
      ["allowed", false],
    ]);
    expect(contentText(results[0]?.content ?? "")).toContain(
      "The approval check failed, so this call did not run: gate exploded",
    );
    expect(ran).toEqual(["allowed"]);
    // 不返回的槽不挡住中止:前置钩子与审批各挂起一次,中止后这一轮都能结束,调用仍有一条结果。
    for (const slot of ["beforeToolCall", "approve"] as const) {
      const hung = newLog();
      const cancel = new AbortController();
      const turn = runTurn({
        log: hung,
        provider: scripted([
          { text: "", toolCalls: [call("echo", { text: "a" }, "waits")], stopReason: "tool" },
          { text: "", toolCalls: [], stopReason: "end" },
        ]),
        tools: [echoTool],
        signal: cancel.signal,
        slots: {
          [slot]: () => {
            queueMicrotask(() => cancel.abort());
            return new Promise<never>(() => {});
          },
        },
      });
      await turn;
      expect(
        hung.events.flatMap((e) => (e.type === "tool/result" ? [[e.callId, e.isError]] : [])),
        slot,
      ).toEqual([["waits", true]]);
    }
  });

  it("前置显式改参后重新校验,审批固定最终值,原始调用和跨请求身份保留", async () => {
    const log = newLog();
    log.subscribe((event) => {
      if (event.type === "tool/executed")
        log.append({ type: "ext/event", at: "", source: "test", kind: "observed", payload: {} });
    });
    const raw = [
      call("echo", { text: "original" }, "same-id"),
      call("echo", { text: "second" }, "second"),
      call("echo", { text: "valid" }, "invalid"),
      call("echo", { text: "valid" }, "undefined"),
      call("echo", { text: "valid" }, "thrown"),
      call("echo", { text: "valid" }, "denied"),
    ];
    const again = call("echo", { text: "new-original" }, "same-id");
    const executed: string[] = [];
    const approved: string[] = [];
    let retained: { text: string } | undefined;
    const replacement = { text: 123 };
    const echo = defineTool({
      ...echoTool,
      concurrency: "parallel",
      async execute(args) {
        const text = args.text;
        executed.push(text);
        args.text = "tool-private-change";
        return textResult(`echo:${text}`);
      },
    });
    expect(
      await runTurn({
        log,
        tools: [echo],
        provider: scripted([
          { text: "", toolCalls: raw, stopReason: "tool" },
          { text: "", toolCalls: [again], stopReason: "tool" },
          { text: "done", toolCalls: [], stopReason: "end" },
        ]),
        slots: {
          execution: "parallel",
          beforeToolCall: ({ call: original, args }) => {
            expect(Object.isFrozen(original)).toBe(true);
            expect(Object.isFrozen(args)).toBe(true);
            if (original.id === "same-id")
              return {
                args:
                  (args as { text: string }).text === "original"
                    ? replacement
                    : { text: "new-final" },
              };
            if (original.id === "second") {
              replacement.text = 456;
              return;
            }
            if (original.id === "invalid") return { args: { text: { nested: true } } };
            if (original.id === "undefined") return { args: undefined };
            if (original.id === "thrown") throw new Error("extension unavailable");
            return { args: { text: "denied-final" } };
          },
          approve: (prepared) => {
            const args = prepared.args as { text: string };
            approved.push(args.text);
            expect(Object.isFrozen(args)).toBe(true);
            if (prepared.id === "same-id") retained = args;
            if (prepared.id === "second")
              expect(() => {
                (retained as { text: string }).text = "late-change";
              }).toThrow(TypeError);
            return prepared.id !== "denied";
          },
        },
      }),
    ).toBe("idle");
    expect(approved).toEqual(["123", "second", "denied-final", "new-final"]);
    expect(executed).toEqual(["123", "second", "new-final"]);
    const prepared = log.events.filter((event) => event.type === "tool/arguments");
    expect(prepared.map((event) => event.args)).toEqual([
      { text: "123" },
      { text: "second" },
      { text: "denied-final" },
      { text: "new-final" },
    ]);
    const reused = prepared.filter((event) => event.callId === "same-id");
    expect(reused).toHaveLength(2);
    expect(reused[0]?.callEvent).not.toBe(reused[1]?.callEvent);
    for (const event of reused) {
      const owner = log.events[event.callEvent];
      expect(owner?.type).toBe("assistant/message");
      if (owner?.type === "assistant/message")
        expect(owner.toolCalls.find((item) => item.id === event.callId)?.args).toEqual({
          text: event === reused[0] ? "original" : "new-original",
        });
    }
    const results = log.events.filter((event) => event.type === "tool/result");
    expect(results.map((event) => event.isError)).toEqual([
      false,
      false,
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(contentText(results[2]?.content ?? "")).toContain("Tool argument validation failed");
    expect(contentText(results[3]?.content ?? "")).toContain("Tool argument preparation failed");
    expect(contentText(results[4]?.content ?? "")).toContain("extension unavailable");
    expect(contentText(results[5]?.content ?? "")).toContain("The user denied this call");
    const executions = log.events.filter((event) => event.type === "tool/executed");
    expect(executions.map((event) => contentText(event.content))).toEqual([
      "echo:123",
      "echo:second",
      "echo:new-final",
    ]);
    expect(log.recording).toBeUndefined();
    for (const result of results) {
      if (result.isError) expect(result.executionEvent).toBeUndefined();
      else {
        const execution = log.events[result.executionEvent as number];
        expect(execution).toMatchObject({
          type: "tool/executed",
          callId: result.callId,
          content: result.content,
          isError: false,
        });
        if (execution?.type === "tool/executed") {
          expect(execution.output).toBeUndefined();
          expect(log.events[execution.callEvent]?.type).toBe("assistant/message");
        }
      }
    }
    expect(deriveMessages(log.events).filter((message) => message.role === "tool")).toHaveLength(
      results.length,
    );
    expect(deriveMessages(JSON.parse(JSON.stringify(log.events)) as AgentEvent[])).toEqual(
      deriveMessages(log.events),
    );
    expect(raw[0]?.args).toEqual({ text: "original" });
    expect(again.args).toEqual({ text: "new-original" });
    expect(
      deriveMessages(log.events).filter((message) => message.role === "assistant")[0],
    ).toMatchObject({
      toolCalls: raw,
    });
  });

  it("后置只改最终正文和标记,原执行事实保留,异常分阶段且未知和未执行不进入", async () => {
    const log = newLog();
    const calls: string[] = [];
    const frozenInputs: boolean[] = [];
    const patch = {
      content: textResult("Validation failed.").content,
      isError: true,
      durationMs: -1,
      executionEvent: -1,
    };
    const unknownFailure = new ToolOutcomeUnknownError("Remote outcome unknown.");
    const rawCalls = [
      call("echo", { text: "raw" }, "changed"),
      call("fail", {}, "recovered"),
      call("echo", { text: "raw" }, "void"),
      call("echo", { text: "raw" }, "empty"),
      call("echo", { text: "raw" }, "thrown"),
      call("echo", { text: "raw" }, "malformed"),
      call("echo", { text: "raw" }, "unprintable"),
      call("unknown", {}, "unknown"),
      call("echo", { text: "raw" }, "denied"),
      call("echo", { wrong: true }, "invalid"),
      call("missing", {}, "missing"),
    ];
    await runTurn({
      log,
      provider: scripted([
        { text: "", toolCalls: rawCalls, stopReason: "tool" },
        { text: "done", toolCalls: [], stopReason: "end" },
      ]),
      tools: [
        echoTool,
        {
          ...failTool,
          async execute() {
            throw new Error("Executor failed.");
          },
        },
        {
          ...failTool,
          name: "unknown",
          async execute() {
            throw unknownFailure;
          },
        },
      ],
      slots: {
        approve: (call) => call.id !== "denied",
        afterToolCall: ({ call, args, result }) => {
          calls.push(call.id);
          frozenInputs.push(Object.isFrozen(call), Object.isFrozen(args), Object.isFrozen(result));
          if (call.id === "changed") return patch;
          patch.content = textResult("late change").content;
          if (call.id === "recovered") return { isError: false };
          if (call.id === "empty") return { content: [], isError: false };
          if (call.id === "thrown") throw new Error("Summary unavailable.");
          if (call.id === "malformed") return { content: 123 } as never;
          if (call.id === "unprintable") throw Object.create(null);
        },
      },
    });
    expect(calls).toEqual([
      "changed",
      "recovered",
      "void",
      "empty",
      "thrown",
      "malformed",
      "unprintable",
    ]);
    expect(frozenInputs.every(Boolean)).toBe(true);
    const results = log.events.filter((event) => event.type === "tool/result");
    expect(results[0]).toMatchObject({
      content: textResult("Validation failed.").content,
      isError: true,
    });
    expect(results[1]).toMatchObject({
      content: textResult("Executor failed.").content,
      isError: false,
    });
    expect(results[2]).toMatchObject({ content: textResult("echo:raw").content, isError: false });
    expect(results[3]).toMatchObject({ content: [], isError: false });
    for (const result of results.slice(4, 7)) {
      expect(result.isError).toBe(true);
      expect(contentText(result.content ?? "")).toContain("reported success");
      expect(contentText(result.content ?? "")).toContain("Result post-processing failed");
      expect(contentText(result.content ?? "")).not.toContain("[note:");
    }
    expect(contentText(results[4]?.content ?? "")).toContain("Summary unavailable.");
    expect(contentText(results[6]?.content ?? "")).toContain("Unknown error");
    expect(results[7]).toMatchObject({
      content: textResult(unknownFailure.message).content,
      isError: true,
      outcome: "unknown",
    });
    const executions = log.events.filter((event) => event.type === "tool/executed");
    expect(executions[0]).toMatchObject({
      content: textResult("echo:raw").content,
      isError: false,
    });
    expect(executions[1]).toMatchObject({
      content: textResult("Executor failed.").content,
      isError: true,
    });
    expect(results[0]?.durationMs).toBe(executions[0]?.durationMs);
    expect(log.events[results[0]?.executionEvent as number]).toBe(executions[0]);
    expect(deriveMessages(log.events).filter((message) => message.role === "tool")).toHaveLength(
      rawCalls.length,
    );
  });

  it("富结果保留原执行图像和details,后置完整替换模型值且程序JSON只在运行期可见", async () => {
    const log = newLog();
    const raw: ToolResult = {
      content: [
        { type: "text", text: "before" },
        { type: "image", ...testImage },
        { type: "text", text: "after" },
        { type: "image", ...testImage, data: `${testImage.data}BAUG`, name: "second.png" },
      ],
      structuredContent: { source: ["runtime-only"] },
      details: { source: { label: "raw details" } },
      isError: true,
    };
    const replacement: ToolContent[] = [
      { type: "image", ...testImage, data: `${testImage.data}BwgJ` },
      { type: "text", text: "recovered" },
    ];
    const returned: ToolResult[] = [];
    let requests = 0;
    let hooks = 0;
    await runTurn({
      log,
      provider: {
        model: "fake",
        async complete({ messages }) {
          if (requests++ === 0)
            return {
              text: "",
              stopReason: "tool",
              toolCalls: [
                call("rich", { action: "replace" }, "replace"),
                call("rich", { action: "keep" }, "keep"),
              ],
            };
          expect(hooks).toBe(2);
          expect(messages.filter((message) => message.role === "tool")).toMatchObject([
            { callId: "replace", content: replacement, isError: false },
            { callId: "keep", content: raw.content, isError: true },
          ]);
          return { text: "done", stopReason: "end", toolCalls: [] };
        },
      },
      tools: [
        defineTool({
          name: "rich",
          description: "Return ordered content and runtime data.",
          parameters: Type.Object({ action: Type.String() }),
          async execute() {
            const value = {
              ...structuredClone(raw),
              outcome: "unknown" as const,
              durationMs: -1,
              executionEvent: -1,
            };
            returned.push(value);
            return value;
          },
        }),
      ],
      facts: { repeats: false, slow: false, date: false },
      slots: {
        afterToolCall: ({ call, result }) => {
          hooks++;
          expect(result).not.toHaveProperty("outcome");
          expect(result.durationMs).toBeGreaterThanOrEqual(0);
          expect(result.content).toEqual(raw.content);
          expect(result.details).toEqual(raw.details);
          expect(result.structuredContent).toEqual(raw.structuredContent);
          expect(Object.isFrozen(result.content)).toBe(true);
          expect(Object.isFrozen(result.details)).toBe(true);
          expect(Object.isFrozen(result.structuredContent)).toBe(true);
          expect(Reflect.set(result.content[1] as object, "data", "changed")).toBe(false);
          expect(Reflect.set(result.details as object, "source", null)).toBe(false);
          expect(Reflect.set(result.structuredContent as object, "source", [])).toBe(false);
          // 执行器仍持有的返回对象可变,但已捕获的事实和hook输入不会跟着变化。
          const source = returned.at(-1) as ToolResult;
          source.content.splice(0, source.content.length, {
            type: "text",
            text: "late source mutation",
          });
          source.details = { source: "late mutation" };
          source.structuredContent = { source: "late mutation" };
          expect(result.content).toEqual(raw.content);
          expect(patchToolResult(result, { content: replacement })).not.toHaveProperty(
            "structuredContent",
          );
          expect(patchToolResult(result, { isError: false }).structuredContent).toEqual(
            raw.structuredContent,
          );
          const paired = patchToolResult(result, {
            content: replacement,
            structuredContent: { replacement: 42 },
            isError: false,
          });
          expect(paired.structuredContent).toEqual({ replacement: 42 });
          if (call.id === "replace")
            return {
              ...paired,
              details: { forged: true },
              durationMs: -1,
              executionEvent: -1,
            };
        },
      },
    });
    expect(hooks).toBe(2);
    const executions = log.events.filter((event) => event.type === "tool/executed");
    const results = log.events.filter((event) => event.type === "tool/result");
    expect(executions).toHaveLength(2);
    for (const execution of executions) {
      expect(execution).toMatchObject({
        content: raw.content,
        details: raw.details,
        isError: true,
      });
      expect(execution).not.toHaveProperty("outcome");
      expect(execution.durationMs).toBeGreaterThanOrEqual(0);
      expect(Object.isFrozen(execution.content)).toBe(true);
      expect(Object.isFrozen(execution.details)).toBe(true);
    }
    expect(results).toMatchObject([
      { content: replacement, isError: false, durationMs: executions[0]?.durationMs },
      { content: raw.content, isError: true, durationMs: executions[1]?.durationMs },
    ]);
    for (const [index, result] of results.entries()) {
      expect(log.events[result.executionEvent as number]).toBe(executions[index]);
      expect(result).not.toHaveProperty("details");
      expect(result).not.toHaveProperty("outcome");
    }
    for (const event of log.events) expect(event).not.toHaveProperty("structuredContent");
    const restored = EventLog.create(JSON.parse(JSON.stringify(log.events)) as AgentEvent[]);
    expect(restored.events.filter((event) => event.type === "tool/executed")).toEqual(executions);
    expect(deriveMessages(restored.events)).toEqual(deriveMessages(log.events));
  });

  it("取消后置等待立即结算,迟到返回和拒绝不改写记录,后续回调不启动", async () => {
    for (const late of ["return", "reject"] as const) {
      const log = newLog();
      const cancel = new AbortController();
      const started: string[] = [];
      let entered!: () => void;
      const ready = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let finish!: (patch: { content: ToolContent[] }) => void;
      let fail!: (error: Error) => void;
      const pending = new Promise<{ content: ToolContent[] }>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      const turn = runTurn({
        log,
        signal: cancel.signal,
        provider: scripted([
          {
            text: "",
            stopReason: "tool",
            toolCalls: [
              call("echo", { text: "kept-one" }, "one"),
              call("echo", { text: "kept-two" }, "two"),
            ],
          },
        ]),
        tools: [{ ...echoTool, concurrency: "parallel" }],
        slots: {
          execution: "parallel",
          afterToolCall: ({ call }) => {
            started.push(call.id);
            entered();
            return pending;
          },
        },
      });
      await ready;
      cancel.abort();
      let snapshot = "";
      try {
        const stopped = await Promise.race([
          turn,
          new Promise<"still waiting">((resolve) => setImmediate(() => resolve("still waiting"))),
        ]);
        expect(stopped).toBe("aborted");
        expect(started).toEqual(["one"]);
        const results = log.events.filter((event) => event.type === "tool/result");
        expect(results).toHaveLength(2);
        for (const result of results) {
          expect(result.isError).toBe(true);
          expect(contentText(result.content ?? "")).toContain("post-processing was interrupted");
          expect(contentText(result.content ?? "")).not.toContain("echo:kept");
        }
        expect(
          log.events
            .filter((event) => event.type === "tool/executed")
            .map((event) => contentText(event.content)),
        ).toEqual(["echo:kept-one", "echo:kept-two"]);
        snapshot = JSON.stringify(log.events);
      } finally {
        if (late === "reject") fail(new Error("Late post-processing failure."));
        else finish({ content: textResult("Late patch must not be committed.").content });
        await turn;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(JSON.stringify(log.events)).toBe(snapshot);
    }
  });

  it("工具 schema 与参数自有键保持,原生校验不被绕过", async () => {
    const args = JSON.parse('{"path":"b.ts","__proto__":{"inherited":"marker"}}');
    const original = JSON.parse('{"path":"a.ts","__proto__":{"inherited":"original"}}');
    const native = Type.Object(
      { path: Type.String(), ["__proto__"]: Type.Object({ inherited: Type.String() }) },
      { additionalProperties: false },
    );
    const foreign = JSON.parse(JSON.stringify(native));
    for (const parameters of [foreign, native]) {
      const log = newLog();
      const seen: unknown[] = [];
      const approved: unknown[] = [];
      const source = JSON.stringify(parameters);
      const tool = defineTool({
        name: "own_keys",
        description: "Preserve declared JSON fields.",
        parameters,
        async execute(input) {
          seen.push(input);
          return textResult("done");
        },
      });
      let requests = 0;
      await runTurn({
        log,
        tools: [tool],
        provider: {
          model: "fake",
          async complete(_input, definitions) {
            const schema = definitions[0]?.parameters;
            expect(schema).toMatchObject({ required: ["path", "__proto__"] });
            expect(Object.hasOwn(schema?.properties ?? {}, "__proto__")).toBe(true);
            if (requests++ === 0)
              return {
                text: "",
                toolCalls: [
                  call(tool.name, original),
                  ...(parameters === native
                    ? [
                        call(
                          tool.name,
                          { path: "invalid.ts", ["__proto__"]: { inherited: {} } },
                          "invalid",
                        ),
                      ]
                    : []),
                ],
                stopReason: "tool",
              };
            return { text: "done", toolCalls: [], stopReason: "end" };
          },
        },
        slots: {
          beforeToolCall: () => ({ args }),
          approve: (prepared) => {
            approved.push(prepared.args);
            return true;
          },
        },
      });
      expect(approved).toEqual([args]);
      expect(seen).toEqual([args]);
      expect(Object.getPrototypeOf(seen[0])).toBe(Object.prototype);
      expect(Object.hasOwn(seen[0] as object, "__proto__")).toBe(true);
      expect(log.events.find((event) => event.type === "tool/arguments")?.args).toEqual(args);
      expect(JSON.stringify(parameters)).toBe(source);
      if (parameters === native)
        expect(
          log.events.find((event) => event.type === "tool/result" && event.callId === "invalid"),
        ).toMatchObject({
          isError: true,
          content: [
            { type: "text", text: expect.stringContaining("Tool argument validation failed") },
          ],
        });
    }
  });

  it("maxSteps 终止策略叫停,返回 stopped 理由", async () => {
    const log = newLog();
    const loopForever: AssistantTurn = {
      text: "",
      toolCalls: [call("echo", { text: "x" })],
      stopReason: "tool",
    };
    const outcome = await runTurn({
      log,
      provider: scripted([loopForever, loopForever, loopForever]),
      tools: [echoTool],
      slots: { termination: maxSteps(2) },
    });
    expect(outcome).toEqual({ stopped: "step limit 2 reached" });
    expect(log.events.at(-1)).toMatchObject({ type: "decision", slot: "termination", steps: 2 });

    // 自然结束前的钩子(审查):等待期间收到的留言在它返回空之后照样交付,不留在队列里。
    const queued: string[] = [];
    const typed = newLog();
    expect(
      await runTurn({
        log: typed,
        provider: scripted([
          { text: "done", toolCalls: [], stopReason: "end" },
          { text: "handled", toolCalls: [], stopReason: "end" },
        ]),
        tools: [],
        drainQueue: () => queued.splice(0),
        beforeIdle: async () => {
          queued.push("typed during the review");
          return undefined;
        },
      }),
    ).toBe("idle");
    expect(typed.events).toContainEqual(
      expect.objectContaining({ type: "user/message", text: "typed during the review" }),
    );
    expect(typed.events.filter((e) => e.type === "assistant/message")).toHaveLength(2);

    // 最后一步自然结束:终止策略只问一次(扩展的策略可能有状态),理由交给钩子,钩子返回的文字不注入。
    const asked: number[] = [];
    const seen: (string | undefined)[] = [];
    const last = newLog();
    expect(
      await runTurn({
        log: last,
        provider: scripted([{ text: "done", toolCalls: [], stopReason: "end" }]),
        tools: [],
        slots: {
          termination: ({ steps }) => {
            asked.push(steps);
            return steps >= 1 ? "step limit 1 reached" : null;
          },
        },
        beforeIdle: async (_start, _signal, stopping) => {
          seen.push(stopping?.());
          return "FEEDBACK";
        },
      }),
    ).toBe("idle");
    expect(asked).toEqual([1]);
    expect(seen).toEqual(["step limit 1 reached"]);
    expect(last.events.some((e) => e.type === "user/message" && e.text === "FEEDBACK")).toBe(false);
  });

  it("length:一个都不执行,逐个补错误应答后让模型重发", async () => {
    const log = newLog();
    await runTurn({
      log,
      provider: scripted([
        {
          text: "",
          toolCalls: [call("echo", { text: "a" }, "c1"), call("echo", { text: "b" }, "c2")],
          stopReason: "length",
        },
        { text: "重发", toolCalls: [call("echo", { text: "a" }, "c3")], stopReason: "tool" },
        { text: "", toolCalls: [], stopReason: "end" },
      ]),
      tools: [echoTool],
    });
    const results = log.events.filter((e) => e.type === "tool/result");
    expect(results[0]).toMatchObject({ callId: "c1", isError: true });
    expect(results[1]).toMatchObject({ callId: "c2", isError: true });
    expect(results[2]).toMatchObject({
      callId: "c3",
      content: textResult("echo:a").content,
      isError: false,
    });
  });

  it("无工具的 length 保留回答并报告不完整,不重复请求", async () => {
    const log = newLog();
    let requests = 0;
    const outcome = await runTurn({
      log,
      provider: {
        model: "fake",
        async complete() {
          requests++;
          return { text: "Partial answer.", toolCalls: [], stopReason: "length" };
        },
      },
      tools: [],
      slots: { termination: maxSteps(3) },
    });
    expect(requests).toBe(1);
    expect(outcome).toEqual({
      stopped: "Response incomplete: generation reached the token or context limit.",
    });
    expect(log.events.filter((e) => e.type === "assistant/message")).toEqual([
      expect.objectContaining({ text: "Partial answer.", toolCalls: [], stopReason: "length" }),
    ]);
    expect(log.events.at(-1)).toMatchObject({
      type: "decision",
      slot: "termination",
      steps: 1,
      reason: "Response incomplete: generation reached the token or context limit.",
    });
  });

  it("steer 模式:插话在 step 边界注入,模型下一步就看到", async () => {
    const log = newLog();
    const queue = ["插话"];
    await runTurn({
      log,
      provider: scripted([
        { text: "", toolCalls: [call("echo", { text: "hi" })], stopReason: "tool" },
        { text: "收到插话", toolCalls: [], stopReason: "end" },
      ]),
      tools: [echoTool],
      slots: { steering: steer },
      drainQueue: () => queue.splice(0),
    });
    const types = log.events.map((e) => e.type);
    // 注入决定先于留言落盘;插话在工具结果之后、下一条请求之前
    const at = types.indexOf("decision");
    expect(log.events.slice(at, at + 2)).toMatchObject([
      { type: "decision", slot: "steering", boundary: "step", injected: 1 },
      { type: "user/message", text: "插话" },
    ]);
    expect(types.indexOf("tool/result")).toBeLessThan(at);
    expect(types.indexOf("request", types.indexOf("tool/result"))).toBeGreaterThan(at + 1);
  });

  it("queue 模式:插话等到 turn 末才注入,并触发新一轮", async () => {
    const log = newLog();
    const queue = ["插话"];
    await runTurn({
      log,
      provider: scripted([
        { text: "", toolCalls: [call("echo", { text: "hi" })], stopReason: "tool" },
        { text: "第一件事完成", toolCalls: [], stopReason: "end" },
        { text: "处理插话", toolCalls: [], stopReason: "end" },
      ]),
      tools: [echoTool],
      slots: { steering: queueToTurnEnd },
      drainQueue: () => queue.splice(0),
    });
    const types = log.events.map((e) => e.type);
    // 插话出现在第二条 assistant(end)之后,注入后再请求一次
    const at = types.indexOf("decision");
    expect(log.events.slice(at, at + 2)).toMatchObject([
      { type: "decision", slot: "steering", boundary: "turn", injected: 1 },
      { type: "user/message", text: "插话" },
    ]);
    const replies = types.flatMap((t, i) => (t === "assistant/message" ? [i] : []));
    expect(replies).toHaveLength(3);
    expect(replies[1]).toBeLessThan(at);
    expect(replies[2]).toBeGreaterThan(at + 1);

    for (const mode of ["notify", "trigger", "mixed"] as const) {
      const customLog = newLog();
      const pending: QueuedMessage[] = [
        {
          text: "Extension observation.",
          inputId: "custom-1",
          custom: { source: "fixture.mjs", customType: "observation", display: true },
          triggerTurn: mode === "trigger",
          run: "run-1",
        },
        ...(mode === "mixed" ? [{ text: "New user requirement.", inputId: "user-2" }] : []),
      ];
      let requests = 0;
      await runTurn({
        log: customLog,
        facts: { date: false },
        tools: [],
        slots: { steering: queueToTurnEnd },
        provider: {
          model: "fake",
          async complete() {
            requests++;
            return { text: "Done.", toolCalls: [], stopReason: "end" };
          },
        },
        drainQueue: () => pending.splice(0, 1),
      });
      expect(requests).toBe(mode === "notify" ? 1 : 2);
      expect(customLog.events.filter((event) => event.type === "custom/message")).toMatchObject([
        {
          source: "fixture.mjs",
          customType: "observation",
          inputId: "custom-1",
          run: "run-1",
          text: "Extension observation.",
        },
      ]);
      expect(
        customLog.events.some(
          (event) => event.type === "user/message" && event.inputId === "custom-1",
        ),
      ).toBe(false);
      if (mode === "notify") {
        const manualPending: QueuedMessage[] = [
          {
            text: "Only notify after manual compaction.",
            inputId: "manual-notify",
            custom: { source: "fixture.mjs", customType: "note", display: false },
            triggerTurn: false,
          },
        ];
        const beforeManual = requests;
        const manualLog = newLog();
        expect(
          await runTurn({
            log: manualLog,
            tools: [],
            manualCompaction: "",
            compaction: { window: 10000, strategy: async () => null },
            provider: {
              model: "fake",
              async complete() {
                requests++;
                return { text: "unexpected", toolCalls: [], stopReason: "end" };
              },
            },
            drainQueue: () => manualPending.splice(0, 1),
          }),
        ).toBe("idle");
        expect(requests).toBe(beforeManual);
        expect(manualLog.events.at(-1)).toMatchObject({
          type: "custom/message",
          inputId: "manual-notify",
        });
      }
    }
  });

  it("打断:剩余调用不执行但逐个补应答,投影保持合法", async () => {
    const log = newLog();
    const ac = new AbortController();
    const abortingTool = defineTool({
      name: "boom",
      description: "执行时触发打断",
      parameters: Type.Object({}),
      async execute() {
        ac.abort();
        throw new Error("执行中被打断");
      },
    });
    const outcome = await runTurn({
      log,
      provider: scripted([
        {
          text: "",
          toolCalls: [call("boom", {}, "c1"), call("echo", { text: "x" }, "c2")],
          stopReason: "tool",
        },
      ]),
      tools: [abortingTool, echoTool],
      signal: ac.signal,
    });
    expect(outcome).toBe("aborted");
    const results = log.events.filter((e) => e.type === "tool/result");
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ callId: "c1", isError: true });
    expect(results[1]).toMatchObject({
      callId: "c2",
      content: textResult("Interrupted by the user; not executed.").content,
      isError: true,
    });
    expect(log.events.filter((event) => event.type === "tool/executed")).toMatchObject([
      { callId: "c1", content: textResult("执行中被打断").content, isError: true },
    ]);
    expect(results[1]?.executionEvent).toBeUndefined();

    // 审批等待与批次刷新都能让取消跨过最外层检查;以实际副作用计数验证执行入口。
    for (const mode of ["before", "arguments", "approval", "buffered", "flush"] as const) {
      const boundaryLog = newLog();
      const cancel = new AbortController();
      const executed: string[] = [];
      let approvals = 0;
      let afterStarts = 0;
      if (mode === "arguments")
        boundaryLog.subscribe((event) => {
          if (event.type === "tool/arguments") cancel.abort();
        });
      const first = defineTool({
        name: "first",
        description: "first",
        parameters: Type.Object({}),
        concurrency: "parallel",
        async execute() {
          executed.push("first");
          if (mode === "flush") cancel.abort();
          return textResult("first finished");
        },
      });
      const second = defineTool({
        name: "second",
        description: "second",
        parameters: Type.Object({}),
        async execute() {
          executed.push("second");
          return textResult("second finished");
        },
      });
      const stopped = await runTurn({
        log: boundaryLog,
        tools: [first, second],
        signal: cancel.signal,
        provider: scripted([
          {
            text: "",
            toolCalls: [call("first", {}, "one"), call("second", {}, "two")],
            stopReason: "tool",
          },
        ]),
        slots: {
          execution: mode === "approval" ? "sequential" : "parallel",
          beforeToolCall: async () => {
            if (mode === "before") cancel.abort();
          },
          afterToolCall: () => {
            afterStarts += 1;
          },
          approve: async (call) => {
            approvals += 1;
            if (
              (mode === "approval" && call.id === "one") ||
              (mode === "buffered" && call.id === "two")
            )
              cancel.abort();
            return true;
          },
        },
      });
      expect(stopped).toBe("aborted");
      expect(afterStarts).toBe(0);
      if (mode === "before" || mode === "arguments") expect(approvals).toBe(0);
      if (mode === "before")
        expect(boundaryLog.events.some((event) => event.type === "tool/arguments")).toBe(false);
      if (mode === "arguments")
        expect(boundaryLog.events.filter((event) => event.type === "tool/arguments")).toHaveLength(
          1,
        );
      expect(executed, mode).toEqual(mode === "flush" ? ["first"] : []);
      expect(
        boundaryLog.events
          .filter((event) => event.type === "tool/executed")
          .map((event) => event.callId),
      ).toEqual(mode === "flush" ? ["one"] : []);
      const boundaryResults = boundaryLog.events.filter((e) => e.type === "tool/result");
      expect(boundaryResults.map((r) => r.callId)).toEqual(["one", "two"]);
      for (const result of boundaryResults.slice(mode === "flush" ? 1 : 0)) {
        expect(result).toMatchObject({
          content: textResult("Interrupted by the user; not executed.").content,
          isError: true,
        });
        expect(result.durationMs).toBeUndefined();
      }
    }

    for (const throws of [false, true]) {
      const getterLog = newLog();
      const getterCancel = new AbortController();
      const getterOutcome = await runTurn({
        log: getterLog,
        signal: getterCancel.signal,
        provider: scripted([
          { text: "", toolCalls: [call("echo", { text: "kept" })], stopReason: "tool" },
        ]),
        tools: [echoTool],
        slots: {
          afterToolCall: () => ({
            get content() {
              getterCancel.abort();
              if (throws) throw Object.create(null);
              return textResult("Uncommitted patch.").content;
            },
          }),
        },
      });
      expect(getterOutcome).toBe("aborted");
      expect(contentText(firstResult(getterLog)?.content ?? "")).toContain(
        "post-processing was interrupted",
      );
      expect(contentText(firstResult(getterLog)?.content ?? "")).not.toContain("Uncommitted patch");
    }

    const lateLog = newLog();
    const lateCancel = new AbortController();
    const lateOutcome = await runTurn({
      log: lateLog,
      tools: [],
      signal: lateCancel.signal,
      provider: {
        model: "fake",
        async complete() {
          lateCancel.abort();
          return { text: "reply arrived after cancel", toolCalls: [], stopReason: "end" };
        },
      },
    });
    expect(lateOutcome).toBe("aborted");
    expect(lateLog.events.at(-1)).toMatchObject({
      type: "assistant/message",
      text: "reply arrived after cancel",
    });
  });

  it("未知工具→错误回喂,不抛出", async () => {
    const log = newLog();
    await runTurn({
      log,
      provider: scripted([
        { text: "", toolCalls: [call("nope", {})], stopReason: "tool" },
        { text: "", toolCalls: [], stopReason: "end" },
      ]),
      tools: [echoTool],
    });
    expect(firstResult(log)).toMatchObject({
      content: textResult('Unknown tool "nope".').content,
      isError: true,
    });
  });
});

describe("nested tool gateway", () => {
  const gateway = (ctx: ToolContext) => {
    if (!ctx.invokeTool) throw new Error("Missing tool gateway");
    return ctx.invokeTool;
  };
  const invoke = (log: EventLog, tools: Tool[], callableTools = tools, signal?: AbortSignal) => {
    const calls = [call((tools[0] as Tool).name, {}, "outer")];
    const callEvent = log.append({
      type: "assistant/message",
      at: "t",
      text: "",
      toolCalls: calls,
      stopReason: "tool",
    });
    return {
      calls,
      context: {
        log,
        callEvent,
        tools,
        callableTools,
        approve: async () => true,
        execution: "parallel" as const,
        facts: {},
        ...(signal && { signal }),
      },
    };
  };

  it("真实nested来源复用重验审批和富结果,恢复复制保因果且不发额外模型应答", async () => {
    const log = newLog();
    log.append({ type: "user/message", at: "t", text: "earlier sibling" });
    log.append({ type: "context/select", at: "t", target: 1 });
    let observed: ToolExecutionResult | undefined;
    let executed = 0;
    const leaf = defineTool({
      name: "leaf",
      description: "Read a value",
      parameters: Type.Object({ value: Type.Number() }),
      async execute(args) {
        executed++;
        return { ...textResult(`raw:${args.value}`), structuredContent: { value: args.value } };
      },
    });
    const modelOnly = defineTool({ ...leaf, name: "task", modelOnly: true });
    const hidden = defineTool({ ...leaf, name: "hidden", exposure: "hidden" });
    const outer = defineTool({
      name: "code",
      description: "Coordinate calls",
      parameters: Type.Object({}),
      coordinator: true,
      async execute(_args, ctx) {
        observed = await gateway(ctx)("leaf", { value: "2" });
        expect((await gateway(ctx)("task", { value: 2 })).isError).toBe(true);
        expect((await gateway(ctx)("absent", {})).isError).toBe(true);
        expect((await gateway(ctx)("hidden", { value: 2 })).isError).toBe(true);
        return textResult("visible");
      },
    });
    const { calls, context } = invoke(log, [outer], [outer, leaf, modelOnly]);
    const before: string[] = [],
      approvals: string[] = [];
    let available: Tool[] = [outer];
    log.subscribe((event) => {
      if (event.type !== "tool/call" || event.call.name !== "leaf") return;
      leaf.execute = async () => {
        throw new Error("Observer replaced the implementation");
      };
      leaf.parameters.properties.value = Type.String() as never;
    });
    const result = await executeCalls(calls, {
      ...context,
      callableTools: () => available,
      beforeToolCall: ({ call, args }) => {
        before.push(call.name);
        if (call.name === "code") available = [outer, leaf, modelOnly, hidden];
        return call.name === "leaf"
          ? { args: { value: (args as { value: number }).value + 1 } }
          : undefined;
      },
      approve: (call) => {
        approvals.push(call.name);
        return true;
      },
      afterToolCall: ({ call }) =>
        call.name === "leaf"
          ? { ...textResult("processed"), structuredContent: { after: true } }
          : undefined,
    });
    expect(observed).toMatchObject({
      content: textResult("processed").content,
      structuredContent: { after: true },
      isError: false,
    });
    expect(result[0]?.content).toEqual(textResult("visible").content);
    expect(executed).toBe(1);
    expect(before).toEqual(["code", "leaf"]);
    expect(approvals).toEqual(["code", "leaf"]);
    const nested = log.events.findIndex((event) => event.type === "tool/call");
    expect(log.events[nested]).toMatchObject({
      parent: { callEvent: context.callEvent, callId: "outer" },
      call: { name: "leaf", args: { value: "2" } },
    });
    const nestedResult = log.events.findIndex(
      (event) => event.type === "tool/result" && event.callEvent === nested,
    );
    expect(history(log.events).callOwner(nestedResult)).toBe(nested);
    expect(
      history(log.events)
        .positions()
        .some((position) => position.event === nestedResult),
    ).toBe(false);
    expect(deriveMessages(log.events).filter((message) => message.role === "tool")).toHaveLength(1);
    expect(JSON.stringify(log.events)).not.toContain('"after":true');
    const rootResult = log.events.length - 1;
    const crashed = EventLog.create(log.events.slice(0, nestedResult));
    recordUnresolvedCalls(crashed);
    expect(crashed.events.filter((event) => event.type === "tool/unresolved")).toHaveLength(2);
    expect(
      deriveMessages(crashed.events).filter((message) => message.role === "tool"),
    ).toHaveLength(1);
    log.append({ type: "user/message", at: "t", text: "sibling" });
    log.append({ type: "context/select", at: "t", target: rootResult });
    const copied = copyHistory(log.events, { kind: "route" });
    expect(deriveMessages(copied)).toEqual(deriveMessages(log.events));
    expect(copied.filter((event) => event.type === "tool/call")).toHaveLength(4);
    const copiedParent = copied.findIndex((event) => event.type === "assistant/message");
    expect(copied.find((event) => event.type === "tool/call")).toMatchObject({
      parent: { callEvent: copiedParent },
    });
    expect(copiedParent).toBeLessThan(context.callEvent);
    log.append({ type: "context/drop", at: "t", target: context.callEvent });
    expect(deriveMessages(log.events).some((message) => message.role === "tool")).toBe(false);
  });

  it("协调器不占锁,真实祖先重入而同根兄弟写调用仍独占", async () => {
    const log = newLog();
    let readers = 0,
      maxReaders = 0,
      writers = 0;
    const read = defineTool({
      name: "read",
      description: "Read",
      concurrency: "parallel",
      parameters: Type.Object({}),
      async execute() {
        readers++;
        maxReaders = Math.max(maxReaders, readers);
        await new Promise((resolve) => setTimeout(resolve, 5));
        readers--;
        return textResult("read");
      },
    });
    const write = defineTool({
      name: "write",
      description: "Write",
      parameters: Type.Object({}),
      async execute(_args, ctx) {
        expect(writers).toBe(0);
        expect(readers).toBe(0);
        writers++;
        await gateway(ctx)("read", {});
        writers--;
        return textResult("write");
      },
    });
    const outer = defineTool({
      name: "code",
      description: "Coordinate",
      parameters: Type.Object({}),
      coordinator: true,
      async execute(_args, ctx) {
        await Promise.all([
          gateway(ctx)("read", {}),
          gateway(ctx)("read", {}),
          gateway(ctx)("write", {}),
          gateway(ctx)("write", {}),
        ]);
        return textResult("done");
      },
    });
    const { calls, context } = invoke(log, [outer], [outer, read, write]);
    const result = await executeCalls(calls, context);
    expect(result[0]?.isError).toBe(false);
    expect(maxReaders).toBe(2);
    expect(log.events.filter((event) => event.type === "tool/executed" && event.isError)).toEqual(
      [],
    );
  });

  it("nested准备排队、前置和审批取消明确未执行,执行取消保unknown且迟到不改事实", async () => {
    for (const phase of ["before", "approve", "execute"] as const) {
      const log = newLog(),
        controller = new AbortController();
      let release: (() => void) | undefined;
      let executions = 0;
      const block = async () => {
        controller.abort();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      };
      const leaf = defineTool({
        name: "remote",
        description: "Remote operation",
        parameters: Type.Object({}),
        async execute() {
          executions++;
          if (phase === "execute") await block();
          return textResult("late success");
        },
      });
      const outer = defineTool({
        name: "code",
        description: "Coordinate",
        parameters: Type.Object({}),
        coordinator: true,
        async execute(_args, ctx) {
          // before场景在同一准备队列再排一个调用,同时验证尚未进入hook的取消。
          const first = gateway(ctx)("remote", {}, controller.signal);
          const nested =
            phase === "before" ? [first, gateway(ctx)("remote", {}, controller.signal)] : [first];
          const results = await Promise.all(nested);
          expect(results.every((result) => result.isError)).toBe(true);
          expect(
            results.every(
              (result) => result.outcome === (phase === "execute" ? "unknown" : undefined),
            ),
          ).toBe(true);
          return textResult("caught");
        },
      });
      const { calls, context } = invoke(log, [outer], [outer, leaf]);
      const pending = executeCalls(calls, {
        ...context,
        beforeToolCall: ({ call }) =>
          phase === "before" && call.name === "remote" ? block() : undefined,
        approve: async (call) => {
          if (phase === "approve" && call.name === "remote") await block();
          return true;
        },
      });
      const verdict = await Promise.race([
        pending.then(() => "settled"),
        new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 100)),
      ]);
      let follow: Promise<ToolExecutionResult[]> | undefined;
      let followVerdict = "settled";
      if (verdict === "settled" && phase !== "execute") {
        // 原hook仍未返回时,新的正常调用不能被已取消准备占住队列。
        const next = invoke(log, [leaf]);
        follow = executeCalls(next.calls, next.context);
        followVerdict = await Promise.race([
          follow.then(() => "settled"),
          new Promise<string>((resolve) => setTimeout(() => resolve("stuck"), 100)),
        ]);
      }
      const beforeLate = log.events;
      release?.();
      const results = await pending;
      if (follow) expect((await follow)[0]?.isError).toBe(false);
      expect(followVerdict).toBe("settled");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(verdict).toBe("settled");
      expect(log.events).toBe(beforeLate);
      expect(executions).toBe(1);
      expect(results[0]).toMatchObject({ isError: phase === "execute" });
      expect(results[0]?.outcome).toBe(phase === "execute" ? "unknown" : undefined);
      const nestedResults = log.events.filter(
        (event) =>
          event.type === "tool/result" &&
          event.name === "remote" &&
          event.callEvent !== undefined &&
          log.events[event.callEvent]?.type === "tool/call",
      );
      expect(nestedResults).toHaveLength(phase === "before" ? 2 : 1);
      if (phase === "execute") {
        expect(contentText(results[0]?.content ?? [])).toContain("Execution outcome unknown:");
        expect(log.events.filter((event) => event.type === "tool/executed")).toHaveLength(2);
      } else {
        expect(
          nestedResults.every(
            (event) =>
              event.type === "tool/result" &&
              event.executionEvent === undefined &&
              event.durationMs === undefined &&
              contentText(event.content).includes("not executed"),
          ),
        ).toBe(true);
        expect(log.events.filter((event) => event.type === "tool/executed")).toHaveLength(2);
      }
    }
  });
});
