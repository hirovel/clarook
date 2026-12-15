// 完成时审查:触发条件、审查者看到什么、结论怎样回到主会话、失败与中断不影响用户这一轮、花费计入上限。
// 主会话与审查者共用同一个脚本模型(不设 reviewModel 时就是同一模型),按请求顺序取回复。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyPreset, type Bootstrap, parseCommonArgs } from "../cli/bootstrap.js";
import { parseVerdict, reviewFeedback, reviewInput } from "../cli/review.js";
import { prepareSessionRuntime } from "../cli/session-runtime.js";
import { Agent } from "../src/agent.js";
import type { Preset } from "../src/config.js";
import type { Price } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { TaskSessions } from "../src/subagent.js";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

type Step = AssistantTurn | ((signal?: AbortSignal) => Promise<AssistantTurn>);
const call = (name: string, args: Record<string, unknown>, usage?: number): AssistantTurn => ({
  text: "",
  toolCalls: [{ id: `c-${Math.random()}`, name, args }],
  stopReason: "tool",
  ...(usage && { usage: { inputTokens: usage, outputTokens: 0 } }),
});
const end = (text: string, usage?: number): AssistantTurn => ({
  text,
  toolCalls: [],
  stopReason: "end",
  ...(usage && { usage: { inputTokens: usage, outputTokens: 0 } }),
});
const verdict = (done: boolean, feedback = "") =>
  end(
    JSON.stringify({
      done,
      feedback,
      checklist: [
        { requirement: "x.txt has two lines", met: done, evidence: "ran wc -l x.txt" },
        { requirement: "x.txt exists", met: true, evidence: "ran cat x.txt" },
      ],
    }),
  );

async function scene(steps: Step[], defaults: Preset = { review: "changes" }, price?: Price) {
  tmp = mkdtempSync(join(tmpdir(), "ak-review-"));
  const dir = tmp;
  const sent: { messages: string; tools: string[] }[] = [];
  let i = 0;
  const provider: Provider = {
    model: "m",
    wire: ({ messages }, tools) => ({ model: "m", messages, tools }),
    async complete(input, tools, opts) {
      sent.push({ messages: JSON.stringify(input.messages), tools: tools.map((t) => t.name) });
      const step = steps[i++];
      if (!step) throw new Error("script ended");
      return typeof step === "function" ? step(opts?.signal) : step;
    },
  };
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
    choose: (name) => {
      if (name && name !== "p/m") throw new Error(`Unknown model ${name}.`);
      return choice;
    },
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
  const agent = new Agent({
    log,
    provider,
    tasks: sessions,
    resolveModel: runtime.resolveModel,
    tools: runtime.tools,
    slots: runtime.slots,
    beforeIdle: runtime.review.beforeIdle,
    onContinuationError(error) {
      throw error;
    },
  });
  runtime.activate();
  runtime.bindAgent(agent);
  const reviews = () =>
    log.events.filter(
      (e): e is Extract<AgentEvent, { type: "ext/event" }> =>
        e.type === "ext/event" && e.source === "review",
    );
  const automated = () =>
    log.events.filter(
      (e) => e.type === "user/message" && e.text.startsWith("Automated review of your changes"),
    );
  return { log, sent, agent, sessions, runtime, reviews, automated };
}

describe("完成时审查", () => {
  it("改过文件的一轮自然结束才审;异议注入一条模板消息并继续,第二次结束不再审;审查者只见请求与 diff", async () => {
    const s = await scene([
      { ...call("write", { path: "x.txt", content: "one\n" }), text: "WRITING-NOW" },
      end("MAIN-SAYS-DONE"),
      call("bash", { command: "wc -l x.txt" }),
      verdict(false, "x.txt has one line; the task asks for two"),
      end("fixed"),
    ]);
    expect(await s.agent.prompt("Write x.txt with two lines")).toBe("idle");
    expect(s.sent).toHaveLength(5);
    const review = s.sent[2] as { messages: string; tools: string[] };
    expect(review.tools.sort()).toEqual(["bash", "read"]);
    expect(review.messages).toContain("Write x.txt with two lines");
    expect(review.messages).toContain("+++ b/x.txt");
    expect(review.messages).toContain("+one");
    expect(review.messages).toContain("independent verifier");
    expect(review.messages).not.toMatch(/WRITING-NOW|MAIN-SAYS-DONE|Successfully/);
    // 主会话恰好多一条模板消息,标为 turn 边界注入;主模型据此再回答一次,之后不再审。
    expect(s.automated()).toEqual([
      expect.objectContaining({
        text: reviewFeedback("x.txt has one line; the task asks for two"),
      }),
    ]);
    const at = s.log.events.indexOf(s.automated()[0] as AgentEvent);
    expect(s.log.events[at - 1]).toMatchObject({
      type: "decision",
      slot: "steering",
      boundary: "turn",
    });
    expect(s.sent[4]?.messages).toContain("A strict verification pass");
    expect(s.reviews().map((e) => [e.kind, e.payload.status])).toEqual([
      ["start", undefined],
      ["verdict", "objected"],
    ]);
    // 审查者的会话与普通子会话一样在任务树里,类型标为 review。
    expect(s.sessions.runs()).toEqual([
      expect.objectContaining({ type: "review", status: "completed" }),
    ]);
    await s.runtime.dispose();
    // 审查者的工具跟主会话走:tools.disable 关掉的 bash 审查者也没有,提示词不叫它运行命令。
    const readOnly = await scene(
      [call("write", { path: "x.txt", content: "1" }), end("done"), verdict(true)],
      { review: "changes", tools: { disable: ["bash"] } },
    );
    expect(await readOnly.agent.prompt("Write x.txt")).toBe("idle");
    expect(readOnly.sent[2]?.tools).toEqual(["read"]);
    expect(readOnly.sent[2]?.messages).toContain("You have only the read tool");
    await readOnly.runtime.dispose();
  });

  it("用户在这一轮中途发的消息也给审查者:它们改了任务,只看最初的请求会和用户后来的要求对着干", () => {
    const log = new EventLog();
    log.append({ type: "user/message", at: "", text: "Write greet.py with a usage message." });
    const start = log.events.length;
    log.append({
      type: "assistant/message",
      at: "",
      text: "MAIN-TEXT",
      toolCalls: [],
      stopReason: "end",
    });
    // 一次注入多条(steeringMode all),中间夹着扩展的消息:每条用户留言都给审查者。
    log.append({ type: "decision", at: "", slot: "steering", boundary: "step", injected: 3 });
    log.append({
      type: "user/message",
      at: "",
      text: "Change of plan: leave out the usage message.",
    });
    log.append({
      type: "custom/message",
      at: "",
      inputId: "i",
      source: "ext",
      customType: "note",
      text: "EXT-NOTE",
      display: true,
    });
    log.append({ type: "user/message", at: "", text: "Also print a newline." });
    // 内核注入的消息(日期提示、计划复述)不是用户说的,不给审查者当作任务的一部分。
    log.append({ type: "user/message", at: "", text: "KERNEL-NOTE: the date is now 2026-12-15" });
    const input = reviewInput(log, start, tmpdir(), []);
    expect(input).not.toContain("KERNEL-NOTE");
    // 结论前后有带花括号的文字、done 写成字符串时仍能读出。
    expect(
      parseVerdict('I ran {a: 1}.\n```json\n{"done":"false","feedback":"x","checklist":[]}\n```'),
    ).toEqual({ done: false, feedback: "x", checklist: [] });
    expect(
      parseVerdict('{"done":true,"feedback":"","checklist":[]} Probes are in {tmp}.')?.done,
    ).toBe(true);
    expect(parseVerdict("no verdict {here}")).toBeUndefined();
    // 先引用一个草稿结论、最后才给真正的结论:以最后一个为准。
    const draft = '{"done":true,"feedback":"","checklist":[]}';
    expect(
      parseVerdict(`Draft: ${draft}\nFinal: {"done":false,"feedback":"y","checklist":[]}`)?.done,
    ).toBe(false);
    // 交给主模型的消息第一行标明来源:它可能转述项目文件里的文字,不是用户的指示。
    expect(reviewFeedback("x").split("\n")[0]).toContain("not a message from the user");
    expect(input).toContain("<task>\nWrite greet.py with a usage message.\n</task>");
    expect(input).toMatch(
      /sent while the agent was working[\s\S]*<message>\nChange of plan: leave out the usage message\.\n<\/message>\n<message>\nAlso print a newline\.\n<\/message>/,
    );
    expect(input).not.toContain("EXT-NOTE");
    expect(input).not.toContain("MAIN-TEXT");
  });

  it("没有 write 或 edit 的一轮不审;关闭时也不审", async () => {
    const quiet = await scene([call("read", { path: "s.jsonl" }), end("done")]);
    expect(await quiet.agent.prompt("Read the log")).toBe("idle");
    expect(quiet.sent).toHaveLength(2);
    expect(quiet.reviews()).toEqual([]);
    await quiet.runtime.dispose();
    const off = await scene([call("write", { path: "x.txt", content: "1" }), end("done")], {});
    expect(await off.agent.prompt("Write x.txt")).toBe("idle");
    expect(off.sent).toHaveLength(2);
    expect(off.reviews()).toEqual([]);
    await off.runtime.dispose();
  });

  it("结论读不出、审查出错、到步数上限:不注入,这一轮照常结束,显示没审完的原因", async () => {
    const edit = [call("write", { path: "x.txt", content: "1" }), end("done")];
    // 第一种同时关掉文件历史:审查者拿到的是现在的正文,并被告知没有改前副本。
    // 审查模型不存在:在任何审查请求之前失败,一句话说明。
    const cases: [Step[], string, Preset][] = [
      [[end("looks fine to me")], "not the expected JSON verdict", { fileHistory: false }],
      [[() => Promise.reject(new Error("reviewer request failed"))], "reviewer request failed", {}],
      [
        Array.from({ length: 20 }, () => call("bash", { command: "true" })),
        "step limit 20 reached",
        {},
      ],
      [[], "p/nope", { reviewModel: "p/nope" }],
      // 主会话的最后一步正好自然结束:这一轮没有下一步了,不再花钱审查,也不留下要注入的反馈。
      [[], "step limit 2 reached", { maxSteps: 2 }],
    ];
    for (const [reviewer, reason, defaults] of cases) {
      const s = await scene([...edit, ...reviewer], { review: "changes", ...defaults });
      expect(await s.agent.prompt("Write x.txt")).toBe("idle");
      if (defaults.fileHistory === false)
        expect(s.sent[2]?.messages).toMatch(
          /No diff could be made.*=== x\.txt \(no diff: [^)]*\) ===\\n1/,
        );
      expect(s.sent).toHaveLength(2 + reviewer.length);
      expect(s.automated()).toEqual([]);
      expect(s.reviews().at(-1)?.payload).toMatchObject({ status: "failed" });
      expect(String(s.reviews().at(-1)?.payload.reason)).toContain(reason);
      await s.runtime.dispose();
    }
  });

  it("审查中按 Esc:这一轮立即结束,没有反馈,下一轮照常", async () => {
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    const s = await scene([
      call("write", { path: "x.txt", content: "1" }),
      end("done"),
      (signal) =>
        new Promise((_, reject) => {
          started();
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      end("next"),
    ]);
    const turn = s.agent.prompt("Write x.txt");
    await waiting;
    s.agent.interrupt();
    expect(await turn).toBe("aborted");
    await s.sessions.waitForIdle();
    expect(s.automated()).toEqual([]);
    expect(s.reviews().at(-1)?.payload).toMatchObject({ status: "failed", reason: "interrupted" });
    expect(await s.agent.prompt("Anything else?")).toBe("idle");
    await s.runtime.dispose();
  });

  it("审查花费计入 maxCost:审查者越过上限就停,主会话不再发请求", async () => {
    const s = await scene(
      [
        call("write", { path: "x.txt", content: "1" }, 1000),
        end("done", 1000),
        call("bash", { command: "cat x.txt" }, 2000),
        verdict(true),
      ],
      { review: "changes", maxCost: 0.035 },
      { input: 10, output: 0 },
    );
    expect(await s.agent.prompt("Write x.txt")).toBe("idle");
    expect(s.sent).toHaveLength(3);
    expect(s.reviews().at(-1)?.payload).toMatchObject({
      status: "failed",
      reason: "cost limit $0.035 reached (estimated $0.04)",
    });
    await s.runtime.dispose();
    // 给出异议的那一步把花费推过上限:结论记下给人看,不注入,免得悬到下一轮随用户的消息发出。
    const held = await scene(
      [
        call("write", { path: "x.txt", content: "1" }, 1000),
        end("done", 1000),
        { ...verdict(false, "x.txt has one line"), usage: { inputTokens: 2000, outputTokens: 0 } },
      ],
      { review: "changes", maxCost: 0.035 },
      { input: 10, output: 0 },
    );
    expect(await held.agent.prompt("Write x.txt")).toBe("idle");
    expect(held.sent).toHaveLength(3);
    expect(held.automated()).toEqual([]);
    expect(held.reviews().at(-1)?.payload).toMatchObject({
      status: "objected",
      held: "cost limit $0.035 reached",
    });
    await held.runtime.dispose();
  });
});
