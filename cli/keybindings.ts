// 应用按键的动作表。监听、扩展保留键和界面提示都从这里读;编辑器内的 tui.* 动作来自 pi-tui,共用同一份配置。
import {
  type Keybinding,
  type KeybindingDefinitions,
  type KeybindingsConfig,
  KeybindingsManager,
  type KeyId,
  setKeybindings,
  TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";

export const APP_KEYBINDINGS = {
  "app.interrupt": {
    defaultKeys: "escape",
    description: "Interrupt the run, release the selection or return to live output",
  },
  "app.quit": { defaultKeys: "ctrl+c", description: "Confirm exit" },
  "app.save": { defaultKeys: "ctrl+s", description: "Retry saving session records" },
  "app.palette": {
    defaultKeys: "ctrl+k",
    description: "Search commands, models, skills and templates",
  },
  "app.editor.external": {
    defaultKeys: "ctrl+g",
    description: "Edit the draft in an external editor",
  },
  "app.clipboard.pasteImage": {
    defaultKeys: ["ctrl+v", "alt+v"],
    description: "Paste an image or text from the clipboard",
  },
  "app.images": { defaultKeys: "alt+i", description: "Inspect or remove draft images" },
  "app.inspector": { defaultKeys: "ctrl+r", description: "Open or close the request inspector" },
  "app.context": { defaultKeys: "ctrl+e", description: "Open or close the context workbench" },
  "app.tools.expand": {
    defaultKeys: "ctrl+o",
    description: "Fold or unfold tool results; cycle sub-agent views",
  },
  "app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Expand or collapse thinking" },
  "app.message.followUp": {
    defaultKeys: "alt+enter",
    description: "Queue a follow-up for after the current turn",
  },
  "app.request.previous": {
    defaultKeys: "shift+pageUp",
    description: "Select the previous request",
  },
  "app.request.next": { defaultKeys: "shift+pageDown", description: "Select the next request" },
  "app.shell.scope": {
    defaultKeys: "shift+tab",
    description: "Switch whether a shell command's output is sent to the model",
  },
} as const satisfies KeybindingDefinitions;

export type AppAction = keyof typeof APP_KEYBINDINGS;
type AppBindings = { [K in AppAction]: true };
declare module "@earendil-works/pi-tui" {
  interface Keybindings extends AppBindings {}
}

/** 两者都停用后,运行中的会话只能从外部杀掉。 */
const REQUIRED: readonly AppAction[] = ["app.quit", "app.interrupt"];
const DEFINITIONS: KeybindingDefinitions = { ...TUI_KEYBINDINGS, ...APP_KEYBINDINGS };
const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);
const NAMED = [
  ...["escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert"],
  ...["clear", "home", "end", "pageup", "pagedown", "up", "down", "left", "right"],
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
];
const BASES = new Set([
  ...NAMED,
  ..."abcdefghijklmnopqrstuvwxyz0123456789`-=[]\\;',./!@#$%^&*()_+|~{}:<>?",
]);

function validKey(key: string): boolean {
  // 基键可以是 "+" 本身,所以从右边取基键,剩下的才是修饰键。
  const base = key.endsWith("+") ? "+" : key.slice(key.lastIndexOf("+") + 1);
  const rest = key.slice(0, key.length - base.length);
  if (!BASES.has(base.toLowerCase())) return false;
  if (!rest) return true;
  if (!rest.endsWith("+")) return false;
  const modifiers = rest.slice(0, -1).split("+");
  return (
    modifiers.every((modifier) => MODIFIERS.has(modifier)) &&
    new Set(modifiers).size === modifiers.length
  );
}

/** 校验配置并生成管理器。出错即抛,不带着半份绑定进入界面。 */
export function resolveKeybindings(config: unknown = {}): KeybindingsManager {
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("keybindings must be an object mapping action ids to keys");
  const user: KeybindingsConfig = {};
  for (const [id, value] of Object.entries(config)) {
    if (!(id in DEFINITIONS))
      throw new Error(`Unknown keybinding action ${id}; /help keys lists the application actions`);
    const keys = Array.isArray(value) ? value : [value];
    for (const key of keys)
      if (typeof key !== "string" || !validKey(key))
        throw new Error(
          `Invalid key ${JSON.stringify(key)} for ${id}; write keys like ctrl+shift+x`,
        );
    user[id] = keys as KeyId[];
  }
  const manager = new KeybindingsManager(DEFINITIONS, user);
  const owners = new Map<string, string>();
  for (const id of Object.keys(APP_KEYBINDINGS) as AppAction[]) {
    const keys = manager.getKeys(id);
    if (!keys.length && REQUIRED.includes(id)) throw new Error(`${id} needs at least one key`);
    for (const key of keys) {
      const owner = owners.get(key.toLowerCase());
      if (owner) throw new Error(`Key ${key} is bound to both ${owner} and ${id}`);
      owners.set(key.toLowerCase(), id);
    }
  }
  return manager;
}

let active = resolveKeybindings();
setKeybindings(active);

export function applyKeybindings(manager: KeybindingsManager): void {
  active = manager;
  setKeybindings(manager);
}

export const pressed = (data: string, action: AppAction): boolean => active.matches(data, action);
export const actionKeys = (action: Keybinding): KeyId[] => active.getKeys(action);

const NAMES: Record<string, string> = {
  escape: "Esc",
  esc: "Esc",
  return: "Enter",
  pageup: "PgUp",
  pagedown: "PgDn",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
};
const word = (part: string) =>
  NAMES[part.toLowerCase()] ?? part.charAt(0).toUpperCase() + part.slice(1);
const labelOf = (key: string) => {
  const base = key.endsWith("+") ? "+" : key.slice(key.lastIndexOf("+") + 1);
  const modifiers = key
    .slice(0, key.length - base.length)
    .split("+")
    .filter(Boolean);
  return [...modifiers, base].map(word).join("+");
};

/** 动作的第一个键,写成界面上的样子;停用时是 unbound。 */
export function keyLabel(action: AppAction, index = 0): string {
  const key = active.getKeys(action)[index];
  return key ? labelOf(key) : "unbound";
}

/** 成对动作共用修饰键时只写一次:Shift+PgUp/PgDn。 */
export function pairLabel(first: AppAction, second: AppAction, separator = "/"): string {
  const a = keyLabel(first);
  const b = keyLabel(second);
  const prefix = a.slice(0, a.lastIndexOf("+") + 1);
  return `${a}${separator}${prefix && b.startsWith(prefix) ? b.slice(prefix.length) : b}`;
}

const FIXED_NAVIGATION: readonly KeyId[] = [
  "enter",
  "shift+enter",
  "ctrl+up",
  "ctrl+down",
  "ctrl+l",
  "ctrl+p",
  "ctrl+n",
  "ctrl+shift+f",
];

/** 扩展快捷键不能占用的键:全部应用动作,加上编辑器与列表里固定的导航键。 */
export function extensionKeys() {
  const keys = (...actions: AppAction[]) => actions.flatMap((action) => active.getKeys(action));
  return {
    quit: [...keys("app.quit"), "ctrl+d" as KeyId],
    save: keys("app.save"),
    palette: keys("app.palette"),
    externalEditor: keys("app.editor.external"),
    inspect: keys("app.inspector", "app.context"),
    tools: keys("app.tools.expand"),
    thinking: keys("app.thinking.toggle"),
    paste: keys("app.clipboard.pasteImage", "app.images"),
    navigate: [
      ...keys(
        "app.interrupt",
        "app.message.followUp",
        "app.request.previous",
        "app.request.next",
        "app.shell.scope",
      ),
      ...FIXED_NAVIGATION,
    ],
  } satisfies Record<string, readonly KeyId[]>;
}

/** /help 的按键段:每个应用动作与它当前的键。 */
export function appBindingRows(): { keys: string; description: string; id: AppAction }[] {
  return (Object.keys(APP_KEYBINDINGS) as AppAction[]).map((id) => ({
    id,
    keys: active.getKeys(id).map(labelOf).join(", ") || "unbound",
    description: APP_KEYBINDINGS[id].description,
  }));
}
