// 终端样式:零依赖 ANSI。
//
// 调色板是莫兰迪调子,用 OKLCH 推导(2026-09-06),规则写在这里,值由规则算出:
//   底(只给预览用,真实底色是用户终端的)L .215 C .006 H 70,带灰的暖黑。
//   墨三阶 ink / soft / faint:L .90 / .75 / .61 等距,色度 ≤ .014 偏暖;faint 对底 4.6:1,对纯黑 5.1:1,过 WCAG AA。
//   两个强调色:朱(赭红 H 28,L .66 C .10)给工具动作与错误;泥金(燕麦沙 H 80,L .76 C .065)给品牌、变化与选中项。
//   朱比金重一档(不严格等明度):主强调色要有分量,严格等明度会发灰。
//   绿(豆绿 H 135,L .74 C .05)只给 diff 增行的前景;成功记号 ✓ 用墨色,静成功、响失败。
//   三处底色都从底推:底带 = 底 +.06 L;diff 增/删 = 底 +.10 L 带色相。
// 以上是 dark 色板;light 的规则写在色板旁。颜色函数在调用时读取当前色板。
// 不用外框包正文;短连接线表达归属,层次主要靠明暗。
// 选中项统一泥金加粗与 › 光标,不加反白或底带。说明与正文保留自己的明暗;操作提示放底部。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type EditorTheme,
  type MarkdownTheme,
  parseOsc11BackgroundColor,
  type SelectListTheme,
} from "@earendil-works/pi-tui";

// FORCE_COLOR 强制开(离线预览/测试用);NO_COLOR 强制关;否则跟随是否为 TTY。
const enabled = process.env.FORCE_COLOR
  ? true
  : !process.env.NO_COLOR && process.stdout.isTTY !== false;

type Rgb = readonly [number, number, number];
const COLOR_KEYS = [
  "zhu",
  "jin",
  "ink",
  "soft",
  "faint",
  "green",
  "band",
  "addBg",
  "delBg",
] as const;
type ColorKey = (typeof COLOR_KEYS)[number];
export type ThemeColors = Record<ColorKey, Rgb> & { seal: readonly [Rgb, Rgb, Rgb, Rgb] };

// 浅色板与暗色板同一套推导(2026-11-20):底 L .97;墨三阶 L .28 / .43 / .54;
// 朱 L .50 C .12,泥金 L .50 C .08,绿 L .45 C .08;三处底色取 L .92;朱印明度 .50 → .58 → .66 → .58。
export const BUILTIN_THEMES = ["dark", "light", "raven"] as const;
export type BuiltinTheme = (typeof BUILTIN_THEMES)[number];
export const THEMES: Readonly<Record<BuiltinTheme, ThemeColors>> = {
  dark: {
    zhu: [200, 122, 112], // 朱:赭红 #c87a70
    jin: [199, 173, 130], // 泥金:燕麦沙 #c7ad82
    ink: [226, 221, 213], // 正文 #e2ddd5
    soft: [179, 173, 164], // 次要 #b3ada4
    faint: [136, 130, 122], // 最淡 #88827a
    green: [158, 178, 147], // 豆绿 #9eb293,只给 diff 增行
    // 朱印呼吸的四个相位:同色相,明度 .66 → .58 → .50 → .58,两秒一息。
    seal: [
      [200, 122, 112],
      [172, 103, 94],
      [144, 84, 76],
      [172, 103, 94],
    ],
    // 底色只有三处:用户消息的底带,diff 的增删行。其余全靠前景明暗。
    band: [42, 39, 35],
    addBg: [40, 52, 38],
    delBg: [64, 42, 38],
  },
  light: {
    zhu: [156, 68, 59], // #9c443b
    jin: [123, 94, 41], // #7b5e29
    ink: [45, 40, 35], // #2d2823
    soft: [84, 79, 73], // #544f49
    faint: [115, 109, 103], // #736d67
    green: [65, 95, 48], // #415f30
    seal: [
      [156, 68, 59],
      [183, 91, 81],
      [205, 119, 108],
      [183, 91, 81],
    ],
    band: [232, 228, 223],
    addBg: [217, 235, 209],
    delBg: [254, 219, 214],
  },
  // 渡鸦:暗底。主色是羽毛的紫,副色取羽毛反光里的青蓝;墨三阶与暗色板同明度,只把色相转到冷紫。
  raven: {
    zhu: [184, 142, 224], // 鸢尾紫 #b88ee0
    jin: [126, 176, 196], // 羽光青 #7eb0c4
    ink: [224, 220, 232], // 正文 #e0dce8
    soft: [174, 169, 186], // 次要 #aea9ba
    faint: [128, 123, 142], // 最淡 #807b8e
    green: [146, 184, 160], // #92b8a0
    seal: [
      [184, 142, 224],
      [156, 118, 196],
      [128, 96, 168],
      [156, 118, 196],
    ],
    band: [38, 35, 48],
    addBg: [34, 50, 42],
    delBg: [60, 38, 52],
  },
};

let active: ThemeColors = THEMES.dark;

/** 换色板。已经画出的文字不会变;界面在启动与重载(整段重画)时调用。 */
export function applyTheme(colors: ThemeColors): void {
  active = colors;
}

export const currentTheme = (): ThemeColors => active;

const paint = (layer: 38 | 48, [r, g, b]: Rgb, text: string): string =>
  enabled ? `\x1b[${layer};2;${r};${g};${b}m${text}\x1b[${layer + 1}m` : text;
// 颜色在调用时读取当前色板,引用 c 的地方不必知道主题。
const fg = (key: ColorKey) => (s: string) => paint(38, active[key], s);
const bg = (key: ColorKey) => (s: string) => paint(48, active[key], s);
function sgr(open: number, close: number): (s: string) => string {
  return (s) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s);
}

const mix = (a: Rgb, b: Rgb, k: number): Rgb =>
  [0, 1, 2].map((i) => Math.round((a[i] ?? 0) + ((b[i] ?? 0) - (a[i] ?? 0)) * k)) as unknown as Rgb;

/** 印章的呼吸:phase 在 0 到 1 之间走一个周期,明度按余弦在最亮与最暗两相之间来回,没有台阶。 */
export const sealAt = (phase: number, text: string): string =>
  paint(38, mix(active.seal[0], active.seal[2], (1 - Math.cos(2 * Math.PI * phase)) / 2), text);

/**
 * 一道亮光从左到右扫过文字:底色是次要墨色,光带中心是正文墨色,两侧各三个字符渐隐。
 * phase 在 0 到 1 之间走一遍,光带从文字左侧外进入、右侧外离开。
 */
export function shimmer(text: string, phase: number): string {
  if (!enabled) return text;
  const chars = [...text];
  const reach = 3;
  const center = -reach + phase * (chars.length + 2 * reach);
  return chars
    .map((char, index) => {
      const glow = Math.max(0, 1 - Math.abs(index - center) / reach);
      return paint(38, mix(active.soft, active.ink, glow), char);
    })
    .join("");
}

export const c = {
  zhu: fg("zhu"),
  jin: fg("jin"),
  ink: fg("ink"),
  soft: fg("soft"),
  faint: fg("faint"),
  green: fg("green"),
  seal: ([0, 1, 2, 3] as const).map((phase) => (s: string) => paint(38, active.seal[phase], s)),
  band: bg("band"),
  addBg: bg("addBg"),
  delBg: bg("delBg"),
  bold: sgr(1, 22),
  dim: sgr(2, 22),
  italic: sgr(3, 23),
  underline: sgr(4, 24),
  strike: sgr(9, 29),
  inverse: sgr(7, 27),
};

const hex = (value: unknown, role: string): Rgb => {
  const match = typeof value === "string" ? /^#([0-9a-f]{6})$/i.exec(value) : null;
  if (!match?.[1])
    throw new Error(`Theme color ${role} must be a six-digit hex value like #c87a70`);
  const digits = match[1];
  return [0, 2, 4].map((at) => Number.parseInt(digits.slice(at, at + 2), 16)) as unknown as Rgb;
};

/** 自定义主题:在 base 之上覆盖列出的角色。未知角色与非法颜色都拒绝,不静默忽略。 */
export function parseTheme(raw: unknown): ThemeColors {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("A theme file must contain a JSON object");
  const { base = "dark", colors = {} } = raw as { base?: unknown; colors?: unknown };
  if (!BUILTIN_THEMES.includes(base as BuiltinTheme))
    throw new Error(`Theme base must be one of ${BUILTIN_THEMES.join(", ")}`);
  if (!colors || typeof colors !== "object" || Array.isArray(colors))
    throw new Error("Theme colors must be an object");
  const merged: Record<string, unknown> = { ...THEMES[base as BuiltinTheme] };
  for (const [role, value] of Object.entries(colors)) {
    if (role === "seal") {
      if (!Array.isArray(value) || value.length !== 4)
        throw new Error("Theme color seal must list four hex values");
      merged.seal = value.map((phase, index) => hex(phase, `seal[${index}]`));
    } else if ((COLOR_KEYS as readonly string[]).includes(role)) merged[role] = hex(value, role);
    else throw new Error(`Unknown theme color ${role}; roles: ${COLOR_KEYS.join(", ")}, seal`);
  }
  return merged as ThemeColors;
}

/** 没有问到终端时的退路:COLORFGBG 的底色序号为 7 或 15 按浅色处理。 */
function terminalAppearance(env: NodeJS.ProcessEnv): Appearance {
  const background = Number(env.COLORFGBG?.split(";").at(-1));
  return background === 7 || background === 15 ? "light" : "dark";
}

export type Appearance = "dark" | "light";
type QueryInput = Pick<NodeJS.ReadStream, "on" | "off"> & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
};
type QueryOutput = { isTTY?: boolean; write(text: string): unknown };

/**
 * 向终端问一次底色(OSC 11),按亮度判断深浅。在界面接管终端之前调用;
 * 终端不答、不是终端或超时都返回 undefined,由调用者走退路。
 */
export function queryTerminalAppearance(
  input: QueryInput = process.stdin,
  output: QueryOutput = process.stdout,
  timeoutMs = 100,
): Promise<Appearance | undefined> {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const wasRaw = input.isRaw === true;
    let buffer = "";
    const finish = (value: Appearance | undefined) => {
      clearTimeout(timer);
      input.off("data", onData);
      if (!wasRaw) input.setRawMode?.(false);
      input.pause?.();
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const color = parseOsc11BackgroundColor(buffer);
      if (!color) return;
      // 相对亮度按 0 到 255 的分量算;过半算浅色。
      const luminance = (0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b) / 255;
      finish(luminance > 0.5 ? "light" : "dark");
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    input.setRawMode?.(true);
    input.resume?.();
    input.on("data", onData);
    output.write("\x1b]11;?\x07");
  });
}

/**
 * 名称 → 色板。dark、light、auto 内置;其余在给出的来源里找同名 JSON。
 * 来源可以是目录或单个 .json 文件,靠前的优先:用户目录在前,包带来的在后。
 */
export function resolveTheme(
  name: string,
  sources: string | readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  /** 已经问到的终端深浅;auto 优先用它。 */
  appearance?: Appearance,
): ThemeColors {
  if (BUILTIN_THEMES.includes(name as BuiltinTheme)) return THEMES[name as BuiltinTheme];
  if (name === "auto") return THEMES[appearance ?? terminalAppearance(env)];
  const list = typeof sources === "string" ? [sources] : sources;
  const files = themeFiles(list);
  const file = files.get(name);
  if (!file)
    throw new Error(
      `Unknown theme "${name}". Choose ${BUILTIN_THEMES.join(", ")}, auto${[...files.keys()]
        .map((custom) => `, ${custom}`)
        .join("")}, or add ${join(list[0] ?? ".", `${name}.json`)}`,
    );
  try {
    return parseTheme(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    throw new Error(`Theme ${file}: ${(error as Error).message}`);
  }
}

/** 各来源里的主题文件,按名字去重,先出现的生效。 */
function themeFiles(sources: readonly string[]): Map<string, string> {
  const files = new Map<string, string>();
  const add = (file: string) => {
    const name = basename(file, ".json");
    if (/^[\w.-]+$/.test(name) && !files.has(name)) files.set(name, file);
  };
  for (const source of sources) {
    if (source.endsWith(".json")) {
      if (existsSync(source)) add(source);
      continue;
    }
    try {
      for (const file of readdirSync(source).sort())
        if (file.endsWith(".json")) add(join(source, file));
    } catch {
      // 目录不存在就是没有自定义主题。
    }
  }
  return files;
}

export const themeNames = (sources: string | readonly string[]): string[] =>
  [...themeFiles(typeof sources === "string" ? [sources] : sources).keys()].sort();

/**
 * 记号表:一套笔画系,不混几何与装饰字符。
 * 你 › · 调用 » · 结果正文 └ · 成功 ✓(墨色)· 失败 ✗(朱)· 提示 · · 压缩 ≈(泥金)· 光标 › · 引导 ┆ · 印 ▪
 */
export const G = {
  you: "›",
  call: "»",
  body: "└",
  ok: "✓",
  err: "✗",
  note: "·",
  compact: "≈",
  cursor: "›",
  guide: "┆",
  seal: "▪",
  running: "●",
  idle: "○",
  ask: "?",
  edited: "✎",
  fold: "≡",
} as const;

/** 选择样式只标当前可操作目标,不覆盖错误、差异或正文颜色。 */
export function selectedText(text: string): string {
  return c.jin(c.bold(text));
}

export const selectListTheme: SelectListTheme = {
  selectedPrefix: selectedText,
  selectedText,
  description: (t) => c.soft(t),
  scrollInfo: (t) => c.faint(t),
  noMatch: (t) => c.faint(t),
};

export const editorTheme: EditorTheme = {
  borderColor: (t) => c.faint(t),
  selectList: selectListTheme,
};

export const markdownTheme: MarkdownTheme = {
  heading: (t) => c.bold(c.ink(t)),
  link: (t) => c.underline(c.ink(t)),
  linkUrl: (t) => c.faint(t),
  code: (t) => c.band(c.ink(t)),
  codeBlock: (t) => c.soft(t),
  codeBlockBorder: (t) => c.faint(t),
  quote: (t) => c.italic(c.soft(t)),
  quoteBorder: (t) => c.faint(t),
  hr: (t) => c.faint(t),
  listBullet: (t) => c.soft(t),
  bold: (t) => c.bold(t),
  italic: (t) => c.italic(t),
  strikethrough: (t) => c.strike(t),
  underline: (t) => c.underline(t),
};
