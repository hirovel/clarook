// /diff 的页面:几页并列,每页一列文件与改动行。光标只停在改动行、批注和说明上;在行上写的批注只在内存里。
// 每行怎么折行只在内容、宽度或批注变了时算一次,滚动与移动光标只取看得见的那几行。
import { hintLines, plural } from "./inspector-format.js";
import { K, keyLabel, listStep, pairLabel, pressed } from "./keybindings.js";
import { c, G, selectedText } from "./theme.js";
import type { NumberedLine } from "./tools/diff.js";
import { hangLine } from "./tui-block.js";
import { contentLine, hunkGap, lineDigits, numberedRow } from "./tui-format.js";
import {
  type Component,
  Input,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

export type DiffFile = {
  /** 真实路径:同一个文件在各页上靠它对上。 */
  path: string;
  /** 清过控制字符的路径,显示与引用都用它。 */
  name: string;
  /** 文件名那一行。 */
  head: string;
  /** 依次是带行号的改动段,或一句说明。 */
  body: (NumberedLine[][] | string)[];
  /** 这一页显示的是哪一版内容;写批注时才取。 */
  version: () => string | null | undefined;
};
/** 一页的正文:一行文字,或一个文件。改动行要按当时的宽度折行,画的时候才排版。 */
export type DiffPart = string | DiffFile;

export type DiffComment = {
  path: string;
  name: string;
  lines: readonly NumberedLine[];
  text: string;
  version: string | null | undefined;
  /** 写下之后文件又变了。 */
  older: boolean;
};
/** 一份会话的批注。halves 是写到一半离开的那几句,按位置记;回到同一行接着写。 */
export type DiffComments = {
  list: DiffComment[];
  halves: Map<string, string>;
};

export type DiffPage = {
  name: string;
  /** 内容没变时交回同一个数组:据此决定要不要重排。 */
  parts: () => readonly DiffPart[];
  /** 页签下面的一行。 */
  line?: (width: number) => string;
  /** 这一页自己的键;认得就返回 true。 */
  key?: (data: string) => boolean;
  open?: () => void;
  leave?: () => void;
};

const side = ({ kind }: NumberedLine) => (kind === "-" ? "old" : "new");

/** 行号与是哪一侧的:2-4 (new)。删行与增行都有时各写一段。 */
function lineRange(lines: readonly NumberedLine[]): string {
  return (["old", "new"] as const)
    .flatMap((which) => {
      const numbers = lines.filter((line) => side(line) === which).map(({ line }) => line);
      const [first, last] = [numbers[0], numbers.at(-1)];
      return first === undefined ? [] : `${first}${last === first ? "" : `-${last}`} (${which})`;
    })
    .join(", ");
}

/** 放进输入框的文字:位置、引用的原行、批注。同一个文件的放在一起,按行号排。 */
export function commentsText(comments: readonly DiffComment[]): string {
  const files = [...new Set(comments.map(({ path }) => path))];
  return [...comments]
    .sort(
      (a, b) =>
        files.indexOf(a.path) - files.indexOf(b.path) ||
        (a.lines[0]?.line ?? 0) - (b.lines[0]?.line ?? 0),
    )
    .map(({ name, lines, text, older }) => {
      // 删行与增行混在一起时,引用里要看得出哪行是哪种。
      const mixed = new Set(lines.map(side)).size > 1;
      return [
        `${name}:${lineRange(lines)}${older ? " · older version" : ""}`,
        ...lines.map((line) => `> ${mixed ? `${line.kind} ` : ""}${quoted(line.text)}`),
        text,
      ].join("\n");
    })
    .join("\n\n");
}
/** 引用只占一行:行里单独的回车不能把后半行变成引用之外的话。 */
const quoted = (text: string) => contentLine(text).replace(/\n/g, " ");

type Row = {
  lines: string[];
  /** 光标能停的行:重排之后靠它找回原来的位置。 */
  key?: object;
  file?: DiffFile;
  code?: NumberedLine;
  /** 同一段连续的改动行;选多行不跨段。 */
  hunk?: NumberedLine[];
  comment?: DiffComment;
};
type Layout = {
  parts: readonly DiffPart[];
  width: number;
  rows: Row[];
  /** 每行从第几个屏幕行开始;最后多一项是总行数。 */
  tops: number[];
  /** 每个文件名那一行的下标。 */
  files: number[];
};
type State = { layout?: Layout; cursor: number; offset: number; anchor?: number | undefined };

export class DiffView implements Component {
  private current: number;
  private readonly states: State[];
  private input: { field: Input; at: string; save: (text: string) => void } | undefined;
  /** 正文的宽度与高度,画的时候才知道。 */
  private width = 76;
  private page = 1;
  private hasFocus = false;

  constructor(
    private readonly pages: readonly DiffPage[],
    private readonly comments: DiffComments,
    private readonly host: {
      rows: () => number;
      changed: () => void;
      close: () => void;
      /** 重新核对批注说的那一版还是不是现在的内容。 */
      check: () => void;
      insert: () => void;
    },
    start = 0,
  ) {
    this.current = start;
    this.states = pages.map(() => ({ cursor: -1, offset: 0 }));
  }

  invalidate(): void {
    for (const state of this.states) delete state.layout;
  }
  get focused(): boolean {
    return this.hasFocus;
  }
  set focused(value: boolean) {
    this.hasFocus = value;
    if (this.input) this.input.field.focused = value;
  }

  private get state(): State {
    return this.states[this.current] as State;
  }
  private get shown(): DiffPage {
    return this.pages[this.current] as DiffPage;
  }

  // ---------- 排版 ----------

  private layout(): Layout {
    const { state, width } = this;
    const parts = this.shown.parts();
    const last = state.layout;
    if (last?.parts === parts && last.width === width) return last;
    const rows = this.rowsOf(parts, width);
    const tops = [0];
    for (const row of rows) tops.push((tops.at(-1) as number) + row.lines.length);
    const files = rows.flatMap((row, i) => (row.file && !row.key ? i : []));
    const next: Layout = { parts, width, rows, tops, files };
    state.layout = next;
    if (last?.parts !== parts) {
      state.anchor = undefined;
      state.offset = 0;
      state.cursor = rows.findIndex((row) => row.key);
      return next;
    }
    // 宽度或批注变了:光标跟着原来那一行,它在屏幕上的位置不动。
    const place = (index: number) => {
      const key = last.rows[index]?.key;
      const at = key ? rows.findIndex((row) => row.key === key) : -1;
      if (at >= 0) return at;
      let above = Math.min(index, rows.length - 1);
      while (above >= 0 && !rows[above]?.key) above--;
      return above >= 0 ? above : rows.findIndex((row) => row.key);
    };
    const before = last.tops[state.cursor] ?? 0;
    state.cursor = place(state.cursor);
    if (state.anchor !== undefined) state.anchor = place(state.anchor);
    state.offset += (tops[state.cursor] ?? 0) - before;
    return next;
  }

  private rowsOf(parts: readonly DiffPart[], width: number): Row[] {
    const rows: Row[] = [];
    const left = new Set(this.comments.list);
    const files = parts.filter((part) => typeof part !== "string");
    const codeOf = new Map(
      files.map((file) => [
        file,
        file.body.flatMap((each) => (typeof each === "string" ? [] : each.flat())),
      ]),
    );
    // 同一个文件可以在这一页上出现几次(暂存的与没暂存的):批注画在写它的那一处;
    // 那一处重读过就画在第一处有那几行的地方,都没有才放到第一处的文件名下面。
    const home = new Map<DiffComment, DiffFile>();
    for (const comment of left) {
      const same = files.filter(({ path }) => path === comment.path);
      const at =
        same.find((file) => codeOf.get(file)?.includes(comment.lines[0] as NumberedLine)) ??
        same.find((file) => findLines(codeOf.get(file) ?? [], comment.lines)) ??
        same[0];
      if (at) home.set(comment, at);
    }
    // 说明与改动行缩两格,给光标留位置;折行回到正文的列。
    const inner = Math.max(1, width - 2);
    const note = (comment: DiffComment, indent: number, where: string): Row => {
      left.delete(comment);
      const bar = `${" ".repeat(Math.min(indent, Math.max(0, inner - 20)))}${c.accent("┃")} `;
      const room = Math.max(1, inner - visibleWidth(bar));
      const text = `${where}${comment.text}${comment.older ? " · older version" : ""}`;
      return {
        lines: wrapTextWithAnsi(c.text(text), room).map((line) => bar + line),
        key: comment,
        comment,
      };
    };
    for (const part of parts) {
      if (typeof part === "string") {
        rows.push({ lines: hangLine(part, width) });
        continue;
      }
      rows.push({ lines: hangLine(part.head, width), file: part });
      const placed = new Map<NumberedLine, DiffComment[]>();
      const mine = [...left].filter((comment) => home.get(comment) === part);
      if (mine.length) {
        const code = codeOf.get(part) ?? [];
        for (const comment of mine) {
          const at = findLines(code, comment.lines);
          if (at) placed.set(at, [...(placed.get(at) ?? []), comment]);
          // 这一页上没有那几行了:放在文件名下面,写明说的是哪一行。
          else rows.push(note(comment, 0, `line ${lineRange(comment.lines)}: `));
        }
      }
      const empty = part.body.every((each) => typeof each !== "string" && !each.flat().length);
      for (const each of empty ? ["Empty file."] : part.body) {
        if (typeof each === "string") {
          rows.push({ lines: wrapTextWithAnsi(c.subtle(each), inner), key: {}, file: part });
          continue;
        }
        const digits = lineDigits(each);
        each.forEach((hunk, i) => {
          if (i > 0) rows.push({ lines: [`  ${hunkGap(digits)}`] });
          for (const code of hunk) {
            const lines = hangLine(
              numberedRow(code, digits).replace(/\n/g, " "),
              inner,
              digits + 3,
            );
            rows.push({ lines, key: code, file: part, code, hunk });
            for (const comment of placed.get(code) ?? []) rows.push(note(comment, digits + 3, ""));
          }
        });
      }
    }
    if (left.size) {
      rows.push({ lines: [""] }, { lines: [c.subtle("Comments on files not listed here")] });
      for (const comment of [...left])
        rows.push(note(comment, 0, `${comment.name}:${lineRange(comment.lines)}: `));
    }
    return rows;
  }

  render(width: number): string[] {
    this.width = Math.max(1, width - 4);
    const { width: inner, state } = this;
    const layout = this.layout();
    const { rows, tops } = layout;
    const count = this.comments.list.length;
    const title = [
      ...this.pages.map((page, i) =>
        i === this.current ? selectedText(`[${page.name}]`) : c.muted(` ${page.name} `),
      ),
      count
        ? c.notice(` ${plural(count, "comment")}`)
        : c.subtle(` ${keyLabel("tui.input.tab")} switches`),
    ].join(" ");
    const entry = this.input
      ? [
          c.text(truncateToWidth(`Comment on ${this.input.at}`, inner)),
          ...this.input.field.render(inner),
        ]
      : [];
    const total = tops.at(-1) as number;
    // 位置按总行数占位,页脚的行数就不随滚动变。
    const footer = (at: number) =>
      hintLines(
        [`${String(at).padStart(String(total).length)}/${total}`, ...this.hints(layout)].join(
          " · ",
        ),
        inner,
      );
    const height = Math.max(6, this.host.rows() - 1);
    const page = Math.max(1, height - 2 - entry.length - footer(total).length);
    // 写批注时下面多出输入行,窗口也可能变矮:光标那一行仍要看得见。
    if (page !== this.page) {
      this.page = page;
      this.reveal(layout);
    }
    this.scroll(layout, 0);
    const { offset } = state;
    const end = Math.min(offset + page, total);
    const [low, high] = this.range();
    const visible: string[] = [];
    for (let i = rowAt(tops, offset); i < rows.length && (tops[i] as number) < end; i++) {
      const { lines, key, code } = rows[i] as Row;
      const top = tops[i] as number;
      const picked = state.anchor !== undefined && code && i >= low && i <= high;
      for (let at = Math.max(top, offset); at < Math.min(tops[i + 1] as number, end); at++) {
        const line = lines[at - top] as string;
        // 一行比一屏还高时,记号跟到看得见的第一行。
        const first = at === top || at === offset;
        const mark =
          i === state.cursor && first ? selectedText(G.cursor) : picked ? c.accent("┃") : " ";
        visible.push(key ? ` ${mark} ${line}` : line && ` ${line}`);
      }
    }
    return [
      ` ${truncateToWidth(c.bold(title), inner)}`,
      this.shown.line ? ` ${this.shown.line(inner)}` : "",
      ...visible,
      ...entry.map((line) => ` ${line}`),
      ...footer(end).map((line) => ` ${c.subtle(line)}`),
    ];
  }

  private hints(layout: Layout): string[] {
    if (this.input) return [`${K.submit} save`, `${K.esc} back to the changes`];
    const picking = this.state.anchor !== undefined;
    const picked = this.picked(layout).length;
    const count = this.comments.list.length;
    const comment = `${keyLabel("app.diff.comment")} comment`;
    return [
      ...(layout.files.length > 1
        ? [`${pairLabel("app.diff.nextFile", "app.diff.previousFile")} file`]
        : []),
      ...(picking
        ? [`${K.move} extend`, `${comment} on ${plural(picked, "line")}`]
        : picked
          ? [comment, `${keyLabel("app.diff.range")} range`]
          : []),
      ...(this.removable(layout) ? [`${keyLabel("app.diff.removeComment")} delete comment`] : []),
      ...(count ? [`${keyLabel("app.diff.insertComments")} put ${count} in the input`] : []),
      `${K.page} scroll`,
      `${K.esc} ${picking ? "cancel" : "back"}`,
    ];
  }

  // ---------- 光标 ----------

  /** 选中的行,含两端;没有在选多行时就是光标那一行。 */
  private range(): [number, number] {
    const { cursor, anchor = cursor } = this.state;
    return [Math.min(cursor, anchor), Math.max(cursor, anchor)];
  }

  /** 光标可以留在画面外(滚过去看末尾的说明):这时不能对着看不见的行写或删。 */
  private onScreen({ tops }: Layout): boolean {
    const { cursor, offset } = this.state;
    return (
      cursor >= 0 &&
      (tops[cursor + 1] as number) > offset &&
      (tops[cursor] as number) < offset + this.page
    );
  }

  /** 要批注的改动行。 */
  private picked(layout: Layout): Row[] {
    if (!this.onScreen(layout)) return [];
    const [low, high] = this.range();
    return layout.rows.slice(low, high + 1).filter((row) => row.code);
  }

  private scroll({ tops }: Layout, by: number): boolean {
    const { state } = this;
    const before = state.offset;
    const bottom = Math.max(0, (tops.at(-1) as number) - this.page);
    state.offset = Math.max(0, Math.min(bottom, before + by));
    return state.offset !== before;
  }

  /** 滚到光标那一行整行可见。比一屏还高的行从走进来的那一头看起,那一头已经看得见就不动。 */
  private reveal({ rows, tops }: Layout, up = false): void {
    const { state } = this;
    const { cursor } = state;
    if (cursor < 0) return;
    let top = tops[cursor] as number;
    const bottom = tops[cursor + 1] as number;
    if (bottom - top > this.page) {
      const edge = up ? bottom - 1 : top;
      if (edge < state.offset || edge >= state.offset + this.page)
        state.offset = up ? bottom - this.page : top;
      return;
    }
    if (bottom > state.offset + this.page) state.offset = bottom - this.page;
    // 往上走到文件的第一行时,上面的文件名也要看得见。
    for (let i = cursor - 1; up && i >= 0 && !rows[i]?.key; i--)
      if (bottom - (tops[i] as number) <= this.page) top = tops[i] as number;
    state.offset = Math.min(state.offset, top);
  }

  private move(layout: Layout, step: number): void {
    const { state } = this;
    const { rows, tops } = layout;
    const { cursor, anchor } = state;
    const total = tops.at(-1) as number;
    // 选多行时不离开起点所在的那一段。
    const usable = (i: number) =>
      Boolean(rows[i]?.key) && (anchor === undefined || rows[i]?.hunk === rows[anchor]?.hunk);
    const closest = (at: number) => {
      for (let by = 0; by < rows.length; by++) {
        if (usable(at - by)) return at - by;
        if (usable(at + by)) return at + by;
      }
      return cursor;
    };
    if (Math.abs(step) === 1) {
      // 光标那一行还有没看到的部分:先滚过去。
      const hidden =
        cursor >= 0 &&
        (step > 0
          ? (tops[cursor + 1] as number) > state.offset + this.page
          : (tops[cursor] as number) < state.offset);
      let next = cursor + step;
      while (next >= 0 && next < rows.length && !usable(next)) next += step;
      if (cursor < 0 || hidden || !usable(next)) this.scroll(layout, step);
      else {
        state.cursor = next;
        this.reveal(layout, step < 0);
      }
      return;
    }
    const from = Math.min(
      Math.max(tops[Math.max(0, cursor)] as number, state.offset),
      state.offset + this.page - 1,
    );
    const before = state.offset;
    const far = !Number.isFinite(step);
    // 已经到头或直接去两端:光标走到第一行或最后一行。
    const moved = this.scroll(layout, far ? Math.sign(step) * total : step) && !far;
    const target = moved ? from + state.offset - before : step < 0 ? 0 : total - 1;
    state.cursor = closest(rowAt(tops, Math.max(0, target)));
    if (anchor !== undefined) this.reveal(layout, step < 0);
  }

  private jump({ rows, tops, files }: Layout, by: 1 | -1): void {
    const { state } = this;
    const now = files.filter((at) => at <= state.cursor).length - 1;
    const at = files[Math.min(files.length - 1, Math.max(0, now + by))];
    if (at === undefined) return;
    let first = at;
    while (!rows[first]?.key) first++;
    state.anchor = undefined;
    state.cursor = first;
    state.offset = tops[at] as number;
  }

  // ---------- 批注 ----------

  /** x 会删掉的那条:光标停着的批注,或光标那一行下面的最后一条。 */
  private removable(layout: Layout): DiffComment | undefined {
    if (!this.onScreen(layout)) return undefined;
    const { rows } = layout;
    const at = this.state.cursor;
    let found = rows[at]?.comment;
    if (rows[at]?.code) for (let i = at + 1; rows[i]?.comment; i++) found = rows[i]?.comment;
    return found;
  }

  private commented(): void {
    this.host.check();
    // 宽度对不上就会按新的批注重排,而光标仍能从旧的排版里找回。
    for (const state of this.states)
      if (state.layout) state.layout = { ...state.layout, width: -1 };
  }

  private write(layout: Layout): void {
    const picked = this.picked(layout);
    const file = picked[0]?.file;
    if (!file) return;
    const lines = picked.map((row) => row.code as NumberedLine);
    const at = `${file.name}:${lineRange(lines)}`;
    const field = new Input();
    field.focused = this.hasFocus;
    const half = this.comments.halves.get(at);
    if (half) {
      field.setValue(half);
      field.handleInput("\x05");
    }
    this.input = {
      field,
      at,
      save: (text) =>
        this.comments.list.push({
          path: file.path,
          name: file.name,
          lines,
          text,
          version: file.version(),
          older: false,
        }),
    };
    field.onEscape = () => {
      this.input = undefined;
    };
    field.onSubmit = (value) => {
      const text = value.trim();
      if (text) this.input?.save(text);
      this.comments.halves.delete(at);
      this.input = undefined;
      this.state.anchor = undefined;
      this.commented();
    };
  }

  private type(input: NonNullable<DiffView["input"]>, data: string): void {
    const { field } = input;
    field.handleInput(data);
    if (this.input !== input) return;
    // 粘贴或输入法带进来的控制字符与双向字符写成看得见的样子。
    const value = field.getValue();
    const clean = quoted(value);
    if (clean !== value) {
      field.setValue(clean);
      field.handleInput("\x05");
    }
    if (clean) this.comments.halves.set(input.at, clean);
    else this.comments.halves.delete(input.at);
  }

  handleInput(data: string): void {
    this.act(data);
    this.host.changed();
  }

  private act(data: string): void {
    if (this.input) {
      this.type(this.input, data);
      return;
    }
    const { state } = this;
    if (pressed(data, "tui.select.cancel")) {
      if (state.anchor !== undefined) state.anchor = undefined;
      else this.host.close();
      return;
    }
    const next = pressed(data, "tui.input.tab");
    if (next || pressed(data, "app.view.cycleBack")) {
      this.shown.leave?.();
      this.current = (this.current + (next ? 1 : this.pages.length - 1)) % this.pages.length;
      this.shown.open?.();
      this.commented();
      return;
    }
    if (this.shown.key?.(data)) return;
    const layout = this.layout();
    const step = listStep(data, this.page);
    if (step !== undefined) this.move(layout, step);
    else if (pressed(data, "app.diff.nextFile")) this.jump(layout, 1);
    else if (pressed(data, "app.diff.previousFile")) this.jump(layout, -1);
    else if (pressed(data, "app.diff.range")) {
      if (state.anchor !== undefined) state.anchor = undefined;
      else if (this.picked(layout).length) state.anchor = state.cursor;
    } else if (pressed(data, "app.diff.comment")) this.write(layout);
    else if (pressed(data, "app.diff.removeComment")) {
      const found = this.removable(layout);
      if (!found) return;
      this.comments.list = this.comments.list.filter((comment) => comment !== found);
      this.commented();
    } else if (pressed(data, "app.diff.insertComments") && this.comments.list.length)
      this.host.insert();
  }
}

/** 批注说的那几行在这个文件现在的哪里:同一侧、同一行号、同样的文字。返回最后一行。 */
function findLines(
  code: readonly NumberedLine[],
  lines: readonly NumberedLine[],
): NumberedLine | undefined {
  const same = (a: NumberedLine | undefined, b: NumberedLine) =>
    a?.line === b.line && a.text === b.text && side(a) === side(b);
  const at = code.findIndex((_, i) => lines.every((line, n) => same(code[i + n], line)));
  return at < 0 ? undefined : code[at + lines.length - 1];
}

/** 第 line 个屏幕行属于哪一行。 */
function rowAt(tops: readonly number[], line: number): number {
  let low = 0;
  let high = tops.length - 2;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if ((tops[middle] as number) <= line) low = middle;
    else high = middle - 1;
  }
  return Math.max(0, low);
}
