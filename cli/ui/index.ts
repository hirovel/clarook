// 界面底座的唯一入口。仓库里只有这个文件直接引用 pi-tui;其余代码都从这里导入。
// 下面列出的就是 Clarook 对底座的全部要求:换掉某一项时,只改这里的来源,调用处不动。
// 分块重写的顺序见 docs/architecture.html#tui-rewrite-plan-20261121。
import {
  KeybindingsManager as LibraryKeybindingsManager,
  setCapabilityOverrides as setLibraryCapabilityOverrides,
  setKeybindings as setLibraryKeybindings,
  setKittyProtocolActive as setLibraryKittyProtocolActive,
} from "@earendil-works/pi-tui";
import type { AppBindings } from "../keybindings.js";
import {
  setCapabilityOverrides as setOwnCapabilityOverrides,
  type TerminalCapabilities,
} from "./capabilities.js";
import { type KeybindingsManager, setKeybindings as setOwnKeybindings } from "./keybindings.js";
import { onKittyProtocolChange } from "./keys.js";

declare module "./keybindings.js" {
  interface Keybindings extends AppBindings {}
}

// 迁移期间:库里还没换掉的组件读库自己的按键表和协议开关,两边一起设。全部换完后删掉这一段。
onKittyProtocolChange(setLibraryKittyProtocolActive);
export function setCapabilityOverrides(overrides: Partial<TerminalCapabilities>): void {
  setOwnCapabilityOverrides(overrides);
  setLibraryCapabilityOverrides(overrides);
}
export function setKeybindings(manager: KeybindingsManager): void {
  setOwnKeybindings(manager);
  setLibraryKeybindings(
    new LibraryKeybindingsManager(manager.definitions as never, manager.getUserBindings() as never),
  );
}

// 按重写的分块,这些符号属于:
// 第 1 块 文本度量:显示宽度、按列切分、清理控制序列、截断、折行。已全部换成自己的,见 text.ts。
// 第 2、4 块 渲染与终端:差量输出、主屏与备用屏、叠层、终端能力。
// 第 3 块 按键与终端:解析、匹配、可改绑的动作表、原始模式与输入切分。已换成自己的,见 keys.ts、keybindings.ts、terminal.ts。
// 第 5 块 基础组件:文字、容器、间隔、单行输入、模糊匹配已换成自己的;滚动与布局随渲染器一起换。
// 第 6 块 Markdown 与公式。已换成自己的,见 markdown.ts、latex.ts。
// 第 7 块 多行编辑器、选单与补全。已换成自己的,见 editor.ts、select-list.ts、autocomplete.ts。
// 第 8 块 图片协议。
export {
  Image,
  isViewportTUI,
  type OverlayHandle,
  type OverlayOptions,
  parseOsc11BackgroundColor,
  ScrollView,
  type TUI,
  TuiAltScreen,
  TuiMainScreen,
  VStack,
} from "@earendil-works/pi-tui";
export {
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  type SlashCommand,
} from "./autocomplete.js";
export { getCapabilities } from "./capabilities.js";
export { type Component, Container, CURSOR_MARKER, Spacer, Text } from "./component.js";
export { Editor, type EditorComponent, type EditorTheme } from "./editor.js";
export { fuzzyFilter, fuzzyMatch } from "./fuzzy.js";
export { Input } from "./input.js";
export {
  type Keybinding,
  type KeybindingDefinitions,
  type KeybindingsConfig,
  KeybindingsManager,
  TUI_KEYBINDINGS,
} from "./keybindings.js";
export { Key, type KeyId, matchesKey } from "./keys.js";
export { Markdown, type MarkdownTheme } from "./markdown.js";
export type { SelectListTheme } from "./select-list.js";
export { ProcessTerminal, type Terminal } from "./terminal.js";
export {
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./text.js";
