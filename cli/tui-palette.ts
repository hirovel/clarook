// 命令面板(Ctrl+K):一个模糊搜索框统一命令、模型、技能、模板、登录。
// 与 / 补全并存:补全是"我知道要敲什么",面板是"我忘了叫什么"。不画框;↑↓ 选,Enter 定,Esc 关。

import { K, pressed } from "./keybindings.js";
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
  | "session";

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
};

/** 只限制可见行,不能删掉用户仍可浏览的匹配结果。 */
const PALETTE_ROWS = 10;

export class Palette implements Component {
  private query = "";
  protected index = 0;
  protected emptyMessage = "no match";
  private detailOffset = 0;
  private detailPage = 1;
  private detailTotal = 0;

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
    this.detailOffset = 0;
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
    const position = `Selected ${rows.length ? this.index + 1 : 0}/${rows.length}${this.query ? ` · ${this.items.length} total` : ""}`;
    const hint = `${position} · type to filter · ${K.move} choose · ${action} · ${K.esc} close${this.options.hint ? `\n${this.options.hint}` : ""}`;
    const hints = wrap(
      height < 12 ? `${position} · ${K.move} choose · ${action} · ${K.esc} close` : hint,
    );
    const allLabels = Math.max(0, ...rows.map((row) => visibleWidth(row.label)));
    // 行已经显示名称与说明;只有带额外详情或有行被截断时才留详情区。
    // 按全部匹配判断(标签按最宽者对齐估算),移动光标时列表高度不跳。
    const showDetails = rows.some(
      (r) =>
        r.details ||
        4 +
          allLabels +
          2 +
          KIND_TAG[r.kind].length +
          (r.note ? 2 + visibleWidth(r.note.replace(/\s+/g, " ")) : 0) >
          width,
    );
    // 详情区至少要一行空行、一行内容和一行翻页提示,放不下就退成两行紧凑视图。
    if (height < 3 + hints.length + (showDetails ? 3 : 0))
      return [line(selected?.label ?? this.emptyMessage), line(`${action} · ${K.esc} close`)].slice(
        0,
        height,
      );
    const details =
      showDetails && selected
        ? wrap([selected.label, selected.note, selected.details].filter(Boolean).join("\n"))
        : [];
    this.detailTotal = details.length;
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
    this.detailPage = Math.max(1, detailRoom - (paged ? 1 : 0));
    this.detailOffset = Math.min(this.detailOffset, Math.max(0, details.length - this.detailPage));
    const start = Math.max(0, Math.min(this.index - Math.floor(page / 2), rows.length - page));
    const visible = rows.slice(start, start + page);
    const labelWidth = Math.max(0, ...visible.map((row) => visibleWidth(row.label)));
    return [
      line(c.bold(c.text(this.options.heading ?? "Command palette"))),
      line(`  ${c.danger("›")} ${c.text(this.query)}${c.subtle("▏")}`),
      ...visible.map((r, offset) => {
        const i = start + offset;
        const cursor = i === this.index ? selectedText(G.cursor) : " ";
        const label = r.label + " ".repeat(Math.max(0, labelWidth - visibleWidth(r.label)));
        const text = i === this.index ? selectedText(label) : c.text(label);
        return line(
          `  ${cursor} ${text}  ${c.subtle(KIND_TAG[r.kind])}${r.note ? `  ${c.subtle(r.note.replace(/\s+/g, " "))}` : ""}`,
        );
      }),
      ...(rows.length === 0 ? [line(c.subtle(`  ${this.emptyMessage}`))] : []),
      ...(showDetails
        ? [
            "",
            ...details
              .slice(this.detailOffset, this.detailOffset + this.detailPage)
              .map((part) => ` ${part}`),
            ...(paged
              ? [
                  line(
                    c.subtle(
                      ` ${K.page} details · ${Math.min(this.detailOffset + this.detailPage, this.detailTotal)}/${this.detailTotal}`,
                    ),
                  ),
                ]
              : []),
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
    } else if (pressed(data, "tui.select.pageUp"))
      this.detailOffset = Math.max(0, this.detailOffset - this.detailPage);
    else if (pressed(data, "tui.select.pageDown"))
      this.detailOffset = Math.min(
        Math.max(0, this.detailTotal - this.detailPage),
        this.detailOffset + this.detailPage,
      );
    else if (pressed(data, "tui.editor.deleteCharBackward") || data === "\b") {
      this.query = Array.from(this.query).slice(0, -1).join("");
      this.index = 0;
    } else if (!data.startsWith("\x1b") || data.startsWith("\x1b[200~")) {
      this.query += printableInput(data);
      this.index = 0;
    }
    if (this.index !== previousIndex || this.query !== previousQuery) this.detailOffset = 0;
    this.onChange();
  }
}
