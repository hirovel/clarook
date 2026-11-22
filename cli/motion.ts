// 动效:全部是时间的纯函数,不存帧计数。丢帧只会少画几次,动作的速度和位置不变。
// 一套规则:明暗只在同一色相内变化,不闪烁、不旋转、不换字符;每种工作状态有自己的节奏。
// 用终端色板的主题(system)没有可以取中间色的色值:印章只在主色与变淡的主色两档之间换,
// 其余动效停在各自的角色颜色上,不扫光、不留墨迹。

import { c, currentTheme, mix, paintRgb, paintRole, type Rgb } from "./theme.js";
import { sliceByColumn, stripTerminalSequences, visibleWidth } from "./ui/index.js";

const easeInOut = (t: number): number => (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, t)))) / 2;
const easeOut = (t: number): number => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3;

/** 呼吸的暗度,0 最亮、1 最暗。吸气占四成、呼气占六成,比对称的正弦更像呼吸。 */
export function breath(elapsedMs: number, periodMs = BREATH_MS): number {
  const t = (elapsedMs % periodMs) / periodMs;
  return t < 0.4 ? easeInOut(t / 0.4) : 1 - easeInOut((t - 0.4) / 0.6);
}

export const BREATH_MS = 2400;

/**
 * 印章:最亮时是主色;随着呼气转暗,同时滑向一种反光色,像羽毛转离了光。
 * 每一次呼吸换下一种反光色。换色发生在最亮的那一刻,那时反光色的权重是零,所以没有跳变。
 */
export const sealTone = (dimness: number, text: string, breathIndex = 0): string => {
  const { accent, sheen, ansi } = currentTheme();
  if (ansi) return paintRole(dimness > 0.5 ? "accentDim" : "accent", text);
  const turned = mix(accent, sheen[breathIndex % sheen.length] ?? accent, dimness);
  return paintRgb(mix(turned, [0, 0, 0], dimness * 0.34), text);
};

/** 收尾:工作结束时印章从当时的暗度回到最亮,半秒走完,不突然跳回。 */
export const SETTLE_MS = 500;
export const settleDimness = (from: number, sinceMs: number): number =>
  from * (1 - easeOut(sinceMs / SETTLE_MS));

/** 运行记号与印章反相:一个吸气时另一个呼气,两处不会同时变暗。 */
export const runningMark = (elapsedMs: number, mark: string): string => {
  const { text: ink, subtle: faint, ansi } = currentTheme();
  if (ansi) return c.text(mark);
  return paintRgb(mix(ink, faint, (1 - breath(elapsedMs)) * 0.55), mark);
};

/** 需要用户处理时:朱色缓慢起伏,引起注意但不闪。 */
export const attention = (elapsedMs: number, text: string): string => {
  const { danger, subtle, ansi } = currentTheme();
  if (ansi) return c.danger(text);
  return paintRgb(mix(danger, subtle, breath(elapsedMs, 1800) * 0.45), text);
};

export type WorkKind = "waiting" | "flow" | "tool";
// 等模型:慢、停顿长;收正文:快、几乎不停;跑工具:中速,光带带副色。
const SIGNATURE: Record<WorkKind, { travelMs: number; restMs: number; tint: number }> = {
  waiting: { travelMs: 1900, restMs: 900, tint: 0.45 },
  flow: { travelMs: 1100, restMs: 200, tint: 0.3 },
  tool: { travelMs: 1500, restMs: 500, tint: 0.7 },
};

/** 反光色带上的一点:u 从 0 到 1 依次经过主色与各反光色。 */
function sheenAt(u: number): Rgb {
  const { accent, sheen } = currentTheme();
  const stops = [accent, ...sheen];
  const at = Math.min(0.9999, Math.max(0, u)) * (stops.length - 1);
  const index = Math.floor(at);
  return mix(stops[index] ?? accent, stops[index + 1] ?? accent, at - index);
}
const REVEAL_MS = 260;

/**
 * 工作标签:一道光带缓入缓出地扫过,扫完停一下再来;标签换字时新字从左到右显出来。
 * 光带宽度随文字长度变化,边缘按余弦渐隐,没有硬边。
 */
export function workLabel(
  text: string,
  options: {
    elapsedMs: number;
    sinceChangeMs: number;
    kind: WorkKind;
    /** 与上一个标签相同的开头字符数:这部分已经在屏幕上,不重新显现。 */
    kept?: number;
  },
): string {
  const { muted: soft, text: ink, subtle: faint, ansi } = currentTheme();
  if (ansi) return c.muted(text);
  const signature = SIGNATURE[options.kind];
  const chars = [...text];
  const reach = Math.max(3, chars.length * 0.22);
  const t = options.elapsedMs % (signature.travelMs + signature.restMs);
  const sweeping = t < signature.travelMs;
  const center = -reach + easeInOut(t / signature.travelMs) * (chars.length + 2 * reach);

  const kept = Math.min(options.kept ?? 0, chars.length);
  const front = kept + easeOut(options.sinceChangeMs / REVEAL_MS) * (chars.length - kept + 1);
  return chars
    .map((char, index) => {
      if (index >= front) return paintRgb(faint, char);
      const distance = Math.abs(index - center) / reach;
      const glow = sweeping && distance < 1 ? (1 + Math.cos(Math.PI * distance)) / 2 : 0;
      // 光带从前沿到后沿依次是主色和各反光色,与正文色相混:中间最亮,颜色在带子里流过。
      const peak = mix(ink, sheenAt((index - center) / (2 * reach) + 0.5), signature.tint);
      // 刚显出来的两三个字符比底色暗一点,显字的前沿是软的。
      const settled = index < kept ? 1 : Math.min(1, (front - index) / 3);
      return paintRgb(mix(mix(faint, soft, settled), peak, glow), char);
    })
    .join("");
}

/**
 * 流式正文的墨迹:最新到的几个字符较淡,越早到的越接近正文墨色,像墨刚落在纸上。
 * 按位置着色:新字到达时它自然往前走。sinceMs 是距上一次到字的时间,停顿时墨迹在 DRY_MS 内变干,
 * 不会一直淡着。只处理一行里的可见文字,行尾的填充空格不动。
 */
export const DRY_MS = 450;
export function inkTail(line: string, sinceMs = 0, columns = 10): string {
  const wet = 1 - easeOut(sinceMs / DRY_MS);
  if (wet <= 0 || currentTheme().ansi) return line;
  const plain = stripTerminalSequences(line);
  const width = visibleWidth(plain.trimEnd());
  const tailWidth = Math.min(columns, width);
  if (tailWidth < 2) return line;
  const { text: ink, subtle: faint } = currentTheme();
  const start = width - tailWidth;
  const tail = [...stripTerminalSequences(sliceByColumn(line, start, tailWidth))];
  const painted = tail
    .map((char, index) => paintRgb(mix(ink, faint, ((index + 1) / tail.length) * 0.9 * wet), char))
    .join("");
  return `${sliceByColumn(line, 0, start)}\x1b[22;23;24;29m${painted}${sliceByColumn(line, width, visibleWidth(plain) - width)}`;
}
