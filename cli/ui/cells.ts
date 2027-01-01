// 单元格屏幕:每个格子是一个字素加它的样式。两帧之间按格比较,只输出变了的格子。
// 这一层是纯计算:把带控制序列的行变成格子,把两屏格子的差变成要写给终端的字节。
import { isOwnLink } from "./capabilities.js";
import { graphemesOf, graphemeWidth, linkOf, StyleState, sequenceLength } from "./text.js";

export type Cell = {
  /** 这一格显示的字素。宽字符的后半格是空串,由前半格一起画出。 */
  text: string;
  /** 重新打开这一格样式所需的序列(属性、颜色、超链接);无样式是空串。 */
  style: string;
  /** 这一格若在超链接里,关闭它的序列;用于换样式前收尾。 */
  linkClose: string;
};

const BLANK: Cell = { text: " ", style: "", linkClose: "" };
const sameCell = (a: Cell | undefined, b: Cell | undefined): boolean =>
  a?.text === b?.text && a?.style === b?.style;

/** 一行带控制序列的文字 → width 个格子。超出宽度的丢弃,不足的用空白补齐;放不下的宽字符换成空白。 */
export function lineToCells(line: string, width: number): Cell[] {
  const cells: Cell[] = [];
  const state = new StyleState();
  let style = "";
  let linkClose = "";
  for (let at = 0; at < line.length && cells.length < width; ) {
    const length = sequenceLength(line, at);
    if (length) {
      const code = line.slice(at, at + length);
      const link = linkOf(code);
      if (!link || isOwnLink(link.url)) state.apply(code);
      style = state.opening();
      linkClose = state.linkClose();
      at += length;
      continue;
    }
    let end = at;
    while (end < line.length && !sequenceLength(line, end)) end++;
    for (const segment of graphemesOf(line.slice(at, end))) {
      // 控制字符不进格子:漏了清洗的外部文字(ESC c、BEL、退格、回车)到这里为止,不写给终端。
      const code = segment.charCodeAt(0);
      if (segment !== "\t" && (code < 0x20 || (code >= 0x7f && code < 0xa0))) continue;
      const w = segment === "\t" ? 3 : graphemeWidth(segment);
      if (w === 0) {
        // 零宽的附着在前一个字上;行首的零宽字符丢弃。
        let last = cells.length - 1;
        while (last >= 0 && cells[last]?.text === "") last--;
        const previous = cells[last];
        if (previous) previous.text += segment;
        continue;
      }
      if (cells.length + w > width) {
        while (cells.length < width) cells.push({ text: " ", style, linkClose });
        break;
      }
      if (segment === "\t") for (let n = 0; n < 3; n++) cells.push({ text: " ", style, linkClose });
      else {
        cells.push({ text: segment, style, linkClose });
        for (let n = 1; n < w; n++) cells.push({ text: "", style, linkClose });
      }
    }
    at = end;
  }
  while (cells.length < width) cells.push(BLANK);
  return cells;
}

/** 相邻两段变化之间隔着不超过这么多格没变的,就连起来一起写:比多发一次光标定位省。 */
const MERGE_GAP = 4;

/** 往终端写格子时的笔:记着当前样式,只在样式变化时换。 */
export class Pen {
  out = "";
  private style = "";
  private linkClose = "";

  write(cell: Cell): void {
    if (cell.text === "") return;
    if (cell.style !== this.style) {
      // 先收掉上一段的超链接与样式,再打开新的:不依赖终端对"部分关闭"的理解。
      this.out += `${this.linkClose}${this.style || this.linkClose ? "\x1b[0m" : ""}${cell.style}`;
      this.style = cell.style;
      this.linkClose = cell.linkClose;
    }
    this.out += cell.text;
  }
  /** 样式复位。之后可以接着写别的控制序列。 */
  reset(): void {
    if (this.style || this.linkClose) this.out += `${this.linkClose}\x1b[0m`;
    this.style = "";
    this.linkClose = "";
  }
}

/**
 * 一行里从 before 到 after 的差:只写变了的格子。before 为空表示整行都要写。
 * moveTo 给出把光标移到某一列的序列,由调用者决定用绝对还是相对定位。
 */
export function diffRow(
  pen: Pen,
  before: readonly Cell[] | undefined,
  after: readonly Cell[],
  moveTo: (column: number) => string,
): void {
  let column = 0;
  while (column < after.length) {
    if (before && sameCell(before[column], after[column])) {
      column++;
      continue;
    }
    // 变化段的起点退到宽字符的前半格。
    let start = column;
    while (start > 0 && after[start]?.text === "") start--;
    let end = column + 1;
    for (let probe = end, gap = 0; probe < after.length && gap <= MERGE_GAP; probe++) {
      if (before && sameCell(before[probe], after[probe])) gap++;
      else {
        gap = 0;
        end = probe + 1;
      }
    }
    // 终点不能停在宽字符中间。
    while (end < after.length && after[end]?.text === "") end++;
    pen.out += moveTo(start);
    for (let index = start; index < end; index++) pen.write(after[index] as Cell);
    column = end;
  }
}

/**
 * 从 previous 到 next 要写给终端的字节。两屏尺寸相同;previous 为空表示全部重画。
 * 只写变了的格子:定位、换样式、写字。结束时样式复位,光标位置由调用者另行安排。
 */
export function diffScreens(
  previous: readonly (readonly Cell[])[],
  next: readonly (readonly Cell[])[],
): string {
  const pen = new Pen();
  next.forEach((after, row) => {
    diffRow(pen, previous[row], after, (column) => `\x1b[${row + 1};${column + 1}H`);
  });
  pen.reset();
  return pen.out;
}

/** 整行写出来的样子:行尾没有样式的空白省掉(调用者先清行)。 */
export function cellsToLine(cells: readonly Cell[]): string {
  let end = cells.length;
  while (end > 0 && cells[end - 1]?.text === " " && cells[end - 1]?.style === "") end--;
  const pen = new Pen();
  for (let index = 0; index < end; index++) pen.write(cells[index] as Cell);
  pen.reset();
  return pen.out;
}

/** 把一段格子盖到一行的 column 处。被盖住一半的宽字符换成空白,免得留下半个字。 */
export function paintCells(row: Cell[], column: number, cells: readonly Cell[]): void {
  const end = Math.min(row.length, column + cells.length);
  if (column >= end) return;
  if (row[column]?.text === "") {
    let lead = column - 1;
    while (lead > 0 && row[lead]?.text === "") lead--;
    for (let index = lead; index < column; index++)
      row[index] = { ...(row[index] as Cell), text: " " };
  }
  for (let index = end; index < row.length && row[index]?.text === ""; index++)
    row[index] = { ...(row[index] as Cell), text: " " };
  for (let index = column; index < end; index++) row[index] = cells[index - column] as Cell;
  // 盖上来的那段若在宽字符中间被截断,末尾那半个也换成空白。
  if (end < column + cells.length && cells[end - column]?.text === "") {
    let lead = end - 1;
    while (lead > column && row[lead]?.text === "") lead--;
    for (let index = lead; index < end; index++)
      row[index] = { ...(row[index] as Cell), text: " " };
  }
}

const uncertain = new WeakMap<readonly Cell[], boolean>();
/**
 * 这一行里有没有各终端对宽度看法不一的字:由多个码位组成的字素(带肤色或连接符的表情、旗帜、
 * 带变体选择符的符号、组合字符序列),以及表情区的单个码位。
 * 有这种字的行不能按格定位:终端若把它算成别的宽度,之后的列全部错开。这种行整行重写,位置由终端自己排。
 * 判断结果按数组缓存,所以要在这一行的格子改完之后再问。
 */
export function uncertainWidth(cells: readonly Cell[]): boolean {
  let known = uncertain.get(cells);
  if (known === undefined) {
    known = cells.some((cell) => {
      if (cell.text.length < 2) return false;
      const first = cell.text.codePointAt(0) as number;
      return first >= 0x1f000 || cell.text.length > (first > 0xffff ? 2 : 1);
    });
    uncertain.set(cells, known);
  }
  return known;
}

/** 给一格追加样式(反显、下划线等)。 */
export const restyle = (cell: Cell, extra: string): Cell => ({
  ...cell,
  style: cell.style + extra,
});

/** 这一格所在的超链接地址。 */
export function cellLink(cell: Cell | undefined): string | undefined {
  const at = cell?.style.lastIndexOf("\x1b]8;") ?? -1;
  if (!cell || at === -1) return undefined;
  const rest = cell.style.slice(cell.style.indexOf(";", at + 4) + 1);
  // 地址以 BEL 或 ESC \\ 结束。
  const ends = [rest.indexOf("\x07"), rest.indexOf("\x1b\\")].filter((index) => index >= 0);
  return (ends.length ? rest.slice(0, Math.min(...ends)) : rest) || undefined;
}

/** 按行整行重写的输出量:改动的行各发一次定位、清行与整行内容。用来和按格输出比较。 */
export function rowRewriteSize(previous: readonly string[], next: readonly string[]): number {
  let bytes = 0;
  for (let row = 0; row < next.length; row++)
    if (previous[row] !== next[row])
      bytes += Buffer.byteLength(`\x1b[${row + 1};1H\x1b[2K${next[row] ?? ""}`);
  return bytes;
}
