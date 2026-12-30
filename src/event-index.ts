import type { AgentEvent } from "./events.js";

/** 同一类型里只有少数几条要紧、又每步都要找的,单独记一份位置。 */
type Mark = "assistant/signed" | "recording/gap";
type Indexed = AgentEvent["type"] | Mark;

function markOf(event: AgentEvent): Mark | undefined {
  if (event.type === "assistant/message")
    return signedOpaque(event.opaque) ? "assistant/signed" : undefined;
  return event.type === "ext/event" && event.source === "recording" && event.kind === "body/gap"
    ? "recording/gap"
    : undefined;
}

/** 这里只识别回传物的种类;签名、模型与块编码仍归供应商。 */
export function signedOpaque(opaque: unknown): boolean {
  return (
    typeof opaque === "object" &&
    opaque !== null &&
    (opaque as { kind?: unknown }).kind === "anthropic-thinking"
  );
}

/**
 * 各类事件在日志里的位置,升序。只存下标,不存算出来的内容:投影仍然每次从事件现算,
 * 索引只让它不必为了几条稀少的事件(压缩、编辑、选路、工具目录)走完整段历史。
 */
export class EventIndex {
  private readonly byType = new Map<Indexed, number[]>();
  private size = 0;

  /** 补上还没登记的尾段。日志只追加,登记过的位置不会变。 */
  extend(events: readonly AgentEvent[]): this {
    for (; this.size < events.length; this.size++) {
      const event = events[this.size];
      if (!event) continue;
      this.add(event.type);
      const mark = markOf(event);
      if (mark) this.add(mark);
    }
    return this;
  }

  private add(key: Indexed): void {
    const known = this.byType.get(key);
    if (known) known.push(this.size);
    else this.byType.set(key, [this.size]);
  }

  /** before 之前这些类型的位置,按日志顺序。 */
  positions(before: number, ...types: Indexed[]): number[] {
    const found: number[] = [];
    for (const type of types) {
      const known = this.byType.get(type);
      if (!known) continue;
      const count = countBefore(known, before);
      for (let i = 0; i < count; i++) found.push(known[i] as number);
    }
    return types.length > 1 ? found.sort((a, b) => a - b) : found;
  }

  /** 从 from 起、before 之前这一类的位置。 */
  between(from: number, before: number, type: Indexed): number[] {
    const known = this.byType.get(type) ?? [];
    return known.slice(countBefore(known, from), countBefore(known, before));
  }

  /** before 之前最后一条的位置;没有是 -1。 */
  last(before: number, type: Indexed): number {
    const known = this.byType.get(type);
    return known?.[countBefore(known, before) - 1] ?? -1;
  }
}

/** 升序数组里小于 before 的个数;before 是 NaN 时一个也不算。 */
export function countBefore(sorted: readonly number[], before: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] as number) < before) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** 只有日志自己发布的数组才在这里:它们冻结、只追加,同一份日志的各个版本共用一份索引。 */
const published = new WeakMap<readonly AgentEvent[], EventIndex>();

export function publishIndex(events: readonly AgentEvent[], index: EventIndex): void {
  published.set(events, index);
}

/**
 * 调用方自己拼的数组可能再改,每次现扫,不留下任何记录。
 * 日志各个版本共用的那份可能比 events 新:查询的边界不能超过 events.length。
 */
export function eventIndex(events: readonly AgentEvent[]): EventIndex {
  return (published.get(events) ?? new EventIndex()).extend(events);
}
