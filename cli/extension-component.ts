// 不可信扩展组件的错误与终端协议在一个出口处理。组件仍与宿主同进程,这不是沙箱。

import type { ExtensionComponent } from "./extension-ui-types.js";
import { plainDisplayText } from "./tui-format.js";
import { CURSOR_MARKER, truncateToWidth } from "./ui/index.js";

export function componentLine(line: string, cursor = false): string {
  const marker = cursor ? CURSOR_MARKER : "";
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 仅允许SGR样式,其余终端控制净化。
  const sgr = /(\x1b\[[0-9;]*m)/g;
  return line
    .split(CURSOR_MARKER)
    .map((part) =>
      part
        .split(sgr)
        .map((piece, i) => (i % 2 ? piece : plainDisplayText(piece).replace(/\t/g, "   ")))
        .join(""),
    )
    .join(marker);
}

export function isExtensionComponent(value: unknown): value is ExtensionComponent {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as ExtensionComponent).render === "function" &&
    typeof (value as ExtensionComponent).invalidate === "function"
  );
}

export class GuardedComponent implements ExtensionComponent {
  private closed = false;
  private broken = false;
  private focus = false;
  get failed(): boolean {
    return this.broken;
  }
  constructor(
    readonly component: ExtensionComponent,
    private readonly onFailure: (error: unknown) => void,
    private readonly fallback: () => string[] = () => [],
  ) {}
  get wantsKeyRelease(): boolean {
    return this.component.wantsKeyRelease === true;
  }
  get focused(): boolean {
    return this.focus;
  }
  set focused(value: boolean) {
    this.focus = value;
    this.run(() => {
      if ("focused" in this.component)
        (this.component as ExtensionComponent & { focused?: boolean }).focused = value;
    });
  }
  private run<T>(fn: () => T): T | undefined {
    if (this.closed || this.broken) return;
    try {
      return fn();
    } catch (error) {
      this.broken = true;
      this.onFailure(error);
      this.dispose();
      return;
    }
  }
  render(width: number): string[] {
    const lines = this.run(() => {
      const value: unknown = this.component.render(width);
      if (
        !Array.isArray(value) ||
        value.some((line) => typeof line !== "string" || /[\r\n]/.test(line))
      )
        throw new Error("Extension component render() must return lines of text");
      return (value as string[]).map((line) =>
        truncateToWidth(componentLine(line, this.focus), Math.max(1, width)),
      );
    });
    return lines ?? this.fallback();
  }
  invalidate(): void {
    this.run(() => this.component.invalidate());
  }
  handleInput(data: string): void {
    this.run(() => this.component.handleInput?.(data));
  }
  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.component.dispose?.();
    } catch (error) {
      this.onFailure(error);
    }
  }
}
