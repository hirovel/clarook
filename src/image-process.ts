// 图片进请求之前调到供应商收得下的范围。照 pi 1.10.0(fd7f04d3)的 utils/image-resize-core.ts、image-convert.ts、
// image-process.ts、exif-orientation.ts:宽高各不超过 2000 像素,base64 不超过 4.5 MB;都没超就原字节发送。
// 与 pi 的差别:尺寸与方向先从文件头读,用不着解码的图不起 Worker、不加载图像库;pi 每张图都解码一次。
// 方向不正的图没超限也转正:模型收不到 EXIF(Anthropic、OpenAI 的图片文档都写明),pi 这时原样发送。
import { Worker } from "node:worker_threads";
import { cancellable } from "./cancellable.js";
import {
  base64Size,
  DECODE_WORKER,
  type DecodeJob,
  decodeImage,
  exifOrientation,
  type ImageLimits,
  type PreparedImage,
} from "./image-decode.js";
import {
  type ImageInput,
  type ImageSize,
  imageMimeType,
  imageSize,
  isBmp,
  isIntactPng,
} from "./images.js";
import type { ToolContent } from "./tool-result.js";

/** 4.5 MB 低于 Anthropic 单张 5 MB 的上限,留出余量;2000 像素是 pi 的缺省。 */
const IMAGE_LIMITS: ImageLimits = {
  maxWidth: 2000,
  maxHeight: 2000,
  maxBase64Bytes: 4.5 * 1024 * 1024,
};

/**
 * 解码前的像素上限。解码把整张图展开成 RGBA,库实测每像素约占 12 字节,时间也随像素涨:
 * 几百 KB 的文件声明两万像素见方,就能占 4 GB、跑 19 秒。
 * 5000 万像素放得下 8K 截图(3300 万)与 8000×6000 的照片(4800 万),峰值约 600 MB。pi 没有这个上限。
 */
const MAX_DECODE_PIXELS = 50_000_000;

/** Node 直接跑源码时没有编译产物,扩展名跟着本文件走。 */
const DECODER = new URL(
  `./image-decode.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`,
  import.meta.url,
);

async function decodeInWorker(job: DecodeJob, signal?: AbortSignal): Promise<PreparedImage> {
  const worker = new Worker(DECODER, { workerData: { type: DECODE_WORKER, job } });
  const stop = () => void worker.terminate();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    return await new Promise<PreparedImage>((resolve, reject) => {
      worker.on("message", (message) => {
        if (message?.type === DECODE_WORKER) resolve(message.result);
      });
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`Image worker exited with code ${code}`)));
    });
  } finally {
    signal?.removeEventListener("abort", stop);
    // 照 pi:等它退完再起下一个,前后两个重叠时 macOS 的 Node 24 会崩。
    await worker.terminate();
  }
}

const INTERRUPTED: PreparedImage = { reason: "scaling it was interrupted" };
let previous: Promise<unknown> = Promise.resolve();

/** 一次只解一张:每张最多占几百 MB。Worker 起不来或中途退出时照 pi 在本线程做。取消后立刻返回。 */
function decodeOffThread(job: DecodeJob, signal?: AbortSignal): Promise<PreparedImage> {
  const turn = previous.then(async () => {
    if (signal?.aborted) return INTERRUPTED;
    try {
      return await decodeInWorker(job, signal);
    } catch {
      return signal?.aborted ? INTERRUPTED : decodeImage(job);
    }
  });
  previous = turn.catch(() => {});
  return signal ? cancellable(() => turn, signal).catch(() => INTERRUPTED) : turn;
}

/** 尺寸与字节都在上限内;读不出尺寸的(不解码)只看字节。 */
function withinLimits(bytes: Buffer, size: ImageSize | undefined, limits = IMAGE_LIMITS): boolean {
  return (
    base64Size(bytes.length) < limits.maxBase64Bytes &&
    (!size || (size.widthPx <= limits.maxWidth && size.heightPx <= limits.maxHeight))
  );
}

/**
 * 把一张图调到上限以内。PNG、JPEG、GIF、WebP 没超限且方向是正的,原字节返回;超限的按比例缩小并重新编码,
 * BMP 转成 PNG。做不到时返回一句原因,调用方不发图片。只有要解码的图才起 Worker。
 */
export async function prepareImage(
  bytes: Buffer,
  opts: { limits?: ImageLimits; signal?: AbortSignal; decode?: typeof decodeOffThread } = {},
): Promise<PreparedImage> {
  const limits = opts.limits ?? IMAGE_LIMITS;
  const mimeType = imageMimeType(bytes);
  if (!mimeType && !isBmp(bytes))
    return { reason: "its bytes are not a PNG, JPEG, GIF, WebP or BMP image" };
  const size = imageSize(bytes, mimeType ?? "image/bmp");
  // 损坏的 PNG 不原样发:服务器拒收后它留在历史里,之后每次请求都失败。交给解码,解得开就重新编码。
  const original =
    mimeType &&
    withinLimits(bytes, size, limits) &&
    (mimeType !== "image/png" || isIntactPng(bytes))
      ? { image: { mimeType, data: bytes.toString("base64") } }
      : undefined;
  if (original && (!size || exifOrientation(bytes) === 1)) return original;
  // 解码要占的内存由文件头声明的尺寸决定:读不出尺寸就不解码。
  if (!size) return { reason: "its pixel size could not be read from the file header" };
  if (size.widthPx * size.heightPx > MAX_DECODE_PIXELS)
    return {
      reason: `it is ${size.widthPx}×${size.heightPx} pixels and images over ${MAX_DECODE_PIXELS / 1_000_000} megapixels are not decoded; reduce it with another tool first`,
    };
  const decoded = await (opts.decode ?? decodeOffThread)({ bytes, mimeType, limits }, opts.signal);
  // 只差转正的图解不开时照原样发。
  return decoded.image ? decoded : (original ?? decoded);
}

/**
 * 用户消息的图片(终端、RPC、扩展的输入变换与代发):照 pi agent-session.ts 的 _normalizePromptImages。
 * 没变的原样保留;缩放或转码过的换成新图;做不到的去掉。说明句与原因接在正文后,模型与用户都看得到。
 * 都不用处理时同步返回 undefined:终端粘贴与 @ 引用的图已在附上时调过,接纳仍同步完成,
 * 连按两次 Enter 不会撞上"正在准备"。
 */
export function fitUserMessage(
  text: string,
  images: readonly ImageInput[],
  signal?: AbortSignal,
): Promise<{ text: string; images: ImageInput[] }> | undefined {
  const ready = (image: ImageInput) => {
    const bytes = Buffer.from(image.data, "base64");
    return (
      imageMimeType(bytes) === image.mimeType &&
      (image.mimeType !== "image/png" || isIntactPng(bytes)) &&
      withinLimits(bytes, imageSize(bytes, image.mimeType)) &&
      exifOrientation(bytes) === 1
    );
  };
  if (images.every(ready)) return;
  return (async () => {
    const fitted: ImageInput[] = [];
    const notes: string[] = [];
    for (const image of images) {
      const bytes = Buffer.from(image.data, "base64");
      const prepared = await prepareImage(bytes, { ...(signal && { signal }) });
      if (!prepared.image) notes.push(`Image not attached: ${prepared.reason}.`);
      else if (!prepared.note && prepared.image.data === bytes.toString("base64"))
        fitted.push(image);
      else {
        fitted.push({ ...image, ...prepared.image });
        if (prepared.note) notes.push(prepared.note);
      }
    }
    return { text: notes.length ? `${text}\n\n${notes.join("\n")}` : text, images: fitted };
  })();
}

/**
 * 工具结果定稿时的图片(MCP、扩展工具、扩展结果钩子改过的):照 pi utils/tool-result-images.ts。
 * 缩放或转码过的换成新图,后面紧跟一段说明;没变时返回原数组。
 * 做不到时 pi 保留原图(可能只是图像库不可用);这里在原图发出去必被供应商拒绝时(字节不是图片、
 * 超过解码像素上限或字节上限)和用户取消时换成一行原因,否则同 pi 保留。
 */
export async function fitToolImages(
  content: ToolContent[],
  signal?: AbortSignal,
): Promise<ToolContent[]> {
  if (!content.some((block) => block.type === "image")) return content;
  const fitted: ToolContent[] = [];
  let changed = false;
  for (const block of content) {
    if (block.type !== "image") {
      fitted.push(block);
      continue;
    }
    const bytes = Buffer.from(block.data, "base64");
    const prepared = await prepareImage(bytes, { ...(signal && { signal }) });
    if (!prepared.image) {
      if (!signal?.aborted && sendable(bytes)) fitted.push(block);
      else {
        fitted.push({
          type: "text",
          text: `Image${block.name ? ` ${block.name}` : ""} was not sent: ${prepared.reason}.`,
        });
        changed = true;
      }
    } else if (!prepared.note && prepared.image.data === bytes.toString("base64"))
      fitted.push(block);
    else {
      fitted.push({ ...block, ...prepared.image });
      if (prepared.note) fitted.push({ type: "text", text: prepared.note });
      changed = true;
    }
  }
  return changed ? fitted : content;
}

/** 原字节照发时供应商收不收:是它们认的格式,没有损坏,字节在上限内,且文件头声明的像素不超解码上限。 */
function sendable(bytes: Buffer): boolean {
  const mimeType = imageMimeType(bytes);
  if (!mimeType || base64Size(bytes.length) >= IMAGE_LIMITS.maxBase64Bytes) return false;
  if (mimeType === "image/png" && !isIntactPng(bytes)) return false;
  const size = imageSize(bytes, mimeType);
  return !size || size.widthPx * size.heightPx <= MAX_DECODE_PIXELS;
}
