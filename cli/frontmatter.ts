import { parse } from "yaml";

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
