// 提示词模板:一个 .md 文件就是一条斜杠命令。用户级在 ~/.clarook/prompts,项目级在 <git 根>/.clarook/prompts。
// 正文里 $ARGUMENTS / $@ 是全部参数,$1..$9 是按空格切分的第 n 个;可选 frontmatter 只认 description。
// 展开结果作为普通用户消息进日志,与手打的一样落盘、上屏。
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { clarookHome } from "../src/config.js";
import type { PromptTemplate } from "../src/resource-types.js";
import { parseFrontmatter } from "./frontmatter.js";
import { findGitRoot } from "./prompt.js";
import type { ResourceDiagnostic, ResourceDiscovery } from "./resource-discovery.js";

export type { PromptTemplate } from "../src/resource-types.js";

export function parseTemplate(path: string, raw: string): PromptTemplate {
  const name = basename(path).replace(/\.md$/i, "");
  try {
    const { metadata, body } = parseFrontmatter(raw);
    const description = typeof metadata.description === "string" ? metadata.description.trim() : "";
    return { name, description: description || `template ${name}`, body: body.trim(), path };
  } catch (error) {
    throw new Error(`Invalid template ${path}: ${(error as Error).message}`, { cause: error });
  }
}

/** 发现顺序:用户级 → 项目级;同名以项目级为准。 */
export function discoverTemplates(
  cwd = process.cwd(),
  home = clarookHome(),
): ResourceDiscovery<PromptTemplate> {
  const root = findGitRoot(cwd) ?? cwd;
  const dirs = new Set([join(home, "prompts"), join(root, ".clarook", "prompts")]);
  const byName = new Map<string, PromptTemplate>();
  const absent = (error: unknown) => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  };
  const diagnostics: ResourceDiagnostic[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      if (!statSync(dir).isDirectory()) throw new Error("Expected a directory.");
      names = readdirSync(dir).sort();
    } catch (error) {
      if (absent(error)) continue;
      diagnostics.push({
        kind: "template",
        path: dir,
        message: `Skipped template directory ${dir}: ${(error as Error).message}`,
      });
      continue;
    }
    for (const f of names) {
      if (!/\.md$/i.test(f)) continue;
      const p = join(dir, f);
      try {
        if (!statSync(p).isFile()) throw new Error("Expected a file.");
        const t = parseTemplate(p, readFileSync(p, "utf8"));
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
  // 单次替换只解释模板里的占位符,不再次解释插入的用户文本。
  return t.body.replace(/\$ARGUMENTS|\$@|\$(\d)/g, (_, n: string | undefined) =>
    n === undefined ? argText.trim() : (args[Number(n) - 1] ?? ""),
  );
}
