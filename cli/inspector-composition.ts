// 组装视图与上下文面板的动作:模型下一步会看到的每条消息从哪来、经过了什么、落在线路的第几条;
// 选中一条消息能做什么,每项带后果。
import { type ContextAction as ChangeAction, contextView } from "../src/context-edit.js";
import type { AgentEvent } from "../src/events.js";
import type { Composition, Message } from "../src/messages.js";
import type { NativeWindow, Provider } from "../src/provider.js";
import { errorMessage } from "../src/providers/errors.js";
import { contentText } from "../src/tool-result.js";
import { thinkingReplayCounts } from "./cards.js";
import {
  firstLine,
  fmtTok,
  indent,
  messageImageSlots,
  messageTokens,
  roleLabel,
} from "./inspector-format.js";
import { c } from "./theme.js";
import { visibleSourceText } from "./tui-format.js";

// ---------- 组装视图:模型下一步会看到的每条消息从哪来、经过了什么、落在线路的第几条 ----------

export type CompositionRow = {
  /** 投影下标(从 1 起,与发送卡、/edit N 的编号不同:那是事件下标)。 */
  i: number;
  /** 来源事件下标。 */
  event: number;
  /** 线路正文里的下标;-1 = 不在数组里(顶层 system);undefined = provider 未实现映射。 */
  wire: number | undefined;
  wireError?: string;
  message: Message;
  stages: string[];
};

export function compositionRows(
  events: readonly AgentEvent[],
  provider?: Provider,
): { rows: CompositionRow[]; omitted: Composition["omitted"]; native?: NativeWindow } {
  const comp = contextView(events).composition;
  let map: number[] | undefined;
  let wireError: string | undefined;
  try {
    map = provider?.wireMap?.(comp);
  } catch (error) {
    // 来源不兼容时仍可检查原上下文,但不能伪造线路下标。
    wireError = errorMessage(error);
  }
  const rows = comp.messages.map((message, k) => ({
    i: k + 1,
    event: comp.provenance[k]?.event ?? -1,
    wire: map ? map[k] : undefined,
    ...(wireError && { wireError }),
    message,
    stages: comp.provenance[k]?.stages ?? [],
  }));
  return { rows, omitted: comp.omitted, ...(comp.native && { native: comp.native }) };
}

/** 组装视图里一条消息的全文与来历。 */
export function compositionLines(events: readonly AgentEvent[], r: CompositionRow): string[] {
  const m = r.message;
  const src = events[r.event];
  const view = contextView(events, r.event);
  const lines = [
    `${c.muted("projection".padEnd(12))} ${c.text(`#${r.i} of ${view.composition.messages.length}`)}`,
    `${c.muted("source".padEnd(12))} ${c.text(`event #${r.event} ${src?.type ?? ""}`)}`,
    `${c.muted("wire".padEnd(12))} ${c.text(r.wire === undefined ? (r.wireError ?? "provider has no wireMap") : r.wire < 0 ? "top-level field (system)" : `messages[${r.wire}]`)}`,
    `${c.muted("stages".padEnd(12))} ${c.text(r.stages.length > 0 ? r.stages.join(" → ") : "projection only (verbatim from the event)")}`,
    `${c.muted("tokens".padEnd(12))} ${c.text(`≈${messageTokens(m)}`)}`,
    "",
  ];
  if (src?.type === "session/directory") {
    lines.push(c.muted(view.fields[0]?.readOnlyReason ?? ""), "");
  }
  if (m.role === "assistant" && m.reasoning) {
    lines.push(c.bold(c.muted(`reasoning (${m.reasoningKind ?? "?"})`)));
    lines.push(...indent(visibleSourceText(m.reasoning)).map((l) => c.subtle(c.italic(l))));
    lines.push("");
  }
  lines.push(c.bold(c.muted("content")));
  lines.push(
    ...(m.content
      ? indent(visibleSourceText(contentText(m.content, { images: true }))).map((l) => c.text(l))
      : [c.subtle("    (empty)")]),
    ...messageImageSlots(m),
  );
  if (m.role === "assistant" && m.toolCalls.length > 0) {
    lines.push("");
    lines.push(c.bold(c.muted(`tool calls ${m.toolCalls.length}`)));
    for (const tc of m.toolCalls)
      lines.push(
        c.muted(
          `    » ${visibleSourceText(tc.name)} ${visibleSourceText(JSON.stringify(tc.args))}  ${c.subtle(visibleSourceText(tc.id))}`,
        ),
      );
  }
  if (m.role === "assistant" && m.opaque !== undefined) {
    lines.push("");
    lines.push(
      c.subtle(
        `opaque: ${(m.opaque as { kind?: string }).kind ?? "?"} · saved provider data; replay depends on input eligibility`,
      ),
    );
  }
  return lines;
}

// ---------- 上下文面板的动作:选中一条消息,Enter 列出能做什么,每项带后果 ----------

export type ContextAction = ChangeAction | "view" | "extract";

export type ActionItem = { action: ContextAction; label: string; hint: string };

/** 动作与全文页沿用所选内容作标题,不用技术编号辨认消息。 */
export function contextTitle(row: CompositionRow): string {
  const message = row.message;
  const preview =
    message.role === "assistant" && !message.content
      ? message.toolCalls.map((call) => call.name).join(" · ")
      : firstLine(contentText(message.content, { images: true }));
  return `${roleLabel(message)}${preview ? ` · ${visibleSourceText(preview)}` : ""}`;
}

/** 这里只把内核给出的动作翻成菜单文案。 */
export function contextActionItem(action: ContextAction): ActionItem {
  const text: Record<ContextAction, [string, string]> = {
    view: ["View full message", "content, thinking, tool calls, provenance"],
    edit: ["Edit content", "edit here; the original stays in history"],
    "edit-reasoning": ["Edit thinking", "edit full thinking; the provider controls what is sent"],
    compare: ["Compare with original", "line diff, original vs current"],
    restore: ["Restore original text", "recorded as another edit; nothing is deleted"],
    drop: ["Exclude from input", "exclude this message; assistant tool results follow it"],
    rewind: ["Keep input through here", "exclude later messages from input; keep this message"],
    retry: ["Retry latest reply", "retry the latest assistant reply, regardless of selection"],
    "toggle-section": ["System sections", "choose a section to edit or toggle"],
    extract: [
      "Extract route here",
      "save the selected route through this message to a new session file",
    ],
  };
  const [label, hint] = text[action];
  return { action, label, hint };
}

/** 后果只格式化内核给出的影响;缓存命中仍需供应商用量确认。 */
export function consequenceOf(
  action: ContextAction,
  r: CompositionRow,
  view: ReturnType<typeof contextView>,
  provider?: Provider,
): string {
  if (action === "view" || action === "compare") return "read-only · nothing changes";
  if (action === "toggle-section")
    return "Choose a section to edit its text or toggle it for the next request.";
  if (action === "extract")
    return [
      "Applies: saves a session file; no API request",
      "Creates: new session with history through the selected message",
      "Current session and files unchanged",
    ].join("\n");
  const effect = view.effects[action];
  if (!effect) return view.restrictions[action] ?? "This action is unavailable.";
  const messages = view.composition.messages;
  const changed = effect.prefixFrom ?? r.i - 1;
  const after = messages.slice(r.i);
  const afterTok = after.reduce((sum, message) => sum + messageTokens(message), 0);
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const thinking = provider?.fields?.protocol.startsWith("anthropic")
    ? thinkingReplayCounts(messages, provider.model).kept -
      thinkingReplayCounts(
        messages.map((message, index) =>
          index === changed ? { ...message, edited: true } : message,
        ),
        provider.model,
      ).kept
    : 0;
  const fromHere = [
    after.length > 0
      ? `Later input: ${plural(after.length, "message")} (${fmtTok(afterTok)} tok)`
      : "No later messages in input",
    "Cache: text changes from this message; hit impact unknown",
    ...(thinking > 0 ? [`Anthropic drops ${plural(thinking, "thinking block")}`] : []),
  ];
  switch (action) {
    case "edit":
    case "edit-reasoning":
    case "restore":
      return [
        "Applies: next message you send",
        "History: original text kept; files unchanged",
        ...fromHere,
      ].join("\n");
    case "drop": {
      const results = effect.removed.filter(({ message }) => message.role === "tool").length;
      return [
        "Applies: next message you send",
        `Input: exclude this message${results > 0 ? ` with its ${plural(results, "tool result")}` : ""}`,
        "History: original records kept; files unchanged",
        ...fromHere,
      ].join("\n");
    }
    case "rewind": {
      const tok = effect.removed.reduce((sum, { message }) => sum + messageTokens(message), 0);
      return [
        "Applies: next message you send",
        `Input: keep through this message; exclude ${plural(effect.removed.length, "message")} after it (${fmtTok(tok)} tok)`,
        ...(effect.removed.length < after.length ? ["Other later input remains unchanged"] : []),
        "History: original records kept; files unchanged",
      ].join("\n");
    }
    case "retry":
      return [
        "Applies: sends an API request immediately; no new prompt",
        `Input: exclude latest reply and its ${plural(effect.removed.filter(({ message }) => message.role === "tool").length, "tool result")}`,
        "History: original records kept; tool changes are not undone",
      ].join("\n");
  }
}
