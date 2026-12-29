// 请求视图:一行一请求 → 七分区(概要 / 决策 / 发送 / 工具定义 / 线路 JSON / 接收 / 写入),
// 以及事件视图的行与详情。消息按请求边界重建;HTTP 正文优先读取实录,否则明确标记为当前适配器重建。

import { estimateTokens, toolDefinitionTokens } from "../src/context.js";
import { type AgentEvent, isConversationRequest } from "../src/events.js";
import { history } from "../src/history.js";
import { imageBytes } from "../src/images.js";
import {
  compactionState,
  editState,
  isProjected,
  type Message,
  requestMessages,
} from "../src/messages.js";
import {
  type PreparedInput,
  type Provider,
  parseEffort,
  type ToolDef,
  type WireOptions,
} from "../src/provider.js";
import { errorMessage } from "../src/providers/errors.js";
import { SESSION_DIRECTORY_PREFIX } from "../src/session-directory.js";
import { type SystemPrompt, systemParts, systemText } from "../src/system-prompt.js";
import { contentText } from "../src/tool-result.js";
import { compactionDecisionText } from "./cards.js";
import { renderExtEvent } from "./ext-events.js";
import { GOAL_SOURCE, isGoalCheck } from "./goal.js";
import { prefixBreaks, unchangedTextPrefix } from "./input-comparison.js";
import {
  cacheUsageLines,
  clock,
  firstLine,
  fmtMs,
  fmtTok,
  imageSlots,
  indent,
  messageTokens,
  pctOf,
  plural,
  roleLabel,
} from "./inspector-format.js";
import type { RequestRecording } from "./session-records.js";
import { c, G, selectedText } from "./theme.js";
import { plainDisplayText, visibleSourceText } from "./tui-format.js";
import { truncateToWidth } from "./ui/index.js";

type RequestEvent = Extract<AgentEvent, { type: "request" }>;
type AssistantEvent = Extract<AgentEvent, { type: "assistant/message" }>;
type RetryEvent = Extract<AgentEvent, { type: "retry" }>;
type RequestErrorEvent = Extract<AgentEvent, { type: "request/error" }>;
type CompactionEvent = Extract<AgentEvent, { type: "compaction" }>;

export type RequestRecord = {
  /** 从 1 起的序号。 */
  n: number;
  /** request 事件在日志中的下标,由核心 requestMessages 重建实际输入。 */
  index: number;
  request: RequestEvent;
  response?: AssistantEvent;
  /** 原始 assistant 的固定位置;准备参数不能只按可能复用的 callId 关联。 */
  responseIndex?: number;
  prepared?: Extract<AgentEvent, { type: "tool/arguments" }>[];
  /** 从追加事实派生;固定下标将执行返回与最终模型结果配对。 */
  executions?: { index: number; event: Extract<AgentEvent, { type: "tool/executed" }> }[];
  /** 本次回复后产生的工具结果;未执行的调用也有结果,不依赖原文附件。 */
  results: Extract<AgentEvent, { type: "tool/result" }>[];
  error?: RequestErrorEvent;
  /** 单次返回只按原请求下标关联,缺省usage不是零。 */
  usage?: Extract<AgentEvent, { type: "request/usage" }>;
  ended?: string;
  /** 这次 side 请求是 /goal 的评估,不是 /btw 的旁问。 */
  goal?: boolean;
  /** 整次摘要操作的结果与参与请求,合计不属于任何单次请求。 */
  compactionRequests?: number[];
  compaction?: CompactionEvent;
  branch?: Extract<AgentEvent, { type: "context/branch" }>;
  retries: RetryEvent[];
  /** 上一请求收尾之后、本请求发出之前发生的事:压缩、插话注入、终止、打断、切换模型。 */
  before: AgentEvent[];
};

/** 返回事实是请求用量证据;已声明归属的回答不能补齐缺失receipt。 */
export function requestUsage(rec: RequestRecord) {
  return rec.usage
    ? rec.usage.usage
    : rec.response?.request === undefined
      ? rec.response?.usage
      : undefined;
}

/** 把事件流按请求切段。纯函数。 */
export function collectRequests(events: readonly AgentEvent[]): RequestRecord[] {
  const out: RequestRecord[] = [];
  let pending: AgentEvent[] = [];
  let current: RequestRecord | undefined;
  const requests = new Map<number, RequestRecord>();
  let summary: RequestRecord[] = [];
  const finishSummary = (state: string, compaction?: CompactionEvent) => {
    const indices = summary.map((record) => record.index);
    for (const record of summary) {
      record.ended = state;
      if (compaction) {
        record.compaction = compaction;
        record.compactionRequests = indices;
      }
    }
    summary = [];
  };
  const responses = new Map<number, RequestRecord>();
  const relations = history(events);
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (!e) continue;
    switch (e.type) {
      case "request":
        // 旁问与正在进行的请求并行:单独成行,不接管其后的重试、错误与“之前发生的事”。
        if (e.reason === "side") {
          const side = {
            n: out.length + 1,
            index: i,
            request: e,
            results: [],
            retries: [],
            before: [],
            ...(isGoalCheck(e) && { goal: true }),
          };
          out.push(side);
          requests.set(i, side);
          break;
        }
        if (e.reason !== "compaction") finishSummary("ended without a recorded operation result");
        if (current?.request.reason === "branch-summary")
          current.ended ??= "summary not applied; source route kept";
        current = {
          n: out.length + 1,
          index: i,
          request: e,
          results: [],
          prepared: [],
          executions: [],
          retries: [],
          before: pending,
        };
        pending = [];
        out.push(current);
        requests.set(i, current);
        if (e.reason === "compaction") summary.push(current);
        break;
      case "request/usage": {
        const owner = requests.get(e.request);
        if (owner && !owner.usage) owner.usage = e;
        if (owner?.request.reason === "branch-summary")
          owner.ended ??= "summary returned; source route kept";
        break;
      }
      case "retry":
        (e.request === undefined ? current : requests.get(e.request))?.retries.push(e);
        break;
      case "request/error": {
        // 旧日志不带下标,按当前请求归属;旁问的失败只标在旁问那一行。
        const owner = e.request === undefined ? current : requests.get(e.request);
        if (owner && !owner.response) owner.error = e;
        if (owner?.request.reason !== "side") finishSummary("operation failed");
        break;
      }
      case "assistant/message": {
        const owner = e.request === undefined ? current : requests.get(e.request);
        if (
          owner &&
          !owner.response &&
          owner.request.reason !== "branch-summary" &&
          (e.request === undefined || isConversationRequest(owner.request)) &&
          (e.request !== undefined || !owner.error)
        ) {
          owner.response = e;
          owner.responseIndex = i;
          responses.set(i, owner);
        }
        break;
      }
      case "tool/arguments":
        responses.get(e.callEvent)?.prepared?.push(e);
        break;
      case "tool/executed": {
        const owner = responses.get(e.callEvent);
        if (
          owner?.response?.toolCalls.some((call) => call.id === e.callId && call.name === e.name)
        ) {
          owner.executions?.push({ index: i, event: e });
        }
        break;
      }
      case "tool/result": {
        const callEvent = relations.callOwner(i);
        const owner =
          callEvent !== undefined
            ? responses.get(callEvent)
            : e.callEvent === undefined &&
                e.executionEvent === undefined &&
                current &&
                isConversationRequest(current.request) &&
                history(events, i).has(current?.index ?? -1)
              ? current
              : undefined;
        owner?.results.push(e);
        break;
      }
      case "compaction":
        finishSummary("operation completed", e);
        pending.push(e);
        break;
      case "context/branch": {
        const owner = e.request === undefined ? undefined : requests.get(e.request);
        if (owner?.request.reason === "branch-summary") {
          owner.branch = e;
          owner.ended = "branch summary applied";
        }
        pending.push(e);
        break;
      }
      case "decision":
        if (e.slot === "compaction") finishSummary(e.reason);
        pending.push(e);
        break;
      case "session/interrupt":
      case "session/exit":
        finishSummary("interrupted");
        if (current?.request.reason === "branch-summary")
          current.ended = "interrupted; source route kept";
        pending.push(e);
        break;
      case "session/recovered":
      case "session/model":
      case "session/slot":
      case "tools/snapshot":
      case "tools/replay":
      case "context/edit":
      case "context/drop":
      case "context/select":
        pending.push(e);
        break;
      case "ext/event":
        if (e.source === "btw") {
          const owner = requests.get(e.payload.request as number);
          if (owner)
            owner.ended = e.payload.error ? "failed" : "answered · not added to the conversation";
          break;
        }
        // 目标评估的结论或暂停事件补上那一行的结果。
        if (e.source === GOAL_SOURCE && typeof e.payload.request === "number") {
          const owner = requests.get(e.payload.request);
          if (owner?.goal) {
            owner.ended =
              e.kind === "verdict"
                ? `goal ${e.payload.met ? "met" : e.payload.impossible ? "impossible" : "not met"}`
                : "goal paused";
          }
        }
        if (renderExtEvent(e)) pending.push(e);
        break;
      default:
        break;
    }
  }
  return out;
}

export const SECTIONS = [
  "summary",
  "decisions",
  "sent",
  "tool defs",
  "wire JSON",
  "received",
  "written",
] as const;
export type Section = 1 | 2 | 3 | 4 | 5 | 6 | 7;

// ---------- 前缀与缓存 ----------

/** 与 checkup 判据 A 同一基线:摘要请求不更新"上一次发出的消息"。records 是会话全部请求。 */
export function previousConversation(
  records: readonly RequestRecord[],
  position: number,
): RequestRecord | undefined {
  for (let i = position - 1; i >= 0; i--) {
    const rec = records[i] as RequestRecord;
    if (isConversationRequest(rec.request)) return rec;
  }
  return undefined;
}

export type PrefixState =
  | { kind: "first" }
  | { kind: "kept" }
  | { kind: "changed"; at: number; breaks: string[] };

/**
 * 日志投影比较,不读实录文件。只比消息可读正文,工具定义与回传状态在发送页另列;
 * 打断原因收集基线之后到本请求的全部 before,中间隔着摘要请求时也不漏。
 */
export function requestPrefix(
  events: readonly AgentEvent[],
  records: readonly RequestRecord[],
  position: number,
  /** 相邻请求互为基线;调用方可传入带记忆的投影,避免同一请求重投两次。 */
  messagesAt: (index: number) => readonly Message[] = (index) => requestMessages(events, index),
): PrefixState {
  const rec = records[position];
  const prior = previousConversation(records, position);
  if (!rec || !prior) return { kind: "first" };
  const before = messagesAt(prior.index);
  const keep = unchangedTextPrefix(before, messagesAt(rec.index));
  if (keep === before.length) return { kind: "kept" };
  return {
    kind: "changed",
    at: keep + 1,
    breaks: prefixBreaks(records.slice(prior.n, position + 1).flatMap((r) => r.before)),
  };
}

/** 列表与详情标题共用的一段:前缀状态加供应商报告的缓存命中;缺失写 not reported,不当作 0%。 */
export function prefixCacheLabel(state: PrefixState, rec: RequestRecord): string {
  const prefix =
    state.kind === "first"
      ? "first request"
      : state.kind === "kept"
        ? "prefix kept"
        : `prefix changed at message ${state.at}${state.breaks.length ? ` (${state.breaks.join(", ")})` : ""}`;
  const u = requestUsage(rec);
  const hit = u?.cacheReadTokens;
  const cache =
    hit === undefined || !u
      ? "cache not reported"
      : Number.isFinite(hit) && hit >= 0 && u.inputTokens > 0 && hit <= u.inputTokens
        ? `cache ${pctOf(hit, u.inputTokens)}`
        : "cache unavailable";
  return `${prefix} · ${cache}`;
}

// ---------- 请求列表 ----------

const INPUT_CELLS = 8;

/** 各请求里最大的一次输入;列表的横条都按它画,一列看下来就是上下文怎样变大。 */
export function largestInput(records: readonly RequestRecord[]): number {
  return Math.max(0, ...records.map((rec) => requestUsage(rec)?.inputTokens ?? 0));
}

/** 一次请求的输入:实心是缓存命中,空心是这次重新读的。没有实测用量时留空,不拿估算冒充。 */
function inputBar(rec: RequestRecord, largest: number): string {
  const u = requestUsage(rec);
  if (!u || !(u.inputTokens > 0) || largest <= 0) return " ".repeat(INPUT_CELLS);
  const cells = Math.max(1, Math.round((u.inputTokens / largest) * INPUT_CELLS));
  const hit = Math.min(1, Math.max(0, (u.cacheReadTokens ?? 0) / u.inputTokens));
  const cached = Math.round(hit * cells);
  return `${"█".repeat(cached)}${"░".repeat(cells - cached)}`.padEnd(INPUT_CELLS);
}

/** compare 是前缀与缓存段,放在行尾,窄屏不挤掉错误与停止原因;给出时缓存改由它以比例显示,不再在实测里重复 token 数。 */
function listParts(
  rec: RequestRecord,
  largest: number,
  compare?: string,
): { head: string; tail: string } {
  const head = `#${rec.n}`.padEnd(4);
  // 界面里(有 compare)一行装不下供应商名,打开请求看全名;replay 逐行打印时写全。
  // replay 直接打到终端:会话文件可能是别人给的。
  const model = plainDisplayText(
    `${rec.request.selectedModel ? `${rec.request.selectedModel} → ` : ""}${rec.request.provider && !compare ? `${rec.request.provider}/` : ""}${rec.request.model}`,
  );
  const u = requestUsage(rec);
  // 有实测输入就不写发送前的估算:同一个量写两遍会把行尾的前缀状态挤出去;估算在详情页。
  const sent = `${plural(rec.request.messages, "msg")}${rec.request.estimatedTokens === null ? "  native context size unknown" : u ? "" : `  ≈${fmtTok(rec.request.estimatedTokens)}`}`;
  const measured = u
    ? `→ ${fmtTok(u.inputTokens)}${!compare && u.cacheReadTokens !== undefined ? ` (cache ${fmtTok(u.cacheReadTokens)})` : ""}  +${fmtTok(u.outputTokens)}`
    : "→ no usage";
  let tail: string;
  if (rec.error) {
    tail = `${c.danger(`✗ ${rec.error.status ?? ""} ${firstLine(rec.error.error)}`.trim())}${rec.usage ? `  ${measured}` : ""}`;
  } else if (rec.response) {
    tail = `${measured}  ${fmtMs(rec.response.latencyMs)}  ${rec.response.stopReason}`;
  } else if (rec.usage) {
    tail = `${u ? measured : "→ usage not provided"}  returned${rec.ended ? ` · ${rec.ended}` : ""}`;
  } else if (rec.compaction) {
    tail = "→ operation completed · individual usage unavailable";
  } else if (rec.ended) {
    tail = rec.ended;
  } else {
    tail = rec.request.reason === "compaction" ? "… no result" : "… in progress";
  }
  const retry = rec.retries.length > 0 ? `  retries ${rec.retries.length}` : "";
  // 请求种类放在前面:一眼分出正常步、压缩摘要、溢出重发;行尾被截断也不丢这个信息。
  const kind =
    rec.request.reason === "overflow-retry"
      ? "overflow retry  "
      : rec.request.reason === "compaction"
        ? "compaction  "
        : rec.request.reason === "branch-summary"
          ? "branch summary  "
          : rec.request.reason === "side"
            ? rec.goal
              ? "goal check  "
              : "side  "
            : "";
  return {
    head: `${head} ${clock(rec.request.at)}  ${inputBar(rec, largest)}  ${model}  ${kind}${sent}`,
    tail: `${tail}${retry}${compare ? `  ${compare}` : ""}`,
  };
}

export function listRow(
  rec: RequestRecord,
  selected: boolean,
  largest: number,
  compare?: string,
): string {
  const { head, tail } = listParts(rec, largest, compare);
  const body = `${head}  ${tail}`;
  return `${selected ? selectedText(G.cursor) : " "} ${selected ? selectedText(body) : c.muted(body)}`;
}

/** 窄屏的第二行专门留给结果,避免缓存、输出和停止原因被右侧截断。 */
export function narrowListRows(
  rec: RequestRecord,
  selected: boolean,
  largest: number,
  compare?: string,
): string[] {
  const { head, tail } = listParts(rec, largest, compare);
  const tone = selected ? selectedText : c.muted;
  return [`${selected ? selectedText(G.cursor) : " "} ${tone(head)}`, `  ${tone(tail)}`];
}

// ---------- 请求详情的七个分区 ----------

/** 只概括当前请求边界内的事实,不把工具结果冒充本次模型已经看到的内容。 */
export function exchangeLines(
  events: readonly AgentEvent[],
  rec: RequestRecord,
  messages: Message[],
  previous: { n: number; messages: Message[] } | undefined,
  recording: RequestRecording | undefined,
): string[] {
  const next = events.findIndex((e, i) => i > rec.index && e.type === "request");
  const after = events.slice(rec.index + 1, next < 0 ? events.length : next);
  const unknown =
    rec.results.filter((e) => e.outcome === "unknown").length +
    after.filter((e) => e.type === "tool/unresolved").length;
  const keep = unchangedTextPrefix(previous?.messages, messages);
  return [
    c.bold(c.text("Round trip")),
    c.text(
      `Input: ${plural(messages.length, "message")} from the log · ${plural(rec.request.tools.length, "tool")}`,
    ),
    c.muted(
      previous
        ? `vs #${previous.n}: ${keep}/${previous.messages.length} previous message texts kept as prefix · ${messages.length - keep} following messages`
        : "First request: no earlier input to compare",
    ),
    c.text(
      `Response: ${rec.error ? "request failed" : rec.response ? `${rec.response.stopReason} · ${rec.response.toolCalls.length} tool calls` : (rec.ended ?? (rec.usage ? "request returned" : "no result recorded yet"))}`,
    ),
    c.muted(
      `After response: ${rec.results.length} tool results · ${unknown} unknown · ${next < 0 ? "no next request recorded" : `next input is #${rec.n + 1}`}`,
    ),
    ...cacheUsageLines(requestUsage(rec)).map(c.muted),
    c.subtle(
      `HTTP body: ${recording?.attempts?.length ? `${plural(recording.attempts.length, "attempt")} recorded before dispatch; open 5 to read` : "not captured; 5 shows reconstruction when possible"}`,
    ),
    c.subtle(
      `HTTP responses: ${recording?.attempts?.length ? `${plural(recording.attempts.length, "attempt")} recorded` : "not available here"}`,
    ),
    ...(recording?.error ? [c.danger(recording.error)] : []),
    ...(recording?.attempts?.map((a) =>
      c.muted(
        `Attempt ${a.n}: ${a.status === undefined ? "no HTTP response" : `HTTP ${a.status}`} · capture ${a.state}`,
      ),
    ) ?? []),
    c.muted("3 input · 4 tools · 5 HTTP body · 6 response · 7 recorded events"),
  ];
}

export function summaryLines(rec: RequestRecord, messages: Message[]): string[] {
  const r = rec.request;
  const u = requestUsage(rec);
  const total = messages.reduce((n, m) => n + messageTokens(m), 0);
  const row = (k: string, v: string) => `${c.muted(k.padEnd(12))} ${c.text(v)}`;
  const REASONS = {
    turn: "turn",
    "overflow-retry": "resend after overflow compaction",
    compaction:
      "summary request from the compaction strategy (the context is sent in exchange for a summary)",
    "branch-summary": "branch summary request (departing route only; explicit history navigation)",
    side: "side question (/btw): the next request's messages plus the question; the answer is not added to the conversation",
  } as const;
  const lines = [
    row("time", `${r.at}`),
    row("model", r.model),
    row(
      "reason",
      r.operation === "compact"
        ? "native compact request"
        : rec.goal
          ? "goal check (/goal): the next request's messages plus the condition; the verdict is not added to the conversation"
          : REASONS[r.reason],
    ),
    row(
      "effort",
      r.operation === "compact"
        ? "not applicable to native compact"
        : (r.effort ?? "not sent (Model default)"),
    ),
    ...(r.maxTokens !== undefined
      ? [row("output limit", `${r.maxTokens} tokens (this request)`)]
      : []),
    row(
      "sent",
      `${plural(r.messages, "message")} · ${plural(r.tools.length, "tool")} · ${r.estimatedTokens === null ? "native context size unknown" : `estimated ${r.estimatedTokens} tok`}`,
    ),
    row(
      "estimate",
      "Recorded local estimate: valid prior usage plus a text tail, or known message text and tool definitions (chars/4). Older recordings may omit tools. Images, opaque blocks and provider framing have no local estimate.",
    ),
  ];
  if (rec.compaction?.strategy) lines.push(row("strategy", rec.compaction.strategy));
  if (rec.usage && !rec.usage.usage) lines.push(row("usage", "not provided for this return"));
  else if (!u && r.reason === "compaction")
    lines.push(row("usage", "individual usage unavailable"));
  if (rec.ended) lines.push(row("operation", rec.ended));
  if (rec.compaction?.usage)
    lines.push(
      row(
        "operation total (known usage)",
        `${rec.compaction.usage.inputTokens} in · ${rec.compaction.usage.outputTokens} out · requests ${(rec.compactionRequests ?? []).map((index) => `#${index}`).join(", ")} (event indices)`,
      ),
    );

  if (r.threshold !== undefined && r.estimatedTokens !== null) {
    const room = r.threshold - r.estimatedTokens;
    lines.push(
      row(
        "threshold",
        room > 0
          ? `${r.threshold} tok · ${pctOf(r.estimatedTokens, r.threshold)} used · ${room} tok left before compaction`
          : `${r.threshold} tok · over by ${-room} tok; recorded compaction actions are in 2 decisions`,
      ),
    );
  }
  if (u) {
    const drift =
      r.estimatedTokens !== null && r.estimatedTokens > 0 ? u.inputTokens / r.estimatedTokens : 0;
    lines.push(
      row(
        "measured in",
        `${u.inputTokens} tok${r.estimatedTokens === null ? " (prior estimate unknown)" : ` (${Math.round(drift * 100)}% of estimate)`}${u.cacheReadTokens !== undefined ? ` · cache hit ${u.cacheReadTokens} tok (${pctOf(u.cacheReadTokens, u.inputTokens)})` : ""}`,
      ),
    );
    lines.push(
      row(
        "measured out",
        `${u.outputTokens} tok${u.reasoningTokens !== undefined ? ` · reasoning ${u.reasoningTokens}` : ""}`,
      ),
    );
  }
  if (rec.response) {
    lines.push(row("stop reason", rec.response.stopReason));
    lines.push(row("latency", fmtMs(rec.response.latencyMs)));
    lines.push(row("tool calls", `${rec.response.toolCalls.length}`));
  }
  if (rec.error)
    lines.push(row("failed", c.danger(`${rec.error.status ?? ""} ${rec.error.error}`.trim())));
  lines.push(row("retries", rec.retries.length === 0 ? "none" : `${rec.retries.length}`));
  lines.push("");
  lines.push(c.muted("share of known message text by role (estimated)"));
  const byRole = new Map<string, number>();
  for (const m of messages) {
    const k = m.role === "tool" ? `tool result ${m.name}` : m.role;
    byRole.set(k, (byRole.get(k) ?? 0) + messageTokens(m));
  }
  for (const [k, v] of [...byRole.entries()].sort((a, b) => b[1] - a[1])) {
    // 不到半格的留空:每项都至少画一格时,0% 与 4% 看上去一样长。
    const bar = "█".repeat(Math.round((v / Math.max(1, total)) * 24)).padEnd(24);
    lines.push(`${c.subtle(bar)} ${pctOf(v, total).padStart(4)}  ${c.muted(`${v} tok · ${k}`)}`);
  }
  return lines;
}

export function decisionLines(rec: RequestRecord): string[] {
  const lines: string[] = [];
  const auto = rec.request.threshold;
  if (auto !== undefined && rec.request.estimatedTokens === null) {
    lines.push(
      c.subtle("Native context size unknown; continue before recalibrating from ordinary usage."),
    );
  } else if (auto !== undefined) {
    lines.push(
      rec.request.estimatedTokens !== null && rec.request.estimatedTokens > auto
        ? `${c.muted("·")} recorded threshold: estimated ${rec.request.estimatedTokens} > ${auto}; above threshold`
        : `${c.subtle("·")} recorded threshold: estimated ${rec.request.estimatedTokens} ≤ ${auto}; below threshold`,
    );
  } else {
    lines.push(`${c.subtle("·")} no threshold recorded for this request`);
  }
  for (const e of rec.before) {
    switch (e.type) {
      case "compaction": {
        const parts: string[] = [];
        if (e.summary !== undefined)
          parts.push(`summary covers events ${e.coversFrom ?? 1}-${e.coversUpTo}`);
        if (e.cleared?.length) parts.push(`cleared ${e.cleared.length} tool results`);
        if (e.tokensBefore !== undefined) parts.push(`${fmtTok(e.tokensBefore)} tok before`);
        if (e.native)
          parts.push(`native window ${plural(e.native.output.length, "item")}; size unknown`);
        if (e.usage)
          parts.push(
            `operation total (known usage) ${e.usage.inputTokens}→${e.usage.outputTokens} tok`,
          );
        lines.push(
          `${c.notice("≈")} compaction${e.strategy ? ` (${e.strategy})` : ""}: ${parts.join(", ")}`,
        );
        break;
      }
      case "decision":
        lines.push(
          e.slot === "steering"
            ? `${c.muted("·")} steering injected ${e.injected} (${e.boundary} boundary)`
            : e.slot === "execution"
              ? `${c.muted("·")} parallel execution of ${e.parallel} calls: ${e.tools.join(", ")}`
              : e.slot === "plan"
                ? `${c.muted("·")} plan restated at step ${e.steps} (${e.reason === "compacted" ? "after compaction" : "not updated for a while"})`
                : e.slot === "facts"
                  ? `${c.muted("·")} fact injected: ${e.note}`
                  : e.slot === "compaction"
                    ? `${c.muted("·")} ${compactionDecisionText(e)}`
                    : `${c.muted("·")} termination stopped the loop at step ${e.steps}: ${e.reason}`,
        );
        break;
      case "session/interrupt":
        lines.push(`${c.danger("·")} interrupted by the user`);
        break;
      case "session/recovered":
        lines.push(
          `${c.danger("·")} recovered: dropped ${e.droppedBytes} bytes of a half-written line at the end of the log`,
        );
        break;
      case "ext/event": {
        const r = renderExtEvent(e);
        if (r) lines.push(c[r.tone](r.text));
        break;
      }
      case "session/model":
        lines.push(`${c.muted("·")} model switched to ${e.model}`);
        break;
      case "session/slot":
        lines.push(`${c.muted("·")} slot ${e.slot} → ${e.value}`);
        break;
      case "tools/snapshot":
        lines.push(`${c.muted("·")} tool definitions captured: ${plural(e.tools.length, "tool")}`);
        break;
      case "tools/replay":
        lines.push(
          `${c.muted("·")} signed thinking replay: ${e.invalid.length} disabled, ${e.omitted.length} omitted from context`,
        );
        break;
      case "context/edit":
        lines.push(
          `${c.danger("·")} the user edited event #${e.target}.${e.field}${e.field === "content" && e.block !== undefined ? `[${e.block}]` : ""} (${(e.field === "system" ? systemText(e.value) : e.value).length} chars${e.note ? `; ${e.note}` : ""})`,
        );
        break;
      case "context/drop":
        lines.push(
          `${c.danger("·")} the user dropped event #${e.target}${e.note ? ` (${e.note})` : ""}`,
        );
        break;
      case "context/select":
        lines.push(`${c.muted("·")} history selected after #${e.target}`);
        break;
      case "context/branch":
        lines.push(`${c.muted("·")} Conversation branch summary added after #${e.target}`);
        break;
      default:
        break;
    }
  }
  for (const r of rec.retries) {
    lines.push(
      `${c.danger("·")} retry ${r.attempt}: ${r.status ?? ""} ${firstLine(r.error)}, waited ${fmtMs(r.delayMs)}`,
    );
  }
  if (rec.error)
    lines.push(`${c.danger("✗")} failed: ${rec.error.status ?? ""} ${rec.error.error}`);
  if (rec.response?.stopReason === "length")
    lines.push(
      rec.response.toolCalls.length > 0
        ? `${c.muted("·")} output truncated: tool calls in this step are not executed; each receives an error result`
        : `${c.muted("·")} response incomplete: output or context limit reached; no automatic continuation`,
    );
  if (rec.response?.stopReason === "aborted")
    lines.push(`${c.danger("·")} response interrupted: the partial text is in the log`);
  lines.push("");
  lines.push(
    c.subtle("Recorded decisions for this request; this is not a complete execution recording."),
  );
  return lines;
}

export function sentLines(
  messages: Message[],
  folded: boolean,
  prompt?: SystemPrompt,
  previous?: Message[],
): string[] {
  const total = messages.reduce((n, m) => n + messageTokens(m), 0);
  const lines: string[] = [
    c.muted(
      "Input reconstructed from recorded events. Provider formatting is shown in 5 wire JSON.",
    ),
    c.subtle(
      `${plural(messages.length, "message")}, estimated ${total} tok. ${folded ? "body previews" : "full bodies"}`,
    ),
    "",
  ];
  const keep = unchangedTextPrefix(previous, messages);
  messages.forEach((m, i) => {
    const tok = messageTokens(m);
    lines.push(
      `${c.text(`[${i + 1}] ${roleLabel(m)}`)}  ${c.muted(`~${tok} tok · ${pctOf(tok, total)}${previous ? (i < keep ? " · unchanged text prefix" : " · after text prefix") : ""}`)}${m.edited ? c.notice("  ✎ edited (original in the events view)") : ""}`,
    );
    lines.push(...messageBodyLines(m, folded, prompt));
    lines.push("");
  });
  return lines;
}

/** 输入正文的单一格式器;列表和文本回放共用。 */
export function messageBodyLines(m: Message, folded: boolean, prompt?: SystemPrompt): string[] {
  const lines: string[] = [];
  const content = visibleSourceText(contentText(m.content, { images: true }));
  if (m.role === "user" && m.images?.length)
    lines.push(
      ...m.images.flatMap((image, i) => [
        c.muted(
          `Image ${i + 1}: ${visibleSourceText(image.name ?? image.mimeType)} · ${imageBytes(image)} bytes · full data in HTTP JSON`,
        ),
        // 折叠预览只留文字。
        ...(folded ? [] : imageSlots([image])),
      ]),
    );
  // 结构只归属于同一时点且正文一致的输入;自定义 assemble 仍显示其实际全文。
  if (m.role === "system" && prompt !== undefined && systemText(prompt) === m.content) {
    const sections = systemParts(prompt);
    const chars = sections
      .filter((section) => section.enabled)
      .reduce((n, section) => n + section.text.length, 0);
    lines.push(c.subtle("    System sections for this input:"));
    for (const section of sections)
      lines.push(
        c.subtle(
          `    ├ ${visibleSourceText(section.name)} [${visibleSourceText(section.id)}] ${section.enabled ? "on" : "off"}  ${estimateTokens(section.text)} tok${section.enabled ? ` · ${pctOf(section.text.length, chars)}` : ""}${section.source ? `  ${visibleSourceText(section.source)}` : ""}`,
        ),
      );
  }
  if (m.role === "assistant" && m.reasoning) {
    const reasoning = visibleSourceText(m.reasoning);
    lines.push(
      c.muted(
        m.reasoningKind === "summary"
          ? "    Thinking summary (display only; provider data below carries state)"
          : "    Thinking text (adapter decides how it is sent)",
      ),
    );
    lines.push(
      ...(folded
        ? [c.subtle(`    thinking ${firstLine(reasoning)}`)]
        : indent(reasoning).map((l) => c.subtle(c.italic(l)))),
    );
  }
  if (m.role === "assistant" && m.opaque !== undefined) {
    const value = JSON.stringify(m.opaque, null, 2);
    lines.push(c.muted(`    Provider data · ${value.length} chars`));
    if (!folded) lines.push(...indent(visibleSourceText(value)).map((l) => c.subtle(l)));
  }
  if (m.content) {
    lines.push(
      ...(folded
        ? [c.text(`    ${truncateToWidth(firstLine(content), 120, "…")}`)]
        : indent(content).map((l) => c.text(l))),
    );
  }
  if (!folded && m.role !== "user") lines.push(...imageSlots(m.content));
  if (m.role === "assistant") {
    for (const tc of m.toolCalls) {
      const args = visibleSourceText(JSON.stringify(tc.args));
      lines.push(
        c.muted(
          `    » ${visibleSourceText(tc.name)} ${folded ? truncateToWidth(args, 100, "…") : args}  ${c.subtle(visibleSourceText(tc.id))}`,
        ),
      );
    }
  }
  return lines;
}

export function toolLines(
  defs: readonly ToolDef[] | undefined,
  names = defs?.map((d) => d.name) ?? [],
  recording?: RequestRecording,
): string[] {
  const evidence = recording?.error ? [c.danger(recording.error)] : [];
  if (recording?.bodies.length) {
    let readable = false;
    evidence.push(
      ...recording.bodies.flatMap((body, i) => {
        try {
          const payload = JSON.parse(body) as { tools?: unknown };
          const tools = JSON.stringify(payload.tools ?? null, null, 2);
          readable = true;
          return [
            c.bold(c.text(`Captured tools · HTTP attempt ${i + 1}`)),
            ...visibleSourceText(tools)
              .split("\n")
              .map((l) => c.text(l)),
            c.subtle("Provider format; complete body in 5 wire JSON."),
            "",
          ];
        } catch {
          return [
            c.danger(
              `HTTP attempt ${i + 1}: captured tool definitions are unreadable; see 5 wire JSON.`,
            ),
          ];
        }
      }),
    );
    if (readable) return evidence;
  }
  if (defs === undefined)
    return [
      ...evidence,
      c.notice("Historical tool definitions are unavailable for this request."),
      ...(names.length
        ? [c.muted(`Recorded tool names: ${visibleSourceText(names.join(", "))}`)]
        : [c.subtle("No tool names recorded; the historical definitions are unknown.")]),
    ];
  if (defs.length === 0)
    return [
      ...evidence,
      c.muted("The recorded request explicitly declares an empty tool list."),
      c.subtle("No tools were sent in this request."),
    ];
  const origin = c.muted("Historical definitions from the tool snapshot before this request.");
  const lines: string[] = [
    ...evidence,
    c.muted(`Recorded tool names: ${visibleSourceText(names.join(", "))}`),
    origin,
    c.subtle(
      `${defs.length} historical tool definitions, estimated ${toolDefinitionTokens(defs)} tok. Provider framing is not estimated.`,
    ),
    "",
  ];
  for (const d of defs) {
    lines.push(
      `${c.text(visibleSourceText(d.name))}  ${c.muted(`≈${toolDefinitionTokens([d])} tok`)}`,
    );
    lines.push(
      ...indent(visibleSourceText(d.description || "(no description)")).map((l) => c.text(l)),
    );
    lines.push(
      ...indent(visibleSourceText(JSON.stringify(d.parameters, null, 2))).map((l) => c.subtle(l)),
    );
    lines.push("");
  }
  return lines;
}

/** 一段内容的可读文字:字符串原样,块数组取各块的 text。 */
function wireText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return value
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  return "";
}

/**
 * 请求正文的布局:顶层每个字段按发送顺序一行,写明里面是什么、多少字符。
 * 正文是什么协议就列什么字段(messages、input、system、instructions、tools 等),不按协议写死。
 */
export function wireLayout(body: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const rows: [field: string, what: string, chars: number | undefined][] = [];
  const size = (value: unknown) => JSON.stringify(value)?.length ?? 0;
  const cut = (text: string, max: number) => {
    const line = firstLine(visibleSourceText(text));
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  };
  const preview = (text: string) => cut(text, 52);
  const cached = (item: unknown) =>
    JSON.stringify(item)?.includes('"cache_control"') ? " · cache breakpoint" : "";
  for (const [key, value] of Object.entries(parsed)) {
    if (key === "tools" && Array.isArray(value)) {
      const names = value.map((tool) => {
        const t = tool as { name?: string; function?: { name?: string } };
        return t.function?.name ?? t.name ?? "?";
      });
      rows.push([
        key,
        `${value.length} tool definitions: ${names.join(" ")}${cached(value)}`,
        size(value),
      ]);
    } else if (
      (key === "messages" || key === "input") &&
      Array.isArray(value) &&
      value.every((item) => item && typeof item === "object")
    ) {
      value.forEach((item, index) => {
        const m = item as {
          role?: string;
          type?: string;
          content?: unknown;
          tool_calls?: unknown[];
          reasoning_content?: string;
        };
        const text = wireText(m.content);
        const who =
          m.role === "user" && text.startsWith(SESSION_DIRECTORY_PREFIX)
            ? "user · session directory and environment, added by Clarook"
            : (m.role ?? m.type ?? "item");
        const extras = [
          m.reasoning_content ? `reasoning ${m.reasoning_content.length} chars` : "",
          m.tool_calls?.length ? `${m.tool_calls.length} tool call(s)` : "",
        ].filter(Boolean);
        rows.push([
          `${key}[${index}]`,
          `${who}${text ? ` · ${preview(text)}` : ""}${extras.length ? ` · ${extras.join(" · ")}` : ""}${cached(item)}`,
          size(item),
        ]);
      });
    } else if (key === "system" || key === "instructions") {
      rows.push([key, `system prompt · ${preview(wireText(value))}${cached(value)}`, size(value)]);
    } else if (value !== null && typeof value === "object") {
      rows.push([key, cut(JSON.stringify(value), 60), size(value)]);
    } else rows.push([key, String(value), undefined]);
  }
  // 中间的往来很长时只留头尾:开头是稳定前缀,结尾是这次新增的。
  const KEEP_HEAD = 6;
  const KEEP_TAIL = 4;
  const turns = rows.filter(([field]) => /^(messages|input)\[/.test(field));
  const hidden = new Set(
    turns.length > KEEP_HEAD + KEEP_TAIL + 1 ? turns.slice(KEEP_HEAD, -KEEP_TAIL) : [],
  );
  const width = Math.max(...rows.map(([field]) => field.length));
  const lines = [c.bold(c.text("Request layout · fields in the order sent · size in characters"))];
  let skipped = false;
  for (const row of rows) {
    if (hidden.has(row)) {
      if (!skipped)
        lines.push(c.subtle(`  ${"…".padEnd(width)}  ${hidden.size} more items, in full below`));
      skipped = true;
      continue;
    }
    const [field, what, chars] = row;
    lines.push(
      `  ${c.text(field.padEnd(width))}  ${c.muted(chars === undefined ? "".padStart(7) : String(chars).padStart(7))}  ${c.text(what)}`,
    );
  }
  return lines;
}

export function wireLines(
  provider: Provider | undefined,
  input: PreparedInput,
  defs: readonly ToolDef[] | undefined,
  effort?: string,
  recording?: RequestRecording,
  missing: string[] = [],
  maxTokens?: number,
  purpose?: WireOptions["purpose"] | "compact",
): string[] {
  const warnings = recording?.error ? [c.danger(recording.error)] : [];
  if (recording?.bodies.length)
    return [
      ...warnings,
      ...recording.bodies.flatMap((body, i) => {
        try {
          const json = JSON.stringify(JSON.parse(body), null, 2);
          return [
            "",
            c.muted(
              "Captured before HTTP dispatch; delivery is not proven. No auth headers captured.",
            ),
            ...wireLayout(body),
            "",
            c.bold(c.text(`HTTP attempt ${i + 1} · ${body.length} chars · formatted for viewing`)),
            ...visibleSourceText(json)
              .split("\n")
              .map((l) => c.text(l)),
          ];
        } catch {
          return [
            "",
            c.danger("HTTP request capture is unavailable or unreadable."),
            ...visibleSourceText(body)
              .split("\n")
              .map((l) => c.text(l)),
          ];
        }
      }),
    ];
  if (purpose !== "compact" && (defs === undefined || missing.length))
    return [
      ...warnings,
      c.danger(
        `Cannot reconstruct: historical tool definitions are unavailable${missing.length ? `: ${visibleSourceText(missing.join(", "))}` : "."}`,
      ),
      c.subtle("3 sent still shows messages reconstructed from the log."),
    ];
  if (purpose === "compact" ? !provider?.compactWire : !provider?.wire) {
    return [
      ...warnings,
      c.subtle(
        `This provider has no ${purpose === "compact" ? "compactWire" : "wire"}(); the wire body cannot be rebuilt. The sent section shows the kernel projection.`,
      ),
    ];
  }
  const level = effort ? parseEffort(effort) : undefined;
  let body: unknown;
  try {
    body =
      purpose === "compact"
        ? provider?.compactWire?.(input)
        : provider?.wire?.(input, [...(defs ?? [])], {
            ...(level && { effort: level }),
            ...(maxTokens !== undefined && { maxTokens }),
            ...(purpose === "summary" && { purpose }),
          });
  } catch (error) {
    return [
      ...warnings,
      c.danger(`Cannot reconstruct: ${visibleSourceText(errorMessage(error))}`),
      c.subtle("Current adapter settings may differ from this request's original settings."),
    ];
  }
  const json = JSON.stringify(body, null, 2);
  return [
    ...warnings,
    c.subtle(`Reconstructed preview · ${json.length} chars · not a captured HTTP body.`),
    c.notice(
      "Uses historical tool definitions and available provider settings; historical provider settings may differ.",
    ),
    "",
    ...visibleSourceText(json)
      .split("\n")
      .map((l) => c.text(l)),
  ];
}

// ---------- 请求正文重建与写入视图 ----------

const SHAPES = new Set(["compaction", "context/edit", "context/drop"]);

function visibility(e: AgentEvent, events: readonly AgentEvent[]): string {
  if (isProjected(e, events)) return "model-visible";
  if (SHAPES.has(e.type)) return "shapes projection";
  return "people only";
}

function jsonLines(e: AgentEvent, pad: string): string[] {
  return visibleSourceText(JSON.stringify(e, null, 2))
    .split("\n")
    .map((l) => pad + l);
}

/** 第 7 分区:这次请求之后追加进日志的事件,原样 JSON。 */
export function writtenLines(
  events: readonly AgentEvent[],
  rec: RequestRecord,
  until: number,
): string[] {
  const lines: string[] = [
    c.subtle(
      `Events appended after request #${rec.n} (indices ${rec.index + 1} to ${until - 1}), recorded JSON.`,
    ),
    "",
  ];
  if (until <= rec.index + 1) {
    lines.push(c.subtle("(none yet)"));
    return lines;
  }
  for (let i = rec.index + 1; i < until; i++) {
    const e = events[i];
    if (!e) continue;
    lines.push(
      `${c.text(`#${i}`)} ${c.text(e.type)}  ${c.muted(`${JSON.stringify(e).length} chars · ${visibility(e, events)}`)}`,
    );
    lines.push(...jsonLines(e, "    ").map((l) => c.subtle(l)));
    lines.push("");
  }
  return lines;
}

/** 单条事件的原样 JSON 视图。 */
export function eventLines(events: readonly AgentEvent[], i: number): string[] {
  const e = events[i];
  if (!e) return [c.subtle("(no such event)")];
  const state = compactionState(events);
  const ed = editState(events);
  const notes: string[] = [visibility(e, events)];
  if (ed.dropped.has(i)) notes.push("dropped from the projection (original kept here)");
  else if (ed.edits.has(i)) {
    notes.push(
      `field ${Object.keys(ed.edits.get(i) ?? {}).join(",")} replaced by the edited value in the projection (original kept here; see the later context/edit event)`,
    );
  } else if (e.type === "tool/result" && state.cleared.has(i)) {
    notes.push("replaced by a placeholder in the projection (original kept here)");
  } else if (state.summary && i >= state.coversFrom && i < state.coversUpTo) {
    notes.push("replaced by the summary in the projection (original kept here)");
  }
  return [
    c.subtle(`${JSON.stringify(e).length} chars · ${notes.join(" · ")}`),
    "",
    ...jsonLines(e, "").map((l) => c.text(l)),
  ];
}
