// 基础组件。文字与容器按写明的行核对;单行输入框跑随机按键,与朴素模型比;
// Markdown 画进 xterm,由终端说每个字最后是什么样式,与写明的结果比,再查各种宽度下不丢字、不超宽。
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { setCapabilityOverrides } from "../cli/ui/capabilities.js";
import { Container, CURSOR_MARKER, Spacer, Text } from "../cli/ui/component.js";
import { fuzzyFilter } from "../cli/ui/fuzzy.js";
import { Input } from "../cli/ui/input.js";
import { Markdown } from "../cli/ui/markdown.js";
import { SelectList } from "../cli/ui/select-list.js";
import { stripTerminalSequences, visibleWidth } from "../cli/ui/text.js";
import { bytesOf, type EditAction, EditModel } from "./helpers/edit-model.js";
import { type ScreenCell, VirtualTerminal } from "./helpers/virtual-terminal.js";

const ESC = "\x1b";

it("lays out text, containers and spacers", () => {
  const boxed = new Container();
  boxed.addChild(new Text("one two three", 1, 0));
  boxed.addChild(new Spacer(2));
  const last = new Text("中文\tx", 0, 1);
  boxed.addChild(last);
  expect(boxed.render(9)).toEqual([
    " one two ",
    " three   ",
    "",
    "",
    " ".repeat(9),
    "中文   x ",
    " ".repeat(9),
  ]);
  // 换文字、换宽度、清缓存之后都画新的;移走的子组件不再画。
  last.setText("new");
  expect(boxed.render(5).slice(-2)).toEqual(["new  ", "     "]);
  boxed.invalidate();
  boxed.removeChild(last);
  expect(boxed.render(5)).toEqual([" one ", " two ", " thr ", " ee  ", "", ""]);
  // 只有空白的文字不占行;窄到放不下留白时留白让位给内容。
  expect(new Text("  \n ", 2, 2).render(10)).toEqual([]);
  expect(new Text("ab", 3, 0).render(4)).toEqual([" ab "]);
  expect(new Text("ab", 3, 0).render(2)).toEqual(["ab"]);
  boxed.clear();
  expect(boxed.render(5)).toEqual([]);
});

it("edits a single line like the plain string model over random key scripts", async () => {
  const typed = [..."abc de.f-g(h) ", "中", "文", "😀", "é", "  ", "foo", "x/y"];
  const moves: EditAction[] = ["left", "right", "home", "end", "wordLeft", "wordRight"];
  const edits: EditAction[] = ["backspace", "delete", "undo", "yank", "yankPop"];
  const kills: EditAction[] = ["killWordLeft", "killWordRight", "killToStart", "killToEnd"];
  const action = fc.oneof(
    { weight: 5, arbitrary: fc.constantFrom(...typed).map((type): EditAction => ({ type })) },
    { weight: 2, arbitrary: fc.constantFrom(...moves) },
    { weight: 2, arbitrary: fc.constantFrom(...edits) },
    { weight: 1, arbitrary: fc.constantFrom(...kills) },
    { weight: 1, arbitrary: fc.constant<EditAction>({ paste: "pasted\ttext\r\nsecond" }) },
  );
  await fc.assert(
    fc.property(
      fc.array(action, { maxLength: 120, size: "max" }),
      fc.constantFrom(6, 12, 30, 80),
      (script, width) => {
        const input = new Input();
        const model = new EditModel();
        input.focused = true;
        for (const each of script) {
          input.handleInput(bytesOf(each));
          model.run(each);
          expect(input.getValue()).toBe(model.text);
          // 画面:光标处的字反显,两边是紧挨着它的文字,整行正好占满宽度;放得下就全部显示。
          const [line = ""] = input.render(width);
          const parts = line.split(CURSOR_MARKER);
          expect(parts).toHaveLength(2);
          const [, under = "", after = ""] =
            new RegExp(`^${ESC}\\[7m(.*)${ESC}\\[27m(.*)$`, "s").exec(parts[1] as string) ?? [];
          const before = (parts[0] as string).slice(2);
          expect(line.startsWith("> ")).toBe(true);
          expect(visibleWidth(line)).toBe(width);
          expect(model.text.slice(0, model.at).endsWith(before)).toBe(true);
          const rest = model.text.slice(model.at);
          if (rest) expect(rest.startsWith(under + after.trimEnd())).toBe(true);
          else expect(under + after.trim()).toBe(" ");
          if (visibleWidth(model.text) < width - 2)
            expect(before + under + after).toBe(
              model.text
                .padEnd(model.text.length + (rest ? 0 : 1))
                .padEnd((before + under + after).length),
            );
        }
      },
    ),
    { numRuns: 60, seed: 20261225 },
  );
  // 提交与取消各走各的回调;协议序列形式的字符照样输入;没有焦点时不放光标记号。
  const input = new Input();
  const seen: string[] = [];
  input.onSubmit = (value) => seen.push(`submit:${value}`);
  input.onEscape = () => seen.push("escape");
  for (const data of [`${ESC}[111u`, `${ESC}[75;2u`, "\x01", "\x07", "\r", "\n", ESC])
    input.handleInput(data);
  expect(seen).toEqual(["submit:oK", "submit:oK", "escape"]);
  expect(input.render(8)).toEqual([`> ${ESC}[7mo${ESC}[27mK    `]);
  input.setValue("");
  input.handleInput("z");
  expect(input.getValue()).toBe("z");
});

it("lists choices with the selected one in view", () => {
  const plain = (text: string) => text;
  const theme = {
    selectedPrefix: plain,
    selectedText: (text: string) => `<${text}>`,
    description: plain,
    scrollInfo: plain,
    noMatch: plain,
  };
  const items = Array.from({ length: 7 }, (_, i) => ({
    value: `v${i}`,
    label: `item ${i}`,
    ...(i === 3 && { description: "third\nof them, with a long tail" }),
  }));
  const list = new SelectList(items, 3, theme, {
    minPrimaryColumnWidth: 12,
    maxPrimaryColumnWidth: 32,
  });
  const picked: string[] = [];
  list.onSelect = (item) => picked.push(item.value);
  list.onCancel = () => picked.push("cancel");
  expect(list.render(60)).toEqual(["<› item 0>", "  item 1", "  item 2", "  1/7"]);
  // 上键从第一项绕到最后一项,下键绕回来。
  list.handleInput(`${ESC}[A`);
  expect(list.render(60)).toEqual(["  item 4", "  item 5", "<› item 6>", "  7/7"]);
  for (const data of [`${ESC}[B`, `${ESC}[B`, `${ESC}[B`, `${ESC}[B`, "\r", ESC])
    list.handleInput(data);
  expect(picked).toEqual(["v3", "cancel"]);
  expect(list.render(60)).toEqual([
    "  item 2",
    "<› item 3      third of them, with a long tail>",
    "  item 4",
    "  4/7",
  ]);
  // 窄了先截说明,再窄就不写说明。
  expect(list.render(41)[1]).toBe(
    `<› item 3      third of them, with a lo${ESC}[0m${ESC}[2m…${ESC}[22m${ESC}[0m>`,
  );
  expect(list.render(40)[1]).toBe("<› item 3>");
  expect(list.render(9)[1]).toBe(`<› item${ESC}[0m${ESC}[2m…${ESC}[22m${ESC}[0m>`);
  list.setSelectedIndex(99);
  expect(list.getSelectedItem()?.value).toBe("v6");
  expect(new SelectList([], 3, theme).render(30)).toEqual(["  No matching commands"]);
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

/** 画进终端后的一行:样式变化处写成 ‹名字›。颜色按主题里各角色的颜色叫名字。 */
const ROLES: Record<string, string> = {
  "31": "heading",
  "32": "link",
  "33": "url",
  "34": "code",
  "35": "block",
  "36": "fence",
  "91": "quote",
  "92": "bar",
  "93": "rule",
  "94": "bullet",
  "37": "",
};
function readable(cells: readonly ScreenCell[]): string {
  let out = "";
  let now = "";
  for (const { chars, style, width } of cells) {
    if (width === 0) continue;
    if (chars !== " ") {
      const [bold, , italic, underline, , strike, color = ""] = style.split(",");
      const index = Number(color.split(":")[1]);
      const role = index < 0 ? "bare" : ROLES[String(index < 8 ? 30 + index : 82 + index)];
      const next = [role, bold, italic, underline, strike].filter(Boolean).join(" ");
      if (next !== now) out = out.replace(/ *$/, (spaces) => `${spaces}‹${next}›`);
      now = next;
    }
    out += chars;
  }
  return out.trimEnd();
}

it("renders Markdown at any width without losing text or styles, and draws formulas", async () => {
  const paint = (code: string, close: string) => (text: string) =>
    `${ESC}[${code}m${text}${ESC}[${close}m`;
  const theme = {
    heading: paint("31", "39"),
    link: paint("32", "39"),
    linkUrl: paint("33", "39"),
    code: paint("34", "39"),
    codeBlock: paint("35", "39"),
    quote: paint("91", "39"),
    quoteBorder: paint("92", "39"),
    hr: paint("93", "39"),
    listBullet: paint("94", "39"),
    bold: paint("1", "22"),
    italic: paint("3", "23"),
    strikethrough: paint("9", "29"),
    underline: paint("4", "24"),
  };
  const color = paint("37", "39");
  const draw = async (lines: string[], width: number) => {
    const terminal = new VirtualTerminal(width, lines.length + 1);
    terminal.write(`${ESC}[?7l${lines.map((line) => `${line}${ESC}[0m`).join("\r\n")}`);
    return (await terminal.cells()).slice(0, lines.length);
  };
  /** 每份文档与它在 40 列里画成的样子。 */
  const documents: [string, string[]][] = [
    [
      "# Title\n\nText with **bold**, *italic*, `code`, ~~gone~~ and a [link](https://e.test/a).\n\n## Second\n### Third level\nText right after.",
      [
        "‹heading b u›Title",
        "",
        "Text with ‹b›bold‹›, ‹i›italic‹›, ‹code›code‹›, ‹s›gone ‹›and a",
        "‹u›link ‹url›(https://e.test/a)‹›.",
        "",
        "‹heading b›Second",
        "",
        "‹heading b›### Third level",
        "",
        "Text right after.",
      ],
    ],
    [
      "Lists:\n\n- one\n- two with a long tail that needs wrapping\n  - nested **bold**\n- [ ] todo\n- [x] done\n\nThen\n\n5. five\n6. six",
      [
        "Lists:",
        "",
        "‹bullet›- ‹›one",
        "‹bullet›- ‹›two with a long tail that needs",
        "  wrapping",
        "    ‹bullet›- ‹›nested ‹b›bold",
        "‹bullet›- [ ] ‹›todo",
        "‹bullet›- [x] ‹›done",
        "",
        "Then",
        "",
        "‹bullet›5. ‹›five",
        "‹bullet›6. ‹›six",
      ],
    ],
    [
      "- alpha\n\n- beta\n\n  continued paragraph\n\nAfter.",
      ["‹bullet›- ‹›alpha", "", "‹bullet›- ‹›beta", "", "  continued paragraph", "", "After."],
    ],
    [
      "```ts\nconst a = 1;\n\tindented();\n```\nAfter code.\n\n~~~\nplain fence\n~~~",
      [
        "  ‹block›const a = 1;",
        "     ‹block›indented();",
        "",
        "After code.",
        "",
        "  ‹block›plain fence",
      ],
    ],
    [
      "```\n    const value = someFunction(argumentOne);\n```",
      ["      ‹block›const value =", "      ‹block›someFunction(argumentOne);"],
    ],
    ["```python\nprint('streaming')\n``", ["  ‹block›print('streaming')"]],
    ["- item\n  ```sh\n  echo hi\n  `", ["‹bullet›- ‹›item", "    ‹block›echo hi"]],
    ["> ```\n> quoted code\n> ``", ["‹bar›│   ‹block i›quoted code"]],
    [
      "> quoted text with **bold** and `code` inside\n> second line\n>\n> - list in quote\n\nAfter quote.\n\n---\n\nEnd.",
      [
        "‹bar›│ ‹quote i›quoted text with ‹quote b i›bold ‹quote i›and ‹code i›code ‹quote i›inside",
        "‹bar›│ ‹quote i›second line",
        "‹bar›│",
        "‹bar›│ ‹bullet i›- ‹quote i›list in quote",
        "",
        "After quote.",
        "",
        "‹rule›────────────────────────────────────────",
        "",
        "End.",
      ],
    ],
    [
      "| Name | Description | N |\n|---|:---:|---:|\n| alpha | a long description that will not fit | 1 |\n| `beta` | **short** | 22 |\n\nAfter table.",
      [
        "‹b›Name            Description            N",
        "‹rule›────────────────────────────────────────",
        "alpha  a long description that will    1",
        "                  not fit",
        "‹rule›────────────────────────────────────────",
        "‹code›beta               ‹b›short              ‹›22",
        "",
        "After table.",
      ],
    ],
    ["| a | b |\n|---|---|", ["‹b›a  b", "‹rule›────"]],
    [
      "| 列 | 中文内容比较长的一格需要折行才放得下的内容 |\n|---|---|\n| 值 | 😀 表情 |",
      [
        "‹b›列  中文内容比较长的一格需要折行才放得下",
        "    ‹b›的内容",
        "‹rule›────────────────────────────────────────",
        "值  😀 表情",
      ],
    ],
    [
      "Line one\nline two with trailing spaces  \nhard break above.\n\n<div>html block</div>\n\nInline <b>html</b> and an escape \\* star.",
      [
        "Line one",
        "line two with trailing spaces",
        "hard break above.",
        "",
        "<div>html block</div>",
        "",
        "Inline <b>html</b> and an escape * star.",
      ],
    ],
    [
      "Autolink https://e.test/path and <mailto:me@e.test> and [same](https://e.test/path) [rel](./a.md).",
      [
        "Autolink ‹u›https://e.test/path ‹›and",
        "‹u›mailto:me@e.test ‹›and ‹u›same",
        "‹url›(https://e.test/path) ‹›rel ‹url›(./a.md)‹›.",
      ],
    ],
    [
      "Costs $5 and $10 today, env $HOME/$USER, single ~ tilde and ~not strike~.",
      ["Costs $5 and $10 today, env $HOME/$USER,", "single ~ tilde and ~not strike~."],
    ],
    [
      "Pending math $x^2 + \\frac{a}{b and unclosed \\( y",
      ["Pending math $x^2 + \\frac{a}{b and", "unclosed \\( y"],
    ],
  ];
  // 同一个实例反复换文、换宽(流式回复的用法)与每次新建画出的结果相同:逐行复用不能留下旧行。
  const reused = new Markdown("", 2, 1, theme, { color });
  for (const [document, expected] of documents) {
    const at40 = new Markdown(document, 0, 0, theme, { color }).render(40);
    expect((await draw(at40, 40)).map(readable), document).toEqual(expected);
    // 换宽度只换折行的位置:去掉框线与行首的引用竖线,每个字连同样式都还在。
    const ink = async (lines: string[], width: number) =>
      (await draw(lines, width))
        .flat()
        .filter((cell) => !/[\s│─]/.test(cell.chars) && cell.width > 0)
        .map((cell) => `${cell.chars}${cell.style}`)
        .sort();
    const whole = await ink(at40, 40);
    for (const width of [14, 24, 80]) {
      const lines = new Markdown(document, 0, 0, theme, { color }).render(width);
      for (const line of lines) expect(visibleWidth(line), document).toBe(width);
      expect(await ink(lines, width), `${width} ${document}`).toEqual(whole);
      reused.setText(document);
      const padded = reused.render(width);
      expect(padded).toEqual(new Markdown(document, 2, 1, theme, { color }).render(width));
      for (const line of padded) expect(visibleWidth(line)).toBe(width);
      expect(padded.map((line) => stripTerminalSequences(line).slice(0, 2).trim()).join("")).toBe(
        "",
      );
      expect([padded[0]?.trim(), padded.at(-1)?.trim()]).toEqual(["", ""]);
    }
  }
  // 一段段到达时只重画没定稿的结尾:每一步都与从头画的相同,包括后到的字改变前面的块。
  for (const document of [
    documents.map(([text]) => text).join("\n\n"),
    "see [ref] here\n\none\n\ntwo\n\nthree\n\n[ref]: https://e.test/x\n\nend",
    "$$\n\none\n\ntwo\n\nthree\n\nx^2 $$\n\nend",
    "open <code>\n\none\n\ntwo\n\n**three**\n\n</code> **four**\n\nend",
    "1. one\n\n2. two\n\n   more\n\n1\n\n    code\n\r\n> quote\n\n<!-- open\n\none\n\n-->\n\nend",
  ]) {
    const arriving = new Markdown("", 0, 0, theme, { color });
    for (let at = 7; at < document.length + 7; at += 7) {
      const text = document.slice(0, at);
      arriving.setText(text);
      expect(arriving.render(40), text).toEqual(
        new Markdown(text, 0, 0, theme, { color }).render(40),
      );
    }
  }
  // 扩展改写正文时后面的块可能又被抽掉:前面的列表接着往下长,不能还按定稿的开头画。
  const rewritten = new Markdown("", 0, 0, theme, { color });
  const planned = "1. first\n\n[plan]\n# Step one\n# Step two\n[/plan]\n1. second\n\nafter\n";
  for (let at = 1; at <= planned.length; at++) {
    const text = planned.slice(0, at).replace(/\[plan\][\s\S]*?\[\/plan\]\n*/, "");
    rewritten.setText(text);
    expect(rewritten.render(40), text).toEqual(
      new Markdown(text, 0, 0, theme, { color }).render(40),
    );
  }
  // 放不下的表格用满给它的宽度,不浪费也不超出。
  for (const width of [17, 20, 31]) {
    const [document] = documents.find(([text]) => text.startsWith("| Name")) ?? [""];
    const rule = new Markdown(document, 0, 0, theme).render(width).map(stripTerminalSequences);
    expect(rule.find((line) => line.startsWith("─"))).toHaveLength(width);
  }
  // 代码块里不可见与改变显示顺序的字符写成编号:看到的就是会被复制去执行的。正文不动,阿拉伯文要用到它们。
  const hidden = new Markdown("a\u202eb\n\n```sh\nrm\u202e x\u200b\n```", 0, 0, theme)
    .render(40)
    .map((line) => stripTerminalSequences(line).trimEnd());
  expect(hidden).toEqual(["a\u202eb", "", "  rm\\u202e x\\u200b"]);
  // 终端能点链接时不写地址;没有去处的链接照样写出目标。
  setCapabilityOverrides({ hyperlinks: true });
  const linked = new Markdown("[a](https://e.test/x) [b](./c.md)", 0, 0, theme).render(40)[0] ?? "";
  expect(linked).toContain(`${ESC}]8;;https://e.test/x${ESC}\\`);
  // 裸网址后面的中日韩标点与紧跟主机、端口的文字是正文;路径里的中文与国际化域名属于地址。
  for (const [source, target] of [
    ["打开 http://localhost:3000查看结果", "http://localhost:3000"],
    ["見る https://e.test/a。次", "https://e.test/a"],
    ["(https://e.test/路径)后面", "https://e.test/路径"],
    ["www.e.test를 열기", "http://www.e.test"],
    ["见 https://e例.test/x 与", "https://e例.test/x"],
    ["见 https://e.中国/x 与", "https://e.中国/x"],
  ] as const) {
    const [line = ""] = new Markdown(source, 0, 0, theme).render(80);
    expect(line).toContain(`${ESC}]8;;${target}${ESC}\\`);
    expect(stripTerminalSequences(line).trimEnd()).toBe(source);
  }
  setCapabilityOverrides({});
  expect(stripTerminalSequences(linked).trimEnd()).toBe("a b (./c.md)");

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
