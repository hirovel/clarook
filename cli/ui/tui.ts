// 渲染器的公共部分:组件树的根、焦点、叠层、输入分发、渲染调度、向终端提问。
// 两种屏幕模式(全屏、行内)各自实现"把一帧画出去"。
import { performance } from "node:perf_hooks";
import {
  getCapabilities,
  parseColorSchemeReport,
  parseOsc11BackgroundColor,
} from "./capabilities.js";
import { type Component, Container, CURSOR_MARKER, type Focusable } from "./component.js";
import { setCellSize } from "./image.js";
import { isKeyRelease } from "./keys.js";
import type { Terminal } from "./terminal.js";
import { visibleWidth } from "./text.js";

export type OverlayAnchor =
  | "center"
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "top-center"
  | "bottom-center"
  | "left-center"
  | "right-center";
export interface OverlayMargin {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}
/** 格数,或终端尺寸的百分比("50%")。 */
export type SizeValue = number | `${number}%`;
export interface OverlayOptions {
  width?: SizeValue;
  minWidth?: number;
  maxHeight?: SizeValue;
  anchor?: OverlayAnchor;
  offsetX?: number;
  offsetY?: number;
  row?: SizeValue;
  col?: SizeValue;
  margin?: OverlayMargin | number;
  /** 终端太小时不显示。 */
  visible?: (columns: number, rows: number) => boolean;
  /** 只显示,不抢焦点。 */
  nonCapturing?: boolean;
  /** 停靠在底部的面板:顶上画一条线与正文分开,高度至少 cover 行,把下面的输入区整个盖住。 */
  dock?: { rule: (width: number) => string; cover: (width: number) => number };
}
export interface OverlayHandle {
  hide(): void;
  setHidden(hidden: boolean): void;
  isHidden(): boolean;
  focus(): void;
  /** 交出焦点;给了 target 就交给它。 */
  unfocus(options?: { target: Component | null }): void;
  isFocused(): boolean;
}

/** 输入监听的返回:consume 表示吃掉;data 表示换成别的输入继续往下传。 */
export type InputListenerResult = { consume?: boolean; data?: string } | undefined;
export type InputListener = (data: string) => InputListenerResult;

export interface TUI extends Component {
  readonly mode: "regular" | "fullscreen";
  children: Component[];
  terminal: Terminal;
  /** 整屏重画的次数。 */
  readonly fullRedraws: number;
  addChild(component: Component): void;
  removeChild(component: Component): void;
  clear(): void;
  setFocus(component: Component | null): void;
  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle;
  hideOverlay(): void;
  hasOverlay(): boolean;
  start(): void;
  stop(options?: { preserveScreen?: boolean }): void;
  renderNow(force?: boolean): void;
  requestRender(force?: boolean): void;
  addInputListener(listener: InputListener): () => void;
  removeInputListener(listener: InputListener): void;
  /** 终端报告了自己的外观:深浅切换的通知,或对"底色是什么"的应答。 */
  onTerminalLook(listener: TerminalLookListener): () => void;
  /** 要不要终端在深浅切换时发通知(DEC 2031)。停止界面时一并关掉。 */
  setColorSchemeNotifications(enabled: boolean): void;
}

export type TerminalLookReport =
  | { scheme: "dark" | "light" }
  | { background: { r: number; g: number; b: number } };
export type TerminalLookListener = (report: TerminalLookReport) => void;

const isFocusable = (component: Component | null): component is Component & Focusable =>
  component !== null && "focused" in component;

interface Overlay {
  component: Component;
  options: OverlayOptions | undefined;
  /** 它出现之前焦点在谁那里;它消失后交还。 */
  preFocus: Component | null;
  hidden: boolean;
  /** 越大越靠上。 */
  order: number;
}

/**
 * 叠层拿过焦点之后,焦点被别的组件临时拿走时怎么还回来:
 * eligible:叠层有焦点,或刚失去焦点、下一次输入时应当拿回;
 * blocked:blockedBy 正拿着焦点,等它放手后按 resume 处理(还给叠层,或交给指定的组件)。
 */
type Restore =
  | { status: "inactive" }
  | { status: "eligible"; overlay: Overlay }
  | {
      status: "blocked";
      overlay: Overlay;
      blockedBy: Component;
      resume: { restore: true } | { restore: false; target: Component | null };
    };

function sizeOf(value: SizeValue | undefined, reference: number): number | undefined {
  if (value === undefined || typeof value === "number") return value;
  const percent = /^(\d+(?:\.\d+)?)%$/.exec(value);
  return percent
    ? Math.floor((reference * Number.parseFloat(percent[1] as string)) / 100)
    : undefined;
}

/** 一个叠层这一帧画在哪里。 */
export interface PlacedOverlay {
  lines: string[];
  row: number;
  col: number;
  width: number;
}

const MIN_FRAME_MS = 16;
const ESC = "\x1b";
const CELL_SIZE_REPLY = new RegExp(`^${ESC}\\[6;(\\d+);(\\d+)t$`);
const SCHEME_NOTIFY_ON = `${ESC}[?2031h`;
const SCHEME_NOTIFY_OFF = `${ESC}[?2031l`;

export abstract class TuiBase extends Container implements TUI {
  abstract readonly mode: "regular" | "fullscreen";
  private focusedComponent: Component | null = null;
  private readonly listeners = new Set<InputListener>();
  private readonly lookListeners = new Set<TerminalLookListener>();
  private schemeNotifications = false;
  private running = false;
  private renderWanted = false;
  private immediate = false;
  private timer: NodeJS.Timeout | undefined;
  private lastRenderAt = 0;
  protected redraws = 0;
  protected stopped = false;
  private order = 0;
  private readonly overlays: Overlay[] = [];
  private restore: Restore = { status: "inactive" };

  constructor(
    public terminal: Terminal,
    protected showHardwareCursor = false,
  ) {
    super();
  }

  /** 把当前一帧画到终端。 */
  protected abstract draw(): void;
  /** 忘掉上一帧,下一次整屏重画。 */
  protected abstract forget(): void;
  protected beforeStart(): void {}
  protected beforeStop(_options: { preserveScreen?: boolean }): void {}
  protected afterStop(_options: { preserveScreen?: boolean }): void {}
  /** 当前挂着的根:全屏模式设了布局根时是它。 */
  protected roots(): readonly Component[] {
    return this.children;
  }

  get fullRedraws(): number {
    return this.redraws;
  }
  protected get hasOverlays(): boolean {
    return this.overlays.length > 0;
  }

  // ---------- 焦点 ----------

  setFocus(component: Component | null): void {
    this.focusOn(component, true);
  }

  private visible(overlay: Overlay): boolean {
    return (
      !overlay.hidden &&
      (overlay.options?.visible?.(this.terminal.columns, this.terminal.rows) ?? true)
    );
  }
  private overlayOf(component: Component | null): Overlay | undefined {
    return component ? this.overlays.find((overlay) => overlay.component === component) : undefined;
  }
  private currentRestore(): Restore {
    const state = this.restore;
    if (state.status === "inactive") return state;
    return this.overlays.includes(state.overlay) && this.visible(state.overlay)
      ? state
      : { status: "inactive" };
  }
  private resume(state: Extract<Restore, { status: "blocked" }>): Component | null {
    if (state.resume.restore) return state.overlay.component;
    this.restore = { status: "inactive" };
    return state.resume.target;
  }
  /** component 是不是 overlay 出现之前的焦点链上的一环(叠层套叠层时一层层往回找)。 */
  private isAncestor(overlay: Overlay, component: Component): boolean {
    const seen = new Set<Component>();
    for (
      let at = overlay.preFocus;
      at && !seen.has(at);
      at = this.overlayOf(at)?.preFocus ?? null
    ) {
      if (at === component) return true;
      seen.add(at);
    }
    return false;
  }
  private mounted(component: Component): boolean {
    const inside = (root: Component): boolean =>
      root === component || (root instanceof Container && root.children.some(inside));
    return this.roots().some(inside);
  }

  private focusOn(component: Component | null, clearRestore: boolean): void {
    const previous = this.focusedComponent;
    let next = component;
    const state = this.currentRestore();
    const wasOverlay = previous
      ? this.overlays.find((o) => o.component === previous && this.visible(o))
      : undefined;
    if (next && !this.overlayOf(next)) {
      if (state.status === "blocked" && state.blockedBy === previous) {
        // 临时拿着焦点的组件把它交给另一个普通组件:原来那个已经卸下了,或者指定了去处,就按约定恢复;否则换个人继续拿着。
        if (!state.resume.restore || !this.mounted(state.blockedBy)) next = this.resume(state);
        else this.restore = { ...state, blockedBy: next };
      } else if (
        wasOverlay &&
        state.status !== "inactive" &&
        state.overlay === wasOverlay &&
        !this.isAncestor(wasOverlay, next)
      )
        this.restore = {
          status: "blocked",
          overlay: wasOverlay,
          blockedBy: next,
          resume: { restore: true },
        };
    } else if (next === null) {
      if (state.status === "blocked" && state.blockedBy === previous) next = this.resume(state);
      else if (clearRestore) this.restore = { status: "inactive" };
    }
    if (isFocusable(previous)) previous.focused = false;
    this.focusedComponent = next;
    if (isFocusable(next)) next.focused = true;
    const focused = next
      ? this.overlays.find((o) => o.component === next && this.visible(o))
      : undefined;
    if (focused) this.restore = { status: "eligible", overlay: focused };
  }

  // ---------- 叠层 ----------

  private topmost(): Overlay | undefined {
    let top: Overlay | undefined;
    for (const overlay of this.overlays)
      if (
        !overlay.options?.nonCapturing &&
        this.visible(overlay) &&
        (!top || overlay.order > top.order)
      )
        top = overlay;
    return top;
  }
  private forgetRestore(overlay: Overlay): void {
    if (this.restore.status !== "inactive" && this.restore.overlay === overlay)
      this.restore = { status: "inactive" };
  }
  private remove(overlay: Overlay): void {
    const index = this.overlays.indexOf(overlay);
    if (index === -1) return;
    this.forgetRestore(overlay);
    // 别的叠层若是在它之上打开的,它们"之前的焦点"改指向它之前的。
    for (const other of this.overlays)
      if (other !== overlay && other.preFocus === overlay.component)
        other.preFocus = overlay.preFocus;
    this.overlays.splice(index, 1);
    if (this.focusedComponent === overlay.component)
      this.setFocus(this.topmost()?.component ?? overlay.preFocus);
    if (this.overlays.length === 0) this.terminal.hideCursor();
    this.requestRender();
  }

  showOverlay(component: Component, options?: OverlayOptions): OverlayHandle {
    const overlay: Overlay = {
      component,
      options,
      preFocus: this.focusedComponent,
      hidden: false,
      order: ++this.order,
    };
    this.overlays.push(overlay);
    const capture = () => {
      if (options?.nonCapturing || !this.visible(overlay)) return;
      overlay.order = ++this.order;
      this.setFocus(component);
    };
    capture();
    this.terminal.hideCursor();
    this.requestRender();
    return {
      hide: () => this.remove(overlay),
      setHidden: (hidden) => {
        if (overlay.hidden === hidden) return;
        overlay.hidden = hidden;
        if (!hidden) capture();
        else {
          this.forgetRestore(overlay);
          if (this.focusedComponent === component)
            this.setFocus(this.topmost()?.component ?? overlay.preFocus);
        }
        this.requestRender();
      },
      isHidden: () => overlay.hidden,
      focus: () => {
        if (!this.overlays.includes(overlay) || !this.visible(overlay)) return;
        overlay.order = ++this.order;
        this.setFocus(component);
        this.requestRender();
      },
      unfocus: (unfocus) => {
        const focused = this.focusedComponent === component;
        const state = this.restore;
        const pending = state.status !== "inactive" && state.overlay === overlay;
        if (!focused && !pending) return;
        if (
          state.status === "blocked" &&
          state.overlay === overlay &&
          this.focusedComponent === state.blockedBy
        ) {
          // 焦点此刻在临时拿走它的组件上:只改"它放手之后去哪"。
          this.restore = unfocus
            ? { ...state, resume: { restore: false, target: unfocus.target } }
            : { status: "inactive" };
          this.requestRender();
          return;
        }
        this.forgetRestore(overlay);
        if (focused || unfocus) {
          const top = this.topmost();
          this.setFocus(
            unfocus ? unfocus.target : top && top !== overlay ? top.component : overlay.preFocus,
          );
        }
        this.requestRender();
      },
      isFocused: () => this.focusedComponent === component,
    };
  }
  hideOverlay(): void {
    const overlay = this.overlays[this.overlays.length - 1];
    if (overlay) this.remove(overlay);
  }
  hasOverlay(): boolean {
    return this.overlays.some((overlay) => this.visible(overlay));
  }
  protected overlayFocused(): boolean {
    return this.overlays.some((o) => o.component === this.focusedComponent && this.visible(o));
  }

  /** 各可见叠层这一帧的内容与位置,从下到上。 */
  protected placeOverlays(columns: number, rows: number): PlacedOverlay[] {
    return this.overlays
      .filter((overlay) => this.visible(overlay))
      .sort((a, b) => a.order - b.order)
      .map((overlay) => {
        const options = overlay.options ?? {};
        const each = typeof options.margin === "number" ? options.margin : undefined;
        const margin = typeof options.margin === "object" ? options.margin : {};
        const side = (value: number | undefined) => Math.max(0, each ?? value ?? 0);
        const [top, right, bottom, left] = [
          margin.top,
          margin.right,
          margin.bottom,
          margin.left,
        ].map(side) as [number, number, number, number];
        const availableWidth = Math.max(1, columns - left - right);
        const availableHeight = Math.max(1, rows - top - bottom);
        const wanted = Math.max(
          sizeOf(options.width, columns) ?? Math.min(80, availableWidth),
          options.minWidth ?? 0,
        );
        const width = Math.max(1, Math.min(wanted, availableWidth));
        const limit = sizeOf(options.maxHeight, rows);
        const maxHeight =
          limit === undefined ? undefined : Math.max(1, Math.min(limit, availableHeight));
        let lines = overlay.component.render(width);
        if (options.dock) {
          // 面板自己就占满了屏幕时不再加线。
          if (lines.length < rows) lines = [options.dock.rule(width), ...lines];
          const cover = Math.min(rows, options.dock.cover(width));
          if (lines.length < cover)
            lines = [...lines, ...Array<string>(cover - lines.length).fill("")];
        }
        if (maxHeight !== undefined && lines.length > maxHeight) lines = lines.slice(0, maxHeight);
        const anchor = options.anchor ?? "center";
        // 位置:明确给了行列就用(百分比表示在可用范围里的位置),否则按锚点。
        const along = (
          given: SizeValue | undefined,
          size: number,
          available: number,
          start: number,
          near: string,
          far: string,
        ): number => {
          if (typeof given === "number") return given;
          const percent = typeof given === "string" ? /^(\d+(?:\.\d+)?)%$/.exec(given) : null;
          if (percent)
            return (
              start +
              Math.floor(
                (Math.max(0, available - size) * Number.parseFloat(percent[1] as string)) / 100,
              )
            );
          const where = given === undefined ? anchor : "center";
          if (where.startsWith(near) || where.endsWith(near)) return start;
          if (where.startsWith(far) || where.endsWith(far)) return start + available - size;
          return start + Math.floor((available - size) / 2);
        };
        const row =
          along(options.row, lines.length, availableHeight, top, "top", "bottom") +
          (options.offsetY ?? 0);
        const col =
          along(options.col, width, availableWidth, left, "left", "right") + (options.offsetX ?? 0);
        return {
          lines,
          width,
          row: Math.max(top, Math.min(row, rows - bottom - lines.length)),
          col: Math.max(left, Math.min(col, columns - right - width)),
        };
      });
  }

  override invalidate(): void {
    for (const root of this.roots()) root.invalidate();
    for (const overlay of this.overlays) overlay.component.invalidate();
  }

  // ---------- 生命周期与调度 ----------

  start(): void {
    this.stopped = false;
    this.beforeStart();
    this.terminal.start(
      (data) => this.receive(data),
      () => this.requestRender(),
    );
    this.terminal.hideCursor();
    this.running = true;
    if (this.schemeNotifications) this.terminal.write(SCHEME_NOTIFY_ON);
    // 图片按像素算占几格,要知道一格多大。
    if (getCapabilities().images) this.terminal.write(`${ESC}[16t`);
    this.requestRender();
  }
  stop(options: { preserveScreen?: boolean } = {}): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    // 通知模式留在终端里会让外层 shell 收到深浅报告,退出前关掉。
    if (this.running && this.schemeNotifications) this.terminal.write(SCHEME_NOTIFY_OFF);
    this.running = false;
    this.beforeStop(options);
    this.terminal.showCursor();
    this.terminal.stop();
    this.afterStop(options);
  }
  private frame(): void {
    this.renderWanted = false;
    this.lastRenderAt = performance.now();
    this.draw();
  }
  renderNow(force = false): void {
    if (force) this.forget();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.frame();
  }
  /** 请求重画。同一拍里的多次请求合成一次,两帧之间至少隔 16 毫秒。 */
  requestRender(force = false): void {
    if (force) {
      this.forget();
      this.soon();
      return;
    }
    if (this.renderWanted) return;
    this.renderWanted = true;
    process.nextTick(() => {
      if (this.stopped || this.timer || !this.renderWanted) return;
      const wait = Math.max(0, MIN_FRAME_MS - (performance.now() - this.lastRenderAt));
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (!this.stopped && this.renderWanted) this.frame();
      }, wait);
    });
  }
  /** 按键之后不等帧间隔,下一拍就画。 */
  private soon(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.renderWanted = true;
    if (this.immediate) return;
    this.immediate = true;
    process.nextTick(() => {
      this.immediate = false;
      if (this.stopped || !this.renderWanted) return;
      clearTimeout(this.timer);
      this.timer = undefined;
      this.frame();
    });
  }

  // ---------- 输入 ----------

  addInputListener(listener: InputListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  removeInputListener(listener: InputListener): void {
    this.listeners.delete(listener);
  }

  onTerminalLook(listener: TerminalLookListener): () => void {
    this.lookListeners.add(listener);
    return () => {
      this.lookListeners.delete(listener);
    };
  }
  setColorSchemeNotifications(enabled: boolean): void {
    if (this.schemeNotifications === enabled) return;
    this.schemeNotifications = enabled;
    if (this.running) this.terminal.write(enabled ? SCHEME_NOTIFY_ON : SCHEME_NOTIFY_OFF);
  }

  private receive(input: string): void {
    // 终端的外观报告不是按键:在输入监听与焦点组件之前拿走。
    const scheme = parseColorSchemeReport(input);
    const background = scheme ? undefined : parseOsc11BackgroundColor(input);
    if (scheme || background) {
      const report: TerminalLookReport = scheme
        ? { scheme }
        : { background: background as { r: number; g: number; b: number } };
      for (const listener of this.lookListeners) listener(report);
      return;
    }
    let data = input;
    for (const listener of this.listeners) {
      const result = listener(data);
      if (result?.consume) return;
      if (result?.data !== undefined) data = result.data;
    }
    if (!data) return;
    const size = CELL_SIZE_REPLY.exec(data);
    if (size) {
      const heightPx = Number(size[1]);
      const widthPx = Number(size[2]);
      if (heightPx > 0 && widthPx > 0) {
        setCellSize({ widthPx, heightPx });
        this.invalidate();
        this.requestRender();
      }
      return;
    }
    // 有焦点的叠层变得不可见(终端缩小了):焦点交给最上面可见的叠层,没有就还给它之前的。
    const hiddenFocus = this.overlayOf(this.focusedComponent);
    if (hiddenFocus && !this.visible(hiddenFocus)) {
      const top = this.topmost();
      if (top) this.setFocus(top.component);
      else this.focusOn(hiddenFocus.preFocus, false);
    }
    if (!this.overlayOf(this.focusedComponent)) {
      const state = this.currentRestore();
      if (state.status === "eligible") this.setFocus(state.overlay.component);
      else if (state.status === "blocked" && state.blockedBy !== this.focusedComponent)
        this.setFocus(this.resume(state));
    }
    const target = this.focusedComponent;
    if (!target?.handleInput) return;
    if (isKeyRelease(data) && !target.wantsKeyRelease) return;
    target.handleInput(data);
    this.soon();
  }

  /** 找出光标记号所在的行列并把记号从行里去掉。从下往上找,只看最后 height 行。 */
  protected takeCursor(lines: string[], height: number): { row: number; col: number } | undefined {
    for (let row = lines.length - 1; row >= Math.max(0, lines.length - height); row--) {
      const line = lines[row] as string;
      const at = line.indexOf(CURSOR_MARKER);
      if (at === -1) continue;
      lines[row] = line.slice(0, at) + line.slice(at + CURSOR_MARKER.length);
      return { row, col: visibleWidth(line.slice(0, at)) };
    }
    return undefined;
  }
}
