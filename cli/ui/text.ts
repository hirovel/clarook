// 文本度量:一段带控制序列的文字在终端里占多少列,以及按列取出其中一段。
// 行为与此前使用的界面库逐项一致(tests/ui-text.test.ts 用同一批语料对照),所以替换不改变任何排版。
import { eastAsianWidth } from "get-east-asian-width";

export const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
/**
 * 自成一个字素的码元:可见 ASCII、拉丁、希腊、西里尔、标点、箭头、制表符号、假名、汉字、全角形式。
 * 这些区段里没有组合符、连接符、变体选择符、谚文字母和代理项,没有哪条字素规则能把两个这样的码元连起来。
 */
function standalone(code: number): boolean {
  if (code >= 0x20 && code <= 0x7e) return true;
  if (code >= 0xa0 && code <= 0x2ff) return code !== 0xad;
  if (code >= 0x370 && code <= 0x52f) return code < 0x483 || code > 0x489;
  if (code >= 0x2010 && code <= 0x2bff)
    return (
      !(code >= 0x2028 && code <= 0x202e) &&
      !(code >= 0x2060 && code <= 0x206f) &&
      !(code >= 0x20d0 && code <= 0x20ff)
    );
  return (
    (code >= 0x3040 && code <= 0x3096) ||
    (code >= 0x30a0 && code <= 0x30ff) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xff01 && code <= 0xff60)
  );
}

/**
 * 一段文字的各个字素。前后都是自成字素的码元的那个码元单独成段,只有夹在中间的复杂片段才走分词器:
 * 两侧切口都是字素边界,结果与整段分词相同。分词器的开销约是切片的十几倍,一个"·"就会让整行走慢路。
 */
export function graphemesOf(text: string): Iterable<string> {
  if (PRINTABLE_ASCII.test(text)) return text;
  const alone = (index: number) =>
    index < 0 || index >= text.length || standalone(text.charCodeAt(index));
  const out: string[] = [];
  let complex = -1;
  for (let index = 0; index < text.length; index++) {
    if (alone(index) && alone(index - 1) && alone(index + 1)) {
      if (complex >= 0) {
        for (const { segment } of graphemes.segment(text.slice(complex, index))) out.push(segment);
        complex = -1;
      }
      out.push(text[index] as string);
    } else if (complex < 0) complex = index;
  }
  if (complex >= 0)
    for (const { segment } of graphemes.segment(text.slice(complex))) out.push(segment);
  return out;
}
export const words = new Intl.Segmenter(undefined, { granularity: "word" });

/** 样式函数在文字之前输出的那一段序列:用它可以把同一种样式重新打开,或追加到别的样式上。 */
export function stylePrefix(style: (text: string) => string): string {
  const styled = style("\u0000");
  const at = styled.indexOf("\u0000");
  return at >= 0 ? styled.slice(0, at) : "";
}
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
// 这一个类编译要二十毫秒左右,第一次遇到多码位、可能是表情的字素时才建。
let rgiEmoji: RegExp | undefined;
// 单个码位属于 RGI_Emoji,当且仅当它有 Emoji_Presentation 且不是区域指示符(逐码位核对过);
// 区域指示符单独出现时下面本来也按两列,所以单码位只查这个便宜的属性,✓ 之类的符号不再触发上面的编译。
const EMOJI_PRESENTATION = /^\p{Emoji_Presentation}$/u;
function isRgiEmoji(segment: string): boolean {
  const first = segment.codePointAt(0) ?? 0;
  if (segment.length === (first > 0xffff ? 2 : 1)) return EMOJI_PRESENTATION.test(segment);
  rgiEmoji ??= pattern("^\\p{RGI_Emoji}$");
  return rgiEmoji.test(segment);
}

/**
 * 位置 at 处的控制序列长度;不是完整的序列时为 0。认 CSI(以 m G K H J 结尾)和以 ST 或 BEL 收尾的
 * 字符串序列(OSC、APC、DCS、PM、SOS)。CSI 按文法读:参数与中间字节之后才是结尾字母,
 * 别的字母结尾的不算序列,不会一路扫到后面的 m 把中间的文字吞掉。
 */
export function sequenceLength(text: string, at: number): number {
  if (text[at] !== "\x1b") return 0;
  const kind = text[at + 1];
  if (kind === "[") {
    let end = at + 2;
    for (; end < text.length; end++) {
      const code = text.charCodeAt(end);
      if (code < 0x20 || code > 0x3f) break;
    }
    return end < text.length && "mGKHJ".includes(text[end] as string) ? end + 1 - at : 0;
  }
  if (kind !== "]" && kind !== "_" && kind !== "P" && kind !== "^" && kind !== "X") return 0;
  for (let end = at + 2; end < text.length; end++) {
    if (text[end] === "\x07") return end + 1 - at;
    if (text[end] === "\x1b" && text[end + 1] === "\\") return end + 2 - at;
  }
  return 0;
}

/**
 * 改变显示顺序或不可见的字符(双向控制、零宽空格、BOM、软连字符、空白的谚文填充符、标签字符)写成 \\uXXXX:
 * 看到的文字必须就是将要执行的文字。组合表情用的零宽连接符与变体选择符不动。
 */
export function visibleFormatChars(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noMisleadingCharacterClass: 逐个匹配不可见字符,不是组合字符。
    /[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\u3164\ufeff\u{e0000}-\u{e007f}]/gu,
    (char) => {
      const code = (char.codePointAt(0) as number).toString(16);
      return code.length > 4 ? `\\u{${code}}` : `\\u${code.padStart(4, "0")}`;
    },
  );
}

/** 去掉控制序列,留下可见文字。 */
export function stripTerminalSequences(text: string): string {
  if (!text.includes("\x1b")) return text;
  // 字符串序列要扫到收尾。最后一个收尾之后的开头不必再扫:外部文字里一长串没有收尾的开头会让总量变成平方。
  const lastEnd = Math.max(text.lastIndexOf("\x07"), text.lastIndexOf("\x1b\\"));
  let result = "";
  for (let at = 0; at < text.length; ) {
    const length = text[at + 1] === "[" || at < lastEnd ? sequenceLength(text, at) : 0;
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
  // 绝大多数字素是单个可见 ASCII 字符,不必走下面的几道正则。
  if (segment.length === 1) {
    const code = segment.charCodeAt(0);
    if (code >= 0x20 && code < 0x7f) return 1;
  }
  // 其余的字素记下结果:界面里反复出现的就是那些符号与常用字,每帧重新匹配属性类很贵。
  const known = graphemeWidths.get(segment);
  if (known !== undefined) return known;
  const width = measureGrapheme(segment);
  if (graphemeWidths.size >= GRAPHEME_CACHE_SIZE) graphemeWidths.clear();
  graphemeWidths.set(segment, width);
  return width;
}

const GRAPHEME_CACHE_SIZE = 8192;
const graphemeWidths = new Map<string, number>();

function measureGrapheme(segment: string): number {
  if (segment === "\t") return 3;
  if (SPACING_MARK.test(segment)) return [...segment].length;
  if (ZERO_WIDTH.test(segment)) return 0;
  if (maybeEmoji(segment) && isRgiEmoji(segment)) return 2;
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

/**
 * 只由自成字素的码元、制表符与颜色序列组成的文字,走一遍就数完;遇到别的返回 -1。
 * 界面里几乎每一行都是这种,而且各不相同,记结果的表对它们没有用。
 */
function plainWidth(text: string): number {
  let width = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (code >= 0x20 && code <= 0x7e) width += 1;
    else if (code === 0x1b) {
      const length = text[at + 1] === "[" ? sequenceLength(text, at) : 0;
      if (!length) return -1;
      at += length - 1;
    } else if (code === 0x09) width += 3;
    else if (standalone(code)) width += graphemeWidth(text[at] as string);
    else return -1;
  }
  return width;
}

/** 一段文字在终端里占的列数;控制序列不占列。 */
export function visibleWidth(text: string): number {
  const plain = plainWidth(text);
  if (plain >= 0) return plain;
  const cached = widths.get(text);
  if (cached !== undefined) return cached;
  const clean = stripTerminalSequences(text.includes("\t") ? text.replace(/\t/g, "   ") : text);
  let width = 0;
  for (const segment of graphemesOf(clean)) width += graphemeWidth(segment);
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
    for (const segment of graphemesOf(line.slice(at, textEnd))) {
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

// ---------- 样式与超链接的状态 ----------

type Link = { params: string; url: string; terminator: string };

/** OSC 8 超链接序列:对象是打开,null 是关闭,undefined 表示不是超链接序列。 */
function linkOf(code: string): Link | null | undefined {
  if (!code.startsWith("\x1b]8;")) return undefined;
  const terminator = code.endsWith("\x07") ? "\x07" : "\x1b\\";
  const body = code.slice(4, -terminator.length);
  const separator = body.indexOf(";");
  if (separator < 0) return undefined;
  const url = body.slice(separator + 1);
  return url ? { params: body.slice(0, separator), url, terminator } : null;
}

export const closeLink = (terminator: string): string => `\x1b]8;;${terminator}`;

/** 逐个处理一段文字里的控制序列。 */
function eachSequence(text: string, visit: (code: string) => void): void {
  for (let at = 0; at < text.length; ) {
    const length = sequenceLength(text, at);
    if (length) {
      visit(text.slice(at, at + length));
      at += length;
    } else at++;
  }
}

const FLAGS = [
  ["1", "bold"],
  ["2", "dim"],
  ["3", "italic"],
  ["4", "underline"],
  ["5", "blink"],
  ["7", "inverse"],
  ["8", "hidden"],
  ["9", "strike"],
] as const;
type Flag = (typeof FLAGS)[number][1];
// 关闭码 → 它关掉的属性。22 同时关粗体与暗淡。
const OFF: Record<number, readonly Flag[]> = {
  22: ["bold", "dim"],
  23: ["italic"],
  24: ["underline"],
  25: ["blink"],
  27: ["inverse"],
  28: ["hidden"],
  29: ["strike"],
};

/** 折行时要带到下一行的状态:文字属性、前景与背景色、打开着的超链接。 */
export class StyleState {
  private flags = new Set<Flag>();
  private fg: string | undefined;
  private bg: string | undefined;
  private link: Link | null = null;

  apply(code: string): void {
    const link = linkOf(code);
    if (link !== undefined) {
      this.link = link;
      return;
    }
    if (!code.endsWith("m")) return;
    // 只认纯数字与分号的样式序列;带别的字符的 m 结尾序列不动状态。
    const params = code.startsWith("\x1b[") ? code.slice(2, -1) : undefined;
    if (params === undefined || !/^[\d;]*$/.test(params)) return;
    if (params === "" || params === "0") {
      this.reset();
      return;
    }
    const parts = params.split(";");
    for (let index = 0; index < parts.length; index++) {
      const value = Number.parseInt(parts[index] as string, 10);
      if (value === 38 || value === 48) {
        // 256 色占三段,24 位色占五段。
        const span =
          parts[index + 1] === "5" && parts[index + 2] !== undefined
            ? 3
            : parts[index + 1] === "2" && parts[index + 4] !== undefined
              ? 5
              : 0;
        if (span) {
          const color = parts.slice(index, index + span).join(";");
          if (value === 38) this.fg = color;
          else this.bg = color;
          index += span - 1;
          continue;
        }
      }
      const on = FLAGS.find(([flag]) => flag === String(value));
      if (value === 0) this.reset();
      // 21 是双下划线(ECMA-48),不是关闭粗体;续行时用单下划线。
      else if (value === 21) this.flags.add("underline");
      else if (on && value >= 1 && value <= 9) this.flags.add(on[1]);
      else if (OFF[value]) for (const flag of OFF[value]) this.flags.delete(flag);
      else if (value === 39) this.fg = undefined;
      else if (value === 49) this.bg = undefined;
      else if ((value >= 30 && value <= 37) || (value >= 90 && value <= 97))
        this.fg = String(value);
      else if ((value >= 40 && value <= 47) || (value >= 100 && value <= 107))
        this.bg = String(value);
    }
  }

  /** 全部重置只清样式,不关超链接。 */
  private reset(): void {
    this.flags.clear();
    this.fg = undefined;
    this.bg = undefined;
  }

  /** 在新一行开头重新打开当前状态的序列。 */
  opening(): string {
    const codes = [
      ...FLAGS.filter(([, flag]) => this.flags.has(flag)).map(([code]) => code),
      ...(this.fg ? [this.fg] : []),
      ...(this.bg ? [this.bg] : []),
    ];
    const style = codes.length ? `\x1b[${codes.join(";")}m` : "";
    return this.link
      ? `${style}\x1b]8;${this.link.params};${this.link.url}${this.link.terminator}`
      : style;
  }

  /** 打开着的超链接的关闭序列;没有就是空串。 */
  linkClose(): string {
    return this.link ? closeLink(this.link.terminator) : "";
  }

  /** 行尾要关掉的:下划线(否则会画到填充上)与超链接(下一行开头再打开)。背景留着。 */
  lineEnd(): string {
    return (
      (this.flags.has("underline") ? "\x1b[24m" : "") +
      (this.link ? closeLink(this.link.terminator) : "")
    );
  }
}

// ---------- 折行 ----------

/** 中日韩文字:任意两个字之间都可以折行。 */
export const CJK =
  /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

/** 一段不含控制序列的文字起于 at,到下一个控制序列或末尾为止。 */
function plainEnd(text: string, at: number): number {
  let end = at;
  while (end < text.length && !sequenceLength(text, end)) end++;
  return end;
}

/** 切成词、空格串与单个中日韩字;控制序列挂在它后面第一个可见字符所在的那一段上。 */
function tokens(text: string): string[] {
  const out: string[] = [];
  let current = "";
  let kind: "space" | "word" | undefined;
  let pending = "";
  const flush = () => {
    if (current) out.push(current);
    current = "";
    kind = undefined;
  };
  for (let at = 0; at < text.length; ) {
    const length = sequenceLength(text, at);
    if (length) {
      pending += text.slice(at, at + length);
      at += length;
      continue;
    }
    const end = plainEnd(text, at);
    for (const segment of graphemesOf(text.slice(at, end))) {
      const space = segment === " ";
      // 中日韩文字之间可以在任意字后折行,所以每个字自成一段。
      if (!space && CJK.test(segment)) {
        flush();
        out.push(pending + segment);
        pending = "";
        continue;
      }
      const next = space ? "space" : "word";
      if (current && kind !== next) flush();
      current += pending + segment;
      pending = "";
      kind = next;
    }
    at = end;
  }
  // 末尾剩下的序列挂在最后一段上。
  if (pending) {
    if (current) current += pending;
    else if (out.length) out[out.length - 1] += pending;
    else current = pending;
  }
  if (current) out.push(current);
  return out;
}

/** 比一行还长的词:逐字素断开,每行开头续上样式。 */
function breakWord(word: string, width: number, state: StyleState): string[] {
  const lines: string[] = [];
  let line = state.opening();
  let used = 0;
  for (let at = 0; at < word.length; ) {
    const length = sequenceLength(word, at);
    if (length) {
      const code = word.slice(at, at + length);
      line += code;
      state.apply(code);
      at += length;
      continue;
    }
    const end = plainEnd(word, at);
    for (const segment of graphemesOf(word.slice(at, end))) {
      const w = visibleWidth(segment);
      if (used + w > width) {
        lines.push(line + state.lineEnd());
        line = state.opening();
        used = 0;
      }
      line += segment;
      used += w;
    }
    at = end;
  }
  if (line) lines.push(line);
  return lines.length ? lines : [""];
}

/** 列数可能多于字符数的字符:制表符与全部非 ASCII。 */
const WIDER_THAN_LENGTH = /[\t\x80-\uffff]/;

function wrapLine(line: string, width: number): string[] {
  if (!line) return [""];
  // 没有制表符与非 ASCII 的行,列数不会多于字符数:字符数放得下就不必去掉样式再量。
  if (line.length <= width && !WIDER_THAN_LENGTH.test(line)) return [line];
  if (visibleWidth(line) <= width) return [line];
  const wrapped: string[] = [];
  const state = new StyleState();
  let current = "";
  let used = 0;
  for (const token of tokens(line)) {
    const w = visibleWidth(token);
    // 样式常在空格处切换:空格上挂着的序列不算字。
    const blank = stripTerminalSequences(token).trim() === "";
    if (w > width && !blank) {
      // 只有续接样式的序列、还没有字的行不算一行。
      if (used > 0) wrapped.push(current + state.lineEnd());
      const broken = breakWord(token, width, state);
      wrapped.push(...broken.slice(0, -1));
      current = broken.at(-1) ?? "";
      used = visibleWidth(current);
      continue;
    }
    // 比整行还宽的空白也在这里丢掉:它前面没有字时,不为它多出一行。
    if (used + w > width && (used > 0 || blank)) {
      if (used > 0) wrapped.push(current.trimEnd() + state.lineEnd());
      const opening = state.opening();
      eachSequence(token, (code) => state.apply(code));
      // 新的一行不以空白开头。
      current = blank ? state.opening() : opening + token;
      used = blank ? 0 : w;
      continue;
    }
    current += token;
    used += w;
    eachSequence(token, (code) => state.apply(code));
  }
  if (current) wrapped.push(current);
  // 行尾的空白会让一行超出宽度,去掉。
  return wrapped.length ? wrapped.map((entry) => entry.trimEnd()) : [""];
}

/**
 * 按词折行,保留控制序列。只折行:不填充、不加背景。每行不超过 width 列;
 * 样式与超链接跨行延续,也跨过文字里原有的换行。
 */
export function wrapTextWithAnsi(text: string, width: number): string[] {
  if (!text) return [""];
  const result: string[] = [];
  const state = new StyleState();
  const lines = text.split(/\r\n|\r|\n/);
  lines.forEach((line, index) => {
    result.push(...wrapLine((result.length ? state.opening() : "") + line, width));
    // 样式状态只给下一行接续用;最后一行(多数调用只有一行)不必逐个解析序列。
    if (index < lines.length - 1) eachSequence(line, (code) => state.apply(code));
  });
  return result.length ? result : [""];
}

// ---------- 截断 ----------

const RESET = "\x1b[0m";

/** 前缀里最后还开着的超链接的关闭序列;没有开着的就是空串。 */
function openLinkClose(prefix: string): string {
  if (!prefix.includes("\x1b]8;")) return "";
  let active: Link | null = null;
  eachSequence(prefix, (code) => {
    const link = linkOf(code);
    if (link !== undefined) active = link;
  });
  return active ? closeLink((active as Link).terminator) : "";
}

/**
 * 沿文字走一遍:连续保留宽度不超过 keep 的开头;总宽度一旦超过 limit 就停。
 * 制表符按三列,保留原字符。控制序列攒着,只在后面确实保留了字符时才输出。
 */
function scan(
  text: string,
  keep: number,
  limit: number,
): { prefix: string; kept: number; seen: number; overflowed: boolean; exhausted: boolean } {
  let prefix = "";
  let pending = "";
  let kept = 0;
  let seen = 0;
  let keeping = true;
  const take = (piece: string, w: number): boolean => {
    if (keeping && kept + w <= keep) {
      prefix += pending + piece;
      kept += w;
    } else keeping = false;
    // 保留与否,攒着的序列都到此为止:已经越过的样式不带进省略号。
    pending = "";
    seen += w;
    return seen > limit;
  };
  let at = 0;
  while (at < text.length) {
    const length = sequenceLength(text, at);
    if (length) {
      pending += text.slice(at, at + length);
      at += length;
      continue;
    }
    if (text[at] === "\t") {
      if (take("\t", 3)) return { prefix, kept, seen, overflowed: true, exhausted: false };
      at++;
      continue;
    }
    let end = at;
    while (end < text.length && text[end] !== "\t" && !sequenceLength(text, end)) end++;
    for (const segment of graphemesOf(text.slice(at, end)))
      if (take(segment, graphemeWidth(segment)))
        return { prefix, kept, seen, overflowed: true, exhausted: false };
    at = end;
  }
  return { prefix, kept, seen, overflowed: false, exhausted: true };
}

/** 缺省的省略号自己用暗色:淡色的一行不会以一个亮点收尾。 */
const FAINT_ELLIPSIS = "\x1b[2m…\x1b[22m";

/**
 * 截到 maxWidth 列以内,放不下时以省略号结尾。pad 为真时用空格补到 maxWidth。
 * 截断处先关掉开着的超链接并重置样式,省略号不带原文的颜色。
 */
export function truncateToWidth(
  text: string,
  maxWidth: number,
  ellipsis = FAINT_ELLIPSIS,
  pad = false,
): string {
  if (maxWidth <= 0) return "";
  if (!text) return pad ? " ".repeat(maxWidth) : "";
  // 放得下的行占绝大多数,数一遍宽度就能原样交回。
  const plain = plainWidth(text);
  if (plain >= 0 && plain <= maxWidth) return pad ? text + " ".repeat(maxWidth - plain) : text;
  const finish = (prefix: string, prefixWidth: number, tail: string, tailWidth: number) => {
    const body = `${prefix}${openLinkClose(prefix)}${RESET}${tail ? tail + RESET : ""}`;
    return pad ? body + " ".repeat(Math.max(0, maxWidth - prefixWidth - tailWidth)) : body;
  };
  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    // 连省略号都放不下:原文放得下就原样,否则只留省略号能放下的部分。
    const textWidth = visibleWidth(text);
    if (textWidth <= maxWidth) return pad ? text + " ".repeat(maxWidth - textWidth) : text;
    const clipped = scan(ellipsis, maxWidth, Number.POSITIVE_INFINITY);
    if (clipped.kept === 0) return pad ? " ".repeat(maxWidth) : "";
    return finish("", 0, clipped.prefix, clipped.kept);
  }
  const { prefix, kept, seen, overflowed, exhausted } = scan(
    text,
    maxWidth - ellipsisWidth,
    maxWidth,
  );
  if (!overflowed && exhausted) return pad ? text + " ".repeat(Math.max(0, maxWidth - seen)) : text;
  return finish(prefix, kept, ellipsis, ellipsisWidth);
}

/**
 * 文件引用的 @ 前面可以是什么(正则片段,只看不占用,配 u 标志):行首、空白、前括号、中日韩等不写空格的文字与全角标点。
 * 拉丁字母后面的 @ 多半是邮箱。补全与附件共用,看得到候选的写法一定附得上。
 */
export const BEFORE_AT =
  "(?<=^|[\\s\\p{Lo}\\p{Ps}\\p{Pi}\\uff0c\\u3002\\u3001\\uff1b\\uff1a\\uff01\\uff1f])";
