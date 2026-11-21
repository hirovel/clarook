// 文本块:续行悬挂缩进(记号行、引导行、前导空格行),截断模式,底带铺满;状态行左右分栏。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseTheme, queryTerminalAppearance, resolveTheme, THEMES } from "../cli/theme.js";
import { Block, hangingIndent, hangLine } from "../cli/tui-block.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi } from "./helpers/virtual-terminal.js";

describe("hangLine", () => {
  it("记号行的续行缩到正文列(第 2 列);截断模式不折行,超宽切到宽度并以 … 收尾", () => {
    const line = `› ${"word ".repeat(30).trim()}`;
    const out = hangLine(line, 60).map(stripAnsi);
    expect(out.length).toBeGreaterThan(1);
    expect(out[0]?.startsWith("› word")).toBe(true);
    for (const l of out.slice(1)) {
      expect(l.startsWith("  ")).toBe(true);
      expect(l[2]).not.toBe(" ");
      expect(l.length).toBeLessThanOrEqual(60);
    }
    const cut = new Block(`  ${"x".repeat(100)}\n  short`, { truncate: true })
      .render(40)
      .map(stripAnsi);
    expect(cut).toHaveLength(2);
    expect(cut[0]?.trimEnd().endsWith("…")).toBe(true);
    expect(cut[0]?.trimEnd().length).toBeLessThanOrEqual(40);
    expect(cut[1]?.trimEnd()).toBe("   short");
    const styled = "\x1b[38;2;1;2;3mresult\x1b[39m     short";
    expect(hangLine(styled, 40)).toEqual([styled]);
  });

  it("记号行缩 2,引导行缩 4 并重复引导线,前导空格行照前导空格", () => {
    expect(hangingIndent("› hello")).toBe(2);
    expect(hangingIndent("» bash  ls")).toBe(2);
    expect(hangingIndent("└ ✓ bash  3 lines")).toBe(2);
    expect(hangingIndent("≈ compacted")).toBe(2);
    expect(hangingIndent("  ┆ ✓ echo")).toBe(4);
    expect(hangingIndent("           body")).toBe(11);
    expect(hangingIndent("plain text with no label")).toBe(0);
    const guide = hangLine(`  ┆ ${"x ".repeat(40).trim()}`, 30).map(stripAnsi);
    expect(guide.length).toBeGreaterThan(1);
    expect(guide[1]?.startsWith("  ┆ ")).toBe(true);
  });
});

describe("Block", () => {
  it("Block 左右各留一列,底带铺满整行", () => {
    const b = new Block("› hi", { bg: (s) => `[${s}]` });
    const lines = b.render(12);
    expect(lines).toEqual(["[ › hi       ]"]);
    b.setText("");
    expect(b.render(12)).toEqual([]);
  });
});

describe("主题", () => {
  it("内置与自定义色板:自定义只覆盖列出的角色,未知名称、角色与非法颜色被拒,auto 取终端深浅", async () => {
    const dir = testDirectory("themes-");
    expect(resolveTheme("dark", dir)).toBe(THEMES.dark);
    // 内置色板的正文用终端自己的前景色;自定义主题写了 text 才给正文上色。
    expect(THEMES.dark.nativeText).toBe(true);
    expect(parseTheme({ colors: { text: "#ffffff" } }).nativeText).toBe(false);
    expect(parseTheme({ colors: { muted: "#999999" } }).nativeText).toBe(true);
    expect(resolveTheme("auto", dir, { COLORFGBG: "0;15" })).toBe(THEMES.light);
    expect(resolveTheme("auto", dir, { COLORFGBG: "15;0" })).toBe(THEMES.dark);
    expect(resolveTheme("auto", dir, {})).toBe(THEMES.dark);
    // 问到终端底色时以它为准;终端不答时在限时内放弃,并恢复输入状态。
    const terminal = (reply?: string) => {
      const listeners = new Set<(chunk: string) => void>();
      const state = { raw: false, writes: [] as string[] };
      const input = {
        isTTY: true,
        isRaw: false,
        setRawMode: (mode: boolean) => {
          state.raw = mode;
        },
        on: (_: string, listener: (chunk: string) => void) => listeners.add(listener),
        off: (_: string, listener: (chunk: string) => void) => listeners.delete(listener),
      } as unknown as Parameters<typeof queryTerminalAppearance>[0];
      const output = {
        isTTY: true,
        write: (text: string) => {
          state.writes.push(text);
          if (reply) for (const listener of listeners) listener(reply);
        },
      };
      return { input, output, state, listeners };
    };
    const light = terminal("\x1b]11;rgb:f0f0/f0f0/e8e8\x07");
    expect(await queryTerminalAppearance(light.input, light.output, 50)).toBe("light");
    expect(light.state).toMatchObject({ raw: false, writes: ["\x1b]11;?\x07"] });
    expect(light.listeners.size).toBe(0);
    const dark = terminal("\x1b]11;rgb:1e1e/1e1e/2e2e\x1b\\");
    expect(await queryTerminalAppearance(dark.input, dark.output, 50)).toBe("dark");
    const silent = terminal();
    expect(await queryTerminalAppearance(silent.input, silent.output, 10)).toBeUndefined();
    expect(silent.state.raw).toBe(false);
    expect(resolveTheme("auto", dir, { COLORFGBG: "15;0" }, "light")).toBe(THEMES.light);
    writeFileSync(
      join(dir, "ocean.json"),
      JSON.stringify({ base: "light", colors: { brand: "#1F5FA8" } }),
    );
    expect(resolveTheme("ocean", dir)).toEqual({ ...THEMES.light, brand: [31, 95, 168] });
    expect(() => resolveTheme("missing", dir)).toThrow(
      /Unknown theme "missing"\. Choose dark, light, raven, auto, ocean/,
    );
    // 按颜料命名的旧角色名不再接受,报错里列出现在的角色。
    expect(() => parseTheme({ colors: { zhu: "#ffffff" } })).toThrow(
      "Unknown theme color zhu; roles: text, muted, subtle, accent",
    );
    expect(() => parseTheme({ colors: { text: "#fff" } })).toThrow("six-digit hex");
    expect(() => parseTheme({ base: "sepia" })).toThrow("one of dark, light, raven");
    expect(resolveTheme("raven", dir)).toBe(THEMES.raven);
  });
});
