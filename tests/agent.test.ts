import { readFileSync, rmSync } from "node:fs";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { SessionInputs } from "../cli/session-inputs.js";
import { Agent, type AgentRunNotice, type QueueMode } from "../src/agent.js";
import {
  CacheWarmer,
  evaluateWarming,
  formatCacheWarmingStatus,
  warmDelayMs,
} from "../src/cache-warming.js";
import { checkpointSummary, keepCheckpointTokens } from "../src/compaction.js";
import { contextSize } from "../src/context.js";
import { changeContext, contextView } from "../src/context-edit.js";
import { usageTotals } from "../src/cost.js";
import { history } from "../src/history.js";
import { EventLog } from "../src/log.js";
import { maxSteps, queueToTurnEnd } from "../src/loop.js";
import { composeContext, requestInput } from "../src/messages.js";
import type { Provider } from "../src/provider.js";
import { directoryAt, recordSessionDirectory } from "../src/session-directory.js";
import { SessionWork } from "../src/session-work.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool, type Tool } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { testModel } from "./helpers/model.js";
import { testDirectory } from "./helpers/setup.js";

const echoTool = defineTool({
  name: "echo",
  description: "回显",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});

function newLog(): EventLog {
  const log = new EventLog();
  log.append({ type: "session/start", at: "t", model: "fake", system: "sys" });
  return log;
}

describe("Agent", () => {
  it("运行中同模型登记只影响后续请求,在飞返回与子实例保持原适配器", async () => {
    const log = newLog();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sent: string[] = [];
    const original: Provider = {
      model: "fake",
      async complete(_input, _tools, opts) {
        sent.push("original");
        opts?.onRequest?.("original-wire");
        await gate;
        return {
          text: "original-result",
          toolCalls: [{ id: "echo", name: "echo", args: { text: "first" } }],
          stopReason: "tool",
        };
      },
    };
    const refreshed: Provider = {
      model: "fake",
      async complete(input, _tools, opts) {
        sent.push("refreshed");
        opts?.onRequest?.("refreshed-wire");
        expect(input.messages).toContainEqual(
          expect.objectContaining({ content: "original-result" }),
        );
        return { text: "refreshed-result", toolCalls: [], stopReason: "end" };
      },
    };
    const wires: string[] = [];
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider: original,
      tools: [echoTool],
      onRequest: (body) => wires.push(body),
    });
    const child = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: newLog(),
      provider: agent.provider,
      tools: [],
    });
    const work = agent.prompt("start");
    await tick();
    expect(sent).toEqual(["original"]);
    agent.refreshProvider(refreshed);
    expect(() => agent.refreshProvider({ ...refreshed, model: "other" })).toThrow(/preserve/);
    expect(child.provider).toBe(original);
    release();
    await expect(work).resolves.toBe("idle");
    expect(sent).toEqual(["original", "refreshed"]);
    expect(wires).toEqual(["original-wire", "refreshed-wire"]);
    expect(
      log.events.filter((event) => event.type === "assistant/message").map((event) => event.text),
    ).toEqual(["original-result", "refreshed-result"]);
    expect(log.events.some((event) => event.type === "session/model")).toBe(false);
  });

  it("独立摘要逐请求读取当前登记,前置等待后重新读取压缩窗口", async () => {
    const log = newLog();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original: Provider = {
      model: "fake",
      async complete() {
        await gate;
        return { text: "first-summary", toolCalls: [], stopReason: "end" };
      },
    };
    const refreshed: Provider = {
      model: "fake",
      async complete() {
        return { text: "second-summary", toolCalls: [], stopReason: "end" };
      },
    };
    const summaries: string[] = [];
    const compaction = {
      window: 10_000,
      reserveTokens: 1_000,
      async strategy({
        provider,
        window,
        targetTokens,
      }: import("../src/compaction.js").CompactionInput) {
        expect(window).toBe(20_000);
        expect(targetTokens).toBe(19_000);
        if (!provider) throw new Error("missing summary provider");
        for (let i = 0; i < 2; i++) {
          const result = await provider.complete(
            { messages: [{ role: "user", content: "summarize" }] },
            [],
          );
          summaries.push(result.text);
        }
        return null;
      },
    };
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider: original,
      tools: [],
      compaction,
      async beforeCompaction() {
        compaction.window = 20_000;
        return undefined;
      },
    });
    const work = agent.compact();
    await tick();
    // 摘要的几次请求要用同一个模型:这时不能换。
    expect(() => agent.setProvider({ ...refreshed, model: "other" })).toThrow(
      "while a summary is being written",
    );
    agent.refreshProvider(refreshed);
    release();
    await expect(work).resolves.toBe("idle");
    expect(summaries).toEqual(["first-summary", "second-summary"]);
    expect(
      log.events.filter((event) => event.type === "request").map((event) => event.reason),
    ).toEqual(["compaction", "compaction"]);
  });

  it("显式旁支摘要按共同祖先和有效修订收集,接纳为目标新节点且可编辑排除和再次压缩", async () => {
    const log = newLog();
    const common = log.append({ type: "user/message", at: "", text: "COMMON_OLD" });
    const target = log.append({
      type: "assistant/message",
      at: "",
      text: "TARGET_ONLY",
      toolCalls: [],
      stopReason: "end",
    });
    log.append({ type: "context/select", at: "", target: common });
    const old = log.append({ type: "user/message", at: "", text: "SOURCE_OLD" });
    const dropped = log.append({ type: "user/message", at: "", text: "DO_NOT_SEND" });
    log.append({ type: "context/drop", at: "", target: dropped });
    log.append({
      type: "context/edit",
      at: "",
      target: old,
      field: "content",
      value: "SOURCE_REVISED",
    });
    log.append({
      type: "context/edit",
      at: "",
      target: common,
      field: "content",
      value: "SOURCE_SHARED_REVISION",
    });
    log.append({
      type: "compaction",
      at: "",
      summary: "PRIOR_TEXT_CHECKPOINT",
      coversFrom: 2,
      coversUpTo: 6,
    });
    const source = log.append({
      type: "assistant/message",
      at: "",
      text: "LATEST_FINDING",
      toolCalls: [],
      stopReason: "end",
      opaque: { secret: "NO_OPAQUE" },
      reasoning: "NO_THINKING",
    });
    let calls = 0;
    const provider: Provider = {
      model: "current",
      async complete(input, tools, options) {
        calls++;
        const text = JSON.stringify(input);
        for (const expected of [
          "SOURCE_REVISED",
          "SOURCE_SHARED_REVISION",
          "PRIOR_TEXT_CHECKPOINT",
          "LATEST_FINDING",
          "Additional focus: CALLER_FOCUS",
        ])
          expect(text).toContain(expected);
        for (const excluded of [
          "TARGET_ONLY",
          "DO_NOT_SEND",
          "COMMON_OLD",
          "SOURCE_OLD",
          "NO_OPAQUE",
          "NO_THINKING",
          "paused input",
        ])
          expect(text).not.toContain(excluded);
        expect(tools).toEqual([]);
        expect(options).toMatchObject({ purpose: "summary", effort: "high" });
        return {
          text: "Token expires after 30 seconds.",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 90, outputTokens: 12 },
        };
      },
    };
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider,
      tools: [echoTool],
      effort: "high",
      pending: [{ id: "p", text: "paused input", deliverAs: "followUp", paused: true }],
    });
    // 调用方给的摘要指令经导航入口到达摘要请求;不摘要的导航不接受它。
    const work = new SessionWork({ agent });
    await expect(
      work.navigate("select", target, log, {}, undefined, { label: "checkpoint" }),
    ).rejects.toThrow("require summarize");
    await expect(
      work.navigate("summarize", target, log, {}, undefined, {
        instructions: "CALLER_FOCUS",
      }),
    ).resolves.toEqual({ status: "accepted" });
    expect(calls).toBe(1);
    const branchIndex = log.events.length - 1;
    const branch = log.events[branchIndex];
    expect(branch).toMatchObject({ type: "context/branch", target, source: { position: source } });
    if (branch?.type !== "context/branch" || branch.request === undefined)
      throw new Error("missing generated branch");
    expect(
      history(log.events)
        .positions()
        .find((p) => p.current),
    ).toMatchObject({ event: branchIndex, parent: target });
    const originalSummaryInput = requestInput(log.events, branch.request);
    expect(originalSummaryInput.messages).toHaveLength(2);
    const projected = JSON.stringify(composeContext(log.events));
    expect(projected).toContain("TARGET_ONLY");
    expect(projected).toContain("Token expires");
    expect(projected).toContain("COMMON_OLD");
    expect(projected).not.toContain("LATEST_FINDING");
    expect(contextSize(log.events).basis).toBe("estimate");
    expect(usageTotals(log.events)).toMatchObject({
      requests: 1,
      inputTokens: 90,
      outputTokens: 12,
    });
    expect(agent.pending[0]?.paused).toBe(true);
    expect(contextView(log.events, branchIndex).fields[0]).toMatchObject({
      field: "content",
      original: branch.summary,
    });
    changeContext(log, {
      type: "edit",
      target: branchIndex,
      field: "content",
      value: "Edited branch finding",
    });
    expect(JSON.stringify(composeContext(log.events))).toContain("Edited branch finding");
    expect(requestInput(log.events, branch.request)).toEqual(originalSummaryInput);
    // 留一条新消息作尾部,使分支摘要确实进入本次被压缩区。
    log.append({ type: "user/message", at: "", text: "Continue the chosen route." });
    let summarizedBranch = false;
    const payload = await checkpointSummary()({
      events: log.events,
      provider: {
        model: "fake",
        async complete(input) {
          summarizedBranch ||= JSON.stringify(input).includes("Edited branch finding");
          return { text: "Checkpoint retains edited finding.", toolCalls: [], stopReason: "end" };
        },
      },
      window: 100000,
      targetTokens: 1000,
      preservation: keepCheckpointTokens(0),
    });
    expect(summarizedBranch).toBe(true);
    expect(payload?.summary).toContain("Checkpoint retains");
    changeContext(log, { type: "drop", target: branchIndex });
    expect(JSON.stringify(composeContext(log.events))).not.toContain("Edited branch finding");
    agent.selectHistory(source);
    expect(JSON.stringify(composeContext(log.events))).toContain("LATEST_FINDING");
    expect(log.events[branchIndex]).toBe(branch);
  });

  it("摘要失败取消和过期均不切路线,空范围零请求,有效原生来源及超预算在请求前拒绝", async () => {
    const seed = () => {
      const log = newLog();
      log.append({ type: "user/message", at: "", text: "COMMON" });
      const target = log.append({
        type: "assistant/message",
        at: "",
        text: "TARGET",
        toolCalls: [],
        stopReason: "end",
      });
      log.append({ type: "context/select", at: "", target: 1 });
      const source = log.append({ type: "user/message", at: "", text: "SOURCE" });
      return { log, target, source };
    };
    for (const invalid of ["empty", "length", "tool", "throw", "stale"] as const) {
      const { log, target, source } = seed();
      const agent = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log,
        tools: [],
        provider: {
          model: "fake",
          async complete() {
            if (invalid === "throw") throw new Error("fake failure");
            if (invalid === "stale") log.append({ type: "user/message", at: "", text: "CHANGED" });
            return {
              text: invalid === "empty" ? " " : "candidate",
              toolCalls: invalid === "tool" ? [{ id: "x", name: "write", args: {} }] : [],
              stopReason: invalid === "length" ? "length" : "end",
              usage: { inputTokens: 11, outputTokens: 3 },
            };
          },
        },
      });
      await expect(agent.summarizeHistory(target)).rejects.toThrow();
      expect(log.events.some((e) => e.type === "context/branch")).toBe(false);
      expect(history(log.events).position).toBe(
        invalid === "stale"
          ? log.events.findIndex((e) => e.type === "user/message" && e.text === "CHANGED")
          : source,
      );
      if (invalid !== "throw")
        expect(usageTotals(log.events)).toMatchObject({ requests: 1, inputTokens: 11 });
    }
    const { log, target, source } = seed();
    let release!: () => void;
    let requests = 0;
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      tools: [],
      provider: {
        model: "fake",
        async complete() {
          requests++;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return {
            text: "LATE",
            toolCalls: [],
            stopReason: "end",
            usage: { inputTokens: 5, outputTokens: 2 },
          };
        },
      },
    });
    const pending = agent.summarizeHistory(target);
    await tick();
    expect(agent.running).toBe(true);
    expect(agent.enqueue("queued during summary")).toMatchObject({ paused: true });
    await expect(agent.continuePending()).rejects.toThrow(/branch summary/);
    agent.interrupt();
    release();
    expect(await pending).toBe("aborted");
    expect(history(log.events).position).toBe(source);
    expect(agent.pending[0]?.paused).toBe(true);
    expect(usageTotals(log.events)).toMatchObject({ requests: 1, inputTokens: 5 });
    expect(log.events.some((e) => e.type === "context/branch")).toBe(false);
    await agent.summarizeHistory(source);
    agent.selectHistory(1);
    await agent.summarizeHistory(target);
    expect(history(log.events).position).toBe(target);
    expect(requests).toBe(1);
    const blank = newLog();
    blank.append({
      type: "assistant/message",
      at: "",
      text: " \n ",
      toolCalls: [],
      stopReason: "end",
      reasoning: "private",
      opaque: { signed: "private" },
    });
    const unused = vi.fn(async () => {
      throw new Error("Empty branch must not request a summary");
    });
    const blankAgent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: blank,
      tools: [],
      provider: { model: "fake", complete: unused },
    });
    await blankAgent.summarizeHistory(0);
    expect(unused).not.toHaveBeenCalled();
    expect(history(blank.events).position).toBe(0);
    const native = seed();
    native.log.append({
      type: "compaction",
      at: "",
      coversUpTo: native.source + 1,
      native: {
        protocol: "openai-responses",
        provider: "p",
        endpoint: "fp",
        model: "fake",
        output: [{ type: "compaction", encrypted_content: "opaque" }],
      },
    });
    const blocked = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: native.log,
      provider: agent.provider,
      tools: [],
    });
    await expect(blocked.summarizeHistory(native.target)).rejects.toThrow("native window");
    const opaqueOnly = newLog();
    opaqueOnly.append({
      type: "compaction",
      at: "",
      coversUpTo: 1,
      native: {
        protocol: "openai-responses",
        provider: "p",
        endpoint: "fp",
        model: "fake",
        output: [{ type: "compaction", encrypted_content: "unknown contents" }],
      },
    });
    await expect(
      new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log: opaqueOnly,
        provider: agent.provider,
        tools: [],
      }).summarizeHistory(0),
    ).rejects.toThrow("native window");
    const budget = seed();
    const bounded = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: budget.log,
      provider: agent.provider,
      tools: [],
      compaction: { window: 100, reserveTokens: 99, strategy: async () => null },
    });
    await expect(bounded.summarizeHistory(budget.target)).rejects.toThrow("budget");
    expect(requests).toBe(1);
  });

  it("显式选择完整历史点可单独保存恢复,拒绝半组工具且保留当前运行设置和暂停输入", async () => {
    const temp = testDirectory("history-selection-");
    const file = join(temp, "session.jsonl");
    const log = new EventLog(file);
    let restored: EventLog | undefined;
    let requests = 0;
    const provider: Provider = {
      model: "current-model",
      async complete(input, tools, options) {
        requests++;
        expect(input.messages.map((message) => message.content)).not.toContain("paused input");
        expect(
          input.messages.some((message) =>
            contentText(message.content).includes("/project/current"),
          ),
        ).toBe(true);
        expect(tools.map((tool) => tool.name)).toEqual(["echo"]);
        expect(options?.effort).toBe("high");
        return { text: "continued", toolCalls: [], stopReason: "end" };
      },
    };
    try {
      log.append({ type: "session/start", at: "", model: "historical-model", system: "saved" });
      log.append({ type: "user/message", at: "", text: "original task" });
      const call = log.append({
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [
          { id: "a", name: "echo", args: { text: "a" } },
          { id: "b", name: "echo", args: { text: "b" } },
        ],
        stopReason: "tool",
      });
      const agent = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log,
        provider,
        tools: [echoTool],
        effort: "high",
        pending: [{ id: "paused", text: "paused input", deliverAs: "followUp", paused: true }],
      });
      const reject = (position: number) => {
        const before = log.events;
        expect(() => agent.selectHistory(position)).toThrow();
        expect(log.events).toBe(before);
      };
      reject(call);
      const executed = log.append({
        type: "tool/executed",
        at: "",
        callEvent: call,
        callId: "b",
        name: "echo",
        content: "execution alone is not a model response",
        isError: false,
        durationMs: 1,
      });
      reject(executed);
      const partial = log.append({
        type: "tool/result",
        at: "",
        callEvent: call,
        callId: "a",
        name: "echo",
        content: "Outcome is unknown",
        isError: true,
        outcome: "unknown",
      });
      reject(partial);
      const complete = log.append({
        type: "tool/unresolved",
        at: "",
        callEvent: call,
        callId: "b",
        name: "echo",
        content: "No final execution evidence is available",
      });
      log.append({ type: "user/message", at: "", text: "later history" });
      recordSessionDirectory(log, "/project/current");
      await log.checkpoint();
      const linearBytes = readFileSync(file);
      expect(composeContext(EventLog.load(file).events)).toEqual(composeContext(log.events));
      expect(readFileSync(file)).toEqual(linearBytes);
      reject(-1);
      reject(log.events.length);
      reject(0.5);
      agent.selectHistory(complete);
      const committed = log.events;
      agent.selectHistory(complete);
      const repeatedSummary = agent.summarizeHistory(complete);
      expect(agent.running).toBe(false);
      expect(await repeatedSummary).toBe("idle");
      const work = new SessionWork({
        agent,
        beforeOperationHandlers: [{ source: "review", handler: () => ({ action: "veto" }) }],
      });
      for (const action of ["select", "summarize"] as const)
        await expect(work.navigate(action, complete, log, {})).resolves.toEqual({
          status: "accepted",
        });
      expect(log.events).toBe(committed);
      // 节点在菜单中仍显示为当前，但新工具选择已改变叶子，这次应当交给扩展审核。
      log.append({ type: "tools/selection", at: "", names: ["echo"], reason: "search" });
      await expect(work.navigate("select", complete, log, {})).resolves.toEqual({
        status: "vetoed",
        source: "review",
      });
      agent.selectHistory(complete);
      const selected = composeContext(log.events);
      expect(selected.messages.filter((message) => message.role === "tool")).toHaveLength(2);
      expect(selected.messages.map((message) => message.content)).not.toContain("later history");
      expect(agent.provider).toBe(provider);
      expect(agent.effort).toBe("high");
      expect(agent.tools).toEqual([echoTool]);
      expect(agent.pending).toMatchObject([{ text: "paused input", paused: true }]);
      expect(directoryAt(log.events)?.cwd).toBe("/project/current");
      expect(requests).toBe(0);
      await log.checkpoint();
      await log.recording?.dispose();
      restored = EventLog.load(file, { attach: true });
      expect(composeContext(restored.events)).toEqual(selected);
      expect(restored.events.at(-1)).toMatchObject({ type: "context/select", target: complete });
      const continuing = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log: restored,
        provider,
        tools: [echoTool],
        effort: "high",
        pending: agent.pending,
      });
      await continuing.prompt("continue selected history");
      expect(requests).toBe(1);
      expect(continuing.pending).toMatchObject([{ text: "paused input", paused: true }]);
      expect(
        [...restored.events].reverse().find((event) => event.type === "request"),
      ).toMatchObject({
        model: "current-model",
        effort: "high",
      });

      const reused = newLog();
      const group = reused.append({
        type: "assistant/message",
        at: "",
        text: "",
        stopReason: "tool",
        toolCalls: [
          { id: "same", name: "read", args: {} },
          { id: "same", name: "write", args: {} },
        ],
      });
      const readResult = reused.append({
        type: "tool/result",
        at: "",
        callEvent: group,
        callId: "same",
        name: "read",
        content: "read",
        isError: false,
      });
      const grouped = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log: reused,
        provider,
        tools: [],
      });
      expect(() => grouped.selectHistory(readResult)).toThrow("incomplete tool exchange");
      const writeResult = reused.append({
        type: "tool/result",
        at: "",
        callEvent: group,
        callId: "same",
        name: "write",
        content: "write",
        isError: false,
      });
      expect(() => grouped.selectHistory(writeResult)).not.toThrow();
      const ambiguous = reused.append({
        type: "assistant/message",
        at: "",
        text: "",
        stopReason: "tool",
        toolCalls: [
          { id: "duplicate", name: "read", args: {} },
          { id: "duplicate", name: "read", args: {} },
        ],
      });
      const ambiguousResult = reused.append({
        type: "tool/result",
        at: "",
        callEvent: ambiguous,
        callId: "duplicate",
        name: "read",
        content: "one response",
        isError: false,
      });
      expect(() => grouped.selectHistory(ambiguousResult)).toThrow("ambiguous tool exchange");
    } finally {
      await restored?.recording?.dispose();
      await log.recording?.dispose();
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("模型切换与已接纳事实一致,同步拒收回滚,成功订阅可重入", async () => {
    const old: Provider = {
      model: "old",
      async complete() {
        return { text: "", toolCalls: [], stopReason: "end" };
      },
    };
    const next: Provider = { ...old, model: "next" };
    const last: Provider = { ...old, model: "last" };
    const file = join(testDirectory("model-rejection-"), "session.jsonl");
    const rejected = new EventLog(file);
    rejected.append({ type: "session/start", at: "t", model: "old", system: "" });
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: rejected,
      provider: old,
      tools: [],
    });
    await rejected.checkpoint();
    await rejected.recording?.dispose();
    const before = JSON.stringify(rejected.events);
    expect(() => agent.setProvider(next)).toThrow("Recording is closed");
    expect(agent.provider).toBe(old);
    expect(JSON.stringify(rejected.events)).toBe(before);

    const accepted = new EventLog();
    accepted.append({ type: "session/start", at: "t", model: "old", system: "" });
    const current = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: accepted,
      provider: old,
      tools: [],
    });
    const observed: string[][] = [];
    accepted.subscribe((event) => {
      if (event.type !== "session/model") return;
      observed.push([event.model, current.provider.model]);
      if (event.model === "next") current.setProvider(last);
    });
    current.setProvider(next);
    expect(observed).toEqual([
      ["next", "next"],
      ["last", "last"],
    ]);
    expect(current.provider).toBe(last);
    expect(
      accepted.events.filter((event) => event.type === "session/model").map((event) => event.model),
    ).toEqual(["next", "last"]);
  });

  it("手动压缩共享运行周期:排队输入随后发送,Esc 取消并暂停新输入", async () => {
    const log = newLog();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let summaries = 0;
    let requests = 0;
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider: {
        model: "fake",
        async complete() {
          requests++;
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
      tools: [],
      compaction: {
        strategy: async ({ signal, instructions }) => {
          summaries++;
          expect(instructions).toBe("keep details");
          if (summaries === 1) await gate;
          else
            await new Promise<void>((resolve) =>
              signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
          return null;
        },
        trigger: "manual",
        window: 100000,
        reserveTokens: 1000,
      },
    });

    const first = agent.compact("keep details");
    await tick();
    expect(agent.running).toBe(true);
    expect(requests).toBe(0);
    expect(agent.activityReceipt).toMatchObject({ purpose: "compact", phase: "working" });
    agent.enqueue("continue after compact");
    release();
    expect(await first).toBe("idle");
    expect(requests).toBe(1);
    expect(
      log.events.some((e) => e.type === "user/message" && e.text === "continue after compact"),
    ).toBe(true);

    const second = agent.compact("keep details");
    await tick();
    agent.enqueue("wait for me");
    agent.interrupt();
    expect(await second).toBe("aborted");
    expect(agent.pending).toMatchObject([{ text: "wait for me", paused: true }]);
    expect(requests).toBe(1);
    expect(log.events.some((e) => e.type === "compaction")).toBe(false);
    for (const waitingAt of ["before", "start", "end"] as const) {
      let releaseHook!: () => void;
      const hanging = new Promise<undefined>((resolve) => {
        releaseHook = () => resolve(undefined);
      });
      const blocked = new Agent({
        log: newLog(),
        tools: [],
        provider: agent.provider,
        onContinuationError: (error) => {
          throw error;
        },
        compaction: { window: 100000, strategy: async () => null },
        ...(waitingAt === "before"
          ? { beforeCompaction: () => hanging }
          : {
              onCompaction: ({ phase }: { phase: "start" | "end" }) =>
                phase === waitingAt ? hanging : undefined,
            }),
      });
      const compacting = blocked.compact();
      await tick();
      blocked.interrupt();
      expect(await compacting).toBe("aborted");
      releaseHook();
      expect(requests).toBe(1);
    }
  });

  it("enqueue 只确认接纳,steer 默认策略在步边界注入", async () => {
    const log = newLog();
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const provider: Provider = {
      model: "fake",
      async complete() {
        calls += 1;
        if (calls === 1) {
          await gate; // 卡住第一次请求,给插话留出时间窗
          return {
            text: "",
            toolCalls: [{ id: "c1", name: "echo", args: { text: "x" } }],
            stopReason: "tool",
          };
        }
        return { text: "done", toolCalls: [], stopReason: "end" };
      },
    };
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider,
      tools: [echoTool],
    });
    const observedRunning: boolean[] = [];
    const reentrant: (Promise<unknown> | { id: string; paused: boolean })[] = [];
    log.subscribe((event) => {
      if (event.type === "user/message" && event.text === "第一条") {
        observedRunning.push(agent.running);
        reentrant.push(agent.enqueue("observer queued"));
      }
      if (event.type === "context/drop" && event.note === "retry") {
        observedRunning.push(agent.running);
        reentrant.push(agent.enqueue("retry observer", { deliverAs: "followUp" }));
      }
    });

    const initialImage = { ...testImage };
    const initialInput = { inputId: "initial", images: [initialImage] };
    const first = agent.prompt("第一条", initialInput);
    expect(log.events.at(-1)).toMatchObject({ type: "user/message", inputId: "initial" });
    const immediate = agent.enqueue("before first microtask");
    await expect(agent.prompt("busy prompt must not enqueue")).rejects.toThrow(/use enqueue/);
    expect(agent.pending.some((item) => item.text === "busy prompt must not enqueue")).toBe(false);
    initialInput.inputId = "changed after submission";
    initialImage.name = "changed after submission";
    initialInput.images.push({ ...testImage });
    await tick();
    expect(agent.running).toBe(true);
    let replacementCalls = 0;
    const replacement: Provider = {
      model: "replacement",
      async complete() {
        replacementCalls++;
        return { text: "new model reply", toolCalls: [], stopReason: "end" };
      },
    };
    const beforeSelect = JSON.stringify(log.events);
    expect(() => agent.selectHistory(0)).toThrow(/running|idle|finish/);
    expect(JSON.stringify(log.events)).toBe(beforeSelect);
    // 运行中可以换模型:已发出的请求仍由原来的回答,下一次请求起用新的。
    agent.setProvider(replacement);
    expect(agent.provider).toBe(replacement);

    agent.enqueue("插话", { images: [testImage] }); // 运行中 → 排队
    const viewed = agent.pending.find((item) => item.text === "插话")?.images;
    if (!viewed?.[0]) throw new Error("missing queued image");
    viewed[0].name = "changed by reader";
    viewed.push({ ...testImage });
    release();
    const outcome = await first;

    expect(outcome).toBe("idle");
    const texts = log.events.filter((e) => e.type === "user/message").map((e) => e.text);
    expect(texts).toEqual(["第一条", "observer queued", "before first microtask", "插话"]);
    expect(log.events.filter((e) => e.type === "user/message")[0]).toMatchObject({
      inputId: "initial",
      images: [testImage],
    });
    expect(log.events.filter((e) => e.type === "user/message")[3]).toMatchObject({
      images: [testImage],
    });
    // 插话位于工具结果之后(步边界),不在末尾游离
    const types = log.events.map((e) => e.type);
    expect(types.indexOf("user/message", types.indexOf("tool/result"))).toBeLessThan(
      types.lastIndexOf("assistant/message"),
    );
    expect([calls, replacementCalls]).toEqual([1, 3]);
    expect(
      log.events.filter((event) => event.type === "request").map((event) => event.model),
    ).toEqual(["fake", "replacement", "replacement", "replacement"]);
    agent.setProvider(provider);
    agent.setProvider(replacement);
    await agent.prompt("空闲后切换模型");
    expect(replacementCalls).toBe(4);
    expect(log.events.filter((event) => event.type === "session/model")).toMatchObject([
      { model: "replacement" },
      { model: "fake" },
      { model: "replacement" },
    ]);
    expect(log.events.filter((event) => event.type === "request").at(-1)?.model).toBe(
      "replacement",
    );
    expect(log.events.at(-1)).toMatchObject({ type: "assistant/message", text: "new model reply" });
    const beforeRejectedRetry = JSON.stringify(log.events);
    for (const access of [{ running: true }, { readOnlyReason: "Read-only session" }]) {
      await expect(agent.retry(access)).rejects.toThrow(
        access.running ? "cannot edit while running" : "Read-only session",
      );
      expect(agent.running).toBe(false);
      expect(JSON.stringify(log.events)).toBe(beforeRejectedRetry);
    }
    await agent.retry();
    await Promise.all([immediate, ...reentrant]);
    expect(observedRunning).toEqual([true, true]);
    expect(replacementCalls).toBe(6);
    expect(log.events.filter((event) => event.type === "context/drop")).toHaveLength(1);
    expect(
      log.events.filter(
        (event) => event.type === "user/message" && event.text === "retry observer",
      ),
    ).toHaveLength(1);
    const restoredImage = { ...testImage };
    const restoredLog = newLog();
    const restoredRequests: string[][] = [];
    const restored = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log: restoredLog,
      provider: {
        model: "fake",
        async complete({ messages }) {
          restoredRequests.push(
            messages.flatMap((message) => (message.role === "user" ? [message.content] : [])),
          );
          return { text: "restored reply", toolCalls: [], stopReason: "end" };
        },
      },
      tools: [],
      pending: [
        { id: "restored", text: "", deliverAs: "steer", paused: true, images: [restoredImage] },
        { id: "follow-up", text: "second restored", deliverAs: "followUp", paused: true },
        { id: "steering", text: "third restored", deliverAs: "steer", paused: true },
      ],
    });
    restoredImage.name = "changed after restore";
    expect(restored.pending[0]?.images).toEqual([testImage]);
    restoredLog.subscribe((event) => {
      if (event.type !== "user/message" || event.inputId !== "restored") return;
      observedRunning.push(restored.running);
      reentrant.push(restored.enqueue("new follow-up", { deliverAs: "followUp" }));
      reentrant.push(restored.continuePending());
    });
    await restored.continuePending();
    expect(observedRunning).toEqual([true, true, true]);
    expect(restoredRequests).toEqual([
      [""],
      ["", "third restored"],
      ["", "third restored", "second restored"],
      ["", "third restored", "second restored", "new follow-up"],
    ]);
    expect(restored.pending).toEqual([]);
    expect(await restored.continuePending()).toBeUndefined();
    await Promise.all(reentrant);
  });

  it("followUp 不在步边界注入,模型不再调工具时才注入", async () => {
    const log = newLog();
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider: {
        model: "fake",
        async complete() {
          calls++;
          if (calls === 1) {
            await gate;
            return {
              text: "",
              toolCalls: [{ id: "1", name: "echo", args: { text: "x" } }],
              stopReason: "tool",
            };
          }
          return {
            text: calls === 2 ? "第一步做完" : "回答后续",
            toolCalls: [],
            stopReason: "end",
          };
        },
      },
      tools: [echoTool],
    });
    const run = agent.prompt("开始");
    agent.enqueue("后续问题", { deliverAs: "followUp" });
    expect(agent.queued).toBe(1);
    release();
    await run;
    const seq = log.events
      .filter(
        (e) =>
          e.type === "user/message" || e.type === "assistant/message" || e.type === "tool/result",
      )
      .map((e) =>
        e.type === "user/message" ? `U:${e.text}` : e.type === "tool/result" ? "T" : `A:${e.text}`,
      );
    // 后续留言排在"第一步做完"之后,而不是工具结果之后。
    expect(seq).toEqual(["U:开始", "A:", "T", "A:第一步做完", "U:后续问题", "A:回答后续"]);
    const decision = log.events.find((e) => e.type === "decision" && e.slot === "steering");
    expect(decision).toMatchObject({ boundary: "turn", injected: 1 });
  });

  it("两类数量策略独立生效,自然边界与恢复首批均优先交付steer", async () => {
    for (const [steeringMode, followUpMode] of [
      ["all", "one-at-a-time"],
      ["one-at-a-time", "all"],
    ] as const satisfies readonly (readonly [QueueMode, QueueMode])[]) {
      const log = newLog();
      const requests: string[][] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const agent = new Agent({
        log,
        tools: [],
        steeringMode,
        followUpMode,
        ...(steeringMode === "all" && { slots: { steering: queueToTurnEnd } }),
        onContinuationError: (error) => {
          throw error;
        },
        provider: {
          model: "fake",
          async complete({ messages }) {
            requests.push(messages.flatMap((m) => (m.role === "user" ? [m.content] : [])));
            if (requests.length === 1) await gate;
            return { text: "done", toolCalls: [], stopReason: "end" };
          },
        },
      });
      const running = agent.prompt("initial");
      agent.enqueue("follow-1", { deliverAs: "followUp" });
      agent.enqueue("steer-1");
      agent.enqueue("follow-2", { deliverAs: "followUp" });
      agent.enqueue("steer-2");
      release();
      await running;
      expect(requests).toEqual(
        steeringMode === "all"
          ? [
              ["initial"],
              ["initial", "steer-1", "steer-2"],
              ["initial", "steer-1", "steer-2", "follow-1"],
              ["initial", "steer-1", "steer-2", "follow-1", "follow-2"],
            ]
          : [
              ["initial"],
              ["initial", "steer-1"],
              ["initial", "steer-1", "steer-2"],
              ["initial", "steer-1", "steer-2", "follow-1", "follow-2"],
            ],
      );
      agent.configure({ steeringMode: "all", followUpMode: "all" });
      agent.enqueue("restored follow", { deliverAs: "followUp" });
      agent.enqueue("restored steer-1");
      agent.enqueue("restored steer-2");
      await agent.continuePending();
      expect(requests.at(-2)?.slice(-2)).toEqual(["restored steer-1", "restored steer-2"]);
      expect(requests.at(-1)?.at(-1)).toBe("restored follow");
      expect(agent.pending).toEqual([]);
      agent.enqueue("cancel batch first");
      agent.enqueue("cancel batch remainder");
      const stopWatching = log.subscribe((event) => {
        if (event.type === "user/message" && event.text === "cancel batch first") agent.interrupt();
      });
      const beforeCancelledBatch = requests.length;
      expect(await agent.continuePending()).toBe("aborted");
      stopWatching();
      expect(requests).toHaveLength(beforeCancelledBatch);
      expect(agent.pending).toMatchObject([{ text: "cancel batch remainder", paused: true }]);
    }
  });

  it("扩展消息只在实际交付时成事实,同活动通知不续跑,停止后拒收迟到工作", async () => {
    const log = newLog();
    const notices: AgentRunNotice[] = [];
    const requests: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agent = new Agent({
      log,
      tools: [],
      onContinuationError: (error) => {
        throw error;
      },
      onRun(notice) {
        notices.push(notice);
        if (notice.phase === "end") throw new Error("post observer failed");
      },
      provider: {
        model: "fake",
        async complete({ messages }) {
          requests.push(JSON.stringify(messages));
          if (requests.length === 1) await gate;
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
    });
    const message = {
      source: "test-extension",
      customType: "review",
      text: "initial-notify",
      display: false,
      details: { count: 1 },
      images: [testImage],
    };
    expect(() => agent.sendMessage(message, { triggerTurn: true })).toThrow(/explicit active/);
    // 扩展代用户发言沿用同一许可;运行中必须说明插话还是追加。
    expect(() => agent.sendUserMessage("as the user")).toThrow(/explicit active/);
    const notify = agent.sendMessage(message, { triggerTurn: false });
    message.details.count = 999;
    expect(requests).toEqual([]);
    expect(log.events.at(-1)).toMatchObject({
      type: "custom/message",
      inputId: notify.id,
      details: { count: 1 },
      display: false,
    });
    agent.allowExtensionWork();
    agent.sendMessage(
      { ...message, text: "next-turn-data" },
      { deliverAs: "nextTurn", triggerTurn: false },
    );
    expect(agent.pending).toHaveLength(1);
    const running = agent.prompt("user task");
    await tick();
    const receipt = agent.activityReceipt;
    expect(receipt?.source).toBe("user");
    expect(requests[0]).toContain("next-turn-data");
    expect(() => agent.sendUserMessage("mid-run")).toThrow(/deliverAs/);
    agent.sendMessage({ ...message, text: "same-activity-notify" }, { triggerTurn: false });
    release();
    expect(await running).toBe("idle");
    expect(requests).toHaveLength(1);
    expect(
      log.events.some(
        (event) =>
          event.type === "custom/message" &&
          event.text === "same-activity-notify" &&
          event.run === receipt?.id,
      ),
    ).toBe(true);
    // 代发的用户消息可带图片;声明与文件头不符的整条拒绝,不留事实也不开始工作。
    const before = log.events.length;
    expect(() =>
      agent.sendUserMessage("look", { images: [{ ...testImage, mimeType: "image/jpeg" }] }),
    ).toThrow("User message images were rejected: Invalid image MIME or signature.");
    expect(log.events).toHaveLength(before);
    expect(agent.running).toBe(false);
    agent.sendMessage({ ...message, text: "start-extension-work" }, { triggerTurn: true });
    await agent.waitForIdle();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toContain("same-activity-notify");
    expect(requests[1]).toContain("start-extension-work");
    expect(notices.map(({ phase, source, purpose }) => ({ phase, source, purpose }))).toEqual([
      { phase: "start", source: "user", purpose: "turn" },
      { phase: "end", source: "user", purpose: "turn" },
      { phase: "start", source: "extension", purpose: "turn" },
      { phase: "end", source: "extension", purpose: "turn" },
    ]);
    expect(notices[0]?.id).toBe(notices[1]?.id);
    expect(notices[0]?.id).not.toBe(notices[2]?.id);
    agent.configure({ steeringMode: "all" });
    const stopWatching = log.subscribe((event) => {
      if (event.type === "custom/message" && event.text === "dispose first")
        agent.cancelExtensionMessages(message.source);
    });
    const batch = agent.prompt("dispose queued extension batch");
    agent.sendMessage({ ...message, text: "dispose first" }, { triggerTurn: false });
    agent.sendMessage({ ...message, text: "disposed remainder" }, { triggerTurn: false });
    expect(await batch).toBe("idle");
    stopWatching();
    expect(
      log.events.some((event) => event.type === "custom/message" && event.text === "dispose first"),
    ).toBe(true);
    expect(
      log.events.some(
        (event) => event.type === "custom/message" && event.text === "disposed remainder",
      ),
    ).toBe(false);
    agent.sendMessage(
      { ...message, text: "dispose-cancelled" },
      { deliverAs: "nextTurn", triggerTurn: false },
    );
    const file = join(testDirectory("custom-message-"), "session.jsonl");
    const inputs = new SessionInputs(file, true);
    const kept = agent.enqueue("saved user draft");
    inputs.setPending(agent.pending);
    expect(new SessionInputs(file, true).read(log.events).pending).toMatchObject([
      { id: kept.id, text: "saved user draft" },
    ]);
    inputs.detach();
    agent.removePending(kept.id);
    agent.cancelExtensionMessages(message.source);
    expect(agent.pending).toEqual([]);
    agent.sendMessage(
      { ...message, text: "stop-cancelled" },
      { deliverAs: "nextTurn", triggerTurn: false },
    );
    agent.interrupt();
    expect(agent.pending).toEqual([]);
    expect(() =>
      agent.sendMessage({ ...message, text: "late-notify" }, { triggerTurn: false }),
    ).toThrow(/unavailable/);
    expect(
      log.events.some(
        (event) =>
          event.type === "custom/message" &&
          ["dispose-cancelled", "stop-cancelled", "late-notify"].includes(event.text),
      ),
    ).toBe(false);
    const saved = EventLog.create(log.events, { filePath: file });
    try {
      await saved.checkpoint();
      saved.recording?.dispose();
      const restored = EventLog.load(file);
      expect(composeContext(restored.events)).toEqual(composeContext(log.events));
      const custom = restored.events.findIndex((event) => event.type === "custom/message");
      expect(composeContext(restored.events).messages[1]).toMatchObject({ images: [testImage] });
      changeContext(restored, {
        type: "edit",
        target: custom,
        field: "content",
        value: "Changed extension body.",
      });
      const projected = JSON.stringify(composeContext(restored.events));
      expect(projected).toContain("Changed extension body.");
      expect(projected).toContain("carry no user authority");
      expect(projected).toContain("test-extension");
    } finally {
      saved.recording?.dispose();
    }
    let releaseStart!: () => void;
    const uncooperative = new Agent({
      log: newLog(),
      tools: [],
      provider: agent.provider,
      onContinuationError: (error) => {
        throw error;
      },
      onRun: ({ phase }) =>
        phase === "start"
          ? new Promise<void>((resolve) => {
              releaseStart = resolve;
            })
          : undefined,
    });
    const cancelled = uncooperative.prompt("cancel lifecycle wait");
    await tick();
    uncooperative.interrupt();
    expect(await cancelled).toBe("aborted");
    releaseStart();
    const endFile = join(testDirectory("end-messages-"), "session.jsonl");
    const endLog = new EventLog(endFile);
    endLog.append({ type: "session/start", at: "t", model: "fake", system: "sys" });
    let endRequests = 0;
    let sentAtEnd = false;
    const endAgent = new Agent({
      log: endLog,
      tools: [],
      onContinuationError: (error) => {
        throw error;
      },
      provider: {
        model: "fake",
        async complete() {
          endRequests++;
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
      onRun(notice) {
        if (notice.phase !== "end" || sentAtEnd) return;
        sentAtEnd = true;
        endAgent.sendMessage({ ...message, text: "end notification" });
        endAgent.sendMessage(
          { ...message, text: "explicit end follow-up" },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      },
    });
    try {
      expect(await endAgent.prompt("first activity")).toBe("idle");
      await endAgent.waitForIdle();
      expect(endRequests).toBe(2);
      const restoredEnd = EventLog.load(endFile);
      expect(
        restoredEnd.events
          .filter((event) => event.type === "custom/message")
          .map((event) => event.text),
      ).toEqual(["end notification", "explicit end follow-up"]);
    } finally {
      endLog.recording?.dispose();
    }
  });

  it("缓存保活:到点按原输入重发并单独记账,不划算、不可重放、迟到、上下文改写与新请求各自停下", async () => {
    // 400k 提示:命中 $0.12,未命中按写入价 $1.50;运行中必保,空闲 0.15×1.38−0.12 仍过 $0.05 的线。
    const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    expect(evaluateWarming(price, 400_000, "idle")).toMatchObject({ action: "warm" });
    expect(evaluateWarming(price, 100_000, "idle")).toMatchObject({ action: "stop" });
    expect(evaluateWarming(price, 100_000, "streaming")).toMatchObject({ action: "warm" });
    expect(evaluateWarming(undefined, 400_000, "streaming")).toMatchObject({
      action: "stop",
      economicsAvailable: false,
    });
    expect(warmDelayMs(300_000)).toBe(270_000);
    expect(warmDelayMs(10_000)).toBeUndefined();

    let clock = 0;
    let timers: { at: number; run: () => void; cleared: boolean }[] = [];
    const advance = async (ms: number) => {
      clock += ms;
      const due = timers.filter((timer) => !timer.cleared && timer.at <= clock);
      timers = timers.filter((timer) => !timer.cleared && timer.at > clock);
      for (const timer of due) {
        timer.run();
        await tick();
        await tick();
      }
    };
    const boot = (
      prompt: number,
      mode: "idle" | "streaming",
      extra: {
        ttlMs?: number | undefined;
        replayable?: boolean;
        decide?: () => "warm" | "stop";
        tools?: Tool[];
        /** 当前所选供应商的名字;给了就按它解析每次请求发给谁。 */
        selected?: () => string;
        during?: () => void;
      } = {},
    ) => {
      const log = newLog();
      const calls: {
        input: unknown;
        maxTokens: number | undefined;
        retries: number | undefined;
      }[] = [];
      const provider: Provider = {
        model: "fake",
        async complete(input, _tools, opts) {
          calls.push({ input, maxTokens: opts?.maxTokens, retries: opts?.maxRetries });
          extra.during?.();
          return {
            text: "ok",
            toolCalls: [],
            stopReason: "end",
            usage:
              opts?.maxTokens === 1
                ? { inputTokens: prompt, cacheReadTokens: prompt, outputTokens: 1 }
                : { inputTokens: prompt, cacheWriteTokens: prompt, outputTokens: 5 },
          };
        },
      };
      const agent = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log,
        provider,
        tools: extra.tools ?? [],
        ...(extra.selected && {
          resolveModel: () => testModel(provider, undefined, `${extra.selected?.()}/fake`),
        }),
        cacheWarming: {
          mode,
          ...(extra.selected && { providerName: extra.selected }),
          facts: () => ({
            ...("ttlMs" in extra
              ? extra.ttlMs !== undefined && { ttlMs: extra.ttlMs }
              : { ttlMs: 300_000 }),
            price,
            ...(extra.replayable !== undefined && { replayable: extra.replayable }),
          }),
          ...(extra.decide && { decide: extra.decide }),
          now: () => clock,
          setTimer: (run, delayMs) => {
            const timer = { at: clock + delayMs, run, cleared: false };
            timers.push(timer);
            return {
              clear: () => {
                timer.cleared = true;
              },
            };
          },
        },
      });
      return { log, calls, agent, provider };
    };

    // 空闲保活:运行结束后仍按时刷新;刷新用同一份输入、输出上限 1、不重试。
    const idle = boot(400_000, "idle");
    await idle.agent.prompt("first");
    expect(idle.agent.cacheWarmingStatus).toMatchObject({
      state: "scheduled",
      nextWarmAt: 270_000,
    });
    await advance(270_000);
    expect(idle.calls).toHaveLength(2);
    expect(idle.calls[1]).toEqual({ input: idle.calls[0]?.input, maxTokens: 1, retries: 0 });
    expect(idle.log.events.at(-1)).toMatchObject({
      type: "usage",
      kind: "cache-warm",
      model: "fake",
      usage: { cacheReadTokens: 400_000, outputTokens: 1 },
    });
    // 记进总账,不进模型消息。
    expect(usageTotals(idle.log.events)).toMatchObject({ requests: 2, cacheReadTokens: 400_000 });
    expect(JSON.stringify(composeContext(idle.log.events).messages)).not.toContain("cache-warm");
    expect(formatCacheWarmingStatus(idle.agent.cacheWarmingStatus, clock)).toBe(
      "Decision in 4m 30s (15% continuation probability, expected savings $0.087 >= $0.050 -> warm)",
    );
    // 新的真实请求取代旧保活;换了适配器之后上下文不再是它的延伸。
    await idle.agent.prompt("second");
    expect(idle.calls).toHaveLength(3);
    idle.agent.setProvider({ ...idle.provider, model: "other" });
    expect(idle.agent.cacheWarmingStatus.reason).toBe("conversation context changed");
    await advance(270_000);
    expect(idle.calls).toHaveLength(3);
    // 请求途中换到另一家的同名模型:不再往换走的那家发。
    let selected = "first";
    const moved = boot(400_000, "idle", {
      selected: () => selected,
      during: () => {
        selected = "second";
        moved.agent.setProvider({ ...moved.provider });
      },
    });
    await moved.agent.prompt("switch while this runs");
    expect(moved.agent.cacheWarmingStatus.reason).toBe("conversation context changed");
    await advance(270_000);
    expect(moved.calls).toHaveLength(1);
    // 空闲 30 分钟上限:第 7 次刷新会落在 31.5 分钟,不再安排。
    const capped = boot(400_000, "idle");
    await capped.agent.prompt("long wait");
    for (let i = 0; i < 8; i++) await advance(270_000);
    expect(capped.calls).toHaveLength(7);
    expect(capped.agent.cacheWarmingStatus.reason).toBe("30-minute idle safety limit reached");

    // 各种停下的原因,都不发请求。
    const streaming = boot(400_000, "streaming");
    await streaming.agent.prompt("x");
    expect(streaming.agent.cacheWarmingStatus.reason).toBe("agent run settled");
    const cheap = boot(100_000, "idle");
    await cheap.agent.prompt("x");
    await advance(270_000);
    expect(cheap.agent.cacheWarmingStatus.reason).toBe("expected savings below threshold");
    const noLifetime = boot(400_000, "idle", { ttlMs: undefined });
    await noLifetime.agent.prompt("x");
    expect(noLifetime.agent.cacheWarmingStatus.reason).toBe("cache lifetime unavailable");
    const fixedBudget = boot(400_000, "idle", { replayable: false });
    await fixedBudget.agent.prompt("x");
    expect(fixedBudget.agent.cacheWarmingStatus.reason).toBe("request cannot be replayed safely");
    const late = boot(400_000, "idle");
    await late.agent.prompt("x");
    await advance(290_000);
    expect(late.agent.cacheWarmingStatus.reason).toBe("cache refresh deadline missed");
    const off = boot(400_000, "idle");
    await off.agent.prompt("x");
    off.agent.configure({ cacheWarming: "off" });
    await advance(270_000);
    expect(off.agent.cacheWarmingStatus.reason).toBe("cache warming disabled");
    // 空闲时下一次请求的工具声明变了就停:换工具集、MCP 加了声明的工具、刷新原地改了描述(没有增删事件)、
    // 工具搜索加载了按需工具(运行停在搜索之后,只写下了选择事实)。工具声明在消息之前,变了整段不命中。
    const retooled = boot(400_000, "idle");
    await retooled.agent.prompt("x");
    retooled.log.append({ type: "session/slot", at: "", slot: "tools", value: "off: beta" });
    // 换了消息组装件,下一次请求的消息不再是上一次的延伸。
    const reassembled = boot(400_000, "idle");
    await reassembled.agent.prompt("x");
    reassembled.log.append({ type: "session/slot", at: "", slot: "parts.assemble", value: "x.ts" });
    const mcpTools = (added: string[]) => ({
      type: "ext/event" as const,
      at: "",
      source: "mcp",
      kind: "tools",
      payload: { added, removed: [] },
    });
    const remoteTools = boot(400_000, "idle", { tools: [] });
    await remoteTools.agent.prompt("x");
    (remoteTools.agent.tools as Tool[]).push({ ...echoTool, name: "docs_search" });
    remoteTools.log.append(mcpTools(["docs_search"]));
    const redescribed = boot(400_000, "idle", { tools: [echoTool] });
    await redescribed.agent.prompt("x");
    (redescribed.agent.tools as Tool[])[0] = { ...echoTool, description: "Echo, v2." };
    const searched = boot(400_000, "idle", {
      tools: [echoTool, { ...echoTool, name: "docs_read", exposure: "deferred" }],
    });
    await searched.agent.prompt("x");
    searched.log.append({
      type: "tools/selection",
      at: "",
      names: ["echo", "docs_read"],
      reason: "search",
    });
    // 只增删隐藏工具、或断开重连后声明原样:前缀仍是延伸,照常保活。
    const hidden = boot(400_000, "idle", { tools: [echoTool] });
    await hidden.agent.prompt("x");
    (hidden.agent.tools as Tool[]).push({ ...echoTool, name: "docs_hidden", exposure: "hidden" });
    hidden.log.append(mcpTools(["docs_hidden"]));
    hidden.log.append({
      type: "ext/event",
      at: "",
      source: "mcp",
      kind: "tools",
      payload: { added: [], removed: ["echo"] },
    });
    hidden.log.append(mcpTools(["echo"]));
    await advance(270_000);
    for (const session of [retooled, reassembled, remoteTools, redescribed, searched])
      expect(session.agent.cacheWarmingStatus.reason).toBe("conversation context changed");
    for (const session of [
      streaming,
      cheap,
      noLifetime,
      fixedBudget,
      late,
      off,
      retooled,
      reassembled,
      remoteTools,
      redescribed,
      searched,
    ])
      expect(session.calls).toHaveLength(1);
    expect(hidden.calls).toHaveLength(2);

    // 扩展改写决定:不划算也发,并在记账里注明;改成 stop 则一直停到下一次真实请求。
    const forced = boot(100_000, "idle", { decide: () => "warm" });
    await forced.agent.prompt("x");
    await advance(270_000);
    expect(forced.calls).toHaveLength(2);
    expect(forced.log.events.at(-1)).toMatchObject({ type: "usage", note: "extension override" });
    const vetoed = boot(400_000, "idle", { decide: () => "stop" });
    await vetoed.agent.prompt("x");
    await advance(270_000);
    expect(vetoed.calls).toHaveLength(1);
    expect(vetoed.agent.cacheWarmingStatus.reason).toBe("stopped by extension");
    // 判断上下文时出错不能成为未处理的拒绝,那会让进程退出;当作上下文已变。
    const broken = new CacheWarmer({ mode: () => "idle", record: () => {} });
    broken.start({
      model: "m",
      promptTokens: 1,
      ttlMs: 300_000,
      replayable: true,
      send: async () => undefined,
      isCurrent: () => {
        throw new Error("projection failed");
      },
    });
    await tick();
    expect(broken.status.reason).toBe("conversation context changed");
  });

  it("interrupt:记 session/interrupt 事件并让 turn 以 aborted 收场", async () => {
    const log = newLog();
    let rejectPending = false;
    const provider: Provider = {
      model: "fake",
      async complete({ messages: _msgs }, _tools, opts) {
        await new Promise<void>((resolve) => {
          opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        return { text: "半截", toolCalls: [], stopReason: "aborted" };
      },
    };
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider,
      tools: [],
      onPendingChange() {
        if (!rejectPending) return;
        rejectPending = false;
        throw new Error("pending observer failed");
      },
    });

    const running = agent.prompt("跑一个长任务");
    await tick();
    agent.interrupt();
    const outcome = await running;

    expect(outcome).toBe("aborted");
    expect(log.events.some((e) => e.type === "session/interrupt")).toBe(true);
    expect(log.events.at(-1)).toMatchObject({ type: "assistant/message", stopReason: "aborted" });
    expect(agent.running).toBe(false);
    for (const failure of ["recording", "pending"] as const) {
      const failing = agent.prompt("通知或日志失败时仍须取消");
      await tick();
      const append =
        failure === "recording"
          ? vi.spyOn(log, "append").mockImplementationOnce(() => {
              throw new Error("disk unavailable");
            })
          : undefined;
      rejectPending = failure === "pending";
      expect(() => agent.interrupt()).toThrow(
        failure === "recording" ? "disk unavailable" : "pending observer failed",
      );
      append?.mockRestore();
      expect(await failing).toBe("aborted");
      expect(agent.running).toBe(false);
    }

    for (const observer of ["pending", "event"] as const) {
      const reentrantLog = newLog();
      let armed = false;
      let reentered = false;
      let observedStopping = false;
      let queuedPaused = false;
      let queued: { id: string; paused: boolean } | undefined;
      const cancelAgain = () => {
        if (!armed || reentered) return;
        // 有限重入保留旧实现的确定失败,不让错误实现递归到测试进程崩溃。
        reentered = true;
        observedStopping = reentrant.stopping;
        queued = reentrant.enqueue("observer queued");
        queuedPaused = reentrant.pending.at(-1)?.paused ?? false;
        reentrant.interrupt();
      };
      const reentrant = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log: reentrantLog,
        provider,
        tools: [],
        ...(observer === "pending" && { onPendingChange: cancelAgain }),
      });
      if (observer === "event")
        reentrantLog.subscribe((event) => {
          if (event.type === "session/interrupt") cancelAgain();
        });
      const running = reentrant.prompt("cancel once");
      await tick();
      armed = true;
      reentrant.interrupt();
      armed = false;
      expect(await running).toBe("aborted");
      await queued;
      expect(reentered).toBe(true);
      expect(observedStopping).toBe(true);
      expect(queuedPaused).toBe(true);
      expect(reentrantLog.events.filter((e) => e.type === "session/interrupt")).toHaveLength(1);
      expect(reentrant.pending).toMatchObject([{ text: "observer queued", paused: true }]);
    }

    for (const boundary of ["message", "queue"] as const) {
      const startupLog = newLog();
      let observedRunning = false;
      let interrupted = false;
      let requests = 0;
      let localCalls = 0;
      let overlap: Promise<unknown> | undefined;
      const cancelOnStartup = () => {
        if (interrupted) return;
        interrupted = true;
        observedRunning = startup.running;
        startup.enqueue("startup observer input");
        overlap = startup.runLocal(async () => {
          localCalls++;
        });
        void overlap.catch(() => {});
        startup.interrupt();
      };
      const startup = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log: startupLog,
        tools: [],
        provider: {
          model: "fake",
          async complete() {
            requests++;
            return { text: "unexpected", toolCalls: [], stopReason: "end" };
          },
        },
        ...(boundary === "queue" && { onPendingChange: cancelOnStartup }),
      });
      if (boundary === "message")
        startupLog.subscribe((event) => {
          if (event.type === "user/message") cancelOnStartup();
        });
      const cancelled = startup.prompt("startup input");
      expect(startup.running).toBe(true);
      expect(await cancelled).toBe("aborted");
      await expect(overlap).rejects.toThrow("Work is running");
      expect(observedRunning).toBe(true);
      expect(requests).toBe(0);
      expect(localCalls).toBe(0);
      expect(startup.running).toBe(false);
      expect(startup.pending).toMatchObject([{ text: "startup observer input", paused: true }]);
      expect(startupLog.events.filter((event) => event.type === "user/message")).toHaveLength(1);
      await startup.continuePending();
      expect(requests).toBe(1);
      expect(startup.pending).toEqual([]);
    }
  });

  it("终结后暂停待发送消息,新问题不夹带旧消息,可编辑移除并手动继续", async () => {
    const log = newLog();
    for (const outcome of ["idle", "provider-error"] as const) {
      const finishingLog = newLog();
      const providerError = new Error("provider failed before final saving");
      let requests = 0;
      let releaseSaving!: () => void;
      const saving = new Promise<void>((resolve) => {
        releaseSaving = resolve;
      });
      const finishing = new Agent({
        log: finishingLog,
        tools: [],
        onContinuationError(error) {
          throw error;
        },
        provider: {
          model: "fake",
          async complete() {
            requests++;
            if (requests === 1 && outcome === "provider-error") throw providerError;
            return { text: "done", toolCalls: [], stopReason: "end" };
          },
        },
      });
      finishingLog.checkpoint = async () => {
        if (requests === 1 && finishing.activityReceipt?.phase === "finalizing") await saving;
      };
      const original = finishing.prompt("A finishing");
      void original.catch(() => {});
      await vi.waitFor(() => expect(finishing.activityReceipt?.phase).toBe("finalizing"));
      expect(finishing.enqueue("B waiting for idle")).toMatchObject({ paused: true });
      const before = JSON.stringify(finishingLog.events);
      const continued = finishing.continuePending();
      void continued.catch(() => {});
      try {
        expect(finishing.pending).toMatchObject([{ text: "B waiting for idle", paused: true }]);
        expect(JSON.stringify(finishingLog.events)).toBe(before);
        releaseSaving();
        await expect(continued).rejects.toThrow(/finalizing; wait for idle/);
        if (outcome === "idle") expect(await original).toBe("idle");
        else await expect(original).rejects.toBe(providerError);
        expect(requests).toBe(1);
        expect(finishing.pending).toMatchObject([{ text: "B waiting for idle", paused: true }]);
        await finishing.continuePending();
        expect(requests).toBe(2);
        expect(finishing.pending).toEqual([]);
        expect(
          finishingLog.events
            .filter((event) => event.type === "user/message")
            .map((event) => event.text),
        ).toEqual(["A finishing", "B waiting for idle"]);
      } finally {
        releaseSaving();
      }
    }
    let firstRun = true;
    const provider: Provider = {
      model: "fake",
      async complete({ messages: _msgs }, _tools, opts) {
        if (firstRun) {
          firstRun = false;
          await new Promise<void>((resolve) => {
            opts?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return { text: "", toolCalls: [], stopReason: "aborted" };
        }
        return { text: "ok", toolCalls: [], stopReason: "end" };
      },
    };
    let failInitialization = false;
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider,
      tools: [],
      onPendingChange() {
        if (!failInitialization) return;
        failInitialization = false;
        throw new Error("initialization failed");
      },
    });

    const beforePaused = JSON.stringify(log.events);
    expect(agent.enqueue("host paused", { paused: true })).toMatchObject({ paused: true });
    expect(agent.running).toBe(false);
    expect(JSON.stringify(log.events)).toBe(beforePaused);
    expect(agent.pending).toMatchObject([{ text: "host paused", paused: true }]);
    for (const item of agent.pending) agent.removePending(item.id);

    const running = agent.prompt("任务A");
    await tick();
    agent.enqueue("打断期间的留言"); // 排队
    agent.enqueue("移除这条");
    agent.interrupt(); // aborted 返回,队列保留
    await expect(agent.continuePending()).rejects.toThrow("cannot continue pending while stopping");
    agent.enqueue("取消后新到的留言");
    expect(agent.pending.every((p) => p.paused)).toBe(true);
    await running;

    await agent.prompt("任务B");
    expect(log.events.filter((e) => e.type === "user/message").map((e) => e.text)).toEqual([
      "任务A",
      "任务B",
    ]);
    expect(agent.pending.every((p) => p.paused)).toBe(true);
    const [kept, removed, afterStop] = agent.pending;
    if (!kept || !removed) throw new Error("missing queued inputs");
    agent.editPending(kept.id, "修改后的留言");
    agent.removePending(removed.id);
    if (afterStop) agent.removePending(afterStop.id);
    await agent.continuePending();
    await agent.continuePending();
    expect(log.events.filter((e) => e.type === "user/message").map((e) => e.text)).toEqual([
      "任务A",
      "任务B",
      "修改后的留言",
    ]);
    expect(agent.queued).toBe(0);

    const beforeInitializationFailure = JSON.stringify(log.events);
    failInitialization = true;
    await expect(agent.prompt("initialization failure")).rejects.toThrow("initialization failed");
    expect(agent.running).toBe(false);
    expect(JSON.stringify(log.events)).toBe(beforeInitializationFailure);
    await agent.prompt("initialization recovered");

    const primary = new Error("provider unavailable");
    let failureCalls = 0;
    const failureGate = { release: () => {} };
    const failureStarted = new Promise<void>((resolve) => {
      failureGate.release = resolve;
    });
    agent.setProvider({
      model: "fake",
      async complete() {
        if (++failureCalls === 1) {
          await tick();
          throw primary;
        }
        await failureStarted;
        return { text: "ok", toolCalls: [], stopReason: "end" };
      },
    });
    const failed = agent.prompt("失败的任务");
    const oldReceipt = agent.activityReceipt;
    const queued = agent.enqueue("失败前排队的留言");
    expect(queued).toMatchObject({ paused: false });
    expect(queued).not.toHaveProperty("completion");
    const idle = agent.waitForIdle();
    void idle.catch(() => {});
    await expect(failed).rejects.toBe(primary);
    expect(agent.running).toBe(true);
    expect(agent.activityReceipt?.completion).not.toBe(oldReceipt?.completion);
    expect(agent.pending).toEqual([]);
    expect(log.events.at(-1)).toMatchObject({ type: "request", reason: "turn" });
    let settled = false;
    void idle
      .finally(() => {
        settled = true;
      })
      .catch(() => {});
    await tick();
    expect(settled).toBe(false);
    failureGate.release();
    await expect(idle).rejects.toBe(primary);
    expect(agent.running).toBe(false);
    expect(
      log.events.filter(
        (event) => event.type === "user/message" && event.text === "失败前排队的留言",
      ),
    ).toHaveLength(1);
    expect(agent.queued).toBe(0);
    for (const removed of [{ deliverAs: "steer" }, { paused: true }]) {
      const before = log.events.length;
      await expect(agent.prompt("old API", removed as never)).rejects.toThrow(/no longer accepts/);
      expect(log.events).toHaveLength(before);
    }

    // 相同抛出对象仍须按执行来源区分,不能借旧provider错误把宿主或整理错误放行。
    for (const source of ["host-stream", "summary", "checkpoint"] as const) {
      const isolatedLog = newLog();
      const original = new Error("maximum context length exceeded");
      const saving = new Error("final checkpoint failed");
      let calls = 0;
      const reports: unknown[] = [];
      const isolated = new Agent({
        log: isolatedLog,
        tools: [],
        onContinuationError: (error) => reports.push(error),
        ...(source === "host-stream" && {
          onStream() {
            throw original;
          },
        }),
        ...(source === "summary" && {
          compaction: {
            window: 100000,
            trigger: "manual" as const,
            strategy: async () => {
              throw original;
            },
          },
        }),
        provider: {
          model: "fake",
          async complete(_input, _tools, options) {
            calls++;
            await tick();
            options?.onStream?.({ type: "text/delta", delta: "partial" });
            throw original;
          },
        },
      });
      if (source === "checkpoint")
        isolatedLog.checkpoint = async () => {
          if (isolated.activityReceipt?.phase === "finalizing") throw saving;
        };
      const failing = isolated.prompt("A");
      isolated.enqueue("B");
      if (source === "checkpoint") {
        const error = await failing.catch((error: unknown) => error);
        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors).toEqual([original, saving]);
      } else await expect(failing).rejects.toBe(original);
      expect(calls).toBe(1);
      expect(reports).toEqual([]);
      expect(isolated.pending).toMatchObject([{ text: "B", paused: true }]);
      expect(
        isolatedLog.events.some((event) => event.type === "user/message" && event.text === "B"),
      ).toBe(false);
    }

    const beforeCommitLog = newLog();
    const initializationError = new Error("continuation initialization failed");
    const automaticErrors: unknown[] = [];
    let failInitializationOnce = false;
    let automaticRequests = 0;
    let premature: Promise<unknown> | undefined;
    let reportedWhileOwned = false;
    let initializationFailed = false;
    const beforeCommit = new Agent({
      log: beforeCommitLog,
      tools: [],
      onContinuationError(error) {
        reportedWhileOwned = beforeCommit.running;
        automaticErrors.push(error);
      },
      onPendingChange() {
        if (initializationError === automaticErrors[0]) return;
        if (
          initializationFailed &&
          automaticRequests === 1 &&
          beforeCommit.activityReceipt?.phase === "finalizing" &&
          !premature &&
          beforeCommitLog.events.some((event) => event.type === "request/error")
        ) {
          premature = beforeCommit.prompt("premature C");
          void premature.catch(() => {});
        }
        if (failInitializationOnce && beforeCommit.activityReceipt?.phase === "working") {
          failInitializationOnce = false;
          initializationFailed = true;
          throw initializationError;
        }
      },
      provider: {
        model: "fake",
        async complete() {
          automaticRequests++;
          await tick();
          failInitializationOnce = true;
          throw primary;
        },
      },
    });
    const firstFailure = beforeCommit.prompt("A");
    beforeCommit.enqueue("B");
    beforeCommit.enqueue("C");
    const allDone = beforeCommit.waitForIdle();
    void allDone.catch(() => {});
    await expect(firstFailure).rejects.toBe(primary);
    await expect(allDone).rejects.toBe(primary);
    expect(automaticErrors).toEqual([initializationError]);
    expect(reportedWhileOwned).toBe(true);
    await expect(premature).rejects.toThrow(/use enqueue/);
    expect(automaticRequests).toBe(1);
    expect(beforeCommit.pending).toMatchObject([
      { text: "B", paused: true },
      { text: "C", paused: true },
    ]);
    expect(
      beforeCommitLog.events
        .filter((event) => event.type === "user/message")
        .map((event) => event.text),
    ).toEqual(["A"]);

    const inactiveLog = newLog();
    let active = true;
    let inactiveCalls = 0;
    const inactive = new Agent({
      log: inactiveLog,
      tools: [],
      active: () => active,
      onContinuationError(error) {
        throw error;
      },
      onPendingChange() {
        if (inactive.activityReceipt?.phase === "finalizing") active = false;
      },
      provider: {
        model: "fake",
        async complete() {
          if (++inactiveCalls === 1) {
            await tick();
            throw primary;
          }
          return { text: "C", toolCalls: [], stopReason: "end" };
        },
      },
    });
    const inactiveA = inactive.prompt("A");
    inactive.enqueue("B stays paused");
    await expect(inactiveA).rejects.toBe(primary);
    expect(inactive.pending).toMatchObject([{ text: "B stays paused", paused: true }]);
    await inactive.prompt("explicit C");
    expect(inactiveCalls).toBe(2);
    expect(
      inactiveLog.events.some(
        (event) => event.type === "user/message" && event.text === "B stays paused",
      ),
    ).toBe(false);

    for (const stop of ["limit", "aborted"] as const) {
      const stoppedLog = newLog();
      let release = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let first = true;
      const stoppedAgent = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log: stoppedLog,
        tools: [echoTool],
        slots: { termination: maxSteps(1) },
        provider: {
          model: "fake",
          async complete() {
            if (first) {
              first = false;
              await gate;
              return stop === "limit"
                ? {
                    text: "",
                    toolCalls: [{ id: "c1", name: "echo", args: { text: "x" } }],
                    stopReason: "tool",
                  }
                : { text: "", toolCalls: [], stopReason: "aborted" };
            }
            return { text: "ok", toolCalls: [], stopReason: "end" };
          },
        },
      });
      const stopped = stoppedAgent.prompt("first task");
      await tick();
      const followUp = stoppedAgent.enqueue("unfinished follow-up", { deliverAs: "followUp" });
      release();
      expect(await stopped).toEqual(
        stop === "limit" ? { stopped: "step limit 1 reached" } : "aborted",
      );
      await followUp;
      expect(stoppedAgent.pending).toMatchObject([{ text: "unfinished follow-up", paused: true }]);
      await stoppedAgent.prompt("new question");
      const texts = () =>
        stoppedLog.events.filter((e) => e.type === "user/message").map((e) => e.text);
      expect(texts()).toEqual(["first task", "new question"]);
      await stoppedAgent.continuePending();
      await stoppedAgent.continuePending();
      expect(texts()).toEqual(["first task", "new question", "unfinished follow-up"]);
      expect(stoppedAgent.queued).toBe(0);
      expect(stoppedLog.events.some((e) => e.type === "session/interrupt")).toBe(false);
    }
  });
});

import { join } from "node:path";
import { immediate as tick } from "./helpers/async.js";
