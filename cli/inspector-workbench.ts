// 上下文工作台(Alt+E)的行:屏上这一列就是下一次请求的正文,按发送顺序。
// 系统提示词与工具定义是前两行;摘要后面折一行"被覆盖的消息";被丢弃的消息淡显在原位;
// 上次请求相同前缀到哪一条,就在那条下面画一条线,改动发生在线上方时线上移变金。
// 全部是纯函数:输入是事件、上次发出的消息、工具定义;没有自己的状态,每次事件到达重画一遍。

import {
  type ContextSize,
  contextSize,
  estimateTokens,
  eventTokens,
  messageTokens,
  toolDefinitionTokens,
} from "../src/context.js";
import { type AgentEvent, isConversationRequest } from "../src/events.js";
import { compactionState, editState, type Message } from "../src/messages.js";
import type { Provider, ToolDef } from "../src/provider.js";
import { systemAt, systemParts } from "../src/system-prompt.js";
import { contentText } from "../src/tool-result.js";
import { summaryLine } from "./cards.js";
import {
  type ChangeStatus,
  compareInputs,
  type InputComparison,
  type InputSnapshot,
  requestSnapshot,
  textDifferenceLabel,
} from "./input-comparison.js";
import { compactionChanges, compactionSourceLines } from "./inspector-compactions.js";
import { type CompositionRow, compositionRows } from "./inspector-composition.js";
import { eventSummary } from "./inspector-events.js";
import {
  cacheUsageLines,
  fmtTok,
  isEnvironmentMessage,
  originalTokens,
  pctOf,
  plural,
} from "./inspector-format.js";
import { type RequestRecord, requestUsage } from "./inspector-requests.js";
import { K, keyLabel } from "./keybindings.js";
import { SECTION_LABELS } from "./prompt.js";
import { c, G, selectedText } from "./theme.js";
import { visibleSourceText } from "./tui-format.js";
import { stripTerminalSequences, truncateToWidth, visibleWidth } from "./ui/index.js";

export type WorkbenchRow =
  | { kind: "system"; row: CompositionRow; tok: number; sections: string[]; edited: boolean }
  | { kind: "tools"; count: number; names: string[]; tok: number; change?: ChangeStatus }
  | { kind: "message"; row: CompositionRow; tok: number }
  | { kind: "covered"; from: number; upTo: number; count: number; tok: number; compaction: number }
  | { kind: "dropped"; event: number; tok: number; by: number | undefined; role: string }
  | { kind: "records"; from: number; upTo: number; tok: 0 }
  | {
      kind: "prefix";
      /** 相同前缀的最后一条消息的事件号;undefined = 没有相同前缀。 */
      through: number | undefined;
      tok: number;
      /** 上次发过的前缀断了(编辑、丢弃、压缩)。 */
      broken: boolean;
      /** 变化原因,不要求用户把事件号映回消息。 */
      reason?: string;
    };

export type Workbench = {
  rows: WorkbenchRow[];
  /** 已知消息文本与当前工具声明的粗估;媒体、私有回传物与协议封装未计入。 */
  total: number;
  size: ContextSize;
  /** 相同前缀的估算 token(上次前缀里未变的部分)。 */
  prefixTokens: number | undefined;
  /** 前缀断了。 */
  broken: boolean;
  /** 最新一次 request 事件的下标;之后的消息还没发过。 */
  lastRequest: number;
  comparison: InputComparison | undefined;
};

export type WorkbenchInput = {
  events: readonly AgentEvent[];
  provider?: Provider | undefined;
  /** 随请求发出的工具定义。 */
  tools: ToolDef[] | undefined;
  /** 上一次正常请求发出的消息;没有就不画缓存线。 */
  lastSent?: Message[] | undefined;
  previous?: InputSnapshot | undefined;
};

/** 段名的短写:登记的段用键名,自定义的原样。 */
function shortSection(name: string): string {
  const hit = (Object.entries(SECTION_LABELS) as [string, string][]).find(([, v]) => v === name);
  return hit ? hit[0] : name;
}

export function workbench(input: WorkbenchInput): Workbench {
  const { events } = input;
  const tools = input.tools ?? [];
  const { rows: crows, omitted, native } = compositionRows(events, input.provider);
  const messages = crows.map((r) => r.message);
  const lastNormalRequest = events.reduce(
    (last, event, index) =>
      event.type === "request" && isConversationRequest(event) ? index : last,
    -1,
  );
  const previousNative =
    !input.previous && input.lastSent
      ? compactionState(events, lastNormalRequest).native
      : undefined;
  const previous =
    input.previous ??
    (input.lastSent
      ? requestSnapshot(events, lastNormalRequest, {
          origin: "history-projection",
          messages: input.lastSent,
          ...(previousNative && { native: previousNative }),
        })
      : undefined);
  const comparison = previous
    ? compareInputs(previous, {
        origin: "current-candidate",
        messages,
        ...(native && { native }),
        system: systemAt(events),
        tools: input.tools,
        model: input.provider?.model,
      })
    : undefined;
  const keep = comparison?.text.sameMessages;
  const state = compactionState(events);
  const ed = editState(events);
  const sections = systemParts(systemAt(events))
    .filter((section) => section.enabled)
    .map((section) => shortSection(section.name));
  const lastRequest = events.reduce((last, e, i) => (e.type === "request" ? i : last), -1);
  const droppedBy = new Map<number, number>();
  events.forEach((e, i) => {
    if (e.type === "context/drop") droppedBy.set(e.target, i);
  });
  const dropped = omitted
    .filter((o) => o.reason === "dropped")
    .map((o) => o.event)
    .sort((a, b) => a - b);
  const covered = omitted.filter((o) => o.reason === "covered");
  const rows: WorkbenchRow[] = [];
  let prefixTokens = 0;
  let total = 0;
  let broken = false;
  let changeReason: string | undefined;
  const pushDropped = (before: number) => {
    while (dropped.length > 0 && (dropped[0] as number) < before) {
      const event = dropped.shift() as number;
      const e = events[event];
      rows.push({
        kind: "dropped",
        event,
        tok: e ? eventTokens(e) : 0,
        by: droppedBy.get(event),
        role: e?.type === "user/message" || e?.type === "context/branch" ? "user" : "assistant",
      });
    }
  };
  const pushCache = (k: number) => {
    if (keep === undefined || k !== keep) return;
    const through = k > 0 ? crows[k - 1]?.event : undefined;
    const next = crows[k];
    const lastLen = previous?.messages.length ?? 0;
    broken = k < lastLen;
    if (broken && next) {
      const what = next.stages.some((s) => s.startsWith("edited"))
        ? "the edit"
        : next.stages.some((s) => s.startsWith("summary"))
          ? "the summary"
          : next.stages.includes("cleared")
            ? "the cleared result"
            : "the change";
      changeReason = what;
    }
    rows.push({
      kind: "prefix",
      through,
      tok: prefixTokens,
      broken,
      ...(changeReason && { reason: changeReason }),
    });
  };
  crows.forEach((r, k) => {
    pushDropped(r.event);
    const tok = messageTokens(r.message);
    total += tok;
    if (keep !== undefined && k < keep) prefixTokens += tok;
    if (k === 0 && r.message.role === "system") {
      rows.push({
        kind: "system",
        row: r,
        tok,
        sections,
        edited: ed.edits.has(r.event),
      });
      if (input.tools) {
        const ttok = toolDefinitionTokens(tools);
        total += ttok;
        rows.push({
          kind: "tools",
          count: tools.length,
          names: tools.map((t) => t.name),
          tok: ttok,
          ...(comparison && { change: comparison.tools }),
        });
      }
    } else rows.push({ kind: "message", row: r, tok });
    if (r.stages.some((s) => s.startsWith("summary")) && covered.length > 0) {
      const before = compactionChanges(events, r.event);
      rows.push({
        kind: "covered",
        from: state.coversFrom,
        upTo: state.coversUpTo,
        count: before.covered.length,
        tok: before.coveredTokens,
        compaction: r.event,
      });
    }
    pushCache(k + 1);
  });
  if (native) {
    let index = events.length - 1;
    for (; index >= 0; index--) {
      const event = events[index];
      if (event?.type === "compaction" && event.native && event.coversUpTo === state.coversUpTo)
        break;
    }
    const before = compactionChanges(events, index);
    const firstTail = rows.findIndex((row) => row.kind !== "system" && row.kind !== "tools");
    rows.splice(firstTail < 0 ? rows.length : firstTail, 0, {
      kind: "covered",
      from: state.coversFrom,
      upTo: state.coversUpTo,
      count: before.covered.length,
      tok: before.coveredTokens,
      compaction: index,
    });
  }
  pushDropped(Number.MAX_SAFE_INTEGER);
  if (keep === 0) {
    broken = (previous?.messages.length ?? 0) > 0;
    rows.unshift({ kind: "prefix", through: undefined, tok: 0, broken });
  }
  return {
    rows: withRecords(
      events,
      rows,
      covered.map((o) => o.event),
    ),
    total,
    size: contextSize(events, input.tools),
    prefixTokens: keep === undefined ? undefined : prefixTokens,
    broken,
    lastRequest,
    comparison,
  };
}

/** 用原事件时间定位折叠记录,不假设压缩后的消息仍按事件下标排序。 */
function withRecords(
  events: readonly AgentEvent[],
  rows: WorkbenchRow[],
  covered: number[],
): WorkbenchRow[] {
  const anchors = new Map<number, WorkbenchRow>();
  for (const r of rows) {
    if (r.kind === "system" || r.kind === "message") anchors.set(r.row.event, r);
    else if (r.kind === "dropped") anchors.set(r.event, r);
  }
  const shown = new Set([...anchors.keys(), ...covered]);
  const groups = new Map<WorkbenchRow | undefined, WorkbenchRow[]>();
  let anchor: WorkbenchRow | undefined;
  for (let i = 0; i < events.length; ) {
    if (shown.has(i)) {
      anchor = anchors.get(i) ?? anchor;
      i++;
      continue;
    }
    const from = i;
    while (i < events.length && !shown.has(i)) i++;
    const group = groups.get(anchor) ?? [];
    group.push({ kind: "records", from, upTo: i, tok: 0 });
    groups.set(anchor, group);
  }
  const out = [...(groups.get(undefined) ?? [])];
  let source: WorkbenchRow | undefined;
  rows.forEach((r, i) => {
    out.push(r);
    if (r.kind === "message" || r.kind === "system" || r.kind === "dropped") source = r;
    const next = rows[i + 1];
    // 提示词的工具定义、摘要原文和前缀线保持挨着原消息。
    if (next?.kind === "tools" || next?.kind === "covered" || next?.kind === "prefix") return;
    if (source) out.push(...(groups.get(source) ?? []));
    source = undefined;
  });
  return out;
}

/** 光标能停的行。 */
export function selectable(r: WorkbenchRow): boolean {
  return r.kind !== "prefix";
}

function roleOf(m: Message): string {
  switch (m.role) {
    case "system":
      return "system";
    case "user":
      return "user";
    case "assistant":
      return "assistant";
    case "tool":
      return "result";
  }
}

/** 一行的记号、角色词、预览、淡色与否。 */
function describe(
  events: readonly AgentEvent[],
  r: WorkbenchRow,
): {
  sign: string;
  role: string;
  text: string;
  /** 截短正文时仍留在行尾的一段(调用名)。 */
  tail?: string;
  faint: boolean;
  gold?: boolean;
} {
  switch (r.kind) {
    case "system":
      return {
        sign: r.edited ? G.edited : "·",
        role: "system",
        text:
          r.sections.length > 0
            ? r.sections.join(" · ")
            : summaryLine(contentText(r.row.message.content, { images: true }), 70),
        faint: false,
        ...(r.edited && { gold: true }),
      };
    case "tools":
      return {
        sign: "·",
        role: "tools",
        text: `${plural(r.count, "definition")}${r.change ? ` · ${r.change === "same" ? "unchanged" : r.change}` : ""}  ${r.names.join(" ")}`,
        faint: false,
        ...(r.change === "changed" && { gold: true }),
      };
    case "covered":
      return {
        sign: G.compact,
        role: "",
        text: (() => {
          const event = events[r.compaction];
          return event?.type === "compaction" && event.native
            ? `Native window · ${event.native.output.length} items · size unknown · ${K.enter} inspect`
            : `${plural(r.count, "earlier message")} · ${fmtTok(r.tok)} → summary · ${K.enter} shows them`;
        })(),
        faint: true,
      };
    case "dropped":
      return {
        sign: "–",
        role: r.role,
        text: `excluded from input · was ${fmtTok(r.tok)} tok`,
        faint: true,
      };
    case "prefix":
    case "records":
      return { sign: "", role: "", text: "", faint: true };
    case "message": {
      const m = r.row.message;
      const edited = r.row.stages.some((s) => s.startsWith("edited"));
      if (r.row.stages.some((s) => s.startsWith("summary")))
        return {
          sign: G.compact,
          role: "summary",
          text: summaryPreview(contentText(m.content, { images: true })),
          faint: false,
          gold: true,
        };
      if (m.role === "tool") {
        const src = events[r.row.event];
        if (r.row.stages.includes("unknown-result"))
          return {
            sign: G.ask,
            role: "unknown",
            text: `${m.name} · no recorded result`,
            faint: false,
            gold: true,
          };
        if (r.row.stages.includes("cleared")) {
          const was = src?.type === "tool/result" ? eventTokens(src) : 0;
          return {
            sign: "·",
            role: "result",
            text: `${m.name} · cleared to save context · was ${fmtTok(was)}`,
            faint: true,
          };
        }
        const lines = contentText(m.content, { images: true }).split("\n").length;
        return {
          sign: edited ? G.edited : G.body,
          role: "result",
          text: m.isError
            ? `${G.err} ${m.name} · ${preview(contentText(m.content, { images: true }))}`
            : `${m.name} · ${plural(lines, "line")}`,
          faint: false,
          ...(edited && { gold: true }),
        };
      }
      if (m.role === "assistant") {
        const calls = m.toolCalls.map((t) => t.name).join(" ");
        return {
          sign: edited ? G.edited : m.content ? " " : G.call,
          role: "assistant",
          text: m.content
            ? preview(contentText(m.content, { images: true }))
            : `${G.call} ${calls}`,
          ...(m.content && calls && { tail: `  ${G.call} ${calls}` }),
          faint: false,
          ...(edited && { gold: true }),
        };
      }
      // 目录与环境事实是 Clarook 加的:不用“你说的话”的记号,角色栏写明是什么。
      const environment = isEnvironmentMessage(m);
      return {
        sign: edited ? G.edited : m.role === "user" && !environment ? G.you : "·",
        role: environment ? "environment" : roleOf(m),
        text: preview(m.content),
        faint: false,
        ...(edited && { gold: true }),
      };
    }
  }
}

/** 首个非空行,不在这里截短:截短与省略号只由 workbenchLine 按列宽做一次。 */
const preview = (content: string): string => summaryLine(content, Number.POSITIVE_INFINITY);

const BAR = 10;
const FIXED_WIDTH = 2 + 2 + 11 + 1 + 6 + 2 + BAR;

/** 表头与内容共用列宽,窄屏仍能看见数字的含义。 */
export function workbenchHeader(width: number): string {
  const previewWidth = Math.max(10, width - FIXED_WIDTH);
  return `    ${"Content".padEnd(11 + previewWidth + 1)}${"≈tok".padStart(5)}  Relative`;
}

/** 摘要的预览:跳过开头的方括号提示行,取正文第一行。 */
function summaryPreview(content: string): string {
  const line = content
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("["));
  return preview(line ?? content);
}

/** 默认行展示内容与占用;事件引用只供操作定位和显式诊断。 */
export function workbenchLine(
  events: readonly AgentEvent[],
  r: WorkbenchRow,
  opts: { selected: boolean; width: number; maxTok: number },
): string {
  const { selected, width } = opts;
  if (r.kind === "records") {
    const count = r.upTo - r.from;
    const text = `⋯ ${plural(count, "log record")} · not in the input`;
    return `${selected ? selectedText(G.cursor) : " "}   ${(selected ? selectedText : c.subtle)(truncateToWidth(text, width - 4))}`;
  }
  if (r.kind === "prefix") {
    const text = `${r.through === undefined ? "no unchanged text prefix" : "same text prefix above"} · ≈${fmtTok(r.tok)} text tok${r.broken && r.reason ? ` · ${r.reason} changes text below` : ""}`;
    const side = Math.max(2, Math.floor((width - text.length - 2) / 2));
    const line = `${"┈".repeat(side)} ${text} ${"┈".repeat(Math.max(2, width - side - text.length - 2))}`;
    return (r.broken ? c.notice : c.subtle)(truncateToWidth(line, width));
  }
  const d = describe(events, r);
  const cursor = selected ? selectedText(G.cursor) : " ";
  const tok = r.kind === "covered" ? "" : String(r.tok);
  const bar =
    r.kind === "covered" || r.tok === 0
      ? ""
      : "▮".repeat(
          Math.min(BAR, Math.max(1, Math.round((r.tok / Math.max(1, opts.maxTok)) * BAR))),
        );
  const previewWidth = Math.max(10, width - FIXED_WIDTH);
  // 调用名留在行尾:先截正文,名字太长时最多占一半。
  const tail = truncateToWidth(d.tail ?? "", Math.floor(previewWidth / 2));
  const text = truncateToWidth(d.text, previewWidth - visibleWidth(tail)) + tail;
  // 截断会带颜色复位:去掉它,行尾的数字与条才和正文同色。
  const shown = stripTerminalSequences(truncateToWidth(text, previewWidth, "…", true));
  const body = `${d.role.padEnd(10)} ${shown} ${tok.padStart(5)}  ${bar}`;
  const sign = d.gold ? c.notice(d.sign) : d.faint ? c.subtle(d.sign) : c.muted(d.sign);
  const tone = selected ? selectedText(body) : d.faint ? c.subtle(body) : c.muted(body);
  return `${cursor} ${sign.padEnd(1)} ${tone}`;
}

/** 底部预览区:选中行的来历一行加正文开头几行。 */
export function previewLines(
  events: readonly AgentEvent[],
  wb: Workbench,
  r: WorkbenchRow,
  opts: { width: number; lines: number; records?: readonly RequestRecord[] },
): string[] {
  const head = (who: string, meta: string) => `${c.muted(who)}  ${c.subtle(meta)}`;
  const body = (text: string) =>
    text
      .split("\n")
      .filter((l) => l.trim())
      .slice(0, opts.lines)
      .map((l) => c.muted(`  ${truncateToWidth(l, opts.width - 2)}`));
  const out: string[] = [];
  switch (r.kind) {
    case "records":
      out.push(head("Log records", `not in current input · ${K.enter} inspects originals`));
      for (let i = r.from; i < Math.min(r.upTo, r.from + opts.lines); i++)
        out.push(c.muted(`  ${eventSummary(events, i, opts.records).text}`));
      break;
    case "system": {
      const secs = r.sections.length;
      out.push(
        head(
          "system",
          `${secs > 0 ? `${plural(secs, "section")} · ` : ""}≈${r.tok} tok${r.edited ? ` · ${c.notice("edited")}` : ""} · ${K.enter} shows the sections${secs > 0 ? " and flips one for this session" : ""}`,
        ),
      );
      const difference = wb.comparison?.text.first;
      if (difference && r.row.message.role === "system" && difference.message === r.row.i - 1)
        out.push(c.notice(`  System text: ${textDifferenceLabel(difference)}`));
      out.push(...body(contentText(r.row.message.content, { images: true })));
      break;
    }
    case "tools":
      out.push(
        head(
          "tools",
          `${plural(r.count, "definition")} · ≈${r.tok} tok in candidate · ${r.change === "same" ? "unchanged" : (r.change ?? "not compared")} · ${K.enter} opens /tools`,
        ),
      );
      out.push(...body(r.names.join("  ")));
      break;
    case "covered": {
      const event = events[r.compaction];
      out.push(
        head(
          "Earlier context",
          `${r.count} messages · ≈${fmtTok(r.tok)} tok replaced by ${event?.type === "compaction" && event.native ? "native compaction" : "summary"} · originals kept · ${K.enter} shows them`,
        ),
      );
      break;
    }
    case "dropped": {
      const e = events[r.event];
      out.push(head(r.role, `excluded from input · was ${r.tok} tok · original text kept`));
      if (e?.type === "user/message" || e?.type === "assistant/message") out.push(...body(e.text));
      else if (e?.type === "context/branch") out.push(...body(e.summary));
      break;
    }
    case "message": {
      const m = r.row.message;
      const meta: string[] = [];
      const src = events[r.row.event];
      const edits = r.row.stages.filter((s) => s.startsWith("edited"));
      if (edits.length > 0) {
        const orig = src
          ? edits.reduce((sum, s) => sum + originalTokens(src, s.replace("edited:", "")), 0)
          : 0;
        meta.push(
          c.notice(
            `${edits.map((s) => s.replace("edited:", "edited ")).join(" ")} · original ${orig} tok`,
          ),
        );
      }
      if (m.role === "assistant" && m.reasoning)
        meta.push(`thinking ${m.reasoningKind ?? "?"} ${estimateTokens(m.reasoning)} tok`);
      if (r.row.stages.some((s) => s.startsWith("summary"))) meta.push("written by the compaction");
      if (r.row.stages.includes("cleared"))
        meta.push("placeholder · the original stays in the event");
      if (r.row.event > wb.lastRequest) meta.push("not sent yet");
      meta.push(`≈${r.tok} tok`);
      out.push(head(roleOf(m), meta.join(" · ")));
      if (m.role === "assistant" && !m.content && m.toolCalls.length > 0)
        out.push(
          ...m.toolCalls.map((t) =>
            c.muted(
              `  ${G.call} ${t.name}  ${truncateToWidth(JSON.stringify(t.args), opts.width - 12)}`,
            ),
          ),
        );
      else out.push(...body(contentText(m.content, { images: true })));
      if (m.role === "assistant" && m.content && m.toolCalls.length > 0)
        out.push(c.muted(`  ${G.call} ${m.toolCalls.map((t) => t.name).join("  ")}`));
      break;
    }
    case "prefix":
      break;
  }
  return out.slice(0, opts.lines + 2);
}

/** 与独立压缩页使用同一份发生前投影,不把原事件误作当时有效输入。 */
export function coveredLines(
  events: readonly AgentEvent[],
  r: Extract<WorkbenchRow, { kind: "covered" }>,
): string[] {
  const out: string[] = [
    c.subtle(
      `${r.count} effective messages (≈${fmtTok(r.tok)} text tok) were replaced by compaction #${r.compaction}. Raw originals remain in Events; ${keyLabel("app.inspector")} → compactions compares input and summary.`,
    ),
    "",
  ];
  const event = events[r.compaction];
  if (event?.type === "compaction" && event.native)
    out.push(
      c.notice("Native window · complete canonical replacement; token size unknown"),
      ...JSON.stringify(event.native, null, 2)
        .split("\n")
        .map((line) => c.text(visibleSourceText(line))),
      "",
    );
  out.push(...compactionSourceLines(compactionChanges(events, r.compaction).covered));
  return out;
}

// ---------- 工作台页头与页脚的文字 ----------

/** 标题里的大小:原生窗口按用量校准,其余按已知文本估算。 */
export function sizeText(
  wb: Workbench,
  window: number | undefined,
  native: boolean,
  hasImages: boolean,
): string {
  const limit = window ? ` of ${fmtTok(window)}` : "";
  if (native)
    return wb.size.basis === "unknown"
      ? "Native context size unknown"
      : `Context ~${fmtTok(wb.size.tokens)}${limit} · usage-calibrated`;
  return `≈${fmtTok(wb.total)}${hasImages ? " text tok" : " tok"}${window ? `${limit} · ${pctOf(wb.total, window)}${hasImages ? " text only" : ""}` : ""}`;
}

/** 选中行按 Enter 会怎样。 */
export function rowAction(row: WorkbenchRow | undefined, readOnly: boolean): string {
  switch (row?.kind) {
    case "system":
      return `${K.enter} open${readOnly ? "" : " sections"}`;
    case "tools":
      return readOnly ? "Read-only" : `${K.enter} open tools`;
    case "covered":
      return `${K.enter} open originals`;
    case "dropped":
      return "Original in Events";
    case "records":
      return `${K.enter} open log`;
    case "message":
      return `${readOnly ? "" : `${keyLabel("app.inspector.edit")} edit · `}${K.enter} open actions`;
    default:
      return `${K.enter} open actions`;
  }
}

/** 与上次请求相比变了什么。工作台只报变化;完整 same/unknown 与 HTTP 证据在请求详情,不挤占消息列表。 */
export function changeNotes(comparison: InputComparison | undefined): string[] {
  if (!comparison) return [];
  const { document, text, tools, model, providerState } = comparison;
  const first = text.first;
  const declared = [
    ...(tools === "changed" ? ["Tool definitions changed"] : []),
    ...(model === "changed" ? ["Model changed"] : []),
  ];
  return [
    ...(document.status === "changed"
      ? [`Document: ${document.sections.join(", ") || "structure"} changed`]
      : []),
    ...(first
      ? [
          `Text: ${first.sameChars}/${first.oldChars} chars unchanged${first.section ? ` · ${first.section.name} char ${first.section.char}` : ` · message ${first.message + 1}`}`,
        ]
      : []),
    ...(declared.length ? [declared.join(" · ")] : []),
    ...(providerState === "changed"
      ? ["Replay state changed · wire impact is provider-dependent"]
      : []),
  ];
}

const MAIN_SCOPE = [
  "Excludes images, opaque blocks, provider framing and your draft; sending may compact or add context",
  "Excludes images, opaque blocks, provider framing and your draft",
  "Excludes images, opaque blocks, framing and your draft",
];
const CHILD_SCOPE = [
  "Message text only: no tool definitions, images, opaque blocks or provider framing",
  "Text only: no tools, images, opaque blocks or framing",
];
/** 估算不含什么,只留一行:放不下时用短的那句。 */
export function scopeText(main: boolean, width: number): string {
  const lines = main ? MAIN_SCOPE : CHILD_SCOPE;
  return lines.find((line) => line.length <= width) ?? (lines.at(-1) as string);
}

/** 最近一次请求的实测输入;缺失不写成零。 */
export function lastUsageLine(last: RequestRecord | undefined): string {
  if (!last) return "No API request yet";
  const usage = requestUsage(last);
  if (!usage) return `Last API #${last.n}: input usage not reported`;
  const share = cacheUsageLines(usage)[0]?.match(/[\d.]+%/)?.[0];
  return `Last API #${last.n}: ${fmtTok(usage.inputTokens)} input tok measured · ${share ? `cache ${share}` : "cache not reported"}`;
}
