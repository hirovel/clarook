// 包:把扩展、技能与提示词模板作为一个单元安装、更新与加载。
// 声明在用户配置的 packages 里,或项目的 .clarook/packages.json 里;安装目录在 ~/.clarook/packages。
// 启动时只读已安装内容,不联网、不自动安装。项目声明的加载许可由项目扩展审核管。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { clarookHome, loadConfig, type PackageDeclaration } from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { projectExtensionReview, projectExtensionsTrusted } from "./extension-discovery.js";
import type { ResourceDiagnostic } from "./resource-discovery.js";

export type PackageSource =
  | { kind: "npm"; identity: string; spec: string; pinned: boolean }
  | { kind: "git"; identity: string; url: string; ref?: string }
  | { kind: "local"; identity: string; path: string };
export type PackageResources = {
  extensions: string[];
  skills: string[];
  prompts: string[];
  /** 主题目录或单个主题文件;只是颜色数据,不是代码。 */
  themes: string[];
};
type ResourceKind = keyof PackageResources;
const KINDS: readonly ResourceKind[] = ["extensions", "skills", "prompts", "themes"];
const CODE = [".ts", ".js", ".mjs"] as const;

export const packagesDir = (home = clarookHome()): string => join(home, "packages");
const hash = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 16);
const declarationSource = (declared: PackageDeclaration): string =>
  typeof declared === "string" ? declared : declared.source;

/** 同一个包只按一个身份计:npm 取包名,git 取去掉 ref 的地址,本地取绝对路径。 */
export function parsePackageSource(source: string, base = process.cwd()): PackageSource {
  const text = source.trim();
  if (!text) throw new Error("Package source is empty.");
  if (text.startsWith("npm:")) {
    const spec = text.slice(4);
    if (!spec) throw new Error("npm: needs a package name.");
    // 版本从最后一个 @ 起;作用域包的首个 @ 属于名字。
    const at = spec.lastIndexOf("@");
    const name = at > 0 ? spec.slice(0, at) : spec;
    const version = at > 0 ? spec.slice(at + 1) : "";
    return {
      kind: "npm",
      identity: `npm:${name}`,
      spec,
      pinned: /^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version),
    };
  }
  if (text.startsWith("git:") || /^(https?|ssh|file):\/\//.test(text) || text.startsWith("git@")) {
    const body = text.startsWith("git:") ? text.slice(4) : text;
    // ref 写在最后一个路径段之后的 @ 后面;git@host 形式里的 @ 不是 ref。
    const at = body.lastIndexOf("@");
    const hasRef = at > body.lastIndexOf("/") && at > 0;
    const address = hasRef ? body.slice(0, at) : body;
    const ref = hasRef ? body.slice(at + 1) : undefined;
    const url =
      /^[\w.+-]+:\/\//.test(address) || address.startsWith("git@") || isAbsolute(address)
        ? address
        : `https://${address}`;
    return { kind: "git", identity: `git:${url.replace(/\.git$/, "")}`, url, ...(ref && { ref }) };
  }
  const path = resolve(base, text);
  return { kind: "local", identity: `local:${path}`, path };
}

/** 安装后的包根目录;本地包就是它自己的目录。 */
export function packageRoot(source: PackageSource, home = clarookHome()): string | undefined {
  if (source.kind === "local") return existsSync(source.path) ? source.path : undefined;
  const dir = join(packagesDir(home), source.kind, hash(source.identity));
  if (source.kind === "git") return existsSync(join(dir, ".git")) ? dir : undefined;
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };
    const name = Object.keys(manifest.dependencies ?? {})[0];
    const root = name ? join(dir, "node_modules", name) : undefined;
    return root && existsSync(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

const run = (command: string, args: readonly string[], cwd: string): string => {
  try {
    return execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const detail = (error as { stderr?: string }).stderr?.trim() || errorMessage(error);
    throw new Error(`${command} ${args.slice(0, 2).join(" ")} failed: ${detail}`);
  }
};
// 安装不执行包的生命周期脚本;包里的代码只在作为扩展被加载时运行。
const NPM_INSTALL = ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"];

/** 取得或更新一个包的内容。固定版本的 npm 包与固定 ref 的 git 包在更新时保持不动。 */
export function installPackage(
  source: PackageSource,
  options: { home?: string; update?: boolean } = {},
): { root: string; changed: boolean } {
  const home = options.home ?? clarookHome();
  if (source.kind === "local") {
    if (!existsSync(source.path)) throw new Error(`Package path not found: ${source.path}`);
    return { root: source.path, changed: false };
  }
  const dir = join(packagesDir(home), source.kind, hash(source.identity));
  const installed = packageRoot(source, home);
  if (source.kind === "npm") {
    if (installed && (!options.update || source.pinned)) return { root: installed, changed: false };
    const before = installed ? versionOf(installed) : undefined;
    mkdirSync(dir, { recursive: true });
    if (!existsSync(join(dir, "package.json")))
      writeFileSync(join(dir, "package.json"), `${JSON.stringify({ private: true }, null, 2)}\n`);
    // 路径形式的 spec 相对调用者的目录;npm 在安装目录里运行。
    const spec =
      /^[./~]/.test(source.spec) || isAbsolute(source.spec) ? resolve(source.spec) : source.spec;
    run("npm", [...NPM_INSTALL, "--save", spec], dir);
    const root = packageRoot(source, home);
    if (!root) throw new Error(`npm did not install ${source.spec}`);
    return { root, changed: versionOf(root) !== before };
  }
  const head = () => run("git", ["rev-parse", "HEAD"], dir).trim();
  if (!installed) {
    mkdirSync(join(packagesDir(home), "git"), { recursive: true });
    try {
      run("git", ["clone", "--quiet", source.url, dir], packagesDir(home));
      if (source.ref) run("git", ["checkout", "--quiet", source.ref], dir);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  } else if (options.update) {
    const before = head();
    run("git", ["fetch", "--quiet", "--tags", "origin"], dir);
    // 分支跟到远端最新;标签与提交是固定点,检出后不移动。
    const target = source.ref
      ? existsRef(dir, `origin/${source.ref}`)
        ? `origin/${source.ref}`
        : source.ref
      : "origin/HEAD";
    run("git", ["checkout", "--quiet", "--detach", target], dir);
    if (head() === before) return { root: dir, changed: false };
  } else return { root: dir, changed: false };
  if (hasDependencies(dir)) run("npm", NPM_INSTALL, dir);
  return { root: dir, changed: true };
}

const existsRef = (dir: string, ref: string): boolean => {
  try {
    run("git", ["rev-parse", "--verify", "--quiet", ref], dir);
    return true;
  } catch {
    return false;
  }
};
const manifestOf = (root: string): Record<string, unknown> => {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
};
const versionOf = (root: string): string | undefined => {
  const version = manifestOf(root).version;
  return typeof version === "string" ? version : undefined;
};
const hasDependencies = (root: string): boolean =>
  Object.keys((manifestOf(root).dependencies as object | undefined) ?? {}).length > 0;

export function removePackage(source: PackageSource, home = clarookHome()): void {
  if (source.kind === "local") return;
  rmSync(join(packagesDir(home), source.kind, hash(source.identity)), {
    recursive: true,
    force: true,
  });
}

const globbed = (pattern: string): boolean => /[*?]/.test(pattern);
/** 只支持 *、**、?:够表达清单与筛选,不引入第二套匹配规则。 */
function matcher(pattern: string): (path: string) => boolean {
  const normalized = pattern.replace(/^\.\//, "").replaceAll(sep, "/");
  // 逐段翻译:** 跨目录,* 与 ? 不跨。
  const expression = normalized
    .split(/(\*\*\/?|\*|\?)/)
    .map((part) =>
      part === "**" || part === "**/"
        ? "(?:.*/)?"
        : part === "*"
          ? "[^/]*"
          : part === "?"
            ? "[^/]"
            : part.replace(/[.+^${}()|[\]\\]/g, "\\$&"),
    )
    .join("");
  const regex = new RegExp(`^${expression}$`);
  return (path) => regex.test(path);
}
function walk(root: string): string[] {
  const found: string[] = [];
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) found.push(relative(root, path).replaceAll(sep, "/"));
    }
  };
  visit(root);
  return found.sort();
}

/** 约定目录里的扩展入口:顶层代码文件,或子目录的 index。 */
function extensionEntries(root: string, directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    if (entry.isFile() && CODE.some((suffix) => entry.name.endsWith(suffix)))
      found.push(`${directory}/${entry.name}`);
    else if (entry.isDirectory()) {
      const index = CODE.map((suffix) => `${directory}/${entry.name}/index${suffix}`).find(
        (candidate) => existsSync(join(root, candidate)),
      );
      if (index) found.push(index);
    }
  }
  return found.sort();
}

/** 包自己声明的资源,路径相对包根:有 clarook 清单按清单,否则按约定目录。 */
export function declaredResources(root: string): PackageResources {
  const manifest = manifestOf(root).clarook as Partial<Record<ResourceKind, unknown>> | undefined;
  const files = manifest ? walk(root) : [];
  const declared = { extensions: [], skills: [], prompts: [], themes: [] } as PackageResources;
  for (const kind of KINDS) {
    const listed = manifest?.[kind];
    if (listed === undefined) {
      if (manifest || !existsSync(join(root, kind))) continue;
      declared[kind] = kind === "extensions" ? extensionEntries(root, kind) : [kind];
      continue;
    }
    if (!Array.isArray(listed) || listed.some((entry) => typeof entry !== "string"))
      throw new Error(`clarook.${kind} must be an array of paths`);
    const excluded = (listed as string[])
      .filter((entry) => entry.startsWith("!"))
      .map((entry) => matcher(entry.slice(1)));
    const selected: string[] = [];
    for (const entry of (listed as string[]).filter((entry) => !entry.startsWith("!"))) {
      const path = entry.replace(/^\.\//, "");
      if (globbed(path)) selected.push(...files.filter(matcher(path)));
      else if (kind === "extensions" && existsSync(join(root, path)) && isDirectory(root, path))
        selected.push(...extensionEntries(root, path));
      else selected.push(path);
    }
    declared[kind] = [...new Set(selected)].filter((path) => !excluded.some((test) => test(path)));
  }
  return declared;
}
const isDirectory = (root: string, path: string): boolean =>
  statSync(join(root, path)).isDirectory();

/**
 * 声明里的筛选只能收窄包自己声明的资源:省略 = 全部,[] = 不加载,
 * 模式 = 只取匹配项,!模式 = 排除匹配项,+路径 / -路径 = 精确加入或排除。
 */
export function selectResources(
  declared: readonly string[],
  filter: readonly string[] | undefined,
): string[] {
  if (filter === undefined) return [...declared];
  if (filter.length === 0) return [];
  const clean = (entry: string) => entry.replace(/^\.\//, "");
  const includes = filter.filter((entry) => !/^[!+-]/.test(entry)).map((e) => matcher(clean(e)));
  const excludes = filter.filter((e) => e.startsWith("!")).map((e) => matcher(clean(e.slice(1))));
  const added = new Set(filter.filter((e) => e.startsWith("+")).map((e) => clean(e.slice(1))));
  const removed = new Set(filter.filter((e) => e.startsWith("-")).map((e) => clean(e.slice(1))));
  return declared.filter(
    (path) =>
      !removed.has(path) &&
      (added.has(path) ||
        ((includes.length === 0 || includes.some((test) => test(path))) &&
          !excludes.some((test) => test(path)))),
  );
}

/** 配置里声明的全部包的可加载资源,绝对路径。未安装或清单有误的包只留诊断,不影响其余。 */
export type PackageScope = "user" | "project";
export const projectPackagesFile = (cwd: string): string => join(cwd, ".clarook", "packages.json");

/** 项目声明:与用户配置 packages 同形的数组。文件不存在是空;写坏了报错,不当作空。 */
export function readProjectPackages(cwd: string): PackageDeclaration[] {
  const file = projectPackagesFile(cwd);
  if (!existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${errorMessage(error)}`);
  }
  const valid = (entry: unknown) =>
    typeof entry === "string" ||
    (!!entry &&
      typeof entry === "object" &&
      typeof (entry as { source?: unknown }).source === "string");
  if (!Array.isArray(parsed) || !parsed.every(valid))
    throw new Error(`${file} must be an array of package sources or { "source": ... } objects.`);
  return parsed as PackageDeclaration[];
}

export function writeProjectPackages(
  cwd: string,
  declarations: readonly PackageDeclaration[],
): void {
  const file = projectPackagesFile(cwd);
  if (!declarations.length) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(join(cwd, ".clarook"), { recursive: true });
  writeFileSync(file, `${JSON.stringify(declarations, null, 2)}\n`);
}

export function resolvePackages(
  declarations: readonly PackageDeclaration[] | undefined,
  home = clarookHome(),
  project?: { declarations: readonly PackageDeclaration[]; base: string },
): {
  packages: {
    source: string;
    identity: string;
    root: string;
    resources: PackageResources;
    scope: PackageScope;
  }[];
  diagnostics: ResourceDiagnostic[];
} {
  const packages: ReturnType<typeof resolvePackages>["packages"] = [];
  const diagnostics: ResourceDiagnostic[] = [];
  const seen = new Set<string>();
  // 项目条目在前:同一身份只取项目那条,它的筛选替换用户条目。
  const entries = [
    ...(project?.declarations ?? []).map((declared) => ({
      declared,
      base: project?.base ?? home,
      scope: "project" as const,
    })),
    ...(declarations ?? []).map((declared) => ({ declared, base: home, scope: "user" as const })),
  ];
  for (const { declared, base, scope } of entries) {
    const text = declarationSource(declared);
    const flag = scope === "project" ? " --local" : "";
    try {
      const source = parsePackageSource(text, base);
      if (seen.has(source.identity)) continue;
      seen.add(source.identity);
      const root = packageRoot(source, home);
      if (!root) {
        diagnostics.push({
          kind: "extension",
          path: text,
          message: `Package ${text} is not installed; run: clarook packages install${flag} ${text}`,
        });
        continue;
      }
      const all = declaredResources(root);
      const filters: Partial<Record<ResourceKind, string[]>> =
        typeof declared === "string" ? {} : declared;
      const resources = { extensions: [], skills: [], prompts: [], themes: [] } as PackageResources;
      for (const kind of KINDS)
        resources[kind] = selectResources(all[kind], filters[kind]).map((path) => join(root, path));
      packages.push({ source: text, identity: source.identity, root, resources, scope });
    } catch (error) {
      diagnostics.push({
        kind: "extension",
        path: text,
        message: `Package ${text} was skipped: ${errorMessage(error)}`,
      });
    }
  }
  return { packages, diagnostics };
}

/** 加入或替换同一身份的声明;返回新的声明列表。 */
export function withPackage(
  declarations: readonly PackageDeclaration[] | undefined,
  source: string,
  base: string,
  relativeLocal = false,
): PackageDeclaration[] {
  const parsed = parsePackageSource(source, base);
  const stored =
    parsed.kind !== "local"
      ? source.trim()
      : relativeLocal
        ? `./${relative(base, parsed.path).split(sep).join("/")}`
        : parsed.path;
  return [...withoutPackage(declarations, source, base).kept, stored];
}

export function withoutPackage(
  declarations: readonly PackageDeclaration[] | undefined,
  source: string,
  base: string,
): { kept: PackageDeclaration[]; removed: PackageDeclaration[] } {
  const identity = parsePackageSource(source, base).identity;
  const kept: PackageDeclaration[] = [];
  const removed: PackageDeclaration[] = [];
  for (const declared of declarations ?? [])
    (parsePackageSource(declarationSource(declared), base).identity === identity
      ? removed
      : kept
    ).push(declared);
  return { kept, removed };
}

/** 更新已声明的包;给了来源只更新那一个。未受信目录的项目声明不处理。返回是否全部成功。 */
export function updateDeclaredPackages(cwd: string, only?: string): boolean {
  const project = readProjectPackages(cwd).map(declarationSource);
  const review = projectExtensionReview(cwd, [], project);
  // 未受信的目录不替它拉取:否则在刚克隆的仓库里更新一次就会下载仓库指定的来源。
  const trusted = !review || projectExtensionsTrusted(review);
  if (!trusted)
    console.log(
      `Project packages skipped: ${cwd} is not trusted. Open Clarook TUI there to review it.`,
    );
  const identities = new Set<string>();
  const declared = [
    ...(trusted ? project : []),
    ...(loadConfig().config.packages ?? []).map(declarationSource),
  ].filter((text) => {
    const { identity } = parsePackageSource(text, cwd);
    return !identities.has(identity) && identities.add(identity);
  });
  const targets = only
    ? declared.filter(
        (text) => parsePackageSource(text, cwd).identity === parsePackageSource(only, cwd).identity,
      )
    : declared;
  if (only && !targets.length) throw new Error(`Package ${only} is not declared.`);
  if (!targets.length) console.log("No packages to update.");
  let ok = true;
  for (const text of targets) {
    try {
      const { changed } = installPackage(parsePackageSource(text, cwd), { update: true });
      console.log(`${text}: ${changed ? "updated" : "unchanged"}`);
    } catch (error) {
      ok = false;
      console.error(`${text}: ${errorMessage(error)}`);
    }
  }
  return ok;
}

/** 主题的查找来源:用户目录在前,用户声明的包带来的在后。项目声明的包要等目录受信,启动选主题时不看。 */
export function themeSources(
  declarations: readonly PackageDeclaration[] | undefined,
  home = clarookHome(),
): string[] {
  return [
    join(home, "themes"),
    ...resolvePackages(declarations, home).packages.flatMap(({ resources }) => resources.themes),
  ];
}
