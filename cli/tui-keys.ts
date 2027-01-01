// 应用快捷键落到动作。先后有意义:叠层开着时只认开关视图的那几个键,其余归叠层;
// 主屏的 Esc 按“正在进行的最近一件事”逐级处理。退出、保存、挂起与扩展的按键在 tui-app。
import { pressed } from "./keybindings.js";
import {
  command,
  copyLastReply,
  cycleModel,
  openInputHistory,
  openPalette,
} from "./tui-commands.js";
import type { TuiContext } from "./tui-context.js";
import { dequeueInputs, sendDraft } from "./tui-draft.js";
import { openHistoryTree } from "./tui-history.js";
import { toggleFold, toggleReasoning } from "./tui-render.js";
import { stopCodeReview } from "./tui-review.js";
import { shellDraft, shellInput, toggleShellScope } from "./tui-shell.js";
import { cycleEffort } from "./tui-slots.js";
import { clearStepSelection, selectStep, toggleSelectedStep } from "./tui-steps.js";

/** 开关检视器与两个面板的键。返回 false 时这一下没有用掉;有叠层开着就归叠层。 */
export function viewKey(ctx: TuiContext, data: string): boolean {
  const { dialog, inspector } = ctx;
  const selected = ctx.steps[ctx.view.selectedStep ?? -1];
  if (pressed(data, "app.history.search")) {
    if (inspector.overlay || dialog.overlay) return false;
    openInputHistory(ctx);
    return true;
  }
  if (pressed(data, "app.palette")) {
    if (inspector.overlay) return false;
    if (dialog.overlay) dialog.close();
    else openPalette(ctx);
    return true;
  }
  if (pressed(data, "app.inspector")) {
    if (dialog.overlay) return false;
    if (inspector.overlay) inspector.close();
    else {
      inspector.open();
      // 主屏已选请求时直接查看它的接收内容,不再让用户在列表里重复定位。
      if (selected) inspector.view.showRequest(selected.n, 6);
      ctx.tui.requestRender();
    }
    return true;
  }
  if (pressed(data, "app.context")) {
    if (dialog.overlay) return false;
    // Alt+E:上下文工作台。账簿光标停在某一步时,落在那一步的消息上;再按一次关。
    if (inspector.overlay && inspector.view.currentMode === "composition") {
      inspector.close();
      return true;
    }
    if (!inspector.overlay) inspector.open();
    inspector.view.showComposition(selected?.requestIndex);
    ctx.tui.requestRender();
    return true;
  }
  return false;
}

/** 主屏上的键,没有叠层时才来。lastEscape 是空闲时上一次没有别的用途的 Esc 的时刻,双击判断用。 */
export function mainScreenKey(ctx: TuiContext, data: string, lastEscape: { at: number }): boolean {
  const { editor } = ctx;
  const submitting = pressed(data, "tui.input.submit") && !editor.isShowingAutocomplete();
  // 明确作为聊天的前缀文字不经过编辑器的提交前清空,否则 onChange 会重置选择。
  if (submitting && ctx.view.shellAsText && shellInput(editor.getExpandedText())) {
    editor.onSubmit?.(editor.getExpandedText());
    return true;
  }
  if (pressed(data, "app.shell.scope") && shellDraft(ctx)) {
    toggleShellScope(ctx);
    return true;
  }
  if (pressed(data, "app.message.followUp")) {
    // 后续留言:不打断当前步,等模型不再调工具时才给它。空闲时与普通提交等价。
    sendDraft(ctx, editor.getExpandedText(), "followUp");
    return true;
  }
  if (pressed(data, "app.message.dequeue")) {
    dequeueInputs(ctx);
    return true;
  }
  if (pressed(data, "app.model.select")) {
    void command(ctx, "/model");
    return true;
  }
  if (pressed(data, "app.model.cycleForward") || pressed(data, "app.model.cycleBackward")) {
    void cycleModel(ctx, pressed(data, "app.model.cycleForward") ? 1 : -1);
    return true;
  }
  if (pressed(data, "app.thinking.cycle")) {
    cycleEffort(ctx);
    return true;
  }
  if (pressed(data, "app.message.copy")) {
    copyLastReply(ctx);
    return true;
  }
  if (pressed(data, "app.tools.expand")) {
    toggleFold(ctx);
    return true;
  }
  // 翻页归终端引擎;请求选择使用修饰键,不覆盖正文阅读或菜单翻页。
  if (pressed(data, "app.request.previous") || pressed(data, "app.request.next")) {
    selectStep(ctx, pressed(data, "app.request.previous") ? -1 : 1);
    return true;
  }
  if (
    submitting &&
    editor.getText() === "" &&
    !ctx.draftImages.length &&
    ctx.view.selectedStep !== undefined
  ) {
    toggleSelectedStep(ctx);
    return true;
  }
  if (pressed(data, "app.thinking.toggle")) {
    toggleReasoning(ctx);
    return true;
  }
  return (
    pressed(data, "app.interrupt") &&
    !editor.isShowingAutocomplete() &&
    interruptKey(ctx, lastEscape)
  );
}

/** Esc:一次只停一件事,从最近的开始。 */
function interruptKey(ctx: TuiContext, lastEscape: { at: number }): boolean {
  const { agent, editor, scroll, work } = ctx;
  if (!work.busy && shellDraft(ctx)) {
    ctx.view.shellAsText = true;
    ctx.tui.requestRender();
    return true;
  }
  if (ctx.view.selectedStep !== undefined || (scroll && !scroll.isFollowingEnd)) {
    clearStepSelection(ctx);
    scroll?.scrollToEnd();
    ctx.tui.requestRender();
    return true;
  }
  // 正在读图或缩放:先停下这一步,运行中的回合不受影响,再按一次才打断它。
  if (ctx.inputReading) {
    ctx.inputReading.abort();
    return true;
  }
  if (work.busy) {
    // 等着送出的消息回到输入框,改完再发;更早就暂停着的不动,仍在 /session inputs 里。
    const waiting = agent.pending.filter((item) => !item.custom && !item.paused);
    work.interrupt();
    if (waiting.length) dequeueInputs(ctx, waiting);
    return true;
  }
  // /review 的审查者不占运行周期:空闲时的 Esc 停下它,没有发现进对话。
  if (stopCodeReview(ctx)) return true;
  // 目标评估不占运行周期:空闲时的 Esc 取消它并暂停目标。
  // 这一下 Esc 的意思是“在我下一条消息之前别再自动开工”:与 Esc 停下一轮同样撤销自动接续,循环一并暂停。
  if (ctx.goal?.interrupt()) {
    agent.pauseBackground();
    ctx.loops?.pause();
    return true;
  }
  // 空闲、输入为空:半秒内连按两次 Esc 打开会话树。上面各支用掉的 Esc 不算第一下。
  if (
    (ctx.deps.doubleEscape ?? "tree") !== "tree" ||
    editor.getText().trim() !== "" ||
    ctx.draftImages.length
  )
    return false;
  const at = Date.now();
  if (at - lastEscape.at < 500) {
    lastEscape.at = 0;
    openHistoryTree(ctx);
    return true;
  }
  lastEscape.at = at;
  return false;
}
