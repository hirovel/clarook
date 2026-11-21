// 登记只归当前扩展宿主;配置快照与所有权在此固定,连接由scope桥接管理。
import { isDeepStrictEqual } from "node:util";
import { losslessJsonSnapshot } from "../../src/json-snapshot.js";
import { type McpServerConfig, validateMcpExposure } from "./config.js";

export type RegisteredMcpServer = { name: string; source: string; config: McpServerConfig };

/** oauth 只接受已知字段:写错的键不能悄悄失效。 */
function validOAuth(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const strings = new Set([
    "clientId",
    "clientSecret",
    "clientName",
    "scope",
    "authServerMetadataUrl",
  ]);
  return Object.entries(value).every(([key, item]) =>
    strings.has(key)
      ? typeof item === "string" && item.length > 0
      : key === "callbackPort" &&
        Number.isInteger(item) &&
        (item as number) > 0 &&
        (item as number) < 65536,
  );
}

function configSnapshot(raw: McpServerConfig): McpServerConfig {
  const copy = losslessJsonSnapshot(raw, "MCP configuration");
  if (!copy || typeof copy !== "object" || Array.isArray(copy))
    throw new Error("MCP configuration must be an object.");
  validateMcpExposure(copy as McpServerConfig);
  const stringKeys = new Set(["command", "cwd", "url"]);
  const arrayKeys = new Set(["args", "enabledTools", "disabledTools"]);
  const recordKeys = new Set(["env", "headers"]);
  for (const [key, value] of Object.entries(copy)) {
    const valid = stringKeys.has(key)
      ? typeof value === "string"
      : arrayKeys.has(key)
        ? Array.isArray(value) && value.every((item) => typeof item === "string")
        : recordKeys.has(key)
          ? value !== null &&
            typeof value === "object" &&
            !Array.isArray(value) &&
            Object.values(value).every((item) => typeof item === "string")
          : key === "exposure" || key === "toolExposure"
            ? true
            : key === "oauth"
              ? validOAuth(value)
              : key === "required" || key === "enabled"
                ? typeof value === "boolean"
                : key === "startupTimeoutMs" || key === "toolTimeoutMs"
                  ? typeof value === "number" && value > 0
                  : false;
    if (!valid) throw new Error(`Invalid MCP configuration field: ${key}.`);
  }
  const config = copy as McpServerConfig;
  if (
    (!config.command?.trim() && !config.url?.trim()) ||
    (config.command !== undefined && config.url !== undefined)
  )
    throw new Error("MCP configuration needs either command (stdio) or url (http).");
  return config;
}

export class McpServerRegistry {
  private readonly servers = new Map<string, RegisteredMcpServer>();
  private closed = false;
  private readonly onChange: (() => void) | undefined;

  constructor(onChange?: () => void, seed: readonly RegisteredMcpServer[] = []) {
    for (const { source, name, config } of seed) this.register(source, name, config);
    this.onChange = onChange;
  }

  register(source: string, name: string, config: McpServerConfig): void {
    this.assertOpen();
    if (!source.trim() || !name.trim())
      throw new Error("MCP registration requires a source and name.");
    const previous = this.servers.get(name);
    if (previous && previous.source !== source)
      throw new Error(`MCP server ${name} is already registered by ${previous.source}.`);
    const next = { source, name, config: configSnapshot(config) };
    if (
      isDeepStrictEqual(previous, next) &&
      isDeepStrictEqual(
        Object.keys(previous?.config.toolExposure ?? {}),
        Object.keys(next.config.toolExposure ?? {}),
      )
    )
      return;
    this.servers.set(name, next);
    this.onChange?.();
  }

  unregister(source: string, name: string): void {
    this.assertOpen();
    if (this.servers.get(name)?.source !== source) return;
    this.servers.delete(name);
    this.onChange?.();
  }

  entries(): RegisteredMcpServer[] {
    return [...this.servers.values()].map((entry) => ({
      ...entry,
      config: structuredClone(entry.config),
    }));
  }

  fork(onChange?: () => void): McpServerRegistry {
    this.assertOpen();
    return new McpServerRegistry(onChange, this.entries());
  }

  dispose(): void {
    this.closed = true;
    this.servers.clear();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Extension MCP registry is closed.");
  }
}
