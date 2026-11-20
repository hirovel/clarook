import { expect, it } from "vitest";
import { summarizeBranch } from "../src/branch-summary.js";
import { history } from "../src/history.js";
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
    const prompts: string[] = [];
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
      async complete(input, tools, opts) {
        prompts.push(String(input.messages.at(-1)?.content));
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
      direction: { instructions: "Keep the rule name.", label: "expiry rule" },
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
      // 扩展的指令追加在固定格式之后;标签打在新写入的摘要位置上。替换模式不再带固定格式。
      expect(prompts[0]).toMatch(/## Goal[\s\S]*Additional focus: Keep the rule name\.$/);
      const branch = log.events.findIndex((event) => event.type === "context/branch");
      expect(history(log.events).label(branch)).toBe("expiry rule");
      log.append({ type: "user/message", at: "t", text: "Continue from the summary." });
      const plain: Provider = {
        model: "plain",
        async complete(input) {
          prompts.push(String(input.messages.at(-1)?.content));
          return { text: "Names only.", toolCalls: [], stopReason: "end" };
        },
      };
      await summarizeBranch(log, plain, 0, {
        tools: () => [],
        direction: { instructions: "Only list file names.", replaceInstructions: true },
      });
      expect(prompts[1]).toContain("Only list file names.");
      expect(prompts[1]).not.toContain("## Goal");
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
