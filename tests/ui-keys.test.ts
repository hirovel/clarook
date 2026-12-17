// 自己的按键解析与此前使用的界面库对照,再加上输入切分的行为。库在迁移期间只作基准。
import * as reference from "@earendil-works/pi-tui";
import { afterEach, expect, it, vi } from "vitest";
import { type KeyId, matchesKey, setKittyProtocolActive } from "../cli/ui/keys.js";
import { InputSplitter } from "../cli/ui/terminal.js";

const ESC = "\x1b";

function sequences(): string[] {
  const out = new Set<string>();
  for (let i = 0; i < 128; i++) {
    out.add(String.fromCharCode(i));
    out.add(ESC + String.fromCharCode(i));
  }
  for (const letter of "ABCDEFHPQRSZabcde")
    for (const lead of ["[", "O", "[["]) out.add(`${ESC}${lead}${letter}`);
  out.add(`${ESC}OM`);
  for (let n = 1; n <= 24; n++) for (const tail of "~$^") out.add(`${ESC}[${n}${tail}`);
  const codepoints = [27, 9, 13, 32, 127, 97, 65, 122, 49, 45, 91, 47, 43, 57414, 57417, 57399];
  for (const codepoint of codepoints)
    for (const mod of ["", ";1", ";2", ";3", ";5", ";6", ";7", ";8", ";9", ";66", ";69", ";17"])
      for (const event of mod ? ["", ":2", ":3"] : [""])
        out.add(`${ESC}[${codepoint}${mod}${event}u`);
  out.add(`${ESC}[1089::99;5u`).add(`${ESC}[1089;5u`).add(`${ESC}[97:65;2u`).add(`${ESC}[65u`);
  for (const letter of "ABCDHFPQRS")
    for (const mod of [1, 2, 3, 5, 6, 9]) out.add(`${ESC}[1;${mod}${letter}`);
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 15, 24])
    for (const mod of [1, 2, 3, 5, 6, 9]) out.add(`${ESC}[${n};${mod}~`);
  for (const codepoint of [27, 9, 13, 32, 127, 97, 65, 49, 45])
    for (const mod of [1, 2, 3, 5, 6, 7, 8]) out.add(`${ESC}[27;${mod};${codepoint}~`);
  return [...out];
}

const BASES = [
  ..."abcxyz019`-=[];',./!@#$%^&*()_+|~{}:<>?",
  ...["escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert"],
  ...["clear", "home", "end", "pageUp", "pageDown", "up", "down", "left", "right", "f1", "f5"],
];
const MODS = ["", "ctrl+", "shift+", "alt+", "super+", "ctrl+shift+", "ctrl+alt+", "shift+alt+"];

/** 自己多认的几类:库不认带修饰键的 Esc 与功能键、"+" 键、\x1b[1~ 与 \x1b[4~ 的带修饰形式、修饰为空的 modifyOtherKeys。 */
function intendedExtra(sequence: string, id: string): boolean {
  if (id.endsWith("+") || /(^|\+)f\d+$/.test(id)) return true;
  if (/(escape|esc)$/.test(id) && id.includes("+")) return true;
  if (/\[[14];\d+~$/.test(sequence) || /\[27;1;\d+~$/.test(sequence)) return true;
  return false;
}

afterEach(() => {
  setKittyProtocolActive(false);
  reference.setKittyProtocolActive(false);
  vi.useRealTimers();
});

it("matches every key the reference library matches, and only adds the intended cases", () => {
  const corpus = sequences();
  const unexpected: string[] = [];
  let compared = 0;
  for (const kitty of [false, true]) {
    setKittyProtocolActive(kitty);
    reference.setKittyProtocolActive(kitty);
    for (const sequence of corpus)
      for (const base of BASES)
        for (const mods of MODS) {
          const id = `${mods}${base}` as KeyId;
          const own = matchesKey(sequence, id);
          compared++;
          if (own === reference.matchesKey(sequence, id)) continue;
          if (!own || !intendedExtra(sequence, id))
            unexpected.push(`${kitty ? "kitty" : "legacy"} ${JSON.stringify(sequence)} ${id}`);
        }
  }
  expect(unexpected).toEqual([]);
  expect(compared).toBeGreaterThan(500_000);
  // 多认的那几类确实认得出。
  expect(matchesKey(`${ESC}[1;2P`, "shift+f1")).toBe(true);
  expect(matchesKey(`${ESC}[15;5~`, "ctrl+f5")).toBe(true);
  expect(matchesKey("+", "+")).toBe(true);
});

it("splits input into whole sequences, pastes and timed-out escapes", () => {
  vi.useFakeTimers();
  const seen: string[] = [];
  const splitter = new InputSplitter((sequence) => seen.push(sequence), { escapeTimeoutMs: 10 });
  // 一次到达多个键:普通字符按码位切,序列整段交出。
  splitter.push(`a中😀${ESC}[A${ESC}OP${ESC}[<0;12;7M${ESC}[1;5C${ESC}x`);
  expect(seen.splice(0)).toEqual([
    "a",
    "中",
    "😀",
    `${ESC}[A`,
    `${ESC}OP`,
    `${ESC}[<0;12;7M`,
    `${ESC}[1;5C`,
    `${ESC}x`,
  ]);
  // 序列拆成两次到达:等到齐再交。
  splitter.push(`${ESC}[1;`);
  expect(seen).toEqual([]);
  splitter.push("5D");
  expect(seen.splice(0)).toEqual([`${ESC}[1;5D`]);
  // 单独一个 ESC 超时后按 Esc 键交出;两个 ESC 接一段序列时,第一个是单独的按键。
  splitter.push(ESC);
  vi.advanceTimersByTime(11);
  expect(seen.splice(0)).toEqual([ESC]);
  splitter.push(`${ESC}${ESC}[B`);
  expect(seen.splice(0)).toEqual([ESC, `${ESC}[B`]);
  // 粘贴跨多次到达,内容里的转义序列不被当成按键;粘贴前后的键照常。
  splitter.push(`x${ESC}[200~line one\n${ESC}[A`);
  splitter.push(`tail${ESC}[201~y`);
  expect(seen.splice(0)).toEqual(["x", `${ESC}[200~line one\n${ESC}[Atail${ESC}[201~`, "y"]);
  // 结束标记被拆在几次到达之间,内容与其后的键都不丢。
  splitter.push(`${ESC}[200~ab`);
  splitter.push(`c${ESC}[2`);
  splitter.push("0");
  splitter.push(`1~z`);
  expect(seen.splice(0)).toEqual([`${ESC}[200~abc${ESC}[201~`, "z"]);
  // 终端应答:OSC 以 BEL 或 ST 结束。
  splitter.push(`${ESC}]11;rgb:1e1e/1e1e/2e2e${ESC}\\${ESC}]11;rgb:0/0/0\x07`);
  expect(seen.splice(0)).toHaveLength(2);
  // Kitty 序列之后紧跟的同一个原字符是重复上报,丢掉。
  splitter.push(`${ESC}[97ua`);
  splitter.push("a");
  expect(seen.splice(0)).toEqual([`${ESC}[97u`, "a"]);
});
