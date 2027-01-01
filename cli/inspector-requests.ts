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
  omittedEvents,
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
import { compactionDecisionText, imagesDecisionText } from "./cards.js";
import { renderExtEvent } from "./ext-events.js";
import { GOAL_SOURCE, isGoalCheck } from "./goal.js";
import { prefixBreaks, unchangedTextPrefix } from "./input-comparison.js";
import {
  cacheUsageLines,
  clock,
  field,
  firstLine,
  fmtMs,
  fmtTok,
  heading,
  imageSlots,
  indent,
  messageTokens,
  pctOf,
  plural,
  roleLabel,
  shareLines,
} from "./inspector-format.js";
import { formatBytes } from "./llama/client.js";
import type { RequestRecording } from "./session-records.js";
import { c, G, selectedText } from "./theme.js";
import { plainDisplayText, visibleSourceText } from "./tui-format.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "./ui/index.js";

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

/** 供应商报告的缓存命中;缺失写 not reported,不当作 0%。 */
function cacheShare(rec: RequestRecord): string {
  const u = requestUsage(rec);
  const hit = u?.cacheReadTokens;
  if (hit === undefined || !u) return "not reported";
  return Number.isFinite(hit) && hit >= 0 && u.inputTokens > 0 && hit <= u.inputTokens
    ? pctOf(hit, u.inputTokens)
    : "unavailable";
}

const changedPrefix = (state: Extract<PrefixState, { kind: "changed" }>, at: string): string =>
  `changed at ${at}${state.at}${state.breaks.length ? ` (${state.breaks.join(", ")})` : ""}`;

/** 详情标题的一段:前缀状态加缓存命中。 */
export function prefixCacheLabel(state: PrefixState, rec: RequestRecord): string {
  const prefix =
    state.kind === "first"
      ? "first request"
      : state.kind === "kept"
        ? "prefix kept"
        : `prefix ${changedPrefix(state, "message ")}`;
  return `${prefix} · cache ${cacheShare(rec)}`;
}

// ---------- 请求列表 ----------

const INPUT_CELLS = 8;

/** 各请求里最大的一次输入;列表的横条都按它画,一列看下来就是上下文怎样变大。 */
function largestInput(records: readonly RequestRecord[]): number {
  return Math.max(0, ...records.map((rec) => requestUsage(rec)?.inputTokens ?? 0));
}

/** 一次请求的输入:实心是缓存命中,空心是这次重新读的。没有实测用量时留空,不拿估算冒充。 */
function inputBar(rec: RequestRecord, largest: number): string {
  const u = requestUsage(rec);
  if (!u || !(u.inputTokens > 0) || largest <= 0) return "";
  const cells = Math.max(1, Math.round((u.inputTokens / largest) * INPUT_CELLS));
  const hit = Math.min(1, Math.max(0, (u.cacheReadTokens ?? 0) / u.inputTokens));
  const cached = Math.round(hit * cells);
  return `${"█".repeat(cached)}${"░".repeat(cells - cached)}`;
}

/** 请求种类写在模型前面:一眼分出正常步、压缩摘要、溢出重发;这一格被截断也不丢这个信息。 */
function requestKind(rec: RequestRecord): string {
  switch (rec.request.reason) {
    case "overflow-retry":
      return "overflow retry · ";
    case "compaction":
      return "compaction · ";
    case "branch-summary":
      return "branch summary · ";
    case "side":
      return rec.goal ? "goal check · " : "side · ";
    default:
      return "";
  }
}

/** 没有正常回复的请求:一句话占住数字列的位置。measured 表示用量已经写在 in 与 out 两列。 */
function outcomeText(rec: RequestRecord): { text: string; measured: boolean } | undefined {
  const u = requestUsage(rec);
  const measured = u !== undefined && !rec.error;
  const sent =
    rec.request.estimatedTokens === null
      ? "native context size unknown"
      : `≈${fmtTok(rec.request.estimatedTokens)} sent`;
  const done = (text: string) => ({ text: u ? text : `${text} · ${sent}`, measured });
  if (rec.error) {
    const what = [rec.error.status, plainDisplayText(firstLine(rec.error.error))]
      .filter(Boolean)
      .join(" ");
    const usage = u ? ` · ${fmtTok(u.inputTokens)} in · ${fmtTok(u.outputTokens)} out` : "";
    return done(`${c.danger(`✗ ${what}`)}${usage}`);
  }
  if (rec.response) return undefined;
  if (rec.usage)
    return done(`${u ? "returned" : "usage not provided"}${rec.ended ? ` · ${rec.ended}` : ""}`);
  if (rec.compaction) return done("operation completed · individual usage unavailable");
  if (rec.ended) return done(rec.ended);
  return done(rec.request.reason === "compaction" ? "… no result" : "… in progress");
}

type Column = "n" | "time" | "bar" | "model" | "msgs" | "in" | "out" | "latency" | "stop" | "cache";

/** 列的次序与列名;数字右对齐。前缀列在最后,长度不定,不在这里。 */
const COLUMNS: readonly { id: Column; name: string; right?: true }[] = [
  { id: "n", name: "#" },
  { id: "time", name: "time" },
  { id: "bar", name: "█ cached" },
  { id: "model", name: "model" },
  { id: "msgs", name: "msgs", right: true },
  { id: "in", name: "in", right: true },
  { id: "out", name: "out", right: true },
  { id: "latency", name: "latency", right: true },
  { id: "stop", name: "stop" },
  { id: "cache", name: "cache", right: true },
];

const MODEL_MAX = 24;
const MODEL_MIN = 12;
/** 前缀列至少放得下 "changed at 12"。 */
const PREFIX_MIN = 13;

/**
 * 请求列表:一行一请求,列宽按整个会话算,滚动时列不动。检视器与 replay 共用;replay 不给宽度,各列写全。
 * 放不下时按固定次序丢:先丢 latency,再丢 time,再丢 msgs,然后丢前缀;丢了一列后还放得下的后一列照留。
 * 仍放不下就截短模型名,再依次丢 out、输入条、stop。编号、模型、in、cache 总在,缓存比例不会被行尾截掉。
 */
export function requestTable(
  records: readonly RequestRecord[],
  opts: {
    width?: number;
    /** 前缀与上一次对话请求的比较;replay 不算它。只对画出来的行调用。 */
    prefix?: (rec: RequestRecord) => PrefixState;
  } = {},
): { header: string; row: (rec: RequestRecord, selected: boolean) => string } {
  const width = opts.width ?? Number.POSITIVE_INFINITY;
  const largest = largestInput(records);
  // replay 直接打到终端:会话文件可能是别人给的。界面里供应商名在详情标题。
  const model = (rec: RequestRecord) =>
    plainDisplayText(
      `${requestKind(rec)}${rec.request.selectedModel ? `${rec.request.selectedModel} → ` : ""}${rec.request.provider && !opts.prefix ? `${rec.request.provider}/` : ""}${rec.request.model}`,
    );
  const input = (rec: RequestRecord) => {
    const u = requestUsage(rec);
    return u ? fmtTok(u.inputTokens) : `≈${fmtTok(rec.request.estimatedTokens)}`;
  };
  const widest = (least: number, text: (rec: RequestRecord) => string) =>
    records.reduce((most, rec) => Math.max(most, visibleWidth(text(rec))), least);
  const modelWidth = widest(5, model);
  const widths: Record<Column, number> = {
    n: Math.max(2, `#${records.length}`.length),
    time: 8,
    bar: INPUT_CELLS,
    model: Number.isFinite(width) ? Math.min(MODEL_MAX, modelWidth) : modelWidth,
    msgs: widest(4, (rec) => String(rec.request.messages)),
    in: widest(4, (rec) => (outcomeText(rec) ? "" : input(rec))),
    out: 4,
    latency: 7,
    stop: widest(4, (rec) => rec.response?.stopReason ?? ""),
    cache: 5,
  };
  const shown = new Set<Column>(["n", "bar", "model", "in", "out", "stop", "cache"]);
  // 光标两列,列与列之间两列。
  const used = () =>
    2 + COLUMNS.reduce((sum, { id }) => sum + (shown.has(id) ? widths[id] + 2 : 0), -2);
  const prefixShown = opts.prefix !== undefined && used() + 2 + PREFIX_MIN <= width;
  const room = width - (prefixShown ? 2 + PREFIX_MIN : 0);
  for (const id of ["msgs", "time", "latency"] as const)
    if (used() + widths[id] + 2 <= room) shown.add(id);
  if (used() > width) widths.model = Math.max(MODEL_MIN, widths.model - (used() - width));
  for (const id of ["out", "bar", "stop"] as const) if (used() > width) shown.delete(id);
  const columns = COLUMNS.filter(({ id }) => shown.has(id));
  const align = (text: string, { id, right }: (typeof COLUMNS)[number]) => {
    // 截断会带颜色复位:去掉它,后面的列才和这一行同色。
    const cut =
      visibleWidth(text) > widths[id]
        ? stripTerminalSequences(truncateToWidth(text, widths[id]))
        : text;
    const space = " ".repeat(Math.max(0, widths[id] - visibleWidth(cut)));
    return right ? space + cut : cut + space;
  };
  const cell = (rec: RequestRecord, id: Column): string => {
    const u = requestUsage(rec);
    switch (id) {
      case "n":
        return `#${rec.n}`;
      case "time":
        return clock(rec.request.at);
      case "bar":
        return inputBar(rec, largest);
      case "model":
        return model(rec);
      case "msgs":
        return plainDisplayText(String(rec.request.messages));
      case "in":
        return input(rec);
      case "out":
        return fmtTok(u?.outputTokens);
      case "latency":
        return fmtMs(rec.response?.latencyMs);
      case "stop":
        return plainDisplayText(rec.response?.stopReason ?? "");
      case "cache": {
        const share = cacheShare(rec);
        return share.endsWith("%") ? share : "—";
      }
    }
  };
  const prefixText = (rec: RequestRecord) => {
    const state = opts.prefix?.(rec);
    return state?.kind === "changed" ? changedPrefix(state, "") : (state?.kind ?? "");
  };
  return {
    header: `  ${columns.map((column) => align(column.name, column)).join("  ")}${prefixShown ? "  prefix" : ""}`,
    row(rec, selected) {
      const outcome = outcomeText(rec);
      // 有用量的请求各列照填,说明写在最后;没有用量的从 in 列起写说明。
      const from = outcome && !outcome.measured ? COLUMNS.findIndex(({ id }) => id === "in") : -1;
      const cells = columns.filter((column) => from < 0 || COLUMNS.indexOf(column) < from);
      const filled = cells.map((column) => align(cell(rec, column.id), column)).join("  ");
      const over = (text: string) => visibleWidth(filled) + 2 + visibleWidth(text) > width - 2;
      // 说明在列后面放不下时:没有用量的紧跟在最后一格的文字后面,窄屏上先看见失败原因;
      // 有用量的,缓存比例更要紧,不够写前缀列那么宽就不写说明,详情第一页有。
      const said = outcome?.measured && over(" ".repeat(PREFIX_MIN)) ? "" : (outcome?.text ?? "");
      const tight = said && !outcome?.measured && over(said) ? filled.trimEnd() : filled;
      const notes = [
        ...(rec.retries.length > 0
          ? [`${rec.retries.length} ${rec.retries.length === 1 ? "retry" : "retries"}`]
          : []),
        ...(prefixShown && !outcome ? [prefixText(rec)] : []),
      ].join(" · ");
      const body = [tight, ...(said ? [said] : []), ...(notes ? [notes] : [])].join("  ");
      const line = Number.isFinite(width) ? truncateToWidth(body, width - 2) : body.trimEnd();
      return `${selected ? selectedText(G.cursor) : " "} ${selected ? selectedText(line) : c.muted(line)}`;
    },
  };
}

// ---------- 请求详情的七个分区 ----------

const REASONS: Record<RequestEvent["reason"], string> = {
  turn: "turn",
  "overflow-retry": "resend after overflow compaction",
  compaction:
    "summary request from the compaction strategy (the context is sent in exchange for a summary)",
  "branch-summary": "branch summary request (departing route only; explicit history navigation)",
  side: "side question (/btw): the next request's messages plus the question; the answer is not added to the conversation",
};

/**
 * 详情第一页:概要、用量、缓存、记录四节,每个数只写一处;已在标题里的模型不再写。
 * 只概括当前请求边界内的事实,不把工具结果冒充本次模型已经看到的内容。
 */
export function summaryLines(
  events: readonly AgentEvent[],
  rec: RequestRecord,
  messages: Message[],
  previous: { n: number; messages: Message[] } | undefined,
  recording: RequestRecording | undefined,
  width: number,
): string[] {
  const r = rec.request;
  const u = requestUsage(rec);
  const native = r.operation === "compact";
  const row = (k: string, v: string, paint?: (s: string) => string) => field(k, v, width, paint);
  const note = (text: string) => `  ${c.subtle(text)}`;
  const next = events.findIndex((e, i) => i > rec.index && e.type === "request");
  const after = events.slice(rec.index + 1, next < 0 ? events.length : next);
  const unknown =
    rec.results.filter((e) => e.outcome === "unknown").length +
    after.filter((e) => e.type === "tool/unresolved").length;
  const keep = unchangedTextPrefix(previous?.messages, messages);
  const calls = rec.response?.toolCalls.length ?? 0;

  const summary = [
    row("time", r.at),
    row(
      "reason",
      native
        ? "native compact request"
        : rec.goal
          ? "goal check (/goal): the next request's messages plus the condition; the verdict is not added to the conversation"
          : REASONS[r.reason],
    ),
    row(
      "effort",
      native ? "not applicable to native compact" : (r.effort ?? "not sent (Model default)"),
    ),
    ...(r.maxTokens !== undefined
      ? [row("output limit", `${r.maxTokens} tokens (this request)`)]
      : []),
    row("sent", `${plural(r.messages, "message")} · ${plural(r.tools.length, "tool")}`),
    row(
      "text prefix",
      previous
        ? `${keep} of ${previous.messages.length} messages of #${previous.n} kept · ${messages.length - keep} after them`
        : "first request; no earlier input to compare",
    ),
    ...(rec.compaction?.strategy ? [row("strategy", rec.compaction.strategy)] : []),
    ...(rec.error
      ? [row("failed", `${rec.error.status ?? ""} ${rec.error.error}`.trim(), c.danger)]
      : rec.response
        ? [
            row("stop reason", rec.response.stopReason),
            row("latency", fmtMs(rec.response.latencyMs)),
            row(
              "tool calls",
              calls || rec.results.length || unknown
                ? `${calls} · ${plural(rec.results.length, "result")}${unknown ? ` · ${unknown} unknown` : ""}`
                : "none",
            ),
          ]
        : [
            row("result", rec.ended ?? (rec.usage ? "request returned" : "no result recorded yet")),
          ]),
    row("retries", rec.retries.length === 0 ? "none" : `${rec.retries.length}`),
    ...(next < 0 ? [] : [row("next input", `#${rec.n + 1}`)]),
  ];

  const usage: string[] = [];
  if (u) {
    const drift =
      r.estimatedTokens !== null && r.estimatedTokens > 0 ? u.inputTokens / r.estimatedTokens : 0;
    usage.push(
      row(
        "measured in",
        `${u.inputTokens} tok${r.estimatedTokens === null ? " (prior estimate unknown)" : ` (${Math.round(drift * 100)}% of estimate)`}`,
      ),
      row(
        "measured out",
        `${u.outputTokens} tok${u.reasoningTokens !== undefined ? ` · reasoning ${u.reasoningTokens}` : ""}`,
      ),
    );
  } else if (rec.usage) usage.push(row("measured", "not provided for this return"));
  else if (r.reason === "compaction") usage.push(row("measured", "individual usage unavailable"));
  if (rec.compaction?.usage)
    usage.push(
      row(
        "operation total",
        `${rec.compaction.usage.inputTokens} in · ${rec.compaction.usage.outputTokens} out · known usage of requests ${(rec.compactionRequests ?? []).map((index) => `#${index}`).join(", ")} (event indices)`,
      ),
    );
  usage.push(
    row(
      "estimated in",
      r.estimatedTokens === null ? "native context size unknown" : `${r.estimatedTokens} tok`,
    ),
  );
  if (r.threshold !== undefined && r.estimatedTokens !== null) {
    const left = r.threshold - r.estimatedTokens;
    usage.push(
      row(
        "threshold",
        left > 0
          ? `${r.threshold} tok · ${pctOf(r.estimatedTokens, r.threshold)} used · ${left} tok left before compaction`
          : `${r.threshold} tok · over by ${-left} tok; recorded compaction actions are in 2 decisions`,
      ),
    );
  }
  if (r.images)
    usage.push(
      row(
        "images",
        `${r.images.sent} sent, ${formatBytes(r.images.bytes)}${r.images.omitted ? ` · ${r.images.omitted} oldest left out to keep the request small enough` : ""}`,
      ),
    );
  const total = messages.reduce((n, m) => n + messageTokens(m), 0);
  const byRole = new Map<string, number>();
  for (const m of messages) {
    const k = m.role === "tool" ? `tool result ${m.name}` : m.role;
    byRole.set(k, (byRole.get(k) ?? 0) + messageTokens(m));
  }

  const attempts = recording?.attempts;
  const cache = cacheUsageLines(u, width);
  return [
    heading("Summary"),
    ...summary,
    "",
    heading("Usage"),
    ...usage,
    ...shareLines(
      [...byRole.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name, tokens]) => ({ name, tokens, share: total > 0 ? tokens / total : 0 })),
      width,
    ),
    note(
      "Shares are known message text by role. The estimate is prior valid usage plus the text added since, or message text and tool definitions at chars/4. Older recordings may omit tools. Images, opaque blocks and provider framing have no estimate.",
    ),
    "",
    heading("Cache"),
    ...cache.map((line, i) => `  ${i < 2 ? c.text(line) : c.subtle(line)}`),
    "",
    heading("Recording"),
    row(
      "HTTP body",
      attempts?.length
        ? `${plural(attempts.length, "attempt")} recorded before dispatch; open 5 to read`
        : "not captured; 5 shows reconstruction when possible",
    ),
    ...(attempts?.length
      ? attempts.map((a) =>
          row(
            `attempt ${a.n}`,
            `${a.status === undefined ? "no HTTP response" : `HTTP ${a.status}`} · capture ${a.state}`,
          ),
        )
      : [row("HTTP response", "not available here")]),
    ...(recording?.error ? [row("error", recording.error, c.danger)] : []),
  ];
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
                  : e.slot === "images"
                    ? `${c.muted("·")} ${imagesDecisionText(e)}`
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
      `${c.danger("·")} retry ${r.attempt}: ${r.status ?? ""} ${plainDisplayText(firstLine(r.error))}, waited ${fmtMs(r.delayMs)}`,
    );
  }
  if (rec.error)
    lines.push(
      `${c.danger("✗")} failed: ${rec.error.status ?? ""} ${plainDisplayText(rec.error.error)}`,
    );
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
        ? [c.text(`    ${truncateToWidth(firstLine(content), 120)}`)]
        : indent(content).map((l) => c.text(l))),
    );
  }
  if (!folded && m.role !== "user") lines.push(...imageSlots(m.content));
  if (m.role === "assistant") {
    for (const tc of m.toolCalls) {
      const args = visibleSourceText(JSON.stringify(tc.args));
      lines.push(
        c.muted(
          `    » ${visibleSourceText(tc.name)} ${folded ? truncateToWidth(args, 100) : args}  ${c.subtle(visibleSourceText(tc.id))}`,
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
function wireLayout(body: string): string[] {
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

/** 这条事件被当前的摘要或原生窗口替换掉了;摘要后面保留的目录事件不算,由内核的清单定。 */
export function isCovered(
  events: readonly AgentEvent[],
  i: number,
  state: ReturnType<typeof compactionState>,
): boolean {
  const e = events[i];
  if (!e || !(state.summary || state.native)) return false;
  if (i < state.coversFrom || i >= state.coversUpTo) return false;
  return e.type === "session/directory"
    ? omittedEvents(events).some((o) => o.event === i && o.reason === "covered")
    : isProjected(e, events);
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
  } else if (isCovered(events, i, state)) {
    notes.push(
      `replaced by the ${state.native ? "native window" : "summary"} in the projection (original kept here)`,
    );
  }
  return [
    c.subtle(`${JSON.stringify(e).length} chars · ${notes.join(" · ")}`),
    "",
    ...jsonLines(e, "").map((l) => c.text(l)),
  ];
}
