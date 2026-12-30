// 稳定编辑器Interface保存宿主接线,自定义编辑器只替换编辑行为。

import { GuardedComponent, isExtensionComponent } from "./extension-component.js";
import type { EditorFactory, ExtensionView } from "./extension-ui-types.js";
import type { AutocompleteProvider, Editor, EditorComponent } from "./ui/index.js";

export class ExtensionEditor implements EditorComponent {
  private current: EditorComponent & { dispose?(): void };
  private guarded: GuardedComponent | undefined;
  private provider: AutocompleteProvider | undefined;
  private factory: EditorFactory | undefined;
  private text = "";
  private focus = false;
  onSubmit?: (text: string) => void;
  onChange?: (text: string) => void;
  constructor(
    private readonly original: Editor,
    private readonly failed: (error: unknown) => void,
  ) {
    this.current = original;
    this.wire();
  }
  private wire(): void {
    this.current.onSubmit = (text) => {
      this.text = text;
      this.onSubmit?.(text);
    };
    this.current.onChange = (text) => {
      this.text = text;
      this.onChange?.(text);
    };
    if (this.provider) this.current.setAutocompleteProvider?.(this.provider);
  }
  private call<T>(fn: (editor: EditorComponent) => T): T | undefined {
    try {
      return fn(this.current);
    } catch (error) {
      this.failed(error);
      if (this.current !== this.original) this.restore();
      return;
    }
  }
  private restore(): void {
    this.guarded?.dispose();
    this.guarded = undefined;
    this.current = this.original;
    this.factory = undefined;
    this.wire();
    this.original.setText(this.text);
    this.original.focused = this.focus;
  }
  replace(factory: EditorFactory | undefined, view: ExtensionView): void {
    const text = this.getExpandedText();
    if (!factory) {
      this.text = text;
      this.restore();
      return;
    }
    let next: (EditorComponent & { dispose?(): void }) | undefined;
    try {
      next = factory(view);
      if (
        !isExtensionComponent(next) ||
        typeof next.getText !== "function" ||
        typeof next.setText !== "function" ||
        typeof next.handleInput !== "function"
      )
        throw new Error("Custom editor must implement EditorComponent");
      next.setText(text);
      if (this.provider) next.setAutocompleteProvider?.(this.provider);
    } catch (error) {
      try {
        next?.dispose?.();
      } catch (cleanupError) {
        this.failed(cleanupError);
      }
      this.failed(error);
      return;
    }
    this.guarded?.dispose();
    this.current = next;
    this.factory = factory;
    this.text = text;
    this.guarded = new GuardedComponent(
      next,
      (error) => {
        this.failed(error);
        this.restore();
      },
      () => [],
    );
    try {
      this.wire();
      this.focused = this.focus;
    } catch (error) {
      this.failed(error);
      this.restore();
    }
  }
  getFactory(): EditorFactory | undefined {
    return this.factory;
  }
  get focused(): boolean {
    return this.focus;
  }
  set focused(value: boolean) {
    this.focus = value;
    if (this.guarded) this.guarded.focused = value;
    else this.original.focused = value;
  }
  getText(): string {
    return this.call((editor) => editor.getText()) ?? this.text;
  }
  getExpandedText(): string {
    return this.call((editor) => editor.getExpandedText?.() ?? editor.getText()) ?? this.text;
  }
  setText(text: string): void {
    this.call((editor) => editor.setText(text));
    this.text = this.getExpandedText();
  }
  /** 扩展换上的编辑器没有 clear 时返回 false:撤销找不回草稿,宿主就不清。 */
  clear(restored?: () => void): boolean {
    if (!this.current.clear) return false;
    this.call((editor) => editor.clear?.(restored));
    this.text = this.getExpandedText();
    return true;
  }
  handleInput(data: string): void {
    if (this.guarded) this.guarded.handleInput(data);
    else this.call((editor) => editor.handleInput(data));
  }
  click(row: number, col: number, width: number): boolean {
    return this.call((editor) => editor.click?.(row, col, width)) === true;
  }
  render(width: number): string[] {
    const guarded = this.guarded;
    const lines = guarded?.render(width);
    return guarded && this.guarded === guarded ? (lines ?? []) : this.original.render(width);
  }
  invalidate(): void {
    if (this.guarded) this.guarded.invalidate();
    else this.original.invalidate();
  }
  addToHistory(text: string): void {
    this.call((editor) => editor.addToHistory?.(text));
  }
  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.provider = provider;
    this.call((editor) => editor.setAutocompleteProvider?.(provider));
  }
  autocompleteProvider(): AutocompleteProvider | undefined {
    return this.provider;
  }
  isShowingAutocomplete(): boolean {
    return this.current === this.original && this.original.isShowingAutocomplete();
  }
  dispose(): void {
    this.guarded?.dispose();
    this.guarded = undefined;
  }
}
