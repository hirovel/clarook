// 供应商配置:哪家、什么协议、key 从哪来、模型名怎么匹配到家,以及每个模型的能力数据。
// 分层原则:协议形状写在适配器代码里(多年不变);模型名、窗口、强度集合、thinking 模式是数据,放这里;
// API 新增的参数用 extraBody / extraHeaders 逐字透传,不必等代码。key 只从配置字段或环境变量读取。
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CodemodeSettings } from "./codemode.js";
import { type CompactionAcceptance, renamedSummaryTemplate } from "./compaction-presets.js";
import { lockFile } from "./file-lock.js";
import type { CompactionTiming, CompactionTrigger } from "./loop.js";
import type { EffortLevel, Provider } from "./provider.js";
import { anthropic, type ThinkingMode } from "./providers/anthropic.js";
import {
  type ChatTemplateArgs,
  OPENAI_DIALECTS,
  type OpenAIDialect,
  openaiCompat,
} from "./providers/openai-chat.js";
import { openaiResponses } from "./providers/openai-responses.js";
import {
  type PartSlot,
  parseParts,
  parseSetting,
  positiveIntegerSetting,
  settingDef,
} from "./settings.js";
import type { StatusStyle } from "./status-bar.js";
import type { SubagentType } from "./subagent.js";
import type { DescriptionLevel } from "./tools.js";

/** 每百万 token 的价格(美元)。缺哪项就不计哪项;整个缺省 = 不显示费用。 */
/** 工具结果在对话流里的可见度:count 只报行数,head 前几行,tail 后几行,all 全部。 */
export type ResultView = "count" | "head" | "tail" | "all";

export type ModelPrice = {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
};

/** 单个模型的能力数据。字符串形式等价于只有 name。 */
export type ModelConfig = {
  name: string;
  contextWindow?: number;
  maxTokens?: number;
  /** 支持的强度级别;请求了不支持的会向下回退。不写 = 不校验。 */
  effortLevels?: EffortLevel[];
  /** Anthropic:adaptive(4.7+/5 系)或 budget(4.6 及更早)。 */
  thinkingMode?: ThinkingMode;
  /** baseten 与 chat-template 方言的对话模板参数,按项盖过供应商级的。 */
  chatTemplateArgs?: ChatTemplateArgs;
  /** 逐字合并进请求正文。 */
  extraBody?: Record<string, unknown>;
  /** 价格数据,只用于显示费用;变价是常态,verifiedAt 标核对日期。 */
  price?: ModelPrice;
  /** 这个聊天模型另作分类器列给脚本;端点须在聊天补全里返回 logprobs。 */
  classifier?: boolean;
  /** 供应商提示缓存条目在各保留档位下的存活秒数,取公布范围里保守的一端。当前档位声明了才有资格做缓存保活。 */
  promptCache?: PromptCacheLifetimes;
  /** 模型是否接受图片输入;false 时每次请求把图片换成占位文字。不写时按模型目录,目录也没有就照发。 */
  imageInput?: boolean;
};

/** 提示缓存的保留档位:short 是供应商缺省;long 请求供应商的长保留(写入可能更贵)。 */
export type CacheRetention = "short" | "long";
export type PromptCacheLifetimes = { short?: number; long?: number };

export type ProviderConfig = {
  /** openai = chat completions(DeepSeek、多数中转站);openai-responses = GPT 系推理摘要可见的那条;anthropic = Messages。 */
  protocol: "openai" | "openai-responses" | "anthropic";
  /** openai-responses:推理摘要档位,缺省 auto;none 不要摘要。 */
  reasoningSummary?: "auto" | "concise" | "detailed" | "none";
  /** openai-responses:传输方式,缺省 sse。websocket 复用连接;websocket-cached 与 auto 另在连接内续接,auto 失败时回落到 sse。 */
  transport?: "sse" | "websocket" | "websocket-cached" | "auto";
  /** openai-responses:WebSocket 握手超时毫秒数,缺省 15000;0 = 不限。 */
  websocketConnectTimeoutMs?: number;
  baseUrl: string;
  /** llama.cpp:这个地址是路由器。模型目录按路由器报告的状态登记,/llama 管理加载与下载。 */
  router?: "llama.cpp";
  /** 只回答分类问题的决策模型,走 /systemone 端点;不出现在聊天模型里。路由器供应商自动填。 */
  decisionModels?: string[];
  /** 直接写在配置里的 key:演示与脚本用;正常用法是 /login 写进凭据文件,或 apiKeyEnv。 */
  apiKey?: string;
  /** 本地或匿名接口可显式无需凭据;省略仍要求 key。 */
  requiresApiKey?: boolean;
  /** 存放 key 的环境变量名。 */
  apiKeyEnv?: string;
  /** 该家的模型;字符串或带能力数据的对象。用于按模型名匹配供应商。 */
  models: (string | ModelConfig)[];
  /** 供应商级缺省,模型级可覆盖。 */
  contextWindow?: number;
  maxTokens?: number;
  /** thinking 模型的推理字段名(DeepSeek 为 reasoning_content),带工具多轮时必须原样回传。 */
  reasoningField?: string;
  /** openai 协议的方言:强度参数写法不同。 */
  dialect?: OpenAIDialect;
  /** baseten 与 chat-template 方言:对话模板参数,值可以引用本次请求的强度。模型级的按项盖过这里。 */
  chatTemplateArgs?: ChatTemplateArgs;
  thinkingMode?: ThinkingMode;
  effortLevels?: EffortLevel[];
  extraBody?: Record<string, unknown>;
  extraHeaders?: Record<string, string>;
  /** Anthropic 提示缓存断点,缺省开;中转站不支持时关。 */
  promptCache?: boolean;
  /** 流停滞判定毫秒数,缺省 90000;0 = 不限。 */
  stallTimeoutMs?: number;
  /** 重试参数;缺省 3 次、2 秒起、×2 退避、单次上限 60 秒(见 providers/retry.ts)。 */
  retry?: { maxRetries?: number; baseDelayMs?: number; maxDelayMs?: number };
};

/** 工具描述风格 = 拼接层级:brief 只有核心;explain(缺省)加指导;rules 再加 ALWAYS / NEVER 规则。descriptions 逐工具覆盖。 */
export type ToolPromptStyle = DescriptionLevel;
export type ToolPromptsConfig = {
  style?: ToolPromptStyle;
  descriptions?: Record<string, string>;
};

/** 系统提示词的段名:哪几段、什么顺序由配置或预设决定。 */
export type PromptSectionName = "role" | "env" | "instructions" | "memory" | "skills" | "append";

export type SkillsConfig = {
  /** 内置来源名或目录路径 → on/off;关闭的自定义来源仍保留,可重新开启。 */
  sources?: Record<string, "on" | "off">;
  mode?: "manual" | "auto";
  /** all 随发现目录增长;数组固定到具体名称,空数组不提供任何技能。 */
  include?: "all" | string[];
  load?: "read" | "tool";
};

export type PromptConfig = {
  /** 要哪几段、什么顺序;缺省 role, env, instructions, memory, skills, append。 */
  sections?: PromptSectionName[];
  /** 项目指令与记忆放 system(缺省)还是首条 user 消息。 */
  instructionsAs?: "system" | "user";
  /** 跨会话记忆:缺省关。开了才读 AGENTS.md 里的记忆节并装上 remember 工具。 */
  memory?: boolean;
  /** 把 ~/.claude/CLAUDE.md 当作用户级指令一并读入:缺省开。 */
  claudeInstructions?: boolean;
  /** ~/.claude/commands 与项目的 .claude/commands 作为提示词模板:缺省开。 */
  claudeCommands?: boolean;
  /** 默认手动 /名 调用;自动模式仅提供所选目录,不限制已有的文件读取能力。 */
  skills?: SkillsConfig;
};

/**
 * 预设:一组命名好的启动参数,`--preset 名`。命令行显式给的参数仍然优先。
 * 指令文件在这里当"预设指令器":不同预设指向不同的 system-prompt / append 文件与段组合。
 */
export type ExtensionOptions = Record<string, Record<string, boolean | string>>;

export type Preset = {
  /** 代码执行资源在启动时固定,保存设置不重建已有系统提示词。 */
  codemode?: Partial<CodemodeSettings>;
  /** null 显式使用内置选择,不继承较低层 defaults;省略则继承。 */
  model?: string | null;
  effort?: string | null;
  compaction?: string;
  /**
   * 项目资源(.clarook 扩展、包、SYSTEM.md、settings.json、主题)在没有记住许可时怎么办:ask 界面里问、无界面跳过;
   * always 载入;never 跳过。只从用户配置、预设与命令行读,项目自己的 settings.json 里的这一项不生效。
   */
  projectTrust?: "ask" | "always" | "never";
  /** 执行槽:sequential(缺省)| parallel。 */
  execution?: "sequential" | "parallel";
  /** 插话槽:step(缺省,下一步就注入)| turn(等模型停止调用工具)。 */
  steering?: "step" | "turn";
  /** 槽 → 选中的件:builtin 或扩展件名;没写的槽沿用最后装载的扩展。 */
  parts?: Partial<Record<PartSlot, string>>;
  /** 每次合格边界的投递数量；两类输入独立计数。 */
  steeringMode?: "one-at-a-time" | "all";
  followUpMode?: "one-at-a-time" | "all";
  /** 保留策略:"tokens 20000" 或 "ratio 0.3";缺省 keepRecentTokens(min(20000, window/4))。 */
  preservation?: string | null;
  /** 压缩触发:threshold(缺省,到阈值自动压)| manual(只在 /compact)| remind(到阈值只提示)。 */
  compactionTrigger?: CompactionTrigger;
  /** 自动模式检查时机;缺省请求前加自然回合后。 */
  compactionTiming?: CompactionTiming;
  /** 自动压缩阈值 = 窗口 − 这个余量;缺省 32000。 */
  compactionReserve?: number;
  /** 提早触发压缩的窗口比例;0 = 关闭,开启建议 0.8。 */
  compactionRatio?: number;
  /** 内置摘要指令模板名或完整 Markdown 文件路径。 */
  compactionPrompt?: string;
  /** 仅覆盖摘要请求的输出额度;0 沿用供应商配置。 */
  compactionMaxTokens?: number;
  /** 完整摘要的应用规则;取消、截断与空结果始终不能应用。 */
  compactionAcceptance?: CompactionAcceptance;
  /** 普通摘要额外追加原调用路径;仅影响后续压缩,固定参考清单不变。 */
  compactionAppendCallPaths?: boolean;
  /** 文字摘要末尾追加原日志路径与覆盖行号,供模型找回摘要丢掉的细节;缺省开。 */
  compactionLogPointer?: boolean;
  /** 工具结果初始折叠;缺省 true,Ctrl+O 切换。 */
  fold?: boolean;
  /** 折叠时保留的结果行数;缺省 5。 */
  foldLines?: number;
  /** 每个工具的结果可见度:count 只报行数,head 前几行,tail 后几行,all 全部;没写的工具按 head。 */
  results?: Record<string, ResultView>;
  /** 事实附注:repeats 同样参数的重复失败,slow 比中位耗时慢得多的调用,date 日期变化。缺省全开。 */
  facts?: { repeats?: boolean; slow?: boolean; date?: boolean };
  /** plan 工具总开关:关了定义不发(每次请求省 170–250 token)、复述不做。缺省开。 */
  plan?: boolean;
  /** grep 与 glob 两个搜索工具。缺省关:模型用 bash 搜索。 */
  searchTools?: boolean;
  /** powershell 工具:只在原生 Windows 上可用。缺省关。 */
  powershell?: boolean;
  /** write 与 edit 改动前把原内容存进会话旁路,供 /files 恢复。缺省开。 */
  fileHistory?: boolean;
  /** 工具集:disable 列出的内置工具不装(/tools 在会话里还能开关)。 */
  tools?: { disable?: string[] };
  /** 计划复述:连续这么多步没碰 plan 且还有未完成项就把计划贴到末尾;0 = 关闭计步复述。缺省 0。 */
  planReminder?: number;
  /** 主请求遇到瞬时错误是否自动重试;缺省 true。 */
  autoRetry?: boolean;
  /** 账簿:保持展开的最新步数,更早的折成一行;缺省 3,0 = 从不自动折。 */
  foldSteps?: number;
  externalEditor?: string;
  /** 空闲且输入为空时连按两次 Esc:tree 打开会话树,none 不做。缺省 tree。 */
  doubleEscape?: "tree" | "none";
  /** 界面色板:eagle、raven、system,或 themes 目录下的自定义名称。 */
  theme?: string;
  /** 提示缓存保活:off 不做;streaming 只在运行中保;idle 运行结束后也保,最多 30 分钟。 */
  cacheWarming?: "off" | "streaming" | "idle";
  /** 提示缓存保留档位,缺省 short;long 让支持的协议请求长保留,保活按模型的 promptCache.long 计时。 */
  cacheRetention?: CacheRetention;
  /** 不做自动联网:启动时不查新版本,不刷新模型目录。显式执行的命令和模型请求不受影响。 */
  offline?: boolean;
  /** 主屏内显示图片所用的终端协议;auto 按环境探测,off 只留文字摘要。 */
  inlineImages?: "auto" | "kitty" | "iterm2" | "off";
  /** 回复里的 Mermaid 代码块是否画成字符图,缺省 streaming。 */
  mermaid?: "off" | "final" | "streaming";
  /** 工作中的动效:smooth 连续,steady 半秒一拍,off 静止。缺省 smooth。 */
  animation?: "smooth" | "steady" | "off";
  /** 屏幕更新怎么写给终端:cells 只写变了的格子,rows 把变了的行整行重写。缺省 cells。 */
  redraw?: "cells" | "rows";
  /** 内嵌图片的最大宽度,单位是终端列。 */
  imageWidthCells?: number;
  statusStyle?: StatusStyle;
  statusWidgets?: string[];
  /** 是否显示基于已报告 token 和目录单价的估算金额;缺省关闭,不代表账单。 */
  showCostEstimate?: boolean;
  /** 屏幕模式:alt(缺省,备用屏,头尾固定、自己滚、鼠标、搜索)| main(主屏,保留终端回滚)。 */
  screen?: "alt" | "main";
  /** 桌面通知:unfocused(缺省,只在终端失焦时)| always | off。回合结束与等审批时发。 */
  notify?: "unfocused" | "always" | "off";
  /** 一轮改过文件并自然结束时的独立审查:off(缺省)| changes。 */
  review?: "off" | "changes";
  /** 审查用的模型 provider/model;不设用会话当前模型。 */
  reviewModel?: string;
  /** write 与 edit 写入成功后运行的检查命令;`{file}` 换成写入的文件。失败时输出附在工具结果后。缺省不设。 */
  afterEdit?: string;
  /** TUI 启动后异步检查新版,仅提示,不自动安装。 */
  checkUpdates?: boolean;
  /** 扩展模块路径列表。 */
  extensions?: string[];
  /** 自动扩展来源;显式模块不受此设置影响。 */
  extensionDiscovery?: "all" | "user" | "off";
  /** 按模块来源隔离的静态flag默认值；CLI覆盖同一来源同名flag。 */
  extensionOptions?: ExtensionOptions;
  /** 切换会话时重新连接的 MCP 服务器名;其它正常连接默认复用。 */
  mcpReconnect?: string[];
  /** 轮换键与 RPC cycle_model 走的模型:全名、模型名或通配符,可带 :强度;空清单是全部已配置的模型。 */
  modelCycle?: string[];
  saveInputs?: boolean;
  /** 会话文件何时同步到盘上;见 src/recording.ts 的 SessionSync。 */
  sessionSync?: "full" | "turn" | "off";
  inputErrorPolicy?: "stop" | "continue";
  lifecycleErrorPolicy?: "stop" | "continue";
  systemPromptFile?: string;
  appendSystemPromptFile?: string;
  subagent?: boolean;
  maxSteps?: number | null;
  /** 会话估算花费上限(美元);null 表示不设。 */
  maxCost?: number | null;
  /** null 表示继承父步数上限;类型仍可单独指定上限。 */
  subagents?: {
    maxSteps?: number | null;
    depth?: number;
    maxConcurrent?: number;
    completion?: "continue" | "notify";
  };
  prompt?: PromptConfig;
  /** 工具描述风格。 */
  toolPrompts?: ToolPromptStyle;
};

export type KernelConfig = {
  /** 缺省模型;命令行 --model 可覆盖。 */
  default: string;
  /** 模板里的能力数据核对日期。过期是常态,发现靠 /models。 */
  verifiedAt?: string;
  providers: Record<string, ProviderConfig>;
  /** 系统提示词组装的全局缺省。 */
  prompt?: PromptConfig;
  /**
   * 全局缺省:与预设同形,只收 settings.ts 的 preset 目标。解析顺序 命令行 > --preset 指的预设 > defaults > 内置缺省。
   * 模板把每个旋钮的内置缺省值都列出来,改哪个就改哪个。
   */
  defaults?: Preset;
  /** 命名预设。 */
  presets?: Record<string, Preset>;
  /** 会话文件目录;缺省在用户目录下按工作目录分开(~/.clarook/sessions/<项目>)。相对路径相对工作目录。环境变量 CLAROOK_SESSIONS 优先。 */
  sessionsDir?: string;
  /** 工具描述风格与逐工具覆盖。 */
  toolPrompts?: ToolPromptsConfig;
  /** 子 agent(task 工具)的设置;开关本身在 defaults.subagent / --subagent。 */
  subagents?: SubagentsConfig;
  /** MCP 原服务器声明;动态设置目标直接读写这里,不进入 defaults。形状归 cli/mcp/config.ts。 */
  mcp?: Record<string, unknown>;
  /** 明确批准的会话根;只保存正向目录许可,与MCP配置摘要独立。 */
  projectExtensionTrust?: Record<string, true>;
  /** 已声明的包:来源字符串,或带按类型筛选的对象。内容由 clarook packages 安装。 */
  packages?: PackageDeclaration[];
  /** 按键:动作标识映射到一个键或一组键,空列表停用。动作表在 cli/keybindings.ts。 */
  keybindings?: Record<string, string | string[]>;
  /** clarook update 更新自身时运行的命令(argv);占位符 {packageName}、{version}、{installSpec}。 */
  selfUpdateCommand?: string[];
  /** fetch 工具的请求预算:超时、字节上限、重定向次数。 */
  fetch?: {
    timeoutMs?: number;
    maxBytes?: number;
    maxRedirects?: number;
    userAgent?: string;
    /** 会话内缓存存活毫秒数,缺省 15 分钟;0 关。 */
    cacheTtlMs?: number;
  };
};

export type PackageDeclaration =
  | string
  | { source: string; extensions?: string[]; skills?: string[]; prompts?: string[] };

export type SubagentsConfig = {
  /** 缺省类型,缺省 default。 */
  defaultType?: string;
  /** 类型注册表:名 → 说明、系统提示词、工具子集、模型、缺省范围、步数上限;叠在内置 default 之上。 */
  types?: Record<string, SubagentType>;
};

/** 用户目录:环境变量 CLAROOK_HOME 指定,否则 ~/.clarook。 */
export function clarookHome(env = process.env): string {
  return env.CLAROOK_HOME?.trim() || join(homedir(), ".clarook");
}

/**
 * 配置文件路径;环境变量 CLAROOK_CONFIG 可改(多套配置、测试用)。
 * 每次调用现取:嵌入方的静态 import 先于它自己的代码执行,导入时定死就没有机会再设环境变量。
 */
export const defaultConfigPath = (env = process.env): string =>
  env.CLAROOK_CONFIG?.trim() || join(clarookHome(env), "config.json");

export const CONFIG_TEMPLATE: KernelConfig = {
  default: "deepseek-flash",

  // 留空:没写的键跟随内置缺省(登记表 settings.ts),以后版本改缺省时新值照常生效。
  // 用户在 /settings 存的值只写进这里那一个键。
  defaults: {},
  subagents: {
    defaultType: "default",
    types: {},
  },
  providers: {
    deepseek: {
      protocol: "openai",
      baseUrl: "https://api.deepseek.com",
      apiKeyEnv: "DEEPSEEK_API_KEY",
      dialect: "deepseek",
      reasoningField: "reasoning_content",
      // 窗口、输出上限、价格不预填:缺省来自 models.dev(内置快照,每天刷新);想覆盖就在模型对象里写。
      models: [
        { name: "deepseek-flash", effortLevels: ["off", "low", "high", "max"] },
        { name: "deepseek-v4-pro", effortLevels: ["off", "low", "high", "max"] },
      ],
    },
    anthropic: {
      protocol: "anthropic",
      baseUrl: "https://api.anthropic.com",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      models: [
        { name: "claude-opus-5", effortLevels: ["off", "low", "medium", "high", "xhigh", "max"] },
        { name: "claude-sonnet-5", effortLevels: ["off", "low", "medium", "high", "xhigh", "max"] },
        {
          name: "claude-haiku-4-5-20251001",
          thinkingMode: "budget",
          effortLevels: ["off", "low", "medium", "high"],
        },
      ],
    },
    openai: {
      // GPT 系走 Responses 协议:推理摘要可见,推理正文加密回传;中转站多数只支持 chat completions,另起一条 protocol: openai。
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
      reasoningSummary: "auto",
      models: [
        { name: "gpt-5.5", effortLevels: ["off", "low", "medium", "high", "xhigh"] },
        { name: "gpt-5.6", effortLevels: ["off", "low", "medium", "high", "xhigh", "max"] },
      ],
    },
  },
};

/** 模型名列表(兼容字符串与对象两种写法)。 */
export function modelNames(p: Pick<ProviderConfig, "models">): string[] {
  return p.models.map((m) => (typeof m === "string" ? m : m.name));
}

/** 某模型的能力数据;字符串写法或未列出的模型返回只有 name 的对象。 */
export function modelConfig(p: ProviderConfig, name: string): ModelConfig {
  const found = p.models.find((m) => (typeof m === "string" ? m : m.name) === name);
  return typeof found === "object" ? found : { name };
}

/**
 * 整份替换一个文件:同目录的唯一临时名(wx,不跟随已有文件)、写入、fsync、改名。
 * 任何一步失败都删掉临时文件、保留旧文件,读者不会看到半份内容。mode 是新文件的权限位(照常受 umask 约束);
 * 目标所在目录由调用方负责建好。与直接覆盖写的差别:目标是符号链接时换掉链接本身,不写到链接指向的文件;
 * 只读的旧文件也会被换掉;目录不可写时失败;旧文件的权限位不保留。
 */
export function writeFileAtomic(
  path: string,
  text: string,
  mode = 0o600,
  /** 改名前刷盘。打字时每秒存几次的草稿传 false:慢盘上刷盘会卡住输入,掉电丢一份草稿可以接受。 */
  sync = true,
  /** 写完临时文件、改名之前调用;抛错就不改名。持锁的写入在这里确认锁仍归本进程:刷盘可能很久,期间锁会被判为失效。 */
  beforeRename?: () => void,
): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", mode);
    writeFileSync(fd, text, "utf8");
    if (sync) fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    beforeRename?.();
    renameSync(temp, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(temp, { force: true });
  }
}

function writeJson(path: string, value: unknown, beforeRename?: () => void): void {
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`, 0o600, true, beforeRename);
}

/** 用户与项目写的 JSON 文本:去掉开头的 BOM(Windows 编辑器常写)再解析。语法错原样抛 SyntaxError,
 *  文案由调用方定:凭据与配置不能把解析器带的原文片段打出来。 */
export function parseJsonText(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ""));
}

export function readJsonFile(path: string): unknown {
  return parseJsonText(readFileSync(path, "utf8"));
}

function readConfig(path: string): KernelConfig {
  let parsed: unknown;
  try {
    parsed = readJsonFile(path);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // 只取位置:解析器的原文会带出文件片段,里面可能有 key。
    const at = /\(line \d+ column \d+\)/.exec(error.message)?.[0];
    throw new Error(`failed to parse config ${path}: invalid JSON${at ? ` ${at}` : ""}`);
  }
  return validate(parsed, path);
}

/** 读配置;文件不存在时写入模板并返回它(key 字段留空,由用户填)。 */
export function loadConfig(path = defaultConfigPath()): { config: KernelConfig; created: boolean } {
  if (existsSync(path)) return { config: readConfig(path), created: false };
  const writer = lockFile(path);
  try {
    const created = !existsSync(writer.path);
    if (created) writeJson(writer.path, CONFIG_TEMPLATE);
    return { config: readConfig(writer.path), created };
  } finally {
    writer.release();
  }
}

/** 回调只描述本次改动;在锁内读最新值、校验、原子替换,成功后才更新调用方快照。 */
export function updateConfig(
  change: (current: KernelConfig) => KernelConfig,
  path = defaultConfigPath(),
): KernelConfig {
  const writer = lockFile(path);
  try {
    const current = existsSync(writer.path)
      ? readConfig(writer.path)
      : structuredClone(CONFIG_TEMPLATE);
    const next = validate(change(current), path);
    writeJson(writer.path, next, () => writer.assertHeld());
    return next;
  } finally {
    writer.release();
  }
}

/** 凭据文件:~/.clarook/credentials.json,环境变量 CLAROOK_CREDENTIALS 可改。key 只进这里,配置文件里不出现。 */
export function credentialsPath(env = process.env): string {
  return env.CLAROOK_CREDENTIALS?.trim() || join(clarookHome(env), "credentials.json");
}

export type Credentials = Record<string, { apiKey: string }>;

/** 凭据文件的原样内容;不存在时为空对象。报错不带原文。 */
function readCredentialFile(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = readJsonFile(path);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    // JSON 解析器会带上原文片段,其中可能包含凭据。
    throw new Error(`failed to parse credentials ${path}: invalid JSON`);
  }
  if (!parsed || typeof parsed !== "object")
    throw new Error(`credentials is not an object: ${path}`);
  return parsed as Record<string, unknown>;
}

export function loadCredentials(path = credentialsPath()): Credentials {
  const out: Credentials = {};
  for (const [name, v] of Object.entries(readCredentialFile(path))) {
    const key = (v as { apiKey?: unknown } | null)?.apiKey;
    if (typeof key === "string" && key.trim()) out[name] = { apiKey: key.trim() };
  }
  return out;
}

/** 写入一家的 key(合并已有),文件权限 0600。 */
export function saveCredential(
  providerName: string,
  apiKey: string,
  path = credentialsPath(),
): void {
  const writer = lockFile(path);
  try {
    const next = { ...loadCredentials(writer.path), [providerName]: { apiKey: apiKey.trim() } };
    writeJson(writer.path, next, () => writer.assertHeld());
  } finally {
    writer.release();
  }
}

/**
 * 从凭据文件删掉一家的 key,只按名字;其余条目原样写回。文件里没有这家时什么也不写。
 * key 的值只在这里经过内存,不返回、不打印。
 */
export function removeCredential(providerName: string, path = credentialsPath()): void {
  const writer = lockFile(path);
  try {
    const current = readCredentialFile(writer.path);
    if (!Object.hasOwn(current, providerName)) return;
    const { [providerName]: _removed, ...next } = current;
    writeJson(writer.path, next, () => writer.assertHeld());
  } finally {
    writer.release();
  }
}

export type KeySource = "env" | "credentials" | "config";

/** key 从哪来:环境变量 > 凭据文件 > 配置里的 apiKey(演示与脚本用)。没有返回 undefined。 */
export function findApiKey(
  name: string,
  p: Pick<ProviderConfig, "apiKey" | "apiKeyEnv">,
  env = process.env,
  credentials?: Credentials,
): { key: string; source: KeySource } | undefined {
  if (p.apiKeyEnv) {
    const v = env[p.apiKeyEnv];
    if (v?.trim()) return { key: v.trim(), source: "env" };
  }
  const creds = credentials ?? loadCredentials(credentialsPath(env));
  const stored = creds[name]?.apiKey;
  if (stored) return { key: stored, source: "credentials" };
  if (p.apiKey?.trim()) return { key: p.apiKey.trim(), source: "config" };
  return undefined;
}

/** /login 保存供应商 key:进凭据文件,不碰配置。 */
export function setApiKey(
  config: KernelConfig,
  providerName: string,
  apiKey: string,
  path = credentialsPath(),
): void {
  if (!config.providers[providerName]) {
    throw new Error(
      `unknown provider "${providerName}"; options: ${Object.keys(config.providers).join(", ")}`,
    );
  }
  saveCredential(providerName, apiKey, path);
}

/** 修改指定供应商的一个模型,保留其它进程已保存的模型及配置。 */
export function addModel(
  providerName: string,
  model: ModelConfig,
  path = defaultConfigPath(),
): KernelConfig {
  return updateConfig((current) => {
    const p = current.providers[providerName];
    if (!p) throw new Error(`unknown provider "${providerName}"`);
    const models = p.models.filter((m) => (typeof m === "string" ? m : m.name) !== model.name);
    return {
      ...current,
      providers: { ...current.providers, [providerName]: { ...p, models: [...models, model] } },
    };
  }, path);
}

/** 一层设置里不经登记表核对形态的几项。 */
function checkLayer(values: Preset | undefined): void {
  if (values?.codemode !== undefined) {
    if (!values.codemode || typeof values.codemode !== "object" || Array.isArray(values.codemode))
      throw new Error("codemode must be an object of code execution settings");
    for (const [key, value] of Object.entries(values.codemode)) {
      const def = settingDef(`codemode.${key}`);
      if (!def) throw new Error(`Unknown setting codemode.${key}`);
      if (typeof value !== (def.type === "enum" ? "string" : "number"))
        throw new Error(`${def.key} takes a ${def.type === "enum" ? "string" : "number"}`);
      parseSetting(def, String(value));
    }
  }
  if (values?.maxSteps !== undefined && values.maxSteps !== null)
    positiveIntegerSetting("maxSteps", values.maxSteps);
  if (
    values?.maxCost !== undefined &&
    values.maxCost !== null &&
    !(typeof values.maxCost === "number" && Number.isFinite(values.maxCost) && values.maxCost > 0)
  )
    throw new Error("maxCost takes US dollars above 0, or null");
  if (values?.parts !== undefined) parseParts(values.parts);
  if (values?.subagents?.maxSteps !== undefined && values.subagents.maxSteps !== null)
    positiveIntegerSetting("subagents.maxSteps", values.subagents.maxSteps);
  if (values?.subagents?.depth !== undefined)
    positiveIntegerSetting("subagents.depth", values.subagents.depth);
  if (values?.subagents?.maxConcurrent !== undefined)
    positiveIntegerSetting("subagents.maxConcurrent", values.subagents.maxConcurrent);
  if (
    values?.subagents?.completion !== undefined &&
    !["continue", "notify"].includes(values.subagents.completion)
  )
    throw new Error("subagents.completion takes continue or notify");
}

function validate(raw: unknown, path: string): KernelConfig {
  const c = raw as Partial<KernelConfig>;
  if (!c || typeof c !== "object" || typeof c.default !== "string" || !c.providers) {
    throw new Error(`config is missing default or providers: ${path}`);
  }
  // 形状先查:下面的检查按对象读这几层,写成字符串或 null 时说出是哪个键,不让 TypeError 露出去。
  const isObject = (value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  const shapes: (readonly [string, unknown])[] = [
    ["providers", c.providers],
    ...(isObject(c.providers)
      ? Object.entries(c.providers).map(([name, p]) => [`providers.${name}`, p] as const)
      : []),
    ...(c.defaults === undefined ? [] : [["defaults", c.defaults] as const]),
    ...(c.presets === undefined ? [] : [["presets", c.presets] as const]),
    ...(isObject(c.presets)
      ? Object.entries(c.presets as object).map(
          ([name, preset]) => [`presets.${name}`, preset] as const,
        )
      : []),
  ];
  for (const [label, value] of shapes)
    if (!isObject(value)) throw new Error(`${label} must be an object in the config: ${path}`);
  // 退役的键与改名的值一次全部列出,每条一行说怎么改:旧配置往往同时带着好几处,逐个报要改一处跑一次。
  const retired: string[] = [];
  // 内核不再审批工具调用;旧的审批配置启动即报错,说明换成什么。
  const noApproval =
    "Clarook no longer approves tool calls; limit what the process can reach instead (see 'Safety' in manual/tools.md), or supply an approve slot from an extension.";
  for (const key of ["approval", "projectApproval"])
    if (key in c) retired.push(`Remove ${key} from the config. ${noApproval}`);
  if (c.subagents && "approval" in c.subagents)
    retired.push(`Remove subagents.approval from the config. ${noApproval}`);
  const layers = [
    ["defaults", c.defaults],
    ...Object.entries(c.presets ?? {}).map(
      ([name, preset]) => [`presets.${name}`, preset] as const,
    ),
  ] as const;
  for (const [label, values] of layers)
    for (const key of ["approve", "approval"])
      if (values && key in values)
        retired.push(`Remove ${label}.${key} from the config. ${noApproval}`);
  if (c.mcp && typeof c.mcp === "object" && "trustedProjects" in c.mcp)
    retired.push(
      "Remove mcp.trustedProjects from the config. A project's .mcp.json now loads under project trust (--trust, projectTrust or the project review), so saved file digests are no longer read.",
    );
  if (c.subagents && ("maxSteps" in c.subagents || "depth" in c.subagents))
    retired.push(
      "subagents.maxSteps and subagents.depth moved to defaults.subagents; remove the old top-level fields.",
    );
  for (const [label, values] of layers) {
    if (values && "trace" in values)
      retired.push(
        `Remove obsolete ${label}.trace from the config; session recording is now always enabled.`,
      );
    const renamed =
      typeof values?.compactionPrompt === "string"
        ? renamedSummaryTemplate(values.compactionPrompt)
        : undefined;
    if (renamed)
      retired.push(
        `Change ${label}.compactionPrompt from "${values?.compactionPrompt}" to "${renamed}"; the summary template was renamed.`,
      );
  }
  for (const [name, p] of Object.entries(c.providers))
    for (const m of Array.isArray(p?.models) ? p.models : [])
      if (m && typeof m === "object" && "cacheTtlSeconds" in m)
        retired.push(
          `provider ${name}, model ${m.name}: cacheTtlSeconds was replaced by promptCache: { "short": seconds, "long": seconds }`,
        );
  if (retired.length) throw new Error(retired.join("\n"));
  for (const [label, values] of [
    ["defaults", c.defaults] as const,
    ...Object.entries(c.presets ?? {}).map(
      ([name, preset]) => [`presets.${name}`, preset] as const,
    ),
  ])
    try {
      checkLayer(values);
    } catch (error) {
      // 同一项可以写在 defaults 和每个方案里:说出是哪一段、哪个文件。
      throw new Error(`${(error as Error).message} (${label} in ${path})`);
    }
  for (const [name, p] of Object.entries(c.providers)) {
    if (
      p.protocol !== "openai" &&
      p.protocol !== "anthropic" &&
      p.protocol !== "openai-responses"
    ) {
      throw new Error(`provider ${name}: protocol must be openai, openai-responses or anthropic`);
    }
    if (p.dialect !== undefined && !(OPENAI_DIALECTS as readonly unknown[]).includes(p.dialect))
      throw new Error(
        `provider ${name}: dialect must be ${OPENAI_DIALECTS.slice(0, -1).join(", ")} or ${OPENAI_DIALECTS.at(-1)}`,
      );
    checkTemplateArgs(`provider ${name}`, p.chatTemplateArgs);
    if (typeof p.baseUrl !== "string" || !Array.isArray(p.models)) {
      throw new Error(`provider ${name} is missing baseUrl or models`);
    }
    for (const m of p.models) {
      const ok = typeof m === "string" || (typeof m === "object" && typeof m?.name === "string");
      if (!ok)
        throw new Error(`provider ${name}: models entries must be strings or objects with a name`);
      if (typeof m === "string") continue;
      checkTemplateArgs(`provider ${name}, model ${m.name}`, m.chatTemplateArgs);
      if (m.imageInput !== undefined && typeof m.imageInput !== "boolean")
        throw new Error(`provider ${name}, model ${m.name}: imageInput must be true or false`);
      if (m.promptCache !== undefined) {
        const tiers = m.promptCache as unknown;
        const valid =
          typeof tiers === "object" &&
          tiers !== null &&
          !Array.isArray(tiers) &&
          Object.entries(tiers).every(
            ([tier, seconds]) =>
              (tier === "short" || tier === "long") &&
              typeof seconds === "number" &&
              Number.isFinite(seconds) &&
              seconds > 0,
          );
        if (!valid)
          throw new Error(
            `provider ${name}, model ${m.name}: promptCache takes positive seconds under short and long`,
          );
      }
    }
  }
  return c as KernelConfig;
}

/** 引用写错时那一项会原样发给服务器,强度设置就悄悄失效,所以启动时报。 */
function checkTemplateArgs(where: string, args: unknown): void {
  if (args === undefined) return;
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw new Error(`${where}: chatTemplateArgs must be an object`);
  for (const [name, value] of Object.entries(args)) {
    const reference = value && typeof value === "object" && (value as { $var?: unknown }).$var;
    if (
      reference === "thinking.enabled" ||
      reference === "thinking.effort" ||
      value === null ||
      ["string", "number", "boolean"].includes(typeof value)
    )
      continue;
    throw new Error(
      `${where}: chatTemplateArgs.${name} takes a string, number, boolean, null or { "$var": "thinking.enabled" or "thinking.effort" }`,
    );
  }
}

// ---------- 未知键:启动时一行警告,不挡启动 ----------

/** 配置里 Clarook 不认的一个键:点分路径,以及同一层足够像的已知键。 */
export type UnknownKey = { path: string; suggestion?: string };

/**
 * 一层对象的形状。keys:这一层认得的键;fields:其中值也是固定形状的键。
 * each:键由用户取名的表(供应商名、预设名),不查键,逐个查值;items:数组里的对象项。
 */
type Shape =
  | { keys: readonly string[]; fields?: Record<string, Shape> }
  | { each: Shape }
  | { items: Shape };

// 参数类型对着 TS 类型核对:类型加了字段而这里没加,或这里多写了,tsc 都报错。
const keysOf = <T>(keys: Record<keyof T, true>): readonly string[] => Object.keys(keys);

const PROMPT_SHAPE: Shape = {
  keys: keysOf<PromptConfig>({
    sections: true,
    instructionsAs: true,
    memory: true,
    claudeInstructions: true,
    claudeCommands: true,
    skills: true,
  }),
  // skills.sources 的键是来源名或目录路径,不查。
  fields: {
    skills: {
      keys: keysOf<SkillsConfig>({ sources: true, mode: true, include: true, load: true }),
    },
  },
};

// codemode 与 parts 的未知键在 validate 里已是启动错误;results、extensionOptions 的键是工具名与模块路径。
const PRESET_SHAPE: Shape = {
  keys: keysOf<Preset>({
    codemode: true,
    model: true,
    effort: true,
    compaction: true,
    projectTrust: true,
    execution: true,
    steering: true,
    parts: true,
    steeringMode: true,
    followUpMode: true,
    preservation: true,
    compactionTrigger: true,
    compactionTiming: true,
    compactionReserve: true,
    compactionRatio: true,
    compactionPrompt: true,
    compactionMaxTokens: true,
    compactionAcceptance: true,
    compactionAppendCallPaths: true,
    compactionLogPointer: true,
    fold: true,
    foldLines: true,
    results: true,
    facts: true,
    plan: true,
    searchTools: true,
    powershell: true,
    fileHistory: true,
    tools: true,
    planReminder: true,
    autoRetry: true,
    foldSteps: true,
    externalEditor: true,
    doubleEscape: true,
    theme: true,
    cacheWarming: true,
    cacheRetention: true,
    offline: true,
    inlineImages: true,
    mermaid: true,
    animation: true,
    redraw: true,
    imageWidthCells: true,
    statusStyle: true,
    statusWidgets: true,
    showCostEstimate: true,
    screen: true,
    notify: true,
    review: true,
    reviewModel: true,
    afterEdit: true,
    checkUpdates: true,
    extensions: true,
    extensionDiscovery: true,
    extensionOptions: true,
    mcpReconnect: true,
    modelCycle: true,
    saveInputs: true,
    sessionSync: true,
    inputErrorPolicy: true,
    lifecycleErrorPolicy: true,
    systemPromptFile: true,
    appendSystemPromptFile: true,
    subagent: true,
    maxSteps: true,
    maxCost: true,
    subagents: true,
    prompt: true,
    toolPrompts: true,
  }),
  fields: {
    prompt: PROMPT_SHAPE,
    facts: {
      keys: keysOf<NonNullable<Preset["facts"]>>({ repeats: true, slow: true, date: true }),
    },
    tools: { keys: keysOf<NonNullable<Preset["tools"]>>({ disable: true }) },
    subagents: {
      keys: keysOf<NonNullable<Preset["subagents"]>>({
        maxSteps: true,
        depth: true,
        maxConcurrent: true,
        completion: true,
      }),
    },
  },
};

// 模型对象里 extraBody 逐字透传、promptCache 在 validate 里已校验;price 的键不查。
const MODEL_SHAPE: Shape = {
  keys: keysOf<ModelConfig>({
    name: true,
    contextWindow: true,
    maxTokens: true,
    effortLevels: true,
    thinkingMode: true,
    extraBody: true,
    chatTemplateArgs: true,
    price: true,
    classifier: true,
    promptCache: true,
    imageInput: true,
  }),
};

const PROVIDER_SHAPE: Shape = {
  keys: keysOf<ProviderConfig>({
    protocol: true,
    reasoningSummary: true,
    transport: true,
    websocketConnectTimeoutMs: true,
    baseUrl: true,
    router: true,
    decisionModels: true,
    apiKey: true,
    requiresApiKey: true,
    apiKeyEnv: true,
    models: true,
    contextWindow: true,
    maxTokens: true,
    reasoningField: true,
    dialect: true,
    thinkingMode: true,
    effortLevels: true,
    extraBody: true,
    chatTemplateArgs: true,
    extraHeaders: true,
    promptCache: true,
    stallTimeoutMs: true,
    retry: true,
  }),
  fields: {
    models: { items: MODEL_SHAPE },
    retry: {
      keys: keysOf<NonNullable<ProviderConfig["retry"]>>({
        maxRetries: true,
        baseDelayMs: true,
        maxDelayMs: true,
      }),
    },
  },
};

// mcp 的形状归 cli/mcp/config.ts,服务器条目与 Claude Code 同形;packages 的对象项由 cli/packages.ts 按资源类别读。
// keybindings 的未知动作在启动时已报错;projectExtensionTrust 的键是目录。这几处都不查。
const CONFIG_SHAPE: Shape = {
  keys: keysOf<KernelConfig>({
    default: true,
    verifiedAt: true,
    providers: true,
    prompt: true,
    defaults: true,
    presets: true,
    sessionsDir: true,
    toolPrompts: true,
    subagents: true,
    mcp: true,
    projectExtensionTrust: true,
    packages: true,
    keybindings: true,
    selfUpdateCommand: true,
    fetch: true,
  }),
  fields: {
    providers: { each: PROVIDER_SHAPE },
    prompt: PROMPT_SHAPE,
    defaults: PRESET_SHAPE,
    presets: { each: PRESET_SHAPE },
    toolPrompts: { keys: keysOf<ToolPromptsConfig>({ style: true, descriptions: true }) },
    subagents: {
      keys: keysOf<SubagentsConfig>({ defaultType: true, types: true }),
      fields: {
        types: {
          each: {
            keys: keysOf<SubagentType>({
              description: true,
              system: true,
              tools: true,
              model: true,
              scope: true,
              maxSteps: true,
            }),
          },
        },
      },
    },
    fetch: {
      keys: keysOf<NonNullable<KernelConfig["fetch"]>>({
        timeoutMs: true,
        maxBytes: true,
        maxRedirects: true,
        userAgent: true,
        cacheTtlMs: true,
      }),
    },
  },
};

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** 一行提示里列出的未知键个数。 */
const SHOWN_KEYS = 5;

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++)
      row[j] = Math.min(
        (previous[j] as number) + 1,
        (row[j - 1] as number) + 1,
        (previous[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    previous = row;
  }
  return previous[b.length] as number;
}

/** 同一层最像的已知键;短键差 1、长键差 2 以内才算像,否则不猜。 */
function nearestKey(key: string, known: readonly string[]): string | undefined {
  const limit = key.length <= 4 ? 1 : 2;
  let best: { key: string; distance: number } | undefined;
  for (const candidate of known) {
    // 长度差已经超过上限的不可能够像:不算,很长的键也就不花时间。
    if (Math.abs(key.length - candidate.length) > limit) continue;
    const distance = editDistance(key.toLowerCase(), candidate.toLowerCase());
    if (!best || distance < best.distance) best = { key: candidate, distance };
  }
  return best && best.distance <= limit ? best.key : undefined;
}

function unknownKeys(value: unknown, shape: Shape, path: string, out: UnknownKey[]): void {
  const at = (key: string) => (path ? `${path}.${key}` : key);
  if ("each" in shape) {
    if (plainObject(value))
      for (const [key, entry] of Object.entries(value))
        unknownKeys(entry, shape.each, at(key), out);
    return;
  }
  if ("items" in shape) {
    if (Array.isArray(value))
      value.forEach((item, i) => {
        unknownKeys(item, shape.items, `${path}[${i}]`, out);
      });
    return;
  }
  if (!plainObject(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (!shape.keys.includes(key)) {
      // 提示只列前几个:后面的不猜。
      const suggestion = out.length < SHOWN_KEYS ? nearestKey(key, shape.keys) : undefined;
      out.push({ path: at(key), ...(suggestion && { suggestion }) });
    } else if (shape.fields?.[key]) unknownKeys(entry, shape.fields[key], at(key), out);
  }
}

/** 用户配置里不认的键;退役的键在 validate 里已是启动错误,到不了这里。 */
export function unknownConfigKeys(config: unknown): UnknownKey[] {
  const out: UnknownKey[] = [];
  unknownKeys(config, CONFIG_SHAPE, "", out);
  return out;
}

/** 与 defaults 同形的设置层(项目的 .clarook/settings.json)里不认的键。 */
export function unknownSettingKeys(settings: unknown): UnknownKey[] {
  const out: UnknownKey[] = [];
  unknownKeys(settings, PRESET_SHAPE, "", out);
  return out;
}

/** 键名来自用户或项目的文件,会打在终端上:控制字符换成 ?,过长的截断。 */
const printableKey = (path: string) => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 正是要去掉控制字符。
  const plain = path.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "?");
  return plain.length > 80 ? `${plain.slice(0, 79)}…` : plain;
};

/** 一个文件一行;前 5 个列全,其余只报个数。没有未知键返回 undefined。 */
export function unknownKeysNotice(file: string, keys: readonly UnknownKey[]): string | undefined {
  if (keys.length === 0) return undefined;
  const shown = keys.slice(0, SHOWN_KEYS).map((k) => {
    const path = printableKey(k.path);
    return k.suggestion ? `${path} (did you mean ${k.suggestion}?)` : path;
  });
  const more = keys.length > SHOWN_KEYS ? `, and ${keys.length - SHOWN_KEYS} more` : "";
  return `Unknown key in ${file}: ${shown.join(", ")}${more} · ignored`;
}

export type Resolved = {
  providerName: string;
  provider: ProviderConfig;
  model: string;
  contextWindow: number;
  maxTokens?: number;
  effortLevels?: EffortLevel[];
  thinkingMode?: ThinkingMode;
  extraBody?: Record<string, unknown>;
  chatTemplateArgs?: ChatTemplateArgs;
  price?: ModelPrice;
  promptCache?: PromptCacheLifetimes;
  /** 本次启动生效的保留档位;宿主在选模型时填入,缺省 short。 */
  cacheRetention?: CacheRetention;
  /** 宿主按配置与模型目录解析出的图片输入能力;false 时适配器把图片换成占位文字。 */
  imageInput?: boolean;
};

/**
 * 模型名 → 供应商。三级匹配:①"供应商/模型" 显式写法;②某家 models 列表包含该名;
 * ③按前缀猜(claude-* → anthropic 协议的那家,deepseek-* / gpt-* 同理)。都不中就报错并列出可选项。
 */
export function resolveModel(config: KernelConfig, requested?: string): Resolved {
  const name = requested ?? config.default;
  const entries = Object.entries(config.providers);

  const slash = name.indexOf("/");
  if (slash > 0) {
    const pn = name.slice(0, slash);
    const p = config.providers[pn];
    if (!p)
      throw new Error(
        `unknown provider "${pn}" in model "${name}"; ${entries.length ? `options: ${entries.map(([n]) => n).join(", ")}` : 'the config has no entry under "providers"'}`,
      );
    return finish(pn, p, name.slice(slash + 1));
  }

  const listed = entries.find(([, p]) => modelNames(p).includes(name));
  if (listed) return finish(listed[0], listed[1], name);

  const guess = entries.find(([pn, p]) => {
    if (name.startsWith("claude-")) return p.protocol === "anthropic";
    if (name.startsWith("deepseek-")) return pn === "deepseek" || p.baseUrl.includes("deepseek");
    if (name.startsWith("gpt-") || /^o\d/.test(name)) return p.baseUrl.includes("openai.com");
    return false;
  });
  if (guess) return finish(guess[0], guess[1], name);

  const all = entries.flatMap(([pn, p]) => modelNames(p).map((m) => `${pn}/${m}`));
  throw new Error(`no provider matches model "${name}". Configured models:\n  ${all.join("\n  ")}`);

  function finish(pn: string, p: ProviderConfig, model: string): Resolved {
    const m = modelConfig(p, model);
    const maxTokens = m.maxTokens ?? p.maxTokens;
    const effortLevels = m.effortLevels ?? p.effortLevels;
    const thinkingMode = m.thinkingMode ?? p.thinkingMode;
    const extraBody = p.extraBody || m.extraBody ? { ...p.extraBody, ...m.extraBody } : undefined;
    const chatTemplateArgs =
      p.chatTemplateArgs || m.chatTemplateArgs
        ? { ...p.chatTemplateArgs, ...m.chatTemplateArgs }
        : undefined;
    return {
      providerName: pn,
      provider: p,
      model,
      contextWindow: m.contextWindow ?? p.contextWindow ?? 128000,
      ...(maxTokens !== undefined && { maxTokens }),
      ...(effortLevels && { effortLevels }),
      ...(thinkingMode && { thinkingMode }),
      ...(extraBody && { extraBody }),
      ...(chatTemplateArgs && { chatTemplateArgs }),
      ...(m.price && { price: m.price }),
      ...(m.promptCache && { promptCache: m.promptCache }),
      ...(m.imageInput !== undefined && { imageInput: m.imageInput }),
    };
  }
}

/**
 * 命令行 --model 的值。三级匹配都不中时,在已配置的模型名里不分大小写找子串。一家之内照 pi 的 selectFuzzy:
 * 先留别名(不以 -YYYYMMDD 结尾,或以 -latest 结尾),再取 id 字典序最大的。
 * 命中落在几家时报歧义:pi 用凭据来分,这里解析时不读凭据。前缀猜排在模糊之前,上游新名字照旧原样发出。
 * 配置里没有才看 catalogue(目录里的 供应商/模型):目录每天刷新,不能改掉配置已经答得出的名字。
 * 模糊也不中就原样返回,留给扩展登记的模型或 resolveModel 的报错。配置 default、预设与 /model 不走这里。
 */
export function commandLineModel(
  config: KernelConfig,
  text: string,
  catalogue: () => string[] = () => [],
): { model: string; notice?: string } {
  // 空名字是所有名字的子串:不匹配,留给 resolveModel 报原来的错。
  if (!text.trim() || text.includes("/")) return { model: text };
  try {
    resolveModel(config, text);
    return { model: text };
  } catch {}
  const lower = text.toLowerCase();
  const isAlias = (id: string) => id.endsWith("-latest") || !/-\d{8}$/.test(id);
  // 每家先选出自己最好的一个;命中落在几家时不替用户选,列出来让他写全名。
  const search = (models: (provider: string, p: ProviderConfig) => string[]) =>
    Object.entries(config.providers).flatMap(([provider, p]) => {
      const names = models(provider, p).filter((model) => model.toLowerCase().includes(lower));
      const aliases = names.filter(isAlias);
      const model = (aliases.length > 0 ? aliases : names).sort().at(-1);
      return model === undefined ? [] : [{ provider, model }];
    });
  let hits = search((_, p) => modelNames(p));
  if (!hits.length) {
    const listed = catalogue();
    hits = search((provider) =>
      listed.flatMap((name) =>
        name.startsWith(`${provider}/`) ? [name.slice(provider.length + 1)] : [],
      ),
    );
  }
  const best = hits[0];
  if (!best) return { model: text };
  if (hits.length > 1)
    throw new Error(
      `Model "${text}" matches models of several providers: ${hits
        .map((m) => `${m.provider}/${m.model}`)
        .sort()
        .join(", ")}. Use provider/model.`,
    );
  const model = `${best.provider}/${best.model}`;
  return { model, notice: `Using ${model} for "${text}".` };
}

/** 取 key:沿用 findApiKey 的环境变量、凭据文件、配置字段顺序;缺失时指出填写入口。 */
export function resolveApiKey(
  name: string,
  p: Pick<ProviderConfig, "apiKey" | "apiKeyEnv" | "requiresApiKey">,
  env = process.env,
): string {
  const found = findApiKey(name, p, env);
  if (found) return found.key;
  if (p.requiresApiKey === false) return "";
  const where = p.apiKeyEnv ? `set env var ${p.apiKeyEnv}, ` : "";
  throw new Error(
    `no API key for provider ${name}. Run /login in the TUI, ${where}or add it to ${credentialsPath(env)}`,
  );
}

export function createProvider(r: Resolved, apiKey: string): Provider {
  // 手工构造的 Resolved 可能只填了供应商级字段,这里统一回落。
  const effortLevels = r.effortLevels ?? r.provider.effortLevels;
  const extraBody = r.extraBody ?? r.provider.extraBody;
  const chatTemplateArgs = r.chatTemplateArgs ?? r.provider.chatTemplateArgs;
  const maxTokens = r.maxTokens ?? r.provider.maxTokens;
  const thinkingMode = r.thinkingMode ?? r.provider.thinkingMode;
  const shared = {
    apiKey,
    model: r.model,
    ...(effortLevels && { effortLevels }),
    ...(extraBody && { extraBody }),
    ...(r.provider.extraHeaders && { extraHeaders: r.provider.extraHeaders }),
    ...(r.provider.stallTimeoutMs !== undefined && { stallTimeoutMs: r.provider.stallTimeoutMs }),
    ...(r.provider.retry && { retry: r.provider.retry }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...(r.cacheRetention && { cacheRetention: r.cacheRetention }),
    ...(r.imageInput === false && { imageInput: false }),
  };
  if (r.provider.protocol === "anthropic") {
    return anthropic({
      baseUrl: r.provider.baseUrl,
      ...shared,
      ...(thinkingMode && { thinkingMode }),
      ...(r.provider.promptCache !== undefined && { promptCache: r.provider.promptCache }),
    });
  }
  if (r.provider.protocol === "openai-responses") {
    return openaiResponses({
      providerName: r.providerName,
      baseUrl: r.provider.baseUrl,
      ...shared,
      ...(r.provider.reasoningSummary && { reasoningSummary: r.provider.reasoningSummary }),
      ...(r.provider.transport && { transport: r.provider.transport }),
      ...(r.provider.websocketConnectTimeoutMs !== undefined && {
        websocketConnectTimeoutMs: r.provider.websocketConnectTimeoutMs,
      }),
    });
  }
  return openaiCompat({
    baseUrl: r.provider.baseUrl,
    ...shared,
    ...(r.provider.reasoningField && { reasoningField: r.provider.reasoningField }),
    ...(r.provider.dialect && { dialect: r.provider.dialect }),
    ...(chatTemplateArgs && { chatTemplateArgs }),
  });
}
