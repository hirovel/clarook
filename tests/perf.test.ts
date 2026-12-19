// 生产级会话的规模下,投影、切段与检视器渲染必须在按键级延迟内完成。
// 阈值放得宽(CI 机器慢),目的是防止回归成二次方或每键重算全文。
import { describe, expect, it } from "vitest";
import { RequestInspector } from "../cli/inspector.js";
import { collectRequests } from "../cli/inspector-requests.js";
import { estimateAfter } from "../src/compaction.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { describeRequestBody } from "../src/loop.js";
import { composeContext, deriveMessages } from "../src/messages.js";
import type { Provider } from "../src/provider.js";

function bigSession(turns: number): EventLog {
  const log = new EventLog();
  const at = "2026-09-02T00:00:00.000Z";
  log.append({ type: "session/start", at, model: "m", system: "S".repeat(2000) });
  log.append({ type: "user/message", at, text: "开始" });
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
      text: `第 ${i} 步`,
      toolCalls: [{ id: `c${i}`, name: "bash", args: { command: `echo ${i}` } }],
      stopReason: "tool",
      usage: { inputTokens: i * 600, outputTokens: 20 },
      latencyMs: 800,
    });
    log.append({
      type: "tool/result",
      at,
      callId: `c${i}`,
      name: "bash",
      content: "输出".repeat(1000),
      isError: false,
      durationMs: 5,
    });
  }
  return log;
}

// CI 机器慢且共享,阈值放宽三倍;本机按原值。
const slack = process.env.CI ? 3 : 1;

const ms = (fn: () => void): number => {
  const t = performance.now();
  fn();
  return performance.now() - t;
};

describe("性能:2000 事件的会话", () => {
  const log = bigSession(700); // 2 + 700 × 3 = 2102 条事件,约 1.4 MB 文本
  const provider: Provider = {
    model: "m",
    wire: ({ messages }, tools) => ({ model: "m", messages, tools }),
    async complete() {
      throw new Error("x");
    },
  };

  it("投影与估算:单次 100ms 内", () => {
    expect(ms(() => deriveMessages(log.events))).toBeLessThan(100 * slack);
    expect(ms(() => estimateAfter(log.events))).toBeLessThan(100 * slack);
    // 独立摘要的首条消息不同,记录准备不能退化成逐前缀重建。
    const messages = [
      { role: "system" as const, content: "Independent summary instructions." },
      { role: "user" as const, content: "Summarize the existing history." },
    ];
    expect(
      ms(() => {
        expect(describeRequestBody(log.events, messages)).toEqual({
          prefixEvents: 0,
          tail: messages,
        });
      }),
    ).toBeLessThan(100 * slack);
    // 回放式摘要:切点前的投影加一条指令,正文在切点处分叉,同样不能逐前缀回扫尾部。
    const cut = 2 + 3 * 490; // 第 490 步的 request,之后的第一条投影事件是它的回答
    const replay = [
      ...composeContext(log.events, cut).messages,
      { role: "user" as const, content: "Summarize the conversation above." },
    ];
    expect(
      ms(() => {
        expect(describeRequestBody(log.events, replay)).toEqual({
          prefixEvents: cut + 1,
          tail: replay.slice(-1),
        });
      }),
    ).toBeLessThan(100 * slack);
  });

  it("按请求切段:100ms 内", () => {
    let recs: AgentEvent[] = [];
    expect(ms(() => (recs = collectRequests(log.events).map((r) => r.request)))).toBeLessThan(
      100 * slack,
    );
    expect(recs).toHaveLength(700);
  });

  it("检视器:列表、事件视图、小分区首次渲染 300ms 内,全文分区 1.5s 内,重复渲染走缓存 10ms 内", () => {
    const insp = new RequestInspector({
      events: () => log.events,
      providerFor: () => provider,
      tools: () => [{ name: "bash", description: "d", parameters: { type: "object" } }],
      rows: () => 40,
      onClose: () => {},
      requestRender: () => {},
    });
    insp.reset();
    expect(ms(() => insp.render(120))).toBeLessThan(300 * slack);
    insp.handleInput("\t");
    expect(ms(() => insp.render(120))).toBeLessThan(300 * slack);
    insp.handleInput("\t");
    insp.handleInput("\r");
    // 发送 / 线路 JSON / 写入 要把 1.4 MB 正文全部换行着色,给 1.5s;其余分区 300ms。
    const heavy = new Set(["3", "5", "7"]);
    for (const section of ["1", "2", "3", "4", "5", "6", "7"]) {
      insp.handleInput(section);
      const limit = heavy.has(section) ? 1500 : 300;
      expect(
        ms(() => insp.render(120)),
        `分区 ${section}`,
      ).toBeLessThan(limit * slack);
      expect(
        ms(() => insp.render(120)),
        `分区 ${section} 缓存`,
      ).toBeLessThan(10 * slack);
    }
  });
});
