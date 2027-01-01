// 请求里图片的总字节上限。供应商按请求体大小拒收(HTTP 413),而图片的 token 很少,按 token 算的压缩轮不到它们。
// 每次请求现算:超过上限就把最旧的换成一句说明。日志里的原图不动。
import { type AgentEvent, isConversationRequest } from "./events.js";
import { history } from "./history.js";
import type { Message } from "./messages.js";
import { modelRequestFacts, type ResolvedModel } from "./model.js";
import type { PreparedInput, Provider } from "./provider.js";
import type { ToolContent } from "./tool-result.js";

/** 超过这么多(base64 后的字节)就开始换。取在常见的 30 MB 请求体上限之下,给文字留出余地。 */
const IMAGE_LIMIT = 25 * 1024 * 1024;
/** 一次换到上限的六成:切点要再涨四成才动一次,两次之间前缀不变,缓存照常命中。 */
const KEEP_RATIO = 0.6;

const USER_IMAGE_REMOVED =
  "[Image removed to keep the request within the provider's size limit. Ask the user to attach it again if you need it.]";
const TOOL_IMAGE_REMOVED =
  "[Image removed to keep the request within the provider's size limit. Read the file again if you need it.]";

/** 一次请求带了几张图、共多少字节、最旧的几张没有带。没有图片的请求不记。 */
export type RequestImages = { sent: number; bytes: number; omitted: number };

function imageSizes(messages: readonly Message[]): number[] {
  return messages.flatMap((m) =>
    m.role === "user"
      ? (m.images ?? []).map((image) => image.data.length)
      : m.role === "tool"
        ? m.content.flatMap((block) => (block.type === "image" ? [block.data.length] : []))
        : [],
  );
}

/** 从头重放一遍:累计超过上限时从最旧的开始换,最新一张总是留着。只取决于消息与上限。 */
function planImages(sizes: readonly number[], limit: number): RequestImages {
  let omitted = 0;
  let bytes = 0;
  sizes.forEach((size, index) => {
    bytes += size;
    if (bytes <= limit) return;
    while (omitted < index && bytes > limit * KEEP_RATIO) bytes -= sizes[omitted++] as number;
  });
  return { sent: sizes.length - omitted, bytes, omitted };
}

/** 最旧的 count 张图换成说明;一条消息里连着几张只写一句。消息条数不变。 */
export function omitOldestImages(messages: readonly Message[], count: number): Message[] {
  let left = count;
  return messages.map((message) => {
    if (left === 0) return message;
    if (message.role === "user" && message.images?.length) {
      const gone = Math.min(left, message.images.length);
      left -= gone;
      const { images, ...rest } = message;
      return {
        ...rest,
        content: rest.content ? `${rest.content}\n${USER_IMAGE_REMOVED}` : USER_IMAGE_REMOVED,
        ...(gone < images.length && { images: images.slice(gone) }),
      };
    }
    if (message.role === "tool" && message.content.some((block) => block.type === "image")) {
      const content: ToolContent[] = [];
      let noted = false;
      for (const block of message.content) {
        const gone = block.type === "image" && left > 0;
        if (gone) left--;
        if (!gone) content.push(block);
        else if (!noted) content.push({ type: "text", text: TOOL_IMAGE_REMOVED });
        noted = gone;
      }
      return { ...message, content };
    }
    return message;
  });
}

/** 估算里一个 token 大约几个字节。 */
const TOKEN_BYTES = 4;

/**
 * 这个模型因为请求体太大拒收过:上限降到那次图片字节的一半。别的模型、别家供应商拒收的不算;
 * 那次请求多半是文字时也不算,少带图片救不回来,该由压缩处理。
 */
function imageLimit(
  events: readonly AgentEvent[],
  provider: Provider,
  providerName: string | undefined,
): number {
  let limit = IMAGE_LIMIT;
  for (const [, event] of history(events).only("request/error")) {
    if (event.status !== 413 || event.request === undefined) continue;
    const request = events[event.request];
    if (request?.type !== "request" || !request.images) continue;
    if (request.model !== provider.model || request.provider !== providerName) continue;
    if (request.images.bytes < (request.estimatedTokens ?? 0) * TOKEN_BYTES) continue;
    limit = Math.min(limit, request.images.bytes / 2);
  }
  return limit;
}

/** 发送前把图片收进上限;没有图片、或模型本来就不收图片时原样返回。 */
export function fitImages(
  events: readonly AgentEvent[],
  provider: Provider,
  input: PreparedInput,
  model?: ResolvedModel,
): { input: PreparedInput; images?: RequestImages } {
  const sizes = provider.imageInput === false ? [] : imageSizes(input.messages);
  if (sizes.length === 0) return { input };
  const images = planImages(
    sizes,
    imageLimit(events, provider, model && modelRequestFacts(model).provider),
  );
  return {
    input: images.omitted
      ? { ...input, messages: omitOldestImages(input.messages, images.omitted) }
      : input,
    images,
  };
}

/** 上一次正常请求没带的图片数;切点动了才记一条决定。 */
export function omittedBefore(events: readonly AgentEvent[]): number {
  for (const [, event] of history(events).entries(true))
    if (event.type === "request" && isConversationRequest(event)) return event.images?.omitted ?? 0;
  return 0;
}
