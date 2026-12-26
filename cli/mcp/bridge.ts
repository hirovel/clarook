// MCP 工具桥接:每个 MCP 工具映射成内核的 Tool,名字 mcp__<server>__<tool>;
// 服务器的启动、失败、每次往返、stderr、工具表变化都记成 ext/event(source "mcp")。内核不知道 MCP 的存在。
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TSchema, Type } from "@sinclair/typebox";
import { type AgentEvent, now } from "../../src/events.js";
import type { ImageInput } from "../../src/images.js";
import type { EventLog } from "../../src/log.js";
import type { ContentRef } from "../../src/recording.js";
import { declarableSchema } from "../../src/tool-discovery.js";
import {
  contentText,
  type JsonValue,
  type ToolContent,
  type ToolResult,
} from "../../src/tool-result.js";
import { type Tool, type ToolContext, ToolOutcomeUnknownError } from "../../src/tools.js";
import {
  type McpCallResult,
  type McpClient,
  type McpClient as McpClientType,
  type McpContent,
  McpOutcomeUnknownError,
  type McpReadResult,
} from "./client.js";
import {
  type McpConfig,
  type McpExposure,
  type ResolvedServer,
  resolveToolExposure,
} from "./config.js";
import { type Connection, McpConnections, mcpServerKey } from "./connections.js";
import { asksForSignIn, McpAuthStore } from "./oauth.js";

export type McpServerStatus = {
  name: string;
  source?: string;
  phase: "starting" | "ready" | "failed" | "closed";
  transport: "stdio" | "http";
  era?: "modern" | "legacy";
  protocolVersion?: string;
  serverInfo?: { name?: string; version?: string };
  instructions?: string;
  toolCount: number;
  exposure?: McpExposure;
  /** 配置要直接声明、但参数名有供应商不接受的工具(原名);它们只经脚本调用。 */
  undeclarable?: string[];
  error?: string;
  ms: number;
  missingVars: string[];
  connection?: "new" | "reused" | "reconnected";
};

export type McpBridge = {
  statuses(): McpServerStatus[];
  /** 全部工具名(桥接后的)。 */
  toolNames(): string[];
  activate(): void;
  ready(): Promise<void>;
  updateServers(servers: readonly ResolvedServer[]): void;
  /**
   * 只重开这一台连接失败的服务器(例如登录之后),不动其他服务器。
   * 没有这台、它没有失败或仍在准备时返回 undefined,什么都不做。
   */
  reconnect(name: string): Promise<McpServerStatus | undefined>;
  /**
   * 每次运行开始时调用:等登录的服务器,存储里的凭据自上次失败后变了才重开那一台。
   * 没有服务器在等登录时不读文件;重开失败照常留在 failed,不抛错。
   */
  reconnectSignedIn(): Promise<void>;
  waitForPending(): Promise<void>;
  close(): Promise<void>;
};

/** 桥接记的四种事件,装在 ext/event 的 payload 里;kind 是判别字段。 */
export type McpEvent =
  | { kind: "project-skipped"; file: string }
  | {
      kind: "server";
      server: string;
      phase: "starting" | "ready" | "failed" | "closed";
      transport: "stdio" | "http";
      era?: "modern" | "legacy";
      protocolVersion?: string;
      serverInfo?: { name?: string; version?: string };
      toolCount?: number;
      /** 服务器列出的工具数(过滤前)。 */
      listed?: number;
      instructions?: string;
      error?: string;
      warning?: string;
      ms?: number;
      connection?: McpServerStatus["connection"];
    }
  | {
      kind: "rpc";
      server: string;
      direction: "send" | "receive";
      method?: string;
      id?: number | string;
      bytes: number;
      /** 原文,Authorization 已遮蔽。 */
      body: string;
      truncated?: boolean;
      bodyRef?: ContentRef;
    }
  | { kind: "log"; server: string; line: string }
  | { kind: "tools"; server: string; added: string[]; removed: string[]; total: number };

function emit(log: EventLog, ev: McpEvent): void {
  const { kind, ...payload } = ev;
  log.append({ type: "ext/event", at: now(), source: "mcp", kind, payload });
}

/** 从日志事件读回桥接事件;不是 MCP 的返回 undefined。 */
export function mcpEvent(e: AgentEvent): McpEvent | undefined {
  if (e.type !== "ext/event" || e.source !== "mcp") return undefined;
  return { kind: e.kind, ...e.payload } as McpEvent;
}

/** 主屏与检视器的一行;rpc 与 log 不上屏(检视器的事件视图有全文)。 */
export function renderMcpEvent(
  e: AgentEvent,
): { tone: "notice" | "danger" | "subtle"; text: string } | undefined {
  const m = mcpEvent(e);
  if (!m) return undefined;
  if (m.kind === "project-skipped")
    return { tone: "danger", text: `◇ project MCP skipped: ${m.file}` };
  if (m.kind === "server") {
    if (m.phase === "ready")
      return {
        tone: "notice",
        text: `◇ mcp ${m.server}: ready · ${m.transport} · ${m.era ?? ""} ${m.protocolVersion ?? ""} · ${m.toolCount ?? 0} catalog tools${m.listed !== undefined && m.listed !== m.toolCount ? ` · ${m.listed} remote tools listed` : ""} · ${m.ms ?? 0}ms`,
      };
    if (m.phase === "failed" || m.phase === "closed")
      return {
        tone: "danger",
        // 错误本身多半已经以服务器名开头,这一行前面写过了。
        text: `◇ mcp ${m.server}: ${m.phase}${m.error ? ` · ${m.error.replace(`mcp ${m.server}: `, "")}` : ""}`,
      };
    return {
      tone: "subtle",
      text: `· mcp ${m.server}: Connecting${m.warning ? ` · ${m.warning}` : ""}`,
    };
  }
  if (m.kind === "tools") {
    if (m.added.length + m.removed.length === 0 || m.total === m.added.length) return undefined;
    return {
      tone: "notice",
      text: `◇ mcp ${m.server}: tools changed · +${m.added.length} −${m.removed.length} · ${m.total} total · applies from the next request`,
    };
  }
  return undefined;
}

const MAX_NAME = 64;

export function sanitizeName(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** 无损短名保持可读;清洗、分隔或截断会混淆身份时,用原始二元组稳定消歧。 */
export function bridgedName(server: string, tool: string): string {
  const safeServer = sanitizeName(server);
  const safeTool = sanitizeName(tool);
  const full = `mcp__${safeServer}__${safeTool}`;
  if (
    full.length <= MAX_NAME &&
    safeServer === server &&
    safeTool === tool &&
    !server.includes("__") &&
    !server.endsWith("_")
  )
    return full;
  const hash = createHash("sha1")
    .update(JSON.stringify([server, tool]))
    .digest("hex")
    .slice(0, 12);
  return `${full.slice(0, MAX_NAME - 13)}_${hash}`;
}

const RESOURCE_OPERATIONS = ["list", "templates", "read"] as const;

/** 包装原输出 schema 后,局部引用也必须跟随 structuredContent 的位置。 */
function relocateResultSchema(schema: unknown, schemaMap = false): unknown {
  if (Array.isArray(schema)) return schema.map((item) => relocateResultSchema(item));
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => {
      if (schemaMap) return [key, relocateResultSchema(value)];
      if (key === "$ref" && typeof value === "string" && (value === "#" || value.startsWith("#/")))
        return [key, `#/properties/structuredContent${value.slice(1)}`];
      if (["const", "enum", "default", "examples"].includes(key)) return [key, value];
      return [
        key,
        relocateResultSchema(
          value,
          [
            "properties",
            "patternProperties",
            "dependentSchemas",
            "dependencies",
            "$defs",
            "definitions",
          ].includes(key),
        ),
      ];
    }),
  );
}

/** 程序读取完整 CallToolResult,服务器声明只描述其中的 structuredContent。 */
export function createMcpResultSchema(schema?: Record<string, unknown>): TSchema {
  return Type.Object(
    {
      content: Type.Array(
        Type.Object(
          {
            type: Type.String(),
            text: Type.Optional(Type.String()),
            data: Type.Optional(Type.String()),
            mimeType: Type.Optional(Type.String()),
          },
          { additionalProperties: true },
        ),
      ),
      structuredContent: Type.Optional(
        Type.Unsafe(schema ? (relocateResultSchema(schema) as Record<string, unknown>) : {}),
      ),
      isError: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: true },
  );
}

/** 资源操作返回带服务器身份的原资源页,不冒充 tools/call wrapper。 */
function resourceResultSchema(operation: (typeof RESOURCE_OPERATIONS)[number]): TSchema {
  const resource = Type.Object(
    {
      uri: Type.String(),
      text: Type.Optional(Type.String()),
      blob: Type.Optional(Type.String()),
      mimeType: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  );
  return Type.Object(
    {
      server: Type.String(),
      ...(operation === "read"
        ? { uri: Type.String(), contents: Type.Array(resource) }
        : {
            [operation === "list" ? "resources" : "resourceTemplates"]: Type.Array(
              Type.Object({}, { additionalProperties: true }),
            ),
            nextCursor: Type.Optional(Type.String()),
          }),
    },
    { additionalProperties: true },
  );
}

/** 只缩服务器段,为最长操作预留同一预算;审批的服务器与操作分段始终可还原。 */
export function resourceToolName(
  server: string,
  operation: (typeof RESOURCE_OPERATIONS)[number],
): string {
  const prefix = "mcp_resource__";
  const serverBudget = MAX_NAME - prefix.length - 2 - "templates".length;
  const safe = sanitizeName(server).replace(/_+/g, "_");
  let segment = safe;
  if (!safe || safe !== server || safe.endsWith("_") || safe.length > serverBudget) {
    const hash = createHash("sha1").update(server).digest("hex").slice(0, 12);
    const stem = safe.slice(0, serverBudget - 13).replace(/_+$/, "") || "server";
    segment = `${stem}_${hash}`;
  }
  return `${prefix}${segment}__${operation}`;
}

function wildcard(pattern: string): RegExp {
  return new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
  );
}

export function toolAllowed(name: string, enabled?: string[], disabled?: string[]): boolean {
  if (enabled && enabled.length > 0 && !enabled.some((p) => wildcard(p).test(name))) return false;
  if (disabled?.some((p) => wildcard(p).test(name))) return false;
  return true;
}

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
};

/** 模型收的四种图片;其余图片与音频写盘或只给描述。尺寸与字节上限在工具结果定稿处统一处理。 */
const inlineImage = (mimeType: string | undefined): mimeType is ImageInput["mimeType"] =>
  ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType as string);

/** 模型内容保留原顺序;程序值只在本次执行内携带,原始线路另由 Recording 保存。 */
export function contentToResult(result: McpCallResult, opts: { dir?: string } = {}): ToolResult {
  const parts: ToolContent[] = [];
  for (const c of result.content) {
    if (c.type === "text") parts.push({ type: "text", text: (c as { text: string }).text });
    else if (c.type === "image" || c.type === "audio") {
      const b = c as { data: string; mimeType: string };
      if (c.type === "image" && inlineImage(b.mimeType)) {
        parts.push({ type: "image", data: b.data, mimeType: b.mimeType });
        continue;
      }
      const bytes = Buffer.from(b.data, "base64");
      if (opts.dir) {
        mkdirSync(opts.dir, { recursive: true });
        // 调用 ID 会跨轮复用;文件身份由写盘方分配。
        const file = join(opts.dir, `${randomUUID()}.${EXT[b.mimeType] ?? "bin"}`);
        writeFileSync(file, bytes, { flag: "wx" });
        parts.push({
          type: "text",
          text: `[${c.type} ${b.mimeType}, ${bytes.length} bytes, saved to ${file}]`,
        });
      } else
        parts.push({
          type: "text",
          text: `[${c.type} ${b.mimeType}, ${bytes.length} bytes, not saved]`,
        });
    } else if (c.type === "resource") {
      const r = (
        c as { resource: { uri: string; text?: string; blob?: string; mimeType?: string } }
      ).resource;
      if (r.text === undefined && r.blob !== undefined && inlineImage(r.mimeType)) {
        parts.push({ type: "text", text: `[resource ${r.uri}]` });
        parts.push({ type: "image", data: r.blob, mimeType: r.mimeType });
        continue;
      }
      parts.push({
        type: "text",
        text:
          r.text !== undefined
            ? `[resource ${r.uri}]\n${r.text}`
            : `[resource ${r.uri}${r.mimeType ? ` ${r.mimeType}` : ""}${r.blob !== undefined ? `, ${Buffer.byteLength(r.blob, "base64")} bytes` : ""}, binary not inlined]`,
      });
    } else if (c.type === "resource_link") {
      const l = c as { uri: string; name?: string };
      parts.push({ type: "text", text: `[resource link ${l.name ? `${l.name} ` : ""}${l.uri}]` });
    } else parts.push({ type: "text", text: `[${c.type} content, not rendered]` });
  }
  if (
    result.structuredContent !== undefined &&
    parts.every((part) => part.type === "text" && !part.text.trim())
  ) {
    parts.push({ type: "text", text: JSON.stringify(result.structuredContent, null, 2) });
  }
  if (result.isError && parts.length === 0)
    parts.push({ type: "text", text: "tool reported an error without a message" });
  const { _meta: _ignored, ...structuredContent } = result as McpCallResult & { _meta?: unknown };
  return {
    content: parts,
    structuredContent: structuredContent as JsonValue,
    ...(result.isError !== undefined && { isError: result.isError }),
  };
}

/** 文字预算沿原调用结果口径,图片位置和字节不参与字符截断。 */
function limitResult(converted: ToolResult, ctx: ToolContext, max: number): ToolResult {
  const length = contentText(converted.content).length;
  if (length > max) {
    let remaining = max;
    let used = 0;
    let textBlocks = 0;
    converted.content = converted.content.map((block) => {
      if (block.type !== "text") return block;
      // 文字块之间的换行也计入原有文本预算;图像字节不消耗它。
      if (textBlocks++ > 0 && remaining > 0) {
        remaining--;
        used++;
      }
      const end = /[\uD800-\uDBFF]/.test(block.text[remaining - 1] ?? "")
        ? remaining - 1
        : remaining;
      const text = block.text.slice(0, Math.max(0, end));
      remaining -= text.length;
      used += text.length;
      return { type: "text", text };
    });
    const original = ctx.output?.path;
    const location =
      ctx.output?.ref.missingFrom !== undefined
        ? `; raw recording incomplete from byte ${ctx.output.ref.missingFrom}; available prefix: ${original}`
        : original
          ? `; full raw MCP result: ${original}`
          : "";
    converted.content.push({
      type: "text",
      text: `[truncated text to ${used} chars of ${length}${location}]`,
    });
  }
  return converted;
}

export type ConnectOptions = {
  log: EventLog;
  artifactsDir?: string;
  tools: Tool[];
  mcp?: McpConfig;
  clientVersion?: string;
  createClient?: (
    server: ResolvedServer,
    opts: ConstructorParameters<typeof McpClient>[2],
  ) => McpClientType;
  connections?: McpConnections;
  reconnect?: string[];
  /** 比较登录状态用的凭据存储;缺省是用户目录下那一份。 */
  authStore?: McpAuthStore;
  /** 候选会话先准备资源,成功后才切换连接事件的归属。 */
  activate?: boolean;
  /** scope退休时中止尚未接纳的连接准备。 */
  signal?: AbortSignal;
  /** 真正撤回的定义使当前选择失效;关闭候选与资源释放不改变会话事实。 */
  onToolsRemoved?: (names: readonly string[]) => void;
};

export function createMcpBridge(
  servers: readonly ResolvedServer[],
  opts: ConnectOptions,
): McpBridge {
  const pool = opts.connections ?? new McpConnections();
  type Binding = {
    server: ResolvedServer;
    key: string;
    status: McpServerStatus;
    live: boolean;
    started: boolean;
    preparing: boolean;
    controller: AbortController;
    installed: string[];
    /** 上次失败是在等登录时,当时存储里这台凭据的指纹;其余情况没有这个键。 */
    signIn?: string;
    connection?: Connection;
    refresh?: () => void;
    releasing?: Promise<void>;
    cleanupError?: unknown;
    initialError?: Error;
  };
  const bindings = new Set<Binding>();
  const current = new Map<string, Binding>();
  const statuses = new Map<string, McpServerStatus>();
  const pending = new Set<Promise<void>>();
  const names = new Set<string>();
  const owner = {};
  let initializing = true;
  let updateRevision = 0;
  let active = opts.activate !== false;
  let closed = false;
  let closing: Promise<void> | undefined;

  const track = (work: Promise<void>): Promise<void> => {
    pending.add(work);
    void work.then(
      () => pending.delete(work),
      () => pending.delete(work),
    );
    return work;
  };
  const settle = async () => {
    while (pending.size) await Promise.allSettled([...pending]);
  };
  const forgetRetired = (binding: Binding) => {
    if (!binding.live && !binding.preparing && !binding.connection && !binding.cleanupError)
      bindings.delete(binding);
  };
  const release = (binding: Binding): Promise<void> => {
    if (!binding.connection) {
      forgetRetired(binding);
      return Promise.resolve();
    }
    if (binding.releasing) return binding.releasing;
    const connection = binding.connection;
    binding.releasing = pool
      .release(connection)
      .then(() => {
        delete binding.connection;
        binding.cleanupError = undefined;
        if (!binding.live) {
          binding.status.phase = "closed";
          delete binding.status.error;
        }
        forgetRetired(binding);
      })
      .catch((error) => {
        binding.cleanupError = error;
        binding.status.phase = "failed";
        binding.status.error = `cleanup failed: ${(error as Error).message}`;
        if (!closed)
          emit(opts.log, {
            kind: "log",
            server: binding.server.name,
            line: binding.status.error,
          });
        throw error;
      })
      .finally(() => {
        delete binding.releasing;
      });
    return binding.releasing;
  };
  const retire = (binding: Binding, invalidate = false) => {
    if (!binding.live) return;
    // 入口先同步失活,旧模型批次持有的闭包同样不能继续dispatch。
    binding.live = false;
    binding.controller.abort();
    if (binding.connection) {
      if (binding.refresh) binding.connection.listeners.delete(binding.refresh);
      binding.connection.deactivate(owner);
    }
    const removed = new Set(binding.installed);
    for (let index = opts.tools.length - 1; index >= 0; index--)
      if (removed.has(opts.tools[index]?.name ?? "")) opts.tools.splice(index, 1);
    for (const name of removed) names.delete(name);
    binding.installed = [];
    if (invalidate && removed.size) opts.onToolsRemoved?.([...removed]);
    binding.status.phase = "closed";
    binding.status.toolCount = 0;
    delete binding.status.error;
    if (removed.size)
      emit(opts.log, {
        kind: "tools",
        server: binding.server.name,
        added: [],
        removed: [...removed],
        total: 0,
      });
    emit(opts.log, {
      kind: "server",
      server: binding.server.name,
      phase: "closed",
      transport: binding.status.transport,
    });
    void track(release(binding)).catch(() => {});
  };

  /** 读不了存储时返回固定值:文件修好之前不重试,修好后指纹自然不同。 */
  const authStamp = (binding: Binding): string => {
    try {
      return (opts.authStore ?? new McpAuthStore()).stamp(
        binding.server.name,
        binding.server.config.url ?? "",
      );
    } catch {
      return "unreadable";
    }
  };
  const prepare = async (binding: Binding, initial: boolean) => {
    const { server, status } = binding;
    const started = Date.now();
    let installed: string[] = [];
    let installing = false;
    delete binding.signIn;
    try {
      const { connection, reused, ready } = pool.acquire(
        server,
        opts,
        opts.reconnect?.includes(server.name),
        binding.controller.signal,
      );
      binding.connection = connection;
      await ready;
      if (!binding.live || closed) {
        await release(binding);
        return;
      }
      Object.assign(status, connection.status, {
        connection: reused
          ? "reused"
          : opts.reconnect?.includes(server.name)
            ? "reconnected"
            : "new",
      });
      if (!reused || active) connection.activate(owner, opts.log);
      const install = () => {
        if (!binding.live || closed) return;
        const before = new Set(installed);
        const definitions = connection.definitions.filter((d) =>
          toolAllowed(d.name, server.config.enabledTools, server.config.disabledTools),
        );
        const occupied = new Set(
          opts.tools.filter((tool) => !before.has(tool.name)).map((tool) => tool.name),
        );
        const namespace = {
          name: server.name,
          ...(status.serverInfo?.name && { description: status.serverInfo.name }),
          ...(status.instructions && { instructions: status.instructions }),
        };
        const undeclarable: string[] = [];
        const fresh: Tool[] = definitions.map((definition) => {
          const name = bridgedName(server.name, definition.name);
          if (occupied.has(name))
            throw new Error(`mcp ${server.name}: duplicate tool name ${name} (${definition.name})`);
          occupied.add(name);
          // 照 pi 的 isDemoted(extensions/mcp/index.ts):声明出去会让每个请求整体被拒,改走脚本。
          let exposure = resolveToolExposure(server.config, definition.name);
          if (exposure === "direct" && !declarableSchema(definition.inputSchema)) {
            exposure = "codemode";
            undeclarable.push(definition.name);
          }
          return {
            name,
            exposure,
            namespace,
            description: definition.description ?? definition.title ?? "",
            parameters: (definition.inputSchema ?? { type: "object" }) as unknown as TSchema,
            outputSchema: createMcpResultSchema(definition.outputSchema),
            concurrency: "sequential",
            async execute(args, ctx) {
              if (closed) throw new Error("This MCP session is closed");
              if (!binding.live) throw new Error(`MCP server ${server.name} is unavailable`);
              const result = await connection
                .call(
                  opts.log,
                  definition.name,
                  args,
                  ctx.signal,
                  server.config.toolTimeoutMs ?? 60000,
                )
                .catch((error: unknown) => {
                  if (error instanceof McpOutcomeUnknownError)
                    throw new ToolOutcomeUnknownError(error.message, { cause: error });
                  throw error;
                });
              ctx.output?.write(JSON.stringify(result));
              const converted = contentToResult(result, {
                ...(opts.artifactsDir && { dir: opts.artifactsDir }),
              });
              return {
                ...limitResult(converted, ctx, opts.mcp?.maxResultChars ?? 100000),
                details: { server: server.name, tool: definition.name },
              };
            },
          };
        });
        if (connection.capabilities.resources) {
          for (const operation of RESOURCE_OPERATIONS) {
            const name = resourceToolName(server.name, operation);
            if (occupied.has(name))
              throw new Error(`mcp ${server.name}: duplicate resource tool name ${name}`);
            occupied.add(name);
            const read = operation === "read";
            fresh.push({
              name,
              exposure: server.config.exposure ?? "codemode",
              namespace,
              description: read
                ? `Read a concrete resource URI from MCP server ${server.name}. Returns text, supported images, or a binary description. Does not open local files or fetch URLs.`
                : `List one page of ${operation === "templates" ? "resource URI templates" : "resources"} from MCP server ${server.name}. Pass nextCursor unchanged to continue. Does not read resource contents.`,
              parameters: read
                ? Type.Object(
                    { uri: Type.String({ minLength: 1 }) },
                    { additionalProperties: false },
                  )
                : Type.Object(
                    { cursor: Type.Optional(Type.String()) },
                    { additionalProperties: false },
                  ),
              concurrency: "sequential",
              outputSchema: resourceResultSchema(operation),
              async execute(args, ctx) {
                if (closed) throw new Error("This MCP session is closed");
                if (!binding.live) throw new Error(`MCP server ${server.name} is unavailable`);
                const input = args as { uri?: string; cursor?: string };
                const timeout = server.config.toolTimeoutMs ?? 60000;
                const raw = read
                  ? await connection.readResource(
                      opts.log,
                      (args as { uri: string }).uri,
                      ctx.signal,
                      timeout,
                    )
                  : operation === "templates"
                    ? await connection.listResourceTemplates(
                        opts.log,
                        input.cursor,
                        ctx.signal,
                        timeout,
                      )
                    : await connection.listResources(opts.log, input.cursor, ctx.signal, timeout);
                ctx.output?.write(JSON.stringify(raw));
                const { _meta: _ignored, ...data } = raw as typeof raw & { _meta?: unknown };
                const payload = {
                  server: server.name,
                  ...(read && { uri: input.uri }),
                  ...data,
                };
                const content: McpContent[] = read
                  ? (raw as McpReadResult).contents.map((resource) => ({
                      type: "resource",
                      resource,
                    }))
                  : [{ type: "text", text: JSON.stringify(payload, null, 2) }];
                const converted = contentToResult({ content });
                converted.structuredContent = payload as JsonValue;
                return {
                  ...limitResult(converted, ctx, opts.mcp?.maxResultChars ?? 100000),
                  details: {
                    server: server.name,
                    method: read
                      ? "resources/read"
                      : operation === "templates"
                        ? "resources/templates/list"
                        : "resources/list",
                    ...(read && { uri: input.uri }),
                  },
                };
              },
            });
          }
        }
        const remaining = new Map(fresh.map((tool) => [tool.name, tool]));
        for (let i = opts.tools.length - 1; i >= 0; i--) {
          const name = opts.tools[i]?.name ?? "";
          if (!before.has(name)) continue;
          const replacement = remaining.get(name);
          if (replacement) {
            opts.tools[i] = replacement;
            remaining.delete(name);
          } else opts.tools.splice(i, 1);
        }
        opts.tools.push(...remaining.values());
        installed = fresh.map((t) => t.name);
        binding.installed = installed;
        status.phase = connection.status.phase;
        status.toolCount = fresh.length;
        if (undeclarable.length) status.undeclarable = undeclarable;
        else delete status.undeclarable;
        const added = installed.filter((name) => !before.has(name));
        const current = new Set(installed);
        const removed = [...before].filter((name) => !current.has(name));
        opts.onToolsRemoved?.([
          ...removed,
          ...fresh
            .filter((tool) => before.has(tool.name) && tool.exposure === "hidden")
            .map((tool) => tool.name),
        ]);
        for (const name of removed) names.delete(name);
        for (const name of added) names.add(name);
        if (added.length || removed.length)
          emit(opts.log, {
            kind: "tools",
            server: server.name,
            added,
            removed,
            total: installed.length,
          });
      };
      // 本地命名冲突只保留本scope旧目录,不能阻断共享连接的其他scope刷新。
      const refresh = () => {
        if (!binding.live || closed) return;
        try {
          install();
        } catch (error) {
          emit(opts.log, {
            kind: "log",
            server: server.name,
            line: `tool catalog update failed: ${(error as Error).message}`,
          });
        }
      };
      binding.refresh = refresh;
      connection.listeners.add(refresh);
      installing = true;
      install();
      if (!binding.live || closed) return;
      emit(opts.log, {
        kind: "server",
        server: server.name,
        phase: "ready",
        transport: status.transport,
        ...(status.era && { era: status.era }),
        ...(status.protocolVersion && { protocolVersion: status.protocolVersion }),
        ...(status.serverInfo && { serverInfo: status.serverInfo }),
        ...(status.instructions && { instructions: status.instructions }),
        toolCount: status.toolCount,
        listed: connection.definitions.length,
        ms: status.ms,
        connection: status.connection,
      });
    } catch (caught) {
      let error: unknown = caught;
      if (!binding.live || closed) return;
      if (binding.connection) {
        if (binding.refresh) binding.connection.listeners.delete(binding.refresh);
        binding.connection.deactivate(owner);
        try {
          await release(binding);
        } catch (cleanupError) {
          error = new AggregateError(
            [error, cleanupError],
            `mcp ${server.name}: initialization and cleanup failed: ${(error as Error).message}; ${(cleanupError as Error).message}`,
          );
        }
      }
      if (!binding.live || closed) return;
      status.phase = "failed";
      status.toolCount = 0;
      status.ms = Date.now() - started;
      status.error = (error as Error).message;
      if (server.config.url && asksForSignIn(server.name, status.error))
        binding.signIn = authStamp(binding);
      // 连接失败原事件由Connection记;安装失败属于scope,在这里记录。
      if (installing)
        emit(opts.log, {
          kind: "server",
          server: server.name,
          phase: "failed",
          transport: status.transport,
          error: status.error,
          ms: status.ms,
        });
      if (initial && (installing || server.config.required))
        binding.initialError = new Error(
          server.config.required && !installing
            ? `mcp server ${server.name} is required but failed: ${status.error}`
            : status.error,
          { cause: error },
        );
    } finally {
      binding.preparing = false;
      forgetRetired(binding);
    }
  };
  const start = (binding: Binding, initial: boolean) => {
    binding.started = true;
    binding.preparing = true;
    return track(Promise.resolve().then(() => prepare(binding, initial)));
  };
  const add = (server: ResolvedServer): void => {
    const binding: Binding = {
      server: structuredClone(server),
      key: mcpServerKey(server),
      live: true,
      started: false,
      preparing: false,
      controller: new AbortController(),
      installed: [],
      status: {
        name: server.name,
        source: server.source,
        exposure: server.config.exposure ?? "codemode",
        phase: "starting",
        transport: server.config.url ? "http" : "stdio",
        toolCount: 0,
        ms: 0,
        missingVars: [...server.missing],
      },
    };
    bindings.add(binding);
    current.set(server.name, binding);
    statuses.set(server.name, binding.status);
    if (!initializing) void start(binding, false).catch(() => {});
  };
  const updateServers = (next: readonly ResolvedServer[]) => {
    if (closed) throw new Error("This MCP session is closed");
    const revision = ++updateRevision;
    const desired = new Map(next.map((server) => [server.name, server]));
    for (const [name, binding] of current) {
      if (closed || revision !== updateRevision) return;
      if (!desired.has(name) || binding.key !== mcpServerKey(desired.get(name) as ResolvedServer)) {
        current.delete(name);
        retire(binding, true);
        // 退休事件可同步登记新定义;旧操作不能再撤掉或覆盖重入接纳的结果。
        if (closed || revision !== updateRevision) return;
      }
    }
    for (const server of desired.values()) {
      if (closed || revision !== updateRevision) return;
      const binding = current.get(server.name);
      if (!binding) add(server);
      else {
        binding.server.source = server.source;
        binding.status.source = server.source;
      }
    }
  };
  const waitForPending = async () => {
    await settle();
    const errors = [...bindings].flatMap((binding) =>
      binding.cleanupError ? [binding.cleanupError] : [],
    );
    if (errors.length) throw new AggregateError(errors, "MCP session cleanup failed");
  };
  const close = (): Promise<void> => {
    if (closing) return closing;
    const retry = [...bindings].filter((binding) => binding.cleanupError);
    closed = true;
    opts.signal?.removeEventListener("abort", onAbort);
    // 先持有关闭promise,防止日志订阅者或client.close同步重入造成二次释放。
    closing = Promise.resolve()
      .then(async () => {
        await settle();
        await Promise.allSettled(retry.map(release));
        const errors = [...bindings].flatMap((binding) =>
          binding.cleanupError ? [binding.cleanupError] : [],
        );
        if (errors.length) throw new AggregateError(errors, "MCP session cleanup failed");
      })
      .catch((error) => {
        closing = undefined;
        throw error;
      });
    for (const binding of current.values()) retire(binding);
    current.clear();
    return closing;
  };
  const onAbort = () => void close().catch(() => {});
  let preparation: Promise<void> | undefined;
  const ready = (): Promise<void> =>
    (preparation ??= (async () => {
      try {
        // 初装沿原声明顺序准备;变更后的最新binding仍纳入同一轮首装校验。
        do {
          for (const binding of current.values()) {
            if (!binding.live || binding.started) continue;
            await start(binding, true);
            if (binding.live && binding.initialError) throw binding.initialError;
          }
          await settle();
        } while ([...current.values()].some((binding) => binding.live && !binding.started));
        if (closed) throw new Error("MCP connection preparation cancelled");
        const errors = [...current.values()].flatMap((binding) =>
          binding.initialError ? [binding.initialError] : [],
        );
        if (errors.length) throw errors[0];
        initializing = false;
      } catch (error) {
        try {
          await close();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            `MCP initialization failed: ${(error as Error).message}`,
          );
        }
        throw error;
      }
    })());
  const snapshot = (status: McpServerStatus): McpServerStatus => {
    const connection = current.get(status.name)?.connection;
    return {
      ...status,
      missingVars: [...status.missingVars],
      ...(status.phase === "ready" && connection && { phase: connection.status.phase }),
      ...(connection?.status.error && { error: connection.status.error }),
    };
  };
  const reconnect = async (name: string): Promise<McpServerStatus | undefined> => {
    const binding = current.get(name);
    // 失败的准备已经放掉连接:同一个绑定重新走一遍准备即可,不需要先撤再登记。
    if (
      closed ||
      initializing ||
      !binding?.live ||
      binding.preparing ||
      binding.connection ||
      binding.status.phase !== "failed"
    )
      return undefined;
    binding.status.phase = "starting";
    delete binding.status.error;
    await start(binding, false);
    return current.get(name) === binding ? snapshot(binding.status) : undefined;
  };
  const reconnectSignedIn = async (): Promise<void> => {
    // 指纹没变就不再试:同一份凭据再连一次结果相同。
    const signedIn = [...current.values()].filter(
      (binding) => binding.signIn !== undefined && authStamp(binding) !== binding.signIn,
    );
    await Promise.allSettled(signedIn.map((binding) => reconnect(binding.server.name)));
  };
  const bridge: McpBridge = {
    statuses: () => [...statuses.values()].map(snapshot),
    toolNames: () => [...names],
    activate: () => {
      if (closed) throw new Error("This MCP session is closed");
      active = true;
      for (const binding of current.values()) binding.connection?.activate(owner, opts.log);
    },
    ready,
    updateServers,
    reconnect,
    reconnectSignedIn,
    waitForPending,
    close,
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  // 同步交出owner可管理的scope;外层绑定登记与取消后,ready才开始首装。
  if (opts.signal?.aborted) onAbort();
  else updateServers(servers);
  return bridge;
}

/** 一行状态,/mcp 与 /slots 用。 */
export function describeStatus(s: McpServerStatus): string {
  const phase =
    s.phase === "starting" ? "Connecting" : s.phase[0]?.toUpperCase() + s.phase.slice(1);
  const head = `${s.name.padEnd(12)} ${phase.padEnd(10)}`;
  if (s.phase === "failed") return `${head} ${s.error ?? "unknown error"} (${s.ms}ms)`;
  const info = [
    s.transport,
    s.era ?? "",
    s.protocolVersion ?? "",
    s.connection ?? "",
    `${s.toolCount} tools`,
    `${s.ms}ms`,
  ]
    .filter(Boolean)
    .join(" · ");
  const undeclarable = s.undeclarable?.length
    ? ` · not declared, parameter names a provider rejects; call from codemode scripts: ${s.undeclarable.join(", ")}`
    : "";
  return `${head} ${info}${s.error ? ` · ${s.error}` : ""}${s.missingVars.length > 0 ? ` · unset: ${s.missingVars.join(", ")}` : ""}${undeclarable}`;
}
