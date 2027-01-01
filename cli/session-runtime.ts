// 会话与子任务共用资源装配;只共享连接,不共享工具闭包和日志包装。

import { isDeepStrictEqual } from "node:util";
import type { Agent, AgentOptions } from "../src/agent.js";
import { waitForHook } from "../src/cancellable.js";
import { createCodemode } from "../src/codemode.js";
import { contextSize } from "../src/context.js";
import { changeContext } from "../src/context-edit.js";
import { fmtUsd } from "../src/cost.js";
import { now } from "../src/events.js";
import { setHistoryLabel } from "../src/history.js";
import { fitUserMessage } from "../src/image-process.js";
import { checkedImages, type ImageInput } from "../src/images.js";
import type { EventLog } from "../src/log.js";
import { queueToTurnEnd, type TurnDeps } from "../src/loop.js";
import { deriveMessages } from "../src/messages.js";
import type { ModelResolveRequest, ModelResolver, PreparedModel } from "../src/model.js";
import { parseEffort } from "../src/provider.js";
import { errorMessage } from "../src/providers/errors.js";
import { setSessionSync } from "../src/recording.js";
import { recordSessionDirectory } from "../src/session-directory.js";
import { sessionName, setSessionName } from "../src/session-name.js";
import { beforeOperation, type LifecycleErrorPolicy } from "../src/session-work.js";
import { parseMcpSetting } from "../src/settings.js";
import {
  type ChildInfo,
  type ChildTools,
  isSubagentLog,
  sessionSpend,
  type TaskSessions,
  type TaskToolOptions,
} from "../src/subagent.js";
import { systemAt, systemParts } from "../src/system-prompt.js";
import { createToolSearch, invalidateToolSelection, selection } from "../src/tool-discovery.js";
import { ownsTool, SOURCE_WAIT_MS, type ToolSource, waitForSources } from "../src/tool-sources.js";
import type { Tool } from "../src/tools.js";
import { type CommonArgs, settingsFromArgs, skillsConfig } from "./args.js";
import {
  type bootstrap,
  buildCompaction,
  buildTools,
  builtinToolOptions,
  initializeSession,
  loadExtensions,
  memoryFiles,
  resolveToolPrompts,
  systemFileDiagnostics,
} from "./bootstrap.js";
import { commandCatalogue, invocations } from "./command-catalogue.js";
import { acquireExtensionCode } from "./extension-code.js";
import { notifyLifecycle } from "./extension-lifecycle.js";
import { resolveExtensionArgs } from "./extension-options.js";
import {
  type ExtensionCommand,
  type ExtensionSession,
  importExtensionModules,
  type LoadedExtensionModule,
} from "./extensions.js";
import { configureFileHistory, fileHistoryHook } from "./file-history.js";
import { syncLlamaRouters } from "./llama/catalog.js";
import { lastUserMessageIsLoopRun } from "./loop.js";
import { createMcpBridge, type McpBridge } from "./mcp/bridge.js";
import {
  loadMcpServers,
  type McpConfig,
  mcpConfigOf,
  mcpServerDeclarations,
  type ProjectMcpFile,
  projectMcpReview,
  readProjectMcpFile,
} from "./mcp/config.js";
import { McpConnections } from "./mcp/connections.js";
import type { AskUser } from "./mcp/elicitation.js";
import { type McpPolicyAccess, saveProjectMcpSetting } from "./mcp/policy.js";
import { McpServerRegistry, type RegisteredMcpServer } from "./mcp/registry.js";
import { type ModelChoice, prepareChoice, selectableModels } from "./model-settings.js";
import {
  resolvePackages,
  resolveTryPackages,
  scanProjectExtensions,
  selectExtensions,
} from "./packages.js";
import { builtinTermination, missingPartError, PartRegistry } from "./parts.js";
import {
  type ProjectExtensionReview,
  projectReviewDecision,
  projectTrustDecision,
  projectTrustKey,
  trustProjectExtensions,
  untrustedProjectNotice,
} from "./project-trust.js";
import {
  automaticSkills,
  DEFAULT_SECTION_ORDER,
  discoverSkills,
  environmentFor,
  type Skill,
  skillsSection,
} from "./prompt.js";
import { ProviderRegistry } from "./provider-registry.js";
import type { ResourceDiscovery } from "./resource-discovery.js";
import { discoverExtensionResources, extendResourceDiscovery } from "./resource-paths.js";
import type { PreparedResourceInfo } from "./resources.js";
import { createReview } from "./review.js";
import { type DirectoryIssue, prepareSessionDirectory } from "./session-directory.js";
import { createShellTracker, trackShell, untracked } from "./shell-changes.js";
import { discoverTemplates } from "./templates.js";
import { applyToolPrompts } from "./tool-prompts.js";
import { createReadTool, isBuiltinRead } from "./tools/fs.js";
import { createSkillTool, skillCatalog } from "./tools/skill.js";
import { plainDisplayText } from "./tui-format.js";

type SessionRuntimeOptions = {
  onContinuationError: (error: unknown) => void;
  active?: () => boolean;
  boot: ReturnType<typeof bootstrap>;
  args: CommonArgs;
  /** 只在首次命令行启动时解析;历史恢复只校验参数,不覆盖选中的setup。 */
  argv?: { values: readonly string[]; mode: "interactive" | "once" | "rpc" | "history" };
  preparedExtensions?: readonly LoadedExtensionModule[];
  sessions: TaskSessions;
  sessionFile: string;
  resumed?: boolean;
  reload?: boolean;
  startup?: (perform: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  onResourcesChanged?: () => void;
  onProviderChanged?: (choice: ModelChoice) => void;
  /** 扩展请求只保留这些工具;宿主用自己的工具开关执行并记录。 */
  setActiveTools?: (names: readonly string[]) => void;
  /** 扩展请求退出;宿主走自己的正常退出流程。 */
  requestShutdown?: () => void;
  retainedChoice?: ModelChoice;
  /** 新建时与初稿共享同次发现;恢复时按保存的配置重新准备能力。 */
  skillDiscovery?: ResourceDiscovery<Skill>;
  entryCwd?: string;
  directory?: string;
  chooseDirectory?: (issue: DirectoryIssue) => Promise<string | undefined>;
  connections?: McpConnections;
  /** 有界面的宿主给:MCP 服务器向用户要输入时弹表单。没有就不向服务器声明这项能力。 */
  askUser?: AskUser;
  onChild?: (child: ChildInfo) => void;
  onLog?: (log: EventLog) => void;
  slots?: () => TurnDeps["slots"];
  current?: () =>
    | {
        model: PreparedModel;
        tools: readonly Tool[];
        agent?: Agent;
        choice?: ModelChoice;
      }
    | undefined;
  allowUnavailable?: boolean;
  lifecycleErrorPolicy?: () => LifecycleErrorPolicy;
  reportExtensionError?: (message: string) => void;
  descriptions?: Record<string, string>;
  confirmProjectExtensions?: (
    review: ProjectExtensionReview,
  ) => Promise<"trust" | "skip" | undefined>;
  /** /trust:不看本次运行的选择与记住的许可,一定走上面这份审核;没有东西可审的目录给空清单。 */
  review?: boolean;
  /** 批准并记下之后用它按受信目录重新解析参数,项目设置层从这次准备起生效。 */
  resolveTrusted?: () => CommonArgs;
};

/**
 * 扫描项目目录里要许可才能用的东西(扩展、包声明、设置、.mcp.json),看记住的许可或问人,给出一个决定。
 * 用户取消返回 undefined;批准后参数可能按受信目录重新解析过,以返回的 args 为准。
 */
async function reviewProject(
  options: Pick<
    SessionRuntimeOptions,
    "args" | "confirmProjectExtensions" | "review" | "resolveTrusted"
  >,
  cwd: string,
  entryCwd: string,
  mcpConfig: McpConfig | undefined,
) {
  let args = options.args;
  // 项目声明的包能带扩展代码,与项目扩展同属一份按目录记住的许可。
  const scanProject = () =>
    scanProjectExtensions(cwd, {
      mode: args.extensionDiscovery,
      explicit: args.extensions,
      entryCwd,
    });
  let scan = scanProject();
  let projectMcp: ReturnType<typeof projectMcpReview>;
  let unreadableMcp = false;
  try {
    projectMcp = projectMcpReview(cwd, mcpConfig, args.mcpOverrides);
  } catch (error) {
    // 写坏的 .mcp.json:目录受信或有人可问时报这个错;不受信又没人可问时,与其他项目资源一样跳过。
    const decided = projectTrustDecision(cwd, args);
    if (decided === "trust" || (decided === "ask" && options.confirmProjectExtensions)) throw error;
    unreadableMcp = decided === "ask";
  }
  const listed = () => scan.review(projectMcp, options.review === true);
  let extensionReview = listed();
  // 先看本次运行的选择与记住的许可;ask 才问人,没有界面时跳过并在 stderr 说一句怎么放行。
  // 这一个决定同时管项目扩展、设置与 .mcp.json 服务器。
  let useProjectExtensions = true;
  const decision =
    extensionReview && (options.review ? "ask" : projectReviewDecision(extensionReview, args));
  if (decision === "skip") useProjectExtensions = false;
  else if (extensionReview && decision === "ask") {
    if (!options.confirmProjectExtensions) {
      useProjectExtensions = false;
      process.stderr.write(`${untrustedProjectNotice(cwd)}\n`);
    } else {
      for (let current = false; extensionReview && !current; ) {
        const answer = await options.confirmProjectExtensions(extensionReview);
        if (answer === undefined) return undefined;
        useProjectExtensions = answer === "trust";
        if (!useProjectExtensions) break;
        // 审核开着时文件可能变了:重读一遍,清单与批准的不同就按新清单再审。
        const approved: ProjectExtensionReview = extensionReview;
        scan = scanProject();
        projectMcp = projectMcpReview(cwd, mcpConfig, args.mcpOverrides);
        extensionReview = listed();
        current = isDeepStrictEqual(extensionReview, approved);
      }
      if (extensionReview && useProjectExtensions) {
        trustProjectExtensions(extensionReview);
        if (options.resolveTrusted) {
          args = options.resolveTrusted();
          scan = scanProject();
        }
      }
    }
  } else if (unreadableMcp && !extensionReview)
    process.stderr.write(`${untrustedProjectNotice(cwd)}\n`);
  return { args, scan, projectMcp, extensionReview, useProjectExtensions };
}

export async function prepareSessionRuntime(options: SessionRuntimeOptions) {
  const { boot, sessions } = options;
  let args = options.args;
  const log = sessions.log;
  const directory = await prepareSessionDirectory(log, {
    entryCwd: options.entryCwd ?? process.cwd(),
    ...((options.directory !== undefined ||
      (!options.resumed && !log.events.some((event) => event.type === "session/start"))) && {
      directory: options.directory ?? options.entryCwd ?? process.cwd(),
    }),
    ...(options.chooseDirectory && { chooseDirectory: options.chooseDirectory }),
    // 提交时再读段设置:参数在准备过程中会按扩展声明重新解析。
    environment: (cwd) => environmentFor(args.promptSections)(cwd),
  });
  if (!directory) return undefined;
  const { cwd } = directory;
  const explicitCwd =
    options.argv && options.argv.mode !== "history" ? (options.entryCwd ?? process.cwd()) : cwd;
  // 审核列出的服务器与之后连接的是同一份快照,审核后改 .mcp.json 不会启动没看过的命令。
  const mcpConfig = mcpConfigOf(boot.config.mcp);
  const reviewed = await reviewProject(options, cwd, explicitCwd, mcpConfig);
  if (!reviewed) return undefined;
  args = reviewed.args;
  const { projectMcp, extensionReview, useProjectExtensions } = reviewed;
  /** 扩展自己的失败:记进那份日志,宿主在场时也说一句。 */
  const reportFailure = (target: EventLog, message: string) => {
    target.append({
      type: "ext/event",
      at: now(),
      source: "extensions",
      kind: "lifecycle-error",
      payload: { message },
    });
    options.reportExtensionError?.(message);
  };
  const { extensions, projectPackages, projectPackagesError } = reviewed.scan;
  // 已安装的包来自用户声明或已受信项目的声明;它的扩展入口排在其余候选之后,同一文件不重复导入。
  const declaredPackages = resolvePackages(
    boot.config.packages,
    undefined,
    useProjectExtensions ? { declarations: projectPackages, base: cwd } : undefined,
  );
  // 命令行点名试用的包排在前面:同一身份以本次试用的那份为准。
  const tried = resolveTryPackages(args.tryPackages, { offline: args.offline === true });
  const triedIdentities = new Set(tried.packages.map(({ identity }) => identity));
  const packaged = {
    packages: [
      ...tried.packages,
      ...declaredPackages.packages.filter(({ identity }) => !triedIdentities.has(identity)),
    ],
    diagnostics: [...tried.diagnostics, ...declaredPackages.diagnostics],
  };
  const selectedExtensions = selectExtensions(
    extensions.items,
    packaged.packages,
    useProjectExtensions,
  );
  if (extensionReview && useProjectExtensions && projectTrustKey(cwd) !== extensionReview.root)
    throw new Error(
      "Project directory changed during preparation; inspect it again before loading extensions.",
    );
  const code = acquireExtensionCode(options.reload ?? false);
  let disposePrepared: (() => Promise<void>) | undefined;
  try {
    // 这里是项目模块首次执行的位置;schema读取同样需要先完成许可。
    const extensionModules = await importExtensionModules(
      selectedExtensions.map(({ path }) => path),
      cwd,
      options.reload ? [] : options.preparedExtensions,
      code,
    );
    if (options.argv) {
      const selectedSetup = args;
      const parsed = resolveExtensionArgs(
        options.argv.values,
        options.argv.mode === "history"
          ? (input) => {
              const { resume: _resume, extensionOptions: _options, ...saved } = selectedSetup;
              return {
                ...saved,
                // 命令行文字取认得扩展旗标之后的这一份:第一遍解析不认识旗标,把它的值也算成了文字。
                rest: input.rest,
                continue: input.continue,
                ...(input.resume !== undefined && { resume: input.resume }),
                ...(input.extensionOptions && { extensionOptions: input.extensionOptions }),
              };
            }
          : boot.resolve,
        explicitCwd,
        extensionModules,
      );
      // 恢复会话时设置取记录里的;这一次命令行上的文字与扩展旗标照用。
      args =
        options.argv.mode === "history"
          ? {
              ...args,
              rest: parsed.rest,
              ...(parsed.extensionOptions && { extensionOptions: parsed.extensionOptions }),
            }
          : parsed;
      if (options.argv.mode === "rpc" && (args.rest.length || args.events || args.json))
        throw new Error(
          "RPC reads commands from stdin; omit positional prompts, --json and --events.",
        );
      if (options.argv.mode === "once" && !args.rest.join(" ").trim())
        throw new Error("A task is required in once mode.");
    }
    sessions.configure({
      completion: args.subagentCompletion ?? "continue",
      maxConcurrent: args.subagentMaxConcurrent ?? 20,
    });
    // 正文资源在工厂执行前取得同批快照,扩展副作用不改本次已准备的模板与目录。
    const skills =
      options.skillDiscovery ??
      discoverSkills(cwd, {
        ...(args.skillsSources && { sources: args.skillsSources }),
      });
    // Claude Code 命令与 .clarook/prompts 一样不经目录许可:模板只在用户输入时展开,正文里的命令不执行。
    const templates = discoverTemplates(cwd, undefined, args.claudeCommands !== false);
    // 包的技能与模板并入同一份发现结果,重名仍以先发现的为准。
    const withPackages = extendResourceDiscovery(
      { skills, templates },
      packaged.packages.map(({ source, resources }) => ({
        source,
        skillPaths: resources.skills,
        promptPaths: resources.prompts,
      })),
      cwd,
    );
    skills.items.splice(0, skills.items.length, ...withPackages.skills.items);
    skills.diagnostics.splice(0, skills.diagnostics.length, ...withPackages.skills.diagnostics);
    templates.items.splice(0, templates.items.length, ...withPackages.templates.items);
    templates.diagnostics.splice(
      0,
      templates.diagnostics.length,
      ...withPackages.templates.diagnostics,
      ...packaged.diagnostics,
      ...(projectPackagesError
        ? [{ kind: "extension" as const, path: cwd, message: projectPackagesError }]
        : []),
    );
    let refreshProvider = (_name: string) => {};
    const registry = new ProviderRegistry(
      boot,
      (name) => refreshProvider(name),
      args.cacheRetention,
    );
    // 路由器的模型目录要在选模型之前就绪;连不上只留诊断。
    for (const message of await syncLlamaRouters(registry, boot.config))
      templates.diagnostics.push({ kind: "extension", path: "llama.cpp", message });
    // 工厂先登记能力再选择模型;不绑定Agent,也不提前发启动事件。
    /** 扩展可见的会话状态:读取既有投影,写入留下与界面操作相同的事实。 */
    const sessionActions = (
      source: string,
      target: EventLog,
      state: {
        agent: Agent | undefined;
        closed: boolean;
        tools: Tool[] | undefined;
        sources(): ToolSource[];
      },
      commands: () => readonly ExtensionCommand[],
    ): ExtensionSession => {
      const bound = () => {
        if (!state.agent || state.closed) throw new Error("Extension session is not active.");
        return state.agent;
      };
      const setting = (key: string, value: unknown) =>
        target.append({
          type: "ext/event",
          at: now(),
          source: "setup",
          kind: "setting",
          payload: { key, value, scope: "session" },
        });
      const selected = () => options.current?.()?.choice ?? choice;
      /** 正在调图、还没发出的那条用户消息;之后的消息排在它后面。 */
      let sending: Promise<unknown> | undefined;
      return {
        isIdle: () => !bound().running,
        hasPendingMessages: () => bound().queued > 0,
        waitForIdle: () => bound().waitForIdle(),
        signal: () => bound().activityReceipt?.signal,
        abort: () => bound().interrupt(),
        sendUserMessage(text, delivery) {
          const send = (
            body: string,
            images: readonly ImageInput[] | undefined,
            deliverAs = delivery?.deliverAs,
          ) => {
            const receipt = bound().sendUserMessage(body, {
              ...(deliverAs && { deliverAs }),
              ...(images && { images }),
            });
            // 这条用户消息与手打的同形;另记是哪个扩展发的。
            target.append({
              type: "ext/event",
              at: now(),
              source,
              kind: "user-message",
              payload: { inputId: receipt.id },
            });
            return receipt;
          };
          bound();
          // 图片先核对声明的 MIME(不符整条拒绝),再与终端、RPC 同一道上限;说明与原因接在正文后。
          let images: ImageInput[] | undefined;
          try {
            if (delivery?.images?.length) images = checkedImages(delivery.images);
          } catch (error) {
            throw new Error(`User message images were rejected: ${errorMessage(error)}`);
          }
          const fitting = images && fitUserMessage(text, images);
          // 不用调图、前面也没有在调图的消息时当场发出:参数不对照旧同步抛出,由调用它的处理器报告。
          if (!fitting && !sending) return Promise.resolve(send(text, images));
          // 有图要调时,这条和它之后的消息排成一队,按调用顺序发出。
          const earlier = sending;
          const sent = (async () => {
            await earlier?.catch(() => {});
            const message = fitting ? await fitting : { text, images };
            // 调用时空闲、调完图时别的输入已经开了一轮:排到这一轮之后,不丢。
            return send(
              message.text,
              message.images,
              delivery?.deliverAs ?? (bound().running ? "followUp" : undefined),
            );
          })();
          sending = sent;
          const settle = () => {
            if (sending === sent) sending = undefined;
          };
          sent.then(settle, (error) => {
            settle();
            // 扩展多半不等这个 Promise:调完图后才出的失败报到扩展错误里(照 pi),不留成未处理的拒绝。
            reportFailure(target, `sendUserMessage from ${source} failed: ${errorMessage(error)}`);
          });
          return sent;
        },
        getModel: () => ({
          provider: target === log ? selected().providerName : undefined,
          id: bound().provider.model,
        }),
        setModel(provider, id) {
          if (target !== log)
            throw new Error("Model switching is available in the root session only.");
          const name = `${provider}/${id}`;
          if (!selectableModels(registry.settings).some((model) => model.name === name))
            throw new Error(`Model not found: ${name}`);
          const next = registry.choose(name);
          const refusal = switchRefusal(next);
          if (refusal) throw new Error(refusal);
          bound().setProvider(next.provider);
          choice = next;
          compaction.window = next.contextWindow;
          setting("model", name);
          options.onProviderChanged?.(next);
        },
        getThinkingLevel: () => bound().effort,
        setThinkingLevel(level) {
          if (level !== undefined && !parseEffort(level))
            throw new Error(`Unknown thinking level "${level}"`);
          bound().setEffort(level);
          setting("effort", level);
        },
        getSessionName: () => sessionName(target.events),
        setSessionName: (name) => setSessionName(target, name),
        setLabel: (position, label) => setHistoryLabel(target, position, label),
        getActiveTools: () => bound().tools.map((tool) => tool.name),
        getAllTools: () => bound().declaredTools.map((tool) => tool.name),
        getToolInfo(name) {
          const tool = bound().tools.find((entry) => entry.name === name);
          if (!tool) return undefined;
          const { description, exposure = "direct", namespace, annotations } = tool;
          return structuredClone({
            name,
            description,
            exposure,
            ...(namespace && { namespace }),
            ...(annotations && { annotations }),
          });
        },
        setActiveTools(names) {
          if (target !== log || !options.setActiveTools)
            throw new Error("Tool switching is not available in this session.");
          const known = state.tools?.map((tool) => tool.name) ?? [];
          const late = state.sources().filter((entry) => entry.state === "connecting");
          const unknown = names.find(
            (name) => !known.includes(name) && !late.some((entry) => ownsTool(entry, name)),
          );
          if (unknown !== undefined) throw new Error(`Unknown tool "${unknown}"`);
          bound();
          options.setActiveTools([...names]);
        },
        getSettings: () => structuredClone(settingsFromArgs(args)),
        editMessage(position, text) {
          if (typeof text !== "string") throw new Error("Edited text must be a string");
          changeContext(target, {
            type: "edit",
            target: position,
            value: text,
            note: `extension ${source}`,
          });
        },
        shutdown() {
          if (!options.requestShutdown) throw new Error("Shutdown is not available in this host.");
          bound();
          options.requestShutdown();
        },
        getCommands: () =>
          invocations({ templates: templates.items, skills: skills.items, commands: commands() }),
        getSystemPrompt: () =>
          deriveMessages(target.events).find((message) => message.role === "system")?.content ?? "",
        // 段事实取自日志的当前时点,含之后的上下文编辑;返回值冻结,改它不影响会话。
        getSystemPromptOptions: () =>
          Object.freeze({
            cwd,
            sections: Object.freeze(
              systemParts(systemAt(target.events)).map((section) => Object.freeze({ ...section })),
            ),
          }),
        getContextUsage: () => ({
          tokens: contextSize(target.events, bound().tools).tokens,
          contextWindow: target === log ? selected().contextWindow : undefined,
        }),
        compact: (instructions) => bound().compact(instructions),
      };
    };
    async function prepareExtensions(
      target: EventLog,
      providers: ProviderRegistry,
      seed: readonly RegisteredMcpServer[] = [],
    ) {
      const state = {
        agent: undefined as Agent | undefined,
        closed: false,
        activated: target !== log,
        lifetime: new AbortController(),
        mcpChanged: () => {},
        sources: (): ToolSource[] => [],
        /** 作用域工具数组;准备完成后才可运行期登记。 */
        tools: undefined as Tool[] | undefined,
        registered: new Map<string, string>(),
      };
      const withdraw = (names: readonly string[]) => {
        if (!state.tools || !names.length) return;
        for (const name of names) {
          const index = state.tools.findIndex((tool) => tool.name === name);
          if (index >= 0) state.tools.splice(index, 1);
          state.registered.delete(name);
        }
        if (state.activated && !state.closed) {
          invalidateToolSelection(target, names);
          options.onResourcesChanged?.();
        }
      };
      const mcpRegistry = new McpServerRegistry(() => state.mcpChanged(), seed);
      let ext: Awaited<ReturnType<typeof loadExtensions>>;
      try {
        ext = await loadExtensions(
          extensionModules,
          { cwd, log: target },
          {
            ...(args.extensionOptions && { extensionOptions: args.extensionOptions }),
            actions: (source) => ({
              session: sessionActions(source, target, state, () => ext?.commands ?? []),
              registerTool(tool) {
                if (state.closed) throw new Error("Extension session is closed.");
                if (!state.tools)
                  throw new Error(
                    "Tools can be registered once the session is prepared; return startup tools from the factory.",
                  );
                if (
                  typeof tool?.name !== "string" ||
                  !tool.name ||
                  typeof tool.description !== "string" ||
                  typeof tool.execute !== "function" ||
                  !tool.parameters ||
                  typeof tool.parameters !== "object"
                )
                  throw new Error("A tool needs a name, description, parameters and execute.");
                const index = state.tools.findIndex((existing) => existing.name === tool.name);
                if (index >= 0 && state.registered.get(tool.name) !== source)
                  throw new Error(`Tool ${tool.name} is already provided by another source.`);
                if (index >= 0) state.tools[index] = tool;
                else state.tools.push(tool);
                state.registered.set(tool.name, source);
                if (state.activated) options.onResourcesChanged?.();
              },
              unregisterTool(name) {
                if (state.closed) throw new Error("Extension session is closed.");
                if (state.registered.get(name) !== source)
                  throw new Error(`Tool ${name} was not registered by this extension.`);
                withdraw([name]);
              },
              sendMessage(message, delivery) {
                if (!state.agent || state.closed)
                  throw new Error("Extension session is not accepting messages.");
                return state.agent.sendMessage({ ...message, source }, delivery);
              },
              appendEntry(kind, payload) {
                if (state.closed) throw new Error("Extension session is closed.");
                target.append({ type: "ext/event", at: now(), source, kind, payload });
              },
              registerMcpServer(name, config) {
                if (state.closed) throw new Error("Extension session is closed.");
                mcpRegistry.register(source, name, config);
              },
              unregisterMcpServer(name) {
                if (state.closed) throw new Error("Extension session is closed.");
                mcpRegistry.unregister(source, name);
              },
              getMcpServers: () => mcpRegistry.entries(),
              registerProvider(name, definition) {
                if (state.closed) throw new Error("Extension session is closed.");
                providers.register(source, name, definition);
              },
              unregisterProvider(name) {
                if (state.closed) throw new Error("Extension session is closed.");
                providers.unregister(source, name);
              },
              registerVirtualModel(definition) {
                if (state.closed) throw new Error("Extension session is closed.");
                providers.registerVirtualModel(source, definition);
              },
              unregisterVirtualModel(provider, id) {
                if (state.closed) throw new Error("Extension session is closed.");
                providers.unregisterVirtualModel(source, provider, id);
              },
              dispose() {
                state.agent?.cancelExtensionMessages(source);
                withdraw(
                  [...state.registered].flatMap(([name, owner]) =>
                    owner === source ? [name] : [],
                  ),
                );
              },
            }),
          },
        );
      } catch (error) {
        state.closed = true;
        state.lifetime.abort();
        mcpRegistry.dispose();
        providers.dispose();
        throw error;
      }
      let disposing: Promise<void> | undefined;
      return {
        ext,
        state,
        registry: providers,
        mcpRegistry,
        mcpInputs: undefined as
          | {
              config: McpConfig | undefined;
              project: ProjectMcpFile | null;
              useProject: boolean;
              overrides: CommonArgs["mcpOverrides"];
            }
          | undefined,
        dispose: () =>
          (disposing ??= (async () => {
            state.closed = true;
            state.lifetime.abort();
            mcpRegistry.dispose();
            try {
              await ext.dispose();
            } finally {
              providers.dispose();
            }
          })()),
      };
    }
    const rootExtensions = await prepareExtensions(log, registry);
    disposePrepared = rootExtensions.dispose;
    let choice = options.allowUnavailable
      ? registry.chooseOrNone(args.model, options.retainedChoice)
      : registry.choose(args.model, options.retainedChoice);
    const hasInitialSystem = log.events.some((event) => event.type === "session/start");
    const initialized =
      !hasInitialSystem || (options.resumed && options.argv)
        ? initializeSession(
            { log, resumed: hasInitialSystem && (options.resumed ?? false) },
            args,
            choice,
            cwd,
            directory.commit,
            skills,
          )
        : {};
    const skillDiscovery = options.skillDiscovery ?? initialized.skillDiscovery;
    // 花费上限统计本会话树在本进程打开的全部日志:主会话与打开会话后跑过的子会话(sessionSpend);
    // 界面经 priceOf 读同一份累计,状态栏的主会话加子会话就是上限比较的那个数。
    // 完整估算优先,有请求缺用量时用已知小计。查价与界面同一条链:配置接口优先,其次所选模型带来的。
    const priceOf = (model: string) => {
      const selected = options.current?.()?.choice ?? choice;
      const locator = `${selected.providerName}/${selected.model}`;
      const current = model === selected.model || model === locator;
      return (
        registry.settings.priceFor?.(current ? locator : model) ??
        (current ? selected.price : undefined)
      );
    };
    /** 换过去之后下一次请求必定发不出的模型:没有 key,或设了花费上限却查不到价格。 */
    const switchRefusal = (next: ModelChoice): string | undefined => {
      const locator = `${next.providerName}/${next.model}`;
      if (next.unavailable) return next.unavailable;
      if (args.maxCost === undefined || next.virtual) return undefined;
      return next.price || registry.settings.priceFor?.(locator)
        ? undefined
        : `maxCost is set, but ${locator} has no price. Set a price for the model or unset maxCost.`;
    };
    // 估算不出来时是 NaN,上限按“到了”处理(规则见 sessionSpend)。
    const sessionCost = () => sessionSpend(sessions.log, sessions.logs(), priceOf).estimate;
    const compaction = await buildCompaction(args, choice.contextWindow, cwd);
    const memory = args.memory ? memoryFiles(cwd) : undefined;
    if (!skillDiscovery)
      for (const { message } of skills.diagnostics)
        log.append({
          type: "ext/event",
          at: now(),
          source: "skills",
          kind: "load-error",
          payload: { message: plainDisplayText(message) },
        });
    const toolPrompts = resolveToolPrompts(args, boot.config);
    if (options.descriptions)
      toolPrompts.descriptions = { ...toolPrompts.descriptions, ...options.descriptions };
    const connections = options.connections ?? new McpConnections();
    const { askUser } = options;
    const config = mcpConfig;
    rootExtensions.mcpInputs = {
      config: structuredClone(config),
      project: structuredClone(projectMcp?.snapshot ?? null),
      // 没有东西可审时不会问人:项目文件是否在用就看目录本身受不受信,而不是“没跳过”。
      // 否则只有禁用服务器的未受信文件会被当成在用,之后经 /settings 改它时按磁盘上的新内容连接。
      useProject: extensionReview
        ? useProjectExtensions
        : projectTrustDecision(cwd, args) === "trust",
      overrides: structuredClone(args.mcpOverrides),
    };
    const scopeServers = (scope: typeof rootExtensions, inputs = scope.mcpInputs) => {
      if (!inputs) throw new Error("MCP scope inputs are not prepared.");
      return loadMcpServers(
        inputs.config,
        cwd,
        process.env,
        inputs.project,
        scope.mcpRegistry.entries(),
        inputs.overrides,
      ).filter((server) => inputs.useProject || server.source !== inputs.project?.file);
    };
    if (projectMcp?.servers.length && !useProjectExtensions)
      log.append({
        type: "ext/event",
        at: now(),
        source: "mcp",
        kind: "project-skipped",
        payload: { file: projectMcp.file },
      });

    const resourceInfo = {
      get providers() {
        return registry.summaries();
      },
      get selection() {
        const selected = options.current?.()?.choice ?? choice;
        return {
          provider: selected.providerName,
          model: selected.model,
          ...(selected.unavailable && { unavailable: selected.unavailable }),
        };
      },
      extensions: selectedExtensions,
      diagnostics: [
        ...skills.diagnostics,
        ...templates.diagnostics,
        ...extensions.diagnostics,
        ...systemFileDiagnostics(args, cwd),
        ...(!useProjectExtensions
          ? extensions.items
              .filter(({ source }) => source === "project")
              .map(({ path }) => ({
                kind: "extension" as const,
                path,
                message: "Project extension skipped for this preparation.",
              }))
          : []),
      ],
      get mcp() {
        const registered = rootExtensions.mcpRegistry.entries();
        const inputs = rootExtensions.mcpInputs;
        return mcpServerDeclarations(inputs?.config, inputs?.project ?? null, registered).map(
          ({ name, source, config }) => ({
            name,
            source,
            skipped:
              config.enabled === false || (!inputs?.useProject && source === inputs?.project?.file),
            ...(registered.some((entry) => entry.name === name && entry.source !== source) && {
              shadowedSources: registered
                .filter((entry) => entry.name === name && entry.source !== source)
                .map((entry) => entry.source),
            }),
          }),
        );
      },
    } satisfies PreparedResourceInfo;
    const initialSystem = log.events.findIndex((event) => event.type === "session/start");
    const completeInitialSkills = () => {
      if (options.resumed || options.reload || initialSystem < 0) return;
      if (log.events.some((event) => event.type === "context/edit" && event.field === "system"))
        return;
      const initial = log.events[initialSystem];
      if (initial?.type !== "session/start" || !Array.isArray(initial.system)) return;
      const order = args.promptSections ?? DEFAULT_SECTION_ORDER;
      if (!order.includes("skills")) return;
      const section = skillsSection(skills.items, skillsConfig(args));
      if (!section) return;
      const next = initial.system.filter((part) => part.id !== "skills");
      const position = initial.system.findIndex((part) => part.id === "skills");
      const insertion =
        position >= 0
          ? position
          : next.findIndex((part) =>
              order.slice(order.indexOf("skills") + 1).some((id) => id === part.id),
            );
      next.splice(insertion < 0 ? next.length : insertion, 0, {
        id: "skills",
        ...section,
        enabled: true,
      });
      if (!isDeepStrictEqual(initial.system, next))
        changeContext(log, { type: "set-system", target: initialSystem, value: next });
    };

    async function assemble(target: EventLog, reconnect = false, parent = rootExtensions) {
      const inheritedMcpInputs = target === log ? undefined : structuredClone(parent.mcpInputs);
      const scope =
        target === log
          ? rootExtensions
          : await prepareExtensions(target, parent.registry.fork(), parent.mcpRegistry.entries());
      if (target !== log) scope.mcpInputs = inheritedMcpInputs;
      const { ext, state } = scope;
      let started: Promise<void> | undefined;
      let resumedSession = options.resumed ?? false;
      const tools: Tool[] = [];
      state.tools = tools;
      const location = { file: target.path ?? "", cwd };
      const report = (message: string) => reportFailure(target, message);
      const notify = async (event: Parameters<typeof notifyLifecycle>[1]) => {
        await started;
        await notifyLifecycle(
          ext.lifecycleHandlers,
          event,
          state.agent?.activityReceipt?.signal,
          options.reportExtensionError,
        );
      };
      const start = () => {
        if (!state.agent || !state.activated || state.closed || started) return;
        const emitStart = async (signal = state.lifetime.signal) => {
          if (!ext.lifecycleHandlers.length) return;
          // 首个通知同步进入；退役只结束本地等待，迟到的处理器不会触发下一项。
          const notice = notifyLifecycle(
            ext.lifecycleHandlers,
            {
              type: "session_start",
              reason:
                target === log && options.reload ? "reload" : resumedSession ? "resume" : "new",
              current: location,
            },
            signal,
            options.reportExtensionError,
          );
          await waitForHook(() => notice, signal);
        };
        const discover = async (signal: AbortSignal) => {
          await emitStart(signal);
          const added = await discoverExtensionResources(
            { skills, templates },
            ext,
            {
              type: "resources_discover",
              cwd,
              reason: options.reload ? "reload" : "startup",
              signal,
            },
            (diagnostic) => {
              resourceInfo.diagnostics.push(diagnostic);
              report(diagnostic.message);
            },
          );
          signal.throwIfAborted();
          skills.items.push(...added.skills.items);
          templates.items.push(...added.templates.items);
          skills.diagnostics.push(...added.skills.diagnostics);
          templates.diagnostics.push(...added.templates.diagnostics);
          const diagnostics = [...added.skills.diagnostics, ...added.templates.diagnostics];
          resourceInfo.diagnostics.push(...diagnostics);
          for (const { message } of diagnostics) report(message);
          // 内置目录可替换;同名扩展工具仍由扩展拥有。
          if (args.skillsLoad === "tool" && !ext.tools?.some((tool) => tool.name === "skill")) {
            const index = tools.findIndex((tool) => skillCatalog(tool) !== undefined);
            const selected = automaticSkills(skills.items, skillsConfig(args));
            if (index >= 0) tools.splice(index, 1);
            if (selected.length) {
              const tool = createSkillTool(selected);
              applyToolPrompts([tool], toolPrompts);
              tools.splice(index < 0 ? tools.length : index, 0, tool);
            }
          }
          completeInitialSkills();
          options.onResourcesChanged?.();
        };
        const rootStart = async () => {
          if (state.closed) return;
          if (!ext.resourcesDiscoverHandlers.length) return emitStart();
          let startupSignal = state.lifetime.signal;
          const perform = (signal: AbortSignal) => {
            startupSignal = AbortSignal.any([signal, state.lifetime.signal]);
            return discover(startupSignal);
          };
          try {
            if (options.startup) await options.startup(perform);
            else await perform(state.lifetime.signal);
          } catch (error) {
            if (!startupSignal.aborted) report(`Resource startup failed: ${errorMessage(error)}`);
          }
        };
        // 先让宿主同步退役旧root入口,再发新root通知;child在实际运行bind时直接通知。
        started = target === log ? Promise.resolve().then(rootStart) : emitStart();
      };
      const bindAgent = (bound: Agent, resumed = options.resumed ?? false) => {
        if (state.closed) throw new Error("Extension session is closed.");
        if (state.agent && state.agent !== bound && (state.agent.running || state.agent.active))
          throw new Error("Extension resources already belong to an agent.");
        state.agent = bound;
        resumedSession = resumed;
        start();
      };
      const activate = () => {
        if (state.closed) throw new Error("Extension session is closed.");
        state.activated = true;
        start();
      };
      const beforeCompaction: NonNullable<AgentOptions["beforeCompaction"]> = async (
        preparation,
      ) => {
        const signal = preparation.signal;
        if (!signal || state.closed) return { action: "veto" };
        const result = await beforeOperation(
          ext.beforeOperationHandlers,
          {
            action: "compact",
            current: location,
            target: { instructions: preparation.instructions ?? "" },
            preparation,
          },
          {
            signal,
            policy: options.lifecycleErrorPolicy?.() ?? args.lifecycleErrorPolicy ?? "continue",
            report,
          },
        );
        if (result.veto) return { action: "veto" };
        const replacement = result.replacement;
        return replacement?.kind === "compaction"
          ? { action: "replace", compaction: replacement.value, source: replacement.source }
          : undefined;
      };
      const onCompaction: NonNullable<AgentOptions["onCompaction"]> = (notice) =>
        notify({
          ...notice,
          type: notice.phase === "start" ? "compaction_start" : "compaction_end",
        });
      const onRun: NonNullable<AgentOptions["onRun"]> = async (notice) => {
        // 会话外完成的 MCP 登录、恢复了的与退出过的服务器在运行开始时接上:早于这次运行的第一个请求,工具表此时才定。
        if (notice.phase === "start") {
          const signal = state.agent?.activityReceipt?.signal;
          await mcp?.reopenServers(signal);
          await mcp?.waitForDeclared(selection(target.events) ?? [], signal);
        }
        return notify({ ...notice, type: notice.phase === "start" ? "agent_start" : "agent_end" });
      };
      let mcp: McpBridge | undefined;
      let shutdownNotified = false;
      let disposing: Promise<void> | undefined;
      const dispose = (): Promise<void> =>
        (disposing ??= (async () => {
          state.closed = true;
          state.lifetime.abort();
          const errors: unknown[] = [];
          try {
            if (started && !shutdownNotified) {
              shutdownNotified = true;
              await notify({ type: "session_shutdown", reason: "dispose", current: location });
            }
          } catch (error) {
            errors.push(error);
          }
          const results = await Promise.allSettled([
            scope.dispose(),
            mcp?.close() ?? Promise.resolve(),
          ]);
          errors.push(...results.flatMap((r) => (r.status === "rejected" ? [r.reason] : [])));
          if (errors.length) throw new AggregateError(errors, "Session resource cleanup failed");
        })().catch((error) => {
          disposing = undefined;
          throw error;
        }));
      try {
        commandCatalogue({
          templates: templates.items,
          skills: skills.items,
          commands: ext.commands,
        });
        const main = target === log && !isSubagentLog(target);
        // 落盘同步是进程级的一档,子会话跟着用:只在装配主会话时设,派子任务不改掉 /settings 里选过的值。
        if (main) setSessionSync(args.sessionSync ?? "turn");
        // 文件历史只记主会话;子代理的写入不保存改前内容。
        if (main) configureFileHistory(target, args.fileHistory ?? true);
        const base = buildTools({
          ...builtinToolOptions(args, boot.config, cwd, {
            catalog: () => skills.items,
            memory,
            toolPrompts,
          }),
          ...(main && { beforeWrite: fileHistoryHook(target) }),
        });
        if (main) {
          // 代码模式从同一张工具表调用,所以它里面的 shell 命令也经过这里。
          const tracker = createShellTracker({ log: target, cwd, trust: args });
          base.forEach((tool, i) => {
            if (tool.name === "bash" || tool.name === "powershell")
              base[i] = trackShell(tool, tracker);
          });
        }
        // 两个入口共用同scope目录与MCP来源,不另外持有工具或会话状态。
        const scopeTools = () =>
          state.agent?.tools ?? tools.filter((tool) => !args.disabledTools?.includes(tool.name));
        const sources = () => mcp?.sources() ?? [];
        const scopeActive = () => state.activated && !state.closed;
        base.push(
          createCodemode({
            log: target,
            tools: scopeTools,
            sources,
            active: scopeActive,
            ...(main && {
              // 退出期间状态栏仍会投影工具说明；已关闭的会话没有可用模型操作。
              models: (provider) => (state.closed ? [] : scope.registry.codemodeModels(provider)),
            }),
            ...(args.codemode && { settings: args.codemode }),
          }),
          createToolSearch({
            log: target,
            tools: scopeTools,
            sources,
            active: scopeActive,
          }),
        );
        tools.push(
          ...base.filter((t) => !ext.tools?.some((e) => e.name === t.name)),
          ...(ext.tools ?? []),
        );
        const bridge = createMcpBridge(scopeServers(scope), {
          signal: state.lifetime.signal,
          log: target,
          tools,
          connections,
          activate: false,
          ...(askUser && {
            askUser: (request, signal) =>
              askUser({ ...request, ...(target !== log && { subagent: true }) }, signal),
          }),
          onToolsRemoved: (names) => {
            if (state.activated && !state.closed) invalidateToolSelection(target, names);
          },
          ...(target.path && { artifactsDir: target.path.replace(/\.jsonl$/, ".mcp") }),
          ...(config && { mcp: config }),
          ...(reconnect && args.mcpReconnect && { reconnect: args.mcpReconnect }),
        });
        mcp = bridge;
        state.sources = () => bridge.sources();
        state.mcpChanged = () => {
          if (state.closed) return;
          bridge.updateServers(scopeServers(scope));
          options.onResourcesChanged?.();
        };
        await bridge.ready();
        // 子代理的工具表在建立时定下,之后连上的加不进去。
        if (target !== log) await bridge.waitForPending();
        // 子任务可独立恢复;只在其资源准备成功后记录实际使用的同一根。
        if (target !== log)
          recordSessionDirectory(target, cwd, environmentFor(args.promptSections)(cwd));
        return {
          scope,
          tools,
          mcp: bridge,
          slots: ext.slots,
          providers: ext.providers,
          contextChain: ext.contextChain,
          commands: ext.commands,
          inputHandlers: ext.inputHandlers,
          userShellHandlers: ext.userShellHandlers,
          cacheWarmingHandlers: ext.cacheWarmingHandlers,
          beforeOperationHandlers: ext.beforeOperationHandlers,
          beforeCompaction,
          onCompaction,
          onRun,
          onOperation: (operation: Parameters<typeof beforeOperation>[1]) =>
            notify({ type: "operation_end", operation }),
          bindAgent,
          activate,
          waitForStartup: () => started ?? Promise.resolve(),
          extensionHost: ext.host,
          extensionFlags: ext.extensionFlags,
          shortcuts: ext.shortcuts,
          messageRenderers: ext.messageRenderers,
          entryRenderers: ext.entryRenderers,
          toolRenderers: ext.toolRenderers,
          markdownTransform: ext.markdownTransform,
          dispose,
        };
      } catch (error) {
        try {
          await dispose();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            `Session initialization failed: ${errorMessage(error)}`,
          );
        }
        throw error;
      }
    }
    const disposeOwned = async (dispose: () => Promise<void>): Promise<void> => {
      const errors: unknown[] = [];
      try {
        await dispose();
      } catch (error) {
        errors.push(error);
      }
      if (!options.connections) {
        try {
          await connections.close();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "Session resource cleanup failed");
      code.dispose();
    };
    let root: Awaited<ReturnType<typeof assemble>>;
    try {
      root = await assemble(log, true);
      disposePrepared = undefined;
    } catch (error) {
      if (!options.connections) {
        try {
          await connections.close();
        } catch (cleanupError) {
          throw new AggregateError(
            [error, cleanupError],
            "Session initialization and cleanup failed",
          );
        }
      }
      throw error;
    }
    try {
      // execution、steering 只配置内置实现:扩展件在位时由件提供,直到 parts 选了 builtin。
      // 这样槽的归属只取决于装载的扩展与 parts,启动与恢复一致(快照会把缺省值也写成显式值)。
      // maxSteps、maxCost 例外:给了上限就用内置终止,上限不被扩展悄悄吃掉;未设置时快照里也没有它。
      const termination = builtinTermination(
        args.maxSteps,
        args.maxCost === undefined ? undefined : { limit: args.maxCost, estimate: sessionCost },
      );
      const parts = new PartRegistry(
        root.providers,
        args.parts ?? {},
        {
          ...(termination && { termination }),
          ...(args.execution && { execution: args.execution }),
          ...(args.steering === "turn" && { steering: queueToTurnEnd }),
        },
        termination ? ["termination"] : [],
        root.contextChain,
      );
      const slots: TurnDeps["slots"] = parts.resolve(root.slots);
      refreshProvider = (name) => {
        if (!rootExtensions.state.activated || rootExtensions.state.closed) return;
        const retained = options.current?.()?.choice ?? choice;
        if (retained.providerName !== name) {
          options.onResourcesChanged?.();
          return;
        }
        const next = registry.chooseOrNone(`${retained.providerName}/${retained.model}`, retained);
        choice = next;
        compaction.window = next.contextWindow;
        rootExtensions.state.agent?.refreshProvider(next.provider);
        options.onProviderChanged?.(next);
        options.onResourcesChanged?.();
      };
      const current = () =>
        options.current?.() ?? {
          model: prepareChoice(choice, compaction),
          tools: root.tools.filter((t) => !args.disabledTools?.includes(t.name)),
        };
      const modelFor: NonNullable<TaskToolOptions["modelFor"]> = (model, request) =>
        registry.resolveModel(model, {
          ...request,
          ...((request.compaction ?? current().model.compaction) && {
            compaction: request.compaction ?? current().model.compaction,
          }),
        });
      if (args.subagent && !root.tools.some((t) => t.name === "task")) {
        const task = sessions.tool({
          onContinuationError: options.onContinuationError,
          ...boot.config.subagents,
          ...(args.subagentMaxSteps != null && { maxSteps: args.subagentMaxSteps }),
          ...(args.subagentDepth !== undefined && { depth: args.subagentDepth }),
          steeringMode: () =>
            options.current?.()?.agent?.steeringMode ?? args.steeringMode ?? "one-at-a-time",
          followUpMode: () =>
            options.current?.()?.agent?.followUpMode ?? args.followUpMode ?? "one-at-a-time",
          model: () => current().model,
          tools: async (childLog, signal) => {
            // 子代理的工具以派发时父会话有的为准:父会话的服务器还在连接时先等它们。
            await waitForSources(() => root.mcp.sources(), signal, SOURCE_WAIT_MS);
            signal.throwIfAborted();
            // 初始化前固定名称与描述;执行闭包由 assemble 重新创建。
            const enabled = current().tools.filter((tool) => tool.exposure !== "hidden");
            const selected = new Map(enabled.map((t) => [t.name, t.description]));
            const selectedSkill = enabled.find((t) => t.name === "skill");
            const catalog = selectedSkill && skillCatalog(selectedSkill);
            const fork = async (target: EventLog, parent = rootExtensions): Promise<ChildTools> => {
              const resources = await assemble(target, false, parent);
              // 子会话用自己那份扩展实例解析同一份 parts;审批、插话、终止与执行沿用父会话已解析的槽。
              const childParts = new PartRegistry(
                resources.providers,
                parts.parts,
                {},
                [],
                resources.contextChain,
              );
              const beforeToolCall = childParts.slot("beforeToolCall");
              const afterToolCall = childParts.slot("afterToolCall");
              const assembleSlot = childParts.slot("assemble");
              // 目录与说明随派发固定;连接工具持续读取当前子scope,再受首次名单约束。
              const available = () => {
                const tools = resources.tools.filter((t) => !skillCatalog(t));
                if (catalog) tools.push(createSkillTool([...catalog]));
                return tools
                  .filter((t) => selected.has(t.name))
                  .map((t) => ({
                    ...t,
                    description: selected.get(t.name) ?? t.description,
                  }));
              };
              return {
                tools: available(),
                dispose: resources.dispose,
                fork: (nestedLog) => fork(nestedLog, resources.scope),
                bindAgent(bound, resumed) {
                  // bind发生在identity/type/depth筛选和嵌套task装配之后,这里才是最终允许集合。
                  const allowed = new Set(bound.tools.map((tool) => tool.name));
                  const task = bound.tools.find((tool) => tool.name === "task");
                  bound.setTools(() => [
                    ...available().filter((tool) => tool.name !== "task" && allowed.has(tool.name)),
                    ...(task ? [task] : []),
                  ]);
                  resources.bindAgent(bound, resumed);
                },
                beforeCompaction: resources.beforeCompaction,
                onCompaction: resources.onCompaction,
                onRun: resources.onRun,
                ...(beforeToolCall && { beforeToolCall }),
                ...(afterToolCall && { afterToolCall }),
                // 这四个槽在命令行宿主里只来自扩展:子会话用自己那份扩展实例的,不用根实例的闭包。
                requestSlots: {
                  ...(assembleSlot && { assemble: assembleSlot }),
                  ...(resources.slots?.providerRequest && {
                    providerRequest: resources.slots.providerRequest,
                  }),
                  ...(resources.slots?.providerResponse && {
                    providerResponse: resources.slots.providerResponse,
                  }),
                  ...(resources.slots?.stream && { stream: resources.slots.stream }),
                },
              };
            };
            return fork(childLog);
          },
          modelFor,
          ...(options.onChild && { onChild: options.onChild }),
          ...(options.onLog && { onLog: options.onLog }),
          slots: () => options.slots?.() ?? slots,
        });
        applyToolPrompts([task], toolPrompts);
        // 排在 MCP 工具之前:它们连上得有早有晚,task 的位置不能跟着变。
        const mcpNames = new Set(root.mcp.toolNames());
        const first = root.tools.findIndex((tool) => mcpNames.has(tool.name));
        root.tools.splice(first < 0 ? root.tools.length : first, 0, task);
      }
      // 完成时审查复用 task 的子会话:单独派发,不给模型新工具;花费上限照样数它。
      const review = createReview({
        log,
        sessions,
        cwd,
        mode: args.review,
        model: args.reviewModel,
        // 审查者的工具从主会话实际开着的工具里选:tools.disable 与扩展的替换照样生效。
        // 内置 read 换成一份独立记录的:主会话的 read 与 write 共用“上次看到的样子”,审查者读文件不该刷新它。
        tools: () =>
          current().tools.flatMap((t) =>
            t.name === "read"
              ? [isBuiltinRead(t) ? { ...t, execute: createReadTool({ cwd }).execute } : t]
              : t.name === "bash" || t.name === "powershell"
                ? [untracked(t)]
                : [],
          ),
        termination: (steps) =>
          builtinTermination(
            steps,
            args.maxCost === undefined ? undefined : { limit: args.maxCost, estimate: sessionCost },
          ),
        codeSteps: () => args.subagentMaxSteps ?? args.maxSteps,
        budget: (model) => {
          if (args.maxCost === undefined) return undefined;
          const selected = options.current?.()?.choice ?? choice;
          const locator = model ?? `${selected.providerName}/${selected.model}`;
          // 虚拟模型(会话的或 reviewModel 指定的)按路由到的模型计价,等请求时再查;这里只查能直接查到的。
          const virtual = model === undefined ? selected.virtual : registry.isVirtual(model);
          if (!virtual && !priceOf(locator)) return `maxCost is set, but ${locator} has no price`;
          const spent = sessionCost();
          return spent < args.maxCost ? undefined : `cost limit ${fmtUsd(args.maxCost)} reached`;
        },
        task: {
          onContinuationError: options.onContinuationError,
          model: () => current().model,
          modelFor,
          slots: () => options.slots?.() ?? slots,
          ...(options.onLog && { onLog: options.onLog }),
        },
        ...(options.onChild && { onChild: options.onChild }),
      });
      const mcpPolicy: McpPolicyAccess = {
        entries() {
          const inputs = rootExtensions.mcpInputs;
          return mcpServerDeclarations(
            inputs?.config,
            inputs?.project ?? null,
            rootExtensions.mcpRegistry.entries(),
          ).map(({ name, source, config }) => {
            const override = inputs?.overrides?.[name];
            return {
              name,
              source,
              exposure: override?.exposure ?? config.exposure ?? "codemode",
              toolExposure: structuredClone(override?.toolExposure ?? config.toolExposure ?? {}),
              editable:
                source === "config.json" ||
                (source === inputs?.project?.file && inputs?.useProject === true),
              ...(source === inputs?.project?.file &&
                inputs?.useProject !== true && { untrusted: true as const }),
              enabled: config.enabled !== false,
              overriddenFields: Object.keys(override ?? {}) as ("exposure" | "toolExposure")[],
            };
          });
        },
        projectInUse: () => rootExtensions.mcpInputs?.useProject === true,
        async update(name, field, value) {
          if (!rootExtensions.state.activated || rootExtensions.state.closed)
            throw new Error("This MCP session is inactive.");
          const entry = mcpPolicy.entries().find((entry) => entry.name === name);
          if (!entry) throw new Error(`MCP server ${name} is not configured.`);
          // 未受信目录的 .mcp.json 不参与本次会话,不替它改文件。
          if (entry.untrusted)
            throw new Error(
              `MCP server ${name} comes from an untrusted project's .mcp.json and is not in use.`,
            );
          if (!entry.editable)
            throw new Error(`MCP server ${name} is registered by an extension and is read-only.`);
          if (entry.overriddenFields?.includes(field))
            throw new Error(
              `MCP ${field} for ${name} is overridden by a startup flag. Restart without the corresponding flag to edit it.`,
            );
          const parsed = parseMcpSetting(field, value);
          const previous = rootExtensions.mcpInputs;
          if (!previous) throw new Error("MCP scope inputs are not prepared.");
          const next = structuredClone(previous);
          if (entry.source === "config.json") {
            if (!boot.settings.saveMcpSetting)
              throw new Error("User MCP settings are read-only in this host.");
            boot.settings.saveMcpSetting(name, field, parsed);
            const saved = mcpConfigOf(boot.config.mcp)?.servers?.[name];
            if (!saved) throw new Error(`User MCP server ${name} is no longer configured.`);
            next.config = {
              ...next.config,
              servers: { ...next.config?.servers, [name]: structuredClone(saved) },
            };
          } else {
            // 只有受信目录的项目服务器可编辑(见 editable);受信目录的文件内容不再逐版审核。
            saveProjectMcpSetting(cwd, name, field, parsed);
            const saved = readProjectMcpFile(cwd);
            if (!saved)
              throw new Error(
                "Project MCP settings were saved but the file is no longer available.",
              );
            next.project = saved;
          }
          if (rootExtensions.state.closed)
            throw new Error("MCP settings were saved but the session is closed.");
          const servers = scopeServers(rootExtensions, next);
          rootExtensions.mcpInputs = next;
          root.mcp.updateServers(servers);
          const mcpNames = new Set(root.mcp.toolNames());
          invalidateToolSelection(
            log,
            root.tools
              .filter(
                (tool) =>
                  mcpNames.has(tool.name) &&
                  tool.namespace?.name === name &&
                  tool.exposure !== "direct",
              )
              .map((tool) => tool.name),
          );
          await root.mcp.waitForPending(name);
          options.onResourcesChanged?.();
        },
      };
      return {
        args,
        sessions,
        cwd,
        get choice() {
          return options.current?.()?.choice ?? choice;
        },
        ...(initialized.preambleTarget !== undefined && {
          preambleTarget: initialized.preambleTarget,
        }),
        registry,
        settings: registry.settings,
        /** 花费上限用的查价;界面拿它算会话树的花费,与上限共用同一份累计。 */
        priceOf,
        switchRefusal,
        get model() {
          return options.current?.()?.model ?? prepareChoice(choice, compaction);
        },
        resolveModel: function resolve(request: ModelResolveRequest): ReturnType<ModelResolver> {
          // 这些拒绝都发生在用户消息入日志之后:日志只追加,它留在对话里,随下一条一起发出。报错照实说。
          // 循环开的一轮也是 user 消息,但不是用户亲手发的:不对它说这句。
          const refuse = (message: string) =>
            new Error(
              request.reason === "user" && !lastUserMessageIsLoopRun(request.events)
                ? `${message}${/[.!?]$/.test(message) ? "" : "."} Your message stays in the conversation and is sent together with your next one.`
                : message,
            );
          // 选中的件不在就不发请求:审批之类的件不能悄悄换成内置实现。
          const missing = parts.missing();
          if (missing.length) throw refuse(missingPartError(missing).message);
          const selected = options.current?.()?.choice ?? choice;
          if (selected.unavailable) throw refuse(selected.unavailable);
          const locator = `${selected.providerName}/${selected.model}`;
          const unpriced = (model: string) =>
            refuse(
              `maxCost is set, but ${model} has no price, so spending cannot be estimated. Set a price for the model or unset maxCost.`,
            );
          if (args.maxCost !== undefined) {
            // 虚拟模型自己没有价格,花费按它路由到的模型算:等解析出实际模型再查价(见下)。
            if (!selected.virtual && !priceOf(locator)) throw unpriced(locator);
            const spent = sessionCost();
            if (Number.isNaN(spent))
              throw refuse(
                "maxCost is set, but spending cannot be estimated: a request in this session reported no usage, or its model has no price. Unset maxCost to continue.",
              );
            if (spent >= args.maxCost)
              throw refuse(
                `This session's estimated cost ${fmtUsd(spent)} has reached maxCost ${fmtUsd(args.maxCost)}, so nothing was sent. Raise maxCost with --max-cost, or save a higher one in /settings and restart, to continue.`,
              );
          }
          const unchanged = () => {
            const current = options.current?.()?.choice ?? choice;
            return locator === `${current.providerName}/${current.model}`;
          };
          const attempt = registry.resolveModel(locator, request, log, () => {
            const current = options.current?.()?.choice ?? choice;
            return !rootExtensions.state.closed && unchanged() && !current.unavailable;
          });
          // 运行中可以换模型:虚拟模型还在选路时换掉了,就按新选的重新解析,不让这一轮失败。
          const resolved = attempt.catch((error: unknown) => {
            if (rootExtensions.state.closed || request.signal?.aborted || unchanged()) throw error;
            return resolve(request);
          });
          if (args.maxCost === undefined || !selected.virtual) return resolved;
          return Promise.resolve(resolved).then((model) => {
            // 用解析结果自带的价格或完整定位符查:裸模型名会撞上别的供应商的同名模型。
            if (!model.price && !priceOf(model.modelLocator)) throw unpriced(model.modelLocator);
            return model;
          });
        },
        tools: root.tools,
        slots,
        review,
        parts,
        mcp: root.mcp,
        mcpPolicy,
        memory,
        skills,
        commands: root.commands,
        inputHandlers: root.inputHandlers,
        userShellHandlers: root.userShellHandlers,
        // 到了花费上限就不再保活:下一轮反正发不出去,保活请求只会接着花钱。排在扩展的处理器之后,以它为准。
        cacheWarmingHandlers:
          args.maxCost === undefined
            ? root.cacheWarmingHandlers
            : [
                ...(root.cacheWarmingHandlers ?? []),
                () =>
                  sessionCost() < (args.maxCost as number)
                    ? undefined
                    : { action: "stop" as const },
              ],
        beforeOperationHandlers: root.beforeOperationHandlers,
        beforeCompaction: root.beforeCompaction,
        onCompaction: root.onCompaction,
        onRun: root.onRun,
        onOperation: root.onOperation,
        bindAgent: root.bindAgent,
        waitForStartup: root.waitForStartup,
        extensionHost: root.extensionHost,
        extensionFlags: root.extensionFlags,
        shortcuts: root.shortcuts,
        messageRenderers: root.messageRenderers,
        entryRenderers: root.entryRenderers,
        toolRenderers: root.toolRenderers,
        markdownTransform: root.markdownTransform,
        templates,
        resources: resourceInfo,
        toolPrompts,
        activate: () => {
          root.mcp.activate();
          directory.commit();
          code.activate();
          root.activate();
        },
        // runtime只是这一代执行资源;日志节点由Session跨代持有,宿主最后保存释放。
        dispose: () => disposeOwned(root.dispose),
      };
    } catch (error) {
      try {
        await disposeOwned(root.dispose);
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          `Session initialization failed: ${errorMessage(error)}`,
        );
      }
      throw error;
    }
  } catch (error) {
    try {
      await disposePrepared?.();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Session initialization and cleanup failed");
    } finally {
      code.dispose();
    }
    throw error;
  }
}
