import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = new URL("../", import.meta.url);
// 固定到仓库的输出目录,避免已删除或搬移的源码留在安装包中。
rmSync(new URL("dist/", root), { recursive: true, force: true });
// tsc 只产出类型声明;运行代码全部来自下面的打包。
const result = spawnSync(
  process.execPath,
  [fileURLToPath(new URL("node_modules/typescript/bin/tsc", root)), "-p", "tsconfig.build.json"],
  { cwd: fileURLToPath(root), stdio: "inherit" },
);
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

// 构建戳:提交时间(UTC)与提交号,照 Go 的伪版本;已跟踪的文件有未提交的改动时加 .dirty(与 git describe --dirty 同一口径)。根目录不是仓库就不盖,免得取到外层仓库的提交。
function buildStamp() {
  if (!existsSync(new URL(".git", root))) return "";
  const git = (...args) =>
    spawnSync("git", args, { cwd: fileURLToPath(root), encoding: "utf8" }).stdout?.trim() ?? "";
  const [seconds, commit] = git("show", "-s", "--abbrev=7", "--format=%ct %h", "HEAD").split(" ");
  if (!commit) return "";
  const time = new Date(Number(seconds) * 1000).toISOString().replace(/\D/g, "").slice(0, 14);
  return `+${time}.${commit}${git("status", "--porcelain", "--untracked-files=no") ? ".dirty" : ""}`;
}

// 命令行与公开入口一起打包并拆分共用块:扩展经包名导入的模块与命令行是同一份实例。
// 所有产物平铺在 dist/bundle/,源码里相对 import.meta.url 的路径(Worker、包根)因此对任何块都成立。
await build({
  absWorkingDir: fileURLToPath(root),
  entryPoints: {
    main: "cli/main.ts",
    sdk: "src/sdk.ts",
    extensions: "cli/extensions.ts",
    agent: "src/agent.ts",
    log: "src/log.ts",
    model: "src/model.ts",
    subagent: "src/subagent.ts",
    // Worker 与它的前导脚本按文件名在运行时定位,各自是入口。
    "codemode-worker": "src/codemode-worker.ts",
    "codemode-prelude": "src/codemode-prelude.ts",
    "image-decode": "src/image-decode.ts",
  },
  outdir: "dist/bundle",
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node22",
  define: { __CLAROOK_BUILD__: JSON.stringify(buildStamp()) },
  chunkNames: "chunk-[hash]",
  // ripgrep 按自身 __dirname 找可执行文件;quickjs-wasi 是随包依赖,Worker 直接从 node_modules 加载。
  // jiti 按自身位置 require 同目录的 babel.cjs,打进包会找不到;它是普通依赖,装在 node_modules。
  // photon-node 按自身 __dirname 读 photon_rs_bg.wasm;打进 ESM 产物后没有 __dirname,加载即失败。
  external: ["@vscode/ripgrep", "quickjs-wasi", "jiti", "@silvia-odwyer/photon-node"],
  // 打进来的 CommonJS 依赖会 require Node 内置模块,ESM 产物里需要一个真实的 require。
  banner: {
    js: 'import { createRequire as __clarookCreateRequire } from "node:module";\nconst require = __clarookCreateRequire(import.meta.url);',
  },
  logLevel: "warning",
});
