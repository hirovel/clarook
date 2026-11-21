// 单行输入与多行编辑器共用的编辑部件:按词移动、剪切环。
import { graphemes } from "./text.js";

const words = new Intl.Segmenter(undefined, { granularity: "word" });
const PUNCTUATION = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;
const PUNCTUATION_ALL = new RegExp(PUNCTUATION, "g");
export const isWhitespace = (text: string): boolean => /\s/.test(text);

export interface WordOptions {
  /** 代替缺省的按词切分,用于把粘贴占位这样的整段当成一个单位。 */
  segment?: (text: string) => Iterable<Intl.SegmentData>;
  /** 这一段是不是不可分的整体。 */
  isAtomic?: (segment: string) => boolean;
}

type Kind = "space" | "atomic" | "word" | "other";
function kindOf(part: Intl.SegmentData, options: WordOptions | undefined): Kind {
  if (options?.isAtomic?.(part.segment)) return "atomic";
  if (isWhitespace(part.segment)) return "space";
  return part.isWordLike ? "word" : "other";
}

/** 光标向左跳一个词之后的位置。先越过空白;词内遇到标点就停在标点之后;一串符号算一个单位。 */
export function wordBackward(text: string, cursor: number, options?: WordOptions): number {
  if (cursor <= 0) return 0;
  const before = text.slice(0, cursor);
  const parts = [...(options?.segment?.(before) ?? words.segment(before))];
  let at = cursor;
  const last = () => parts[parts.length - 1] as Intl.SegmentData;
  while (parts.length && kindOf(last(), options) === "space")
    at -= (parts.pop() as Intl.SegmentData).segment.length;
  if (!parts.length) return at;
  const kind = kindOf(last(), options);
  if (kind === "atomic") return at - last().segment.length;
  if (kind === "word") {
    const segment = last().segment;
    const marks = [...segment.matchAll(PUNCTUATION_ALL)];
    const mark = marks[marks.length - 1];
    return at - (mark ? segment.length - (mark.index + mark[0].length) : segment.length);
  }
  while (parts.length && kindOf(last(), options) === "other")
    at -= (parts.pop() as Intl.SegmentData).segment.length;
  return at;
}

/** 光标向右跳一个词之后的位置。 */
export function wordForward(text: string, cursor: number, options?: WordOptions): number {
  if (cursor >= text.length) return text.length;
  const after = text.slice(cursor);
  const parts = [...(options?.segment?.(after) ?? words.segment(after))];
  let at = cursor;
  let i = 0;
  while (i < parts.length && kindOf(parts[i] as Intl.SegmentData, options) === "space")
    at += (parts[i++] as Intl.SegmentData).segment.length;
  const first = parts[i];
  if (!first) return at;
  const kind = kindOf(first, options);
  if (kind === "atomic") return at + first.segment.length;
  if (kind === "word") return at + (PUNCTUATION.exec(first.segment)?.index ?? first.segment.length);
  while (i < parts.length && kindOf(parts[i] as Intl.SegmentData, options) === "other")
    at += (parts[i++] as Intl.SegmentData).segment.length;
  return at;
}

/** 光标前一个字素的长度(UTF-16 单元数)。 */
export function graphemeBefore(text: string, cursor: number): number {
  let last = 0;
  for (const { segment } of graphemes.segment(text.slice(0, cursor))) last = segment.length;
  return last;
}
/** 光标处那个字素的长度。 */
export function graphemeAfter(text: string, cursor: number): number {
  for (const { segment } of graphemes.segment(text.slice(cursor))) return segment.length;
  return 0;
}

/** Emacs 式剪切环:连续的剪切并成一条;粘贴后可以轮换到更早的条目。 */
export class KillRing {
  private readonly ring: string[] = [];

  /** accumulate 为真时并入上一条;prepend 表示向左删出来的文字接在前面。 */
  push(text: string, options: { prepend: boolean; accumulate: boolean }): void {
    if (!text) return;
    const last = options.accumulate ? this.ring.pop() : undefined;
    this.ring.push(last === undefined ? text : options.prepend ? text + last : last + text);
  }
  peek(): string | undefined {
    return this.ring[this.ring.length - 1];
  }
  rotate(): void {
    if (this.ring.length > 1) this.ring.unshift(this.ring.pop() as string);
  }
  get length(): number {
    return this.ring.length;
  }
}

/** 输入里有没有控制字符(不该当作文字插入的)。 */
export function hasControlChars(data: string): boolean {
  for (const char of data) {
    const code = char.charCodeAt(0);
    if (code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}
