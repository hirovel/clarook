import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { type AgentEvent, now } from "./events.js";

export function newSessionIdentity(
  parentFile?: string,
): Extract<AgentEvent, { type: "session/identity" }> {
  return {
    type: "session/identity",
    at: now(),
    sessionId: randomUUID(),
    ...(parentFile && { parentSession: resolve(parentFile) }),
  };
}

/** 仅用于新建的历史数组。保留已有槽位，避免移动后续事件所引用的原下标。 */
export function identifyNewSession(events: AgentEvent[], parentFile?: string): void {
  const index = events.findIndex((event) => event.type === "session/identity");
  const identity = newSessionIdentity(parentFile);
  if (index < 0) events.push(identity);
  else events[index] = identity;
}
