// 终端能力:能不能显示图片(哪种协议)、24 位颜色、超链接。按环境变量判断,设置可以覆盖。
import { execSync } from "node:child_process";

export type ImageProtocol = "kitty" | "iterm2" | null;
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
  const hinted = color === "truecolor" || color === "24bit";
  const full = (images: ImageProtocol, hyperlinks = true): TerminalCapabilities => ({
    images,
    trueColor: true,
    hyperlinks,
  });
  // 复用器挡在中间:图片协议穿不过去。
  if (env.TMUX || term.startsWith("tmux"))
    return { images: null, trueColor: hinted, hyperlinks: tmuxHyperlinks() };
  if (term.startsWith("screen")) return { images: null, trueColor: hinted, hyperlinks: false };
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

/** OSC 8 超链接。 */
export const hyperlink = (text: string, url: string): string =>
  `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;

const KITTY_IMAGE = "\x1b_G";
const ITERM_IMAGE = "\x1b]1337;File=";
/** 这一行带着图片数据:不能折行、截断或按字符处理。 */
export const isImageLine = (line: string): boolean =>
  line.includes(KITTY_IMAGE) || line.includes(ITERM_IMAGE);
