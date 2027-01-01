// 上下文组装:composeContext 的来历与省略、三家 wireMap、组装槽记 body、检视器组装视图。
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { RequestInspector } from "../cli/inspector.js";
import { compositionLines, compositionRows } from "../cli/inspector-composition.js";
import { eventSummary, eventViewLines, modelSees } from "../cli/inspector-events.js";
import { type CompactionStrategy, legalizeCut } from "../src/compaction.js";
import { estimateInput, estimateTokens, eventTokens } from "../src/context.js";
import { changeContext, contextView } from "../src/context-edit.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { describeRequestBody, runTurn } from "../src/loop.js";
import {
  compactionState,
  composeContext,
  deriveMessages,
  omittedEvents,
  prepareToolReplay,
  projectionRevisions,
  requestInput,
  requestMessages,
  toolReplayEvidence,
} from "../src/messages.js";
import type { AssistantTurn, NativeWindow, Provider } from "../src/provider.js";
import { anthropic } from "../src/providers/anthropic.js";
import { openaiCompat } from "../src/providers/openai-chat.js";
import { openaiResponses } from "../src/providers/openai-responses.js";
import { pendingUserShells, recordUnresolvedCalls } from "../src/recovery.js";
import { directoryAt, recordSessionDirectory } from "../src/session-directory.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi } from "./helpers/virtual-terminal.js";

function sample(): AgentEvent[] {
  return [
    { type: "session/start", at: "", model: "m", system: "S" },
    { type: "user/message", at: "", text: "u1" },
    {
      type: "assistant/message",
      at: "",
      text: "",
      toolCalls: [
        { id: "a", name: "r", args: {} },
        { id: "b", name: "r", args: {} },
      ],
      stopReason: "tool",
      opaque: { kind: "anthropic-thinking", model: "m", blocks: [] },
    },
    { type: "tool/result", at: "", callId: "a", name: "r", content: "RA", isError: false },
    { type: "tool/result", at: "", callId: "b", name: "r", content: "RB", isError: false },
    { type: "assistant/message", at: "", text: "a1", toolCalls: [], stopReason: "end" },
    { type: "user/message", at: "", text: "u2" },
    { type: "assistant/message", at: "", text: "a2", toolCalls: [], stopReason: "end" },
    { type: "user/message", at: "", text: "u3" },
  ];
}

describe("composeContext", () => {
  it("原生窗口完整保存并替换旧历史,新尾部与历史请求按原边界重建", async () => {
    const temp = testDirectory("native-composition-");
    const file = join(temp, "session.jsonl");
    const log = new EventLog(file);
    let copied: EventLog | undefined;
    try {
      for (const event of sample().slice(0, 6)) log.append(event);
      recordSessionDirectory(log, "/project/A");
      const oldDirectory = log.events.length - 1;
      const before = composeContext(log.events);
      const oldRequest = log.append({
        type: "request",
        at: "",
        model: "m",
        messages: before.messages.length,
        tools: [],
        estimatedTokens: 100,
        reason: "turn",
      });
      const retained = {
        type: "message",
        role: "user",
        content: "Retained by the provider.",
        future: { version: 1, values: ["中", { opaque: true }] },
      };
      const window: NativeWindow = {
        protocol: "openai-responses",
        provider: "fixture",
        endpoint: "fixture-endpoint",
        model: "m",
        output: [retained, { type: "compaction", encrypted_content: "E".repeat(70 * 1024) }],
      };
      const nativePosition = log.append({
        type: "compaction",
        at: "",
        native: window,
        coversFrom: 1,
        coversUpTo: log.events.length,
        tokensBefore: 100,
      });
      const native = composeContext(log.events).native;
      if (!native) throw new Error("Expected an active native window");
      retained.future.version = 9;
      expect(native.output[0]?.future).toEqual({
        version: 1,
        values: ["中", { opaque: true }],
      });
      expect(composeContext(log.events).messages).toEqual([{ role: "system", content: "S" }]);
      expect(omittedEvents(log.events)).toContainEqual({
        event: oldDirectory,
        reason: "covered",
      });
      expect(requestInput(log.events, oldRequest)).toEqual({ messages: before.messages });

      const user = log.append({ type: "user/message", at: "", text: "New task." });
      recordSessionDirectory(log, "/project/B");
      changeContext(log, { type: "edit", target: user, value: "Revised new task." });
      const current = composeContext(log.events);
      expect(current.messages.map((message) => message.content)).toEqual([
        "S",
        "Revised new task.",
        directoryAt(log.events)?.environment,
      ]);
      const prepared = prepareToolReplay(log.events, () => [
        current.messages[0] as (typeof current.messages)[number],
        { role: "user", content: "Assembled tail." },
      ]);
      expect(prepared.native).toEqual(native);
      expect(prepared.messages.map((message) => message.content)).toEqual(["S", "Assembled tail."]);

      const requestBase = {
        type: "request" as const,
        at: "",
        model: "m",
        messages: 2,
        tools: [],
        estimatedTokens: null,
      };
      const customRequest = log.append({
        ...requestBase,
        reason: "turn",
        body: { prefixEvents: 0, tail: prepared.messages },
      });
      expect(requestInput(log.events, customRequest)).toEqual({
        messages: prepared.messages,
        native,
      });
      const compactRequest = log.append({
        ...requestBase,
        reason: "compaction",
        operation: "compact",
      });
      const compactInput = requestInput(log.events, compactRequest);
      expect(compactInput).toEqual({ messages: current.messages, native });
      const textRequest = log.append({
        ...requestBase,
        reason: "compaction",
        body: { prefixEvents: 0, tail: [{ role: "user", content: "Summarize these messages." }] },
      });
      expect(requestInput(log.events, textRequest)).toEqual({
        messages: [{ role: "user", content: "Summarize these messages." }],
      });
      expect(contextView(log.events, 1).actions).not.toContain("edit");
      expect(contextView(log.events, 1).restrictions.rewind).toContain("compacted history");
      changeContext(log, { type: "set-system", target: 0, value: "Current system." });
      changeContext(log, { type: "drop", target: user });
      expect(composeContext(log.events).messages.map((message) => message.content)).toEqual([
        "Current system.",
        directoryAt(log.events)?.environment,
      ]);
      expect(composeContext(log.events).native).toEqual(native);
      expect(requestInput(log.events, compactRequest)).toEqual(compactInput);
      expect(requestInput(log.events, oldRequest)).toEqual({ messages: before.messages });

      await log.checkpoint();
      log.recording?.dispose();
      const restored = EventLog.load(file);
      expect(restored.events).toEqual(log.events);
      expect(composeContext(restored.events)).toEqual(composeContext(log.events));
      expect(requestInput(restored.events, compactRequest)).toEqual(compactInput);
      copied = EventLog.create(restored.events.slice(0, compactRequest + 1), {
        filePath: join(temp, "copy.jsonl"),
      });
      await copied.checkpoint();
      expect(requestInput(copied.events, compactRequest)).toEqual(compactInput);

      const replacementBoundary = restored.events.length;
      restored.append({
        type: "compaction",
        at: "",
        summary: "A later text replacement.",
        coversFrom: 1,
        coversUpTo: replacementBoundary,
      });
      expect(compactionState(restored.events).native).toBeUndefined();
      expect(composeContext(restored.events).messages[1]?.content).toContain(
        "A later text replacement.",
      );
      restored.append({
        type: "compaction",
        at: "",
        native,
        coversFrom: 1,
        coversUpTo: replacementBoundary,
      });
      expect(compactionState(restored.events).summary).toBeUndefined();
      expect(composeContext(restored.events).native).toEqual(native);

      // 原请求按自己的物理边界和原tail重建,后来选路不改写已发送输入。
      const customInput = requestInput(restored.events, customRequest);
      restored.append({ type: "context/select", at: "", target: 1 });
      changeContext(restored, { type: "set-system", target: 0, value: "Sibling system" });
      const sibling = restored.append({ type: "user/message", at: "", text: "Sibling task" });
      const tail = [{ role: "user" as const, content: "Actual assembled sibling tail" }];
      const siblingRequest = restored.append({
        ...requestBase,
        reason: "turn",
        body: { prefixEvents: 2, tail },
      });
      const siblingInput = {
        messages: [...before.messages.slice(0, 2), ...tail],
      };
      expect(requestInput(restored.events, siblingRequest)).toEqual(siblingInput);
      expect(composeContext(restored.events).native).toBeUndefined();
      changeContext(restored, { type: "edit", target: sibling, value: "Later sibling revision" });
      restored.append({ type: "context/select", at: "", target: nativePosition });
      expect(composeContext(restored.events).native).toEqual(native);
      expect(composeContext(restored.events).messages[0]?.content).toBe("S");
      expect(
        composeContext(restored.events).messages.some((message) =>
          contentText(message.content).includes("Sibling"),
        ),
      ).toBe(false);
      expect(requestInput(restored.events, siblingRequest)).toEqual(siblingInput);
      expect(requestInput(restored.events, customRequest)).toEqual(customInput);
      expect(requestInput(restored.events, oldRequest)).toEqual({ messages: before.messages });
    } finally {
      copied?.recording?.dispose();
      log.recording?.dispose();
      rmSync(temp, { recursive: true, force: true });
    }
  });
  it("目录追加保留历史前缀与请求边界,当前执行根不被摘要、编辑或排除隐藏", () => {
    const log = new EventLog();
    for (const event of sample().slice(0, 6)) log.append(event);
    const original = deriveMessages(log.events);
    const oldRequest = log.events.length;
    log.append({
      type: "request",
      at: "",
      model: "m",
      messages: original.length,
      tools: [],
      estimatedTokens: 1,
      reason: "turn",
    });
    expect(directoryAt(log.events)).toBeUndefined();
    recordSessionDirectory(log, "/project/A");
    const firstIndex = log.events.length - 1;
    const first = directoryAt(log.events);
    recordSessionDirectory(log, "/project/A");
    expect(log.events).toHaveLength(firstIndex + 1);
    expect(directoryAt(log.events, oldRequest)).toBeUndefined();
    log.append({ type: "user/message", at: "", text: "Continue after moving the project." });
    recordSessionDirectory(log, "/project/D");
    const currentIndex = log.events.length - 1;
    const current = directoryAt(log.events);
    if (!first || !current) throw new Error("Expected recorded directories");
    // 首次绑定没有更早的目录消息可作废;只有换目录后才这样告诉模型。
    expect(first.environment).not.toContain("Earlier directory descriptions");
    expect(current.environment).toContain("Earlier directory descriptions are historical");
    expect(directoryAt(log.events, firstIndex + 1)).toBe(first);
    const moved = composeContext(log.events);
    expect(moved.messages.slice(0, original.length)).toEqual(original);
    expect(moved.messages[2]).toBe(original[2]);
    expect(moved.messages[2]).toHaveProperty("opaque");
    expect(moved.messages.slice(original.length).map((message) => message.content)).toEqual([
      first.environment,
      "Continue after moving the project.",
      current.environment,
    ]);
    expect(moved.messages.every((message) => !message.edited && !message.prefixChanged)).toBe(true);
    expect(requestMessages(log.events, oldRequest)).toEqual(original);

    for (const target of [firstIndex, currentIndex]) {
      log.append({ type: "context/drop", at: "", target });
      log.append({ type: "context/edit", at: "", target, field: "content", value: "wrong root" });
    }
    expect(composeContext(log.events)).toEqual(moved);
    expect(contextView(log.events, currentIndex).fields[0]).toMatchObject({
      current: current.environment,
      readOnlyReason: expect.stringContaining("/session directory"),
    });
    log.append({
      type: "compaction",
      at: "",
      summary: "Earlier work in the previous project location.",
      coversFrom: 1,
      coversUpTo: log.events.length,
    });
    const compacted = composeContext(log.events);
    expect(compacted.messages.map((message) => message.content)).toEqual([
      "S",
      expect.stringContaining("Earlier work in the previous project location."),
      current.environment,
    ]);
    expect(omittedEvents(log.events)).toContainEqual({ event: firstIndex, reason: "covered" });
    expect(omittedEvents(log.events)).not.toContainEqual({
      event: currentIndex,
      reason: "covered",
    });
    expect(requestMessages(log.events, oldRequest)).toEqual(original);
    expect(modelSees(log.events, firstIndex).text).toBe("covered");
    expect(modelSees(log.events, currentIndex).text).toBe("not sent yet");
    expect(eventTokens(current)).toBe(estimateTokens(current.environment));
    expect(eventSummary(log.events, currentIndex).text).toContain("/project/D");
    expect(eventViewLines(log.events, currentIndex).map(stripAnsi).join("\n")).toContain(
      "/project/D",
    );
    const { rows } = compositionRows(log.events);
    const directoryRow = rows.find((row) => row.event === currentIndex);
    if (!directoryRow) throw new Error("Expected current directory in composition");
    expect(compositionLines(log.events, directoryRow).map(stripAnsi).join("\n")).toContain(
      "session/directory",
    );
    expect(
      contextView(log.events, { message: directoryRow.i - 1 }).actions.filter((action) =>
        ["edit", "drop", "restore"].includes(action),
      ),
    ).toEqual([]);
    const compactedRequest = log.events.length;
    log.append({
      type: "request",
      at: "",
      model: "m",
      messages: compacted.messages.length,
      tools: [],
      estimatedTokens: 1,
      reason: "turn",
    });
    log.append({
      type: "assistant/message",
      at: "",
      text: "Continued in the current project directory.",
      toolCalls: [],
      stopReason: "end",
      opaque: { kind: "anthropic-thinking", model: "m", blocks: [] },
    });
    const beforeRebind = deriveMessages(log.events);
    const retainedAssistant = beforeRebind.at(-1);
    recordSessionDirectory(log, "/project/E");
    const rebound = deriveMessages(log.events);
    expect(rebound.slice(0, beforeRebind.length)).toEqual(beforeRebind);
    expect(rebound[beforeRebind.length - 1]).toBe(retainedAssistant);
    expect(rebound[beforeRebind.length - 1]).toHaveProperty("opaque");
    expect(rebound.at(-1)?.content).toBe(directoryAt(log.events)?.environment);
    expect(modelSees(log.events, currentIndex).text).toBe("sent");
    expect(requestMessages(log.events, compactedRequest)).toEqual(compacted.messages);
    log.append({
      type: "compaction",
      at: "",
      summary: "Continued work after another directory change.",
      coversFrom: 1,
      coversUpTo: log.events.length,
    });
    expect(
      deriveMessages(log.events).some((message) => message.content === current.environment),
    ).toBe(false);
    expect(modelSees(log.events, currentIndex).text).toBe("covered");
    expect(requestMessages(log.events, compactedRequest)).toEqual(compacted.messages);
  });
  it("恢复缺失工具结果:记录未知且不重跑,投影保留合法调用配对与来源,旧请求不被改写", () => {
    const log = new EventLog();
    for (const e of sample().slice(0, 4)) log.append(e); // a 有结果,b 没有。
    const before = composeContext(log.events);
    recordUnresolvedCalls(log);
    recordUnresolvedCalls(log);
    expect(log.events.filter((e) => e.type === "tool/unresolved")).toHaveLength(1);
    const shell = new EventLog();
    for (const excluded of [false, true])
      shell.append({
        type: "ext/event",
        at: "",
        source: "shell",
        kind: "start",
        payload: {
          id: String(excluded),
          command: `echo ${excluded}`,
          cwd: "/project",
          excludeFromContext: excluded,
        },
      });
    recordUnresolvedCalls(shell, "exit");
    expect(shell.events.filter((e) => e.type === "user/shell")).toHaveLength(0);
    recordUnresolvedCalls(shell);
    recordUnresolvedCalls(shell);
    expect(shell.events.filter((e) => e.type === "user/shell")).toHaveLength(2);
    expect(deriveMessages(shell.events)).toHaveLength(1);
    expect(deriveMessages(shell.events)[0]?.content).toContain("execution outcome is unknown");
    expect(legalizeCut(shell.events, 2)).toBe(2);
    expect(composeContext(log.events, 4)).toEqual(before);
    log.append({ type: "user/message", at: "", text: "Check the actual state and continue." });
    const recovered = composeContext(log.events);
    expect(recovered.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "tool",
      "user",
    ]);
    expect(recovered.messages[4]).toMatchObject({ role: "tool", callId: "b", isError: true });
    expect(contentText(recovered.messages[4]?.content ?? "")).toContain(
      "execution outcome is unknown",
    );
    expect(recovered.provenance[4]).toEqual({ event: 4, stages: ["unknown-result"] });
    changeContext(log, {
      type: "edit",
      target: 4,
      value: "Verified separately by the user.",
    });
    expect(contentText(composeContext(log.events).messages[4]?.content ?? "")).toBe(
      "Verified separately by the user.",
    );
    const effect = changeContext(log, { type: "drop", target: 2 });
    expect(effect.removed.filter((item) => item.message.role === "tool")).toHaveLength(2);
    expect(composeContext(log.events).messages.some((m) => m.role === "tool")).toBe(false);
    const late = new EventLog();
    for (const e of sample().slice(0, 4)) late.append(e);
    recordUnresolvedCalls(late);
    late.append({
      type: "tool/result",
      at: "",
      callId: "b",
      name: "r",
      content: "actual late result",
      isError: false,
    });
    expect(
      composeContext(late.events).messages.filter((m) => m.role === "tool" && m.callId === "b"),
    ).toEqual([
      {
        role: "tool",
        callId: "b",
        name: "r",
        content: textResult("actual late result").content,
        isError: false,
      },
    ]);
    const remote = new EventLog();
    for (const e of sample().slice(0, 4)) remote.append(e);
    remote.append({
      type: "tool/result",
      at: "",
      callId: "b",
      name: "r",
      content: "Remote outcome unknown.",
      isError: true,
      outcome: "unknown",
    });
    const remoteBefore = composeContext(remote.events);
    recordUnresolvedCalls(remote);
    expect(remote.events).toHaveLength(5);
    expect(composeContext(remote.events)).toEqual(remoteBefore);
    expect(remoteBefore.messages.filter((m) => m.role === "tool" && m.callId === "b")).toHaveLength(
      1,
    );
    expect(remoteBefore.provenance.at(-1)).toEqual({ event: 4, stages: ["unknown-result"] });
    const executedOnly = new EventLog();
    for (const e of sample().slice(0, 4)) executedOnly.append(e);
    executedOnly.append({
      type: "tool/executed",
      at: "",
      callEvent: 2,
      callId: "b",
      name: "r",
      content: "Execution content must not replace the missing model result.",
      isError: false,
      durationMs: 1,
    });
    recordUnresolvedCalls(executedOnly);
    const pending = deriveMessages(executedOnly.events).filter(
      (message) => message.role === "tool" && message.callId === "b",
    );
    expect(pending).toHaveLength(1);
    expect(contentText(pending[0]?.content ?? "")).toContain("An execution result was recorded");
    expect(contentText(pending[0]?.content ?? "")).toContain("no final result for the model");
    expect(contentText(pending[0]?.content ?? "")).not.toContain(
      "Execution content must not replace",
    );

    const branchedShell = new EventLog();
    branchedShell.append({ type: "session/start", at: "", model: "m", system: "S" });
    branchedShell.append({ type: "user/message", at: "", text: "ROOT" });
    branchedShell.append({
      type: "ext/event",
      at: "",
      source: "shell",
      kind: "start",
      payload: {
        id: "shell-1",
        command: "old branch command",
        cwd: "/fixture",
        excludeFromContext: false,
      },
    });
    const currentShell = EventLog.create(branchedShell.events);
    branchedShell.append({ type: "context/select", at: "", target: 1 });
    const beforeRecovery = branchedShell.events;
    expect([...pendingUserShells(branchedShell.events).keys()]).toEqual(["shell-1"]);
    recordUnresolvedCalls(branchedShell);
    expect(branchedShell.events).toBe(beforeRecovery);
    expect(deriveMessages(branchedShell.events).map((message) => message.content)).toEqual([
      "S",
      "ROOT",
    ]);
    recordUnresolvedCalls(currentShell);
    expect(pendingUserShells(currentShell.events).size).toBe(0);
    expect(currentShell.events.at(-1)).toMatchObject({ type: "user/shell", outcome: "unknown" });
    const recoveredShell = currentShell.events;
    recordUnresolvedCalls(currentShell);
    expect(currentShell.events).toBe(recoveredShell);
  });
  it("丢弃旧调用时保留后续轮次复用同一 ID 的工具结果", () => {
    const events: AgentEvent[] = [
      { type: "session/start", at: "", model: "m", system: "S" },
      { type: "user/message", at: "", text: "first" },
      {
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [{ id: "reused", name: "r", args: {} }],
        stopReason: "tool",
      },
      { type: "tool/result", at: "", callId: "reused", name: "r", content: "old", isError: false },
      { type: "user/message", at: "", text: "second" },
      {
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [{ id: "reused", name: "r", args: {} }],
        stopReason: "tool",
      },
      { type: "tool/result", at: "", callId: "reused", name: "r", content: "new", isError: false },
      {
        type: "tool/result",
        at: "",
        callEvent: 2,
        callId: "reused",
        name: "r",
        content: "late old result",
        isError: false,
      },
    ];
    const log = new EventLog();
    for (const event of events) log.append(event);
    const preview = contextView(log.events, 2).effects.drop;
    const effect = changeContext(log, { type: "drop", target: 2 });
    expect(effect).toEqual(preview);
    expect(effect.removed.map((item) => item.event)).toEqual([2, 3, 7]);
    const comp = composeContext(log.events);
    expect(
      comp.messages.filter((m) => m.role === "tool").map((m) => contentText(m.content)),
    ).toEqual(["new"]);
    expect(omittedEvents(log.events)).toContainEqual({ event: 3, reason: "dropped" });
    expect(omittedEvents(log.events)).toContainEqual({ event: 7, reason: "dropped" });
    expect(omittedEvents(log.events)).not.toContainEqual({ event: 6, reason: "dropped" });
  });
  it("每条消息带来源事件与阶段;摘要、清除、编辑、丢弃各有名字;省略列出原因;deriveMessages 只是它的一列", () => {
    const events: AgentEvent[] = [
      ...sample(),
      { type: "compaction", at: "", summary: "SUM", coversFrom: 2, coversUpTo: 6, cleared: [] },
      { type: "context/edit", at: "", target: 6, field: "content", value: "u2 edited" },
      { type: "context/drop", at: "", target: 7 },
    ];
    const comp = composeContext(events);
    expect(comp.messages).toEqual(deriveMessages(events));
    const tags = comp.provenance.map((p) => `${p.event}:${p.stages.join("+")}`);
    // system, u1, summary(compaction event #9), u2(edited), u3;a2 被丢弃,#2-#5 被摘要覆盖
    expect(tags).toEqual(["0:", "1:", "9:summary(covers #2–#5)", "6:edited:content", "8:"]);
    expect(omittedEvents(events)).toEqual([
      { event: 2, reason: "covered" },
      { event: 3, reason: "covered" },
      { event: 4, reason: "covered" },
      { event: 5, reason: "covered" },
      { event: 7, reason: "dropped" },
    ]);
  });

  it("清除与改过的助手消息标 cleared / opaque-dropped", () => {
    const events: AgentEvent[] = [
      ...sample(),
      { type: "compaction", at: "", cleared: [3] },
      { type: "context/edit", at: "", target: 2, field: "text", value: "x" },
    ];
    const comp = composeContext(events);
    const byEvent = new Map(comp.provenance.map((p) => [p.event, p.stages]));
    expect(byEvent.get(3)).toEqual(["cleared"]);
    expect(byEvent.get(2)).toEqual(["edited:text", "opaque-dropped"]);
  });

  it("独立签名限制先约束请求准备,明确省略后改变投影且不改写旧请求或未知来源", () => {
    const log = EventLog.create([
      { type: "session/start", at: "", model: "m", system: "S" },
      { type: "user/message", at: "", text: "Continue the retained work." },
      ...["restricted", "unknown"].map(
        (signature): AgentEvent => ({
          type: "assistant/message",
          at: "",
          text: signature,
          toolCalls: [],
          stopReason: "end",
          opaque: {
            kind: "anthropic-thinking",
            model: "m",
            blocks: [{ type: "thinking", thinking: "reason", signature }],
          },
        }),
      ),
    ]);
    const original = composeContext(log.events);
    const oldRequest = log.append({
      type: "request",
      at: "",
      model: "m",
      messages: original.messages.length,
      tools: ["legacy"],
      estimatedTokens: 1,
      reason: "turn",
    });
    const historic = JSON.stringify(log.events);
    log.append({ type: "tools/replay", at: "", invalid: [2], omitted: [] });

    // 旧请求可能仍带失效原块;无 body 的快路径也必须把其已知生成者的后代判为脏输入。
    const dirty = EventLog.create(log.events);
    dirty.append({
      type: "tools/snapshot",
      at: "",
      tools: [{ name: "echo", description: "Echo.", parameters: { type: "object" } }],
    });
    const dirtyRequest = dirty.append({
      type: "request",
      at: "",
      model: "m",
      messages: original.messages.length,
      tools: ["echo"],
      estimatedTokens: 1,
      reason: "turn",
    });
    dirty.append({
      type: "assistant/message",
      at: "",
      text: "dirty descendant",
      toolCalls: [],
      stopReason: "end",
      opaque: {
        kind: "anthropic-thinking",
        model: "m",
        blocks: [{ type: "thinking", thinking: "reason", signature: "descendant" }],
      },
    });
    expect(requestMessages(dirty.events, dirtyRequest)).toEqual(original.messages);
    const dirtyPrepared = prepareToolReplay(dirty.events).messages;
    expect(dirtyPrepared[2]).not.toHaveProperty("opaque");
    expect(dirtyPrepared[3]).toEqual(original.messages[3]);
    expect(dirtyPrepared.at(-1)).toMatchObject({ role: "assistant", content: "dirty descendant" });
    expect(dirtyPrepared.at(-1)).not.toHaveProperty("opaque");

    // 来源没有生成请求和工具目录;独立事实也不能把另一个未知来源一并判失效。
    expect(composeContext(log.events)).toEqual(original);
    const prepared = prepareToolReplay(log.events);
    expect(prepared.messages[2]).not.toHaveProperty("opaque");
    expect(prepared.messages[3]).toEqual(original.messages[3]);
    expect(composeContext(log.events)).toEqual(original);
    if (!prepared.replay) throw new Error("Expected a recorded omission decision");
    const omissionBoundary = log.events.length;
    log.append({ type: "tools/replay", at: "", ...prepared.replay });

    const omitted = composeContext(log.events);
    expect(omitted.messages).toEqual(prepared.messages);
    expect(omitted.provenance[2]).toEqual({ event: 2, stages: ["opaque-dropped:tools"] });
    expect(omitted.messages[3]).toEqual(original.messages[3]);
    expect(composeContext(log.events, omissionBoundary)).toEqual(original);
    expect(requestMessages(log.events, oldRequest)).toEqual(original.messages);
    expect(JSON.stringify(log.events.slice(0, oldRequest + 1))).toBe(historic);

    // 自定义正文明确重带原回传物,仍受已经落盘的限制;临时附加消息不进入标准投影。
    const reinjected = prepareToolReplay(log.events, () => [
      ...original.messages,
      { role: "user", content: "Only for this request." },
    ]);
    expect(reinjected.messages[2]).not.toHaveProperty("opaque");
    expect(reinjected.messages[3]).toEqual(original.messages[3]);
    expect(composeContext(log.events)).toEqual(omitted);
  });

  it("签名限制读入口拒绝未来或非助手来源,不能静默误清上下文", () => {
    for (const source of [0, 2]) {
      const events: AgentEvent[] = [
        { type: "user/message", at: "", text: "Keep this request." },
        { type: "tools/replay", at: "", invalid: [source], omitted: [source] },
        {
          type: "assistant/message",
          at: "",
          text: "future answer",
          toolCalls: [],
          stopReason: "end",
          opaque: { kind: "anthropic-thinking", model: "m", blocks: [] },
        },
      ];
      expect(() => prepareToolReplay(events)).toThrow(/Invalid tools\/replay source/);
    }
  });
});

describe("projectionRevisions", () => {
  // 提取路线据此跳过重建。漏登记一类会改动旧消息的事实,坏副本就可能被放行。
  it("修订数相同的两个边界,较早的投影就是较晚投影里来源更早的那些消息", () => {
    const at = "";
    const say = (text: string): AgentEvent => ({ type: "user/message", at, text });
    const answer = (id?: string): AgentEvent => ({
      type: "assistant/message",
      at,
      text: "a",
      toolCalls: id ? [{ id, name: "r", args: {} }] : [],
      stopReason: id ? "tool" : "end",
      opaque: { kind: "anthropic-thinking", blocks: [id ?? "end"] },
    });
    const events: AgentEvent[] = [
      { type: "session/start", at, model: "m", system: "S" },
      say("one"),
      answer("x"),
      { type: "tool/unresolved", at, callEvent: 2, callId: "x", name: "r", content: "unknown" },
      { type: "tool/unresolved", at, callEvent: 2, callId: "x", name: "r", content: "again" },
      answer(),
      // 真实结果迟到:#3、#4 的未知结果撤走。
      {
        type: "tool/result",
        at,
        callEvent: 2,
        callId: "x",
        name: "r",
        content: "R",
        isError: false,
      },
      say("three"),
      answer(),
      { type: "context/edit", at, target: 1, field: "content", value: "ONE" },
      say("four"),
      { type: "context/drop", at, target: 7 },
      say("five"),
      { type: "tools/replay", at, invalid: [5], omitted: [5] },
      say("six"),
      answer(),
      { type: "context/select", at, target: 14 },
      say("seven"),
      { type: "context/branch", at, target: 12, summary: "B", source: { position: 17 } },
      say("eight"),
      // 覆盖起点写在摘要之后:走到 #23 才插入摘要。
      { type: "compaction", at, summary: "Z", coversFrom: 23, coversUpTo: 24, strategy: "x" },
      say("nine"),
      say("ten"),
      say("eleven"),
      say("twelve"),
      { type: "compaction", at, cleared: [6], strategy: "x" },
      say("thirteen"),
    ];
    const revisions = projectionRevisions(events, toolReplayEvidence(events).omittedAt);
    let compared = 0;
    for (let later = 0; later < events.length; later++) {
      const whole = composeContext(events, later);
      for (let earlier = 0; earlier < later; earlier++) {
        if (revisions[earlier] !== revisions[later]) continue;
        const own = whole.provenance.map(({ event }) => event < earlier);
        expect(composeContext(events, earlier), `#${earlier} in #${later}`).toEqual({
          messages: whole.messages.filter((_, index) => own[index]),
          provenance: whole.provenance.filter((_, index) => own[index]),
        });
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(10);
  });
});

describe("wireMap", () => {
  const msgs = deriveMessages(sample());
  it("chat completions 恒等;Anthropic 抽 system 并合并连续工具结果;Responses 抽 instructions", () => {
    expect(
      openaiCompat({ baseUrl: "http://x", apiKey: "k", model: "m" }).wireMap?.({ messages: msgs }),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    // system -1;u1→0;assistant→1;两条工具结果合并成 wire[2];a1→3;u2→4;a2→5;u3→6
    expect(anthropic({ apiKey: "k", model: "m" }).wireMap?.({ messages: msgs })).toEqual([
      -1, 0, 1, 2, 2, 3, 4, 5, 6,
    ]);
    // system -1;u1→0;assistant(两个 function_call)→1;RA→3;RB→4;a1→5;u2→6;a2→7;u3→8
    expect(
      openaiResponses({ apiKey: "k", model: "gpt-5.5" }).wireMap?.({ messages: msgs }),
    ).toEqual([-1, 0, 1, 3, 4, 5, 6, 7, 8]);
  });
});

describe("组装槽", () => {
  it("assemble 增删投影时记录实际粗估,其 usage 不污染标准请求,恒等组装继续用新实测", async () => {
    for (const mode of ["append", "replace"] as const) {
      const log = new EventLog();
      log.append({ type: "session/start", at: "", model: "m", system: "S" });
      log.append({ type: "user/message", at: "", text: "hi" });
      const inputs = [mode === "append" ? 1000 : 10000, mode === "append" ? 11000 : 2, 500, 500];
      let seen: unknown[] = [];
      const provider: Provider = {
        model: "m",
        async complete({ messages }): Promise<AssistantTurn> {
          seen = messages;
          const inputTokens = inputs.shift();
          if (inputTokens === undefined) throw new Error("unexpected provider request");
          return {
            text: "ok",
            toolCalls: [],
            stopReason: "end",
            usage: { inputTokens, outputTokens: 4 },
          };
        },
      };
      let compactions = 0;
      const deps = {
        log,
        provider,
        tools: [],
        compaction: {
          window: 5000,
          reserveTokens: 1000,
          timing: "before-request" as const,
          strategy: async () => {
            compactions++;
            return null;
          },
        },
      };
      await runTurn(deps);
      log.append({ type: "user/message", at: "", text: "next" });
      let assemblies = 0;
      await runTurn({
        ...deps,
        slots: {
          assemble: (events) => {
            assemblies++;
            return mode === "append"
              ? [...deriveMessages(events), { role: "user", content: "r".repeat(40000) }]
              : [
                  { role: "system", content: "S" },
                  { role: "user", content: "tiny" },
                ];
          },
        },
      });
      expect(seen.length).toBe(mode === "append" ? 5 : 2);
      const request = log.events.filter((event) => event.type === "request").at(-1);
      if (!request) throw new Error("Expected recorded request");
      const requestIndex = log.events.indexOf(request);
      expect(request.estimatedTokens).toBe(mode === "append" ? 10004 : 2);
      expect(requestMessages(log.events, requestIndex)).toEqual(seen);
      expect(request?.body).toEqual({
        prefixEvents: mode === "append" ? requestIndex : 1,
        tail: [{ role: "user", content: mode === "append" ? "r".repeat(40000) : "tiny" }],
      });

      log.append({ type: "user/message", at: "", text: "more" });
      await runTurn(deps);
      expect(log.events.filter((event) => event.type === "request").at(-1)).toMatchObject({
        estimatedTokens: 6,
      });
      log.append({ type: "user/message", at: "", text: "same" });
      await runTurn({
        ...deps,
        slots: {
          assemble: (events) => {
            assemblies++;
            return deriveMessages(events);
          },
        },
      });
      const identity = log.events.filter((event) => event.type === "request").at(-1);
      expect(identity?.estimatedTokens).toBe(505);
      expect(identity?.body).toBeUndefined();
      if (!identity) throw new Error("Expected identity request");
      expect(requestMessages(log.events, log.events.indexOf(identity))).toEqual(seen);
      expect(assemblies).toBe(mode === "append" ? 3 : 2);
      expect(compactions).toBe(mode === "append" ? 1 : 0);
    }
    // 收尾是独立的准备边界，动态组装在回答后变大也要触发自动检查。
    const postLog = EventLog.create([
      { type: "session/start", at: "", model: "m", system: "S" },
      { type: "user/message", at: "", text: "hi" },
    ]);
    let postAssemblies = 0;
    let postCompactions = 0;
    await runTurn({
      log: postLog,
      tools: [],
      facts: { date: false },
      compaction: {
        window: 1000,
        reserveTokens: 0,
        strategy: async () => {
          postCompactions++;
          return null;
        },
      },
      slots: {
        assemble: (events) => {
          postAssemblies++;
          const messages = deriveMessages(events);
          return messages.some((message) => message.role === "assistant")
            ? [...messages, { role: "user", content: "r".repeat(8000) }]
            : messages;
        },
      },
      provider: {
        model: "m",
        async complete({ messages }) {
          expect(messages).toHaveLength(2);
          return { text: "ok", toolCalls: [], stopReason: "end" };
        },
      },
    });
    expect(postAssemblies).toBe(2);
    expect(postCompactions).toBe(1);

    // 即使组装回调同步追加正文，本次请求仍重建为它实际收到的固定前缀。
    const log = EventLog.create([
      { type: "session/start", at: "", model: "m", system: "S" },
      { type: "user/message", at: "", text: "Before assembly." },
    ]);
    let assemblies = 0;
    let actual: unknown;
    await runTurn({
      log,
      tools: [],
      facts: { date: false },
      compaction: {
        window: 10000,
        timing: "before-request",
        strategy: async () => {
          throw new Error("Unexpected compaction");
        },
      },
      slots: {
        assemble: (events) => {
          assemblies++;
          log.append({ type: "user/message", at: "", text: "After assembly." });
          return deriveMessages(events);
        },
      },
      provider: {
        model: "m",
        async complete(input) {
          actual = input;
          expect(input.messages.some((message) => message.content === "After assembly.")).toBe(
            false,
          );
          return { text: "ok", toolCalls: [], stopReason: "end" };
        },
      },
    });
    const index = log.events.findIndex((event) => event.type === "request");
    expect(assemblies).toBe(1);
    expect(requestInput(log.events, index)).toEqual(actual);
    expect(
      deriveMessages(log.events).some((message) => message.content === "After assembly."),
    ).toBe(true);

    // 首差异之前有后来的编辑,候选前缀必须验证后回退,不能假设投影随事件单调增长。
    const edited: AgentEvent[] = [
      ...sample(),
      { type: "context/edit", at: "", target: 0, field: "system", value: "new system" },
    ];
    const cleaned = deriveMessages(edited).map((message) => {
      if (message.role !== "assistant") return message;
      const copy = { ...message };
      delete copy.opaque;
      return copy;
    });
    const body = describeRequestBody(edited, cleaned);
    expect(body.prefixEvents).toBe(0);
    const request: AgentEvent = {
      type: "request",
      at: "",
      model: "m",
      messages: cleaned.length,
      tools: [],
      estimatedTokens: 1,
      reason: "turn",
      body,
    };
    expect(requestMessages([...edited, request], edited.length)).toEqual(cleaned);
  });

  it("压缩等待后按新正文和工具重建请求,未采用候选也不复用旧输入", async () => {
    for (const applied of [true, false]) {
      const log = EventLog.create([
        { type: "session/start", at: "", model: "m", system: "S" },
        { type: "user/message", at: "", text: "x".repeat(4000) },
      ]);
      const tool = defineTool({
        name: "read",
        description: "Original definition.",
        parameters: Type.Object({}),
        async execute() {
          return textResult("ok");
        },
      });
      let tools = [tool];
      let assemblies = 0;
      let compactions = 0;
      const strategy: CompactionStrategy = async ({ events }) => {
        compactions++;
        expect(
          deriveMessages(events).some((message) =>
            contentText(message.content).startsWith("Assembly "),
          ),
        ).toBe(false);
        await Promise.resolve();
        log.append({ type: "user/message", at: "", text: "Arrived while compacting." });
        tools = [{ ...tool, description: "Refreshed definition." }];
        return applied
          ? { summary: "Earlier work.", coversFrom: 1, coversUpTo: events.length }
          : null;
      };
      let actual: unknown;
      await runTurn({
        log,
        tools: () => tools,
        facts: { date: false },
        compaction: { window: 1000, reserveTokens: 0, timing: "before-request", strategy },
        slots: {
          assemble: (events) => {
            assemblies++;
            return [
              ...deriveMessages(events),
              { role: "user", content: `Assembly ${assemblies}.` },
            ];
          },
        },
        provider: {
          model: "m",
          async complete(input, definitions) {
            actual = input;
            expect(definitions[0]?.description).toBe("Refreshed definition.");
            expect(input.messages.at(-1)?.content).toBe("Assembly 2.");
            expect(
              input.messages.some((message) => message.content === "Arrived while compacting."),
            ).toBe(true);
            const request = log.events.filter((event) => event.type === "request").at(-1);
            expect(request).toMatchObject({
              estimatedTokens: estimateInput(input.messages, definitions),
            });
            return { text: "ok", toolCalls: [], stopReason: "end" };
          },
        },
      });
      expect(compactions).toBe(1);
      expect(assemblies).toBe(2);
      expect(
        requestInput(
          log.events,
          log.events.findIndex((event) => event.type === "request"),
        ),
      ).toEqual(actual);
      expect(
        deriveMessages(log.events).some((message) =>
          contentText(message.content).startsWith("Assembly "),
        ),
      ).toBe(false);
    }
  });
});

describe("检视器组装视图", () => {
  it("行的来源事件、wire 下标与阶段;工作台里 Enter 出动作单再看全文;Tab 从压缩对照进入", () => {
    const events: AgentEvent[] = [
      ...sample(),
      { type: "compaction", at: "", summary: "SUM", coversFrom: 2, coversUpTo: 6 },
    ];
    const provider = anthropic({ apiKey: "k", model: "m" });
    const { rows, omitted } = compositionRows(events, provider);
    expect(rows.map((r) => r.wire)).toEqual([-1, 0, 1, 2, 3, 4]);
    expect(rows[2]?.stages[0]).toContain("summary");
    expect(omitted).toHaveLength(4);
    const detail = compositionLines(events, rows[2] as (typeof rows)[number])
      .map(stripAnsi)
      .join("\n");
    expect(detail).toContain("event #9 compaction");
    expect(detail).toContain("messages[1]");
    expect(detail).toContain("SUM");

    const insp = new RequestInspector({
      events: () => events,
      providerFor: () => provider,
      currentProvider: () => provider,
      tools: () => [],
      rows: () => 30,
      onClose: () => {},
      requestRender: () => {},
    });
    insp.showCompactions();
    insp.handleInput("\t"); // 压缩对照 → 时间线 → 组装
    insp.handleInput("\t");
    const screen = insp.render(120).map(stripAnsi).join("\n");
    expect(screen).toContain("Context · Next request");
    // 摘要行下面折一行被覆盖的消息
    expect(screen).toContain("4 earlier messages · ");
    expect(screen).toContain("→ summary · Enter shows them");
    expect(screen).toContain("not sent yet");
    // Enter 先开动作菜单,第一项"View full message"再 Enter 才进全文
    insp.handleInput("\r");
    expect(insp.currentMode).toBe("actions");
    const menu = insp.render(120).map(stripAnsi).join("\n");
    expect(menu).toContain("1  View full message");
    insp.handleInput("\r");
    expect(insp.currentMode).toBe("message");
    expect(insp.render(120).map(stripAnsi).join("\n")).toContain("message 6 of 6");
    expect(insp.render(120).map(stripAnsi).join("\n")).toContain("messages[4]");
    expect(insp.render(120).map(stripAnsi).join("\n")).toContain("event #8 user/message");
    insp.handleInput("\t");
    insp.handleInput("\x1b");
    expect(insp.currentMode).toBe("composition");
  });
});
