// 连接持有协议状态,会话持有日志和工具包装。引用归零才关闭,候选会话失败不影响原会话。

import { AsyncLocalStorage } from "node:async_hooks";
import { now } from "../../src/events.js";
import type { EventLog } from "../../src/log.js";
import type { McpEvent, McpServerStatus } from "./bridge.js";
import {
  type McpCallHooks,
  type McpCapabilities,
  McpClient,
  type McpClientOptions,
  type McpToolDef,
} from "./client.js";
import type { McpConfig, ResolvedServer } from "./config.js";
import type { AskUser } from "./elicitation.js";
import { isUnavailable } from "./errors.js";
import { mcpBearer } from "./oauth.js";
import { callFailure, connectionFailure } from "./redact.js";

export type ConnectionOptions = {
  log: EventLog;
  mcp?: McpConfig;
  clientVersion?: string;
  createClient?: (server: ResolvedServer, opts: McpClientOptions) => McpClient;
  /** 有界面时给:服务器向用户要输入时由它弹表单。没有就不向服务器声明这项能力。 */
  askUser?: AskUser;
};

export class Connection {
  readonly status: McpServerStatus;
  readonly client: McpClient;
  definitions: McpToolDef[] = [];
  capabilities: McpCapabilities = {};
  readonly listeners = new Set<() => void>();
  references = 0;
  /** 没连上是因为服务器此刻用不了,过一会儿再试可能就好。 */
  unavailable = false;
  private active: { log: EventLog; owner: object } | undefined;
  private readonly owners = new Map<object, EventLog>();
  private readonly scope = new AsyncLocalStorage<EventLog>();
  private readonly requests = new Map<number | string, EventLog>();
  private closing: Promise<void> | undefined;
  private refreshing = false;
  private refreshAgain = false;
  private preparationCancelled = false;
  /** 连上以后进程退出的时刻。 */
  exitedAt?: number;

  constructor(
    readonly key: string,
    readonly server: ResolvedServer,
    opts: ConnectionOptions,
    ending: AbortSignal,
  ) {
    this.active = { log: opts.log, owner: this };
    this.status = {
      name: server.name,
      phase: "starting",
      transport: server.config.url ? "http" : "stdio",
      toolCount: 0,
      ms: 0,
      missingVars: server.missing,
    };
    const clientOpts: McpClientOptions = {
      ...(opts.clientVersion && { clientVersion: opts.clientVersion }),
      ...(opts.mcp?.protocolVersions && { protocolVersions: opts.mcp.protocolVersions }),
      ...(opts.askUser && { elicitation: true }),
      requestTimeoutMs: server.config.toolTimeoutMs ?? 60000,
      onRpc: (direction, message) => {
        const id = message.id;
        const response = direction === "receive" && !message.method && id !== undefined;
        const log =
          direction === "send"
            ? (this.scope.getStore() ?? this.active?.log)
            : response
              ? this.requests.get(id)
              : this.active?.log;
        if (direction === "send" && message.method && id !== undefined && log)
          this.requests.set(id, log);
        if (response) this.requests.delete(id);
        // 已结束请求的迟到响应与客户端的 pending 表一致丢弃,不串到后来激活的会话。
        if (!log) return;
        const body = JSON.stringify(message, (k, v) =>
          k.toLowerCase() === "authorization" ? "<redacted>" : v,
        );
        const limit = opts.mcp?.maxResultChars ?? 100000;
        const truncated = body.length > limit;
        const recording = log.recording;
        const stored = truncated
          ? recording?.open(`MCP ${server.name} ${direction} RPC`)
          : undefined;
        if (stored) {
          for (let start = 0; start < body.length; ) {
            let end = Math.min(start + 64 * 1024, body.length);
            if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1] ?? "")) end--;
            stored.write(body.slice(start, end));
            start = end;
          }
        }
        const end = /[\uD800-\uDBFF]/.test(body[limit - 1] ?? "") ? limit - 1 : limit;
        this.emit(
          {
            kind: "rpc",
            server: server.name,
            direction,
            ...(message.method && { method: message.method }),
            ...(id !== undefined && { id }),
            bytes: Buffer.byteLength(body),
            body: truncated ? `${body.slice(0, end)}…` : body,
            ...(truncated && { truncated: true }),
            ...(stored && { bodyRef: { ...stored.ref, bytes: stored.bytes } }),
          },
          log,
        );
      },
      onRequestSettled: (id) => this.requests.delete(id),
      // 连上以后才退出时,最后一行会随工具的报错发给模型。
      cleanReason: (line) => connectionFailure(server, line),
      onLog: (line) => this.emit({ kind: "log", server: server.name, line }),
      onNotification: (method) => {
        if (method === "notifications/tools/list_changed" && this.capabilities.tools)
          void this.refreshTools();
      },
      onSessionRenewed: (info) => {
        this.capabilities = info.capabilities ?? {};
        void this.refreshTools();
      },
      onExit: (code, signal) => {
        if (this.status.phase !== "ready") return;
        this.exitedAt = Date.now();
        this.status.phase = "closed";
        this.status.error = `process exited (code ${code ?? "null"}${signal ? `, signal ${signal}` : ""})`;
        this.emit({
          kind: "server",
          server: server.name,
          phase: "closed",
          transport: this.status.transport,
          error: this.status.error,
        });
      },
    };
    const c = server.config;
    const transport = c.url
      ? {
          url: c.url,
          ...(c.headers && { headers: c.headers }),
          auth: mcpBearer(server.name, c.url, {
            ...(c.headers && { headers: c.headers }),
            ending,
          }),
        }
      : {
          command: c.command ?? "",
          ...(c.args && { args: c.args }),
          ...(c.env && { env: c.env }),
          ...(c.cwd && { cwd: c.cwd }),
        };
    this.client =
      opts.createClient?.(server, clientOpts) ?? new McpClient(server.name, transport, clientOpts);
  }

  /** 激活归属是 bridge 生命周期;同一日志的新旧 bridge 不能互相解除。 */
  activate(owner: object, log: EventLog): void {
    this.owners.delete(owner);
    this.owners.set(owner, log);
    this.active = { owner, log };
  }

  deactivate(owner: object): void {
    this.owners.delete(owner);
    if (this.active?.owner !== owner) return;
    const last = [...this.owners].at(-1);
    this.active = last ? { owner: last[0], log: last[1] } : undefined;
  }

  /** 尚未接纳的准备取消后,迟到响应与stderr都不能再写入退休scope。 */
  cancelPreparation(): void {
    this.preparationCancelled = true;
    this.active = undefined;
    this.requests.clear();
  }

  emit(event: McpEvent, log = this.active?.log): void {
    const { kind, ...payload } = event;
    log?.append({ type: "ext/event", at: now(), source: "mcp", kind, payload });
  }

  async connect(): Promise<void> {
    if (this.preparationCancelled) throw new Error("MCP connection preparation cancelled");
    const started = Date.now();
    const { name, config, missing } = this.server;
    this.emit({
      kind: "server",
      server: name,
      phase: "starting",
      transport: this.status.transport,
      ...(missing.length && { warning: `unset variables kept as-is: ${missing.join(", ")}` }),
    });
    try {
      if (!config.url && !config.command)
        throw new Error("server needs either command (stdio) or url (http)");
      const info = await this.client.connect(config.startupTimeoutMs ?? 10000);
      if (this.preparationCancelled) throw new Error("MCP connection preparation cancelled");
      this.capabilities = info.capabilities ?? {};
      // 取第一份工具表时就占着:期间的变化通知只记下,连上以后再取,旧表不会后到盖掉新的。
      this.refreshing = true;
      this.definitions = await this.listTools();
      if (this.preparationCancelled) throw new Error("MCP connection preparation cancelled");
      Object.assign(this.status, info, {
        phase: "ready",
        toolCount: this.definitions.length,
        ms: Date.now() - started,
      });
      this.refreshing = false;
      if (this.refreshAgain) void this.refreshTools();
    } catch (caught) {
      this.unavailable = isUnavailable(caught);
      // 原错误不挂在 cause 上:它的文字里可能有配置里的密钥。
      const error = new Error(connectionFailure(this.server, caught));
      this.status.phase = "failed";
      this.status.error = error.message;
      this.status.ms = Date.now() - started;
      this.emit({
        kind: "server",
        server: name,
        phase: "failed",
        transport: this.status.transport,
        error: this.status.error,
        ms: this.status.ms,
      });
      throw error;
    }
  }

  private async listTools(): Promise<McpToolDef[]> {
    return this.capabilities.tools ? this.client.listTools() : [];
  }

  private async refreshTools(): Promise<void> {
    this.refreshAgain = true;
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      while (this.refreshAgain && !this.closing) {
        this.refreshAgain = false;
        try {
          const definitions = await this.listTools();
          if (this.closing) return;
          this.definitions = definitions;
          for (const listener of this.listeners) listener();
        } catch (error) {
          this.emit({
            kind: "log",
            server: this.server.name,
            line: `tools/list after list_changed failed: ${connectionFailure(this.server, error)}`,
          });
        }
      }
    } finally {
      // 占用与任务同步收尾,不把已结束的任务留给后续通知。
      this.refreshing = false;
    }
  }

  /** 服务器或它前面的网关可能在报错里回显请求头:每次调用的报错都遮过才交出去。 */
  private run<T>(log: EventLog, operation: () => Promise<T>): Promise<T> {
    return this.scope.run(log, operation).catch((error: unknown) => {
      throw callFailure(this.server, error);
    });
  }

  call(
    log: EventLog,
    name: string,
    args: unknown,
    opts: { signal: AbortSignal; timeoutMs: number } & McpCallHooks,
  ) {
    return this.run(log, () => this.client.callTool(name, args, opts));
  }

  listResources(log: EventLog, cursor: string | undefined, signal: AbortSignal, timeoutMs: number) {
    return this.run(log, () => this.client.listResources(cursor, { signal, timeoutMs }));
  }

  listResourceTemplates(
    log: EventLog,
    cursor: string | undefined,
    signal: AbortSignal,
    timeoutMs: number,
  ) {
    return this.run(log, () => this.client.listResourceTemplates(cursor, { signal, timeoutMs }));
  }

  readResource(log: EventLog, uri: string, signal: AbortSignal, timeoutMs: number) {
    return this.run(log, () => this.client.readResource(uri, { signal, timeoutMs }));
  }

  close(): Promise<void> {
    // 引用已由调用方同步释放；先持有关闭操作，再进入客户端回调。
    this.closing ??= Promise.resolve()
      .then(async () => {
        await this.client.close();
        this.status.phase = "closed";
        delete this.status.error;
      })
      .catch((error) => {
        this.status.phase = "failed";
        this.status.error = `cleanup failed: ${(error as Error).message}`;
        this.closing = undefined;
        throw error;
      })
      .finally(() => {
        this.requests.clear();
        this.active = undefined;
        this.owners.clear();
        this.listeners.clear();
      });
    return this.closing;
  }
}

function canonical(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, item]) => [key, canonical(item)]),
        )
      : value;
}

/** 比较有效定义,不把对象键顺序当作连接变化。 */
export function mcpServerKey(server: ResolvedServer): string {
  const { toolExposure, ...config } = server.config;
  return JSON.stringify(
    canonical({
      name: server.name,
      config,
      ...(toolExposure && { toolExposure: Object.entries(toolExposure) }),
    }),
  );
}

/** 池持有opening与清理失败的引用;ready才可借出,归零后只保留清理责任。 */
export class McpConnections {
  private readonly entries = new Set<Connection>();
  private readonly opening = new Set<Promise<unknown>>();
  private closed = false;
  /** 池关完时中止。只释放一台(重连、/reload)不算:那台还在做的令牌刷新要做完。 */
  private readonly ending = new AbortController();

  acquire(
    server: ResolvedServer,
    opts: ConnectionOptions,
    reconnect = false,
    signal?: AbortSignal,
  ) {
    if (this.closed) throw new Error("MCP connections are closed");
    signal?.throwIfAborted();
    const {
      enabledTools: _enabled,
      disabledTools: _disabled,
      required: _required,
      exposure: _exposure,
      toolExposure: _toolExposure,
      ...identity
    } = server.config;
    const key = JSON.stringify(
      canonical({
        name: server.name,
        identity,
        protocolVersions: opts.mcp?.protocolVersions,
        maxResultChars: opts.mcp?.maxResultChars,
        clientVersion: opts.clientVersion,
        // 旧协议在握手时声明能不能弹表单,有界面与没有界面的会话不能共用一条连接。
        asks: opts.askUser !== undefined,
      }),
    );
    const existing =
      !reconnect &&
      [...this.entries].find(
        (connection) =>
          connection.key === key &&
          connection.references > 0 &&
          connection.status.phase === "ready",
      );
    if (existing) {
      existing.references++;
      return { connection: existing, reused: true, ready: Promise.resolve() };
    }
    const connection = new Connection(key, server, opts, this.ending.signal);
    connection.references = 1;
    this.entries.add(connection);
    // holder先拿到lease再开始准备;失败与取消的清理仍归这个holder释放。
    const cancel = () => {
      connection.cancelPreparation();
      void connection.close().catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const ready = Promise.resolve().then(async () => {
      try {
        await connection.connect();
        if (this.closed || signal?.aborted) {
          connection.cancelPreparation();
          throw new Error("MCP connection preparation cancelled");
        }
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
    });
    this.opening.add(ready);
    void ready.then(
      () => this.opening.delete(ready),
      () => this.opening.delete(ready),
    );
    return { connection, reused: false, ready };
  }

  async release(connection: Connection): Promise<void> {
    connection.references = Math.max(0, connection.references - 1);
    if (connection.references > 0) return;
    await connection.close();
    this.entries.delete(connection);
  }

  async close(): Promise<void> {
    this.closed = true;
    const entries = [...this.entries];
    for (const connection of entries)
      if (connection.status.phase === "starting") connection.cancelPreparation();
    const results = await Promise.allSettled(entries.map((connection) => connection.close()));
    await Promise.allSettled([...this.opening]);
    this.ending.abort();
    results.forEach((result, index) => {
      if (result.status === "fulfilled") this.entries.delete(entries[index] as Connection);
    });
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length) throw new AggregateError(errors, "MCP connection cleanup failed");
  }
}
