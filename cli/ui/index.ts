// 界面底座的入口:应用代码只从这里导入,不直接引用底座里的各个文件。
// 底座是自己的实现,由来与分块见 docs/architecture.html#tui-rewrite-plan-20261121。
import type { AppBindings } from "../keybindings.js";
import { TuiAltScreen } from "./fullscreen.js";
import type { TUI } from "./tui.js";

declare module "./keybindings.js" {
  interface Keybindings extends AppBindings {}
}

/** 这个渲染器是不是全屏模式(自己管滚动、可以设布局根)。 */
export const isViewportTUI = (tui: TUI): tui is TuiAltScreen => tui instanceof TuiAltScreen;

export {
  type AutocompleteItem,
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  type SlashCommand,
} from "./autocomplete.js";
export {
  getCapabilities,
  hyperlink,
  IMAGE_MARK,
  parseOsc11BackgroundColor,
  setCapabilityOverrides,
} from "./capabilities.js";
export { type Component, Container, CURSOR_MARKER, Spacer, Text } from "./component.js";
export { Editor, type EditorComponent, type EditorTheme } from "./editor.js";
export { TuiAltScreen } from "./fullscreen.js";
export { fuzzyFilter, fuzzyMatch } from "./fuzzy.js";
export { expandImageSlots, Image, imageSlot, sliceImageLines } from "./image.js";
export { TuiMainScreen } from "./inline.js";
export { Input } from "./input.js";
export {
  defaultKeyPlatform,
  type Keybinding,
  type KeybindingDefinitions,
  type KeybindingsConfig,
  KeybindingsManager,
  type KeyPlatform,
  keyPlatform,
  setKeybindings,
  TUI_KEYBINDINGS,
} from "./keybindings.js";
export { isKeyRelease, Key, type KeyId, matchesKey } from "./keys.js";
export { clickChildren, ScrollView, VStack } from "./layout.js";
export { Markdown, type MarkdownTheme, openableLink } from "./markdown.js";
export type { SelectListTheme } from "./select-list.js";
export { ProcessTerminal, RESTORE_SCREEN, type Terminal } from "./terminal.js";
export {
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleFormatChars,
  visibleWidth,
  wrapTextWithAnsi,
} from "./text.js";
export type { OverlayHandle, OverlayOptions, TUI } from "./tui.js";
