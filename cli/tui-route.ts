// 对话区跟随当前路线:换路线不重画,只决定哪些已画的节点露出来。
// 离开的节点原样留着,换回去时折叠、子 agent 卡片与命令回执都还在。实时与重开走同一段代码,画面由日志决定。

import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import { plural } from "./inspector-format.js";
import { Retoned } from "./theme.js";
import { Block } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { said } from "./tui-format.js";
import { autoFold, clearStepSelection, refreshStep, unfoldStep } from "./tui-steps.js";
import type { Component } from "./ui/index.js";

/** 对话流的根:children 只有当前路线上的节点,滚动、搜索与跳转都只看它。 */
export class Transcript extends Retoned {
  /** 全部节点,按画出的先后。event 是画出它的那条事件;命令回执这类说明没有。 */
  private nodes: { node: Component; event: number | undefined }[] = [];
  private drawing: number | undefined;

  /** 画一条事件;期间挂到根上的节点都记在它名下。画的途中可能又追加事件,所以画完要还原。 */
  draw(event: number, run: () => void): void {
    const outer = this.drawing;
    this.drawing = event;
    try {
      run();
    } finally {
      this.drawing = outer;
    }
  }

  override addChild(node: Component): void {
    this.nodes.push({ node, event: this.drawing });
    super.addChild(node);
  }

  /**
   * 晚画的内容排到已有说明的前面:延后回放的历史仍在它之后写下的说明上面。
   * 画到一半出错就整段不要,留下的半截再画还会出错。
   */
  drawBefore(run: () => void): void {
    const nodes = this.nodes;
    const children = this.children;
    this.nodes = [];
    this.children = [];
    try {
      run();
    } catch (error) {
      this.nodes = nodes;
      this.children = children;
      throw error;
    }
    this.nodes.push(...nodes);
    this.children.push(...children);
  }

  override removeChild(node: Component): void {
    const at = this.nodes.findIndex((entry) => entry.node === node);
    if (at >= 0) this.nodes.splice(at, 1);
    super.removeChild(node);
  }

  /** 接在 anchor 后面;anchor 此刻不在路线上,它也跟着不露出来。没有 anchor 就接在末尾。 */
  insertAfter(anchor: Component | undefined, node: Component, event: number): void {
    const at = this.nodes.findIndex((entry) => entry.node === anchor);
    this.nodes.splice(at < 0 ? this.nodes.length : at + 1, 0, { node, event });
    const shown = anchor && at >= 0 ? this.children.indexOf(anchor) : this.children.length - 1;
    if (at < 0 || shown >= 0) this.children.splice(shown + 1, 0, node);
  }

  /**
   * 只露出 on 认可的事件画的节点。没有事件的说明跟着它前后的内容,有一侧不在就收起:
   * 发送前写的“已附上”说的是后面那条消息,别的回执说的是前面。turned 是换路线的事件,它不牵连前面的说明。
   */
  show(on: (event: number) => boolean, turned: (event: number) => boolean): void {
    const shown = this.nodes.map(({ event }) => event === undefined || on(event));
    let beside = true;
    this.nodes.forEach(({ event }, i) => {
      if (event === undefined) shown[i] = beside;
      else beside = shown[i] === true;
    });
    beside = true;
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const event = this.nodes[i]?.event;
      if (event === undefined) shown[i] = beside && shown[i] === true;
      else beside = shown[i] === true || turned(event);
    }
    this.children = this.nodes.filter((_, i) => shown[i]).map(({ node }) => node);
  }
}

/** 会话树里算一条消息的事件:用户与自动送进去的话,和模型的每次回复。 */
const isMessage = (event: AgentEvent | undefined): boolean =>
  event?.type === "user/message" ||
  event?.type === "assistant/message" ||
  event?.type === "task/report" ||
  (event?.type === "custom/message" && event.display) ||
  (event?.type === "user/shell" && !event.excludeFromContext);

/** 导航事件前面那一段不在路线上的内容,写成一行;那一段什么也没有就不写。 */
function departedLine(
  events: readonly AgentEvent[],
  has: (index: number) => boolean,
  index: number,
): string {
  let messages = 0;
  let others = 0;
  for (let i = index - 1; i >= 0 && !has(i); i--) {
    if (isMessage(events[i])) messages += 1;
    else if (events[i]?.type !== "context/select") others += 1;
  }
  if (messages === 0) return others > 0 ? said("route selected") : "";
  return said(`${plural(messages, "message")} on other routes · /session tree to switch back`);
}

/** 画一条导航事件:留一行说明,再让整个对话区改按这条事件之后的路线显示。 */
export function followRoute(ctx: TuiContext, index: number): void {
  const { events } = ctx.log;
  const route = history(events, index + 1);
  const has = (event: number) => route.has(event);
  clearStepSelection(ctx);
  // 之后的说明回到根上,不能写进一个已经离开的步里。
  ctx.transcript = ctx.root;
  ctx.view.afterUser = false;
  const line = new Block();
  ctx.view.routeLines.set(index, line);
  ctx.root.addChild(line);
  /** 选路本身不是路线上的内容。它后面接着路线上的内容,或它就是最后一条时,它的那一行才是这一段的说明。 */
  const ends = (at: number) => {
    const next = events[at + 1];
    return at === index || (has(at + 1) && next?.type !== "context/branch");
  };
  const on = (at: number) => (events[at]?.type === "context/select" ? ends(at) : has(at));
  for (const [at, block] of ctx.view.routeLines)
    if (on(at)) block.setText(departedLine(events, has, at));
  ctx.root.show(on, (at) => ctx.view.routeLines.has(at));

  const latest = () => (ctx.view.foldSteps > 0 ? ctx.steps.slice(-ctx.view.foldSteps) : []);
  const before = new Set(ctx.steps);
  const wasLatest = new Set(latest());
  const steps = [...ctx.steps, ...ctx.view.otherSteps].sort(
    (a, b) => a.requestIndex - b.requestIndex,
  );
  ctx.steps = steps.filter((step) => has(step.requestIndex));
  ctx.view.otherSteps = steps.filter((step) => !has(step.requestIndex));
  for (const step of ctx.steps) if (!before.has(step)) refreshStep(ctx, step);
  // “最新几步”按当前路线算:换过来才成为最新的展开,被挤出去的折起。
  for (const step of latest()) if (!wasLatest.has(step)) unfoldStep(ctx, step);
  autoFold(ctx);
  ctx.tui.requestRender();
}
