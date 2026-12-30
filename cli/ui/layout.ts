// 全屏模式的布局:竖直堆叠与滚动区。布局的结果是一屏的行,外加每个滚动区占了哪几行,供滚轮、选择和搜索定位。
import { type Component, Container, CURSOR_MARKER } from "./component.js";
import { stripTerminalSequences } from "./text.js";

export interface StackEntry {
  component: Component;
  /** 起始高度:数字,或 "auto"(按内容)。缺省 auto。 */
  basis?: number | "auto";
  /** 有多余空间时按这个权重分。缺省 0,不长。 */
  grow?: number;
  /** 空间不够时按这个权重乘当前高度让出。缺省 1。 */
  shrink?: number;
  minSize?: number;
  maxSize?: number;
}

const whole = (value: number | undefined, fallback: number): number =>
  value === undefined || !Number.isFinite(value) ? fallback : Math.max(0, Math.floor(value));

/** 把 amount 行按权重分给(或从中收回)各项,受各项上下限约束;分不动就停。 */
function distribute(sizes: number[], entries: StackEntry[], amount: number, grow: boolean): void {
  const low = (entry: StackEntry) => whole(entry.minSize, 0);
  const high = (entry: StackEntry) => whole(entry.maxSize, Number.MAX_SAFE_INTEGER);
  for (let left = amount; left > 0; ) {
    const able = entries
      .map((entry, index) => ({ entry, index, size: sizes[index] as number }))
      .filter(({ entry, size }) =>
        grow
          ? whole(entry.grow, 0) > 0 && size < high(entry)
          : whole(entry.shrink, 1) > 0 && size > low(entry),
      );
    const weight = (each: (typeof able)[number]) =>
      grow ? whole(each.entry.grow, 0) : whole(each.entry.shrink, 1) * Math.max(1, each.size);
    const total = able.reduce((sum, each) => sum + weight(each), 0);
    // 这一轮各项的份额都按轮首的总数算,先分到的不影响后面的。
    const pool = left;
    let moved = 0;
    for (const each of able) {
      if (left <= 0) break;
      const room = grow ? high(each.entry) - each.size : each.size - low(each.entry);
      const delta = Math.min(left, room, Math.max(1, Math.floor((pool * weight(each)) / total)));
      if (delta <= 0) continue;
      sizes[each.index] = each.size + (grow ? delta : -delta);
      left -= delta;
      moved += delta;
    }
    if (moved === 0) return;
  }
}

/** 各项的高度。available 给了就把总高凑成它:多了按 grow 分,少了按 shrink 收。 */
export function allocate(entries: StackEntry[], natural: number[], available?: number): number[] {
  const sizes = entries.map((entry, index) => {
    const wanted =
      entry.basis === undefined || entry.basis === "auto" ? (natural[index] ?? 0) : entry.basis;
    const low = whole(entry.minSize, 0);
    return Math.max(
      low,
      Math.min(Math.max(low, whole(entry.maxSize, Number.MAX_SAFE_INTEGER)), whole(wanted, 0)),
    );
  });
  if (available === undefined) return sizes;
  const target = Math.max(0, Math.floor(available));
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total < target) distribute(sizes, entries, target - total, true);
  else if (total > target) distribute(sizes, entries, total - target, false);
  return sizes;
}

/** 竖直堆叠。不经布局直接渲染时没有总高度可分,各项的行全部依次排下去:退出全屏后整段对话留在终端里。 */
export class VStack extends Container {
  readonly entries: StackEntry[] = [];

  constructor(children: (Component | StackEntry)[] = []) {
    super();
    for (const child of children) {
      const entry = "render" in child ? { component: child } : child;
      this.children.push(entry.component);
      this.entries.push(entry);
    }
  }

  override render(width: number): string[] {
    return this.entries.flatMap((entry) => entry.component.render(width));
  }
}

export interface ScrollViewOptions {
  /** "end":停在末尾时,内容增长后继续贴着末尾。 */
  follow?: "none" | "end";
  /** 没有指向具体滚动区的操作(翻页键)作用于主滚动区。 */
  primary?: boolean;
  /** 滚到头之后,剩余的滚动量是否传给外层:"chain" 传,"contain" 不传。 */
  overscroll?: "chain" | "contain";
}

const heightOf = (component: Component, width: number): number =>
  component.rowCount?.(width) ?? component.render(width).length;

/** 内容里不再细分的组件与它们占的行。自己排版的容器算一个整体;只给行换色的(stacks)照样细分。 */
interface Leaf {
  component: Component;
  from: number;
  count: number;
  /** 从里到外套着它的容器,各自可能给行换色。 */
  within: readonly Container[];
}
function collectLeaves(
  component: Component,
  width: number,
  found: Leaf[] = [],
  within: readonly Container[] = [],
): Leaf[] {
  if (component instanceof Container && component.stacks) {
    const inner = [component, ...within];
    for (const child of component.children) collectLeaves(child, width, found, inner);
  } else {
    const last = found.at(-1);
    const from = last ? last.from + last.count : 0;
    found.push({ component, from, count: heightOf(component, width), within });
  }
  return found;
}

/** 滚动区的全部内容行:一共几行当场就知道,每一行到有人看它才画。 */
export class Rows {
  readonly length: number;
  private readonly leaves: Leaf[];
  private readonly drawn = new Map<Leaf, string[]>();

  constructor(
    component: Component,
    private readonly width: number,
  ) {
    this.leaves = collectLeaves(component, width);
    const last = this.leaves.at(-1);
    this.length = last ? last.from + last.count : 0;
  }

  private linesOf(leaf: Leaf): string[] {
    let lines = this.drawn.get(leaf);
    if (!lines) {
      lines = leaf.within.reduce(
        (all, container) => container.dress(all),
        leaf.component.render(this.width),
      );
      this.drawn.set(leaf, lines);
    }
    return lines;
  }
  at(row: number): string | undefined {
    if (row < 0 || row >= this.length) return undefined;
    let low = 0;
    let high = this.leaves.length - 1;
    // 最后一个起点不超过 row 的;没有行的组件与后一个起点相同,取靠后的。
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if ((this.leaves[middle] as Leaf).from <= row) low = middle;
      else high = middle - 1;
    }
    const leaf = this.leaves[low] as Leaf;
    return this.linesOf(leaf)[row - leaf.from];
  }
  /** 先画好第 from 到 to 行:之后内容变了,从这里取到的仍是此刻的样子。 */
  hold(from: number, to: number): void {
    for (const leaf of this.leaves)
      if (leaf.count > 0 && leaf.from <= to && leaf.from + leaf.count > from) this.linesOf(leaf);
  }
  /** 搜索要看每一行。 */
  all(): string[] {
    const lines: string[] = [];
    for (const leaf of this.leaves) for (const line of this.linesOf(leaf)) lines.push(line);
    return lines;
  }
}

/** 把单击交给第 row 行所在的组件;返回是否有组件处理。 */
export function clickAt(component: Component, row: number, col: number, width: number): boolean {
  if (component instanceof Container && component.stacks)
    return clickChildren(component.children, row, col, width);
  return component.click?.(row, col, width) ?? false;
}
/** 子组件的行依次接起来时,找到第 row 行属于哪一个。 */
export function clickChildren(
  children: readonly Component[],
  row: number,
  col: number,
  width: number,
): boolean {
  let at = row;
  for (const child of children) {
    const height = heightOf(child, width);
    if (at < height) return clickAt(child, at, col, width);
    at -= height;
  }
  return false;
}
/** 一行里看得见的字数。空白与框线不算:它们的个数随宽度变。 */
const inked = (line: string): number =>
  stripTerminalSequences(line).replace(/[\s\u2500-\u257f]/g, "").length;

/** 滚动区:只显示内容的一段。位置由布局在每帧开始时按内容与视口高度校正。 */
export class ScrollView implements Component {
  readonly primary: boolean;
  readonly overscroll: "chain" | "contain";
  private readonly followEnd: boolean;
  private top = 0;
  private following: boolean;
  /** 搜索把视口定在末尾时不重新开始跟随。 */
  private pinned = false;
  private contentHeight = 0;
  private height = 0;
  private width = 0;
  /** 改宽之前视口顶端的内容:哪个组件的第几个可见字。没有再滚动过就一直用它,来回改宽不漂移。 */
  private mark: { leaf: Component; ink: number; top: number } | undefined;
  /** 位置被改动时叫渲染器重画;由挂载它的渲染器设置。 */
  changed: (() => void) | undefined;

  constructor(
    readonly child: Component,
    options: ScrollViewOptions = {},
  ) {
    this.followEnd = options.follow === "end";
    this.following = this.followEnd;
    this.primary = options.primary ?? false;
    this.overscroll = options.overscroll ?? "chain";
  }

  get scrollTop(): number {
    return this.top;
  }
  get isFollowingEnd(): boolean {
    return this.following;
  }
  get viewportHeight(): number {
    return this.height;
  }
  private get maxTop(): number {
    return Math.max(0, this.contentHeight - this.height);
  }

  scrollTo(top: number, options: { disableFollow?: boolean } = {}): void {
    this.changed?.();
    this.top = Math.max(
      0,
      Math.min(this.maxTop, Number.isFinite(top) ? Math.trunc(top) : this.top),
    );
    this.pinned = options.disableFollow === true && this.top === this.maxTop;
    this.following = !this.pinned && this.followEnd && this.top === this.maxTop;
  }
  /** 滚动若干行;返回没滚完的行数(到头了)。 */
  scrollBy(lines: number): number {
    const wanted = Number.isFinite(lines) ? Math.trunc(lines) : 0;
    if (wanted === 0) return 0;
    const start = this.following ? this.maxTop : this.top;
    this.changed?.();
    this.top = Math.max(0, Math.min(this.maxTop, start + wanted));
    this.following = this.followEnd && this.top === this.maxTop;
    this.pinned = false;
    return wanted - (this.top - start);
  }
  scrollToStart(): void {
    this.changed?.();
    this.top = 0;
    this.following = this.followEnd && this.contentHeight <= this.height;
    this.pinned = false;
  }
  scrollToEnd(): void {
    this.changed?.();
    this.top = this.maxTop;
    this.following = this.followEnd;
    this.pinned = false;
  }
  /** 布局在按新宽度取内容之前调用:还能按旧宽度量出视口顶端是什么。 */
  rewrap(width: number): void {
    if (width === this.width) return;
    if (this.following || this.top === 0) this.mark = undefined;
    else if (this.width && this.mark?.top !== this.top) {
      this.mark = undefined;
      for (const { component, from, count } of collectLeaves(this.child, this.width)) {
        if (this.top >= from + count) continue;
        const above = component.render(this.width).slice(0, this.top - from);
        this.mark = {
          leaf: component,
          ink: above.reduce((sum, line) => sum + inked(line), 0),
          top: this.top,
        };
        break;
      }
    }
    this.width = width;
    if (!this.mark) return;
    for (const { component, from } of collectLeaves(this.child, width)) {
      if (component !== this.mark.leaf) continue;
      const lines = component.render(width);
      let ink = 0;
      const row = lines.findIndex((line) => {
        ink += inked(line);
        return ink > (this.mark as { ink: number }).ink;
      });
      // 截断的行变窄后字数会不够,那时停在这个组件的末行。
      this.top = from + (row < 0 ? Math.max(0, lines.length - 1) : row);
      this.mark.top = this.top;
      return;
    }
  }
  /** 布局每帧调用:内容或视口变了之后把位置收回合法范围,跟随末尾时贴住末尾。 */
  update(contentHeight: number, viewportHeight: number): void {
    this.contentHeight = Math.max(0, Math.floor(contentHeight));
    this.height = Math.max(0, Math.floor(viewportHeight));
    const marked = this.mark?.top === this.top;
    this.top = this.following ? this.maxTop : Math.max(0, Math.min(this.top, this.maxTop));
    // 位置只因内容变短而收回,记下的内容仍是读者停的地方。
    if (this.mark && marked) this.mark.top = this.top;
    if (this.top < this.maxTop) this.pinned = false;
    if (this.followEnd && this.top === this.maxTop && !this.pinned) this.following = true;
  }

  invalidate(): void {
    this.child.invalidate();
  }
  render(width: number): string[] {
    return this.child.render(width);
  }
}

/** 一个滚动区在屏幕上的位置,与它的全部内容行。 */
export interface ScrollRegion {
  view: ScrollView;
  top: number;
  height: number;
  lines: Rows;
}
/** 屏幕上的一行来自哪里:哪个滚动区的第几行内容;不在滚动区里时 region 为空。 */
export interface RowSource {
  region?: ScrollRegion;
  /** 这一行在它所属那组行里的下标。 */
  index: number;
  /** 画出这组行的组件。 */
  component: Component;
  /** 它所属的那组行(滚动区的内容,或一个普通组件的输出)。 */
  lines: string[] | Rows;
  /** 这组行在屏幕上还能往下画到哪一行(不含)。 */
  bottom: number;
}
export interface Frame {
  width: number;
  height: number;
  rows: string[];
  sources: (RowSource | undefined)[];
  regions: ScrollRegion[];
  primary?: ScrollRegion;
}

/** 把组件树排进 width × height 的一屏。 */
export function layoutFrame(root: Component, width: number, height: number): Frame {
  const frame: Frame = {
    width,
    height,
    rows: Array.from({ length: height }, () => ""),
    sources: Array.from({ length: height }, () => undefined),
    regions: [],
  };
  // 同一帧里同一个组件只渲染一次:量高度和取内容用同一份结果。
  const rendered = new Map<Component, string[]>();
  const linesOf = (component: Component): string[] => {
    let lines = rendered.get(component);
    if (!lines) {
      lines = component.render(width);
      rendered.set(component, lines);
    }
    return lines;
  };
  const contents = new Map<ScrollView, Rows>();
  const contentOf = (view: ScrollView): Rows => {
    let rows = contents.get(view);
    if (!rows) {
      view.rewrap(width);
      rows = new Rows(view.child, width);
      contents.set(view, rows);
    }
    return rows;
  };
  const natural = (component: Component): number =>
    component instanceof VStack
      ? allocate(
          component.entries,
          component.entries.map((entry) => natural(entry.component)),
        ).reduce((sum, size) => sum + size, 0)
      : (component instanceof ScrollView ? contentOf(component) : linesOf(component)).length;
  const paint = (
    component: Component,
    lines: string[] | Rows,
    offset: number,
    top: number,
    rows: number,
    region?: ScrollRegion,
  ) => {
    const bottom = Math.min(frame.height, top + rows);
    for (let row = Math.max(0, top); row < bottom; row++) {
      const index = offset + row - top;
      const line = lines.at(index);
      if (line === undefined) continue;
      frame.rows[row] = line;
      frame.sources[row] = { ...(region && { region }), component, index, lines, bottom };
    }
  };
  const place = (component: Component, top: number, rows: number | undefined): number => {
    if (component instanceof VStack) {
      const sizes = allocate(
        component.entries,
        component.entries.map((entry) => natural(entry.component)),
        rows,
      );
      let at = top;
      component.entries.forEach((entry, index) => {
        place(entry.component, at, sizes[index] as number);
        at += sizes[index] as number;
      });
      return rows ?? at - top;
    }
    if (component instanceof ScrollView) {
      const lines = contentOf(component);
      const viewport = rows ?? lines.length;
      component.update(lines.length, viewport);
      const region: ScrollRegion = { view: component, top, height: viewport, lines };
      frame.regions.push(region);
      if (component.primary || !frame.primary) frame.primary = region;
      paint(component.child, lines, component.scrollTop, top, viewport, region);
      return viewport;
    }
    const lines = linesOf(component);
    const visible = rows ?? lines.length;
    // 给的行数不够时,保证光标所在的那一行露出来。
    const cursor =
      lines.length > visible && visible > 0
        ? lines.findIndex((line) => line.includes(CURSOR_MARKER))
        : -1;
    paint(component, lines, cursor >= visible ? cursor - visible + 1 : 0, top, visible);
    return visible;
  };
  place(root, 0, height);
  return frame;
}
