import { isDeepStrictEqual } from "node:util";
import { codemodeStore } from "./codemode-store.js";
import { EventIndex, publishIndex } from "./event-index.js";
import type { AgentEvent } from "./events.js";
import { history, isNavigation } from "./history.js";
import { jsonSnapshot } from "./json-snapshot.js";
import {
  composeContext,
  isProjected,
  omittedEvents,
  prepareToolReplay,
  requestInput,
  toolReplayEvidence,
} from "./messages.js";
import { sessionName } from "./session-name.js";
import { toolDefinitionsForRequest } from "./tool-definitions.js";

export type SessionCopy = { kind: "tree" } | { kind: "route"; position?: number };

const requestRecords = new Set(["http/start", "http/response", "http/end"]);

const attemptOf = (
  event: AgentEvent,
  kind: string,
): { request: number; key: string } | undefined => {
  if (event.type !== "ext/event" || event.source !== "recording" || event.kind !== kind)
    return undefined;
  const request = event.payload.request as number;
  return { request, key: `${request}:${event.payload.attempt}` };
};

/** 先保持所选历史坐标,末尾继承当前全局元数据,再捕获独立事实。 */
function captureCopy(
  events: readonly AgentEvent[],
  selected: readonly AgentEvent[],
  mapped?: ReadonlyMap<number, number>,
): AgentEvent[] {
  const additions: AgentEvent[] = [];
  if (selected !== events) {
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      if (event?.type !== "session/name") continue;
      if ((event.name || undefined) !== sessionName(selected)) additions.push(event);
      break;
    }
    // 截断点落在一次请求中途(旁问比主回答晚结束):它的收尾在截断点之后,带上才找得到响应的压缩副本,明文那时已经删了。
    const open = new Set<string>();
    for (const event of selected) {
      const start = attemptOf(event, "http/start");
      if (start) open.add(start.key);
      const end = attemptOf(event, "http/end");
      if (end) open.delete(end.key);
    }
    if (open.size)
      for (const event of events) {
        const end = attemptOf(event, "http/end");
        if (!end || event.type !== "ext/event") continue;
        const request = mapped ? mapped.get(end.request) : end.request;
        if (request === undefined || !open.delete(`${request}:${event.payload.attempt}`)) continue;
        additions.push({ ...event, payload: { ...event.payload, request } });
      }
    const original = history(events);
    const copied = history(selected);
    for (const event of original.labels()) {
      const target = mapped ? mapped.get(event.target) : event.target;
      // 只继承已保留的目标,标签不能反向把旁支节点带进副本。
      if (target === undefined || !copied.has(target)) continue;
      if ((event.label || undefined) !== copied.label(target)) additions.push({ ...event, target });
    }
  }
  const captured = selected.map((event) => jsonSnapshot(event).value);
  for (const event of additions) captured.push(jsonSnapshot(event).value);
  return captured;
}

/** 路线复制只解释内核登记的引用;模型参数和供应商私有正文始终保持原值。 */
export function copyHistory(events: readonly AgentEvent[], scope: SessionCopy): AgentEvent[] {
  if (scope.kind === "tree") {
    codemodeStore(events);
    return captureCopy(events, events);
  }
  if (scope.position !== undefined) history(events).assertPosition(scope.position);
  const source = scope.position === undefined ? events : events.slice(0, scope.position + 1);
  const store = codemodeStore(source);
  const route = history(source);
  const position = route.position;
  if (position < 0) throw new Error("Cannot extract an empty history route");
  route.assertPosition(position);
  // 选择与分支摘要都会改变父链;真正线性时I/B恒等,无需重建旧请求。
  if (!source.some(isNavigation)) return captureCopy(events, source);
  const keep = new Set<number>();
  for (const [index, event] of route.entries()) {
    // 迟到分类收尾可能追加在另一条路线;保留范围由发起调用决定。
    if (
      (event.type === "request/usage" || event.type === "model/operation-end") &&
      source[event.request]?.type === "model/operation"
    ) {
      const owner = route.callOwner(event.request);
      if (owner !== undefined && !route.has(owner)) continue;
    }
    keep.add(index);
  }
  const fail = (detail: string): never => {
    throw new Error(`Cannot extract history route: ${detail}. Duplicate the session tree instead.`);
  };
  const add = (index: number): boolean => {
    const event = source[index];
    if (!Number.isInteger(index) || !event) return fail(`missing event #${index}`);
    if (keep.has(index)) return false;
    if (isProjected(event, source))
      return fail(`event #${index} requires sibling conversation content`);
    keep.add(index);
    return true;
  };
  source.forEach((event, index) => {
    if (
      event.type === "session/directory" ||
      event.type === "session/model" ||
      event.type === "session/slot" ||
      event.type === "tools/snapshot"
    )
      keep.add(index);
  });

  // 显式因果先在原坐标闭合,过滤后的最近同callId不能成为新的owner。
  let changed = true;
  while (changed) {
    changed = false;
    const include = (index: number) => {
      if (add(index)) changed = true;
    };
    for (const index of keep) {
      const event = source[index];
      if (!event) continue;
      switch (event.type) {
        case "assistant/message":
          if (event.request !== undefined) include(event.request);
          break;
        case "context/branch":
          include(event.target);
          if (event.request !== undefined) include(event.request);
          break;
        case "tool/call":
          include(event.parent.callEvent);
          break;
        case "model/operation":
        case "codemode/store":
        case "tool/arguments":
        case "tool/executed":
        case "tool/unresolved":
          include(event.callEvent);
          break;
        case "tool/result":
          if (event.callEvent !== undefined) include(event.callEvent);
          if (event.executionEvent !== undefined) include(event.executionEvent);
          break;
        case "context/edit":
        case "context/drop":
          include(event.target);
          break;
        case "model/operation-end":
        case "request/usage":
          include(event.request);
          break;
      }
    }
    source.forEach((event, index) => {
      if (
        (event.type === "request/usage" || event.type === "model/operation-end") &&
        keep.has(event.request)
      )
        include(index);
      if (event.type === "model/operation" && keep.has(event.callEvent)) include(index);
      if (event.type === "tool/call" && keep.has(event.parent.callEvent)) include(index);
      if (
        (event.type === "tool/result" || event.type === "tool/unresolved") &&
        event.callEvent !== undefined &&
        source[event.callEvent]?.type === "tool/call" &&
        keep.has(event.callEvent)
      )
        include(index);
      if (
        (event.type === "tool/arguments" || event.type === "tool/executed") &&
        keep.has(event.callEvent)
      )
        include(index);
      if (event.type !== "ext/event" || event.source !== "recording") return;
      if (requestRecords.has(event.kind) && keep.has(event.payload.request as number))
        include(index);
      if (event.kind === "tool/start") {
        const args = source[event.payload.argumentsEvent as number];
        if (args?.type === "tool/arguments" && keep.has(args.callEvent)) {
          include(index);
          include(event.payload.argumentsEvent as number);
          const output = source[index - 1];
          if (
            output?.type === "ext/event" &&
            output.source === "recording" &&
            output.kind === "tool/output" &&
            output.payload.callId === event.payload.callId
          )
            include(index - 1);
        }
      }
    });
  }

  const files = new Set<string>();
  const fileOf = (value: unknown): string | undefined =>
    value && typeof value === "object" && "file" in value && typeof value.file === "string"
      ? value.file
      : undefined;
  const shells = new Set<string>();
  for (const index of keep) {
    const event = source[index];
    if (event?.type === "user/shell") shells.add(event.id);
    if (event?.type === "tool/executed" && event.output) files.add(event.output.file);
    if (event?.type !== "ext/event") continue;
    const keys =
      event.source === "recording"
        ? ["sent", "received", "stored", "output", "ref"]
        : event.source === "shell" && event.kind === "start"
          ? ["output"]
          : event.source === "mcp" && event.kind === "rpc"
            ? ["bodyRef"]
            : [];
    for (const key of keys) {
      const file = fileOf(event.payload[key]);
      if (file) files.add(file);
    }
  }
  source.forEach((event, index) => {
    if (event.type !== "ext/event") return;
    if (event.source === "shell" && event.kind === "start" && shells.has(String(event.payload.id)))
      keep.add(index);
    if (event.source !== "recording") return;
    const file =
      event.kind === "tool/output"
        ? fileOf(event.payload.output)
        : event.kind === "body/gap"
          ? fileOf(event.payload.ref)
          : event.kind === "tool/output-source"
            ? event.payload.file
            : undefined;
    if (typeof file === "string" && files.has(file)) keep.add(index);
    if (event.kind === "tool/start" && keep.has(event.payload.argumentsEvent as number))
      keep.add(index);
  });
  source.forEach((event, index) => {
    if (event.type === "context/select") keep.delete(index);
    if (event.type === "context/label" && !keep.has(event.target)) keep.delete(index);
    if (
      event.type === "tools/replay" &&
      [...event.invalid, ...event.omitted].some((target) => keep.has(target))
    )
      keep.add(index);
  });

  // 丢失的真实省略见证只在原请求之后生效,不能末尾补一条再声称旧输入已被清理。
  const witnesses = new Map<number, number[]>();
  const evidence = toolReplayEvidence(source);
  for (const [assistant, witness] of evidence.omittedAt) {
    if (!keep.has(assistant) || keep.has(witness)) continue;
    const sources = witnesses.get(witness) ?? [];
    sources.push(assistant);
    witnesses.set(witness, sources);
  }
  const indices = [...keep].sort((left, right) => left - right);
  const mapped = new Map<number, number>();
  const slots: AgentEvent[] = [];
  const boundaries = [0];
  for (let index = 0; index < source.length; index++) {
    const event = source[index] as AgentEvent;
    if (keep.has(index)) {
      mapped.set(index, slots.length);
      slots.push(event);
    }
    const omitted = witnesses.get(index);
    if (omitted) slots.push({ type: "tools/replay", at: event.at, invalid: omitted, omitted });
    boundaries.push(slots.length);
  }
  const I = (index: number): number =>
    mapped.get(index) ?? fail(`event reference #${index} is outside the selected route`);
  const B = (boundary: number): number => {
    if (!Number.isInteger(boundary) || boundary < 0 || boundary > source.length)
      return fail(`invalid history boundary #${boundary}`);
    return boundaries[boundary] as number;
  };
  const target = slots.map((event): AgentEvent => {
    switch (event.type) {
      case "assistant/message":
        return event.request === undefined ? event : { ...event, request: I(event.request) };
      case "model/operation-end":
      case "request/usage":
        return { ...event, request: I(event.request) };
      case "context/branch":
        // source是原日志的来源说明,不能重映射成副本中的事件引用。
        return {
          ...event,
          target: I(event.target),
          ...(event.request !== undefined && { request: I(event.request) }),
        };
      case "tool/call":
        return { ...event, parent: { ...event.parent, callEvent: I(event.parent.callEvent) } };
      case "model/operation":
      case "codemode/store":
      case "tool/arguments":
      case "tool/executed":
      case "tool/unresolved":
        return { ...event, callEvent: I(event.callEvent) };
      case "tool/result":
        return {
          ...event,
          ...(event.callEvent !== undefined && { callEvent: I(event.callEvent) }),
          ...(event.executionEvent !== undefined && { executionEvent: I(event.executionEvent) }),
        };
      case "context/edit":
      case "context/drop":
      case "context/label":
        return { ...event, target: I(event.target) };
      case "compaction":
        return {
          ...event,
          ...(event.coversFrom !== undefined && { coversFrom: B(event.coversFrom) }),
          ...(event.coversUpTo !== undefined && { coversUpTo: B(event.coversUpTo) }),
          ...(event.cleared && { cleared: event.cleared.filter((item) => keep.has(item)).map(I) }),
        };
      case "tools/replay":
        return {
          ...event,
          invalid: event.invalid.filter((item) => keep.has(item)).map(I),
          omitted: event.omitted.filter((item) => keep.has(item)).map(I),
        };
      case "request":
        return event.body
          ? { ...event, body: { ...event.body, prefixEvents: B(event.body.prefixEvents) } }
          : event;
      case "ext/event":
        if (event.source !== "recording") return event;
        if (requestRecords.has(event.kind))
          return {
            ...event,
            payload: { ...event.payload, request: I(event.payload.request as number) },
          };
        if (event.kind === "tool/start")
          return {
            ...event,
            payload: {
              ...event.payload,
              argumentsEvent: I(event.payload.argumentsEvent as number),
            },
          };
        return event;
      default:
        return event;
    }
  });
  // 下面每条请求都要在两份数组上重建输入;它们不再改动,各登记一份索引,不必每次从头扫。
  publishIndex(Object.freeze(target), new EventIndex());
  if (source !== events) publishIndex(Object.freeze(source), new EventIndex());
  const equivalent = (left: unknown, right: unknown, detail: string) => {
    if (!isDeepStrictEqual(left, right)) fail(detail);
  };
  const original = composeContext(source);
  const copied = composeContext(target);
  equivalent(store, codemodeStore(target), "the selected codemode store would change");
  equivalent(original.messages, copied.messages, "the selected context would change");
  equivalent(original.native, copied.native, "the native window would change");
  equivalent(
    original.provenance.map((item) => I(item.event)),
    copied.provenance.map((item) => item.event),
    "message provenance would change",
  );
  equivalent(
    omittedEvents(source).map((item) => ({ ...item, event: I(item.event) })),
    omittedEvents(target),
    "context omissions would change",
  );
  const replayBefore = prepareToolReplay(source);
  const replayAfter = prepareToolReplay(target);
  const copiedEvidence = toolReplayEvidence(target);
  const refs = (values: Iterable<number>) =>
    [...values]
      .filter((item) => keep.has(item))
      .map(I)
      .sort((left, right) => left - right);
  equivalent(replayBefore.messages, replayAfter.messages, "tool replay eligibility would change");
  equivalent(replayBefore.native, replayAfter.native, "the prepared native window would change");
  equivalent(
    refs(evidence.invalid),
    [...copiedEvidence.invalid].sort((left, right) => left - right),
    "portable tool replay restrictions would change",
  );
  equivalent(
    refs(evidence.omittedAt.keys()),
    [...copiedEvidence.omittedAt.keys()].sort((left, right) => left - right),
    "historical tool omissions would change",
  );
  const copiedRoute = history(target);
  for (const index of indices) {
    const event = source[index];
    if (event?.type === "request") {
      const actual = requestInput(source, index);
      // 分支摘要完整保存独立输入;其他异形tail仍须由原路线标准投影证明。
      if (
        event.body &&
        !(event.reason === "branch-summary" && event.body.prefixEvents === 0) &&
        source.some(
          (item, before) => before < index && isProjected(item, source) && !keep.has(before),
        )
      ) {
        const standard = composeContext(source, index);
        const prepared = prepareToolReplay(source.slice(0, index));
        const input = (value: Pick<typeof standard, "messages" | "native">) => ({
          messages: value.messages,
          ...(value.native && (event.reason !== "compaction" || event.operation === "compact")
            ? { native: value.native }
            : {}),
        });
        if (
          !isDeepStrictEqual(actual, input(standard)) &&
          !isDeepStrictEqual(actual, input(prepared))
        )
          fail(`nonstandard input for request #${index} has no independent route provenance`);
      }
      equivalent(
        actual,
        requestInput(target, I(index)),
        `request #${index} requires history outside the selected route`,
      );
      equivalent(
        toolDefinitionsForRequest(source, index),
        toolDefinitionsForRequest(target, I(index)),
        `tool declarations for request #${index} would change`,
      );
    }
    if (
      event?.type === "model/operation" ||
      event?.type === "codemode/store" ||
      event?.type === "tool/arguments" ||
      event?.type === "tool/executed" ||
      event?.type === "tool/result" ||
      event?.type === "tool/unresolved"
    ) {
      const owner = route.callOwner(index);
      if ("callEvent" in event && event.callEvent !== undefined && owner === undefined)
        fail(`invalid tool ownership at event #${index}`);
      equivalent(
        owner === undefined ? undefined : I(owner),
        copiedRoute.callOwner(I(index)),
        `tool ownership at event #${index} would change`,
      );
    }
  }
  return captureCopy(events, target, mapped);
}
