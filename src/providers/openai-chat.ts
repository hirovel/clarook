// Chat Completions 协议的序列化与响应解析;内核只依赖 Provider 契约。
import type { StopReason, ToolCall, Usage } from "../events.js";
import { imageDataUrl } from "../images.js";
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
import { CHAT_CALL_ID, madeBy, wireCallId } from "./call-id.js";
import { ProviderError } from "./errors.js";
import { fetchModelIds, postEvents, requestBody } from "./http.js";
import { mergeRetry, type RetryOptions, withRetry } from "./retry.js";
import { streamError } from "./sse.js";
import { withStreamAttempt } from "./stream.js";

// ---------- OpenAI-compatible 适配器(先接一家,DeepSeek 走此协议) ----------

/** 同一协议下的方言差异只体现在强度参数上。 */
export const OPENAI_DIALECTS = [
  "openai",
  "deepseek",
  "openrouter",
  "qwen",
  "zai",
  "together",
  "string-thinking",
  "enable-thinking",
  "baseten",
  "chat-template",
] as const;
export type OpenAIDialect = (typeof OPENAI_DIALECTS)[number];

/** 对话模板参数的一项:常量原样发;$var 按本次请求的强度填,omitWhenOff 让 off 时不发这一项。 */
export type ChatTemplateArg =
  | string
  | number
  | boolean
  | null
  | { $var: "thinking.enabled" | "thinking.effort"; omitWhenOff?: boolean };
export type ChatTemplateArgs = Record<string, ChatTemplateArg>;

/** 没设强度时只留常量;off 没有级别可写,thinking.effort 不发(照 pi)。一项都不剩就整个字段不发。 */
function chatTemplateParams(
  field: string,
  level: EffortLevel | undefined,
  args: ChatTemplateArgs = {},
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(args)) {
    if (value === null || typeof value !== "object") values[name] = value;
    else if (level === undefined || (level === "off" && value.omitWhenOff)) continue;
    else if (value.$var === "thinking.enabled") values[name] = level !== "off";
    else if (level !== "off") values[name] = level;
  }
  return Object.keys(values).length ? { [field]: values } : {};
}

/**
 * 强度 → 请求字段。未设(undefined)一律不发,由服务端决定。
 * openai:reasoning_effort 逐字直传,off 发 none。
 * deepseek:thinking 开关 + reasoning_effort 三档(low/high/max),medium 与 xhigh 按官方定义映射为 high。
 * openrouter:reasoning.effort 逐字直传,off 发 none。
 * qwen(vLLM、SGLang 的 Qwen 对话模板):chat_template_kwargs 里的 enable_thinking 开关,不分级别;
 * preserve_thinking 让模板保留历史轮次的推理。
 * zai:thinking.type 开关,不分级别;clear_thinking: false 让服务端保留历史轮次的推理。
 * together:reasoning.enabled 开关,不分级别。pi 只在 supportsReasoningEffort 时另发 reasoning_effort,
 * 而它对 Together 的地址与目录一律是 false,所以这里不发。
 * string-thinking:顶层 thinking 直传级别,off 发 none。
 * enable-thinking:顶层 enable_thinking 开关,不分级别;即 pi 的 qwen(Clarook 的 qwen 是 pi 的 qwen-chat-template)。
 * pi 对它在 supportsReasoningEffort 时另发按模型映射的 reasoning_effort;Clarook 没有逐模型的这项信息,不发。
 * chat-template:chat_template_kwargs 的内容由配置 chatTemplateArgs 给,可引用本次强度。
 * baseten:同样的内容写在 chat_template_args;模型声明了级别时另发 reasoning_effort,off 发 none。
 * pi 按 models.dev 有没有列出强度档决定发不发,effortLevels 就是同一份数据。
 * openrouter 起的字段与取值照 pi 的 thinkingFormat(packages/ai/src/api/openai-completions.ts:803-886)。
 */
export function openaiEffortParams(
  level: EffortLevel | undefined,
  dialect: OpenAIDialect,
  template?: ChatTemplateArgs,
  levels?: readonly EffortLevel[],
): Record<string, unknown> {
  if (dialect === "chat-template")
    return chatTemplateParams("chat_template_kwargs", level, template);
  if (dialect === "baseten")
    return {
      ...chatTemplateParams("chat_template_args", level, template),
      ...(levels?.length && openaiEffortParams(level, "openai")),
    };
  if (level === undefined) return {};
  const on = level !== "off";
  switch (dialect) {
    case "deepseek": {
      if (!on) return { thinking: { type: "disabled" } };
      const mapped = level === "medium" || level === "xhigh" ? "high" : level;
      return { thinking: { type: "enabled" }, reasoning_effort: mapped };
    }
    case "openrouter":
      return { reasoning: { effort: on ? level : "none" } };
    case "qwen":
      return { chat_template_kwargs: { enable_thinking: on, preserve_thinking: true } };
    case "zai":
      return { thinking: on ? { type: "enabled", clear_thinking: false } : { type: "disabled" } };
    case "together":
      return { reasoning: { enabled: on } };
    case "string-thinking":
      return { thinking: on ? level : "none" };
    case "enable-thinking":
      return { enable_thinking: on };
    case "openai":
      return { reasoning_effort: on ? level : "none" };
  }
}

/** OpenAI 兼容协议流式 chunk 的最小类型。只声明用到的字段,未声明的一律不读。 */
export type SseChunk = {
  id?: string;
  model?: string;
  system_fingerprint?: string | null;
  choices?: {
    delta?: {
      content?: string | null;
      refusal?: string | null;
      reasoning_content?: string | null;
      /** OpenRouter、Ollama、新版 vLLM 用这两个字段名。 */
      reasoning?: string | null;
      reasoning_text?: string | null;
      tool_calls?: {
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }[];
    };
    finish_reason?: string | null;
  }[];
  /** 流中途失败时一些服务器(vLLM 等)发一个只带 error 的块,随后照常发 [DONE]。 */
  error?: unknown;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    /** DeepSeek 的缓存命中字段。 */
    prompt_cache_hit_tokens?: number;
    /** OpenAI 的缓存命中字段。 */
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  } | null;
};

/** SSE 流的累积状态。做成纯数据 + 纯函数,流解析不碰网络即可测试。 */
export type StreamAcc = {
  text: string;
  reasoning: string;
  toolCalls: { id: string; name: string; argsJson: string }[];
  /** 线路上的 index → 它现在指的是 toolCalls 里第几个;调用按到达顺序排,不拿 index 当下标。 */
  toolSlots: Map<number, number>;
  finishReason?: string;
  /** 读到了 [DONE]:流是正常收完的,不是半截断开。 */
  done?: boolean;
  /** 流里出现过 error 块:这次回答不完整,不能按正常结束处理。 */
  error?: string;
  usage?: Usage;
  /** 不解释的响应元数据。 */
  extras: Record<string, unknown>;
};

export function newAcc(): StreamAcc {
  return { text: "", reasoning: "", toolCalls: [], toolSlots: new Map(), extras: {} };
}

/** 推理字段的常见写法;取第一个非空的,同时发两个同样内容的端点不会重复。 */
const REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;

type ToolDelta = NonNullable<
  NonNullable<NonNullable<SseChunk["choices"]>[number]["delta"]>["tool_calls"]
>[number];

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * 这一块属于第几个调用。
 * - 不带 index(有些中转站整段一次发完):按 id 认,没见过的 id 是新调用;不带 id 的续写最后一个。
 *   id 相同而名字不同,或前一个的参数已经完整又来了参数:是另一个调用(有的中转站给每个调用同一个 id)。
 * - index 已有调用,来的块换了 id 又带名字:是另一个调用(Ollama 给每个并行调用都写 index 0),
 *   之后这个 index 指它。只换 id 不带名字的仍是同一个(旧版 vLLM 每一块都换随机 id)。
 */
function toolSlot(acc: StreamAcc, tc: ToolDelta): number {
  const byId = () => {
    const seen = tc.id ? acc.toolCalls.map((call) => call.id).lastIndexOf(tc.id) : -1;
    const call = acc.toolCalls[seen];
    const name = tc.function?.name;
    const another =
      call && name && (call.name !== name || (tc.function?.arguments && isJson(call.argsJson)));
    return !call || another ? acc.toolCalls.length : seen;
  };
  if (typeof tc.index !== "number") return tc.id ? byId() : Math.max(0, acc.toolCalls.length - 1);
  const slot = acc.toolSlots.get(tc.index);
  if (slot === undefined) {
    acc.toolSlots.set(tc.index, acc.toolCalls.length);
    return acc.toolCalls.length;
  }
  const occupant = acc.toolCalls[slot];
  if (!tc.id || !tc.function?.name || !occupant?.id || occupant.id === tc.id) return slot;
  const other = byId();
  acc.toolSlots.set(tc.index, other);
  return other;
}

/**
 * 喂入一个已解析的 SSE chunk(data: 后面的 JSON 对象)。返回本 chunk 的文本增量。
 * reasoningField 是配置的推理字段名,先读它,再按常见写法找。
 */
export function feedChunk(
  acc: StreamAcc,
  chunk: SseChunk,
  onStream?: CompleteOptions["onStream"],
  reasoningField?: string,
): string {
  const choice = chunk.choices?.[0];
  let delta = "";
  // 元数据每个 chunk 都带,记一次即可;finish_reason 原文另存,内核归一后的 stopReason 是另一回事。
  if (chunk.id && acc.extras.id === undefined) acc.extras.id = chunk.id;
  if (chunk.model && acc.extras.model === undefined) acc.extras.model = chunk.model;
  if (chunk.system_fingerprint && acc.extras.system_fingerprint === undefined)
    acc.extras.system_fingerprint = chunk.system_fingerprint;
  if (choice?.finish_reason) acc.extras.finish_reason = choice.finish_reason;
  if (chunk.error !== undefined && chunk.error !== null && acc.error === undefined) {
    const detail = (chunk.error as { message?: unknown }).message;
    acc.error = typeof detail === "string" ? detail : JSON.stringify(chunk.error);
  }
  delta = (choice?.delta?.content ?? "") + (choice?.delta?.refusal ?? "");
  acc.text += delta;
  if (delta) onStream?.({ type: "text/delta", delta });
  const fields = choice?.delta as Record<string, unknown> | undefined;
  const thinking = [reasoningField, ...REASONING_FIELDS]
    .map((field) => (field ? fields?.[field] : undefined))
    .find((value): value is string => typeof value === "string" && value.length > 0);
  if (thinking) {
    acc.reasoning += thinking;
    onStream?.({ type: "reasoning/delta", delta: thinking });
  }
  for (const tc of choice?.delta?.tool_calls ?? []) {
    const index = toolSlot(acc, tc);
    const existing = acc.toolCalls[index];
    acc.toolCalls[index] ??= { id: "", name: "", argsJson: "" };
    const slot = acc.toolCalls[index] as StreamAcc["toolCalls"][number];
    const previousId = slot.id;
    const previousName = slot.name;
    if (tc.id) slot.id = tc.id;
    // 名字一般一次给全;有的服务器每一块都重发整个名字,重发的不接上去。
    const name = tc.function?.name ?? "";
    if (name !== slot.name) slot.name += name;
    const input = tc.function?.arguments ?? "";
    slot.argsJson += input;
    if (!existing) onStream?.({ type: "tool/start", index, id: slot.id, name: slot.name });
    if (input || (existing && (slot.id !== previousId || slot.name !== previousName))) {
      onStream?.({ type: "tool/delta", index, id: slot.id, name: slot.name, delta: input });
    }
  }
  if (choice?.finish_reason) acc.finishReason = choice.finish_reason.toLowerCase();
  if (chunk.usage) acc.usage = chatCompletionUsage(chunk.usage);
  return delta;
}

/** Chat Completions 的 usage 字段映射;流式回答与分类请求共用。 */
export function chatCompletionUsage(u: NonNullable<SseChunk["usage"]>): Usage {
  // prompt_tokens 含缓存命中部分,直接作为"占用窗口的输入";缓存命中单列供展示。
  // 附加计数来自线路,类型没有保证:只收非负的有限数,别的当作没报(字符串会在累加时被拼接)。
  const count = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const cacheRead = count(u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens);
  const reasoning = count(u.completion_tokens_details?.reasoning_tokens);
  // 主计数同一口径:不是非负有限数的记 0,不让字符串或负数进累计。
  return {
    inputTokens: count(u.prompt_tokens) ?? 0,
    outputTokens: count(u.completion_tokens) ?? 0,
    ...(cacheRead !== undefined && { cacheReadTokens: cacheRead }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

/** 有调用的参数是半截 JSON。没有参数的调用不算。 */
function cutArguments(acc: StreamAcc): boolean {
  return acc.toolCalls.some((tc) => tc.argsJson.trim() && !isJson(tc.argsJson));
}

export function finishAcc(acc: StreamAcc, aborted: boolean): AssistantTurn {
  if (!aborted) {
    // 流里带了 error 块:前面给过结束理由、后面照常发 [DONE],这也是一次失败的回答(官方 SDK 读到这种块就抛错)。
    // 还没开始工具调用时整次重来。
    if (acc.error !== undefined)
      throw new ProviderError(`provider stream reported an error: ${acc.error.slice(0, 300)}`, {
        retryable: acc.toolCalls.length === 0,
        body: acc.error,
      });
    // 推断结束理由只在调用参数完整时成立:参数是半截 JSON 说明流在中途断了,[DONE] 是中转站补的。
    if (!acc.finishReason && (!acc.done || cutArguments(acc))) {
      // 没有 [DONE] 也没有结束理由:半截断开。不生成完整助手消息;整次重来,半截输出作废。
      throw new ProviderError("stream ended without finish_reason", { retryable: true });
    }
    // 有的本地服务器与代理从不发 finish_reason;收到 [DONE] 就按有无工具调用推断(照 pi)。
    acc.finishReason ??= acc.toolCalls.length > 0 ? "tool_calls" : "stop";
    // 说要调用工具却没有给出调用,也没有文字:调用在路上丢了。当成正常完成会以空回答结束这一轮。
    if (acc.finishReason === "tool_calls" && acc.toolCalls.length === 0 && !acc.text.trim())
      throw new ProviderError(
        "provider stream ended with finish_reason=tool_calls but no tool call",
        {
          retryable: true,
          body: acc.finishReason,
        },
      );
    if (!["stop", "length", "tool_calls"].includes(acc.finishReason)) {
      // 完整参数不代表调用获准执行;异常或未知结束理由必须留在错误路径。
      // error 是服务端的临时故障,还没有开始工具调用时可以整次重来;开始了就不重试。
      throw new ProviderError(`provider stream ended with finish_reason=${acc.finishReason}`, {
        retryable: acc.finishReason === "error" && acc.toolCalls.length === 0,
        body: acc.finishReason,
      });
    }
  }
  const toolCalls: ToolCall[] = acc.toolCalls.map((tc) => ({
    id: tc.id,
    name: tc.name,
    // 参数 JSON 解析失败不在这里报错:原样透传,让工具层校验并回喂模型。
    args: parseToolArgs(tc.argsJson),
  }));
  // length:调用保留在 turn 里 —— 循环需要逐个补错误应答,但绝不执行。
  const stopReason: StopReason = aborted
    ? "aborted"
    : acc.finishReason === "length"
      ? "length"
      : toolCalls.length > 0
        ? "tool"
        : "end";
  return {
    text: acc.text,
    toolCalls: aborted ? [] : toolCalls,
    stopReason,
    ...(acc.usage && { usage: acc.usage }),
    // reasoning_content 是模型下一轮真正读回去的全文,不是摘要。
    ...(acc.reasoning && { reasoning: acc.reasoning, reasoningKind: "full" as const }),
    ...(Object.keys(acc.extras).length > 0 && { extras: acc.extras }),
  };
}

export const OPENAI_COMPAT_FIELDS: FieldTable = {
  protocol: "openai(chat completions)",
  sends: [
    "model · stream: true · stream_options.include_usage: true",
    "messages[].role / content (from the projection)",
    "messages[].reasoning_content: sent on every assistant message when reasoningField is set, taken from the event's reasoning; an empty string when there is none or another model produced it",
    "messages[].tool_calls[{id, type: function, function{name, arguments}}]",
    "tool_call_id + content on role: tool messages",
    "tool_calls[].id / tool_call_id: an id from another model over 40 characters is replaced with a stable short one",
    "tools[{type: function, function{name, description, parameters}}]",
    "reasoning_effort (openai dialect; off → none) / thinking{type} + reasoning_effort (deepseek dialect) / reasoning.effort (openrouter; off → none) / chat_template_kwargs{enable_thinking, preserve_thinking} (qwen) / thinking{type, clear_thinking} (zai) / reasoning.enabled (together) / thinking: level (string-thinking; off → none) / enable_thinking (enable-thinking) / chat_template_kwargs from chatTemplateArgs (chat-template) / chat_template_args from chatTemplateArgs, plus reasoning_effort when effortLevels is known (baseten); when effort is not set, only constant chatTemplateArgs are sent",
    "max_completion_tokens (openai dialect) / max_tokens (other dialects): sent only when maxTokens is set",
    "prompt_cache_retention: 24h: sent only when cacheRetention is long, except to endpoints known to reject it",
    "extraBody passes through for ordinary requests; explicit effort and maxTokens take priority",
    "summary requests fix model/messages/stream, omit tool registration and explicit cache policies; output format settings remain",
  ],
  reads: [
    "choices[0].delta.content / refusal → text",
    "the first non-empty of reasoningField, reasoning_content, reasoning, reasoning_text in choices[0].delta → reasoning (full text, editable)",
    "choices[0].delta.tool_calls[{index, id, function{name, arguments}}] → toolCalls",
    "choices[0].finish_reason → stopReason (length → cut off; error before any tool call started, or tool_calls with no call and no text → retryable; other abnormal or unknown values → ProviderError; missing when [DONE] arrives → inferred from whether there are tool calls)",
    "usage.prompt_tokens / completion_tokens → inputTokens / outputTokens",
    "usage.prompt_cache_hit_tokens or prompt_tokens_details.cached_tokens → cacheReadTokens",
    "usage.completion_tokens_details.reasoning_tokens → reasoningTokens",
    "id · model · system_fingerprint · raw finish_reason → extras (stored as is, not interpreted)",
  ],
  ignores: [
    "logprobs, created",
    "GPT returns no reasoning content on this protocol, only the reasoning_tokens count; use the openai-responses protocol to see reasoning summaries",
  ],
};

/**
 * 内部消息 → OpenAI wire。reasoningField 给了(如 DeepSeek 的 reasoning_content)就在每条
 * assistant 消息上带出推理内容 —— 该家带工具的多轮要求每条都有,缺失即 400。
 */
function messageToWire(
  m: Exclude<Message, { role: "tool" }>,
  callId: (id: string) => string,
  reasoningField?: string,
  model?: string,
): Record<string, unknown> {
  switch (m.role) {
    case "system":
      return { role: "system", content: m.content };
    case "user":
      return {
        role: "user",
        content: m.images?.length
          ? [
              ...(m.content ? [{ type: "text", text: m.content }] : []),
              ...m.images.map((image) => ({
                type: "image_url",
                image_url: { url: imageDataUrl(image) },
              })),
            ]
          : m.content,
      };
    case "assistant":
      return {
        role: "assistant",
        // 回答还没出字就被打断:正文与调用都没有的消息,有的供应商拒收(照 pi 的说明)。
        content: m.content || m.toolCalls.length > 0 ? m.content : "(empty)",
        // 别的模型产生的推理不回传:新模型会把它当成回答的一部分(照 pi);字段照发空串。
        ...(reasoningField && {
          [reasoningField]: m.model === undefined || m.model === model ? (m.reasoning ?? "") : "",
        }),
        ...(m.toolCalls.length > 0 && {
          tool_calls: m.toolCalls.map((tc) => ({
            id: callId(tc.id),
            type: "function",
            function: { name: tc.name, arguments: requestBody(tc.args ?? {}) },
          })),
        }),
      };
  }
}

/** 连续工具应答必须完整送出,图片才可另起wire user;map与实际序列同源。 */
export function toWire(
  messages: Message[],
  reasoningField?: string,
  model?: string,
  provider?: string,
): { messages: Record<string, unknown>[]; map: number[] } {
  const out: Record<string, unknown>[] = [];
  const map: number[] = [];
  let attachments: Record<string, unknown>[] = [];
  const flush = () => {
    if (attachments.length) out.push({ role: "user", content: attachments });
    attachments = [];
  };
  // 工具结果跟在发起它的助手消息后面,与那条消息用同一判断。
  let own = false;
  const wireId = (id: string) => wireCallId(id, CHAT_CALL_ID, own);
  for (const m of messages) {
    if (m.role === "assistant") own = madeBy(m, model, provider);
    if (m.role !== "tool") {
      flush();
      map.push(out.length);
      out.push(messageToWire(m, wireId, reasoningField, model));
      continue;
    }
    map.push(out.length);
    const hasImages = m.content.some((block) => block.type === "image");
    const text = hasImages
      ? m.content
          .map((block, index) =>
            block.type === "text"
              ? block.text
              : `[Image at content block ${index + 1} attached below]`,
          )
          .join("\n")
      : contentText(m.content);
    out.push({
      role: "tool",
      tool_call_id: wireId(m.callId),
      content: text.trim() ? text : "(no tool output)",
    });
    m.content.forEach((block, index) => {
      if (block.type !== "image") return;
      attachments.push(
        {
          type: "text",
          text: `Image from tool ${m.name} (${wireId(m.callId)}), content block ${index + 1}:`,
        },
        { type: "image_url", image_url: { url: imageDataUrl(block) } },
      );
    });
  }
  flush();
  return { messages: out, map };
}

export type OpenAICompatOptions = {
  /** false:模型不收图片,每次请求把图片换成占位文字;缺省照发。 */
  imageInput?: boolean;
  baseUrl: string;
  apiKey: string;
  /** 配置里的名字:据此认出自己给的调用 id。不写入线路正文。 */
  providerName?: string;
  model: string;
  reasoningField?: string;
  retry?: RetryOptions;
  dialect?: OpenAIDialect;
  /** baseten 与 chat-template 方言的对话模板参数。 */
  chatTemplateArgs?: ChatTemplateArgs;
  /** 该模型支持的强度级别;请求了不支持的就向下回退。 */
  effortLevels?: EffortLevel[];
  /** 逐字合并进请求正文的字段(透传):API 新参数不必等代码。 */
  extraBody?: Record<string, unknown>;
  /** 附加请求头(如 beta 头)。 */
  extraHeaders?: Record<string, string>;
  /** 流停滞判定:连续这么久没有字节就断开重试;0 = 不限。缺省 90 秒。 */
  stallTimeoutMs?: number;
  /** 输出 token 上限;缺省不传,用服务端默认。openai 方言发 max_completion_tokens,其余发 max_tokens。 */
  maxTokens?: number;
  /** 提示缓存保留档位,缺省 short;long 发 prompt_cache_retention: "24h",已知不接受该字段的端点除外。 */
  cacheRetention?: "short" | "long";
};

/** 这些端点不接受 prompt_cache_retention,long 档也不发。 */
const NO_LONG_RETENTION_HOSTS = [
  "api.together.ai",
  "api.together.xyz",
  "api.cloudflare.com",
  "gateway.ai.cloudflare.com",
  "integrate.api.nvidia.com",
  "api.ant-ling.com",
];

export function openaiCompat(opts: OpenAICompatOptions): Provider {
  const baseUrl = opts.baseUrl.replace(/\/$/, "");
  const dialect = opts.dialect ?? "openai";
  const longRetention =
    opts.cacheRetention === "long" && !NO_LONG_RETENTION_HOSTS.some((h) => baseUrl.includes(h));
  const headers = {
    "content-type": "application/json",
    ...(opts.apiKey && { authorization: `Bearer ${opts.apiKey}` }),
    ...opts.extraHeaders,
  };
  const messagesOf = (input: PreparedInput) =>
    opts.imageInput === false ? withoutImages(input.messages) : input.messages;
  const wire = (input: PreparedInput, tools: ToolDef[], w: WireOptions = {}) => {
    if (input.native) throw new Error("Chat Completions cannot replay a native Responses window.");
    // 官方这个Chat专用模型始终先搜索,无法在同模型内履行无工具摘要合同。
    if (w.purpose === "summary" && opts.model === "gpt-5-search-api")
      throw new Error(
        "This Chat model always searches and cannot provide a tool-free summary. Select a general-purpose model or use Responses.",
      );
    const { messages } = toWire(
      messagesOf(input),
      opts.reasoningField,
      opts.model,
      opts.providerName,
    );
    const body: Record<string, unknown> = {
      model: opts.model,
      messages,
      ...(w.purpose !== "summary" &&
        tools.length > 0 && {
          tools: tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
        }),
      stream: true,
      stream_options: { include_usage: true },
      ...(opts.maxTokens !== undefined &&
        (dialect === "openai"
          ? { max_completion_tokens: opts.maxTokens }
          : { max_tokens: opts.maxTokens })),
      // 排在 extraBody 之前:配置里明写的保留策略优先。
      ...(longRetention && { prompt_cache_retention: "24h" }),
      ...opts.extraBody,
      ...openaiEffortParams(
        w.effort && clampEffort(w.effort, opts.effortLevels),
        dialect,
        opts.chatTemplateArgs,
        opts.effortLevels,
      ),
    };
    if (w.maxTokens !== undefined) {
      // 每次调用的显式额度优先;只发当前方言的一个字段,不影响下一次请求。
      delete body.max_tokens;
      delete body.max_completion_tokens;
      body[dialect === "openai" ? "max_completion_tokens" : "max_tokens"] = w.maxTokens;
    }
    if (w.purpose === "summary") {
      body.model = opts.model;
      body.messages = messages;
      body.stream = true;
      body.stream_options = { include_usage: true };
      for (const key of [
        "tools",
        "tool_choice",
        "functions",
        "function_call",
        "web_search_options",
        "parallel_tool_calls",
        "cache_control",
        "prompt_cache_key",
        "prompt_cache_retention",
        "prompt_cache_options",
      ])
        delete body[key];
    }
    return body;
  };
  return {
    model: opts.model,
    fields: OPENAI_COMPAT_FIELDS,
    wire,
    wireMap: (input) => {
      if (input.native)
        throw new Error("Chat Completions cannot replay a native Responses window.");
      return toWire(messagesOf(input), opts.reasoningField, opts.model, opts.providerName).map;
    },
    listModels: (signal) => fetchModelIds(`${baseUrl}/models`, headers, signal),
    async complete(
      input,
      tools,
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
            const acc = newAcc();
            const stream = postEvents(`${baseUrl}/chat/completions`, {
              headers,
              body,
              signal,
              record,
              onRequest,
              onRaw,
              stallTimeoutMs: opts.stallTimeoutMs,
              rewrite,
              onResponse,
              // 结束理由之后只剩用量与 [DONE]。用量没到就不记,不编造。停在输出上限的调用本来就是半截。
              complete: () =>
                acc.finishReason === "length" ||
                (acc.finishReason !== undefined && !cutArguments(acc)),
            });
            let turn: AssistantTurn;
            try {
              for await (const chunk of stream.events) {
                feedChunk(acc, chunk as SseChunk, emit, opts.reasoningField);
              }
              acc.done = stream.done();
              turn = finishAcc(acc, Boolean(signal?.aborted));
            } catch (err) {
              // 打断:已流出的部分作为 aborted turn 返回,由循环记入日志,不丢真相。
              if (signal?.aborted) turn = finishAcc(acc, true);
              else throw streamError(err, acc.usage, headers);
            } finally {
              await stream.saved();
            }
            if (turn.stopReason !== "aborted") {
              for (const [index, slot] of acc.toolCalls.entries()) {
                if (slot)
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
            if (signal?.aborted && turn.stopReason !== "aborted") turn = finishAcc(acc, true);
            return turn;
          }),
        mergeRetry(opts.retry, { signal, onRetry, maxRetries, superseded }),
      );
    },
  };
}
