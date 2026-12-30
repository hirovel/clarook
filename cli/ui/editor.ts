// 多行编辑器:折行显示、按视觉行上下移动、撤销、剪切环、历史、大段粘贴折叠成占位、补全列表。
import type { AutocompleteItem, AutocompleteProvider, Completion } from "./autocomplete.js";
import { type Component, CURSOR_MARKER, type Focusable } from "./component.js";
import { isWhitespace, KillRing, wordBackward, wordForward } from "./editing.js";
import { getKeybindings, type Keybinding } from "./keybindings.js";
import { decodePrintableKey, matchesKey, PASTE_END, PASTE_START } from "./keys.js";
import { SelectList, type SelectListTheme } from "./select-list.js";
import { BEFORE_AT, CJK, graphemes, sliceByColumn, visibleWidth, words } from "./text.js";

export interface EditorTheme {
  borderColor: (text: string) => string;
  selectList: SelectListTheme;
}
export interface EditorOptions {
  paddingX?: number;
  autocompleteMaxVisible?: number;
}
/** 编辑器对外部的要求:能要求重画,能问终端有多少行。 */
export interface EditorHost {
  requestRender(): void;
  terminal: { rows: number };
}

/** 应用可以换掉的编辑器要实现的接口。 */
export interface EditorComponent extends Component {
  getText(): string;
  setText(text: string): void;
  handleInput(data: string): void;
  onSubmit?: (text: string) => void;
  onChange?: (text: string) => void;
  addToHistory?(text: string): void;
  insertTextAtCursor?(text: string): void;
  getExpandedText?(): string;
  setAutocompleteProvider?(provider: AutocompleteProvider): void;
  /** 清空草稿,一次撤销整份找回;撤到这一步时先调用 restored,由宿主放回编辑器不记的东西。 */
  clear?(restored?: () => void): void;
  borderColor?: (text: string) => string;
  setPaddingX?(padding: number): void;
  setAutocompleteMaxVisible?(maxVisible: number): void;
}

// 大段粘贴在文本里只占一个记号,提交时再展开。
const MARKERS = /\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]/g;
const MARKER = /^\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]$/;
const isMarker = (segment: string): boolean => segment.length >= 10 && MARKER.test(segment);
/** 每步撤销记着全部行的引用;不设上限的话,在长输入里打字会一直占内存。 */
const MAX_UNDO = 1000;
const KITTY_CONTROL = new RegExp(`${String.fromCharCode(27)}\\[(\\d+);5u`, "g");

type Part = Intl.SegmentData;

/** 按字素或按词切分,有效的粘贴记号整个算一段。 */
function parts(
  text: string,
  segmenter: Intl.Segmenter,
  valid: ReadonlyMap<number, string>,
): Part[] {
  const base = [...segmenter.segment(text)];
  if (valid.size === 0 || !text.includes("[paste #")) return base;
  const spans: { start: number; end: number }[] = [];
  for (const match of text.matchAll(MARKERS))
    if (valid.has(Number(match[1])))
      spans.push({ start: match.index, end: match.index + match[0].length });
  if (!spans.length) return base;
  const out: Part[] = [];
  let at = 0;
  for (const part of base) {
    while (at < spans.length && (spans[at] as { end: number }).end <= part.index) at++;
    const span = spans[at];
    if (!span || part.index < span.start || part.index >= span.end) out.push(part);
    else if (part.index === span.start)
      out.push({ segment: text.slice(span.start, span.end), index: span.start, input: text });
  }
  return out;
}

interface Chunk {
  text: string;
  start: number;
  end: number;
}

/**
 * 把一行折成不超过 maxWidth 的若干段。优先在空白之后、或中日韩文字的前后断开;
 * 没有合适的断点就在放不下的那个字之前断。空白留在行尾,不带到下一行行首。
 */
export function wrapLine(line: string, maxWidth: number, segments?: Part[]): Chunk[] {
  if (!line || maxWidth <= 0) return [{ text: "", start: 0, end: 0 }];
  if (visibleWidth(line) <= maxWidth) return [{ text: line, start: 0, end: line.length }];
  const list = segments ?? [...graphemes.segment(line)];
  const chunks: Chunk[] = [];
  const cut = (from: number, to: number) =>
    chunks.push({ text: line.slice(from, to), start: from, end: to });
  let width = 0;
  let start = 0;
  let breakAt = -1;
  let breakWidth = 0;
  list.forEach((part, i) => {
    const text = part.segment;
    const size = visibleWidth(text);
    const space = !isMarker(text) && isWhitespace(text);
    if (width + size > maxWidth) {
      if (breakAt >= 0 && width - breakWidth + size <= maxWidth) {
        cut(start, breakAt);
        start = breakAt;
        width -= breakWidth;
      } else if (start < part.index) {
        cut(start, part.index);
        start = part.index;
        width = 0;
      }
      breakAt = -1;
    }
    if (size > maxWidth && isMarker(text)) {
      // 粘贴记号比整行还宽:在它内部按字断开。单个字放不下时没法再断,自成一段。
      const inner = wrapLine(text, maxWidth);
      for (const piece of inner.slice(0, -1)) cut(part.index + piece.start, part.index + piece.end);
      const last = inner[inner.length - 1] as Chunk;
      start = part.index + last.start;
      width = visibleWidth(last.text);
      breakAt = -1;
      return;
    }
    width += size;
    const next = list[i + 1];
    if (!next) return;
    const nextSpace = !isMarker(next.segment) && isWhitespace(next.segment);
    const cjk = (value: string) => !isMarker(value) && CJK.test(value);
    if (space ? !nextSpace : !isWhitespace(next.segment) && (cjk(text) || cjk(next.segment))) {
      breakAt = next.index;
      breakWidth = width;
    }
  });
  cut(start, line.length);
  return chunks;
}

/** 一条视觉行:属于哪一逻辑行,从哪一列起,多长。 */
interface VisualLine {
  line: number;
  start: number;
  length: number;
}

interface State {
  lines: string[];
  line: number;
  col: number;
}
interface Snapshot {
  state: State;
  pastes: Map<number, string>;
  pasteCounter: number;
  restored?: () => void;
}

const AT_START = new RegExp(`${BEFORE_AT}@$`, "u");
const escapeClass = (value: string): string => value.replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
const clampCount = (
  value: number | undefined,
  fallback: number,
  low: number,
  high: number,
): number =>
  value !== undefined && Number.isFinite(value)
    ? Math.max(low, Math.min(high, Math.floor(value)))
    : fallback;

function scrollBorder(arrow: string, hidden: number, width: number): string {
  const label = `─── ${arrow} ${hidden} more `;
  const rest = width - visibleWidth(label);
  if (rest >= 0) return label + "─".repeat(rest);
  return width > 0 ? `${sliceByColumn(label, 0, width - 1, true)}…` : "";
}

export class Editor implements EditorComponent, Focusable {
  private state: State = { lines: [""], line: 0, col: 0 };
  focused = false;
  borderColor: (text: string) => string;
  onSubmit?: (text: string) => void;
  onChange?: (text: string) => void;
  /** 为真时 Enter 不提交(多行文本对话框自己决定何时取值)。 */
  disableSubmit = false;

  private paddingX: number;
  /** 上次渲染时正文的可用宽度:上下移动按它折行。 */
  private layoutWidth = 80;
  private scroll = 0;
  private wrapped = { width: 0, lines: new Map<string, Chunk[]>() };

  private provider: AutocompleteProvider | undefined;
  private triggers: string[] = ["@", "#"];
  private triggerPattern = /^$/;
  private debouncePattern = /^$/;
  private list: SelectList | undefined;
  private listMode: "regular" | "force" | undefined;
  private listPrefix = "";
  private maxVisible: number;
  private abort: AbortController | undefined;
  private debounce: NodeJS.Timeout | undefined;
  private queue: Promise<void> = Promise.resolve();
  private token = 0;

  private pastes = new Map<number, string>();
  private pasteCounter = 0;
  private pasteBuffer: string | undefined;

  /** 最近的在前。 */
  private readonly history: string[] = [];
  private historyIndex = -1;
  private draft: State | undefined;

  private readonly killRing = new KillRing();
  private lastAction: "type" | "kill" | "yank" | undefined;
  private jump: "forward" | "backward" | undefined;
  /** 连续上下移动时想停的屏幕列,从第一次移动时算起;较短的行与宽字符会让实际停的列更靠左。 */
  private goalCol: number | undefined;
  private readonly undoStack: Snapshot[] = [];

  constructor(
    private readonly host: EditorHost,
    private readonly theme: EditorTheme,
    options: EditorOptions = {},
  ) {
    this.borderColor = theme.borderColor;
    this.paddingX = clampCount(options.paddingX, 0, 0, Number.MAX_SAFE_INTEGER);
    this.maxVisible = clampCount(options.autocompleteMaxVisible, 5, 3, 20);
    this.setTriggers([]);
  }

  // ---------- 对外 ----------

  getPaddingX(): number {
    return this.paddingX;
  }
  setPaddingX(padding: number): void {
    const next = clampCount(padding, 0, 0, Number.MAX_SAFE_INTEGER);
    if (next === this.paddingX) return;
    this.paddingX = next;
    this.host.requestRender();
  }
  getAutocompleteMaxVisible(): number {
    return this.maxVisible;
  }
  setAutocompleteMaxVisible(maxVisible: number): void {
    const next = clampCount(maxVisible, 5, 3, 20);
    if (next === this.maxVisible) return;
    this.maxVisible = next;
    this.host.requestRender();
  }
  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.closeList();
    this.provider = provider;
    this.setTriggers(provider.triggerCharacters ?? []);
  }
  isShowingAutocomplete(): boolean {
    return this.listMode !== undefined;
  }
  addToHistory(text: string): void {
    const entry = text.trim();
    if (!entry || this.history[0] === entry) return;
    this.history.unshift(entry);
    if (this.history.length > 100) this.history.pop();
  }
  getText(): string {
    return this.state.lines.join("\n");
  }
  /** 粘贴记号展开成原文之后的文本。 */
  getExpandedText(): string {
    return this.expand(this.getText());
  }
  getLines(): string[] {
    return [...this.state.lines];
  }
  getCursor(): { line: number; col: number } {
    return { line: this.state.line, col: this.state.col };
  }
  setText(text: string): void {
    this.closeList();
    this.lastAction = undefined;
    this.leaveHistory();
    const next = normalize(text);
    if (this.getText() !== next) this.remember();
    this.pastes.clear();
    this.pasteCounter = 0;
    this.load(next, "end");
  }
  /** 文字已空时照样记一步:宿主可能只有附件要清。 */
  clear(restored?: () => void): void {
    this.closeList();
    this.lastAction = undefined;
    this.remember(restored);
    this.leaveHistory();
    this.pastes.clear();
    this.pasteCounter = 0;
    this.load("", "end");
  }
  insertTextAtCursor(text: string): void {
    if (!text) return;
    this.closeList();
    this.remember();
    this.lastAction = undefined;
    this.leaveHistory();
    this.insert(normalize(text));
  }
  invalidate(): void {}

  // ---------- 基本部件 ----------

  private get current(): string {
    return this.state.lines[this.state.line] ?? "";
  }
  private get before(): string {
    return this.current.slice(0, this.state.col);
  }
  private graphemesOf(text: string): Part[] {
    return parts(text, graphemes, this.pastes);
  }
  private readonly wordOptions = {
    segment: (text: string) => parts(text, words, this.pastes),
    isAtomic: isMarker,
  };
  private changed(): void {
    this.onChange?.(this.getText());
  }
  /** 改列并忘掉上下移动留下的列记忆。 */
  private setCol(col: number): void {
    this.state.col = col;
    this.goalCol = undefined;
  }
  private remember(restored?: () => void): void {
    this.undoStack.push({
      ...(restored && { restored }),
      state: { ...this.state, lines: [...this.state.lines] },
      pastes: new Map(this.pastes),
      pasteCounter: this.pasteCounter,
    });
    if (this.undoStack.length > MAX_UNDO) this.undoStack.shift();
  }
  private undo(): void {
    this.leaveHistory();
    const snapshot = this.undoStack.pop();
    if (!snapshot) return;
    this.state = snapshot.state;
    this.pastes = snapshot.pastes;
    this.pasteCounter = snapshot.pasteCounter;
    this.lastAction = undefined;
    this.setCol(this.state.col);
    // 先放回附件再通知:onChange 会把文字与图片一起存成草稿。
    snapshot.restored?.();
    this.changed();
  }
  private expand(text: string): string {
    let out = text;
    for (const [id, content] of this.pastes)
      out = out.replace(
        new RegExp(`\\[paste #${id}( (\\+\\d+ lines|\\d+ chars))?\\]`, "g"),
        () => content,
      );
    return out;
  }
  private load(text: string, cursor: "start" | "end"): void {
    this.state.lines = text.split("\n");
    this.state.line = cursor === "start" ? 0 : this.state.lines.length - 1;
    this.setCol(cursor === "start" ? 0 : this.current.length);
    this.scroll = 0;
    this.changed();
  }
  /** 在光标处插入(可以多行),光标落在插入内容之后。 */
  private insert(text: string): void {
    if (!text) return;
    const { lines, line, col } = this.state;
    const head = this.current.slice(0, col);
    const tail = this.current.slice(col);
    const added = text.split("\n");
    const last = added[added.length - 1] as string;
    lines.splice(line, 1, ...(head + text + tail).split("\n"));
    this.state.line = line + added.length - 1;
    this.setCol(added.length === 1 ? col + text.length : last.length);
    this.changed();
  }
  /** 把下一行接到 line 这一行末尾。 */
  private join(line: number): void {
    const { lines } = this.state;
    lines.splice(line, 2, (lines[line] ?? "") + (lines[line + 1] ?? ""));
  }
  /** 删掉当前行的 [from, to),光标落在 from。 */
  private cut(from: number, to: number): void {
    this.state.lines[this.state.line] = this.current.slice(0, from) + this.current.slice(to);
    this.setCol(from);
  }

  // ---------- 历史 ----------

  private leaveHistory(): void {
    this.historyIndex = -1;
    this.draft = undefined;
  }
  /** direction:-1 往更早,1 往更新。回到最新之后恢复原先写了一半的草稿。 */
  private browse(direction: -1 | 1): void {
    this.lastAction = undefined;
    const next = this.historyIndex - direction;
    if (!this.history.length || next < -1 || next >= this.history.length) return;
    if (this.historyIndex === -1) {
      this.remember();
      this.draft = { ...this.state, lines: [...this.state.lines] };
    }
    this.historyIndex = next;
    if (next >= 0) {
      this.load(this.history[next] ?? "", direction === -1 ? "start" : "end");
      return;
    }
    const draft = this.draft;
    this.draft = undefined;
    if (!draft) {
      this.load("", "end");
      return;
    }
    this.state = draft;
    this.goalCol = undefined;
    this.scroll = 0;
    this.changed();
  }

  // ---------- 视觉行与光标移动 ----------

  /** 全文的视觉行。折行只取决于这一行的文字与宽度,所以只重折改过的行;带粘贴记号的行还取决于记号是否有效,每次重折。 */
  private visualLines(): VisualLine[] {
    const width = this.layoutWidth;
    const known = this.wrapped.width === width ? this.wrapped.lines : undefined;
    // 每次只留下仍在文中的行,记录不会越积越多。
    const lines = new Map<string, Chunk[]>();
    const out: VisualLine[] = [];
    this.state.lines.forEach((text, line) => {
      let chunks = lines.get(text) ?? known?.get(text);
      if (!chunks || text.includes("[paste #"))
        chunks = wrapLine(text, width, visibleWidth(text) > width ? this.graphemesOf(text) : []);
      lines.set(text, chunks);
      for (const { start, end } of chunks) out.push({ line, start, length: end - start });
    });
    this.wrapped = { width, lines };
    return out;
  }
  private lastOfLine(lines: VisualLine[], index: number): boolean {
    return lines[index + 1]?.line !== lines[index]?.line;
  }
  private visualIndex(lines: VisualLine[], line: number, col: number): number {
    for (let i = 0; i < lines.length; i++) {
      const each = lines[i] as VisualLine;
      if (each.line !== line) continue;
      const offset = col - each.start;
      // 折行处的那一列属于下一段;只有逻辑行的最后一段包含行尾。
      if (
        offset >= 0 &&
        (offset < each.length || (offset === each.length && this.lastOfLine(lines, i)))
      )
        return i;
    }
    return lines.length - 1;
  }
  private currentVisual(lines: VisualLine[]): number {
    return this.visualIndex(lines, this.state.line, this.state.col);
  }

  private moveToVisual(lines: VisualLine[], from: number, to: number): void {
    const source = lines[from];
    if (!source || !lines[to] || from === to) return;
    this.goalCol ??= visibleWidth(this.current.slice(source.start, this.state.col));
    this.landOn(lines, from, to, this.goalCol);
  }
  /** 把光标放到第 to 个视觉行上第 goal 列处的字之前;那一行没有这么宽时放在行尾。 */
  private landOn(lines: VisualLine[], from: number, to: number, goal: number): void {
    const target = lines[to];
    if (!target) return;
    const text = this.state.lines[target.line] ?? "";
    const rowEnd = target.start + target.length;
    this.state.line = target.line;
    this.state.col = target.start;
    // 从这一行开头数到想停的列,停在它或它左边最近的字界。
    let used = 0;
    for (const { index, segment } of this.graphemesOf(text)) {
      const end = index + segment.length;
      if (end <= target.start) continue;
      used += visibleWidth(text.slice(Math.max(index, target.start), Math.min(end, rowEnd)));
      // 折行处的那一列属于下一段,所以不是最后一段时停在末字之前。
      const beyond = end > rowEnd || (end === rowEnd && !this.lastOfLine(lines, to));
      if (used <= goal && !beyond) {
        this.state.col = end;
        continue;
      }
      if (index < target.start) {
        // 一个粘贴记号折了好几行,落在它的后续行上:往下走时跳到记号之后的那一行,否则停在记号开头。
        let next = to + 1;
        while (lines[next]?.line === target.line && (lines[next] as VisualLine).start < end) next++;
        if (to > from && next < lines.length) this.landOn(lines, from, next, goal);
        else this.state.col = index;
      }
      return;
    }
  }

  /** 单击正文把光标移过去;上下两条线和候选列表不响应。 */
  click(row: number, col: number, width: number): boolean {
    this.render(width);
    const lines = this.visualLines();
    const index = this.scroll + row - 1;
    if (row < 1 || row > this.pageSize() || index >= lines.length) return false;
    this.lastAction = undefined;
    this.goalCol = undefined;
    this.landOn(lines, index, index, Math.max(0, col - this.margin(width)));
    if (this.listMode) this.refreshList();
    return true;
  }
  private vertical(delta: number): void {
    this.lastAction = undefined;
    const lines = this.visualLines();
    const from = this.currentVisual(lines);
    const to = from + delta;
    if (to >= 0 && to < lines.length) this.moveToVisual(lines, from, to);
    if (this.listMode) this.refreshList();
  }
  private horizontal(delta: -1 | 1): void {
    this.lastAction = undefined;
    const { lines, line, col } = this.state;
    if (delta > 0) {
      if (col < this.current.length)
        this.setCol(col + (this.graphemesOf(this.current.slice(col))[0]?.segment.length ?? 1));
      else if (line < lines.length - 1) {
        this.state.line++;
        this.setCol(0);
      } else this.setCol(col);
    } else if (col > 0) {
      const before = this.graphemesOf(this.before);
      this.setCol(col - (before[before.length - 1]?.segment.length ?? 1));
    } else if (line > 0) {
      this.state.line--;
      this.setCol(this.current.length);
    }
    if (this.listMode) this.refreshList();
  }
  private page(direction: -1 | 1): void {
    this.lastAction = undefined;
    const lines = this.visualLines();
    const from = this.currentVisual(lines);
    const to = Math.max(0, Math.min(lines.length - 1, from + direction * this.pageSize()));
    this.moveToVisual(lines, from, to);
  }
  private pageSize(): number {
    return Math.max(5, Math.floor(this.host.terminal.rows * 0.3));
  }
  private lineEdge(end: boolean): void {
    this.lastAction = undefined;
    this.setCol(end ? this.current.length : 0);
  }
  private wordMove(direction: -1 | 1): void {
    this.lastAction = undefined;
    const { lines, line, col } = this.state;
    if (direction < 0 ? col === 0 : col >= this.current.length) {
      // 在行首或行尾:跨到相邻的行。
      const next = line + direction;
      if (next < 0 || next >= lines.length) return;
      this.state.line = next;
      this.setCol(direction < 0 ? this.current.length : 0);
      return;
    }
    this.setCol((direction < 0 ? wordBackward : wordForward)(this.current, col, this.wordOptions));
  }
  private jumpTo(char: string, direction: "forward" | "backward"): void {
    this.lastAction = undefined;
    const forward = direction === "forward";
    const { lines, line, col } = this.state;
    for (let at = line; at >= 0 && at < lines.length; at += forward ? 1 : -1) {
      const text = lines[at] ?? "";
      const from = at !== line ? undefined : forward ? col + 1 : col - 1;
      const found = forward ? text.indexOf(char, from) : text.lastIndexOf(char, from);
      if (found === -1) continue;
      this.state.line = at;
      this.setCol(found);
      return;
    }
  }

  // ---------- 编辑 ----------

  private type(text: string): void {
    this.leaveHistory();
    // 连续打字合成一步撤销,遇到空白另起一步。
    if (isWhitespace(text) || this.lastAction !== "type") this.remember();
    this.lastAction = "type";
    this.state.lines[this.state.line] = this.before + text + this.current.slice(this.state.col);
    this.setCol(this.state.col + text.length);
    this.changed();
    if (this.listMode) {
      this.refreshList();
      return;
    }
    const before = this.before;
    if (text === "/" && this.atMessageStart()) this.request(false, false);
    else if (this.triggers.includes(text)) {
      // 触发字符要在行首或空白之后才算;@ 见 BEFORE_AT。
      if (text === "@" ? AT_START.test(before) : /(?:^|[ \t]).$/.test(before))
        this.request(false, false);
    } else if (/[a-zA-Z0-9.\-_]/.test(text)) this.requestIfInContext();
  }
  private requestIfInContext(): void {
    const before = this.before;
    if (this.inCommand(before) || this.triggerPattern.test(before)) this.request(false, false);
  }
  private afterDelete(): void {
    this.changed();
    if (this.listMode) this.refreshList();
    else this.requestIfInContext();
  }
  private backspace(): void {
    this.leaveHistory();
    this.lastAction = undefined;
    const { line, col } = this.state;
    if (col > 0) {
      this.remember();
      const before = this.graphemesOf(this.before);
      const last = before[before.length - 1]?.segment ?? " ";
      const marker = MARKER.exec(last);
      if (marker) this.forgetPaste(Number(marker[1]));
      this.cut(this.state.col - last.length, this.state.col);
    } else if (line > 0) {
      this.remember();
      const length = (this.state.lines[line - 1] ?? "").length;
      this.join(line - 1);
      this.state.line--;
      this.setCol(length);
    }
    this.afterDelete();
  }
  /** 删掉一个粘贴记号后,编号更大的记号顺次减一,保持连续。 */
  private forgetPaste(id: number): void {
    this.pastes.delete(id);
    this.pasteCounter--;
    for (const higher of [...this.pastes.keys()]
      .filter((each) => each > id)
      .sort((a, b) => a - b)) {
      this.pastes.set(higher - 1, this.pastes.get(higher) as string);
      this.pastes.delete(higher);
    }
    this.state.lines = this.state.lines.map((text) =>
      text.replace(MARKERS, (whole, number: string, suffix: string | undefined) =>
        Number(number) <= id ? whole : `[paste #${Number(number) - 1}${suffix ?? ""}]`,
      ),
    );
  }
  private deleteForward(): void {
    this.leaveHistory();
    this.lastAction = undefined;
    const { lines, line, col } = this.state;
    if (col < this.current.length) {
      this.remember();
      const size = this.graphemesOf(this.current.slice(col))[0]?.segment.length ?? 1;
      lines[line] = this.before + this.current.slice(col + size);
    } else if (line < lines.length - 1) {
      this.remember();
      this.join(line);
    }
    this.afterDelete();
  }
  /** 剪切:向 backward 方向删到 target 列;已在行的那一端时,删掉换行把相邻的行接上来。 */
  private kill(backward: boolean, target: () => number): void {
    this.leaveHistory();
    const { lines, line, col } = this.state;
    const accumulate = this.lastAction === "kill";
    const atEdge = backward ? col === 0 : col >= this.current.length;
    if (!atEdge) {
      this.remember();
      const other = target();
      const [from, to] = backward ? [other, col] : [col, other];
      this.killRing.push(this.current.slice(from, to), { prepend: backward, accumulate });
      this.cut(from, to);
      this.lastAction = "kill";
    } else if (backward ? line > 0 : line < lines.length - 1) {
      this.remember();
      this.killRing.push("\n", { prepend: backward, accumulate });
      this.lastAction = "kill";
      if (backward) {
        const length = (lines[line - 1] ?? "").length;
        this.join(line - 1);
        this.state.line--;
        this.setCol(length);
      } else this.join(line);
    }
    this.changed();
  }
  private yank(): void {
    const text = this.killRing.peek();
    if (text === undefined) return;
    this.remember();
    this.leaveHistory();
    this.insert(text);
    this.lastAction = "yank";
  }
  /** 把刚粘回的那一段换成剪切环里更早的一条。 */
  private yankPop(): void {
    if (this.lastAction !== "yank" || this.killRing.length <= 1) return;
    this.remember();
    const previous = (this.killRing.peek() ?? "").split("\n");
    const { lines, line, col } = this.state;
    const first = line - (previous.length - 1);
    const startCol =
      previous.length === 1
        ? col - (previous[0] as string).length
        : (lines[first] ?? "").length - (previous[0] as string).length;
    const tail = this.current.slice(col);
    lines.splice(first, previous.length, (lines[first] ?? "").slice(0, startCol) + tail);
    this.state.line = first;
    this.setCol(startCol);
    this.changed();
    this.killRing.rotate();
    this.leaveHistory();
    const text = this.killRing.peek() ?? "";
    if (text) this.insert(text);
    else this.changed();
    this.lastAction = "yank";
  }
  private newLine(): void {
    this.closeList();
    this.leaveHistory();
    this.lastAction = undefined;
    this.remember();
    const { lines, line, col } = this.state;
    lines.splice(line, 1, this.current.slice(0, col), this.current.slice(col));
    this.state.line++;
    this.setCol(0);
    this.changed();
  }
  private submit(): void {
    this.closeList();
    const text = this.getExpandedText().trim();
    this.state = { lines: [""], line: 0, col: 0 };
    this.pastes.clear();
    this.pasteCounter = 0;
    this.leaveHistory();
    this.scroll = 0;
    this.undoStack.length = 0;
    this.lastAction = undefined;
    this.onChange?.("");
    this.onSubmit?.(text);
  }
  private paste(pasted: string): void {
    this.closeList();
    this.leaveHistory();
    this.lastAction = undefined;
    this.remember();
    // 有的终端把粘贴内容里的控制字符按 Kitty 协议编码,先还原。
    const decoded = pasted.replace(KITTY_CONTROL, (whole, code: string) => {
      const value = Number(code);
      if (value >= 97 && value <= 122) return String.fromCharCode(value - 96);
      if (value >= 65 && value <= 90) return String.fromCharCode(value - 64);
      return whole;
    });
    let text = [...normalize(decoded)]
      .filter((char) => char === "\n" || char.charCodeAt(0) >= 32)
      .join("");
    // 路径紧贴在单词后面粘贴时补一个空格。
    const previous = this.before.slice(-1);
    if (/^[/~.]/.test(text) && previous && /\w/.test(previous)) text = ` ${text}`;
    const lineCount = text.split("\n").length;
    if (lineCount > 10 || text.length > 1000) {
      const id = ++this.pasteCounter;
      this.pastes.set(id, text);
      this.insert(
        lineCount > 10
          ? `[paste #${id} +${lineCount} lines]`
          : `[paste #${id} ${text.length} chars]`,
      );
      return;
    }
    this.insert(text);
  }

  // ---------- 补全 ----------

  private setTriggers(extra: string[]): void {
    const next = ["@", "#"];
    for (const char of extra)
      if (char.length === 1 && char !== "/" && !isWhitespace(char) && !next.includes(char))
        next.push(char);
    this.triggers = next;
    const others = next
      .filter((char) => char !== "@")
      .map(escapeClass)
      .join("");
    this.triggerPattern = new RegExp(`(?:^|\\s)[${others}]\\S*$|${BEFORE_AT}@\\S*$`, "u");
    // 文件引用每敲一个字都要查一次磁盘,稍等一下再查。
    this.debouncePattern = new RegExp(
      `${BEFORE_AT}@(?:"[^"]*|\\S*)$|(?:^|[ \\t])[${others}]\\S*$`,
      "u",
    );
  }
  /** 斜线命令只在第一行有效。 */
  private inCommand(before: string): boolean {
    return this.state.line === 0 && before.trimStart().startsWith("/");
  }
  private atMessageStart(): boolean {
    const typed = this.before.trim();
    return this.state.line === 0 && (typed === "" || typed === "/");
  }
  private stopRequest(): void {
    this.token++;
    clearTimeout(this.debounce);
    this.debounce = undefined;
    this.abort?.abort();
    this.abort = undefined;
  }
  private closeList(): void {
    this.stopRequest();
    this.listMode = undefined;
    this.list = undefined;
    this.listPrefix = "";
  }
  private refreshList(): void {
    if (this.listMode) this.request(this.listMode === "force", false);
  }
  private tab(): void {
    if (!this.provider) return;
    const before = this.before;
    const namingCommand = this.inCommand(before) && !before.trimStart().includes(" ");
    this.request(!namingCommand, true);
  }
  private apply(item: AutocompleteItem, prefix: string): void {
    const provider = this.provider;
    if (!provider) return;
    this.remember();
    this.lastAction = undefined;
    const { lines, line, col } = this.state;
    const result: Completion = provider.applyCompletion(lines, line, col, item, prefix);
    this.state.lines = result.lines;
    this.state.line = result.cursorLine;
    this.setCol(result.cursorCol);
  }
  private request(force: boolean, explicitTab: boolean): void {
    const provider = this.provider;
    if (!provider) return;
    const { lines, line, col } = this.state;
    if (force && provider.shouldTriggerFileCompletion?.(lines, line, col) === false) return;
    this.stopRequest();
    const token = ++this.token;
    const start = () => {
      this.debounce = undefined;
      void this.run(token, force, explicitTab);
    };
    if (!force && !explicitTab && this.debouncePattern.test(this.before))
      this.debounce = setTimeout(start, 20);
    else start();
  }
  /** 查询一个接一个地跑;结果回来时文本或光标已经变了,就作废。 */
  private run(token: number, force: boolean, explicitTab: boolean): Promise<void> {
    const previous = this.queue;
    this.queue = (async () => {
      await previous;
      const provider = this.provider;
      if (token !== this.token || !provider) return;
      const controller = new AbortController();
      this.abort = controller;
      const text = this.getText();
      const { lines, line, col } = this.state;
      let suggestions: Awaited<ReturnType<AutocompleteProvider["getSuggestions"]>>;
      try {
        suggestions = await provider.getSuggestions(lines, line, col, {
          signal: controller.signal,
          force,
        });
      } catch {
        suggestions = null;
      }
      if (controller.signal.aborted || token !== this.token) return;
      if (this.getText() !== text || this.state.line !== line || this.state.col !== col) return;
      this.abort = undefined;
      const items = suggestions?.items;
      if (!suggestions || !Array.isArray(items) || items.length === 0) this.closeList();
      else if (force && explicitTab && items.length === 1) {
        // Tab 只有一个候选:直接补上,不弹列表。
        this.apply(items[0] as AutocompleteItem, suggestions.prefix);
        this.changed();
      } else this.show(items, suggestions.prefix, force ? "force" : "regular");
      this.host.requestRender();
    })();
    return this.queue;
  }
  private show(items: AutocompleteItem[], prefix: string, mode: "regular" | "force"): void {
    this.listPrefix = prefix;
    this.list = new SelectList(
      items,
      this.maxVisible,
      this.theme.selectList,
      prefix.startsWith("/") ? { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 } : undefined,
    );
    // 先选完全相同的,其次选第一个以已敲内容开头的。带空格的路径加了引号,比较时不算引号。
    const bare = (text: string) => text.replace(/^(@?)"|"$/g, "$1");
    const typed = bare(prefix);
    const exact = items.findIndex((item) => bare(item.value) === typed);
    const starts = items.findIndex((item) => bare(item.value).startsWith(typed));
    const best = !prefix ? -1 : exact >= 0 ? exact : starts;
    if (best >= 0) this.list.setSelectedIndex(best);
    this.listMode = mode;
  }

  // ---------- 输入 ----------

  /** 没有歧义的动作:按顺序匹配,靠前的优先。 */
  private readonly actions: readonly (readonly [Keybinding, () => void])[] = [
    ["tui.editor.deleteToLineEnd", () => this.kill(false, () => this.current.length)],
    ["tui.editor.deleteToLineStart", () => this.kill(true, () => 0)],
    [
      "tui.editor.deleteWordBackward",
      () => this.kill(true, () => wordBackward(this.current, this.state.col, this.wordOptions)),
    ],
    [
      "tui.editor.deleteWordForward",
      () => this.kill(false, () => wordForward(this.current, this.state.col, this.wordOptions)),
    ],
  ];
  private readonly moves: readonly (readonly [Keybinding, () => void])[] = [
    ["tui.editor.yank", () => this.yank()],
    ["tui.editor.yankPop", () => this.yankPop()],
    [
      "tui.editor.historyPrevious",
      () => {
        this.closeList();
        this.browse(-1);
      },
    ],
    [
      "tui.editor.historyNext",
      () => {
        this.closeList();
        this.browse(1);
      },
    ],
    ["tui.editor.cursorLineStart", () => this.lineEdge(false)],
    ["tui.editor.cursorLineEnd", () => this.lineEdge(true)],
    ["tui.editor.cursorWordLeft", () => this.wordMove(-1)],
    ["tui.editor.cursorWordRight", () => this.wordMove(1)],
  ];
  private readonly late: readonly (readonly [Keybinding, () => void])[] = [
    ["tui.editor.cursorUp", () => this.up()],
    ["tui.editor.cursorDown", () => this.down()],
    ["tui.editor.cursorRight", () => this.horizontal(1)],
    ["tui.editor.cursorLeft", () => this.horizontal(-1)],
    ["tui.editor.pageUp", () => this.page(-1)],
    ["tui.editor.pageDown", () => this.page(1)],
    [
      "tui.editor.jumpForward",
      () => {
        this.jump = "forward";
      },
    ],
    [
      "tui.editor.jumpBackward",
      () => {
        this.jump = "backward";
      },
    ],
  ];

  /** 上键:在第一行时翻历史(空编辑器、已在翻历史、或光标在行首),否则先回行首。 */
  private up(): void {
    const lines = this.visualLines();
    if (this.currentVisual(lines) !== 0) this.vertical(-1);
    else if (this.isEmpty() || this.historyIndex > -1 || this.state.col === 0) this.browse(-1);
    else this.lineEdge(false);
  }
  private down(): void {
    const lines = this.visualLines();
    if (this.currentVisual(lines) !== lines.length - 1) this.vertical(1);
    else if (this.historyIndex > -1) this.browse(1);
    else this.lineEdge(true);
  }
  private isEmpty(): boolean {
    return this.state.lines.length === 1 && this.state.lines[0] === "";
  }

  private dispatch(table: readonly (readonly [Keybinding, () => void])[], data: string): boolean {
    const keys = getKeybindings();
    for (const [action, run] of table) {
      if (!keys.matches(data, action)) continue;
      run();
      return true;
    }
    return false;
  }

  handleInput(input: string): void {
    let data = input;
    const keys = getKeybindings();
    if (this.jump) {
      const direction = this.jump;
      this.jump = undefined;
      if (
        keys.matches(data, "tui.editor.jumpForward") ||
        keys.matches(data, "tui.editor.jumpBackward")
      )
        return;
      const char = decodePrintableKey(data) ?? (data.charCodeAt(0) >= 32 ? data : undefined);
      if (char !== undefined) {
        this.jumpTo(char, direction);
        return;
      }
    }
    if (data.includes(PASTE_START)) {
      this.pasteBuffer = "";
      data = data.replace(PASTE_START, "");
    }
    if (this.pasteBuffer !== undefined) {
      this.pasteBuffer += data;
      const end = this.pasteBuffer.indexOf(PASTE_END);
      if (end === -1) return;
      const content = this.pasteBuffer.slice(0, end);
      const rest = this.pasteBuffer.slice(end + PASTE_END.length);
      this.pasteBuffer = undefined;
      if (content) this.paste(content);
      if (rest) this.handleInput(rest);
      return;
    }
    if (keys.matches(data, "tui.input.copy")) return;
    if (keys.matches(data, "tui.editor.undo")) {
      this.undo();
      return;
    }
    if (this.listMode && this.list) {
      if (keys.matches(data, "tui.select.cancel")) {
        this.closeList();
        return;
      }
      if (keys.matches(data, "tui.select.up") || keys.matches(data, "tui.select.down")) {
        this.list.handleInput(data);
        return;
      }
      const tab = keys.matches(data, "tui.input.tab");
      if (tab || keys.matches(data, "tui.select.confirm")) {
        const item = this.list.getSelectedItem();
        const prefix = this.listPrefix;
        if (item && this.provider) {
          // 只有第一行开头的命令名(`/ses` → `/session`)选中后接着提交;绝对路径与命令参数也以斜线开头,只补全。
          const commandName =
            this.state.line === 0 &&
            this.before.slice(0, this.before.length - prefix.length).trim() === "" &&
            prefix.startsWith("/") &&
            !prefix.slice(1).includes("/");
          const typed = this.state.lines.join("\n");
          this.apply(item, prefix);
          this.closeList();
          // 参数已经打全(补全不改变文字)时,Enter 就是提交:否则打完整条命令还要按两次。
          const unchanged = this.state.lines.join("\n") === typed;
          if (tab || (!commandName && !unchanged)) {
            this.changed();
            return;
          }
        } else if (tab) return;
      }
    }
    if (keys.matches(data, "tui.input.tab") && !this.listMode) {
      this.tab();
      return;
    }
    if (this.dispatch(this.actions, data)) return;
    if (
      keys.matches(data, "tui.editor.deleteCharBackward") ||
      matchesKey(data, "shift+backspace")
    ) {
      this.backspace();
      return;
    }
    if (keys.matches(data, "tui.editor.deleteCharForward") || matchesKey(data, "shift+delete")) {
      this.deleteForward();
      return;
    }
    if (this.dispatch(this.moves, data)) return;
    const first = data.charCodeAt(0);
    if (
      keys.matches(data, "tui.input.newLine") ||
      data === "\n" ||
      (first === 10 && data.length > 1) ||
      data === "\x1b\r" ||
      data === "\x1b[13;2~" ||
      (data.length > 1 && data.includes("\x1b") && data.includes("\r"))
    ) {
      // 提交键配成 Shift+Enter 的人:行尾反斜杠加 Enter 是提交。
      const submitKeys = keys.getKeys("tui.input.submit") as string[];
      const swapped = submitKeys.includes("shift+enter") || submitKeys.includes("shift+return");
      if (
        !this.disableSubmit &&
        swapped &&
        matchesKey(data, "enter") &&
        this.before.endsWith("\\")
      ) {
        this.backspace();
        this.submit();
      } else this.newLine();
      return;
    }
    if (keys.matches(data, "tui.input.submit")) {
      if (this.disableSubmit) return;
      // 行尾反斜杠加 Enter 是换行:不认 Shift+Enter 的终端也能输入多行。
      if (this.before.endsWith("\\")) {
        this.backspace();
        this.newLine();
      } else this.submit();
      return;
    }
    if (this.dispatch(this.late, data)) return;
    if (matchesKey(data, "shift+space")) {
      this.type(" ");
      return;
    }
    const printable = decodePrintableKey(data);
    if (printable !== undefined) this.type(printable);
    else if (first >= 32) this.type(data);
  }

  // ---------- 渲染 ----------

  /** 每侧留白的列数;很窄时让给正文。 */
  private margin(width: number): number {
    return Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
  }
  render(width: number): string[] {
    const padding = this.margin(width);
    const contentWidth = Math.max(1, width - padding * 2);
    // 没有留白时让出一列给行尾的光标。
    this.layoutWidth = Math.max(1, contentWidth - (padding ? 0 : 1));
    const rows = this.visualLines();
    const visible = this.pageSize();
    const cursorRow = this.currentVisual(rows);
    if (cursorRow < this.scroll) this.scroll = cursorRow;
    else if (cursorRow >= this.scroll + visible) this.scroll = cursorRow - visible + 1;
    this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, rows.length - visible)));
    const shown = rows.slice(this.scroll, this.scroll + visible);
    const margin = " ".repeat(padding);
    const rule = (arrow: string, hidden: number) =>
      hidden > 0
        ? this.borderColor(scrollBorder(arrow, hidden, width))
        : this.borderColor("─").repeat(width);
    const out = [rule("↑", this.scroll)];
    for (const [index, row] of shown.entries()) {
      let text = (this.state.lines[row.line] ?? "").slice(row.start, row.start + row.length);
      let size = visibleWidth(text);
      let right = margin;
      if (this.scroll + index === cursorRow) {
        const cursor = this.state.col - row.start;
        const head = text.slice(0, cursor);
        const tail = text.slice(cursor);
        const marker = this.focused ? CURSOR_MARKER : "";
        if (tail) {
          const at = this.graphemesOf(tail)[0]?.segment ?? "";
          text = `${head}${marker}\x1b[7m${at}\x1b[0m${tail.slice(at.length)}`;
        } else {
          text = `${head}${marker}\x1b[7m \x1b[0m`;
          size++;
          // 行已经满了:行尾的光标借用右边留白的第一格。
          if (size > contentWidth && padding > 0) right = margin.slice(1);
        }
      }
      out.push(`${margin}${text}${" ".repeat(Math.max(0, contentWidth - size))}${right}`);
    }
    out.push(rule("↓", rows.length - (this.scroll + shown.length)));
    if (this.listMode && this.list)
      for (const line of this.list.render(contentWidth))
        out.push(
          `${margin}${line}${" ".repeat(Math.max(0, contentWidth - visibleWidth(line)))}${margin}`,
        );
    return out;
  }
}

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
}
