import { isDeepStrictEqual } from "node:util";
import { type AgentEvent, isConversationRequest, type Usage } from "./events.js";
import { history } from "./history.js";
import {
  type Composition,
  compactionState,
  composeContext,
  customMessageText,
  type Message,
  taskReportText,
  userShellText,
} from "./messages.js";
import type { ToolDef } from "./provider.js";
import { systemText } from "./system-prompt.js";
import { createToolDefinitionQuery, modelToolDefinitions } from "./tool-definitions.js";
import { contentBlocks, contentText } from "./tool-result.js";

export type ContextSize =
  | { tokens: number; basis: "usage" | "estimate" }
  | { tokens: null; basis: "unknown" };

/**
 * 上下文构成投影:当前模型可见内容按类别的 token 分布。
 * 纯函数,按当前消息投影与工具声明计算已知文本;图片、私有回传物与协议封装未计入。
 * token 是 chars/4 估算;最近一次请求的历史实测 usage 独立带回供对照。
 */
export type ContextPart = {
  label: string;
  tokens: number;
  /** 占估算总量的比例,0-1。 */
  share: number;
  count: number;
};

export type ContextBreakdown = {
  parts: ContextPart[];
  /** 估算总量(chars/4)。 */
  estimatedTokens: number;
  window: number;
  size: ContextSize;
  nativeItems?: number;
  /** 估算总量 / 窗口。 */
  usedShare: number;
  /** 最近一次请求的实测输入 token,来自 API usage;无请求时缺省。 */
  measuredTokens?: number;
};

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** 工具调用的估算:参数 JSON 加固定开销。 */
function toolCallTokens(calls: readonly { args: unknown }[]): number {
  return calls.reduce((n, tc) => n + estimateTokens(JSON.stringify(tc.args) ?? "") + 8, 0);
}

/**
 * 一条消息的估算 token。缺省与请求正文同口径:正文加工具调用参数;
 * withReasoning 时把思考文本也算上(检视器的"这条消息多大"要含它,发请求时多数供应商不算它)。
 */
export function messageTokens(m: Message, opts: { withReasoning?: boolean } = {}): number {
  const base = estimateTokens(contentText(m.content));
  if (m.role !== "assistant") return base;
  const reasoning = opts.withReasoning ? estimateTokens(m.reasoning ?? "") : 0;
  return base + reasoning + toolCallTokens(m.toolCalls);
}

/** 只计模型可见的声明字段,不把执行器与本地描述元数据当成输入。 */
export function toolDefinitionTokens(tools: readonly ToolDef[]): number {
  return tools.reduce(
    (n, { name, description, parameters }) =>
      n + estimateTokens(JSON.stringify({ name, description, parameters })),
    0,
  );
}

/** 已知文本和工具声明的粗估;图片、私有回传物与协议封装未计入。 */
export function estimateInput(
  messages: readonly Message[],
  tools: readonly ToolDef[] = [],
): number {
  return (
    messages.reduce((n, message) => n + messageTokens(message), 0) + toolDefinitionTokens(tools)
  );
}

/**
 * 这条事件之后,下一次请求的模型可见前缀(系统提示词、工具声明、既有消息)不再是之前请求的延伸。
 * 新消息只会延长前缀,不在此列。缓存保活、上下文测量与请求正文的前缀回溯共用这一张表。
 */
export function rewritesPrefix(e: AgentEvent): boolean {
  switch (e.type) {
    case "session/start":
    case "session/model":
    case "compaction":
    case "context/edit":
    case "context/drop":
    case "context/select":
    case "context/branch":
      return true;
    case "tools/replay":
      return e.omitted.length > 0;
    case "session/slot":
      return e.slot === "tools" || e.slot === "toolPrompts";
    case "ext/event":
      if (e.source === "subagent") return e.kind === "identity";
      return (
        e.source === "mcp" &&
        e.kind === "tools" &&
        ((Array.isArray(e.payload.added) && e.payload.added.length > 0) ||
          (Array.isArray(e.payload.removed) && e.payload.removed.length > 0))
      );
    default:
      return false;
  }
}

/** 有效实测已包含工具;失效时回退到当前已知文本与工具声明的粗估。 */
export function contextSize(
  events: readonly AgentEvent[],
  tools?: readonly ToolDef[],
  /** 调用方已算好的 composeContext(events);必须出自同一个 events 数组。 */
  composition?: Composition,
): ContextSize {
  // 省略目录不等于明确空目录;只在现有输入屏障内解析最近可证的事实。
  let current: readonly ToolDef[] | undefined =
    tools === undefined ? undefined : modelToolDefinitions(tools);
  let currentResolved = tools !== undefined;
  const definitionsForRequest = createToolDefinitionQuery(events);
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e) continue;
    // 前缀改写之外,图片的估算不可信,同样让实测失效。
    if (
      rewritesPrefix(e) ||
      ((e.type === "user/message" || e.type === "custom/message") && e.images?.length) ||
      (e.type === "tool/result" &&
        !(e.callEvent !== undefined && events[e.callEvent]?.type === "tool/call") &&
        contentBlocks(e.content).some((block) => block.type === "image"))
    )
      break;
    if (e.type === "tools/snapshot" && !currentResolved) {
      current = e.tools;
      currentResolved = true;
    }
    if (e.type === "request" && isConversationRequest(e)) {
      const definitions = definitionsForRequest(i);
      if (!currentResolved) {
        current = definitions;
        currentResolved = true;
      } else if (current && definitions && !isDeepStrictEqual(current, definitions)) {
        // 实际请求可能已永久清理旧回传物;失败或中断也不能在目录回切后复活旧锚。
        break;
      }
    }
    if (
      e.type === "assistant/message" &&
      e.stopReason !== "aborted" &&
      e.usage &&
      e.usage.inputTokens > 0
    ) {
      // 回复先于 request 被逆序命中;先核对所属请求,非标准正文的测量不能校准标准投影。
      // 没有 request 的事件历史仍可使用原有测量,但不能越过上一条回复误认请求。
      let requestIndex = e.request ?? i - 1;
      if (e.request === undefined)
        while (
          requestIndex >= 0 &&
          events[requestIndex]?.type !== "request" &&
          events[requestIndex]?.type !== "assistant/message"
        )
          requestIndex--;
      const request = events[requestIndex];
      if (
        e.request !== undefined &&
        (requestIndex >= i || request?.type !== "request" || !isConversationRequest(request))
      )
        break;
      const definitions =
        request?.type === "request" && isConversationRequest(request)
          ? definitionsForRequest(requestIndex)
          : undefined;
      if (!currentResolved) {
        current = definitions;
        currentResolved = true;
      }
      if (current && definitions && !isDeepStrictEqual(current, definitions)) break;
      if (
        request?.type === "request" &&
        request.body &&
        (request.body.tail.length > 0 || request.body.prefixEvents !== requestIndex)
      )
        break;
      // 先在原坐标投影再取新增消息;截事件尾段会破坏回传限制等事实里的来源引用。
      const currentContext = composition ?? composeContext(events);
      const added = currentContext.messages.filter(
        (_message, index) => (currentContext.provenance[index]?.event ?? -1) > i,
      );
      return {
        tokens: e.usage.inputTokens + e.usage.outputTokens + estimateInput(added),
        basis: "usage",
      };
    }
  }
  if (compactionState(events).native) return { tokens: null, basis: "unknown" };
  return {
    tokens: estimateInput((composition ?? composeContext(events)).messages, current ?? []),
    basis: "estimate",
  };
}

/** 当前上下文占用;自动压缩与 request 事件共用这个数值口径。 */
export function contextTokens(
  events: readonly AgentEvent[],
  tools?: readonly ToolDef[],
  composition?: Composition,
): number | null {
  return contextSize(events, tools, composition).tokens;
}

/** 一条事件里模型可见文本的估算 token;只给人看的事件为 0。 */
export function eventTokens(e: AgentEvent): number {
  switch (e.type) {
    case "session/start":
      return estimateTokens(systemText(e.system));
    case "session/directory":
      return estimateTokens(e.environment);
    case "user/message":
      return estimateTokens(e.text);
    case "custom/message":
      return estimateTokens(customMessageText(e));
    case "task/report":
      return estimateTokens(taskReportText(e));
    case "context/branch":
      return estimateTokens(e.summary);
    case "user/shell":
      return e.excludeFromContext ? 0 : estimateTokens(userShellText(e));
    case "assistant/message":
      return estimateTokens(e.text) + toolCallTokens(e.toolCalls);
    case "tool/result":
    case "tool/unresolved":
      return estimateTokens(contentText(e.content));
    default:
      return 0;
  }
}

export function contextBreakdown(
  events: readonly AgentEvent[],
  window: number,
  tools: readonly ToolDef[] = [],
): ContextBreakdown {
  const buckets = new Map<string, { tokens: number; count: number }>();
  const add = (label: string, tokens: number, count = 1) => {
    const b = buckets.get(label) ?? { tokens: 0, count: 0 };
    b.tokens += tokens;
    b.count += count;
    buckets.set(label, b);
  };

  const composition = composeContext(events);
  for (const m of composition.messages) {
    switch (m.role) {
      case "system":
        add("system prompt", estimateTokens(m.content));
        break;
      case "user":
        add("user messages", estimateTokens(m.content));
        break;
      case "assistant":
        add("assistant messages", messageTokens(m));
        break;
      case "tool":
        add(`tool results ${m.name}`, estimateTokens(contentText(m.content)));
        break;
    }
  }

  if (tools.length > 0) add("tool definitions", toolDefinitionTokens(tools), tools.length);

  const estimatedTokens = [...buckets.values()].reduce((n, b) => n + b.tokens, 0);
  const measured = lastUsage(events);
  const parts = [...buckets.entries()]
    .map(([label, b]) => ({
      label,
      tokens: b.tokens,
      share: estimatedTokens > 0 ? b.tokens / estimatedTokens : 0,
      count: b.count,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  return {
    parts,
    estimatedTokens,
    window,
    size: contextSize(events, tools),
    ...(composition.native && { nativeItems: composition.native.output.length }),
    usedShare: window > 0 ? estimatedTokens / window : 0,
    ...(measured && { measuredTokens: measured.inputTokens }),
  };
}

function lastUsage(events: readonly AgentEvent[]): Usage | undefined {
  for (const [, e] of history(events).entries(true)) {
    if (e?.type === "compaction" && e.native) return undefined;
    if (e?.type === "assistant/message" && e.usage) return e.usage;
  }
  return undefined;
}
