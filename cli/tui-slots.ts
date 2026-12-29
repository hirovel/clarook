// 策略槽在会话中切换:每次切换记 session/slot,下一次 turn 起生效。/set 的槽名、取值、当前值与落地都在这里。

import { nothingBeforeKept } from "../src/compaction.js";
import { DEFAULT_COMPACTION_SETTINGS } from "../src/compaction-presets.js";
import { defaultConfigPath, type Preset, updateConfig } from "../src/config.js";
import { estimateTokens } from "../src/context.js";
import { now } from "../src/events.js";
import { type CompactionTiming, queueToTurnEnd, steer } from "../src/loop.js";
import { EFFORT_LEVELS, parseEffort } from "../src/provider.js";
import { errorMessage } from "../src/providers/errors.js";
import { PART_SLOTS, parseSetting, type SettingDef, settingDef } from "../src/settings.js";
import { isCompactionTrigger, parsePreservation } from "./bootstrap.js";
import { summaryLine } from "./cards.js";
import { commandParts } from "./command-catalogue.js";
import { HOOK_NAMES } from "./extensions.js";
import { fmtTok } from "./inspector-format.js";
import { keyLabel } from "./keybindings.js";
import { activeLabel, describeSlot, hookSources, terminationLimits } from "./parts.js";
import { buildCompaction, rehearseCompaction } from "./strategies.js";
import { c } from "./theme.js";
import {
  applyToolPrompts,
  describeToolPrompts,
  isToolPromptStyle,
  STYLE_NOTES,
  styleTokens,
  TOOL_PROMPT_STYLES,
} from "./tool-prompts.js";
import type { TuiAppDeps } from "./tui-app.js";
import { displayContextWindow, type TuiContext } from "./tui-context.js";
import { failed } from "./tui-format.js";
import type { PickRow } from "./tui-list-picker.js";
import { choose, menuHint, title, valueRows } from "./tui-menu.js";
import { applySettingNow } from "./tui-settings.js";
import { TextEditor } from "./tui-text-editor.js";

// ---------- 槽的当前形态与切换 ----------

/** 槽的原始配置值;展示说明不参与保存和恢复。 */
export function initialSlotState(deps: TuiAppDeps): Record<string, string> {
  // execution 与 steering 记内置实现的配置值;槽由哪个件提供看 parts,不混进这两个设置。
  const builtin = deps.parts
    ? { execution: deps.parts.builtin("execution"), steering: deps.parts.builtin("steering") }
    : deps.slots;
  return {
    compaction: deps.compactionName ?? DEFAULT_COMPACTION_SETTINGS.compaction,
    preservation: deps.preservationSpec ?? "",
    execution: builtin?.execution ?? "sequential",
    steering: builtin?.steering === queueToTurnEnd ? "turn" : "step",
    toolPrompts: describeToolPrompts(deps.toolPrompts),
  };
}

export function recordSlot(ctx: TuiContext, slot: string, value: string): void {
  // 触发模式与时机由 compaction 持有,不另存一份运行值。
  if (slot !== "compactionTrigger" && slot !== "compactionTiming") ctx.slots.state[slot] = value;
  ctx.log.append({ type: "session/slot", at: now(), slot, value });
}

/** 组合名称由这些实际值匹配;不另存一份会影响运行的预设状态。 */
export function currentCompactionSettings(ctx: TuiContext): Preset {
  const initial = { ...DEFAULT_COMPACTION_SETTINGS, ...ctx.setupBase };
  return {
    compaction: ctx.slots.state.compaction ?? initial.compaction,
    compactionTrigger: ctx.compaction.trigger ?? initial.compactionTrigger,
    compactionTiming: ctx.compaction.timing ?? initial.compactionTiming,
    compactionReserve: ctx.compaction.reserveTokens ?? initial.compactionReserve,
    compactionRatio: ctx.compaction.ratio ?? initial.compactionRatio,
    preservation:
      ctx.slots.state.preservation ||
      initial.preservation ||
      DEFAULT_COMPACTION_SETTINGS.preservation,
    compactionPrompt: ctx.slots.state.compactionPrompt ?? initial.compactionPrompt,
    compactionMaxTokens:
      ctx.slots.state.compactionMaxTokens === undefined
        ? initial.compactionMaxTokens
        : Number(ctx.slots.state.compactionMaxTokens),
    compactionAcceptance: ctx.compaction.acceptance ?? initial.compactionAcceptance,
    compactionAppendCallPaths:
      ctx.slots.state.compactionAppendCallPaths === undefined
        ? initial.compactionAppendCallPaths
        : ctx.slots.state.compactionAppendCallPaths === "true",
    compactionLogPointer: ctx.compaction.logPointer ?? initial.compactionLogPointer,
  };
}

/**
 * 压缩预告:short 给管线图的窄框,算不准时为空;text 是一整句,站下说明与 /compact 开始前共用。
 * reason 为真时 text 是压不动或算不准的原因。
 */
export type CompactionPreview = { short: string; text: string; reason: boolean };

/** 现在压缩大约换掉多少;扩展的 onBeforeOperation 能换掉整次压缩,这里只说当前策略自己会怎样。 */
export async function compactionPreview(ctx: TuiContext): Promise<CompactionPreview> {
  const { events } = ctx.log;
  const window = displayContextWindow(ctx);
  const settings = currentCompactionSettings(ctx);
  let result: Awaited<ReturnType<typeof rehearseCompaction>>;
  try {
    result = await rehearseCompaction(ctx.compaction, events, window);
  } catch (error) {
    // 例如历史里已有原生窗口而当前是文字摘要:真压缩也以同一句失败。
    return { short: "", text: errorMessage(error), reason: true };
  }
  if (!result)
    return {
      short: "",
      reason: true,
      text: !window
        ? "how much can be compacted is unknown until a model is routed"
        : settings.compaction === "native"
          ? "the provider decides what its native window replaces"
          : `the strategy ${settings.compaction} decides what to replace`,
    };
  const { payload, tokens } = result;
  if (payload) {
    const amount = `≈${fmtTok(tokens)} tok`;
    return {
      short: `${amount} compactable`,
      reason: false,
      text: !payload.cleared
        ? `${amount} of older history can be replaced by a summary`
        : payload.summary
          ? `${amount} can be cleared from old tool output or replaced by a summary`
          : `${amount} of old tool output can be cleared`,
    };
  }
  const { policy, kept } = parsePreservation(settings.preservation ?? "auto", settings.compaction);
  const amount = kept(window);
  const tail = `the kept ${amount < 1 ? `${Math.round(amount * 100)}%` : fmtTok(amount)} tail`;
  return {
    short: "nothing to compact",
    reason: true,
    text:
      settings.compaction === "clear"
        ? "too little old tool output to clear"
        : nothingBeforeKept(events, window, policy)
          ? `nothing older than ${tail}`
          : `too little history before ${tail}`,
  };
}

/** 设置与命令共用实际修改;失败抛异常,不把显示文案当作结果协议。 */
export async function applySlotValue(ctx: TuiContext, slot: string, value: string): Promise<void> {
  if (ctx.work.busy) throw new Error("Cannot change this while running; press Esc first.");
  switch (slot) {
    case "compaction":
    case "compactionPrompt":
    case "compactionMaxTokens":
    case "compactionAcceptance":
    case "compactionAppendCallPaths":
    case "compactionLogPointer": {
      const def = settingDef(slot);
      if (!def) throw new Error(`Unknown compaction setting: ${slot}`);
      const next = await buildCompaction(
        {
          ...currentCompactionSettings(ctx),
          [slot]: def.type === "text" ? value : parseSetting(def, value),
        },
        ctx.compaction.window,
        ctx.cwd,
      );
      if (ctx.work.busy) throw new Error("Cannot change this while running; press Esc first.");
      delete ctx.compaction.preservation;
      Object.assign(ctx.compaction, next);
      break;
    }
    case "compactionTrigger":
      if (!isCompactionTrigger(value)) throw new Error("Unknown compaction trigger");
      ctx.compaction.trigger = value;
      break;
    case "compactionTiming": {
      const def = settingDef("compactionTiming");
      if (!def) throw new Error("Compaction timing setting is missing");
      ctx.compaction.timing = parseSetting(def, value) as CompactionTiming;
      break;
    }
    case "preservation":
      ctx.compaction.preservation = parsePreservation(
        value,
        currentCompactionSettings(ctx).compaction,
      ).policy;
      break;
    case "execution":
      if (value !== "sequential" && value !== "parallel")
        throw new Error("Unknown execution strategy");
      ctx.deps.parts?.setBuiltin("execution", value);
      ctx.agent.setSlot("execution", value);
      break;
    case "steering": {
      if (value !== "step" && value !== "turn") throw new Error("Unknown steering strategy");
      const impl = value === "step" ? steer : queueToTurnEnd;
      ctx.deps.parts?.setBuiltin("steering", impl);
      ctx.agent.setSlot("steering", impl);
      break;
    }
    case "toolPrompts":
      setToolPromptStyle(ctx, value);
      return;
    default:
      throw new Error(`Unknown setting ${slot}`);
  }
  recordSlot(ctx, slot, value);
}

function setToolPromptStyle(ctx: TuiContext, value: string): string[] {
  if (!isToolPromptStyle(value)) throw new Error("Unknown tool prompt style");
  ctx.slots.toolPrompts.style = value;
  const changed = applyToolPrompts(ctx.tools, ctx.slots.toolPrompts);
  recordSlot(ctx, "toolPrompts", describeToolPrompts(ctx.slots.toolPrompts));
  return changed;
}

function slotDescription(ctx: TuiContext, slot: string, value: string): string {
  if (slot === "compaction") return `${value} · trigger ${ctx.compaction.trigger ?? "threshold"}`;
  if (slot === "preservation")
    return parsePreservation(
      value || DEFAULT_COMPACTION_SETTINGS.preservation,
      currentCompactionSettings(ctx).compaction,
    ).label;
  return value;
}

/** /inspect slots:快速切换的当前值,每个可选槽的件与提供者,以及全部执行的钩子来源。与 /pipeline 读同一份描述。 */
export function slotsList(ctx: TuiContext): string {
  const rows = Object.entries(ctx.slots.state).map(
    ([k, val]) => `  ${c.text(k.padEnd(13))} ${c.text(slotDescription(ctx, k, val))}`,
  );
  const registry = ctx.deps.parts;
  const parts = PART_SLOTS.map((slot) => {
    const { names, active, chosen } = describeSlot(registry, slot);
    const label =
      slot === "termination" && active.kind === "builtin"
        ? `built-in · ${terminationLimits(ctx.agent.slots.termination)}`
        : activeLabel(active);
    return `  ${c.text(slot.padEnd(14))} ${active.kind === "missing" ? c.danger(label) : c.text(label)}${chosen ? c.subtle(" (chosen)") : names.length ? c.subtle(" (last loaded)") : ""}  ${c.subtle(names.length ? `providers: ${names.join(", ")}` : "no extension provides it")}`;
  });
  const hooks = HOOK_NAMES.flatMap((hook) => {
    const names = hookSources(registry, hook);
    return names.length ? [`  ${c.text(hook.padEnd(22))} ${c.subtle(names.join(" → "))}`] : [];
  });
  return [
    `${c.muted("Quick switches")}  ${c.subtle("change with /set <name>; each change is recorded in the session")}`,
    ...rows,
    `${c.muted("Parts")}  ${c.subtle("choose in /pipeline or with the parts setting; each choice is recorded")}`,
    ...parts,
    ...(hooks.length
      ? [`${c.muted("Hooks")}  ${c.subtle("every handler runs, in load order")}`, ...hooks]
      : []),
  ].join("\n");
}

const done = (slot: string, value: string, when = "takes effect from the next turn") =>
  `${c.muted(`· ${slot} → ${value}`)}  ${c.subtle(when)}`;

async function compactionSlot(ctx: TuiContext, v: string): Promise<string> {
  if (!v)
    return c.subtle(
      `compaction is ${ctx.slots.state.compaction}. Usage: /set compaction ${settingDef(
        "compaction",
      )
        ?.values?.map((choice) => choice.label)
        .join("|")}|./strategy.mjs (strategy) · /set compaction threshold|manual|remind (trigger)`,
    );
  if (isCompactionTrigger(v)) {
    await applySlotValue(ctx, "compactionTrigger", v);
    return done(
      "compaction",
      `trigger ${v}`,
      v === "threshold"
        ? "compacts automatically when usage passes the threshold"
        : v === "manual"
          ? "no automatic compaction; /compact when you decide (overflow still compacts once)"
          : "no automatic compaction; the status bar says when you are past the threshold",
    );
  }
  await applySlotValue(ctx, "compaction", v);
  return done("compaction", v, "used by the next auto or manual compaction");
}

async function preservationSlot(ctx: TuiContext, v: string): Promise<string> {
  const usage = c.subtle(
    `preservation is ${ctx.slots.state.preservation}. Usage: /set preservation tokens 20000 | ratio 0.3`,
  );
  if (!v) return usage;
  try {
    await applySlotValue(ctx, "preservation", v);
  } catch (err) {
    const msg = (err as Error).message;
    return msg.startsWith("preservation must be")
      ? usage
      : c.danger(msg.replace(/^preservation /, ""));
  }
  return done("preservation", v, "used by the next compaction");
}

async function executionSlot(ctx: TuiContext, v: string): Promise<string> {
  if (v !== "sequential" && v !== "parallel")
    return c.subtle(
      `execution is ${ctx.slots.state.execution}. Usage: /set execution sequential|parallel`,
    );
  await applySlotValue(ctx, "execution", v);
  return done("execution", v);
}

async function steeringSlot(ctx: TuiContext, v: string): Promise<string> {
  if (v !== "step" && v !== "turn")
    return c.subtle(
      `steering is ${ctx.slots.state.steering}. Usage: /set steering step|turn  (step = inject queued messages at the next step; turn = only when the model stops calling tools)`,
    );
  await applySlotValue(ctx, "steering", v);
  return done("steering", v);
}

/** 工具描述风格槽:列表、切换、逐条编辑、写回配置。切换与编辑都原地改 tools 的描述。 */
function toolPromptsSlot(ctx: TuiContext, v: string): string {
  const cfg = ctx.slots.toolPrompts;
  const { tools } = ctx;
  const [sub, name] = v.split(/\s+/, 2);
  if (!sub) {
    const rows = TOOL_PROMPT_STYLES.map((st) => {
      const tok = styleTokens(tools, { ...cfg, style: st });
      const mark = st === cfg.style ? c.text("●") : c.subtle("○");
      return `  ${mark} ${c.text(st.padEnd(8))} ${c.muted(String(tok).padStart(5))} ${c.subtle("tok")}  ${c.subtle(STYLE_NOTES[st])}`;
    });
    const edited = Object.keys(cfg.descriptions ?? {});
    return [
      `${c.muted("Tool prompts")}  ${c.subtle("one description per tool in three layers (core, guidance, rules); the level picks how many the model sees")}`,
      ...rows,
      c.subtle(
        edited.length > 0
          ? `  edited by you: ${edited.join(" ")}  (reset <tool> to drop; save to keep across sessions)`
          : "  edit <tool> edits the description here; save writes style and edits to ~/.clarook/config.json",
      ),
    ].join("\n");
  }
  if (isToolPromptStyle(sub)) {
    const changed = setToolPromptStyle(ctx, sub);
    return done(
      "toolPrompts",
      `${sub} (${styleTokens(tools, cfg)} tok)`,
      changed.length > 0
        ? `${changed.length} descriptions changed; takes effect from the next request`
        : "no description changed",
    );
  }
  if (sub === "edit" || sub === "reset") {
    const t = tools.find((x) => x.name === name);
    if (!name || !t) return c.danger(`no tool named ${name ?? "?"}; see /tools`);
    const apply = () => {
      applyToolPrompts(tools, cfg);
      recordSlot(ctx, "toolPrompts", describeToolPrompts(cfg));
      return done(
        "toolPrompts",
        `${sub} ${name} (${estimateTokens(t.description)} tok)`,
        `takes effect from the next request; /tools shows the first line, ${keyLabel("app.inspector")} → tool definitions the full text`,
      );
    };
    if (sub === "reset") {
      if (!cfg.descriptions || !(name in cfg.descriptions))
        return c.subtle(`· ${name} is not edited`);
      delete cfg.descriptions[name];
    } else {
      ctx.dialog.open(
        new TextEditor(
          ctx,
          `Edit tool description · ${name}`,
          "Put task-specific preferences in messages. Definition changes affect future requests and may reduce prompt cache reuse. Use save to keep as a default.",
          t.description,
          (text) => {
            cfg.descriptions = { ...cfg.descriptions, [name]: text };
            return apply();
          },
        ),
      );
      return "";
    }
    return apply();
  }
  if (sub === "save") {
    const descriptions = cfg.descriptions ?? {};
    updateConfig((current) => ({
      ...current,
      toolPrompts: {
        style: cfg.style ?? "explain",
        ...(Object.keys(descriptions).length > 0 && { descriptions }),
      },
    }));

    return done("toolPrompts", "saved", `toolPrompts written to ${defaultConfigPath()}`);
  }
  return c.danger(
    "Usage: /set toolprompts brief|explain|rules | edit <tool> | reset <tool> | save",
  );
}

/**
 * 把一个槽设成一个值:打字形态与选单都走这里,返回要打到屏幕上的文本。
 * 按 /set 的槽名分派,漏一个槽时函数缺少返回值,编译报错。强度只改下一请求的参数,运行中也能切;其余运行中拒绝。
 */
async function slotCommand(ctx: TuiContext, slot: SlotName, arg: string): Promise<string> {
  if (slot === "effort") return setEffort(ctx, arg);
  if (ctx.work.busy) return c.danger("Cannot change this while running; press Esc first.");
  const v = arg.trim();
  switch (slot) {
    case "compaction":
    case "trigger":
      return compactionSlot(ctx, v);
    case "preservation":
      return preservationSlot(ctx, v);
    case "execution":
      return executionSlot(ctx, v);
    case "steering":
      return steeringSlot(ctx, v);
    case "toolprompts":
      return toolPromptsSlot(ctx, v);
  }
}

// ---------- /set:槽名、取值、当前值与落地 ----------

export const SLOTS = [
  "compaction",
  "trigger",
  "preservation",
  "execution",
  "steering",
  "effort",
  "toolprompts",
] as const;
type SlotName = (typeof SLOTS)[number];

export function isSlotName(s: string): s is SlotName {
  return (SLOTS as readonly string[]).includes(s);
}

/** 槽对应的登记键:值、说明与缺省从登记表取。 */
const SLOT_SETTING = {
  compaction: "compaction",
  trigger: "compactionTrigger",
  preservation: "preservation",
  execution: "execution",
  steering: "steering",
  effort: "effort",
  toolprompts: "toolPrompts",
} as const satisfies Record<SlotName, string>;
/** 登记表的说明写的是启动值;这两个槽在 /set 里是当场切换,说明留在本地。 */
const SLOT_NOTES: Partial<Record<SlotName, string>> = {
  compaction: "how the older context is shrunk",
  effort: "reasoning effort sent with each request",
};
export const slotNote = (slot: SlotName): string =>
  SLOT_NOTES[slot] ?? settingDef(SLOT_SETTING[slot])?.note ?? "";
const slotBuiltin = (slot: SlotName): string => String(settingDef(SLOT_SETTING[slot])?.builtin);

/** 一个槽的可选值与说明。effort 随模型声明;preservation 的登记值没有逐项说明,留在本地。 */
export function slotValues(ctx: TuiContext, slot: SlotName): { label: string; note?: string }[] {
  if (slot === "effort") {
    const levels = ctx.model.effortLevels;
    return [
      { label: "auto", note: "omit the parameter; the provider decides" },
      ...EFFORT_LEVELS.map((l) => ({
        label: l,
        ...(levels && !levels.includes(l) && { note: "not declared by this model; clamped down" }),
      })),
    ];
  }
  if (slot === "preservation")
    return [
      { label: "tokens 20000", note: "keep the most recent 20k tokens verbatim" },
      { label: "tokens 50000", note: "keep the most recent 50k tokens verbatim" },
      { label: "ratio 0.3", note: "keep the most recent 30% of the window" },
      { label: "ratio 0.5", note: "keep the most recent 50% of the window" },
    ];
  const values = settingDef(SLOT_SETTING[slot])?.values?.map((choice) => ({ ...choice })) ?? [];
  if (slot !== "toolprompts") return values;
  return [
    ...values,
    { label: "save", note: "write the level and your edits to the config" },
    { label: "edit", note: "edit one tool's description here" },
    { label: "reset", note: "drop your edit of one tool's description" },
  ];
}

export function slotCurrent(ctx: TuiContext, slot: SlotName): string {
  const st = ctx.slots.state;
  switch (slot) {
    case "compaction":
      return st.compaction ?? slotBuiltin(slot);
    case "trigger":
      return ctx.compaction.trigger ?? slotBuiltin(slot);
    case "preservation":
      // 未设时按 auto 显示,不是登记表的启动缺省。
      return st.preservation || "auto";
    case "execution":
      return st.execution ?? slotBuiltin(slot);
    case "steering":
      return st.steering ?? slotBuiltin(slot);
    case "effort":
      return ctx.agent.effort ?? "auto";
    case "toolprompts":
      return ctx.slots.toolPrompts.style ?? slotBuiltin(slot);
  }
}

/** /set:选槽 → 选值。工具描述编辑多一层。 */
export async function setCommand(ctx: TuiContext, arg: string): Promise<void> {
  const [slot, value] = commandParts(arg);
  if (slot) {
    if (!isSlotName(slot)) {
      ctx.note(failed(`unknown setting ${slot}`) + c.subtle(`  ${SLOTS.join(" ")}`));
      return;
    }
    if (value) {
      ctx.note(await slotCommand(ctx, slot, value));
      return;
    }
  }
  let chosen: SlotName | undefined = isSlotName(slot) ? slot : undefined;
  if (!chosen) {
    const rows: PickRow[] = SLOTS.map((s) => ({
      label: s,
      note: `${slotCurrent(ctx, s)} · ${slotNote(s)}`,
    }));
    const picked = await choose(
      ctx,
      title("Set", "quick switches for this session; each row shows the current value"),
      rows,
    );
    if (!picked || !isSlotName(picked.row.label)) return;
    chosen = picked.row.label;
  }
  const values = slotValues(ctx, chosen);
  const picked = await choose(
    ctx,
    title(chosen, `now ${slotCurrent(ctx, chosen)} · ${slotNote(chosen)}`),
    valueRows(values, slotCurrent(ctx, chosen)),
    chosen === "toolprompts"
      ? `Put task-specific preferences in messages. Definition changes may reduce prompt cache reuse.\n${menuHint()}`
      : undefined,
  );
  if (!picked) return;
  const v = picked.row.label;
  if (chosen === "toolprompts" && (v === "edit" || v === "reset")) {
    const edited = new Set(Object.keys(ctx.slots.toolPrompts.descriptions ?? {}));
    const tools = ctx.tools.filter((t) => v === "edit" || edited.has(t.name));
    if (tools.length === 0) {
      ctx.note(c.subtle("· no edited descriptions"));
      return;
    }
    const t = await choose(
      ctx,
      title(`${v} description`, v === "edit" ? "edit here" : "drops your edit"),
      tools.map((x) => ({
        label: x.name,
        note: `${edited.has(x.name) ? "edited · " : ""}${summaryLine(x.description, 50)}`,
      })),
    );
    if (t) ctx.note(await slotCommand(ctx, chosen, `${v} ${t.row.label}`));
    return;
  }
  ctx.note(await slotCommand(ctx, chosen, v));
}

/** app.thinking.cycle:auto → 模型声明的各级(没声明就全部)→ auto。 */
export async function cycleEffort(ctx: TuiContext): Promise<void> {
  const order = ["auto", ...(ctx.model.effortLevels ?? EFFORT_LEVELS)];
  const next = order[(order.indexOf(ctx.agent.effort ?? "auto") + 1) % order.length] as string;
  ctx.note(await setEffort(ctx, next));
}

/** 强度级别:缺省不传;设了就记进每条 request 事件,下一请求生效。 */
export async function setEffort(ctx: TuiContext, arg: string): Promise<string> {
  const levels = ctx.model.effortLevels;
  if (arg === "auto") {
    await applySettingNow(ctx, settingDef("effort") as SettingDef, undefined);
    return c.muted("· effort omitted again");
  }
  const level = parseEffort(arg);
  if (!level)
    return (
      c.danger(`unknown level "${arg}"`) + c.subtle(`  options: ${EFFORT_LEVELS.join(" ")} auto`)
    );
  await applySettingNow(ctx, settingDef("effort") as SettingDef, level);
  const clamped =
    levels && !levels.includes(level)
      ? c.subtle(` · this model declares ${levels.join("/")}; clamped down when sending`)
      : "";
  return c.muted(`· effort ${level} from the next request`) + clamped;
}
