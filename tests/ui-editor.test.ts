// 多行编辑器与补全。随机按键脚本与朴素模型(一个字符串加一个光标)逐步比较文本、光标与画面;
// 历史、粘贴占位、跳转、提交这些有明确规则的动作按写明的结果核对。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { afterEach, expect, it } from "vitest";
import { CombinedAutocompleteProvider } from "../cli/ui/autocomplete.js";
import { CURSOR_MARKER } from "../cli/ui/component.js";
import { Editor, type EditorOptions, wrapLine } from "../cli/ui/editor.js";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../cli/ui/keybindings.js";
import { CJK, graphemesOf, stripTerminalSequences, visibleWidth } from "../cli/ui/text.js";
import { bytesOf, type EditAction, EditModel } from "./helpers/edit-model.js";

const ESC = "\x1b";
const same = (text: string) => text;
const theme = {
  borderColor: same,
  selectList: {
    selectedPrefix: same,
    selectedText: (text: string) => `<${text}>`,
    description: same,
    scrollInfo: same,
    noMatch: same,
  },
};
const UP = `${ESC}[A`;
const DOWN = `${ESC}[B`;
const LEFT = `${ESC}[D`;
const HOME = `${ESC}[H`;
const UNDO = "\x1f";
const pasted = (text: string) => `${ESC}[200~${text}${ESC}[201~`;

function open(rows = 24, options: EditorOptions = { paddingX: 1 }) {
  const editor = new Editor({ requestRender() {}, terminal: { rows } }, theme, options);
  const submitted: string[] = [];
  editor.onSubmit = (text) => {
    submitted.push(text);
    editor.addToHistory(text);
  };
  const press = (...inputs: string[]) => {
    for (const data of inputs) editor.handleInput(data);
    return editor.getText();
  };
  return { editor, submitted, press };
}
/** 光标处写成 | 的全文。 */
function marked(editor: Editor): string {
  const { line, col } = editor.getCursor();
  return editor
    .getLines()
    .map((text, i) => (i === line ? `${text.slice(0, col)}|${text.slice(col)}` : text))
    .join("\n");
}

afterEach(() => setKeybindings(new KeybindingsManager(TUI_KEYBINDINGS)));

it("wraps input lines at words, losing nothing", async () => {
  const pieces = [..."ab .,", " ", "  ", "word", "longerword", "中", "文字", "😀", "é", "x/y-z"];
  await fc.assert(
    fc.property(
      fc.array(fc.constantFrom(...pieces), { maxLength: 40 }).map((each) => each.join("")),
      fc.integer({ min: 1, max: 24 }),
      (line, width) => {
        const chunks = wrapLine(line, width);
        // 各段首尾相接,拼起来就是原文,每段不超宽;比整行还宽的单个字自成一段。
        expect(chunks.map((chunk) => chunk.text).join("")).toBe(line);
        chunks.forEach((chunk, i) => {
          expect(chunk).toEqual({
            text: line.slice(chunk.start, chunk.end),
            start: i ? chunks[i - 1]?.end : 0,
            end: chunk.end,
          });
          if (visibleWidth(chunk.text) > width)
            expect([...graphemesOf(chunk.text)]).toHaveLength(1);
          const next = chunks[i + 1]?.text;
          if (next === undefined) return;
          // 断在词中间,只能是因为这个词自己就放不进一行。
          const tail = /[^\s]*$/.exec(chunk.text)?.[0] ?? "";
          const head = /^[^\s]*/.exec(next)?.[0] ?? "";
          const glued = tail && head && !CJK.test(tail.slice(-1)) && !CJK.test(head[0] ?? "");
          if (glued) {
            const from = [...tail].map((char) => CJK.test(char)).lastIndexOf(true) + 1;
            const cjk = [...head].findIndex((char) => CJK.test(char));
            const word =
              [...tail].slice(from).join("") + (cjk < 0 ? head : [...head].slice(0, cjk).join(""));
            const inner = i > 0 ? (chunks[i - 1]?.text ?? "") : "";
            expect(visibleWidth(word) > width || /[^\s]$/.test(inner)).toBe(true);
          }
        });
      },
    ),
    { numRuns: 400, seed: 20261225 },
  );
  const texts = (line: string, width: number) => wrapLine(line, width).map((each) => each.text);
  expect(texts("one two three", 8)).toEqual(["one two ", "three"]);
  expect(texts("中文abc字", 5)).toEqual(["中文", "abc字"]);
  expect(texts("go abcdefghij", 4)).toEqual(["go ", "abcd", "efgh", "ij"]);
  expect(texts("", 4)).toEqual([""]);
});

// Windows CI 上随机按键脚本超过缺省的 5 秒。
it("edits multiple lines like the plain string model over random key scripts", {
  timeout: 30000,
}, async () => {
  const typed = [..."abc de.f-g(h) ", "中", "文字", "😀", "é", "  ", "foo", "x/y"];
  typed.push("a longer run of words that makes lines wrap");
  const moves: EditAction[] = ["left", "left", "right", "home", "end", "wordLeft", "wordRight"];
  const lines: EditAction[] = ["up", "up", "up", "down", "down", "pageUp", "pageDown"];
  const edits: EditAction[] = ["backspace", "delete", "undo", "yank", "yankPop"];
  const kills: EditAction[] = ["killWordLeft", "killWordRight", "killToStart", "killToEnd"];
  const pastes = ["short paste", "two\r\nlines\twith tab", "/tmp/path"];
  const action = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...typed).map((type): EditAction => ({ type })) },
    { weight: 2, arbitrary: fc.constant<EditAction>("newLine") },
    { weight: 2, arbitrary: fc.constantFrom(...moves) },
    { weight: 4, arbitrary: fc.constantFrom(...lines) },
    { weight: 2, arbitrary: fc.constantFrom(...edits) },
    { weight: 1, arbitrary: fc.constantFrom(...kills) },
    { weight: 1, arbitrary: fc.constantFrom(...pastes).map((paste): EditAction => ({ paste })) },
  );
  // 剪两次、粘回、轮换:零散的随机按键很难凑出这一串。
  const cycle: EditAction[] = ["killToStart", "killToStart", "left", "killToEnd"];
  cycle.push("yank", "yankPop", "yankPop");
  const script = fc
    .array(
      fc.oneof(
        { weight: 30, arbitrary: action.map((each) => [each]) },
        { weight: 1, arbitrary: fc.constant(cycle) },
      ),
      { maxLength: 150, size: "max" },
    )
    .map((each) => each.flat());
  await fc.assert(
    fc.property(
      script,
      fc.constantFrom(9, 20, 34, 80),
      fc.constantFrom(10, 24, 60),
      (script, width, rows) => {
        const { editor, press } = open(rows);
        editor.focused = true;
        const page = Math.max(5, Math.floor(rows * 0.3));
        const model = new EditModel((line) => wrapLine(line, width - 2), page);
        editor.render(width);
        for (const each of script) {
          press(bytesOf(each));
          model.run(each);
          const before = model.text.slice(0, model.at).split("\n");
          expect(editor.getText()).toBe(model.text);
          expect(editor.getCursor()).toEqual({
            line: before.length - 1,
            col: before.at(-1)?.length,
          });
          // 画面:上下边框写着藏起来几行,中间是连续的若干视觉行,光标在它该在的那一行那一列。
          const drawn = editor.render(width);
          for (const line of drawn) expect(visibleWidth(line)).toBe(width);
          const all = model.visualRows();
          const hidden = (line: string | undefined) =>
            Number(/ (\d+) more /.exec(line ?? "")?.[1] ?? 0);
          const top = width > 9 ? hidden(drawn[0]) : undefined;
          const body = drawn.slice(1, -1);
          expect(body.length).toBe(Math.min(all.length, page));
          if (top !== undefined) expect(top + body.length + hidden(drawn.at(-1))).toBe(all.length);
          const at = body.findIndex((line) => line.includes(CURSOR_MARKER));
          const row = model.cursorRow();
          if (top !== undefined) expect(top + at).toBe(row);
          body.forEach((line, i) => {
            const { start, end } = all[row - at + i] as (typeof all)[number];
            const text = model.text.slice(start, end);
            expect(stripTerminalSequences(line).trimEnd()).toBe(` ${text}`.trimEnd());
          });
          const [left = "", right = ""] = (body[at] as string).split(CURSOR_MARKER);
          expect(left).toBe(` ${model.text.slice(all[row]?.start, model.at)}`);
          expect(right.startsWith(`${ESC}[7m`)).toBe(true);
        }
      },
    ),
    {
      numRuns: 80,
      seed: 20261225,
      // 往下走落在表情中间而退到它开头,再撤销掉这个表情:原来那一列不能还记着。
      examples: [
        [[{ type: "ab" }, "newLine", { type: "😀" }, "up", "left", "down", "undo", "up"], 9, 10],
      ],
    },
  );
});

it("follows the written rules for history, jumps, submitting and the public methods", () => {
  const { editor, submitted, press } = open();
  const seen: string[] = [];
  editor.onChange = (text) => seen.push(text);
  // 提交去掉首尾空白并清空;同样的条目不重复记。
  press(..."first", "\r", ..." second ", "\r", ..."second", "\r", "\r");
  expect(submitted).toEqual(["first", "second", "second", ""]);
  expect(seen.at(-1)).toBe("");
  // 第一行的上键先回行首,再按才翻历史;往更早翻停在开头,往更新翻停在末尾;翻到头不动。
  press(..."dra", UP);
  expect(marked(editor)).toBe("|dra");
  press(UP);
  expect(marked(editor)).toBe("|second");
  press(UP, UP);
  expect(marked(editor)).toBe("|first");
  press(DOWN);
  expect(marked(editor)).toBe("second|");
  // 回到最新之后草稿连同光标回来;改动历史条目就离开历史。
  press(DOWN);
  expect(marked(editor)).toBe("|dra");
  press(DOWN);
  expect(marked(editor)).toBe("dra|");
  press(HOME, UP, "x", DOWN);
  expect(marked(editor)).toBe("xsecond|");
  // 翻历史是一步撤销。
  press(UNDO, UNDO);
  expect(editor.getText()).toBe("dra");

  // 外部接口:设置文本、在光标处插入,都能撤销;换行与制表符规整。
  editor.setText("first\r\nsecond\tline");
  editor.insertTextAtCursor(" plus\nthird");
  expect(marked(editor)).toBe("first\nsecond    line plus\nthird|");
  editor.insertTextAtCursor("");
  press(UNDO);
  expect(marked(editor)).toBe("first\nsecond    line|");
  press(UNDO);
  expect(editor.getText()).toBe("dra");

  // 跳到下一个(上一个)字符,可以跨行;找不到就不动;再按一次跳转键是取消。
  editor.setText("abc abc\nxbx");
  press("\x15", LEFT, HOME, "\x1d", "b");
  expect(marked(editor)).toBe("a|bc abc\n");
  press("\x1d", "b", "\x1d", "z", "\x1d", "\x1d");
  expect(marked(editor)).toBe("abc a|bc\n");
  press(`${ESC}\x1d`, `${ESC}[97u`);
  expect(marked(editor)).toBe("abc |abc\n");
  press("X", `${ESC}[C`, DOWN, `${ESC}\x1d`, "X");
  expect(marked(editor)).toBe("abc |Xabc\n");
  press("\x1d", UP);
  expect(editor.getText()).toBe("abc Xabc\n");

  // 换行的几种写法;行尾反斜杠加 Enter 也是换行。
  editor.setText("");
  press("a", `${ESC}[13;2u`, "b", "\n", "c", `${ESC}\r`, "d", "\\", "\r", "e", `${ESC}[32;2u`, "f");
  expect(editor.getText()).toBe("a\nb\nc\nd\ne f");
  editor.disableSubmit = true;
  const count = submitted.length;
  press("\r");
  expect(submitted).toHaveLength(count);
  editor.disableSubmit = false;
  // 提交键配成 Shift+Enter 时反过来:Enter 换行,行尾反斜杠加 Enter 提交。
  setKeybindings(
    new KeybindingsManager(TUI_KEYBINDINGS, {
      "tui.input.submit": "shift+enter",
      "tui.input.newLine": "enter",
    }),
  );
  editor.setText("one");
  press("\r", ..."two\\", "\r");
  expect(submitted.at(-1)).toBe("one\ntwo");
  expect(editor.getText()).toBe("");
});

it("keeps large pastes as one unit until they are submitted", () => {
  const { editor, submitted, press } = open();
  const lines = Array.from({ length: 11 }, (_, i) => `row ${i}`).join("\n");
  const long = "x".repeat(1001);
  // 十行以内、一千字以内直接插入;超过就只占一个记号,编号递增。
  press(pasted("1\n2\n3\n4\n5\n6\n7\n8\n9\n10"));
  expect(editor.getLines()).toHaveLength(10);
  editor.setText("");
  press("a", pasted(lines), "b", pasted(long), "c");
  expect(editor.getText()).toBe("a[paste #1 +11 lines]b[paste #2 1001 chars]c");
  expect(editor.getExpandedText()).toBe(`a${lines}b${long}c`);
  // 光标整个越过记号;按词删除也整个删。
  press(LEFT, LEFT);
  expect(marked(editor)).toBe("a[paste #1 +11 lines]b|[paste #2 1001 chars]c");
  press(`${ESC}b`, `${ESC}b`);
  expect(marked(editor)).toBe("a|[paste #1 +11 lines]b[paste #2 1001 chars]c");
  press(`${ESC}f`);
  // 删掉前一个,后面的编号减一,内容跟着走;撤销全部回来。
  press("\x7f");
  expect(editor.getText()).toBe("ab[paste #1 1001 chars]c");
  expect(editor.getExpandedText()).toBe(`ab${long}c`);
  press(UNDO);
  expect(editor.getExpandedText()).toBe(`a${lines}b${long}c`);
  // 记号先整个换到新的一行,还放不下才在里面断开;往下走不停在记号中间。
  for (const line of editor.render(12)) expect(visibleWidth(line)).toBe(12);
  expect(
    editor
      .render(12)
      .slice(1, 4)
      .map((line) => stripTerminalSequences(line).trim()),
  ).toEqual(["a", "[paste #1", "+11 lines]"]);
  press(HOME, DOWN);
  expect(marked(editor)).toBe("a|[paste #1 +11 lines]b[paste #2 1001 chars]c");
  press(DOWN);
  expect(marked(editor)).toBe("a[paste #1 +11 lines]|b[paste #2 1001 chars]c");
  press("\r");
  expect(submitted.at(-1)).toBe(`a${lines}b${long}c`);
  // 手打的同样文字不是记号,逐字移动。
  press(..."[paste #1 +11 lines]", LEFT);
  expect(marked(editor)).toBe("[paste #1 +11 lines|]");

  // 粘贴分几次到达、后面跟着别的键;控制字符去掉,按 Kitty 编码的先还原。
  editor.setText("");
  press(`x${ESC}[200~one`, "\x01 two", `\x07${ESC}[106;5uthree${ESC}[73;5u|${ESC}[201~y`);
  expect(editor.getText()).toBe("xone two\nthree    |y");
});

it("frames the visible part of the text", () => {
  const { editor, press } = open(10, { paddingX: 2 });
  press(...Array.from({ length: 8 }, (_, i) => [`${i}`, "\n"]).flat(), ..."end");
  expect(editor.render(20)).toEqual([
    "─── ↑ 4 more ───────",
    ...["4", "5", "6", "7"].map((text) => `  ${text.padEnd(18)}`),
    `  end${ESC}[7m ${ESC}[0m${" ".repeat(14)}`,
    "─".repeat(20),
  ]);
  press(`${ESC}[5~`);
  expect(editor.render(20)[0]).toBe("─── ↑ 3 more ───────");
  expect(editor.render(20).at(-1)).toBe("─── ↓ 1 more ───────");
  // 换了宽度,同样的文字按新宽度重折。
  const words = open();
  words.editor.setText("one two three four");
  const rows = (width: number) =>
    words.editor
      .render(width)
      .slice(1, -1)
      .map((line) => stripTerminalSequences(line).trim());
  expect(rows(12)).toEqual(["one two", "three four"]);
  expect(rows(22)).toEqual(["one two three four"]);
  expect(rows(12)).toEqual(["one two", "three four"]);
  // 比标签还窄时标签截短。
  expect(stripTerminalSequences(editor.render(9)[0] ?? "")).toBe("─── ↑ 3 …");
  // 行正好写满时,行尾的光标借用右边留白的一格;留白可以随时改。
  editor.setText("0123456789");
  expect(editor.render(14)[1]).toBe(`  0123456789${ESC}[7m ${ESC}[0m `);
  editor.setPaddingX(0);
  expect(editor.getPaddingX()).toBe(0);
  expect(editor.render(14)[1]).toBe(`0123456789${ESC}[7m ${ESC}[0m   `);
  editor.setPaddingX(-3.5);
  editor.setAutocompleteMaxVisible(99);
  expect([editor.getPaddingX(), editor.getAutocompleteMaxVisible()]).toEqual([0, 20]);
  editor.setAutocompleteMaxVisible(Number.NaN);
  expect(editor.getAutocompleteMaxVisible()).toBe(5);
});

it("puts the cursor where a line is clicked", () => {
  const { editor, press } = open(10, { paddingX: 2 });
  // 第 0 行是上边线,正文从第 2 列起。
  const at = (row: number, col: number, width = 12) => {
    expect(editor.click(row, col, width)).toBe(true);
    return marked(editor);
  };
  editor.setText("one two three\n中文ab");
  expect(at(1, 4)).toBe("on|e two three\n中文ab");
  // 折行后的第二段;点在字外时停在行尾,点在留白上时停在行首。
  expect(at(2, 3)).toBe("one two t|hree\n中文ab");
  expect(at(3, 11)).toBe("one two three\n中文ab|");
  expect(at(3, 0)).toBe("one two three\n|中文ab");
  // 宽字占两列,点哪一列都落在它前面。
  expect([at(3, 4), at(3, 5)]).toEqual(["one two three\n中|文ab", "one two three\n中|文ab"]);
  expect([editor.click(0, 3, 12), editor.click(4, 3, 12)]).toEqual([false, false]);
  // 正文滚动过之后按露出来的行算。
  editor.setText("");
  press(...Array.from({ length: 8 }, (_, i) => [`${i}`, "\n"]).flat(), ..."end");
  expect(at(1, 2, 20)).toBe("0\n1\n2\n3\n|4\n5\n6\n7\nend");
});

// 补全是异步的:等到没有挂着的去抖计时、排队的查询都已返回再看。
// 读编辑器的私有字段只为同步,不作断言;字段改名时先在这里报错,而不是比较半途状态。
async function settle(editor: Editor): Promise<void> {
  const state = editor as unknown as { debounce?: unknown; queue: Promise<void> };
  expect(state.queue).toBeInstanceOf(Promise);
  for (;;) {
    if (state.debounce) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      continue;
    }
    const task = state.queue;
    await task;
    await new Promise((resolve) => setImmediate(resolve));
    if (!state.debounce && state.queue === task) return;
  }
}

it("completes commands and paths", async () => {
  const root = mkdtempSync(join(tmpdir(), "clarook-complete-"));
  try {
    mkdirSync(join(root, "src", "deep dir"), { recursive: true });
    writeFileSync(join(root, "src", "alpha.ts"), "");
    writeFileSync(join(root, "src", "alpine.ts"), "");
    writeFileSync(join(root, "src", "deep dir", "inner.md"), "");
    writeFileSync(join(root, "README.md"), "");
    const commands = [
      { name: "settings", description: "Open settings" },
      { name: "session", description: "Session tools", argumentHint: "<action>" },
      {
        name: "model",
        description: "Pick a model",
        getArgumentCompletions: (prefix: string) =>
          ["opus", "sonnet", "haiku"]
            .filter((name) => name.startsWith(prefix))
            .map((name) => ({ value: name, label: name })),
      },
    ];
    /** 逐个按键,每一步之后等补全落定;返回文本(光标写成 |)与列表里的名字(选中的带尖括号)。 */
    const type = async (press: Pressed, ...inputs: string[]) => {
      for (const data of inputs) {
        press.press(data);
        await settle(press.editor);
      }
      const shown = press.editor.render(70);
      const from = shown.map((line) => line.startsWith("─")).lastIndexOf(true) + 1;
      return [
        marked(press.editor),
        ...shown.slice(from).map((line) => line.trim().replace("› ", "").replace(/ {2,}/g, "  ")),
      ];
    };
    type Pressed = ReturnType<typeof open>;
    const start = () => {
      const opened = open();
      opened.editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, root));
      return opened;
    };
    const settings = "settings  Open settings";
    const session = "session  <action> — Session tools";
    // 命令名:敲斜线就列出,边敲边筛;下键换选中项,Tab 接受并留一个空格。
    let at = start();
    expect(await type(at, "/")).toEqual(["/|", `<${settings}>`, session, "model  Pick a model"]);
    expect(await type(at, "s", "e")).toEqual(["/se|", `<${settings}>`, session]);
    expect(await type(at, DOWN, "\t")).toEqual(["/session |"]);
    // Enter 接受命令名后直接提交;Esc 关掉列表,文字不动。
    at = start();
    await type(at, ..."/ses", "\r");
    expect(at.submitted).toEqual(["/session"]);
    expect(await type(at, "/", ESC)).toEqual(["/|"]);
    expect(await type(at, "\x7f", ..."a\n/")).toEqual(["a\n/|"]);
    expect(at.editor.isShowingAutocomplete()).toBe(false);
    // 命令参数:随敲随筛;敲全了 Enter 就提交,不用按两次。
    at = start();
    expect(await type(at, ..."/model s")).toEqual(["/model s|", "<sonnet>"]);
    expect(await type(at, "\r")).toEqual(["/model sonnet|"]);
    expect(at.submitted).toEqual([]);
    expect(await type(at, "\x7f", "t")).toEqual(["/model sonnet|", "<sonnet>"]);
    await type(at, "\r");
    expect(at.submitted).toEqual(["/model sonnet"]);
    // 路径:Tab 补上唯一的候选;有几个就列出来,目录在前;带空格的加引号,光标留在引号里接着补。
    at = start();
    expect(await type(at, ..."open sr", "\t")).toEqual(["open src/|"]);
    expect(await type(at, "\t")).toEqual(["open src/|", "<deep dir/>", "alpha.ts", "alpine.ts"]);
    expect(await type(at, "\t")).toEqual([`open "src/deep dir/|"`]);
    expect(await type(at, "\t")).toEqual([`open "src/deep dir/inner.md"|`]);
    at = start();
    expect(await type(at, ..."read ./R", "\t")).toEqual(["read ./README.md|"]);
    expect(await type(at, ..." x src/al", "\t")).toEqual([
      "read ./README.md x src/al|",
      "<alpha.ts>",
      "alpine.ts",
    ]);
    // 移动光标后列表按新的位置重查:空格后面列出当前目录;没有候选就收起。
    expect(await type(at, LEFT, LEFT, LEFT, LEFT, LEFT, LEFT)).toEqual([
      "read ./README.md x |src/al",
      "<src/>",
      "README.md",
    ]);
    expect(await type(at, LEFT)).toHaveLength(1);
    expect(await type(start(), ..."/nothing", "\t")).toEqual(["/nothing|"]);
    // @ 随敲随列:中文与前括号后面不用先敲空格,邮箱里的不算。
    for (const [typed, shown] of [
      ["看@", true],
      ["(@", true],
      ["see @", true],
      ["me@", false],
    ] as const) {
      const { editor } = open();
      editor.setAutocompleteProvider({
        getSuggestions: async () => ({ items: [{ value: "@a.ts", label: "a.ts" }], prefix: "@" }),
        applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
      });
      for (const data of typed) editor.handleInput(data);
      await settle(editor);
      expect([typed, editor.isShowingAutocomplete()]).toEqual([typed, shown]);
    }
    // 绝对路径与命令参数也以斜线开头:Enter 只接受补全,不提交。
    for (const typed of [`look at ${root}/src/al`, `/open ${root}/src/al`]) {
      const { editor, submitted } = open();
      editor.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, root));
      for (const data of typed) editor.handleInput(data);
      await settle(editor);
      editor.handleInput("\t");
      await settle(editor);
      expect(editor.isShowingAutocomplete()).toBe(true);
      editor.handleInput("\r");
      await settle(editor);
      expect(submitted).toEqual([]);
      // 补全写回的路径统一用正斜线;Windows 的临时目录带反斜线。
      expect(editor.getText()).toBe(`${typed.slice(0, -2).replace(/\\/g, "/")}alpha.ts`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
