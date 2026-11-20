// 子 agent 视图与压缩对照。
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { RequestInspector } from "../cli/inspector.js";
import {
  collectCompactions,
  compactionChanges,
  compactionLines,
  compactionRow,
} from "../cli/inspector-compactions.js";
import { childEventLines, createTuiApp } from "../cli/tui-app.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { CLEARED_PLACEHOLDER } from "../src/messages.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { type ChildInfo, childIdentity, TaskSessions } from "../src/subagent.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testModel } from "./helpers/model.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

/** 父与子共用一个脚本 provider:父先派任务,子跑两步,父收尾。 */
function scripted(turns: AssistantTurn[]): Provider {
  let i = 0;
  return {
    model: "fake",
    wire: ({ messages }, tools) => ({ model: "fake", messages, tools }),
    async complete() {
      const t = turns[i++];
      if (!t) throw new Error("脚本越界");
      return t;
    },
  };
}

const echo = defineTool({
  name: "echo",
  description: "回显",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});

describe("子 agent 视图", () => {
  it("后台ACK保持运行态,任务面板只读结果,单停和本会话Stop all不混同Esc", async () => {
    let calls = 0;
    let foregroundSignal: AbortSignal | undefined;
    const provider: Provider = {
      model: "fake",
      async complete(_input, _tools, options) {
        calls++;
        if (calls >= 3) {
          foregroundSignal = options?.signal;
          await new Promise<void>((resolve) =>
            options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { text: "", stopReason: "aborted", toolCalls: [] };
        }
        return calls === 1
          ? {
              text: "Working independently",
              stopReason: "tool",
              toolCalls: [
                {
                  id: "one",
                  name: "task",
                  args: { task: "Inspect cancellation boundaries", background: true },
                },
                {
                  id: "two",
                  name: "task",
                  args: { task: "Review context projection", background: true },
                },
              ],
            }
          : { text: "Parent can continue", stopReason: "end", toolCalls: [] };
      },
    };
    const log = new EventLog();
    const sessions = new TaskSessions(log);
    sessions.configure({ completion: "notify" });
    const signals: AbortSignal[] = [];
    const terminal = new VirtualTerminal(110, 32);
    let app: ReturnType<typeof createTuiApp> | undefined;
    const task = sessions.tool({
      model: testModel(provider),
      tools: [],
      slots: () => app?.slots(),
      onContinuationError(error) {
        throw error;
      },
      onChild: (child) => app?.attachChild(child),
      runner: async (request) => {
        signals.push(request.signal);
        const aborted = new Promise<void>((resolve) =>
          request.signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        if (signals.length === 1)
          await request.slots?.approve?.(
            { id: "permission", name: "bash", args: { command: "pnpm check" } },
            { agent: request.agent ?? "child" },
            request.signal,
          );
        await aborted;
        return { text: "Partial investigation preserved", status: "partial" };
      },
    });
    app = createTuiApp({
      terminal,
      log,
      tasks: sessions,
      sessionLogs: () => sessions.logs(),
      provider,
      tools: [task],
      compaction: { strategy: async () => null, window: 100000 },
      reserveTokens: 20000,
      info: { model: "fake", providerName: "p", sessionFile: "parent.jsonl" },
      systemPrompt: "sys",
      approve: { default: "ask", allow: ["task"] },
      onExit() {},
    });
    try {
      await app.submit("Start two investigations");
      expect(calls).toBe(2);
      expect(sessions.runs().map((run) => run.status)).toEqual(["running", "running"]);
      const main = app.lines(110).map(stripAnsi).join("\n");
      expect(main).toContain("Background:");
      expect(main).toContain("background · running");
      expect(main).toContain("Parent can continue");
      await vi.waitFor(() => expect(app.approvalLines().length).toBeGreaterThan(0));
      terminal.feed("\x0b");
      terminal.feed("tasks");
      terminal.feed("\r");
      expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("Tasks · current session");
      expect(app.approvalLines().length).toBeGreaterThan(0);
      app.dialogInput("\r");
      expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("No final result yet");
      expect(calls).toBe(2);
      app.dialogInput("\x1b");
      app.dialogInput("x");
      await vi.waitFor(() => expect(signals[0]?.aborted).toBe(true));
      expect(signals[1]?.aborted).toBe(false);
      app.dialogInput("\x1b");
      const foreground = app.submit("Continue the foreground investigation");
      await vi.waitFor(() => expect(foregroundSignal).toBeDefined());
      await app.command("/tasks");
      app.dialogInput("S");
      expect(app.dialogLines().map(stripAnsi).join("\n")).toContain(
        "Stop the foreground work and all child tasks",
      );
      app.dialogInput("\r");
      await foreground;
      await sessions.waitForIdle();
      expect(foregroundSignal?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(true);
      expect(sessions.busy).toBe(false);
      expect(calls).toBe(3);
      expect(
        log.events.filter((event) => event.type === "tool/result" && event.name === "task"),
      ).toHaveLength(2);
    } finally {
      sessions.stopAll();
      app.agent.interrupt();
      await sessions.waitForIdle();
      app.stop();
    }
  });
  it("task 工具把子日志与 callId 交给界面;子块挂在调用行下,尾窗、进度、完成态、会话切换", async () => {
    const provider = scripted([
      // 父:派任务
      {
        text: "交给子",
        toolCalls: [
          { id: "t1", name: "task", args: { task: "统计 echo 两次\n第二行说明", scope: "fork" } },
        ],
        stopReason: "tool",
      },
      // 子:两步
      {
        text: "子先回显",
        toolCalls: [{ id: "c1", name: "echo", args: { text: "one" } }],
        stopReason: "tool",
        usage: { inputTokens: 300, outputTokens: 9 },
      },
      {
        text: "子完成:one",
        toolCalls: [],
        stopReason: "end",
        usage: { inputTokens: 420, outputTokens: 5 },
      },
      // 父:收尾
      { text: "父收到", toolCalls: [], stopReason: "end" },
    ]);
    const childProvider: Provider = {
      ...provider,
      model: "child-actual",
      wire: ({ messages }, tools) => ({ model: "child-actual", messages, tools }),
    };
    const log = new EventLog();
    const sessions = new TaskSessions(log);
    const children: ChildInfo[] = [];
    let app: ReturnType<typeof createTuiApp> | undefined;
    const task = sessions.tool({
      onContinuationError: (error) => {
        throw error;
      },
      model: testModel(provider),
      depth: 2,
      types: {
        default: {
          description: "Bounded child",
          model: "chosen-child",
          tools: ["echo", "task"],
          maxSteps: 5,
        },
      },
      modelFor: () => testModel(childProvider, undefined, "child-provider/child-actual"),
      tools: async (childLog) => {
        const off = childLog.subscribe((event) => {
          if (event.type === "assistant/message" && event.text === "子先回显")
            childLog.append({ type: "user/message", at: "t", text: "AFTER_CHILD_NOTE" });
        });
        return { tools: [echo], dispose: async () => off() };
      },
      onChild: (child) => {
        children.push(child);
        app?.attachChild(child);
      },
      onLog: (childLog) => app?.watchLog(childLog),
    });
    app = createTuiApp({
      terminal: new VirtualTerminal(110, 50),
      log,
      sessionLogs: () => sessions.logs(),
      provider,
      tools: [echo, task],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 20000 },
      reserveTokens: 20000,
      info: { model: "fake", providerName: "p", sessionFile: "s" },
      settings: {
        listModels: () => ["child-provider/child-actual", "other-provider/child-actual"],
        switchModel: (name) => ({
          provider: name.startsWith("child-provider/")
            ? childProvider
            : { ...childProvider, wire: () => ({ model: "WRONG_PROVIDER_BODY" }) },
          providerName: name.split("/")[0] ?? "",
          model: "child-actual",
          contextWindow: 100000,
        }),
        setKey() {},
        setDefault() {},
      },
      systemPrompt: "sys",
      onExit: () => {},
    });
    log.append({
      type: "ext/event",
      at: "t",
      source: "subagent",
      kind: "identity",
      payload: {
        id: "ancestor",
        type: "ancestor-type",
        scope: "userMessagesOnly",
        model: "ancestor-provider/ancestor-model",
        tools: ["ancestor-tool"],
        maxSteps: 91,
        remainingDepth: 0,
      },
    });
    await app.submit("开始");
    const doc = app.lines(110).map(stripAnsi).join("\n");

    expect(children).toHaveLength(1);
    expect(children[0]?.callId).toBe("t1");
    expect(children[0]?.scope).toBe("fork");
    expect(children[0]?.index).toBe(1);
    expect(app.children()).toHaveLength(1);

    // 调用行、引导线、完成态进度、尾窗提示
    expect(doc).toContain("» task  scope=fork  统计 echo 两次");
    expect(doc).toContain("┆ ✓ sub #1 · done · 2 steps · 1 tool calls");
    expect(doc).toContain("last input 420");
    expect(doc).toContain("┆ sub-session"); // 完成后收起为一行
    expect(doc).toContain("✓ task"); // 父的工具结果
    expect(doc).toContain("子完成:one");
    expect(doc).toContain("父收到");
    expect(doc).not.toContain("Original tools");

    // Ctrl+O 循环到"全部":子的每一行都带引导线
    app.toggleFold();
    const all = app.lines(110).map(stripAnsi).join("\n");
    expect(all).toContain("Initial context: fork");
    expect(all).toContain("Original model: child-provider/child-actual");
    expect(all).toContain("Original tools (2): echo, task");
    expect(all).toContain("Steps per run: 5");
    expect(all).toContain("Delegation depth left: 1");
    expect(all).not.toContain("ancestor-provider/ancestor-model");
    expect(all).not.toContain("ancestor-tool");
    expect(
      children[0]?.log.events
        .filter((event) => event.type === "request")
        .map((event) => event.model),
    ).toEqual(["fake", "child-actual", "child-actual"]);
    expect(all).toContain('┆ » echo  {"text":"one"}');
    expect(all).toContain("┆ ✓ echo");
    expect(all).toContain("┆ 子先回显");
    expect(all.indexOf("┆ 子先回显")).toBeLessThan(all.indexOf("┆ › AFTER_CHILD_NOTE"));
    expect(all.match(/┆ › AFTER_CHILD_NOTE/g)).toHaveLength(1);

    // 无文件实录的fixture只在匹配原模型时重建wire;切换不改子首次身份。
    await app.command("/model child-provider/child-actual");
    // 检视器:s 切到子会话,请求列表与事件视图作用在子的数组上
    app.inspector.open();
    let insp = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(insp).toContain("› main");
    expect(insp).toContain("sub #1 统计 echo 两次");
    expect(insp).toContain("2 requests");
    app.inspector.key("\x1b[C");
    insp = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(insp).toContain("› sub #1");
    expect(insp).toContain("3 requests");
    app.inspector.key("\r");
    app.inspector.key("5");
    insp = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(insp).toContain('"model": "child-actual"'); // 供应商与模型都匹配才重建子请求线路正文
    await app.command("/model other-provider/child-actual");
    expect(app.modelLocator()).toBe("other-provider/child-actual");
    app.inspector.close();
    app.inspector.open();
    app.inspector.key("\x1b[C");
    app.inspector.key("\r");
    app.inspector.key("5");
    const mismatchedWire = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(mismatchedWire).not.toContain("WRONG_PROVIDER_BODY");
    expect(mismatchedWire).toContain("wire body cannot be rebuilt");
    app.inspector.key("\x1b");
    app.inspector.key("\t");
    insp = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(insp).toContain("Events");
    expect(insp).toContain("› sub #1");
    const parentCount = log.events.length;
    const child = children[0]?.log;
    if (!child) throw new Error("missing child");
    const childCount = child.events.length;
    app.inspector.key("\t"); // 事件 → 压缩 → 上下文,仍查看子会话。
    app.inspector.key("\t");
    insp = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(insp).toContain("Read-only");
    expect(insp).not.toMatch(/tools\s+\d+ definitions?/);
    app.inspector.key("\r");
    insp = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(insp).toContain("View full message");
    expect(insp).not.toContain("Edit content");
    expect(insp).not.toContain("Retry latest reply");
    expect(insp).not.toContain("Extract route here");
    app.inspector.key("\r");
    expect(app.inspector.lines(110).map(stripAnsi).join("\n")).toContain("子完成:one");
    expect(app.dialogLines()).toEqual([]);
    // 子system只能查看全文,不能打开父提示词的开关或工具选单。
    app.inspector.key("\x1b");
    app.inspector.key("\x1b[H");
    app.inspector.key("\r");
    app.inspector.key("2");
    app.inspector.key("\r");
    expect(log.events).toHaveLength(parentCount);
    expect(child.events).toHaveLength(childCount);
    expect(app.dialogLines()).toEqual([]);
    app.inspector.close();
    app.inspector.openComposition();
    expect(app.inspector.lines(110).map(stripAnsi).join("\n")).toContain("› main");
    app.inspector.key("\r");
    expect(app.inspector.lines(110).map(stripAnsi).join("\n")).toContain("Edit content");
    // 旧/坏身份仍可读,但不从继承身份猜约束;null不宣称自定义终止规则不存在。
    const info = children[0];
    if (!info) throw new Error("missing child info");
    const original = childIdentity(child, info.id);
    const { callId: _callId, ...detached } = info;
    try {
      const withoutLimit = EventLog.create(
        child.events.map((event) =>
          event.type === "ext/event" && event.payload === original
            ? { ...event, payload: { ...original, maxSteps: null } }
            : event,
        ),
      );
      app.attachChild({ ...detached, index: 2, log: withoutLimit });
      expect(app.lines(110).map(stripAnsi).join("\n")).toContain("Steps per run: No numeric limit");
      const legacy = EventLog.create(
        child.events.filter((event) => event.type !== "ext/event" || event.payload !== original),
      );
      expect(() => childIdentity(legacy, info.id)).toThrow(/no original execution identity/);
      app.attachChild({ ...detached, index: 3, log: legacy });
      expect(app.lines(110).map(stripAnsi).join("\n")).toContain(
        "Original constraints: unrecorded or invalid",
      );
      const invalid = EventLog.create(
        child.events.map((event) =>
          event.type === "ext/event" && event.payload === original
            ? { ...event, payload: { ...original, id: "another-child", model: "WRONG_ID_MODEL" } }
            : event,
        ),
      );
      expect(() => childIdentity(invalid, info.id)).toThrow(/invalid execution identity/);
      app.attachChild({ ...detached, index: 4, log: invalid });
      const observed = app.lines(110).map(stripAnsi).join("\n");
      expect(observed).not.toContain("WRONG_ID_MODEL");
      expect(observed).not.toContain("ancestor-provider/ancestor-model");
      expect(log.events).toHaveLength(parentCount);
      expect(child.events).toHaveLength(childCount);
    } finally {
      app.stop();
    }
  });

  it("childEventLines:与主屏同一套记号,思考淡字,结果带行数与耗时", () => {
    const control = "\x1b]52;c;dGVzdA==\x07\x1b[2J\x1b[H";
    const event: AgentEvent = {
      type: "assistant/message",
      at: "t",
      text: `第一行${control}\n第二行`,
      reasoning: `想一下${control}`,
      toolCalls: [{ id: "x", name: "bash", args: { command: `ls${control}` } }],
      stopReason: "tool",
    };
    const original = JSON.stringify(event);
    const rendered = childEventLines(event);
    expect(rendered.join("\n")).not.toContain("\x1b]52;");
    expect(rendered.join("\n")).not.toContain("\x1b[2J");
    expect(JSON.stringify(event)).toBe(original);
    const lines = rendered.map(stripAnsi);
    expect(lines).toEqual(["想一下", "第一行", "第二行", "» bash  ls"]);
    const result = childEventLines({
      type: "tool/result",
      at: "t",
      callId: "x",
      name: "bash",
      content: `a${control}\nb`,
      isError: false,
      durationMs: 12,
    });
    expect(result.join("\n")).not.toContain("\x1b]52;");
    expect(result.join("\n")).not.toContain("\x1b[2J");
    expect(result.map(stripAnsi)).toEqual(["✓ bash  2 lines · 12ms", "  a", "  b"]);
    expect(
      childEventLines({
        type: "request",
        at: "t",
        model: "m",
        messages: 1,
        tools: [],
        estimatedTokens: 1,
        reason: "turn",
      }),
    ).toEqual([]);
  });
});

describe("压缩对照", () => {
  const events: AgentEvent[] = [
    { type: "session/start", at: "t", model: "m", system: "S" },
    { type: "user/message", at: "t", text: "开始" },
    {
      type: "request",
      at: "t",
      model: "m",
      messages: 2,
      tools: [],
      estimatedTokens: 5,
      reason: "turn",
    },
    {
      type: "assistant/message",
      at: "t",
      text: "",
      toolCalls: [{ id: "c1", name: "bash", args: { command: "cat big" } }],
      stopReason: "tool",
    },
    {
      type: "tool/result",
      at: "t",
      callId: "c1",
      name: "bash",
      content: "x".repeat(4000),
      isError: false,
    },
    { type: "assistant/message", at: "t", text: "看完了", toolCalls: [], stopReason: "end" },
    { type: "user/message", at: "t", text: "继续" },
    {
      type: "compaction",
      at: "t",
      summary: "摘要:看过 big 文件。",
      coversFrom: 2,
      coversUpTo: 6,
      tokensBefore: 1200,
      usage: { inputTokens: 1100, outputTokens: 20 },
      latencyMs: 900,
      strategy: "llmSummarize(structuredFull, replay)",
    },
    {
      type: "tool/result",
      at: "t",
      callId: "c9",
      name: "read",
      content: "y".repeat(800),
      isError: false,
    },
    {
      type: "compaction",
      at: "t",
      cleared: [8],
      strategy: "clearToolResults(keepRecent=0, clearAtLeast=1)",
    },
  ];

  it("collectCompactions:覆盖的模型可见事件、token、摘要 token、清除条目", () => {
    const recs = collectCompactions(events).map((rec) => ({
      ...rec,
      ...compactionChanges(events, rec.index),
    }));
    expect(recs).toHaveLength(2);
    const [a, b] = recs;
    if (!a || !b) throw new Error("应有两条");
    expect(a.covered.map((source) => source.event)).toEqual([3, 4, 5]); // request(2) 只给人看,不算
    expect(a.coveredTokens).toBeGreaterThan(1000);
    expect(a.summaryTokens).toBeGreaterThan(0);
    expect(a.cleared).toEqual([]);
    expect(b.covered).toEqual([]);
    expect(b.cleared.map((source) => source.event)).toEqual([8]);
    expect(b.clearedTokens).toBe(200);

    // 同次 clear→summary 的左侧是整次操作前值,不冒充中间摘要请求的占位输入。
    const combined: AgentEvent[] = [...events.slice(0, 7), { ...a.event, cleared: [4] }];
    expect(
      contentText(
        compactionChanges(combined, 7).covered.find((source) => source.event === 4)?.message
          .content ?? "",
      ),
    ).toBe("x".repeat(4000));

    const modified: AgentEvent[] = [
      ...events.slice(0, 7),
      { type: "context/edit", at: "t", target: 4, field: "content", value: "EDITED_INPUT" },
      { type: "context/drop", at: "t", target: 5 },
      { ...a.event, summary: "FIRST_SUMMARY" },
      {
        type: "user/shell",
        at: "t",
        id: "s1",
        command: "echo shell",
        cwd: "/tmp",
        content: "SHELL_OUTPUT",
        excludeFromContext: false,
        isError: false,
        status: "completed",
      },
      {
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: [{ id: "missing", name: "read", args: { path: "pending" } }],
        stopReason: "tool",
      },
      {
        type: "tool/unresolved",
        at: "t",
        callEvent: 11,
        callId: "missing",
        name: "read",
        content: "UNKNOWN_RESULT",
      },
      { type: "user/message", at: "t", text: "DROPPED_NOTE" },
      { type: "context/drop", at: "t", target: 13 },
      {
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: [{ id: "c3", name: "read", args: { path: "c" } }],
        stopReason: "tool",
      },
      {
        type: "tool/result",
        at: "t",
        callId: "c3",
        name: "read",
        content: "RAW_RESULT",
        isError: false,
      },
      { type: "context/edit", at: "t", target: 16, field: "content", value: "EDITED_BEFORE_CLEAR" },
      { type: "compaction", at: "t", cleared: [16] },
      { type: "user/message", at: "t", text: "KEEP_TAIL" },
      { type: "compaction", at: "t", summary: "SECOND_SUMMARY", coversFrom: 2, coversUpTo: 19 },
    ];
    const readHistory = () =>
      collectCompactions(modified).map((rec) => ({
        ...rec,
        ...compactionChanges(modified, rec.index),
      }));
    const history = readHistory();
    const [first, clear, second] = history;
    if (!first || !clear || !second) throw new Error("应有编辑后摘要、清除与滚动摘要");
    expect(first.covered.map((source) => source.event)).toEqual([3, 4]);
    const before = compactionLines(modified, first, 2).map(stripAnsi).join("\n");
    expect(before).toContain("EDITED_INPUT");
    expect(before).not.toContain("x".repeat(100));
    expect(before).not.toContain("看完了");
    expect(compactionLines(modified, clear, 4).map(stripAnsi).join("\n")).toContain(
      "EDITED_BEFORE_CLEAR",
    );
    const repeated = compactionLines(modified, second, 2).map(stripAnsi).join("\n");
    for (const content of ["FIRST_SUMMARY", "SHELL_OUTPUT", "UNKNOWN_RESULT", CLEARED_PLACEHOLDER])
      expect(repeated).toContain(content);
    for (const absent of ["EDITED_INPUT", "DROPPED_NOTE", "RAW_RESULT", "EDITED_BEFORE_CLEAR"])
      expect(repeated).not.toContain(absent);
    modified.push({
      type: "context/edit",
      at: "t",
      target: 4,
      field: "content",
      value: "LATER_EDIT",
    });
    expect(readHistory()).toEqual(history);
  });

  it("列表行与四个分区:对照数字、原文全文、摘要、被清除的工具结果", () => {
    const [a, b] = collectCompactions(events);
    if (!a || !b) throw new Error("应有两条");
    const row = stripAnsi(compactionRow(events, a, true));
    expect(row).toContain("#1");
    expect(row).toContain("llmSummarize(structuredFull, replay)");
    expect(row).toContain("input (3 messages");
    expect(row).toContain("→ summary");
    const overview = compactionLines(events, a, 1).map(stripAnsi).join("\n");
    expect(overview).toContain("ratio");
    expect(overview).toContain("summary request");
    expect(overview).toContain("Raw originals remain in Events");
    const original = compactionLines(events, a, 2).map(stripAnsi).join("\n");
    expect(original).toContain("#4 tool:bash");
    expect(original).toContain("x".repeat(100));
    expect(original).toContain("看完了");
    expect(compactionLines(events, a, 3).map(stripAnsi).join("\n")).toContain(
      "摘要:看过 big 文件。",
    );
    expect(compactionLines(events, a, 4).map(stripAnsi).join("\n")).toContain(
      "cleared no tool results",
    );
    expect(compactionLines(events, b, 4).map(stripAnsi).join("\n")).toContain("#8 tool:read");
    expect(compactionLines(events, b, 2).map(stripAnsi).join("\n")).toContain(
      "has no summary (clear only)",
    );
    const control = "\u001b]52;c;dGVzdA==\u0007";
    const external: AgentEvent[] = [
      ...events.slice(0, 7),
      { type: "context/edit", at: "t", target: 4, field: "content", value: control },
      { ...a.event, summary: control },
    ];
    const record = collectCompactions(external)[0];
    if (!record) throw new Error("应有带原始控制字符的摘要");
    for (const section of [2, 3] as const) {
      const shown = compactionLines(external, record, section).join("\n");
      expect(shown).not.toContain(control);
      expect(shown).toContain("\\u001b]52;c;dGVzdA==\\u0007");
    }
    expect(external.at(-1)).toMatchObject({ summary: control });
  });

  it("检视器:Tab 两次进压缩对照,Enter 看详情,分区切换,Esc 返回", () => {
    const log = new EventLog();
    for (const e of events) log.append(e);
    const insp = new RequestInspector({
      events: () => log.events,
      providerFor: () => undefined,
      tools: () => [],
      rows: () => 30,
      onClose: () => {},
      requestRender: () => {},
    });
    insp.reset();
    insp.handleInput("\t");
    insp.handleInput("\t");
    expect(insp.currentMode).toBe("compactions");
    let doc = insp.render(120).map(stripAnsi).join("\n");
    expect(doc).toContain("Compactions");
    expect(doc).toContain("2 compactions");
    expect(doc).toContain("› #2");
    insp.handleInput("\x1b[H");
    insp.handleInput("\r");
    doc = insp.render(120).map(stripAnsi).join("\n");
    expect(insp.currentMode).toBe("compaction");
    expect(doc).toContain("Compaction #1");
    expect(doc).toContain("[1 compare]");
    insp.handleInput("2");
    expect(insp.render(120).map(stripAnsi).join("\n")).toContain(
      "Context before this compaction: 3 effective messages replaced",
    );
    insp.handleInput("\x1b[C");
    const replacement = insp.render(120).map(stripAnsi).join("\n");
    expect(replacement).toContain("[3 replacement]");
    expect(replacement).toContain("摘要:看过 big 文件。");
    insp.handleInput("\x1b");
    expect(insp.currentMode).toBe("compactions");
    insp.handleInput("\t");
    expect(insp.currentMode).toBe("composition"); // 第四视图:组装
    insp.handleInput("	");
    expect(insp.currentMode).toBe("list");
  });
});
