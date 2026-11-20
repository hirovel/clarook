import type { AgentRunNotice } from "../src/agent.js";
import { now } from "../src/events.js";
import type { CompactionNotice } from "../src/loop.js";
import { errorMessage } from "../src/providers/errors.js";
import type { BeforeOperationEvent } from "../src/session-work.js";
import type { ExtensionContext } from "./extensions.js";

type SessionLocation = Readonly<{ file?: string; cwd: string }>;
export type LifecycleEvent =
  | {
      type: "session_start";
      reason: "new" | "resume" | "directory" | "reload";
      current: SessionLocation;
    }
  | { type: "session_shutdown"; reason: "switch" | "dispose"; current: SessionLocation }
  | { type: "operation_end"; operation: BeforeOperationEvent }
  | ({ type: "compaction_start" | "compaction_end" } & CompactionNotice)
  | ({ type: "agent_start" | "agent_end" } & AgentRunNotice);
export type LifecycleHandler = (
  event: LifecycleEvent,
  context: ExtensionContext,
) => void | Promise<void>;
export type LoadedLifecycleHandler = {
  source: string;
  handler: LifecycleHandler;
  context: ExtensionContext;
};

/** 通知只观察已经发生的动作;错误单独报告,不回滚动作或阻断余下通知。 */
export async function notifyLifecycle(
  handlers: readonly LoadedLifecycleHandler[],
  event: LifecycleEvent,
  signal?: AbortSignal,
  report?: (message: string) => void,
): Promise<void> {
  for (const { source, handler, context } of handlers) {
    if (signal?.aborted && event.type !== "agent_end" && event.type !== "compaction_end") return;
    try {
      await handler(event, context);
    } catch (error) {
      if (signal?.aborted) return;
      const message = `Extension ${source} ${event.type} failed: ${errorMessage(error)}`;
      context.log.append({
        type: "ext/event",
        at: now(),
        source,
        kind: "lifecycle-error",
        payload: { event: event.type, message },
      });
      report?.(message);
    }
  }
}
