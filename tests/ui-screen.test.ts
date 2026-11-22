// 自己的两种渲染器与此前使用的界面库对照:同样的组件树与同样的操作,
// 输出各自喂进 xterm 无头模拟器,模拟器里的屏幕(字符、样式、光标)逐步相同。库在迁移期间只作基准。
import * as reference from "@earendil-works/pi-tui";
import { expect, it } from "vitest";
import { type Component, CURSOR_MARKER } from "../cli/ui/component.js";
import { TuiAltScreen } from "../cli/ui/fullscreen.js";
import { TuiMainScreen } from "../cli/ui/inline.js";
import { ScrollView, VStack } from "../cli/ui/layout.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

const ESC = "\x1b";

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const SAMPLES = [
  "plain line of text",
  `${ESC}[1mbold${ESC}[22m and ${ESC}[38;2;162;115;243mviolet${ESC}[39m words`,
  "中文内容也要对齐，宽字符占两格",
  "emoji 😀 mixed 👍🏽 with text",
  `${ESC}[4munderlined${ESC}[24m then ${ESC}[7minverse${ESC}[27m then plain`,
  `link ${ESC}]8;;https://example.test${ESC}\\here${ESC}]8;;${ESC}\\ after`,
  "",
  "a much longer line that will be cut at the edge of a narrow terminal because it keeps going and going",
  "tab\tseparated\tcolumns",
  `${ESC}[38;2;120;120;120m· dim note${ESC}[39m`,
];

/** 两边共用的内容:一组行,由步骤修改;组件只是把它读出来。 */
function world() {
  const body: string[] = [];
  // 有对话框时焦点在它那里:光标记号同一时刻只出现一处,和真实界面一样。
  const state = { header: "header 0", input: "", dialog: false };
  const cut = (line: string, width: number) => reference.truncateToWidth(line, width, "");
  const component = (lines: (width: number) => string[]): Component => ({
    render: (width) => lines(width).map((line) => cut(line, width)),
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
      `${ESC}[7m${" dialog".padEnd(width)}${ESC}[27m`,
      `choose 选项 ${CURSOR_MARKER}`,
    ]),
  };
}

async function compare(own: VirtualTerminal, theirs: VirtualTerminal, context: () => string) {
  const a = await own.snapshot();
  const b = await theirs.snapshot();
  for (let row = 0; row < Math.max(a.rows.length, b.rows.length); row++)
    if (a.rows[row] !== b.rows[row])
      throw new Error(
        `row ${row} differs ${context()}\nown    ${JSON.stringify(a.rows[row])}\ntheirs ${JSON.stringify(b.rows[row])}`,
      );
  if (a.cursor !== b.cursor) throw new Error(`cursor ${a.cursor} vs ${b.cursor} ${context()}`);
}

it("draws the fullscreen layout like the reference library, in both redraw modes", async () => {
  let steps = 0;
  for (const redraw of ["cells", "rows"] as const)
    for (let seed = 1; seed <= 4; seed++) {
      const next = random(seed * 7);
      const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
      const w = world();
      const ownTerminal = new VirtualTerminal(60, 16);
      const theirTerminal = new VirtualTerminal(60, 16);
      const own = new TuiAltScreen(ownTerminal, true, { redraw });
      const theirs = new reference.TuiAltScreen(theirTerminal, true);
      own.setLayoutRoot(
        new VStack([
          { component: w.header, basis: "auto" },
          {
            component: new ScrollView(w.content, { follow: "end", primary: true }),
            basis: 0,
            grow: 1,
            minSize: 1,
          },
          { component: w.footer, basis: "auto", shrink: 1, minSize: 1 },
        ]),
      );
      theirs.setLayoutRoot(
        new reference.VStack([
          { component: w.header, basis: "auto" },
          {
            component: new reference.ScrollView(w.content, { follow: "end", primary: true }),
            basis: 0,
            grow: 1,
            minSize: 1,
          },
          { component: w.footer, basis: "auto", shrink: 1, minSize: 1 },
        ]),
      );
      own.start();
      theirs.start();
      let overlays: { hide(): void }[] = [];
      const log: string[] = [];
      const feed = (data: string) => {
        ownTerminal.feed(data);
        theirTerminal.feed(data);
      };
      const actions: [string, () => void][] = [
        ["append", () => w.body.push(`${w.body.length}: ${pick(SAMPLES)}`)],
        [
          "append many",
          () => {
            for (let n = 0; n < 9; n++) w.body.push(`${w.body.length}: ${pick(SAMPLES)}`);
          },
        ],
        [
          "change",
          () => {
            if (w.body.length)
              w.body[Math.floor(next() * w.body.length)] = `changed ${pick(SAMPLES)}`;
          },
        ],
        [
          "change last",
          () => {
            if (w.body.length) w.body[w.body.length - 1] += " +more";
          },
        ],
        [
          "remove",
          () => {
            w.body.splice(Math.floor(next() * w.body.length), 2);
          },
        ],
        [
          "header",
          () => {
            w.state.header = `${ESC}[1m▪${ESC}[22m header ${Math.floor(next() * 100)}`;
          },
        ],
        [
          "type",
          () => {
            w.state.input += pick(["a", "中", " ", "😀"]);
          },
        ],
        ["page up", () => feed(`${ESC}[5~`)],
        ["page down", () => feed(`${ESC}[6~`)],
        ["wheel up", () => feed(`${ESC}[<64;10;6M`)],
        ["wheel down", () => feed(`${ESC}[<65;10;6M`)],
        ["end", () => feed(`${ESC}[F`)],
        ["home", () => feed(`${ESC}[H`)],
        [
          "overlay",
          () => {
            const options = pick([
              { width: "100%", anchor: "bottom-left" },
              { width: 30, anchor: "center" },
              { width: "50%", anchor: "top-right", margin: 1 },
            ] as const);
            for (const overlay of overlays.splice(0)) overlay.hide();
            w.state.dialog = true;
            overlays = [own.showOverlay(w.dialog, options), theirs.showOverlay(w.dialog, options)];
          },
        ],
        [
          "hide overlay",
          () => {
            w.state.dialog = false;
            for (const overlay of overlays.splice(0)) overlay.hide();
          },
        ],
        [
          "select",
          () => {
            feed(`${ESC}[<0;4;5M`);
            feed(`${ESC}[<32;22;7M`);
          },
        ],
        [
          "resize",
          () => {
            const size = pick([
              [60, 16],
              [44, 12],
              [80, 20],
            ] as const);
            ownTerminal.resize(size[0], size[1]);
            theirTerminal.resize(size[0], size[1]);
          },
        ],
      ];
      for (let step = 0; step < 70; step++) {
        const [name, run] = pick(actions);
        log.push(name);
        run();
        own.renderNow();
        theirs.renderNow();
        await compare(
          ownTerminal,
          theirTerminal,
          () => `${redraw} seed ${seed} after ${log.join(", ")}`,
        );
        steps++;
      }
      own.stop({ preserveScreen: true });
      theirs.stop({ preserveScreen: true });
    }
  expect(steps).toBe(560);
});

it("draws inline output like the reference library, including scrollback", async () => {
  let steps = 0;
  for (let seed = 1; seed <= 6; seed++) {
    const next = random(seed * 13);
    const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
    const w = world();
    const ownTerminal = new VirtualTerminal(60, 14);
    const theirTerminal = new VirtualTerminal(60, 14);
    const own = new TuiMainScreen(ownTerminal, true);
    const theirs = new reference.TuiMainScreen(theirTerminal, true);
    for (const tui of [own, theirs]) {
      tui.addChild(w.header);
      tui.addChild(w.content);
      tui.addChild(w.footer);
      tui.start();
    }
    let overlays: { hide(): void }[] = [];
    const log: string[] = [];
    const actions: [string, () => void][] = [
      ["append", () => w.body.push(`${w.body.length}: ${pick(SAMPLES)}`)],
      ["append", () => w.body.push(`${w.body.length}: ${pick(SAMPLES)}`)],
      [
        "append many",
        () => {
          for (let n = 0; n < 6; n++) w.body.push(`${w.body.length}: ${pick(SAMPLES)}`);
        },
      ],
      [
        "change last",
        () => {
          if (w.body.length) w.body[w.body.length - 1] += " +more";
        },
      ],
      [
        "change recent",
        () => {
          if (w.body.length)
            w.body[Math.max(0, w.body.length - 1 - Math.floor(next() * 4))] =
              `changed ${pick(SAMPLES)}`;
        },
      ],
      [
        "change old",
        () => {
          if (w.body.length) w.body[Math.floor(next() * w.body.length)] = `old ${pick(SAMPLES)}`;
        },
      ],
      [
        "remove tail",
        () => {
          w.body.splice(Math.max(0, w.body.length - 2), 2);
        },
      ],
      [
        "type",
        () => {
          w.state.input += pick(["a", "中", " ", "😀"]);
        },
      ],
      [
        "erase",
        () => {
          w.state.input = w.state.input.slice(0, -1);
        },
      ],
      [
        "overlay",
        () => {
          const options = pick([
            { width: "100%", anchor: "bottom-left" },
            { width: 30, anchor: "center" },
          ] as const);
          for (const overlay of overlays.splice(0)) overlay.hide();
          w.state.dialog = true;
          overlays = [own.showOverlay(w.dialog, options), theirs.showOverlay(w.dialog, options)];
        },
      ],
      [
        "hide overlay",
        () => {
          w.state.dialog = false;
          for (const overlay of overlays.splice(0)) overlay.hide();
        },
      ],
      [
        "resize",
        () => {
          const size = pick([
            [60, 14],
            [44, 10],
            [72, 18],
          ] as const);
          ownTerminal.resize(size[0], size[1]);
          theirTerminal.resize(size[0], size[1]);
        },
      ],
    ];
    for (let step = 0; step < 80; step++) {
      const [name, run] = pick(actions);
      log.push(name);
      run();
      own.renderNow();
      theirs.renderNow();
      const context = () => `seed ${seed} after ${log.join(", ")}`;
      await compare(ownTerminal, theirTerminal, context);
      // 回滚里的内容也要一样:滚出视口的行只写一次,写错了改不回来。
      // 行尾没有样式的空格自己不写出去,库会写;比较时不计。
      const a = (await ownTerminal.screen()).map((line) => line.trimEnd());
      const b = (await theirTerminal.screen()).map((line) => line.trimEnd());
      if (a.join("\n") !== b.join("\n"))
        throw new Error(`scrollback differs ${context()}\n${a.join("\n")}\n---\n${b.join("\n")}`);
      steps++;
    }
    own.stop({ preserveScreen: true });
    theirs.stop({ preserveScreen: true });
  }
  expect(steps).toBe(480);
});

it("searches, selects by word and line, copies and opens links like the reference library", async () => {
  const w = world();
  for (let n = 0; n < 30; n++) w.body.push(`${n}: ${SAMPLES[n % SAMPLES.length]} path/to-file.ts`);
  const ownTerminal = new VirtualTerminal(60, 16);
  const theirTerminal = new VirtualTerminal(60, 16);
  const seen = { own: [] as string[], theirs: [] as string[] };
  const hooks = (log: string[]) => ({
    copySelection: async (text: string) => {
      log.push(`copy:${text}`);
      return true;
    },
    openUrl: (url: string) => {
      log.push(`open:${url}`);
    },
  });
  const own = new TuiAltScreen(ownTerminal, true, hooks(seen.own));
  const theirs = new reference.TuiAltScreen(theirTerminal, true, undefined, hooks(seen.theirs));
  own.setLayoutRoot(
    new VStack([
      { component: w.header, basis: "auto" },
      {
        component: new ScrollView(w.content, { follow: "end", primary: true }),
        basis: 0,
        grow: 1,
        minSize: 1,
      },
      { component: w.footer, basis: "auto", shrink: 1, minSize: 1 },
    ]),
  );
  theirs.setLayoutRoot(
    new reference.VStack([
      { component: w.header, basis: "auto" },
      {
        component: new reference.ScrollView(w.content, { follow: "end", primary: true }),
        basis: 0,
        grow: 1,
        minSize: 1,
      },
      { component: w.footer, basis: "auto", shrink: 1, minSize: 1 },
    ]),
  );
  own.start();
  theirs.start();
  const press = (x: number, y: number) => `${ESC}[<0;${x};${y}M`;
  const drag = (x: number, y: number) => `${ESC}[<32;${x};${y}M`;
  const release = (x: number, y: number) => `${ESC}[<0;${x};${y}m`;
  // 每一项是一次到达终端的输入;逐项比较屏幕。
  const script: [string, string[]][] = [
    ["first frame", []],
    ["open search", [`${ESC}[102;6u`]],
    ["query", [..."words"]],
    ["next match", ["\r", "\r"]],
    ["previous match", [`${ESC}[13;2u`]],
    ["query with extra spaces", ["\x15", ..."line  of   text"]],
    ["no match", [..."zzz"]],
    ["close search", [ESC]],
    ["page up", [`${ESC}[5~`]],
    ["drag select two rows", [press(4, 5), drag(20, 6), release(20, 6)]],
    ["double click a path", [press(40, 7), release(40, 7), press(40, 7), release(40, 7)]],
    ["triple click the line", [press(40, 7), release(40, 7)]],
    ["drag past the bottom edge", [press(6, 6), drag(30, 13)]],
    ["release", [release(30, 13)]],
    ["click elsewhere clears", [press(2, 4), release(2, 4)]],
    ["jump to end", [`${ESC}[F`]],
  ];
  for (const [name, inputs] of script) {
    for (const data of inputs) {
      ownTerminal.feed(data);
      theirTerminal.feed(data);
    }
    own.renderNow();
    theirs.renderNow();
    // 复制是异步的,让它落地再比。
    await new Promise((resolve) => setTimeout(resolve, 5));
    own.renderNow();
    theirs.renderNow();
    await compare(ownTerminal, theirTerminal, () => `after ${name}`);
  }
  // 命中处带颜色时,库把颜色漏到这一行的后半段;按格画不会。这一处不与库比,单独断言。
  for (const data of [`${ESC}[102;6u`, ..."violet"]) ownTerminal.feed(data);
  own.renderNow();
  const colored = (await ownTerminal.snapshot()).rows.find(
    (row) => row.includes("violet") && row.includes("words"),
  );
  expect(colored).toMatch(/violet\{0:-1\} \{,,,,,,0:-1,0:-1\}words/);
  ownTerminal.feed(ESC);
  own.renderNow();
  // 点击超链接:找到屏幕上那一行,点在链接文字上。
  const rows = (await ownTerminal.screen()).map((line) => line.trimEnd());
  const linkRow = rows.findIndex((line) => line.includes("link here"));
  expect(linkRow).toBeGreaterThan(0);
  const column = (rows[linkRow] as string).indexOf("here") + 2;
  for (const data of [press(column, linkRow + 1), release(column, linkRow + 1)]) {
    ownTerminal.feed(data);
    theirTerminal.feed(data);
  }
  expect(seen.own).toEqual(seen.theirs);
  expect(seen.own.filter((entry) => entry.startsWith("copy:")).length).toBeGreaterThan(2);
  expect(seen.own.at(-1)).toBe("open:https://example.test");
  // 退出全屏后留在主屏上的内容:各项按自己的起始高度渲染,滚动区的起始高度是它的下限一行。
  own.stop();
  theirs.stop();
  const left = (await ownTerminal.screen()).map((line) => line.trimEnd());
  expect(left).toEqual((await theirTerminal.screen()).map((line) => line.trimEnd()));
  expect(left.at(-1)).toBe("status line");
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
  } finally {
    setCapabilityOverrides({});
    setCellSize({ widthPx: 9, heightPx: 18 });
  }
});
