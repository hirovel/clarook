import {
  CHECKPOINT_PROMPTS,
  type CompactionAcceptance,
  DEFAULT_RECENT_TOKENS,
  MODEL_SUMMARY_REFERENCE,
  SUMMARY_TEMPLATES,
  type SummaryTemplateId,
  summaryPrompt,
} from "./compaction-presets.js";
import { contextTokens, estimateInput, estimateTokens, messageTokens } from "./context.js";
import type { AgentEvent, Usage } from "./events.js";
import { history } from "./history.js";
import { imageTokens } from "./images.js";
import {
  type Composition,
  compactionState,
  composeContext,
  deriveMessages,
  isProjected,
  type Message,
  omittedEvents,
  serializeMessages,
} from "./messages.js";
import type { AssistantTurn, Provider } from "./provider.js";
import { contentBlocks, contentText } from "./tool-result.js";

// ---------- 保留策略槽:决定压缩时尾部保留多少原文 ----------

/**
 * 返回切点下标:events[切点..] 原文保留,切点之前可被摘要覆盖。
 * 槽的公约(不是策略自由度):切点不落在工具调用对中间 —— 由 legalizeCut 统一执行。
 */
export type PreservationPolicy = (events: readonly AgentEvent[], window: number) => number;

/** 尾部保留固定 token 预算(默认)。 */
export function keepRecentTokens(budget = DEFAULT_RECENT_TOKENS): PreservationPolicy {
  return (events) => preserveTail(events, composeContext(events), budget);
}

/** 尾部保留窗口比例。 */
export function keepRatio(ratio = 0.3): PreservationPolicy {
  return (events) => {
    const current = composeContext(events);
    const total = current.messages.reduce((n, message) => n + messageTokens(message), 0);
    return preserveTail(events, current, total * ratio);
  };
}

/** 预算只数当前模型可见内容;投影来源把切点映回原事件,历史本身不改。 */
function preserveTail(events: readonly AgentEvent[], current: Composition, budget: number): number {
  let acc = 0;
  for (let i = current.messages.length - 1; i >= 0; i--) {
    const message = current.messages[i];
    const source = current.provenance[i]?.event;
    if (!message || source === undefined) continue;
    const position = contextPosition(events, source);
    if (position <= 0) continue;
    acc += messageTokens(message);
    if (acc > budget) return legalizeCut(events, position + 1);
  }
  return 1;
}

/** 合成消息按其内容的位置切分,不能用后来追加记录的位置。 */
export function contextPosition(events: readonly AgentEvent[], source: number): number {
  const event = events[source];
  return event?.type === "compaction"
    ? (event.coversFrom ?? 1)
    : event?.type === "tool/unresolved"
      ? event.callEvent
      : source;
}

/**
 * 切点合法化:保留区里第一条模型可见的事件必须是 user/assistant 消息,不能是工具结果(否则拆散调用对)。
 * 只给人的事件(request/retry/decision 等)不投影,落在切点上无妨;保留区为空(切到末尾)也合法。
 */
export function legalizeCut(events: readonly AgentEvent[], cut: number): number {
  let c = Math.min(cut, events.length);
  const route = history(events);
  // 只定位一次尾部首条消息;不能每退一步都复制、扫描整个剩余历史。
  let first: AgentEvent | undefined;
  for (const [index, e] of route.entries()) {
    if (index >= c && isProjected(e, events)) {
      first = e;
      break;
    }
  }
  if (
    !first ||
    first.type === "user/message" ||
    first.type === "custom/message" ||
    first.type === "task/report" ||
    first.type === "user/shell" ||
    first.type === "context/branch" ||
    first.type === "assistant/message"
  )
    return c;
  const before = c;
  c = 1;
  for (const [index, e] of route.entries(true)) {
    if (index >= before) continue;
    if (
      e?.type === "user/message" ||
      e?.type === "custom/message" ||
      e?.type === "task/report" ||
      e?.type === "context/branch" ||
      e?.type === "assistant/message" ||
      (e?.type === "user/shell" && !e.excludeFromContext)
    ) {
      c = index;
      break;
    }
  }
  return c;
}

/** 保留的最近历史之前没有还能整理的内容:策略返回空时用它说明原因。 */
export function nothingBeforeKept(
  events: readonly AgentEvent[],
  window: number,
  preservation: PreservationPolicy = keepCheckpointTokens(),
): boolean {
  const cut = legalizeCut(events, preservation(events, window));
  const covered = Math.max(1, compactionState(events).coversUpTo);
  for (const [index, event] of history(events).entries())
    if (
      index >= covered &&
      index < cut &&
      event.type !== "compaction" &&
      isProjected(event, events)
    )
      return false;
  return true;
}

// ---------- 压缩策略槽:内核管 WHEN,策略管 HOW ----------

export type CompactionPayload = Omit<Extract<AgentEvent, { type: "compaction" }>, "type" | "at">;

// ---------- 摘要末尾的日志指针:生成与剥离共用同一组常量,格式不能分叉 ----------

const POINTER_HEAD = "[Original history for this summary: lines 1-";
const POINTER_TAIL =
  ", one JSON event per line. To recover an exact detail the summary lost, search it, for example: LC_ALL=C grep -n -o -E '.{0,200}TERM.{0,200}' FILE]";
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// 行号与路径可变,其余逐字匹配;前导换行一并去掉,避免留下空段。
const POINTER_PATTERN = new RegExp(
  `\\n*${escapeRegExp(POINTER_HEAD)}\\d+ of [^\\n]*?${escapeRegExp(POINTER_TAIL)}`,
  "g",
);

/**
 * 指针行:事件下标 i 是日志第 i+1 行,coversUpTo 不含,所以被覆盖的事件是第 1..coversUpTo 行。
 * 路径写正斜杠,Windows 上 Git Bash 的 grep 也能直接用。
 */
export function logPointerLine(journal: string, coversUpTo: number): string {
  return `${POINTER_HEAD}${coversUpTo} of ${journal.replace(/\\/g, "/")}${POINTER_TAIL}`;
}

/** 去掉摘要里任何一处指针行;上一份摘要回到摘要模型前、模型照抄时都经过这里。 */
export function stripLogPointer(summary: string): string {
  const stripped = summary.replace(POINTER_PATTERN, "");
  return stripped === summary ? summary : stripped.trim();
}

/** 扩展与SDK入口共用产物不变量;错误策略留给各自宿主,不放进事实投影。 */
export function validateCompactionPayload(
  events: readonly AgentEvent[],
  value: CompactionPayload,
): void {
  const length = events.length;
  if (!value || (value.strategy !== undefined && typeof value.strategy !== "string"))
    throw new Error("Replacement compaction must contain valid metadata");
  if (value.summary !== undefined && (typeof value.summary !== "string" || !value.summary.trim()))
    throw new Error("Replacement summary must contain text");
  if (value.summary && value.native)
    throw new Error("Replacement compaction cannot contain both summary and native window");
  if (!value.summary && !value.native && !value.cleared?.length)
    throw new Error("Replacement compaction has no context change");
  for (const bound of [value.coversFrom, value.coversUpTo])
    if (bound !== undefined && (!Number.isInteger(bound) || bound < 1 || bound > length))
      throw new Error("Replacement compaction coverage is outside its input history");
  if ((value.summary || value.native) && value.coversUpTo === undefined)
    throw new Error("Replacement compaction requires a coverage boundary");
  if ((value.coversFrom ?? 1) > (value.coversUpTo ?? length))
    throw new Error("Replacement compaction coverage is reversed");
  if (
    value.native &&
    (value.native.protocol !== "openai-responses" ||
      typeof value.native.provider !== "string" ||
      typeof value.native.endpoint !== "string" ||
      typeof value.native.model !== "string" ||
      !Array.isArray(value.native.output) ||
      value.native.output.some((item) => !item || typeof item !== "object" || Array.isArray(item)))
  )
    throw new Error("Replacement native window is incomplete");
  if (value.cleared?.some((index) => !Number.isInteger(index) || index < 0 || index >= length))
    throw new Error("Replacement compaction clears an unknown event");
  if (value.cleared?.some((index) => events[index]?.type !== "tool/result"))
    throw new Error("Replacement compaction can clear only tool results");
}

export type CompactionInput = {
  events: readonly AgentEvent[];
  window: number;
  /** 压缩后希望降到的估算 token 数。 */
  targetTokens: number;
  provider?: Provider;
  preservation?: PreservationPolicy;
  /** 手动压缩时用户附加的指示。 */
  instructions?: string;
  signal?: AbortSignal;
};

/** 返回 null = 本策略认为无事可做或未取得足够进展。 */
export type CompactionStrategy = ((input: CompactionInput) => Promise<CompactionPayload | null>) & {
  readonly native?: true;
  readonly usesModel?: false;
};

/** 原生窗口是完整替换,不再套文字保留预算或摘要收益门。 */
export function nativeCompact(): CompactionStrategy {
  const strategy: CompactionStrategy = async ({ events, provider, signal, instructions }) => {
    if (!provider?.compact)
      throw new Error("This provider has no standalone native compaction support.");
    if (instructions?.trim())
      throw new Error("Native compaction does not accept text-summary instructions.");
    const current = composeContext(events);
    const startedAt = Date.now();
    signal?.throwIfAborted();
    const result = await provider.compact(
      { messages: current.messages, ...(current.native && { native: current.native }) },
      { ...(signal && { signal }) },
    );
    signal?.throwIfAborted();
    return {
      native: result.window,
      coversFrom: 1,
      coversUpTo: events.length,
      tokensBefore: contextTokens(events),
      ...(result.usage && { usage: result.usage }),
      latencyMs: Date.now() - startedAt,
      strategy: "nativeCompact",
    };
  };
  return Object.assign(strategy, { native: true as const });
}

function requireTextHistory(events: readonly AgentEvent[]): void {
  if (compactionState(events).native)
    throw new Error(
      "Text summaries cannot replace a native window. Use native compaction or start a session from before the native checkpoint.",
    );
}

/** 估算一份日志(可叠加未落盘的压缩载荷)投影后的 token 量。 */
export function estimateAfter(
  events: readonly AgentEvent[],
  payload?: CompactionPayload | null,
): number {
  const view = payload
    ? [...events, { type: "compaction", at: "", ...payload } as AgentEvent]
    : events;
  return estimateInput(deriveMessages(view));
}

// ---------- 策略一:清除旧工具结果(请求内容有损,本地原文保留,零 LLM 调用) ----------

/**
 * 把保留窗之外的旧工具结果换成占位文本。清除量不足 clearAtLeast 时不动手 ——
 * 每次清除都会使缓存前缀失效一次,必须批量摊销这笔一次性成本。
 */
export function clearToolResults(
  opts: { keepRecent?: number; clearAtLeast?: number } = {},
): CompactionStrategy {
  const { keepRecent = 3, clearAtLeast = 2000 } = opts;
  const strategy: CompactionStrategy = async ({ events }) => {
    const state = compactionState(events);
    const current = composeContext(events);
    const candidates: { idx: number; tokens: number }[] = [];
    for (const [i, message] of current.messages.entries()) {
      const source = current.provenance[i]?.event;
      if (source === undefined || events[source]?.type !== "tool/result") continue;
      if (state.cleared.has(source)) continue;
      candidates.push({ idx: source, tokens: messageTokens(message) });
    }
    const toClear = candidates.slice(0, Math.max(0, candidates.length - keepRecent));
    const saved = toClear.reduce((n, c) => n + c.tokens, 0);
    if (saved < clearAtLeast) return null;
    return {
      cleared: toClear.map((c) => c.idx),
      strategy: `clearToolResults(keepRecent=${keepRecent}, clearAtLeast=${clearAtLeast})`,
    };
  };
  return Object.assign(strategy, { usesModel: false as const });
}

// ---------- 策略二:LLM 滚动摘要(有损,默认策略) ----------

function finishedSummary(turn: AssistantTurn): string {
  if (turn.stopReason !== "end")
    throw new Error(`Summary did not finish (${turn.stopReason}); original context retained.`);
  if (turn.toolCalls.length) throw new Error("Summary attempted to call a tool");
  return turn.text;
}

export function llmSummarize(
  opts: {
    prompt?: string;
    callStyle?: "replay" | "standalone";
    /** 独立调用时可换便宜摘要模型;缺省用主 provider。 */
    provider?: Provider;
    /** 只用于本次摘要请求;0 沿用 provider 配置,未设置时用内置摘要额度。 */
    maxTokens?: number;
    /** reduced 保留 10% 收益门;smaller 与 reduced 都要求整体上下文变小。 */
    acceptance?: CompactionAcceptance;
    /** 仅追加原文件调用参数路径;不是执行成功清单。 */
    appendCallPaths?: boolean;
  } = {},
): CompactionStrategy {
  // 具名普通策略沿用自身默认，产品切换默认组合不应改变 SDK 的调用额度。
  const {
    prompt = summaryPrompt("checkpoint"),
    callStyle = "replay",
    acceptance = "complete",
    maxTokens = MODEL_SUMMARY_REFERENCE.values.compactionMaxTokens,
    appendCallPaths = MODEL_SUMMARY_REFERENCE.values.compactionAppendCallPaths,
  } = opts;
  return async (input) => {
    requireTextHistory(input.events);
    const provider = opts.provider ?? input.provider;
    if (!provider) return null;
    const { events } = input;
    const state = compactionState(events);
    // 保留预算与新会话的参考组合一致;短历史无覆盖范围时在请求前跳过。
    const preservation = input.preservation ?? keepRecentTokens();
    const cut = legalizeCut(events, preservation(events, input.window));

    let firstUser = -1;
    for (const [index, event] of history(events).entries()) {
      if (
        event.type === "user/message" ||
        event.type === "task/report" ||
        (event.type === "user/shell" && !event.excludeFromContext)
      ) {
        firstUser = index;
        break;
      }
    }
    const from = firstUser >= 0 ? firstUser + 1 : 1;
    if (cut <= from + 1) return null; // 可覆盖区太小
    if (cut <= state.coversUpTo) return null; // 相比上次压缩无进展

    const instruction = input.instructions
      ? `${prompt}\n\nAdditional instructions from the user for this compaction: ${input.instructions}`
      : prompt;
    // 先解释截至现在的修改,再选较早的内容;截事件前缀会丢掉后置的编辑与排除。
    const current = composeContext(events);
    const prefix: Message[] = [];
    const covered: Message[] = [];
    for (const [i, projected] of current.messages.entries()) {
      const source = current.provenance[i]?.event;
      if (source === undefined) continue;
      const position = contextPosition(events, source);
      if (position >= cut) continue;
      // 旧摘要消息带着旧范围的指针;去掉后再交给摘要模型,新摘要的指针由循环追加。
      const message =
        events[source]?.type === "compaction" && typeof projected.content === "string"
          ? ({ ...projected, content: stripLogPointer(projected.content) } as Message)
          : projected;
      prefix.push(message);
      if (position >= from) covered.push(message);
    }
    const coveredTokens = covered.reduce((n, m) => n + messageTokens(m), 0);
    if (coveredTokens === 0) return null;
    const messages: Message[] =
      callStyle === "replay"
        ? [...prefix, { role: "user", content: instruction }]
        : [
            { role: "system", content: "You are a conversation compaction assistant." },
            { role: "user", content: `${serializeMessages(prefix)}\n\n---\n${instruction}` },
          ];

    const startedAt = Date.now();
    input.signal?.throwIfAborted();
    const turn = await provider.complete({ messages }, [], {
      purpose: "summary",
      ...(input.signal && { signal: input.signal }),
      ...(maxTokens > 0 && { maxTokens }),
    });
    input.signal?.throwIfAborted();
    const text = finishedSummary(turn);
    if (!text.trim()) return null;

    const summary = text.trim() + (appendCallPaths ? fileTrailer(covered) : "");
    // 收益门是可选策略;完整性检查不受此选项影响。
    if (acceptance === "reduced" && estimateTokens(summary) >= coveredTokens * 0.9) return null;

    const tokensBefore = current.messages.reduce((n, m) => n + messageTokens(m), 0);
    const payload: CompactionPayload = {
      summary,
      coversFrom: from,
      coversUpTo: cut,
      tokensBefore,
      ...(turn.usage && { usage: turn.usage }),
      latencyMs: Date.now() - startedAt,
      strategy: `llmSummarize(${promptName(prompt)}, ${callStyle})`,
    };
    // 独立调用此策略也兑现应用条件;循环还会校验自定义策略组成的最终上下文。
    if (acceptance !== "complete" && estimateAfter(events, payload) >= tokensBefore) return null;
    return payload;
  };
}

/** 固定摘要协议的估算;不把普通请求的工具封装开销当作消息正文。 */
function checkpointTokens(message: Message): number {
  let chars = contentText(message.content).length;
  if (message.role === "assistant") {
    chars += message.reasoning?.length ?? 0;
    for (const call of message.toolCalls)
      chars += call.name.length + (JSON.stringify(call.args)?.length ?? 0);
  } else if (message.role === "user")
    for (const image of message.images ?? []) chars += imageTokens(image) * 4;
  else if (message.role === "tool")
    for (const block of contentBlocks(message.content))
      if (block.type === "image") chars += imageTokens(block) * 4;
  return Math.ceil(chars / 4);
}

/** 近期预算到达时保留最近合法边界;超长尾部工具交换不能被全部吞进摘要。 */
export function keepCheckpointTokens(budget = DEFAULT_RECENT_TOKENS): PreservationPolicy {
  return (events) => checkpointCut(events, composeContext(events), budget);
}

export function keepCheckpointRatio(ratio: number): PreservationPolicy {
  return (events) => {
    const current = composeContext(events);
    const total = current.messages.reduce((sum, message) => sum + checkpointTokens(message), 0);
    return checkpointCut(events, current, total * ratio);
  };
}

function checkpointCut(
  events: readonly AgentEvent[],
  current: Composition,
  budget: number,
): number {
  const points: { message: number; event: number }[] = [];
  const visible = new Set<number>();
  for (const [index, message] of current.messages.entries()) {
    const source = current.provenance[index]?.event;
    if (source === undefined) continue;
    visible.add(source);
    if (
      events[source]?.type === "compaction" ||
      message.role === "system" ||
      message.role === "tool"
    )
      continue;
    points.push({ message: index, event: contextPosition(events, source) });
  }
  let point = points[0];
  if (!point) return 1;
  let tokens = 0;
  let reachedBudget = false;
  for (let index = current.messages.length - 1; index >= 0; index--) {
    const message = current.messages[index];
    const source = current.provenance[index]?.event;
    if (!message || source === undefined || source === 0 || events[source]?.type === "compaction")
      continue;
    const size = checkpointTokens(message);
    if (!size) continue;
    tokens += size;
    if (tokens >= budget) {
      reachedBudget = true;
      point = points.find((candidate) => candidate.message >= index) ?? points[points.length - 1];
      break;
    }
  }
  let cut = point?.event ?? 1;
  // 只推进真正闭合的恢复遗漏尾段;普通metadata和外部正文修订不能吞掉未发送输入。
  const omitted = new Set(
    omittedEvents(events)
      .filter((entry) => entry.reason === "dropped" && entry.event > cut)
      .map((entry) => entry.event),
  );
  const route = history(events);
  const suffix = [...route.entries()].filter(([index]) => index > cut);
  if (
    reachedBudget &&
    suffix.some(([index, event]) => event.type === "assistant/message" && omitted.has(index)) &&
    suffix.every(
      ([index, event]) =>
        event.type !== "compaction" &&
        (!isProjected(event, events) || omitted.has(index)) &&
        (event.type !== "context/edit" || omitted.has(event.target)),
    )
  )
    cut++;
  const floor = Math.max(1, compactionState(events).coversUpTo);
  while (
    cut > floor &&
    (!route.has(cut - 1) || events[cut - 1]?.type !== "compaction") &&
    !visible.has(cut - 1)
  )
    cut--;
  return cut;
}

/** 仅序列化可见工作事实;思考和system不进入续做摘要，工具结果保留前2,000字符。 */
function checkpointTranscript(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      if (message.content) parts.push(`[User]: ${message.content}`);
    } else if (message.role === "assistant") {
      if (message.content) parts.push(`[Assistant]: ${message.content}`);
      if (message.toolCalls.length) {
        const calls = message.toolCalls.map((call) => {
          // 校验失败的参数也会留在历史;有效对象按固定协议展开，其余保留原值。
          const args =
            call.args !== null && typeof call.args === "object" && !Array.isArray(call.args)
              ? Object.entries(call.args)
                  .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
                  .join(", ")
              : (JSON.stringify(call.args) ?? "undefined");
          return `${call.name}(${args})`;
        });
        parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
      }
    } else if (message.role === "tool" && contentText(message.content)) {
      let text = contentText(message.content);
      if (text.length > 2000) {
        // UTF-16边界与固定源一致，不能切开代理对。
        let end = 2000;
        const before = text.charCodeAt(end - 1);
        const after = text.charCodeAt(end);
        if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end--;
        text = `${text.slice(0, end)}\n\n[... ${text.length - 2000} more characters truncated]`;
      }
      parts.push(`[Tool result]: ${text}`);
    }
  }
  return parts.join("\n\n");
}

/** 在每次历史摘要时冻结当时仍可见的调用，后来的drop不能反写已累计文件引用。 */
function checkpointFiles(events: readonly AgentEvent[], cut: number): string {
  const pending = new Map<
    number,
    Extract<AgentEvent, { type: "assistant/message" }>["toolCalls"]
  >();
  const read = new Set<string>();
  const modified = new Set<string>();
  const accept = (from: number, to: number) => {
    for (const [index, calls] of pending) {
      if (index < from || index >= to) continue;
      for (const call of calls) {
        const path = (call.args as { path?: unknown } | null)?.path;
        if (typeof path !== "string" || !path) continue;
        if (call.name === "read") read.add(path);
        else if (call.name === "write" || call.name === "edit") modified.add(path);
      }
      pending.delete(index);
    }
  };
  let covered = 0;
  for (const [index, event] of history(events).entries()) {
    if (event.type === "assistant/message" && event.toolCalls.length)
      pending.set(index, event.toolCalls);
    else if (event.type === "context/drop") pending.delete(event.target);
    else if (event.type === "compaction" && event.summary && (event.coversUpTo ?? 0) > covered) {
      accept(event.coversFrom ?? 1, event.coversUpTo ?? 0);
      covered = event.coversUpTo ?? 0;
    }
  }
  accept(1, cut);
  const sections: string[] = [];
  const readOnly = [...read].filter((path) => !modified.has(path)).sort();
  if (readOnly.length) sections.push(`<read-files>\n${readOnly.join("\n")}\n</read-files>`);
  if (modified.size)
    sections.push(`<modified-files>\n${[...modified].sort().join("\n")}\n</modified-files>`);
  return sections.length ? `\n\n${sections.join("\n\n")}` : "";
}

/** 固定checkpoint协议;通用llm模板策略保持独立，不冒充同一运行时。 */
export function checkpointSummary(
  opts: { prompt?: string; maxTokens?: number; acceptance?: CompactionAcceptance } = {},
): CompactionStrategy {
  return async (input) => {
    requireTextHistory(input.events);
    const provider = input.provider;
    if (!provider) return null;
    const { events, signal } = input;
    const state = compactionState(events);
    const cut = legalizeCut(
      events,
      (input.preservation ?? keepCheckpointTokens())(events, input.window),
    );
    if (cut <= state.coversUpTo) return null;
    const current = composeContext(events);
    const rows = current.messages.flatMap((message, index) => {
      const source = current.provenance[index]?.event;
      return source === undefined ||
        message.role === "system" ||
        events[source]?.type === "compaction"
        ? []
        : [{ message, position: contextPosition(events, source) }];
    });
    const firstKept = rows.findIndex((row) => row.position >= cut);
    const kept = firstKept < 0 ? rows.length : firstKept;
    if (kept <= 0) return null;
    let start = kept;
    let cutEvent: AgentEvent | undefined;
    for (const [index, event] of history(events).entries()) {
      if (index >= cut) {
        cutEvent = event;
        break;
      }
    }
    const startsTurn =
      cutEvent?.type === "user/message" ||
      cutEvent?.type === "custom/message" ||
      cutEvent?.type === "task/report" ||
      cutEvent?.type === "session/directory" ||
      cutEvent?.type === "context/branch" ||
      (cutEvent?.type === "user/shell" && !cutEvent.excludeFromContext);
    if (!startsTurn) {
      for (let index = kept - 1; index >= 0; index--) {
        if (rows[index]?.message.role === "user") {
          start = index;
          break;
        }
      }
    }
    const priorMessages = rows.slice(0, start).map((row) => row.message);
    const prefix = rows.slice(start, kept).map((row) => row.message);
    const started = Date.now();
    const usages: (Usage | undefined)[] = [];
    const generate = async (text: string): Promise<string> => {
      signal?.throwIfAborted();
      const turn = await provider.complete(
        {
          messages: [
            { role: "system", content: CHECKPOINT_PROMPTS.system },
            { role: "user", content: text },
          ],
        },
        [],
        {
          purpose: "summary",
          ...(signal && { signal }),
          ...((opts.maxTokens ?? 0) > 0 && { maxTokens: opts.maxTokens }),
        },
      );
      signal?.throwIfAborted();
      const result = finishedSummary(turn);
      if (!result.trim()) throw new Error("Summary was empty; original context retained.");
      usages.push(turn.usage);
      return result;
    };
    const focus = input.instructions ? `\n\nAdditional focus: ${input.instructions}` : "";
    // 旧指针指向旧覆盖范围;不交给摘要模型,也不随原文沿用,新行由循环按新范围追加。
    const prior = state.summary && stripLogPointer(state.summary);
    let summary = prior || "No prior history.";
    if (priorMessages.length || !prefix.length) {
      const previous = prior ? `<previous-summary>\n${prior}\n</previous-summary>\n\n` : "";
      const prompt =
        opts.prompt ?? (prior ? CHECKPOINT_PROMPTS.update : CHECKPOINT_PROMPTS.initial);
      summary = await generate(
        `<conversation>\n${checkpointTranscript(priorMessages)}\n</conversation>\n\n${previous}${prompt}${focus}`,
      );
    }
    if (prefix.length) {
      const text = await generate(
        `# Conversation\n${checkpointTranscript(prefix)}\n\n# Instructions\n${opts.prompt ?? CHECKPOINT_PROMPTS.turnPrefix}${focus}`,
      );
      summary = `${summary}\n\n---\n\n**Turn Context (split turn):**\n\n${text}`;
    }
    summary += checkpointFiles(events, cut);
    let usage: Usage | undefined;
    if (usages.every((item): item is Usage => item !== undefined)) {
      usage = totalUsage(usages);
    }
    const payload: CompactionPayload = {
      summary,
      coversFrom: 1,
      coversUpTo: cut,
      tokensBefore: contextTokens(events),
      latencyMs: Date.now() - started,
      strategy: "checkpointSummary",
      ...(usage && { usage }),
    };
    const acceptance = opts.acceptance ?? "complete";
    if (acceptance !== "complete") {
      const after = composeContext([
        ...events,
        { type: "compaction", at: "", ...payload } as AgentEvent,
      ]);
      if (acceptance === "reduced") {
        // 统计真正被替换的投影，包含旧summary，不把仍保留的system/目录/尾部当收益。
        const retained = new Set(after.provenance.map((source) => source.event));
        const coveredTokens = current.messages.reduce((sum, message, index) => {
          const source = current.provenance[index]?.event;
          return message.role === "system" || source === undefined || retained.has(source)
            ? sum
            : sum + messageTokens(message);
        }, 0);
        if (estimateTokens(summary) >= coveredTokens * 0.9) return null;
      }
      if (estimateInput(after.messages) >= estimateInput(current.messages)) return null;
    }
    return payload;
  };
}

/** 覆盖区内的调用路径:只证明参数引用,不把拒绝、未知或缺结果说成已完成操作。 */
function fileTrailer(messages: readonly Message[]): string {
  const readPaths = new Set<string>();
  const writeOrEditPaths = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const tc of message.toolCalls) {
      const path = (tc.args as { path?: unknown } | null)?.path;
      if (typeof path !== "string") continue;
      if (tc.name === "read") readPaths.add(path);
      if (tc.name === "write" || tc.name === "edit") writeOrEditPaths.add(path);
    }
  }
  let out = "";
  if (readPaths.size > 0) out += `\n\nRead call paths: ${[...readPaths].join(", ")}`;
  if (writeOrEditPaths.size > 0)
    out += `\nWrite/edit call paths: ${[...writeOrEditPaths].join(", ")}`;
  return out;
}

// ---------- 策略三:管线(先清除,不够再摘要) ----------

export function pipeline(...strategies: CompactionStrategy[]): CompactionStrategy {
  return async (input) => {
    const startedAt = Date.now();
    let acc: CompactionPayload | null = null;
    const names: string[] = [];
    for (const strategy of strategies) {
      const view = acc
        ? [...input.events, { type: "compaction", at: "", ...acc } as AgentEvent]
        : input.events;
      const p = await strategy({ ...input, events: view });
      if (!p) continue;
      names.push(p.strategy ?? "unnamed strategy");
      // 中间compaction只供投影,不是原事实;覆盖终点必须回到原历史坐标。
      acc = merge(acc, {
        ...p,
        ...(p.coversUpTo !== undefined && {
          coversUpTo: Math.min(p.coversUpTo, input.events.length),
        }),
      });
      if (acc.native) break;
      if (
        !compactionState(input.events).native &&
        estimateAfter(input.events, acc) <= input.targetTokens
      )
        break;
    }
    return acc
      ? { ...acc, latencyMs: Date.now() - startedAt, strategy: `pipeline(${names.join(" → ")})` }
      : null;
  };
}

/** 模板名称来自同一张表;自定义文本只显示长度。 */
function promptName(prompt: string): string {
  for (const id of Object.keys(SUMMARY_TEMPLATES) as SummaryTemplateId[])
    if (summaryPrompt(id) === prompt) return id;
  return `custom ${prompt.length} chars`;
}

function merge(a: CompactionPayload | null, b: CompactionPayload): CompactionPayload {
  const usages = [a?.usage, b.usage].filter((usage) => usage !== undefined);
  const result = {
    ...a,
    ...b,
    ...(usages.length > 0 && { usage: totalUsage(usages) }),
    ...(a?.cleared || b.cleared
      ? { cleared: [...new Set([...(a?.cleared ?? []), ...(b.cleared ?? [])])] }
      : {}),
  };
  if (b.native) delete result.summary;
  else if (b.summary) delete result.native;
  return result;
}

/** 只加实际已返回的用量;未知请求由原单次事实标明,不能合成零费用。 */
function totalUsage(usages: readonly Usage[]): Usage {
  return usages.reduce<Usage>(
    (total, item) => {
      total.inputTokens += item.inputTokens;
      total.outputTokens += item.outputTokens;
      for (const field of ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const)
        if (item[field] !== undefined) total[field] = (total[field] ?? 0) + item[field];
      return total;
    },
    { inputTokens: 0, outputTokens: 0 },
  );
}
