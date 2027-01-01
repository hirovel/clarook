// 草稿:输入框里的文字与随它一起发的图片。发送、粘贴、清空、把排队的消息收回来,都只动这两样。
import { imageBytes } from "../src/images.js";
import { type ClipboardInput, imageFromPath } from "./clipboard-input.js";
import { invocationOf } from "./command-catalogue.js";
import { plural } from "./inspector-format.js";
import { K, keyLabel, pressed } from "./keybindings.js";
import { c, G, selectedText } from "./theme.js";
import { command, recalledCalls, submit } from "./tui-commands.js";
import type { TuiContext } from "./tui-context.js";
import { cleanPasteText, failed, said } from "./tui-format.js";
import { truncateToWidth } from "./ui/index.js";

/** 发出草稿:/ 开头走命令,其余是消息。给了 followUp 就等模型不再调工具时才送达。 */
export function sendDraft(ctx: TuiContext, raw: string, deliverAs?: "followUp"): void {
  if (ctx.inputReading) {
    ctx.note(said("Still preparing your input; send after it is ready."));
    return;
  }
  const text = raw.trim();
  if (!text && !ctx.draftImages.length) return;
  ctx.editor.addToHistory(text);
  // 翻着历史时提交:回到底部,命令的回执与消息都看得见。
  if (!deliverAs) ctx.scroll?.scrollToEnd();
  const opts = deliverAs && { deliverAs };
  const isCommand = text.startsWith("/") && recalledCalls(ctx, text)[0]?.from !== 0;
  void (isCommand ? command(ctx, text, opts) : submit(ctx, text, opts));
}

/** 清掉文字与图片,一次撤销全部找回。返回 false 时没有动草稿。 */
export function clearDraft(ctx: TuiContext): boolean {
  const { editor } = ctx;
  if (!editor.getText() && !ctx.draftImages.length) return false;
  const images = ctx.draftImages;
  const { recalled } = ctx;
  const { shellAsText } = ctx.view;
  ctx.draftImages = [];
  ctx.recalled = [];
  const cleared = editor.clear(() => {
    ctx.draftImages = [...images, ...ctx.draftImages];
    // 标成聊天文字的 "!…" 找回来仍是聊天文字,不变成 shell 命令。
    ctx.view.shellAsText = shellAsText;
    ctx.recalled = recalled;
  });
  if (!cleared) {
    ctx.draftImages = images;
    ctx.recalled = recalled;
  } else {
    // 刚发出的消息还在读图时,清掉草稿就是不发了。
    ctx.inputReading?.abort();
    ctx.tui.requestRender();
  }
  return cleared;
}

/** 剪贴板或粘贴来的图片与文字放进草稿。读图期间可以按 Esc 停下;stopped 为真时界面已停,不再动它。 */
export async function pasteInput(
  ctx: TuiContext,
  stopped: () => boolean,
  get: (signal: AbortSignal) => Promise<ClipboardInput>,
): Promise<void> {
  if (ctx.inputReading) {
    ctx.note(said("Still preparing your input; paste again after it is ready."));
    return;
  }
  const reading = new AbortController();
  ctx.inputReading = reading;
  ctx.tui.requestRender();
  try {
    const value = await get(reading.signal);
    const fitted = value.image
      ? { image: value.image, note: value.note }
      : value.text
        ? await imageFromPath(value.text, ctx.cwd, reading.signal)
        : undefined;
    if (stopped()) return;
    reading.signal.throwIfAborted();
    if (fitted) {
      ctx.draftImages = [...ctx.draftImages, fitted.image];
      saveDraft(ctx);
      // 草稿里的图片不带说明句,只在界面上说一次;模型看不到这一句。
      if (fitted.note) ctx.note(c.subtle(`· image added. ${fitted.note}`));
    } else if (value.text) {
      ctx.editor.handleInput(`\x1b[200~${cleanPasteText(value.text)}\x1b[201~`);
    } else ctx.note(said("No image or text on the clipboard."));
  } catch (error) {
    if (!stopped())
      ctx.note(
        reading.signal.aborted
          ? said("Paste cancelled. Draft unchanged.")
          : failed(`Paste failed: ${(error as Error).message}. Draft unchanged.`),
      );
  } finally {
    ctx.inputReading = undefined;
    if (!stopped()) ctx.tui.requestRender();
  }
}

/** app.message.dequeue:排队与暂停的用户消息(不含扩展消息)撤回,按先后接在草稿前面;图片一并回到草稿。 */
export function dequeueInputs(
  ctx: TuiContext,
  items = ctx.agent.pending.filter((item) => !item.custom),
): void {
  const { editor } = ctx;
  if (!items.length) {
    ctx.note(said("no queued messages to bring back"));
    return;
  }
  for (const item of items) ctx.agent.removePending(item.id);
  const back = items.map((item) => ctx.typed.get(item.id) ?? { ...item, calls: [] });
  ctx.draftImages = [...back.flatMap((item) => item.images ?? []), ...ctx.draftImages];
  const parts = [...back, { text: editor.getExpandedText(), calls: ctx.recalled }].filter(
    ({ text }) => text.trim(),
  );
  editor.setText(parts.map(({ text }) => text).join("\n\n"));
  // 单独一条仍在开头,照普通命令发送;拼成一段的要记下哪几段是调用。
  ctx.recalled = parts.flatMap(({ text, calls }) =>
    calls.length || parts.length === 1 || !invocationOf(text, ctx) ? calls : [text.trim()],
  );
  saveDraft(ctx);
  ctx.note(c.subtle(`· ${plural(items.length, "queued message")} back in the editor`));
  ctx.updateStatus();
}

const saveDraft = (ctx: TuiContext): void =>
  ctx.deps.inputs?.setDraft(ctx.editor.getExpandedText(), ctx.draftImages);

/** 草稿里的图片:看有哪几张,去掉其中一张。 */
export function openDraftImages(ctx: TuiContext): void {
  let selected = 0;
  ctx.dialog.open({
    invalidate() {},
    render(width) {
      const line = (s: string) => truncateToWidth(s, Math.max(1, width - 2));
      const count = Math.max(1, ctx.deps.terminal.rows - 8);
      const start = Math.max(0, selected - count + 1);
      return [
        line(` Draft images · ${ctx.draftImages.length} attached · ${K.enter} sends from editor`),
        "",
        ...ctx.draftImages.slice(start, start + count).map((image, index) => {
          const i = start + index;
          const text = ` ${selected === i ? G.cursor : " "} ${i + 1}. ${image.name ?? image.mimeType} · ${imageBytes(image)} bytes`;
          return line(selected === i ? selectedText(text) : c.text(text));
        }),
        ...(ctx.draftImages.length ? [] : [" No images attached."]),
        "",
        ` ${K.move} select · ${keyLabel("app.list.remove")} remove · ${K.esc} back`,
      ];
    },
    handleInput(key) {
      if (pressed(key, "tui.select.cancel")) ctx.dialog.close();
      else if (pressed(key, "tui.select.up")) selected = Math.max(0, selected - 1);
      else if (pressed(key, "tui.select.down"))
        selected = Math.min(ctx.draftImages.length - 1, selected + 1);
      else if (pressed(key, "app.list.remove")) {
        ctx.draftImages = ctx.draftImages.filter((_, i) => i !== selected);
        selected = Math.max(0, Math.min(selected, ctx.draftImages.length - 1));
        saveDraft(ctx);
      }
      ctx.tui.requestRender();
    },
  });
}
