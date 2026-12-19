// 自己的文本度量与此前使用的界面库对照:同一批语料,逐项结果相同。库在迁移期间只作基准。
import * as reference from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import {
  graphemes,
  graphemesOf,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "../cli/ui/text.js";

const ESC = "\x1b";
const CORPUS = [
  "",
  "plain ascii text",
  "tab\there\tand\tthere",
  "中文回复也要保持宽度不变",
  "ひらがな カタカナ 한국어 ｆｕｌｌ ﾊﾝｶｸ",
  "emoji 😀 👨‍👩‍👧‍👦 👍🏽 ❤️ ✈ ☂️ 🇨🇳 🇺 1️⃣",
  "combining é ǟ क्षि நி ำ ไทย สำ",
  "zero​width‍join﻿bom ­ soft",
  `${ESC}[1mbold${ESC}[22m ${ESC}[38;2;162;115;243mviolet${ESC}[39m tail`,
  `${ESC}[38;2;1;2;3m中${ESC}[39m文${ESC}[1m粗${ESC}[22m体 mixed 😀`,
  `link ${ESC}]8;;https://example.test${ESC}\\text${ESC}]8;;${ESC}\\ after`,
  `osc bel ${ESC}]0;title\x07 done`,
  `apc ${ESC}_pi:c\x07 marker ${ESC}_x${ESC}\\ end`,
  `cursor ${ESC}[2K${ESC}[1G${ESC}[3;4H moved`,
  `unterminated ${ESC}[38;2;1 no end`,
  `lone escape ${ESC} and ${ESC}] unterminated osc`,
  "┌──────────┐ │ box ├───▶ ▪ › » └ ≈ ✓ ✗ ● ○ ▏ █",
  "control \x01\x02 chars \x7f and \r return",
  "𝔘𝔫𝔦𝔠𝔬𝔡𝔢 𝒶𝓈𝓉𝓇𝒶𝓁 𐍈 surrogate pairs",
  "a".repeat(200),
  "宽".repeat(60),
  // 折行与截断要续接的状态:跨行的粗体与下划线、背景、256 色、重置、超链接、原有换行。
  `${ESC}[1;4mbold underlined words that keep going past the edge${ESC}[0m and plain words after the reset`,
  `${ESC}[48;5;236m${ESC}[38;5;214mcolored background text that wraps across several lines${ESC}[49m${ESC}[39m done`,
  `see ${ESC}]8;;https://example.test/a/very/long/path${ESC}\\the linked words run on and on and on${ESC}]8;;${ESC}\\ then more`,
  `bel link ${ESC}]8;id=1;https://example.test\x07linked text that is long enough to wrap\x07 tail`,
  `first line ${ESC}[3mitalic starts\nsecond line still italic${ESC}[23m\r\nthird\rfourth`,
  `${ESC}[31mred${ESC}[1m bold${ESC}[22;39m off ${ESC}[9mstrike${ESC}[29m ${ESC}[7minverse${ESC}[27m ${ESC}[2mdim${ESC}[21m x`,
  "averyveryveryverylongwordwithoutanyspacesthatmustbebrokenbycharacter and then short ones",
  `${ESC}[4mhttps://example.test/an/unbreakable/underlined/address/that/overflows${ESC}[24m`,
  "中文和English混排的句子，标点也在里面。还有一段比较长的文字用来折行测试。",
  "   leading spaces and    multiple   inner spaces   and trailing   ",
  "tabs\tinside\ta line\tthat wraps\tsomewhere along\tthe way",
  "😀😀😀😀😀😀😀😀😀😀😀😀 emoji run then words",
  `trailing sequence only${ESC}[0m`,
  `${ESC}[38;2;10;20;30m`,
];

it("文本度量与基准一致:去控制序列、显示宽度、按列切分(含宽字符跨界与样式续接)", () => {
  for (const text of CORPUS) {
    expect(stripTerminalSequences(text), JSON.stringify(text)).toBe(
      reference.stripTerminalSequences(text),
    );
    expect(visibleWidth(text), JSON.stringify(text)).toBe(reference.visibleWidth(text));
    const width = reference.visibleWidth(text);
    // 起点与长度覆盖:行首、中段、跨过行尾、落在宽字符中间、零与负长度。
    for (const start of [0, 1, 2, 3, 5, 9, Math.max(0, width - 3), width, width + 2])
      for (const length of [-1, 0, 1, 2, 3, 7, 10, width, width + 5])
        for (const strict of [false, true])
          expect(
            sliceByColumn(text, start, length, strict),
            `${JSON.stringify(text)} @${start}+${length} strict=${strict}`,
          ).toBe(reference.sliceByColumn(text, start, length, strict));
  }
  // 字素的快路只把复杂片段交给分词器:切口落在组合符、变体选择符、连接符旁边时,结果仍与整段分词相同。
  const EDGES = [
    "·\u0301x·",
    "a\u200d✓\ufe0f·b",
    "✓\ufe0f✓✓\u20e3",
    "ｶﾞ·ก\u0e33·",
    "─\u2028─\u00ad─",
    "д\u0483д·é·e\u0301",
    "中\u3099文·👍🏽·🇨🇳",
  ];
  for (const text of [...CORPUS.map(stripTerminalSequences), ...EDGES])
    expect([...graphemesOf(text)], JSON.stringify(text)).toEqual(
      Array.from(graphemes.segment(text), (each) => each.segment),
    );
});

it("折行与截断与基准一致:样式与超链接跨行续接、长词逐字断开、省略号与填充", () => {
  for (const text of CORPUS) {
    for (const width of [1, 2, 3, 5, 8, 13, 20, 40, 80, 200])
      expect(wrapTextWithAnsi(text, width), `${JSON.stringify(text)} wrap ${width}`).toEqual(
        reference.wrapTextWithAnsi(text, width),
      );
    for (const width of [-1, 0, 1, 2, 3, 4, 5, 8, 13, 20, 40, 80, 200])
      for (const ellipsis of [undefined, "…", "", " [more]", `${ESC}[2m…${ESC}[22m`, "宽"])
        for (const pad of [false, true])
          expect(
            ellipsis === undefined
              ? truncateToWidth(text, width)
              : truncateToWidth(text, width, ellipsis, pad),
            `${JSON.stringify(text)} truncate ${width} ${JSON.stringify(ellipsis)} pad=${pad}`,
          ).toBe(
            ellipsis === undefined
              ? reference.truncateToWidth(text, width)
              : reference.truncateToWidth(text, width, ellipsis, pad),
          );
  }
});
