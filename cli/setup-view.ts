// 组装工作台:有限高度的导航、说明和编辑状态。不执行 Agent 策略,所有写入都走设置控制器。

import {
  CHECKPOINT_PROMPTS,
  COMPACTION_REFERENCES,
  DEFAULT_COMPACTION_SETTINGS,
  SUMMARY_TEMPLATES,
} from "../src/compaction-presets.js";
import type { Preset } from "../src/config.js";
import {
  DEFAULT_SKILL_SOURCES,
  defaultPreset,
  formatSetting,
  isPathSetting,
  MCP_SERVER_SETTINGS,
  PRESET_SETTINGS,
  parseSetting,
  type SettingDef,
  setSetting,
  settingDef,
  settingText,
} from "../src/settings.js";
import {
  configuredValue,
  SETUP_SECTIONS,
  type SetupScope,
  sameSetting,
  setupGuide,
  setupSnapshot,
  setupValue,
} from "../src/setup.js";
import { STATUS_WIDGETS, type StatusStyle } from "../src/status-bar.js";
import { K, keyLabel, listStep, pressed, stepIndex } from "./keybindings.js";
import { selectableModels } from "./model-settings.js";
import { skillSizeHint, skillSources } from "./prompt.js";
import { loadSummaryPrompt } from "./strategies.js";
import { c, G, selectedText } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { actionRow, cycleAction, plainDisplayText, printableInput } from "./tui-format.js";
import {
  changeCompactionReference,
  type SettingChange,
  settingTiming,
  setupRead,
  sourceOf,
} from "./tui-settings.js";
import {
  type Component,
  sliceByColumn,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "./ui/index.js";

type Choice = { label: string; value: unknown; note?: string };
type BrowsingMode =
  | { kind: "browse" }
  | { kind: "references" }
  | { kind: "choices"; def: SettingDef; items: Choice[] }
  | { kind: "members"; def: SettingDef; names: string[] };
type Mode =
  | BrowsingMode
  | { kind: "text"; def?: SettingDef; text: string; purpose: "value" | "save" | "source" }
  | { kind: "restore"; def: SettingDef }
  | {
      kind: "info";
      def?: SettingDef;
      promptText?: string;
      offset: number;
      from: BrowsingMode;
      index: number;
    }
  | { kind: "presets" }
  | { kind: "presetReview"; name: string; values: Preset; offset: number };
type ModeOf<K extends Mode["kind"]> = Extract<Mode, { kind: K }>;

type Row = {
  title: string;
  value?: string;
  note?: string;
  def?: SettingDef;
  target?: "mcp-server";
  run: () => void;
};
export type SetupViewDeps = {
  ctx: TuiContext;
  /** follow:恢复成跟随内置缺省。存进配置时清掉这个键,不写入当前的内置值。 */
  set(def: SettingDef, value: unknown, scope: SetupScope, follow?: boolean): Promise<SettingChange>;
  open(command: string): void;
  /** 打开管线图;从那里按 Esc 回到这里。 */
  pipeline?: () => void;
  onClose(): void;
  onChange(): void;
};

/** 设置页与管线图共用:两种保存范围的标签,当前的一个高亮。 */
export const scopeTabs = (scope: SetupScope): string[] => [
  scope === "session" ? selectedText("[This session]") : c.muted("This session"),
  scope === "defaults" ? selectedText("[Saved defaults]") : c.muted("Saved defaults"),
];

/** 设置页与管线图共用:一次改动的结果,最多三行。 */
export function noticeLines(notice: SettingChange | undefined, width: number): string[] {
  if (!notice) return [];
  return wrapTextWithAnsi(`${notice.ok ? "✓" : "!"} ${notice.message}`, width)
    .slice(0, 3)
    .map(notice.ok ? c.muted : c.danger);
}

export class SetupView implements Component {
  private scope: SetupScope = "session";
  private section: number | undefined;
  private index = 0;
  private returnIndex = 0;
  private mode: Mode = { kind: "browse" };
  private query = "";
  private searching = false;
  private notice: SettingChange | undefined;
  private busy = false;
  private pageSize = 1;
  private action: string | undefined;

  constructor(private readonly deps: SetupViewDeps) {}
  invalidate(): void {}

  focus(key: string): boolean {
    const section = SETUP_SECTIONS.findIndex((s) => s.keys.includes(key));
    if (section < 0) return false;
    this.section = section;
    this.index =
      (SETUP_SECTIONS[section]?.keys.indexOf(key) ?? 0) +
      (SETUP_SECTIONS[section]?.id === "context" ? 1 : 0);
    this.mode = { kind: "browse" };
    return true;
  }

  private read(def: SettingDef): unknown {
    return setupRead(this.deps.ctx, def, this.scope);
  }

  private skillNote(name: string): string {
    if (!name) return "New skills join when preparing a new session from these settings.";
    const skill = this.deps.ctx.skills.find((s) => s.name === name);
    return skill
      ? `${skill.description || "No description"}\n${skillSizeHint(skill)}\nPrepared body; excludes invocation text, arguments and references.\n${skill.path}${skill.disableModelInvocation ? "\nMarked disable-model-invocation by the skill author." : ""}`
      : "Not discovered. The saved name is kept for future starts.";
  }
  private value(def: SettingDef): string {
    if (def.key === "tools.disable") {
      const disabled = (this.read(def) as string[] | undefined) ?? [];
      const count = this.deps.ctx.tools.filter(
        (t) => t.name !== "plan" && !disabled.includes(t.name),
      ).length;
      return `${count} available`;
    }
    return setupValue(def, this.read(def));
  }

  private sourceNames(def: SettingDef): string[] {
    return [
      ...new Set([
        ...Object.keys((this.read(def) ?? {}) as object),
        ...Object.keys(DEFAULT_SKILL_SOURCES),
      ]),
    ];
  }

  private sourceNote(def: SettingDef, name: string): string {
    const sources = { ...((this.read(def) ?? {}) as Record<string, "on" | "off">) };
    sources[name] ??= "off";
    // project-agents 从工作目录到仓库根每级一行,同名的路径都列出来。
    const paths = skillSources(this.deps.ctx.cwd, { sources })
      .filter((s) => s.name === name)
      .map((s) => s.path);
    return `${paths.join("\n") || name}\n${Object.hasOwn(DEFAULT_SKILL_SOURCES, name) ? "Built-in directory; follows the user or project location. Disable to exclude it." : "Custom directory. Delete removes this source from configuration only."}\nEach folder with a SKILL.md is a skill; other folders are searched further down, skipping hidden folders and node_modules. First discovered name wins.`;
  }

  private models(): ReturnType<typeof selectableModels> {
    const { settings } = this.deps.ctx.deps;
    return settings ? selectableModels(settings) : [];
  }

  private settingRow(def: SettingDef): Row {
    return { title: setupGuide(def).title, value: this.value(def), def, run: () => this.edit(def) };
  }

  private mcpRows(): Row[] {
    const servers = this.deps.ctx.deps.mcpPolicy?.entries() ?? [];
    if (!servers.length)
      return [
        {
          title: "MCP tool exposure",
          target: "mcp-server",
          value: "No prepared servers",
          note: "Server exposure and per-tool rules live with their original configuration.",
          run: () => {
            this.deps.onClose();
            this.deps.open("/settings mcp");
          },
        },
      ];
    return servers.flatMap((server) =>
      MCP_SERVER_SETTINGS.map((def) => ({
        title: `MCP ${plainDisplayText(server.name)} · ${def.field}`,
        target: "mcp-server" as const,
        value: plainDisplayText(
          def.field === "exposure"
            ? setupValue(def, server.exposure)
            : formatSetting(def, server.toolExposure),
        ),
        note: `${def.note} · Source: ${plainDisplayText(server.source)}${!server.editable ? " · read only" : server.overriddenFields?.includes(def.field) ? " · startup flag" : ""}`,
        run: () => {
          this.deps.onClose();
          this.deps.open(`/settings mcp ${encodeURIComponent(server.name)} ${def.field}`);
        },
      })),
    );
  }

  private currentReference(): (typeof COMPACTION_REFERENCES)[number] | undefined {
    return COMPACTION_REFERENCES.find((reference) =>
      Object.keys(DEFAULT_COMPACTION_SETTINGS).every((key) => {
        const def = settingDef(key);
        return (
          def && sameSetting(this.read(def), reference.values[key as keyof typeof reference.values])
        );
      }),
    );
  }

  private summary(i: number): string {
    const section = SETUP_SECTIONS[i];
    if (!section) return "";
    const value = (key: string) => {
      const def = settingDef(key);
      return def ? this.value(def) : "";
    };
    switch (section.id) {
      case "model":
        return `${value("model")} · effort ${value("effort")}`;
      case "instructions":
        return `${value("prompt.sections")} · memory ${value("prompt.memory")}`;
      case "skills":
        return `${value("prompt.skills.mode")} · ${value("prompt.skills.load")}`;
      case "tools":
        return `${this.scope === "session" ? `${this.deps.ctx.defs().length} offered` : value("tools.disable")} · delegation ${value("subagent")}`;
      case "context":
        // 组合名与压缩方法同名时(缺省就是)只写一次,免得一行里重复并被截断。
        return [
          ...new Set([this.currentReference()?.label ?? "Custom", value("compaction")]),
          `keep ${value("preservation")}`,
        ].join(" · ");
      case "execution":
        return `${value("execution")} · project ${value("projectTrust")}`;
      case "display":
        return `${value("statusStyle")} · ${value("statusWidgets")}`;
      case "recording":
        return `Input saving ${value("saveInputs")}`;
      default:
        return "";
    }
  }

  private rows(): Row[] {
    const m = this.mode;
    switch (m.kind) {
      case "references":
        return this.referenceRows();
      case "choices":
        return this.choiceRows(m);
      case "members":
        return this.memberRows(m);
      case "presets":
        return this.presetRows();
      case "presetReview":
      case "restore":
        return this.confirmRows(m);
      case "text":
      case "info":
        return [];
      case "browse": {
        if (this.searching || this.query) return this.searchRows();
        if (this.section === undefined) return this.homeRows();
        const section = SETUP_SECTIONS[this.section];
        return section ? this.sectionRows(section) : [];
      }
    }
  }

  private referenceRows(): Row[] {
    return COMPACTION_REFERENCES.map((reference) => ({
      title: reference.label,
      value: this.currentReference()?.id === reference.id ? "Current" : "",
      note: reference.summary,
      run: () => {
        void this.run(async () => {
          const result = await changeCompactionReference(
            this.deps.ctx,
            reference.values,
            this.scope,
          );
          if (result.ok) {
            this.mode = { kind: "browse" };
            this.index = this.returnIndex;
          }
          return result;
        });
      },
    }));
  }

  private choiceRows(m: ModeOf<"choices">): Row[] {
    return m.items.map((item) => ({
      title: item.label,
      value: sameSetting(item.value, this.read(m.def))
        ? this.scope === "session"
          ? "Current"
          : "Saved"
        : sameSetting(item.value, m.def.builtin)
          ? "Recommended"
          : "",
      ...(item.note && { note: item.note }),
      run: () => {
        void this.commit(m.def, item.value, true);
      },
    }));
  }

  /** 清单类设置的各项:工具、段、技能范围与来源、状态栏部件、服务器、模型。 */
  private memberRows(m: ModeOf<"members">): Row[] {
    const current = this.read(m.def);
    const skillRange = m.def.key === "prompt.skills.include";
    const sourceRange = m.def.key === "prompt.skills.sources";
    const rows: Row[] = m.names.map((name) => {
      const skill = skillRange ? this.deps.ctx.skills.find((s) => s.name === name) : undefined;
      const manualOnly = skill?.disableModelInvocation;
      const all = skillRange && name === "";
      const listed =
        (skillRange && current === "all") || (Array.isArray(current) && current.includes(name));
      const enabled = m.def.key === "tools.disable" ? !listed : listed;
      return {
        title: all
          ? "All (including new skills)"
          : m.def.key === "statusWidgets"
            ? (STATUS_WIDGETS.find((widget) => widget.id === name)?.name ?? name)
            : name,
        value: sourceRange
          ? (current as Record<string, string> | undefined)?.[name] === "on"
            ? "Enabled [x]"
            : "Disabled [ ]"
          : m.def.type === "map"
            ? ((current as Record<string, string> | undefined)?.[name] ?? "head")
            : manualOnly
              ? "Manual only"
              : all
                ? current === "all"
                  ? "[x]"
                  : "[ ]"
                : m.def.key === "statusWidgets"
                  ? enabled
                    ? "Shown [x]"
                    : "Hidden [ ]"
                  : enabled
                    ? "Enabled [x]"
                    : "Disabled [ ]",
        ...(skillRange && { note: this.skillNote(name) }),
        ...(m.def.key === "statusWidgets" && {
          note: STATUS_WIDGETS.find((widget) => widget.id === name)?.note ?? "Status reading",
        }),
        run: () => {
          if (manualOnly) {
            this.notice = {
              ok: false,
              message: "This skill is marked manual-only. Use /name to invoke it.",
            };
            return;
          }
          if (all) {
            void this.commit(m.def, current === "all" ? [] : "all", false);
            return;
          }
          if (m.def.type === "map") {
            const values = m.def.values?.map((v) => v.label) ?? [];
            const old =
              (current as Record<string, string> | undefined)?.[name] ??
              (sourceRange ? "off" : "head");
            void this.commit(
              m.def,
              {
                ...((current as Record<string, string>) ?? {}),
                [name]: values[(values.indexOf(old) + 1) % values.length],
              },
              false,
            );
          } else {
            const old =
              skillRange && current === "all"
                ? this.deps.ctx.skills.filter((s) => !s.disableModelInvocation).map((s) => s.name)
                : ((current as string[] | undefined) ?? []);
            const next = listed ? old.filter((v) => v !== name) : [...old, name];
            // 保持用户既有的段顺序;重新启用的段追加到尾部。空列表就是空列表,不能恢复成缺省全开。
            void this.commit(m.def, next, false);
          }
        },
      };
    });
    if (sourceRange)
      rows.push({
        title: "Add directory",
        value: "+",
        run: () => this.startText("source", m.def),
      });
    return rows;
  }

  private presetRows(): Row[] {
    return [
      {
        title: "Recommended",
        value: "Built-in starting point",
        run: () => this.reviewPreset("recommended", defaultPreset()),
      },
      ...(this.deps.ctx.deps.settings?.listPresets?.() ?? []).map((p) => ({
        title: p.name,
        value: "Custom preset",
        run: () => this.reviewPreset(p.name, p.values),
      })),
    ];
  }

  private confirmRows(m: ModeOf<"presetReview"> | ModeOf<"restore">): Row[] {
    return [
      {
        title: m.kind === "restore" ? "Restore recommended value" : "Use for saved defaults",
        run: () => {
          if (m.kind === "restore")
            void this.commit(m.def, structuredClone(m.def.builtin), true, true);
          else
            void this.run(async () => {
              if (!this.deps.ctx.deps.settings?.usePreset)
                throw new Error("Loading presets is not available here.");
              await this.deps.ctx.deps.settings.usePreset(m.name);
              this.scope = "defaults";
              this.mode = { kind: "browse" };
              this.section = undefined;
              this.index = 0;
              return {
                ok: true,
                message: `${m.name} saved as defaults. Restart to use it; this session is unchanged. Explicit flags and --preset still take priority.`,
              };
            });
        },
      },
    ];
  }

  private searchRows(): Row[] {
    const terms = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    return [
      ...PRESET_SETTINGS.filter((def) =>
        terms.every((term) =>
          `${def.key} ${setupGuide(def).title} ${def.note}`.toLowerCase().includes(term),
        ),
      ).map((def) => this.settingRow(def)),
      ...this.mcpRows().filter((row) =>
        terms.every((term) => `${row.title} ${row.note}`.toLowerCase().includes(term)),
      ),
    ];
  }

  private homeRows(): Row[] {
    return [
      ...SETUP_SECTIONS.map((section, i) => ({
        title: section.title,
        value: this.summary(i),
        note: section.description,
        run: () => {
          this.section = i;
          this.index = 0;
        },
      })),
      ...(this.deps.pipeline
        ? [
            {
              title: "Pipeline view",
              value: "Stages in execution order · swap parts",
              note: "The same settings arranged by where they act in a turn. Choose parts there; edit numbers and text here.",
              run: () => this.deps.pipeline?.(),
            },
          ]
        : []),
      {
        title: "Save as preset",
        value: this.scope === "session" ? "From this session" : "From saved defaults",
        run: () => this.startText("save"),
      },
      {
        title: "Load preset",
        value: "For future starts",
        run: () => {
          this.mode = { kind: "presets" };
          this.index = 0;
        },
      },
    ];
  }

  private sectionRows(section: (typeof SETUP_SECTIONS)[number]): Row[] {
    return [
      ...(section.id === "context"
        ? [
            {
              title: "Reference composition",
              value: this.currentReference()?.label ?? "Custom",
              note: "Choose a complete starting composition, then adjust its parts below.",
              run: () => {
                this.returnIndex = this.index;
                this.mode = { kind: "references" };
                this.index = Math.max(
                  0,
                  COMPACTION_REFERENCES.findIndex(
                    (reference) => reference.id === this.currentReference()?.id,
                  ),
                );
              },
            },
          ]
        : []),
      ...section.keys.flatMap((key) => {
        const def = settingDef(key);
        return def ? [this.settingRow(def)] : [];
      }),
      ...(section.id === "tools" ? this.mcpRows() : []),
      ...(section.action
        ? [
            {
              title: section.action.label,
              value: "Current session",
              run: () => {
                this.deps.onClose();
                this.deps.open(section.action?.command ?? "/settings");
              },
            },
          ]
        : []),
    ];
  }

  /** 可见动作只属于当前焦点;不混入设置值或保存到配置。 */
  private actions(): Row[] {
    const m = this.mode;
    if (
      m.kind !== "browse" &&
      m.kind !== "choices" &&
      m.kind !== "members" &&
      m.kind !== "references"
    )
      return [];
    if (this.searching && m.kind === "browse") return [];
    const def = "def" in m ? m.def : this.rows()[this.index]?.def;
    if (m.kind === "references")
      return [
        {
          title: "Details",
          run: () => {
            this.mode = { kind: "info", offset: 0, from: m, index: this.index };
          },
        },
      ];
    if (!def) return [];
    return [
      ...(m.kind === "choices" && ["number", "text", "path", "paths"].includes(def.type)
        ? [{ title: "Custom value", run: () => this.startText("value", def) }]
        : []),
      {
        title: "Details",
        run: () => {
          this.returnIndex = m.kind === "browse" ? this.index : this.returnIndex;
          const info: Extract<Mode, { kind: "info" }> = {
            kind: "info",
            def,
            offset: 0,
            from: m,
            index: this.index,
          };
          const value = String(m.kind === "choices" ? m.items[this.index]?.value : this.read(def));
          if (def.key === "compactionPrompt" && !Object.hasOwn(SUMMARY_TEMPLATES, value)) {
            void this.run(async () => {
              info.promptText = await loadSummaryPrompt(value, this.deps.ctx.cwd);
              this.mode = info;
              return {
                ok: true,
                message:
                  "Preview reads the current file. Reapply this setting to load file changes.",
              };
            });
          } else this.mode = info;
        },
      },
      ...(m.kind === "browse"
        ? [
            {
              title: "Restore recommended",
              run: () => {
                this.returnIndex = this.index;
                this.mode = { kind: "restore", def };
                this.index = 0;
              },
            },
          ]
        : []),
    ];
  }

  private edit(def: SettingDef): void {
    this.returnIndex = this.index;
    this.notice = undefined;
    // 件名来自已装载的扩展,在管线图里按槽列出后选择。
    if (def.key === "parts" && this.deps.pipeline) {
      this.deps.pipeline();
      return;
    }
    if (this.scope === "session" && def.scope === "next start") {
      this.notice = { ok: false, message: settingTiming(this.deps.ctx, def, this.scope) };
      return;
    }
    this.index = 0;
    if (def.type === "list" || def.type === "map") {
      const configured =
        def.type === "map"
          ? Object.keys((this.read(def) ?? {}) as object)
          : Array.isArray(this.read(def))
            ? (this.read(def) as string[])
            : [];
      const names =
        def.key === "prompt.skills.sources"
          ? this.sourceNames(def)
          : def.key === "prompt.skills.include"
            ? ["", ...new Set([...this.deps.ctx.skills.map((s) => s.name), ...configured])]
            : def.key === "mcpReconnect"
              ? [
                  ...new Set([
                    ...(this.deps.ctx.deps.mcp?.statuses().map((server) => server.name) ?? []),
                    ...configured,
                  ]),
                ]
              : def.key === "modelCycle"
                ? [
                    ...new Set([
                      // 列表项不能有空白与逗号:这样的模型名用通配符写。
                      ...this.models().map((model) => model.name.replace(/[\s,]/g, "?")),
                      ...configured,
                    ]),
                  ]
                : def.items
                  ? [...def.items]
                  : [
                      ...new Set([
                        ...this.deps.ctx.tools
                          .filter((t) => def.key !== "tools.disable" || t.name !== "plan")
                          .map((t) => t.name),
                        ...configured,
                      ]),
                    ];
      this.mode = { kind: "members", def, names };
      return;
    }
    const values =
      def.key === "model"
        ? this.models().map(({ name, catalogue }) => ({
            label: name,
            note: catalogue ? "From the model catalogue" : "Configured model",
          }))
        : (def.values ?? []);
    const items: Choice[] = values.map((v) => {
      const value =
        def.type === "bool"
          ? v.label === "on"
          : def.type === "number"
            ? parseSetting(def, v.label)
            : v.label;
      return { label: setupValue(def, value), value, ...(v.note && { note: v.note }) };
    });
    if (def.builtin === undefined)
      items.unshift({
        label: setupValue(def, undefined),
        value: undefined,
        note: "Use the built-in starting point",
      });
    const cur = this.read(def);
    if (!items.some((item) => sameSetting(item.value, cur)))
      items.unshift({ label: setupValue(def, cur), value: cur, note: "Your current value" });
    this.index = Math.max(
      0,
      items.findIndex((item) => sameSetting(item.value, cur)),
    );
    this.mode = { kind: "choices", def, items };
  }

  private startText(purpose: "value" | "save" | "source", def?: SettingDef): void {
    this.notice = undefined;
    this.mode = {
      kind: "text",
      purpose,
      ...(def && { def }),
      text: purpose === "value" && def ? settingText(def, this.read(def)) : "",
    };
  }

  private reviewPreset(name: string, values: Preset): void {
    this.mode = { kind: "presetReview", name, values, offset: 0 };
    this.index = 0;
  }

  private async run(action: () => Promise<SettingChange>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.deps.onChange();
    try {
      this.notice = await action();
    } catch (err) {
      this.notice = { ok: false, message: (err as Error).message };
    } finally {
      this.busy = false;
      this.deps.onChange();
    }
  }

  private async commit(
    def: SettingDef,
    value: unknown,
    back: boolean,
    follow = false,
  ): Promise<void> {
    const scope = this.scope;
    await this.run(async () => {
      const result = await this.deps.set(def, value, scope, follow);
      if (result.ok && back) {
        this.mode = { kind: "browse" };
        this.index = this.returnIndex;
      }
      return result;
    });
  }

  private submitText(): void {
    const m = this.mode;
    if (m.kind !== "text") return;
    if (m.purpose === "source" && m.def) {
      const def = m.def;
      void this.run(async () => {
        const name = m.text.trim();
        if (!name) throw new Error("Enter a directory path.");
        const result = await this.deps.set(
          def,
          { ...((this.read(def) ?? {}) as object), [name]: "on" },
          this.scope,
        );
        if (result.ok) {
          const names = this.sourceNames(def);
          this.mode = { kind: "members", def, names };
          this.index = names.indexOf(name);
        }
        return result;
      });
      return;
    }
    if (m.purpose === "value" && m.def) {
      try {
        void this.commit(m.def, parseSetting(m.def, m.text), true);
      } catch (err) {
        this.notice = { ok: false, message: (err as Error).message };
      }
      return;
    }
    void this.run(async () => {
      const name = m.text.trim();
      const settings = this.deps.ctx.deps.settings;
      if (!settings?.savePreset) throw new Error("Saving presets is not available here.");
      const values = setupSnapshot(
        PRESET_SETTINGS.filter((def) => !isPathSetting(def)),
        (def) => this.read(def),
      );
      // 模型只记录名字;凭据始终留在登录入口。
      const model =
        this.scope === "session"
          ? `${this.deps.ctx.model.info.providerName}/${this.deps.ctx.model.info.model}`
          : settings.settingLayers?.().defaults?.model;
      if (model && !model.startsWith("none/")) values.model = model;
      else if (String(values.model).startsWith("none/")) values.model = null;
      await settings.savePreset(name, values);
      this.mode = { kind: "browse" };
      this.section = undefined;
      this.index = 7;
      return {
        ok: true,
        message: `Preset ${name} saved. Load it here for future starts, or launch clarook --preset ${name}.`,
      };
    });
  }

  /** Esc 退一层:说明页、文字输入、子页、搜索、分组,最后关闭。 */
  private back(): void {
    const m = this.mode;
    this.notice = undefined;
    if (m.kind === "info") {
      this.mode = m.from;
      this.index = m.index;
    } else if (m.kind === "text" && m.purpose === "source" && m.def) {
      this.mode = { kind: "members", def: m.def, names: this.sourceNames(m.def) };
      this.index = this.sourceNames(m.def).length;
    } else if (m.kind !== "browse") {
      this.mode = { kind: "browse" };
      this.index = this.returnIndex;
    } else if (this.searching || this.query) {
      this.searching = false;
      this.query = "";
      this.index = 0;
    } else if (this.section !== undefined) {
      this.index = this.section;
      this.section = undefined;
    } else this.deps.onClose();
  }

  private removeSource(m: ModeOf<"members">): void {
    const name = m.names[this.index];
    if (name && !Object.hasOwn(DEFAULT_SKILL_SOURCES, name)) {
      const next = { ...((this.read(m.def) ?? {}) as Record<string, string>) };
      delete next[name];
      void this.run(async () => {
        const result = await this.deps.set(m.def, next, this.scope);
        if (result.ok) m.names = this.sourceNames(m.def);
        return result;
      });
    } else
      this.notice = {
        ok: false,
        message: "Built-in sources can be disabled. Only custom directories can be removed.",
      };
  }

  handleInput(data: string): void {
    if (this.busy) return;
    const m = this.mode;
    const actions = this.actions();
    if (pressed(data, "tui.select.cancel") && this.action) {
      this.action = undefined;
      this.deps.onChange();
      return;
    }
    if (actions.length && (pressed(data, "app.view.previous") || pressed(data, "app.view.next"))) {
      this.action = cycleAction(actions, this.action, pressed(data, "app.view.next"));
      this.deps.onChange();
      return;
    }
    if (this.action && pressed(data, "tui.select.confirm")) {
      const action = actions.find((a) => a.title === this.action);
      this.action = undefined;
      action?.run();
      this.deps.onChange();
      return;
    }
    if (
      pressed(data, "tui.select.up") ||
      pressed(data, "tui.select.down") ||
      pressed(data, "app.view.cycle") ||
      pressed(data, "app.list.first") ||
      pressed(data, "app.list.last") ||
      pressed(data, "tui.select.pageUp") ||
      pressed(data, "tui.select.pageDown") ||
      /^[1-9]$/.test(data)
    )
      this.action = undefined;
    if (pressed(data, "tui.select.cancel")) {
      this.back();
      this.deps.onChange();
      return;
    }
    if (m.kind === "text") {
      if (pressed(data, "tui.input.submit")) this.submitText();
      else if (pressed(data, "tui.editor.deleteCharBackward") || data === "\b")
        m.text = Array.from(m.text).slice(0, -1).join("");
      else if (pressed(data, "tui.editor.deleteToLineStart")) m.text = "";
      else m.text += printableInput(data);
      this.deps.onChange();
      return;
    }
    if (
      m.kind === "members" &&
      m.def.key === "prompt.skills.sources" &&
      pressed(data, "app.list.remove")
    ) {
      this.removeSource(m);
      this.deps.onChange();
      return;
    }
    if (m.kind === "info") {
      if (pressed(data, "tui.select.up")) m.offset = Math.max(0, m.offset - 1);
      else if (pressed(data, "tui.select.down")) m.offset += 1;
      else if (pressed(data, "tui.select.pageDown")) m.offset += 6;
      else if (pressed(data, "tui.select.pageUp")) m.offset = Math.max(0, m.offset - 6);
      this.deps.onChange();
      return;
    }
    if (
      m.kind === "presetReview" &&
      (pressed(data, "tui.select.up") ||
        pressed(data, "tui.select.down") ||
        pressed(data, "tui.select.pageUp") ||
        pressed(data, "tui.select.pageDown"))
    ) {
      const delta = pressed(data, "tui.select.up")
        ? -1
        : pressed(data, "tui.select.pageUp")
          ? -6
          : pressed(data, "tui.select.pageDown")
            ? 6
            : 1;
      m.offset = Math.max(0, m.offset + delta);
      this.deps.onChange();
      return;
    }
    if (pressed(data, "app.view.cycle") && m.kind === "browse") {
      this.scope = this.scope === "session" ? "defaults" : "session";
      this.notice = undefined;
    } else if (m.kind === "browse" && pressed(data, "app.settings.search")) {
      this.searching = true;
      this.query = "";
      this.index = 0;
    } else if (
      this.searching &&
      m.kind === "browse" &&
      !pressed(data, "tui.select.confirm") &&
      !pressed(data, "tui.select.up") &&
      !pressed(data, "tui.select.down")
    ) {
      if (pressed(data, "tui.editor.deleteCharBackward") || data === "\b")
        this.query = Array.from(this.query).slice(0, -1).join("");
      else this.query += printableInput(data);
      this.index = 0;
    } else {
      const rows = this.rows();
      const step = listStep(data, this.pageSize);
      if (step !== undefined) this.index = stepIndex(this.index, step, rows.length);
      else if (/^[1-9]$/.test(data) && rows.length >= Number(data)) this.index = Number(data) - 1;
      else if (pressed(data, "tui.select.confirm")) rows[this.index]?.run();
    }
    this.deps.onChange();
  }

  private templateDetail(
    value: string,
    fileText?: string,
    strategy = String(this.read(settingDef("compaction") as SettingDef)),
  ): string[] {
    if (strategy === "native")
      return [
        c.subtle("Text summary templates are not used by native compaction."),
        c.muted(
          "The standalone /responses/compact endpoint returns the complete next window; preservation and summary output limits do not trim it.",
        ),
      ];
    const template = Object.hasOwn(SUMMARY_TEMPLATES, value)
      ? SUMMARY_TEMPLATES[value as keyof typeof SUMMARY_TEMPLATES]
      : undefined;
    const lines = (text: string) => text.split("\n").map((line) => c.muted(line));
    const system =
      strategy === "summary"
        ? ["", c.bold(c.text("Summarizer system instruction")), ...lines(CHECKPOINT_PROMPTS.system)]
        : [];
    if (strategy === "summary" && value === "checkpoint")
      return [
        ...system,
        ...(
          [
            ["First checkpoint", CHECKPOINT_PROMPTS.initial],
            ["Update previous checkpoint", CHECKPOINT_PROMPTS.update],
            ["Earlier part of the active turn", CHECKPOINT_PROMPTS.turnPrefix],
          ] as const
        ).flatMap(([title, text]) => ["", c.bold(c.text(title)), ...lines(text)]),
        "",
        c.muted(
          "History and the active-turn prefix are summarized separately, using at most two requests.",
        ),
        c.muted(
          "A custom template replaces each user instruction above, with the same system instruction.",
        ),
      ];
    if (template)
      return [
        ...system,
        "",
        c.bold(c.text("Prompt sent to summarizer")),
        ...lines(template.instructions),
        "",
        c.bold(c.text("Summary format (model instructions)")),
        ...(template.format ? lines(template.format) : [c.muted("No fixed headings.")]),
      ];
    return [
      ...system,
      "",
      c.bold(c.text("Prompt sent to summarizer")),
      c.subtle(`File: ${value}`),
      c.subtle("Current file preview; reapply the setting to load file changes."),
      ...(fileText === undefined
        ? [c.muted("Open Details to read the complete file. Loading does not call the model.")]
        : lines(fileText)),
    ];
  }

  private referenceDetail(reference: (typeof COMPACTION_REFERENCES)[number]): string[] {
    return [
      c.bold(c.text(reference.label)),
      c.notice(reference.summary),
      "",
      ...Object.entries(reference.values).map(([key, value]) => {
        const def = settingDef(key);
        return c.muted(
          `${def ? setupGuide(def).title : key}: ${def ? setupValue(def, value) : String(value)}`,
        );
      }),
      "",
      c.notice(
        this.scope === "defaults"
          ? "Applies to saved defaults only; current session stays unchanged."
          : "Applies while idle, to the next compaction check. No request sent.",
      ),
      c.muted("You can change each part afterwards. Original history stays available."),
      ...this.templateDetail(
        reference.values.compactionPrompt,
        undefined,
        reference.values.compaction,
      ),
      "",
      c.bold(c.text("Reference and differences")),
      ...(reference.source ? [c.subtle(reference.source)] : []),
      ...reference.differences.map((line) => c.muted(line)),
    ];
  }

  private serverDetail(row: Row): string[] {
    return [
      c.bold(c.text(row.title)),
      "",
      c.muted(row.note ?? ""),
      "",
      c.notice("Saved to the original server source, separately from defaults."),
      c.muted(
        "Project changes require review before activation. Extension-owned declarations and startup-flag overrides are read only.",
      ),
      "",
      c.subtle(
        `${K.enter} opens the source-aware MCP editor. Declarations apply from the next request.`,
      ),
    ];
  }

  /** 技能设置的说明:目录放在哪、指令何时进入对话。 */
  private skillPlacement(def: SettingDef): string[] {
    return !def.key.startsWith("prompt.skills.")
      ? []
      : def.key === "prompt.skills.sources"
        ? [
            "Discovery: manual commands and automatic catalogs.",
            "Already loaded instructions stay in history.",
          ]
        : setupRead(this.deps.ctx, settingDef("prompt.skills.mode") as SettingDef, this.scope) !==
            "auto"
          ? [
              "Manual mode: no catalog added; range inactive.",
              "/name sends instructions + request as a user message.",
            ]
          : setupRead(this.deps.ctx, settingDef("prompt.skills.load") as SettingDef, this.scope) ===
              "tool"
            ? [
                "Catalog target: skill tool definition, not system.",
                "Names + descriptions; instructions arrive in its result.",
              ]
            : [
                "Catalog target: system prompt / Skills section.",
                "Names + descriptions + paths; instructions arrive in a read result.",
              ];
  }

  private memberNote(def: SettingDef, name: string): string | undefined {
    return def.key === "prompt.skills.include"
      ? this.skillNote(name)
      : def.key === "prompt.skills.sources"
        ? this.sourceNote(def, name)
        : def.key === "statusWidgets"
          ? STATUS_WIDGETS.find((widget) => widget.id === name)?.note
          : undefined;
  }

  /** 状态栏的实际样子;style 缺省时用现值。 */
  private statusPreview(style: unknown, width: number): string[] {
    const { ctx } = this.deps;
    return [
      c.bold(c.notice("Live preview")),
      ...ctx.status.render(width, {
        style: (style ??
          setupRead(ctx, settingDef("statusStyle") as SettingDef, this.scope)) as StatusStyle,
        widgets: setupRead(ctx, settingDef("statusWidgets") as SettingDef, this.scope) as string[],
      }),
      c.subtle("─".repeat(Math.max(0, Math.min(30, width - 2)))),
    ];
  }

  private settingDetail(def: SettingDef, compact: boolean, previewWidth: number): string[] {
    const { ctx } = this.deps;
    const m = this.mode;
    const browsing = m.kind === "info" ? m.from : m;
    const index = m.kind === "info" ? m.index : this.index;
    const guide = setupGuide(def);
    const current = setupRead(ctx, def, "session");
    const saved = setupRead(ctx, def, "defaults");
    const choice = browsing.kind === "choices" ? browsing.items[index] : undefined;
    const memberName = browsing.kind === "members" ? browsing.names[index] : undefined;
    const member =
      memberName === ""
        ? "All (including new skills)"
        : def.key === "statusWidgets"
          ? (STATUS_WIDGETS.find((widget) => widget.id === memberName)?.name ?? memberName)
          : memberName;
    const memberNote = memberName === undefined ? undefined : this.memberNote(def, memberName);
    const valueText = (value: unknown) => {
      const label = setupValue(def, value);
      const raw = formatSetting(def, value);
      return compact || label === raw ? label : `${label} (${raw})`;
    };
    const state = [
      c.muted(`Current: ${valueText(current)}`),
      c.muted(`Saved default: ${valueText(saved)}`),
    ];
    // 完整说明与紧凑预览使用同一候选;进入详情只保存临时导航位置。
    return [
      ...(choice
        ? [
            c.bold(c.notice("Highlighted choice")),
            c.text(choice.label),
            c.muted(choice.note ?? guide.effect),
          ]
        : member
          ? [c.bold(c.notice("Highlighted item")), c.text(member)]
          : [c.bold(c.text(guide.title))]),
      ...(!choice && !member ? state : []),
      ...this.skillPlacement(def).map((line) => c.notice(line)),
      ...(memberNote ? [c.muted(memberNote)] : []),
      ...(def.key === "statusStyle" || def.key === "statusWidgets"
        ? this.statusPreview(def.key === "statusStyle" ? choice?.value : undefined, previewWidth)
        : []),
      ...(def.key === "compactionPrompt"
        ? this.templateDetail(
            String(choice?.value ?? this.read(def)),
            m.kind === "info" ? m.promptText : undefined,
          )
        : []),
      c.notice(`Applies: ${settingTiming(ctx, def, this.scope)}`),
      ...(choice || member ? [c.subtle("── Current state ──"), ...state] : []),
      ...(!compact
        ? [
            "",
            c.subtle(`Current value: ${sourceOf(ctx, def, current)}`),
            c.subtle(`Key: ${def.key}`),
            "",
            c.bold(c.text("Effect & tradeoff")),
            c.muted(guide.effect),
            "",
            c.muted(`Recommended: ${setupValue(def, def.builtin)}`),
            c.subtle(guide.reason),
            ...(guide.example ? ["", c.bold(c.text("Example")), c.muted(guide.example)] : []),
          ]
        : choice
          ? []
          : ["", c.muted(guide.effect)]),
    ];
  }

  private presetReviewDetail(m: ModeOf<"presetReview">): string[] {
    const { ctx } = this.deps;
    const target = (def: SettingDef) =>
      configuredValue(def, m.values) ??
      (def.key === "model" ? ctx.deps.settings?.defaultModel?.() : undefined);
    const changed = PRESET_SETTINGS.filter(
      (def) => !sameSetting(setupRead(ctx, def, "defaults"), target(def)),
    );
    let additional = m.values;
    for (const def of PRESET_SETTINGS) additional = setSetting(additional, def.key, undefined);
    return [
      c.bold(c.text(`Load ${m.name}`)),
      "",
      c.muted(`${changed.length} registered settings differ from saved defaults.`),
      c.muted(
        "Replaces registered defaults with this preset over the built-in starting values. Other saved configuration is retained. This session stays unchanged.",
      ),
      "",
      ...changed.map((def) => c.muted(`${setupGuide(def).title}: ${setupValue(def, target(def))}`)),
      ...(Object.keys(additional).length
        ? ["", c.muted(`Additional preset configuration: ${JSON.stringify(additional)}`)]
        : []),
      "",
      c.subtle("Restart to use it. Explicit flags and --preset still take priority."),
    ];
  }

  private detail(row: Row | undefined, compact: boolean, previewWidth: number): string[] {
    const m = this.mode;
    const { ctx } = this.deps;
    const browsing = m.kind === "info" ? m.from : m;
    if (browsing.kind === "references") {
      const reference = COMPACTION_REFERENCES[m.kind === "info" ? m.index : this.index];
      return reference ? this.referenceDetail(reference) : [];
    }
    const def = "def" in m ? m.def : row?.def;
    if (row?.target === "mcp-server") return this.serverDetail(row);
    if (def) return this.settingDetail(def, compact, previewWidth);
    if (
      this.section !== undefined &&
      SETUP_SECTIONS[this.section]?.id === "context" &&
      this.index === 0
    )
      return [
        c.bold(c.text("Reference composition")),
        c.muted(`Current: ${this.currentReference()?.label ?? "Custom"}`),
        "",
        c.muted(
          "Choose a reference composition to preview its trigger, preservation and actual summary instructions. Each part remains editable.",
        ),
        c.subtle(
          "Only context settings change. Model, tools and conversation history stay unchanged.",
        ),
      ];
    if (m.kind === "presetReview") return this.presetReviewDetail(m);
    if (m.kind === "presets")
      return [
        c.bold(c.text("Reusable setups")),
        "",
        c.muted("Choose a preset to review its changes before replacing saved defaults."),
        "",
        c.subtle(
          "The current session keeps its model and settings. Presets contain configuration, never API keys.",
        ),
        ...((ctx.deps.settings?.listPresets?.().length ?? 0) === 0
          ? ["", c.muted("No custom presets yet. Save one from the overview.")]
          : []),
      ];
    if (m.kind === "text")
      return [
        c.bold(c.text("Save your setup")),
        "",
        c.muted(
          `Capture ${this.scope === "session" ? "current settings and the current model" : "saved default settings"} as a named preset.`,
        ),
        c.subtle(
          "Use letters, digits, hyphens or underscores. Existing names are not overwritten.",
        ),
        "",
        c.subtle(
          "Saves the registered settings and model name. Provider connections, custom extension code and credentials remain configured separately.",
        ),
      ];
    if (this.section === undefined && this.index < SETUP_SECTIONS.length) {
      const section = SETUP_SECTIONS[this.index];
      return [
        c.bold(c.text(section?.title ?? "Agent setup")),
        "",
        c.muted(section?.description ?? ""),
        "",
        ...(section?.keys ?? []).flatMap((key) => {
          const d = settingDef(key);
          return d ? [c.muted(`${setupGuide(d).title}: ${this.value(d)}`)] : [];
        }),
        "",
        c.subtle(
          `${K.enter} to inspect and change this part. Each setting explains its effect and recommended starting value.`,
        ),
      ];
    }
    return [
      c.bold(c.text(row?.title ?? "Agent setup")),
      "",
      c.muted(
        "Start with the built-in recommendations, then replace the parts that fit your work differently.",
      ),
      "",
      c.subtle(
        `${K.tab} switches between this session and saved defaults. Saving defaults does not change an in-flight task.`,
      ),
      "",
      c.subtle("/ searches every setting. R on a setting previews restoring its recommendation."),
    ];
  }

  /** 标题后面的当前位置。 */
  private trail(): string | undefined {
    const m = this.mode;
    const section = this.section === undefined ? undefined : SETUP_SECTIONS[this.section];
    return this.searching
      ? "Search"
      : m.kind === "references" || (m.kind === "info" && m.from.kind === "references")
        ? "Reference composition"
        : m.kind === "presets" || m.kind === "presetReview"
          ? "Presets"
          : "def" in m && m.def
            ? setupGuide(m.def).title
            : section?.title;
  }

  private hint(actions: Row[]): string {
    const m = this.mode;
    return this.action
      ? `${K.enter} ${this.action.toLowerCase()} · ${K.sides} actions · ${K.move} list · ${K.esc} list`
      : m.kind === "text"
        ? `${K.submit} ${m.purpose === "source" ? "add" : "save"} · ${keyLabel("tui.editor.deleteToLineStart")} clear · ${K.esc} back`
        : m.kind === "info"
          ? `${K.move} scroll · ${K.page} · ${K.esc} back`
          : m.kind === "presetReview"
            ? `${K.move} scroll review · ${K.enter} use defaults · ${K.esc} cancel`
            : m.kind === "choices" || m.kind === "references"
              ? `${K.move} choose · ${K.enter} apply · ${K.sides} actions · ${K.esc} back`
              : m.kind === "members"
                ? `${K.move} move · ${K.enter} ${m.def.type === "map" && m.def.key !== "prompt.skills.sources" ? "cycle" : "toggle"}${m.def.key === "prompt.skills.sources" ? ` · ${keyLabel("app.list.remove")} remove` : ""} · ${K.sides} actions · ${K.esc} back`
                : m.kind === "browse"
                  ? `${K.move} move · ${K.enter} open · ${keyLabel("app.settings.search")} search${actions.length ? ` · ${K.sides} actions` : ""} · ${K.esc} back`
                  : `${K.move} move · ${K.enter} select · ${K.esc} back`;
  }

  render(width: number): string[] {
    const { ctx } = this.deps;
    const height = Math.max(8, ctx.deps.terminal.rows - 2);
    const inner = Math.max(1, width - 2);
    const pad = (line: string) => truncateToWidth(` ${line}`, Math.max(1, width), "", true);
    const wrap = (lines: string[], w: number) =>
      lines.flatMap((line) => (line ? wrapTextWithAnsi(line, Math.max(1, w)) : [""]));
    const rows = this.rows();
    this.index = Math.max(0, Math.min(this.index, Math.max(0, rows.length - 1)));
    const m = this.mode;
    const serverTarget = rows[this.index]?.target === "mcp-server";
    const trail = this.trail();
    const head = [
      pad(
        `${c.bold(c.text("Agent setup"))}${trail ? c.muted(` / ${trail}`) : c.subtle("  /settings")}`,
      ),
      ...wrap(
        [
          serverTarget
            ? c.notice("Original server configuration · /settings mcp")
            : m.kind === "presets" || m.kind === "presetReview"
              ? c.notice("Saved defaults · preview only until you confirm")
              : `${scopeTabs(this.scope).join("   ")}  ${m.kind === "browse" ? c.subtle(`${K.tab} to switch`) : ""}`,
        ],
        inner,
      ).map(pad),
      pad(
        c.subtle(
          serverTarget
            ? "Saved at its source · declarations apply from the next request"
            : this.scope === "session" && m.kind !== "presets" && m.kind !== "presetReview"
              ? `${ctx.model.info.model} · ${ctx.agent.running ? "Running" : "Idle"} · temporary changes`
              : "Future starts only · current session stays unchanged",
        ),
      ),
      pad(c.subtle("─".repeat(inner))),
    ];
    if (this.searching)
      head.push(pad(`${c.muted("Search / ")}${c.text(this.query)}${c.accent("▏")}`));
    if (m.kind === "text") {
      const label = truncateToWidth(
        m.purpose === "save" ? "Preset name: " : m.purpose === "source" ? "Directory: " : "Value: ",
        Math.max(0, inner - 1),
        "",
      );
      const room = Math.max(0, inner - visibleWidth(label) - 1);
      const textWidth = visibleWidth(m.text);
      // 单行输入始终在末尾编辑;按终端列取可见后缀,保留完整值与输入标记。
      const text =
        textWidth > room
          ? room > 0
            ? `…${sliceByColumn(m.text, textWidth - room + 1, room - 1, true)}`
            : ""
          : m.text;
      head.push(pad(`${c.muted(label)}${c.text(text)}${c.accent("▏")}`));
    }
    const actions = this.actions();
    const footer = [
      ...noticeLines(this.notice, inner).map(pad),
      pad(c.subtle("─".repeat(inner))),
      ...(actions.length ? wrap([actionRow(actions, this.action)], inner).map(pad) : []),
      ...wrap([this.busy ? "Applying…" : this.hint(actions)], inner).map((line) =>
        pad(c.subtle(line)),
      ),
    ];
    const room = Math.max(1, height - head.length - footer.length);
    if (m.kind === "info") {
      const info = wrap(this.detail(undefined, false, inner), inner);
      m.offset = Math.max(0, Math.min(m.offset, Math.max(0, info.length - room)));
      return [...head, ...info.slice(m.offset, m.offset + room).map(pad), ...footer];
    }
    const wide = width >= 100 && m.kind !== "text";
    const home =
      m.kind === "browse" && !this.searching && !this.query && this.section === undefined;
    // 首页每组三行(名字、读数、空行);矮终端里放不下全部时每组一行,说明栏只留几行,列表拿大部分高度。
    const tall = home && (wide || room >= rows.length * 3 + 6);
    const compactHome = home && !tall;
    const rowHeight = tall ? 3 : 1;
    const listWidth = wide ? Math.floor(inner * 0.45) : inner;
    const activeDef = "def" in m ? m.def : rows[this.index]?.def;
    const shownDetail = this.detail(rows[this.index], !wide, wide ? inner - listWidth - 3 : inner);
    // 分组页与搜索结果同样以列表为主:说明放不下时去掉空行,至少留五行(名字、现值、缺省、何时生效)。
    const browsing = m.kind === "browse" && !home && !wide;
    const detailWidth = wide ? inner - listWidth - 3 : inner;
    const full = wrap(shownDetail, detailWidth);
    const tight = compactHome || (browsing && full.length > room - 1 - rows.length);
    const details = tight ? wrap(shownDetail.filter(Boolean), detailWidth) : full;
    if (m.kind === "presetReview") {
      const available = wide ? room : Math.max(1, room - 2);
      m.offset = Math.min(m.offset, Math.max(0, details.length - available));
      details.splice(0, m.offset);
    }
    const capacity = wide
      ? room
      : m.kind === "text"
        ? 0
        : compactHome || browsing
          ? Math.max(1, Math.min(rows.length, room - 1 - Math.min(home ? 4 : 5, details.length)))
          : Math.min(
              Math.max(
                1,
                Math.floor(
                  room *
                    (m.kind === "members" && m.def.key === "statusWidgets"
                      ? 0.55
                      : activeDef
                        ? 0.3
                        : 0.55),
                ),
              ),
              Math.max(rows.length * rowHeight, 1),
            );
    // 首页每项占三行;导航仍按设置项移动,视口按实际终端行计算。
    const visible = Math.max(
      1,
      Math.floor((capacity - (rows.length * rowHeight > capacity ? 1 : 0)) / rowHeight),
    );
    // 翻页跟随已显示的项数;只保存当前视口的临时读数。
    this.pageSize = visible;
    const start = Math.max(
      0,
      Math.min(this.index - Math.floor(visible / 2), rows.length - visible),
    );
    const list = rows.slice(start, start + visible).flatMap((row, offset) => {
      const selected = start + offset === this.index && !this.action;
      if (tall) {
        const title = `${selected ? G.cursor : " "} ${row.title}`;
        return [
          truncateToWidth(
            selected ? selectedText(title) : c.muted(title),
            listWidth,
            undefined,
            true,
          ),
          truncateToWidth(c.muted(`  ${row.value ?? ""}`), listWidth, undefined, true),
          "",
        ];
      }
      // 首页每组一行时名字列只取最长的组名,读数多留些宽度。
      const longest = Math.max(...rows.map((r) => visibleWidth(r.title))) + 1;
      const titleWidth = Math.max(
        8,
        Math.min(29, Math.floor(listWidth * 0.58), compactHome ? longest : 29),
      );
      const title = truncateToWidth(row.title, titleWidth, undefined, true);
      const value = row.value ? ` ${row.value}` : "";
      const line = `${selected ? G.cursor : " "} ${title}${value}`;
      return truncateToWidth(
        selected ? selectedText(line) : c.muted(line),
        listWidth,
        undefined,
        true,
      );
    });
    if (rows.length === 0 && m.kind !== "text")
      list.push(c.muted(`No matching settings. ${K.esc} clears the search.`));
    if (rows.length > visible)
      list.push(
        c.subtle(
          `${start + 1}–${Math.min(rows.length, start + visible)} of ${rows.length} · ${K.page}`,
        ),
      );
    const body: string[] = [];
    const clippedDetails = (available: number) => {
      const lines = details.slice(0, available);
      // 截掉的说明以 … 收尾,不停在半句上。
      if (
        (activeDef || home || m.kind === "references") &&
        details.length > available &&
        available > 0
      )
        lines[available - 1] = c.subtle(
          actions.some((a) => a.title === "Details") ? "… [Details] shows full text" : "…",
        );
      return lines;
    };
    if (wide) {
      const shown = clippedDetails(room);
      for (let i = 0; i < room; i++)
        body.push(
          pad(
            `${truncateToWidth(list[i] ?? "", listWidth, "", true)} ${c.subtle("│")} ${shown[i] ?? ""}`,
          ),
        );
    } else {
      const content =
        m.kind === "text"
          ? details
          : [
              ...list,
              c.subtle("─".repeat(inner)),
              ...clippedDetails(Math.max(0, room - list.length - 1)),
            ];
      for (let i = 0; i < room; i++) body.push(pad(content[i] ?? ""));
    }
    return [...head, ...body, ...footer].slice(0, height);
  }
}
