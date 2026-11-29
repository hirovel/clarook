// 只保存可序列化工作配置。连接、凭据、界面偏好都不从历史恢复。
import type { Preset } from "../src/config.js";
import { type AgentEvent, now } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import { getSetting, PRESET_SETTINGS, setSetting } from "../src/settings.js";

export const DISPLAY_KEYS = new Set([
  "saveInputs",
  "fileHistory",
  "screen",
  "fold",
  "foldLines",
  "foldSteps",
  "externalEditor",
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
]);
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
      else if (slot === "approve" && (value === "all" || value === "ask" || value === "readonly"))
        values = setSetting(values, slot, value);
    }
  }
  const missing = WORK_SETTINGS.filter((def) => getSetting(values, def.key) === undefined).map(
    (def) => def.key,
  );
  for (const key of missing) values = setSetting(values, key, getSetting(defaults, key) ?? null);
  // 老日志未记录外部扩展清单时也必须让用户看到补全来源。
  if (values.extensions === undefined) {
    missing.push("extensions");
    values.extensions = [...(defaults.extensions ?? [])];
  }
  if (values.approve === "policy" && values.approval === undefined) {
    missing.push("approval");
    if (defaults.approval) values.approval = structuredClone(defaults.approval);
  }
  return { setup: { values, tools, ...(descriptions && { descriptions }) }, missing };
}

export function withCurrentDisplay(values: Preset, current: Preset): Preset {
  for (const key of DISPLAY_KEYS) values = setSetting(values, key, getSetting(current, key));
  return values;
}

const RESUMED_KEYS = ["model", "effort", "steeringMode", "followUpMode"] as const;

/**
 * 无界面恢复时把会话记下的模型、思考级别与队列模式补进尚未指定的参数。
 * 命令行与显式预设优先;只取这四项,不从日志恢复审批、扩展清单等带权限含义的设置。
 */
export function withResumedSetup<
  A extends { preset?: string } & { [K in (typeof RESUMED_KEYS)[number]]?: unknown },
>(
  args: A,
  presets: Record<string, Preset> | undefined,
  events: readonly AgentEvent[],
): { args: A; restored: string[] } {
  const saved = restoreSessionSetup(events, {}).setup.values;
  const preset = args.preset ? presets?.[args.preset] : undefined;
  const out = { ...args };
  const restored: string[] = [];
  for (const key of RESUMED_KEYS) {
    const value = getSetting(saved, key);
    if (args[key] !== undefined || preset?.[key] !== undefined || value == null) continue;
    (out as Record<string, unknown>)[key] = value;
    restored.push(`${key} ${String(value)}`);
  }
  return { args: out, restored };
}
