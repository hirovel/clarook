// OpenAI Responses API 适配器:GPT 系推理内容只在这条协议上可见(摘要),推理正文加密随 opaque 回传。
// 与 chat completions 的差异全部封在这里:消息是 input 项列表、工具定义扁平、system 走 instructions、
// 推理是独立的 reasoning 项(summary 给人看,encrypted_content 必须原样回传且只在同模型族有效)。
// 无状态模式(store: false):服务端不存对话,每次请求都发全部历史,与"事件数组即真相"一致。
import { createHash } from "node:crypto";
import type { StopReason, ToolCall, Usage } from "../events.js";
import { imageDataUrl } from "../images.js";
import type { Message } from "../messages.js";
import { withoutImages } from "../messages.js";
import {
  type AssistantTurn,
  type CompactOptions,
  type CompleteOptions,
  clampEffort,
  type EffortLevel,
  type FieldTable,
  type NativeWindow,
  type PreparedInput,
  type Provider,
  type ToolDef,
  type WireOptions,
} from "../provider.js";
import { contentText } from "../tool-result.js";
import { parseToolArgs } from "../tools.js";
import { madeBy, RESPONSES_CALL_ID, wireCallId } from "./call-id.js";
import { ProviderError } from "./errors.js";
import {
  bodyText,
  fetchModelIds,
  linkedAbort,
  recordedFetch,
  reportResponse,
  requestBody,
  responseError,
  rewrittenRequest,
} from "./http.js";
import { ResponsesChannel } from "./responses-channel.js";
import { mergeRetry, type RetryOptions, withRetry } from "./retry.js";
import { streamError } from "./sse.js";
import { streamTurn } from "./stream.js";

/** 回传的推理项。id 与 encrypted_content 都原样带回;summary 只是给人看的。 */
type ReasoningItem = {
  id: string;
  summary: { type: "summary_text"; text: string }[];
  encrypted_content?: string;
};

/** 存进 assistant/message.opaque 的形态。带模型名:推理项只在同模型族内有效。 */
type OpenAIReasoningOpaque = {
  kind: "openai-reasoning";
  model: string;
  items: ReasoningItem[];
};

function isOpenAIReasoningOpaque(x: unknown): x is OpenAIReasoningOpaque {
  return (
    typeof x === "object" &&
    x !== null &&
    (x as { kind?: unknown }).kind === "openai-reasoning" &&
    Array.isArray((x as { items?: unknown }).items)
  );
}

type OutputItem = {
  type: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  summary?: { type: string; text: string }[];
  encrypted_content?: string;
  content?: { type: string; text?: string; refusal?: string }[];
};

export type ResponsesUsage = {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
};

/** 普通回答、独立压缩与 Decisions 回执共用字段映射;压缩用量不表示新窗口大小。 */
export function responseUsage(u: ResponsesUsage | undefined): Usage | undefined {
  if (!u) return undefined;
  const cached = u.input_tokens_details?.cached_tokens;
  const written = u.input_tokens_details?.cache_write_tokens;
  const reasoning = u.output_tokens_details?.reasoning_tokens;
  return {
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    ...(cached !== undefined && { cacheReadTokens: cached }),
    ...(written !== undefined && { cacheWriteTokens: written }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

/** 流式事件的最小类型,只声明用到的字段。 */
export type ResponsesEvent = {
  type: string;
  output_index?: number;
  content_index?: number;
  delta?: string;
  text?: string;
  refusal?: string;
  item?: OutputItem;
  response?: {
    id?: string;
    model?: string;
    status?: string;
    output?: OutputItem[];
    incomplete_details?: { reason?: string };
    error?: { message?: string; code?: string };
    usage?: ResponsesUsage;
  };
  error?: { message?: string; code?: string };
  message?: string;
};

type Item = {
  type: string;
  id: string;
  text: string[];
  callId: string;
  name: string;
  argsJson: string;
  summary: string;
  encrypted?: string;
};

export type ResponsesAcc = {
  items: Map<number, Item>;
  status?: string;
  incompleteReason?: string;
  usage?: Usage;
  error?: string;
  /** 不解释的响应元数据:id、服务模型、status、incomplete_details。 */
  extras: Record<string, unknown>;
};

export function newResponsesAcc(): ResponsesAcc {
  return { items: new Map(), extras: {} };
}

function itemAt(
  acc: ResponsesAcc,
  index: number,
  item: string | OutputItem = "",
  onStream?: CompleteOptions["onStream"],
): Item {
  const type = typeof item === "string" ? item : item.type;
  let it = acc.items.get(index);
  const toolStarted = type === "function_call" && it?.type !== "function_call";
  if (!it) {
    it = { type, id: "", text: [], callId: "", name: "", argsJson: "", summary: "" };
    acc.items.set(index, it);
  }
  const previousId = it.callId || it.id;
  const previousName = it.name;
  if (type && !it.type) it.type = type;
  if (typeof item !== "string") {
    if (item.id) it.id = item.id;
    if (item.call_id) it.callId = item.call_id;
    if (item.name) it.name = item.name;
  }
  if (toolStarted) onStream?.({ type: "tool/start", index, id: it.callId || it.id, name: it.name });
  else if (
    it.type === "function_call" &&
    (previousId !== (it.callId || it.id) || previousName !== it.name)
  ) {
    onStream?.({ type: "tool/delta", index, id: it.callId || it.id, name: it.name, delta: "" });
  }
  return it;
}

function setTextPart(it: Item, index: number, text: string): string {
  const before = it.text[index] ?? "";
  it.text[index] = text;
  // 完成快照只补尚未显示的后缀,同一部件的正文不能再次推送。
  return text.startsWith(before) ? text.slice(before.length) : "";
}

function finishItem(
  acc: ResponsesAcc,
  index: number,
  item: OutputItem,
  onStream?: CompleteOptions["onStream"],
): string {
  // 完成项以服务器给的为准:参数全文、加密推理、摘要段落与可见正文。
  const it = itemAt(acc, index, item, onStream);
  if (typeof item.arguments === "string") it.argsJson = item.arguments;
  if (item.encrypted_content) it.encrypted = item.encrypted_content;
  if (item.summary) {
    const summary = item.summary.map((s) => s.text).join("\n\n");
    const delta = summary.startsWith(it.summary) ? summary.slice(it.summary.length) : "";
    emitSummary(acc, index, it, delta, onStream);
    it.summary = summary;
  }
  if (item.type !== "message" || !item.content) return "";
  const delta = item.content
    .map((part, partIndex) =>
      setTextPart(
        it,
        partIndex,
        part.type === "output_text"
          ? (part.text ?? "")
          : part.type === "refusal"
            ? (part.refusal ?? "")
            : "",
      ),
    )
    .join("");
  it.text.length = item.content.length;
  if (delta) onStream?.({ type: "text/delta", delta });
  return delta;
}

/** 只传新摘要片段;不在每个参数片段上排序并重建全部思考全文。 */
function emitSummary(
  acc: ResponsesAcc,
  index: number,
  it: Item,
  delta: string,
  onStream: CompleteOptions["onStream"],
): void {
  if (!delta || !onStream) return;
  const separator =
    !it.summary &&
    [...acc.items].some(
      ([i, other]) => i !== index && other.type === "reasoning" && Boolean(other.summary),
    )
      ? "\n\n"
      : "";
  onStream({ type: "reasoning/delta", delta: separator + delta });
}

/** 喂入一个已解析的事件,返回本事件的文本增量;可同步观察临时生成。 */
export function feedResponsesEvent(
  acc: ResponsesAcc,
  ev: ResponsesEvent,
  onStream?: CompleteOptions["onStream"],
): string {
  const idx = ev.output_index ?? 0;
  switch (ev.type) {
    case "response.output_item.added":
      itemAt(acc, idx, ev.item ?? "", onStream);
      return "";
    case "response.output_text.delta":
    case "response.refusal.delta": {
      const it = itemAt(acc, idx, "message");
      const part = ev.content_index ?? 0;
      const delta = ev.delta ?? "";
      it.text[part] = (it.text[part] ?? "") + delta;
      if (delta) onStream?.({ type: "text/delta", delta });
      return delta;
    }
    case "response.output_text.done":
    case "response.refusal.done": {
      const it = itemAt(acc, idx, "message");
      const delta = setTextPart(it, ev.content_index ?? 0, ev.refusal ?? ev.text ?? "");
      if (delta) onStream?.({ type: "text/delta", delta });
      return delta;
    }
    case "response.reasoning_summary_text.delta": {
      const it = itemAt(acc, idx, "reasoning");
      const delta = ev.delta ?? "";
      emitSummary(acc, idx, it, delta, onStream);
      it.summary += delta;
      return "";
    }
    case "response.function_call_arguments.delta": {
      const it = itemAt(acc, idx, "function_call", onStream);
      const delta = ev.delta ?? "";
      it.argsJson += delta;
      if (delta)
        onStream?.({
          type: "tool/delta",
          index: idx,
          id: it.callId || it.id,
          name: it.name,
          delta,
        });
      return "";
    }
    case "response.output_item.done":
      return ev.item ? finishItem(acc, idx, ev.item, onStream) : "";
    case "response.completed":
    case "response.incomplete":
    case "response.failed": {
      const r = ev.response;
      acc.status = r?.status ?? ev.type.replace("response.", "");
      if (r?.id) acc.extras.id = r.id;
      if (r?.model) acc.extras.model = r.model;
      acc.extras.status = acc.status;
      if (r?.incomplete_details) acc.extras.incomplete_details = r.incomplete_details;
      if (r?.incomplete_details?.reason) acc.incompleteReason = r.incomplete_details.reason;
      if (r?.error?.message) acc.error = `${r.error.code ?? "error"}: ${r.error.message}`;
      // 终止事件不等于成功。缺少错误说明的 failed,以及非输出长度导致的 incomplete,
      // 都不能把此前的工具调用交给循环执行。
      else if (ev.type === "response.failed" || acc.status === "failed")
        acc.error = `${r?.error?.code ?? "response failed"}: no error details provided`;
      else if (
        (ev.type === "response.incomplete" || acc.status === "incomplete") &&
        acc.incompleteReason !== "max_output_tokens"
      )
        acc.error = `response incomplete: ${acc.incompleteReason ?? "no reason provided"}`;
      const usage = responseUsage(r?.usage);
      if (usage) acc.usage = usage;
      return r?.output?.map((item, index) => finishItem(acc, index, item, onStream)).join("") ?? "";
    }
    case "error":
      acc.error = `${ev.error?.code ?? "error"}: ${ev.error?.message || ev.message || "no error details provided"}`;
      return "";
    default:
      return "";
  }
}

/** 已累积的推理摘要(给人看的那份)。 */
function summaryText(acc: ResponsesAcc): string {
  return [...acc.items.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, it]) => it.type === "reasoning")
    .map(([, it]) => it.summary)
    .filter(Boolean)
    .join("\n\n");
}

export function finishResponsesAcc(acc: ResponsesAcc, aborted: boolean, model = ""): AssistantTurn {
  const ordered = [...acc.items.entries()].sort(([a], [b]) => a - b).map(([, it]) => it);
  const text = ordered
    .filter((it) => it.type === "message")
    .map((it) => it.text.join(""))
    .join("");
  const toolCalls: ToolCall[] = ordered
    .filter((it) => it.type === "function_call")
    .map((it) => ({ id: it.callId || it.id, name: it.name, args: parseToolArgs(it.argsJson) }));
  const items: ReasoningItem[] = ordered
    .filter((it) => it.type === "reasoning" && (it.encrypted || it.id))
    .map((it) => ({
      id: it.id,
      summary: it.summary ? [{ type: "summary_text" as const, text: it.summary }] : [],
      ...(it.encrypted && { encrypted_content: it.encrypted }),
    }));
  const stopReason: StopReason = aborted
    ? "aborted"
    : acc.incompleteReason === "max_output_tokens"
      ? "length"
      : toolCalls.length > 0
        ? "tool"
        : "end";
  const reasoning = summaryText(acc);
  return {
    text,
    toolCalls: aborted ? [] : toolCalls,
    stopReason,
    ...(acc.usage && { usage: acc.usage }),
    // 摘要只是给人看的;模型下一轮读的是 encrypted_content,客户端不可读、不可改。
    ...(reasoning && { reasoning, reasoningKind: "summary" as const }),
    // 打断的响应没有完整的推理项,不回传。
    ...(!aborted &&
      items.length > 0 && {
        opaque: { kind: "openai-reasoning", model, items } satisfies OpenAIReasoningOpaque,
      }),
    ...(Object.keys(acc.extras).length > 0 && { extras: acc.extras }),
  };
}

type InputItem =
  | { type: "message"; role: "user" | "assistant"; content: unknown }
  | { type: "reasoning"; id: string; summary: unknown[]; encrypted_content?: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | {
      type: "function_call_output";
      call_id: string;
      output:
        | string
        | (
            | { type: "input_text"; text: string }
            | { type: "input_image"; image_url: string; detail: "auto" }
          )[];
    };

/**
 * 内部消息 → Responses 的 input 项。system 抽到 instructions;assistant 拆成 推理项 → 文本项 → 调用项;
 * 工具结果是 function_call_output。推理项只回传同模型族产生的(按模型名前缀 gpt-5 一类判定)。
 */
export function toResponsesInput(
  messages: Message[],
  opts: { model?: string; provider?: string } = {},
): { instructions: string | undefined; input: InputItem[]; map: number[] } {
  let instructions: string | undefined;
  const input: InputItem[] = [];
  /** 投影下标 → input 项下标(助手消息指向它产出的第一项);system 为 -1(抽到 instructions)。 */
  const map: number[] = [];
  // 模型族 = 名字里的主版本:gpt-5.5 与 gpt-5.6 同族,gpt-6 不同族。
  const family = (m: string) => m.match(/^[a-z]+-?\d+/i)?.[0].toLowerCase() ?? m;
  // 工具结果跟在发起它的助手消息后面,与那条消息用同一判断。
  let own = false;
  const wireId = (id: string) => wireCallId(id, RESPONSES_CALL_ID, own);
  for (const m of messages) {
    if (m.role === "assistant") own = madeBy(m, opts.model, opts.provider);
    if (m.role === "system") map.push(-1);
    else map.push(input.length);
    switch (m.role) {
      case "system":
        instructions = instructions ? `${instructions}\n\n${m.content}` : m.content;
        break;
      case "user":
        input.push({
          type: "message",
          role: "user",
          content: m.images?.length
            ? [
                ...(m.content ? [{ type: "input_text", text: m.content }] : []),
                ...m.images.map((image) => ({
                  type: "input_image",
                  image_url: `data:${image.mimeType};base64,${image.data}`,
                  detail: "auto",
                })),
              ]
            : m.content || "(empty)",
        });
        break;
      case "assistant": {
        if (
          isOpenAIReasoningOpaque(m.opaque) &&
          (!opts.model || family(m.opaque.model) === family(opts.model))
        ) {
          for (const it of m.opaque.items) input.push({ type: "reasoning", ...it });
        }
        if (m.content) {
          input.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: m.content }],
          });
        }
        for (const tc of m.toolCalls) {
          input.push({
            type: "function_call",
            call_id: wireId(tc.id),
            name: tc.name,
            arguments: requestBody(tc.args ?? {}),
          });
        }
        break;
      }
      case "tool":
        input.push({
          type: "function_call_output",
          call_id: wireId(m.callId),
          output: m.content.some((block) => block.type === "image")
            ? m.content.map((block) =>
                block.type === "text"
                  ? { type: "input_text" as const, text: block.text || "(empty)" }
                  : {
                      type: "input_image" as const,
                      image_url: imageDataUrl(block),
                      detail: "auto" as const,
                    },
              )
            : contentText(m.content) || "(empty)",
        });
        break;
    }
  }
  return { instructions, input, map };
}

type ReasoningSummary = "auto" | "concise" | "detailed";

export type OpenAIResponsesOptions = {
  /** false:模型不收图片,每次请求把图片换成占位文字;缺省照发。 */
  imageInput?: boolean;
  baseUrl?: string;
  /** 配置里的名字:绑定原生窗口,认出自己给的调用 id。不写入线路正文。 */
  providerName?: string;
  apiKey: string;
  model: string;
  maxTokens?: number;
  retry?: RetryOptions;
  effortLevels?: EffortLevel[];
  /** 要不要推理摘要;缺省 auto(能给就给)。 */
  reasoningSummary?: ReasoningSummary | "none";
  extraBody?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  stallTimeoutMs?: number;
  /** 提示缓存保留档位,缺省 short;long 发 prompt_cache_retention: "24h"。 */
  cacheRetention?: "short" | "long";
  /**
   * sse:每次请求一条 HTTP 连接(缺省)。websocket:复用一条 WebSocket 连接,每次仍发完整输入。
   * websocket-cached:在同一条连接上用 previous_response_id 续接,只发新增的输入项。
   * auto:同 websocket-cached,握手或首个事件之前失败时改走 sse 并保持。
   */
  transport?: ResponsesTransport;
  /** WebSocket 握手超时毫秒数,缺省 15000;0 = 不限。 */
  websocketConnectTimeoutMs?: number;
};

type ResponsesTransport = "sse" | "websocket" | "websocket-cached" | "auto";

export const OPENAI_RESPONSES_FIELDS: FieldTable = {
  protocol: "openai-responses",
  sends: [
    "model · stream: true · store: false (stateless: every request sends the full history; the server keeps nothing)",
    "prompt_cache_retention: 24h: sent only when cacheRetention is long",
    "instructions: system messages from the projection",
    "input[]: message{role: user, content} / message{role: assistant, content[{type: output_text, text}]}",
    "input[]: reasoning{id, summary, encrypted_content} (from the event's opaque data, sent back only within the same model family, placed before that turn's text and calls)",
    "input[]: function_call{call_id, name, arguments} / function_call_output{call_id, output}; a call_id from another model over 64 characters is replaced with a stable short one",
    "tools[{type: function, name, description, parameters}] (flat, no nested function object)",
    "reasoning{effort, summary}: effort level (off → none) and summary setting; by default only summary is sent",
    "max_output_tokens: sent only when maxTokens is set",
    "extraBody passes through for ordinary requests; explicit effort and maxTokens take priority",
    "summary requests fix model/input/instructions/stream/store, omit tools, remote context and explicit cache policies; output format settings remain",
    "native windows: replay complete output before the new tail; validate exact provider/endpoint/model source and fix model/input/instructions/stream/store without remote history",
    "POST /responses/compact: model/input only; current system remains separate for ordinary response instructions",
  ],
  reads: [
    "response.output_item.added / done: item.type = message | function_call | reasoning; on done the full item wins",
    "response.output_text.delta / done, response.refusal.delta / done → text (merged by content_index)",
    "message.content[]: output_text.text / refusal.refusal; the completed response.output snapshot fills in missing text",
    "response.reasoning_summary_text.delta → reasoning (summary, not editable)",
    "response.function_call_arguments.delta → tool arguments JSON",
    "encrypted_content + id of reasoning items → opaque (sent back as is)",
    "response.completed / incomplete / failed: usage.input_tokens / output_tokens / input_tokens_details.cached_tokens / output_tokens_details.reasoning_tokens; incomplete_details.reason = max_output_tokens → cut off",
    "error → in-stream error",
    "response.id · response.model · status · incomplete_details → extras (stored as is, not interpreted)",
    "response.compaction: complete output including retained items and unknown fields; usage includes cache reads/writes and reasoning",
  ],
  ignores: [
    "response.created / in_progress, content_part events, annotations, built-in tool items such as web_search",
    "reasoning text comes back only encrypted and the client cannot read it; summary is a separate summary the model writes",
  ],
};

export function openaiResponses(opts: OpenAIResponsesOptions): Provider {
  const baseUrl = (opts.baseUrl ?? "https://api.openai.com/v1").replace(/\/+$/, "");
  const headers = {
    "content-type": "application/json",
    ...(opts.apiKey && { authorization: `Bearer ${opts.apiKey}` }),
    ...opts.extraHeaders,
  };
  const summary = opts.reasoningSummary ?? "auto";
  const source: Omit<NativeWindow, "output"> = {
    protocol: "openai-responses",
    provider: opts.providerName ?? "openai-responses",
    endpoint: createHash("sha256").update(baseUrl).digest("hex"),
    model: opts.model,
  };
  const prepare = (input: PreparedInput) => {
    const native = input.native;
    if (
      native &&
      (native.protocol !== source.protocol ||
        native.provider !== source.provider ||
        native.endpoint !== source.endpoint ||
        native.model !== source.model)
    )
      throw new ProviderError(
        "Native context belongs to a different provider, endpoint or model.",
        {
          retryable: false,
        },
      );
    const body = toResponsesInput(
      opts.imageInput === false ? withoutImages(input.messages) : input.messages,
      { model: opts.model, ...(opts.providerName && { provider: opts.providerName }) },
    );
    return native
      ? {
          instructions: body.instructions,
          input: [...native.output, ...body.input],
          map: body.map.map((index) => (index < 0 ? index : index + native.output.length)),
        }
      : body;
  };
  /** 回答再投影成的输入项,与下一次请求里的那一段相同。 */
  const turnItems = ({ text, toolCalls, opaque }: AssistantTurn) =>
    toResponsesInput(
      [
        {
          role: "assistant",
          content: text,
          toolCalls,
          model: opts.model,
          ...(opts.providerName && { provider: opts.providerName }),
          ...(opaque !== undefined && { opaque }),
        },
      ],
      { model: opts.model, ...(opts.providerName && { provider: opts.providerName }) },
    ).input;
  const compactWire = (input: PreparedInput) => ({
    model: opts.model,
    input: prepare(input).input,
  });
  const wire = (input: PreparedInput, tools: ToolDef[], w: WireOptions = {}) => {
    const body = prepare(input);
    const level = w.effort && clampEffort(w.effort, opts.effortLevels);
    const reasoning: Record<string, unknown> = {};
    if (summary !== "none") reasoning.summary = summary;
    const request: Record<string, unknown> = {
      model: opts.model,
      ...(body.instructions && { instructions: body.instructions }),
      input: body.input,
      ...(w.purpose !== "summary" &&
        tools.length > 0 && {
          tools: tools.map((t) => ({
            type: "function",
            name: t.name,
            description: t.description,
            parameters: t.parameters,
          })),
        }),
      stream: true,
      store: false,
      ...(Object.keys(reasoning).length > 0 && { reasoning }),
      ...(opts.maxTokens !== undefined && { max_output_tokens: opts.maxTokens }),
      // 排在 extraBody 之前:配置里明写的保留策略优先。
      ...(opts.cacheRetention === "long" && { prompt_cache_retention: "24h" }),
      ...opts.extraBody,
      ...(w.maxTokens !== undefined && { max_output_tokens: w.maxTokens }),
    };
    if (level) {
      request.reasoning = {
        ...(request.reasoning as Record<string, unknown>),
        effort: level === "off" ? "none" : level,
      };
    }
    if (w.purpose === "summary" || input.native) {
      request.model = opts.model;
      request.input = body.input;
      if (body.instructions) request.instructions = body.instructions;
      else delete request.instructions;
      request.stream = true;
      request.store = false;
      for (const key of [
        "previous_response_id",
        "conversation",
        "prompt",
        "context_management",
        "background",
      ])
        delete request[key];
    }
    if (w.purpose === "summary") {
      for (const key of [
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "max_tool_calls",
        "cache_control",
        "prompt_cache_key",
        "prompt_cache_retention",
        "prompt_cache_options",
      ])
        delete request[key];
    }
    return request;
  };
  const transport = opts.transport ?? "sse";
  const channel =
    transport === "sse"
      ? undefined
      : new ResponsesChannel(
          `${baseUrl}/responses`,
          transport,
          opts.websocketConnectTimeoutMs ?? 15_000,
        );
  return {
    model: opts.model,
    nativeSource: Object.freeze(source),
    fields: OPENAI_RESPONSES_FIELDS,
    ...(opts.imageInput === false && { imageInput: false }),
    wire,
    compactWire,
    wireMap: (input) => prepare(input).map,
    listModels: (signal) => fetchModelIds(`${baseUrl}/models`, headers, signal),
    async compact(
      input,
      { signal, onRetry, onRequest, record, rewrite, onResponse }: CompactOptions = {},
    ) {
      const original = requestBody(compactWire(input));
      return withRetry(
        async () => {
          const ac = linkedAbort(signal);
          const stall = {
            ...(opts.stallTimeoutMs !== undefined && { stallTimeoutMs: opts.stallTimeoutMs }),
            onStall: () => ac.abort(),
          };
          let saved: Promise<void> | undefined;
          try {
            const url = `${baseUrl}/responses/compact`;
            const sent = await rewrittenRequest(url, headers, original, rewrite, ac.signal);
            onRequest?.(sent.body);
            const captured = await recordedFetch(
              url,
              { method: "POST", headers: sent.headers, body: sent.body, signal: ac.signal },
              record,
              stall,
            );
            reportResponse(url, captured.response, onResponse);
            saved = captured.saved;
            const res = captured.response;
            const text = await bodyText(res, stall);
            if (!res.ok) throw responseError(res, text);
            let result: { output?: unknown; usage?: ResponsesUsage } & Record<string, unknown>;
            try {
              result = JSON.parse(text);
            } catch {
              throw new ProviderError("Invalid compact response: expected JSON.", {
                status: res.status,
                body: text,
                retryable: false,
              });
            }
            const usage = responseUsage(result?.usage);
            const output = result?.output;
            if (
              !Array.isArray(output) ||
              output.length === 0 ||
              !output.every((item) => item && typeof item === "object" && !Array.isArray(item)) ||
              !output.some(
                (item) =>
                  item.type === "compaction" &&
                  typeof item.encrypted_content === "string" &&
                  item.encrypted_content.length > 0,
              )
            )
              throw new ProviderError(
                "Invalid compact response: expected a complete native window.",
                {
                  status: res.status,
                  body: text,
                  retryable: false,
                  ...(usage && { usage }),
                },
              );
            const { output: _output, usage: _usage, ...extras } = result;
            return { window: { ...source, output }, ...(usage && { usage }), extras };
          } catch (err) {
            throw streamError(err, undefined, headers);
          } finally {
            await saved;
          }
        },
        mergeRetry(opts.retry, { signal, onRetry }),
      );
    },
    async complete(input, tools, options = {}) {
      const request = {
        url: `${baseUrl}/responses`,
        headers,
        body: requestBody(wire(input, tools, options)),
        retry: opts.retry,
        stallTimeoutMs: opts.stallTimeoutMs,
      };
      // 摘要与带原生窗口的请求不是会话的下一步,不参与续接。
      const chained = !options.purpose && !input.native;
      return streamTurn(request, options, (post, emit) => {
        const acc = newResponsesAcc();
        const overHttp = () => post(() => acc.status !== undefined);
        const viaSocket = channel?.open(
          { ...request, chained },
          options,
          overHttp,
          () => acc.items.size === 0,
        );
        return {
          stream: viaSocket ?? overHttp(),
          feed: (event) => feedResponsesEvent(acc, event as ResponsesEvent, emit),
          finish(aborted) {
            if (!aborted && acc.error) {
              throw new ProviderError(`provider stream error: ${acc.error}`, {
                retryable: /rate_limit|server_error|overloaded/i.test(acc.error),
              });
            }
            if (!aborted && !acc.status) {
              throw new ProviderError("stream ended without response.completed", {
                retryable: true,
              });
            }
            return finishResponsesAcc(acc, aborted, opts.model);
          },
          usage: () => acc.usage,
          calls: () =>
            [...acc.items].flatMap(([index, it]) =>
              it.type === "function_call"
                ? [{ index, id: it.callId || it.id, name: it.name, input: it.argsJson }]
                : [],
            ),
          // 这次回答按同一投影函数转成输入项:下一次请求以它为前缀时才续接。
          delivered: (turn) =>
            viaSocket?.remember(
              acc.extras.id,
              turn.stopReason === "aborted" || turn.stopReason === "length"
                ? undefined
                : () => turnItems(turn),
            ),
        };
      });
    },
  };
}
