// 文本度量、折行与截断。宽度按表核对;切分与截断用逐字素走一遍的朴素写法核对;
// 样式有没有跟着字走,交给 xterm 判断:折行前后每个字在终端里的样式相同。
import { expect, it } from "vitest";
import {
  CJK,
  graphemes,
  graphemesOf,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "../cli/ui/text.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

const ESC = "\x1b";
/** 文字与它占的列数。 */
const WIDTHS: readonly (readonly [string, number])[] = [
  ["", 0],
  ["plain ascii text", 16],
  ["tab\there", 10],
  ["中文回复", 8],
  ["ひらがな 한국어 ｆｕ ﾊﾝｶｸ", 8 + 1 + 6 + 1 + 4 + 1 + 4],
  ["😀", 2],
  ["👨‍👩‍👧‍👦", 2],
  ["👍🏽", 2],
  ["❤️", 2],
  ["✈", 1],
  ["🇨🇳", 2],
  ["🇺", 2],
  ["1️⃣", 2],
  ["e\u0301", 1],
  ["ไทย", 3],
  ["ส\u0e33", 2],
  ["zero\u200bwidth\u2060join\ufeffbom", 16],
  ["┌──┐ ▪ › » ≈ ✓ ● █", 18],
  ["𝔘𝔫𝔦 𐍈", 5],
  ["\x01\x02\x7f", 0],
  [`${ESC}[1mbold${ESC}[22m ${ESC}[38;2;1;2;3m中${ESC}[39m`, 7],
  [`${ESC}]8;;https://example.test${ESC}\\text${ESC}]8;;${ESC}\\`, 4],
  [`${ESC}]0;title\x07 done`, 5],
  [`${ESC}_pi:c\x07x${ESC}_y${ESC}\\`, 1],
  [`${ESC}[2K${ESC}[1G${ESC}[3;4Hmoved`, 5],
  // 没写完的序列不是序列:它后面的字照常算。
  [`${ESC}[38;2;1 no`, 10],
  [`${ESC} and ${ESC}] osc`, 10],
];

const STYLED = [
  "",
  "plain ascii text that wraps a few times",
  "tab\there\tand\tthere",
  "中文回复也要保持宽度不变,标点也在里面。",
  "中文和English混排的句子，后面还有一段比较长的文字用来折行。",
  "emoji 😀 👨‍👩‍👧‍👦 👍🏽 ❤️ ✈ 🇨🇳 🇺 1️⃣ done",
  "combining é ǟ क्षि நி ไทย สำ",
  "averyveryveryverylongwordwithoutanyspacesthatmustbebroken and then short ones",
  "   leading spaces and    multiple   inner spaces   and trailing   ",
  "a".repeat(90),
  "宽".repeat(30),
  `${ESC}[1;4mbold underlined words that keep going past the edge${ESC}[0m and plain words after`,
  `${ESC}[48;5;236m${ESC}[38;5;214mcolored background text that wraps${ESC}[49m${ESC}[39m done`,
  `${ESC}[38;2;162;115;243m中文带颜色${ESC}[39m再接${ESC}[48;2;1;2;3m背景${ESC}[49m然后普通`,
  `see ${ESC}]8;;https://example.test/a${ESC}\\the linked words run on and on${ESC}]8;;${ESC}\\ then more`,
  `bel link ${ESC}]8;id=1;https://example.test\x07linked text long enough to wrap${ESC}]8;;\x07 tail`,
  `first ${ESC}[3mitalic starts\nsecond line still italic${ESC}[23m\r\nthird\rfourth`,
  `${ESC}[31mred${ESC}[1m bold${ESC}[22;39m off ${ESC}[9mstrike${ESC}[29m ${ESC}[7minverse${ESC}[27m ${ESC}[2mdim${ESC}[22m ${ESC}[4:3mx`,
  `${ESC}[91;104mbright words over bright${ESC}[m reset by an empty code${ESC}[1m and ${ESC}[21mdouble underline goes on`,
  `${ESC}[4mhttps://example.test/an/unbreakable/underlined/address${ESC}[24m`,
  `            ${ESC}[1m            ${ESC}[22mwide blank first`,
  `trailing sequence only${ESC}[0m`,
  `${ESC}[38;2;10;20;30m`,
];

/** 把若干行画进终端,取出每个看得见的字与它的样式。每行之后复位,和渲染器的做法一样。 */
async function ink(lines: string[]): Promise<string[]> {
  const terminal = new VirtualTerminal(220, lines.length + 8);
  terminal.write(lines.map((line) => `${line}${ESC}[0m`).join("\r\n"));
  return (await terminal.cells()).flatMap((row) =>
    row.filter((cell) => cell.chars.trim()).map((cell) => `${cell.chars} ${cell.style}`),
  );
}
/** 逐个字素与它起始的列。 */
function columns(text: string): { segment: string; at: number; width: number }[] {
  let at = 0;
  return Array.from(graphemes.segment(stripTerminalSequences(text)), ({ segment }) => {
    const width = visibleWidth(segment);
    at += width;
    return { segment, at: at - width, width };
  });
}
const clip = (text: string, room: number): string => {
  const parts = columns(text);
  const stop = parts.findIndex((part) => part.at + part.width > room);
  return (stop < 0 ? parts : parts.slice(0, stop)).map((part) => part.segment).join("");
};

it("measures widths and cuts by column without losing the style of what is kept", async () => {
  for (const [text, width] of WIDTHS)
    expect([text, visibleWidth(text)], JSON.stringify(text)).toEqual([text, width]);
  expect(stripTerminalSequences(WIDTHS.map(([text]) => text).join("|"))).toBe(
    `|plain ascii text|tab\there|中文回复|ひらがな 한국어 ｆｕ ﾊﾝｶｸ|😀|👨‍👩‍👧‍👦|👍🏽|❤️|✈|🇨🇳|🇺|1️⃣|e\u0301|ไทย|ส\u0e33|zero\u200bwidth\u2060join\ufeffbom|┌──┐ ▪ › » ≈ ✓ ● █|𝔘𝔫𝔦 𐍈|\x01\x02\x7f|bold 中|text| done|x|moved|${ESC}[38;2;1 no|${ESC} and ${ESC}] osc`,
  );
  for (const text of STYLED) {
    const parts = columns(text);
    const width = visibleWidth(text);
    const whole = await ink([text]);
    const drawn = parts.filter((part) => part.segment.trim());
    // 起点与长度覆盖:行首、中段、跨过行尾、落在宽字符中间、零与负长度。
    for (const start of [0, 1, 2, 5, Math.max(0, width - 3), width + 2])
      for (const length of [-1, 0, 1, 2, 7, 10, width + 5])
        for (const strict of [false, true]) {
          const kept = (part: { at: number; width: number }) =>
            length > 0 &&
            part.at >= start &&
            part.at < start + length &&
            (!strict || part.at + part.width <= start + length);
          const cut = sliceByColumn(text, start, length, strict);
          const context = `${JSON.stringify(text)} @${start}+${length} strict=${strict}`;
          expect(stripTerminalSequences(cut), context).toBe(
            parts
              .filter(kept)
              .map((part) => part.segment)
              .join(""),
          );
          // xterm 按码位分格:一个字素占好几格的文字只比内容。
          if (length === 7 && strict && drawn.length === whole.length)
            expect(await ink([cut]), context).toEqual(
              whole.filter((_, index) => kept(drawn[index] as (typeof drawn)[number])),
            );
        }
  }
  // 字素的快路只把复杂片段交给分词器:切口落在组合符、变体选择符、连接符旁边时,结果仍与整段分词相同。
  const edges = [
    "·\u0301x·",
    "a\u200d✓\ufe0f·b",
    "✓\ufe0f✓✓\u20e3",
    "ｶﾞ·ก\u0e33·",
    "─\u2028─\u00ad─",
    "д\u0483д·é·e\u0301",
    "中\u3099文·👍🏽·🇨🇳",
  ];
  for (const text of [...STYLED.map(stripTerminalSequences), ...edges])
    expect([...graphemesOf(text)], JSON.stringify(text)).toEqual(
      Array.from(graphemes.segment(text), (each) => each.segment),
    );
});

it("wraps at words and between CJK characters, filling each line and keeping every style", async () => {
  for (const text of STYLED) {
    const whole = await ink([text.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n")]);
    for (const width of [3, 5, 8, 13, 20, 40, 200]) {
      const lines = wrapTextWithAnsi(text, width);
      const context = `${JSON.stringify(text)} wrap ${width}: ${JSON.stringify(lines)}`;
      for (const line of lines) expect(visibleWidth(line), context).toBeLessThanOrEqual(width);
      expect(await ink(lines), context).toEqual(whole);
      // 行要填满:下一个词(或下一个中日韩字)放得进来,就不该折到下一行。
      if (/[\r\n]/.test(text)) continue;
      let rest = stripTerminalSequences(text);
      lines.forEach((line, index) => {
        const plain = stripTerminalSequences(line);
        // 折下来的行不以空格开头,也不凭空多出空行(制表符由调用者先换成空格,不在此列)。
        if (index > 0 && !text.includes("\t")) expect(plain, context).toMatch(/^\S/);
        // 折行处的空白已经去掉;整行都是空白的行没有可比的词。
        expect(rest.startsWith(plain) || rest.trimStart().startsWith(plain), context).toBe(true);
        if (!rest.startsWith(plain)) rest = rest.trimStart();
        rest = rest.slice(plain.length);
        const next = /^\s*/.exec(rest)?.[0] ?? "";
        const word = [...rest.slice(next.length)];
        const stop = word.findIndex((char, i) => i > 0 && (/\s/.test(char) || CJK.test(char)));
        const unit = CJK.test(word[0] ?? "")
          ? (word[0] as string)
          : word.slice(0, stop < 0 ? undefined : stop).join("");
        if (plain.trim() && index < lines.length - 1)
          expect(visibleWidth(plain + next + unit), context).toBeGreaterThan(width);
      });
    }
  }
  // 折行处的样子:空白不带到下一行,长词从新的一行开始逐字断,原有换行与空行保留。
  expect(wrapTextWithAnsi("one two  three", 7)).toEqual(["one two", "three"]);
  expect(wrapTextWithAnsi("go abcdefghij ok", 4)).toEqual(
    ["go ", "abcd", "efgh", "ij", "ok"].map((s) => s.trimEnd()),
  );
  expect(wrapTextWithAnsi("中文abc字", 5)).toEqual(["中文", "abc字"]);
  expect(wrapTextWithAnsi("a\r\n\r\nb\rc", 10)).toEqual(["a", "", "b", "c"]);
  // 下划线与超链接在行尾关掉、下一行再打开;背景留到行尾,由补齐的空白接着用。
  expect(wrapTextWithAnsi(`${ESC}[4;44mone two${ESC}[0m`, 3)).toEqual([
    `${ESC}[4;44mone${ESC}[24m`,
    `${ESC}[4;44mtwo${ESC}[0m`,
  ]);
  const link = (text: string) => `${ESC}]8;;https://a.test\x07${text}${ESC}]8;;\x07`;
  expect(wrapTextWithAnsi(link("one two"), 3)).toEqual([link("one"), link("two")]);
});

it("truncates to a width with an ellipsis that does not take the color of the text", async () => {
  for (const text of STYLED.map((each) => each.replace(/[\r\n]+/g, " ")))
    for (const width of [-1, 0, 1, 2, 3, 4, 8, 20, 80, 200])
      for (const ellipsis of ["...", "…", "", " [more]", `${ESC}[2m…${ESC}[22m`, "宽"])
        for (const pad of [false, true]) {
          const cut = truncateToWidth(text, width, ellipsis, pad);
          const context = `${JSON.stringify(text)} truncate ${width} ${JSON.stringify(ellipsis)} pad=${pad}`;
          const tail = visibleWidth(ellipsis);
          const plain =
            width <= 0
              ? ""
              : visibleWidth(text) <= width
                ? stripTerminalSequences(text)
                : tail >= width
                  ? clip(ellipsis, width)
                  : clip(text, width - tail) + stripTerminalSequences(ellipsis);
          const fill = pad ? " ".repeat(Math.max(0, width - visibleWidth(plain))) : "";
          expect(stripTerminalSequences(cut), context).toBe(plain + fill);
        }
  // 样式:留下的字和原文一样,省略号与其后的字不带原文的颜色,开着的超链接先关掉。
  const text = `${ESC}[1;31mred and bold words${ESC}[0m`;
  const drawn = await ink([`${truncateToWidth(text, 8, "…")}x`]);
  expect(drawn.slice(0, -2)).toEqual((await ink([text])).slice(0, 6));
  expect(drawn.slice(-2)).toEqual(await ink(["…x"]));
  expect(truncateToWidth(`${ESC}]8;;https://a.test\x07linked words`, 5)).toBe(
    `${ESC}]8;;https://a.test\x07link${ESC}]8;;\x07${ESC}[0m${ESC}[2m…${ESC}[22m${ESC}[0m`,
  );
  expect(truncateToWidth("plain", 2)).toBe(`p${ESC}[0m${ESC}[2m…${ESC}[22m${ESC}[0m`);
});
