// 统一入口:`clarook` 开界面;`clarook once "任务"` 一次性模式;`clarook replay 文件`;`clarook sessions` 列表与清理;`clarook packages` 安装与管理包;`clarook update` 更新自身与包;其余参数原样交给对应入口。
// 子命令词从 argv 里摘掉,各入口仍按自己的方式解析剩下的参数。
import { enableCompileCache } from "node:module";

// 让 Node 把编译结果存在它的缓存目录里,之后启动不再重新编译两百多个模块。NODE_DISABLE_COMPILE_CACHE=1 可关。
enableCompileCache();
const [sub, ...rest] = process.argv.slice(2);
const entries: Record<string, string> = {
  tui: "./tui.js",
  once: "./run.js",
  rpc: "./rpc.js",
  run: "./run.js",
  replay: "./replay.js",
  sessions: "./sessions-cli.js",
  packages: "./packages-cli.js",
  update: "./update-cli.js",
  mcp: "./mcp-cli.js",
  llama: "./llama-cli.js",
  themes: "./themes-cli.js",
};
const target = sub !== undefined && sub in entries ? entries[sub] : undefined;
if (sub === "--version" || sub === "-v") {
  const { installedVersion } = await import("./update-check.js");
  console.log(installedVersion() ?? "unknown");
} else if (target) {
  process.argv = [process.argv[0] as string, process.argv[1] as string, ...rest];
  await import(target);
} else if (process.stdin.isTTY && process.stdout.isTTY) {
  await import("./tui.js");
} else {
  // 输入或输出不是终端(管道、重定向):界面画不出来,按一次性模式跑。要强制开界面写 clarook tui。
  await import("./run.js");
}
