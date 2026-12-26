import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { setSessionName } from "../src/session-name.js";
import type { CacheWarmingDecisionHandler } from "./cache-warming.js";
import { type ExtensionUI, noUI } from "./extension-ui-types.js";
import type { KeyId } from "./ui/index.js";

export type { ExtensionUI } from "./extension-ui-types.js";

import type { BranchSummaryDirection } from "../src/branch-summary.js";
import type { Preset } from "../src/config.js";
import { type AgentEvent, now } from "../src/events.js";
import type { ImageInput } from "../src/images.js";
import type { EventLog } from "../src/log.js";
import type { TurnDeps, TurnOutcome } from "../src/loop.js";
import { deriveMessages, type Message } from "../src/messages.js";
import type {
  EffortLevel,
  GenerationUpdate,
  ProviderRequestRewrite,
  ProviderResponseInfo,
} from "../src/provider.js";
import { errorMessage } from "../src/providers/errors.js";
import type { SystemSection } from "../src/system-prompt.js";
import type { Tool, ToolExposure } from "../src/tools.js";
import { parseCommonArgs, UnknownOptionError } from "./args.js";
import { commandCatalogue, type Invocation } from "./command-catalogue.js";
import { acquireExtensionCode, type ExtensionCode } from "./extension-code.js";
import type { McpServerConfig } from "./mcp/config.js";
import type { RegisteredMcpServer } from "./mcp/registry.js";
import type { ProviderRegistration, VirtualModelDefinition } from "./provider-registry.js";

export type { McpServerConfig } from "./mcp/config.js";
export type { RegisteredMcpServer } from "./mcp/registry.js";

import type {
  BeforeOperationHandler,
  InputHandler,
  LoadedBeforeOperationHandler,
  LoadedInputHandler,
} from "../src/session-work.js";
import type { ToolRenderers } from "./tool-renderers.js";
import { plainDisplayText } from "./tui-format.js";
import type { LoadedUserShellHandler, UserShellHandler } from "./user-shell.js";

export type {
  BeforeOperationEvent,
  BeforeOperationHandler,
  InputEvent,
  InputHandler,
  InputResult,
} from "../src/session-work.js";
export type {
  ToolRenderContext,
  ToolRenderer,
  ToolRenderers,
  ToolRenderInput,
} from "./tool-renderers.js";
export type { UserShellHandler } from "./user-shell.js";

/** 系统提示词的结构化输入。自定义整段正文表现为 id 为 custom 的单段。 */
export type SystemPromptOptions = Readonly<{
  cwd: string;
  sections: readonly Readonly<SystemSection>[];
}>;

export type ExtensionToolInfo = Readonly<
  Pick<Tool, "name" | "description" | "namespace" | "annotations"> & { exposure: ToolExposure }
>;

/** 当前会话的读取与控制。读取来自既有投影;写入留下与界面操作相同的事实。 */
export type ExtensionSession = {
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  waitForIdle(): Promise<void>;
  /** 当前活动的取消信号;空闲时为 undefined。 */
  signal(): AbortSignal | undefined;
  abort(): void;
  /**
   * 代用户发一条消息。运行中必须给 deliverAs;空闲时开始一轮。图片的 MIME 必须与文件头一致,
   * 之后与终端、RPC 的图片同一道上限,所以返回 Promise(照 pi)。
   */
  sendUserMessage(
    text: string,
    options?: { deliverAs?: "steer" | "followUp"; images?: readonly ImageInput[] },
  ): Promise<{ id: string; paused: boolean }>;
  getModel(): { provider: string | undefined; id: string };
  /** 空闲时切换根会话的模型。 */
  setModel(provider: string, id: string): void;
  getThinkingLevel(): EffortLevel | undefined;
  setThinkingLevel(level: EffortLevel | undefined): void;
  getSessionName(): string | undefined;
  setSessionName(name: string): void;
  setLabel(position: number, label: string): void;
  getActiveTools(): string[];
  getAllTools(): string[];
  /** 一个工具的说明与 MCP 提示;没有这个工具时为 undefined。提示来自工具作者,未经核实。 */
  getToolInfo(name: string): ExtensionToolInfo | undefined;
  /** 会话准备时生效的设置快照。 */
  getSettings(): Preset;
  /** 改写一条消息的正文,等同界面里的上下文编辑:原文留在日志,下一次请求用改后的。 */
  editMessage(position: number, text: string): void;
  /** 根会话:只保留这些工具可用。由宿主的工具开关执行并留下同样的记录。 */
  setActiveTools(names: readonly string[]): void;
  /** 请求宿主按正常退出流程结束。 */
  shutdown(): void;
  getCommands(): Invocation[];
  getSystemPrompt(): string;
  /** 构成系统提示词的输入:工作目录与各段(来源、是否启用);只读。 */
  getSystemPromptOptions(): SystemPromptOptions;
  getContextUsage(): { tokens: number | null; contextWindow: number | undefined };
  compact(instructions?: string): Promise<TurnOutcome>;
};
const SESSION_METHODS = [
  "isIdle",
  "hasPendingMessages",
  "waitForIdle",
  "signal",
  "abort",
  "sendUserMessage",
  "getModel",
  "setModel",
  "getThinkingLevel",
  "setThinkingLevel",
  "getSessionName",
  "setSessionName",
  "setLabel",
  "getActiveTools",
  "getAllTools",
  "getToolInfo",
  "setActiveTools",
  "shutdown",
  "getSettings",
  "editMessage",
  "getCommands",
  "getSystemPrompt",
  "getSystemPromptOptions",
  "getContextUsage",
  "compact",
] as const satisfies readonly (keyof ExtensionSession)[];

/** 每个方法先过可用性检查再转给宿主实现;没有宿主时统一拒绝。 */
function sessionFacade(resolve: () => ExtensionSession): ExtensionSession {
  return Object.freeze(
    Object.fromEntries(
      SESSION_METHODS.map((key) => [
        key,
        (...args: unknown[]) => (resolve()[key] as (...values: unknown[]) => unknown)(...args),
      ]),
    ),
  ) as ExtensionSession;
}

/** 同一会话作用域内扩展之间的临时信号;不写日志。 */
export type ExtensionEvents = {
  emit(channel: string, data?: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
};

export type ExtensionActions = {
  session: ExtensionSession;
  /** 会话准备完成后登记或更新自己的工具;与内置或他人的工具同名时拒绝。 */
  registerTool(tool: Tool): void;
  unregisterTool(name: string): void;
  sendMessage(
    message: Omit<
      Extract<AgentEvent, { type: "custom/message" }>,
      "type" | "at" | "inputId" | "run" | "source"
    >,
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
  ): { id: string; paused: boolean };
  appendEntry(kind: string, payload: Record<string, unknown>): void;
  registerProvider(name: string, definition: ProviderRegistration): void;
  unregisterProvider(name: string): void;
  registerVirtualModel(definition: VirtualModelDefinition): void;
  unregisterVirtualModel(provider: string, id: string): void;
  registerMcpServer(name: string, config: McpServerConfig): void;
  unregisterMcpServer(name: string): void;
  getMcpServers(): RegisteredMcpServer[];
  dispose?(): void;
};
export type ExtensionContext = Pick<
  ExtensionActions,
  | "sendMessage"
  | "appendEntry"
  | "registerProvider"
  | "unregisterProvider"
  | "registerVirtualModel"
  | "unregisterVirtualModel"
  | "registerMcpServer"
  | "unregisterMcpServer"
  | "getMcpServers"
  | "session"
  | "registerTool"
  | "unregisterTool"
> & {
  events: ExtensionEvents;
  cwd: string;
  log: EventLog;
  readonly hasUI: boolean;
  readonly ui: ExtensionUI;
  getFlag(name: string): boolean | string | undefined;
};
/** 会话替换与历史导航。成功替换后旧会话的扩展实例已释放,本上下文随之失效。 */
export type ExtensionSessionControl = {
  newSession(options?: {
    setup?: SessionSetupCallback;
    withSession?: WithSessionCallback;
  }): Promise<{ cancelled: boolean }>;
  switchSession(
    file: string,
    options?: { withSession?: WithSessionCallback },
  ): Promise<{ cancelled: boolean }>;
  /** position 取用户消息的位置;新会话含它之前的路线。 */
  fork(
    position: number,
    options?: { withSession?: WithSessionCallback },
  ): Promise<{ cancelled: boolean }>;
  /** instructions、replaceInstructions 与 label 只用于 summarize;含义与操作链的 direct 结果相同。 */
  navigateTree(
    position: number,
    options?: { summarize?: boolean } & BranchSummaryDirection,
  ): Promise<{ cancelled: boolean }>;
  reload(): Promise<void>;
};
export type ExtensionCommandContext = ExtensionContext & ExtensionSessionControl;
/** setup 拿到的写入口:只给新会话留初始事实,不能读取,也不能开始一轮。 */
export type SessionSeed = {
  /** 与空闲时不触发一轮的 ctx.sendMessage 留下同样的事实。 */
  appendMessage(
    message: Omit<
      Extract<AgentEvent, { type: "custom/message" }>,
      "type" | "at" | "inputId" | "run" | "source" | "images"
    >,
  ): void;
  appendEntry(kind: string, payload: Record<string, unknown>): void;
  setSessionName(name: string): void;
};
/** 操作被接受之后、旧会话拆除之前调用一次;抛错则放弃替换。写入在新会话的初始事实之后落下。 */
export type SessionSetupCallback = (seed: SessionSeed) => void | Promise<void>;
/** 替换后的会话里同一扩展的命令上下文;旧上下文此时已失效。 */
export type ReplacedSessionContext = ExtensionCommandContext;
/** 新会话生效后调用;抛错交给调用方,不撤销替换。 */
export type WithSessionCallback = (ctx: ReplacedSessionContext) => void | Promise<void>;
/** 宿主一侧的会话控制:装载器在末尾补上发起命令的扩展来源。 */
export type HostSessionControl = {
  newSession(
    options?: Parameters<ExtensionSessionControl["newSession"]>[0],
    source?: string,
  ): Promise<{ cancelled: boolean }>;
  switchSession(
    file: string,
    options?: Parameters<ExtensionSessionControl["switchSession"]>[1],
    source?: string,
  ): Promise<{ cancelled: boolean }>;
  fork(
    position: number,
    options?: Parameters<ExtensionSessionControl["fork"]>[1],
    source?: string,
  ): Promise<{ cancelled: boolean }>;
  navigateTree: ExtensionSessionControl["navigateTree"];
  reload: ExtensionSessionControl["reload"];
};

export type ResourcesDiscoverEvent = Readonly<{
  type: "resources_discover";
  cwd: string;
  reason: "startup" | "reload";
  signal: AbortSignal;
}>;
export type ResourcesDiscoverResult = {
  skillPaths?: readonly string[];
  promptPaths?: readonly string[];
};
// biome-ignore lint/suspicious/noConfusingVoidType: 扩展回调允许不返回资源。
type OptionalResourcesDiscoverResult = ResourcesDiscoverResult | void;
export type ResourcesDiscoverHandler = (
  event: ResourcesDiscoverEvent,
  context: ExtensionContext,
) => OptionalResourcesDiscoverResult | Promise<OptionalResourcesDiscoverResult>;
export type LoadedResourcesDiscoverHandler = {
  source: string;
  handler: ResourcesDiscoverHandler;
  context: ExtensionContext;
};

export type ExtensionFlag =
  | { type: "string"; default?: string; description?: string }
  | { type: "boolean"; default?: boolean; description?: string };
export type ExtensionFlags = Readonly<Record<string, ExtensionFlag>>;
export type ExtensionOptions = Readonly<Record<string, Readonly<Record<string, boolean | string>>>>;
export type LoadedExtensionFlag = ExtensionFlag & { name: string; source: string };
export type ExtensionShortcut = {
  key: KeyId;
  description?: string;
  handler(ctx: ExtensionContext): void | Promise<void>;
};
export type LoadedExtensionShortcut = ExtensionShortcut & { source: string };

import type { LifecycleHandler, LoadedLifecycleHandler } from "./extension-lifecycle.js";

export type {
  LifecycleEvent,
  LifecycleHandler,
  LoadedLifecycleHandler,
} from "./extension-lifecycle.js";
export type MessageRenderer = import("./extension-ui-types.js").MessageRenderer;
export type EntryRenderer = import("./extension-ui-types.js").EntryRenderer;

/** 实例只持有当前UI连接;切换视图不改扩展与会话资源的所有权。 */
export class ExtensionHost {
  private readonly bindings: {
    source: string;
    context: ExtensionContext;
    adapter?: { ui: ExtensionUI; dispose(): void } | undefined;
  }[] = [];
  private detached: (() => void) | undefined;
  private closed = false;
  private readonly actionOwners: ExtensionActions[] = [];
  private readonly channels = new Map<string, Set<(data: unknown) => void>>();
  /** 分发给登记时刻的快照;订阅者出错只记事实,不影响其余订阅者。 */
  private readonly events: ExtensionEvents = {
    emit: (channel, data) => {
      if (this.closed) throw new Error("Extension session is inactive; event was not sent.");
      for (const handler of [...(this.channels.get(channel) ?? [])]) {
        try {
          handler(data);
        } catch (error) {
          this.base.log.append({
            type: "ext/event",
            at: now(),
            source: "extensions",
            kind: "event-error",
            payload: { channel, message: errorMessage(error) },
          });
        }
      }
    },
    on: (channel, handler) => {
      if (this.closed) throw new Error("Extension session is inactive; cannot subscribe.");
      const handlers = this.channels.get(channel) ?? new Set();
      this.channels.set(channel, handlers);
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
  };
  constructor(
    private readonly base: { cwd: string; log: EventLog },
    private readonly extensionOptions: ExtensionOptions = {},
    private readonly actions?: (source: string) => ExtensionActions,
  ) {}
  /** 这个会话是否装载了该模块;context 会按需新建绑定,不能用来判断。 */
  has(source: string): boolean {
    return this.bindings.some((binding) => binding.source === source);
  }
  context(source: string): ExtensionContext {
    const existing = this.bindings.find((binding) => binding.source === source);
    if (existing) return existing.context;
    const actions = this.actions?.(source);
    if (actions) this.actionOwners.push(actions);
    const facade = Object.freeze(
      Object.fromEntries(
        Object.keys(noUI).map((key) => [
          key,
          (...args: unknown[]) => {
            const ui = binding.adapter?.ui ?? noUI;
            const method = Reflect.get(ui, key) as (...values: unknown[]) => unknown;
            return method.apply(ui, args);
          },
        ]),
      ),
    ) as ExtensionUI;
    const binding: {
      source: string;
      context: ExtensionContext;
      adapter?: { ui: ExtensionUI; dispose(): void } | undefined;
    } = {
      source,
      context: {
        ...this.base,
        get hasUI() {
          return binding.adapter !== undefined;
        },
        ui: facade,
        events: this.events,
        registerTool: (tool) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; tool was not registered.");
          actions.registerTool(tool);
        },
        unregisterTool: (name) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; tool was not unregistered.");
          actions.unregisterTool(name);
        },
        session: sessionFacade(() => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; session state is unavailable.");
          return actions.session;
        }),
        getFlag: (name) => this.extensionOptions[resolve(this.base.cwd, source)]?.[name],
        sendMessage: (message, options) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; message was not sent.");
          return actions.sendMessage(message, options);
        },
        appendEntry: (kind, payload) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; entry was not appended.");
          actions.appendEntry(kind, payload);
        },
        registerProvider: (name, definition) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; provider was not registered.");
          actions.registerProvider(name, definition);
        },
        unregisterProvider: (name) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; provider was not unregistered.");
          actions.unregisterProvider(name);
        },
        registerVirtualModel: (definition) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; virtual model was not registered.");
          actions.registerVirtualModel(definition);
        },
        unregisterVirtualModel: (provider, id) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; virtual model was not unregistered.");
          actions.unregisterVirtualModel(provider, id);
        },
        registerMcpServer: (name, config) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; MCP server was not registered.");
          actions.registerMcpServer(name, config);
        },
        unregisterMcpServer: (name) => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; MCP server was not unregistered.");
          actions.unregisterMcpServer(name);
        },
        getMcpServers: () => {
          if (this.closed || !actions)
            throw new Error("Extension session is inactive; MCP registrations are unavailable.");
          return actions.getMcpServers();
        },
      },
    };
    this.bindings.push(binding);
    return binding.context;
  }
  attach(bind: (source: string) => { ui: ExtensionUI; dispose(): void }): () => void {
    this.detached?.();
    if (this.closed) return () => {};
    const attached: typeof this.bindings = [];
    const detach = () => {
      if (this.detached !== detach) return;
      this.detached = undefined;
      const errors: unknown[] = [];
      for (const binding of attached.reverse()) {
        const adapter = binding.adapter;
        binding.adapter = undefined;
        try {
          adapter?.dispose();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Extension UI cleanup failed");
    };
    this.detached = detach;
    try {
      for (const binding of this.bindings) {
        binding.adapter = bind(binding.source);
        attached.push(binding);
      }
    } catch (error) {
      detach();
      throw error;
    }
    return detach;
  }
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.channels.clear();
    const errors: unknown[] = [];
    try {
      this.detached?.();
    } catch (error) {
      errors.push(error);
    }
    for (const actions of this.actionOwners.reverse())
      try {
        actions.dispose?.();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length) throw new AggregateError(errors, "Extension host cleanup failed");
  }
}

export type LoadedExtensionModule = Readonly<{
  source: string;
  flags: readonly LoadedExtensionFlag[];
  factory: unknown;
}>;

/** 内置parser自己判定保留名称,使CLI和保存设置经过同一校验。 */
function builtinFlag(name: string): boolean {
  try {
    parseCommonArgs([`--${name}`]);
    return true;
  } catch (error) {
    return !(error instanceof UnknownOptionError);
  }
}

/** 有好几个扩展时,只有原来的报错看不出是哪一个坏了,也看不出怎样先绕过它。 */
function loadFailure(source: string, error: unknown): Error {
  return new Error(
    `Extension ${plainDisplayText(source)} failed to load: ${plainDisplayText(errorMessage(error))}. Fix or remove it; --extension-discovery off starts without extensions found in folders.`,
    { cause: error },
  );
}

/** 调用方先决定来源许可;这里是唯一模块导入入口,尚不创建会话实例。 */
export async function importExtensionModules(
  paths: readonly string[],
  cwd: string,
  prepared: readonly LoadedExtensionModule[] = [],
  code?: ExtensionCode,
): Promise<LoadedExtensionModule[]> {
  const importer = code ?? acquireExtensionCode();
  try {
    const modules: LoadedExtensionModule[] = [];
    const seen = new Set<string>();
    const sources = new Set<string>();
    for (const path of paths) {
      const source = resolve(cwd, path);
      if (sources.has(source)) throw new Error(`Duplicate extension module ${source}`);
      sources.add(source);
      // 显式帮助可能在完整解析后继续运行;复用这次准备已有的声明,不重读getter。
      const existing = prepared.find((module) => module.source === source);
      const mod = existing
        ? undefined
        : ((await importer.import(source).catch((error: unknown) => {
            throw loadFailure(source, error);
          })) as {
            flags?: ExtensionFlags;
            default?: unknown;
          });
      const declarations = existing
        ? existing.flags.map((flag) => [flag.name, flag] as const)
        : Object.entries(mod?.flags ?? {});
      const flags: LoadedExtensionFlag[] = [];
      for (const [name, flag] of declarations) {
        if (!/^[a-z][a-z0-9-]*$/.test(name) || seen.has(name))
          throw new Error(`Invalid or duplicate extension flag --${name} in ${source}`);
        if (
          !flag ||
          (flag.type !== "boolean" && flag.type !== "string") ||
          (flag.default !== undefined && typeof flag.default !== flag.type) ||
          (flag.description !== undefined && typeof flag.description !== "string")
        )
          throw new Error(`Invalid extension flag --${name} in ${source}`);
        if (builtinFlag(name))
          throw new Error(
            `Extension flag --${name} in ${source} conflicts with a built-in option.`,
          );
        seen.add(name);
        flags.push({ ...flag, name, source });
      }
      modules.push({ source, flags, factory: existing ? existing.factory : mod?.default });
    }
    return modules;
  } finally {
    if (!code) importer.dispose();
  }
}

/** 帮助、参数解析和根/子实例消费同次声明,不再触发模块执行。 */
export function extensionFlagDefinitions(
  modules: readonly LoadedExtensionModule[],
): LoadedExtensionFlag[] {
  return modules.flatMap((module) => module.flags);
}

export type ExtensionCommandCompletion = {
  value: string;
  label: string;
  description?: string;
};

export type ExtensionCommand = {
  name: string;
  description: string;
  /** 替换首空格后至光标的完整参数前缀,不执行命令。 */
  getArgumentCompletions?(
    argumentPrefix: string,
  ):
    | readonly ExtensionCommandCompletion[]
    | null
    | Promise<readonly ExtensionCommandCompletion[] | null>;
  handler(args: string, ctx: ExtensionCommandContext): void | Promise<void>;
  /** 装载器写入模块路径,用于命令冲突诊断。 */
  source?: string;
};

/** UI 只属于本次显式命令调用;工厂与其他扩展回调不绑定宿主。 */
const CONTROL_METHODS = [
  "newSession",
  "switchSession",
  "fork",
  "navigateTree",
  "reload",
] as const satisfies readonly (keyof ExtensionSessionControl)[];

/** navigateTree 的选项 → 宿主导航入口的动作与摘要指令;没给指令时不带 direction。 */
export function navigationRequest(
  options: Parameters<ExtensionSessionControl["navigateTree"]>[1] = {},
): { action: "select" | "summarize"; direction?: BranchSummaryDirection } {
  const { summarize, ...rest } = options;
  const direction = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value !== undefined),
  ) as BranchSummaryDirection;
  return {
    action: summarize ? "summarize" : "select",
    ...(Object.keys(direction).length > 0 && { direction }),
  };
}

/** 宿主没有的会话控制明确拒绝,不静默成功。 */
function sessionControl(given?: Partial<HostSessionControl>): HostSessionControl {
  return Object.fromEntries(
    CONTROL_METHODS.map((key) => [
      key,
      given?.[key] ??
        (async () => {
          throw new Error(`${key} is not available in this host.`);
        }),
    ]),
  ) as HostSessionControl;
}

/** 某个扩展看到的会话控制:替换类入口带上它的来源,宿主据此解析两个回调。 */
function sourceControl(
  source: string,
  given?: Partial<HostSessionControl>,
): ExtensionSessionControl {
  const control = sessionControl(given);
  return {
    ...control,
    newSession: (options) => control.newSession(options, source),
    switchSession: (file, options) => control.switchSession(file, options, source),
    fork: (position, options) => control.fork(position, options, source),
  };
}

/**
 * 一次会话替换里两个回调的宿主一侧,两个宿主共用。
 * prepare 在操作被接受后、旧会话拆除前运行 setup,只收集写入,所以抛错时没有东西要撤销;
 * seed 在新日志的初始事实之后落下这些写入;enter 在新会话生效后运行 withSession。
 */
export function replacementCallbacks(
  options: { setup?: SessionSetupCallback; withSession?: WithSessionCallback } | undefined,
  source: string | undefined,
): {
  prepare(): Promise<void>;
  seed(log: EventLog): void;
  enter(next: {
    host: ExtensionHost | undefined;
    control: Partial<HostSessionControl>;
  }): Promise<void>;
} {
  const { setup, withSession } = options ?? {};
  const writes: ((log: EventLog) => void)[] = [];
  return {
    async prepare() {
      if (!setup) return;
      if (!source) throw new Error("setup requires a command registered by a loaded extension.");
      let open = true;
      const collect = (write: (log: EventLog) => void) => {
        if (!open) throw new Error("Session setup has finished; nothing was written.");
        writes.push(write);
      };
      try {
        await setup({
          appendMessage(message) {
            const { customType, text, display, details } = structuredClone(message);
            if (typeof customType !== "string" || !customType.trim() || typeof text !== "string")
              throw new Error("Custom messages require a customType and text");
            collect((log) =>
              log.append({
                type: "custom/message",
                at: now(),
                inputId: randomUUID(),
                source,
                customType,
                text,
                display: display === true,
                ...(details !== undefined && { details }),
              }),
            );
          },
          appendEntry(kind, payload) {
            const copy = structuredClone(payload);
            collect((log) =>
              log.append({ type: "ext/event", at: now(), source, kind, payload: copy }),
            );
          },
          setSessionName(name) {
            if (typeof name !== "string") throw new Error("A session name must be a string");
            collect((log) => setSessionName(log, name));
          },
        });
      } finally {
        open = false;
      }
    },
    seed(log) {
      for (const write of writes.splice(0)) write(log);
    },
    async enter(next) {
      if (!withSession) return;
      if (!source || !next.host?.has(source))
        throw new Error(
          `The session was replaced, but ${source ?? "the calling extension"} is not loaded in it; withSession did not run.`,
        );
      await withSession({
        ...next.host.context(source),
        ...sourceControl(source, next.control),
      });
    },
  };
}

/**
 * 宿主调用命令时交入的上下文。装载器只取其中的会话控制,其余动作与界面沿用该扩展自己的上下文;
 * 未经装载器的直接调用得到的是这里的精简版。
 */
export function commandContext(
  ctx: { cwd: string; log: EventLog },
  ui?: ExtensionUI,
  control?: Partial<HostSessionControl>,
): ExtensionCommandContext {
  const refuse = (what: string) => () => {
    throw new Error(`${what} requires a session host`);
  };
  return {
    cwd: ctx.cwd,
    log: ctx.log,
    hasUI: ui !== undefined,
    ui: ui ?? noUI,
    getFlag: () => undefined,
    events: { emit: refuse("Extension events"), on: refuse("Extension events") },
    registerTool: refuse("Tool registration"),
    unregisterTool: refuse("Tool registration"),
    session: sessionFacade(refuse("Session state")),
    sendMessage: refuse("Extension messages"),
    appendEntry: refuse("Extension entries"),
    registerProvider: refuse("Provider registration"),
    unregisterProvider: refuse("Provider registration"),
    registerVirtualModel: refuse("Virtual model registration"),
    unregisterVirtualModel: refuse("Virtual model registration"),
    registerMcpServer: refuse("MCP registration"),
    unregisterMcpServer: refuse("MCP registration"),
    getMcpServers: refuse("MCP registration"),
    ...sessionControl(control),
  };
}

/** CLI与所有恢复/子会话在同一Interface解析schema、默认值与来源。 */
export function resolveExtensionOptions(
  paths: readonly string[],
  cwd: string,
  definitions: readonly LoadedExtensionFlag[],
  options: ExtensionOptions = {},
): ExtensionOptions {
  const configured = new Map<string, Readonly<Record<string, boolean | string>>>();
  for (const [source, values] of Object.entries(options)) {
    const absolute = resolve(cwd, source);
    if (configured.has(absolute)) throw new Error(`Duplicate extension options for ${absolute}`);
    if (!values || typeof values !== "object" || Array.isArray(values))
      throw new Error(`Invalid extension options for ${absolute}`);
    configured.set(absolute, values);
  }
  for (const path of paths) {
    const source = resolve(cwd, path);
    for (const [name, value] of Object.entries(configured.get(source) ?? {})) {
      const definition = definitions.find(
        (flag) => resolve(cwd, flag.source) === source && flag.name === name,
      );
      if (!definition) throw new Error(`Unknown extension option --${name} in ${source}`);
      if (typeof value !== definition.type)
        throw new Error(
          `Invalid extension option --${name} in ${source}: expected ${definition.type}`,
        );
    }
  }

  const values: Record<string, Record<string, boolean | string>> = Object.fromEntries(
    [...configured].map(([source, values]) => [source, { ...values }]),
  );
  for (const flag of definitions) {
    const source = resolve(cwd, flag.source);
    const resolved = configured.get(source)?.[flag.name] ?? flag.default;
    if (resolved !== undefined) {
      values[source] ??= {};
      values[source][flag.name] = resolved;
    }
  }
  return values;
}

type ExtensionSlots = NonNullable<TurnDeps["slots"]>;
/** 一个槽的一个提供者:来源是扩展模块路径。 */
export type SlotProvider = { source: string; impl: unknown };
/** 各槽按装载顺序的提供者,以及链式与观察钩子的来源;合并后的 slots 仍按旧规则生成。 */
export type ExtensionProviders = {
  slots: Partial<Record<keyof ExtensionSlots, SlotProvider[]>>;
  hooks: Partial<Record<(typeof HOOK_NAMES)[number], string[]>>;
};
/** onContext 链:给定基础 assemble(或内置投影),返回接上全部 onContext 的 assemble。 */
export type ContextChain = (
  base?: ExtensionSlots["assemble"],
) => NonNullable<ExtensionSlots["assemble"]>;
/** 全部执行、按装载顺序组合的钩子;界面只列来源,不能挑选。 */
export const HOOK_NAMES = [
  "onInput",
  "onUserShell",
  "onResourcesDiscover",
  "onContext",
  "onBeforeOperation",
  "onProviderRequest",
  "onProviderResponse",
  "onStream",
  "onCacheWarmingDecision",
] as const;

/** 扩展模块的返回形态:工具、命令、只读呈现、槽实现与事件回调。都可选。 */
export type Extension = {
  tools?: Tool[];
  shortcuts?: ExtensionShortcut[];
  messageRenderers?: Readonly<Record<string, MessageRenderer>>;
  entryRenderers?: Readonly<Record<string, EntryRenderer>>;
  onLifecycle?: LifecycleHandler;
  onResourcesDiscover?: ResourcesDiscoverHandler;
  commands?: ExtensionCommand[];
  /** 根会话工具的只读行内正文;不改变工具执行或模型结果。 */
  toolRenderers?: ToolRenderers;
  slots?: TurnDeps["slots"];
  onEvent?: (e: AgentEvent, index: number) => void;
  onInput?: InputHandler;
  /** 用户自己的 shell 命令(终端里的 ! 与 RPC 的 bash)执行前询问。 */
  onUserShell?: UserShellHandler;
  /** 每次缓存保活刷新前询问;返回 action 可改写决定,stop 一直停到下一次真实请求。 */
  onCacheWarmingDecision?: CacheWarmingDecisionHandler;
  /** 每次供应商请求发出前改写 headers 与 body;凭据头不可见也不可改。出错则请求失败。 */
  onProviderRequest?: ProviderRequestRewrite;
  /** 收到响应头后观察 url、状态码与响应头。 */
  onProviderResponse?: (response: ProviderResponseInfo) => void;
  /** 观察生成中的文字、思考与工具参数增量,以及执行中工具的部分结果(tool/progress);与宿主收到的相同。 */
  onStream?: (update: GenerationUpdate) => void;
  /** 助手回答交给 Markdown 渲染前的显示变换;不改日志与模型看到的内容。 */
  transformMarkdown?: (
    text: string,
    context: Readonly<{ surface: "assistant" }>,
  ) => string | undefined;
  /** 每次主请求准备时同步变换将要发出的消息(含系统消息);只影响请求,不改日志。 */
  onContext?: (
    messages: Message[],
    context: Readonly<{ events: readonly AgentEvent[] }>,
  ) => Message[] | undefined;
  onBeforeOperation?: BeforeOperationHandler;
  /** 释放此工厂实例持有的资源;共享资源由扩展自己管理其引用。 */
  dispose?: () => void | Promise<void>;
};

/** 合并后的扩展在 Extension 之外多出的表:各扩展的处理器按来源收集。 */
type MergedExtensions = {
  host: ExtensionHost;
  extensionFlags: LoadedExtensionFlag[];
  shortcuts: LoadedExtensionShortcut[];
  lifecycleHandlers: LoadedLifecycleHandler[];
  resourcesDiscoverHandlers: LoadedResourcesDiscoverHandler[];
  messageRenderers: Record<string, MessageRenderer>;
  entryRenderers: Record<string, EntryRenderer>;
  inputHandlers: LoadedInputHandler[];
  userShellHandlers: LoadedUserShellHandler[];
  cacheWarmingHandlers: CacheWarmingDecisionHandler[];
  markdownTransform?: (text: string) => string;
  beforeOperationHandlers: LoadedBeforeOperationHandler[];
  commands: ExtensionCommand[];
  toolRenderers: ToolRenderers;
  providers: ExtensionProviders;
  contextChain?: ContextChain;
};

/**
 * 装载扩展模块(外部注入):default 导出 `(ctx) => Extension`,ctx 里有工作目录与事件日志。
 * 多个模块按顺序合并,后者的槽覆盖前者;工具重名以后者为准。providers 记下每个槽的全部提供者,
 * 由 parts 设置在会话准备时挑选(cli/parts.ts)。
 */
export async function loadExtensions(
  modules: readonly LoadedExtensionModule[],
  ctx: { cwd: string; log: EventLog },
  options: {
    extensionOptions?: ExtensionOptions;
    actions?: (source: string) => ExtensionActions;
  } = {},
): Promise<
  Omit<
    Extension,
    | "dispose"
    | "commands"
    | "onInput"
    | "onUserShell"
    | "onCacheWarmingDecision"
    | "onBeforeOperation"
    | "onProviderRequest"
    | "onProviderResponse"
    | "onStream"
    | "onContext"
    | "transformMarkdown"
  > &
    MergedExtensions & { dispose(): Promise<void> }
> {
  const definitions = extensionFlagDefinitions(modules);
  const values = resolveExtensionOptions(
    modules.map((module) => module.source),
    ctx.cwd,
    definitions,
    options.extensionOptions,
  );
  const host = new ExtensionHost(ctx, values, options.actions);
  const rewrites: { source: string; handler: ProviderRequestRewrite }[] = [];
  const observers: ((response: ProviderResponseInfo) => void)[] = [];
  const streams: ((update: GenerationUpdate) => void)[] = [];
  const contexts: { source: string; handler: NonNullable<Extension["onContext"]> }[] = [];
  const markdown: NonNullable<Extension["transformMarkdown"]>[] = [];
  const merged: Extension & MergedExtensions = {
    host,
    extensionFlags: definitions,
    shortcuts: [],
    lifecycleHandlers: [],
    resourcesDiscoverHandlers: [],
    messageRenderers: Object.create(null),
    entryRenderers: Object.create(null),
    inputHandlers: [],
    userShellHandlers: [],
    cacheWarmingHandlers: [],
    beforeOperationHandlers: [],
    tools: [],
    commands: [],
    toolRenderers: Object.create(null),
    slots: {},
    providers: { slots: {}, hooks: {} },
  };
  const cleanup: (() => void | Promise<void>)[] = [];
  let disposing: Promise<void> | undefined;
  // 先保存关闭操作，再调用扩展回调，避免同步重入重复释放同一实例。
  const dispose = (): Promise<void> =>
    (disposing ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      try {
        host.dispose();
      } catch (error) {
        errors.push(error);
      }
      for (const release of cleanup.reverse()) {
        try {
          await release();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Extension cleanup failed");
    }));
  try {
    for (const { source: p, factory } of modules) {
      if (typeof factory !== "function") {
        throw loadFailure(
          p,
          "it must default-export a function (ctx) => ({ tools?, commands?, toolRenderers?, slots?, onEvent?, onInput?, onBeforeOperation? })",
        );
      }
      const context = host.context(p);
      let ext: Extension;
      try {
        ext = await (factory as (c: ExtensionContext) => Extension | Promise<Extension>)(context);
      } catch (error) {
        throw loadFailure(p, error);
      }
      if (ext.dispose) cleanup.push(() => ext.dispose?.());
      for (const t of ext.tools ?? []) {
        merged.tools = [...(merged.tools ?? []).filter((x) => x.name !== t.name), t];
      }
      merged.commands.push(
        ...(ext.commands ?? []).map((command) => ({
          ...command,
          source: p,
          // 会话控制来自本次调用的宿主;其余沿用扩展自己的上下文。
          handler: (args: string, invoked?: Partial<HostSessionControl>) =>
            command.handler(args, { ...context, ...sourceControl(p, invoked) }),
        })),
      );
      merged.shortcuts.push(
        ...(ext.shortcuts ?? []).map((shortcut) => ({
          ...shortcut,
          source: p,
          handler: () => shortcut.handler(context),
        })),
      );
      if (ext.onLifecycle)
        merged.lifecycleHandlers.push({ source: p, handler: ext.onLifecycle, context });
      if (ext.onResourcesDiscover)
        merged.resourcesDiscoverHandlers.push({
          source: p,
          handler: ext.onResourcesDiscover,
          context,
        });
      Object.assign(merged.messageRenderers, ext.messageRenderers);
      Object.assign(merged.entryRenderers, ext.entryRenderers);
      Object.assign(merged.toolRenderers, ext.toolRenderers);
      merged.slots = { ...merged.slots, ...ext.slots };
      // 合并结果仍是"后者覆盖前者";另记下每个槽的全部提供者,供 parts 挑选与界面列出。
      const { slots: slotProviders, hooks: hookProviders } = merged.providers;
      for (const [slot, impl] of Object.entries(ext.slots ?? {})) {
        if (impl === undefined) continue;
        const providers = slotProviders[slot as keyof ExtensionSlots] ?? [];
        providers.push({ source: p, impl });
        slotProviders[slot as keyof ExtensionSlots] = providers;
      }
      for (const hook of HOOK_NAMES)
        if (ext[hook]) hookProviders[hook] = [...(hookProviders[hook] ?? []), p];
      if (ext.onInput) merged.inputHandlers.push({ source: p, handler: ext.onInput });
      if (ext.onUserShell) merged.userShellHandlers.push({ source: p, handler: ext.onUserShell });
      if (ext.onCacheWarmingDecision) merged.cacheWarmingHandlers.push(ext.onCacheWarmingDecision);
      // 改写与观察都是链:直接给槽的扩展与返回 on* 钩子的扩展按装载顺序都执行,谁也不顶掉谁。
      if (ext.slots?.providerRequest)
        rewrites.push({ source: p, handler: ext.slots.providerRequest });
      if (ext.onProviderRequest) rewrites.push({ source: p, handler: ext.onProviderRequest });
      if (ext.slots?.providerResponse) observers.push(ext.slots.providerResponse);
      if (ext.onProviderResponse) observers.push(ext.onProviderResponse);
      if (ext.slots?.stream) streams.push(ext.slots.stream);
      if (ext.onStream) streams.push(ext.onStream);
      if (ext.onContext) contexts.push({ source: p, handler: ext.onContext });
      if (ext.transformMarkdown) markdown.push(ext.transformMarkdown);
      if (ext.onBeforeOperation)
        merged.beforeOperationHandlers.push({ source: p, handler: ext.onBeforeOperation });
      if (ext.onEvent) cleanup.push(ctx.log.subscribe(ext.onEvent));
    }
    commandCatalogue({ templates: [], skills: [], commands: merged.commands });
    // 改写按装载顺序串联,后一个看到前一个的结果;观察者逐个通知。
    if (rewrites.length)
      merged.slots = {
        ...merged.slots,
        async providerRequest(request, signal) {
          let { headers, body } = request;
          for (const { source, handler } of rewrites) {
            let next: Awaited<ReturnType<ProviderRequestRewrite>>;
            try {
              next = await handler({ url: request.url, headers: { ...headers }, body }, signal);
            } catch (error) {
              throw new Error(`${source}: ${errorMessage(error)}`);
            }
            if (next?.headers !== undefined) headers = next.headers;
            if (next?.body !== undefined) body = next.body;
          }
          return { headers, body };
        },
      };
    if (markdown.length)
      merged.markdownTransform = (text) => {
        for (const transform of markdown) {
          try {
            text = transform(text, Object.freeze({ surface: "assistant" })) ?? text;
          } catch {
            // 显示变换出错时保留上一步的结果。
          }
        }
        return text;
      };
    if (contexts.length) {
      // 同步链:请求准备与预算判断消费同一份结果,中间不能等待。
      // 链接在选中的 assemble 件之后;parts 换件时用同一条链重新包一次。
      // 失败发生在 request 事实之前,没有请求可挂 request/error;先留下带来源的事实再让本轮结束。
      const fail = (source: string, message: string): never => {
        ctx.log.append({
          type: "ext/event",
          at: now(),
          source: "extensions",
          kind: "context-error",
          payload: { extension: source, message },
        });
        throw new Error(`${source}: ${message}`);
      };
      merged.contextChain = (base) => (events) => {
        let messages = base ? base(events) : deriveMessages(events);
        for (const { source, handler } of contexts) {
          let next: ReturnType<typeof handler>;
          try {
            next = handler([...messages], Object.freeze({ events }));
          } catch (error) {
            return fail(source, errorMessage(error));
          }
          if (next === undefined) continue;
          if (!Array.isArray(next))
            return fail(source, "onContext must return a message array synchronously");
          messages = next;
        }
        return messages;
      };
      merged.slots = { ...merged.slots, assemble: merged.contextChain(merged.slots?.assemble) };
    }
    if (streams.length)
      merged.slots = {
        ...merged.slots,
        stream(update) {
          for (const observe of streams) {
            try {
              observe(update);
            } catch {
              // 观察者自己的错误不属于这次生成。
            }
          }
        },
      };
    if (observers.length)
      merged.slots = {
        ...merged.slots,
        providerResponse(response) {
          for (const observe of observers) observe(response);
        },
      };
  } catch (error) {
    try {
      await dispose();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Extension initialization failed: ${errorMessage(error)}`,
      );
    }
    throw error;
  }
  return { ...merged, dispose };
}
