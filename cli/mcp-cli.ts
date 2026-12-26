// clarook mcp:不开会话就能增删、检查 MCP 服务器,以及登录与登出。
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { mcpLogin, mcpLogout } from "./mcp/login.js";
import { addMcpServer, listMcpServers, removeMcpServer } from "./mcp/manage.js";
import { projectDirectoryTrusted } from "./project-trust.js";
import { openUrl } from "./terminal-extras.js";
import { plainDisplayText } from "./tui-format.js";
import { wrongUsage } from "./usage-error.js";

const USAGE = `Usage:
  clarook mcp add NAME [--env KEY=VALUE]... -- COMMAND [ARGS...]   add a server started with a command
  clarook mcp add NAME [--header "NAME: VALUE"]... URL             add a server reached over HTTP
  clarook mcp remove NAME                                          remove a server
  clarook mcp list           connect to every server and show its state; exits 1 if one fails
  clarook mcp login NAME     sign in to an HTTP MCP server with OAuth
  clarook mcp logout NAME    delete the stored credentials for that server

add and remove change mcp.servers in your config; with --local (-l), mcpServers in ./.mcp.json.
Values may refer to environment variables: --env 'API_KEY=\${API_KEY}' (in single quotes) keeps the key out of the file.
list, login and logout use both files. list and login use ./.mcp.json only when this folder is trusted.
Sign-in opens the authorization page and waits for approval on http://127.0.0.1.
If the browser runs on another machine, paste the redirected URL here and press Enter.`;

/** 参数写法不对:打印原因与用法,以 2 退出。 */
class UsageError extends Error {}

const [command, ...given] = process.argv.slice(2);
const cwd = process.cwd();

/** -- 之后的部分原样归服务器的命令,自己的选项只从前面认。 */
function options(args: readonly string[]) {
  const end = args.indexOf("--");
  const own = end < 0 ? args : args.slice(0, end);
  try {
    const { values, positionals } = parseArgs({
      args: [...own],
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        local: { type: "boolean", short: "l" },
        env: { type: "string", multiple: true },
        header: { type: "string", multiple: true },
      },
    });
    return { values, positionals, command: end < 0 ? undefined : args.slice(end + 1) };
  } catch (error) {
    throw new UsageError(errorMessage(error));
  }
}

/** 命令行没有会话可问:项目文件里的服务器只在目录已记住许可或 projectTrust 为 always 时可用。 */
const trusted = (config: ReturnType<typeof loadConfig>["config"]) =>
  projectDirectoryTrusted(cwd, { projectTrust: config.defaults?.projectTrust });

async function run(): Promise<number> {
  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE);
    return 0;
  }
  const { values, positionals, command: server } = options(given);
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const [name, url, ...extra] = positionals;
  const local = values.local ?? false;
  const plain = !values.env && !values.header && !server;
  if (command === "add" && name !== undefined && !extra.length) {
    console.log(
      addMcpServer(loadConfig().config, cwd, local, {
        name,
        ...(url !== undefined && { url }),
        ...(server && { command: server }),
        ...(values.env && { env: values.env }),
        ...(values.header && { headers: values.header }),
      }),
    );
    return 0;
  }
  if (command === "remove" && name !== undefined && url === undefined && plain) {
    console.log(removeMcpServer(loadConfig().config, cwd, local, name));
    return 0;
  }
  if (command === "list" && name === undefined && plain && !local) {
    const abort = new AbortController();
    let stopped = 0;
    // 服务器各在自己的进程组里,关掉终端不会带走它们,三种停止信号都要走清理。
    for (const [name, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
      ["SIGHUP", 129],
    ] as const)
      process.once(name, () => {
        stopped ||= code;
        abort.abort();
      });
    const { config } = loadConfig();
    const result = await listMcpServers(config, cwd, {
      trusted: trusted(config),
      signal: abort.signal,
    });
    if (stopped) return stopped;
    console.log(result.lines.join("\n") || "No MCP servers configured.");
    if (result.skipped) console.error(result.skipped);
    return result.failed ? 1 : 0;
  }
  if (
    (command === "login" || command === "logout") &&
    name !== undefined &&
    url === undefined &&
    plain &&
    !local
  ) {
    const { config } = loadConfig();
    if (command === "logout") {
      console.log(mcpLogout(name, config, cwd));
      return 0;
    }
    const abort = new AbortController();
    process.once("SIGINT", () => abort.abort());
    // 粘贴回来的跳转地址从标准输入读一行;标准输入不是终端时不等它。
    const pasted = new Promise<string | undefined>((resolve) => {
      if (!process.stdin.isTTY) return;
      process.stdin.setEncoding("utf8").once("data", (line) => resolve(String(line)));
    });
    const signedIn = await mcpLogin(name, config, cwd, {
      project: trusted(config),
      signal: abort.signal,
      pasted,
      open: (url) => {
        console.log(`Open this page to sign in:\n${url}\n`);
        openUrl(url);
      },
    });
    // 授权服务器给的范围在这一行里。
    console.log(plainDisplayText(signedIn));
    process.stdin.pause();
    return 0;
  }
  console.error(wrongUsage("mcp", command, USAGE));
  return 2;
}

run().then(
  (code) => process.exit(code),
  (error) => {
    // 报错里可能有服务器给的文字。
    console.error(plainDisplayText(errorMessage(error)));
    if (error instanceof UsageError) console.error(`\n${USAGE}`);
    process.exit(error instanceof UsageError ? 2 : 1);
  },
);
