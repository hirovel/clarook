// 改编自 pi-codemode 1.5.0 (7d073328), packages/codemode/src/declarations.ts。
// Copyright (c) 2025 Mario Zechner. MIT; 见 licenses/pi-MIT.txt。
// 仅保留当前工具声明与样例；schema 细节集中于此，调用方不承担引用展开与体积约束。

import type { CodemodeJsonSchema, CodemodeTool } from "./codemode-types.js";

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const INDENT = "  ";
const DEFAULT_INPUT_SCHEMA_MAX_CHARS = 16_000;
const MAX_REF_EXPANSIONS = 32;
const TAG_KEYWORDS = [
  "minimum",
  "exclusiveMinimum",
  "maximum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minItems",
  "maxItems",
];
const LOWER_BOUNDS = new Set(["minimum", "exclusiveMinimum", "minLength", "minItems"]);
const UPPER_BOUNDS = new Set(["maximum", "exclusiveMaximum", "maxLength", "maxItems"]);
const MAX_TAG_CHARS = 80;
const LINE_TERMINATORS = /[\r\n\u2028\u2029]/g;

export function renderDeclarations(options: { tools?: readonly CodemodeTool[] }): string {
  const tools = options.tools ?? [];
  if (!tools.length) return "";
  const members = tools.map(
    (tool) => `${docComment(tool.description, INDENT)}${INDENT}${renderToolSignature(tool)}`,
  );
  return `declare const tools: {\n${members.join("\n")}\n};`;
}

function renderToolSignature(
  tool: Pick<CodemodeTool, "name" | "inputSchema" | "outputSchema">,
): string {
  const input =
    tool.inputSchema === undefined
      ? "unknown"
      : schemaToType(tool.inputSchema, { maxChars: DEFAULT_INPUT_SCHEMA_MAX_CHARS });
  return `${propertyKey(tool.name)}(args: ${input}): Promise<${renderToolOutputType(tool.outputSchema)}>;`;
}

export function renderToolSample(
  tool: Pick<CodemodeTool, "name" | "description" | "inputSchema" | "outputSchema">,
): string {
  const declaration = `declare const tools: { ${renderToolSignature(tool)} };`;
  return `${tool.description?.trim() ?? ""}\n\ncodemode tool declaration:\n\`\`\`ts\n${declaration}\n\`\`\``;
}

export function renderToolOutputType(schema: CodemodeJsonSchema | undefined): string {
  return schema === undefined ? "unknown" : schemaToType(schema);
}

function docComment(description: string | undefined, indent: string): string {
  const text = description?.trim();
  if (!text) return "";
  const lines = text.replaceAll("*/", "*\\/").split(/\r?\n/);
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((line) => `${indent} *${line ? ` ${line}` : ""}`).join("\n")}\n${indent} */\n`;
}

function propertyKey(name: string): string {
  return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

function union(types: string[]): string {
  const unique = [...new Set(types)];
  if (unique.includes("unknown")) return "unknown";
  return unique.length === 0 ? "never" : unique.join(" | ");
}

function schemaToType(schema: CodemodeJsonSchema, options: { maxChars?: number } = {}): string {
  const render = (tags: boolean) =>
    toType(schema, { root: schema, resolving: new Set(), expansions: 0, tags });
  const type = render(true);
  if (options.maxChars === undefined || type.length <= options.maxChars) return type;
  const untagged = render(false);
  return untagged.length <= options.maxChars ? untagged : "unknown";
}

interface SchemaContext {
  root: CodemodeJsonSchema;
  resolving: Set<string>;
  expansions: number;
  tags: boolean;
}

function resolveSchemaRef(ref: string, root: unknown): CodemodeJsonSchema | undefined {
  if (ref !== "#" && !ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const segment of ref === "#" ? [] : ref.slice(2).split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    const key = decoded.replaceAll("~1", "/").replaceAll("~0", "~");
    if (
      typeof current !== "object" ||
      current === null ||
      Array.isArray(current) ||
      !Object.hasOwn(current, key)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  if (typeof current === "boolean") return current;
  return typeof current === "object" && current !== null && !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : undefined;
}

function toType(schema: CodemodeJsonSchema, context: SchemaContext): string {
  if (schema === true) return "unknown";
  if (schema === false) return "never";
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return "unknown";
  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (context.resolving.has(ref) || context.expansions >= MAX_REF_EXPANSIONS) return "unknown";
    const target = resolveSchemaRef(ref, context.root);
    if (target === undefined) return "unknown";
    context.expansions++;
    context.resolving.add(ref);
    try {
      return toType(target, context);
    } finally {
      context.resolving.delete(ref);
    }
  }

  if ("const" in schema) return JSON.stringify(schema.const) ?? "unknown";
  if (Array.isArray(schema.enum))
    return union(schema.enum.map((value) => JSON.stringify(value) ?? "unknown"));

  const variants = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : undefined;
  if (variants)
    return union(variants.map((variant) => toType(variant as CodemodeJsonSchema, context)));
  if (Array.isArray(schema.allOf)) {
    const parts = schema.allOf
      .map((part) => toType(part as CodemodeJsonSchema, context))
      .filter((part) => part !== "unknown");
    return parts.length === 0
      ? "unknown"
      : parts.map((part) => (part.includes(" | ") ? `(${part})` : part)).join(" & ");
  }

  const type = schema.type;
  if (Array.isArray(type))
    return union(type.map((entry) => toType({ ...schema, type: entry }, context)));
  switch (type) {
    case "string":
      return "string";
    case "number":
    case "integer":
      return "number";
    case "boolean":
      return "boolean";
    case "null":
      return "null";
    case "array":
      return arrayType(schema, context);
    case "object":
      return objectType(schema, context);
    case undefined:
      if ("properties" in schema || "additionalProperties" in schema || "required" in schema) {
        return objectType(schema, context);
      }
      if ("items" in schema || "prefixItems" in schema) return arrayType(schema, context);
      return "unknown";
    default:
      return "unknown";
  }
}

function arrayType(schema: Record<string, unknown>, context: SchemaContext): string {
  if (schema.items !== undefined && !Array.isArray(schema.items)) {
    return `Array<${toType(schema.items as CodemodeJsonSchema, context)}>`;
  }
  const tuple = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : [];
  if (tuple.length > 0)
    return `[${tuple.map((item) => toType(item as CodemodeJsonSchema, context)).join(", ")}]`;
  return "unknown[]";
}

function descriptionOf(property: unknown): string {
  const description = (property as { description?: unknown } | null | undefined)?.description;
  return typeof description === "string" ? description.trim() : "";
}

function constraintTags(schema: unknown): string {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return "";
  const property = schema as Record<string, unknown>;
  const variants = Array.isArray(property.anyOf) ? property.anyOf : property.oneOf;
  const nonNull: unknown[] = Array.isArray(variants)
    ? variants.filter((variant) => (variant as { type?: unknown } | null)?.type !== "null")
    : [];
  const branch = nonNull.length === 1 ? nonNull[0] : undefined;
  const branches =
    typeof branch === "object" && branch !== null && !Array.isArray(branch)
      ? [property, branch as Record<string, unknown>]
      : [property];
  const schemas = branches.map(
    (schema): Record<string, unknown> => ({
      ...schema,
      ...(schema.exclusiveMinimum === true
        ? { minimum: undefined, exclusiveMinimum: schema.minimum }
        : {}),
      ...(schema.exclusiveMaximum === true
        ? { maximum: undefined, exclusiveMaximum: schema.maximum }
        : {}),
    }),
  );

  const tags: string[] = [];
  const isInteger = (type: unknown) =>
    type === "integer" || (Array.isArray(type) && type.includes("integer"));
  if (schemas.some((schema) => isInteger(schema.type))) tags.push("@integer");
  for (const keyword of TAG_KEYWORDS) {
    const values = schemas.map((schema) => schema[keyword]);
    if (LOWER_BOUNDS.has(keyword) || UPPER_BOUNDS.has(keyword)) {
      const numbers = values.filter((value) => typeof value === "number");
      if (numbers.length === 0) continue;
      tags.push(
        `@${keyword} ${LOWER_BOUNDS.has(keyword) ? Math.max(...numbers) : Math.min(...numbers)}`,
      );
      continue;
    }
    for (const value of new Set(values)) {
      if (typeof value === "number" || typeof value === "string") tags.push(`@${keyword} ${value}`);
    }
  }
  if (schemas.some((schema) => schema.uniqueItems === true)) tags.push("@uniqueItems");
  if (property.default !== undefined && property.default !== null) {
    tags.push(`@default ${JSON.stringify(property.default)}`);
  }
  if (property.deprecated === true) tags.push("@deprecated");
  return tags
    .filter((tag) => tag.length <= MAX_TAG_CHARS)
    .map((tag) =>
      tag.replace(
        LINE_TERMINATORS,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
    )
    .join(" ");
}

function objectType(schema: Record<string, unknown>, context: SchemaContext): string {
  const properties =
    typeof schema.properties === "object" &&
    schema.properties !== null &&
    !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, unknown>)
      : {};
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const names = Object.keys(properties).sort();
  const members = names.map((name) => {
    const optional = required.has(name) ? "" : "?";
    return `${propertyKey(name)}${optional}: ${toType(properties[name] as CodemodeJsonSchema, context)};`;
  });
  const additional = schema.additionalProperties;
  if (additional !== undefined && additional !== false) {
    const type =
      additional === true ? "unknown" : toType(additional as CodemodeJsonSchema, context);
    members.push(`[key: string]: ${type};`);
  } else if (additional === undefined && names.length === 0) {
    members.push("[key: string]: unknown;");
  }
  if (members.length === 0) return "{}";
  const comments = names.map((name) => {
    const lines = descriptionOf(properties[name])
      .split(LINE_TERMINATORS)
      .map((line) => line.trim())
      .filter(Boolean);
    const tags = context.tags ? constraintTags(properties[name]) : "";
    return tags ? [...lines, tags] : lines;
  });
  if (!comments.some((comment) => comment.length > 0)) return `{ ${members.join(" ")} }`;

  const lines = ["{"];
  for (const [index, member] of members.entries()) {
    for (const line of comments[index] ?? []) lines.push(`${INDENT}// ${line}`);
    lines.push(`${INDENT}${member.replaceAll("\n", `\n${INDENT}`)}`);
  }
  lines.push("}");
  return lines.join("\n");
}
