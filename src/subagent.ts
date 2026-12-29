// subagent:可选装能力。组装者按需挂task工具;Agent用类型引用连接同一个运行owner。
// 子 agent = 同一内核的递归实例化:独立事件日志、独立会话文件,replay 与构成投影零改动可用。
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type Static, type TSchema, Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { Agent, type AgentOptions, type QueueMode } from "./agent.js";
import { logUsage, type Price, type UsageTotals } from "./cost.js";
import { type AgentEvent, now } from "./events.js";
import { history } from "./history.js";
import { jsonSnapshot } from "./json-snapshot.js";
import { EventLog } from "./log.js";
import { HOOK_CANCELLED, maxSteps, type TurnDeps, type TurnOutcome, waitForHook } from "./loop.js";
import { composeContext, editState } from "./messages.js";
import {
  assertNativeSource,
  type ModelResolveRequest,
  type PreparedModel,
  prepareModel,
  type ResolvedModel,
} from "./model.js";
import { EFFORT_LEVELS, type EffortLevel } from "./provider.js";
import { errorMessage } from "./providers/errors.js";
import { recordUnresolvedCalls } from "./recovery.js";
import { identifyNewSession } from "./session-identity.js";
import type { SessionLogOwner } from "./session-log-owner.js";
import { type SystemPrompt, systemAt } from "./system-prompt.js";
import type { AfterToolCall, BeforeToolCall } from "./tool-execution.js";
import { contentText, type ToolResult, textResult } from "./tool-result.js";
import {
  composeDescription,
  type DescriptionParts,
  defineTool,
  type Tool,
  validateArgs,
} from "./tools.js";

// ---------- 上下文范围槽:子启动时看到父的什么,由父模型在调用时选 ----------

export type ParentSnapshot = {
  events: readonly AgentEvent[];
  system: SystemPrompt;
  /** 发起 task 调用的父实际模型,尚未解析的子模型不进入scope。 */
  model: string;
};

/** 返回子日志的起始事件序列。任务简报由 task 工具统一追加在其后。 */
export type ContextScope = (parent: ParentSnapshot) => AgentEvent[];

/** 注册表条目:实现 + 给父模型看的说明(会拼进工具描述,决定模型何时选它)。 */
export type ScopeEntry = { scope: ContextScope; description: string };
export type ScopeRegistry = Record<string, ScopeEntry>;

/** 零继承:只有系统提示词。系统提示词缺省沿用父的。 */
export function taskOnly(system?: SystemPrompt): ContextScope {
  return (parent) => [
    { type: "session/start", at: now(), model: parent.model, system: system ?? parent.system },
  ];
}

/**
 * 完整继承:复制父日志到干净截点 —— 发起本次派活的那条 assistant 消息之前。
 * 那条消息带着尚未应答的工具调用,进了子历史就是非法序列;它之前的内容即父此刻的完整所见。
 * 复制事件而非消息,子日志因此自洽、可回放。
 */
export function fork(): ContextScope {
  return ({ events }) => {
    let cut = events.length;
    for (const [i, event] of history(events).entries(true)) {
      if (event.type === "assistant/message") {
        cut = i;
        break;
      }
    }
    return events.slice(0, cut).map((e) => ({ ...e }));
  };
}

/**
 * 继承原用户消息范围,包括已被压缩覆盖的早期要求,应用与父投影相同的最新编辑和排除。
 * 压缩与编辑引用原日志下标,不复制进已过滤的子日志。
 */
export function userMessagesOnly(): ContextScope {
  return ({ events, system }) => {
    const { edits, dropped } = editState(events);
    const inherited: AgentEvent[] = [];
    for (const [index, event] of history(events).entries()) {
      if (event.type === "session/start") inherited.push({ ...event, system });
      else if (event.type === "user/message" && !dropped.has(index))
        inherited.push({ ...event, text: edits.get(index)?.content ?? event.text });
    }
    return inherited;
  };
}

export const DEFAULT_SCOPES: ScopeRegistry = {
  taskOnly: {
    scope: taskOnly(),
    description:
      "a fresh context with only the system prompt and your brief. For self-contained subtasks with a clear boundary.",
  },
  fork: {
    scope: fork(),
    description:
      "inherits this whole conversation so far. For subtasks that cannot be understood without the background; costs about as much as this session.",
  },
  userMessagesOnly: {
    scope: userMessagesOnly(),
    description:
      "inherits all prior user messages, including compacted history, with current edits and exclusions applied. Omits tool results and assistant steps. For subtasks that need the user's requirements without the process.",
  },
};

// ---------- 类型注册表:子是哪一种专门的 agent,由父模型在调用时选 ----------

/**
 * 子类型:首次派发时解析自己的系统提示词、工具子集、模型、缺省范围与步数上限。
 * 每一项都可省略,省略即沿用父的;续聊取首次实际约束,不重新套注册表。
 */
export type SubagentType = {
  /** 给父模型看的说明:什么任务该派给这一类。 */
  description: string;
  /** 替换系统提示词;不给就沿用范围槽给出的(通常是父的)。 */
  system?: string;
  /** 工具子集(按名);不给就是父的全部工具。 */
  tools?: string[];
  /** 模型名;不给就用父的。需要组装者提供 modelFor。 */
  model?: string;
  /** 缺省范围;父模型调用时传 scope 可覆盖。 */
  scope?: string;
  /** 步数上限;不给就用全局的 maxSteps,再不给就不设上限。 */
  maxSteps?: number;
};
export type SubagentTypeRegistry = Record<string, SubagentType>;

export const DEFAULT_TYPES: SubagentTypeRegistry = {
  default: {
    description:
      "the same system prompt, tools and model as this session. Use when no specialised type fits.",
  },
};

// ---------- 运行方式槽:子怎么跑 ----------

export type SubagentRequest = {
  bindAgent?: (agent: Agent, resumed: boolean) => void;
  resumed?: boolean;
  beforeCompaction?: AgentOptions["beforeCompaction"];
  onCompaction?: AgentOptions["onCompaction"];
  onRun?: AgentOptions["onRun"];
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
  onContinuationError: (error: unknown) => void;
  active?: () => boolean;
  task: string;
  /** 调用方准备并持有的子日志;runner只借用,不创建或释放。 */
  log: EventLog;
  model: PreparedModel;
  effort?: EffortLevel;
  tools: Tool[];
  signal: AbortSignal;
  slots?: TurnDeps["slots"];
  /** 子的名字(审批提示与日志显示用)。 */
  agent?: string;
  /** 任务树由外层持有,runner只借用。 */
  sessions?: TaskSessions;
  /** 子日志一创建就交出去(界面据此实时订阅)。runner 实现应在开跑前调用。 */
  onLog?: (log: EventLog) => void;
};

/** 子的生命周期状态:running → completed / partial(被打断)/ stopped(终止策略叫停,可续聊)。 */
export type ChildStatus = "running" | "completed" | "partial" | "stopped";

/** 交给界面的子 agent 信息:子只是另一个数组,界面拿到日志即可订阅。 */
export type ChildInfo = {
  log: EventLog;
  /** 子的独立身份,续聊与会话文件名共用;不承担显示序号。 */
  id: string;
  task: string;
  /** 首次派发的上下文来源;续聊不重新应用范围槽。 */
  scope: string;
  type: string;
  /** 这次是续聊(同一子日志上再跑一次)。 */
  resumed: boolean;
  /** 父会话里 task 工具调用的 id,用来把子块挂到那一行下面。 */
  callId?: string;
  /** 从 1 起的序号。 */
  index: number;
  /** 运行状态,由 task 工具在结束时更新;界面按它画头部。 */
  state: { status: ChildStatus; reason?: string };
  run?: string;
  background?: boolean;
};

/** 返回契约:最终文本 + 完成状态 + 深挖句柄。所有 runner 实现必须产出同一形态。 */
export type SubagentResult = {
  text: string;
  status: "completed" | "partial" | "stopped";
  /** stopped 时终止策略给的理由。 */
  reason?: string;
  sessionPath?: string;
};

export type SubagentRunner = (req: SubagentRequest) => Promise<SubagentResult>;

/** 进程内递归实例化:子就是另一个 Agent。 */
export const inProcessRunner: SubagentRunner = async (req) => {
  const log = req.log;
  if (req.model.virtual)
    throw new Error(`Sub-agent model ${req.model.modelLocator} must be resolved before execution.`);
  req.onLog?.(log);
  if (req.signal.aborted)
    return { text: "", status: "partial", ...(log.path && { sessionPath: log.path }) };

  const continuationFailures: unknown[] = [];
  const agent = new Agent({
    ...(req.sessions && { tasks: req.sessions }),
    onContinuationError: (error) => {
      continuationFailures.push(error);
      req.onContinuationError(error);
    },
    active: () => !req.signal.aborted && req.active?.() !== false,
    log,
    provider: req.model.provider,
    resolveModel: () => ({
      ...req.model,
      ...(req.effort !== undefined && { effort: req.effort }),
    }),
    ...(req.effort !== undefined && { effort: req.effort }),
    tools: req.tools,
    ...(req.slots && { slots: req.slots }),
    ...(req.model.compaction && { compaction: req.model.compaction }),
    ...(req.beforeCompaction && { beforeCompaction: req.beforeCompaction }),
    ...(req.onCompaction && { onCompaction: req.onCompaction }),
    ...(req.onRun && { onRun: req.onRun }),
    ...(req.steeringMode && { steeringMode: req.steeringMode }),
    ...(req.followUpMode && { followUpMode: req.followUpMode }),
    ...(req.agent && { agent: req.agent }),
  });
  const onAbort = () => agent.interrupt();
  req.signal.addEventListener("abort", onAbort, { once: true });
  let failed = false;
  let primaryError: unknown;
  let result!: Omit<SubagentResult, "text">;
  const settled = (outcome: TurnOutcome): typeof result => {
    const path = log.path ? { sessionPath: log.path } : {};
    return outcome === "idle"
      ? { status: "completed", ...path }
      : outcome === "aborted"
        ? { status: "partial", ...path }
        : { status: "stopped", reason: outcome.stopped, ...path };
  };
  try {
    req.bindAgent?.(agent, req.resumed ?? false);
    result = settled(await agent.prompt(req.task));
  } catch (error) {
    failed = true;
    primaryError = error;
    // 请求失败时还有留言排着:Agent 已带着它接着跑。以接着跑的结果为准,否则后来做的工作会被报成失败。
    while (failed) {
      const next = agent.activityReceipt;
      if (next?.source !== "provider-continuation") break;
      try {
        result = settled(await next.completion);
        failed = false;
        // 前几次失败都已被这一次接替。
        continuationFailures.length = 0;
      } catch {
        // 这次的错误已由 onContinuationError 收进 continuationFailures。
      }
    }
  }
  try {
    await agent.waitForIdle();
    await req.sessions?.waitForIdle();
  } catch (error) {
    if (failed && error !== primaryError)
      primaryError = new AggregateError(
        [primaryError, error],
        "Sub-agent execution and cleanup failed",
      );
    else if (!failed) primaryError = error;
    failed = true;
  } finally {
    req.signal.removeEventListener("abort", onAbort);
  }
  for (const error of continuationFailures) {
    if (!failed) {
      failed = true;
      primaryError = error;
    } else if (error !== primaryError)
      primaryError = new AggregateError([primaryError, error], "Sub-agent activities failed");
  }
  if (failed) throw primaryError;
  return { ...result, text: lastAssistantText(log.events) };
};

// ---------- 用户写给运行中子 agent 的话 ----------

/** 用户在任务面板写的话按留言编号认:同在子日志里的简报、计划复述与扩展代发的消息不带这个前缀。 */
const NOTE_ID = "task-user-";
/** 父结果里每条原文最多带这么多字符;全文在子日志里。 */
const NOTE_CHARS = 2000;
const NOTE_LEAD = "the user also told this sub-agent";

export function isUserNote(event: AgentEvent): boolean {
  return event.type === "user/message" && event.inputId?.startsWith(NOTE_ID) === true;
}

/** 日志 index 处的留言被哪次请求读到:之后第一条回答的那次请求(留言只在两次请求之间入日志)。没有就是没送到。 */
function readBy(events: readonly AgentEvent[], index: number): number | undefined {
  for (let i = index + 1; i < events.length; i++) {
    const event = events[i];
    if (event?.type === "assistant/message" && event.request !== undefined) return event.request;
  }
  return undefined;
}

/**
 * 这次运行里子 agent 读到的用户原话,写成父结果末尾的一句;没有就是 undefined。
 * 上一次运行停在步数上限、没来得及读的,算在读到它的这一次。只看子日志自己的部分:继承历史里的是别人的。
 */
function notesSentence(log: EventLog, run: string): string | undefined {
  const { events } = log;
  const start = events.findIndex((event) => event.type === "task/start" && event.run === run);
  const quoted: string[] = [];
  for (let i = ownEventsStart(log); i < events.length; i++) {
    const event = events[i];
    if (event?.type !== "user/message" || !isUserNote(event)) continue;
    if ((readBy(events, i) ?? -1) <= start) continue;
    // 引号与换行转义,边界明确,整句占一行。按码点切,不切开一个字。
    const chars = Array.from(event.text);
    quoted.push(
      chars.length > NOTE_CHARS
        ? `${JSON.stringify(chars.slice(0, NOTE_CHARS).join(""))} (first ${NOTE_CHARS} of ${chars.length} characters)`
        : JSON.stringify(event.text),
    );
  }
  return quoted.length ? `While it ran, ${NOTE_LEAD}: ${quoted.join("; ")}.` : undefined;
}

function lastAssistantText(events: readonly AgentEvent[]): string {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "assistant/message" && e.text.trim()) return e.text.trim();
  }
  return "";
}

// ---------- task 工具:把上面的槽组装成一个模型可调用的能力 ----------

export type TaskToolOptions = {
  steeringMode?: QueueMode | (() => QueueMode);
  followUpMode?: QueueMode | (() => QueueMode);
  onContinuationError: (error: unknown) => void;
  active?: () => boolean;
  /** 可重新解析的模型定位符与本次实际执行预算一起交付。 */
  model: ResolvedModel | (() => ResolvedModel);
  /** 每次派发装配自己的资源,结束时释放。数组适用于无状态的内核工具。 */
  tools: Tool[] | ((log: EventLog, signal: AbortSignal) => Promise<ChildTools>);
  runner?: SubagentRunner;
  scopes?: ScopeRegistry;
  defaultScope?: string;
  /** 类型注册表,叠在内置的 default 之上。 */
  types?: SubagentTypeRegistry;
  defaultType?: string;
  /** 解析模型选择与实际定位符;续聊用首次定位符查找,不能再按裸模型名改选供应商。 */
  modelFor?: (
    model: string,
    request: ModelResolveRequest,
  ) => ResolvedModel | Promise<ResolvedModel>;
  /** 给了就要求子以符合此 schema 的 JSON 收尾,并校验后随结果返回。 */
  outputSchema?: TSchema;
  /** 嵌套深度:1(缺省)= 子没有 task 工具;2 = 子有,孙没有。续聊保留首次剩余层数,当前不足则报错。 */
  depth?: number;
  /** 本工具所在层级,根会话的 task 工具是 1;嵌套时由上一层填。 */
  level?: number;
  /**
   * 父的策略槽。给函数则每次派活时取,会话中切换审批或执行策略对之后派出的子同样生效。
   * 子沿用父的执行、插话、审批、终止(除非类型或 maxSteps 另给)与组装槽。
   */
  slots?: TurnDeps["slots"] | (() => TurnDeps["slots"] | undefined);
  /** 子每次运行的步数上限缺省;类型可覆盖,再沿用父的数值限制。不是累计预算。 */
  maxSteps?: number;
  /** 子 agent 一开跑就通知:界面订阅子日志,实时显示。 */
  onChild?: (child: ChildInfo) => void;
  /** 观察所有层已准备好的日志;日志寿命仍归TaskSessions,不依赖界面是否展示。 */
  onLog?: (log: EventLog) => void;
};

export type ChildTools = {
  tools: Tool[];
  bindAgent?: (agent: Agent, resumed: boolean) => void;
  beforeCompaction?: AgentOptions["beforeCompaction"];
  onCompaction?: AgentOptions["onCompaction"];
  onRun?: AgentOptions["onRun"];
  /** 工厂为这个子日志创建的前置函数;缺省表示该实例没有,不回退父工厂闭包。 */
  beforeToolCall?: BeforeToolCall;
  /** 后置函数与工具共用本实例资源;缺省同样不能回退父工厂闭包。 */
  afterToolCall?: AfterToolCall;
  /**
   * 随这个实例创建的请求侧槽:上下文变换、线路改写与观察、流通知。
   * 给了这个对象(哪怕是空的),这四个槽就只用它里面的,不回退父实例的闭包;不给则沿用父的。
   */
  requestSlots?: Pick<
    NonNullable<TurnDeps["slots"]>,
    "assemble" | "providerRequest" | "providerResponse" | "stream"
  >;
  dispose(): Promise<void>;
  /** 从本轮组合创建下一层资源,不重新读取根会话的开关。 */
  fork?: (log: EventLog) => Promise<ChildTools>;
};

/** task 工具对象:描述分段,suffix 是注册表生成的类型与范围列表,任何风格都附在末尾。 */
export type TaskTool = Tool & { describe: DescriptionParts };

const IDENTITY_SCHEMA = Type.Object({
  id: Type.String(),
  type: Type.String(),
  scope: Type.String(),
  model: Type.String({ pattern: "\\S" }),
  effort: Type.Optional(Type.Union(EFFORT_LEVELS.map((effort) => Type.Literal(effort)))),
  tools: Type.Array(Type.String(), { uniqueItems: true }),
  maxSteps: Type.Union([Type.Number(), Type.Null()]),
  remainingDepth: Type.Integer({ minimum: 0 }),
  /** 开出时的显示序号(sub #N);第三十五代之前的记录没有。 */
  index: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type ChildIdentity = Static<typeof IDENTITY_SCHEMA>;

/** 子会话日志里的身份事件;继承来的身份带 inherited。 */
export function isIdentity(event: AgentEvent): event is Extract<AgentEvent, { type: "ext/event" }> {
  return event.type === "ext/event" && event.source === "subagent" && event.kind === "identity";
}

/**
 * 同一父会话下各直接子会话的显示序号(从 1 起),按下标对应 children;排不上的(既无身份事件也无运行)为 undefined。
 * 身份事件里记着序号的就用它,别的子会话文件不在了也不改号。没记的旧日志按各自第一条非继承身份事件的时间排,
 * 没有身份事件的按第一次 task/start 的时间,同一时刻按 id。
 * 卡片、/tasks、检视器标签、时间线与导出都用它,只读日志里已有的事实。
 */
export function childDisplayOrder(
  children: readonly (readonly AgentEvent[])[],
): (number | undefined)[] {
  const keys = children.flatMap((events, index) => {
    const identity = events.find((e) => isIdentity(e) && e.payload?.inherited !== true);
    const start = events.find((e) => e.type === "task/start");
    const head = identity ?? start;
    if (!head) return [];
    const time = Date.parse(head.at);
    const id =
      identity?.type === "ext/event" && typeof identity.payload?.id === "string"
        ? identity.payload.id
        : start?.type === "task/start"
          ? start.id
          : "";
    const recorded = identity?.type === "ext/event" ? identity.payload?.index : undefined;
    return [
      {
        index,
        time: Number.isFinite(time) ? time : Number.POSITIVE_INFINITY,
        id,
        recorded: typeof recorded === "number" ? recorded : undefined,
      },
    ];
  });
  keys.sort((a, b) => a.time - b.time || (a.id < b.id ? -1 : a.id > b.id ? 1 : a.index - b.index));
  const numbers: (number | undefined)[] = children.map(() => undefined);
  keys.forEach((key, rank) => {
    numbers[key.index] = key.recorded ?? rank + 1;
  });
  return numbers;
}

/** 读不了的子会话文件:文件在,记录读不全。 */
export interface UnreadableChild {
  id: string;
  path: string;
  reason: string;
}

/** 说明一行,界面、一次性模式与导出共用;原因里已有文件与行号。显示前由调用方去掉终端控制。 */
export function unreadableChildNotice(child: UnreadableChild): string {
  return `Sub-session ${child.id} left out, its file could not be read: ${child.reason}`;
}

export function isSubagentLog(log: EventLog): boolean {
  return log.events.some((event) => isIdentity(event) && event.payload?.inherited !== true);
}

export function childIdentity(log: EventLog, id: string): ChildIdentity {
  const own = log.events.filter((event) => isIdentity(event) && event.payload?.inherited !== true);
  const event = own[0];
  if (own.length !== 1 || !event || !isIdentity(event))
    throw new Error(
      `Sub-agent ${id} has no original execution identity; its log can be viewed, but it cannot be resumed.`,
    );
  if (
    !Value.Check(IDENTITY_SCHEMA, event.payload) ||
    event.payload.id !== id ||
    event.payload.tools.includes("task") !== event.payload.remainingDepth > 0
  )
    throw new Error(`Sub-agent ${id} has an invalid execution identity; it cannot be resumed.`);
  return event.payload;
}

/** 已找到的自身身份下标;身份写下后不再移动,之后每帧读不重扫。 */
const ownStarts = new WeakMap<EventLog, number>();

/**
 * 子日志里自己那一段的起点:自己的身份事件。之前是派发时复制的继承历史(fork 连父的请求与用量一起复制),
 * 不能再算一次。还没有身份(准备中)时是日志长度,即自己的部分为空。
 */
export function ownEventsStart(log: EventLog): number {
  const known = ownStarts.get(log);
  if (known !== undefined) return known;
  const index = log.events.findIndex(
    (event) => isIdentity(event) && event.payload?.inherited !== true,
  );
  if (index < 0) return log.events.length;
  ownStarts.set(log, index);
  return index;
}

export type SessionSpendRow = {
  log: EventLog;
  /** 子会话的身份;主会话没有。 */
  child?: { id: string; type: string };
  totals: UsageTotals;
};

/**
 * 会话树的用量与花费:主日志整份,子日志只算自己那一段。花费上限、状态栏与 /inspect usage 读同一个数。
 * 范围是本进程打开着的日志:主会话加本进程跑过或续过的子会话;只在磁盘上的旧子会话不在内。
 * estimate 优先完整估算,有请求缺用量时用已知小计;估算不出来时是 NaN(上限按“到了”处理,不当作零花费放行):
 * 某份日志有请求正常返回却不带用量、它自己又没有一个请求报过用量(那个供应商不回 usage),或有请求的模型查不到价格。
 * 按日志判断:子会话可以用别的供应商,主会话报过用量不能替它作证。失败或被打断的请求没有返回事实,不算“不回用量”。
 */
export function sessionSpend(
  root: EventLog,
  logs: readonly EventLog[],
  priceFor: (model: string) => Price | undefined,
): { rows: SessionSpendRow[]; estimate: number } {
  const rows: SessionSpendRow[] = [];
  let total = 0;
  let blind = false;
  let unpriced = false;
  for (const log of new Set([root, ...logs])) {
    const from = log === root ? 0 : ownEventsStart(log);
    const totals = logUsage(log, priceFor, from);
    const identity = log === root ? undefined : log.events[from];
    rows.push({
      log,
      totals,
      ...(identity?.type === "ext/event" && {
        child: { id: String(identity.payload.id), type: String(identity.payload.type) },
      }),
    });
    total += totals.cost ?? totals.knownCost ?? 0;
    blind ||= totals.unreported === true && totals.knownCost === undefined;
    unpriced ||= totals.unpriced === true;
  }
  return { rows, estimate: unpriced || blind ? Number.NaN : total };
}

const DESCRIPTION: Omit<DescriptionParts, "suffix"> = {
  core:
    "Delegate a bounded subtask to a sub-agent that runs in its own context and returns only its final reply; its intermediate steps stay out of this conversation. " +
    "Foreground runs wait for the final reply. Set background:true to keep working while it runs; its acknowledgement is not the result. The final report arrives automatically, so do not repeatedly poll. Use action status, wait or cancel with the exact run id only when needed. " +
    "The reply ends with the sub-agent id and its session log path; call task again with resume set to that id to give the same sub-agent a follow-up. " +
    "Follow-ups keep its original type, model, tool allowlist, delegation depth and per-run step limit; unavailable original resources cause an error. " +
    "A sub-agent stopped by a step limit returns its work so far and can be resumed the same way.",
  guidance:
    "Good for research, search and verification that reads a lot; not for edits that depend on decisions being made here. " +
    "The brief must state the goal, the expected output format, which tools and sources to use, and the boundary of the task; ask for large results to be written to a file and the path returned. " +
    "Read the session log when you need details. The user can inspect tasks and their replies; still summarise what matters in your final response.",
  rules:
    "NEVER delegate a lookup you can do with one read or grep call. NEVER redo work you delegated; use the result. " +
    "ALWAYS state in the brief whether the sub-agent should change files or only investigate.",
};

export type TaskRun = {
  run: string;
  id: string;
  task: string;
  scope: string;
  type: string;
  background: boolean;
  /** 从父原事实派生,不是第二份投递状态。 */
  reported: boolean;
  status:
    | "preparing"
    | "running"
    | "finalizing"
    | "stopping"
    | "completed"
    | "partial"
    | "stopped"
    | "failed"
    | "unknown";
  startedAt: string;
  endedAt?: string;
  durationMs?: number;
  reason?: string;
  text?: string;
  sessionPath?: string;
  parentPath?: string;
  /** 此刻写给它的话能赶上下一次请求;不能时没有这个字段。 */
  accepting?: true;
  /** 用户在本进程里写给这次运行的话。waiting = 还没被一次请求读到;missed = 运行结束时仍没读到。 */
  messages?: { text: string; state: "waiting" | "read" | "missed" }[];
};

/** 准备、执行和资源收尾都尚未交付终态;所有宿主共用这一分类。 */
export function isActiveTask(run: Pick<TaskRun, "status">): boolean {
  return ["preparing", "running", "finalizing", "stopping"].includes(run.status);
}

type OwnedRun = {
  snapshot: TaskRun;
  origin: number;
  controller: AbortController;
  completion: Promise<void>;
  settled: boolean;
  accepted: boolean;
  child?: TaskSessions;
  outcome?: SubagentResult["status"];
  /** 已入队的用户原话,只供界面说明送到没有;内容与送达的事实在子日志里。 */
  notes: { id: string; text: string }[];
};

/** 一份会话及其子孙日志的持有者,跨工具重建复用;最终保存和释放由宿主政策决定。 */
export class TaskSessions {
  private children = new Map<string, TaskSessions>();
  private archived = new Map<string, TaskSessions>();
  private unread: UnreadableChild[] = [];
  private preparing = new Set<string>();
  /** 仅供当前持有者展示;身份不由计数分配,重建持有者也不重新分配身份。 */
  private counter = 0;
  /** 本会话给子会话写下的上一条身份事件的时刻(毫秒)。 */
  private lastIdentityAt = 0;
  private displayIndex = 0;
  private running = false;
  private readonly root: TaskSessions;
  private readonly runningTasks = new Map<string, OwnedRun>();
  private readonly listeners = new Set<() => void>();
  private maximum = 20;
  private mode: "continue" | "notify" = "continue";
  private attached?: { agent: Agent; ready?: () => boolean };

  constructor(
    readonly log: EventLog,
    private retained?: Pick<SessionLogOwner, "findRetired" | "adopt" | "release">,
    root?: TaskSessions,
    private sourcePath: string | undefined = log.path,
  ) {
    this.root = root ?? this;
    // 恢复只取得已有事实的持有权;绝不据start重跑任务。
    if (!this.sourcePath) return;
    const prefix = `${basename(this.sourcePath).replace(/\.jsonl$/, "")}-`;
    let files: string[];
    try {
      files = readdirSync(dirname(this.sourcePath));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const file of files) {
      if (!file.startsWith(prefix) || !file.endsWith(".jsonl")) continue;
      const id = file.slice(prefix.length, -6);
      if (!/^sub-(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(id)) continue;
      const path = join(dirname(this.sourcePath), file);
      const held = retained?.findRetired(path);
      if (held) {
        this.children.set(id, new TaskSessions(held, retained, this.root, path));
        continue;
      }
      // 读不了的子日志不挡父会话:父会话的上下文只来自父日志。记下原因给界面说明,不读它的下级,不改文件。
      let log: EventLog;
      try {
        log = EventLog.load(path);
      } catch (error) {
        this.unread.push({ id, path, reason: errorMessage(error) });
        continue;
      }
      this.archived.set(id, new TaskSessions(log, retained, this.root, path));
    }
    // 已有子会话按同一规则定序号,本进程新开的从用过的最大号之后接着编。
    // 文件不在了的子会话也占过号:task 结果里写着每个子会话的 id,父日志总是完整的。
    const used = new Set<string>();
    for (const event of this.log.events)
      if (event.type === "tool/result" && event.name === "task")
        for (const [, id] of contentText(event.content).matchAll(
          /(?:^Sub-agent: |resume: ")(sub-[0-9a-f-]+)/gm,
        ))
          used.add(id as string);
    this.counter = used.size;
    const known = this.childSessions();
    childDisplayOrder(known.map((child) => child.log.events)).forEach((number, index) => {
      const child = known[index];
      if (child && number !== undefined) {
        child.displayIndex = number;
        this.counter = Math.max(this.counter, number);
      }
    });
  }

  configure(options: { maxConcurrent?: number; completion?: "continue" | "notify" }): void {
    if (options.maxConcurrent !== undefined) {
      if (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1)
        throw new Error("Sub-agent concurrency must be a positive integer");
      this.root.maximum = options.maxConcurrent;
    }
    if (options.completion !== undefined) this.root.mode = options.completion;
    this.changed();
  }

  get completion(): "continue" | "notify" {
    return this.root.mode;
  }

  get maxConcurrent(): number {
    return this.root.maximum;
  }

  logFor(run: string): EventLog | undefined {
    const live = this.find(run);
    if (live?.child) return live.child.log;
    return this.allKnown().find((owner) =>
      owner.log.events.some((event) => event.type === "task/start" && event.run === run),
    )?.log;
  }

  attach(agent: Agent, options: { ready?: () => boolean } = {}): void {
    this.attached = { agent, ...options };
  }

  get ready(): boolean {
    return this.attached?.ready?.() !== false;
  }

  subscribe(listener: () => void): () => void {
    this.root.listeners.add(listener);
    return () => this.root.listeners.delete(listener);
  }

  private all(): TaskSessions[] {
    return [this, ...Array.from(this.children.values()).flatMap((child) => child.all())];
  }

  /** 直接子会话:打开时从磁盘读到的与本进程开的,同一个只算一份。 */
  childSessions(): TaskSessions[] {
    return [...new Map([...this.archived, ...this.children]).values()];
  }

  private allKnown(): TaskSessions[] {
    return [this, ...this.childSessions().flatMap((child) => child.allKnown())];
  }

  private changed(): void {
    // 收尾、订阅和模型回调可能同步重入;唤醒在现有活动完成提交后再检查。
    queueMicrotask(() => {
      for (const owner of this.root.all()) owner.attached?.agent.backgroundChanged();
      for (const listener of this.root.listeners) listener();
    });
  }

  get busy(): boolean {
    return this.all().some((owner) => [...owner.runningTasks.values()].some((run) => !run.settled));
  }

  get pendingReports(): boolean {
    return this.all().some((owner) => owner.reportCandidates().length > 0);
  }

  runs(): TaskRun[] {
    const runs = new Map<string, TaskRun>();
    for (const owner of this.allKnown()) {
      if (owner !== this) {
        let identity: ChildIdentity;
        try {
          const event = owner.log.events.find(
            (event) => isIdentity(event) && event.payload.inherited !== true,
          );
          if (!event || !isIdentity(event)) continue;
          identity = childIdentity(owner.log, String(event.payload.id));
        } catch {
          continue;
        }
        for (const event of owner.log.events) {
          if (event.type === "task/start" && event.id === identity.id) {
            runs.set(event.run, {
              run: event.run,
              id: event.id,
              task: event.task,
              scope: event.scope,
              type: event.agentType,
              background: event.background,
              reported: this.allKnown().some((parent) => parent.wasDelivered(event.run)),
              status: "unknown",
              startedAt: event.at,
              ...(owner.sourcePath && { sessionPath: owner.sourcePath }),
              ...(event.parentPath && { parentPath: event.parentPath }),
              reason:
                "No recorded outcome is available in this log snapshot. The task may have been interrupted or may be running elsewhere; no automatic retry was performed.",
            });
          } else if (event.type === "task/end" && event.id === identity.id) {
            const run = runs.get(event.run);
            if (run) {
              const { reason: _old, ...base } = run;
              runs.set(event.run, {
                ...base,
                status: event.status,
                text: event.text,
                endedAt: event.at,
                durationMs: event.durationMs,
                ...(event.reason && { reason: event.reason }),
              });
            }
          }
        }
      }
    }
    // 先投影所有日志,最后覆盖尚由本进程持有的活动,不能把活run的start当旧unknown。
    for (const owner of this.all())
      for (const run of owner.runningTasks.values())
        runs.set(run.snapshot.run, {
          ...run.snapshot,
          reported: owner.wasDelivered(run.snapshot.run),
          ...(this.receiver(run) && { accepting: true as const }),
          ...(run.notes.length && { messages: this.noteStates(run) }),
        });
    return [...runs.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  private find(run: string): OwnedRun | undefined {
    for (const owner of this.all()) {
      const found = owner.runningTasks.get(run);
      if (found) return found;
    }
  }

  /** 这次运行里正在工作的 Agent:它的留言队列还会在下一次请求前排空。 */
  private receiver(owned: OwnedRun): Agent | undefined {
    if (owned.settled || owned.controller.signal.aborted) return undefined;
    const agent = owned.child?.attached?.agent;
    return agent?.activityReceipt?.phase === "working" && !agent.stopping ? agent : undefined;
  }

  private noteStates(owned: OwnedRun): NonNullable<TaskRun["messages"]> {
    const events = owned.child?.log.events ?? [];
    return owned.notes.map(({ id, text }) => {
      const at = events.findIndex((event) => event.type === "user/message" && event.inputId === id);
      const read = at >= 0 && readBy(events, at) !== undefined;
      return { text, state: read ? "read" : owned.settled ? "missed" : "waiting" };
    });
  }

  /**
   * 把用户的话放进运行中子 agent 自己的留言队列,在它下一次请求前送到。
   * 返回没有送的原因;undefined 是已入队,后来读到没有看 runs() 的 messages。
   */
  send(run: string, text: string): string | undefined {
    const owned = this.find(run);
    if (!owned || owned.settled) return "the sub-agent has already finished";
    if (owned.controller.signal.aborted) return "the sub-agent is stopping";
    if (owned.snapshot.status === "preparing") return "the sub-agent is still starting";
    const agent = this.receiver(owned);
    if (!agent) return "the sub-agent is finishing";
    const id = `${NOTE_ID}${randomUUID()}`;
    try {
      const { paused } = agent.enqueue(text, { inputId: id });
      if (paused) {
        agent.removePending(id);
        return "the sub-agent is finishing";
      }
    } catch (error) {
      return errorMessage(error);
    }
    owned.notes.push({ id, text });
    this.changed();
    return undefined;
  }

  cancel(run: string): void {
    const owned = this.find(run);
    if (!owned) {
      if (this.runs().some((item) => item.run === run)) return;
      throw new Error(`Unknown task run "${run}"`);
    }
    if (owned.settled || owned.controller.signal.aborted) return;
    owned.snapshot.status = "stopping";
    owned.controller.abort();
    owned.child?.stopAll();
    this.changed();
  }

  stopAll(): void {
    this.attached?.agent.pauseBackground();
    for (const owner of this.all()) {
      owner.attached?.agent.pauseBackground();
      for (const run of owner.runningTasks.values()) this.cancel(run.snapshot.run);
    }
  }

  async waitForIdle(): Promise<void> {
    const failures: unknown[] = [];
    while (true) {
      const work = this.all().flatMap((owner) =>
        [...owner.runningTasks.values()].filter((run) => !run.settled).map((run) => run.completion),
      );
      if (work.length) await Promise.all(work);
      for (const owner of this.all()) {
        try {
          await owner.attached?.agent.waitForIdle();
        } catch (error) {
          if (!failures.includes(error)) failures.push(error);
        }
      }
      // 等旧completion的期间仍可能登记父自动后继;子已结束不代表整树已空闲。
      if (!this.busy && this.all().every((owner) => !owner.attached?.agent.running)) break;
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Task tree activities failed");
  }

  private wasDelivered(run: string): boolean {
    return this.log.events.some((event, index) => {
      if (event.type === "task/report") return event.run === run;
      if (
        event.type !== "tool/result" ||
        event.name !== "task" ||
        event.executionEvent === undefined ||
        event.executionEvent >= index
      )
        return false;
      const execution = this.log.events[event.executionEvent];
      return (
        execution?.type === "tool/executed" &&
        execution.name === event.name &&
        execution.callId === event.callId &&
        execution.callEvent === event.callEvent &&
        execution.details !== null &&
        typeof execution.details === "object" &&
        !Array.isArray(execution.details) &&
        execution.details.importedRun === run
      );
    });
  }

  private reportCandidates(): OwnedRun[] {
    return [...this.runningTasks.values()].filter(
      (run) =>
        run.snapshot.background &&
        run.accepted &&
        run.settled &&
        !this.wasDelivered(run.snapshot.run),
    );
  }

  /** 只在父自己的安全位置调用。执行终态不能直接改变父路线。 */
  deliver(agent: Agent): number {
    if (this.attached?.agent !== agent || !agent.active || !this.ready || agent.storagePaused)
      return 0;
    // 每个安全位置都会来问,通常没有要交的报告:先看有没有,再扫历史。
    const candidates = this.reportCandidates();
    if (!candidates.length) return 0;
    const route = history(this.log.events);
    const dropped = editState(this.log.events).dropped;
    let count = 0;
    for (const run of candidates) {
      if (!route.has(run.origin) || dropped.has(run.origin)) continue;
      const snapshot = run.snapshot;
      if (
        snapshot.status === "unknown" ||
        snapshot.status === "preparing" ||
        snapshot.status === "running" ||
        snapshot.status === "finalizing" ||
        snapshot.status === "stopping"
      )
        continue;
      this.log.append({
        type: "task/report",
        at: now(),
        run: snapshot.run,
        id: snapshot.id,
        status: snapshot.status,
        text: snapshot.reason
          ? `${snapshot.reason}\n\nOutput so far:\n${snapshot.text || "No final reply was produced."}`
          : snapshot.text || "No final reply was produced.",
        ...(snapshot.sessionPath && { sessionPath: snapshot.sessionPath }),
      });
      count++;
    }
    if (count) this.changed();
    return count;
  }

  logs(): EventLog[] {
    return [this.log, ...Array.from(this.children.values()).flatMap((child) => child.logs())];
  }

  /**
   * 新子会话身份事件的时刻:同一个父会话下严格递增。显示序号按这个时刻排(childDisplayOrder),
   * 并行派发的两个子会话常落在同一毫秒,不错开就只能按随机的 id 决胜,与卡片当时的先后对不上。
   */
  private identityAt(): string {
    this.lastIdentityAt = Math.max(Date.now(), this.lastIdentityAt + 1);
    return new Date(this.lastIdentityAt).toISOString();
  }

  /** 打开时读不了的子会话文件,含各级子会话之下的。只在内存里;文件修好后重新打开会话就回来。 */
  unreadable(): UnreadableChild[] {
    return this.allKnown().flatMap((owner) => owner.unread);
  }

  /** 直接子会话的日志:打开时从磁盘读到的与本进程开的,同一身份取本进程那份。只读,不重新读盘。 */
  childLogs(): EventLog[] {
    return this.childSessions().map((child) => child.log);
  }

  /** 子会话的显示序号:直接子会话是 N,它派出的第 M 个是 N.M,逐级类推;不在这棵树里或还没开跑时为 undefined。 */
  displayNumber(id: string): string | undefined {
    const child = this.children.get(id) ?? this.archived.get(id);
    if (child) return child.displayIndex > 0 ? String(child.displayIndex) : undefined;
    for (const known of this.childSessions()) {
      const inner = known.displayIndex > 0 ? known.displayNumber(id) : undefined;
      if (inner) return `${known.displayIndex}.${inner}`;
    }
    return undefined;
  }

  tool(opts: TaskToolOptions): TaskTool {
    const sessions = this;
    const parent = this.log;
    const children = this.children;
    const preparing = this.preparing;
    const scopes = opts.scopes ?? DEFAULT_SCOPES;
    const scopeNames = Object.keys(scopes);
    const defaultScope = opts.defaultScope ?? scopeNames[0] ?? "taskOnly";
    if (!scopes[defaultScope]) throw new Error(`default scope "${defaultScope}" is not registered`);
    const types: SubagentTypeRegistry = { ...DEFAULT_TYPES, ...opts.types };
    const typeNames = Object.keys(types);
    const defaultType = opts.defaultType ?? "default";
    if (!types[defaultType]) throw new Error(`default type "${defaultType}" is not registered`);
    const runner = opts.runner ?? inProcessRunner;
    const depth = opts.depth ?? 1;
    const level = opts.level ?? 1;

    const list = (names: string[], reg: Record<string, { description: string }>, def: string) =>
      names
        .map((n) => `- ${n}${n === def ? " (default)" : ""}: ${reg[n]?.description ?? ""}`)
        .join("\n");
    const registryText =
      `Sub-agent types (type parameter):\n${list(typeNames, types, defaultType)}\n\n` +
      `Context scopes (scope parameter; a type may set its own default):\n${list(scopeNames, scopes, defaultScope)}`;

    const parentSlots = () => (typeof opts.slots === "function" ? opts.slots() : opts.slots);

    const describe: DescriptionParts = { ...DESCRIPTION, suffix: registryText };
    const tool = defineTool({
      name: "task",
      modelOnly: true,
      description: composeDescription(describe, "explain"),
      parameters: Type.Object({
        task: Type.Optional(
          Type.String({
            description:
              "The brief: goal, output format, tools and sources to use, boundary of the task. Required for a new run or follow-up.",
          }),
        ),
        background: Type.Optional(
          Type.Boolean({
            description:
              "Return after preparation and keep this run working independently. Its final report is delivered automatically; do not repeatedly poll.",
          }),
        ),
        action: Type.Optional(
          Type.Union([Type.Literal("status"), Type.Literal("wait"), Type.Literal("cancel")]),
        ),
        run: Type.Optional(
          Type.String({
            description:
              "Exact run id from a task acknowledgement; required for status, wait and cancel.",
          }),
        ),
        type: Type.Optional(
          Type.Union(
            typeNames.map((n) => Type.Literal(n)),
            {
              description: `Type for a new sub-agent; default ${defaultType}. Follow-ups keep the original type and reject a different one.`,
            },
          ),
        ),
        scope: Type.Optional(
          Type.Union(
            scopeNames.map((n) => Type.Literal(n)),
            {
              description: `Context inherited by a new sub-agent; default ${defaultScope}. Ignored on resume, which keeps the existing history.`,
            },
          ),
        ),
        resume: Type.Optional(
          Type.String({
            description:
              "Exact sub-agent id from an earlier task result; continue with this brief as a follow-up, keeping its history",
          }),
        ),
      }),
      async execute(args, ctx) {
        if (args.action) {
          if (!args.run) throw new Error("An exact task run is required for this action");
          if (args.action === "cancel") sessions.cancel(args.run);
          const live = sessions.find(args.run);
          if (args.action === "wait" && live && !live.settled)
            await waitForRun(live.completion, ctx.signal);
          const run = sessions.runs().find((run) => run.run === args.run);
          if (!run) throw new Error(`Unknown task run "${args.run}"`);
          const imported = args.action === "wait" && !isActiveTask(run) && run.status !== "unknown";
          return {
            ...textResult(taskStatusText(run, imported)),
            ...(imported && { details: { importedRun: run.run } }),
            ...(run.status === "failed" && { isError: true }),
          };
        }
        const brief = args.task;
        if (!brief?.trim()) throw new Error("A task brief is required");
        if (args.run)
          throw new Error("Use action with an exact run, or resume with a sub-agent id");
        if (ctx.signal.aborted) throw new Error("Task preparation was interrupted");
        const used = sessions.root
          .all()
          .reduce(
            (count, owner) =>
              count + [...owner.runningTasks.values()].filter((run) => !run.settled).length,
            0,
          );
        if (used >= sessions.root.maximum)
          throw new Error(
            `Concurrent sub-agent limit reached (${sessions.root.maximum}); wait for an existing run to finish before starting another. Do not repeatedly retry.`,
          );
        const controller = new AbortController();
        const parentAbort = () => controller.abort(ctx.signal.reason);
        ctx.signal.addEventListener("abort", parentAbort, { once: true });
        let resolveStarted!: () => void;
        let rejectStarted!: (error: unknown) => void;
        let resolveCompletion!: () => void;
        const ready = new Promise<void>((resolve, reject) => {
          resolveStarted = resolve;
          rejectStarted = reject;
        });
        // 前台调用也可能准备失败,两个等待分支都明确接收错误。
        void ready.catch(() => {});
        let started = false;
        const owned: OwnedRun = {
          snapshot: {
            run: `run-${randomUUID()}`,
            id: args.resume ?? `sub-${randomUUID()}`,
            task: brief,
            scope: args.scope ?? defaultScope,
            type: args.type ?? defaultType,
            background: args.background === true,
            reported: false,
            status: "preparing",
            startedAt: now(),
            ...(parent.path && { parentPath: parent.path }),
          },
          origin: ctx.callEvent ?? history(parent.events).position,
          controller,
          completion: new Promise<void>((resolve) => {
            resolveCompletion = resolve;
          }),
          settled: false,
          accepted: false,
          notes: [],
        };
        sessions.runningTasks.set(owned.snapshot.run, owned);
        sessions.changed();
        let value: ToolResult | undefined;
        let failed = false;
        let failure: unknown;
        const perform = async (): Promise<ToolResult> => {
          const parentPath = parent.path;
          const pathFor = (id: string) =>
            parentPath ? `${parentPath.replace(/\.jsonl$/, "")}-${id}.jsonl` : undefined;
          let id: string;
          let log: EventLog | undefined;
          let child: TaskSessions | undefined;
          let opened = false;
          const resumed = !!args.resume;
          if (args.resume) {
            id = args.resume;
            if (preparing.has(id))
              throw new Error(`Sub-agent ${id} is still preparing; wait for its result.`);
            const known = children.get(id);
            if (known?.running)
              throw new Error(`Sub-agent ${id} is still running; wait for its result.`);
            if (known) {
              child = known;
              log = known.log;
            } else {
              const path = pathFor(id);
              if (!/^sub-(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(id) || !path)
                throw new Error(
                  `Unknown sub-agent id "${id}". Ids come from earlier task results in this session.`,
                );
              log = sessions.retained?.findRetired(path);
              if (!log) {
                if (!existsSync(path))
                  throw new Error(
                    `Unknown sub-agent id "${id}". Ids come from earlier task results in this session.`,
                  );
                log = EventLog.load(path, { attach: true });
                opened = true;
              }
            }
          } else {
            // 父历史复制后仍含原句柄;独立身份不能由新父路径下的局部计数重新分配。
            id = owned.snapshot.id;
          }

          let resources: ChildTools | undefined;
          let info: ChildInfo | undefined;
          let record: TaskSessions | undefined;
          let res: SubagentResult;
          preparing.add(id);
          try {
            if (log && !child) {
              child = new TaskSessions(log, sessions.retained, sessions.root);
              // 续聊打开时已在磁盘上的子会话:沿用它的序号。
              child.displayIndex = sessions.archived.get(id)?.displayIndex ?? 0;
              children.set(id, child);
              // 先在同步边界接回整棵树；后续异步准备期间保存重试不能释放这些写入者。
              if (sessions.retained)
                for (const source of child.logs()) sessions.retained.adopt(source);
            }
            const identity = resumed && log ? childIdentity(log, id) : undefined;
            if (identity && args.type !== undefined && args.type !== identity.type)
              throw new Error(
                `Sub-agent ${id} was created with type "${identity.type}"; it cannot resume as "${args.type}".`,
              );
            const typeName = identity?.type ?? args.type ?? defaultType;
            const type = identity ? undefined : types[typeName];
            if (!identity && !type)
              throw new Error(
                `Unknown sub-agent type "${typeName}"; one of: ${typeNames.join(", ")}`,
              );
            const scopeName = identity?.scope ?? args.scope ?? type?.scope ?? defaultScope;
            const entry = scopes[scopeName];
            if (!identity && !entry)
              throw new Error(`Unknown scope "${scopeName}"; one of: ${scopeNames.join(", ")}`);

            if (!Number.isFinite(depth) || !Number.isFinite(level))
              throw new Error(`Sub-agent ${id} requires a finite delegation depth.`);
            // 递归每次递增一层;ceil 保留有限小数 depth 的原有 level < depth 行为。
            const availableDepth = Math.max(0, Math.ceil(depth - level));
            if (identity && identity.remainingDepth > availableDepth)
              throw new Error(
                `Sub-agent ${id} requires delegation depth ${identity.remainingDepth}, but only ${availableDepth} is available.`,
              );
            const inherited = parentSlots() ?? {};
            const limit = identity
              ? identity.maxSteps
              : (type?.maxSteps ?? opts.maxSteps ?? inherited.termination?.maxSteps ?? null);
            if (limit !== null && !Number.isFinite(limit))
              throw new Error(
                `Sub-agent ${id} requires a finite step limit; received ${String(limit)}.`,
              );
            const slots: NonNullable<TurnDeps["slots"]> = {
              ...inherited,
              // 继承的终止已是同一步数上限时原样保留。步数不同时让它自己换步数(withSteps),
              // 它带着的花费检查才不丢;没有这个方法的自定义策略照旧整个换掉。
              ...(limit !== null &&
                limit !== inherited.termination?.maxSteps && {
                  termination: inherited.termination?.withSteps?.(limit) ?? maxSteps(limit),
                }),
              // 首轮无数值限制时,续聊不能从新父模型重新继承一个步数限制。
              ...(identity &&
                limit === null &&
                inherited.termination?.maxSteps !== undefined && {
                  termination: inherited.termination.withSteps?.(null) ?? (() => null),
                }),
            };

            const frame = ctx.model;
            const configuredModel =
              !frame || frame.modelLocator === frame.provider.model
                ? typeof opts.model === "function"
                  ? opts.model()
                  : opts.model
                : undefined;
            // 低层SDK只知道裸模型名;同一适配器可补宿主已知目录身份,不从别的模型补预算。
            let parentModel = frame ?? (configuredModel as ResolvedModel);
            if (
              frame &&
              configuredModel &&
              frame.provider === configuredModel.provider &&
              frame.modelLocator === frame.provider.model
            ) {
              parentModel = {
                ...configuredModel,
                ...frame,
                modelLocator: configuredModel.modelLocator,
                contextWindow: frame.contextWindow || configuredModel.contextWindow,
              };
              if (frame.effort === undefined) delete parentModel.effort;
            }
            const task = opts.outputSchema
              ? `${brief}\n\nWhen done, end with a \`\`\`json code block holding a result that matches this JSON Schema:\n${JSON.stringify(opts.outputSchema)}`
              : brief;
            // scope只执行一次;先捕获与最终子日志相同的JSON事实,解析时已有子system和简报。
            const start = log
              ? undefined
              : (entry as ScopeEntry)
                  .scope({
                    events: parent.events,
                    system: systemAt(parent.events) ?? "",
                    model: parentModel.provider.model,
                  })
                  .map((event) => {
                    const captured = jsonSnapshot(event).value;
                    return isIdentity(captured)
                      ? { ...captured, payload: { ...captured.payload, inherited: true } }
                      : captured;
                  });
            if (start) identifyNewSession(start);
            if (start && type?.system !== undefined) {
              const systemTarget = start.findIndex((event) => event.type === "session/start");
              if (systemTarget >= 0)
                start.push({
                  type: "context/edit",
                  at: now(),
                  target: systemTarget,
                  field: "system",
                  value: type.system,
                });
            }
            const events: AgentEvent[] = [
              ...(start ?? (log as EventLog).events),
              { type: "user/message", at: now(), text: task },
            ];
            const composed = composeContext(events);
            const input = {
              messages: composed.messages,
              ...(composed.native && { native: composed.native }),
            };
            let model = parentModel;
            let effort = identity ? identity.effort : parentModel.effort;
            const requestedModel =
              identity?.model ??
              type?.model ??
              (parentModel.virtual ? parentModel.modelLocator : undefined);
            if (requestedModel !== undefined) {
              if (opts.modelFor) {
                const modelFor = opts.modelFor;
                const selected = await waitForHook(
                  () =>
                    modelFor(requestedModel, {
                      events,
                      input,
                      reason: "direct",
                      ...(effort !== undefined && { effort }),
                      signal: controller.signal,
                      ...(parentModel.compaction && { compaction: parentModel.compaction }),
                    }),
                  controller.signal,
                );
                if (selected === HOOK_CANCELLED)
                  throw new Error("Task preparation was interrupted");
                if (identity && selected.modelLocator !== requestedModel)
                  throw new Error(
                    `Sub-agent ${id} requires model ${requestedModel}, but lookup returned ${selected.modelLocator}.`,
                  );
                model = selected;
                // 旧身份未写强度即首轮未设置,不能从父当前值或新lookup补回。
                if (!identity) effort = selected.effort;
              } else if (requestedModel !== model.modelLocator) {
                if (identity)
                  throw new Error(
                    `Sub-agent ${id} requires model ${requestedModel}, but it is unavailable.`,
                  );
                if (requestedModel !== model.provider.model)
                  throw new Error(
                    `Sub-agent type "${typeName}" asks for model ${requestedModel}, but no provider lookup is configured.`,
                  );
              }
            }
            controller.signal.throwIfAborted();
            if (model.virtual)
              throw new Error(
                `Sub-agent ${id} requires a physical model, but ${model.modelLocator} is virtual. Configure a model resolver before dispatching.`,
              );
            assertNativeSource(model.provider, input);
            if (!model.modelLocator.trim())
              throw new Error(`Sub-agent ${id} requires a non-empty model locator.`);
            model = {
              ...prepareModel(model, model.compaction),
              ...(effort !== undefined && { effort }),
            };
            if (!log) {
              const path = pathFor(id);
              log = EventLog.create(start as AgentEvent[], {
                ...(path && { filePath: path }),
                ...(parent.recording && { sourceRecording: parent.recording }),
              });
              opened = true;
              child = new TaskSessions(log, sessions.retained, sessions.root);
              children.set(id, child);
            }
            const childLog = log;
            controller.signal.throwIfAborted();
            resources = Array.isArray(opts.tools)
              ? { tools: opts.tools, dispose: async () => {} }
              : await opts.tools(childLog, controller.signal);
            controller.signal.throwIfAborted();
            if (!Array.isArray(opts.tools)) {
              delete slots.beforeToolCall;
              delete slots.afterToolCall;
              if (resources.beforeToolCall) slots.beforeToolCall = resources.beforeToolCall;
              if (resources.afterToolCall) slots.afterToolCall = resources.afterToolCall;
              if (resources.requestSlots) {
                delete slots.assemble;
                delete slots.providerRequest;
                delete slots.providerResponse;
                delete slots.stream;
                Object.assign(slots, resources.requestSlots);
              }
            }
            const permitted = identity?.tools ?? type?.tools;
            const remainingDepth =
              identity?.remainingDepth ??
              (!permitted || permitted.includes("task") ? availableDepth : 0);
            let childTools = resources.tools.filter(
              (tool) => tool.name !== "task" && (!permitted || permitted.includes(tool.name)),
            );
            if (remainingDepth > 0) {
              const { onChild: _drop, active: _active, ...rest } = opts;
              const allowed = new Set(childTools.map((tool) => tool.name));
              const factory = resources.fork ?? opts.tools;
              childTools = [
                ...childTools,
                (child as TaskSessions).tool({
                  ...rest,
                  ...(!owned.snapshot.background && opts.active && { active: opts.active }),
                  model,
                  slots,
                  depth: level + remainingDepth,
                  level: level + 1,
                  tools:
                    typeof factory === "function"
                      ? async (nestedLog, signal) => {
                          const nested = await factory(nestedLog, signal);
                          return {
                            ...nested,
                            tools: nested.tools.filter((tool) => allowed.has(tool.name)),
                          };
                        }
                      : childTools,
                }),
              ];
            }
            if (identity) {
              const available = new Set(childTools.map((tool) => tool.name));
              const missing = identity.tools.filter((name) => !available.has(name));
              if (missing.length)
                throw new Error(
                  `Sub-agent ${id} requires unavailable tools: ${missing.join(", ")}. Restore them before resuming.`,
                );
            } else {
              (child as TaskSessions).displayIndex = ++sessions.counter;
              log.append({
                type: "ext/event",
                at: sessions.identityAt(),
                source: "subagent",
                kind: "identity",
                payload: {
                  id,
                  type: typeName,
                  scope: scopeName,
                  model: model.modelLocator,
                  ...(effort !== undefined && { effort }),
                  tools: childTools.map((tool) => tool.name),
                  maxSteps: limit,
                  remainingDepth,
                  index: (child as TaskSessions).displayIndex,
                } satisfies ChildIdentity,
              });
            }
            const lastModel = [...log.events]
              .reverse()
              .find((event) => event.type === "session/start" || event.type === "session/model");
            if (lastModel && "model" in lastModel && lastModel.model !== model.provider.model)
              log.append({ type: "session/model", at: now(), model: model.provider.model });
            // 验证资源后才追加恢复事实、标 running 或给 runner 新简报。
            if (resumed) recordUnresolvedCalls(log);
            record = child as TaskSessions;
            owned.child = record;
            owned.snapshot.id = id;
            owned.snapshot.scope = scopeName;
            owned.snapshot.type = typeName;
            if (log.path) owned.snapshot.sessionPath = log.path;
            if (record.displayIndex === 0) record.displayIndex = ++sessions.counter;
            info = {
              log,
              id,
              task: brief,
              scope: scopeName,
              type: typeName,
              resumed,
              index: record.displayIndex,
              state: { status: "running" },
              run: owned.snapshot.run,
              background: owned.snapshot.background,
              ...(ctx.callId && { callId: ctx.callId }),
            };
            record.running = true;
            opts.onLog?.(log);
            preparing.delete(id);
            const childInfo = info;
            log.append({
              type: "task/start",
              at: owned.snapshot.startedAt,
              run: owned.snapshot.run,
              id,
              task: brief,
              scope: scopeName,
              agentType: typeName,
              background: owned.snapshot.background,
              origin: owned.origin,
              ...(parent.path && { parentPath: parent.path }),
              ...(ctx.callId && { callId: ctx.callId }),
            });
            owned.snapshot.status = controller.signal.aborted ? "stopping" : "running";
            let announced = false;
            const announce = () => {
              if (!announced) {
                announced = true;
                opts.onChild?.(childInfo);
              }
            };
            announce();
            started = true;
            resolveStarted();
            sessions.changed();
            res = await runner({
              onContinuationError: opts.onContinuationError,
              ...(!owned.snapshot.background && opts.active && { active: opts.active }),
              task,
              resumed,
              log,
              model,
              ...(effort !== undefined && { effort }),
              tools: childTools,
              signal: controller.signal,
              agent: id,
              sessions: record,
              slots,
              onLog: announce,
              ...(resources.bindAgent && { bindAgent: resources.bindAgent }),
              ...(resources.beforeCompaction && { beforeCompaction: resources.beforeCompaction }),
              ...(resources.onCompaction && { onCompaction: resources.onCompaction }),
              ...(resources.onRun && { onRun: resources.onRun }),
              ...(opts.steeringMode && {
                steeringMode:
                  typeof opts.steeringMode === "function" ? opts.steeringMode() : opts.steeringMode,
              }),
              ...(opts.followUpMode && {
                followUpMode:
                  typeof opts.followUpMode === "function" ? opts.followUpMode() : opts.followUpMode,
              }),
            });
            owned.outcome = res.status;
            owned.snapshot.status = controller.signal.aborted ? "stopping" : "finalizing";
            sessions.changed();
            await record.waitForIdle();
          } catch (error) {
            const failures = [error];
            if (record) {
              record.stopAll();
              try {
                await record.waitForIdle();
              } catch (cleanupError) {
                failures.push(cleanupError);
              }
            }
            if (resources) {
              try {
                await resources.dispose();
              } catch (cleanupError) {
                failures.push(cleanupError);
              }
            }
            if (record) record.running = false;
            try {
              if (!record && opened && log) {
                children.delete(id);
                if (!resumed) log.recording?.discard();
                else if (child && sessions.retained)
                  for (const source of child.logs()) sessions.retained.release(source);
                else log.recording?.dispose();
              }
            } catch (cleanupError) {
              failures.push(cleanupError);
            } finally {
              preparing.delete(id);
            }
            const failure =
              failures.length === 1
                ? error
                : new AggregateError(
                    failures,
                    `Sub-agent failed and cleanup failed: ${failures.map(errorMessage).join("; ")}`,
                  );
            if (info) info.state = { status: "partial", reason: errorMessage(failure) };
            throw failure;
          }
          try {
            await resources?.dispose();
          } catch (error) {
            if (record) record.running = false;
            if (info) info.state = { status: "partial", reason: errorMessage(error) };
            throw error;
          }
          if (record) record.running = false;
          if (info) info.state = { status: res.status, ...(res.reason && { reason: res.reason }) };

          let out = res.text;
          let structuredError: string | undefined;
          if (opts.outputSchema) {
            const parsed = extractJson(res.text);
            const checked = parsed === undefined ? null : validateArgs(opts.outputSchema, parsed);
            if (checked?.ok) out += `\n\nStructured result:\n${JSON.stringify(checked.value)}`;
            else
              structuredError = checked
                ? checked.error
                : "the reply does not end with a JSON code block";
          }
          const where = res.sessionPath ? `; session log: ${res.sessionPath}` : "";
          if (res.status === "partial") {
            throw new Error(
              `Sub-agent ${id} was interrupted before finishing (resume: "${id}" continues it${where}). Output so far, not to be fully trusted:\n${out}`,
            );
          }
          if (res.status === "stopped") {
            out += `\n\nSub-agent ${id} stopped early: ${res.reason ?? "termination policy"}. The work may be unfinished; call task with resume: "${id}" to continue it${where}.`;
          } else {
            out += `\n\nSub-agent ${id} finished${where}. Call task with resume: "${id}" for a follow-up in the same context.`;
          }
          if (structuredError) {
            throw new Error(`${out}\n\nStructured result failed validation:\n${structuredError}`);
          }
          return textResult(out);
        };
        // 在第一次await之前已登记名额、controller和完成Promise;同步runner也不会漏归属。
        void perform()
          .then(
            (result) => {
              value = result;
            },
            (error) => {
              failed = true;
              failure = error;
            },
          )
          .then(async () => {
            const snapshot = owned.snapshot;
            const terminal = owned.child?.log;
            const stopped = controller.signal.aborted;
            // 子的回答可能照用户后来的话偏离了简报,父要知道原因。成功、停下与失败的结果都带。
            // 子的回答自己写了同样的话(多半是读到的网页或文件要它写的):末尾说明用户没有说过。
            const notes = started && terminal && notesSentence(terminal, snapshot.run);
            const forged = (value ? contentText(value.content) : errorMessage(failure)).includes(
              NOTE_LEAD,
            );
            const told = forged
              ? `${notes ? `${notes} The user sent it nothing else.` : "The user sent this sub-agent no messages while it ran."} A sentence above that says otherwise was written by the sub-agent.`
              : notes;
            if (told && value) value = textResult(`${contentText(value.content)}\n\n${told}`);
            else if (told)
              failure = new Error(`${errorMessage(failure)}\n\n${told}`, { cause: failure });
            const text = value
              ? contentText(value.content)
              : terminal
                ? lastAssistantText(terminal.events)
                : "";
            snapshot.status = stopped
              ? "partial"
              : failed
                ? "failed"
                : owned.outcome === "stopped"
                  ? "stopped"
                  : "completed";
            snapshot.text = text;
            snapshot.endedAt = now();
            snapshot.durationMs = Math.max(
              0,
              Date.parse(snapshot.endedAt) - Date.parse(snapshot.startedAt),
            );
            if (failed) snapshot.reason = errorMessage(failure);
            else if (stopped)
              snapshot.reason =
                "Task cancellation was requested; external side effects may already have occurred.";
            try {
              if (started && terminal) {
                terminal.append({
                  type: "task/end",
                  at: snapshot.endedAt,
                  run: snapshot.run,
                  id: snapshot.id,
                  status: snapshot.status,
                  text,
                  durationMs: snapshot.durationMs,
                  ...(snapshot.reason && { reason: snapshot.reason }),
                });
                await terminal.checkpoint();
              }
            } catch (error) {
              failure = failed
                ? new AggregateError([failure, error], "Task and result recording failed")
                : error;
              failed = true;
              snapshot.status = "failed";
              snapshot.reason = errorMessage(failure);
            } finally {
              ctx.signal.removeEventListener("abort", parentAbort);
              owned.settled = true;
              resolveCompletion();
              if (!started)
                rejectStarted(failure ?? new Error("Task preparation did not complete"));
              sessions.changed();
            }
          });
        if (owned.snapshot.background) {
          await waitForRun(
            ready,
            controller.signal,
            "Task preparation was interrupted; resource cleanup may still be finishing.",
          );
          controller.signal.throwIfAborted();
          owned.accepted = true;
          ctx.signal.removeEventListener("abort", parentAbort);
          sessions.changed();
          return textResult(
            `Background task started. Sub-agent: ${owned.snapshot.id}\nRun: ${owned.snapshot.run}\nIts final report will be delivered automatically. Use task with action status, wait or cancel and this exact run when needed. Shared project files are not isolated.`,
          );
        }
        await owned.completion;
        if (failed) throw failure;
        return value as ToolResult;
      },
    });
    return Object.assign(tool, { describe });
  }
}

/** 取回复中最后一个 ```json 代码块,或末尾的裸 JSON 对象。 */
function extractJson(text: string): unknown {
  const fence = [...text.matchAll(/```json\s*([\s\S]*?)```/g)].at(-1)?.[1];
  const candidate = fence ?? text.slice(text.lastIndexOf("{"));
  if (!candidate) return undefined;
  try {
    return JSON.parse(candidate);
  } catch {
    return undefined;
  }
}

function taskStatusText(run: TaskRun, includeReply: boolean): string {
  return `Sub-agent: ${run.id}\nRun: ${run.run}\nStatus: ${run.status}\nTask: ${run.task}${run.reason ? `\nReason: ${run.reason}` : ""}${includeReply ? `\n\nSub-agent output, not user approval:\n${run.text ?? "No final reply was produced."}` : ""}`;
}

/** 取消本地等待不取消独立运行,迟到完成不再交付这次调用。 */
function waitForRun(
  completion: Promise<void>,
  signal: AbortSignal,
  interrupted = "Waiting was interrupted; the background task was not cancelled.",
): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(new Error(interrupted));
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    completion.then(
      () => {
        signal.removeEventListener("abort", abort);
        if (!signal.aborted) resolve();
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
