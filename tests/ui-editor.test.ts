// 自己的多行编辑器、选单与补全提供者与此前使用的界面库对照。库在迁移期间只作基准。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as reference from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { CombinedAutocompleteProvider } from "../cli/ui/autocomplete.js";
import { Editor } from "../cli/ui/editor.js";
import { random } from "./helpers/random.js";

const ESC = "\x1b";
const same = (text: string) => text;
const theme = {
  borderColor: same,
  selectList: {
    selectedPrefix: same,
    selectedText: (text: string) => `${ESC}[7m${text}${ESC}[27m`,
    description: same,
    scrollInfo: same,
    noMatch: same,
  },
};

function pair(rows = 24) {
  const host = { requestRender() {}, terminal: { rows } };
  const own = new Editor(host, theme, { paddingX: 1 });
  const theirs = new reference.Editor(host as unknown as reference.TUI, theme, { paddingX: 1 });
  const submitted: { own: string[]; theirs: string[] } = { own: [], theirs: [] };
  own.onSubmit = (text) => {
    submitted.own.push(text);
    own.addToHistory(text);
  };
  theirs.onSubmit = (text) => {
    submitted.theirs.push(text);
    theirs.addToHistory(text);
  };
  return { own, theirs, submitted };
}

function assertSame(
  own: Editor,
  theirs: reference.Editor,
  width: number,
  context: () => string,
): void {
  const mismatch =
    own.getText() !== theirs.getText()
      ? "text"
      : own.getExpandedText() !== theirs.getExpandedText()
        ? "expanded text"
        : JSON.stringify(own.getCursor()) !== JSON.stringify(theirs.getCursor())
          ? "cursor"
          : own.render(width).join("\n") !== theirs.render(width).join("\n")
            ? "render"
            : undefined;
  if (mismatch)
    throw new Error(
      `${mismatch} differs: ${context()}\nown    ${JSON.stringify([own.getText(), own.getCursor()])}\ntheirs ${JSON.stringify([theirs.getText(), theirs.getCursor()])}`,
    );
}

// 补全是异步的:等到两边都没有挂着的去抖计时、排队的查询都已返回再比较。
// 读两个编辑器的私有字段只为同步,不作断言;字段改名时先在这里报错,而不是比较半途状态。
type OwnPending = { debounce?: unknown; queue: Promise<void> };
type ReferencePending = {
  autocompleteDebounceTimer?: unknown;
  autocompleteRequestTask: Promise<void>;
};
async function settle(own: Editor, theirs?: reference.Editor): Promise<void> {
  const a = own as unknown as OwnPending;
  const b = theirs as unknown as ReferencePending | undefined;
  expect(a.queue).toBeInstanceOf(Promise);
  if (b) expect(b.autocompleteRequestTask).toBeInstanceOf(Promise);
  for (;;) {
    if (a.debounce || b?.autocompleteDebounceTimer) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      continue;
    }
    const tasks = [a.queue, b?.autocompleteRequestTask] as const;
    await Promise.all(tasks);
    await new Promise((resolve) => setImmediate(resolve));
    if (
      !a.debounce &&
      !b?.autocompleteDebounceTimer &&
      a.queue === tasks[0] &&
      b?.autocompleteRequestTask === tasks[1]
    )
      return;
  }
}

// Windows CI 上随机按键脚本超过缺省的 5 秒。
it("edits multiple lines like the reference library over random key scripts", {
  timeout: 30000,
}, () => {
  const typed = [
    ..."abc de.f-g(h) \\",
    "中",
    "文字",
    "😀",
    "é",
    "  ",
    "foo_bar",
    "x/y",
    "a longer run of words that makes lines wrap",
  ];
  const big = Array.from({ length: 14 }, (_, i) => `pasted line ${i}`).join("\n");
  const keys = [
    `${ESC}[A`,
    `${ESC}[A`,
    `${ESC}[B`,
    `${ESC}[B`,
    `${ESC}[C`,
    `${ESC}[D`,
    `${ESC}[D`,
    `${ESC}[H`,
    `${ESC}[F`,
    `${ESC}b`,
    `${ESC}f`,
    `${ESC}[5~`,
    `${ESC}[6~`,
    "\x7f",
    "\x7f",
    `${ESC}[3~`,
    "\x17", // Ctrl+W
    `${ESC}d`,
    "\x15", // Ctrl+U
    "\x0b", // Ctrl+K
    "\x19", // Ctrl+Y
    `${ESC}y`,
    "\x1f", // Ctrl+-
    "\n",
    "\n",
    `${ESC}[13;2u`,
    "\r",
    "\x1d", // Ctrl+]:跳到下一个字符
    `${ESC}\x1d`,
    `${ESC}[200~short paste${ESC}[201~`,
    `${ESC}[200~two\r\nlines\twith tab${ESC}[201~`,
    `${ESC}[200~${big}${ESC}[201~`,
    `${ESC}[200~${"x".repeat(1200)}${ESC}[201~`,
    `${ESC}[200~/tmp/path${ESC}[201~`,
    `${ESC}[97u`,
    `${ESC}[32;2u`,
  ];
  let steps = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const next = random(seed);
    const { own, theirs, submitted } = pair(seed % 3 === 0 ? 60 : 24);
    own.focused = theirs.focused = seed % 2 === 0;
    const script: string[] = [];
    for (let i = 0; i < 150; i++) {
      const pool = next() < 0.5 ? typed : keys;
      const data = pool[Math.floor(next() * pool.length)] as string;
      script.push(data.length > 40 ? `${data.slice(0, 20)}…(${data.length})` : data);
      own.handleInput(data);
      theirs.handleInput(data);
      assertSame(
        own,
        theirs,
        [9, 20, 34, 80][i % 4] as number,
        () => `seed ${seed} after ${JSON.stringify(script)}`,
      );
      steps++;
    }
    expect(submitted.own).toEqual(submitted.theirs);
  }
  expect(steps).toBe(9000);

  // 外部接口:设置文本、在光标处插入、撤销、历史。
  const { own, theirs } = pair();
  for (const editor of [own, theirs]) {
    editor.setText("first\r\nsecond\tline");
    editor.insertTextAtCursor(" plus\nthird");
    editor.addToHistory("older entry");
    editor.addToHistory("newest entry");
    editor.handleInput("\x1f");
    editor.handleInput(`${ESC}[H`);
    editor.handleInput(`${ESC}[A`);
    editor.handleInput(`${ESC}[A`);
  }
  assertSame(own, theirs, 40, () => "public methods");
  // 撤销回到两行文本,行首再按两次上键:第一次到首行,第二次翻出最近一条历史。
  expect(own.getText()).toBe("newest entry");
});

it("completes commands and paths like the reference library", async () => {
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
    const scripts: string[][] = [
      ["/", "s", "e", `${ESC}[B`, "\t"],
      ["/", "m", "o", "\t", "s", "\t"],
      ["/", "s", "e", "s", "\r"],
      [..."see ", "s", "r", "c", "/", "a", "l", "\t", "\t"],
      [..."open ", "s", "r", "\t", "d", "\t", "\t"],
      [..."read ./R", "\t", " ", ..."and ", "\t", ESC],
      [..."/nothing", "\t", ..." x"],
      [..."a\nb ", "s", "r", "c", "/", `${ESC}[A`, `${ESC}[B`, `${ESC}[B`, "\r"],
    ];
    for (const script of scripts) {
      const { own, theirs, submitted } = pair();
      own.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, root));
      theirs.setAutocompleteProvider(new reference.CombinedAutocompleteProvider(commands, root));
      const done: string[] = [];
      for (const data of script) {
        done.push(data);
        own.handleInput(data);
        theirs.handleInput(data);
        await settle(own, theirs);
        expect(own.isShowingAutocomplete()).toBe(theirs.isShowingAutocomplete());
        assertSame(own, theirs, 70, () => JSON.stringify(done));
      }
      expect(submitted.own).toEqual(submitted.theirs);
    }
    // 绝对路径与命令参数也以斜线开头:Enter 只接受补全,不提交(参考库在这里会直接提交)。
    for (const typed of [`look at ${root}/src/al`, `/open ${root}/src/al`]) {
      const { own, submitted } = pair();
      own.setAutocompleteProvider(new CombinedAutocompleteProvider(commands, root));
      for (const data of typed) own.handleInput(data);
      await settle(own);
      own.handleInput("\t");
      await settle(own);
      expect(own.isShowingAutocomplete()).toBe(true);
      own.handleInput("\r");
      await settle(own);
      expect(submitted.own).toEqual([]);
      // 补全写回的路径统一用正斜线;Windows 的临时目录带反斜线。
      expect(own.getText()).toBe(`${typed.slice(0, -2).replace(/\\/g, "/")}alpha.ts`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
