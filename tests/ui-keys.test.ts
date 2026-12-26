// 按键解析按三份协议的编码表核对:Kitty 键盘协议、xterm 的 modifyOtherKeys、各终端的传统序列。
// 每段字节写明它是哪些键,然后拿全部键名去问:只有写明的那些该匹配。再加上输入切分的行为。
import { afterEach, expect, it, vi } from "vitest";
import {
  decodePrintableKey,
  isKeyRelease,
  Key,
  type KeyId,
  matchesKey,
  setKittyProtocolActive,
} from "../cli/ui/keys.js";
import { InputSplitter } from "../cli/ui/terminal.js";

const ESC = "\x1b";
const LETTERS = [..."abcdefghijklmnopqrstuvwxyz"];
const DIGITS = [..."0123456789"];
const SYMBOLS = [..."`-=[]\\;',./!@#$%^&*()_+|~{}:<>?"];
const CHARACTERS = [...LETTERS, ...DIGITS, ...SYMBOLS];
const CONTROLS: Record<string, number> = {
  escape: 27,
  tab: 9,
  enter: 13,
  space: 32,
  backspace: 127,
};
/** CSI 1;修饰 字母。没有修饰时还有 CSI 字母与 SS3 字母两种写法。 */
const BY_LETTER: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  E: "clear",
  F: "end",
  H: "home",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};
/** CSI 编号;修饰 ~。 */
const BY_NUMBER: Record<number, string> = {
  1: "home",
  2: "insert",
  3: "delete",
  4: "end",
  5: "pageUp",
  6: "pageDown",
  7: "home",
  8: "end",
  11: "f1",
  12: "f2",
  13: "f3",
  14: "f4",
  15: "f5",
  17: "f6",
  18: "f7",
  19: "f8",
  20: "f9",
  21: "f10",
  23: "f11",
  24: "f12",
};
const KEYPAD = [...DIGITS, ".", "/", "*", "-", "+", "enter", "=", ","];
const KEYPAD_MOVES = [
  "left",
  "right",
  "up",
  "down",
  "pageUp",
  "pageDown",
  "home",
  "end",
  "insert",
  "delete",
];
const NAMES = [...new Set([...Object.values(BY_LETTER), ...Object.values(BY_NUMBER)])];
const BASES = [...CHARACTERS, ...Object.keys(CONTROLS), ...NAMES];

/** 修饰参数减一之后的各位:Shift 1、Alt 2、Ctrl 4、Super 8。 */
const named = (key: string, bits: number): string =>
  `${bits & 4 ? "ctrl+" : ""}${bits & 1 ? "shift+" : ""}${bits & 2 ? "alt+" : ""}${bits & 8 ? "super+" : ""}${key}`;
const ALL_KEYS = BASES.flatMap((key) =>
  Array.from({ length: 16 }, (_, bits) => named(key, bits) as KeyId),
);

afterEach(() => {
  setKittyProtocolActive(false);
  vi.useRealTimers();
});

it("reads every encoding of a key as exactly that key", () => {
  // 每段字节 → 它是哪些键。同一段写了两次的,含义合在一起。
  const expected = new Map<string, Set<string>>();
  const is = (sequence: string, ...keys: string[]) => {
    const known = expected.get(sequence) ?? new Set();
    for (const key of keys) known.add(key);
    expected.set(sequence, known);
  };
  const common = () => {
    for (let bits = 0; bits < 16; bits++) {
      const mod = bits + 1;
      // 事件类型(按下、重复、松开)与 Caps Lock、Num Lock 不改变是哪个键;挑两种修饰核对。
      const written = [0, 5].includes(bits)
        ? [`${mod}`, `${mod}:2`, `${mod}:3`, `${mod + 64}`, `${mod + 128}`]
        : [`${mod}`];
      for (const each of written) {
        for (const [key, code] of Object.entries(CONTROLS))
          is(`${ESC}[${code};${each}u`, named(key, bits));
        for (const [letter, key] of Object.entries(BY_LETTER))
          is(`${ESC}[1;${each}${letter}`, named(key, bits));
        for (const [number, key] of Object.entries(BY_NUMBER))
          is(`${ESC}[${number};${each}~`, named(key, bits));
      }
      for (const [key, code] of Object.entries(CONTROLS))
        is(`${ESC}[27;${mod};${code}~`, named(key, bits));
      for (const key of [0, 1, 4].includes(bits) ? CHARACTERS : ["a", "0", "/", "+"]) {
        is(`${ESC}[27;${mod};${key.charCodeAt(0)}~`, named(key, bits));
        is(`${ESC}[${key.charCodeAt(0)};${mod}u`, named(key, bits));
      }
    }
    for (const key of CHARACTERS) is(`${ESC}[${key.charCodeAt(0)}u`, key);
    [...KEYPAD, ...KEYPAD_MOVES].forEach((key, i) => {
      is(`${ESC}[${57399 + i}u`, key);
      is(`${ESC}[${57399 + i};5u`, named(key, 4));
    });
    // 大写码位带 Shift 是同一个字母键,不带就认不出;Hyper、Meta 位不认。
    is(`${ESC}[65;2u`, "shift+a");
    is(`${ESC}[65u`);
    is(`${ESC}[97;17u`);
    is(`${ESC}[27;17;97~`);
    is(`${ESC}[1;33A`);
    // 非拉丁键盘布局:第三个子参数是同一个物理键在标准布局上的字符。
    is(`${ESC}[1089::99;5u`, "ctrl+c");
    is(`${ESC}[1089;5u`);
    is(`${ESC}[97:65;2u`, "shift+a");

    for (const [letter, key] of Object.entries(BY_LETTER)) {
      is(`${ESC}[${letter}`, key);
      is(`${ESC}O${letter}`, key);
    }
    for (const [number, key] of Object.entries(BY_NUMBER)) is(`${ESC}[${number}~`, key);
    // rxvt:小写字母、$ 与 ^ 结尾表示 Shift 与 Ctrl。
    for (const letter of ["a", "b", "c", "d", "e"]) {
      const key = BY_LETTER[letter.toUpperCase()] as string;
      is(`${ESC}[${letter}`, `shift+${key}`);
      is(`${ESC}O${letter}`, `ctrl+${key}`);
    }
    for (const number of [2, 3, 5, 6, 7, 8]) {
      is(`${ESC}[${number}$`, `shift+${BY_NUMBER[number]}`);
      is(`${ESC}[${number}^`, `ctrl+${BY_NUMBER[number]}`);
    }
    // Linux 控制台的功能键与翻页键。
    for (const [i, letter] of [..."ABCDE"].entries()) is(`${ESC}[[${letter}`, `f${i + 1}`);
    is(`${ESC}[[5~`, "pageUp");
    is(`${ESC}[[6~`, "pageDown");
    is(`${ESC}[Z`, "shift+tab");
    is(`${ESC}OM`, "enter");

    for (const key of CHARACTERS) is(key, key);
    for (const key of LETTERS) is(key.toUpperCase(), `shift+${key}`);
    is(" ", "space");
    is("\x7f", "backspace");
    is("\b", "backspace");
    is("\t", "tab");
    is("\r", "enter");
    is(ESC, "escape");
    // 控制字符是 Ctrl 加上比它大 0x40 的那个字符;0x1f 在键盘上是 Ctrl+- 或 Ctrl+_。
    LETTERS.forEach((key, i) => {
      is(String.fromCharCode(i + 1), `ctrl+${key}`);
    });
    is("\x1b", "ctrl+[");
    is("\x1c", "ctrl+\\");
    is("\x1d", "ctrl+]");
    is("\x1f", "ctrl+-", "ctrl+_");
    is(`${ESC}\x7f`, "alt+backspace");
    is(`${ESC}\b`, "alt+backspace");
    // readline 的按词移动。
    is(`${ESC}b`, "alt+left");
    is(`${ESC}f`, "alt+right");
    is(`${ESC}p`, "alt+up");
    is(`${ESC}n`, "alt+down");
    is("中");
    is(`${ESC}中`);
    is("ab");
    is(`${ESC}ab`);
    is(`${ESC}[99z`);
    is("");
  };
  const check = (mode: string) => {
    const wrong: string[] = [];
    let index = 0;
    for (const [sequence, keys] of expected) {
      // CSI 序列的读法与 Kitty 协议开没开无关,第二遍只抽查。
      if (mode === "kitty" && sequence.startsWith(`${ESC}[`) && index++ % 10) continue;
      const found = ALL_KEYS.filter((id) => matchesKey(sequence, id));
      if (found.length !== keys.size || found.some((id) => !keys.has(id)))
        wrong.push(`${mode} ${JSON.stringify(sequence)} is [${[...keys]}], matched [${found}]`);
    }
    expect(wrong).toEqual([]);
    expect(expected.size).toBeGreaterThan(1500);
  };

  // 传统终端:Alt 是前面加一个 ESC。
  common();
  is("\n", "enter");
  is("\x00", "ctrl+space");
  for (const key of CHARACTERS) is(`${ESC}${key}`, `alt+${key}`);
  LETTERS.forEach((key, i) => {
    is(`${ESC}${String.fromCharCode(i + 1)}`, `ctrl+alt+${key}`);
  });
  is(`${ESC}${ESC}`, "ctrl+alt+[");
  is(`${ESC}\x1c`, "ctrl+alt+\\");
  is(`${ESC}\x1d`, "ctrl+alt+]");
  is(`${ESC}\x1f`, "ctrl+alt+-", "ctrl+alt+_");
  is(`${ESC}\r`, "alt+enter");
  is(`${ESC} `, "alt+space");
  is(`${ESC}B`, "alt+left");
  is(`${ESC}F`, "alt+right");
  check("legacy");

  // Kitty 协议启用后 Alt 组合有自己的编码:ESC 前缀不再当 Alt,换行符是 Shift+Enter。
  setKittyProtocolActive(true);
  expected.clear();
  common();
  is("\n", "shift+enter");
  is("\x00");
  is(`${ESC}a`);
  is(`${ESC} `);
  is(`${ESC}B`);
  is(`${ESC}\x01`);
  is(`${ESC}\r`, "shift+enter");
  check("kitty");
});

it("accepts key names in any spelling, and turns reported characters back into text", () => {
  for (const [sequence, ids] of [
    [ESC, ["esc", "escape", Key.escape]],
    ["\r", ["return", "enter", Key.return]],
    [`${ESC}[5~`, ["pageUp", Key.pageUp]],
    ["\x03", [Key.ctrl("c"), "ctrl+c"]],
    [`${ESC}[43;6u`, ["ctrl+shift++", Key.ctrlShift("+"), Key.shiftCtrl(Key.plus)]],
    [`${ESC}[97;16u`, ["ctrl+shift+alt+super+a", "super+alt+shift+ctrl+a"]],
  ] as [string, KeyId[]][])
    for (const id of ids) expect(matchesKey(sequence, id), id).toBe(true);
  for (const id of ["hyper+a", "", "ctrl+"]) expect(matchesKey("a", id as KeyId), id).toBe(false);

  // 退格的 \b:Windows Terminal 本机里是 Ctrl+Backspace,经过 SSH 就是普通退格。
  vi.stubEnv("SSH_CONNECTION", undefined);
  vi.stubEnv("SSH_CLIENT", undefined);
  vi.stubEnv("SSH_TTY", undefined);
  vi.stubEnv("WT_SESSION", "1");
  try {
    expect(matchesKey("\b", "ctrl+backspace")).toBe(true);
    expect(matchesKey("\b", "backspace")).toBe(false);
    vi.stubEnv("SSH_TTY", "/dev/pts/1");
    expect(matchesKey("\b", "backspace")).toBe(true);
  } finally {
    vi.unstubAllEnvs();
  }

  for (const [sequence, text] of [
    [`${ESC}[97u`, "a"],
    [`${ESC}[97:65;2u`, "A"],
    [`${ESC}[97;65u`, "a"],
    [`${ESC}[97;5u`, undefined],
    [`${ESC}[20013u`, "中"],
    [`${ESC}[57400u`, "1"],
    [`${ESC}[57414u`, undefined],
    [`${ESC}[57417u`, undefined],
    [`${ESC}[57361u`, undefined],
    [`${ESC}[13u`, undefined],
    [`${ESC}[127u`, undefined],
    [`${ESC}[1114112u`, undefined],
    [`${ESC}[32;2u`, " "],
    [`${ESC}[27;2;65~`, "A"],
    [`${ESC}[27;5;65~`, undefined],
    [`${ESC}[A`, undefined],
    ["a", undefined],
  ] as const)
    expect([sequence, decodePrintableKey(sequence)]).toEqual([sequence, text]);

  expect(isKeyRelease(`${ESC}[97;1:3u`)).toBe(true);
  expect(isKeyRelease(`${ESC}[1;1:3A`)).toBe(true);
  expect(isKeyRelease(`${ESC}[97;1:2u`)).toBe(false);
  expect(isKeyRelease(`${ESC}[97u`)).toBe(false);
  // 粘贴的文字里出现同样的字符不算松开。
  expect(isKeyRelease(`${ESC}[200~90:3F${ESC}[201~`)).toBe(false);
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
  // 两下 Esc 一次到达仍是两次按键。
  splitter.push(`${ESC}${ESC}`);
  vi.advanceTimersByTime(11);
  expect(seen.splice(0)).toEqual([ESC, ESC]);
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
