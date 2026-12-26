// /loop 的界面:命令、列表浮层、状态栏的一行。控制器在 loop.ts,这里只读它的状态与日志里的事实。
import { costOf, fmtCostApprox } from "../src/cost.js";
import { errorMessage } from "../src/providers/errors.js";
import { commandCatalogue, commandParts, expandEntry } from "./command-catalogue.js";
import { fmtTok, plural } from "./inspector-format.js";
import { fmtWait, type LoopSpec, type LoopState, parseLoop } from "./loop.js";
import { textReview } from "./session-view.js";
import { c } from "./theme.js";
import { hangLine } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { plainDisplayText } from "./tui-format.js";

const USAGE =
  "Usage: /loop INTERVAL PROMPT starts a loop (5m, 2h; 60s to 24h) · /loop lists them · /loop stop [N] stops one or all";

/** 它开的那几轮的请求数、token 与估价:按记下的事件范围从日志里取,不含旁问与评估。 */
function spend(ctx: TuiContext, loop: Readonly<LoopState>): string {
  const events = ctx.log.events;
  const requests = new Set<number>();
  for (const run of loop.runs)
    for (let i = run.from; i < (run.to ?? events.length); i++) {
      const e = events[i];
      if (e?.type === "request" && e.reason !== "side") requests.add(i);
    }
  if (!requests.size) return "no requests yet";
  let input = 0;
  let output = 0;
  let cost: number | undefined = 0;
  let receipts = 0;
  for (const e of events) {
    if (e.type !== "request/usage" || !requests.has(e.request) || !e.usage) continue;
    receipts++;
    input += e.usage.inputTokens;
    output += e.usage.outputTokens;
    const request = events[e.request];
    const price =
      request?.type === "request"
        ? ctx.priceFor(request.provider ? `${request.provider}/${request.model}` : request.model)
        : undefined;
    cost = price && cost !== undefined ? cost + costOf(e.usage, price) : undefined;
  }
  const parts = [`${plural(requests.size, "request")}`];
  if (receipts) parts.push(`${fmtTok(input)} tokens in`, `${fmtTok(output)} out`);
  // 有请求没报用量时不给金额,不猜。
  if (cost !== undefined && receipts === requests.size) parts.push(fmtCostApprox(cost));
  return parts.join(" · ");
}

function when(ctx: TuiContext, loop: Readonly<LoopState>): string {
  const loops = ctx.loops;
  if (loop.owed)
    return loops?.paused
      ? "due · waits for your next message"
      : "due · runs when the session is idle";
  return `next in ${fmtWait(loop.nextAt - (loops?.clock() ?? Date.now()))}`;
}

function open(ctx: TuiContext): void {
  const body = (width: number) => {
    const loops = ctx.loops?.list ?? [];
    if (!loops.length) return [c.muted("No loop is running."), "", c.muted(USAGE)].join("\n");
    return [
      // 首行折下来的部分对齐到编号之后;提示词行按它的前导空格悬挂。
      ...loops.flatMap((loop) => [
        ...hangLine(
          c.text(
            plainDisplayText(
              `#${loop.id} · every ${loop.label} · ${when(ctx, loop)} · fired ${loop.fired}× · ${spend(ctx, loop)}`,
            ),
          ),
          width,
          `#${loop.id} · `.length,
        ),
        ...hangLine(c.muted(`  ${plainDisplayText(loop.prompt)}`), width),
        "",
      ]),
      c.subtle(
        `${ctx.loops?.paused ? "Paused after a stop: your next message resumes the loops · " : ""}Each run is one full turn · /loop stop N stops one · /loop stop stops all`,
      ),
    ].join("\n");
  };
  ctx.dialog.open(
    textReview(
      "Loops",
      body,
      () => ctx.deps.terminal.rows,
      () => ctx.dialog.close(),
      () => ctx.tui.requestRender(),
    ),
  );
}

/**
 * 以 / 开头的提示:模板与技能每次到点展开;其余的说明原因,不建循环。
 * 照 Claude Code,标了 disable-model-invocation 的技能不由循环自动运行。
 */
function slashPrompt(ctx: TuiContext, prompt: string): Pick<LoopSpec, "expand"> | string {
  if (!prompt.startsWith("/")) return {};
  const [name, arg] = commandParts(prompt.slice(1));
  const entry = commandCatalogue(ctx).find((candidate) => candidate.name === name);
  if (entry?.kind !== "template" && entry?.kind !== "skill")
    return `A loop runs plain text, a prompt template or a skill; /${name} is ${entry ? "a command" : "none of these"}.`;
  if (entry.kind === "skill" && entry.skill.disableModelInvocation)
    return `/${name} is marked disable-model-invocation: it runs only when you type it, not from a loop.`;
  return { expand: () => expandEntry(entry, arg) };
}

export function loopCommand(ctx: TuiContext, arg: string): void {
  const loops = ctx.loops;
  if (!loops) {
    ctx.note(c.subtle("Loops are not available in this host."));
    return;
  }
  if (!arg) {
    open(ctx);
    return;
  }
  const stop = /^stop(?:\s+(\S+))?$/.exec(arg);
  if (stop) {
    const id = stop[1] === undefined ? undefined : Number(stop[1]);
    if (id !== undefined && !(Number.isInteger(id) && id > 0)) {
      ctx.note(c.danger("Usage: /loop stop [N]"));
      return;
    }
    // 停止那一行由日志里的 stop 事件画。
    if (!loops.stop(id))
      ctx.note(c.muted(id === undefined ? "No loop is running." : `No loop #${id}.`));
    return;
  }
  const spec = parseLoop(arg);
  const slash = "error" in spec ? spec.error : slashPrompt(ctx, spec.prompt);
  if ("error" in spec || typeof slash === "string") {
    ctx.note(c.danger(`✗ ${plainDisplayText(String(slash))}`));
    return;
  }
  try {
    loops.start({ ...spec, ...slash });
  } catch (error) {
    ctx.note(c.danger(`✗ The loop was not started: ${errorMessage(error)}`));
  }
  ctx.updateStatus();
}

/** 状态栏常驻的一行:有循环就看得见,不受 statusWidgets 的选择影响;倒计时到分钟。 */
export function loopStatusLine(ctx: TuiContext): string | undefined {
  const loops = ctx.loops;
  const list = loops?.list ?? [];
  const [first] = list;
  if (!loops || !first) return undefined;
  const name = list.length === 1 ? `Loop #${first.id}` : `${list.length} loops`;
  if (loops.paused) return `${name} · paused · your next message resumes it · /loop for details`;
  if (list.some((loop) => loop.owed)) return `${name} · due · runs when the session is idle`;
  const next = Math.min(...list.map((loop) => loop.nextAt)) - loops.clock();
  return `${name} · next in ${fmtWait(next)} · /loop for details`;
}
