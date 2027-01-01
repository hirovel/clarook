// 行内模式:内容直接写在终端的主屏上,超出一屏的部分进入终端自己的回滚。
// 已经滚进回滚的行改不了,所以变化若发生在视口之上,只能清屏重画;视口内的变化按格更新。
import { IMAGE_MARK, isImageLine, isRawImageLine } from "./capabilities.js";
import {
  type Cell,
  cellsToLine,
  diffRow,
  lineToCells,
  Pen,
  paintCells,
  uncertainWidth,
} from "./cells.js";
import { imageMark, kittyDeleteImage, kittyTransmit } from "./image.js";
import type { Terminal } from "./terminal.js";
import { visibleWidth } from "./text.js";
import { TuiBase } from "./tui.js";

const ESC = "\x1b";
const SYNC_BEGIN = `${ESC}[?2026h`;
const SYNC_END = `${ESC}[?2026l`;
const CLEAR_LINE = `${ESC}[2K`;
const down = (rows: number): string =>
  rows > 0 ? `${ESC}[${rows}B` : rows < 0 ? `${ESC}[${-rows}A` : "";

/** 图片前面的文字可能是外来的:同别的行一样经过格子再写。 */
const plain = (before: string): string => cellsToLine(lineToCells(before, visibleWidth(before)));

export class TuiMainScreen extends TuiBase {
  readonly mode = "regular";
  /** 上一帧的各行(源文本),与它们的格子。 */
  private previous: string[] = [];
  private previousCells: (Cell[] | undefined)[] = [];
  private previousWidth = 0;
  private previousHeight = 0;
  /** 硬件光标现在在文档的第几行。 */
  private cursorRow = 0;
  /** 终端视口的第一行对应文档的第几行。 */
  private viewportTop = 0;
  /** 上一帧收尾时光标所在行与光标序列;与画面一起没变就不写这一帧。 */
  private cursorKey = "";

  constructor(
    terminal: Terminal,
    showHardwareCursor = false,
    /** "cells" 只写变了的格子;"rows" 把变了的行整行重写。 */
    private readonly redraw: "cells" | "rows" = "cells",
  ) {
    super(terminal, showHardwareCursor);
  }

  protected override forget(): void {
    this.previous = [];
    this.previousCells = [];
    this.previousWidth = -1;
    this.previousHeight = -1;
    this.cursorRow = 0;
    this.viewportTop = 0;
    this.cursorKey = "";
  }

  protected override beforeStop(options: { preserveScreen?: boolean }): void {
    if (options.preserveScreen || this.previous.length === 0) return;
    // 把光标放到内容之后,shell 的提示符从下一行开始。
    this.terminal.write(`${down(this.previous.length - 1 - this.cursorRow)}\r\n`);
  }

  protected override draw(): void {
    if (this.stopped) return;
    const width = Math.max(1, this.terminal.columns);
    const height = Math.max(1, this.terminal.rows);
    // 组件可能返回缓存的数组,下面要改它(取走光标记号),所以复制一份。
    const lines = [...this.render(width)];
    let cursor = this.takeCursor(lines, height);
    if (this.hasOverlays) {
      // 叠层画到最后一屏上;内容不足一屏时补空行。
      const placed = this.placeOverlays(width, height);
      const need = Math.max(height, ...placed.map((overlay) => overlay.row + overlay.lines.length));
      while (lines.length < need) lines.push("");
      const top = lines.length - height;
      // 正文里的图片有任何一行被叠层盖住,这一帧就不画它:图片画在文字之上,留着会挡住叠层。
      // 叠层关掉后记号行回来,图片重画。
      lines.forEach((line, row) => {
        const mark = line.includes(IMAGE_MARK) ? imageMark(line) : undefined;
        if (
          mark &&
          placed.some(
            (overlay) =>
              row < top + overlay.row + overlay.lines.length &&
              row + mark.visible > top + overlay.row,
          )
        )
          lines[row] = mark.before;
      });
      for (const overlay of placed)
        overlay.lines.forEach((line, index) => {
          const row = top + overlay.row + index;
          const base = lines[row];
          if (base === undefined || isImageLine(base)) return;
          // 叠层自己的图片:这一行换成记号行,后面按正文里的图片一样画和删。
          const image = imageMark(line);
          if (image) {
            const indent = " ".repeat(overlay.col + visibleWidth(image.before));
            lines[row] = `${indent}${line.slice(image.before.length)}`;
            return;
          }
          const holder = [line];
          const own = this.takeCursor(holder, 1);
          // 叠层盖住了下面的光标,或者它自己有光标。
          if (
            cursor?.row === row &&
            cursor.col >= overlay.col &&
            cursor.col < overlay.col + overlay.width
          )
            cursor = undefined;
          // 有不止一处光标记号时取最靠下的。
          if (own && (!cursor || row >= cursor.row)) cursor = { row, col: overlay.col + own.col };
          const cells = lineToCells(base, width);
          paintCells(cells, overlay.col, lineToCells(holder[0] as string, overlay.width));
          lines[row] = cellsToLine(cells);
        });
    }
    const cells = lines.map((line) =>
      isRawImageLine(line) || imageMark(line) ? undefined : lineToCells(line, width),
    );
    const heightChanged = this.previousHeight > 0 && this.previousHeight !== height;
    // Termux 弹出或收起软键盘时高度会变;此时清屏会把整段历史重放一遍,所以只重算视口位置。
    const keepOnHeightChange = heightChanged && Boolean(process.env.TERMUX_VERSION);
    if (keepOnHeightChange) {
      this.viewportTop = Math.max(0, this.previous.length - height);
      this.previousHeight = height;
    }
    const resized =
      (this.previousWidth > 0 && this.previousWidth !== width) ||
      (heightChanged && !keepOnHeightChange);
    if (this.previous.length === 0 || resized) {
      this.full(lines, cells, width, height, resized || this.previousWidth === -1, cursor);
      return;
    }
    let first = -1;
    let last = -1;
    for (let row = 0; row < Math.max(lines.length, this.previous.length); row++) {
      if (lines[row] === this.previous[row]) continue;
      if (first === -1) first = row;
      last = row;
    }
    if (first === -1) {
      this.terminal.write(this.cursorTo(cursor, lines.length));
      return;
    }
    // 图片占着它下面预留的若干行:其中任何一行变了,整张图重画。
    for (const source of [this.previous, lines])
      source.forEach((line, row) => {
        const mark = imageMark(line);
        if (mark && row < first && row + mark.visible > first) first = row;
      });
    const lastKept = Math.max(0, lines.length - 1);
    if (first < this.viewportTop || lastKept < this.viewportTop) {
      this.full(lines, cells, width, height, true, cursor);
      return;
    }
    const pen = new Pen();
    let at = this.cursorRow;
    // 屏幕上已经存在的最后一行。它之前的行用光标移动到达,之后的行靠换行滚出来。
    let bottom = this.previous.length - 1;
    const goto = (row: number) => {
      pen.reset();
      if (row > bottom) {
        pen.out += `${down(bottom - at)}${"\r\n".repeat(row - bottom)}`;
        bottom = row;
      } else pen.out += down(row - at);
      at = row;
    };
    // 先删旧图再画新图:图片换了行(叠层里的查看器滚动)时,同一个编号会在别的行重新画,
    // 边画边删会把刚画的删掉。旧图占的行里有任何一行变了就删。
    for (let row = first; row <= Math.min(last, lines.length - 1); row++) {
      const old = this.previous[row];
      const mark = old === undefined ? undefined : imageMark(old);
      if (
        mark &&
        Array.from({ length: mark.visible }, (_, n) => row + n).some(
          (each) => lines[each] !== this.previous[each],
        )
      )
        pen.out += kittyDeleteImage(mark.id);
    }
    for (let row = first; row <= Math.min(last, lines.length - 1); row++) {
      const line = lines[row] as string;
      const before = this.previous[row];
      const mark = imageMark(line);
      // 图片所占的行里有任何一行变了,这张图就要重画。
      const dirty =
        mark !== undefined &&
        Array.from({ length: mark.visible }, (_, n) => row + n).some(
          (each) => lines[each] !== this.previous[each],
        );
      if (line === before && !dirty) continue;
      goto(row);
      if (mark) {
        // 先把图片占的各行清出来(必要时滚屏),再回到顶上发图片序列。放不进一屏就不画。
        const end = Math.min(lines.length, row + mark.visible) - 1;
        pen.out += `\r${CLEAR_LINE}`;
        if (mark.visible <= height) {
          for (let each = row + 1; each <= end; each++) {
            goto(each);
            pen.out += `\r${CLEAR_LINE}`;
          }
          goto(row);
          pen.out += `\r${plain(mark.before)}${kittyTransmit(mark)}`;
          row = end;
        }
        continue;
      }
      const next = cells[row];
      const old = before === undefined ? undefined : this.previousCells[row];
      if (this.redraw === "cells" && next && old && !uncertainWidth(next) && !uncertainWidth(old))
        diffRow(pen, old, next, (column) => `${ESC}[${column + 1}G`);
      else {
        pen.reset();
        pen.out += `\r${CLEAR_LINE}${next ? cellsToLine(next) : line}`;
      }
    }
    if (this.previous.length > lines.length) {
      // 内容变短:清掉多出来的行,光标回到最后一行。
      for (let row = lines.length; row < this.previous.length; row++) {
        const mark = imageMark(this.previous[row] as string);
        if (mark) pen.out += kittyDeleteImage(mark.id);
        goto(row);
        pen.out += `\r${CLEAR_LINE}`;
      }
      goto(lastKept);
      bottom = lastKept;
    }
    pen.reset();
    this.cursorRow = at;
    this.viewportTop = Math.max(this.viewportTop, bottom - height + 1);
    const tail = this.cursorTo(cursor, lines.length);
    const cursorKey = `${this.cursorRow}:${tail}`;
    // 画面与光标都没变的帧不写。
    if (pen.out !== "" || cursorKey !== this.cursorKey)
      this.terminal.write(`${SYNC_BEGIN}${pen.out}${tail}${SYNC_END}`);
    this.cursorKey = cursorKey;
    this.previous = lines;
    this.previousCells = cells;
    this.previousWidth = width;
    this.previousHeight = height;
  }

  private full(
    lines: string[],
    cells: (Cell[] | undefined)[],
    width: number,
    height: number,
    clear: boolean,
    cursor: { row: number; col: number } | undefined,
  ): void {
    this.redraws++;
    const pen = new Pen();
    if (clear) {
      for (const line of this.previous) {
        const mark = imageMark(line);
        if (mark) pen.out += kittyDeleteImage(mark.id);
      }
      // 清屏、回到左上角、清掉回滚:回滚里的旧内容已经对不上了。
      pen.out += `${ESC}[2J${ESC}[H${ESC}[3J`;
    }
    for (let row = 0; row < lines.length; row++) {
      if (row > 0) pen.out += "\r\n";
      const line = lines[row] as string;
      const mark = imageMark(line);
      const end = mark ? Math.min(lines.length, row + mark.visible) - 1 : row;
      if (mark && mark.visible <= height) {
        pen.out += `${"\r\n".repeat(end - row)}${down(row - end)}\r${plain(mark.before)}${kittyTransmit(mark)}${down(end - row)}`;
        row = end;
        continue;
      }
      const next = cells[row];
      // 写完擦到行尾:首次渲染不清屏,这一行上可能留着之前的输出。
      pen.out += `${next ? cellsToLine(next) : mark ? "" : line}${ESC}[K`;
      pen.reset();
    }
    pen.reset();
    this.cursorRow = Math.max(0, lines.length - 1);
    this.viewportTop = Math.max(0, lines.length - height);
    this.cursorKey = "";
    this.terminal.write(`${SYNC_BEGIN}${pen.out}${this.cursorTo(cursor, lines.length)}${SYNC_END}`);
    this.previous = lines;
    this.previousCells = cells;
    this.previousWidth = width;
    this.previousHeight = height;
  }

  /** 把硬件光标放到输入位置(输入法的候选窗跟着它);没有输入位置就藏起来。 */
  private cursorTo(cursor: { row: number; col: number } | undefined, total: number): string {
    if (!cursor || total <= 0) return `${ESC}[?25l`;
    const row = Math.max(0, Math.min(cursor.row, total - 1));
    const move = `${down(row - this.cursorRow)}${ESC}[${cursor.col + 1}G`;
    this.cursorRow = row;
    return `${move}${this.showHardwareCursor ? `${ESC}[?25h` : `${ESC}[?25l`}`;
  }
}
