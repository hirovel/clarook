import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

declare const __CLAROOK_BUILD__: string | undefined;

/** 包根目录与版本号:源码运行(src/)与 dist/bundle 安装运行分别在上一层与上两层。 */
export function clarookPackage(): { root: string; version?: string } | undefined {
  for (const path of ["../", "../../"]) {
    const root = new URL(path, import.meta.url);
    try {
      const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));
      if (pkg.name === "clarook")
        return {
          root: fileURLToPath(root),
          ...(typeof pkg.version === "string" && { version: pkg.version }),
        };
    } catch {
      // 没有元数据就看上一层;缺少元数据的开发环境也要能启动。
    }
  }
  return undefined;
}

/**
 * 写进会话文件的版本。打包产物带构建戳:0.2.0+20261225093000.b4890e4,即提交时间(UTC)与提交号,
 * 写法照 Go 的伪版本,可以直接按时间比先后。发版之间版本号不变,只记版本号分不出新旧产物。
 * 源码运行没有构建戳。
 */
export const VERSION = `${clarookPackage()?.version ?? "unknown"}${
  typeof __CLAROOK_BUILD__ === "string" ? __CLAROOK_BUILD__ : ""
}`;
