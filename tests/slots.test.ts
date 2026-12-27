import { textResult } from "../src/tool-result.js";
// 会话中切换策略槽:命令改变下一次 turn 的行为,每次切换记 session/slot,/slots 显示当前。

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import { parsePreservation } from "../cli/args.js";
import { recordSessionSetup, restoreSessionSetup } from "../cli/session-setup.js";
import { buildCompaction } from "../cli/strategies.js";
import { createTuiApp } from "../cli/tui-app.js";
import { estimateAfter } from "../src/compaction.js";
import { estimateTokens } from "../src/context.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { defineTool } from "../src/tools.js";
import { sleep } from "./helpers/async.js";
import { scripted as script } from "./helpers/model.js";
import { inspectPage } from "./helpers/tui-app.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

// 脚本用完后回 done(原有语义)。
const scripted = (turns: AssistantTurn[]) => script(turns, { after: "done", model: "m" });

function boot(provider: Provider) {
  const log = new EventLog();
  const slow = defineTool({
    name: "slow",
    description: "",
    parameters: Type.Object({}),
    concurrency: "parallel",
    async execute() {
      await sleep(5);
      return textResult("ok");
    },
  });
  const app = createTuiApp({
    terminal: new VirtualTerminal(110, 30),
    log,
    provider,
    tools: [slow],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "s",
    compactionName: "llm",
    onExit: () => {},
  });
  const text = () => app.lines(110).map(stripAnsi).join("\n");
  return { app, log, text };
}

describe("/slots 与切换命令", () => {
  it("/inspect slots 列出缺省;/set execution parallel 记事件并让下一 turn 并行;/set steering turn 让插话等到 turn 边界", async () => {
    const two = [
      { id: "a", name: "slow", args: {} },
      { id: "b", name: "slow", args: {} },
    ];
    const { app, log, text } = boot(
      scripted([
        { text: "", toolCalls: two, stopReason: "tool" },
        { text: "first", toolCalls: [], stopReason: "end" },
        { text: "", toolCalls: two, stopReason: "tool" },
        { text: "second", toolCalls: [], stopReason: "end" },
      ]),
    );
    let doc = await inspectPage(app, "slots");
    expect(doc).toMatch(/execution\s+sequential/);
    expect(doc).toMatch(/compaction\s+llm/);
    expect(doc).toMatch(/steering\s+step/);

    // 缺省串行:第一 turn 没有 execution 决策事件
    await app.submit("go");
    expect(log.events.some((e) => e.type === "decision" && e.slot === "execution")).toBe(false);

    await app.command("/set execution parallel");
    expect(log.events.at(-1)).toMatchObject({
      type: "session/slot",
      slot: "execution",
      value: "parallel",
    });
    expect(text()).toContain("execution → parallel");
    await app.submit("again");
    const decisions = log.events.filter((e) => e.type === "decision" && e.slot === "execution");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ parallel: 2 });

    await app.command("/set steering turn");
    expect(app.agent.slots.steering).toBeDefined();
    expect(log.events.at(-1)).toMatchObject({
      type: "session/slot",
      slot: "steering",
      value: "turn",
    });
    doc = await inspectPage(app, "slots");
    expect(doc).toMatch(/steering\s+turn/);
    expect(doc).toMatch(/execution\s+parallel/);
    app.stop();
  });

  it("参数校验:非法值给用法;运行中拒绝;/compaction clear 换策略且 /compact 用它;/compaction manual 关自动", async () => {
    const { app, log, text } = boot(scripted([]));
    await app.command("/set execution sideways");
    expect(text()).toContain("Usage: /set execution sequential|parallel");

    // 造几条工具结果,让 clear 策略有东西可清
    for (let i = 0; i < 6; i++) {
      log.append({
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [{ id: `c${i}`, name: "slow", args: {} }],
        stopReason: "tool",
      });
      log.append({
        type: "tool/result",
        at: "",
        callId: `c${i}`,
        name: "slow",
        content: "x".repeat(4000),
        isError: false,
      });
    }
    await app.command("/set compaction clear");
    expect(log.events.at(-1)).toMatchObject({
      type: "session/slot",
      slot: "compaction",
      value: "clear",
    });
    await app.command("/compact");
    const comp = log.events.at(-1);
    expect(comp?.type).toBe("compaction");
    expect(comp?.type === "compaction" && comp.strategy).toContain("clearToolResults");

    await app.command("/set compaction manual");
    expect(log.events.at(-1)).toMatchObject({
      type: "session/slot",
      slot: "compactionTrigger",
      value: "manual",
    });
    expect(text()).toContain("compaction → trigger manual");

    await app.command("/set compaction ./does-not-exist.mjs");
    expect(text()).toContain("✗");
    const dir = mkdtempSync(join(tmpdir(), "clarook-slot-values-"));
    let restoredApp: ReturnType<typeof createTuiApp> | undefined;
    try {
      const path = join(dir, "keep · trigger recent.mjs");
      writeFileSync(
        path,
        'export default async ({ events }) => ({ cleared: events.flatMap((event, i) => event.type === "tool/result" ? [i] : []), strategy: "custom-loaded" });',
      );
      await app.command(`/set compaction ${path}`);
      expect(app.setup().values.compaction).toBe(path);
      await app.command("/set compaction manual");
      await app.command("/set preservation ratio 0.00000001");
      expect(app.setup().values.compaction).toBe(path);
      expect(app.setup().values.preservation).toBe("ratio 0.00000001");
      // 在快照之前也能从槽事件恢复,不靠解析显示文字补齐。
      // 模块路径会执行代码:只在用户此刻的设置也选了它时沿用。
      expect(restoreSessionSetup(log.events, {}).setup.values.compaction).toBeUndefined();
      const slots = restoreSessionSetup(log.events, { compaction: path }).setup;
      expect(slots.values.compaction).toBe(path);
      expect(slots.values.compactionTrigger).toBe("manual");
      expect(slots.values.preservation).toBe("ratio 0.00000001");
      recordSessionSetup(log, app.setup());
      const file = join(dir, "session.jsonl");
      const stored = new EventLog(file);
      for (const event of log.events) stored.append(event);
      await stored.checkpoint();
      stored.recording?.dispose();
      const reloaded = EventLog.load(file);
      const saved = restoreSessionSetup(reloaded.events, { compaction: path }).setup;
      if (!saved.values.compaction || !saved.values.preservation)
        throw new Error("Restored strategy values are missing");
      const compaction = await buildCompaction(
        { ...saved.values, compactionReserve: 1000 },
        100000,
      );
      compaction.preservation = parsePreservation(saved.values.preservation).policy;
      restoredApp = createTuiApp({
        terminal: new VirtualTerminal(80, 24),
        log: reloaded,
        provider: scripted([]),
        tools: [],
        compaction,
        info: { model: "m", providerName: "p", sessionFile: "s" },
        startupSettings: saved.values,
        compactionName: saved.values.compaction,
        preservationSpec: saved.values.preservation,
        onExit() {},
      });
      await restoredApp.command("/compact");
      expect(reloaded.events.at(-1)).toMatchObject({
        type: "compaction",
        strategy: "custom-loaded",
      });
      restoredApp.stop();
      // 用户选择另一套组合时,历史渲染不能把旧值重新写进当前状态。
      restoredApp = createTuiApp({
        terminal: new VirtualTerminal(80, 24),
        log: reloaded,
        provider: scripted([]),
        tools: [],
        compaction: {
          ...(await buildCompaction({ compaction: "clear", compactionReserve: 1000 }, 100000)),
          preservation: parsePreservation("tokens 3000").policy,
        },
        info: { model: "m", providerName: "p", sessionFile: "s" },
        compactionName: "clear",
        preservationSpec: "tokens 3000",
        onExit() {},
      });
      expect(restoredApp.setup().values.compaction).toBe("clear");
      expect(restoredApp.setup().values.preservation).toBe("tokens 3000");
      const broken = join(dir, "broken.mjs");
      writeFileSync(
        broken,
        'let calls = 0; export default async () => { if (++calls === 1) throw null; throw "second compaction rejected"; };',
      );
      await app.command(`/set compaction ${broken}`);
      const beforeFailure = log.events.length;
      await app.command("/compact");
      expect(text()).toContain("✗ null");
      expect(log.events.slice(beforeFailure).some((event) => event.type === "compaction")).toBe(
        false,
      );
      expect(app.agent.running).toBe(false);
      // 上一轮请求的错误不能被误认成本次压缩已经展示过的错误。
      app.agent.setProvider({
        model: "m",
        async complete() {
          throw new Error("old request failed");
        },
      });
      await app.submit("produce a failed request");
      expect(log.events.at(-1)?.type).toBe("request/error");
      await app.command("/compact");
      expect(text()).toContain("second compaction rejected");
      expect(app.agent.running).toBe(false);
      await app.command("/set compaction clear");
      expect(app.setup().values.compaction).toBe("clear");
    } finally {
      restoredApp?.stop();
      app.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("压缩预告与真压缩一致:说有约 N 时换掉的就是 N;说没有时 /compact 不发摘要请求,原因只写一次", async () => {
    const summarizing: Provider = {
      model: "m",
      complete: async () => ({ text: "short summary", toolCalls: [], stopReason: "end" }),
    };
    for (const strategy of ["summary", "llm", "pipeline", "clear"]) {
      const { app, log, text } = boot(summarizing);
      try {
        await app.command(`/set compaction ${strategy}`);
        // 约 60k token:一半是工具结果,清掉它们之后仍超过缺省保留的 20k,流水线两步都走到。
        for (let i = 0; i < 60; i++) {
          if (i % 10 === 0) log.append({ type: "user/message", at: "", text: `question ${i}` });
          log.append({
            type: "assistant/message",
            at: "",
            text: "a".repeat(8000),
            toolCalls: [{ id: `c${i}`, name: "slow", args: {} }],
            stopReason: "tool",
          });
          log.append({
            type: "tool/result",
            at: "",
            callId: `c${i}`,
            name: "slow",
            content: "x".repeat(4000),
            isError: false,
          });
        }
        const pipeline = async () => {
          await app.command("/pipeline");
          app.dialogLines();
          await sleep(0);
          const shown = app.dialogLines().map(stripAnsi).join("\n");
          app.dialogInput("\x1b");
          return shown;
        };
        const requests = () => log.events.filter((e) => e.type === "request").length;

        const predicted = Number((await pipeline()).match(/≈(\d+)k tok/)?.[1]) * 1000;
        const before = estimateAfter(log.events);
        await app.command("/compact");
        const compaction = log.events.at(-1);
        if (compaction?.type !== "compaction") throw new Error(`${strategy} did not compact`);
        const replaced =
          before - estimateAfter(log.events) + estimateTokens(compaction.summary ?? "");
        expect(Math.abs(replaced - predicted), strategy).toBeLessThan(1000);
        expect(text()).toContain(`compact: ≈${predicted / 1000}k tok`);

        // 刚压过:没有更早的内容,预告说没有,/compact 也不发请求。
        expect(await pipeline()).toContain("nothing to compact");
        const sent = requests();
        await app.command("/compact");
        expect(requests(), strategy).toBe(sent);
        expect(text().split("· compact: ")).toHaveLength(2);
        expect(log.events.at(-1)).toMatchObject({ type: "decision", reason: "no-result" });
      } finally {
        app.stop();
      }
    }
  });
});
