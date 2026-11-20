import { resolve } from "node:path";
import type { Agent, QueueMode } from "../src/agent.js";
import { type Price, usageTotals } from "../src/cost.js";
import { history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import type { TurnOutcome } from "../src/loop.js";
import { composeContext, deriveMessages } from "../src/messages.js";
import { EFFORT_LEVELS, type EffortLevel, parseEffort } from "../src/provider.js";
import { sessionName, setSessionName } from "../src/session-name.js";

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
  model(): { id: string; provider: string };
  compacting(): boolean;
  priceFor(model: string): Price | undefined;
  /** 模型声明的级别；未声明时不限制。 */
  effortLevels(): readonly EffortLevel[] | undefined;
  /** "供应商/模型" 列表。 */
  models(): string[];
  /** 启动完成后才接受会改变会话的命令；宿主关闭中则拒绝。 */
  ready(): Promise<void>;
  busy(): boolean;
  setModel(name: string): { id: string; provider: string; contextWindow: number };
  /** 记下本会话的一次设置改动。 */
  changed(key: string, value: unknown): void;
  /** 一次完整的手动压缩活动。 */
  compact(instructions: string): Promise<TurnOutcome>;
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
  return {
    get_state: () => ({
      isStreaming: agent.running,
      isCompacting: session.compacting(),
      ...identity(),
      model: session.model(),
      ...(agent.effort && { thinkingLevel: agent.effort }),
      steeringMode: agent.steeringMode,
      followUpMode: agent.followUpMode,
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
      await session.ready();
      if (session.busy()) throw new Error("Work is running; send abort before switching models.");
      // 供应商接受任意模型名；远端拼错不应悄悄切到不存在的模型。
      const name = `${provider}/${modelId}`;
      if (!session.models().includes(name)) throw new Error(`Model not found: ${name}`);
      const model = session.setModel(name);
      session.changed("model", `${model.provider}/${model.id}`);
      return model;
    },
    get_available_thinking_levels: () => ({ levels: session.effortLevels() ?? EFFORT_LEVELS }),
    async set_thinking_level({ level }) {
      const parsed = typeof level === "string" ? parseEffort(level) : undefined;
      if (!parsed && level !== "auto")
        throw new Error(`level must be one of ${EFFORT_LEVELS.join(", ")} or auto.`);
      await session.ready();
      agent.setEffort(parsed);
      session.changed("effort", parsed);
      return undefined;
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
    set_session_name({ name }) {
      if (typeof name !== "string") throw new Error("name must be a string.");
      setSessionName(log, name);
      return undefined;
    },
  };
}
