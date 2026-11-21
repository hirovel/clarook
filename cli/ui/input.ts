// 单行输入框:一行文字加光标,带撤销、剪切环和按词移动。超出宽度时横向滚动,光标保持可见。
import { type Component, CURSOR_MARKER, type Focusable } from "./component.js";
import {
  graphemeAfter,
  graphemeBefore,
  hasControlChars,
  isWhitespace,
  KillRing,
  wordBackward,
  wordForward,
} from "./editing.js";
import { getKeybindings, type Keybinding } from "./keybindings.js";
import { decodePrintableKey } from "./keys.js";
import { sliceByColumn, visibleWidth } from "./text.js";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const PROMPT = "> ";

export class Input implements Component, Focusable {
  private value = "";
  private cursor = 0;
  onSubmit?: (value: string) => void;
  onEscape?: () => void;
  focused = false;
  private readonly killRing = new KillRing();
  private readonly undoStack: { value: string; cursor: number }[] = [];
  private lastAction: "type" | "kill" | "yank" | undefined;

  getValue(): string {
    return this.value;
  }
  setValue(value: string): void {
    this.value = value;
    this.cursor = Math.min(this.cursor, value.length);
  }

  handleInput(data: string): void {
    const pasteAt = data.indexOf(PASTE_START);
    if (pasteAt !== -1) {
      const end = data.indexOf(PASTE_END, pasteAt);
      const content = data.slice(pasteAt + PASTE_START.length, end === -1 ? undefined : end);
      // 粘贴进单行:去掉换行,制表符换成空格。
      this.replace(this.cursor, this.cursor, content.replace(/[\r\n]/g, "").replace(/\t/g, "    "));
      this.lastAction = undefined;
      return;
    }
    const keys = getKeybindings();
    if (data === "\n") {
      this.onSubmit?.(this.value);
      return;
    }
    for (const [action, run] of this.actions) {
      if (!keys.matches(data, action)) continue;
      run();
      return;
    }
    const text = decodePrintableKey(data) ?? (hasControlChars(data) ? undefined : data);
    if (text === undefined) return;
    // 连续打字合成一步撤销,遇到空白另起一步。
    if (isWhitespace(text) || this.lastAction !== "type") this.remember();
    this.value = this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
    this.cursor += text.length;
    this.lastAction = "type";
  }

  /** 按顺序匹配:靠前的动作优先。 */
  private readonly actions: readonly (readonly [Keybinding, () => void])[] = [
    ["tui.select.cancel", () => this.onEscape?.()],
    ["tui.editor.undo", () => this.undo()],
    ["tui.input.submit", () => this.onSubmit?.(this.value)],
    [
      "tui.editor.deleteCharBackward",
      () => this.remove(this.cursor - graphemeBefore(this.value, this.cursor), this.cursor),
    ],
    [
      "tui.editor.deleteCharForward",
      () => this.remove(this.cursor, this.cursor + graphemeAfter(this.value, this.cursor)),
    ],
    [
      "tui.editor.deleteWordBackward",
      () => this.kill(wordBackward(this.value, this.cursor), this.cursor, true),
    ],
    [
      "tui.editor.deleteWordForward",
      () => this.kill(this.cursor, wordForward(this.value, this.cursor), false),
    ],
    ["tui.editor.deleteToLineStart", () => this.kill(0, this.cursor, true)],
    ["tui.editor.deleteToLineEnd", () => this.kill(this.cursor, this.value.length, false)],
    ["tui.editor.yank", () => this.yank()],
    ["tui.editor.yankPop", () => this.yankPop()],
    [
      "tui.editor.cursorLeft",
      () => this.move(this.cursor - graphemeBefore(this.value, this.cursor)),
    ],
    [
      "tui.editor.cursorRight",
      () => this.move(this.cursor + graphemeAfter(this.value, this.cursor)),
    ],
    ["tui.editor.cursorLineStart", () => this.move(0)],
    ["tui.editor.cursorLineEnd", () => this.move(this.value.length)],
    ["tui.editor.cursorWordLeft", () => this.moveWord(wordBackward(this.value, this.cursor))],
    ["tui.editor.cursorWordRight", () => this.moveWord(wordForward(this.value, this.cursor))],
  ];

  private remember(): void {
    this.undoStack.push({ value: this.value, cursor: this.cursor });
  }
  private move(cursor: number): void {
    this.cursor = cursor;
    this.lastAction = undefined;
  }
  /** 已经在行首或行尾时按词移动什么也不做,连续打字的撤销分组不被打断。 */
  private moveWord(cursor: number): void {
    if (cursor !== this.cursor) this.move(cursor);
  }
  /** 把 [from, to) 换成 text,光标落在其后。 */
  private replace(from: number, to: number, text: string): void {
    this.remember();
    this.value = this.value.slice(0, from) + text + this.value.slice(to);
    this.cursor = from + text.length;
  }
  private remove(from: number, to: number): void {
    this.lastAction = undefined;
    if (from !== to) this.replace(from, to, "");
  }
  private kill(from: number, to: number, backward: boolean): void {
    if (from === to) return;
    const accumulate = this.lastAction === "kill";
    this.killRing.push(this.value.slice(from, to), { prepend: backward, accumulate });
    this.replace(from, to, "");
    this.lastAction = "kill";
  }
  private yank(): void {
    const text = this.killRing.peek();
    if (!text) return;
    this.replace(this.cursor, this.cursor, text);
    this.lastAction = "yank";
  }
  private yankPop(): void {
    if (this.lastAction !== "yank" || this.killRing.length <= 1) return;
    const previous = this.killRing.peek() ?? "";
    this.killRing.rotate();
    this.replace(this.cursor - previous.length, this.cursor, this.killRing.peek() ?? "");
    this.lastAction = "yank";
  }
  private undo(): void {
    const snapshot = this.undoStack.pop();
    if (!snapshot) return;
    this.value = snapshot.value;
    this.cursor = snapshot.cursor;
    this.lastAction = undefined;
  }

  invalidate(): void {}

  render(width: number): string[] {
    const available = width - PROMPT.length;
    if (available <= 0) return [PROMPT];
    let shown = this.value;
    let cursor = this.cursor;
    const total = visibleWidth(this.value);
    if (total >= available) {
      // 光标在末尾时留一格给它;其余情况让光标尽量居中。
      const window = this.cursor === this.value.length ? available - 1 : available;
      const column = visibleWidth(this.value.slice(0, this.cursor));
      const half = Math.floor(window / 2);
      const start =
        window <= 0 || column < half
          ? 0
          : column > total - half
            ? Math.max(0, total - window)
            : column - half;
      shown = window > 0 ? sliceByColumn(this.value, start, window, true) : "";
      cursor = window > 0 ? sliceByColumn(this.value, start, column - start, true).length : 0;
    }
    const at = shown.slice(cursor, cursor + graphemeAfter(shown, cursor)) || " ";
    const body = `${shown.slice(0, cursor)}${this.focused ? CURSOR_MARKER : ""}\x1b[7m${at}\x1b[27m${shown.slice(cursor + at.length)}`;
    return [PROMPT + body + " ".repeat(Math.max(0, available - visibleWidth(body)))];
  }
}
