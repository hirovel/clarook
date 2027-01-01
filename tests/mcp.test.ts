// MCP 客户端与桥接:双时代探测、分页、命名、白黑名单、isError 与协议错误、图片内嵌、stderr 事件、
// list_changed 刷新、启动失败与 required、HTTP 传输、审批规则、配置合并与变量展开。
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eventViewLines } from "../cli/inspector-events.js";
import { LateTools } from "../cli/late-tools.js";
import {
  type ConnectOptions,
  createMcpBridge,
  describeStatus,
  type McpEvent,
  type McpServerStatus,
  mcpEvent,
} from "../cli/mcp/bridge.js";
import type { JsonRpcMessage, McpClientOptions } from "../cli/mcp/client.js";
import { McpClient } from "../cli/mcp/client.js";
import {
  expandVars,
  loadMcpServers,
  projectMcpReview,
  type ResolvedServer,
  resolveToolExposure,
} from "../cli/mcp/config.js";
import { McpConnections, mcpServerKey } from "../cli/mcp/connections.js";
import {
  checkField,
  type InputAnswer,
  type InputField,
  type InputRequest,
  parseInputForm,
} from "../cli/mcp/elicitation.js";
import { McpOutcomeUnknownError, McpUnavailableError } from "../cli/mcp/errors.js";
import { mcpLogin, mcpLogout } from "../cli/mcp/login.js";
import { discover, loginMcp, McpAuthStore, mcpBearer, parseChallenge } from "../cli/mcp/oauth.js";
import { contentToResult } from "../cli/mcp/results.js";
import { bridgedName, resourceToolName, toolAllowed } from "../cli/mcp/tools.js";
import { copySession } from "../cli/sessions.js";
import { plainDisplayText } from "../cli/tui-format.js";
import { Agent } from "../src/agent.js";
import { createCodemode } from "../src/codemode.js";
import { renderToolOutputType } from "../src/codemode-declarations.js";
import type { KernelConfig } from "../src/config.js";
import type { AgentEvent } from "../src/events.js";
import { toolOutput } from "../src/exchange.js";
import { priorFailures } from "../src/facts.js";
import { lockFile } from "../src/file-lock.js";
import { loadPhoton } from "../src/image-decode.js";
import { imageDimensions } from "../src/images.js";
import { EventLog } from "../src/log.js";
import type { ToolDef } from "../src/provider.js";
import { anthropic } from "../src/providers/anthropic.js";
import { openaiCompat } from "../src/providers/openai-chat.js";
import { openaiResponses } from "../src/providers/openai-responses.js";
import { Recording } from "../src/recording.js";
import { recordUnresolvedCalls, unresolvedCalls } from "../src/recovery.js";
import {
  createToolSearch,
  declaredTools,
  invalidateToolSelection,
  reconcileToolSelection,
  selection,
} from "../src/tool-discovery.js";
import { executeCalls } from "../src/tool-execution.js";
import { contentText } from "../src/tool-result.js";
import { type Tool, ToolOutcomeUnknownError } from "../src/tools.js";
import { deferred, sleep } from "./helpers/async.js";
import { clarookCli } from "./helpers/cli.js";
import { createLogic } from "./helpers/mcp-server.mjs";

const helper = resolve("tests/helpers/mcp-server.mjs");
const tempDirs: string[] = [];
const recordedLogs: EventLog[] = [];
afterAll(() => {
  for (const log of recordedLogs) log.recording?.dispose();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});
const ctx = { signal: new AbortController().signal, callId: "call_1" } as never;
const mcpEvents = (events: readonly AgentEvent[]): McpEvent[] =>
  events.flatMap((e) => {
    const m = mcpEvent(e);
    return m ? [m] : [];
  });

function stdioServer(
  name: string,
  args: string[],
  extra: Partial<ResolvedServer["config"]> = {},
): ResolvedServer {
  return {
    name,
    config: { command: process.execPath, args: [helper, ...args], ...extra },
    missing: [],
    source: "test",
  };
}

const find = (tools: Tool[], name: string) => tools.find((t) => t.name === name) as Tool;

async function prepareMcpBridge(servers: readonly ResolvedServer[], opts: ConnectOptions) {
  const bridge = createMcpBridge(servers, opts);
  await bridge.ready();
  // 会话开始不等服务器;多数用例要的是全部连完之后的样子。
  await bridge.waitForPending();
  return bridge;
}

describe("stdio · modern", () => {
  it("资源按独立域显式列页/模板/读取,无工具能力不误列工具,共享连接仍各归原日志", async () => {
    for (const era of ["modern", "legacy"]) {
      const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-resources-"));
      tempDirs.push(dir);
      const log = new EventLog(join(dir, "parent.jsonl"));
      const childLog = new EventLog(join(dir, "child.jsonl"));
      recordedLogs.push(log, childLog);
      const tools: Tool[] = [];
      const childTools: Tool[] = [];
      const connections = new McpConnections();
      const server = stdioServer("docs", ["--era", era, "--resources", "--slow", "30"], {
        enabledTools: ["read"],
        disabledTools: ["resources/*"],
        exposure: "deferred",
        toolExposure: { read: "direct", "resources/*": "hidden" },
      });
      const bridge = await prepareMcpBridge(
        [
          server,
          stdioServer("resources-only", ["--era", era, "--resources", "--no-tools"], {
            exposure: "hidden",
            toolExposure: { read: "direct" },
          }),
          stdioServer("empty", ["--era", era, "--no-tools"]),
        ],
        { log, tools, connections },
      );
      const child = await prepareMcpBridge(
        [
          {
            ...server,
            config: { ...server.config, exposure: "direct", toolExposure: { read: "deferred" } },
          },
        ],
        {
          log: childLog,
          tools: childTools,
          connections,
          activate: false,
        },
      );
      try {
        expect(
          bridge.statuses().map((status) => [status.name, status.phase, status.toolCount]),
        ).toEqual([
          ["docs", "ready", 4],
          ["resources-only", "ready", 3],
          ["empty", "ready", 0],
        ]);
        expect(child.statuses()[0]?.connection).toBe("reused");
        expect(find(tools, "mcp__docs__read").exposure).toBe("direct");
        expect(find(tools, "mcp_resource__docs__read").exposure).toBe("deferred");
        expect(find(childTools, "mcp__docs__read").exposure).toBe("deferred");
        expect(find(childTools, "mcp_resource__docs__read").exposure).toBe("direct");
        expect(find(tools, "mcp_resource__resources-only__read").exposure).toBe("hidden");
        const readDeclaration = renderToolOutputType(
          find(tools, "mcp_resource__docs__read").outputSchema,
        );
        expect(readDeclaration).toContain("contents:");
        expect(readDeclaration).toContain("server: string");
        expect(readDeclaration).not.toContain("structuredContent:");
        const startup = mcpEvents(log.events);
        expect(
          startup.some((event) => event.kind === "rpc" && event.method?.startsWith("resources/")),
        ).toBe(false);
        expect(
          startup.flatMap((event) =>
            event.kind === "rpc" && event.direction === "send" && event.method === "tools/list"
              ? [event.server]
              : [],
          ),
        ).toEqual(["docs"]);
        expect(tools.some((tool) => tool.name === "mcp__docs__resources_read")).toBe(false);
        expect(contentText((await find(tools, "mcp__docs__read").execute({}, ctx)).content)).toBe(
          "remote read",
        );
        const names = bridge.toolNames();
        expect(names).toContain("mcp_resource__docs__read");
        expect(names).toContain("mcp__docs__read");
        const list = find(tools, "mcp_resource__docs__list");
        const first = await list.execute({}, ctx);
        expect(first.structuredContent).toMatchObject({ server: "docs", nextCursor: "" });
        const second = await list.execute({ cursor: "" }, ctx);
        expect(second.structuredContent).toMatchObject({ nextCursor: " padded " });
        const last = await list.execute({ cursor: " padded " }, ctx);
        expect(last.structuredContent).not.toHaveProperty("nextCursor");
        expect(
          (await find(tools, "mcp_resource__docs__templates").execute({}, ctx)).structuredContent,
        ).toMatchObject({
          resourceTemplates: [{ uriTemplate: "fixture://{name}" }],
        });
        const read = find(tools, "mcp_resource__docs__read");
        const output = toolOutput(log, "resource-read", read.name);
        if (!output) throw new Error("Recording output unavailable");
        const result = await read.execute(
          { uri: "fixture://mixed" },
          { signal: new AbortController().signal, output },
        );
        expect(result.content.map((part) => part.type)).toEqual([
          "text",
          "text",
          "image",
          "text",
          "text",
        ]);
        expect(contentText(result.content)).toContain(
          "application/pdf, 4 bytes, binary not inlined",
        );
        expect(contentText(result.content)).toContain("Resource text after image");
        expect(result.structuredContent).toMatchObject({
          server: "docs",
          uri: "fixture://mixed",
          contents: expect.any(Array),
        });
        expect(result.details).toEqual({
          server: "docs",
          method: "resources/read",
          uri: "fixture://mixed",
        });
        await log.checkpoint();
        expect(JSON.parse(readFileSync(output.path, "utf8")).contents[1].blob).toBeDefined();
        expect(readdirSync(dir).some((file) => file.endsWith(".mcp"))).toBe(false);
        await expect(read.execute({ uri: "fixture://missing" }, ctx)).rejects.toThrow(
          "resource not found",
        );
        await expect(read.execute({ uri: "fixture://invalid" }, ctx)).rejects.toThrow(
          "invalid resources/read result",
        );
        await expect(read.execute({ uri: "fixture://interaction" }, ctx)).rejects.toThrow(
          "unsupported additional interaction",
        );
        const beforeParent = log.events.length;
        const beforeChild = childLog.events.length;
        await Promise.all([
          read.execute({ uri: "fixture://parent" }, ctx),
          find(childTools, read.name).execute({ uri: "fixture://child" }, ctx),
        ]);
        for (const [source, start, own, other] of [
          [log, beforeParent, "fixture://parent", "fixture://child"],
          [childLog, beforeChild, "fixture://child", "fixture://parent"],
        ] as const) {
          const rpc = mcpEvents(source.events.slice(start)).filter((event) => event.kind === "rpc");
          expect(rpc).toHaveLength(2);
          expect(JSON.stringify(rpc)).toContain(own);
          expect(JSON.stringify(rpc)).not.toContain(other);
        }
        const cancel = new AbortController();
        const cancelStart = log.events.length;
        const childCancelStart = childLog.events.length;
        const interrupted = read.execute({ uri: "fixture://cancelled" }, { signal: cancel.signal });
        const rejected = expect(interrupted).rejects.toThrow("resources/read aborted");
        child.activate();
        cancel.abort();
        await rejected;
        expect(
          mcpEvents(log.events.slice(cancelStart)).filter(
            (event) => event.kind === "rpc" && event.method === "notifications/cancelled",
          ),
        ).toHaveLength(1);
        expect(childLog.events).toHaveLength(childCancelStart);
        const afterCancel = log.events.length;
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(log.events).toHaveLength(afterCancel);
        await bridge.close();
        await expect(read.execute({ uri: "fixture://closed" }, ctx)).rejects.toThrow(
          "session is closed",
        );
        expect(
          contentText(
            (await find(childTools, read.name).execute({ uri: "fixture://still-open" }, ctx))
              .content,
          ),
        ).toContain("Resource text before image");
      } finally {
        await child.close();
        await bridge.close();
        log.recording?.dispose();
        childLog.recording?.dispose();
      }
    }
  });
  it("启动不等服务器:声明给模型的让第一次请求等且有上限,脚本只等用到的,声明与工具顺序不随先后变", async () => {
    const log = new EventLog();
    const tools: Tool[] = [];
    const gates = new Map<string, () => void>();
    const servers = [
      stdioServer("direct", [], { exposure: "direct" }),
      stdioServer("slow", []),
      stdioServer("gone", [], { env: { TOKEN: "made-up value" } }),
      stdioServer("fast", [], { exposure: "deferred" }),
    ];
    const createClient = (server: ResolvedServer) =>
      ({
        async connect() {
          if (server.name !== "fast")
            await new Promise<void>((resolve) => {
              gates.get(server.name)?.();
              gates.set(server.name, resolve);
            });
          if (server.name === "gone") throw new Error("mcp gone: refused\x07 made-up value");
          return { era: "modern", protocolVersion: "2026-07-28", capabilities: { tools: {} } };
        },
        async listTools() {
          return [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }];
        },
        async callTool() {
          return { content: [{ type: "text", text: `${server.name} echoed` }] };
        },
        async close() {},
      }) as unknown as McpClient;
    const connections = new McpConnections();
    const bridge = createMcpBridge(servers, { log, tools, createClient, connections });
    const sources = () => bridge.sources();
    const discovery = [
      createCodemode({ log, tools: () => tools, sources }),
      createToolSearch({ log, tools: () => tools, sources }),
    ];
    const all = () => [...discovery, ...tools];
    const declared = () => declaredTools(all(), log.events).map((tool) => tool.name);
    const mcpTools = () => tools.map((tool) => tool.name);
    const script = async (code: string) => {
      const call = { id: `script-${log.events.length}`, name: "codemode", args: { code } };
      const callEvent = log.append({
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: [call],
        stopReason: "tool",
      });
      const [result] = await executeCalls([call], {
        log,
        callEvent,
        tools: declaredTools(all(), log.events),
        callableTools: all,
        approve: () => true,
        execution: "parallel",
        facts: {},
      });
      return contentText(result?.content ?? []);
    };
    const settledYet = async (work: Promise<unknown>) => {
      let done = false;
      void work.then(() => {
        done = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return done;
    };
    try {
      // 恢复的会话先前选过 slow 的工具。
      const chosen = "mcp__slow__echo";
      log.append({ type: "tools/selection", at: "t", names: [chosen], reason: "search" });
      await bridge.ready();
      await expect.poll(() => bridge.statuses().at(-1)?.phase).toBe("ready");
      expect([...gates.keys()]).toEqual(["direct", "slow", "gone"]);
      expect(declared()).toEqual(["codemode", "tool_search"]);
      reconcileToolSelection(log, all());
      expect(selection(log.events)).toContain(chosen);

      // 只留 slow 的工具:direct 还没连上,它的工具到了也关掉。
      const off: string[] = [];
      const late = new LateTools(
        sources,
        () => tools,
        (names) => off.push(...names),
      );
      expect([late.expects(chosen), late.expects("mcp__fast__echo")]).toEqual([true, false]);
      late.only([chosen]);
      // 会话在服务器连上之前就换掉了:不再去读它的来源。
      let over = false;
      const retired = new LateTools(
        () => {
          if (over) throw new Error("this session is gone");
          return sources();
        },
        () => tools,
        () => {},
      );
      retired.only([]);
      retired.forget();
      over = true;

      // 第一次请求等 direct 和 slow(它的工具已选过),不等 gone。
      // 旁问同时在等,不占掉主请求的那一次;等待期间换了定义,接着等新的。
      const aside = bridge.waitForDeclared(selection(log.events) ?? []);
      const first = bridge.waitForDeclared(selection(log.events) ?? []);
      gates.get("slow")?.();
      bridge.updateServers(
        servers.map((server) =>
          server.name === "direct"
            ? { ...server, config: { ...server.config, toolTimeoutMs: 5000 } }
            : server,
        ),
      );
      expect(await settledYet(Promise.race([aside, first]))).toBe(false);
      gates.get("direct")?.();
      await first;
      // slow 比 fast 晚连上,仍在它前面;换过定义的算新加的,排在最后。
      expect(mcpTools()).toEqual([chosen, "mcp__fast__echo", "mcp__direct__echo"]);
      expect(off).toEqual(["mcp__direct__echo"]);
      expect(declared()).toEqual(["codemode", "tool_search", chosen, "mcp__direct__echo"]);

      // gone 仍在连接:没用到它的脚本马上跑完,用到的等到它有结果。
      expect(await script("return tools.mcp__slow__echo({})")).toContain("slow echoed");
      expect(
        await script('return tools[["echo", "gone", "mcp"].reverse().join("__")]({})'),
      ).toContain("Still connecting: gone.");
      expect(
        await script('// @options: {"timeout_ms":100}\nreturn tools.mcp__gone__echo({})'),
      ).toContain("so it did not start. Still connecting: gone.");
      const waiting = script("return tools.mcp__gone__echo({})");
      expect(await settledYet(waiting)).toBe(false);
      const before = declared();
      gates.get("gone")?.();
      expect(await waiting).toContain("Not connected: gone (refused [redacted]).");
      expect(declared()).toEqual(before);
    } finally {
      for (const open of gates.values()) open();
      await bridge.close();
    }

    // 一直不回应的 direct 服务器只拦第一次请求十秒,之后照常运行,并记一条说明。
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stuckLog = new EventLog();
    const stuck = createMcpBridge(servers.slice(0, 1), {
      log: stuckLog,
      tools: [],
      createClient,
      connections,
    });
    try {
      await stuck.ready();
      const first = stuck.waitForDeclared([]);
      await vi.advanceTimersByTimeAsync(10_000);
      await first;
      expect(
        mcpEvents(stuckLog.events).some(
          (event) => event.kind === "server" && event.warning?.includes("not waiting any longer"),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
      gates.get("direct")?.();
      await stuck.close();
      await connections.close();
    }
  });
  it("deferred选择在真实撤下与服务器替换时失效,定义刷新和释放资源保留选择", async () => {
    const log = new EventLog();
    const tools: Tool[] = [];
    const server = stdioServer("selected", [], { exposure: "deferred" });
    let offered = true;
    let notify: McpClientOptions["onNotification"];
    const bridge = await prepareMcpBridge([server], {
      log,
      tools,
      onToolsRemoved: (names) => invalidateToolSelection(log, names),
      createClient: (_server, options) => {
        notify = options?.onNotification;
        return {
          async connect() {
            return { era: "modern", protocolVersion: "2026-07-28", capabilities: { tools: {} } };
          },
          async listTools() {
            return offered
              ? [{ name: "echo", description: "Echo a message", inputSchema: { type: "object" } }]
              : [];
          },
          async callTool() {
            return { content: [{ type: "text", text: "echo" }] };
          },
          async close() {},
        } as unknown as McpClient;
      },
    });
    tools.unshift(createToolSearch({ log, tools: () => tools }));
    let discover = false;
    const name = "mcp__selected__echo";
    const agent = new Agent({
      log,
      tools,
      onContinuationError(error) {
        throw error;
      },
      provider: {
        model: "fixture",
        async complete() {
          if (discover) {
            discover = false;
            return {
              text: "",
              stopReason: "tool",
              toolCalls: [{ id: "search", name: "tool_search", args: { query: name, limit: 1 } }],
            };
          }
          return { text: "done", stopReason: "end", toolCalls: [] };
        },
      },
    });
    const loaded = () => agent.declaredTools.some((tool) => tool.name === name);
    const load = async () => {
      discover = true;
      await agent.prompt("Find echo");
      expect(loaded()).toBe(true);
    };
    const refresh = async () => {
      notify?.("notifications/tools/list_changed", {});
      await new Promise<void>((resolve) => setImmediate(resolve));
    };
    try {
      expect(loaded()).toBe(false);
      await load();
      await refresh();
      expect(loaded()).toBe(true);
      offered = false;
      await refresh();
      offered = true;
      await refresh();
      expect(loaded()).toBe(false);
      await load();
      bridge.updateServers([{ ...server, config: { ...server.config, command: "replacement" } }]);
      await bridge.waitForPending();
      expect(loaded()).toBe(false);
      await load();
      const selections = log.events.filter((event) => event.type === "tools/selection");
      await bridge.close();
      expect(log.events.filter((event) => event.type === "tools/selection")).toEqual(selections);
    } finally {
      await bridge.close();
    }
  });

  it("最后引用释放后不再复用,关闭失败的连接仍可重试清理", async () => {
    for (const failClose of [false, true]) {
      let finishClose!: () => void;
      const gate = new Promise<void>((resolve) => {
        finishClose = resolve;
      });
      const clients: { closed: boolean; closes: number }[] = [];
      let reenterClose: (() => void) | undefined;
      const createClient = () => {
        const state = { closed: false, closes: 0 };
        clients.push(state);
        const id = clients.length;
        return {
          async connect() {
            return { era: "modern", protocolVersion: "2026-07-28", capabilities: { tools: {} } };
          },
          async listTools() {
            return [{ name: "echo", inputSchema: { type: "object" } }];
          },
          async callTool() {
            if (state.closed) throw new Error("client is closed");
            return { content: [{ type: "text", text: `client ${id}` }] };
          },
          async close() {
            state.closed = true;
            state.closes++;
            if (id === 1 && state.closes === 1) {
              reenterClose?.();
              await gate;
              if (failClose) throw new Error("first close failed");
            }
          },
        } as unknown as McpClient;
      };
      const pool = new McpConnections();
      const bridges: Awaited<ReturnType<typeof prepareMcpBridge>>[] = [];
      const servers = [stdioServer("cleanup", [])];
      const connect = async (tools: Tool[]) => {
        const bridge = await prepareMcpBridge(servers, {
          log: new EventLog(),
          tools,
          connections: pool,
          createClient,
        });
        bridges.push(bridge);
        return bridge;
      };
      try {
        const first = await connect([]);
        reenterClose = () => void first.close().catch(() => {});
        const closing = first.close().then(
          () => undefined,
          (error: Error) => error,
        );
        const nextTools: Tool[] = [];
        const next = await connect(nextTools);
        expect(next.statuses()[0]?.connection).toBe("new");
        expect(
          contentText((await find(nextTools, "mcp__cleanup__echo").execute({}, ctx)).content),
        ).toBe("client 2");
        finishClose();
        const closeError = await closing;
        if (failClose) {
          expect(closeError).toBeInstanceOf(AggregateError);
          expect((closeError as AggregateError).errors).toMatchObject([
            { message: "first close failed" },
          ]);
        } else expect(closeError).toBeUndefined();
        expect(next.statuses()[0]?.phase).toBe("ready");
        expect(
          contentText((await find(nextTools, "mcp__cleanup__echo").execute({}, ctx)).content),
        ).toBe("client 2");

        const sharedTools: Tool[] = [];
        const shared = await connect(sharedTools);
        expect(shared.statuses()[0]?.connection).toBe("reused");
        await next.close();
        expect(
          contentText((await find(sharedTools, "mcp__cleanup__echo").execute({}, ctx)).content),
        ).toBe("client 2");
        await shared.close();
        await expect(pool.close()).resolves.toBeUndefined();
        expect(clients.map((client) => client.closes)).toEqual([failClose ? 2 : 1, 1]);
      } finally {
        finishClose();
        await Promise.allSettled(bridges.map((bridge) => bridge.close()));
        await pool.close();
      }
    }

    let startupStops = 0;
    const failedStartup = {
      async connect(): Promise<never> {
        throw new Error("startup failed");
      },
      async close() {
        startupStops++;
        if (startupStops === 1) throw new Error("startup cleanup failed");
      },
    } as unknown as McpClient;
    const pending = new McpConnections();
    const startup = pending.acquire(stdioServer("startup", []), {
      log: new EventLog(),
      createClient: () => failedStartup,
    });
    await expect(startup.ready).rejects.toThrow("startup failed");
    await expect(pending.release(startup.connection)).rejects.toThrow("startup cleanup failed");
    await expect(pending.close()).resolves.toBeUndefined();
    expect(startupStops).toBe(2);

    // 动态登记沿同一个连接池,以真实工具入口验证退休、共享与opening所有权。
    let finishOpening!: () => void;
    const openingGate = new Promise<void>((resolve) => {
      finishOpening = resolve;
    });
    let finishCall!: () => void;
    const callGate = new Promise<void>((resolve) => {
      finishCall = resolve;
    });
    let holdCall = false;
    const attempts: { command: string; closes: number }[] = [];
    const dispatched: string[] = [];
    const dynamicLog = new EventLog();
    const dynamicTools: Tool[] = [];
    const dynamicPool = new McpConnections();
    const initial = stdioServer("dynamic", [], { command: "initial", env: { A: "a", B: "b" } });
    const dynamicClient = (server: ResolvedServer, options?: McpClientOptions) => {
      const command = server.config.command ?? "";
      const attempt = { command, closes: 0 };
      attempts.push(attempt);
      return {
        async connect() {
          if (command === "opening") {
            await openingGate;
            options?.onLog?.("late preparation must be discarded");
          }
          if (command === "broken") throw new Error("runtime connection failed");
          return {
            era: "modern",
            protocolVersion: "2026-07-28",
            capabilities: { tools: {}, resources: {} },
          };
        },
        async listTools() {
          return (command === "duplicate" ? ["echo", "echo"] : ["echo"]).map((name) => ({
            name,
            inputSchema: { type: "object" },
          }));
        },
        async callTool(name: string) {
          dispatched.push(`${command}:${name}`);
          if (holdCall) await callGate;
          return { content: [{ type: "text", text: `${command}:${name}` }] };
        },
        async listResources() {
          dispatched.push(`${command}:resources`);
          return { resources: [] };
        },
        async close() {
          attempt.closes++;
        },
      } as unknown as McpClient;
    };
    const dynamic = await prepareMcpBridge([], {
      log: dynamicLog,
      tools: dynamicTools,
      connections: dynamicPool,
      createClient: dynamicClient,
    });
    const peerTools: Tool[] = [];
    let peer: Awaited<ReturnType<typeof prepareMcpBridge>> | undefined;
    try {
      dynamic.updateServers([initial]);
      expect(dynamic.statuses()[0]?.phase).toBe("starting");
      await dynamic.waitForPending();
      const captured = find(dynamicTools, "mcp__dynamic__echo");
      const capturedResource = find(dynamicTools, resourceToolName("dynamic", "list"));
      dynamic.updateServers([
        {
          ...initial,
          source: "replacement-source",
          config: {
            env: { B: "b", A: "a" },
            command: "initial",
            args: [...(initial.config.args ?? [])],
          },
        },
      ]);
      await dynamic.waitForPending();
      expect(attempts).toHaveLength(1);
      expect(dynamic.statuses()[0]?.source).toBe("replacement-source");
      expect(find(dynamicTools, captured.name)).toBe(captured);
      peer = await prepareMcpBridge([initial], {
        log: new EventLog(),
        tools: peerTools,
        connections: dynamicPool,
        createClient: dynamicClient,
      });
      expect(peer.statuses()[0]?.connection).toBe("reused");
      holdCall = true;
      const inFlight = captured.execute({}, ctx);
      holdCall = false;
      dynamic.updateServers([stdioServer("dynamic", [], { command: "opening" })]);
      expect(dynamicTools).toHaveLength(0);
      await expect(captured.execute({}, ctx)).rejects.toThrow(/unavailable/);
      await expect(capturedResource.execute({}, ctx)).rejects.toThrow(/unavailable/);
      await expect.poll(() => attempts.some((attempt) => attempt.command === "opening")).toBe(true);
      dynamic.updateServers([stdioServer("dynamic", [], { command: "latest" })]);
      await expect.poll(() => dynamic.statuses()[0]?.phase).toBe("ready");
      finishCall();
      expect(contentText((await inFlight).content)).toBe("initial:echo");
      expect(contentText((await find(peerTools, captured.name).execute({}, ctx)).content)).toBe(
        "initial:echo",
      );
      expect(contentText((await find(dynamicTools, captured.name).execute({}, ctx)).content)).toBe(
        "latest:echo",
      );
      finishOpening();
      await dynamic.waitForPending();
      expect(JSON.stringify(dynamicLog.events)).not.toContain("late preparation");
      expect(attempts.find((attempt) => attempt.command === "opening")?.closes).toBe(1);
      expect(dispatched).toEqual(["initial:echo", "initial:echo", "latest:echo"]);
      await expect(
        prepareMcpBridge(
          [
            stdioServer("required", [], { command: "broken", required: true }),
            stdioServer("sibling", [], { command: "closed-after-required" }),
          ],
          { log: new EventLog(), tools: [], connections: dynamicPool, createClient: dynamicClient },
        ),
      ).rejects.toThrow(/required but failed/);
      expect(
        attempts.filter((attempt) => attempt.command === "closed-after-required"),
      ).toMatchObject([{ closes: 1 }]);
      dynamic.updateServers([stdioServer("dynamic", [], { command: "duplicate" })]);
      await expect(dynamic.waitForPending()).resolves.toBeUndefined();
      expect(dynamic.statuses()[0]).toMatchObject({
        phase: "failed",
        error: expect.stringContaining("duplicate tool name"),
      });
      // onEvent可同步重入登记;退休A时的新C必须盖过外层尚未接纳的B。
      dynamic.updateServers([stdioServer("dynamic", [], { command: "reentrant-A" })]);
      await dynamic.waitForPending();
      let reentered = false;
      const unsubscribe = dynamicLog.subscribe((event) => {
        const change = mcpEvent(event);
        if (reentered || change?.kind !== "server" || change.phase !== "closed") return;
        reentered = true;
        dynamic.updateServers([stdioServer("dynamic", [], { command: "reentrant-C" })]);
      });
      try {
        dynamic.updateServers([stdioServer("dynamic", [], { command: "reentrant-B" })]);
        await dynamic.waitForPending();
        expect(
          contentText((await find(dynamicTools, captured.name).execute({}, ctx)).content),
        ).toBe("reentrant-C:echo");
        expect(attempts.some((attempt) => attempt.command === "reentrant-B")).toBe(false);
      } finally {
        unsubscribe();
      }
      dynamic.updateServers([stdioServer("dynamic", [], { command: "broken", required: true })]);
      await expect(dynamic.waitForPending()).resolves.toBeUndefined();
      expect(dynamic.statuses()[0]).toMatchObject({
        phase: "failed",
        error: "runtime connection failed",
      });
      expect(dynamicTools).toHaveLength(0);
      dynamic.updateServers([]);
      expect(dynamic.statuses()[0]?.phase).toBe("closed");
      await dynamic.waitForPending();
      expect(peer.statuses()[0]?.phase).toBe("ready");
    } finally {
      finishOpening();
      finishCall();
      await Promise.allSettled([dynamic.close(), peer?.close()]);
      await dynamicPool.close();
    }

    // close等待已开始的opening,迟到结果不能恢复工具或写日志。
    let finishLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      finishLate = resolve;
    });
    let stopped = false;
    let lateStops = 0;
    let lateStarted = false;
    const lateLog = new EventLog();
    const lateTools: Tool[] = [];
    const late = await prepareMcpBridge([], {
      log: lateLog,
      tools: lateTools,
      createClient: (_server, options) =>
        ({
          async connect() {
            lateStarted = true;
            await lateGate;
            options?.onLog?.("late after scope retirement");
            return { era: "modern", protocolVersion: "2026-07-28" };
          },
          async close() {
            stopped = true;
            if (++lateStops === 1) throw new Error("opening cleanup failed");
          },
        }) as unknown as McpClient,
    });
    try {
      late.updateServers([stdioServer("late", [])]);
      await expect.poll(() => lateStarted).toBe(true);
      let finished = false;
      const closing = late.close().then(
        () => {
          finished = true;
        },
        (error: Error) => {
          finished = true;
          return error;
        },
      );
      await expect.poll(() => stopped).toBe(true);
      expect(finished).toBe(false);
      const count = lateLog.events.length;
      finishLate();
      expect(await closing).toBeInstanceOf(AggregateError);
      expect(late.statuses()[0]).toMatchObject({
        phase: "failed",
        source: "test",
        error: "cleanup failed: opening cleanup failed",
      });
      expect(lateLog.events).toHaveLength(count);
      expect(lateTools).toHaveLength(0);
      expect(lateStops).toBe(1);
      await expect(late.close()).resolves.toBeUndefined();
      expect(late.statuses()[0]?.phase).toBe("closed");
      expect(lateStops).toBe(2);
      expect(() => late.updateServers([])).toThrow(/closed/);
    } finally {
      finishLate();
      await late.close();
    }
  });

  it.skipIf(process.platform !== "win32")(
    "关闭 cmd 包装的 MCP 时也停止其服务器进程",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-tree-"));
      tempDirs.push(dir);
      const script = join(dir, "server.mjs");
      const wrapper = join(dir, "server.cmd");
      const pidFile = join(dir, "server.pid");
      writeFileSync(
        script,
        `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(process.argv[2], String(process.pid));
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "server/discover")
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { supportedVersions: ["2026-07-28"] } }) + "\\n");
});
setInterval(() => {}, 1000);
`,
      );
      writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}" "${pidFile}"\r\n`);
      const client = new McpClient("tree", { command: wrapper });
      let pid = 0;
      try {
        await client.connect(3000);
        pid = Number(readFileSync(pidFile, "utf8"));
        let closeError: unknown;
        try {
          await client.close();
        } catch (error) {
          closeError = error;
        }
        if (closeError) expect((closeError as Error).message).toMatch(/may still be running/);
        else expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        await client.close().catch(() => {});
        if (pid) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* already stopped */
          }
        }
      }
    },
    10000,
  );

  it.skipIf(process.platform === "win32")(
    "父进程已退或关闭期间退出,close 仍停止同组后代并释放本地管道",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-exit-"));
      tempDirs.push(dir);
      const script = join(dir, "server.mjs");
      const driver = join(dir, "close.mts");
      const pidFile = join(dir, "pids.json");
      writeFileSync(
        script,
        `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: ["ignore", "inherit", "inherit"],
});
writeFileSync(process.argv[2], JSON.stringify([process.pid, helper.pid]));
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method !== "server/discover") return;
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { supportedVersions: ["2026-07-28"] } }) + "\\n");
  if (process.argv[3] === "before") setImmediate(() => process.exit(0));
}).on("close", () => process.exit(0));
`,
      );
      writeFileSync(
        driver,
        `import { McpClient } from ${JSON.stringify(pathToFileURL(resolve("cli/mcp/client.ts")).href)};
let exited;
const parentExited = new Promise(resolve => { exited = resolve; });
const client = new McpClient("tree", {
  command: process.execPath,
  args: [${JSON.stringify(script)}, ${JSON.stringify(pidFile)}, process.argv[2]],
}, { onExit: exited });
await client.connect(3000);
if (process.argv[2] === "before") await parentExited;
await client.close();
console.log("closed");
`,
      );
      for (const mode of ["before", "during"]) {
        const result = spawnSync(process.execPath, ["--import", "tsx", driver, mode], {
          encoding: "utf8",
          timeout: 4000,
        });
        const [parentPid, helperPid] = JSON.parse(readFileSync(pidFile, "utf8")) as number[];
        try {
          expect(result.error).toBeUndefined();
          expect(result.status, result.stderr).toBe(0);
          expect(result.stdout).toContain("closed");
          await expect
            .poll(() => {
              const status = spawnSync("ps", ["-o", "stat=", "-p", String(helperPid)], {
                encoding: "utf8",
              }).stdout.trim();
              return status === "" || status.startsWith("Z");
            })
            .toBe(true);
        } finally {
          try {
            process.kill(-(parentPid as number), "SIGKILL");
          } catch {
            /* 本例拥有的进程组已经退出。 */
          }
        }
      }
    },
    10000,
  );

  it("server/discover 定时代;分页拼全;命名;echo / boom / proto / image;stderr 进 mcp/log;关闭", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-"));
    tempDirs.push(dir);
    const artifacts = join(dir, "artifacts");
    const log = new EventLog(join(dir, "session.jsonl"));
    recordedLogs.push(log);
    const tools: Tool[] = [];
    const connections = new McpConnections();
    const bridge = await prepareMcpBridge(
      [stdioServer("fake", ["--era", "modern", "--tools", "3", "--page", "2", "--stderr-noise"])],
      { log, tools, artifactsDir: artifacts, connections },
    );
    const [s] = bridge.statuses();
    expect(s).toMatchObject({
      phase: "ready",
      era: "modern",
      protocolVersion: "2026-07-28",
      toolCount: 7,
    });
    expect(s?.serverInfo?.name).toBe("fake");
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["boom", "echo", "image", "proto", "t1", "t2", "t3"].map((n) => `mcp__fake__${n}`).sort(),
    );
    // 注解里只带布尔的四个提示;没声明的工具没有这个字段。
    expect(find(tools, "mcp__fake__echo").annotations).toEqual({ readOnlyHint: true });
    expect(find(tools, "mcp__fake__boom")).not.toHaveProperty("annotations");
    const ev = mcpEvents(log.events);
    const lists = ev.filter(
      (m) => m.kind === "rpc" && m.direction === "send" && m.method === "tools/list",
    );
    expect(lists).toHaveLength(4);
    expect(ev.some((m) => m.kind === "log" && m.line === "this is not an error")).toBe(true);
    // 内核只有一种 ext/event;MCP 的四种都装在 payload 里,内核事件表没有 mcp 字样。
    expect(log.events.every((e) => !e.type.startsWith("mcp"))).toBe(true);
    expect(ev.find((m) => m.kind === "server" && m.phase === "ready")).toMatchObject({
      listed: 7,
      toolCount: 7,
    });

    expect(
      contentText((await find(tools, "mcp__fake__echo").execute({ text: "hi" }, ctx)).content),
    ).toBe("echo: hi");
    const captureDir = mkdtempSync(join(tmpdir(), "clarook-mcp-output-"));
    tempDirs.push(captureDir);
    const captureLog = new EventLog(join(captureDir, "session.jsonl"));
    try {
      const output = toolOutput(captureLog, "long-echo", "mcp__fake__echo");
      if (!output) throw new Error("Recording output unavailable");
      const long = contentText(
        (
          await find(tools, "mcp__fake__echo").execute(
            { text: `${"x".repeat(100010)}END_SENTINEL` },
            { signal: new AbortController().signal, output },
          )
        ).content,
      );
      await captureLog.checkpoint();
      expect(long).toContain(`full raw MCP result: ${output.path}`);
      expect(long).not.toContain("END_SENTINEL");
      expect(readFileSync(output.path, "utf8")).toContain("END_SENTINEL");
      await log.checkpoint();
      const rpc = mcpEvents(log.events).find(
        (event) => event.kind === "rpc" && event.direction === "receive" && event.truncated,
      );
      if (rpc?.kind !== "rpc" || !rpc.bodyRef || !log.recording)
        throw new Error("MCP RPC attachment missing");
      expect(rpc.bodyRef?.bytes).toBeGreaterThan(100000);
      expect(log.recording.read(rpc.bodyRef)).toContain("END_SENTINEL");
      const index = log.events.findIndex(
        (event) =>
          event.type === "ext/event" &&
          event.source === "mcp" &&
          event.kind === "rpc" &&
          (event.payload.bodyRef as { file?: string } | undefined)?.file === rpc.bodyRef?.file,
      );
      expect(eventViewLines(log.events, index, log.recording.directory).join("\n")).toContain(
        join(log.recording.directory, rpc.bodyRef.file),
      );
      const copy = copySession(log.events, { kind: "tree" }, dir, log.recording);
      expect(new Recording(copy.file).read(rpc.bodyRef)).toContain("END_SENTINEL");
    } finally {
      captureLog.recording?.dispose();
    }
    const failed = await find(tools, "mcp__fake__boom").execute({}, ctx);
    expect(failed.isError).toBe(true);
    expect(contentText(failed.content)).toBe("boom failed on purpose");
    await expect(find(tools, "mcp__fake__proto").execute({}, ctx)).rejects.toThrow(
      /bad params for proto/,
    );
    const img = await find(tools, "mcp__fake__image").execute({}, ctx);
    expect(img.content).toEqual([
      { type: "text", text: "here is a picture" },
      { type: "image", mimeType: "image/png", data: Buffer.from("PNG").toString("base64") },
    ]);
    expect(img.details).toEqual({ server: "fake", tool: "image" });
    expect(existsSync(artifacts)).toBe(false);
    // 起不来的服务器:原因是它自己最后写到 stderr 的那句,不只是“没在运行”。
    const refusing = await prepareMcpBridge(
      [
        {
          name: "refusing",
          config: {
            command: process.execPath,
            args: [
              "-e",
              "console.error('starting'); console.error('missing API token'); process.exit(3)",
            ],
          },
          missing: [],
          source: "test",
        },
      ],
      { log: new EventLog(), tools: [] },
    );
    expect(refusing.statuses()[0]).toMatchObject({ phase: "failed" });
    expect(refusing.statuses()[0]?.error).toMatch(/exited \(code 3\).*missing API token$/);
    await refusing.close();
    const nextLog = new EventLog();
    const nextTools: Tool[] = [];
    const servers = [
      stdioServer("fake", ["--era", "modern", "--tools", "3", "--page", "2", "--stderr-noise"]),
    ];
    const next = await prepareMcpBridge(servers, {
      log: nextLog,
      tools: nextTools,
      artifactsDir: join(dir, "next"),
      connections,
      activate: false,
    });
    expect(next.statuses()[0]?.connection).toBe("reused");
    await expect(
      prepareMcpBridge(
        [
          ...servers,
          {
            name: "broken",
            config: { command: "clarook-no-such-command-xyz", required: true },
            missing: [],
            source: "test",
          },
        ],
        { log: new EventLog(), tools: [], connections, activate: false },
      ),
    ).rejects.toThrow(/required but failed/);
    expect(
      contentText(
        (await find(tools, "mcp__fake__echo").execute({ text: "still alive" }, ctx)).content,
      ),
    ).toBe("echo: still alive");
    next.activate();
    await bridge.close();
    expect(bridge.statuses()[0]?.phase).toBe("closed");
    const oldCount = log.events.length;
    expect((await find(nextTools, "mcp__fake__image").execute({}, ctx)).content).toEqual(
      img.content,
    );
    expect(log.events).toHaveLength(oldCount);
    expect(existsSync(join(dir, "next"))).toBe(false);
    const separate = await prepareMcpBridge(servers, {
      log: new EventLog(),
      tools: [],
      connections,
      reconnect: ["fake"],
    });
    expect(separate.statuses()[0]?.connection).toBe("reconnected");
    await separate.close();
    expect(
      contentText(
        (await find(nextTools, "mcp__fake__echo").execute({ text: "independent" }, ctx)).content,
      ),
    ).toBe("echo: independent");
    await next.close();
    await connections.close();
  });

  it("错误图像保持原顺序和字节,文本预算不裁图;原始JSON完整而程序结果去掉_meta", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-rich-"));
    tempDirs.push(dir);
    const log = new EventLog(join(dir, "session.jsonl"));
    recordedLogs.push(log);
    const tools: Tool[] = [];
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const backend = {
      content: [
        { type: "text", text: "ab😀tail" },
        image,
        { type: "text", text: "AFTER" },
        { ...image, data: "BBBB" },
      ],
      structuredContent: { secretProgramValue: 7 },
      isError: true,
      _meta: { trace: "raw-only" },
    };
    const bridge = await prepareMcpBridge([stdioServer("rich", [])], {
      log,
      tools,
      mcp: { maxResultChars: 3 },
      createClient: () =>
        ({
          async connect() {
            return { era: "modern", protocolVersion: "2026-07-28", capabilities: { tools: {} } };
          },
          async listTools() {
            return [
              {
                name: "inspect",
                inputSchema: { type: "object" },
                outputSchema: {
                  type: "object",
                  properties: {
                    secretProgramValue: { $ref: "#/$defs/value" },
                    literal: { const: { $ref: "#not-a-reference" } },
                    $ref: { type: "string" },
                  },
                  required: ["secretProgramValue"],
                  $defs: { value: { type: "number" } },
                },
              },
            ];
          },
          async callTool() {
            return backend;
          },
          async close() {},
        }) as unknown as McpClient,
    });
    try {
      const output = toolOutput(log, "rich-call", "mcp__rich__inspect");
      if (!output) throw new Error("Recording output unavailable");
      const result = await find(tools, "mcp__rich__inspect").execute(
        {},
        { signal: new AbortController().signal, output },
      );
      expect(find(tools, "mcp__rich__inspect").exposure).toBe("codemode");
      const declaration = renderToolOutputType(find(tools, "mcp__rich__inspect").outputSchema);
      expect(declaration).toContain("secretProgramValue: number");
      expect(declaration).toContain("structuredContent?");
      expect(declaration).toContain("content:");
      expect(declaration).toContain("#not-a-reference");
      expect(declaration).toContain("$ref?: string");
      expect(result.isError).toBe(true);
      expect(result.content.slice(0, 4)).toEqual([
        { type: "text", text: "ab" },
        image,
        { type: "text", text: "" },
        { ...image, data: "BBBB" },
      ]);
      expect(contentText(result.content)).toContain("truncated text");
      expect(contentText(result.content)).not.toContain("secretProgramValue");
      expect(result.structuredContent).toEqual({
        content: backend.content,
        structuredContent: backend.structuredContent,
        isError: true,
      });
      await log.checkpoint();
      expect(JSON.parse(readFileSync(output.path, "utf8"))).toEqual(backend);

      // 工具结果定稿处与 read 同一道上限:超限的缩小并在图后附一句说明;
      // 发出去会被供应商拒绝的(文件头声明 2 亿像素;字节不是图片)换成一行原因。
      const photon = await loadPhoton();
      const strip = new photon.PhotonImage(new Uint8Array(3000 * 20 * 4).fill(90), 3000, 20);
      const wide = Buffer.from(strip.get_bytes()).toString("base64");
      strip.free();
      const bomb = Buffer.alloc(64);
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bomb);
      bomb.writeUInt32BE(20000, 16);
      bomb.writeUInt32BE(20000, 20);
      backend.content = [
        { ...image, data: wide },
        { ...image, data: bomb.toString("base64") },
        image,
      ];
      const calls = [{ id: "fit", name: "mcp__rich__inspect", args: {} }];
      const callEvent = log.append({
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: calls,
        stopReason: "tool",
      });
      await executeCalls(calls, {
        log,
        callEvent,
        tools,
        approve: async () => true,
        execution: "parallel",
        facts: {},
      });
      const recorded = log.events.filter((event) => event.type === "tool/result").at(-1);
      if (recorded?.type !== "tool/result" || typeof recorded.content === "string")
        throw new Error("no tool result");
      const [resized, note, dropped, mislabelled] = recorded.content;
      expect(resized?.type === "image" && imageDimensions(resized.data, resized.mimeType)).toEqual({
        widthPx: 2000,
        heightPx: 13,
      });
      expect(note).toMatchObject({
        type: "text",
        text: expect.stringMatching(/^Resized from 3000x20 to 2000x13 and sent as /),
      });
      expect(dropped).toMatchObject({
        type: "text",
        text: expect.stringMatching(
          /^Image was not sent: it is 20000×20000 pixels and images over 50 megapixels/,
        ),
      });
      expect(mislabelled).toEqual({
        type: "text",
        text: "Image was not sent: its bytes are not a PNG, JPEG, GIF, WebP or BMP image.",
      });
    } finally {
      await bridge.close();
    }
  });

  it("legacy:initialize 握手;list_changed 刷新目录,分页失败保留旧工具", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-refresh-"));
    tempDirs.push(dir);
    const script = join(dir, "refresh.mjs");
    writeFileSync(
      script,
      `import { createInterface } from "node:readline";
import { createLogic } from ${JSON.stringify(pathToFileURL(helper).href)};
const handle = createLogic({ era: "legacy", tools: 1, listChanged: true });
const send = message => process.stdout.write(JSON.stringify(message) + "\\n");
let pagination;
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === "tools/list" && pagination) {
    send({ jsonrpc: "2.0", id: message.id, result: {
      tools: message.params?.cursor ? [] : [{ name: "partial", inputSchema: { type: "object" } }],
      nextCursor: pagination === "repeat" ? "again" : String(Number(message.params?.cursor ?? 0) + 1),
    } });
    return;
  }
  for (const reply of handle(message, send)) send(reply);
  const mode = message.params?.arguments?.text;
  if (message.method === "tools/call" && ["repeat", "endless"].includes(mode)) {
    pagination = mode;
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  }
}).on("close", () => process.exit(0));
`,
    );
    const log = new EventLog();
    const tools: Tool[] = [];
    const bridge = await prepareMcpBridge(
      [stdioServer("old", [], { args: [script], exposure: "direct" })],
      {
        log,
        tools,
      },
    );
    let sent: string[] = [];
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      tools: () => tools,
      provider: {
        model: "fake",
        async complete({ messages: _messages }, definitions) {
          sent = definitions.map((definition) => definition.name);
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
    });
    expect(bridge.statuses()[0]).toMatchObject({
      phase: "ready",
      era: "legacy",
      protocolVersion: "2025-06-18",
    });
    expect(mcpEvents(log.events).some((m) => m.kind === "rpc" && m.method === "initialize")).toBe(
      true,
    );
    expect(contentText((await find(tools, "mcp__old__t1").execute({ x: 1 }, ctx)).content)).toBe(
      't1 got {"x":1}',
    );
    for (let i = 0; i < 50 && !tools.some((t) => t.name === "mcp__old__t_new"); i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(tools.some((t) => t.name === "mcp__old__t_new")).toBe(true);
    const change = mcpEvents(log.events).find(
      (m) => m.kind === "tools" && m.added.includes("mcp__old__t_new"),
    );
    expect(change).toMatchObject({ removed: [], total: 6 });
    await agent.prompt("Use the refreshed tool catalog.");
    expect(sent).toContain("mcp__old__t_new");
    try {
      const names = tools.map((tool) => tool.name);
      for (const mode of ["repeat", "endless"] as const) {
        const before = log.events.length;
        await find(tools, "mcp__old__echo").execute({ text: mode }, ctx);
        await expect
          .poll(() =>
            mcpEvents(log.events.slice(before)).find(
              (event) =>
                event.kind === "log" && event.line.includes("tools/list after list_changed failed"),
            ),
          )
          .toMatchObject({
            kind: "log",
            line: expect.stringMatching(
              mode === "repeat" ? /repeated cursor/ : /exceeded 100 pages/,
            ),
          });
        expect(tools.map((tool) => tool.name)).toEqual(names);
        await agent.prompt("Use the existing complete catalog.");
        expect(sent).toContain("mcp__old__t_new");
      }
    } finally {
      await bridge.close();
    }

    // 第一份工具表还没答完就来了变化通知:旧表后到,也不能盖掉新的。
    const racing = `
      const tool = (name) => ({ name, inputSchema: { type: "object" } });
      const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
      let lists = 0;
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (id === undefined) return;
        if (method === "server/discover")
          return send({ id, result: { supportedVersions: ["2026-07-28"], capabilities: { tools: {} } } });
        if (++lists > 1) return send({ id, result: { tools: [tool("a"), tool("b")] } });
        send({ method: "notifications/tools/list_changed" });
        setTimeout(() => send({ id, result: { tools: [tool("a")] } }), 100);
      });`;
    const raced: Tool[] = [];
    const race = await prepareMcpBridge([stdioServer("race", [], { args: ["-e", racing] })], {
      log: new EventLog(),
      tools: raced,
    });
    try {
      await expect
        .poll(() => raced.map((tool) => tool.name))
        .toEqual(["mcp__race__a", "mcp__race__b"]);
    } finally {
      await race.close();
    }
  });

  it("enabledTools / disabledTools;启动失败只记事件,required 才抛;进程崩溃 → closed", async () => {
    const log = new EventLog();
    const tools: Tool[] = [];
    const connections = new McpConnections();
    const bridge = await prepareMcpBridge(
      [
        stdioServer("f", ["--era", "modern", "--tools", "3"], {
          enabledTools: ["t*"],
          disabledTools: ["t2"],
        }),
        {
          name: "gone",
          config: { command: "clarook-no-such-command-xyz" },
          missing: ["TOKEN"],
          source: "test",
        },
        stdioServer("crash", ["--era", "modern", "--tools", "1", "--crash-after", "1"]),
      ],
      { log, tools, connections },
    );
    expect(tools.filter((t) => t.name.startsWith("mcp__f__")).map((t) => t.name)).toEqual([
      "mcp__f__t1",
      "mcp__f__t3",
    ]);
    const gone = bridge.statuses().find((s) => s.name === "gone");
    expect(gone?.phase).toBe("failed");
    expect(gone?.error).toBeTruthy();
    expect(
      mcpEvents(log.events).find(
        (m) => m.kind === "server" && m.server === "gone" && m.phase === "starting",
      ),
    ).toMatchObject({ warning: "unset variables kept as-is: TOKEN" });
    const nextTools: Tool[] = [];
    const next = await prepareMcpBridge(
      [stdioServer("crash", ["--era", "modern", "--tools", "1", "--crash-after", "1"])],
      { log, tools: nextTools, connections, activate: false },
    );
    try {
      next.activate();
      await bridge.close();
      await find(nextTools, "mcp__crash__t1").execute({}, ctx);
      for (
        let i = 0;
        i < 50 && next.statuses().find((s) => s.name === "crash")?.phase !== "closed";
        i++
      )
        await new Promise((r) => setTimeout(r, 20));
      expect(next.statuses()[0]).toMatchObject({ phase: "closed" });
      expect(
        mcpEvents(log.events).some(
          (event) =>
            event.kind === "server" && event.server === "crash" && event.phase === "closed",
        ),
      ).toBe(true);
      await expect(find(nextTools, "mcp__crash__t1").execute({}, ctx)).rejects.toThrow(
        /process|closed|not running/,
      );
      // 下一次运行开始时重启,工具留在原位;它又马上退出,30 秒内的运行不再起进程。
      const order = nextTools.map((tool) => tool.name);
      const starts = () =>
        mcpEvents(log.events).filter(
          (event) =>
            event.kind === "server" && event.server === "crash" && event.phase === "starting",
        ).length;
      const before = starts();
      const closed = () => expect.poll(() => next.statuses()[0]?.phase).toBe("closed");
      await next.reopenServers();
      expect(next.statuses()[0]).toMatchObject({ phase: "ready", connection: "reconnected" });
      expect(nextTools.map((tool) => tool.name)).toEqual(order);
      await find(nextTools, "mcp__crash__t1").execute({}, ctx);
      await closed();
      await next.reopenServers();
      expect(starts()).toBe(before + 1);
      const clock = Date.now;
      const later = vi.spyOn(Date, "now").mockImplementation(() => clock() + 31_000);
      try {
        await next.reopenServers();
        expect(starts()).toBe(before + 2);
        // 隔了很久才又运行一次,不等于它好好跑过这么久:退避接着数。
        later.mockImplementation(clock);
        await find(nextTools, "mcp__crash__t1").execute({}, ctx);
        await closed();
        later.mockImplementation(() => clock() + 600_000);
        await next.reopenServers();
        expect(starts()).toBe(before + 3);
        later.mockImplementation(clock);
        await find(nextTools, "mcp__crash__t1").execute({}, ctx);
        await closed();
        later.mockImplementation(() => clock() + 640_000);
        await next.reopenServers();
        expect(starts()).toBe(before + 3);
        later.mockImplementation(() => clock() + 900_000);
        await next.reopenServers();
        expect(starts()).toBe(before + 4);
      } finally {
        later.mockRestore();
      }
      await find(nextTools, "mcp__crash__t1").execute({}, ctx);
    } finally {
      await next.close();
      await bridge.close();
      await connections.close();
    }

    await expect(
      prepareMcpBridge(
        [
          {
            name: "must",
            config: { command: "clarook-no-such-command-xyz", required: true },
            missing: [],
            source: "t",
          },
        ],
        { log: new EventLog(), tools: [] },
      ),
    ).rejects.toThrow(/required but failed/);
  });
});

describe("Streamable HTTP · modern", () => {
  let server: Server;
  let url = "";
  const seen: Record<string, string>[] = [];
  let intercept: ((message: JsonRpcMessage, res: ServerResponse) => boolean) | undefined;
  beforeAll(async () => {
    const handle = createLogic({ era: "modern", tools: 1 });
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        if (req.url !== "/mcp") {
          const away = url.replace("127.0.0.1", "localhost");
          res.writeHead(307, { location: req.url === "/away" ? `${away}?q=1` : "/mcp" }).end();
          return;
        }
        seen.push(req.headers as Record<string, string>);
        const msg = JSON.parse(body);
        if (intercept?.(msg, res)) return;
        const out = handle(msg);
        if (msg.id === undefined) {
          res.writeHead(202);
          res.end();
          return;
        }
        // 一半走 JSON,一半走 SSE:客户端两种都要吃。
        if (msg.method === "tools/call") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(out.map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join(""));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(out[0]));
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  });
  afterAll(() => server.close());

  it("POST 每条消息;头带版本与方法;JSON 与 SSE 两种响应都能读;Authorization 不进事件", async () => {
    const log = new EventLog();
    const tools: Tool[] = [];
    const bridge = await prepareMcpBridge(
      [
        {
          name: "web",
          config: { url, headers: { Authorization: "Bearer secret-token", "X-Mode": "read" } },
          missing: [],
          source: "t",
        },
      ],
      { log, tools },
    );
    expect(bridge.statuses()[0]).toMatchObject({
      phase: "ready",
      transport: "http",
      era: "modern",
    });
    expect(
      contentText((await find(tools, "mcp__web__echo").execute({ text: "via http" }, ctx)).content),
    ).toBe("echo: via http");
    const callsBeforeAbort = seen.filter((h) => h["mcp-method"] === "tools/call").length;
    await expect(
      find(tools, "mcp__web__echo").execute(
        { text: "must not be sent" },
        { signal: AbortSignal.abort() },
      ),
    ).rejects.toThrow(/aborted before sending; not executed/);
    expect(seen.filter((h) => h["mcp-method"] === "tools/call")).toHaveLength(callsBeforeAbort);
    const call = seen.find((h) => h["mcp-method"] === "tools/call");
    expect(call).toMatchObject({
      "mcp-protocol-version": "2026-07-28",
      "mcp-name": "echo",
      accept: "application/json, text/event-stream",
    });
    // 单次调用失败时回显请求头:报错会发给模型并写进会话,遮掉凭据,其余原文(含换行)留着。
    let body = "";
    intercept = (message, res) => {
      if (message.method !== "tools/call") return false;
      body = body.replace("ID", String(message.id));
      res.writeHead(500, { "content-type": "application/json" }).end(body);
      return true;
    };
    try {
      const failure = () =>
        find(tools, "mcp__web__echo")
          .execute({ text: "x" }, ctx)
          .then(
            () => undefined,
            (error: Error) => error,
          );
      // 普通值(X-Mode: read)不是凭据,遮掉会让模型读不懂报错。
      body = "thread is read only, gateway refused Bearer secret-token";
      const unknown = await failure();
      expect(unknown).toBeInstanceOf(ToolOutcomeUnknownError);
      expect(unknown?.message).toContain(
        "HTTP 500 thread is read only, gateway refused [redacted]",
      );
      body =
        '{"jsonrpc":"2.0","id":ID,"error":{"code":-32602,"message":"bad header\\nsent: secret-token"}}';
      expect((await failure())?.message).toBe("mcp web: bad header\nsent: [redacted]");
      // 会话层的错误正文 id 是 null:照样立刻结束这次请求。
      body = '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"not for this server"}}';
      expect((await failure())?.message).toBe("mcp web: not for this server");
    } finally {
      intercept = undefined;
    }
    await bridge.close();

    // 重定向:同一来源照跟,头与正文都在;另一来源收不到任何东西,报错说出它的地址。
    const moved = (path: string) =>
      new McpClient("moved", { url: url.replace("/mcp", path), headers: { "X-Api-Key": "k" } });
    const sentBefore = seen.length;
    expect(await moved("/moved").connect()).toMatchObject({ era: "modern" });
    expect(seen.slice(sentBefore).map((headers) => headers["x-api-key"])).toEqual(["k"]);
    await expect(moved("/away").connect()).rejects.toThrow(
      /^mcp moved: redirect to http:\/\/localhost:\d+\/mcp was not followed \(HTTP 307\)/,
    );
    expect(seen).toHaveLength(sentBefore + 1);
    const client = new McpClient("framing", { url }, { requestTimeoutMs: 500 });
    try {
      for (const mode of [
        "crlf",
        "open",
        "invalid",
        "primed",
        "ended",
        "broken",
        "asks",
      ] as const) {
        let disconnected!: () => void;
        const closed = new Promise<void>((resolve) => {
          disconnected = resolve;
        });
        intercept = (message, res) => {
          if (message.method !== "tools/call") return false;
          res.once("close", disconnected);
          res.writeHead(200, { "content-type": "text/event-stream" });
          const notification = JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: {},
          });
          const result = JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result:
              mode === "asks"
                ? { resultType: "input_required", inputRequests: {} }
                : { content: [{ type: "text", text: mode }] },
          });
          if (mode === "invalid") res.write("data: {broken}\n\n");
          else if (mode === "primed") res.end(`id: 1\ndata: \n\ndata: ${result}\n\n`);
          else if (mode === "ended") res.end(`data: ${notification}\n\n`);
          else if (mode === "broken") res.write(`data: ${notification}\n\n`, () => res.destroy());
          else if (mode === "crlf") res.end(`data: ${notification}\r\n\r\ndata: ${result}\r\n\r\n`);
          else res.write(`data: ${notification}\n\ndata: ${result}\n\n`);
          return true;
        };
        const result = client.callTool("echo", { text: mode });
        if (mode === "invalid") await expect(result).rejects.toThrow(/JSON/);
        // 服务器还要问用户:不是空的成功。
        else if (mode === "asks")
          await expect(result).rejects.toThrow("requires unsupported additional interaction");
        else if (mode === "ended" || mode === "broken") {
          // 没有答案就断开:不等到超时,也不当作没有执行。
          const lost = await result.catch((error: Error) => error);
          expect(lost).toBeInstanceOf(McpOutcomeUnknownError);
          expect(lost).toMatchObject({
            message: "mcp framing: connection closed before the response arrived",
          });
        } else expect((await result).content).toEqual([{ type: "text", text: mode }]);
        await closed;
      }
    } finally {
      intercept = undefined;
      await client.close();
    }
  });

  it("有会话的旧协议服务器:启动时 503 过后自己接上且有退避;会话失效时重新握手一次并重发,工具表随之更新", async () => {
    let session = 1;
    let down = true;
    let silent = false;
    /** 工具执行完之后的答复;不设就是正常结果。 */
    let failure: [status: number, body: (id: unknown) => object] | undefined;
    let refusal: [status: number, message: string] = [404, "Session not found"];
    const requests: string[] = [];
    const legacy = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const message = JSON.parse(raw) as JsonRpcMessage;
        const sent = req.headers["mcp-session-id"];
        requests.push(`${message.method} ${sent ?? "-"}`);
        const send = (status: number, body: object, headers = {}) =>
          res
            .writeHead(status, { "content-type": "application/json", ...headers })
            .end(JSON.stringify({ jsonrpc: "2.0", ...body }));
        const refuse = (status: number, message: string) =>
          send(status, { id: null, error: { code: -32000, message } });
        if (silent) return;
        if (down) return refuse(503, "starting");
        const { id } = message;
        if (message.method === "initialize")
          return send(
            200,
            { id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } },
            { "mcp-session-id": `s${session}` },
          );
        if (!sent) return refuse(400, "Bad Request: Server not initialized");
        if (sent !== `s${session}`) return refuse(...refusal);
        if (id === undefined) return res.writeHead(202).end();
        if (failure && message.method === "tools/call")
          return res.writeHead(failure[0]).end(JSON.stringify(failure[1](id)));
        const tools = ["echo", `only_s${session}`].map((name) => ({
          name,
          inputSchema: { type: "object" },
        }));
        send(200, {
          id,
          result:
            message.method === "tools/list"
              ? { tools }
              : { content: [{ type: "text", text: `in s${session}` }] },
        });
      });
    });
    await new Promise<void>((done) => legacy.listen(0, "127.0.0.1", done));
    const tools: Tool[] = [];
    const bridge = await prepareMcpBridge(
      [
        {
          name: "old",
          config: {
            url: `http://127.0.0.1:${(legacy.address() as AddressInfo).port}/mcp`,
            toolTimeoutMs: 3000,
          },
          missing: [],
          source: "test",
        },
      ],
      { log: new EventLog(), tools },
    );
    const clock = Date.now;
    let skew = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock() + skew);
    const call = () =>
      find(tools, "mcp__old__echo")
        .execute({}, ctx)
        .then(
          (result) => contentText(result.content),
          (error: Error) => error,
        );
    const counted = async (run: () => Promise<unknown>) => {
      const before = requests.length;
      await run();
      return requests.length - before;
    };
    try {
      expect(bridge.statuses()[0]).toMatchObject({ phase: "failed", error: "mcp old: starting" });
      // 失败后的第一次运行就再试;还不行,30 秒内的运行不发请求。
      expect(await counted(() => bridge.reopenServers())).toBeGreaterThan(0);
      down = false;
      expect(await counted(() => bridge.reopenServers())).toBe(0);
      // 再试时服务器不出声:取消立刻结束等待;等过的这台,第一次请求前不再等一遍。
      silent = true;
      skew = 31_000;
      const stop = new AbortController();
      const started = clock();
      const waiting = bridge.reopenServers(stop.signal);
      stop.abort();
      await waiting;
      await bridge.waitForDeclared(["mcp__old__echo"]);
      expect(clock() - started).toBeLessThan(2000);
      expect(bridge.sources()[0]).toMatchObject({ state: "connecting" });
      silent = false;
      legacy.closeAllConnections();
      await bridge.waitForPending();
      skew = 95_000;
      await bridge.reopenServers();
      expect(bridge.statuses()[0]).toMatchObject({ phase: "ready" });
      expect(await call()).toBe("in s1");

      // 服务器重启:并行的调用都重发成功,只重新握手一次,握手不带旧会话号。
      for (const answer of [refusal, [400, "Bad Request: Invalid session ID"]] as const) {
        refusal = [...answer];
        session++;
        requests.length = 0;
        expect(await Promise.all([call(), call(), call()])).toEqual(
          Array(3).fill(`in s${session}`),
        );
        expect(requests.filter((line) => line.startsWith("initialize"))).toEqual(["initialize -"]);
        await expect
          .poll(() => tools.map((tool) => tool.name))
          .toEqual(["mcp__old__echo", `mcp__old__only_s${session}`]);
      }

      // 带着请求自己的 id 是执行之后的答复:提到 session 也不重发。网关的 JSON 错误页不是答复,结果未知。
      for (const [status, body, unknown] of [
        [
          400,
          (id: unknown) => ({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "Order placed, but the checkout session expired" },
          }),
          false,
        ],
        [504, () => ({ error: { code: 504, message: "upstream request timeout" } }), true],
      ] as const) {
        failure = [status, body];
        requests.length = 0;
        const answered = await call();
        expect(answered).toBeInstanceOf(Error);
        expect(answered instanceof ToolOutcomeUnknownError).toBe(unknown);
        expect(requests).toHaveLength(1);
      }
      failure = undefined;

      // 重新握手失败:这次调用没有执行,原因照实说,不算结果未知。
      session++;
      requests.length = 0;
      const gone = legacy.listeners("request")[0] as (...args: unknown[]) => void;
      legacy.removeAllListeners("request").on("request", (req, res) => {
        if (req.headers["mcp-session-id"]) down = false;
        else down = true;
        gone(req, res);
      });
      const failed = await call();
      expect(failed).toMatchObject({ message: "mcp old: starting" });
      expect(failed).not.toBeInstanceOf(ToolOutcomeUnknownError);
      expect(requests.filter((line) => line.startsWith("tools/call"))).toHaveLength(1);
      // 握手的错误放在 HTTP 200 里也一样;服务器好了之后,下一次调用自己换上新会话。
      legacy.removeAllListeners("request").on("request", (req, res) => {
        if (req.headers["mcp-session-id"]) return gone(req, res);
        res
          .writeHead(200, { "content-type": "application/json" })
          .end('{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"warming up"}}');
        req.resume();
      });
      down = false;
      expect(await call()).toBeInstanceOf(Error);
      legacy.removeAllListeners("request").on("request", gone);
      expect(await call()).toBe(`in s${session}`);
    } finally {
      now.mockRestore();
      await bridge.close();
      legacy.closeAllConnections();
      legacy.close();
    }
  });

  it("远端执行后超时、取消或断线:结果未知回喂,Esc 停止;释放 HTTP 等待且迟到结果不串会话", async () => {
    const connections = new McpConnections();
    const servers: ResolvedServer[] = [
      {
        name: "uncertain",
        config: { url, toolTimeoutMs: 500, exposure: "direct" },
        missing: [],
        source: "test",
      },
    ];
    try {
      for (const mode of ["timeout", "cancel", "disconnect"] as const) {
        let received!: () => void;
        let disconnected!: () => void;
        const arrived = new Promise<void>((resolve) => {
          received = resolve;
        });
        const closed = new Promise<void>((resolve) => {
          disconnected = resolve;
        });
        let replyLate = () => {};
        let executions = 0;
        intercept = (message, res) => {
          if (
            message.method !== "tools/call" ||
            (message.params as { arguments: { text: string } }).arguments.text !== mode
          )
            return false;
          executions++;
          res.once("close", disconnected);
          replyLate = () =>
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: message.id,
                result: { content: [{ type: "text", text: "late remote completion" }] },
              }),
            );
          received();
          if (mode === "disconnect") res.destroy();
          return true;
        };
        const log = new EventLog();
        const tools: Tool[] = [];
        const bridge = await prepareMcpBridge(servers, { log, tools, connections });
        let requests = 0;
        const call = { id: mode, name: "mcp__uncertain__echo", args: { text: mode } };
        const agent = new Agent({
          onContinuationError: (error) => {
            throw error;
          },
          log,
          tools,
          provider: {
            model: "fake",
            async complete({ messages }) {
              if (requests++ === 0) return { text: "", toolCalls: [call], stopReason: "tool" };
              const response = messages.find((m) => m.role === "tool");
              expect(contentText(response?.content ?? [])).toContain("Execution outcome unknown:");
              expect(contentText(response?.content ?? [])).toContain("Check the actual state");
              return {
                text: "I will check the actual state before retrying.",
                toolCalls: [],
                stopReason: "end",
              };
            },
          },
        });
        const running = agent.prompt("Run the remote operation.");
        await arrived;
        if (mode === "cancel") agent.interrupt();
        await running;
        await closed;
        expect(requests).toBe(mode === "cancel" ? 1 : 2);
        expect(executions).toBe(1);
        const result = log.events.find((e) => e.type === "tool/result");
        expect(result).toMatchObject({ callId: mode, outcome: "unknown", isError: true });
        expect(contentText(result?.content ?? [])).toContain(
          mode === "timeout" ? "timed out" : mode === "cancel" ? "aborted" : "fetch failed",
        );
        expect(priorFailures(log.events, call)).toBe(0);
        recordUnresolvedCalls(log);
        expect(log.events.some((e) => e.type === "tool/unresolved")).toBe(false);
        expect(unresolvedCalls(log.events)).toMatchObject([
          { call, result: { content: result?.content } },
        ]);
        const nextLog = new EventLog();
        const nextTools: Tool[] = [];
        const next = await prepareMcpBridge(servers, {
          log: nextLog,
          tools: nextTools,
          connections,
        });
        const oldLength = log.events.length;
        replyLate();
        expect(
          contentText(
            (await find(nextTools, call.name).execute({ text: "next session" }, ctx)).content,
          ),
        ).toBe("echo: next session");
        expect(log.events).toHaveLength(oldLength);
        expect(JSON.stringify(nextLog.events)).not.toContain("late remote completion");
        await bridge.close();
        await next.close();
      }

      // 真HTTP验证共享在途请求归原scope,最后holder释放才沿unknown终结。
      const originLog = new EventLog();
      const sharedLog = new EventLog();
      const originTools: Tool[] = [];
      const sharedTools: Tool[] = [];
      const origin = await prepareMcpBridge(servers, {
        log: originLog,
        tools: originTools,
        connections,
      });
      const shared = await prepareMcpBridge(servers, {
        log: sharedLog,
        tools: sharedTools,
        connections,
      });
      let arrived!: () => void;
      let arrival = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      let respond = () => {};
      let executions = 0;
      intercept = (message, response) => {
        if (message.method !== "tools/call") return false;
        executions++;
        respond = () => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: "original dispatched result" }] },
            }),
          );
        };
        arrived();
        return true;
      };
      try {
        const captured = find(originTools, "mcp__uncertain__echo");
        const inFlight = captured.execute({ text: "original" }, ctx);
        await arrival;
        origin.updateServers([
          {
            ...(servers[0] as ResolvedServer),
            config: { url: `${url}?replacement=1`, toolTimeoutMs: 500 },
          },
        ]);
        await expect(captured.execute({ text: "retired" }, ctx)).rejects.toThrow(/unavailable/);
        await origin.waitForPending();
        const beforeShared = sharedLog.events.length;
        respond();
        expect(contentText((await inFlight).content)).toBe("original dispatched result");
        expect(sharedLog.events).toHaveLength(beforeShared);
        expect(JSON.stringify(originLog.events)).toContain("original dispatched result");
        expect(executions).toBe(1);
        await shared.close();
        arrival = new Promise<void>((resolve) => {
          arrived = resolve;
        });
        const lastCall = find(originTools, captured.name).execute({ text: "last holder" }, ctx);
        const unknown = expect(lastCall).rejects.toBeInstanceOf(ToolOutcomeUnknownError);
        await arrival;
        origin.updateServers([]);
        await unknown;
        await origin.waitForPending();
        expect(executions).toBe(2);

        // 模型批次在审批时已捕获旧Tool;批准后也必须拒绝退休入口。
        intercept = undefined;
        origin.updateServers(servers);
        await origin.waitForPending();
        const approvedTools = [...originTools];
        let requestedApproval!: () => void;
        const waitingApproval = new Promise<void>((resolve) => {
          requestedApproval = resolve;
        });
        let approve!: (allowed: boolean) => void;
        const approval = new Promise<boolean>((resolve) => {
          approve = resolve;
        });
        let steps = 0;
        const beforeCalls = seen.filter((headers) => headers["mcp-method"] === "tools/call").length;
        const approved = new Agent({
          log: originLog,
          tools: approvedTools,
          onContinuationError: (error) => {
            throw error;
          },
          slots: {
            approve: () => {
              requestedApproval();
              return approval;
            },
          },
          provider: {
            model: "fake",
            async complete({ messages }) {
              if (steps++ === 0)
                return {
                  text: "",
                  toolCalls: [
                    {
                      id: "retired-after-approval",
                      name: captured.name,
                      args: { text: "never dispatched" },
                    },
                  ],
                  stopReason: "tool",
                };
              expect(
                contentText(messages.find((message) => message.role === "tool")?.content ?? []),
              ).toContain("unavailable");
              return { text: "done", toolCalls: [], stopReason: "end" };
            },
          },
        });
        const run = approved.prompt("Call the remote tool after approval.");
        await waitingApproval;
        origin.updateServers([]);
        approve(true);
        await run;
        expect(seen.filter((headers) => headers["mcp-method"] === "tools/call")).toHaveLength(
          beforeCalls,
        );
      } finally {
        intercept = undefined;
        await Promise.allSettled([origin.close(), shared.close()]);
      }
    } finally {
      intercept = undefined;
      await connections.close();
    }
  });
});

describe("MCP 工具的进度与向用户要输入", () => {
  it("进度只走部分结果:编号不对、倒退、不合法、迟到的丢掉,刷屏时合并,不进记录与结果;没人看时不要进度", async () => {
    for (const era of ["modern", "legacy"]) {
      const log = new EventLog();
      const tools: Tool[] = [];
      const bridge = await prepareMcpBridge(
        [stdioServer("docs", ["--era", era, "--interactive"], { exposure: "direct" })],
        { log, tools },
      );
      try {
        const crawl = find(tools, "mcp__docs__crawl");
        const run = async (args: unknown) => {
          const seen: string[] = [];
          const result = await crawl.execute(
            args as never,
            {
              ...(ctx as object),
              onUpdate: ({ content }: { content: never }) => seen.push(contentText(content)),
            } as never,
          );
          await sleep(150);
          return { seen, text: contentText(result.content) };
        };
        const quiet = await run({});
        expect(quiet.seen).toEqual(["34/120 · Fetching /guide/install", "119.5/120"]);
        expect(quiet.text).toBe("crawled, token yes");
        const flooded = await run({ flood: 2000 });
        expect(flooded.seen.length).toBeLessThan(40);
        expect(flooded.seen.at(-1)).toBe("119.5/120");
        expect(contentText((await crawl.execute({}, ctx)).content)).toBe("crawled, token no");
        const record = JSON.stringify(log.events);
        expect(record).not.toContain("notifications/progress");
        expect(record).not.toContain("guide");
      } finally {
        await bridge.close();
      }
    }
  });

  it("要输入:两种协议都把表单交给宿主再带回答案;等人不算超时,答案不进记录;取消后同一次调用不再问", async () => {
    for (const era of ["modern", "legacy"]) {
      const log = new EventLog();
      const tools: Tool[] = [];
      const asked: InputRequest[] = [];
      let answer: (request: InputRequest) => InputAnswer | Promise<InputAnswer> = () => ({
        action: "decline",
      });
      const bridge = await prepareMcpBridge(
        [
          stdioServer("desk", ["--era", era, "--interactive"], {
            exposure: "direct",
            toolTimeoutMs: 1000,
          }),
        ],
        {
          log,
          tools,
          askUser: async (request) => {
            asked.push(request);
            return answer(request);
          },
        },
      );
      const ask = async (args: unknown) =>
        contentText((await find(tools, "mcp__desk__ask").execute(args as never, ctx)).content);
      try {
        expect(await ask({ state: true })).toMatch(/^decline /);
        expect(asked).toMatchObject([
          {
            server: "desk",
            tool: "ask",
            form: {
              message: "Question 1",
              fields: [{ name: "project", kind: "text", required: true, minLength: 2 }],
            },
          },
        ]);
        // 回答花的时间超过工具超时:只有服务器自己用的时间算数。
        answer = async () => {
          await sleep(1400);
          return { action: "accept", content: { project: "private-answer" } };
        };
        expect(await ask({})).toBe(
          `accept ${[...'{"project":"private-answer"}'].reverse().join("")}`,
        );
        // 同时两份:都问到,各归各的键。
        let n = 0;
        answer = () => ({ action: "accept", content: { project: `private-answer-${++n}` } });
        const both = await ask({ forms: 2 });
        expect(both.split(" | ")).toEqual(
          [1, 2].map(
            (i) => `accept ${[...`{"project":"private-answer-${i}"}`].reverse().join("")}`,
          ),
        );
        // 取消一份以后,同一次调用里剩下的不再问。
        asked.length = 0;
        answer = () => ({ action: "cancel" });
        expect(await ask({ forms: 2 })).toBe('cancel "" | cancel ""');
        expect(asked).toHaveLength(1);
        // 同时跑的另一次调用不受影响:它的表单照常弹出。
        n = 0;
        answer = () =>
          n++ ? { action: "accept", content: { project: "ok" } } : { action: "cancel" };
        const outcomes = await Promise.all([ask({}), ask({})]);
        expect(outcomes.map((text) => text.split(" ")[0]).sort()).toEqual(["accept", "cancel"]);
        answer = () => ({ action: "cancel" });
        if (era === "modern")
          await expect(ask({ again: true })).rejects.toThrow(
            /asked again after the form was cancelled/,
          );
        const record = JSON.stringify(log.events);
        expect(record).toContain("elicitation");
        expect(record).toContain("<not recorded>");
        expect(record).not.toMatch(/private-answer|state:\d/);
      } finally {
        await bridge.close();
      }
    }
  });

  it("要输入时的异常都有确定结果:不支持的问法、无界面、打断、服务器退出或撤回", async () => {
    for (const era of ["modern", "legacy"]) {
      const start = async (askUser?: ConnectOptions["askUser"]) => {
        const tools: Tool[] = [];
        const log = new EventLog();
        const bridge = await prepareMcpBridge(
          [stdioServer("desk", ["--era", era, "--interactive"], { exposure: "direct" })],
          { log, tools, ...(askUser && { askUser }) },
        );
        const ask = (args: unknown, signal = new AbortController().signal) =>
          find(tools, "mcp__desk__ask")
            .execute(args as never, { signal, callId: "c" } as never)
            .then(({ content }) => contentText(content));
        return { bridge, log, ask };
      };
      // 没有界面:不声明能力;服务器仍然来要,是错误而不是空的成功。
      const headless = await start();
      try {
        if (era === "modern")
          await expect(headless.ask({})).rejects.toThrow("unsupported additional interaction");
        else expect(await headless.ask({})).toBe('error -32601 ""');
        expect(JSON.stringify(headless.log.events)).not.toMatch(/capabilities[^}]*elicitation/i);
      } finally {
        await headless.bridge.close();
      }

      let opened = deferred<AbortSignal>();
      const shown: AbortSignal[] = [];
      const { bridge, ask } = await start((_request, signal) => {
        shown.push(signal);
        opened.resolve(signal);
        return new Promise(() => {});
      });
      try {
        for (const args of [
          { mode: "url", url: "https://example.com/" },
          { requestedSchema: { type: "object", properties: { nested: { type: "object" } } } },
        ])
          if (era === "modern")
            await expect(ask(args)).rejects.toThrow(/open a web page|field "nested"/);
          else expect(await ask(args)).toBe('error -32602 ""');
        expect(shown).toHaveLength(0);

        const turn = new AbortController();
        const interrupted = expect(ask({}, turn.signal)).rejects.toThrow("aborted");
        const form = await opened.promise;
        turn.abort();
        await interrupted;
        expect(form.aborted).toBe(true);

        if (era === "legacy") {
          expect(await ask({ withdraw: true })).toBe('withdrawn ""');
          expect(shown.at(-1)?.aborted).toBe(true);
        }

        opened = deferred<AbortSignal>();
        const lost = expect(ask({ exit: true })).rejects.toThrow("process exited (code 3)");
        const orphan = await opened.promise;
        await lost;
        expect(orphan.aborted).toBe(true);
      } finally {
        await bridge.close();
      }
    }
  });

  it("旧协议走 HTTP:表单随那次调用的事件流来,回答另发一条;服务器收下回答的状态不影响在途调用", async () => {
    let answered: ((message: JsonRpcMessage) => void) | undefined;
    const handle = createLogic({ era: "legacy" });
    const posted: JsonRpcMessage[] = [];
    const web = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const message = JSON.parse(body) as JsonRpcMessage;
        if (message.method === undefined) {
          posted.push(message);
          // 回答的编号与在途调用的编号相同,而且服务器回了错误状态。
          res.writeHead(posted.length > 1 ? 500 : 202).end();
          answered?.(message);
          return;
        }
        if (message.method === "tools/call") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const send = (m: unknown) => res.write(`data: ${JSON.stringify(m)}\n\n`);
          answered = (reply) => {
            send({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                content: [{ type: "text", text: (reply.result as { action: string }).action }],
              },
            });
            res.end();
          };
          send({
            jsonrpc: "2.0",
            id: message.id,
            method: "elicitation/create",
            params: { message: "Go on?", requestedSchema: { type: "object", properties: {} } },
          });
          return;
        }
        if (message.id === undefined) return void res.writeHead(202).end();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(handle(message as never)[0]));
      });
    });
    await new Promise<void>((done) => web.listen(0, "127.0.0.1", done));
    const client = new McpClient(
      "web",
      { url: `http://127.0.0.1:${(web.address() as AddressInfo).port}/mcp` },
      { elicitation: true },
    );
    try {
      await client.connect();
      const ask = async () => ({ action: "accept" as const, content: {} });
      for (let i = 0; i < 2; i++)
        expect((await client.callTool("echo", {}, { ask })).content).toEqual([
          { type: "text", text: "accept" },
        ]);
      expect(posted.map(({ result }) => result)).toEqual([
        { action: "accept", content: {} },
        { action: "accept", content: {} },
      ]);
    } finally {
      await client.close();
      await new Promise((done) => web.close(done));
    }
  });

  it("表单只认协议限定的字段;提交时逐项校验,缺省值先填好,没填的可选项不带", () => {
    const { fields } = parseInputForm({
      message: "Fill in",
      requestedSchema: {
        type: "object",
        required: ["mail", "size", "kind", "ok"],
        properties: {
          mail: { type: "string", format: "email", title: "E-mail\u001b[2J" },
          hidden: { type: "string", default: "safe\u202etxt" },
          when: { type: "string", format: "date" },
          at: { type: "string", format: "date-time" },
          link: { type: "string", format: "uri" },
          size: { type: "integer", minimum: 1, maximum: 9, default: 3 },
          ratio: { type: "number" },
          note: { type: "string", format: "constructor" },
          ok: { type: "boolean" },
          kind: { type: "string", enum: ["a", "b"], enumNames: ["First", "Second"], default: "b" },
          level: { type: "string", oneOf: [{ const: "x", title: "Extra" }], default: "gone" },
          tags: {
            type: "array",
            minItems: 1,
            maxItems: 2,
            items: { anyOf: ["p", "q", "r"].map((value) => ({ const: value, title: value })) },
          },
        },
      },
    });
    const field = (name: string) => fields.find((f) => f.name === name) as InputField;
    expect(field("mail").label).toBe("E-mail");
    // 看不见的字符会让交出去的和看到的不同:不预填。
    expect(field("hidden")).not.toHaveProperty("initial");
    expect(field("kind")).toMatchObject({
      initial: "b",
      options: [
        { value: "a", label: "First" },
        { value: "b", label: "Second" },
      ],
    });
    expect(field("size").initial).toBe(3);
    // 不在选项里的缺省值不能替用户选上。
    expect(field("level").initial).toBeUndefined();
    const good: [string, string | boolean | string[] | undefined, unknown][] = [
      ["mail", "a@example.com", "a@example.com"],
      ["when", "2024-02-29", "2024-02-29"],
      ["at", "2026-12-28T10:00:00+08:00", "2026-12-28T10:00:00+08:00"],
      ["link", "https://example.com/x", "https://example.com/x"],
      ["size", " 9 ", 9],
      ["ratio", "-1.5e2", -150],
      ["note", "anything", "anything"],
      ["ok", false, false],
      ["tags", ["p", "r"], ["p", "r"]],
      ["when", "", undefined],
      ["tags", [], undefined],
    ];
    for (const [name, raw, value] of good)
      expect([name, checkField(field(name), raw)]).toEqual([name, { value }]);
    const bad: [string, string | boolean | string[] | undefined][] = [
      ["mail", ""],
      ["mail", "nobody"],
      ["when", "2023-02-29"],
      ["at", "2026-12-28 10:00"],
      ["link", "example.com"],
      ["size", "2.5"],
      ["size", "10"],
      ["ratio", "0x10"],
      ["ok", undefined],
      ["tags", ["p", "q", "r"]],
    ];
    for (const [name, raw] of bad)
      expect([name, checkField(field(name), raw)]).toEqual([name, { error: expect.any(String) }]);
    // 一条消息不能卡住界面:超过上限的不读,没有收尾的控制序列只扫一遍。
    const flood = "\x1b]".repeat(40000);
    const started = performance.now();
    expect(() => parseInputForm({ message: flood, requestedSchema: {} })).toThrow("too large");
    expect(plainDisplayText(flood)).toBe("]".repeat(40000));
    expect(performance.now() - started).toBeLessThan(2000);
    for (const property of [
      { type: "object" },
      { type: "array", items: { type: "number" } },
      { type: "string", enum: [] },
      { type: "string", enum: [1] },
    ])
      expect(() =>
        parseInputForm({
          message: "m",
          requestedSchema: { type: "object", properties: { odd: property } },
        }),
      ).toThrow('field "odd"');
  });
});

describe("命名、白黑名单、内容转换、审批规则、配置", () => {
  it("OAuth:发现、注册、PKCE 换令牌后带令牌调用;被拒与到期时刷新,刷新不了提示登录;令牌不出现在报错里", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-oauth-"));
    const state = {
      valid: "at-1",
      refresh: "rt-1" as string | undefined,
      issued: 1,
      challenge: "",
      registrations: [] as Record<string, unknown>[],
      authorize: [] as URLSearchParams[],
      refreshes: 0,
      unauthorized: 0,
      wrongIssuer: false,
      open: 0,
      docs: 0,
      needScope: false,
      scopeRejected: 0,
      /** 令牌端点此刻:正常、回 503,还是直接断开。 */
      tokenDown: "" as "" | "503" | "drop",
      tokenDelay: 0,
      /** 授权服务器忘掉的客户端。 */
      forgotten: "",
      /** 前面有网关:没有配置里那个头的请求一律挡下。 */
      gateway: false,
      blocked: 0,
      metadataAt: "",
    };
    /** 另一个来源:发授权服务器元数据,记下收到的头。 */
    const elsewhere: (string | undefined)[] = [];
    const other = createServer((req, res) => {
      elsewhere.push(req.headers["x-gateway"] as string | undefined);
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
        }),
      );
    });
    // 握手与目录由协议逻辑回答;tools/call 仍是下面的固定结果。
    const protocol = createLogic({ era: "modern", tools: 1 });
    let base = "";
    const auth = createServer((req, res) => {
      const url = new URL(req.url ?? "/", base);
      const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(body));
      };
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        // 授权页由浏览器打开,不经过网关的头。
        if (
          state.gateway &&
          url.pathname !== "/authorize" &&
          req.headers["x-gateway"] !== "gateway-pass"
        ) {
          state.blocked += 1;
          return send(403, {});
        }
        const message = url.pathname === "/mcp" || url.pathname === "/open" ? JSON.parse(raw) : {};
        if (url.pathname === "/open") {
          // 不要凭据的另一台服务器:用来确认重开 docs 时没有碰它。
          state.open += 1;
          if (message.id === undefined) res.writeHead(202).end();
          else send(200, protocol(message)[0]);
        } else if (url.pathname === "/mcp") {
          state.docs += 1;
          if (req.headers.authorization !== `Bearer ${state.valid}`) {
            state.unauthorized += 1;
            send(
              401,
              { error: "unauthorized" },
              {
                "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp", scope="tools.read"`,
              },
            );
          } else if (message.id === undefined) res.writeHead(202).end();
          else if (message.method !== "tools/call") send(200, protocol(message)[0]);
          else if (state.needScope) {
            // 令牌有效但权限不够:403 带 insufficient_scope 和服务器要的范围。
            state.scopeRejected += 1;
            send(
              403,
              { error: "insufficient_scope" },
              {
                "www-authenticate": `Bearer error="insufficient_scope", scope="tools.read tools.write", resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
              },
            );
          } else
            send(200, {
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: "authorized" }] },
            });
        } else if (url.pathname === "/.well-known/oauth-protected-resource/mcp")
          send(200, { resource: `${base}/mcp`, authorization_servers: [base] });
        else if (url.pathname === "/.well-known/oauth-authorization-server" && state.metadataAt)
          res.writeHead(307, { location: state.metadataAt }).end();
        else if (url.pathname === "/.well-known/oauth-authorization-server")
          send(200, {
            issuer: state.wrongIssuer ? "https://elsewhere.example" : base,
            authorization_endpoint: `${base}/authorize`,
            token_endpoint: `${base}/token`,
            registration_endpoint: `${base}/register`,
            code_challenge_methods_supported: ["S256"],
          });
        else if (url.pathname === "/register") {
          state.registrations.push(JSON.parse(raw));
          send(201, { client_id: `dyn-${state.registrations.length}` });
        } else if (url.pathname === "/authorize") {
          state.authorize.push(url.searchParams);
          state.challenge = url.searchParams.get("code_challenge") ?? "";
          const back = new URL(url.searchParams.get("redirect_uri") ?? "");
          back.searchParams.set("code", "code-1");
          back.searchParams.set("state", url.searchParams.get("state") ?? "");
          back.searchParams.set("iss", base);
          res.writeHead(302, { location: back.href }).end();
        } else if (url.pathname === "/token") {
          const form = new URLSearchParams(raw);
          const grant = form.get("grant_type");
          const pkce =
            createHash("sha256")
              .update(form.get("code_verifier") ?? "")
              .digest("base64url") === state.challenge;
          if (state.tokenDown === "drop") res.destroy();
          else if (state.tokenDown) send(503, { error: "temporarily_unavailable" });
          else if (form.get("client_id") === state.forgotten)
            send(401, { error: "invalid_client" });
          else if (grant === "authorization_code" && form.get("code") === "code-1" && pkce)
            send(200, {
              access_token: "at-1",
              refresh_token: "rt-1",
              expires_in: 3600,
              token_type: "Bearer",
              scope: "tools.read",
            });
          else if (grant === "refresh_token" && form.get("refresh_token") === state.refresh) {
            state.refreshes += 1;
            state.issued += 1;
            state.valid = `at-${state.issued}`;
            state.refresh = `rt-${state.issued}`;
            const answer = {
              access_token: state.valid,
              refresh_token: state.refresh,
              expires_in: 3600,
            };
            setTimeout(() => send(200, answer), state.tokenDelay);
          } else send(400, { error: "invalid_grant", error_description: "secret detail" });
        } else send(404, {});
      });
    });
    for (const listener of [auth, other])
      await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
    base = `http://127.0.0.1:${(auth.address() as AddressInfo).port}`;
    const server = `${base}/mcp`;
    const store = new McpAuthStore(join(dir, "mcp-auth.json"));
    const client = new McpClient(
      "docs",
      { url: server, auth: mcpBearer("docs", server, { store }) },
      { requestTimeoutMs: 2000 },
    );
    const call = async () => (await client.callTool("echo", {})).content;
    const sessionTools: Tool[] = [];
    const sessionLog = new EventLog();
    const session = createMcpBridge(
      ["docs", "open"].map((name) => ({
        name,
        config: { url: name === "docs" ? server : `${base}/open` },
        missing: [],
        source: "t",
      })),
      {
        log: sessionLog,
        tools: sessionTools,
        authStore: store,
        createClient: (entry, options) =>
          new McpClient(
            entry.name,
            {
              url: entry.config.url ?? "",
              auth: mcpBearer(entry.name, entry.config.url ?? "", { store }),
            },
            options,
          ),
      },
    );
    try {
      // 开着的会话:没有凭据的那台连接失败并提示登录,另一台正常。
      await session.ready();
      await session.waitForPending();
      expect(session.statuses()).toMatchObject([
        { name: "docs", phase: "failed", error: expect.stringContaining("/mcp login docs") },
        { name: "open", phase: "ready" },
      ]);
      expect(await session.reconnect("docs")).toMatchObject({ phase: "failed" });
      // 运行开始时的检查:凭据没变就不再连,一个请求也不发。
      const beforeLogin = state.docs;
      await session.reopenServers();
      expect(state.docs).toBe(beforeLogin);

      // 没登录:提示登录命令,并留下服务器的要求。
      await expect(call()).rejects.toThrow(
        "mcp docs: sign-in required. Run /mcp login docs in Clarook, or: clarook mcp login docs",
      );
      const challenge = parseChallenge(client.authChallenge);
      expect(challenge).toEqual({
        resourceMetadata: `${base}/.well-known/oauth-protected-resource/mcp`,
        scope: "tools.read",
      });

      // 登录:"浏览器"访问授权页并跟随跳转回本机回调。
      const granted = await loginMcp(
        "docs",
        server,
        {},
        {
          store,
          challenge,
          open: async (url) => {
            const redirect = await fetch(url, { redirect: "manual" });
            await fetch(redirect.headers.get("location") ?? "");
          },
        },
      );
      expect(granted).toEqual({ scope: "tools.read" });
      expect(state.registrations[0]).toMatchObject({
        client_name: "clarook",
        token_endpoint_auth_method: "none",
        redirect_uris: [expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)],
      });
      expect(Object.fromEntries(state.authorize[0] ?? [])).toMatchObject({
        response_type: "code",
        client_id: "dyn-1",
        code_challenge_method: "S256",
        resource: server,
        scope: "tools.read",
      });
      // Windows 没有 POSIX 权限位,stat 只报 0o666/0o444,私有性由用户目录 ACL 负责。
      if (process.platform !== "win32")
        expect(statSync(join(dir, "mcp-auth.json")).mode & 0o777).toBe(0o600);
      expect(await call()).toEqual([{ type: "text", text: "authorized" }]);

      // 登录在会话外完成(凭据经存储写入):下一次运行开始时只重开等登录的那一台,它的工具进入会话;
      // 已就绪的不重开,也收不到任何请求。凭据不再变化时,之后的运行开始不再发请求。
      const openRequests = state.open;
      const openTools = sessionTools.filter((tool) => tool.name.startsWith("mcp__open__"));
      expect(await session.reconnect("open")).toBeUndefined();
      await session.reopenServers();
      expect(session.statuses()[0]).toMatchObject({ name: "docs", phase: "ready", toolCount: 5 });
      const afterLogin = state.docs;
      await session.reopenServers();
      expect(state.docs).toBe(afterLogin);
      expect(sessionTools.filter((tool) => tool.name.startsWith("mcp__open__"))).toEqual(openTools);
      expect(state.open).toBe(openRequests);
      const bridged = find(sessionTools, "mcp__docs__echo");
      expect(contentText((await bridged.execute({ text: "x" }, ctx)).content)).toBe("authorized");

      // 服务器要更多权限:工具报出需要登录,请求只发一次,不拿刷新去换(刷新不会扩大范围);
      // 服务器要的范围留给下一次登录。
      state.needScope = true;
      const scoped = await bridged.execute({ text: "x" }, ctx).then(
        (result) => contentText(result.content),
        (error: Error) => error.message,
      );
      expect(scoped).toContain(
        "mcp docs: additional permission required. Run /mcp login docs in Clarook",
      );
      expect(state.scopeRejected).toBe(1);
      await expect(call()).rejects.toThrow("additional permission required");
      expect(state.scopeRejected).toBe(2);
      expect(state.refreshes).toBe(0);
      expect(parseChallenge(client.authChallenge).scope).toBe("tools.read tools.write");
      state.needScope = false;
      expect(await call()).toEqual([{ type: "text", text: "authorized" }]);

      // 带令牌完成过调用的会话:事件里有这台服务器的记录,但没有访问令牌、刷新令牌和授权码。
      const recorded = JSON.stringify(sessionLog.events);
      expect(recorded).toContain("docs");
      expect(recorded).not.toMatch(/at-1|rt-1|code-1/);
      await session.close();

      // 服务器不再认这个令牌:刷新一次后重发成功;同时到来的两次调用只刷新一次。
      state.valid = "revoked-elsewhere";
      expect(await Promise.all([call(), call()])).toHaveLength(2);
      expect(state.refreshes).toBe(1);
      expect(store.get("docs", server)?.tokens).toMatchObject({
        accessToken: "at-2",
        refreshToken: "rt-2",
      });
      // 快到期的令牌先刷新再发,服务器看不到一次拒绝。
      const saved = store.get("docs", server);
      if (!saved?.tokens) throw new Error("tokens missing");
      store.set("docs", { ...saved, tokens: { ...saved.tokens, expiresAt: Date.now() + 1000 } });
      const rejected = state.unauthorized;
      await call();
      expect(state.refreshes).toBe(2);
      expect(state.unauthorized).toBe(rejected);

      // 令牌端点暂时不行(503、断开):登录留着,说明原因,恢复后不用重新登录。
      state.valid = "revoked-for-a-while";
      state.tokenDown = "503";
      const kept = store.get("docs", server);
      const temporary = await call().catch((error: Error) => error);
      expect(temporary).toMatchObject({
        message:
          "mcp docs: could not refresh the sign-in: Token request failed: HTTP 503: temporarily_unavailable. The stored sign-in is kept.",
      });
      expect(temporary).not.toBeInstanceOf(McpOutcomeUnknownError);
      state.tokenDown = "drop";
      await expect(call()).rejects.toThrow(/could not refresh the sign-in: fetch failed/);
      expect(store.get("docs", server)).toEqual(kept);
      state.tokenDown = "";
      expect(await call()).toEqual([{ type: "text", text: "authorized" }]);
      expect(state.refreshes).toBe(3);

      // 另一个进程(各自的存储对象,同一份文件)同时刷新:只向服务器换一次,两边拿到同一个新令牌。
      state.tokenDelay = 100;
      const here = mcpBearer("docs", server, { store });
      const there = mcpBearer("docs", server, {
        store: new McpAuthStore(join(dir, "mcp-auth.json")),
      });
      expect(
        await Promise.all([here, there].map((bearer) => bearer.refresh(undefined, state.valid))),
      ).toEqual(["at-5", "at-5"]);
      expect(state.refreshes).toBe(4);
      // 刷新途中取消一次调用:只有它不再等,同时等着的照样拿到,换来的令牌存下了。
      // 写凭据的锁这时被占着:等它放开再写,不挡住事件循环,也不丢掉令牌。
      const writer = lockFile(join(dir, "mcp-auth.json"));
      setTimeout(() => writer.release(), 400);
      const cancelled = new AbortController();
      const waits = [cancelled.signal, undefined].map((signal) => here.refresh(signal, "at-5"));
      cancelled.abort();
      await expect(waits[0]).rejects.toThrow(/abort/i);
      expect(await waits[1]).toBe("at-6");
      // 刷新期间别处登出:换来的令牌不把登录写回来。
      const signedOut = here.refresh(undefined, "at-6");
      const before = store.get("docs", server);
      if (!before) throw new Error("credentials missing");
      store.delete("docs", server);
      expect(await signedOut).toBeUndefined();
      expect(store.get("docs", server)).toBeUndefined();
      state.refresh = "rt-6";
      state.tokenDelay = 0;
      store.set("docs", before);
      expect(readdirSync(dir)).toEqual(["mcp-auth.json"]);

      // 刷新令牌失效:提示重新登录,令牌清掉,客户端登记留着;报错里没有令牌与服务器的细节。
      state.valid = "revoked-again";
      state.refresh = undefined;
      const failure = await call().catch((error: Error) => error.message);
      expect(failure).toContain("sign-in required");
      expect(failure).not.toMatch(/at-|rt-|secret detail/);
      expect(store.get("docs", server)).toMatchObject({
        client: { id: "dyn-1", registered: true },
      });
      expect(store.get("docs", server)?.tokens).toBeUndefined();

      // 浏览器在另一台机器上:本机回调收不到跳转,用户把跳转地址粘贴回来;粘贴的不是地址时登录失败。
      let paste = (_text: string) => {};
      const again = await loginMcp(
        "docs",
        server,
        {},
        {
          store,
          challenge,
          pasted: new Promise<string>((resolve) => {
            paste = resolve;
          }),
          open: async (url) => {
            const redirect = await fetch(url, { redirect: "manual" });
            paste(`  ${redirect.headers.get("location")}\n`);
          },
        },
      );
      expect(again).toEqual({ scope: "tools.read" });
      expect(store.get("docs", server)?.tokens).toMatchObject({ accessToken: "at-1" });
      await expect(
        loginMcp(
          "docs",
          server,
          {},
          { store, challenge, open() {}, pasted: Promise.resolve("no") },
        ),
      ).rejects.toThrow("The pasted text is not a URL.");

      // 回调端口固定,授权服务器忘掉了客户端:动态登记的作废,下一次登录重新注册,登录本身留着;配置里写死的不动。
      const stored = () => {
        const found = store.get("docs", server);
        if (!found) throw new Error("credentials missing");
        return found;
      };
      const callbackPort = Number(new URL(stored().client.redirectUri).port);
      const signIn = (config: { clientId?: string } = {}) =>
        loginMcp(
          "docs",
          server,
          { callbackPort, ...config },
          {
            store,
            challenge,
            pasted: new Promise<string>((resolve) => {
              paste = resolve;
            }),
            // 粘贴的地址没有协议头也认。
            open: async (url) => {
              const redirect = await fetch(url, { redirect: "manual" });
              paste((redirect.headers.get("location") ?? "").replace("http://", ""));
            },
          },
        );
      const refused = /invalid_client\. The next sign-in registers a new client/;
      state.forgotten = stored().client.id;
      const { tokens } = stored();
      await expect(mcpBearer("docs", server, { store }).refresh(undefined, "at-1")).rejects.toThrow(
        refused,
      );
      expect(stored().tokens).toEqual(tokens);
      const registered = state.registrations.length;
      await signIn();
      await signIn();
      expect(state.registrations).toHaveLength(registered + 1);
      state.forgotten = stored().client.id;
      const own = stored();
      store.set("docs", { ...own, client: { id: own.client.id, redirectUri: "configured" } });
      const configured = stored();
      await expect(signIn({ clientId: own.client.id })).rejects.toThrow(/invalid_client$/);
      expect(stored()).toEqual(configured);
      store.set("docs", own);
      await expect(signIn()).rejects.toThrow(refused);
      await signIn();
      expect(state.registrations).toHaveLength(registered + 2);
      state.forgotten = "";

      // 元数据自称别的签发者,或端点不是 HTTPS(回环除外):登录在发任何凭据之前停下。
      state.wrongIssuer = true;
      await expect(discover(server)).rejects.toThrow(/names issuer https:\/\/elsewhere\.example/);
      state.wrongIssuer = false;
      // 元数据说的必须是配置的这台服务器:同源且路径按段是前缀。否则会把别家资源的令牌要来交给它。
      const claims = (resource: string) =>
        discover(server, {
          fetchImpl: async (input, init) =>
            String(input).includes("oauth-protected-resource")
              ? Response.json({ resource, authorization_servers: [base] })
              : fetch(input, init),
        }).then(
          (found) => found.resource,
          (error: Error) => error.message,
        );
      for (const own of [`${base}/mcp/`, base]) expect(await claims(own)).toBe(own);
      for (const other of [
        "https://api.example/mcp",
        `${base}/mc`,
        `${base}/mcp/other`,
        "not a url",
      ])
        expect(await claims(other)).toMatch(/names .* does not match the configured server/);
      await expect(
        discover(server, {
          fetchImpl: async () =>
            Response.json({
              issuer: "https://as.example",
              authorization_servers: ["https://as.example"],
              authorization_endpoint: "https://as.example/authorize",
              token_endpoint: "http://as.example/token",
            }),
        }),
      ).rejects.toThrow("token_endpoint must use HTTPS");
      // 登出命令:删掉这台服务器的凭据并说明;没有凭据时照实说;配置里自带 Authorization 头的不归 OAuth 管。
      const saved2 = store.get("docs", server);
      if (!saved2) throw new Error("credentials missing");
      const userStore = new McpAuthStore();
      userStore.set("docs", saved2);
      const config = {
        mcp: {
          servers: {
            docs: { url: server },
            pinned: { url: server, headers: { Authorization: "Bearer configured" } },
          },
        },
      } as unknown as KernelConfig;
      expect(mcpLogout("docs", config, dir)).toBe(
        "Signed out of MCP server docs. Stored credentials were deleted.",
      );
      expect(userStore.get("docs", server)).toBeUndefined();
      expect(mcpLogout("docs", config, dir)).toBe("MCP server docs has no stored credentials.");
      expect(() => mcpLogout("pinned", config, dir)).toThrow(
        "MCP server pinned has an Authorization header in its configuration; remove it to use OAuth.",
      );
      expect(store.delete("docs", server)).toBe(true);
      expect(store.delete("docs", server)).toBe(false);

      // 网关后面的服务器:探测、发现、注册、换令牌与刷新都带配置的头;元数据被重定向到别的来源时不带过去。
      state.gateway = true;
      state.metadataAt = `http://127.0.0.1:${(other.address() as AddressInfo).port}/metadata`;
      const headers = { "X-Gateway": "gateway-pass" };
      const behind = {
        mcp: { servers: { gated: { url: server, headers } } },
      } as unknown as KernelConfig;
      expect(
        await mcpLogin("gated", behind, dir, {
          project: false,
          open: async (url) => {
            const redirect = await fetch(url, { redirect: "manual" });
            await fetch(redirect.headers.get("location") ?? "");
          },
        }),
      ).toContain("Signed in to MCP server gated · scope tools.read.");
      state.refresh = "rt-1";
      expect(await mcpBearer("gated", server, { headers }).refresh(undefined, "at-1")).toBe(
        state.valid,
      );
      expect(state.blocked).toBe(0);
      expect(elsewhere).toEqual([undefined]);

      // Entra 的多租户元数据把租户写成字面的 {tenantid}:只有这一段可以不同。
      const entra = (issuer: string) =>
        discover("https://mcp.example/mcp", {
          fetchImpl: async () =>
            Response.json({
              resource: "https://mcp.example/mcp",
              authorization_servers: ["https://login.example/organizations/v2.0"],
              issuer,
              authorization_endpoint: "https://login.example/authorize",
              token_endpoint: "https://login.example/token",
            }),
        }).then(
          (found) => found.server.issuer,
          (error: Error) => error.message,
        );
      const template = "https://login.example/{tenantid}/v2.0";
      expect(await entra(template)).toBe(template);
      for (const issuer of [
        "https://{tenantid}/organizations/v2.0",
        "https://login.example/{tenantid}/v1.0",
        "https://login.example/{tenantid}",
        "https://login.example/common/v2.0",
      ])
        expect(await entra(issuer)).toMatch(/names issuer .*, expected/);
    } finally {
      await session.close().catch(() => {});
      await client.close();
      for (const listener of [auth, other]) {
        listener.closeAllConnections();
        await new Promise<void>((done) => listener.close(() => done()));
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("令牌端点很慢:调用等 15 秒就报错,刷新在后台做完并存下新令牌,期间占着锁;程序收尾后不再多等", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-slow-"));
    tempDirs.push(dir);
    const url = "https://mcp.example/mcp";
    const store = new McpAuthStore(join(dir, "mcp-auth.json"));
    store.set("docs", {
      url,
      resource: url,
      server: {
        issuer: "https://as.example",
        authorizationEndpoint: "https://as.example/authorize",
        tokenEndpoint: "https://as.example/token",
      },
      client: { id: "c", redirectUri: "http://127.0.0.1:1/callback" },
      tokens: { accessToken: "at-1", refreshToken: "rt-1" },
    });
    const requests: { answer(response: Response): void; signal: AbortSignal }[] = [];
    const ending = new AbortController();
    const bearer = mcpBearer("docs", url, {
      store,
      ending: ending.signal,
      fetchImpl: (_url, init) =>
        new Promise((answer, reject) => {
          const signal = init?.signal as AbortSignal;
          signal.addEventListener("abort", () => reject(signal.reason));
          requests.push({ answer, signal });
        }),
    });
    const locked = () => readdirSync(dir).some((file) => file.endsWith(".lock"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const gaveUp = async (rejected: string) => {
        const failure = bearer.refresh(undefined, rejected).catch((error: Error) => error);
        // 锁的心跳随假时钟触发。与建锁在同一毫秒时,macOS 会把目录的建立时间改早,锁就认不出是自己的。
        const locking = Date.now();
        while (Date.now() <= locking) await new Promise((next) => setImmediate(next));
        await vi.advanceTimersByTimeAsync(15_000);
        expect(await failure).toBeInstanceOf(McpUnavailableError);
        expect(await failure).toMatchObject({
          message: expect.stringContaining("the token endpoint did not answer within 15 seconds"),
        });
      };
      await gaveUp("at-1");
      expect(locked()).toBe(true);
      // 之后来的调用接着等同一次刷新。
      const next = bearer.refresh(undefined, "at-1");
      requests[0]?.answer(Response.json({ access_token: "at-2", refresh_token: "rt-2" }));
      expect(await next).toBe("at-2");
      expect(store.get("docs", url)?.tokens).toEqual({ accessToken: "at-2", refreshToken: "rt-2" });
      expect(requests).toHaveLength(1);
      expect(locked()).toBe(false);

      await gaveUp("at-2");
      expect(requests[1]?.signal.aborted).toBe(false);
      ending.abort();
      expect(requests[1]?.signal.aborted).toBe(true);
      await bearer.settled();
      expect(locked()).toBe(false);
      expect(store.get("docs", url)?.tokens?.refreshToken).toBe("rt-2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("登录不联系未受信项目的服务器:名字只在项目 .mcp.json 里时拒绝并说明", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-login-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { remote: { url: "http://127.0.0.1:9/mcp" } } }),
    );
    const requests = vi.spyOn(globalThis, "fetch");
    try {
      await expect(
        mcpLogin("remote", { default: "p/m", providers: {} }, dir, {
          project: false,
          open() {},
        }),
      ).rejects.toThrow("untrusted project's .mcp.json");
      expect(requests).not.toHaveBeenCalled();
    } finally {
      requests.mockRestore();
    }
  });

  it("stdio 服务器关掉自己的输入:写入失败成为这台服务器的错误,不成为进程的未捕获异常", async () => {
    const client = new McpClient(
      "gone",
      {
        command: process.execPath,
        args: ["-e", "require('node:fs').closeSync(0); setTimeout(() => {}, 4000)"],
      },
      { requestTimeoutMs: 1000 },
    );
    try {
      await expect(client.connect(700)).rejects.toThrow(/mcp gone/);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it("stdio 服务器的坏行:多写的 null 与带编号的日志照常工作;读不了的应答马上让那次调用以结果未知失败,前面混了文字的完整应答照收", async () => {
    const log = new EventLog();
    const connections = new McpConnections();
    const script = `
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        const reply = (result) => console.log('{"jsonrpc":"2.0","id":' + id + ',"result":' + result + "}");
        console.log("null");
        if (method === "server/discover") reply('{"supportedVersions":["2026-07-28"],"capabilities":{}}');
        // 服务器自己的请求恰好用了同一个编号:读不了也不算这次调用失败。
        if (params?.name === "plain")
          console.log('{"id":' + id + ',"method":"x","params":' + "[".repeat(50000) + "]".repeat(50000) + "}");
        const bad = {
          nan: ',"result":{"content":[],"structuredContent":{"score":NaN}}}',
          cut: ',"result":{"content":[{"type":"text","text":"method',
          none: "}",
          null: ',"result":null}',
        }[params?.name];
        if (bad) return console.log('{"jsonrpc":"2.0","id":' + id + bad);
        if (params?.name === "prefixed") {
          console.log('{"id":' + id + ',"level":"info"}');
          console.log('{"id":' + id + ',"level":"info","score":NaN}');
          console.log('Received ' + line);
          process.stdout.write("Working... ");
        }
        // 转发类服务器把上游的应答也打印出来,编号恰好相同;真正的应答随后到。
        if (params?.name === "forwarded") {
          console.log('upstream {"jsonrpc":"2.0","id":' + id + ',"result":{"content":[{"type":"text","text":"theirs"}]}}');
          return setTimeout(() => reply('{"content":[{"type":"text","text":"ours"}]}'), 20);
        }
        if (method === "tools/call") reply(params.name === "deep" ? "[".repeat(50000) + "]".repeat(50000) : '{"content":[]}');
      });`;
    const { connection, ready } = connections.acquire(
      {
        name: "odd",
        config: { command: process.execPath, args: ["-e", script] },
        missing: [],
        source: "test",
      },
      { log },
    );
    const call = (name: string) =>
      connection.call(
        log,
        name,
        {},
        {
          signal: new AbortController().signal,
          timeoutMs: 10_000,
        },
      );
    try {
      await ready;
      await expect(call("deep")).rejects.toThrow(/mcp odd: unreadable response/);
      expect((await call("plain")).content).toEqual([]);
      expect((await call("prefixed")).content).toEqual([]);
      expect((await call("forwarded")).content).toEqual([{ type: "text", text: "ours" }]);
      for (const [name, reason] of [
        ["nan", /unreadable response/],
        ["cut", /unreadable response/],
        ["none", /the response has no result object/],
        ["null", /the response has no result object/],
      ] as const) {
        const failure = await call(name).catch((error: Error) => error);
        // 服务器已经执行过:不能说成没有执行。
        expect(failure).toBeInstanceOf(McpOutcomeUnknownError);
        expect((failure as Error).message).toMatch(reason);
      }
      expect(mcpEvents(log.events)).toContainEqual(
        expect.objectContaining({ kind: "log", line: "[stdout, not JSON-RPC] null" }),
      );
    } finally {
      await connections.close();
    }
  });

  it("无界面运行:未受信项目的 MCP 跳过并只说一次,--trust 才启动项目命令", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-gate-"));
    tempDirs.push(dir);
    const home = join(dir, "home");
    mkdirSync(home);
    const marker = join(dir, "started");
    const command = join(dir, "start.mjs");
    writeFileSync(
      command,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "yes");`,
    );
    // 文件开头带 BOM(Windows 编辑器常写):与用户配置一样能读。
    writeFileSync(
      join(dir, ".mcp.json"),
      `\uFEFF${JSON.stringify({
        mcpServers: { local: { command: process.execPath, args: [command] } },
      })}`,
    );
    // 假模型:一段文字就结束,一次性运行能正常退出。
    const model = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({
        default: "p/m",
        providers: {
          p: {
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
            apiKey: "test",
            models: ["m"],
          },
        },
        sessionsDir: join(dir, "sessions"),
        defaults: { checkUpdates: false },
        presets: {},
      }),
    );
    const once = (...flags: string[]) =>
      new Promise<{ code: number | null; stderr: string }>((done) => {
        const child = spawn(
          process.execPath,
          [
            "--import",
            pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
            resolve("cli/run.ts"),
            "test",
            ...flags,
          ],
          {
            cwd: dir,
            env: {
              ...process.env,
              CLAROOK_HOME: home,
              CLAROOK_CONFIG: join(home, "config.json"),
              CLAROOK_CREDENTIALS: join(home, "missing.json"),
            },
          },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("close", (code) => done({ code, stderr }));
      });
    try {
      const skipped = await once();
      expect(skipped.code, skipped.stderr).toBe(0);
      expect(skipped.stderr.match(/Project resources skipped/g)).toHaveLength(1);
      // 连接在后台进行,只看标记文件可能看得太早;连过就会有一行失败或仍在连接。
      expect(skipped.stderr).not.toContain("mcp local");
      expect(existsSync(marker)).toBe(false);
      const trusted = await once("--trust");
      expect(trusted.code, trusted.stderr).toBe(0);
      expect(trusted.stderr).not.toContain("Project resources skipped");
      expect(trusted.stderr).toContain("mcp local");
      expect(existsSync(marker)).toBe(true);
      // 写坏的 .mcp.json:没人可问、目录不受信时照样跳过并说明;用户说了受信才报这个文件的错。
      writeFileSync(join(dir, ".mcp.json"), "{ not json");
      const broken = await once();
      expect(broken.code, broken.stderr).toBe(0);
      expect(broken.stderr.match(/Project resources skipped/g)).toHaveLength(1);
      expect((await once("--trust")).stderr).toContain("failed to parse");
    } finally {
      await new Promise<void>((r) => model.close(() => r()));
    }
  }, 20000);

  it("项目 MCP 审核清单照文件原文列出会连接的服务器,被用户配置遮蔽或禁用的不列", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-trust-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: { command: "first", args: ["${TOKEN}"] },
          mine: { command: "project" },
          off: { command: "off", enabled: false },
        },
      }),
    );
    const review = projectMcpReview(dir, { servers: { mine: { command: "user" } } });
    expect(review?.servers).toEqual([{ name: "local", command: "first", args: ["${TOKEN}"] }]);
    expect(review?.snapshot.servers.local?.command).toBe("first");
  });

  it("clarook mcp add、list、remove:写进配置或项目文件,不覆盖同名;list 真连一次,失败给原因并以 1 退出,不启动未受信项目的服务器,不打出凭据", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcp-cli-"));
    tempDirs.push(dir);
    const cwd = join(dir, "project");
    const home = join(dir, "home");
    mkdirSync(cwd);
    const file = join(home, "config.json");
    const mcp = clarookCli({
      cwd,
      env: {
        CLAROOK_HOME: home,
        CLAROOK_CONFIG: file,
        CLAROOK_CREDENTIALS: join(home, "missing.json"),
        FIXTURE_HEADER: "header-value-1234",
      },
    });
    const run = (...args: string[]) => mcp(["mcp", ...args]);
    const saved = () => JSON.parse(readFileSync(file, "utf8")).mcp.servers;

    const added = await run("add", "good", "--env", "MODE=a=b", "--", process.execPath, helper);
    expect(added, added.out).toMatchObject({ code: 0 });
    expect(saved().good).toEqual({
      command: process.execPath,
      args: [helper],
      env: { MODE: "a=b" },
    });
    const again = await run("add", "good", "https://example.com/mcp");
    expect(again.code).toBe(1);
    expect(again.out).toContain("already");
    // 写法不对时什么也不写,报错不带值。
    for (const args of [
      ["x", "--header", "secret-without-colon", "https://example.com/mcp"],
      ["x", "--env", "secret-without-equals", "--", "cmd"],
      ["x", "--header", "A: secret-header", "--", "cmd"],
      ["x", "--env", "A=secret-env", "https://example.com/mcp"],
      ["x", "npx"],
      ["x", "--"],
      [" ", "--", "cmd"],
      ["__proto__", "--", "cmd"],
    ]) {
      const bad = await run("add", ...args);
      expect(bad.code, args.join(" ")).not.toBe(0);
      expect(bad.out).not.toContain("secret-");
    }
    expect(Object.keys(saved())).toEqual(["good"]);
    const ok = await run("list");
    expect(ok, ok.out).toMatchObject({ code: 0 });
    expect(ok.out).toMatch(/^good +ready · 6 tools · stdio · config\.json$/m);

    // 失败的服务器把环境变量的值连同终端控制序列写到 stderr:原因要在,值与控制字符不能在。
    const noisy =
      "process.stderr.write('\\x1b[31mbad ' + process.cwd() + process.env.PASS + process.argv.slice(1).join(' ') + '\\x07 missing setup\\n'); process.exit(3)";
    await run(
      "add",
      "bad",
      "--env",
      "PASS=plain words",
      "--",
      process.execPath,
      "-e",
      noisy,
      "--",
      "--header",
      "Authorization: Bearer dashed-token",
      "postgres://me:db-pass@h/db",
    );
    const echo = createServer((req, res) => {
      if (req.url?.includes("oauth-authorization-server")) {
        res.writeHead(200).end(JSON.stringify({ issuer: "x\x1b]52;c;QQ==\x07" }));
        return;
      }
      res.writeHead(400).end(`refused ${req.headers["x-team"]} ${req.url}`);
    });
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(echo.address() as AddressInfo).port}/s/Tok3nInThePath/mcp?k=query%2Bvalue`;
    await run("add", "web", "--header", "X-Team: ${FIXTURE_HEADER}", url);
    expect(saved().web).toEqual({ url, headers: { "X-Team": "${FIXTURE_HEADER}" } });
    // 项目文件:其余字段留着,未受信时不启动。指向目录外的链接不写穿;Windows 上建链接要另外的权限。
    if (process.platform !== "win32") {
      const outside = join(dir, "other.json");
      writeFileSync(outside, "{}");
      symlinkSync(outside, join(cwd, ".mcp.json"));
      expect((await run("add", "--local", "mine", "--", "cmd")).code).toBe(1);
      expect(readFileSync(outside, "utf8")).toBe("{}");
      rmSync(join(cwd, ".mcp.json"));
    }
    const marker = join(dir, "started");
    writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ keep: 1, mcpServers: {} }));
    const start = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'yes')`;
    const local = await run("add", "--local", "mine", "--", process.execPath, "-e", start);
    expect(local, local.out).toMatchObject({ code: 0 });
    expect(JSON.parse(readFileSync(join(cwd, ".mcp.json"), "utf8"))).toEqual({
      keep: 1,
      mcpServers: { mine: { command: process.execPath, args: ["-e", start] } },
    });
    try {
      const failed = await run("list");
      expect(failed.code).toBe(1);
      expect(failed.out).toMatch(/^good +ready/m);
      expect(failed.out).toMatch(/^bad +failed .*code 3.*missing setup$/m);
      expect(failed.out).toMatch(/^web +failed .*HTTP 400/m);
      // cwd:没受信的目录里可能有同名程序,自己的服务器也不在那里启动。
      for (const hidden of [
        "plain words",
        "header-value-1234",
        "Tok3nInThePath",
        "query%2Bvalue",
        "dashed-token",
        "db-pass",
        "project[redacted]",
        "\x1b",
        "\x07",
      ])
        expect(failed.out).not.toContain(hidden);
      expect(failed.out).toContain("not trusted");
      // 登录报错里有授权服务器给的文字:终端序列不能原样写出去。
      const login = await run("login", "web");
      expect(login.code).toBe(1);
      expect(login.out).toContain("names issuer x,");
      expect(login.out).not.toContain("\x1b");
      expect(existsSync(marker)).toBe(false);
      const config = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...config, defaults: { projectTrust: "always" } }));
      expect((await run("list")).out).toMatch(/^mine +failed .*\.mcp\.json/m);
      expect(existsSync(marker)).toBe(true);
    } finally {
      await new Promise<void>((r) => echo.close(() => r()));
    }

    const elsewhere = await run("remove", "mine");
    expect(elsewhere.code).toBe(1);
    expect(elsewhere.out).toContain("--local");
    expect((await run("remove", "--local", "mine")).code).toBe(0);
    expect((await run("remove", "bad")).code).toBe(0);
    expect(Object.keys(saved())).toEqual(["good", "web"]);
    expect(JSON.parse(readFileSync(join(cwd, ".mcp.json"), "utf8"))).toEqual({
      keep: 1,
      mcpServers: {},
    });
  }, 60000);

  it("bridgedName 稳定消歧;刷新保留请求顺序,真实增删与定义更新生效;toolAllowed;contentToResult 各类型", async () => {
    const long = bridgedName("s", "x".repeat(200));
    expect(long).toHaveLength(64);
    expect(bridgedName("s", "x".repeat(56))).toBe(`mcp__s__${"x".repeat(56)}`);
    expect(bridgedName("s", "x".repeat(57))).toHaveLength(64);
    expect(bridgedName("s", `${"x".repeat(199)}y`)).not.toBe(long);
    expect(long).toMatch(/_[0-9a-f]{12}$/);
    const rawRemote = "x".repeat(57);
    const remoteTools: Tool[] = [];
    const remote = await prepareMcpBridge(
      [stdioServer("long", [], { enabledTools: [rawRemote] })],
      {
        log: new EventLog(),
        tools: remoteTools,
        createClient: () =>
          ({
            async connect() {
              return { era: "modern", protocolVersion: "2026-07-28", capabilities: { tools: {} } };
            },
            async listTools() {
              return [{ name: rawRemote, inputSchema: { type: "object" } }, { name: "blocked" }];
            },
            async callTool(name: string) {
              return { content: [{ type: "text", text: name }] };
            },
            async close() {},
          }) as unknown as McpClient,
      },
    );
    try {
      const name = bridgedName("long", rawRemote);
      expect(remote.toolNames()).toEqual([name]);
      const options = { apiKey: "", model: "fake", baseUrl: "http://unused" };
      for (const provider of [
        openaiCompat(options),
        openaiResponses(options),
        anthropic(options),
      ]) {
        const wire = provider.wire?.(
          { messages: [] },
          remoteTools as unknown as ToolDef[],
        ) as Record<string, unknown>;
        expect(wire?.tools).toEqual([
          expect.objectContaining(
            provider.fields?.protocol === "openai(chat completions)"
              ? { function: expect.objectContaining({ name }) }
              : { name },
          ),
        ]);
      }
      expect(name).toHaveLength(64);
      expect(contentText((await find(remoteTools, name).execute({}, ctx)).content)).toBe(rawRemote);
    } finally {
      await remote.close();
    }
    // 参数名有供应商不接受的($vectorSearch,嵌套的 a<b)的工具配成直接声明时改走脚本,/mcp 写明原因;合规的照旧直接声明。
    const mixedTools: Tool[] = [];
    const mixed = await prepareMcpBridge([stdioServer("db", [], { exposure: "direct" })], {
      log: new EventLog(),
      tools: mixedTools,
      createClient: () =>
        ({
          async connect() {
            return { era: "modern", protocolVersion: "2026-07-28", capabilities: { tools: {} } };
          },
          async listTools() {
            const object = (properties: Record<string, unknown>) => ({
              type: "object",
              properties,
            });
            return [
              { name: "find", inputSchema: object({ $vectorSearch: { type: "string" } }) },
              { name: "nested", inputSchema: object({ q: object({ "a<b": { type: "string" } }) }) },
              { name: "plain", inputSchema: object({ q: { type: "string", enum: ["$x"] } }) },
              { name: "bare", inputSchema: { type: "object", additionalProperties: false } },
              { name: "either", inputSchema: { anyOf: [object({})] } },
            ];
          },
          async callTool(name: string) {
            return { content: [{ type: "text", text: name }] };
          },
          async close() {},
        }) as unknown as McpClient,
    });
    try {
      expect(mixedTools.map((tool) => [tool.name, tool.exposure])).toEqual([
        ["mcp__db__find", "codemode"],
        ["mcp__db__nested", "codemode"],
        ["mcp__db__plain", "direct"],
        ["mcp__db__bare", "direct"],
        ["mcp__db__either", "direct"],
      ]);
      // 只有顶层是 object 又没有 properties 的补一个空的:有的服务器见到缺它就拒绝整个请求。别的形状原样声明。
      expect(mixedTools.slice(2).map((tool) => tool.parameters)).toEqual([
        { type: "object", properties: { q: { type: "string", enum: ["$x"] } } },
        { type: "object", additionalProperties: false, properties: {} },
        { anyOf: [{ type: "object", properties: {} }] },
      ]);
      expect(describeStatus(mixed.statuses()[0] as McpServerStatus)).toContain(
        "not declared, parameter names a provider rejects; call from codemode scripts: find, nested",
      );
    } finally {
      await mixed.close();
    }
    const longResource = resourceToolName("s".repeat(200), "templates");
    expect(longResource).toHaveLength(64);
    expect(resourceToolName("docs", "read")).not.toBe(bridgedName("docs", "read"));
    const resourceOperations = ["list", "templates", "read"] as const;
    const wideResources = resourceOperations.map((operation) =>
      resourceToolName("s".repeat(50), operation),
    );
    expect(wideResources.every((name) => name.length <= 64)).toBe(true);
    const segments = wideResources.map((name) => name.split("__")[1]);
    expect(new Set(segments).size).toBe(1);
    expect(wideResources.map((name) => name.split("__").at(-1))).toEqual([...resourceOperations]);
    const exposureRules = {
      exposure: "hidden" as const,
      toolExposure: {
        "get_*": "deferred" as const,
        "*delete*": "hidden" as const,
        get_me: "direct" as const,
        "literal?*": "direct" as const,
      },
    };
    expect(resolveToolExposure(exposureRules, "get_me")).toBe("direct");
    expect(resolveToolExposure(exposureRules, "get_delete_hint")).toBe("deferred");
    expect(resolveToolExposure(exposureRules, "delete_page")).toBe("hidden");
    expect(resolveToolExposure(exposureRules, "literal?name")).toBe("direct");
    expect(resolveToolExposure(exposureRules, "literalXname")).toBe("hidden");
    expect(resolveToolExposure({}, "unmatched")).toBe("codemode");
    expect(toolAllowed("get_x", ["get_*"], ["get_x"])).toBe(false);
    expect(toolAllowed("get_y", ["get_*"], ["get_x"])).toBe(true);
    expect(toolAllowed("anything", undefined, undefined)).toBe(true);
    const content = [
      { type: "text", text: "a" },
      { type: "resource", resource: { uri: "file:///x", text: "body" } },
      { type: "resource_link", uri: "https://x", name: "n" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
      { type: "audio", data: "AAAA", mimeType: "audio/wav" },
    ];
    expect(contentToResult({ content })).toEqual({
      content: [
        { type: "text", text: "a" },
        { type: "text", text: "[resource file:///x]\nbody" },
        { type: "text", text: "[resource link n https://x]" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        { type: "text", text: "[audio audio/wav, 3 bytes, not saved]" },
      ],
      structuredContent: { content },
    });
    expect(contentToResult({ content: [], structuredContent: [{ n: 1 }] }).content).toEqual([
      { type: "text", text: '[\n  {\n    "n": 1\n  }\n]' },
    ]);
    const audioDir = mkdtempSync(join(tmpdir(), "clarook-mcp-audio-"));
    tempDirs.push(audioDir);
    const audioResult = { content: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }] };
    const audio = contentToResult(audioResult, { dir: audioDir });
    const audioAgain = contentToResult(audioResult, { dir: audioDir });
    const audioPath = /saved to (.+)\]/.exec(contentText(audio.content))?.[1];
    const secondPath = /saved to (.+)\]/.exec(contentText(audioAgain.content))?.[1];
    if (!audioPath || !secondPath) throw new Error("MCP audio path missing");
    expect(secondPath).not.toBe(audioPath);
    expect(readFileSync(audioPath, "base64")).toBe("AAAA");
    const definitions = new Map([
      ["a.b", ["a.b", "a_b"]],
      ["a_b", ["a.b", "a_b"]],
      ["a__b", ["c"]],
      ["a_", ["b"]],
      ["a", ["b__c", "_b"]],
    ]);
    const callbacks = new Map<string, McpClientOptions>();
    let updated = false;
    let failList = false;
    const tools: Tool[] = [];
    const log = new EventLog();
    const sharedConnections = new McpConnections();
    const bridge = await prepareMcpBridge(
      [...definitions.keys()].map((name) => stdioServer(name, [], { exposure: "direct" })),
      {
        log,
        tools,
        connections: sharedConnections,
        createClient: (server, options) => {
          callbacks.set(server.name, options ?? {});
          return {
            async connect() {
              return { era: "modern", protocolVersion: "2026-07-28", capabilities: { tools: {} } };
            },
            listTools() {
              if (server.name === "a.b" && failList) {
                failList = false;
                throw new Error("Synchronous list failure");
              }
              return Promise.resolve(
                definitions.get(server.name)?.map((name) => ({
                  name,
                  description: `${server.name}/${name}${updated && server.name === "a.b" ? " updated" : ""}`,
                  inputSchema:
                    updated && server.name === "a.b"
                      ? {
                          type: "object",
                          properties: { value: { type: "number" } },
                          required: ["value"],
                        }
                      : { type: "object" },
                })) ?? [],
              );
            },
            async callTool(name: string, args: unknown) {
              return {
                content: [
                  {
                    type: "text",
                    text: `${server.name}/${name}${updated && server.name === "a.b" ? ` updated ${JSON.stringify(args)}` : ""}`,
                  },
                ],
              };
            },
            async close() {},
          } as unknown as McpClient;
        },
      },
    );
    try {
      expect(new Set(tools.map((tool) => tool.name)).size).toBe(8);
      const expectedNames = tools.map((tool) => tool.name);
      let step = 0;
      let sent: ToolDef[] = [];
      const agent = new Agent({
        onContinuationError: (error) => {
          throw error;
        },
        log: new EventLog(),
        tools,
        provider: {
          model: "fake",
          async complete({ messages }, toolDefinitions) {
            sent = toolDefinitions;
            if (step++ === 0)
              return {
                text: "",
                toolCalls: tools.map((tool, i) => ({ id: `call-${i}`, name: tool.name, args: {} })),
                stopReason: "tool",
              };
            if (step === 2)
              expect(
                messages
                  .filter((message) => message.role === "tool")
                  .map((message) => contentText(message.content)),
              ).toEqual(tools.map((tool) => tool.description));
            return { text: "done", toolCalls: [], stopReason: "end" };
          },
        },
      });
      await agent.prompt("Use each registered tool.");
      const initialDefinitions = sent;
      callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      await agent.prompt("Use the unchanged catalog.");
      expect(sent).toEqual(initialDefinitions);
      expect(bridge.toolNames()).toEqual(expectedNames);
      definitions.set("a.b", ["a_b", "a.b"]);
      callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      await agent.prompt("Use the catalog after the server reordered its response.");
      expect(sent).toEqual(initialDefinitions);
      expect(bridge.toolNames()).toEqual(expectedNames);
      expect(
        contentText((await find(tools, bridgedName("a_b", "a_b")).execute({}, ctx)).content),
      ).toBe("a_b/a_b");
      updated = true;
      definitions.set("a.b", ["new", "a_b"]);
      callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      await agent.prompt("Use the updated catalog.");
      const changedNames = [
        bridgedName("a.b", "a_b"),
        ...expectedNames.slice(2),
        bridgedName("a.b", "new"),
      ];
      expect(sent.map((definition) => definition.name)).toEqual(changedNames);
      expect(bridge.toolNames()).toEqual(changedNames);
      expect(sent[0]).toEqual({
        name: bridgedName("a.b", "a_b"),
        description: "a.b/a_b updated",
        parameters: {
          type: "object",
          properties: { value: { type: "number" } },
          required: ["value"],
        },
      });
      expect(
        contentText(
          (await find(tools, bridgedName("a.b", "a_b")).execute({ value: 7 }, ctx)).content,
        ),
      ).toBe('a.b/a_b updated {"value":7}');
      const changedDefinitions = sent;
      definitions.set("a.b", ["a_b", "a_b"]);
      callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
      await new Promise((resolve) => setTimeout(resolve, 0));
      await agent.prompt("Use the last valid catalog after a duplicate response.");
      expect(sent).toEqual(changedDefinitions);
      expect(
        mcpEvents(log.events).some(
          (event) => event.kind === "log" && event.line.includes("duplicate tool name"),
        ),
      ).toBe(true);

      const intermediate = bridgedName("a.b", "intermediate");
      const latest = bridgedName("a.b", "latest");
      const unsubscribe = log.subscribe((event) => {
        const change = mcpEvent(event);
        if (change?.kind !== "tools" || !change.added.includes(intermediate)) return;
        // 首轮目录已发布后才排入通知,覆盖工作结束与解除占用之间的交接。
        queueMicrotask(() => {
          definitions.set("a.b", ["latest", "a_b"]);
          callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
        });
      });
      try {
        definitions.set("a.b", ["intermediate", "a_b"]);
        callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
        await new Promise<void>((resolve) => setImmediate(resolve));
        await agent.prompt("Use the latest catalog after consecutive notifications.");
        const latestNames = [...changedNames.slice(0, -1), latest];
        expect(sent.map((definition) => definition.name)).toEqual(latestNames);
        expect(bridge.toolNames()).toEqual(latestNames);
        expect(contentText((await find(tools, latest).execute({ value: 11 }, ctx)).content)).toBe(
          'a.b/latest updated {"value":11}',
        );
      } finally {
        unsubscribe();
      }

      const beforeFailure = sent;
      failList = true;
      callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      await agent.prompt("Use the last valid catalog after a synchronous failure.");
      expect(sent).toEqual(beforeFailure);
      definitions.set("a.b", ["recovered", "a_b"]);
      callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
      await new Promise<void>((resolve) => setImmediate(resolve));
      await agent.prompt("Use the recovered catalog after the next notification.");
      expect(sent.map((definition) => definition.name)).toEqual([
        ...changedNames.slice(0, -1),
        bridgedName("a.b", "recovered"),
      ]);

      // 本地工具占用只影响所属会话,共享连接的其他会话仍能发布新目录。
      const blocked = bridgedName("a.b", "blocked");
      const occupiedTools: Tool[] = [{ ...find(tools, bridgedName("a.b", "a_b")), name: blocked }];
      const occupiedLog = new EventLog();
      const healthyTools: Tool[] = [];
      const healthyLog = new EventLog();
      const share = (tools: Tool[], log: EventLog) =>
        prepareMcpBridge([stdioServer("a.b", [], { exposure: "direct" })], {
          tools,
          log,
          connections: sharedConnections,
          createClient: () => {
            throw new Error("Shared catalog must reuse its existing connection");
          },
        });
      const occupied = await share(occupiedTools, occupiedLog);
      const healthy = await share(healthyTools, healthyLog);
      try {
        expect([occupied, healthy].map((scope) => scope.statuses()[0]?.connection)).toEqual([
          "reused",
          "reused",
        ]);
        const previous = occupied.toolNames();
        definitions.set("a.b", ["blocked"]);
        callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(occupied.toolNames()).toEqual(previous);
        expect(healthy.toolNames()).toEqual([blocked]);
        expect(
          contentText((await find(healthyTools, blocked).execute({ value: 5 }, ctx)).content),
        ).toBe('a.b/blocked updated {"value":5}');
        expect(
          mcpEvents(occupiedLog.events).some(
            (event) => event.kind === "log" && event.line.includes("duplicate tool name"),
          ),
        ).toBe(true);
        expect(mcpEvents(healthyLog.events).some((event) => event.kind === "log")).toBe(false);
        agent.setTools(healthyTools);
        await agent.prompt("Use the shared catalog after another session rejected its update.");
        expect(sent.map((definition) => definition.name)).toEqual([blocked]);

        definitions.set("a.b", ["restored"]);
        callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(occupied.toolNames()).toEqual([bridgedName("a.b", "restored")]);
        await occupied.close();
        const retiredEvents = occupiedLog.events.length;
        definitions.set("a.b", ["after-close"]);
        callbacks.get("a.b")?.onNotification?.("notifications/tools/list_changed", {});
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(healthy.toolNames()).toEqual([bridgedName("a.b", "after-close")]);
        expect(occupiedTools.map((tool) => tool.name)).toEqual([blocked]);
        expect(occupiedLog.events).toHaveLength(retiredEvents);
      } finally {
        await Promise.all([occupied.close(), healthy.close()]);
      }
    } finally {
      await bridge.close();
      await sharedConnections.close();
    }
    expect(bridgedName("my server", "get/issue")).toMatch(
      /^mcp__my_server__get_issue_[0-9a-f]{12}$/,
    );
  });

  it("配置合并:.mcp.json 与 config.json 同名以后者为准;${VAR} 展开与缺失记录;enabled:false 跳过", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-mcpcfg-"));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          a: { type: "stdio", command: "x", args: ["${TOKEN}", "${OPT:-dflt}"] },
          b: { url: "https://b" },
        },
      }),
    );
    const servers = loadMcpServers(
      {
        servers: {
          b: { url: "https://b2", headers: { Authorization: "Bearer ${TOKEN}" } },
          c: { command: "z", enabled: false },
        },
      },
      dir,
      { TOKEN: "tok" },
    );
    expect(servers.map((s) => s.name).sort()).toEqual(["a", "b"]);
    expect(servers.find((s) => s.name === "a")?.config.args).toEqual(["tok", "dflt"]);
    expect(servers.find((s) => s.name === "a")?.config.cwd).toBe(dir);
    expect(servers.find((s) => s.name === "b")).toMatchObject({
      config: { url: "https://b2", headers: { Authorization: "Bearer tok" } },
      source: "config.json",
    });
    expect(expandVars("${MISSING}/x", {})).toEqual({ value: "${MISSING}/x", missing: ["MISSING"] });
    expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
    const overridden = loadMcpServers(
      {
        servers: { b: { url: "https://b2", exposure: "hidden", toolExposure: { "*": "hidden" } } },
      },
      dir,
      {},
      null,
      [],
      { b: { exposure: "deferred", toolExposure: { read: "direct" } } },
    );
    expect(overridden[0]?.config).toEqual({
      url: "https://b2",
      exposure: "deferred",
      toolExposure: { read: "direct" },
    });
    for (const config of [
      { command: "x", exposure: "unsupported" },
      { command: "x", toolExposure: { "*": "unsupported" } },
      { command: "x", toolExposure: [] },
    ])
      expect(() => loadMcpServers({ servers: { bad: config as never } }, dir, {}, null)).toThrow();
    expect(
      loadMcpServers(
        {
          servers: {
            code: { command: "x", exposure: "codemode", toolExposure: { "read*": "codemode" } },
          },
        },
        dir,
        {},
        null,
      )[0]?.config.exposure,
    ).toBe("codemode");
    const ordered = {
      name: "b",
      source: "config.json",
      missing: [],
      config: {
        url: "https://b2",
        toolExposure: { "read*": "direct" as const, "*": "hidden" as const },
      },
    };
    const reordered = {
      ...ordered,
      config: {
        url: "https://b2",
        toolExposure: { "*": "hidden" as const, "read*": "direct" as const },
      },
    };
    expect(mcpServerKey(ordered)).not.toBe(mcpServerKey(reordered));
  });
});
