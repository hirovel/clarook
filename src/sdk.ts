import { resolve } from "node:path";
import { type DefaultSessionInfo, prepareDefaultSession } from "../cli/sdk-default.js";
import type { Agent, AgentOptions } from "./agent.js";
import { cancellable } from "./cancellable.js";
import { type HistoryPosition, history, setHistoryLabel } from "./history.js";
import { EventLog } from "./log.js";
import { errorMessage } from "./providers/errors.js";
import type { SdkExtensionOptions, SdkResources } from "./resource-types.js";
import { prepareSdkBinding, type SdkBinding } from "./sdk-binding.js";
import { SessionLogOwner } from "./session-log-owner.js";
import type {
  LifecycleErrorPolicy,
  LoadedBeforeOperationHandler,
  NavigationResult,
} from "./session-work.js";
import type { Tool } from "./tools.js";

export {
  type BuiltinToolOptions,
  createBuiltinTools,
  type DefaultSessionInfo,
} from "../cli/sdk-default.js";
export type { AgentEvent } from "./events.js";
export type { HistoryPosition } from "./history.js";
export { EventLog } from "./log.js";
export type { Provider } from "./provider.js";
export type { SdkExtensionOptions, SdkResources } from "./resource-types.js";
export type {
  BeforeOperationHandler,
  LoadedBeforeOperationHandler,
  NavigationResult,
} from "./session-work.js";
export { TaskSessions } from "./subagent.js";
export { defineTool, type Tool } from "./tools.js";

export type DefaultSessionHostOptions = Partial<
  Omit<SessionHostOptions, "log" | "provider" | "tools" | "onContinuationError">
> & {
  /** 工作目录:工具路径、项目指令与会话目录都按它;缺省 process.cwd()。 */
  cwd?: string;
  /** 配置里的 provider/model;缺省为配置的默认模型。 */
  model?: string;
  /** 缺省在会话目录新建一份文件;传 new EventLog() 只留在内存。 */
  log?: EventLog;
  /** 项目资源:true 载入,false 跳过;缺省与不带 --trust 的 `clarook once` 相同。 */
  trust?: boolean;
  /** 整张替换内置工具表。 */
  tools?: readonly Tool[];
  /** 缺省把后继活动的失败报给 report(没有就 stderr)。 */
  onContinuationError?: (error: unknown) => void;
};

/** 按用户配置、凭据与内置工具开一个宿主;返回宿主与这次选了什么。显式注入走 createSessionHost。 */
export async function createDefaultSessionHost(
  options: DefaultSessionHostOptions = {},
): Promise<DefaultSessionInfo & { host: SessionHost }> {
  const { cwd, model, log, trust, tools, compaction, effort, ...rest } = options;
  const prepared = await prepareDefaultSession({
    ...(cwd !== undefined && { cwd }),
    ...(model !== undefined && { model }),
    ...(log && { log }),
    ...(trust !== undefined && { trust }),
    ...(tools && { tools }),
    ...(compaction && { compaction }),
    ...(effort && { effort }),
  });
  const report = rest.report ?? ((message: string) => console.error(message));
  try {
    const host = await createSessionHost({
      ...rest,
      log: prepared.log,
      provider: prepared.provider,
      tools: prepared.tools,
      ...(prepared.compaction && { compaction: prepared.compaction }),
      ...(prepared.effort && { effort: prepared.effort }),
      onContinuationError:
        rest.onContinuationError ??
        ((error) => report(`Continuation failed: ${errorMessage(error)}`)),
    });
    return { ...prepared.info, host };
  } catch (error) {
    // 创建失败:自己开的日志自己放掉;调用方传入的仍归调用方。
    if (prepared.ownsLog) prepared.log.recording?.dispose();
    throw error;
  }
}

export type SessionHostOptions = Pick<
  AgentOptions,
  | "log"
  | "provider"
  | "onContinuationError"
  | "slots"
  | "effort"
  | "compaction"
  | "tasks"
  | "onRun"
  | "onStream"
  | "beforeCompaction"
  | "onCompaction"
> & {
  tools: readonly Tool[];
  extensions?: SdkExtensionOptions;
  beforeOperationHandlers?: readonly LoadedBeforeOperationHandler[];
  lifecycleErrorPolicy?: LifecycleErrorPolicy;
  report?: (message: string) => void;
};

export interface SessionHost
  extends Pick<
      Agent,
      | "prompt"
      | "enqueue"
      | "continuePending"
      | "interrupt"
      | "running"
      | "waitForIdle"
      | "previewHistory"
    >,
    Pick<EventLog, "events" | "subscribe"> {
  readonly resources: SdkResources;
  compact(instructions?: string): ReturnType<Agent["compact"]>;
  historyPositions(): HistoryPosition[];
  setHistoryLabel(position: number, label: string): void;
  selectHistory(position: number): Promise<NavigationResult>;
  summarizeHistory(position: number): Promise<NavigationResult>;
  switchSession(
    file: string,
    prepare: (
      log: EventLog,
      signal: AbortSignal,
    ) => Omit<SessionHostOptions, "log"> | Promise<Omit<SessionHostOptions, "log">>,
  ): Promise<NavigationResult>;
  close(): Promise<void>;
}

/** 宿主持有当前运行资源和仍有未交付工作的旧会话；日志保存失败可单独重试。 */
export async function createSessionHost(options: SessionHostOptions): Promise<SessionHost> {
  const owner = new SessionLogOwner();
  let current: SdkBinding;
  let switching: { controller: AbortController; done: Promise<NavigationResult> } | undefined;
  let shutdown: Promise<unknown[]> | undefined;
  let attempt: Promise<void> | undefined;
  const retained = new Map<SdkBinding, (() => void) | undefined>();
  const retiring = new Map<EventLog, Promise<void>>();
  type Listener = Parameters<EventLog["subscribe"]>[0];
  const listeners = new Map<Listener, () => void>();
  const emptyResources: SdkResources = { skills: [], templates: [] };
  const bind = async (next: SessionHostOptions, signal?: AbortSignal) => {
    let binding: SdkBinding | undefined;
    binding = await prepareSdkBinding(
      next,
      () => !!binding && current === binding && !shutdown,
      () => !!switching,
      signal,
    );
    return binding;
  };

  current = await bind(options);
  owner.adopt(current.log);

  const requireOpen = () => {
    if (shutdown) throw new Error("Session host is closing or closed.");
  };
  const requireInputReady = () => {
    requireOpen();
    if (
      switching ||
      current.work.preparing ||
      current.agent.activityReceipt?.purpose === "branch-summary"
    )
      throw new Error("Session navigation is in progress; wait for it to finish.");
  };

  const reportFailure = (binding: SdkBinding, message: string) => {
    try {
      binding.report(message);
    } catch {
      console.error(message);
    }
  };
  const needsBinding = ({ agent, tasks }: SdkBinding) =>
    agent.queued > 0 || tasks?.busy || tasks?.pendingReports;
  const retire = (binding: SdkBinding): Promise<void> => {
    if (needsBinding(binding)) {
      // 非当前会话不自动投递。回到该会话或释放时，撤掉这次任务树订阅。
      retained.set(
        binding,
        binding.tasks?.subscribe(() => {
          if (!shutdown && retained.has(binding) && !needsBinding(binding)) void retire(binding);
        }),
      );
      return Promise.resolve();
    }
    retained.get(binding)?.();
    retained.delete(binding);
    const disposal = Promise.resolve()
      .then(async () => {
        try {
          await binding.project?.dispose("switch");
        } finally {
          for (const log of binding.tasks?.logs() ?? [binding.log]) {
            owner.adopt(log);
            owner.release(log);
          }
        }
      })
      .catch((error) =>
        reportFailure(binding, `Previous session cleanup failed: ${errorMessage(error)}`),
      )
      .finally(() => retiring.delete(binding.log));
    retiring.set(binding.log, disposal);
    return disposal;
  };
  const navigate = (action: "select" | "summarize", position: number) => {
    requireInputReady();
    const binding = current;
    return binding.work.navigate(action, position, binding.log, binding.location(), requireOpen);
  };
  const switchSession: SessionHost["switchSession"] = async (file, prepare) => {
    requireOpen();
    if (switching) throw new Error("A session switch is already in progress.");
    if (!file.trim()) throw new Error("A session file is required.");
    const path = resolve(file);
    const source = current;
    if (source.log.path && resolve(source.log.path) === path) return { status: "accepted" };
    if (source.work.busy)
      throw new Error("Work is running; wait or interrupt before switching sessions.");
    const position = history(source.log.events).position;
    const validate = () => {
      requireOpen();
      if (current !== source || history(source.log.events).position !== position)
        throw new Error("The source session changed; no session switch was applied.");
    };
    const controller = new AbortController();
    const { signal } = controller;
    const event = {
      action: "resume",
      current: source.location(),
      target: { file: path, source: "history" },
    } as const;

    const replace = async (): Promise<NavigationResult> => {
      const releasing = [...retiring].find(([log]) => log.path && resolve(log.path) === path);
      if (releasing) await cancellable(() => releasing[1], signal);
      signal.throwIfAborted();
      let next = [...retained.keys()].find(
        (binding) => binding.log.path && resolve(binding.log.path) === path,
      );
      if (!next) {
        const log = owner.findRetired(path) ?? EventLog.load(path, { attach: true });
        owner.adopt(log);
        try {
          const capabilities = await cancellable(() => prepare(log, signal), signal);
          signal.throwIfAborted();
          next = await bind({ ...capabilities, log }, signal);
          try {
            signal.throwIfAborted();
            validate();
          } catch (error) {
            await next.project?.dispose();
            throw error;
          }
        } catch (error) {
          owner.release(log);
          throw error;
        }
      } else {
        validate();
      }
      // 此段不跨 await：订阅者、后续输入与当前资源在同一提交处改用目标日志。
      retained.get(next)?.();
      retained.delete(next);
      source.agent.pauseBackground();
      current = next;
      for (const [listener, off] of listeners) {
        off();
        listeners.set(listener, next.log.subscribe(listener));
      }
      await retire(source);
      const target = next;
      if (target.project) {
        try {
          await cancellable(
            () => target.project?.notify({ type: "operation_end", operation: event }, signal),
            signal,
          );
        } catch (error) {
          if (!signal.aborted)
            reportFailure(target, `Operation notification failed: ${errorMessage(error)}`);
        }
      }
      return { status: "accepted" };
    };
    const done = Promise.resolve()
      .then(async (): Promise<NavigationResult> => {
        if (shutdown || signal.aborted) return { status: "cancelled" };
        try {
          const checked = await source.work.runOperation(event, {
            validate,
            accept: replace,
          });
          return checked.status === "accepted" ? await checked.value : checked;
        } catch (error) {
          if (current === source && (signal.aborted || shutdown)) return { status: "cancelled" };
          throw error;
        }
      })
      .finally(() => {
        switching = undefined;
        current.agent.backgroundChanged();
      });
    switching = { controller, done };
    return done;
  };
  const waitForIdle = async () => {
    await switching?.done;
    await current.waitForIdle();
  };
  const stop = async () => {
    const errors: unknown[] = [];
    const transition = switching;
    transition?.controller.abort();
    try {
      current.work.interrupt();
    } catch (error) {
      errors.push(error);
    }
    try {
      await transition?.done;
    } catch (error) {
      errors.push(error);
    }
    const bindings = [current, ...retained.keys()];
    for (const off of retained.values()) off?.();
    for (const binding of bindings) {
      try {
        binding.tasks?.stopAll();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const binding of bindings) {
      try {
        await binding.waitForIdle();
      } catch (error) {
        errors.push(error);
      }
      for (const log of binding.tasks?.logs() ?? [binding.log]) owner.adopt(log);
      try {
        await binding.project?.dispose();
      } catch (error) {
        errors.push(error);
      }
    }
    await Promise.all(retiring.values());
    retained.clear();
    for (const off of listeners.values()) off();
    listeners.clear();
    return errors;
  };
  return {
    get resources() {
      return current.project?.resources ?? emptyResources;
    },
    get events() {
      return current.log.events;
    },
    get running() {
      return !!switching || current.work.busy || current.tasks?.busy === true;
    },
    subscribe(listener) {
      requireOpen();
      const wrapped: Listener = (event, index) => listener(event, index);
      listeners.set(wrapped, current.log.subscribe(wrapped));
      return () => {
        listeners.get(wrapped)?.();
        listeners.delete(wrapped);
      };
    },
    async prompt(text, opts) {
      requireInputReady();
      return current.agent.prompt(text, opts);
    },
    enqueue(text, opts) {
      requireInputReady();
      return current.agent.enqueue(text, opts);
    },
    async continuePending() {
      requireInputReady();
      return current.agent.continuePending();
    },
    interrupt() {
      requireOpen();
      switching?.controller.abort();
      current.work.interrupt();
    },
    waitForIdle,
    async compact(instructions) {
      requireInputReady();
      return current.agent.compact(instructions);
    },
    historyPositions: () => history(current.log.events).positions(),
    previewHistory(position) {
      requireOpen();
      return current.agent.previewHistory(position);
    },
    setHistoryLabel(position, label) {
      requireInputReady();
      if (current.work.busy) throw new Error("Cannot edit a history label while running.");
      setHistoryLabel(current.log, position, label);
    },
    async selectHistory(position) {
      return navigate("select", position);
    },
    async summarizeHistory(position) {
      return navigate("summarize", position);
    },
    switchSession,
    close() {
      shutdown ??= Promise.resolve().then(stop);
      attempt ??= shutdown.then((errors) => {
        try {
          owner.close();
        } catch (error) {
          attempt = undefined;
          if (!errors.length) throw error;
          const failures = [...errors, error];
          throw new AggregateError(failures, failures.map(errorMessage).join("\n"));
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length) throw new AggregateError(errors, errors.map(errorMessage).join("\n"));
      });
      return attempt;
    },
  };
}
