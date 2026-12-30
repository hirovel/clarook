import { codemodeStore } from "./codemode-store.js";
import { eventIndex } from "./event-index.js";
import { type AgentEvent, now, type ToolCall } from "./events.js";
import { history } from "./history.js";
import type { EventLog } from "./log.js";
import type { RecordedToolContent } from "./tool-result.js";

type UnresolvedCall = {
  event: number;
  call: ToolCall;
  recovery?: { event: number; content: string };
  result?: { event: number; content: RecordedToolContent };
  execution?: number;
};

/** 无结果只表示缺少证据;不能据此断言工具没有启动或没有副作用。 */
export function unresolvedCalls(
  events: readonly AgentEvent[],
  upTo = events.length,
  route: ReturnType<typeof history> = history(events, upTo),
): UnresolvedCall[] {
  const pending = new Map<string, UnresolvedCall>();
  for (const [i, e] of route.entries()) {
    if (e.type === "assistant/message") {
      for (const call of e.toolCalls) {
        const key = `${i}:${call.id}`;
        pending.set(key, { event: i, call });
      }
    } else if (e.type === "tool/call" && route.callRoot(i) !== undefined) {
      pending.set(`${i}:${e.call.id}`, { event: i, call: e.call });
    } else if (e?.type === "tool/executed") {
      const item = pending.get(`${e.callEvent}:${e.callId}`);
      if (item?.call.name === e.name) item.execution = i;
    } else if (e?.type === "tool/result") {
      const owner = route.callOwner(i);
      if (owner !== undefined) {
        const key = `${owner}:${e.callId}`;
        const item = pending.get(key);
        if (e.outcome === "unknown" && item) item.result = { event: i, content: e.content };
        else pending.delete(key);
      }
    } else if (e?.type === "tool/unresolved") {
      const item = pending.get(`${e.callEvent}:${e.callId}`);
      if (item) item.recovery = { event: i, content: e.content };
    }
  }
  return [...pending.values()];
}

/** 用户命令的未完成记录,从原有开始/结果配对派生。 */
export function pendingUserShells(events: readonly AgentEvent[]) {
  const shells = new Map<string, Extract<AgentEvent, { type: "ext/event" }>>();
  for (const at of eventIndex(events).positions(events.length, "ext/event", "user/shell")) {
    const event = events[at];
    if (event?.type === "ext/event" && event.source === "shell" && event.kind === "start")
      shells.set(String(event.payload.id), event);
    else if (event?.type === "user/shell") shells.delete(event.id);
  }
  return shells;
}

/** 显式恢复或强制退出时记录事实,不触发模型或工具;已有说明不重复追加。 */
export function recordUnresolvedCalls(log: EventLog, reason: "restore" | "exit" = "restore"): void {
  // 先核持久程序事实,不能补完未知应答后才发现已保存状态来源损坏。
  codemodeStore(log.events);
  for (const { event, call, recovery, result, execution } of unresolvedCalls(log.events)) {
    if (recovery || result) continue;
    log.append({
      type: "tool/unresolved",
      at: now(),
      callEvent: event,
      callId: call.id,
      name: call.name,
      content:
        execution !== undefined
          ? `An execution result was recorded for this tool call, but no final result for the model was recorded ${reason === "exit" ? "when force exit was requested" : "before the session was restored"}. No automatic retry was performed. Review the execution result and actual state before deciding whether to continue, using the existing tool permissions.`
          : `No result was recorded for this tool call ${reason === "exit" ? "when force exit was requested" : "before the session was restored"}. Its execution outcome is unknown; it may have produced side effects. No automatic retry was performed. Check the actual state before deciding whether to retry or continue, using the existing tool permissions.`,
    });
  }
  // 强制退出保留开始记录,恢复时才补未知结果;退出保存期间晚到的真实结果不会重复投影。
  if (reason === "exit") return;
  // 恢复时停止显示为运行中;原请求仍可关联已有用量,不会重新派发。
  const operations = new Set<number>();
  const before = log.events;
  for (const index of eventIndex(before).positions(
    before.length,
    "model/operation",
    "model/operation-end",
  )) {
    const event = before[index];
    if (event?.type === "model/operation") operations.add(index);
    else if (event?.type === "model/operation-end") operations.delete(event.request);
  }
  for (const request of operations) {
    log.append({
      type: "model/operation-end",
      at: now(),
      request,
      status: "unknown",
      error: "No model operation result was recorded before this session was restored.",
    });
  }
  // 用户命令同样不能因恢复而重跑;开始记录与最终结果在同一数组内配对。
  const route = history(log.events);
  for (const [id, event] of pendingUserShells(log.events)) {
    // 兄弟命令仍是全局未终态证据,不能作为新正文注入当前选择。
    if (!route.has(log.events.indexOf(event))) continue;
    const output = event.payload.output as { file?: string } | undefined;
    const path =
      output?.file && log.recording ? `${log.recording.directory}/${output.file}` : undefined;
    log.append({
      type: "user/shell",
      at: now(),
      id,
      command: String(event.payload.command),
      cwd: String(event.payload.cwd),
      excludeFromContext: event.payload.excludeFromContext === true,
      content: `No result was recorded for this user command before the session was restored. Its execution outcome is unknown; it may have produced side effects or may still be running. No automatic retry was performed.${path ? `\nCaptured partial output: ${path}` : ""}`,
      isError: true,
      status: "Result unknown",
      outcome: "unknown",
    });
  }
}
