// 检视器:对事件数组的几种投影,全部只读(上下文工作台的动作交回界面层落成事件)。
//   请求视图  一行一请求 → 七分区(概要 / 决策 / 发送 / 工具定义 / 线路 JSON / 接收 / 写入)   inspector-requests
//   事件视图  同一条流,每种事件一句人读的话;筛选页签;详情三页(排版 / JSON / 在投影里怎么了)   inspector-events
//   压缩对照  每次压缩:被覆盖的那一大段原文 ↔ 它变成的摘要,带 token 与压缩比                 inspector-compactions
//   时间线    一回合一屏:模型请求、工具、重试、准备按时间排开,横条按回合总时长缩放            timeline
//             请求页按 t 跳到它在时间线上的一行;时间线上按 Enter 打开那一行所属的请求
//   工作台    Alt+E:下一次请求的正文按发送顺序一列,token 尺、缓存线、底部预览;Enter 出动作     inspector-workbench
//   概览页    用量、提示词、工具、槽等各节文字,一节一页;文字由界面层给(tui-inspect)
//   会话切换  通过可见操作切换主会话与子 agent 会话,以上视图作用在选中的数组上
// 行数爆炸由视口与按键控制,不靠删内容:任何一字节都能翻到。
// 本文件只剩覆盖层组件 RequestInspector:模式、选中、滚动、按键、行缓存;各视图的行由上面的模块算。

import { estimateTokens } from "../src/context.js";
import { contextView } from "../src/context-edit.js";
import type { Price } from "../src/cost.js";
import { type AgentEvent, isConversationRequest } from "../src/events.js";
import { type Message, requestInput, requestMessages } from "../src/messages.js";
import type { Provider, ToolDef } from "../src/provider.js";
import { systemAt, systemText } from "../src/system-prompt.js";
import { modelToolDefinitions, toolDefinitionsForRequest } from "../src/tool-definitions.js";
import { contentBlocks } from "../src/tool-result.js";
import { BodyBrowser } from "./body-browser.js";
import { requestComparisonLines, requestSnapshot } from "./input-comparison.js";
import {
  inputBlocks,
  nativeInputBlock,
  receivedBlocks,
  recordingErrorBlock,
} from "./inspector-bodies.js";
import {
  COMPACTION_SECTIONS,
  type CompactionRecord,
  type CompactionSection,
  collectCompactions,
  compactionLines,
  compactionRow,
  strategyLabel,
} from "./inspector-compactions.js";
import {
  type ActionItem,
  type CompositionRow,
  type ContextAction,
  compositionLines,
  compositionRows,
  consequenceOf,
  contextActionItem,
  contextTitle,
} from "./inspector-composition.js";
import {
  EVENT_FILTERS,
  EVENT_SECTIONS,
  type EventFilter,
  type EventSection,
  eventHeader,
  eventLine,
  eventSummary,
  eventViewLines,
  filteredIndices,
  projectionFacts,
  projectionLines,
} from "./inspector-events.js";
import {
  cacheUsageLines,
  clock,
  fmtMs,
  fmtTok,
  heading,
  hintLines,
  messageTokens,
  packLines,
  pctOf,
  plural,
  spread,
  wrapLines,
} from "./inspector-format.js";
import {
  collectRequests,
  decisionLines,
  eventLines,
  type PrefixState,
  prefixCacheLabel,
  previousConversation,
  type RequestRecord,
  requestPrefix,
  requestTable,
  requestUsage,
  SECTIONS,
  type Section,
  sentLines,
  summaryLines,
  toolLines,
  wireLines,
  writtenLines,
} from "./inspector-requests.js";
import {
  coveredLines,
  previewLines,
  selectable,
  type Workbench,
  type WorkbenchRow,
  workbench,
  workbenchHeader,
  workbenchLine,
} from "./inspector-workbench.js";
import { K, keyLabel, listStep, pairLabel, pressed, stepIndex } from "./keybindings.js";
import type { RecordingSection, RequestRecording } from "./session-records.js";
import { c, G, selectedText } from "./theme.js";
import {
  maxZoom,
  type Timeline,
  timelineLegend,
  timelineLines,
  timelineSummary,
  timelineWindow,
  turnStarts,
  turnTimeline,
} from "./timeline.js";
import { visibleSourceText } from "./tui-format.js";
import {
  type Component,
  expandImageSlots,
  IMAGE_MARK,
  sliceImageLines,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

export type SessionSource = {
  name: string;
  events: readonly AgentEvent[];
  recordingDirectory?: string;
  recordingFor?: (index: number, section?: RecordingSection) => RequestRecording | undefined;
};

/** 概览的一页。leave:换页、换视图或关掉检视器时调用一次,后台在读的页据此停下。 */
export type InspectorPage = { name: string; text: (width: number) => string; leave?: () => void };

export type InspectorDeps = {
  /** 主会话的事件。 */
  events: () => readonly AgentEvent[];
  /** 全部会话(主 + 子)。不给则只有主会话。 */
  sessions?: () => SessionSource[];
  /** 主会话的直接子会话的事件数组,含磁盘上续接前的;时间线画子会话行用。不给就不画。 */
  childLogs?: () => readonly (readonly AgentEvent[])[];
  /** 主会话某次请求当时的 provider;拿不到就退回内核层视图。 */
  providerFor: (requestIndex: number) => Provider | undefined;
  /** 当前 provider:子会话或恢复的会话在模型名相同时用它重建线路正文。 */
  currentProvider?: () => Provider | undefined;
  /** 已知供应商身份时才能借当前适配器重建同名子模型。 */
  currentModelLocator?: () => string;
  tools: () => ToolDef[];
  /** 时间线页的花费:与会话合计同一个查价。不给就不写花费。 */
  priceFor?: (model: string) => Price | undefined;
  /** 可用行数(终端高度)。 */
  rows: () => number;
  /** 图片最宽占几格(设置 imageWidthCells);不给用组件的缺省值。 */
  imageWidthCells?: number;
  /** 上一次正常请求发出的消息:工作台据此画缓存线。 */
  lastSent?: () => Message[] | undefined;
  /** 上下文窗口:工作台头行的占比。 */
  contextWindow?: () => number;
  /** 模型正在跑:工作台只看不改。 */
  running?: () => boolean;
  /** 当前宿主会话不能编辑的原因;只读检视仍可用。 */
  readOnlyReason?: () => string | undefined;
  /** 工作台里选中一条消息并选了动作。view 由检视器自己处理,其余交给界面落到命令上。 */
  onAction?: (action: ContextAction, row: CompositionRow) => void;
  /** 工作台的 system 行:明确段身份后交给宿主编辑或切换。 */
  onSection?: (target: number, section: string, action: "toggle" | "edit" | "add") => void;
  /** 工具结果按原块下标编辑文字。 */
  onBlock?: (target: number, block: number) => void;
  /** 概览各页:页签名与现算的正文。不给就没有这个视图。 */
  pages?: readonly InspectorPage[];
  /** 工作台的 tools 行:开 /tools 选单(界面层关掉检视器再开)。 */
  onTools?: () => void;
  onClose: () => void;
  requestRender: () => void;
  /** 标题下那一行。不给时写怎样回到草稿;独立检视器没有草稿,写它跟着的会话是什么状态。 */
  place?: () => string;
};

// ---------- 组件 ----------

type Mode =
  | "list"
  | "detail"
  | "events"
  | "event"
  | "records"
  | "record"
  | "compactions"
  | "compaction"
  | "timeline"
  | "page"
  | "composition"
  | "actions"
  | "message"
  | "sections"
  | "covered";

/** 工作台底部预览区的行数(来历一行加正文四行)。 */
const PREVIEW_LINES = 5;

/** 矮于这么多行时,省掉页脚的横线、要多占一行的位置与次要提示,把行留给正文。 */
const SHORT = 14;

/** 滚动页的页脚:横线、位置、按键。不给位置时按最长的写法算,只用来得出高度。 */
function scrollFooter(
  hint: string,
  rows: number,
  width: number,
  total: number,
  shown = { from: total, to: total },
): string[] {
  const position =
    shown.from === 1 && shown.to === total
      ? plural(total, "line")
      : `lines ${shown.from}-${shown.to} of ${total}`;
  const keys = hintLines(hint, width);
  const placed = hintLines(`${position} · ${hint}`, width);
  return [
    ...(rows < SHORT ? [] : ["─".repeat(width)]),
    ...(rows < SHORT && placed.length > keys.length ? keys : placed),
  ].map((line) => c.subtle(line));
}

/** 数字键的写法:第十项是 0。 */
const digitRange = (count: number): string => (count > 9 ? "0–9" : `1–${count}`);

function lastIndexWhere<T>(arr: readonly T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i] as T)) return i;
  return -1;
}

export class RequestInspector implements Component {
  private mode: Mode = "list";
  private sessionIndex = 0;
  private selected = 0;
  private eventSelected = 0;
  private eventFilter: EventFilter = 1;
  private eventSection: EventSection = 1;
  private compactionSelected = 0;
  /** 时间线页看第几个回合(从 0 起);-1 是最新的一个,回合增加时跟着走。 */
  private timelineTurn = -1;
  /** 时间线页选中的行与放大的次数;换回合时都回到开头。 */
  private timelineRow = 0;
  private timelineZoom = 0;
  private timelineCache: { key: string; timeline: Timeline | undefined } | undefined;
  /** 从请求页跳来时要选中的请求(事件下标);时间线算好之后在 render 里换成行号。 */
  private timelineTarget: number | undefined;
  /** 请求详情是从时间线打开的:Esc 回时间线,不回列表。 */
  private detailFromTimeline = false;
  private pageSelected = 0;
  private pageCache: { key: string; at: number; took: number; lines: string[] } | undefined;
  private section: Section = 1;
  private compactionSection: CompactionSection = 1;
  private scroll = 0;
  private bodies = new BodyBrowser();
  private bodyEvidence = "";
  private lastViewport = 10;
  private sectionSelected = 0;
  private systemTarget = 0;
  private contentBlocks = false;
  /** 运行中按了会改上下文的键:在预览区说一句,不开动作单。 */
  private busyNote: string | undefined;
  private recCache:
    | { events: readonly AgentEvent[]; len: number; recs: RequestRecord[] }
    | undefined;
  private wbCache:
    | { events: readonly AgentEvent[]; len: number; key: string; wb: Workbench }
    | undefined;
  /** 每个请求的前缀状态,按 request 事件下标缓存。只追加的日志里已发请求的输入不再变化;缓存命中随用量到达而变,每次现取。 */
  private prefixCache:
    | {
        first: AgentEvent | undefined;
        len: number;
        states: Map<number, PrefixState>;
        /** 投影记忆只服务相邻行互为基线,超过一屏的量就清空,不常驻上千份消息数组。 */
        messages: Map<number, readonly Message[]>;
      }
    | undefined;
  /** 已按宽度换行的分区内容缓存;键含会话与事件数,日志一变自然失效。生产级会话动辄上千事件,不能每个按键都重算。 */
  private lineCache = new Map<string, string[]>();
  private cacheProvider: Provider | undefined;
  private cacheModelLocator: string | undefined;

  constructor(private deps: InspectorDeps) {}

  /** 打开时回到主会话的请求列表并选中最新一条。 */
  reset(): void {
    this.mode = "list";
    this.sessionIndex = 0;
    this.section = 1;
    this.scroll = 0;
    this.selected = Math.max(0, this.records().length - 1);
  }

  /** 会话在别处变长:原来停在最新一条请求上就跟到新的最后一条,翻看旧的时候不动。 */
  follow(update: () => boolean): boolean {
    const newest = this.selected >= this.records().length - 1;
    if (!update()) return false;
    if (this.mode === "list" && newest) this.selected = Math.max(0, this.records().length - 1);
    return true;
  }

  /** 直接进入事件视图(/inspect events)。 */
  showEvents(): void {
    this.mode = "events";
    this.scroll = 0;
    const idx = filteredIndices(this.events(), this.eventFilter);
    this.eventSelected = idx.at(-1) ?? 0;
  }

  /** 直接进入压缩对照(/inspect compactions)。 */
  showCompactions(): void {
    this.mode = "compactions";
    this.scroll = 0;
    this.compactionSelected = Math.max(0, this.compactions().length - 1);
  }

  /** 直接进入时间线页(/inspect timeline),从最新的回合开始。 */
  showTimeline(): void {
    this.mode = "timeline";
    this.scroll = 0;
    this.openTurn(-1);
  }

  /** 从请求页跳到这次请求所在的回合,选中它那一行。 */
  private showOnTimeline(rec: RequestRecord): void {
    const starts = turnStarts(this.events());
    if (starts.length === 0) return;
    const turn = Math.max(
      0,
      lastIndexWhere(starts, (start) => start <= rec.index),
    );
    this.mode = "timeline";
    this.scroll = 0;
    this.openTurn(turn === starts.length - 1 ? -1 : turn);
    this.timelineTarget = rec.index;
  }

  /**
   * 时间线选中行所属的请求:在哪个会话、请求事件的下标。请求行就是它自己;工具、重试与空隙归它前面
   * 最近的一次对话请求(旁问与压缩夹在中间时不归它们);子会话行是那次运行的第一个请求。
   * 子会话没在本进程打开时没有可去的地方。
   */
  private timelineRequest(): { session: number; index: number } | undefined {
    const timeline = this.timelineCache?.timeline;
    const row = timeline?.rows[this.timelineRow];
    if (!timeline || !row) return undefined;
    const child = row.kind === "child";
    const session = child
      ? this.sessions().findIndex((s) => `${s.name} `.startsWith(`${row.label} `))
      : this.sessionIndex;
    const events = this.sessions()[session]?.events;
    if (!events) return undefined;
    let at = row.event;
    if (child) at = events.findIndex((e, i) => i > row.event && e.type === "request");
    else if (events[at]?.type !== "request")
      for (; at >= timeline.event; at--) {
        const e = events[at];
        if (e?.type === "request" && isConversationRequest(e)) break;
      }
    return at < (child ? 0 : timeline.event) ? undefined : { session, index: at };
  }

  private openTimelineRow(): void {
    const target = this.timelineRequest();
    if (!target) return;
    // 子会话停在它的请求列表,与主会话的时间线不是同一份日志,Esc 不回这里。
    this.mode = target.session === this.sessionIndex ? "detail" : "list";
    this.detailFromTimeline = this.mode === "detail";
    this.sessionIndex = target.session;
    this.selected = Math.max(
      0,
      this.records().findIndex((r) => r.index === target.index),
    );
    this.section = 1;
    this.scroll = 0;
  }

  private openTurn(turn: number): void {
    this.timelineTarget = undefined;
    this.timelineTurn = turn;
    this.timelineRow = 0;
    this.timelineZoom = 0;
  }

  /** 打开概览的一页(/inspect usage 等);没有这一页返回 false。 */
  showPage(name: string): boolean {
    const at = (this.deps.pages ?? []).findIndex((page) => page.name === name);
    if (at < 0) return false;
    this.openPage(at);
    return true;
  }

  /** 画着的那一页;与 render 要画的不同就说明离开了。 */
  private shownPage: InspectorPage | undefined;
  /** 离开概览页;检视器关掉与界面停止时由宿主调用。 */
  leavePage(next?: InspectorPage): void {
    if (this.shownPage === next) return;
    this.shownPage?.leave?.();
    this.shownPage = next;
  }

  /** 页的内容在后台变了:下一帧重算,不等每秒一次的更新。 */
  refreshPage(): void {
    this.pageCache = undefined;
    this.deps.requestRender();
  }

  private openPage(at: number): void {
    this.mode = "page";
    this.scroll = 0;
    this.pageSelected = at;
    this.pageCache = undefined;
  }

  private messageSelected = 0;
  private actionSelected: ContextAction = "view";

  /** 直接定位到第 n 次请求的某个分区(/inspect raw N → 接收分区)。没有该请求返回 false。 */
  showRequest(n: number, section: Section): boolean {
    this.sessionIndex = 0;
    const idx = this.records().findIndex((r) => r.n === n);
    if (idx < 0) return false;
    this.selected = idx;
    this.section = section;
    this.mode = "detail";
    this.scroll = 0;
    this.detailFromTimeline = false;
    return true;
  }

  /** 按来源定位最近消息;摘要的显示位置不代表其事件顺序。不给目标则落在最后一条。 */
  showComposition(at?: number): void {
    this.mode = "composition";
    this.scroll = 0;
    this.busyNote = undefined;
    const rows = this.workbench().rows;
    let pick = -1;
    if (at !== undefined) {
      let nextEvent = Number.POSITIVE_INFINITY;
      rows.forEach((row, index) => {
        if (
          (row.kind === "message" || row.kind === "system") &&
          row.row.event >= at &&
          row.row.event < nextEvent
        ) {
          pick = index;
          nextEvent = row.row.event;
        }
      });
    }
    if (pick < 0) {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i]?.kind === "message" || rows[i]?.kind === "system") {
          pick = i;
          break;
        }
      }
    }
    this.messageSelected = Math.max(0, pick);
  }

  /** 命令可直接打开指定 system 事件的段列表。 */
  showSections(target: number): void {
    this.sessionIndex = 0;
    this.showComposition(target);
    this.mode = "sections";
    this.contentBlocks = false;
    this.systemTarget = target;
    this.sectionSelected = 0;
  }

  /** 工具正文复用字段清单,原块下标不随筛选改变。 */
  showBlocks(target: number): void {
    this.showSections(target);
    this.contentBlocks = true;
  }

  composition(): ReturnType<typeof compositionRows> {
    return compositionRows(
      this.events(),
      this.events() === this.deps.events() ? this.deps.currentProvider?.() : undefined,
    );
  }

  /** 工作台的行:按会话、事件数与工具集缓存,同一状态下按键不重算。 */
  workbench(): Workbench {
    const events = this.events();
    const main = events === this.deps.events();
    const tools = main ? this.deps.tools() : undefined;
    const lastSent = main ? this.deps.lastSent?.() : undefined;
    const records = this.records();
    const prior =
      records[lastIndexWhere(records, (record) => isConversationRequest(record.request))];
    // 同名同估算量的定义仍可能变化;既有阅读缓存必须包含完整声明与比较基线。
    const key = JSON.stringify([
      this.sessionIndex,
      main ? this.deps.currentProvider?.()?.model : undefined,
      tools && modelToolDefinitions(tools),
      prior?.index,
      lastSent?.length,
    ]);
    if (
      this.wbCache?.events !== events ||
      this.wbCache.len !== events.length ||
      this.wbCache.key !== key
    ) {
      const previous = prior ? requestSnapshot(events, prior.index) : undefined;
      const wb = workbench({
        events,
        provider: main ? this.deps.currentProvider?.() : undefined,
        tools,
        lastSent,
        previous,
      });
      this.wbCache = { events, len: events.length, key, wb };
    }
    return this.wbCache.wb;
  }

  /** 工作台当前选中的行。 */
  private selectedRow(): WorkbenchRow | undefined {
    return this.workbench().rows[this.messageSelected];
  }

  /** 日志仍在追加时按正在查看的事件定位,不复用可能已移动的屏幕行。 */
  private recordGroup(): Extract<WorkbenchRow, { kind: "records" }> | undefined {
    const rows = this.workbench().rows;
    const index = rows.findIndex(
      (r) => r.kind === "records" && this.eventSelected >= r.from && this.eventSelected < r.upTo,
    );
    const row = rows[index];
    if (row?.kind !== "records") return undefined;
    this.messageSelected = index;
    return row;
  }

  get isDetail(): boolean {
    return this.mode === "detail";
  }

  get currentMode(): Mode {
    return this.mode;
  }

  sessions(): SessionSource[] {
    const list = this.deps.sessions?.() ?? [];
    return list.length > 0 ? list : [{ name: "main", events: this.deps.events() }];
  }

  /** 当前选中会话的事件数组。 */
  events(): readonly AgentEvent[] {
    const list = this.sessions();
    const s = list[Math.min(this.sessionIndex, list.length - 1)];
    return s ? s.events : this.deps.events();
  }

  records(): RequestRecord[] {
    const events = this.events();
    if (this.recCache?.events !== events || this.recCache.len !== events.length) {
      this.recCache = { events, len: events.length, recs: collectRequests(events) };
    }
    return this.recCache.recs;
  }

  /** 前缀与缓存段;只在行可见时才算,列表滚动到哪算到哪。 */
  private prefixState(rec: RequestRecord): PrefixState {
    const events = this.events();
    // 日志每追加一条事件就换一个数组对象,不能拿数组本身当键;已发出的请求不随后来的事件改变,
    // 所以只在换了会话(首条事件不同)或日志变短时清空。
    if (
      !this.prefixCache ||
      this.prefixCache.first !== events[0] ||
      this.prefixCache.len > events.length
    )
      this.prefixCache = {
        first: events[0],
        len: events.length,
        states: new Map(),
        messages: new Map(),
      };
    const cache = this.prefixCache;
    cache.len = events.length;
    let state = cache.states.get(rec.index);
    if (!state) {
      state = requestPrefix(events, this.records(), rec.n - 1, (index) => {
        let messages = cache.messages.get(index);
        if (!messages) {
          if (cache.messages.size >= 256) cache.messages.clear();
          messages = requestMessages(events, index);
          cache.messages.set(index, messages);
        }
        return messages;
      });
      cache.states.set(rec.index, state);
    }
    return state;
  }

  compactions(): CompactionRecord[] {
    return collectCompactions(this.events());
  }

  invalidate(): void {
    this.lineCache.clear();
  }

  private switchSession(direction: -1 | 1): void {
    const n = this.sessions().length;
    if (n <= 1) return;
    this.sessionIndex = (this.sessionIndex + direction + n) % n;
    this.selected = Math.max(0, this.records().length - 1);
    this.eventSelected = filteredIndices(this.events(), this.eventFilter).at(-1) ?? 0;
    this.compactionSelected = Math.max(0, this.compactions().length - 1);
    this.openTurn(-1);
    this.scroll = 0;
  }

  /** 事件视图:在通过筛选的下标里移动 step 步(负数向上);request 为真时只在 request 之间跳。 */
  private moveEvent(step: number, request = false): void {
    const idx = filteredIndices(this.events(), this.eventFilter).filter(
      (i) => !request || this.events()[i]?.type === "request",
    );
    if (idx.length === 0) return;
    let pos = idx.indexOf(this.eventSelected);
    if (pos < 0) {
      // 当前项不在筛选里(如切了筛选):向移动方向找最近的一项。
      pos =
        step < 0
          ? idx.findIndex((i) => i > this.eventSelected)
          : lastIndexWhere(idx, (i) => i < this.eventSelected);
      if (pos < 0) pos = step < 0 ? idx.length : -1;
    }
    const next = Math.min(idx.length - 1, Math.max(0, pos + step));
    this.eventSelected = idx[next] as number;
  }

  /** 工作台:在可停的行之间移动。 */
  private moveRow(step: number): void {
    const rows = this.workbench().rows;
    let i = this.messageSelected;
    const dir = step < 0 ? -1 : 1;
    let left = Math.abs(step);
    while (left > 0) {
      let j = i + dir;
      while (j >= 0 && j < rows.length && !selectable(rows[j] as WorkbenchRow)) j += dir;
      if (j < 0 || j >= rows.length) break;
      i = j;
      left--;
    }
    this.messageSelected = i;
    this.busyNote = undefined;
  }

  private prepareBodies(rec: RequestRecord | undefined): boolean {
    if (!rec) return false;
    const events = this.events();
    const saved =
      this.section === 3
        ? undefined
        : this.sessions()[this.sessionIndex]?.recordingFor?.(rec.index, "received");
    this.bodyEvidence =
      this.section === 3 ? "reconstructed from events" : "response and tool evidence";
    const prior = previousConversation(this.records(), rec.n - 1);
    const previous = prior && this.section === 3 ? requestMessages(events, prior.index) : undefined;
    if (this.section === 3) {
      const reader = this.sessions()[this.sessionIndex]?.recordingFor;
      const wire = reader?.(rec.index, "wire");
      const priorWire = prior ? reader?.(prior.index, "wire") : undefined;
      const captured = (recording: RequestRecording | undefined) =>
        !recording?.error && recording?.bodies.length
          ? {
              origin: "captured" as const,
              body: recording.bodies[recording.bodies.length - 1] as string,
            }
          : undefined;
      const comparison = requestComparisonLines(
        prior && {
          ...requestSnapshot(events, prior.index, undefined, captured(priorWire)),
          n: prior.n,
        },
        requestSnapshot(events, rec.index, undefined, captured(wire)),
      );
      this.bodyEvidence += `\n${comparison.join("\n")}`;
    }
    const blocks =
      this.section === 3
        ? (() => {
            const input = requestInput(events, rec.index);
            return [
              ...(input.native ? [nativeInputBlock(input.native)] : []),
              ...inputBlocks(
                input.messages,
                systemAt(events, rec.request.body?.prefixEvents ?? rec.index),
                previous,
              ),
            ];
          })()
        : receivedBlocks(rec, saved);
    if (this.section === 3 && blocks[0]) {
      const changed = rec.before.filter(
        (e) => e.type === "context/edit" || e.type === "context/drop" || e.type === "compaction",
      );
      if (changed.length)
        blocks[0].meta += ` · ${[...new Set(changed.map((e) => e.type))].join(", ")} before this request; 2 decisions`;
    }
    if (saved?.error) blocks.unshift(recordingErrorBlock(saved.error));
    this.bodies.set(`${this.sessionIndex}:${rec.index}:${this.section}`, blocks);
    return true;
  }

  private busy(): boolean {
    return this.deps.running?.() ?? false;
  }

  private contextReadOnlyReason(): string | undefined {
    if (this.events() !== this.deps.events()) return "Read-only · Sub-session context.";
    return (
      this.deps.readOnlyReason?.() ??
      (this.busy()
        ? "Context is read-only while running; close this view and use /stop to interrupt."
        : undefined)
    );
  }

  private contextMenu(row: CompositionRow): {
    view: ReturnType<typeof contextView>;
    items: ActionItem[];
  } {
    const reason = this.contextReadOnlyReason();
    const view = contextView(
      this.events(),
      { message: row.i - 1 },
      {
        running: this.busy(),
        ...(reason && { readOnlyReason: reason }),
      },
    );
    // 子会话和运行中的覆盖层只供查看;主会话的写入许可来自内核。
    const interactive = this.events() === this.deps.events() && !this.busy();
    const actions: ContextAction[] = [
      "view",
      ...(interactive ? view.actions : []),
      ...(interactive ? ["extract" as const] : []),
    ];
    return { view, items: actions.map((action) => contextActionItem(action)) };
  }

  private sections(): ReturnType<typeof contextView> {
    const reason = this.contextReadOnlyReason();
    return contextView(this.events(), this.systemTarget, {
      running: this.busy(),
      ...(reason && { readOnlyReason: reason }),
    });
  }

  handleInput(data: string): void {
    const recs = this.records();
    const events = this.events();
    const comps = this.compactions();
    const page = Math.max(1, this.lastViewport - 1);
    const tab = pressed(data, "app.view.cycle");
    const step = listStep(data, page);
    // 详情视图里换到上一条或下一条;0 表示这次按键不是这对动作。
    const item = pressed(data, "app.inspector.nextItem")
      ? 1
      : pressed(data, "app.inspector.previousItem")
        ? -1
        : 0;
    const edit = pressed(data, "app.inspector.edit");
    if (
      ["list", "events", "composition", "compactions", "timeline"].includes(this.mode) &&
      this.sessions().length > 1 &&
      (pressed(data, "app.view.previous") || pressed(data, "app.view.next"))
    ) {
      this.switchSession(pressed(data, "app.view.previous") ? -1 : 1);
      if (this.mode === "composition") this.showComposition();
      this.deps.requestRender();
      return;
    }
    const scrollKeys = (): boolean => {
      if (pressed(data, "tui.select.up")) this.scroll = Math.max(0, this.scroll - 1);
      else if (pressed(data, "tui.select.down")) this.scroll += 1;
      else if (pressed(data, "tui.select.pageUp")) this.scroll = Math.max(0, this.scroll - page);
      else if (pressed(data, "tui.select.pageDown")) this.scroll += page;
      else if (pressed(data, "app.list.first")) this.scroll = 0;
      else if (pressed(data, "app.list.last")) this.scroll = Number.MAX_SAFE_INTEGER;
      else return false;
      return true;
    };
    switch (this.mode) {
      case "list":
        if (pressed(data, "tui.select.cancel")) this.deps.onClose();
        else if (tab) this.showEvents();
        else if (step !== undefined) this.selected = stepIndex(this.selected, step, recs.length);
        else if (pressed(data, "tui.select.confirm") && recs.length > 0) {
          this.mode = "detail";
          this.scroll = 0;
          this.detailFromTimeline = false;
        } else if (pressed(data, "app.inspector.timeline")) {
          const rec = recs[this.selected];
          if (rec) this.showOnTimeline(rec);
        }
        break;
      case "detail":
        if (pressed(data, "tui.select.cancel")) {
          this.mode = this.detailFromTimeline ? "timeline" : "list";
          this.scroll = 0;
        } else if (pressed(data, "app.inspector.timeline")) {
          const rec = recs[this.selected];
          if (rec) this.showOnTimeline(rec);
        } else if (
          (this.section === 3 || this.section === 6) &&
          this.prepareBodies(recs[this.selected]) &&
          this.bodies.handleInput(data)
        ) {
          // 选择与展开仅属于当前正文视图。
        } else if (scrollKeys()) {
          // 已处理
        } else if (pressed(data, "app.view.previous")) this.switchSection(-1);
        else if (pressed(data, "app.view.next")) this.switchSection(1);
        else if (/^[1-7]$/.test(data)) {
          this.section = Number(data) as Section;
          this.scroll = 0;
        } else if (item !== 0) {
          this.selected = stepIndex(this.selected, item, recs.length);
          this.scroll = 0;
        }
        break;
      case "events":
        if (pressed(data, "tui.select.cancel")) this.deps.onClose();
        else if (tab) this.showCompactions();
        else if (pressed(data, "app.inspector.previousRequest")) this.moveEvent(-1, true);
        else if (pressed(data, "app.inspector.nextRequest")) this.moveEvent(1, true);
        else if (pressed(data, "tui.select.up")) this.moveEvent(-1);
        else if (pressed(data, "tui.select.down")) this.moveEvent(1);
        else if (pressed(data, "tui.select.pageUp")) this.moveEvent(-page);
        else if (pressed(data, "tui.select.pageDown")) this.moveEvent(page);
        else if (pressed(data, "app.list.first"))
          this.eventSelected = filteredIndices(events, this.eventFilter)[0] ?? 0;
        else if (pressed(data, "app.list.last"))
          this.eventSelected = filteredIndices(events, this.eventFilter).at(-1) ?? 0;
        else if (/^[1-5]$/.test(data)) {
          this.eventFilter = Number(data) as EventFilter;
          const idx = filteredIndices(events, this.eventFilter);
          if (!idx.includes(this.eventSelected)) {
            const at = lastIndexWhere(idx, (i) => i <= this.eventSelected);
            this.eventSelected = (at >= 0 ? idx[at] : idx[0]) ?? 0;
          }
        } else if (pressed(data, "tui.select.confirm") && events.length > 0) {
          this.mode = "event";
          this.scroll = 0;
        }
        break;
      case "records": {
        const group = this.recordGroup();
        if (group?.kind !== "records") {
          this.mode = "composition";
          break;
        }
        if (pressed(data, "tui.select.cancel")) this.mode = "composition";
        else if (step !== undefined)
          this.eventSelected = Math.max(
            group.from,
            Math.min(group.upTo - 1, this.eventSelected + step),
          );
        else if (pressed(data, "tui.select.confirm")) {
          this.mode = "record";
          this.eventSection = 1;
          this.scroll = 0;
        }
        break;
      }
      case "event":
      case "record":
        if (pressed(data, "tui.select.cancel")) {
          this.mode = this.mode === "record" ? "records" : "events";
          this.scroll = 0;
        } else if (scrollKeys()) {
          // 已处理
        } else if (/^[1-3]$/.test(data)) {
          this.eventSection = Number(data) as EventSection;
          this.scroll = 0;
        } else if (pressed(data, "app.view.previous")) {
          this.eventSection = (this.eventSection === 1 ? 3 : this.eventSection - 1) as EventSection;
          this.scroll = 0;
        } else if (pressed(data, "app.view.next")) {
          this.eventSection = (this.eventSection === 3 ? 1 : this.eventSection + 1) as EventSection;
          this.scroll = 0;
        } else if (item !== 0) {
          const row = this.mode === "record" ? this.recordGroup() : undefined;
          if (this.mode === "record" && row?.kind === "records")
            this.eventSelected = Math.max(
              row.from,
              Math.min(row.upTo - 1, this.eventSelected + item),
            );
          else this.moveEvent(item);
          this.scroll = 0;
        }
        break;
      case "composition": {
        const row = this.selectedRow();
        if (pressed(data, "tui.select.cancel")) this.deps.onClose();
        else if (tab) {
          if (this.deps.pages?.length) this.openPage(0);
          else this.mode = "list";
          this.scroll = 0;
        } else if (pressed(data, "tui.select.up")) this.moveRow(-1);
        else if (pressed(data, "tui.select.down")) this.moveRow(1);
        else if (pressed(data, "tui.select.pageUp")) this.moveRow(-page);
        else if (pressed(data, "tui.select.pageDown")) this.moveRow(page);
        else if (pressed(data, "app.list.first")) {
          this.messageSelected = 0;
          this.moveRow(0);
        } else if (pressed(data, "app.list.last")) {
          this.messageSelected = this.workbench().rows.length - 1;
          this.moveRow(0);
        } else if (edit && row?.kind === "message") {
          const { view } = this.contextMenu(row.row);
          const reason = this.contextReadOnlyReason() ?? view.restrictions.edit;
          if (reason) this.busyNote = reason;
          else if (view.actions.includes("edit")) this.deps.onAction?.("edit", row.row);
        } else if (pressed(data, "tui.select.confirm") && row) this.enterRow(row);
        break;
      }
      case "actions": {
        const row = this.selectedRow();
        const r = row?.kind === "message" || row?.kind === "system" ? row.row : undefined;
        const items = r ? this.contextMenu(r).items : [];
        const previous = this.actionSelected;
        const selected = Math.max(
          0,
          items.findIndex((item) => item.action === previous),
        );
        if (pressed(data, "tui.select.cancel")) this.mode = "composition";
        else if (pressed(data, "tui.select.up"))
          this.actionSelected = items[stepIndex(selected, -1, items.length)]?.action ?? "view";
        else if (pressed(data, "tui.select.down"))
          this.actionSelected = items[stepIndex(selected, 1, items.length)]?.action ?? "view";
        else if (/^[1-9]$/.test(data) && Number(data) <= items.length)
          this.actionSelected = items[Number(data) - 1]?.action ?? "view";
        else if (pressed(data, "tui.select.pageUp")) this.scroll = Math.max(0, this.scroll - page);
        else if (pressed(data, "tui.select.pageDown")) this.scroll += page;
        else if (pressed(data, "tui.select.confirm") && r) {
          const item = items.find((item) => item.action === this.actionSelected);
          if (item?.action === "view") {
            this.mode = "message";
            this.scroll = 0;
          } else if (item) {
            this.mode = "composition";
            this.deps.onAction?.(item.action, r);
          }
        }
        if (previous !== this.actionSelected) this.scroll = 0;
        break;
      }
      case "message": {
        if (pressed(data, "tui.select.cancel")) {
          this.mode = "composition";
          this.scroll = 0;
        } else if (scrollKeys()) {
          // 已处理
        } else if (item !== 0) {
          this.moveRow(item);
          const row = this.selectedRow();
          if (row?.kind !== "message" && row?.kind !== "system") this.mode = "composition";
          this.scroll = 0;
        }
        break;
      }
      case "sections": {
        const view = this.sections();
        const n = view.fields.length;
        if (pressed(data, "tui.select.cancel")) this.mode = "composition";
        else if (step !== undefined)
          this.sectionSelected = stepIndex(this.sectionSelected, step, n);
        else if (/^[1-9]$/.test(data) && Number(data) <= n) this.sectionSelected = Number(data) - 1;
        else if (pressed(data, "app.inspector.addSection") && !this.contentBlocks) {
          if (view.restrictions.edit) this.busyNote = view.restrictions.edit;
          else this.deps.onSection?.(this.systemTarget, "custom", "add");
        } else if (pressed(data, "tui.select.confirm") || edit) {
          const section = view.fields[this.sectionSelected];
          const reason = this.contentBlocks
            ? (section?.readOnlyReason ?? view.restrictions.edit)
            : view.restrictions[edit ? "edit" : "toggle-section"];
          if (reason) this.busyNote = reason;
          else if (this.contentBlocks && section?.block !== undefined)
            this.deps.onBlock?.(this.systemTarget, section.block);
          else if (section?.section)
            this.deps.onSection?.(this.systemTarget, section.section, edit ? "edit" : "toggle");
        }
        break;
      }
      case "covered":
        if (pressed(data, "tui.select.cancel")) {
          this.mode = "composition";
          this.scroll = 0;
        } else scrollKeys();
        break;
      case "compactions":
        if (pressed(data, "tui.select.cancel")) this.deps.onClose();
        else if (tab) this.showTimeline();
        else if (step !== undefined)
          this.compactionSelected = stepIndex(this.compactionSelected, step, comps.length);
        else if (pressed(data, "tui.select.confirm") && comps.length > 0) {
          this.mode = "compaction";
          this.compactionSection = 1;
          this.scroll = 0;
        }
        break;
      case "timeline":
        if (pressed(data, "tui.select.cancel")) this.deps.onClose();
        else if (tab) this.showComposition();
        else if (pressed(data, "tui.select.confirm")) this.openTimelineRow();
        else if (item !== 0) {
          const n = turnStarts(events).length;
          const at = this.timelineTurn < 0 ? n - 1 : this.timelineTurn;
          const next = Math.max(0, Math.min(n - 1, at + item));
          this.openTurn(next >= n - 1 ? -1 : next);
        } else if (pressed(data, "app.inspector.zoomIn")) this.timelineZoom += 1;
        else if (pressed(data, "app.inspector.zoomOut"))
          this.timelineZoom = Math.max(0, this.timelineZoom - 1);
        else if (step !== undefined)
          this.timelineRow = stepIndex(
            this.timelineRow,
            step,
            this.timelineCache?.timeline?.rows.length ?? 0,
          );
        break;
      case "page": {
        const count = this.deps.pages?.length ?? 0;
        if (pressed(data, "tui.select.cancel")) this.deps.onClose();
        else if (tab) {
          this.mode = "list";
          this.scroll = 0;
        } else if (scrollKeys()) {
          // 已处理
        } else if (pressed(data, "app.view.previous") || pressed(data, "app.view.next")) {
          const step = pressed(data, "app.view.previous") ? -1 : 1;
          this.openPage((this.pageSelected + step + count) % count);
        } else if (/^[0-9]$/.test(data) && (Number(data) || 10) <= count)
          this.openPage((Number(data) || 10) - 1);
        break;
      }
      case "compaction":
        if (pressed(data, "tui.select.cancel")) {
          this.mode = "compactions";
          this.scroll = 0;
        } else if (scrollKeys()) {
          // 已处理
        } else if (/^[1-4]$/.test(data)) {
          this.compactionSection = Number(data) as CompactionSection;
          this.scroll = 0;
        } else if (pressed(data, "app.view.previous")) {
          this.compactionSection = (
            this.compactionSection === 1 ? 4 : this.compactionSection - 1
          ) as CompactionSection;
          this.scroll = 0;
        } else if (pressed(data, "app.view.next")) {
          this.compactionSection = (
            this.compactionSection === 4 ? 1 : this.compactionSection + 1
          ) as CompactionSection;
          this.scroll = 0;
        } else if (item !== 0) {
          this.compactionSelected = stepIndex(this.compactionSelected, item, comps.length);
          this.scroll = 0;
        }
        break;
    }
    this.deps.requestRender();
  }

  /** 工作台里按 Enter:按行的种类分派。 */
  private enterRow(row: WorkbenchRow): void {
    switch (row.kind) {
      case "records":
        this.mode = "records";
        this.eventSelected = row.from;
        this.eventSection = 1;
        this.scroll = 0;
        return;
      case "message":
        if (row.row.stages.some((s) => s.startsWith("summary"))) {
          const comps = this.compactions();
          const k = comps.findIndex((cmp) => cmp.index === row.row.event);
          if (k >= 0) {
            this.compactionSelected = k;
            this.compactionSection = 1;
            this.mode = "compaction";
            this.scroll = 0;
            return;
          }
        }
        this.mode = "actions";
        this.actionSelected = "view";
        this.scroll = 0;
        return;
      case "system":
        if (this.contextReadOnlyReason()) {
          this.mode = "message";
          this.scroll = 0;
          return;
        }
        this.mode = "sections";
        this.contentBlocks = false;
        this.systemTarget = row.row.event;
        this.sectionSelected = 0;
        this.busyNote = undefined;
        return;
      case "tools":
        if (this.contextReadOnlyReason()) this.busyNote = this.contextReadOnlyReason();
        else this.deps.onTools?.();
        return;
      case "covered":
        this.mode = "covered";
        this.scroll = 0;
        return;
      case "dropped":
      case "prefix":
        return;
    }
  }

  private switchSection(step: number): void {
    const next = this.section + step;
    this.section = (next < 1 ? 7 : next > 7 ? 1 : next) as Section;
    this.scroll = 0;
  }

  private providerFor(requestIndex: number): Provider | undefined {
    if (this.sessionIndex === 0) return this.deps.providerFor(requestIndex);
    const e = this.events()[requestIndex];
    const cur = this.deps.currentProvider?.();
    return e?.type === "request" &&
      cur &&
      e.model === cur.model &&
      (!e.provider || this.deps.currentModelLocator?.() === `${e.provider}/${e.model}`)
      ? cur
      : undefined;
  }

  /** 当前分区的完整内容行(未按视口裁切),测试与预览用。 */
  sectionLines(rec: RequestRecord, section: Section, width = 98): string[] {
    const events = this.events();
    const part = section === 4 || section === 5 ? "wire" : section === 1 ? "summary" : undefined;
    const recording = part
      ? this.sessions()[this.sessionIndex]?.recordingFor?.(rec.index, part)
      : undefined;
    const input = requestInput(events, rec.index);
    const messages = input.messages;
    const defs = toolDefinitionsForRequest(events, rec.index);
    const missing = rec.request.tools.filter((name) => !defs?.some((d) => d.name === name));
    const previous = previousConversation(this.records(), rec.n - 1);
    const prior = previous ? requestMessages(events, previous.index) : undefined;
    switch (section) {
      case 1:
        return summaryLines(
          events,
          rec,
          messages,
          previous && prior && { n: previous.n, messages: prior },
          recording,
          width,
        );
      case 2:
        return decisionLines(rec);
      case 3: {
        const prompt = systemAt(events, rec.request.body?.prefixEvents ?? rec.index);
        return [
          ...(recording?.error ? [c.danger(recording.error)] : []),
          ...(input.native
            ? [
                c.notice(
                  `Native window · ${plural(input.native.output.length, "item")} · complete JSON in 5 HTTP body`,
                ),
                ...JSON.stringify(input.native, null, 2)
                  .split("\n")
                  .map((line) => c.text(visibleSourceText(line))),
                "",
              ]
            : []),
          ...sentLines(messages, false, prompt, prior),
        ];
      }
      case 4:
        return toolLines(defs, rec.request.tools, recording);
      case 5:
        return wireLines(
          this.providerFor(rec.index),
          input,
          defs,
          rec.request.effort,
          recording,
          missing,
          rec.request.maxTokens,
          rec.request.operation === "compact"
            ? "compact"
            : !isConversationRequest(rec.request)
              ? "summary"
              : undefined,
        );
      case 6:
        return []; // 正文浏览器负责此分区。
      case 7: {
        const recs = this.records();
        const next = recs.find((r) => r.index > rec.index);
        return writtenLines(events, rec, next ? next.index : events.length);
      }
    }
  }

  private cached(key: string, build: () => string[]): string[] {
    const hit = this.lineCache.get(key);
    if (hit) return hit;
    if (this.lineCache.size > 64) this.lineCache.clear();
    const lines = build();
    this.lineCache.set(key, lines);
    return lines;
  }

  /** 会话选择器:多于一个会话时显示在列表类视图的头部。 */
  private sessionLine(width: number): string | undefined {
    const list = this.sessions();
    if (list.length <= 1) return undefined;
    const items = list.map((s, i) =>
      i === this.sessionIndex ? selectedText(`${G.cursor} ${s.name}`) : c.subtle(`  ${s.name}`),
    );
    const line = items.join("   ");
    // 换会话的按键页脚里也有,放不下就不在这里写半句。
    return (
      spread(
        line,
        c.subtle(`${pairLabel("app.view.previous", "app.view.next")} select session`),
        width,
      ) ?? line
    );
  }

  /** 页签行:[1 name] 2 name 3 name。 */
  private tabs(
    names: readonly string[],
    current: number,
    width = Number.POSITIVE_INFINITY,
    keys = `${K.sides} or ${digitRange(names.length)}`,
  ): string {
    const full = names
      .map((name, i) => {
        const n = i + 1;
        return n === current ? selectedText(`[${n} ${name}]`) : c.muted(` ${n} ${name} `);
      })
      .join(" ");
    return visibleWidth(full) <= width
      ? full
      : `${selectedText(`[${current} ${names[current - 1]}]`)} ${c.subtle(`· ${current}/${names.length} · ${keys}`)}`;
  }

  render(width: number): string[] {
    this.leavePage(this.mode === "page" ? this.deps.pages?.[this.pageSelected] : undefined);
    const provider = this.deps.currentProvider?.();
    const locator = this.deps.currentModelLocator?.();
    if (provider !== this.cacheProvider || locator !== this.cacheModelLocator) {
      this.lineCache.clear();
      this.wbCache = undefined;
      this.cacheProvider = provider;
      this.cacheModelLocator = locator;
    }
    const w = Math.max(20, width);
    const inner = w - 2;
    const rows = Math.max(8, this.deps.rows());
    const events = this.events();
    const rule = c.subtle("─".repeat(inner));
    const pad = (s: string) => ` ${truncateToWidth(s, inner, undefined, true)} `;
    const fill = (body: string[], viewport: number) => {
      while (body.length < viewport) body.push(pad(""));
      return body;
    };
    const windowStart = (sel: number, total: number, viewport: number) =>
      Math.max(0, Math.min(sel - Math.floor(viewport / 2), total - viewport));
    const sessionLine = this.sessionLine(inner);
    const place = c.subtle(
      this.deps.place?.() ?? `Inspector · ${keyLabel("app.inspector")} returns to draft`,
    );
    // 怎样回去写在标题行的右边;放不下时自占一行。
    const titled = (title: string): string[] => {
      const line = spread(title, place, inner);
      return (line === undefined ? [title, place] : [line]).map(pad);
    };
    const withSession = (title: string, rest: string[]) => [
      ...titled(title),
      ...(sessionLine ? [pad(sessionLine)] : []),
      ...rest,
    ];
    const sessionHint =
      this.sessions().length > 1
        ? ` · ${pairLabel("app.view.previous", "app.view.next")} session`
        : "";
    const cacheKey = (k: string) => `${this.sessionIndex}:${events.length}:${inner}:${k}`;
    const controls = (hint: string) => hintLines(hint, inner).map((line) => pad(c.subtle(line)));

    if (this.mode === "list") {
      const recs = this.records();
      const table = requestTable(recs, { width: inner, prefix: (rec) => this.prefixState(rec) });
      const count = `${c.bold(c.text("Requests"))}  ${c.muted(plural(recs.length, "request"))}`;
      const legend = `${count}  ${c.subtle("█ cached ░ read again")}`;
      const head = withSession(spread(legend, place, inner) ? legend : count, [
        pad(c.subtle(table.header)),
        pad(rule),
      ]);
      const foot = [
        pad(rule),
        ...controls(
          `${K.move} choose · ${K.enter} open · ${keyLabel("app.inspector.timeline")} timeline · ${K.page} page · ${K.tab} events${sessionHint} · ${K.esc} back`,
        ),
      ];
      const viewport = rows - head.length - foot.length;
      this.lastViewport = viewport;
      let body: string[];
      if (recs.length === 0) body = [pad(c.subtle("No requests yet. Send a message first."))];
      else {
        const start = windowStart(this.selected, recs.length, viewport);
        body = recs
          .slice(start, start + viewport)
          .map((rec, i) => pad(table.row(rec, start + i === this.selected)));
      }
      return [...head, ...fill(body, viewport), ...foot];
    }

    if (this.mode === "events") {
      const idx = filteredIndices(events, this.eventFilter);
      // 窄屏两行一条:一句话占满第二行,不被短列挤成几个字。
      const narrow = w < 90;
      const count = c.muted(plural(events.length, "event"));
      // 事件页的 ←/→ 切会话,筛选只认数字键。
      const tabs = this.tabs(EVENT_FILTERS, this.eventFilter, inner, "1–5 filter");
      const head = withSession(`${c.bold(c.text("Events"))}  ${count}`, [
        pad(tabs),
        pad(c.subtle(eventHeader(inner, narrow))),
        pad(rule),
      ]);
      const foot = [
        pad(rule),
        ...controls(
          `${K.move} choose · ${K.enter} open · 1–5 filter · ${pairLabel("app.inspector.previousRequest", "app.inspector.nextRequest", "")} request · ${K.page} page · ${K.tab} compactions${sessionHint} · ${K.esc} back`,
        ),
      ];
      const viewport = rows - head.length - foot.length;
      // 窄屏一条占两行;分页按实际放得下的条目数。
      const pageItems = narrow ? Math.max(1, Math.floor(viewport / 2)) : viewport;
      this.lastViewport = pageItems;
      // 请求前空一行:条目里 undefined 就是空行。
      const entries: (number | undefined)[] = [];
      for (const i of idx) {
        if (events[i]?.type === "request" && entries.length > 0) entries.push(undefined);
        entries.push(i);
      }
      let body: string[];
      if (entries.length === 0) body = [pad(c.subtle("no events match this filter"))];
      else {
        const records = this.records();
        const facts = projectionFacts(events);
        const selPos = Math.max(0, entries.indexOf(this.eventSelected));
        const start = windowStart(selPos, entries.length, pageItems);
        body = entries
          .slice(start, start + pageItems)
          .flatMap((i) =>
            i === undefined
              ? [pad("")]
              : eventLine(events, i, {
                  selected: i === this.eventSelected,
                  width: inner,
                  narrow,
                  records,
                  facts,
                }).map(pad),
          )
          .slice(0, viewport);
      }
      return [...head, ...fill(body, viewport), ...foot];
    }

    if (this.mode === "records") {
      const group = this.recordGroup();
      if (group?.kind !== "records") {
        this.mode = "composition";
        return this.render(width);
      }
      this.eventSelected = Math.max(group.from, Math.min(group.upTo - 1, this.eventSelected));
      const head = [
        pad(c.bold(c.text(`Log records #${group.from}–#${group.upTo - 1}`))),
        pad(c.subtle("Not extra model messages")),
        pad(rule),
      ];
      const foot = [
        pad(rule),
        ...controls(`${K.move} choose · ${K.enter} open · ${K.page} page · ${K.esc} back`),
      ];
      const viewport = rows - head.length - foot.length;
      this.lastViewport = viewport;
      const offset = windowStart(
        this.eventSelected - group.from,
        group.upTo - group.from,
        viewport,
      );
      const body: string[] = [];
      for (
        let i = group.from + offset;
        i < Math.min(group.upTo, group.from + offset + viewport);
        i++
      ) {
        const e = events[i];
        if (!e) continue;
        const kind = e.type === "ext/event" ? e.kind : e.type;
        const summary = eventSummary(events, i, this.records()).text;
        const duplicate = e.type === "ext/event" && summary === `${e.source} · ${e.kind}`;
        const text = `#${i}  ${kind}${duplicate ? "" : ` · ${summary}`}`;
        body.push(
          pad(
            i === this.eventSelected ? selectedText(`${G.cursor} ${text}`) : `  ${c.muted(text)}`,
          ),
        );
      }
      return [...head, ...fill(body, viewport), ...foot];
    }

    if (this.mode === "event" || this.mode === "record") {
      const e = events[this.eventSelected];
      const idx = filteredIndices(events, this.eventFilter);
      const pos = idx.indexOf(this.eventSelected);
      const group = this.mode === "record" ? this.recordGroup() : undefined;
      if (this.mode === "record" && !group) {
        this.mode = "composition";
        return this.render(width);
      }
      const position =
        group?.kind === "records"
          ? `${this.eventSelected - group.from + 1}/${group.upTo - group.from}`
          : `${pos + 1}/${idx.length}`;
      const kind = e?.type === "ext/event" ? `${e.source}/${e.kind}` : (e?.type ?? "");
      const title = `${c.bold(c.text(`Event #${this.eventSelected}`))}  ${c.text(kind)}  ${group || !e ? "" : `${c.subtle(clock(e.at))}  `}${c.subtle(`(${position})`)}`;
      const head = [
        ...(group
          ? [pad(title), pad(c.subtle("Log record · not in current input"))]
          : titled(title)),
        pad(this.tabs(EVENT_SECTIONS, this.eventSection, inner)),
        pad(rule),
      ];
      const content = this.cached(
        cacheKey(`event:${this.eventSelected}:${this.eventSection}`),
        () => {
          const lines =
            this.eventSection === 1
              ? eventViewLines(
                  events,
                  this.eventSelected,
                  this.sessions()[this.sessionIndex]?.recordingDirectory,
                  this.records(),
                  inner,
                )
              : this.eventSection === 2
                ? eventLines(events, this.eventSelected)
                : projectionLines(events, this.eventSelected, this.deps.currentProvider?.(), inner);
          return wrapLines(lines, inner);
        },
      );
      return this.scrollable(
        head,
        content,
        `${K.move} scroll · ${K.page} page · 1–3 section · ${pairLabel("app.inspector.previousItem", "app.inspector.nextItem", " ")} event · ${K.esc} back`,
        rows,
        pad,
        rule,
      );
    }

    if (this.mode === "compactions") {
      const comps = this.compactions();
      const title = `${c.bold(c.text("Compactions"))}  ${c.muted(plural(comps.length, "compaction"))}`;
      const head = withSession(title, [
        pad(
          c.subtle("  #    time      replaced → stored summary · ratio, cleared results, strategy"),
        ),
        pad(rule),
      ]);
      const foot = [
        pad(rule),
        ...controls(
          `${comps.length ? `${K.move} choose · ${K.enter} open · ${K.page} page · ` : ""}${K.tab} timeline${sessionHint} · ${K.esc} back`,
        ),
      ];
      const viewport = rows - head.length - foot.length;
      this.lastViewport = viewport;
      let body: string[];
      if (comps.length === 0)
        body = wrapTextWithAnsi(
          c.subtle(
            "No compactions yet. Come back after the context nears the threshold, or /compact.",
          ),
          inner,
        ).map(pad);
      else {
        const start = windowStart(this.compactionSelected, comps.length, viewport);
        body = comps
          .slice(start, start + viewport)
          .map((r, i) => pad(compactionRow(events, r, start + i === this.compactionSelected)));
      }
      return [...head, ...fill(body, viewport), ...foot];
    }

    if (this.mode === "timeline") {
      const starts = turnStarts(events);
      const n = starts.length;
      const at = this.timelineTurn < 0 ? n - 1 : Math.min(this.timelineTurn, n - 1);
      const newest = at === n - 1;
      // 子会话行只画在主会话上;来源含续接前跑的子会话,编号由时间线按日志事实定。
      const children = this.sessionIndex === 0 ? this.deps.childLogs?.() : undefined;
      // 键里有本日志与各子会话日志的事件数,多一个事实就重算;选行与放大不重算。
      const lengths = children?.map((list) => list.length).join(",") ?? "";
      const key = cacheKey(`timeline:${at}:${lengths}`);
      if (this.timelineCache?.key !== key)
        this.timelineCache = {
          key,
          timeline:
            n > 0
              ? turnTimeline(events, at, {
                  ...(this.deps.priceFor && { priceFor: this.deps.priceFor }),
                  ...(children && { children }),
                })
              : undefined,
        };
      const t = this.timelineCache.timeline;
      if (t && this.timelineTarget !== undefined) {
        // 重试过的请求有几行,停在最后一次尝试;还没结束的请求没有行,停在末行。
        const target = this.timelineTarget;
        const found = lastIndexWhere(t.rows, (row) => row.kind !== "child" && row.event === target);
        this.timelineRow = found < 0 ? t.rows.length - 1 : found;
        this.timelineTarget = undefined;
      }
      this.timelineRow = stepIndex(this.timelineRow, 0, t?.rows.length ?? 0);
      this.timelineZoom = t ? Math.min(this.timelineZoom, maxZoom(t)) : 0;
      const window = t && timelineWindow(t, this.timelineRow, this.timelineZoom);
      const shown =
        window && this.timelineZoom > 0
          ? ` · ${fmtMs(Math.round(window.from))} to ${fmtMs(Math.round(window.from + window.span))}`
          : "";
      const running = newest && n > 0 && this.deps.running?.() === true;
      const title = `${c.bold(c.text("Timeline"))}  ${c.muted(n > 0 ? `turn ${at + 1} of ${n}${shown}` : "no turns")}${running ? c.notice(" · running, finished parts only") : ""}`;
      const head = withSession(title, [
        ...(t
          ? [
              pad(c.text(timelineSummary(t))),
              ...packLines(timelineLegend(t), "  ", inner).map((line) => pad(c.subtle(line))),
            ]
          : []),
        pad(rule),
      ]);
      const foot = [
        pad(rule),
        ...controls(
          `${n > 0 ? `${K.move} choose · ${this.timelineRequest() ? `${K.enter} open request · ` : ""}${pairLabel("app.inspector.previousItem", "app.inspector.nextItem", " ")} turn · ${pairLabel("app.inspector.zoomIn", "app.inspector.zoomOut", " ")} zoom · ` : ""}${K.tab} context${sessionHint} · ${K.esc} back`,
        ),
      ];
      const viewport = Math.max(1, rows - head.length - foot.length);
      this.lastViewport = viewport;
      let body: string[];
      if (!t)
        body = [
          c.subtle(
            n > 0 ? "This turn has no readable start time." : "No turns yet. Send a message first.",
          ),
        ];
      else {
        const first = windowStart(this.timelineRow, t.rows.length, viewport);
        const part = t.rows.slice(first, first + viewport);
        body = timelineLines(t, inner - 2, window, part).map((line, i) =>
          part.length > 0 && first + i === this.timelineRow
            ? `${selectedText(G.cursor)} ${line}`
            : `  ${line}`,
        );
      }
      return [...head, ...fill(body.map(pad), viewport), ...foot];
    }

    if (this.mode === "page") {
      const pages = this.deps.pages ?? [];
      const page = pages[this.pageSelected];
      // 页名都放得下才列页签;否则标题写第几页,不另占一行。
      const tabs = this.tabs(
        pages.map((p) => p.name),
        this.pageSelected + 1,
      );
      const listed = visibleWidth(tabs) <= inner;
      const head = [
        ...titled(
          `${c.bold(c.text("Overview"))}  ${c.muted(page?.name ?? "")}${listed ? "" : c.subtle(` · ${this.pageSelected + 1}/${pages.length}`)}`,
        ),
        ...(listed ? [pad(tabs)] : []),
        pad(rule),
      ];
      // 正文读的不只是事件(服务器状态、开关、磁盘上的会话):打开与换页时现算,停留时最多每秒重算一次。
      // 用量页随会话变慢(3000 步约 0.26 秒):间隔至少是上次耗时的 20 倍,跑着的时候不占住界面。
      const key = `${this.pageSelected}:${inner}`;
      const last = this.pageCache;
      const now = performance.now();
      if (last?.key !== key || now - last.at >= Math.max(1000, last.took * 20)) {
        const lines = wrapLines((page?.text(inner) ?? "").split("\n"), inner);
        const at = performance.now();
        this.pageCache = { key, at, took: at - now, lines };
      }
      return this.scrollable(
        head,
        this.pageCache?.lines ?? [],
        `${K.move} scroll · ${pairLabel("app.view.previous", "app.view.next")} or ${digitRange(pages.length)} page · ${K.tab} requests · ${K.esc} back`,
        rows,
        pad,
        rule,
      );
    }

    if (this.mode === "composition") {
      const wb = this.workbench();
      const hasImages = wb.rows.some(
        (r) =>
          r.kind === "message" &&
          (r.row.message.role === "user"
            ? !!r.row.message.images?.length
            : r.row.message.role === "tool" &&
              contentBlocks(r.row.message.content).some((block) => block.type === "image")),
      );
      const main = events === this.deps.events();
      const window = main ? this.deps.contextWindow?.() : undefined;
      const native = wb.rows.some((row) => {
        const event = row.kind === "covered" ? events[row.compaction] : undefined;
        return event?.type === "compaction" && Boolean(event.native);
      });
      const size = native
        ? wb.size.basis === "unknown"
          ? "Native context size unknown"
          : `Context ~${fmtTok(wb.size.tokens)}${window ? ` of ${fmtTok(window)}` : ""} · usage-calibrated`
        : `≈${fmtTok(wb.total)}${hasImages ? " text tok" : " tok"}${window ? ` of ${fmtTok(window)} · ${pctOf(wb.total, window)}${hasImages ? " text only" : ""}` : ""}`;
      const row = this.selectedRow();
      const reason = this.busyNote ?? this.contextReadOnlyReason();
      let action =
        row?.kind === "message" && !reason
          ? `${keyLabel("app.inspector.edit")} edit · ${K.enter} open actions`
          : `${K.enter} open actions`;
      switch (row?.kind) {
        case "system":
          action = `${K.enter} open${reason ? "" : " sections"}`;
          break;
        case "tools":
          action = reason ? "Read-only" : `${K.enter} open tools`;
          break;
        case "covered":
          action = `${K.enter} open originals`;
          break;
        case "dropped":
          action = "Original in Events";
          break;
        case "records":
          action = `${K.enter} open log`;
          break;
      }
      const hints = controls(
        inner < 48
          ? `${action} · ${K.esc} back`
          : `${K.move} choose · ${action} · ${K.page} page · ${K.tab} ${this.deps.pages?.length ? "overview" : "requests"}${sessionHint} · ${K.esc} back`,
      );
      const comparison = wb.comparison;
      const difference = comparison?.text.first;
      // 默认工作台只报变化;完整 same/unknown 与 HTTP 证据在请求详情,不挤占消息列表。
      const changes = comparison
        ? [
            ...(comparison.document.status === "changed"
              ? [`Document: ${comparison.document.sections.join(", ") || "structure"} changed`]
              : []),
            ...(difference
              ? [
                  `Text: ${difference.sameChars}/${difference.oldChars} chars unchanged${difference.section ? ` · ${difference.section.name} char ${difference.section.char}` : ` · message ${difference.message + 1}`}`,
                ]
              : []),
            ...(comparison.tools === "changed" || comparison.model === "changed"
              ? [
                  [
                    ...(comparison.tools === "changed" ? ["Tool definitions changed"] : []),
                    ...(comparison.model === "changed" ? ["Model changed"] : []),
                  ].join(" · "),
                ]
              : []),
            ...(comparison.providerState === "changed"
              ? ["Replay state changed · wire impact is provider-dependent"]
              : []),
          ]
        : [];
      // 至少保留一个列表行、一个预览行和分隔线;短窗口先省略可在请求详情阅读的统计。
      const headLimit = Math.max(1, rows - hints.length - 3);
      const name = c.bold(c.text(main ? "Context · Next request" : "Context · Sub-session"));
      const total = c.muted(native ? size : `${size} (estimate)`);
      const title = packLines([name, total], "  ", inner);
      const last = this.records().at(-1);
      const measured = last && requestUsage(last);
      const share = measured && cacheUsageLines(measured)[0]?.match(/[\d.]+%/)?.[0];
      const lastLine = !last
        ? "No API request yet"
        : measured
          ? `Last API #${last.n}: ${fmtTok(measured.inputTokens)} input tok measured · ${share ? `cache ${share}` : "cache not reported"}`
          : `Last API #${last.n}: input usage not reported`;
      // 口径只留一行:放不下时用短的那句。
      const scope = main
        ? [
            "Excludes images, opaque blocks, provider framing and your draft; sending may compact or add context",
            "Excludes images, opaque blocks, provider framing and your draft",
            "Excludes images, opaque blocks, framing and your draft",
          ]
        : [
            "Message text only: no tool definitions, images, opaque blocks or provider framing",
            "Text only: no tools, images, opaque blocks or framing",
          ];
      const head = [
        ...title.map((line) => pad((title.length === 1 && spread(line, place, inner)) || line)),
        ...(rows >= SHORT
          ? [
              pad(c.muted(lastLine)),
              pad(c.subtle(scope.find((line) => line.length <= inner) ?? (scope.at(-1) as string))),
            ]
          : []),
        ...(reason
          ? [
              pad(
                c.notice(
                  this.busy() && !this.busyNote
                    ? `Context is read-only while running · ${K.esc} returns to transcript`
                    : reason,
                ),
              ),
            ]
          : []),
        ...(hasImages
          ? [pad(c.notice("Image tokens unknown before next request · text only"))]
          : []),
        ...packLines(changes, " · ", inner).map((line) => pad(c.notice(line))),
        ...(sessionLine ? [pad(sessionLine)] : []),
      ].slice(0, headLimit);
      if (head.length < headLimit) head.push(pad(c.subtle(workbenchHeader(inner))));
      if (head.length < headLimit) head.push(pad(rule));
      const maxTok = wb.rows.reduce(
        (m, r) =>
          r.kind === "message" || r.kind === "system" || r.kind === "tools"
            ? Math.max(m, r.tok)
            : m,
        1,
      );
      const previewHeight = Math.min(
        PREVIEW_LINES,
        Math.max(1, rows - head.length - hints.length - 1 - Math.min(3, wb.rows.length)),
      );
      const preview = row
        ? previewLines(events, wb, row, {
            width: inner,
            lines: previewHeight - 1,
          })
        : [];
      const foot = [
        pad(rule),
        ...fill(preview.slice(0, previewHeight).map(pad), previewHeight),
        ...hints,
      ];
      const viewport = rows - head.length - foot.length;
      this.lastViewport = viewport;
      let body: string[];
      if (wb.rows.length === 0) body = [pad(c.subtle("no messages yet"))];
      else {
        const start = windowStart(this.messageSelected, wb.rows.length, viewport);
        body = wb.rows.slice(start, start + viewport).map((r, i) =>
          pad(
            workbenchLine(events, r, {
              selected: start + i === this.messageSelected,
              width: inner,
              maxTok,
            }),
          ),
        );
      }
      return [...head, ...fill(body, viewport), ...foot];
    }

    if (this.mode === "actions") {
      const row = this.selectedRow();
      const r = row?.kind === "message" || row?.kind === "system" ? row.row : undefined;
      if (!r) {
        this.mode = "composition";
        return this.render(width);
      }
      const { view, items } = this.contextMenu(r);
      const sel = Math.max(
        0,
        items.findIndex((item) => item.action === this.actionSelected),
      );
      this.actionSelected = items[sel]?.action ?? "view";
      const m = r.message;
      const edited = view.fields.some((field) => field.edited);
      const title = `${c.bold(c.text(truncateToWidth(contextTitle(r), Math.max(12, inner - 30))))}  ${c.muted(`≈${messageTokens(m)} tok${edited ? ` · ${c.notice("edited")}` : ""}${r.stages.includes("unknown-result") ? " · result unknown" : ""}`)}`;
      const head = [...(rows < SHORT ? [pad(title)] : titled(title)), pad(rule)];
      const chosen = items[sel] as ActionItem;
      const foot = [
        pad(rule),
        ...controls(
          rows < 12
            ? `${K.move} choose · ${K.enter} · ${K.esc}`
            : `${K.move} or 1–9 choose · ${K.enter} run · ${K.page} details · ${K.esc} back`,
        ),
      ];
      const available = Math.max(3, rows - head.length - foot.length);
      const listHeight = Math.min(items.length, Math.max(1, Math.floor(available / 2)));
      const start = windowStart(sel, items.length, listHeight);
      const list = items.slice(start, start + listHeight).map((item, i) => {
        const index = start + i;
        return pad(
          index === sel
            ? selectedText(`${G.cursor} ${index + 1}  ${item.label}`)
            : `  ${c.muted(`${index + 1}  ${item.label}`)}`,
        );
      });
      const reason = this.contextReadOnlyReason();
      const details = [
        ...(reason ? [c.notice(reason)] : []),
        ...consequenceOf(chosen.action, r, view, this.deps.currentProvider?.())
          .split("\n")
          .map((line, i) => (i === 0 ? c.text(line) : c.muted(line))),
        c.subtle(chosen.hint),
      ].flatMap((line) => wrapTextWithAnsi(line, inner - 2).map((part) => `  ${part}`));
      // 说明与选项隔一行;屏幕矮到放不全说明时不隔。
      const gap = available - listHeight - 2 >= details.length ? 1 : 0;
      const viewport = Math.max(1, available - listHeight - 1 - gap);
      this.lastViewport = viewport;
      this.scroll = Math.min(this.scroll, Math.max(0, details.length - viewport));
      return [
        ...head,
        ...list,
        ...(gap ? [""] : []),
        pad(
          heading("Details") +
            (details.length > viewport
              ? c.subtle(
                  ` ${this.scroll + 1}-${Math.min(details.length, this.scroll + viewport)}/${details.length}`,
                )
              : ""),
        ),
        ...fill(details.slice(this.scroll, this.scroll + viewport).map(pad), viewport),
        ...foot,
      ];
    }

    if (this.mode === "message") {
      const row = this.selectedRow();
      const r = row?.kind === "message" || row?.kind === "system" ? row.row : undefined;
      if (!r) {
        this.mode = "composition";
        return this.render(width);
      }
      const crows = this.composition().rows;
      const title = `${c.bold(c.text(truncateToWidth(contextTitle(r), Math.max(12, inner - 24))))}  ${c.subtle(`message ${r.i} of ${crows.length}`)}`;
      const head = [...titled(title), pad(rule)];
      const content = this.cached(cacheKey(`message:${r.event}:${r.i}`), () =>
        wrapLines(compositionLines(events, r, inner), inner),
      );
      return this.scrollable(
        head,
        content,
        `${K.move} scroll · ${K.page} page · ${pairLabel("app.inspector.previousItem", "app.inspector.nextItem", " ")} message · ${K.esc} back`,
        rows,
        pad,
        rule,
      );
    }

    if (this.mode === "sections") {
      const view = this.sections();
      const list = view.fields;
      const title = this.contentBlocks
        ? `${c.bold(c.text("Content blocks"))}  ${c.muted(`event #${this.systemTarget} · ${plural(list.length, "block")}`)}`
        : `${c.bold(c.text("System prompt"))}  ${c.muted(`${plural(list.length, "section")} · ≈${estimateTokens(systemText(systemAt(events)))} text tok`)}`;
      const head = [...titled(title), pad(rule)];
      const foot = [
        pad(rule),
        ...controls(
          this.contentBlocks
            ? `${K.move} choose · ${K.enter} edit text block · images read-only · ${K.esc} back`
            : `${K.move} or 1–9 choose · ${K.enter} turn on or off · ${keyLabel("app.inspector.edit")} edit text · ${keyLabel("app.inspector.addSection")} ${list.some((section) => section.section === "custom") ? "edit" : "add"} custom · ${K.page} page · ${K.esc} back`,
        ),
      ];
      const reason = this.busyNote ?? this.contextReadOnlyReason();
      const details = wrapTextWithAnsi(
        reason
          ? c.notice(reason)
          : c.subtle(
              this.contentBlocks
                ? "Changes only the selected text block. Images and other blocks stay in place."
                : "Changes this session's next input · /edit N system <section-id> edits a section",
            ),
        inner,
      ).map(pad);
      const available = Math.max(1, rows - head.length - foot.length);
      const detailHeight = Math.min(details.length, Math.max(0, available - 1));
      const viewport = available - detailHeight;
      this.lastViewport = viewport;
      const offset = windowStart(this.sectionSelected, list.length, viewport);
      const body: string[] = [];
      list.slice(offset, offset + viewport).forEach((section, k) => {
        const i = offset + k;
        const first =
          section.preview ??
          section.current
            .split("\n")
            .find((line) => line.trim())
            ?.trim() ??
          section.source ??
          "";
        let line: string;
        if (this.contentBlocks) {
          line = `${i + 1}  ${section.name} · ${section.readOnlyReason ? "read-only" : "editable"} · ${truncateToWidth(first, Math.max(1, inner - 29))}`;
        } else {
          const tok = estimateTokens(section.current);
          const state = section.enabled ? "on " : "off";
          const label = `${section.name ?? section.section} [${section.section}]`;
          line = `${i + 1}  ${label.padEnd(28)} ${state}  ${`≈${tok}`.padStart(6)}   ${truncateToWidth(first, Math.max(10, inner - 50))}`;
        }
        body.push(
          pad(
            i === this.sectionSelected
              ? selectedText(`${G.cursor} ${line}`)
              : `  ${(this.contentBlocks ? !section.readOnlyReason : section.enabled) ? c.muted(line) : c.subtle(line)}`,
          ),
        );
      });
      if (!list.length) body.push(pad(c.subtle("No system sections in this session.")));
      return [...head, ...fill(body, viewport), ...details.slice(0, detailHeight), ...foot];
    }

    if (this.mode === "covered") {
      const row = this.selectedRow();
      if (row?.kind !== "covered") {
        this.mode = "composition";
        return this.render(width);
      }
      const title = `${c.bold(c.text("Earlier context"))}  ${c.muted(`${plural(row.count, "message")} · ≈${fmtTok(row.tok)} tok`)}  ${c.subtle("originals kept after compaction")}`;
      const head = [...titled(title), pad(rule)];
      const content = this.cached(cacheKey(`covered:${row.from}:${row.upTo}`), () =>
        wrapLines(coveredLines(events, row), inner),
      );
      return this.scrollable(
        head,
        content,
        `${K.move} scroll · ${K.page} page · ${K.esc} back`,
        rows,
        pad,
        rule,
      );
    }

    if (this.mode === "compaction") {
      const comps = this.compactions();
      const rec = comps[this.compactionSelected];
      if (!rec) {
        this.mode = "compactions";
        return this.render(width);
      }
      const tabs = this.tabs(COMPACTION_SECTIONS, this.compactionSection);
      const title = `${c.bold(c.text(`Compaction #${rec.n}`))}  ${c.text(visibleSourceText(strategyLabel(rec.event.strategy)))}  ${c.subtle(visibleSourceText(clock(rec.event.at)))}  ${c.subtle(`(${this.compactionSelected + 1}/${comps.length})`)}`;
      const head = [...titled(title), pad(tabs), pad(rule)];
      const content = this.cached(
        cacheKey(`compaction:${rec.index}:${this.compactionSection}`),
        () => wrapLines(compactionLines(events, rec, this.compactionSection, inner), inner),
      );
      return this.scrollable(
        head,
        content,
        `${K.move} scroll · ${K.page} · ${K.sides} or 1–4 section · ${pairLabel("app.inspector.previousItem", "app.inspector.nextItem", " ")} compaction · ${K.esc} back`,
        rows,
        pad,
        rule,
      );
    }

    const recs = this.records();
    const rec = recs[this.selected];
    if (!rec) {
      this.mode = "list";
      return this.render(width);
    }
    const tabs = this.tabs(SECTIONS, this.section, inner);
    // 窄屏按次序去掉供应商名、总数、模型名;前缀与缓存总是写全,它们是这一行的结论。
    const { model } = rec.request;
    const named = (total: boolean, who: string) =>
      [
        c.bold(c.text(`Request #${rec.n}`)) + (total ? c.subtle(` of ${recs.length}`) : ""),
        ...(who ? [c.text(who)] : []),
        c.muted(prefixCacheLabel(this.prefixState(rec), rec)),
      ].join("  ");
    const titles = [
      ...(rec.request.provider ? [named(true, `${rec.request.provider}/${model}`)] : []),
      named(true, model),
      named(false, model),
      named(false, ""),
    ];
    const title = titles.find((text) => visibleWidth(text) <= inner) ?? named(false, "");
    const headline = titled(title);
    const head = [...headline, pad(tabs), pad(rule)];
    if ((this.section === 3 || this.section === 6) && this.prepareBodies(rec)) {
      const body = this.bodies.render(inner);
      const action = `${K.move} block · ${K.enter} ${body.action} · ${K.page.replace("/Pg", "/")} read${rows < SHORT ? "" : ` · ${pairLabel("app.inspector.previousItem", "app.inspector.nextItem", " ")} request`} · ${K.esc} back`;
      const context = body.context
        ? truncateToWidth(
            visibleWidth(`${body.position} · ${body.context}`) <= inner
              ? `${body.position} · ${body.context}`
              : body.context,
            inner,
          )
        : `${body.position} · ${this.bodyEvidence}`;
      const evidence = wrapTextWithAnsi(c.muted(context), inner);
      const cache =
        this.section === 3
          ? cacheUsageLines(requestUsage(rec), inner).flatMap((line) =>
              wrapTextWithAnsi(c.muted(line), inner),
            )
          : [];
      // 先给身份、选中目标、块列表及真实换行后的操作提示留位置;块列表至少占屏幕的一半。
      // 次要信息按优先级整组加入,渲染时仍保持原来的阅读顺序;放不下的组移到块列表末尾,滚动可读。
      const footerHeight = scrollFooter(action, rows, inner, body.lines.length).length;
      let room = Math.max(0, rows - footerHeight - 2 - Math.max(2, Math.ceil(rows / 2)));
      // 说明行放不下就移到块列表末尾;页签、分隔线和焦点提示是界面框架,放不下就不画。
      const moved: string[] = [];
      const takeRows = (lines: string[], movable = true): string[] => {
        if (lines.length > room) {
          if (movable) moved.push(...lines);
          return [];
        }
        room -= lines.length;
        return lines.map(pad);
      };
      const sectionHead = takeRows([tabs], false);
      const origin = takeRows(evidence.slice(0, 1));
      const definitions = takeRows(evidence.slice(1));
      const measured = takeRows(cache.slice(0, 1));
      const scale = takeRows(cache.slice(1));
      const separator = takeRows([rule], false);
      const bodyHead = [
        // 怎样回去自占一行时,放得下才画。
        ...(headline.length === 1 || room >= 1 ? headline : [pad(title)]),
        ...sectionHead,
        ...origin,
        ...definitions,
        ...measured,
        ...scale,
        pad(
          c.text(
            `Selected · ${body.selected} · ${body.action === "collapse" ? "expanded" : "collapsed"}`,
          ),
        ),
        ...separator,
      ];
      const lines = moved.length
        ? [...body.lines, "", c.muted(`── Request notes (moved here for space) ──`), ...moved]
        : body.lines;
      return this.scrollable(bodyHead, lines, action, rows, pad, rule, body.focus);
    }
    const build = () => wrapLines(this.sectionLines(rec, this.section, inner), inner);
    // 旁路流在请求完成前持续变化,不一定追加内核事件。仅正在查看的实录分区跳过缓存。
    const streaming =
      !rec.response &&
      !rec.error &&
      !rec.usage &&
      !rec.compaction &&
      [1, 4, 5, 6].includes(this.section);
    const content = streaming
      ? build()
      : this.cached(cacheKey(`detail:${rec.index}:${this.section}`), build);
    return this.scrollable(
      head,
      content,
      width < 90
        ? `${K.move} scroll · ${pairLabel("app.inspector.previousItem", "app.inspector.nextItem", " ")} request · ${K.esc} back`
        : `${K.move} scroll · ${K.page} · ${K.sides} or 1–7 section · ${pairLabel("app.inspector.previousItem", "app.inspector.nextItem", " ")} request · ${keyLabel("app.inspector.timeline")} timeline · ${K.esc} back`,
      rows,
      pad,
      rule,
    );
  }

  /** 带位置提示的视口:头部固定,内容按 scroll 裁切,尾部显示第几行到第几行。 */
  private scrollable(
    head: string[],
    content: string[],
    hint: string,
    rows: number,
    pad: (s: string) => string,
    rule: string,
    /** 要露出来的行(展开图片之前的行号);不在视口里就滚到它。 */
    focus?: number,
  ): string[] {
    // 一屏放得下时按“n lines”那种短写法算高度,否则按最长的位置算,滚动时高度不变。
    const total = content.length;
    const whole = scrollFooter(hint, rows, visibleWidth(rule), total, { from: 1, to: total });
    const footHeight =
      total <= rows - head.length - whole.length
        ? whole.length
        : scrollFooter(hint, rows, visibleWidth(rule), total).length;
    const viewport = Math.max(1, rows - head.length - footHeight);
    this.lastViewport = viewport;
    // 图片占位行在这里才知道宽高:换成记号行,一张图最高占满视口。展开后行号后移,焦点跟着换算。
    const width = visibleWidth(rule);
    const cells = this.deps.imageWidthCells;
    const plain = content;
    content = expandImageSlots(plain, width, viewport, cells);
    if (focus !== undefined) {
      const at =
        content === plain
          ? focus
          : expandImageSlots(plain.slice(0, focus), width, viewport, cells).length;
      if (at < this.scroll || at >= this.scroll + viewport - 2) this.scroll = at;
    }
    const maxScroll = Math.max(0, content.length - viewport);
    this.scroll = Math.min(this.scroll, maxScroll);
    const slice = sliceImageLines(content, this.scroll, this.scroll + viewport);
    while (slice.length < viewport) slice.push("");
    const foot = scrollFooter(hint, rows, width, content.length, {
      from: this.scroll + 1,
      to: Math.min(content.length, this.scroll + viewport),
    });
    // 位置变短后提示可能少折一行:补齐,视口高度不跳。
    while (foot.length < footHeight) foot.push("");
    // 图片行不能截断或补空格:只加左边距。
    return [
      ...head,
      ...slice.map((line) => (line.includes(IMAGE_MARK) ? ` ${line}` : pad(line))),
      ...foot.map(pad),
    ];
  }
}
