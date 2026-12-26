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
  description?: string;
}
export type KeybindingDefinitions = Record<string, KeybindingDefinition>;
export type KeybindingsConfig = Record<string, KeyId | KeyId[] | undefined>;

export const TUI_KEYBINDINGS = {
  "tui.editor.cursorUp": { defaultKeys: "up", description: "Move cursor up" },
  "tui.editor.cursorDown": { defaultKeys: "down", description: "Move cursor down" },
  "tui.editor.historyPrevious": {
    defaultKeys: [],
    description: "Select previous prompt history entry",
  },
  "tui.editor.historyNext": { defaultKeys: [], description: "Select next prompt history entry" },
  "tui.editor.cursorLeft": { defaultKeys: ["left", "ctrl+b"], description: "Move cursor left" },
  "tui.editor.cursorRight": { defaultKeys: ["right", "ctrl+f"], description: "Move cursor right" },
  "tui.editor.cursorWordLeft": {
    defaultKeys: ["alt+left", "ctrl+left", "alt+b"],
    description: "Move cursor word left",
  },
  "tui.editor.cursorWordRight": {
    defaultKeys: ["alt+right", "ctrl+right", "alt+f"],
    description: "Move cursor word right",
  },
  "tui.editor.cursorLineStart": {
    defaultKeys: ["home", "ctrl+home", "ctrl+a"],
    description: "Move to line start",
  },
  "tui.editor.cursorLineEnd": {
    defaultKeys: ["end", "ctrl+end", "ctrl+e"],
    description: "Move to line end",
  },
  "tui.editor.jumpForward": { defaultKeys: "ctrl+]", description: "Jump forward to character" },
  "tui.editor.jumpBackward": {
    defaultKeys: "ctrl+alt+]",
    description: "Jump backward to character",
  },
  "tui.editor.pageUp": { defaultKeys: ["pageUp", "ctrl+pageUp"], description: "Page up" },
  "tui.editor.pageDown": { defaultKeys: ["pageDown", "ctrl+pageDown"], description: "Page down" },
  "tui.editor.deleteCharBackward": {
    defaultKeys: "backspace",
    description: "Delete character backward",
  },
  "tui.editor.deleteCharForward": {
    defaultKeys: ["delete", "ctrl+d"],
    description: "Delete character forward",
  },
  "tui.editor.deleteWordBackward": {
    defaultKeys: ["ctrl+w", "alt+backspace"],
    description: "Delete word backward",
  },
  "tui.editor.deleteWordForward": {
    defaultKeys: ["alt+d", "alt+delete"],
    description: "Delete word forward",
  },
  "tui.editor.deleteToLineStart": { defaultKeys: "ctrl+u", description: "Delete to line start" },
  "tui.editor.deleteToLineEnd": { defaultKeys: "ctrl+k", description: "Delete to line end" },
  "tui.editor.yank": { defaultKeys: "ctrl+y", description: "Yank" },
  "tui.editor.yankPop": { defaultKeys: "alt+y", description: "Yank pop" },
  "tui.editor.undo": {
    defaultKeys: "ctrl+-",
    platformKeys: { win32: "ctrl+z", wsl: "alt+z" },
    description: "Undo",
  },
  "tui.input.newLine": { defaultKeys: ["shift+enter", "ctrl+j"], description: "Insert newline" },
  "tui.input.submit": { defaultKeys: "enter", description: "Submit input" },
  "tui.input.tab": { defaultKeys: "tab", description: "Tab / autocomplete" },
  "tui.input.copy": { defaultKeys: "ctrl+c", description: "Copy selection" },
  "tui.select.up": { defaultKeys: "up", description: "Move selection up" },
  "tui.select.down": { defaultKeys: "down", description: "Move selection down" },
  "tui.select.pageUp": { defaultKeys: "pageUp", description: "Selection page up" },
  "tui.select.pageDown": { defaultKeys: "pageDown", description: "Selection page down" },
  "tui.select.confirm": { defaultKeys: "enter", description: "Confirm selection" },
  "tui.select.cancel": { defaultKeys: ["escape", "ctrl+c"], description: "Cancel selection" },
  "tui.altScreen.pageUp": { defaultKeys: "pageUp", description: "Scroll viewport up one page" },
  "tui.altScreen.pageDown": {
    defaultKeys: "pageDown",
    description: "Scroll viewport down one page",
  },
  "tui.altScreen.halfPageUp": { defaultKeys: [], description: "Scroll viewport up half a page" },
  "tui.altScreen.halfPageDown": {
    defaultKeys: [],
    description: "Scroll viewport down half a page",
  },
  "tui.altScreen.lineUp": { defaultKeys: [], description: "Scroll viewport up one line" },
  "tui.altScreen.lineDown": { defaultKeys: [], description: "Scroll viewport down one line" },
  "tui.altScreen.previousPrompt": {
    defaultKeys: ["ctrl+shift+up", "ctrl+up"],
    description: "Jump to previous semantic prompt",
  },
  "tui.altScreen.nextPrompt": {
    defaultKeys: ["ctrl+shift+down", "ctrl+down"],
    description: "Jump to next semantic prompt",
  },
  "tui.altScreen.search": {
    defaultKeys: "ctrl+shift+f",
    description: "Search the primary scroll view",
  },
  "tui.altScreen.searchNext": {
    defaultKeys: ["enter", "ctrl+g"],
    description: "Select the next search match",
  },
  "tui.altScreen.searchPrevious": {
    defaultKeys: ["shift+enter", "ctrl+shift+g"],
    description: "Select the previous search match",
  },
  "tui.altScreen.searchClose": { defaultKeys: "escape", description: "Close transcript search" },
  "tui.altScreen.top": { defaultKeys: "home", description: "Scroll viewport to top" },
  "tui.altScreen.bottom": { defaultKeys: "end", description: "Scroll viewport to bottom" },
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
