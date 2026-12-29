// 账簿:每次请求是一步,一步一个容器。最新几步全开,更早的中间步骤自动折成一行账目(做了什么在左,调用数、用量、缓存命中率在右);
// 每轮最后的答复不折,往回翻总能直接读到结果;
// Shift+PgUp / Shift+PgDn 在请求间选择并把目标滚到视野顶,Enter 展开或折起,Esc 放开光标。
// 正文节点始终保留在容器里;折叠只切换渲染结果,后到的内容不会被旧快照覆盖。
// 请求号与事件号分开标注;这里只使用供应商报告的用量。

import type { AgentEvent, StopReason } from "../src/events.js";
import { summaryLine } from "./cards.js";
import { fmtTok, pctOf, plural } from "./inspector-format.js";
import { c, G, selectedText } from "./theme.js";
import { Block } from "./tui-block.js";
import type { StepView, TuiContext } from "./tui-context.js";
import { formatArgs } from "./tui-format.js";
import { Container, stripTerminalSequences, truncateToWidth, visibleWidth } from "./ui/index.js";

/** 缺省保持展开的最新步数;配置 foldSteps,0 = 从不自动折。 */
export const FOLD_STEPS = 3;

/** 账目里回复首行或调用参数最多留这么多列;再按屏幕宽度截。 */
const SUMMARY_COLUMNS = 160;

/** 折叠只决定显示什么,不搬走或复制子节点。 */
class StepBlock extends Container {
  constructor(private readonly collapsed: () => Block | undefined) {
    super();
  }

  override render(width: number): string[] {
    const summary = this.collapsed();
    return summary ? summary.render(width) : super.render(width);
  }
}

/** 开一步:新容器挂到根上,之后的节点都进它。 */
export function beginStep(ctx: TuiContext, n: number, requestIndex: number): StepView {
  const block = new StepBlock(() => (step.folded ? step.summary : undefined));
  const step: StepView = {
    n,
    requestIndex,
    block,
    summary: new Block(openHeading(ctx, n, requestIndex, false)),
    folded: false,
    pinned: false,
  };
  ctx.steps.push(step);
  ctx.root.addChild(block);
  ctx.transcript = block;
  return step;
}

/** 一步的账目:从它的 request 事件读到下一次 request 之前。做了什么与读数分开给,由行宽决定怎么摆。 */
function stepSummary(ctx: TuiContext, step: StepView): { did: string; facts: string } {
  const events = ctx.log.events;
  const req = events[step.requestIndex];
  let stop: StopReason | undefined;
  let calls = 0;
  let firstCall = "";
  let input = 0;
  let output = 0;
  let cacheRead: number | undefined;
  let reply = "";
  let failed: string | undefined;
  let compacted = false;
  let branched = false;
  let returned = false;
  for (let i = step.requestIndex + 1; i < events.length; i++) {
    const e = events[i] as AgentEvent;
    if (e.type === "request" && e.reason !== "side") break;
    if (e.type === "request/usage" && e.request === step.requestIndex) {
      returned = true;
      if (e.usage) {
        input = e.usage.inputTokens;
        output = e.usage.outputTokens;
        cacheRead = e.usage.cacheReadTokens;
      }
    } else if (e.type === "context/branch" && e.request === step.requestIndex) {
      branched = true;
      reply = summaryLine(e.summary, SUMMARY_COLUMNS);
    } else if (
      e.type === "assistant/message" &&
      req?.type === "request" &&
      req.reason !== "branch-summary"
    ) {
      stop = e.stopReason;
      calls += e.toolCalls.length;
      const tc = e.toolCalls[0];
      if (tc && !firstCall)
        firstCall = `${summaryLine(tc.name, 40)}  ${summaryLine(formatArgs(tc.args), SUMMARY_COLUMNS)}`;
      if (e.usage && e.request === undefined) {
        input += e.usage.inputTokens;
        output += e.usage.outputTokens;
        if (e.usage.cacheReadTokens !== undefined)
          cacheRead = (cacheRead ?? 0) + e.usage.cacheReadTokens;
      }
      if (e.text && !reply) reply = summaryLine(e.text, SUMMARY_COLUMNS);
    } else if (e.type === "request/error" && (e.request ?? step.requestIndex) === step.requestIndex)
      failed = e.kind ?? "error";
    else if (e.type === "session/interrupt") returned = true;
    else if (e.type === "compaction") compacted = true;
  }
  const kind =
    req?.type === "request" && req.reason === "branch-summary"
      ? `branch summary${branched ? " applied" : returned ? " · source route kept" : " · generating"}`
      : req?.type === "request" && req.reason === "compaction"
        ? "summary"
        : stop
          ? // 正常答完与要了工具从内容就看得出来,只写不寻常的两种。
            { end: "", tool: "", aborted: "interrupted", length: "output limit" }[stop]
          : "waiting";
  const facts = [
    ...(failed ? [c.danger(`${G.err} ${failed}`)] : kind ? [kind] : []),
    ...(calls > 0 ? [`${plural(calls, "call")}`] : []),
    ...(input > 0 ? [`in ${fmtTok(input)} · out ${fmtTok(output)}`] : []),
    ...(cacheRead !== undefined && input > 0 ? [`cache ${pctOf(cacheRead, input)}`] : []),
    ...(compacted ? ["≈ compacted"] : []),
  ];
  return { did: reply || firstCall, facts: facts.join(" · ") };
}

type RequestEvent = Extract<AgentEvent, { type: "request" }>;
const modelName = (request: RequestEvent): string =>
  `${request.selectedModel ? `${request.selectedModel} → ` : ""}${request.provider ? `${request.provider}/` : ""}${request.model}`;

/** 编号标出一次请求从哪里开始;模型写在页头,这里只在与上一次请求不同时写。 */
function openHeading(ctx: TuiContext, n: number, index: number, selected: boolean): string {
  const request = ctx.log.events[index];
  const before = ctx.log.events[ctx.steps[n - 2]?.requestIndex ?? -1];
  const detail =
    request?.type === "request"
      ? [
          ...(before?.type === "request" && modelName(before) !== modelName(request)
            ? [modelName(request)]
            : []),
          ...(request.reason === "compaction"
            ? ["compaction"]
            : request.reason === "branch-summary"
              ? ["branch summary"]
              : []),
        ]
          .map((part) => ` · ${part}`)
          .join("")
      : "";
  const head = `#${n}`;
  return selected
    ? `${selectedText(`${G.cursor} ${head}`)}${c.subtle(detail)}`
    : c.subtle(`── ${head}${detail}`);
}

function summaryText(
  ctx: TuiContext,
  step: StepView,
  selected: boolean,
): string | ((width: number) => string) {
  if (!step.folded) return openHeading(ctx, step.n, step.requestIndex, selected);
  const { did, facts } = stepSummary(ctx, step);
  const head = selected
    ? selectedText(`${G.cursor} #${step.n}`)
    : `${c.subtle(G.fold)} ${c.muted(`#${step.n}`)}`;
  // 一步一行:读数靠右对齐,上下几步能直接比;窄屏先截短做了什么,读数保留。
  return (width) => {
    const room = width - visibleWidth(head) - 2 - visibleWidth(facts) - (facts ? 2 : 0);
    const left = `${head}  ${room >= 8 ? (selected ? c.text : c.muted)(truncateToWidth(did, room)) : ""}`;
    const gap = width - visibleWidth(left) - visibleWidth(facts);
    return truncateToWidth(`${left}${" ".repeat(Math.max(0, gap))}${c.subtle(facts)}`, width);
  };
}

export function foldStep(ctx: TuiContext, step: StepView): void {
  if (step.folded) return;
  step.folded = true;
  refreshStep(ctx, step);
  ctx.tui.requestRender();
}

export function unfoldStep(ctx: TuiContext, step: StepView): void {
  if (!step.folded) return;
  step.folded = false;
  refreshStep(ctx, step);
  ctx.tui.requestRender();
}

/** 新的一步开始时,把最新 keep 步之外的自动折起;每轮最后的答复与用户手动展开过的(pinned)不折。 */
export function autoFold(ctx: TuiContext): void {
  const keep = ctx.view.foldSteps;
  if (keep <= 0) return;
  const older = ctx.steps.slice(0, Math.max(0, ctx.steps.length - keep));
  for (const s of older) if (!s.folded && !s.pinned && !s.answer) foldStep(ctx, s);
}

/** 同一标题节点在展开与折叠间复用;选择变化时两种状态都更新。 */
export function refreshSummaries(ctx: TuiContext): void {
  for (const step of ctx.steps) refreshStep(ctx, step);
}

/** 新事件只刷新当前请求的摘要;旧请求没有变化,不重新扫描历史。 */
export function refreshStep(ctx: TuiContext, step: StepView): void {
  step.summary.setText(summaryText(ctx, step, ctx.steps[ctx.view.selectedStep ?? -1] === step));
}

/** 光标移一步(delta ±1);没有光标时向前从最后一步起,向后从第一步起。 */
export function selectStep(ctx: TuiContext, delta: 1 | -1): StepView | undefined {
  const n = ctx.steps.length;
  if (n === 0) return undefined;
  const cur = ctx.view.selectedStep;
  let next: number;
  if (cur === undefined) next = delta < 0 ? n - 1 : 0;
  else next = Math.min(n - 1, Math.max(0, cur + delta));
  ctx.view.selectedStep = next;
  refreshSummaries(ctx);
  scrollToStep(ctx, ctx.steps[next] as StepView);
  ctx.updateStatus();
  return ctx.steps[next];
}

export function clearStepSelection(ctx: TuiContext): boolean {
  if (ctx.view.selectedStep === undefined) return false;
  ctx.view.selectedStep = undefined;
  refreshSummaries(ctx);
  ctx.updateStatus();
  return true;
}

/** Enter:折起的展开(记为 pinned,之后不再自动折),展开的折起。 */
export function toggleSelectedStep(ctx: TuiContext): boolean {
  const i = ctx.view.selectedStep;
  const step = i === undefined ? undefined : ctx.steps[i];
  if (!step) return false;
  if (step.folded) {
    unfoldStep(ctx, step);
    step.pinned = true;
  } else {
    foldStep(ctx, step);
    step.pinned = false;
  }
  scrollToStep(ctx, step);
  return true;
}

/** 备用屏:把这一步滚到视野顶。偏移 = 根上它之前所有节点的渲染高度之和。主屏没有滚动,只有光标。 */
export function scrollToStep(ctx: TuiContext, step: StepView): void {
  const scroll = ctx.scroll;
  if (!scroll) return;
  const width = ctx.deps.terminal.columns;
  let offset = 0;
  for (const child of ctx.root.children) {
    if (child === step.block) break;
    offset += child.render(width).length;
  }
  // 请求间隔不属于跳转目标;矮窗口只有一两行正文空间时也要先看见标题。
  const leading = step.block.render(width).findIndex((line) => stripTerminalSequences(line).trim());
  if (leading > 0) offset += leading;
  scroll.scrollTo(offset, { disableFollow: true });
  ctx.tui.requestRender();
}
