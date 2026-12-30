// 请求折叠:PgUp/PgDn 阅读,Shift+PgUp/PgDn 选择;Enter 展开/折起,Esc 放开;foldSteps 0 从不折。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTuiApp } from "../cli/tui-app.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { DEFAULT_STATUS_WIDGETS } from "../src/status-bar.js";
import { textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

/** 第 n 次请求答 reply number n;tools 里的那几次还要调一次工具,同一轮接着请求。 */
function counting(tools: number[] = []): Provider {
  let n = 0;
  return {
    model: "m",
    async complete(): Promise<AssistantTurn> {
      n += 1;
      const more = tools.includes(n);
      return {
        text: `reply number ${n}`,
        toolCalls: more ? [{ id: `c${n}`, name: "noop", args: {} }] : [],
        stopReason: more ? "tool" : "end",
        usage: { inputTokens: 100 * n, outputTokens: 10 },
      };
    },
  };
}

function boot(extra: Record<string, unknown> = {}, columns = 110, rows = 30) {
  const term = new VirtualTerminal(columns, rows);
  const app = createTuiApp({
    terminal: term,
    log: new EventLog(),
    provider: counting(),
    tools: [
      defineTool({
        name: "noop",
        description: "n",
        parameters: Type.Object({}),
        execute: async () => textResult("ok"),
      }),
    ],
    compaction: { strategy: async () => null, window: 10000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "sys",
    onExit: () => {},
    ...extra,
  });
  const doc = () => app.lines(110).map(stripAnsi).join("\n");
  return { app, term, doc };
}

/** 展开的回复正文:从正文列起(边距一格 + 标记列两格);折起的账目行里同样的字前面是 · 。 */
function open(n: number): RegExp {
  return new RegExp(`^ {3}reply number ${n}(?!\\d)`, "m");
}

describe("账簿折叠", () => {
  it("长路径工具摘要在终端中显示路径,不会截断链接控制序列", async () => {
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "m", system: "sys" });
    for (let i = 0; i < 4; i++) {
      const request = log.append({
        type: "request",
        at: "",
        model: "m",
        messages: 1,
        tools: ["read"],
        estimatedTokens: 10,
        reason: "turn",
      });
      log.append({
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [
          { id: `c${i}`, name: "read", args: { path: `C:/workspace/${"a".repeat(100)}.txt` } },
        ],
        stopReason: "tool",
      });
      log.append({
        type: "tool/result",
        at: "",
        callId: `c${i}`,
        name: "read",
        content: "contents",
        isError: i === 0,
      });
      // 供应商报过用量的步:折起的行右边有读数,失败记号要和它们一起排。
      log.append({
        type: "request/usage",
        at: "",
        request,
        model: "m",
        usage: { inputTokens: 1500, outputTokens: 120, cacheReadTokens: 900 },
      });
    }
    // 第五步再调一次:前两步都折起,只有第一步的工具失败过。
    log.append({
      type: "request",
      at: "",
      model: "m",
      messages: 1,
      tools: ["read"],
      estimatedTokens: 10,
      reason: "turn",
    });
    const { app, term, doc } = boot({ log });
    try {
      const folded = (n: number, width = 110) =>
        app
          .lines(width)
          .map(stripAnsi)
          .find((line) => line.includes(`≡ #${n}`));
      expect(folded(1)).toContain("✗ 1 failed");
      expect(folded(2)).toContain("1 call");
      expect(folded(2)).not.toContain("failed");
      // 窄到放不下全部读数时,失败记号留到最后。
      expect(folded(1, 24)).toContain("✗ 1 failed");
      expect(folded(1, 24)).not.toContain("cache");
      // 再宽一点就先丢读数,留出做了什么。
      expect(folded(1, 60)).toMatch(/#1 {2}read .*✗ 1 failed/);
      expect(
        doc()
          .split("\n")
          .find((line) => line.includes("≡ #1")),
      ).toContain("read  C:/workspace/");
      app.tui.renderNow(true);
      const screen = (await term.screen()).join("\n");
      expect(screen).not.toContain("]8;");
      expect(screen).not.toContain("file://");
    } finally {
      app.stop();
    }
  });

  it("最新三步展开,更早的中间步骤折成一行账目;每轮的答复与用户消息永远不折", async () => {
    const log = new EventLog();
    const { app, doc } = boot({ log, provider: counting([1, 3, 5]) });
    for (let i = 1; i <= 3; i++) await app.submit(`question ${i}`);
    const d = doc();
    expect(d.match(/≡ #\d/g)).toEqual(["≡ #1", "≡ #3"]);
    expect(d).not.toMatch(open(1));
    expect(d).toMatch(open(2));
    expect(d).not.toMatch(open(3));
    for (const n of [4, 5, 6]) expect(d).toMatch(open(n));
    // 账目左边是回复首行,右边是调用数与用量;用户消息还在
    expect(d).toMatch(/≡ #1 {2}reply number 1 {2,}1 call · in 100 · out 10 *$/m);
    for (let i = 1; i <= 3; i++) expect(d).toContain(`› question ${i}`);
    app.stop();

    const replay = boot({ log });
    const steps = (text: string) => text.slice(text.indexOf("› question 1"));
    expect(steps(replay.doc()).match(/≡ #.*/g)).toEqual(steps(d).match(/≡ #.*/g));
    for (const n of [2, 4, 5, 6]) expect(replay.doc()).toMatch(open(n));
    replay.app.stop();

    // 撞上输出上限的答复也是答复,不自动折起。
    const cut = new EventLog();
    cut.append({ type: "session/start", at: "", model: "m", system: "sys" });
    for (let i = 1; i <= 5; i++) {
      cut.append({ type: "user/message", at: "", text: `ask ${i}` });
      cut.append({
        type: "request",
        at: "",
        model: "m",
        messages: 1,
        tools: [],
        estimatedTokens: 10,
        reason: "turn",
      });
      cut.append({
        type: "assistant/message",
        at: "",
        text: `reply number ${i}`,
        toolCalls: [],
        stopReason: "length",
      });
    }
    const limited = boot({ log: cut });
    expect(limited.doc()).toMatch(open(1));
    limited.app.stop();

    // 前置观察者与保存回调都可同步追加;实时摘要的输入规模和旁支顺序必须与重放一致。
    const observedLog = new EventLog();
    const off = observedLog.subscribe((event) => {
      if (event.type === "request")
        observedLog.append({
          type: "ext/event",
          at: "t",
          source: "fixture",
          kind: "request-observed",
          payload: {},
        });
    });
    let persistDuringDraw = false;
    const observed = boot({
      log: observedLog,
      onSetupChange: () => {
        if (!persistDuringDraw) return;
        persistDuringDraw = false;
        observedLog.append({
          type: "ext/event",
          at: "t",
          source: "fixture",
          kind: "setup-observed",
          payload: {},
        });
      },
    });
    let observedReplay: ReturnType<typeof boot> | undefined;
    try {
      observedLog.append({ type: "user/message", at: "t", text: "summarize this" });
      persistDuringDraw = true;
      observedLog.append({
        type: "request",
        at: "t",
        model: "m",
        messages: 2,
        tools: [],
        estimatedTokens: 10,
        reason: "compaction",
      });
      const facts = (text: string) =>
        text.match(/summary request · \d+ messages|fixture\/(?:request|setup)-observed/g);
      const liveFacts = facts(observed.doc());
      expect(liveFacts).toEqual([
        "summary request · 2 messages",
        "fixture/request-observed",
        "fixture/setup-observed",
      ]);
      off();
      observedReplay = boot({ log: observedLog });
      expect(facts(observedReplay.doc())).toEqual(liveFacts);
    } finally {
      off();
      observedReplay?.app.stop();
      observed.app.stop();
    }

    // 正在运行的请求折起后,流式正文和完成回复仍写入原容器,展开不能被旧节点快照覆盖。
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const release = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const text = "Late reply heading\n\nLATE_REPLY_BODY";
    const liveLog = new EventLog();
    const live = boot({
      log: liveLog,
      provider: {
        model: "m",
        async complete({ messages: _messages }, _tools, options) {
          enter();
          await release;
          options?.onStream?.({ type: "text/delta", delta: text });
          return { text, toolCalls: [], stopReason: "end" };
        },
      } satisfies Provider,
    });
    try {
      const run = live.app.submit("Wait before replying");
      await entered;
      live.app.tui.renderNow(true);
      live.term.feed("\x1b[5;2~");
      live.term.feed("\r");
      expect(live.doc()).toContain("Enter expand");
      live.app.setDraft("keep the steering draft");
      expect(live.doc()).toContain("Esc return live");
      expect(live.doc()).not.toContain("Esc interrupt");
      live.term.feed("\x1b");
      expect(live.app.agent.running).toBe(true);
      expect(live.app.draft()).toBe("keep the steering draft");
      expect(liveLog.events.some((e) => e.type === "session/interrupt")).toBe(false);
      live.app.setDraft("");
      live.term.feed("\x1b[5;2~");
      resume();
      await run;
      expect(live.doc()).toContain("› #1  Late reply heading");
      expect(live.doc()).not.toContain("LATE_REPLY_BODY");
      live.term.feed("\r");
      expect(live.doc()).toContain("LATE_REPLY_BODY");
      expect(live.doc()).toContain("Enter collapse");
      live.term.feed("\r");
      live.term.feed("\r");
      expect(live.doc()).toContain("LATE_REPLY_BODY");
      expect(liveLog.events.filter((e) => e.type === "assistant/message")).toMatchObject([
        { text },
      ]);
    } finally {
      resume();
      live.app.stop();
    }
  });

  it("翻页阅读与请求选择分开,草稿不变;Enter 折起或展开;Esc 放开;手动展开的不再自动折", async () => {
    const log = new EventLog();
    // 工作目录不在仓库里:状态行不随所在检出的分支名多折一行,翻页高度固定。
    const { app, term, doc } = boot({
      log,
      provider: counting([1, 2, 3]),
      cwd: testDirectory("pages-"),
      readClipboard: async () => ({ image: testImage }),
    });
    for (let i = 1; i <= 40; i++) await app.command(`/nosuch${i}`);
    app.setDraft("keep draft");
    app.tui.renderNow(true);
    const bottom = (await term.screen()).join("\n");
    term.feed("\x1b[5~");
    app.tui.renderNow(true);
    const earlier = (await term.screen()).join("\n");
    expect(earlier).not.toBe(bottom);
    expect(earlier).not.toContain("/nosuch40");
    term.feed("\x1b[6~");
    app.tui.renderNow(true);
    const later = (await term.screen()).join("\n");
    expect(later).not.toBe(earlier);
    // 阅读状态多占一行,翻页的可视高度会变化;需要时再翻一页,仍须回到原屏。
    if (later !== bottom) {
      term.feed("\x1b[6~");
      app.tui.renderNow(true);
    }
    expect((await term.screen()).join("\n")).toBe(bottom);
    expect(app.draft()).toBe("keep draft");
    expect(log.events.some((e) => e.type === "user/message")).toBe(false);
    app.setDraft("");
    await app.submit("q 1");
    term.feed("\x1b[5;2~"); // Shift+PgUp:从最后一步起
    expect(doc()).toContain("request 4/4");
    term.feed("\x1b[5;2~");
    term.feed("\x1b[5;2~");
    term.feed("\x1b[5;2~");
    expect(doc()).toContain("request 1/4");
    expect(doc()).toContain("› #1"); // 折起的账目行带光标
    term.feed("\r"); // 展开
    let d = doc();
    expect(d).toMatch(open(1));
    expect(d).toContain("› #1");
    term.feed("\r"); // 再折起
    expect(doc()).not.toMatch(open(1));
    term.feed("\r"); // 展开并 pin
    term.feed("\x1b[6;2~"); // Shift+PgDn → request 2
    expect(doc()).toContain("request 2/4");
    // 检视器跟随主屏所选请求;展开与返回不改变阅读位置、草稿或会话事实。
    app.setDraft("keep request draft");
    const beforeInspect = JSON.stringify(log.events);
    app.tui.renderNow(true);
    const readingRequest = (await term.screen()).join("\n");
    term.feed("\x12"); // Ctrl+R
    expect(app.inspector.lines(110).map(stripAnsi).join("\n")).toContain("Request #2");
    term.feed("\r"); // Enter 展开接收正文
    const received = app.inspector.lines(110).map(stripAnsi).join("\n");
    expect(received).toContain("reply number 2");
    expect(received).not.toContain("reply number 4");
    term.feed("\x12"); // Ctrl+R 返回原阅读位置
    app.tui.renderNow(true);
    expect((await term.screen()).join("\n")).toBe(readingRequest);
    expect(app.draft()).toBe("keep request draft");
    expect(JSON.stringify(log.events)).toBe(beforeInspect);
    app.setDraft("");
    term.feed("\x1b"); // 放开
    expect(doc()).not.toContain("request 2/4");
    term.feed("\x12"); // 没有主屏选择时仍打开最新请求列表
    expect(app.inspector.lines(110).map(stripAnsi).join("\n")).toContain("4 requests");
    term.feed("\r");
    expect(app.inspector.lines(110).map(stripAnsi).join("\n")).toContain("Request #4");
    term.feed("\x12");
    await app.submit("q 5");
    // #1 手动展开过,不再自动折;#2 被折
    d = doc();
    expect(d).toMatch(open(1));
    expect(d).toContain("≡ #2");
    term.feed("\x1b[5;2~");
    term.feed("\x1bv");
    await vi.waitFor(() => expect(doc()).toContain("1 image(s) attached"));
    term.feed("\r"); // 有图片时 Enter 属于草稿,不能被历史折叠抢走。
    await vi.waitFor(() =>
      expect(log.events.filter((e) => e.type === "user/message").at(-1)).toMatchObject({
        text: "",
        images: [testImage],
      }),
    );
    await vi.waitFor(() => expect(doc()).toContain("reply number 6"));
    app.stop();

    // 矮窗口跳转先显示标题,不能停在请求前的空行;展开、折叠及放开仍指向同一请求。
    const narrow = boot({ log }, 60, 12);
    try {
      narrow.app.tui.renderNow(true);
      narrow.term.feed("\x1b[5;2~");
      narrow.app.tui.renderNow(true);
      expect((await narrow.term.screen()).join("\n")).toContain("› #6");
      narrow.term.feed("\r");
      narrow.app.tui.renderNow(true);
      expect((await narrow.term.screen()).join("\n")).toContain("› #6");
      narrow.term.feed("\r");
      narrow.app.tui.renderNow(true);
      expect((await narrow.term.screen()).join("\n")).toContain("› #6");
      narrow.term.feed("\x1b");
      expect(narrow.doc()).not.toContain("› #6");
    } finally {
      narrow.app.stop();
    }

    // 已有请求时也能连续翻完单条长回复,翻页不能变成请求选择或改写输入。
    const longLog = new EventLog();
    const lines = Array.from(
      { length: 80 },
      (_, i) => `PAGE_LINE_${String(i + 1).padStart(3, "0")}`,
    );
    const long = boot(
      {
        log: longLog,
        provider: {
          model: "m",
          async complete() {
            return { text: lines.join("\n\n"), toolCalls: [], stopReason: "end" };
          },
        } satisfies Provider,
      },
      60,
      18,
    );
    try {
      await long.app.submit("Show a long reply");
      long.app.setDraft("保留草稿 while reading");
      const before = JSON.stringify(longLog.events);
      const read = async () => {
        long.app.tui.renderNow(true);
        return (await long.term.screen()).join("\n");
      };
      const seen = new Set<string>();
      let current = await read();
      expect(current).toContain("PAGE_LINE_080");
      for (let i = 0; i < 100; i++) {
        for (const line of current.match(/PAGE_LINE_\d{3}/g) ?? []) seen.add(line);
        if (current.includes("PAGE_LINE_001")) break;
        long.term.feed("\x1b[5~");
        current = await read();
      }
      expect(current).toContain("PAGE_LINE_001");
      expect(seen).toEqual(new Set(lines));
      expect(long.doc()).not.toContain("request 1/1");
      for (let i = 0; i < 100 && !current.includes("PAGE_LINE_080"); i++) {
        long.term.feed("\x1b[6~");
        current = await read();
      }
      expect(current).toContain("PAGE_LINE_080");
      long.term.feed("\x1b[5~");
      await read();
      long.term.feed("\x1b");
      expect(await read()).toContain("PAGE_LINE_080");
      expect(long.app.draft()).toBe("保留草稿 while reading");
      expect(JSON.stringify(longLog.events)).toBe(before);
    } finally {
      long.app.stop();
    }
  });

  it.each([
    [100, 34],
    [80, 24],
  ])(
    "单击折起的步、折起的结果与输入框各自生效,不碰双击选词与拖选(%i×%i)",
    async (columns, rows) => {
      const lines = Array.from({ length: 60 }, (_, i) => `output line ${i + 1}`).join("\n");
      const { app, term } = boot(
        {
          provider: counting([1, 2, 4]),
          foldSteps: 1,
          copySelection: undefined,
          cwd: testDirectory("clicks-"),
          tools: [
            defineTool({
              name: "noop",
              description: "n",
              parameters: Type.Object({}),
              execute: async () => textResult(lines),
            }),
          ],
        },
        columns,
        rows,
      );
      const screen = async () => {
        app.tui.renderNow(true);
        return term.screen();
      };
      /** 点屏幕上第一处写着 text 的地方;返回那一行的行号。 */
      const click = async (text: string, times = 1, offset = 0) => {
        const seen = await screen();
        const y = seen.findIndex((line) => line.includes(text));
        expect(y, `${text}\n${seen.join("\n")}`).toBeGreaterThanOrEqual(0);
        const at = `${(seen[y] as string).indexOf(text) + 1 + offset};${y + 1}`;
        for (let i = 0; i < times; i++) for (const end of "Mm") term.feed(`\x1b[<0;${at}${end}`);
        return y;
      };
      await app.submit("q");
      // 折起的步:点一下展开,标题就在点的地方(前面多一个空行)。
      const summary = await click("≡ #2");
      expect((await screen())[summary + 1]).toContain("── #2");
      // 折起的结果:只展开点的这一个,另一步的仍折着;点调用行折回去。
      await click("≡ #1");
      const more = await click("… +");
      expect((await screen())[more]).not.toContain("… +");
      const folded = () => app.lines(columns).filter((line) => line.includes("… +")).length;
      expect(folded()).toBe(1);
      await click("noop");
      expect(folded()).toBe(2);
      // 正文里点一下不折;双击选中一个词。
      const before = await screen();
      await click("reply number 1", 2, 7);
      expect(term.raw.join("")).toContain(`]52;c;${Buffer.from("number").toString("base64")}`);
      expect(folded()).toBe(2);
      expect((await screen()).filter((line) => line.includes("reply number 1"))).toHaveLength(
        before.filter((line) => line.includes("reply number 1")).length,
      );
      await click("── #1");
      expect(app.lines(columns).map(stripAnsi).join("\n")).toContain("≡ #1");
      // 输入框:点到哪个字,接着打的字就插在哪里。
      app.setDraft("one two");
      await click("one two", 1, 4);
      term.feed("X");
      expect(app.draft()).toBe("one Xtwo");
      // 按下与松开之间来了新内容,画面往上滚了:鼠标没动仍是单击,作用在按下的那一行。
      app.setDraft("");
      term.feed("\x1b");
      for (let i = 0; i < 30; i++) await app.command(`/nosuch${i}`);
      await app.submit("again");
      const copied = term.raw.join("").split("]52;c;").length;
      const seen = await screen();
      const y = seen.findIndex((line) => line.includes("≡ #4"));
      expect(y).toBeGreaterThan(0);
      term.feed(`\x1b[<0;5;${y + 1}M`);
      await app.command("/nosuch");
      expect((await screen())[y]).not.toContain("≡ #4");
      term.feed(`\x1b[<0;5;${y + 1}m`);
      expect((await screen()).join("\n")).toContain("── #4");
      expect(term.raw.join("").split("]52;c;")).toHaveLength(copied);
      app.stop();
    },
  );

  it("foldSteps 0 从不折,调小后下一步开始时把更早的都折起;脉搏在两次请求后出现在状态行", async () => {
    const { app, doc } = boot({
      foldSteps: 0,
      provider: counting([1, 2, 3, 4]),
      statusWidgets: [...DEFAULT_STATUS_WIDGETS, "trend"],
    });
    await app.submit("q");
    const d = doc();
    expect(d).not.toContain("≡ #");
    expect(d).toMatch(open(1));
    expect(d).toMatch(/[▁▂▃▄▅▆▇█]{5}/);
    await app.command("/settings foldSteps 1");
    await app.submit("again");
    for (const n of [1, 2, 3, 4]) expect(doc()).not.toMatch(open(n));
    app.stop();
  });

  it("滚动区按报出的行数跳过看不见的步:整屏放得下时,与从头画出的整篇逐行相同", async () => {
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "m", system: "sys" });
    const ask = () => log.append({ type: "user/message", at: "", text: "question" });
    ask();
    for (let i = 0; i < 6; i++) {
      const request = log.append({
        type: "request",
        at: "",
        model: "m",
        messages: 1,
        tools: ["read"],
        estimatedTokens: 10,
        reason: "turn",
      });
      log.append({
        type: "assistant/message",
        at: "",
        request,
        text: `reply number ${i}`,
        toolCalls: [{ id: `c${i}`, name: "read", args: { path: `f${i}.ts` } }],
        stopReason: "tool",
      });
      log.append({
        type: "tool/result",
        at: "",
        callEvent: request + 1,
        callId: `c${i}`,
        name: "read",
        content: "body",
        isError: false,
      });
      if (i === 2)
        log.append({ type: "compaction", at: "", summary: "short", coversFrom: 1, coversUpTo: 5 });
    }
    const { app, term } = boot({ log, foldSteps: 2 });
    const body = (lines: string[]) => {
      const rows = lines.map((line) => stripAnsi(line).trimEnd());
      return rows.slice(
        rows.indexOf(" › question"),
        rows.findIndex((row) => /number 5/.test(row)),
      );
    };
    for (const columns of [24, 61, 100]) {
      term.resize(columns, 120);
      app.tui.requestRender(true);
      await vi.waitFor(async () =>
        expect(body(await term.screen())).toEqual(body(app.lines(columns))),
      );
      expect(body(app.lines(columns)).filter((row) => row.includes("≡ #"))).toHaveLength(4);
    }
    app.stop();

    // 折起的步看见时才读;记录坏了要在打开会话时就报,不能等滚到那里。
    const damaged = new EventLog();
    for (const event of log.events)
      damaged.append(
        event.type === "assistant/message" && event.text.endsWith("0")
          ? ({ ...event, toolCalls: [{ id: "c0", name: 5, args: {} }] } as unknown as AgentEvent)
          : event,
      );
    expect(() => boot({ log: damaged, foldSteps: 2 })).toThrow("Invalid tool call in event 3");
    const listless = new EventLog();
    for (const event of log.events)
      listless.append(
        event.type === "request" ? ({ ...event, tools: null } as unknown as AgentEvent) : event,
      );
    expect(() => boot({ log: listless, foldSteps: 2 })).toThrow("Invalid tool list in event 2");
  });

  it("页头在目录后面写分支,只读文件:主检出、链接工作树的 gitdir、游离 HEAD;不在仓库里不显示", () => {
    const root = testDirectory("branch-");
    const main = join(root, "main");
    mkdirSync(join(main, ".git", "worktrees", "wt"), { recursive: true });
    mkdirSync(join(main, "src"));
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/feature/x\n");
    const linked = join(root, "linked");
    mkdirSync(linked);
    writeFileSync(join(linked, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    writeFileSync(join(main, ".git", "worktrees", "wt", "HEAD"), `${"a".repeat(40)}\n`);
    const plain = join(root, "plain");
    mkdirSync(plain);
    const header = (app: { lines(width: number): string[] }) =>
      stripAnsi(app.lines(110)[0] ?? "").trimEnd();
    const status = (cwd: string) => {
      const { app } = boot({ cwd });
      const text = header(app);
      app.stop();
      return text;
    };
    expect(status(join(main, "src"))).toMatch(/src · feature\/x$/);
    expect(status(linked)).toMatch(/linked · detached/);
    writeFileSync(join(main, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/wt-1\n");
    expect(status(linked)).toMatch(/linked · wt-1$/);
    expect(status(plain)).toMatch(/plain$/);
    // 空闲时在别处切换分支:下一次重画跟上,文件最多两秒读一次。
    const now = vi.spyOn(Date, "now");
    const { app } = boot({ cwd: linked });
    expect(header(app)).toMatch(/· wt-1$/);
    writeFileSync(join(main, ".git", "worktrees", "wt", "HEAD"), "ref: refs/heads/wt-2\n");
    now.mockReturnValue(Date.now() + 3000);
    expect(header(app)).toMatch(/· wt-2$/);
    app.stop();
    now.mockRestore();
  });
});

describe("回合结束行与工具用时", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const TURN = /^ (Done in|Interrupted after|Failed after|Stopped after) /;
  /** 屏幕上的用户消息与回合结束行,按先后。 */
  const outline = (app: { lines(width: number): string[] }, width = 110) =>
    app
      .lines(width)
      .map((line) => stripAnsi(line).trimEnd())
      .filter((line) => TURN.test(line) || /\bask \w+$/.test(line))
      .map((line) => (TURN.test(line) ? line.trim() : (/ask \w+$/.exec(line)?.[0] ?? "")));

  it("工具跑着时状态行写已跑秒数;长回合结束留一行,折起与重开都在原处,短回合没有", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 0, 2, 9, 0, 0) });
    const pass = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
    const usage = { inputTokens: 1000, outputTokens: 0 };
    let during = "";
    let hang = false;
    const log = new EventLog();
    const wait = defineTool({
      name: "wait",
      description: "Wait.",
      parameters: Type.Object({}),
      async execute(_args, ctx) {
        during = doc();
        pass(42);
        during = doc();
        if (hang) await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
        return textResult("waited");
      },
    });
    let n = 0;
    const provider: Provider = {
      model: "m",
      async complete({ messages }): Promise<AssistantTurn> {
        n += 1;
        const last = messages.at(-1);
        return last?.role === "user" && /slow/.test(String(last.content))
          ? {
              text: "",
              toolCalls: [{ id: `w${n}`, name: "wait", args: {} }],
              stopReason: "tool",
              usage,
            }
          : { text: `reply number ${n}`, toolCalls: [], stopReason: "end", usage };
      },
    };
    const setup = { log, provider, tools: [wait], price: { input: 5, output: 0 } };
    const { app, doc } = boot(setup);
    await app.submit("ask slow");
    expect(during).toMatch(/Tools · wait \(1 pending\) · 42s/);
    for (const word of ["b", "c", "d", "e"]) await app.submit(`ask ${word}`);
    expect(doc()).toContain("≡ #");
    hang = true;
    during = "";
    const stopped = app.submit("ask slow");
    await vi.waitFor(() => expect(during).toContain("(1 pending) · 42s"));
    app.agent.interrupt();
    await stopped;
    const live = outline(app);
    expect(live).toEqual([
      "ask slow",
      "Done in 42s · 09:00 · 2 requests · ≈$0.01",
      "ask b",
      "ask c",
      "ask d",
      "ask e",
      "ask slow",
      "Interrupted after 42s · 09:01 · 1 request · ≈$0.005",
    ]);
    app.stop();
    const again = boot(setup);
    expect(outline(again.app)).toEqual(live);
    again.app.stop();
  });

  it("只凭日志划分:回合后的自动压缩算进去,手动压缩不算;插话同一行;后台报告、失败后重试各一行;续接前没跑完的写停止", () => {
    const day = new Date(2026, 0, 2, 9, 0, 0).getTime();
    vi.useFakeTimers({ toFake: ["Date"], now: day + 3 * 3600_000 });
    const log = new EventLog();
    const at = (seconds: number) => new Date(day + seconds * 1000).toISOString();
    const add = (seconds: number, event: Record<string, unknown>) =>
      log.append({ at: at(seconds), ...event } as unknown as AgentEvent);
    const ask = (seconds: number, text: string) => add(seconds, { type: "user/message", text });
    const request = (seconds: number, reason = "turn") =>
      add(seconds, {
        type: "request",
        model: "m",
        messages: 1,
        tools: [],
        estimatedTokens: 1,
        reason,
      });
    const reply = (seconds: number, stopReason = "end", toolCalls: unknown[] = []) =>
      add(seconds, { type: "assistant/message", text: "ok", stopReason, toolCalls });
    const compaction = (seconds: number) =>
      add(seconds, { type: "compaction", cutoff: 1, summary: "s", tokensBefore: 9 });
    add(0, { type: "session/start", model: "m", system: "s" });
    ask(0, "ask one");
    request(1);
    reply(30);
    request(31, "compaction");
    compaction(40);
    request(100, "compaction");
    compaction(130);
    add(200, { type: "task/report", run: "r", id: "sub-1", status: "completed", text: "found" });
    request(200);
    const answered = reply(215);
    ask(300, "ask two");
    request(300);
    reply(305);
    add(306, { type: "decision", slot: "steering", boundary: "turn", injected: 1 });
    ask(306, "ask also");
    request(306);
    reply(320);
    ask(400, "ask three");
    request(400);
    add(412, { type: "request/error", error: "no route", kind: "network" });
    add(500, { type: "context/drop", target: answered, note: "retry" });
    request(500);
    reply(511);
    ask(600, "ask four");
    request(600);
    reply(615, "tool", [{ id: "t", name: "wait", args: {} }]);
    add(9000, { type: "tool/unresolved", callId: "t", name: "wait" });
    ask(9100, "ask five");
    request(9100);
    reply(9105);
    const { app } = boot({ log, foldSteps: 0 });
    const expected = [
      "ask one",
      "Done in 40s · 09:00 · 2 requests",
      "Done in 15s · 09:03 · 1 request",
      "ask two",
      "ask also",
      "Done in 20s · 09:05 · 2 requests",
      "ask three",
      "Failed after 12s · 09:06 · 1 request",
      "Done in 11s · 09:08 · 1 request",
      "ask four",
      "Stopped after 15s · 09:10 · 1 request",
      "ask five",
    ];
    expect(outline(app)).toEqual(expected);
    // 窄屏丢掉放不下的项,不折行。
    expect(outline(app, 30).filter((line) => line.startsWith("Done in 40s"))).toEqual([
      "Done in 40s · 09:00",
    ]);
    app.stop();
    // 不是当天结束的回合写上日期。
    vi.setSystemTime(day + 30 * 3600_000);
    const later = boot({ log, foldSteps: 0 });
    expect(outline(later.app)[1]).toBe("Done in 40s · Jan 2, 09:00 · 2 requests");
    later.app.stop();
  });

  it("后台子 agent 晚于回合结束:它与它再派出的子 agent 的花费归派出的那一回合,结束后那一行跟着更新", () => {
    const start = Date.now() - 60_000;
    const add = (log: EventLog, seconds: number, event: Record<string, unknown>) =>
      log.append({
        at: new Date(start + seconds * 1000).toISOString(),
        ...event,
      } as unknown as AgentEvent);
    const request = (log: EventLog, seconds: number) =>
      add(log, seconds, {
        type: "request",
        model: "m",
        messages: 1,
        tools: [],
        estimatedTokens: 1,
        reason: "turn",
      });
    const paid = (log: EventLog, seconds: number, sent: number, inputTokens: number) =>
      add(log, seconds, {
        type: "request/usage",
        request: sent,
        model: "m",
        usage: { inputTokens, outputTokens: 0 },
      });
    const [log, child, nested] = [new EventLog(), new EventLog(), new EventLog()];
    add(log, 0, { type: "session/start", model: "m", system: "s" });
    add(log, 0, { type: "user/message", text: "ask delegate" });
    const sent = request(log, 0);
    paid(log, 12, sent, 1000);
    add(log, 12, {
      type: "assistant/message",
      request: sent,
      text: "ok",
      stopReason: "end",
      toolCalls: [],
    });
    const run = { origin: 2, task: "t", scope: "none", agentType: "default" };
    const identity = (of: EventLog, seconds: number, id: string) =>
      add(of, seconds, {
        type: "ext/event",
        source: "subagent",
        kind: "identity",
        payload: { id, type: "default" },
      });
    identity(child, 1, "x");
    // fork 范围的子会话先抄进父会话的历史:里面的运行与请求是父会话的,不再算一遍。
    add(nested, 1, { type: "task/start", run: "a", id: "x", background: true, ...run });
    paid(nested, 2, request(nested, 2), 2000);
    identity(nested, 21, "y");
    add(child, 1, { type: "task/start", run: "a", id: "x", background: true, ...run });
    paid(child, 2, request(child, 2), 2000);
    const last = request(child, 20);
    add(nested, 21, { type: "task/start", run: "b", id: "y", background: false, ...run });
    paid(nested, 22, request(nested, 21), 4000);
    let changed = () => {};
    const owner = (of: EventLog, children: unknown[]) => ({
      log: of,
      childSessions: () => children,
      runs: () => [],
      unreadable: () => [],
      attach() {},
      subscribe(listener: () => void) {
        changed = listener;
        return () => {};
      },
    });
    const { app, doc } = boot({
      log,
      tasks: owner(log, [owner(child, [owner(nested, [])])]),
      price: { input: 1, output: 0 },
    });
    expect(doc()).toMatch(/^ Done in 12s · .* · 1 request · ≈\$0\.001 \+ sub \$0\.006 *$/m);
    paid(child, 23, last, 8000);
    add(child, 23, { type: "task/end", run: "a", id: "x", status: "completed", text: "" });
    changed();
    expect(doc()).toMatch(/^ Done in 12s · .* · 1 request · ≈\$0\.001 \+ sub \$0\.014 *$/m);
    app.stop();
  });
});
