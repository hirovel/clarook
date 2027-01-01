import { isDeepStrictEqual } from "node:util";
import { codemodeStore } from "./codemode-store.js";
import { rebuildsSummary } from "./compaction.js";
import { EventIndex, publishIndex } from "./event-index.js";
import type { AgentEvent } from "./events.js";
import { history, isNavigation, nestedCall } from "./history.js";
import { omitOldestImages } from "./image-limit.js";
import { jsonSnapshot } from "./json-snapshot.js";
import {
  bodyMessages,
  composeContext,
  isProjected,
  omittedEvents,
  prepareToolReplay,
  projectionRevisions,
  requestInput,
  sideMessages,
  toolReplayEvidence,
} from "./messages.js";
import { bodyRefs } from "./recording.js";
import { sessionName } from "./session-name.js";
import { toolDefinitionsForRequest } from "./tool-definitions.js";

export type SessionCopy = { kind: "tree" } | { kind: "route"; position?: number };

/** 正文里记着请求下标的附加事件:HTTP 实录、旁问的问答、目标评估的结论与暂停。 */
const requestRecords: Readonly<Record<string, readonly string[]>> = {
  recording: ["http/start", "http/response", "http/end"],
  btw: ["exchange"],
  goal: ["verdict", "pause"],
};

/** 这条事件由哪次请求产生。保留、补全与换坐标都问这一处。 */
function requestOf(event: AgentEvent): number | undefined {
  if (event.type === "ext/event") {
    const { request } = event.payload;
    return requestRecords[event.source]?.includes(event.kind) && typeof request === "number"
      ? request
      : undefined;
  }
  return "request" in event && !isNavigation(event) ? event.request : undefined;
}

const attemptOf = (
  event: AgentEvent,
  kind: string,
): { request: number; key: string } | undefined => {
  if (event.type !== "ext/event" || event.source !== "recording" || event.kind !== kind)
    return undefined;
  const request = event.payload.request as number;
  return { request, key: `${request}:${event.payload.attempt}` };
};

/**
 * 截断点落在一次请求中途(旁问比主回答晚结束)时,它在截断点之后的收尾:
 * 带上才找得到响应的压缩副本,明文那时已经删了。mapped 给出重排后的请求下标,没有就是原下标。
 */
export function lateRequestEnds(
  events: readonly AgentEvent[],
  selected: readonly AgentEvent[],
  mapped?: ReadonlyMap<number, number>,
): AgentEvent[] {
  const open = new Set<string>();
  for (const event of selected) {
    const start = attemptOf(event, "http/start");
    if (start) open.add(start.key);
    const end = attemptOf(event, "http/end");
    if (end) open.delete(end.key);
  }
  const ends: AgentEvent[] = [];
  if (open.size)
    for (const event of events) {
      const end = attemptOf(event, "http/end");
      if (!end || event.type !== "ext/event") continue;
      const request = mapped ? mapped.get(end.request) : end.request;
      if (request === undefined || !open.delete(`${request}:${event.payload.attempt}`)) continue;
      ends.push({ ...event, payload: { ...event.payload, request } });
    }
  return ends;
}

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
    additions.push(...lateRequestEnds(events, selected, mapped));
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

const fail = (detail: string): never => {
  throw new Error(`Cannot extract history route: ${detail}. Duplicate the session tree instead.`);
};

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
  const keep = routeEvents(source, route);
  closeCauses(source, keep);
  keepAttachments(source, keep);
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
  const target = slots.map((event) => remapped(event, keep, I, B));
  proveInputs(source, target, keep, I);
  // 下面每条请求都要在两份数组上重建输入;它们不再改动,各登记一份索引,不必每次从头扫。
  publishIndex(Object.freeze(target), new EventIndex());
  if (source !== events) publishIndex(Object.freeze(source), new EventIndex());
  equivalent(store, codemodeStore(target), "the selected codemode store would change");
  assertSameContext(source, target, evidence, keep, I);
  assertSameFacts(source, target, evidence, keep, I);
  return captureCopy(events, target, mapped);
}

/** 选中路线自己的事件,加上不随路线走的全会话事实。 */
function routeEvents(
  source: readonly AgentEvent[],
  route: ReturnType<typeof history>,
): Set<number> {
  const keep = new Set<number>();
  for (const [index, event] of route.entries()) {
    // 迟到的收尾可能追加在另一条路线(旁问没答完就回退);保留范围由发起它的请求或调用决定。
    const request = requestOf(event);
    const owner =
      request !== undefined && source[request]?.type === "model/operation"
        ? route.callOwner(request)
        : request;
    if (owner !== undefined && !route.has(owner)) continue;
    keep.add(index);
  }
  source.forEach((event, index) => {
    if (
      event.type === "session/directory" ||
      event.type === "session/model" ||
      event.type === "session/slot" ||
      event.type === "tools/snapshot"
    )
      keep.add(index);
  });
  return keep;
}

/** 按 I 改写一条事件的因果引用:它出自哪次请求、哪次调用,或改的是哪条消息。没有因果引用的原样返回。 */
function mapCauses(event: AgentEvent, I: (index: number) => number): AgentEvent {
  switch (event.type) {
    case "assistant/message":
    case "request/error":
    case "retry":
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
      return { ...event, target: I(event.target) };
    default:
      return event;
  }
}

/** 显式因果先在原坐标闭合:保留的事件引用到的、以及由保留的调用与请求产生的,都补进 keep。 */
function closeCauses(source: readonly AgentEvent[], keep: Set<number>): void {
  let changed = true;
  const include = (index: number): number => {
    const event = source[index];
    if (!Number.isInteger(index) || !event) return fail(`missing event #${index}`);
    if (keep.has(index)) return index;
    if (isProjected(event, source))
      return fail(`event #${index} requires sibling conversation content`);
    keep.add(index);
    changed = true;
    return index;
  };
  // 过滤后的最近同callId不能成为新的owner。
  while (changed) {
    changed = false;
    for (const index of keep) {
      const event = source[index];
      if (event) mapCauses(event, include);
    }
    source.forEach((event, index) => {
      const request = requestOf(event);
      if (request !== undefined && keep.has(request) && !isProjected(event, source)) include(index);
      if (event.type === "tool/call" && keep.has(event.parent.callEvent)) include(index);
      const nested = nestedCall(event, source);
      if (nested !== undefined && keep.has(nested)) include(index);
      if (
        (event.type === "model/operation" ||
          event.type === "tool/arguments" ||
          event.type === "tool/executed") &&
        keep.has(event.callEvent)
      )
        include(index);
      if (event.type !== "ext/event" || event.source !== "recording") return;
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
}

/** 保留事件引用的正文文件,连同说明这些文件的旁路事件。 */
function keepAttachments(source: readonly AgentEvent[], keep: Set<number>): void {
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
    for (const [, ref] of bodyRefs(event)) {
      const file = fileOf(ref);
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
}

/** 一条保留事件换成副本坐标:I 改事件引用,B 改前缀边界;指向没保留事件的省略与清理项去掉。 */
function remapped(
  event: AgentEvent,
  keep: ReadonlySet<number>,
  I: (index: number) => number,
  B: (boundary: number) => number,
): AgentEvent {
  switch (event.type) {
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
    case "ext/event": {
      const request = requestOf(event);
      if (request !== undefined)
        return { ...event, payload: { ...event.payload, request: I(request) } };
      if (event.source === "recording" && event.kind === "tool/start")
        return {
          ...event,
          payload: {
            ...event.payload,
            argumentsEvent: I(event.payload.argumentsEvent as number),
          },
        };
      return event;
    }
    default:
      return mapCauses(event, I);
  }
}

const equivalent = (left: unknown, right: unknown, detail: string): void => {
  if (!isDeepStrictEqual(left, right)) fail(detail);
};

/** 模型此刻看到的内容,以及回传资格,副本与原路线必须一致。 */
function assertSameContext(
  source: readonly AgentEvent[],
  target: readonly AgentEvent[],
  evidence: ReturnType<typeof toolReplayEvidence>,
  keep: ReadonlySet<number>,
  I: (index: number) => number,
): void {
  const original = composeContext(source);
  const copied = composeContext(target);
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
}

/**
 * 副本去掉了别的路线的正文时,带正文的请求要逐条证明来源:等于标准投影,或者能由副本的事件重算。
 * 旁问的提问与压缩的附加说明是用户打的字,没有独立事件,与用户消息同等看待,不核对。
 * 重算过的请求改写前缀坐标后若对不上(前缀停在两次回退之间),在 target 里改存全文。
 */
function proveInputs(
  source: readonly AgentEvent[],
  target: AgentEvent[],
  keep: ReadonlySet<number>,
  I: (index: number) => number,
): void {
  const elsewhere = source.findIndex((event, at) => !keep.has(at) && isProjected(event, source));
  if (elsewhere < 0) return;
  for (let index = elsewhere + 1; index < source.length; index++) {
    const event = source[index];
    if (event?.type !== "request" || !event.body || !keep.has(index)) continue;
    // 分支摘要完整保存独立输入。
    if (event.reason === "branch-summary" && event.body.prefixEvents === 0) continue;
    const actual = requestInput(source, index);
    // 因总量超限没带的图片由请求自己记着数目:标准投影少带同样几张再比。
    const omitted = event.images?.omitted;
    const input = (value: Pick<ReturnType<typeof composeContext>, "messages" | "native">) => ({
      messages: omitted ? omitOldestImages(value.messages, omitted) : value.messages,
      ...(value.native && (event.reason !== "compaction" || event.operation === "compact")
        ? { native: value.native }
        : {}),
    });
    if (
      isDeepStrictEqual(actual, input(composeContext(source, index))) ||
      isDeepStrictEqual(actual, input(prepareToolReplay(source.slice(0, index))))
    )
      continue;
    const sent = bodyMessages(source, event.body);
    const at = I(index);
    const moved = target[at] as typeof event;
    const same = isDeepStrictEqual(sent, bodyMessages(target, moved.body ?? event.body));
    const question = sent.at(-1);
    const before = target.slice(0, at);
    const proven =
      event.reason === "compaction"
        ? rebuildsSummary(before, sent)
        : event.reason === "side" &&
          question?.role === "user" &&
          // 解析模型期间工具答完时,前缀是更早一处的标准投影,后面只有那句提问。
          ((same && event.body.tail.length === 1) ||
            isDeepStrictEqual(
              sent,
              sideMessages(prepareToolReplay(before).messages, question.content),
            ));
    if (!proven)
      fail(`nonstandard input for request #${index} has no independent route provenance`);
    if (!same) target[at] = { ...moved, body: { prefixEvents: 0, tail: sent } };
  }
}

/**
 * 不带正文的请求,输入就是它那一刻的标准投影。两份数组在几条请求之间都只有追加时,
 * 最后一条的投影与来源逐条对上,前面各条就是同一段开头,不必各自重建。
 * 只回答“已证明”;对不上的留给逐条核对,由它决定拒绝哪一条。
 */
function sharedInputs(
  source: readonly AgentEvent[],
  target: readonly AgentEvent[],
  evidence: ReturnType<typeof toolReplayEvidence>,
  requests: readonly number[],
  keep: ReadonlySet<number>,
  I: (index: number) => number,
): Set<number> {
  const before = projectionRevisions(source, evidence.omittedAt);
  const after = projectionRevisions(target, toolReplayEvidence(target).omittedAt);
  const same = (index: number): boolean => {
    const original = composeContext(source, index);
    const copied = composeContext(target, I(index));
    return (
      isDeepStrictEqual(original.messages, copied.messages) &&
      isDeepStrictEqual(original.native, copied.native) &&
      original.provenance.every(
        ({ event }, at) => keep.has(event) && I(event) === copied.provenance[at]?.event,
      )
    );
  };
  const proven = new Set<number>();
  let revision = "";
  let shared = false;
  for (const index of [...requests].reverse()) {
    const own = `${before[index]}:${after[I(index)]}`;
    if (own !== revision) shared = same(index);
    revision = own;
    if (shared) proven.add(index);
  }
  return proven;
}

/** 每条保留的请求与工具事实:输入、工具声明与归属在副本里推得出同一结果。 */
function assertSameFacts(
  source: readonly AgentEvent[],
  target: readonly AgentEvent[],
  evidence: ReturnType<typeof toolReplayEvidence>,
  keep: ReadonlySet<number>,
  I: (index: number) => number,
): void {
  const route = history(source);
  const copiedRoute = history(target);
  const kept = [...keep].sort((left, right) => left - right);
  // 请求事件本身也原样搬了过来,少带几张图片等记录才相同。
  const bare = kept.filter((index) => {
    const event = source[index];
    return event?.type === "request" && !event.body && target[I(index)] === event;
  });
  const proven = sharedInputs(source, target, evidence, bare, keep, I);
  for (const index of kept) {
    const event = source[index];
    if (event?.type === "request") {
      if (!proven.has(index))
        equivalent(
          requestInput(source, index),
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
}
