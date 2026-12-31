import { errorMessage } from "../src/providers/errors.js";
import { GuardedComponent, isExtensionComponent } from "./extension-component.js";
import type { ExtensionEditor } from "./extension-editor.js";
import {
  type DialogOptions,
  type ExtensionComponent,
  type ExtensionUI,
  type ExtensionView,
  type FooterFactory,
  noUI,
  type TerminalInputHandler,
  type ViewFactory,
} from "./extension-ui-types.js";
import { extensionKeys, K, keyLabel, pressed } from "./keybindings.js";
import { c, editorTheme } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { cleanPasteText, failed, plainDisplayText } from "./tui-format.js";
import { ListPicker } from "./tui-list-picker.js";
import { choose, confirmChoice, inputLine } from "./tui-menu.js";
import {
  type Component,
  type Container,
  Editor,
  Input,
  isKeyRelease,
  type OverlayHandle,
  Text,
} from "./ui/index.js";

export function extensionView(ctx: TuiContext, usable = () => ctx.active()): ExtensionView {
  return {
    tui: ctx.tui,
    theme: c,
    editorTheme,
    keybindings: extensionKeys(),
    requestRender: () => {
      if (usable()) ctx.tui.requestRender();
    },
  };
}

type Layout = {
  header: Container;
  originalHeader: Component;
  above: Container;
  below: Container;
  editorSlot: Container;
  editor: ExtensionEditor;
  footer: Container;
  originalFooter: Component;
};
type Owned = { source: string; component: GuardedComponent };
type CustomUI = Parameters<ExtensionUI["custom"]>;
type Dialog = {
  source: string;
  /** 自带的几种提问才有;扩展自己画的界面不知道是不是在等回答。 */
  title: string | undefined;
  component: GuardedComponent;
  overlay?: OverlayHandle;
  finish(value?: unknown): void;
};

/** 每个TUI只持有一份临时呈现,每项资源仍归声明它的扩展实例。 */
export class ExtensionUIHost {
  private readonly widgets = new Map<
    string,
    Owned & { placement: "aboveEditor" | "belowEditor" }
  >();
  private readonly statuses = new Map<string, string>();
  private readonly pending = new Map<string, Set<() => void>>();
  private readonly listeners = new Set<{ source: string; handler: TerminalInputHandler }>();
  private readonly dialogs: Dialog[] = [];
  private readonly singleton = new Map<"header" | "footer", Owned>();
  private readonly autocomplete = new Map<
    string,
    ((
      current: import("./ui/index.js").AutocompleteProvider,
    ) => import("./ui/index.js").AutocompleteProvider)[]
  >();
  private readonly baseAutocomplete;
  private editorOwner: string | undefined;
  private titleOwner: string | undefined;
  private alive = true;
  private workingTimer: ReturnType<typeof setInterval> | undefined;
  private workingOwner: string | undefined;
  title: string | undefined;
  hiddenThinkingLabel: string | undefined;
  constructor(
    private readonly ctx: TuiContext,
    private readonly layout: Layout,
  ) {
    this.baseAutocomplete = layout.editor.autocompleteProvider();
  }
  view(): ExtensionView {
    return extensionView(this.ctx, () => this.alive && this.ctx.active());
  }
  private report(error: unknown): void {
    this.ctx.note(failed(`Extension UI error: ${plainDisplayText(errorMessage(error))}`));
  }
  private safe(component: unknown, failed?: () => void): GuardedComponent {
    if (!isExtensionComponent(component)) {
      if (component && typeof component === "object" && "then" in component)
        void Promise.resolve(component).catch(() => {});
      throw new Error("Extension factory must return a Component");
    }
    return new GuardedComponent(component, (error) => {
      this.report(error);
      failed?.();
    });
  }
  private refresh(): void {
    if (this.alive) this.ctx.tui.requestRender();
  }
  private widgetsChanged(): void {
    this.layout.above.clear();
    this.layout.below.clear();
    for (const widget of this.widgets.values())
      this.layout[widget.placement === "aboveEditor" ? "above" : "below"].addChild(
        widget.component,
      );
    if (this.statuses.size)
      this.layout.below.addChild(new Text([...this.statuses.values()].join(" · "), 1, 0));
    this.refresh();
  }
  /** 页眉或页脚换成扩展的组件;不给就放回自带的。 */
  private fill(slot: "header" | "footer", component?: GuardedComponent): void {
    this.singleton.delete(slot);
    this.layout[slot].clear();
    this.layout[slot].addChild(
      component ?? this.layout[slot === "header" ? "originalHeader" : "originalFooter"],
    );
  }

  private restoreDialog(): void {
    const inline = [...this.dialogs].reverse().find((dialog) => !dialog.overlay);
    this.layout.editorSlot.clear();
    this.layout.editorSlot.addChild(inline?.component ?? this.layout.editor);
    if (!this.ctx.dialog.overlay && !this.ctx.inspector.overlay)
      this.ctx.tui.setFocus(this.dialogs.at(-1)?.component ?? this.layout.editor);
    this.refresh();
    // 开着的提问变了:报给终端的状态跟着变。
    this.ctx.updateStatus();
  }
  get hasDialog(): boolean {
    return this.dialogs.length > 0;
  }
  /** 最上面那个提问的标题;没有在问就没有。 */
  get question(): string | undefined {
    return this.dialogs.at(-1)?.title;
  }
  input(data: string): boolean | { data: string } {
    if (!this.alive) return false;
    const top = this.dialogs.at(-1);
    if (top && !this.ctx.dialog.overlay && !this.ctx.inspector.overlay) {
      // 松开不是第二次按键:否则一次 Esc 会接着关掉下一层对话框。
      if (isKeyRelease(data)) {
        if (top.component.wantsKeyRelease) top.component.handleInput(data);
        this.refresh();
        return true;
      }
      if (pressed(data, "tui.select.cancel")) top.finish();
      else top.component.handleInput(data);
      this.refresh();
      return true;
    }
    let transformed = data;
    for (const listener of this.listeners) {
      try {
        const result = listener.handler(transformed);
        if (result?.consume) return true;
        if (typeof result?.data === "string") transformed = result.data;
      } catch (error) {
        this.report(error);
      }
    }
    return transformed === data ? false : { data: transformed };
  }
  private rebuildAutocomplete(): void {
    if (!this.baseAutocomplete) return;
    let provider = this.baseAutocomplete;
    for (const wrappers of this.autocomplete.values())
      for (const wrap of wrappers) {
        try {
          const next = wrap(provider);
          if (
            !next ||
            typeof next.getSuggestions !== "function" ||
            typeof next.applyCompletion !== "function"
          )
            throw new Error("Invalid autocomplete provider");
          provider = next;
        } catch (error) {
          this.report(error);
        }
      }
    this.layout.editor.setAutocompleteProvider(provider);
  }
  bind(source: string): { ui: ExtensionUI; dispose(): void } {
    let active = true;
    const usable = () => active && this.alive && this.ctx.active();
    const sourceKey = (key: string) => JSON.stringify([source, key]);
    const pending = new Set<() => void>();
    this.pending.set(source, pending);
    const show = (
      factory: CustomUI[0],
      options: NonNullable<CustomUI[1]> = {},
      title?: string,
    ): Promise<unknown> => {
      if (!usable() || options.signal?.aborted) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        let closed = false;
        let dialog: Dialog | undefined;
        let component: GuardedComponent | undefined;
        const finish = (value?: unknown) => {
          if (closed) return;
          closed = true;
          pending.delete(cancel);
          options.signal?.removeEventListener("abort", cancel);
          if (dialog) {
            const index = this.dialogs.indexOf(dialog);
            if (index >= 0) this.dialogs.splice(index, 1);
            dialog.overlay?.hide();
          }
          component?.dispose();
          this.restoreDialog();
          resolve(usable() ? (value as never) : undefined);
        };
        const cancel = () => finish();
        pending.add(cancel);
        options.signal?.addEventListener("abort", cancel, { once: true });
        Promise.resolve()
          .then(() => factory(extensionView(this.ctx, usable), (value) => finish(value)))
          .then((created) => {
            if (closed || !usable()) {
              try {
                created.dispose?.();
              } catch (error) {
                this.report(error);
              }
              finish();
              return;
            }
            component = this.safe(created, cancel);
            dialog = { source, title, component, finish };
            if (options.overlay) {
              dialog.overlay = this.ctx.tui.showOverlay(component, options.overlayOptions);
              options.onHandle?.(dialog.overlay);
            }
            this.dialogs.push(dialog);
            this.restoreDialog();
          })
          .catch((error) => {
            this.report(error);
            finish();
          });
      });
    };
    const custom: ExtensionUI["custom"] = (factory, options) =>
      show(factory, options) as Promise<never>;
    const prompt = <T>(
      title: string,
      factory: (done: (value: T) => void) => ExtensionComponent,
      opts?: DialogOptions,
    ): Promise<T | undefined> => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      opts?.signal?.addEventListener("abort", abort, { once: true });
      if (opts?.signal?.aborted) controller.abort();
      const timer =
        opts?.timeout === undefined ? undefined : setTimeout(abort, Math.max(0, opts.timeout));
      const answer = show((_view, done) => factory(done), { signal: controller.signal }, title);
      return (answer as Promise<T | undefined>).finally(() => {
        if (timer) clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", abort);
      });
    };
    const replace = (
      slot: "header" | "footer",
      factory: ViewFactory | FooterFactory | undefined,
    ) => {
      if (!usable()) return;
      const existing = this.singleton.get(slot);
      if (!factory && existing?.source !== source) return;
      let component: GuardedComponent | undefined;
      try {
        if (factory)
          component = this.safe(
            (factory as FooterFactory)(extensionView(this.ctx, usable), () => ({
              cwd: this.ctx.cwd,
              model: this.ctx.model.info.model,
              statuses: new Map(this.statuses),
              events: this.ctx.log.events,
            })),
            () => {
              if (this.singleton.get(slot)?.component !== component) return;
              this.fill(slot);
              this.refresh();
            },
          );
      } catch (error) {
        this.report(error);
        return;
      }
      existing?.component.dispose();
      this.fill(slot, component);
      if (component) this.singleton.set(slot, { source, component });
      this.refresh();
    };
    const pick = (
      title: string,
      options: readonly string[],
      opts?: DialogOptions,
      wrap = true,
      heading = title,
    ) => {
      const rows = options.map((label) => ({ label: plainDisplayText(label) }));
      return prompt<string>(
        title,
        (done) =>
          new ListPicker(
            plainDisplayText(heading),
            rows,
            `${K.move} choose · ${K.enter} select · ${K.esc} back`,
            (row) => done(options[rows.indexOf(row)] ?? ""),
            controllerCancel,
            () => this.refresh(),
            () => this.ctx.deps.terminal.rows,
            wrap,
          ),
        opts,
      );
    };
    const ui: ExtensionUI = {
      custom,
      select: (title, options, opts) => pick(title, options, opts),
      confirm: async (title, message, opts) =>
        (await pick(title, ["No", "Yes"], opts, false, `${title} · ${message}`)) === "Yes",
      input: (title, placeholder, opts) =>
        prompt<string>(
          title,
          (done) => {
            const input = new Input();
            input.onSubmit = done;
            return {
              render: (width) => [
                ...new Text(
                  `${plainDisplayText(title)}\n${plainDisplayText(placeholder ?? "")}`,
                  0,
                  0,
                ).render(width),
                ...input.render(width),
              ],
              invalidate: () => input.invalidate(),
              handleInput: (data) => input.handleInput(data),
              get focused() {
                return input.focused;
              },
              set focused(value: boolean) {
                input.focused = value;
              },
            };
          },
          opts,
        ),
      editor: (title, prefill = "") =>
        prompt<string>(title, (done) => {
          const editor = new Editor(this.ctx.tui, editorTheme, { paddingX: 1 });
          editor.setText(prefill);
          editor.onSubmit = done;
          return {
            render: (width) => [
              plainDisplayText(title),
              ...editor.render(width),
              `${K.submit} apply · ${keyLabel("tui.input.newLine")} newline · ${K.esc} cancel`,
            ],
            invalidate: () => editor.invalidate(),
            handleInput: (data) => editor.handleInput(data),
            get focused() {
              return editor.focused;
            },
            set focused(value: boolean) {
              editor.focused = value;
            },
          };
        }),
      notify: (message, level = "info") => {
        if (usable())
          this.ctx.note(
            (level === "error" ? c.danger : level === "warning" ? c.notice : c.muted)(
              plainDisplayText(message),
            ),
          );
      },
      setWidget: (key, content, options) => {
        if (!usable()) return;
        const id = sourceKey(key);
        const old = this.widgets.get(id);
        let component: GuardedComponent | undefined;
        try {
          if (content !== undefined)
            component = this.safe(
              typeof content === "function"
                ? content(extensionView(this.ctx, usable))
                : new Text(content.map((line) => plainDisplayText(line)).join("\n"), 1, 0),
              () => {
                if (this.widgets.get(id)?.component === component) {
                  this.widgets.delete(id);
                  this.widgetsChanged();
                }
              },
            );
        } catch (error) {
          this.report(error);
          return;
        }
        old?.component.dispose();
        this.widgets.delete(id);
        if (component)
          this.widgets.set(id, {
            source,
            component,
            placement: options?.placement ?? "aboveEditor",
          });
        this.widgetsChanged();
      },
      setStatus: (key, text) => {
        if (!usable()) return;
        const id = sourceKey(key);
        if (text === undefined) this.statuses.delete(id);
        else this.statuses.set(id, plainDisplayText(text));
        this.widgetsChanged();
      },
      setHeader: (factory) => replace("header", factory),
      setFooter: (factory) => replace("footer", factory),
      setEditorComponent: (factory) => {
        if (!usable() || (!factory && this.editorOwner !== source)) return;
        this.layout.editor.replace(factory, extensionView(this.ctx, usable));
        if (this.layout.editor.getFactory() === factory)
          this.editorOwner = factory ? source : undefined;
        this.refresh();
      },
      getEditorComponent: () => (usable() ? this.layout.editor.getFactory() : undefined),
      setEditorText: (text) => {
        if (usable()) {
          this.layout.editor.setText(cleanPasteText(text));
          this.ctx.deps.inputs?.setDraft(
            this.layout.editor.getExpandedText(),
            this.ctx.draftImages,
          );
          this.refresh();
        }
      },
      getEditorText: () => (usable() ? this.layout.editor.getExpandedText() : ""),
      pasteToEditor: (text) => {
        if (usable()) {
          this.layout.editor.handleInput(`\x1b[200~${cleanPasteText(text)}\x1b[201~`);
          this.refresh();
        }
      },
      addAutocompleteProvider: (factory) => {
        if (usable()) {
          const wrappers = this.autocomplete.get(source) ?? [];
          wrappers.push(factory);
          this.autocomplete.set(source, wrappers);
          this.rebuildAutocomplete();
        }
      },
      onTerminalInput: (handler) => {
        if (!usable()) return () => {};
        const listener = { source, handler };
        this.listeners.add(listener);
        return () => {
          this.listeners.delete(listener);
        };
      },
      setWorkingMessage: (message) => {
        if (usable()) {
          this.workingOwner = source;
          this.ctx.status.setWorking({ message });
          this.refresh();
        }
      },
      setWorkingVisible: (visible) => {
        if (usable()) {
          this.workingOwner = source;
          this.ctx.status.setWorking({ visible });
          this.refresh();
        }
      },
      setWorkingIndicator: (indicator) => {
        if (usable()) {
          if (
            indicator?.intervalMs !== undefined &&
            (!Number.isFinite(indicator.intervalMs) || indicator.intervalMs <= 0)
          ) {
            this.report(new Error("Working indicator interval must be positive and finite"));
            return;
          }
          this.workingOwner = source;
          if (this.workingTimer) clearInterval(this.workingTimer);
          this.workingTimer =
            indicator?.frames && indicator.frames.length > 1
              ? setInterval(
                  () => {
                    if (this.ctx.work.busy) this.refresh();
                  },
                  Math.max(16, indicator.intervalMs ?? 500),
                )
              : undefined;
          this.ctx.status.setWorking({ indicator });
          this.refresh();
        }
      },
      setHiddenThinkingLabel: (label) => {
        if (usable()) {
          this.hiddenThinkingLabel = label === undefined ? undefined : plainDisplayText(label);
          for (const item of this.ctx.view.reasoningNodes)
            item.node.setText(this.ctx.renderReasoning(item.text, item.kind));
          this.refresh();
        }
      },
      setTitle: (title) => {
        if (usable()) {
          this.titleOwner = source;
          this.title = plainDisplayText(title);
          this.ctx.deps.terminal.setTitle(this.title);
        }
      },
      getToolsExpanded: () => usable() && !this.ctx.view.foldResults,
      setToolsExpanded: (expanded) => {
        if (usable()) {
          this.ctx.view.foldResults = !expanded;
          this.ctx.redrawResults?.();
          this.refresh();
        }
      },
    };
    // Esc由统一输入路由处理;菜单自带onCancel仅用于它主动请求关闭。
    const controllerCancel = () =>
      [...this.dialogs]
        .reverse()
        .find((dialog) => dialog.source === source)
        ?.finish();
    return {
      ui,
      dispose: () => {
        if (!active) return;
        active = false;
        for (const cancel of [...pending]) cancel();
        this.pending.delete(source);
        for (const [id, widget] of this.widgets)
          if (widget.source === source) {
            widget.component.dispose();
            this.widgets.delete(id);
          }
        for (const id of this.statuses.keys())
          if (JSON.parse(id)[0] === source) this.statuses.delete(id);
        for (const listener of this.listeners)
          if (listener.source === source) this.listeners.delete(listener);
        for (const slot of ["header", "footer"] as const)
          if (this.singleton.get(slot)?.source === source) {
            const owned = this.singleton.get(slot);
            owned?.component.dispose();
            this.fill(slot);
          }
        if (this.editorOwner === source) {
          this.layout.editor.replace(undefined, this.view());
          this.editorOwner = undefined;
        }
        if (this.titleOwner === source) {
          this.title = undefined;
          this.titleOwner = undefined;
        }
        this.autocomplete.delete(source);
        this.rebuildAutocomplete();
        if (this.workingOwner === source) {
          if (this.workingTimer) clearInterval(this.workingTimer);
          this.workingTimer = undefined;
          this.workingOwner = undefined;
          this.ctx.status.setWorking({ message: undefined, visible: true, indicator: undefined });
        }
        this.hiddenThinkingLabel = undefined;
        this.widgetsChanged();
      },
    };
  }
  dispose(): void {
    if (!this.alive) return;
    for (const pending of this.pending.values()) for (const cancel of [...pending]) cancel();
    for (const owned of this.widgets.values()) owned.component.dispose();
    for (const owned of this.singleton.values()) owned.component.dispose();
    if (this.workingTimer) clearInterval(this.workingTimer);
    this.workingTimer = undefined;
    this.layout.editor.dispose();
    this.listeners.clear();
    this.alive = false;
  }
}

/** 未经装载器注入的命令也可借用对话框,借用结束后迟到回调失效。 */
export function commandUI(ctx: TuiContext): { ui: ExtensionUI; dispose(): void } {
  let alive = true;
  let owned: Component | undefined;
  const dispose = () => {
    alive = false;
    if (owned && ctx.dialog.component === owned) ctx.dialog.close();
    owned = undefined;
  };
  const usable = () => {
    const current = ctx.dialog.component;
    if (alive && ctx.active() && !ctx.work.busy && (!current || current === owned)) return true;
    dispose();
    return false;
  };
  const prompt = async <T>(open: () => Promise<T | undefined>): Promise<T | undefined> => {
    if (!usable()) return;
    const pending = open();
    const component = ctx.dialog.component;
    owned = component;
    const value = await pending;
    if (owned === component) owned = undefined;
    if (value === undefined || !usable()) {
      dispose();
      return;
    }
    return value;
  };
  return {
    dispose,
    ui: {
      ...noUI,
      async select(title, options) {
        const rows = options.map((label) => ({ label: plainDisplayText(label) }));
        const picked = await prompt(() => choose(ctx, plainDisplayText(title), rows));
        return picked ? options[rows.indexOf(picked.row)] : undefined;
      },
      async confirm(title, message) {
        return (
          (await prompt(() =>
            confirmChoice(ctx, plainDisplayText(title), plainDisplayText(message)),
          )) === true
        );
      },
      input: (title, placeholder) =>
        prompt(() => inputLine(ctx, plainDisplayText(title), plainDisplayText(placeholder ?? ""))),
      notify(message, level = "info") {
        if (usable())
          ctx.note(
            (level === "error" ? c.danger : level === "warning" ? c.notice : c.muted)(
              plainDisplayText(message),
            ),
          );
      },
    },
  };
}
