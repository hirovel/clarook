import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { Extension, ExtensionContext } from "clarook/dist/cli/extensions.js";

// 只看 write 与 edit 的路径,bash 仍能改这些文件:它防误改,不是隔离。
const PROTECTED = /(^|[\\/])(\.env(\.[^\\/]+)?|package-lock\.json|pnpm-lock\.yaml)$/;

export default ({ ui, cwd }: ExtensionContext): Extension => ({
  slots: {
    async approve(call, _origin, signal) {
      if (call.name !== "write" && call.name !== "edit") return true;
      const { path } = call.args as { path: string };
      // 同一个文件有多种写法(.env/.、指向它的链接),所以比对解析后的路径。
      const full = resolve(cwd, path);
      const real = existsSync(full) ? realpathSync(full) : full;
      if (!PROTECTED.test(full) && !PROTECTED.test(real)) return true;
      // 没有界面时 confirm 直接返回 false,所以一次性运行里一律拒绝。
      const allowed = await ui.confirm(
        "Protected file",
        `Let the agent change ${path}?`,
        signal && { signal },
      );
      return { allowed, reason: `${path} is protected. Ask the user to change it.` };
    },
  },
});
