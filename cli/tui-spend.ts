// 几次请求花了多少:/goal 的检查、/loop 的几轮、/btw 的一问共用这一份口径,都从日志里的事实取。
import { costOf, fmtCostApprox, type Price } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { fmtTok, pctOf } from "./inspector-format.js";
import type { TuiContext } from "./tui-context.js";

/** 一次请求或保活所用模型的价格;记了供应商就按它查,与用量累计同一个键。 */
export function requestPrice(
  ctx: TuiContext,
  request: { provider?: string; model: string },
): Price | undefined {
  return ctx.priceFor(request.provider ? `${request.provider}/${request.model}` : request.model);
}

/** 这些请求的 token、命中率与估价,一项一段。有一次没报缓存就不给命中率,有一次算不出就不给金额,不猜。 */
export function spendParts(
  ctx: TuiContext,
  events: readonly AgentEvent[],
  requests: ReadonlySet<number>,
): { tokens: string[]; cache: string[]; cost: string[] } {
  let input = 0;
  let output = 0;
  let cached: number | undefined = 0;
  let cost: number | undefined = 0;
  let reported = 0;
  for (const e of events) {
    if (e.type !== "request/usage" || !requests.has(e.request) || !e.usage) continue;
    const request = events[e.request];
    if (request?.type !== "request") continue;
    reported++;
    input += e.usage.inputTokens;
    output += e.usage.outputTokens;
    cached =
      cached === undefined || e.usage.cacheReadTokens === undefined
        ? undefined
        : cached + e.usage.cacheReadTokens;
    const price = requestPrice(ctx, request);
    cost = price && cost !== undefined ? cost + costOf(e.usage, price) : undefined;
  }
  return {
    tokens: reported ? [`${fmtTok(input)} tokens in`, `${fmtTok(output)} out`] : [],
    cache: input > 0 && cached !== undefined ? [`cache ${pctOf(cached, input)}`] : [],
    cost: cost !== undefined && reported === requests.size ? [fmtCostApprox(cost)] : [],
  };
}
