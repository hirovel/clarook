// 按键:把终端发来的一段字节读成"哪个键加哪些修饰键",再与 "ctrl+shift+p" 这样的键名比较。
// 做法是先把输入读成全部可能的含义(一段字节可以同时是 Tab 和 Ctrl+I),比较时任取其一。
// 三种来源:Kitty 键盘协议(CSI u)、xterm 的 modifyOtherKeys、各终端的传统序列。

type Letter =
  | "a"
  | "b"
  | "c"
  | "d"
  | "e"
  | "f"
  | "g"
  | "h"
  | "i"
  | "j"
  | "k"
  | "l"
  | "m"
  | "n"
  | "o"
  | "p"
  | "q"
  | "r"
  | "s"
  | "t"
  | "u"
  | "v"
  | "w"
  | "x"
  | "y"
  | "z";
type Digit = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";
type SymbolKey =
  | "`"
  | "-"
  | "="
  | "["
  | "]"
  | "\\"
  | ";"
  | "'"
  | ","
  | "."
  | "/"
  | "!"
  | "@"
  | "#"
  | "$"
  | "%"
  | "^"
  | "&"
  | "*"
  | "("
  | ")"
  | "_"
  | "+"
  | "|"
  | "~"
  | "{"
  | "}"
  | ":"
  | "<"
  | ">"
  | "?";
type SpecialKey =
  | "escape"
  | "esc"
  | "enter"
  | "return"
  | "tab"
  | "space"
  | "backspace"
  | "delete"
  | "insert"
  | "clear"
  | "home"
  | "end"
  | "pageUp"
  | "pageDown"
  | "up"
  | "down"
  | "left"
  | "right"
  | "f1"
  | "f2"
  | "f3"
  | "f4"
  | "f5"
  | "f6"
  | "f7"
  | "f8"
  | "f9"
  | "f10"
  | "f11"
  | "f12";
type BaseKey = Letter | Digit | SymbolKey | SpecialKey;
type ModifierName = "ctrl" | "shift" | "alt" | "super";
type Modified<K extends string, Rest extends ModifierName = ModifierName> = {
  [M in Rest]: `${M}+${K}` | `${M}+${Modified<K, Exclude<Rest, M>>}`;
}[Rest];
export type KeyId = BaseKey | Modified<BaseKey>;

const SPECIAL = [
  ...["escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert"],
  ...["clear", "home", "end", "pageUp", "pageDown", "up", "down", "left", "right"],
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
] as const;
const SYMBOL_NAMES = {
  backtick: "`",
  hyphen: "-",
  equals: "=",
  leftbracket: "[",
  rightbracket: "]",
  backslash: "\\",
  semicolon: ";",
  quote: "'",
  comma: ",",
  period: ".",
  slash: "/",
  exclamation: "!",
  at: "@",
  hash: "#",
  dollar: "$",
  percent: "%",
  caret: "^",
  ampersand: "&",
  asterisk: "*",
  leftparen: "(",
  rightparen: ")",
  underscore: "_",
  plus: "+",
  pipe: "|",
  tilde: "~",
  leftbrace: "{",
  rightbrace: "}",
  colon: ":",
  lessthan: "<",
  greaterthan: ">",
  question: "?",
} as const;

type SpecialNames = { readonly [K in SpecialKey]: K };
const with_ =
  <P extends string>(prefix: P) =>
  <K extends BaseKey>(key: K) =>
    `${prefix}+${key}` as `${P}+${K}`;

/** 键名的写法助手:Key.ctrl("c") 得到 "ctrl+c"。 */
export const Key = {
  ...(Object.fromEntries(SPECIAL.map((name) => [name, name])) as SpecialNames),
  ...SYMBOL_NAMES,
  ctrl: with_("ctrl"),
  shift: with_("shift"),
  alt: with_("alt"),
  super: with_("super"),
  ctrlShift: with_("ctrl+shift"),
  shiftCtrl: with_("shift+ctrl"),
  ctrlAlt: with_("ctrl+alt"),
  altCtrl: with_("alt+ctrl"),
  shiftAlt: with_("shift+alt"),
  altShift: with_("alt+shift"),
  ctrlSuper: with_("ctrl+super"),
  superCtrl: with_("super+ctrl"),
  shiftSuper: with_("shift+super"),
  superShift: with_("super+shift"),
  altSuper: with_("alt+super"),
  superAlt: with_("super+alt"),
  ctrlShiftAlt: with_("ctrl+shift+alt"),
  ctrlShiftSuper: with_("ctrl+shift+super"),
} as const;

const SHIFT = 1;
const ALT = 2;
const CTRL = 4;
const SUPER = 8;
const KNOWN_MODS = SHIFT | ALT | CTRL | SUPER;
/** Caps Lock 与 Num Lock 也会出现在修饰位里,比较时不算。 */
const LOCKS = 64 | 128;
const MOD_BITS: Record<string, number> = { shift: SHIFT, alt: ALT, ctrl: CTRL, super: SUPER };
const SYMBOLS = new Set<string>(Object.values(SYMBOL_NAMES));
const ESC = "\x1b";

/** 一种读法:键名(小写)与修饰位。 */
interface Stroke {
  key: string;
  mods: number;
}

let kittyActive = false;
/** Kitty 协议启用后,换行符和 ESC 前缀不再有歧义,几条传统读法随之关闭。 */
export function setKittyProtocolActive(active: boolean): void {
  kittyActive = active;
  kittyListener?.(active);
}
let kittyListener: ((active: boolean) => void) | undefined;
/** 迁移期间用:界面库里还没换掉的组件读库自己的开关,由这里同步过去。 */
export function onKittyProtocolChange(listener: (active: boolean) => void): void {
  kittyListener = listener;
}
export function isKittyProtocolActive(): boolean {
  return kittyActive;
}

// Kitty 协议给小键盘和功能键分配的私有区码位。
const KITTY_KEYPAD: Record<number, string> = {
  57399: "0",
  57400: "1",
  57401: "2",
  57402: "3",
  57403: "4",
  57404: "5",
  57405: "6",
  57406: "7",
  57407: "8",
  57408: "9",
  57409: ".",
  57410: "/",
  57411: "*",
  57412: "-",
  57413: "+",
  57414: "enter",
  57415: "=",
  57416: ",",
  57417: "left",
  57418: "right",
  57419: "up",
  57420: "down",
  57421: "pageup",
  57422: "pagedown",
  57423: "home",
  57424: "end",
  57425: "insert",
  57426: "delete",
};
const CONTROL_NAMES: Record<number, string> = {
  27: "escape",
  9: "tab",
  13: "enter",
  32: "space",
  127: "backspace",
};
/** CSI 数字 ~ 形式的功能键编号。 */
const TILDE_KEYS: Record<number, string> = {
  1: "home",
  2: "insert",
  3: "delete",
  4: "end",
  5: "pageup",
  6: "pagedown",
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
/** CSI 1;修饰 字母 形式的结尾字母。 */
const LETTER_KEYS: Record<string, string> = {
  A: "up",
  B: "down",
  C: "right",
  D: "left",
  E: "clear",
  H: "home",
  F: "end",
  P: "f1",
  Q: "f2",
  R: "f3",
  S: "f4",
};
/** 不带参数的传统序列。rxvt 用结尾的 $ 与 ^ 表示 Shift 与 Ctrl,小写字母表示带修饰的方向键。 */
const LEGACY: Record<string, Stroke> = {};
function legacy(key: string, mods: number, ...sequences: string[]): void {
  for (const sequence of sequences) LEGACY[sequence] = { key, mods };
}
for (const [letter, key] of Object.entries(LETTER_KEYS)) {
  legacy(key, 0, `${ESC}[${letter}`, `${ESC}O${letter}`);
  if ("ABCDE".includes(letter)) {
    legacy(key, SHIFT, `${ESC}[${letter.toLowerCase()}`);
    legacy(key, CTRL, `${ESC}O${letter.toLowerCase()}`);
  }
}
for (const [number, key] of Object.entries(TILDE_KEYS)) {
  legacy(key, 0, `${ESC}[${number}~`);
  if (!key.startsWith("f")) {
    legacy(key, SHIFT, `${ESC}[${number}$`);
    legacy(key, CTRL, `${ESC}[${number}^`);
  }
}
legacy("pageup", 0, `${ESC}[[5~`);
legacy("pagedown", 0, `${ESC}[[6~`);
["A", "B", "C", "D", "E"].forEach((letter, i) => {
  legacy(`f${i + 1}`, 0, `${ESC}[[${letter}`);
});
legacy("tab", SHIFT, `${ESC}[Z`);
legacy("enter", 0, `${ESC}OM`);
// \x1b[1~ 与 \x1b[4~ 的 Shift、Ctrl 变体没有终端在用,去掉以免误读。
for (const sequence of [`${ESC}[1$`, `${ESC}[1^`, `${ESC}[4$`, `${ESC}[4^`])
  delete LEGACY[sequence];

const CSI_U = new RegExp(`^${ESC}\\[(\\d+)(?::(\\d*))?(?::(\\d+))?(?:;(\\d+))?(?::(\\d+))?u$`);
const CSI_LETTER = new RegExp(`^${ESC}\\[1;(\\d+)(?::(\\d+))?([A-HPQRS])$`);
const CSI_TILDE = new RegExp(`^${ESC}\\[(\\d+)(?:;(\\d+))?(?::(\\d+))?~$`);
const MODIFY_OTHER = new RegExp(`^${ESC}\\[27;(\\d+);(\\d+)~$`);
const PASTE_START = `${ESC}[200~`;

function isWindowsTerminal(): boolean {
  const env = process.env;
  return Boolean(env.WT_SESSION) && !env.SSH_CONNECTION && !env.SSH_CLIENT && !env.SSH_TTY;
}

/** 码位对应的键名。带 Shift 的大写字母按同一个字母键算。 */
function nameOf(codepoint: number, mods: number): string | undefined {
  const named = CONTROL_NAMES[codepoint] ?? KITTY_KEYPAD[codepoint];
  if (named) return named;
  if (codepoint >= 65 && codepoint <= 90 && mods & SHIFT)
    return String.fromCharCode(codepoint + 32);
  if (codepoint < 33 || codepoint > 126) return undefined;
  const char = String.fromCharCode(codepoint);
  return (char >= "a" && char <= "z") || (char >= "0" && char <= "9") || SYMBOLS.has(char)
    ? char
    : undefined;
}

/** 修饰参数是"位加一";含未知位(Hyper、Meta)时不认。 */
function modsOf(parameter: string | undefined): number | undefined {
  const mods = (parameter ? Number.parseInt(parameter, 10) - 1 : 0) & ~LOCKS;
  return mods & ~KNOWN_MODS ? undefined : mods;
}

/** 把控制字符还原成它对应的 Ctrl 组合。0x1f 同时是 Ctrl+_ 与 Ctrl+-。 */
function controlKeys(code: number): string[] {
  if (code >= 1 && code <= 26) return [String.fromCharCode(code + 96)];
  if (code === 27) return ["["];
  if (code === 28) return ["\\"];
  if (code === 29) return ["]"];
  if (code === 31) return ["-", "_"];
  return [];
}

function strokes(data: string): Stroke[] {
  const u = CSI_U.exec(data);
  if (u) {
    const mods = modsOf(u[4]);
    if (mods === undefined) return [];
    const key = nameOf(Number.parseInt(u[1] as string, 10), mods);
    if (key) return [{ key, mods }];
    // 非拉丁键盘布局:码位是当地字符,第三个子参数给出同一物理键在标准布局上的字符。
    const base = u[3] ? nameOf(Number.parseInt(u[3], 10), mods) : undefined;
    return base ? [{ key: base, mods }] : [];
  }
  const letter = CSI_LETTER.exec(data);
  if (letter) {
    const mods = modsOf(letter[1]);
    const key = LETTER_KEYS[letter[3] as string];
    return mods === undefined || !key ? [] : [{ key, mods }];
  }
  const other = MODIFY_OTHER.exec(data);
  if (other) {
    const mods = Number.parseInt(other[1] as string, 10) - 1;
    const key =
      mods & ~KNOWN_MODS ? undefined : nameOf(Number.parseInt(other[2] as string, 10), mods);
    return key ? [{ key, mods }] : [];
  }
  const tilde = CSI_TILDE.exec(data);
  if (tilde) {
    const mods = modsOf(tilde[2]);
    const key = TILDE_KEYS[Number.parseInt(tilde[1] as string, 10)];
    return mods === undefined || !key ? [] : [{ key, mods }];
  }
  const fixed = LEGACY[data];
  if (fixed) return [fixed];

  const out: Stroke[] = [];
  const add = (key: string, mods = 0) => out.push({ key, mods });
  if (data.length === 1) {
    const code = data.charCodeAt(0);
    if (data === ESC) add("escape");
    else if (data === "\t") add("tab");
    else if (data === "\r") add("enter");
    else if (data === "\n") kittyActive ? add("enter", SHIFT) : add("enter");
    else if (data === "\x7f") add("backspace");
    else if (data === "\b") add("backspace", isWindowsTerminal() ? CTRL : 0);
    else if (data === "\x00" && !kittyActive) add("space", CTRL);
    else if (data === " ") add("space");
    else if (data >= "A" && data <= "Z") add(data.toLowerCase(), SHIFT);
    else if (nameOf(code, 0)) add(data);
    for (const key of controlKeys(code)) add(key, CTRL);
    return out;
  }
  if (data.length === 2 && data[0] === ESC) {
    const second = data[1] as string;
    const code = second.charCodeAt(0);
    if (second === "\r") add("enter", kittyActive ? SHIFT : ALT);
    if (second === "\x7f" || second === "\b") add("backspace", ALT);
    // Emacs 风格的 Alt+b、Alt+f、Alt+p、Alt+n 在不少终端里就是 Alt+方向键。
    const arrow = { b: "left", f: "right", p: "up", n: "down" }[second];
    if (arrow) add(arrow, ALT);
    if (!kittyActive) {
      if (second === "B") add("left", ALT);
      if (second === "F") add("right", ALT);
      if (second === " ") add("space", ALT);
      if (code >= 33 && code <= 126 && nameOf(code, 0)) add(second, ALT);
      for (const key of controlKeys(code)) add(key, CTRL | ALT);
    }
  }
  return out;
}

function parseKeyId(keyId: string): Stroke | undefined {
  // 基键可以是 "+" 本身,所以从右边取基键。
  const base = keyId.endsWith("+") ? "+" : keyId.slice(keyId.lastIndexOf("+") + 1);
  const rest = keyId.slice(0, keyId.length - base.length);
  if (!base) return undefined;
  let mods = 0;
  for (const name of rest.toLowerCase().split("+")) {
    if (!name) continue;
    const bit = MOD_BITS[name];
    if (!bit) return undefined;
    mods |= bit;
  }
  const lower = base.toLowerCase();
  const key = lower === "esc" ? "escape" : lower === "return" ? "enter" : lower;
  return { key, mods };
}

/** 这段输入是不是 keyId 所指的键。 */
export function matchesKey(data: string, keyId: KeyId): boolean {
  const wanted = parseKeyId(keyId);
  if (!wanted) return false;
  return strokes(data).some((stroke) => stroke.key === wanted.key && stroke.mods === wanted.mods);
}

/** Kitty 协议报告的事件类型:按下、重复、松开。没有报告时是按下。 */
function eventType(data: string): number {
  if (data.includes(PASTE_START) || !data.startsWith(`${ESC}[`)) return 1;
  const match = /:([123])[u~A-HPQRS]$/.exec(data);
  return match ? Number(match[1]) : 1;
}
export const isKeyRelease = (data: string): boolean => eventType(data) === 3;
export const isKeyRepeat = (data: string): boolean => eventType(data) === 2;

/** 以协议序列形式到达的可打印字符(Kitty 的"全部按键都报告"模式、modifyOtherKeys)还原成文字。 */
export function decodePrintableKey(data: string): string | undefined {
  let codepoint: number | undefined;
  const u = CSI_U.exec(data);
  if (u) {
    const mods = (u[4] ? Number.parseInt(u[4], 10) - 1 : 0) & ~LOCKS;
    if (mods & ~SHIFT) return undefined;
    codepoint = Number.parseInt(mods & SHIFT && u[2] ? u[2] : (u[1] as string), 10);
    const keypad = KITTY_KEYPAD[codepoint];
    if (keypad) codepoint = keypad.length === 1 ? keypad.charCodeAt(0) : undefined;
  } else {
    const other = MODIFY_OTHER.exec(data);
    if (!other) return undefined;
    if ((Number.parseInt(other[1] as string, 10) - 1) & ~SHIFT) return undefined;
    codepoint = Number.parseInt(other[2] as string, 10);
  }
  if (codepoint === undefined || codepoint < 32 || codepoint === 127 || codepoint > 0x10ffff)
    return undefined;
  // 私有区的功能键码位不是文字。
  if (codepoint >= 57344 && codepoint <= 63743) return undefined;
  return String.fromCodePoint(codepoint);
}
