import type { AgentEvent } from "./events.js";
import { now } from "./events.js";
import type { EventLog } from "./log.js";

/** 显示名属于整个文件,选路不回滚;空值是明确清除,不能继续找旧名。 */
export function sessionName(events: readonly AgentEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.type === "session/name") return event.name || undefined;
  }
  return undefined;
}

export function setSessionName(log: EventLog, value: string): void {
  const name = value.replace(/[\r\n]+/g, " ").trim();
  if ((name || undefined) === sessionName(log.events)) return;
  log.append({ type: "session/name", at: now(), name });
}
