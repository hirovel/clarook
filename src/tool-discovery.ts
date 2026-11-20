// BM25 与 schema 文本遍历改编自 pi 1.5.0 固定源码,来源和许可见 THIRD_PARTY_NOTICES.md。
import { Type } from "@sinclair/typebox";
import { codemodeSettings, prepareCodemodeTool } from "./codemode.js";
import { type AgentEvent, now } from "./events.js";
import { history } from "./history.js";
import type { EventLog } from "./log.js";
import { textResult } from "./tool-result.js";
import { rankToolSearch } from "./tool-search.js";
import { defineTool, type Tool } from "./tools.js";

// 私有标记随工具描述的浅复制保留;同名扩展仍按原覆盖规则拥有自己的实现。
const CORE_SEARCH = Symbol("core tool search");
type SearchTool = Tool & { [CORE_SEARCH]?: true };

function selection(events: readonly AgentEvent[]): readonly string[] | undefined {
  for (const [, event] of history(events).entries(true))
    if (event.type === "tools/selection") return event.names;
  return undefined;
}

/** 目录顺序沿宿主合同;选择事实只解释成员资格。读取不追加事实。 */
export function declaredTools(tools: readonly Tool[], events: readonly AgentEvent[]): Tool[] {
  const active = projectTools(tools, selection(events));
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
  const searchable = tools.some((tool) => tool.exposure === "deferred");
  return tools.filter((tool) => {
    const code = codemodeSettings(tool);
    if (
      code &&
      (code.availability === "off" ||
        (code.availability === "auto" && !tools.some((entry) => entry.exposure === "codemode")))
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

/** 请求才接纳当前有效目录;恢复缺失名至此失效,不保存第二份 pending 状态。 */
export function reconcileToolSelection(log: EventLog, tools: readonly Tool[]): void {
  const previous = selection(log.events);
  saveSelection(
    log,
    projectTools(tools, previous).map((tool) => tool.name),
    "reconcile",
    previous,
  );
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

/** 同一scope持有目录getter,执行时读取最终许可,不会扩大子首次身份。 */
export function createToolSearch(options: {
  log: EventLog;
  tools: () => readonly Tool[];
  ready?: (signal: AbortSignal) => Promise<void>;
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
      await options.ready?.(signal);
      signal.throwIfAborted();
      if (options.active && !options.active()) throw new Error("Tool discovery scope is inactive.");
      const all = options.tools();
      const previous = selection(options.log.events);
      const active = projectTools(all, previous);
      const names = new Set(active.map((entry) => entry.name));
      const matches = rankToolSearch(
        query,
        all.filter(
          (entry) =>
            (entry.exposure === "deferred" || entry.exposure === "codemode") &&
            !names.has(entry.name),
        ),
        max,
      );
      if (!matches.length) return textResult("No matching tools found.");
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
        `Loaded ${matches.length} tool${matches.length === 1 ? "" : "s"}. They are available from your next call:\n${matches.map((entry) => `- ${entry.name}: ${entry.description.trim().split(/\r?\n/)[0]}`).join("\n")}`,
      );
    },
  });
  return Object.assign(tool, { [CORE_SEARCH]: true as const });
}
