import type { ExtensionCommand } from "./extensions.js";
import { expandSkill, type Skill } from "./prompt.js";
import { expandTemplate, type PromptTemplate } from "./templates.js";

export type Command = {
  name: string;
  description: string;
  /** 有次级选项:无参数时弹选单。 */
  picks?: boolean;
};

export const COMMANDS: Command[] = [
  { name: "help", description: "List the commands, shell input and main keys" },
  { name: "mcp", description: "View MCP connection status, tools and sources" },
  { name: "llama", description: "Load, unload and download llama.cpp router models" },
  {
    name: "resources",
    description: "View prepared resource sources, saved instructions and diagnostics",
  },
  {
    name: "reload",
    description: "Reload resources and local ESM extensions while the session task tree is idle",
  },
  {
    name: "inspect",
    description: "Look inside: requests, events, context, usage, prompt, tools, sessions",
    picks: true,
  },
  {
    name: "set",
    description:
      "Quick switch for this session: compaction, execution, steering, effort, tool prompts",
    picks: true,
  },
  {
    name: "settings",
    description:
      "Every setting, for this session or saved defaults, with recommended values and presets",
    picks: true,
  },
  {
    name: "pipeline",
    description: "The session's pipeline as a diagram: see each stage and swap its parts",
  },
  {
    name: "edit",
    description:
      "Edit the context: pick a message, then view, edit, compare, restore, drop, rewind",
    picks: true,
  },
  { name: "model", description: "Switch model; the list can ask the provider", picks: true },
  {
    name: "login",
    description: "Add a provider key: pick the provider, paste, checked, saved",
    picks: true,
  },
  { name: "tools", description: "Turn tools on or off for this session", picks: true },
  {
    name: "tasks",
    description: "View task progress, results, logs and stop controls",
    picks: true,
  },
  {
    name: "session",
    description:
      "Name a session, browse routes, extract, duplicate, export, resume or change directory",
    picks: true,
  },
  {
    name: "files",
    description: "Restore files changed by write and edit, or undo the last restore",
  },
  { name: "diff", description: "What write and edit changed in files this session, as diffs" },
  {
    name: "review",
    description:
      "An independent reviewer checks the working tree's changes; base REF reviews since a branch, -- PATH limits it to paths",
  },
  {
    name: "btw",
    description: "Ask a side question about the conversation; the answer is not added to it",
  },
  {
    name: "loop",
    description: "Run a prompt every few minutes or hours; /loop lists and stops loops",
  },
  {
    name: "goal",
    description: "Work toward a condition; after each turn a check decides whether to continue",
  },
  { name: "memory", description: "Cross-session memory: show, forget one, clear", picks: true },
  { name: "compact", description: "Compact the context now; words after it are instructions" },
  { name: "copy", description: "Copy the last reply or one of its code blocks", picks: true },
  {
    name: "shell",
    description: "Prepare a shell command; choose whether its output enters context",
  },
  { name: "stop", description: "Interrupt the running turn" },
  { name: "quit", description: "Quit" },
];

export type CommandEntry = Command &
  (
    | { kind: "command" }
    | { kind: "extension"; extension: ExtensionCommand }
    | { kind: "template"; template: PromptTemplate }
    | { kind: "skill"; skill: Skill }
  );

/**
 * 展示与执行共用同一优先级:内置 → 扩展 → 模板 → 技能;这里只投影现有资源,不另存注册状态。
 * 模板与技能是目录里的文本(仓库也能带来),与内置或扩展命令同名时被盖过,/resources 写明被谁盖过,不让会话起不来;
 * 扩展命令与内置或另一个扩展同名是代码层面的冲突,照旧报错。
 */
export function commandCatalogue(resources: {
  templates: readonly PromptTemplate[];
  skills: readonly Skill[];
  commands?: readonly ExtensionCommand[];
}): CommandEntry[] {
  const sources = new Map<string, string>();
  for (const command of COMMANDS) sources.set(command.name, `built-in /${command.name}`);
  for (const command of resources.commands ?? []) {
    const source = `extension ${command.source ?? "(unknown module)"}`;
    if (typeof command.name !== "string" || !command.name || /[\s/\\\p{Cc}]/u.test(command.name))
      throw new Error(
        `Invalid extension command name ${JSON.stringify(command.name)} from ${source}`,
      );
    const previous = sources.get(command.name);
    if (previous)
      throw new Error(`Command /${command.name} from ${source} conflicts with ${previous}`);
    sources.set(command.name, source);
  }
  const entries: CommandEntry[] = [];
  const seen = new Set<string>();
  const add = (entry: CommandEntry) => {
    if (seen.has(entry.name)) return;
    seen.add(entry.name);
    entries.push(entry);
  };
  for (const command of COMMANDS) add({ ...command, kind: "command" });
  for (const extension of resources.commands ?? [])
    add({ name: extension.name, description: extension.description, kind: "extension", extension });
  for (const template of resources.templates)
    add({ name: template.name, description: template.description, kind: "template", template });
  for (const skill of resources.skills)
    add({ name: skill.name, description: skill.description, kind: "skill", skill });
  return entries;
}

export function commandParts(input: string): [string, string] {
  const boundary = input.search(/\s/);
  return boundary < 0 ? [input, ""] : [input.slice(0, boundary), input.slice(boundary).trim()];
}

/** 模板与技能条目展开成正文。 */
export function expandEntry(
  entry: Extract<CommandEntry, { kind: "template" | "skill" }>,
  arg: string,
): string {
  return entry.kind === "template"
    ? expandTemplate(entry.template, arg)
    : expandSkill(entry.skill, arg);
}

/** 无界面入口认模板或技能的斜杠调用;其他输入返回 undefined。优先级与界面相同。 */
export function expandInvocation(
  text: string,
  resources: Parameters<typeof commandCatalogue>[0],
): string | undefined {
  if (!text.startsWith("/")) return undefined;
  const [name, arg] = commandParts(text.slice(1));
  const entry = commandCatalogue(resources).find((candidate) => candidate.name === name);
  return entry?.kind === "template" || entry?.kind === "skill"
    ? expandEntry(entry, arg)
    : undefined;
}

export type Invocation = {
  name: string;
  description: string;
  source: "extension" | "prompt" | "skill";
  path: string | undefined;
};

/** 能经一条输入调用的条目:扩展命令、模板与技能;界面内置命令不在其中。 */
export function invocations(resources: Parameters<typeof commandCatalogue>[0]): Invocation[] {
  const found: Invocation[] = [];
  for (const entry of commandCatalogue(resources)) {
    if (entry.kind === "command") continue;
    const { name, description } = entry;
    if (entry.kind === "extension")
      found.push({ name, description, source: "extension", path: entry.extension.source });
    else if (entry.kind === "template")
      found.push({ name, description, source: "prompt", path: entry.template.path });
    else found.push({ name, description, source: "skill", path: entry.skill.path });
  }
  return found;
}
