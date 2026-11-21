// 单元格屏幕:每个格子是一个字素加它的样式。两帧之间按格比较,只输出变了的格子。
// 这一层是纯计算:把带控制序列的行变成格子,把两屏格子的差变成要写给终端的字节。
import { graphemes, graphemeWidth, StyleState, sequenceLength } from "./text.js";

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
      state.apply(line.slice(at, at + length));
      style = state.opening();
      linkClose = state.linkClose();
      at += length;
      continue;
    }
    let end = at;
    while (end < line.length && !sequenceLength(line, end)) end++;
    for (const { segment } of graphemes.segment(line.slice(at, end))) {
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

/**
 * 从 previous 到 next 要写给终端的字节。两屏尺寸相同;previous 为空表示全部重画。
 * 只写变了的格子:定位、换样式、写字。结束时样式复位,光标位置由调用者另行安排。
 */
export function diffScreens(
  previous: readonly (readonly Cell[])[],
  next: readonly (readonly Cell[])[],
): string {
  let out = "";
  let style = "";
  let linkClose = "";
  const setStyle = (cell: Cell) => {
    if (cell.style === style) return;
    // 先收掉上一段的超链接与样式,再打开新的:不依赖终端对"部分关闭"的理解。
    out += `${linkClose}${style || linkClose ? "\x1b[0m" : ""}${cell.style}`;
    style = cell.style;
    linkClose = cell.linkClose;
  };
  for (let row = 0; row < next.length; row++) {
    const before = previous[row];
    const after = next[row] as readonly Cell[];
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
      out += `\x1b[${row + 1};${start + 1}H`;
      for (let index = start; index < end; index++) {
        const cell = after[index] as Cell;
        if (cell.text === "") continue;
        setStyle(cell);
        out += cell.text;
      }
      column = end;
    }
  }
  if (style || linkClose) out += `${linkClose}\x1b[0m`;
  return out;
}

/** 按行整行重写的输出量:改动的行各发一次定位、清行与整行内容。用来和按格输出比较。 */
export function rowRewriteSize(previous: readonly string[], next: readonly string[]): number {
  let bytes = 0;
  for (let row = 0; row < next.length; row++)
    if (previous[row] !== next[row])
      bytes += Buffer.byteLength(`\x1b[${row + 1};1H\x1b[2K${next[row] ?? ""}`);
  return bytes;
}
