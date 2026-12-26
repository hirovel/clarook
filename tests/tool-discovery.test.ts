import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { createCodemode } from "../src/codemode.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { copyHistory } from "../src/session-copy.js";
import { captureToolDefinitions } from "../src/tool-definitions.js";
import {
  createToolSearch,
  declaredTools,
  invalidateToolSelection,
  reconcileToolSelection,
} from "../src/tool-discovery.js";
import { textResult } from "../src/tool-result.js";
import { defineTool, type Tool } from "../src/tools.js";

function entry(name: string, description = "", extra: Partial<Tool> = {}): Tool {
  return defineTool({
    name,
    description,
    parameters: Type.Object({}),
    exposure: "deferred",
    async execute() {
      return textResult("Executed");
    },
    ...extra,
  });
}

function setup(entries: Tool[]) {
  const log = new EventLog();
  log.append({ type: "session/start", at: "t", model: "fake", system: "sys" });
  const tools = [...entries];
  const search = createToolSearch({ log, tools: () => tools });
  tools.unshift(search);
  return { log, tools, search };
}

const signal = () => new AbortController().signal;
const names = (tools: readonly Tool[]) => tools.map((tool) => tool.name);

describe("tool discovery", () => {
  it("模型声明解释脚本能力,auto与only改变展示但不丢路线选择或改system", async () => {
    const log = new EventLog();
    log.append({ type: "session/start", at: "t", model: "fake", system: "User-edited system" });
    const read = entry("read", "Read selected text", {
      exposure: "direct",
      outputSchema: Type.String(),
    });
    const tools: Tool[] = [read];
    const code = createCodemode({ log, tools: () => tools });
    tools.push(code);
    expect(names(declaredTools(tools, log.events))).toEqual(["read"]);
    tools.push(entry("mcp__docs__read", "Read remote documents", { exposure: "codemode" }));
    const projected = declaredTools(tools, log.events);
    expect(names(projected)).toEqual(["read", "codemode"]);
    const defs = captureToolDefinitions(log, projected);
    expect(defs.find((tool) => tool.name === "codemode")?.description).toContain("tools.<name>");
    expect(defs.find((tool) => tool.name === "read")?.description).toContain(
      "Script result schema:",
    );
    const saved = log.events.find((event) => event.type === "session/start");
    expect(saved?.system).toBe("User-edited system");
    const search = createToolSearch({ log, tools: () => tools });
    await search.execute({ query: "remote documents" }, { signal: signal() });
    reconcileToolSelection(log, tools);
    const only = createCodemode({
      log,
      tools: () => tools,
      settings: { availability: "on", mode: "only" },
    });
    const switched = tools.map((tool) => (tool === code ? only : tool));
    expect(names(declaredTools(switched, log.events))).toEqual(["codemode"]);
    reconcileToolSelection(log, switched);
    expect(names(declaredTools(tools, log.events))).toContain("mcp__docs__read");
    // 参数名供应商不接受的工具(审计用的 $vectorSearch)搜得到也不加载:声明出去会让每个请求被拒。
    tools.push(
      entry("mcp__db__find", "Find vector matches", {
        exposure: "codemode",
        parameters: Type.Unsafe({
          type: "object",
          properties: { $vectorSearch: { type: "string" } },
        }),
      }),
    );
    await search.execute({ query: "find vector matches" }, { signal: signal() });
    expect(names(declaredTools(tools, log.events))).not.toContain("mcp__db__find");
  });

  it("BM25按精确名、词覆盖和字段权重排序,检索本地引用、namespace与Unicode", async () => {
    const entries = [
      entry("mcp__app__queue_read", "Read a queued message of this thread."),
      entry(
        "mcp__dev-app__thread_read",
        "Read durable state and a paginated timeline of this thread.",
      ),
      entry("mcp__app__window", "Move or resize an app window."),
      entry("mcp__app__image", "Take a screenshot of a window."),
      entry("mcp__ledger__inspect", "Inspect records", {
        parameters: Type.Unsafe({
          properties: {
            range: { $ref: "#/$defs/date~1range" },
            other: { $ref: "#/$defs/date~1range" },
            self: { $ref: "#" },
            remote: { $ref: "https://example.com/schema.json" },
          },
          $defs: {
            "date/range": {
              description: "reconciliation",
              properties: { mode: { type: "string" } },
            },
            unused: { description: "unreferenced" },
          },
        }),
      }),
      entry("mcp__x__run", "Run it.", {
        namespace: { name: "x", description: "Kubernetes cluster", instructions: "搜索仓库问题" },
      }),
    ];
    for (const [query, expected] of [
      ["thread_read", "mcp__dev-app__thread_read"],
      ["screenshot window", "mcp__app__image"],
      ["reconciliation", "mcp__ledger__inspect"],
      ["kubernetes", "mcp__x__run"],
      ["搜索仓库问题", "mcp__x__run"],
    ]) {
      const { log, tools, search } = setup(entries);
      await search.execute({ query, limit: 1 }, { signal: signal() });
      expect(names(declaredTools(tools, log.events))).toEqual(["tool_search", expected]);
    }
    const many = setup(
      Array.from({ length: 10 }, (_, index) => entry(`mcp__x__issue_${index}`, "List issues")),
    );
    await many.search.execute({ query: "issues" }, { signal: signal() });
    expect(declaredTools(many.tools, many.log.events)).toHaveLength(9);
    const noMatch = setup(entries);
    await noMatch.search.execute({ query: "unreferenced" }, { signal: signal() });
    expect(noMatch.log.events.some((event) => event.type === "tools/selection")).toBe(false);
  });

  it("选择来自当前原路线,压缩和copy保留,返回搜索前及编辑结果不伪造选择", async () => {
    const { log, tools, search } = setup([entry("mcp__docs__read", "Read documents")]);
    const before = log.append({ type: "user/message", at: "t", text: "Read it" });
    reconcileToolSelection(log, tools);
    const callEvent = log.append({
      type: "assistant/message",
      at: "t",
      text: "",
      toolCalls: [{ id: "search", name: "tool_search", args: { query: "documents" } }],
      stopReason: "tool",
    });
    await search.execute({ query: "documents" }, { signal: signal() });
    const result = log.append({
      type: "tool/result",
      at: "t",
      callEvent,
      callId: "search",
      name: "tool_search",
      content: textResult("Loaded text").content,
      isError: false,
    });
    log.append({
      type: "context/edit",
      at: "t",
      target: result,
      field: "content",
      value: "Changed",
    });
    log.append({ type: "context/drop", at: "t", target: callEvent });
    log.append({ type: "compaction", at: "t", summary: "Summary", coversUpTo: result });
    const restored = EventLog.create(copyHistory(log.events, { kind: "route" }));
    expect(names(declaredTools(tools, restored.events))).toContain("mcp__docs__read");
    log.append({ type: "context/select", at: "t", target: before });
    expect(names(declaredTools(tools, log.events))).toEqual(["tool_search"]);
    expect(
      copyHistory(log.events, { kind: "route" }).some((event) => event.type === "tools/selection"),
    ).toBe(false);
    expect(
      copyHistory(log.events, { kind: "tree" }).some((event) => event.type === "tools/selection"),
    ).toBe(true);
  });

  it("同名定义变deferred保active,撤下/hidden/恢复缺失后重现不自动激活", async () => {
    const direct = entry("mcp__docs__read", "Read", { exposure: "direct" });
    const { log, tools, search } = setup([direct]);
    reconcileToolSelection(log, tools);
    expect(names(declaredTools(tools, log.events))).toEqual([direct.name]);
    tools[1] = { ...direct, exposure: "deferred" };
    expect(names(declaredTools(tools, log.events))).toEqual(["tool_search", direct.name]);
    invalidateToolSelection(log, [direct.name]);
    expect(names(declaredTools(tools, log.events))).toEqual(["tool_search"]);
    await search.execute({ query: "read" }, { signal: signal() });
    const selected = log.events;
    reconcileToolSelection(log, [...tools].reverse());
    expect(log.events).toBe(selected);
    expect(names(declaredTools([...tools].reverse(), log.events))).toEqual([
      direct.name,
      "tool_search",
    ]);
    tools[1] = { ...direct, exposure: "hidden" };
    reconcileToolSelection(log, tools);
    tools[1] = { ...direct, exposure: "deferred" };
    expect(names(declaredTools(tools, log.events))).toEqual(["tool_search"]);
    await search.execute({ query: "read" }, { signal: signal() });
    const restored = EventLog.create(log.events);
    reconcileToolSelection(restored, []);
    expect(names(declaredTools(tools, restored.events))).toEqual(["tool_search"]);
    const withoutCore = tools.filter((tool) => tool.name !== "tool_search");
    expect(names(declaredTools(withoutCore, restored.events))).toEqual([]);
    const extension = entry("tool_search", "An extension", { exposure: "direct" });
    expect(names(declaredTools([extension], []))).toEqual(["tool_search"]);
  });

  it("参数失败、准备后取消、scope退休或append失败不留下加载事实", async () => {
    const { log, tools } = setup([entry("mcp__docs__read", "Read")]);
    let retired = false;
    const controller = new AbortController();
    const search = createToolSearch({
      log,
      tools: () => tools,
      active: () => !retired,
      sources: () => [
        {
          name: "docs",
          prefixes: ["mcp__docs__"],
          exposures: ["deferred"],
          // 等这台服务器的时候用户取消。
          state: controller.signal.aborted ? "ready" : "connecting",
          get settled() {
            queueMicrotask(() => controller.abort());
            return new Promise<void>(() => {});
          },
        },
      ],
    });
    for (const args of [{ query: " " }, { query: "read", limit: 0 }, { query: "read", limit: 1.5 }])
      await expect(search.execute(args, { signal: signal() })).rejects.toThrow();
    await expect(
      search.execute({ query: "read" }, { signal: controller.signal }),
    ).rejects.toThrow();
    retired = true;
    await expect(search.execute({ query: "read" }, { signal: signal() })).rejects.toThrow(
      /inactive/,
    );
    retired = false;
    const append = vi.spyOn(log, "append").mockImplementation((event: AgentEvent) => {
      if (event.type === "tools/selection") throw new Error("Storage unavailable");
      throw new Error("Unexpected event");
    });
    await expect(search.execute({ query: "read" }, { signal: signal() })).rejects.toThrow(
      /Storage/,
    );
    append.mockRestore();
    expect(names(declaredTools(tools, log.events))).toEqual(["tool_search"]);
    expect(log.events.some((event) => event.type === "tools/selection")).toBe(false);
  });
});
