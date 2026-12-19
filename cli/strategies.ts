import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type CompactionStrategy,
  checkpointSummary,
  clearToolResults,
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
import type { CompactionConfig } from "../src/loop.js";
import { isCompactionModulePath, parsePreservation } from "./args.js";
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

/** 保存配置只验证名称语法,不能为检查模块路径提前执行用户脚本。 */
export function validateCompactionName(name: string): void {
  if (Object.hasOwn(BUILTIN_STRATEGIES, name) || isCompactionModulePath(name)) return;
  throw new Error(
    `unknown compaction strategy "${name}"; choices: ${Object.keys(BUILTIN_STRATEGIES).join(" ")}, or a module path`,
  );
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
  if (builtin) return builtin(options);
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
