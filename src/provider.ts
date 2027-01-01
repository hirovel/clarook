import type { StopReason, ToolCall, Usage } from "./events.js";
import type { Message } from "./messages.js";
import type { HttpRecorder } from "./providers/http.js";
import type { ToolContent } from "./tool-result.js";

/** 工具的对外描述(执行器在 tools.ts)。parameters 是 JSON Schema。 */
export type ToolDef = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

/** 已准备的模型上下文;调用、线路预览与录制共用这一份输入。 */
export type PreparedInput = {
  /** 原生窗口存在时,这里只放当前system和窗口之后的新消息。 */
  messages: Message[];
  native?: NativeWindow;
};

/** 原生窗口不能按普通消息编辑、裁剪或跨来源回传。output保留供应商未知字段。 */
export type NativeWindow = {
  protocol: "openai-responses";
  provider: string;
  /** endpoint的SHA-256指纹;不把可能带敏感参数的URL写入会话。 */
  endpoint: string;
  model: string;
  output: Record<string, unknown>[];
};

export type CompactResult = {
  window: NativeWindow;
  /** 压缩请求开销,不表示压缩后窗口的token大小。 */
  usage?: Usage;
  extras?: Record<string, unknown>;
};

export type AssistantTurn = {
  text: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  usage?: Usage;
  /** 供应商返回的、不解释的元数据(响应 id、服务模型、原始停止原因等)。只给人看。 */
  extras?: Record<string, unknown>;
  /** thinking 模型的推理内容(可读文本);带工具的多轮里 DeepSeek 要求原样回传。 */
  reasoning?: string;
  /** reasoning 是模型读回去的全文,还是只给人看的摘要(正文在 opaque 里)。 */
  reasoningKind?: "full" | "summary";
  /**
   * 适配器私有回传物:必须在下一轮原样送回、内核不解释的东西。
   * Anthropic 是带签名的 thinking 块;适配器写、同一适配器读,内核只搬运。
   */
  opaque?: unknown;
};

// ---------- 强度级别 ----------

/** 统一级别。缺省不传:请求里不出现任何强度参数,各家用自己的默认。 */
export const EFFORT_LEVELS = ["off", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** 解析用户输入的级别名;minimal 是 OpenAI 遗留写法,归为 low。 */
export function parseEffort(s: string): EffortLevel | undefined {
  if (s === "minimal") return "low";
  return (EFFORT_LEVELS as readonly string[]).includes(s) ? (s as EffortLevel) : undefined;
}

/** 模型名末尾的 :强度。只认登记的级别,别的冒号(如 qwen3:8b)仍是名字的一部分。 */
export function splitEffortSuffix(text: string): { name: string; effort?: EffortLevel } {
  const colon = text.lastIndexOf(":");
  const effort = EFFORT_LEVELS.find((level) => level === text.slice(colon + 1));
  return colon > 0 && effort ? { name: text.slice(0, colon), effort } : { name: text };
}

/**
 * 模型声明了支持集合时,不支持的级别向下回退到最近的支持项;没有更低的就取最低。
 * 回退结果进入请求正文,检视器的线路分区能看到;调用方负责提示用户。
 */
export function clampEffort(level: EffortLevel, supported?: readonly EffortLevel[]): EffortLevel {
  if (!supported || supported.length === 0 || supported.includes(level)) return level;
  const idx = EFFORT_LEVELS.indexOf(level);
  for (let i = idx - 1; i >= 0; i--) {
    const l = EFFORT_LEVELS[i];
    if (l && supported.includes(l)) return l;
  }
  const lowest = [...supported].sort(
    (a, b) => EFFORT_LEVELS.indexOf(a) - EFFORT_LEVELS.indexOf(b),
  )[0];
  return lowest ?? level;
}

export type WireOptions = {
  /** 摘要用途固定本次请求结构,不继承普通请求的工具、远端上下文或主动缓存策略。 */
  purpose?: "summary";
  /** 本次请求的强度级别;缺省不传。 */
  effort?: EffortLevel;
  /** 本次请求的输出上限;不修改 provider 的后续默认值。 */
  maxTokens?: number;
};

/**
 * 一次请求尝试的临时生成流,不进入会话事实。start/end 包住每次尝试,重试重新 start。
 * index 只在本次尝试内标识工具槽;id/name 可先为空,后续给出当前完整值。
 * 参数 delta 是原始 JSON 片段,end.input 是服务器最终全文,不是可执行调用。
 * 回调同步执行;异常沿请求错误路径传播,不保证向抛错观察者继续交付生命周期。
 * 最终结果只由 complete 的返回值交付;complete 终态也可能是 length,不授予执行资格。
 * tool/progress 不来自供应商:执行中的工具交出的部分结果由循环经同一观察入口送出,同样不进会话事实、不发给模型。
 */
export type GenerationUpdate =
  | { type: "attempt/start" }
  | { type: "attempt/end"; state: "complete" | "aborted" | "error" }
  | { type: "text/delta" | "reasoning/delta"; delta: string }
  | { type: "tool/start"; index: number; id: string; name: string }
  | { type: "tool/delta"; index: number; id: string; name: string; delta: string }
  | { type: "tool/end"; index: number; id: string; name: string; input: string }
  | ToolProgressUpdate;

/** callId 是正在执行的那次调用;间接调用另带发起它的父调用 id。content 是当前部分结果,后一条替换前一条。 */
export type ToolProgressUpdate = {
  type: "tool/progress";
  callId: string;
  name: string;
  content: ToolContent[];
  parentCallId?: string;
};

export type CompleteOptions = WireOptions & {
  /** 宿主提供的会话记录,独立于 UI 与调试观察回调。 */
  record?: HttpRecorder;
  /** 同一入口接收尝试生命周期及文本、思考、工具参数增量;日志只记最终事实。 */
  onStream?: (update: GenerationUpdate) => void;
  signal?: AbortSignal;
  /** 每次重试前回调(循环据此记 retry 事件)。 */
  onRetry?: (info: { attempt: number; delayMs: number; error: Error }) => void;
  /** 本次调用的重试上限;只能把适配器配置调低,0 = 不重试。 */
  maxRetries?: number;
  /** 触发后不再重试:正在等的立刻结束,以最近一次失败返回。不打断已发出的尝试。 */
  superseded?: AbortSignal;
  /** 非空 SSE 行的实时诊断观察者;完整正文由 record 在解析前保存。 */
  onRaw?: (line: string) => void;
  /** 每次 HTTP 尝试前交出同一份序列化正文;不含 URL、鉴权头,不证明服务器已接收。 */
  onRequest?: (body: string) => void;
  /** 发出前改写请求;返回值里给出的 headers 与 body 替换原值。出错则本次请求失败。 */
  rewrite?: ProviderRequestRewrite;
  /** 收到响应头后观察状态;不能改变后续解析。 */
  onResponse?: (response: ProviderResponseInfo) => void;
};

/** 交给改写器的请求:headers 不含凭据头,body 是已解析的 JSON。 */
export type ProviderRequestDraft = {
  url: string;
  headers: Record<string, string>;
  body: unknown;
};
export type ProviderRequestRewrite = (
  request: ProviderRequestDraft,
  signal?: AbortSignal,
) =>
  | Partial<Pick<ProviderRequestDraft, "headers" | "body">>
  | undefined
  | Promise<Partial<Pick<ProviderRequestDraft, "headers" | "body">> | undefined>;
export type ProviderResponseInfo = { url: string; status: number; headers: Record<string, string> };

/** 独立压缩没有文字生成的effort、工具和输出上限参数。 */
export type CompactOptions = Pick<
  CompleteOptions,
  "record" | "signal" | "onRetry" | "onRequest" | "rewrite" | "onResponse"
>;

/**
 * 字段清单:这个适配器往请求里放哪些字段、从响应里读哪些、明知存在但不读哪些。
 * 静态数据,与代码同步维护;界面 /fields 与文档都从这里取,不另写一份。
 */
export type FieldTable = {
  protocol: string;
  sends: string[];
  reads: string[];
  ignores: string[];
};

export interface Provider {
  readonly model: string;
  /** 原生窗口的非敏感来源,供执行准备验证;缺省表示不能证明原生回传相容。 */
  readonly nativeSource?: Omit<NativeWindow, "output">;
  /** 字段清单(可选但建议实现):让"到底发了什么、读了什么"一条命令可查。 */
  readonly fields?: FieldTable;
  /** false 表示这个模型不收图片,适配器会把图片换成占位文字。 */
  readonly imageInput?: false;
  complete(input: PreparedInput, tools: ToolDef[], opts?: CompleteOptions): Promise<AssistantTurn>;
  /**
   * 独立原生压缩非system历史;当前system留给后续普通请求,不发送给compact。
   * 缺方法表示本地适配器不支持,HTTP失败仍走错误通道。
   */
  compact?(input: PreparedInput, opts?: CompactOptions): Promise<CompactResult>;
  /** 独立压缩的真实请求正文,与compact发送内容共用准备。 */
  compactWire?(input: PreparedInput): unknown;
  /**
   * 给定准备输入与工具,返回将要发出的请求正文(不含鉴权头)。纯函数,与 complete 实际发送的逐字节一致。
   * 检视器用它把"模型到底收到了什么"展示到 wire 层;不实现的 provider 只能看到内核层的消息投影。
   */
  wire?(input: PreparedInput, tools: ToolDef[], opts?: WireOptions): unknown;
  /**
   * input.messages 下标 → 线路正文下标;-1 = 不在数组里(如抽到顶层的 system)。
   * Anthropic 合并连续工具结果、Responses 把一条助手消息拆成几项,组装视图据此标每条"落在哪"。
   */
  wireMap?(input: PreparedInput): number[];
  /** 向供应商查询当前可用的模型名(GET /models)。发现模型下线与新模型靠这个,不靠猜。 */
  listModels?(signal?: AbortSignal): Promise<string[]>;
}
