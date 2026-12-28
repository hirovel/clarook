import type { QueueMode } from "../src/agent.js";
import type { CacheWarmingMode } from "../src/cache-warming.js";
import { type ModelChoice, resolveModelCycle } from "./model-settings.js";
import type { SessionSetup } from "./session-setup.js";

// 设置的读写语义与终端布局分离。运行值来自现有状态;保存值来自配置;变化进入事件日志。

import { DEFAULT_COMPACTION_SETTINGS } from "../src/compaction-presets.js";
import type { Preset, ResultView } from "../src/config.js";
import { now } from "../src/events.js";
import { DEFAULT_PLAN_REMINDER } from "../src/plan.js";
import type { EffortLevel } from "../src/provider.js";
import { errorMessage } from "../src/providers/errors.js";
import { currentSessionSync, type SessionSync, setSessionSync } from "../src/recording.js";
import {
  formatSetting,
  getSetting,
  PART_SLOTS,
  PRESET_SETTINGS,
  parseSetting,
  parseSkillSources,
  type SettingDef,
  type SettingLayers,
  setSetting,
  settingDef,
  settingSource,
} from "../src/settings.js";
import {
  configuredValue,
  emptySetting,
  type SetupScope,
  sameSetting,
  setupSnapshot,
} from "../src/setup.js";
import { parsePreservation } from "./args.js";
import { DEFAULT_RESULT_VIEWS } from "./cards.js";
import { chooseFileHistory, fileHistoryEnabled } from "./file-history.js";
import type { Parts } from "./parts.js";
import type { ReviewMode } from "./review.js";
import { buildCompaction, loadSummaryPrompt } from "./strategies.js";
import type { TuiContext } from "./tui-context.js";
import { applySlotValue, currentCompactionSettings } from "./tui-slots.js";

/** 模型切换只更新实际运行值;显示和保存默认值由各入口负责。 */
export function switchModel(ctx: TuiContext, name: string): void {
  // 会话正在换或资源还在准备时,切换会落到旧会话上;回合进行中可以切。
  if (ctx.work.preparing)
    throw new Error("Cannot switch models while the session is preparing; try again in a moment.");
  if (!ctx.deps.settings) throw new Error("settings interface not configured");
  const choice = ctx.deps.settings.switchModel(name);
  // 空闲时可以先选上再登录;运行中选一个没有 key 的,下一次请求就会让这一轮失败。
  const refusal = ctx.work.busy && (ctx.deps.switchRefusal?.(choice) ?? choice.unavailable);
  if (refusal) throw new Error(refusal);
  ctx.agent.setProvider(choice.provider);
  applyModelChoice(ctx, choice);
}

/** 注册刷新与手动切换共用显示更新,不改变当前 effort 或再次设置适配器。 */
export function applyModelChoice(ctx: TuiContext, choice: ModelChoice): void {
  const { capabilitySource: _source, virtual: _virtual, ...info } = ctx.model.info;
  ctx.model.info = {
    ...info,
    model: choice.model,
    providerName: choice.providerName,
    contextWindow: choice.contextWindow,
    ...(choice.capabilitySource && { capabilitySource: choice.capabilitySource }),
    ...(choice.virtual && { virtual: true }),
  };
  if (choice.price) ctx.deps.price = choice.price;
  else delete ctx.deps.price;
  if (choice.unavailable) ctx.deps.unavailable = choice.unavailable;
  else delete ctx.deps.unavailable;
  ctx.model.effortLevels = choice.effortLevels;
  ctx.model.contextWindow = choice.contextWindow;
  ctx.compaction.window = choice.contextWindow;
  ctx.updateHeader();
  ctx.updateStatus();
}

export function effectiveSetting(ctx: TuiContext, def: SettingDef): unknown {
  const baseValue = () => getSetting(ctx.setupBase, def.key) ?? def.builtin;
  if (Object.hasOwn(DEFAULT_COMPACTION_SETTINGS, def.key))
    return getSetting(currentCompactionSettings(ctx), def.key);
  switch (def.key) {
    case "subagents.completion":
      return ctx.deps.tasks?.completion ?? baseValue();
    case "subagents.maxConcurrent":
      return ctx.deps.tasks?.maxConcurrent ?? baseValue();
    case "lifecycleErrorPolicy":
      return ctx.work.lifecycleErrorPolicy;
    case "inputErrorPolicy":
      return ctx.work.inputErrorPolicy;
    case "saveInputs":
      return ctx.deps.inputs?.saving ?? ctx.deps.saveInputs ?? true;
    case "sessionSync":
      return currentSessionSync();
    case "fileHistory":
      return fileHistoryEnabled(ctx.log);
    case "model":
      return `${ctx.model.info.providerName}/${ctx.model.info.model}`;
    case "mcpReconnect":
      return ctx.deps.mcpReconnect ?? [];
    case "modelCycle":
      return ctx.deps.modelCycle ?? [];
    case "screen":
      return ctx.deps.screen ?? "alt";
    case "fold":
      return ctx.view.foldResults;
    case "foldLines":
      return ctx.view.foldLines;
    case "foldSteps":
      return ctx.view.foldSteps;
    case "externalEditor":
      return ctx.deps.externalEditor ?? "";
    case "doubleEscape":
      return ctx.deps.doubleEscape ?? "tree";
    case "statusStyle":
      return ctx.deps.statusStyle ?? "rail";
    case "statusWidgets":
      return ctx.deps.statusWidgets ?? def.builtin;
    case "showCostEstimate":
      return ctx.deps.showCostEstimate ?? false;
    case "results":
      return ctx.view.results;
    case "notify":
      return ctx.deps.notify ?? "unfocused";
    case "facts.repeats":
    case "facts.slow":
    case "facts.date": {
      const key = def.key.slice(6) as "repeats" | "slow" | "date";
      return ctx.agent.facts?.[key] ?? true;
    }
    case "plan":
      return ctx.tools.some((t) => t.name === "plan") && !ctx.slots.disabledTools.has("plan");
    case "planReminder":
      return ctx.agent.planReminder ?? DEFAULT_PLAN_REMINDER;
    case "autoRetry":
      return ctx.agent.autoRetry;
    case "cacheWarming":
      return ctx.agent.cacheWarming;
    case "review":
      return ctx.deps.review?.mode ?? baseValue();
    case "reviewModel":
      return ctx.deps.review ? ctx.deps.review.model : baseValue();
    case "tools.disable": {
      const off = [...ctx.slots.disabledTools].filter((n) => n !== "plan");
      return off.length > 0 ? off : undefined;
    }
    case "toolPrompts":
      return ctx.slots.toolPrompts.style ?? "explain";
    case "execution":
      return ctx.slots.state.execution ?? "sequential";
    case "steering":
      return ctx.slots.state.steering ?? "step";
    case "parts":
      return ctx.deps.parts?.parts ?? baseValue();
    case "steeringMode":
      return ctx.agent.steeringMode;
    case "followUpMode":
      return ctx.agent.followUpMode;
    case "effort":
      return ctx.agent.effort;
    default:
      return baseValue();
  }
}

export function sourceOf(ctx: TuiContext, def: SettingDef, effective: unknown): string {
  for (let i = ctx.log.events.length - 1; i >= 0; i--) {
    const e = ctx.log.events[i];
    if (
      e?.type === "ext/event" &&
      e.source === "setup" &&
      e.kind === "setting" &&
      e.payload.key === def.key &&
      e.payload.scope === "session"
    ) {
      if (sameSetting(e.payload.value, effective)) return "recorded change in this session";
      break;
    }
  }
  const layers: SettingLayers = ctx.deps.settings?.settingLayers?.() ?? {};
  const source = settingSource(def, effective, layers);
  // 值相同不证明来源:显式参数也可能恰好等于默认值。
  return source === "flag" ? "runtime value; source not recorded" : `matches ${source}`;
}

export function setupRead(ctx: TuiContext, def: SettingDef, scope: SetupScope): unknown {
  if (def.key === "model" && scope === "defaults")
    return (
      getSetting(ctx.deps.settings?.settingLayers?.().defaults, "model") ??
      ctx.deps.settings?.defaultModel?.()
    );
  return scope === "session"
    ? effectiveSetting(ctx, def)
    : configuredValue(def, ctx.deps.settings?.settingLayers?.().defaults);
}

const SLOT_SETTINGS = new Set([
  "compaction",
  "compactionTrigger",
  "compactionTiming",
  "compactionPrompt",
  "compactionMaxTokens",
  "compactionAcceptance",
  "compactionAppendCallPaths",
  "compactionLogPointer",
  "preservation",
  "execution",
  "steering",
  "steeringMode",
  "followUpMode",
  "toolPrompts",
  "parts",
]);
const DISPLAY_SETTINGS = new Set([
  "fold",
  "foldLines",
  "foldSteps",
  "externalEditor",
  "doubleEscape",
  "statusStyle",
  "statusWidgets",
  "results",
  "showCostEstimate",
  "notify",
]);
const SOURCE_SETTING_TIMING =
  "for future sessions or an explicit system rebuild; restoring history keeps its recorded setup and text";

export function settingTiming(ctx: TuiContext, def: SettingDef, scope: SetupScope): string {
  if (scope === "defaults")
    return def.key.startsWith("prompt.")
      ? `Saved ${SOURCE_SETTING_TIMING}. This session stays unchanged.`
      : "Saved for future starts; this session stays unchanged.";
  if (def.key === "saveInputs")
    return "Changes local input saving now. Turning off removes the saved snapshot, keeping inputs in memory.";
  if (def.key === "sessionSync")
    return "Applies now to this session, its sub-agent sessions and sessions opened later in this run.";
  if (def.key === "mcpReconnect") return "Applies when the next session connection is prepared.";
  if (def.key === "modelCycle") return "Used the next time a cycle key is pressed.";
  if (def.key === "fileHistory")
    return "Applies to the next write or edit. Files saved earlier stay restorable.";
  if (def.scope === "next start")
    return def.key.startsWith("prompt.")
      ? `Used ${SOURCE_SETTING_TIMING}. Switch to Saved defaults to change it.`
      : "Requires a restart. Switch to Saved defaults to change it.";
  if (def.key === "plan" && !ctx.tools.some((t) => t.name === "plan"))
    return "Plan tool is not loaded. Enable it in Saved defaults and restart.";
  if (ctx.work.busy && SLOT_SETTINGS.has(def.key))
    return "This strategy cannot change mid-turn. Wait, or close setup and press Esc to interrupt.";
  if (DISPLAY_SETTINGS.has(def.key)) return "Changes the interface immediately.";
  if (def.key === "effort" || def.key === "model") return "Used by the next model request.";
  if (def.key === "review" || def.key === "reviewModel")
    return "Used the next time a turn that changed files ends.";
  if (def.key === "subagents.maxConcurrent")
    return "Applies to new tasks and resumes. Existing tasks keep running when lowered.";
  if (def.key === "subagents.completion")
    return "Applies to future background completions. Browsing tasks does not call the model.";
  if (
    [
      "compaction",
      "compactionTrigger",
      "compactionTiming",
      "compactionReserve",
      "compactionRatio",
      "compactionPrompt",
      "compactionMaxTokens",
      "compactionAcceptance",
      "compactionAppendCallPaths",
      "compactionLogPointer",
      "preservation",
    ].includes(def.key)
  )
    return "Used by the next compaction check; existing history stays unchanged.";
  return "Used by the next turn. An in-flight request keeps its current settings.";
}

/** 实际修改运行状态;调用前由 changeSetting 验证作用域和生效条件。 */
export async function applySettingNow(
  ctx: TuiContext,
  def: SettingDef,
  value: unknown,
): Promise<void> {
  const { view } = ctx;
  switch (def.key) {
    case "subagents.completion":
    case "subagents.maxConcurrent":
      if (!ctx.deps.tasks) throw new Error("Task management is not available in this view.");
      ctx.deps.tasks.configure(
        def.key === "subagents.completion"
          ? { completion: value as "continue" | "notify" }
          : { maxConcurrent: value as number },
      );
      ctx.updateStatus();
      return;
    case "lifecycleErrorPolicy":
      ctx.work.lifecycleErrorPolicy = value as "stop" | "continue";
      return;
    case "inputErrorPolicy":
      ctx.work.inputErrorPolicy = value as "stop" | "continue";
      return;
    case "saveInputs":
      ctx.deps.inputs?.configure(value as boolean);
      ctx.deps.saveInputs = value as boolean;
      return;
    case "sessionSync":
      setSessionSync(value as SessionSync);
      return;
    case "fileHistory":
      chooseFileHistory(ctx.log, value as boolean);
      return;
    case "mcpReconnect":
      ctx.deps.mcpReconnect = value as string[];
      break;
    case "modelCycle":
      ctx.deps.modelCycle = value as string[];
      return;
    case "model": {
      const name = value ?? ctx.deps.settings?.defaultModel?.();
      if (!name)
        throw new Error("No default model is configured. Choose a model or use /login first.");
      switchModel(ctx, String(name));
      return;
    }
    case "fold":
      view.foldResults = value as boolean;
      ctx.redrawResults?.();
      return;
    case "foldLines":
      view.foldLines = value as number;
      ctx.redrawResults?.();
      return;
    case "foldSteps":
      view.foldSteps = value as number;
      return;
    case "externalEditor":
      ctx.deps.externalEditor = String(value ?? "");
      return;
    case "doubleEscape":
      ctx.deps.doubleEscape = value as "tree" | "none";
      return;
    case "statusStyle":
      ctx.deps.statusStyle = value as "rail" | "capsules" | "tiles" | "classic";
      ctx.updateStatus();
      return;
    case "statusWidgets":
      ctx.deps.statusWidgets = [...(value as string[])];
      ctx.updateStatus();
      return;
    case "showCostEstimate":
      ctx.deps.showCostEstimate = value as boolean;
      ctx.updateStatus();
      return;
    case "results":
      view.results = { ...DEFAULT_RESULT_VIEWS, ...((value as Record<string, ResultView>) ?? {}) };
      ctx.redrawResults?.();
      return;
    case "notify":
      ctx.deps.notify = value as "unfocused" | "always" | "off";
      return;
    case "compactionReserve":
      ctx.compaction.reserveTokens = value as number;
      ctx.updateStatus();
      return;
    case "compactionRatio":
      ctx.compaction.ratio = value as number;
      ctx.updateStatus();
      return;
    case "facts.repeats":
    case "facts.slow":
    case "facts.date":
      ctx.agent.configure({ facts: { ...ctx.agent.facts, [def.key.slice(6)]: value as boolean } });
      return;
    case "planReminder":
      ctx.agent.configure({ planReminder: value as number });
      return;
    case "autoRetry":
      ctx.agent.configure({ autoRetry: value as boolean });
      return;
    case "cacheWarming":
      ctx.agent.configure({ cacheWarming: value as CacheWarmingMode });
      return;
    case "review":
    case "reviewModel":
      if (!ctx.deps.review) throw new Error("Review is not available in this view.");
      if (def.key === "review") ctx.deps.review.mode = value as ReviewMode;
      else ctx.deps.review.model = (value as string | undefined) || undefined;
      return;
    case "plan":
      if (!ctx.tools.some((t) => t.name === "plan"))
        throw new Error(
          "the plan tool is not loaded in this session; enable it in Saved defaults and restart",
        );
      if (value) ctx.slots.disabledTools.delete("plan");
      else ctx.slots.disabledTools.add("plan");
      ctx.applyTools?.();
      return;
    case "tools.disable": {
      const plan = ctx.slots.disabledTools.has("plan");
      ctx.slots.disabledTools.clear();
      for (const name of (value as string[] | undefined) ?? []) ctx.slots.disabledTools.add(name);
      if (plan) ctx.slots.disabledTools.add("plan");
      ctx.slots.lateTools.forget();
      ctx.applyTools?.();
      return;
    }
    case "toolPrompts":
    case "compaction":
    case "compactionPrompt":
    case "compactionMaxTokens":
    case "compactionAcceptance":
    case "compactionAppendCallPaths":
    case "compactionLogPointer":
    case "compactionTrigger":
    case "compactionTiming":
    case "execution":
    case "steering":
      return applySlotValue(ctx, def.key, String(value));
    case "preservation":
      if (value === undefined) {
        delete ctx.compaction.preservation;
        ctx.slots.state.preservation = "";
        return;
      }
      return applySlotValue(ctx, def.key, String(value));
    case "parts":
      applyParts(ctx, (value ?? {}) as Parts);
      return;
    case "steeringMode":
    case "followUpMode":
      ctx.agent.configure({ [def.key]: value as QueueMode });
      ctx.updateStatus();
      return;
    case "effort":
      ctx.agent.setEffort(value as EffortLevel | undefined);
      ctx.updateStatus();
      return;
    default:
      return;
  }
}

/** 换件:重新解析全部可选槽,下一个 turn 生效;每个变化的槽记一条 session/slot。 */
function applyParts(ctx: TuiContext, next: Parts): void {
  const registry = ctx.deps.parts;
  if (!registry) {
    if (Object.keys(next).length)
      throw new Error("This view has no prepared extensions to choose parts from.");
    return;
  }
  const before = registry.parts;
  registry.choose(next);
  for (const slot of PART_SLOTS) ctx.agent.setSlot(slot, registry.slot(slot));
  for (const slot of PART_SLOTS)
    if (before[slot] !== next[slot])
      ctx.log.append({
        type: "session/slot",
        at: now(),
        slot: `parts.${slot}`,
        value: next[slot] ?? "unset",
      });
  ctx.updateStatus();
}

export type SettingChange = {
  ok: boolean;
  message: string;
  /** 改动本身已作为事实画在对话里时,只剩何时生效与存没存。 */
  detail?: string;
};

/** 先准备完整策略再替换全部组成项,避免组合只切换了一半。 */
export async function changeCompactionReference(
  ctx: TuiContext,
  values: Preset,
  scope: SetupScope,
): Promise<SettingChange> {
  try {
    const ensureIdle = () => {
      if (scope === "session" && ctx.work.busy)
        throw new Error(
          "This composition cannot change mid-turn. Wait, or press Esc to interrupt.",
        );
    };
    ensureIdle();
    const entries = Object.keys(DEFAULT_COMPACTION_SETTINGS).map((key) => {
      const def = settingDef(key);
      if (!def) throw new Error(`Unknown compaction setting: ${key}`);
      const value = getSetting(values, key);
      validate(def, value);
      return [key, value] as const;
    });
    const next = await buildCompaction(values, ctx.compaction.window, ctx.cwd);
    ensureIdle();
    if (scope === "defaults") {
      if (!ctx.deps.settings?.saveSettings)
        throw new Error("Saving this composition is not available here. Use This session.");
      await ctx.deps.settings.saveSettings(Object.fromEntries(entries));
    } else {
      delete ctx.compaction.preservation;
      Object.assign(ctx.compaction, next);
      for (const key of [
        "compaction",
        "compactionPrompt",
        "compactionMaxTokens",
        "compactionAppendCallPaths",
        "preservation",
      ])
        ctx.slots.state[key] = String(getSetting(values, key) ?? "");
      ctx.updateStatus();
    }
    for (const [key, value] of entries)
      ctx.log.append({
        type: "ext/event",
        at: now(),
        source: "setup",
        kind: "setting",
        payload: { key, value, scope },
      });
    if (scope === "session") ctx.persistSetup();
    return {
      ok: true,
      message:
        scope === "session"
          ? "Context composition applied. Used by the next compaction check; no request sent."
          : "Context composition saved for future starts. This session stays unchanged.",
    };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

function validate(def: SettingDef, value: unknown): void {
  if (def.key === "subagents.maxSteps" && value === null) return;
  if (def.key === "prompt.skills.sources") parseSkillSources(value);
  if (
    def.key === "prompt.skills.include" &&
    value !== "all" &&
    (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !name.trim()))
  )
    throw new Error("prompt.skills.include takes all or a list of skill names.");
  if (value === undefined) {
    if (def.builtin !== undefined)
      throw new Error(`${def.key} needs a value; choose its recommended value to reset it.`);
    return;
  }
  if (def.type === "bool" && typeof value !== "boolean")
    throw new Error(`${def.key} takes on or off`);
  if (def.type === "number") parseSetting(def, String(value));
  if (def.type === "enum") parseSetting(def, String(value));
  if (def.key === "preservation") parsePreservation(String(value));
  if (
    def.key === "statusWidgets" &&
    (!Array.isArray(value) || value.some((id) => !def.items?.includes(id)))
  )
    throw new Error("statusWidgets takes a list of registered status readings.");
}

/** session 只改运行态;defaults 先可靠落盘;both 仅对可即时应用的设置先应用再保存。 */
export async function changeSetting(
  ctx: TuiContext,
  def: SettingDef,
  value: unknown,
  scope: SetupScope | "both",
  /** 恢复缺省:存进配置时清掉这个键(跟随内置缺省),value 仍是当前的内置值,用于回执与记录。 */
  follow = false,
): Promise<SettingChange> {
  try {
    validate(def, value);
    if (def.key === "compactionPrompt") await loadSummaryPrompt(String(value), ctx.cwd);
    if (def.key === "modelCycle" && ctx.deps.settings) {
      const [pattern] = resolveModelCycle(value as string[], ctx.deps.settings).unmatched;
      if (pattern) throw new Error(`No model matches "${pattern}".`);
    }
    const save = ctx.deps.settings?.saveSetting;
    if (scope === "defaults") {
      if (!save)
        throw new Error(
          "Saving is not available here. Use This session to make a temporary change.",
        );
      await save(def.key, follow ? undefined : value);
      ctx.log.append({
        type: "ext/event",
        at: now(),
        source: "setup",
        kind: "setting",
        payload: { key: def.key, value, scope: "defaults" },
      });
      const layers = ctx.deps.settings?.settingLayers?.();
      const overridden = getSetting(layers?.preset, def.key) !== undefined;
      return {
        ok: true,
        message: `${def.key} → ${formatSetting(def, value)} · ${def.key.startsWith("prompt.") ? `saved ${SOURCE_SETTING_TIMING}; this session unchanged` : "saved for future starts; this session unchanged"}${def.key === "compaction" ? " · strategy loads at startup" : ""}${overridden ? ` · preset ${layers?.presetName ?? ""} still overrides defaults` : ""}`,
      };
    }
    if (def.scope === "next start") {
      if (scope === "session") throw new Error(settingTiming(ctx, def, "session"));
      if (!save)
        throw new Error(
          "This setting cannot change in this session, and saving is not available here.",
        );
      await save(def.key, follow ? undefined : value);
      return { ok: true, message: describeChange(def, value, undefined, true) };
    }
    if (ctx.work.busy && SLOT_SETTINGS.has(def.key))
      throw new Error(settingTiming(ctx, def, "session"));
    await applySettingNow(ctx, def, value ?? def.builtin);
    ctx.log.append({
      type: "ext/event",
      at: now(),
      source: "setup",
      kind: "setting",
      payload: { key: def.key, value, scope: "session" },
    });
    ctx.persistSetup();
    if (scope === "both" && save) {
      try {
        await save(def.key, follow ? undefined : value);
      } catch (err) {
        return {
          ok: false,
          message: `${def.key} changed for this session, but was not saved: ${errorMessage(err)}. Retry saving in Saved defaults.`,
        };
      }
    }
    const detail = `${settingTiming(ctx, def, "session").replace(/\.$/, "")}${scope === "both" ? (save ? " · saved to config" : " · not saved: no config here") : " · this session only"}`;
    return {
      ok: true,
      message: `${def.key} → ${formatSetting(def, value)} · ${detail}`,
      detail,
    };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

export function parseTyped(arg: string): { def: SettingDef; value: unknown } | string {
  const [, key = "", rest] = /^\s*(\S+)(?:\s+([\s\S]*))?$/.exec(arg) ?? [];
  const def = settingDef(key);
  if (!def) return `unknown setting ${key} · /settings lists them`;
  if (rest === undefined) return `usage: /settings ${def.key} <value> · ${def.note}`;
  try {
    return { def, value: parseSetting(def, rest) };
  } catch (err) {
    return errorMessage(err);
  }
}

export function describeChange(
  def: SettingDef,
  value: unknown,
  applied: string | undefined,
  saved: boolean,
): string {
  return [
    `${def.key} → ${formatSetting(def, value)}`,
    applied ||
      (def.scope === "now"
        ? "in effect now"
        : def.key.startsWith("prompt.")
          ? `used ${SOURCE_SETTING_TIMING}; this session unchanged`
          : "takes effect at the next start"),
    saved ? "saved to config" : "not saved: no config here",
  ].join(" · ");
}

export type { Preset };

/** 每个界面第一次取到的生效值(启动时):之后与它比较,判断某个键是否被用户在会话中改过。 */
const startedSetup = new WeakMap<TuiContext, Preset>();

export function captureSessionSetup(ctx: TuiContext): SessionSetup {
  let values = setupSnapshot(PRESET_SETTINGS, (def) => effectiveSetting(ctx, def));
  // 项目设置层给的值不随会话保存:启动后没被改过的键写用户自己那几层的值。
  // 恢复时项目受信,项目层照常盖在上面;不受信,项目定的命令和扩展不会从旧会话里回来。
  // 与启动时的同一种读数比较:生效值有自己的规整(工具表不含 plan、模型带供应商名),和参数形态对不上。
  const started = startedSetup.get(ctx) ?? structuredClone(values);
  startedSetup.set(ctx, started);
  for (const [key, value] of Object.entries(ctx.deps.withoutProject ?? {})) {
    if (!sameSetting(getSetting(values, key), getSetting(started, key))) continue;
    const def = settingDef(key);
    values = setSetting(values, key, value ?? (def ? emptySetting(def) : undefined));
  }
  return {
    values,
    tools: ctx.agent.tools.map((tool) => tool.name),
    descriptions: structuredClone(ctx.slots.toolPrompts.descriptions ?? {}),
  };
}
