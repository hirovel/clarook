// 把工具的 JSON Schema 写成 TypeScript 类型文字,模型照它写调用。
// 类型只作说明:看不懂或不支持的部分写 unknown,不猜;参数是否合法由宿主按原 schema 校验。
import type { CodemodeJsonSchema, CodemodeTool } from "./codemode-types.js";
import { resolvePointer } from "./json-pointer.js";

const MAX_INPUT_CHARS = 16_000;
const MAX_REF_EXPANSIONS = 32;
/** 更深的部分写 unknown。schema 可以来自 MCP 服务器,不能让它撑爆调用栈。 */
const MAX_DEPTH = 64;
const MAX_TAG_CHARS = 80;

type Schema = Record<string, unknown>;

const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const propertyKey = (name: string) =>
  /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
const indent = (text: string) => text.replaceAll("\n", "\n  ");
const textLines = (text: string) => text.trim().split(/\r\n|[\n\r\u2028\u2029]/);

// ---- 类型的合并 ----

/** 联合的各个成员;单一类型就是一个成员。成员自身已经是完整的类型文字。 */
type Members = string[];
const UNKNOWN: Members = ["unknown"];

function union(options: Members[]): Members {
  const members = new Set(options.flat());
  if (members.has("unknown")) return UNKNOWN;
  if (members.size > 1) members.delete("never");
  return members.size ? [...members] : ["never"];
}

function intersection(parts: Members[]): Members {
  const known = new Map(
    parts
      .filter((part) => !part.includes("unknown"))
      .map((part) => [part.join(" | "), part] as const),
  );
  const [first, ...others] = known.values();
  if (!first) return UNKNOWN;
  if (!others.length) return first;
  return [[...known].map(([text, part]) => (part.length > 1 ? `(${text})` : text)).join(" & ")];
}

function literal(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  if (!isSchema(value)) return JSON.stringify(value) ?? "unknown";
  const fields = Object.entries(value).map(
    ([key, item]) => `${propertyKey(key)}: ${literal(item)};`,
  );
  return fields.length ? `{ ${fields.join(" ")} }` : "{}";
}

// ---- 字段上方的约束标签 ----

const LOWER = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"];
const UPPER = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"];
const NUMERIC_TAGS = [
  ...["minimum", "exclusiveMinimum", "maximum", "exclusiveMaximum", "multipleOf"],
  ...["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"],
];

/** 草案 4 的 exclusiveMinimum: true 是 minimum 的修饰,换算成后来的数值写法。 */
function numericBounds(schema: Schema): Schema {
  const bounds = { ...schema };
  for (const [limit, exclusive] of [
    ["minimum", "exclusiveMinimum"],
    ["maximum", "exclusiveMaximum"],
  ] as const) {
    if (typeof schema[exclusive] !== "boolean") continue;
    delete bounds[exclusive];
    if (!schema[exclusive]) continue;
    bounds[exclusive] = schema[limit];
    delete bounds[limit];
  }
  return bounds;
}

const isNull = (schema: unknown) =>
  isSchema(schema) && (schema.type === "null" || ("const" in schema && schema.const === null));

/** 可空字段的约束常写在非 null 的那个分支里,与外层一起看。 */
function constraintSources(schema: Schema): Schema[] {
  const sources = [schema];
  for (const options of [list(schema.anyOf), list(schema.oneOf)]) {
    const [branch, ...rest] = options.filter((option) => !isNull(option));
    if (options.length > 1 && !rest.length && isSchema(branch)) sources.push(branch);
  }
  return sources.map(numericBounds);
}

function constraintTags(schema: Schema): string[] {
  const sources = constraintSources(schema);
  const values = (name: string) =>
    sources.map((source) => source[name]).filter((value) => value !== undefined);
  const tags: string[] = [];
  const types = values("type").flatMap((type) => (Array.isArray(type) ? type : [type]));
  if (types.includes("integer") && !types.includes("number")) tags.push("@integer");
  for (const name of NUMERIC_TAGS) {
    const numbers = values(name).filter((value) => typeof value === "number");
    if (!numbers.length) continue;
    if (LOWER.includes(name)) tags.push(`@${name} ${Math.max(...numbers)}`);
    else if (UPPER.includes(name)) tags.push(`@${name} ${Math.min(...numbers)}`);
    else tags.push(...numbers.map((value) => `@${name} ${value}`));
  }
  for (const name of ["pattern", "format"])
    for (const value of values(name)) if (typeof value === "string") tags.push(`@${name} ${value}`);
  if (values("uniqueItems").includes(true)) tags.push("@uniqueItems");
  const [fallback] = values("default");
  if (fallback !== undefined) tags.push(`@default ${JSON.stringify(fallback)}`);
  if (values("deprecated").includes(true)) tags.push("@deprecated");
  // 换行类字符会提前结束注释行,后半截就成了类型的一部分。
  const escaped = tags.map((tag) =>
    tag.replace(
      /[\p{Cc}\u2028\u2029]/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
    ),
  );
  return [...new Set(escaped)].filter((tag) => tag.length <= MAX_TAG_CHARS);
}

// ---- schema 到类型 ----

function renderType(root: CodemodeJsonSchema, showConstraints: boolean): string {
  const open = new Set(["#"]);
  let expansions = 0;
  let depth = 0;

  function reference(ref: string): Members {
    if (open.has(ref) || expansions >= MAX_REF_EXPANSIONS) return UNKNOWN;
    const target = resolvePointer(root, ref);
    if (target === undefined) return UNKNOWN;
    expansions++;
    open.add(ref);
    const members = typeOf(target);
    open.delete(ref);
    return members;
  }

  function arrayType(schema: Schema): string {
    const tuple = [schema.prefixItems, schema.items].find(Array.isArray) as unknown[] | undefined;
    if (!tuple) return `Array<${text(schema.items ?? true)}>`;
    const rest = Array.isArray(schema.items) ? schema.additionalItems : schema.items;
    return `[${[...tuple.map(text), ...(isSchema(rest) ? [`...Array<${text(rest)}>`] : [])].join(", ")}]`;
  }

  function fieldComments(schema: unknown): string[] {
    if (!isSchema(schema)) return [];
    const comments =
      typeof schema.description === "string" && schema.description.trim()
        ? textLines(schema.description).map((line) => `// ${line}`.trimEnd())
        : [];
    const tags = showConstraints ? constraintTags(schema) : [];
    return tags.length ? [...comments, `// ${tags.join(" ")}`] : comments;
  }

  function objectType(schema: Schema): string {
    const properties = isSchema(schema.properties) ? schema.properties : {};
    const required = new Set(list(schema.required).filter((name) => typeof name === "string"));
    const names = [...new Set([...Object.keys(properties), ...required])].sort();
    let commented = false;
    const lines = names.flatMap((name) => {
      // 只在 required 里出现的名字没有类型,但调用方必须给。
      const property = Object.hasOwn(properties, name) ? properties[name] : true;
      const comments = fieldComments(property);
      commented ||= comments.length > 0;
      return [
        ...comments,
        `${propertyKey(name)}${required.has(name) ? "" : "?"}: ${text(property)};`,
      ];
    });
    const extra = schema.additionalProperties ?? !names.length;
    if (extra !== false) lines.push(`[key: string]: ${text(extra)};`);
    if (!lines.length) return "{}";
    return commented ? `{\n  ${lines.map(indent).join("\n  ")}\n}` : `{ ${lines.join(" ")} }`;
  }

  function namedType(name: unknown, schema: Schema): string {
    switch (name) {
      case "string":
      case "number":
      case "boolean":
      case "null":
        return name;
      case "integer":
        return "number";
      case "array":
        return arrayType(schema);
      case "object":
        return objectType(schema);
      default:
        return "unknown";
    }
  }

  function typeOf(schema: unknown): Members {
    if (schema === false) return ["never"];
    if (!isSchema(schema) || depth >= MAX_DEPTH) return UNKNOWN;
    depth++;
    const members = membersOf(schema);
    depth--;
    return members;
  }

  function membersOf(schema: Schema): Members {
    if ("const" in schema) return [literal(schema.const)];
    if (Array.isArray(schema.enum)) return union(schema.enum.map((value) => [literal(value)]));

    const objectLike = ["properties", "additionalProperties", "required"].some((k) => k in schema);
    const arrayLike = "items" in schema || "prefixItems" in schema;
    const inferred = objectLike ? "object" : arrayLike ? "array" : undefined;
    // 去重不只为好看:重复的类型名会把整棵子树再画一遍,每层翻一倍。
    const types = new Set(Array.isArray(schema.type) ? schema.type : [schema.type ?? inferred]);
    const own = () => union([...types].map((type) => [namedType(type, schema)]));

    const parts: Members[] = [];
    if (typeof schema.$ref === "string") parts.push(reference(schema.$ref));
    for (const options of [schema.anyOf, schema.oneOf])
      if (Array.isArray(options)) parts.push(union(options.map(typeOf)));
    if (Array.isArray(schema.allOf)) parts.push(intersection(schema.allOf.map(typeOf)));
    const combined = intersection(parts);
    // 与组合关键字并列的 type 只是重复一遍分支的类型;带字段或元素的才有新信息。
    return combined === UNKNOWN || inferred ? intersection([own(), combined]) : combined;
  }

  const text = (schema: unknown) => typeOf(schema).join(" | ");
  return text(root);
}

// ---- 声明 ----

function inputType(schema: CodemodeJsonSchema | undefined): string {
  if (schema === undefined) return "unknown";
  for (const showConstraints of [true, false]) {
    const type = renderType(schema, showConstraints);
    if (type.length <= MAX_INPUT_CHARS) return type;
  }
  return "unknown";
}

export function renderToolOutputType(schema: CodemodeJsonSchema | undefined): string {
  return schema === undefined ? "unknown" : renderType(schema, true);
}

const signature = (tool: CodemodeTool) =>
  `${propertyKey(tool.name)}(args: ${inputType(tool.inputSchema)}): Promise<${renderToolOutputType(tool.outputSchema)}>;`;

function docComment(description: string | undefined): string[] {
  if (!description?.trim()) return [];
  const lines = textLines(description.replaceAll("*/", "*\\/"));
  if (lines.length === 1) return [`/** ${lines[0]} */`];
  return ["/**", ...lines.map((line) => ` * ${line}`.trimEnd()), " */"];
}

const declare = (members: string[]) =>
  `declare const tools: {\n  ${members.map(indent).join("\n  ")}\n};`;

export function renderDeclarations(options: { tools?: readonly CodemodeTool[] }): string {
  const tools = options.tools ?? [];
  if (!tools.length) return "";
  return declare(tools.flatMap((tool) => [...docComment(tool.description), signature(tool)]));
}

export function renderToolSample(tool: CodemodeTool): string {
  const declaration = `codemode tool declaration:\n\`\`\`ts\n${declare([signature(tool)])}\n\`\`\``;
  return tool.description ? `${tool.description}\n\n${declaration}` : declaration;
}
