// 循环提示 /loop:到点以一条自动消息开一轮;忙时与 Esc 后只欠一次,空闲后补;出错、上限停下循环;
// 与目标同时开着时目标先;界面停止清掉计时器,重新打开不恢复。全部用假时钟。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyPreset, type Bootstrap, parseCommonArgs } from "../cli/bootstrap.js";
import { isLoopRun, LoopController, loopText } from "../cli/loop.js";
import type { Skill } from "../cli/prompt.js";
import { prepareSessionRuntime } from "../cli/session-runtime.js";
import type { PromptTemplate } from "../cli/templates.js";
import { createTuiApp } from "../cli/tui-app.js";
import { Agent } from "../src/agent.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { ProviderError } from "../src/providers/errors.js";
import { TaskSessions } from "../src/subagent.js";
import { tick, until } from "./helpers/async.js";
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
const verdict = (met: boolean, reason: string) =>
  say(JSON.stringify({ met, impossible: false, reason }));
function deferred() {
  let resolve = (_: AssistantTurn) => {};
  const promise = new Promise<AssistantTurn>((r) => {
    resolve = r;
  });
  return { reply: (() => promise) as Reply, resolve };
}
const hang: Reply = (signal) =>
  new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));

const settle = async () => {
  for (let i = 0; i < 6; i++) await tick();
};

/** 假时钟:advance 按到点顺序逐个触发,每次触发后让异步工作跑完。 */
function fakeClock() {
  let t = 0;
  let behind = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => t + behind,
    /** 时钟相对计时器偏开这么多毫秒。 */
    skew: (ms: number) => {
      behind = ms;
    },
    setTimer(run: () => void, delayMs: number) {
      const id = seq++;
      timers.set(id, { at: t + delayMs, run });
      return { clear: () => void timers.delete(id) };
    },
    pending: () => timers.size,
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next || next[1].at > end) break;
        t = next[1].at;
        timers.delete(next[0]);
        next[1].run();
        await settle();
      }
      t = end;
      await settle();
    },
  };
}

type Sent = { last: string; kind: "loop" | "check" | "other" };
function scripted(replies: Reply[]) {
  const sent: Sent[] = [];
  const provider: Provider = {
    model: "m",
    async complete(input, _tools, opts) {
      const last = JSON.stringify(input.messages.at(-1));
      sent.push({
        last,
        kind: last.includes("[Loop #") ? "loop" : last.includes("Goal check") ? "check" : "other",
      });
      const next = replies.shift();
      if (!next) throw new Error("no scripted reply");
      return typeof next === "function" ? next(opts?.signal) : next;
    },
  };
  return { provider, sent };
}

const review: PromptTemplate = {
  name: "review-pr",
  description: "",
  body: "Review PR $1.",
  path: "review-pr.md",
};
const deploy: Skill = {
  name: "deploy",
  description: "",
  path: "deploy/SKILL.md",
  dir: "deploy",
  body: "Ship it.",
  disableModelInvocation: true,
};

function boot(replies: Reply[], log = new EventLog(), clock = fakeClock()) {
  const { provider, sent } = scripted(replies);
  const term = new VirtualTerminal(110, 30);
  const app = createTuiApp({
    terminal: term,
    log,
    provider,
    tools: [],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "sys",
    price: { input: 10, output: 10 },
    onExit: () => {},
    clock,
    templates: [review],
    skills: [deploy],
  });
  const screen = () => app.lines(110).map(stripAnsi).join("\n");
  const loopEvents = () =>
    log.events.filter(
      (e): e is Extract<AgentEvent, { type: "ext/event" }> =>
        e.type === "ext/event" && e.source === "loop",
    );
  const goals = () =>
    log.events.filter(
      (e): e is Extract<AgentEvent, { type: "ext/event" }> =>
        e.type === "ext/event" && e.source === "goal",
    );
  return { app, term, log, sent, clock, screen, loopEvents, goals };
}

describe("循环提示", () => {
  it("立即跑一次,之后每个间隔一次;跨两个到点的一轮之后只补一次;停下后无计时器;界面停止清掉计时器,重新打开不恢复", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-loop-"));
    const file = join(tmp, "s.jsonl");
    const long = deferred();
    const s = boot(
      [say("r1", 1000), say("r2", 1000), long.reply, say("r3", 1000), say("first run of loop 2")],
      new EventLog(file),
    );
    await s.app.command("/loop 5m check X");
    await until(() => s.sent.length === 1);
    // 用户自己写的提示:以普通 user 消息到达模型,不带扩展数据的前言。
    expect(s.sent[0]?.last).toBe(
      JSON.stringify({ role: "user", content: loopText(1, "5m", "check X") }),
    );
    await settle();
    expect(s.screen()).toContain("Loop #1 · next in 5m · /loop for details");
    await s.clock.advance(299_999);
    expect(s.sent).toHaveLength(1);
    await s.clock.advance(1);
    expect(s.sent).toHaveLength(2);
    expect(s.sent[1]?.kind).toBe("loop");
    // 一轮跨过 600 s 与 900 s 两个到点:不插话,结束后只补一次。
    const turn = s.app.submit("long task");
    await until(() => s.sent.length === 3);
    await s.clock.advance(600_000);
    expect(s.sent).toHaveLength(3);
    expect(s.screen()).toContain("Loop #1 · due · runs when the session is idle");
    long.resolve(say("long done"));
    await turn;
    await settle();
    expect(s.sent.map((x) => x.kind)).toEqual(["loop", "loop", "other", "loop"]);
    // 下一个到点从上一个到点往后排(1200 s),不是从补跑的时刻。
    await s.clock.advance(1000);
    expect(s.sent).toHaveLength(4);
    // 对话、浮层与管线图。
    const screen = s.screen();
    expect(screen).toContain("Loop #1 started · every 5m: check X");
    // 对话里画成自动的一行,不画成用户打的输入。
    expect(screen).toContain("automated loop message · [Loop #1 · every 5m] check X");
    expect(screen).not.toContain("› [Loop #1");
    await s.app.command("/loop");
    const overlay = s.app.dialogLines().map(stripAnsi).join("\n");
    expect(overlay).toContain("#1 · every 5m · next in");
    expect(overlay).toContain("fired 3× · 3 requests · 3.0k tokens in · 0 out · ≈$0.03");
    expect(overlay).toContain("check X");
    s.app.dialogInput("\x1b");
    await s.app.command("/pipeline");
    expect(s.app.dialogLines().map(stripAnsi).join("\n")).toContain("1 loop · every 5m");
    s.app.dialogInput("\x1b");
    // 停下:一小时内没有请求,假时钟上没有挂着的计时器。
    await s.app.command("/loop stop 1");
    expect(s.screen()).toContain("Loop #1 stopped with /loop stop");
    await s.clock.advance(3_600_000);
    expect(s.sent).toHaveLength(4);
    expect(s.clock.pending()).toBe(0);
    expect(s.screen()).not.toMatch(/Loop #1 · next/);
    // 再开一个,界面停止时计时器全部清掉;重新打开不建计时器、不发请求,只说明一行。
    await s.app.command("/loop 1h second");
    await until(() => s.sent.length === 5);
    await settle();
    expect(s.clock.pending()).toBeGreaterThan(0);
    s.app.stop();
    expect(s.clock.pending()).toBe(0);
    await s.log.checkpoint();
    const reopened = boot([], EventLog.load(file));
    await reopened.clock.advance(7_200_000);
    expect(reopened.sent).toEqual([]);
    expect(reopened.clock.pending()).toBe(0);
    expect(reopened.screen()).toContain(
      "Loop #2 ended with the previous run · /loop INTERVAL PROMPT starts one again",
    );
    expect(reopened.screen()).toContain("automated loop message · [Loop #2 · every 1h] second");
    expect(reopened.screen()).not.toContain("› [Loop #2");
    await reopened.app.command("/loop");
    expect(reopened.app.dialogLines().map(stripAnsi).join("\n")).toContain("No loop is running.");
  });

  it("不合格的间隔与不能自动运行的斜杠提示被拒,不建计时器也不记事件;模板每次到点展开;换到历史别处时循环停下", async () => {
    const s = boot([say("plain"), say("r1"), say("r2"), say("r3"), say("one too many")]);
    await s.app.submit("hello");
    expect(s.clock.pending()).toBe(0);
    for (const [command, reason] of [
      ["/loop 30s X", "at least 60s"],
      ["/loop 5 X", "needs a whole number and a unit"],
      ["/loop 25h X", "at most 24h"],
      ["/loop 5m /compact", "/compact is a command"],
      ["/loop 5m /deploy now", "/deploy is marked disable-model-invocation"],
    ] as const) {
      await s.app.command(command);
      expect(s.screen()).toContain(reason);
    }
    expect(s.clock.pending()).toBe(0);
    expect(s.loopEvents()).toEqual([]);
    expect(s.sent).toHaveLength(1);
    await s.app.command("/loop 10m /review-pr 7");
    await until(() => s.sent.length === 2);
    await settle();
    await s.clock.advance(600_000);
    // 时钟比计时器慢一点(计时器早响、系统时间回拨):到点只跑一次。
    s.clock.skew(-100);
    await s.clock.advance(600_000);
    const body = JSON.stringify({ role: "user", content: loopText(1, "10m", "Review PR 7.") });
    expect(s.sent.slice(1).map((x) => x.last)).toEqual([body, body, body]);
    s.app.agent.selectHistory(
      s.log.events.findIndex((e) => e.type === "assistant/message" && e.text === "plain"),
    );
    await settle();
    expect(s.loopEvents().at(-1)?.payload.reason).toBe(
      "the session moved to another point in its history",
    );
    expect(s.clock.pending()).toBe(0);
  });

  it("Esc 只暂停:到点不发,用户下一轮自然结束后补一次;循环开的一轮出错就停下这个循环", async () => {
    const s = boot([
      hang,
      say("user turn"),
      async () => {
        throw new ProviderError("400 bad request", { status: 400, retryable: false });
      },
      say("sweep 1"),
      say("mine"),
      say("sweep 2"),
    ]);
    await s.app.command("/loop 5m tidy up");
    await until(() => s.sent.length === 1);
    await s.app.command("/stop");
    await settle();
    expect(s.loopEvents().map((e) => e.kind)).toEqual(["start", "fire"]);
    await s.clock.advance(300_000);
    expect(s.sent).toHaveLength(1);
    expect(s.screen()).toContain("Loop #1 · paused · your next message resumes it");
    await s.app.submit("back again");
    await until(() => s.sent.length === 3);
    expect(s.sent.map((x) => x.kind)).toEqual(["loop", "other", "loop"]);
    await until(() => s.loopEvents().at(-1)?.kind === "stop");
    expect(String(s.loopEvents().at(-1)?.payload.reason)).toMatch(
      /^its run failed: .*400 bad request/,
    );
    expect(s.screen()).toContain("Loop #1 stopped: its run failed");
    await s.clock.advance(3_600_000);
    expect(s.sent).toHaveLength(3);
    expect(s.clock.pending()).toBe(0);
    // 自动接续已被撤销而循环不知情(例如换会话已确认、新会话还在准备):到点那次发不出去,
    // fire 后面紧跟一条 refused;下一条消息之后补的那次编号不变,紧挨着它的消息仍画成循环的一轮。
    await s.app.command("/loop 5m sweep");
    await until(() => s.sent.length === 4);
    await settle();
    s.app.agent.pauseBackground();
    await s.clock.advance(300_000);
    expect(s.sent).toHaveLength(4);
    await s.app.submit("back");
    await until(() => s.sent.length === 6);
    await settle();
    expect(
      s
        .loopEvents()
        .filter((e) => e.payload.id === 2)
        .map((e) => `${e.kind} ${e.payload.fired ?? ""}`.trim()),
    ).toEqual(["start", "fire 1", "fire 2", "refused 2", "fire 2"]);
    const events = s.log.events;
    const fires = events.flatMap((e, i) =>
      e.type === "ext/event" && e.source === "loop" && e.kind === "fire" && e.payload.id === 2
        ? [i]
        : [],
    );
    expect(fires.map((i) => isLoopRun(events, i + 1))).toEqual([true, false, true]);
    expect(s.screen()).toContain("automated loop message · [Loop #2 · every 5m] sweep");
    expect(s.screen()).not.toContain("› [Loop #2");
  });

  it("目标与循环同时开着:一次空闲只开一轮,目标先;目标结束后欠着的循环才跑", async () => {
    const first = deferred();
    const s = boot([
      first.reply,
      verdict(false, "not yet"),
      say("continued"),
      verdict(true, "done"),
      say("loop ran"),
      say("h1"),
      hang,
      say("loop ran after clear"),
      say("k1"),
      hang,
      say("next"),
      verdict(true, "k done"),
      say("loop ran after the next message"),
      say("l1"),
      say("no verdict here"),
      say("loop ran while the goal is paused"),
    ]);
    const turn = s.app.command("/goal Finish G");
    await until(() => s.sent.length === 1);
    await s.app.command("/loop 5m report");
    expect(s.sent).toHaveLength(1);
    first.resolve(say("worked"));
    await turn;
    await until(() => s.sent.length === 5);
    await settle();
    expect(s.sent.map((x) => x.kind)).toEqual(["other", "check", "other", "check", "loop"]);
    expect(s.sent).toHaveLength(5);
    // 评估中 /goal clear:目标不再占着这次空闲,欠着的循环立即补跑,不等下一个到点。
    await s.app.command("/goal Then H");
    await until(() => s.sent.length === 7);
    await s.clock.advance(300_000);
    expect(s.sent).toHaveLength(7);
    await s.app.command("/goal clear");
    await until(() => s.sent.length === 8);
    expect(s.sent[7]?.kind).toBe("loop");
    // 空闲时评估中按 Esc:自动工作一并暂停,下一条消息之前不发;那一轮结束后先评估,再补循环。
    await settle();
    await s.app.command("/goal Then K");
    await until(() => s.sent.length === 10);
    await s.clock.advance(300_000);
    s.term.feed("\x1b");
    await until(() => s.screen().includes("Loop #1 · paused · your next message resumes it"));
    await s.clock.advance(600_000);
    expect(s.sent).toHaveLength(10);
    await s.app.submit("go on");
    await until(() => s.sent.length === 13);
    await settle();
    expect(s.sent.slice(8).map((x) => x.kind)).toEqual([
      "other",
      "check",
      "other",
      "check",
      "loop",
    ]);
    // 目标暂停时循环照跑;循环自己的那一轮不算用户的下一条消息,不恢复目标、不评估。
    await s.app.command("/goal Then L");
    await until(() => s.goals().at(-1)?.kind === "pause");
    await s.clock.advance(300_000);
    await until(() => s.sent.length === 16);
    await settle();
    expect(s.sent.slice(13).map((x) => x.kind)).toEqual(["other", "check", "loop"]);
    expect(s.goals().at(-1)?.kind).toBe("pause");
  });

  it("花费上限已到:到点的那一次在发出前被拒,循环停下并说明原因", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-loop-"));
    const dir = tmp;
    const { provider, sent } = scripted([say("spent", 2000)]);
    const choice = {
      model: "m",
      providerName: "p",
      contextWindow: 100000,
      provider,
      price: { input: 10, output: 0 },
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
      onContinuationError() {},
      boot,
      args: applyPreset(
        parseCommonArgs([]),
        { default: "p/m", providers: {}, defaults: { maxCost: 0.015 } },
        dir,
      ),
      sessions,
      sessionFile: join(dir, "s.jsonl"),
      entryCwd: dir,
    });
    if (!runtime) throw new Error("Expected a prepared runtime");
    const clock = fakeClock();
    let loops!: LoopController;
    const agent = new Agent({
      log,
      provider,
      tasks: sessions,
      resolveModel: runtime.resolveModel,
      tools: runtime.tools,
      slots: runtime.slots,
      onRun: (notice) => loops.onRun(notice),
      onContinuationError() {},
    });
    loops = new LoopController({ log, agent, now: clock.now, setTimer: clock.setTimer });
    runtime.activate();
    runtime.bindAgent(agent);
    expect(await agent.prompt("spend")).toBe("idle");
    loops.start({ intervalMs: 300_000, label: "5m", prompt: "again" });
    await until(() =>
      log.events.some((e) => e.type === "ext/event" && e.source === "loop" && e.kind === "stop"),
    );
    expect(sent).toHaveLength(1);
    const stop = [...log.events]
      .reverse()
      .find((e) => e.type === "ext/event" && e.source === "loop");
    expect(stop?.type === "ext/event" && String(stop.payload.reason)).toMatch(
      /^its run failed: .*has reached maxCost/,
    );
    // 那句“你的消息留在对话里”是说给亲手发消息的用户的,循环的一次不加。
    expect(stop?.type === "ext/event" && String(stop.payload.reason)).not.toContain(
      "stays in the conversation",
    );
    await clock.advance(3_600_000);
    expect(sent).toHaveLength(1);
    expect(clock.pending()).toBe(0);
    await runtime.dispose();
  });
});
