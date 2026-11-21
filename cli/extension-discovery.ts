import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { clarookHome, loadConfig, type Preset, updateConfig } from "../src/config.js";
import type { ResourceDiscovery } from "./resource-discovery.js";

export type ExtensionCandidate = {
  path: string;
  source: "user" | "project" | "explicit" | "package";
};

export type ProjectExtensionReview = {
  cwd: string;
  root: string;
  paths: string[];
  /** 项目 .clarook/packages.json 里声明的包来源;与扩展文件同属这一份许可。 */
  packages: string[];
  /** 项目的 .clarook/SYSTEM.md、APPEND_SYSTEM.md、settings.json 与 themes:改变提示词、设置或配色,同属这一份许可。 */
  prompts: string[];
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
export function projectPromptFiles(cwd: string): string[] {
  return [SYSTEM_FILE, APPEND_SYSTEM_FILE, PROJECT_SETTINGS_FILE, "themes"]
    .map((name) => join(cwd, ".clarook", name))
    .filter((path) => existsSync(path));
}

/** 目录是否已被记住;不看目录里有什么。 */
export function projectDirectoryTrusted(cwd: string): boolean {
  return loadConfig().config.projectExtensionTrust?.[canonicalKey(cwd)] === true;
}

const extensions = [".ts", ".js", ".mjs"] as const;
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const pathKey = (path: string): string =>
  process.platform === "win32" ? path.toLowerCase() : path;
const canonicalKey = (path: string): string => pathKey(realpathSync(path));

/** 只读路径与来源;发现不执行模块,自动候选也不写入显式选择列表。 */
export function discoverExtensions(
  cwd: string,
  options: {
    mode?: Preset["extensionDiscovery"];
    explicit: readonly string[];
    entryCwd?: string;
  },
): ResourceDiscovery<ExtensionCandidate> {
  const items: ExtensionCandidate[] = [];
  const diagnostics: ResourceDiscovery<ExtensionCandidate>["diagnostics"] = [];
  const explicit = options.explicit.map((path) => resolve(options.entryCwd ?? cwd, path));
  const explicitKeys = new Set(
    explicit.map((path) => {
      try {
        return canonicalKey(path);
      } catch {
        // 显式模块的装载错误仍由原loader报告,此处只排除自动重复项。
        return pathKey(path);
      }
    }),
  );
  const seen = new Map<string, string>();
  const diagnostic = (path: string, text: string) =>
    diagnostics.push({ kind: "extension", path, message: text });

  const add = (path: string, source: "user" | "project") => {
    try {
      const key = canonicalKey(path);
      if (explicitKeys.has(key)) {
        diagnostic(path, "Automatic extension skipped; the same file is selected explicitly.");
      } else if (seen.has(key)) {
        diagnostic(
          path,
          `Automatic extension skipped; the same file was selected from ${seen.get(key)}.`,
        );
      } else {
        seen.set(key, path);
        items.push({ path, source });
      }
    } catch (error) {
      diagnostic(path, message(error));
    }
  };

  const scan = (directory: string, source: "user" | "project") => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (!missing(error)) diagnostic(directory, message(error));
      return;
    }
    const paths: string[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const path = join(directory, entry.name);
      try {
        const stat = entry.isSymbolicLink() ? statSync(path) : entry;
        if (stat.isFile() && extensions.some((extension) => entry.name.endsWith(extension))) {
          paths.push(path);
        } else if (stat.isDirectory()) {
          for (const extension of extensions) {
            const index = join(path, `index${extension}`);
            try {
              if (!statSync(index).isFile()) continue;
              paths.push(index);
              break;
            } catch (error) {
              if (!missing(error)) diagnostic(index, message(error));
            }
          }
        }
      } catch (error) {
        diagnostic(path, message(error));
      }
    }
    for (const path of paths.sort()) add(path, source);
  };

  if (options.mode !== "off") scan(resolve(clarookHome(), "extensions"), "user");
  if ((options.mode ?? "all") === "all") scan(resolve(cwd, ".clarook", "extensions"), "project");
  items.push(...explicit.map((path) => ({ path, source: "explicit" as const })));
  return { items, diagnostics };
}

export function projectExtensionReview(
  cwd: string,
  candidates: readonly ExtensionCandidate[],
  packages: readonly string[] = [],
  prompts: readonly string[] = [],
): ProjectExtensionReview | undefined {
  const paths = candidates
    .filter((candidate) => candidate.source === "project")
    .map(({ path }) => path);
  if (paths.length === 0 && packages.length === 0 && prompts.length === 0) return undefined;
  return { cwd, root: canonicalKey(cwd), paths, packages: [...packages], prompts: [...prompts] };
}

export function projectExtensionsTrusted(review: ProjectExtensionReview): boolean {
  assertReviewRoot(review);
  return loadConfig().config.projectExtensionTrust?.[review.root] === true;
}

function assertReviewRoot(review: ProjectExtensionReview): void {
  if (canonicalKey(review.cwd) !== review.root)
    throw new Error(
      "Project directory changed during review; inspect it again before loading extensions.",
    );
}

/** 许可针对明确根的未来代码,不替代MCP按配置版本的审核。 */
export function trustProjectExtensions(review: ProjectExtensionReview): void {
  assertReviewRoot(review);
  updateConfig((current) => ({
    ...current,
    projectExtensionTrust: { ...current.projectExtensionTrust, [review.root]: true },
  }));
}
