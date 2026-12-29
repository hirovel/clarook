// 可改绑的动作表:组件不直接认键,只问"这段输入是不是某个动作"。
// 编辑器、列表和滚动视图的动作在这里定义;应用自己的动作在 cli/keybindings.ts,两者合成一张表。
import { readFileSync } from "node:fs";
import { type KeyId, matchesKey } from "./keys.js";

/**
 * 缺省键按平台分的三类。Windows 终端把 Alt+Enter 留给全屏、多数发不出 Ctrl+-,也没有作业控制;
 * WSL 里跑的是 Linux,但按键经过同一批 Windows 终端,所以多数键随 Windows。
 */
export type KeyPlatform = "win32" | "wsl" | "other";

/** 判断按键平台。WSL 变量只在经 wsl.exe 启动的 shell 里有,系统服务起的终端没有,所以再看内核版本串。 */
export function keyPlatform(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  readVersion: () => string = () => readFileSync("/proc/version", "utf8"),
): KeyPlatform {
  if (platform === "win32") return "win32";
  if (platform !== "linux") return "other";
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return "wsl";
  try {
    return /microsoft|wsl/i.test(readVersion()) ? "wsl" : "other";
  } catch {
    return "other";
  }
}

let pinned: KeyPlatform | undefined;
/**
 * 把本进程的按键平台定下来,不再探测。测试用它:同一批按键脚本在 Linux、macOS、Windows 与 WSL 上
 * 都对着同一张缺省表跑;各平台的表另有按平台传参的用例。
 */
export function pinKeyPlatform(platform: KeyPlatform | undefined): void {
  pinned = platform;
}
/** 没有明说平台时用的那个:定过就用定下的,否则探测。 */
export const defaultKeyPlatform = (): KeyPlatform => pinned ?? keyPlatform();

export interface KeybindingDefinition {
  defaultKeys: KeyId | readonly KeyId[];
  /** 这个平台上换用的缺省键;没写的平台用 defaultKeys。 */
  platformKeys?: Partial<Record<KeyPlatform, KeyId | readonly KeyId[]>>;
}
export type KeybindingDefinitions = Record<string, KeybindingDefinition>;
export type KeybindingsConfig = Record<string, KeyId | KeyId[] | undefined>;

export const TUI_KEYBINDINGS = {
  "tui.editor.cursorUp": { defaultKeys: "up" },
  "tui.editor.cursorDown": { defaultKeys: "down" },
  "tui.editor.historyPrevious": {
    defaultKeys: [],
  },
  "tui.editor.historyNext": { defaultKeys: [] },
  "tui.editor.cursorLeft": { defaultKeys: ["left", "ctrl+b"] },
  "tui.editor.cursorRight": { defaultKeys: ["right", "ctrl+f"] },
  "tui.editor.cursorWordLeft": {
    defaultKeys: ["alt+left", "ctrl+left", "alt+b"],
  },
  "tui.editor.cursorWordRight": {
    defaultKeys: ["alt+right", "ctrl+right", "alt+f"],
  },
  "tui.editor.cursorLineStart": {
    defaultKeys: ["home", "ctrl+home", "ctrl+a"],
  },
  "tui.editor.cursorLineEnd": {
    defaultKeys: ["end", "ctrl+end", "ctrl+e"],
  },
  "tui.editor.jumpForward": { defaultKeys: "ctrl+]" },
  "tui.editor.jumpBackward": {
    defaultKeys: "ctrl+alt+]",
  },
  "tui.editor.pageUp": { defaultKeys: ["pageUp", "ctrl+pageUp"] },
  "tui.editor.pageDown": { defaultKeys: ["pageDown", "ctrl+pageDown"] },
  "tui.editor.deleteCharBackward": {
    defaultKeys: "backspace",
  },
  "tui.editor.deleteCharForward": {
    defaultKeys: ["delete", "ctrl+d"],
  },
  "tui.editor.deleteWordBackward": {
    defaultKeys: ["ctrl+w", "alt+backspace"],
  },
  "tui.editor.deleteWordForward": {
    defaultKeys: ["alt+d", "alt+delete"],
  },
  "tui.editor.deleteToLineStart": { defaultKeys: "ctrl+u" },
  "tui.editor.deleteToLineEnd": { defaultKeys: "ctrl+k" },
  "tui.editor.yank": { defaultKeys: "ctrl+y" },
  "tui.editor.yankPop": { defaultKeys: "alt+y" },
  "tui.editor.undo": {
    defaultKeys: "ctrl+-",
    platformKeys: { win32: "ctrl+z", wsl: "alt+z" },
  },
  "tui.input.newLine": { defaultKeys: ["shift+enter", "ctrl+j"] },
  "tui.input.submit": { defaultKeys: "enter" },
  "tui.input.tab": { defaultKeys: "tab" },
  "tui.input.copy": { defaultKeys: "ctrl+c" },
  "tui.select.up": { defaultKeys: "up" },
  "tui.select.down": { defaultKeys: "down" },
  "tui.select.pageUp": { defaultKeys: "pageUp" },
  "tui.select.pageDown": { defaultKeys: "pageDown" },
  "tui.select.confirm": { defaultKeys: "enter" },
  "tui.select.cancel": { defaultKeys: ["escape", "ctrl+c"] },
  "tui.altScreen.pageUp": { defaultKeys: "pageUp" },
  "tui.altScreen.pageDown": {
    defaultKeys: "pageDown",
  },
  "tui.altScreen.halfPageUp": { defaultKeys: [] },
  "tui.altScreen.halfPageDown": {
    defaultKeys: [],
  },
  "tui.altScreen.lineUp": { defaultKeys: [] },
  "tui.altScreen.lineDown": { defaultKeys: [] },
  "tui.altScreen.previousPrompt": {
    defaultKeys: ["ctrl+shift+up", "ctrl+up"],
  },
  "tui.altScreen.nextPrompt": {
    defaultKeys: ["ctrl+shift+down", "ctrl+down"],
  },
  "tui.altScreen.search": {
    defaultKeys: "ctrl+shift+f",
  },
  "tui.altScreen.searchNext": {
    defaultKeys: ["enter", "ctrl+g"],
  },
  "tui.altScreen.searchPrevious": {
    defaultKeys: ["shift+enter", "ctrl+shift+g"],
  },
  "tui.altScreen.searchClose": { defaultKeys: "escape" },
  "tui.altScreen.top": { defaultKeys: "home" },
  "tui.altScreen.bottom": { defaultKeys: "end" },
} as const satisfies KeybindingDefinitions;

type TuiBindings = { [K in keyof typeof TUI_KEYBINDINGS]: true };
/** 全部动作名。应用通过声明合并把自己的动作加进来。 */
export interface Keybindings extends TuiBindings {}
export type Keybinding = keyof Keybindings;

const list = (keys: KeyId | readonly KeyId[] | undefined): KeyId[] =>
  keys === undefined ? [] : [...new Set(typeof keys === "string" ? [keys] : keys)];

/** 一个动作在这个平台上的缺省键。 */
const defaultKeysOf = (definition: KeybindingDefinition, platform: KeyPlatform): KeyId[] =>
  list(definition.platformKeys?.[platform] ?? definition.defaultKeys);

export class KeybindingsManager {
  private readonly keys = new Map<string, KeyId[]>();

  constructor(
    readonly definitions: KeybindingDefinitions,
    private userBindings: KeybindingsConfig = {},
    readonly platform: KeyPlatform = defaultKeyPlatform(),
  ) {
    this.rebuild();
  }

  /** 用户写了的动作整项替换缺省键;写成空数组就是停用。 */
  private rebuild(): void {
    this.keys.clear();
    for (const [id, definition] of Object.entries(this.definitions)) {
      const user = this.userBindings[id];
      this.keys.set(id, list(user === undefined ? defaultKeysOf(definition, this.platform) : user));
    }
  }

  matches(data: string, keybinding: Keybinding): boolean {
    return (this.keys.get(keybinding) ?? []).some((key) => matchesKey(data, key));
  }
  /** 用户在配置里写过这个动作的键。 */
  isCustomized(keybinding: Keybinding): boolean {
    return this.userBindings[keybinding] !== undefined;
  }
  getKeys(keybinding: Keybinding): KeyId[] {
    return [...(this.keys.get(keybinding) ?? [])];
  }
}

let current: KeybindingsManager | undefined;
export function setKeybindings(manager: KeybindingsManager): void {
  current = manager;
}
export function getKeybindings(): KeybindingsManager {
  current ??= new KeybindingsManager(TUI_KEYBINDINGS);
  return current;
}
