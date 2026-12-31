import { join, resolve } from "node:path";
import {
  keepCheckpointRatio,
  keepCheckpointTokens,
  keepRatio,
  keepRecentTokens,
  type PreservationPolicy,
} from "../src/compaction.js";
import {
  DEFAULT_COMPACTION_SETTINGS,
  renamedSummaryTemplateError,
  SUMMARY_TEMPLATES,
} from "../src/compaction-presets.js";
import {
  defaultConfigPath,
  type ExtensionOptions,
  type KernelConfig,
  type Preset,
  type PromptSectionName,
  type ResultView,
  type SkillsConfig,
  type ToolPromptStyle,
  type ToolPromptsConfig,
} from "../src/config.js";
import {
  COMPACTION_TRIGGERS,
  type CompactionTiming,
  type CompactionTrigger,
  type ExecutionPolicy,
} from "../src/loop.js";
import {
  EFFORT_LEVELS,
  type EffortLevel,
  parseEffort,
  splitEffortSuffix,
} from "../src/provider.js";
import {
  getSetting,
  isCompactionModulePath,
  type McpSettingValues,
  PRESET_SETTINGS,
  parseExtensionOptions,
  parseParts,
  parseSetting,
  parseSkillSources,
  type SettingType,
  setSetting,
  settingDef,
} from "../src/settings.js";
import { sameSetting } from "../src/setup.js";
import type { LoadedExtensionFlag } from "./extensions.js";
import { remotePackageSource } from "./packages.js";
import { PROJECT_SETTINGS_FILE, projectSettings, projectTrustKey } from "./project-trust.js";
import { worktreeNameProblem } from "./worktree.js";

function parseRegisteredSetting(key: string, value: string): unknown {
  const def = settingDef(key);
  if (!def) throw new Error(`Unknown setting ${key}`);
  return parseSetting(def, value);
}

export type CommonArgs = {
  /** 代码执行设置按字段合并,显式 CLI 值优先。 */
  codemode?: Preset["codemode"];
  model?: string;
  inputErrorPolicy?: "stop" | "continue";
  lifecycleErrorPolicy?: "stop" | "continue";
  effort?: EffortLevel;
  /** 内置名 summary | llm | clear | pipeline | native,或一个导出 CompactionStrategy 的模块路径(.mjs/.js/.ts)。 */
  compaction: string;
  subagent: boolean;
  fold: boolean;
  /** 折叠时保留的结果行数(配置 foldLines)。 */
  foldLines?: number;
  /** 每个工具的结果可见度(配置 results)。 */
  results?: Record<string, ResultView>;
  /** 事实附注开关(配置 facts)。 */
  facts?: { repeats?: boolean; slow?: boolean; date?: boolean };
  /** plan 工具总开关(配置 plan)。 */
  plan?: boolean;
  /** grep 与 glob 工具(配置 searchTools)。 */
  searchTools?: boolean;
  /** powershell 工具(配置 powershell);只在原生 Windows 上生效。 */
  powershell?: boolean;
  /** 保存 write、edit 与 shell 命令改动前的文件(配置 fileHistory)。 */
  fileHistory?: boolean;
  /** 关掉的工具(配置 tools.disable)。 */
  disabledTools?: string[];
  /** 计划复述的步数(配置 planReminder)。 */
  planReminder?: number;
  /** 主请求的瞬时错误是否自动重试(配置 autoRetry)。 */
  autoRetry?: boolean;
  cacheWarming?: Preset["cacheWarming"];
  /** 提示缓存保留档位(配置 cacheRetention)。 */
  cacheRetention?: Preset["cacheRetention"];
  /** 账簿保持展开的最新步数(配置 foldSteps)。 */
  foldSteps?: number;
  externalEditor?: string;
  doubleEscape?: Preset["doubleEscape"];
  statusStyle?: Preset["statusStyle"];
  theme?: string;
  inlineImages?: Preset["inlineImages"];
  mermaid?: Preset["mermaid"];
  animation?: Preset["animation"];
  redraw?: Preset["redraw"];
  offline?: boolean;
  imageWidthCells?: number;
  statusWidgets?: string[];
  showCostEstimate?: boolean;
  /** 屏幕模式(--screen / 配置 screen)。 */
  screen?: "alt" | "main";
  /** 编辑后检查命令(--after-edit / 配置 afterEdit)。 */
  afterEdit?: string;
  /** 桌面通知(--notify / 配置 notify)。 */
  notify?: "unfocused" | "always" | "off";
  checkUpdates?: boolean;
  /** 恢复指定会话文件。 */
  resume?: string;
  /** --resume 没给文件:界面启动后打开会话选择器;界面之外报错。 */
  resumePicker?: boolean;
  /** 恢复最近一次会话。 */
  continue: boolean;
  /** --name:启动时给会话起的显示名。 */
  name?: string;
  systemPromptFile?: string;
  appendSystemPromptFile?: string;
  maxSteps?: number;
  /** 会话估算花费上限(美元)。 */
  maxCost?: number;
  /** 一轮改过文件后的独立审查(--review / 配置 review)。 */
  review?: Preset["review"];
  /** 审查者模型(--review-model / 配置 reviewModel)。 */
  reviewModel?: string;
  subagentMaxSteps?: number | null;
  subagentDepth?: number;
  subagentMaxConcurrent?: number;
  subagentCompletion?: "continue" | "notify";
  json: boolean;
  help: boolean;
  /** 本次运行对项目资源的决定(--trust / --no-trust):盖过记住的许可与 projectTrust,不保存。 */
  trust?: boolean;
  /** --trust 所指目录的键,applyPreset 按启动目录填;换目录后重新解析参数时原样带着。 */
  trustRoot?: string;
  /** --worktree [NAME]:会话在受信仓库的新 git 工作树里跑;true 表示没给名字,由入口按时间生成。 */
  worktree?: string | true;
  /** 项目设置层盖住的设置在没有项目层时的值(键 → 值);见 userSettings。 */
  withoutProject?: Record<string, unknown>;
  /** 项目资源未受信时的缺省做法;只来自命令行之外的用户配置与预设,项目 settings.json 不能设。 */
  projectTrust?: Preset["projectTrust"];
  /** 工具描述风格槽:命令行 > 预设 > 配置 > guided。 */
  toolPrompts?: ToolPromptStyle;
  /** 插话槽:step 缺省;turn = 留言等到模型停止调用工具。 */
  steering?: "step" | "turn";
  steeringMode?: Preset["steeringMode"];
  followUpMode?: Preset["followUpMode"];
  /** 保留策略:auto、"tokens N" 或 "ratio X";不给用内置缺省。 */
  preservation?: string;
  /** 压缩触发:threshold / manual / remind;不给用内置缺省 threshold。 */
  compactionTrigger?: CompactionTrigger;
  /** 仅threshold自动检查;缺省请求前加自然回合后。 */
  compactionTiming?: CompactionTiming;
  /** 自动压缩余量(token);不给用内置缺省 16384。 */
  compactionReserve?: number;
  /** 提早压缩的窗口比例;0 关闭,开启建议 0.8。 */
  compactionRatio?: number;
  compactionPrompt?: string;
  compactionMaxTokens?: number;
  compactionAcceptance?: NonNullable<Preset["compactionAcceptance"]>;
  compactionAppendCallPaths?: boolean;
  compactionLogPointer?: boolean;
  /** 预设名:从配置 presets 取缺省参数;显式给的参数优先。 */
  preset?: string;
  /** 跨会话记忆:缺省关。 */
  memory?: boolean;
  /** 读 ~/.claude/CLAUDE.md 作用户级指令;缺省开。 */
  claudeInstructions?: boolean;
  /** Claude Code 命令目录作提示词模板;缺省开。 */
  claudeCommands?: boolean;
  /** 系统提示词的段与顺序。 */
  promptSections?: PromptSectionName[];
  /** 项目指令与记忆放 system 还是首条 user 消息。 */
  instructionsAs?: "system" | "user";
  /** 技能调用方式、自动范围与加载方式。 */
  skillsMode?: "manual" | "auto";
  skillsInclude?: "all" | string[];
  skillsLoad?: "read" | "tool";
  skillsSources?: Record<string, "on" | "off">;
  /** 执行槽:sequential 缺省;parallel = 并行安全的相邻只读调用同时跑。 */
  execution?: ExecutionPolicy;
  /** 槽 → 选中的件(builtin 或扩展件名);--part 与各层配置按键合并,高层优先。 */
  parts?: Preset["parts"];
  /** 扩展模块路径(可多个):default 导出一个函数,返回要加的工具与槽实现。 */
  extensions: string[];
  /** --extension 给的包来源(npm:、git:、地址):只在本次调用试用,不写进声明。 */
  tryPackages: string[];
  extensionDiscovery?: Preset["extensionDiscovery"];
  extensionOptions?: ExtensionOptions;
  mcpReconnect?: string[];
  /** 轮换键与 RPC cycle_model 的范围(配置 modelCycle)。 */
  modelCycle?: string[];
  /** CLI 对合并后的原服务器声明作临时覆盖,不保存另一层配置。 */
  mcpOverrides?: Record<string, Partial<McpSettingValues>>;
  saveInputs?: boolean;
  /** 会话文件何时同步到盘上(配置 sessionSync)。 */
  sessionSync?: "full" | "turn" | "off";
  /** 一次性模式:把每条事件以 JSON 行写到 stdout(事件流输出)。 */
  events: boolean;
  /** 非选项参数(一次性模式的任务文本)。 */
  rest: string[];
  /** 这几项有内置缺省值,记下是否显式给过,预设才知道能不能覆盖。 */
  compactionExplicit?: boolean;
  subagentExplicit?: boolean;
  maxStepsExplicit?: boolean;
  maxCostExplicit?: boolean;
  foldExplicit?: boolean;
  /** 第一遍解析跳过了不认识的选项(留给扩展旗标):它们的值混在 rest 里,rest 不能当作用户的文字。 */
  unknownDeferred?: boolean;
  /** model 来自命令行 --model:只有它在解析不中时做模糊匹配,会话记录与预设里的名字不做。 */
  modelExplicit?: boolean;
};

/**
 * 同一份设置,项目设置层盖住的键换回用户自己那几层的值。会话快照与换会话用这一份:
 * 项目定的命令、扩展与设置只在项目受信的那次准备里由项目层给出,不跟着会话走到 --no-trust 或别的目录。
 */
export function userSettings(args: CommonArgs): Preset {
  let values = settingsFromArgs(args);
  for (const [key, value] of Object.entries(args.withoutProject ?? {}))
    values = setSetting(values, key, value);
  return values;
}

/** 给设置工作台一份解析后的启动快照,不把配置文件的后来变化当成运行中的值。 */
export function settingsFromArgs(args: CommonArgs): Preset {
  const values: Record<string, unknown> = {
    ...args,
    "subagents.maxSteps": args.subagentMaxSteps,
    "subagents.depth": args.subagentDepth,
    "subagents.maxConcurrent": args.subagentMaxConcurrent,
    "subagents.completion": args.subagentCompletion,
    "tools.disable": args.disabledTools,
    "facts.repeats": args.facts?.repeats,
    "facts.slow": args.facts?.slow,
    "facts.date": args.facts?.date,
    "prompt.sections": args.promptSections,
    "prompt.instructionsAs": args.instructionsAs,
    "prompt.memory": args.memory,
    "prompt.claudeInstructions": args.claudeInstructions,
    "prompt.claudeCommands": args.claudeCommands,
    "prompt.skills.mode": args.skillsMode,
    "prompt.skills.include": args.skillsInclude,
    "prompt.skills.load": args.skillsLoad,
    "prompt.skills.sources": args.skillsSources,
  };
  let snapshot: Preset = {};
  for (const def of PRESET_SETTINGS)
    snapshot = setSetting(
      snapshot,
      def.key,
      (def.key.startsWith("codemode.")
        ? args.codemode?.[def.key.slice(9) as keyof NonNullable<Preset["codemode"]>]
        : values[def.key]) ?? def.builtin,
    );
  return snapshot;
}

/** 保留策略的文字形态 → 实现、显示名与保留量(kept:token 数,ratio 时是小于 1 的比例):配置、预设、命令行、/preservation 共用一种写法。 */
export function parsePreservation(
  spec: string,
  strategy = DEFAULT_COMPACTION_SETTINGS.compaction,
): { policy: PreservationPolicy; label: string; kept(window: number): number } {
  const tokens = strategy === "summary" ? keepCheckpointTokens : keepRecentTokens;
  const ratio = strategy === "summary" ? keepCheckpointRatio : keepRatio;
  if (spec === "auto") {
    const budget = (window: number) => Math.min(20000, Math.floor(window / 4));
    return {
      policy: (events, window) => tokens(budget(window))(events, window),
      label: "Automatic token tail",
      kept: budget,
    };
  }
  const m = spec.trim().match(/^(tokens|ratio)\s+([\d.]+)$/);
  if (!m) throw new Error(`preservation must be "auto", "tokens N" or "ratio X", got "${spec}"`);
  const n = Number(m[2]);
  if (!Number.isFinite(n)) throw new Error(`preservation ${m[1]} must be a finite number`);
  if (m[1] === "tokens") {
    if (!(n > 0)) throw new Error("preservation tokens must be positive");
    return {
      policy: tokens(n),
      label: `${strategy === "summary" ? "keepCheckpointTokens" : "keepRecentTokens"}(${n})`,
      kept: () => n,
    };
  }
  if (n <= 0 || n >= 1) throw new Error("preservation ratio must be between 0 and 1");
  return {
    policy: ratio(n),
    label: `${strategy === "summary" ? "keepCheckpointRatio" : "keepRatio"}(${n})`,
    kept: () => n,
  };
}

/** 参数里的技能设置 → SkillsConfig。系统提示词的技能段与 skill 工具共用这一份映射。 */
export function skillsConfig(
  args: Pick<CommonArgs, "skillsMode" | "skillsInclude" | "skillsLoad" | "skillsSources">,
): SkillsConfig {
  return {
    ...(args.skillsMode && { mode: args.skillsMode }),
    ...(args.skillsInclude !== undefined && { include: args.skillsInclude }),
    ...(args.skillsLoad && { load: args.skillsLoad }),
    ...(args.skillsSources && { sources: args.skillsSources }),
  };
}

/** 工具描述风格的启动形态:风格按优先级取,逐工具覆盖只来自配置。 */
export function resolveToolPrompts(args: CommonArgs, config: KernelConfig): ToolPromptsConfig {
  return {
    style: args.toolPrompts ?? config.toolPrompts?.style ?? "explain",
    ...(config.toolPrompts?.descriptions && { descriptions: config.toolPrompts.descriptions }),
  };
}

export function isCompactionTrigger(v: string): v is CompactionTrigger {
  return (COMPACTION_TRIGGERS as string[]).includes(v);
}

export class UnknownOptionError extends Error {
  constructor(option: string) {
    super(`unknown option ${option}`);
  }
}

export function parseCommonArgs(
  argv: string[],
  extensionParsing: {
    deferUnknown?: boolean;
    flags?: readonly LoadedExtensionFlag[];
    cwd?: string;
  } = {},
): CommonArgs {
  const out: CommonArgs = {
    compaction: DEFAULT_COMPACTION_SETTINGS.compaction,
    subagent: false,
    fold: true,
    continue: false,
    json: false,
    help: false,
    extensions: [],
    tryPackages: [],
    events: false,
    rest: [],
  };
  const takeValue = (i: number, name: string): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`${name} requires a value`);
    return v;
  };
  /** --model 名字末尾的 :强度;显式 --effort 优先,解析完再补。 */
  let modelEffort: EffortLevel | undefined;
  const finish = () => {
    if (modelEffort && !out.effort) out.effort = modelEffort;
    return out;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    switch (a) {
      case "--":
        out.rest.push(...argv.slice(i + 1));
        return finish();
      case "--model": {
        const { name, effort } = splitEffortSuffix(takeValue(i++, a));
        out.model = name;
        out.modelExplicit = true;
        modelEffort = effort;
        break;
      }
      case "--effort": {
        const v = takeValue(i++, a);
        const level = parseEffort(v);
        if (!level) {
          throw new Error(`unknown effort level "${v}"; choices: ${EFFORT_LEVELS.join(" ")}`);
        }
        out.effort = level;
        break;
      }
      case "--compaction": {
        const value = takeValue(i++, a);
        out.compaction = isCompactionModulePath(value) ? resolve(value) : value;
        out.compactionExplicit = true;
        break;
      }
      case "--resume":
      case "-r": {
        // 文件可省:下一个参数不存在或以 - 开头时,界面里打开会话选择器。
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) out.resumePicker = true;
        else {
          out.resume = next;
          i++;
        }
        break;
      }
      case "--continue":
      case "-c":
        out.continue = true;
        break;
      case "--name":
        out.name = takeValue(i++, a);
        if (!out.name.trim()) throw new Error("--name requires a non-empty value");
        break;
      case "--system-prompt":
        out.systemPromptFile = resolve(takeValue(i++, a));
        break;
      case "--append-system-prompt":
        out.appendSystemPromptFile = resolve(takeValue(i++, a));
        break;
      case "--max-steps": {
        const limit = parseRegisteredSetting("maxSteps", takeValue(i++, a)) as number | undefined;
        if (limit === undefined) delete out.maxSteps;
        else out.maxSteps = limit;
        out.maxStepsExplicit = true;
        break;
      }
      case "--max-cost": {
        const limit = parseRegisteredSetting("maxCost", takeValue(i++, a)) as number | undefined;
        if (limit === undefined) delete out.maxCost;
        else out.maxCost = limit;
        out.maxCostExplicit = true;
        break;
      }
      case "--review":
        out.review = parseRegisteredSetting("review", takeValue(i++, a)) as Preset["review"];
        break;
      case "--review-model":
        out.reviewModel = takeValue(i++, a);
        break;
      case "--subagent-max-steps":
        out.subagentMaxSteps = parseRegisteredSetting("subagents.maxSteps", takeValue(i++, a)) as
          | number
          | null;
        break;
      case "--subagent-depth":
        out.subagentDepth = parseRegisteredSetting("subagents.depth", takeValue(i++, a)) as number;
        break;
      case "--subagent-max-concurrent":
        out.subagentMaxConcurrent = parseRegisteredSetting(
          "subagents.maxConcurrent",
          takeValue(i++, a),
        ) as number;
        break;
      case "--subagent-completion":
        out.subagentCompletion = parseRegisteredSetting(
          "subagents.completion",
          takeValue(i++, a),
        ) as "continue" | "notify";
        break;
      case "--subagent":
        out.subagent = true;
        out.subagentExplicit = true;
        break;
      case "--trace":
      case "--no-trace":
        throw new Error(
          "trace switches were removed; session request and response recording is always enabled",
        );
      case "--fold":
        out.fold = true;
        out.foldExplicit = true;
        break;
      case "--show-cost-estimate":
        out.showCostEstimate = true;
        break;
      case "--hide-cost-estimate":
        out.showCostEstimate = false;
        break;
      case "--check-updates":
        out.checkUpdates = true;
        break;
      case "--no-check-updates":
        out.checkUpdates = false;
        break;
      case "--offline":
        out.offline = true;
        break;
      case "--screen":
        out.screen = parseRegisteredSetting("screen", takeValue(i++, a)) as NonNullable<
          Preset["screen"]
        >;
        break;
      case "--external-editor":
        out.externalEditor = takeValue(i++, a);
        break;
      case "--after-edit":
        out.afterEdit = takeValue(i++, a);
        break;
      case "--notify":
        out.notify = parseRegisteredSetting("notify", takeValue(i++, a)) as NonNullable<
          Preset["notify"]
        >;
        break;
      case "--steering":
        out.steering = parseRegisteredSetting("steering", takeValue(i++, a)) as NonNullable<
          Preset["steering"]
        >;
        break;
      case "--part": {
        const value = takeValue(i++, a);
        const separator = value.indexOf("=");
        const slot = value.slice(0, separator).trim();
        const name = value.slice(separator + 1).trim();
        if (separator < 1 || !slot || !name)
          throw new Error("--part requires a slot=name pair, for example approve=guard.mjs");
        out.parts = { ...out.parts, ...parseParts({ [slot]: name }) };
        break;
      }
      case "--steering-mode":
        out.steeringMode = parseRegisteredSetting("steeringMode", takeValue(i++, a)) as NonNullable<
          Preset["steeringMode"]
        >;
        break;
      case "--follow-up-mode":
        out.followUpMode = parseRegisteredSetting("followUpMode", takeValue(i++, a)) as NonNullable<
          Preset["followUpMode"]
        >;
        break;
      case "--preservation": {
        const v = takeValue(i++, a);
        parsePreservation(v);
        out.preservation = v;
        break;
      }
      case "--compaction-trigger":
        out.compactionTrigger = parseRegisteredSetting(
          "compactionTrigger",
          takeValue(i++, a),
        ) as CompactionTrigger;
        break;
      case "--compaction-timing":
        out.compactionTiming = parseRegisteredSetting(
          "compactionTiming",
          takeValue(i++, a),
        ) as CompactionTiming;
        break;
      case "--compaction-ratio": {
        out.compactionRatio = parseRegisteredSetting(
          "compactionRatio",
          takeValue(i++, a),
        ) as number;
        break;
      }
      case "--compaction-prompt": {
        const value = takeValue(i++, a);
        const renamed = renamedSummaryTemplateError(value);
        if (renamed) throw new Error(renamed);
        out.compactionPrompt =
          !Object.hasOwn(SUMMARY_TEMPLATES, value) && /\.md$/i.test(value) ? resolve(value) : value;
        break;
      }
      case "--compaction-max-tokens":
        out.compactionMaxTokens = parseRegisteredSetting(
          "compactionMaxTokens",
          takeValue(i++, a),
        ) as number;
        break;
      case "--compaction-append-call-paths":
        out.compactionAppendCallPaths = parseRegisteredSetting(
          "compactionAppendCallPaths",
          takeValue(i++, a),
        ) as boolean;
        break;
      case "--compaction-log-pointer":
        out.compactionLogPointer = parseRegisteredSetting(
          "compactionLogPointer",
          takeValue(i++, a),
        ) as boolean;
        break;
      case "--file-history":
        out.fileHistory = parseRegisteredSetting("fileHistory", takeValue(i++, a)) as boolean;
        break;
      case "--compaction-acceptance":
        out.compactionAcceptance = parseRegisteredSetting(
          "compactionAcceptance",
          takeValue(i++, a),
        ) as NonNullable<Preset["compactionAcceptance"]>;
        break;
      case "--compaction-reserve":
        out.compactionReserve = parseRegisteredSetting(
          "compactionReserve",
          takeValue(i++, a),
        ) as number;
        break;
      case "--json":
        out.json = true;
        break;
      case "--approve":
        throw new Error(
          "Clarook no longer approves tool calls (see 'Safety' in manual/tools.md). Remove --approve.",
        );
      case "--trust":
        out.trust = true;
        break;
      case "--no-trust":
        out.trust = false;
        break;
      case "--worktree": {
        // 名字可省:下一个参数不以 - 开头时才当名字。一次性运行把任务写在 --worktree 之前或用 --prompt。
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("-")) out.worktree = true;
        else {
          const problem = worktreeNameProblem(next);
          if (problem) throw new Error(problem);
          out.worktree = next;
          i++;
        }
        break;
      }
      case "--project-trust":
        out.projectTrust = parseRegisteredSetting(
          "projectTrust",
          takeValue(i++, a),
        ) as Preset["projectTrust"];
        break;
      case "--lifecycle-error-policy":
        out.lifecycleErrorPolicy = parseRegisteredSetting(
          "lifecycleErrorPolicy",
          takeValue(i++, a),
        ) as NonNullable<Preset["lifecycleErrorPolicy"]>;
        break;
      case "--input-error-policy":
        out.inputErrorPolicy = parseRegisteredSetting(
          "inputErrorPolicy",
          takeValue(i++, a),
        ) as NonNullable<Preset["inputErrorPolicy"]>;
        break;
      case "--tool-prompts":
        out.toolPrompts = parseRegisteredSetting(
          "toolPrompts",
          takeValue(i++, a),
        ) as ToolPromptStyle;
        break;
      case "--help":
      case "-h":
        out.help = true;
        break;
      case "--preset":
        out.preset = takeValue(i++, a);
        break;
      case "--memory":
        out.memory = true;
        break;
      case "--no-memory":
        out.memory = false;
        break;
      case "--claude-instructions":
        out.claudeInstructions = true;
        break;
      case "--no-claude-instructions":
        out.claudeInstructions = false;
        break;
      case "--claude-commands":
        out.claudeCommands = true;
        break;
      case "--no-claude-commands":
        out.claudeCommands = false;
        break;
      case "--prompt-sections": {
        // none 在登记表里是“不设”,与配置里同义:落到下一层或内置顺序。
        const sections = parseRegisteredSetting("prompt.sections", takeValue(i++, a));
        if (sections) out.promptSections = sections as PromptSectionName[];
        break;
      }
      case "--instructions-as":
        out.instructionsAs = parseRegisteredSetting("prompt.instructionsAs", takeValue(i++, a)) as
          | "system"
          | "user";
        break;
      case "--execution":
        out.execution = parseRegisteredSetting("execution", takeValue(i++, a)) as ExecutionPolicy;
        break;
      case "--extension": {
        const value = takeValue(i++, a);
        if (remotePackageSource(value)) out.tryPackages.push(value);
        else out.extensions.push(resolve(extensionParsing.cwd ?? process.cwd(), value));
        break;
      }
      case "--extension-discovery":
        out.extensionDiscovery = parseRegisteredSetting(
          "extensionDiscovery",
          takeValue(i++, a),
        ) as Preset["extensionDiscovery"];
        break;
      case "--mcp-exposure":
      case "--mcp-tool-exposure": {
        const value = takeValue(i++, a);
        const separator = value.indexOf("=");
        const server = value.slice(0, separator).trim();
        const text = value.slice(separator + 1).trim();
        if (separator < 1 || !server || !text)
          throw new Error(`${a} requires a nonempty server=value pair`);
        const field = a === "--mcp-exposure" ? "exposure" : "toolExposure";
        const parsed = parseRegisteredSetting(`mcp.servers.*.${field}`, text);
        const previous = Object.hasOwn(out.mcpOverrides ?? {}, server)
          ? out.mcpOverrides?.[server]
          : undefined;
        out.mcpOverrides = {
          ...out.mcpOverrides,
          [server]: { ...previous, [field]: parsed },
        };
        break;
      }
      case "--codemode-availability":
      case "--codemode-mode":
      case "--codemode-store":
      case "--codemode-memory-limit-mib":
      case "--codemode-timeout-ms":
      case "--codemode-max-workers":
      case "--codemode-queue-timeout-ms":
      case "--codemode-max-output-tokens":
      case "--codemode-inline-budget": {
        const field = a.slice(11).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
        const key = field === "memoryLimitMib" ? "memoryLimitMiB" : field;
        out.codemode = {
          ...out.codemode,
          [key]: parseRegisteredSetting(`codemode.${key}`, takeValue(i++, a)),
        };
        break;
      }
      case "--disable-tools":
        // 设置 tools.disable 的命令行入口;none 清空配置里的列表。
        out.disabledTools =
          (parseRegisteredSetting("tools.disable", takeValue(i++, a)) as string[] | undefined) ??
          [];
        break;
      case "--mcp-reconnect":
        out.mcpReconnect = takeValue(i++, a)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "--save-inputs":
        out.saveInputs = true;
        break;
      case "--no-save-inputs":
        out.saveInputs = false;
        break;
      case "--session-sync":
        out.sessionSync = parseRegisteredSetting("sessionSync", takeValue(i++, a)) as NonNullable<
          Preset["sessionSync"]
        >;
        break;
      case "--events":
        out.events = true;
        break;
      case "-p":
      case "--prompt":
        out.rest.push(takeValue(i++, a));
        break;
      default:
        if (a.startsWith("--")) {
          const separator = a.indexOf("=");
          const name = a.slice(2, separator < 0 ? undefined : separator);
          const flag = extensionParsing.flags?.find((definition) => definition.name === name);
          if (flag) {
            const explicit = separator < 0 ? undefined : a.slice(separator + 1);
            let value: boolean | string;
            if (flag.type === "boolean") {
              if (explicit !== undefined && explicit !== "true" && explicit !== "false")
                throw new Error(`Extension flag --${name} in ${flag.source} takes true or false.`);
              value = explicit === undefined || explicit === "true";
            } else {
              if (
                explicit === undefined &&
                (argv[i + 1] === undefined || argv[i + 1]?.startsWith("--"))
              )
                throw new Error(`Extension flag --${name} in ${flag.source} requires a value.`);
              value = explicit ?? (argv[++i] as string);
            }
            out.extensionOptions ??= {};
            out.extensionOptions[flag.source] = {
              ...out.extensionOptions[flag.source],
              [name]: value,
            };
            break;
          }
          if (extensionParsing.deferUnknown) {
            out.unknownDeferred = true;
            break;
          }
          throw new UnknownOptionError(a);
        }
        // 未知短选项报错,不当成任务文字发给模型;以 - 开头的任务文字写在 -- 之后。单独的 - 照旧是文字。
        // 第一遍里扩展旗标还不认识:它后面以 - 开头的词可能是它的值(--offset -5),留给第二遍判断。
        if (a.length > 1 && a.startsWith("-") && !out.unknownDeferred)
          throw new UnknownOptionError(a);
        out.rest.push(a);
    }
  }
  return finish();
}

export const USAGE = `Usage
  clarook [options]                      interactive UI          (from source: pnpm tui -- [options])
  clarook rpc [options]                  bidirectional JSONL control over stdin/stdout
  clarook once "task" [options]          one-shot mode: run one turn and exit; stdout is the reply
  clarook replay <session.jsonl> [--request N] [--compaction N [--json]] [--messages]
  clarook inspect [FILE] [--dir D]       watch a session from another terminal: its requests, events and timeline, read-only
  clarook llama connect|list|load|unload|search|quants|download   manage a llama.cpp router server; --help for details
  clarook themes [show [NAME] | --html FILE]   list themes, print a specimen, or write the specimens as a web page

Options
  --model provider/model[:LEVEL] default: the config's default model; a :LEVEL suffix such as :high sets --effort
  --effort off|low|medium|high|xhigh|max   default: not sent, the model default applies
  --compaction ${settingDef("compaction")
    ?.values?.map((choice) => choice.label)
    .join(
      "|",
    )}|./strategy.mjs   default ${DEFAULT_COMPACTION_SETTINGS.compaction}; summary uses separate history and active-turn checkpoints
  -r, --resume [file or unique filename prefix] | -c, --continue   resume and append to the same file; --resume without a file opens the session picker in the UI
  --name NAME                    name the session at start (shown in the header and the session picker)
  --system-prompt <file> | --append-system-prompt <file>
  --trust | --no-trust           load or skip this folder's .clarook extensions, packages, prompts, settings, themes and .mcp.json servers for this run; nothing is saved; --trust covers the starting folder only
  --project-trust ask|always|never   untrusted project resources: ask in the UI and skip without one (default), always load, never load
  --worktree [NAME]              run this session in a new git worktree of the trusted repository (.clarook/worktrees/NAME, branch worktree-NAME, from HEAD); removed on exit when unchanged
  --lifecycle-error-policy continue|stop  explicit session check failures (default continue); veto always stops
  --input-error-policy stop|continue  extension input failures (default stop); cancellation always stops
  --tool-prompts brief|explain|rules   tool description level (default explain); edit single descriptions with /set toolprompts edit <tool>
  --preset name                  apply the parameter set presets.name from config; explicit flags still win
  --memory | --no-memory         cross-session memory (memory section in AGENTS.md + remember tool); default off
  --claude-instructions | --no-claude-instructions   also read ~/.claude/CLAUDE.md as user instructions; default on
  --claude-commands | --no-claude-commands           Claude Code commands (~/.claude/commands, project .claude/commands) as templates; default on
  --prompt-sections role,env,instructions,memory,skills,append   which system prompt sections, in which order
  --instructions-as system|user  put project instructions and memory in system (default) or in the first user message
  --disable-tools a,b|none        built-in tools not offered in this run (setting tools.disable); none clears the configured list
  --execution sequential|parallel  tool execution: default one at a time; parallel = adjacent read-only calls run together
  --steering step|turn           steering: step (default) injects queued messages at the next step; turn waits until the model stops calling tools
  --part slot=name               choose the part for a slot (repeatable): builtin or an extension part; see /pipeline
  --steering-mode one-at-a-time|all   steering messages per eligible boundary (default: one-at-a-time)
  --follow-up-mode one-at-a-time|all  follow-ups per eligible turn boundary (default: one-at-a-time)
  --preservation "auto|tokens N|ratio X"   recent history kept verbatim; default auto (20000 tokens, at most a quarter of the window)
  --compaction-trigger threshold|manual|remind   threshold (default) compacts when usage passes window - reserve; manual only on /compact; remind only shows a hint
  --compaction-timing before-request|before-and-after-turn   automatic checks before requests and, by default, after natural turn completion
  --compaction-reserve N         tokens kept free below the window (default 16384)
  --compaction-ratio X           early compaction by window fraction; 0 off, 0.8 suggested; reserve may trigger earlier
  --compaction-prompt name|file.md   summary template: checkpoint (default), codex, zcode, opencode, clarook-detailed, minimal
  --compaction-max-tokens N      summary output limit (default ${DEFAULT_COMPACTION_SETTINGS.compactionMaxTokens}); 0 uses provider configuration
  --compaction-acceptance complete|smaller|reduced   apply complete summaries (default), or require size reduction
  --compaction-append-call-paths true|false   append original file-call paths to llm/pipeline summaries (default false); summary keeps its own inventory
  --compaction-log-pointer true|false   end text summaries with the session log path and covered lines (default true)
  --extension <module.mjs>       load an extension module (repeatable): add tools, replace slot implementations
  --extension <npm:…|git:…>      try a package for this invocation only; checked on every start, nothing is saved
  --extension-discovery all|user|off   automatic extension sources (default: personal and trusted project)
  --max-steps N|none             model steps per main turn (default: no limit)
  --max-cost USD|none            stop when the session's estimated cost reaches USD (default: no limit)
  --review off|changes           changes: a fresh reviewer runs and checks a turn that wrote or edited files; its objection continues the turn once (default off)
  --review-model PROVIDER/MODEL  model for the reviewer (default: the session's current model)
  --subagent                     add the task tool (sub-agents)
  --subagent-max-steps N|inherit  steps per child run; a type may override (default: inherit parent)
  --subagent-depth N             child generations from main; 1 means children cannot delegate (default: 1)
  --subagent-max-concurrent N    active child runs across the session tree (default: 20)
  --subagent-completion MODE     continue or notify when background work finishes (default: continue)
  --mcp-exposure server=direct|deferred|codemode|hidden  override one merged MCP server for this start; default codemode
  --mcp-tool-exposure 'server={"read_*":"deferred"}'  raw-tool rules: exact name, then first matching * pattern
  --mcp-reconnect a,b            MCP servers to reconnect when switching sessions; other healthy connections are reused
  --codemode-availability auto|on|off  enable code automatically for code-mode tools; default auto
  --codemode-mode on|only             keep direct tools or route them through code; default on
  --codemode-store branch|ephemeral   save successful script JSON on the current branch, or keep it within one script; default branch
  --codemode-memory-limit-mib N       worker heap limit; default 256
  --codemode-timeout-ms N             script deadline; default 0 (unlimited)
  --codemode-max-workers N            process-wide simultaneous workers; default 2
  --codemode-queue-timeout-ms N        worker admission wait; default 60000
  --codemode-max-output-tokens N       explicit script output budget; default 10000
  --codemode-inline-budget N          inline tool declaration budget; default 3000
  --save-inputs | --no-save-inputs   local draft and pending-input saving (default: on)
  --session-sync full|turn|off   when the session file is forced to disk (default turn: at the end of a turn and once a second)
  --file-history true|false      save files before write and edit change them, for /files (default true)
  --fold                         tool results start folded (the default; config fold: false starts unfolded; Ctrl+O toggles)
  --show-cost-estimate | --hide-cost-estimate   cost details in /inspect usage and JSON summaries (default: off)
  --screen alt|main              alt (default): fixed header and status, own scrolling, mouse, search; main keeps the terminal scrollback
  --external-editor COMMAND     edit the current draft with Ctrl+G (uses VISUAL or EDITOR by default)
  --after-edit COMMAND           run after each write or edit; {file} is the changed file, already quoted; a failing exit code appends the output to the tool result
  --notify unfocused|always|off  desktop notification when a turn ends (default: only while the terminal is unfocused)
  --check-updates | --no-check-updates  check for a newer release at TUI startup (default: on); never installs automatically
  --offline                      no automatic network activity: no release check, no model catalog refresh
  -p, --prompt TEXT              one-shot mode: the task, for text that starts with - or would follow --worktree
  --json                         one-shot mode: print a structured result
  --events                       one-shot mode: write every event to stdout as a JSON line
  -h, --help
  -v, --version                  print the installed version and exit

Config
  ${defaultConfigPath()}
  CLAROOK_CONFIG overrides the path; keys come from the env var named by apiKeyEnv, or /login in the UI
  preset settings use defaults.<name> and presets.<name>.<option>; flags > preset > defaults > built-in
  MCP exposure settings use mcp.servers.<server>.exposure and toolExposure; flags override the merged server declaration
  clarook sessions [--dir D]        list session files; --open shows what the open ones are doing; clarook sessions prune --older-than 30d | --keep N [--yes]
  session files are kept per project under ~/.clarook/sessions/; override with sessionsDir in config or CLAROOK_SESSIONS
  clarook packages install|remove|list|update    extensions, skills and prompts as packages; --help for details
  clarook update [--packages | --all | SOURCE]   update Clarook itself, declared packages, or both
  clarook mcp add|remove|list|login|logout        manage and check MCP servers; --help for details
  prompt templates: ~/.clarook/prompts/*.md and <git root>/.clarook/prompts/*.md; /name args in the UI
  Claude Code commands: ~/.claude/commands and <git root>/.claude/commands; sub/x.md is /sub:x; Clarook templates win
  skills (first name wins): ~/.clarook/skills, ~/.agents/skills, ~/.claude/skills, <git root>/.clarook/skills,
    .agents/skills in the working directory and each parent up to <git root> (nearer wins), <git root>/.claude/skills
  each location loads <name>/SKILL.md; a folder without SKILL.md is searched further down; /inspect skills shows sources
  invoke with /name args; by default the model also sees the skill catalog (prompt.skills.mode manual turns it off),
    in the system prompt (prompt.skills.load read) or the skill tool definition (tool)`;

// applyLayer 原样逐层取的登记键;值都过登记表的解析器。
const LAYER_KEYS = [
  "foldLines",
  "results",
  "plan",
  "powershell",
  "fileHistory",
  "searchTools",
  "mcpReconnect",
  "modelCycle",
  "saveInputs",
  "sessionSync",
  "planReminder",
  "cacheWarming",
  "cacheRetention",
  "autoRetry",
  "foldSteps",
  "externalEditor",
  "doubleEscape",
  "statusStyle",
  "theme",
  "offline",
  "inlineImages",
  "mermaid",
  "animation",
  "redraw",
  "imageWidthCells",
  "statusWidgets",
  "showCostEstimate",
  "screen",
  "review",
  "notify",
  "checkUpdates",
  "lifecycleErrorPolicy",
  "inputErrorPolicy",
  "compactionReserve",
] as const satisfies readonly (keyof Preset & keyof CommonArgs)[];
// 同上,但空串不算给了。
const LAYER_TRUTHY_KEYS = [
  "afterEdit",
  "reviewModel",
  "toolPrompts",
  "execution",
  "steering",
  "compactionTrigger",
] as const satisfies readonly (keyof Preset & keyof CommonArgs)[];

/** 登记类型在 JSON 里该有的形态。列表项按命令行的规则拆分,所以项里不能有空白或逗号。 */
const LAYER_SHAPES: Record<SettingType, { fits: (value: unknown) => boolean; text: string }> = {
  bool: { fits: (v) => typeof v === "boolean", text: "true or false" },
  number: { fits: (v) => typeof v === "number", text: "a number" },
  enum: { fits: (v) => typeof v === "string", text: "a string" },
  text: { fits: (v) => typeof v === "string", text: "a string" },
  list: {
    fits: (v) => Array.isArray(v) && v.every((i) => typeof i === "string" && !/[\s,]/.test(i)),
    text: "a list of names",
  },
  path: { fits: (v) => typeof v === "string", text: "a path" },
  paths: {
    fits: (v) => Array.isArray(v) && v.every((i) => typeof i === "string"),
    text: "a list of paths",
  },
  map: { fits: (v) => v !== null && typeof v === "object" && !Array.isArray(v), text: "an object" },
};

/**
 * 配置文件与项目层里的登记键:先核对 JSON 形态,再走命令行同一个解析器,返回解析结果。
 * 出错时指明键、值、该有的形态或可选值与文件。
 */
function layerSetting(key: string, value: unknown, where: string): unknown {
  // null 是“这一层不设”:会话方案把会话里清掉的设置记成 null,恢复时经这里传回。
  // 自带 null 含义的键(model、effort、preservation、maxSteps、maxCost、subagents.maxSteps)不走这里。
  if (value === null) return undefined;
  const def = settingDef(key);
  if (!def) throw new Error(`Unknown setting ${key} in ${where}`);
  const shape = LAYER_SHAPES[def.type];
  const text = Array.isArray(value)
    ? def.type === "paths"
      ? JSON.stringify(value)
      : value.join(" ")
    : value !== null && typeof value === "object"
      ? Object.entries(value).flat().join(" ")
      : String(value);
  try {
    if (!shape.fits(value)) throw new Error(`${key} takes ${shape.text}`);
    return parseSetting(def, text);
  } catch (error) {
    throw new Error(
      `Invalid ${key} ${JSON.stringify(value)} in ${where}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function applyPreset(
  args: CommonArgs,
  config: KernelConfig,
  cwd = process.cwd(),
): CommonArgs {
  const out: CommonArgs = { ...args };
  const preset = args.preset ? config.presets?.[args.preset] : undefined;
  if (args.preset && !preset) {
    throw new Error(
      `no preset "${args.preset}" in config; choices: ${Object.keys(config.presets ?? {}).join(" ") || "(none)"}`,
    );
  }
  // 解析顺序:命令行 > 预设 > 配置 defaults > 内置缺省。有内置缺省的字段靠 *Explicit 与 settled 判断"还没人定"。
  const settled = new Set<string>();
  const open = (field: string, explicit: boolean | undefined) => !explicit && !settled.has(field);
  const applyLayer = (layer: Preset, where: string) => {
    const setting = (key: string, value: unknown) => layerSetting(key, value, where);
    if (layer.codemode) {
      for (const [key, value] of Object.entries(layer.codemode)) {
        const parsed = setting(`codemode.${key}`, value);
        if (out.codemode?.[key as keyof NonNullable<Preset["codemode"]>] === undefined)
          out.codemode = { ...out.codemode, [key]: parsed };
      }
    }
    if (out.model === undefined && !settled.has("model") && layer.model !== undefined) {
      const model = setting("model", layer.model);
      if (model !== undefined) out.model = model as string;
      settled.add("model");
    }
    if (out.effort === undefined && !settled.has("effort") && layer.effort !== undefined) {
      settled.add("effort");
      if (layer.effort !== null) {
        const level = parseEffort(layer.effort);
        if (!level) throw new Error(`${where} has invalid effort "${layer.effort}"`);
        out.effort = level;
      }
    }
    if (open("compaction", args.compactionExplicit) && layer.compaction) {
      out.compaction = (setting("compaction", layer.compaction) as string) ?? out.compaction;
      settled.add("compaction");
    }
    if (open("subagent", args.subagentExplicit) && layer.subagent != null) {
      out.subagent = setting("subagent", layer.subagent) as boolean;
      settled.add("subagent");
    }
    if (open("fold", args.foldExplicit) && layer.fold != null) {
      out.fold = setting("fold", layer.fold) as boolean;
      settled.add("fold");
    }
    // 上层没定、本层给了就取解析结果;真值组里空串不算给了。本层是 null 或解析成不设时留给下一层。
    const take = (key: (typeof LAYER_KEYS)[number] | (typeof LAYER_TRUTHY_KEYS)[number]) => {
      const parsed = setting(key, layer[key]);
      if (parsed !== undefined) (out as Record<string, unknown>)[key] = parsed;
    };
    for (const key of LAYER_KEYS) if (out[key] === undefined && layer[key] !== undefined) take(key);
    for (const key of LAYER_TRUTHY_KEYS) if (out[key] === undefined && layer[key]) take(key);
    // 这两段是整段取用的对象,逐键核对:写成字符串的开关、写成对象的列表不能带着原值跑到用的时候才出错。
    const section = <T extends object>(
      name: string,
      value: T | null | undefined,
    ): T | undefined => {
      if (value === null || value === undefined) return undefined;
      if (typeof value !== "object" || Array.isArray(value))
        throw new Error(
          `Invalid ${name} ${JSON.stringify(value)} in ${where}: ${name} takes an object`,
        );
      return value;
    };
    section("prompt", layer.prompt);
    const facts = section("facts", layer.facts);
    if (facts) {
      const checked = Object.fromEntries(
        Object.entries(facts)
          .map(([key, value]) => [key, setting(`facts.${key}`, value)])
          .filter(([, value]) => value !== undefined),
      );
      if (out.facts === undefined) out.facts = checked;
    }
    const disable = section("tools", layer.tools)?.disable;
    if (disable !== undefined && disable !== null) {
      const names = setting("tools.disable", disable) as string[] | undefined;
      if (out.disabledTools === undefined) out.disabledTools = names ?? [];
    }
    if (out.systemPromptFile === undefined && layer.systemPromptFile)
      out.systemPromptFile = setting("systemPromptFile", layer.systemPromptFile) as string;
    if (out.appendSystemPromptFile === undefined && layer.appendSystemPromptFile)
      out.appendSystemPromptFile = setting(
        "appendSystemPromptFile",
        layer.appendSystemPromptFile,
      ) as string;
    if (
      out.maxSteps === undefined &&
      open("maxSteps", args.maxStepsExplicit) &&
      layer.maxSteps !== undefined
    ) {
      if (layer.maxSteps !== null) out.maxSteps = setting("maxSteps", layer.maxSteps) as number;
      settled.add("maxSteps");
    }
    if (
      out.maxCost === undefined &&
      open("maxCost", args.maxCostExplicit) &&
      layer.maxCost !== undefined
    ) {
      if (layer.maxCost !== null) out.maxCost = setting("maxCost", layer.maxCost) as number;
      settled.add("maxCost");
    }
    if (out.subagentMaxSteps === undefined && layer.subagents?.maxSteps !== undefined)
      out.subagentMaxSteps =
        layer.subagents.maxSteps === null
          ? null
          : (setting("subagents.maxSteps", layer.subagents.maxSteps) as number);
    if (out.subagentDepth === undefined && layer.subagents?.depth !== undefined)
      out.subagentDepth = setting("subagents.depth", layer.subagents.depth) as number;
    if (out.subagentMaxConcurrent === undefined && layer.subagents?.maxConcurrent !== undefined)
      out.subagentMaxConcurrent = setting(
        "subagents.maxConcurrent",
        layer.subagents.maxConcurrent,
      ) as number;
    if (out.subagentCompletion === undefined && layer.subagents?.completion !== undefined)
      out.subagentCompletion = setting("subagents.completion", layer.subagents.completion) as
        | "continue"
        | "notify";
    if (layer.parts !== undefined) out.parts = { ...parseParts(layer.parts), ...out.parts };
    if (out.steeringMode === undefined && layer.steeringMode !== undefined)
      out.steeringMode = setting("steeringMode", layer.steeringMode) as NonNullable<
        Preset["steeringMode"]
      >;
    if (out.followUpMode === undefined && layer.followUpMode !== undefined)
      out.followUpMode = setting("followUpMode", layer.followUpMode) as NonNullable<
        Preset["followUpMode"]
      >;
    if (
      out.preservation === undefined &&
      !settled.has("preservation") &&
      layer.preservation !== undefined
    ) {
      settled.add("preservation");
      if (layer.preservation !== null) {
        parsePreservation(layer.preservation);
        out.preservation = layer.preservation;
      }
    }
    if (out.compactionTiming === undefined && layer.compactionTiming !== undefined)
      out.compactionTiming = setting(
        "compactionTiming",
        layer.compactionTiming,
      ) as CompactionTiming;
    if (out.compactionRatio === undefined && layer.compactionRatio !== undefined)
      out.compactionRatio = setting("compactionRatio", layer.compactionRatio) as number;
    if (out.compactionPrompt === undefined && layer.compactionPrompt !== undefined)
      out.compactionPrompt = setting("compactionPrompt", layer.compactionPrompt) as string;
    if (out.compactionMaxTokens === undefined && layer.compactionMaxTokens !== undefined)
      out.compactionMaxTokens = setting("compactionMaxTokens", layer.compactionMaxTokens) as number;
    if (
      out.compactionAppendCallPaths === undefined &&
      layer.compactionAppendCallPaths !== undefined
    )
      out.compactionAppendCallPaths = setting(
        "compactionAppendCallPaths",
        layer.compactionAppendCallPaths,
      ) as boolean;
    if (out.compactionLogPointer === undefined && layer.compactionLogPointer !== undefined)
      out.compactionLogPointer = setting(
        "compactionLogPointer",
        layer.compactionLogPointer,
      ) as boolean;
    if (out.compactionAcceptance === undefined && layer.compactionAcceptance !== undefined)
      out.compactionAcceptance = setting(
        "compactionAcceptance",
        layer.compactionAcceptance,
      ) as NonNullable<Preset["compactionAcceptance"]>;
    if (out.extensions.length === 0 && layer.extensions)
      out.extensions = (setting("extensions", layer.extensions) as string[]) ?? [];
    if (out.extensionDiscovery === undefined && layer.extensionDiscovery !== undefined)
      out.extensionDiscovery = setting(
        "extensionDiscovery",
        layer.extensionDiscovery,
      ) as Preset["extensionDiscovery"];
    if (layer.extensionOptions !== undefined) {
      const lower = Object.fromEntries(
        Object.entries(parseExtensionOptions(layer.extensionOptions)).map(([source, values]) => [
          resolve(cwd, source),
          values,
        ]),
      );
      const higher = out.extensionOptions ?? {};
      out.extensionOptions = Object.fromEntries(
        [...new Set([...Object.keys(lower), ...Object.keys(higher)])].map((source) => [
          source,
          { ...lower[source], ...higher[source] },
        ]),
      );
    }
  };
  // projectTrust 只取 命令行 > 预设 > defaults,不进 applyLayer:要先有它才能决定读不读项目层。
  // 项目层里登记为 userOnly 的键(projectTrust、parts、sessionSync)在 projectSettings 里就去掉了。
  const projectTrust =
    args.projectTrust ?? preset?.projectTrust ?? config.defaults?.projectTrust ?? undefined;
  if (projectTrust !== undefined)
    out.projectTrust = parseRegisteredSetting(
      "projectTrust",
      projectTrust,
    ) as Preset["projectTrust"];
  // 已受信项目的设置层排在预设之后、用户 defaults 之前:项目值盖过个人缺省,命令行和预设仍然优先。
  if (out.trust && out.trustRoot === undefined) out.trustRoot = projectTrustKey(cwd);
  const project = projectSettings(cwd, out);
  for (const key of ["approve", "approval"])
    if (project && key in project)
      throw new Error(
        `Remove ${key} from ${cwd}/.clarook/settings.json. Clarook no longer approves tool calls (see 'Safety' in manual/tools.md).`,
      );
  // 用户配置里的旧模板名在 loadConfig 就报了;项目设置不经那里,在这里同样说出新名。
  const renamedPrompt =
    typeof project?.compactionPrompt === "string"
      ? renamedSummaryTemplateError(project.compactionPrompt)
      : undefined;
  if (renamedPrompt)
    throw new Error(
      `Invalid compactionPrompt in ${join(cwd, ".clarook", PROJECT_SETTINGS_FILE)}: ${renamedPrompt}`,
    );
  if (preset) applyLayer(preset, `preset ${args.preset} of ${defaultConfigPath()}`);
  if (project) applyLayer(project, join(cwd, ".clarook", PROJECT_SETTINGS_FILE));
  if (config.defaults) applyLayer(config.defaults, `defaults of ${defaultConfigPath()}`);
  // prompt 段同样按 预设 > 项目 > defaults > 配置顶层 prompt 合并;命令行给了的字段不动。
  // 每个字段与别的登记键一样经 layerSetting 核对,出错时指明给出这个值的那一层。
  const promptLayers: [Preset["prompt"], string][] = [
    [preset?.prompt, `preset ${args.preset} of ${defaultConfigPath()}`],
    [project?.prompt, join(cwd, ".clarook", PROJECT_SETTINGS_FILE)],
    [config.defaults?.prompt, `defaults of ${defaultConfigPath()}`],
    [config.prompt, defaultConfigPath()],
  ];
  // 取给出该字段的最高一层:[值, 层的位置]。
  const promptTop = (pick: (prompt: NonNullable<Preset["prompt"]>) => unknown) =>
    promptLayers
      .map(([layer, where]) => [layer && pick(layer), where] as const)
      .find(([value]) => value !== undefined);
  const promptSetting = (key: string, pick: (prompt: NonNullable<Preset["prompt"]>) => unknown) => {
    const top = promptTop(pick);
    return top && layerSetting(`prompt.${key}`, top[0], top[1]);
  };
  const prompt = {
    memory: promptSetting("memory", (p) => p.memory) as boolean | undefined,
    claudeInstructions: promptSetting("claudeInstructions", (p) => p.claudeInstructions) as
      | boolean
      | undefined,
    claudeCommands: promptSetting("claudeCommands", (p) => p.claudeCommands) as boolean | undefined,
    sections: promptSetting("sections", (p) => p.sections) as PromptSectionName[] | undefined,
    instructionsAs: promptSetting("instructionsAs", (p) => p.instructionsAs) as
      | "system"
      | "user"
      | undefined,
  };
  if (out.memory === undefined && prompt.memory !== undefined) out.memory = prompt.memory;
  if (out.claudeInstructions === undefined && prompt.claudeInstructions !== undefined)
    out.claudeInstructions = prompt.claudeInstructions;
  if (out.claudeCommands === undefined && prompt.claudeCommands !== undefined)
    out.claudeCommands = prompt.claudeCommands;
  if (out.promptSections === undefined && prompt.sections) out.promptSections = prompt.sections;
  if (out.instructionsAs === undefined && prompt.instructionsAs) {
    out.instructionsAs = prompt.instructionsAs;
  }
  if (promptLayers.some(([layer]) => layer?.skills && "list" in layer.skills))
    throw new Error("prompt.skills.list was removed; use prompt.skills.mode: manual or auto.");
  // "all" 是 include 的字符串取值,登记类型是列表,形态核对放不过它,原样取用。
  // 名字数组也原样取用:它已经是结构化的值,经文本解析的话名叫 none、unset、- 的技能会被当成记号。
  const include = promptTop((p) => p.skills?.include)?.[0];
  const skills = {
    mode: promptSetting("skills.mode", (p) => p.skills?.mode) as CommonArgs["skillsMode"],
    include:
      include === "all" || (Array.isArray(include) && include.every((n) => typeof n === "string"))
        ? (include as CommonArgs["skillsInclude"])
        : (promptSetting(
            "skills.include",
            (p) => p.skills?.include,
          ) as CommonArgs["skillsInclude"]),
    load: promptSetting("skills.load", (p) => p.skills?.load) as CommonArgs["skillsLoad"],
  };
  if (skills.mode) out.skillsMode = skills.mode;
  if (skills.include !== undefined) out.skillsInclude = skills.include;
  if (skills.load) out.skillsLoad = skills.load;
  // sources 是对象:layerSetting 把对象摊成文本,登记解析器却要 JSON;它自己的解析器已逐项核对。
  const sources = promptTop((p) => p.skills?.sources)?.[0];
  if (sources !== undefined) out.skillsSources = parseSkillSources(sources);
  if (project) {
    // 同一份参数不读项目层再解析一遍;两边不同的键就是项目层给的。
    const [mine, theirs] = [out, applyPreset({ ...args, trust: false }, config, cwd)].map(
      settingsFromArgs,
    ) as [Preset, Preset];
    out.withoutProject = Object.fromEntries(
      PRESET_SETTINGS.map((def) => def.key)
        .filter((key) => !sameSetting(getSetting(mine, key), getSetting(theirs, key)))
        .map((key) => [key, getSetting(theirs, key)]),
    );
  }
  return out;
}
