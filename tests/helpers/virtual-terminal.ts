// 虚拟终端:实现界面底座的 Terminal 接口,把输出喂进 xterm 无头模拟器,还原成屏幕文本。
// 让 TUI 的整条渲染管线(组件 → 差分渲染 → ANSI → 终端状态)在没有 TTY 的环境里可验证。

import * as headless from "@xterm/headless";
import type { ProgramStatus } from "../../cli/program-status.js";
import type { Terminal } from "../../cli/ui/index.js";

// 该包是 CJS/UMD 发行,ESM 下具名导出可能挂在 default 上,两种形态都接住。
const XTerm: typeof headless.Terminal = (
  (headless as unknown as { default?: typeof headless }).default ?? headless
).Terminal;

export class VirtualTerminal implements Terminal {
  private xterm: headless.Terminal;
  private onInput: ((data: string) => void) | undefined;
  private pending: Promise<void>[] = [];
  /** 给了就与真终端一样:启动时发查询,应答不往下传。 */
  program?: ProgramStatus;
  /** 原始 ANSI 输出,供 HTML 预览。 */
  readonly raw: string[] = [];

  constructor(
    private cols = 100,
    private rowCount = 40,
  ) {
    this.xterm = new XTerm({ cols, rows: rowCount, allowProposedApi: true });
  }

  start(onInput: (data: string) => void): void {
    this.onInput = onInput;
    const query = this.program?.query();
    if (query) this.write(query);
  }
  stop(): void {}
  drainInput(): Promise<void> {
    return Promise.resolve();
  }
  write(data: string): void {
    this.raw.push(data);
    this.pending.push(new Promise<void>((r) => this.xterm.write(data, r)));
  }
  get columns(): number {
    return this.cols;
  }
  get rows(): number {
    return this.rowCount;
  }
  /** 在同一终端实例调整窗口,保留缓冲区与输入连接。 */
  resize(columns: number, rows: number): void {
    this.cols = columns;
    this.rowCount = rows;
    this.xterm.resize(columns, rows);
  }
  get kittyProtocolActive(): boolean {
    return false;
  }
  moveBy(lines: number): void {
    if (lines < 0) this.write(`\x1b[${-lines}A`);
    else if (lines > 0) this.write(`\x1b[${lines}B`);
  }
  hideCursor(): void {
    this.write("\x1b[?25l");
  }
  showCursor(): void {
    this.write("\x1b[?25h");
  }
  clearLine(): void {
    this.write("\x1b[2K");
  }
  clearFromCursor(): void {
    this.write("\x1b[0J");
  }
  clearScreen(): void {
    this.write("\x1b[2J\x1b[H");
  }
  /** 终端标题的历史(OSC 2 的等价物),验证标题跟状态用。 */
  readonly titles: string[] = [];
  setTitle(title: string): void {
    this.titles.push(title);
  }

  /** 模拟按键输入。 */
  feed(data: string): void {
    if (this.program?.answer(data)) return;
    this.onInput?.(data);
  }

  /** 等待模拟器消化全部输出,返回可见屏幕文本(去尾部空行)。 */
  async screen(): Promise<string[]> {
    await Promise.all(this.pending);
    this.pending = [];
    const buf = this.xterm.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buf.length; y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
    while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
    return lines;
  }

  /**
   * 可见屏幕的每一格:字符、样式与占的列数。没有字的格子,样式只记看得见的反显与背景色。
   * all 为真时连同滚出屏幕的部分,从最早的一行起。
   */
  async cells(all = false): Promise<ScreenCell[][]> {
    await Promise.all(this.pending);
    this.pending = [];
    const buf = this.xterm.buffer.active;
    return Array.from({ length: all ? buf.length : this.rowCount }, (_, y) => {
      const line = buf.getLine(all ? y : buf.viewportY + y);
      return Array.from({ length: this.cols }, (_, x) => {
        const cell = line?.getCell(x);
        if (!cell) return { chars: " ", style: "0:-1", width: 1 };
        const chars = cell.getChars() || " ";
        const background = `${cell.getBgColorMode()}:${cell.getBgColor()}`;
        const style =
          chars === " "
            ? `${cell.isInverse() ? "v" : ""}${background}`
            : [
                cell.isBold() ? "b" : "",
                cell.isDim() ? "d" : "",
                cell.isItalic() ? "i" : "",
                cell.isUnderline() ? "u" : "",
                cell.isInverse() ? "v" : "",
                cell.isStrikethrough() ? "s" : "",
                `${cell.getFgColorMode()}:${cell.getFgColor()}`,
                background,
              ].join(",");
        return { chars, style, width: cell.getWidth() };
      });
    });
  }
  /** 光标所在的列与行,从 0 起;line 连同滚出屏幕的行数。先等 cells() 或 screen(),输出才已经消化完。 */
  get cursor(): { x: number; y: number; line: number } {
    const buf = this.xterm.buffer.active;
    return { x: buf.cursorX, y: buf.cursorY, line: buf.baseY + buf.cursorY };
  }

  /** 可见屏幕的快照:每行一个字符串,样式变化处写成 {样式},外加光标位置。用来比较两块屏幕。 */
  async snapshot(): Promise<{ rows: string[]; cursor: string }> {
    const rows = (await this.cells()).map(describeCells);
    return { rows, cursor: `${this.cursor.x},${this.cursor.y}` };
  }
}

export interface ScreenCell {
  chars: string;
  style: string;
  /** 宽字符的前半格是 2,后半格是 0。 */
  width: number;
}
/** 一行格子写成字符串:样式变化处写成 {样式},行尾没有样式的空白去掉。 */
export function describeCells(cells: readonly ScreenCell[]): string {
  let out = "";
  let style = "";
  for (const cell of cells) {
    if (cell.width === 0) continue;
    if (cell.style !== style) {
      out += `{${cell.style}}`;
      style = cell.style;
    }
    out += cell.chars;
  }
  return out.replace(/(\{0:-1\})?\s+$/, "");
}

/** 去掉 ANSI 序列,便于内容断言。 */
export function stripAnsi(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 终端控制序列
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b_[^\x07]*\x07|\x1b\][^\x07]*\x07/g, "");
}
