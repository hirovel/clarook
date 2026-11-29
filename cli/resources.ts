import type { AgentEvent } from "../src/events.js";
import { type SystemSection, systemAt, systemParts } from "../src/system-prompt.js";
import { type CommandEntry, commandCatalogue } from "./command-catalogue.js";
import type { ExtensionCandidate } from "./extension-discovery.js";
import type { ExtensionCommand } from "./extensions.js";
import type { McpServerStatus } from "./mcp/bridge.js";
import type { Skill } from "./prompt.js";
import type { ResourceDiagnostic } from "./resource-discovery.js";
import type { PromptTemplate } from "./templates.js";
import { plainDisplayText } from "./tui-format.js";

export type PreparedResourceInfo = {
  selection?: { provider: string; model: string; unavailable?: string };
  providers?: readonly import("./provider-registry.js").RegisteredProviderSummary[];
  extensions: readonly ExtensionCandidate[];
  diagnostics: readonly ResourceDiagnostic[];
  mcp: readonly {
    name: string;
    source: string;
    skipped: boolean;
    shadowedSources?: readonly string[];
  }[];
};

const UNKNOWN = "Unknown (not recorded)";

// 用户级指令只来自 ~/.clarook 与同级的 ~/.claude;其余指令文件落在 cwd 链上,算项目级。
const USER_INSTRUCTION_FILE = /[\\/]\.(?:claude|clarook)[\\/][^\\/]+$/;

function commandSource(entry: CommandEntry): string {
  switch (entry.kind) {
    case "command":
      return `built-in /${entry.name}`;
    case "extension":
      return `extension /${entry.name} (${entry.extension.source || UNKNOWN})`;
    case "template":
      return `template ${entry.name} (${entry.template.path})`;
    case "skill":
      return `skill ${entry.name} (${entry.skill.path})`;
  }
}

/**
 * 指令段把用户级与项目级文件合成一段,来源是一串用逗号连接的保存路径。
 * 按路径把用户级那几份单列;没有用户级文件时保持原样。
 */
function instructionEntries(section: SystemSection): { name: string; source: string }[] {
  const source = section.source || UNKNOWN;
  if (section.id !== "instructions" || !section.source) return [{ name: section.name, source }];
  const paths = section.source.split(", ");
  const user = paths.filter((path) => USER_INSTRUCTION_FILE.test(path));
  if (!user.length) return [{ name: section.name, source }];
  const project = paths.filter((path) => !USER_INSTRUCTION_FILE.test(path));
  return [
    { name: "User instructions", source: user.join(", ") },
    ...(project.length ? [{ name: section.name, source: project.join(", ") }] : []),
  ];
}

/** 只投影当次准备结果与保存事实;浏览不能重新发现资源或把目录当作已加载正文。 */
export function resourcesText(input: {
  events: readonly AgentEvent[];
  skills: readonly Skill[];
  templates: readonly PromptTemplate[];
  commands?: readonly ExtensionCommand[];
  prepared?: PreparedResourceInfo;
  statuses?: readonly McpServerStatus[];
}): string {
  const catalogue = new Map(commandCatalogue(input).map((entry) => [entry.name, entry]));
  const slash = (name: string, kind: "skill" | "template") => {
    const winner = catalogue.get(name);
    return winner?.kind === kind
      ? `/${name} available`
      : `/${name} hidden by ${winner ? commandSource(winner) : UNKNOWN}`;
  };
  const lines = [
    "Available resources",
    `Runtime: ${input.prepared ? "Prepared" : "Not prepared"}`,
    "Availability does not mean resource bodies are included in the model input.",
    "",
    "Skills",
  ];
  for (const skill of input.skills)
    lines.push(
      `- ${skill.name}`,
      `  Source: ${skill.path || UNKNOWN}`,
      ...(skill.registeredBy ? [`  Registered by: ${skill.registeredBy}`] : []),
      `  Slash: ${slash(skill.name, "skill")}`,
      "  Available to read by path; body is not automatically loaded.",
    );
  if (!input.skills.length) lines.push("None recorded.");

  lines.push("", "Prompt templates");
  for (const template of input.templates)
    lines.push(
      `- ${template.name}`,
      `  Source: ${template.path || UNKNOWN}`,
      ...(template.registeredBy ? [`  Registered by: ${template.registeredBy}`] : []),
      ...(template.format === "claude-code" ? ["  Format: Claude Code command"] : []),
      `  Slash: ${slash(template.name, "template")}`,
      ...(template.unsupported?.length
        ? [`  Not supported, kept as text: ${template.unsupported.join(", ")}`]
        : []),
    );
  if (!input.templates.length) lines.push("None recorded.");

  lines.push("", "Extensions");
  for (const extension of input.prepared?.extensions ?? [])
    lines.push(`- ${extension.path || UNKNOWN}`, `  Selection: ${extension.source}`);
  if (!input.prepared?.extensions.length) lines.push("None recorded.");
  for (const command of input.commands ?? [])
    lines.push(`- /${command.name}`, `  Source: ${command.source || UNKNOWN}`);

  lines.push("", "Providers");
  const selection = input.prepared?.selection;
  if (selection) {
    const listed = input.prepared?.providers?.some(
      (p) => p.name === selection.provider && p.models.includes(selection.model),
    );
    lines.push(
      `Selected: ${selection.provider}/${selection.model}${listed ? "" : " (retained; not in catalogue)"}`,
    );
    if (selection.unavailable) lines.push(`Availability: ${selection.unavailable}`);
  }
  for (const provider of input.prepared?.providers ?? [])
    lines.push(
      `- ${provider.name}`,
      `  Source: ${provider.source}`,
      `  Protocol: ${provider.protocol}`,
      `  Models: ${provider.models.join(", ") || "None"}`,
      ...(provider.virtualModels?.length
        ? [`  Virtual models: ${provider.virtualModels.join(", ")}`]
        : []),
    );
  if (!input.prepared?.providers?.length) lines.push("None recorded.");

  lines.push("", "MCP servers");
  const servers = new Map(input.prepared?.mcp.map((server) => [server.name, server]));
  const statuses = new Map(input.statuses?.map((status) => [status.name, status]));
  const names = new Set([...servers.keys(), ...statuses.keys()]);
  // 只列白名单字段;连接错误及原始配置可能含服务器返回文本或敏感值。
  for (const name of names) {
    const server = servers.get(name);
    const status = statuses.get(name);
    const phase = status?.phase;
    const connection = phase
      ? phase === "starting"
        ? "Connecting"
        : phase[0]?.toUpperCase() + phase.slice(1)
      : UNKNOWN;
    lines.push(
      `- ${name}`,
      `  Source: ${server?.source || status?.source || UNKNOWN}`,
      ...(server?.shadowedSources?.map((source) => `  Shadowed registration: ${source}`) ?? []),
      `  Preparation: ${server ? (server.skipped ? "Skipped" : "Selected") : UNKNOWN}`,
      `  Connection: ${connection}`,
    );
  }
  if (!names.size) lines.push("None recorded.");

  lines.push("", "Discovery diagnostics");
  for (const diagnostic of input.prepared?.diagnostics ?? []) {
    const collision = diagnostic.collision;
    if (collision)
      lines.push(
        `- ${diagnostic.kind}: duplicate ${collision.name}`,
        `  Selected: ${collision.winnerPath}`,
        ...(collision.winnerSource ? [`  Selected registration: ${collision.winnerSource}`] : []),
        `  Skipped: ${collision.loserPath}`,
        ...(collision.loserSource ? [`  Skipped registration: ${collision.loserSource}`] : []),
      );
    else
      lines.push(
        `- ${diagnostic.kind}: ${diagnostic.message}`,
        `  Source: ${diagnostic.path || UNKNOWN}`,
      );
  }
  if (!input.prepared?.diagnostics.length) lines.push("None recorded.");

  lines.push(
    "",
    "Saved system instructions",
    "Current route and context edits; sources are saved labels, not freshly read files.",
  );
  const sections = systemParts(systemAt(input.events));
  for (const section of sections)
    for (const entry of instructionEntries(section))
      lines.push(
        `- ${entry.name}`,
        `  Source: ${entry.source}`,
        `  Input: ${!section.enabled ? "Excluded" : section.text ? "Included" : "Empty"}`,
      );
  if (!sections.length) lines.push("None recorded.");
  return plainDisplayText(lines.join("\n"));
}
