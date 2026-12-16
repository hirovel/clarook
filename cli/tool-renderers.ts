// 行内组件只读会话事实;状态复用、失败回退与释放集中在同一行。
import type { AgentEvent, ToolCall } from "../src/events.js";
import { history } from "../src/history.js";
import { GuardedComponent, isExtensionComponent } from "./extension-component.js";
import type { ExtensionComponent, ExtensionView } from "./extension-ui-types.js";
import { c } from "./theme.js";
import { plainDisplayText } from "./tui-format.js";

type FinalResult = Extract<AgentEvent, { type: "tool/result" }>;
type Execution = Extract<AgentEvent, { type: "tool/executed" }>;

export type ToolRenderInput =
  | { readonly phase: "call"; readonly call: Readonly<ToolCall> }
  | {
      readonly phase: "result";
      readonly call?: Readonly<ToolCall>;
      readonly finalResult: Readonly<FinalResult>;
      readonly execution?: Readonly<Execution>;
    };

export type ToolRenderContext = ExtensionView & {
  readonly state: Record<string, unknown>;
  readonly lastComponent: ExtensionComponent | undefined;
  readonly cwd: string;
  invalidate(): void;
  /** 正文可用的终端列数,已扣除宿主缩进。 */
  readonly width: number;
  readonly expanded: boolean;
  readonly style: (role: "body" | "muted" | "accent" | "error", text: string) => string;
};

/** 同步只读正文;undefined使用默认显示,空Component明确省略正文。 */
export type ToolRenderer = (
  input: ToolRenderInput,
  view: ToolRenderContext,
) => ExtensionComponent | undefined;
export type ToolRenderers = Readonly<Record<string, ToolRenderer>>;

const tones = { body: c.text, muted: c.subtle, accent: c.notice, error: c.danger };
const style: ToolRenderContext["style"] = (role, text) => tones[role](plainDisplayText(text));

/** 新事实直接按引用找;只有旧记录缺引用时才沿原路线查调用。 */
export function toolResultInput(
  events: readonly AgentEvent[],
  index: number,
): Extract<ToolRenderInput, { phase: "result" }> {
  const result = events[index] as FinalResult;
  const execution = result.executionEvent === undefined ? undefined : events[result.executionEvent];
  const candidate =
    execution?.type === "tool/executed" &&
    (result.executionEvent as number) < index &&
    execution.name === result.name &&
    execution.callId === result.callId
      ? execution
      : undefined;
  const owner =
    result.callEvent ?? candidate?.callEvent ?? history(events, index + 1).callOwner(index);
  const source = owner === undefined || owner >= index ? undefined : events[owner];
  const call =
    source?.type === "assistant/message"
      ? source.toolCalls.find((call) => call.id === result.callId && call.name === result.name)
      : source?.type === "tool/call" &&
          source.call.id === result.callId &&
          source.call.name === result.name
        ? source.call
        : undefined;
  return Object.freeze({
    phase: "result",
    finalResult: result,
    ...(call && { call }),
    ...(candidate && call && candidate.callEvent === owner && { execution: candidate }),
  });
}

/** 同一真实调用的两槽共享state,不以可重用callId跨事件配对。 */
export class ToolRenderRow {
  readonly state: Record<string, unknown> = Object.create(null);
  private readonly slots = new Map<"call" | "result", GuardedComponent>();
  private alive = true;
  constructor(
    private readonly view: ExtensionView,
    private readonly cwd: string,
  ) {}
  render(
    renderer: ToolRenderer,
    input: ToolRenderInput,
    width: number,
    expanded: boolean,
    invalidate: () => void,
  ): { lines?: readonly string[]; failed?: true } {
    if (!this.alive) return {};
    const slot = input.phase;
    let failed = false;
    const old = this.slots.get(slot);
    let owner: GuardedComponent | undefined;
    const release = () => {
      this.slots.delete(slot);
      if (old && ![...this.slots.values()].includes(old)) old.dispose();
    };
    try {
      const value: unknown = renderer(input, {
        ...this.view,
        width,
        expanded,
        style,
        state: this.state,
        cwd: this.cwd,
        lastComponent: old?.component,
        invalidate: () => {
          if (this.alive && owner && this.slots.get(slot) === owner) invalidate();
        },
      });
      if (value === undefined) {
        release();
        return {};
      }
      if (!isExtensionComponent(value)) {
        if (value && typeof value === "object" && "then" in value)
          void Promise.resolve(value).catch(() => {});
        throw new Error("Tool renderer must return a Component or undefined");
      }
      let component = old;
      if (value !== old?.component) {
        release();
        component =
          [...this.slots.values()].find((candidate) => candidate.component === value) ??
          new GuardedComponent(value, () => {
            failed = true;
          });
        this.slots.set(slot, component);
      }
      owner = component;
      component?.invalidate();
      const lines = component?.render(width);
      return failed || component?.failed ? { failed: true } : lines ? { lines } : {};
    } catch {
      release();
      return { failed: true };
    }
  }
  dispose(): void {
    if (!this.alive) return;
    this.alive = false;
    for (const component of new Set(this.slots.values())) component.dispose();
    this.slots.clear();
  }
}

export const TOOL_DISPLAY_FALLBACK = "Custom display failed; showing recorded content.";

/**
 * 导出用:把自定义显示渲染成终端行。成功结果按结果事件下标,调用按"发起事件下标:调用 id"。
 * 失败或没有渲染器的不出现在返回值里。
 */
export function renderToolViews(
  events: readonly AgentEvent[],
  renderers: ToolRenderers,
  view: ExtensionView,
  cwd: string,
): { results: Record<number, string[]>; calls: Record<string, string[]> } {
  const width = 100;
  const maxLines = 400;
  const results: Record<number, string[]> = {};
  const calls: Record<string, string[]> = {};
  // 组件按列宽补的行尾空白对导出没有意义。
  const kept = (lines: readonly string[] | undefined) =>
    lines?.length ? lines.slice(0, maxLines).map((line) => line.replace(/ +$/, "")) : undefined;
  const rows = new Map<string, ToolRenderRow>();
  // 同一次调用的两阶段共享一行的 state,与界面里相同。
  const rowFor = (key: string) => {
    let row = rows.get(key);
    if (!row) {
      row = new ToolRenderRow(view, cwd);
      rows.set(key, row);
    }
    return row;
  };
  try {
    for (const [index, event] of events.entries()) {
      if (event.type === "assistant/message") {
        for (const call of event.toolCalls) {
          const renderer = renderers[call.name];
          if (!renderer) continue;
          const key = `${index}:${call.id}`;
          const lines = kept(
            rowFor(key).render(
              renderer,
              Object.freeze({ phase: "call", call }),
              width,
              true,
              () => {},
            ).lines,
          );
          if (lines) calls[key] = lines;
        }
        continue;
      }
      if (event.type !== "tool/result" || event.isError || event.outcome === "unknown") continue;
      const renderer = renderers[event.name];
      if (!renderer) continue;
      try {
        const row = rowFor(`${event.callEvent ?? `orphan-${index}`}:${event.callId}`);
        const lines = kept(
          row.render(renderer, toolResultInput(events, index), width, true, () => {}).lines,
        );
        if (lines) results[index] = lines;
      } catch {
        // 旧记录缺引用时找不到调用;这一条按原始内容显示。
      }
    }
  } finally {
    for (const row of rows.values()) row.dispose();
  }
  return { results, calls };
}
