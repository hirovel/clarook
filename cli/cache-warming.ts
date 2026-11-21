// 缓存保活的宿主一侧:把配置里的存活期、价格和扩展的改写交给内核。
import type { AgentOptions } from "../src/agent.js";
import type { CacheWarmingAction, CacheWarmingDecision } from "../src/cache-warming.js";
import type { ModelSettings } from "./model-settings.js";

export type CacheWarmingDecisionEvent = Pick<
  CacheWarmingDecision,
  "warmCost" | "missCost" | "continuationProbability" | "action"
>;
export type CacheWarmingDecisionHandler = (
  event: CacheWarmingDecisionEvent,
) =>
  | { action?: CacheWarmingAction }
  | undefined
  | Promise<{ action?: CacheWarmingAction } | undefined>;

/** 内核要的保活配置。providerName 取当前所选供应商:被路由到别处的请求内核本来就不保。 */
export function cacheWarmingOptions(options: {
  mode: NonNullable<AgentOptions["cacheWarming"]>["mode"];
  settings: () => Pick<ModelSettings, "priceFor" | "cacheFor"> | undefined;
  providerName: () => string;
  handlers?: () => readonly CacheWarmingDecisionHandler[];
}): NonNullable<AgentOptions["cacheWarming"]> {
  return {
    ...(options.mode && { mode: options.mode }),
    facts: (request) => {
      const providerName = options.providerName();
      const name = `${providerName}/${request.provider.model}`;
      const cache = options.settings()?.cacheFor?.(name);
      const price = options.settings()?.priceFor?.(name);
      return {
        providerName,
        ...(cache?.ttlSeconds !== undefined && { ttlMs: cache.ttlSeconds * 1000 }),
        ...(price && { price }),
        // 预算式思考的预算由输出上限推出,换成 1 token 重发会改变缓存键。
        replayable: !(
          cache?.thinkingMode === "budget" &&
          request.effort !== undefined &&
          request.effort !== "off"
        ),
      };
    },
    // 最后一个给出 action 的处理器生效。
    decide: async (decision) => {
      let action: CacheWarmingAction | undefined;
      for (const handler of options.handlers?.() ?? []) {
        const result = await handler({
          warmCost: decision.warmCost,
          missCost: decision.missCost,
          continuationProbability: decision.continuationProbability,
          action: decision.action,
        });
        if (result?.action === "warm" || result?.action === "stop") action = result.action;
      }
      return action;
    },
  };
}
