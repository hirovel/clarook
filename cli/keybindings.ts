// 应用按键的动作表。监听、扩展保留键和界面提示都从这里读;编辑器内的 tui.* 动作在 cli/ui/keybindings.ts,共用同一份配置。
import {
  defaultKeyPlatform,
  type Keybinding,
  type KeybindingDefinitions,
  type KeybindingsConfig,
  KeybindingsManager,
  type KeyId,
  type KeyPlatform,
  setKeybindings,
  TUI_KEYBINDINGS,
} from "./ui/index.js";

/**
 * 动作生效的范围,只用于判断两个动作能不能共用一个键。
 * always:任何界面打开时都先被应用拦下;main(缺省):只在主屏;overlay:检视器与各对话框共用;
 * 其余是单个界面。同范围互斥,always 与全部互斥,overlay 与 main 以外的全部互斥。
 */
type Scope =
  | "always"
  | "main"
  | "overlay"
  | "inspector"
  | "tasks"
  | "session"
  | "settings"
  | "diff";
type AppDefinition = KeybindingDefinitions[string] & { description: string; scope?: Scope };

export const APP_KEYBINDINGS = {
  "app.interrupt": {
    defaultKeys: "escape",
    description: "Interrupt the run, release the selection or return to live output",
  },
  "app.quit": {
    defaultKeys: "ctrl+c",
    description: "Clear the draft; with an empty draft, confirm exit",
    scope: "always",
  },
  "app.save": {
    defaultKeys: "ctrl+s",
    description: "Retry saving session records; save an unverified key in the login dialog",
    scope: "always",
  },
  "app.palette": {
    defaultKeys: "ctrl+p",
    description: "Search commands, models, skills and templates",
    scope: "always",
  },
  "app.editor.external": {
    defaultKeys: "ctrl+g",
    description: "Edit the draft in an external editor",
  },
  "app.suspend": {
    defaultKeys: "ctrl+z",
    // Windows 没有作业控制;Ctrl+Z 在那里是撤销。
    platformKeys: { win32: [] },
    description: "Suspend Clarook to the shell; resume with fg",
    scope: "always",
  },
  "app.clipboard.pasteImage": {
    defaultKeys: ["ctrl+v", "alt+v"],
    description: "Paste an image or text from the clipboard",
  },
  "app.history.search": {
    // Ctrl+R 是检视器;Alt+R 在会话列表里是改名,那是另一个界面。
    defaultKeys: "alt+r",
    description: "Search what you sent in this folder before",
  },
  "app.images": { defaultKeys: "alt+i", description: "Inspect or remove draft images" },
  "app.inspector": {
    defaultKeys: "ctrl+r",
    description: "Open or close the request inspector",
    scope: "always",
  },
  "app.context": {
    // Ctrl+E 是编辑器的行尾键,编辑键优先(与 Ctrl+K 同一规则);Alt+E 在 pi 与常见终端里都没有用途。
    defaultKeys: "alt+e",
    description: "Open or close the context workbench",
    scope: "always",
  },
  "app.model.select": { defaultKeys: "ctrl+l", description: "Choose the model" },
  // 缺省不占键:只用一两个模型的人用不到,键位留给他们自己。
  "app.model.cycleForward": {
    defaultKeys: [],
    description: "Switch to the next model in modelCycle",
  },
  "app.model.cycleBackward": {
    defaultKeys: [],
    description: "Switch to the previous model in modelCycle",
  },
  "app.thinking.cycle": {
    // pi 用 Shift+Tab;这里 Shift+Tab 已是 shell 草稿的范围切换,同在主屏,所以换 Alt+T。
    defaultKeys: "alt+t",
    description: "Cycle the effort level",
  },
  "app.message.copy": {
    defaultKeys: "ctrl+x",
    description: "Copy the last reply to the clipboard",
  },
  "app.message.dequeue": {
    defaultKeys: "alt+up",
    platformKeys: { win32: "alt+q", wsl: "alt+q" },
    description: "Bring queued and paused messages back into the editor",
  },
  "app.tools.expand": {
    defaultKeys: "ctrl+o",
    description: "Fold or unfold tool results; cycle sub-agent views",
  },
  "app.thinking.toggle": { defaultKeys: "ctrl+t", description: "Expand or collapse thinking" },
  "app.message.followUp": {
    defaultKeys: "alt+enter",
    // Windows Terminal 把 Alt+Enter 留给全屏。
    platformKeys: { win32: "ctrl+q", wsl: "ctrl+q" },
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
  // 以下动作只在各自的界面拿到焦点时生效,所以能和主屏动作共用一个键。
  "app.list.first": {
    defaultKeys: "home",
    description: "Lists and readers: jump to the first row or the top",
    scope: "overlay",
  },
  "app.list.last": {
    defaultKeys: "end",
    description: "Lists and readers: jump to the last row or the bottom",
    scope: "overlay",
  },
  "app.list.remove": {
    defaultKeys: "delete",
    description: "Lists: remove the selected draft image or custom skill source",
    scope: "overlay",
  },
  "app.view.previous": {
    defaultKeys: "left",
    description: "Previous section, sub-agent session or action button",
    scope: "overlay",
  },
  "app.view.next": {
    defaultKeys: "right",
    description: "Next section, sub-agent session or action button",
    scope: "overlay",
  },
  "app.view.cycle": {
    defaultKeys: "tab",
    description: "Next inspector view, settings scope or text editor control",
    scope: "overlay",
  },
  "app.view.cycleBack": {
    defaultKeys: "shift+tab",
    description: "Previous text editor control",
    scope: "overlay",
  },
  "app.inspector.previousItem": {
    defaultKeys: "[",
    description: "Inspector details: previous request, event, message or compaction",
    scope: "inspector",
  },
  "app.inspector.nextItem": {
    defaultKeys: "]",
    description: "Inspector details: next request, event, message or compaction",
    scope: "inspector",
  },
  "app.inspector.previousRequest": {
    defaultKeys: "ctrl+up",
    description: "Inspector events: jump to the previous request event",
    scope: "inspector",
  },
  "app.inspector.nextRequest": {
    defaultKeys: "ctrl+down",
    description: "Inspector events: jump to the next request event",
    scope: "inspector",
  },
  "app.inspector.timeline": {
    defaultKeys: "t",
    description: "Inspector requests: show the selected request on its turn's timeline",
    scope: "inspector",
  },
  "app.inspector.zoomIn": {
    // "=" 是 "+" 不按 Shift 的那个键。
    defaultKeys: ["+", "="],
    description: "Inspector timeline: zoom in on the selected row",
    scope: "inspector",
  },
  "app.inspector.zoomOut": {
    defaultKeys: "-",
    description: "Inspector timeline: zoom out",
    scope: "inspector",
  },
  "app.inspector.edit": {
    defaultKeys: "e",
    description: "Context workbench: edit the selected message or section text",
    scope: "inspector",
  },
  "app.inspector.addSection": {
    defaultKeys: "a",
    description: "Context workbench: add or edit the custom system section",
    scope: "inspector",
  },
  "app.tasks.log": {
    defaultKeys: "l",
    description: "Tasks: show the log, or switch between log and result",
    scope: "tasks",
  },
  "app.tasks.stop": {
    defaultKeys: "x",
    description: "Tasks: stop the selected task or background process",
    scope: "tasks",
  },
  "app.tasks.stopAll": {
    defaultKeys: "shift+s",
    description: "Tasks: stop all tasks in this session",
    scope: "tasks",
  },
  "app.session.delete": {
    defaultKeys: "ctrl+d",
    description: "Session picker: delete the selected session",
    scope: "session",
  },
  "app.session.toggleNamedFilter": {
    defaultKeys: "ctrl+n",
    description: "Session picker: show only named sessions",
    scope: "session",
  },
  "app.session.toggleCwdFilter": {
    defaultKeys: "ctrl+w",
    description: "Session picker: show only sessions of the current folder",
    scope: "session",
  },
  "app.session.toggleSort": {
    defaultKeys: "ctrl+o",
    description: "Session picker: cycle the sort order",
    scope: "session",
  },
  "app.session.rename": {
    // pi 用 Ctrl+R;这里 Ctrl+R 是任何界面都生效的检视器。
    defaultKeys: "alt+r",
    description: "Session picker: rename the selected session",
    scope: "session",
  },
  "app.session.setup": {
    defaultKeys: "alt+s",
    description: "Session picker: choose which settings the selected session resumes with",
    scope: "session",
  },
  "app.diff.previousTurn": {
    defaultKeys: "[",
    description: "Changes: show the previous turn that changed files",
    scope: "diff",
  },
  "app.diff.nextTurn": {
    defaultKeys: "]",
    description: "Changes: show the next turn that changed files; after the last, all turns",
    scope: "diff",
  },
  "app.diff.allTurns": {
    defaultKeys: "a",
    description: "Changes: show all turns together",
    scope: "diff",
  },
  "app.diff.nextFile": {
    defaultKeys: "n",
    description: "Changes: jump to the next file",
    scope: "diff",
  },
  "app.diff.previousFile": {
    defaultKeys: "p",
    description: "Changes: jump to the previous file",
    scope: "diff",
  },
  "app.diff.comment": {
    defaultKeys: "c",
    description: "Changes: comment on the selected line or lines",
    scope: "diff",
  },
  "app.diff.range": {
    defaultKeys: "v",
    description: "Changes: start or stop selecting several lines",
    scope: "diff",
  },
  "app.diff.removeComment": {
    defaultKeys: "x",
    description: "Changes: delete the selected comment, or the last one on the selected line",
    scope: "diff",
  },
  "app.diff.insertComments": {
    defaultKeys: "s",
    description: "Changes: put all comments in the input, after your draft",
    scope: "diff",
  },
  "app.settings.search": {
    defaultKeys: "/",
    description: "Settings: search settings",
    scope: "settings",
  },
} as const satisfies Record<string, AppDefinition>;

/** 编辑器、列表与对话滚动的动作说明,/help keys 列出。写成完整的表:新增动作不写说明编译不过。 */
const TUI_DESCRIPTIONS: Record<keyof typeof TUI_KEYBINDINGS, string> = {
  "tui.editor.cursorUp": "Cursor up; on the first line, the previous input",
  "tui.editor.cursorDown": "Cursor down; on the last line, the next input",
  "tui.editor.historyPrevious": "Previous input from any line",
  "tui.editor.historyNext": "Next input from any line",
  "tui.editor.cursorLeft": "Cursor left",
  "tui.editor.cursorRight": "Cursor right",
  "tui.editor.cursorWordLeft": "One word left",
  "tui.editor.cursorWordRight": "One word right",
  "tui.editor.cursorLineStart": "Start of the line",
  "tui.editor.cursorLineEnd": "End of the line",
  "tui.editor.jumpForward": "Jump forward to the next character you type",
  "tui.editor.jumpBackward": "Jump back to the next character you type",
  "tui.editor.pageUp": "One page up in a long draft",
  "tui.editor.pageDown": "One page down in a long draft",
  "tui.editor.deleteCharBackward": "Delete the character before the cursor",
  "tui.editor.deleteCharForward": "Delete the character after the cursor",
  "tui.editor.deleteWordBackward": "Delete the word before the cursor",
  "tui.editor.deleteWordForward": "Delete the word after the cursor",
  "tui.editor.deleteToLineStart": "Delete to the start of the line",
  "tui.editor.deleteToLineEnd": "Delete to the end of the line",
  "tui.editor.yank": "Insert the text deleted last",
  "tui.editor.yankPop": "Replace it with the text deleted before that",
  "tui.editor.undo": "Undo",
  "tui.input.newLine": "New line",
  "tui.input.submit": "Send the draft",
  "tui.input.tab": "Complete a command or path",
  "tui.input.copy": "Copy the selected text",
  "tui.select.up": "Previous row",
  "tui.select.down": "Next row",
  "tui.select.pageUp": "One page up",
  "tui.select.pageDown": "One page down",
  "tui.select.confirm": "Choose the row",
  "tui.select.cancel": "Close or go back",
  "tui.altScreen.pageUp": "One page up",
  "tui.altScreen.pageDown": "One page down",
  "tui.altScreen.halfPageUp": "Half a page up",
  "tui.altScreen.halfPageDown": "Half a page down",
  "tui.altScreen.lineUp": "One line up",
  "tui.altScreen.lineDown": "One line down",
  "tui.altScreen.previousPrompt": "Previous message or request",
  "tui.altScreen.nextPrompt": "Next message or request",
  "tui.altScreen.search": "Find in the conversation",
  "tui.altScreen.searchNext": "Find: next match",
  "tui.altScreen.searchPrevious": "Find: previous match",
  "tui.altScreen.searchClose": "Find: close",
  "tui.altScreen.top": "Top, when the input is empty",
  "tui.altScreen.bottom": "Bottom, when the input is empty",
};

export type AppAction = keyof typeof APP_KEYBINDINGS;
export type AppBindings = { [A in AppAction]: true };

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

/** 校验配置并生成管理器。出错即抛,不带着半份绑定进入界面。platform 决定缺省键。 */
export function resolveKeybindings(
  config: unknown = {},
  platform: KeyPlatform = defaultKeyPlatform(),
): KeybindingsManager {
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("keybindings must be an object mapping action ids to keys");
  const user: KeybindingsConfig = {};
  for (const [id, value] of Object.entries(config)) {
    if (!(id in DEFINITIONS))
      throw new Error(`Unknown keybinding action ${id}; /help keys lists every action`);
    const keys = Array.isArray(value) ? value : [value];
    for (const key of keys)
      if (typeof key !== "string" || !validKey(key))
        throw new Error(
          `Invalid key ${JSON.stringify(key)} for ${id}; write keys like ctrl+shift+x`,
        );
    user[id] = keys as KeyId[];
  }
  const manager = new KeybindingsManager(DEFINITIONS, user, platform);
  const owners = new Map<string, AppAction[]>();
  for (const id of Object.keys(APP_KEYBINDINGS) as AppAction[]) {
    const keys = manager.getKeys(id);
    if (!keys.length && REQUIRED.includes(id)) throw new Error(`${id} needs at least one key`);
    for (const key of keys) {
      const sharing = owners.get(key.toLowerCase()) ?? [];
      const owner = sharing.find((other) => overlaps(scopeOf(other), scopeOf(id)));
      if (owner) throw new Error(`Key ${key} is bound to both ${owner} and ${id}`);
      owners.set(key.toLowerCase(), [...sharing, id]);
    }
  }
  return manager;
}

const scopeOf = (id: AppAction): Scope =>
  (APP_KEYBINDINGS as Record<AppAction, AppDefinition>)[id].scope ?? "main";
/** 两个范围会不会同时收到按键。 */
const overlaps = (a: Scope, b: Scope): boolean =>
  a === b ||
  a === "always" ||
  b === "always" ||
  (a === "overlay" && b !== "main") ||
  (b === "overlay" && a !== "main");

let active = resolveKeybindings();
setKeybindings(active);

export function applyKeybindings(manager: KeybindingsManager): void {
  active = manager;
  setKeybindings(manager);
}

export const pressed = (data: string, action: Keybinding): boolean => active.matches(data, action);

/** 列表光标的一步:上下一行、翻页一页、首末到头(±Infinity);不是这几个键返回 undefined。 */
export function listStep(data: string, page: number): number | undefined {
  if (pressed(data, "tui.select.up")) return -1;
  if (pressed(data, "tui.select.down")) return 1;
  if (pressed(data, "tui.select.pageUp")) return -page;
  if (pressed(data, "tui.select.pageDown")) return page;
  if (pressed(data, "app.list.first")) return Number.NEGATIVE_INFINITY;
  if (pressed(data, "app.list.last")) return Number.POSITIVE_INFINITY;
  return undefined;
}

/** 光标走一步后夹在 0 到 n-1 之间。 */
export const stepIndex = (index: number, step: number, n: number): number =>
  Math.min(Math.max(0, n - 1), Math.max(0, index + step));
export const actionKeys = (action: Keybinding): KeyId[] => active.getKeys(action);

const NAMES: Record<string, string> = {
  escape: "Esc",
  esc: "Esc",
  return: "Enter",
  delete: "Del",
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
  // 单个字符的键写成按下时打出的字符:l 是 l,shift+s 是 S。
  if (base.length === 1 && !modifiers.length) return base;
  if (/^[a-z]$/i.test(base) && modifiers.join() === "shift") return base.toUpperCase();
  return [...modifiers, base].map(word).join("+");
};

/** 动作的第一个键,写成界面上的样子;停用时是 unbound。 */
export function keyLabel(action: Keybinding, index = 0): string {
  const key = active.getKeys(action)[index];
  return key ? labelOf(key) : "unbound";
}

/** 动作的全部键,用在两个键都要写出来的提示里。 */
export const keyLabels = (action: Keybinding): string =>
  active.getKeys(action).map(labelOf).join(" / ") || "unbound";

const ARROW = /^[↑↓←→]$/;
/** 成对动作共用修饰键时只写一次:Shift+PgUp/PgDn。空分隔只用于两个箭头(↑↓),其他键退回斜线。 */
export function pairLabel(first: Keybinding, second: Keybinding, separator = "/"): string {
  return joinPair(keyLabel(first), keyLabel(second), separator);
}

/** 两个已写好的键名按 pairLabel 的规则合成一个;调用方要挑每个动作的第几个键时用。 */
export function joinPair(a: string, b: string, separator = "/"): string {
  const prefix = a.slice(0, a.lastIndexOf("+") + 1);
  const rest = prefix && b.startsWith(prefix) ? b.slice(prefix.length) : b;
  const tight = ARROW.test(a.slice(prefix.length)) && ARROW.test(rest);
  return `${a}${separator || (tight ? "" : "/")}${rest}`;
}

/** 列表、阅读视图和对话框共用键的提示写法;每次读取当前绑定。 */
export const K = {
  get esc() {
    return keyLabel("tui.select.cancel");
  },
  get enter() {
    return keyLabel("tui.select.confirm");
  },
  get submit() {
    return keyLabel("tui.input.submit");
  },
  get move() {
    return pairLabel("tui.select.up", "tui.select.down", "");
  },
  get page() {
    return pairLabel("tui.select.pageUp", "tui.select.pageDown");
  },
  get sides() {
    return pairLabel("app.view.previous", "app.view.next", "");
  },
  get tab() {
    return keyLabel("app.view.cycle");
  },
};

const FIXED_NAVIGATION: readonly KeyId[] = [
  "enter",
  "shift+enter",
  "ctrl+up",
  "ctrl+down",
  "ctrl+n",
  "ctrl+shift+f",
];

/** 扩展快捷键不能占用的键:主屏上生效的应用动作,加上编辑器与列表里固定的导航键。 */
export function extensionKeys() {
  const keys = (...actions: AppAction[]) => actions.flatMap((action) => active.getKeys(action));
  return {
    quit: [...keys("app.quit"), "ctrl+d" as KeyId],
    save: keys("app.save"),
    palette: keys("app.palette"),
    externalEditor: keys("app.editor.external"),
    inspect: keys("app.inspector", "app.context"),
    tools: keys("app.tools.expand"),
    thinking: keys("app.thinking.toggle", "app.thinking.cycle"),
    model: keys("app.model.select"),
    copy: keys("app.message.copy"),
    paste: keys("app.clipboard.pasteImage", "app.images"),
    navigate: [
      ...keys(
        "app.interrupt",
        "app.message.followUp",
        "app.message.dequeue",
        "app.request.previous",
        "app.request.next",
        "app.shell.scope",
        "app.history.search",
      ),
      ...FIXED_NAVIGATION,
    ],
  } satisfies Record<string, readonly KeyId[]>;
}

type BindingRow = { keys: string; description: string; id: string };
/** /help keys 的各组:每个动作与它当前的键。编辑键在前,每天都用。 */
export function bindingGroups(): { heading: string; rows: BindingRow[] }[] {
  const row = (id: Keybinding, description: string): BindingRow => ({
    id,
    keys: active.getKeys(id).map(labelOf).join(", ") || "unbound",
    description,
  });
  const tui = (prefix: string) =>
    (Object.keys(TUI_DESCRIPTIONS) as (keyof typeof TUI_DESCRIPTIONS)[])
      .filter((id) => id.startsWith(prefix))
      .map((id) => row(id, TUI_DESCRIPTIONS[id]));
  return [
    { heading: "Input", rows: [...tui("tui.input."), ...tui("tui.editor.")] },
    { heading: "Conversation in fullscreen", rows: tui("tui.altScreen.") },
    {
      heading: "Application",
      rows: (Object.keys(APP_KEYBINDINGS) as AppAction[]).map((id) =>
        row(id, APP_KEYBINDINGS[id].description),
      ),
    },
    { heading: "Lists", rows: tui("tui.select.") },
  ];
}
