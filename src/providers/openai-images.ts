// 官方 Images API。脚本使用 pi 的有序图文值，供应商收到固定参数与显式内联图。
import type { Usage } from "../events.js";
import { imageDataUrl, imageMimeType } from "../images.js";
import type { ModelOperationRun } from "../model.js";
import { modelOperationRequest, OPENAI_OPERATIONS_BASE } from "./model-operation-http.js";

export const OPENAI_IMAGE_MODEL = "gpt-image-2.6-flare";
const MAX_WIRE_BYTES = 16 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function rasterType(data: unknown) {
  // 只解码文件头，不在宿主为整张 base64 图再分配一份字节。
  if (
    typeof data !== "string" ||
    data.length < 12 ||
    data.length % 4 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
  )
    return;
  return imageMimeType(Buffer.from(data.slice(0, 16), "base64"));
}

function prepareImages(context: unknown) {
  const input = record(context)?.input;
  if (!Array.isArray(input) || input.length === 0)
    throw new Error("Image generation requires an input array of text and optional inline images.");
  const text: string[] = [];
  const images: { image_url: string }[] = [];
  let bytes = 0;
  for (const raw of input) {
    const block = record(raw);
    if (block?.type === "text" && typeof block.text === "string") {
      text.push(block.text);
      continue;
    }
    if (block?.type !== "image" || typeof block.data !== "string")
      throw new Error("Image input must contain text or inline PNG, JPEG or WebP blocks.");
    bytes += block.data.length;
    if (images.length === 16 || bytes > MAX_WIRE_BYTES)
      throw new Error("Image input exceeds 16 references or the inline byte limit.");
    const mimeType = rasterType(block.data);
    if (!mimeType || mimeType === "image/gif" || mimeType !== block.mimeType)
      throw new Error("Reference image data must match its PNG, JPEG or WebP type.");
    images.push({ image_url: imageDataUrl({ data: block.data, mimeType }) });
  }
  const prompt = text.join("\n\n");
  if (!prompt.trim() || prompt.length > 32_000)
    throw new Error("Image generation requires a non-empty prompt of at most 32000 characters.");
  return {
    model: OPENAI_IMAGE_MODEL,
    prompt,
    n: 1,
    size: "1024x1024",
    quality: "low",
    output_format: "png",
    stream: false,
    ...(images.length && { images }),
  };
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function imagesUsage(raw: unknown): Usage | undefined {
  const value = record(raw);
  const inputTokens = value?.input_tokens;
  const outputTokens = value?.output_tokens;
  if (!count(inputTokens) || !count(outputTokens)) return;
  const input = record(value?.input_tokens_details);
  const output = record(value?.output_tokens_details);
  const textInputTokens = input?.text_tokens;
  const imageInputTokens = input?.image_tokens;
  // 固定 PNG 请求只有图像输出；若供应商提供细分，则必须和已知的图像总数一致。
  const imageOutputTokens = output?.image_tokens ?? outputTokens;
  const complete =
    count(textInputTokens) &&
    count(imageInputTokens) &&
    textInputTokens + imageInputTokens === inputTokens &&
    imageOutputTokens === outputTokens &&
    (output?.text_tokens === undefined || output.text_tokens === 0);
  return {
    inputTokens,
    outputTokens,
    ...(complete && { image: { textInputTokens, imageInputTokens, imageOutputTokens } }),
  };
}

function pngResult(body: Record<string, unknown> | undefined) {
  const items = body?.data;
  const png = Array.isArray(items) && items.length === 1 ? record(items[0])?.b64_json : undefined;
  if (typeof png !== "string" || rasterType(png) !== "image/png")
    throw new Error("OpenAI Images did not return the requested PNG.");
  return { output: [{ type: "image", mimeType: "image/png", data: png }] };
}

export function openAIImages(apiKey: string): (context: unknown) => ModelOperationRun {
  return (context) => {
    const input = prepareImages(context);
    return (signal) =>
      modelOperationRequest({
        url: `${OPENAI_OPERATIONS_BASE}/${input.images ? "images/edits" : "images/generations"}`,
        label: "OpenAI Images",
        apiKey,
        input,
        signal,
        usage: imagesUsage,
        result: pngResult,
        maxBytes: MAX_WIRE_BYTES,
      });
  };
}
