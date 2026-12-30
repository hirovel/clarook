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
import {
  Container,
  clickChildren,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "./ui/index.js";

/** 缺省保持展开的最新步数;配置 foldSteps,0 = 从不自动折。 */
export const FOLD_STEPS = 3;

/** 账目里回复首行或调用参数最多留这么多列;再按屏幕宽度截。 */
const SUMMARY_COLUMNS = 160;

/** 折叠只决定显示什么,不搬走或复制子节点。 */
class StepBlock extends Container {
  constructor(private readonly collapsed: () => Block | undefined) {
    super();
  }

  /** 折起的一步固定一行。 */
  rowCount(): number | undefined {
    return this.collapsed() ? 1 : undefined;
  }

  override render(width: number): string[] {
    const summary = this.collapsed();
    return summary ? summary.render(width) : super.render(width);
  }

  click(row: number, col: number, width: number): boolean {
    const summary = this.collapsed();
    return summary ? summary.click(row, col, width) : clickChildren(this.children, row, col, width);
  }
}

/** 开一步:新容器挂到根上,之后的节点都进它。 */
export function beginStep(ctx: TuiContext, n: number, requestIndex: number): StepView {
  const block = new StepBlock(() => (step.folded ? step.summary : undefined));
  const detail = headingDetail(ctx, requestIndex);
  const step: StepView = {
    n,
    requestIndex,
    detail,
    block,
    summary: new Block(openHeading({ n, detail }, false)),
    folded: false,
    pinned: false,
  };
  step.summary.onClick = () => {
    toggleStep(ctx, step);
    return true;
  };
  ctx.steps.push(step);
  ctx.root.addChild(block);
  ctx.transcript = block;
  return step;
}

/** 一步的账目:从它的 request 事件读到下一次 request 之前。做了什么与读数分开给,由行宽决定怎么摆。 */
function stepSummary(
  ctx: TuiContext,
  step: StepView,
): { did: string; marks: string[]; facts: string[] } {
  const { log } = ctx;
  const req = log.at(step.requestIndex);
  let stop: StopReason | undefined;
  let calls = 0;
  let failures = 0;
  let unknown = 0;
  let firstCall = "";
  let input = 0;
  let output = 0;
  let cacheRead: number | undefined;
  let reply = "";
  let failed: string | undefined;
  let compacted = false;
  let branched = false;
  let returned = false;
  for (let i = step.requestIndex + 1; ; i++) {
    const e = log.at(i);
    if (!e) break;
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
      // 折成一行时标题的井号没有意义。
      if (e.text && !reply)
        reply = summaryLine(e.text.replace(/^\s*#{1,6}\s+/, ""), SUMMARY_COLUMNS);
    } else if (e.type === "request/error" && (e.request ?? step.requestIndex) === step.requestIndex)
      failed = e.kind ?? "error";
    else if (e.type === "tool/result") {
      // 脚本里的调用不算:左边的调用数也只数模型自己发起的。
      if (e.callEvent !== undefined && log.at(e.callEvent)?.type === "tool/call") continue;
      if (e.outcome === "unknown") unknown += 1;
      else if (e.isError) failures += 1;
    } else if (e.type === "session/interrupt") returned = true;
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
  const marks = [
    ...(failed ? [c.danger(`${G.err} ${failed}`)] : []),
    ...(failures > 0 ? [c.danger(`${G.err} ${failures} failed`)] : []),
    ...(unknown > 0 ? [c.notice(`${G.ask} ${unknown} unknown`)] : []),
  ];
  const facts = [
    ...(kind && !failed ? [kind] : []),
    ...(calls > 0 ? [`${plural(calls, "call")}`] : []),
    ...(input > 0 ? [`in ${fmtTok(input)} · out ${fmtTok(output)}`] : []),
    ...(cacheRead !== undefined && input > 0 ? [`cache ${pctOf(cacheRead, input)}`] : []),
    ...(compacted ? ["≈ compacted"] : []),
  ];
  return { did: reply || firstCall, marks, facts: facts.map(c.subtle) };
}

type RequestEvent = Extract<AgentEvent, { type: "request" }>;
const modelName = (request: RequestEvent): string =>
  `${request.selectedModel ? `${request.selectedModel} → ` : ""}${request.provider ? `${request.provider}/` : ""}${request.model}`;

/** 模型写在页头,标题里只在与这条路线上的上一次请求不同时写;开步时定下,之后换路线也不变。 */
function headingDetail(ctx: TuiContext, index: number): string {
  const request = ctx.log.at(index);
  const before = ctx.log.at(ctx.steps.at(-1)?.requestIndex);
  return request?.type === "request"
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
}

/** 编号标出一次请求从哪里开始。 */
function openHeading({ n, detail }: Pick<StepView, "n" | "detail">, selected: boolean): string {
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
  if (!step.folded) return openHeading(step, selected);
  // 看不见的步不取内容:恢复长会话时绝大多数折起的步从来没有被画过。
  let summary: ReturnType<typeof stepSummary> | undefined;
  const head = selected
    ? selectedText(`${G.cursor} #${step.n}`)
    : `${c.subtle(G.fold)} ${c.muted(`#${step.n}`)}`;
  // 一步一行:读数靠右对齐,上下几步能直接比;窄屏先截短做了什么,读数保留。
  // 失败记号排在读数前面,从右边截时最后才丢;有记号的行先丢读数,给“做了什么”留出地方。
  return (width) => {
    summary ??= stepSummary(ctx, step);
    const { did, marks, facts: readings } = summary;
    const own = visibleWidth(head) + 2;
    const measure = (count: number) => {
      const facts = [...marks, ...readings.slice(0, count)].join(c.subtle(" · "));
      const taken = visibleWidth(facts);
      return { facts, taken, room: width - own - taken - (facts ? 2 : 0) };
    };
    let count = readings.length;
    while (marks.length > 0 && count > 0 && measure(count).room < 8) count -= 1;
    const { facts, taken, room } = measure(count);
    const said = room >= 8 ? truncateToWidth(did, room) : "";
    const gap = width - own - visibleWidth(said) - taken;
    const line = `${head}  ${said && (selected ? c.text : c.muted)(said)}${" ".repeat(Math.max(0, gap))}${facts}`;
    return gap >= 0 ? line : truncateToWidth(line, width);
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

/**
 * 把最新 keep 步之外的自动折起;每轮最后的答复与用户手动展开过的(pinned)不折。
 * 每次都从头看:foldSteps 可能刚在 /settings 里调小,更早的几步也要折。
 */
export function autoFold(ctx: TuiContext): void {
  const keep = ctx.view.foldSteps;
  if (keep <= 0) return;
  const end = ctx.steps.length - keep;
  for (let i = 0; i < end; i++) {
    const s = ctx.steps[i];
    if (s && !s.folded && !s.pinned && !s.answer) foldStep(ctx, s);
  }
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

/** 折起的展开(记为 pinned,之后不再自动折),展开的折起。 */
function toggleStep(ctx: TuiContext, step: StepView): void {
  step.pinned = step.folded;
  if (step.folded) unfoldStep(ctx, step);
  else foldStep(ctx, step);
}

/** Enter:折起或展开光标所在的那一步。 */
export function toggleSelectedStep(ctx: TuiContext): boolean {
  const i = ctx.view.selectedStep;
  const step = i === undefined ? undefined : ctx.steps[i];
  if (!step) return false;
  toggleStep(ctx, step);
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
