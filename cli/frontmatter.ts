import { createRequire } from "node:module";

// YAML 解析器加载要几十毫秒,没有带文件头的资源时用不上;第一次遇到文件头才加载。
let parseYaml: ((source: string) => unknown) | undefined;
function parse(source: string): unknown {
  parseYaml ??= (createRequire(import.meta.url)("yaml") as typeof import("yaml")).parse;
  return parseYaml(source);
}

/** 只解释文件头与YAML;各类资源保留自己的字段规则和路径诊断。 */
export function parseFrontmatter(raw: string): {
  metadata: Record<string, unknown>;
  body: string;
} {
  const start = raw.match(/^\uFEFF?---[ \t]*\r?\n/);
  if (!start) return { metadata: {}, body: raw };
  const rest = raw.slice(start[0].length);
  const end = rest.match(/^---[ \t]*(?:\r?\n|$)/m);
  if (!end) throw new Error("Unclosed YAML frontmatter; expected a closing --- line.");
  const metadata: unknown = parse(rest.slice(0, end.index));
  if (metadata != null && (typeof metadata !== "object" || Array.isArray(metadata)))
    throw new Error("YAML frontmatter must be a mapping.");
  return {
    metadata: (metadata ?? {}) as Record<string, unknown>,
    body: rest.slice((end.index ?? 0) + end[0].length),
  };
}
