// 比较只解释已有证据,不准备请求、不推断服务端缓存,也不改变 adapter 的回传规则。
import { isDeepStrictEqual } from "node:util";
import type { AgentEvent } from "../src/events.js";
import { type Message, requestInput } from "../src/messages.js";
import type { NativeWindow, ToolDef } from "../src/provider.js";
import { type SystemPrompt, systemAt, systemParts, systemText } from "../src/system-prompt.js";
import { modelToolDefinitions, toolDefinitionsForRequest } from "../src/tool-definitions.js";
import { contentBlocks, contentText } from "../src/tool-result.js";

export type ChangeStatus = "same" | "changed" | "unknown";

export type InputSnapshot = {
  origin: "history-projection" | "current-candidate";
  messages: readonly Message[];
  native?: NativeWindow;
  /** 未提供表示缺证据;显式 undefined 表示已知没有 system 文档。 */
  system?: SystemPrompt | undefined;
  tools?: readonly ToolDef[] | undefined;
  model?: string | undefined;
  wire?: { origin: "captured" | "reconstructed"; body: string } | undefined;
};

export type TextDifference = {
  message: number;
  sameChars: number;
  oldChars: number;
  newChars: number;
  section?: { name: string; char: number };
  block?: number;
};

export type InputComparison = {
  text: { status: ChangeStatus; sameMessages: number; first?: TextDifference };
  document: { status: ChangeStatus; sections: string[] };
  tools: ChangeStatus;
  model: ChangeStatus;
  /** 本地 marker、图片、reasoning 与 opaque 的变化,发送影响由 provider 决定。 */
  providerState: ChangeStatus;
  wire: { bytes: ChangeStatus; json: ChangeStatus };
};

/** 请求边界决定所有历史字段;实录缺失时只重放当时的日志,绝不借用当前工具目录。 */
export function requestSnapshot(
  events: readonly AgentEvent[],
  index: number,
  provided?: { messages: readonly Message[]; native?: NativeWindow; origin: "history-projection" },
  wire?: InputSnapshot["wire"],
): InputSnapshot {
  const request = events[index];
  const input = provided ?? requestInput(events, index);
  return {
    origin: provided?.origin ?? "history-projection",
    messages: input.messages,
    ...(input.native && { native: input.native }),
    ...(request?.type === "request" && {
      model: request.model,
      system: systemAt(events, request.body?.prefixEvents ?? index),
      tools: toolDefinitionsForRequest(events, index),
    }),
    ...(wire && { wire }),
  };
}

/** 保留文字块的原位置,避免把图片变化误记为文字差异。 */
function readableContent(message: Message): unknown {
  return message.role === "tool"
    ? contentBlocks(message.content).flatMap((block, index) =>
        block.type === "text" ? [{ block: index, text: block.text }] : [],
      )
    : message.content;
}

/** 可读正文与调用参数的比较;来源标记、图片与私有回传状态另列,不能冒充 wire 等价。 */
function messageText(message: Message): unknown {
  switch (message.role) {
    case "assistant":
      return { role: message.role, content: message.content, toolCalls: message.toolCalls };
    case "tool":
      return {
        role: message.role,
        content: readableContent(message),
        name: message.name,
        callId: message.callId,
        isError: message.isError,
      };
    default:
      return { role: message.role, content: message.content };
  }
}

export function unchangedTextPrefix(
  previous: readonly Message[] | undefined,
  current: readonly Message[],
): number {
  if (!previous) return 0;
  let keep = 0;
  while (keep < previous.length && keep < current.length) {
    const before = previous[keep] as Message;
    const after = current[keep] as Message;
    if (before !== after && !isDeepStrictEqual(messageText(before), messageText(after))) break;
    keep++;
  }
  return keep;
}

function replayState(message: Message): unknown {
  return {
    edited: message.edited,
    prefixChanged: message.prefixChanged,
    ...(message.role === "assistant" && {
      reasoning: message.reasoning,
      reasoningKind: message.reasoningKind,
      opaque: message.opaque,
    }),
    ...(message.role === "user" && { images: message.images }),
    ...(message.role === "tool" && {
      images: contentBlocks(message.content).flatMap((block, index) =>
        block.type === "image" ? [{ block: index, image: block }] : [],
      ),
    }),
  };
}

function sectionAt(prompt: SystemPrompt | undefined, content: string, position: number) {
  if (systemText(prompt) !== content) return undefined;
  let start = 0;
  for (const section of systemParts(prompt).filter((part) => part.enabled && part.text)) {
    if (position >= start && position <= start + section.text.length)
      return { name: section.name, char: position - start + 1 };
    start += section.text.length + 2;
  }
  return undefined;
}

/** 只有两端的实际捕获可证明 HTTP 字节或 JSON 结构;重建预览不升级为历史事实。 */
export function compareInputs(
  before: InputSnapshot | undefined,
  after: InputSnapshot,
): InputComparison {
  const sameMessages = unchangedTextPrefix(before?.messages, after.messages);
  const result: InputComparison = {
    text: {
      status: !before
        ? "unknown"
        : sameMessages === before.messages.length && sameMessages === after.messages.length
          ? "same"
          : "changed",
      sameMessages,
    },
    document: { status: "unknown", sections: [] },
    tools:
      before?.tools === undefined || after.tools === undefined
        ? "unknown"
        : // 两次请求指向同一份目录快照(同一个冻结数组)时不必展开比较。
          before.tools === after.tools ||
            isDeepStrictEqual(modelToolDefinitions(before.tools), modelToolDefinitions(after.tools))
          ? "same"
          : "changed",
    model:
      before?.model === undefined || after.model === undefined
        ? "unknown"
        : before.model === after.model
          ? "same"
          : "changed",
    providerState: before
      ? isDeepStrictEqual(before.native, after.native) &&
        before.messages.every((message, i) => {
          const next = after.messages[i];
          return (
            next && (message === next || isDeepStrictEqual(replayState(message), replayState(next)))
          );
        })
        ? "same"
        : "changed"
      : "unknown",
    wire: { bytes: "unknown", json: "unknown" },
  };
  if (!before) return result;
  const old = before.messages[sameMessages];
  const next = after.messages[sameMessages];
  if (
    old &&
    next &&
    old.role === next.role &&
    !isDeepStrictEqual(readableContent(old), readableContent(next))
  ) {
    let beforeText = contentText(old.content);
    let afterText = contentText(next.content);
    let block: number | undefined;
    if (old.role === "tool" && next.role === "tool") {
      const beforeBlocks = contentBlocks(old.content);
      const afterBlocks = contentBlocks(next.content);
      block = Array.from(
        { length: Math.max(beforeBlocks.length, afterBlocks.length) },
        (_, index) => index,
      ).find(
        (index) =>
          (beforeBlocks[index]?.type === "text" || afterBlocks[index]?.type === "text") &&
          !isDeepStrictEqual(beforeBlocks[index], afterBlocks[index]),
      );
      if (block !== undefined) {
        const beforeBlock = beforeBlocks[block];
        const afterBlock = afterBlocks[block];
        beforeText = beforeBlock?.type === "text" ? beforeBlock.text : "";
        afterText = afterBlock?.type === "text" ? afterBlock.text : "";
      }
    }
    let sameChars = 0;
    while (sameChars < Math.min(beforeText.length, afterText.length)) {
      if (beforeText[sameChars] !== afterText[sameChars]) break;
      sameChars++;
    }
    // 前后都能对应各自文档时,字符位置才有可信段身份;assemble 替换不能归给保存段。
    const section =
      next.role === "system" && systemText(before.system) === old.content
        ? sectionAt(after.system, next.content, sameChars)
        : undefined;
    result.text.first = {
      message: sameMessages,
      sameChars,
      oldChars: beforeText.length,
      newChars: afterText.length,
      ...(block !== undefined && { block }),
      ...(section && { section }),
    };
  }
  if ("system" in before && "system" in after) {
    const oldParts = new Map(systemParts(before.system).map((part) => [part.id, part]));
    const newParts = new Map(systemParts(after.system).map((part) => [part.id, part]));
    result.document.status = isDeepStrictEqual(before.system, after.system) ? "same" : "changed";
    result.document.sections = [...new Map([...oldParts, ...newParts]).values()]
      .filter((part) => !isDeepStrictEqual(oldParts.get(part.id), newParts.get(part.id)))
      .map((part) => part.name);
  }
  if (before.wire?.origin === "captured" && after.wire?.origin === "captured") {
    result.wire.bytes = before.wire.body === after.wire.body ? "same" : "changed";
    try {
      result.wire.json = isDeepStrictEqual(
        JSON.parse(before.wire.body),
        JSON.parse(after.wire.body),
      )
        ? "same"
        : "changed";
    } catch {
      // 字节比较仍有效;损坏或非 JSON 正文没有结构相等证据。
    }
  }
  return result;
}

export function textDifferenceLabel(difference: TextDifference): string {
  return `${difference.sameChars} of ${difference.oldChars} chars unchanged before first difference${difference.section ? ` · ${difference.section.name} char ${difference.section.char}` : difference.block !== undefined ? ` · block ${difference.block + 1}` : ""}`;
}

/**
 * 有意改变请求前缀的操作及其名字:之后的请求本来就要重读。checkup 判据 A、检视器的前缀标注、
 * 冷缓存两行与缓存未命中的原因共用这一张表,名字与检视器同一套词汇。
 */
export function prefixBreak(e: AgentEvent): string | undefined {
  switch (e.type) {
    case "context/edit":
      return "context edit";
    case "context/drop":
      return "context drop";
    case "context/select":
      return "route selected";
    case "context/branch":
      return "branch summary";
    case "compaction":
      return "compaction";
    case "decision":
      return e.slot === "images" ? "images left out" : undefined;
    case "session/model":
      return "model changed";
    case "tools/snapshot":
      return "tools changed";
    case "tools/replay":
      return "replay state changed";
    case "session/slot":
      return e.slot === "tools" || e.slot === "toolPrompts" ? "tools changed" : undefined;
    default:
      return undefined;
  }
}

/** 一段事件里出现过的前缀打断操作,按首次出现排序去重;空数组表示没有。 */
export function prefixBreaks(events: readonly AgentEvent[]): string[] {
  return [...new Set(events.flatMap((e) => prefixBreak(e) ?? []))];
}

/** 一行概括消息、系统提示词、工具与模型的变化;未知写作 not compared,不并入 unchanged。 */
function comparisonSummary(
  comparison: InputComparison,
  previous: { n: number; messages: number },
  messages: number,
): string {
  const { text, document, tools, model } = comparison;
  const added = messages - previous.messages;
  const parts = [
    text.sameMessages === previous.messages
      ? added > 0
        ? `${added} message${added === 1 ? "" : "s"} added, earlier text kept as prefix`
        : "message text unchanged"
      : `prefix changed at message ${text.sameMessages + 1} (${text.sameMessages} of ${previous.messages} kept)`,
    ...(document.status === "changed" ? ["system prompt changed"] : []),
    tools === "same"
      ? "tools unchanged"
      : tools === "changed"
        ? "tools changed"
        : "tools not compared",
    ...(model === "changed" ? ["model changed"] : []),
  ];
  return `Since request #${previous.n}: ${parts.join(" · ")}`;
}

/** 请求详情的对照块:首个请求只说明没有可比对象,之后先给一行概括再列细项。 */
export function requestComparisonLines(
  before: (InputSnapshot & { n: number }) | undefined,
  after: InputSnapshot,
): string[] {
  if (!before) return ["No earlier request to compare with"];
  const comparison = compareInputs(before, after);
  return [
    comparisonSummary(
      comparison,
      { n: before.n, messages: before.messages.length },
      after.messages.length,
    ),
    ...inputComparisonLines(comparison),
  ];
}

/** 逐项范围说明,实际 usage 始终由调用方另行展示。 */
function inputComparisonLines(comparison: InputComparison): string[] {
  const { text, document, tools, model, providerState, wire } = comparison;
  return [
    `Document: ${document.status === "unknown" ? "unknown" : document.status === "same" ? "unchanged" : `${document.sections.join(", ") || "structure"} changed`}`,
    `Message text: ${text.status === "same" ? "unchanged" : text.status}${text.first ? ` · message ${text.first.message + 1}: ${textDifferenceLabel(text.first)}` : text.status === "changed" ? ` after ${text.sameMessages} unchanged message texts` : ""}`,
    `Tool definitions: ${tools === "same" ? "unchanged" : tools === "unknown" ? "unknown (full definitions unavailable)" : tools}`,
    ...(model === "changed" ? ["Model: changed"] : []),
    ...(providerState === "changed"
      ? ["Replay state changed · wire impact is provider-dependent (markers, images or thinking)"]
      : []),
    `HTTP bytes: ${wire.bytes === "same" ? "unchanged" : wire.bytes} · JSON structure: ${wire.json === "same" ? "unchanged" : wire.json}${wire.bytes === "unknown" ? " (requires captured bodies for both inputs)" : ""}`,
  ];
}
