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
import { ensureContrast, luminance, oklch, type Rgb } from "./color.js";
import {
  type EditorTheme,
  type MarkdownTheme,
  parseOsc11BackgroundColor,
  type SelectListTheme,
} from "./ui/index.js";

// FORCE_COLOR 强制开(离线预览/测试用);NO_COLOR 强制关;否则跟随是否为 TTY。
const enabled = process.env.FORCE_COLOR
  ? true
  : !process.env.NO_COLOR && process.stdout.isTTY !== false;

export type { Rgb } from "./color.js";
/**
 * 角色按用途命名,不按颜料命名。全部是前景色:界面不铺任何底色,底是用户终端自己的。
 * 正文三阶 text / muted / subtle;accent 是界面自己的标记(印章、调用记号、光标),accentDim 是它呼吸时最暗的一相;
 * brand 是产品名;danger 报错、删行与需要处理;notice 提示、变更与行内代码;success 成功与增行。
 */
export const COLOR_ROLES = [
  "text",
  "muted",
  "subtle",
  "accent",
  "accentDim",
  "brand",
  "danger",
  "notice",
  "success",
] as const;
export type ColorRole = (typeof COLOR_ROLES)[number];
/**
 * nativeText:正文不上色,用终端自己的前景色。用户已经为自己的终端选好了最顺眼的正文颜色,
 * 界面不替他改;此时 text 的色值只在动效取中间色时用。自定义主题写了 text 就按写的上色。
 */
export type ThemeColors = Record<ColorRole, Rgb> & {
  nativeText: boolean;
  /** 羽毛在光下转动时依次泛出的颜色;印章呼吸和扫光从这里取色。不是角色,自定义主题沿用 base 的。 */
  sheen: readonly Rgb[];
};
export type Appearance = "dark" | "light";

export const BUILTIN_THEMES = ["eagle", "raven"] as const;
export type BuiltinTheme = (typeof BUILTIN_THEMES)[number];

/**
 * 一套内置主题只定三件事:主色、提示色、灰阶偏向哪个色相。其余由同一套公式给出,
 * 所以两套主题的层次完全一致,只有气质不同;深浅两种终端各有一组明度。
 * 主色与提示色各取一对:金雕是羽金配天青,渡鸦是羽紫配钢蓝。
 * 报错红与成功绿两套共用:信号的含义不该随主题变。
 */
type Tone = readonly [lightness: number, chroma: number, hue: number];
type Spec = Record<Appearance, { accent: Tone; notice: Tone; sheen: readonly Tone[] }> & {
  neutralHue: number;
};
const SPECS: Record<BuiltinTheme, Spec> = {
  // 金雕:后颈的金,配它飞的那片天。两色互补,对比明快。金取收敛的彩度,接近泥金而不是明黄。灰阶略暖。
  eagle: {
    neutralHue: 75,
    dark: {
      accent: [0.79, 0.105, 82],
      notice: [0.76, 0.085, 235],
      // 金羽的反光:琥珀、麦秆黄、铜。都在金的近旁,只有冷暖和深浅在变。
      sheen: [
        [0.75, 0.125, 66],
        [0.88, 0.08, 96],
        [0.7, 0.11, 55],
      ],
    },
    light: {
      accent: [0.52, 0.115, 72],
      notice: [0.5, 0.1, 242],
      sheen: [
        [0.5, 0.13, 58],
        [0.6, 0.11, 88],
        [0.45, 0.11, 48],
      ],
    },
  },
  // 渡鸦:羽毛的紫,配羽毛在光下泛出的钢蓝。两色相邻,比金雕安静。灰阶略冷。
  // 提示色不取更绿的青:它会和成功绿在同一明度上靠得太近。
  raven: {
    neutralHue: 290,
    // 主色是深紫:彩度拉满、明度压低,是黑羽毛上最常见的那层紫。
    dark: {
      accent: [0.66, 0.185, 298],
      notice: [0.78, 0.085, 220],
      // 黑羽在阳光下转动时泛出的颜色:靛、钢蓝、孔雀青、梅红,再回到紫。
      sheen: [
        [0.6, 0.17, 272],
        [0.7, 0.12, 238],
        [0.74, 0.1, 195],
        [0.66, 0.17, 335],
      ],
    },
    light: {
      accent: [0.44, 0.2, 298],
      notice: [0.48, 0.09, 225],
      sheen: [
        [0.42, 0.18, 272],
        [0.48, 0.12, 238],
        [0.5, 0.09, 195],
        [0.46, 0.18, 335],
      ],
    },
  },
};

function build(spec: Spec, appearance: Appearance): ThemeColors {
  const dark = appearance === "dark";
  const { accent, notice, sheen } = spec[appearance];
  const grey = (lightness: number) => oklch(lightness, 0.01, spec.neutralHue);
  return {
    nativeText: true,
    sheen: sheen.map((tone) => oklch(...tone)),
    text: grey(dark ? 0.91 : 0.25),
    muted: grey(dark ? 0.72 : 0.46),
    subtle: grey(dark ? 0.6 : 0.58),
    accent: oklch(...accent),
    // 呼吸到最暗:向底色方向走 0.24 个明度,彩度略收。
    accentDim: oklch(accent[0] + (dark ? -0.24 : 0.24), accent[1] * 0.8, accent[2]),
    brand: oklch(...accent),
    danger: dark ? oklch(0.7, 0.16, 22) : oklch(0.52, 0.19, 25),
    notice: oklch(...notice),
    success: dark ? oklch(0.76, 0.12, 150) : oklch(0.5, 0.13, 150),
  };
}

const built = new Map<string, ThemeColors>();
export function builtinTheme(name: BuiltinTheme, appearance: Appearance): ThemeColors {
  const key = `${name}/${appearance}`;
  let theme = built.get(key);
  if (!theme) {
    theme = build(SPECS[name], appearance);
    built.set(key, theme);
  }
  return theme;
}

/** 各角色对终端底色至少要有的对比度。accentDim 是动效的暗相,不设下限。 */
const MIN_CONTRAST: Partial<Record<ColorRole, number>> = {
  muted: 4.5,
  subtle: 3.2,
  accent: 4.5,
  brand: 4.5,
  danger: 4.5,
  notice: 4.5,
  success: 4.5,
};

/** 按终端实际的底色核对每个角色,不够的只调明度。知道底色时才做;不知道就用色板原值。 */
export function adaptTheme(theme: ThemeColors, background: Rgb): ThemeColors {
  const adapted = { ...theme };
  for (const role of COLOR_ROLES) {
    const minimum = MIN_CONTRAST[role];
    if (minimum !== undefined) adapted[role] = ensureContrast(theme[role], background, minimum);
  }
  // 反光色只在动效里一闪而过,下限放低,保证看得见即可。
  adapted.sheen = theme.sheen.map((color) => ensureContrast(color, background, 3));
  return adapted;
}

let active: ThemeColors = builtinTheme("eagle", "dark");

/** 换色板。已经画出的文字不会变;界面在启动与重载(整段重画)时调用。 */
export function applyTheme(colors: ThemeColors): void {
  active = colors;
}

export const currentTheme = (): ThemeColors => active;

const paint = (layer: 38 | 48, [r, g, b]: Rgb, text: string): string =>
  enabled ? `\x1b[${layer};2;${r};${g};${b}m${text}\x1b[${layer + 1}m` : text;
// 颜色在调用时读取当前色板,引用 c 的地方不必知道主题。
const fg = (key: ColorRole) => (s: string) =>
  key === "text" && active.nativeText ? s : paint(38, active[key], s);
function sgr(open: number, close: number): (s: string) => string {
  return (s) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s);
}

export const mix = (a: Rgb, b: Rgb, k: number): Rgb =>
  [0, 1, 2].map((i) => Math.round((a[i] ?? 0) + ((b[i] ?? 0) - (a[i] ?? 0)) * k)) as unknown as Rgb;
/** 任意前景色:动效在两个角色之间取中间色时用。 */
export const paintRgb = (color: Rgb, text: string): string => paint(38, color, text);

export const c = {
  text: fg("text"),
  muted: fg("muted"),
  subtle: fg("subtle"),
  accent: fg("accent"),
  brand: fg("brand"),
  danger: fg("danger"),
  notice: fg("notice"),
  success: fg("success"),
  // 半秒一拍的四相:亮、中、暗、中。连续动效不用它,见 motion.ts。
  seal: ([0, 0.5, 1, 0.5] as const).map(
    (dimness) => (s: string) => paint(38, mix(active.accent, active.accentDim, dimness), s),
  ),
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
export function parseTheme(raw: unknown, appearance: Appearance = "dark"): ThemeColors {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("A theme file must contain a JSON object");
  const { base = "eagle", colors = {} } = raw as { base?: unknown; colors?: unknown };
  if (!BUILTIN_THEMES.includes(base as BuiltinTheme))
    throw new Error(`Theme base must be one of ${BUILTIN_THEMES.join(", ")}`);
  if (!colors || typeof colors !== "object" || Array.isArray(colors))
    throw new Error("Theme colors must be an object");
  // 没列出的角色取 base 在当前终端深浅下的那一组。
  const merged: Record<string, unknown> = { ...builtinTheme(base as BuiltinTheme, appearance) };
  for (const [role, value] of Object.entries(colors)) {
    if ((COLOR_ROLES as readonly string[]).includes(role)) {
      merged[role] = hex(value, role);
      // 明确写了正文颜色,就按写的上色。
      if (role === "text") merged.nativeText = false;
    } else throw new Error(`Unknown theme color ${role}; roles: ${COLOR_ROLES.join(", ")}`);
  }
  return merged as ThemeColors;
}

/** 没有问到终端时的退路:COLORFGBG 的底色序号为 7 或 15 按浅色处理,其余按暗色。 */
function appearanceFromEnv(env: NodeJS.ProcessEnv): Appearance {
  const background = Number(env.COLORFGBG?.split(";").at(-1));
  return background === 7 || background === 15 ? "light" : "dark";
}

/** 启动时问到的终端状况;主题按它选深浅两组里的一组,并按实际底色核对对比度。 */
export type TerminalLook = { appearance: Appearance; background?: Rgb };
export function terminalLook(
  background: Rgb | undefined,
  env: NodeJS.ProcessEnv = process.env,
): TerminalLook {
  return background
    ? { appearance: luminance(background) > 0.18 ? "light" : "dark", background }
    : { appearance: appearanceFromEnv(env) };
}

type QueryInput = Pick<NodeJS.ReadStream, "on" | "off"> & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
};
type QueryOutput = { isTTY?: boolean; write(text: string): unknown };

/**
 * 向终端问一次底色(OSC 11)。在界面接管终端之前调用;
 * 终端不答、不是终端或超时都返回 undefined,由调用者走退路。
 */
export function queryTerminalBackground(
  input: QueryInput = process.stdin,
  output: QueryOutput = process.stdout,
  timeoutMs = 100,
): Promise<Rgb | undefined> {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const wasRaw = input.isRaw === true;
    let buffer = "";
    const finish = (value: Rgb | undefined) => {
      clearTimeout(timer);
      input.off("data", onData);
      if (!wasRaw) input.setRawMode?.(false);
      input.pause?.();
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const color = parseOsc11BackgroundColor(buffer);
      if (color) finish([color.r, color.g, color.b]);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    input.setRawMode?.(true);
    input.resume?.();
    input.on("data", onData);
    output.write("\x1b]11;?\x07");
  });
}

/**
 * 名称 → 色板。eagle、raven 内置;其余在给出的来源里找同名 JSON。
 * 来源可以是目录或单个 .json 文件,靠前的优先:用户目录在前,包带来的在后。
 * 深浅按 look 选;知道终端底色时再按它核对对比度。
 */
let observed: TerminalLook = { appearance: "dark" };
/** 记下启动时问到的终端状况;之后的解析(包括 /reload)都按它来。 */
export function setTerminalLook(look: TerminalLook): void {
  observed = look;
}

export function resolveTheme(
  name: string,
  sources: string | readonly string[],
  look: TerminalLook = observed,
): ThemeColors {
  const adapt = (theme: ThemeColors) =>
    look.background ? adaptTheme(theme, look.background) : theme;
  if (BUILTIN_THEMES.includes(name as BuiltinTheme))
    return adapt(builtinTheme(name as BuiltinTheme, look.appearance));
  const list = typeof sources === "string" ? [sources] : sources;
  const files = themeFiles(list);
  const file = files.get(name);
  if (!file)
    throw new Error(
      `Unknown theme "${name}". Choose ${BUILTIN_THEMES.join(", ")}${[...files.keys()]
        .map((custom) => `, ${custom}`)
        .join("")}, or add ${join(list[0] ?? ".", `${name}.json`)}`,
    );
  try {
    return adapt(parseTheme(JSON.parse(readFileSync(file, "utf8")), look.appearance));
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
  return c.notice(c.bold(text));
}

export const selectListTheme: SelectListTheme = {
  selectedPrefix: selectedText,
  selectedText,
  description: (t) => c.muted(t),
  scrollInfo: (t) => c.subtle(t),
  noMatch: (t) => c.subtle(t),
};

export const editorTheme: EditorTheme = {
  borderColor: (t) => c.subtle(t),
  selectList: selectListTheme,
};

export const markdownTheme: MarkdownTheme = {
  heading: (t) => c.bold(c.text(t)),
  link: (t) => c.underline(c.text(t)),
  linkUrl: (t) => c.subtle(t),
  // 行内代码用提示色区分,不铺底色。
  code: (t) => c.notice(t),
  codeBlock: (t) => c.muted(t),
  codeBlockBorder: (t) => c.subtle(t),
  quote: (t) => c.italic(c.muted(t)),
  quoteBorder: (t) => c.subtle(t),
  hr: (t) => c.subtle(t),
  listBullet: (t) => c.muted(t),
  bold: (t) => c.bold(t),
  italic: (t) => c.italic(t),
  strikethrough: (t) => c.strike(t),
  underline: (t) => c.underline(t),
};
