// clarook mcp add / remove / list:只改服务器声明,或把声明的服务器各连一次报告结果;不开会话。
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { defaultConfigPath, type KernelConfig, updateConfig } from "../../src/config.js";
import { EventLog } from "../../src/log.js";
import { inside } from "../tools/fs.js";
import { plainDisplayText } from "../tui-format.js";
import { visibleWidth } from "../ui/index.js";
import { toolAllowed } from "./bridge.js";
import {
  loadMcpServers,
  type McpServerConfig,
  mcpConfigOf,
  mcpServerDeclarations,
  type ProjectMcpFile,
  type ResolvedServer,
  readProjectMcpFile,
} from "./config.js";
import { McpConnections } from "./connections.js";
import { McpAuthStore, mcpAuthPath } from "./oauth.js";
import { updateProjectMcpServers } from "./policy.js";

type Servers = Record<string, unknown>;
type ServerInput = {
  name: string;
  /** 不带 -- 时的位置参数:地址。 */
  url?: string;
  /** -- 之后的命令与参数,原样保存,不经过 shell。 */
  command?: readonly string[];
  /** 每项写作 KEY=VALUE。 */
  env?: readonly string[];
  /** 每项写作 "NAME: VALUE",与 curl 和多数服务器的安装说明相同。 */
  headers?: readonly string[];
};

const projectFile = (cwd: string) => join(cwd, ".mcp.json");

/** 配置本身只要求名字不空;控制字符与会撞上对象原型的三个名字另拒,免得写进去之后显示不了、删不掉。 */
function assertName(name: string): void {
  if (
    !name.trim() ||
    name !== name.trim() ||
    /\p{Cc}/u.test(name) ||
    ["__proto__", "constructor", "prototype"].includes(name)
  )
    throw new Error("A server name must not be blank, padded with spaces or a reserved word.");
}

/** 报错只说该怎么写,不带原值:值多半是凭据。 */
function pairs(values: readonly string[], pattern: RegExp, usage: string): Record<string, string> {
  return Object.fromEntries(
    values.map((value) => {
      const match = pattern.exec(value);
      if (!match) throw new Error(usage);
      return [match[1] as string, match[2] as string];
    }),
  );
}

function serverConfig(input: ServerInput): McpServerConfig {
  const { url, command, env = [], headers = [] } = input;
  if (command) {
    if (url !== undefined) throw new Error("Give either a URL or -- COMMAND, not both.");
    const [program, ...args] = command;
    if (!program?.trim()) throw new Error("Put the command that starts the server after --.");
    if (headers.length) throw new Error("--header applies to servers with a URL.");
    return {
      command: program,
      ...(args.length && { args }),
      ...(env.length && {
        env: pairs(env, /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s, "--env takes KEY=VALUE."),
      }),
    };
  }
  // 地址里可以引用 ${VAR},展开之前不是合法网址,只查协议头。
  if (!url || !/^https?:\/\/\S+$/i.test(url) || (!url.includes("${") && !URL.canParse(url)))
    throw new Error("Give an http(s) URL, or put the command that starts the server after --.");
  if (env.length) throw new Error("--env applies to servers started with a command.");
  return {
    url,
    ...(headers.length && {
      headers: pairs(
        headers,
        /^([!#$%&'*+.^_`|~0-9A-Za-z-]+):[ \t]*([^\r\n]*)$/,
        '--header takes "NAME: VALUE".',
      ),
    }),
  };
}

function userServers(config: Pick<KernelConfig, "mcp">): Servers {
  const servers = config.mcp?.servers ?? {};
  if (typeof servers !== "object" || Array.isArray(servers))
    throw new Error(`mcp.servers must be an object in the config: ${defaultConfigPath()}`);
  return servers as Servers;
}

function updateServers(cwd: string, local: boolean, change: (servers: Servers) => Servers): void {
  if (local) {
    const file = projectFile(cwd);
    // 克隆来的仓库里它可能是指向别处 JSON 的链接;写穿它就改了用户的别的文件。
    if (existsSync(file) && !inside(realpathSync.native(cwd), realpathSync.native(file)))
      throw new Error(`${file} is a link to a file outside this folder. Edit that file directly.`);
    updateProjectMcpServers(cwd, change);
  } else
    updateConfig((config) => ({
      ...config,
      mcp: { ...config.mcp, servers: change(userServers(config)) },
    }));
}

/** 另一处有没有同名声明;只用来补一句说明,项目文件写坏了不拦住对用户配置的改动。 */
function declaredElsewhere(
  config: KernelConfig,
  cwd: string,
  local: boolean,
  name: string,
): boolean {
  if (local) return Object.hasOwn(userServers(config), name);
  try {
    return Object.hasOwn(readProjectMcpFile(cwd)?.servers ?? {}, name);
  } catch {
    return false;
  }
}

export function addMcpServer(
  config: KernelConfig,
  cwd: string,
  local: boolean,
  input: ServerInput,
): string {
  const { name } = input;
  assertName(name);
  const server = serverConfig(input);
  const file = local ? projectFile(cwd) : defaultConfigPath();
  updateServers(cwd, local, (servers) => {
    if (Object.hasOwn(servers, name))
      throw new Error(
        `MCP server ${name} is already in ${file}. Remove it first: clarook mcp remove ${local ? "--local " : ""}${name}`,
      );
    // 项目文件与 Claude Code 共用,它靠 type 认远端服务器;Clarook 读的时候不看这个键。
    return { ...servers, [name]: local && server.url ? { type: "http", ...server } : server };
  });
  const values = Object.values(server.env ?? server.headers ?? {});
  return [
    `Added MCP server ${name} to ${file}. Check it with: clarook mcp list`,
    ...(local ? ["It is used only while this folder is trusted."] : []),
    ...(local && values.some((value) => !value.includes("${"))
      ? [
          `Values are stored as given. Before sharing the file, replace secrets with \${NAME} to read them from the environment.`,
        ]
      : []),
    ...(declaredElsewhere(config, cwd, local, name)
      ? [
          local
            ? "Your config has a server of the same name, and that one is used."
            : "It is used instead of the server of the same name in ./.mcp.json.",
        ]
      : []),
  ].join("\n");
}

export function removeMcpServer(
  config: KernelConfig,
  cwd: string,
  local: boolean,
  name: string,
): string {
  const file = local ? projectFile(cwd) : defaultConfigPath();
  let url: unknown;
  updateServers(cwd, local, (servers) => {
    if (!Object.hasOwn(servers, name))
      throw new Error(
        `No MCP server named ${name} in ${file}.${
          declaredElsewhere(config, cwd, local, name)
            ? local
              ? " It is in your config; omit --local."
              : " It is in ./.mcp.json; use --local."
            : ""
        }`,
      );
    const { [name]: removed, ...rest } = servers;
    url = (removed as McpServerConfig | null)?.url;
    return rest;
  });
  // 只删声明。登录凭据按“名字 + 地址”另存,删不删由用户定;删掉声明之后 logout 找不到地址,所以在这里说清楚。
  const signedIn = typeof url === "string" && new McpAuthStore().get(name, url);
  return `Removed MCP server ${name} from ${file}.${
    signedIn
      ? `\nIts stored sign-in stays in ${mcpAuthPath()}. To delete it, add the server again and run: clarook mcp logout ${name}`
      : ""
  }`;
}

/**
 * 同时连接全部服务器,每台一行。trusted 为 false 时项目的 .mcp.json 连读都不读:
 * 未受信目录里的命令不该因为一条查看命令就被启动。
 */
export async function listMcpServers(
  config: KernelConfig,
  cwd: string,
  options: { trusted: boolean; signal?: AbortSignal },
): Promise<{ lines: string[]; skipped?: string; failed: boolean }> {
  const file = projectFile(cwd);
  const project: ProjectMcpFile | null = options.trusted ? (readProjectMcpFile(cwd) ?? null) : null;
  const mcp = mcpConfigOf(config.mcp);
  const servers = new Map(
    // npx 会先用当前目录 node_modules 里的同名程序,所以没受信时连自己的服务器也不在这个目录里起。
    loadMcpServers(mcp, options.trusted ? cwd : homedir(), process.env, project).map((server) => [
      server.name,
      server,
    ]),
  );
  const connections = new McpConnections();
  let failed = false;
  const connect = async (server: ResolvedServer): Promise<string> => {
    const where = `${server.config.url ? "http" : "stdio"} · ${basename(server.source)}`;
    // 日志只在内存里:这里没有会话,往返记录用完就丢。
    const { connection, ready } = connections.acquire(
      server,
      { log: new EventLog(), ...(mcp && { mcp }) },
      false,
      options.signal,
    );
    try {
      await ready;
      const { enabledTools, disabledTools } = server.config;
      const tools = connection.definitions.filter((tool) =>
        toolAllowed(tool.name, enabledTools, disabledTools),
      ).length;
      return `ready · ${tools} ${tools === 1 ? "tool" : "tools"} · ${where}`;
    } catch (error) {
      failed = true;
      const unset = server.missing.length ? ` · unset variables: ${server.missing.join(", ")}` : "";
      return `failed · ${where}${unset} · ${(error as Error).message.replace(`mcp ${server.name}: `, "")}`;
    }
  };
  try {
    const rows = await Promise.all(
      mcpServerDeclarations(mcp, project).map(async ({ name, source, config: declared }) => {
        const server = servers.get(name);
        return {
          name: plainDisplayText(name).replace(/\s+/g, " "),
          state: server
            ? await connect(server)
            : `disabled · ${declared.url ? "http" : "stdio"} · ${basename(source)}`,
        };
      }),
    );
    const width = Math.max(0, ...rows.map(({ name }) => visibleWidth(name)));
    return {
      lines: rows.map(
        ({ name, state }) => `${name}${" ".repeat(width - visibleWidth(name))}  ${state}`,
      ),
      ...(!options.trusted &&
        existsSync(file) && {
          skipped: `Skipped ${file}: this folder is not trusted. Open Clarook here and choose Trust and remember, or set projectTrust.`,
        }),
      failed,
    };
  } finally {
    // stdio 服务器各在自己的进程组里,不关掉会留在后台。
    await connections.close();
  }
}
