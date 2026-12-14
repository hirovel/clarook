// clarook mcp login|logout NAME:不开会话就能完成 MCP 服务器的登录与登出。
import { loadConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { mcpLogin, mcpLogout } from "./mcp/login.js";
import { projectDirectoryTrusted } from "./project-trust.js";
import { openUrl } from "./terminal-extras.js";

const USAGE = `Usage:
  clarook mcp login NAME     sign in to an HTTP MCP server with OAuth
  clarook mcp logout NAME    delete the stored credentials for that server

NAME is a server from mcp.servers in the config or mcpServers in ./.mcp.json.
Sign-in opens the authorization page and waits for approval on http://127.0.0.1.
If the browser runs on another machine, paste the redirected URL here and press Enter.`;

const [command, name, ...extra] = process.argv.slice(2);
try {
  if (extra.length || !name || (command !== "login" && command !== "logout")) {
    console.log(USAGE);
    process.exit(command === undefined || command === "--help" ? 0 : 2);
  }
  const { config } = loadConfig();
  if (command === "logout") console.log(mcpLogout(name, config, process.cwd()));
  else {
    const abort = new AbortController();
    process.once("SIGINT", () => abort.abort());
    // 粘贴回来的跳转地址从标准输入读一行;标准输入不是终端时不等它。
    const pasted = new Promise<string | undefined>((resolve) => {
      if (!process.stdin.isTTY) return;
      process.stdin.setEncoding("utf8").once("data", (line) => resolve(String(line)));
    });
    console.log(
      await mcpLogin(name, config, process.cwd(), {
        // 没有会话可问:项目文件里的服务器只在目录已记住许可或 projectTrust 为 always 时可登录。
        project: projectDirectoryTrusted(process.cwd(), {
          projectTrust: config.defaults?.projectTrust,
        }),
        signal: abort.signal,
        pasted,
        open: (url) => {
          console.log(`Open this page to sign in:\n${url}\n`);
          openUrl(url);
        },
      }),
    );
    process.stdin.pause();
  }
  process.exit(0);
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
