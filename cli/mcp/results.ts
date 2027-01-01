// MCP 结果的转换:内容块变成模型读的文字与图片,声明给脚本的结果 schema,进度的显示文字。
// 都不读桥的状态。
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TSchema, Type } from "@sinclair/typebox";
import type { ImageInput } from "../../src/images.js";
import {
  contentText,
  type JsonValue,
  type ToolContent,
  type ToolResult,
  textResult,
} from "../../src/tool-result.js";
import type { ToolContext } from "../../src/tools.js";
import type { McpCallResult, McpProgress } from "./client.js";
import { serverLine } from "./elicitation.js";

export const RESOURCE_OPERATIONS = ["list", "templates", "read"] as const;
export type ResourceOperation = (typeof RESOURCE_OPERATIONS)[number];

/** 包装原输出 schema 后,局部引用也必须跟随 structuredContent 的位置。 */
function relocateResultSchema(schema: unknown, schemaMap = false): unknown {
  if (Array.isArray(schema)) return schema.map((item) => relocateResultSchema(item));
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => {
      if (schemaMap) return [key, relocateResultSchema(value)];
      if (key === "$ref" && typeof value === "string" && (value === "#" || value.startsWith("#/")))
        return [key, `#/properties/structuredContent${value.slice(1)}`];
      if (["const", "enum", "default", "examples"].includes(key)) return [key, value];
      return [
        key,
        relocateResultSchema(
          value,
          [
            "properties",
            "patternProperties",
            "dependentSchemas",
            "dependencies",
            "$defs",
            "definitions",
          ].includes(key),
        ),
      ];
    }),
  );
}

/** 程序读取完整 CallToolResult,服务器声明只描述其中的 structuredContent。 */
export function callResultSchema(schema?: Record<string, unknown>): TSchema {
  return Type.Object(
    {
      content: Type.Array(
        Type.Object(
          {
            type: Type.String(),
            text: Type.Optional(Type.String()),
            data: Type.Optional(Type.String()),
            mimeType: Type.Optional(Type.String()),
          },
          { additionalProperties: true },
        ),
      ),
      structuredContent: Type.Optional(
        Type.Unsafe(schema ? (relocateResultSchema(schema) as Record<string, unknown>) : {}),
      ),
      isError: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: true },
  );
}

/** 资源操作返回带服务器身份的原资源页,不冒充 tools/call wrapper。 */
export function resourceResultSchema(operation: ResourceOperation): TSchema {
  const resource = Type.Object(
    {
      uri: Type.String(),
      text: Type.Optional(Type.String()),
      blob: Type.Optional(Type.String()),
      mimeType: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  );
  return Type.Object(
    {
      server: Type.String(),
      ...(operation === "read"
        ? { uri: Type.String(), contents: Type.Array(resource) }
        : {
            [operation === "list" ? "resources" : "resourceTemplates"]: Type.Array(
              Type.Object({}, { additionalProperties: true }),
            ),
            nextCursor: Type.Optional(Type.String()),
          }),
    },
    { additionalProperties: true },
  );
}

const EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
};

/** 模型收的四种图片;其余图片与音频写盘或只给描述。尺寸与字节上限在工具结果定稿处统一处理。 */
const inlineImage = (mimeType: string | undefined): mimeType is ImageInput["mimeType"] =>
  ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType as string);

/** 模型内容保留原顺序;程序值只在本次执行内携带,原始线路另由 Recording 保存。 */
export function contentToResult(result: McpCallResult, opts: { dir?: string } = {}): ToolResult {
  const parts: ToolContent[] = [];
  for (const c of result.content) {
    if (c.type === "text") parts.push({ type: "text", text: (c as { text: string }).text });
    else if (c.type === "image" || c.type === "audio") {
      const b = c as { data: string; mimeType: string };
      if (c.type === "image" && inlineImage(b.mimeType)) {
        parts.push({ type: "image", data: b.data, mimeType: b.mimeType });
        continue;
      }
      const bytes = Buffer.from(b.data, "base64");
      if (opts.dir) {
        mkdirSync(opts.dir, { recursive: true });
        // 调用 ID 会跨轮复用;文件身份由写盘方分配。
        const file = join(opts.dir, `${randomUUID()}.${EXT[b.mimeType] ?? "bin"}`);
        writeFileSync(file, bytes, { flag: "wx" });
        parts.push({
          type: "text",
          text: `[${c.type} ${b.mimeType}, ${bytes.length} bytes, saved to ${file}]`,
        });
      } else
        parts.push({
          type: "text",
          text: `[${c.type} ${b.mimeType}, ${bytes.length} bytes, not saved]`,
        });
    } else if (c.type === "resource") {
      const r = (
        c as { resource: { uri: string; text?: string; blob?: string; mimeType?: string } }
      ).resource;
      if (r.text === undefined && r.blob !== undefined && inlineImage(r.mimeType)) {
        parts.push({ type: "text", text: `[resource ${r.uri}]` });
        parts.push({ type: "image", data: r.blob, mimeType: r.mimeType });
        continue;
      }
      parts.push({
        type: "text",
        text:
          r.text !== undefined
            ? `[resource ${r.uri}]\n${r.text}`
            : `[resource ${r.uri}${r.mimeType ? ` ${r.mimeType}` : ""}${r.blob !== undefined ? `, ${Buffer.byteLength(r.blob, "base64")} bytes` : ""}, binary not inlined]`,
      });
    } else if (c.type === "resource_link") {
      const l = c as { uri: string; name?: string };
      parts.push({ type: "text", text: `[resource link ${l.name ? `${l.name} ` : ""}${l.uri}]` });
    } else parts.push({ type: "text", text: `[${c.type} content, not rendered]` });
  }
  if (
    result.structuredContent !== undefined &&
    parts.every((part) => part.type === "text" && !part.text.trim())
  ) {
    parts.push({ type: "text", text: JSON.stringify(result.structuredContent, null, 2) });
  }
  if (result.isError && parts.length === 0)
    parts.push({ type: "text", text: "tool reported an error without a message" });
  const { _meta: _ignored, ...structuredContent } = result as McpCallResult & { _meta?: unknown };
  return {
    content: parts,
    structuredContent: structuredContent as JsonValue,
    ...(result.isError !== undefined && { isError: result.isError }),
  };
}

/** 进度最快多久换一次显示;服务器刷得再快,中间的只留最后一条。 */
const PROGRESS_MS = 100;
const PROGRESS_MESSAGE_MAX = 200;

/** `34/120 · Fetching /guide/install`:没有总数时只写当前值,小数最多两位。 */
function progressText({ progress, total, message }: McpProgress): string {
  const round = (value: number) => String(Math.round(value * 100) / 100);
  const count = total === undefined ? round(progress) : `${round(progress)}/${round(total)}`;
  const text = serverLine((message ?? "").slice(0, PROGRESS_MESSAGE_MAX));
  return text ? `${count} · ${text}` : count;
}

/** 把服务器的进度变成工具的部分结果。stop 之后不再交出攒着的那一条。 */
export function progressReporter(onUpdate: NonNullable<ToolContext["onUpdate"]>) {
  let latest: McpProgress | undefined;
  let timer: NodeJS.Timeout | undefined;
  let shownAt = Number.NEGATIVE_INFINITY;
  const show = () => {
    timer = undefined;
    shownAt = performance.now();
    if (latest) onUpdate(textResult(progressText(latest)));
  };
  return {
    report(progress: McpProgress) {
      latest = progress;
      if (timer) return;
      const wait = PROGRESS_MS - (performance.now() - shownAt);
      if (wait <= 0) show();
      else timer = setTimeout(show, wait);
    },
    stop: () => clearTimeout(timer),
  };
}

/** 文字预算沿原调用结果口径,图片位置和字节不参与字符截断。 */
export function limitResult(converted: ToolResult, ctx: ToolContext, max: number): ToolResult {
  const length = contentText(converted.content).length;
  if (length > max) {
    let remaining = max;
    let used = 0;
    let textBlocks = 0;
    converted.content = converted.content.map((block) => {
      if (block.type !== "text") return block;
      // 文字块之间的换行也计入原有文本预算;图像字节不消耗它。
      if (textBlocks++ > 0 && remaining > 0) {
        remaining--;
        used++;
      }
      const end = /[\uD800-\uDBFF]/.test(block.text[remaining - 1] ?? "")
        ? remaining - 1
        : remaining;
      const text = block.text.slice(0, Math.max(0, end));
      remaining -= text.length;
      used += text.length;
      return { type: "text", text };
    });
    const original = ctx.output?.path;
    const location =
      ctx.output?.ref.missingFrom !== undefined
        ? `; raw recording incomplete from byte ${ctx.output.ref.missingFrom}; available prefix: ${original}`
        : original
          ? `; full raw MCP result: ${original}`
          : "";
    converted.content.push({
      type: "text",
      text: `[truncated text to ${used} chars of ${length}${location}]`,
    });
  }
  return converted;
}
