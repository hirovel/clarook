// 把 MCP 服务器的工具与资源操作写成内核的 Tool:名字、声明、一次调用怎么发出去。
// 连接由 available() 现取;登记、替换与撤回在 bridge.ts。
import { createHash } from "node:crypto";
import { type TSchema, Type } from "@sinclair/typebox";
import type { EventLog } from "../../src/log.js";
import type { JsonValue } from "../../src/tool-result.js";
import { type Tool, type ToolAnnotations, ToolOutcomeUnknownError } from "../../src/tools.js";
import { wildcard } from "../wildcard.js";
import type { McpContent, McpReadResult, McpToolDef } from "./client.js";
import type { McpConfig, ResolvedServer } from "./config.js";
import type { Connection } from "./connections.js";
import type { AskUser } from "./elicitation.js";
import { McpOutcomeUnknownError } from "./errors.js";
import {
  callResultSchema,
  contentToResult,
  limitResult,
  progressReporter,
  type ResourceOperation,
  resourceResultSchema,
} from "./results.js";

const MAX_NAME = 64;

function sanitizeName(s: string): string {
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

/** 只缩服务器段,为最长操作预留同一预算;审批的服务器与操作分段始终可还原。 */
export function resourceToolName(server: string, operation: ResourceOperation): string {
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

/** 这台服务器的工具名开头;名字过长或要消歧时,bridgedName 只留前 MAX_NAME - 13 个字符。 */
export function toolPrefixes(server: string): string[] {
  return [
    `mcp__${sanitizeName(server)}__`.slice(0, MAX_NAME - 13),
    resourceToolName(server, "list").slice(0, -"list".length),
  ];
}

export function toolAllowed(name: string, enabled?: string[], disabled?: string[]): boolean {
  if (enabled && enabled.length > 0 && !enabled.some((p) => wildcard(p).test(name))) return false;
  if (disabled?.some((p) => wildcard(p).test(name))) return false;
  return true;
}

const ANNOTATION_HINTS = [
  "readOnlyHint",
  "destructiveHint",
  "idempotentHint",
  "openWorldHint",
] as const;

/** 服务器给的注解里只取四个布尔提示(照 pi);一个都没有时不带这个字段。 */
function annotationHints({ annotations }: McpToolDef): { annotations?: ToolAnnotations } {
  const hints = Object.fromEntries(
    ANNOTATION_HINTS.flatMap((hint) =>
      typeof annotations?.[hint] === "boolean" ? [[hint, annotations[hint]]] : [],
    ),
  );
  return Object.keys(hints).length ? { annotations: hints } : {};
}

/** 有的服务器(LM Studio)见到没有 properties 的 object 就拒绝整个请求;补一个空的,含义不变。照 pi 的 normalizeMcpInputSchema。 */
function declaredInput(schema: Record<string, unknown> = { type: "object" }): TSchema {
  return (schema.type === "object" && schema.properties === undefined
    ? { ...schema, properties: {} }
    : schema) as unknown as TSchema;
}

/** 一次调用用到的会话设置。 */
export type ToolCallOptions = {
  log: EventLog;
  artifactsDir?: string;
  mcp?: McpConfig;
  /** 有界面时给:服务器向用户要输入时由它弹表单。没有就不向服务器声明这项能力。 */
  askUser?: AskUser;
};

type ToolIdentity = Pick<Tool, "name" | "exposure" | "namespace">;

/** 服务器的一个工具。available 给出现在能接调用的连接,没有就抛出原因。 */
export function serverTool(
  server: ResolvedServer,
  definition: McpToolDef,
  identity: ToolIdentity,
  available: () => Connection,
  opts: ToolCallOptions,
): Tool {
  return {
    ...identity,
    description: definition.description ?? definition.title ?? "",
    ...annotationHints(definition),
    parameters: declaredInput(definition.inputSchema),
    outputSchema: callResultSchema(definition.outputSchema),
    concurrency: "sequential",
    async execute(args, ctx) {
      const progress = ctx.onUpdate && progressReporter(ctx.onUpdate);
      const { askUser } = opts;
      const result = await available()
        .call(opts.log, definition.name, args, {
          signal: ctx.signal,
          timeoutMs: server.config.toolTimeoutMs ?? 60000,
          ...(progress && { onProgress: progress.report }),
          ...(askUser && {
            ask: (form, signal) =>
              askUser({ server: server.name, tool: definition.name, form }, signal),
          }),
        })
        .catch((error: unknown) => {
          if (error instanceof McpOutcomeUnknownError)
            throw new ToolOutcomeUnknownError(error.message, { cause: error });
          throw error;
        })
        .finally(progress?.stop);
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
}

/** 服务器的一项资源操作:列资源、列模板或按 URI 读。 */
export function resourceTool(
  server: ResolvedServer,
  operation: ResourceOperation,
  identity: ToolIdentity,
  available: () => Connection,
  opts: ToolCallOptions,
): Tool {
  const read = operation === "read";
  return {
    ...identity,
    description: read
      ? `Read a concrete resource URI from MCP server ${server.name}. Returns text, supported images, or a binary description. Does not open local files or fetch URLs.`
      : `List one page of ${operation === "templates" ? "resource URI templates" : "resources"} from MCP server ${server.name}. Pass nextCursor unchanged to continue. Does not read resource contents.`,
    parameters: read
      ? Type.Object({ uri: Type.String({ minLength: 1 }) }, { additionalProperties: false })
      : Type.Object({ cursor: Type.Optional(Type.String()) }, { additionalProperties: false }),
    concurrency: "sequential",
    outputSchema: resourceResultSchema(operation),
    async execute(args, ctx) {
      const connection = available();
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
          ? await connection.listResourceTemplates(opts.log, input.cursor, ctx.signal, timeout)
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
  };
}
