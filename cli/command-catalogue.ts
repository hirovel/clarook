import type { ExtensionCommand } from "./extensions.js";
import { expandSkill, type Skill } from "./prompt.js";
import { expandTemplate, type PromptTemplate } from "./templates.js";
import { plainDisplayText } from "./tui-format.js";
import { visibleFormatChars } from "./ui/index.js";

export type Command = {
  name: string;
  description: string;
  /** 只看不改:历史审阅等只读会话里照常可用。没有标记的内置命令、扩展、模板与技能在只读会话里被拒。 */
  readOnly?: true;
};

/**
 * 书写次序就是显示次序:斜杠菜单、命令面板与 /help 都照这里排,不按字母。
 * 每天用的在前,偶尔用的居中,接入与维护用的(mcp、resources、reload、llama)在最后。
 * help 不放第一行:开场那一行已经写着 /help,第一行是空着按回车会执行的那一条,留给最常用的。
 */
const BUILTIN_COMMANDS = [
  {
    name: "settings",
    description:
      "Every setting, for this session or saved defaults, with recommended values and presets",
  },
  { name: "model", description: "Switch model; the list can ask the provider" },
  {
    name: "inspect",
    description: "Look inside: requests, events, context, usage, prompt, tools, sessions",
    readOnly: true,
  },
  {
    name: "diff",
    description: "What changed in files: this session, one turn, the working tree or the branch",
  },
  {
    name: "files",
    description: "Restore files changed by write and edit, or undo the last restore",
  },
  {
    name: "pipeline",
    description: "The session's pipeline as a diagram: see each stage and swap its parts",
  },
  {
    name: "session",
    description:
      "Name a session, browse routes, extract, duplicate, export, resume or change directory",
    readOnly: true,
  },
  { name: "compact", description: "Compact the context now; words after it are instructions" },
  {
    name: "review",
    description:
      "An independent reviewer checks the working tree's changes; base REF reviews since a branch, -- PATH limits it to paths",
  },
  {
    name: "tasks",
    description: "View task progress, results and logs; stop tasks and background processes",
    readOnly: true,
  },
  {
    name: "goal",
    description: "Work toward a condition; after each turn a check decides whether to continue",
  },
  {
    name: "loop",
    description: "Run a prompt every few minutes or hours; /loop lists and stops loops",
  },
  {
    name: "btw",
    description: "Ask a side question about the conversation; the answer is not added to it",
  },
  {
    name: "edit",
    description:
      "Edit the context: pick a message, then view, edit, compare, restore, drop, rewind",
  },
  {
    name: "set",
    description:
      "Quick switch for this session: compaction, execution, steering, effort, tool prompts",
  },
  { name: "tools", description: "Turn tools on or off for this session" },
  { name: "copy", description: "Copy the last reply or one of its code blocks", readOnly: true },
  {
    name: "shell",
    description: "Prepare a shell command; choose whether its output enters context",
  },
  { name: "memory", description: "Cross-session memory: show, forget one, clear" },
  {
    name: "login",
    description: "Add a provider key: pick the provider, paste, checked, saved",
    readOnly: true,
  },
  {
    name: "trust",
    description: "Review this folder's project resources, then trust it without restarting",
  },
  { name: "help", description: "List the commands, shell input and main keys", readOnly: true },
  { name: "stop", description: "Interrupt the running turn", readOnly: true },
  { name: "quit", description: "Quit", readOnly: true },
  { name: "mcp", description: "View MCP connection status, tools and sources" },
  {
    name: "resources",
    description: "View prepared resource sources, saved instructions and diagnostics",
    readOnly: true,
  },
  {
    name: "reload",
    description: "Reload resources and local ESM extensions while the session task tree is idle",
  },
  { name: "llama", description: "Load, unload and download llama.cpp router models" },
] as const satisfies readonly Command[];

/** 内置命令的名字;分发处按它做穷尽检查,表里加了命令而分发漏了分支时编译报错。 */
export type CommandName = (typeof BUILTIN_COMMANDS)[number]["name"];

/** 对外的命令表按普通字符串名字给出:读者拿它与任意文字比较。 */
export const COMMANDS: readonly Command[] = BUILTIN_COMMANDS;

export type CommandEntry = Command &
  (
    | { kind: "command"; name: CommandName }
    | { kind: "extension"; extension: ExtensionCommand }
    | { kind: "template"; template: PromptTemplate }
    | { kind: "skill"; skill: Skill }
  );

/** 说明来自扩展、模板与技能文件,目录没受信时也会读:换行并成空格,控制字符与隐藏字符不原样进界面。 */
const shownDescription = (text: string): string =>
  visibleFormatChars(plainDisplayText(text).replace(/\s+/g, " ").trim());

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
  for (const command of BUILTIN_COMMANDS) add({ ...command, kind: "command" });
  for (const extension of resources.commands ?? [])
    add({
      name: extension.name,
      description: shownDescription(extension.description),
      kind: "extension",
      extension,
    });
  for (const template of resources.templates)
    add({
      name: template.name,
      description: shownDescription(template.description),
      kind: "template",
      template,
    });
  for (const skill of resources.skills)
    add({
      name: skill.name,
      description: shownDescription(skill.description),
      kind: "skill",
      skill,
    });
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

/** 认出模板或技能的斜杠调用;其他输入返回 undefined。优先级与界面相同。 */
export function invocationOf(text: string, resources: Parameters<typeof commandCatalogue>[0]) {
  if (!text.startsWith("/")) return undefined;
  const [name, arg] = commandParts(text.slice(1));
  const entry = commandCatalogue(resources).find((candidate) => candidate.name === name);
  return entry?.kind === "template" || entry?.kind === "skill" ? { entry, arg } : undefined;
}

/** 无界面入口展开模板或技能的斜杠调用。 */
export function expandInvocation(
  text: string,
  resources: Parameters<typeof commandCatalogue>[0],
): string | undefined {
  const call = invocationOf(text, resources);
  return call && expandEntry(call.entry, call.arg);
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
