// 真实供应商跑过之后的对照:把内核发请求前的预测与供应商回来的实测摆在一起,再跑一组自动判据。
// 纯函数,输入是一份会话的事件数组(可选带上原始流旁路文件的覆盖情况),输出是表格行、判据与报告文本。
// 入口是 scripts/checkup.ts。判据里最要紧的是 A:没有编辑、丢弃或压缩时,上一次发出的整段消息必须是
// 这一次的前缀 —— 这是"内核不在最新消息之前插东西"在真实数据上的可证形态,也是缓存不被自己打断的保证。

import { predictedCache } from "../cli/cards.js";
import { prefixBreaks, unchangedTextPrefix } from "../cli/input-comparison.js";
import { collectCompactions } from "../cli/inspector-compactions.js";
import { fmtMs, fmtTok } from "../cli/inspector-format.js";
import { collectRequests, requestUsage } from "../cli/inspector-requests.js";
import { readRequestRecording } from "../cli/session-records.js";
import { restoreSessionSetup } from "../cli/session-setup.js";
import { estimateAfter } from "../src/compaction.js";
import type { UsageTotals } from "../src/cost.js";
import { type AgentEvent, isConversationRequest } from "../src/events.js";
import { composeContext, type Message, requestMessages } from "../src/messages.js";

export type CheckupRow = {
  n: number;
  reason: string;
  model: string;
  msgs: number;
  /** 发送前保存的已知输入估算,可含工具声明或以供应商用量为基准;旧记录范围可能不同。 */
  est: number | null;
  /** 上一请求有可靠正输入回报,且模型、工具名和上下文范围未切换;仅用于漂移启发式。 */
  comparable: boolean;
  /** 供应商实测。 */
  inTok: number | undefined;
  cacheRead: number | undefined;
  cacheWrite: number | undefined;
  out: number | undefined;
  /** 未变消息前缀的粗估,不含工具定义,不是供应商缓存命中的上限。 */
  predicted: number;
  /** 未变前缀的消息条数,与上一次发出的条数。 */
  keep: number;
  prevLen: number;
  /** 这一请求之前发生过编辑、丢弃或压缩:前缀本来就该断。 */
  changedBefore: boolean;
  latencyMs: number | undefined;
  retries: number;
  stop: string | undefined;
  error: string | undefined;
  /** 现在从日志重投出来的条数;与请求事件记的条数不同就说明日志重建不出当时发的东西。 */
  rebuilt: number;
  /** 随请求发出的工具名,逗号相接;估算差额按它分组。 */
  tools: string;
};

export type Check = {
  id: string;
  title: string;
  status: "pass" | "fail" | "skip";
  detail: string;
};

export type Checkup = {
  rows: CheckupRow[];
  checks: Check[];
  /** 同请求估算与可靠正输入回报的差额;无样本保留未知,不充当准确度判据。 */
  estimationGaps: {
    samples: number;
    meanAbsoluteTokens: number | null;
    /** 各请求绝对差额除以各自报告输入的百分比,再取平均。 */
    meanAbsolutePercent: number | null;
    largestUnderestimateTokens: number | null;
  };
  models: string[];
  requests: number;
  compactions: number;
  toolCalls: number;
  /** 会话跨越的分钟数。 */
  minutes: number;
};

export type ResponseCoverage = {
  lines: number;
  requests: number[];
  /** 请求事件下标 → 第一次尝试发出的 HTTP 正文;判据 J 用它核对线路层的前缀。 */
  bodies?: ReadonlyMap<number, string>;
};

/** 从会话的请求录制取判据要的证据:响应行数、有完整录制的请求、第一次尝试的正文。一条录制都没有时为 undefined。 */
export function recordingCoverage(
  file: string,
  events: readonly AgentEvent[],
): ResponseCoverage | undefined {
  const requests = events.flatMap((e, i) => (e.type === "request" ? [i] : []));
  const records = requests.map((i) => readRequestRecording(file, events, i));
  if (!records.some(Boolean)) return undefined;
  return {
    lines: records.reduce(
      (n, r) =>
        n + (r?.attempts?.reduce((count, a) => count + a.response.split(/\r?\n/).length, 0) ?? 0),
      0,
    ),
    requests: requests.filter((_, i) => records[i]?.attempts?.length && !records[i]?.error),
    bodies: new Map(
      requests.flatMap((index, i) => {
        const body = records[i]?.bodies?.[0];
        return body === undefined ? [] : [[index, body] as const];
      }),
    ),
  };
}

const reshaped = (e: AgentEvent): boolean =>
  e.type === "compaction" ||
  e.type === "context/edit" ||
  e.type === "context/drop" ||
  e.type === "session/model" ||
  e.type === "session/slot" ||
  (e.type === "ext/event" && e.source === "subagent" && e.kind === "identity");

/** 线路正文里构成提示词的部分:列表字段之外的提示词字段,以及消息列表本身。 */
const PROMPT_FIELDS = ["system", "instructions", "tools", "tool_choice"] as const;
const LIST_FIELDS = ["messages", "input", "contents"] as const;

/** 缓存断点标记随最新消息移动,输出上限、流式开关等不进提示词,都不参与比较。 */
function withoutCacheMarks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutCacheMarks);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== "cache_control")
        .map(([key, v]) => [key, withoutCacheMarks(v)]),
    );
  return value;
}

/** 解析不了、或者靠服务端保存的上一轮续写(只发新内容)时返回 undefined,这一对不比较。 */
function promptShape(body: string): { head: string; items: string[] } | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || parsed.previous_response_id !== undefined)
    return undefined;
  const list = LIST_FIELDS.map((key) => parsed[key]).find(Array.isArray) as unknown[] | undefined;
  if (!list) return undefined;
  const head = JSON.stringify(PROMPT_FIELDS.map((key) => withoutCacheMarks(parsed[key]) ?? null));
  return { head, items: list.map((item) => JSON.stringify(withoutCacheMarks(item))) };
}

const hasMeasuredInput = (r: CheckupRow): r is CheckupRow & { inTok: number } =>
  r.inTok !== undefined &&
  Number.isFinite(r.inTok) &&
  r.inTok > 0 &&
  r.stop !== "aborted" &&
  r.error === undefined;

const median = (xs: number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
};

export function analyze(events: readonly AgentEvent[], recording?: ResponseCoverage): Checkup {
  const records = collectRequests(events);
  const compactions = collectCompactions(events);
  const rows: CheckupRow[] = [];
  let lastSent: Message[] | undefined;
  // 旁问与正常请求并行、不改对话:漂移对比跳过它,拿它之前最近的一次非旁问请求比。
  let last: number | undefined;
  for (const rec of records) {
    const previous = last === undefined ? undefined : records[last];
    const previousRow = last === undefined ? undefined : rows[last];
    const messages = requestMessages(events, rec.index);
    const keep = unchangedTextPrefix(lastSent, messages);
    // 新图片的供应商视觉用量无法由本地文字估算推得;下一轮已有实测基准,仍可比较。
    const newImage = messages.slice(keep).some((m) => m.role === "user" && m.images?.length);
    const usage = requestUsage(rec);
    // 策略自己发的请求(摘要)不是纯投影:请求事件记了差异部分,按它重建。
    const rebuilt = messages.length;
    rows.push({
      n: rec.n,
      reason: rec.request.reason,
      model: rec.request.model,
      msgs: rec.request.messages,
      est: rec.request.estimatedTokens,
      comparable: Boolean(
        rec.request.estimatedTokens !== null &&
          previous &&
          previousRow &&
          hasMeasuredInput(previousRow) &&
          previous.request.reason === "turn" &&
          rec.request.reason === "turn" &&
          !previous.request.body &&
          !rec.request.body &&
          previous.request.model === rec.request.model &&
          JSON.stringify(previous.request.tools) === JSON.stringify(rec.request.tools) &&
          !newImage &&
          !rec.before.some(reshaped),
      ),
      inTok: usage?.inputTokens,
      cacheRead: usage?.cacheReadTokens,
      cacheWrite: usage?.cacheWriteTokens,
      out: usage?.outputTokens,
      predicted: lastSent ? predictedCache(lastSent, messages, keep) : 0,
      keep,
      prevLen: lastSent?.length ?? 0,
      changedBefore: prefixBreaks(rec.before).length > 0,
      latencyMs: rec.response?.latencyMs,
      retries: rec.retries.length,
      stop: rec.response?.stopReason,
      error: rec.error ? `${rec.error.kind ?? ""} ${rec.error.status ?? ""}`.trim() : undefined,
      rebuilt,
      tools: rec.request.tools.join(","),
    });
    // 与界面同一条规则:摘要请求不更新"上一次发出的消息"。
    if (isConversationRequest(rec.request)) lastSent = messages;
    if (rec.request.reason !== "side") last = rec.n - 1;
  }

  const checks: Check[] = [];
  const add = (id: string, title: string, status: Check["status"], detail: string) =>
    checks.push({ id, title, status, detail });

  // A 前缀不变量:没有编辑、丢弃或压缩时,上一次发出的整段消息必须是这一次的前缀。
  {
    const eligible = rows.filter((r) => r.prevLen > 0 && !r.changedBefore && r.reason === "turn");
    const broken = eligible.filter((r) => r.keep < r.prevLen);
    add(
      "A",
      "prefix invariant: nothing is inserted before the newest message",
      eligible.length === 0 ? "skip" : broken.length === 0 ? "pass" : "fail",
      eligible.length === 0
        ? "no consecutive plain turns to compare"
        : broken.length === 0
          ? `${eligible.length} turns kept the whole previous body as their prefix`
          : `requests ${broken.map((r) => `#${r.n} (kept ${r.keep} of ${r.prevLen})`).join(", ")} recomputed without an edit, drop or compaction`,
    );
  }

  // B 日志能重建发出去的东西:请求事件记的消息条数,必须等于现在从日志重投出来的条数。
  {
    const off = rows.filter((r) => r.rebuilt !== r.msgs);
    add(
      "B",
      "request message counts match log reconstruction",
      rows.length === 0 ? "skip" : off.length === 0 ? "pass" : "fail",
      rows.length === 0
        ? "no requests"
        : off.length === 0
          ? `${rows.length} requests rebuild to the same message count they were sent with`
          : `requests ${off.map((r) => `#${r.n} (sent ${r.msgs}, rebuilds to ${r.rebuilt})`).join(", ")} cannot be rebuilt from the log`,
    );
  }

  // C 仅比较已有用量基准的连续普通请求。差额是启发式信号,不是请求丢失的证明。
  {
    const groups = new Map<string, CheckupRow[]>();
    for (const r of rows) {
      if (!hasMeasuredInput(r) || !r.comparable || r.est === null) continue;
      const key = JSON.stringify([r.model, r.tools]);
      const g = groups.get(key) ?? [];
      g.push(r);
      groups.set(key, g);
    }
    const outliers: string[] = [];
    const notes: string[] = [];
    let judged = 0;
    for (const g of groups.values()) {
      const tools = g[0]?.tools ?? "";
      const m = median(g.map((r) => (r.inTok as number) - (r.est as number)));
      if (g.length < 3) {
        notes.push(
          `${g.length} request${g.length === 1 ? "" : "s"} with ${tools.split(",").filter(Boolean).length} tools: gap ≈${fmtTok(Math.round(m))} (too few to judge)`,
        );
        continue;
      }
      const count = tools.split(",").filter(Boolean).length;
      judged += g.length;
      notes.push(
        `${g.length} comparable requests (${g[0]?.model}, ${count} tool names): gap ≈${fmtTok(Math.round(m))}`,
      );
      for (const r of g) {
        const gap = (r.inTok as number) - (r.est as number);
        if (Math.abs(gap - m) > Math.max(500, Math.abs(m) * 0.3)) {
          outliers.push(`#${r.n} (gap ${fmtTok(gap)} vs ≈${fmtTok(Math.round(m))})`);
        }
      }
    }
    add(
      "C",
      "token estimate drift: heuristic for comparable requests",
      judged === 0 ? "skip" : outliers.length === 0 ? "pass" : "fail",
      `${notes.join(" · ") || "no comparable usage"} · ${rows.filter((r) => !r.comparable || !hasMeasuredInput(r)).length} excluded (initial, changed, custom, new image, aborted/error or missing positive input)${outliers.length > 0 ? ` · off: ${outliers.join(", ")}` : ""}`,
    );
  }

  // D 工具定义和供应商格式也参与缓存;消息粗估不能当缓存上限,只核对用量自身的一致性。
  {
    const reported = rows.filter((r) => r.cacheRead !== undefined && r.inTok !== undefined);
    const invalid = reported.filter(
      (r) =>
        !Number.isFinite(r.cacheRead) ||
        (r.cacheRead as number) < 0 ||
        (r.cacheRead as number) > (r.inTok as number),
    );
    const hits = reported.filter((r) => (r.cacheRead as number) > 0);
    add(
      "D",
      "reported cache reads are within measured input",
      reported.length === 0 ? "skip" : invalid.length ? "fail" : "pass",
      reported.length === 0
        ? "no paired cache-read and input usage reported"
        : invalid.length > 0
          ? `requests ${invalid.map((r) => `#${r.n}`).join(", ")} have invalid cache-read usage`
          : `${hits.length} of ${reported.length} requests report cache hits; message-prefix estimates exclude tools and provider formatting, and do not guarantee hits`,
    );
  }

  // E 在压缩事件的两侧用同一投影口径比较;相邻请求之间可能新增大量工具结果。
  {
    const pairs = compactions.map((cmp) => {
      const prefix = events.slice(0, cmp.index);
      if (cmp.event.native || composeContext(prefix).native)
        return {
          before: null,
          after: null,
          status: "skip",
          note: " (native window occupancy unknown; no text-size comparison)",
        };
      const before = estimateAfter(prefix);
      const after = estimateAfter(events.slice(0, cmp.index + 1));
      if (after < before) return { before, after, status: "pass", note: "" };
      // 不能用今天的默认值推断旧会话的决定；摘要增长与框架故障分开。
      const acceptance = restoreSessionSetup(prefix, {}).setup.values.compactionAcceptance;
      if (!cmp.event.summary?.trim() || acceptance === "smaller" || acceptance === "reduced")
        return { before, after, status: "fail", note: " (no drop)" };
      return acceptance === "complete"
        ? { before, after, status: "pass", note: " (no drop; complete permits this)" }
        : { before, after, status: "skip", note: " (no drop; application condition not recorded)" };
    });
    add(
      "E",
      "compaction growth matches its recorded application condition",
      pairs.some((p) => p.status === "fail")
        ? "fail"
        : pairs.length === 0 || pairs.some((p) => p.status === "skip")
          ? "skip"
          : "pass",
      pairs.length === 0
        ? "no compaction"
        : pairs.map((p) => `${fmtTok(p.before)} → ${fmtTok(p.after)}${p.note}`).join(" · "),
    );
  }

  // F 失败之后是否出现过成功请求;不把会话结束当成恢复。
  {
    const failed = rows.filter((r) => r.error);
    const unrecovered = failed.filter((r) => !rows.some((x) => x.n > r.n && x.stop && !x.error));
    add(
      "F",
      "failed requests have a later successful request",
      failed.length === 0 ? "skip" : unrecovered.length === 0 ? "pass" : "fail",
      failed.length === 0
        ? "no request failed"
        : `${failed.length} failed (${[...new Set(failed.map((r) => r.error))].join(", ")})${unrecovered.length > 0 ? `, ${unrecovered.map((r) => `#${r.n}`).join(", ")} never recovered` : ""}`,
    );
  }

  // G 只报告错误率信号,不能单凭结果推断是模型、参数还是执行环境导致。
  const toolResults = events.filter(
    (e): e is Extract<AgentEvent, { type: "tool/result" }> => e.type === "tool/result",
  );
  {
    const rate =
      toolResults.length === 0
        ? 0
        : toolResults.filter((e) => e.isError).length / toolResults.length;
    const byTool = new Map<string, { n: number; bad: number; ms: number[] }>();
    for (const e of toolResults) {
      const b = byTool.get(e.name) ?? { n: 0, bad: 0, ms: [] };
      b.n += 1;
      if (e.isError) b.bad += 1;
      if (e.durationMs !== undefined) b.ms.push(e.durationMs);
      byTool.set(e.name, b);
    }
    add(
      "G",
      "tool-result error rate is at most 30% (heuristic)",
      toolResults.length === 0 ? "skip" : rate <= 0.3 ? "pass" : "fail",
      toolResults.length === 0
        ? "no tool was called"
        : [...byTool]
            .map(
              ([name, b]) =>
                `${name} ${b.n}${b.bad > 0 ? ` (${b.bad} failed)` : ""}${b.ms.length > 0 ? ` ${fmtMs(Math.round(median(b.ms)))}` : ""}`,
            )
            .join(" · "),
    );
  }

  // H 没有思考文本不等于丢失。只查明确的全文记录矛盾,接收日志不能证明实际线路回传。
  {
    const assistants = events.filter(
      (e): e is Extract<AgentEvent, { type: "assistant/message" }> =>
        e.type === "assistant/message",
    );
    const full = assistants.filter((e) => e.reasoningKind === "full");
    const missing = full.filter((e) => !e.reasoning && (e.usage?.reasoningTokens ?? 0) > 0);
    const recorded = full.filter((e) => e.reasoning);
    const zero = assistants.filter((e) => !e.reasoning && e.usage?.reasoningTokens === 0);
    add(
      "H",
      "full-thinking records agree with explicit reasoning usage",
      missing.length ? "fail" : recorded.length + zero.length ? "pass" : "skip",
      `${recorded.length} full-text replies recorded · ${zero.length} explicitly report zero thinking · ${missing.length} full-thinking replies report tokens but lack text · other replies are unverifiable; outbound thinking is not verified by this log`,
    );
  }

  // J 线路前缀:A 比的是日志投影,这里比实际发出的 HTTP 正文。供应商格式层改写旧内容
  // (丢签名、重排字段、重写旧工具结果)只在这一层看得见。中间有编辑、压缩、换模型、换工具时不比较。
  {
    const pairs: { n: number; head: boolean; kept: number; of: number }[] = [];
    let previous:
      | { rec: (typeof records)[number]; shape: ReturnType<typeof promptShape> }
      | undefined;
    for (const rec of records) {
      if (rec.request.reason !== "turn") continue;
      const body = recording?.bodies?.get(rec.index);
      const shape = body === undefined ? undefined : promptShape(body);
      const before = previous;
      previous = { rec, shape };
      if (!shape || !before?.shape) continue;
      const cause = rec.before.some(reshaped);
      if (
        cause ||
        before.rec.request.model !== rec.request.model ||
        JSON.stringify(before.rec.request.tools) !== JSON.stringify(rec.request.tools)
      )
        continue;
      let kept = 0;
      while (
        kept < Math.min(before.shape.items.length, shape.items.length) &&
        before.shape.items[kept] === shape.items[kept]
      )
        kept++;
      pairs.push({
        n: rec.n,
        head: before.shape.head === shape.head,
        kept,
        of: before.shape.items.length,
      });
    }
    const broken = pairs.filter((p) => !p.head || p.kept < p.of);
    add(
      "J",
      "wire prefix: each HTTP body extends the previous one",
      pairs.length === 0 ? "skip" : broken.length ? "fail" : "pass",
      pairs.length === 0
        ? "no consecutive turns with recorded HTTP bodies to compare"
        : broken.length === 0
          ? `${pairs.length} turns kept the previous system, tools and every earlier item byte for byte`
          : `requests ${broken.map((p) => `#${p.n} (${p.head ? "" : "system or tools changed; "}kept ${p.kept} of ${p.of} items)`).join(", ")} rewrote earlier content without a recorded cause`,
    );
  }

  // I 原始响应:会话附件 是否覆盖每次请求。
  const traced = new Set(recording?.requests);
  const covered = records.filter((r) => traced.has(r.index)).length;
  add(
    "I",
    "raw stream recorded",
    recording === undefined ? "skip" : covered === records.length ? "pass" : "fail",
    recording === undefined
      ? "no recorded HTTP responses found; older sessions or custom providers may lack captures"
      : `${recording.lines} lines covering ${covered} of ${records.length} requests`,
  );

  const firstAt = events[0]?.at;
  const lastAt = events.at(-1)?.at;
  let samples = 0;
  let absoluteTokens = 0;
  let absolutePercent = 0;
  let largestUnderestimate = 0;
  for (const r of rows) {
    if (!hasMeasuredInput(r) || r.est === null || !Number.isFinite(r.est)) continue;
    samples += 1;
    const gap = r.inTok - r.est;
    absoluteTokens += Math.abs(gap);
    absolutePercent += (Math.abs(gap) / r.inTok) * 100;
    largestUnderestimate = Math.max(largestUnderestimate, gap);
  }
  return {
    rows,
    checks,
    estimationGaps: {
      samples,
      meanAbsoluteTokens: samples ? absoluteTokens / samples : null,
      meanAbsolutePercent: samples ? absolutePercent / samples : null,
      largestUnderestimateTokens: samples ? largestUnderestimate : null,
    },
    models: [...new Set(rows.map((r) => r.model))],
    requests: records.length,
    compactions: compactions.length,
    toolCalls: toolResults.length,
    minutes:
      firstAt && lastAt ? (new Date(lastAt).getTime() - new Date(firstAt).getTime()) / 60000 : 0,
  };
}

const pad = (s: string | number, n: number) => String(s).padStart(n);
const padEnd = (s: string | number, n: number) => String(s).padEnd(n);

/** 报告文本。不带颜色:这份输出是要贴回对话里看的。 */
export function reportLines(
  file: string,
  eventCount: number,
  c: Checkup,
  totals: UsageTotals,
): string[] {
  const out: string[] = [
    "",
    file,
    `${eventCount} events · ${c.requests} requests · ${c.compactions} compactions · ${c.toolCalls} tool calls · ${c.models.join(", ")} · ${c.minutes.toFixed(1)} min`,
    `${fmtTok(totals.inputTokens)} in (${fmtTok(totals.cacheReadTokens)} cached${totals.cacheWriteTokens > 0 ? `, ${fmtTok(totals.cacheWriteTokens)} written` : ""}) · ${fmtTok(totals.outputTokens)} out`,
    "",
    "  #  reason          msgs    est  measured    gap   read / text ≈      out  latency  stop",
    `  ${"─".repeat(88)}`,
  ];
  for (const r of c.rows) {
    const gap = r.inTok === undefined || r.est === null ? "—" : fmtTok(r.inTok - r.est);
    const cache =
      r.cacheRead === undefined
        ? `— (${fmtTok(r.predicted)})`
        : `${fmtTok(r.cacheRead)} (${fmtTok(r.predicted)})`;
    const prefix = r.prevLen > 0 && r.keep < r.prevLen ? `  prefix ${r.keep}/${r.prevLen}` : "";
    out.push(
      `  ${pad(r.n, 2)}  ${padEnd(r.reason, 14)} ${pad(r.msgs, 4)} ${pad(fmtTok(r.est), 6)} ${pad(r.inTok === undefined ? "—" : fmtTok(r.inTok), 9)} ${pad(gap, 6)} ${pad(cache, 19)} ${pad(r.out === undefined ? "—" : fmtTok(r.out), 4)} ${pad(fmtMs(r.latencyMs), 8)}  ${r.error ? `✗ ${r.error}` : (r.stop ?? "—")}${r.retries > 0 ? `  retries ${r.retries}` : ""}${prefix}`,
    );
  }
  out.push(
    "",
    "  est: stored known-input estimate, including known tools, or usage-based estimate; older records may differ.",
    "  read is reported cache usage; text ≈ is the unchanged message-text estimate, excluding tools and provider formatting.",
    "  Text estimates do not predict cache hits.",
    "",
  );
  const gaps = c.estimationGaps;
  out.push(
    gaps.samples === 0
      ? "  Observed estimate gaps: no eligible samples."
      : `  Observed estimate gaps: ${gaps.samples} samples · mean absolute ${fmtTok(Math.round(gaps.meanAbsoluteTokens as number))} tokens · mean absolute relative ${(gaps.meanAbsolutePercent as number).toFixed(1)}% · largest underestimate ${fmtTok(gaps.largestUnderestimateTokens as number)} tokens`,
    `  Same-request stored est vs reported input; ${c.requests - gaps.samples} excluded (missing/nonpositive input, aborted/error response or invalid estimate).`,
    "  Relative gaps use each reported input as denominator. Initial, custom, image or older estimates may omit input; these gaps do not certify accuracy.",
    "  C checks drift among comparable requests; a PASS does not establish accuracy.",
    "",
  );
  for (const k of c.checks) {
    out.push(
      `  ${k.status === "pass" ? "PASS" : k.status === "fail" ? "FAIL" : "····"}  ${k.id}  ${k.title}`,
    );
    out.push(`        ${k.detail}`);
  }
  const failed = c.checks.filter((k) => k.status === "fail").length;
  out.push(
    "",
    `${c.checks.filter((k) => k.status === "pass").length} passed · ${failed} failed · ${c.checks.filter((k) => k.status === "skip").length} skipped (not applicable or insufficient evidence)`,
    "",
  );
  return out;
}
