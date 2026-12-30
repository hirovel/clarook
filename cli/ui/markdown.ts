// Markdown 渲染:marked 负责分词,这里把词元画成带样式的行。
// 流式回复每到一段字就整篇重画一次,所以没写完的围栏和公式也要画得稳。
import { Marked, type Token, Tokenizer, type Tokens } from "marked";
import { getCapabilities, hyperlink, isImageLine } from "./capabilities.js";
import type { Component } from "./component.js";
import { renderLatex } from "./latex.js";
import { stylePrefix, visibleFormatChars, visibleWidth, wrapTextWithAnsi } from "./text.js";

type Style = (text: string) => string;

export interface MarkdownTheme {
  heading: Style;
  link: Style;
  linkUrl: Style;
  code: Style;
  codeBlock: Style;
  quote: Style;
  quoteBorder: Style;
  hr: Style;
  listBullet: Style;
  bold: Style;
  italic: Style;
  strikethrough: Style;
  underline: Style;
  /**
   * 链接目标换成终端能打开的地址;返回 undefined 表示点了没去处,照普通文字画并在后面写出目标。
   * 不给时只认 http、https、mailto、file。
   */
  resolveLink?: (href: string) => string | undefined;
  /** 代码块的语法着色:返回与源码逐行对应的行。不给或返回 undefined 就整块用 codeBlock。 */
  highlightCode?: (code: string, language?: string) => string[] | undefined;
}

/**
 * 行内内容所处的样式环境。apply 给普通文字上色;
 * prefix 是重新打开这个颜色的序列:粗体、代码这类片段收尾时会重置前景色,其后要接上它。
 */
interface Ink {
  apply: Style;
  prefix: string;
}
const PLAIN: Ink = { apply: (text) => text, prefix: "" };

interface LatexToken {
  type: "latex" | "latexBlock";
  raw: string;
  text: string;
  /** 还没写完(流式途中):先显示原文。 */
  pending?: boolean;
}

function escaped(source: string, index: number): boolean {
  let slashes = 0;
  for (let at = index - 1; at >= 0 && source[at] === "\\"; at--) slashes++;
  return slashes % 2 === 1;
}
function closingAt(source: string, closing: string, from: number): number {
  let at = source.indexOf(closing, from);
  while (at >= 0 && escaped(source, at)) at = source.indexOf(closing, at + closing.length);
  return at;
}
/** 没写完的 $ 段是不是公式:含命令或运算符才算,免得把金额吞掉。 */
const mathLike = (source: string): boolean =>
  /\\[A-Za-z]+|[_^=+*/<>()[\]|±≤≥≠≈∈→⇒∞∫∑√-]/.test(source);

const DELIMITERS: readonly (readonly [string, string])[] = [
  ["$$", "$$"],
  ["\\(", "\\)"],
  ["\\[", "\\]"],
  ["$", "$"],
];

function inlineLatex(source: string): LatexToken | undefined {
  const pair = DELIMITERS.find(([open]) => source.startsWith(open));
  if (!pair) return undefined;
  const [open, close] = pair;
  if (open === "$" && /^\$\s/.test(source)) return undefined;
  const end = closingAt(source, close, open.length);
  if (end < 0) {
    const rest = source.slice(open.length);
    return open.startsWith("\\") || mathLike(rest)
      ? { type: "latex", raw: source, text: rest, pending: true }
      : undefined;
  }
  const text = source.slice(open.length, end);
  const after = source.slice(end + close.length);
  if (open === "$") {
    // 单个 $ 最容易误判:金额("$5 and $10")、环境变量("$HOME/$USER")、含代码的句子都不是公式。
    const shellName =
      /^[A-Z_][A-Z0-9_]*(?:[^A-Za-z0-9_\s])?$/.test(text) && /^[A-Za-z_][A-Za-z0-9_]*/.test(after);
    if (/\s$/.test(text) || /^\d/.test(after) || shellName || text.includes("`")) return undefined;
  }
  if (!text || text.includes("\n")) return undefined;
  return { type: "latex", raw: source.slice(0, end + close.length), text };
}

function blockLatex(source: string): LatexToken | undefined {
  const closed =
    /^ {0,3}\$\$[ \t]*\n?([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source) ??
    /^ {0,3}\\\[[ \t]*\n?([\s\S]*?)\\\][ \t]*(?:\n|$)/.exec(source);
  if (closed?.[1]) return { type: "latexBlock", raw: closed[0], text: closed[1].trim() };
  const bracket = /^ {0,3}\\\[[ \t]*\n?([\s\S]*)$/.exec(source);
  if (bracket)
    return { type: "latexBlock", raw: bracket[0], text: bracket[1] as string, pending: true };
  const dollars = /^ {0,3}\$\$[ \t]*\n?([\s\S]*)$/.exec(source);
  if (dollars?.[1] && mathLike(dollars[1]))
    return { type: "latexBlock", raw: dollars[0], text: dollars[1], pending: true };
  return undefined;
}

/** 删除线只认成对的两个波浪号,而且紧贴文字。单个波浪号常见于"~5 分钟"这样的写法。 */
const STRIKE = /^(~~)(?=[^\s~])((?:\\.|[^\\])*?(?:\\.|[^\s~\\]))\1(?=[^~]|$)/;
/** 裸网址到空白或中日韩标点为止;路径里的中文可以是地址的一部分,标点几乎不会。 */
const URL_STOP =
  /[\s\u3001-\u3003\u3008-\u3011\u3014-\u301f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65“”]/u;
const CJK = String.raw`[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]`;
/** 主机或端口后面直接跟中日韩文字:后面的是正文。含点的剩余部分可能是国际化域名,不切。 */
const HOST_THEN_TEXT = new RegExp(
  String.raw`^((?:https?://|ftp://|www\.)(?:[\w.-]*[\w-]|\[[\da-f:.]+\])(?::\d+)?)${CJK}[^\s./?#]*(?:[/?#]|$)`,
  "iu",
);
/** 没有配对的右括号后面直接跟中日韩文字:括号属于正文。 */
const PAREN_THEN_TEXT = new RegExp(String.raw`^([^()]*(?:\([^()]*\)[^()]*)*)\)${CJK}`, "u");
class StrictTokenizer extends Tokenizer {
  override url(source: string): Tokens.Link | undefined {
    // 先截到终点再认:连着写的许多网址不必每次都扫到段尾。
    const stop = source.search(URL_STOP);
    const token = super.url(stop < 0 ? source : source.slice(0, stop));
    if (!token) return undefined;
    const url = (HOST_THEN_TEXT.exec(token.raw) ?? PAREN_THEN_TEXT.exec(token.raw))?.[1];
    return url === undefined ? token : super.url(url);
  }

  override del(source: string): Tokens.Del | undefined {
    const match = STRIKE.exec(source);
    if (!match) return undefined;
    const text = match[2] as string;
    return { type: "del", raw: match[0], text, tokens: this.lexer.inlineTokens(text) };
  }
}

const parser = new Marked();
parser.setOptions({ tokenizer: new StrictTokenizer() });
parser.use({
  extensions: [
    {
      name: "latexBlock",
      level: "block",
      start(source: string) {
        // 只用来截断当前段落,段落到空行为止:不往后看,否则每一段都把剩下的全文扫一遍。
        const end = source.indexOf("\n\n");
        const paragraph = end < 0 ? source : source.slice(0, end);
        const match = /(?:^|\n) {0,3}(?:\$\$|\\\[)/.exec(paragraph);
        return match ? match.index + (match[0].startsWith("\n") ? 1 : 0) : undefined;
      },
      tokenizer: blockLatex,
    },
    {
      name: "latex",
      level: "inline",
      start(source: string) {
        const found = ["$", "\\(", "\\["]
          .map((mark) => source.indexOf(mark))
          .filter((at) => at >= 0);
        return found.length ? Math.min(...found) : undefined;
      },
      tokenizer: inlineLatex,
    },
  ],
});

/**
 * 流式途中,结束围栏可能只到了一半(三个反引号只到了一两个),分词器会把它当成代码的最后一行。
 * 去掉这半截,代码块里不会闪出一行多余的反引号。
 */
function dropHalfFence(tokens: Token[]): void {
  const token = tokens[tokens.length - 1];
  if (token?.type === "list") {
    const items = (token as Tokens.List).items;
    dropHalfFence(items[items.length - 1]?.tokens ?? []);
    return;
  }
  if (token?.type === "blockquote") {
    dropHalfFence((token as Tokens.Blockquote).tokens ?? []);
    return;
  }
  if (token?.type !== "code") return;
  const fence = /^(`{3,}|~{3,})/.exec(token.raw)?.[1];
  const last = token.raw.split("\n").pop();
  if (!fence || !last || last.length >= fence.length) return;
  if (last !== (fence[0] as string).repeat(last.length)) return;
  const code = token as Tokens.Code;
  code.text = code.text.slice(0, -last.length).replace(/\n$/, "");
}

/** 表格单元格折行后,除最后一行外每行末尾收掉样式,免得染到右边的列。 */
const CELL_RESET = "\x1b[22;23;24;25;27;28;29;39m";
const LONGEST_UNBROKEN = 30;
/** 表格两列之间空这么多格。 */
const COLUMN_GAP = 2;

/** 代码行折行后接着缩在自己的缩进里,不回到行首;缩得太深时留出一半宽度。 */
function hangCode(line: string, width: number): string[] {
  // 整行着色时颜色序列在缩进前面:数空格时跳过,再接回正文。
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 匹配的就是颜色序列。
  const head = /^(?: |\x1b\[[0-9;]*m)+/.exec(line)?.[0] ?? "";
  const styles = head.replaceAll(" ", "");
  const lead = " ".repeat(head.length - styles.length);
  if (!lead || line.includes("\n") || lead.length > width / 2) return wrapTextWithAnsi(line, width);
  return wrapTextWithAnsi(styles + line.slice(head.length), width - lead.length).map(
    (part) => lead + part,
  );
}
/**
 * 正文里有这些写法时,后面到的字可能改变前面已经画好的块,只能整篇重画:引用式链接的定义对全文生效;
 * 没闭合的块级公式等着后面的收尾;分词器把 a、pre、code、kbd、script 标签的开合状态带到后面的块。
 */
const REACHES_BACK = /<\/?(?:a|pre|code|kbd|script)\b|\]:|^ {0,3}(?:\$\$|\\\[)/im;

/**
 * 从头数起有多少个词元已经定稿:停在一个空行上,而且空行后面至少还有两个块。
 * 块延伸到哪里由它后面第一行决定(列表看下一行是不是又一项),后面有两个块时那一行必定已经写完。
 */
function settledTokens(tokens: readonly Token[]): number {
  let after = 0;
  for (let at = tokens.length - 1; at >= 0; at--) {
    if (tokens[at]?.type !== "space") after++;
    else if (after >= 2) return at + 1;
  }
  return 0;
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

const withoutComments = (html: string) => html.replace(/<!--[\s\S]*?-->/g, "");

/** 缺省只把这几种协议做成链接;相对路径之类的目标终端打不开。 */
export const openableLink = (href: string): string | undefined =>
  /^(https?|mailto|file):/i.test(href) ? href : undefined;

export class Markdown implements Component {
  private cache: { text: string; width: number; lines: string[] } | undefined;
  /** 上一次画出的每个逻辑行折行补齐后的结果。流式回复每帧整篇重画,没变的行(包括着色过的代码行)直接取用。 */
  private wrapped: { width: number; lines: Map<string, string[]> } | undefined;
  /**
   * 已经定稿的开头:后面再到多少字都不会变,它的行直接沿用,每帧只分词和画后面的部分。
   * 正文不是接着上一次往后长、宽度变了或 invalidate 时作废:它定稿靠的是后面已有的两块,
   * 扩展的 markdownTransform 可能把那两块抽掉。
   */
  private settled: { source: string; width: number; rows: string[] } | undefined;
  /** 上一次画的整篇正文。 */
  private drawn = "";
  private readonly base: Ink;

  constructor(
    private text: string,
    private readonly paddingX: number,
    private readonly paddingY: number,
    private readonly theme: MarkdownTheme,
    /** 普通文字的颜色。 */
    style: { color?: Style } = {},
  ) {
    this.base = style.color ? { apply: style.color, prefix: stylePrefix(style.color) } : PLAIN;
  }

  setText(text: string): void {
    this.text = text;
    this.cache = undefined;
  }
  invalidate(): void {
    this.cache = undefined;
    this.wrapped = undefined;
    this.settled = undefined;
  }

  render(width: number): string[] {
    if (this.cache?.text === this.text && this.cache.width === width) return this.cache.lines;
    const lines = this.text.trim() ? this.draw(width) : [];
    this.cache = { text: this.text, width, lines };
    return lines;
  }

  private draw(width: number): string[] {
    const inner = Math.max(1, width - this.paddingX * 2);
    const source = this.text.replace(/\t/g, "   ").replace(/\r\n?/g, "\n");
    if (this.settled?.width !== width || !source.startsWith(this.drawn)) this.settled = undefined;
    this.drawn = source;
    let rest = source.slice(this.settled?.source.length ?? 0);
    const whole = REACHES_BACK.test(rest);
    if (whole) {
      this.settled = undefined;
      rest = source;
    }
    const tokens = parser.lexer(rest);
    dropHalfFence(tokens);
    const margin = " ".repeat(this.paddingX);
    const blank = Array.from({ length: this.paddingY }, () => " ".repeat(width));
    const body = this.settled?.rows.slice() ?? [];
    const settling = whole ? 0 : settledTokens(tokens);
    const previous = this.wrapped?.width === width ? this.wrapped.lines : undefined;
    const reused = new Map<string, string[]>();
    tokens.forEach((token, i) => {
      if (i === settling && i > 0) this.settle(source, tokens.slice(0, i), width, body);
      for (const line of this.block(token, inner, tokens[i + 1]?.type, undefined)) {
        if (isImageLine(line)) {
          body.push(line);
          continue;
        }
        let out = reused.get(line) ?? previous?.get(line);
        if (!out) {
          out = hangCode(line, inner).map((wrapped) => {
            const padded = margin + wrapped + margin;
            return padded + " ".repeat(Math.max(0, width - visibleWidth(padded)));
          });
        }
        reused.set(line, out);
        body.push(...out);
      }
    });
    this.wrapped = { width, lines: reused };
    const lines = [...blank, ...body, ...blank];
    return lines.length ? lines : [""];
  }

  /** 把刚画完的开头记成定稿;词元的原文拼不回正文时(分词器改写过)不记。 */
  private settle(source: string, tokens: readonly Token[], width: number, rows: string[]): void {
    const text = (this.settled?.source ?? "") + tokens.map((token) => token.raw).join("");
    if (source.startsWith(text)) this.settled = { source: text, width, rows: rows.slice() };
  }

  /** 一个块级词元画成若干行(还没按宽度折行)。next 是下一个词元的类型,决定块后要不要空一行。 */
  private block(
    token: Token,
    width: number,
    next: string | undefined,
    ink: Ink | undefined,
  ): string[] {
    const theme = this.theme;
    const gap = next && next !== "space" ? [""] : [];
    switch (token.type) {
      case "heading": {
        const heading = token as Tokens.Heading;
        const style: Style =
          heading.depth === 1
            ? (text) => theme.heading(theme.bold(theme.underline(text)))
            : (text) => theme.heading(theme.bold(text));
        const text = this.inline(heading.tokens, { apply: style, prefix: stylePrefix(style) });
        // 一二级标题靠样式区分;三级起保留井号,否则与加粗的正文分不开。
        const mark = heading.depth >= 3 ? style(`${"#".repeat(heading.depth)} `) : "";
        return [mark + text, ...gap];
      }
      case "paragraph":
        return [
          this.inline((token as Tokens.Paragraph).tokens, ink),
          ...(next && next !== "list" && next !== "space" ? [""] : []),
        ];
      case "text":
        return [this.inline([token], ink)];
      case "latexBlock": {
        const latex = token as unknown as LatexToken;
        const drawn = latex.pending ? undefined : renderLatex(latex.text, { display: true });
        return [...(drawn ?? latex.raw.trim()).split("\n").map(this.base.apply), ...gap];
      }
      case "code": {
        const code = token as Tokens.Code;
        // 代码会被复制去执行:藏着的字符写成编号。正文不动,阿拉伯文与希伯来文要用到其中几个。
        const text = visibleFormatChars(code.text);
        const body =
          theme.highlightCode?.(text, code.lang) ?? text.split("\n").map(theme.codeBlock);
        return [...body.map((line) => `  ${line}`), ...gap];
      }
      case "list":
        return this.list(token as Tokens.List, 0, width, ink);
      case "table":
        return this.table(token as Tokens.Table, width, gap, ink);
      case "blockquote": {
        const style: Style = (text) => theme.quote(theme.italic(text));
        const prefix = stylePrefix(style);
        const inner = Math.max(1, width - 2);
        const children = (token as Tokens.Blockquote).tokens;
        const quoted = children.flatMap((child, i) =>
          this.block(child, inner, children[i + 1]?.type, { apply: (text) => text, prefix }),
        );
        while (quoted[quoted.length - 1] === "") quoted.pop();
        const lines = quoted.flatMap((line) =>
          // 行内的重置会把引用的颜色一起收掉,在每个重置之后接上。
          hangCode(
            style(prefix ? line.replaceAll("\x1b[0m", `\x1b[0m${prefix}`) : line),
            inner,
          ).map((wrapped) => theme.quoteBorder("│ ") + wrapped),
        );
        return [...lines, ...gap];
      }
      case "hr":
        return [theme.hr("─".repeat(Math.min(width, 80))), ...gap];
      case "html": {
        // HTML 注释在渲染后的 Markdown 里不可见,终端里同样不显示;只剩注释的块整块不占行。
        const text = withoutComments((token as Tokens.HTML).raw).trim();
        return text ? [this.base.apply(text)] : [];
      }
      case "space":
        return [""];
      default:
        return "text" in token && typeof token.text === "string" ? [token.text] : [];
    }
  }

  private inline(tokens: Token[] | undefined, given: Ink | undefined): string {
    const ink = given ?? this.base;
    const theme = this.theme;
    const plain = (text: string) => text.split("\n").map(ink.apply).join("\n");
    let out = "";
    for (const token of tokens ?? []) {
      switch (token.type) {
        case "latex": {
          const latex = token as unknown as LatexToken;
          out += plain((latex.pending ? undefined : renderLatex(latex.text)) ?? latex.raw);
          break;
        }
        case "text": {
          const text = token as Tokens.Text;
          out += text.tokens?.length ? this.inline(text.tokens, ink) : plain(text.text);
          break;
        }
        case "paragraph":
          out += this.inline((token as Tokens.Paragraph).tokens, ink);
          break;
        case "strong":
          out += theme.bold(this.inline((token as Tokens.Strong).tokens, ink)) + ink.prefix;
          break;
        case "em":
          out += theme.italic(this.inline((token as Tokens.Em).tokens, ink)) + ink.prefix;
          break;
        case "del":
          out += theme.strikethrough(this.inline((token as Tokens.Del).tokens, ink)) + ink.prefix;
          break;
        case "codespan":
          out += theme.code((token as Tokens.Codespan).text) + ink.prefix;
          break;
        case "link": {
          const link = token as Tokens.Link;
          const text = this.inline(link.tokens, ink);
          const url = theme.resolveLink ? theme.resolveLink(link.href) : openableLink(link.href);
          const clickable = url !== undefined && getCapabilities().hyperlinks;
          const address = link.href.startsWith("mailto:") ? link.href.slice(7) : link.href;
          // 可点时不写地址;否则把地址写在后面,除非链接文字本身就是地址。
          const target =
            clickable || link.text === link.href || link.text === address
              ? ""
              : theme.linkUrl(` (${link.href})`);
          // 没有去处的链接不画成链接样式,免得看起来能点。
          if (url === undefined) out += text + target;
          else {
            const styled = theme.link(theme.underline(text));
            out += (clickable ? hyperlink(styled, url) : styled) + target;
          }
          out += ink.prefix;
          break;
        }
        case "br":
          out += "\n";
          break;
        case "html":
          out += plain(withoutComments((token as Tokens.HTML).raw));
          break;
        default:
          if ("text" in token && typeof token.text === "string") out += plain(token.text);
      }
    }
    while (ink.prefix && out.endsWith(ink.prefix)) out = out.slice(0, -ink.prefix.length);
    return out;
  }

  private list(list: Tokens.List, depth: number, width: number, ink: Ink | undefined): string[] {
    const lines: string[] = [];
    const indent = "    ".repeat(depth);
    const start = typeof list.start === "number" ? list.start : 1;
    list.items.forEach((item, i) => {
      const marker = `${list.ordered ? `${start + i}. ` : "- "}${item.task ? `[${item.checked ? "x" : " "}] ` : ""}`;
      // 符号收尾时会重置前景色;在引用里要把引用的颜色接回来。
      const first = indent + this.theme.listBullet(marker) + (ink?.prefix ?? "");
      const rest = indent + " ".repeat(visibleWidth(marker));
      const inner = Math.max(1, width - visibleWidth(first));
      let started = false;
      for (const child of item.tokens) {
        if (child.type === "list") {
          lines.push(...this.list(child as Tokens.List, depth + 1, width, ink));
          started = true;
          continue;
        }
        for (const line of this.block(child, inner, undefined, ink))
          for (const wrapped of hangCode(line, inner)) {
            lines.push((started ? rest : first) + wrapped);
            started = true;
          }
      }
      if (!started) lines.push(first);
      if (list.loose && i < list.items.length - 1) lines.push("");
    });
    return lines;
  }

  /**
   * 列宽分配:放得下就用各列的自然宽度;放不下时,每列先保证最长的词不被拆开(上限 30),
   * 剩余宽度按各列还差多少成比例分;连最长的词都保证不了时,每列至少 1,再按词长成比例分。
   */
  private columnWidths(natural: number[], longest: number[], forCells: number): number[] {
    const count = natural.length;
    let minimum = longest;
    if (sum(minimum) > forCells) {
      const spare = forCells - count;
      const weights = longest.map((width) => Math.max(0, width - 1));
      const total = sum(weights);
      minimum = weights.map((weight) => 1 + (total > 0 ? Math.floor((weight / total) * spare) : 0));
      for (let i = 0, left = forCells - sum(minimum); left > 0 && i < count; i++, left--)
        (minimum[i] as number)++;
    }
    if (sum(natural) <= forCells)
      return natural.map((width, i) => Math.max(width, minimum[i] as number));
    const wants = natural.map((width, i) => Math.max(0, width - (minimum[i] as number)));
    const wanted = sum(wants);
    const extra = Math.max(0, forCells - sum(minimum));
    const widths = minimum.map(
      (width, i) => width + (wanted > 0 ? Math.floor(((wants[i] as number) / wanted) * extra) : 0),
    );
    let left = forCells - sum(widths);
    for (let grew = true; left > 0 && grew; ) {
      grew = false;
      for (let i = 0; i < count && left > 0; i++) {
        if ((widths[i] as number) >= (natural[i] as number)) continue;
        (widths[i] as number)++;
        left--;
        grew = true;
      }
    }
    return widths;
  }

  private table(table: Tokens.Table, width: number, gap: string[], ink: Ink | undefined): string[] {
    const count = table.header.length;
    if (count === 0) return [];
    const forCells = width - COLUMN_GAP * (count - 1);
    // 窄到每列一格都不够:不画表格,原样显示源文。
    if (forCells < count) return [...(table.raw ? wrapTextWithAnsi(table.raw, width) : []), ...gap];
    const rows = [table.header, ...table.rows].map((row) =>
      row.map((cell) => this.inline(cell.tokens, ink)),
    );
    const natural = Array.from({ length: count }, () => 0);
    const longest = Array.from({ length: count }, () => 1);
    for (const row of rows)
      row.forEach((text, i) => {
        natural[i] = Math.max(natural[i] ?? 0, visibleWidth(text));
        const word = Math.max(0, ...text.split(/\s+/).filter(Boolean).map(visibleWidth));
        longest[i] = Math.max(longest[i] ?? 1, Math.min(word, LONGEST_UNBROKEN));
      });
    const widths = this.columnWidths(natural, longest, forCells);
    const rule = this.theme.hr("─".repeat(sum(widths) + COLUMN_GAP * (count - 1)));
    const prefix = ink?.prefix ?? "";
    const draw = (row: string[], style: Style): string[] => {
      const cells = row.map((text, i) => {
        const wrapped = wrapTextWithAnsi(text, Math.max(1, widths[i] as number));
        return wrapped.map(
          (line, at) => `${line}${at < wrapped.length - 1 ? CELL_RESET : ""}${prefix}`,
        );
      });
      const height = Math.max(...cells.map((cell) => cell.length));
      return Array.from({ length: height }, (_, at) => {
        const parts = cells.map((cell, i) => {
          const text = cell[at] ?? "";
          const room = Math.max(0, (widths[i] as number) - visibleWidth(text));
          const align = table.align[i];
          const left = align === "right" ? room : align === "center" ? Math.floor(room / 2) : 0;
          return style(" ".repeat(left) + text + " ".repeat(room - left));
        });
        return parts.join(" ".repeat(COLUMN_GAP));
      });
    };
    const [header = [], ...body] = rows.map((row, i) =>
      draw(row, i === 0 ? this.theme.bold : (text) => text),
    );
    // 每行都是一行高时靠列对齐就读得清;有单元格折行时行与行才需要一条线分开。
    const tall = body.some((row) => row.length > 1);
    return [
      ...header,
      rule,
      ...body.flatMap((row, i) => (tall && i > 0 ? [rule, ...row] : row)),
      ...gap,
    ];
  }
}
