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
// 选中项统一主色加粗与 › 光标,不加反白或底带。说明与正文保留自己的明暗;操作提示放底部。
import {
  existsSync,
  type FSWatcher,
  readdirSync,
  readFileSync,
  realpathSync,
  watch,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { runInThisContext } from "node:vm";
import { clarookHome, readJsonFile } from "../src/config.js";
import { ANSI16, ansi256, ensureContrast, luminance, oklch, type Rgb } from "./color.js";
import {
  Container,
  type EditorTheme,
  type MarkdownTheme,
  parseOsc11BackgroundColor,
  type SelectListTheme,
  type TUI,
} from "./ui/index.js";

// FORCE_COLOR 强制开(离线预览/测试用);NO_COLOR 强制关;否则跟随是否为 TTY。管道与重定向下 isTTY 是 undefined,同样不上色。
const enabled = process.env.FORCE_COLOR
  ? true
  : !process.env.NO_COLOR && process.stdout.isTTY === true;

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
  /**
   * 有它时按终端自己的色板上色:每个角色是一段 SGR 参数(如 "35"、"2"),空串表示不上色。
   * 颜色由终端的配色决定,所以不核对对比度、动效不取中间色;上面的色值只给网页导出用。
   */
  ansi?: Readonly<Record<ColorRole, string>>;
};
export type Appearance = "dark" | "light";

const BUILTIN_THEMES = ["eagle", "raven"] as const;
export type BuiltinTheme = (typeof BUILTIN_THEMES)[number];

/**
 * 一套内置主题只定三件事:主色、提示色、灰阶偏向哪个色相。其余由同一套公式给出,
 * 所以两套主题的层次完全一致,只有气质不同;深浅两种终端各有一组明度。
 * 主色与提示色各取一对:金雕是羽金配天青,渡鸦是羽紫配钢蓝。
 * 报错红与成功绿两套共用:信号的含义不该随主题变。
 */
export const mix = (a: Rgb, b: Rgb, k: number): Rgb =>
  [0, 1, 2].map((i) => Math.round((a[i] ?? 0) + ((b[i] ?? 0) - (a[i] ?? 0)) * k)) as unknown as Rgb;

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

/** 用终端自己 16 色的主题。不是色板公式的产物,自定义主题不能拿它作 base。 */
const SYSTEM_THEME = "system";
/** 可以直接点名的全部内置主题。 */
const THEME_NAMES = [...BUILTIN_THEMES, SYSTEM_THEME] as const;

/**
 * system:强调色取终端色板的品红,报错红、提示黄、成功绿;正文是终端的缺省前景色。
 * 次要文字用变淡(SGR 2)而不是亮黑:亮黑在不少配色里几乎和底色一样。两阶次要文字因此不再有区别。
 * 网页里没有终端色板,色值取 ANSI16 那张表,灰阶借金雕的。
 */
const SYSTEM_ANSI: Record<ColorRole, string> = {
  text: "",
  muted: "2",
  subtle: "2",
  accent: "35",
  accentDim: "2;35",
  brand: "35",
  danger: "31",
  notice: "33",
  success: "32",
};
function buildSystem(appearance: Appearance): ThemeColors {
  const { text, muted, subtle } = build(SPECS.eagle, appearance);
  const at = (index: number) => ANSI16[index] as Rgb;
  return {
    nativeText: true,
    ansi: SYSTEM_ANSI,
    sheen: [at(5)],
    text,
    muted,
    subtle,
    accent: at(5),
    accentDim: mix(at(5), subtle, 0.5),
    brand: at(5),
    danger: at(1),
    notice: at(3),
    success: at(2),
  };
}

const built = new Map<string, ThemeColors>();
function systemTheme(appearance: Appearance): ThemeColors {
  const key = `${SYSTEM_THEME}/${appearance}`;
  let theme = built.get(key);
  if (!theme) {
    theme = buildSystem(appearance);
    built.set(key, theme);
  }
  return theme;
}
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
function adaptTheme(theme: ThemeColors, background: Rgb): ThemeColors {
  // 终端色板的颜色归终端管,这里没有可调的色值。
  if (theme.ansi) return theme;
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

// ---------- 运行中跟随终端的深浅 ----------
// 已经画出的对话块把颜色存在字符串里。深浅切换只换同一主题的另一组色值,角色不变,
// 所以不重建对话:记下用过的每个色值属于哪个角色,出行时把旧色值换成该角色现在的色值。
// 扩展自己上的颜色不在表里,保持原样。没有切换过时这里什么也不做。

/** 色板是按哪个名字、从哪些来源解析出来的;深浅变化时按同一个名字重新解析。 */
const origins = new WeakMap<ThemeColors, { name: string; sources: readonly string[] }>();
/** 用过的色值("r;g;b")→ 角色。同一色值属于多个角色时取先登记的。 */
const retired = new Map<string, ColorRole>();
let remap = new Map<string, string>();
const rgbKey = (color: Rgb): string => color.join(";");
const painted = (theme: ThemeColors): ColorRole[] =>
  theme.ansi ? [] : COLOR_ROLES.filter((role) => role !== "text" || !theme.nativeText);

/**
 * 终端的深浅或底色变了:当前主题按新的状况重新选一组并核对对比度。色板换了返回 true。
 * 主题文件此刻读不了、或色板不是按名字解析来的,都保持原样。
 */
function followTerminalLook(look: TerminalLook): boolean {
  observed = look;
  try {
    return resolveAgain();
  } catch {
    return false;
  }
}

/** 按原来的名字与来源重新解析当前主题;色值变了就换上并返回 true。解析失败抛错,原色板不动。 */
function resolveAgain(): boolean {
  const origin = origins.get(active);
  if (!origin) return false;
  const next = resolveTheme(origin.name, origin.sources, observed);
  const previous = active;
  if (
    next === previous ||
    (next.nativeText === previous.nativeText &&
      next.ansi === previous.ansi &&
      COLOR_ROLES.every((role) => rgbKey(next[role]) === rgbKey(previous[role])))
  )
    return false;
  for (const role of painted(previous)) {
    const key = rgbKey(previous[role]);
    if (!retired.has(key)) retired.set(key, role);
  }
  active = next;
  const current = new Set(painted(next).map((role) => rgbKey(next[role])));
  remap = new Map();
  remap256 = undefined;
  // 仍是当前色值的不动;当前这一组不给这个角色上色时也不动。
  for (const [key, role] of retired)
    if (!current.has(key) && painted(next).includes(role)) remap.set(key, rgbKey(next[role]));
  return true;
}

const PAINTED_FG = new RegExp(
  `${String.fromCharCode(27)}\\[38;(?:2;(\\d+;\\d+;\\d+)|5;(\\d+))m`,
  "g",
);
const rgbOf = (key: string): Rgb => key.split(";").map(Number) as unknown as Rgb;
/** 256 色下的换色表:旧色值与新色值各取序号;旧序号仍是当前某个颜色的序号时不动(同 24 位的规则)。 */
let remap256: Map<string, string> | undefined;
function indexRemap(): Map<string, string> {
  if (remap256) return remap256;
  const current = new Set(painted(active).map((role) => String(ansi256(active[role]))));
  remap256 = new Map();
  for (const [from, to] of remap) {
    const index = String(ansi256(rgbOf(from)));
    if (!current.has(index) && !remap256.has(index))
      remap256.set(index, String(ansi256(rgbOf(to))));
  }
  return remap256;
}
/** 把行里旧色板的色值换成当前色板的。没有切换过时返回原数组。 */
function retoneLines(lines: string[]): string[] {
  if (remap.size === 0) return lines;
  const indexes = trueColor ? undefined : indexRemap();
  return lines.map((line) =>
    line.includes("[38;")
      ? line.replace(PAINTED_FG, (sequence, key?: string, index?: string) => {
          if (key !== undefined) {
            const next = remap.get(key);
            return next ? `\x1b[38;2;${next}m` : sequence;
          }
          const next = index === undefined ? undefined : indexes?.get(index);
          return next ? `\x1b[38;5;${next}m` : sequence;
        })
      : line,
  );
}

/** 画出的行跟随当前色板的容器;界面的几个根用它。 */
export class Retoned extends Container {
  override readonly stacks = true;
  override dress(lines: string[]): string[] {
    return retoneLines(lines);
  }
  override render(width: number): string[] {
    return this.dress(super.render(width));
  }
}

const BACKGROUND_QUERY = "\x1b]11;?\x07";
/**
 * 让一块界面跟随终端的深浅:请终端在切换时通知,收到通知先按它报的深浅换一组,
 * 同时再问一次底色;底色的应答到了以它为准并核对对比度。不通知的终端不会切换。返回取消订阅。
 */
export function followTerminal(
  tui: Pick<
    TUI,
    "terminal" | "onTerminalLook" | "setColorSchemeNotifications" | "invalidate" | "requestRender"
  >,
): () => void {
  tui.setColorSchemeNotifications(true);
  const off = tui.onTerminalLook((report) => {
    let look: TerminalLook;
    if ("scheme" in report) {
      look = { appearance: report.scheme };
      tui.terminal.write(BACKGROUND_QUERY);
    } else look = terminalLook([report.background.r, report.background.g, report.background.b]);
    if (!followTerminalLook(look)) return;
    tui.invalidate();
    tui.requestRender();
  });
  return () => {
    off();
    tui.setColorSchemeNotifications(false);
  };
}

/**
 * 当前主题是用户目录里的文件时,保存后自动重读并把屏幕换色;内置、项目与包里的主题不看。
 * 监视的是目录:多数编辑器先写临时文件再改名。写到一半或写错的文件不生效,原色板保留,同一条原因只报一次。
 * 返回停止函数。
 */
export function watchUserTheme(
  tui: Pick<TUI, "invalidate" | "requestRender">,
  report: (message: string) => void,
  home = clarookHome(),
): () => void {
  const name = origins.get(active)?.name;
  const dir = join(home, "themes");
  const file = join(dir, `${name}.json`);
  if (!name || THEME_NAMES.some((builtin) => builtin === name) || !existsSync(file))
    return () => {};
  let timer: NodeJS.Timeout | undefined;
  let reported = "";
  const reread = () => {
    // 改名保存的中途文件会短暂不在:等下一次事件。
    if (!existsSync(file)) return;
    try {
      const changed = resolveAgain();
      reported = "";
      if (!changed) return;
      tui.invalidate();
      tui.requestRender();
    } catch (error) {
      const message = (error as Error).message;
      if (message !== reported) report(message);
      reported = message;
    }
  };
  const watchers: FSWatcher[] = [];
  try {
    // 文件是链接时(dotfiles),改动发生在它指的那个目录。
    for (const path of new Set([file, realpathSync(file)])) {
      const watcher = watch(dirname(path), { persistent: false }, (_event, changed) => {
        // 有的平台不给文件名:当作命中。
        if (changed && changed !== basename(path)) return;
        clearTimeout(timer);
        timer = setTimeout(reread, 100);
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    }
  } catch {
    // 监视数用完或文件系统不支持:没有自动重读,仍可 /reload。
  }
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}

export const currentTheme = (): ThemeColors => active;

let trueColor = true;
/** 终端不认 24 位色时颜色换成最近的 xterm-256 序号;界面启动时按终端能力定,缺省 24 位。 */
export function setColorDepth(full: boolean): void {
  trueColor = full;
}

/** 颜色序列只在这里产生:24 位,或终端不认时最近的 256 色序号。 */
const paint = (layer: 38 | 48, color: Rgb, text: string): string =>
  enabled
    ? `\x1b[${layer};${trueColor ? `2;${color.join(";")}` : `5;${ansi256(color)}`}m${text}\x1b[${layer + 1}m`
    : text;
/** 终端色板里的颜色:参数带变淡时收尾一并取消变淡。 */
const paintAnsi = (params: string, text: string): string =>
  enabled && params
    ? `\x1b[${params}m${text}\x1b[${params.startsWith("2") ? "22;39" : "39"}m`
    : text;
/** 按角色上色,正文也上(样张的色块用);平时用 c.*。 */
export const paintRole = (key: ColorRole, text: string): string =>
  active.ansi ? paintAnsi(active.ansi[key], text) : paint(38, active[key], text);
// 颜色在调用时读取当前色板,引用 c 的地方不必知道主题。
const fg = (key: ColorRole) => (s: string) =>
  key === "text" && active.nativeText ? s : paintRole(key, s);
function sgr(open: number, close: number): (s: string) => string {
  return (s) => (enabled ? `\x1b[${open}m${s}\x1b[${close}m` : s);
}

/** 任意前景色:动效在两个角色之间取中间色时用。终端色板的主题没有中间色,原样返回。 */
export const paintRgb = (color: Rgb, text: string): string =>
  active.ansi ? text : paint(38, color, text);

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
    (dimness) => (s: string) =>
      active.ansi
        ? paintRole(dimness === 1 ? "accentDim" : "accent", s)
        : paint(38, mix(active.accent, active.accentDim, dimness), s),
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
  unshift?(chunk: Buffer): unknown;
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume?(): unknown;
  pause?(): unknown;
};
type QueryOutput = { isTTY?: boolean; write(text: string): unknown };

/** OSC 11 的应答,前后可能夹着用户已经在打的字。 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: 终端应答本来就以控制字符起止。
const BACKGROUND_REPLY = /\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)/;

/**
 * 向终端问一次底色(OSC 11)。在界面接管终端之前调用;
 * 终端不答、不是终端或超时都返回 undefined,由调用者走退路。等待期间用户打的字放回输入流,由界面接着读。
 */
export function queryTerminalBackground(
  input: QueryInput = process.stdin,
  output: QueryOutput = process.stdout,
  timeoutMs = 100,
): Promise<Rgb | undefined> {
  if (!input.isTTY || !output.isTTY || !input.setRawMode) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const wasRaw = input.isRaw === true;
    // 按字节存:一个字可能分在两次读取里。
    let buffer = "";
    const finish = (value: Rgb | undefined) => {
      clearTimeout(timer);
      input.off("data", onData);
      if (!wasRaw) input.setRawMode?.(false);
      input.pause?.();
      const typed = buffer.replace(BACKGROUND_REPLY, "");
      if (typed) input.unshift?.(Buffer.from(typed, "latin1"));
      resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      buffer += (typeof chunk === "string" ? Buffer.from(chunk) : chunk).toString("latin1");
      const color = parseOsc11BackgroundColor(BACKGROUND_REPLY.exec(buffer)?.[0] ?? "");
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
  const list = typeof sources === "string" ? [sources] : sources;
  const adapt = (theme: ThemeColors) => {
    const resolved = look.background ? adaptTheme(theme, look.background) : theme;
    origins.set(resolved, { name, sources: list });
    return resolved;
  };
  if (name === SYSTEM_THEME) return adapt(systemTheme(look.appearance));
  if (BUILTIN_THEMES.includes(name as BuiltinTheme))
    return adapt(builtinTheme(name as BuiltinTheme, look.appearance));
  const files = themeFiles(list);
  const file = files.get(name);
  if (!file)
    throw new Error(
      `Unknown theme "${name}". Choose ${THEME_NAMES.join(", ")}${[...files.keys()]
        .map((custom) => `, ${custom}`)
        .join("")}, or add ${join(list[0] ?? ".", `${name}.json`)}`,
    );
  try {
    return adapt(parseTheme(readJsonFile(file), look.appearance));
  } catch (error) {
    throw new Error(`Theme ${file}: ${(error as Error).message}`);
  }
}

/** 各来源里的全部主题文件,按查找顺序;同名的都留着。 */
function allThemeFiles(sources: readonly string[]): { name: string; file: string; at: number }[] {
  const found: { name: string; file: string; at: number }[] = [];
  const add = (file: string, at: number) => {
    const name = basename(file, ".json");
    if (/^[\w.-]+$/.test(name)) found.push({ name, file, at });
  };
  sources.forEach((source, at) => {
    if (source.endsWith(".json")) {
      if (existsSync(source)) add(source, at);
      return;
    }
    try {
      for (const file of readdirSync(source).sort())
        if (file.endsWith(".json")) add(join(source, file), at);
    } catch {
      // 目录不存在就是没有自定义主题。
    }
  });
  return found;
}

/** 各来源里的主题文件,按名字去重,先出现的生效。 */
function themeFiles(sources: readonly string[]): Map<string, string> {
  const files = new Map<string, string>();
  for (const { name, file } of allThemeFiles(sources)) if (!files.has(name)) files.set(name, file);
  return files;
}

export type ThemeListing = {
  name: string;
  /** 来自哪里:built-in,或调用者给这个来源起的名字(user、project、package …)。 */
  origin: string;
  file?: string;
  /** 被同名的另一个主题挡住时,挡住它的那一个的来源;生效的没有这一项。 */
  shadowedBy?: string;
};
/**
 * 全部主题与各自的来源,生效的在前。查找顺序与 resolveTheme 相同:内置名字最先,其余按来源顺序,
 * 同名时靠前的生效,靠后的标出被谁挡住。
 */
export function themeCatalog(sources: readonly { path: string; label: string }[]): ThemeListing[] {
  const winners = new Map<string, string>(THEME_NAMES.map((name) => [name, "built-in"]));
  const listing: ThemeListing[] = THEME_NAMES.map((name) => ({ name, origin: "built-in" }));
  const shadowed: ThemeListing[] = [];
  for (const { name, file, at } of allThemeFiles(sources.map((source) => source.path))) {
    const origin = sources[at]?.label ?? "custom";
    const winner = winners.get(name);
    if (winner === undefined) {
      winners.set(name, origin);
      listing.push({ name, origin, file });
    } else shadowed.push({ name, origin, file, shadowedBy: winner });
  }
  return [...listing, ...shadowed];
}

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
  return c.accent(c.bold(text));
}

const selectListTheme: SelectListTheme = {
  selectedText,
  description: (t) => c.muted(t),
  scrollInfo: (t) => c.subtle(t),
  noMatch: (t) => c.subtle(t),
};

export const editorTheme: EditorTheme = {
  borderColor: (t) => c.subtle(t),
  selectList: selectListTheme,
};

// ---------- 代码块着色 ----------
// 词法器用随包携带的 highlight.js 浏览器构建(会话导出页用的同一份),不另加依赖。
// 记号的类别映射到现有角色,所以内置主题、用户主题、终端 16 色主题都不需要新键;NO_COLOR 下不着色。

type Highlighted = { value: string; _top?: { parent?: unknown } };
type Highlighter = {
  highlight(code: string, options: { language: string; ignoreIllegals: boolean }): Highlighted;
  getLanguage(name: string): unknown;
};
/**
 * 随包携带的 highlight.js 浏览器构建的源码,终端着色与会话导出页共用;读不到返回 undefined。
 * 源码运行(cli/)与 dist 运行(dist/bundle/)相对仓库根的层数不同,两处都试。
 */
export function highlightScript(): string | undefined {
  for (const path of ["../assets/highlight.min.js", "../../assets/highlight.min.js"]) {
    try {
      return readFileSync(new URL(path, import.meta.url), "utf8");
    } catch {}
  }
  return undefined;
}

let highlighter: Highlighter | null | undefined;
/** 第一次用到时装入(约 20 ms)。装不上就一直不着色。 */
function loadHighlighter(): Highlighter | null {
  if (highlighter !== undefined) return highlighter;
  highlighter = null;
  const source = highlightScript();
  if (source === undefined) return highlighter;
  try {
    highlighter = runInThisContext(`(function(){${source}\n;return hljs})()`) as Highlighter;
  } catch {}
  return highlighter;
}

/** highlight.js 的类别 → 角色。带点或连字符的类别(title.function、selector-tag)先找全名,再找前缀。 */
const SYNTAX_ROLES: Record<string, (s: string) => string> = {
  keyword: (s) => c.accent(s),
  "selector-tag": (s) => c.accent(s),
  section: (s) => c.accent(s),
  string: (s) => c.success(s),
  regexp: (s) => c.success(s),
  symbol: (s) => c.success(s),
  char: (s) => c.success(s),
  addition: (s) => c.success(s),
  number: (s) => c.notice(s),
  literal: (s) => c.notice(s),
  title: (s) => c.brand(s),
  built_in: (s) => c.brand(s),
  type: (s) => c.brand(s),
  name: (s) => c.brand(s),
  comment: (s) => c.subtle(s),
  doctag: (s) => c.subtle(s),
  quote: (s) => c.subtle(s),
  meta: (s) => c.muted(s),
  punctuation: (s) => c.muted(s),
  operator: (s) => c.muted(s),
  tag: (s) => c.muted(s),
  deletion: (s) => c.danger(s),
  emphasis: (s) => c.italic(s),
  strong: (s) => c.bold(s),
};
const syntaxRole = (scope: string): ((s: string) => string) | undefined =>
  SYNTAX_ROLES[scope] ?? SYNTAX_ROLES[scope.split(/[.-]/)[0] ?? ""];
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
};

/** highlight.js 的 HTML 转成逐行的终端样式;一个记号跨行时每行各自开关样式,行可以单独折行。 */
function ansiLines(html: string): string[] {
  const out: string[] = [];
  let line = "";
  const scopes: (string | undefined)[] = [];
  const style = (text: string) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const role = scopes[i] ? syntaxRole(scopes[i] as string) : undefined;
      if (role) return role(text);
    }
    return c.text(text);
  };
  let text = "";
  const flush = () => {
    text.split("\n").forEach((piece, i) => {
      if (i > 0) {
        out.push(line);
        line = "";
      }
      if (piece) line += style(piece);
    });
    text = "";
  };
  for (const part of html.split(/(<span[^>]*>|<\/span>)/)) {
    if (part.startsWith("<span")) {
      flush();
      scopes.push(/class="hljs-([^ "]+)/.exec(part)?.[1]);
    } else if (part === "</span>") {
      flush();
      scopes.pop();
    } else text += part.replace(/&[#\w]+;/g, (entity) => ENTITIES[entity] ?? entity);
  }
  flush();
  out.push(line);
  return out;
}

/**
 * 已着色的前缀:text 以换行结尾,且词法器在那里回到顶层(不在字符串或注释里)。
 * 流式回复每帧只给新到的行着色;多数语法下结果与整块一起着色相同,不同的由到齐后的整块重算纠正。
 */
type ColoredPrefix = { theme: ThemeColors; language: string; text: string; lines: string[] };
const prefixes: ColoredPrefix[] = [];

/**
 * 认得的语言返回逐行着色;没写语言、语言不认得、NO_COLOR、出错时返回 undefined,照旧整块用 codeBlock。
 * arriving:正文还在到达,可以接着已着色的前缀只算新到的行。有的语法下一行的颜色取决于上一行
 * (Markdown 的 setext 标题、YAML 的块标量),前缀续接会偏;所以正文到齐后的那次渲染不传它,整块重算。
 */
export function highlightCode(code: string, info?: string, arriving = false): string[] | undefined {
  // 围栏信息串的第一个词是语言(```ts title=x)。
  const language = info?.trim().split(/\s+/)[0];
  if (!enabled || !language) return undefined;
  const hl = loadHighlighter();
  if (!hl?.getLanguage(language)) return undefined;
  try {
    if (!arriving) return ansiLines(hl.highlight(code, { language, ignoreIllegals: true }).value);
    let base: ColoredPrefix | undefined;
    for (const prefix of prefixes)
      if (
        prefix.theme === active &&
        prefix.language === language &&
        code.startsWith(prefix.text) &&
        prefix.text.length > (base?.text.length ?? -1)
      )
        base = prefix;
    let lines = base?.lines ?? [];
    let rest = code.slice(base?.text.length ?? 0);
    const cut = rest.lastIndexOf("\n");
    if (cut >= 0) {
      const complete = rest.slice(0, cut + 1);
      const result = hl.highlight(complete, { language, ignoreIllegals: true });
      if (result._top && result._top.parent === undefined) {
        lines = [...lines, ...ansiLines(result.value).slice(0, -1)];
        prefixes.push({
          theme: active,
          language,
          text: code.slice(0, code.length - rest.length + cut + 1),
          lines,
        });
        if (prefixes.length > 16) prefixes.shift();
        rest = rest.slice(cut + 1);
      }
    }
    return [...lines, ...ansiLines(hl.highlight(rest, { language, ignoreIllegals: true }).value)];
  } catch {
    return undefined;
  }
}

export const markdownTheme: MarkdownTheme = {
  heading: (t) => c.bold(c.text(t)),
  link: (t) => c.underline(c.text(t)),
  linkUrl: (t) => c.subtle(t),
  // 行内代码用提示色区分,不铺底色。
  code: (t) => c.notice(t),
  codeBlock: (t) => c.muted(t),
  highlightCode,
  quote: (t) => c.italic(c.muted(t)),
  quoteBorder: (t) => c.subtle(t),
  hr: (t) => c.subtle(t),
  listBullet: (t) => c.muted(t),
  bold: (t) => c.bold(t),
  italic: (t) => c.italic(t),
  strikethrough: (t) => c.strike(t),
  underline: (t) => c.underline(t),
};
