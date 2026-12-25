// 界面运行与长会话回放的性能:防止每段增量或每次恢复重复处理累计全文。
// 原样投影的缓存同一性与 upTo 等价在 log.test.ts「同一日志投影不受读取者修改影响…」。
// 界面回放 2000+ 事件的会话在秒级以内(原先 2 秒起,9000 事件 48 秒)。
import { describe, expect, it } from "vitest";
import { createTuiApp } from "../cli/tui-app.js";
import { Editor } from "../cli/ui/editor.js";
import { EventLog } from "../src/log.js";
import type { Provider } from "../src/provider.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

function bigSession(turns: number): EventLog {
  const log = new EventLog();
  const at = "2026-09-05T00:00:00.000Z";
  log.append({ type: "session/start", at, model: "m", system: "S".repeat(2000) });
  log.append({ type: "user/message", at, text: "start" });
  for (let i = 0; i < turns; i++) {
    log.append({
      type: "request",
      at,
      model: "m",
      messages: 2 + i * 3,
      tools: ["bash"],
      estimatedTokens: i * 600,
      threshold: 99000,
      reason: "turn",
    });
    log.append({
      type: "assistant/message",
      at,
      text: `step ${i}`,
      toolCalls: [{ id: `c${i}`, name: "bash", args: { command: `echo ${i}` } }],
      stopReason: "tool",
      usage: { inputTokens: i * 600, outputTokens: 20, cacheReadTokens: i * 100 },
      latencyMs: 800,
    });
    log.append({
      type: "tool/result",
      at,
      callId: `c${i}`,
      name: "bash",
      content: "out".repeat(300),
      isError: false,
      durationMs: 5,
    });
  }
  return log;
}

const slack = process.env.CI ? 3 : 1;
const ms = (fn: () => void): number => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

describe("界面运行与回放", () => {
  it("5000 段思考增量的接收回调在 100ms 内,最终原文与展开内容完整", async () => {
    const reasoning = `${"Reasoning 中文 0123456789.\n".repeat(5000)}FINAL_THINKING`;
    let took = 0;
    const provider: Provider = {
      model: "m",
      async complete({ messages: _messages }, _tools, opts) {
        took = ms(() => {
          for (let i = 0; i < 5000; i++)
            opts?.onStream?.({ type: "reasoning/delta", delta: "Reasoning 中文 0123456789.\n" });
          opts?.onStream?.({ type: "reasoning/delta", delta: "FINAL_THINKING" });
        });
        opts?.onStream?.({ type: "text/delta", delta: "FINAL_REPLY" });
        return { text: "FINAL_REPLY", reasoning, toolCalls: [], stopReason: "end" };
      },
    };
    const log = new EventLog();
    const app = createTuiApp({
      terminal: new VirtualTerminal(80, 30),
      log,
      provider,
      tools: [],
      compaction: { strategy: async () => null, window: 1000000, reserveTokens: 1000 },
      info: { model: "m", providerName: "p", sessionFile: "s" },
      onExit: () => {},
    });
    try {
      await app.submit("measure");
      expect(took).toBeLessThan(100 * slack);
      expect(log.events.find((event) => event.type === "assistant/message")).toMatchObject({
        reasoning,
        text: "FINAL_REPLY",
      });
      app.toggleReasoning();
      const lines = stripAnsi(app.lines(80).join("\n"));
      expect(lines).toContain("FINAL_THINKING");
      expect(lines).toContain("FINAL_REPLY");
    } finally {
      app.stop();
    }
  });

  it("2102 条事件的会话回放在 1.5 秒内,画面完整(最新三步展开、旧步各一行账目)", () => {
    const log = bigSession(700);
    const provider: Provider = {
      model: "m",
      wire: ({ messages }, tools) => ({ model: "m", messages, tools }),
      async complete() {
        throw new Error("x");
      },
    };
    let app: ReturnType<typeof createTuiApp> | undefined;
    const took = ms(() => {
      app = createTuiApp({
        terminal: new VirtualTerminal(120, 40),
        log,
        provider,
        tools: [],
        compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
        info: { model: "m", providerName: "p", sessionFile: "s", resumed: true },
        onExit: () => {},
      });
    });
    expect(took).toBeLessThan(1500 * slack);
    const lines = (app as ReturnType<typeof createTuiApp>).lines(120).join("\n");
    expect(lines).toContain("resumed: 2102 events");
    // 折叠规则由 tui-steps 覆盖;这里只确认计时的回放画出了全部旧步,不是靠少画变快。
    expect(stripAnsi(lines).match(/≡ Request #/g)?.length).toBe(697);
    (app as ReturnType<typeof createTuiApp>).stop();
  });

  it("一千行的输入框里按 60 次键在 1 秒内:只重折改过的行", () => {
    const editor = new Editor(
      { requestRender() {}, terminal: { rows: 40 } },
      { borderColor: (text) => text, selectList: {} as never },
    );
    editor.setText(`${"长到要折行的一行 long enough to wrap ".repeat(6)}\n`.repeat(1000));
    editor.render(80);
    const took = ms(() => {
      for (let i = 0; i < 60; i++) {
        editor.handleInput(i % 2 ? "x" : "\x1b[A");
        editor.render(80);
      }
    });
    // 每次按键都重折全文时要 20 秒以上。
    expect(took).toBeLessThan(1000 * slack);
  });
});
