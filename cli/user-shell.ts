// 用户 shell 的无界面部分:占用一次本地活动,留存原始输出,写下 user/shell 事实。界面与 RPC 共用。
import { randomUUID } from "node:crypto";
import type { Agent } from "../src/agent.js";
import { cancellable } from "../src/cancellable.js";
import { type AgentEvent, now } from "../src/events.js";
import { openOutput } from "../src/exchange.js";
import type { EventLog } from "../src/log.js";
import type { TurnOutcome } from "../src/loop.js";
import { ToolOutcomeUnknownError } from "../src/tools.js";
import { executeUserShell } from "./tools/bash.js";
import { shellTail } from "./tools/truncate.js";

export type UserShellEvent = Extract<AgentEvent, { type: "user/shell" }>;
type ShellResult = { content: string; isError: boolean; status: string };
/** 扩展可接管一条用户命令:给出 handled 与结果时不在本机执行。 */
export type UserShellHandler = (
  event: Readonly<{ command: string; cwd: string; excludeFromContext: boolean }>,
  context: Readonly<{ signal: AbortSignal }>,
) =>
  | { action: "continue" }
  | { action: "handled"; result: ShellResult }
  | undefined
  | Promise<{ action: "continue" } | { action: "handled"; result: ShellResult } | undefined>;
export type LoadedUserShellHandler = { source: string; handler: UserShellHandler };

export async function runShellCommand(
  agent: Agent,
  log: EventLog,
  input: { command: string; cwd: string; excludeFromContext: boolean },
  ui: { started?(): void; preview?(text: string): void; ended?(): void } = {},
  handlers: readonly LoadedUserShellHandler[] = [],
  /** 设置 shellOutput;不给用缺省上限。 */
  outputKiB?: number,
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
      // 处理器出错或结果不成形时不退回本机执行;由下面的 catch 记为执行错误。
      let supplied: (ShellResult & { source: string }) | undefined;
      for (const { source, handler } of handlers) {
        let answer: Awaited<ReturnType<UserShellHandler>>;
        try {
          // 处理器不理会信号也不返回时,取消先结束等待;迟到的结果不再使用。
          answer = await cancellable(
            () => handler(Object.freeze({ ...input }), Object.freeze({ signal })),
            signal,
          );
          if (answer?.action === "handled") {
            const { content, isError, status } = answer.result ?? {};
            if (
              typeof content !== "string" ||
              typeof isError !== "boolean" ||
              typeof status !== "string"
            )
              throw new Error("A handled command needs content, isError and status");
            supplied = { content, isError, status, source };
          } else if (answer !== undefined && answer.action !== "continue")
            throw new Error("User shell handler must return continue or handled");
        } catch (error) {
          signal.throwIfAborted();
          throw new Error(`User shell handler ${source} failed: ${(error as Error).message}`);
        }
        signal.throwIfAborted();
        if (supplied) break;
      }
      if (supplied) {
        const { source, ...given } = supplied;
        log.append({
          type: "ext/event",
          at: now(),
          source: "shell",
          kind: "handled",
          payload: { id, by: source },
        });
        result = given;
      } else
        result = await executeUserShell(
          input.command,
          input.cwd,
          { signal, ...(output && { output }) },
          ui.preview,
          shellTail(outputKiB),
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
