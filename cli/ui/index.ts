// 界面底座的唯一入口。仓库里只有这个文件直接引用 pi-tui;其余代码都从这里导入。
// 下面列出的就是 Clarook 对底座的全部要求:换掉某一项时,只改这里的来源,调用处不动。
// 分块重写的顺序见 docs/architecture.html#tui-rewrite-plan-20261121。
import type { AppBindings } from "../keybindings.js";

declare module "@earendil-works/pi-tui" {
  interface Keybindings extends AppBindings {}
}

// 按重写的分块,这些符号属于:
// 第 1 块 文本度量:显示宽度、按列切分、清理控制序列、截断、折行。已全部换成自己的,见 text.ts。
// 第 2、4 块 渲染与终端:差量输出、主屏与备用屏、叠层、终端能力。
// 第 3 块 按键:解析、匹配与可改绑的动作表。
// 第 5 块 基础组件:文字、容器、间隔、滚动、单行输入。
// 第 6 块 Markdown。 第 7 块 多行编辑器、补全与模糊匹配。 第 8 块 图片协议。
export {
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  type Component,
  Container,
  CURSOR_MARKER,
  Editor,
  type EditorComponent,
  type EditorTheme,
  fuzzyFilter,
  fuzzyMatch,
  getCapabilities,
  Image,
  Input,
  isViewportTUI,
  Key,
  type Keybinding,
  type KeybindingDefinitions,
  type KeybindingsConfig,
  KeybindingsManager,
  type KeyId,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  type OverlayHandle,
  type OverlayOptions,
  ProcessTerminal,
  parseOsc11BackgroundColor,
  ScrollView,
  type SelectListTheme,
  type SlashCommand,
  Spacer,
  setCapabilityOverrides,
  setKeybindings,
  type Terminal,
  Text,
  type TUI,
  TUI_KEYBINDINGS,
  TuiAltScreen,
  TuiMainScreen,
  VStack,
} from "@earendil-works/pi-tui";
export {
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./text.js";
