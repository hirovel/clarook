import { Agent } from "./agent.js";
import type { SessionHostOptions } from "./sdk.js";
import { directoryAt } from "./session-directory.js";
import { SessionWork } from "./session-work.js";

/** 每份日志有独立模型、工具和运行队列。只有当前绑定可启动父回合。 */
export async function prepareSdkBinding(
  options: SessionHostOptions,
  active: () => boolean,
  switching: () => boolean,
  signal?: AbortSignal,
) {
  const { log, extensions, tasks } = options;
  if (tasks && tasks.log !== log) throw new Error("The task tree must use the host's session log.");
  log.recording?.claim();
  const report = options.report ?? ((message: string) => console.error(message));
  const startupSignal =
    signal && extensions?.startupSignal
      ? AbortSignal.any([signal, extensions.startupSignal])
      : (signal ?? extensions?.startupSignal);
  const project = extensions
    ? await (await import("./sdk-extensions.js")).prepareSdkExtensions(
        { ...extensions, ...(startupSignal && { startupSignal }) },
        log,
        report,
      )
    : undefined;
  try {
    await project?.start(log.restored ? "resume" : "new");
    signal?.throwIfAborted();
    const {
      provider,
      tools,
      onContinuationError,
      slots,
      effort,
      compaction,
      beforeCompaction,
      onCompaction,
      onStream,
      onRun,
      beforeOperationHandlers,
      lifecycleErrorPolicy,
    } = options;
    const agent = new Agent({
      log,
      provider,
      tools: project
        ? [
            ...tools.filter((tool) => !project.tools.some((ext) => ext.name === tool.name)),
            ...project.tools,
          ]
        : [...tools],
      onContinuationError,
      active,
      backgroundReady: (): boolean => active() && !switching() && !work.preparing,
      ...(tasks && { tasks }),
      ...((project || slots) && { slots: { ...project?.slots, ...slots } }),
      ...(effort && { effort }),
      ...(compaction && { compaction }),
      ...(beforeCompaction && { beforeCompaction }),
      ...((project || onCompaction) && {
        onCompaction: async (notice) => {
          await project?.notify({
            ...notice,
            type: notice.phase === "start" ? "compaction_start" : "compaction_end",
          });
          await onCompaction?.(notice);
        },
      }),
      ...(onStream && { onStream }),
      ...((project || onRun) && {
        onRun: async (notice) => {
          await project?.notify(
            { ...notice, type: notice.phase === "start" ? "agent_start" : "agent_end" },
            notice.signal,
          );
          await onRun?.(notice);
        },
      }),
    });
    const work: SessionWork = new SessionWork({
      agent,
      active,
      ...(tasks && { changed: () => agent.backgroundChanged() }),
      beforeOperationHandlers: [
        ...(project?.beforeOperationHandlers ?? []),
        ...(beforeOperationHandlers ?? []),
      ],
      ...(project && {
        onOperation: (operation) => project.notify({ type: "operation_end", operation }),
      }),
      ...(lifecycleErrorPolicy && { lifecycleErrorPolicy }),
      report,
    });

    return {
      agent,
      work,
      log,
      tasks,
      project,
      report,
      location() {
        const cwd = directoryAt(log.events)?.cwd ?? project?.cwd;
        return { ...(log.path && { file: log.path }), ...(cwd && { cwd }) };
      },
      async waitForIdle() {
        try {
          await work.waitForIdle();
        } finally {
          await tasks?.waitForIdle();
        }
      },
    };
  } catch (error) {
    try {
      await project?.dispose();
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        "Session creation and extension cleanup failed",
      );
    }
    throw error;
  }
}
export type SdkBinding = Awaited<ReturnType<typeof prepareSdkBinding>>;
