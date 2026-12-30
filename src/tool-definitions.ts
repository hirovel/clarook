import { isDeepStrictEqual } from "node:util";
import { type EventIndex, eventIndex } from "./event-index.js";
import { type AgentEvent, isConversationRequest, now } from "./events.js";
import type { EventLog } from "./log.js";
import type { ToolDef } from "./provider.js";

/** 执行器与本地 schema 元数据不属于模型可见声明;比较与捕获共用 JSON 语义。 */
export function modelToolDefinitions(tools: readonly ToolDef[]): ToolDef[] {
  return JSON.parse(
    JSON.stringify(
      tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    ),
  );
}

/** 保存模型可见声明,交给 adapter 的对象与历史事实独立。 */
export function captureToolDefinitions(log: EventLog, tools: readonly ToolDef[]): ToolDef[] {
  const definitions = modelToolDefinitions(tools);
  const { snapshotIndex, tools: previous } = evidencedDefinitions(log.events);
  // 对象键序不改变声明,目录及 schema 中的数组顺序仍是实际请求的一部分。
  if (snapshotIndex < 0 || previous === undefined || !isDeepStrictEqual(previous, definitions))
    log.append({ type: "tools/snapshot", at: now(), tools: definitions });
  // append 自己隔离并冻结事实;交给 adapter 的对象独立且仍可修改。
  return definitions;
}

/** 走到某处为止的目录证据。挂在日志的索引上:追加不改已走过的部分,下一步只接着看新增的请求。 */
type Evidence = {
  snapshotIndex: number;
  through: number;
  tools: readonly ToolDef[] | undefined;
};
const evidence = new WeakMap<EventIndex, Evidence>();

/** 旧快照后的普通请求可能失去目录证据,也可能明确切到空目录;真实新观测不能被 raw 值去重丢掉。 */
function evidencedDefinitions(events: readonly AgentEvent[]): Evidence {
  const index = eventIndex(events);
  const snapshotIndex = index.last(events.length, "tools/snapshot");
  const snapshot = events[snapshotIndex];
  const known = evidence.get(index);
  const state: Evidence =
    known?.snapshotIndex === snapshotIndex && known.through <= events.length
      ? { ...known }
      : {
          snapshotIndex,
          through: snapshotIndex + 1,
          tools: snapshot?.type === "tools/snapshot" ? snapshot.tools : undefined,
        };
  for (const at of index.between(state.through, events.length, "request")) {
    const event = events[at];
    if (event?.type === "request" && isConversationRequest(event))
      state.tools = matchingToolDefinitions(event, state.tools);
  }
  state.through = events.length;
  evidence.set(index, state);
  return state;
}

/** 只查询该请求之前的事实;缺少历史证据时不借用后来的目录。 */
export function toolDefinitionsForRequest(
  events: readonly AgentEvent[],
  requestIndex: number,
): readonly ToolDef[] | undefined {
  return createToolDefinitionQuery(events)(requestIndex);
}

/** 只匹配本请求与调用者已有的完整目录;不替调用者选择跨历史缺口的权威。 */
export function matchingToolDefinitions(
  request: Pick<Extract<AgentEvent, { type: "request" }>, "tools" | "reason">,
  definitions: readonly ToolDef[] | undefined,
): readonly ToolDef[] | undefined {
  if (request.tools.length === 0) return [];
  // 摘要请求有自己的工具输入;普通目录不能证明它当时用了哪些完整声明。旁问发的就是当时的普通目录。
  if (!sameCatalog(request) || definitions === undefined) return undefined;
  if (request.tools.length !== definitions.length) return undefined;
  for (let index = 0; index < definitions.length; index++)
    if (request.tools[index] !== definitions[index]?.name) return undefined;
  return definitions;
}

const sameCatalog = (request: Pick<Extract<AgentEvent, { type: "request" }>, "reason">) =>
  isConversationRequest(request) || request.reason === "side";

/** 单次只读遍历复用已查过的区间;更晚的查询自动重新定位。 */
export function createToolDefinitionQuery(events: readonly AgentEvent[]) {
  let previousIndex = events.length;
  let snapshotIndex = events.length;
  return (requestIndex: number): readonly ToolDef[] | undefined => {
    if (!Number.isInteger(requestIndex)) return undefined;
    const request = events[requestIndex];
    if (request?.type !== "request") return undefined;
    if (request.tools.length === 0 || !sameCatalog(request))
      return matchingToolDefinitions(request, undefined);
    if (requestIndex > previousIndex || snapshotIndex >= requestIndex)
      snapshotIndex = snapshotBefore(events, requestIndex);
    previousIndex = requestIndex;
    const snapshot = events[snapshotIndex];
    const definitions = snapshot?.type === "tools/snapshot" ? snapshot.tools : undefined;
    return matchingToolDefinitions(request, definitions);
  };
}

function snapshotBefore(events: readonly AgentEvent[], before: number): number {
  return eventIndex(events).last(Math.min(before, events.length), "tools/snapshot");
}
