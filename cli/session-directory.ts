import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import { directoryAt, recordSessionDirectory } from "../src/session-directory.js";
import { shellArg } from "./crash-log.js";
import { plainDisplayText } from "./tui-format.js";

export type DirectoryIssue = {
  kind: "unrecorded" | "unavailable";
  recorded?: string;
  suggested: string;
  detail?: string;
};

/** 只检查用户明确给出的目录;保留符号链接路径,不猜项目根。 */
export function sessionDirectoryError(cwd: string): string | undefined {
  try {
    if (!statSync(cwd).isDirectory()) return `Not a directory: ${cwd}`;
  } catch (error) {
    return `Directory is unavailable: ${cwd}: ${errorMessage(error)}`;
  }
  return undefined;
}

/** 目录事实等目标准备完成后提交,取消与准备失败都不改原绑定。 */
export async function prepareSessionDirectory(
  log: EventLog,
  options: {
    entryCwd: string;
    directory?: string;
    chooseDirectory?: (issue: DirectoryIssue) => Promise<string | undefined>;
    /** 目录确定后随目录消息一起记录的环境事实。 */
    environment?: (cwd: string) => string | undefined;
  },
): Promise<{ cwd: string; commit(): void } | undefined> {
  const recorded = directoryAt(log.events);
  let candidate = options.directory?.trim() ?? recorded?.cwd;
  let suggested = options.directory ?? options.entryCwd;
  for (;;) {
    const cwd = candidate === undefined ? undefined : resolve(options.entryCwd, candidate);
    const detail =
      candidate === ""
        ? "Enter a directory path."
        : cwd === undefined
          ? undefined
          : sessionDirectoryError(cwd);
    if (cwd !== undefined && detail === undefined) {
      let committed = false;
      return {
        cwd,
        commit() {
          if (committed) return;
          if (directoryAt(log.events) !== recorded)
            throw new Error(
              "Session directory changed during preparation; prepare the session again.",
            );
          recordSessionDirectory(log, cwd, options.environment?.(cwd));
          committed = true;
        },
      };
    }
    const issue: DirectoryIssue = {
      kind: cwd === undefined ? "unrecorded" : "unavailable",
      ...(recorded && { recorded: recorded.cwd }),
      suggested: resolve(options.entryCwd, suggested),
      ...(detail && { detail }),
    };
    if (!options.chooseDirectory) {
      // 写出实际的会话文件:--continue 时用户并不知道选中的是哪一份。
      // 文件名可能来自别人的仓库(项目里的旧 sessions/):去掉终端控制序列,命令里的路径加引号。
      const file = log.path === undefined ? undefined : plainDisplayText(log.path);
      // 空文件没有任何记录:说文件是空的,不只说缺目录。
      const missing = log.events.length
        ? "This session has no recorded directory"
        : "This session file is empty";
      const reason = detail ?? `${missing}${file ? `: ${file}` : ""}.`;
      throw new Error(
        `${reason} Bind a directory with clarook sessions directory ${file ? shellArg(file) : "<file>"} <directory>, then resume the session.`,
      );
    }
    const selected = await options.chooseDirectory(issue);
    if (selected === undefined) return undefined;
    candidate = selected.trim();
    suggested = candidate;
  }
}
