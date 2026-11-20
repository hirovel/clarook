// 用户 shell 的无界面部分:占用一次本地活动,留存原始输出,写下 user/shell 事实。界面与 RPC 共用。
import { randomUUID } from "node:crypto";
import type { Agent } from "../src/agent.js";
import { type AgentEvent, now } from "../src/events.js";
import { openOutput } from "../src/exchange.js";
import type { EventLog } from "../src/log.js";
import type { TurnOutcome } from "../src/loop.js";
import { ToolOutcomeUnknownError } from "../src/tools.js";
import { executeUserShell } from "./tools/bash.js";

export type UserShellEvent = Extract<AgentEvent, { type: "user/shell" }>;

export async function runShellCommand(
  agent: Agent,
  log: EventLog,
  input: { command: string; cwd: string; excludeFromContext: boolean },
  ui: { started?(): void; preview?(text: string): void; ended?(): void } = {},
): Promise<{ outcome: TurnOutcome; event?: UserShellEvent }> {
  const id = randomUUID();
  let event: UserShellEvent | undefined;
  const outcome = await agent.runLocal(async (signal) => {
    const output = openOutput(log, "User shell original output");
    const start = Date.now();
    log.append({
      type: "ext/event",
      at: now(),
      source: "shell",
      kind: "start",
      payload: { id, ...input, ...(output && { output: output.ref }) },
    });
    ui.started?.();
    let result: { content: string; isError: boolean; status: string; outcome?: "unknown" };
    try {
      await log.checkpoint(signal);
      signal.throwIfAborted();
      result = await executeUserShell(
        input.command,
        input.cwd,
        { signal, ...(output && { output }) },
        ui.preview,
      );
    } catch (error) {
      result = {
        content: (error as Error).message,
        isError: true,
        status: error instanceof ToolOutcomeUnknownError ? "Result unknown" : "Execution error",
        ...(error instanceof ToolOutcomeUnknownError && { outcome: "unknown" as const }),
      };
    } finally {
      ui.ended?.();
    }
    event = {
      type: "user/shell",
      at: now(),
      id,
      ...input,
      ...result,
      durationMs: Date.now() - start,
    };
    log.append(event);
  });
  return { outcome, ...(event && { event }) };
}
