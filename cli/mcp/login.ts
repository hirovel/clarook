// MCP 登录与登出的入口逻辑:界面命令和 clarook mcp 共用。
import type { KernelConfig } from "../../src/config.js";
import { loadMcpServers, mcpConfigOf, readProjectMcpFile } from "./config.js";
import { loginMcp, McpAuthStore, parseChallenge, serverFetch } from "./oauth.js";

/**
 * 按名字找一台可以 OAuth 登录的 HTTP 服务器。project 为 false 时不认项目 .mcp.json 里的服务器:
 * 登录要向它的地址发请求,未受信目录里的地址不该因为一条登录命令就被联系。
 */
function httpServer(config: KernelConfig, cwd: string, name: string, project: boolean) {
  const file = readProjectMcpFile(cwd) ?? null;
  const servers = loadMcpServers(mcpConfigOf(config.mcp), cwd, process.env, project ? file : null);
  const found = servers.find((server) => server.name === name);
  if (!found && !project && file && name in file.servers)
    throw new Error(
      `MCP server ${name} comes from an untrusted project's .mcp.json. Trust the folder first: open Clarook there and choose Trust and remember, or set projectTrust.`,
    );
  if (!found) {
    const names = servers.filter((server) => server.config.url).map((server) => server.name);
    throw new Error(
      `No MCP server named ${name}.${names.length ? ` HTTP servers: ${names.join(", ")}.` : ""}`,
    );
  }
  const { url, headers, oauth } = found.config;
  if (!url) throw new Error(`MCP server ${name} uses stdio; OAuth applies to HTTP servers.`);
  if (Object.keys(headers ?? {}).some((key) => key.toLowerCase() === "authorization"))
    throw new Error(
      `MCP server ${name} has an Authorization header in its configuration; remove it to use OAuth.`,
    );
  return { url, headers: headers ?? {}, oauth: oauth ?? {} };
}

export async function mcpLogin(
  name: string,
  config: KernelConfig,
  cwd: string,
  options: {
    /** 项目 .mcp.json 是否在用:界面取会话的决定,命令行取记住的许可与 projectTrust。 */
    project: boolean;
    open: (url: string) => void | Promise<void>;
    pasted?: Promise<string | undefined>;
    signal?: AbortSignal;
    /**
     * 登录成功后由开着的会话接上这台服务器,返回结果的后半句;
     * 没有会话或它没有动连接时返回 undefined,沿用"下次重连"的说明。
     */
    connect?: () => Promise<string | undefined>;
  },
): Promise<string> {
  const server = httpServer(config, cwd, name, options.project);
  const { connect, project: _project, ...login } = options;
  // 先不带凭据问一次:服务器的拒绝里有元数据地址和它要的范围。问不到也能靠 well-known 继续。
  const challenge = await serverFetch(server.url, server.headers)(server.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: "{}",
    ...(options.signal && { signal: options.signal }),
  })
    .then(async (response) => {
      await response.body?.cancel().catch(() => {});
      return parseChallenge(response.headers.get("www-authenticate"));
    })
    .catch(() => ({}));
  const granted = await loginMcp(name, server.url, server.oauth, {
    ...login,
    headers: server.headers,
    challenge,
  });
  const next =
    (await connect?.()) ?? "Its tools are available after the next reconnect or /reload.";
  return `Signed in to MCP server ${name}${granted.scope ? ` · scope ${granted.scope}` : ""}. ${next}`;
}

export function mcpLogout(name: string, config: KernelConfig, cwd: string): string {
  // 登出只删本机存的凭据,不联系服务器,所以不看目录是否受信。
  const server = httpServer(config, cwd, name, true);
  return new McpAuthStore().delete(name, server.url)
    ? `Signed out of MCP server ${name}. Stored credentials were deleted.`
    : `MCP server ${name} has no stored credentials.`;
}
