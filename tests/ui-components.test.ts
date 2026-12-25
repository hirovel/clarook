// 自己的基础组件与此前使用的界面库对照:同样的输入,渲染结果与状态逐步相同。库在迁移期间只作基准。
import * as reference from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { Container, Spacer, Text } from "../cli/ui/component.js";
import { fuzzyFilter } from "../cli/ui/fuzzy.js";
import { Input } from "../cli/ui/input.js";
import { random } from "./helpers/random.js";

const ESC = "\x1b";

it("lays out text, containers and spacers like the reference library", () => {
  const texts = [
    "",
    "   ",
    "one short line",
    "a long paragraph that has to wrap several times when the width is small enough to force it",
    "中文段落也要按宽度折行，标点不能丢。\n第二段\twith a tab",
    `${ESC}[1mbold ${ESC}[38;2;162;115;243mviolet words that wrap${ESC}[39m and close${ESC}[22m`,
    "emoji 😀 👨‍👩‍👧‍👦 mixed\n\nblank line above",
  ];
  let compared = 0;
  for (const text of texts)
    for (const width of [1, 2, 3, 8, 20, 40, 80])
      for (const [x, y] of [
        [0, 0],
        [1, 0],
        [1, 1],
        [3, 2],
      ] as const) {
        expect(new Text(text, x, y).render(width)).toEqual(
          new reference.Text(text, x, y).render(width),
        );
        compared++;
      }
  expect(compared).toBe(196);
  const own = new Container();
  const theirs = new reference.Container();
  own.addChild(new Text("first", 1, 0));
  own.addChild(new Spacer(2));
  own.addChild(new Text("second block", 0, 1));
  theirs.addChild(new reference.Text("first", 1, 0));
  theirs.addChild(new reference.Spacer(2));
  theirs.addChild(new reference.Text("second block", 0, 1));
  expect(own.render(30)).toEqual(theirs.render(30));
});

it("edits a single line like the reference library over random key scripts", () => {
  const typed = [..."abc de.f-g(h) ", "中", "文", "😀", "é", "  ", "foo_bar", "x/y"];
  const keys = [
    `${ESC}[D`,
    `${ESC}[C`,
    `${ESC}[H`,
    `${ESC}[F`,
    `${ESC}b`,
    `${ESC}f`,
    `${ESC}[1;5D`,
    `${ESC}[1;5C`,
    "\x7f",
    `${ESC}[3~`,
    "\x17", // Ctrl+W
    `${ESC}d`,
    "\x15", // Ctrl+U
    "\x0b", // Ctrl+K
    "\x19", // Ctrl+Y
    `${ESC}y`,
    "\x1f", // Ctrl+-
    "\x01",
    "\x05",
    `${ESC}[200~pasted\ttext\r\nsecond${ESC}[201~`,
    `${ESC}[97u`,
    `${ESC}[65;2u`,
  ];
  let steps = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const next = random(seed);
    const own = new Input();
    const theirs = new reference.Input();
    own.focused = theirs.focused = seed % 2 === 0;
    const script: string[] = [];
    for (let i = 0; i < 120; i++) {
      const pool = next() < 0.55 ? typed : keys;
      const data = pool[Math.floor(next() * pool.length)] as string;
      script.push(data);
      own.handleInput(data);
      theirs.handleInput(data);
      const width = [6, 12, 30, 80][i % 4] as number;
      if (own.getValue() !== theirs.getValue() || own.render(width)[0] !== theirs.render(width)[0])
        throw new Error(`seed ${seed} diverged after ${JSON.stringify(script)}`);
      steps++;
    }
  }
  expect(steps).toBe(4800);
  // 提交与取消各走各的回调。
  const input = new Input();
  const seen: string[] = [];
  input.onSubmit = (value) => seen.push(`submit:${value}`);
  input.onEscape = () => seen.push("escape");
  for (const data of ["o", "k", "\r", ESC]) input.handleInput(data);
  expect(seen).toEqual(["submit:ok", "escape"]);
});

it("ranks fuzzy matches by the best alignment", () => {
  const models = [
    "anthropic/claude-sonnet-5-5",
    "anthropic/claude-opus-5-5",
    "anthropic/claude-sonnet-4-5",
    "openai/gpt-5.5",
    "Open the request inspector",
    "中文 标题",
    "",
  ];
  const first = (query: string) => fuzzyFilter(models, query, (text) => text)[0];
  // opus 的字母在 anthropic 与 claude 里也能依次找到:从最早一处对起会把 Sonnet 排在前面。
  expect(first("opus55")).toBe("anthropic/claude-opus-5-5");
  expect(first("55opus")).toBe("anthropic/claude-opus-5-5");
  expect(first("claude son 4")).toBe("anthropic/claude-sonnet-4-5");
  expect(first("open REQ")).toBe("Open the request inspector");
  expect(first("中")).toBe("中文 标题");
  expect(first("xyz")).toBeUndefined();
  expect(fuzzyFilter(models, " ", (text) => text)).toEqual(models);
});

it("renders Markdown like the reference library, and draws formulas", async () => {
  const { Markdown } = await import("../cli/ui/markdown.js");
  const { setCapabilityOverrides } = await import("../cli/ui/capabilities.js");
  const paint = (code: string, close: string) => (text: string) =>
    `${ESC}[${code}m${text}${ESC}[${close}m`;
  const theme = {
    heading: paint("1", "22"),
    link: paint("4", "24"),
    linkUrl: paint("38;2;120;120;120", "39"),
    code: paint("38;2;120;180;220", "39"),
    codeBlock: paint("38;2;150;150;150", "39"),
    codeBlockBorder: paint("38;2;100;100;100", "39"),
    quote: paint("3;38;2;150;150;150", "23;39"),
    quoteBorder: paint("38;2;100;100;100", "39"),
    hr: paint("38;2;100;100;100", "39"),
    listBullet: paint("38;2;150;150;150", "39"),
    bold: paint("1", "22"),
    italic: paint("3", "23"),
    strikethrough: paint("9", "29"),
    underline: paint("4", "24"),
  };
  const color = paint("38;2;220;220;220", "39");
  const documents = [
    "# Title\n\nA paragraph with **bold**, *italic*, `code`, ~~gone~~ and a [link](https://example.test/a).\n\n## Second\n### Third level\nText right after.",
    "Lists:\n\n- one\n- two with a long tail that needs wrapping when the width is small enough\n  - nested **bold**\n  - nested two\n- [ ] todo\n- [x] done\n\n1. first\n2. second\n\n5. starts at five\n6. six",
    "Loose list:\n\n- alpha\n\n- beta\n\n  continued paragraph\n\nAfter.",
    "```ts\nconst a = 1;\n\tindented();\n```\n\nAfter code.\n\n~~~\nplain fence\n~~~",
    "```python\nprint('streaming')\n``",
    "- item\n  ```sh\n  echo hi\n  `",
    "> quoted text with **bold** inside\n> second line\n>\n> - list in quote\n\nAfter quote.\n\n---\n\nEnd.",
    "| Name | Description | N |\n|---|---|---:|\n| alpha | a fairly long description that will not fit in narrow terminals | 1 |\n| `beta` | **short** | 22 |\n\nAfter table.",
    "| a | b |\n|---|---|",
    "| 列 | 中文内容比较长的一格需要折行 |\n|---|---|\n| 值 | 😀 表情 |",
    "Line one\nline two with trailing spaces  \nhard break above.\n\n<div>html block</div>\n\nInline <b>html</b> and an escape \\* star.",
    "Autolink https://example.test/path and <mailto:someone@example.test> and [same](https://example.test/path).",
    "Costs $5 and $10 today, env $HOME/$USER, single ~ tilde and ~not strike~.",
    "中文段落，包含**加粗**与`代码`，需要按宽度折行，标点不能丢失。Emoji 😀 也算两格。",
    "Pending math $x^2 + \\frac{a}{b and unclosed \\( y",
  ];
  let compared = 0;
  // 同一个实例反复换文、换宽(流式回复的用法)与每次新建画出的结果相同:逐行复用不能留下旧行。
  const reused = new Markdown("", 2, 1, theme, { color });
  for (const hyperlinks of [false, true]) {
    setCapabilityOverrides({ hyperlinks });
    reference.setCapabilityOverrides({ hyperlinks });
    for (const document of documents)
      for (const width of [4, 12, 24, 40, 80])
        for (const [x, y] of [
          [0, 0],
          [2, 1],
        ] as const) {
          const own = new Markdown(document, x, y, theme, { color }).render(width);
          const theirs = new reference.Markdown(
            document,
            x,
            y,
            theme,
            { color },
            {
              renderLatex: false,
            },
          ).render(width);
          if (x === 2) {
            reused.setText(document);
            expect(reused.render(width)).toEqual(own);
          }
          if (own.join("\n") !== theirs.join("\n"))
            throw new Error(
              `differs at width ${width} padding ${x},${y}: ${JSON.stringify(document)}\n${JSON.stringify(own)}\n${JSON.stringify(theirs)}`,
            );
          compared++;
        }
  }
  setCapabilityOverrides({});
  reference.setCapabilityOverrides({});
  expect(compared).toBe(300);

  const plain = (text: string) =>
    new Markdown(text, 0, 0, theme).render(60).map((line) => line.trimEnd());
  expect(plain("Energy $E = mc^2$ and $\\alpha \\le \\beta$.")).toEqual([
    "Energy E = mc² and α ≤ β.",
  ]);
  expect(plain("$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$")).toEqual([
    " n      n(n+1)",
    " ∑  i = ──────",
    "i=1       2",
  ]);
  // 认不出的命令显示原文,不丢内容。
  expect(plain("Odd $\\unknowncmd{x}$ stays.")).toEqual(["Odd $\\unknowncmd{x}$ stays."]);
  // HTML 注释在渲染后的 Markdown 里不可见,终端里也不显示。
  expect(plain("Before\n\n<!-- note -->\n\nAfter <!-- inline -->text").join("\n")).not.toContain(
    "<!--",
  );
});
