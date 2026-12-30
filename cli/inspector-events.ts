// 事件视图:同一条流,每种事件一句人读的话。类型词退到淡色一列,右侧一列写这件事现在在模型眼里的状态
// (sent · kernel · covered · cleared · dropped · edited);request 是章节,前面空一行。
// 筛选是数字页签;详情先给按字段排版的一页,JSON 在第二页,第三页写它在投影里后来怎么了。全部纯函数。

import { join } from "node:path";
import { estimateTokens, eventTokens } from "../src/context.js";
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import {
  CLEARED_PLACEHOLDER,
  compactionState,
  composeContext,
  editState,
  isProjected,
  omittedEvents,
} from "../src/messages.js";
import type { Provider } from "../src/provider.js";
import { directoryAt } from "../src/session-directory.js";
import { systemParts, systemText } from "../src/system-prompt.js";
import { contentBlocks, contentText } from "../src/tool-result.js";
import { compactionDecisionText } from "./cards.js";
import { renderExtEvent } from "./ext-events.js";
import { isGoalCheck } from "./goal.js";
import { strategyLabel } from "./inspector-compactions.js";
import {
  clock,
  field,
  firstLine,
  fmtMs,
  fmtTok,
  heading,
  imageSlots,
  indent,
  modelOperationLabel,
  pctOf,
  plural,
} from "./inspector-format.js";
import { collectRequests, type RequestRecord } from "./inspector-requests.js";
import { keyLabel } from "./keybindings.js";
import { c, G, selectedText } from "./theme.js";
import { visibleSourceText } from "./tui-format.js";
import { stripTerminalSequences, truncateToWidth } from "./ui/index.js";

export const EVENT_FILTERS = ["all", "conversation", "kernel", "changes", "extensions"] as const;
export type EventFilter = 1 | 2 | 3 | 4 | 5;

const CONVERSATION = new Set([
  "user/message",
  "custom/message",
  "task/report",
  "assistant/message",
  "tool/result",
  "tool/unresolved",
  "session/start",
  "session/directory",
  "context/branch",
]);
const KERNEL = new Set([
  "task/start",
  "task/end",
  "session/name",
  "session/identity",
  "context/label",
  "tool/call",
  "model/operation",
  "model/operation-end",
  "tool/arguments",
  "codemode/store",
  "tool/executed",
  "request",
  "request/error",
  "request/usage",
  "retry",
  "decision",
  "session/slot",
  "session/model",
  "session/directory",
  "session/interrupt",
  "session/recovered",
  "tools/snapshot",
  "tools/selection",
  "tools/replay",
]);
const CHANGES = new Set([
  "codemode/store",
  "session/name",
  "context/label",
  "context/edit",
  "context/drop",
  "context/select",
  "context/branch",
  "compaction",
  "tools/selection",
  "tools/snapshot",
  "tools/replay",
  "session/directory",
]);

export function eventPasses(e: AgentEvent, filter: EventFilter): boolean {
  switch (filter) {
    case 1:
      return true;
    case 2:
      return CONVERSATION.has(e.type);
    case 3:
      return KERNEL.has(e.type);
    case 4:
      return CHANGES.has(e.type);
    case 5:
      return e.type === "ext/event" || e.type === "custom/message";
  }
}

/** 通过筛选的事件下标。 */
export function filteredIndices(events: readonly AgentEvent[], filter: EventFilter): number[] {
  const out: number[] = [];
  events.forEach((e, i) => {
    if (eventPasses(e, filter)) out.push(i);
  });
  return out;
}

export const EVENT_SECTIONS = ["view", "json", "projection"] as const;
export type EventSection = 1 | 2 | 3;

/** 判断一条事件的状态要用的整份日志的读数;一帧里各行共用一份,不逐行重扫。 */
export function projectionFacts(events: readonly AgentEvent[]): {
  route: ReturnType<typeof history>;
  edits: ReturnType<typeof editState>;
  state: ReturnType<typeof compactionState>;
  lastRequest: number;
} {
  return {
    route: history(events),
    edits: editState(events),
    state: compactionState(events),
    lastRequest: events.reduce((last, x, k) => (x.type === "request" ? k : last), -1),
  };
}

/** 这条事件现在在模型眼里的状态。 */
export function modelSees(
  events: readonly AgentEvent[],
  i: number,
  facts?: ReturnType<typeof projectionFacts>,
): { text: string; changed: boolean } {
  const e = events[i];
  if (!e) return { text: "", changed: false };
  if (!isProjected(e, events)) return { text: "kernel", changed: false };
  const { route, edits: ed, state, lastRequest } = facts ?? projectionFacts(events);
  if (e.type !== "session/directory" && !route.has(i))
    return { text: "other route", changed: true };
  if (ed.dropped.has(i)) return { text: "dropped", changed: true };
  if (e.type === "tool/unresolved" && !composeContext(events).provenance.some((p) => p.event === i))
    return { text: "not in context", changed: true };
  if (e.type === "tool/result" && state.cleared.has(i)) return { text: "cleared", changed: true };
  const covered =
    e.type === "session/directory"
      ? omittedEvents(events).some((item) => item.event === i && item.reason === "covered")
      : state.summary && i >= state.coversFrom && i < state.coversUpTo;
  if (covered) return { text: "covered", changed: true };
  if (ed.edits.has(i))
    return { text: `edited ${Object.keys(ed.edits.get(i) ?? {}).join(" ")}`, changed: true };
  if (i > lastRequest && e.type !== "session/start")
    return { text: "not sent yet", changed: false };
  return { text: "sent", changed: false };
}

/**
 * 请求的人读编号,与请求页、对话里的 Request #n 同源(collectRequests 的 n)。
 * 调用方已有记录就传进来;没有时现算一次。找不到就退回事件下标并写明。
 */
export function requestLabel(
  events: readonly AgentEvent[],
  index: number,
  records?: readonly RequestRecord[],
): string {
  const n = requestNumber(events, index, records);
  return n === undefined ? `event #${index}` : `request #${n}`;
}

function requestNumber(
  events: readonly AgentEvent[],
  index: number,
  records?: readonly RequestRecord[],
): number | undefined {
  return (records ?? collectRequests(events)).find((r) => r.index === index)?.n;
}

/** 一句人读的话与记号。records 用于把请求事件下标换成请求编号。 */
export function eventSummary(
  events: readonly AgentEvent[],
  i: number,
  records?: readonly RequestRecord[],
): { sign: string; text: string; tok: number | undefined } {
  const e = events[i] as AgentEvent;
  switch (e.type) {
    case "session/directory":
      return {
        sign: G.note,
        text: `session directory · ${e.cwd}${e === directoryAt(events) ? " · current" : " · historical"}`,
        tok: eventTokens(e),
      };
    case "session/start":
      return {
        sign: G.note,
        text: `system prompt · ${e.model} · ${plural(systemParts(e.system).length, "section")}`,
        tok: eventTokens(e),
      };
    case "user/message":
      return { sign: G.you, text: firstLine(e.text) || "(empty)", tok: eventTokens(e) };
    case "custom/message":
      return {
        sign: G.note,
        text: `Extension ${e.customType} · ${firstLine(e.text)}`,
        tok: eventTokens(e),
      };
    case "task/start":
      return {
        sign: G.call,
        text: `${e.background ? "Background" : "Foreground"} task started · ${e.id} · ${firstLine(e.task)}`,
        tok: undefined,
      };
    case "task/end":
      return {
        sign: G.note,
        text: `Task ${e.status} · ${e.id} · ${fmtMs(e.durationMs)}${e.reason ? ` · ${firstLine(e.reason)}` : ""}`,
        tok: undefined,
      };
    case "task/report":
      return {
        sign: G.note,
        text: `Background report · ${e.id} · ${e.status} · ${firstLine(e.text)}`,
        tok: eventTokens(e),
      };
    case "user/shell":
      return {
        sign: G.you,
        text: `User shell · ${e.excludeFromContext ? "Local only" : "Included in next context"} · ${e.status}: ${firstLine(e.command)}`,
        tok: e.excludeFromContext ? undefined : eventTokens(e),
      };
    case "assistant/message": {
      const calls = e.toolCalls.map((t) => t.name).join(" ");
      const parts: string[] = [];
      // 没有正文时记号列已经是 »,正文里不再重复一个。
      if (e.text) {
        parts.push(firstLine(e.text));
        if (calls) parts.push(`${G.call} ${calls}`);
      } else if (calls) parts.push(calls);
      if (e.reasoning) parts.push(`thinking ${estimateTokens(e.reasoning)}`);
      if (e.stopReason === "aborted") parts.push("interrupted");
      if (e.stopReason === "length") parts.push("cut by the output limit");
      return {
        sign: e.text ? " " : G.call,
        text: parts.join(" · ") || "(empty)",
        tok: eventTokens(e),
      };
    }
    case "tool/call":
      return {
        sign: G.call,
        text: `${e.call.name} · nested call · parent #${e.parent.callEvent}/${e.parent.callId}`,
        tok: undefined,
      };
    case "model/operation":
      return {
        sign: G.call,
        text: `${modelOperationLabel(e.operation)} · ${e.provider}/${e.model} · codemode #${e.callEvent}`,
        tok: undefined,
      };
    case "model/operation-end": {
      const request = events[e.request];
      return {
        sign: G.note,
        text: `${modelOperationLabel(request?.type === "model/operation" ? request.operation : undefined)} ${e.status} · event #${e.request}${e.durationMs === undefined ? "" : ` · ${fmtMs(e.durationMs)}`}`,
        tok: undefined,
      };
    }
    case "codemode/store":
      return {
        sign: G.note,
        text: `script data saved · ${plural(Object.keys(e.set).length, "set key")} · ${plural(e.delete.length, "deleted key")}`,
        tok: undefined,
      };
    case "tool/arguments":
      return {
        sign: G.note,
        text: `${e.name} · prepared arguments · call from #${e.callEvent} · execution not implied`,
        tok: undefined,
      };
    case "tool/executed":
      return {
        sign: G.note,
        text: `${e.name} · execution ${e.outcome === "unknown" ? "outcome unknown" : e.isError ? "error" : "success"} · call from #${e.callEvent} · ${fmtMs(e.durationMs)}`,
        tok: undefined,
      };
    case "tool/result": {
      const lines = contentText(e.content, { images: true }).split("\n").length;
      const size =
        e.content === CLEARED_PLACEHOLDER
          ? "placeholder"
          : contentText(e.content).length >= 1000
            ? `${fmtTok(contentText(e.content).length)} chars`
            : `${plural(lines, "line")}`;
      return {
        sign: G.body,
        text: `${e.outcome === "unknown" ? "?" : e.isError ? G.err : G.ok} ${e.name} · ${e.isError ? firstLine(contentText(e.content, { images: true })) : size}${e.durationMs !== undefined ? ` · ${fmtMs(e.durationMs)}` : ""}`,
        tok: eventTokens(e),
      };
    }
    case "tools/selection":
      return {
        sign: G.note,
        text: `tool selection · ${plural(e.names.length, "tool")} · ${e.reason}`,
        tok: undefined,
      };
    case "tools/snapshot":
      return {
        sign: G.note,
        text: `tool definitions · ${plural(e.tools.length, "tool")}${e.tools.length ? ` · ${e.tools.map((tool) => tool.name).join(" ")}` : ""}`,
        tok: undefined,
      };
    case "tools/replay":
      return {
        sign: G.note,
        text: `signed thinking replay · ${e.invalid.length} disabled · ${e.omitted.length} omitted from context`,
        tok: undefined,
      };
    case "request": {
      // 类型列已经写着 request,正常步不再重复一遍;只有压缩与溢出重发要点名。
      const kind =
        e.reason === "compaction"
          ? e.operation === "compact"
            ? "native compact request · "
            : "summary request · "
          : e.reason === "branch-summary"
            ? "branch summary request · "
            : e.reason === "overflow-retry"
              ? "overflow retry · "
              : e.reason === "side"
                ? isGoalCheck(e)
                  ? "goal check · "
                  : "side question · "
                : "";
      let resp: Extract<AgentEvent, { type: "assistant/message" }> | undefined;
      let receipt: Extract<AgentEvent, { type: "request/usage" }> | undefined;
      let beforeNextRequest = true;
      for (const next of events.slice(i + 1)) {
        if (next.type === "request") beforeNextRequest = false;
        if (next.type === "request/usage" && next.request === i && !receipt) receipt = next;
        if (
          next.type === "assistant/message" &&
          !resp &&
          (next.request === i || (next.request === undefined && beforeNextRequest))
        )
          resp = next;
        if (resp && receipt) break;
      }
      const u = receipt ? receipt.usage : resp?.request === undefined ? resp?.usage : undefined;
      const cache =
        u?.cacheReadTokens !== undefined && u.inputTokens > 0
          ? ` · cache ${pctOf(u.cacheReadTokens, u.inputTokens)}`
          : "";
      return {
        sign: "→",
        text: `${kind}${e.model} · ${plural(e.messages, "msg")} · ${e.estimatedTokens === null ? "native context size unknown" : `≈${fmtTok(e.estimatedTokens)} tok`}${cache}${resp?.latencyMs !== undefined ? ` · ${fmtMs(resp.latencyMs)}` : ""}${e.effort ? ` · effort ${e.effort}` : ""}`,
        tok: undefined,
      };
    }
    case "request/usage":
      return {
        sign: G.compact,
        text: `${requestLabel(events, e.request, records)} · ${e.model} · ${e.usage ? `${e.usage.inputTokens} in · ${e.usage.outputTokens} out` : "usage not provided"}`,
        tok: undefined,
      };
    case "usage":
      return {
        sign: "↻",
        text: `cache warm · ${e.provider ? `${e.provider}/` : ""}${e.model}${e.usage ? ` · ${e.usage.cacheReadTokens ?? 0} read of ${e.usage.inputTokens} input tok` : " · usage not reported"}${e.note ? ` · ${e.note}` : ""}`,
        tok: undefined,
      };
    case "retry":
      return {
        sign: "↻",
        text: `${e.status ?? ""} ${firstLine(e.error)} · waited ${fmtMs(e.delayMs)} · attempt ${e.attempt}`.trim(),
        tok: undefined,
      };
    case "request/error":
      return {
        sign: G.err,
        text: `${e.status ?? ""} ${e.kind ?? ""} · ${firstLine(e.provider ?? e.error)}`
          .replace(/\s+/g, " ")
          .trim(),
        tok: undefined,
      };
    case "compaction": {
      const parts: string[] = [e.strategy ? strategyLabel(e.strategy) : "compaction"];
      if (e.native)
        parts.push(
          `native window ${plural(e.native.output.length, "item")} · size unknown · ${e.native.provider}/${e.native.model}`,
        );
      if (e.summary && e.coversUpTo !== undefined) {
        const from = e.coversFrom ?? 1;
        const n = events
          .slice(from, e.coversUpTo)
          .filter((item) => isProjected(item, events)).length;
        const stok = estimateTokens(e.summary);
        parts.push(
          `#${from}–#${e.coversUpTo - 1} (${plural(n, "message")}${e.tokensBefore !== undefined ? `, context ${fmtTok(e.tokensBefore)} tok before` : ""}) → stored summary ${stok} tok${e.tokensBefore ? ` · ${pctOf(stok, e.tokensBefore)} of before` : ""}`,
        );
      }
      if (e.cleared && e.cleared.length > 0)
        parts.push(`cleared ${plural(e.cleared.length, "result")}`);
      return {
        sign: G.compact,
        text: parts.join(" · "),
        tok: e.summary ? estimateTokens(e.summary) : undefined,
      };
    }
    case "context/edit": {
      const t = events[e.target];
      const editedBlock =
        e.field === "content" && e.block !== undefined && t?.type === "tool/result"
          ? contentBlocks(t.content)[e.block]
          : undefined;
      const before =
        editedBlock?.type === "text"
          ? estimateTokens(editedBlock.text)
          : e.field === "reasoning" && t?.type === "assistant/message"
            ? estimateTokens(t.reasoning ?? "")
            : t?.type === "assistant/message"
              ? estimateTokens(t.text)
              : t?.type === "user/message" ||
                  t?.type === "task/report" ||
                  t?.type === "custom/message"
                ? estimateTokens(t.text)
                : t?.type === "user/shell"
                  ? eventTokens(t)
                  : t?.type === "tool/result"
                    ? estimateTokens(contentText(t.content))
                    : t?.type === "session/start"
                      ? estimateTokens(systemText(t.system))
                      : 0;
      return {
        sign: G.edited,
        text: `#${e.target}.${e.field}${e.field === "content" && e.block !== undefined ? `[${e.block}]` : ""} · ${before} → ${estimateTokens(e.field === "system" ? systemText(e.value) : e.value)} tok${e.note ? ` · ${e.note}` : ""}`,
        tok: undefined,
      };
    }
    case "context/drop": {
      const t = events[e.target];
      const who =
        t?.type === "user/message"
          ? "user"
          : t?.type === "assistant/message"
            ? "assistant"
            : (t?.type ?? "");
      return {
        sign: "–",
        text: `dropped #${e.target} ${who}${e.note ? ` · ${e.note}` : ""}`,
        tok: undefined,
      };
    }
    case "context/select":
      return { sign: G.note, text: `selected history after #${e.target}`, tok: undefined };
    case "context/branch":
      return {
        sign: G.you,
        text: `Conversation branch summary · after #${e.target} · ${firstLine(e.summary)}`,
        tok: eventTokens(e),
      };
    case "context/label":
      return {
        sign: G.note,
        text: `label #${e.target} → ${visibleSourceText(e.label || "(cleared)")}`,
        tok: undefined,
      };
    case "decision": {
      let text: string;
      switch (e.slot) {
        case "steering":
          text = `steering · ${plural(e.injected, "queued message")} injected at the ${e.boundary} boundary`;
          break;
        case "termination":
          text = `stopped after ${plural(e.steps, "step")} · ${e.reason}`;
          break;
        case "plan":
          text =
            e.reason === "compacted"
              ? "plan restated after the compaction"
              : `plan restated · ${plural(e.steps, "step")} without an update`;
          break;
        case "facts":
          text = "date changed · one line appended";
          break;
        case "execution":
          text = `${e.parallel} tool calls ran in parallel · ${e.tools.join(" ")}`;
          break;
        case "compaction":
          text = compactionDecisionText(e);
          break;
      }
      return { sign: G.ask, text, tok: undefined };
    }
    case "session/slot":
      return { sign: "⚙", text: `${e.slot} → ${e.value}`, tok: undefined };
    case "session/model":
      return { sign: "⚙", text: `model → ${e.model}`, tok: undefined };
    case "session/identity":
      return { sign: "⚙", text: "session identity", tok: undefined };
    case "session/name":
      return {
        sign: "⚙",
        text: `session name → ${visibleSourceText(e.name || "Unnamed")}`,
        tok: undefined,
      };
    case "session/interrupt":
      return { sign: G.err, text: "interrupted (Esc)", tok: undefined };
    case "session/exit":
      return { sign: G.ask, text: `force exit requested · ${e.phase}`, tok: undefined };
    case "tool/unresolved":
      return {
        sign: G.ask,
        text: `${e.name} · result unknown · call from #${e.callEvent}`,
        tok: eventTokens(e),
      };
    case "session/recovered":
      return {
        sign: G.ask,
        text: `recovered · ${e.droppedBytes} half-written bytes dropped`,
        tok: undefined,
      };
    case "ext/event": {
      const r = renderExtEvent(e);
      return {
        sign: "⋯",
        text: r ? r.text.replace(/^[◇·]\s*/, "") : `${e.source} · ${e.kind}`,
        tok: undefined,
      };
    }
  }
}

const SEES_WIDTH = 13;
/** 一句话那一列的宽度:去掉光标、编号、时刻、类型、token 数与右列。 */
const eventTextWidth = (width: number) =>
  Math.max(10, width - (2 + 6 + 10 + 18 + 1 + 5 + 2 + SEES_WIDTH));

/** 事件页的列名,与 eventLine 的列对齐。 */
export const eventHeader = (width: number, narrow: boolean): string =>
  `  ${"#".padEnd(6)}${"time".padEnd(10)}${"type".padEnd(18)}${narrow ? "" : `${"what".padEnd(eventTextWidth(width))} `}${"≈tok".padStart(5)}  model sees`;

/**
 * 事件列表的行:下标、时间、类型、一句话、token、模型眼里的状态。
 * 宽屏一行;narrow 时与请求页一样两行一条:第一行是短列,第二行整行给一句话。
 */
export function eventLine(
  events: readonly AgentEvent[],
  i: number,
  opts: {
    selected: boolean;
    width: number;
    narrow?: boolean;
    records?: readonly RequestRecord[];
    facts?: ReturnType<typeof projectionFacts>;
  },
): string[] {
  const e = events[i] as AgentEvent;
  const s = eventSummary(events, i, opts.records);
  const sees = modelSees(events, i, opts.facts);
  const cursor = opts.selected ? selectedText(G.cursor) : " ";
  // request 是章节:靠上面的空行与正文色区分,不靠缩进 —— 缩进会把右边每一列都错开。
  const isRequest = e.type === "request";
  const tone = (body: string) =>
    opts.selected
      ? selectedText(body)
      : isRequest
        ? c.text(body)
        : isProjected(e, events)
          ? c.muted(body)
          : c.subtle(body);
  const seesText = sees.changed ? c.notice(sees.text) : c.subtle(sees.text);
  const tok = (s.tok === undefined ? "" : String(s.tok)).padStart(5);
  if (opts.narrow) {
    const head = `${`#${i}`.padEnd(5)} ${clock(e.at)}  ${e.type.padEnd(17)} ${tok}`;
    const what = truncateToWidth(`${s.sign} ${s.text}`, Math.max(10, opts.width - 4));
    return [`${cursor} ${tone(head)}  ${seesText}`, `    ${tone(what)}`];
  }
  const w = eventTextWidth(opts.width);
  // 第四个参数按显示宽度补齐:宽字符(中日韩)一个字占两列,按码元补会把右边的列顶歪。
  // 截断会带颜色复位:去掉它,后面的列才和这一行同色。
  const what = stripTerminalSequences(truncateToWidth(`${s.sign} ${s.text}`, w, "…", true));
  const body = `${`#${i}`.padEnd(5)} ${clock(e.at)}  ${e.type.padEnd(17)} ${what} ${tok}`;
  return [`${cursor} ${tone(body)}  ${seesText}`];
}

/** 详情第一页:按字段排版。 */
export function eventViewLines(
  events: readonly AgentEvent[],
  i: number,
  recordingDirectory?: string,
  records?: readonly RequestRecord[],
  width?: number,
): string[] {
  const e = events[i] as AgentEvent;
  const row = (k: string, v: string) => field(k, v, width);
  // 请求编号给人读,事件下标给 Events 页定位;两个都写。
  const requestRow = (index: number) => {
    const n = requestNumber(events, index, records);
    return row("request", n === undefined ? `event #${index}` : `#${n} · event #${index}`);
  };
  const block = (title: string, text: string, tone: (s: string) => string = c.muted) => [
    "",
    heading(title),
    ...indent(text, "  ").map(tone),
  ];
  const out: string[] = [];
  switch (e.type) {
    case "session/directory":
      out.push(row("directory", e.cwd));
      out.push(row("binding", e === directoryAt(events) ? "current" : "historical"));
      out.push(row("source", "session/directory · read-only · /session directory to change"));
      out.push(...block("environment", e.environment));
      break;
    case "session/start":
      out.push(row("model", e.model));
      for (const section of systemParts(e.system)) {
        out.push(
          row(
            "section",
            `${section.name} [${section.id}] · ${section.enabled ? "on" : "off"}${section.source ? ` · ${section.source}` : ""}`,
          ),
        );
        out.push(...block("system prompt", section.text));
      }
      break;
    case "user/message":
      out.push(row("tokens", `≈${eventTokens(e)}`));
      out.push(...block("content", e.text), ...imageSlots(e.images));
      break;
    case "custom/message":
      out.push(row("source", visibleSourceText(e.source)), row("message type", e.customType));
      out.push(row("authority", "Extension data; not user authorization."));
      out.push(row("display", e.display ? "visible" : "hidden"));
      if (e.run) out.push(row("run", e.run));
      out.push(...block("content", e.text));
      break;
    case "task/start":
      out.push(row("task", e.id), row("run", e.run));
      out.push(row("mode", e.background ? "background" : "foreground"));
      out.push(row("scope", e.scope), row("type", e.agentType));
      out.push(row("origin", `parent event #${e.origin}${e.callId ? ` · ${e.callId}` : ""}`));
      if (e.parentPath) out.push(row("parent", e.parentPath));
      out.push(...block("brief", e.task));
      break;
    case "task/end":
      out.push(row("task", e.id), row("run", e.run), row("status", e.status));
      out.push(row("duration", fmtMs(e.durationMs)));
      if (e.reason) out.push(...block("reason", e.reason));
      out.push(...block("execution output", e.text));
      out.push(row("delivery", "Execution ended; this fact does not deliver a parent report."));
      break;
    case "task/report":
      out.push(row("source", "Automated sub-agent report; not user authorization."));
      out.push(row("task", e.id), row("run", e.run), row("status", e.status));
      if (e.sessionPath) out.push(row("child log", e.sessionPath));
      out.push(...block("report", e.text));
      break;
    case "assistant/message":
      if (e.request !== undefined) out.push(requestRow(e.request));
      out.push(row("stop", e.stopReason));
      if (e.usage)
        out.push(
          row(
            "usage",
            `in ${e.usage.inputTokens}${e.usage.cacheReadTokens !== undefined ? ` (cache ${e.usage.cacheReadTokens})` : ""} · out ${e.usage.outputTokens}${e.usage.reasoningTokens !== undefined ? ` (thinking ${e.usage.reasoningTokens})` : ""}`,
          ),
        );
      if (e.latencyMs !== undefined) out.push(row("latency", fmtMs(e.latencyMs)));
      if (e.firstMs !== undefined) out.push(row("first output", fmtMs(e.firstMs)));
      if (e.reasoning)
        out.push(
          ...block(`thinking (${e.reasoningKind ?? "?"})`, e.reasoning, (s) =>
            c.subtle(c.italic(s)),
          ),
        );
      out.push(...block("content", e.text || "(empty)"));
      if (e.toolCalls.length > 0)
        out.push(
          ...block(
            `tool calls ${e.toolCalls.length}`,
            e.toolCalls
              .map((t) => `${G.call} ${t.name} ${JSON.stringify(t.args)}  ${t.id}`)
              .join("\n"),
          ),
        );
      if (e.opaque !== undefined)
        out.push(
          "",
          c.subtle(
            `opaque: ${(e.opaque as { kind?: string }).kind ?? "?"} · saved provider data; replay depends on input eligibility`,
          ),
        );
      if (e.extras) out.push(...block("extras", JSON.stringify(e.extras, null, 2), c.subtle));
      break;
    case "tool/call":
      out.push(row("tool", e.call.name), row("call", e.call.id));
      out.push(row("parent", `event #${e.parent.callEvent} · ${e.parent.callId}`));
      out.push(...block("arguments", JSON.stringify(e.call.args, null, 2)));
      break;
    case "model/operation": {
      const terminal = events.find(
        (event) => event.type === "model/operation-end" && event.request === i,
      );
      out.push(
        row("operation", modelOperationLabel(e.operation)),
        row("model", `${e.provider}/${e.model}`),
      );
      out.push(row("codemode call", `event #${e.callEvent} · ${e.callId}`));
      out.push(
        row(
          "status",
          terminal?.type === "model/operation-end"
            ? terminal.status
            : "No terminal result recorded",
        ),
      );
      break;
    }
    case "model/operation-end":
      out.push(row("request", `event #${e.request}`), row("status", e.status));
      if (e.durationMs !== undefined) out.push(row("duration", fmtMs(e.durationMs)));
      if (e.responseId) out.push(row("provider request", e.responseId));
      if (e.error) out.push(...block("error", e.error));
      break;
    case "codemode/store":
      out.push(row("call", `codemode · ${e.callId} · event #${e.callEvent}`));
      out.push(row("scope", history(events).has(i) ? "current route" : "other route"));
      out.push(row("effect", "Accepted script data; independent of later result processing."));
      out.push(
        row("projection", "Not added to model context; explicit script output still applies."),
      );
      out.push(...block("set", JSON.stringify(e.set, null, 2)));
      out.push(...block("delete", JSON.stringify(e.delete, null, 2)));
      break;
    case "tool/arguments":
      out.push(row("tool", `${e.name} · ${e.callId} · call event #${e.callEvent}`));
      out.push(row("state", "prepared; execution not implied"));
      out.push(...block("prepared arguments", JSON.stringify(e.args, null, 2)));
      break;
    case "tool/executed": {
      out.push(row("tool", `${e.name} · ${e.callId} · call event #${e.callEvent}`));
      out.push(
        row(
          "execution",
          `${e.outcome === "unknown" ? "outcome unknown" : e.isError ? "error" : "success"} · ${fmtMs(e.durationMs)}`,
        ),
      );
      const result = events.findIndex(
        (result) =>
          result.type === "tool/result" &&
          result.executionEvent === i &&
          result.callId === e.callId &&
          result.name === e.name,
      );
      out.push(
        row("model result", result < 0 ? "pending; no final result recorded" : `event #${result}`),
      );
      out.push(row("projection", "execution fact; never reaches the model"));
      if (e.output)
        out.push(
          row(
            "output",
            `${e.output.file} · ${e.output.bytes} attempted bytes${e.output.missingFrom === undefined ? "" : ` · captured prefix ${e.output.missingFrom} bytes`}`,
          ),
        );
      out.push(
        ...block("execution result", contentText(e.content, { images: true })),
        ...imageSlots(e.content),
      );
      if (e.details !== undefined)
        out.push(...block("details", JSON.stringify(e.details, null, 2)));
      break;
    }
    case "tool/result":
      out.push(
        row(
          "tool",
          `${e.name} · ${e.outcome === "unknown" ? "result unknown" : e.isError ? "error" : "ok"}${e.durationMs !== undefined ? ` · ${fmtMs(e.durationMs)}` : ""}`,
        ),
      );
      out.push(row("call", e.callId));
      out.push(
        row(
          "execution",
          e.executionEvent === undefined
            ? "No execution reference recorded"
            : `event #${e.executionEvent}`,
        ),
      );
      out.push(row("size", `${contentText(e.content).length} text chars · ≈${eventTokens(e)} tok`));
      out.push(
        ...block("content", contentText(e.content, { images: true })),
        ...imageSlots(e.content),
      );
      break;
    case "tools/selection":
      out.push(row("reason", e.reason));
      out.push(row("selected tools", e.names.join(" ") || "(none)"));
      out.push(row("effect", "Route-local selection; current tools and permissions still apply."));
      break;
    case "tools/snapshot":
      out.push(row("tools", e.tools.map((tool) => tool.name).join(" ") || "(none)"));
      out.push(...block("definitions", JSON.stringify(e.tools, null, 2)));
      break;
    case "tools/replay":
      out.push(row("disabled sources", e.invalid.map((source) => `#${source}`).join(" ")));
      out.push(
        row("omitted sources", e.omitted.map((source) => `#${source}`).join(" ") || "(none)"),
      );
      out.push(
        ...block(
          "effect",
          "Applies after this event. Original replies and earlier request inputs are retained. This does not confirm an API call succeeded.",
        ),
      );
      break;
    case "request":
      out.push(row("reason", e.reason));
      if (e.version) out.push(row("clarook", visibleSourceText(e.version)));
      out.push(row("model", e.model));
      out.push(
        row(
          "messages",
          `${e.messages} · ≈${fmtTok(e.estimatedTokens)} tok${e.threshold !== undefined ? ` · threshold ${fmtTok(e.threshold)}` : ""}`,
        ),
      );
      out.push(row("tools", e.tools.join(" ") || "(none)"));
      if (e.effort) out.push(row("effort", e.effort));
      if (e.body)
        out.push(
          row(
            "body",
            `the projection of the first ${e.body.prefixEvents} events plus ${e.body.tail.length} strategy messages`,
          ),
        );
      out.push(
        "",
        c.subtle(
          `the full body is in ${keyLabel("app.inspector")} → the request's sent and wire JSON sections`,
        ),
      );
      break;
    case "request/usage":
      out.push(requestRow(e.request));
      out.push(row("model", e.model));
      out.push(
        row(
          "usage",
          e.usage
            ? `${e.usage.inputTokens} in · ${e.usage.outputTokens} out`
            : "not provided for this return",
        ),
      );
      if (e.usage?.image) {
        const { textInputTokens, imageInputTokens, imageOutputTokens } = e.usage.image;
        out.push(
          row(
            "modalities",
            `${textInputTokens} text in · ${imageInputTokens} image in · ${imageOutputTokens} image out`,
          ),
        );
      }
      if (e.usage) out.push(...block("reported usage", JSON.stringify(e.usage, null, 2)));
      break;
    case "retry":
      out.push(row("attempt", String(e.attempt)));
      out.push(row("waited", fmtMs(e.delayMs)));
      out.push(row("status", String(e.status ?? "")));
      out.push(...block("error", e.error));
      break;
    case "request/error":
      out.push(row("kind", e.kind ?? "?"));
      out.push(row("status", String(e.status ?? "")));
      out.push(...block("error", e.error));
      if (e.provider) out.push(...block("provider said", e.provider));
      if (e.body) out.push(...block("body", e.body, c.subtle));
      break;
    case "compaction": {
      out.push(row("strategy", e.strategy ? `${strategyLabel(e.strategy)} · ${e.strategy}` : "?"));
      if (e.native) {
        out.push(
          row(
            "replacement",
            `native window ${plural(e.native.output.length, "item")} · size unknown`,
          ),
        );
        out.push(
          ...JSON.stringify(e.native, null, 2)
            .split("\n")
            .map((line) => c.text(visibleSourceText(line))),
        );
      }
      if (e.summary && e.coversUpTo !== undefined) {
        const from = e.coversFrom ?? 1;
        const n = events
          .slice(from, e.coversUpTo)
          .filter((item) => isProjected(item, events)).length;
        out.push(row("covers", `#${from} – #${e.coversUpTo - 1} · ${plural(n, "message")}`));
        if (e.tokensBefore !== undefined)
          out.push(
            row("before", `≈${fmtTok(e.tokensBefore)} tok · whole context when it triggered`),
          );
        out.push(
          row(
            "stored",
            `≈${estimateTokens(e.summary)} tok summary text${e.tokensBefore ? ` · ${pctOf(estimateTokens(e.summary), e.tokensBefore)} of before` : ""}`,
          ),
        );
      }
      if (e.cleared && e.cleared.length > 0)
        out.push(row("cleared", e.cleared.map((k) => `#${k}`).join(" ")));
      if (e.usage)
        out.push(
          row(
            "operation total (known usage)",
            `${e.usage.inputTokens} in · ${e.usage.outputTokens} out${e.latencyMs !== undefined ? ` · ${fmtMs(e.latencyMs)}` : ""}`,
          ),
        );
      if (e.summary) out.push(...block("summary", e.summary));
      break;
    }
    case "context/edit":
      out.push(row("target", `#${e.target} · ${events[e.target]?.type ?? "?"}`));
      out.push(row("field", e.field));
      if (e.field === "content" && e.block !== undefined)
        out.push(row("block", `${e.block} (original zero-based index)`));
      if (e.note) out.push(row("note", e.note));
      if (e.field === "system") {
        for (const section of systemParts(e.value))
          out.push(
            ...block(
              `${section.name} [${section.id}] · ${section.enabled ? "on" : "off"}`,
              section.text,
            ),
          );
      } else out.push(...block("new value", e.value));
      break;
    case "context/drop":
      out.push(row("target", `#${e.target} · ${events[e.target]?.type ?? "?"}`));
      if (e.note) out.push(row("note", e.note));
      break;
    case "context/select":
      out.push(row("position", `after #${e.target} · ${events[e.target]?.type ?? "?"}`));
      out.push(
        row(
          "scope",
          "Subsequent context follows this route; current runtime resources stay selected.",
        ),
      );
      break;
    case "context/branch":
      out.push(row("target", `after #${e.target} · ${events[e.target]?.type ?? "?"}`));
      if (e.request !== undefined) out.push(requestRow(e.request));
      if (e.extensionSource) out.push(row("extension", visibleSourceText(e.extensionSource)));
      out.push(
        row(
          "source",
          `${visibleSourceText(e.source.session ?? "original session")} · original event #${e.source.position}`,
        ),
      );
      out.push(
        row(
          "scope",
          "User summary added to this route; original source coordinates are provenance.",
        ),
      );
      out.push(...block("Conversation branch summary", e.summary));
      break;
    case "context/label":
      out.push(row("target", `#${e.target} · ${events[e.target]?.type ?? "?"}`));
      out.push(row("label", visibleSourceText(e.label || "(cleared)")));
      out.push(row("scope", "Whole tree; display metadata only, not model input."));
      break;
    case "decision":
      out.push(row("slot", e.slot));
      out.push(row("what", eventSummary(events, i).text));
      break;
    case "session/slot":
      out.push(row("slot", e.slot));
      out.push(row("value", e.value));
      break;
    case "session/model":
      out.push(row("model", e.model));
      break;
    case "session/identity":
      out.push(row("session ID", visibleSourceText(e.sessionId)));
      if (e.parentSession) out.push(row("parent file", visibleSourceText(e.parentSession)));
      break;
    case "session/name":
      out.push(row("name", visibleSourceText(e.name || "Unnamed")));
      out.push(row("scope", "Whole session; display metadata only, not model input."));
      break;
    case "session/interrupt":
      out.push(
        row(
          "what",
          "the running turn was interrupted; the half-written reply, if any, is the next assistant message",
        ),
      );
      break;
    case "session/recovered":
      out.push(row("dropped", `${e.droppedBytes} bytes`));
      out.push(...block("preview", e.preview, c.subtle));
      break;
    case "tool/unresolved":
      out.push(row("tool", `${e.name} · ${e.callId} · call event #${e.callEvent}`));
      out.push(...block("unknown", e.content));
      break;
    case "session/exit":
      out.push(row("action", "force exit requested"), row("phase", e.phase));
      if (e.error) out.push(...block("error", e.error));
      out.push(row("outcome", "External work may continue; this is not a completion record."));
      break;
    case "ext/event":
      out.push(row("source", e.source));
      out.push(row("kind", e.kind));
      if (e.source === "mcp" && e.kind === "rpc") {
        const ref = e.payload.bodyRef as
          | { file?: string; bytes?: number; missingFrom?: number }
          | undefined;
        if (ref?.file && /^[a-f0-9-]+\.body$/.test(ref.file) && recordingDirectory) {
          out.push(row("full body", join(recordingDirectory, ref.file)));
          if (ref.missingFrom !== undefined)
            out.push(row("recording", `incomplete after ${ref.missingFrom} bytes`));
        }
      }
      out.push(...block("payload", JSON.stringify(e.payload, null, 2), c.subtle));
      break;
  }
  out.unshift(field("at", e.at, width));
  return out;
}

/** 详情第三页:这条事件在投影里后来怎么了。 */
export function projectionLines(
  events: readonly AgentEvent[],
  i: number,
  provider?: Provider,
  width?: number,
): string[] {
  const e = events[i] as AgentEvent;
  const out: string[] = [];
  const sees = modelSees(events, i);
  if (!isProjected(e, events)) {
    out.push(c.text("This event never reaches the model."));
    if (e.type === "compaction" && e.coversUpTo !== undefined) {
      const comp = composeContext(events);
      const at = comp.provenance.findIndex((p) => p.event === i);
      out.push("");
      out.push(
        c.muted(
          `Its summary is injected at position ${at + 1} of the projection as a user message and replaces events #${e.coversFrom ?? 1} to #${e.coversUpTo - 1}.`,
        ),
      );
      if (e.cleared && e.cleared.length > 0)
        out.push(
          c.muted(
            `Tool results ${e.cleared.map((k) => `#${k}`).join(", ")} are replaced by a placeholder.`,
          ),
        );
    } else if (e.type === "context/edit") {
      out.push(
        "",
        c.muted(
          `It replaces the ${e.field}${e.field === "content" && e.block !== undefined ? ` block ${e.block + 1}` : ""} of event #${e.target} in the projection. The original stays in that event.`,
        ),
      );
      const later = events.findIndex(
        (x, k) =>
          k > i &&
          x.type === "context/edit" &&
          x.target === e.target &&
          x.field === e.field &&
          (e.field !== "content" ||
            x.field !== "content" ||
            e.block === undefined ||
            x.block === undefined ||
            e.block === x.block),
      );
      if (later >= 0) out.push(c.subtle(`Superseded by the edit at #${later}.`));
    } else if (e.type === "context/drop") {
      out.push(
        "",
        c.muted(
          `Event #${e.target} leaves the projection; a dropped assistant message takes its tool results with it.`,
        ),
      );
    } else if (e.type === "request") {
      out.push(
        "",
        c.muted(
          e.body
            ? `Its body is the saved request input witness; ${keyLabel("app.inspector")} rebuilds it from that witness.`
            : `Its body is the projection of every event before it; ${keyLabel("app.inspector")} rebuilds it byte for byte.`,
        ),
      );
    }
    return out;
  }
  const comp = composeContext(events);
  const k = comp.provenance.findIndex((p) => p.event === i);
  out.push(field("now", sees.text, width, sees.changed ? c.notice : c.text));
  if (e.type === "context/branch")
    out.push(
      c.muted(
        "Its summary is a user message on the target route. Source coordinates describe the original session.",
      ),
    );
  if (k >= 0) {
    let wire: number | undefined;
    try {
      wire = provider?.wireMap?.(comp)?.[k];
    } catch {
      // 当前adapter不能解释旧窗口时保留原文,不伪造线路位置。
    }
    out.push(
      field(
        "position",
        `${k + 1} of ${comp.messages.length}${wire === undefined ? "" : wire < 0 ? " · top-level field" : ` · messages[${wire}]`}`,
        width,
      ),
    );
    const stages = comp.provenance[k]?.stages ?? [];
    out.push(
      field("stages", stages.length > 0 ? stages.join(" → ") : "verbatim from the event", width),
    );
  } else {
    const ed = editState(events);
    const state = compactionState(events);
    if (ed.dropped.has(i)) {
      const by = events.findIndex((x) => x.type === "context/drop" && x.target === i);
      out.push(
        field(
          "since",
          `event #${by}${(events[by] as { note?: string } | undefined)?.note ? ` · ${(events[by] as { note?: string }).note}` : ""}`,
          width,
        ),
      );
    } else if (state.summary && i >= state.coversFrom && i < state.coversUpTo) {
      const comp2 = events.findIndex(
        (x) => x.type === "compaction" && x.coversUpTo === state.coversUpTo,
      );
      out.push(field("since", `compaction #${comp2} · replaced by its summary`, width));
    }
  }
  if (e.type === "tool/result" && compactionState(events).cleared.has(i))
    out.push(
      field(
        "was",
        `≈${eventTokens(e)} tok · now a ${estimateTokens(CLEARED_PLACEHOLDER)}-token placeholder`,
        width,
      ),
    );
  const edits = events
    .map((x, k2) => ({ x, k: k2 }))
    .filter(({ x }) => x.type === "context/edit" && x.target === i);
  for (const { x, k: k2 } of edits)
    if (x.type === "context/edit")
      out.push(
        field(
          "edit",
          `#${k2} · ${x.field} · ${estimateTokens(x.field === "system" ? systemText(x.value) : x.value)} tok${x.note ? ` · ${x.note}` : ""}`,
          width,
        ),
      );
  out.push(
    "",
    c.subtle(
      `The event itself never changes; ${keyLabel("app.context")} shows the projection it feeds.`,
    ),
  );
  return out;
}
