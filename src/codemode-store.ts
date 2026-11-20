import type { AgentEvent } from "./events.js";
import { history, originalCall } from "./history.js";
import type { JsonValue } from "./tool-result.js";

/** 核心脚本只接受原调用身份;callId可复用,不能脱离事件坐标推断。 */
export function assertCodemodeCall(
  events: readonly AgentEvent[],
  callEvent: number | undefined,
  callId: string | undefined,
): asserts callEvent is number {
  assertCall(events, history(events), callEvent, callId);
}

function assertCall(
  events: readonly AgentEvent[],
  route: ReturnType<typeof history>,
  callEvent: number | undefined,
  callId: string | undefined,
): asserts callEvent is number {
  if (
    callEvent === undefined ||
    !route.has(callEvent) ||
    typeof callId !== "string" ||
    originalCall(events, callEvent, callId)?.name !== "codemode"
  )
    throw new Error("Codemode branch store requires a matching original call event.");
}

/** 每次启动从当前祖先折叠写集;不把摘要或已排除正文当成程序状态。 */
export function codemodeStore(events: readonly AgentEvent[]): Record<string, JsonValue> {
  return foldStore(events, history(events));
}

/** 同步启动窗口共用一次路线派生;异步排队与提交仍分别核对新事件版本。 */
export function prepareCodemodeStore(
  events: readonly AgentEvent[],
  callEvent: number | undefined,
  callId: string | undefined,
): Record<string, JsonValue> {
  const route = history(events);
  assertCall(events, route, callEvent, callId);
  return foldStore(events, route);
}

function foldStore(
  events: readonly AgentEvent[],
  route: ReturnType<typeof history>,
): Record<string, JsonValue> {
  const values = new Map<string, JsonValue>();
  for (const [index, event] of route.entries()) {
    if (event.type !== "codemode/store") continue;
    const owner = route.callOwner(index);
    if (
      !event.set ||
      typeof event.set !== "object" ||
      Array.isArray(event.set) ||
      !Array.isArray(event.delete) ||
      event.delete.some((key) => typeof key !== "string") ||
      !Number.isInteger(event.callEvent) ||
      event.callEvent < 0 ||
      event.callEvent >= index ||
      typeof event.callId !== "string" ||
      owner === undefined ||
      owner !== event.callEvent ||
      !route.has(owner) ||
      originalCall(events, owner, event.callId)?.name !== "codemode"
    )
      throw new Error(`Invalid codemode store fact at event #${index}`);
    for (const key of event.delete) values.delete(key);
    for (const [key, value] of Object.entries(event.set)) values.set(key, value);
  }
  // fromEntries为全部string键建立own data property,不触发__proto__ setter。
  return Object.fromEntries(values);
}
