import { basename, resolve } from "node:path";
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
import { ownsTool } from "../src/tool-sources.js";
import {
  applyPreset,
  type CommonArgs,
  parseCommonArgs,
  settingsFromArgs,
  userSettings,
} from "./args.js";
import {
  type Bootstrap,
  bootstrap,
  noProviderChoice,
  openSession,
  sessionsDir,
  systemPromptFor,
} from "./bootstrap.js";
import type { LoadedExtensionModule } from "./extensions.js";
import { applyKeybindings, resolveKeybindings } from "./keybindings.js";
import type { McpServerStatus } from "./mcp/bridge.js";
import { McpConnections } from "./mcp/connections.js";
import { type ModelChoice, prepareChoice } from "./model-settings.js";
import { themeSources } from "./packages.js";
import {
  APPEND_SYSTEM_FILE,
  type ProjectExtensionReview,
  projectFiles,
  projectSettings,
  projectTrustKey,
  SYSTEM_FILE,
} from "./project-trust.js";
import { firstRunModel } from "./provider-registry.js";
import type { DirectoryIssue } from "./session-directory.js";
import { SessionInputs } from "./session-inputs.js";
import { prepareSessionRuntime } from "./session-runtime.js";
import {
  explicitResumedArgs,
  recordSessionSetup,
  restoreSessionSetup,
  type SessionSetup,
  withCurrentDisplay,
  withExplicitResumed,
} from "./session-setup.js";
import type { ExitState } from "./session-view.js";
import { applyTheme, c, currentTheme, resolveTheme, type ThemeColors } from "./theme.js";
import { createTuiApp, type TuiApp } from "./tui-app.js";
import type { SessionTarget, SwitchedSession, SwitchHooks } from "./tui-context.js";
import { failed, oneLine, plainDisplayText, said } from "./tui-format.js";
import { isViewportTUI, type Terminal } from "./ui/index.js";

type Session = ReturnType<typeof openSession> & { sessions: TaskSessions };
type Runtime = NonNullable<Awaited<ReturnType<typeof prepareSessionRuntime>>>;

const READ_ONLY =
  "History is open for review. Choose /session resume to prepare its setup before running.";

/** /trust 成功之后的回执:目录,以及哪一样没有跟着生效。会话的系统提示词是记下的事实,重载不改它。 */
function trustedNote(cwd: string): string {
  const prompts = projectFiles(cwd).filter((path) =>
    [SYSTEM_FILE, APPEND_SYSTEM_FILE].includes(basename(path)),
  );
  return [
    said(`Trusted ${plainDisplayText(cwd)}. Its project resources are in use now.`),
    ...(prompts.length
      ? [
          c.subtle(
            `  This session keeps its saved instructions; ${prompts.map((path) => basename(path)).join(" and ")} ${prompts.length > 1 ? "apply" : "applies"} to new sessions.`,
          ),
        ]
      : []),
  ].join("\n");
}

/** 换会话时有工具或连接用不了:返回选中的那一行,取消是 undefined;“Review details”看完接着问。 */
async function chooseUnavailable(
  view: TuiApp,
  {
    missingTools,
    unavailable,
    searchTools,
    closed,
  }: {
    missingTools: readonly string[];
    unavailable: readonly McpServerStatus[];
    searchTools: boolean;
    closed: () => boolean;
  },
): Promise<string | undefined> {
  let picked: string | undefined;
  do {
    picked = await view.choose("Some capabilities are unavailable", [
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
      // grep 与 glob 现在要开 searchTools 才提供:旧会话记着它们,只列名字看不出怎么找回来。
      const search = searchTools
        ? []
        : missingTools.filter((name) => name === "grep" || name === "glob");
      await view.showText(
        "Unavailable capabilities",
        [
          ...missingTools,
          ...unavailable.map((s) => `${s.name}: ${s.error ?? s.phase}`),
          ...(search.length
            ? [
                `${search.join(" and ")} ${search.length > 1 ? "are" : "is"} offered only with searchTools on: turn it on in /settings or set "searchTools": true under defaults in the config, then start again.`,
              ]
            : []),
        ].join("\n"),
      );
    }
  } while (picked === "Review details" && !closed());
  return picked;
}

/**
 * 换来的会话按当前设置重写系统提示词与开头的前导消息;都记成上下文改动,原事件不动。
 * preambleTarget 是会话开头那条前导消息的下标,没有就是 undefined。
 */
function regeneratePrompt(
  log: EventLog,
  prompt: ReturnType<typeof systemPromptFor>,
  preambleTarget: number | undefined,
  source: string,
): void {
  const target = log.events.findIndex((e) => e.type === "session/start");
  if (target >= 0)
    changeContext(log, {
      type: "set-system",
      target,
      value: prompt.system,
      note: `Session setup: regenerate prompt from ${source}`,
    });
  const text = prompt.preamble.map((part) => part.text).join("\n\n");
  if (preambleTarget === undefined) {
    if (text) log.append({ type: "user/message", at: now(), text });
  } else if (!text) changeContext(log, { type: "drop", target: preambleTarget });
  else if (contextView(log.events, preambleTarget).fields[0]?.current !== text)
    changeContext(log, { type: "edit", target: preambleTarget, field: "content", value: text });
}

/** 新会话没准备好:返回选中的那一行,取消是 undefined;看错误与看历史之后接着问。 */
async function choosePreparationFailed(
  view: TuiApp,
  error: string,
  log: EventLog | undefined,
  closed: () => boolean,
): Promise<string | undefined> {
  let picked: string | undefined;
  do {
    picked = await view.choose("Session preparation failed", [
      { label: "View error", note: error },
      { label: "Retry", note: "try the selected setup again" },
      { label: "Adjust setup", note: "repair or replace unavailable components" },
      ...(log ? [{ label: "View history", note: "read the target without running it" }] : []),
      { label: "Cancel", note: "keep the current session and draft" },
    ]);
    if (picked === "View error") await view.showText("Preparation error", error);
    if (picked === "View history" && log)
      await view.showText(
        "Session history · read only",
        deriveMessages(log.events)
          .map((m) => `${m.role}\n${contentText(m.content, { images: true })}`)
          .join("\n\n"),
      );
  } while ((picked === "View history" || picked === "View error") && !closed());
  return picked;
}

export async function startTuiSession(options: {
  boot: Bootstrap;
  args: CommonArgs;
  argv?: readonly string[];
  preparedExtensions?: readonly LoadedExtensionModule[];
  session?: ReturnType<typeof openSession>;
  terminal: () => Terminal;
  /** error:恢复的会话画不出来,启动没有完成。 */
  onExit: (error?: string) => void;
  /** --worktree 的工作树:头部显示它的名字与分支。 */
  worktree?: { name: string; branch: string; dir: string };
}) {
  let boot = options.boot;
  const { preparedExtensions } = options;
  let startupArgv = options.argv;
  const entryCwd = process.cwd();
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
        current?.view.note(failed(`Saving failed (${log.path ?? "in memory"}): ${error}`));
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
  const exit = (error?: string) => {
    if (exited) return;
    exited = true;
    options.onExit(error);
  };
  /** 恢复的会话画不出来:收尾之后把原因交给入口。 */
  const failStart = (error: unknown) => {
    const leave = () => exit(errorMessage(error));
    void close().then(leave, leave);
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
    const opened = openSession(args, dir, process.cwd(), true);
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
  const releaseRetired = (key: string) => {
    const entry = retained.get(key);
    if (!entry || entry.session.sessions.busy) return;
    const resources = [...entry.resources];
    entry.resources.clear();
    const completion = Promise.allSettled(resources.map((runtime) => runtime.dispose())).then(
      (results) => {
        for (const result of results)
          if (result.status === "rejected")
            current.view.note(
              failed(`Background resource cleanup failed: ${errorMessage(result.reason)}`),
            );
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
  // --trust / --no-trust 管整次运行:换会话、重载时重新解析的参数也带上它。
  // --trust 只指启动的目录:换到别的目录时,那个目录走记住的许可、projectTrust 或询问。
  // 会话中用 /trust 批准之后,--no-trust 不再管用:那是用户看过清单之后更晚的决定。
  let runTrust = options.args.trust;
  const runTrustRoot = runTrust
    ? (options.args.trustRoot ?? projectTrustKey(process.cwd()))
    : undefined;
  const runArgs = () => ({
    ...parseCommonArgs([]),
    ...(runTrust !== undefined && { trust: runTrust }),
    ...(runTrustRoot !== undefined && { trustRoot: runTrustRoot }),
  });
  const argsFor = (values: Preset, sourceBoot = boot, explicit: Partial<CommonArgs> = {}) =>
    applyPreset(
      { ...runArgs(), ...explicit },
      {
        ...sourceBoot.config,
        defaults: values,
        presets: {},
        prompt: values.prompt ?? {},
      },
    );
  const themeFor = (args: CommonArgs, cwd: string, sourceBoot = boot, name = args.theme) =>
    resolveTheme(
      name ?? args.theme ?? "eagle",
      themeSources(sourceBoot.config.packages, undefined, cwd, args),
    );
  const defaults = (): SessionSetup => {
    const args = boot.resolve(runArgs());
    // 新会话与换会话的起点是用户自己的设置;项目层只在目标目录受信时由那次准备再给。
    // 会话开着时问它的登记簿:扩展也可能登记了供应商。
    const registry = current?.runtime?.registry;
    const start = registry ? registry.startModel() : firstRunModel(boot.config);
    const model = args.model ?? start?.model ?? boot.config.default;
    const values = { ...userSettings(args), model };
    return { values, tools: [], descriptions: boot.config.toolPrompts?.descriptions ?? {} };
  };
  const prepareView = (
    session: Session,
    args: CommonArgs,
    runtime?: Runtime,
    viewBoot = boot,
    preview?: (error: unknown) => void,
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
          ...(preview && { preview }),
          terminal,
          ...(options.worktree && { worktree: options.worktree }),
          cwd: runtime?.cwd ?? directoryAt(session.log.events)?.cwd ?? entryCwd,
          startedIn: entryCwd,
          log: session.log,
          sessionLogs: () => session.sessions.logs(),
          tasks: session.sessions,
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
              project: projectSettings(process.cwd(), args),
            }),
          },
          startupSettings: settingsFromArgs(args),
          projectTrust: {
            ...(args.trust !== undefined && { trust: args.trust }),
            ...(args.trustRoot !== undefined && { trustRoot: args.trustRoot }),
            ...(args.projectTrust !== undefined && { projectTrust: args.projectTrust }),
          },
          ...(args.withoutProject && { withoutProject: args.withoutProject }),
          fold: args.fold,
          ...(args.inputErrorPolicy && { inputErrorPolicy: args.inputErrorPolicy }),
          ...(args.lifecycleErrorPolicy && { lifecycleErrorPolicy: args.lifecycleErrorPolicy }),

          ...(args.foldLines !== undefined && { foldLines: args.foldLines }),
          ...(args.shellOutput !== undefined && { shellOutput: args.shellOutput }),
          ...(args.imageWidthCells !== undefined && { imageWidthCells: args.imageWidthCells }),
          ...(args.mermaid && { mermaid: args.mermaid }),
          ...(args.animation && { animation: args.animation }),
          ...(args.redraw && { redraw: args.redraw }),
          ...(args.foldSteps !== undefined && { foldSteps: args.foldSteps }),
          ...(args.externalEditor && { externalEditor: args.externalEditor }),
          ...(args.doubleEscape && { doubleEscape: args.doubleEscape }),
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
          ...(args.modelCycle && { modelCycle: args.modelCycle }),
          ...(args.screen && { screen: args.screen }),
          ...(args.notify && { notify: args.notify }),
          compactionName: args.compaction,
          ...(args.preservation && { preservationSpec: args.preservation }),
          ...(args.effort && { effort: args.effort }),
          ...(choice.effortLevels && { effortLevels: choice.effortLevels }),
          ...(choice.price && { price: choice.price }),
          ...(runtime
            ? {
                slots: runtime.slots,
                priceOf: runtime.priceOf,
                switchRefusal: runtime.switchRefusal,
                parts: runtime.parts,
                mcp: runtime.mcp,
                mcpPolicy: runtime.mcpPolicy,
                skills: runtime.skills.items,
                resources: runtime.resources,
                commands: runtime.commands,
                inputHandlers: runtime.inputHandlers,
                userShellHandlers: runtime.userShellHandlers,
                cacheWarmingHandlers: runtime.cacheWarmingHandlers,
                review: runtime.review,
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
                readOnlyReason: READ_ONLY,
              }),
          templates,
          sessionsDir: dir,
          switchSession: (target, hooks) =>
            switchSession(target, hooks).catch((error) => {
              current.view.note(failed(`Session operation failed: ${errorMessage(error)}`));
              return undefined;
            }),
          onExit: () => {
            if (exitRequested) return;
            exitRequested = true;
            void close()
              .then(() => exit())
              .catch((error) => {
                exitRequested = false;
                current.view.note(failed(`Could not close: ${errorMessage(error)}`));
              });
          },
        },
        snapshot,
      );
      if (runtime?.choice.startNotice) view.note(said(runtime.choice.startNotice));
      for (const { message } of runtime?.templates.diagnostics ?? [])
        view.note(said(oneLine(message)));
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
      /** /trust:一定审核。 */
      review?: boolean;
      /** 批准之后用它重新解析参数。 */
      resolveTrusted?: () => CommonArgs;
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
        if (!closed && current?.view) current.view.note(failed(message));
        else console.error(message);
      },
      boot: preparedBoot,
      args,
      ...(options.reload && { reload: true }),
      ...(options.review && { review: true }),
      ...(options.resolveTrusted && { resolveTrusted: options.resolveTrusted }),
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
      // 换走的会话里还在跑的子 agent 也可能要输入:它的界面已经停下,答取消。
      askUser: async (request, signal) =>
        (await binding.view?.askUser(request, signal)) ?? { action: "cancel" },
      ...(setup?.descriptions && { descriptions: setup.descriptions }),
      confirmProjectExtensions: async (review: ProjectExtensionReview) => {
        const view = reviewView();
        await view.showText(
          "Project extensions",
          [
            `Root: ${oneLine(review.cwd)}`,
            "These modules run with Clarook process permissions, including while reading their flag definitions.",
            "Packages declared in .clarook/packages.json load under the same permission; they can carry extension code.",
            "So do .clarook/SYSTEM.md and APPEND_SYSTEM.md (system prompt), settings.json (setting defaults) and themes.",
            "Trusting this directory also lets its .mcp.json start local commands or contact remote servers. When it is the root of a git repository, /diff and /review may run git in it.",
            "Remembering this directory permits its future extension code versions, package declarations and .mcp.json edits. Parent directory trust is not inherited.",
            "",
            ...(review.paths.length || review.packages.length || review.files.length || review.mcp
              ? []
              : [
                  "Nothing here needs trust now. What is added later loads without another review.",
                ]),
            // 路径与文件内容都来自项目:每个值占一行,换行、控制字符与改变显示顺序的字符写成转义,不能冒充别的条目。
            ...[
              ...review.paths.map((path) => `Path: ${path}`),
              ...review.packages.map((source) => `Package: ${source}`),
              ...review.files.map((path) => `Project file: ${path}`),
              ...(review.mcp
                ? [
                    `MCP servers: ${review.mcp.file}`,
                    ...review.mcp.servers.flatMap((server) => [
                      `  ${server.name}`,
                      ...(server.command ? [`    command: ${server.command}`] : []),
                      ...(server.args?.length
                        ? [
                            "    args:",
                            ...server.args.map((arg, index) => `      ${index + 1}. ${arg}`),
                          ]
                        : []),
                      ...(server.cwd ? [`    cwd: ${server.cwd}`] : []),
                      ...(server.url ? [`    url: ${server.url}`] : []),
                      ...(server.env?.length
                        ? ["    env:", ...server.env.map((e) => `      ${e}`)]
                        : []),
                      ...(server.headers?.length
                        ? ["    headers:", ...server.headers.map((h) => `      ${h}`)]
                        : []),
                      ...(server.oauth?.length
                        ? ["    oauth:", ...server.oauth.map((o) => `      ${o}`)]
                        : []),
                    ]),
                  ]
                : []),
            ].map(oneLine),
          ].join("\n"),
          "permission",
        );
        if (closed) return undefined;
        const chosen = await view.choose(
          "Load project extensions?",
          [
            { label: "Trust and remember", note: "allow this directory and future versions" },
            {
              label: "Skip project extensions",
              note: "skip project modules, settings and MCP servers this time",
            },
            { label: "Cancel", note: "keep the current session" },
          ],
          "permission",
        );
        if (chosen === "Trust and remember") return "trust";
        // /trust 没有批准就什么都不变:跳过与取消一样,不必为此重载一遍。
        if (options.review) view.note(said("Not trusted. Nothing changed."));
        else if (chosen === "Skip project extensions") return "skip";
        return undefined;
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
    const trusting = target.kind === "reload" && target.trust === true;
    if (
      switching ||
      view.work.busy ||
      view.inputReading ||
      (reloading && old.session.sessions.busy)
    ) {
      view.note(
        failed(
          reloading
            ? `${trusting ? "/trust reloads the session. " : ""}Reload requires the session and its task tree to be idle.`
            : view.inputReading
              ? "Finish pasting input before switching sessions."
              : "Interrupt the current turn before switching sessions.",
        ),
      );
      return;
    }
    if (reloading && !old.runtime) {
      view.note(failed("Resume this session before reloading resources."));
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
        view.note(failed(`Keybindings not reloaded: ${errorMessage(error)}`));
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
        return prepareSwitch(old, selected, hooks, trusting);
      },
    });
    if (checked.status === "accepted") return await checked.value;
    if (checked.status === "vetoed")
      view.note(said(`Session operation vetoed by ${checked.source}.`));
    return undefined;
  }

  async function prepareSwitch(
    old: typeof current,
    selected: Extract<BeforeOperationEvent, { action: "new" | "resume" | "directory" | "reload" }>,
    hooks?: SwitchHooks,
    trusting = false,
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
    // 工具表不算:服务器随时可能连上,那不是用户改了设置;用户的开关在 values 里。
    const comparable = ({ tools: _, ...setup }: SessionSetup) => JSON.stringify(setup);
    const setupBefore = comparable(originalSetup);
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
    /** 这次准备里已经批准并记下;/trust 之后不再审,没换成会话时要说明许可已经存了。 */
    let trusted = false;
    let switched = false;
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
      const restored =
        source === "history" && session
          ? restoreSessionSetup(session.log.events, saved.values)
          : undefined;
      // 启动时的恢复(-c、--resume FILE):命令行这一次明确给出的模型、强度等盖过会话记录,与 once 相同。
      const given =
        restored && argv ? parseCommonArgs([...argv], { deferUnknown: true }) : undefined;
      const history =
        restored && given ? withExplicitResumed(restored, given, boot.config.presets) : restored;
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
          const resolveArgs = () =>
            argsFor(
              values,
              preparedBoot,
              given &&
                explicitResumedArgs(given, preparedBoot.resolve, boot.config.presets, setup.values),
            );
          let args = resolveArgs();
          if (reloading && !args.offline) preparedBoot.refreshCatalog();
          const creating = !session;
          if (!session) {
            session = open(args);
            adoptSession(session);
          }
          candidate = session;
          old.view.note(
            said(
              reloading
                ? "Reloading resources… Your current session remains available."
                : "Preparing session… Your current session remains available.",
            ),
          );
          prepared = await prepare(session, args, {
            setup,
            boot: preparedBoot,
            ...(reloading && { reload: true, retainedChoice: old.view.modelChoice() }),
            ...(trusting && !trusted && { review: true }),
            resolveTrusted: () => {
              trusted = true;
              if (runTrust === false) runTrust = undefined;
              return resolveArgs();
            },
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
          const connecting = prepared.runtime.mcp
            .sources()
            .filter((source) => source.state === "connecting");
          const removedTools = setup.tools.filter(
            (name) =>
              !args.disabledTools?.includes(name) &&
              !prepared?.runtime.tools.some((tool) => tool.name === name) &&
              // 还在连接的服务器,工具只是没到。
              !connecting.some((source) => ownsTool(source, name)),
          );
          if (reloading && removedTools.length)
            old.view.note(said(`Removed capabilities: ${removedTools.join(", ")}`));
          const missingTools = reloading ? [] : removedTools;
          const unavailable = prepared.runtime.mcp
            .statuses()
            .filter((status) => status.phase !== "ready" && status.phase !== "starting");
          if (missingTools.length || unavailable.length) {
            const picked = await chooseUnavailable(old.view, {
              missingTools,
              unavailable,
              searchTools: args.searchTools ?? false,
              closed: () => closed,
            });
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
            comparable(old.view.setup()) !== setupBefore ||
            (reloading &&
              (old.session.sessions.busy ||
                current !== old ||
                sessionHistory(session.log.events).position !== position))
          ) {
            old.view.note(
              failed(
                "The current session changed during preparation. Keep working here and retry the switch when ready.",
              ),
            );
            return;
          }
          old.view.flushInputs();
          const showView = prepareView(session, args, prepared.runtime, preparedBoot);
          for (const log of [...old.session.sessions.logs(), session.log]) log.recording?.flush();
          // 重载会重画整段对话,所以色板可以在这里换:新界面从头用新色板画。名称或文件有错就保留原色板。
          let previousTheme: ThemeColors | undefined;
          // 换会话途中批准了信任也在这里换:项目设置可能选了另一个主题。
          if (reloading || trusted)
            try {
              // 显示类设置在重载时沿用当前会话的值;主题例外,取重新读入的配置与预设。
              const { theme: _current, ...withoutTheme } = args;
              const configured = reloading ? preparedBoot.resolve(withoutTheme).theme : undefined;
              const next = themeFor(args, prepared.runtime.cwd, preparedBoot, configured);
              previousTheme = currentTheme();
              applyTheme(next);
            } catch (error) {
              old.view.note(failed(`Theme not reloaded: ${errorMessage(error)}`));
            }
          // 只读视图换成同一个会话准备好的视图(启动恢复):内容马上由新视图整屏重画,不再抄进终端回滚。
          // 全屏模式下同一会话重载也一样;换到别的会话时照旧抄一份。
          const sameHistory =
            // --resume 给的可以是相对路径,准备好的那份总是绝对路径。
            resolve(old.session.sessionFile) === resolve(session.sessionFile) &&
            (!old.runtime || (reloading && isViewportTUI(old.view.tui)));
          old.view.stop(sameHistory ? { preserveScreen: true } : undefined);
          let view: TuiApp | undefined;
          const previousBoot = boot;
          try {
            view = showView();
            // 当场画第一帧:新会话画不出来就在这里报,还退得回去;等下一拍才画,出错就是整个界面退出。
            view.tui.renderNow();
            prepared.binding.view = view;
            current = { session, args, view, runtime: prepared.runtime, binding: prepared.binding };
            prepared.runtime.activate();
            const kept = source === "current" ? old.view.lateTools.names() : undefined;
            if (kept) view.lateTools.only(kept);
            boot = preparedBoot;
            switched = true;
          } catch (error) {
            view?.stop({ preserveScreen: true });
            if (previousTheme) applyTheme(previousTheme);
            current = old;
            boot = previousBoot;
            try {
              old.view = prepareView(old.session, old.args, old.runtime, previousBoot)();
              old.view.tui.renderNow();
            } catch {
              // 启动时原来的界面画的就是这份会话:没有界面可退回。
              failStart(error);
              return;
            }
            if (old.binding) old.binding.view = old.view;
            old.runtime?.activate();
            if (!old.runtime) old.view.setDraft(draft);
            throw error;
          }
          const activatedRuntime = prepared.runtime;
          prepared = undefined;
          try {
            if (prompt) regeneratePrompt(session.log, prompt, initialPreambleTarget, source);
          } catch (error) {
            current.view.note(
              failed(`Session is active, but prompt regeneration failed: ${errorMessage(error)}`),
            );
          }
          // 初始事实(含界面写下的设置快照)已在日志里;同步落下,没有输入能先于这些写入。
          try {
            hooks?.seed(session.log);
          } catch (error) {
            current.view.note(
              failed(
                `Session is active, but its setup entries were not written: ${errorMessage(error)}`,
              ),
            );
          }
          // 先撤回旧宿主入口,再等待新代通知;通知中的异步等待不能延长旧权限。
          const retirement = retire(old).catch((error) =>
            current.view.note(failed(`Previous session cleanup failed: ${errorMessage(error)}`)),
          );
          retirements.add(retirement);
          void retirement.finally(() => retirements.delete(retirement));
          await activatedRuntime
            .onOperation(selected)
            .catch((error) =>
              current.view.note(failed(`Operation notification failed: ${errorMessage(error)}`)),
            );
          await retirement;
          if (trusting && trusted) current.view.note(trustedNote(activatedRuntime.cwd));
          else if (reloading)
            current.view.note(
              said(
                "Resources and local ESM extensions reloaded. CommonJS and package dependency changes require restart. Restart also releases old ESM records.",
              ),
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
          const broken = prepared;
          prepared = undefined;
          let preparationError = error;
          try {
            await broken?.runtime.dispose();
          } catch (cleanupError) {
            preparationError = new AggregateError(
              [error, cleanupError],
              `${errorMessage(error)}; cleanup failed: ${errorMessage(cleanupError)}`,
            );
          }
          if (reloading) {
            old.view.note(
              failed(`Reload failed: ${plainDisplayText(errorMessage(preparationError))}`),
            );
            return;
          }
          const picked = await choosePreparationFailed(
            old.view,
            errorMessage(preparationError),
            session?.log,
            () => closed,
          );
          if (!picked || picked === "Cancel") return;
          if (picked === "Adjust setup") {
            const reviewed = await old.view.reviewSetup(setup, []);
            if (!reviewed) return;
            setup = reviewed;
          }
        }
      }
    } finally {
      if (trusting && trusted && !switched && !closed)
        old.view.note(
          said(
            "This folder is trusted now and remembered, but its resources are not in use yet. /reload loads them.",
          ),
        );
      // 只读的会话没准备成:命令行给的选项留给下一次,并说明这里还不能写、怎样接着写。
      if (!old.runtime && !switched && !closed) {
        startupArgv ??= argv;
        old.view.note(said(READ_ONLY));
      }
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
      let stopping = false;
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
        stopping = true;
        view.stop();
        stopping = false;
        for (const entry of retained.values()) entry.off?.();
        retained.clear();
        for (const off of savingObservers.values()) off();
        savingObservers.clear();
        logOwner.close();
      } catch (error) {
        // 崩溃之后界面又停不下来(比如画不出画面):终端已经收回,没人能选强制退出,交给宿主兜底。
        if (failure && stopping) throw error;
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
  // 启动的界面能收输入时为 true;恢复的会话要等准备完成、只读视图换成新视图,准备取消或失败为 false。
  let ready: Promise<boolean> = Promise.resolve(true);
  if (session.resumed) {
    try {
      current = {
        session,
        args: options.args,
        view: prepareView(session, options.args, undefined, boot, failStart)(),
      };
    } catch (error) {
      if (!options.session) session.log.recording?.dispose();
      throw error;
    }
    adoptSession(session);
    const readOnly = current.view;
    ready = switchSession({ kind: "resume", file: session.sessionFile }).then(
      () => current.view !== readOnly,
      (error) => {
        current.view.note(failed(errorMessage(error)));
        return false;
      },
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
    let trusted = false;
    const given = startupArgv;
    try {
      ready = await prepare(session, options.args, {
        allowUnavailable: true,
        ...(given && {
          argv: { values: given, mode: "interactive" },
          resolveTrusted: () => {
            trusted = true;
            return boot.resolve(parseCommonArgs([...given], { deferUnknown: true }));
          },
        }),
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
      // 主题在第一行画出之前就定了,那时项目还没有受信:批准之后按项目的设置换,新界面从头用它画。
      let themeError: unknown;
      if (trusted)
        try {
          applyTheme(themeFor(ready.runtime.args, ready.runtime.cwd));
        } catch (error) {
          themeError = error;
        }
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
      if (themeError) view.note(failed(`Theme not loaded: ${errorMessage(themeError)}`));
    } catch (error) {
      return failStartup(error, ready.runtime, view);
    }
  }
  return {
    app: () => current.view,
    /** 当前会话准备好之后的参数:扩展旗标已经认过,rest 里只剩命令行文字。 */
    args: () => current.args,
    ready,
    switchSession,
    close,
    file: () => current.session.sessionFile,
  };
}
