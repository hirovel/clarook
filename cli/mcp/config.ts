// MCP 配置:config.json 的 mcp.servers,加上项目根 .mcp.json 的 mcpServers(与 Claude Code 同形,便于复用现成文件)。
// 同名以 config.json 为准且整条覆盖。${VAR} 与 ${VAR:-default} 展开;缺失的变量原样保留并报出来。
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJsonText } from "../../src/config.js";
import { type McpExposure, parseMcpSetting } from "../../src/settings.js";

export type { McpExposure } from "../../src/settings.js";
/** 一台 MCP 服务器。command 走 stdio,url 走 Streamable HTTP。 */
export type McpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** 相对项目根。 */
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** HTTP 服务器的 OAuth 登录;没有配置 Authorization 头时才生效。 */
  oauth?: import("./oauth.js").McpOAuthConfig;
  /** 白名单先应用,黑名单后应用;通配 * ?。 */
  enabledTools?: string[];
  disabledTools?: string[];
  /** 只控制模型声明与发现,不扩大原工具过滤。 */
  exposure?: McpExposure;
  /** 原始业务工具名;精确项优先,再按声明顺序取首个 * 匹配。 */
  toolExposure?: Record<string, McpExposure>;
  startupTimeoutMs?: number;
  toolTimeoutMs?: number;
  /** true = 连不上就启动失败;缺省 false,只记事件。 */
  required?: boolean;
  enabled?: boolean;
};

export type McpConfig = {
  servers?: Record<string, McpServerConfig>;
  /** 工具结果字符上限,缺省 100000。 */
  maxResultChars?: number;
  /** 愿意说的协议版本,优先级从前到后;缺省 2026-07-28 再 2025-06-18。 */
  protocolVersions?: string[];
};

/** 配置文件里的 mcp 键对内核是不透明对象;这里给它形状。 */
export function mcpConfigOf(raw: unknown): McpConfig | undefined {
  return raw && typeof raw === "object" ? (raw as McpConfig) : undefined;
}

/** 文件配置与扩展登记共用同一曝光值域。 */
export function validateMcpExposure(config: McpServerConfig): void {
  if (config.exposure !== undefined) parseMcpSetting("exposure", config.exposure);
  if (config.toolExposure !== undefined) parseMcpSetting("toolExposure", config.toolExposure);
}

export function resolveToolExposure(config: McpServerConfig, name: string): McpExposure {
  const rules = config.toolExposure ?? {};
  if (Object.hasOwn(rules, name)) return rules[name] as McpExposure;
  for (const [pattern, exposure] of Object.entries(rules)) {
    if (!pattern.includes("*")) continue;
    const expression = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    if (new RegExp(`^${expression}$`).test(name)) return exposure;
  }
  return config.exposure ?? "codemode";
}

/** 展开 ${VAR} / ${VAR:-default};缺失且无缺省值的原样保留。 */
export function expandVars(
  s: string,
  env: Record<string, string | undefined> = process.env,
): { value: string; missing: string[] } {
  const missing: string[] = [];
  const value = s.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (m, name: string, def?: string) => {
      const v = env[name];
      if (v !== undefined) return v;
      if (def !== undefined) return def;
      missing.push(name);
      return m;
    },
  );
  return { value, missing };
}

function expandRecord(
  r: Record<string, string>,
  env: Record<string, string | undefined>,
  missing: string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(r)) {
    const e = expandVars(v, env);
    out[k] = e.value;
    missing.push(...e.missing);
  }
  return out;
}

export type ResolvedServer = {
  name: string;
  config: McpServerConfig;
  missing: string[];
  source: string;
};

export type ProjectMcpFile = {
  file: string;
  raw: string;
  servers: Record<string, McpServerConfig & { type?: string }>;
};

/** 一次读取项目配置;审核与连接共用这个快照,避免显示 A 却启动 B。 */
export function readProjectMcpFile(cwd: string): ProjectMcpFile | undefined {
  const file = join(cwd, ".mcp.json");
  if (!existsSync(file)) return undefined;
  const raw = readFileSync(file, "utf8");
  try {
    const parsed = parseJsonText(raw) as { mcpServers?: ProjectMcpFile["servers"] };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("expected a JSON object");
    const servers = parsed.mcpServers ?? {};
    if (typeof servers !== "object" || Array.isArray(servers))
      throw new Error("mcpServers must be an object");
    for (const [name, config] of Object.entries(servers))
      if (!config || typeof config !== "object" || Array.isArray(config))
        throw new Error(`mcpServers.${name} must be an object`);
    return { file, raw, servers };
  } catch (error) {
    // 解析器的报错带着原文片段,里面可能是请求头或环境变量的值。
    const reason = error instanceof SyntaxError ? "invalid JSON" : (error as Error).message;
    throw new Error(`failed to parse ${file}: ${reason}`);
  }
}

/** 项目审核里列出的一台服务器:值照文件原文,不展开变量。 */
export type ProjectMcpServerListing = {
  name: string;
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  env?: string[];
  headers?: string[];
  oauth?: string[];
};

/** 项目 .mcp.json 的快照与其中实际会连接的服务器;审核展示与连接用同一份快照。 */
export type ProjectMcpReview = {
  file: string;
  snapshot: ProjectMcpFile;
  servers: ProjectMcpServerListing[];
};

const written = (entries: Record<string, unknown>): string[] =>
  Object.entries(entries).map(([name, value]) => `${name}: ${String(value)}`);

/**
 * 读一次项目 .mcp.json,列出会连接的服务器:禁用的、被用户配置同名遮蔽的不列。
 * 值照文件原文给出(不展开):`${NAME}` 引用会在连接时取用户环境里的值,交给命令或发给远端,审核时要看得到。
 */
export function projectMcpReview(
  cwd: string,
  mcp: McpConfig | undefined,
  overrides: Readonly<Record<string, Pick<McpServerConfig, "exposure" | "toolExposure">>> = {},
): ProjectMcpReview | undefined {
  const snapshot = readProjectMcpFile(cwd);
  if (!snapshot) return undefined;
  const used = new Set(
    loadMcpServers(mcp, cwd, {}, snapshot, [], overrides)
      .filter((server) => server.source === snapshot.file)
      .map((server) => server.name),
  );
  const servers = Object.entries(snapshot.servers)
    .filter(([name]) => used.has(name))
    .map(([name, config]) => ({
      name,
      ...(config.command && { command: config.command }),
      ...(config.args && { args: config.args }),
      ...(config.cwd && { cwd: config.cwd }),
      ...(config.url && { url: config.url }),
      ...(config.env && { env: written(config.env) }),
      ...(config.headers && { headers: written(config.headers) }),
      ...(config.oauth && { oauth: written({ ...config.oauth }) }),
    }));
  return { file: snapshot.file, snapshot, servers };
}

/** 原始声明的唯一合并处;禁用项仍保留其来源与遮蔽权。 */
export function mcpServerDeclarations(
  mcp: McpConfig | undefined,
  project: ProjectMcpFile | null,
  registered: readonly { name: string; source: string; config: McpServerConfig }[] = [],
): { name: string; source: string; config: McpServerConfig }[] {
  const merged = new Map<string, { config: McpServerConfig; source: string }>();
  // 先放扩展原始声明,文件的禁用项也能整条遮蔽,不能从已过滤的连接反推名称。
  for (const { name, source, config } of registered) merged.set(name, { config, source });
  if (project) {
    for (const [name, c] of Object.entries(project.servers)) {
      const { type, ...rest } = c;
      void type;
      merged.set(name, { config: rest, source: project.file });
    }
  }
  for (const [name, c] of Object.entries(mcp?.servers ?? {}))
    merged.set(name, { config: c, source: "config.json" });
  return [...merged].map(([name, entry]) => ({ name, ...entry }));
}

/** 合并两处来源并展开变量。 */
export function loadMcpServers(
  mcp: McpConfig | undefined,
  cwd: string,
  env: Record<string, string | undefined> = process.env,
  project: ProjectMcpFile | null = readProjectMcpFile(cwd) ?? null,
  registered: readonly { name: string; source: string; config: McpServerConfig }[] = [],
  overrides: Readonly<Record<string, Pick<McpServerConfig, "exposure" | "toolExposure">>> = {},
): ResolvedServer[] {
  const out: ResolvedServer[] = [];
  for (const { name, ...entry } of mcpServerDeclarations(mcp, project, registered)) {
    const { source } = entry;
    const config = { ...entry.config, ...overrides[name] };
    validateMcpExposure(config);
    if (config.enabled === false) continue;
    const missing: string[] = [];
    const resolved: McpServerConfig = { ...config };
    if (config.args)
      resolved.args = config.args.map((a) => {
        const e = expandVars(a, env);
        missing.push(...e.missing);
        return e.value;
      });
    if (config.env) resolved.env = expandRecord(config.env, env, missing);
    if (config.headers) resolved.headers = expandRecord(config.headers, env, missing);
    if (config.oauth?.clientSecret) {
      const secret = expandVars(config.oauth.clientSecret, env);
      resolved.oauth = { ...config.oauth, clientSecret: secret.value };
      missing.push(...secret.missing);
    }
    if (config.url) {
      const e = expandVars(config.url, env);
      resolved.url = e.value;
      missing.push(...e.missing);
    }
    if (config.command || config.cwd) resolved.cwd = resolve(cwd, config.cwd ?? ".");
    out.push({ name, config: resolved, missing: [...new Set(missing)], source });
  }
  return out;
}
