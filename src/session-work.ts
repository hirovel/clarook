import type { Agent, DeliverAs } from "./agent.js";
import type { BranchSummaryDirection, SuppliedBranchSummary } from "./branch-summary.js";
import { cancellable } from "./cancellable.js";
import { type CompactionPayload, validateCompactionPayload } from "./compaction.js";
import { history } from "./history.js";
import { fitUserMessage } from "./image-process.js";
import { checkedImages, type ImageInput } from "./images.js";
import { jsonSnapshot } from "./json-snapshot.js";
import type { EventLog } from "./log.js";
import type { BeforeCompaction, TurnOutcome } from "./loop.js";
import { errorMessage } from "./providers/errors.js";

export type InputErrorPolicy = "stop" | "continue";
export type InputEvent = Readonly<{
  text: string;
  images: readonly Readonly<ImageInput>[];
  source: "interactive" | "once" | "rpc";
  mode: "idle" | DeliverAs;
}>;
export type InputResult =
  | { action: "continue" }
  | { action: "transform"; text: string; images?: readonly ImageInput[] }
  | { action: "handled" };
export type InputHandler = (
  input: InputEvent,
  context: Readonly<{ signal: AbortSignal }>,
) => InputResult | undefined | Promise<InputResult | undefined>;
export type LoadedInputHandler = { source: string; handler: InputHandler };
export type InputAdmission =
  | { status: "handled" }
  | { status: "cancelled" }
  | { status: "accepted"; completion: Promise<TurnOutcome>; queued: false; paused: false }
  | { status: "accepted"; id: string; queued: true; paused: boolean };

export type LifecycleErrorPolicy = "stop" | "continue";
type SessionLocation = Readonly<{ file: string; cwd: string }>;
type NavigationEvent = Readonly<{
  action: "select" | "summarize";
  current: Partial<SessionLocation>;
  target: Readonly<{ position: number }>;
}>;
export type BeforeOperationEvent =
  | NavigationEvent
  | Readonly<{
      action: "resume";
      current: Partial<SessionLocation>;
      target: Readonly<{
        file: string;
        source: "current" | "defaults" | "history";
        directory?: string;
      }>;
    }>
  | (Readonly<{ current: SessionLocation }> &
      (
        | Readonly<{
            action: "new";
            target: Readonly<{ source: "current" | "defaults" | "history" }>;
          }>
        | Readonly<{ action: "reload"; target: Readonly<{ source: "current" }> }>
        | Readonly<{
            action: "directory";
            target: Readonly<{ directory: string; source: "current" | "defaults" | "history" }>;
          }>
        | Readonly<{
            action: "copy";
            target: Readonly<{ kind: "tree" } | { kind: "route"; position?: number }>;
          }>
        | Readonly<{
            action: "compact";
            target: Readonly<{ instructions: string }>;
            preparation?: Parameters<BeforeCompaction>[0];
          }>
      ));
export type OperationReplacement =
  | { kind: "compaction"; value: CompactionPayload; source: string }
  | { kind: "summary"; value: SuppliedBranchSummary; source: string }
  | { kind: "direction"; value: BranchSummaryDirection; source: string };
export type BeforeOperationResult =
  | { action: "continue" | "veto" }
  | { action: "replace"; compaction: CompactionPayload }
  | { action: "replace"; summary: SuppliedBranchSummary }
  /** 仅 summarize:摘要仍由模型生成,只调整指令或给摘要位置起名。 */
  | ({ action: "direct" } & BranchSummaryDirection);
export type BeforeOperationHandler = (
  event: BeforeOperationEvent,
  context: Readonly<{ signal: AbortSignal }>,
) => BeforeOperationResult | undefined | Promise<BeforeOperationResult | undefined>;
export type LoadedBeforeOperationHandler = { source: string; handler: BeforeOperationHandler };
type OperationStopped = { status: "vetoed"; source: string } | { status: "cancelled" };
export type OperationAdmission<T> = { status: "accepted"; value: T } | OperationStopped;
export type NavigationResult = { status: "accepted" } | OperationStopped;

type Preparation = {
  kind: "input" | "operation" | "resources";
  controller: AbortController;
  completion: Promise<unknown>;
};
type PreparationScope = { signal: AbortSignal; valid(): boolean; release(): void; cancel(): void };

function operationSnapshot<E extends BeforeOperationEvent>(event: E): E {
  if (event.action !== "compact" || !event.preparation) return jsonSnapshot(event).value;
  // 事实数组已是不可变快照;函数槽和signal按本次活动引用,不走JSON复制。
  return Object.freeze({
    ...jsonSnapshot({ ...event, preparation: undefined }).value,
    preparation: Object.freeze({ ...event.preparation }),
  }) as E;
}

/** 手动入口和循环内自动压缩共用同一有序检查;候选不成为第二份会话状态。 */
export async function beforeOperation(
  handlers: readonly LoadedBeforeOperationHandler[],
  event: BeforeOperationEvent,
  options: {
    signal: AbortSignal;
    policy: LifecycleErrorPolicy;
    report?: (message: string) => void;
  },
): Promise<{ veto?: string; replacement?: OperationReplacement }> {
  event = operationSnapshot(event);
  let replacement: OperationReplacement | undefined;
  for (const loaded of handlers) {
    options.signal.throwIfAborted();
    try {
      const result = await cancellable(
        () => loaded.handler(event, Object.freeze({ signal: options.signal })),
        options.signal,
      );
      options.signal.throwIfAborted();
      if (result === undefined || result?.action === "continue") continue;
      if (result?.action === "veto") return { veto: loaded.source };
      if (result?.action === "direct") {
        if (event.action !== "summarize")
          throw new Error(`Summary directions are not available for ${event.action}`);
        const { action: _action, ...value } = jsonSnapshot(result).value;
        if (
          (value.instructions !== undefined && typeof value.instructions !== "string") ||
          (value.label !== undefined && typeof value.label !== "string")
        )
          throw new Error("Summary instructions and label must be text");
        replacement = { kind: "direction", value, source: loaded.source };
        continue;
      }
      if (result?.action !== "replace")
        throw new Error("Before-operation handler must return continue, veto, replace or direct");
      if (event.action === "compact" && "compaction" in result) {
        const value = jsonSnapshot(result.compaction).value;
        if (!event.preparation)
          throw new Error("Replacement compaction requires its input history");
        validateCompactionPayload(event.preparation.events, value);
        replacement = { kind: "compaction", value, source: loaded.source };
      } else if (event.action === "summarize" && "summary" in result) {
        const value = jsonSnapshot(result.summary).value;
        if (!value || typeof value.text !== "string" || !value.text.trim())
          throw new Error("Replacement branch summary must contain text");
        replacement = { kind: "summary", value, source: loaded.source };
      } else throw new Error(`Replacement is not available for ${event.action}`);
    } catch (error) {
      options.signal.throwIfAborted();
      const message = `Before-operation handler ${loaded.source} failed: ${errorMessage(error)}`;
      if (options.policy === "stop") throw new Error(message, { cause: error });
      options.report?.(message);
    }
  }
  return replacement ? { replacement } : {};
}

/** 会话前置共用唯一预约;交接后的资源和模型调度仍归原宿主与Agent。 */
export class SessionWork {
  private current: Preparation | undefined;
  inputErrorPolicy: InputErrorPolicy;
  lifecycleErrorPolicy: LifecycleErrorPolicy;

  constructor(
    private options: {
      agent: Agent;
      inputHandlers?: readonly LoadedInputHandler[];
      beforeOperationHandlers?: readonly LoadedBeforeOperationHandler[];
      lifecycleErrorPolicy?: LifecycleErrorPolicy;
      inputErrorPolicy?: InputErrorPolicy;
      active?: () => boolean;
      report?: (message: string) => void;
      changed?: () => void;
      onOperation?: (event: BeforeOperationEvent) => void | Promise<void>;
    },
  ) {
    this.inputErrorPolicy = options.inputErrorPolicy ?? "stop";
    this.lifecycleErrorPolicy = options.lifecycleErrorPolicy ?? "continue";
  }

  get preparing(): boolean {
    return this.current !== undefined;
  }

  get preparingOperation(): boolean {
    return this.current?.kind === "operation" || this.preparingResources;
  }

  get preparingResources(): boolean {
    return this.current?.kind === "resources";
  }

  get busy(): boolean {
    return this.preparing || this.options.agent.running;
  }

  cancelPreparation(): void {
    const current = this.current;
    if (!current) return;
    // 先失效再通知取消,同步重入不能交付旧输入或清掉新的准备。
    this.current = undefined;
    current.controller.abort();
    this.options.changed?.();
  }

  interrupt(): void {
    this.cancelPreparation();
    this.options.agent.interrupt();
  }

  async waitForIdle(): Promise<void> {
    await this.current?.completion;
    await this.options.agent.waitForIdle();
  }

  /** 资源启动复用同一准备预约;取消不等待扩展返回。 */
  runStartup(perform: (signal: AbortSignal) => Promise<void>): Promise<void> {
    return this.prepare("resources", async ({ signal, valid }) => {
      try {
        await cancellable(() => perform(signal), signal);
      } catch (error) {
        if (valid()) throw error;
      }
    });
  }

  submit(
    text: string,
    options: {
      source: InputEvent["source"];
      deliverAs?: DeliverAs;
      queueOnly?: boolean;
      images?: readonly ImageInput[];
      /**
       * 还要读盘的图片,接在 images 后面。在准备阶段里读:后到的输入、中断与换会话按已有规则处理,
       * 不会越过这一条。没有要读的就返回 undefined,提交仍当场完成。
       */
      loadImages?: (signal: AbortSignal) => Promise<readonly ImageInput[]> | undefined;
      /** 只解释原始调用;变换正文不能再次选择命令或附件。 */
      prepare: (text: string, transformed: boolean) => string;
      inputId?: () => string | undefined;
      accepted?: (result: Exclude<InputAdmission, { status: "cancelled" }>) => void;
    },
  ): Promise<InputAdmission> {
    if (this.current)
      return Promise.reject(new Error("Input is already preparing; your draft is kept."));
    if (this.options.active?.() === false)
      return Promise.reject(new Error("Session is inactive; new input was not submitted."));
    const agent = this.options.agent;
    if (agent.localRunning)
      return Promise.reject(new Error("User shell is running; wait or press Esc first"));
    const origin = agent.activityReceipt;
    const wasStopping = origin?.signal.aborted === true;
    const paused =
      wasStopping || origin?.phase === "finalizing" || origin?.purpose === "branch-summary";
    const policy = this.inputErrorPolicy;
    const frozen = (list: readonly ImageInput[]) =>
      Object.freeze(list.map((image) => Object.freeze({ ...image })));
    let images = frozen(options.images ?? []);
    return this.prepare<InputAdmission>("input", async ({ signal, valid, release, cancel }) => {
      if (origin && !wasStopping) {
        origin.signal.addEventListener("abort", cancel, { once: true });
        void origin.completion.then((outcome) => {
          if (outcome !== "idle") cancel();
        }, cancel);
      }
      try {
        const loading = options.loadImages?.(signal);
        if (loading) images = frozen([...images, ...(await loading)]);
        if (!valid()) return { status: "cancelled" };
        let transformed = false;
        for (const loaded of this.options.inputHandlers ?? []) {
          if (!valid()) return { status: "cancelled" };
          let result: InputResult | undefined;
          let replacement: readonly Readonly<ImageInput>[] | undefined;
          try {
            result = await cancellable(() => {
              if (!valid()) throw new Error("Input preparation cancelled");
              return loaded.handler(
                Object.freeze({
                  text,
                  images,
                  source: options.source,
                  mode: origin ? (options.deliverAs ?? "steer") : "idle",
                }),
                Object.freeze({ signal }),
              );
            }, signal);
            if (result?.action === "transform" && typeof result.text !== "string")
              throw new Error("Input transform must return text");
            replacement =
              result?.action === "transform" && result.images !== undefined
                ? frozen(checkedImages(result.images))
                : undefined;
            if (result && !["continue", "transform", "handled"].includes(result.action))
              throw new Error("Input handler must return continue, transform or handled");
          } catch (error) {
            if (!valid()) return { status: "cancelled" };
            const message = `Input handler ${loaded.source} failed: ${errorMessage(error)}`;
            if (policy === "stop") throw new Error(message, { cause: error });
            this.options.report?.(message);
            continue;
          }
          if (!valid()) return { status: "cancelled" };
          if (result?.action === "handled") {
            const handled = { status: "handled" } as const;
            release();
            options.accepted?.(handled);
            return handled;
          }
          if (result?.action === "transform") {
            text = result.text;
            // 给出 images 即整体替换;后续处理器与最终消息都只看到替换后的图片。
            if (replacement) images = replacement;
            transformed = true;
          }
        }
        if (!valid()) return { status: "cancelled" };
        if (agent.localRunning) throw new Error("User shell is running; wait or press Esc first");
        if (agent.storagePaused) throw new Error("Recording buffer full; your draft is kept.");
        let prepared = options.prepare(text, transformed);
        // 输入处理器之后统一调到上限内(照 pi);说明与去掉的原因接在正文后,模型与用户都看得到。
        const fitting = fitUserMessage(prepared, images, signal);
        if (fitting) ({ text: prepared, images } = await fitting);
        if (!valid()) return { status: "cancelled" };
        const queued = options.queueOnly || agent.running || paused;
        const inputId = options.inputId?.();
        const delivery = {
          ...(options.deliverAs && { deliverAs: options.deliverAs }),
          ...(images.length && { images: images.map((image) => ({ ...image })) }),
          ...(inputId && { inputId }),
          ...(paused && { paused: true }),
        };
        const accepted = queued
          ? ({
              status: "accepted",
              ...agent.enqueue(prepared, {
                ...delivery,
                ...(options.queueOnly && { waitForPrompt: true }),
              }),
              queued: true,
            } as const)
          : ({
              status: "accepted",
              ...(await agent.startPrompt(prepared, {
                ...(delivery.images && { images: delivery.images }),
                ...(inputId && { inputId }),
              })),
              queued: false,
              paused: false,
            } as const);
        release();
        options.accepted?.(accepted);
        return accepted;
      } finally {
        origin?.signal.removeEventListener("abort", cancel);
      }
    });
  }

  /** 导航取得裁决后才修改路线；摘要回执直到实际操作收尾才交付给调用方。 */
  async navigate(
    action: NavigationEvent["action"],
    position: number,
    log: EventLog,
    current: NavigationEvent["current"],
    validateHost?: () => void,
    /** 调用方给的摘要指令与标签;操作链里的 direct 结果逐项覆盖它。 */
    direction?: BranchSummaryDirection,
  ): Promise<NavigationResult> {
    const { agent } = this.options;
    if (direction) {
      if (action !== "summarize")
        throw new Error("Summary instructions and label require summarize: true");
      if (
        (direction.instructions !== undefined && typeof direction.instructions !== "string") ||
        (direction.label !== undefined && typeof direction.label !== "string")
      )
        throw new Error("Summary instructions and label must be text");
    }
    const events = log.events;
    const route = history(events);
    if (action === "select") agent.assertHistoryTarget(position);
    else route.assertPosition(position);
    const validate = () => {
      validateHost?.();
      if (log.events !== events && history(log.events).position !== route.position)
        throw new Error("The source route changed; no navigation was applied.");
    };
    // 最近可见消息之后仍可能有工具选择等事实，只有实际叶子相同才没有切换。
    if (position === route.head && !this.busy && this.options.active?.() !== false) {
      validate();
      return { status: "accepted" };
    }
    const checked = await this.runOperation(
      { action, current, target: { position } },
      {
        validate,
        accept: (_event, replacement) => {
          if (action === "select") return agent.selectHistory(position);
          return agent.summarizeHistory(
            position,
            validateHost,
            replacement?.kind === "summary"
              ? { events, summary: replacement.value, source: replacement.source }
              : undefined,
            replacement?.kind === "direction" ? { ...direction, ...replacement.value } : direction,
          );
        },
      },
    );
    if (checked.status !== "accepted") return checked;
    return (await checked.value) === "aborted" ? { status: "cancelled" } : { status: "accepted" };
  }

  runOperation<E extends BeforeOperationEvent, T>(
    event: E,
    options: { validate(event: E): void; accept(event: E, replacement?: OperationReplacement): T },
  ): Promise<OperationAdmission<T>> {
    if (this.options.agent.running)
      return Promise.reject(new Error("Work is running; wait or press Esc first."));
    const policy = this.lifecycleErrorPolicy;
    return this.prepare<OperationAdmission<T>>("operation", async ({ signal, valid, release }) => {
      const snapshot = operationSnapshot(event);
      if (!valid()) return { status: "cancelled" };
      options.validate(snapshot);
      let checked: Awaited<ReturnType<typeof beforeOperation>>;
      try {
        checked = await beforeOperation(this.options.beforeOperationHandlers ?? [], snapshot, {
          signal,
          policy,
          ...(this.options.report && { report: this.options.report }),
        });
      } catch (error) {
        if (!valid()) return { status: "cancelled" };
        throw error;
      }
      if (!valid()) return { status: "cancelled" };
      if (checked.veto !== undefined) return { status: "vetoed", source: checked.veto };
      if (this.options.agent.running) throw new Error("Work started during the operation check.");
      options.validate(snapshot);
      // accept先同步取得switching或登记Agent;Promise只作value交出,不跨实际工作持预约。
      const value = options.accept(snapshot, checked.replacement);
      release();
      // 不把已完成动作的通知失败变成动作失败;异步动作只在成功结算后通知。
      void Promise.resolve(value).then(
        async (outcome) => {
          if (outcome === "aborted") return;
          // 会话替换由宿主在目标真正激活后通知,准备取消的fulfilled不等于已切换。
          if (["new", "resume", "directory", "reload"].includes(snapshot.action)) return;
          try {
            await this.options.onOperation?.(snapshot);
          } catch (error) {
            this.options.report?.(`Operation notification failed: ${errorMessage(error)}`);
          }
        },
        () => {},
      );
      return { status: "accepted", value };
    });
  }

  private prepare<T>(
    kind: Preparation["kind"],
    perform: (scope: PreparationScope) => Promise<T>,
  ): Promise<T> {
    if (this.current)
      return Promise.reject(new Error("Work is already preparing; your draft is kept."));
    if (this.options.active?.() === false)
      return Promise.reject(new Error("Session is inactive; no new work was accepted."));
    const controller = new AbortController();
    let resolve!: (result: T) => void;
    let reject!: (error: unknown) => void;
    const completion = new Promise<T>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const current: Preparation = { kind, controller, completion };
    this.current = current;
    const release = () => {
      if (this.current !== current) return;
      this.current = undefined;
      this.options.changed?.();
    };
    void perform({
      signal: controller.signal,
      valid: () =>
        this.current === current && !controller.signal.aborted && this.options.active?.() !== false,
      release,
      cancel: () => {
        if (this.current === current) this.cancelPreparation();
      },
    }).then(
      (result) => {
        release();
        resolve(result);
      },
      (error) => {
        release();
        reject(error);
      },
    );
    this.options.changed?.();
    return completion;
  }
}

export { cancellable };
