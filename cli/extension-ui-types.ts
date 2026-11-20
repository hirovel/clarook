import type {
  AutocompleteProvider,
  Component,
  EditorComponent,
  EditorTheme,
  KeyId,
  OverlayHandle,
  OverlayOptions,
  TUI,
} from "@earendil-works/pi-tui";
import type { AgentEvent } from "../src/events.js";
import type { c } from "./theme.js";

export type ExtensionComponent = Component & { dispose?(): void };
export type ExtensionView = {
  readonly tui: TUI;
  readonly theme: typeof c;
  readonly editorTheme: EditorTheme;
  readonly keybindings: Readonly<Record<string, readonly KeyId[]>>;
  requestRender(): void;
};
export type ViewFactory = (view: ExtensionView) => ExtensionComponent;
export type EditorFactory = (view: ExtensionView) => EditorComponent & { dispose?(): void };
export type FooterData = {
  cwd: string;
  model: string;
  statuses: ReadonlyMap<string, string>;
  events: readonly AgentEvent[];
};
export type FooterFactory = (view: ExtensionView, read: () => FooterData) => ExtensionComponent;
export type DialogOptions = { signal?: AbortSignal; timeout?: number };
export type TerminalInputHandler = (
  data: string,
) => { consume?: boolean; data?: string } | undefined;
export type MessageRenderContext = ExtensionView & {
  expanded: boolean;
  state: Record<string, unknown>;
  lastComponent: ExtensionComponent | undefined;
  invalidate(): void;
};
export type MessageRenderer = (
  message: Extract<AgentEvent, { type: "custom/message" }>,
  view: MessageRenderContext,
) => ExtensionComponent | undefined;
export type EntryRenderer = (
  entry: Extract<AgentEvent, { type: "ext/event" }>,
  view: MessageRenderContext,
) => ExtensionComponent | undefined;

export type ExtensionUI = {
  select(
    title: string,
    options: readonly string[],
    opts?: DialogOptions,
  ): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: DialogOptions): Promise<boolean>;
  input(title: string, placeholder?: string, opts?: DialogOptions): Promise<string | undefined>;
  notify(message: string, level?: "info" | "warning" | "error"): void;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  custom<T>(
    factory: (
      view: ExtensionView,
      done: (result: T) => void,
    ) => ExtensionComponent | Promise<ExtensionComponent>,
    options?: {
      overlay?: boolean;
      overlayOptions?: OverlayOptions;
      onHandle?: (handle: OverlayHandle) => void;
      signal?: AbortSignal;
    },
  ): Promise<T | undefined>;
  setWidget(
    key: string,
    content: readonly string[] | ViewFactory | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void;
  setStatus(key: string, text: string | undefined): void;
  setHeader(factory: ViewFactory | undefined): void;
  setFooter(factory: FooterFactory | undefined): void;
  setEditorComponent(factory: EditorFactory | undefined): void;
  getEditorComponent(): EditorFactory | undefined;
  setEditorText(text: string): void;
  getEditorText(): string;
  pasteToEditor(text: string): void;
  addAutocompleteProvider(factory: (current: AutocompleteProvider) => AutocompleteProvider): void;
  onTerminalInput(handler: TerminalInputHandler): () => void;
  setWorkingMessage(message?: string): void;
  setWorkingVisible(visible: boolean): void;
  setWorkingIndicator(options?: { frames?: readonly string[]; intervalMs?: number }): void;
  setHiddenThinkingLabel(label?: string): void;
  setTitle(title: string): void;
  getToolsExpanded(): boolean;
  setToolsExpanded(expanded: boolean): void;
};
const noop = () => {};
export const noUI: ExtensionUI = Object.freeze({
  select: async () => undefined,
  confirm: async () => false,
  input: async () => undefined,
  editor: async () => undefined,
  custom: async () => undefined,
  notify: noop,
  setWidget: noop,
  setStatus: noop,
  setHeader: noop,
  setFooter: noop,
  setEditorComponent: noop,
  getEditorComponent: () => undefined,
  setEditorText: noop,
  getEditorText: () => "",
  pasteToEditor: noop,
  addAutocompleteProvider: noop,
  onTerminalInput: () => noop,
  setWorkingMessage: noop,
  setWorkingVisible: noop,
  setWorkingIndicator: noop,
  setHiddenThinkingLabel: noop,
  setTitle: noop,
  getToolsExpanded: () => false,
  setToolsExpanded: noop,
});
