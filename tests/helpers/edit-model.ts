// 编辑动作的朴素模型:一整个字符串、一个光标、一叠快照。单行输入框与多行编辑器都拿它核对。
// 它不分行存、不缓存、不管显示,所以每个动作只有一两行;被测代码的结果必须与它相同。
import { graphemes, visibleWidth } from "../../cli/ui/text.js";

/** 字母数字连成的词,或一串符号。汉字没有空格,另外按词典分。 */
const LATIN = "(?:(?!\\p{Script=Han})[\\p{L}\\p{M}\\p{N}_])+";
const SYMBOLS = "[^\\p{L}\\p{M}\\p{N}_\\s]+";
const UNIT = `(?:\\p{Script=Han}+|${LATIN}|${SYMBOLS})?`;
/** 光标左边的一个词,连同其后的空白;右边同理。 */
const WORD_BEFORE = new RegExp(`(${UNIT})(\\s*)$`, "u");
const WORD_AFTER = new RegExp(`^(\\s*)(${UNIT})`, "u");
const chinese = new Intl.Segmenter("zh", { granularity: "word" });
const wordsOf = (text: string): string[] =>
  /^\p{Script=Han}/u.test(text)
    ? Array.from(chinese.segment(text), (each) => each.segment)
    : [text];

export type EditAction =
  | { type: string }
  | { paste: string }
  | "left"
  | "right"
  | "home"
  | "end"
  | "wordLeft"
  | "wordRight"
  | "backspace"
  | "delete"
  | "killWordLeft"
  | "killWordRight"
  | "killToStart"
  | "killToEnd"
  | "yank"
  | "yankPop"
  | "undo"
  | "up"
  | "down"
  | "pageUp"
  | "pageDown"
  | "newLine";

const ESC = "\x1b";
/** 动作对应的一段终端输入。 */
export function bytesOf(action: EditAction): string {
  if (typeof action === "object")
    return "type" in action ? action.type : `${ESC}[200~${action.paste}${ESC}[201~`;
  return {
    left: `${ESC}[D`,
    right: `${ESC}[C`,
    home: `${ESC}[H`,
    end: `${ESC}[F`,
    wordLeft: `${ESC}b`,
    wordRight: `${ESC}f`,
    backspace: "\x7f",
    delete: `${ESC}[3~`,
    killWordLeft: "\x17",
    killWordRight: `${ESC}d`,
    killToStart: "\x15",
    killToEnd: "\x0b",
    yank: "\x19",
    yankPop: `${ESC}y`,
    undo: "\x1f",
    up: `${ESC}[A`,
    down: `${ESC}[B`,
    pageUp: `${ESC}[5~`,
    pageDown: `${ESC}[6~`,
    newLine: "\n",
  }[action];
}

export class EditModel {
  text = "";
  at = 0;
  private readonly past: { text: string; at: number }[] = [];
  private readonly killed: string[] = [];
  private last: "type" | "kill" | "yank" | undefined;
  /** 连续上下移动时想停的屏幕列。 */
  private goal: number | undefined;

  constructor(
    /** 多行编辑器给出折行办法与一页的行数;单行输入框不给。 */
    private readonly rows?: (line: string) => { start: number; end: number }[],
    private readonly page = 0,
  ) {}

  private get lineStart(): number {
    return this.at === 0 ? 0 : this.text.lastIndexOf("\n", this.at - 1) + 1;
  }
  private get lineEnd(): number {
    const end = this.text.indexOf("\n", this.at);
    return end < 0 ? this.text.length : end;
  }
  private replace(from: number, to: number, text: string): void {
    this.past.push({ text: this.text, at: this.at });
    this.text = this.text.slice(0, from) + text + this.text.slice(to);
    this.at = from + text.length;
  }
  private kill(from: number, to: number): void {
    if (from === to) return;
    const text = this.text.slice(from, to);
    const joined = this.last === "kill" ? this.killed.pop() : undefined;
    this.killed.push(to === this.at ? text + (joined ?? "") : (joined ?? "") + text);
    this.replace(from, to, "");
    this.last = "kill";
  }
  /** 光标左右各一个单位(字素或词)的边界。行首往左、行尾往右时,单位是那个换行。 */
  private before(word: boolean): number {
    const line = this.text.slice(this.lineStart, this.at);
    if (!line) return Math.max(0, this.at - 1);
    const [, name = "", gap = ""] = WORD_BEFORE.exec(line) ?? [];
    const unit = word
      ? wordsOf(name).at(-1) + gap
      : ([...graphemes.segment(line)].at(-1)?.segment ?? "");
    return this.at - unit.length;
  }
  private after(word: boolean): number {
    const line = this.text.slice(this.at, this.lineEnd);
    if (!line) return Math.min(this.text.length, this.at + 1);
    const [, gap = "", name = ""] = WORD_AFTER.exec(line) ?? [];
    const unit = word ? gap + wordsOf(name)[0] : ([...graphemes.segment(line)][0]?.segment ?? "");
    return this.at + unit.length;
  }

  /** 全文折成的视觉行,各记起止位置;last 表示它是这一逻辑行的最后一段。 */
  visualRows(): { start: number; end: number; last: boolean }[] {
    let offset = 0;
    return this.text.split("\n").flatMap((line) => {
      const from = offset;
      offset += line.length + 1;
      const rows = this.rows?.(line) ?? [{ start: 0, end: line.length }];
      return rows.map((row, i) => ({
        start: from + row.start,
        end: from + row.end,
        last: i === rows.length - 1,
      }));
    });
  }
  cursorRow(): number {
    return this.visualRows().findIndex(
      (row) => this.at >= row.start && (this.at < row.end || (row.last && this.at === row.end)),
    );
  }
  private vertical(delta: number, clamp: boolean): void {
    const rows = this.visualRows();
    const from = this.cursorRow();
    const wanted = from + delta;
    // 已经在全文开头时上键不动,想停的列也留着。
    if (!clamp && wanted < 0 && this.at === 0) return;
    if (!clamp && wanted < 0) this.at = this.lineStart;
    else if (!clamp && wanted >= rows.length) this.at = this.lineEnd;
    else {
      const target = rows[Math.max(0, Math.min(rows.length - 1, wanted))] as (typeof rows)[number];
      if (target === rows[from]) return;
      const source = rows[from] as (typeof rows)[number];
      const goal = this.goal ?? visibleWidth(this.text.slice(source.start, this.at));
      // 停在那一列,或它左边最近的字界。折行处的那一列属于下一段,所以不是最后一段时停在末字之前。
      let start = target.start;
      for (const { segment } of graphemes.segment(this.text.slice(target.start, target.end))) {
        const next = start + segment.length;
        if (visibleWidth(this.text.slice(target.start, next)) > goal) break;
        if (next === target.end && !target.last) break;
        start = next;
      }
      this.at = start;
      this.goal = goal;
      return;
    }
    this.goal = undefined;
  }

  run(action: EditAction): void {
    const last = this.last;
    if (typeof action === "object") {
      if ("type" in action) {
        // 连续打字是一步撤销,空白另起一步。
        const at = this.at + action.type.length;
        const text = this.text.slice(0, this.at) + action.type + this.text.slice(this.at);
        if (/\s/.test(action.type) || last !== "type")
          this.past.push({ text: this.text, at: this.at });
        [this.text, this.at, this.last] = [text, at, "type"];
      } else {
        const plain = action.paste.replace(/\t/g, "    ");
        const text = this.rows ? plain.replace(/\r\n?/g, "\n") : plain.replace(/[\r\n]/g, "");
        const glued = /\w$/.test(this.text.slice(this.lineStart, this.at)) && /^[/~.]/.test(text);
        this.replace(this.at, this.at, this.rows && glued ? ` ${text}` : text);
        this.last = undefined;
      }
      this.goal = undefined;
      return;
    }
    if (action === "up" || action === "down" || action === "pageUp" || action === "pageDown") {
      const down = action === "down" || action === "pageDown";
      const page = action.startsWith("page");
      this.vertical((down ? 1 : -1) * (page ? this.page : 1), page);
      this.last = undefined;
      return;
    }
    const { at: start, text: original } = this;
    const kills = action.startsWith("kill");
    if (kills) {
      const [from, to] = {
        killWordLeft: [this.before(true), this.at],
        killWordRight: [this.at, this.after(true)],
        killToStart: [this.at === this.lineStart ? this.before(false) : this.lineStart, this.at],
        killToEnd: [this.at, this.at === this.lineEnd ? this.after(false) : this.lineEnd],
      }[action as "killToEnd"] as [number, number];
      this.kill(from, to);
    } else if (action === "yank") {
      const text = this.killed.at(-1);
      if (text) this.replace(this.at, this.at, text);
      if (text) this.last = "yank";
    } else if (action === "yankPop") {
      if (last !== "yank" || this.killed.length < 2) return;
      const pasted = this.killed.pop() as string;
      this.killed.unshift(pasted);
      this.replace(this.at - pasted.length, this.at, this.killed.at(-1) as string);
    } else if (action === "undo") {
      const snapshot = this.past.pop();
      if (!snapshot) return;
      Object.assign(this, snapshot);
      this.last = undefined;
    } else {
      if (action === "backspace" && this.at > 0) this.replace(this.before(false), this.at, "");
      else if (action === "delete" && this.at < this.text.length) {
        const to = this.after(false);
        this.replace(this.at, to, "");
      } else if (action === "newLine") this.replace(this.at, this.at, "\n");
      else if (action === "left") this.at = this.before(false);
      else if (action === "right") this.at = this.after(false);
      else if (action === "home") this.at = this.lineStart;
      else if (action === "end") this.at = this.lineEnd;
      else if (action === "wordLeft") this.at = this.before(true);
      else if (action === "wordRight") this.at = this.after(true);
      // 单行输入框在行首行尾按词移动什么也不做,打字的撤销分组不被打断。
      if (!this.rows && action.startsWith("word") && this.at === start) return;
      this.last = undefined;
    }
    // 什么也没变就仍记着想停的列;Home、End 与在末尾按右键是明说要停在这里。
    const stays = ["home", "end", "right"].includes(action);
    if (stays || this.at !== start || this.text !== original) this.goal = undefined;
  }
}
