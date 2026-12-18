// SDK 的缺省组装:按用户配置与凭据选模型,在 cwd 上建内置工具,开一份会话日志。
// 只拼装命令行已有的函数,不另写一套;宿主拿到的每一样都能换掉或看得到(见 manual/sdk.md)。
// 放在 cli/:它组合的是命令行模块(配置、参数层、会话目录、压缩策略),src/ 只放内核。

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { defaultConfigPath } from "../src/config.js";
import { EventLog } from "../src/log.js";
import type { CompactionConfig } from "../src/loop.js";
import type { EffortLevel, Provider } from "../src/provider.js";
import type { Tool } from "../src/tools.js";
import {
  applyPreset,
  bootstrap,
  buildCompaction,
  buildTools,
  initializeSession,
  memoryFiles,
  newSessionPath,
  parseCommonArgs,
  resolveToolPrompts,
  sessionsDir,
} from "./bootstrap.js";
import { projectTrustDecision } from "./project-trust.js";
import { automaticSkills, discoverSkills } from "./prompt.js";
import { deleteSession } from "./sessions.js";
import type { FetchConfig } from "./tools/fetch.js";

export type BuiltinToolOptions = {
  /** 加 grep 与 glob(设置 searchTools)。 */
  search?: boolean;
  /** 加计划清单工具(设置 plan)。 */
  plan?: boolean;
  /** Windows 上另加 powershell。 */
  powershell?: boolean;
  /** write 与 edit 成功后运行的检查命令(设置 afterEdit)。 */
  afterEdit?: string;
  /** fetch 的配置,同配置文件的 fetch 段。 */
  fetch?: FetchConfig;
};

/** 内置工具表:read、write、edit、bash、fetch,外加选项打开的几个。读、写、改共用一份文件视图。 */
export function createBuiltinTools(cwd: string, options: BuiltinToolOptions = {}): Tool[] {
  const { fetch, ...rest } = options;
  return buildTools({ cwd: resolve(cwd), ...rest, ...(fetch && { fetchConfig: fetch }) });
}

export type DefaultSessionInfo = {
  /** 选中的模型,provider/model。 */
  model: string;
  /** 读的配置文件;凭据另在凭据文件,不在这里。 */
  configFile: string;
  /** 会话文件;日志只在内存时没有。 */
  sessionFile: string | undefined;
  cwd: string;
  /** 项目的 settings.json 与 .clarook/SYSTEM.md、APPEND_SYSTEM.md 这次读没读。 */
  projectResources: "loaded" | "skipped";
  tools: string[];
};

export type DefaultSessionInput = {
  cwd?: string;
  model?: string;
  log?: EventLog;
  trust?: boolean;
  tools?: readonly Tool[];
  compaction?: CompactionConfig;
  effort?: EffortLevel;
};

/**
 * 与 `clarook once` 同一条路径:配置 → 预设与 defaults(受信时加项目层)→ 凭据 → 模型;
 * 新日志写 session/start(系统提示词)与会话目录。项目扩展、包与 .mcp.json 不在这里载入。
 */
export async function prepareDefaultSession(input: DefaultSessionInput): Promise<{
  log: EventLog;
  ownsLog: boolean;
  provider: Provider;
  tools: readonly Tool[];
  compaction?: CompactionConfig;
  effort?: EffortLevel;
  info: DefaultSessionInfo;
}> {
  const cwd = resolve(input.cwd ?? process.cwd());
  // 工具都相对这个目录解析:不存在或不是目录时在创建处说清楚,不等模型读文件时才看到 ENOENT。
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`cwd is not a directory: ${cwd}`);
  const configFile = defaultConfigPath();
  const boot = bootstrap();
  // 没有命令行:只给调用方明说的两项,其余按 预设 > 受信项目层 > defaults 解析,与命令行同一个函数。
  const args = applyPreset(
    {
      ...parseCommonArgs([]),
      ...(input.model !== undefined && { model: input.model }),
      ...(input.trust !== undefined && { trust: input.trust }),
    },
    boot.config,
    cwd,
  );
  // 缺 key 时抛出的错误只有供应商名与填写入口,不含 key。
  const choice = boot.choose(
    args.model,
    undefined,
    args.cacheRetention ? { cacheRetention: args.cacheRetention } : undefined,
  );
  const ownsLog = !input.log;
  const log = input.log ?? new EventLog(newSessionPath(sessionsDir(boot.config, cwd)));
  try {
    const resumed = log.events.some((event) => event.type === "session/start");
    const { skillDiscovery } = initializeSession({ log, resumed }, args, choice, cwd);
    const skills =
      args.skillsLoad === "tool"
        ? automaticSkills(
            (
              skillDiscovery ??
              discoverSkills(cwd, { ...(args.skillsSources && { sources: args.skillsSources }) })
            ).items,
            {
              ...(args.skillsMode && { mode: args.skillsMode }),
              ...(args.skillsInclude !== undefined && { include: args.skillsInclude }),
            },
          )
        : undefined;
    const tools =
      input.tools ??
      buildTools({
        cwd,
        ...(args.memory && { memory: memoryFiles(cwd) }),
        ...(skills && { skills }),
        ...(boot.config.fetch && { fetchConfig: boot.config.fetch }),
        toolPrompts: resolveToolPrompts(args, boot.config),
        plan: args.plan ?? false,
        search: args.searchTools ?? false,
        powershell: args.powershell ?? false,
        ...(args.afterEdit && { afterEdit: args.afterEdit }),
      }).filter((tool) => !args.disabledTools?.includes(tool.name));
    const compaction = input.compaction ?? (await buildCompaction(args, choice.contextWindow, cwd));
    const effort = input.effort ?? args.effort;
    return {
      log,
      ownsLog,
      provider: choice.provider,
      tools,
      compaction,
      ...(effort && { effort }),
      info: {
        model: `${choice.providerName}/${choice.model}`,
        configFile,
        sessionFile: log.path,
        cwd,
        projectResources: projectTrustDecision(cwd, args) === "trust" ? "loaded" : "skipped",
        tools: tools.map((tool) => tool.name),
      },
    };
  } catch (error) {
    if (ownsLog) {
      log.recording?.dispose();
      // 这份文件是本次调用刚建的,调用方拿不到宿主:删掉,不留一份只有开头的会话给 --resume 列出来。
      try {
        if (log.path) deleteSession(log.path);
      } catch {
        // 删不掉不能盖住原来的错误。
      }
    }
    throw error;
  }
}
