// BM25检索实现只保存一份,模型发现与脚本目录共享相同排名。
// 改编自pi1.5.0,固定来源与许可见THIRD_PARTY_NOTICES.md。
import type { Tool } from "./tools.js";

// 建分词器要十几毫秒,只有遇到非 ASCII 文本时才用得上。
let segmenter: Intl.Segmenter | undefined;
function wordSegmenter(): Intl.Segmenter {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
  return segmenter;
}
const stopWords = new Set(
  "a an and are as at be by for from in is it of on or that the this to with".split(" "),
);

function tokenize(text: string): string[] {
  const normalized = text
    .normalize("NFC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  const words = /^[a-z0-9 ]*$/.test(normalized)
    ? normalized.split(" ")
    : Array.from(wordSegmenter().segment(normalized), (part) =>
        part.isWordLike ? part.segment : "",
      );
  return words
    .filter((word) => word && !stopWords.has(word))
    .map((word) => {
      if (!/^[a-z0-9]+$/.test(word)) return word;
      if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
      if (word.length > 4 && /(ches|shes|sses|xes|zes)$/.test(word)) return word.slice(0, -2);
      if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
      return word;
    });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function localRef(ref: string, root: unknown): unknown {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return;
  try {
    let current = root;
    for (const part of decodeURIComponent(ref.slice(2)).split("/")) {
      const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
      if (!object(current) || !Object.hasOwn(current, key)) return;
      current = current[key];
    }
    return current;
  } catch {
    return;
  }
}

function schemaText(schema: unknown, root: unknown, parts: string[], seen: Set<unknown>): void {
  if (!object(schema)) return;
  if (typeof schema.$ref === "string") {
    const target = localRef(schema.$ref, root);
    if (object(target) && !seen.has(target)) {
      seen.add(target);
      schemaText(target, root, parts, seen);
    }
  }
  if (typeof schema.description === "string") parts.push(schema.description);
  if (object(schema.properties))
    for (const [name, property] of Object.entries(schema.properties)) {
      parts.push(name);
      schemaText(property, root, parts, seen);
    }
  schemaText(schema.items, root, parts, seen);
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants))
      for (const variant of variants) schemaText(variant, root, parts, seen);
  }
}

function indexTool(tool: Tool) {
  const parts = [tool.description];
  schemaText(tool.parameters, tool.parameters, parts, new Set([tool.parameters]));
  const counts = new Map<string, number>();
  for (const term of tokenize(parts.join(" "))) counts.set(term, (counts.get(term) ?? 0) + 1);
  const namespace = tool.namespace;
  return {
    tool,
    nameTerms: new Set(tokenize(tool.name)),
    localTerms: [...new Set(tokenize(tool.name.split("__").at(-1) ?? ""))],
    namespaceTerms: new Set(
      tokenize(
        namespace ? [namespace.name, namespace.description, namespace.instructions].join(" ") : "",
      ),
    ),
    counts,
    length: [...counts.values()].reduce((sum, count) => sum + count, 0),
  };
}

function normalizedName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_$]/g, "_");
}

export function rankToolSearch(query: string, tools: readonly Tool[], limit: number): Tool[] {
  const terms = new Set(tokenize(query));
  if (!terms.size || !tools.length) return [];
  const indexed = tools.map(indexTool);
  const average = indexed.reduce((sum, entry) => sum + entry.length, 0) / indexed.length || 1;
  const idf = new Map(
    [...terms].map((term) => {
      const frequency = indexed.filter(
        (entry) =>
          entry.nameTerms.has(term) || entry.namespaceTerms.has(term) || entry.counts.has(term),
      ).length;
      return [term, Math.log(1 + (indexed.length - frequency + 0.5) / (frequency + 0.5))];
    }),
  );
  const bonus = [...idf.values()].reduce((sum, value) => sum + value, 0);
  const exactQuery = normalizedName(query);
  return indexed
    .map((entry) => {
      const norm = 1.2 * (1 - 0.75 + (0.75 * entry.length) / average);
      let score = 0;
      let covered = 0;
      for (const term of terms) {
        const count = entry.counts.get(term) ?? 0;
        const weight =
          (entry.nameTerms.has(term) ? 3 : 0) +
          (entry.namespaceTerms.has(term) ? 0.5 : 0) +
          (count * 2.2) / (count + norm);
        if (weight > 0) covered++;
        score += (idf.get(term) ?? 0) * weight;
      }
      if (score && entry.localTerms.length && entry.localTerms.every((term) => terms.has(term)))
        score += bonus;
      const name = normalizedName(entry.tool.name);
      return {
        tool: entry.tool,
        score,
        covered,
        exact: name === exactQuery || name.endsWith(`__${exactQuery}`),
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => Number(b.exact) - Number(a.exact) || b.covered - a.covered || b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.tool);
}
