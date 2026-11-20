import { resolve } from "node:path";
import type { Agent } from "../src/agent.js";
import { type Price, usageTotals } from "../src/cost.js";
import { history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import { composeContext, deriveMessages } from "../src/messages.js";
import { sessionName, setSessionName } from "../src/session-name.js";

export type RpcCommands = Readonly<
  Record<string, (record: Record<string, unknown>) => object | undefined>
>;

/** 当前会话的读取与命名。全部取自既有投影，不保存第二份状态。 */
export function sessionCommands(session: {
  log: EventLog;
  agent: Agent;
  sessionFile: string;
  model(): { id: string; provider: string };
  compacting(): boolean;
  priceFor(model: string): Price | undefined;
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
    set_session_name({ name }) {
      if (typeof name !== "string") throw new Error("name must be a string.");
      setSessionName(log, name);
      return undefined;
    },
  };
}
