// 状态栏的可选内容与四种排版共用一份登记表。这里仅处理显示，不保存运行状态。

import {
  DEFAULT_STATUS_WIDGETS,
  STATUS_WIDGETS,
  type StatusStyle,
  type StatusWidget,
} from "../src/status-bar.js";
import { c } from "./theme.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./ui/index.js";

/**
 * 缺省那组读数只占一行,放不下时按这个次序丢,先丢前面的:能从别处看到的先走,
 * 与此刻操作有关的(排队、在读历史)最后走。
 */
const DROP_ORDER: readonly StatusWidget[] = [
  "compaction",
  "effort",
  "cost",
  "cache",
  "context",
  "queue",
  "position",
];
const isDefault = (selected: readonly string[]): boolean =>
  selected.length === DEFAULT_STATUS_WIDGETS.length &&
  DEFAULT_STATUS_WIDGETS.every((id) => selected.includes(id));

/** 工作状态与读数至少隔这么多列。 */
const APART = 3;

/**
 * 读数排在工作状态同一行的右端:状态文字变长变短时,读数的位置不动。
 * 缺省那组放不下就丢项;用户自己选的一组不丢,改在下面换行,固定窗口高度不足时写出没显示的是哪几项。
 */
export function renderStatusLayout(
  style: StatusStyle,
  selected: readonly string[],
  values: Partial<Record<StatusWidget, string>>,
  width: number,
  maxRows = Number.POSITIVE_INFINITY,
  /** 工作状态那一行;给了就先试着与它同行。 */
  lead = "",
): string[] {
  const inner = Math.max(1, width - 2);
  const alone = lead ? [` ${lead}`] : [];
  const widgets = STATUS_WIDGETS.filter((widget) => selected.includes(widget.id)).flatMap(
    (widget) => {
      const { id } = widget;
      const value = values[id as StatusWidget];
      return value ? [{ ...widget, value }] : [];
    },
  );
  if (!widgets.length) return alone;
  const decorate = (part: string) => {
    switch (style) {
      case "capsules":
        return c.muted(`〔 ${part} 〕`);
      case "tiles":
        return c.muted(`▏ ${part}`);
      case "rail":
      case "classic":
        return c.muted(part);
    }
  };
  const separator = style === "classic" ? c.subtle(" · ") : style === "rail" ? "   " : "  ";
  const row = (items: typeof widgets) =>
    items.map((widget) => decorate(widget.value)).join(separator);
  // 状态文字占到行尾时没有余地,是零不是负数:一项都不放也算放得下。
  const room = Math.max(0, inner - (lead ? visibleWidth(lead) + APART : 0));
  const beside = (text: string) =>
    ` ${lead}${" ".repeat(Math.max(0, inner - visibleWidth(lead) - visibleWidth(text)))}${text}`;
  let kept = widgets;
  if (isDefault(selected))
    for (const id of DROP_ORDER) {
      if (visibleWidth(row(kept)) <= room) break;
      kept = kept.filter((widget) => widget.id !== id);
    }
  if ((lead || maxRows > 0) && visibleWidth(row(kept)) <= room)
    return kept.length ? [beside(row(kept))] : alone;
  if (maxRows <= 0)
    return lead ? [` ${truncateToWidth(`${lead}${c.subtle(" · status shortened")}`, inner)}`] : [];
  const render = (count: number): string[] => {
    const lines: string[] = [];
    let line = "";
    for (const widget of widgets.slice(0, count)) {
      const item = decorate(widget.value);
      const next = line ? `${line}${separator}${item}` : item;
      if (line && visibleWidth(next) > inner) {
        lines.push(` ${line}`);
        line = item;
      } else line = next;
      if (visibleWidth(line) > inner) {
        lines.push(...wrapTextWithAnsi(line, inner).map((wrapped) => ` ${wrapped}`));
        line = "";
      }
    }
    if (line) lines.push(` ${line}`);
    return lines;
  };
  const full = render(widgets.length);
  if (full.length <= maxRows) return [...alone, ...full];
  // 保持原顺序和配置;只有当前屏幕收缩。说明具体缺席的内容,不显示不明含义的计数。
  for (let count = widgets.length - 1; count >= 0; count--) {
    const omitted = widgets
      .slice(count)
      .map((widget) => widget.id)
      .join(", ");
    const note = wrapTextWithAnsi(c.subtle(`Not shown: ${omitted}`), inner).map((l) => ` ${l}`);
    const lines = [...render(count), ...note];
    if (lines.length <= maxRows) return [...alone, ...lines];
  }
  return [
    ...alone,
    ...wrapTextWithAnsi(c.subtle("Status shortened · /settings"), inner)
      .slice(0, maxRows)
      .map((line) => ` ${line}`),
  ];
}
