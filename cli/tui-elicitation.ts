// MCP 服务器向用户要输入时的表单,以及等着显示的队列。字段与核对规则在 mcp/elicitation.ts。
// 每个字段一行;回车只前进,焦点到 Submit 上再按回车才发出。用户的回答只交给那台服务器,不写进会话。

import { plural } from "./inspector-format.js";
import { K, pressed } from "./keybindings.js";
import {
  type AskUser,
  checkField,
  fieldHint,
  type InputAnswer,
  type InputField,
  type InputRequest,
  type InputValue,
  serverLine,
} from "./mcp/elicitation.js";
import { c, G, selectedText } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { printableInput } from "./tui-format.js";
import { DetailPager } from "./tui-palette.js";
import {
  type Component,
  Input,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

/** 一个字段此刻的值。文字与数字在 input 里;是否与单选是 options 里的一项;多选另记选中的。 */
type Entry = {
  field: InputField;
  input?: Input;
  options: { label: string; value: string | boolean | undefined }[];
  index: number;
  chosen?: Set<string>;
  error?: string;
};

function entryOf(field: InputField): Entry {
  if (field.kind === "text" || field.kind === "number") {
    const input = new Input();
    if (field.initial !== undefined) input.setValue(printableInput(String(field.initial)));
    input.handleInput("\x05"); // 光标到行尾
    return { field, input, options: [], index: 0 };
  }
  if (field.kind === "choices")
    return {
      field,
      options: field.options,
      index: 0,
      ...(field.initial && { chosen: new Set(field.initial) }),
    };
  // 没有缺省值时停在“没选”:不替用户答。
  const options = [
    { label: "not set", value: undefined },
    ...(field.kind === "boolean"
      ? [
          { label: "yes", value: true },
          { label: "no", value: false },
        ]
      : field.options),
  ];
  return { field, options, index: options.findIndex(({ value }) => value === field.initial) };
}

const rawValue = (entry: Entry) =>
  entry.input
    ? entry.input.getValue()
    : entry.field.kind === "choices"
      ? entry.chosen && [...entry.chosen]
      : entry.options[entry.index]?.value;

/** 表单弹出后这么久才收回车。 */
const ENTER_GUARD_MS = 500;

export class InputFormView implements Component {
  focused = false;
  private readonly entries: Entry[];
  /** 焦点:先是各字段,再是 Submit 与 Decline。没有字段时从 Decline 开始:误按的回车不能替用户同意。 */
  private at: number;
  private shownAt = 0;
  private readonly message = new DetailPager();

  constructor(
    private readonly request: InputRequest,
    private readonly done: (answer: InputAnswer) => void,
    private readonly height: () => number,
    private readonly waiting: () => number,
  ) {
    this.entries = request.form.fields.map(entryOf);
    this.at = this.entries.length ? 0 : 1;
  }

  /** 谁在等什么;不带服务器给的说明正文。 */
  get title(): string {
    return `${serverLine(this.request.server)} asks for input`;
  }

  /** 刚弹出来:短时间内不收回车,那一下多半是按给别处的。 */
  shown(): void {
    this.shownAt = Date.now();
  }

  invalidate(): void {}

  render(width: number): string[] {
    const inner = Math.max(1, width - 1);
    const wrap = (text: string, columns = inner) =>
      text.split("\n").flatMap((line) => wrapTextWithAnsi(line, Math.max(1, columns)));
    const { tool, subagent, form } = this.request;
    const more = this.waiting();
    const heading = [
      c.bold(c.text(truncateToWidth(`MCP server ${this.title}`, inner))),
      c.subtle(
        truncateToWidth(
          `${more ? `${plural(more, "more form")} waiting · ` : ""}while running ${serverLine(tool)}${subagent ? " in a sub-agent" : ""}`,
          inner,
        ),
      ),
    ];
    const entry = this.entries[this.at];
    const button = (label: string, index: number) =>
      this.at === index ? selectedText(`${G.cursor} ${label}`) : c.muted(`  ${label}`);
    const buttons = `${button("Submit", this.entries.length)}  ${button("Decline", this.entries.length + 1)}`;
    const body = wrap(form.message);
    const keys = !entry
      ? `${K.enter} ${this.at === this.entries.length ? "submit" : "decline"} · ${K.sides} switch`
      : `${K.enter} next${
          entry.input
            ? ""
            : entry.field.kind === "choices"
              ? ` · ${K.sides} option · Space choose`
              : ` · ${K.sides} change`
        }`;
    const footer = (paged: boolean) =>
      wrap(
        c.subtle(
          `${keys} · ${K.move} field${paged ? ` · ${K.page} message ${this.message.position}` : ""} · ${K.esc} cancel`,
        ),
      );
    const warning = wrap(c.notice("No passwords or API keys here: the server would see them."));
    const hint = (text: string) => wrap(text, inner - 2);
    const detail = entry
      ? [
          ...(entry.error ? hint(c.danger(entry.error)) : []),
          ...hint(
            c.subtle(
              `${entry.field.required ? "required" : "optional"} · ${fieldHint(entry.field)}`.replace(
                / · $/,
                "",
              ),
            ),
          ),
          ...(entry.field.description ? wrap(c.muted(entry.field.description)) : []),
        ]
          .slice(0, 4)
          .map((line) => `  ${line}`)
      : [];
    // 高度先给标题、提示与按钮;剩下的由字段与服务器的说明分,说明最多占一半,放不下就翻页。
    const room = Math.max(
      2,
      this.height() - heading.length - detail.length - 1 - warning.length - footer(true).length,
    );
    const rows = Math.min(
      this.entries.length,
      Math.max(1, room - Math.min(body.length, Math.floor(room / 2))),
    );
    const page = Math.max(1, Math.min(body.length, room - rows));
    const message = this.message.fit(body, page);
    const first = Math.min(
      Math.max(0, this.at - Math.floor(rows / 2)),
      Math.max(0, this.entries.length - rows),
    );
    const labels = Math.min(
      this.entries.reduce((most, { field }) => Math.max(most, visibleWidth(field.label) + 1), 0),
      Math.max(8, Math.floor(inner * 0.4)),
    );
    const fields = this.entries
      .slice(first, first + rows)
      .map((item, i) => this.row(item, first + i === this.at, labels, inner));
    // 选中字段的提示紧跟在它下面。
    fields.splice(Math.min(this.at - first + 1, fields.length), 0, ...detail);
    return [
      ...heading,
      ...message.map((line) => c.text(line)),
      ...fields,
      buttons,
      ...warning,
      ...footer(body.length > page),
    ]
      .slice(0, Math.max(1, this.height()))
      .map((line) => ` ${truncateToWidth(line, inner)}`);
  }

  private row(entry: Entry, selected: boolean, labels: number, width: number): string {
    const { field, input } = entry;
    const name = truncateToWidth(field.label, labels - 1) + (field.required ? "*" : "");
    const padded = name + " ".repeat(Math.max(0, labels - visibleWidth(name)));
    const head = `${selected ? selectedText(G.cursor) : entry.error ? c.danger("!") : " "} ${selected ? selectedText(padded) : c.text(padded)} `;
    const room = Math.max(4, width - visibleWidth(head));
    if (input && selected) {
      input.focused = this.focused;
      return head + (input.render(room)[0] ?? "");
    }
    const chosen =
      field.kind === "choices" ? field.options.filter((o) => entry.chosen?.has(o.value)) : [];
    const current = entry.options[entry.index];
    const position = `${entry.index + 1}/${entry.options.length}`;
    let value: string;
    if (input) value = input.getValue();
    else if (field.kind !== "choices")
      value = selected
        ? `‹ ${current?.label ?? ""} › ${position}`
        : current?.value === undefined
          ? ""
          : current.label;
    else if (selected) {
      const mark = chosen.some((o) => o.value === current?.value) ? "[x]" : "[ ]";
      value = `‹ ${mark} ${current?.label ?? ""} › ${position} · ${chosen.length} chosen`;
    } else value = chosen.map((o) => o.label).join(", ");
    return head + (value ? c.text(truncateToWidth(value, room)) : c.subtle("not set"));
  }

  handleInput(data: string): void {
    const entry = this.entries[this.at];
    const last = this.entries.length + 1;
    const typed = !/\p{Cc}/u.test(data);
    // 打字先归输入框:有人把移动键改成了字母,也还能输入那个字母。
    if (entry?.input && typed) this.edit(entry, data);
    else if (pressed(data, "tui.select.cancel")) this.done({ action: "cancel" });
    else if (pressed(data, "tui.select.up") || pressed(data, "app.view.cycleBack"))
      this.at = this.at === 0 ? last : this.at - 1;
    else if (pressed(data, "tui.select.down") || pressed(data, "app.view.cycle"))
      this.at = this.at === last ? 0 : this.at + 1;
    else if (this.message.scroll(data)) return;
    else if (
      pressed(data, "tui.select.confirm") ||
      pressed(data, "tui.input.submit") ||
      data === "\n"
    ) {
      if (Date.now() - this.shownAt < ENTER_GUARD_MS) return;
      if (this.at < this.entries.length) this.at++;
      else if (this.at === last) this.done({ action: "decline" });
      else this.submit();
    } else if (entry?.input) this.edit(entry, data);
    else {
      const step = pressed(data, "app.view.next") ? 1 : pressed(data, "app.view.previous") ? -1 : 0;
      if (!entry) {
        if (step) this.at = this.at === last ? last - 1 : last;
        return;
      }
      delete entry.error;
      const count = entry.options.length;
      if (step) entry.index = (entry.index + step + count) % count;
      else if (data === " " && entry.field.kind === "choices") {
        const value = String(entry.options[entry.index]?.value);
        entry.chosen ??= new Set();
        if (!entry.chosen.delete(value)) entry.chosen.add(value);
      }
    }
  }

  private edit(entry: Entry, data: string): void {
    delete entry.error;
    const paste = data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~");
    // 单行输入框:粘贴里的换行写成空格,前后的词不连在一起。
    const line = (text: string) => printableInput(text.trimEnd().replace(/\s*[\r\n]+\s*/g, " "));
    entry.input?.handleInput(paste ? `\x1b[200~${line(data.slice(6, -6))}\x1b[201~` : data);
  }

  /** 逐项核对;有不对的就停在第一个上,全部填好才交出去。 */
  private submit(): void {
    const content: [string, InputValue][] = [];
    for (const entry of this.entries) {
      const checked = checkField(entry.field, rawValue(entry));
      if ("error" in checked) entry.error = checked.error;
      else {
        delete entry.error;
        if (checked.value !== undefined) content.push([entry.field.name, checked.value]);
      }
    }
    const wrong = this.entries.findIndex(({ error }) => error);
    if (wrong >= 0) this.at = wrong;
    else this.done({ action: "accept", content: Object.fromEntries(content) });
  }
}

/** 隔这么久看一次能不能显示。只在有表单等着时计时。 */
const POLL_MS = 200;
/** 输入框里有字时,停笔这么久才弹出:用户可能正打到一半。 */
const TYPING_PAUSE_MS = 1000;
/** 两次桌面通知至少隔这么久:服务器可以一直要了又撤回。 */
const NOTIFY_GAP_MS = 5000;

type Waiting = { view: InputFormView; finish(answer: InputAnswer): void };

/**
 * 表单一次显示一份,其余排队。别的界面开着、或用户正在输入框里打字时不弹出。
 * 被别的界面顶掉的表单填了一半的内容还在,那个界面关掉后再显示;只有用户、服务器或打断能结束它。
 */
export class InputForms {
  private readonly queue: Waiting[] = [];
  private timer: NodeJS.Timeout | undefined;
  private draft = "";
  private draftAt = 0;
  private notifiedAt = 0;

  constructor(
    private readonly ctx: TuiContext,
    /** 没有别的界面占着屏幕。 */
    private readonly free: () => boolean,
    /** 等着的表单多了或少了。 */
    private readonly changed: () => void,
  ) {}

  /** 排在最前的那份,弹没弹出来都算:工具已经在等。 */
  get waiting(): string | undefined {
    return this.queue[0]?.view.title;
  }

  readonly ask: AskUser = (request, signal) => {
    const ctx = this.ctx;
    if (signal.aborted || !ctx.active()) return Promise.resolve({ action: "cancel" });
    return new Promise((resolve) => {
      const finish = (answer: InputAnswer) => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        this.changed();
        signal.removeEventListener("abort", abort);
        if (ctx.dialog.component === view) ctx.dialog.close();
        resolve(answer);
        this.advance();
      };
      const abort = () => finish({ action: "cancel" });
      const view = new InputFormView(
        request,
        finish,
        () => ctx.deps.terminal.rows - 1,
        () => this.queue.length - 1,
      );
      const entry: Waiting = { view, finish };
      signal.addEventListener("abort", abort, { once: true });
      this.queue.push(entry);
      this.changed();
      if (this.queue.length === 1) {
        this.draft = ctx.editor.getExpandedText();
        this.draftAt = this.draft ? Date.now() : 0;
      }
      if (Date.now() - this.notifiedAt >= NOTIFY_GAP_MS) {
        this.notifiedAt = Date.now();
        const waiting = view.title;
        ctx.notify(waiting);
        // 别的界面开着时表单不弹,而工具在等:写一行,免得看起来像卡住。
        if (!this.free())
          ctx.note(c.notice(`· MCP server ${waiting} · the form opens when this screen closes`));
      }
      this.advance();
    });
  };

  /** 界面停下:等着的都按取消答复,服务器不会一直等。 */
  dispose(): void {
    for (const { finish } of [...this.queue]) finish({ action: "cancel" });
    clearTimeout(this.timer);
  }

  private advance(): void {
    clearTimeout(this.timer);
    const next = this.queue[0];
    if (!next) return;
    const ctx = this.ctx;
    if (!ctx.active()) {
      this.dispose();
      return;
    }
    const draft = ctx.editor.getExpandedText();
    if (draft !== this.draft) {
      this.draft = draft;
      this.draftAt = Date.now();
    }
    if (this.free() && Date.now() - this.draftAt >= TYPING_PAUSE_MS) {
      // 命令层把“有对话框打开”当成命令开了菜单;这一份不是它开的。
      const { onOpen } = ctx.dialog;
      ctx.dialog.onOpen = undefined;
      ctx.dialog.open(next.view);
      next.view.shown();
      ctx.dialog.onOpen = onOpen;
    }
    this.timer = setTimeout(() => this.advance(), POLL_MS);
    this.timer.unref?.();
  }
}
