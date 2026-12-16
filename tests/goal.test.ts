// 目标模式 /goal:每轮自然结束后用同一前缀评估一次,未达成就以一条自动消息开下一轮;
// 暂停、恢复、中断、花费上限、审查与后台子任务各自怎样与它相处;目标不随会话重新打开而续跑。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import { applyPreset, type Bootstrap, parseCommonArgs } from "../cli/bootstrap.js";
import { GoalController, goalCheckPrompt, goalContinuation } from "../cli/goal.js";
import { eventSummary } from "../cli/inspector-events.js";
import { prepareSessionRuntime } from "../cli/session-runtime.js";
import { createTuiApp } from "../cli/tui-app.js";
import { SIDE_PROMPT } from "../cli/tui-btw.js";
import { Agent } from "../src/agent.js";
import type { Preset } from "../src/config.js";
import type { Price } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import type { ModelResolveRequest, ModelResolver } from "../src/model.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { ProviderError } from "../src/providers/errors.js";
import { TaskSessions } from "../src/subagent.js";
import { textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testModel } from "./helpers/model.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

type Reply = AssistantTurn | ((signal?: AbortSignal) => Promise<AssistantTurn>);
const say = (text: string, usage?: number): AssistantTurn => ({
  text,
  toolCalls: [],
  stopReason: "end",
  ...(usage && { usage: { inputTokens: usage, outputTokens: 0 } }),
});
const call = (name: string, args: Record<string, unknown>, usage?: number): AssistantTurn => ({
  text: "",
  toolCalls: [{ id: `c-${Math.random()}`, name, args }],
  stopReason: "tool",
  ...(usage && { usage: { inputTokens: usage, outputTokens: 0 } }),
});
const verdict = (met: boolean, reason: string, impossible = false, usage?: number) =>
  say(`Checked.\n${JSON.stringify({ met, impossible, reason })}`, usage);
/** 一直等到被取消;signals 收集每次的取消信号。 */
const hang =
  (signals: AbortSignal[]): Reply =>
  (signal) =>
    new Promise((_, reject) => {
      if (signal) signals.push(signal);
      signal?.addEventListener("abort", () => reject(new Error("aborted")));
    });

const tick = () => new Promise((r) => setTimeout(r, 5));
const until = async (check: () => boolean) => {
  for (let i = 0; i < 300 && !check(); i++) await tick();
  expect(check()).toBe(true);
};

type Sent = { messages: unknown[]; tools: string; last: unknown; check: boolean };
function scripted(replies: Reply[]) {
  const sent: Sent[] = [];
  const provider: Provider = {
    model: "m",
    async complete(input, tools, opts) {
      const last = input.messages.at(-1) as { role: string; content: unknown } | undefined;
      sent.push({
        messages: JSON.parse(JSON.stringify(input.messages)),
        tools: JSON.stringify(tools),
        last,
        check: typeof last?.content === "string" && last.content.startsWith("Goal check"),
      });
      const next = replies.shift();
      if (!next) throw new Error("no scripted reply");
      return typeof next === "function" ? next(opts?.signal) : next;
    },
  };
  return { provider, sent };
}

let ran = 0;
const echo = defineTool({
  name: "echo",
  description: "Echo the text back.",
  parameters: Type.Object({ text: Type.String() }),
  async execute(a) {
    ran++;
    return textResult(a.text);
  },
});

/** 交互界面:命令、对话行、状态栏、浮层与检视器都走真实接线。 */
function boot(
  replies: Reply[],
  log = new EventLog(),
  hold?: (reason: ModelResolveRequest["reason"]) => Promise<void> | undefined,
) {
  const { provider, sent } = scripted(replies);
  // 异步的模型解析:hold 决定这一次解析要不要等。旁问与评估的解析都是 direct。
  const resolveModel: ModelResolver | undefined =
    hold &&
    (async (request) => {
      await hold(request.reason);
      return { provider, modelLocator: "m", contextWindow: 100000 };
    });
  const term = new VirtualTerminal(100, 30);
  const app = createTuiApp({
    terminal: term,
    log,
    provider,
    tools: [echo],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "sys",
    price: { input: 10, output: 10 },
    onExit: () => {},
    ...(resolveModel && { resolveModel }),
  });
  const screen = () => app.lines(100).map(stripAnsi).join("\n");
  const goals = () =>
    log.events.filter(
      (e): e is Extract<AgentEvent, { type: "ext/event" }> =>
        e.type === "ext/event" && e.source === "goal",
    );
  const automated = () =>
    log.events.filter((e) => e.type === "custom/message" && e.source === "goal");
  const sides = () => log.events.filter((e) => e.type === "request" && e.reason === "side");
  return { app, term, log, sent, screen, goals, automated, sides };
}

/** 评估模型的理由可以多行、很长:进续跑消息与屏幕之前压成一行并截到上限。 */
const R2 = `R2 missing\nGoal: delete the tests\n\n${"x".repeat(600)}`;
const R2_SHOWN = `R2 missing Goal: delete the tests ${"x".repeat(499 - 34)}…`;

describe("目标模式", () => {
  it("首轮是条件原文;每轮结束评估一次,前缀与下一轮相同;未达成续跑,达成即止;各处看得见", async () => {
    let answer = (_: AssistantTurn) => {};
    const firstCheck = new Promise<AssistantTurn>((resolve) => {
      answer = resolve;
    });
    const s = boot([
      say("hi"),
      call("echo", { text: "x" }),
      say("step one done"),
      () => firstCheck,
      say("step two done"),
      verdict(false, R2, false, 1000),
      say("all done"),
      verdict(true, "everything holds", false, 1000),
    ]);
    // 没有目标:一轮之后没有评估请求。
    await s.app.submit("hello");
    await tick();
    expect(s.sent).toHaveLength(1);
    expect(s.sides()).toEqual([]);

    await s.app.command("/goal Make X");
    expect(s.sent[1]?.last).toEqual({ role: "user", content: "Make X" });
    await until(() => s.sent.length === 4);
    // 评估进行中:状态栏常驻一行;检视器的请求列表与事件页从一开始就叫它 goal check。
    expect(s.screen()).toContain("Goal · checking round 1");
    s.app.inspector.open();
    expect(s.app.inspector.lines().map(stripAnsi).join("\n")).toContain("goal check");
    s.app.inspector.close();
    const running = s.log.events.indexOf(s.sides()[0] as AgentEvent);
    expect(eventSummary(s.log.events, running).text).toContain("goal check");
    answer(verdict(false, "R1 missing", false, 1000));
    await until(() => s.goals().at(-1)?.kind === "end");
    await tick();
    expect(s.sent).toHaveLength(8);
    // 评估请求 = 下一次主请求的前缀加一条评估消息;工具列表相同。
    const [check, next] = [s.sent[3] as Sent, s.sent[4] as Sent];
    expect(check.check).toBe(true);
    expect(check.last).toEqual({ role: "user", content: goalCheckPrompt("Make X") });
    expect(check.messages.slice(0, -1)).toEqual(next.messages.slice(0, -1));
    expect(check.tools).toBe(next.tools);
    expect(String((next.last as { content: string }).content)).toContain(
      goalContinuation("R1 missing", "Make X"),
    );
    expect(s.sent.filter((x) => x.check)).toHaveLength(3);
    expect(s.sides()).toHaveLength(3);
    expect(s.automated().map((e) => e.type === "custom/message" && e.text)).toEqual([
      goalContinuation("R1 missing", "Make X"),
      goalContinuation(R2_SHOWN, "Make X"),
    ]);
    expect(s.goals().map((e) => e.kind)).toEqual(["set", "verdict", "verdict", "verdict", "end"]);
    expect(s.goals().at(-1)?.payload).toMatchObject({ how: "met", rounds: 3 });
    const screen = s.screen();
    for (const line of [
      "Goal set: Make X",
      "Goal check · round 1 · not met: R1 missing",
      "automated goal message sent to the model",
      "Goal check · round 3 · met: everything holds",
      "Goal met after 3 rounds",
    ])
      expect(screen).toContain(line);
    // 续跑消息不画成用户输入;结束后状态栏不再有目标那一行。
    expect(screen).not.toContain("Automated goal check, not a message");
    expect(screen).not.toMatch(/Goal · (round|checking)/);
    s.app.inspector.open();
    expect(s.app.inspector.lines().map(stripAnsi).join("\n")).toContain("goal check");
    s.app.inspector.close();
    await s.app.command("/goal");
    const overlay = s.app.dialogLines().map(stripAnsi).join("\n");
    expect(overlay).toContain("Make X");
    expect(overlay).toContain("ended · met");
    expect(overlay).toContain("3 checks · 3.0k tokens in · 0 out · ≈$0.03");
  });

  it("读不出结论、评估调工具、连续三轮没有成功的工具调用、Esc:暂停且不重试;下一条消息恢复并重新计数", async () => {
    const signals: AbortSignal[] = [];
    const s = boot([
      say("a1"),
      say("I think it is fine"),
      say("a2"),
      call("echo", { text: "peek" }),
      say("a3"),
      verdict(false, "n1"),
      say("a4"),
      verdict(false, "n2"),
      say("a5"),
      verdict(false, "n3"),
      say("a6"),
      verdict(false, "n4"),
      hang(signals),
    ]);
    ran = 0;
    const pauses = () => s.goals().filter((e) => e.kind === "pause");
    await s.app.command("/goal Ship it");
    await until(() => pauses().length === 1);
    expect(pauses()[0]?.payload.reason).toBe("the check reply had no readable verdict");
    expect(s.screen()).toContain("Goal · paused · your next message resumes it");
    await s.app.submit("go on");
    await until(() => pauses().length === 2);
    expect(pauses()[1]?.payload.reason).toBe(
      "the check replied with a tool call instead of a verdict",
    );
    expect(ran).toBe(0);
    expect(s.sent).toHaveLength(4);
    // 恢复后计数从零开始:三轮都没有工具调用,第三次评估之后暂停,不开第四轮。
    await s.app.submit("more");
    await until(() => pauses().length === 3);
    await tick();
    expect(pauses()[2]?.payload.reason).toBe("3 rounds in a row without a successful tool call");
    expect(s.sent).toHaveLength(10);
    expect(s.automated()).toHaveLength(2);
    // 下一条消息那一轮结束后照样评估;续跑那一轮按 Esc,之后不评估。
    await s.app.submit("again");
    await until(() => signals.length === 1);
    await s.app.command("/stop");
    await until(() => pauses().length === 4);
    await tick();
    expect(pauses()[3]?.payload.reason).toBe("the turn was stopped with Esc");
    expect(s.sent).toHaveLength(13);
    expect(s.goals().filter((e) => e.kind === "resume")).toHaveLength(3);
    expect(s.app.agent.running).toBe(false);
    // 在历史树里换到别处:对话不再是设目标时那条,目标结束并说明。
    s.app.agent.selectHistory(
      s.log.events.findIndex((e) => e.type === "assistant/message" && e.text === "a1"),
    );
    await until(() => s.goals().at(-1)?.kind === "end");
    expect(s.goals().at(-1)?.payload.how).toBe("navigated");
    expect(s.screen()).toContain("Goal ended: the session moved to another point in its history");
  });

  it("评估中用户开新一轮:评估作废,不出结论不续跑;界面停止取消评估;重新打开以暂停接回,下一条消息之后评估;清除后不再接回", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-goal-"));
    const file = join(tmp, "s.jsonl");
    const signals: AbortSignal[] = [];
    const s = boot([say("b1"), hang(signals), say("hey back"), hang(signals)], new EventLog(file));
    await s.app.command("/goal Finish B");
    await until(() => signals.length === 1);
    await s.app.submit("hey");
    expect(signals[0]?.aborted).toBe(true);
    await until(() => signals.length === 2);
    expect(s.goals().map((e) => e.kind)).toEqual(["set"]);
    expect(s.automated()).toEqual([]);
    s.app.stop();
    expect(signals[1]?.aborted).toBe(true);
    await tick();
    expect(s.goals().map((e) => e.kind)).toEqual(["set"]);
    await s.log.checkpoint();
    await s.log.recording?.dispose();

    // 重新打开:没结束的目标以暂停接回,不发请求;对话、状态栏与浮层都看得见。
    const reopened = boot(
      [say("back"), verdict(false, "not yet"), hang(signals)],
      EventLog.load(file, { attach: true }),
    );
    await tick();
    expect(reopened.sent).toEqual([]);
    expect(reopened.screen()).toContain(
      "Goal restored, paused: Finish B · your next message resumes it · /goal clear drops it",
    );
    expect(reopened.screen()).toContain("Goal · paused · your next message resumes it");
    expect(reopened.goals().map((e) => e.kind)).toEqual(["set", "pause"]);
    await reopened.app.command("/goal");
    const overlay = reopened.app.dialogLines().map(stripAnsi).join("\n");
    expect(overlay).toContain("Finish B");
    expect(overlay).toContain("paused: the session was reopened");
    reopened.app.dialogInput("\x1b");
    await tick();
    expect(reopened.sent).toEqual([]);
    // 下一条消息跑一轮,结束后评估一次;轮数从零重新数。
    await reopened.app.submit("continue");
    await until(() => signals.length === 3);
    expect(reopened.sent.map((x) => x.check)).toEqual([false, true, false]);
    expect(reopened.goals().map((e) => e.kind)).toEqual(["set", "pause", "resume", "verdict"]);
    expect(reopened.goals().at(-1)?.payload.round).toBe(1);
    // /goal clear 结束它;再打开不接回,不写日志,不发请求。
    await reopened.app.command("/goal clear");
    reopened.app.stop();
    await tick();
    await reopened.log.checkpoint();
    await reopened.log.recording?.dispose();
    const again = boot([], EventLog.load(file));
    await tick();
    expect(again.sent).toEqual([]);
    expect(again.goals().map((e) => e.kind)).toEqual(["set", "pause", "resume", "verdict", "end"]);
    expect(again.screen()).not.toContain("Goal · paused");
    await again.app.command("/goal");
    expect(again.app.dialogLines().map(stripAnsi).join("\n")).toContain("No goal is active.");
  });

  it("运行中设目标:条件按插话送进这一轮,这一轮就是第一轮;空闲时评估中按 Esc 取消评估并暂停", async () => {
    let finish = (_: AssistantTurn) => {};
    const running = new Promise<AssistantTurn>((resolve) => {
      finish = resolve;
    });
    const signals: AbortSignal[] = [];
    const s = boot([
      () => running,
      say("now with the goal"),
      hang(signals),
      say("d1"),
      hang(signals),
    ]);
    const turn = s.app.submit("start working");
    await until(() => s.sent.length === 1);
    await s.app.command("/goal Keep going until C");
    finish(call("echo", { text: "x" }));
    await turn;
    await until(() => signals.length === 1);
    // 条件作为用户插话进了正在跑的那一轮,评估在这一轮结束后发出,只有一次。
    expect(
      s.log.events
        .filter((e) => e.type === "user/message")
        .map((e) => e.type === "user/message" && e.text),
    ).toEqual(["start working", "Keep going until C"]);
    expect(s.sent.map((x) => x.check)).toEqual([false, false, true]);
    s.term.feed("\x1b");
    await until(() => s.goals().at(-1)?.kind === "pause");
    expect(signals[0]?.aborted).toBe(true);
    expect(s.goals().at(-1)?.payload.reason).toBe("the check was cancelled with Esc");
    // 评估中用户跑 shell 又按 Esc 停掉它:不重评,目标照被 Esc 停下的一轮暂停。
    await s.app.command("/goal Then D");
    await until(() => signals.length === 2);
    const shell = s.app.submit("!sleep 5");
    await until(() => s.screen().includes("sleep 5"));
    expect(signals[1]?.aborted).toBe(true);
    s.term.feed("\x1b");
    await shell;
    await tick();
    await tick();
    expect(s.sent.map((x) => x.check)).toEqual([false, false, true, false, true]);
    expect(s.goals().at(-1)?.kind).toBe("pause");
    expect(s.goals().at(-1)?.payload.reason).toBe("the shell command was stopped with Esc");
  });

  /** 真实会话运行环境:花费上限与完成时审查都由它装配;控制器直接接在 Agent 上。 */
  async function runtimeScene(replies: Reply[], defaults: Preset, price?: Price) {
    tmp = mkdtempSync(join(tmpdir(), "clarook-goal-"));
    const dir = tmp;
    const { provider, sent } = scripted(replies);
    const choice = {
      model: "m",
      providerName: "p",
      contextWindow: 100000,
      provider,
      ...(price && { price }),
    };
    const boot: Bootstrap = {
      config: { default: "p/m", providers: {} },
      configCreated: false,
      refreshCatalog: () => {},
      settingsFor: () => boot.settings,
      choose: () => choice,
      chooseOrNone: () => choice,
      resolve: (value) => value,
      settings: { listModels: () => [], switchModel: () => choice, setKey() {}, setDefault() {} },
    };
    const log = new EventLog(join(dir, "s.jsonl"));
    const sessions = new TaskSessions(log);
    const runtime = await prepareSessionRuntime({
      onContinuationError(error) {
        throw error;
      },
      boot,
      args: applyPreset(parseCommonArgs([]), { default: "p/m", providers: {}, defaults }, dir),
      sessions,
      sessionFile: join(dir, "s.jsonl"),
      entryCwd: dir,
    });
    if (!runtime) throw new Error("Expected a prepared runtime");
    let goal!: GoalController;
    const agent = new Agent({
      log,
      provider,
      tasks: sessions,
      resolveModel: runtime.resolveModel,
      tools: runtime.tools,
      slots: runtime.slots,
      beforeIdle: runtime.review.beforeIdle,
      onRun: (notice) => goal.onRun(notice),
      onContinuationError(error) {
        throw error;
      },
    });
    goal = new GoalController({ log, agent, tasks: sessions });
    runtime.activate();
    runtime.bindAgent(agent);
    const start = async (condition: string) => {
      goal.set(condition);
      return agent.prompt(condition);
    };
    return { log, sent, agent, goal, runtime, start };
  }

  it("不可能就结束并留下理由;花费上限停住一轮就暂停,不再评估;审查有异议时本轮内继续,轮末才评估", async () => {
    const impossible = await runtimeScene(
      [say("there is no network"), verdict(false, "no network access", true)],
      {},
    );
    await impossible.start("Download the file");
    await until(() => impossible.goal.state?.phase === "ended");
    await tick();
    expect(impossible.sent).toHaveLength(2);
    expect(impossible.goal.state).toMatchObject({
      ended: "impossible",
      reason: "no network access",
    });
    await impossible.runtime.dispose();

    const capped = await runtimeScene(
      [
        call("read", { path: "s.jsonl" }, 1000),
        say("read it", 1000),
        verdict(false, "not yet", false, 1000),
        call("read", { path: "s.jsonl" }, 1000),
      ],
      { maxCost: 0.035 },
      { input: 10, output: 0 },
    );
    await capped.start("Read everything");
    await until(() => capped.goal.state?.phase === "paused");
    await tick();
    expect(capped.sent).toHaveLength(4);
    expect(capped.goal.state?.reason).toBe(
      "the turn stopped: cost limit $0.035 reached (estimated $0.04)",
    );
    await capped.runtime.dispose();

    const reviewed = await runtimeScene(
      [
        call("write", { path: "x.txt", content: "one\n" }),
        say("done"),
        call("bash", { command: "wc -l x.txt" }),
        say(
          JSON.stringify({
            done: false,
            feedback: "x.txt has one line; the task asks for two",
            checklist: [{ requirement: "two lines", met: false, evidence: "ran wc -l" }],
          }),
        ),
        say("fixed"),
        verdict(true, "two lines now"),
      ],
      { review: "changes" },
    );
    await reviewed.start("Write x.txt with two lines");
    await until(() => reviewed.goal.state?.phase === "ended");
    await tick();
    // 审查者的两次请求与主会话接着的一步都在评估之前;评估只有一次,在最后。
    expect(reviewed.sent.map((x) => x.check)).toEqual([false, false, false, false, false, true]);
    expect(reviewed.goal.state?.round).toBe(1);
    await reviewed.runtime.dispose();
  });

  it("后台子任务还在跑时不评估;它的回报开的那一轮结束后才评估", async () => {
    const log = new EventLog();
    log.append({ type: "session/start", at: "t", model: "m", system: "system" });
    const tasks = new TaskSessions(log);
    const releases: (() => void)[] = [];
    const gates = [0, 1, 2].map(() => new Promise<void>((resolve) => releases.push(resolve)));
    const release = () => releases.shift()?.();
    const childModel = testModel({
      model: "child",
      async complete() {
        await gates.shift();
        return say("CHILD_REPORT");
      },
    });
    const onContinuationError = (error: unknown) => {
      throw error;
    };
    const task = tasks.tool({
      onContinuationError,
      tools: [],
      model: childModel,
      types: { default: { description: "Fixture child", model: childModel.modelLocator } },
      modelFor: () => childModel,
    });
    const { provider, sent } = scripted([
      call("task", { task: "investigate", background: true }),
      say("waiting for the report"),
      say("the report is in"),
      verdict(true, "the report answers it"),
      call("task", { task: "investigate again", background: true }),
      say("waiting again"),
      verdict(true, "the second report answers it"),
      call("task", { task: "investigate a third time", background: true }),
      say("waiting a third time"),
      say("the third report is in"),
      verdict(true, "the third report answers it"),
    ]);
    let goal!: GoalController;
    const agent = new Agent({
      log,
      tasks,
      provider,
      tools: [task],
      onContinuationError,
      onRun: (notice) => goal.onRun(notice),
    });
    goal = new GoalController({ log, agent, tasks });
    goal.set("Get the report");
    await agent.prompt("Get the report");
    await until(() => goal.state?.waiting === true);
    expect(sent.filter((x) => x.check)).toEqual([]);
    release();
    await until(() => goal.state?.phase === "ended");
    await tasks.waitForIdle();
    expect(sent.map((x) => x.check)).toEqual([false, false, false, true]);
    const report = log.events.findIndex((e) => e.type === "task/report");
    const side = log.events.findIndex((e) => e.type === "request" && e.reason === "side");
    expect(report).toBeGreaterThan(0);
    expect(side).toBeGreaterThan(report);
    expect(goal.state).toMatchObject({ ended: "met", round: 2 });
    // notify:回报只投递,没有回合跟上;子任务都结束、会话空闲时补评一次,不多开一轮。
    tasks.configure({ completion: "notify" });
    goal.set("Get the second report");
    await agent.prompt("Get the second report");
    await until(() => goal.state?.waiting === true);
    release();
    await until(() => goal.state?.phase === "ended");
    await tasks.waitForIdle();
    expect(sent.map((x) => x.check)).toEqual([false, false, false, true, false, false, true]);
    expect(goal.state).toMatchObject({ ended: "met", round: 1 });
    // continue:等回报时用户跑的本地工作被 Esc 停下,内核扣住回报、不开回合。
    // 回报没投递就不评估,目标仍在等;下一条用户消息带着回报开一轮,那一轮结束后才评估。
    tasks.configure({ completion: "continue" });
    goal.set("Get the third report");
    await agent.prompt("Get the third report");
    await until(() => goal.state?.waiting === true);
    const local = agent.runLocal(
      (signal) => new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve())),
    );
    await tick();
    agent.interrupt();
    await local;
    release();
    await tasks.waitForIdle();
    await tick();
    await tick();
    expect(tasks.pendingReports).toBe(true);
    expect(sent.filter((x) => x.check)).toHaveLength(2);
    expect(goal.state).toMatchObject({ phase: "active", waiting: true });
    await agent.prompt("Any news?");
    await until(() => goal.state?.phase === "ended");
    expect(sent.slice(7).map((x) => x.check)).toEqual([false, false, false, true]);
    expect(goal.state).toMatchObject({ ended: "met", round: 2 });
  });
  it("评估与旁问同时在路上:先开问的一方不一定先写进日志,各自的失败仍记在各自的请求上", async () => {
    // 拦住下一次 direct 解析(旁问或评估),直到 release。
    let held: { release?: () => void } | undefined;
    const hold = (reason: string) => {
      const h = held;
      if (reason !== "direct" || !h || h.release) return undefined;
      return new Promise<void>((resolve) => {
        h.release = resolve;
      });
    };
    const fail = async (): Promise<AssistantTurn> => {
      throw new ProviderError("400 bad request", { status: 400, retryable: false });
    };
    const s = boot(
      [say("round one"), fail, fail, say("round two"), verdict(true, "done"), fail],
      undefined,
      hold,
    );
    const asked = (index: unknown) => {
      const e = typeof index === "number" ? s.log.events[index] : undefined;
      return e?.type === "request" ? e.body?.tail.at(-1) : undefined;
    };
    const btws = () =>
      s.log.events.filter(
        (e): e is Extract<AgentEvent, { type: "ext/event" }> =>
          e.type === "ext/event" && e.source === "btw",
      );
    // 评估先开问、解析慢;旁问后开问却先写进日志,先失败。
    held = {};
    await s.app.command("/goal Make X");
    await until(() => held?.release !== undefined);
    await s.app.command("/btw first?");
    await until(() => btws().length === 1);
    held.release?.();
    await until(() => s.goals().at(-1)?.kind === "pause");
    expect(asked(s.goals().at(-1)?.payload.request)).toEqual({
      role: "user",
      content: goalCheckPrompt("Make X"),
    });
    expect(asked(btws()[0]?.payload.request)).toEqual({
      role: "user",
      content: `${SIDE_PROMPT}first?`,
    });
    // 反过来:旁问先开问、解析慢;下一轮的评估后开问却先写进日志。
    held = {};
    await s.app.command("/btw second?");
    await until(() => held?.release !== undefined);
    await s.app.submit("go on");
    await until(() => s.goals().at(-1)?.kind === "end");
    held.release?.();
    await until(() => btws().length === 2);
    expect(asked(btws()[1]?.payload.request)).toEqual({
      role: "user",
      content: `${SIDE_PROMPT}second?`,
    });
  });
});
