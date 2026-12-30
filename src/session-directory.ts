import { eventIndex } from "./event-index.js";
import { type AgentEvent, now } from "./events.js";
import type { EventLog } from "./log.js";

/** 同一查询供当前运行与历史请求使用,不为旧日志推断目录。 */
export function directoryAt(
  events: readonly AgentEvent[],
  upTo = events.length,
): Extract<AgentEvent, { type: "session/directory" }> | undefined {
  const event = events[eventIndex(events).last(Math.min(upTo, events.length), "session/directory")];
  return event?.type === "session/directory" ? event : undefined;
}

/** 目录消息的固定开头。它以 user 角色发给模型,显示时凭这个开头把它与用户自己输入的消息区分开。 */
export const SESSION_DIRECTORY_PREFIX = "Current session directory: ";

/**
 * 调用方已验证绝对目录且准备成功后,只记录首次绑定与实际变化。
 * facts 是随这条目录消息一起告诉模型的环境事实(OS、日期、git);它们放在这里而不放系统提示词,
 * 系统提示词与工具定义才能在不同会话之间保持逐字节相同。
 */
export function recordSessionDirectory(log: EventLog, cwd: string, facts?: string): void {
  const previous = directoryAt(log.events);
  if (previous?.cwd === cwd) return;
  // 换目录时才说明旧目录消息作废、已存的指令不随目录重读;首次绑定没有"更早的目录"可言。
  const moved = previous
    ? " Earlier directory descriptions are historical. Saved instructions are unchanged."
    : "";
  log.append({
    type: "session/directory",
    at: now(),
    cwd,
    environment: `${SESSION_DIRECTORY_PREFIX}${cwd}\nRelative tool paths and project resources use this directory. Each bash call starts here; cd affects only this call.${moved}${facts ? `\n\n${facts}` : ""}`,
  });
}
