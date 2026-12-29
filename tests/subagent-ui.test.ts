// 子 agent 视图。
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { runEvents } from "../cli/task-view.js";
import { createBashTool } from "../cli/tools/bash.js";
import { createTuiApp } from "../cli/tui-app.js";
import { childEventLines } from "../cli/tui-child.js";
import type { TuiContext } from "../cli/tui-context.js";
import { runningProcessLines } from "../cli/tui-status.js";
import { TasksView } from "../cli/tui-tasks.js";
import { usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { type ChildInfo, childIdentity, sessionSpend, TaskSessions } from "../src/subagent.js";
import { textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { deferred } from "./helpers/async.js";
import { scripted as script, testModel } from "./helpers/model.js";
import { testDirectory } from "./helpers/setup.js";
import { bootB, doc, inspectPage } from "./helpers/tui-app.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

/** 父与子共用一个脚本 provider:父先派任务,子跑两步,父收尾。 */
const scripted = (turns: AssistantTurn[]) =>
  script(turns, { extra: { wire: ({ messages }, tools) => ({ model: "fake", messages, tools }) } });

const echo = defineTool({
  name: "echo",
  description: "回显",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});

describe("子 agent 视图", () => {
  it("后台ACK保持运行态,任务面板只读结果,单停和本会话Stop all不混同Esc;花费读数覆盖子会话", async () => {
    let calls = 0;
    let foregroundSignal: AbortSignal | undefined;
    // 每百万输入 5 美元:主会话两次各 1000 → $0.01;第一个子会话 6000 → $0.03。
    const price = { input: 5, output: 0 };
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
              usage: { inputTokens: 1000, outputTokens: 0 },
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
          : {
              text: "Parent can continue",
              stopReason: "end",
              toolCalls: [],
              usage: { inputTokens: 1000, outputTokens: 0 },
            };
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
        if (signals.length === 1) {
          const at = new Date().toISOString();
          const sent = request.log.append({
            type: "request",
            at,
            model: "fake",
            messages: 1,
            tools: [],
            estimatedTokens: 6000,
            reason: "turn",
          });
          request.log.append({
            type: "request/usage",
            at,
            request: sent,
            model: "fake",
            usage: { inputTokens: 6000, outputTokens: 0, cacheReadTokens: 5220 },
          });
        }
        const aborted = new Promise<void>((resolve) =>
          request.signal.addEventListener("abort", () => resolve(), { once: true }),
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
      info: { model: "fake", providerName: "p", sessionFile: "parent.jsonl" },
      price,
      systemPrompt: "sys",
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
      // 状态栏:主会话与子会话两段,相加就是花费上限比较的那个数(同一个 sessionSpend)。
      expect(main).toContain("cost ≈$0.01 + sub $0.03");
      // 退出行与状态栏同一种写法,子会话的花费不漏。
      expect(app.exitSummary()).toMatch(/estimated ≈\$0\.01 \+ sub \$0\.03$/);
      expect(sessionSpend(log, sessions.logs(), () => price).estimate).toBeCloseTo(0.04, 12);
      const usage = await inspectPage(app, "usage", 110);
      expect(usage).toMatch(/main conversation\s+2\s/);
      expect(usage).toMatch(/sub #1\s+1\s+6\.0k\s+5\.2k\s+0\s+\$0\.030\b/);
      expect(usage).toMatch(/total\s+3\s.*\$0\.040\b/);
      expect(usage).not.toContain("excludes child sessions");
      terminal.feed("\x10");
      terminal.feed("tasks");
      terminal.feed("\r");
      const tasks = app.dialogLines().map(stripAnsi).join("\n");
      expect(tasks).toContain("Tasks · current session");
      expect(tasks).toContain("1 req · ≈$0.03 · cache 87%");
      // 与对话卡片同一个名字;前台后台是属性。运行中的任务才提示停止。
      expect(tasks).toMatch(/sub #1 · Running · background/);
      expect(tasks).toContain("x Stop task");
      app.dialogInput("\r");
      expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("No final result yet");
      // 日志页是人读的行,不是原样 JSON。
      app.dialogInput("l");
      const logPage = app.dialogLines().map(stripAnsi).join("\n");
      expect(logPage).toContain("task/start");
      expect(logPage).not.toContain('{"type"');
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
      // 都结束了:不再提示停止单个任务。
      await app.command("/tasks");
      expect(app.dialogLines().map(stripAnsi).join("\n")).not.toContain("Stop task");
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
        usage: { inputTokens: 100, outputTokens: 1 },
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
    expect(doc).toContain("┆ ✓ sub #1 · done · 2 steps · 1 tool call ·");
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
    // fork 把父的第一次请求连同用量复制进子日志:整份日志算会多出父的 100;子会话只算自己那一段。
    expect(usageTotals(children[0]?.log.events ?? []).inputTokens).toBe(820);
    expect(sessionSpend(log, sessions.logs(), () => undefined).rows[1]?.totals).toMatchObject({
      requests: 2,
      inputTokens: 720,
    });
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
    app.inspector.key("\t"); // 事件 → 压缩 → 时间线 → 上下文,仍查看子会话。
    app.inspector.key("\t");
    expect(app.inspector.lines(110).map(stripAnsi).join("\n")).toMatch(/Timeline[\s\S]*› sub #1/);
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

  it("时间线上同一轮的子会话行与汇总花费:实时、续接后、HTML 导出三处一致,回合结束行同一笔账;子会话文件不在时不给合计", async () => {
    // 第一个子会话回答时时钟走 20 秒:这一轮够长,结束时留一行。
    vi.useFakeTimers({ toFake: ["Date"] });
    const dir = mkdtempSync(join(tmpdir(), "clarook-timeline-children-"));
    const file = join(dir, "parent.jsonl");
    // 每百万输入 1 美元:主会话三次各 1000、两个子会话各 2000 与 3000。
    const price = { input: 1, output: 0 };
    const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 0 });
    const task = (id: string, args: Record<string, unknown>): AssistantTurn => ({
      text: "",
      toolCalls: [{ id, name: "task", args }],
      stopReason: "tool",
      usage: usage(1000),
    });
    const reply = (text: string, tokens: number): AssistantTurn => ({
      text,
      toolCalls: [],
      stopReason: "end",
      usage: usage(tokens),
    });
    // 父与子按顺序取同一份脚本;续接后再往里补。
    const turns: AssistantTurn[] = [
      task("t1", { task: "first" }),
      reply("one", 2000),
      task("t2", { task: "second" }),
      reply("two", 3000),
      reply("done", 1000),
    ];
    const provider: Provider = {
      model: "fake",
      async complete() {
        const turn = turns.shift();
        if (!turn) throw new Error("script exhausted");
        vi.setSystemTime(Date.now() + (turn.text === "one" ? 20_000 : 10));
        return turn;
      },
    };
    const turnLine = (app: ReturnType<typeof createTuiApp>) =>
      app
        .lines(110)
        .map((line) => stripAnsi(line).trim())
        .find((line) => line.startsWith("Done in 20s"))
        ?.replace(/\d\d:\d\d/, "HH:MM");
    const open = (log: EventLog, sessions: TaskSessions) => {
      let app: ReturnType<typeof createTuiApp> | undefined;
      const task = sessions.tool({
        model: testModel(provider),
        tools: [],
        onContinuationError(error) {
          throw error;
        },
        onChild: (child) => app?.attachChild(child),
      });
      app = createTuiApp({
        terminal: new VirtualTerminal(110, 40),
        log,
        tasks: sessions,
        provider,
        tools: [task],
        compaction: { strategy: async () => null, window: 100000 },
        info: { model: "fake", providerName: "p", sessionFile: file },
        price,
        systemPrompt: "sys",
        onExit() {},
      });
      return app;
    };
    /** 时间线页的汇总行与子会话行(名字、花费、请求数);back 是从最新一轮往前翻几轮。 */
    const timeline = async (app: ReturnType<typeof createTuiApp>, back = 0) => {
      await app.command("/inspect timeline");
      for (let i = 0; i < back; i++) app.inspector.key("[");
      const lines = app.inspector.lines(110).map(stripAnsi);
      app.inspector.close();
      return {
        summary: lines.find((l) => l.includes(" · model "))?.trim(),
        children: lines.flatMap((l) => {
          const m = l.match(/^\s*(sub #\d+)\b.*?(\$[\d.]+)?\s+(\d+) req\s*$/);
          return m ? [`${m[1]} ${m[2] ?? "-"} ${m[3]} req`] : [];
        }),
      };
    };
    /** 导出页数据里第 index 轮的汇总与子会话行。 */
    const exported = (html: string, index = 0) => {
      const data = JSON.parse(
        html.match(/<script id="session-data" type="application\/json">([^<]*)<\/script>/)?.[1] ??
          "{}",
      ) as {
        timelines: Record<
          string,
          { summary: string; rows: { kind: string; label: string; text: string }[] }
        >;
      };
      const turn = Object.values(data.timelines)[index];
      return {
        summary: turn?.summary,
        children: (turn?.rows ?? [])
          .filter((r) => r.kind === "child")
          .map((r) => {
            const m = r.text.match(/^\S+(?: · (\$[\d.]+))? · (\d+) req$/);
            return `${r.label} ${m?.[1] ?? "-"} ${m?.[2]} req`;
          }),
      };
    };
    try {
      const log = new EventLog(file);
      const sessions = new TaskSessions(log);
      const app = open(log, sessions);
      await app.submit("go");
      const live = await timeline(app);
      // 主会话 $0.003,子会话 $0.002 与 $0.003。
      expect(live.summary).toMatch(/≈\$0\.008$/);
      expect(live.children).toEqual(["sub #1 $0.0020 1 req", "sub #2 $0.0030 1 req"]);
      const line = "Done in 20s · HH:MM · 3 requests · ≈$0.003 + sub $0.005";
      expect(turnLine(app)).toBe(line);
      // 子会话行按 Enter 到那个会话的请求列表。
      await app.command("/inspect timeline");
      while (
        !app.inspector
          .lines(110)
          .map(stripAnsi)
          .some((l) => /› sub #2 /.test(l))
      )
        app.inspector.key("\x1b[B");
      app.inspector.key("\r");
      const child = app.inspector.lines(110).map(stripAnsi).join("\n");
      expect(child).toMatch(/Requests\s+1 request/);
      expect(child).toMatch(/› sub #2 /);
      app.inspector.close();
      const html = join(dir, "live.html");
      await app.command(`/session export ${html}`);
      expect(exported(await readFile(html, "utf8"))).toEqual(live);
      app.stop();
      for (const owned of [log, ...sessions.logs()]) {
        owned.recording?.flush();
        owned.recording?.dispose();
      }

      // 续接:子会话只在磁盘上,本进程没有它们的卡片。
      const resumedLog = EventLog.load(file, { attach: true });
      const resumedTasks = new TaskSessions(resumedLog);
      const resumed = open(resumedLog, resumedTasks);
      expect(await timeline(resumed)).toEqual(live);
      expect(turnLine(resumed)).toBe(line);
      const again = join(dir, "resumed.html");
      await resumed.command(`/session export ${again}`);
      expect(exported(await readFile(again, "utf8"))).toEqual(live);

      // 续接后新开一个子会话、再续聊第一个:新的接着编 #3,旧的沿用 #1;卡片、检视器标签、/tasks、时间线、导出同一个名字。
      const firstId = readdirSync(dir)
        .find(
          (f) =>
            f.startsWith("parent-sub-") &&
            readFileSync(join(dir, f), "utf8").includes('"task":"first"'),
        )
        ?.slice("parent-".length, -".jsonl".length);
      if (!firstId) throw new Error("missing first child file");
      turns.push(
        task("t3", { task: "third" }),
        reply("three", 4000),
        task("t4", { task: "again", resume: firstId }),
        reply("again", 5000),
        reply("done", 1000),
      );
      await resumed.submit("more");
      const cards = resumed.lines(110).map(stripAnsi).join("\n");
      expect(cards).toContain("sub #3 · done");
      expect(cards).toContain("sub #1 resumed · done");
      resumed.inspector.open();
      const tabs = resumed.inspector.lines(110).map(stripAnsi).join("\n");
      resumed.inspector.close();
      expect(tabs).toContain("sub #3 third");
      expect(tabs).toContain("sub #1 again");
      await resumed.command("/tasks");
      const tasks = resumed.dialogLines().map(stripAnsi).join("\n");
      resumed.dialogInput("\x1b");
      expect(tasks.match(/sub (?:#\d+|[0-9a-f]{5}) · Completed/g)).toEqual([
        "sub #1 · Completed",
        "sub #2 · Completed",
        "sub #3 · Completed",
        "sub #1 · Completed",
      ]);
      const later = await timeline(resumed);
      expect(later.children).toEqual(["sub #3 $0.0040 1 req", "sub #1 $0.0050 1 req"]);
      const latest = join(dir, "later.html");
      await resumed.command(`/session export ${latest}`);
      expect(exported(await readFile(latest, "utf8"), 1)).toEqual(later);
      resumed.stop();
      for (const owned of [resumedLog, ...resumedTasks.logs()]) {
        owned.recording?.flush();
        owned.recording?.dispose();
      }

      // 第一次运行的进程被杀、没有结束事实时,它的读数到续聊开始为止,不算进续聊的请求。
      const child1 = EventLog.load(join(dir, `parent-${firstId}.jsonl`)).events;
      const cut = child1.findIndex((e) => e.type === "task/end");
      const killed = child1.filter((_, index) => index !== cut);
      const context = { deps: { tasks: { logFor: () => ({ events: killed }) } } };
      const requests = killed.flatMap((e) =>
        e.type === "task/start"
          ? runEvents(context as never, { run: e.run } as never).own.filter(
              (own) => own.type === "request",
            ).length
          : [],
      );
      expect(requests).toEqual([1, 1]);

      // 第二个子会话的文件不在了:照常画剩下的那行,合计不完整就不写;第三个仍叫 #3,不前移。
      const second = readdirSync(dir)
        .filter((f) => f.startsWith("parent-sub-"))
        .find((f) => readFileSync(join(dir, f), "utf8").includes('"task":"second"'));
      if (!second) throw new Error("missing second child file");
      rmSync(join(dir, second));
      const partialLog = EventLog.load(file, { attach: true });
      const partialTasks = new TaskSessions(partialLog);
      const numbers = partialTasks.runs().map((run) => partialTasks.displayNumber(run.id));
      expect([...new Set(numbers)].sort()).toEqual(["1", "3"]);
      const partial = open(partialLog, partialTasks);
      const missing = await timeline(partial, 1);
      expect(missing.summary).toBeDefined();
      expect(missing.summary).not.toContain("$");
      expect(missing.children).toEqual(["sub #1 $0.0020 1 req"]);
      expect(turnLine(partial)).toBe("Done in 20s · HH:MM · 3 requests");
      partial.stop();
      partialLog.recording?.dispose();
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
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

it("/tasks:审查者排在派出的任务后面;后来的任务插在它前面时,光标跟着原来那一行;打开时先选正在跑的", () => {
  const run = (n: number, type: string) => ({
    run: `r${n}`,
    id: `sub-${n}`,
    task: `brief ${n}`,
    scope: "none",
    type,
    background: false,
    reported: true,
    status: "completed",
    startedAt: new Date(n).toISOString(),
    durationMs: 5000,
  });
  const runs = [run(1, "review"), run(2, "default")];
  const tasks = {
    runs: () => runs,
    displayNumber: (id: string) => id.slice(4),
    unreadable: () => [],
    logFor: () => undefined,
  };
  const deps = { terminal: { rows: 40 }, info: {}, tasks };
  const ctx = {
    deps,
    children: { views: [] },
    tui: { requestRender() {} },
  } as unknown as TuiContext;
  const view = new TasksView(ctx);
  const names = () =>
    view
      .render(80)
      .map(stripAnsi)
      .join("\n")
      .match(/. . (review · )?sub #\d/g);
  expect(names()).toEqual(["› ✓ sub #2", "  ✓ review · sub #1"]);
  view.handleInput("\x1b[B");
  runs.push(run(3, "default"));
  expect(names()).toEqual(["  ✓ sub #2", "  ✓ sub #3", "› ✓ review · sub #1"]);
  // 重新打开时有任务在跑:先选中它。
  runs.push({ ...run(4, "default"), status: "running" });
  expect(new TasksView(ctx).render(80).map(stripAnsi).join("\n")).toMatch(/› . sub #4/);
});

// Windows 没有进程组,不登记,也就没有可列的。
it.skipIf(process.platform === "win32")(
  "后台进程:调用返回后还活着的列进状态行与 /tasks,x 停整组,退出时各写一行;认不出是不是原来那个就不发信号",
  async () => {
    const root = testDirectory("background-processes-");
    const provider = script([
      {
        text: "",
        toolCalls: [
          {
            id: "a",
            name: "bash",
            args: { command: "sleep 300 & echo $! > one; true # \u202epots" },
          },
          { id: "b", name: "bash", args: { command: "echo nothing left behind" } },
        ],
        stopReason: "tool",
      },
      { text: "started", toolCalls: [], stopReason: "end" },
    ]);
    const { app } = bootB(provider, { tools: [createBashTool({ cwd: root })], cwd: root });
    const pidIn = (name: string) => Number(readFileSync(join(root, name), "utf8"));
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const tasks = () => app.dialogLines().map(stripAnsi).join("\n");
    const exitLines = () =>
      (app.exitSummary() ?? "").split("\n").filter((line) => line.startsWith("Still running"));
    let orphan: number | undefined;
    try {
      expect(exitLines()).toEqual([]);
      await app.submit("start the server");
      // 只有一条:没留下进程的那次调用不登记。
      expect(doc(app)).toMatch(/Background: 1 process\b/);
      expect(exitLines()).toHaveLength(1);
      expect(exitLines()[0]).toMatch(/sleep 300.*# \\u202epots.* · stop: kill -- -\d+/);
      // 容器里的组号拿到宿主机上是别的进程:写明在哪里用。
      expect(runningProcessLines(true)[0]).toMatch(
        /^Still running in this container: .* · inside the container, stop: kill -- -\d+$/,
      );
      await app.command("/tasks");
      expect(tasks()).toContain("sleep 300");
      expect(tasks()).toContain(`pid ${pidIn("one")}`);
      expect(alive(pidIn("one"))).toBe(true);
      app.dialogInput("x");
      await vi.waitFor(() => expect(tasks()).not.toContain("sleep 300"), 10_000);
      await vi.waitFor(() => expect(alive(pidIn("one"))).toBe(false), 10_000);
      expect(exitLines()).toEqual([]);
      app.dialogInput("\x1b");

      // 用户的 ! 命令同样登记。登记时见过的进程全都换掉之后,组号还在用也不能证明是原来那个。
      await app.submit(
        "!(sh -c 'echo $PPID' > outer; while [ ! -e go ]; do sleep 0.05; done; sleep 300 & echo $! > two) > /dev/null 2>&1 &",
      );
      expect(exitLines()).toHaveLength(1);
      writeFileSync(join(root, "go"), "");
      await vi.waitFor(() => expect(pidIn("two")).toBeGreaterThan(0), 10_000);
      orphan = pidIn("two");
      await vi.waitFor(() => expect(alive(pidIn("outer"))).toBe(false), 10_000);
      await app.command("/tasks");
      app.dialogInput("x");
      expect(tasks()).toMatch(/not stopped/i);
      expect(alive(orphan)).toBe(true);
      expect(exitLines()[0]).not.toContain("kill --");
      // 组空了就永久忘掉。
      process.kill(orphan, "SIGKILL");
      await vi.waitFor(() => expect(exitLines()).toEqual([]), 10_000);
    } finally {
      writeFileSync(join(root, "go"), "");
      for (const pid of [orphan, existsSync(join(root, "one")) ? pidIn("one") : undefined])
        if (pid && alive(pid)) process.kill(pid, "SIGKILL");
      app.stop();
    }
  },
  40_000,
);

it("/tasks 详情:四种状态的首屏都有结论与花费,编号、路径与简报全文在后面;日志按请求分段,展开后写全", () => {
  const events: AgentEvent[] = [
    { type: "session/start", at: "t", model: "m", system: "sys" },
    {
      type: "task/start",
      at: "t",
      run: "r1",
      id: "sub-1",
      task: "brief",
      scope: "taskOnly",
      agentType: "default",
      background: false,
      origin: 0,
    },
    {
      type: "request",
      at: "t",
      model: "m",
      messages: 1,
      tools: [],
      estimatedTokens: 1,
      reason: "turn",
    },
    {
      type: "request/usage",
      at: "t",
      request: 2,
      model: "m",
      usage: { inputTokens: 6000, outputTokens: 0 },
    },
    {
      type: "assistant/message",
      at: "t",
      text: "Looking at the suite",
      toolCalls: [{ id: "c1", name: "bash", args: { command: "pnpm test" } }],
      stopReason: "tool",
      request: 2,
    },
  ];
  const run = {
    run: "r1",
    id: "sub-1",
    // 简报比一屏还长:首屏不能被它占掉。
    task: Array.from({ length: 40 }, (_, i) => `brief line ${i}`).join("\n"),
    scope: "taskOnly",
    type: "default",
    background: false,
    reported: true,
    startedAt: new Date().toISOString(),
    sessionPath: "/logs/child.jsonl",
  };
  const deps = { terminal: { rows: 24 }, info: { sessionFile: "/logs/parent.jsonl" }, tasks: {} };
  const ctx = {
    deps,
    children: { views: [] },
    tui: { requestRender() {} },
    view: { foldResults: true, foldLines: 5, results: {} },
    model: { info: { model: "m", providerName: "p" } },
    priceFor: () => ({ input: 5, output: 0 }),
  } as unknown as TuiContext;
  const open = (state: object, log: AgentEvent[]) => {
    deps.tasks = {
      runs: () => [{ ...run, ...state }],
      displayNumber: () => 1,
      unreadable: () => [],
      logFor: () => ({ events: log }),
    };
    const view = new TasksView(ctx);
    view.render(80);
    view.handleInput("\r");
    return view;
  };
  const page = (view: TasksView, cols: number) => view.render(cols).map(stripAnsi).join("\n");
  /** 从头翻到尾看到的全部文字。 */
  const whole = (view: TasksView) => {
    let text = "";
    for (let i = 0; i < 12; i++) {
      text += `${page(view, 80)}\n`;
      view.handleInput("\x1b[6~");
    }
    return text;
  };
  const states: [object, string][] = [
    [{ status: "completed", durationMs: 5000, text: "All 12 tests pass" }, "All 12 tests pass"],
    [{ status: "failed", durationMs: 5000, reason: "socket closed" }, "Reason: socket closed"],
    [{ status: "stopped", durationMs: 5000, reason: "step limit 4 reached" }, "Reason: step limit"],
    [{ status: "running" }, "running bash"],
  ];
  for (const [cols, rows] of [
    [80, 24],
    [60, 20],
  ] as const) {
    deps.terminal.rows = rows;
    for (const [state, conclusion] of states) {
      const first = page(open(state, events), cols);
      expect(first).toContain(conclusion);
      expect(first).toContain("1 req");
      expect(first).toContain("≈$0.03");
      expect(first.split("\n").length).toBeLessThanOrEqual(rows);
    }
  }
  const done = states[0]?.[0] ?? {};
  const full = whole(open(done, events));
  for (const kept of [
    "Task: sub-1",
    "Run: r1",
    "Source session: /logs/parent.jsonl",
    "Context: taskOnly · type: default",
    "Log: /logs/child.jsonl",
    "brief line 39",
  ])
    expect(full).toContain(kept);

  // 日志:请求标题下面是这一步的回复、调用与结果;长结果与回执先折起,展开后每条都在。
  const view = open(done, [
    ...events,
    {
      type: "tool/result",
      at: "t",
      callId: "c1",
      name: "bash",
      content: Array.from({ length: 30 }, (_, i) => `out ${i}.`).join("\n"),
      isError: false,
    },
  ]);
  view.handleInput("l");
  const log = whole(view);
  expect(log).toMatch(/── Request #1 [\s\S]*Looking at the suite[\s\S]*» bash {2}pnpm test/);
  for (const type of ["session/start", "task/start"]) expect(log).toContain(type);
  expect(log).toContain("out 4.");
  expect(log).not.toContain("out 20.");
  view.handleInput("\x0f");
  for (let i = 0; i < 12; i++) view.handleInput("\x1b[5~");
  const unfolded = whole(view);
  expect(unfolded).toContain("out 20.");
  expect(unfolded).toContain("request/usage");
});

it("/tasks 里给运行中的子 agent 写话:打字不触发单字母键,读到后卡片与日志可见;没送到的留在输入行或写明", async () => {
  const gates = [deferred<void>(), deferred<void>()];
  const prompts: string[] = [];
  const say = (text: string): AssistantTurn => ({ text, toolCalls: [], stopReason: "end" });
  const provider: Provider = {
    model: "fake",
    async complete({ messages }, tools) {
      const users = messages.filter((m) => m.role === "user").map((m) => String(m.content));
      const answered = messages.filter((m) => m.role === "tool").length;
      if (tools.some((tool) => tool.name === "task"))
        return answered
          ? say("parent done")
          : {
              text: "",
              toolCalls: [{ id: "t", name: "task", args: { task: "Inspect", background: true } }],
              stopReason: "tool",
            };
      prompts.push(users.join("|"));
      await gates[prompts.length - 1]?.promise;
      return prompts.length === 1
        ? {
            text: "",
            toolCalls: [{ id: "e", name: "echo", args: { text: "a" } }],
            stopReason: "tool",
          }
        : say("child done");
    },
  };
  const log = new EventLog();
  const sessions = new TaskSessions(log);
  sessions.configure({ completion: "notify" });
  const terminal = new VirtualTerminal(60, 20);
  let app: ReturnType<typeof createTuiApp> | undefined;
  const task = sessions.tool({
    model: testModel(provider),
    tools: [echo],
    onContinuationError(error) {
      throw error;
    },
    onChild: (child) => app?.attachChild(child),
  });
  app = createTuiApp({
    terminal,
    log,
    tasks: sessions,
    sessionLogs: () => sessions.logs(),
    provider,
    tools: [task, echo],
    compaction: { strategy: async () => null, window: 100000 },
    info: { model: "fake", providerName: "p", sessionFile: "parent.jsonl" },
    systemPrompt: "sys",
    onExit() {},
  });
  const page = () => app?.dialogLines().map(stripAnsi) ?? [];
  const screen = () => page().join("\n");
  try {
    await app.submit("go");
    await app.command("/tasks");
    terminal.feed("\r");
    expect(screen()).toContain("Message to sub #1");
    // x、l、S 都是正文;粘贴、换行与退格走同一个编辑器。Ctrl+P 不关面板。
    for (const key of "fix lSx") terminal.feed(key);
    terminal.feed("\x7f");
    terminal.feed("\x10");
    terminal.feed("\x1b[200~只看解析器\x1b[31m\x1b[201~");
    expect(sessions.runs()[0]?.status).toBe("running");
    expect(screen()).toContain("fix lS只看解析器");
    expect(page().length).toBeLessThanOrEqual(20);
    // 回列表再进来,没发的字还在。
    terminal.feed("\x1b");
    expect(screen()).toContain("Selected 1/1");
    terminal.feed("\r");
    expect(screen()).toContain("fix lS只看解析器");
    terminal.feed("\r");
    expect(screen()).toContain("Waiting to be read · fix lS只看解析器");
    gates[0]?.resolve();
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toContain("fix lS只看解析器");
    expect(app.lines(60).map(stripAnsi).join("\n")).toContain("From you: fix lS只看解析器");
    // 这一次请求之后没有下一次了:结束时写明没有送到,原文留着。
    const run = sessions.runs()[0]?.run ?? "";
    const child = sessions.logFor(run);
    for (const key of "second") terminal.feed(key);
    sessions.cancel(run);
    terminal.feed("\r");
    expect(screen()).toMatch(/Not sent: the sub-agent is stopping/);
    expect(screen()).toContain("second");
    gates[1]?.resolve();
    await sessions.waitForIdle();
    terminal.feed("\r");
    expect(screen()).toMatch(/Not sent: the sub-agent has already/);
    expect(screen()).toContain("second");
    expect(JSON.stringify(child?.events)).not.toContain("second");
    // Tab 离开输入行后单字母键照旧。
    terminal.feed("\t");
    terminal.feed("l");
    expect(screen()).toContain("l result");
  } finally {
    for (const gate of gates) gate.resolve();
    sessions.stopAll();
    app.agent.interrupt();
    await sessions.waitForIdle();
    app.stop();
  }
});
