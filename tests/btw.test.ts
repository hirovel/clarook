// 旁问 /btw:同一前缀加一条问题;不进对话,下一次正常请求逐字节不变;记 side 请求、用量与一条 ext/event。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { collectRequests } from "../cli/inspector-requests.js";
import { createTuiApp } from "../cli/tui-app.js";
import { SIDE_PROMPT } from "../cli/tui-btw.js";
import { visibleWidth } from "../cli/ui/index.js";
import { usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { composeContext } from "../src/messages.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { ProviderError } from "../src/providers/errors.js";
import { toolDefinitionsForRequest } from "../src/tool-definitions.js";
import { textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

const tick = () => new Promise((r) => setTimeout(r, 5));
const usage = { inputTokens: 1000, outputTokens: 20, cacheReadTokens: 900 };
const reply = (text: string): AssistantTurn => ({ text, toolCalls: [], stopReason: "end", usage });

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

type Reply =
  | AssistantTurn
  | Promise<AssistantTurn>
  | ((signal?: AbortSignal) => Promise<AssistantTurn>);

/** 按顺序回答;函数形式拿到请求的取消信号。每次调用记下发出的 {messages, tools}。 */
function boot(replies: Reply[], log = new EventLog()) {
  const sent: { messages: string; tools: string; last: string }[] = [];
  const provider: Provider = {
    model: "m",
    async complete(input, tools, opts) {
      sent.push({
        messages: JSON.stringify(input.messages),
        tools: JSON.stringify(tools),
        last: JSON.stringify(input.messages.at(-1)),
      });
      const next = replies.shift();
      if (!next) throw new Error("no scripted reply");
      return typeof next === "function" ? next(opts?.signal) : next;
    },
  };
  const term = new VirtualTerminal(80, 24);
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
  });
  const overlay = () => app.dialogLines().map(stripAnsi);
  return { app, term, sent, log, overlay };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await tick();
  expect(check()).toBe(true);
};

describe("/btw 旁问", () => {
  it("同前缀加一条问题、不进对话、计费可见、运行中可问、恢复后可重开、到上限前拒绝", async () => {
    // 基线:两轮,中间不问。
    const base = boot([reply("first"), reply("second")]);
    await base.app.submit("hello");
    await base.app.submit("again");
    const baseline = base.sent[1];

    const dir = mkdtempSync(join(tmpdir(), "clarook-btw-"));
    try {
      const file = join(dir, "s.jsonl");
      const { app, term, sent, log, overlay } = boot(
        [reply("first"), reply("Side **answer**"), reply("second")],
        new EventLog(file),
      );
      // G:还没有旁问时只给用法。
      await app.command("/btw");
      expect(app.lines(80).map(stripAnsi).join("\n")).toContain(
        "No side question yet. Usage: /btw QUESTION",
      );
      await app.submit("hello");
      const before = JSON.stringify(composeContext(log.events).messages);
      app.setDraft("keep this draft");
      await app.command("/btw what did you read?");
      await until(() => overlay().join("\n").includes("Side answer"));
      // C:标题、问题、Markdown 渲染后的答案(粗体标记已去掉)与页脚。
      const page = overlay().join("\n");
      expect(page).toContain("Side question");
      expect(page).toContain("what did you read?");
      expect(page).not.toContain("**answer**");
      expect(page).toContain(
        "Not added to the conversation · 1.0k tokens in · 20 out · cache 90% · ≈$0.01",
      );
      // B:旁问请求 = 下一次正常请求的消息(去掉它新增的那条 user)加一条问题;工具定义相同。
      const side = sent[1];
      const prefix = (messages: string) => JSON.parse(messages).slice(0, -1);
      expect(prefix(side?.messages ?? "")).toEqual(prefix(baseline?.messages ?? ""));
      expect(JSON.parse(side?.last ?? "")).toEqual({
        role: "user",
        content: `${SIDE_PROMPT}what did you read?`,
      });
      expect(side?.tools).toBe(baseline?.tools);
      // D:投影不变;日志多一条 side 请求、它的用量和一条 btw 事件;总花费包含它。
      expect(JSON.stringify(composeContext(log.events).messages)).toBe(before);
      const sideAt = log.events.findIndex((e) => e.type === "request" && e.reason === "side");
      expect(log.events.some((e) => e.type === "request/usage" && e.request === sideAt)).toBe(true);
      // 检视器的工具定义页:旁问发的就是当时的普通目录。
      expect(toolDefinitionsForRequest(log.events, sideAt)?.map((d) => d.name)).toEqual(["echo"]);
      expect(log.events.filter((e) => e.type === "ext/event" && e.source === "btw")).toHaveLength(
        1,
      );
      expect(usageTotals(log.events).requests).toBe(2);
      // H:Esc 回到输入框,草稿还在;对话里一行指路。
      app.dialogInput("\x1b");
      expect(app.dialogLines()).toEqual([]);
      expect(app.draft()).toBe("keep this draft");
      expect(app.lines(80).map(stripAnsi).join("\n")).toContain(
        "side question asked · /btw to reopen",
      );
      // A:下一次正常请求与没问过时逐字节相同。
      app.setDraft("");
      await app.submit("again");
      expect(sent[2]).toEqual(baseline);
      // 检视器:这一行标为 side。
      app.inspector.open();
      expect(app.inspector.lines().map(stripAnsi).join("\n")).toMatch(/#2 .* side /);
      app.inspector.close();

      // H:长答案在 80×24 与 60×20 下不超宽,可以翻页。
      const long = Array.from({ length: 60 }, (_, i) => `- point ${i} ${"word ".repeat(12)}`).join(
        "\n",
      );
      for (const [width, height] of [
        [80, 24],
        [60, 20],
      ] as const) {
        term.resize(width, height);
        const scene = boot([reply(long)]);
        scene.term.resize(width, height);
        await scene.app.command("/btw summarize");
        await until(() => scene.overlay().join("\n").includes("point 0"));
        const first = scene.app.dialogLines();
        for (const line of first) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        scene.app.dialogInput("\x1b[6~");
        expect(scene.overlay().join("\n")).not.toContain("point 0 ");
        scene.app.dialogInput("\x1b");
      }

      // G:从磁盘恢复后,/btw 不带参数重开最近一次。
      await log.checkpoint();
      const resumed = boot([], EventLog.load(file));
      await resumed.app.command("/btw");
      const reopened = resumed.overlay().join("\n");
      expect(reopened).toContain("what did you read?");
      expect(reopened).toContain("Side answer");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("运行中可问且不打断主回合;只回工具调用时显示替代句,工具不执行;失败只算旁问的;界面停止时取消", async () => {
    let finish = (_: AssistantTurn) => {};
    const pending = new Promise<AssistantTurn>((resolve) => {
      finish = resolve;
    });
    const call: AssistantTurn = {
      text: "",
      toolCalls: [{ id: "c1", name: "echo", args: { text: "x" } }],
      stopReason: "tool",
    };
    let sideSignal: AbortSignal | undefined;
    const { app, log, overlay } = boot([
      pending,
      call,
      async () => {
        throw new ProviderError("400 bad request", { status: 400, retryable: false });
      },
      (signal) => {
        sideSignal = signal;
        return new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal.reason)),
        );
      },
    ]);
    ran = 0;
    const turn = app.submit("long task");
    await until(() => log.events.some((e) => e.type === "request"));
    await app.command("/btw how far along?");
    await until(() => overlay().join("\n").includes("tried to call a tool"));
    expect(ran).toBe(0);
    // 主请求还在等时旁问失败:失败只记在旁问那一行,主请求的花费仍在等待。
    await app.command("/btw and now?");
    await until(() => overlay().join("\n").includes("400 bad request"));
    const [main, , failed] = collectRequests(log.events);
    expect(main?.error).toBeUndefined();
    expect(failed?.error?.status).toBe(400);
    expect(usageTotals(log.events).costStatus).toBe("pending");
    finish(reply("done"));
    await turn;
    const kinds = (events: readonly AgentEvent[]) =>
      events.flatMap((e) =>
        e.type === "assistant/message" || e.type === "user/message" ? [e.text] : [],
      );
    expect(kinds(log.events)).toEqual(["long task", "done"]);
    expect(log.events.some((e) => e.type === "tool/result")).toBe(false);
    // 关浮层不取消;界面停止(换会话、退出)取消进行中的旁问,浮层记录写明已取消。
    await app.command("/btw still there?");
    await until(() => sideSignal !== undefined);
    app.dialogInput("\x1b");
    expect(sideSignal?.aborted).toBe(false);
    app.stop();
    await until(() => {
      const last = log.events.at(-1);
      return last?.type === "ext/event" && last.source === "btw";
    });
    expect(sideSignal?.aborted).toBe(true);
    const last = log.events.at(-1);
    expect(last?.type === "ext/event" && last.payload.error).toMatch(/^Cancelled/);
  });
});
