// 只保存可序列化工作配置。连接、凭据、界面偏好都不从历史恢复。

import { summaryPrompt } from "../src/compaction-presets.js";
import type { Preset } from "../src/config.js";
import { type AgentEvent, now } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import {
  getSetting,
  isCompactionModulePath,
  isPathSetting,
  PRESET_SETTINGS,
  setSetting,
} from "../src/settings.js";
import { sameSetting } from "../src/setup.js";
import type { CommonArgs } from "./args.js";

const DISPLAY_KEYS = new Set([
  "saveInputs",
  "sessionSync",
  "fileHistory",
  "screen",
  "fold",
  "foldLines",
  "foldSteps",
  "externalEditor",
  "doubleEscape",
  "statusStyle",
  "theme",
  "inlineImages",
  "mermaid",
  "animation",
  "redraw",
  "imageWidthCells",
  "statusWidgets",
  "showCostEstimate",
  "results",
  "notify",
  "checkUpdates",
  "offline",
  "modelCycle",
  // 项目信任的缺省值是用户此刻的决定,不随会话恢复:旧会话里记过 always 不该让项目代码在之后不经询问就加载。
  "projectTrust",
]);
/** 能让进程执行代码或命令的设置:续接时取用户当前的值,不取会话记录里的。 */
const CODE_KEYS = ["extensions", "extensionDiscovery", "extensionOptions", "afterEdit"] as const;
/** 指向磁盘上文件的提示词设置:别人给的会话不能指定读哪个文件发给模型。 */
const FILE_KEYS = ["systemPromptFile", "appendSystemPromptFile"] as const;
export const WORK_SETTINGS = PRESET_SETTINGS.filter((def) => !DISPLAY_KEYS.has(def.key));
export type SessionSetup = {
  values: Preset;
  tools: string[];
  descriptions?: Record<string, string>;
};

/** 每份日志最后写入的方案(序列化后)。界面每次刷新状态都会来问一次,不能每次倒查整份日志。 */
const recordedSetups = new WeakMap<EventLog, string>();

export function recordSessionSetup(log: EventLog, setup: SessionSetup): void {
  let values: Preset = { ...setup.values };
  for (const key of DISPLAY_KEYS) values = setSetting(values, key, undefined);
  const payload = { ...setup, values };
  const next = JSON.stringify(payload);
  let previous = recordedSetups.get(log);
  if (previous === undefined) {
    // 这份日志第一次来问(恢复的会话):倒查一次。日志只追加,快照只从这里写,之后凭记下的那份比。
    for (let i = log.events.length - 1; i >= 0; i--) {
      const e = log.events[i];
      if (e?.type === "ext/event" && e.source === "setup" && e.kind === "snapshot") {
        previous = JSON.stringify(e.payload);
        break;
      }
    }
  }
  recordedSetups.set(log, next);
  if (previous === next) return;
  log.append({ type: "ext/event", at: now(), source: "setup", kind: "snapshot", payload });
}

export function restoreSessionSetup(
  events: readonly AgentEvent[],
  defaults: Preset,
): { setup: SessionSetup; missing: string[] } {
  let values: Preset = {};
  let tools: string[] = [];
  let descriptions: Record<string, string> | undefined;
  for (const event of events) {
    if (event.type === "ext/event" && event.source === "setup") {
      if (event.kind === "snapshot") {
        const stored = event.payload as SessionSetup;
        values = structuredClone(stored.values ?? {});
        tools = [...(stored.tools ?? [])];
        descriptions = stored.descriptions;
      } else if (
        event.kind === "setting" &&
        event.payload.scope === "session" &&
        typeof event.payload.key === "string"
      ) {
        values = setSetting(values, event.payload.key, event.payload.value ?? null);
      }
    } else if (event.type === "session/start" || event.type === "session/model") {
      values = setSetting(values, "model", event.model);
    } else if (event.type === "session/slot") {
      const { slot, value } = event;
      if (slot === "execution" || slot === "steering") values = setSetting(values, slot, value);
      else if (slot === "compaction" || slot === "compactionTrigger" || slot === "compactionTiming")
        values = setSetting(values, slot, value);
      else if (slot === "tools")
        values = setSetting(
          values,
          "tools.disable",
          value === "all" ? [] : value.replace(/^off: /, "").split(" "),
        );
      else if (slot === "preservation") values = setSetting(values, slot, value || null);
    }
  }
  const missing = WORK_SETTINGS.filter(
    (def) => !isPathSetting(def) && getSetting(values, def.key) === undefined,
  ).map((def) => def.key);
  for (const key of missing) values = setSetting(values, key, getSetting(defaults, key) ?? null);
  // 老日志未记录外部扩展清单时也必须让用户看到补全来源。
  if (values.extensions === undefined) missing.push("extensions");
  // 会话文件可能是别人给的:能执行代码或命令的键不从记录里取,只听用户此刻的设置。
  // 一次性模式与 RPC 本来就不从日志取扩展清单;项目信任同理,不随会话恢复。
  const current = values as Record<string, unknown>;
  const keys: (keyof Preset)[] = [...CODE_KEYS, ...FILE_KEYS];
  // 压缩策略写成模块路径时同样执行代码,摘要模板写成 .md 路径时同样读文件;内置名照记录恢复。
  const names = {
    compaction: (value: string) => !isCompactionModulePath(value),
    compactionPrompt: (value: string) => summaryPrompt(value) !== undefined,
  };
  for (const key of ["compaction", "compactionPrompt"] as const) {
    const value = values[key];
    // null 是“这一项不设”。
    if (value == null || value === defaults[key] || names[key](value)) continue;
    keys.push(key);
    missing.push(key);
  }
  for (const key of keys) {
    if (defaults[key] === undefined) delete current[key];
    else current[key] = structuredClone(defaults[key]);
  }
  values.extensions ??= [];
  return { setup: { values, tools, ...(descriptions && { descriptions }) }, missing };
}

export function withCurrentDisplay(values: Preset, current: Preset): Preset {
  for (const key of DISPLAY_KEYS) values = setSetting(values, key, getSetting(current, key));
  return values;
}

const RESUMED_KEYS = ["model", "effort", "steeringMode", "followUpMode", "parts"] as const;
/** 界面恢复时命令行可以盖过记录的项。shellOutput 只在这里:无界面恢复本来就不从记录取它。 */
const OVERRIDE_KEYS = [...RESUMED_KEYS, "shellOutput"] as const;
type ResumedArgs = { preset?: string } & { [K in (typeof OVERRIDE_KEYS)[number]]?: unknown };

/** 这一次命令行明确给出的恢复项:显式参数,其次显式 --preset 里的值。 */
function explicitResumed(
  args: ResumedArgs,
  presets: Record<string, Preset> | undefined,
  key: (typeof OVERRIDE_KEYS)[number],
): unknown {
  const preset = args.preset ? presets?.[args.preset] : undefined;
  return args[key] !== undefined ? args[key] : preset?.[key];
}

/**
 * 界面恢复会话时,会话记录里的方案被命令行这一次明确给出的恢复项覆盖,规则与无界面恢复相同:
 * 显式参数 > 显式预设 > 会话记录。被覆盖的项不再算缺失。
 */
export function withExplicitResumed(
  restored: { setup: SessionSetup; missing: string[] },
  args: ResumedArgs,
  presets: Record<string, Preset> | undefined,
): { setup: SessionSetup; missing: string[] } {
  let values = restored.setup.values;
  let missing = restored.missing;
  for (const key of OVERRIDE_KEYS) {
    const value = explicitResumed(args, presets, key);
    if (value === undefined) continue;
    values = setSetting(values, key, value);
    missing = missing.filter((name) => name !== key);
  }
  return { setup: { ...restored.setup, values }, missing };
}

/**
 * 界面恢复会话时,命令行这一次明确给出的恢复项与显示设置。它们要当作命令行参数再解析一遍:
 * 只写进会话的方案里会排在受信项目的设置层之下。values 是将要使用的方案,准备途中改选过的恢复项不再算。
 */
export function explicitResumedArgs(
  given: CommonArgs,
  resolve: (args: CommonArgs) => CommonArgs,
  presets: Record<string, Preset> | undefined,
  values: Preset,
): Partial<CommonArgs> {
  const preset = given.preset ? presets?.[given.preset] : undefined;
  const chosen = OVERRIDE_KEYS.filter((key) => {
    const value = explicitResumed(given, presets, key);
    return value !== undefined && sameSetting(getSetting(values, key), value);
  });
  const shown = [...DISPLAY_KEYS].filter(
    (key) =>
      (key === "fold" ? given.foldExplicit : given[key as keyof CommonArgs] !== undefined) ||
      (preset && getSetting(preset, key) !== undefined),
  );
  if (!chosen.length && !shown.length) return {};
  const resolved = resolve(given);
  return {
    ...Object.fromEntries(
      [...chosen, ...shown].map((key) => [key, resolved[key as keyof CommonArgs]]),
    ),
    ...(shown.includes("fold") && { foldExplicit: true }),
  };
}

/**
 * 无界面恢复时把会话记下的模型、思考级别与队列模式补进尚未指定的参数。
 * 命令行与显式预设优先;只取这几项,不从日志恢复扩展清单、项目信任等带权限含义的设置。
 * parts 只是件名:选中的件没装载时照样在请求之前失败,不会悄悄换成别的实现。
 */
export function withResumedSetup<A extends ResumedArgs>(
  args: A,
  presets: Record<string, Preset> | undefined,
  events: readonly AgentEvent[],
): { args: A; restored: string[] } {
  const saved = restoreSessionSetup(events, {}).setup.values;
  const out = { ...args };
  const restored: string[] = [];
  for (const key of RESUMED_KEYS) {
    const value = getSetting(saved, key);
    if (explicitResumed(args, presets, key) !== undefined || value == null) continue;
    // 空表等于没有选过件。
    if (typeof value === "object" && Object.keys(value).length === 0) continue;
    (out as Record<string, unknown>)[key] = value;
    restored.push(`${key} ${typeof value === "object" ? JSON.stringify(value) : String(value)}`);
  }
  return { args: out, restored };
}
