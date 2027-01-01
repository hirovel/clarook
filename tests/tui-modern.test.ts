// 现代终端能力:备用屏布局真的画到了 xterm 的备用缓冲区;焦点事件与通知;/copy 的 OSC 52;
// 路径的 OSC 8 链接;提示标记在整行最前。
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

// 这些用例核对颜色序列;测试进程的输出不是终端,主题模块加载前显式打开颜色。
vi.hoisted(() => {
  process.env.FORCE_COLOR = "1";
});

import { ansi256, type Rgb } from "../cli/color.js";
import { applyKeybindings, resolveKeybindings } from "../cli/keybindings.js";
import { fileUrl, osc8, PROMPT_MARK } from "../cli/terminal-extras.js";
import {
  applyTheme,
  builtinTheme,
  currentTheme,
  highlightCode,
  resolveTheme,
  setColorDepth,
} from "../cli/theme.js";
import { createReadTool } from "../cli/tools/fs.js";
import { createTuiApp } from "../cli/tui-app.js";
import { Block } from "../cli/tui-block.js";
import { codeBlocks } from "../cli/tui-commands.js";
import { ReplyMarkdown, replyLink } from "../cli/tui-render.js";
import { detectCapabilities, setCapabilityOverrides } from "../cli/ui/capabilities.js";
import { clarookHome } from "../src/config.js";
import { EventLog } from "../src/log.js";
import type { AssistantTurn } from "../src/provider.js";
import { recordSessionDirectory } from "../src/session-directory.js";
import { tick } from "./helpers/async.js";
import { scripted as script } from "./helpers/model.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

// 脚本用完后重复最后一条(原有语义)。
const scripted = (turns: AssistantTurn[]) => script(turns, { after: "repeat", model: "m" });

function boot(term: VirtualTerminal, extra: Record<string, unknown> = {}) {
  const log = new EventLog();
  const app = createTuiApp({
    terminal: term,
    log,
    provider: scripted([
      { text: "hello there\n\n```ts\nconst a = 1;\n```\n\ndone", toolCalls: [], stopReason: "end" },
    ]),
    tools: [],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "sys",
    onExit: () => {},
    ...extra,
  });
  return { app, log };
}

describe("备用屏", () => {
  it("命令面板里能打开对话搜索;搜索以前的输入只列本目录的,由新到旧、去重,选中放进输入框", async () => {
    const dir = testDirectory("inputs-");
    const past = (name: string, cwd: string, ...texts: string[]) =>
      writeFileSync(
        join(dir, name),
        [
          { type: "session/directory", at: "2026-12-01T00:00:00Z", cwd },
          ...texts.flatMap((text) => [
            { type: "user/message", at: "2026-12-01T00:00:00Z", text },
            { type: "request", at: "2026-12-01T00:00:00Z" },
          ]),
        ]
          .map((event) => `${JSON.stringify(event)}\n`)
          .join(""),
      );
    const here = process.cwd();
    past("2026-12-01.jsonl", here, "fix the parser first\nsecond line", "same words");
    past("2026-12-02.jsonl", here, "same words", "fix the parser again");
    past("2026-12-03.jsonl", join(here, "elsewhere"), "fix the parser elsewhere");
    past("2026-12-03-sub-1.jsonl", here, "fix the parser in a brief");
    // 别人给的会话文件:字段类型不对的跳过;藏着的终端序列不进输入框,改变显示次序的字符写成可见的。
    writeFileSync(join(dir, "2026-12-04.jsonl"), '{"type":"user/message","at":"","text":5}\n');
    past("2026-12-05.jsonl", here, "shown\x1b]0; hidden\x07 \u202eorder");
    const term = new VirtualTerminal(100, 30);
    const { app } = boot(term, { sessionsDir: dir });
    await app.submit("hello from now");
    const palette = (query: string) => {
      for (const key of ["\x10", query, "\r"]) term.feed(key);
    };
    palette("find in conversation");
    term.feed("hello");
    app.tui.renderNow(true);
    expect((await term.screen()).join("\n")).toMatch(/\d+\/\d+/);
    term.feed("\x1b");
    palette("search earlier inputs");
    await vi.waitFor(() => expect(app.dialogLines().join("\n")).toContain("1/5"));
    expect(stripAnsi(app.dialogLines().join("\n"))).toContain("› hello from now");
    term.feed("PARSER fix");
    const found = stripAnsi(app.dialogLines().join("\n"));
    expect(found).toContain("1/2");
    expect(found.indexOf("parser again")).toBeLessThan(found.indexOf("parser first"));
    term.feed("\x1b[B");
    term.feed("\r");
    expect(app.draft()).toBe("fix the parser first\nsecond line");
    app.setDraft("");
    palette("search earlier inputs");
    term.feed("shown");
    await vi.waitFor(() => expect(app.dialogLines().join("\n")).toContain("1/1"));
    expect(app.dialogLines().join("\n")).not.toContain("\u202e");
    term.feed("\r");
    expect(app.draft()).toBe("shown \u202eorder");
    app.stop();
  });

  it("缺省进备用屏:头部在顶、编辑器在底、正文在中间;主屏模式仍是回滚文档", async () => {
    const term = new VirtualTerminal(100, 24);
    const { app, log } = boot(term, {
      info: { model: "deepseek-flash", providerName: "p", sessionFile: "s" },
      statusWidgets: ["context", "cache", "model", "effort", "compaction", "tokens", "position"],
    });
    await app.submit("hi");
    app.tui.renderNow(true);
    const screen = await term.screen();
    const joined = screen.join("\n");
    expect(term.raw.join("")).toContain("\x1b[?1049h"); // 进了备用缓冲区
    expect(screen[0]).toContain("clarook");
    expect(joined).toContain("hello there");
    // 编辑器的横线在最后几行
    const last = screen.slice(-5).join("\n");
    expect(last).toContain("─");
    // 对话框停靠在底部:一条线与对话分开,输入区整个被盖住。
    for (const key of ["\x10", "no such row"]) term.feed(key);
    app.tui.renderNow(true);
    const dialog = await term.screen();
    expect(dialog.filter((line) => line.startsWith("─"))).toHaveLength(1);
    expect(dialog[dialog.findIndex((line) => line.startsWith("─")) + 1]).toMatch(
      /^ Command palette/,
    );
    expect(dialog.join("\n")).not.toContain("Enter send");
    term.feed("\x1b");
    // 离线文档与主屏模式同形
    const doc = app.lines(100).map(stripAnsi).join("\n");
    expect(doc).toContain("› hi");
    expect(doc).toContain("hello there");
    const beforeResize = JSON.stringify(log.events);
    term.resize(36, 12);
    app.tui.renderNow(true);
    term.feed("\x1b[5;2~");
    app.tui.renderNow(true);
    const short = await term.screen();
    expect(short.length).toBeLessThanOrEqual(12);
    expect(short.at(-1)).toContain("Enter collapse");
    expect(short.at(-1)).toContain("Esc return live");
    expect(short.join("\n")).toContain("Not shown:");
    app.setDraft("keep after resize");
    term.resize(110, 30);
    app.tui.renderNow(true);
    const restored = (await term.screen()).join("\n");
    expect(restored).toContain("model deepseek-flash");
    expect(restored).not.toContain("Not shown:");
    expect(app.draft()).toBe("keep after resize");
    expect(JSON.stringify(log.events)).toBe(beforeResize);
    term.resize(36, 12);
    app.setDraft("Long draft\n".repeat(8));
    log.append({
      type: "ext/event",
      at: "",
      source: "recording",
      kind: "body/gap",
      payload: { reason: "test fixture" },
    });
    app.tui.renderNow(true);
    const gap = await term.screen();
    expect(gap.length).toBeLessThanOrEqual(12);
    expect(gap.join("\n")).toContain("Ctrl+R details");
    expect(gap.at(-1)).toContain("Enter send");
    expect(gap.at(-1)).toContain("Esc return live");
    expect(app.draft()).toBe("Long draft\n".repeat(8));
    app.stop();

    const main = boot(new VirtualTerminal(100, 24), { screen: "main" });
    expect(main.app.tui.mode).toBe("regular");
    main.app.stop();
  });

  it("往上翻看时改窗口宽度,视口顶端仍是同一段话,改回来不漂移", async () => {
    const term = new VirtualTerminal(100, 24);
    const text = Array.from({ length: 40 }, (_, part) =>
      Array.from({ length: 60 }, (_, word) => `p${part}w${word}`).join(" "),
    ).join("\n\n");
    // 前一条回答是表格:边框的字数随宽度变,不能影响后一条的位置。
    const table = `| key | value |\n|---|---|\n${"| row | many words in one cell that wrap when narrow |\n".repeat(60)}`;
    const { app } = boot(term, {
      provider: scripted([
        { text: table, toolCalls: [], stopReason: "end" },
        { text, toolCalls: [], stopReason: "end" },
      ]),
    });
    await app.submit("table");
    await app.submit("text");
    app.tui.renderNow(true);
    for (let page = 0; page < 3; page++) {
      term.feed("\x1b[5~");
      app.tui.renderNow(true);
    }
    const first = async () => (await term.screen()).join(" ").match(/p\d+w\d+/)?.[0] ?? "";
    const before = await first();
    expect(before).not.toBe("");
    for (const width of [60, 140, 45]) {
      term.resize(width, 24);
      app.tui.renderNow(true);
      expect((await first()).split("w")[0], `宽 ${width}`).toBe(before.split("w")[0]);
    }
    term.resize(100, 24);
    app.tui.renderNow(true);
    expect(await first()).toBe(before);
    // Home 与 End:输入框里有字时移光标,对话不动;输入框空时滚动对话。用户给滚动写的键照旧滚动。
    const [home, end] = ["\x1b[H", "\x1b[F"];
    app.setDraft("abc def");
    for (const key of [home, "Q", end, "Z"]) term.feed(key);
    app.tui.renderNow(true);
    expect(app.draft()).toBe("Qabc defZ");
    expect(await first()).toBe(before);
    try {
      applyKeybindings(resolveKeybindings({ "tui.altScreen.bottom": "end" }));
      term.feed(end);
      app.tui.renderNow(true);
      expect(await first()).not.toBe(before);
    } finally {
      applyKeybindings(resolveKeybindings());
    }
    app.setDraft("");
    term.feed(home);
    app.tui.renderNow(true);
    expect((await term.screen()).join("\n")).toContain("› table");
    app.stop();
  });

  it("请求卡头行带 OSC 133 提示标记,标记在整行最前", () => {
    const b = new Block(`${PROMPT_MARK}Request #1   m · turn\nchanged    x`);
    const lines = b.render(60);
    expect(lines[0]?.startsWith(PROMPT_MARK)).toBe(true);
    expect(lines[1]?.startsWith(PROMPT_MARK)).toBe(false);
    expect(stripAnsi(lines[0] ?? "")).toContain("Request #1");
  });
});

describe("终端外观", () => {
  it("用户主题文件保存后屏幕原地换色;写坏的文件不生效,说明一次", async () => {
    const dir = join(clarookHome(), "themes");
    const file = join(dir, "mine.json");
    const save = (accent: string) =>
      writeFileSync(file, JSON.stringify({ base: "raven", colors: { accent } }));
    mkdirSync(dir, { recursive: true });
    save("#8fb4ff");
    applyTheme(resolveTheme("mine", dir, { appearance: "dark" }));
    const term = new VirtualTerminal(100, 24);
    const { app } = boot(term);
    try {
      await app.submit("hi");
      const userLine = () => app.lines(100).find((line) => stripAnsi(line).includes("› hi")) ?? "";
      expect(userLine()).toContain("38;2;143;180;255m");
      // 每次尝试都重新保存:macOS 的监视器起来之前的写入收不到。
      const until = (write: () => void, check: () => void) =>
        vi.waitFor(
          async () => {
            write();
            await new Promise((r) => setTimeout(r, 300));
            check();
          },
          { timeout: 5000, interval: 10 },
        );
      await until(
        () => save("#ff8800"),
        () => expect(userLine()).toContain("38;2;255;136;0m"),
      );
      const notes = () => app.lines(200).filter((l) => stripAnsi(l).includes("Colors unchanged"));
      await until(
        () => writeFileSync(file, '{"base":'),
        () => expect(notes()).toHaveLength(1),
      );
      writeFileSync(file, '{"base":');
      await new Promise((r) => setTimeout(r, 300));
      expect(notes()).toHaveLength(1);
      expect(userLine()).toContain("38;2;255;136;0m");
    } finally {
      app.stop();
      rmSync(dir, { recursive: true, force: true });
      applyTheme(builtinTheme("eagle", "dark"));
    }
  });

  it("深浅通知换到同一主题的另一组,已画出的行跟着换色;system 只用终端色板;停止时关掉通知", async () => {
    const dir = testDirectory("look-");
    const fg = (color: readonly number[]) => `\x1b[38;2;${color.join(";")}m`;
    const dark = fg(builtinTheme("eagle", "dark").accent);
    const light = fg(builtinTheme("eagle", "light").accent);
    try {
      applyTheme(resolveTheme("eagle", dir, { appearance: "dark" }));
      const term = new VirtualTerminal(100, 24);
      const { app } = boot(term);
      await app.submit("hi");
      const userLine = () => app.lines(100).find((line) => stripAnsi(line).includes("› hi")) ?? "";
      expect(term.raw.join("")).toContain("\x1b[?2031h");
      expect(userLine()).toContain(dark);
      // 终端报告切到浅色:色板换组,并再问一次底色;这条通知不当作按键。
      const draft = app.draft();
      term.raw.length = 0;
      term.feed("\x1b[?997;2n");
      expect(app.draft()).toBe(draft);
      expect(term.raw.join("")).toContain("\x1b]11;?\x07");
      expect(currentTheme().accent).toEqual(builtinTheme("eagle", "light").accent);
      expect(userLine()).toContain(light);
      expect(userLine()).not.toContain(dark);
      app.tui.renderNow();
      expect(term.raw.join("")).toContain(light);
      // 底色的应答到了以它为准:深底,回到深色那一组。
      term.feed("\x1b]11;rgb:0000/0000/0000\x07");
      expect(userLine()).toContain(dark);
      expect(userLine()).not.toContain(light);
      term.raw.length = 0;
      app.stop();
      expect(term.raw.join("")).toContain("\x1b[?2031l");

      // 终端不认 24 位色:角色画成最近的 xterm-256 序号,整份文档没有 24 位颜色。深浅切换时已画出的行按序号换色;
      // 旧序号恰好也是新色板某个颜色的序号时分不清,保持不动。期望序号从当前主题的角色值换算,不写死色板。
      setColorDepth(false);
      applyTheme(resolveTheme("eagle", dir, { appearance: "dark" }));
      const indexed = (color: Rgb) => `\x1b[38;5;${ansi256(color)}m`;
      const darkAccent = indexed(currentTheme().accent);
      const darkNotice = indexed(currentTheme().notice);
      const narrowTerm = new VirtualTerminal(100, 24);
      const narrow = boot(narrowTerm);
      await narrow.app.submit("hi");
      const narrowLine = (text: string) =>
        narrow.app.lines(100).find((line) => stripAnsi(line).includes(text)) ?? "";
      expect(narrowLine("› hi")).toContain(darkAccent);
      expect(narrowLine("const a")).toContain(darkNotice);
      narrowTerm.feed("\x1b[?997;2n");
      const lightNotice = indexed(currentTheme().notice);
      expect(lightNotice).not.toBe(darkNotice);
      expect(narrowLine("const a")).toContain(lightNotice);
      expect(narrowLine("const a")).not.toContain(darkNotice);
      expect(narrow.app.lines(100).join("\n")).not.toContain("38;2;");
      narrowTerm.feed("\x1b]11;rgb:0000/0000/0000\x07");
      expect(narrowLine("const a")).toContain(indexed(currentTheme().notice));
      narrow.app.stop();
      setColorDepth(true);
      // 探测照 pi:COLORTERM 或 TERM 以 -direct 结尾才算 24 位;GNU screen 只认 -direct,继承来的 COLORTERM 不算。
      for (const [env, trueColor] of [
        [{ TERM: "xterm-256color" }, false],
        [{ TERM: "xterm-256color", COLORTERM: "truecolor" }, true],
        [{ TERM: "xterm-direct" }, true],
        [{ TERM: "screen.xterm-256color", COLORTERM: "truecolor" }, false],
      ] as const)
        expect(detectCapabilities(env, "linux").trueColor, JSON.stringify(env)).toBe(trueColor);

      // system:角色是终端色板的序号,整份文档没有 24 位颜色;深浅通知不需要改写任何行。
      applyTheme(resolveTheme("system", dir, { appearance: "dark" }));
      const second = boot(new VirtualTerminal(100, 24));
      await second.app.submit("hi");
      const doc = second.app.lines(100).join("\n");
      expect(doc).toContain("\x1b[35m");
      expect(doc).not.toContain("38;2;");
      second.app.stop();
    } finally {
      setColorDepth(true);
      applyTheme(builtinTheme("eagle", "dark"));
    }
  });

  it("代码块按语言着色,颜色取主题角色;不认得的语言照旧;逐行到达与整块一次着色结果相同", async () => {
    const dir = testDirectory("syntax-");
    const fg = (color: readonly number[]) => `\x1b[38;2;${color.join(";")}m`;
    const eagle = builtinTheme("eagle", "dark");
    const reply = "```ts\nconst a = 'x'; // note\n```\n\n```nosuchlang\nconst b = 1;\n```";
    try {
      applyTheme(eagle);
      const { app } = boot(new VirtualTerminal(100, 24), {
        provider: scripted([{ text: reply, toolCalls: [], stopReason: "end" }]),
      });
      await app.submit("show");
      const lines = app.lines(100);
      const line = (text: string) => lines.find((l) => stripAnsi(l).includes(text)) ?? "";
      const ts = line("const a");
      expect(stripAnsi(ts)).toContain("const a = 'x'; // note");
      expect(ts).toContain(`${fg(eagle.accent)}const`);
      expect(ts).toContain(`${fg(eagle.success)}'x'`);
      expect(ts).toContain(`${fg(eagle.subtle)}// note`);
      // 不认得的语言整行一种颜色(codeBlock 的 muted),不猜语言。
      expect(line("const b")).toContain(`${fg(eagle.muted)}const b = 1;`);
      app.stop();

      // 终端 16 色主题:着色走终端色板,没有 24 位颜色。
      applyTheme(resolveTheme("system", dir, { appearance: "dark" }));
      expect(highlightCode("const a = 'x';", "ts")?.join("\n")).not.toContain("38;2;");
      applyTheme(eagle);

      // 流式:跨块的多行注释与模板字符串,逐行累积着色的最终结果与整块一次着色(另一个语言名,不共用缓存)相同。
      const source = [
        "/* open",
        "   still comment */",
        "const t = `a",
        "b ${1 + 2}`;",
        "export function f(x: number) {",
        '  return x > 1 ? "big" : 0x1f;',
        "}",
      ].join("\n");
      let streamed: string[] | undefined;
      for (let end = 1; end <= source.length; end += 3)
        streamed = highlightCode(source.slice(0, end), "ts", true);
      streamed = highlightCode(source, "ts", true);
      expect(streamed).toEqual(highlightCode(source, "typescript"));
      expect(streamed?.map(stripAnsi)).toEqual(source.split("\n"));
      // 下一行决定上一行颜色的语法(setext 标题):到齐后的那次不接前缀,标题照样着色。
      const heading = "Title\n=====\ntext";
      for (let end = 1; end <= heading.length; end++)
        highlightCode(heading.slice(0, end), "markdown", true);
      expect(highlightCode(heading, "markdown")?.[0]).not.toBe("Title");
    } finally {
      applyTheme(builtinTheme("eagle", "dark"));
    }
  });
});

describe("通知、标题、剪贴板、链接", () => {
  it.skipIf(process.platform === "win32")(
    "打开链接:没有打开器时进程仍正常返回;只开网页、邮件与文件",
    () => {
      const root = testDirectory("tui-no-opener-");
      const entry = pathToFileURL(resolve("cli/terminal-extras.ts")).href;
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          resolve("node_modules/tsx/dist/loader.mjs"),
          "--input-type=module",
          "-e",
          `import { openUrl } from ${JSON.stringify(entry)};
        process.env.PATH = ${JSON.stringify(root)};
        openUrl("https://example.invalid");
        setImmediate(() => process.stdout.write("still running"));`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, CLAROOK_CREDENTIALS: join(root, "no-credentials.json") },
        },
      );
      expect(child.status, child.stderr).toBe(0);
      expect(child.stdout).toBe("still running");
      // 别的协议会启动登记了它的程序:打开器收不到。
      const opened = join(root, "opened");
      for (const name of ["xdg-open", "open"])
        writeFileSync(join(root, name), `#!/bin/sh\necho "$1" >> '${opened}'\n`, { mode: 0o755 });
      const schemes = spawnSync(
        process.execPath,
        [
          "--import",
          resolve("node_modules/tsx/dist/loader.mjs"),
          "--input-type=module",
          "-e",
          `import { existsSync } from "node:fs";
        import { openUrl } from ${JSON.stringify(entry)};
        process.env.PATH = ${JSON.stringify(root)};
        openUrl("vscode://planted");
        openUrl("mailto:a@example.invalid");
        const timer = setInterval(() => existsSync(${JSON.stringify(opened)}) && clearInterval(timer), 20);`,
        ],
        {
          encoding: "utf8",
          timeout: 20_000,
          env: { ...process.env, CLAROOK_CREDENTIALS: join(root, "no-credentials.json") },
        },
      );
      expect(schemes.status, schemes.stderr).toBe(0);
      expect(readFileSync(opened, "utf8")).toBe("mailto:a@example.invalid\n");
    },
  );

  it("失焦时回合结束发桌面通知加铃,写明项目与结果;有焦点不发,没报告过焦点只在回合够长时发;标题跟状态", async () => {
    vi.stubEnv("TMUX", "");
    const term = new VirtualTerminal(100, 24);
    const titles = term.titles;
    const { app } = boot(term);
    const project = basename(process.cwd());
    expect(term.raw.join("")).toContain("\x1b[?1004h");
    await app.submit("one");
    expect(term.raw.join("")).not.toContain("\x1b]777;notify");
    term.feed("\x1b[O"); // 失焦
    await app.submit("two");
    const out = term.raw.join("");
    expect(out).toContain(`\x1b]777;notify;clarook · ${project};finished · 0s\x07`);
    expect(out).toContain(`\x1b]9;clarook · ${project}: finished · 0s\x07`);
    expect(titles.some((t) => t.startsWith(`clarook · ${project} · running`))).toBe(true);
    expect(titles.at(-1)).toBe(`clarook · ${project} · m`);
    term.feed("\x1b[I");
    app.stop();
    expect(term.raw.join("")).toContain("\x1b[?1004l");

    // 不报告焦点的终端:回合用了多久由假时钟决定。失败写 failed;tmux 里要包成透传,铃留在外面。
    vi.stubEnv("TMUX", "/tmp/tmux-0/default,1,0");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let wait = 29_000;
      const silent = new VirtualTerminal(100, 24);
      const failing = boot(silent, {
        provider: script([], {
          model: "m",
          onCall: () => vi.setSystemTime(Date.now() + wait),
        }),
      });
      await failing.app.submit("short");
      expect(silent.raw.join("")).not.toContain("777;notify");
      wait = 130_000;
      await failing.app.submit("long");
      const title = `clarook · ${project}`;
      const body = "failed · 2m 10s";
      expect(silent.raw.join("")).toContain(
        `\x1bPtmux;\x1b\x1b]9;${title}: ${body}\x07\x1b\x1b]777;notify;${title};${body}\x07\x1b\\\x07`,
      );
      failing.app.stop();
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("notify off 不发;always 有焦点也发", async () => {
    const off = new VirtualTerminal(100, 24);
    const a = boot(off, { notify: "off" });
    off.feed("\x1b[O");
    await a.app.submit("x");
    expect(off.raw.join("")).not.toContain("777;notify");
    a.app.stop();
    const always = new VirtualTerminal(100, 24);
    const b = boot(always, { notify: "always", provider: script([], { model: "m" }) });
    // 每次运行说自己的结果,不沿用上一轮的。
    for (const [input, word] of [
      ["x", "failed"],
      ["!exit 0", "finished"],
      ["!exit 3", "failed"],
    ] as const) {
      const from = always.raw.length;
      await b.app.submit(input);
      expect(always.raw.slice(from).join("")).toMatch(new RegExp(`777;notify;[^;]*;${word} `));
    }
    b.app.stop();
  });

  it("/copy 写 OSC 52;/copy N 取第 N 个代码块;越界与没回复时报错", async () => {
    const term = new VirtualTerminal(100, 24);
    const { app, log } = boot(term);
    await app.command("/copy");
    expect(app.lines(100).map(stripAnsi).join("\n")).toContain("nothing to copy yet");
    await app.submit("go");
    await app.command("/copy");
    // 回复里有代码块:先选整条回复还是某个代码块
    expect(stripAnsi(app.dialogLines().join("\n"))).toContain("block 1");
    app.dialogInput("\r");
    await new Promise((r) => setTimeout(r, 5));
    const b64 = Buffer.from("hello there\n\n```ts\nconst a = 1;\n```\n\ndone").toString("base64");
    expect(term.raw.join("")).toContain(`\x1b]52;c;${b64}\x07`);
    await app.command("/copy 1");
    expect(term.raw.join("")).toContain(
      `\x1b]52;c;${Buffer.from("const a = 1;").toString("base64")}\x07`,
    );
    // Ctrl+X 直接复制整条上一条回复,不弹代码块选单。
    term.raw.length = 0;
    term.feed("\x18");
    expect(term.raw.join("")).toContain(`\x1b]52;c;${b64}\x07`);
    expect(app.dialogLines()).toEqual([]);
    await app.command("/copy 2");
    expect(app.lines(100).map(stripAnsi).join("\n")).toContain("has 1 code block; /copy N");
    expect(codeBlocks("a\n```\nx\ny\n```\nb\n```js\nz\n```")).toEqual(["x\ny", "z"]);
    expect(
      codeBlocks("~~~ts\r\n\tconst value = '中文';\r\n~~~\n\n````markdown\n```ts\nx\n```\n````"),
    ).toEqual(["\tconst value = '中文';", "```ts\nx\n```"]);
    expect(codeBlocks("> ```js\n>   x\n> ```\n\n- example\n\n  ~~~\n  y\n  ~~~")).toEqual([
      "  x",
      "y",
    ]);
    expect(codeBlocks("    indented\n\n```\na\n\n```\n\n~~~ts\nunfinished")).toEqual([
      "indented",
      "a\n",
      "unfinished",
    ]);
    const reply = "~~~ts\r\n\tconst value = '中文';\r\n~~~\n\n````markdown\n```ts\nx\n```\n````";
    log.append({
      type: "assistant/message",
      at: "",
      text: reply,
      toolCalls: [],
      stopReason: "end",
    });
    const saved = JSON.stringify(log.events);
    app.setDraft("Keep my draft");
    term.resize(60, 24);
    await app.command("/copy");
    expect(stripAnsi(app.dialogLines().join("\n"))).toContain("block 2");
    app.dialogInput("2");
    app.dialogInput("\r");
    await tick();
    expect(term.raw.join("")).toContain(
      `\x1b]52;c;${Buffer.from("\tconst value = '中文';").toString("base64")}\x07`,
    );
    await app.command("/copy 2");
    expect(term.raw.join("")).toContain(
      `\x1b]52;c;${Buffer.from("```ts\nx\n```").toString("base64")}\x07`,
    );
    await app.command("/copy");
    app.dialogInput("\r");
    await tick();
    expect(term.raw.join("")).toContain(`\x1b]52;c;${Buffer.from(reply).toString("base64")}\x07`);
    expect(app.draft()).toBe("Keep my draft");
    expect(JSON.stringify(log.events)).toBe(saved);
    app.stop();
  });

  it("路径参数的 OSC 8 链接使用调用当时目录,旧日志不虚构相对链接", async () => {
    const a = testDirectory("tui-links-a-");
    const d = testDirectory("tui-links-d-");
    const call = (target: EventLog, id: string, path: string) =>
      target.append({
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [{ id, name: "read", args: { path, offset: 3, limit: 2 } }],
        stopReason: "tool",
      });
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "m", system: "sys" });
    call(log, "legacy", "unknown.txt");
    const absolute = join(a, "absolute.txt");
    call(log, "absolute", absolute);
    recordSessionDirectory(log, a);
    call(log, "before", "before.txt");
    recordSessionDirectory(log, d);
    call(log, "after", "after.txt");
    const { app } = boot(new VirtualTerminal(100, 24), { cwd: d, log });
    try {
      const child = new EventLog();
      child.append({ type: "session/start", at: "", model: "m", system: "sys" });
      recordSessionDirectory(child, a);
      app.attachChild({
        log: child,
        id: "sub-1",
        task: "Read selected files",
        scope: "taskOnly",
        type: "default",
        resumed: true,
        index: 1,
        state: { status: "running" },
      });
      call(child, "child-before", "child-before.txt");
      recordSessionDirectory(child, d);
      call(child, "child-after", "child-after.txt");
      const screen = app.lines(100).join("\n");
      expect(screen).toContain(osc8("before.txt", fileUrl("before.txt", a)));
      expect(screen).toContain(osc8("after.txt", fileUrl("after.txt", d)));
      expect(screen).toContain(osc8("child-before.txt", fileUrl("child-before.txt", a)));
      expect(screen).toContain(osc8("child-after.txt", fileUrl("child-after.txt", d)));
      // 绝对路径的长度随系统临时目录变化(macOS 的 /var/folders/… 在 100 列里会折行),
      // 折行后每段各自带同一个链接,这里只认链接地址,不假定整条路径落在一行。
      expect(screen).toContain(`\x1b]8;;${fileUrl(absolute)}\x07`);
      const unknown = screen.split("\n").find((line) => stripAnsi(line).includes("unknown.txt"));
      expect(unknown).toBeDefined();
      expect(unknown).not.toContain("\x1b]8;;");
      expect(stripAnsi(screen)).toContain("before.txt  from line 3, 2 lines");
    } finally {
      app.stop();
    }

    // 回复里的链接:只有 http、https、mailto、file 与会话目录下真实存在的文件做成超链接;
    // 其余写成文字加目标,行号后缀去掉再找,没有会话目录时不猜。
    writeFileSync(join(a, "notes.md"), "x");
    expect(replyLink("notes.md:12", a)).toBe(fileUrl("notes.md", a));
    expect(replyLink("notes.md#L3-L5", a)).toBe(fileUrl("notes.md", a));
    expect(replyLink("missing.md", a)).toBeUndefined();
    expect(replyLink("notes.md", undefined)).toBeUndefined();
    expect(replyLink("javascript:alert(1)", a)).toBeUndefined();
    expect(replyLink("https://example.test/a", undefined)).toBe("https://example.test/a");
    setCapabilityOverrides({ hyperlinks: true });
    try {
      const reply = new ReplyMarkdown(
        "See [the notes](notes.md), [gone](gone.md) and [site](https://example.test/a).",
        undefined,
        false,
        false,
        a,
      )
        .render(100)
        .join("\n");
      expect(reply).toContain(`\x1b]8;;${fileUrl("notes.md", a)}`);
      expect(reply).toContain("\x1b]8;;https://example.test/a");
      expect(stripAnsi(reply)).toContain("gone (gone.md)");
      expect(reply).not.toContain("gone.md\x1b\\");
    } finally {
      setCapabilityOverrides({});
    }
    writeFileSync(join(a, "live.txt"), "SESSION_ROOT");
    const live = new EventLog();
    live.append({ type: "session/start", at: "", model: "m", system: "sys" });
    recordSessionDirectory(live, a);
    const current = boot(new VirtualTerminal(100, 24), {
      cwd: a,
      log: live,
      tools: [createReadTool({ cwd: a })],
      provider: scripted([
        {
          text: "",
          toolCalls: [{ id: "live", name: "read", args: { path: "live.txt" } }],
          stopReason: "tool",
        },
        { text: "Read complete.", toolCalls: [], stopReason: "end" },
      ]),
    });
    const running = current.app.submit("Read the file.");
    try {
      await running;
      expect(current.app.lines(100).join("\n")).toContain(osc8("live.txt", fileUrl("live.txt", a)));
      expect(live.events.find((event) => event.type === "tool/result")).toMatchObject({
        content: [{ type: "text", text: "1\tSESSION_ROOT" }],
        isError: false,
      });
    } finally {
      current.app.agent.interrupt();
      await running;
      current.app.stop();
    }
  });
});

describe("文件补全", () => {
  it("真实输入共用命令优先级并补全技能、两个 @ 文件和带空格路径,选择只更新草稿", async () => {
    const root = testDirectory("tui-completion-");
    writeFileSync(join(root, "alpha.txt"), "FILE_BODY");
    writeFileSync(join(root, "report notes.txt"), "SECOND_BODY");
    const cwd = process.cwd();
    process.chdir(root);
    vi.stubEnv("CLAROOK_CREDENTIALS", join(root, "missing-credentials.json"));
    const term = new VirtualTerminal(100, 24);
    const extensionHandler = vi.fn();
    const { app, log } = boot(term, {
      commands: [
        { name: "local-info", description: "VISIBLE_EXTENSION", handler: extensionHandler },
      ],
      templates: [
        {
          name: "triage",
          description: "WINNING_TEMPLATE",
          argumentHint: "[focus]",
          body: "$ARGUMENTS",
          path: "t.md",
        },
        { name: "help", description: "HIDDEN_HELP_TEMPLATE", body: "hidden", path: "help.md" },
      ],
      skills: [
        {
          name: "audit",
          description: "VISIBLE_SKILL",
          argumentHint: "[scope]",
          body: "Audit the request.",
          path: "audit/SKILL.md",
          dir: "audit",
          disableModelInvocation: false,
        },
        {
          name: "triage",
          description: "HIDDEN_TRIAGE_SKILL",
          body: "hidden",
          path: "triage/SKILL.md",
          dir: "triage",
          disableModelInvocation: false,
        },
      ],
    });
    try {
      for (const [prefix, completion, description, hidden] of [
        // 模板与技能的 argument-hint 写在说明前面。
        ["/au", "/audit ", "[scope] — skill: VISIBLE_SKILL", ""],
        ["/tri", "/triage ", "[focus] — template: WINNING_TEMPLATE", "HIDDEN_TRIAGE_SKILL"],
        ["/hel", "/help ", "List the commands", "HIDDEN_HELP_TEMPLATE"],
        ["/local-i", "/local-info ", "VISIBLE_EXTENSION", ""],
        // 内置命令的参数:/session 的子命令、/set 的槽与值、/inspect 的分区。
        ["/session res", "/session resume", "search recorded conversations", ""],
        ["/set effort hi", "/set effort high", "high", ""],
        ["/inspect eve", "/inspect events", "the whole event log", ""],
      ] as const) {
        app.setDraft("");
        for (const char of prefix) term.feed(char);
        await vi.waitFor(async () => {
          app.tui.renderNow(true);
          const screen = (await term.screen()).join("\n");
          expect(screen).toContain(description);
          if (hidden) expect(screen).not.toContain(hidden);
        });
        term.feed("\t");
        expect(app.draft()).toBe(completion);
      }
      app.setDraft("");
      for (const char of "@alpha") term.feed(char);
      await vi.waitFor(async () => {
        app.tui.renderNow(true);
        expect((await term.screen()).join("\n")).toContain("alpha.txt");
      });
      term.feed("\t");
      expect(app.draft()).toBe("@alpha.txt ");
      for (const char of '@"report n') term.feed(char);
      await vi.waitFor(async () => {
        app.tui.renderNow(true);
        expect((await term.screen()).join("\n")).toContain("report notes.txt");
      });
      term.feed("\t");
      expect(app.draft()).toBe('@alpha.txt @"report notes.txt" ');
      expect(log.events.some((event) => event.type === "user/message")).toBe(false);
      expect(extensionHandler).not.toHaveBeenCalled();
      expect(app.lines(100).map(stripAnsi).join("\n")).not.toContain("FILE_BODY");
    } finally {
      app.stop();
      process.chdir(cwd);
      vi.unstubAllEnvs();
    }
  });
});
