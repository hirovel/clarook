// MCP 登录与登出的入口逻辑:界面命令和 clarook mcp 共用。
import type { KernelConfig } from "../../src/config.js";
import { loadMcpServers, mcpConfigOf } from "./config.js";
import { loginMcp, McpAuthStore, parseChallenge } from "./oauth.js";

/** 按名字找一台可以 OAuth 登录的 HTTP 服务器。 */
function httpServer(config: KernelConfig, cwd: string, name: string) {
  const servers = loadMcpServers(mcpConfigOf(config.mcp), cwd);
  const found = servers.find((server) => server.name === name);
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
  return { url, oauth: oauth ?? {} };
}

export async function mcpLogin(
  name: string,
  config: KernelConfig,
  cwd: string,
  options: {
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
  const server = httpServer(config, cwd, name);
  const { connect, ...login } = options;
  // 先不带凭据问一次:服务器的拒绝里有元数据地址和它要的范围。问不到也能靠 well-known 继续。
  const challenge = await fetch(server.url, {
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
  const granted = await loginMcp(name, server.url, server.oauth, { ...login, challenge });
  const next =
    (await connect?.()) ?? "Its tools are available after the next reconnect or /reload.";
  return `Signed in to MCP server ${name}${granted.scope ? ` · scope ${granted.scope}` : ""}. ${next}`;
}

export function mcpLogout(name: string, config: KernelConfig, cwd: string): string {
  const server = httpServer(config, cwd, name);
  return new McpAuthStore().delete(name, server.url)
    ? `Signed out of MCP server ${name}. Stored credentials were deleted.`
    : `MCP server ${name} has no stored credentials.`;
}
