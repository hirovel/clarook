// 按关键词给工具排序。模型的 tool_search 与脚本的 searchTools 用同一份,排名一致。
// 打分是 BM25(Robertson 与 Zaragoza,2009):正文按词频与长度算,名字和命名空间命中另加固定分。
import { resolvePointer } from "./json-pointer.js";
import type { Tool } from "./tools.js";

/** 词频饱和的快慢与长度归一的强弱,取 BM25 的常用值。 */
const SATURATION = 1.2;
const LENGTH_WEIGHT = 0.75;
const NAME_SCORE = 3;
/** 同一命名空间的工具共有这份文字,分不出它们,只给一点。 */
const NAMESPACE_SCORE = 0.5;

const STOP_WORDS = new Set(
  "a an and are as at be by for from in is it of on or that the this to with".split(" "),
);

/** 英文复数还原成单数,别的词原样。 */
function singular(word: string): string {
  if (!/^[a-z0-9]{4,}$/.test(word) || !word.endsWith("s") || word.endsWith("ss")) return word;
  if (word.length === 4) return word.slice(0, -1);
  if (word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  return word.replace(/(?<=ch|sh|ss|x|z)es$|s$/, "");
}

// 建分词器要十几毫秒,只有遇到非 ASCII 文本时才用得上。
let segmenter: Intl.Segmenter | undefined;

function terms(text: string): string[] {
  const spaced = text
    .normalize("NFC")
    // camelCase 与 HTTPServer 在词界断开。
    .replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ");
  let words = spaced.split(" ");
  if (/[^a-z0-9 ]/.test(spaced)) {
    segmenter ??= new Intl.Segmenter(undefined, { granularity: "word" });
    words = [...segmenter.segment(spaced)].flatMap((part) => (part.isWordLike ? part.segment : []));
  }
  return words.filter((word) => word && !STOP_WORDS.has(word)).map(singular);
}

/** 参数 schema 里给人看的文字:字段名与描述,跟随本地引用,每个节点只取一次。 */
function schemaWords(root: unknown): string[] {
  const found: string[] = [];
  const visited = new Set<unknown>();
  // 用列表而不是递归:MCP 服务器给的 schema 可以任意深。
  const queue = [root];
  while (queue.length) {
    const node = queue.pop();
    if (Array.isArray(node)) for (const child of node) queue.push(child);
    if (typeof node !== "object" || node === null || visited.has(node)) continue;
    visited.add(node);
    const schema = node as Record<string, unknown>;
    if (typeof schema.description === "string") found.push(schema.description);
    if (typeof schema.properties === "object" && schema.properties !== null)
      for (const [name, property] of Object.entries(schema.properties)) {
        found.push(name);
        queue.push(property);
      }
    if (typeof schema.$ref === "string") queue.push(resolvePointer(root, schema.$ref));
    queue.push(schema.items, schema.anyOf, schema.oneOf, schema.allOf);
  }
  return found;
}

function indexed(tool: Tool) {
  const body = terms([tool.description, ...schemaWords(tool.parameters)].join(" "));
  const counts = new Map<string, number>();
  for (const word of body) counts.set(word, (counts.get(word) ?? 0) + 1);
  const { name = "", description = "", instructions = "" } = tool.namespace ?? {};
  return {
    tool,
    counts,
    length: body.length,
    name: new Set(terms(tool.name)),
    /** `服务器__工具` 里工具自己的那一段。 */
    ownName: terms(tool.name.split("__").at(-1) ?? ""),
    namespace: new Set(terms(`${name} ${description} ${instructions}`)),
  };
}

const plainName = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/[^\w$]/g, "_");

/** 名字完全对上的在最前,其次命中的查询词多的,再按分数。一个词都不命中的不返回。 */
export function rankToolSearch(query: string, tools: readonly Tool[], limit: number): Tool[] {
  const wanted = new Set(terms(query));
  const index = tools.map(indexed);
  const averageLength = index.reduce((sum, { length }) => sum + length, 0) / index.length || 1;

  // 越少工具含有的词越能区分工具。
  const rarity = new Map<string, number>();
  for (const word of wanted) {
    const having = index.filter(
      ({ name, namespace, counts }) => name.has(word) || namespace.has(word) || counts.has(word),
    ).length;
    rarity.set(word, Math.log(1 + (index.length - having + 0.5) / (having + 0.5)));
  }
  const wholeName = [...rarity.values()].reduce((sum, value) => sum + value, 0);
  const asked = plainName(query);

  const ranked = index.flatMap(({ tool, counts, length, name, ownName, namespace }) => {
    const damping = SATURATION * (1 - LENGTH_WEIGHT + (LENGTH_WEIGHT * length) / averageLength);
    let hits = 0;
    let score = 0;
    for (const [word, weight] of rarity) {
      const count = counts.get(word) ?? 0;
      const matched =
        (count * (SATURATION + 1)) / (count + damping) +
        (name.has(word) ? NAME_SCORE : 0) +
        (namespace.has(word) ? NAMESPACE_SCORE : 0);
      if (matched) hits++;
      score += weight * matched;
    }
    if (!hits) return [];
    if (ownName.length && ownName.every((word) => wanted.has(word))) score += wholeName;
    const own = plainName(tool.name);
    return [{ tool, hits, score, exact: own === asked || own.endsWith(`__${asked}`) }];
  });
  ranked.sort((a, b) => Number(b.exact) - Number(a.exact) || b.hits - a.hits || b.score - a.score);
  return ranked.slice(0, limit).map(({ tool }) => tool);
}
