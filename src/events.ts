// 事件即真相:凡是进入模型请求的内容,必须可以从事件日志重建。
// 模型请求从 composeContext(events) 准备;可读消息与原生窗口共用同一投影,没有第二份状态。

import type { ImageInput } from "./images.js";
import type { Message } from "./messages.js";
import type { NativeWindow, ToolDef } from "./provider.js";
import type { SystemPrompt } from "./system-prompt.js";
import type { JsonValue, RecordedToolContent } from "./tool-result.js";

export type ToolCall = {
  id: string;
  name: string;
  /** 模型给出的参数,原样保留(可能不合 schema —— 校验是工具层的事)。 */
  args: unknown;
};

export type Usage = {
  /** 本次请求的全部输入 token(含命中缓存的部分)。 */
  inputTokens: number;
  outputTokens: number;
  /** 输入中命中缓存的部分。各家字段名不同,适配器归一到这里。 */
  cacheReadTokens?: number;
  /** 输入中本次写入缓存的部分(Anthropic 单独计价)。 */
  cacheWriteTokens?: number;
  /** cacheWriteTokens 中按一小时保留写入的部分;只有 Anthropic 报这项拆分,计价是输入单价的两倍。 */
  cacheWrite1hTokens?: number;
  /** 输出中属于推理(thinking)的部分。 */
  reasoningTokens?: number;
  /** Images API 可确认的图文分量，合计仍以上面的 input/output 为准。 */
  image?: { textInputTokens: number; imageInputTokens: number; imageOutputTokens: number };
};

export type StopReason =
  | "end" // 模型自然结束,不再调工具 —— 循环的终点(untilIdle)
  | "tool" // 模型请求了工具调用,循环继续
  | "aborted" // 用户或存储边界打断:已流出的半截文本仍然入日志,不丢真相
  | "length"; // 输出被 token 上限截断:工具调用一律不执行,回喂重发指令

export type ModelOperation = "classify" | "generateImages";

export type AgentEvent =
  | {
      type: "session/start";
      at: string;
      model: string;
      /** 自定义正文或完整段事实;模型全文只从这里渲染,不重复存字符数元数据。 */
      system: SystemPrompt;
    }
  /** 明确绑定的会话执行根;环境说明在发生位置投影,最新目录不被摘要或上下文操作隐藏。 */
  | { type: "session/directory"; at: string; cwd: string; environment: string }
  /** 独立会话身份与直接来源文件，供本地管理，不进入模型。 */
  | { type: "session/identity"; at: string; sessionId: string; parentSession?: string }
  /** 全会话显示元数据,不进入模型;空名称清除之前的名称。 */
  | { type: "session/name"; at: string; name: string }
  | { type: "user/message"; at: string; text: string; inputId?: string; images?: ImageInput[] }
  /** 扩展来源是应用数据,不冒充用户输入或批准;仅实际交付时入库。 */
  | {
      type: "custom/message";
      at: string;
      inputId: string;
      source: string;
      customType: string;
      text: string;
      images?: ImageInput[];
      display: boolean;
      details?: JsonValue;
      run?: string;
    }
  /** 子运行与父路线交付分开留证;运行事实不自动进入任何父上下文。 */
  | {
      type: "task/start";
      at: string;
      run: string;
      id: string;
      task: string;
      scope: string;
      agentType: string;
      background: boolean;
      parentPath?: string;
      origin: number;
      callId?: string;
    }
  | {
      type: "task/end";
      at: string;
      run: string;
      id: string;
      status: "completed" | "partial" | "stopped" | "failed";
      text: string;
      reason?: string;
      durationMs: number;
    }
  /** 自动报告是路线内普通内容;原始运行及原task应答不改写。 */
  | {
      type: "task/report";
      at: string;
      run: string;
      id: string;
      text: string;
      status: "completed" | "partial" | "stopped" | "failed";
      sessionPath?: string;
    }
  /** 用户直接执行的命令;不冒充模型工具调用。content 保留命令结果,投影时与命令一起组成用户消息。 */
  | {
      type: "user/shell";
      at: string;
      id: string;
      command: string;
      cwd: string;
      content: string;
      excludeFromContext: boolean;
      isError: boolean;
      status: string;
      /** 本地停止失败或恢复缺少结果证据,不能声称进程已停止。 */
      outcome?: "unknown";
      durationMs?: number;
    }
  | {
      type: "assistant/message";
      at: string;
      /** 产生本回答的固定请求;有引用时费用由独立request/usage结算。独立消息可缺省。 */
      request?: number;
      text: string;
      toolCalls: ToolCall[];
      stopReason: StopReason;
      usage?: Usage;
      /**
       * 推理内容(thinking 模型)。模型可见:带工具的多轮里,DeepSeek 要求原样回传,缺失即 400;
       * 对人也可见 —— 透明度第一,思考过程不隐藏。
       */
      reasoning?: string;
      /**
       * reasoning 是什么:full = 模型真正读回去的那份全文(DeepSeek、Anthropic 预算模式);
       * summary = 只是给人看的摘要,模型读的正文在 opaque 里(Anthropic 自适应模式、OpenAI Responses)。
       * 决定了这段思考能不能被编辑来引导模型:只有 full 改了才有意义。
       */
      reasoningKind?: "full" | "summary";
      /**
       * 适配器私有回传物:下一轮必须原样送回、内核不解释的东西(如 Anthropic 带签名的 thinking 块)。
       * 模型可见(它会进入请求),所以必须入日志;写它和读它的是同一个适配器。
       */
      opaque?: unknown;
      /** 从发出请求到收齐响应的毫秒数。只给人看。 */
      latencyMs?: number;
      /** 从发出请求到最后一次尝试的第一段输出(文字、思考或工具调用)的毫秒数。只给人看;旧日志没有。 */
      firstMs?: number;
      /**
       * 供应商返回的、内核不解释的元数据:响应 id、实际服务的模型、原始停止原因、stop_sequence、
       * system_fingerprint 之类。只给人看;原样保存,排查"软件自己处理出问题"时对照 raw 用。
       */
      extras?: Record<string, unknown>;
    }
  /** 脚本发起的真实调用;parent精确指向本日志中的原调用,不伪造助手消息。 */
  | {
      type: "tool/call";
      at: string;
      call: ToolCall;
      parent: { callEvent: number; callId: string };
    }
  /** 脚本模型操作有自己的坐标;与聊天请求并行也不改变聊天投影。 */
  | {
      type: "model/operation";
      at: string;
      operation: ModelOperation;
      provider: string;
      model: string;
      callEvent: number;
      callId: string;
    }
  | {
      type: "model/operation-end";
      at: string;
      request: number;
      status: "success" | "error" | "unknown";
      durationMs?: number;
      error?: string;
      responseId?: string;
    }
  /** 成功脚本接受的分支 JSON 写集;不依赖后续模型结果,也不进入模型正文。 */
  | {
      type: "codemode/store";
      at: string;
      callEvent: number;
      callId: string;
      set: Record<string, JsonValue>;
      delete: string[];
    }
  /** 待审批的最终参数,不表示已批准或执行;原始模型调用仍在 callEvent。 */
  | {
      type: "tool/arguments";
      at: string;
      callEvent: number;
      callId: string;
      name: string;
      args: unknown;
    }
  | {
      type: "tool/executed";
      at: string;
      callEvent: number;
      callId: string;
      name: string;
      /** 执行器返回或抛错的原结果,不包含后续模型结果处理。 */
      content: RecordedToolContent;
      /** 工具界面细节只归原执行事实;程序structuredContent不另存事件。 */
      details?: JsonValue;
      isError: boolean;
      durationMs: number;
      outcome?: "unknown";
      /** 既有附件的完整性摘要;真正的 ref 和字节仍归 Recording。 */
      output?: { file: string; bytes: number; missingFrom?: number };
    }
  | {
      type: "tool/result";
      at: string;
      /** 发起调用的assistant/message或tool/call事件;新结果始终保存,旧结果按原路线解析。 */
      callEvent?: number;
      callId: string;
      name: string;
      content: RecordedToolContent;
      /** 错误也是结果:校验失败/执行异常/被打断,一律以 result 回喂,不抛出循环。 */
      isError: boolean;
      /** 本地调用已结束,外部执行结果未确认。缺省不表示没有副作用。 */
      outcome?: "unknown";
      /** 本地执行或等待耗时,不证明远端已停止;未执行时缺省。只给人看。 */
      durationMs?: number;
      /** 对应的执行完成事实;未执行的校验/拒绝/取消结果没有该引用。 */
      executionEvent?: number;
    }
  | { type: "session/interrupt"; at: string }
  /** 用户请求强制退出的记录,不证明外部任务或进程已经停止。只给人看。 */
  | { type: "session/exit"; at: string; phase: "stopping" | "cleanup"; error?: string }
  /** 恢复时确认缺少结果;不是执行失败或未执行的证明。callEvent 区分历史中复用的调用 ID。 */
  | {
      type: "tool/unresolved";
      at: string;
      callEvent: number;
      callId: string;
      name: string;
      content: string;
    }
  /**
   * 恢复会话时发现日志末尾有一行没写完(进程被杀在写入中途),截掉了它。只给人看。
   * 半行只可能在末尾;中间的坏行仍然报错,因为那不是崩溃能造成的。
   */
  | { type: "session/recovered"; at: string; droppedBytes: number; preview: string }
  /**
   * 可选装模块的事件:内核不认识的来源(MCP 桥接等)把生命周期与往返记进同一条日志。
   * source 是模块名,kind 与 payload 由模块自定。只给人看;怎么画由模块登记(cli/ext-events.ts)。
   */
  | {
      type: "ext/event";
      at: string;
      source: string;
      kind: string;
      payload: Record<string, unknown>;
    }
  /** 会话中切换模型。只给人看(不投影):此后的 assistant 消息由新模型生成。 */
  | { type: "session/model"; at: string; model: string }
  /**
   * 会话中切换了某个策略槽。只给人看:此后的步按新策略走。
   * slot 是槽名(compaction / compactionTrigger / preservation / execution / steering;旧会话里还可能有已删除的 approve)。
   * 压缩与保留策略保存原始配置值,显示说明不参与恢复。
   */
  | { type: "session/slot"; at: string; slot: string; value: string }
  /** 普通请求首次观察或完整声明变化时的有序目录;不投影成消息。空列表表示已知无工具。 */
  | { type: "tools/snapshot"; at: string; tools: ToolDef[] }
  /** 当前路线选择的完整工具名;不从声明快照或工具结果文字恢复。 */
  | {
      type: "tools/selection";
      at: string;
      names: string[];
      reason: "search" | "reconcile" | "invalidate";
    }
  /**
   * 可独立携带的旧签名限制。invalid 禁止再发送;omitted 还从本事实之后的标准投影省略。
   * 两者引用先前 assistant 原下标,omitted 是 invalid 的子集;不改原回传物或旧请求。
   * 记录的是已准备输入的决定,不表示 API 已发出或成功。
   */
  | { type: "tools/replay"; at: string; invalid: number[]; omitted: number[] }
  /**
   * 一次模型请求即将发出。只给人看。紧随其后的 assistant/message 就是它的响应
   * (中间可能夹 retry 事件;失败则以 request/error 收尾)。
   * 此事件保存投影边界与估算;Recording另存适配器输入和实际HTTP正文,重建视图不能冒充实录。
   */
  | {
      type: "request";
      at: string;
      /** 发出请求的 Clarook 版本,写法见 version.ts;只给人与诊断脚本看,不进模型。早期会话没有。 */
      version?: string;
      model: string;
      provider?: string;
      selectedModel?: string;
      contextWindow?: number;
      /** 投影出的消息条数。 */
      messages: number;
      /** 随请求发出的工具名。 */
      tools: string[];
      /** 发送前的占用(与自动压缩检查同一口径);原生窗口尚无普通usage时为null。 */
      estimatedTokens: number | null;
      /** 自动压缩阈值;未配置压缩时缺省。 */
      threshold?: number;
      /**
       * turn = 正常步;overflow-retry = 溢出后重发;compaction = 本线压缩;branch-summary = 显式旁支摘要;
       * side = 旁问(/btw):下一次正常请求的消息加一条问题,回答不进对话。
       */
      reason: "turn" | "overflow-retry" | "compaction" | "branch-summary" | "side";
      /** 独立原生endpoint;不带此字段的请求由complete执行。 */
      operation?: "compact";
      /** 请求的强度级别;未设置时缺省,请求里也没有强度参数。 */
      effort?: string;
      /** 本次调用显式覆盖的输出上限;未设置时沿用 provider 配置。 */
      maxTokens?: number;
      /**
       * 正常步不记正文(它就是此前事件的投影)。策略自己发的请求(压缩摘要)发的不是纯投影,
       * 记下差异部分:前 prefixEvents 条事件的投影 + tail 里的消息 = 实际发出的全部消息。
       */
      body?: { prefixEvents: number; tail: Message[] };
      /** 投影里有图片时才记:带了几张、base64 后共多少字节、最旧的几张因总量超限换成了说明。 */
      images?: { sent: number; bytes: number; omitted: number };
    }
  /** 逻辑模型调用的单次返回事实;不依赖回答或候选是否提交。缺省usage表示供应商没有提供。 */
  | {
      type: "request/usage";
      at: string;
      request: number;
      model: string;
      provider?: string;
      selectedModel?: string;
      contextWindow?: number;
      usage?: Usage;
      /** 请求被打断后返回、没有用量:不算供应商不报用量。旁问不写回答事件,这个事实只能记在这里。 */
      aborted?: true;
    }
  /** 不属于任何一步的模型用量,例如缓存保活的刷新。计入总账,不进模型上下文。 */
  | {
      type: "usage";
      at: string;
      kind: "cache-warm";
      model: string;
      provider?: string;
      usage?: Usage;
      note?: string;
    }
  /** 同一请求内的一次重试(退避等待之前记录)。只给人看。 */
  | {
      type: "retry";
      at: string;
      /** 属于哪一次请求(日志下标);旁问的重试与失败据此不画进主回合。旧日志没有。 */
      request?: number;
      attempt: number;
      delayMs: number;
      error: string;
      status?: number;
    }
  /**
   * 请求最终失败(重试用尽或不可重试)。只给人看;循环随后抛出。
   * kind 是分类(鉴权、模型不存在、限流、溢出、请求错误、服务端、网络、流、打断),界面据此给下一步;
   * provider 是供应商响应体里的原话;body 是响应体原文(截到 4 KiB),排查软件自身问题时看它。
   */
  | {
      type: "request/error";
      at: string;
      request?: number;
      error: string;
      status?: number;
      kind?: string;
      provider?: string;
      body?: string;
    }
  /**
   * 策略槽做出的、改变了走向的决定。只给人看。
   * 记录这些策略决定以便查看;不代表所有界面操作或审批决定都写入日志。
   */
  | {
      type: "decision";
      at: string;
      slot: "steering";
      boundary: "step" | "turn";
      /** 本次注入的留言条数(随后的 user/message 事件即其内容)。 */
      injected: number;
    }
  | { type: "decision"; at: string; slot: "termination"; steps: number; reason: string }
  /** 计划复述:随后的 user/message 是模型自己写的计划,harness 在压缩之后或它久未更新时贴到末尾。 */
  | { type: "decision"; at: string; slot: "plan"; reason: "compacted" | "stale"; steps: number }
  /** 事实附注以独立消息注入(目前只有日期变化);贴在工具结果里的附注不记决策,结果本身就是记录。 */
  | { type: "decision"; at: string; slot: "facts"; note: "date" }
  /** 图片总量超过上限,又有几张旧图不再发送;omitted 是到此为止没带的总数。原图仍在日志里。 */
  | { type: "decision"; at: string; slot: "images"; omitted: number; rejected?: true }
  /** 执行槽把一批工具调用并行跑了(只在并行策略下、且批内多于一个调用时记)。 */
  | { type: "decision"; at: string; slot: "execution"; parallel: number; tools: string[] }
  /** 压缩尝试没有改变投影;图片仍保留,原因只给人看。 */
  | {
      type: "decision";
      at: string;
      slot: "compaction";
      /** still-over:上次压缩腾出的空间太少,再长出一段之前不自动压。 */
      reason: "no-result" | "no-gain" | "input-changed" | "failed" | "still-over";
      images: boolean;
      /** 用户用 /compact 要求的那一次。 */
      manual?: true;
      /** no-result 的原因:保留的最近历史之前没有可以整理的内容。 */
      nothingOlder?: true;
      /** 回合已完成后的摘要失败;不把原回答改成失败或自动重跑。 */
      error?: string;
    }
  /**
   * 编辑上下文:追加事件,不改写历史。投影把目标事件的某个字段换成新值;原文永远留在数组里。
   * 被编辑的消息不再带私有回传物(签名或密文与改后的内容不再对应);Anthropic 还会丢弃之后所有消息的思考块。
   * reasoning 只在该消息 reasoningKind 为 full 时允许编辑(摘要改了模型也看不见)。
   */
  | ({
      type: "context/edit";
      at: string;
      /** 目标事件下标。 */
      target: number;
      note?: string;
    } & (
      | { field: "system"; value: SystemPrompt }
      | { field: "text" | "reasoning"; value: string }
      | { field: "content"; value: string; block?: number }
    ))
  /** 丢弃一条消息:user/message,或 assistant/message 连同它的全部工具结果。投影跳过它们。 */
  | { type: "context/drop"; at: string; target: number; note?: string }
  /** 明确选择该原事件之后的路线;本事实不成为正文祖先,也不切换运行资源。 */
  | { type: "context/select"; at: string; target: number }
  /** 选择目标并附加旁支摘要是一次提交;source仅说明原日志来源,不是当前数组引用。 */
  | {
      type: "context/branch";
      at: string;
      target: number;
      summary: string;
      request?: number;
      extensionSource?: string;
      details?: JsonValue;
      reportedUsage?: Usage;
      source: { session?: string; position: number };
    }
  /** 全树共享的导航元数据;target为原语义节点,空标签清除,不进入模型。 */
  | { type: "context/label"; at: string; target: number; label: string }
  | {
      /**
       * 压缩:追加事件,永不改写历史。投影读取它决定跳过什么、注入什么。
       * summary/native+coversFrom/coversUpTo = 替换一段历史;cleared = 指定工具结果换成占位文本。
       * 文字摘要与clear可以同时出现(pipeline 策略的产物),原生窗口始终完整保留。
       */
      type: "compaction";
      extensionSource?: string;
      reportedUsage?: Usage;
      at: string;
      /** 完整原生下一窗口,与summary互斥;只替换历史,当前system独立保留。 */
      native?: NativeWindow;
      summary?: string;
      /** 覆盖起点(含)。默认 1;首条用户消息豁免时为其下标+1。 */
      coversFrom?: number;
      /** 覆盖终点(不含)。原生从1开始覆盖,文字从coversFrom开始覆盖。 */
      coversUpTo?: number;
      /** 被清除的 tool/result 事件下标。 */
      cleared?: number[];
      /** 压缩前的估算 token,审计用。 */
      tokensBefore?: number | null;
      /** 整个压缩操作的已知用量合计与耗时;不代表某个单次请求,已有单次事实时不再计费。 */
      usage?: Usage;
      latencyMs?: number;
      /** 是哪个策略、什么参数做的这次压缩,如 llmSummarize(structuredFull, replay)。只给人看。 */
      strategy?: string;
    };

export function now(): string {
  return new Date().toISOString();
}

/** 这个下标是不是一次旁问请求;重试与失败事件据它的 request 字段判断归属。 */
export function isSideRequest(request: AgentEvent | undefined): boolean {
  return request?.type === "request" && request.reason === "side";
}

/** 旁问请求问的那句话:Agent.ask 把它接在消息最后,请求事件的 body 尾部原样记着。 */
export function sideRequestText(request: AgentEvent | undefined): string | undefined {
  if (request?.type !== "request" || request.reason !== "side") return undefined;
  const last = request.body?.tail.at(-1);
  return last?.role === "user" ? last.content : undefined;
}

/**
 * from 起第一条问的正是 content 的旁问请求。几个旁问同时在路上时,
 * 谁先开问不等于谁的请求先写进日志(模型解析可以是异步的),按问题原文认领才不会挂错。
 */
export function sideRequestAsking(
  events: readonly AgentEvent[],
  from: number,
  content: string,
): number | undefined {
  for (let i = from; i < events.length; i++) if (sideRequestText(events[i]) === content) return i;
  return undefined;
}

/** 只有普通任务请求能校准任务上下文、工具目录和最近对话锚。 */
export function isConversationRequest(request: {
  reason: Extract<AgentEvent, { type: "request" }>["reason"];
}): boolean {
  return request.reason === "turn" || request.reason === "overflow-retry";
}
