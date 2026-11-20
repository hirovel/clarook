import { expect, it } from "vitest";
import { summarizeBranch } from "../src/branch-summary.js";
import { EventLog } from "../src/log.js";
import { deriveMessages } from "../src/messages.js";
import type { ModelResolveRequest } from "../src/model.js";
import type { Provider } from "../src/provider.js";

it("旁支摘要独立direct解析实际预算和强度,选中占位不进入wire或模型调用", async () => {
  for (const window of [1, 10000]) {
    const log = new EventLog();
    log.append({ type: "session/start", at: "t", model: "auto", system: "system" });
    log.append({ type: "user/message", at: "t", text: "Find the expiry rule." });
    log.append({
      type: "assistant/message",
      at: "t",
      text: "Expires after 30 seconds.",
      toolCalls: [],
      stopReason: "end",
    });
    const routed: ModelResolveRequest[] = [];
    let actualCalls = 0;
    const selected: Provider = {
      model: "auto",
      async complete() {
        throw new Error("Unrouted selection");
      },
      wire() {
        throw new Error("Unrouted preview");
      },
    };
    const actual: Provider = {
      model: "summary",
      async complete(_input, tools, opts) {
        actualCalls++;
        expect(tools).toEqual([]);
        expect(opts).toMatchObject({ purpose: "summary", effort: "low" });
        return { text: "Expiry is 30 seconds.", toolCalls: [], stopReason: "end" };
      },
    };
    const work = summarizeBranch(log, selected, 0, {
      tools: () => [],
      window: 100000,
      reserveTokens: 100,
      effort: "high",
      resolveModel(request) {
        routed.push(request);
        return {
          provider: actual,
          modelLocator: "fixture/summary",
          contextWindow: window,
          effort: "low",
          selectedModel: "virtual/auto",
        };
      },
    });
    if (window === 1) {
      await expect(work).rejects.toThrow("does not fit the summary budget");
      expect(actualCalls).toBe(0);
      expect(log.events.some((event) => event.type === "request")).toBe(false);
    } else {
      await expect(work).resolves.toBe("idle");
      expect(actualCalls).toBe(1);
      expect(log.events.find((event) => event.type === "request")).toMatchObject({
        model: "summary",
        provider: "fixture",
        contextWindow: 10000,
        effort: "low",
        selectedModel: "virtual/auto",
      });
    }
    expect(routed).toHaveLength(1);
    expect(routed[0]?.reason).toBe("direct");
  }
});

it("扩展自供旁支摘要不伪造模型请求，旧正文被修订后候选不能提交", async () => {
  for (const edited of [false, true]) {
    const log = new EventLog();
    log.append({ type: "session/start", at: "t", model: "fake", system: "system" });
    log.append({ type: "user/message", at: "t", text: "Find the expiry rule." });
    const source = log.append({
      type: "assistant/message",
      at: "t",
      text: "The token expires after 30 seconds.",
      toolCalls: [],
      stopReason: "end",
    });
    const basis = log.events;
    if (edited)
      log.append({
        type: "context/edit",
        at: "t",
        target: source,
        field: "content",
        value: "The corrected expiry is 60 seconds.",
      });
    let requests = 0;
    const provider: Provider = {
      model: "fake",
      async complete() {
        requests++;
        throw new Error("A supplied summary must not request a model");
      },
    };
    const work = summarizeBranch(log, provider, 0, {
      tools: () => [],
      window: 1,
      admission: {
        events: basis,
        source: "fixture.mjs",
        summary: {
          text: "Token expiry is 30 seconds.",
          details: { checked: true },
          reportedUsage: { inputTokens: 10, outputTokens: 5 },
        },
      },
    });
    if (edited) {
      await expect(work).rejects.toThrow("changed; no summary was applied");
      expect(log.events.some((event) => event.type === "context/branch")).toBe(false);
    } else {
      await expect(work).resolves.toBe("idle");
      const branch = log.events.at(-1);
      expect(branch).toMatchObject({
        type: "context/branch",
        target: 0,
        summary: "Token expiry is 30 seconds.",
        extensionSource: "fixture.mjs",
        details: { checked: true },
        reportedUsage: { inputTokens: 10, outputTokens: 5 },
        source: { position: source },
      });
      expect(branch).not.toHaveProperty("request");
      expect(JSON.stringify(deriveMessages(log.events))).toContain("Token expiry is 30 seconds.");
    }
    expect(requests).toBe(0);
    expect(log.events.some((event) => event.type === "request")).toBe(false);
  }
});
