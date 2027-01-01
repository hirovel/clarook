// 单元格屏幕:把差量输出放进一个最小的终端模型里重放,结果必须等于目标屏幕。
import { expect, it, vi } from "vitest";

// 这些用例核对颜色序列;测试进程的输出不是终端,主题模块加载前显式打开颜色。
vi.hoisted(() => {
  process.env.FORCE_COLOR = "1";
});

import { sealTone, workLabel } from "../cli/motion.js";
import { applyTheme, builtinTheme, c, G } from "../cli/theme.js";
import { hyperlink } from "../cli/ui/capabilities.js";
import { type Cell, cellLink, diffScreens, lineToCells, rowRewriteSize } from "../cli/ui/cells.js";
import { graphemes, graphemeWidth, StyleState, sequenceLength } from "../cli/ui/text.js";

/** 最小终端:认光标定位、样式与超链接序列,按格写字。只为验证输出,不模拟滚动。 */
function replay(screen: Cell[][], output: string): Cell[][] {
  const grid = screen.map((row) => row.map((cell) => ({ ...cell })));
  const state = new StyleState();
  let row = 0;
  let column = 0;
  for (let at = 0; at < output.length; ) {
    const length = sequenceLength(output, at);
    if (length) {
      const code = output.slice(at, at + length);
      const move = code.endsWith("H") ? /^(\d+);(\d+)$/.exec(code.slice(2, -1)) : null;
      if (move) {
        row = Number(move[1]) - 1;
        column = Number(move[2]) - 1;
      } else state.apply(code);
      at += length;
      continue;
    }
    let end = at;
    while (end < output.length && !sequenceLength(output, end)) end++;
    for (const { segment } of graphemes.segment(output.slice(at, end))) {
      const w = graphemeWidth(segment);
      const line = grid[row] as Cell[];
      line[column] = { text: segment, style: state.opening(), linkClose: state.linkClose() };
      for (let n = 1; n < w; n++)
        line[column + n] = { text: "", style: state.opening(), linkClose: state.linkClose() };
      column += w;
    }
    at = end;
  }
  return grid;
}

const visible = (screen: readonly (readonly Cell[])[]) =>
  screen.map((row) => row.map(({ text, style }) => ({ text, style })));
const ESC = "\x1b";
const WIDTH = 40;
const screenOf = (lines: string[]) => lines.map((line) => lineToCells(line, WIDTH));

it("按格差量:重放后等于目标屏幕;宽字符、样式、超链接、缩短的行都对;动效一帧只写变了的格子", () => {
  const frames = [
    ["plain first line", "second line here", "", "status: ready"],
    [
      "plain first line",
      `second ${ESC}[1mLINE${ESC}[22m here`,
      "中文宽字符在这里",
      "status: ready",
    ],
    [
      "plain first line",
      `second ${ESC}[1mLINE${ESC}[22m here`,
      "中文宽字符在那里",
      "status: busy now",
    ],
    [
      "x",
      `${ESC}[38;2;162;115;243m紫${ESC}[39m色 a 😀 b`,
      "短",
      `${hyperlink("link", "https://example.test")} after`,
    ],
    ["", `${ESC}[4;48;5;236munder${ESC}[0m`, `tab\there`, `a${"宽".repeat(30)}`],
    ["plain first line", "second line here", "", "status: ready"],
  ].map(screenOf);
  // 从空屏画出第一帧,再逐帧变到下一帧;每一步重放都要得到目标。
  let shown = screenOf(["", "", "", ""]);
  expect(visible(replay(shown, diffScreens([], frames[0] as Cell[][])))).toEqual(
    visible(frames[0] as Cell[][]),
  );
  for (const frame of frames) {
    const output = diffScreens(shown, frame);
    expect(visible(replay(shown, output))).toEqual(visible(frame));
    shown = frame;
  }
  // 没有变化就没有输出;放不下的宽字符不会画出半个。
  expect(diffScreens(shown, shown)).toBe("");
  expect(lineToCells("宽宽宽", 5).map((cell) => cell.text)).toEqual(["宽", "", "宽", "", " "]);
  // 漏了清洗的外部文字:控制字符不进格子;别的字母结尾的 CSI 不当成序列,也不吞掉后面的字。
  const leaked = lineToCells("a\x1bcb\x07\x1b[?1049lc\x1b]52;c;eA==", 30);
  expect(
    leaked
      .map((cell) => cell.text)
      .join("")
      .trimEnd(),
  ).toBe("acb[?1049lc]52;c;eA==");
  // 外来文字自带的超链接只剩文字;程序自己做的照旧能点。
  const links = `${ESC}]8;;https://planted.test\x07a${ESC}]8;;\x07${hyperlink("b", "https://own.test")}`;
  expect(lineToCells(links, 2).map((cell) => [cell.text, cellLink(cell)])).toEqual([
    ["a", undefined],
    ["b", "https://own.test"],
  ]);

  // 真实的一帧动效:头部印章换色、状态行光带移动。按格输出应明显少于整行重写。
  applyTheme(builtinTheme("raven", "dark"));
  const header = (ms: number) =>
    `${sealTone(Math.abs(Math.sin(ms / 800)), G.seal, 1)} ${c.bold(c.brand("clarook"))}  ${c.text("sonnet-5-5")}  ${c.subtle("anthropic · 200k ctx · session.jsonl")}`;
  const status = (ms: number) =>
    `${c.text(G.running)} ${workLabel("Receiving reply", { elapsedMs: ms, sinceChangeMs: 5000, kind: "flow" })}  ${c.subtle("12s · ↑ 4.1k ↓ 320")}`;
  const body = Array.from(
    { length: 20 },
    (_, n) => ` ${c.text(`reply line ${n} with some ordinary words in it`)}`,
  );
  let cellBytes = 0;
  let rowBytes = 0;
  let previousLines = [header(0), ...body, status(0)];
  for (let ms = 66; ms <= 66 * 30; ms += 66) {
    const lines = [header(ms), ...body, status(ms)];
    const before = previousLines.map((line) => lineToCells(line, 100));
    const after = lines.map((line) => lineToCells(line, 100));
    const output = diffScreens(before, after);
    expect(visible(replay(before, output))).toEqual(visible(after));
    cellBytes += Buffer.byteLength(output);
    rowBytes += rowRewriteSize(previousLines, lines);
    previousLines = lines;
  }
  expect(cellBytes).toBeLessThan(rowBytes * 0.6);
});
