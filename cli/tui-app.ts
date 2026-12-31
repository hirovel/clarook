// TUI 应用:与终端实现解耦,便于用虚拟终端离线验证。cli/tui.ts 负责配置与真实终端,本文件负责组装。
//
// 渲染、编辑器、宽度计算由 cli/ui 的底座提供;这里是视觉层的组合。
// 界面分成几个接 ctx 的模块(重构块 2):
//   tui-context   共享状态的形状
//   tui-render    事件 → 屏幕,子 agent 视图,流式增量
//   tui-commands  提交与 / 命令的分发,列表类命令
//   tui-edit      编辑上下文的命令与面板动作
//   tui-slots     策略槽切换与审批提示
// 本文件只做:建组件树、建 Agent、建 ctx、接检视器与按键、回放历史、返回 TuiApp 接口。

import { existsSync } from "node:fs";
import { basename, resolve, sep } from "node:path";
import { Agent, type AgentOptions, type DeliverAs, type QueueMode } from "../src/agent.js";
import type { Preset, ResultView, ToolPromptsConfig } from "../src/config.js";
import type { Price } from "../src/cost.js";
import { type AgentEvent, isSideRequest, now } from "../src/events.js";
import { imageBytes } from "../src/images.js";
import type { EventLog } from "../src/log.js";
import { type CompactionConfig, compactionThreshold, type TurnDeps } from "../src/loop.js";
import type { ModelResolver, PreparedModel } from "../src/model.js";
import type { EffortLevel, Provider, ToolDef } from "../src/provider.js";
import { errorMessage } from "../src/providers/errors.js";
import { newSessionIdentity } from "../src/session-identity.js";
import { sessionName } from "../src/session-name.js";
import {
  type BeforeOperationEvent,
  type InputErrorPolicy,
  type LifecycleErrorPolicy,
  type LoadedBeforeOperationHandler,
  type LoadedInputHandler,
  SessionWork,
} from "../src/session-work.js";
import { mergeSetup } from "../src/setup.js";
import { type ChildInfo, type TaskSessions, unreadableChildNotice } from "../src/subagent.js";
import type { ToolSource } from "../src/tool-sources.js";
import type { Tool } from "../src/tools.js";
import { createAutocompleteProvider } from "./autocomplete.js";
import { watchBackgroundProcesses } from "./background-processes.js";
import { coldCacheExpiry } from "./cache-cold.js";
import { type CacheWarmingDecisionHandler, cacheWarmingOptions } from "./cache-warming.js";
import { DEFAULT_RESULT_VIEWS, firstRunLines, thinkingLines } from "./cards.js";
import {
  type ClipboardInput,
  imageFromPath,
  isImagePath,
  readClipboardInput,
} from "./clipboard-input.js";
import { commandCatalogue } from "./command-catalogue.js";
import { crashReason, shellArg } from "./crash-log.js";
import { ExtensionEditor } from "./extension-editor.js";
import { ExtensionUIHost } from "./extension-ui.js";
import {
  commandContext,
  type EntryRenderer,
  type ExtensionCommand,
  type ExtensionHost,
  type HostSessionControl,
  type LoadedExtensionFlag,
  type LoadedExtensionShortcut,
  type MessageRenderer,
} from "./extensions.js";
import { editDraftExternally } from "./external-editor.js";
import { branchReader } from "./git-head.js";
import type { GitRunOptions } from "./git-run.js";
import { GoalController, unfinishedGoal } from "./goal.js";
import { typedInputs } from "./input-history.js";
import { RequestInspector, type SessionSource } from "./inspector.js";
import { fmtDuration, fmtTok, plural } from "./inspector-format.js";
import { extensionKeys, K, keyLabel, pressed } from "./keybindings.js";
import { LateTools } from "./late-tools.js";
import { LoopController, unfinishedLoops } from "./loop.js";
import type { McpServerStatus } from "./mcp/bridge.js";
import type { AskUser } from "./mcp/elicitation.js";
import type { McpPolicyAccess } from "./mcp/policy.js";
import { type ModelChoice, type ModelSettings, prepareChoice } from "./model-settings.js";
import { BREATH_MS, breath, SETTLE_MS, sealTone, settleDimness } from "./motion.js";
import type { PartRegistry } from "./parts.js";
import type { BlockedKind, ProgramState } from "./program-status.js";
import type { ProjectTrustChoice } from "./project-trust.js";
import type { Skill } from "./prompt.js";
import type { CapabilitySource } from "./registry.js";
import type { ReviewControl } from "./review.js";
import type { SessionInputs } from "./session-inputs.js";
import type { RecordingSection, RequestRecording } from "./session-records.js";
import { recordingReader } from "./session-records.js";
import type { SessionSetup } from "./session-setup.js";
import {
  type ExitState,
  exitReview,
  PendingInputsView,
  SessionSetupReview,
  textReview,
} from "./session-view.js";
import { childSessionEvents, subName } from "./task-view.js";
import type { PromptTemplate } from "./templates.js";
import {
  FOCUS_OFF,
  FOCUS_ON,
  notifySequence,
  openUrl,
  withFocusTracking,
} from "./terminal-extras.js";
import {
  c,
  editorTheme,
  followTerminal,
  G,
  Retoned,
  selectedText,
  watchUserTheme,
} from "./theme.js";
import type { ToolRenderers } from "./tool-renderers.js";
import { inside } from "./tools/fs.js";
import type { MemoryFiles } from "./tools/memory.js";
import { Block } from "./tui-block.js";
import { cancelSideQuestions } from "./tui-btw.js";
import { attachChild } from "./tui-child.js";
import {
  applyTools,
  argumentCompletions,
  command,
  copyLastReply,
  cycleModel,
  openInputHistory,
  openLogin,
  openPalette,
  submit,
} from "./tui-commands.js";
import {
  currentDispatch,
  displayContextWindow,
  FOLD_HEAD,
  type SessionTarget,
  type SwitchedSession,
  type SwitchHooks,
  type TuiContext,
} from "./tui-context.js";
import { contentBlockAction, contextAction, systemSectionAction } from "./tui-edit.js";
import { InputForms, InputFormView } from "./tui-elicitation.js";
import {
  brief,
  cleanPasteText,
  failed,
  homePath,
  oneLine,
  plainDisplayText,
  said,
} from "./tui-format.js";
import { extensionSessionControl, openHistoryTree } from "./tui-history.js";
import { inspectorPages } from "./tui-inspect.js";
import { ListPicker } from "./tui-list-picker.js";
import { LoginDialog } from "./tui-login.js";
import { inputLine, openDialog } from "./tui-menu.js";
import { followHistory, render, streamUpdate, toggleFold, toggleReasoning } from "./tui-render.js";
import { cancelCodeReviews, stopCodeReview } from "./tui-review.js";
import { Transcript } from "./tui-route.js";
import { applyModelChoice, captureSessionSetup } from "./tui-settings.js";
import { dropOfferedNote, shellDraft, shellInput, toggleShellScope } from "./tui-shell.js";
import { cycleEffort, initialSlotState } from "./tui-slots.js";
import {
  ColdCacheLine,
  cacheTtlMs,
  childSpend,
  exitSummary,
  InputHints,
  mainUsage,
  RuntimeStatus,
  runningProcessLines,
  spendPrice,
  treeSpend,
} from "./tui-status.js";
import { clearStepSelection, FOLD_STEPS, selectStep, toggleSelectedStep } from "./tui-steps.js";
import { TasksView } from "./tui-tasks.js";
import { TextEditor } from "./tui-text-editor.js";
import { TurnLines } from "./turn-line.js";
import {
  type Component,
  Container,
  Editor,
  Input,
  isKeyRelease,
  isViewportTUI,
  matchesKey,
  type OverlayOptions,
  ScrollView,
  Spacer,
  type Terminal,
  Text,
  type TUI,
  TuiAltScreen,
  TuiMainScreen,
  truncateToWidth,
  VStack,
  visibleWidth,
} from "./ui/index.js";
import { decodePrintableKey, PASTE_START } from "./ui/keys.js";
import type { LoadedUserShellHandler } from "./user-shell.js";

export type TuiAppDeps = {
  /** 本次执行资源的来源与诊断;正文仍由原字段/日志持有。 */
  resources?: import("./resources.js").PreparedResourceInfo;
  /** 会话准备阶段固定的执行目录;独立界面调用缺省使用构造时目录。 */
  cwd?: string;
  terminal: Terminal;
  log: EventLog;
  /** 宿主持有的完整日志树;独立界面缺省观察根日志与已挂接子日志。 */
  sessionLogs?: () => readonly EventLog[];
  /** 当前树之外仍被宿主持有的候选、未保存日志也必须阻止删除;每次执行时读取。 */
  sessionFilesInUse?: () => readonly string[];
  /** 后台树的唯一所有者;视图只订阅,关闭视图不停止任务。 */
  tasks?: TaskSessions;
  backgroundInOtherSessions?: () => number;
  provider: Provider;
  resolveModel?: ModelResolver;
  tools: Tool[];
  compaction: CompactionConfig;
  info: {
    model: string;
    providerName: string;
    sessionFile: string;
    resumed?: boolean;
    /** 窗口与出处,头部显示;假设值标红。 */
    contextWindow?: number;
    capabilitySource?: CapabilitySource;
    virtual?: boolean;
  };
  settings?: ModelSettings;
  /** 启动时已解析的设置快照;用于区分当前值与后来保存的默认值。 */
  startupSettings?: Preset;
  /** 项目设置层盖住的设置在没有项目层时的值;会话快照写这一份(见 captureSessionSetup)。 */
  withoutProject?: Record<string, unknown>;
  /** 日志为空时用它落 session/start;入口已经落过(bootstrap.initializeSession)就不需要。 */
  systemPrompt?: string;
  onExit?: () => void;
  /** 工具结果初始是否折叠。缺省折叠;Ctrl+O 随时切换。 */
  fold?: boolean;
  /** 折叠时保留的结果行数;缺省 5。 */
  foldLines?: number;
  /** 内嵌图片的最大列宽;缺省 60。 */
  imageWidthCells?: number;
  /** Mermaid 代码块画成字符图:off 不画,final 回复结束后画,streaming 边收边画。 */
  mermaid?: "off" | "final" | "streaming";
  /** 工作中的动效;缺省 smooth。 */
  animation?: "smooth" | "steady" | "off";
  /** 屏幕更新怎么写给终端;缺省 cells。 */
  redraw?: "cells" | "rows";
  /** 每个工具的结果可见度;没写的按 DEFAULT_RESULT_VIEWS,再没有按 head。 */
  results?: Record<string, ResultView>;
  /** 事实附注开关;缺省全开。 */
  facts?: { repeats?: boolean; slow?: boolean; date?: boolean };
  /** 计划复述的步数;缺省 8,0 = 从不。 */
  planReminder?: number;
  /** 主请求的瞬时错误是否自动重试;缺省开。 */
  autoRetry?: boolean;
  /** 账簿保持展开的最新步数;缺省 3,0 = 从不自动折。 */
  foldSteps?: number;
  externalEditor?: string;
  /** 空闲且输入为空时连按两次 Esc;缺省 tree。 */
  doubleEscape?: Preset["doubleEscape"];
  statusStyle?: Preset["statusStyle"];
  statusWidgets?: string[];
  showCostEstimate?: boolean;
  /** 屏幕模式:alt(缺省)备用屏,main 主屏。 */
  screen?: "alt" | "main";
  /** 桌面通知:unfocused(缺省)| always | off。 */
  notify?: "unfocused" | "always" | "off";
  recordingFor?: (
    log: EventLog,
    requestIndex: number,
    section?: RecordingSection,
  ) => RequestRecording | undefined;
  readClipboard?: (signal?: AbortSignal) => Promise<ClipboardInput>;
  /** 初始强度级别;缺省不传。 */
  effort?: EffortLevel;
  effortLevels?: EffortLevel[];
  /** 起始模型的价格(配置里给了才有)。 */
  price?: Price;
  /** 宿主花费上限用的查价;给了就用它算会话树的花费,状态栏与上限读同一份累计。 */
  priceOf?: (model: string) => Price | undefined;
  /** 换到这个模型后请求必定发不出时的原因;运行中据此不换。 */
  switchRefusal?: (choice: ModelChoice) => string | undefined;
  /** 跨会话记忆已打开时的两个文件,供 /memory 看与删。 */
  memory?: MemoryFiles;
  /** 启动时的压缩策略名(summary / llm / clear / pipeline / native / 模块路径),/slots 显示用;缺省采用内置默认组合。 */
  compactionName?: string;
  /** 策略槽实现(执行策略、扩展模块换上的槽,包括扩展给的 approve)。 */
  slots?: TurnDeps["slots"];
  /** 同一槽的全部扩展提供者与 parts 选择;管线图与 /inspect slots 读它,换件经它重新解析。 */
  parts?: PartRegistry;
  /** 提示词模板:/名 参数 展开成一条用户消息。 */
  templates?: PromptTemplate[];
  /** 当前资源实例提供的扩展命令,执行时才注入宿主UI。 */
  commands?: ExtensionCommand[];
  extensionHost?: ExtensionHost;
  extensionFlags?: readonly LoadedExtensionFlag[];
  shortcuts?: readonly LoadedExtensionShortcut[];
  messageRenderers?: Readonly<Record<string, MessageRenderer>>;
  entryRenderers?: Readonly<Record<string, EntryRenderer>>;
  inputHandlers?: readonly LoadedInputHandler[];
  userShellHandlers?: readonly LoadedUserShellHandler[];
  /** 缓存保活的模式(配置 cacheWarming)与扩展的决定改写。 */
  cacheWarming?: Preset["cacheWarming"];
  cacheWarmingHandlers?: readonly CacheWarmingDecisionHandler[];
  /** 完成时审查(配置 review);模式与模型可在会话中改。 */
  review?: ReviewControl;
  inputErrorPolicy?: InputErrorPolicy;
  beforeOperationHandlers?: readonly LoadedBeforeOperationHandler[];
  lifecycleErrorPolicy?: LifecycleErrorPolicy;
  steeringMode?: QueueMode;
  followUpMode?: QueueMode;
  beforeCompaction?: AgentOptions["beforeCompaction"];
  onCompaction?: AgentOptions["onCompaction"];
  onRun?: AgentOptions["onRun"];
  /** 循环、缓存保活与冷缓存提示共用的时钟与计时器;缺省为真实时间,测试注入假时钟。 */
  clock?: {
    now: () => number;
    setTimer: (run: () => void, delayMs: number) => { clear(): void };
  };
  onOperation?: (event: BeforeOperationEvent) => void | Promise<void>;
  /** 本次运行的项目许可选择(--trust、--no-trust、projectTrust);/diff 工作树页据此判断仓库根是否受信。 */
  projectTrust?: ProjectTrustChoice;
  /** git 运行器的选项;测试注入 spawn 来数进程。 */
  git?: GitRunOptions;
  /** --worktree 的工作树:会话目录在它里面时,头部在会话名前写 worktree 名 · 分支。 */
  worktree?: { name: string; branch: string; dir: string };
  bindAgent?: (agent: Agent) => void;
  /** 当前root资源的工具呈现;子任务继续使用其默认transcript。 */
  toolRenderers?: ToolRenderers;
  /** 助手回答渲染前的显示变换;只影响显示。 */
  markdownTransform?: (text: string) => string;
  /** 技能:/名 参数 触发;/inspect skills 列出。 */
  skills?: Skill[];
  /** 独立会话副本的保存目录。 */
  sessionsDir?: string;
  /** MCP 桥接:/mcp 列状态,登录后重开那一台失败的服务器。工具本身已在 tools 里。 */
  mcp?: {
    statuses(): McpServerStatus[];
    sources?(): ToolSource[];
    waitForDeclared?(selected: readonly string[], signal?: AbortSignal): Promise<void>;
    waitingFor?(): string[];
    reconnect?(name: string): Promise<McpServerStatus | undefined>;
  };
  mcpPolicy?: McpPolicyAccess;
  /** 工具描述风格槽的启动形态;/toolprompts 会话中切换与逐条编辑。 */
  toolPrompts?: ToolPromptsConfig;
  /** 启动时的保留策略原值(tokens N / ratio X);缺省内置。 */
  preservationSpec?: string;
  /** 启动时没有可用的 provider(缺 key)的原因:界面先弹登录对话框。 */
  unavailable?: string;
  /** 启动时关掉的工具(配置 tools.disable)。 */
  disabledTools?: string[];
  mcpReconnect?: string[];
  modelCycle?: string[];
  onSetupChange?: (setup: SessionSetup) => void;
  readOnlyReason?: string;
  /** 正式界面马上会换上来:历史稍后再画,准备得快就不必画两遍。历史画不出来时交给它,由入口结束启动。 */
  preview?: (error: unknown) => void;
  inputs?: SessionInputs;
  saveInputs?: boolean;
  /** 会话操作由入口准备并激活目标运行环境。 */
  switchSession?: (
    target: SessionTarget,
    hooks?: SwitchHooks,
    // biome-ignore lint/suspicious/noConfusingVoidType: 不关心结果的宿主可以什么都不返回。
  ) => void | Promise<SwitchedSession | undefined>;
};

export type TuiApp = {
  readonly inputReading: boolean;
  setExitState(state?: ExitState): void;
  flushInputs(): void;
  /** 资源启动共用原准备预约,保留草稿并允许Esc取消。 */
  prepareResources(perform: (signal: AbortSignal) => Promise<void>): Promise<void>;
  /** 当代已准备目录变化时重建补全入口,不重建上下文或记录工具切换。 */
  refreshResources(): void;
  readonly editingExternally: boolean;
  draft(): string;
  /** 退出时打印的内容:请求数、token 与估算金额一行(没有请求时没有),仍在跑的后台进程各一行。 */
  exitSummary(launchedIn?: string): string | undefined;
  setDraft(text: string): void;
  setup(): SessionSetup;
  modelLocator(): string;
  modelChoice(): ModelChoice;
  preparedModel(): PreparedModel;
  refreshModel(choice: ModelChoice): void;
  /** 扩展请求只保留这些工具;走界面自己的工具开关与记录。 */
  setActiveTools(names: readonly string[]): void;
  /** “只留这些工具”的点名;重载时交给新界面。 */
  lateTools: LateTools;
  /** 扩展请求退出;等同用户确认退出。 */
  requestExit(): void;
  /** 这个视图的扩展会话控制;替换后的 withSession 上下文用它。 */
  sessionControl(): HostSessionControl;
  /** 宿主停下来问用户的几种页;asks 是报给终端的在等什么,缺省是回答一个问题。 */
  choose(
    title: string,
    rows: { label: string; note?: string }[],
    asks?: BlockedKind,
  ): Promise<string | undefined>;
  input(title: string, note: string, value: string): Promise<string | undefined>;
  reviewSetup(setup: SessionSetup, missing: string[]): Promise<SessionSetup | undefined>;
  showText(title: string, text: string, asks?: BlockedKind): Promise<void>;
  /** MCP 服务器向用户要输入:排队弹出表单。界面已停下时答取消。 */
  askUser: AskUser;
  tui: TUI;
  agent: Agent;
  work: SessionWork;
  /** 提交一条用户消息;运行中时 deliverAs 决定是步边界插话(缺省)还是等模型做完再给。 */
  submit(text: string, opts?: { deliverAs?: DeliverAs; asText?: boolean }): Promise<void>;
  command(text: string): Promise<void>;
  /** 当前文档的渲染行(带 ANSI),用于离线验证与预览。 */
  lines(width?: number): string[];
  /** 请求检视器(Ctrl+R)。检视器预览使用 inspector.lines();app.lines() 始终返回主屏文档。 */
  inspector: {
    open(): void;
    openEvents(): void;
    openCompactions(): void;
    /** 打开工作台;at = 事件下标,光标落在从它起的第一条消息上。 */
    openComposition(at?: number): void;
    close(): void;
    isOpen(): boolean;
    key(data: string): void;
    lines(width?: number): string[];
  };
  /** 子 agent 开跑时由 task 工具通知:挂到对应调用行下面并实时订阅。 */
  attachChild(child: ChildInfo): void;
  /** 保存观察独立于是否创建子任务卡片。 */
  watchLog(log: EventLog): void;
  children(): ChildInfo[];
  refreshTasks(): void;
  /** 当前策略槽实现;task 工具派活时取,子沿用父此刻的审批与执行策略。 */
  slots(): TurnDeps["slots"];
  /** 当前对话框(登录、模型选择)的渲染行;没有时为空。 */
  dialogLines(): string[];
  dialogInput(data: string): void;
  /** 打开登录对话框(/login)。 */
  openLogin(provider?: string): void;
  toggleFold(): void;
  toggleReasoning(): void;
  /** 往对话流追加一行说明(入口层报错用)。 */
  note(text: string): void;
  /** preserveScreen:换到下一个视图时不把这一屏抄进终端回滚(全屏模式;行内模式下是不清掉已画的内容)。 */
  stop(options?: { preserveScreen?: boolean }): void;
};

/** 头部的窗口提醒:窗口大小写在状态行的读数里,只有它是假设值时才在这里用红字提醒去配置里写。 */
function contextTag(info: TuiAppDeps["info"]): string {
  return info.contextWindow && info.capabilitySource === "assumed"
    ? c.danger(`${fmtTok(info.contextWindow)} ctx assumed`)
    : "";
}

const OUTCOME_WORDS = {
  "Done in": "finished",
  "Failed after": "failed",
  "Interrupted after": "interrupted",
  "Stopped after": "stopped",
} as const;

/** 没有对话回合的运行(手动压缩、用户命令、分支摘要)怎样结束的;没有留下成果的只说停了。 */
function runEnded(events: readonly AgentEvent[]): string {
  const last = [...events]
    .reverse()
    .find((event) =>
      ["compaction", "context/branch", "user/shell", "session/interrupt", "request/error"].includes(
        event.type,
      ),
    );
  if (last?.type === "session/interrupt") return "interrupted";
  if (last?.type === "user/shell")
    return last.outcome === "unknown" ? "interrupted" : last.isError ? "failed" : "finished";
  if (last?.type === "request/error") return "failed";
  return last ? "finished" : "stopped";
}

/** 失败的首行;凭据形状的部分遮掉。用户命令只说失败,不带命令原文。 */
function runFailure(events: readonly AgentEvent[]): string {
  const error = [...events].reverse().find((event) => event.type === "request/error");
  return error ? crashReason(error.error) : "Command failed";
}

/** 启动恢复时,准备会话超过这么久才先画出只读的历史。 */
const PREVIEW_DELAY_MS = 100;

/** 终端从不报告焦点时,回合至少这么长才通知(用户,2026-12-29)。 */
const UNSURE_NOTIFY_MS = 30_000;

type HeaderPlace = { extras: string[]; directory: string };

/**
 * 首行:模型之后写会话在哪个目录、哪个分支或工作树,再写会话名。放不下时目录先只留最后一级,
 * 再整个省掉;工作树与会话名留到最后,都放不下就从后面截断。会话文件在 /session 里看。
 */
function headerLine(lead: string, place: HeaderPlace, width: number): string {
  const room = width - visibleWidth(lead) - 2;
  const base = `…${sep}${basename(place.directory)}`;
  const candidates = [
    [place.directory, ...place.extras],
    [base, ...place.extras],
    place.extras.length > 0 ? place.extras : [base],
  ].map((parts) => parts.join(" · "));
  const fit = candidates.find((text) => visibleWidth(text) <= room) ?? candidates.at(-1);
  return room >= 6 && fit ? `${lead}  ${c.subtle(truncateToWidth(fit, room))}` : lead;
}

export function createTuiApp(
  deps: TuiAppDeps,
  savedInputs = deps.inputs?.read(deps.log.events),
): TuiApp {
  const { log, tools, compaction } = deps;
  const cwd = resolve(deps.cwd ?? process.cwd());
  let stopped = false;
  /** 挂起信号的监听;界面停止时摘掉。 */
  let onSuspendSignal: (() => void) | undefined;
  let externalEdit: AbortController | undefined;
  let unsubscribeLog: (() => void) | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeTasks: (() => void) | undefined;
  let unwatchProcesses: (() => void) | undefined;
  let detachExtensions: (() => void) | undefined;
  let cancelDialog: (() => void) | undefined;
  let exiting = false;
  // 确认独立覆盖当前视图,取消后保留编辑面板与原焦点。
  let quitPrompt: { picker: ListPicker; overlay: ReturnType<TUI["showOverlay"]> } | undefined;

  // ---------- 组件树 ----------
  // 备用屏(缺省):头部与状态行固定,正文自己滚,鼠标滚轮、拖选即复制、Ctrl+Shift+F 搜索、Ctrl+↑↓ 按步跳;
  // 主屏:一切进终端回滚。两者的组件树相同,只是挂法不同。
  const screen = deps.screen ?? "alt";
  // 焦点在终端层记:引擎(备用屏)自己也吃焦点序列,不能靠输入监听。
  const terminal = withFocusTracking(deps.terminal, (focused) => {
    ctx.view.focused = focused;
  });
  const tui: TUI =
    screen === "alt"
      ? new TuiAltScreen(terminal, true, {
          redraw: deps.redraw ?? "cells",
          mouse: true,
          openUrl,
          searchMatchStyle: (t) => c.underline(c.notice(t)),
          searchCurrentMatchStyle: (t) => c.inverse(t),
        })
      : new TuiMainScreen(terminal, false, deps.redraw ?? "cells");
  // 首行按宽度排位置;drawHeader 换掉印章与读数后让它重画。
  /** 空闲时上一次没有别的用途的 Esc 的时刻;双击判断用。 */
  let lastEscapeAt = 0;
  let headerLead = "";
  const headerBlock = new Block(
    (width) =>
      headerLine(
        headerLead,
        {
          ...headerPlace,
          extras: [...(headerBranch ? [headerBranch] : []), ...headerPlace.extras],
        },
        width,
      ),
    { truncate: true },
  );
  const branchOf = branchReader();
  /** 工作树名与分支,或当前目录的分支;每次重画时核对,变了才重排首行。 */
  let headerBranch: string | undefined;
  const header: Component = {
    invalidate: () => headerBlock.invalidate(),
    render(width) {
      const tree = deps.worktree;
      const branch = oneLine(
        (tree && inside(tree.dir, ctx.cwd)
          ? `worktree ${tree.name} · ${tree.branch}`
          : branchOf(ctx.cwd)) ?? "",
      );
      if (branch !== headerBranch) {
        headerBranch = branch;
        headerBlock.invalidate();
      }
      return headerBlock.render(width);
    },
  };
  // 终端深浅切换时,这几个根画出的行跟着换成当前色板的颜色。
  const stopFollowingTerminal = followTerminal(tui);
  const stopWatchingTheme = watchUserTheme(tui, (message) =>
    ctx.note(failed(`Colors unchanged · ${message}`)),
  );
  const transcript = new Transcript();
  const live = new Retoned();
  const status = new RuntimeStatus(() => ctx);
  status.sweeping = (deps.animation ?? "smooth") === "smooth";
  /** 连续动效的帧间隔:约每秒十五帧,只重画头部与状态两行。 */
  const FRAME_MS = 66;
  let settling: { from: number; at: number; index: number } | undefined;
  let settleTimer: ReturnType<typeof setInterval> | undefined;
  let headerRest = "";
  /** 首行末尾的位置:目录、分支或工作树、会话名。按宽度排,见 headerLine。 */
  let headerPlace: HeaderPlace = { extras: [], directory: homePath(cwd) };
  const stopSettling = () => {
    if (settleTimer) clearInterval(settleTimer);
    settleTimer = undefined;
    settling = undefined;
  };
  /** 画头部:印章按当前动效取色,其余部分用上次完整更新的结果。 */
  const drawHeader = () => {
    const started = ctx.view.turnStartedAt;
    const tone =
      (deps.animation ?? "smooth") !== "smooth"
        ? (c.seal[ctx.view.sealFrame % c.seal.length] ?? c.accent)
        : ctx.view.loaderTimer && started !== undefined
          ? (text: string) => {
              const elapsed = Date.now() - started;
              return sealTone(breath(elapsed), text, Math.floor(elapsed / BREATH_MS));
            }
          : settling
            ? (text: string) =>
                sealTone(
                  settleDimness(settling?.from ?? 0, Date.now() - (settling?.at ?? 0)),
                  text,
                  settling?.index ?? 0,
                )
            : c.accent;
    headerLead = `${tone(G.seal)} ${headerRest}`;
    header.invalidate();
  };
  const inputHints = new InputHints(() => ctx);
  const originalEditor = new Editor(tui, editorTheme, { paddingX: 1 });
  const editor = new ExtensionEditor(originalEditor, (error) =>
    ctx.note(failed(`Extension editor error: ${errorMessage(error)}`)),
  );
  const headerRoot = new Retoned();
  headerRoot.addChild(header);
  const aboveEditor = new Container();
  const belowEditor = new Container();
  const editorSlot = new Container();
  editorSlot.addChild(editor);
  const originalFooter = new Container();
  const { preview } = deps;
  originalFooter.addChild(
    preview
      ? {
          invalidate() {},
          // 状态行估算上下文要读整份日志,可能比画历史更早碰到坏事件,与它走同一条路。
          render(width) {
            try {
              return status.render(width);
            } catch (error) {
              preview(error);
              return [];
            }
          },
        }
      : status,
  );
  originalFooter.addChild(inputHints);
  const footer = new Container();
  footer.addChild(originalFooter);
  const templates = deps.templates ?? [];
  // 补全在打字时才调用,那时 ctx 已经建好。
  const builtinArguments = argumentCompletions(() => ctx);
  const refreshAutocomplete = () =>
    editor.setAutocompleteProvider(
      createAutocompleteProvider(
        commandCatalogue({
          templates,
          skills: deps.skills ?? [],
          commands: deps.commands ?? [],
        }).map((entry) => ({
          name: entry.name,
          description:
            entry.kind === "command" ? entry.description : `${entry.kind}: ${entry.description}`,
          ...(entry.kind === "template" &&
            entry.template.argumentHint && { argumentHint: entry.template.argumentHint }),
          ...(entry.kind === "skill" &&
            entry.skill.argumentHint && { argumentHint: entry.skill.argumentHint }),
          ...(entry.kind === "command" &&
            builtinArguments[entry.name] && {
              getArgumentCompletions: builtinArguments[entry.name],
            }),
          ...(entry.kind === "extension" &&
            entry.extension.getArgumentCompletions && {
              async getArgumentCompletions(argumentPrefix: string) {
                if (stopped || exiting) return null;
                try {
                  const items = await entry.extension.getArgumentCompletions?.(argumentPrefix);
                  if (stopped || exiting || !Array.isArray(items)) return null;
                  const completions = [...items];
                  for (const item of completions) {
                    if (
                      typeof item !== "object" ||
                      item === null ||
                      typeof item.value !== "string" ||
                      typeof item.label !== "string" ||
                      (item.description !== undefined && typeof item.description !== "string")
                    )
                      return null;
                  }
                  return completions;
                } catch {
                  return null;
                }
              },
            }),
        })),
        cwd,
      ),
    );
  refreshAutocomplete();
  // 底部组件只组装一次;两种屏幕模式与离线导出复用同一顺序。
  const bottom = new Retoned();
  bottom.addChild(new Spacer(1));
  bottom.addChild(new ColdCacheLine(() => ctx));
  bottom.addChild(aboveEditor);
  bottom.addChild(editorSlot);
  bottom.addChild(belowEditor);
  bottom.addChild(footer);
  /** 对话框都停靠在底部:一条淡线与对话分开,盖住整个输入区(顶上那行空行除外)。 */
  const docked: OverlayOptions = {
    width: "100%",
    anchor: "bottom-left",
    dock: {
      rule: (width) => c.subtle("─".repeat(width)),
      cover: (width) => bottom.render(width).length - 1,
    },
  };
  let scroll: ScrollView | undefined;
  if (isViewportTUI(tui)) {
    const body = new Container();
    body.addChild(transcript);
    body.addChild(live);
    const top = new Container();
    top.addChild(headerRoot);
    top.addChild(new Spacer(1));
    scroll = new ScrollView(body, { follow: "end", primary: true, overscroll: "chain" });
    tui.hasDraft = () => editor.getText() !== "";
    tui.setLayoutRoot(
      new VStack([
        { component: top, basis: "auto" },
        { component: scroll, basis: 0, grow: 1, minSize: 1 },
        { component: bottom, basis: "auto", shrink: 1, minSize: 1 },
      ]),
    );
  } else {
    tui.addChild(headerRoot);
    tui.addChild(new Spacer(1));
    tui.addChild(transcript);
    tui.addChild(live);
    tui.addChild(bottom);
  }
  // ---------- Agent:事实走订阅,临时生成状态走统一流入口 ----------
  // 关掉的工具(配置 tools.disable、/tools)不随请求发出;全表仍在 ctx.tools 里,开关随时可翻。
  const disabledTools = new Set(deps.disabledTools ?? []);
  const agent = new Agent({
    ...(deps.steeringMode && { steeringMode: deps.steeringMode }),
    ...(deps.followUpMode && { followUpMode: deps.followUpMode }),
    ...(deps.beforeCompaction && { beforeCompaction: deps.beforeCompaction }),
    ...(deps.onCompaction && { onCompaction: deps.onCompaction }),
    // 目标模式随时可能设上,所以总要看运行的开始与结束;没有目标时它什么也不做。
    onRun: (notice) => {
      ctx.goal?.onRun(notice);
      ctx.loops?.onRun(notice);
      return deps.onRun?.(notice);
    },
    active: () => ctx.active(),
    ...(deps.tasks && { tasks: deps.tasks }),
    backgroundReady: () => !ctx.work.preparing,
    onContinuationError: (error) => {
      const message = `Continuation failed: ${errorMessage(error)}`;
      if (ctx.active()) ctx.note(failed(message));
      else console.error(message);
    },
    ...(savedInputs && { pending: savedInputs.pending }),
    onPendingChange: (pending) => {
      deps.inputs?.setPending(pending);
      // pending通知仍在Agent所有权内;界面在同栈收尾后读取真实运行状态。
      queueMicrotask(() => ctx.updateStatus());
    },
    log,
    provider: deps.provider,
    virtualModel: () => ctx.model.info.virtual === true,
    ...(deps.resolveModel && { resolveModel: deps.resolveModel }),
    onRequestModel: (model, index) => ctx.req.providersAt.set(index, model.provider),
    tools: () => tools.filter((t) => !disabledTools.has(t.name)),
    compaction,
    ...(deps.effort && { effort: deps.effort }),
    ...(deps.facts && { facts: deps.facts }),
    ...(deps.planReminder !== undefined && { planReminder: deps.planReminder }),
    ...(deps.autoRetry !== undefined && { autoRetry: deps.autoRetry }),
    cacheWarming: {
      ...cacheWarmingOptions({
        mode: deps.cacheWarming,
        settings: () => deps.settings,
        providerName: () => ctx.model.info.providerName,
        handlers: () => deps.cacheWarmingHandlers ?? [],
      }),
      ...(deps.clock && { now: deps.clock.now, setTimer: deps.clock.setTimer }),
    },
    slots: { ...deps.slots },
    ...(deps.review && { beforeIdle: deps.review.beforeIdle }),
    onStream: (update) => {
      if (!stopped) streamUpdate(ctx, update);
    },
  });

  const work = new SessionWork({
    ...(deps.onOperation && { onOperation: deps.onOperation }),
    agent,
    ...(deps.inputHandlers && { inputHandlers: deps.inputHandlers }),
    ...(deps.inputErrorPolicy && { inputErrorPolicy: deps.inputErrorPolicy }),
    ...(deps.lifecycleErrorPolicy && { lifecycleErrorPolicy: deps.lifecycleErrorPolicy }),
    ...(deps.beforeOperationHandlers && { beforeOperationHandlers: deps.beforeOperationHandlers }),
    active: () => ctx.active(),
    report: (message) => ctx.note(failed(message)),
    changed: () => {
      ctx.updateStatus();
      agent.backgroundChanged();
    },
  });

  // ---------- 检视器 ----------
  const defs = (): ToolDef[] =>
    agent.declaredTools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  const readRecording = recordingReader();
  const sessions = (): SessionSource[] => [
    {
      name: "main",
      events: log.events,
      ...(log.recording && { recordingDirectory: log.recording.directory }),
      recordingFor: (i: number, section?: RecordingSection) =>
        deps.recordingFor
          ? deps.recordingFor(log, i, section)
          : readRecording(log, log.path ?? deps.info.sessionFile, i, section),
    },
    ...ctx.children.views.map((v) => ({
      name: v.info.type === "review" ? subName(v.info) : `${subName(v.info)} ${brief(v.info.task)}`,
      events: v.info.log.events,
      ...(v.info.log.recording && { recordingDirectory: v.info.log.recording.directory }),
      recordingFor: (i: number, section?: RecordingSection) =>
        deps.recordingFor
          ? deps.recordingFor(v.info.log, i, section)
          : v.info.log.path
            ? readRecording(v.info.log, v.info.log.path, i, section)
            : undefined,
    })),
  ];
  const inspector = new RequestInspector({
    events: () => log.events,
    sessions,
    childLogs: () => childSessionEvents(ctx),
    // 恢复的会话拿不到当时的 provider 对象;模型名相同就用当前的重建线路正文,否则如实缺省。
    providerFor: (i) => {
      const known = ctx.req.providersAt.get(i);
      if (known) return known;
      const e = log.events[i];
      return e?.type === "request" &&
        e.model === agent.provider.model &&
        !ctx.model.info.virtual &&
        (!e.provider || e.provider === ctx.model.info.providerName)
        ? agent.provider
        : undefined;
    },
    currentProvider: () => agent.provider,
    currentModelLocator: () => `${ctx.model.info.providerName}/${ctx.model.info.model}`,
    tools: defs,
    priceFor: (model) => spendPrice(ctx)(model),
    rows: () => deps.terminal.rows,
    ...(deps.imageWidthCells !== undefined && { imageWidthCells: deps.imageWidthCells }),
    lastSent: () => ctx.req.lastSent,
    contextWindow: () => displayContextWindow(ctx),
    running: () => work.busy,
    readOnlyReason: () => deps.readOnlyReason,
    onClose: () => ctx.inspector.close(),
    onAction: (action, row) => void contextAction(ctx, action, row),
    onBlock: (target, block) => contentBlockAction(ctx, target, block),
    onSection: (target, section, action) => systemSectionAction(ctx, target, section, action),
    pages: inspectorPages(() => ctx),
    onTools: () => {
      ctx.inspector.close();
      void command(ctx, "/tools");
    },
    requestRender: () => tui.requestRender(),
  });

  // ---------- ctx:模块共享的全部状态与少数动作 ----------
  const ctx: TuiContext = {
    deps,
    logs: deps.sessionLogs ?? (() => [log, ...ctx.children.views.map((v) => v.info.log)]),
    cwd,
    setupBase: structuredClone(
      deps.startupSettings ??
        mergeSetup(
          deps.settings?.settingLayers?.().defaults ?? {},
          deps.settings?.settingLayers?.().preset ?? {},
        ),
    ),
    log,
    tools,
    compaction,
    agent,
    work,
    goal: undefined,
    loops: undefined,
    tui,
    header,
    root: transcript,
    transcript,
    scroll,
    steps: [],
    live,
    status,
    editor,
    templates,
    commands: deps.commands ?? [],
    runShortcut,
    toolRenderRows: new Map(),
    extensionComponents: new Set(),
    skills: deps.skills ?? [],
    model: { info: deps.info, effortLevels: deps.effortLevels, contextWindow: compaction.window },
    draftImages: savedInputs?.draft.images ?? [],
    typed: new Map(),
    inputReading: undefined,
    view: {
      foldResults: deps.fold ?? true,
      foldLines: deps.foldLines ?? FOLD_HEAD,
      results: { ...DEFAULT_RESULT_VIEWS, ...deps.results },
      afterUser: false,
      foldSteps: deps.foldSteps ?? FOLD_STEPS,
      otherSteps: [],
      routeLines: new Map(),
      selectedStep: undefined,
      pulse: [],
      sealFrame: 0,
      showReasoning: false,
      shellAsText: false,
      childMode: "tail",
      firstRun: undefined,
      streaming: undefined,
      streamBuffer: "",
      toolStreams: new Map(),
      streamTimer: undefined,
      focused: undefined,
      turnStartedAt: undefined,
      reasoningView: undefined,
      reasoningBuffer: "",
      loaderTimer: undefined,
      folds: [],
      openCalls: [],
      pendingEdits: new Map(),
      reviewFeedback: undefined,
      reasoningNodes: [],
      lastUsage: undefined,
      cacheCause: undefined,
    },
    req: {
      count: 0,
      lastIndex: -1,
      finalRequestIndex: log.events.reduce((last, e, i) => (e.type === "request" ? i : last), -1),
      lastTurnIndex: -1,
      lastCompactionIndex: -1,
      providersAt: new Map(),
      predictedAt: new Map(),
      lastSent: undefined,
    },
    slots: {
      state: initialSlotState(deps),
      toolPrompts: {
        style: deps.toolPrompts?.style ?? "explain",
        descriptions: { ...deps.toolPrompts?.descriptions },
      },
      disabledTools,
      lateTools: new LateTools(
        () => deps.mcp?.sources?.() ?? [],
        () => tools,
        (names) => {
          if (!ctx.active()) return;
          for (const name of names) disabledTools.add(name);
          applyTools(ctx);
          ctx.updateStatus();
        },
      ),
    },
    children: { views: [], slots: new Map() },
    dialog: {
      overlay: undefined,
      component: undefined,
      open(component, onClose) {
        ctx.dialog.close();
        cancelDialog = onClose;
        ctx.dialog.component = component;
        ctx.dialog.overlay = tui.showOverlay(component, docked);
        quitPrompt?.overlay.focus();
        tui.requestRender();
        reportProgram();
        // 命令层在等"选单开了"这个信号,好把控制权交回去。
        ctx.dialog.onOpen?.();
      },
      close() {
        const cancel = cancelDialog;
        cancelDialog = undefined;
        cancel?.();
        if (!ctx.dialog.overlay) return;
        ctx.dialog.overlay.hide();
        ctx.dialog.overlay = undefined;
        ctx.dialog.component = undefined;
        tui.requestRender();
        reportProgram();
      },
    },
    inspector: {
      view: inspector,
      overlay: undefined,
      open(opts = {}) {
        if (ctx.inspector.overlay) return;
        // keep:调用方已经定好位(如 /raw N),不回到列表。
        if (!opts.keep) inspector.reset();
        ctx.inspector.overlay = tui.showOverlay(inspector, {
          width: "100%",
          maxHeight: "100%",
          anchor: "top-left",
        });
        tui.requestRender();
      },
      close() {
        if (!ctx.inspector.overlay) return;
        ctx.inspector.overlay.hide();
        ctx.inspector.overlay = undefined;
        inspector.leavePage();
        tui.requestRender();
      },
    },
    note(text) {
      transcript.addChild(new Block(text));
      tui.requestRender();
    },
    redrawResults() {
      for (const fold of ctx.view.folds) fold.reset();
      tui.requestRender();
    },
    applyTools: () => applyTools(ctx),
    notify(text) {
      const mode = deps.notify ?? "unfocused";
      if (externalEdit || mode === "off") return;
      if (mode === "unfocused") {
        if (ctx.view.focused) return;
        // 从没报告过焦点:不知道人在不在,只为等得久的回合出声。
        const waited = runStartedAt === undefined ? 0 : Date.now() - runStartedAt;
        if (ctx.view.focused === undefined && waited < UNSURE_NOTIFY_MS) return;
      }
      deps.terminal.write(notifySequence(`clarook · ${projectName()}`, text));
    },
    // 朱印呼吸:模型工作时印章按四个相位缓慢明暗,两秒一息;空闲时定在最亮。
    updateHeader() {
      const { info } = ctx.model;
      const actual = currentDispatch(ctx);
      const actualName = actual
        ? `${actual.provider ? `${actual.provider}/` : ""}${actual.model}`
        : undefined;
      const window = displayContextWindow(ctx);
      const modelLabel = info.virtual
        ? `${info.model} → ${actualName ?? "selecting model"}`
        : info.model;
      const windowLabel = info.virtual
        ? window
          ? c.subtle(`${fmtTok(window)} ctx (actual)`)
          : c.subtle("target window unknown")
        : contextTag(info);
      const name = sessionName(log.events);
      headerPlace = {
        extras: name ? [oneLine(name)] : [],
        directory: oneLine(homePath(ctx.cwd)),
      };
      // 印章之后的部分每次完整更新时算一遍;动画帧只重画印章,不重读模型与会话信息。
      const named = `${c.bold(c.brand("clarook"))}  ${c.text(modelLabel)}`;
      // 会话准备好之前的项目审核页也没有模型,那时不是缺 key,不提登录。
      const none = info.providerName === "none";
      headerRest = none
        ? `${c.bold(c.brand("clarook"))}  ${deps.unavailable ? `${c.danger("no model")}  ${c.subtle("/login to add an API key")}` : ""}`
        : [named, windowLabel].filter(Boolean).join("  ");
      drawHeader();
    },
    updateStatus,
    // 工作状态固定在输入区下方,滚回历史时仍然可见。
    showLoader(message) {
      ctx.hideLoader();
      // 紧接着又开始工作:不做收尾,直接进入新的呼吸。
      stopSettling();
      const startedAt = Date.now();
      ctx.view.turnStartedAt = startedAt;
      status.begin(message);
      // smooth 每帧只重画印章与状态行;steady 半秒一拍;off 只按秒刷新用时。头部其余内容与标题每秒刷一次。
      const mode = deps.animation ?? "smooth";
      const interval = mode === "smooth" ? FRAME_MS : mode === "steady" ? 500 : 1000;
      let ticks = 0;
      ctx.view.loaderTimer = setInterval(() => {
        ticks += 1;
        if (mode === "steady") ctx.view.sealFrame += 1;
        if ((ticks * interval) % 1000 < interval) {
          ctx.updateHeader();
          updateTitle();
        } else drawHeader();
        tui.requestRender();
      }, interval);
      tui.requestRender();
    },
    hideLoader() {
      const started = ctx.view.turnStartedAt;
      const wasRunning = ctx.view.loaderTimer !== undefined;
      if (ctx.view.loaderTimer) clearInterval(ctx.view.loaderTimer);
      ctx.view.loaderTimer = undefined;
      // 收尾:记下停下时的暗度,用一个短计时器把印章送回最亮。
      stopSettling();
      if (wasRunning && started !== undefined && (deps.animation ?? "smooth") === "smooth") {
        const at = Date.now();
        settling = {
          from: breath(at - started),
          at,
          index: Math.floor((at - started) / BREATH_MS),
        };
        settleTimer = setInterval(() => {
          if (Date.now() - at >= SETTLE_MS) stopSettling();
          drawHeader();
          tui.requestRender();
        }, FRAME_MS);
        settleTimer.unref?.();
      }
      ctx.view.sealFrame = 0;
      ctx.updateHeader();
      status.end();
    },
    threshold: () =>
      compactionThreshold(
        displayContextWindow(ctx),
        ctx.compaction.reserveTokens,
        ctx.compaction.ratio,
      ),
    // 当前模型的价格:配置接口优先,其次启动时带来的。
    priceFor: (model) =>
      deps.settings?.priceFor?.(
        model === ctx.model.info.model ? `${ctx.model.info.providerName}/${model}` : model,
      ) ?? (model === ctx.model.info.model ? deps.price : undefined),
    defs,
    renderReasoning: (s, kind) =>
      !ctx.view.showReasoning && ctx.extensionUI?.hiddenThinkingLabel !== undefined
        ? c.subtle(ctx.extensionUI.hiddenThinkingLabel)
        : thinkingLines(
            s,
            kind,
            ctx.view.showReasoning,
            Math.max(20, deps.terminal.columns - 24),
          ).join("\n"),
    exit:
      deps.onExit ??
      (() => {
        ctx.stop();
        process.exit(0);
      }),
    // 构造与回放只准备界面;启动成功后才允许保存所选配置。
    persistSetup() {},
    active: () => !stopped && !exiting,
    stop(options) {
      stopped = true;
      if (onSuspendSignal) process.removeListener("SIGTSTP", onSuspendSignal);
      // 停止的界面不再为这个会话发保活请求,也不再等它的旁问。
      agent.stopCacheWarming();
      clearTimeout(previewTimer);
      coldTimer?.clear();
      coldTimer = undefined;
      cancelSideQuestions(ctx);
      cancelCodeReviews(ctx);
      inspector.leavePage();
      ctx.goal?.stop();
      ctx.loops?.dispose();
      inputForms.dispose();
      externalEdit?.abort();
      work.cancelPreparation();
      if (ctx.view.streamTimer) clearTimeout(ctx.view.streamTimer);
      ctx.view.streamTimer = undefined;
      closeQuitPrompt();
      try {
        deps.inputs?.flush();
        log.recording?.flush();
      } finally {
        deps.inputs?.detach();
        for (const off of recordingOffs.values()) off();
        recordingOffs.clear();
        // 停止的界面不再消费日志;旧连接的迟到事件不能重新驱动它渲染。
        unsubscribeLog?.();
        unsubscribeLog = undefined;
        unsubscribeTasks?.();
        unsubscribeTasks = undefined;
        stopRunTimer();
        unwatchProcesses?.();
        unwatchProcesses = undefined;
        try {
          detachExtensions?.();
          detachExtensions = undefined;
          ctx.extensionUI?.dispose();
          for (const row of ctx.toolRenderRows.values()) row.dispose();
          ctx.toolRenderRows.clear();
          for (const component of ctx.extensionComponents) component.dispose();
          ctx.extensionComponents.clear();
          ctx.dialog.close();
          ctx.hideLoader();
          for (const v of ctx.children.views) v.dispose();
          if (!externalEdit) deps.terminal.write(FOCUS_OFF);
        } finally {
          stopFollowingTerminal();
          stopWatchingTheme();
          if (!externalEdit) tui.stop(options);
        }
      }
    },
  };
  const inputForms = new InputForms(
    ctx,
    () =>
      !ctx.dialog.overlay &&
      // 检视器与全屏搜索框都是叠层。
      !tui.hasOverlay() &&
      !ctx.extensionUI?.hasDialog &&
      !quitPrompt &&
      !externalEdit &&
      !editor.isShowingAutocomplete(),
    reportProgram,
  );
  ctx.goal = new GoalController({
    log,
    agent,
    ...(deps.tasks && { tasks: deps.tasks }),
    changed: () => {
      if (ctx.active()) ctx.updateStatus();
    },
    report: (message) => {
      if (ctx.active()) ctx.note(failed(message));
    },
    // 目标办完这次空闲、没有开新一轮:轮到欠着的循环。
    settled: () => ctx.loops?.drain(),
  });
  // 同一次空闲只开一轮:目标先,循环在 drain 里看 goal.busy 让路。
  ctx.loops = new LoopController({
    log,
    agent,
    ...(deps.clock && deps.clock),
    ready: () => ctx.active() && !ctx.work.preparing,
    yieldTo: () => ctx.goal?.busy ?? false,
    changed: () => {
      if (ctx.active()) ctx.updateStatus();
    },
    report: (message) => {
      if (ctx.active()) ctx.note(failed(message));
    },
  });
  const extensionUIHost = new ExtensionUIHost(ctx, {
    header: headerRoot,
    originalHeader: header,
    above: aboveEditor,
    below: belowEditor,
    editorSlot,
    editor,
    footer,
    originalFooter,
  });
  ctx.extensionUI = extensionUIHost;
  const runningShortcuts = new Set<string>();
  function runShortcut(shortcut: LoadedExtensionShortcut): void {
    if (
      !ctx.active() ||
      ctx.dialog.overlay ||
      ctx.inspector.overlay ||
      ctx.extensionUI?.hasDialog ||
      runningShortcuts.has(shortcut.key)
    )
      return;
    runningShortcuts.add(shortcut.key);
    void Promise.resolve()
      .then(() => {
        ctx.agent.allowExtensionWork();
        return shortcut.handler(commandContext({ cwd, log }));
      })
      .catch((error) => ctx.note(failed(`Extension shortcut error: ${errorMessage(error)}`)))
      .finally(() => runningShortcuts.delete(shortcut.key));
  }

  /** 会话目录的最后一段,让几个窗口的标题与通知分得开。目录名来自磁盘,控制字符不能进终端序列。 */
  const projectName = () => oneLine(basename(ctx.cwd) || ctx.cwd);

  /** 终端标题跟状态:运行中带用时,空闲带模型名。 */
  function updateTitle(): void {
    if (externalEdit) return;
    const started = ctx.view.turnStartedAt;
    const state = agent.running
      ? `running ${started ? `${Math.round((Date.now() - started) / 1000)}s` : ""}`.trim()
      : ctx.model.info.model;
    const title = `clarook · ${projectName()} · ${state}`;
    deps.terminal.setTitle(ctx.extensionUI?.title ?? title);
  }

  /** 宿主替用户停下来问的(信任页、换会话时的选择);用户自己打开的菜单不算在等他。 */
  let hostAsk: { kind: BlockedKind; message: string } | undefined;
  const asking = <T>(kind: BlockedKind, message: string, open: () => Promise<T>): Promise<T> => {
    const ask = { kind, message };
    hostAsk = ask;
    return open().finally(() => {
      if (hostAsk === ask) hostAsk = undefined;
      reportProgram();
    });
  };
  function waitingOnUser(busy: boolean): { kind: BlockedKind; message: string } | undefined {
    const { component } = ctx.dialog;
    // 一轮正跑着时用户自己打开登录页,工作没有停。
    if (component instanceof LoginDialog && !busy) return { kind: "auth", message: "Log in" };
    if (inputForms.waiting) return { kind: "question", message: inputForms.waiting };
    if (hostAsk && component) return hostAsk;
    const question = ctx.extensionUI?.question;
    return question === undefined ? undefined : { kind: "question", message: question };
  }

  /** 停着时报给终端的结局:上一次运行怎样结束的。用户答过问题或打开新会话后就只是空闲。 */
  let resting: ProgramState = { state: "idle" };
  let reporting: NodeJS.Immediate | undefined;
  let named = 0;
  let shownName: string | undefined;
  let saved = false;
  /** 状态变了就来叫一声;同一拍里的几次变化(一轮接一轮、一页接一页的提问)只报最后的样子。 */
  function reportProgram(): void {
    if (!deps.terminal.program || reporting) return;
    reporting = setImmediate(() => {
      reporting = undefined;
      const { program } = deps.terminal;
      if (!program || stopped || replaying || externalEdit) return;
      const { events } = log;
      for (; named < events.length; named++) {
        const event = events[named];
        if (event?.type === "session/name") shownName = event.name || undefined;
      }
      const busy = work.busy || ctx.goal?.busy === true;
      const waiting = waitingOnUser(busy);
      if (waiting && !busy) resting = { state: "idle" };
      const status: ProgramState = waiting
        ? { state: "blocked", ...waiting }
        : busy
          ? { state: "working" }
          : resting;
      program.report({ ...status, message: status.message ?? shownName });
      // 文件还没写出来时报了也接不回去。
      saved ||= log.path !== undefined && existsSync(log.path);
      program.resumable(
        saved && log.path
          ? { argv: ["clarook", "--resume", resolve(log.path)], cwd: resolve(ctx.cwd) }
          : undefined,
      );
    });
  }

  let wasRunning = false;
  let runStartedAt: number | undefined;
  let runFrom = 0;
  let replaying = false;
  const turnLines = new TurnLines(ctx);
  let runTimer: NodeJS.Timeout | undefined;
  const tickRun = () => tui.requestRender();
  const stopRunTimer = () => {
    clearInterval(runTimer);
    runTimer = undefined;
  };
  /** 通知和标题跟随执行状态;固定状态区自己按实际宽度投影。 */
  function updateStatus(): void {
    // 历史回放期间每条事件都会走到这里;结果只在回放结束后的那一次 updateStatus 有用。
    if (stopped || replaying) return;
    // 运行中的扩展对话可能新开覆盖层;确认仍应位于顶层,防止看到对话却操作了退出。
    if (quitPrompt && !quitPrompt.overlay.isFocused()) quitPrompt.overlay.focus();
    // 兜底记录会话方案:运行中每条事件都会走到这里,只在空闲时比对。改设置的入口自己会立即记录。
    if (!agent.running) ctx.persistSetup();
    // 回合结束(运行 → 空闲)时通知一次。之后的说明行回到根上,不进最后一步。
    if (wasRunning && !agent.running) {
      ctx.transcript = ctx.root;
      const outcome = turnLines.settle(runFrom);
      const word = outcome ? OUTCOME_WORDS[outcome] : runEnded(ctx.log.events.slice(runFrom));
      ctx.notify(`${word} · ${fmtDuration(Date.now() - (runStartedAt ?? Date.now()))}`);
      resting =
        word === "failed"
          ? { state: "error", message: runFailure(ctx.log.events.slice(runFrom)) }
          : { state: word === "interrupted" ? "idle" : "done" };
    }
    if (!agent.running) runStartedAt = undefined;
    else if (!wasRunning) {
      runStartedAt = Date.now();
      // 状态先更新,事件后写。
      runFrom = ctx.log.events.length;
    }
    // 后台报告、目标与循环自己开的一轮没有工作动效的计时器:每秒重画一次,工具的已跑时间才会走。
    if (agent.running && !ctx.view.loaderTimer) runTimer ??= setInterval(tickRun, 1000);
    else stopRunTimer();
    wasRunning = agent.running;
    updateTitle();
    reportProgram();
    scheduleColdCache();
    tui.requestRender();
  }

  // 冷缓存提示只在“最近一次使用 + 寿命”那一刻变化:只排这一个定时器,不按秒刷新。
  let coldTimer: { clear(): void } | undefined;
  let coldAt: number | undefined;
  function scheduleColdCache(): void {
    const now = deps.clock?.now() ?? Date.now();
    const expiry = agent.running ? undefined : coldCacheExpiry(log.events, cacheTtlMs(ctx));
    const target = expiry !== undefined && expiry >= now ? expiry + 1 : undefined;
    if (target === coldAt) return;
    coldTimer?.clear();
    coldTimer = undefined;
    coldAt = target;
    if (target === undefined) return;
    const run = () => {
      coldTimer = undefined;
      coldAt = undefined;
      if (!stopped) tui.requestRender();
    };
    if (deps.clock) coldTimer = deps.clock.setTimer(run, target - now);
    else {
      const timer = setTimeout(run, target - now);
      timer.unref?.();
      coldTimer = { clear: () => clearTimeout(timer) };
    }
  }

  const recordingOffs = new Map<EventLog, () => void>();
  const watchRecording = (source: EventLog) => {
    if (recordingOffs.has(source)) return;
    let shownError: string | undefined;
    const off = source.recording?.subscribe(() => {
      const recording = source.recording;
      if (recording?.error && !recording.full && recording.error !== shownError)
        ctx.note(
          failed(
            `Saving failed: ${recording.error}. Retrying; work continues until the buffer fills.`,
          ),
        );
      shownError = recording?.error;
      tui.requestRender();
    });
    if (off) recordingOffs.set(source, off);
  };
  function closeQuitPrompt(): void {
    quitPrompt?.overlay.hide();
    quitPrompt = undefined;
  }
  try {
    const shortcutKeys = new Set<string>();
    const reserved = new Set(
      Object.values(extensionKeys())
        .flat()
        .map((key) => key.toLowerCase()),
    );
    for (const shortcut of deps.shortcuts ?? []) {
      const key = shortcut.key.toLowerCase();
      if (reserved.has(key) || shortcutKeys.has(key))
        throw new Error(
          `Extension shortcut ${shortcut.key} in ${shortcut.source} conflicts with another shortcut`,
        );
      shortcutKeys.add(key);
    }
    // 焦点事件:通知只在终端失焦时发。
    deps.terminal.write(FOCUS_ON);
    for (const source of ctx.logs()) watchRecording(source);
    unwatchProcesses = watchBackgroundProcesses((changed) => {
      if (changed) ctx.updateStatus();
      else if (ctx.dialog.component instanceof TasksView) tui.requestRender();
    });
    unsubscribeTasks = deps.tasks?.subscribe(() => {
      for (const child of ctx.children.views) child.refresh();
      turnLines.refresh();
      ctx.updateStatus();
    });

    // ---------- 历史回放与订阅:屏幕即历史,历史与新事件长得一样 ----------
    let directory: string | undefined;
    const showHistory = () => {
      replaying = true;
      try {
        unsubscribeLog = followHistory(log, 0, (e, index) => {
          if (e.type === "session/directory") directory = e.cwd;
          // 旁问的重试与失败不改主回合的状态。
          if (
            !(
              (e.type === "retry" || e.type === "request/error") &&
              isSideRequest(log.at(e.request))
            )
          )
            status.observe(e);
          transcript.draw(index, () => render(ctx, e, index, directory));
          turnLines.observe(e, index);
        });
        turnLines.settle();
      } finally {
        replaying = false;
      }
      if (log.events.length === 0) return;
      // 打开或切换到已有会话:以前的输入按先后进编辑器历史,↑ 与本进程里提交过的一样取得到。
      for (const { text } of typedInputs(log.events)) editor.addToHistory(text);
      if (deps.info.resumed) {
        ctx.note(
          said(`resumed: ${log.events.length} events, appending to ${deps.info.sessionFile}`),
        );
      }
      // 读不了的子会话文件:会话照常打开,这里各说一行,/tasks 里也列着。
      for (const child of deps.tasks?.unreadable() ?? [])
        ctx.note(failed(plainDisplayText(unreadableChildNotice(child))));
      // 日志里还没结束的目标以暂停接回:不发请求,对话里那一行由它记下的 pause 事件画。
      const goal = unfinishedGoal(log.events);
      if (goal !== undefined) ctx.goal?.restore(goal);
      // 循环不接回:无人看着时不花钱。不建计时器,不发请求,只说明一行。
      const loops = unfinishedLoops(log.events);
      if (loops.length)
        ctx.note(
          said(
            `${loops.length === 1 ? `Loop #${loops[0]}` : `Loops ${loops.map((id) => `#${id}`).join(", ")}`} ended with the previous run · /loop INTERVAL PROMPT starts one again`,
          ),
        );
    };
    if (deps.preview && log.events.length > 0) {
      previewTimer = setTimeout(() => {
        previewTimer = undefined;
        try {
          transcript.drawBefore(showHistory);
        } catch (error) {
          deps.preview?.(error);
          return;
        }
        ctx.updateHeader();
        ctx.updateStatus();
        tui.requestRender();
      }, PREVIEW_DELAY_MS);
    } else showHistory();
    if (log.events.length === 0) {
      log.append({
        type: "session/start",
        at: now(),
        model: deps.info.model,
        system: deps.systemPrompt ?? "",
      });
      log.append(newSessionIdentity());
    }
    if (!log.events.some((e) => e.type === "user/message" || e.type === "user/shell")) {
      // 首屏一行占位;没 key 时连这一行也不要,屏幕上只有头部与登录对话框。
      if (deps.info.providerName !== "none") {
        ctx.view.firstRun = new Text(firstRunLines().join("\n"), 1, 0);
        transcript.addChild(ctx.view.firstRun);
      }
    }
    ctx.updateHeader();
    updateStatus();

    // ---------- 输入 ----------
    editor.onSubmit = (raw) => {
      // 编辑器先清空再回调;接收成功前恢复草稿,让附图归属与失败保留走同一条路径。
      editor.setText(raw);
      const text = raw.trim();
      if (ctx.inputReading) {
        ctx.note(said("Still preparing your input; send after it is ready."));
        return;
      }
      if (!text && !ctx.draftImages.length) return;
      editor.addToHistory(text);
      // 翻着历史时提交:回到底部,命令的回执与消息都看得见。
      ctx.scroll?.scrollToEnd();
      if (text.startsWith("/")) {
        void command(ctx, text);
      } else void submit(ctx, text);
    };
    if (savedInputs) editor.setText(savedInputs.draft.text);
    deps.inputs?.bind((error) =>
      ctx.note(
        failed(
          `Input saving failed: ${error.message}. Keep this session open and retry with /session inputs.`,
        ),
      ),
    );
    editor.onChange = () => {
      if (!editor.getExpandedText()) ctx.view.shellAsText = false;
      deps.inputs?.setDraft(editor.getExpandedText(), ctx.draftImages);
    };

    // Ctrl+Z 与外部发来的 SIGTSTP:先把终端还给 shell(退出全屏、关鼠标与键盘协议),再真正停下。
    // 发给自己的 SIGSTOP 在 kill 返回前生效,返回时进程已被 fg 继续,于是就地重新接管终端并整屏重画。
    // 不靠 SIGCONT 监听:终端停掉后事件循环里没有别的句柄,进程会在监听触发前退出。
    function suspend(): void {
      if (process.platform === "win32" || stopped || externalEdit) return;
      terminal.write(FOCUS_OFF);
      deps.terminal.program?.away();
      // 只是暂时离开:全屏模式不把整段对话抄进回滚,否则每离开一次多一份。
      tui.stop({ preserveScreen: isViewportTUI(tui) });
      try {
        process.kill(process.pid, "SIGSTOP");
      } finally {
        if (!stopped) {
          tui.start();
          terminal.write(FOCUS_ON);
          updateTitle();
          reportProgram();
          tui.requestRender(true);
        }
      }
    }
    if (process.platform !== "win32") {
      onSuspendSignal = () => suspend();
      process.on("SIGTSTP", onSuspendSignal);
    }

    async function editDraft(): Promise<void> {
      if (externalEdit) return;
      externalEdit = new AbortController();
      const text = editor.getExpandedText();
      try {
        terminal.write(FOCUS_OFF);
        deps.terminal.program?.away();
        // 与挂起一样只是暂时离开,不抄进回滚。
        tui.stop({ preserveScreen: isViewportTUI(tui) });
        const edited = await editDraftExternally(
          deps.externalEditor,
          text,
          ctx.cwd,
          externalEdit.signal,
        );
        // 等待期间会话或草稿可能被其他宿主操作更新。只替换仍对应原输入的文字。
        if (ctx.active() && editor.getExpandedText() === text) editor.setText(edited);
      } catch (error) {
        if (!stopped) ctx.note(failed(`External editor: ${errorMessage(error)}`));
      } finally {
        externalEdit = undefined;
        if (!stopped) {
          tui.start();
          terminal.write(FOCUS_ON);
          updateTitle();
          reportProgram();
          tui.requestRender(true);
        }
      }
    }

    /**
     * 输入框在前台且草稿不空:清掉文字与图片,一次撤销全部找回。返回 false 时没有动草稿。
     * 有界面盖着输入框时不清:用户看不见的草稿不该因为一次按键消失。
     */
    function clearDraft(): boolean {
      if (
        quitPrompt ||
        ctx.dialog.overlay ||
        ctx.inspector.overlay ||
        ctx.extensionUI?.hasDialog ||
        (!editor.getText() && !ctx.draftImages.length)
      )
        return false;
      const images = ctx.draftImages;
      const { shellAsText } = ctx.view;
      ctx.draftImages = [];
      const cleared = editor.clear(() => {
        ctx.draftImages = [...images, ...ctx.draftImages];
        // 标成聊天文字的 "!…" 找回来仍是聊天文字,不变成 shell 命令。
        ctx.view.shellAsText = shellAsText;
      });
      if (!cleared) ctx.draftImages = images;
      else {
        // 刚发出的消息还在读图时,清掉草稿就是不发了。
        ctx.inputReading?.abort();
        tui.requestRender();
      }
      return cleared;
    }

    function askToQuit(): void {
      if (exiting || quitPrompt) return;
      const picker = new ListPicker(
        "Quit Clarook",
        [
          {
            label: "Continue using Clarook",
            note: "Return to the current view. No work is cancelled.",
            current: true,
          },
          {
            label: "Exit",
            note: [
              "Cancel active work and close Clarook. External work may continue until cancellation completes.",
              deps.inputs?.saving
                ? "Save drafts and queued messages for later."
                : "Input saving is off; unsaved input will be lost.",
            ].join("\n"),
          },
        ],
        `${keyLabel("app.quit")} exit · ${K.move} choose · ${K.enter} select · ${K.esc} back`,
        (row) => {
          closeQuitPrompt();
          if (row.label === "Exit") ctx.exit();
        },
        closeQuitPrompt,
        () => tui.requestRender(),
        () => deps.terminal.rows,
        false, // 退出会取消活动工作:上下键到首尾就停。
      );
      quitPrompt = {
        picker,
        overlay: tui.showOverlay(picker, docked),
      };
    }

    const pasteInput = async (get: (signal: AbortSignal) => Promise<ClipboardInput>) => {
      if (ctx.inputReading) {
        ctx.note(said("Still preparing your input; paste again after it is ready."));
        return;
      }
      const reading = new AbortController();
      ctx.inputReading = reading;
      tui.requestRender();
      try {
        const value = await get(reading.signal);
        const fitted = value.image
          ? { image: value.image, note: value.note }
          : value.text
            ? await imageFromPath(value.text, ctx.cwd, reading.signal)
            : undefined;
        if (stopped) return;
        reading.signal.throwIfAborted();
        if (fitted) {
          ctx.draftImages = [...ctx.draftImages, fitted.image];
          deps.inputs?.setDraft(editor.getExpandedText(), ctx.draftImages);
          // 草稿里的图片不带说明句,只在界面上说一次;模型看不到这一句。
          if (fitted.note) ctx.note(c.subtle(`· image added. ${fitted.note}`));
        } else if (value.text) {
          editor.handleInput(`\x1b[200~${cleanPasteText(value.text)}\x1b[201~`);
        } else ctx.note(said("No image or text on the clipboard."));
      } catch (error) {
        if (!stopped)
          ctx.note(
            reading.signal.aborted
              ? said("Paste cancelled. Draft unchanged.")
              : failed(`Paste failed: ${(error as Error).message}. Draft unchanged.`),
          );
      } finally {
        ctx.inputReading = undefined;
        if (!stopped) tui.requestRender();
      }
    };

    /** app.message.dequeue:排队与暂停的用户消息(不含扩展消息)撤回,按先后接在草稿前面;图片一并回到草稿。 */
    const dequeueInputs = (items = agent.pending.filter((item) => !item.custom)) => {
      if (!items.length) {
        ctx.note(said("no queued messages to bring back"));
        return;
      }
      for (const item of items) agent.removePending(item.id);
      const back = items.map((item) => ctx.typed.get(item.id) ?? item);
      ctx.draftImages = [...back.flatMap((item) => item.images ?? []), ...ctx.draftImages];
      editor.setText(
        [...back.map((item) => item.text), editor.getExpandedText()]
          .filter((text) => text.trim())
          .join("\n\n"),
      );
      deps.inputs?.setDraft(editor.getExpandedText(), ctx.draftImages);
      ctx.note(c.subtle(`· ${plural(items.length, "queued message")} back in the editor`));
      ctx.updateStatus();
    };

    tui.addInputListener((data) => {
      const originalData = data;
      const released = isKeyRelease(data);
      // 终止/保存等宿主按键先处理;扩展不能绕过已有对话与登录焦点。
      if (
        ctx.active() &&
        !ctx.dialog.overlay &&
        !ctx.inspector.overlay &&
        !quitPrompt &&
        !exiting &&
        !pressed(data, "app.quit") &&
        !pressed(data, "app.save")
      ) {
        const protectedInput = Object.values(extensionKeys())
          .flat()
          .some((key) => matchesKey(data, key));
        const result =
          ctx.extensionUI?.hasDialog || !protectedInput ? ctx.extensionUI?.input(data) : false;
        if (result === true) return { consume: true };
        if (result && typeof result === "object") data = result.data;
        if (!ctx.extensionUI?.hasDialog && !released)
          for (const shortcut of deps.shortcuts ?? [])
            if (matchesKey(data, shortcut.key)) {
              ctx.runShortcut(shortcut);
              return { consume: true };
            }
      }
      // Kitty 协议也报告松开。应用动作只认按下,否则一次 Ctrl+C 先清草稿、松手又弹退出框。
      if (released) return data === originalData ? undefined : { data };
      if (!exiting && !quitPrompt && !ctx.inspector.overlay && !ctx.dialog.overlay) {
        // Shift 组合键可能是转义序列;粘贴进来的命令同样算。
        const typed = decodePrintableKey(data) ?? data;
        if (/^[/!！]/.test(typed.startsWith(PASTE_START) ? typed.slice(PASTE_START.length) : typed))
          dropOfferedNote(ctx);
        if (pressed(data, "app.suspend")) {
          suspend();
          return { consume: true };
        }
        if (!ctx.extensionUI?.hasDialog && pressed(data, "app.editor.external")) {
          void editDraft();
          return { consume: true };
        }
        if (pressed(data, "app.clipboard.pasteImage")) {
          void pasteInput(deps.readClipboard ?? readClipboardInput);
          return { consume: true };
        }
        if (data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~")) {
          const pasted = data.slice(6, -6);
          // 上一次输入还在读图时当普通文字放进输入框,不丢掉。
          if (!ctx.inputReading && isImagePath(pasted)) {
            void pasteInput(async () => ({ text: pasted }));
            return { consume: true };
          }
          return { data: `\x1b[200~${cleanPasteText(pasted)}\x1b[201~` };
        }
        if (pressed(data, "app.images")) {
          let selected = 0;
          ctx.dialog.open({
            invalidate() {},
            render(width) {
              const line = (s: string) => truncateToWidth(s, Math.max(1, width - 2));
              const count = Math.max(1, terminal.rows - 8);
              const start = Math.max(0, selected - count + 1);
              return [
                line(
                  ` Draft images · ${ctx.draftImages.length} attached · ${K.enter} sends from editor`,
                ),
                "",
                ...ctx.draftImages.slice(start, start + count).map((image, index) => {
                  const i = start + index;
                  const text = ` ${selected === i ? G.cursor : " "} ${i + 1}. ${image.name ?? image.mimeType} · ${imageBytes(image)} bytes`;
                  return line(selected === i ? selectedText(text) : c.text(text));
                }),
                ...(ctx.draftImages.length ? [] : [" No images attached."]),
                "",
                ` ${K.move} select · ${keyLabel("app.list.remove")} remove · ${K.esc} back`,
              ];
            },
            handleInput(key) {
              if (pressed(key, "tui.select.cancel")) ctx.dialog.close();
              else if (pressed(key, "tui.select.up")) selected = Math.max(0, selected - 1);
              else if (pressed(key, "tui.select.down"))
                selected = Math.min(ctx.draftImages.length - 1, selected + 1);
              else if (pressed(key, "app.list.remove")) {
                ctx.draftImages = ctx.draftImages.filter((_, i) => i !== selected);
                selected = Math.max(0, Math.min(selected, ctx.draftImages.length - 1));
                deps.inputs?.setDraft(editor.getExpandedText(), ctx.draftImages);
              }
              tui.requestRender();
            },
          });
          return { consume: true };
        }
      }
      if (pressed(data, "app.save")) {
        if (!exiting && !quitPrompt && ctx.dialog.component instanceof LoginDialog) {
          ctx.dialog.component.handleInput(data);
          return { consume: true };
        }
        for (const source of ctx.logs()) source.recording?.flush();
        tui.requestRender();
        return { consume: true };
      }
      if (pressed(data, "app.quit")) {
        // 已开始收尾时复用宿主的幂等关闭请求,不另开确认或强退。
        if (exiting) ctx.exit();
        // 搜索框开着时这一下是关它,不动草稿。
        // 确认框开着时再按一次就是确认:连按两次退出。
        else if (quitPrompt) ctx.exit();
        else if (!(isViewportTUI(tui) && tui.dismissSearch()) && !clearDraft()) askToQuit();
        return { consume: true };
      }
      if (exiting) {
        ctx.dialog.component?.handleInput?.(data);
        return { consume: true };
      }
      if (quitPrompt) {
        quitPrompt.picker.handleInput(data);
        return { consume: true };
      }
      // 编辑面板先于应用快捷键接收输入;退出和记录保存仍由上方统一处理。
      if (
        ctx.dialog.component instanceof TextEditor ||
        ctx.dialog.component instanceof Input ||
        ctx.dialog.component instanceof InputFormView ||
        ((ctx.dialog.component instanceof PendingInputsView ||
          ctx.dialog.component instanceof TasksView) &&
          ctx.dialog.component.editingText)
      ) {
        ctx.dialog.component.handleInput(data);
        tui.requestRender();
        return { consume: true };
      }
      if (pressed(data, "app.history.search")) {
        if (ctx.inspector.overlay || ctx.dialog.overlay) return undefined;
        openInputHistory(ctx);
        return { consume: true };
      }
      if (pressed(data, "app.palette")) {
        if (ctx.inspector.overlay) return undefined;
        if (ctx.dialog.overlay) ctx.dialog.close();
        else openPalette(ctx);
        return { consume: true };
      }
      if (pressed(data, "app.inspector")) {
        if (ctx.dialog.overlay) return undefined;
        if (ctx.inspector.overlay) ctx.inspector.close();
        else {
          ctx.inspector.open();
          // 主屏已选请求时直接查看它的接收内容,不再让用户在列表里重复定位。
          const step = ctx.steps[ctx.view.selectedStep ?? -1];
          if (step) inspector.showRequest(step.n, 6);
          tui.requestRender();
        }
        return { consume: true };
      }
      if (pressed(data, "app.context")) {
        if (ctx.dialog.overlay) return undefined;
        // Alt+E:上下文工作台。账簿光标停在某一步时,落在那一步的消息上;再按一次关。
        if (ctx.inspector.overlay && inspector.currentMode === "composition") {
          ctx.inspector.close();
          return { consume: true };
        }
        if (!ctx.inspector.overlay) ctx.inspector.open();
        const step =
          ctx.view.selectedStep !== undefined ? ctx.steps[ctx.view.selectedStep] : undefined;
        inspector.showComposition(step ? step.requestIndex : undefined);
        tui.requestRender();
        return { consume: true };
      }
      if (ctx.inspector.overlay || ctx.dialog.overlay) return undefined; // 检视器或对话框打开时,其余按键归它们
      // 明确作为聊天的前缀文字不经过编辑器的提交前清空,否则 onChange 会重置选择。
      if (
        pressed(data, "tui.input.submit") &&
        !editor.isShowingAutocomplete() &&
        ctx.view.shellAsText &&
        shellInput(editor.getExpandedText())
      ) {
        editor.onSubmit?.(editor.getExpandedText());
        return { consume: true };
      }
      if (pressed(data, "app.shell.scope") && shellDraft(ctx)) {
        toggleShellScope(ctx);
        return { consume: true };
      }
      if (
        pressed(data, "app.interrupt") &&
        !work.busy &&
        !editor.isShowingAutocomplete() &&
        shellDraft(ctx)
      ) {
        ctx.view.shellAsText = true;
        tui.requestRender();
        return { consume: true };
      }
      if (pressed(data, "app.message.followUp")) {
        if (ctx.inputReading) {
          ctx.note(said("Still preparing your input; send after it is ready."));
          return { consume: true };
        }
        // 后续留言:不打断当前步,等模型不再调工具时才给它。空闲时与普通提交等价。
        const text = editor.getExpandedText().trim();
        if (!text && !ctx.draftImages.length) return { consume: true };
        editor.addToHistory(text);
        if (text.startsWith("/")) {
          void command(ctx, text, { deliverAs: "followUp" });
        } else void submit(ctx, text, { deliverAs: "followUp" });
        return { consume: true };
      }
      if (pressed(data, "app.message.dequeue")) {
        dequeueInputs();
        return { consume: true };
      }
      if (pressed(data, "app.model.select")) {
        void command(ctx, "/model");
        return { consume: true };
      }
      if (pressed(data, "app.model.cycleForward") || pressed(data, "app.model.cycleBackward")) {
        void cycleModel(ctx, pressed(data, "app.model.cycleForward") ? 1 : -1);
        return { consume: true };
      }
      if (pressed(data, "app.thinking.cycle")) {
        void cycleEffort(ctx);
        return { consume: true };
      }
      if (pressed(data, "app.message.copy")) {
        copyLastReply(ctx);
        return { consume: true };
      }
      if (pressed(data, "app.tools.expand")) {
        toggleFold(ctx);
        return { consume: true };
      }
      // 翻页归终端引擎;请求选择使用修饰键,不覆盖正文阅读或菜单翻页。
      if (pressed(data, "app.request.previous") || pressed(data, "app.request.next")) {
        selectStep(ctx, pressed(data, "app.request.previous") ? -1 : 1);
        return { consume: true };
      }
      if (
        pressed(data, "tui.input.submit") &&
        editor.getText() === "" &&
        !ctx.draftImages.length &&
        !editor.isShowingAutocomplete() &&
        ctx.view.selectedStep !== undefined
      ) {
        toggleSelectedStep(ctx);
        return { consume: true };
      }
      if (
        pressed(data, "app.interrupt") &&
        !editor.isShowingAutocomplete() &&
        (ctx.view.selectedStep !== undefined || (scroll && !scroll.isFollowingEnd))
      ) {
        clearStepSelection(ctx);
        scroll?.scrollToEnd();
        tui.requestRender();
        return { consume: true };
      }
      if (pressed(data, "app.thinking.toggle")) {
        toggleReasoning(ctx);
        return { consume: true };
      }
      // 正在读图或缩放:先停下这一步,运行中的回合不受影响,再按一次才打断它。
      if (pressed(data, "app.interrupt") && ctx.inputReading && !editor.isShowingAutocomplete()) {
        ctx.inputReading.abort();
        return { consume: true };
      }
      if (pressed(data, "app.interrupt") && work.busy && !editor.isShowingAutocomplete()) {
        // 等着送出的消息回到输入框,改完再发;更早就暂停着的不动,仍在 /session inputs 里。
        const waiting = agent.pending.filter((item) => !item.custom && !item.paused);
        work.interrupt();
        if (waiting.length) dequeueInputs(waiting);
        return { consume: true };
      }
      // /review 的审查者不占运行周期:空闲时的 Esc 停下它,没有发现进对话。
      if (pressed(data, "app.interrupt") && !editor.isShowingAutocomplete() && stopCodeReview(ctx))
        return { consume: true };
      // 目标评估不占运行周期:空闲时的 Esc 取消它并暂停目标。
      // 这一下 Esc 的意思是“在我下一条消息之前别再自动开工”:与 Esc 停下一轮同样撤销自动接续,循环一并暂停。
      if (
        pressed(data, "app.interrupt") &&
        !editor.isShowingAutocomplete() &&
        ctx.goal?.interrupt()
      ) {
        agent.pauseBackground();
        ctx.loops?.pause();
        return { consume: true };
      }
      // 空闲、输入为空:半秒内连按两次 Esc 打开会话树。上面各支用掉的 Esc 不算第一下。
      if (
        pressed(data, "app.interrupt") &&
        (deps.doubleEscape ?? "tree") === "tree" &&
        !editor.isShowingAutocomplete() &&
        editor.getText().trim() === "" &&
        !ctx.draftImages.length
      ) {
        const at = Date.now();
        if (at - lastEscapeAt < 500) {
          lastEscapeAt = 0;
          openHistoryTree(ctx);
          return { consume: true };
        }
        lastEscapeAt = at;
      }
      return data === originalData ? undefined : { data };
    });

    tui.setFocus(editor);
    tui.start();
    detachExtensions = deps.extensionHost?.attach((source) => extensionUIHost.bind(source));
    deps.bindAgent?.(agent);
    // 没 key:屏幕上只留头部与对话框;原因已在头部(no model),不再另打一行。
    if (deps.unavailable) openLogin(ctx, {});
    ctx.persistSetup = () => deps.onSetupChange?.(captureSessionSetup(ctx));
    ctx.persistSetup();
    const currentModelChoice = (): ModelChoice => ({
      provider: agent.provider,
      model: ctx.model.info.model,
      providerName: ctx.model.info.providerName,
      contextWindow: ctx.model.contextWindow,
      ...(ctx.model.effortLevels && { effortLevels: ctx.model.effortLevels }),
      ...(deps.price && { price: deps.price }),
      ...(ctx.model.info.capabilitySource && {
        capabilitySource: ctx.model.info.capabilitySource,
      }),
      ...(deps.unavailable && { unavailable: deps.unavailable }),
      ...(ctx.model.info.virtual && { virtual: true }),
    });

    return {
      get inputReading() {
        return Boolean(ctx.inputReading);
      },
      tui,
      sessionControl: () => extensionSessionControl(ctx),
      flushInputs: () => deps.inputs?.flush(),
      async prepareResources(perform) {
        ctx.showLoader("Loading extension resources…");
        try {
          await work.runStartup(perform);
        } finally {
          if (ctx.active()) {
            if (!work.busy) ctx.hideLoader();
            ctx.updateStatus();
          }
        }
      },
      refreshResources() {
        if (!ctx.active()) return;
        refreshAutocomplete();
        ctx.updateHeader();
        ctx.updateStatus();
        ctx.persistSetup();
      },
      agent,
      work,
      get editingExternally() {
        return externalEdit !== undefined;
      },
      draft: () => editor.getExpandedText(),
      exitSummary: (launchedIn = cwd) =>
        [
          exitSummary(ctx.req.count, mainUsage(ctx), childSpend(treeSpend(ctx).rows)),
          // 工作树会话退出后目录可能已删,那里另有自己的一行。
          ctx.req.count > 0 &&
            log.recording &&
            !deps.worktree &&
            // -c 找的是启动目录里最近的会话;从别处续接来的要写明是哪一份。
            `Continue it with: clarook ${resolve(launchedIn) === cwd || !log.path ? "-c" : `--resume ${shellArg(log.path)}`}`,
          ...runningProcessLines(),
        ]
          .filter(Boolean)
          .join("\n") || undefined,
      setDraft: (text) => {
        editor.setText(text);
        tui.requestRender();
      },
      setExitState(state) {
        exiting = Boolean(state);
        if (state) work.cancelPreparation();
        if (state) {
          closeQuitPrompt();
          ctx.inspector.close();
          ctx.dialog.open(exitReview(ctx, state));
        } else ctx.dialog.close();
      },
      setup: () => captureSessionSetup(ctx),
      preparedModel: () => prepareChoice(currentModelChoice(), ctx.compaction),
      modelChoice: currentModelChoice,
      refreshModel(choice) {
        if (!ctx.active()) return;
        applyModelChoice(ctx, choice);
        refreshAutocomplete();
        if (choice.unavailable) ctx.note(failed(choice.unavailable));
      },
      setActiveTools(names) {
        if (!ctx.active()) return;
        const off = ctx.slots.disabledTools;
        off.clear();
        for (const tool of ctx.tools) if (!names.includes(tool.name)) off.add(tool.name);
        applyTools(ctx);
        ctx.slots.lateTools.only(names);
        ctx.updateStatus();
      },
      lateTools: ctx.slots.lateTools,
      requestExit: () => ctx.exit(),
      modelLocator: () => `${ctx.model.info.providerName}/${ctx.model.info.model}`,
      choose: (heading, rows, asks = "question") =>
        asking(asks, heading, () =>
          openDialog<string>(
            ctx,
            (done) =>
              new ListPicker(
                heading,
                rows,
                `${K.move} choose · ${K.enter} select · ${K.esc} back`,
                (row) => done(row.label),
                () => done(),
                () => tui.requestRender(),
                () => deps.terminal.rows,
              ),
          ),
        ),
      input: (heading, note, value) =>
        asking("question", heading, () => inputLine(ctx, heading, note, value)),
      askUser: inputForms.ask,
      reviewSetup: (setup, missing) =>
        asking("question", "Review session setup", () =>
          openDialog<SessionSetup>(
            ctx,
            (done) =>
              new SessionSetupReview(
                setup,
                missing,
                () => deps.terminal.rows,
                done,
                () => tui.requestRender(),
              ),
          ),
        ),
      showText: (heading, text, asks = "question") =>
        asking(asks, heading, () =>
          openDialog<void>(ctx, (done) =>
            textReview(ctx, heading, text, done, `${K.enter} continue`),
          ),
        ),
      submit: (text, opts) =>
        !ctx.active()
          ? Promise.reject(new Error("Session is inactive; new input was not submitted."))
          : submit(ctx, text, opts),
      command: (text) =>
        !ctx.active() && (stopped || text.trim() !== "/quit")
          ? Promise.reject(new Error("Session is inactive; command was not run."))
          : command(ctx, text),
      // 离线验证与预览用的整份文档:两种屏幕模式都按同一顺序拼,备用屏的滚动区不经布局不出行。
      lines: (width = deps.terminal.columns) =>
        isViewportTUI(tui)
          ? [
              ...headerRoot.render(width),
              "",
              ...transcript.render(width),
              ...live.render(width),
              ...bottom.render(width),
            ]
          : tui.render(width),
      inspector: {
        open: () => ctx.inspector.open(),
        openEvents: () => {
          ctx.inspector.open();
          inspector.showEvents();
        },
        openCompactions: () => {
          ctx.inspector.open();
          inspector.showCompactions();
        },
        openComposition: (at) => {
          ctx.inspector.open();
          inspector.showComposition(at);
        },
        close: () => ctx.inspector.close(),
        isOpen: () => ctx.inspector.overlay !== undefined,
        key: (data) => inspector.handleInput(data),
        lines: (width = deps.terminal.columns) =>
          ctx.inspector.overlay ? inspector.render(width) : [],
      },
      attachChild: (child) => {
        watchRecording(child.log);
        return attachChild(ctx, child);
      },
      watchLog: watchRecording,
      children: () => ctx.children.views.map((v) => v.info),
      refreshTasks: () => {
        for (const child of ctx.children.views) child.refresh();
        ctx.updateStatus();
      },
      slots: () => ctx.agent.slots,
      note: (text) => ctx.note(text),
      dialogLines: () =>
        (quitPrompt?.picker ?? ctx.dialog.component)?.render(deps.terminal.columns) ?? [],
      dialogInput: (data) => (quitPrompt?.picker ?? ctx.dialog.component)?.handleInput?.(data),
      openLogin: (provider) => openLogin(ctx, provider ? { provider } : {}),
      toggleFold: () => toggleFold(ctx),
      toggleReasoning: () => toggleReasoning(ctx),
      stop: (options) => ctx.stop(options),
    };
  } catch (error) {
    try {
      ctx.stop();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "TUI initialization and cleanup failed");
    }
    throw error;
  }
}
