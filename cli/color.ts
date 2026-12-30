// 颜色的换算与对比度。色板在 OKLCH 里定义:明度、彩度、色相分开,同一明度的不同色相看起来一样亮,
// 所以"报错红、提示色、成功绿互不抢眼"可以直接写成"三者明度相近"。
export type Rgb = readonly [number, number, number];

const toLinear = (v: number): number => {
  const x = v / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
};
const fromLinear = (x: number): number =>
  Math.max(
    0,
    Math.min(255, Math.round((x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055) * 255)),
  );

/** OKLCH → sRGB。超出色域的分量直接截断;调用处选的彩度都在色域内或贴边。 */
export function oklch(lightness: number, chroma: number, hue: number): Rgb {
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    fromLinear(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLinear(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLinear(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

export function toOklch([r, g, b]: Rgb): [lightness: number, chroma: number, hue: number] {
  const [lr, lg, lb] = [toLinear(r), toLinear(g), toLinear(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [lightness, Math.hypot(a, bb), ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360];
}

/** WCAG 相对亮度,0 到 1。 */
export const luminance = ([r, g, b]: Rgb): number =>
  0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);

/** WCAG 对比度,1 到 21。 */
export function contrast(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/**
 * 对比度不够时只动明度:暗底上调亮,浅底上调暗,色相与彩度不变,所以颜色的身份还在。
 * 到明度尽头仍不够就停在那里。
 */
export function ensureContrast(color: Rgb, background: Rgb, minimum: number): Rgb {
  if (contrast(color, background) >= minimum) return color;
  const [lightness, chroma, hue] = toOklch(color);
  const step = luminance(background) < 0.18 ? 0.015 : -0.015;
  let best = color;
  for (let l = lightness + step; l > 0.05 && l < 0.98; l += step) {
    best = oklch(l, chroma, hue);
    if (contrast(best, background) >= minimum) break;
  }
  return best;
}

/**
 * 16 个 ANSI 颜色在网页里的缺省取值(下标 0–15)。终端里这些颜色由终端自己的配色决定,
 * 网页没有终端可问,导出页与样张网页统一用这张表:中等明度,深浅两种纸面上都读得出。
 */
export const ANSI16: readonly Rgb[] = (
  [
    "3b3632",
    "c0564b",
    "5d8a4a",
    "b08a3c",
    "4f7fb3",
    "96609c",
    "3f8f8f",
    "cfc8bd",
    "7a726a",
    "e0766b",
    "84b36f",
    "d3ad5c",
    "74a3d6",
    "b785be",
    "62b3b3",
    "f3eee6",
  ] as const
).map((hex) => [0, 2, 4].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as unknown as Rgb);

const CUBE = [0, 95, 135, 175, 215, 255] as const;
const GRAYS = Array.from({ length: 24 }, (_, index) => 8 + index * 10);
const closest = (values: readonly number[], target: number): number =>
  values.reduce(
    (best, value, index) =>
      Math.abs(target - value) < Math.abs(target - (values[best] as number)) ? index : best,
    0,
  );
/** 按亮度加权的距离平方:绿最显眼,蓝最不显眼。 */
const distance = (a: Rgb, b: Rgb): number =>
  (a[0] - b[0]) ** 2 * 0.299 + (a[1] - b[1]) ** 2 * 0.587 + (a[2] - b[2]) ** 2 * 0.114;

/**
 * 24 位色 → 最近的 xterm-256 序号(16–255,不用终端自己配的前 16 色)。
 * 照 pi 的 rgbToAnsi256(packages/tui/src/colors.ts:168-169,259-297):各分量取最近的色立方值;
 * 近乎无彩(最大最小分量差小于 10)且灰阶更近时取 24 级灰阶。
 */
export function ansi256(color: Rgb): number {
  // 每次上色都要问一遍,而界面用到的颜色就那么几种;动效的中间色会多一些,到上限就从头记。
  const key = color.join();
  const known = nearest.get(key);
  if (known !== undefined) return known;
  if (nearest.size >= 512) nearest.clear();
  const index = nearestAnsi256(color);
  nearest.set(key, index);
  return index;
}
const nearest = new Map<string, number>();

function nearestAnsi256(color: Rgb): number {
  const [r, g, b] = color.map((value) => closest(CUBE, value)) as [number, number, number];
  const cube = [r, g, b].map((index) => CUBE[index] as number) as unknown as Rgb;
  const grayOffset = closest(
    GRAYS,
    Math.round(0.299 * color[0] + 0.587 * color[1] + 0.114 * color[2]),
  );
  const gray = GRAYS[grayOffset] as number;
  const spread = Math.max(...color) - Math.min(...color);
  return spread < 10 && distance(color, [gray, gray, gray]) < distance(color, cube)
    ? 232 + grayOffset
    : 16 + 36 * r + 6 * g + b;
}
