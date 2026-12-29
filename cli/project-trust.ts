// 项目目录的许可:项目能带来的代码、提示词、设置、主题与 .mcp.json 服务器都在同一次审核里批准,按目录的真实路径记住。
// 许可是持久的,所以启动最早的阶段(选主题、解析设置)就能查到。
// 没记住的目录按本次运行的选择决定:命令行 --trust / --no-trust,再看 projectTrust 设置。
import { existsSync, realpathSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  defaultConfigPath,
  loadConfig,
  type Preset,
  readJsonFile,
  updateConfig,
} from "../src/config.js";
import { errorMessage as message } from "../src/providers/errors.js";
import { settingDef } from "../src/settings.js";
import type { ExtensionCandidate } from "./extension-discovery.js";
import type { ProjectMcpServerListing } from "./mcp/config.js";
import { pathKey } from "./resource-paths.js";
import { inside } from "./tools/fs.js";

/**
 * 真实路径;Windows 路径不分大小写,统一小写。
 * 用系统的解析:Windows 上同一个目录的 8.3 短名与长名要落到同一个键,git 门槛从 .git 文件推出的主检出是长名。
 */
const realKey = (path: string): string => pathKey(realpathSync.native(path));

/**
 * --worktree 的这次运行:工作树是受信仓库的一份检出,里面的目录按主检出里同一相对路径的键查许可、记许可。
 * 只在入口建好工作树、切换目录时设一次;工作目录本来就是整个进程共有的事实,这张映射跟着它走。
 */
let worktreeMirror: { dir: string; main: string } | undefined;
export function mirrorWorktreeTrust(worktree: string | undefined, main?: string): void {
  worktreeMirror =
    worktree === undefined || main === undefined
      ? undefined
      : { dir: realKey(worktree), main: realKey(main) };
}

/** 许可表里目录的键:真实路径;--worktree 运行里工作树内的目录换成主检出里的同一路径。 */
export const projectTrustKey = (path: string): string => {
  const key = realKey(path);
  if (!worktreeMirror) return key;
  return inside(worktreeMirror.dir, key)
    ? join(worktreeMirror.main, relative(worktreeMirror.dir, key))
    : key;
};

export type ProjectExtensionReview = {
  cwd: string;
  root: string;
  paths: string[];
  /** 项目 .clarook/packages.json 里声明的包来源;与扩展文件同属这一份许可。 */
  packages: string[];
  /** 项目的 .clarook/SYSTEM.md、APPEND_SYSTEM.md、settings.json 与 themes:改变提示词、设置或配色,同属这一份许可。 */
  files: string[];
  /** 项目根 .mcp.json 里会连接的服务器:能启动本地命令或连远端,同属这一份许可。 */
  mcp?: { file: string; servers: ProjectMcpServerListing[] };
};

/**
 * 本次运行对项目资源的选择。trust 来自 --trust / --no-trust,不保存;projectTrust 来自用户配置、预设或命令行。
 * trustRoot 是 --trust 所指的目录(启动目录的键):会话中换到别的目录时,那个目录走自己的决定。--no-trust 不分目录。
 */
export type ProjectTrustChoice = {
  trust?: boolean | undefined;
  trustRoot?: string | undefined;
  projectTrust?: "ask" | "always" | "never" | undefined;
};

/**
 * 项目资源载入与否:命令行的一次性决定 → 记住的许可 → projectTrust 设置。
 * ask 交给调用方:界面里弹审核,无界面时跳过并说明。
 */
export function projectTrustDecision(
  cwd: string,
  choice: ProjectTrustChoice = {},
): "trust" | "skip" | "ask" {
  if (choice.trust === false) return "skip";
  if (choice.trust && (choice.trustRoot === undefined || choice.trustRoot === projectTrustKey(cwd)))
    return "trust";
  if (loadConfig().config.projectExtensionTrust?.[projectTrustKey(cwd)] === true) return "trust";
  if (choice.projectTrust === "always") return "trust";
  if (choice.projectTrust === "never") return "skip";
  return "ask";
}

/** 目录已经受信时 /trust 说的现状:凭什么受信、管多久;没有受信是 undefined。判断只走 projectTrustDecision。 */
export function projectTrustStatus(
  cwd: string,
  choice: ProjectTrustChoice = {},
): string | undefined {
  if (projectTrustDecision(cwd, choice) !== "trust") return undefined;
  const root = projectTrustKey(cwd);
  if (loadConfig().config.projectExtensionTrust?.[root] === true)
    return `${root} is trusted and remembered. To undo it, remove the folder from projectExtensionTrust in ${defaultConfigPath()}.`;
  if (choice.trust)
    return `${root} is trusted for this run by --trust; nothing is saved. Start without --trust and use /trust to remember it.`;
  return `${root} is trusted because projectTrust is set to always.`;
}

/** 无界面运行(once、JSON、RPC、导出)遇到 ask 时打到 stderr 的那一行。 */
export function untrustedProjectNotice(cwd: string): string {
  return `Project resources skipped: ${cwd} is not trusted. Run with --trust, set projectTrust to "always", or open the Clarook interface there once to review it.`;
}

export const PROJECT_SETTINGS_FILE = "settings.json";
/**
 * 已受信项目的设置层:与配置 defaults 同形。未受信或没有文件时是 undefined;写坏了报错,不当作空。
 * 登记为 userOnly 的键不从这里读:项目不能宣布自己受信(projectTrust),不能换掉用户选的件(parts),也不能改落盘同步的档位(sessionSync)。
 */
export function projectSettings(cwd: string, choice?: ProjectTrustChoice): Preset | undefined {
  return projectDirectoryTrusted(cwd, choice) ? readProjectSettings(cwd) : undefined;
}

/** 只读文件,不看许可:审核清单要写出设置里点名的扩展。 */
function readProjectSettings(cwd: string): Preset | undefined {
  const file = join(cwd, ".clarook", PROJECT_SETTINGS_FILE);
  if (!existsSync(file)) return undefined;
  let parsed: unknown;
  try {
    parsed = readJsonFile(file);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${message(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${file} must be an object of settings, shaped like "defaults" in the config.`);
  return Object.fromEntries(
    Object.entries(parsed).filter(([key]) => !settingDef(key)?.userOnly),
  ) as Preset;
}

export const SYSTEM_FILE = "SYSTEM.md";
export const APPEND_SYSTEM_FILE = "APPEND_SYSTEM.md";
/** 项目目录里存在的、需要目录许可才读的文件:系统提示词、设置层与主题目录。 */
export function projectFiles(cwd: string): string[] {
  return [SYSTEM_FILE, APPEND_SYSTEM_FILE, PROJECT_SETTINGS_FILE, "themes"]
    .map((name) => join(cwd, ".clarook", name))
    .filter((path) => existsSync(path));
}

/** 本次运行是否载入这个目录的项目资源;不看目录里有什么。没给选择时只看记住的许可。 */
export function projectDirectoryTrusted(cwd: string, choice?: ProjectTrustChoice): boolean {
  return projectTrustDecision(cwd, choice) === "trust";
}

/** 项目设置点名的扩展文件,相对路径从 base 算。读不懂的设置文件在这里不报:清单里有它的路径,套用设置时再报错。 */
export function projectSettingsExtensions(cwd: string, base: string): string[] {
  try {
    const named: unknown = readProjectSettings(cwd)?.extensions;
    return Array.isArray(named) ? named.map((path) => resolve(base, String(path))) : [];
  } catch {
    return [];
  }
}

/** 没有任何要审核的东西时的清单:只有 /trust 用,启动时这样的目录不问。 */
export function emptyProjectReview(cwd: string): ProjectExtensionReview {
  return { cwd, root: projectTrustKey(cwd), paths: [], packages: [], files: [] };
}

export function projectExtensionReview(
  cwd: string,
  candidates: readonly ExtensionCandidate[],
  packages: readonly string[] = [],
  files: readonly string[] = [],
  mcp?: ProjectExtensionReview["mcp"],
): ProjectExtensionReview | undefined {
  const paths = candidates
    .filter((candidate) => candidate.source === "project")
    .map(({ path }) => path);
  const servers = mcp?.servers.length ? mcp : undefined;
  if (paths.length === 0 && packages.length === 0 && files.length === 0 && !servers)
    return undefined;
  return {
    cwd,
    root: projectTrustKey(cwd),
    paths,
    packages: [...packages],
    files: [...files],
    ...(servers && { mcp: servers }),
  };
}

/** 审核清单的决定:先确认目录没换,再按 projectTrustDecision。不给选择时只看记住的许可。 */
export function projectReviewDecision(
  review: ProjectExtensionReview,
  choice?: ProjectTrustChoice,
): "trust" | "skip" | "ask" {
  assertReviewRoot(review);
  return projectTrustDecision(review.cwd, choice);
}

function assertReviewRoot(review: ProjectExtensionReview): void {
  if (projectTrustKey(review.cwd) !== review.root)
    throw new Error(
      "Project directory changed during review; inspect it again before loading extensions.",
    );
}

/** 许可针对明确根及其未来内容(扩展代码、设置、.mcp.json),只记 true,不记版本。 */
export function trustProjectExtensions(review: ProjectExtensionReview): void {
  assertReviewRoot(review);
  updateConfig((current) => ({
    ...current,
    projectExtensionTrust: { ...current.projectExtensionTrust, [review.root]: true },
  }));
}
