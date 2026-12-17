// 提示词模板:一个 .md 文件就是一条斜杠命令。用户级在 ~/.clarook/prompts,项目级在 <git 根>/.clarook/prompts。
// 正文里 $ARGUMENTS / $@ 是全部参数,$1..$9 是按空格切分的第 n 个;照 pi 另认 ${N:-默认}、${@:-默认}、${@:N}、${@:N:L}。
// 可选 frontmatter 认 description 与 argument-hint。
// Claude Code 的命令文件(~/.claude/commands 与项目的 .claude/commands)按它自己的参数写法展开,
// 子目录按 Claude Code 的规则命名为 目录:名;正文里的 !`命令` 与 @文件 不执行、不附加,原样留在正文里。
// 展开结果作为普通用户消息进日志,与手打的一样落盘、上屏。
import { type Dirent, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { clarookHome } from "../src/config.js";
import type { PromptTemplate } from "../src/resource-types.js";
import { fileRefs } from "./attachments.js";
import { parseFrontmatter } from "./frontmatter.js";
import { findGitRoot, staysInside } from "./prompt.js";
import type { ResourceDiagnostic, ResourceDiscovery } from "./resource-discovery.js";

export type { PromptTemplate } from "../src/resource-types.js";

/** Claude Code 命令文件里会被读取的 frontmatter 字段;其余字段只在 /resources 里列为未支持。 */
const CLAUDE_FIELDS = new Set(["description", "argument-hint"]);

/** Claude Code 命令目录:用户级取 clarook 用户目录的同级(测试的临时 home 不会漏到真机),项目级在 git 根。 */
export function claudeCommandDirs(
  cwd: string,
  home = clarookHome(),
): { user: string; project: string } {
  return {
    user: join(dirname(home), ".claude", "commands"),
    project: join(findGitRoot(cwd) ?? cwd, ".claude", "commands"),
  };
}

export function parseTemplate(path: string, raw: string): PromptTemplate {
  return parseWith(path, raw, basename(path).replace(/\.md$/i, "")).template;
}

/** Claude Code 命令文件:名字由相对路径决定;读不到的字段与正文写法记进 unsupported。 */
export function parseClaudeCommand(path: string, raw: string, name: string): PromptTemplate {
  const { template, metadata } = parseWith(path, raw, name);
  const unsupported = [
    ...Object.keys(metadata)
      .filter((key) => !CLAUDE_FIELDS.has(key))
      .map((key) => `frontmatter ${key} (ignored)`),
    ...(/(^|\s)!`|^```!/m.test(template.body) ? ["!`command` lines (not run)"] : []),
    ...(fileRefs(template.body).length ? ["@file references (not attached)"] : []),
  ];
  return { ...template, format: "claude-code", ...(unsupported.length && { unsupported }) };
}

function parseWith(
  path: string,
  raw: string,
  name: string,
): { template: PromptTemplate; metadata: Record<string, unknown> } {
  try {
    const { metadata, body } = parseFrontmatter(raw);
    const description = typeof metadata.description === "string" ? metadata.description.trim() : "";
    const hint =
      typeof metadata["argument-hint"] === "string" ? metadata["argument-hint"].trim() : "";
    return {
      template: {
        name,
        description: description || `template ${name}`,
        body: body.trim(),
        path,
        ...(hint && { argumentHint: hint }),
      },
      metadata,
    };
  } catch (error) {
    throw new Error(`Invalid template ${path}: ${(error as Error).message}`, { cause: error });
  }
}

type TemplateDir = { path: string; claude: boolean };

/** 单个模板文件的上限:模板整份进一条用户消息,256 KiB 已远超正常命令文件。 */
const MAX_TEMPLATE_BYTES = 256 * 1024;
/** 每个命令目录登记的模板数与 Claude Code 子目录层数上限;到了就停并记一条说明。 */
const MAX_TEMPLATE_FILES = 500;
const MAX_TEMPLATE_DEPTH = 8;

/**
 * 发现顺序(后发现的盖过先发现的):Claude Code 用户级 → Claude Code 项目级 → 用户级 → 项目级。
 * Clarook 自己的目录总在最后,同名时盖过 Claude Code 的命令;同一类里项目级盖过用户级。
 * 项目级与 .clarook/prompts 一样不经目录许可:模板是纯文本,只在用户输入 /名 时展开。
 */
export function discoverTemplates(
  cwd = process.cwd(),
  home = clarookHome(),
  /** 是否读 Claude Code 的命令目录;缺省不读,由启动参数决定。 */
  claude = false,
): ResourceDiscovery<PromptTemplate> {
  const root = findGitRoot(cwd) ?? cwd;
  const claudeDirs = claudeCommandDirs(cwd, home);
  const dirs: TemplateDir[] = [
    ...(claude
      ? [
          { path: claudeDirs.user, claude: true },
          { path: claudeDirs.project, claude: true },
        ]
      : []),
    { path: join(home, "prompts"), claude: false },
    { path: join(root, ".clarook", "prompts"), claude: false },
  ];
  const byName = new Map<string, PromptTemplate>();
  const absent = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  };
  const diagnostics: ResourceDiagnostic[] = [];
  const seenDirs = new Set<string>();
  const skip = (path: string, message: string) =>
    diagnostics.push({ kind: "template", path, message });
  /**
   * 列出一个目录下的 .md 文件;Claude Code 目录递归,名字是相对路径以 : 相连。
   * 只进真实子目录,不跟随目录链接;文件链接的真实位置要在这个命令目录之内:仓库放的 x → / 不会遍历整棵树,
   * review.md → ~/私密文件 不会在输入 /review 时把正文发给模型。每个命令目录最多 MAX_TEMPLATE_FILES 个、MAX_TEMPLATE_DEPTH 层。
   */
  const listRoot = (root: string, recurse: boolean): [string, string][] => {
    let rootReal: string;
    try {
      if (!statSync(root).isDirectory()) throw new Error("Expected a directory.");
      // 同一真实目录只读一次:CLAROOK_HOME 放在项目里时不重复。
      rootReal = realpathSync(root);
      if (seenDirs.has(rootReal)) return [];
      seenDirs.add(rootReal);
    } catch (error) {
      if (!absent(error))
        skip(root, `Skipped template directory ${root}: ${(error as Error).message}`);
      return [];
    }
    const found: [string, string][] = [];
    let capped = false;
    const walk = (dir: string, prefix: string, depth: number): void => {
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((x, y) =>
          x.name < y.name ? -1 : x.name > y.name ? 1 : 0,
        );
      } catch (error) {
        if (!absent(error))
          skip(dir, `Skipped template directory ${dir}: ${(error as Error).message}`);
        return;
      }
      for (const entry of entries) {
        if (capped) return;
        const p = join(dir, entry.name);
        if (/\.md$/i.test(entry.name)) {
          if (entry.isSymbolicLink() && !staysInside(rootReal, p)) {
            skip(p, `Skipped template ${p}: the link points outside ${root}.`);
            continue;
          }
          if (found.length >= MAX_TEMPLATE_FILES) {
            capped = true;
            skip(root, `Stopped reading ${root} after ${MAX_TEMPLATE_FILES} templates.`);
            return;
          }
          found.push([p, `${prefix}${entry.name.replace(/\.md$/i, "")}`]);
        } else if (recurse && !entry.name.startsWith(".") && entry.isDirectory()) {
          if (depth >= MAX_TEMPLATE_DEPTH)
            skip(p, `Skipped template directory ${p}: deeper than ${MAX_TEMPLATE_DEPTH} levels.`);
          else walk(p, `${prefix}${entry.name}:`, depth + 1);
        }
      }
    };
    walk(root, "", 1);
    return found;
  };
  for (const dir of dirs) {
    for (const [p, name] of listRoot(dir.path, dir.claude)) {
      try {
        const st = statSync(p);
        if (!st.isFile()) throw new Error("Expected a file.");
        if (st.size > MAX_TEMPLATE_BYTES)
          throw new Error(`larger than ${MAX_TEMPLATE_BYTES / 1024} KiB.`);
        const raw = readFileSync(p, "utf8");
        const t = dir.claude ? parseClaudeCommand(p, raw, name) : parseTemplate(p, raw);
        const existing = byName.get(t.name);
        if (existing)
          diagnostics.push({
            kind: "template",
            path: existing.path,
            message: `Skipped duplicate template "${t.name}" at ${existing.path}; using ${t.path}.`,
            collision: { name: t.name, winnerPath: t.path, loserPath: existing.path },
          });
        byName.set(t.name, t);
      } catch (error) {
        if (absent(error)) continue;
        skip(p, `Skipped template ${p}: ${(error as Error).message}`);
      }
    }
  }
  return { items: [...byName.values()], diagnostics };
}

/**
 * 参数切分:引号中的空格属于同一参数;@文件引用也保留完整路径。
 * 引号里可用反斜杠写出同种引号(`"say \"hi\""`、`'it\'s'`);单词中间的撇号(`doesn't`)不开启引号。
 */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /(@?)(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')|(\S+)/g;
  for (const m of s.matchAll(re)) {
    if (m[4] !== undefined) out.push(m[4]);
    else if (m[2] !== undefined) out.push(`${m[1] ?? ""}${m[2].replace(/\\"/g, '"')}`);
    else out.push(`${m[1] ?? ""}${(m[3] ?? "").replace(/\\'/g, "'")}`);
  }
  return out;
}

export function expandTemplate(t: PromptTemplate, argText: string): string {
  const args = splitArgs(argText);
  const all = argText.trim();
  if (t.format === "claude-code") {
    // Claude Code 的写法:$ARGUMENTS[N] 与 $N 从 0 起算,缺的位置参数原样保留,\$ 写字面美元符;
    // 正文没有占位符时参数以 ARGUMENTS: 一行附在末尾,不丢掉用户输入。
    let placeholder = false;
    const body = t.body.replace(
      /\\\$(?=ARGUMENTS|\d)|\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$(\d+)/g,
      (match, indexed: string | undefined, short: string | undefined) => {
        if (match.startsWith("\\")) return "$";
        placeholder = true;
        const n = indexed ?? short;
        return n === undefined ? all : (args[Number(n)] ?? match);
      },
    );
    return !placeholder && all ? `${body}\n\nARGUMENTS: ${all}` : body;
  }
  // 单次替换只解释模板里的占位符,不再次解释插入的用户文本与默认值。
  // 带花括号的写法照 pi 的 substituteArgs(core/prompt-templates.ts):${N:-默认} 与 ${@:-默认} 在参数为空时取默认,
  // ${@:N} 从第 N 个起的全部参数,${@:N:L} 从第 N 个起取 L 个(N 为 0 按 1 算)。
  return t.body.replace(
    /\$\{(\d+|@|ARGUMENTS):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$ARGUMENTS|\$@|\$(\d)/g,
    (
      _,
      target: string | undefined,
      fallback: string | undefined,
      from: string | undefined,
      count: string | undefined,
      n: string | undefined,
    ) => {
      if (target !== undefined) {
        const value = target === "@" || target === "ARGUMENTS" ? all : args[Number(target) - 1];
        return value || (fallback ?? "");
      }
      if (from !== undefined) {
        const start = Math.max(0, Number(from) - 1);
        const end = count === undefined ? undefined : start + Number(count);
        return args.slice(start, end).join(" ");
      }
      return n === undefined ? all : (args[Number(n) - 1] ?? "");
    },
  );
}
