import { countBefore, type EventIndex, eventIndex } from "./event-index.js";
import type { AgentEvent, ToolCall } from "./events.js";
import { now } from "./events.js";
import type { EventLog } from "./log.js";

export type HistoryPosition = {
  event: number;
  parent?: number;
  current: boolean;
  onRoute: boolean;
  label?: string;
};

/** 移动路线的事件:选择历史上的另一处,或带摘要分支。父链由它们改写。 */
export function isNavigation(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: "context/select" | "context/branch" }> {
  return event.type === "context/select" || event.type === "context/branch";
}

/** 对话消息:用户一侧的输入、报告与分支摘要,以及助手的回答。系统提示词、目录说明与工具结果不算。 */
export function isDialogue(event: AgentEvent): boolean {
  return (
    event.type === "user/message" ||
    event.type === "custom/message" ||
    event.type === "task/report" ||
    event.type === "context/branch" ||
    event.type === "assistant/message" ||
    (event.type === "user/shell" && !event.excludeFromContext)
  );
}

/** 脚本里嵌套调用的结果属于哪个 tool/call;不是嵌套结果时为 undefined。它交给脚本,自己不成为模型的消息。 */
export function nestedCall(
  event: AgentEvent | undefined,
  events: readonly AgentEvent[],
): number | undefined {
  return (event?.type === "tool/result" || event?.type === "tool/unresolved") &&
    event.callEvent !== undefined &&
    events[event.callEvent]?.type === "tool/call"
    ? event.callEvent
    : undefined;
}

function isPosition(event: AgentEvent | undefined, events: readonly AgentEvent[]): boolean {
  if (!event || nestedCall(event, events) !== undefined) return false;
  return (
    isDialogue(event) ||
    event.type === "session/start" ||
    event.type === "tool/result" ||
    event.type === "tool/unresolved" ||
    event.type === "context/edit" ||
    event.type === "context/drop" ||
    event.type === "compaction"
  );
}

function originalCalls(events: readonly AgentEvent[], source: number): readonly ToolCall[] {
  if (!Number.isInteger(source) || source < 0) return [];
  const original = events[source];
  return original?.type === "assistant/message"
    ? original.toolCalls
    : original?.type === "tool/call"
      ? [original.call]
      : [];
}

function hasCallParent(events: readonly AgentEvent[], source: number): boolean {
  const original = events[source];
  if (original?.type === "tool/call") {
    const parent = original.parent.callEvent;
    if (!Number.isInteger(parent) || parent < 0 || parent >= source) return false;
    return originalCall(events, parent, original.parent.callId) !== undefined;
  }
  return original?.type === "assistant/message";
}

/** 精确原坐标内唯一的调用;核nested父链,不派生路线或推断近邻来源。 */
export function originalCall(
  events: readonly AgentEvent[],
  source: number,
  callId: string,
): ToolCall | undefined {
  const matches = originalCalls(events, source).filter((call) => call.id === callId);
  return matches.length === 1 && hasCallParent(events, source) ? matches[0] : undefined;
}

/**
 * 固定事件版本上的只读关系。事件号始终是原数组位置;导航不成为内容祖先。
 * 两次导航之间的事件首尾相接,所以路线是几段连续的区间:只看导航事件就能定出来,不逐条建父链,
 * 也不持久化第二份历史。
 */
class History {
  readonly before: number;
  readonly head: number;
  private readonly index: EventIndex;
  /** 路线的各段,含两端,按位置升序。 */
  private readonly segments: [from: number, to: number][] = [];
  private readonly navigated: boolean;
  private readonly labelsByTarget = new Map<
    number,
    Extract<AgentEvent, { type: "context/label" }>
  >();

  constructor(
    private readonly events: readonly AgentEvent[],
    before: number,
  ) {
    this.before = Math.min(before, events.length);
    this.index = eventIndex(events);
    for (const index of this.index.positions(this.before, "context/label")) {
      const event = events[index];
      if (event?.type === "context/label") this.labelsByTarget.set(event.target, event);
    }
    const navigations = this.index.positions(this.before, "context/select", "context/branch");
    for (const index of navigations) {
      const target = this.target(index);
      if (!Number.isInteger(target) || target >= index || !isPosition(events[target], events))
        throw new Error(`Invalid history selection #${target} at event #${index}`);
    }
    this.navigated = navigations.length > 0;
    const last = Math.max(0, Math.ceil(this.before) || 0) - 1;
    this.head = events[last]?.type === "context/select" ? this.target(last) : last;
    for (let to = this.head; to >= 0; ) {
      const from = navigations[countBefore(navigations, to + 1) - 1];
      if (from === undefined) {
        this.segments.push([0, to]);
        break;
      }
      // 带摘要的分支自己在路线上;单纯的选择不在。
      const start = events[from]?.type === "context/branch" ? from : from + 1;
      this.segments.push([start, to]);
      to = this.target(from);
    }
    this.segments.reverse();
  }

  /** 导航事件指向的位置。 */
  private target(index: number): number {
    const event = this.events[index];
    return event && isNavigation(event) ? event.target : -1;
  }

  has(index: number): boolean {
    if (!Number.isInteger(index)) return false;
    let low = 0;
    let high = this.segments.length - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const [from, to] = this.segments[middle] as [number, number];
      if (index < from) high = middle - 1;
      else if (index > to) low = middle + 1;
      else return true;
    }
    return false;
  }

  *entries(reverse = false): IterableIterator<[number, AgentEvent]> {
    if (reverse) {
      for (let at = this.segments.length - 1; at >= 0; at--) {
        const [from, to] = this.segments[at] as [number, number];
        for (let index = to; index >= from; index--) {
          const event = this.events[index];
          if (event) yield [index, event];
        }
      }
    } else {
      for (const [from, to] of this.segments)
        for (let index = from; index <= to; index++) {
          const event = this.events[index];
          if (event) yield [index, event];
        }
    }
  }

  /** 路线上这些类型的事件,与 entries() 正向同序;不走过其余的事件。 */
  only<T extends AgentEvent["type"]>(...types: T[]): [number, Extract<AgentEvent, { type: T }>][] {
    return this.index
      .positions(this.before, ...types)
      .filter((index) => this.has(index))
      .map((index) => [index, this.events[index] as Extract<AgentEvent, { type: T }>]);
  }

  /** 路线上改写投影的事件:编辑、丢弃、压缩与未知结果。 */
  rewrites(): [number, AgentEvent][] {
    return this.only("context/edit", "context/drop", "compaction", "tool/unresolved");
  }

  private parent(index: number): number {
    if (!this.navigated) return index - 1;
    const own = this.events[index]?.type;
    if (own === "context/select") return -1;
    if (own === "context/branch") return this.target(index);
    return this.events[index - 1]?.type === "context/select" ? this.target(index - 1) : index - 1;
  }

  /** 标签读当前事件版本内全树最新值,不受当前路线影响;clear事实仍供复制收尾解释。 */
  label(target: number): string | undefined {
    return this.labelsByTarget.get(target)?.label || undefined;
  }

  labels(): IterableIterator<Extract<AgentEvent, { type: "context/label" }>> {
    return this.labelsByTarget.values();
  }

  /** 展示语义节点及其最近语义父节点;完整交换资格在选择时核对,浏览不写事实。 */
  get position(): number {
    let current = this.head;
    while (current >= 0 && !isPosition(this.events[current], this.events))
      current = this.parent(current);
    return current;
  }

  /** 旧路线至共同祖先的独有事实;导航关系用原坐标解释,不能用数组连续切片。 */
  departed(target: number): ReadonlySet<number> {
    this.assertPosition(target);
    let common = target;
    while (common >= 0 && !this.has(common)) common = this.parent(common);
    const departed = new Set<number>();
    for (let index = this.head; index >= 0 && index !== common; index = this.parent(index))
      departed.add(index);
    return departed;
  }

  positions(): HistoryPosition[] {
    const current = this.position;
    const positions: HistoryPosition[] = [];
    for (let index = 0; index < this.before; index++) {
      if (!isPosition(this.events[index], this.events)) continue;
      let parent = this.parent(index);
      while (parent >= 0 && !isPosition(this.events[parent], this.events))
        parent = this.parent(parent);
      const label = this.label(index);
      positions.push({
        event: index,
        ...(parent >= 0 && { parent }),
        current: index === current,
        onRoute: this.has(index),
        ...(label && { label }),
      });
    }
    return positions;
  }

  private matches(source: number, callId: string, name: string): boolean {
    // 旧工具日志按(id,name)回溯;不能因新入口要求唯一id而丢掉旧应答。
    return (
      source < this.before &&
      originalCalls(this.events, source).some((call) => call.id === callId && call.name === name) &&
      hasCallParent(this.events, source)
    );
  }

  /** 先在原位置解因果,不能在过滤后的数组上把同名callId接到另一条路线。 */
  callOwner(index: number): number | undefined {
    const event = this.events[index];
    if (!event || index < 0 || index >= this.before || !("callId" in event)) return;
    const name =
      event.type === "codemode/store" || event.type === "model/operation"
        ? "codemode"
        : "name" in event
          ? event.name
          : undefined;
    if (name === undefined) return;
    let owner = "callEvent" in event ? event.callEvent : undefined;
    if (event.type === "tool/result" && owner === undefined && event.executionEvent !== undefined) {
      const execution = this.events[event.executionEvent];
      if (
        execution?.type !== "tool/executed" ||
        event.executionEvent >= index ||
        execution.callId !== event.callId ||
        execution.name !== event.name
      )
        return undefined;
      owner = execution.callEvent;
    }
    if (event.type === "model/operation")
      return Number.isInteger(event.callEvent) &&
        event.callEvent < index &&
        originalCall(this.events, event.callEvent, event.callId)?.name === "codemode"
        ? event.callEvent
        : undefined;
    if (owner !== undefined)
      return Number.isInteger(owner) && owner < index && this.matches(owner, event.callId, name)
        ? owner
        : undefined;
    // 新写集必须有精确来源,不能使用旧工具日志的近邻推断。
    if (event.type === "codemode/store") return;
    for (let source = this.parent(index); source >= 0; source = this.parent(source))
      if (this.matches(source, event.callId, name)) return source;
    return undefined;
  }

  /** 沿真实nested来源找到模型调用,用于排除、显示与路线归属。 */
  callRoot(index: number): number | undefined {
    let owner = this.events[index]?.type === "tool/call" ? index : this.callOwner(index);
    while (owner !== undefined) {
      const event = this.events[owner];
      if (event?.type !== "tool/call")
        return event?.type === "assistant/message" ? owner : undefined;
      if (!this.matches(owner, event.call.id, event.call.name)) return;
      owner = event.parent.callEvent;
    }
    return;
  }

  /** 位置是该事件之后;执行事实未交付模型不算完整交换,unknown应答仍保持未知。 */
  assertPosition(position: number): void {
    if (
      !Number.isInteger(position) ||
      position < 0 ||
      position >= this.before ||
      !isPosition(this.events[position], this.events)
    )
      throw new Error(`Unknown history position #${position}`);
    const pending = new Map<number, Set<string>>();
    const route: number[] = [];
    for (let index = position; index >= 0; index = this.parent(index)) route.push(index);
    for (let index = route.length - 1; index >= 0; index--) {
      const source = route[index] as number;
      const event = this.events[source];
      if (event?.type === "assistant/message" && event.toolCalls.length) {
        const calls = new Set(event.toolCalls.map((call) => JSON.stringify([call.id, call.name])));
        if (calls.size !== event.toolCalls.length)
          throw new Error(`History position #${position} has an ambiguous tool exchange`);
        pending.set(source, calls);
      } else if (event?.type === "tool/call") {
        if (!this.matches(source, event.call.id, event.call.name))
          throw new Error(`History position #${position} has an invalid nested tool exchange`);
        pending.set(source, new Set([JSON.stringify([event.call.id, event.call.name])]));
      } else if (event?.type === "tool/result" || event?.type === "tool/unresolved") {
        const owner = this.callOwner(source);
        if (owner === undefined) continue;
        const calls = pending.get(owner);
        calls?.delete(JSON.stringify([event.callId, event.name]));
        if (calls?.size === 0) pending.delete(owner);
      }
    }
    if (pending.size)
      throw new Error(`History position #${position} has an incomplete tool exchange`);
  }
}

/**
 * 沿当前路线从最新一条往回走,visit 返回 true 就停。父位置只看相邻一条就能定:
 * 前一条是 context/select 时回到它的目标,context/branch 自己接在目标之后。
 * 只要最近几条的查询用它,不必先为整段历史建关系。
 */
export function walkBack(
  events: readonly AgentEvent[],
  visit: (event: AgentEvent, index: number) => boolean,
): void {
  // 目标只能在自己之前;坏记录照 history() 报错,不能让往回走变成往前走。
  const back = (target: number, index: number): number => {
    if (!Number.isInteger(target) || target >= index)
      throw new Error(`Invalid history selection #${target} at event #${index}`);
    return target;
  };
  const headAt = (index: number): number => {
    const event = events[index];
    return event?.type === "context/select" ? back(event.target, index) : index;
  };
  for (let index = headAt(events.length - 1); index >= 0; ) {
    const event = events[index];
    if (event && visit(event, index)) return;
    index = event?.type === "context/branch" ? back(event.target, index) : headAt(index - 1);
  }
}

export function history(events: readonly AgentEvent[], before = events.length): History {
  return new History(events, before);
}

/** 只核节点身份,不要求工具交换闭合;标签不赋予从该点继续会话的资格。 */
export function setHistoryLabel(log: EventLog, target: number, value: string): void {
  if (!Number.isInteger(target) || target < 0 || !isPosition(log.events[target], log.events))
    throw new Error(`Unknown history position #${target}`);
  const label = value.replace(/[\r\n]+/g, " ").trim();
  if ((label || undefined) === history(log.events).label(target)) return;
  log.append({ type: "context/label", at: now(), target, label });
}

/** 分叉点必须是一条用户输入;返回它之前的路线位置与它的原文。 */
export function forkPoint(
  events: readonly AgentEvent[],
  position: unknown,
): { before: number; text: string } {
  const event = Number.isInteger(position) ? events[position as number] : undefined;
  if (event?.type !== "user/message")
    throw new Error("position must be a user message from get_fork_messages.");
  const before = history(events)
    .positions()
    .find((candidate) => candidate.event === position)?.parent;
  if (before === undefined) throw new Error("This message has no earlier history to fork from.");
  return { before, text: event.text };
}
