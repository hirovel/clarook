// 系统指令资源发现与分段构造。来源由 CLI 读取,段身份与正文一起入日志,全文由内核统一渲染。
// 哪几段、什么顺序、放 system 还是首条 user 消息,由配置或预设决定。
// 调查共识直接采用:项目指令文件按目录层级根在前、cwd 在后拼接;向上搜索止于 git 根;总预算加降级;替换与追加并存。
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { release, type } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { clarookHome, type PromptSectionName, type SkillsConfig } from "../src/config.js";
import { estimateTokens } from "../src/context.js";
import type { Skill } from "../src/resource-types.js";
import { DEFAULT_SKILL_SOURCES, parseSkillSources } from "../src/settings.js";
import type { SystemSection } from "../src/system-prompt.js";
import { parseFrontmatter } from "./frontmatter.js";
import { headBranch } from "./git-head.js";
import { absent, type IgnoreRules, ignored, readIgnoreRules } from "./ignore-files.js";
import type { ResourceDiagnostic, ResourceDiscovery } from "./resource-discovery.js";
import { inside } from "./tools/fs.js";
import { splitMemory } from "./tools/memory.js";

export type PromptSection = {
  /** 段名,检视与文档用。 */
  name: string;
  text: string;
  /** 来源(文件路径等),只给人看。 */
  source?: string;
};

export const DEFAULT_SECTION_ORDER: PromptSectionName[] = [
  "role",
  "env",
  "instructions",
  "memory",
  "skills",
  "append",
];

export const SECTION_LABELS: Record<PromptSectionName, string> = {
  role: "Role and rules",
  env: "Environment",
  instructions: "Project instructions",
  memory: "Memory",
  skills: "Skills",
  append: "Appended",
};

export type { Skill } from "../src/resource-types.js";

/** 准备文本的体积,不代表会话中编辑后的正文或实际请求占用。 */
export function skillSizeHint(skill: Skill): string {
  return `Description ~${estimateTokens(skill.description)} tok · body ${Array.from(skill.body).length} chars (~${estimateTokens(skill.body)} tok)`;
}

/** 解析 SKILL.md;没有 name 就用目录名。 */
export function parseSkill(path: string, raw: string): Skill;
export function parseSkill(
  path: string,
  raw: string,
  requireDeclaration: boolean,
): Skill | undefined;
export function parseSkill(
  path: string,
  raw: string,
  requireDeclaration = false,
): Skill | undefined {
  const dir = dirname(path);
  try {
    const { metadata, body } = parseFrontmatter(raw);
    const field = (key: string): string | undefined => {
      const value = metadata[key];
      if (value == null) return undefined;
      if (typeof value !== "string") throw new Error(`${key} must be a string.`);
      return value.trim();
    };
    const name = field("name");
    const description = field("description");
    // 只有目录枚举得到的散文件需要声明用途，普通说明不应占用目录名。
    if (requireDeclaration && !name && !description) return undefined;
    const manual = metadata["disable-model-invocation"];
    if (manual != null && typeof manual !== "boolean")
      throw new Error("disable-model-invocation must be a YAML boolean (true or false).");
    const hint = field("argument-hint");
    return {
      name: name || basename(dir),
      description: description || "",
      path,
      dir,
      body: body.trim(),
      disableModelInvocation: manual === true,
      ...(hint && { argumentHint: hint }),
    };
  } catch (error) {
    throw new Error(`Invalid skill ${path}: ${(error as Error).message}`, { cause: error });
  }
}

/** 项目里的文件跟随链接后是否仍在项目根之内。仓库能带着指向 /proc/self/environ 或用户密钥的链接来,这类文件不读。 */
export function staysInside(root: string, path: string): boolean {
  try {
    return inside(realpathSync(root), realpathSync(path));
  } catch {
    return false;
  }
}

/**
 * 技能发现:用户级 ~/.clarook/skills、~/.agents/skills 与 ~/.claude/skills,项目级 <git 根>/.clarook/skills、
 * 从工作目录到 git 根每一级的 .agents/skills 与 <git 根>/.claude/skills;内置来源可关闭,自定义路径按保存顺序添加。
 * project-agents 一个名字对应多行,同名的行共用一个开关。
 * 每个目录下 <名>/SKILL.md;没有 SKILL.md 的子目录往下找,每条分支到第一个 SKILL.md 为止;同名以先发现的为准。
 */
export function skillSources(
  cwd: string,
  opts: { home?: string; root?: string; sources?: SkillsConfig["sources"] } = {},
): { name: string; path: string; enabled: boolean; project: boolean }[] {
  const home = opts.home ?? clarookHome();
  const root = resolve(opts.root ?? findGitRoot(cwd) ?? cwd);
  // 用户级 .claude/skills 取 clarook 用户目录的同级(~/.clarook 与 ~/.claude 同在家目录);
  // 测试用临时 home(或 CLAROOK_HOME)时就不会漏到真机目录。
  const userClaude = join(dirname(home), ".claude", "skills");
  // Agent Skills 约定的用户级位置,与项目级 .agents/skills 对应。
  const userAgents = join(dirname(home), ".agents", "skills");
  const start = resolve(cwd);
  const builtin: Record<string, string[]> = {
    "user-clarook": [join(home, "skills")],
    "user-agents": [userAgents],
    "user-claude": [userClaude],
    "project-clarook": [join(root, ".clarook", "skills")],
    // 照 pi 的 collectAncestorAgentsSkillDirs:从工作目录逐级到仓库根,近的在前;与用户级相同的那一级去掉。
    // 不在仓库里时根就是工作目录,不往上走(与指令文件一致)。
    "project-agents": (inside(root, start) ? directoryLevels(start, root) : [root])
      .map((level) => join(level, ".agents", "skills"))
      .filter((path) => path !== userAgents),
    "project-claude": [join(root, ".claude", "skills")],
  };
  return Object.entries(parseSkillSources(opts.sources ?? DEFAULT_SKILL_SOURCES)).flatMap(
    ([name, enabled]) =>
      (Object.hasOwn(builtin, name)
        ? (builtin[name] as string[])
        : [
            name.startsWith("~/") || name.startsWith("~\\")
              ? resolve(dirname(home), name.slice(2))
              : resolve(root, name),
          ]
      ).map((path) => ({
        name,
        path,
        enabled: enabled === "on",
        // 项目里的来源:内置的 project-*,以及相对项目根写的自定义路径。
        project: Object.hasOwn(builtin, name)
          ? name.startsWith("project-")
          : !isAbsolute(name) && !name.startsWith("~"),
      })),
  );
}

export function skillDirectories(
  cwd: string,
  opts: { home?: string; root?: string; sources?: SkillsConfig["sources"] } = {},
): string[] {
  return [
    ...new Set(
      skillSources(cwd, opts)
        .filter((s) => s.enabled)
        .map((s) => s.path),
    ),
  ];
}

export function discoverSkills(
  cwd: string,
  opts: {
    home?: string;
    root?: string;
    sources?: SkillsConfig["sources"];
  } = {},
): ResourceDiscovery<Skill> {
  const diagnostics: ResourceDiagnostic[] = [];
  const byName = new Map<string, Skill>();
  const projectRoot = opts.root ?? findGitRoot(cwd) ?? resolve(cwd);
  const projectSources = new Set(
    skillSources(cwd, opts)
      .filter((source) => source.project)
      .map((source) => source.path),
  );
  for (const dir of skillDirectories(cwd, opts)) {
    let names: string[];
    try {
      if (!statSync(dir).isDirectory()) throw new Error("Expected a directory.");
      names = readdirSync(dir).sort();
    } catch (error) {
      if (absent(error)) continue;
      diagnostics.push({
        kind: "skill",
        path: dir,
        message: `Skipped skill directory ${dir}: ${(error as Error).message}`,
      });
      continue;
    }
    // 照 pi 的 loadSkillsFromDir(core/skills.ts):有 SKILL.md 的目录就是一个技能,不再往下;
    // 没有的往下找,跳过隐藏目录与 node_modules。同一真实目录只进一次,目录链接成环时不打转。
    const visited = new Set<string>();
    // 项目里的技能目录:跟随链接后必须仍在项目根之内。真实路径只在根上和遇到链接时解析,普通子目录
    // 由上一层的真实路径拼出:逐层解析一次要逐段查到根,目录很深时总代价按深度的三次方长。
    // 两侧都走系统解析,比较才成立。
    let dirReal: string;
    let projectReal: string | undefined;
    try {
      dirReal = realpathSync.native(dir);
    } catch {
      continue;
    }
    try {
      const root = realpathSync.native(projectRoot);
      if (inside(root, dirReal)) projectReal = root;
      else if (projectSources.has(dir)) {
        // 项目里的来源目录自己(或它上面的 .agents)是指到项目外的链接:里面的文件都在项目外,整个不读。
        diagnostics.push({
          kind: "skill",
          path: dir,
          message: `Skipped skill directory ${dir}: it is a link that points outside the project.`,
        });
        continue;
      }
    } catch {}
    // 照 pi:每进一层先加这一层的忽略文件,子目录与 SKILL.md 按从来源目录到当前层的规则判断。
    // 只看来源目录里面的忽略文件,仓库根的 .gitignore 不管技能发现。
    const rulesOf = (directory: string) =>
      readIgnoreRules(directory, (path, error) =>
        diagnostics.push({
          kind: "skill",
          path,
          message: `Could not read ignore file ${path}: ${(error as Error).message}`,
        }),
      );
    const walk = (
      parent: string,
      parentReal: string,
      entries: string[],
      top: boolean,
      rules: readonly IgnoreRules[],
    ): void => {
      for (const name of entries) {
        const skipped = name.startsWith(".") || name === "node_modules";
        if (!top && skipped) continue;
        const sub = join(parent, name);
        if (ignored(sub, true, rules)) continue;
        const file = join(sub, "SKILL.md");
        let own: IgnoreRules | undefined;
        try {
          if (!statSync(file).isFile()) throw new Error("Expected a file.");
          own = rulesOf(sub);
          if (ignored(file, false, [...rules, own])) {
            if (!skipped) descend(sub, join(parentReal, name), rules, own);
            continue;
          }
          if (projectReal && !inside(projectReal, realpathSync.native(file)))
            throw new Error("The file is a link that points outside the project.");
          const s = parseSkill(file, readFileSync(file, "utf8"));
          const existing = byName.get(s.name);
          if (existing) {
            // 同一个文件经链接再到一次不是重名(照 pi:同一真实路径只收一次),不报。
            if (realpathSync.native(existing.path) === realpathSync.native(file)) continue;
            diagnostics.push({
              kind: "skill",
              path: file,
              message: `Skipped duplicate skill "${s.name}" at ${file}; using ${existing.path}.`,
              collision: { name: s.name, winnerPath: existing.path, loserPath: file },
            });
            continue;
          }
          byName.set(s.name, s);
        } catch (error) {
          if (!absent(error)) {
            diagnostics.push({
              kind: "skill",
              path: file,
              message: `Skipped skill ${file}: ${(error as Error).message}`,
            });
            continue;
          }
          // 顶层的隐藏目录自己是技能时照常登记,但不往里找:.git 和依赖包里的 SKILL.md 不算。
          if (!skipped) descend(sub, join(parentReal, name), rules, own);
        }
      }
    };
    const descend = (
      sub: string,
      lexical: string,
      rules: readonly IgnoreRules[],
      own?: IgnoreRules,
    ) => {
      let children: string[];
      let real = lexical;
      try {
        if (!statSync(sub).isDirectory()) return;
        if (lstatSync(sub).isSymbolicLink()) real = realpathSync.native(sub);
        if (visited.has(real)) return;
        visited.add(real);
        // 项目里的子目录同样不能经链接走到项目之外。
        if (projectReal && !inside(projectReal, real)) return;
        children = readdirSync(sub).sort();
      } catch {
        return;
      }
      walk(sub, real, children, false, [...rules, own ?? rulesOf(sub)]);
    };
    visited.add(dirReal);
    walk(dir, dirReal, names, true, [rulesOf(dir)]);
  }
  return { items: [...byName.values()], diagnostics };
}

/** 系统提示词里的技能清单:只放名字、描述、路径;只许用户触发的技能不列。 */
export function automaticSkills(skills: readonly Skill[], config: SkillsConfig = {}): Skill[] {
  // 缺省让模型自己选:各家 harness 都把技能目录给模型,手动模式要明确设置。
  if ((config.mode ?? "auto") !== "auto") return [];
  const include = config.include ?? "all";
  return skills.filter(
    (s) => !s.disableModelInvocation && (include === "all" || include.includes(s.name)),
  );
}

export function skillsSection(
  skills: readonly Skill[],
  config: SkillsConfig = {},
): PromptSection | undefined {
  // 专用工具在自己的描述里列目录,避免两处重复占用上下文。
  if (config.load === "tool") return undefined;
  const listed = automaticSkills(skills, config);
  if (listed.length === 0) return undefined;
  const lines = listed.map((s) => `- ${s.name}: ${s.description || "(no description)"}  ${s.path}`);
  return {
    name: SECTION_LABELS.skills,
    text: `# Skills\nUse a skill when it matches the task: read its SKILL.md with the read tool first, then follow it. Relative paths inside a skill are relative to its directory.\n${lines.join("\n")}`,
    source: listed.map((s) => s.path).join(", "),
  };
}

/**
 * 技能正文与本次要求组成一条消息,正文不做模板替换,用户要求不依赖占位符。
 * 消息头说明来源与目录;同一份文本用于用户触发和模型加载,落盘后可完整检视。
 */
export function expandSkill(skill: Skill, argText: string): string {
  const instructions = `Skill "${skill.name}" (${skill.path}; relative paths are relative to ${skill.dir}):\n\n${skill.body}`;
  return argText.trim() ? `${instructions}\n\nUser request:\n${argText}` : instructions;
}

/** 从 start 逐级到 root(含两端),近的在前;start 不在 root 之内时一直到文件系统根。 */
function directoryLevels(start: string, root: string): string[] {
  const levels: string[] = [];
  for (let cur = start; ; ) {
    levels.push(cur);
    const parent = dirname(cur);
    if (cur === root || parent === cur) return levels;
    cur = parent;
  }
}

/** 从 dir 向上找含 .git 的目录;找不到返回 undefined。 */
export function findGitRoot(dir: string): string | undefined {
  let cur = resolve(dir);
  while (true) {
    if (existsSync(join(cur, ".git"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/**
 * 有 python3、没有 python(多数新 Linux 发行版与 macOS)。模型常先试 python,白费一次请求;
 * 155 份跑分会话里有 18 份如此。只查 PATH,不启动进程;两个都有或都没有时不说。
 */
function onlyPython3(path: string | undefined): boolean {
  if (process.platform === "win32") return false;
  const dirs = (path ?? "").split(delimiter).filter(isAbsolute);
  const has = (name: string) => dirs.some((dir) => existsSync(join(dir, name)));
  return has("python3") && !has("python");
}

/**
 * 环境事实:OS、shell、日期、git 分支与是否干净。字段都是事实,不含规则。
 * 这些内容每个会话、每天都可能不同,所以不进系统提示词:按前缀缓存的供应商从第一处不同起全部不命中,
 * 放在系统提示词里会让它后面的工具定义也无法跨会话复用。它随会话目录消息发出,排在工具定义之后。
 * 工作目录由目录消息自己说明,这里不重复。
 */
export function environmentFacts(
  cwd: string,
  opts: { now?: Date; env?: NodeJS.ProcessEnv; git?: boolean } = {},
): string {
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;
  const shell = env.SHELL ?? env.ComSpec ?? "unknown";
  const lines = [
    `os: ${type()} ${release()}`,
    `host shell: ${shell}; built-in bash tool executes Bash commands`,
    `date: ${now.toISOString().slice(0, 10)}`,
  ];
  if (onlyPython3(env.PATH))
    lines.push("python: only `python3` is installed, there is no `python`");
  if (opts.git !== false) {
    const root = findGitRoot(cwd);
    if (root) {
      // 这里不启动 git:仓库配置能让 git status 运行任意程序(core.fsmonitor),而会话开头早于任何许可。
      // 分支名直接读 HEAD(链接工作树按 gitdir 读),与状态行同一份读取;游离 HEAD 不报。
      // 工作区是否干净由模型需要时自己查。
      const head = headBranch(root);
      const branch = head === "detached" ? undefined : head;
      lines.push(`git: repo root ${root}${branch ? `, branch ${branch}` : ""}`);
    } else {
      lines.push("git: not in a repository");
    }
  }
  return `# ${SECTION_LABELS.env}\n${lines.join("\n")}`;
}

/** 按段设置决定目录消息带不带环境事实;段列表里没有 env 就不带。 */
export function environmentFor(
  sections: readonly PromptSectionName[] = DEFAULT_SECTION_ORDER,
): (cwd: string) => string | undefined {
  return (cwd) => (sections.includes("env") ? environmentFacts(cwd) : undefined);
}

export type InstructionFile = {
  path: string;
  bytes: number;
  /** 超预算时被整份丢弃(先丢最宽泛的)。 */
  dropped?: boolean;
  /** 最具体的一份也超预算时被截到预算内。 */
  truncated?: boolean;
  /** 文件里记忆节的字节数(0 = 没有)。 */
  memoryBytes: number;
};

export type DiscoverOptions = {
  /** 全局指令文件所在目录;缺省 ~/.clarook。 */
  home?: string;
  /** 总预算(字节),缺省 32 KiB。 */
  budgetBytes?: number;
  /** 每目录按此顺序取第一个存在的。 */
  filenames?: string[];
  /** 向上搜索的边界;缺省 git 根,不在仓库内则只看 cwd。 */
  root?: string;
  /** 是否读 Claude Code 的用户级 CLAUDE.md(clarook 用户目录同级的 .claude 里);缺省不读,由启动参数决定。 */
  claudeInstructions?: boolean;
};

// 照 pi 的 resource-loader:AGENTS.override.md 排第一,只替换同目录的其他文件;
// 大写扩展名的同名文件也认,区分大小写的文件系统上才会是另一个文件。
const OVERRIDE_FILE = "AGENTS.override.md";
export const DEFAULT_INSTRUCTION_FILES = [
  OVERRIDE_FILE,
  "AGENTS.md",
  "AGENTS.MD",
  "CLAUDE.md",
  "CLAUDE.MD",
];
export const DEFAULT_INSTRUCTION_BUDGET = 32 * 1024;

/**
 * 发现项目指令文件:Claude Code 用户级 → 全局 → git 根 → … → cwd,每目录取一个。
 * 两份用户级文件来自不同目录,都读:Claude Code 那份是写给另一个工具的,算更宽泛的一层,排在前面,
 * 超预算时先丢;~/.clarook 里的那份在后,冲突时后读的更具体。同一真实文件只读一次。
 * 每个文件里由工具写入的记忆节被拆出来单独成段(记忆是否注入由调用方决定,缺省关)。
 * 预算:超限先丢最宽泛的(列表最前面的),只剩最后一份仍超限就截它。
 */
export function discoverProjectInstructions(
  cwd: string,
  opts: DiscoverOptions = {},
): { section?: PromptSection; memory?: PromptSection; files: InstructionFile[] } {
  const filenames = opts.filenames ?? DEFAULT_INSTRUCTION_FILES;
  const budget = opts.budgetBytes ?? DEFAULT_INSTRUCTION_BUDGET;
  const home = opts.home ?? clarookHome();
  const start = resolve(cwd);
  const root = opts.root ? resolve(opts.root) : (findGitRoot(start) ?? start);

  const dirs = directoryLevels(start, root).reverse();

  const candidates: {
    path: string;
    content: string;
    memory: string | undefined;
    /** 记忆节来自另一份文件(override 同目录的 AGENTS.md)时的路径。 */
    memoryPath?: string;
  }[] = [];
  const seen = new Map<string, (typeof candidates)[number]>();
  // Windows 编辑器常在开头写 BOM;不去掉它会算进字节预算。
  const read = (path: string) => splitMemory(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  // within:项目目录里的指令文件必须在项目根之内(跟随链接后);用户目录里的文件是用户自己的,不限。
  const pick = (dir: string, names = filenames, within?: string) => {
    for (const name of names) {
      const p = join(dir, name);
      if (existsSync(p) && statSync(p).isFile()) {
        if (within && !staysInside(within, p)) continue;
        const real = realpathSync(p);
        const earlier = seen.get(real);
        // 同一真实文件只读一次,但按后读到的位置排:~/.claude/CLAUDE.md 链到 ~/.clarook/AGENTS.md 时,
        // 它按 Clarook 那份的层级排,超预算时不会最先被丢。
        if (earlier) {
          candidates.splice(candidates.indexOf(earlier), 1);
          candidates.push({ ...earlier, path: p });
          seen.set(real, candidates.at(-1) as (typeof candidates)[number]);
          return;
        }
        const split = read(p);
        const candidate: (typeof candidates)[number] = {
          path: p,
          content: split.rest,
          memory: split.memory,
        };
        // override 只替换同目录的正文;remember 写进同目录的 AGENTS.md,那份的记忆节照读,正文不读。
        const agents = join(dir, "AGENTS.md");
        if (
          name === OVERRIDE_FILE &&
          existsSync(agents) &&
          statSync(agents).isFile() &&
          (!within || staysInside(within, agents))
        ) {
          // 这份 AGENTS.md 若是指到已读文件的链接(例如上级的 AGENTS.md),记忆节已经在了,不再接一份。
          const memory = seen.has(realpathSync(agents)) ? undefined : read(agents).memory;
          if (memory) Object.assign(candidate, { memory, memoryPath: agents });
        }
        candidates.push(candidate);
        seen.set(real, candidate);
        return;
      }
    }
  };
  // Claude Code 的用户目录与 clarook 用户目录同级(~/.claude 与 ~/.clarook);测试的临时 home 不会漏到真机。
  // 那里只认 CLAUDE.md;正文里的 @path 引用不展开,原样当文本。
  if (opts.claudeInstructions) pick(join(dirname(home), ".claude"), ["CLAUDE.md"]);
  pick(home);
  for (const d of dirs) if (d !== home) pick(d, filenames, root);

  const files: InstructionFile[] = candidates.map((c) => ({
    path: c.path,
    bytes: Buffer.byteLength(c.content, "utf8"),
    memoryBytes: c.memory ? Buffer.byteLength(c.memory, "utf8") : 0,
  }));
  const withMemory = candidates.filter((c) => c.memory);
  const memory: PromptSection | undefined =
    withMemory.length > 0
      ? {
          name: SECTION_LABELS.memory,
          text: withMemory
            .map((c) => `# Memory ${c.memoryPath ?? c.path}\n${c.memory}`)
            .join("\n\n"),
          source: withMemory.map((c) => c.memoryPath ?? c.path).join(", "),
        }
      : undefined;

  const kept = candidates
    .filter((c) => c.content.trim())
    .map((c) => ({ ...c, meta: files.find((f) => f.path === c.path) as InstructionFile }));
  let total = kept.reduce((n, k) => n + k.meta.bytes, 0);
  while (total > budget && kept.length > 1) {
    const dropped = kept.shift() as (typeof kept)[number];
    dropped.meta.dropped = true;
    total -= dropped.meta.bytes;
  }
  const last = kept[0];
  if (last && kept.length === 1 && last.meta.bytes > budget) {
    last.content = `${Buffer.from(last.content, "utf8").subarray(0, budget).toString("utf8")}\n[truncated to ${budget} bytes]`;
    last.meta.truncated = true;
  }
  const out: { section?: PromptSection; memory?: PromptSection; files: InstructionFile[] } = {
    files,
    ...(memory && { memory }),
  };
  if (kept.length === 0) return out;
  const text = kept
    .map((k) => `# Project instructions ${k.path}\n${k.content.trim()}`)
    .join("\n\n");
  out.section = {
    name: SECTION_LABELS.instructions,
    text,
    source: kept.map((k) => k.path).join(", "),
  };
  return out;
}

export type BuildPromptOptions = {
  /** 角色与规则(固定段)。 */
  base: string;
  cwd: string;
  /** 整段替换:给了就只剩它(加追加段),不带环境与项目指令。 */
  replace?: string;
  /** 追加段,放在最后。 */
  append?: string;
  /** 要哪几段、什么顺序;缺省 角色 → 项目指令 → 记忆 → 技能 → 追加。env 不进系统提示词,只决定目录消息带不带环境事实。 */
  sections?: PromptSectionName[];
  /** 记忆段是否注入(缺省关:没打开就连读都不读)。 */
  memory?: boolean;
  /** 项目指令与记忆放 system 还是首条 user 消息。缺省 system。 */
  instructionsAs?: "system" | "user";
  skills?: SkillsConfig;
  /** 来源装配交入同次发现结果;正文生成不再次扫描技能。 */
  catalog?: readonly Skill[];
  discover?: DiscoverOptions;
};

export type BuiltPrompt = {
  /** 段本身就是会话事实;全文由统一渲染函数派生。 */
  sections: SystemSection[];
  /** 改放首条 user 消息的段(instructionsAs = user 时的项目指令与记忆)。 */
  preamble: PromptSection[];
  files: InstructionFile[];
};

export function buildSystemPrompt(opts: BuildPromptOptions): BuiltPrompt {
  const order = opts.sections ?? DEFAULT_SECTION_ORDER;
  const part = (id: string, section: PromptSection): SystemSection => ({
    id,
    ...section,
    text: section.text.trim(),
    enabled: true,
  });
  // 初稿只消费来源装配的目录,不会从磁盘再生成另一份技能结果。
  const skills = order.includes("skills")
    ? skillsSection(opts.catalog ?? [], opts.skills)
    : undefined;
  if (opts.replace !== undefined) {
    return {
      sections: [
        part("custom", { name: "Custom", text: opts.replace }),
        ...(skills ? [part("skills", skills)] : []),
        ...(opts.append
          ? [part("append", { name: SECTION_LABELS.append, text: opts.append })]
          : []),
      ],
      preamble: [],
      files: [],
    };
  }
  const project = discoverProjectInstructions(opts.cwd, opts.discover);
  const available: Partial<Record<PromptSectionName, PromptSection>> = {
    role: { name: SECTION_LABELS.role, text: opts.base },
    ...(project.section && { instructions: project.section }),
    ...(opts.memory && project.memory && { memory: project.memory }),
    ...(skills && { skills }),
    ...(opts.append && { append: { name: SECTION_LABELS.append, text: opts.append } }),
  };
  const toUser = opts.instructionsAs === "user";
  const sections: SystemSection[] = [];
  const preamble: PromptSection[] = [];
  for (const name of new Set(order)) {
    const s = available[name];
    if (!s) continue;
    if (toUser && (name === "instructions" || name === "memory")) preamble.push(s);
    else sections.push(part(name, s));
  }
  return { sections, preamble, files: project.files };
}
