import type { CompactionConfig } from "../../src/loop.js";
import { type PreparedModel, prepareModel } from "../../src/model.js";
import type { AssistantTurn, CompleteOptions, Provider } from "../../src/provider.js";

export function testModel(
  provider: Provider,
  compaction?: CompactionConfig,
  modelLocator = provider.model,
): PreparedModel {
  return prepareModel(
    { provider, modelLocator, contextWindow: compaction?.window ?? 100000 },
    compaction,
  );
}

/**
 * 脚本用完以后怎么办:
 * - throw:多出的请求直接抛错(缺省,脚本写少了会响亮地失败)
 * - done:回一个 `done` 的结束回合
 * - repeat:一直重复最后一条
 */
export type ScriptEnd = "throw" | "done" | "repeat";

const DONE: AssistantTurn = { text: "done", toolCalls: [], stopReason: "end" };

/** 按顺序返回脚本回合的假 Provider。 */
export function scripted(
  turns: AssistantTurn[],
  options: {
    after?: ScriptEnd;
    model?: string;
    /** 每次请求先调用一次;turn 是这次要返回的回合,脚本越界且 after=throw 时为 undefined。 */
    onCall?: (opts: CompleteOptions | undefined, turn: AssistantTurn | undefined) => void;
    extra?: Partial<Provider>;
  } = {},
): Provider {
  const after = options.after ?? "throw";
  let i = 0;
  return {
    model: options.model ?? "fake",
    async complete(_input, _tools, opts) {
      const n = i++;
      const turn =
        turns[n] ??
        (after === "done" ? DONE : after === "repeat" ? turns[turns.length - 1] : undefined);
      options.onCall?.(opts, turn);
      if (!turn) throw new Error(`脚本只有 ${turns.length} 个 turn,第 ${n + 1} 次请求越界`);
      return turn;
    },
    ...options.extra,
  };
}
