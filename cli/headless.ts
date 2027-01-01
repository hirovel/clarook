import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { Agent } from "../src/agent.js";
import { usageTotals } from "../src/cost.js";
import { type AgentEvent, now } from "../src/events.js";
import { forkPoint, history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import type { CompactionConfig, TurnOutcome } from "../src/loop.js";
import { errorMessage } from "../src/providers/errors.js";
import { SessionLogOwner } from "../src/session-log-owner.js";
import { setSessionName } from "../src/session-name.js";
import type { BeforeOperationEvent, InputAdmission } from "../src/session-work.js";
import { SessionWork } from "../src/session-work.js";
import { getSetting, PRESET_SETTINGS, setSetting } from "../src/settings.js";
import { setupSnapshot } from "../src/setup.js";
import { TaskSessions, unreadableChildNotice } from "../src/subagent.js";
import {
  bootstrap,
  openSession,
  parseCommonArgs,
  sessionsDir,
  USAGE,
  userSettings,
} from "./bootstrap.js";
import { cacheWarmingOptions } from "./cache-warming.js";
import { refAttachments } from "./clipboard-input.js";
import {
  commandCatalogue,
  commandParts,
  expandInvocation,
  invocations,
} from "./command-catalogue.js";
import { resolveStartupArgs } from "./extension-options.js";
import {
  commandContext,
  type HostSessionControl,
  type LoadedExtensionModule,
  navigationRequest,
  replacementCallbacks,
} from "./extensions.js";
import { LateTools } from "./late-tools.js";
import { mcpEvent, renderMcpEvent } from "./mcp/bridge.js";
import { nextInCycle, prepareChoice, selectableModels } from "./model-settings.js";
import { useProxyFromEnv } from "./proxy.js";
import { reviewLine } from "./review.js";
import { rpcExtensionUI } from "./rpc-extension-ui.js";
import { runRpcProtocol } from "./rpc-protocol.js";
import { sessionCommands } from "./rpc-session.js";
import { headlessTheme } from "./session-export.js";
import { prepareSessionRuntime } from "./session-runtime.js";
import { recordSessionSetup, withResumedSetup } from "./session-setup.js";
import { copySession, deleteSession, resolveSessionFile } from "./sessions.js";
import { plainDisplayText } from "./tui-format.js";
import { runShellCommand } from "./user-shell.js";
import {
  closeWorktree,
  enterWorktree,
  openWorktree,
  type WorktreeRun,
  worktreeStartNote,
} from "./worktree.js";

/** 结束运行的信号与对应的退出码。 */
const SIGNALS = [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const;

export async function runHeadless(mode: "once" | "rpc"): Promise<void> {
  const rpc = mode === "rpc";
  const shutdown = new AbortController();
  let emitRpc: ((event: object) => void) | undefined;
  let args: ReturnType<typeof parseCommonArgs>;
  try {
    args = parseCommonArgs(process.argv.slice(2), { deferUnknown: true });
    if (args.resumePicker)
      throw new Error(
        "--resume needs a session file outside the interface; use --continue for the latest session",
      );
  } catch (err) {
    console.error(errorMessage(err));
    process.exit(2);
  }
  if (args.help && !args.extensions.length) {
    console.log(USAGE);
    process.exit(0);
  }
  // 协议单独持有原 stdout 写入；扩展在模块导入或工具执行时打印的诊断走 stderr。
  const wire = rpc ? rpcOutput() : undefined;
  let boot: ReturnType<typeof bootstrap>;
  try {
    await useProxyFromEnv();
    // 配置文件读不了(不是合法 JSON 等)是准备阶段的错误:一行原因,退出 2。
    boot = bootstrap();
  } catch (err) {
    console.error(errorMessage(err));
    process.exit(2);
  }
  const explicit = args;
  let preparedExtensions: readonly LoadedExtensionModule[] | undefined;
  try {
    const startup = await resolveStartupArgs(process.argv.slice(2), args, boot);
    args = startup.args;
    preparedExtensions = startup.preparedExtensions;
    const { help } = startup;
    if (help) {
      if (wire)
        await new Promise<void>((done, fail) =>
          wire.write(`${help}\n`, (error) => (error ? fail(error) : done())),
        );
      else console.log(help);
      process.exit(0);
    }
  } catch (err) {
    console.error(errorMessage(err));
    process.exit(2);
  }
  // --worktree:先在启动目录过门槛并建好工作树,再按工作树目录重新解析;会话记录按新目录存放。
  let worktree: WorktreeRun | undefined;
  /** 准备阶段出错:一行原因;工作树照常做退出检查。 */
  const quit = async (err: unknown): Promise<never> => {
    // 续接的会话里的模型名会进报错。
    console.error(plainDisplayText(errorMessage(err)));
    if (worktree) console.error(await closeWorktree(worktree));
    process.exit(2);
  };
  if (args.worktree !== undefined) {
    // 会话的信号处理还没装上:这一段收到信号就停下 git、撤掉半成的工作树再退出。
    const stop = new AbortController();
    let code = 2;
    const handlers = SIGNALS.map(([signal, exit]) => {
      const handler = () => {
        code = exit;
        stop.abort();
      };
      process.on(signal, handler);
      return () => process.off(signal, handler);
    });
    const opened = await openWorktree(
      process.cwd(),
      args.worktree === true ? undefined : args.worktree,
      args,
      { signal: stop.signal },
    );
    for (const off of handlers) off();
    if (!opened.ok) {
      console.error(opened.message);
      process.exit(code);
    }
    worktree = opened.run;
    enterWorktree(worktree);
    try {
      args = boot.resolve(explicit);
    } catch (err) {
      return quit(err);
    }
    console.error(worktreeStartNote(worktree));
  }
  let choice: ReturnType<typeof boot.choose>;
  let session: ReturnType<typeof openSession>;
  try {
    // --continue 在新工作树里必然找不到会话,--resume 的文件可能不存在:都在这里报一行。
    session = openSession(args, sessionsDir(boot.config));
  } catch (err) {
    return quit(err);
  }
  let { log, sessionFile } = session;
  /** 本次新建的会话;准备阶段失败时它只有开头几条事实,退出前删掉。 */
  const createdLog = session.resumed ? undefined : log;
  // 恢复:显式参数 > 会话记录 > 默认值。准备阶段会按同一规则重新解析 argv。
  // 换会话时改写 inherit:切到已有会话取其记录,新建与复制沿用当前运行值。
  let inherit: (input: typeof args) => typeof args = session.resumed
    ? (input) => withResumedSetup(input, boot.config.presets, session.log.events).args
    : (input) => input;
  /** 换会话前已明确不发思考强度(auto):重新解析时不回到命令行或配置里的缺省。 */
  let effortUnset = false;
  const resolveArgs: typeof boot.resolve = (input) => {
    const resolved = boot.resolve(inherit(input));
    if (effortUnset) delete resolved.effort;
    return resolved;
  };
  // 恢复了哪些设置:准备成功之后才说,免得准备失败时先打出一行像是已经恢复成功的话。
  let restoredNote: string | undefined;
  if (session.resumed) {
    try {
      const resumed = withResumedSetup(explicit, boot.config.presets, log.events);
      args = boot.resolve(resumed.args);
      if (resumed.restored.length)
        restoredNote = `Restored from session: ${resumed.restored.join(", ")}`;
    } catch (err) {
      return quit(err);
    }
  }
  // 启动提示只走 stderr:stdout 留给答案、--json 与 --events,RPC 的 stdout 归协议。
  for (const line of boot.notices ?? []) console.error(line);
  // 子会话文件读不了时照常恢复,各说明一行;目录读不了这类错误与恢复失败走同一个出口。
  const openTasks = (source: EventLog) => {
    const tasks = new TaskSessions(source);
    for (const child of tasks.unreadable())
      console.error(plainDisplayText(unreadableChildNotice(child)));
    return tasks;
  };
  let sessions: TaskSessions;
  try {
    sessions = openTasks(log);
  } catch (err) {
    return quit(err);
  }
  /**
   * 标准输出接管道或文件时,一次回复收完整了才写。断流会重试,半截写出去就收不回来,
   * 读结果的程序会把它当成答案的一部分。终端上照旧边收边写。
   */
  const whole = !rpc && !args.json && !args.events && !process.stdout.isTTY;
  // 事件流输出(--events):每条事件一行 JSON,与会话文件逐字节相同;给外部程序订阅内核的全部状态变化。
  if (!rpc && args.events) log.subscribe((e) => process.stdout.write(`${JSON.stringify(e)}\n`));
  // 没连上的 MCP 服务器不拦住运行,但要说一声:少了它的工具,答案可能不一样。
  if (!rpc)
    log.subscribe((e) => {
      // 有的供应商不发任何流更新:换请求时就清掉,不指望它报开始。
      if (e.type === "request") printed = false;
      if (whole && e.type === "assistant/message" && e.stopReason !== "aborted" && !fatalDetail) {
        endLine();
        writeReply(e.text);
      }
      const change = mcpEvent(e);
      if (change?.kind === "server" && change.phase === "failed")
        console.error(plainDisplayText(renderMcpEvent(e)?.text ?? ""));
    });
  // 一次性纯文本输出:流式回复写到 stdout,末尾不一定有换行。stderr 行之前先补上,免得接在回复后面。
  let lineOpen = false;
  /** 这次请求的文字已经边收边写出去了。 */
  let printed = false;
  const endLine = () => {
    if (lineOpen) process.stdout.write("\n");
    lineOpen = false;
  };
  const writeReply = (text: string) => {
    if (!text) return;
    process.stdout.write(text);
    lineOpen = !text.endsWith("\n");
    printed = true;
  };
  const reportSkillError = (e: AgentEvent) => {
    if (e.type === "ext/event" && e.source === "skills" && e.kind === "load-error")
      console.error(String(e.payload.message));
    // 审查结论在一次性纯文本输出里占 stderr 一行;JSON 与事件流本身就带这条 ext/event。
    const review = !rpc && !args.json && !args.events ? reviewLine(e) : undefined;
    if (review) {
      endLine();
      console.error(review);
    }
  };
  // 初稿发现发生在订阅之前;只补显示本次新建的诊断,不重印恢复历史。
  if (!session.resumed) for (const event of log.events) reportSkillError(event);
  let offSkillErrors = log.subscribe(reportSkillError);
  let runtime: NonNullable<Awaited<ReturnType<typeof prepareSessionRuntime>>>;
  let agent: Agent;
  let compaction: CompactionConfig | undefined;
  let compacting = false;
  let work: SessionWork | undefined;
  let preparation: ReturnType<typeof prepareSessionRuntime> | undefined;
  let closing: Promise<void> | undefined;
  let fatalDetail: string | undefined;
  let failureCode = 2;
  let continuationFailure: unknown;
  let emitResult: (() => void) | undefined;
  /** 一次性运行开始时的事件下标;失败摘要据此仍报告已完成请求的计数与用量。 */
  let onceStart: number | undefined;
  function printSummary(summary: object): void {
    console.log(
      args.events
        ? JSON.stringify({ type: "summary", ...summary })
        : JSON.stringify(summary, null, 2),
    );
  }
  let interruption: { signal: string; code: number } | undefined;
  let signalsSeen = 0;
  const sessionLogs = new SessionLogOwner();
  const recordingOffs = new Map<typeof log, () => void>();
  const watchSaving = (source: typeof log) => {
    sessionLogs.adopt(source);
    const recording = source.recording;
    if (!recording || recordingOffs.has(source)) return;
    let shownError: string | undefined;
    let shownFull = false;
    const off = recording.subscribe(() => {
      if (!recording.error) {
        shownError = undefined;
        shownFull = false;
      } else if (recording.full && !shownFull) {
        console.error(
          `Recording buffer full (${source.path}); stopping current work. Fix saving before starting new work.`,
        );
        shownFull = true;
      } else if (!recording.full && recording.error !== shownError)
        console.error(
          `Saving failed (${source.path}): ${recording.error}. Work continues; retrying storage every second. Unsaved data may be lost on exit.`,
        );
      shownError = recording.error;
    });
    recordingOffs.set(source, off);
  };
  watchSaving(log);
  const detailOf = (error: unknown): string =>
    error instanceof AggregateError
      ? `${error.message}\n${error.errors.map(detailOf).join("\n")}`
      : errorMessage(error);

  /** 正常和致命退出共用资源所有者;先占位,释放回调重入不会再开第二轮。 */
  const close = (): Promise<void> =>
    (closing ??= Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      try {
        await preparation;
      } catch (error) {
        if (fatalDetail) errors.push(error);
      }
      if (rpc) work?.interrupt();
      sessions.stopAll();
      try {
        await sessions.waitForIdle();
      } catch (error) {
        errors.push(error);
      }
      try {
        await agent?.waitForIdle();
      } catch (error) {
        if (fatalDetail) errors.push(error);
      }
      try {
        await runtime?.dispose();
      } catch (error) {
        errors.push(error);
      }
      try {
        sessionLogs.close();
      } catch (error) {
        errors.push(error);
      }
      for (const off of recordingOffs.values()) {
        try {
          off();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, "Session cleanup failed");
    }));

  /** 三样各自取消:一个抛错不拦住后面的。 */
  const cancelWork = () => {
    for (const stop of [
      () => work?.cancelPreparation(),
      () => agent?.interrupt(),
      () => sessions.stopAll(),
    ]) {
      try {
        stop();
      } catch (error) {
        console.error(`Cancellation failed: ${detailOf(error)}`);
      }
    }
  };
  const crash = (kind: string) => (error: unknown) => {
    process.exitCode = 1;
    const detail = `${kind}: ${detailOf(error)}`;
    if (fatalDetail) {
      console.error(detail);
      return;
    }
    // 先失效普通输出,再取消;观察者重入不能恢复正常入口或覆盖原始fatal原因。
    fatalDetail = detail;
    cancelWork();
    void close().then(
      () => {
        console.error(fatalDetail);
        process.exit(1);
      },
      (error) => {
        console.error(`${fatalDetail}\nShutdown failed: ${detailOf(error)}`);
        process.exit(1);
      },
    );
  };
  process.on("uncaughtException", crash("uncaught exception"));
  process.on("unhandledRejection", crash("unhandled promise rejection"));
  // 挂断(ssh 断线、关掉终端、timeout -s HUP)与 SIGTERM 同路径收尾:扩展收到关闭通知,会话记下中断。
  for (const [signal, code] of SIGNALS)
    process.on(signal, () => {
      if (rpc) {
        // 关停已经开始(扩展请求、连接重挂失败)时,第一个信号也不打断收尾;第二个信号才立即退出。
        // 进程管理器常常关 stdin 与发 SIGTERM 同时进行,收尾里还有凭据刷新与记录落盘。
        if (++signalsSeen > 1) process.exit(code);
        shutdown.abort();
      } else interruption ??= { signal, code };
      failureCode = 1;
      cancelWork();
    });

  async function run(): Promise<void> {
    const reportContinuation = (error: unknown) => {
      continuationFailure ??= error;
      console.error(`Continuation failed: ${detailOf(error)}`);
    };
    let values: ReturnType<typeof setupSnapshot> = {};
    let recordSetup = () => {};
    let lateTools: LateTools | undefined;
    let prompt = "";
    const invocable = () => ({
      templates: runtime.templates.items,
      skills: runtime.skills.items,
      commands: runtime.commands,
    });
    // 只有原始输入能调用模板或技能;扩展变换过的正文不再解释。
    const invoked = (source: string, text: string, transformed: boolean) =>
      transformed ? text : (expandInvocation(source, invocable()) ?? text);
    // 没附上的写到标准错误,标准输出只有回答;图片被缩放过也说一句。
    const reportAttachment = (line: string, skipped: boolean) => {
      if (skipped || line.includes(" as an image. ")) console.error(plainDisplayText(`◇ ${line}`));
    };
    /** 为当前 session 建立运行绑定;换会话时在同一组变量上重建。返回 false 表示已在退出。 */
    const bind = async (directory = process.cwd()): Promise<boolean> => {
      const late = new LateTools(
        () => runtime.mcp.sources(),
        () => runtime.tools,
        (names) => {
          args = { ...args, disabledTools: [...(args.disabledTools ?? []), ...names] };
          recordTools();
        },
      );
      lateTools = late;
      const recordTools = () =>
        log.append({
          type: "session/slot",
          at: now(),
          slot: "tools",
          value: args.disabledTools?.length ? `off: ${args.disabledTools.join(" ")}` : "all",
        });
      preparation = prepareSessionRuntime({
        reportExtensionError: (message) => console.error(message),
        startup: (perform) => {
          if (!work) throw new Error("Session is not ready for resource discovery.");
          return work.runStartup(perform);
        },
        onContinuationError: reportContinuation,
        active: () => !fatalDetail && !closing && !interruption,
        onProviderChanged: (next) => {
          choice = next;
          if (compaction) compaction.window = next.contextWindow;
        },
        // 工具函数每次请求读取 args,改这里即对下一请求生效;记录沿用界面的 tools 槽事实。
        setActiveTools(names) {
          const off = runtime.tools
            .map((tool) => tool.name)
            .filter((name) => !names.includes(name));
          args = { ...args, disabledTools: off };
          late.only(names);
          recordTools();
        },
        requestShutdown() {
          if (rpc) shutdown.abort();
          else {
            work?.cancelPreparation();
            agent?.interrupt();
          }
        },
        // 选模型失败(缺 key、找不到模型)是准备阶段的错误,沿用退出码 2。
        boot: { ...boot, resolve: resolveArgs },
        args,
        argv: { values: process.argv.slice(2), mode },
        ...(!session.resumed && { directory }),
        ...(preparedExtensions && { preparedExtensions }),
        ...session,
        sessions,
        slots: () => agent.slots,
        current: () =>
          agent && {
            model: prepareChoice(choice, compaction),
            choice,
            tools: agent.tools,
            agent,
          },
        lifecycleErrorPolicy: () =>
          work?.lifecycleErrorPolicy ?? args.lifecycleErrorPolicy ?? "continue",
        onLog: watchSaving,
      }).then((prepared) => {
        if (prepared) runtime = prepared;
        return prepared;
      });
      const prepared = await preparation;
      if (!prepared) throw new Error("Session preparation cancelled.");
      // 会话文件可能是别人给的:值里的终端序列不执行。
      if (restoredNote) console.error(plainDisplayText(restoredNote));
      restoredNote = undefined;
      args = prepared.args;
      choice = prepared.choice;
      if (choice.startNotice) console.error(choice.startNotice);
      // 管道内容自带空行收尾,后面的任务文字顶格写。
      prompt = args.rest
        .reduce((text, part) => `${text}${/^$|\n$/.test(text) ? "" : " "}${part}`, "")
        .trim();
      if (!rpc && !prompt) throw new Error(USAGE);
      if (interruption) throw new Error("Run was interrupted during preparation.");
      if (fatalDetail || shutdown.signal.aborted) return false;
      runtime.activate();
      failureCode = 1;
      if (fatalDetail) return false;
      // 快照记用户自己那几层的值:受信项目的设置层这次生效,但不随会话保存。
      const resolvedSettings = userSettings(args);
      values = setupSnapshot(PRESET_SETTINGS, (def) => getSetting(resolvedSettings, def.key));
      // 模型由项目层选定时不写进快照(与界面一致):会话自己的模型事实仍在 session/start 里。
      if (!args.withoutProject || !("model" in args.withoutProject))
        values.model = `${runtime.choice.providerName}/${runtime.choice.model}`;
      recordSetup = () =>
        recordSessionSetup(log, {
          values,
          tools: runtime.tools.map((tool) => tool.name),
          descriptions: structuredClone(runtime.toolPrompts.descriptions ?? {}),
        });
      recordSetup();
      if (args.name !== undefined) setSessionName(log, args.name);
      const model = runtime.model;
      compaction = model.compaction;
      agent = new Agent({
        onContinuationError: reportContinuation,
        active: () => !fatalDetail && !closing && !interruption,
        tasks: sessions,
        backgroundReady: () => !work?.preparing,
        log,
        provider: model.provider,
        resolveModel: runtime.resolveModel,
        tools: () => runtime.tools.filter((tool) => !args.disabledTools?.includes(tool.name)),
        ...(compaction && { compaction }),
        beforeCompaction: runtime.beforeCompaction,
        onCompaction(notice) {
          compacting = notice.phase === "start";
          return runtime.onCompaction(notice);
        },
        onRun: runtime.onRun,
        ...(args.steeringMode && { steeringMode: args.steeringMode }),
        ...(args.followUpMode && { followUpMode: args.followUpMode }),
        ...(args.facts && { facts: args.facts }),
        ...(args.planReminder !== undefined && { planReminder: args.planReminder }),
        ...(args.autoRetry !== undefined && { autoRetry: args.autoRetry }),
        cacheWarming: cacheWarmingOptions({
          mode: args.cacheWarming,
          settings: () => runtime.settings,
          providerName: () => runtime.choice.providerName,
          handlers: () => runtime.cacheWarmingHandlers ?? [],
        }),
        slots: { ...runtime.slots },
        beforeIdle: runtime.review.beforeIdle,
        ...(args.effort && { effort: args.effort }),
        ...(rpc
          ? { onStream: (update) => emitRpc?.({ type: "stream", update }) }
          : !args.json &&
            !args.events &&
            !whole && {
              onStream: (update) => {
                // 上一段回答没有以换行结尾:下一次请求的文字另起一行。
                if (update.type === "attempt/start") {
                  endLine();
                  printed = false;
                }
                if (!fatalDetail && update.type === "text/delta") writeReply(update.delta);
              },
            }),
      });

      runtime.bindAgent(agent);

      if (fatalDetail) return false;
      work = new SessionWork({
        agent,
        changed: () => agent.backgroundChanged(),
        inputHandlers: runtime.inputHandlers,
        beforeOperationHandlers: runtime.beforeOperationHandlers,
        onOperation: runtime.onOperation,
        ...(args.lifecycleErrorPolicy && { lifecycleErrorPolicy: args.lifecycleErrorPolicy }),
        ...(args.inputErrorPolicy && { inputErrorPolicy: args.inputErrorPolicy }),
        report: (message) => console.error(message),
      });
      return true;
    };
    if (!(await bind()) || !work) return;
    if (rpc && wire) {
      const remoteUI = rpcExtensionUI((record) => emitRpc?.(record));
      const extensionCommand = (message: string) => {
        if (!message.startsWith("/")) return undefined;
        const [name, arg] = commandParts(message.slice(1));
        const entry = commandCatalogue(invocable()).find((candidate) => candidate.name === name);
        return entry?.kind === "extension" ? { entry, arg } : undefined;
      };
      const current = () => work as SessionWork;
      const started = () =>
        runtime.waitForStartup().then(() => {
          if (!closing && !shutdown.signal.aborted) recordSetup();
        });
      let ready = started();
      const whenReady = async () => {
        await ready;
        if (closing || shutdown.signal.aborted) throw new Error("RPC session is closing.");
      };
      // 连接只有一份;日志订阅与界面适配器随会话替换重挂。
      let offLog: (() => void) | undefined;
      let detachUI: (() => void) | undefined;
      const attach = () => {
        if (!emitRpc) return;
        offLog = log.subscribe(emitRpc);
        detachUI = runtime.extensionHost?.attach(() => remoteUI.bind());
      };
      const detach = () => {
        detachUI?.();
        offLog?.();
        detachUI = offLog = undefined;
      };
      /** 空闲时把连接换到另一会话:目标先打开,旧绑定后释放,再在同一组变量上重建。 */
      const replaceSession = async (
        target:
          | { kind: "new" }
          | { kind: "resume"; file: string }
          | { kind: "copy"; position?: number },
        callbacks?: Pick<ReturnType<typeof replacementCallbacks>, "prepare" | "seed">,
      ): Promise<boolean> => {
        await whenReady();
        const source = current();
        if (source.busy || sessions.busy)
          throw new Error(
            "Work or background tasks are running; send abort and wait before changing sessions.",
          );
        const dir = sessionsDir(boot.config);
        const here = { file: resolve(sessionFile), cwd: runtime.cwd };
        let file: string | undefined;
        let event: BeforeOperationEvent;
        if (target.kind === "copy") {
          const scope = {
            kind: "route" as const,
            ...(target.position !== undefined && { position: target.position }),
          };
          event = { action: "copy", current: here, target: scope };
          const copied = await source.runOperation(event, {
            validate(checked) {
              if (checked.target.kind === "route" && checked.target.position !== undefined)
                history(log.events).assertPosition(checked.target.position);
            },
            accept: (checked) => copySession(log.events, checked.target, dir, log.recording),
          });
          if (copied.status !== "accepted") return false;
          file = copied.value.file;
        } else {
          if (target.kind === "resume") {
            file = resolve(resolveSessionFile(target.file, dir));
            if (file === here.file) return true;
          }
          event =
            file === undefined
              ? { action: "new", current: here, target: { source: "current" } }
              : { action: "resume", current: here, target: { file, source: "history" } };
          const gate = await source.runOperation(event, { validate() {}, accept: () => true });
          if (gate.status !== "accepted") return false;
        }
        // setup 在拆旧之前跑完:抛错时新日志还没打开,原会话原样保留。
        if (callbacks) {
          await callbacks.prepare();
          if (current() !== source || source.busy || sessions.busy)
            throw new Error("The session changed during setup; no session switch was applied.");
        }
        // 打开失败时旧会话原样保留。
        const next = openSession(
          file === undefined ? { continue: false } : { resume: file, continue: false },
          dir,
        );
        const carried = {
          model: `${choice.providerName}/${choice.model}`,
          ...(agent.effort && { effort: agent.effort }),
          steeringMode: agent.steeringMode,
          followUpMode: agent.followUpMode,
        };
        const unset = target.kind !== "resume" && agent.effort === undefined;
        const directory = runtime.cwd;
        try {
          detach();
          lateTools?.forget();
          sessions.stopAll();
          await sessions.waitForIdle();
          await agent.waitForIdle();
          const retired = runtime;
          // 被替换的会话不再发保活请求。
          agent.stopCacheWarming();
          runtime = undefined as never;
          agent = undefined as never;
          work = undefined;
          preparation = undefined;
          compacting = false;
          await retired.dispose();
          offSkillErrors();
          sessionLogs.release(log);
          session = next;
          ({ log, sessionFile } = next);
          sessions = openTasks(log);
          offSkillErrors = log.subscribe(reportSkillError);
          watchSaving(log);
          inherit =
            target.kind === "resume"
              ? (input) => withResumedSetup(input, boot.config.presets, next.log.events).args
              : (input) => ({ ...input, ...carried });
          effortUnset = unset;
          args = resolveArgs(explicit);
          if (!(await bind(directory))) throw new Error("Session preparation was cancelled.");
          ready = started();
          commands = buildCommands();
          attach();
        } catch (error) {
          // 旧绑定已释放而新绑定不可用:没有会话可继续,结束连接。
          failureCode = 1;
          process.exitCode = 1;
          shutdown.abort();
          throw error;
        }
        // 初始事实已在日志里,连接已重挂;提交入口还在等启动完成,没有请求能先于这些写入。
        callbacks?.seed(log);
        try {
          await runtime.onOperation?.(event);
        } catch (error) {
          console.error(`Operation notification failed: ${detailOf(error)}`);
        }
        return true;
      };
      const buildCommands = () =>
        sessionCommands({
          log,
          agent,
          sessionFile,
          cwd: () => runtime.cwd,
          model: () => ({ id: choice.model, provider: choice.providerName }),
          compacting: () => compacting,
          priceFor,
          childLogs: () => sessions.childLogs().map((child) => child.events),
          effortLevels: () => choice.effortLevels,
          models: () => selectableModels(runtime.settings).map((model) => model.name),
          nextModel: (current) => nextInCycle(args.modelCycle ?? [], runtime.settings, current, 1),
          ready: whenReady,
          replace: replaceSession,
          toolRenderers: () => runtime.toolRenderers,
          exportTheme: () => headlessTheme(args.theme, boot.config.packages, runtime.cwd, args),
          busy: () => current().busy,
          setModel(name) {
            const next = runtime.settings.switchModel(name);
            const refusal = runtime.switchRefusal(next);
            if (refusal) throw new Error(refusal);
            agent.setProvider(next.provider);
            choice = next;
            if (compaction) compaction.window = next.contextWindow;
            return {
              id: next.model,
              provider: next.providerName,
              contextWindow: next.contextWindow,
            };
          },
          changed(key, value) {
            values = setSetting(values, key, value ?? null);
            log.append({
              type: "ext/event",
              at: now(),
              source: "setup",
              kind: "setting",
              payload: { key, value, scope: "session" },
            });
            recordSetup();
          },
          compact: (instructions) => settle(agent.compact(instructions)),
          autoCompaction: () => (compaction?.trigger ?? "threshold") === "threshold",
          setAutoCompaction(enabled) {
            if (!compaction) throw new Error("Compaction is not configured.");
            compaction.trigger = enabled ? "threshold" : "manual";
          },
          invocations: () => invocations(invocable()),
          shell: (command, excludeFromContext) =>
            runShellCommand(
              agent,
              log,
              { command, cwd: runtime.cwd, excludeFromContext },
              {},
              runtime.userShellHandlers,
              args.shellOutput,
            ),
        });
      let commands = buildCommands();
      /** 扩展命令的会话控制;闭包读当前绑定,所以替换后的会话沿用同一份。 */
      const extensionControl: Partial<HostSessionControl> = {
        newSession: (options, origin) => replaced({ kind: "new" }, options, origin),
        switchSession: (file, options, origin) =>
          replaced({ kind: "resume", file }, options, origin),
        fork: (position, options, origin) =>
          replaced(
            { kind: "copy", position: forkPoint(log.events, position).before },
            options,
            origin,
          ),
        async navigateTree(position, options) {
          const { action, direction } = navigationRequest(options);
          const result = await current().navigate(
            action,
            position,
            log,
            { file: resolve(sessionFile), cwd: runtime.cwd },
            undefined,
            direction,
          );
          return { cancelled: result.status !== "accepted" };
        },
      };
      const replaced = async (
        target: Parameters<typeof replaceSession>[0],
        options: Parameters<typeof replacementCallbacks>[0],
        origin: string | undefined,
      ) => {
        const callbacks = replacementCallbacks(options, origin);
        if (!(await replaceSession(target, callbacks))) return { cancelled: true };
        if (options?.withSession) {
          // 与命令入口相同:新会话的启动通知结束、扩展工作获准之后才交出上下文。
          await whenReady();
          agent.allowExtensionWork();
          await callbacks.enter({ host: runtime.extensionHost, control: extensionControl });
        }
        return { cancelled: false };
      };
      // 宿主退役会取消挂起的启动通知；在 startup 完成前就监听 EOF 和 abort。
      await runRpcProtocol({
        input: process.stdin,
        output: wire,
        signal: shutdown.signal,
        subscribe(emit) {
          emitRpc = emit;
          // 一个连接一份界面适配器;断开后未答复的对话按取消结算。
          attach();
          return () => {
            detach();
            emitRpc = undefined;
          };
        },
        uiResponse: (record) => remoteUI.respond(record),
        async submit(type, message, streamingBehavior, images): Promise<InputAdmission> {
          await whenReady();
          const command = type === "prompt" ? extensionCommand(message) : undefined;
          if (command) {
            if (current().busy)
              throw new Error("Work is running; the extension command was not run.");
            agent.allowExtensionWork();
            const host = remoteUI.bind();
            try {
              await command.entry.extension.handler(
                command.arg,
                commandContext({ cwd: runtime.cwd, log }, host.ui, extensionControl),
              );
            } finally {
              host.dispose();
            }
            return { status: "handled" };
          }
          const deliverAs =
            type === "steer" ? "steer" : type === "follow_up" ? "followUp" : streamingBehavior;
          const refs = refAttachments(message, runtime.cwd, reportAttachment);
          return current().submit(message, {
            source: "rpc",
            ...(deliverAs && { deliverAs }),
            ...(type !== "prompt" && { queueOnly: true }),
            ...(images && { images }),
            loadImages: refs.loadImages,
            prepare(text, transformed) {
              if (type === "prompt" && agent.running && !streamingBehavior)
                throw new Error(
                  "Agent is streaming. Specify streamingBehavior to steer or follow up.",
                );
              return refs.attach(invoked(message, text, transformed));
            },
          });
        },
        get commands() {
          return commands;
        },
        async abort() {
          current().interrupt();
          await agent.waitForIdle();
        },
        settled: settle,
        close,
      });
      return;
    }
    await runtime.waitForStartup();
    if (interruption) throw new Error("Run was interrupted during resource discovery.");
    if (fatalDetail) return;
    recordSetup();
    const startIndex = log.events.length;
    onceStart = startIndex;
    const refs = refAttachments(prompt, runtime.cwd, reportAttachment);
    const admission = await work.submit(prompt, {
      source: "once",
      loadImages: refs.loadImages,
      prepare: (text, transformed) => refs.attach(invoked(prompt, text, transformed)),
    });
    if (admission.status === "accepted" && admission.queued)
      throw new Error("One-shot input was queued without starting a turn");
    let outcome: Awaited<ReturnType<Agent["prompt"]>> = "idle";
    if (admission.status === "accepted") outcome = await settle(admission.completion);
    else await settle(Promise.resolve(outcome));
    if (fatalDetail) return;
    // 工具表里补上运行中才连上的服务器,恢复会话时才知道少了什么。
    recordSetup();
    const fresh = log.events.slice(startIndex);
    const last = [...fresh].reverse().find((e) => e.type === "assistant/message");
    const text = last?.type === "assistant/message" ? last.text : "";
    // 回答停在输出上限:已收到的文字照常输出,但不算完成,退出 1。步数与花费上限停下不在此列:
    // 被截断的回答带工具调用时循环会继续,此后停在步数上限的仍按上限算。
    const truncated =
      typeof outcome === "object" &&
      last?.type === "assistant/message" &&
      last.stopReason === "length" &&
      last.toolCalls.length === 0;
    if (truncated) process.exitCode = 1;
    if (args.json) {
      const summary = summarize(fresh, startIndex, text, outcome, sessionFile, choice.model);
      emitResult = () => printSummary({ ...summary, ok: !truncated });
    } else if (!args.events) {
      // 有的供应商只在结束时给出整段回答,没有逐段的文字可写:这里补上。
      if (!whole && !printed) writeReply(text);
      endLine();
    }
    // 答案是在没有这些服务器的情况下给出的。
    for (const { name, state } of runtime.mcp.sources())
      if (state === "connecting")
        console.error(plainDisplayText(`◇ mcp ${name}: still connecting when the run ended`));
    if (typeof outcome === "object" && (truncated || !(args.json || args.events)))
      console.error(`[loop stopped: ${outcome.stopped}]`);
    if (!args.json) console.error(`[session: ${sessionFile}]`);
  }

  /** 日志里的模型名不带供应商前缀；当前模型按所选供应商查价。 */
  function priceFor(model: string) {
    return runtime.settings.priceFor?.(
      model === runtime.choice.model ? `${runtime.choice.providerName}/${model}` : model,
    );
  }

  async function settle(completion: Promise<TurnOutcome>): Promise<TurnOutcome> {
    const failures: unknown[] = [];
    let outcome: TurnOutcome = "idle";
    try {
      outcome = await completion;
    } catch (error) {
      failures.push(error);
    }
    // TaskSessions.waitForIdle 等待根活动、整棵子树及已允许的父后继。
    try {
      await sessions.waitForIdle();
    } catch (error) {
      if (!failures.includes(error)) failures.push(error);
    }
    if (continuationFailure !== undefined && !failures.includes(continuationFailure))
      failures.push(continuationFailure);
    continuationFailure = undefined;
    if (failures.length)
      throw failures.length === 1
        ? failures[0]
        : new AggregateError(failures, failures.map(detailOf).join("\n"));
    return outcome;
  }

  let finalFailure: unknown;
  try {
    await run();
  } catch (error) {
    if (!fatalDetail) {
      finalFailure = error;
    }
    process.exitCode = fatalDetail ? 1 : failureCode;
  } finally {
    try {
      await close();
    } catch (error) {
      process.exitCode ||= 1;
      if (!fatalDetail && finalFailure !== error)
        finalFailure =
          finalFailure === undefined
            ? error
            : new AggregateError(
                [finalFailure, error],
                `${detailOf(finalFailure)}\nShutdown failed: ${detailOf(error)}`,
              );
    }
  }
  // 新建的会话在准备阶段就失败(模板文件、策略模块、扩展参数等):删掉这份只有开头的文件,
  // 不给会话列表留一份 0 请求的会话。与 sdk-default 删自己新建的会话文件同一做法。
  // 不按有没有用户消息判断:instructionsAs user 时项目说明在准备阶段就以用户消息写进了开头。
  if (
    finalFailure !== undefined &&
    failureCode === 2 &&
    log === createdLog &&
    !log.events.some((event) => event.type === "request")
  ) {
    log.recording?.dispose();
    try {
      deleteSession(sessionFile);
    } catch {
      // 删不掉不能盖住原来的错误。
    }
  }
  if (!fatalDetail) {
    if (interruption) {
      const error = new Error(`Run interrupted by ${interruption.signal}`);
      finalFailure =
        finalFailure === undefined
          ? error
          : new AggregateError(
              [finalFailure, error],
              `${detailOf(finalFailure)}\n${error.message}`,
            );
      process.exitCode = interruption.code;
    }
    if (finalFailure !== undefined) {
      endLine();
      if (!rpc && failureCode === 1 && args.json)
        printSummary({
          ok: false,
          error: detailOf(finalFailure),
          // 失败前完成的请求已经计费:计数与用量照报,调用方不必再去读会话文件。
          ...(onceStart !== undefined && counters(log.events.slice(onceStart), onceStart)),
          sessionFile,
          tasks: sessions.runs(),
        });
      else {
        console.error(
          plainDisplayText(
            failureCode === 2
              ? detailOf(finalFailure)
              : `request failed: ${detailOf(finalFailure)}`,
          ),
        );
        // 请求失败也说出会话在哪:可以接着它重试。准备阶段的错误(退出 2)只有原因一行。
        if (!rpc && !args.json && failureCode === 1 && existsSync(sessionFile))
          console.error(`[session: ${sessionFile}]`);
      }
    } else emitResult?.();
  }
  // 运行结束:工作树没有改动就删掉,否则留着;结果打在 stderr,不混进回复。
  if (worktree) console.error(await closeWorktree(worktree));

  /** 本次调用的计数、用量与可选费用估算;成功与失败的摘要共用。 */
  function counters(events: readonly AgentEvent[], startIndex: number) {
    let steps = 0;
    let requests = 0;
    let toolCalls = 0;
    for (const e of events) {
      if (e.type === "request" || e.type === "model/operation") requests++;
      if (e.type === "assistant/message") {
        steps++;
        toolCalls += e.toolCalls.length;
      }
    }
    const totals = usageTotals(events, priceFor, startIndex);
    return {
      steps,
      requests,
      toolCalls,
      retries: events.filter((e) => e.type === "retry").length,
      compactions: events.filter((e) => e.type === "compaction").length,
      usage: {
        inputTokens: totals.inputTokens,
        outputTokens: totals.outputTokens,
        cacheReadTokens: totals.cacheReadTokens,
        cacheWriteTokens: totals.cacheWriteTokens,
      },
      ...(args.showCostEstimate &&
        totals.cost !== undefined && {
          estimatedCostUsd: Number(totals.cost.toFixed(6)),
        }),
      ...(args.showCostEstimate &&
        totals.knownCost !== undefined && {
          knownEstimatedCostUsd: Number(totals.knownCost.toFixed(6)),
        }),
      ...(args.showCostEstimate && { estimatedCostStatus: totals.costStatus }),
    };
  }

  function summarize(
    events: AgentEvent[],
    startIndex: number,
    text: string,
    outcome: Awaited<ReturnType<Agent["prompt"]>>,
    file: string,
    model: string,
  ) {
    let actual: Extract<AgentEvent, { type: "request" }> | undefined;
    for (let index = events.length - 1; index >= 0; index--) {
      const event = events[index];
      if (
        event?.type === "request" &&
        event.reason !== "compaction" &&
        event.reason !== "branch-summary"
      ) {
        actual = event;
        break;
      }
    }
    return {
      ok: true,
      model: actual?.type === "request" ? actual.model : model,
      ...(actual?.type === "request" && actual.provider && { provider: actual.provider }),
      ...(actual?.type === "request" &&
        actual.selectedModel && { selectedModel: actual.selectedModel }),
      outcome: typeof outcome === "string" ? outcome : `stopped:${outcome.stopped}`,
      ...counters(events, startIndex),
      text,
      sessionFile: file,
      tasks: sessions.runs(),
    };
  }
}

/** 仅 CLI 的 RPC 入口接管全局 stdout；子进程内的 console 和直接 write 都不会破坏协议帧。 */
function rpcOutput(): Writable {
  const raw = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  const wire = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      raw(chunk, callback);
    },
  });
  // 客户端断开读端时，Node 同时通知写回调和底层 stdout。统一走协议收尾。
  process.stdout.on("error", (error) => wire.destroy(error));
  return wire;
}
