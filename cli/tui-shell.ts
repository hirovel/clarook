// 用户终端入口:只解释前缀,不展开技能、附件或 @路径。执行和原始输出沿既有管线。

import { liveTail } from "./cards.js";
import { keyLabel } from "./keybindings.js";
import { DEFAULT_TIMEOUT_S } from "./tools/bash.js";
import { Block } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { failed, said } from "./tui-format.js";
import { confirm } from "./tui-menu.js";
import { runShellCommand } from "./user-shell.js";

export function shellInput(
  text: string,
): { command: string; excludeFromContext: boolean } | undefined {
  const value = text.trimStart();
  const mark = value[0];
  if (mark !== "!" && mark !== "！") return;
  const excludeFromContext = value.startsWith(mark + mark);
  return { command: value.slice(excludeFromContext ? 2 : 1).trim(), excludeFromContext };
}

/** 前缀是模式与范围的唯一来源;Esc 只为当前编辑中的草稿明确选择聊天。 */
export function shellDraft(ctx: TuiContext, text = ctx.editor.getExpandedText()) {
  if (ctx.view.shellAsText && text.trim() === ctx.editor.getExpandedText().trim()) return;
  return shellInput(text);
}

export function toggleShellScope(ctx: TuiContext): void {
  const draft = ctx.editor.getExpandedText().trimStart();
  const input = shellDraft(ctx, draft);
  if (!input) return;
  const content = draft.slice(input.excludeFromContext ? 2 : 1);
  ctx.editor.setText(`${input.excludeFromContext ? "!" : "!!"}${content}`);
  ctx.tui.requestRender();
}

/** 恢复文件后放进来的说明还没改过:这时进命令或 Shell 是要运行命令,说明不能接在后面或变成命令的正文。 */
export function dropOfferedNote(ctx: TuiContext): void {
  if (ctx.view.offeredNote !== undefined && ctx.editor.getText() === ctx.view.offeredNote)
    ctx.editor.setText("");
}

/** /shell 只准备输入,不执行;面板入口保留现有草稿,参数覆盖须明确确认。 */
export async function enterShell(ctx: TuiContext, arg: string): Promise<void> {
  if (ctx.inputReading) {
    ctx.note(said("Still preparing your input; enter Shell after it is ready."));
    return;
  }
  dropOfferedNote(ctx);
  const draft = ctx.editor.getExpandedText();
  const fromCommand = /^\s*\/shell(?:\s|$)/.test(draft);
  if (arg && draft && !fromCommand) {
    if (!(await confirm(ctx, "Replace the current draft?", "Prepare this shell command"))) return;
    if (ctx.editor.getExpandedText() !== draft || ctx.inputReading) {
      ctx.note(said("Draft changed while choosing. Kept it; choose Shell again."));
      return;
    }
  }
  const content = arg || (fromCommand ? "" : draft);
  ctx.view.shellAsText = false;
  ctx.editor.setText(shellInput(content) ? content : `!${content}`);
  ctx.tui.requestRender();
}

export function shellScope(excluded: boolean): string {
  return excluded ? "Excluded from model context" : "Included in next context";
}

export async function runUserShell(
  ctx: TuiContext,
  input: NonNullable<ReturnType<typeof shellInput>>,
): Promise<void> {
  if (!input.command) {
    ctx.note(
      said(
        "Type !command to include its result in context, or !!command for local only. No API request.",
      ),
    );
    return;
  }
  if (ctx.work.busy) {
    ctx.note(said("Work is running. Wait or press Esc first; this command is kept, not queued."));
    return;
  }
  const draft = shellInput(ctx.editor.getExpandedText());
  const fromEditor =
    draft?.command === input.command && draft.excludeFromContext === input.excludeFromContext;
  const preview = new Block("", { truncate: true });
  ctx.showLoader("User shell");
  try {
    const pending = runShellCommand(
      ctx.agent,
      ctx.log,
      { ...input, cwd: ctx.cwd },
      {
        started() {
          if (fromEditor) {
            ctx.editor.setText("");
            ctx.deps.inputs?.setDraft("", ctx.draftImages);
          }
          ctx.transcript.addChild(preview);
        },
        preview(text) {
          preview.setText(liveTail(text));
          ctx.tui.requestRender();
        },
        ended: () => ctx.transcript.removeChild(preview),
      },
      ctx.deps.userShellHandlers,
      ctx.deps.shellOutput,
    );
    ctx.updateStatus();
    await pending;
  } catch (error) {
    ctx.note(failed(`User shell: ${(error as Error).message}`));
  } finally {
    ctx.hideLoader();
    ctx.updateStatus();
  }
}

/** /help 的 User shell 一节:每行一个输入或按键,加一句说明。 */
export const shellHelp = (): [head: string, what: string][] => [
  ["!command", "run it; the command and its output go into the next context"],
  ["!!command", "run it; shown and saved, never sent to the model"],
  ["/shell", "prepare shell input; the fullwidth ！ prefix works too, also in pasted text"],
  [keyLabel("app.shell.scope"), "switch between ! and !!"],
  [keyLabel("tui.input.submit"), "run while idle; no API request"],
  [
    keyLabel("app.interrupt"),
    `while idle, keep the text and return to chat; while running, interrupt (timeout ${DEFAULT_TIMEOUT_S}s)`,
  ],
  ["cd", "applies to that command only; each one starts in the project directory"],
  ["", "Programs that ask for terminal input are not supported."],
];
