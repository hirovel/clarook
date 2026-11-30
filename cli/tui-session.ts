import { resolve } from "node:path";
import { loadConfig, type Preset } from "../src/config.js";
import { changeContext, contextView } from "../src/context-edit.js";
import { now } from "../src/events.js";
import { history as sessionHistory } from "../src/history.js";
import { EventLog } from "../src/log.js";
import { deriveMessages } from "../src/messages.js";
import { errorMessage } from "../src/providers/errors.js";
import { recordUnresolvedCalls } from "../src/recovery.js";
import { directoryAt } from "../src/session-directory.js";
import { SessionLogOwner } from "../src/session-log-owner.js";
import type { BeforeOperationEvent } from "../src/session-work.js";
import { isActiveTask, TaskSessions } from "../src/subagent.js";
import { contentText } from "../src/tool-result.js";
import { applyPreset, type CommonArgs, parseCommonArgs, settingsFromArgs } from "./args.js";
import {
  approvalRules,
  type Bootstrap,
  bootstrap,
  noProviderChoice,
  openSession,
  RESERVE,
  resolveApproval,
  sessionsDir,
  systemPromptFor,
} from "./bootstrap.js";
import type { LoadedExtensionModule } from "./extensions.js";
import { applyKeybindings, resolveKeybindings } from "./keybindings.js";
import { McpConnections } from "./mcp/connections.js";
import type { ProjectMcpReview } from "./mcp/trust.js";
import { type ModelChoice, prepareChoice } from "./model-settings.js";
import { themeSources } from "./packages.js";
import { type ProjectExtensionReview, projectSettings } from "./project-trust.js";
import type { DirectoryIssue } from "./session-directory.js";
import { SessionInputs } from "./session-inputs.js";
import { prepareSessionRuntime } from "./session-runtime.js";
import {
  recordSessionSetup,
  restoreSessionSetup,
  type SessionSetup,
  withCurrentDisplay,
} from "./session-setup.js";
import type { ExitState } from "./session-view.js";
import { applyTheme, currentTheme, resolveTheme, type ThemeColors } from "./theme.js";
import { createTuiApp, type TuiApp } from "./tui-app.js";
import type { SessionTarget, SwitchedSession, SwitchHooks } from "./tui-context.js";
import { plainDisplayText, visibleFormatChars, visibleSourceText } from "./tui-format.js";
import { type ApprovalRequest, rememberedAllow } from "./tui-slots.js";
import type { Terminal } from "./ui/index.js";

type Session = ReturnType<typeof openSession> & { sessions: TaskSessions };
type Runtime = NonNullable<Awaited<ReturnType<typeof prepareSessionRuntime>>>;

export async function startTuiSession(options: {
  boot: Bootstrap;
  args: CommonArgs;
  argv?: readonly string[];
  preparedExtensions?: readonly LoadedExtensionModule[];
  session?: ReturnType<typeof openSession>;
  terminal: () => Terminal;
  onExit: () => void;
}) {
  let boot = options.boot;
  const { preparedExtensions } = options;
  let startupArgv = options.argv;
  const entryCwd = process.cwd();
  /** 本次运行里选了“Not now”的仓库根目录;不落盘。 */
  const untrustedRoots = new Set<string>();
  const dir = resolve(entryCwd, sessionsDir(boot.config, entryCwd));
  const connections = new McpConnections();
  const inputs = new Map<string, SessionInputs>();
  // 只有后台执行或未投递报告依赖的旧会话保留所有者;旧root资源在树空闲后释放。
  const retained = new Map<
    string,
    { session: Session; resources: Set<Runtime>; off?: () => void }
  >();
  const retirements = new Set<Promise<void>>();
  const savingObservers = new Map<EventLog, () => void>();
  let approvals = Promise.resolve();
  const logOwner = new SessionLogOwner((log) => {
    savingObservers.get(log)?.();
    savingObservers.delete(log);
  });
  const releaseSessionLog = (log: EventLog) => {
    if (!isCurrentLog(log)) logOwner.release(log);
  };
  const watchSaving = (log: EventLog) => {
    if (savingObservers.has(log) || !log.recording) return;
    let previous: string | undefined;
    const off = log.recording.subscribe(() => {
      const error = log.recording?.error;
      if (error && error !== previous)
        current?.view.note(`Saving failed (${log.path ?? "in memory"}): ${error}`);
      previous = error;
    });
    savingObservers.set(log, off);
  };

  const first = noProviderChoice();
  let switching = false;
  let closed = false;
  let closing: Promise<void> | undefined;
  let failure: string | undefined;
  let exitState: ExitState | undefined;
  let exitRequested = false;
  let exited = false;
  const exit = () => {
    if (exited) return;
    exited = true;
    options.onExit();
  };
  let current: {
    session: Session;
    args: CommonArgs;
    view: TuiApp;
    runtime?: Runtime;
    binding?: { view?: TuiApp };
  };
  let candidate: Session | undefined;
  const isCurrentLog = (log: EventLog) =>
    (current?.session.sessions.logs().includes(log) ?? false) ||
    (candidate?.sessions.logs().includes(log) ?? false) ||
    [...retained.values()].some(({ session }) => session.sessions.logs().includes(log));
  const withSessions = (session: ReturnType<typeof openSession>): Session => ({
    ...session,
    sessions:
      session.log === current?.session.log
        ? current.session.sessions
        : (retained.get(resolve(session.sessionFile))?.session.sessions ??
          new TaskSessions(session.log, logOwner)),
  });
  const open = (args: Pick<CommonArgs, "resume" | "continue">): Session => {
    const opened = openSession(args, dir);
    try {
      return withSessions(opened);
    } catch (error) {
      opened.log.recording?.dispose();
      throw error;
    }
  };
  const adoptSession = (session: Session) => {
    for (const log of session.sessions.logs()) logOwner.adopt(log);
  };
  const requestApproval = (session: Session, request: ApprovalRequest) => {
    const pending = approvals.then(async () => {
      while (!closed && !request.signal?.aborted) {
        // 排队期间前一个审批可能刚记住了规则;与 askApproval 同一判断,含前缀检查与 cwd 之外的那一问。
        if (rememberedAllow(request.rules, request.call, request.cwd)) return true;
        const decision = await current.view.presentApproval({
          ...request,
          why: `Session ${plainDisplayText(session.sessionFile)}\n${request.why}`,
        });
        if (decision !== undefined) return decision;
      }
      return false;
    });
    // 这里只串行使用唯一审批窗口;任何失败仍交原工具,不转成自动批准。
    approvals = pending.then(
      () => {},
      () => {},
    );
    return pending;
  };
  const releaseRetired = (key: string) => {
    const entry = retained.get(key);
    if (!entry || entry.session.sessions.busy) return;
    const resources = [...entry.resources];
    entry.resources.clear();
    const completion = Promise.allSettled(resources.map((runtime) => runtime.dispose())).then(
      (results) => {
        for (const result of results)
          if (result.status === "rejected")
            current.view.note(`Background resource cleanup failed: ${errorMessage(result.reason)}`);
        if (entry.session.sessions.busy || entry.session.sessions.pendingReports) return;
        if (retained.get(key) !== entry) return;
        retained.delete(key);
        entry.off?.();
        for (const log of entry.session.sessions.logs()) releaseSessionLog(log);
      },
    );
    retirements.add(completion);
    void completion.finally(() => retirements.delete(completion));
  };
  const retire = async (old: typeof current) => {
    if (!old.runtime) {
      for (const log of old.session.sessions.logs()) releaseSessionLog(log);
      return;
    }
    if (!old.session.sessions.busy && !old.session.sessions.pendingReports) {
      try {
        await old.runtime.dispose();
      } finally {
        for (const log of old.session.sessions.logs()) releaseSessionLog(log);
      }
      return;
    }
    const key = resolve(old.session.sessionFile);
    let entry = retained.get(key);
    if (!entry) {
      entry = { session: old.session, resources: new Set() };
      retained.set(key, entry);
      entry.off = old.session.sessions.subscribe(() => {
        current.view.refreshTasks();
        releaseRetired(key);
      });
    }
    entry.resources.add(old.runtime);
    for (const log of old.session.sessions.logs()) watchSaving(log);
    releaseRetired(key);
  };
  let trustView: TuiApp | undefined;
  const argsFor = (values: Preset, sourceBoot = boot) =>
    applyPreset(parseCommonArgs([]), {
      ...sourceBoot.config,
      defaults: values,
      presets: {},
      prompt: values.prompt ?? {},
    });
  const defaults = (): SessionSetup => {
    const args = boot.resolve(parseCommonArgs([]));
    const values = {
      ...settingsFromArgs(args),
      extensions: args.extensions,
      model: args.model ?? boot.config.default,
      approval: approvalRules(args, boot.config),
    };
    return { values, tools: [], descriptions: boot.config.toolPrompts?.descriptions ?? {} };
  };
  const prepareView = (
    session: Session,
    args: CommonArgs,
    runtime?: Runtime,
    viewBoot = boot,
  ): (() => TuiApp) => {
    const choice = runtime?.choice ?? first;
    const model = runtime?.model ?? prepareChoice(choice);
    const templates = runtime?.templates.items ?? [];
    let savedInputs: SessionInputs | undefined;
    if (runtime) {
      savedInputs = inputs.get(session.sessionFile);
      if (!savedInputs) {
        savedInputs = new SessionInputs(session.sessionFile, args.saveInputs ?? true);
        inputs.set(session.sessionFile, savedInputs);
      } else if (savedInputs.saving !== (args.saveInputs ?? true))
        savedInputs.configure(args.saveInputs ?? true);
    }
    const snapshot = savedInputs?.read(session.log.events);
    const terminal = options.terminal();
    return () => {
      const view = createTuiApp(
        {
          ...(savedInputs && { inputs: savedInputs }),
          saveInputs: args.saveInputs ?? true,
          terminal,
          cwd: runtime?.cwd ?? directoryAt(session.log.events)?.cwd ?? entryCwd,
          log: session.log,
          sessionLogs: () => session.sessions.logs(),
          tasks: session.sessions,
          requestApproval: (request) => requestApproval(session, request),
          backgroundInOtherSessions: () =>
            [...retained.values()]
              .filter((entry) => entry.session.sessions !== session.sessions)
              .reduce(
                (count, entry) =>
                  count +
                  entry.session.sessions.runs().filter((run) => run.background && isActiveTask(run))
                    .length,
                0,
              ),
          sessionFilesInUse: () =>
            [...logOwner.logs(), ...(candidate?.sessions.logs() ?? [])].flatMap((log) =>
              log.path ? [log.path] : [],
            ),
          provider: model.provider,
          ...(runtime && { resolveModel: runtime.resolveModel }),
          tools: runtime?.tools ?? [],
          compaction: model.compaction ?? {
            strategy: async () => null,
            window: choice.contextWindow,
          },
          ...(args.steeringMode && { steeringMode: args.steeringMode }),
          ...(args.followUpMode && { followUpMode: args.followUpMode }),
          reserveTokens: args.compactionReserve ?? RESERVE,
          info: {
            model: choice.model,
            providerName: choice.providerName,
            sessionFile: session.sessionFile,
            resumed: session.resumed,
            contextWindow: choice.contextWindow,
            ...(choice.capabilitySource && { capabilitySource: choice.capabilitySource }),
            ...(choice.virtual && { virtual: true }),
          },
          settings: {
            ...(runtime?.settings ?? viewBoot.settings),
            // 项目层与 applyPreset 读的是同一个目录,来源说明才和实际生效的值对得上。
            settingLayers: () => ({
              defaults: viewBoot.config.defaults,
              project: projectSettings(process.cwd()),
            }),
          },
          startupSettings: {
            ...settingsFromArgs(args),
            extensions: args.extensions,
            ...(args.systemPromptFile && { systemPromptFile: args.systemPromptFile }),
            ...(args.appendSystemPromptFile && {
              appendSystemPromptFile: args.appendSystemPromptFile,
            }),
          },
          fold: args.fold,
          ...(args.inputErrorPolicy && { inputErrorPolicy: args.inputErrorPolicy }),
          ...(args.lifecycleErrorPolicy && { lifecycleErrorPolicy: args.lifecycleErrorPolicy }),

          ...(args.foldLines !== undefined && { foldLines: args.foldLines }),
          ...(args.imageWidthCells !== undefined && { imageWidthCells: args.imageWidthCells }),
          ...(args.mermaid && { mermaid: args.mermaid }),
          ...(args.animation && { animation: args.animation }),
          ...(args.redraw && { redraw: args.redraw }),
          ...(args.foldSteps !== undefined && { foldSteps: args.foldSteps }),
          ...(args.externalEditor && { externalEditor: args.externalEditor }),
          ...(args.statusStyle && { statusStyle: args.statusStyle }),
          ...(args.statusWidgets && { statusWidgets: args.statusWidgets }),
          showCostEstimate: args.showCostEstimate ?? false,
          ...(args.results && { results: args.results }),
          ...(args.facts && { facts: args.facts }),
          ...(args.planReminder !== undefined && { planReminder: args.planReminder }),
          ...(args.autoRetry !== undefined && { autoRetry: args.autoRetry }),
          ...(args.cacheWarming && { cacheWarming: args.cacheWarming }),
          ...(args.disabledTools && { disabledTools: args.disabledTools }),
          ...(args.mcpReconnect && { mcpReconnect: args.mcpReconnect }),
          ...(args.screen && { screen: args.screen }),
          ...(args.notify && { notify: args.notify }),
          approve: resolveApproval(args, viewBoot.config),
          approvalRules: approvalRules(args, viewBoot.config),
          compactionName: args.compaction,
          ...(args.preservation && { preservationSpec: args.preservation }),
          ...(args.effort && { effort: args.effort }),
          ...(choice.effortLevels && { effortLevels: choice.effortLevels }),
          ...(choice.price && { price: choice.price }),
          ...(runtime
            ? {
                slots: runtime.slots,
                mcp: runtime.mcp,
                mcpPolicy: runtime.mcpPolicy,
                skills: runtime.skills.items,
                resources: runtime.resources,
                commands: runtime.commands,
                inputHandlers: runtime.inputHandlers,
                userShellHandlers: runtime.userShellHandlers,
                cacheWarmingHandlers: runtime.cacheWarmingHandlers,
                beforeOperationHandlers: runtime.beforeOperationHandlers,
                beforeCompaction: runtime.beforeCompaction,
                onCompaction: runtime.onCompaction,
                onRun: runtime.onRun,
                onOperation: runtime.onOperation,
                bindAgent: runtime.bindAgent,
                extensionHost: runtime.extensionHost,
                extensionFlags: runtime.extensionFlags,
                shortcuts: runtime.shortcuts,
                messageRenderers: runtime.messageRenderers,
                entryRenderers: runtime.entryRenderers,
                toolRenderers: runtime.toolRenderers,
                ...(runtime.markdownTransform && { markdownTransform: runtime.markdownTransform }),
                toolPrompts: runtime.toolPrompts,
                ...(runtime.memory && { memory: runtime.memory }),
                ...(choice.unavailable && { unavailable: choice.unavailable }),
                onSetupChange: (setup: SessionSetup) => recordSessionSetup(session.log, setup),
              }
            : {
                readOnlyReason:
                  "History is open for review. Choose /session resume to prepare its setup before running.",
              }),
          templates,
          sessionsDir: dir,
          switchSession: (target, hooks) =>
            switchSession(target, hooks).catch((error) => {
              current.view.note(`Session operation failed: ${errorMessage(error)}`);
              return undefined;
            }),
          onExit: () => {
            if (exitRequested) return;
            exitRequested = true;
            void close()
              .then(exit)
              .catch((error) => {
                exitRequested = false;
                current.view.note(`Could not close: ${errorMessage(error)}`);
              });
          },
        },
        snapshot,
      );
      for (const { message } of runtime?.templates.diagnostics ?? []) view.note(message);
      return view;
    };
  };
  async function prepare(
    session: Session,
    args: CommonArgs,
    options: {
      setup?: SessionSetup;
      boot?: Bootstrap;
      reload?: boolean;
      allowUnavailable?: boolean;
      retainedChoice?: ModelChoice;
      directory?: string;
      argv?: { values: readonly string[]; mode: "interactive" | "history" };
    } = {},
  ) {
    const { setup, allowUnavailable = false, directory } = options;
    const preparedBoot = options.boot ?? boot;
    const binding: { view?: TuiApp } = {};
    const reviewView = () => {
      if (current?.view) return current.view;
      // 审核界面先于会话初始化出现。把空日志交给它,它会落一条没有系统提示词的 session/start,
      // 之后的初始化见到已有开头就跳过,整场会话没有系统提示词。空日志时让它写进一份不保存的日志。
      const reviewed = session.log.events.length ? session : { ...session, log: new EventLog() };
      trustView = prepareView(reviewed, args, undefined, preparedBoot)();
      current = { session, args, view: trustView };
      return trustView;
    };
    const runtime = await prepareSessionRuntime({
      active: () => binding.view?.agent.active ?? false,
      startup: (perform) => {
        if (!binding.view) throw new Error("Session view is not ready for resource discovery.");
        return binding.view.prepareResources(perform);
      },
      onResourcesChanged: () => binding.view?.refreshResources(),
      onProviderChanged: (choice) => {
        binding.view?.refreshModel(choice);
      },
      setActiveTools: (names) => binding.view?.setActiveTools(names),
      requestShutdown: () => binding.view?.requestExit(),
      onContinuationError: (error) => {
        const message = `Session ${session.sessionFile}: continuation failed: ${errorMessage(error)}`;
        if (!closed && current?.view) current.view.note(message);
        else console.error(message);
      },
      boot: preparedBoot,
      args,
      ...(options.reload && { reload: true }),
      ...(options.retainedChoice && { retainedChoice: options.retainedChoice }),
      ...(options.argv && { argv: options.argv }),
      ...(options.argv && preparedExtensions && { preparedExtensions }),
      ...session,
      connections,
      allowUnavailable,
      entryCwd: current?.runtime?.cwd ?? entryCwd,
      ...(directory !== undefined && { directory }),
      ...(!session.resumed &&
        directory === undefined && {
          directory: current?.runtime?.cwd ?? entryCwd,
        }),
      chooseDirectory: (issue: DirectoryIssue) =>
        reviewView().input(
          "Choose session directory",
          [
            issue.kind === "unrecorded"
              ? "No directory is recorded for this session."
              : "The selected session directory is unavailable.",
            ...(issue.detail ? [issue.detail] : []),
            "This choice is saved after preparation. Saved instructions stay unchanged.",
            "Enter a directory or press Esc to keep the current session.",
          ].join("\n"),
          issue.suggested,
        ),
      onChild: (child) => {
        if (binding.view?.agent.active) binding.view.attachChild(child);
      },
      onLog: (log) => {
        logOwner.adopt(log);
        watchSaving(log);
        if (binding.view?.agent.active) binding.view.watchLog(log);
      },
      slots: () => binding.view?.slots(),
      lifecycleErrorPolicy: () =>
        binding.view?.work.lifecycleErrorPolicy ?? args.lifecycleErrorPolicy ?? "continue",
      current: () =>
        binding.view && {
          model: binding.view.preparedModel(),
          choice: binding.view.modelChoice(),
          tools: binding.view.agent.tools,
          agent: binding.view.agent,
        },
      ...(setup?.descriptions && { descriptions: setup.descriptions }),
      confirmProjectExtensions: async (review: ProjectExtensionReview) => {
        const view = reviewView();
        // 仓库根目录、没有项目文件:只问目录本身。
        if (review.paths.length + review.packages.length + review.files.length === 0) {
          // 本次运行里答过“Not now”的目录不再问:重载、换会话、打开子任务都会重新准备会话。
          if (untrustedRoots.has(review.root)) return "skip";
          await view.showText(
            "Folder trust",
            [
              `Root: ${review.cwd}`,
              "This folder is a git repository. git runs programs named in the repository's configuration, so Clarook starts git here only after you trust the folder.",
              "Trusted: read-only git commands run without asking under policy and readonly approval, and the session start reports the branch and whether the working tree is clean.",
              "Remembering this directory also permits its future .clarook extensions, packages, system prompt files, settings and themes. Parent directory trust is not inherited.",
              "Not trusted: everything else works; git commands ask first.",
            ].join("\n"),
          );
          if (closed) return undefined;
          // Esc 等同 Not now:拒绝信任不该让启动失败或丢掉正在准备的会话。
          const chosen = await view.choose("Trust this folder?", [
            { label: "Trust and remember", note: "allow this directory and future versions" },
            { label: "Not now", note: "continue without trust; asked again next time" },
          ]);
          if (chosen === "Trust and remember") return "trust";
          untrustedRoots.add(review.root);
          return "skip";
        }
        await view.showText(
          "Project extensions",
          [
            `Root: ${review.cwd}`,
            "These modules run with Clarook process permissions, including while reading their flag definitions.",
            "Packages declared in .clarook/packages.json load under the same permission; they can carry extension code.",
            "So do .clarook/SYSTEM.md and APPEND_SYSTEM.md (system prompt), settings.json (setting defaults) and themes.",
            "Remembering this directory permits its future extension code versions and package declarations. Parent directory trust is not inherited.",
            "This does not approve project MCP configuration.",
            "",
            ...review.paths.map((path) => `Path: ${path}`),
            ...review.packages.map((source) => `Package: ${source}`),
            ...review.files.map((path) => `Project file: ${path}`),
          ].join("\n"),
        );
        if (closed) return undefined;
        const chosen = await view.choose("Load project extensions?", [
          { label: "Trust and remember", note: "allow this directory and future versions" },
          { label: "Skip project extensions", note: "skip automatic project modules this time" },
          { label: "Cancel", note: "keep the current session" },
        ]);
        return chosen === "Trust and remember"
          ? "trust"
          : chosen === "Skip project extensions"
            ? "skip"
            : undefined;
      },
      confirmProjectMcp: async (review: ProjectMcpReview) => {
        const view = reviewView();
        await view.showText(
          "Project MCP configuration",
          [
            `Source: ${review.file}`,
            "This file can start local processes or contact remote servers when the session connects.",
            "Trust is saved for this project path and this exact file content. Changes require review again.",
            "",
            // 文件内容来自项目:控制字符与改变显示顺序的格式字符写成转义,不交给终端。
            ...review.servers
              .flatMap((server) => [
                server.name,
                ...(server.command ? [`  command: ${server.command}`] : []),
                ...(server.args?.length
                  ? ["  args:", ...server.args.map((arg, index) => `    ${index + 1}. ${arg}`)]
                  : []),
                ...(server.cwd ? [`  cwd: ${server.cwd}`] : []),
                ...(server.url ? [`  url: ${server.url}`] : []),
                ...(server.env?.length ? ["  env:", ...server.env.map((e) => `    ${e}`)] : []),
                ...(server.headers?.length
                  ? ["  headers:", ...server.headers.map((h) => `    ${h}`)]
                  : []),
              ])
              .map((line) => visibleFormatChars(visibleSourceText(line))),
          ].join("\n"),
        );
        const chosen = await view.choose("Connect project MCP servers?", [
          { label: "Trust this version and connect", note: "remember this exact .mcp.json" },
          { label: "Skip project MCP", note: "continue without these servers" },
        ]);
        return chosen === "Trust this version and connect";
      },
    });
    if (!runtime) return;
    return { runtime, binding };
  }
  /** hooks 只由扩展命令给出;返回值在切换成功且带 hooks 时才有。 */
  async function switchSession(
    target: SessionTarget,
    hooks?: SwitchHooks,
  ): Promise<SwitchedSession | undefined> {
    if (closed) return;
    const old = current;
    const view = old.view;
    const reloading = target.kind === "reload";
    if (
      switching ||
      view.work.busy ||
      view.inputReading ||
      (reloading && old.session.sessions.busy)
    ) {
      view.note(
        reloading
          ? "Reload requires the session and its task tree to be idle."
          : view.inputReading
            ? "Finish pasting input before switching sessions."
            : "Interrupt the current turn before switching sessions.",
      );
      return;
    }
    if (reloading && !old.runtime) {
      view.note("Resume this session before reloading resources.");
      return;
    }
    const origin = old.runtime?.cwd ?? entryCwd;
    let directory =
      target.kind === "directory" || target.kind === "resume" ? target.directory : undefined;
    if (target.kind === "directory" && directory === undefined) {
      directory = await view.input(
        "Change session directory",
        "Save a new directory for this session. History and saved instructions stay unchanged.",
        origin,
      );
      if (directory === undefined) return;
    }
    if (
      closed ||
      current !== old ||
      old.view !== view ||
      switching ||
      view.work.busy ||
      view.inputReading
    )
      return;
    // 重载时重读配置里的按键:新界面在创建时按新绑定检查扩展快捷键。配置有错就保留原绑定并说明。
    if (reloading)
      try {
        applyKeybindings(resolveKeybindings(loadConfig().config.keybindings));
      } catch (error) {
        view.note(`Keybindings not reloaded: ${errorMessage(error)}`);
      }
    const position = sessionHistory(old.session.log.events).position;
    const source = reloading
      ? "current"
      : (target.source ?? (target.kind === "new" ? "current" : "history"));
    const base = { current: { file: old.session.sessionFile, cwd: origin } };
    const event: Extract<
      BeforeOperationEvent,
      { action: "new" | "resume" | "directory" | "reload" }
    > =
      target.kind === "reload"
        ? { ...base, action: "reload", target: { source: "current" } }
        : target.kind === "new"
          ? { ...base, action: "new", target: { source } }
          : target.kind === "directory"
            ? {
                ...base,
                action: "directory",
                target: { directory: resolve(origin, directory ?? ""), source },
              }
            : {
                ...base,
                action: "resume",
                target: {
                  file: resolve(origin, target.file),
                  source,
                  ...(directory !== undefined && { directory: resolve(origin, directory) }),
                },
              };
    const checked = await view.work.runOperation(event, {
      validate() {
        if (
          closed ||
          current !== old ||
          old.view !== view ||
          switching ||
          view.inputReading ||
          sessionHistory(old.session.log.events).position !== position ||
          (reloading && old.session.sessions.busy)
        )
          throw new Error("The current session changed; no session switch was applied.");
      },
      accept(selected) {
        // 同步接走预约;此后只有原switching/candidate流程持有资源准备。
        // 与历史导航相同:明确接受导航即撤回旧父自动续跑许可,资源准备不是新工作。
        old.view.agent.pauseBackground();
        switching = true;
        return prepareSwitch(old, selected, hooks);
      },
    });
    if (checked.status === "accepted") return await checked.value;
    if (checked.status === "vetoed") view.note(`Session operation vetoed by ${checked.source}.`);
    return undefined;
  }

  async function prepareSwitch(
    old: typeof current,
    selected: Extract<BeforeOperationEvent, { action: "new" | "resume" | "directory" | "reload" }>,
    hooks?: SwitchHooks,
  ): Promise<SwitchedSession | undefined> {
    // 扩展的 setup 先于基线运行:此时还没有候选日志,放弃时只需交还切换预约。
    if (hooks) {
      let proceed = false;
      try {
        proceed = await hooks.accepted();
      } finally {
        if (!proceed) switching = false;
      }
      if (!proceed) return;
    }
    // hook等待期间的新稿在这里成为基线;原准备阶段的变化检查保持不变。
    const draft = old.view.draft();
    const originalSetup = old.view.setup();
    const setupBefore = JSON.stringify(originalSetup);
    const position = sessionHistory(old.session.log.events).position;
    const source = selected.target.source;
    const reloading = selected.action === "reload";
    const directory =
      selected.action === "directory" || selected.action === "resume"
        ? selected.target.directory
        : undefined;
    const argv = startupArgv;
    startupArgv = undefined;
    const target: SessionTarget =
      selected.action === "reload"
        ? { kind: "reload" }
        : selected.action === "new"
          ? { kind: "new", source }
          : selected.action === "directory"
            ? { kind: "directory", source, directory: selected.target.directory }
            : {
                kind: "resume",
                source,
                file: selected.target.file,
                ...(directory !== undefined && { directory }),
              };
    let prepared: Awaited<ReturnType<typeof prepare>> | undefined;
    try {
      const saved = defaults();
      let session =
        target.kind !== "new"
          ? (() => {
              const file =
                target.kind === "directory" || target.kind === "reload"
                  ? old.session.sessionFile
                  : target.file;
              const live =
                file === resolve(old.session.sessionFile)
                  ? old.session.log
                  : (retained.get(file)?.session.log ?? logOwner.findRetired(file));
              return live
                ? withSessions({ log: live, sessionFile: file, resumed: true })
                : open({ resume: file, continue: false });
            })()
          : undefined;
      candidate = session;
      if (session) adoptSession(session);
      const history =
        source === "history" && session
          ? restoreSessionSetup(session.log.events, saved.values)
          : undefined;
      let setup = history?.setup ?? (source === "defaults" ? saved : originalSetup);
      if (history?.missing.length) {
        const reviewed = await old.view.reviewSetup(setup, history.missing);
        if (!reviewed) return;
        setup = reviewed;
      }
      let initialPreambleTarget: number | undefined;
      while (!closed) {
        const values = withCurrentDisplay(setup.values, originalSetup.values);
        try {
          const preparedBoot = reloading ? bootstrap() : boot;
          let args = argsFor(values, preparedBoot);
          if (reloading && !args.offline) preparedBoot.refreshCatalog();
          const creating = !session;
          if (!session) {
            session = open(args);
            adoptSession(session);
          }
          candidate = session;
          old.view.note(
            reloading
              ? "Reloading resources… Your current session remains available."
              : "Preparing session… Your current session remains available.",
          );
          prepared = await prepare(session, args, {
            setup,
            boot: preparedBoot,
            ...(reloading && { reload: true, retainedChoice: old.view.modelChoice() }),
            ...(directory !== undefined && { directory }),
            ...(argv && {
              argv: { values: argv, mode: source === "history" ? "history" : "interactive" },
            }),
          });
          if (!prepared) return;
          args = prepared.runtime.args;
          initialPreambleTarget ??= prepared.runtime.preambleTarget;
          // 所有可能失败的文件读取都发生在切换之前,不改目标的模型上下文。
          const prompt =
            !reloading && !creating && source !== "history"
              ? systemPromptFor(args, prepared.runtime.cwd, {
                  skillDiscovery: prepared.runtime.skills,
                })
              : undefined;
          const removedTools = setup.tools.filter(
            (name) =>
              !args.disabledTools?.includes(name) &&
              !prepared?.runtime.tools.some((tool) => tool.name === name),
          );
          if (reloading && removedTools.length)
            old.view.note(`Removed capabilities: ${removedTools.join(", ")}`);
          const missingTools = reloading ? [] : removedTools;
          const failed = prepared.runtime.mcp
            .statuses()
            .filter((status) => status.phase !== "ready");
          if (missingTools.length || failed.length) {
            let picked: string | undefined;
            do {
              picked = await old.view.choose("Some capabilities are unavailable", [
                { label: "Review details", note: "show unavailable tools and connections" },
                { label: "Retry", note: "prepare this setup again" },
                { label: "Adjust setup", note: "change model, extensions, or tool switches" },
                {
                  label: "Continue without unavailable tools",
                  note: "explicitly omit these optional capabilities",
                },
                { label: "Cancel", note: "keep the current session" },
              ]);
              if (picked === "Review details") {
                await old.view.showText(
                  "Unavailable capabilities",
                  [...missingTools, ...failed.map((s) => `${s.name}: ${s.error ?? s.phase}`)].join(
                    "\n",
                  ),
                );
              }
            } while (picked === "Review details" && !closed);
            if (picked !== "Continue without unavailable tools") {
              await prepared.runtime.dispose();
              prepared = undefined;
              if (!picked || picked === "Cancel") return;
              if (picked === "Adjust setup") {
                const review = await old.view.reviewSetup(setup, []);
                if (!review) return;
                setup = review;
              }
              continue;
            }
            args.disabledTools = [...new Set([...(args.disabledTools ?? []), ...missingTools])];
          }
          if (
            closed ||
            old.view.work.busy ||
            old.view.inputReading ||
            (!reloading && old.view.draft() !== draft) ||
            JSON.stringify(old.view.setup()) !== setupBefore ||
            (reloading &&
              (old.session.sessions.busy ||
                current !== old ||
                sessionHistory(session.log.events).position !== position))
          ) {
            old.view.note(
              "The current session changed during preparation. Keep working here and retry the switch when ready.",
            );
            return;
          }
          old.view.flushInputs();
          const showView = prepareView(session, args, prepared.runtime, preparedBoot);
          for (const log of [...old.session.sessions.logs(), session.log]) log.recording?.flush();
          // 重载会重画整段对话,所以色板可以在这里换:新界面从头用新色板画。名称或文件有错就保留原色板。
          let previousTheme: ThemeColors | undefined;
          if (reloading)
            try {
              // 显示类设置在重载时沿用当前会话的值;主题例外,取重新读入的配置与预设。
              const { theme: _current, ...withoutTheme } = args;
              const configured = preparedBoot.resolve(withoutTheme).theme;
              const next = resolveTheme(
                configured ?? args.theme ?? "eagle",
                themeSources(preparedBoot.config.packages, undefined, prepared.runtime.cwd),
              );
              previousTheme = currentTheme();
              applyTheme(next);
            } catch (error) {
              old.view.note(`Theme not reloaded: ${errorMessage(error)}`);
            }
          old.view.stop();
          let view: TuiApp | undefined;
          const previousBoot = boot;
          try {
            view = showView();
            prepared.binding.view = view;
            current = { session, args, view, runtime: prepared.runtime, binding: prepared.binding };
            prepared.runtime.activate();
            boot = preparedBoot;
          } catch (error) {
            view?.stop();
            if (previousTheme) applyTheme(previousTheme);
            current = old;
            boot = previousBoot;
            old.view = prepareView(old.session, old.args, old.runtime, previousBoot)();
            if (old.binding) old.binding.view = old.view;
            old.runtime?.activate();
            if (!old.runtime) old.view.setDraft(draft);
            throw error;
          }
          const activatedRuntime = prepared.runtime;
          prepared = undefined;
          try {
            if (prompt) {
              const target = session.log.events.findIndex((e) => e.type === "session/start");
              if (target >= 0)
                changeContext(session.log, {
                  type: "set-system",
                  target,
                  value: prompt.system,
                  note: `Session setup: regenerate prompt from ${source}`,
                });
            }
            if (prompt) {
              const text = prompt.preamble.map((part) => part.text).join("\n\n");
              if (initialPreambleTarget !== undefined) {
                if (!text) {
                  changeContext(session.log, { type: "drop", target: initialPreambleTarget });
                  initialPreambleTarget = undefined;
                } else if (
                  contextView(session.log.events, initialPreambleTarget).fields[0]?.current !== text
                )
                  changeContext(session.log, {
                    type: "edit",
                    target: initialPreambleTarget,
                    field: "content",
                    value: text,
                  });
              } else if (text) {
                const index = session.log.append({ type: "user/message", at: now(), text });
                if (target.kind === "new") initialPreambleTarget = index;
              }
            }
          } catch (error) {
            current.view.note(
              `Session is active, but prompt regeneration failed: ${errorMessage(error)}`,
            );
          }
          // 初始事实(含界面写下的设置快照)已在日志里;同步落下,没有输入能先于这些写入。
          try {
            hooks?.seed(session.log);
          } catch (error) {
            current.view.note(
              `Session is active, but its setup entries were not written: ${errorMessage(error)}`,
            );
          }
          // 先撤回旧宿主入口,再等待新代通知;通知中的异步等待不能延长旧权限。
          const retirement = retire(old).catch((error) =>
            current.view.note(`Previous session cleanup failed: ${errorMessage(error)}`),
          );
          retirements.add(retirement);
          void retirement.finally(() => retirements.delete(retirement));
          await activatedRuntime
            .onOperation(selected)
            .catch((error) =>
              current.view.note(`Operation notification failed: ${errorMessage(error)}`),
            );
          await retirement;
          if (reloading)
            current.view.note(
              "Resources and local ESM extensions reloaded. CommonJS and package dependency changes require restart. Restart also releases old ESM records.",
            );
          if (!hooks || closed || current.view !== view) return;
          // 回调接着在新会话里工作:与命令入口一样先放行扩展工作。
          view.agent.allowExtensionWork();
          return { host: activatedRuntime.extensionHost, control: view.sessionControl() };
        } catch (error) {
          // 新候选尚未接收用户提交;初始化可能已留前导,即使prepare尚未返回也按原事实找回编辑目标。
          if (target.kind === "new" && initialPreambleTarget === undefined) {
            const index = session?.log.events.findIndex((event) => event.type === "user/message");
            if (index !== undefined && index >= 0) initialPreambleTarget = index;
          }
          // 清理拒绝也要进入原错误界面，候选日志由外层 finally 释放。
          const failed = prepared;
          prepared = undefined;
          let preparationError = error;
          try {
            await failed?.runtime.dispose();
          } catch (cleanupError) {
            preparationError = new AggregateError(
              [error, cleanupError],
              `${errorMessage(error)}; cleanup failed: ${errorMessage(cleanupError)}`,
            );
          }
          if (reloading) {
            old.view.note(`Reload failed: ${errorMessage(preparationError)}`);
            return;
          }
          let picked: string | undefined;
          do {
            picked = await old.view.choose("Session preparation failed", [
              { label: "View error", note: errorMessage(preparationError) },
              { label: "Retry", note: "try the selected setup again" },
              { label: "Adjust setup", note: "repair or replace unavailable components" },
              ...(session
                ? [{ label: "View history", note: "read the target without running it" }]
                : []),
              { label: "Cancel", note: "keep the current session and draft" },
            ]);
            if (!picked || picked === "Cancel") return;
            if (picked === "View error")
              await old.view.showText("Preparation error", errorMessage(preparationError));
            if (picked === "View history" && session)
              await old.view.showText(
                "Session history · read only",
                deriveMessages(session.log.events)
                  .map((m) => `${m.role}\n${contentText(m.content, { images: true })}`)
                  .join("\n\n"),
              );
          } while ((picked === "View history" || picked === "View error") && !closed);
          if (picked === "Adjust setup") {
            const reviewed = await old.view.reviewSetup(setup, []);
            if (!reviewed) return;
            setup = reviewed;
          }
        }
      }
    } finally {
      // 资源、日志和切换标志各自收尾，一项失败不能跳过后面的释放。
      try {
        try {
          await prepared?.runtime.dispose();
        } finally {
          const abandoned = candidate;
          candidate = undefined;
          if (abandoned) for (const log of abandoned.sessions.logs()) releaseSessionLog(log);
        }
      } finally {
        switching = false;
      }
    }
  }
  function close(reason?: string): Promise<void> {
    if (reason) {
      failure ??= reason;
      if (exitState) {
        exitState.failure = failure;
        current.view.setExitState(exitState);
      }
    }
    if (closing) return closing;
    if (closed) return Promise.resolve();
    closed = true;
    const { view, session, runtime } = current;
    const owners = () => [
      ...new Set([
        session.sessions,
        ...[...retained.values()].map((entry) => entry.session.sessions),
      ]),
    ];
    const logs = () => logOwner.logs();
    let forced = false;
    let finishForce!: () => void;
    const forceDone = new Promise<void>((resolve) => {
      finishForce = resolve;
    });
    const state: ExitState = {
      phase: "stopping",
      ...(failure && { failure }),
      force: () => {
        if (forced) return;
        try {
          view.flushInputs();
          session.log.append({
            type: "session/exit",
            at: now(),
            phase: state.phase,
            ...((failure || state.error) && {
              error: [failure, state.error].filter(Boolean).join("\n\n"),
            }),
          });
          recordUnresolvedCalls(session.log, "exit");
          for (const log of logs()) log.recording?.flush();
          view.stop();
          for (const log of logs()) {
            if (log.recording?.error)
              console.error(
                `Unsaved session data may be lost: ${log.path}: ${log.recording.error}`,
              );
          }
        } catch (error) {
          state.error = errorMessage(error);
          view.setExitState(state);
          return;
        }
        forced = true;
        finishForce();
        // 强制退出由宿主终止进程,不等待可能失去响应的工具或扩展清理。
        exit();
      },
    };
    exitState = state;
    // 致命异常当场锁定输入,不等保存或异步收尾后才阻止新的提交。
    if (failure) view.setExitState(state);
    const persist = async (action: () => void, wait = false) => {
      while (!forced) {
        try {
          action();
          delete state.error;
          delete state.retry;
          return;
        } catch (error) {
          if (!failure && !wait) throw error;
          state.error = error instanceof Error ? error.message : String(error);
          const retry = new Promise<void>((resolve) => {
            state.retry = () => {
              delete state.retry;
              resolve();
            };
          });
          view.setExitState(state);
          await Promise.race([retry, forceDone]);
        }
      }
    };
    const graceful = Promise.resolve().then(async () => {
      await persist(() => {
        // interrupt 即使写入失败也投递取消;此后才能等待磁盘修复。
        view.work.interrupt();
        for (const owner of owners()) owner.stopAll();
        view.flushInputs();
      });
      if (forced) return;
      view.setExitState(state);
      await view.work.waitForIdle().catch(() => {});
      await Promise.allSettled(owners().map((owner) => owner.waitForIdle()));
      if (forced) return;
      await persist(() => view.flushInputs());
      if (forced) return;
      state.phase = "cleanup";
      delete state.error;
      view.setExitState(state);
      // 扩展清理卡住时,连接清理仍可独立完成;界面保持可操作。
      const resources = new Set([
        ...(runtime ? [runtime] : []),
        ...[...retained.values()].flatMap((entry) => [...entry.resources]),
      ]);
      const results = await Promise.allSettled([
        ...[...resources].map((resource) => resource.dispose()),
        ...retirements,
      ]);
      const connectionResult = await Promise.allSettled([connections.close()]);
      results.push(...connectionResult);
      if (forced) return;
      await persist(() => logOwner.flush(), true);
      if (forced) return;
      const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
      try {
        if (errors.length) {
          const detail = (error: unknown): string =>
            error instanceof AggregateError
              ? `${error.message}\n${error.errors.map(detail).join("\n")}`
              : error instanceof Error
                ? error.message
                : String(error);
          throw new AggregateError(errors, errors.map(detail).join("\n"));
        }
        view.stop();
        for (const entry of retained.values()) entry.off?.();
        retained.clear();
        for (const off of savingObservers.values()) off();
        savingObservers.clear();
        logOwner.close();
      } catch (error) {
        state.error = errorMessage(error);
        view.setExitState(state);
        await forceDone;
      }
    });
    closing = Promise.race([graceful, forceDone]).catch((error) => {
      // 致命异常的收尾再失败交给宿主兜底,不能恢复可提交的主界面。
      if (failure) throw error;
      closed = false;
      closing = undefined;
      exitState = undefined;
      view.setExitState();
      throw error;
    });
    return closing;
  }
  const session = options.session ? withSessions(options.session) : open(options.args);
  if (session.resumed) {
    try {
      current = { session, args: options.args, view: prepareView(session, options.args)() };
    } catch (error) {
      if (!options.session) session.log.recording?.dispose();
      throw error;
    }
    adoptSession(session);
    void switchSession({ kind: "resume", file: session.sessionFile }).catch((error) =>
      current.view.note(errorMessage(error)),
    );
  } else {
    const failStartup = async (
      error: unknown,
      runtime?: Runtime,
      view?: TuiApp,
    ): Promise<never> => {
      const cleanupErrors: unknown[] = [];
      try {
        view?.stop();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      try {
        trustView?.stop();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      if (runtime) {
        try {
          await runtime.dispose();
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
      }
      try {
        await connections.close();
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
      for (const log of session.sessions.logs()) {
        if (log !== options.session?.log) log.recording?.dispose();
      }
      if (cleanupErrors.length)
        throw new AggregateError([error, ...cleanupErrors], "Session startup and cleanup failed");
      throw error;
    };
    let ready: Awaited<ReturnType<typeof prepare>>;
    try {
      ready = await prepare(session, options.args, {
        allowUnavailable: true,
        ...(startupArgv && { argv: { values: startupArgv, mode: "interactive" } }),
      });
      if (!ready) throw new Error("Session preparation cancelled.");
    } catch (error) {
      return failStartup(error);
    }
    let view: TuiApp | undefined;
    try {
      trustView?.stop();
      if (closed) throw new Error("Session closed during resource preparation");
      startupArgv = undefined;
      view = prepareView(session, ready.runtime.args, ready.runtime)();
      ready.binding.view = view;
      current = {
        session,
        args: ready.runtime.args,
        view,
        runtime: ready.runtime,
        binding: ready.binding,
      };
      ready.runtime.activate();
      adoptSession(session);
    } catch (error) {
      return failStartup(error, ready.runtime, view);
    }
  }
  return { app: () => current.view, switchSession, close, file: () => current.session.sessionFile };
}
