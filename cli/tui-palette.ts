// 命令面板(Ctrl+P):一个模糊搜索框统一命令、模型、技能、模板、登录。
// 与 / 补全并存:补全是"我知道要敲什么",面板是"我忘了叫什么"。不画框;↑↓ 选,Enter 定,Esc 关。

import { K, keyLabel, pressed } from "./keybindings.js";
import { c, G, selectedText } from "./theme.js";
import { printableInput } from "./tui-format.js";
import {
  type Component,
  fuzzyFilter,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

export type PaletteKind =
  | "command"
  | "model"
  | "skill"
  | "template"
  | "login"
  | "setting"
  | "session"
  | "input";

export type PaletteItem = {
  kind: PaletteKind;
  label: string;
  note?: string;
  /** 仅在选中行的详情区显示。 */
  details?: string;
  /** 选中后做什么。 */
  run(): void;
};

const KIND_TAG: Record<PaletteKind, string> = {
  command: "cmd",
  model: "model",
  skill: "skill",
  template: "tmpl",
  login: "login",
  setting: "set",
  session: "session",
  // 整个列表都是同一种,不写标签。
  input: "",
};

/** 只限制可见行,不能删掉用户仍可浏览的匹配结果。 */
const PALETTE_ROWS = 10;

/**
 * 文字页的偏移:渲染时按剩余行数定页长并夹住位置;PgUp/PgDn 整页、↑/↓ 一行,按键时按上一帧的总行数夹住。
 * 选单详情区、快捷键帮助、textReview 文字页与 /tasks 的结果和日志页共用。
 */
export class DetailPager {
  offset = 0;
  private page = 1;
  private total = 0;

  /** 定下这一帧的总行数与页长,夹住位置,返回可见的一页。 */
  fit(lines: readonly string[], page: number): string[] {
    this.total = lines.length;
    this.page = page;
    this.offset = Math.min(this.offset, Math.max(0, this.total - page));
    return lines.slice(this.offset, this.offset + page);
  }

  /** 翻页提示里的“页尾/总行数”。 */
  get position(): string {
    return `${Math.min(this.offset + this.page, this.total)}/${this.total}`;
  }

  /** PgUp/PgDn 翻一页;认得这个键就返回 true。 */
  scroll(data: string): boolean {
    if (pressed(data, "tui.select.pageUp")) this.offset = Math.max(0, this.offset - this.page);
    else if (pressed(data, "tui.select.pageDown"))
      this.offset = Math.min(Math.max(0, this.total - this.page), this.offset + this.page);
    else return false;
    return true;
  }

  /** ↑/↓ 移一行;认得这个键就返回 true。 */
  line(data: string): boolean {
    if (pressed(data, "tui.select.up")) this.offset = Math.max(0, this.offset - 1);
    else if (pressed(data, "tui.select.down"))
      this.offset = Math.min(Math.max(0, this.total - this.page), this.offset + 1);
    else return false;
    return true;
  }
}

export class Palette implements Component {
  private query = "";
  protected index = 0;
  protected emptyMessage = "no match";
  private readonly details = new DetailPager();

  constructor(
    protected readonly items: PaletteItem[],
    private readonly onClose: () => void,
    private readonly onChange: () => void = () => {},
    private readonly height: () => number = () => 24,
    private readonly options: {
      heading?: string;
      action?: string;
      initialIndex?: number;
      hint?: string;
    } = {},
  ) {
    this.index = options.initialIndex ?? 0;
  }

  invalidate(): void {}

  /** 查询范围改变后,保留搜索文字,从第一条匹配重新浏览。 */
  protected resetSelection(): void {
    this.index = 0;
    this.details.offset = 0;
  }

  /** 当前匹配的行,按质量排序,导航保留全部结果。 */
  matches(): PaletteItem[] {
    return this.matchItems(this.items, this.query.trim());
  }

  protected matchItems(items: PaletteItem[], q: string): PaletteItem[] {
    if (!q) return items;
    const text = (item: PaletteItem) => `${item.label} ${item.note ?? ""}`;
    const normalized = q.toLowerCase();
    const exact = (item: PaletteItem) => text(item).toLowerCase().includes(normalized);
    // 连续命中的名称优先,避免路径与时间的零散字符盖过完整搜索文字。
    return fuzzyFilter(items, q, text).sort((a, b) => Number(exact(b)) - Number(exact(a)));
  }

  render(width = 80): string[] {
    const rows = this.matches();
    const height = Math.max(1, this.height() - 2);
    const inner = Math.max(1, width - 2);
    const selected = rows[this.index];
    const line = (text: string) => truncateToWidth(text, width);
    const wrap = (text: string) =>
      text.split("\n").flatMap((part) => wrapTextWithAnsi(part, inner));
    const action = `${K.enter} ${this.options.action ?? "run"}`;
    const position = `${rows.length ? this.index + 1 : 0}/${rows.length}${this.query ? ` · ${this.items.length} total` : ""}`;
    const hint = `${position} · type to filter${this.query ? ` · ${keyLabel("tui.editor.deleteToLineStart")} clear` : ""} · ${K.move} choose · ${action} · ${K.esc} back${this.options.hint ? `\n${this.options.hint}` : ""}`;
    const hints = wrap(
      height < 12 ? `${position} · ${K.move} choose · ${action} · ${K.esc} back` : hint,
    );
    const allLabels = Math.max(0, ...rows.map((row) => visibleWidth(row.label)));
    // 行已经显示名称与说明;详情区只写行里看不到的:额外详情,或这一行被截断时的全文。
    // 按全部匹配判断(标签按最宽者对齐估算)要不要留出这一块,移动光标时列表高度不跳。
    const cut = (r: PaletteItem) =>
      3 +
        allLabels +
        2 +
        KIND_TAG[r.kind].length +
        (r.note ? 2 + visibleWidth(r.note.replace(/\s+/g, " ")) : 0) >
      width;
    const showDetails = rows.some((r) => r.details || cut(r));
    // 详情区至少要一行空行、一行内容和一行翻页提示,放不下就退成两行紧凑视图。
    if (height < 3 + hints.length + (showDetails ? 3 : 0))
      return [
        line(` ${selected?.label ?? this.emptyMessage}`),
        line(` ${action} · ${K.esc} back`),
      ].slice(0, height);
    const detailsOf = (r: PaletteItem) =>
      wrap([...(cut(r) ? [r.label, r.note] : []), r.details].filter(Boolean).join("\n"));
    const details = showDetails && selected ? detailsOf(selected) : [];
    const bodyHeight = Math.max(2, height - 2 - hints.length);
    const page = Math.min(
      PALETTE_ROWS,
      Math.max(
        1,
        showDetails ? Math.min(Math.floor((bodyHeight * 2) / 3), bodyHeight - 3) : bodyHeight,
      ),
    );
    const detailRoom = Math.max(0, bodyHeight - Math.min(page, Math.max(1, rows.length)) - 1);
    const paged = details.length > detailRoom;
    const detailLines = this.details.fit(details, Math.max(1, detailRoom - (paged ? 1 : 0)));
    const start = Math.max(0, Math.min(this.index - Math.floor(page / 2), rows.length - page));
    const visible = rows.slice(start, start + page);
    const labelWidth = Math.max(0, ...visible.map((row) => visibleWidth(row.label)));
    // 在同一屏的几行之间移动时详情区一样高。
    const reserved = showDetails
      ? Math.min(detailRoom, Math.max(0, ...visible.map((row) => detailsOf(row).length)))
      : 0;
    return [
      line(` ${c.bold(c.text(this.options.heading ?? "Command palette"))}`),
      line(` ${c.muted("Filter")}  ${c.text(this.query)}${c.accent("▏")}`),
      ...visible.map((r, offset) => {
        const i = start + offset;
        const cursor = i === this.index ? selectedText(G.cursor) : " ";
        const label = r.label + " ".repeat(Math.max(0, labelWidth - visibleWidth(r.label)));
        const text = i === this.index ? selectedText(label) : c.text(label);
        return line(
          ` ${cursor} ${text}${KIND_TAG[r.kind] && `  ${c.subtle(KIND_TAG[r.kind])}`}${r.note ? `  ${c.subtle(r.note.replace(/\s+/g, " "))}` : ""}`,
        );
      }),
      ...(rows.length === 0 ? [line(c.subtle(`   ${this.emptyMessage}`))] : []),
      ...(showDetails
        ? [
            "",
            ...detailLines.map((part) => ` ${part}`),
            ...(paged
              ? [line(c.subtle(` ${K.page} details · ${this.details.position}`))]
              : Array<string>(Math.max(0, reserved - detailLines.length)).fill("")),
          ]
        : []),
      ...hints.map((part) => ` ${c.subtle(part)}`),
    ];
  }

  handleInput(data: string): void {
    const previousIndex = this.index;
    const previousQuery = this.query;
    if (pressed(data, "tui.select.cancel")) {
      this.onClose();
      return;
    }
    if (pressed(data, "tui.select.confirm")) {
      const row = this.matches()[this.index];
      if (!row) return;
      this.onClose();
      row.run();
      return;
    }
    const up = pressed(data, "tui.select.up");
    if (up || pressed(data, "tui.select.down")) {
      const count = this.matches().length;
      this.index = count ? (this.index + (up ? count - 1 : 1)) % count : 0;
    } else if (this.details.scroll(data)) {
      // 详情翻页已处理
    } else if (pressed(data, "tui.editor.deleteCharBackward") || data === "\b") {
      this.query = Array.from(this.query).slice(0, -1).join("");
      this.index = 0;
    } else if (pressed(data, "tui.editor.deleteToLineStart")) {
      // 与输入框同一个键:清掉整段搜索文字。
      this.query = "";
      this.index = 0;
    } else if (!data.startsWith("\x1b") || data.startsWith("\x1b[200~")) {
      this.query += printableInput(data);
      this.index = 0;
    }
    if (this.index !== previousIndex || this.query !== previousQuery) this.details.offset = 0;
    this.onChange();
  }
}
