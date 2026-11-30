// 项目目录的许可:项目能带来的代码、提示词、设置与主题都在同一次审核里批准,按目录的真实路径记住。
// 许可是持久的,所以启动最早的阶段(选主题、解析设置)就能查到。
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isBashPrefixRule } from "../src/approval.js";
import { loadConfig, type Preset, updateConfig } from "../src/config.js";
import { errorMessage as message } from "../src/providers/errors.js";
import type { ExtensionCandidate } from "./extension-discovery.js";

/** 许可表里目录的键:真实路径;Windows 路径不分大小写,统一小写。 */
export const projectTrustKey = (path: string): string => {
  const real = realpathSync(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
};

export type ProjectExtensionReview = {
  cwd: string;
  root: string;
  paths: string[];
  /** 项目 .clarook/packages.json 里声明的包来源;与扩展文件同属这一份许可。 */
  packages: string[];
  /** 项目的 .clarook/SYSTEM.md、APPEND_SYSTEM.md、settings.json 与 themes:改变提示词、设置或配色,同属这一份许可。 */
  files: string[];
};

export const PROJECT_SETTINGS_FILE = "settings.json";
/** 已受信项目的设置层:与配置 defaults 同形。未受信或没有文件时是 undefined;写坏了报错,不当作空。 */
export function projectSettings(cwd: string): Preset | undefined {
  const file = join(cwd, ".clarook", PROJECT_SETTINGS_FILE);
  if (!existsSync(file) || !projectDirectoryTrusted(cwd)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${message(error)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error(`${file} must be an object of settings, shaped like "defaults" in the config.`);
  return parsed as Preset;
}

export const SYSTEM_FILE = "SYSTEM.md";
export const APPEND_SYSTEM_FILE = "APPEND_SYSTEM.md";
/** 项目目录里存在的、需要目录许可才读的文件:系统提示词、设置层与主题目录。 */
export function projectFiles(cwd: string): string[] {
  return [SYSTEM_FILE, APPEND_SYSTEM_FILE, PROJECT_SETTINGS_FILE, "themes"]
    .map((name) => join(cwd, ".clarook", name))
    .filter((path) => existsSync(path));
}

/** 目录是否已被记住;不看目录里有什么。 */
export function projectDirectoryTrusted(cwd: string): boolean {
  return loadConfig().config.projectExtensionTrust?.[projectTrustKey(cwd)] === true;
}

/**
 * 审批用的目录许可:受信项目里只读 git 免询问(git 会执行仓库配置里的程序,只在已允许项目运行代码的目录里可接受)。
 * 目录已不在、配置读不了按未受信处理,git 照常询问。
 */
export function approvalTrusted(cwd: string): boolean {
  try {
    return projectDirectoryTrusted(cwd);
  } catch {
    return false;
  }
}

export function projectExtensionReview(
  cwd: string,
  candidates: readonly ExtensionCandidate[],
  packages: readonly string[] = [],
  files: readonly string[] = [],
  /** 仓库根目录:没有项目文件也给出一份空清单的审核,许可只关系到 git。 */
  repository = false,
): ProjectExtensionReview | undefined {
  const paths = candidates
    .filter((candidate) => candidate.source === "project")
    .map(({ path }) => path);
  if (!repository && paths.length === 0 && packages.length === 0 && files.length === 0)
    return undefined;
  return { cwd, root: projectTrustKey(cwd), paths, packages: [...packages], files: [...files] };
}

export function projectExtensionsTrusted(review: ProjectExtensionReview): boolean {
  assertReviewRoot(review);
  return loadConfig().config.projectExtensionTrust?.[review.root] === true;
}

function assertReviewRoot(review: ProjectExtensionReview): void {
  if (projectTrustKey(review.cwd) !== review.root)
    throw new Error(
      "Project directory changed during review; inspect it again before loading extensions.",
    );
}

/**
 * 本项目保存的审批前缀规则。每次要问人之前现读:另一会话刚存的、/session directory 换的目录都照实生效。
 * 读不到(目录已删、配置中途写坏)按没有规则处理,结果是照常问人;启动时的配置校验已对坏值报错。
 */
export function projectApprovalRules(cwd: string): string[] {
  return savedProjectRules(cwd).filter(isBashPrefixRule);
}

/** 本项目保存过、但审批提示已不再提供的前缀(旧版本存的 bash:find * 之类):不参与放行,只供列出与删除。 */
export function ignoredProjectApprovalRules(cwd: string): string[] {
  return savedProjectRules(cwd).filter((rule) => !isBashPrefixRule(rule));
}

function savedProjectRules(cwd: string): string[] {
  try {
    return loadConfig().config.projectApproval?.[projectTrustKey(cwd)]?.allowPrefix ?? [];
  } catch {
    return [];
  }
}

/** 加一条或删一条本项目规则;写不了就抛错,调用方保留会话内的效果并说明。 */
export function changeProjectApproval(cwd: string, rule: string, action: "add" | "remove"): void {
  const key = projectTrustKey(cwd);
  updateConfig((current) => {
    const rules = current.projectApproval?.[key]?.allowPrefix ?? [];
    const next =
      action === "add"
        ? [...rules.filter((r) => r !== rule), rule]
        : rules.filter((r) => r !== rule);
    const { [key]: _old, ...others } = current.projectApproval ?? {};
    const projectApproval = next.length > 0 ? { ...others, [key]: { allowPrefix: next } } : others;
    const { projectApproval: _drop, ...rest } = current;
    return Object.keys(projectApproval).length > 0 ? { ...rest, projectApproval } : rest;
  });
}

/** 许可针对明确根的未来代码,不替代MCP按配置版本的审核。 */
export function trustProjectExtensions(review: ProjectExtensionReview): void {
  assertReviewRoot(review);
  updateConfig((current) => ({
    ...current,
    projectExtensionTrust: { ...current.projectExtensionTrust, [review.root]: true },
  }));
}
