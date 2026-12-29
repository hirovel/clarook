// 菜单:命令的次级选项不让用户打字,列出来选。ListPicker 包成 Promise,命令实现里就能一层层 await:
// 选槽 → 选值 → 落地。每个选择器一眼能看出是什么(标题说明、行注写当前值)、按键一致(↑↓ 数字 Enter Esc)、
// 底部一行提示。Esc 永远是"回去",不是"退出"。

import { K } from "./keybindings.js";
import { c } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { ListPicker, type PickRow } from "./tui-list-picker.js";
import {
  type Component,
  Input,
  Key,
  matchesKey,
  Text,
  truncateToWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

export type Picked = { row: PickRow };

/** 每次打开菜单时按当前绑定生成,不在模块加载时定死;给出项数时数字键只写到实际有的那么多。 */
export const menuHint = (count = 9): string =>
  `${K.move} or ${count >= 9 ? "1–9" : count > 1 ? `1–${count}` : "1"} choose · ${K.enter} select · ${K.esc} back`;

/** 一次对话框只关闭自己的组件;替换、退出和迟到回调共用同一结算。 */
export function openDialog<T>(
  ctx: TuiContext,
  build: (done: (value?: T) => void) => Component,
): Promise<T | undefined> {
  if (!ctx.active()) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let settled = false;
    const component = build((value) => {
      if (settled) return;
      settled = true;
      resolve(ctx.active() ? value : undefined);
      if (ctx.dialog.component === component) ctx.dialog.close();
    });
    ctx.dialog.open(component, () => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    });
  });
}

/**
 * 弹一个列表,resolve 选中的行;Esc 取消 resolve undefined。wrap=false 用于破坏性确认。
 * body 是标题下的说明行:不编号、不能选、不计入位置,按宽度折行;太长时留够选项的高度,末行写还剩几行。
 */
export function choose(
  ctx: TuiContext,
  title: string,
  rows: PickRow[],
  hint = menuHint(rows.filter((row) => !row.disabled).length),
  opts: { wrap?: boolean; body?: string[] } = {},
): Promise<Picked | undefined> {
  return openDialog<Picked>(ctx, (done) => {
    let note: string[] = [];
    const picker = new ListPicker(
      title,
      rows,
      hint,
      (row) => done({ row }),
      () => done(),
      () => ctx.tui.requestRender(),
      () => Math.max(1, ctx.deps.terminal.rows - note.length),
      opts.wrap ?? true,
    );
    if (!opts.body?.length) return picker;
    const body = opts.body;
    return {
      invalidate() {},
      render(width: number): string[] {
        const all = body.flatMap((line) =>
          line ? wrapTextWithAnsi(line, Math.max(1, width - 2)).map((l) => ` ${l}`) : [""],
        );
        // 选项、标题与页脚至少要这么多行;说明只用剩下的。
        const room = Math.max(0, ctx.deps.terminal.rows - 2 - (rows.length + 4));
        note =
          all.length <= room
            ? all
            : room < 1
              ? []
              : [...all.slice(0, room - 1), c.subtle(` … ${all.length - room + 1} more lines`)];
        const lines = picker.render(width);
        return [lines[0] ?? "", ...note, ...lines.slice(1)];
      },
      handleInput: (data: string) => picker.handleInput(data),
    };
  });
}

/** 单行输入与现有session controller共用;提示不是初值,空串提交与取消分开。 */
export function inputLine(
  ctx: TuiContext,
  heading: string,
  note: string,
  value = "",
): Promise<string | undefined> {
  return openDialog<string>(ctx, (done) => {
    const intro = new Text(`${c.bold(c.text(heading))}\n${c.subtle(note)}`, 1, 0);
    const input = new (class extends Input {
      override render(width: number): string[] {
        const height = Math.max(1, ctx.deps.terminal.rows);
        const controls = [
          ...super.render(Math.max(1, width - 1)).map((line) => ` ${line}`),
          truncateToWidth(c.subtle(` ${K.submit} confirm · ${K.esc} back`), width),
        ].slice(0, height);
        return [
          ...intro.render(width).slice(0, Math.max(0, height - controls.length)),
          ...controls,
        ];
      }
      override handleInput(data: string): void {
        super.handleInput(data);
        ctx.tui.requestRender();
      }
    })();
    input.setValue(value);
    input.handleInput("\x05");
    input.onSubmit = done;
    input.onEscape = () => done();
    return input;
  });
}

/** 等外部回应时的弹窗:一行说明,Esc 关掉。请求归这个弹窗所有,由调用者在关闭回调里取消。 */
export function waitingView(ctx: TuiContext, heading: string, label: string): Component {
  return {
    invalidate() {},
    render: (width) =>
      [heading, c.muted(`${label} · ${K.esc} cancel`)].map((line) =>
        truncateToWidth(` ${line}`, width),
      ),
    handleInput(data) {
      if (matchesKey(data, Key.escape)) ctx.dialog.close();
    },
  };
}

/** 开着等待弹窗做一件事。弹窗被关掉或换掉时取消,返回 undefined。 */
export async function waitFor<T>(
  ctx: TuiContext,
  heading: string,
  label: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<{ value: T } | undefined> {
  const controller = new AbortController();
  const waiting = waitingView(ctx, heading, label);
  ctx.dialog.open(waiting, () => controller.abort());
  try {
    const value = await work(controller.signal);
    return controller.signal.aborted ? undefined : { value };
  } catch (error) {
    if (controller.signal.aborted) return undefined;
    throw error;
  } finally {
    // 迟到的结束不能关闭用户随后打开的界面。
    if (ctx.dialog.component === waiting) ctx.dialog.close();
  }
}

/** 标题:粗体名字加淡色说明。 */
export function title(name: string, note: string): string {
  return `${c.bold(c.text(name))}  ${c.subtle(note)}`;
}

/** 是/否确认:危险动作(清空记忆、回退)前问一句,缺省停在 No。 */
export async function confirm(ctx: TuiContext, question: string, yes: string): Promise<boolean> {
  return (await confirmChoice(ctx, "Confirm", question, yes)) === true;
}

/** 保留取消的第三种结果,命令UI可撤销后续交互,正常No仍可由调用者处理。 */
export async function confirmChoice(
  ctx: TuiContext,
  heading: string,
  note: string,
  yes = "confirm",
): Promise<boolean | undefined> {
  const picked = await choose(
    ctx,
    title(heading, note),
    [
      { label: "No", note: "back", current: true },
      { label: "Yes", note: yes },
    ],
    undefined,
    { wrap: false },
  );
  return picked ? picked.row.label === "Yes" : undefined;
}

/** 当前值的行注:选中态 ● 与"current"。 */
export function valueRows(
  values: { label: string; note?: string }[],
  current: string | undefined,
): PickRow[] {
  return values.map((v) => ({
    label: v.label,
    ...(v.label === current && { current: true }),
    note: [v.label === current ? "current" : "", v.note ?? ""].filter(Boolean).join(" · "),
  }));
}
