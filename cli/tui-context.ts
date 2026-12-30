// TUI 的共享状态(重构块 2):createTuiApp 组装一个显式的 ctx,拆出去的模块都是接 ctx 的函数。
// 状态按关心的事分组:model(当前模型)、view(屏幕显示状态)、req(请求层记录)、
// slots(策略槽)、children(子 agent)、inspector(检视器)。函数字段是组装处提供的少数动作。

import type { Agent } from "../src/agent.js";
import type { Preset, ResultView, ToolPromptsConfig } from "../src/config.js";
import type { Price } from "../src/cost.js";
import type { AgentEvent, Usage } from "../src/events.js";
import type { ImageInput } from "../src/images.js";
import type { EventLog } from "../src/log.js";
import type { CompactionConfig } from "../src/loop.js";
import type { Message } from "../src/messages.js";
import type { EffortLevel, Provider, ToolDef } from "../src/provider.js";
import type { SessionWork } from "../src/session-work.js";
import type { Tool } from "../src/tools.js";
import type { CallOutcome } from "./cards.js";
import type { ExtensionEditor } from "./extension-editor.js";
import type { ExtensionUIHost } from "./extension-ui.js";
import type {
  ExtensionCommand,
  ExtensionHost,
  HostSessionControl,
  LoadedExtensionShortcut,
} from "./extensions.js";
import type { GoalController } from "./goal.js";
import type { RequestInspector } from "./inspector.js";
import type { LateTools } from "./late-tools.js";
import type { LoopController } from "./loop.js";
import type { Skill } from "./prompt.js";
import type { PromptTemplate } from "./templates.js";
import { c } from "./theme.js";
import type { ToolRenderRow } from "./tool-renderers.js";
import type { TuiAppDeps } from "./tui-app.js";
import type { Block } from "./tui-block.js";
import type { ChildView } from "./tui-child.js";
import type { Fold } from "./tui-fold.js";
import type { ReplyMarkdown } from "./tui-render.js";
import type { Transcript } from "./tui-route.js";
import type { RuntimeStatus } from "./tui-status.js";
import type { Component, Container, OverlayHandle, ScrollView, Text, TUI } from "./ui/index.js";

/** 折叠时保留的工具结果行数的缺省;配置 foldLines 可改。 */
export const FOLD_HEAD = 5;
/** 上下文脉搏保留的步数。 */
export const PULSE_STEPS = 10;
/** 子 agent 尾窗保留的行数。 */
export const CHILD_TAIL = 3;
/** 引导线:子 agent 的每一行都带它,一眼分清层级;不是框线。 */
/** 子会话引导线;颜色随当前主题,所以每次取用时生成。 */
export const guide = (): string => `  ${c.subtle("┆")} `;

/** 子 agent 视图的三态:尾窗(缺省)→ 全部 → 仅进度。 */
export type ChildMode = "tail" | "all" | "progress";

export type ResultRecord = Pick<
  Extract<AgentEvent, { type: "tool/result" }>,
  "name" | "content" | "isError" | "durationMs" | "outcome"
> & { shell?: true };

/** 屏幕上一次还没有结果的工具调用:一个容器装着调用行、改动预览、子 agent 与将来的结果正文。 */
export type OpenCall = {
  event: number;
  callId: string;
  box: Container;
  /** 调用行、改动预览与结果同折同开。 */
  fold: Fold;
  /** 结果到了:记号与读数到这一行要画时才算,折起的步里多数永远不画。 */
  settle(outcome: () => CallOutcome): void;
};

/** 账簿里的一步:一次请求的所有屏幕节点装在一个容器里,折起时换成一行账目。 */
export type StepView = {
  n: number;
  requestIndex: number;
  /** 标题里编号之后的部分:换了的模型、压缩或分支摘要。 */
  detail: string;
  block: Container;
  /** 展开时是请求标题,折叠时是摘要;复用同一节点,不另存标题状态。 */
  summary: Block;
  /** 这一步是一轮的最后答复:用户要的结果,不自动折起。 */
  answer?: boolean;
  folded: boolean;
  /** 用户手动展开过:之后不再自动折。 */
  pinned: boolean;
};

export type TuiInfo = TuiAppDeps["info"];

/** 显示状态:折叠/隐藏只改屏幕,不改日志;切换键重绘已有节点。 */
export type ViewState = {
  foldResults: boolean;
  /** 折叠时保留的结果行数。 */
  foldLines: number;
  /** 每个工具的结果可见度(配置 results);没写的按 head。 */
  results: Record<string, ResultView>;
  /** 上一个画出的节点是用户消息:下一步开头不再补空行。 */
  afterUser: boolean;
  /** 保持展开的最新步数;0 = 从不自动折。 */
  foldSteps: number;
  /** 不在当前路线上的步:换回去时原样接回 steps。 */
  otherSteps: StepView[];
  /** 每条导航事件的那一行说明,键是事件号。 */
  routeLines: Map<number, Block>;
  /** 账簿光标:选中的步(steps 的下标);没有就是 undefined。 */
  selectedStep: number | undefined;
  /** 上下文脉搏:最近几次请求的估算占用 / 阈值。 */
  pulse: number[];
  /** 朱印呼吸的相位(运行中每半秒进一格)。 */
  sealFrame: number;
  /** 思考缺省折成一行(首行 + 种类 + 行数),Ctrl+T 展开全文。 */
  showReasoning: boolean;
  /** 当前草稿明确作为聊天文字发送;清空输入后恢复前缀识别。 */
  shellAsText: boolean;
  childMode: ChildMode;
  /** 首屏(新会话且还没有用户消息时显示),第一条消息一到就撤。 */
  firstRun: Text | undefined;
  streaming: ReplyMarkdown | undefined;
  streamBuffer: string;
  /** 本次生成的工具预览:只记身份和收到的参数量,不保存第二份参数正文。 */
  toolStreams: Map<number, { node: Block; name: string; bytes: number }>;
  /** 流式合帧:增量先攒着,每 33ms 落一次屏。 */
  streamTimer: ReturnType<typeof setTimeout> | undefined;
  /** 终端是否有焦点(CSI ?1004 焦点事件);终端还没报告过时为空。 */
  focused: boolean | undefined;
  /** 当前回合开始的时刻;标题栏的用时从它算。 */
  turnStartedAt: number | undefined;
  reasoningView: Block | undefined;
  reasoningBuffer: string;
  /** 工作行的用时刷新计时器。 */
  loaderTimer: ReturnType<typeof setInterval> | undefined;
  folds: Fold[];
  /** 还没有结果的调用,按画出的先后:结果到了就写回同一行,正文接在它下面。有的供应商给同一回复里的几个调用同一编号,取最早的一个。 */
  openCalls: OpenCall[];
  /** 恢复文件后放进输入框、还没改过的那段说明:这时输入 / 就换掉它。 */
  offeredNote?: string | undefined;
  /** 还没有结果的 edit 调用:成功后把参数预览换成实际改动。键与 toolRenderRows 相同。 */
  pendingEdits: Map<string, (diff: string) => void>;
  /** 刚画出的审查异议要注入给模型的那条消息;下一条正文相同的 user 消息按审查反馈画,不画成用户输入。 */
  reviewFeedback: string | undefined;
  reasoningNodes: { node: Block; text: string; kind?: "full" | "summary" }[];
  lastUsage: Usage | undefined;
  /** 最近一次正常步的命中率掉到上一次一半以下时,它的未命中原因;下一次没掉就清空。按需算一次。 */
  cacheCause: (() => string) | undefined;
};

/** 与上一次正常步比较的结果:相同前缀的粗估 token,以及上一次的消息是否整段保留为前缀。 */
export type Prediction = { tokens: number; kept: boolean };

/** 请求层记录:发出每个请求时用的 provider、预计缓存。都不进日志。 */
export type RequestState = {
  count: number;
  lastIndex: number;
  /** 启动时日志里最后一个 request 事件的下标;回放时之前的请求卡只画两行。之后的新请求都比它大。 */
  finalRequestIndex: number;
  /** 最近一次正常步(非压缩)的 request 事件下标。 */
  lastTurnIndex: number;
  lastCompactionIndex: number;
  providersAt: Map<number, Provider>;
  /** 相同消息正文前缀的粗估与前缀是否整段保留;与实际 usage 分开,不代表缓存命中。 */
  predictedAt: Map<number, Prediction>;
  /** 上一次正常步发出的消息:变化说明的比较基线。 */
  lastSent: Message[] | undefined;
};

/** 策略槽的当前配置;显示说明派生,每次切换记 session/slot。 */
export type SlotState = {
  state: Record<string, string>;
  /** 工具描述风格的当前形态:风格加逐工具覆盖。 */
  toolPrompts: ToolPromptsConfig;
  /** 本会话关掉的工具(/tools、配置 tools.disable);关掉的不随请求发出。 */
  disabledTools: Set<string>;
  /** 还没连上的服务器的工具怎么跟着“只留这些”走。 */
  lateTools: LateTools;
};

/** 会话准备的目标;目录变更复用入口的准备与激活,不在当前视图改根。 */
export type SessionTarget =
  /** trust:先审核这个目录的项目资源,批准后按受信目录重载(/trust)。 */
  | { kind: "reload"; trust?: true }
  | ((
      | { kind: "new" }
      | { kind: "resume"; file: string; directory?: string }
      | { kind: "directory"; directory?: string }
    ) & { source?: "current" | "defaults" | "history" });

/** 扩展命令发起切换时交给入口的两步。 */
export type SwitchHooks = {
  /** 操作被接受后、准备目标之前调用一次;返回 false 放弃这次切换,不弹准备失败对话框。 */
  accepted(): Promise<boolean>;
  /** 新会话生效、初始事实写完之后同步调用。 */
  seed(log: EventLog): void;
};
/** 切换成功后,新会话一侧供扩展回调取用的入口;没有切换时为 undefined。 */
export type SwitchedSession = {
  host: ExtensionHost | undefined;
  control: Partial<HostSessionControl>;
};

export type TuiContext = {
  deps: TuiAppDeps;
  /** 当前视图及其执行资源共同使用的固定目录。 */
  readonly cwd: string;
  /** 当前实例的设置基底;资源重载保留选择值,新默认需明确重新组装。 */
  setupBase: Preset;
  log: EventLog;
  logs(): readonly EventLog[];
  tools: Tool[];
  compaction: CompactionConfig;
  agent: Agent;
  work: SessionWork;
  /** 目标模式的控制器;只活在这个视图里,视图停止时随之结束。 */
  goal: GoalController | undefined;
  /** 循环提示的控制器;同样只活在这个视图里,停止时清掉计时器。 */
  loops: LoopController | undefined;
  tui: TUI;
  header: Component;
  /** 对话流的根容器:步容器与用户消息都挂在它上面,只露出当前路线上的。 */
  root: Transcript;
  /** 新节点现在该进哪个容器:当前步的容器,或(用户消息、回合之外)根。 */
  transcript: Container;
  /** 备用屏的滚动视图;主屏没有。 */
  scroll: ScrollView | undefined;
  /** 当前路线上的步;别的路线上的在 view.otherSteps。 */
  steps: StepView[];
  live: Container;
  status: RuntimeStatus;
  editor: ExtensionEditor;
  extensionUI?: ExtensionUIHost;
  toolRenderRows: Map<string, ToolRenderRow>;
  extensionComponents: Set<{ dispose(): void }>;
  draftImages: ImageInput[];
  /** 排队中的消息当时打的字与附的图:队列里存的是展开了 @文件 与模板的正文,放回输入框要用原来的。 */
  typed: Map<string, { text: string; images: ImageInput[] }>;
  /** 正在读剪贴板,或在读取、缩放附上的图片;abort 停下它。 */
  inputReading: AbortController | undefined;
  templates: PromptTemplate[];
  commands: ExtensionCommand[];
  runShortcut(shortcut: LoadedExtensionShortcut): void;
  skills: Skill[];
  model: { info: TuiInfo; effortLevels: EffortLevel[] | undefined; contextWindow: number };
  view: ViewState;
  req: RequestState;
  slots: SlotState;
  children: { views: ChildView[]; slots: Map<string, Container> };
  /** 底部对话框(登录、模型选择):同一时间只有一个。 */
  dialog: {
    overlay: OverlayHandle | undefined;
    component: Component | undefined;
    open(component: Component, onClose?: () => void): void;
    close(): void;
    /** 一条命令弹出选单时叫一声,命令就此返回;由 command 设置与清除。 */
    onOpen?: (() => void) | undefined;
  };
  inspector: {
    view: RequestInspector;
    overlay: OverlayHandle | undefined;
    open(opts?: { keep?: boolean }): void;
    close(): void;
  };
  /** 往对话流追加一行说明。 */
  note(text: string | (() => string)): void;
  /** 折叠设置变了:按新设置重画已有的工具结果。 */
  redrawResults?: () => void;
  /** 工具开关变了:换随请求发出的工具集。 */
  applyTools?: () => void;
  /** 桌面通知(回合结束、等审批);按 notify 设置与焦点状态决定发不发。 */
  notify(text: string): void;
  updateHeader(): void;
  updateStatus(): void;
  persistSetup(): void;
  showLoader(message: string): void;
  hideLoader(): void;
  /** 自动压缩阈值(token)。 */
  threshold(): number;
  priceFor(model: string): Price | undefined;
  /** 随请求发出的工具定义。 */
  defs(): ToolDef[];
  renderReasoning(s: string, kind?: "full" | "summary"): string;
  exit(): void;
  /** 读取现有宿主生命周期;异步等待后不得向已释放的视图提交操作。 */
  active(): boolean;
  stop(options?: { preserveScreen?: boolean }): void;
};

/** 虚拟选择的实际显示从原请求事实派生,不另存一份路由结果。 */
export function currentDispatch(
  ctx: TuiContext,
): Extract<AgentEvent, { type: "request" }> | undefined {
  if (!ctx.model.info.virtual) return undefined;
  const event = ctx.log.events[ctx.req.lastTurnIndex];
  return event?.type === "request" &&
    event.selectedModel === `${ctx.model.info.providerName}/${ctx.model.info.model}`
    ? event
    : undefined;
}

export function displayContextWindow(ctx: TuiContext): number {
  return ctx.model.info.virtual
    ? (currentDispatch(ctx)?.contextWindow ?? 0)
    : ctx.model.contextWindow;
}
