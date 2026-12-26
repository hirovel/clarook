// 旁问 /btw:用下一次正常请求的同一前缀加一条问题发一次请求,答案只在浮层里看,不进对话。
// 问与答记成一条 ext/event(source btw),恢复会话后 /btw 仍能重开;请求本身记为 side,照常计费。
import { costOf, fmtCostApprox } from "../src/cost.js";
import { type AgentEvent, now, sideRequestAsking } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import { selection } from "../src/tool-discovery.js";
import { fmtTok, pctOf } from "./inspector-format.js";
import { textReview } from "./session-view.js";
import { c, markdownTheme } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { plainDisplayText } from "./tui-format.js";
import { Markdown } from "./ui/index.js";

/** 模型看到的固定前缀;问题接在后面。 */
export const SIDE_PROMPT =
  "Side question from the user, to be answered from the conversation so far. Do not call tools; if answering needs something not in the conversation, say what is missing.\n\n";
const TOOL_ONLY =
  "The model tried to call a tool instead of answering. Ask this in the conversation.";
const TOOL_AFTER =
  "The model then tried to call a tool, so this answer may be incomplete. Ask this in the conversation.";
const CANCELLED = "Cancelled: the session was closed before the answer arrived.";

type Exchange = {
  question: string;
  model: string;
  answer?: string;
  error?: string;
  request?: number;
};

/** 每个会话日志同一时间至多一个进行中的旁问;结束后以日志里的 ext/event 为准。 */
const running = new WeakMap<EventLog, { ex: Exchange; abort: AbortController }>();

/** 界面停止(换会话、重载、退出)时取消它的旁问;关浮层不调这里。 */
export function cancelSideQuestions(ctx: TuiContext): void {
  for (const log of ctx.logs()) running.get(log)?.abort.abort();
}

function recorded(log: EventLog): Exchange | undefined {
  for (let index = log.events.length - 1; index >= 0; index--) {
    const e = log.events[index];
    if (e?.type !== "ext/event" || e.source !== "btw") continue;
    const p = e.payload;
    return {
      question: String(p.question),
      model: String(p.model),
      ...(typeof p.answer === "string" && { answer: p.answer }),
      ...(typeof p.error === "string" && { error: p.error }),
      ...(typeof p.request === "number" && { request: p.request }),
    };
  }
  return undefined;
}

/** 页脚:用量与估价都从日志里这次请求的事实取,恢复后也一样。 */
function footer(ctx: TuiContext, log: EventLog, ex: Exchange): string {
  const parts = ["Not added to the conversation"];
  const request = ex.request === undefined ? undefined : log.events[ex.request];
  const receipt = log.events.find(
    (e): e is Extract<AgentEvent, { type: "request/usage" }> =>
      e.type === "request/usage" && e.request === ex.request,
  );
  const usage = receipt?.usage;
  if (usage && request?.type === "request") {
    parts.push(`${fmtTok(usage.inputTokens)} tokens in`, `${fmtTok(usage.outputTokens)} out`);
    if (usage.cacheReadTokens !== undefined && usage.inputTokens > 0)
      parts.push(`cache ${pctOf(usage.cacheReadTokens, usage.inputTokens)}`);
    const price = ctx.priceFor(
      request.provider ? `${request.provider}/${request.model}` : request.model,
    );
    if (price) parts.push(fmtCostApprox(costOf(usage, price)));
  }
  return c.subtle(parts.join(" · "));
}

function open(ctx: TuiContext, log: EventLog, ex: Exchange): void {
  const body = (width: number) => {
    const answer =
      ex.error !== undefined
        ? c.danger(plainDisplayText(ex.error))
        : ex.answer === undefined
          ? c.muted(`Asking… ${plainDisplayText(ex.model)}`)
          : new Markdown(plainDisplayText(ex.answer), 0, 0, markdownTheme, { color: c.text })
              .render(width)
              .join("\n");
    // 没发出去的拒绝没有用量可报,不加页脚。
    const done = ex.request !== undefined && (ex.answer !== undefined || ex.error !== undefined);
    return [
      c.muted(plainDisplayText(ex.question)),
      "",
      answer,
      ...(done ? ["", footer(ctx, log, ex)] : []),
    ].join("\n");
  };
  ctx.dialog.open(
    textReview(
      "Side question",
      body,
      () => ctx.deps.terminal.rows,
      () => ctx.dialog.close(),
      () => ctx.tui.requestRender(),
    ),
  );
}

export function btwCommand(ctx: TuiContext, question: string): void {
  const log = ctx.log;
  const current = running.get(log)?.ex;
  if (!question) {
    const last = current ?? recorded(log);
    if (last) open(ctx, log, last);
    else ctx.note(c.muted("No side question yet. Usage: /btw QUESTION"));
    return;
  }
  // 两个同时进行的旁问没有用处:拒绝第二个,第一个用 /btw 看。
  if (current) {
    ctx.note(c.muted("A side question is still running; /btw shows it."));
    return;
  }
  const ex: Exchange = {
    question,
    model: `${ctx.model.info.providerName}/${ctx.model.info.model}`,
  };
  const abort = new AbortController();
  const entry = { ex, abort };
  running.set(log, entry);
  const from = log.events.length;
  open(ctx, log, ex);
  const prompt = SIDE_PROMPT + question;
  // 与正常请求同一份工具声明:旁问是第一次请求时,同样先等声明给模型的 MCP 服务器。
  Promise.resolve(ctx.deps.mcp?.waitForDeclared?.(selection(log.events) ?? [], abort.signal))
    .then(() => ctx.agent.ask(prompt, abort.signal))
    .then(
      ({ request, turn }) => {
        ex.request = request;
        const sent = log.events[request];
        if (sent?.type === "request")
          ex.model = sent.provider ? `${sent.provider}/${sent.model}` : sent.model;
        // 适配器收到取消时可能带着半截回答正常返回;半截不当答案。
        if (turn.stopReason === "aborted") ex.error = CANCELLED;
        else {
          const text = turn.text.trim();
          // 先写了半句再调工具:半句照给,后面说明它原本想调工具。
          ex.answer = !turn.toolCalls.length
            ? text || "(empty answer)"
            : text
              ? `${text}\n\n${TOOL_AFTER}`
              : TOOL_ONLY;
        }
      },
      (error: unknown) => {
        ex.error = abort.signal.aborted ? CANCELLED : errorMessage(error);
        // 同时在路上的目标评估也是 side 请求:按问的原文认自己那条。
        const index = sideRequestAsking(log.events, from, prompt);
        if (index !== undefined) ex.request = index;
      },
    )
    .finally(() => {
      if (running.get(log) === entry) running.delete(log);
      // 没有发出请求的拒绝(花费上限之类)只在浮层里说,不进日志。
      if (ex.request !== undefined)
        try {
          log.append({
            type: "ext/event",
            at: now(),
            source: "btw",
            kind: "exchange",
            payload: { ...ex },
          });
        } catch (error) {
          ex.error ??= errorMessage(error);
        }
      if (ctx.active()) ctx.tui.requestRender();
    });
}
