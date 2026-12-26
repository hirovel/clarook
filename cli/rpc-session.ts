import { resolve } from "node:path";
import type { Agent, QueueMode } from "../src/agent.js";
import { formatCacheWarmingStatus } from "../src/cache-warming.js";
import { type Price, usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { forkPoint, history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import type { TurnOutcome } from "../src/loop.js";
import { composeContext, deriveMessages } from "../src/messages.js";
import { EFFORT_LEVELS, type EffortLevel, parseEffort } from "../src/provider.js";
import { sessionName, setSessionName } from "../src/session-name.js";
import type { Invocation } from "./command-catalogue.js";
import type { CycleEntry } from "./model-settings.js";
import { defaultSessionHtmlPath, headlessToolViews, writeSessionHtml } from "./session-export.js";
import type { ThemeColors } from "./theme.js";
import type { ToolRenderers } from "./tool-renderers.js";
import type { runShellCommand } from "./user-shell.js";

type Reply = object | undefined;
export type RpcCommands = Readonly<
  Record<string, (record: Record<string, unknown>) => Reply | Promise<Reply>>
>;
const QUEUE_MODES: readonly string[] = ["all", "one-at-a-time"];

/**
 * 当前会话的读取、命名与设置。读取全部取自既有投影，不保存第二份状态；
 * 设置只改本会话并留下与界面相同的事实，不写用户的默认配置。
 */
export function sessionCommands(session: {
  log: EventLog;
  agent: Agent;
  sessionFile: string;
  cwd(): string;
  model(): { id: string; provider: string };
  compacting(): boolean;
  priceFor(model: string): Price | undefined;
  /** 直接子会话的事件数组,含磁盘上续接前的;导出的时间线画子会话行用。 */
  childLogs(): readonly (readonly AgentEvent[])[];
  /** 模型声明的级别；未声明时不限制。 */
  effortLevels(): readonly EffortLevel[] | undefined;
  /** "供应商/模型" 列表。 */
  models(): string[];
  /** 设置 modelCycle 范围里的下一个;没有可换的返回 undefined。 */
  nextModel(current: string): CycleEntry | undefined;
  /** 启动完成后才接受会改变会话的命令；宿主关闭中则拒绝。 */
  ready(): Promise<void>;
  busy(): boolean;
  setModel(name: string): { id: string; provider: string; contextWindow: number };
  /** 记下本会话的一次设置改动。 */
  changed(key: string, value: unknown): void;
  /** 一次完整的手动压缩活动。 */
  compact(instructions: string): Promise<TurnOutcome>;
  autoCompaction(): boolean;
  setAutoCompaction(enabled: boolean): void;
  /** 能经 prompt 调用的扩展命令、模板与技能。 */
  invocations(): Invocation[];
  /** 把连接换到另一会话;false 表示被扩展否决。 */
  replace(
    target:
      | { kind: "new" }
      | { kind: "resume"; file: string }
      | { kind: "copy"; position?: number },
  ): Promise<boolean>;
  /** 用户 shell:占用一次本地活动。 */
  shell(command: string, excludeFromContext: boolean): ReturnType<typeof runShellCommand>;
  /** 导出用:本会话已装载扩展的工具显示,与配置的主题色板。 */
  toolRenderers(): ToolRenderers | undefined;
  exportTheme(): ThemeColors;
}): RpcCommands {
  const { log, agent } = session;
  const identity = () => {
    const event = log.events.find((e) => e.type === "session/identity");
    const name = sessionName(log.events);
    return {
      sessionFile: resolve(session.sessionFile),
      ...(event?.type === "session/identity" && { sessionId: event.sessionId }),
      ...(name && { sessionName: name }),
    };
  };
  const setQueueMode = async (key: "steeringMode" | "followUpMode", mode: unknown) => {
    if (typeof mode !== "string" || !QUEUE_MODES.includes(mode))
      throw new Error("mode must be all or one-at-a-time.");
    await session.ready();
    agent.configure({ [key]: mode as QueueMode });
    session.changed(key, mode);
    return undefined;
  };
  const switchModel = async (name: string) => {
    await session.ready();
    if (session.busy()) throw new Error("Work is running; send abort before switching models.");
    const model = session.setModel(name);
    session.changed("model", `${model.provider}/${model.id}`);
    return model;
  };
  const setLevel = async (level: EffortLevel | undefined) => {
    await session.ready();
    agent.setEffort(level);
    session.changed("effort", level);
  };
  return {
    get_state: () => ({
      isStreaming: agent.running,
      isCompacting: session.compacting(),
      ...identity(),
      model: session.model(),
      ...(agent.effort && { thinkingLevel: agent.effort }),
      steeringMode: agent.steeringMode,
      followUpMode: agent.followUpMode,
      autoCompactionEnabled: session.autoCompaction(),
      autoRetryEnabled: agent.autoRetry,
      cacheWarming: {
        mode: agent.cacheWarming,
        status: formatCacheWarmingStatus(agent.cacheWarmingStatus),
      },
      messageCount: deriveMessages(log.events).length,
      pendingMessageCount: agent.queued,
    }),
    get_messages: () => ({ messages: deriveMessages(log.events) }),
    get_last_assistant_text() {
      const messages = deriveMessages(log.events);
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message?.role === "assistant" && message.content.trim())
          return { text: message.content };
      }
      return { text: null };
    },
    get_session_stats() {
      const { messages, provenance } = composeContext(log.events);
      const count = (role: string) => messages.filter((m) => m.role === role).length;
      // 环境说明与任务回报也以 user 角色进入模型；这里只数用户实际输入。
      const typed = provenance.filter(
        (source) => log.events[source.event]?.type === "user/message",
      ).length;
      const totals = usageTotals(log.events, session.priceFor);
      const { sessionName: _name, ...file } = identity();
      return {
        ...file,
        userMessages: typed,
        assistantMessages: count("assistant"),
        toolCalls: messages.reduce(
          (sum, m) => sum + (m.role === "assistant" ? m.toolCalls.length : 0),
          0,
        ),
        toolResults: count("tool"),
        totalMessages: messages.length,
        tokens: {
          input: totals.inputTokens,
          output: totals.outputTokens,
          cacheRead: totals.cacheReadTokens,
          cacheWrite: totals.cacheWriteTokens,
          total:
            totals.inputTokens +
            totals.outputTokens +
            totals.cacheReadTokens +
            totals.cacheWriteTokens,
        },
        ...(totals.cost !== undefined && { cost: totals.cost }),
        costStatus: totals.costStatus,
      };
    },
    get_entries({ since = 0 }) {
      const events = log.events;
      if (!Number.isInteger(since) || (since as number) < 0 || (since as number) > events.length)
        throw new Error(`since must be an entry count between 0 and ${events.length}.`);
      // 事件没有 id，原坐标就是下标；head 让客户端一次往返得知当前路线是否移动。
      return {
        entries: events.slice(since as number),
        total: events.length,
        head: history(events).head,
      };
    },
    get_available_models: () => ({
      models: session.models().map((name) => {
        const slash = name.indexOf("/");
        return { provider: name.slice(0, slash), id: name.slice(slash + 1) };
      }),
    }),
    async set_model({ provider, modelId }) {
      if (typeof provider !== "string" || typeof modelId !== "string")
        throw new Error("provider and modelId must be strings.");
      // 供应商接受任意模型名；远端拼错不应悄悄切到不存在的模型。
      const name = `${provider}/${modelId}`;
      if (!session.models().includes(name)) throw new Error(`Model not found: ${name}`);
      return switchModel(name);
    },
    async cycle_model() {
      const current = session.model();
      const next = session.nextModel(`${current.provider}/${current.id}`);
      if (!next) return { model: null };
      const model = await switchModel(next.name);
      if (next.effort) await setLevel(next.effort);
      return {
        model,
        ...(agent.effort && { thinkingLevel: agent.effort }),
      };
    },
    get_available_thinking_levels: () => ({ levels: session.effortLevels() ?? EFFORT_LEVELS }),
    async set_thinking_level({ level }) {
      const parsed = typeof level === "string" ? parseEffort(level) : undefined;
      if (!parsed && level !== "auto")
        throw new Error(`level must be one of ${EFFORT_LEVELS.join(", ")} or auto.`);
      await setLevel(parsed);
      return undefined;
    },
    async cycle_thinking_level() {
      const levels = session.effortLevels() ?? EFFORT_LEVELS;
      const level = levels[(agent.effort ? levels.indexOf(agent.effort) + 1 : 0) % levels.length];
      if (!level) return { level: null };
      await setLevel(level);
      return { level };
    },
    set_steering_mode: (record) => setQueueMode("steeringMode", record.mode),
    set_follow_up_mode: (record) => setQueueMode("followUpMode", record.mode),
    clear_queue() {
      // 扩展排入的消息归扩展撤回；这里只清用户输入。
      const cleared = agent.pending.filter((item) => !item.custom);
      for (const item of cleared) agent.removePending(item.id);
      const texts = (mode: string) =>
        cleared.filter((item) => item.deliverAs === mode).map((item) => item.text);
      return { steering: texts("steer"), followUp: texts("followUp") };
    },
    async compact({ customInstructions = "" }) {
      if (typeof customInstructions !== "string")
        throw new Error("customInstructions must be a string.");
      await session.ready();
      if (session.busy()) throw new Error("Work is running; send abort before compacting.");
      const start = log.events.length;
      const outcome = await session.compact(customInstructions);
      if (outcome !== "idle")
        throw new Error(
          typeof outcome === "object"
            ? `Compaction stopped: ${outcome.stopped}`
            : "Compaction was interrupted.",
        );
      for (let index = log.events.length - 1; index >= start; index--) {
        const event = log.events[index];
        if (event?.type !== "compaction") continue;
        const { summary, tokensBefore, coversFrom, coversUpTo, strategy } = event;
        return { summary, tokensBefore, coversFrom, coversUpTo, strategy };
      }
      throw new Error("Nothing was compacted.");
    },
    async set_auto_compaction({ enabled }) {
      if (typeof enabled !== "boolean") throw new Error("enabled must be true or false.");
      await session.ready();
      session.setAutoCompaction(enabled);
      session.changed("compactionTrigger", enabled ? "threshold" : "manual");
      return undefined;
    },
    async set_auto_retry({ enabled }) {
      if (typeof enabled !== "boolean") throw new Error("enabled must be true or false.");
      await session.ready();
      agent.configure({ autoRetry: enabled });
      session.changed("autoRetry", enabled);
      return undefined;
    },
    abort_retry() {
      // 只取消重试前的等待;新一次尝试已经发出后由 abort 处理。
      if (agent.running && log.events.at(-1)?.type === "retry") agent.interrupt();
      return undefined;
    },
    get_tree() {
      const route = history(log.events);
      return { positions: route.positions(), head: route.head };
    },
    get_fork_messages() {
      const { messages, provenance } = composeContext(log.events);
      return {
        messages: messages.flatMap((message, index) => {
          const position = provenance[index]?.event;
          return message.role === "user" &&
            position !== undefined &&
            log.events[position]?.type === "user/message"
            ? [{ position, text: message.content }]
            : [];
        }),
      };
    },
    get_commands: () => ({ commands: session.invocations() }),
    async bash({ command, excludeFromContext = false }) {
      if (typeof command !== "string" || !command.trim())
        throw new Error("command must be a non-empty string.");
      if (typeof excludeFromContext !== "boolean")
        throw new Error("excludeFromContext must be true or false.");
      await session.ready();
      if (session.busy()) throw new Error("Work is running; the command was not queued.");
      const { event } = await session.shell(command, excludeFromContext);
      if (!event) throw new Error("The command was interrupted before it started.");
      const { content, isError, status, outcome, durationMs } = event;
      return { content, isError, status, outcome, durationMs };
    },
    abort_bash() {
      if (agent.localRunning) agent.interrupt();
      return undefined;
    },
    new_session: async () => ({ cancelled: !(await session.replace({ kind: "new" })) }),
    async switch_session({ sessionPath }) {
      if (typeof sessionPath !== "string" || !sessionPath.trim())
        throw new Error("sessionPath must be a non-empty string.");
      return { cancelled: !(await session.replace({ kind: "resume", file: sessionPath })) };
    },
    clone: async () => ({ cancelled: !(await session.replace({ kind: "copy" })) }),
    async fork({ position }) {
      // 新会话含分叉点之前的路线;该条输入的文本交回客户端重新编辑。
      const { before, text } = forkPoint(log.events, position);
      const replaced = await session.replace({ kind: "copy", position: before });
      return { text, cancelled: !replaced };
    },
    async export_html({ outputPath }) {
      if (outputPath !== undefined && typeof outputPath !== "string")
        throw new Error("outputPath must be a string.");
      // 与 sessions export 相同:只写新文件,已存在则失败,不覆盖。
      const path = resolve(
        session.cwd(),
        outputPath ?? defaultSessionHtmlPath(session.sessionFile, session.cwd()),
      );
      // 固定已提交前缀;视图用会话已装载的渲染器,不重新导入扩展。
      const events = log.events.slice();
      const theme = session.exportTheme();
      const views = headlessToolViews(events, session.toolRenderers(), session.cwd(), theme);
      return {
        path: await writeSessionHtml(
          events,
          path,
          views,
          theme,
          session.priceFor,
          session.childLogs(),
        ),
      };
    },
    set_session_name({ name }) {
      if (typeof name !== "string") throw new Error("name must be a string.");
      setSessionName(log, name);
      return undefined;
    },
  };
}
