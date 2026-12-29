// 通用列表选择器:一列可选行,↑↓ 选,数字 1–9 直接选,Enter 定,Esc 退;长说明放在下方的详情区翻页。
// 登录对话框、选单(tui-menu)、会话选择器、扩展界面与会话页共用。不画框线。

import { K, pressed } from "./keybindings.js";
import { c, G, selectedText } from "./theme.js";
import { DetailPager } from "./tui-palette.js";
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./ui/index.js";

export type PickRow = {
  label: string;
  note?: string;
  /** 不可选的行(只作说明)。 */
  disabled?: boolean;
  /** 高亮显示(如当前模型)。 */
  current?: boolean;
};

/** 渲染一列可选行:› 标当前光标并加粗,行前编号(1–9 直接按),disabled 淡显。 */
function renderRows(rows: PickRow[], index: number): string[] {
  const width = Math.max(0, ...rows.map((r) => visibleWidth(r.label)));
  const numWidth = String(rows.length).length;
  let n = 0;
  return rows.map((r, i) => {
    const mark = i === index ? selectedText(G.cursor) : " ";
    // 只给选得中的行编号:数字键按的就是屏幕上的号。
    const num = (!r.disabled && ++n <= 9 ? `${n}.` : "").padStart(numWidth + 1);
    const label = r.label + " ".repeat(Math.max(0, width - visibleWidth(r.label)));
    const text = r.disabled ? c.subtle(label) : i === index ? selectedText(label) : c.text(label);
    return ` ${mark} ${i === index ? selectedText(num) : c.subtle(num)} ${text}${r.note ? `  ${c.subtle(r.note)}` : ""}`;
  });
}

/** 数字键 1–9 选中第几个可选的行。 */
function numberedIndex(rows: PickRow[], data: string): number | undefined {
  if (!/^[1-9]$/.test(data)) return undefined;
  const row = rows.filter((r) => !r.disabled)[Number(data) - 1];
  return row && rows.indexOf(row);
}

function nextIndex(rows: PickRow[], from: number, step: 1 | -1, wrap: boolean): number {
  let i = from;
  for (let n = 0; n < rows.length; n++) {
    i += step;
    if (i < 0 || i >= rows.length) {
      // 破坏性确认停在首尾;普通选单绕回另一端。
      if (!wrap) return from;
      i = (i + rows.length) % rows.length;
    }
    if (!rows[i]?.disabled) return i;
  }
  return from;
}

/**
 * 通用列表选择器:/model 与 /models 用。
 * 数字只选择,Enter 执行;普通字母不触发动作。
 */
export class ListPicker implements Component {
  private index: number;
  private readonly details = new DetailPager();
  private error = "";

  constructor(
    private readonly title: string,
    private readonly rows: PickRow[],
    private readonly hint: string,
    private readonly onPick: (row: PickRow) => void,
    private readonly onCancel: () => void,
    private readonly onChange: () => void = () => {},
    private readonly height: () => number = () => 24,
    /** false 时上下键在首尾停住,用于破坏性动作的确认框。 */
    private readonly wrap = true,
  ) {
    const current = rows.findIndex((r) => r.current && !r.disabled);
    const first = rows.findIndex((r) => !r.disabled);
    this.index = current >= 0 ? current : Math.max(0, first);
  }

  invalidate(): void {}

  /** 失败留在当前选择步骤,全文沿用详情分页。 */
  showError(error: string): void {
    this.error = error;
    this.details.offset = 0;
    this.onChange();
  }

  render(width = 80): string[] {
    const inner = Math.max(1, width - 2);
    const height = Math.max(1, this.height() - 2);
    const selected = this.rows[this.index];
    const wrap = (text: string) =>
      text.split("\n").flatMap((line) => wrapTextWithAnsi(line, inner));
    const lines = renderRows(this.rows, this.index);
    // 行已经显示名称与说明;详情区只写行里看不到的:出错,或这一行被截断时的全文。
    // 有任何一行被截断就留出详情区,移动光标时列表高度不跳;光标在写得全的行上时它空着。
    const cut = (line: string | undefined) => visibleWidth(line ?? "") > width;
    const showDetails = Boolean(this.error) || lines.some(cut);
    const full = (row: PickRow | undefined, i: number) =>
      row && (this.error || cut(lines[i])) ? [row.label, row.note] : [];
    const details = showDetails
      ? wrap(
          // 有行被截断时名称可能就是被截的那部分,详情里写全。
          [
            this.error && c.danger(this.error),
            ...(selected ? full(selected, this.index) : ["No options"]),
          ]
            .filter(Boolean)
            .join("\n"),
        )
      : [];
    const enabled = this.rows.filter((r) => !r.disabled);
    const position = `${selected ? enabled.indexOf(selected) + 1 : 0}/${enabled.length}`;
    const hints = wrap(
      `${position} · ${height < 10 ? `${K.move} choose · ${K.enter} select · ${K.esc} back` : this.hint}`,
    );
    if (height < 4 + hints.length + (showDetails ? 1 : 0))
      return [
        this.error ? c.danger(this.error) : (selected?.label ?? "No options"),
        `${K.enter} select · ${K.esc} back`,
      ]
        .slice(0, height)
        .map((line) => truncateToWidth(line, width));
    const bodyHeight = Math.max(2, height - 1 - hints.length);
    // 详情区按最长的一份留行数,不多留;最多占一半。
    const needed = showDetails
      ? Math.max(
          details.length,
          ...this.rows.map((row, i) => wrap(full(row, i).filter(Boolean).join("\n")).length),
        )
      : 0;
    const listPage = Math.min(
      this.rows.length,
      Math.max(1, bodyHeight - Math.min(needed, Math.ceil(bodyHeight / 2))),
    );
    // 放不下时才占一行翻页提示。
    const detailRoom = Math.max(1, Math.min(needed, bodyHeight - listPage));
    const paged = details.length > detailRoom;
    const start = Math.min(
      Math.max(0, this.index - Math.floor(listPage / 2)),
      Math.max(0, this.rows.length - listPage),
    );
    const visible = this.details.fit(
      details,
      showDetails ? Math.max(1, detailRoom - (paged ? 1 : 0)) : 1,
    );
    // 列表只负责定位,原值在详情中完整换行;分页不改变选项或确认行为。
    return [
      truncateToWidth(` ${this.title}`, width),
      ...lines.slice(start, start + listPage).map((line) => truncateToWidth(line, width)),
      ...visible.map((line) => ` ${line}`),
      ...Array<string>(showDetails && !paged ? detailRoom - visible.length : 0).fill(""),
      ...(paged
        ? [c.subtle(truncateToWidth(` ${K.page} details · ${this.details.position}`, width))]
        : []),
      ...hints.map((line) => c.subtle(` ${line}`)),
    ];
  }

  handleInput(data: string): void {
    const previous = this.index;
    const numbered = numberedIndex(this.rows, data);
    if (pressed(data, "tui.select.up"))
      this.index = nextIndex(this.rows, this.index, -1, this.wrap);
    else if (pressed(data, "tui.select.down"))
      this.index = nextIndex(this.rows, this.index, 1, this.wrap);
    else if (numbered !== undefined) this.index = numbered;
    else if (this.details.scroll(data)) {
      // 详情翻页已处理
    } else if (pressed(data, "tui.select.confirm")) {
      const row = this.rows[this.index];
      if (row && !row.disabled) this.onPick(row);
      return;
    } else if (pressed(data, "tui.select.cancel")) {
      this.onCancel();
      return;
    }
    if (previous !== this.index) {
      this.details.offset = 0;
      this.error = "";
    }
    this.onChange();
  }
}
