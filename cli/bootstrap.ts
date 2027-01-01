// 两个入口(tui.ts 交互、run.ts 一次性)共用的组装:配置与模型、工具集、系统提示词、开始会话。只做拼装,不含界面。
// 参数解析在 args.ts,压缩策略装载在 strategies.ts,扩展模块在 extensions.ts,会话文件在 sessions.ts;
// 这里把它们再导出,入口与测试从 bootstrap 一处 import(重构块 6)。

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  addModel,
  type CacheRetention,
  clarookHome,
  commandLineModel,
  createProvider,
  defaultConfigPath,
  findApiKey,
  type KernelConfig,
  loadConfig,
  loadCredentials,
  modelNames,
  type ProviderConfig,
  type Resolved,
  removeCredential,
  resolveApiKey,
  resolveModel,
  setApiKey,
  type ToolPromptsConfig,
  unknownConfigKeys,
  unknownKeysNotice,
  unknownSettingKeys,
  updateConfig,
} from "../src/config.js";
import { now } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import { planTool } from "../src/plan.js";
import { recordSessionDirectory } from "../src/session-directory.js";
import { newSessionIdentity } from "../src/session-identity.js";
import { parseMcpSetting, setSetting } from "../src/settings.js";
import { replaceSetup } from "../src/setup.js";
import type { SystemSection } from "../src/system-prompt.js";
import type { Tool } from "../src/tools.js";
import {
  applyPreset,
  type CommonArgs,
  parseCommonArgs,
  resolveToolPrompts,
  skillsConfig,
} from "./args.js";
import type { ModelChoice, ModelSettings } from "./model-settings.js";
import {
  APPEND_SYSTEM_FILE,
  PROJECT_SETTINGS_FILE,
  type ProjectTrustChoice,
  projectDirectoryTrusted,
  projectSettings,
  SYSTEM_FILE,
} from "./project-trust.js";
import {
  automaticSkills,
  buildSystemPrompt,
  type DiscoverOptions,
  discoverSkills,
  environmentFor,
  findGitRoot,
  type Skill,
} from "./prompt.js";
import {
  capabilityNote,
  catalogProviders,
  catalogueModels,
  fetchRegistry,
  inferModelConfig,
  type Registry,
  readRegistryCache,
  resolveCapabilities,
  SNAPSHOT,
} from "./registry.js";
import type { ResourceDiagnostic, ResourceDiscovery } from "./resource-discovery.js";
import { openSession, sessionsDir } from "./sessions.js";
import { applyToolPrompts } from "./tool-prompts.js";
import { createBashTool, createPowerShellTool, powerShellAvailable } from "./tools/bash.js";
import { createEditCheck } from "./tools/checks.js";
import { createFetchTool, type FetchConfig } from "./tools/fetch.js";
import {
  type BeforeWrite,
  createEditTool,
  createFileViews,
  createReadTool,
  createWriteTool,
} from "./tools/fs.js";
import { createRememberTool, type MemoryFiles } from "./tools/memory.js";
import { createGlobTool, createGrepTool } from "./tools/search.js";
import { createSkillTool } from "./tools/skill.js";
import { shellTail } from "./tools/truncate.js";
import { plainDisplayText } from "./tui-format.js";
import { installedRoot } from "./update-check.js";

export * from "./args.js";
export * from "./extensions.js";
export {
  copySession,
  latestSession,
  newSessionPath,
  openSession,
  projectSessionsKey,
  sessionsDir,
} from "./sessions.js";
export * from "./strategies.js";
export { defaultConfigPath };

// 角色与规则。每条都是多家 harness 共有、对应一类实际出过的问题的做法;来源与取舍见 docs/architecture.html。
// 规则不点工具名:工具可以关掉或换成 PowerShell,而这一段在会话开始时就固定了;哪个工具做什么写在各工具描述里。
const BASE_PROMPT = [
  "You are a coding assistant working on the user's machine.",
  "- Prefer the dedicated tools over shell commands for reading and changing files. Make independent tool calls in the same turn.",
  "- Match the conventions of the surrounding code.",
  "- Files and changes you did not make may be the user's work. Do not revert, overwrite or delete them, and do not commit, unless asked.",
  // 验证句写“按使用方式跑一遍并看输出”:系统提示词里的这类句子在七个模型上平均提高解决率(来源与探针见架构文档第十七代)。
  "- Before you finish, run what you changed the way it is used (its tests, a build, or the program itself) and check the output. Re-reading the code is not verification.",
  "- Keep answers concise and name the file paths you worked on.",
].join("\n");

/** manual/ 下的主题页名,随系统提示词告诉模型;打包检查与用例核对它们都在。 */
export const MANUAL_PAGES = [
  "context",
  "settings",
  "prompts",
  "sessions",
  "tools",
  "subagents",
  "models",
  "mcp",
  "codemode",
  "extensions",
  "packages",
  "terminal",
  "rpc",
  "sdk",
];

export type Bootstrap = {
  config: KernelConfig;
  configCreated: boolean;
  /** 启动时给用户看的提示(配置与已受信项目设置里不认的键),一条一行;界面记进对话流,无界面打到 stderr。 */
  notices?: readonly string[];
  /** 允许模型目录联网刷新并在后台开始一次;offline 时宿主不调用。 */
  refreshCatalog(): void;
  /** cacheRetention 是本次启动解析出的保留档位;不给就是 short。 */
  choose(
    name?: string,
    providers?: Record<string, ProviderConfig>,
    options?: { cacheRetention?: CacheRetention },
  ): ModelChoice;
  /** 同 choose,但缺 key 时返回占位选择(unavailable 带原因)而不是抛错。 */
  chooseOrNone(name?: string, providers?: Record<string, ProviderConfig>): ModelChoice;
  settings: ModelSettings;
  /** 注册作用域仅替换模型验证,持久设置仍共用配置写入者。 */
  settingsFor(validateModel: (name: string) => void): ModelSettings;
  /** 把预设与配置缺省并进参数:显式参数 > 预设 > 配置 prompt 缺省 > 内置缺省。 */
  resolve(args: CommonArgs): CommonArgs;
};

const NO_PROVIDER = "none";

/** 占位 provider:任何请求都失败并指向 /login;/models 也不可用。 */
export function noProviderChoice(): ModelChoice {
  return {
    provider: {
      model: NO_PROVIDER,
      async complete() {
        throw new Error("No provider configured. Run /login to add an API key.");
      },
    },
    model: NO_PROVIDER,
    providerName: NO_PROVIDER,
    contextWindow: 128000,
  };
}

export function bootstrap(): Bootstrap {
  const loaded = loadConfig();
  let config = loaded.config;
  // 不认的键只警告不挡启动;项目设置按工作目录各查一次(换工作树会换目录)。
  const notices: string[] = [];
  const notice = (line: string | undefined) => {
    if (line && !notices.includes(line)) notices.push(line);
  };
  notice(unknownKeysNotice(defaultConfigPath(), unknownConfigKeys(config)));
  const checkedProjects = new Set<string>();
  const checkProject = (args: CommonArgs): CommonArgs => {
    const cwd = process.cwd();
    if (checkedProjects.has(cwd)) return args;
    const settings = projectSettings(cwd, args);
    if (!settings) return args;
    checkedProjects.add(cwd);
    notice(
      unknownKeysNotice(join(cwd, ".clarook", PROJECT_SETTINGS_FILE), unknownSettingKeys(settings)),
    );
    return args;
  };
  // 能力数据:模型对象里明写的 > models.dev > 供应商级配置 > 假设;出处随选择一起带到界面。
  const choose = (
    name?: string,
    providers?: Record<string, ProviderConfig>,
    options?: { cacheRetention?: CacheRetention },
  ): ModelChoice => {
    const r = resolveModel(providers ? { ...config, providers } : config, name);
    const caps = resolveCapabilities(r.providerName, r.provider, r.model, registryNow);
    const apiKey = resolveApiKey(r.providerName, r.provider);
    const resolved = {
      ...r,
      contextWindow: caps.contextWindow,
      ...(caps.maxTokens !== undefined && { maxTokens: caps.maxTokens }),
      ...(caps.effortLevels && { effortLevels: caps.effortLevels }),
      ...(caps.thinkingMode && !r.thinkingMode && { thinkingMode: caps.thinkingMode }),
      ...(caps.price && { price: caps.price }),
      ...(options?.cacheRetention && { cacheRetention: options.cacheRetention }),
      ...(caps.imageInput !== undefined && { imageInput: caps.imageInput }),
    };
    return {
      provider: createProvider(resolved, apiKey),
      model: r.model,
      providerName: r.providerName,
      contextWindow: caps.contextWindow,
      capabilitySource: caps.source,
      ...(caps.effortLevels && { effortLevels: caps.effortLevels }),
      ...(caps.price && { price: caps.price }),
    };
  };
  /** 没有 key 也要进界面:拿不到 provider 时返回占位,界面据此打开登录对话框。 */
  const chooseOrNone = (
    name?: string,
    providers?: Record<string, ProviderConfig>,
    options?: { cacheRetention?: CacheRetention },
  ): ModelChoice => {
    try {
      return choose(name, providers, options);
    } catch (err) {
      const message = (err as Error).message;
      if (!/no API key/.test(message)) throw err;
      return { ...noProviderChoice(), unavailable: message };
    }
  };
  const settingsFor = (validateModel: (name: string) => void): ModelSettings => ({
    defaultModel: () => config.default,
    priceFor: (model) => {
      try {
        // 与选模型时同一条来源链:配置里明写的价格优先,没写就用模型目录的。
        const r = resolveModel(config, model);
        return resolveCapabilities(r.providerName, r.provider, r.model, registryNow).price;
      } catch {
        return undefined;
      }
    },
    cacheFor: (model) => {
      try {
        return modelCacheFacts(resolveModel(config, model));
      } catch {
        return undefined;
      }
    },
    listModels: () =>
      Object.entries(config.providers).flatMap(([pn, p]) => modelNames(p).map((m) => `${pn}/${m}`)),
    // 与能力数据用同一份登记簿:列出来的模型一定查得到窗口、价格与写法。
    catalogueModels: () => {
      const credentials = loadCredentials();
      return Object.entries(config.providers).flatMap(([name, p]) =>
        findApiKey(name, p, process.env, credentials)
          ? catalogueModels(registryNow, p).map((model) => `${name}/${model}`)
          : [],
      );
    },
    switchModel: (name) => choose(name),
    setKey: (providerName, key) => {
      setApiKey(config, providerName, key);
    },
    removeKey: (providerName) => {
      if (!config.providers[providerName]) throw new Error(`unknown provider "${providerName}"`);
      removeCredential(providerName);
    },
    providers: () =>
      Object.entries(config.providers).map(([name, p]) => ({
        name,
        protocol: p.protocol,
        ...(p.requiresApiKey !== undefined && { requiresApiKey: p.requiresApiKey }),
        ...(p.apiKeyEnv && { env: p.apiKeyEnv }),
        ...(() => {
          const found = findApiKey(name, p);
          return found ? { keySource: found.source } : {};
        })(),
        models: modelNames(p),
      })),
    verifyKey: async (providerName, key, signal) => {
      const p = config.providers[providerName];
      if (!p) throw new Error(`unknown provider "${providerName}"`);
      const r = resolveModel(config, `${providerName}/${modelNames(p)[0] ?? ""}`);
      const provider = createProvider(r, key);
      if (!provider.listModels) return [];
      return provider.listModels(signal);
    },
    setDefault: (model) => {
      validateModel(model);
      config = updateConfig((current) => ({ ...current, default: model }));
    },
    // 配置里没有的模型:models.dev 命中只写名字(数据保持活的)→ 抄最像的 → 只写名字按假设。
    describeModel: async (providerName, modelId) => {
      const p = config.providers[providerName];
      if (!p) throw new Error(`unknown provider "${providerName}"`);
      return inferModelConfig(providerName, p, modelId, await registry());
    },
    addModel: (providerName, model) => {
      config = addModel(providerName, model);
    },
    // offline 时手上只有快照或旧缓存;登录目录据此说明为什么是空的。
    catalogProviders: async () => ({
      ...catalogProviders(await registry()),
      ...(!online && { offline: true }),
    }),
    // 登录里从目录新增供应商:只加不改,同名已有时报错,不覆盖用户写过的条目。
    addProvider: (name, provider) => {
      config = updateConfig((current) => {
        if (Object.hasOwn(current.providers, name))
          throw new Error(`Provider ${name} is already in the config.`);
        return { ...current, providers: { ...current.providers, [name]: provider } };
      });
    },
    // /settings:只改 defaults 下的那一个键,其余原样落盘。
    saveSetting: (key, value) => {
      config = updateConfig((current) => {
        if (key === "model" && value != null) validateModel(String(value));
        return { ...current, defaults: setSetting(current.defaults, key, value) };
      });
    },
    saveSettings: (values) => {
      config = updateConfig((current) => {
        let defaults = current.defaults ?? {};
        for (const [key, value] of Object.entries(values)) {
          if (key === "model" && value != null) validateModel(String(value));
          defaults = setSetting(defaults, key, value);
        }
        return { ...current, defaults };
      });
    },
    saveMcpSetting: (server, field, value) => {
      const parsed = parseMcpSetting(field, value);
      config = updateConfig((current) => {
        const servers = current.mcp?.servers as Record<string, Record<string, unknown>> | undefined;
        if (!servers || !Object.hasOwn(servers, server) || !servers[server])
          throw new Error(`User MCP server ${server} is no longer configured.`);
        return {
          ...current,
          mcp: {
            ...current.mcp,
            servers: { ...servers, [server]: { ...servers[server], [field]: parsed } },
          },
        };
      });
    },
    listPresets: () =>
      Object.entries(config.presets ?? {}).map(([name, values]) => ({
        name,
        values: structuredClone(values),
      })),
    savePreset: (name, values) => {
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name) ||
        ["recommended", "__proto__", "constructor", "prototype"].includes(name)
      ) {
        throw new Error(
          "Use 1–64 letters, digits, hyphens or underscores; choose a name other than recommended.",
        );
      }
      config = updateConfig((current) => {
        if (Object.hasOwn(current.presets ?? {}, name))
          throw new Error(`Preset ${name} already exists. Choose a new name.`);
        const next = {
          ...current,
          presets: { ...current.presets, [name]: structuredClone(values) },
        };
        const args = applyPreset(parseCommonArgs(["--preset", name]), next);
        if (args.model) validateModel(args.model);
        return next;
      });
    },
    usePreset: (name) => {
      config = updateConfig((current) => {
        // recommended 就是跟随内置缺省:清掉登记的键,不把当前的内置值写进配置。
        const values = name === "recommended" ? {} : current.presets?.[name];
        if (!values) throw new Error(`No preset named ${name}.`);
        const next = { ...current, defaults: replaceSetup(current.defaults, values) };
        const args = applyPreset(parseCommonArgs([]), next);
        if (args.model) validateModel(args.model);
        return next;
      });
    },
    capabilityNote: async (providerName, modelId) => {
      const p = config.providers[providerName];
      if (!p) return "";
      return capabilityNote(await registry(), providerName, p, modelId);
    },
  });
  const settings = settingsFor((name) => {
    resolveModel(config, name);
  });
  // 启动先用缓存或内置快照。宿主解析完参数后调用 refreshCatalog 才联网:后台检查 24 小时有效期,
  // 本次启动只请求一次,失败沿用旧数据。offline 时宿主不调用,这里就始终用本地数据。
  // 缓存只读一次、解析一次:数据与 mtime 一并交给 fetchRegistry 判断新鲜度。
  const registryCache = readRegistryCache() ?? null;
  let registryNow: Registry = registryCache?.data ?? SNAPSHOT;
  const noticed = new Set<string>();
  let registryOnce: Promise<Registry | undefined> | undefined;
  let online = false;
  const registry = () => {
    if (!online) return Promise.resolve(registryNow);
    registryOnce ??= fetchRegistry({ cached: registryCache }).then((r) => {
      if (r) registryNow = r;
      return registryNow;
    });
    return registryOnce;
  };
  return {
    get config() {
      return config;
    },
    configCreated: loaded.created,
    notices,
    refreshCatalog: () => {
      online = true;
      void registry();
    },
    choose,
    chooseOrNone,
    settings,
    settingsFor,
    // 只有命令行 --model 的值做模糊匹配;会话记录恢复的名字与预设里的不做。
    // 换会话会重新解析,说明只打一次;第一次解析时界面还没起来,一次性输出也不占 stdout。
    resolve: (args) => {
      if (!args.modelExplicit || args.model === undefined)
        return checkProject(applyPreset(args, config));
      const { model, notice } = commandLineModel(
        config,
        args.model,
        () => settings.catalogueModels?.() ?? [],
      );
      if (notice && !noticed.has(notice)) {
        noticed.add(notice);
        console.error(notice);
      }
      return checkProject(applyPreset({ ...args, model }, config));
    },
  };
}

/** 记忆文件:项目级 = git 根(或 cwd)的 AGENTS.md;用户级 = ~/.clarook/AGENTS.md。 */
export function memoryFiles(cwd = process.cwd()): MemoryFiles {
  const projectRoot = findGitRoot(cwd) ?? resolve(cwd);
  return { project: join(projectRoot, "AGENTS.md"), user: join(clarookHome(), "AGENTS.md") };
}

export type BuildToolsOptions = {
  cwd?: string;
  memory?: MemoryFiles;
  skills?: Skill[];
  fetchConfig?: FetchConfig;
  toolPrompts?: ToolPromptsConfig;
  plan?: boolean;
  search?: boolean;
  powershell?: boolean;
  /** write 与 edit 改动文件之前的回调(文件历史)。 */
  beforeWrite?: BeforeWrite;
  /** write 与 edit 写入成功后运行的检查命令(设置 afterEdit)。 */
  afterEdit?: string;
  /** bash 与 powershell 的输出上限,KiB(设置 shellOutput)。 */
  shellOutput?: number;
};

/**
 * 由参数与配置拼内置工具选项(beforeWrite 除外,文件历史只归界面与无界面的主会话)。
 * SDK 缺省会话与 once 经这一处得到同一份工具集。skill 工具只在 prompt.skills.load 为 tool 时装,
 * 这时才调 catalog 取技能目录;memory 与 toolPrompts 调用方已算好时传进来,不重算。
 */
export function builtinToolOptions(
  args: CommonArgs,
  config: KernelConfig,
  cwd: string,
  given: {
    catalog: () => readonly Skill[];
    memory?: MemoryFiles | undefined;
    toolPrompts?: ToolPromptsConfig;
  },
): BuildToolsOptions {
  const memory = "memory" in given ? given.memory : args.memory ? memoryFiles(cwd) : undefined;
  return {
    cwd,
    ...(memory && { memory }),
    ...(args.skillsLoad === "tool" && {
      skills: automaticSkills(given.catalog(), skillsConfig(args)),
    }),
    ...(config.fetch && { fetchConfig: config.fetch }),
    toolPrompts: given.toolPrompts ?? resolveToolPrompts(args, config),
    plan: args.plan ?? false,
    search: args.searchTools ?? false,
    powershell: args.powershell ?? false,
    ...(args.afterEdit && { afterEdit: args.afterEdit }),
    ...(args.shellOutput !== undefined && { shellOutput: args.shellOutput }),
  };
}

/** 创建内置工具。会话和子任务的资源装配由 session-runtime 负责。 */
export function buildTools(opts: BuildToolsOptions = {}): Tool[] {
  const cwd = opts.cwd ?? process.cwd();
  // 读、写、改共用一份“模型上次看到的样子”,整文件写入前据此发现别处的改动。
  const views = createFileViews();
  const writeHooks = {
    ...(opts.beforeWrite && { beforeWrite: opts.beforeWrite }),
    ...(opts.afterEdit && { afterWrite: createEditCheck(opts.afterEdit, cwd) }),
    views,
  };
  const truncate = shellTail(opts.shellOutput);
  // 工厂创建独立执行闭包;只有共享的 plan 描述需要复制。
  const base: Tool[] = [
    createReadTool({ cwd, views }),
    createWriteTool(cwd, writeHooks),
    createEditTool(cwd, writeHooks),
    createBashTool({ cwd, truncate, ...(opts.search && { search: true }) }),
    ...(opts.powershell && powerShellAvailable() ? [createPowerShellTool({ cwd, truncate })] : []),
    // 缺省只有读、写、改、bash 与 fetch。搜索与计划工具要开才有:实测里模型用 bash 搜索,
    // 这三个工具几乎没被调用,定义却随每次请求发送。
    ...(opts.search ? [createGrepTool({ cwd }), createGlobTool(cwd)] : []),
    createFetchTool({ ...(opts.fetchConfig && { config: opts.fetchConfig }) }),
    ...(opts.plan ? [{ ...planTool }] : []),
  ];
  if (opts.memory) base.push(createRememberTool(opts.memory));
  if (opts.skills?.some((s) => !s.disableModelInvocation)) base.push(createSkillTool(opts.skills));
  applyToolPrompts(base, opts.toolPrompts);
  return base;
}

/** 系统提示词:--system-prompt 换掉角色与规则,--append-system-prompt 追加;其余各段照 prompt.sections。 */
type PromptArgs = Pick<
  CommonArgs,
  | "systemPromptFile"
  | "appendSystemPromptFile"
  | "memory"
  | "claudeInstructions"
  | "promptSections"
  | "instructionsAs"
  | "skillsMode"
  | "skillsInclude"
  | "skillsLoad"
  | "skillsSources"
  | "trust"
  | "projectTrust"
>;

/** 没有明确指定时按约定文件:已受信项目的 .clarook 在前,用户目录在后;同名不合并,被盖过的那份不读。 */
function conventionalSystemFile(
  name: string,
  cwd: string,
  choice: ProjectTrustChoice,
  home = clarookHome(),
): { path?: string; shadowed?: string } {
  const project = join(cwd, ".clarook", name);
  const user = join(home, name);
  if (existsSync(project) && projectDirectoryTrusted(cwd, choice))
    return { path: project, ...(existsSync(user) && { shadowed: user }) };
  return existsSync(user) ? { path: user } : {};
}

/**
 * 用户目录的约定文件被项目同名文件盖过时的说明:那份文件整段不进提示词,不说出来用户无从得知。
 * 命令行或配置点名了文件时约定文件不参与,也就没有谁盖过谁。
 */
export function systemFileDiagnostics(
  args: Pick<PromptArgs, "systemPromptFile" | "appendSystemPromptFile" | "trust" | "projectTrust">,
  cwd: string,
): ResourceDiagnostic[] {
  const names = [
    ...(args.systemPromptFile ? [] : [SYSTEM_FILE]),
    ...(args.appendSystemPromptFile ? [] : [APPEND_SYSTEM_FILE]),
  ];
  return names.flatMap((name) => {
    const { path, shadowed } = conventionalSystemFile(name, cwd, args);
    return path && shadowed
      ? [
          {
            kind: "system" as const,
            path: shadowed,
            message: `${shadowed} is not used: the project's ${path} replaces it.`,
            collision: { name, winnerPath: path, loserPath: shadowed },
          },
        ]
      : [];
  });
}

export function systemPromptFor(
  args: PromptArgs,
  cwd = process.cwd(),
  /** 已准备的技能可直接用于明确重建;目录覆盖用于隔离来源。 */
  sources: DiscoverOptions & { skillDiscovery?: ResourceDiscovery<Skill> } = {},
): {
  system: SystemSection[];
  /** 改放首条 user 消息的段(--instructions-as user)。 */
  preamble: { name: string; text: string }[];
  skillDiscovery: ResourceDiscovery<Skill>;
} {
  const read = (p: string | undefined) => (p ? readFileSync(resolve(cwd, p), "utf8") : undefined);
  const conventional = (name: string) => conventionalSystemFile(name, cwd, args, sources.home).path;
  const replace = read(args.systemPromptFile ?? conventional(SYSTEM_FILE));
  const append = read(args.appendSystemPromptFile ?? conventional(APPEND_SYSTEM_FILE));
  const skillDiscovery =
    sources.skillDiscovery ??
    discoverSkills(cwd, {
      ...(args.skillsSources && { sources: args.skillsSources }),
      ...(sources.home && { home: sources.home }),
      ...(sources.root && { root: sources.root }),
    });
  // 指向自带文档:用户问到 Clarook 自己的设置、命令或扩展时,模型有处可查。路径随安装固定,不影响前缀缓存。
  // 与 pi 相同:README 是目录,正文按主题分页;列出页名,模型多数时候不用先读目录。
  const docs = installedRoot();
  const built = buildSystemPrompt({
    base: docs
      ? `${BASE_PROMPT}\n- For questions about Clarook itself, read its docs: ${join(docs, "README.md")} is the index, and ${join(docs, "manual")} has one page per topic (${MANUAL_PAGES.join(", ")}).`
      : BASE_PROMPT,
    cwd,
    // Claude Code 的用户级 CLAUDE.md 缺省一并读入;设置关掉时只读 Clarook 自己的。
    discover: { ...sources, claudeInstructions: args.claudeInstructions !== false },
    ...(replace !== undefined && { replace }),
    ...(append !== undefined && { append }),
    ...(args.promptSections && { sections: args.promptSections }),
    memory: args.memory ?? false,
    ...(args.instructionsAs && { instructionsAs: args.instructionsAs }),
    catalog: skillDiscovery.items,
    skills: skillsConfig(args),
  });
  return {
    system: built.sections,
    preamble: built.preamble.map((s) => ({ name: s.name, text: s.text })),
    skillDiscovery,
  };
}

/** 已取得日志后才初始化正文;命令行路径需先完成扩展参数解析。 */
export function initializeSession(
  session: { log: EventLog; resumed: boolean },
  args: PromptArgs,
  choice: Pick<ModelChoice, "model">,
  cwd: string,
  commitDirectory = () =>
    recordSessionDirectory(
      session.log,
      resolve(cwd),
      environmentFor(args.promptSections)(resolve(cwd)),
    ),
  skillDiscovery?: ResourceDiscovery<Skill>,
): { skillDiscovery?: ResourceDiscovery<Skill>; preambleTarget?: number } {
  const { log } = session;
  if (session.resumed) {
    const last = [...log.events]
      .reverse()
      .find((event) => event.type === "session/start" || event.type === "session/model");
    if (last && "model" in last && last.model !== choice.model)
      log.append({ type: "session/model", at: now(), model: choice.model });
    return {};
  }
  const prompt = systemPromptFor(args, cwd, { ...(skillDiscovery && { skillDiscovery }) });
  log.append({ type: "session/start", at: now(), model: choice.model, system: prompt.system });
  log.append(newSessionIdentity());
  commitDirectory();
  let preambleTarget: number | undefined;
  if (prompt.preamble.length)
    preambleTarget = log.append({
      type: "user/message",
      at: now(),
      text: prompt.preamble.map((part) => part.text).join("\n\n"),
    });
  for (const { message } of prompt.skillDiscovery.diagnostics)
    log.append({
      type: "ext/event",
      at: now(),
      source: "skills",
      kind: "load-error",
      payload: { message: plainDisplayText(message) },
    });
  return {
    skillDiscovery: prompt.skillDiscovery,
    ...(preambleTarget !== undefined && { preambleTarget }),
  };
}

/**
 * 开始会话:openSession 取得日志,再由 initializeSession 落 session/start 或在恢复时补 session/model。
 * 生产路径(session-runtime、sdk-default)已分开调用这两步;这个合起来的写法目前只有测试在用。
 */
export function beginSession(
  args: Pick<CommonArgs, "resume" | "continue"> & PromptArgs,
  choice: Pick<ModelChoice, "model">,
  cwd = process.cwd(),
  dir = sessionsDir(),
): {
  log: EventLog;
  sessionFile: string;
  resumed: boolean;
  skillDiscovery?: ResourceDiscovery<Skill>;
  preambleTarget?: number;
} {
  const s = openSession(args, dir);
  return { ...s, ...initializeSession(s, args, choice, cwd) };
}

/** 缓存保活要的两件事:当前保留档位的存活期与思考方式。模型没给这一档的存活期就没有资格。 */
export function modelCacheFacts(
  resolved: Resolved,
  retention: CacheRetention = "short",
): NonNullable<ReturnType<NonNullable<ModelSettings["cacheFor"]>>> {
  const ttlSeconds = resolved.promptCache?.[retention];
  return {
    ...(ttlSeconds !== undefined && { ttlSeconds }),
    ...(resolved.thinkingMode && { thinkingMode: resolved.thinkingMode }),
  };
}
