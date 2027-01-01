// 终端能力:能不能显示图片(哪种协议)、24 位颜色、超链接。按环境变量判断,设置可以覆盖。
import { execSync } from "node:child_process";

type ImageProtocol = "kitty" | "iterm2" | null;
export interface TerminalCapabilities {
  images: ImageProtocol;
  trueColor: boolean;
  hyperlinks: boolean;
}

/** tmux 是否把超链接转发给外层终端,要问 tmux 自己。 */
function tmuxForwardsHyperlinks(): boolean {
  try {
    return execSync("tmux display-message -p '#{client_termfeatures}'", {
      encoding: "utf8",
      timeout: 250,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split(",")
      .some((feature) => feature.trim() === "hyperlinks");
  } catch {
    return false;
  }
}

export function detectCapabilities(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  tmuxHyperlinks: () => boolean = tmuxForwardsHyperlinks,
): TerminalCapabilities {
  const program = env.TERM_PROGRAM?.toLowerCase() ?? "";
  const term = env.TERM?.toLowerCase() ?? "";
  const color = env.COLORTERM?.toLowerCase() ?? "";
  // 照 pi(packages/tui/src/terminal-image.ts:76-89):COLORTERM 或以 -direct 结尾的 TERM 说明认 24 位色。
  const hinted = color === "truecolor" || color === "24bit" || term.endsWith("-direct");
  const full = (images: ImageProtocol, hyperlinks = true): TerminalCapabilities => ({
    images,
    trueColor: true,
    hyperlinks,
  });
  // 复用器挡在中间:图片协议穿不过去。
  if (env.TMUX || term.startsWith("tmux"))
    return { images: null, trueColor: hinted, hyperlinks: tmuxHyperlinks() };
  // GNU screen 的 truecolor 选项缺省关,继承来的 COLORTERM 说明不了它;只有 -direct 的 TERM 才算。
  if (term.startsWith("screen"))
    return { images: null, trueColor: term.endsWith("-direct"), hyperlinks: false };
  if (env.KITTY_WINDOW_ID || program === "kitty") return full("kitty");
  if (program === "ghostty" || term.includes("ghostty") || env.GHOSTTY_RESOURCES_DIR)
    return full("kitty");
  if (env.WEZTERM_PANE || program === "wezterm") return full("kitty");
  if (program === "warpterminal" || env.WARP_SESSION_ID || env.WARP_TERMINAL_SESSION_UUID)
    return full("kitty");
  if (env.ITERM_SESSION_ID || program === "iterm.app") return full("iterm2");
  if (env.WT_SESSION || program === "vscode" || program === "alacritty") return full(null);
  if (env.TERMINAL_EMULATOR?.toLowerCase() === "jetbrains-jediterm") return full(null, false);
  if (platform === "win32") return full(null, false);
  return { images: null, trueColor: hinted, hyperlinks: false };
}

let overrides: Partial<TerminalCapabilities> = {};
let cached: TerminalCapabilities | undefined;

export function getCapabilities(): TerminalCapabilities {
  cached ??= {
    ...detectCapabilities(
      process.env,
      process.platform,
      overrides.hyperlinks === undefined
        ? tmuxForwardsHyperlinks
        : () => overrides.hyperlinks === true,
    ),
    ...overrides,
  };
  return cached;
}

/** 设置里的选择盖过探测结果;传空对象恢复探测。 */
export function setCapabilityOverrides(next: Partial<TerminalCapabilities>): void {
  overrides = { ...next };
  cached = undefined;
}

/** 本进程自己做成超链接的地址。 */
const ownLinks = new Set<string>();
/** 渲染器只放行自己做的链接:会话文件等外来文字里自带的 OSC 8 画成普通文字,点不开。 */
export const isOwnLink = (url: string): boolean => ownLinks.has(url);

/** OSC 8 超链接。界面里的链接都从这里做。 */
export function hyperlink(text: string, url: string, end = "\x1b\\"): string {
  ownLinks.add(url);
  return `\x1b]8;;${url}${end}${text}\x1b]8;;${end}`;
}

const ESC = "\x1b";
/** iTerm2 图片行的完整写法,与 image.ts 写出的一致:只比开头的话,外来文字带上它就整行原样写进终端。 */
const ITERM_IMAGE = new RegExp(
  `^ *(?:${ESC}\\[\\d+A)?${ESC}\\]1337;File=inline=1;size=\\d+;width=\\d+;height=auto;preserveAspectRatio=1:\\P{Cc}*\\x07$`,
  "u",
);
/** 图片组件在行里放的记号的开头;完整格式见 image.ts。 */
export const IMAGE_MARK = "\x1b_clarook:image;";
/** 整行就是一张 iTerm2 图片:渲染器原样写出。别的行都经过格子。 */
export const isRawImageLine = (line: string): boolean => ITERM_IMAGE.test(line);
/** 这一行带着图片(记号或协议数据):不能折行、截断或按字符处理。 */
export const isImageLine = (line: string): boolean =>
  line.includes(IMAGE_MARK) || isRawImageLine(line);

/** 解析终端对"背景色是什么"(OSC 11)的应答。分量可以是 1 到 4 位十六进制,统一换算到 0–255。 */
export function parseOsc11BackgroundColor(
  data: string,
): { r: number; g: number; b: number } | undefined {
  if (!data.startsWith("\x1b]11;")) return undefined;
  const end = data.endsWith("\x07") ? -1 : data.endsWith("\x1b\\") ? -2 : 0;
  if (end === 0) return undefined;
  const value = data.slice(5, end).trim();
  const channel = (hex: string): number | undefined =>
    /^[0-9a-f]{1,4}$/i.test(hex)
      ? Math.round((Number.parseInt(hex, 16) / (16 ** hex.length - 1)) * 255)
      : undefined;
  const parts = value.startsWith("#")
    ? value.length === 7
      ? [value.slice(1, 3), value.slice(3, 5), value.slice(5, 7)]
      : value.length === 13
        ? [value.slice(1, 5), value.slice(5, 9), value.slice(9, 13)]
        : []
    : value.replace(/^rgba?:/i, "").split("/");
  const [r, g, b] = parts.slice(0, 3).map((part) => channel(part));
  return r === undefined || g === undefined || b === undefined || parts.length < 3
    ? undefined
    : { r, g, b };
}

const COLOR_SCHEME_REPORT = new RegExp(`^(?:${String.fromCharCode(27)}\\[\\?997;([12])n)+$`);
/** 终端的深浅通知(DEC 2031 打开后,配色切换时发来 CSI ? 997 ; 1 n 表示深色,2 表示浅色)。 */
export function parseColorSchemeReport(data: string): "dark" | "light" | undefined {
  const match = COLOR_SCHEME_REPORT.exec(data);
  return match ? (match[1] === "2" ? "light" : "dark") : undefined;
}
