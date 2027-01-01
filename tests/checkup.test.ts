// 真实供应商跑完之后的对照(scripts/checkup-report.ts):判据要能在真数据上说对话,所以先在造出来的会话上验它。
// 一条干净会话该全过;一条有毛病的会话该逐条指出毛病在第几次请求。
import { describe, expect, it } from "vitest";
import { analyze, reportLines } from "../scripts/checkup-report.js";
import { usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";

const at = "2026-09-07T10:00:00.000Z";
type Usage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  reasoningTokens?: number;
};

const request = (
  messages: number,
  est: number,
  reason: "turn" | "compaction" | "side" = "turn",
): AgentEvent => ({
  type: "request",
  at,
  model: "m",
  messages,
  tools: ["read", "bash"],
  estimatedTokens: est,
  reason,
});
const reply = (
  text: string,
  usage: Usage,
  calls: { id: string; name: string }[] = [],
): AgentEvent => ({
  type: "assistant/message",
  at,
  text,
  toolCalls: calls.map((c) => ({ ...c, args: {} })),
  stopReason: calls.length > 0 ? "tool" : "end",
  usage,
  latencyMs: 900,
});
const result = (callId: string, name: string, content: string, isError = false): AgentEvent => ({
  type: "tool/result",
  at,
  callId,
  name,
  content,
  isError,
  durationMs: 5,
});

/** 手写发送前估算与供应商回报,验证同请求对照与连续请求漂移。 */
function clean(): AgentEvent[] {
  return [
    { type: "session/start", at, model: "m", system: "s".repeat(8000) },
    { type: "user/message", at, text: "q1" },
    request(2, 2000),
    reply("reading", { inputTokens: 4000, outputTokens: 20, cacheReadTokens: 0 }, [
      { id: "c1", name: "read" },
    ]),
    result("c1", "read", "file body"),
    request(4, 4030),
    reply("more", { inputTokens: 4100, outputTokens: 20, cacheReadTokens: 2000 }, [
      { id: "c2", name: "read" },
    ]),
    result("c2", "read", "another file"),
    request(6, 4130),
    reply("still", { inputTokens: 4200, outputTokens: 20, cacheReadTokens: 2100 }, [
      { id: "c3", name: "read" },
    ]),
    result("c3", "read", "a third file"),
    request(8, 4230),
    reply("done", { inputTokens: 4300, outputTokens: 30, cacheReadTokens: 3584 }),
  ];
}

const byId = (events: AgentEvent[]) =>
  Object.fromEntries(analyze(events).checks.map((c) => [c.id, c]));

describe("会话对照", () => {
  it("线路前缀 J:只追加时通过;缓存标记移动不算改写;旧消息在正文里被改写时指出是哪次请求", () => {
    const events = clean();
    const indices = events.flatMap((e, i) => (e.type === "request" ? [i] : []));
    const sys = { role: "system", content: "s" };
    const turn = (k: number, mark: number, rewrite = false) =>
      Array.from({ length: k }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: rewrite && i === 1 ? "rewritten" : `m${i}`,
        ...(i === mark && { cache_control: { type: "ephemeral" } }),
      }));
    const bodies = (rewriteAt?: number) =>
      new Map(
        indices.map((index, n) => [
          index,
          JSON.stringify({
            model: "m",
            max_tokens: 1000 + n,
            messages: [sys, ...turn(2 * n + 1, 2 * n, n === rewriteAt)],
          }),
        ]),
      );
    const check = (map: Map<number, string>) =>
      analyze(events, { lines: 1, requests: indices, bodies: map }).checks.find(
        (c) => c.id === "J",
      );
    expect(check(bodies())).toMatchObject({ status: "pass" });
    const broken = check(bodies(2));
    expect(broken?.status).toBe("fail");
    expect(broken?.detail).toContain("#3 (kept 2 of 4 items)");
  });

  it("干净会话:前缀整段保留、日志重建得出、估算差额稳定、缓存跟上预测、工具全过", () => {
    const events = clean();
    const c = analyze(events);
    expect(c.requests).toBe(4);
    // 每一步只在末尾追加:上一次发出的整段消息仍是这一次的前缀
    expect(c.rows[1]).toMatchObject({ keep: 2, prevLen: 2, changedBefore: false });
    expect(c.rows[3]).toMatchObject({ keep: 6, prevLen: 6, rebuilt: 8 });
    expect(c.rows[1]?.predicted).toBeGreaterThan(1024);
    const k = byId(events);
    for (const id of ["A", "B", "C", "D", "G"]) expect(k[id]?.status, id).toBe("pass");
    for (const id of ["E", "F", "H", "I"]) expect(k[id]?.status, id).toBe("skip");
    expect(k.C?.detail).toContain("3 comparable");
    expect(k.C?.detail).toContain("1 excluded");
    expect(k.D?.detail).toContain("3 of 4 requests report cache hits");
    const withImage = clean();
    withImage.splice(11, 0, {
      type: "user/message",
      at,
      text: "What is in this image?",
      images: [{ mimeType: "image/png", data: "AAAA" }],
    });
    (withImage[12] as { messages: number }).messages = 9;
    (withImage[13] as { usage: Usage }).usage = { inputTokens: 15000, outputTokens: 20 };
    withImage.push(
      { type: "user/message", at, text: "Continue" },
      request(11, 15030),
      reply("continued", { inputTokens: 15050, outputTokens: 20 }),
    );
    const imageCheck = analyze(withImage);
    expect(imageCheck.rows[3]?.comparable).toBe(false);
    expect(imageCheck.rows[4]?.comparable).toBe(true);
    expect(imageCheck.checks.find((x) => x.id === "C")?.status).toBe("pass");
    expect(imageCheck.checks.find((x) => x.id === "C")?.detail).toContain("new image");
    // 同一模型与工具也不足以比较:压缩重置估算,策略请求可自带正文。
    const reset = clean();
    reset.splice(5, 0, { type: "compaction", at, cleared: [4], strategy: "clear" });
    expect(byId(reset).C?.status).toBe("skip");
    const forked = clean();
    forked.splice(5, 0, {
      type: "ext/event",
      at,
      source: "subagent",
      kind: "identity",
      payload: { id: "sub-1", scope: "fork", tools: ["read", "bash"] },
    });
    expect(analyze(forked).rows[1]?.comparable).toBe(false);
    expect(byId(forked).C?.status).toBe("skip");
    // 旁问夹在两次正常请求之间:不打断前后两次的对比。
    const withSide = clean();
    withSide.splice(5, 0, request(3, 4030, "side"), {
      type: "request/usage",
      at,
      request: 5,
      model: "m",
      usage: { inputTokens: 500, outputTokens: 5 },
    });
    expect(byId(withSide).C?.detail).toContain("3 comparable");
    const corruptCache = clean();
    (corruptCache[12] as { usage: Usage }).usage.cacheReadTokens = 5000;
    expect(byId(corruptCache).D?.status).toBe("fail");
    const text = reportLines("s.jsonl", events.length, c, usageTotals(events)).join("\n");
    expect(text).toContain("4 requests");
    expect(text).toContain("PASS  A");
    expect(text).not.toContain("$");
    // 固定低估九成也能保持差额稳定;报告仍须显式暴露这份已观察差额。
    const biased = clean();
    for (const event of biased) {
      if (event.type === "request") event.estimatedTokens = 1000;
      if (event.type === "assistant/message" && event.usage) event.usage.inputTokens = 10000;
    }
    const biasReport = analyze(biased);
    expect(biasReport.checks.find((x) => x.id === "C")?.status).toBe("pass");
    expect(biasReport.estimationGaps).toEqual({
      samples: 4,
      meanAbsoluteTokens: 9000,
      meanAbsolutePercent: 90,
      largestUnderestimateTokens: 9000,
    });
    // 一次高估不能抵消其余低估;相对差额分别使用各请求的输入作分母。
    (biased[2] as Extract<AgentEvent, { type: "request" }>).estimatedTokens = 4000;
    (biased[3] as { usage: Usage }).usage.inputTokens = 2000;
    expect(analyze(biased).estimationGaps).toEqual({
      samples: 4,
      meanAbsoluteTokens: 7250,
      meanAbsolutePercent: 92.5,
      largestUnderestimateTokens: 9000,
    });
    // 未完成或没有正输入回报的请求既不能进样本,也不能校准下一轮漂移。
    for (const unavailable of ["aborted", "missing", "zero"] as const) {
      const incomplete = clean();
      const response = incomplete[6] as Extract<AgentEvent, { type: "assistant/message" }>;
      if (unavailable === "aborted") response.stopReason = "aborted";
      if (unavailable === "missing") delete response.usage;
      if (unavailable === "zero") response.usage = { inputTokens: 0, outputTokens: 20 };
      const partial = analyze(incomplete);
      expect(partial.estimationGaps.samples, unavailable).toBe(3);
      expect(partial.rows[2]?.comparable, unavailable).toBe(false);
      expect(partial.checks.find((x) => x.id === "C")?.status, unavailable).toBe("skip");
      expect(partial.checks.find((x) => x.id === "C")?.detail, unavailable).toContain(
        "1 request with",
      );
    }
    const unknownEstimate = clean();
    (unknownEstimate[5] as Extract<AgentEvent, { type: "request" }>).estimatedTokens = null;
    const unknownReport = analyze(unknownEstimate);
    expect(unknownReport.estimationGaps.samples).toBe(3);
    expect(unknownReport.rows[1]?.comparable).toBe(false);
    expect(
      reportLines(
        "native.jsonl",
        unknownEstimate.length,
        unknownReport,
        usageTotals(unknownEstimate),
      ).join("\n"),
    ).not.toContain("NaN");
    const truncated = clean();
    (truncated[12] as Extract<AgentEvent, { type: "assistant/message" }>).stopReason = "length";
    expect(analyze(truncated).estimationGaps.samples).toBe(4);
    expect(byId(truncated).C?.status).toBe("pass");
    expect(analyze([]).estimationGaps).toEqual({
      samples: 0,
      meanAbsoluteTokens: null,
      meanAbsolutePercent: null,
      largestUnderestimateTokens: null,
    });
  });

  it("前缀:末尾追加不算打断;编辑之后的重算有解释,不报错", () => {
    // 计划复述与日期附注都是在末尾追加一条用户消息:前缀不该断。
    const appended = clean();
    appended.splice(11, 0, { type: "user/message", at, text: "[plan] restated" });
    expect(byId(appended).A?.status).toBe("pass");

    // 编辑改的是投影里靠前的一条,重算是应该的:changedBefore 记下了原因,判据放行。
    const edited = clean();
    edited.splice(11, 0, { type: "context/edit", at, target: 1, field: "content", value: "q1 v2" });
    const c = analyze(edited);
    const last = c.rows[3] as NonNullable<(typeof c.rows)[number]>;
    expect(last.changedBefore).toBe(true);
    expect(last.keep).toBeLessThan(last.prevLen); // 前缀确实断了
    expect(c.checks.find((x) => x.id === "A")?.status).toBe("pass");
    // 组装槽增加的临时尾部也属于请求正文,下一步删掉它确实打断前缀。
    const custom = clean();
    const first = custom[2] as Extract<AgentEvent, { type: "request" }>;
    first.messages = 3;
    first.body = { prefixEvents: 2, tail: [{ role: "user", content: "temporary reminder" }] };
    expect(byId(custom).A?.status).toBe("fail");
    expect(byId(custom).B?.status).toBe("pass");
  });

  it("日志重建不出发出去的东西:B 指出是第几次请求", () => {
    const events = clean();
    (events[8] as { messages: number }).messages = 99;
    const b = byId(events).B;
    expect(b?.status).toBe("fail");
    expect(b?.detail).toContain("#3 (sent 99, rebuilds to 6)");
  });

  it("压缩比较事件两侧投影,不把压缩前新增的工具结果误报为增长", () => {
    const events: AgentEvent[] = [
      { type: "session/start", at, model: "m", system: "s".repeat(400) },
      { type: "user/message", at, text: "compare files" },
      request(2, 100),
      reply("reading", { inputTokens: 200, outputTokens: 10 }, [{ id: "c1", name: "read" }]),
      result("c1", "read", "R".repeat(8000)),
      request(4, 2100, "compaction"),
      {
        type: "compaction",
        at,
        summary: "key facts",
        coversFrom: 2,
        coversUpTo: 5,
        strategy: "llm",
      },
      request(3, 400),
    ];
    expect(byId(events).E).toMatchObject({ status: "pass" });
    // 完整摘要可由用户选择保留，即使更长；报告不能沿用旧的强制缩小规则。
    const growing = structuredClone(events);
    const summary = growing[6];
    if (summary?.type !== "compaction") throw new Error("Missing summary fixture");
    summary.summary = "Detailed handoff. ".repeat(700);
    const reviewed = (acceptance: string): AgentEvent[] => [
      ...growing.slice(0, 6),
      {
        type: "ext/event",
        at,
        source: "setup",
        kind: "setting",
        payload: { key: "compactionAcceptance", value: acceptance, scope: "session" },
      },
      ...growing.slice(6),
    ];
    expect(byId(reviewed("complete")).E).toMatchObject({ status: "pass" });
    expect(byId(reviewed("complete")).E?.detail).toContain("complete permits");
    expect(byId(reviewed("smaller")).E).toMatchObject({ status: "fail" });
    expect(byId(growing).E).toMatchObject({ status: "skip" });

    // 请求统计只使用单次事实，不能把双摘要的操作合计归给最后一次请求。
    const metered: AgentEvent[] = [
      ...events.slice(0, 5),
      request(4, 100, "compaction"),
      {
        type: "request/usage",
        at,
        request: 5,
        model: "m",
        usage: { inputTokens: 100, outputTokens: 10 },
      },
      request(4, 200, "compaction"),
      {
        type: "request/usage",
        at,
        request: 7,
        model: "m",
        usage: { inputTokens: 200, outputTokens: 20 },
      },
      {
        type: "compaction",
        at,
        summary: "key facts",
        coversFrom: 2,
        coversUpTo: 5,
        usage: { inputTokens: 300, outputTokens: 30 },
        latencyMs: 999,
      },
    ];
    const summaries = analyze(metered).rows.filter((row) => row.reason === "compaction");
    expect(summaries.map((row) => [row.inTok, row.out, row.latencyMs])).toEqual([
      [100, 10, undefined],
      [200, 20, undefined],
    ]);
  });

  it("有毛病的会话:估算差额跳变、压缩无进展、失败没恢复、工具错误率高", () => {
    const events = clean();
    // 第四次请求的实测跳到三倍:估算口径跑偏了
    (events[12] as { usage: Usage }).usage = { inputTokens: 12000, outputTokens: 30 };
    // 两个工具结果都失败
    (events[4] as { isError: boolean }).isError = true;
    (events[7] as { isError: boolean }).isError = true;
    (events[10] as { isError: boolean }).isError = true;
    // 无效的压缩事件没有改变上下文;最后一次请求失败且没有恢复
    events.push({ type: "compaction", at, cleared: [], strategy: "clear" }, request(3, 9000), {
      type: "request/error",
      at,
      error: "upstream exploded",
      status: 500,
      kind: "server",
    });
    const k = byId(events);
    expect(k.C?.status).toBe("fail");
    expect(k.C?.detail).toContain("off: #4");
    expect(k.E?.status).toBe("fail");
    expect(k.E?.detail).toContain("(no drop)");
    expect(k.F?.status).toBe("fail");
    expect(k.F?.detail).toContain("never recovered");
    expect(k.G?.status).toBe("fail");
    expect(k.G?.detail).toContain("read 3 (3 failed)");
    const text = reportLines("s.jsonl", events.length, analyze(events), usageTotals(events)).join(
      "\n",
    );
    expect(text).toContain("✗ server 500");
    expect(text).toContain("FAIL  C");
  });

  it("思考记录:零用量不是丢失,未知不能推断,明确的全文记录矛盾才失败", () => {
    const events = clean();
    const first = events[3] as Extract<AgentEvent, { type: "assistant/message" }>;
    first.reasoning = "why";
    first.reasoningKind = "full";
    (events[6] as { usage: Usage }).usage.reasoningTokens = 0;
    expect(byId(events).H?.status).toBe("pass");
    const missing = events[9] as Extract<AgentEvent, { type: "assistant/message" }>;
    missing.reasoningKind = "full";
    missing.usage = { inputTokens: 4200, outputTokens: 20, reasoningTokens: 8 };
    expect(byId(events).H?.status).toBe("fail");
    expect(byId(clean()).H?.status).toBe("skip");
  });

  it("旁路文件:给了就判它覆盖每一次请求", () => {
    const events = clean();
    expect(
      analyze(events, { lines: 40, requests: [2, 5, 8, 11] }).checks.find((k) => k.id === "I"),
    ).toMatchObject({ status: "pass", detail: "40 lines covering 4 of 4 requests" });
    expect(
      analyze(events, { lines: 9, requests: [2] }).checks.find((k) => k.id === "I")?.status,
    ).toBe("fail");
    expect(
      analyze(events, { lines: 40, requests: [2, 5, 8, 99] }).checks.find((k) => k.id === "I")
        ?.status,
    ).toBe("fail");
  });
});
