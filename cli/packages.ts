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
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";
import gt from "semver/functions/gt.js";
import valid from "semver/functions/valid.js";
import {
  clarookHome,
  loadConfig,
  type PackageDeclaration,
  readJsonFile,
  writeFileAtomic,
} from "../src/config.js";
import { errorMessage } from "../src/providers/errors.js";
import { discoverExtensions, type ExtensionCandidate } from "./extension-discovery.js";
import {
  emptyProjectReview,
  type ProjectExtensionReview,
  type ProjectTrustChoice,
  projectDirectoryTrusted,
  projectExtensionReview,
  projectFiles,
  projectReviewDecision,
  projectSettingsExtensions,
  untrustedProjectNotice,
} from "./project-trust.js";
import { parseSkill } from "./prompt.js";
import type { ResourceDiagnostic } from "./resource-discovery.js";
import { skillFiles } from "./resource-paths.js";
import { whereOnPath } from "./tools/bash.js";
import { inside } from "./tools/fs.js";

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
// 本地包的身份与相对写法按真实路径算:macOS 的临时目录、经符号链接进入的目录里,
// process.cwd() 是物理路径,用户给的绝对路径可能是逻辑路径,两边直接比较会认成两个包。
const realOrSelf = (path: string): string => (existsSync(path) ? realpathSync(path) : path);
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
  return { kind: "local", identity: `local:${realOrSelf(path)}`, path };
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

/**
 * npm 的启动参数。Windows 上 npm 是 .cmd 脚本,只能经 cmd.exe 启动。cmd 不替参数加引号,这里逐个加;
 * 引号里 cmd 仍会展开 %,无法转义 ",结尾的 \ 会吃掉收尾引号;这几种参数直接拒绝。
 */
export function npmInvocation(
  args: readonly string[],
  program = "npm",
): { file: string; args: string[]; shell: boolean } {
  if (process.platform !== "win32") return { file: program, args: [...args], shell: false };
  return cmdInvocation(program, args);
}

function cmdInvocation(program: string, args: readonly string[]) {
  const unsafe = args.find((arg) => /["%]|\\$/.test(arg));
  if (unsafe !== undefined) throw new Error(`Command argument not supported on Windows: ${unsafe}`);
  // 带路径的程序加引号(目录名里常有空格);只有名字的保持原样。
  const head = /[\s\\/]/.test(program) ? `"${program}"` : program;
  // 经 shell 时把整条命令拼成一个字符串:数组参数加 shell 在新版 Node 上会报弃用警告。
  return { file: [head, ...args.map((arg) => `"${arg}"`)].join(" "), args: [], shell: true };
}

/**
 * Windows 启动不带路径的程序时先看子进程的工作目录:git 包的目录里放一个 git.exe 或 npm.cmd,
 * 安装与更新在那个目录里运行 git、npm 时它就会被执行。先按 PATH 解析成绝对路径,落在工作目录里的不要;
 * 解析不到时保持原名。别的平台只按 PATH 找,原样返回。
 */
export function packageProgram(
  program: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  where: (program: string) => string[] = whereOnPath,
): string {
  if (platform !== "win32") return program;
  const root = win32.resolve(cwd);
  const outside = where(program).filter((path) => {
    if (!win32.isAbsolute(path)) return false;
    const rel = win32.relative(root, path);
    return rel.startsWith("..") || win32.isAbsolute(rel);
  });
  return (
    outside.find((path) => /\.(exe|com)$/i.test(path)) ??
    outside.find((path) => /\.(cmd|bat)$/i.test(path)) ??
    program
  );
}

/**
 * 用户配置的命令的启动参数。Windows 上 pnpm、yarn 这类命令在 PATH 里只有 .cmd 脚本,直接启动会找不到文件;
 * 解析结果里没有 .exe 而有 .cmd 或 .bat 时经 cmd.exe 启动,其余原样直接执行。
 */
export function commandInvocation(
  program: string,
  args: readonly string[],
  platform: NodeJS.Platform = process.platform,
  where: (program: string) => string[] = whereOnPath,
): { file: string; args: string[]; shell: boolean } {
  const direct = { file: program, args: [...args], shell: false };
  if (platform !== "win32" || /\.(exe|com)$/i.test(program)) return direct;
  const script = /\.(cmd|bat)$/i;
  if (script.test(program)) return cmdInvocation(program, args);
  if (/[\\/]/.test(program)) return direct;
  const found = where(program);
  return !found.some((path) => /\.(exe|com)$/i.test(path)) &&
    found.some((path) => script.test(path))
    ? cmdInvocation(program, args)
    : direct;
}

/**
 * 照 pi 的 getNonInteractiveGitEnv(core/package-manager.ts):git 与它调用的 ssh 不在终端上要用户名或口令,
 * 直接失败;输出被截获时那个提示没人能答,还会盖住界面。用户自己指定的 ssh 保留,到达主机可能离不开它。
 */
function gitPackageEnv(env: NodeJS.ProcessEnv, cwd: string, network: boolean): NodeJS.ProcessEnv {
  const quiet = { ...env, GIT_TERMINAL_PROMPT: "0" };
  // 只有 clone 与 fetch 会起 ssh;其余的 git 调用不必为它多问一次配置。
  if (!network) return quiet;
  // git 取 ssh 的优先级是 GIT_SSH_COMMAND、core.sshCommand、GIT_SSH。用户用后两种指定了钥匙或跳板机时,
  // 补一条 GIT_SSH_COMMAND 会盖掉它(pi 会盖掉),所以三种都没有时才补。
  if (env.GIT_SSH_COMMAND !== undefined || env.GIT_SSH !== undefined) return quiet;
  let configured = "";
  try {
    configured = execFileSync(packageProgram("git", cwd), ["config", "--get", "core.sshCommand"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      env: quiet,
    }).trim();
  } catch {
    // 没有这一项时 git 以 1 退出。
  }
  return configured ? quiet : { ...quiet, GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
}

const run = (command: string, args: readonly string[], cwd: string): string => {
  const program = packageProgram(command, cwd);
  const invocation =
    command === "npm"
      ? program === command
        ? npmInvocation(args)
        : commandInvocation(program, args)
      : { file: program, args, shell: false };
  try {
    return execFileSync(invocation.file, invocation.args, {
      shell: invocation.shell,
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...(command === "git" && {
        env: gitPackageEnv(process.env, cwd, args[0] === "clone" || args[0] === "fetch"),
      }),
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
): { root: string; changed: boolean; before?: string | undefined } {
  const home = options.home ?? clarookHome();
  if (source.kind === "local") {
    if (!existsSync(source.path))
      throw new Error(
        `Package path not found: ${source.path}. For a package from npm, write npm:NAME.`,
      );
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
    return { root, changed: versionOf(root) !== before, before };
  }
  const head = () => run("git", ["rev-parse", "HEAD"], dir).trim();
  let version: string | undefined;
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
    // 已经停在所写提交上的不用联网:提交不会移动。
    if (source.ref && /^[0-9a-f]{7,40}$/.test(source.ref) && before.startsWith(source.ref))
      return { root: dir, changed: false };
    version = versionOf(dir);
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
  return { root: dir, changed: true, before: version };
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

/**
 * 更新带来的变更说明:包的 CHANGELOG.md(或清单 clarook.changelogPath 指的文件)里,
 * 版本高于更新前、不高于当前的各节。清单版本没有升高时为空。
 */
export function changelogSince(root: string, before: string | undefined): string {
  const current = versionOf(root);
  if (!before || !current || !valid(before) || !valid(current) || !gt(current, before)) return "";
  const declared = (manifestOf(root).clarook as { changelogPath?: unknown } | undefined)
    ?.changelogPath;
  if (declared === "") return "";
  const file = resolve(root, typeof declared === "string" ? declared : "CHANGELOG.md");
  if (!inside(root, file) || !existsSync(file)) return "";
  const kept: string[] = [];
  let keep = false;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const heading = /^##\s+\[?v?(\d+\.\d+\.\d+[\w.-]*)\]?/.exec(line);
    if (heading || /^##\s/.test(line)) {
      const version = heading?.[1];
      keep = !!version && !!valid(version) && gt(version, before) && !gt(version, current);
    }
    if (keep) kept.push(line);
  }
  return kept.join("\n").trim();
}
const hasDependencies = (root: string): boolean =>
  Object.keys((manifestOf(root).dependencies as object | undefined) ?? {}).length > 0;

export function removePackage(source: PackageSource): void {
  if (source.kind === "local") return;
  rmSync(join(packagesDir(clarookHome()), source.kind, hash(source.identity)), {
    recursive: true,
    force: true,
  });
}

const globbed = (pattern: string): boolean => /[*?]/.test(pattern);
/** 清单与筛选里的路径统一写法:a//b、./a、a/ 指的都是同一个 a,换个写法不能绕过排除。 */
const tidy = (path: string): string =>
  posix.normalize(path.replaceAll(sep, "/")).replace(/(.)\/$/, "$1");

/**
 * 只支持 *、**、?:够表达清单与筛选,不引入第二套匹配规则。
 * 按字符推进一组可能的位置,不用正则:多个 ** 的正则在不匹配的长名字上回溯,时间随段数成倍增长。
 */
function matcher(pattern: string): (path: string) => boolean {
  const normalized = tidy(pattern);
  // 不带通配符的名字指它自己和它下面的一切:写目录名就是整个目录。
  if (!globbed(normalized))
    return (path) => path === normalized || path.startsWith(`${normalized}/`);
  // ** 跨目录,* 与 ? 不跨。**/ 可以一层目录都不占,结尾的 ** 是余下的整段路径。
  const parts = normalized.match(/\*\*\/|\*\*|[\s\S]/gu) ?? [];
  const spans = (part: string | undefined) => part === "**/" || part === "**" || part === "*";
  return (path) => {
    let at = new Set<number>();
    // 走到一个可以不占字符的部分,也就同时走到了它后面。
    const enter = (to: Set<number>, index: number) => {
      to.add(index);
      if (spans(parts[index])) enter(to, index + 1);
    };
    enter(at, 0);
    for (const char of path) {
      const next = new Set<number>();
      for (const index of at) {
        const part = parts[index];
        if (part === "**/") {
          next.add(index);
          if (char === "/") enter(next, index + 1);
        } else if (part === "**" || (part === "*" && char !== "/")) enter(next, index);
        else if (part === char || (part === "?" && char !== "/")) enter(next, index + 1);
      }
      at = next;
    }
    return at.has(parts.length);
  };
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

/**
 * 目录形式的声明展开成里面的一条条资源,筛选才对得上单个文件;要筛选时才展开,不筛选的目录原样交给加载器。
 * 技能用加载器自己的列法(resource-paths.ts),模板与主题是顶层的普通文件:筛选只能去掉,不能多出加载器不收的。
 * 读不了的那一处原样留在列表里,由加载器报告。
 */
function listedEntries(root: string, kind: ResourceKind, declared: readonly string[]): string[] {
  const suffix = kind === "themes" ? ".json" : ".md";
  const local = (path: string) => relative(root, path).replaceAll(sep, "/");
  return declared
    .flatMap((path) => {
      const directory = join(root, path);
      if (kind === "extensions" || !statSync(directory, { throwIfNoEntry: false })?.isDirectory())
        return [path];
      const unread: string[] = [];
      if (kind === "skills") {
        const files = skillFiles(directory, (failed) => void unread.push(local(failed)));
        const listed = files.flatMap(({ path: file, top }) => {
          if (!top) return [local(dirname(file))];
          try {
            return parseSkill(file, readFileSync(file, "utf8"), true) ? [local(file)] : [];
          } catch {
            return [local(file)];
          }
        });
        return [...listed, ...unread];
      }
      try {
        return readdirSync(directory)
          .filter((name) => name.toLowerCase().endsWith(suffix))
          .filter((name) => statSync(join(directory, name), { throwIfNoEntry: false })?.isFile())
          .map((name) => `${path}/${name}`);
      } catch {
        return [path];
      }
    })
    .sort();
}

/** 包自己声明的资源,路径相对包根:有 clarook 清单按清单,否则按约定目录。 */
export function declaredResources(root: string): PackageResources {
  const section = manifestOf(root).clarook as Partial<Record<ResourceKind, unknown>> | undefined;
  // 清单只写了别的键(例如 changelogPath)时,资源仍按约定目录找。
  const manifest =
    section && KINDS.some((kind) => section[kind] !== undefined) ? section : undefined;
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
      const path = tidy(entry);
      if (globbed(path)) selected.push(...files.filter(matcher(path)));
      else if (kind === "extensions" && existsSync(join(root, path)) && isDirectory(root, path))
        selected.push(...extensionEntries(root, path));
      else selected.push(path);
    }
    const listing = excluded.length ? listedEntries(root, kind, selected) : selected;
    declared[kind] = [...new Set(listing)].filter((path) => !excluded.some((test) => test(path)));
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
  const includes = filter.filter((entry) => !/^[!+-]/.test(entry)).map(matcher);
  const excludes = filter.filter((e) => e.startsWith("!")).map((e) => matcher(e.slice(1)));
  const added = new Set(filter.filter((e) => e.startsWith("+")).map((e) => tidy(e.slice(1))));
  const removed = new Set(filter.filter((e) => e.startsWith("-")).map((e) => tidy(e.slice(1))));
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
    parsed = readJsonFile(file);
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
  // 项目文件随仓库提交,权限照普通新文件(0666 减 umask)。
  writeFileAtomic(file, `${JSON.stringify(declarations, null, 2)}\n`, 0o666);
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
        resources[kind] = selectResources(
          filters[kind]?.length ? listedEntries(root, kind, all[kind]) : all[kind],
          filters[kind],
        ).map((path) => join(root, path));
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
        ? `./${relative(realOrSelf(base), realOrSelf(parsed.path)).split(sep).join("/")}`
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

/**
 * 更新已声明的包;给了来源只更新那一个。未受信目录的项目声明不处理,决定与会话启动同一个函数。
 * 这里没有界面可问,ask 按跳过处理。返回是否全部成功。
 */
export function updateDeclaredPackages(cwd: string, only?: string): boolean {
  const project = readProjectPackages(cwd).map(declarationSource);
  const review = projectExtensionReview(cwd, [], project);
  // 未受信的目录不替它拉取:否则在刚克隆的仓库里更新一次就会下载仓库指定的来源。
  const decision =
    review &&
    projectReviewDecision(review, { projectTrust: loadConfig().config.defaults?.projectTrust });
  const trusted = !review || decision === "trust";
  if (decision === "ask") console.log(untrustedProjectNotice(cwd));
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
      const { root, changed, before } = installPackage(parsePackageSource(text, cwd), {
        update: true,
      });
      console.log(`${text}: ${changed ? "updated" : "unchanged"}`);
      const notes = changed ? changelogSince(root, before) : "";
      if (notes) console.log(notes.replace(/^/gm, "  "));
    } catch (error) {
      ok = false;
      console.error(`${text}: ${errorMessage(error)}`);
    }
  }
  return ok;
}

/** 主题的查找来源:用户目录、已受信项目的 .clarook/themes、用户声明的包,靠前的优先。项目声明的包带来的主题不提供。 */
export function themeSources(
  declarations: readonly PackageDeclaration[] | undefined,
  home = clarookHome(),
  cwd?: string,
  choice?: ProjectTrustChoice,
): string[] {
  return labelledThemeSources(declarations, home, cwd, choice).map((source) => source.path);
}

/** 同一份查找来源,带上给人看的来源名:user、project、package 加包的来源。 */
export function labelledThemeSources(
  declarations: readonly PackageDeclaration[] | undefined,
  home = clarookHome(),
  cwd?: string,
  choice?: ProjectTrustChoice,
): { path: string; label: string }[] {
  return [
    { path: join(home, "themes"), label: "user" },
    // 目录许可是持久的:已经受信的项目在启动选主题时就能提供它的主题;--trust 等本次选择同样算数。
    ...(cwd && projectDirectoryTrusted(cwd, choice)
      ? [{ path: join(cwd, ".clarook", "themes"), label: "project" }]
      : []),
    ...resolvePackages(declarations, home).packages.flatMap(({ source, resources }) =>
      resources.themes.map((path) => ({ path, label: `package ${source}` })),
    ),
  ];
}

/** 一次性试用的包装在这里,不进任何声明;目录结构与正式安装相同。 */
export const tryPackagesHome = (home = clarookHome()): string => join(home, "tmp");

/** 命令行 --extension 的值是包来源还是文件路径。本地目录仍按文件路径处理。 */
export const remotePackageSource = (text: string): boolean =>
  /^(npm:|git:|git@|(https?|ssh):\/\/)/.test(text.trim());

/**
 * 取得本次调用试用的包。每次启动和重载都对照来源;对照失败或离线时用缓存的那份,
 * 没有缓存就跳过这个包并留诊断。
 */
export function resolveTryPackages(
  sources: readonly string[],
  options: { home?: string; offline?: boolean } = {},
): ReturnType<typeof resolvePackages> {
  const home = tryPackagesHome(options.home);
  const diagnostics: ResourceDiagnostic[] = [];
  const ready: string[] = [];
  for (const text of sources) {
    try {
      const source = parsePackageSource(text);
      const cached = packageRoot(source, home);
      if (options.offline) {
        if (!cached) throw new Error("offline and no cached copy");
      } else
        try {
          installPackage(source, { home, update: true });
        } catch (error) {
          if (!cached) throw error;
          diagnostics.push({
            kind: "extension",
            path: text,
            message: `Package ${text} could not be checked, using the cached copy: ${errorMessage(error)}`,
          });
        }
      ready.push(text);
    } catch (error) {
      diagnostics.push({
        kind: "extension",
        path: text,
        message: `Package ${text} was skipped: ${errorMessage(error)}`,
      });
    }
  }
  const resolved = resolvePackages(ready, home);
  return { packages: resolved.packages, diagnostics: [...diagnostics, ...resolved.diagnostics] };
}

/**
 * 一个目录里可能带来扩展代码的全部来源,以及它们共用的那份许可审核。只读路径,不执行任何模块。
 * 会话启动与命令行导出共用,保证两处对"哪些代码属于项目"的判断相同。
 */
export function scanProjectExtensions(
  cwd: string,
  options: Parameters<typeof discoverExtensions>[1],
) {
  const extensions = discoverExtensions(cwd, options);
  // 项目的包声明与系统提示词文件只在自动发现全开时参与;写坏的声明只留诊断,不挡住调用方。
  const automatic = (options.mode ?? "all") === "all";
  let declared: PackageDeclaration[] = [];
  let declaredError: string | undefined;
  try {
    declared = readProjectPackages(cwd);
  } catch (error) {
    declaredError = errorMessage(error);
  }
  const projectPackages = automatic ? declared : [];
  const projectPackagesError = automatic ? declaredError : undefined;
  const projectPrompts = automatic ? projectFiles(cwd) : [];
  /**
   * 项目 .mcp.json 的服务器由会话启动读出后传进来,一并进这份审核;导出不连 MCP,不传。
   * 自动发现没有全开、又没有服务器时不必问,/trust 除外(always)。
   * 要问就写全受信之后这个项目能带来的东西,不看此刻的发现方式:受信之后项目设置可以把它改回全部,也可以点名别处的文件。
   */
  const review = (
    mcp?: ProjectExtensionReview["mcp"],
    always = false,
  ): ProjectExtensionReview | undefined => {
    if (!automatic && !always && !mcp?.servers.length) return undefined;
    const named = projectSettingsExtensions(cwd, options.entryCwd ?? cwd);
    const found = automatic
      ? extensions
      : discoverExtensions(cwd, { ...options, mode: "all", explicit: [] });
    const paths = found.items.filter(({ source }) => source === "project").map(({ path }) => path);
    return (
      projectExtensionReview(
        cwd,
        [...new Set([...paths, ...named])].map((path) => ({ path, source: "project" })),
        declared.map((each) => (typeof each === "string" ? each : each.source)),
        projectFiles(cwd),
        mcp,
      ) ?? (always ? emptyProjectReview(cwd) : undefined)
    );
  };
  return { extensions, projectPackages, projectPackagesError, projectPrompts, review };
}

/** 许可确定之后要导入的扩展文件:目录候选在前,包带来的入口排在其后,同一文件不重复导入。 */
export function selectExtensions(
  candidates: readonly ExtensionCandidate[],
  packages: readonly { resources: { extensions: readonly string[] } }[],
  useProject: boolean,
): ExtensionCandidate[] {
  const selected = candidates.filter((candidate) => useProject || candidate.source !== "project");
  for (const path of packages.flatMap(({ resources }) => resources.extensions))
    if (!selected.some((candidate) => candidate.path === path))
      selected.push({ path, source: "package" });
  return selected;
}
