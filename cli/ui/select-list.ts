// 选单:一列条目,当前项高亮,可以带说明。编辑器的补全列表用它。
import type { Component } from "./component.js";
import { getKeybindings } from "./keybindings.js";
import { truncateToWidth, visibleWidth } from "./text.js";

export interface SelectItem {
  value: string;
  label: string;
  description?: string;
}
export interface SelectListTheme {
  selectedPrefix: (text: string) => string;
  selectedText: (text: string) => string;
  description: (text: string) => string;
  scrollInfo: (text: string) => string;
  noMatch: (text: string) => string;
}
/** 名字一列的宽度范围。不给时固定 32。 */
export interface SelectListLayout {
  minPrimaryColumnWidth?: number;
  maxPrimaryColumnWidth?: number;
}

const DEFAULT_PRIMARY = 32;
const GAP = 2;
const MIN_DESCRIPTION = 10;

export class SelectList implements Component {
  private selected = 0;
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;

  constructor(
    private readonly items: SelectItem[],
    private readonly maxVisible: number,
    private readonly theme: SelectListTheme,
    private readonly layout: SelectListLayout = {},
  ) {}

  setSelectedIndex(index: number): void {
    this.selected = Math.max(0, Math.min(index, this.items.length - 1));
  }
  getSelectedItem(): SelectItem | null {
    return this.items[this.selected] ?? null;
  }
  invalidate(): void {}

  handleInput(data: string): void {
    const keys = getKeybindings();
    const count = this.items.length;
    // 到头后绕回另一端。
    if (keys.matches(data, "tui.select.up")) this.selected = (this.selected + count - 1) % count;
    else if (keys.matches(data, "tui.select.down")) this.selected = (this.selected + 1) % count;
    else if (keys.matches(data, "tui.select.confirm")) {
      const item = this.items[this.selected];
      if (item) this.onSelect?.(item);
    } else if (keys.matches(data, "tui.select.cancel")) this.onCancel?.();
  }

  render(width: number): string[] {
    if (this.items.length === 0) return [this.theme.noMatch("  No matching commands")];
    const low =
      this.layout.minPrimaryColumnWidth ?? this.layout.maxPrimaryColumnWidth ?? DEFAULT_PRIMARY;
    const high =
      this.layout.maxPrimaryColumnWidth ?? this.layout.minPrimaryColumnWidth ?? DEFAULT_PRIMARY;
    const widest = Math.max(
      0,
      ...this.items.map((item) => visibleWidth(item.label || item.value) + GAP),
    );
    const primary = Math.max(
      Math.max(1, Math.min(low, high)),
      Math.min(widest, Math.max(1, low, high)),
    );
    // 当前项尽量在窗口中间。
    const start = Math.max(
      0,
      Math.min(
        this.selected - Math.floor(this.maxVisible / 2),
        this.items.length - this.maxVisible,
      ),
    );
    const end = Math.min(start + this.maxVisible, this.items.length);
    const lines: string[] = [];
    for (let i = start; i < end; i++)
      lines.push(this.row(this.items[i] as SelectItem, i === this.selected, width, primary));
    if (start > 0 || end < this.items.length)
      lines.push(
        this.theme.scrollInfo(
          truncateToWidth(`  (${this.selected + 1}/${this.items.length})`, width - 2, ""),
        ),
      );
    return lines;
  }

  private row(item: SelectItem, selected: boolean, width: number, primary: number): string {
    const prefix = selected ? "→ " : "  ";
    const name = item.label || item.value;
    const description = item.description?.replace(/[\r\n]+/g, " ").trim();
    if (description && width > 40) {
      const column = Math.max(1, Math.min(primary, width - prefix.length - 4));
      const shown = truncateToWidth(name, Math.max(1, column - GAP), "");
      const spacing = " ".repeat(Math.max(1, column - visibleWidth(shown)));
      const room = width - prefix.length - visibleWidth(shown) - spacing.length - 2;
      if (room > MIN_DESCRIPTION) {
        const text = truncateToWidth(description, room, "");
        return selected
          ? this.theme.selectedText(`${prefix}${shown}${spacing}${text}`)
          : prefix + shown + this.theme.description(spacing + text);
      }
    }
    const shown = truncateToWidth(name, width - prefix.length - 2, "");
    return selected ? this.theme.selectedText(`${prefix}${shown}`) : prefix + shown;
  }
}
