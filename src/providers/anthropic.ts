// Anthropic Messages API 适配器:第二个 provider,同时是对内部消息抽象的验证。
// 与 OpenAI 兼容适配器的差异全部封在这里:工具结果是 user 消息里的内容块、system 是顶层字段、
// 流式事件按内容块下标分发、thinking 块带签名必须原样回传。内核其余部分一行不改。
import type { StopReason, ToolCall, Usage } from "../events.js";
import type { Message } from "../messages.js";
import { withoutImages } from "../messages.js";
import {
  type AssistantTurn,
  type CompleteOptions,
  clampEffort,
  type EffortLevel,
  type FieldTable,
  type PreparedInput,
  type Provider,
  type ToolDef,
  type WireOptions,
} from "../provider.js";
import { contentText } from "../tool-result.js";
import { parseToolArgs } from "../tools.js";
import { ANTHROPIC_CALL_ID, madeBy, wireCallId } from "./call-id.js";
import { ProviderError } from "./errors.js";
import { fetchModelIds, postEvents, requestBody } from "./http.js";
import { mergeRetry, type RetryOptions, withRetry } from "./retry.js";
import { streamError } from "./sse.js";
import { withStreamAttempt } from "./stream.js";

/** 流式事件的最小类型,只声明用到的字段。 */
export type AnthropicEvent =
  | {
      type: "message_start";
      message: {
        id?: string;
        model?: string;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
          /** 写入量按保留档位的拆分;只取一小时档,它单独计价。 */
          cache_creation?: { ephemeral_1h_input_tokens?: number };
        };
      };
    }
  | {
      type: "content_block_start";
      index: number;
      content_block:
        | { type: "text" }
        | { type: "tool_use"; id: string; name: string }
        | { type: "thinking" }
        | { type: "redacted_thinking"; data: string }
        | { type: string };
    }
  | {
      type: "content_block_delta";
      index: number;
      delta:
        | { type: "text_delta"; text: string }
        | { type: "input_json_delta"; partial_json: string }
        | { type: "thinking_delta"; thinking: string }
        | { type: "signature_delta"; signature: string }
        | { type: string };
    }
  | { type: "content_block_stop"; index: number }
  | {
      type: "message_delta";
      delta: { stop_reason?: string | null; stop_sequence?: string | null };
      usage?: { output_tokens?: number };
    }
  | { type: "message_stop" }
  | { type: "ping" }
  | { type: "error"; error: { type: string; message: string } };

/** 模型的思考块,签名绑定前缀,回传时一字不能改。 */
export type ThinkingBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

/** 存进 assistant/message.opaque 的形态。带模型名:签名跨模型无效,换模型后丢弃。 */
export type AnthropicOpaque = {
  kind: "anthropic-thinking";
  model: string;
  blocks: ThinkingBlock[];
};

export function isAnthropicOpaque(x: unknown): x is AnthropicOpaque {
  return (
    typeof x === "object" &&
    x !== null &&
    (x as { kind?: unknown }).kind === "anthropic-thinking" &&
    Array.isArray((x as { blocks?: unknown }).blocks)
  );
}

export type AnthropicAcc = {
  text: string;
  blocks: Map<number, { id: string; name: string; argsJson: string }>;
  thinking: Map<number, ThinkingBlock>;
  stopReason?: string;
  /** 读到了 message_stop:回答已收全。 */
  stopped?: boolean;
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  outputTokens?: number;
  error?: string;
  /** 不解释的响应元数据:id、服务模型、原始 stop_reason、stop_sequence。 */
  extras: Record<string, unknown>;
};

export function newAnthropicAcc(): AnthropicAcc {
  return { text: "", blocks: new Map(), thinking: new Map(), extras: {} };
}

/** 已累积的思考文本(给人看的那份)。 */
export function thinkingText(acc: AnthropicAcc): string {
  return [...acc.thinking.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, b]) => (b.type === "thinking" ? b.thinking : ""))
    .join("");
}

/** 喂入一个已解析的事件,返回本事件的文本增量;可同步观察临时生成。 */
export function feedAnthropicEvent(
  acc: AnthropicAcc,
  ev: AnthropicEvent,
  onStream?: CompleteOptions["onStream"],
): string {
  switch (ev.type) {
    case "message_start": {
      if (ev.message.id) acc.extras.id = ev.message.id;
      if (ev.message.model) acc.extras.model = ev.message.model;
      // Anthropic 的 input_tokens 不含缓存部分;占用窗口的是三者之和。
      const u = ev.message.usage;
      if (u?.output_tokens !== undefined) acc.outputTokens = u.output_tokens;
      if (
        u &&
        (u.input_tokens ?? u.cache_read_input_tokens ?? u.cache_creation_input_tokens) !== undefined
      ) {
        acc.inputTokens =
          (u.input_tokens ?? 0) +
          (u.cache_creation_input_tokens ?? 0) +
          (u.cache_read_input_tokens ?? 0);
        if (u.cache_read_input_tokens !== undefined)
          acc.cacheReadTokens = u.cache_read_input_tokens;
        if (u.cache_creation_input_tokens !== undefined)
          acc.cacheWriteTokens = u.cache_creation_input_tokens;
        if (u.cache_creation?.ephemeral_1h_input_tokens !== undefined)
          acc.cacheWrite1hTokens = u.cache_creation.ephemeral_1h_input_tokens;
      }
      return "";
    }
    case "content_block_start": {
      const b = ev.content_block;
      if (b.type === "tool_use") {
        const t = b as { id: string; name: string };
        const existing = acc.blocks.has(ev.index);
        acc.blocks.set(ev.index, { id: t.id, name: t.name, argsJson: "" });
        if (!existing) onStream?.({ type: "tool/start", index: ev.index, id: t.id, name: t.name });
        else onStream?.({ type: "tool/delta", index: ev.index, id: t.id, name: t.name, delta: "" });
      } else if (b.type === "thinking") {
        acc.thinking.set(ev.index, { type: "thinking", thinking: "", signature: "" });
      } else if (b.type === "redacted_thinking") {
        acc.thinking.set(ev.index, {
          type: "redacted_thinking",
          data: (b as { data: string }).data,
        });
      }
      return "";
    }
    case "content_block_delta": {
      const d = ev.delta;
      if (d.type === "text_delta") {
        const text = (d as { text: string }).text;
        acc.text += text;
        if (text) onStream?.({ type: "text/delta", delta: text });
        return text;
      }
      if (d.type === "input_json_delta") {
        const slot = acc.blocks.get(ev.index);
        if (slot) {
          const delta = (d as { partial_json: string }).partial_json;
          slot.argsJson += delta;
          if (delta)
            onStream?.({
              type: "tool/delta",
              index: ev.index,
              id: slot.id,
              name: slot.name,
              delta,
            });
        }
      }
      if (d.type === "thinking_delta" || d.type === "signature_delta") {
        const slot = acc.thinking.get(ev.index);
        if (slot?.type === "thinking") {
          if (d.type === "thinking_delta") {
            const delta = (d as { thinking: string }).thinking;
            slot.thinking += delta;
            if (delta) onStream?.({ type: "reasoning/delta", delta });
          } else slot.signature = (d as { signature: string }).signature;
        }
      }
      return "";
    }
    case "message_delta":
      if (ev.delta.stop_reason) {
        acc.stopReason = ev.delta.stop_reason.toLowerCase();
        acc.extras.stop_reason = ev.delta.stop_reason;
      }
      if (ev.delta.stop_sequence) acc.extras.stop_sequence = ev.delta.stop_sequence;
      if (ev.usage?.output_tokens !== undefined) acc.outputTokens = ev.usage.output_tokens;
      return "";
    case "message_stop":
      acc.stopped = true;
      return "";
    case "error":
      // 代理与兼容服务器发来的 error 事件可能不带错误对象。
      acc.error = `${ev.error?.type ?? "error"}: ${ev.error?.message ?? "no error details provided"}`;
      return "";
    default:
      return "";
  }
}

function anthropicUsage(acc: AnthropicAcc): Usage | undefined {
  return acc.inputTokens !== undefined || acc.outputTokens !== undefined
    ? {
        inputTokens: acc.inputTokens ?? 0,
        outputTokens: acc.outputTokens ?? 0,
        ...(acc.cacheReadTokens !== undefined && { cacheReadTokens: acc.cacheReadTokens }),
        ...(acc.cacheWriteTokens !== undefined && { cacheWriteTokens: acc.cacheWriteTokens }),
        // 没有一小时写入时不落字段,short 档的事件形状不变。
        ...(acc.cacheWrite1hTokens && { cacheWrite1hTokens: acc.cacheWrite1hTokens }),
      }
    : undefined;
}

export function finishAnthropicAcc(
  acc: AnthropicAcc,
  aborted: boolean,
  model = "",
  opts: { mode?: ThinkingMode } = {},
): AssistantTurn {
  let stopReason: StopReason;
  if (aborted) stopReason = "aborted";
  else {
    switch (acc.stopReason) {
      case "end_turn":
      case "stop_sequence":
        stopReason = "end";
        break;
      case "tool_use":
        stopReason = "tool";
        break;
      case "max_tokens":
      case "model_context_window_exceeded":
        stopReason = "length";
        break;
      case undefined:
        throw new ProviderError("stream ended without message_delta", {
          retryable: true,
        });
      default:
        // 服务端暂停需要独立的续接协议;拒绝与未知理由同样不能授予本地工具执行资格。
        throw new ProviderError(`provider stream ended with stop_reason=${acc.stopReason}`, {
          retryable: false,
          body: acc.stopReason,
        });
    }
    if (
      (stopReason === "end" && acc.blocks.size > 0) ||
      (stopReason === "tool" && acc.blocks.size === 0)
    ) {
      // 停止理由必须与本地调用相符,否则会留下无应答调用或空转请求。
      throw new ProviderError(
        `provider stream ended with inconsistent stop_reason=${acc.stopReason}`,
        {
          retryable: false,
          body: acc.stopReason,
        },
      );
    }
  }
  const toolCalls: ToolCall[] = [...acc.blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, b]) => ({ id: b.id, name: b.name, args: parseToolArgs(b.argsJson) }));
  const usage = anthropicUsage(acc);
  const reasoning = thinkingText(acc);
  // 打断的半截思考块没有签名,回传必 400,只留可读文本。
  const blocks = aborted
    ? []
    : [...acc.thinking.entries()].sort(([a], [b]) => a - b).map(([, b]) => b);
  return {
    text: acc.text,
    toolCalls: aborted ? [] : toolCalls,
    stopReason,
    ...(usage && { usage }),
    // 预算模式(4.6 及更早)返回的是全文;自适应模式(4.7 起)只返回摘要或空串,模型读的正文在签名块里。
    ...(reasoning && {
      reasoning,
      reasoningKind: (opts.mode === "budget" ? "full" : "summary") as "full" | "summary",
    }),
    ...(blocks.length > 0 && {
      opaque: { kind: "anthropic-thinking", model, blocks } satisfies AnthropicOpaque,
    }),
    ...(Object.keys(acc.extras).length > 0 && { extras: acc.extras }),
  };
}

export const ANTHROPIC_FIELDS: FieldTable = {
  protocol: "anthropic(messages)",
  sends: [
    "model · max_tokens · stream: true",
    "system[{type: text, text, cache_control?}]: system messages from the projection move to the top level with a cache breakpoint by default; the breakpoint carries ttl: 1h when cacheRetention is long",
    "messages[].content blocks: thinking{thinking, signature} / redacted_thinking{data} (from the event's opaque data, sent back only to the same model)",
    "messages[].content blocks: text / tool_use{id, name, input} / tool_result{tool_use_id, content, is_error}; the last block carries cache_control",
    "tool_use.id / tool_use_id: an id from another model outside [a-zA-Z0-9_-] or over 64 characters is replaced with a stable short one; an input that is not an object is sent as {__unparsed: the JSON text}",
    "tools[{name, description, input_schema}]",
    "thinking{type: adaptive|enabled+budget_tokens|disabled} + output_config.effort: from the effort level and thinkingMode",
    "extraBody passes through for ordinary requests; explicit effort and maxTokens take priority, thinking budget uses the final output limit",
    "summary requests fix model/messages/system/stream, omit tools, remote context and explicit cache policies; output format settings remain",
  ],
  reads: [
    "message_start.message.usage: input_tokens + cache_creation_input_tokens + cache_read_input_tokens → inputTokens; the last two are also kept separately; cache_creation.ephemeral_1h_input_tokens → cacheWrite1hTokens",
    "content_block_start: text / tool_use{id, name} / thinking / redacted_thinking{data}",
    "content_block_delta: text_delta → text; input_json_delta → tool arguments; thinking_delta → reasoning; signature_delta → signature",
    "message_delta.delta.stop_reason → stopReason (end_turn / stop_sequence → end; tool_use → tool; max_tokens / model_context_window_exceeded → length; anything else → ProviderError); message_delta.usage.output_tokens → outputTokens",
    "message_stop → the reply is complete; a stall or reset after it is ignored",
    "error → in-stream error",
    "message.id · message.model · raw stop_reason · stop_sequence → extras (stored as is, not interpreted)",
  ],
  ignores: [
    "ping",
    "stop_details (refusal category), citations, server tool result blocks, container",
    "from 4.7 on, thinking text is only a summary or an empty string (set by the display parameter); the real reasoning is inside the signed block and the client cannot read it",
  ],
};

type CacheControl = { cache_control: { type: "ephemeral"; ttl?: "1h" } };

type WireContent =
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "text"; text: string };

type WireBlock = (
  | WireContent
  | ThinkingBlock
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      tool_use_id: string;
      content: string | WireContent[];
      is_error?: boolean;
    }
) &
  Partial<CacheControl>;

type WireSystem = ({ type: "text"; text: string } & Partial<CacheControl>)[];

/**
 * 协议要求 tool_use.input 是对象。模型给的参数是数组、字符串或数字时包一层,原文留在里面;
 * 键名与参数不是合法 JSON 时用的相同,模型看到的是同一种写法。
 */
function toolInput(args: unknown): unknown {
  if (args === undefined || args === null) return {};
  return typeof args === "object" && !Array.isArray(args)
    ? args
    : { __unparsed: JSON.stringify(args) };
}

/**
 * 内部消息 → Anthropic wire。结构差异:system 抽到顶层;连续的工具结果合并进同一条 user 消息
 * (协议要求紧随 assistant 的那条 user 消息包含其全部 tool_use 的应答);
 * assistant 的 thinking 块放在内容之首原样回传,只回传同一模型产生的(签名跨模型无效)。
 * cache:在系统提示词与最后一条消息的末块放缓存断点。前缀不变即命中,每一步只为新增部分付全价。
 */
export function toAnthropicWire(
  messages: Message[],
  opts: {
    model?: string;
    provider?: string;
    cache?: boolean;
    cacheRetention?: "short" | "long";
  } = {},
): {
  system: WireSystem | undefined;
  messages: { role: "user" | "assistant"; content: WireBlock[] }[];
  /** 投影下标 → wire 消息下标;system 为 -1(抽到顶层),合并进同一条 user 的工具结果共用下标。 */
  map: number[];
} {
  let systemText: string | undefined;
  const out: { role: "user" | "assistant"; content: WireBlock[] }[] = [];
  const map: number[] = [];
  // 前缀变化时沿用已有保守回传策略,避免在绑定前缀的模型上发送失效的历史思考块。
  let prefixChanged = false;
  // 前缀首次变化之前的那条 wire 消息下标:缓存断点挂在它上面。
  let editBoundary = -1;
  let errorImages: WireContent[] = [];
  const flushErrorImages = () => {
    // 错误结果不允许嵌图;必须等完整工具组结束,避免图像插入两条tool_result之间。
    if (errorImages.length) out.at(-1)?.content.push(...errorImages);
    errorImages = [];
  };
  // 工具结果跟在发起它的助手消息后面,与那条消息用同一判断。
  let own = false;
  const wireId = (id: string) => wireCallId(id, ANTHROPIC_CALL_ID, own);
  for (const m of messages) {
    if (m.role === "assistant") own = madeBy(m, opts.model, opts.provider);
    if (m.role !== "tool") flushErrorImages();
    if ((m.edited || m.prefixChanged) && !prefixChanged) {
      editBoundary = out.length - 1;
      prefixChanged = true;
    }
    switch (m.role) {
      case "system":
        systemText = systemText ? `${systemText}\n\n${m.content}` : m.content;
        map.push(-1);
        break;
      case "user":
        map.push(out.length);
        out.push({
          role: "user",
          content: [
            ...(m.content.trim() || !m.images?.length
              ? [{ type: "text" as const, text: m.content.trim() ? m.content : "(empty)" }]
              : []),
            ...(m.images ?? []).map((image) => ({
              type: "image" as const,
              source: { type: "base64" as const, media_type: image.mimeType, data: image.data },
            })),
          ],
        });
        break;
      case "assistant": {
        map.push(out.length);
        const content: WireBlock[] = [];
        if (
          !prefixChanged &&
          isAnthropicOpaque(m.opaque) &&
          (!opts.model || m.opaque.model === opts.model)
        ) {
          content.push(...m.opaque.blocks);
        }
        // 只有空白的文字块会被拒收(模型常在调用前只写两个换行)。
        if (m.content.trim()) content.push({ type: "text", text: m.content });
        for (const tc of m.toolCalls) {
          content.push({
            type: "tool_use",
            id: wireId(tc.id),
            name: tc.name,
            input: toolInput(tc.args),
          });
        }
        if (!m.content.trim() && m.toolCalls.length === 0)
          content.push({ type: "text", text: "(empty)" });
        out.push({ role: "assistant", content });
        break;
      }
      case "tool": {
        const hasImages = m.content.some((part) => part.type === "image");
        const blank = !hasImages && !contentText(m.content).trim();
        const content: string | WireContent[] = blank
          ? "(empty)"
          : hasImages && !m.isError
            ? m.content.map((part) =>
                part.type === "text"
                  ? { type: "text", text: part.text.trim() ? part.text : "(empty)" }
                  : {
                      type: "image",
                      source: { type: "base64", media_type: part.mimeType, data: part.data },
                    },
              )
            : hasImages
              ? m.content
                  .map((part, index) =>
                    part.type === "text"
                      ? part.text
                      : `[Image at content block ${index + 1} attached below]`,
                  )
                  .join("\n")
              : contentText(m.content);
        if (m.isError)
          m.content.forEach((part, index) => {
            if (part.type !== "image") return;
            errorImages.push(
              {
                type: "text",
                text: `Image from tool ${m.name} (${wireId(m.callId)}), content block ${index + 1}:`,
              },
              {
                type: "image",
                source: { type: "base64", media_type: part.mimeType, data: part.data },
              },
            );
          });
        const block: WireBlock = {
          type: "tool_result",
          tool_use_id: wireId(m.callId),
          content,
          ...(m.isError && { is_error: true }),
        };
        const last = out.at(-1);
        if (last?.role === "user" && last.content.every((b) => b.type === "tool_result")) {
          last.content.push(block);
          map.push(out.length - 1);
        } else {
          map.push(out.length);
          out.push({ role: "user", content: [block] });
        }
        break;
      }
    }
  }
  flushErrorImages();
  const system: WireSystem | undefined = systemText?.trim()
    ? [{ type: "text", text: systemText }]
    : undefined;
  if (opts.cache) {
    // long 档请求一小时保留;不带 ttl 就是供应商缺省的五分钟。
    const mark = <T extends object>(b: T): T & CacheControl => ({
      ...b,
      cache_control: { type: "ephemeral", ...(opts.cacheRetention === "long" && { ttl: "1h" }) },
    });
    const markLast = (msg: { content: WireBlock[] } | undefined) => {
      const last = msg?.content.at(-1);
      // 思考块不能挂断点;末块是思考块的情况只会出现在打断后,跳过即可。
      if (msg && last && last.type !== "thinking" && last.type !== "redacted_thinking") {
        msg.content[msg.content.length - 1] = mark(last);
      }
    };
    if (system?.[0]) system[0] = mark(system[0]);
    // 编辑点断点:第一条改过的消息之前那条挂断点,编辑点之前的前缀稳定命中,只有之后重算。
    if (editBoundary >= 0 && editBoundary < out.length - 1) markLast(out[editBoundary]);
    markLast(out.at(-1));
  }
  return { system, messages: out, map };
}

/** adaptive:4.7+ 与 5 系,effort 直传;budget:4.6 及更早,按级别给 budget_tokens。 */
export type ThinkingMode = "adaptive" | "budget";

const BUDGETS: Record<Exclude<EffortLevel, "off">, number> = {
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 32000,
  max: 32000,
};

/** 强度 → 请求字段。缺省不传;off 发 disabled(不可关的模型会 400,由用户配置 effortLevels 排除 off)。 */
export function anthropicEffortParams(
  level: EffortLevel | undefined,
  mode: ThinkingMode,
  maxTokens: number,
): Record<string, unknown> {
  if (level === undefined) return {};
  if (level === "off") return { thinking: { type: "disabled" } };
  if (mode === "budget") {
    // budget_tokens 须 ≥ 1024 且 < max_tokens。
    const budget = Math.max(1024, Math.min(BUDGETS[level], maxTokens - 1));
    return { thinking: { type: "enabled", budget_tokens: budget } };
  }
  return { thinking: { type: "adaptive" }, output_config: { effort: level } };
}

export type AnthropicOptions = {
  /** false:模型不收图片,每次请求把图片换成占位文字;缺省照发。 */
  imageInput?: boolean;
  baseUrl?: string;
  apiKey: string;
  /** 配置里的名字:据此认出自己给的调用 id。不写入线路正文。 */
  providerName?: string;
  model: string;
  maxTokens?: number;
  retry?: RetryOptions;
  thinkingMode?: ThinkingMode;
  effortLevels?: EffortLevel[];
  extraBody?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  /** 提示缓存断点(缺省开):系统提示词与最后一条消息各挂一个。 */
  promptCache?: boolean;
  /** 断点的保留档位,缺省 short;long 给每个断点加 ttl: 1h。 */
  cacheRetention?: "short" | "long";
  /** 流停滞判定毫秒数;0 = 不限。缺省 90 秒。 */
  stallTimeoutMs?: number;
};

export function anthropic(opts: AnthropicOptions): Provider {
  const baseUrl = (opts.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  const maxTokens = opts.maxTokens ?? 8192;
  const cache = opts.promptCache ?? true;
  const headers = {
    "content-type": "application/json",
    ...(opts.apiKey && { "x-api-key": opts.apiKey }),
    "anthropic-version": "2023-06-01",
    ...opts.extraHeaders,
  };
  const messagesOf = (input: PreparedInput) =>
    opts.imageInput === false ? withoutImages(input.messages) : input.messages;
  const wire = (input: PreparedInput, tools: ToolDef[], w: WireOptions = {}) => {
    if (input.native) throw new Error("Anthropic cannot replay a native Responses window.");
    const body = toAnthropicWire(messagesOf(input), {
      model: opts.model,
      ...(opts.providerName && { provider: opts.providerName }),
      cache: w.purpose === "summary" ? false : cache,
      ...(opts.cacheRetention && { cacheRetention: opts.cacheRetention }),
    });
    const outputTokens = w.maxTokens ?? maxTokens;
    const request: Record<string, unknown> = {
      model: opts.model,
      max_tokens: outputTokens,
      ...(body.system && { system: body.system }),
      messages: body.messages,
      ...(w.purpose !== "summary" &&
        tools.length > 0 && {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
        }),
      stream: true,
      ...opts.extraBody,
      ...(w.maxTokens !== undefined && { max_tokens: w.maxTokens }),
    };
    if (w.effort) {
      // 按最终输出额度换算 budget,防止 extraBody 覆盖显式选择。
      const effort = anthropicEffortParams(
        clampEffort(w.effort, opts.effortLevels),
        opts.thinkingMode ?? "adaptive",
        request.max_tokens as number,
      );
      if (effort.output_config) {
        effort.output_config = {
          ...(request.output_config as Record<string, unknown>),
          ...(effort.output_config as Record<string, unknown>),
        };
      }
      Object.assign(request, effort);
    }
    if (w.purpose === "summary") {
      const thinking = request.thinking as { type?: string; budget_tokens?: number } | undefined;
      if (
        thinking?.type === "enabled" &&
        (thinking.budget_tokens ?? 0) >= Number(request.max_tokens)
      )
        throw new Error(
          "Summary output limit must exceed the thinking budget (minimum 1024 tokens). Increase the output limit or choose a compatible thinking setting.",
        );
      request.model = opts.model;
      request.messages = body.messages;
      if (body.system) request.system = body.system;
      else delete request.system;
      request.stream = true;
      for (const key of [
        "tools",
        "tool_choice",
        "mcp_servers",
        "container",
        "context_management",
        "cache_control",
        "prompt_cache_key",
        "prompt_cache_retention",
        "prompt_cache_options",
      ])
        delete request[key];
    }
    return request;
  };
  const mode = opts.thinkingMode ?? "adaptive";
  return {
    model: opts.model,
    fields: ANTHROPIC_FIELDS,
    wire,
    wireMap: (input) => {
      if (input.native) throw new Error("Anthropic cannot replay a native Responses window.");
      return toAnthropicWire(messagesOf(input), { model: opts.model }).map;
    },
    listModels: (signal) => fetchModelIds(`${baseUrl}/v1/models`, headers, signal),
    async complete(
      input: PreparedInput,
      tools: ToolDef[],
      {
        onStream,
        signal,
        onRetry,
        onRaw,
        onRequest,
        record,
        effort,
        maxTokens,
        purpose,
        maxRetries,
        superseded,
        rewrite,
        onResponse,
      } = {},
    ) {
      const body = requestBody(
        wire(input, tools, {
          ...(purpose && { purpose }),
          ...(effort && { effort }),
          ...(maxTokens !== undefined && { maxTokens }),
        }),
      );

      return withRetry(
        () =>
          withStreamAttempt(onStream, signal, async (emit) => {
            const acc = newAnthropicAcc();
            const stream = postEvents(`${baseUrl}/v1/messages`, {
              headers,
              body,
              signal,
              record,
              onRequest,
              onRaw,
              stallTimeoutMs: opts.stallTimeoutMs,
              rewrite,
              onResponse,
              complete: () => acc.stopped === true,
            });
            let turn: AssistantTurn;
            try {
              for await (const ev of stream.events) {
                feedAnthropicEvent(acc, ev as AnthropicEvent, emit);
              }
              if (acc.error) {
                // HTTP 200 之后流内报错(如 overloaded_error):整次重来。
                throw new ProviderError(`provider stream error: ${acc.error}`, {
                  retryable: /overloaded|api_error|rate_limit|timeout/i.test(acc.error),
                  body: acc.error,
                });
              }
              turn = finishAnthropicAcc(acc, Boolean(signal?.aborted), opts.model, { mode });
            } catch (err) {
              if (signal?.aborted) turn = finishAnthropicAcc(acc, true, opts.model, { mode });
              else throw streamError(err, anthropicUsage(acc), headers);
            } finally {
              await stream.saved();
            }
            if (turn.stopReason !== "aborted") {
              for (const [index, slot] of acc.blocks) {
                emit?.({
                  type: "tool/end",
                  index,
                  id: slot.id,
                  name: slot.name,
                  input: slot.argsJson,
                });
              }
            }
            // 录制和最后一次展示回调都可能取消;交付前再判定,正常完成不重复解析。
            if (signal?.aborted && turn.stopReason !== "aborted")
              turn = finishAnthropicAcc(acc, true, opts.model, { mode });
            return turn;
          }),
        mergeRetry(opts.retry, { signal, onRetry, maxRetries, superseded }),
      );
    },
  };
}
