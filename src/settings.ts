// 开关登记表:每个可选项一行,键名、分组、类型、可选值、一句说明、内置缺省、生效范围。
// 配置模板的 defaults、/settings 屏、Ctrl+P 的条目都从这一张表生成;命令行解析仍是手写的,
// 由测试逐项核对它认得表里的每个键(tests/settings.test.ts)。加一个开关就是加一行,屏上不会漏。
// target 区分 defaults 路径与 MCP 原服务器字段;动态目标只登记元数据,不保存第二份值。

import { DEFAULT_CODEMODE_SETTINGS } from "./codemode.js";
import { DEFAULT_COMPACTION_SETTINGS, SUMMARY_TEMPLATES } from "./compaction-presets.js";
import type { ExtensionOptions, Preset } from "./config.js";
import { DEFAULT_STATUS_WIDGETS, STATUS_STYLES, STATUS_WIDGETS } from "./status-bar.js";

export type SettingGroup =
  | "model"
  | "instructions"
  | "skills"
  | "tools"
  | "context"
  | "execution"
  | "display"
  | "recording";

/** path 与 paths 指向这台机器上的文件,路径可含空白与逗号;见 isPathSetting。 */
export type SettingType = "bool" | "enum" | "number" | "text" | "list" | "map" | "path" | "paths";

export type SettingValue = { label: string; note?: string };

const MCP_EXPOSURES = ["direct", "deferred", "codemode", "hidden"] as const;
export type McpExposure = (typeof MCP_EXPOSURES)[number];
export const MCP_EXPOSURE_LABELS: Record<McpExposure, string> = {
  direct: "Direct",
  deferred: "Deferred",
  codemode: "Code mode",
  hidden: "Hidden",
};
export type McpSettingValues = {
  exposure: McpExposure;
  toolExposure: Record<string, McpExposure>;
};
export type McpSettingField = keyof McpSettingValues;

/** 设置、CLI 与服务器声明共用值校验;不把动态目标写进 defaults。 */
export function parseMcpSetting<F extends McpSettingField>(
  field: F,
  value: unknown,
): McpSettingValues[F] {
  const exposure = (candidate: unknown): candidate is McpExposure =>
    typeof candidate === "string" && MCP_EXPOSURES.includes(candidate as McpExposure);
  const expected = `Expected ${MCP_EXPOSURES.join(", ")}.`;
  if (field === "exposure") {
    if (!exposure(value))
      throw new Error(`Unsupported MCP exposure: ${String(value)}. ${expected}`);
  } else {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error(
        "MCP toolExposure must be an object of tool names or patterns and exposure values.",
      );
    for (const [name, mode] of Object.entries(value)) {
      if (!name.trim()) throw new Error("MCP toolExposure needs nonempty tool names or patterns.");
      if (!exposure(mode))
        throw new Error(`Unsupported MCP toolExposure for ${name}: ${String(mode)}. ${expected}`);
    }
  }
  return value as McpSettingValues[F];
}

export type SettingDef = {
  key: string;
  group: SettingGroup;
  type: SettingType;
  /** enum 的可选值;number 的常用值;map 每一项的可选值。 */
  values?: readonly SettingValue[];
  /** list 的可选项(固定的);不给就由界面提供(如工具名)。 */
  items?: readonly string[];
  /** 一句话:这个开关管什么。 */
  note: string;
  /** 内置缺省;undefined = 没有缺省(不写就是不设)。 */
  builtin: unknown;
  /** now = 改完当场生效;next start = 下次启动才生效。 */
  scope: "now" | "next start";
  /** 只认命令行、预设与用户配置;项目的 .clarook/settings.json 里写了也不读。 */
  userOnly?: true;
} & (
  | { target: "preset" }
  /** MCP 动态目标的原服务器字段,名称不拆成配置路径。 */
  | { target: "mcp-server"; field: McpSettingField }
);

/** 设置页与命令搜索共用分组;每项的归属只在 SETTINGS 登记。
 * 分组按日常使用频率排列;组内同样先放常用项,扩展作者与调优用的项排在组尾。 */
export const SETTING_GROUPS: readonly {
  id: SettingGroup;
  title: string;
  description: string;
  action?: { label: string; command: string };
}[] = [
  {
    id: "model",
    title: "Model",
    description: "The model that reasons and chooses actions.",
    action: { label: "Manage provider login", command: "/login" },
  },
  {
    id: "execution",
    title: "Execution & control",
    description: "How tool calls run, when you can steer, and what a project may load.",
  },
  {
    id: "instructions",
    title: "Instructions & memory",
    description: "What the model is told before the conversation.",
    action: { label: "Inspect current context", command: "/inspect context" },
  },
  {
    id: "skills",
    title: "Skills",
    description: "Discovery, invocation and loading for future session preparation.",
    action: { label: "Inspect prepared skill sizes", command: "/inspect skills" },
  },
  {
    id: "tools",
    title: "Tools & delegation",
    description: "What the model can do, and how each tool is described.",
    action: { label: "Inspect tool definitions", command: "/inspect tools" },
  },
  {
    id: "context",
    title: "Context management",
    description: "When history is shortened and what is preserved.",
    action: { label: "Open context workbench", command: "/inspect context" },
  },
  {
    id: "display",
    title: "Display & notifications",
    description: "How work appears on screen. These choices do not change model context.",
  },
  {
    id: "recording",
    title: "Drafts & input saving",
    description: "Save unsent work locally. API and tool recording is separate and stays enabled.",
    action: { label: "Open request inspector", command: "/inspect requests" },
  },
];

const onOff: readonly SettingValue[] = [{ label: "on" }, { label: "off" }];

export const DEFAULT_SKILL_SOURCES: Record<string, "on" | "off"> = {
  "user-clarook": "on",
  "user-agents": "on",
  "user-claude": "on",
  "project-clarook": "on",
  "project-agents": "on",
  "project-claude": "on",
};

export function parseSkillSources(value: unknown): Record<string, "on" | "off"> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Skill sources must be an object of directory: on/off pairs.");
  for (const [name, enabled] of Object.entries(value))
    if (!name.trim() || (enabled !== "on" && enabled !== "off"))
      throw new Error("Each skill source needs a nonempty name or path and on/off value.");
  return value as Record<string, "on" | "off">;
}

/** 只有"挑一个"有意义的函数槽能选件;链式与观察钩子全部执行,不在此列。 */
export const PART_SLOTS = [
  "approve",
  "termination",
  "steering",
  "execution",
  "assemble",
  "beforeToolCall",
  "afterToolCall",
] as const;
export type PartSlot = (typeof PART_SLOTS)[number];

/** parts 的值:槽名 → builtin 或扩展件名。配置、命令行与设置界面共用这一处校验。 */
export function parseParts(value: unknown): Partial<Record<PartSlot, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("parts must be an object of slot names and part names.");
  for (const [slot, name] of Object.entries(value)) {
    if (!(PART_SLOTS as readonly string[]).includes(slot))
      throw new Error(`parts: ${slot} is not a selectable slot; choose ${PART_SLOTS.join(", ")}.`);
    if (typeof name !== "string" || !name.trim())
      throw new Error(`parts.${slot} needs builtin or an extension part name.`);
  }
  return value as Partial<Record<PartSlot, string>>;
}

export function parseExtensionOptions(value: unknown): ExtensionOptions {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Extension options must be an object of module paths and flag values.");
  for (const [source, flags] of Object.entries(value)) {
    if (!source.trim() || !flags || typeof flags !== "object" || Array.isArray(flags))
      throw new Error(`Extension options for ${source || "(empty source)"} must be an object.`);
    for (const [name, option] of Object.entries(flags))
      if (!name.trim() || (typeof option !== "boolean" && typeof option !== "string"))
        throw new Error(`Extension option ${source}: ${name} must be boolean or string.`);
  }
  return value as ExtensionOptions;
}

export const SETTINGS: readonly SettingDef[] = [
  // ---------- model ----------
  {
    target: "preset",
    key: "model",
    group: "model",
    type: "text",
    note: "provider/model to use; unset follows the configured default model",
    builtin: undefined,
    scope: "now",
  },
  {
    target: "preset",
    key: "effort",
    group: "model",
    type: "enum",
    values: [
      { label: "off" },
      { label: "low" },
      { label: "medium" },
      { label: "high" },
      { label: "xhigh" },
      { label: "max" },
    ],
    note: "reasoning effort at start · the model may support fewer levels",
    builtin: undefined,
    scope: "now",
  },
  {
    target: "preset",
    key: "modelCycle",
    group: "model",
    type: "list",
    note: "models the cycle keys rotate through: provider/model, a bare name, or * and ? wildcards; an optional :LEVEL sets the effort for that model",
    builtin: [],
    scope: "now",
  },
  // ---------- instructions ----------
  {
    target: "preset",
    key: "prompt.sections",
    group: "instructions",
    type: "list",
    items: ["role", "env", "instructions", "memory", "skills", "append"],
    note: "system prompt sections, in order · Alt+E on the system row flips one for this session",
    builtin: ["role", "env", "instructions", "memory", "skills", "append"],
    scope: "next start",
  },
  {
    target: "preset",
    key: "prompt.instructionsAs",
    group: "instructions",
    type: "enum",
    values: [
      { label: "system", note: "project instructions and memory in the system prompt" },
      { label: "user", note: "in the first user message" },
    ],
    note: "where project instructions go",
    builtin: "system",
    scope: "next start",
  },
  {
    target: "preset",
    key: "systemPromptFile",
    group: "instructions",
    type: "path",
    note: "file that replaces the built-in role and rules · AGENTS.md and skills stay · overrides SYSTEM.md",
    builtin: undefined,
    scope: "next start",
  },
  {
    target: "preset",
    key: "appendSystemPromptFile",
    group: "instructions",
    type: "path",
    note: "file appended to the system prompt · overrides APPEND_SYSTEM.md",
    builtin: undefined,
    scope: "next start",
  },
  {
    target: "preset",
    key: "prompt.memory",
    group: "instructions",
    type: "bool",
    values: onOff,
    note: "cross-session memory: the memory section of AGENTS.md and the remember tool",
    builtin: false,
    scope: "next start",
  },
  {
    target: "preset",
    key: "prompt.claudeInstructions",
    group: "instructions",
    type: "bool",
    values: onOff,
    note: "also read ~/.claude/CLAUDE.md as user instructions",
    builtin: true,
    scope: "next start",
  },
  {
    target: "preset",
    key: "prompt.claudeCommands",
    group: "skills",
    type: "bool",
    values: onOff,
    note: "Claude Code commands in ~/.claude/commands and the project's .claude/commands as templates",
    builtin: true,
    scope: "next start",
  },
  // ---------- skills ----------
  {
    target: "preset",
    key: "prompt.skills.sources",
    group: "skills",
    type: "map",
    values: onOff,
    note: "skill discovery directories; enable, add or remove sources",
    builtin: DEFAULT_SKILL_SOURCES,
    scope: "next start",
  },
  {
    target: "preset",
    key: "prompt.skills.mode",
    group: "skills",
    type: "enum",
    values: [
      { label: "manual", note: "invoke /name yourself; no skill catalog in requests" },
      { label: "auto", note: "the model can choose from the offered catalog; adds context" },
    ],
    note: "who chooses when to load a skill",
    builtin: "auto",
    scope: "next start",
  },
  {
    target: "preset",
    key: "prompt.skills.include",
    group: "skills",
    type: "list",
    note: "automatic skill range: all includes future discoveries; a list fixes the names",
    builtin: "all",
    scope: "next start",
  },
  {
    target: "preset",
    key: "prompt.skills.load",
    group: "skills",
    type: "enum",
    values: [
      { label: "read", note: "catalog in system prompt; instructions arrive in a read result" },
      {
        label: "tool",
        note: "catalog in skill tool definition; instructions arrive in its result",
      },
    ],
    note: "how the model loads a skill it picked",
    builtin: "read",
    scope: "next start",
  },
  // ---------- tools ----------
  {
    target: "preset",
    key: "tools.disable",
    group: "tools",
    type: "list",
    note: "built-in tools not offered · /tools flips them for a session",
    builtin: undefined,
    scope: "now",
  },
  {
    target: "preset",
    key: "afterEdit",
    group: "tools",
    type: "text",
    note: "command run after each write or edit, such as a type check or linter; {file} is the changed file. A failing exit code appends the start of its output to the tool result; a passing one changes nothing",
    builtin: undefined,
    scope: "next start",
  },
  {
    target: "preset",
    key: "shellOutput",
    group: "tools",
    type: "number",
    values: [{ label: "8" }, { label: "16" }, { label: "50" }, { label: "100" }],
    note: "KiB kept from the end of bash, powershell and ! command output, 1 to 256 · the full output stays in a file",
    builtin: 50,
    scope: "next start",
  },
  {
    target: "preset",
    key: "toolPrompts",
    group: "tools",
    type: "enum",
    values: [
      { label: "brief", note: "core sentence only" },
      { label: "explain", note: "core and guidance" },
      { label: "rules", note: "core, guidance and ALWAYS / NEVER rules" },
    ],
    note: "how much of each tool description the model sees",
    builtin: "explain",
    scope: "now",
  },
  {
    target: "preset",
    key: "plan",
    group: "tools",
    type: "bool",
    values: onOff,
    note: "the plan tool is offered · costs about 150 tok per request",
    builtin: false,
    scope: "now",
  },
  {
    target: "preset",
    key: "searchTools",
    group: "tools",
    type: "bool",
    values: onOff,
    note: "the grep and glob tools are offered · off, the model searches with bash",
    builtin: false,
    scope: "next start",
  },
  {
    target: "preset",
    key: "powershell",
    group: "tools",
    type: "bool",
    values: onOff,
    note: "the powershell tool is offered · native Windows only",
    builtin: false,
    scope: "next start",
  },
  {
    target: "preset",
    key: "fileHistory",
    group: "tools",
    type: "bool",
    values: onOff,
    note: "save each file before write or edit changes it, or a shell command in a trusted git repository, so /files can restore it · the model sees nothing",
    builtin: true,
    scope: "now",
  },
  {
    target: "preset",
    key: "subagent",
    group: "tools",
    type: "bool",
    values: onOff,
    note: "the task tool is offered (sub-agents)",
    builtin: false,
    scope: "next start",
  },
  {
    target: "preset",
    key: "subagents.completion",
    group: "tools",
    type: "enum",
    values: [
      { label: "continue", note: "automatically process background reports when naturally idle" },
      { label: "notify", note: "show completed work; wait for your next action before replying" },
    ],
    note: "what happens when background work finishes; never overrides a stop or step limit",
    builtin: "continue",
    scope: "now",
  },
  {
    target: "preset",
    key: "subagents.maxConcurrent",
    group: "tools",
    type: "number",
    values: [{ label: "4" }, { label: "8" }, { label: "20" }],
    note: "active child runs across this session tree, including preparation and cleanup; full means refused",
    builtin: 20,
    scope: "now",
  },
  {
    target: "preset",
    key: "subagents.maxSteps",
    group: "tools",
    type: "number",
    values: [
      {
        label: "inherit",
        note: "use the parent's step limit; unlimited when the parent is unlimited",
      },
      { label: "20" },
      { label: "50" },
      { label: "100" },
    ],
    note: "steps per child run; types may override; existing children keep their first limit",
    builtin: null,
    scope: "next start",
  },
  {
    target: "preset",
    key: "subagents.depth",
    group: "tools",
    type: "number",
    values: [
      { label: "1", note: "main can delegate; children cannot delegate" },
      { label: "2", note: "children can delegate; grandchildren cannot" },
      { label: "3", note: "one more generation; potentially more model work" },
    ],
    note: "delegation generations from the main agent; existing children keep their original depth",
    builtin: 1,
    scope: "next start",
  },
  {
    target: "preset",
    key: "mcpReconnect",
    group: "tools",
    type: "list",
    builtin: [],
    scope: "now",
    note: "MCP servers to reconnect when switching sessions; other healthy connections are reused.",
  },
  {
    target: "mcp-server",
    field: "exposure",
    key: "mcp.servers.*.exposure",
    group: "tools",
    type: "enum",
    values: MCP_EXPOSURES.map((label) => ({
      label,
      note: {
        direct: "declare allowed tools in model requests",
        deferred: "discover and load tools with tool_search",
        codemode: "call tools from isolated JavaScript with code",
        hidden: "exclude tools from model requests and discovery",
      }[label],
    })),
    note: "server tool exposure; per-tool rules override this mode",
    builtin: "codemode",
    scope: "now",
  },
  {
    target: "mcp-server",
    field: "toolExposure",
    key: "mcp.servers.*.toolExposure",
    group: "tools",
    type: "map",
    values: MCP_EXPOSURES.map((label) => ({ label })),
    note: "raw tool names: exact match first, then the first matching * pattern in object order",
    builtin: {},
    scope: "now",
  },
  // 代码模式、错误策略:只在用到代码模式或写扩展时才需要,排在日常工具开关之后。
  ...(
    [
      [
        "availability",
        "enum",
        "enable code execution automatically for code-mode tools, always, or never",
        ["auto", "on", "off"],
      ],
      [
        "mode",
        "enum",
        "offer code alongside direct tools, or use code as their only entry",
        ["on", "only"],
      ],
      [
        "store",
        "enum",
        "save successful script JSON on the current branch, or keep it within one script",
        ["branch", "ephemeral"],
      ],
      ["memoryLimitMiB", "number", "QuickJS heap limit per worker in MiB"],
      ["timeoutMs", "number", "default script deadline in milliseconds; 0 allows unlimited time"],
      ["maxWorkers", "number", "maximum simultaneous code workers shared by this process"],
      ["queueTimeoutMs", "number", "maximum wait for a worker in milliseconds"],
      ["maxOutputTokens", "number", "default budget for explicit script output"],
      ["inlineBudget", "number", "estimated token budget for inline tool declarations"],
    ] as const
  ).map(([field, type, note, values]) => ({
    target: "preset" as const,
    key: `codemode.${field}`,
    group: "tools" as const,
    type,
    ...(values && { values: values.map((label) => ({ label })) }),
    note,
    builtin: DEFAULT_CODEMODE_SETTINGS[field],
    scope: "next start" as const,
  })),
  {
    target: "preset",
    key: "inputErrorPolicy",
    group: "tools",
    type: "enum",
    values: [
      { label: "stop", note: "keep the draft when an input handler fails" },
      { label: "continue", note: "report the error and run the remaining input handlers" },
    ],
    note: "extension input handler failures · cancellation always stops",
    builtin: "stop",
    scope: "now",
  },
  {
    target: "preset",
    key: "lifecycleErrorPolicy",
    group: "tools",
    type: "enum",
    values: [
      { label: "continue", note: "report an error and run the remaining operation checks" },
      { label: "stop", note: "keep the current session when an operation check fails" },
    ],
    note: "explicit session operation check failures · veto and cancellation always stop",
    builtin: "continue",
    scope: "now",
  },
  // ---------- context ----------
  {
    target: "preset",
    key: "compaction",
    group: "context",
    type: "text",
    values: [
      {
        label: "summary",
        note: "Structured checkpoints; only the first 2,000 characters per old tool result enter the summary. Recent retained exchanges stay complete.",
      },
      {
        label: "llm",
        note: "Summarize older history with a model call; keep recent history verbatim.",
      },
      {
        label: "clear",
        note: "Remove old tool output from context; keep the original history. No model call.",
      },
      {
        label: "pipeline",
        note: "Clear old tool output first; summarize if the context is still above the target.",
      },
      {
        label: "native",
        note: "Use standalone Responses /responses/compact; preserve its complete window. No automatic fallback.",
      },
    ],
    note: "compaction strategy at start",
    builtin: DEFAULT_COMPACTION_SETTINGS.compaction,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionTrigger",
    group: "context",
    type: "enum",
    values: [
      { label: "threshold", note: "automatically past the threshold" },
      { label: "manual", note: "only on /compact; overflow still compacts once" },
      { label: "remind", note: "never automatically; the status line says when you are past it" },
    ],
    note: "when compaction runs",
    builtin: "threshold",
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionTiming",
    group: "context",
    type: "enum",
    values: [
      { label: "before-and-after-turn", note: "before requests and after natural turn completion" },
      { label: "before-request", note: "before requests only" },
    ],
    note: "when automatic threshold checks run; manual and remind keep their existing behavior",
    builtin: DEFAULT_COMPACTION_SETTINGS.compactionTiming,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionRatio",
    group: "context",
    type: "number",
    values: [
      { label: "0", note: "off; use the context reserve" },
      { label: "0.8", note: "suggested when enabled; start by 80% of the window" },
      { label: "0.6", note: "earlier summaries; more frequent and potentially lossy" },
      { label: "0.9", note: "keep more original context before summarizing" },
    ],
    note: "optional early compaction at a fraction of the model window; 0 disables it",
    builtin: 0,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionReserve",
    group: "context",
    type: "number",
    values: [{ label: "8000" }, { label: "16384" }, { label: "32000" }, { label: "64000" }],
    note: "compact when the context is this many tokens from the window",
    builtin: DEFAULT_COMPACTION_SETTINGS.compactionReserve,
    scope: "now",
  },
  {
    target: "preset",
    key: "preservation",
    group: "context",
    type: "text",
    values: [
      { label: "auto", note: "20k tokens, capped at one quarter of the window" },
      { label: "tokens 20000" },
      { label: "tokens 50000" },
      { label: "ratio 0.3" },
      { label: "ratio 0.5" },
    ],
    note: "how much recent context compaction keeps verbatim",
    builtin: DEFAULT_COMPACTION_SETTINGS.preservation,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionPrompt",
    group: "context",
    type: "text",
    values: Object.entries(SUMMARY_TEMPLATES).map(([label, template]) => ({
      label,
      note: template.label,
    })),
    note: "summary instructions and expected format; built-in name or Markdown file",
    builtin: DEFAULT_COMPACTION_SETTINGS.compactionPrompt,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionMaxTokens",
    group: "context",
    type: "number",
    values: [
      { label: "0", note: "inherit provider output setting" },
      { label: "4096" },
      { label: "13107" },
      { label: "20000" },
    ],
    note: "output token limit for summary requests only; 0 inherits provider settings",
    builtin: DEFAULT_COMPACTION_SETTINGS.compactionMaxTokens,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionAppendCallPaths",
    group: "context",
    type: "bool",
    values: onOff,
    note: "append original file-call paths to Model summary and Pipeline; not execution success",
    builtin: DEFAULT_COMPACTION_SETTINGS.compactionAppendCallPaths,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionLogPointer",
    group: "context",
    type: "bool",
    values: onOff,
    note: "end text summaries with the session log path and covered lines so the model can search them",
    builtin: DEFAULT_COMPACTION_SETTINGS.compactionLogPointer,
    scope: "now",
  },
  {
    target: "preset",
    key: "compactionAcceptance",
    group: "context",
    type: "enum",
    values: [
      { label: "complete", note: "apply a complete nonempty summary; size may increase" },
      { label: "smaller", note: "apply only when the projected context becomes smaller" },
      { label: "reduced", note: "require more than 10% summary reduction and a smaller context" },
    ],
    note: "when a completed summary replaces older context",
    builtin: DEFAULT_COMPACTION_SETTINGS.compactionAcceptance,
    scope: "now",
  },
  {
    target: "preset",
    key: "planReminder",
    group: "context",
    type: "number",
    values: [
      { label: "0", note: "off; recovery after compaction is separate" },
      { label: "4" },
      { label: "8" },
      { label: "16" },
    ],
    note: "restate the plan after this many steps without an update · 0 never",
    builtin: 0,
    scope: "now",
  },
  // ---------- execution ----------
  {
    target: "preset",
    key: "execution",
    group: "execution",
    type: "enum",
    values: [
      { label: "sequential", note: "one tool call at a time" },
      { label: "parallel", note: "adjacent read-only calls together" },
    ],
    note: "how a batch of tool calls runs",
    builtin: "sequential",
    scope: "now",
  },
  {
    target: "preset",
    key: "steering",
    group: "execution",
    type: "enum",
    values: [
      { label: "step", note: "a queued message goes in at the next step" },
      { label: "turn", note: "after the model stops calling tools" },
    ],
    note: "when a queued message reaches the model",
    builtin: "step",
    scope: "now",
  },
  {
    target: "preset",
    key: "steeringMode",
    group: "execution",
    type: "enum",
    values: [
      { label: "one-at-a-time", note: "one steering message per eligible boundary" },
      { label: "all", note: "all eligible steering messages together" },
    ],
    note: "how many steering messages reach each eligible boundary",
    builtin: "one-at-a-time",
    scope: "now",
  },
  {
    target: "preset",
    key: "followUpMode",
    group: "execution",
    type: "enum",
    values: [
      { label: "one-at-a-time", note: "one follow-up after the current response" },
      { label: "all", note: "all eligible follow-ups together" },
    ],
    note: "how many follow-ups reach each eligible turn boundary",
    builtin: "one-at-a-time",
    scope: "now",
  },
  {
    target: "preset",
    key: "autoRetry",
    group: "execution",
    type: "bool",
    values: onOff,
    note: "retry a turn's request after a transient provider error",
    builtin: true,
    scope: "now",
  },
  {
    target: "preset",
    key: "maxSteps",
    group: "execution",
    type: "number",
    values: [{ label: "20" }, { label: "50" }, { label: "100" }],
    note: "model steps per main turn; none is unlimited; a low limit can stop unfinished work",
    builtin: undefined,
    scope: "next start",
  },
  {
    target: "preset",
    key: "maxCost",
    group: "execution",
    type: "number",
    values: [{ label: "0.5" }, { label: "2" }, { label: "10" }],
    note: "US dollars of estimated session cost; none is unlimited; checked after each step",
    builtin: undefined,
    scope: "next start",
  },
  {
    target: "preset",
    key: "review",
    group: "execution",
    type: "enum",
    values: [
      { label: "off", note: "no review" },
      {
        label: "changes",
        note: "a fresh reviewer checks the request and this turn's file changes by running them",
      },
    ],
    note: "an independent review when a turn that wrote or edited files ends; costs extra requests",
    builtin: "off",
    scope: "now",
  },
  {
    target: "preset",
    key: "reviewModel",
    group: "execution",
    type: "text",
    note: "provider/model for the reviewer; not set uses the session's current model",
    builtin: undefined,
    scope: "now",
  },
  {
    target: "preset",
    key: "facts.repeats",
    group: "execution",
    type: "bool",
    values: onOff,
    note: "a tool result notes an earlier failure with the same arguments",
    builtin: true,
    scope: "now",
  },
  {
    target: "preset",
    key: "facts.slow",
    group: "execution",
    type: "bool",
    values: onOff,
    note: "a tool result notes a call far slower than this session's median",
    builtin: true,
    scope: "now",
  },
  {
    target: "preset",
    key: "facts.date",
    group: "execution",
    type: "bool",
    values: onOff,
    note: "a date change is appended as one line before the next request",
    builtin: true,
    scope: "now",
  },
  {
    target: "preset",
    key: "cacheWarming",
    group: "execution",
    type: "enum",
    values: [
      { label: "off", note: "never send cache refresh requests" },
      {
        label: "streaming",
        note: "refresh while a run is active, for example during a long tool call",
      },
      { label: "idle", note: "also refresh between your messages, for up to 30 minutes" },
    ],
    note: "keep the provider prompt cache alive with paid one-token requests when that is expected to save money; needs promptCache lifetimes on the model",
    builtin: "off",
    scope: "now",
  },
  {
    target: "preset",
    key: "cacheRetention",
    group: "execution",
    type: "enum",
    values: [
      { label: "short", note: "the provider's default lifetime, a few minutes" },
      {
        label: "long",
        note: "ask for extended retention: one hour on Anthropic, 24 hours on OpenAI",
      },
    ],
    note: "how long the provider keeps prompt cache entries; long cache writes can cost more",
    builtin: "short",
    scope: "next start",
  },
  {
    target: "preset",
    key: "parts",
    group: "execution",
    type: "map",
    items: PART_SLOTS,
    note: "which implementation fills a slot: builtin or an extension part name; unset follows the last loaded extension",
    builtin: {},
    scope: "now",
    userOnly: true,
  },
  // 项目许可、扩展来源与参数:排在执行方式之后。
  {
    target: "preset",
    key: "projectTrust",
    group: "execution",
    type: "enum",
    values: [
      { label: "ask", note: "ask in the interface; skip without one" },
      { label: "always", note: "load project resources without asking" },
      { label: "never", note: "skip project resources without asking" },
    ],
    note: "project extensions, packages, prompts, settings, themes and .mcp.json servers when the folder is not remembered",
    builtin: "ask",
    scope: "next start",
    userOnly: true,
  },
  {
    target: "preset",
    key: "extensions",
    group: "execution",
    type: "paths",
    note: "extension modules to load at start, in order; relative paths start at the session folder",
    builtin: undefined,
    scope: "next start",
  },
  {
    target: "preset",
    key: "extensionDiscovery",
    group: "execution",
    type: "enum",
    values: [
      { label: "all", note: "personal and trusted project extensions" },
      { label: "user", note: "personal extensions only" },
      { label: "off", note: "explicitly selected extensions only" },
    ],
    note: "automatic extension sources for future session preparation",
    builtin: "all",
    scope: "next start",
  },
  {
    target: "preset",
    key: "extensionOptions",
    group: "execution",
    type: "map",
    note: "extension flag defaults by module path; command-line flags override these values",
    builtin: {},
    scope: "next start",
  },
  // ---------- display ----------
  {
    target: "preset",
    key: "screen",
    group: "display",
    type: "enum",
    values: [
      { label: "alt", note: "fixed header and status line, own scrolling, mouse, search" },
      { label: "main", note: "keeps the terminal scrollback" },
    ],
    note: "which screen the UI draws on",
    builtin: "alt",
    scope: "next start",
  },
  {
    target: "preset",
    key: "externalEditor",
    group: "display",
    type: "text",
    note: "editor command for Ctrl+G; empty uses VISUAL, EDITOR, then the platform default",
    builtin: "",
    scope: "now",
  },
  {
    target: "preset",
    key: "doubleEscape",
    group: "display",
    type: "enum",
    values: [
      { label: "tree", note: "opens the session tree" },
      { label: "none", note: "does nothing" },
    ],
    note: "what pressing Esc twice does while idle with an empty input",
    builtin: "tree",
    scope: "now",
  },
  {
    target: "preset",
    key: "theme",
    group: "display",
    type: "text",
    values: [
      { label: "eagle", note: "golden eagle: feather gold with sky blue notices" },
      { label: "raven", note: "raven: feather purple with a blue-green sheen for notices" },
      { label: "system", note: "your terminal's own 16 colors; no colors of Clarook's own" },
    ],
    note: "accent colors; follows a dark or light terminal, also when it switches while running. A custom name loads ~/.clarook/themes/NAME.json",
    builtin: "eagle",
    scope: "next start",
  },
  {
    target: "preset",
    key: "inlineImages",
    group: "display",
    type: "enum",
    values: [
      { label: "auto", note: "show images when the terminal reports a supported protocol" },
      { label: "kitty", note: "force the Kitty graphics protocol" },
      { label: "iterm2", note: "force the iTerm2 inline image protocol" },
      { label: "off", note: "text summary only" },
    ],
    note: "images from tool results and your messages, drawn in the transcript",
    builtin: "auto",
    scope: "next start",
  },
  {
    target: "preset",
    key: "animation",
    group: "display",
    type: "enum",
    values: [
      { label: "smooth", note: "continuous breathing mark and a sweep over the working label" },
      { label: "steady", note: "one step every half second, no sweep" },
      { label: "off", note: "no motion; elapsed time still updates" },
    ],
    note: "motion while Clarook is working",
    builtin: "smooth",
    scope: "next start",
  },
  {
    target: "preset",
    key: "redraw",
    group: "display",
    type: "enum",
    values: [
      { label: "cells", note: "write only the character cells that changed" },
      { label: "rows", note: "rewrite every changed line in full" },
    ],
    note: "how screen updates are written to the terminal",
    builtin: "cells",
    scope: "next start",
  },
  {
    target: "preset",
    key: "mermaid",
    group: "display",
    type: "enum",
    values: [
      { label: "streaming", note: "draw diagrams while the reply arrives" },
      { label: "final", note: "draw once the reply is complete" },
      { label: "off", note: "leave the code block as written" },
    ],
    note: "Mermaid code blocks in replies, drawn as character diagrams",
    builtin: "streaming",
    scope: "next start",
  },
  {
    target: "preset",
    key: "imageWidthCells",
    group: "display",
    type: "number",
    values: [{ label: "40" }, { label: "60" }, { label: "80" }, { label: "120" }],
    note: "widest an inline image may be, in terminal columns",
    builtin: 60,
    scope: "next start",
  },
  {
    target: "preset",
    key: "statusStyle",
    group: "display",
    type: "enum",
    values: STATUS_STYLES.map(({ label, note }) => ({ label, note })),
    note: "status-bar layout; preview each choice before applying",
    builtin: "rail",
    scope: "now",
  },
  {
    target: "preset",
    key: "statusWidgets",
    group: "display",
    type: "list",
    items: STATUS_WIDGETS.map(({ id }) => id),
    note: "status-bar readings; errors and recording failures always remain visible",
    builtin: DEFAULT_STATUS_WIDGETS,
    scope: "now",
  },
  {
    target: "preset",
    key: "fold",
    group: "display",
    type: "bool",
    values: onOff,
    note: "tool results start folded · Ctrl+O toggles",
    builtin: true,
    scope: "now",
  },
  {
    target: "preset",
    key: "foldLines",
    group: "display",
    type: "number",
    values: [{ label: "3" }, { label: "5" }, { label: "10" }, { label: "20" }],
    note: "lines a folded result keeps",
    builtin: 5,
    scope: "now",
  },
  {
    target: "preset",
    key: "foldSteps",
    group: "display",
    type: "number",
    values: [
      { label: "0", note: "never fold; every step stays open" },
      { label: "1", note: "only the newest step open" },
      { label: "3", note: "the newest three open" },
      { label: "10", note: "the newest ten open" },
    ],
    note: "newest steps stay open, older ones fold to one line; the last answer of a turn stays open · 0 never",
    builtin: 3,
    scope: "now",
  },
  {
    target: "preset",
    key: "results",
    group: "display",
    type: "map",
    values: [
      { label: "count", note: "only the line count" },
      { label: "head", note: "the first foldLines lines" },
      { label: "tail", note: "the last foldLines lines" },
      { label: "all", note: "everything" },
    ],
    note: "what a tool result shows by default, per tool",
    builtin: {
      read: "count",
      edit: "count",
      write: "count",
      glob: "count",
      grep: "count",
      bash: "tail",
    },
    scope: "now",
  },
  {
    target: "preset",
    key: "showCostEstimate",
    group: "display",
    type: "bool",
    values: onOff,
    note: "cost details in /inspect usage and one-shot JSON summaries; the status bar has its own cost reading",
    builtin: false,
    scope: "now",
  },
  {
    target: "preset",
    key: "notify",
    group: "display",
    type: "enum",
    values: [
      {
        label: "unfocused",
        note: "only while the terminal is not focused; after 30 s when it never reports focus",
      },
      { label: "always" },
      { label: "off" },
    ],
    note: "desktop notification when a turn ends",
    builtin: "unfocused",
    scope: "now",
  },
  {
    target: "preset",
    key: "checkUpdates",
    group: "display",
    type: "bool",
    values: onOff,
    note: "check for a newer release at startup; network request only, no automatic installation",
    builtin: true,
    scope: "next start",
  },
  {
    target: "preset",
    key: "offline",
    group: "display",
    type: "bool",
    values: onOff,
    note: "no automatic network activity: skips the release check and the daily model catalog refresh",
    builtin: false,
    scope: "next start",
  },
  // ---------- recording ----------
  {
    target: "preset",
    key: "saveInputs",
    group: "recording",
    type: "bool",
    values: onOff,
    builtin: true,
    scope: "now",
    note: "save drafts and pending inputs locally; restored inputs wait for you",
  },
  {
    target: "preset",
    key: "sessionSync",
    group: "recording",
    type: "enum",
    values: [
      {
        label: "full",
        note: "sync at every point: a sent request, a tool call before it runs and its result before the next request survive a power loss",
      },
      {
        label: "turn",
        note: "sync in the background when a turn ends and once a second in between; a power loss can lose about the last second",
      },
      { label: "off", note: "never sync; the operating system writes when it chooses" },
    ],
    note: "when the session file is forced to disk; a killed or crashed process loses nothing at any level, the levels differ only after a power loss or system crash",
    builtin: "turn",
    scope: "now",
    // 落盘的强度是这台机器和用户的事:项目文件不能替用户改弱,/settings 里选的档换会话后也不被项目层盖掉。
    userOnly: true,
  },
];

/** 两类目标仍来自同一张登记表;defaults 与会话方案只读 preset 目标。 */
export const PRESET_SETTINGS = SETTINGS.filter((def) => def.target === "preset");
export const MCP_SERVER_SETTINGS = SETTINGS.filter((def) => def.target === "mcp-server");

export function settingDef(key: string): SettingDef | undefined {
  return SETTINGS.find((s) => s.key === key);
}

/**
 * 指向文件的设置。方案不带它们,载入方案也不清掉它们:方案是一组做法,这些是这台机器上的文件。
 * 会话记录里没有这一项就是没设,不拿现在的缺省去补。
 */
export const isPathSetting = (def: SettingDef): boolean =>
  def.type === "path" || def.type === "paths";

/** 按路径读一个预设里的值;没写返回 undefined。 */
export function getSetting(preset: Preset | undefined, key: string): unknown {
  let cur: unknown = preset;
  for (const part of key.split(".")) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** 按路径写一个值,返回新对象(不改原对象);value 为 undefined 就删掉那一项,空对象也一并删。 */
export function setSetting(preset: Preset | undefined, key: string, value: unknown): Preset {
  const parts = key.split(".");
  const write = (obj: Record<string, unknown> | undefined, i: number): Record<string, unknown> => {
    const out = { ...obj };
    const part = parts[i] as string;
    if (i === parts.length - 1) {
      if (value === undefined) delete out[part];
      else out[part] = value;
      return out;
    }
    const child = write(out[part] as Record<string, unknown> | undefined, i + 1);
    if (Object.keys(child).length === 0) delete out[part];
    else out[part] = child;
    return out;
  };
  return write(preset as Record<string, unknown> | undefined, 0) as Preset;
}

/** 内置缺省组成的预设:/settings 的 recommended 方案用它;配置模板不写它,没写的键照样落到这些值。 */
export function defaultPreset(): Preset {
  let out: Preset = {};
  for (const s of PRESET_SETTINGS)
    if (s.builtin !== undefined) out = setSetting(out, s.key, s.builtin);
  return out;
}

/** 步数和代数是离散计数;配置入口不接受 0、小数或非有限值。 */
export function positiveIntegerSetting(key: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new Error(`${key} takes a positive whole number`);
  return value;
}

/** 外部策略按路径认:含斜杠或模块扩展名。 */
export function isCompactionModulePath(name: string): boolean {
  return /[\\/]|\.(m?js|ts)$/.test(name);
}

/** 只验证名称语法,不能为检查模块路径提前执行用户脚本。 */
export function validateCompactionName(name: string): void {
  const names = settingDef("compaction")?.values?.map((v) => v.label) ?? [];
  if (names.includes(name) || isCompactionModulePath(name)) return;
  throw new Error(
    `unknown compaction strategy "${name}"; choices: ${names.join(" ")}, or a module path`,
  );
}

/** 打字形态 → 值。抛错的话信息就是给人看的那一句。 */
export function parseSetting(def: SettingDef, text: string): unknown {
  const t = text.trim();
  if (def.target === "mcp-server" && def.field)
    return parseMcpSetting(def.field, def.type === "map" ? JSON.parse(t) : t);
  switch (def.type) {
    case "bool":
      if (/^(on|true|yes|1)$/i.test(t)) return true;
      if (/^(off|false|no|0)$/i.test(t)) return false;
      throw new Error(`${def.key} takes on or off`);
    case "number": {
      const n = Number(t);
      if (def.key.startsWith("codemode.")) {
        const positive = def.key === "codemode.memoryLimitMiB" || def.key === "codemode.maxWorkers";
        if (!t || !Number.isSafeInteger(n) || n < (positive ? 1 : 0))
          throw new Error(
            `${def.key} takes a ${positive ? "positive" : "nonnegative"} whole number`,
          );
        if (
          (def.key === "codemode.timeoutMs" || def.key === "codemode.queueTimeoutMs") &&
          n > 2_147_483_647
        )
          throw new Error(`${def.key} cannot exceed 2147483647 milliseconds`);
        return n;
      }
      if (def.key === "subagents.maxSteps" && t === "inherit") return null;
      if (def.key === "maxSteps" && /^(none|unset|-)$/i.test(t)) return undefined;
      if (def.key === "maxCost") {
        if (/^(none|unset|-)$/i.test(t)) return undefined;
        if (!t || !Number.isFinite(n) || n <= 0)
          throw new Error("maxCost takes US dollars above 0, or none");
        return n;
      }
      if (
        ["maxSteps", "subagents.maxSteps", "subagents.depth", "subagents.maxConcurrent"].includes(
          def.key,
        )
      )
        return positiveIntegerSetting(def.key, n);
      // 上限也是命令运行时内存里留的窗口,所以封顶。
      if (def.key === "shellOutput") {
        if (!Number.isInteger(n) || n < 1 || n > 256)
          throw new Error("shellOutput takes a whole number of KiB from 1 to 256");
        return n;
      }
      if (def.key === "compactionRatio") {
        if (!t || !Number.isFinite(n) || n < 0 || n >= 1)
          throw new Error("compactionRatio takes 0 (off) or a fraction between 0 and 1");
        return n;
      }
      if (/^(none|unset|-)$/i.test(t)) return undefined;
      if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n))
        throw new Error(`${def.key} takes a whole number`);
      return n;
    }
    case "enum": {
      const ok = def.values?.some((v) => v.label === t);
      if (!ok)
        throw new Error(`${def.key} takes ${def.values?.map((v) => v.label).join(" · ") ?? ""}`);
      return t;
    }
    case "text":
    case "path":
      if (/^(none|unset|-)$/i.test(t)) return undefined;
      if (def.key === "compaction") validateCompactionName(t);
      return t;
    case "paths": {
      if (/^(none|unset|-)$/i.test(t)) return undefined;
      const paths: unknown = t.startsWith("[") ? JSON.parse(t) : [t];
      if (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !p.trim()))
        throw new Error(`${def.key} takes one path or a JSON list of paths`);
      return paths;
    }
    case "list": {
      if (def.key === "prompt.skills.include") {
        if (t === "all") return "all";
        if (t === "[]" || t === "none") return [];
      }
      if (["statusWidgets", "modelCycle"].includes(def.key) && (t === "[]" || t === "none"))
        return [];
      if (/^(none|unset|-)$/i.test(t)) return undefined;
      const items = t.split(/[\s,]+/).filter(Boolean);
      if (def.items) {
        const bad = items.find((i) => !def.items?.includes(i));
        if (bad) throw new Error(`${def.key}: ${bad} is not one of ${def.items.join(" ")}`);
      }
      return items;
    }
    case "map": {
      if (def.key === "extensionOptions")
        return parseExtensionOptions(/^(none|unset|-)$/i.test(t) ? {} : JSON.parse(t));
      if (def.key === "prompt.skills.sources") return parseSkillSources(JSON.parse(t));
      // "read count bash tail" 或 "read=count"
      if (/^(none|unset|-)$/i.test(t)) return def.key === "parts" ? {} : undefined;
      const parts = t.split(/[\s,=]+/).filter(Boolean);
      if (parts.length % 2 !== 0) throw new Error(`${def.key} takes pairs: name value name value`);
      const out: Record<string, string> = {};
      for (let i = 0; i < parts.length; i += 2) {
        const v = parts[i + 1] as string;
        if (def.values && !def.values.some((x) => x.label === v))
          throw new Error(
            `${def.key}: ${v} is not one of ${def.values.map((x) => x.label).join(" · ")}`,
          );
        out[parts[i] as string] = v;
      }
      return def.key === "parts" ? parseParts(out) : out;
    }
  }
}

/** 值 → parseSetting 读得回来的打字形态,编辑框的初值。 */
export function settingText(def: SettingDef, value: unknown): string {
  if (value == null) return "";
  if (!Array.isArray(value)) return String(value);
  return def.type === "paths" ? JSON.stringify(value) : value.join(" ");
}

/** 值 → 屏上的一小段。 */
export function formatSetting(def: SettingDef, value: unknown): string {
  if (def.key === "extensionOptions" || (def.target === "mcp-server" && def.type === "map"))
    return JSON.stringify(value ?? {});
  if (def.key === "subagents.maxSteps" && (value === undefined || value === null)) return "inherit";
  if (value === undefined || value === null) return def.type === "bool" ? "off" : "none";
  switch (def.type) {
    case "bool":
      return value ? "on" : "off";
    case "paths":
    case "list":
      if (value === "all" && def.key === "prompt.skills.include") return "all";
      return Array.isArray(value) && value.length > 0 ? value.join(" · ") : "none";
    case "map": {
      const entries = Object.entries(value as Record<string, string>);
      if (entries.length === 0) return "none";
      const head = entries.slice(0, 2).map(([k, v]) => `${k} ${v}`);
      return entries.length > 2
        ? `${head.join(" · ")} · ${entries.length - 2} more`
        : head.join(" · ");
    }
    default:
      return String(value);
  }
}

export type SettingLayers = {
  /** 配置 defaults。 */
  defaults?: Preset | undefined;
  /** --preset 指的预设与它的名字。 */
  preset?: Preset | undefined;
  presetName?: string | undefined;
  /** 已受信项目的 .clarook/settings.json。 */
  project?: Preset | undefined;
};

/**
 * 这个值是谁定的。解析顺序是 命令行 > 预设 > defaults > 内置,所以从高往低找第一个与生效值相等的层;
 * 都不等就是命令行给的。
 */
export function settingSource(def: SettingDef, effective: unknown, layers: SettingLayers): string {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  const fromPreset = getSetting(layers.preset, def.key);
  if (fromPreset !== undefined && same(fromPreset, effective))
    return `preset ${layers.presetName ?? ""}`.trim();
  const fromProject = getSetting(layers.project, def.key);
  if (fromProject !== undefined && same(fromProject, effective)) return "project settings";
  const fromConfig = getSetting(layers.defaults, def.key);
  if (fromConfig !== undefined && same(fromConfig, effective)) return "config";
  if (same(def.builtin, effective)) return "built-in";
  // 映射类设置在层间按项合并:整表与哪一层都不等时逐项找定它的最高一层;
  // extensionOptions 对同一扩展再按字段合并,整项对不上时逐字段找。有一项哪层都不沾仍算命令行。
  if (def.type === "map" && effective && typeof effective === "object") {
    const sources = [
      [`preset ${layers.presetName ?? ""}`.trim(), fromPreset],
      ["project settings", fromProject],
      ["config", fromConfig],
    ] as const;
    const at = (layer: unknown, path: string[]) =>
      path.reduce<unknown>(
        (value, key) =>
          value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined,
        layer,
      );
    const used = new Set<string>();
    const attribute = (path: string[], value: unknown): boolean => {
      const owner = sources.find(([, layer]) => {
        const item = at(layer, path);
        return item !== undefined && same(item, value);
      });
      if (owner) used.add(owner[0]);
      else if (
        path.length === 1 &&
        def.key === "extensionOptions" &&
        value &&
        typeof value === "object"
      )
        return Object.entries(value).every(([field, v]) => attribute([...path, field], v));
      return owner !== undefined;
    };
    if (Object.entries(effective).every(([key, value]) => attribute([key], value)) && used.size)
      return sources
        .map(([label]) => label)
        .filter((label) => used.has(label))
        .join(" + ");
  }
  return "flag";
}
