import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BodyBrowser } from "../cli/body-browser.js";
import { resultLines } from "../cli/cards.js";
import { RequestInspector } from "../cli/inspector.js";
import { inputBlocks, receivedBlocks } from "../cli/inspector-bodies.js";
import { collectRequests, eventLines, toolLines, wireLines } from "../cli/inspector-requests.js";
import { readRequestRecording } from "../cli/session-records.js";
import { ReplyMarkdown } from "../cli/tui-render.js";
import { clearToolResults, keepRecentTokens, llmSummarize } from "../src/compaction.js";
import { summaryPrompt } from "../src/compaction-presets.js";
import type { AgentEvent } from "../src/events.js";
import { exchangeRecorder } from "../src/exchange.js";
import { EventLog } from "../src/log.js";
import { describeRequestBody, maxSteps, recordingProvider, runTurn } from "../src/loop.js";
import { deriveMessages, requestMessages } from "../src/messages.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { anthropic } from "../src/providers/anthropic.js";
import { ProviderError } from "../src/providers/errors.js";
import { recordedFetch } from "../src/providers/http.js";
import { openaiCompat } from "../src/providers/openai-chat.js";
import { openaiResponses } from "../src/providers/openai-responses.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { scripted as script } from "./helpers/model.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi } from "./helpers/virtual-terminal.js";

const echo = defineTool({
  name: "echo",
  description: "回显",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});

const scripted = (
  turns: AssistantTurn[],
  hook?: (opts: Parameters<Provider["complete"]>[2]) => void,
) => script(turns, { onCall: (opts) => hook?.(opts) });

function fresh(): EventLog {
  const log = new EventLog();
  log.append({ type: "session/start", at: "t", model: "fake", system: "sys" });
  log.append({ type: "user/message", at: "t", text: "hi" });
  return log;
}

const types = (log: EventLog) => log.events.map((e) => e.type);

describe("请求层记录", () => {
  it("每次请求先落 request 事件:规模、工具、估算、阈值;响应带耗时", async () => {
    const log = fresh();
    await runTurn({
      log,
      provider: scripted(
        [
          {
            text: "",
            toolCalls: [{ id: "c1", name: "echo", args: { text: "a" } }],
            stopReason: "tool",
          },
          { text: "done", toolCalls: [], stopReason: "end" },
        ],
        // 第二次请求流式给出文字:调用方没传 onStream,首段输出时刻照样记下。
        (opts) => {
          if (log.events.filter((e) => e.type === "request").length < 2) return;
          opts?.onStream?.({ type: "attempt/start" });
          opts?.onStream?.({ type: "text/delta", delta: "done" });
        },
      ),
      tools: [{ ...echo, description: "x".repeat(40000) }],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 20000 },
    });
    // 只看相对顺序:每次请求先落 request,再有用量与回复
    const flow = ["request", "request/usage", "assistant/message"];
    expect(types(log).filter((type) => flow.includes(type))).toEqual([...flow, ...flow]);
    const [first, next] = collectRequests(log.events);
    if (!first || !next) throw new Error("应有两次 request");
    const req = first.request;
    expect(req.model).toBe("fake");
    expect(req.messages).toBe(2);
    expect(req.tools).toEqual(["echo"]);
    expect(req.estimatedTokens).toBeGreaterThan(10000);
    expect(req.threshold).toBe(80000);
    expect(req.reason).toBe("turn");
    const second = next.request;
    expect(second.messages).toBe(4);
    const resp = first.response;
    if (!resp) throw new Error("应为 assistant/message");
    expect(typeof resp.latencyMs).toBe("number");
    expect(resp.firstMs).toBeUndefined();
    expect(typeof next.response?.firstMs).toBe("number");
  });

  it("工具结果与准备参数绑定原调用,拒绝与校验失败没有原文附件也不能遗漏", async () => {
    const log = fresh();
    await runTurn({
      log,
      provider: scripted([
        {
          text: "",
          toolCalls: [
            { id: "c1", name: "echo", args: { text: "a" } },
            { id: "c2", name: "nope", args: {} },
            { id: "c3", name: "echo", args: { text: "denied" } },
            { id: "c4", name: "echo", args: {} },
          ],
          stopReason: "tool",
        },
        { text: "done", toolCalls: [], stopReason: "end" },
      ]),
      tools: [echo],
      slots: {
        beforeToolCall: ({ args }) => ({
          args: { text: `prepared ${(args as { text: string }).text}` },
        }),
        approve: async (call) =>
          call.id === "c3" ? { allowed: false, reason: "Run tests first" } : true,
      },
    });
    const results = log.events.filter((e) => e.type === "tool/result");
    expect(results[0] && "durationMs" in results[0] && typeof results[0].durationMs).toBe("number");
    expect(results[1] && "durationMs" in results[1]).toBe(false);
    expect(results).toHaveLength(4);
    expect(contentText(results[2]?.content ?? "")).toBe(
      "The user denied this call: Run tests first",
    );
    expect(results[3]?.isError).toBe(true);
    const records = collectRequests(log.events);
    const first = records[0];
    if (!first) throw new Error("missing request");
    const inputs = receivedBlocks(first);
    const executed = inputs.filter((block) => block.id.startsWith("execution-"));
    expect(executed.map((block) => block.lines().join("\n"))).toEqual(["echo:prepared a"]);
    expect(executed[0]?.title).toContain("success");
    expect(inputs.some((block) => block.id.startsWith("pending-"))).toBe(false);
    expect(inputs.find((block) => block.id === "call-c3")?.meta).toContain(
      "No execution fact recorded",
    );
    expect(
      inputs
        .filter((block) => block.id.startsWith("prepared-"))
        .map((block) => block.lines().join("\n")),
    ).toEqual([
      JSON.stringify({ text: "prepared a" }, null, 2),
      JSON.stringify({ text: "prepared denied" }, null, 2),
    ]);
    expect(
      inputs
        .find((block) => block.id === "call-c1")
        ?.lines()
        .join("\n"),
    ).toBe(JSON.stringify({ text: "a" }, null, 2));
    expect(inputs.find((block) => block.id === "prepared-c3")?.meta).toContain(
      "execution not implied",
    );
    expect(inputs.find((block) => block.id === "call-c4")?.meta).toContain(
      "No preparation fact recorded",
    );
    const displayed = receivedBlocks(first).filter((block) => block.id.startsWith("model-"));
    expect(displayed.map((block) => block.lines().join("\n"))).toEqual(
      results.map((result) => contentText(result.content)),
    );
    expect(displayed.map((block) => block.meta)).toEqual([
      expect.stringContaining("c1 · success"),
      expect.stringContaining("c2 · error"),
      expect.stringContaining("c3 · error"),
      expect.stringContaining("c4 · error"),
    ]);
    expect(records[1]?.results).toEqual([]);
    const captured = receivedBlocks(first, {
      bodies: [],
      outputs: [
        {
          callId: "c1",
          name: "echo",
          original: "full output",
          state: "result recorded",
          source: "original output",
        },
      ],
      error: "Original attachment unavailable",
    });
    expect(captured.filter((block) => block.id.startsWith("model-"))).toHaveLength(4);
    expect(captured.filter((block) => block.id.startsWith("original-"))).toHaveLength(1);
    expect(captured.findIndex((block) => block.id === "original-c1") + 1).toBe(
      captured.findIndex((block) => block.id === "model-c1"),
    );
    expect(
      captured
        .filter((block) => /^(call|execution|original|model)-/.test(block.id))
        .map((block) => block.id),
    ).toEqual([
      "call-c1",
      "execution-c1",
      "original-c1",
      "model-c1",
      "call-c2",
      "model-c2",
      "call-c3",
      "model-c3",
      "call-c4",
      "model-c4",
    ]);
    expect(captured[0]?.title).toBe("Recording unavailable or damaged");
    // 分组只用于显示。同一文件的两次调用不能合并,折叠也不能删改完整参数。
    if (!first.response) throw new Error("Expected a recorded response");
    const path = "/project/alpha/settings.json";
    const grouped = receivedBlocks({
      ...first,
      response: {
        ...first.response,
        toolCalls: ["c1", "c2"].map((id) => ({ id, name: "read", args: { path } })),
      },
      results: first.results.slice(0, 2),
    });
    const argumentsBlocks = grouped.filter((block) => block.id.startsWith("call-"));
    expect(argumentsBlocks.map((block) => block.group?.id)).toEqual(["c1", "c2"]);
    expect(argumentsBlocks.map((block) => block.lines().join("\n"))).toEqual([
      JSON.stringify({ path }, null, 2),
      JSON.stringify({ path }, null, 2),
    ]);
    expect(argumentsBlocks.every((block) => !block.preview.includes(path))).toBe(true);
    const groupedBrowser = new BodyBrowser();
    groupedBrowser.set("grouped", grouped);
    const folded = groupedBrowser.render(60);
    expect(folded.context).toContain("alpha/settings.json");
    expect(
      folded.lines.map(stripAnsi).filter((line) => line.trim() === "read · alpha/settings.json"),
    ).toHaveLength(2);
    groupedBrowser.handleInput("\r");
    expect(groupedBrowser.render(60).lines.map(stripAnsi).join("\n")).toContain(path);
    groupedBrowser.handleInput("\x1b[B");
    expect(groupedBrowser.render(60).context).toContain("alpha/settings.json");
    expect(deriveMessages(log.events).filter((message) => message.role === "tool")).toHaveLength(4);
    const partial = receivedBlocks({ ...first, results: first.results.slice(1) });
    expect(partial.find((block) => block.id === "call-c1")?.meta).toContain("result not recorded");
    // 长调用ID不能挤掉当前最重要的缺失说明;不把缺失推断为仍在运行。
    if (!first.response) throw new Error("Expected a recorded response");
    const missing = receivedBlocks({
      ...first,
      response: {
        ...first.response,
        toolCalls: [{ id: `call_${"long".repeat(12)}`, name: "echo", args: { text: "a" } }],
      },
      results: [],
    });
    const browser = new BodyBrowser();
    browser.set("missing", missing);
    const narrow = browser.render(32).lines.map(stripAnsi).join("\n");
    expect(narrow).toContain("result not recorded");
    expect(narrow).not.toContain("running");
    expect(partial.some((block) => block.id === "model-c1")).toBe(false);
    expect(partial.find((block) => block.id === "execution-c1")?.lines()).toEqual([
      "echo:prepared a",
    ]);
    expect(partial.find((block) => block.id === "pending-c1")?.title).toContain("pending");
    // 两阶段状态独立,最终模型值改变不覆盖执行正文或执行状态。
    const changed = receivedBlocks({
      ...first,
      results: first.results.map((result) =>
        result.callId === "c1"
          ? { ...result, content: "Rejected after execution", isError: true }
          : result,
      ),
    });
    expect(changed.find((block) => block.id === "execution-c1")?.title).toContain("success");
    expect(changed.find((block) => block.id === "execution-c1")?.lines()).toEqual([
      "echo:prepared a",
    ]);
    expect(changed.find((block) => block.id === "model-c1")?.title).toContain("error");
    expect(changed.find((block) => block.id === "model-c1")?.lines()).toEqual([
      "Rejected after execution",
    ]);
    // 只有内核事实的日志重开后仍能读原执行值,不能补造最终模型结果。
    const executionIndex = log.events.findIndex((event) => event.type === "tool/executed");
    const nativeFile = join(testDirectory("native-execution-"), "session.jsonl");
    writeFileSync(
      nativeFile,
      `${log.events
        .slice(0, executionIndex + 1)
        .map((event) => JSON.stringify(event))
        .join("\n")}\n`,
    );
    const native = EventLog.load(nativeFile);
    const nativeRequest = collectRequests(native.events)[0];
    if (!nativeRequest) throw new Error("missing native request");
    const nativeBlocks = receivedBlocks(nativeRequest);
    expect(nativeBlocks.find((block) => block.id === "execution-c1")?.lines()).toEqual([
      "echo:prepared a",
    ]);
    expect(nativeBlocks.find((block) => block.id === "pending-c1")?.title).toContain("pending");
    expect(nativeBlocks.some((block) => block.id === "model-c1")).toBe(false);
    expect(deriveMessages(native.events).filter((message) => message.role === "tool")).toEqual([]);
    // 原调用跨过下一请求才完成时,固定引用仍归原请求,不借复用 ID 配对。
    const late: AgentEvent[] = [
      ...native.events.slice(0, executionIndex),
      { ...first.request, at: "later" },
      {
        ...first.response,
        at: "later",
        toolCalls: [{ id: "c1", name: "echo", args: { text: "later" } }],
      },
      native.events[executionIndex] as AgentEvent,
      {
        ...(results[0] as Extract<AgentEvent, { type: "tool/result" }>),
        executionEvent: executionIndex + 2,
      },
    ];
    const lateRequests = collectRequests(late);
    const originalLate = lateRequests[0];
    const nextLate = lateRequests[1];
    if (!originalLate || !nextLate) throw new Error("missing late request");
    expect(
      receivedBlocks(originalLate)
        .find((block) => block.id === "execution-c1")
        ?.lines(),
    ).toEqual(["echo:prepared a"]);
    expect(
      receivedBlocks(originalLate)
        .find((block) => block.id === "model-c1")
        ?.lines(),
    ).toEqual(["echo:prepared a"]);
    expect(receivedBlocks(nextLate).some((block) => /^(execution|model)-/.test(block.id))).toBe(
      false,
    );
    // 未匹配结果不能丢失,且未知状态优先于成功标记。
    const unknown = receivedBlocks({
      ...first,
      results: [
        ...first.results,
        {
          type: "tool/result",
          at: "t",
          callId: "unmatched",
          name: "echo",
          content: "Check external state",
          isError: false,
          outcome: "unknown",
        },
      ],
    });
    const unknownBlock = unknown.find((block) => block.id === "model-unmatched");
    expect(unknownBlock?.title).toContain("outcome unknown");
    expect(unknownBlock?.lines()).toEqual(["Check external state"]);
    // 文件预览来自请求参数,失败与未知不能冒充已修改;展开不改原文或模型输入。
    const control = "\x1b]52;c;dGVzdA==\x07\x1b[2J\x1b[H";
    const calls = [
      {
        id: "edit-ok",
        name: "edit",
        args: {
          path,
          edits: [
            {
              oldText: Array.from({ length: 70 }, (_, i) => `old-${i}`).join("\n"),
              newText: Array.from({ length: 70 }, (_, i) => `new-${i}`).join("\n"),
            },
            { oldText: "old-name", newText: `new-name${control}`, replaceAll: true },
          ],
        },
      },
      { id: "write-failed", name: "write", args: { path, content: "" } },
      {
        id: "edit-unknown",
        name: "edit",
        args: { path, edits: [{ oldText: "a", newText: "b" }] },
      },
      {
        id: "edit-missing",
        name: "edit",
        args: { path, edits: [{ oldText: "x", newText: "y" }] },
      },
      // 历史已经写入的旧参数仍保留原样阅读。
      { id: "edit-legacy", name: "edit", args: { path, oldText: "past", newText: "present" } },
    ];
    const fileRecord = {
      ...first,
      response: { ...first.response, toolCalls: calls },
      results: calls.slice(0, 3).map((call, i) => ({
        type: "tool/result" as const,
        at: "t",
        callId: call.id,
        name: call.name,
        content: i === 1 ? "Permission denied" : "Recorded result",
        isError: i === 1,
        ...(i === 2 && { outcome: "unknown" as const }),
      })),
    };
    const before = JSON.stringify(fileRecord);
    const messagesBefore = JSON.stringify(deriveMessages(log.events));
    const fileBlocks = receivedBlocks(fileRecord);
    const previews = fileBlocks.filter((block) => block.id.startsWith("change-"));
    expect(previews.map((block) => block.title)).toEqual([
      "Requested replacement · success",
      "Submitted file content · error",
      "Requested replacement · outcome unknown",
      "Requested replacement · result not recorded",
      "Requested replacement · result not recorded",
    ]);
    expect(previews[0]?.meta).toContain("Parameter preview · 2 edits · not a full-file diff");
    expect(previews[1]?.meta).toContain("Previous file content not recorded");
    const fullEdit = previews[0]?.lines().map(stripAnsi).join("\n");
    expect(fullEdit).toContain("Parameter preview · not a full-file diff");
    expect(fullEdit).toContain("Edit 1/2 · unique match required");
    expect(fullEdit).toContain("Edit 2/2 · all occurrences requested");
    expect(fullEdit).toContain("+ new-69");
    expect(fullEdit).toContain("+ new-name");
    expect(previews[0]?.lines().join("\n")).not.toContain(control);
    expect(previews[4]?.lines().map(stripAnsi).join("\n")).toContain("+ present");
    expect(previews[1]?.lines().map(stripAnsi)).toEqual(["+ "]);
    const fileBrowser = new BodyBrowser();
    fileBrowser.set("files", fileBlocks);
    fileBrowser.handleInput("\x1b[B");
    fileBrowser.handleInput("\r");
    expect(fileBrowser.render(60).lines.map(stripAnsi).join("\n")).toContain("+ new-69");
    expect(
      fileBlocks
        .find((block) => block.id === "call-edit-ok")
        ?.lines()
        .join("\n"),
    ).toBe(JSON.stringify(calls[0]?.args, null, 2));
    const preparedFiles = receivedBlocks({
      ...fileRecord,
      prepared: [
        {
          type: "tool/arguments",
          at: "t",
          callEvent: first.responseIndex as number,
          callId: "edit-ok",
          name: "edit",
          args: {
            path: "/project/prepared.ts",
            edits: [{ oldText: "old", newText: "prepared replacement" }],
          },
        },
      ],
    });
    const preparedEdit = preparedFiles.find((block) => block.id === "change-edit-ok");
    expect(preparedEdit?.title).toBe("Prepared replacement · success");
    expect(preparedEdit?.lines().map(stripAnsi).join("\n")).toContain("+ prepared replacement");
    expect(
      preparedFiles
        .find((block) => block.id === "call-edit-ok")
        ?.lines()
        .join("\n"),
    ).toBe(JSON.stringify(calls[0]?.args, null, 2));
    expect(JSON.stringify(fileRecord)).toBe(before);
    expect(JSON.stringify(deriveMessages(log.events))).toBe(messagesBefore);

    // 同一 callId 在下一请求复用时,检视器仍按原 assistant 位置找准备值。
    log.append({ type: "user/message", at: "t", text: "next" });
    await runTurn({
      log,
      tools: [echo],
      provider: scripted([
        {
          text: "",
          toolCalls: [{ id: "c1", name: "echo", args: { text: "later" } }],
          stopReason: "tool",
        },
        { text: "done", toolCalls: [], stopReason: "end" },
      ]),
      slots: { beforeToolCall: () => ({ args: { text: "prepared later" } }) },
    });
    const rounds = collectRequests(log.events);
    const original = receivedBlocks(rounds[0] as NonNullable<typeof first>);
    const later = receivedBlocks(rounds[2] as NonNullable<typeof first>);
    expect(
      original
        .find((block) => block.id === "prepared-c1")
        ?.lines()
        .join("\n"),
    ).toBe(JSON.stringify({ text: "prepared a" }, null, 2));
    expect(
      later
        .find((block) => block.id === "prepared-c1")
        ?.lines()
        .join("\n"),
    ).toBe(JSON.stringify({ text: "prepared later" }, null, 2));
    expect(
      later
        .find((block) => block.id === "call-c1")
        ?.lines()
        .join("\n"),
    ).toBe(JSON.stringify({ text: "later" }, null, 2));
    expect(original.find((block) => block.id === "execution-c1")?.lines()).toEqual([
      "echo:prepared a",
    ]);
    expect(later.find((block) => block.id === "execution-c1")?.lines()).toEqual([
      "echo:prepared later",
    ]);

    // 真实附件按 native 文件身份关联;复用 ID 不串正文,bytes 仍能发现损坏。
    const file = join(testDirectory("execution-recording-"), "session.jsonl");
    const recorded = new EventLog(file);
    const outputTool = defineTool({
      ...echo,
      async execute(args, context) {
        context.output?.write(`original ${args.text}`);
        return textResult(await Promise.resolve(`summary ${args.text}`));
      },
    });
    try {
      for (const text of ["first", "second"]) {
        recorded.append({ type: "user/message", at: "t", text });
        await runTurn({
          log: recorded,
          provider: scripted([
            {
              text: "",
              toolCalls: [{ id: "same", name: "echo", args: { text } }],
              stopReason: "tool",
            },
          ]),
          tools: [outputTool],
          slots: { termination: maxSteps(1) },
        });
      }
      await recorded.checkpoint();
      const reloaded = EventLog.load(file);
      const requests = collectRequests(reloaded.events);
      const saved = requests.map((request) =>
        readRequestRecording(file, reloaded.events, request.index),
      );
      expect(saved.map((recording) => recording?.outputs?.[0]?.original)).toEqual([
        "original first",
        "original second",
      ]);
      expect(
        saved.every((recording) => recording?.outputs?.[0]?.state === "model result recorded"),
      ).toBe(true);
      const originalRequest = requests[0];
      const nativeOutput = originalRequest?.executions?.[0]?.event.output;
      if (!originalRequest || !nativeOutput || !recorded.recording)
        throw new Error("missing output");
      // 旧调用跨请求完成,结果和输出来源都沿固定身份读取,不能借给复用 ID 的新调用。
      const nextRequest = requests[1];
      const originalExecution = originalRequest.executions?.[0]?.event;
      const nextOutput = nextRequest?.executions?.[0]?.event.output;
      const originalResult = originalRequest.results[0];
      if (
        !originalRequest.response ||
        !nextRequest?.response ||
        !originalExecution ||
        !nextOutput ||
        !originalResult
      )
        throw new Error("missing late recording evidence");
      const lateRecording: AgentEvent[] = [
        originalRequest.request,
        { ...originalRequest.response, request: 0 },
        {
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "tool/output",
          payload: { callId: "same", output: { file: nativeOutput.file, label: "first output" } },
        },
        nextRequest.request,
        { ...nextRequest.response, request: 3 },
        {
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "tool/output",
          payload: { callId: "same", output: { file: nextOutput.file, label: "second output" } },
        },
        {
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "tool/output-source",
          payload: { callId: "same", file: nativeOutput.file, source: "returned text" },
        },
        { ...originalExecution, callEvent: 1 },
        { ...originalResult, executionEvent: 7 },
      ];
      const originalSaved = readRequestRecording(file, lateRecording, 0);
      const nextSaved = readRequestRecording(file, lateRecording, 3);
      expect(originalSaved?.outputs?.[0]).toMatchObject({
        original: "original first",
        state: "model result recorded",
        source: "returned text",
      });
      expect(nextSaved?.outputs?.[0]).toMatchObject({
        original: "original second",
        state: "unfinished; execution result not recorded",
        source: "original output",
      });
      const wrongScope = reloaded.events.map((event) =>
        event.type === "tool/executed" && event.output?.file === nativeOutput.file
          ? { ...event, callEvent: requests[1]?.responseIndex as number }
          : event,
      );
      expect(
        readRequestRecording(file, wrongScope, originalRequest.index)?.outputs?.[0]?.state,
      ).toContain("execution result not recorded");
      const outputFile = join(recorded.recording.directory, nativeOutput.file);
      writeFileSync(outputFile, "orig");
      const damaged = readRequestRecording(file, reloaded.events, originalRequest.index);
      expect(damaged?.error).toContain("Recording size mismatch");
      const gapEvents = reloaded.events.map((event) =>
        event.type === "tool/executed" && event.output?.file === nativeOutput.file
          ? { ...event, output: { ...event.output, missingFrom: 4 } }
          : event,
      );
      const gap = readRequestRecording(file, gapEvents, originalRequest.index);
      expect(gap?.outputs?.[0]?.original).toBe("orig");
      expect(gap?.error).toContain("bytes from 4 were not captured");
      rmSync(outputFile);
      const missing = readRequestRecording(file, reloaded.events, originalRequest.index);
      const evidence = receivedBlocks(originalRequest, missing);
      expect(missing?.error).toContain("Missing or unreadable recording");
      expect(evidence.find((block) => block.id === "execution-same")?.lines()).toEqual([
        "summary first",
      ]);
    } finally {
      recorded.recording?.dispose();
    }
  });

  it("未配置压缩时 request 不带阈值", async () => {
    const log = fresh();
    await runTurn({
      log,
      provider: scripted([{ text: "ok", toolCalls: [], stopReason: "end" }]),
      tools: [],
    });
    const req = log.events.find((e) => e.type === "request");
    expect(req && "threshold" in req).toBe(false);
  });

  it("provider 的每次重试都记 retry 事件,带状态码", async () => {
    const log = fresh();
    await runTurn({
      log,
      provider: scripted([{ text: "ok", toolCalls: [], stopReason: "end" }], (opts) => {
        opts?.onRetry?.({
          attempt: 1,
          delayMs: 120,
          error: new ProviderError("provider 429: slow down", { status: 429 }),
        });
      }),
      tools: [],
    });
    // 只看相对顺序:重试落在请求与它的用量、回复之间
    const flow = ["request", "retry", "request/usage", "assistant/message"];
    expect(types(log).filter((type) => flow.includes(type))).toEqual(flow);
    const retry = log.events.find((event) => event.type === "retry");
    if (retry?.type !== "retry") throw new Error("应为 retry");
    expect(retry.attempt).toBe(1);
    expect(retry.delayMs).toBe(120);
    expect(retry.status).toBe(429);
    expect(retry.error).toContain("slow down");
  });

  it("请求最终失败记 request/error 后再抛出", async () => {
    const failure = new ProviderError("provider 500: boom", {
      status: 500,
      usage: { inputTokens: 100, outputTokens: 10 },
    });
    let calls = 0;
    const provider: Provider = {
      model: "fake",
      async complete() {
        calls++;
        throw failure;
      },
    };
    for (const reason of ["turn", "compaction"] as const) {
      const log = fresh();
      const result =
        reason === "turn"
          ? runTurn({ log, provider, tools: [] })
          : recordingProvider(log, provider).complete({ messages: deriveMessages(log.events) }, []);
      await expect(result).rejects.toBe(failure);
      expect(types(log)).toEqual([
        "session/start",
        "user/message",
        ...(reason === "turn" ? ["tools/selection", "tools/snapshot"] : []),
        "request",
        "request/usage",
        "request/error",
      ]);
      const [request] = collectRequests(log.events);
      expect(request?.request).toMatchObject({ type: "request", reason });
      const err = request?.error;
      if (err?.type !== "request/error") throw new Error("应为 request/error");
      expect(err.status).toBe(500);
      expect(log.events.find((event) => event.type === "request/usage")).toMatchObject({
        request: request?.index,
        usage: failure.usage,
        model: "fake",
      });
    }
    expect(calls).toBe(2);
  });

  it("这些事件全部只给人看:投影不受影响", async () => {
    const log = fresh();
    await runTurn({
      log,
      provider: scripted([{ text: "ok", toolCalls: [], stopReason: "end" }], (opts) => {
        opts?.onRetry?.({ attempt: 1, delayMs: 1, error: new Error("x") });
      }),
      tools: [],
      slots: { termination: maxSteps(5) },
    });
    const messages = deriveMessages(log.events);
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant"]);
  });

  it("collectRequests 按请求切段:重试归入请求,压缩归入下一请求的 before,失败与溢出重发分开", () => {
    const at = "t";
    const events: AgentEvent[] = [
      { type: "session/start", at, model: "m", system: "s" },
      { type: "user/message", at, text: "u" },
      {
        type: "request",
        at,
        model: "m",
        messages: 2,
        tools: [],
        estimatedTokens: 10,
        reason: "turn",
      },
      { type: "retry", at, attempt: 1, delayMs: 5, error: "429" },
      { type: "assistant/message", at, text: "a", toolCalls: [], stopReason: "end", latencyMs: 3 },
      { type: "user/message", at, text: "u2" },
      {
        type: "request",
        at,
        model: "m",
        messages: 4,
        tools: [],
        estimatedTokens: 99999,
        reason: "turn",
      },
      { type: "request/error", at, error: "context length exceeded", status: 400 },
      { type: "compaction", at, summary: "S", coversFrom: 1, coversUpTo: 5 },
      {
        type: "request",
        at,
        model: "m",
        messages: 3,
        tools: [],
        estimatedTokens: 50,
        reason: "overflow-retry",
      },
      { type: "assistant/message", at, text: "b", toolCalls: [], stopReason: "end" },
    ];
    const recs = collectRequests(events);
    expect(recs.map((r) => r.n)).toEqual([1, 2, 3]);
    const [a, b, c] = recs;
    if (!a || !b || !c) throw new Error("应有三条");
    expect(a.retries).toHaveLength(1);
    expect(a.response?.text).toBe("a");
    expect(b.error?.status).toBe(400);
    expect(b.response).toBeUndefined();
    expect(c.request.reason).toBe("overflow-retry");
    expect(c.before.map((e) => e.type)).toEqual(["compaction"]);
    expect(c.response?.text).toBe("b");
  });
});

describe("策略请求的真实正文与策略名", () => {
  it("describeRequestBody:正常步 tail 为空;摘要请求 = 前缀投影 + 指示消息", () => {
    const log = fresh();
    log.append({ type: "assistant/message", at: "t", text: "a", toolCalls: [], stopReason: "end" });
    const plain = deriveMessages(log.events);
    expect(describeRequestBody(log.events, plain)).toEqual({ prefixEvents: 3, tail: [] });

    const withInstruction = [
      ...deriveMessages(log.events.slice(0, 2)),
      { role: "user" as const, content: "请压缩" },
    ];
    expect(describeRequestBody(log.events, withInstruction)).toEqual({
      prefixEvents: 2,
      tail: [{ role: "user", content: "请压缩" }],
    });

    const standalone = [
      { role: "system" as const, content: "You are a conversation compaction assistant." },
      { role: "user" as const, content: "全文…" },
    ];
    expect(describeRequestBody(log.events, standalone)).toEqual({
      prefixEvents: 0,
      tail: standalone,
    });

    // 独立输入恰好沿用旧system,也不能为省几行正文回扫整段历史。
    const originalSystem = plain[0];
    if (originalSystem?.role !== "system") throw new Error("缺少初始system");
    log.append({ type: "context/edit", at: "t", target: 0, field: "system", value: "New rules" });
    const independent = [originalSystem, { role: "user" as const, content: "Independent task." }];
    const body = describeRequestBody(log.events, independent);
    expect(body).toEqual({ prefixEvents: 0, tail: independent });
    const request = log.append({
      type: "request",
      at: "t",
      model: "fake",
      messages: independent.length,
      tools: [],
      estimatedTokens: 10,
      reason: "compaction",
      body,
    });
    expect(requestMessages(JSON.parse(JSON.stringify(log.events)), request)).toEqual(independent);

    // 未解决调用的合成结果在迟到的结果到达后消失:较早的消息变了却没有改写事实,
    // 前缀坐标仍取最晚的那个可用切点,不停在分叉消息的来源事件上。
    const late = fresh();
    const turn = (text: string, toolCalls: { id: string; name: string; args: object }[]) => {
      const request = late.append({
        type: "request",
        at: "t",
        model: "fake",
        messages: 1,
        tools: ["bash"],
        estimatedTokens: 1,
        reason: "turn",
      });
      return late.append({
        type: "assistant/message",
        at: "t",
        request,
        text,
        toolCalls,
        stopReason: toolCalls.length ? "tool" : "end",
      });
    };
    const callEvent = turn("a1", [{ id: "c1", name: "bash", args: {} }]);
    late.append({
      type: "tool/unresolved",
      at: "t",
      callEvent,
      callId: "c1",
      name: "bash",
      content: "unknown",
    });
    late.append({ type: "user/message", at: "t", text: "again" });
    turn("a2", []);
    const cut = late.events.length;
    late.append({
      type: "tool/result",
      at: "t",
      callId: "c1",
      name: "bash",
      content: "late",
      isError: false,
    });
    const instruction = { role: "user" as const, content: "Summarize." };
    expect(
      describeRequestBody(late.events, [...deriveMessages(late.events.slice(0, cut)), instruction]),
    ).toEqual({ prefixEvents: cut, tail: [instruction] });
  });

  it("recordingProvider 把摘要请求的真实正文记进 request.body;压缩事件带策略名", async () => {
    const log = fresh();
    log.append({
      type: "assistant/message",
      at: "t",
      text: "",
      toolCalls: [{ id: "c1", name: "big", args: {} }],
      stopReason: "tool",
    });
    log.append({
      type: "tool/result",
      at: "t",
      callId: "c1",
      name: "big",
      content: "x".repeat(4000),
      isError: false,
    });
    log.append({
      type: "assistant/message",
      at: "t",
      text: "ok",
      toolCalls: [],
      stopReason: "end",
    });
    const captured: string[] = [];
    const summarizer: Provider = {
      model: "fake",
      async complete({ messages }, _tools, opts) {
        opts?.onRequest?.(JSON.stringify(messages));
        return {
          text: "摘要正文",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 900, outputTokens: 10 },
        };
      },
    };
    const strategy = llmSummarize();
    const payload = await strategy({
      events: log.events,
      window: 100000,
      targetTokens: 50,
      provider: recordingProvider(log, summarizer, { onRequest: (body) => captured.push(body) }),
      preservation: keepRecentTokens(10),
      instructions: "x".repeat(40000),
    });
    expect(payload?.strategy).toBe("llmSummarize(checkpoint, replay)");
    expect(log.recording).toBeUndefined();
    const usage = log.events.find((event) => event.type === "request/usage");
    expect(usage).toEqual({
      type: "request/usage",
      at: expect.any(String),
      request: log.events.findIndex((event) => event.type === "request"),
      model: "fake",
      usage: { inputTokens: 900, outputTokens: 10 },
    });

    const req = log.events.find((e) => e.type === "request");
    if (req?.type !== "request") throw new Error("应记 request");
    expect(req.reason).toBe("compaction");
    expect(req.estimatedTokens).toBeGreaterThan(11000);
    expect(req.maxTokens).toBe(13107);
    const body = req.body;
    if (!body) throw new Error("应记 body");
    expect(body.tail).toHaveLength(1);
    expect(body.tail[0]?.role).toBe("user");
    expect((body.tail[0] as { content: string }).content).toContain(summaryPrompt("checkpoint"));
    expect((body.tail[0] as { content: string }).content).toContain("x".repeat(40000));
    expect(body.prefixEvents).toBeGreaterThan(0);
    for (const stopReason of ["aborted", "length"] as const) {
      const returned = await recordingProvider(
        log,
        scripted([{ text: "partial", toolCalls: [], stopReason }]),
      ).complete({ messages: [] }, []);
      expect(returned.stopReason).toBe(stopReason);
      expect(log.events.at(-1)).toEqual({
        type: "request/usage",
        at: expect.any(String),
        request: log.events.length - 2,
        model: "fake",
        // 打断而没有用量的记录带标记,花费累计不把它当成“正常返回却不报用量”。
        ...(stopReason === "aborted" && { aborted: true }),
      });
    }
    expect(captured).toHaveLength(1);
    expect(JSON.parse(captured[0] ?? "[]").at(-1)).toEqual(body.tail[0]);

    const cleared = await clearToolResults({ keepRecent: 0, clearAtLeast: 1 })({
      events: log.events,
      window: 1,
      targetTokens: 1,
    });
    expect(cleared?.strategy).toBe("clearToolResults(keepRecent=0, clearAtLeast=1)");
  });
});

describe("wire 层与实际发送一致", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("openaiCompat.wire() 与 fetch 收到的正文逐字节相同;onRaw 收到每一行", async () => {
    // 显示确实会清理协议,但原文和三种协议实际发出的消息不能继承显示处理。
    const controls = "中文\t\x1b[31mred\x1b[0m\r\nprogress\rnext\x1b[2J\u009b31m · literal \\u001b";
    const userInput = `user: ${controls}`;
    const assistantInput = `assistant: ${controls}`;
    const toolInput = `tool: ${controls}`;
    let sentBody = "";
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sentBody = String(init.body);
      const sse = [
        'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}',
        "",
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":5,"completion_tokens":1}}',
        "",
        "data: [DONE]",
        "",
      ].join("\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const p = openaiCompat({
      baseUrl: "http://x",
      apiKey: "k",
      model: "m",
      reasoningField: "reasoning_content",
    });
    const events: AgentEvent[] = [
      { type: "session/start", at: "t", model: "m", system: "sys" },
      { type: "user/message", at: "t", text: userInput, images: [testImage] },
      {
        type: "assistant/message",
        at: "t",
        text: assistantInput,
        toolCalls: [{ id: "history-call", name: "echo", args: { text: userInput } }],
        stopReason: "tool",
      },
      {
        type: "tool/result",
        at: "t",
        name: "echo",
        callId: "history-call",
        content: toolInput,
        isError: false,
      },
    ];
    const messages = deriveMessages(events);
    const originalMessages = JSON.stringify(messages);
    const display = new ReplyMarkdown(assistantInput).render(80).join("\n");
    expect(display).not.toContain("\x1b[2J");
    // 扩展的显示变换先于控制字符清理:变换后的正文上屏,它带出的终端控制序列不上屏。
    const linked = new ReplyMarkdown("see TICKET-7", (text) =>
      text.replace("TICKET-7", "TICKET-7 (tracked)\x1b[2J"),
    );
    expect(linked.render(80).join("\n")).toContain("TICKET-7 (tracked)");
    linked.setText("TICKET-7 again");
    const relinked = linked.render(80).join("\n");
    expect(relinked).toContain("TICKET-7 (tracked)");
    expect(relinked).not.toContain("\x1b[2J");
    // Mermaid 代码块画成字符图;流式期间关着时保留源码,结束时打开后重画;放不下的宽度保留源码。
    const diagram = "```mermaid\ngraph LR\n  A[Start] --> B[End]\n```";
    const flow = new ReplyMarkdown(diagram);
    expect(flow.render(80).join("\n")).toContain("graph LR");
    flow.diagrams = true;
    flow.setText(diagram);
    const drawn = flow.render(80).join("\n");
    expect(drawn).toContain("│ Start ├");
    expect(drawn).not.toContain("graph LR");
    expect(flow.render(16).join("\n")).toContain("graph LR");
    resultLines(
      { name: "echo", content: toolInput, isError: false },
      { folded: false, head: 10, view: "all" },
    );
    const inspected = inputBlocks(messages)
      .flatMap((block) => block.lines())
      .join("\n");
    expect(inspected).toContain("\\u009b31m");
    expect(inspected).toContain("\\u000d");
    expect(inspected).not.toContain("\u009b");
    expect(JSON.stringify(messages)).toBe(originalMessages);
    const tools = [{ name: "echo", description: controls, parameters: { type: "object" } }];
    const body = JSON.stringify(p.wire?.({ messages }, tools));
    for (const lines of [
      wireLines(p, { messages }, tools),
      wireLines(p, { messages }, tools, undefined, { bodies: [body], outputs: [] }),
      toolLines(tools),
      toolLines(tools, undefined, { bodies: [body], outputs: [] }),
      eventLines(events, 2),
    ]) {
      expect(lines.join("\n")).toContain("\\u009b31m");
      expect(lines.join("\n")).not.toContain("\u009b");
    }
    // 输入带原生窗口时,协议不兼容要显示缺口,不能重建成只含正文的假请求。
    const native = {
      protocol: "openai-responses" as const,
      provider: "fixture",
      endpoint: "fixture",
      model: "fixture",
      output: [{ type: "compaction", encrypted_content: "opaque" }],
    };
    const rejected = stripAnsi(
      wireLines(p, { messages, native }, tools, undefined, { bodies: [] }).join("\n"),
    );
    expect(rejected).toContain("Cannot reconstruct");
    expect(rejected).toContain("cannot replay");
    expect(rejected).not.toContain("Reconstructed preview");
    const raw: string[] = [];
    const captured: string[] = [];
    const turn = await p.complete({ messages }, tools, {
      onRaw: (l) => raw.push(l),
      onRequest: (body) => captured.push(body),
    });
    expect(turn.text).toBe("hi");
    expect(JSON.parse(sentBody)).toEqual(p.wire?.({ messages }, tools));
    expect(sentBody).toBe(JSON.stringify(p.wire?.({ messages }, tools)));
    expect(JSON.parse(sentBody).messages[1].content[0].text).toBe(userInput);
    expect(JSON.parse(sentBody).messages[2].content).toBe(assistantInput);
    expect(JSON.parse(sentBody).messages[3].content).toBe(toolInput);
    expect(raw).toHaveLength(3);
    expect(raw[2]).toBe("data: [DONE]");
    expect(captured).toEqual([sentBody]);
    // 三个独立适配器都必须在每次重试边界记录实际序列化正文。
    for (const create of [openaiCompat, anthropic, openaiResponses]) {
      const outputKey =
        create === openaiResponses
          ? "max_output_tokens"
          : create === anthropic
            ? "max_tokens"
            : "max_completion_tokens";
      const sent: string[] = [];
      const captures: string[] = [];
      vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
        sent.push(String(init.body));
        if (sent.length === 1) return new Response("retry".repeat(2000), { status: 503 });
        const event = url.endsWith("/responses")
          ? { type: "response.completed", response: { status: "completed" } }
          : url.endsWith("/v1/messages")
            ? {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 0 },
              }
            : { choices: [{ delta: {}, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(event)}\n\n`, { status: 200 });
      });
      const provider = create({
        apiKey: "fixture-auth-token",
        model: "m",
        baseUrl: "http://fixture",
        maxTokens: 2000,
        extraBody: { [outputKey]: 4000, ...(create === openaiCompat && { max_tokens: 6000 }) },
        retry: { maxRetries: 1, sleep: async () => {} },
      });
      const dir = mkdtempSync(join(tmpdir(), "clarook-http-record-"));
      const file = join(dir, "s.jsonl");
      const log = new EventLog(file);
      try {
        log.append({ type: "tools/snapshot", at: "t", tools });
        log.subscribe((event) => {
          if (event.type === "request")
            log.append({
              type: "ext/event",
              at: "t",
              source: "fixture",
              kind: "summary-request-observed",
              payload: {},
            });
        });
        const retries: number[] = [];
        const returned = await recordingProvider(log, provider).complete({ messages }, tools, {
          maxTokens: 321,
          effort: "low",
          onRequest: (body) => captures.push(body),
          onRetry: (info) => retries.push(info.attempt),
        });
        const events = EventLog.load(file).events;
        const [request] = collectRequests(events);
        if (!request) throw new Error("应有 request");
        const saved = readRequestRecording(file, events, request.index);
        expect(events.filter((event) => event.type === "request/usage")).toEqual([
          {
            type: "request/usage",
            at: expect.any(String),
            request: request.index,
            model: "m",
            ...(returned.usage && { usage: returned.usage }),
          },
        ]);
        expect(request.usage).toEqual(events.find((event) => event.type === "request/usage"));

        expect(request.request).toMatchObject({
          type: "request",
          reason: "compaction",
          maxTokens: 321,
          effort: "low",
        });
        expect(events.filter((e) => e.type === "retry")).toEqual([
          expect.objectContaining({ attempt: 1, status: 503 }),
        ]);
        expect(retries).toEqual([1]);
        expect(
          events.some((e) => e.type === "assistant/message" || e.type === "request/error"),
        ).toBe(false);
        expect(saved?.bodies).toEqual(sent);
        const wire = JSON.parse(sent[1] ?? "{}");
        expect(wire[outputKey]).toBe(321);
        if (create === openaiResponses) expect(wire.reasoning.effort).toBe("low");
        else if (create === anthropic) expect(wire.output_config.effort).toBe("low");
        else expect(wire.reasoning_effort).toBe("low");
        if (create === openaiCompat) expect(wire.max_tokens).toBeUndefined();
        const reconstructed = stripAnsi(
          wireLines(provider, { messages }, tools, "low", undefined, [], 321).join("\n"),
        );
        expect(reconstructed).toContain(`"${outputKey}": 321`);
        // 协议结构可以不同,每一条正文的字符必须保持原样,不能用 UI 文本替换。
        for (const text of [userInput, assistantInput, toolInput])
          expect(JSON.stringify(wire)).toContain(JSON.stringify(text));
        expect(JSON.stringify(messages)).toBe(originalMessages);
        if (create === anthropic)
          expect(wire.messages[0].content).toContainEqual(
            expect.objectContaining({
              type: "image",
              source: { type: "base64", media_type: "image/png", data: testImage.data },
            }),
          );
        else if (create === openaiResponses)
          expect(wire.input[0].content).toContainEqual({
            type: "input_image",
            image_url: `data:image/png;base64,${testImage.data}`,
            detail: "auto",
          });
        else
          expect(wire.messages[1].content).toContainEqual({
            type: "image_url",
            image_url: { url: `data:image/png;base64,${testImage.data}` },
          });
        expect(saved?.attempts?.map((a) => [a.status, a.state])).toEqual([
          [503, "complete"],
          [200, "complete"],
        ]);
        expect(saved?.attempts?.[0]?.response).toBe("retry".repeat(2000));
        expect(saved?.attempts?.[1]?.response.endsWith("\n\n")).toBe(true);
        expect(saved?.bodies.join("\n")).not.toContain("fixture-auth-token");
        if (create === openaiCompat) {
          // 真 reader 会把缺附件诊断也放进 bodies;它不能挡住事件里的历史声明。
          const ordinaryFile = join(dir, "ordinary.jsonl");
          const ordinary = new EventLog(ordinaryFile);
          ordinary.append({ type: "session/start", at: "t", model: "m", system: "sys" });
          ordinary.append({ type: "user/message", at: "t", text: "hi" });
          await runTurn({
            log: ordinary,
            provider,
            tools: [echo],
            onRequest: (body) => captures.push(body),
          });
          await ordinary.checkpoint();
          ordinary.recording?.dispose();
          const historicalEvents = EventLog.load(ordinaryFile).events;
          rmSync(ordinary.recording?.directory ?? "", { recursive: true, force: true });
          const inspector = new RequestInspector({
            events: () => historicalEvents,
            sessions: () => [
              {
                name: "main",
                events: historicalEvents,
                recordingFor: (index, section) =>
                  readRequestRecording(ordinaryFile, historicalEvents, index, section),
              },
            ],
            providerFor: () => provider,
            tools: () => [
              { name: "echo", description: "current description", parameters: { changed: true } },
            ],
            rows: () => 50,
            onClose() {},
            requestRender() {},
          });
          inspector.showRequest(1, 4);
          const historical = inspector.render(100).map(stripAnsi).join("\n");
          expect(historical).toContain("Missing or unreadable recording");
          expect(historical).toContain("Historical definitions from the tool snapshot");
          expect(historical).toContain('"type": "object"');
          expect(historical).not.toContain("current description");
          inspector.showRequest(1, 5);
          const unavailableWire = inspector.render(100).map(stripAnsi).join("\n");
          expect(unavailableWire).toContain("Missing or unreadable recording");
          expect(unavailableWire).toContain("ENOENT");
          expect(unavailableWire).not.toContain("Captured before HTTP dispatch");
          expect(unavailableWire).not.toContain("HTTP attempt 1");
          expect(unavailableWire).not.toContain("current description");
        }
      } finally {
        log.recording?.dispose();
        rmSync(dir, { recursive: true, force: true });
      }
      expect(captures).toEqual(sent);
      expect(captures).toHaveLength(create === openaiCompat ? 3 : 2);
      expect(captures[0]).toBe(
        JSON.stringify(
          provider.wire?.({ messages }, [], { maxTokens: 321, effort: "low", purpose: "summary" }),
        ),
      );
      expect(captures.join("\n")).not.toContain("fixture-auth-token");
      const next = sent.length;
      await provider.complete({ messages }, tools);
      expect(JSON.parse(sent[next] ?? "{}")[outputKey]).toBe(4000);
      expect(sent[next]).toBe(JSON.stringify(provider.wire?.({ messages }, tools)));
    }
  });

  it("响应中断、主动取消和协议解析失败都保存已收到的原文并关闭流", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-partial-record-"));
    try {
      for (const mode of ["network", "cancel", "malformed", "saving"] as const) {
        let pulls = 0;
        let canceled = false;
        const text =
          mode === "saving"
            ? 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
            : "data: invalid-json 中文\n\n";
        vi.stubGlobal(
          "fetch",
          async () =>
            new Response(
              new ReadableStream<Uint8Array>(
                {
                  pull(controller) {
                    if (!pulls++) controller.enqueue(new TextEncoder().encode(text));
                    else if (mode === "network") controller.error(new Error("connection lost"));
                    else if (mode === "saving") controller.close();
                  },
                  cancel() {
                    canceled = true;
                  },
                },
                { highWaterMark: 0 },
              ),
              { status: 200 },
            ),
        );
        const file = join(dir, `${mode}.jsonl`);
        const log = new EventLog(file);
        const record = exchangeRecorder(log, 0);
        if (!record) throw new Error("missing recorder");
        if (mode === "malformed" || mode === "saving") {
          const provider = openaiCompat({
            baseUrl: "http://fixture",
            apiKey: "fixture",
            model: "m",
            retry: { maxRetries: 0 },
            stallTimeoutMs: 10,
          });
          if (mode === "malformed")
            await expect(provider.complete({ messages: [] }, [], { record })).rejects.toThrow(
              "invalid JSON",
            );
          else {
            const result = await provider.complete({ messages: [] }, [], {
              record: async (body) => {
                const capture = await record(body);
                return {
                  ...capture,
                  async end(state, error) {
                    await new Promise((r) => setTimeout(r, 50));
                    await capture.end(state, error);
                  },
                };
              },
            });
            expect(result.stopReason).toBe("end");
          }
        } else {
          const captured = await recordedFetch(
            "http://fixture",
            { method: "POST", body: "{}" },
            record,
          );
          const reader = captured.response.body?.getReader();
          expect((await reader?.read())?.value).toEqual(new TextEncoder().encode(text));
          if (mode === "network") await expect(reader?.read()).rejects.toThrow("connection lost");
          else await reader?.cancel();
          await captured.saved;
        }
        const saved = readRequestRecording(file, EventLog.load(file).events, 0);
        expect(saved?.attempts).toEqual([
          {
            n: 1,
            status: 200,
            state: mode === "saving" ? "complete" : "interrupted",
            response: text,
          },
        ]);
        expect(saved?.error).toBeUndefined();
        if (mode === "cancel" || mode === "malformed") expect(canceled).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
