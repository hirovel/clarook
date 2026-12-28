// 工具发现:哪些工具随请求声明,哪些要先搜到才声明;选择记进会话事件。
import { Type } from "@sinclair/typebox";
import { codemodeSettings, prepareCodemodeTool } from "./codemode.js";
import { type AgentEvent, now } from "./events.js";
import { walkBack } from "./history.js";
import type { EventLog } from "./log.js";
import { textResult } from "./tool-result.js";
import { rankToolSearch } from "./tool-search.js";
import {
  missingSources,
  ownsTool,
  SOURCE_WAIT_MS,
  sourcesOf,
  type ToolSource,
  waitForSources,
  withSources,
} from "./tool-sources.js";
import { defineTool, type Tool, type ToolExposure } from "./tools.js";

// 私有标记随工具描述的浅复制保留;同名扩展仍按原覆盖规则拥有自己的实现。
const CORE_SEARCH = Symbol("core tool search");
type SearchTool = Tool & { [CORE_SEARCH]?: true };

/** 当前路线上声明给模型的工具名;还没有选择过时是 undefined。 */
export function selection(events: readonly AgentEvent[]): readonly string[] | undefined {
  let names: readonly string[] | undefined;
  walkBack(events, (event) => {
    if (event.type !== "tools/selection") return false;
    names = event.names;
    return true;
  });
  return names;
}

/** 目录顺序沿宿主合同;选择事实只解释成员资格。读取不追加事实。 */
export function declaredTools(
  tools: readonly Tool[],
  events: readonly AgentEvent[],
  selected = selection(events),
): Tool[] {
  const active = projectTools(tools, selected);
  const code = active.find((tool) => codemodeSettings(tool));
  const settings = code && codemodeSettings(code);
  if (!settings) return active;
  // active选择与模型展示分开;only不丢掉原可调用目录或按需加载事实。
  return active.flatMap((tool) => {
    if (tool === code) return [prepareCodemodeTool(tool)];
    if (tool.modelOnly || tool.coordinator) return [tool];
    if (settings.mode === "only") return [];
    return [
      {
        ...tool,
        description: `${tool.description}\nAlso callable from codemode. Use ALL_TOOLS or describeTool() for the script name.${tool.outputSchema ? ` Script result schema: ${JSON.stringify(tool.outputSchema)}` : " Script calls return text on success and throw on error."}`,
      },
    ];
  });
}

function projectTools(tools: readonly Tool[], names: readonly string[] | undefined): Tool[] {
  const selected = new Set(names);
  // 配置里有这样的服务器就算有,不等它连上:声明随连接变动会断开提示缓存。
  const sources = sourcesOf(tools);
  const offered = (exposure: ToolExposure) =>
    tools.some((tool) => tool.exposure === exposure) ||
    sources.some((source) => source.exposures.includes(exposure));
  const searchable = offered("deferred");
  return tools.filter((tool) => {
    const code = codemodeSettings(tool);
    if (
      code &&
      (code.availability === "off" || (code.availability === "auto" && !offered("codemode")))
    )
      return false;
    if ((tool as SearchTool)[CORE_SEARCH] && !searchable) return false;
    if (tool.exposure === "hidden") return false;
    return (
      (tool.exposure !== "deferred" && tool.exposure !== "codemode") || selected.has(tool.name)
    );
  });
}

function saveSelection(
  log: EventLog,
  names: string[],
  reason: Extract<AgentEvent, { type: "tools/selection" }>["reason"],
  previous: readonly string[] | undefined,
): void {
  const previousNames = new Set(previous);
  if (
    previous &&
    previous.length === names.length &&
    names.every((name) => previousNames.has(name))
  )
    return;
  log.append({ type: "tools/selection", at: now(), names, reason });
}

/** 声明中的工具,加上先前选过、服务器还在连接的:它们只是没到,不算缺失。 */
function selectedNames(tools: readonly Tool[], previous: readonly string[] | undefined): string[] {
  const connecting = sourcesOf(tools).filter((source) => source.state === "connecting");
  const present = new Set(tools.map((tool) => tool.name));
  return [
    ...projectTools(tools, previous).map((tool) => tool.name),
    ...(previous ?? []).filter(
      (name) => !present.has(name) && connecting.some((source) => ownsTool(source, name)),
    ),
  ];
}

/** 请求才接纳当前有效目录;恢复缺失名至此失效,不保存第二份 pending 状态。 */
export function reconcileToolSelection(
  log: EventLog,
  tools: readonly Tool[],
  previous = selection(log.events),
): void {
  saveSelection(log, selectedNames(tools, previous), "reconcile", previous);
}

/** 撤回来自实际目录生命周期,dispose/reload候选不得借此修改旧路线。 */
export function invalidateToolSelection(log: EventLog, names: readonly string[]): void {
  const previous = selection(log.events);
  if (!previous) return;
  const removed = new Set(names);
  saveSelection(
    log,
    previous.filter((name) => !removed.has(name)),
    "invalidate",
    previous,
  );
}

/** 所有供应商都接受的参数名;Anthropic 遇到别的名字会拒绝整个请求。 */
const PROPERTY_NAME = /^[a-zA-Z0-9_.-]{1,64}$/;

/**
 * 照 pi 的 isMcpInputSchemaDeclarable(packages/mcp/src/input-schema.ts:16-40):输入 schema 里任意深度的属性名都合供应商的规矩。
 * 不合的(`$vectorSearch`、`StartTime<`)不能声明给模型,只能由脚本调用。const、enum、default、examples 里是值,不查。
 */
export function declarableSchema(schema: unknown): boolean {
  if (Array.isArray(schema)) return schema.every(declarableSchema);
  if (typeof schema !== "object" || schema === null) return true;
  return Object.entries(schema).every(([key, value]) => {
    if (
      key === "properties" &&
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value)
    )
      return Object.entries(value).every(
        ([name, property]) => PROPERTY_NAME.test(name) && declarableSchema(property),
      );
    return (
      key === "const" ||
      key === "enum" ||
      key === "default" ||
      key === "examples" ||
      declarableSchema(value)
    );
  });
}

/** 同一scope持有目录getter,执行时读取最终许可,不会扩大子首次身份。 */
export function createToolSearch(options: {
  log: EventLog;
  tools: () => readonly Tool[];
  sources?: () => readonly ToolSource[];
  active?: () => boolean;
}): Tool {
  const tool = defineTool({
    name: "tool_search",
    modelOnly: true,
    description:
      "Search deferred tool metadata with BM25 and load matching tools for the next model call. Use this tool to discover MCP tools that are not declared yet. Loading does not execute the discovered tools.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query for deferred tools." }),
      limit: Type.Optional(Type.Number({ description: "Maximum tools to load. Defaults to 8." })),
    }),
    async execute({ query, limit }, { signal }) {
      if (!query.trim()) throw new Error("query must not be empty");
      const max = limit ?? 8;
      if (!Number.isInteger(max) || max <= 0) throw new Error("limit must be a positive integer");
      signal.throwIfAborted();
      const sources = () => options.sources?.() ?? [];
      await waitForSources(sources, signal, SOURCE_WAIT_MS);
      signal.throwIfAborted();
      if (options.active && !options.active()) throw new Error("Tool discovery scope is inactive.");
      const all = options.tools();
      const previous = selection(options.log.events);
      const names = new Set(selectedNames(all, previous));
      const matches = rankToolSearch(
        query,
        all.filter(
          (entry) =>
            (entry.exposure === "deferred" || entry.exposure === "codemode") &&
            !names.has(entry.name) &&
            // 照 pi 的 tool_search(extensions/tool-search/tool.ts:62-68):加载即声明,不合规的只能由脚本调用。
            declarableSchema(entry.parameters),
        ),
        max,
      );
      const missing = missingSources(sources());
      const absent = missing ? `\n${missing}` : "";
      if (!matches.length) return textResult(`No matching tools found.${absent}`);
      // 从检查至append之间没有异步空隙;追加失败时没有第二份选择状态。
      signal.throwIfAborted();
      if (options.active && !options.active()) throw new Error("Tool discovery scope is inactive.");
      saveSelection(
        options.log,
        [...names, ...matches.map((entry) => entry.name)],
        "search",
        previous,
      );
      return textResult(
        `Loaded ${matches.length} tool${matches.length === 1 ? "" : "s"}. They are available from your next call:\n${matches.map((entry) => `- ${entry.name}: ${entry.description.trim().split(/\r?\n/)[0]}`).join("\n")}${absent}`,
      );
    },
  });
  return Object.assign(withSources(tool, options.sources), { [CORE_SEARCH]: true as const });
}
