// 编辑后检查:write 与 edit 写入成功后运行用户配置的一条命令(类型检查、lint)。
// 通过时工具结果一个字节都不变;失败时把输出的开头附在结果后面,模型在下一步就能看到并修。
// 命令来自用户的设置,不经审批:它和用户自己在终端里敲的命令同一来源。

import type { ToolContext } from "../../src/tools.js";
import { executeUserShell } from "./bash.js";

/** 附给模型的检查输出上限:错误通常在开头,后面多是重复。 */
export const CHECK_OUTPUT_MAX = 2000;

export type AfterWrite = (path: string, ctx: ToolContext) => Promise<string | undefined>;

/** 单引号包住路径,交给 bash 时不被拆词或展开。 */
const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;

/**
 * 按配置的命令建检查:`{file}` 换成刚写入的文件路径(已加引号),没有占位符就原样运行。
 * 返回 undefined 表示通过或没有可说的;返回的文字附在工具结果之后。
 */
export function createEditCheck(command: string, cwd: string): AfterWrite {
  return async (path, ctx) => {
    const line = command.replaceAll("{file}", quoted(path));
    let result: Awaited<ReturnType<typeof executeUserShell>>;
    try {
      result = await executeUserShell(line, cwd, ctx);
    } catch (error) {
      // 检查本身跑不起来(找不到 bash、被打断)不是这次编辑的错,说明一句,不当作失败的编辑。
      return `Check did not run (${(error as Error).message}): ${command}`;
    }
    if (!result.isError) return undefined;
    const output =
      result.content.length > CHECK_OUTPUT_MAX
        ? `${result.content.slice(0, CHECK_OUTPUT_MAX)}\n… (${result.content.length - CHECK_OUTPUT_MAX} more characters not shown)`
        : result.content;
    return `Check failed after this change (${command}):\n${output}`;
  };
}
