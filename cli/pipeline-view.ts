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
import { fmtTok, pctOf, plural } from "./inspector-format.js";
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
import { actionRow, cycleAction, plainDisplayText, visibleSourceText } from "./tui-format.js";
import type { SettingChange } from "./tui-settings.js";
import { setupRead } from "./tui-settings.js";
import { type CompactionPreview, compactionPreview } from "./tui-slots.js";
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
/** 一站的读数:两行;压缩站算得出时再加一行预告。 */
type Reading = [string, string, (string | undefined)?];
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
  private cached: { key: string; lines: Record<PipelineStageId, Reading> } | undefined;
  private preview: CompactionPreview | undefined;
  private previewAt = 0;
  private previewTimer: ReturnType<typeof setTimeout> | undefined;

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

  /**
   * 压缩预告要把策略跑一遍,比其余读数贵几倍;运行中事件成串追加,一秒最多重算一次,其间沿用上一个。
   * 打开后的第一次立即算:预演不等外部,结果赶在下一帧之前。
   */
  private refreshPreview(): void {
    if (this.previewTimer) return;
    const run = () => {
      this.previewTimer = undefined;
      this.previewAt = Date.now();
      void compactionPreview(this.deps.ctx).then((preview) => {
        this.preview = preview;
        this.deps.onChange();
      });
    };
    const wait = this.previewAt + 1000 - Date.now();
    if (wait <= 0) run();
    else {
      this.previewTimer = setTimeout(run, wait);
      this.previewTimer.unref?.();
    }
  }

  /** 框内的读数;只在事件追加或作用域切换后重算。 */
  private readings(): Record<PipelineStageId, Reading> {
    const { ctx } = this.deps;
    // 目标的读数(评估中、等子任务)不一定伴随新事件,一并进缓存键。
    const goal = goalReading(ctx.goal?.state);
    const loops = loopReading(ctx.loops?.list ?? []);
    const key = `${ctx.log.events.length}:${this.scope}:${goal ?? ""}:${loops ?? ""}`;
    if (this.cached?.key === key) return this.cached.lines;
    const events = ctx.log.events;
    const stage = (id: PipelineStageId) =>
      PIPELINE_STAGES.find((s) => s.id === id) as PipelineStage;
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
    const limit = ctx.agent.slots.termination?.maxSteps;
    const lines: Record<PipelineStageId, Reading> = {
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
          ? `cache ${pctOf(usage.cacheReadTokens, usage.inputTokens)}`
          : `${plural(ctx.req.count, "request")}`,
      ],
      tools: [
        this.primary(stage("tools")),
        // 内核不审批工具调用;写成 approve built-in 会让人以为有一道审批。
        this.active("approve").kind === "builtin"
          ? "every call runs"
          : `approve ${this.slotLabel("approve")}`,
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
    this.refreshPreview();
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
      // 换过策略或保留量:上一个预告不再适用,下一帧立即重算。
      clearTimeout(this.previewTimer);
      this.previewTimer = undefined;
      this.preview = undefined;
      this.previewAt = 0;
      this.cached = undefined;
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
      this.action = cycleAction(actions, this.action, pressed(data, "app.view.next"));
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
    const scopes = `${this.scope === "session" ? c.bold(c.notice("[This session]")) : c.muted("This session")}  ${this.scope === "defaults" ? c.bold(c.notice("[Saved defaults]")) : c.muted("Saved defaults")}`;
    const name = c.bold(c.text("Pipeline"));
    const where = this.detail
      ? c.muted(` / ${stage.title}${edited ? ` ${G.edited}` : ""}`)
      : width >= 80
        ? c.subtle("  /pipeline")
        : "";
    // 窄屏先把切换提示缩成键名,再省掉它,最后才省站名(下一行的站串里有);不截在半个词上。
    const title =
      [
        `${name}${where}   ${scopes}  ${c.subtle(`${K.tab} to switch`)}`,
        `${name}${where}   ${scopes}  ${c.subtle(K.tab)}`,
        `${name}${where}   ${scopes}`,
      ].find((line) => visibleWidth(line) <= inner) ?? `${name}   ${scopes}`;
    const head = [
      pad(title),
      pad(
        c.subtle(
          this.scope === "session"
            ? `${ctx.model.info.model} · ${ctx.agent.running ? "Running" : "Idle"} · ${plural(ctx.req.count, "request")}`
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
    if (this.detail) return this.renderDetail(width, height, inner, head, notice, pad);
    const lines = this.readings();
    // 保存值不是本会话在用的策略,那一页不预告。
    const preview = this.scope === "session" ? this.preview : undefined;
    lines.compaction[2] = preview?.short;
    const box = Math.min(28, Math.floor((inner - 9) / 4));
    // 框里每个读数最多折成两行;折两行还放不下,或终端不够高,就换成列表,读数整行写全。
    const cells = boxCells(lines, box - 4);
    this.grid = box >= 16 && cells !== undefined && height >= head.length + gridHeight(cells) + 5;
    // 列表一行放得下整句:压不动或算不准时直接写原因,矮终端没有站下说明的位置。
    if (!this.grid && preview?.reason) lines.compaction[2] = plainDisplayText(preview.text);
    const body =
      this.grid && cells ? this.renderGrid(box, cells) : this.renderList(inner, lines, height);
    const hint = fitHint(
      [
        `${K.move}${this.grid ? K.sides : ""} move`,
        `${K.enter} parts`,
        `${K.tab} scope`,
        `${K.esc} close`,
      ],
      inner,
    );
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
      ...(stage.id === "compaction" && preview
        ? [c.muted(`Now: ${plainDisplayText(preview.text)}`)]
        : []),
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
    content: string[],
    rows: number,
    joint: boolean,
  ): string[] {
    const selected = PIPELINE_STAGES[this.stage] === stage;
    const border = (s: string) => (selected ? selectedText(s) : c.subtle(s));
    const title = truncateToWidth(this.boxTitle(stage, selected), w - 3, "…");
    const top = `${border("┌")}${selected ? selectedText(title) : c.text(title)} ${border(`${"─".repeat(Math.max(0, w - 3 - visibleWidth(title)))}┐`)}`;
    const cell = (text: string) =>
      `${border("│")} ${truncateToWidth(text, w - 4, "…", true)} ${border("│")}`;
    const mid = Math.floor((w - 2) / 2);
    const bottom = joint
      ? `${border(`└${"─".repeat(mid)}┬${"─".repeat(w - 3 - mid)}┘`)}`
      : border(`└${"─".repeat(w - 2)}┘`);
    const filled = [...content, ...Array<string>(Math.max(0, rows - content.length)).fill("")];
    return [top, ...filled.map(cell), bottom];
  }

  private renderGrid(w: number, cells: Record<PipelineStageId, string[]>): string[] {
    const stage = (id: PipelineStageId) =>
      PIPELINE_STAGES.find((s) => s.id === id) as PipelineStage;
    const blank = " ".repeat(w);
    const center = 1 + Math.floor((w - 2) / 2);
    const x = (col: number) => col * (w + 3) + center;
    const joints = new Set<PipelineStageId>(["input", "instructions", "context", "model"]);
    // 同一行的框一样高:按这一行最多的读数行数。
    const rowsOf = (ids: PipelineStageId[]) => Math.max(...ids.map((id) => cells[id].length));
    const box = (id: PipelineStageId, rows: number) =>
      this.renderBox(stage(id), w, cells[id], rows, joints.has(id));
    const join = (boxes: string[][], gap: (i: number, k: number) => string) =>
      (boxes[0] ?? []).map((_, i) =>
        boxes
          .map((cell, k) => `${cell[i] ?? blank}${k < boxes.length - 1 ? gap(i, k) : ""}`)
          .join(""),
      );
    const topRows = rowsOf(["input", "instructions"]);
    const rowA = join([box("input", topRows), box("instructions", topRows)], () => "   ").map(
      (line, i) => `${line}${i === 1 ? c.subtle("   prepared once per session") : ""}`,
    );
    const a = x(0);
    const b = x(1);
    const feed = `${" ".repeat(a)}${c.subtle(`↓←${"─".repeat(Math.max(0, b - a - 2))}┘`)}`;
    const midRows = rowsOf(["context", "compaction", "request", "model"]);
    const rowB = join(
      (["context", "compaction", "request", "model"] as const).map((id) => box(id, midRows)),
      (i) => c.subtle(i === 1 ? " → " : "   "),
    );
    const back = `${" ".repeat(a)}${c.subtle("↑")}${" ".repeat(Math.max(0, x(3) - a - 1))}${c.subtle("↓")}`;
    const span = 3 * 3 + 2 * w;
    const lowRows = rowsOf(["loop", "tools"]);
    const loop = box("loop", lowRows);
    const tools = box("tools", lowRows);
    const rowC = loop.map((line, i) => {
      const gap =
        i === 0
          ? c.subtle(` ←${"─".repeat(span - 3)} `)
          : i === 2
            ? c.muted(truncateToWidth(" → idle: the turn ends", span, "", true))
            : " ".repeat(span);
      return `${line}${gap}${tools[i]}`;
    });
    return [...rowA, feed, ...rowB, back, ...rowC];
  }

  private renderList(
    inner: number,
    lines: Record<PipelineStageId, Reading>,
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
      const value = `${lines[stage.id].filter(Boolean).join(" · ")}${stage.once ? " · once" : stage.id === "loop" ? " · → idle" : ""}`;
      const room = Math.max(1, inner - visibleWidth(prefix) - titleWidth - 1);
      const missing = lines[stage.id][1].startsWith("missing ");
      const tone = missing ? c.danger : c.muted;
      // 读数整行写全:放不下时折到下一行,续行对齐读数列;矮终端才截断。
      const parts = roomy ? wrapTextWithAnsi(value, room) : [truncateToWidth(value, room, "…")];
      const rail = !roomy ? "" : loopIndex >= 0 && stage.id !== "loop" ? "│ " : "  ";
      out.push(
        `${c.subtle(prefix)}${selected ? selectedText(title) : c.text(title)} ${tone(parts[0] ?? "")}`,
        ...parts
          .slice(1)
          .map((part) => `${c.subtle(rail)}${" ".repeat(titleWidth + 1)}${tone(part)}`),
      );
      if (selected) selectedLine = out.length - parts.length;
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
    let selectedEnd = 0;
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
        const noteRoom = Math.max(0, inner - labelWidth - 1);
        const cut = wide && option.note ? visibleWidth(option.note) > noteRoom : true;
        const inline = wide && option.note && !(selected && cut);
        body.push(
          `${color(shown)}${inline ? ` ${c.subtle(truncateToWidth(option.note ?? "", noteRoom, "…"))}` : ""}`,
        );
        // 选中项的说明写全:行里放不下的部分在下面按缩进折行。
        if (selected && option.note && cut) {
          body.push(
            ...wrapTextWithAnsi(option.note, Math.max(1, inner - 4)).map((l) =>
              c.subtle(`    ${l}`),
            ),
          );
        }
        if (selected) selectedEnd = body.length - 1;
        index++;
      }
      for (const text of group.text ?? [])
        body.push(c.muted(`  ${truncateToWidth(text, Math.max(1, inner - 2), "…")}`));
    }
    const actions = this.actions();
    const hint = fitHint(
      this.action
        ? [`${K.enter} ${this.action.toLowerCase()}`, `${K.sides} actions`, `${K.esc} list`]
        : // 动作行就在上面,窄屏先省它的提示。
          [
            `${K.move} choose`,
            `${K.enter} apply`,
            `${K.tab} scope`,
            `${K.sides} actions`,
            `${K.esc} diagram`,
          ],
      inner,
    );
    const footer = [
      pad(c.subtle("─".repeat(inner))),
      ...notice,
      pad(actionRow(actions, this.action)),
      pad(c.subtle(this.busy ? "Applying…" : hint)),
    ];
    const top = [...head, pad(c.subtle(trail))];
    const room = Math.max(1, height - top.length - footer.length);
    // 选中项始终可见;翻页键只在此基础上滚动。
    if (selectedLine < this.offset) this.offset = selectedLine;
    // 选中项连同它折下来的说明一起露出;说明比一页长时从选中行起。
    if (selectedEnd >= this.offset + room)
      this.offset = Math.min(selectedLine, selectedEnd - room + 1);
    this.offset = Math.max(0, Math.min(this.offset, Math.max(0, body.length - room)));
    const shown = body.slice(this.offset, this.offset + room).map(pad);
    while (shown.length < room) shown.push(pad(""));
    return [...top, ...shown, ...footer].slice(0, height);
  }
}

/**
 * 一行按键提示:放不下时从退出键前面一项起往前省,退出键(最后一项)永远留着;仍放不下才截断前面的部分。
 */
function fitHint(parts: string[], width: number): string {
  const exit = parts.at(-1) ?? "";
  const rest = parts.slice(0, -1);
  while (rest.length > 0 && visibleWidth([...rest, exit].join(" · ")) > width) rest.pop();
  const head = rest.join(" · ");
  if (!head) return truncateToWidth(exit, width, "…");
  const room = width - visibleWidth(exit) - 3;
  return room > 0 ? `${truncateToWidth(head, room, "…")} · ${exit}` : truncateToWidth(exit, width);
}

/**
 * 每站框里的读数行:每个读数按框宽折行,最多两行。有读数折两行也放不下时返回 undefined,改用列表。
 */
function boxCells(
  lines: Record<PipelineStageId, Reading>,
  width: number,
): Record<PipelineStageId, string[]> | undefined {
  if (width < 1) return undefined;
  const out = {} as Record<PipelineStageId, string[]>;
  for (const id of Object.keys(lines) as PipelineStageId[]) {
    const [first, second, third = ""] = lines[id];
    const missing = second.startsWith("missing ");
    const a = wrapTextWithAnsi(first, width);
    const b = wrapTextWithAnsi(second, width);
    const extra = third ? wrapTextWithAnsi(third, width) : [];
    if (a.length > 2 || b.length > 2 || extra.length > 2) return undefined;
    out[id] = [
      ...a.map((l) => c.text(l)),
      ...b.map((l) => (missing ? c.danger(l) : c.muted(l))),
      ...extra.map((l) => c.muted(l)),
    ];
  }
  return out;
}

/** 网格的总行数:三行框各自的读数行加上下边框,加中间两条连线。 */
function gridHeight(cells: Record<PipelineStageId, string[]>): number {
  const rows = (ids: PipelineStageId[]) => Math.max(...ids.map((id) => cells[id].length)) + 2;
  return (
    rows(["input", "instructions"]) +
    rows(["context", "compaction", "request", "model"]) +
    rows(["loop", "tools"]) +
    2
  );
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
