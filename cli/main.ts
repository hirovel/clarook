// 统一入口:`clarook` 开界面;`clarook once "任务"` 一次性模式;`clarook replay 文件`;`clarook sessions` 列表与清理;`clarook packages` 安装与管理包;`clarook update` 更新自身与包;其余参数原样交给对应入口。
// 子命令词从 argv 里摘掉,各入口仍按自己的方式解析剩下的参数。
import { readFileSync } from "node:fs";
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
  sessions: () => import("./sessions-cli.js"),
  packages: () => import("./packages-cli.js"),
  update: () => import("./update-cli.js"),
  mcp: () => import("./mcp-cli.js"),
  llama: () => import("./llama-cli.js"),
  themes: () => import("./themes-cli.js"),
};
const target = sub !== undefined && sub in entries ? entries[sub] : undefined;
if (sub === "--version" || sub === "-v") {
  // 只读包元数据,不加载应用;源码运行与 dist/bundle 安装运行各看一层。
  let version = "unknown";
  for (const path of ["../package.json", "../../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
      if (pkg.name === "clarook" && typeof pkg.version === "string") {
        version = pkg.version;
        break;
      }
    } catch {
      // 看下一个候选。
    }
  }
  console.log(version);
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
} else if (process.stdin.isTTY && process.stdout.isTTY) {
  await import("./tui.js");
} else {
  // 输入或输出不是终端(管道、重定向):界面画不出来,按一次性模式跑。要强制开界面写 clarook tui。
  await import("./run.js");
}
