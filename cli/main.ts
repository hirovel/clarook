// 统一入口:`clarook` 开界面;`clarook once "任务"` 一次性模式;`clarook replay 文件`;`clarook inspect` 在另一个终端里跟着看;`clarook sessions` 列表与清理;`clarook packages` 安装与管理包;`clarook update` 更新自身与包;其余参数原样交给对应入口。
// 子命令词从 argv 里摘掉,各入口仍按自己的方式解析剩下的参数。
import { enableCompileCache } from "node:module";

// 让 Node 把编译结果存在它的缓存目录里,之后启动不再重新编译打包产物。NODE_DISABLE_COMPILE_CACHE=1 可关。
enableCompileCache();
// 工作目录已被删掉时,各入口在加载时取 process.cwd() 会抛出带堆栈的 ENOENT:在分派前报一行原因。
try {
  process.cwd();
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  console.error(
    "The current working directory no longer exists. Change to an existing directory and try again.",
  );
  process.exit(2);
}
const [sub, ...rest] = process.argv.slice(2);
// 写成字面量 import,打包时每个子命令各成一个按需加载的块。
const entries: Record<string, () => Promise<unknown>> = {
  tui: () => import("./tui.js"),
  once: () => import("./run.js"),
  rpc: () => import("./rpc.js"),
  run: () => import("./run.js"),
  replay: () => import("./replay.js"),
  inspect: () => import("./inspect-cli.js"),
  sessions: () => import("./sessions-cli.js"),
  packages: () => import("./packages-cli.js"),
  update: () => import("./update-cli.js"),
  mcp: () => import("./mcp-cli.js"),
  llama: () => import("./llama-cli.js"),
  themes: () => import("./themes-cli.js"),
};
/** 别家的子命令,这里写法不同。当成任务发出去是一次用户没想要的付费请求:后面最多再跟一个词时只说写法。 */
const elsewhere = ["resume", "continue", "login", "logout", "install", "remove"];
if (
  sub !== undefined &&
  elsewhere.includes(sub) &&
  rest.length <= 1 &&
  !/^-|\s/.test(rest[0] ?? "")
) {
  // 打印出来就是给人粘贴的:参数按 shell 加引号。
  const { shellArg } = await import("./crash-log.js");
  const arg = rest[0] && shellArg(rest[0]);
  const use: Record<string, string> = {
    resume: `clarook --resume${arg ? ` ${arg}` : ""}`,
    continue: "clarook --continue",
    login: "start clarook, then type /login",
    logout: "start clarook, then type /login and remove the key there",
    install: `clarook packages install ${arg || "SOURCE"}`,
    remove: `clarook packages remove ${arg || "SOURCE"}`,
  };
  console.error(
    `clarook has no "${sub}" command. Use: ${use[sub]}\nTo send this text as a task: clarook once -p ${shellArg([sub, ...rest].join(" "))}`,
  );
  process.exit(2);
}
const target = sub !== undefined && sub in entries ? entries[sub] : undefined;
const interactive = process.stdin.isTTY && process.stdout.isTTY;
// 恢复命令的 token 只有界面用,由它自己取走;别的入口先删掉,它们起的命令、MCP 服务器与扩展读不到。
if (target ? sub !== "tui" : !interactive) delete process.env.OSC7577_TOKEN;
if (sub === "--version" || sub === "-v") {
  // 只读包元数据,不加载应用。
  const { clarookPackage } = await import("../src/version.js");
  console.log(clarookPackage()?.version ?? "unknown");
} else if (target) {
  process.argv = [process.argv[0] as string, process.argv[1] as string, ...rest];
  // 会联网的子命令也认代理变量;界面、once、rpc 在各自入口里装,准备失败按它们的退出码处理。
  if (
    sub === "update" ||
    sub === "packages" ||
    sub === "mcp" ||
    sub === "llama" ||
    sub === "themes"
  ) {
    try {
      await (await import("./proxy.js")).useProxyFromEnv();
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    }
  }
  await target();
} else if (interactive) {
  await import("./tui.js");
} else {
  // 输入或输出不是终端(管道、重定向):界面画不出来,按一次性模式跑。要强制开界面写 clarook tui。
  await import("./run.js");
}
