// 全屏模式:占用终端的备用屏,自己管滚动。每一帧先排版成一屏格子,再只把变了的格子写出去。
// 滚轮、拖选复制、点击链接、正文搜索、按提问跳转都在这里,因为它们都要知道屏幕上每一行来自哪里。
import { getCapabilities, isImageLine } from "./capabilities.js";
import {
  type Cell,
  cellLink,
  cellsToLine,
  diffRow,
  lineToCells,
  Pen,
  paintCells,
  restyle,
  uncertainWidth,
} from "./cells.js";
import type { Component, Focusable } from "./component.js";
import {
  type ImageMark,
  imageMark,
  kittyDeleteAllImages,
  kittyDeleteAllPlacements,
  kittyDeleteImage,
  kittyPlace,
  kittyTransmit,
} from "./image.js";
import { Input } from "./input.js";
import { getKeybindings, type Keybinding } from "./keybindings.js";
import { isKeyRelease } from "./keys.js";
import { clickAt, type Frame, layoutFrame, Rows, type ScrollRegion, ScrollView } from "./layout.js";
import type { Terminal } from "./terminal.js";
import {
  graphemesOf,
  sliceByColumn,
  stripTerminalSequences,
  stylePrefix,
  truncateToWidth,
  visibleWidth,
  words,
} from "./text.js";
import { type InputListenerResult, type OverlayHandle, TuiBase } from "./tui.js";

const ESC = "\x1b";
const SYNC_BEGIN = `${ESC}[?2026h`;
const SYNC_END = `${ESC}[?2026l`;
const ALT_ON = `${ESC}[?1049h`;
const ALT_OFF = `${ESC}[?1049l`;
/** 关掉自动折行:最后一列写字不会把光标带到下一行。 */
const WRAP_OFF = `${ESC}[?7l`;
const WRAP_ON = `${ESC}[?7h`;
// 1000 按键、1002 按住拖动、1003 任意移动、1004 焦点、1006 SGR 坐标。复用器里不要 1003:它会把移动事件刷屏。
const MOUSE_DRAG = `${ESC}[?1000h${ESC}[?1002h${ESC}[?1004h${ESC}[?1006h`;
const MOUSE_ALL = `${ESC}[?1000h${ESC}[?1002h${ESC}[?1003h${ESC}[?1004h${ESC}[?1006h`;
const MOUSE_OFF = `${ESC}[?1006l${ESC}[?1004l${ESC}[?1003l${ESC}[?1002l${ESC}[?1000l`;
const FOCUS_IN = `${ESC}[I`;
const FOCUS_OUT = `${ESC}[O`;
const INVERSE = `${ESC}[7m`;
/** 行首的 OSC 133 提示标记:A 标出一次提问的开头。不显示,只用来跳转。 */
const ZONE = new RegExp(`^(?:${ESC}\\]133;[ABC](?:\\x07|${ESC}\\\\))+`);
const PROMPT = new RegExp(`^${ESC}\\]133;A(?:\\x07|${ESC}\\\\)`);
const SGR_MOUSE = new RegExp(`^${ESC}\\[<(\\d+);(\\d+);(\\d+)([Mm])$`);
/** 翻页时保留上一页的最后几行,读的时候接得上。 */
const PAGE_OVERLAP = 4;
const DOUBLE_CLICK_MS = 500;
/** 滚出屏幕的图片在终端里最多留这么多张,再多就删最早的。 */
const OFFSCREEN_IMAGES = 16;

export interface FullscreenOptions {
  wheelScrollLines?: number;
  mouse?: boolean;
  searchMatchStyle?: (text: string) => string;
  searchCurrentMatchStyle?: (text: string) => string;
  /** 点击超链接时调用。 */
  openUrl?: (url: string) => void;
  /** 松开鼠标即复制。缺省开。 */
  copyOnSelect?: boolean;
  /** 自己写剪贴板;不给就发 OSC 52。 */
  copySelection?: (text: string) => Promise<boolean>;
  /** "cells" 只写变了的格子;"rows" 把变了的行整行重写,给字符宽度与终端不一致的环境用。 */
  redraw?: "cells" | "rows";
}

/** 选择的一端。在滚动区里时 row 是内容的行号,滚动后选区跟着内容走。 */
interface Point {
  row: number;
  col: number;
  view?: ScrollView;
  /** 为真时 col 是不包含的右边界(按词、按行选择的终点)。 */
  exclusive?: boolean;
}
interface Range {
  start: Point;
  end: Point;
}

interface Match {
  /** 一处命中可能跨行(折行处),每行一段。 */
  segments: { row: number; from: number; to: number }[];
}

/**
 * 在若干行里找查询串。不分大小写;连续空白当一个空格,行与行之间也当一个空格,
 * 所以被折行拆开的词组照样找得到。
 */
export function findMatches(lines: readonly string[], query: string): Match[] {
  const wanted = query.replace(/\s+/gu, " ").trim();
  if (!wanted) return [];
  let text = "";
  const origin: ({ row: number; from: number; to: number } | undefined)[] = [];
  let gap = false;
  lines.forEach((raw, row) => {
    let column = 0;
    for (const segment of graphemesOf(stripTerminalSequences(raw))) {
      const width = visibleWidth(segment);
      if (/^\s+$/u.test(segment)) gap = text.length > 0;
      else {
        if (gap) {
          text += " ";
          origin.push(undefined);
          gap = false;
        }
        text += segment;
        for (let n = 0; n < segment.length; n++)
          origin.push({ row, from: column, to: column + width });
      }
      column += width;
    }
    gap = text.length > 0;
  });
  const matches: Match[] = [];
  const pattern = new RegExp(wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  for (const found of text.matchAll(pattern)) {
    const segments: Match["segments"] = [];
    for (let at = found.index; at < found.index + found[0].length; at++) {
      const span = origin[at];
      if (!span) continue;
      const last = segments[segments.length - 1];
      if (last && last.row === span.row && span.from <= last.to)
        last.to = Math.max(last.to, span.to);
      else segments.push({ ...span });
    }
    if (segments.length) matches.push({ segments });
  }
  return matches;
}
const matchKey = (match: Match | undefined): string | undefined => {
  const first = match?.segments[0];
  const last = match?.segments[match.segments.length - 1];
  return first && last ? `${first.row}:${first.from}:${last.row}:${last.to}` : undefined;
};

/** 搜索框:一行标题带命中计数,一行输入。 */
class SearchBox implements Component, Focusable {
  private readonly input = new Input();
  private index = -1;
  private count = 0;

  constructor(private readonly onQuery: (query: string) => void) {}

  get focused(): boolean {
    return this.input.focused;
  }
  set focused(value: boolean) {
    this.input.focused = value;
  }
  setResult(index: number, count: number): void {
    this.index = index;
    this.count = count;
  }
  handleInput(data: string): void {
    const before = this.input.getValue();
    this.input.handleInput(data);
    if (this.input.getValue() !== before) this.onQuery(this.input.getValue());
  }
  invalidate(): void {}
  render(width: number): string[] {
    const label = " Find transcript";
    const status = !this.input.getValue()
      ? ""
      : this.count === 0
        ? "No matches "
        : `${this.index + 1}/${this.count} `;
    const gap = " ".repeat(Math.max(1, width - label.length - status.length));
    const title = truncateToWidth(`${label}${gap}${status}`, width, "");
    return [
      `${INVERSE}${title}${" ".repeat(Math.max(0, width - visibleWidth(title)))}${ESC}[27m`,
      ...this.input.render(Math.max(1, width)),
    ];
  }
}

interface Search {
  box: SearchBox;
  overlay: OverlayHandle;
  query: string;
  matches: Match[];
  selected: number;
  selectedKey: string | undefined;
  /** 查询变了之后从哪一行往后找第一处。 */
  anchorRow: number;
  /** 下一帧怎么选:按新查询、下一处、上一处,或保持不动。 */
  pending: "query" | "next" | "previous" | "keep";
}

/** 一个叠层这一帧盖住的矩形,和它自己带的图片。 */
interface Layer {
  top: number;
  bottom: number;
  left: number;
  right: number;
  images: Placement[];
}

/** 图片被上面的叠层盖住的行不摆:只留没被盖住的第一段;全被盖住返回 undefined。 */
function uncovered(each: Placement, above: readonly Layer[]): Placement | undefined {
  if (above.length === 0) return each;
  const free = (row: number) =>
    !above.some(
      (layer) =>
        row >= layer.top &&
        row < layer.bottom &&
        each.col < layer.right &&
        each.col + each.mark.columns > layer.left,
    );
  let from = 0;
  while (from < each.visible && !free(each.row + from)) from++;
  let to = from;
  while (to < each.visible && free(each.row + to)) to++;
  return to > from
    ? { ...each, row: each.row + from, hidden: each.hidden + from, visible: to - from }
    : undefined;
}

interface Placement {
  mark: ImageMark;
  row: number;
  col: number;
  hidden: number;
  visible: number;
}

/** 屏幕上的一行:格子;带着外来图片序列的行原样保存,整行比较、整行重写。 */
type Row = Cell[] | string;

export class TuiAltScreen extends TuiBase {
  readonly mode = "fullscreen";
  private layoutRoot: Component | undefined;
  /** 没设布局根时,全部子组件放进一个跟随末尾的滚动区。 */
  private readonly implicit: ScrollView;
  private active = false;
  private frameNow: Frame | undefined;
  private previous: Row[] = [];
  private previousWidth = 0;
  /** 上一帧每一行有内容的宽度。 */
  private widths: number[] = [];
  private cellCache = new Map<string, Cell[]>();
  private kitty = false;
  private placed = "";
  /** 已经传给终端的图片,按最近使用排序。 */
  private readonly transmitted = new Set<number>();

  private anchor: Point | undefined;
  private focus: Point | undefined;
  private granularity: "character" | "word" | "line" = "character";
  private initial: Range | undefined;
  private pressing = false;
  private dragged = false;
  private pressedUrl: string | undefined;
  private lastClick: { at: number; count: number; key: string } | undefined;
  private pointer: { x: number; y: number } | undefined;
  private pressedAt = { x: 0, y: 0 };
  private autoScroll: NodeJS.Timeout | undefined;
  private autoDirection = 0;

  private search: Search | undefined;
  /** 主输入框里有没有文字;由应用给出。 */
  hasDraft: () => boolean = () => false;
  private flashes: { text: string; timer: NodeJS.Timeout }[] = [];

  private readonly wheelLines: number;
  private readonly mouse: boolean;
  private readonly matchStyle: string;
  private readonly currentMatchStyle: string;

  constructor(
    terminal: Terminal,
    showHardwareCursor = false,
    private readonly options: FullscreenOptions = {},
  ) {
    super(terminal, showHardwareCursor);
    this.implicit = new ScrollView(
      { render: (width) => super.render(width), invalidate: () => super.invalidate() },
      { follow: "end", primary: true },
    );
    this.wheelLines = Math.max(1, Math.floor(options.wheelScrollLines ?? 1));
    this.mouse = options.mouse ?? true;
    this.matchStyle = stylePrefix(options.searchMatchStyle ?? ((text) => `${ESC}[4m${text}`));
    this.currentMatchStyle = stylePrefix(
      options.searchCurrentMatchStyle ?? ((text) => `${ESC}[1;7m${text}`),
    );
    this.addInputListener((data) => this.viewportInput(data));
  }

  // ---------- 对外 ----------

  /** 用一个布局根(通常是 VStack)代替"全部子组件放进一个滚动区"。 */
  setLayoutRoot(component: Component | undefined): void {
    if (this.layoutRoot === component) return;
    this.layoutRoot = component;
    this.frameNow = undefined;
    this.requestRender();
  }
  override render(width: number): string[] {
    return this.layoutRoot?.render(width) ?? super.render(width);
  }
  protected override roots(): readonly Component[] {
    return this.layoutRoot ? [this.layoutRoot] : this.children;
  }
  private get primary(): ScrollView {
    return this.frameNow?.primary?.view ?? this.implicit;
  }
  scrollBy(lines: number): void {
    this.primary.scrollBy(lines);
    this.requestRender();
  }
  /** 屏幕角上闪一下的提示,到时自己消失。 */
  flash(text: string): void {
    const entry = {
      text,
      timer: setTimeout(() => {
        this.flashes = this.flashes.filter((each) => each !== entry);
        this.requestRender();
      }, 1000),
    };
    entry.timer.unref();
    this.flashes.push(entry);
    this.requestRender();
  }

  // ---------- 生命周期 ----------

  protected override beforeStart(): void {
    this.resetPointer();
    this.active = true;
    this.kitty = getCapabilities().images === "kitty";
    this.transmitted.clear();
    this.forget();
    const env = process.env;
    const term = env.TERM?.toLowerCase() ?? "";
    const multiplexed =
      env.TMUX !== undefined ||
      env.ZELLIJ !== undefined ||
      env.STY !== undefined ||
      term.startsWith("tmux") ||
      term.startsWith("screen");
    this.terminal.write(
      `${ALT_ON}${WRAP_OFF}${this.mouse ? (multiplexed ? MOUSE_DRAG : MOUSE_ALL) : ""}${ESC}[2J${ESC}[H${ESC}[?25l`,
    );
  }
  protected override beforeStop(): void {
    this.closeSearch();
    this.resetPointer();
    for (const flash of this.flashes) clearTimeout(flash.timer);
    this.flashes = [];
    if (!this.active) return;
    this.terminal.write(
      `${SYNC_BEGIN}${this.kitty ? kittyDeleteAllImages() : ""}${this.mouse ? MOUSE_OFF : ""}${WRAP_ON}${SYNC_END}`,
    );
    this.transmitted.clear();
  }
  protected override afterStop(options: { preserveScreen?: boolean }): void {
    if (!this.active) return;
    this.active = false;
    if (options.preserveScreen) {
      this.terminal.write(`${SYNC_BEGIN}${ALT_OFF}${ESC}[?25h${SYNC_END}`);
      return;
    }
    // 退出后把整篇内容留在终端的回滚里,关掉程序还能往上翻。
    const width = Math.max(1, this.terminal.columns);
    let out = `${SYNC_BEGIN}${ALT_OFF}${WRAP_OFF}`;
    let lines: string[];
    try {
      lines = this.render(width);
    } catch (error) {
      // 抄不成只说原因:退出和换会话都要走完,终端也要收回。
      const reason = error instanceof Error ? error.message : String(error);
      lines = [`The conversation could not be copied here: ${reason}`];
    }
    lines.forEach((line, row) => {
      const text = isImageLine(line) ? "" : cellsToLine(lineToCells(line.replace(ZONE, ""), width));
      out += `${row > 0 ? "\r\n" : ""}\r${ESC}[2K${text}`;
    });
    this.terminal.write(`${out}${ESC}[0m${WRAP_ON}\r\n${ESC}[?25h${SYNC_END}`);
  }
  /** 上一帧末尾的光标序列。 */
  private cursorTail = "";
  protected override forget(): void {
    this.previous = [];
    this.previousWidth = 0;
    this.frameNow = undefined;
    this.placed = "";
    this.cursorTail = "";
  }
  private resetPointer(): void {
    this.stopAutoScroll();
    this.pressing = false;
    this.dragged = false;
    this.pressedUrl = undefined;
    this.lastClick = undefined;
    this.anchor = undefined;
    this.focus = undefined;
    this.granularity = "character";
    this.initial = undefined;
  }

  // ---------- 输入:滚动、鼠标、搜索 ----------

  private viewportInput(data: string): InputListenerResult {
    if (data === FOCUS_OUT) {
      // 窗口失焦时松开事件收不到:放弃正在进行的拖选。
      const selecting = this.pressing;
      const hadRange = selecting && this.selection() !== undefined;
      this.stopAutoScroll();
      this.pressing = false;
      this.dragged = false;
      this.pressedUrl = undefined;
      this.lastClick = undefined;
      if (selecting) {
        this.anchor = undefined;
        this.focus = undefined;
        this.granularity = "character";
        this.initial = undefined;
        if (hadRange) this.requestRender();
      }
      return { consume: true };
    }
    if (data === FOCUS_IN) return { consume: true };
    // 有别的叠层拿着焦点时,滚动键归它。
    const deferred = this.overlayFocused() && !this.search?.overlay.isFocused();
    const mouse = SGR_MOUSE.exec(data);
    if (mouse) {
      const button = Number(mouse[1]);
      const x = Number(mouse[2]) - 1;
      const y = Number(mouse[3]) - 1;
      if (button & 64) {
        const direction = button & 3;
        // 移动位:有的终端转过滚轮后,移动鼠标也带着滚轮位上报,不是又转了一格。
        if (direction > 1 || button & 32) return { consume: true };
        if (deferred) return undefined;
        this.wheel(direction === 0 ? -1 : 1, y);
      } else this.press({ button, x, y, release: mouse[4] === "m" });
      return { consume: true };
    }
    if (data.length === 6 && data.startsWith(`${ESC}[M`)) return { consume: true };
    const keys = getKeybindings();
    const released = isKeyRelease(data);
    const on = (action: Keybinding, run: () => void): boolean => {
      if (!keys.matches(data, action)) return false;
      if (!released) run();
      return true;
    };
    if (on("tui.altScreen.search", () => this.openSearch())) return { consume: true };
    if (this.search?.overlay.isFocused()) {
      if (
        on("tui.altScreen.searchNext", () => this.stepSearch("next")) ||
        on("tui.altScreen.searchPrevious", () => this.stepSearch("previous")) ||
        on("tui.altScreen.searchClose", () => this.closeSearch())
      )
        return { consume: true };
    }
    if (deferred) return undefined;
    // 编辑键优先:输入框里有文字时,行首行尾键归它。用户自己给滚动动作写的键不让。
    const editing = (scroll: Keybinding, edit: Keybinding) =>
      !keys.isCustomized(scroll) && keys.matches(data, scroll) && keys.matches(data, edit);
    if (
      !this.overlayFocused() &&
      (editing("tui.altScreen.top", "tui.editor.cursorLineStart") ||
        editing("tui.altScreen.bottom", "tui.editor.cursorLineEnd")) &&
      this.hasDraft()
    )
      return undefined;
    const page = () => Math.max(1, this.primary.viewportHeight - PAGE_OVERLAP);
    const half = () => Math.max(1, Math.floor(this.primary.viewportHeight / 2));
    const handled =
      on("tui.altScreen.pageUp", () => this.scrollBy(-page())) ||
      on("tui.altScreen.pageDown", () => this.scrollBy(page())) ||
      on("tui.altScreen.halfPageUp", () => this.scrollBy(-half())) ||
      on("tui.altScreen.halfPageDown", () => this.scrollBy(half())) ||
      on("tui.altScreen.lineUp", () => this.scrollBy(-1)) ||
      on("tui.altScreen.lineDown", () => this.scrollBy(1)) ||
      on("tui.altScreen.previousPrompt", () => this.jumpPrompt(-1)) ||
      on("tui.altScreen.nextPrompt", () => this.jumpPrompt(1)) ||
      on("tui.altScreen.top", () => {
        this.primary.scrollToStart();
        this.requestRender();
      }) ||
      on("tui.altScreen.bottom", () => {
        this.primary.scrollToEnd();
        this.requestRender();
      });
    return handled ? { consume: true } : undefined;
  }

  private regionAt(y: number): ScrollRegion | undefined {
    return this.frameNow?.regions.find(
      (region) => y >= region.top && y < region.top + region.height,
    );
  }
  private regionOf(view: ScrollView | undefined): ScrollRegion | undefined {
    return view ? this.frameNow?.regions.find((region) => region.view === view) : undefined;
  }
  /** 滚轮先滚指针下面的滚动区;它到头了而且允许外传,剩下的给主滚动区。 */
  private wheel(direction: number, y: number): void {
    let left = direction * this.wheelLines;
    const under = this.regionAt(y)?.view;
    if (under) {
      left = under.scrollBy(left);
      if (under.overscroll === "contain") left = 0;
    }
    if (left !== 0 && under !== this.primary) this.primary.scrollBy(left);
    this.requestRender();
  }
  private jumpPrompt(direction: -1 | 1): void {
    const region = this.frameNow?.primary;
    if (!region) return;
    for (
      let row = region.view.scrollTop + direction;
      row >= 0 && row < region.lines.length;
      row += direction
    ) {
      if (!PROMPT.test(region.lines.at(row) ?? "")) continue;
      region.view.scrollTo(row);
      this.requestRender();
      return;
    }
  }

  // ---------- 选择 ----------

  /** 屏幕坐标换成选择点。给了 view 就夹在它的可见范围里(拖出边界时仍然选它的内容)。 */
  private pointAt(x: number, y: number, view: ScrollView | undefined): Point {
    const region = this.regionOf(view);
    const col = Math.max(0, Math.min(this.terminal.columns - 1, x));
    if (!region || region.height <= 0)
      return { row: Math.max(0, Math.min(this.terminal.rows - 1, y)), col };
    const inside = Math.max(region.top, Math.min(region.top + region.height - 1, y));
    const last = Math.max(0, region.lines.length - 1);
    return {
      row: Math.min(last, region.view.scrollTop + inside - region.top),
      col,
      view: region.view,
    };
  }
  /** 选择点所在那一行的格子。 */
  private cellsAt(point: Point): Cell[] {
    const region = this.regionOf(point.view);
    if (region) return this.cells((region.lines.at(point.row) ?? "").replace(ZONE, ""));
    const row = this.previous[point.row];
    return Array.isArray(row) ? row : [];
  }
  private wordAt(point: Point): Range | undefined {
    const text = this.cellsAt(point)
      .map((cell) => cell.text)
      .join("");
    const parts: { from: number; to: number; pick: boolean; joiner: boolean }[] = [];
    let at = 0;
    for (const part of words.segment(text)) {
      const to = at + visibleWidth(part.segment);
      // 路径和带连字符的名字当成一个词。
      const joiner = part.segment === "/" || part.segment === "-";
      parts.push({ from: at, to, pick: part.isWordLike === true || joiner, joiner });
      at = to;
    }
    const hit = parts.findIndex((part) => point.col >= part.from && point.col < part.to);
    if (hit < 0) return undefined;
    const joins = (a: (typeof parts)[number], b: (typeof parts)[number]) =>
      a.pick && b.pick && (a.joiner || b.joiner);
    let first = hit;
    let last = hit;
    while (
      first > 0 &&
      joins(parts[first - 1] as (typeof parts)[number], parts[first] as (typeof parts)[number])
    )
      first--;
    while (
      last < parts.length - 1 &&
      joins(parts[last] as (typeof parts)[number], parts[last + 1] as (typeof parts)[number])
    )
      last++;
    return {
      start: { ...point, col: (parts[first] as (typeof parts)[number]).from },
      end: { ...point, col: (parts[last] as (typeof parts)[number]).to, exclusive: true },
    };
  }
  /** 选择点所在那一行有内容的宽度。行尾之外的空白不属于任何一行,选不中。 */
  private widthAt(point: Point): number {
    const region = this.regionOf(point.view);
    if (region) return visibleWidth((region.lines.at(point.row) ?? "").replace(ZONE, ""));
    return this.widths[point.row] ?? 0;
  }
  private lineAt(point: Point): Range {
    return {
      start: { ...point, col: 0 },
      end: { ...point, col: this.widthAt(point), exclusive: true },
    };
  }
  /** 拖动时更新另一端。双击、三击之后按词、按行扩展,起点那个词或那一行始终在选区里。 */
  private extend(point: Point): void {
    if (this.granularity === "character" || !this.initial) {
      this.focus = point;
      return;
    }
    const range = this.granularity === "word" ? this.wordAt(point) : this.lineAt(point);
    if (!range) return;
    const first = this.initial.start;
    const before =
      range.start.row < first.row || (range.start.row === first.row && range.start.col < first.col);
    this.anchor = before ? this.initial.end : this.initial.start;
    this.focus = before ? range.start : range.end;
  }
  private selection(): Range | undefined {
    const { anchor, focus } = this;
    if (!anchor || !focus || anchor.view !== focus.view) return undefined;
    if (anchor.row === focus.row && anchor.col === focus.col) return undefined;
    const forward = anchor.row < focus.row || (anchor.row === focus.row && anchor.col < focus.col);
    return forward ? { start: anchor, end: focus } : { start: focus, end: anchor };
  }
  /** 选区在某一行上覆盖的列范围,对齐到完整的字。 */
  private columns(
    cells: readonly Cell[],
    row: number,
    range: Range,
    width: number,
  ): [number, number] {
    const limit = Math.min(width, cells.length);
    let from = 0;
    let to = limit;
    if (row === range.start.row) {
      from = Math.min(range.start.col, limit);
      while (from > 0 && cells[from]?.text === "") from--;
    }
    if (row === range.end.row) {
      to = Math.min(range.end.exclusive ? range.end.col : range.end.col + 1, limit);
      while (to < limit && cells[to]?.text === "") to++;
    }
    return [from, to];
  }
  private selectionText(): string | undefined {
    const range = this.selection();
    if (!range) return undefined;
    const lines: string[] = [];
    for (let row = range.start.row; row <= range.end.row; row++) {
      const point = { ...range.start, row };
      const cells = this.cellsAt(point);
      const [from, to] = this.columns(cells, row, range, this.widthAt(point));
      // 滚动区里的内容从源文本取,制表符这样的字符原样复制;其余从屏幕上的格子取。
      const source = this.regionOf(point.view)?.lines.at(row);
      const text =
        source === undefined
          ? cells
              .slice(from, to)
              .map((cell) => cell.text)
              .join("")
          : stripTerminalSequences(sliceByColumn(source.replace(ZONE, ""), from, to - from, true));
      lines.push(text.trimEnd());
    }
    return lines.join("\n") || undefined;
  }
  /** 把当前选区写进剪贴板。 */
  async copyActiveSelectionToClipboard(): Promise<boolean> {
    const text = this.selectionText();
    if (!text) return false;
    let ok = true;
    if (this.options.copySelection) ok = await this.options.copySelection(text);
    else this.terminal.write(`${ESC}]52;c;${Buffer.from(text).toString("base64")}\x07`);
    this.flash(ok ? "Copied!" : "Copy failed");
    return ok;
  }

  private stopAutoScroll(): void {
    clearInterval(this.autoScroll);
    this.autoScroll = undefined;
    this.autoDirection = 0;
    this.pointer = undefined;
  }
  /** 拖到滚动区的上下边缘时持续滚动,选区跟着延伸。 */
  private dragAt(x: number, y: number): void {
    const region = this.regionOf(this.anchor?.view);
    if (!region || region.height <= 0) {
      this.stopAutoScroll();
      return;
    }
    this.pointer = { x, y };
    this.autoDirection = y <= region.top ? -1 : y >= region.top + region.height - 1 ? 1 : 0;
    if (this.autoDirection === 0) {
      this.stopAutoScroll();
      return;
    }
    this.autoScroll ??= setInterval(() => {
      const view = this.anchor?.view;
      const pointer = this.pointer;
      if (!view || !pointer || view.scrollBy(this.autoDirection) === this.autoDirection) {
        this.stopAutoScroll();
        return;
      }
      this.extend(this.pointAt(pointer.x, pointer.y, view));
      this.requestRender();
    }, 50);
    this.autoScroll.unref();
  }

  /** 单击交给按下时那一行的组件。有叠层时不交:点的可能是叠层盖住的内容。 */
  private clickOn(at: Point): boolean {
    if (this.hasOverlay()) return false;
    const region = this.regionOf(at.view);
    const source = region
      ? { component: region.view.child, index: at.row, lines: region.lines }
      : this.frameNow?.sources[at.row];
    if (!source) return false;
    const { component, index, lines } = source;
    const width = this.terminal.columns;
    if (!clickAt(component, index, at.col, width)) return false;
    // 跟随末尾时内容变长会把点的那一行顶走:停在原处,让展开的内容出现在它下面。
    if (region && new Rows(component, width).length > lines.length)
      region.view.scrollTo(region.view.scrollTop, { disableFollow: true });
    return true;
  }
  private press(event: { button: number; x: number; y: number; release: boolean }): void {
    const button = event.button & 3;
    // 只管左键;松开事件在一些终端里报成按钮 3。
    if (button !== 0 && !(event.release && button === 3)) return;
    if (event.release) {
      if (!this.pressing) return;
      this.pressing = false;
      this.stopAutoScroll();
      const anchor = this.anchor;
      if (!anchor) return;
      // 鼠标没动就是单击:按下之后内容可能又滚了几行,不能按松开时那里的内容算成拖选。
      const clicked = !this.dragged && event.x === this.pressedAt.x && event.y === this.pressedAt.y;
      if (!clicked) this.extend(this.pointAt(event.x, event.y, anchor.view));
      const url = clicked ? this.pressedUrl : undefined;
      this.pressedUrl = undefined;
      if (url && this.options.openUrl) {
        this.anchor = undefined;
        this.focus = undefined;
        try {
          this.options.openUrl(url);
        } catch {
          // 打不开链接不影响界面。
        }
      } else if (clicked && this.granularity === "character" && this.clickOn(anchor)) {
        this.anchor = undefined;
        this.focus = undefined;
      } else if (this.options.copyOnSelect ?? true) void this.copyActiveSelectionToClipboard();
      this.requestRender();
      return;
    }
    if (event.button & 32) {
      if (!this.pressing || !this.anchor) return;
      // 有的终端在同一格里也报移动:还没拖开就不算拖,单击与连击照旧。
      if (!this.dragged && event.x === this.pressedAt.x && event.y === this.pressedAt.y) return;
      this.dragged = true;
      this.lastClick = undefined;
      this.pressedUrl = undefined;
      this.extend(this.pointAt(event.x, event.y, this.anchor.view));
      this.dragAt(event.x, event.y);
      this.requestRender();
      return;
    }
    this.stopAutoScroll();
    this.pressing = true;
    this.pressedAt = { x: event.x, y: event.y };
    const point = this.pointAt(
      event.x,
      event.y,
      this.hasOverlay() ? undefined : this.regionAt(event.y)?.view,
    );
    const word = this.wordAt(point);
    // 同一个词上半秒内连点:第二下选词,第三下选整行。
    const key = word ? `${point.row}:${word.start.col}:${word.end.col}` : "";
    const again =
      word &&
      this.lastClick &&
      Date.now() - this.lastClick.at <= DOUBLE_CLICK_MS &&
      this.lastClick.key === key;
    const count = again ? ((this.lastClick?.count ?? 0) % 3) + 1 : 1;
    this.lastClick = word ? { at: Date.now(), count, key } : undefined;
    const range = count === 2 ? word : count === 3 ? this.lineAt(point) : undefined;
    this.granularity = range ? (count === 2 ? "word" : "line") : "character";
    this.initial = range;
    this.anchor = range?.start ?? point;
    this.focus = range?.end ?? point;
    this.dragged = false;
    const row = this.previous[Math.max(0, Math.min(this.terminal.rows - 1, event.y))];
    this.pressedUrl = range || !Array.isArray(row) ? undefined : cellLink(row[point.col]);
    this.requestRender();
  }

  // ---------- 搜索 ----------

  /** 打开对话搜索;已经开着就把焦点给它。缺省键在不传组合键的终端里按不出,命令面板也从这里开。 */
  openSearch(): void {
    if (this.search) {
      this.search.overlay.focus();
      return;
    }
    const box = new SearchBox((query) => {
      const search = this.search;
      if (!search || query === search.query) return;
      // 从当前命中处(没有就从视口顶)往后找新查询的第一处。
      search.anchorRow =
        search.matches[search.selected]?.segments[0]?.row ?? this.primary.scrollTop;
      search.query = query;
      search.pending = "query";
      this.requestRender();
    });
    const overlay = this.showOverlay(box, {
      anchor: "top-right",
      width: "40%",
      // 放得下标题与 "No matches"。
      minWidth: 28,
      margin: 1,
    });
    this.search = {
      box,
      overlay,
      query: "",
      matches: [],
      selected: -1,
      selectedKey: undefined,
      anchorRow: this.primary.scrollTop,
      pending: "query",
    };
  }
  /** 搜索框拿着焦点时关掉它;返回是否关了。 */
  dismissSearch(): boolean {
    if (!this.search?.overlay.isFocused()) return false;
    this.closeSearch();
    return true;
  }
  private closeSearch(): void {
    const search = this.search;
    if (!search) return;
    this.search = undefined;
    search.overlay.hide();
    this.requestRender();
  }
  private stepSearch(direction: "next" | "previous"): void {
    if (!this.search?.query) return;
    this.search.pending = direction;
    this.requestRender();
  }
  /** 按这一帧的内容重新找命中。为了露出选中的那处而滚动了视口时返回真,调用者要重新排版。 */
  private refreshSearch(frame: Frame): boolean {
    const search = this.search;
    const region = frame.primary;
    if (!search) return false;
    const matches = region ? findMatches(region.lines.all(), search.query) : [];
    const count = matches.length;
    const pending = search.pending;
    const kept = search.selectedKey
      ? matches.findIndex((match) => matchKey(match) === search.selectedKey)
      : -1;
    const base = kept >= 0 ? kept : Math.min(search.selected, count - 1);
    let selected = -1;
    if (count > 0) {
      if (pending === "query")
        selected = Math.max(
          0,
          matches.findIndex((match) => (match.segments[0]?.row ?? 0) >= search.anchorRow),
        );
      else if (pending === "next") selected = base < 0 ? 0 : (base + 1) % count;
      else if (pending === "previous") selected = base < 0 ? count - 1 : (base - 1 + count) % count;
      else selected = kept >= 0 ? kept : Math.min(Math.max(0, search.selected), count - 1);
    }
    search.matches = matches;
    search.selected = selected;
    search.selectedKey = matchKey(matches[selected]);
    search.pending = "keep";
    search.box.setResult(selected, count);
    const first = matches[selected]?.segments[0];
    const last = matches[selected]?.segments.at(-1);
    if (pending === "keep" || !region || !first || !last || region.view.viewportHeight <= 0)
      return false;
    const view = region.view;
    const before = view.scrollTop;
    // 选中的那处不在视口里:滚到它位于视口上三分之一处。
    const outside = first.row < before || last.row > before + view.viewportHeight - 1;
    view.scrollTo(outside ? first.row - Math.floor(view.viewportHeight / 3) : before, {
      disableFollow: true,
    });
    return view.scrollTop !== before;
  }

  // ---------- 画一帧 ----------

  private cells(line: string): Cell[] {
    let cells = this.cellCache.get(line);
    if (!cells) {
      cells = lineToCells(line, this.terminal.columns);
      this.cellCache.set(line, cells);
    }
    return cells;
  }

  /** 这一帧里每张图片摆在哪、露出几行。图片的记号行可能已经滚出视口上沿,只露出下半截。 */
  private placements(frame: Frame): Placement[] {
    const out: Placement[] = [];
    const seen = new Set<object>();
    frame.sources.forEach((source, row) => {
      if (!source) return;
      const add = (index: number) => {
        const line = source.lines.at(index);
        const mark = line === undefined ? undefined : imageMark(line);
        if (!mark) return;
        const hidden = source.index - index;
        const visible = Math.min(mark.rows - hidden, source.bottom - row);
        if (visible > 0) out.push({ mark, row, col: visibleWidth(mark.before), hidden, visible });
      };
      add(source.index);
      if (seen.has(source.lines)) return;
      seen.add(source.lines);
      // 这组行露出来的第一行:往上找被裁掉了记号行的图片(它下面是预留的空行)。
      for (let index = source.index - 1; index >= 0; index--) {
        const line = source.lines.at(index) ?? "";
        if (imageMark(line)) add(index);
        if (line !== "") break;
      }
    });
    return out;
  }

  protected override draw(): void {
    if (this.stopped || !this.active) return;
    const width = Math.max(1, this.terminal.columns);
    const height = Math.max(1, this.terminal.rows);
    const root = this.layoutRoot ?? this.implicit;
    let frame = layoutFrame(root, width, height);
    if (this.refreshSearch(frame)) frame = layoutFrame(root, width, height);
    for (const region of frame.regions) region.view.changed = () => this.requestRender();
    if (width !== this.previousWidth) this.cellCache.clear();

    const lines = frame.rows.map((line) => line.replace(ZONE, ""));
    let cursor = this.takeCursor(lines, height);
    const widths = lines.map((line) =>
      isImageLine(line) ? 0 : Math.min(width, visibleWidth(line)),
    );
    const nextCache = new Map<string, Cell[]>();
    const screen: Row[] = lines.map((line) => {
      if (isImageLine(line) && !imageMark(line)) return line;
      const cells = this.cells(line);
      nextCache.set(line, cells);
      return cells;
    });
    // 要改某一行的格子时先复制:缓存里那份是多帧共用的。
    const own = new Set<number>();
    const editable = (row: number): Cell[] | undefined => {
      const current = screen[row];
      if (!Array.isArray(current)) return undefined;
      if (own.has(row)) return current;
      own.add(row);
      const copy = [...current];
      screen[row] = copy;
      return copy;
    };
    const mark = (row: number, from: number, to: number, style: string) => {
      const cells = editable(row);
      if (!cells) return;
      for (let col = Math.max(0, from); col < Math.min(to, cells.length); col++)
        cells[col] = restyle(cells[col] as Cell, style);
    };

    const search = this.search;
    const primary = frame.primary;
    if (search && primary)
      search.matches.forEach((match, index) => {
        for (const segment of match.segments) {
          const row = primary.top + segment.row - primary.view.scrollTop;
          if (row < primary.top || row >= primary.top + primary.height) continue;
          mark(
            row,
            segment.from,
            segment.to,
            index === search.selected ? this.currentMatchStyle : this.matchStyle,
          );
        }
      });

    const layers: Layer[] = [];
    for (const overlay of this.placeOverlays(width, height)) {
      const layer: Layer = {
        top: overlay.row,
        bottom: overlay.row + overlay.lines.length,
        left: overlay.col,
        right: overlay.col + overlay.width,
        images: [],
      };
      layers.push(layer);
      overlay.lines.forEach((line, index) => {
        const row = overlay.row + index;
        if (row < 0 || row >= height) return;
        // 叠层里的图片记号:文字照常画(记号本身不占格),图片交给 write 摆。
        const image = this.kitty ? imageMark(line) : undefined;
        if (image)
          layer.images.push({
            mark: image,
            row,
            col: overlay.col + visibleWidth(image.before),
            hidden: image.hidden,
            visible: Math.min(image.visible, overlay.lines.length - index, height - row),
          });
        const holder = [line];
        const at = this.takeCursor(holder, 1);
        // 叠层盖住了下面的光标,或者它自己有光标。
        if (
          cursor?.row === row &&
          cursor.col >= overlay.col &&
          cursor.col < overlay.col + overlay.width
        )
          cursor = undefined;
        // 有不止一处光标记号时取最靠下的。
        if (at && (!cursor || row >= cursor.row)) cursor = { row, col: overlay.col + at.col };
        let cells = editable(row);
        if (!cells) {
          // 这一行原本是外来的图片序列:叠层盖上来时换成空行。
          cells = lineToCells("", width);
          screen[row] = cells;
          own.add(row);
        }
        paintCells(cells, overlay.col, lineToCells(holder[0] as string, overlay.width));
        widths[row] = Math.max(widths[row] ?? 0, Math.min(width, overlay.col + overlay.width));
      });
    }

    const range = this.selection();
    if (range) {
      const region = frame.regions.find((each) => each.view === range.start.view);
      // 复制的是这一帧的文字:选区滚出屏幕的部分也在这一帧画好,下一帧之前折起的步不影响它。
      region?.lines.hold(range.start.row, range.end.row);
      const offset = region ? region.top - region.view.scrollTop : 0;
      const top = region ? region.top : 0;
      const bottom = region ? region.top + region.height : height;
      for (
        let row = Math.max(top, range.start.row + offset);
        row < Math.min(bottom, range.end.row + offset + 1);
        row++
      ) {
        const cells = screen[row];
        if (!Array.isArray(cells)) continue;
        const [from, to] = this.columns(cells, row - offset, range, widths[row] ?? 0);
        mark(row, from, to, INVERSE);
      }
    }

    this.flashes.slice(-height).forEach((flash, row) => {
      const cells = editable(row);
      const text = truncateToWidth(` ${flash.text} `, width, "");
      const size = visibleWidth(text);
      if (cells && size > 0)
        paintCells(cells, width - size, lineToCells(`${INVERSE}${text}`, size));
    });

    this.write(frame, screen, width, height, cursor, layers);
    this.cellCache = nextCache;
    this.frameNow = frame;
    this.widths = widths;
  }

  private write(
    frame: Frame,
    screen: Row[],
    width: number,
    height: number,
    cursor: { row: number; col: number } | undefined,
    layers: readonly Layer[],
  ): void {
    const full = this.previous.length !== height || this.previousWidth !== width;
    // 从下到上:正文的图片被所有叠层裁,叠层的图片被它上面的叠层裁。
    const placements = this.kitty
      ? [this.placements(frame), ...layers.map((layer) => layer.images)].flatMap((group, index) =>
          group.flatMap((each) => uncovered(each, layers.slice(index)) ?? []),
        )
      : [];
    const placedKey = placements
      .map((each) => `${each.mark.id}:${each.row}:${each.col}:${each.hidden}:${each.visible}`)
      .join(",");
    const imagesChanged = placedKey !== this.placed;
    let out = SYNC_BEGIN;
    if (full) {
      this.redraws++;
      out += `${this.kitty ? kittyDeleteAllPlacements() : ""}${ESC}[2J`;
    } else if (imagesChanged) out += kittyDeleteAllPlacements();
    const rowsMode = this.options.redraw === "rows";
    const pen = new Pen();
    // 整屏重画前已经清过屏,所以和一屏空白比:空白的格子不用写。
    const blank = full ? lineToCells("", width) : undefined;
    screen.forEach((next, row) => {
      const before = blank ?? this.previous[row];
      if (next === before) return;
      const byCell =
        !rowsMode &&
        Array.isArray(next) &&
        !uncertainWidth(next) &&
        (before === undefined || (Array.isArray(before) && !uncertainWidth(before)));
      if (byCell && Array.isArray(next) && (before === undefined || Array.isArray(before))) {
        diffRow(pen, before, next, (column) => `${ESC}[${row + 1};${column + 1}H`);
        return;
      }
      const text = Array.isArray(next) ? cellsToLine(next) : next;
      const old =
        before === undefined ? undefined : Array.isArray(before) ? cellsToLine(before) : before;
      if (text === old) return;
      pen.reset();
      pen.out += `${ESC}[${row + 1};1H${ESC}[2K${text}`;
    });
    pen.reset();
    out += pen.out;
    if (this.kitty && (full || imagesChanged)) {
      for (const each of placements) {
        const known = this.transmitted.delete(each.mark.id);
        this.transmitted.add(each.mark.id);
        out += `${ESC}[${each.row + 1};${each.col + 1}H${(known ? kittyPlace : kittyTransmit)(each.mark, each.hidden, each.visible)}`;
      }
      // 不在屏幕上的图片留一些在终端里(滚回来不用重传),超出的删最久没用的。
      const visible = new Set(placements.map((each) => each.mark.id));
      let spare = [...this.transmitted].filter((id) => !visible.has(id)).length - OFFSCREEN_IMAGES;
      for (const id of this.transmitted) {
        if (spare <= 0) break;
        if (visible.has(id)) continue;
        out += kittyDeleteImage(id);
        this.transmitted.delete(id);
        spare--;
      }
    }
    const cursorTail = cursor
      ? `${ESC}[${cursor.row + 1};${Math.min(width - 1, cursor.col) + 1}H${this.showHardwareCursor ? `${ESC}[?25h` : `${ESC}[?25l`}`
      : `${ESC}[?25l`;
    // 画面与光标都没变的帧不写:动效收尾时每秒十几帧都是这种。
    if (out !== SYNC_BEGIN || cursorTail !== this.cursorTail)
      this.terminal.write(out + cursorTail + SYNC_END);
    this.cursorTail = cursorTail;
    this.previous = screen;
    this.previousWidth = width;
    this.placed = placedKey;
  }
}
