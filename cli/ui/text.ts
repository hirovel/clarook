// 文本度量:一段带控制序列的文字在终端里占多少列,以及按列取出其中一段。
// 行为与此前使用的界面库逐项一致(tests/ui-text.test.ts 用同一批语料对照),所以替换不改变任何排版。
import { eastAsianWidth } from "get-east-asian-width";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// 这些类用到集合运算与字符串属性,需要 v 标志;运行时构造,不受编译目标限制。
const pattern = (source: string): RegExp => new RegExp(source, "v");
const ZERO_WIDTH = pattern(
  "^(?:\\p{Default_Ignorable_Code_Point}|\\p{Control}|\\p{Mark}|\\p{Surrogate})+$",
);
const LEADING_NON_PRINTING = pattern(
  "^[\\p{Default_Ignorable_Code_Point}\\p{Control}\\p{Format}\\p{Mark}\\p{Surrogate}]+",
);
const NON_PRINTING_CHAR = pattern(
  "^(?:\\p{Default_Ignorable_Code_Point}|\\p{Control}|\\p{Format}|\\p{Mark}|\\p{Surrogate})$",
);
const MARK_CHAR = pattern("^\\p{Mark}$");
// 终端会给这些附加符号分配格子:间距组合符号,以及旧宽度表里的几个例外。
const SPACING_MARK = pattern(
  "^(?:[\\p{Spacing_Mark}--[\\u1734\\u302E\\u302F]]|[\\u065F\\u0F7F\\u102B\\u102C\\u1031\\u1033-\\u1035\\u1038\\u103A-\\u103E])+$",
);
const RGI_EMOJI = pattern("^\\p{RGI_Emoji}$");

/** 位置 at 处的控制序列长度;不是完整的序列时为 0。认 CSI(以 m G K H J 结尾)、OSC 与 APC。 */
export function sequenceLength(text: string, at: number): number {
  if (text[at] !== "\x1b") return 0;
  const kind = text[at + 1];
  if (kind === "[") {
    for (let end = at + 2; end < text.length; end++)
      if ("mGKHJ".includes(text[end] as string)) return end + 1 - at;
    return 0;
  }
  if (kind !== "]" && kind !== "_") return 0;
  for (let end = at + 2; end < text.length; end++) {
    if (text[end] === "\x07") return end + 1 - at;
    if (text[end] === "\x1b" && text[end + 1] === "\\") return end + 2 - at;
  }
  return 0;
}

/** 去掉控制序列,留下可见文字。 */
export function stripTerminalSequences(text: string): string {
  if (!text.includes("\x1b")) return text;
  let result = "";
  for (let at = 0; at < text.length; ) {
    const length = sequenceLength(text, at);
    if (length) at += length;
    else result += text[at++];
  }
  return result;
}

// 预筛:只有可能是表情的片段才做较贵的属性匹配。
function maybeEmoji(segment: string): boolean {
  const code = segment.codePointAt(0) ?? 0;
  return (
    (code >= 0x1f000 && code <= 0x1fbff) ||
    (code >= 0x2300 && code <= 0x23ff) ||
    (code >= 0x2600 && code <= 0x27bf) ||
    (code >= 0x2b50 && code <= 0x2b55) ||
    segment.includes("️") ||
    segment.length > 2
  );
}

/** 一个字素簇占的列数。制表符按三列。 */
export function graphemeWidth(segment: string): number {
  if (segment === "\t") return 3;
  if (SPACING_MARK.test(segment)) return [...segment].length;
  if (ZERO_WIDTH.test(segment)) return 0;
  if (maybeEmoji(segment) && RGI_EMOJI.test(segment)) return 2;
  const base = segment.replace(LEADING_NON_PRINTING, "");
  const first = base.codePointAt(0);
  if (first === undefined) return 0;
  // 区域指示符单独出现(流式输出时会被拆开)也按两列,避免终端自动折行后错位。
  if (first >= 0x1f1e6 && first <= 0x1f1ff) return 2;
  let width = eastAsianWidth(first);
  // 一个簇里后续的可见码位:终端会给其中一些分配格子。
  let afterMark = false;
  for (const char of [...base].slice(1)) {
    if (SPACING_MARK.test(char)) {
      width += 1;
      afterMark = false;
    } else if (MARK_CHAR.test(char)) afterMark = true;
    else if (!NON_PRINTING_CHAR.test(char)) {
      const code = char.codePointAt(0) ?? 0;
      if (afterMark || (code >= 0xff00 && code <= 0xffef)) width += eastAsianWidth(code);
      else if (code === 0x0e33 || code === 0x0eb3) width += 1;
      afterMark = false;
    }
  }
  return width;
}

const CACHE_SIZE = 512;
const widths = new Map<string, number>();

/** 一段文字在终端里占的列数;控制序列不占列。 */
export function visibleWidth(text: string): number {
  if (!text) return 0;
  let ascii = true;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) {
      ascii = false;
      break;
    }
  }
  if (ascii) return text.length;
  const cached = widths.get(text);
  if (cached !== undefined) return cached;
  const clean = stripTerminalSequences(text.includes("\t") ? text.replace(/\t/g, "   ") : text);
  let width = 0;
  for (const { segment } of graphemes.segment(clean)) width += graphemeWidth(segment);
  if (widths.size >= CACHE_SIZE) {
    const oldest = widths.keys().next().value;
    if (oldest !== undefined) widths.delete(oldest);
  }
  widths.set(text, width);
  return width;
}

/**
 * 取出从 startCol 起 length 列的内容,控制序列保留:范围之前的样式序列攒着,在第一个取到的字前补上。
 * strict 为真时,跨出右边界的宽字符不取。
 */
export function sliceByColumn(
  line: string,
  startCol: number,
  length: number,
  strict = false,
): string {
  if (length <= 0) return "";
  const endCol = startCol + length;
  let result = "";
  let pending = "";
  let column = 0;
  for (let at = 0; at < line.length; ) {
    const sequence = sequenceLength(line, at);
    if (sequence) {
      const code = line.slice(at, at + sequence);
      if (column >= startCol && column < endCol) result += code;
      else if (column < startCol) pending += code;
      at += sequence;
      continue;
    }
    let textEnd = at;
    while (textEnd < line.length && !sequenceLength(line, textEnd)) textEnd++;
    for (const { segment } of graphemes.segment(line.slice(at, textEnd))) {
      const width = graphemeWidth(segment);
      if (column >= startCol && column < endCol && (!strict || column + width <= endCol)) {
        result += pending + segment;
        pending = "";
      }
      column += width;
      if (column >= endCol) return result;
    }
    at = textEnd;
  }
  return result;
}
