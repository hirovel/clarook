// 声明了但本会话从没调用或载入的定义:工具(内置、扩展、MCP)与系统提示词里的技能目录行。
// 纯投影:只读主会话事件数组,不进请求、不加状态。每次请求按当时真正发出的目录计数,
// 所以 tool_search 之后才载入的定义只算携带它的那些请求。子会话不在这份日志里,不计入。
import { isAbsolute, resolve } from "node:path";
import { estimateTokens, toolDefinitionTokens } from "../src/context.js";
import type { Price } from "../src/cost.js";
import { type AgentEvent, isConversationRequest, type Usage } from "../src/events.js";
import type { ToolDef } from "../src/provider.js";
import { systemAt, systemParts } from "../src/system-prompt.js";
import { matchingToolDefinitions } from "../src/tool-definitions.js";

export type DefinitionKind = "built-in" | "extension" | "mcp" | "skill";

export type UnusedDefinition = {
  name: string;
  kind: DefinitionKind;
  /** 携带它的请求数。 */
  requests: number;
  /** 各请求里这份定义的估算 token 之和(约 4 字符 1 token)。 */
  tokens: number;
  /** 按每次请求报告的缓存读取比例拆开;没有用量的请求记 unreported。 */
  cached: number;
  fresh: number;
  unreported: number;
  /** 有用量的请求都查得到价格时才有:cached 按缓存读取价,fresh 按输入价。 */
  cost?: number;
  /** 去掉它的设置:/settings 的键与值。 */
  setting: string;
};

export type UnusedReport = {
  rows: UnusedDefinition[];
  /** 至少随一次请求发出过的不同定义数。 */
  declared: number;
  /** 计入的请求数(正常步、溢出重发与旁问)。 */
  requests: number;
  /** 其中没有用量的请求数。 */
  unreportedRequests: number;
  /** 找不到当时目录证据、没有计入的请求数。 */
  unknownCatalog: number;
};

/** 有专门开关的内置工具;其余内置与扩展工具用 tools.disable。 */
const BUILT_IN_SETTINGS: Readonly<Record<string, string>> = {
  plan: "plan off",
  grep: "searchTools off",
  glob: "searchTools off",
  powershell: "powershell off",
  task: "subagent off",
  remember: "prompt.memory off",
  skill: "prompt.skills.mode manual",
  codemode: "codemode.availability off",
};
const BUILT_IN = new Set([
  ...Object.keys(BUILT_IN_SETTINGS),
  "read",
  "write",
  "edit",
  "bash",
  "fetch",
  "tool_search",
]);

type ToolInfo = { name: string; namespace?: { name: string } };

function classify(
  name: string,
  tools: readonly ToolInfo[],
): { kind: DefinitionKind; setting: string } {
  const tool = tools.find((t) => t.name === name);
  const server = tool?.namespace?.name;
  if (server !== undefined) {
    // MCP 工具名是 mcp__服务器__原名;原名能还原时写进规则,否则只给键。
    const prefix = `mcp__${server}__`;
    const raw = name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
    return {
      kind: "mcp",
      setting: raw
        ? `mcp.servers.${server}.toolExposure {"${raw}": "hidden"} (or "deferred" to load it by tool search)`
        : `mcp.servers.${server}.toolExposure (or exposure deferred)`,
    };
  }
  if (BUILT_IN.has(name))
    return { kind: "built-in", setting: BUILT_IN_SETTINGS[name] ?? `tools.disable [${name}]` };
  return { kind: "extension", setting: `tools.disable [${name}]` };
}

/** 系统提示词 # Skills 节的目录行:`- 名字: 描述  路径`。描述里可能也有双空格,路径取最后一个双空格之后。 */
function skillLines(
  prompt: ReturnType<typeof systemAt>,
): { name: string; path: string; tokens: number }[] {
  const section = systemParts(prompt).find(
    (part) => part.enabled && part.id === "skills" && part.text.startsWith("# Skills\n"),
  );
  if (!section) return [];
  return section.text.split("\n").flatMap((line) => {
    const match = /^- ([^:]+): .* {2}(\S.*)$/.exec(line);
    return match
      ? [{ name: match[1] as string, path: match[2] as string, tokens: estimateTokens(line) }]
      : [];
  });
}

/**
 * 技能被载入的证据:read 读了它的 SKILL.md、skill 工具点了它的名字,或用户 /名 展开了它。
 * read 的路径像 read 工具那样按当时的会话目录解析成绝对路径;还不知道目录时相对路径不算证据。
 */
function usedSkills(events: readonly AgentEvent[]): { reads: Set<string>; names: Set<string> } {
  const reads = new Set<string>();
  const names = new Set<string>();
  let cwd: string | undefined;
  const call = (name: string, args: unknown) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (name === "read" && typeof a.path === "string") {
      if (isAbsolute(a.path)) reads.add(resolve(a.path));
      else if (cwd !== undefined) reads.add(resolve(cwd, a.path));
    }
    if (name === "skill" && typeof a.name === "string") names.add(a.name);
  };
  for (const e of events) {
    if (e.type === "session/directory") cwd = e.cwd;
    else if (e.type === "assistant/message") for (const tc of e.toolCalls) call(tc.name, tc.args);
    else if (e.type === "tool/call") call(e.call.name, e.call.args);
    else if (e.type === "user/message" || e.type === "custom/message") {
      const match = /^Skill "([^"]+)" \(/.exec(e.text);
      if (match) names.add(match[1] as string);
    }
  }
  return { reads, names };
}

/**
 * 声明集合减去调用集合。每一行的 token = 各请求里该定义的估算之和;
 * 缓存与新读按该请求自己报告的 cacheReadTokens / inputTokens 比例拆开。
 */
export function unusedDefinitions(
  events: readonly AgentEvent[],
  opts: { priceFor?: (model: string) => Price | undefined; tools?: readonly ToolInfo[] } = {},
): UnusedReport {
  const usage = new Map<number, Usage | undefined>();
  const called = new Set<string>();
  let systemEdited = false;
  for (const e of events) {
    if (e.type === "request/usage") usage.set(e.request, e.usage);
    else if (e.type === "assistant/message") for (const tc of e.toolCalls) called.add(tc.name);
    else if (e.type === "tool/call") called.add(e.call.name);
    else if (e.type === "context/edit" && e.field === "system") systemEdited = true;
  }
  const skillsUsed = usedSkills(events);
  // 顺着日志走,最近一次目录快照就是这次请求的;逐请求倒查会随请求数平方增长。
  let catalog: readonly ToolDef[] | undefined;
  // 同一份声明随每次请求重复出现,正文只量一次。
  const sizes = new Map<ToolDef, number>();
  const sizeOf = (def: ToolDef): number => {
    let size = sizes.get(def);
    if (size === undefined) {
      size = toolDefinitionTokens([def]);
      sizes.set(def, size);
    }
    return size;
  };
  const rows = new Map<string, UnusedDefinition & { priced: boolean }>();
  const skillPaths = new Map<string, string>();
  const declared = new Set<string>();
  let requests = 0;
  let unreportedRequests = 0;
  let unknownCatalog = 0;
  // 系统提示词只在 context/edit 改它时变化;没改过就只投影一次。
  const fixedSkills = systemEdited ? undefined : skillLines(systemAt(events));
  for (let index = 0; index < events.length; index++) {
    const request = events[index];
    if (request?.type === "tools/snapshot") catalog = request.tools;
    if (request?.type !== "request") continue;
    if (!isConversationRequest(request) && request.reason !== "side") continue;
    const definitions = matchingToolDefinitions(request, catalog);
    if (definitions === undefined) {
      unknownCatalog++;
      continue;
    }
    requests++;
    const u = usage.has(index) ? usage.get(index) : undefined;
    if (!u) unreportedRequests++;
    const share =
      u && u.inputTokens > 0
        ? Math.min(1, Math.max(0, (u.cacheReadTokens ?? 0) / u.inputTokens))
        : 0;
    const price = u
      ? opts.priceFor?.(request.provider ? `${request.provider}/${request.model}` : request.model)
      : undefined;
    const add = (
      key: string,
      name: string,
      tokens: number,
      kind: () => { kind: DefinitionKind; setting: string },
    ) => {
      declared.add(key);
      let row = rows.get(key);
      if (!row) {
        row = {
          name,
          ...kind(),
          requests: 0,
          tokens: 0,
          cached: 0,
          fresh: 0,
          unreported: 0,
          priced: true,
        };
        rows.set(key, row);
      }
      row.requests++;
      row.tokens += tokens;
      if (!u) {
        row.unreported += tokens;
        return;
      }
      const cached = tokens * share;
      row.cached += cached;
      row.fresh += tokens - cached;
      if (!price) row.priced = false;
      else
        row.cost =
          (row.cost ?? 0) +
          (cached * (price.cacheRead ?? price.input) + (tokens - cached) * price.input) / 1e6;
    };
    for (const def of definitions)
      add(`tool:${def.name}`, def.name, sizeOf(def), () => classify(def.name, opts.tools ?? []));
    for (const skill of fixedSkills ?? skillLines(systemAt(events, index))) {
      skillPaths.set(skill.name, skill.path);
      add(`skill:${skill.name}`, skill.name, skill.tokens, () => ({
        kind: "skill",
        setting: "prompt.skills.include (list the skills to keep)",
      }));
    }
  }
  const unused = [...rows.entries()]
    .filter(([key, row]) =>
      key.startsWith("skill:")
        ? !skillsUsed.names.has(row.name) &&
          !skillsUsed.reads.has(resolve(skillPaths.get(row.name) ?? ""))
        : !called.has(row.name),
    )
    .map(([, { priced, ...row }]) => {
      if (!priced) delete row.cost;
      return row;
    })
    .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return { rows: unused, declared: declared.size, requests, unreportedRequests, unknownCatalog };
}
