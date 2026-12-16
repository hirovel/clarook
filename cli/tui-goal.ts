// /goal 的界面:命令、状态浮层、状态栏的一行。控制器在 goal.ts,这里只读它的状态与日志里的事实。
import { costOf, fmtCostApprox } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { errorMessage } from "../src/providers/errors.js";
import { type GoalState, unfinishedGoal } from "./goal.js";
import { fmtTok, pctOf } from "./inspector-format.js";
import { textReview } from "./session-view.js";
import { c } from "./theme.js";
import { hangLine } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { plainDisplayText } from "./tui-format.js";

/** 标签列宽:最长的标签 Last check 加一格。 */
const LABEL = 11;
const USAGE = "Usage: /goal CONDITION sets a goal · /goal shows it · /goal clear ends it";

/** 评估请求的合计:token 与估价都从日志里这些请求的用量取。 */
function checkCost(ctx: TuiContext, g: Readonly<GoalState>): string {
  if (!g.checks.length) return "no checks yet";
  const events = ctx.log.events;
  let input = 0;
  let output = 0;
  let cached: number | undefined = 0;
  let cost: number | undefined = 0;
  let reported = 0;
  for (const index of g.checks) {
    const receipt = events.find(
      (e): e is Extract<AgentEvent, { type: "request/usage" }> =>
        e.type === "request/usage" && e.request === index,
    );
    const request = events[index];
    if (!receipt?.usage || request?.type !== "request") {
      cost = undefined;
      continue;
    }
    reported++;
    input += receipt.usage.inputTokens;
    output += receipt.usage.outputTokens;
    // 有一次没报缓存就不给命中率,不猜。
    cached =
      cached === undefined || receipt.usage.cacheReadTokens === undefined
        ? undefined
        : cached + receipt.usage.cacheReadTokens;
    const price = ctx.priceFor(
      request.provider ? `${request.provider}/${request.model}` : request.model,
    );
    cost = price && cost !== undefined ? cost + costOf(receipt.usage, price) : undefined;
  }
  const parts = [`${g.checks.length} check${g.checks.length === 1 ? "" : "s"}`];
  if (reported) {
    parts.push(`${fmtTok(input)} tokens in`, `${fmtTok(output)} out`);
    if (input > 0 && cached !== undefined) parts.push(`cache ${pctOf(cached, input)}`);
  }
  if (cost !== undefined) parts.push(fmtCostApprox(cost));
  return parts.join(" · ");
}

function stateText(g: Readonly<GoalState>): string {
  switch (g.phase) {
    case "active":
      return g.waiting
        ? "active · waiting for sub-agents to report; checked after the turn that follows"
        : `active · round ${g.round + 1} is running or about to run`;
    case "checking":
      return `checking round ${g.round}`;
    case "paused":
      return `paused: ${g.reason ?? "no reason recorded"} · your next message resumes it`;
    case "ended":
      return g.ended === "met"
        ? "ended · met"
        : g.ended === "impossible"
          ? `ended · impossible${g.reason ? `: ${g.reason}` : ""}`
          : g.ended === "navigated"
            ? "ended · the session moved to another point in its history"
            : "ended · cleared";
  }
}

function open(ctx: TuiContext): void {
  const body = (width: number) => {
    const g = ctx.goal?.state;
    if (!g) {
      const left = unfinishedGoal(ctx.log.events);
      return [
        c.muted("No goal is active."),
        ...(left !== undefined
          ? ["", c.muted(`The last goal ended with the previous run: ${plainDisplayText(left)}`)]
          : []),
        "",
        c.muted(USAGE),
      ].join("\n");
    }
    // 值折行后续行对齐到值那一列,不顶回行首。
    const row = (k: string, v: string) =>
      hangLine(`${c.muted(k.padEnd(LABEL))} ${c.text(plainDisplayText(v))}`, width, LABEL + 1).join(
        "\n",
      );
    const last = g.last;
    return [
      row("Condition", g.condition),
      row("State", stateText(g)),
      row("Rounds", String(g.round)),
      row(
        "Last check",
        last
          ? `round ${last.round} · ${last.met ? "met" : last.impossible ? "impossible" : "not met"}${last.reason ? `: ${last.reason}` : ""}`
          : "none yet",
      ),
      row("Checks", checkCost(ctx, g)),
      "",
      c.subtle(
        g.phase === "ended"
          ? "/goal CONDITION sets a new goal"
          : "Each check is one request, listed as goal check in the inspector (Ctrl+R) · /goal clear ends it",
      ),
    ].join("\n");
  };
  ctx.dialog.open(
    textReview(
      "Goal",
      body,
      () => ctx.deps.terminal.rows,
      () => ctx.dialog.close(),
      () => ctx.tui.requestRender(),
    ),
  );
}

/** submit 交给入口层:/goal CONDITION 以条件原文作为一条普通用户消息发出(运行中按插话投递)。 */
export async function goalCommand(
  ctx: TuiContext,
  arg: string,
  submit: (text: string) => Promise<void>,
): Promise<void> {
  const goal = ctx.goal;
  if (!goal) {
    ctx.note(c.subtle("Goal mode is not available in this host."));
    return;
  }
  if (!arg) {
    open(ctx);
    return;
  }
  if (arg === "clear") {
    // 结束那一行由日志里的 end 事件画。
    if (!goal.clear()) ctx.note(c.muted("No goal is active."));
    return;
  }
  try {
    goal.set(arg);
  } catch (error) {
    ctx.note(c.danger(`✗ The goal was not set: ${errorMessage(error)}`));
    return;
  }
  ctx.updateStatus();
  await submit(arg);
}

/** 状态栏常驻的一行:目标在跑就看得见,不受 statusWidgets 的选择影响。 */
export function goalStatusLine(ctx: TuiContext): string | undefined {
  const g = ctx.goal?.state;
  if (!g || g.phase === "ended") return undefined;
  if (g.phase === "paused")
    return "Goal · paused · your next message resumes it · /goal for details";
  const state =
    g.phase === "checking"
      ? `checking round ${g.round}`
      : g.waiting
        ? // 子任务都结束了还在等:回报被扣住(Esc 之后),随下一条消息送达。
          ctx.deps.tasks?.busy === false
          ? "waiting · the sub-agent reports go with your next message"
          : "waiting for sub-agents to report"
        : `round ${g.round + 1}`;
  return `Goal · ${state} · /goal for details · Esc stops`;
}
