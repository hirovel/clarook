// 组件的约定与三个最基础的组件:文字、容器、间隔。
import { visibleWidth, wrapTextWithAnsi } from "./text.js";

/** 一个组件:给定宽度,返回若干行。行里可以带样式序列,每行不超过给定宽度。 */
export interface Component {
  render(width: number): string[];
  /** 不画也能确定会画出几行;说不准就不提供或返回 undefined。滚动区靠它跳过看不见的内容,所以必须与 render 的行数一致。 */
  rowCount?(width: number): number | undefined;
  handleInput?(data: string): void;
  /** 左键单击(没有拖动)落在它画出的第 row 行第 col 列;返回是否处理了。容器自己排版时由它转给子组件。 */
  click?(row: number, col: number, width: number): boolean;
  /** 为真时连按键松开的事件也收。 */
  wantsKeyRelease?: boolean;
  /** 丢掉缓存的渲染结果(主题或尺寸变了)。 */
  invalidate(): void;
}

/** 能拿焦点的组件:得到焦点时在光标处放 CURSOR_MARKER,渲染器把硬件光标移到那里(输入法候选窗跟着它)。 */
export interface Focusable {
  focused: boolean;
}

/** 光标位置记号。是一段终端不显示的 APC 序列,宽度为零。 */
export const CURSOR_MARKER = "\x1b_pi:c\x07";

export class Container implements Component {
  children: Component[] = [];
  /** 画出的行就是各子组件的行依次接起来。只给行换色的子类也可以声明为真。 */
  readonly stacks: boolean = this.render === Container.prototype.render;

  /** 只给行换色的子类在这里换;滚动区逐个取子组件的行时也经过它。 */
  dress(lines: string[]): string[] {
    return lines;
  }
  addChild(component: Component): void {
    this.children.push(component);
  }
  removeChild(component: Component): void {
    const index = this.children.indexOf(component);
    if (index !== -1) this.children.splice(index, 1);
  }
  clear(): void {
    this.children = [];
  }
  invalidate(): void {
    for (const child of this.children) child.invalidate?.();
  }
  render(width: number): string[] {
    // 长会话里对话流有几千个子组件,每帧走一遍;flatMap 在这里慢三四倍。
    const lines: string[] = [];
    for (const child of this.children) for (const line of child.render(width)) lines.push(line);
    return lines;
  }
}

export class Spacer implements Component {
  constructor(private lines = 1) {}

  setLines(lines: number): void {
    this.lines = lines;
  }
  invalidate(): void {}
  rowCount(): number {
    return this.lines;
  }
  render(): string[] {
    return Array.from({ length: this.lines }, () => "");
  }
}

/** 一段折行的文字,左右和上下可以留白。每行补空格到满宽。 */
export class Text implements Component {
  private cache: { text: string; width: number; lines: string[] } | undefined;

  constructor(
    private text = "",
    private readonly paddingX = 1,
    private readonly paddingY = 1,
  ) {}

  setText(text: string): void {
    this.text = text;
  }
  invalidate(): void {
    this.cache = undefined;
  }
  render(width: number): string[] {
    if (this.cache?.text === this.text && this.cache.width === width) return this.cache.lines;
    const lines: string[] = [];
    if (this.text.trim()) {
      // 窄到放不下留白时,留白让位给内容。
      const margin = " ".repeat(Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2))));
      const inner = Math.max(1, width - margin.length * 2);
      const blank = Array.from({ length: this.paddingY }, () => " ".repeat(width));
      lines.push(...blank);
      for (const line of wrapTextWithAnsi(this.text.replace(/\t/g, "   "), inner)) {
        const padded = margin + line + margin;
        lines.push(padded + " ".repeat(Math.max(0, width - visibleWidth(padded))));
      }
      lines.push(...blank);
    }
    this.cache = { text: this.text, width, lines };
    return lines;
  }
}
