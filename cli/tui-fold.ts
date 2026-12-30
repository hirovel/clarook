// 能折起的输出:Ctrl+O 一次折起或展开全部;点一处只翻那一处,与全局相反。下一次全局切换把单独翻过的都收回来。
// 折叠只决定显示什么,全文始终留在节点里。

import { keyLabel } from "./keybindings.js";
import type { Block } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { stripTerminalSequences } from "./ui/index.js";

/** 一次调用的各块(调用行、改动预览、结果)同折同开,共用一个。 */
export class Fold {
  private readonly blocks: Block[] = [];
  private flipped = false;

  constructor(private readonly ctx: TuiContext) {
    ctx.view.folds.push(this);
  }

  get folded(): boolean {
    return this.ctx.view.foldResults !== this.flipped;
  }

  /**
   * 收进一块。heads 是它开头几行作标题:点标题折起或展开;closes 时只用来折起。正文里只有写着“还有几行”的那一行能点,
   * 点别处不动,双击选词时内容不会跑掉。
   */
  add(block: Block, heads = 0, closes = false): void {
    this.blocks.push(block);
    block.onClick = (row, width) =>
      ((row < heads && !(closes && this.folded)) ||
        (this.folded && isFoldMark(block.render(width)[row]))) &&
      this.flip(width);
  }

  /** 折与不折画出来一样时不算点到了什么。 */
  private flip(width: number): boolean {
    const drawn = () => this.blocks.map((block) => block.render(width).join("\n")).join("\n");
    const before = drawn();
    this.set(!this.flipped);
    if (drawn() !== before) return true;
    this.set(!this.flipped);
    return false;
  }

  private set(flipped: boolean): void {
    this.flipped = flipped;
    this.redraw();
  }

  /** 跟回全局的折叠状态。 */
  reset(): void {
    this.set(false);
  }

  redraw(): void {
    for (const block of this.blocks) block.invalidate();
  }
}

/** “… +42 lines · Ctrl+O”与附件的那一行:都以展开的按键收尾。 */
function isFoldMark(line: string | undefined): boolean {
  const mark = ` · ${keyLabel("app.tools.expand")}`;
  return line !== undefined && stripTerminalSequences(line).trimEnd().endsWith(mark);
}
