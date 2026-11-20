// 更新检查属于界面启动,不进入模型上下文或会话事实。
import { existsSync, readFileSync } from "node:fs";
import { gt, prerelease, valid } from "semver";

const VERSION_URL = "https://registry.npmjs.org/clarook/latest";
export const UPDATE_COMMAND = "clarook update";

export function installedVersion(): string | undefined {
  // 源码运行与 dist/cli 安装运行分别读取同一份包元数据。
  for (const path of ["../package.json", "../../package.json"]) {
    try {
      const pkg = JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
      if (pkg.name === "clarook" && typeof pkg.version === "string")
        return valid(pkg.version) ?? undefined;
    } catch {
      // 更新提示不可阻止缺少元数据的开发环境启动。
    }
  }
  return undefined;
}

/** 注册表上的最新稳定版;查不到时是 undefined,不区分离线、超时与格式错误。 */
export async function latestVersion(
  options: {
    currentVersion?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<string | undefined> {
  if (options.signal?.aborted) return undefined;
  try {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 3000);
    const response = await (options.fetchImpl ?? fetch)(VERSION_URL, {
      headers: {
        Accept: "application/json",
        "User-Agent": `clarook/${options.currentVersion ?? "unknown"}`,
      },
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    });
    if (!response.ok) return undefined;
    const data: unknown = await response.json();
    if (!data || typeof data !== "object") return undefined;
    const release = data as { version?: unknown };
    if (typeof release.version !== "string") return undefined;
    const latest = valid(release.version);
    return latest && !prerelease(latest) ? latest : undefined;
  } catch {
    // 离线、超时或格式错误仅意味着本次没有可确认的版本。
    return undefined;
  }
}

export async function checkForUpdate(
  options: {
    currentVersion?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<{ current: string; latest: string } | undefined> {
  const current = valid(options.currentVersion ?? installedVersion() ?? "");
  if (!current) return undefined;
  const latest = await latestVersion({ ...options, currentVersion: current });
  return latest && gt(latest, current) && !options.signal?.aborted
    ? { current, latest }
    : undefined;
}

/** 从源码检出运行:包根目录下有 .git。 */
export function sourceCheckout(): boolean {
  for (const path of ["../package.json", "../../package.json"]) {
    try {
      const url = new URL(path, import.meta.url);
      if (JSON.parse(readFileSync(url, "utf8")).name === "clarook")
        return existsSync(new URL(".git", url));
    } catch {
      // 读不到就看下一个候选。
    }
  }
  return false;
}

export const DEFAULT_SELF_UPDATE = ["npm", "install", "-g", "{installSpec}"] as const;

/**
 * 更新自身:确有新稳定版(或 force)才运行命令,版本写死为比较过的那个。
 * 查不到注册表、源码检出、命令失败都不算成功,也都不重试。
 */
export async function selfUpdate(options: {
  run: (command: string, args: string[]) => number | null;
  command?: readonly string[];
  force?: boolean;
  currentVersion?: string;
  checkout?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: boolean; message: string }> {
  const current = valid(options.currentVersion ?? installedVersion() ?? "");
  if (!current) return { ok: false, message: "Installed Clarook version is unavailable." };
  if (options.checkout ?? sourceCheckout())
    return {
      ok: false,
      message: "Clarook is running from a source checkout. Update the checkout with git instead.",
    };
  const template = options.command ?? DEFAULT_SELF_UPDATE;
  if (!template.length || template.some((part) => typeof part !== "string" || !part))
    return { ok: false, message: "selfUpdateCommand must be a non-empty array of strings." };
  const latest = await latestVersion({
    currentVersion: current,
    timeoutMs: 10000,
    ...(options.fetchImpl && { fetchImpl: options.fetchImpl }),
  });
  if (!latest)
    return {
      ok: false,
      message: "Could not read the latest release from npm. Nothing was changed.",
    };
  if (!options.force && !gt(latest, current))
    return { ok: true, message: `Clarook ${current} is up to date.` };
  const values: Record<string, string> = {
    packageName: "clarook",
    version: latest,
    installSpec: `clarook@${latest}`,
  };
  const [command, ...args] = template.map((part) =>
    part.replace(/\{(packageName|version|installSpec)\}/g, (_, name: string) => values[name] ?? ""),
  ) as [string, ...string[]];
  const code = options.run(command, args);
  return code === 0
    ? { ok: true, message: `Clarook ${current} → ${latest}. Start Clarook again to use it.` }
    : {
        ok: false,
        message: `Update command failed (${code === null ? "not started or killed" : `exit ${code}`}): ${[command, ...args].join(" ")}`,
      };
}
