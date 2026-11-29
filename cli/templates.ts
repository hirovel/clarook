// 提示词模板:一个 .md 文件就是一条斜杠命令。用户级在 ~/.clarook/prompts,项目级在 <git 根>/.clarook/prompts。
// 正文里 $ARGUMENTS / $@ 是全部参数,$1..$9 是按空格切分的第 n 个;可选 frontmatter 只认 description。
// Claude Code 的命令文件(~/.claude/commands 与项目的 .claude/commands)按它自己的参数写法展开,
// 子目录按 Claude Code 的规则命名为 目录:名;正文里的 !`命令` 与 @文件 不执行、不附加,原样留在正文里。
// 展开结果作为普通用户消息进日志,与手打的一样落盘、上屏。
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { clarookHome } from "../src/config.js";
import type { PromptTemplate } from "../src/resource-types.js";
import { fileRefs } from "./attachments.js";
import { parseFrontmatter } from "./frontmatter.js";
import { findGitRoot } from "./prompt.js";
import type { ResourceDiagnostic, ResourceDiscovery } from "./resource-discovery.js";

export type { PromptTemplate } from "../src/resource-types.js";

/** Claude Code 命令文件里会被读取的 frontmatter 字段;其余字段只在 /resources 里列为未支持。 */
const CLAUDE_FIELDS = new Set(["description"]);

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
    return {
      template: { name, description: description || `template ${name}`, body: body.trim(), path },
      metadata,
    };
  } catch (error) {
    throw new Error(`Invalid template ${path}: ${(error as Error).message}`, { cause: error });
  }
}

type TemplateDir = { path: string; claude: boolean };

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
  /** 列出一个目录下的 .md 文件;Claude Code 目录递归,名字是相对路径以 : 相连。 */
  const list = (dir: string, recurse: boolean, prefix: string): [string, string][] => {
    let names: string[];
    try {
      if (!statSync(dir).isDirectory()) throw new Error("Expected a directory.");
      // 同一真实目录只读一次:CLAROOK_HOME 放在项目里或符号链接成环时不重复、不死循环。
      const real = realpathSync(dir);
      if (seenDirs.has(real)) return [];
      seenDirs.add(real);
      names = readdirSync(dir).sort();
    } catch (error) {
      if (!absent(error))
        diagnostics.push({
          kind: "template",
          path: dir,
          message: `Skipped template directory ${dir}: ${(error as Error).message}`,
        });
      return [];
    }
    return names.flatMap((f): [string, string][] => {
      const p = join(dir, f);
      if (/\.md$/i.test(f)) return [[p, `${prefix}${f.replace(/\.md$/i, "")}`]];
      if (!recurse || f.startsWith(".")) return [];
      try {
        if (!statSync(p).isDirectory()) return [];
      } catch {
        return [];
      }
      return list(p, true, `${prefix}${f}:`);
    });
  };
  for (const dir of dirs) {
    for (const [p, name] of list(dir.path, dir.claude, "")) {
      try {
        if (!statSync(p).isFile()) throw new Error("Expected a file.");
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
        diagnostics.push({
          kind: "template",
          path: p,
          message: `Skipped template ${p}: ${(error as Error).message}`,
        });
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
  // 单次替换只解释模板里的占位符,不再次解释插入的用户文本。
  return t.body.replace(/\$ARGUMENTS|\$@|\$(\d)/g, (_, n: string | undefined) =>
    n === undefined ? all : (args[Number(n) - 1] ?? ""),
  );
}
