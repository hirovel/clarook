// 自己的文本度量与此前使用的界面库对照:同一批语料,逐项结果相同。库在迁移期间只作基准。
import * as reference from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "../cli/ui/text.js";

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
});
