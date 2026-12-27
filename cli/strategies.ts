import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type CompactionPayload,
  type CompactionStrategy,
  checkpointSummary,
  clearToolResults,
  estimateAfter,
  llmSummarize,
  nativeCompact,
  pipeline,
} from "../src/compaction.js";
import {
  DEFAULT_COMPACTION_SETTINGS,
  renamedSummaryTemplateError,
  summaryPrompt,
} from "../src/compaction-presets.js";
import type { Preset } from "../src/config.js";
import type { AgentEvent } from "../src/events.js";
import { type CompactionConfig, compactionThreshold } from "../src/loop.js";
import type { Provider } from "../src/provider.js";
import { validateCompactionName } from "../src/settings.js";
import { parsePreservation } from "./args.js";
import { acquireExtensionCode } from "./extension-code.js";

/** 自动压缩阈值之下预留给回复与工具结果的 token 数。 */
export const RESERVE = DEFAULT_COMPACTION_SETTINGS.compactionReserve;

type SummaryOptions = NonNullable<Parameters<typeof llmSummarize>[0]>;
export const BUILTIN_STRATEGIES: Record<string, (options?: SummaryOptions) => CompactionStrategy> =
  {
    llm: (options) => llmSummarize(options),
    clear: () => clearToolResults(),
    pipeline: (options) => pipeline(clearToolResults(), llmSummarize(options)),
    summary: (options) => checkpointSummary(options),
    native: () => nativeCompact(),
  };

/** 可以预演的策略:本文件造出的内置文字策略。原生压缩由供应商决定,外部模块可能有副作用,都不预演。 */
const rehearsable = new WeakSet<CompactionStrategy>();
const rehearsalProvider: Provider = {
  model: "rehearsal",
  complete: async () => ({ text: "…", toolCalls: [], stopReason: "end" }),
};

/**
 * 现在压缩会换掉多少:把真正的策略对着一个不联网、摘要只回一个字的 provider 跑一遍。
 * 切点、保留策略与“无事可做”的判断因此就是压缩时的那一份;payload 为 null 时真压缩也走不到摘要请求。
 * tokens 是被替换部分的估算,不含摘要自己的长度。不能预演的策略返回 undefined。
 */
export async function rehearseCompaction(
  config: CompactionConfig,
  events: readonly AgentEvent[],
  window: number,
): Promise<{ payload: CompactionPayload | null; tokens: number } | undefined> {
  if (!rehearsable.has(config.strategy) || !window) return undefined;
  const payload = await config.strategy({
    events,
    window,
    targetTokens: compactionThreshold(window, config.reserveTokens, config.ratio),
    provider: rehearsalProvider,
    ...(config.preservation && { preservation: config.preservation }),
  });
  return { payload, tokens: payload ? estimateAfter(events) - estimateAfter(events, payload) : 0 };
}

export type CompactionSettings = Pick<
  Preset,
  | "compaction"
  | "compactionReserve"
  | "compactionRatio"
  | "compactionTrigger"
  | "compactionTiming"
  | "compactionPrompt"
  | "compactionMaxTokens"
  | "compactionAcceptance"
  | "compactionAppendCallPaths"
  | "compactionLogPointer"
  | "preservation"
>;

/** 模板正文只有一个加载入口；设置预览与运行策略用同一份文本。 */
export async function loadSummaryPrompt(value: string, cwd = process.cwd()): Promise<string> {
  const builtin = summaryPrompt(value);
  if (builtin !== undefined) return builtin;
  const renamed = renamedSummaryTemplateError(value);
  if (renamed) throw new Error(renamed);
  if (!/\.md$/i.test(value))
    throw new Error(
      `Unknown summary template "${value}"; choose a built-in template or a .md file.`,
    );
  const prompt = await readFile(resolve(cwd, value), "utf8");
  if (!prompt.trim()) throw new Error(`Summary template ${value} is empty.`);
  return prompt;
}

/**
 * 压缩策略:内置名,或外部模块路径(扩展点)。模块用 default 导出一个 CompactionStrategy 函数,
 * 例如 `export default async (input) => ({ cleared: [...], strategy: "我的策略" })`。
 * 这样对比新策略不必改仓库代码:`pnpm once -- "任务" --compaction ./my-strategy.mjs --json`。
 */
export async function loadCompactionStrategy(
  name: string,
  options?: SummaryOptions,
  cwd = process.cwd(),
): Promise<CompactionStrategy> {
  validateCompactionName(name);
  const builtin = Object.hasOwn(BUILTIN_STRATEGIES, name) && BUILTIN_STRATEGIES[name];
  if (builtin) {
    const strategy = builtin(options);
    if (!strategy.native) rehearsable.add(strategy);
    return strategy;
  }
  // 与扩展同一个入口:TypeScript 策略文件也能用 enum 与不带扩展名的相对导入。
  const code = acquireExtensionCode();
  let mod: { default?: unknown; strategy?: unknown };
  try {
    mod = (await code.import(resolve(cwd, name))) as typeof mod;
  } finally {
    code.dispose();
  }
  const fn = mod.default ?? mod.strategy;
  if (typeof fn !== "function") {
    throw new Error(`compaction strategy module ${name} must default-export a function`);
  }
  return fn as CompactionStrategy;
}

export async function buildCompaction(
  values: CompactionSettings,
  window: number,
  cwd = process.cwd(),
): Promise<CompactionConfig> {
  const settings = { ...DEFAULT_COMPACTION_SETTINGS, ...values };
  const summaryOptions = ["llm", "pipeline", "summary"].includes(settings.compaction)
    ? {
        ...(settings.compaction === "summary" && settings.compactionPrompt === "checkpoint"
          ? {}
          : { prompt: await loadSummaryPrompt(settings.compactionPrompt, cwd) }),
        maxTokens: settings.compactionMaxTokens,
        acceptance: settings.compactionAcceptance,
        ...(settings.compaction === "summary"
          ? {}
          : { appendCallPaths: settings.compactionAppendCallPaths }),
      }
    : undefined;
  return {
    strategy: await loadCompactionStrategy(settings.compaction, summaryOptions, cwd),
    window,
    reserveTokens: settings.compactionReserve,
    ratio: settings.compactionRatio,
    trigger: settings.compactionTrigger,
    timing: settings.compactionTiming,
    acceptance: settings.compactionAcceptance,
    logPointer: settings.compactionLogPointer,
    preservation: parsePreservation(
      settings.preservation ?? DEFAULT_COMPACTION_SETTINGS.preservation,
      settings.compaction,
    ).policy,
  };
}
