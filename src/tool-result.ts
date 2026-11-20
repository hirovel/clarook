// 有序内容是唯一模型正文;文字摘要和人读描述都是临时投影,不另存一份正文。
import { type ImageInput, imageDescription } from "./images.js";
import type { Message } from "./messages.js";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type ToolContent = { type: "text"; text: string } | ({ type: "image" } & ImageInput);

/** 字符串仅用于读取已有事实;新工具执行只返回ToolResult。 */
export type RecordedToolContent = string | ToolContent[];

export type ToolResult = {
  content: ToolContent[];
  structuredContent?: JsonValue;
  details?: JsonValue;
  isError?: boolean;
};

export type ToolResultPatch = Partial<
  Pick<ToolResult, "content" | "structuredContent" | "isError">
>;

export function textResult(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

/** 旧文本事实按一个文字块理解,不改原事实或原文件。 */
export function contentBlocks(content: RecordedToolContent): ToolContent[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** 旧请求/实录的tool文字只在读取时投影,原JSON字节和事件不重写。 */
export function recordedToolMessage(message: Message): Message {
  return message.role === "tool" && typeof message.content === "string"
    ? { ...message, content: contentBlocks(message.content) }
    : message;
}

/** 默认仅取文字;人读视图才选择按原位置描述图片,不能用描述替代实际模型图像。 */
export function contentText(
  content: RecordedToolContent,
  options: { images?: boolean } = {},
): string {
  if (typeof content === "string") return content;
  let image = 0;
  return content
    .flatMap((block) =>
      block.type === "text"
        ? [block.text]
        : options.images
          ? [imageDescription(block, image++)]
          : [],
    )
    .join("\n");
}

/** 正文替换使旧程序数据失去依据;配套替换必须由扩展显式提供。 */
export function patchToolResult(result: ToolResult, patch: ToolResultPatch): ToolResult {
  const next = { ...result, ...patch };
  if (patch.content !== undefined && patch.structuredContent === undefined)
    delete next.structuredContent;
  return next;
}
