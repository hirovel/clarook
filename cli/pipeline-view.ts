// 管线图:按执行位置排列八站,方向键在站间移动,Enter 打开一站的可选件。
// 只做两件事:看流程与读数;在具名件之间选一个。写入一律走设置控制器(changeSetting),
// 数字与文本参数交给 /settings 定位编辑。读数在打开与事件追加时重算,不随按键重算。

import { contextSize, estimateTokens } from "../src/context.js";
import type { AgentEvent } from "../src/events.js";
import { PIPELINE_STAGES, type PipelineStage, type PipelineStageId } from "../src/pipeline.js";
import { type PartSlot, type SettingDef, settingDef } from "../src/settings.js";
import { type SetupScope, sameSetting, setupGuide, setupValue } from "../src/setup.js";
import { systemAt, systemParts, systemText } from "../src/system-prompt.js";
import { goalReading } from "./goal.js";
import { fmtTok } from "./inspector-format.js";
import { K, pressed } from "./keybindings.js";
import { loopReading } from "./loop.js";
import {
  type ActivePart,
  activeLabel,
  BUILTIN_PART,
  hookSources,
  PartRegistry,
  type Parts,
  partNames,
  terminationLimits,
} from "./parts.js";
import { REVIEW_SOURCE } from "./review.js";
import { c, G, selectedText } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { visibleSourceText } from "./tui-format.js";
import type { SettingChange } from "./tui-settings.js";
import { setupRead } from "./tui-settings.js";
import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "./ui/index.js";

export type PipelineViewDeps = {
  ctx: TuiContext;
  set(def: SettingDef, value: unknown, scope: SetupScope): Promise<SettingChange>;
  /** 关掉对话框后执行一条命令(/model、/inspect …)。 */
  open(command: string): void;
  /** 打开 /settings 并定位到这一项;从那里返回时回到管线图。 */
  parameters(key: string): void;
  /** Esc 离开管线图:回到打开它的地方。 */
  onClose(): void;
  onChange(): void;
};

type Option = {
  label: string;
  note: string;
  current: boolean;
  /** 扩展件的名字;界面前缀 ◇。 */
  part?: string;
  missing?: boolean;
  /** 打开另一个选单的项:即使是当前值也执行。 */
  opens?: true;
  apply?: () => Promise<SettingChange>;
};
type Group = { title: string; meta: string; edited: boolean; options: Option[]; text?: string[] };

/** 网格坐标(行、列):输入与指令在上,循环四站在中间一行,工具与循环在下。 */
const GRID: Record<PipelineStageId, [number, number]> = {
  input: [0, 0],
  instructions: [0, 1],
  context: [1, 0],
  compaction: [1, 1],
  request: [1, 2],
  model: [1, 3],
  tools: [2, 3],
  loop: [2, 0],
};
const INSPECT: Record<PipelineStageId, string> = {
  input: "/inspect events",
  instructions: "/inspect prompt",
  context: "/inspect context",
  compaction: "/inspect compactions",
  request: "/inspect requests",
  model: "/inspect usage",
  tools: "/inspect tools",
  loop: "/inspect slots",
};
const BUILTIN_LABEL: Record<PartSlot, string> = {
  approve: "Built-in · run every call",
  termination: "Built-in · step limit setting",
  steering: "Built-in",
  execution: "Built-in",
  assemble: "Built-in projection",
  beforeToolCall: "None",
  afterToolCall: "None",
};
const SLOT_TITLE: Record<PartSlot, string> = {
  approve: "Approval",
  termination: "Turn end",
  steering: "Message delivery",
  execution: "Tool scheduling",
  assemble: "Message assembly",
  beforeToolCall: "Before each call",
  afterToolCall: "After each call",
};

export class PipelineView implements Component {
  private scope: SetupScope = "session";
  private stage = 0;
  private detail = false;
  private option = 0;
  private offset = 0;
  private action: string | undefined;
  private notice: SettingChange | undefined;
  private busy = false;
  private cached: { key: string; lines: Record<PipelineStageId, [string, string]> } | undefined;

  constructor(private readonly deps: PipelineViewDeps) {}
  invalidate(): void {}

  private get registry(): PartRegistry | undefined {
    return this.deps.ctx.deps.parts;
  }

  private read(def: SettingDef): unknown {
    return setupRead(this.deps.ctx, def, this.scope);
  }

  /** 当前作用域的件选择:会话取运行中的登记,保存值取配置里的 parts。 */
  private partsIn(): PartRegistry | undefined {
    const registry = this.registry;
    if (!registry || this.scope === "session") return registry;
    const def = settingDef("parts");
    return new PartRegistry(registry.providers, (def ? this.read(def) : {}) as Parts);
  }

  private active(slot: PartSlot): ActivePart {
    return this.partsIn()?.active(slot) ?? { kind: "builtin" };
  }

  private chosen(slot: PartSlot): string | undefined {
    return this.partsIn()?.parts[slot];
  }

  private choiceLabel(key: string): string {
    const def = settingDef(key);
    return def ? setupValue(def, this.read(def)) : "";
  }

  /** 这一站的主件:槽由扩展件实现时显示件名,否则显示主设置的值。 */
  private primary(stage: PipelineStage): string {
    const key = stage.choices[0];
    const slot = stage.slots.find((s) => s === key);
    if (slot) {
      const active = this.active(slot);
      if (active.kind === "part") return `◇ ${active.name}`;
    }
    if (key === "model") return this.deps.ctx.model.info.model;
    return key ? this.choiceLabel(key) : "";
  }

  private missing(stage: PipelineStage): string | undefined {
    for (const slot of stage.slots) {
      const active = this.active(slot);
      if (active.kind === "missing") return `missing ${active.name}`;
    }
    return undefined;
  }

  /** 与缺省不同:内置件的设置值改过,或槽显式选了件。扩展件在用时,内置设置的值不算。 */
  private changed(key: string, slot: PartSlot | undefined): boolean {
    const def = settingDef(key);
    if (slot && this.chosen(slot) !== undefined) return true;
    if (!def || def.builtin === undefined) return false;
    if (slot && this.active(slot).kind !== "builtin") return false;
    return !sameSetting(this.read(def), def.builtin);
  }

  private edited(stage: PipelineStage): boolean {
    return (
      stage.choices.some((key) =>
        this.changed(
          key,
          stage.slots.find((s) => s === key),
        ),
      ) || stage.slots.some((slot) => this.chosen(slot) !== undefined)
    );
  }

  /** 框内两行读数;只在事件追加或作用域切换后重算。 */
  private readings(): Record<PipelineStageId, [string, string]> {
    const { ctx } = this.deps;
    // 目标的读数(评估中、等子任务)不一定伴随新事件,一并进缓存键。
    const goal = goalReading(ctx.goal?.state);
    const loops = loopReading(ctx.loops?.list ?? []);
    const key = `${ctx.log.events.length}:${this.scope}:${goal ?? ""}:${loops ?? ""}`;
    if (this.cached?.key === key) return this.cached.lines;
    const events = ctx.log.events;
    const stage = (id: PipelineStageId) =>
      PIPELINE_STAGES.find((s) => s.id === id) as PipelineStage;
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const handlers =
      (ctx.deps.inputHandlers?.length ?? 0) + (ctx.deps.userShellHandlers?.length ?? 0);
    const system = systemAt(events);
    const sections = systemParts(system);
    const size = contextSize(events, ctx.agent.declaredTools);
    const window = ctx.model.contextWindow;
    const compactions = events.filter((e) => e.type === "compaction").length;
    const trigger = ctx.compaction.trigger ?? "threshold";
    let steps = 0;
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e?.type === "user/message") break;
      if (e?.type === "assistant/message") steps++;
    }
    const usage = ctx.view.lastUsage;
    const assemble = this.active("assemble");
    const approve = this.active("approve");
    const limit = ctx.agent.slots.termination?.maxSteps;
    const lines: Record<PipelineStageId, [string, string]> = {
      // 有循环时第二行给循环读数;排队数仍在状态栏。
      input: [plural(handlers, "handler"), loops ?? `queue ${ctx.agent.pending.length}`],
      instructions: [
        `${sections.filter((s) => s.enabled).length}/${sections.length} sections`,
        `system ~${fmtTok(estimateTokens(systemText(system)))}`,
      ],
      context: [
        size.tokens === null
          ? "size unknown"
          : `~${fmtTok(size.tokens)}${window ? ` / ${fmtTok(window)}` : ""}`,
        assemble.kind === "builtin" ? "built-in projection" : this.slotLabel("assemble"),
      ],
      compaction: [
        this.primary(stage("compaction")),
        `${trigger === "threshold" ? `auto ~${fmtTok(ctx.threshold())}` : this.choiceLabel("compactionTrigger").toLowerCase()} · ${compactions}x`,
      ],
      request: [
        `${plural(ctx.defs().length, "tool")} · ${this.choiceLabel("toolPrompts").toLowerCase()}`,
        `cache ${this.choiceLabel("cacheRetention")}`,
      ],
      model: [
        this.primary(stage("model")),
        usage?.cacheReadTokens !== undefined && usage.inputTokens > 0
          ? `cache ${Math.round((usage.cacheReadTokens / usage.inputTokens) * 100)}%`
          : `${plural(ctx.req.count, "request")}`,
      ],
      tools: [
        this.primary(stage("tools")),
        `approve ${approve.kind === "builtin" ? "none" : this.slotLabel("approve")}`,
      ],
      loop: [
        `${this.primary(stage("loop"))} · ${limit ? `${limit} max` : "no cap"}`,
        [ctx.deps.review?.mode === "changes" ? reviewReading(events) : undefined, goal]
          .filter(Boolean)
          .join(" · ") || `last turn ${plural(steps, "step")}`,
      ],
    };
    for (const s of PIPELINE_STAGES) {
      const missing = this.missing(s);
      if (missing) lines[s.id][1] = missing;
    }
    this.cached = { key, lines };
    return lines;
  }

  // ---------- 详情:可选件分组 ----------

  /** name 为 undefined 时清掉这个槽的选择。 */
  private commitPart(slot: PartSlot, name: string | undefined): Promise<SettingChange> {
    const def = settingDef("parts") as SettingDef;
    const next = { ...((this.read(def) ?? {}) as Parts), [slot]: name };
    if (name === undefined) delete next[slot];
    return this.deps.set(def, next, this.scope);
  }

  private partOptions(slot: PartSlot): Option[] {
    const registry = this.registry;
    const providers = registry?.slotProviders(slot) ?? [];
    const names = slotNames(registry, slot);
    const active = this.active(slot);
    const options: Option[] = providers.map((provider, i) => ({
      label: names[i] ?? provider.source,
      note: visibleSourceText(provider.source),
      part: names[i] ?? provider.source,
      current: active.kind === "part" && active.source === provider.source,
      apply: () => this.commitPart(slot, names[i] ?? provider.source),
    }));
    if (active.kind === "missing")
      options.push({
        label: `missing ${active.name}`,
        note: "Chosen but not loaded. Sending fails until you load it or choose another part.",
        current: true,
        missing: true,
      });
    if (this.chosen(slot) !== undefined)
      options.push({
        label: "Clear this choice",
        note: providers.length
          ? `Back to the last loaded part, ${names.at(-1) ?? ""}`
          : "Back to the built-in part",
        current: false,
        apply: () => this.commitPart(slot, undefined),
      });
    return options;
  }

  private groups(stage: PipelineStage): Group[] {
    const groups: Group[] = [];
    const slots = new Set<PartSlot>(stage.slots);
    for (const key of stage.choices) {
      const def = settingDef(key);
      if (!def) continue;
      if (key === "model") {
        const { info } = this.deps.ctx.model;
        groups.push({
          title: setupGuide(def).title,
          meta: "model · next request",
          edited: false,
          options: [
            {
              label: `${info.providerName}/${info.model}`,
              note: "Choose another model in the model picker",
              current: true,
              opens: true,
              apply: async () => {
                this.deps.open("/model");
                return { ok: true, message: "" };
              },
            },
          ],
        });
        continue;
      }
      const slot = stage.slots.find((s) => s === key);
      if (slot) slots.delete(slot);
      const active = slot ? this.active(slot) : undefined;
      const value = this.read(def);
      const builtinActive = !active || active.kind === "builtin";
      const options: Option[] = (def.values ?? []).map((v) => ({
        label: setupValue(def, v.label),
        note: v.note ?? "",
        current: builtinActive && sameSetting(value, v.label),
        apply: async () => {
          // 槽由扩展件实现时,先选回内置件,再改内置实现的设置;两步各自记事件。
          const chosen = slot ? this.chosen(slot) : undefined;
          if (
            slot &&
            ((this.registry?.slotProviders(slot).length ?? 0) > 0 ||
              (chosen !== undefined && chosen !== BUILTIN_PART))
          ) {
            const part = await this.commitPart(slot, BUILTIN_PART);
            if (!part.ok) return part;
          }
          return this.deps.set(def, v.label, this.scope);
        },
      }));
      if (slot) options.push(...this.partOptions(slot));
      groups.push({
        title: setupGuide(def).title,
        meta: `${key} · ${timing(def)}`,
        edited: this.changed(key, slot),
        options,
      });
    }
    for (const slot of slots) {
      const active = this.active(slot);
      groups.push({
        title: SLOT_TITLE[slot],
        meta: `parts.${slot} · next turn`,
        edited: this.chosen(slot) !== undefined,
        options: [
          {
            label:
              slot === "termination"
                ? `Built-in · ${terminationLimits(this.deps.ctx.agent.slots.termination)}`
                : BUILTIN_LABEL[slot],
            note:
              slot === "termination" ? "maxSteps and maxCost apply only to the built-in part" : "",
            current: active.kind === "builtin",
            apply: () => this.commitPart(slot, BUILTIN_PART),
          },
          ...this.partOptions(slot),
        ],
      });
    }
    const hooks = stage.hooks.map((hook) => {
      const sources = [
        ...hookSources(this.registry, hook.name),
        ...(hook.slot ? slotNames(this.registry, hook.slot) : []),
      ];
      return `${hook.name} ${hook.composition} · ${sources.length ? sources.map((s) => `◇ ${s}`).join(" → ") : "none"}`;
    });
    if (hooks.length)
      groups.push({
        title: "Hooks",
        meta: "every handler runs, in load order",
        edited: false,
        options: [],
        text: hooks,
      });
    const params = stage.params.flatMap((key) => {
      const def = settingDef(key);
      return def ? [`${setupGuide(def).title}  ${setupValue(def, this.read(def))}`] : [];
    });
    if (params.length)
      groups.push({
        title: "Parameters",
        meta: "edit in /settings",
        edited: false,
        options: [],
        text: params,
      });
    return groups;
  }

  private options(): Option[] {
    const stage = PIPELINE_STAGES[this.stage];
    return stage ? this.groups(stage).flatMap((g) => g.options) : [];
  }

  private actions(): { title: string; run: () => void }[] {
    const stage = PIPELINE_STAGES[this.stage];
    if (!stage || !this.detail) return [];
    const first = stage.params[0];
    return [
      ...(first ? [{ title: "Parameters…", run: () => this.deps.parameters(first) }] : []),
      {
        title: `Inspect ${INSPECT[stage.id].split(" ")[1]}`,
        run: () => this.deps.open(INSPECT[stage.id]),
      },
    ];
  }

  private async run(action: () => Promise<SettingChange>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.deps.onChange();
    try {
      const result = await action();
      this.notice = result.message ? result : undefined;
    } catch (err) {
      this.notice = { ok: false, message: (err as Error).message };
    } finally {
      this.busy = false;
      this.deps.onChange();
    }
  }

  // ---------- 按键 ----------

  private move(direction: "up" | "down" | "left" | "right", grid: boolean): void {
    if (!grid) {
      const delta = direction === "up" || direction === "left" ? -1 : 1;
      this.stage = Math.max(0, Math.min(PIPELINE_STAGES.length - 1, this.stage + delta));
      return;
    }
    const at = PIPELINE_STAGES[this.stage];
    if (!at) return;
    const [row, col] = GRID[at.id];
    let best: { index: number; score: number } | undefined;
    PIPELINE_STAGES.forEach((stage, index) => {
      const [r, k] = GRID[stage.id];
      const ahead =
        direction === "up"
          ? row - r
          : direction === "down"
            ? r - row
            : direction === "left"
              ? col - k
              : k - col;
      if (ahead <= 0) return;
      const side =
        direction === "up" || direction === "down" ? Math.abs(k - col) : Math.abs(r - row);
      // 先沿方向最近,再看横向偏离;同一行或同一列优先。
      const score = side * 10 + ahead;
      if (!best || score < best.score) best = { index, score };
    });
    if (best) this.stage = best.index;
  }

  /** 上次渲染用的版面;按键按它移动,网格与列表的左右含义不同。 */
  private grid = true;

  handleInput(data: string): void {
    if (this.busy) return;
    if (pressed(data, "app.view.cycle")) {
      this.scope = this.scope === "session" ? "defaults" : "session";
      this.notice = undefined;
      this.deps.onChange();
      return;
    }
    if (!this.detail) {
      if (pressed(data, "tui.select.cancel")) this.deps.onClose();
      else if (pressed(data, "tui.select.up")) this.move("up", this.grid);
      else if (pressed(data, "tui.select.down")) this.move("down", this.grid);
      else if (pressed(data, "app.view.previous")) this.move("left", this.grid);
      else if (pressed(data, "app.view.next")) this.move("right", this.grid);
      else if (pressed(data, "tui.select.confirm")) {
        this.detail = true;
        this.offset = 0;
        this.action = undefined;
        this.notice = undefined;
        this.option = Math.max(
          0,
          this.options().findIndex((o) => o.current),
        );
      }
      this.deps.onChange();
      return;
    }
    const actions = this.actions();
    if (pressed(data, "tui.select.cancel")) {
      if (this.action) this.action = undefined;
      else {
        this.detail = false;
        this.notice = undefined;
      }
    } else if (pressed(data, "app.view.previous") || pressed(data, "app.view.next")) {
      const index = actions.findIndex((a) => a.title === this.action);
      const next = pressed(data, "app.view.next")
        ? (index + 1) % actions.length
        : index < 0
          ? actions.length - 1
          : (index + actions.length - 1) % actions.length;
      this.action = actions[next]?.title;
    } else if (pressed(data, "tui.select.confirm")) {
      if (this.action) {
        const action = actions.find((a) => a.title === this.action);
        this.action = undefined;
        action?.run();
      } else {
        const option = this.options()[this.option];
        if (option?.apply) {
          const apply = option.apply;
          void this.run(() =>
            option.current && !option.opens
              ? Promise.resolve({ ok: true, message: "Already in use." })
              : apply(),
          );
        }
      }
    } else if (pressed(data, "tui.select.up")) {
      this.action = undefined;
      this.option = Math.max(0, this.option - 1);
    } else if (pressed(data, "tui.select.down")) {
      this.action = undefined;
      this.option = Math.min(Math.max(0, this.options().length - 1), this.option + 1);
    } else if (pressed(data, "tui.select.pageDown")) this.offset += 6;
    else if (pressed(data, "tui.select.pageUp")) this.offset = Math.max(0, this.offset - 6);
    this.deps.onChange();
  }

  // ---------- 绘制 ----------

  render(width: number): string[] {
    const { ctx } = this.deps;
    const height = Math.max(8, ctx.deps.terminal.rows - 2);
    const inner = Math.max(1, width - 4);
    const pad = (line: string) => truncateToWidth(`  ${line}`, Math.max(1, width), "", true);
    const wrap = (lines: string[]) =>
      lines.flatMap((line) => (line ? wrapTextWithAnsi(line, inner) : [""]));
    const stage = PIPELINE_STAGES[this.stage] as PipelineStage;
    const edited = this.edited(stage);
    const scopeLine = `${this.scope === "session" ? c.bold(c.notice("[This session]")) : c.muted("This session")}  ${this.scope === "defaults" ? c.bold(c.notice("[Saved defaults]")) : c.muted("Saved defaults")}  ${c.subtle(`${K.tab} to switch`)}`;
    const head = [
      pad(
        `${c.bold(c.text("Pipeline"))}${this.detail ? c.muted(` / ${stage.title}${edited ? ` ${G.edited}` : ""}`) : width >= 80 ? c.subtle("  /pipeline") : ""}   ${scopeLine}`,
      ),
      pad(
        c.subtle(
          this.scope === "session"
            ? `${ctx.model.info.model} · ${ctx.agent.running ? "Running" : "Idle"} · ${ctx.req.count} requests`
            : "Saved defaults · future starts only",
        ),
      ),
      pad(c.subtle("─".repeat(inner))),
    ];
    const notice = this.notice
      ? wrap([`${this.notice.ok ? "✓" : "!"} ${this.notice.message}`])
          .slice(0, 3)
          .map((l) => pad(this.notice?.ok ? c.muted(l) : c.danger(l)))
      : [];
    if (this.detail) return this.renderDetail(width, height, inner, head, notice, pad, wrap);
    const lines = this.readings();
    const box = Math.min(28, Math.floor((inner - 9) / 4));
    const gridBody = 15;
    this.grid = box >= 16 && height >= head.length + gridBody + 4;
    const body = this.grid ? this.renderGrid(box, lines) : this.renderList(inner, lines, height);
    const hint = this.grid
      ? `${K.move}${K.sides} move · ${K.enter} parts · ${K.tab} scope · ${K.esc} close`
      : `${K.move} move · ${K.enter} parts · ${K.tab} scope · ${K.esc} close`;
    const missing = this.missing(stage);
    const choices = [
      ...stage.choices.map((key) => this.primaryFor(stage, key)),
      ...stage.slots
        .filter((slot) => !stage.choices.includes(slot))
        .map((slot) => `${slot} ${this.slotLabel(slot)}`),
    ].filter(Boolean);
    const summary = wrap([
      `${G.cursor} ${c.text(stage.title)}${edited ? ` ${G.edited}` : ""}  ${c.muted(stage.description)}`,
      ...(choices.length ? [c.subtle(choices.join(" · "))] : []),
      ...(missing ? [c.danger(`${missing}: sending fails until it is loaded or replaced`)] : []),
    ]);
    const footer = [pad(c.subtle("─".repeat(inner))), ...notice];
    const room = Math.max(0, height - head.length - body.length - footer.length - 1);
    return [
      ...head,
      ...body.map(pad),
      ...footer,
      ...summary.slice(0, room).map(pad),
      pad(c.subtle(this.busy ? "Applying…" : hint)),
    ].slice(0, height);
  }

  private primaryFor(stage: PipelineStage, key: string): string {
    if (key === stage.choices[0]) return this.primary(stage);
    // 审查关着时不出现在摘要里,缺省的图与改动前一样。
    if (key === "review") return this.choiceLabel(key) === "Changes" ? "review changes" : "";
    return this.choiceLabel(key);
  }

  private slotLabel(slot: PartSlot): string {
    const active = this.active(slot);
    return `${active.kind === "part" ? "◇ " : ""}${activeLabel(active)}`;
  }

  private boxTitle(stage: PipelineStage, selected: boolean): string {
    return `${selected ? G.cursor : " "}${stage.title}${this.edited(stage) ? ` ${G.edited}` : ""}`;
  }

  private renderBox(
    stage: PipelineStage,
    w: number,
    lines: [string, string],
    joint: boolean,
  ): string[] {
    const selected = PIPELINE_STAGES[this.stage] === stage;
    const border = (s: string) => (selected ? selectedText(s) : c.subtle(s));
    const title = truncateToWidth(this.boxTitle(stage, selected), w - 3, "…");
    const top = `${border("┌")}${selected ? selectedText(title) : c.text(title)} ${border(`${"─".repeat(Math.max(0, w - 3 - visibleWidth(title)))}┐`)}`;
    const cell = (text: string, color: (s: string) => string) =>
      `${border("│")} ${color(truncateToWidth(text, w - 4, "…", true))} ${border("│")}`;
    const missing = lines[1].startsWith("missing ");
    const mid = Math.floor((w - 2) / 2);
    const bottom = joint
      ? `${border(`└${"─".repeat(mid)}┬${"─".repeat(w - 3 - mid)}┘`)}`
      : border(`└${"─".repeat(w - 2)}┘`);
    return [top, cell(lines[0], c.text), cell(lines[1], missing ? c.danger : c.muted), bottom];
  }

  private renderGrid(w: number, lines: Record<PipelineStageId, [string, string]>): string[] {
    const stage = (id: PipelineStageId) =>
      PIPELINE_STAGES.find((s) => s.id === id) as PipelineStage;
    const blank = " ".repeat(w);
    const center = 1 + Math.floor((w - 2) / 2);
    const x = (col: number) => col * (w + 3) + center;
    const joints = new Set<PipelineStageId>(["input", "instructions", "context", "model"]);
    const box = (id: PipelineStageId) => this.renderBox(stage(id), w, lines[id], joints.has(id));
    const join = (cells: string[][], gaps: string[][]) =>
      [0, 1, 2, 3].map((i) =>
        cells
          .map(
            (cell, k) =>
              `${cell[i] ?? blank}${k < cells.length - 1 ? (gaps[k]?.[i] ?? "   ") : ""}`,
          )
          .join(""),
      );
    const arrow = ["   ", " → ", "   ", "   "];
    const none = ["   ", "   ", "   ", "   "];
    const rowA = join([box("input"), box("instructions")], [none]).map(
      (line, i) => `${line}${i === 1 ? c.subtle("   prepared once per session") : ""}`,
    );
    const a = x(0);
    const b = x(1);
    const feed = `${" ".repeat(a)}${c.subtle(`↓←${"─".repeat(Math.max(0, b - a - 2))}┘`)}`;
    const rowB = join(
      [box("context"), box("compaction"), box("request"), box("model")],
      [arrow, arrow, arrow].map((g) => g.map((s) => c.subtle(s))),
    );
    const back = `${" ".repeat(a)}${c.subtle("↑")}${" ".repeat(Math.max(0, x(3) - a - 1))}${c.subtle("↓")}`;
    const span = 3 * 3 + 2 * w;
    const loop = box("loop");
    const tools = box("tools");
    const rowC = [0, 1, 2, 3].map((i) => {
      const gap =
        i === 0
          ? c.subtle(` ←${"─".repeat(span - 3)} `)
          : i === 2
            ? c.muted(truncateToWidth(" → idle: the turn ends", span, "", true))
            : " ".repeat(span);
      return `${loop[i]}${gap}${tools[i]}`;
    });
    return [...rowA, feed, ...rowB, back, ...rowC];
  }

  private renderList(
    inner: number,
    lines: Record<PipelineStageId, [string, string]>,
    height: number,
  ): string[] {
    const roomy = height >= 14;
    const titleWidth = 15;
    const out: string[] = [];
    let selectedLine = 0;
    PIPELINE_STAGES.forEach((stage, i) => {
      const selected = i === this.stage;
      const loopIndex = i - 2;
      const prefix = !roomy
        ? ""
        : loopIndex < 0
          ? "  "
          : loopIndex === 0
            ? "┌→"
            : stage.id === "loop"
              ? "└─"
              : "│ ";
      const title = truncateToWidth(this.boxTitle(stage, selected), titleWidth, "…", true);
      const value = `${lines[stage.id][0]} · ${lines[stage.id][1]}${stage.once ? " · once" : stage.id === "loop" ? " · → idle" : ""}`;
      const room = Math.max(0, inner - visibleWidth(prefix) - titleWidth - 1);
      const missing = lines[stage.id][1].startsWith("missing ");
      out.push(
        `${c.subtle(prefix)}${selected ? selectedText(title) : c.text(title)} ${(missing ? c.danger : c.muted)(truncateToWidth(value, room, "…"))}`,
      );
      if (selected) selectedLine = out.length - 1;
      if (roomy && loopIndex < 0) out.push(c.subtle("   ↓"));
    });
    // 很矮的终端放不下八行:只留一个包含选中站的窗口,选中项始终可见。
    const room = Math.max(1, height - 6);
    if (out.length <= room) return out;
    const start = Math.min(Math.max(0, selectedLine - Math.floor(room / 2)), out.length - room);
    return out.slice(start, start + room);
  }

  private renderDetail(
    width: number,
    height: number,
    inner: number,
    head: string[],
    notice: string[],
    pad: (line: string) => string,
    wrap: (lines: string[]) => string[],
  ): string[] {
    const stage = PIPELINE_STAGES[this.stage] as PipelineStage;
    // 阶段串以当前站为中心向两侧展开,放不下的一侧用 … 代替。
    let from = this.stage;
    let to = this.stage;
    const label = (i: number) => {
      const s = PIPELINE_STAGES[i] as PipelineStage;
      return s === stage ? `‹${s.title}›` : s.title;
    };
    const span = (a: number, b: number) =>
      `${a > 0 ? "… · " : ""}${PIPELINE_STAGES.slice(a, b + 1)
        .map((_, k) => label(a + k))
        .join(" · ")}${b < PIPELINE_STAGES.length - 1 ? " · …" : ""}`;
    for (let grown = true; grown; ) {
      grown = false;
      for (const [a, b] of [
        [from, to + 1],
        [from - 1, to],
      ] as const)
        if (a >= 0 && b < PIPELINE_STAGES.length && visibleWidth(span(a, b)) <= inner) {
          [from, to] = [a, b];
          grown = true;
        }
    }
    const trail = span(from, to);
    const groups = this.groups(stage);
    const options = groups.flatMap((g) => g.options);
    this.option = Math.max(0, Math.min(this.option, Math.max(0, options.length - 1)));
    const wide = width >= 70;
    const labelWidth = Math.min(30, Math.max(16, Math.floor(inner * 0.4)));
    const body: string[] = [];
    let selectedLine = 0;
    let index = 0;
    for (const group of groups) {
      body.push(
        truncateToWidth(
          `${c.text(group.title)}${group.edited ? ` ${G.edited}` : ""}${c.subtle(` · ${group.meta}`)}`,
          inner,
          "…",
        ),
      );
      for (const option of group.options) {
        const selected = index === this.option && !this.action;
        const mark = option.current ? "●" : "○";
        const label = `${selected ? G.cursor : " "} ${mark} ${option.part ? "◇ " : ""}${option.label}`;
        const shown = truncateToWidth(label, wide ? labelWidth : inner, "…", wide);
        const color = option.missing
          ? c.danger
          : selected
            ? selectedText
            : option.current
              ? c.text
              : c.muted;
        if (selected) selectedLine = body.length;
        body.push(
          `${color(shown)}${wide && option.note ? ` ${c.subtle(truncateToWidth(option.note, Math.max(0, inner - labelWidth - 1), "…"))}` : ""}`,
        );
        if (!wide && selected && option.note)
          body.push(...wrap([c.subtle(`    ${option.note}`)]).slice(0, 2));
        index++;
      }
      for (const text of group.text ?? [])
        body.push(c.muted(`  ${truncateToWidth(text, Math.max(1, inner - 2), "…")}`));
    }
    const actions = this.actions();
    const hint = this.action
      ? `${K.enter} ${this.action.toLowerCase()} · ${K.sides} actions · ${K.esc} list`
      : `${K.move} choose · ${K.enter} apply · ${K.sides} actions · ${K.tab} scope · ${K.esc} diagram`;
    const footer = [
      pad(c.subtle("─".repeat(inner))),
      ...notice,
      pad(
        actions
          .map((a) =>
            a.title === this.action
              ? selectedText(`${G.cursor} ${a.title}`)
              : c.muted(`[${a.title}]`),
          )
          .join("  "),
      ),
      pad(c.subtle(this.busy ? "Applying…" : truncateToWidth(hint, inner, "…"))),
    ];
    const top = [...head, pad(c.subtle(trail))];
    const room = Math.max(1, height - top.length - footer.length);
    // 选中项始终可见;翻页键只在此基础上滚动。
    if (selectedLine < this.offset) this.offset = selectedLine;
    if (selectedLine >= this.offset + room) this.offset = selectedLine - room + 1;
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, body.length - room)));
    const shown = body.slice(this.offset, this.offset + room).map(pad);
    while (shown.length < room) shown.push(pad(""));
    return [...top, ...shown, ...footer].slice(0, height);
  }
}

function timing(def: SettingDef): string {
  if (def.scope === "next start") return "next start";
  if (def.key.startsWith("compaction")) return "next compaction check";
  if (def.key === "toolPrompts" || def.key === "cacheWarming") return "next request";
  return "next turn";
}

/** 一个扩展槽的提供者件名;可选槽与观察类槽(providerRequest 等)共用。 */
function slotNames(registry: PartRegistry | undefined, slot: string): string[] {
  const providers = registry?.providers.slots[slot as keyof PartRegistry["providers"]["slots"]];
  return partNames(providers ?? []);
}

/** 审查开着时 Loop 框的第二行:本会话通过(✓)与提出异议(✗)的次数;框只有十二格宽。 */
function reviewReading(events: readonly AgentEvent[]): string {
  const count = (status: string) =>
    events.filter(
      (e) =>
        e.type === "ext/event" &&
        e.source === REVIEW_SOURCE &&
        e.kind === "verdict" &&
        e.payload.status === status,
    ).length;
  return `review ${count("passed")}✓ ${count("objected")}✗`;
}
