// 两种渲染器。预期的屏幕用最直接的办法拼出来:标题、正文的一段、页脚、叠层各是几行字,整行写进一个空终端;
// 渲染器增量画出来的屏幕必须与它逐格相同(字符、样式、光标)。选择、搜索、链接按写明的结果核对。
import * as fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { hyperlink } from "../cli/ui/capabilities.js";
import { type Component, Container, CURSOR_MARKER } from "../cli/ui/component.js";
import { TuiAltScreen } from "../cli/ui/fullscreen.js";
import { TuiMainScreen } from "../cli/ui/inline.js";
import { allocate, ScrollView, VStack } from "../cli/ui/layout.js";
import { sliceByColumn, truncateToWidth, visibleWidth } from "../cli/ui/text.js";
import { describeCells, VirtualTerminal } from "./helpers/virtual-terminal.js";

const ESC = "\x1b";

const SAMPLES = [
  "plain line of text",
  `${ESC}[1mbold${ESC}[22m and ${ESC}[38;2;162;115;243mviolet${ESC}[39m words`,
  "中文内容也要对齐，宽字符占两格",
  "emoji 😀 mixed 👍🏽 with text",
  `${ESC}[4munderlined${ESC}[24m then ${ESC}[7minverse${ESC}[27m then plain`,
  `link ${hyperlink("here", "https://example.test")} after`,
  "",
  "a much longer line that will be cut at the edge of a narrow terminal because it keeps going and going",
  "tab   separated   columns",
  `${ESC}[38;2;120;120;120m· dim note${ESC}[39m`,
  `${ESC}[48;2;40;40;60mbackground 背景${ESC}[49m`,
];

/** 一组行,由步骤修改;组件只是把它读出来。 */
function world() {
  const body: string[] = [];
  // 有对话框时焦点在它那里:光标记号同一时刻只出现一处,和真实界面一样。
  const state = { header: "header 0", input: "", dialog: undefined as Placement | undefined };
  const component = (lines: (width: number) => string[]): Component => ({
    render: (width) => lines(width).map((line) => truncateToWidth(line, width, "")),
    invalidate() {},
  });
  return {
    body,
    state,
    header: component(() => [state.header, ""]),
    content: component(() => body),
    footer: component(() => [
      "─".repeat(20),
      `> ${state.input}${state.dialog ? "" : CURSOR_MARKER}`,
      "status line",
    ]),
    dialog: component((width) => [
      `${ESC}[7m${" dialog".padEnd(width - 1)}×${ESC}[27m`,
      `choose 选项 ${CURSOR_MARKER}`,
    ]),
  };
}

/** 叠层的写法,与它在一屏里该占的位置。对话框高两行。 */
const PLACEMENTS = {
  bottom: {
    options: { width: "100%", anchor: "bottom-left" },
    at: (cols: number, rows: number) => ({ row: rows - 2, col: 0, width: cols }),
  },
  center: {
    options: { width: 30, anchor: "center" },
    at: (cols: number, rows: number) => ({
      row: Math.floor((rows - 2) / 2),
      col: Math.floor((cols - 30) / 2),
      width: 30,
    }),
  },
  corner: {
    options: { width: "50%", anchor: "top-right", margin: 1 },
    at: (cols: number) => ({ row: 1, col: cols - 1 - cols / 2, width: cols / 2 }),
  },
} as const;
type Placement = keyof typeof PLACEMENTS;

/** 把一段文字盖到一行的若干列上:左边、中间、右边三截拼起来,被切开的宽字符留空格。 */
function cover(line: string, over: string, col: number, width: number): string {
  const pad = (text: string, size: number) =>
    `${text}${ESC}[0m${" ".repeat(Math.max(0, size - visibleWidth(text)))}`;
  const right = sliceByColumn(line, col + width, 999);
  const gap = Math.max(0, visibleWidth(line) - col - width - visibleWidth(right));
  return `${pad(sliceByColumn(line, 0, col, true), col)}${pad(over, width)}${" ".repeat(gap)}${right}`;
}
/** 盖上对话框;top 是这一屏的第一行在 lines 里的位置。 */
function withDialog(w: ReturnType<typeof world>, lines: string[], cols: number, rows: number) {
  if (!w.state.dialog) return lines;
  const place = PLACEMENTS[w.state.dialog].at(cols, rows);
  const out = [...lines];
  w.dialog.render(place.width).forEach((line, i) => {
    const row = lines.length - rows + place.row + i;
    out[row] = cover(out[row] ?? "", line, place.col, place.width);
  });
  return out;
}

/** 这些行直接写进空终端后的样子,与光标记号所在的位置。 */
async function paint(lines: string[], cols: number) {
  const terminal = new VirtualTerminal(cols, Math.max(1, lines.length));
  terminal.write(
    `${ESC}[?7l${lines.map((line, i) => `${ESC}[${i + 1};1H${line}${ESC}[0m`).join("")}`,
  );
  const y = lines.findIndex((line) => line.includes(CURSOR_MARKER));
  const before = lines[y]?.split(CURSOR_MARKER)[0] ?? "";
  return {
    rows: (await terminal.cells()).map(describeCells),
    cursor: y < 0 ? undefined : { x: Math.min(cols - 1, visibleWidth(before)), y },
  };
}

/** 两种界面共用的步骤:改内容、开关对话框、换尺寸。 */
type Step =
  | { kind: "append"; samples: string[] }
  | { kind: "change"; at: number; sample: string }
  | { kind: "grow" }
  | { kind: "remove"; at: number }
  | { kind: "header"; n: number }
  | { kind: "type"; text: string }
  | { kind: "dialog"; place: Placement | undefined }
  | { kind: "resize"; size: readonly [number, number] }
  | { kind: "key"; key: keyof typeof KEYS };
const KEYS = {
  pageUp: `${ESC}[5~`,
  pageDown: `${ESC}[6~`,
  wheelUp: `${ESC}[<64;10;6M`,
  wheelDown: `${ESC}[<65;10;6M`,
  end: `${ESC}[F`,
  home: `${ESC}[H`,
};
function steps(places: Placement[], sizes: (readonly [number, number])[], keys: boolean) {
  const sample = fc.constantFrom(...SAMPLES);
  const of = (weight: number, arbitrary: fc.Arbitrary<Step>) => ({ weight, arbitrary });
  const kind = <K extends Step["kind"]>(value: K) => fc.constant(value);
  return fc.array(
    fc.oneof(
      of(
        3,
        fc.record({
          kind: kind("append"),
          samples: fc.array(sample, { minLength: 1, maxLength: 9, size: "max" }),
        }),
      ),
      of(2, fc.record({ kind: kind("change"), at: fc.nat(40), sample })),
      of(1, fc.record({ kind: kind("grow") })),
      of(1, fc.record({ kind: kind("remove"), at: fc.nat(40) })),
      of(1, fc.record({ kind: kind("header"), n: fc.nat(99) })),
      of(2, fc.record({ kind: kind("type"), text: fc.constantFrom("a", "中", " ", "😀") })),
      of(2, fc.record({ kind: kind("dialog"), place: fc.constantFrom(undefined, ...places) })),
      of(1, fc.record({ kind: kind("resize"), size: fc.constantFrom(...sizes) })),
      ...(keys
        ? [
            of(
              5,
              fc.record({
                kind: kind("key"),
                key: fc.constantFrom(...(Object.keys(KEYS) as (keyof typeof KEYS)[])),
              }),
            ),
          ]
        : []),
    ),
    { maxLength: 60, size: "max" },
  );
}
function change(
  w: ReturnType<typeof world>,
  step: Step,
  terminal: VirtualTerminal,
  tui: TuiAltScreen | TuiMainScreen,
  overlay: { hide?: (() => void) | undefined },
) {
  const { body, state } = w;
  if (step.kind === "append")
    for (const sample of step.samples) body.push(`${body.length}: ${sample}`);
  else if (step.kind === "change" && body.length)
    body[body.length - 1 - (step.at % body.length)] = `changed ${step.sample}`;
  else if (step.kind === "grow" && body.length) body[body.length - 1] += " +more";
  else if (step.kind === "remove") body.splice(step.at % (body.length + 1), 2);
  else if (step.kind === "header") state.header = `${ESC}[1m▪${ESC}[22m header ${step.n}`;
  else if (step.kind === "type") state.input += step.text;
  else if (step.kind === "resize") terminal.resize(step.size[0], step.size[1]);
  else if (step.kind === "dialog") {
    overlay.hide?.();
    state.dialog = step.place;
    overlay.hide = undefined;
    if (!step.place) return;
    const handle = tui.showOverlay(w.dialog, PLACEMENTS[step.place].options);
    overlay.hide = () => handle.hide();
  }
}

/** 标题、滚动的正文、页脚:全屏界面的布局。 */
function fullscreen(w: ReturnType<typeof world>, terminal: VirtualTerminal, options = {}) {
  const tui = new TuiAltScreen(terminal, true, options);
  const scroll = new ScrollView(w.content, { follow: "end", primary: true });
  tui.setLayoutRoot(
    new VStack([
      { component: w.header, basis: "auto" },
      { component: scroll, basis: 0, grow: 1, minSize: 1 },
      { component: w.footer, basis: "auto", shrink: 1, minSize: 1 },
    ]),
  );
  tui.start();
  return { tui, scroll };
}

afterEach(() => {
  vi.useRealTimers();
});

it("draws the fullscreen layout, scrolled and under dialogs, in both redraw modes", {
  timeout: 30000,
}, async () => {
  await fc.assert(
    fc.asyncProperty(
      steps(
        ["bottom", "center", "corner"],
        [
          [60, 16],
          [44, 12],
          [80, 20],
        ],
        true,
      ),
      fc.constantFrom("cells", "rows"),
      async (script, redraw) => {
        const w = world();
        const terminal = new VirtualTerminal(60, 16);
        const { tui, scroll } = fullscreen(w, terminal, { redraw });
        const overlay = {};
        // 滚动位置的朴素算法:贴着末尾时跟着末尾走,翻页保留四行,滚到末尾又重新贴住。
        let top = 0;
        let follow = true;
        let last = w.body.length;
        for (const step of script) {
          const view = terminal.rows - 5;
          const width = terminal.columns;
          const max = Math.max(0, last - view);
          change(w, step, terminal, tui, overlay);
          // 对话框拿着焦点时,滚动键归它。
          if (step.kind === "key") {
            terminal.feed(KEYS[step.key]);
            const by = {
              pageUp: 4 - view,
              pageDown: view - 4,
              wheelUp: -1,
              wheelDown: 1,
              end: max,
              home: -max,
            }[step.key];
            if (!w.state.dialog) {
              top = Math.max(0, Math.min(max, (follow ? max : top) + by));
              follow = top === max;
            }
          }
          tui.renderNow();
          const height = terminal.rows - 5;
          // 改宽度时按内容重找位置,另有用例;这里只要求结果合法。
          if (terminal.columns !== width && !follow) top = scroll.scrollTop;
          last = w.body.length;
          const end = Math.max(0, last - height);
          top = follow ? end : Math.min(top, end);
          follow ||= top === end;
          const cols = terminal.columns;
          const lines = [
            ...w.header.render(cols),
            ...Array.from({ length: height }, (_, i) => w.content.render(cols)[top + i] ?? ""),
            ...w.footer.render(cols),
          ];
          const wanted = await paint(withDialog(w, lines, cols, terminal.rows), cols);
          expect((await terminal.cells()).map(describeCells)).toEqual(wanted.rows);
          if (wanted.cursor) expect(terminal.cursor).toMatchObject(wanted.cursor);
          expect(scroll.isFollowingEnd).toBe(follow);
        }
        tui.stop({ preserveScreen: true });
      },
    ),
    { numRuns: 20, seed: 20261225 },
  );
});

it("draws inline output and never leaves a wrong line in the scrollback", {
  timeout: 30000,
}, async () => {
  await fc.assert(
    fc.asyncProperty(
      steps(
        ["bottom", "center"],
        [
          [60, 14],
          [44, 10],
          [72, 18],
        ],
        false,
      ),
      fc.constantFrom("cells" as const, "rows" as const),
      async (script, redraw) => {
        const w = world();
        const terminal = new VirtualTerminal(60, 14);
        const tui = new TuiMainScreen(terminal, true, redraw);
        for (const each of [w.header, w.content, w.footer]) tui.addChild(each);
        tui.start();
        const overlay = {};
        for (const step of script) {
          change(w, step, terminal, tui, overlay);
          tui.renderNow();
          const cols = terminal.columns;
          const lines = [w.header, w.content, w.footer].flatMap((each) => each.render(cols));
          // 叠层画在最后一屏上;内容不足一屏时先补空行。
          while (w.state.dialog && lines.length < terminal.rows) lines.push("");
          const wanted = await paint(withDialog(w, lines, cols, terminal.rows), cols);
          const drawn = (await terminal.cells(true)).map(describeCells);
          // 内容变短后下面可以留着空行。
          expect(drawn.splice(lines.length).join("")).toBe("");
          expect(drawn).toEqual(wanted.rows);
          if (wanted.cursor)
            expect(terminal.cursor).toMatchObject({ x: wanted.cursor.x, line: wanted.cursor.y });
        }
        tui.stop({ preserveScreen: true });
      },
    ),
    { numRuns: 20, seed: 20261225 },
  );
});

it("searches, selects by character, word and line, copies and opens links", async () => {
  // 只固定日期:双击按间隔判断;xterm 与自动滚动要用真的计时器。
  vi.useFakeTimers({ toFake: ["Date"] });
  const w = world();
  for (let n = 0; n < 30; n++)
    w.body.push(`${n}: word${n % 5 === 0 ? " Needle" : ""} path/to-file.ts`);
  w.body[12] = "12: 中文needle字";
  w.body[20] = "20: split hay";
  w.body[21] = "stack\tof 21";
  w.body[27] = `27: ${ESC}[38;2;162;115;243mviolet${ESC}[39m words`;
  w.body[28] = `28: see ${hyperlink("here", "https://example.test")} now`;
  const terminal = new VirtualTerminal(60, 16);
  const log: string[] = [];
  const { tui, scroll } = fullscreen(w, terminal, {
    copySelection: async (text: string) => {
      log.push(`copy ${text}`);
      return !text.includes("status");
    },
    openUrl: (url: string) => log.push(`open ${url}`),
  });
  tui.renderNow();
  /** 送进一批输入,画一帧;返回正文第一行的行号,与加亮的文字。右上角的提示、搜索框与超链接不算。 */
  const send = async (...inputs: string[]) => {
    for (const data of inputs) terminal.feed(data);
    await new Promise((resolve) => setImmediate(resolve));
    tui.renderNow();
    const cells = await terminal.cells();
    const lit = cells.flatMap((row, y) => {
      const text = (has: (style: string) => boolean) =>
        row
          .filter((cell, x) => x < 31 && cell.width > 0 && has(cell.style))
          .map((cell) => cell.chars)
          .join("");
      const inverse = text((style) => style.includes("v"));
      const underlined = text((style) => style.includes("u"));
      if (inverse) return [`${y} ${inverse}`];
      return underlined && underlined !== "here" ? [`${y} _${underlined}_`] : [];
    });
    return [scroll.scrollTop, ...lit];
  };
  const screen = async () =>
    (await terminal.cells()).map((row) => row.map((c) => c.chars).join(""));
  const mouse = (code: number, end: "M" | "m") => (x: number, y: number) =>
    `${ESC}[<${code};${x + 1};${y + 1}${end}`;
  const [press, drag, release] = [mouse(0, "M"), mouse(32, "M"), mouse(0, "m")];
  const click = (x: number, y: number) => [press(x, y), release(x, y)];

  // 正文占第 2 到 12 行,停在末尾时第一行是 19。从视口顶往后找第一处;全部命中加下划线,选中的那处反显。
  expect(await send(`${ESC}[102;6u`, ..."needle")).toEqual([19, "8 Needle"]);
  expect((await screen()).slice(1, 3).map((line) => line.slice(31).trim())).toEqual([
    "Find transcript        6/6",
    "> needle",
  ]);
  // 下一处绕回第一处;上一处绕回来。滚到命中处位于视口上三分之一。
  expect(await send("\r")).toEqual([0, "2 Needle", "7 _Needle_", "12 _Needle_"]);
  expect(await send(`${ESC}[13;2u`)).toEqual([19, "8 Needle"]);
  expect(await send(`${ESC}[13;2u`)).toEqual([12, "2 _needle_", "5 Needle"]);
  // 搜索停在末尾时不跟着新内容走;关掉搜索再滚到末尾才跟。
  await send(`${ESC}[13;2u`, "\r");
  w.body.push("30: later");
  expect((await send())[0]).toBe(19);
  w.body.pop();
  expect(await send(`${ESC}[13;2u`)).toEqual([12, "2 _needle_", "5 Needle"]);
  // 改了查询就从当前命中处往后找;被折到两行的词组也找得到,多余的空白不计。
  expect(await send("\x15", ..."hay   STACK")).toEqual([12, "10 hay", "11 stack"]);
  expect(await send(..."zzz")).toEqual([12]);
  expect((await screen())[1]).toMatch(/ No matches +$/);
  // 命中处带颜色时,颜色不漏到这一行的后半段。
  await send("\x15", ..."violet");
  const colored = (await terminal.snapshot()).rows.find((row) => /}27:.*violet/.test(row));
  expect(colored).toMatch(/violet\{0:-1\} \{,,,,,,0:-1,0:-1\}words/);
  expect(await send(ESC)).toEqual([19]);
  expect((await screen())[1]).not.toContain("Find");

  // 拖选:从右下往左上拖也一样;松开即复制,制表符原样。点一下取消选择,不复制。
  expect(await send(press(8, 4), drag(10, 3))).toEqual([19, "3 hay", "4 stack   o"]);
  expect(log).toEqual([]);
  await send(release(10, 3));
  expect(log.splice(0)).toEqual(["copy hay\nstack\to"]);
  expect((await screen())[0]).toMatch(/ Copied! $/);
  expect(await send(...click(2, 6))).toEqual([19]);
  expect(log).toEqual([]);
  // 选区跟着内容走:滚动之后加亮的还是那几行。行尾之外的空白选不中。
  expect(await send(press(50, 5), drag(1, 6), release(1, 6))).toEqual([19, "6 23"]);
  expect(await send(`${ESC}[<64;10;6M`)).toEqual([18, "7 23"]);
  expect(await send(`${ESC}[<65;10;6M`)).toEqual([19, "6 23"]);
  // urxvt 转过滚轮后,移动鼠标的上报还带着滚轮位:不滚动。
  expect(await send(`${ESC}[<96;10;6M`, `${ESC}[<96;11;6M`)).toEqual([19, "6 23"]);
  log.length = 0;
  // 宽字符从哪一半开始拖都算整个字。
  await send(`${ESC}[5~`);
  expect(await send(press(7, 2), drag(5, 2), release(5, 2))).toEqual([12, "2 中文"]);
  expect(log.splice(0)).toEqual(["copy 中文"]);

  // 双击选词,路径当成一个词;三击选整行;隔太久的两下只是两次单击。
  expect(await send(...click(12, 3), ...click(14, 3))).toEqual([12, "3 path/to-file.ts"]);
  expect(await send(...click(14, 3))).toEqual([12, "3 13: word path/to-file.ts"]);
  expect(log.splice(0)).toEqual(["copy path/to-file.ts", "copy 13: word path/to-file.ts"]);
  await send(...click(5, 4));
  vi.setSystemTime(Date.now() + 501);
  expect(await send(...click(5, 4))).toEqual([12]);
  expect(log).toEqual([]);
  // 双击后按住拖:按词扩展,往回拖时起点那个词仍在选区里。
  expect(await send(press(5, 4), drag(12, 5))).toEqual([
    12,
    "4 word path/to-file.ts",
    "5 15: word Needle",
  ]);
  expect(await send(drag(0, 3), release(0, 3))).toEqual([
    12,
    "3 13: word path/to-file.ts",
    "4 14: word",
  ]);
  expect(log.splice(0)).toEqual(["copy 13: word path/to-file.ts\n14: word"]);

  // 按住拖到正文的上边缘:一直往上滚,选区跟着长。窗口失焦就放弃这次拖选。
  await send(press(3, 6), drag(3, 1));
  await vi.waitFor(() => expect(scroll.scrollTop).toBeLessThan(10));
  expect((await send())[1]).toMatch(/^2 /);
  expect(await send(`${ESC}[O`, `${ESC}[I`)).toHaveLength(1);
  const stopped = scroll.scrollTop;
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(scroll.scrollTop).toBe(stopped);
  expect(await send(release(3, 1))).toEqual([stopped]);
  expect(log).toEqual([]);

  // 拖到下边缘往下滚,拖回中间就停。
  await send(press(3, 6), drag(3, 12));
  await vi.waitFor(() => expect(scroll.scrollTop).toBeGreaterThan(stopped));
  await send(drag(3, 6));
  const paused = scroll.scrollTop;
  await new Promise((resolve) => setTimeout(resolve, 120));
  expect(scroll.scrollTop).toBe(paused);
  await send(`${ESC}[O`);

  // 页脚不在滚动区里,照样能选;复制失败时说失败。
  expect(await send(...click(1, 15), ...click(1, 15))).toEqual([paused, "15 status"]);
  expect(log.splice(0)).toEqual(["copy status"]);
  expect((await screen()).join("\n")).toContain(" Copy failed ");
  // 点超链接打开它,不复制;在链接上按下再拖开是选择。
  await send(`${ESC}[F`);
  expect(await send(...click(9, 11))).toEqual([19]);
  expect(log.splice(0)).toEqual(["open https://example.test"]);
  // 有的终端在按下的那一格里也报移动:仍是单击与双击。
  vi.setSystemTime(Date.now() + 501);
  expect(await send(press(9, 11), drag(9, 11), release(9, 11))).toEqual([19]);
  expect(log.splice(0)).toEqual(["open https://example.test"]);
  const jitter = [press(5, 11), drag(5, 11), release(5, 11)];
  expect(await send(...jitter, ...jitter)).toEqual([19, "11 see"]);
  expect(log.splice(0)).toEqual(["copy see"]);
  await send(press(9, 11), drag(10, 11), release(9, 11));
  expect(log.filter((entry) => entry.startsWith("open"))).toEqual([]);
  // 往上滚过一行之后,内容缩短到又停在末尾:重新跟着末尾走。
  await send(`${ESC}[<64;10;6M`);
  w.body.length = 29;
  expect((await send())[0]).toBe(18);
  w.body.push("29: back", "30: more");
  expect((await send())[0]).toBe(20);

  // 退出全屏后留在主屏上的内容:整篇都在,不只是滚动区当时露出的几行。
  tui.stop();
  const left = (await terminal.screen()).map((line) => line.trimEnd());
  expect(left.slice(0, 3)).toEqual(["header 0", "", "0: word Needle path/to-file.ts"]);
  expect(left.slice(-5)).toEqual(["29: back", "30: more", "─".repeat(20), ">", "status line"]);
  expect(left).toHaveLength(2 + w.body.length + 3);

  // 没有别的写剪贴板的办法时用 OSC 52;关掉"选中即复制"就只加亮。
  for (const copyOnSelect of [true, false]) {
    const plain = new VirtualTerminal(30, 8);
    const opened = fullscreen(w, plain, { copyOnSelect });
    opened.tui.renderNow();
    for (const data of [press(0, 0), drag(5, 0), release(5, 0)]) plain.feed(data);
    expect(plain.raw.join("").includes(`${ESC}]52;c;${btoa("header")}\x07`)).toBe(copyOnSelect);
    opened.tui.stop({ preserveScreen: true });
  }
});

it("divides the height by weight within the limits of each part", () => {
  const part = { render: () => [], invalidate() {} };
  const sizes = (entries: object[], natural: number[], available?: number) =>
    allocate(
      entries.map((entry) => ({ component: part, ...entry })),
      natural,
      available,
    );
  // 没有总高度时按起始高度;起始高度受上下限约束。
  expect(sizes([{}, { basis: 4 }, { minSize: 3 }, { maxSize: 2 }], [5, 9, 1, 8])).toEqual([
    5, 4, 3, 2,
  ]);
  // 多出来的只分给要长的,按权重,到上限为止,余下的给别人。
  expect(sizes([{}, { grow: 1 }, { grow: 3 }], [2, 0, 0], 10)).toEqual([2, 2, 6]);
  expect(sizes([{ grow: 1, maxSize: 2 }, { grow: 1 }], [0, 0], 10)).toEqual([2, 8]);
  expect(sizes([{}, {}], [2, 3], 10)).toEqual([2, 3]);
  // 不够时按权重乘高度收,到下限为止;不肯收的不动。
  expect(sizes([{}, {}], [8, 4], 6)).toEqual([4, 2]);
  expect(sizes([{ minSize: 7 }, {}, { shrink: 0 }], [8, 6, 3], 12)).toEqual([7, 2, 3]);
  expect(sizes([{ shrink: 0 }, { shrink: 0 }], [4, 4], 5)).toEqual([4, 4]);
  // 页脚被压到一行时,露出来的是有光标的那一行。
  const w = world();
  const terminal = new VirtualTerminal(20, 4);
  const { tui, scroll } = fullscreen(w, terminal);
  tui.renderNow();
  expect(scroll.viewportHeight).toBe(1);
  tui.stop({ preserveScreen: true });
});

it("places Kitty images once, crops them while scrolling and removes them when they leave", async () => {
  const { setCapabilityOverrides } = await import("../cli/ui/capabilities.js");
  const { expandImageSlots, Image, imageSlot, setCellSize, sliceImageLines } = await import(
    "../cli/ui/image.js"
  );
  const { testImage } = await import("./helpers/image.js");
  setCapabilityOverrides({ images: "kitty" });
  // 让这张小图占 6 行,滚动时才有"露出一部分"的情况。
  setCellSize({ widthPx: 1, heightPx: 1 });
  try {
    const image = new Image(
      testImage.data,
      testImage.mimeType,
      { fallbackColor: (text) => text },
      {
        maxWidthCells: 12,
        maxHeightCells: 6,
      },
    );
    // 叠层里自己切行的查看器:标题、一张最高 5 行的图、结尾,一页 6 行。
    const viewer = (state: { offset: number }): Component => ({
      render: (width) =>
        sliceImageLines(
          expandImageSlots(["viewer", imageSlot(testImage), "end"], width, 5, 12),
          state.offset,
          state.offset + 6,
        ),
      invalidate() {},
    });
    const before = Array.from({ length: 4 }, (_, n) => `before ${n}`);
    const after = Array.from({ length: 30 }, (_, n) => `after ${n}`);
    const content: Component = {
      render: (width) => [...before, ...image.render(width), ...after],
      invalidate() {},
    };
    const terminal = new VirtualTerminal(40, 12);
    const tui = new TuiAltScreen(terminal, true);
    const scroll = new ScrollView(content, { primary: true });
    tui.setLayoutRoot(new VStack([{ component: scroll, basis: 0, grow: 1 }]));
    tui.start();
    const frame = () => {
      const from = terminal.raw.length;
      tui.renderNow();
      return terminal.raw.slice(from).join("");
    };
    const rows = image.render(40).length;
    expect(rows).toBeGreaterThan(2);
    const first = frame();
    expect(first.split("a=T").length - 1).toBe(1);
    expect(first).toContain(`i=${image.id},c=`);
    // 没有变化的一帧不再碰图片。
    expect(frame()).not.toContain("\x1b_G");
    // 往下滚两行:图片上半截还在。数据不重传,只撤掉再摆,带裁剪参数。
    scroll.scrollBy(before.length + 2);
    const cropped = frame();
    expect(cropped).toContain("a=d,d=a");
    expect(cropped).not.toContain("a=T");
    expect(cropped).toMatch(
      new RegExp(`a=p,q=2,C=1,i=${image.id},c=\\d+,r=${rows - 2},y=\\d+,h=\\d+`),
    );
    // 滚出视口:撤掉摆放,不再摆。
    scroll.scrollBy(rows + 4);
    const gone = frame();
    expect(gone).toContain("a=d,d=a");
    expect(gone).not.toContain("a=p");
    // 滚回来:终端里还留着数据,只摆放。
    scroll.scrollToStart();
    const back = frame();
    expect(back).toContain("a=p");
    expect(back).not.toContain("a=T");
    // 叠层查看器盖住正文图片的上两行:查看器的图传一次,正文的图只摆没被盖住的下半截。
    const view = { offset: 0 };
    const overlay = tui.showOverlay(viewer(view), { width: "100%", anchor: "top-left" });
    const opened = frame();
    const shown = /a=T,f=100,q=2,C=1,i=(\d+),c=\d+,r=5;/.exec(opened)?.[1];
    expect(shown).toBeDefined();
    expect(shown).not.toBe(String(image.id));
    expect(opened.split("a=T").length - 1).toBe(1);
    expect(opened).toMatch(new RegExp(`a=p,q=2,C=1,i=${image.id},c=\\d+,r=${rows - 2},y=\\d+`));
    // 查看器往下滚两行:它的图只剩下面四行,带裁剪重摆,不重传。
    view.offset = 2;
    const scrolled = frame();
    expect(scrolled).not.toContain("a=T");
    expect(scrolled).toMatch(new RegExp(`a=p,q=2,C=1,i=${shown},c=\\d+,r=4,y=\\d+`));
    // 关掉查看器:撤掉全部摆放,只把正文的图完整摆回去。
    overlay.hide();
    const closed = frame();
    expect(closed).toContain("a=d,d=a");
    expect(closed).not.toContain(`i=${shown},`);
    expect(closed).toMatch(new RegExp(`a=p,q=2,C=1,i=${image.id},c=\\d+,r=${rows}${ESC}`));
    tui.stop({ preserveScreen: true });

    // 行内模式:图片随所在的行画一次;别处的行变了不重画它,它自己的行被删掉时删图。
    const inlineTerminal = new VirtualTerminal(40, 30);
    const inline = new TuiMainScreen(inlineTerminal, true);
    const lines = { tail: ["tail"], showImage: true };
    inline.addChild({
      render: (width) => [...(lines.showImage ? image.render(width) : []), ...lines.tail],
      invalidate() {},
    });
    inline.start();
    const inlineFrame = () => {
      const from = inlineTerminal.raw.length;
      inline.renderNow();
      return inlineTerminal.raw.slice(from).join("");
    };
    expect(inlineFrame().split("a=T").length - 1).toBe(1);
    lines.tail = ["tail changed", "one more"];
    expect(inlineFrame()).not.toContain("\x1b_G");
    lines.showImage = false;
    expect(inlineFrame()).toContain(`a=d,d=I,i=${image.id}`);
    expect((await inlineTerminal.screen()).map((line) => line.trimEnd())).toEqual([
      "tail changed",
      "one more",
    ]);
    // 行内模式的叠层查看器:被盖住的正文图片先删掉,查看器的图按露出的行画;关掉后删查看器的图、重画正文的图。
    lines.showImage = true;
    expect(inlineFrame()).toContain(`i=${image.id},`);
    const inlineView = { offset: 0 };
    const inlineOverlay = inline.showOverlay(viewer(inlineView), {
      width: "100%",
      anchor: "top-left",
    });
    const inlineOpened = inlineFrame();
    const inlineShown = /a=T,f=100,q=2,C=1,i=(\d+),c=\d+,r=5;/.exec(inlineOpened)?.[1];
    expect(inlineShown).toBeDefined();
    expect(inlineOpened).toContain(`a=d,d=I,i=${image.id}`);
    expect(inlineOpened).not.toContain(`a=T,f=100,q=2,C=1,i=${image.id},`);
    // 滚动后图片换了行:旧的先删,新的后画,画完的不能又被删掉。
    inlineView.offset = 2;
    const inlineScrolled = inlineFrame();
    expect(inlineScrolled).toMatch(
      new RegExp(`a=T,f=100,q=2,C=1,i=${inlineShown},c=\\d+,r=4,y=\\d+`),
    );
    expect(inlineScrolled.lastIndexOf(`a=d,d=I,i=${inlineShown}`)).toBeLessThan(
      inlineScrolled.lastIndexOf(`a=T,f=100,q=2,C=1,i=${inlineShown},`),
    );
    inlineOverlay.hide();
    const inlineClosed = inlineFrame();
    expect(inlineClosed).toContain(`a=d,d=I,i=${inlineShown}`);
    expect(inlineClosed).toContain(`a=T,f=100,q=2,C=1,i=${image.id},`);
    expect(inlineClosed).not.toContain(`a=T,f=100,q=2,C=1,i=${inlineShown},`);
    inline.stop({ preserveScreen: true });

    // 外来文字带着图片序列或记号的开头、图片数据里夹着控制字符:别的终端序列仍然写不出去。
    const planted = "\x1b]52;c;eA==\x07";
    const forged = new Image(
      `${testImage.data}\x1b\\${planted}`,
      testImage.mimeType,
      { fallbackColor: (text) => text },
      { maxWidthCells: 12 },
    );
    const foreign = [
      `\x1b_Gx\x1b\\${planted}kitty`,
      `\x1b]1337;File=x\x07${planted}iterm`,
      `\x1b_clarook:image;999999;2;2\x07${planted}mark`,
      `${planted}own${forged.render(40)[0]}`,
    ];
    for (const Screen of [TuiAltScreen, TuiMainScreen]) {
      const shown = new VirtualTerminal(40, 30);
      const screen = new Screen(shown, true);
      screen.addChild({ render: () => foreign, invalidate() {} });
      screen.start();
      screen.renderNow();
      expect(shown.raw.join("")).toContain("a=T");
      expect(shown.raw.join("")).not.toContain("\x1b]52");
      screen.stop({ preserveScreen: true });
    }
    // iTerm2 的图片是整行原样写的:自己的照写,数据里的控制字符同样去掉。
    setCapabilityOverrides({ images: "iterm2" });
    const iterm = new VirtualTerminal(40, 30);
    const itermScreen = new TuiMainScreen(iterm, true);
    itermScreen.addChild(forged);
    itermScreen.start();
    itermScreen.renderNow();
    expect(iterm.raw.join("")).toContain(`preserveAspectRatio=1:${testImage.data}`);
    expect(iterm.raw.join("")).not.toContain("\x1b]52");
    itermScreen.stop({ preserveScreen: true });
  } finally {
    setCapabilityOverrides({});
    setCellSize({ widthPx: 9, heightPx: 18 });
  }
});

it("滚动区只画露出来的行:报得出行数的组件看不见就不画,滚到时才画,单击仍落在对的那一个", async () => {
  const drawn: number[] = [];
  const clicked: number[] = [];
  const copied: string[] = [];
  let second = "second row";
  const content = new Container();
  for (let n = 0; n < 50; n++)
    content.addChild({
      rowCount: (width) => (width < 20 ? undefined : 2),
      render: () => {
        drawn.push(n);
        return [`item ${n}`, second];
      },
      click: () => {
        clicked.push(n);
        return true;
      },
      invalidate() {},
    });
  const terminal = new VirtualTerminal(30, 6);
  const tui = new TuiAltScreen(terminal, true, {
    copySelection: async (text) => copied.push(text) > 0,
  });
  const scroll = new ScrollView(content, { follow: "end", primary: true });
  tui.setLayoutRoot(new VStack([{ component: scroll, basis: 0, grow: 1 }]));
  tui.start();
  const frame = async () => {
    drawn.length = 0;
    tui.renderNow();
    const rows = (await terminal.screen()).map((row) => row.trimEnd());
    return { rows, drawn: [...drawn] };
  };
  const end = await frame();
  expect(end.rows.slice(0, 2)).toEqual(["item 47", "second row"]);
  expect(end.drawn).toEqual([47, 48, 49]);
  scroll.scrollTo(21);
  const middle = await frame();
  expect(middle.rows[1]).toBe("item 11");
  expect(middle.drawn).toEqual([10, 11, 12, 13]);
  terminal.feed("\x1b[<0;3;2M");
  terminal.feed("\x1b[<0;3;2m");
  expect(clicked).toEqual([11]);
  // 拖选跨屏时,松手前内容刚变、还没重画:复制的是屏幕上那一帧的文字,滚出去的几行也一样。
  terminal.feed("\x1b[<0;1;2M");
  terminal.feed("\x1b[<32;3;3M");
  await frame();
  scroll.scrollTo(33);
  await frame();
  terminal.feed("\x1b[<32;30;2M");
  await frame();
  second = "changed";
  terminal.feed("\x1b[<0;30;2m");
  expect(copied[0]?.split("\n").slice(0, 4)).toEqual([
    "item 11",
    "second row",
    "item 12",
    "second row",
  ]);
  expect(copied[0]).not.toContain("changed");
  scroll.scrollTo(21);
  // 退出时抄进终端的整篇画不出来:说一行原因,终端照样收回。
  const broken = new VirtualTerminal(60, 6);
  const failing = new TuiAltScreen(broken, true);
  let fails = false;
  failing.setLayoutRoot(
    new VStack([
      {
        component: {
          render: () => {
            if (fails) throw new Error("bad event");
            return ["fine"];
          },
          invalidate() {},
        },
      },
    ]),
  );
  failing.start();
  failing.renderNow();
  fails = true;
  failing.stop();
  expect(await broken.screen()).toContain("The conversation could not be copied here: bad event");
  // 说不准行数的宽度照旧全画,位置不受影响。
  terminal.resize(18, 6);
  expect((await frame()).rows).toContain("item 11");
  tui.stop();
});
