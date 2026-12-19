// 图片进请求之前调到供应商收得下的范围。照 pi 1.10.0(fd7f04d3)的 utils/image-resize-core.ts、image-convert.ts、
// image-process.ts、exif-orientation.ts:宽高各不超过 2000 像素,base64 不超过 4.5 MB;都没超就原字节发送。
// 与 pi 的差别:尺寸先从文件头读,没超限就不加载图像库、不解码;pi 每张图都解码一次。
import type { PhotonImage } from "@silvia-odwyer/photon-node";
import { type ImageInput, type ImageSize, imageMimeType, imageSize, isBmp } from "./images.js";
import type { ToolContent } from "./tool-result.js";

type Photon = typeof import("@silvia-odwyer/photon-node");

export type ImageLimits = { maxWidth: number; maxHeight: number; maxBase64Bytes: number };

/** 4.5 MB 低于 Anthropic 单张 5 MB 的上限,留出余量;2000 像素是 pi 的缺省。 */
const IMAGE_LIMITS: ImageLimits = {
  maxWidth: 2000,
  maxHeight: 2000,
  maxBase64Bytes: 4.5 * 1024 * 1024,
};

/**
 * 解码前的像素上限。解码把整张图展开成 RGBA,库实测每像素约占 12 字节,同步跑在主线程上,
 * 而且 WebAssembly 的内存只增不减:几百 KB 的文件声明两万像素见方,就能占 4 GB、卡 19 秒。
 * 5000 万像素放得下 8K 截图(3300 万)与 8000×6000 的照片(4800 万),峰值约 600 MB。pi 没有这个上限。
 */
const MAX_DECODE_PIXELS = 50_000_000;

/** 照 pi 的尝试顺序:先取 PNG 与 80 质量 JPEG 中较小的,再依次降 JPEG 质量。 */
const JPEG_QUALITIES = [80, 85, 70, 55, 40];

export type PreparedImage =
  | { image: Pick<ImageInput, "mimeType" | "data">; note?: string; reason?: undefined }
  | { image?: undefined; note?: undefined; reason: string };

let photonLoad: Promise<Photon> | undefined;

/** 第一次需要缩放或转码时才加载(WebAssembly 约 1.9 MB);失败不记住,下次再试。 */
export function loadPhoton(): Promise<Photon> {
  photonLoad ??= import("@silvia-odwyer/photon-node").catch((error: unknown) => {
    photonLoad = undefined;
    throw error;
  });
  return photonLoad;
}

const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4;

/** 原字节能直接发:尺寸与字节都在上限内;读不出尺寸的(不解码)只看字节。 */
function asIs(byteLength: number, size: ImageSize | undefined, limits = IMAGE_LIMITS): boolean {
  return (
    base64Size(byteLength) < limits.maxBase64Bytes &&
    (!size || (size.widthPx <= limits.maxWidth && size.heightPx <= limits.maxHeight))
  );
}

/**
 * 把一张图调到上限以内。PNG、JPEG、GIF、WebP 没超限时原字节返回;超限的按比例缩小并重新编码,
 * BMP 转成 PNG。做不到时返回一句原因,调用方不发图片。
 */
export async function prepareImage(
  bytes: Buffer,
  opts: { limits?: ImageLimits; load?: () => Promise<Photon> } = {},
): Promise<PreparedImage> {
  const limits = opts.limits ?? IMAGE_LIMITS;
  const mimeType = imageMimeType(bytes);
  if (!mimeType && !isBmp(bytes))
    return { reason: "the file is not a PNG, JPEG, GIF, WebP or BMP image" };
  const size = imageSize(bytes, mimeType ?? "image/bmp");
  if (mimeType && asIs(bytes.length, size, limits))
    return { image: { mimeType, data: bytes.toString("base64") } };
  // 解码要占的内存由文件头声明的尺寸决定:读不出尺寸就不解码。
  if (!size) return { reason: "its pixel size could not be read from the file header" };
  if (size.widthPx * size.heightPx > MAX_DECODE_PIXELS)
    return {
      reason: `it is ${size.widthPx}×${size.heightPx} pixels and images over ${MAX_DECODE_PIXELS / 1_000_000} megapixels are not decoded; reduce it with another tool first`,
    };
  let photon: Photon;
  try {
    photon = await (opts.load ?? loadPhoton)();
  } catch (error) {
    return { reason: `the image library could not be loaded (${(error as Error).message})` };
  }
  let image: PhotonImage;
  try {
    const raw = photon.PhotonImage.new_from_byteslice(bytes);
    image = applyExifOrientation(photon, raw, bytes);
    if (image !== raw) raw.free();
  } catch {
    // 解码失败时库只报 "unreachable",说了也没用。
    return { reason: "the file could not be decoded as an image" };
  }
  try {
    const width = image.get_width();
    const height = image.get_height();
    const converted = mimeType ? undefined : "image/bmp";
    if (!mimeType && width <= limits.maxWidth && height <= limits.maxHeight) {
      const png = Buffer.from(image.get_bytes());
      if (base64Size(png.length) < limits.maxBase64Bytes)
        return {
          image: { mimeType: "image/png", data: png.toString("base64") },
          note: describe({ converted, width, height, sent: png.length, mimeType: "image/png" }),
        };
    }
    let w = width;
    let h = height;
    if (w > limits.maxWidth) {
      // 极细长的图按比例会取整成 0,图片库不接受:每边至少 1。
      h = Math.max(1, Math.round((h * limits.maxWidth) / w));
      w = limits.maxWidth;
    }
    if (h > limits.maxHeight) {
      w = Math.max(1, Math.round((w * limits.maxHeight) / h));
      h = limits.maxHeight;
    }
    for (;;) {
      const found = encodeWithin(photon, image, w, h, limits.maxBase64Bytes);
      if (found)
        return {
          image: { mimeType: found.mimeType, data: found.bytes.toString("base64") },
          note: describe({
            converted,
            ...(w !== width || h !== height ? { from: { width, height } } : {}),
            width: w,
            height: h,
            sent: found.bytes.length,
            mimeType: found.mimeType,
          }),
        };
      // 照 pi:每轮缩到 0.75,直到 1×1。
      const nextW = Math.max(1, Math.floor(w * 0.75));
      const nextH = Math.max(1, Math.floor(h * 0.75));
      if (nextW === w && nextH === h) break;
      w = nextW;
      h = nextH;
    }
    return {
      reason: `it could not be reduced below the ${limits.maxBase64Bytes / 1024 / 1024} MB image limit`,
    };
  } finally {
    image.free();
  }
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
): Promise<{ text: string; images: ImageInput[] }> | undefined {
  const ready = (image: ImageInput) => {
    const bytes = Buffer.from(image.data, "base64");
    return (
      imageMimeType(bytes) === image.mimeType &&
      asIs(bytes.length, imageSize(bytes, image.mimeType))
    );
  };
  if (images.every(ready)) return;
  return (async () => {
    const fitted: ImageInput[] = [];
    const notes: string[] = [];
    for (const image of images) {
      const prepared = await prepareImage(Buffer.from(image.data, "base64"));
      if (!prepared.image) notes.push(`Image not attached: ${prepared.reason}.`);
      else if (!prepared.note && prepared.image.mimeType === image.mimeType) fitted.push(image);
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
 * 做不到时 pi 保留原图(可能只是图像库不可用);这里只在原图发出去必被供应商拒绝时
 * (超过解码像素上限,或超过字节上限)换成一行原因,否则同 pi 保留。
 */
export async function fitToolImages(content: ToolContent[]): Promise<ToolContent[]> {
  if (!content.some((block) => block.type === "image")) return content;
  const fitted: ToolContent[] = [];
  let changed = false;
  for (const block of content) {
    if (block.type !== "image") {
      fitted.push(block);
      continue;
    }
    const bytes = Buffer.from(block.data, "base64");
    const prepared = await prepareImage(bytes);
    if (!prepared.image) {
      if (sendable(bytes)) fitted.push(block);
      else {
        fitted.push({
          type: "text",
          text: `Image${block.name ? ` ${block.name}` : ""} was not sent: ${prepared.reason}.`,
        });
        changed = true;
      }
    } else if (!prepared.note && prepared.image.mimeType === block.mimeType) fitted.push(block);
    else {
      fitted.push({ ...block, ...prepared.image });
      if (prepared.note) fitted.push({ type: "text", text: prepared.note });
      changed = true;
    }
  }
  return changed ? fitted : content;
}

/** 原字节照发时供应商收不收:字节在上限内,且文件头声明的像素不超解码上限。 */
function sendable(bytes: Buffer): boolean {
  if (base64Size(bytes.length) >= IMAGE_LIMITS.maxBase64Bytes) return false;
  const mimeType = imageMimeType(bytes);
  const size = mimeType && imageSize(bytes, mimeType);
  return !size || size.widthPx * size.heightPx <= MAX_DECODE_PIXELS;
}

/** 一个尺寸上按 pi 的顺序试编码,返回第一个放得下的;JPEG 的低质量档只在前两种都放不下时才编码。 */
function encodeWithin(
  photon: Photon,
  image: PhotonImage,
  width: number,
  height: number,
  maxBase64Bytes: number,
): { bytes: Buffer; mimeType: "image/png" | "image/jpeg" } | undefined {
  const resized =
    width === image.get_width() && height === image.get_height()
      ? undefined
      : photon.resize(image, width, height, photon.SamplingFilter.Lanczos3);
  const source = resized ?? image;
  try {
    const png = { bytes: Buffer.from(source.get_bytes()), mimeType: "image/png" as const };
    const [first, ...rest] = JPEG_QUALITIES;
    const jpeg = {
      bytes: Buffer.from(source.get_bytes_jpeg(first as number)),
      mimeType: "image/jpeg" as const,
    };
    const ok = (c: { bytes: Buffer }) => base64Size(c.bytes.length) < maxBase64Bytes;
    for (const candidate of jpeg.bytes.length < png.bytes.length ? [jpeg, png] : [png, jpeg])
      if (ok(candidate)) return candidate;
    for (const quality of rest) {
      const lower = {
        bytes: Buffer.from(source.get_bytes_jpeg(quality)),
        mimeType: "image/jpeg" as const,
      };
      if (ok(lower)) return lower;
    }
    return undefined;
  } finally {
    resized?.free();
  }
}

/** 结果里的一句说明:转了什么格式、从多大缩到多大、坐标怎么换算。照 pi formatDimensionNote 与 conversionHint 的内容。 */
function describe(d: {
  converted: string | undefined;
  from?: { width: number; height: number };
  width: number;
  height: number;
  sent: number;
  mimeType: string;
}): string {
  const resized =
    d.from && `resized from ${d.from.width}x${d.from.height} to ${d.width}x${d.height}`;
  // 尺寸没超、只是字节超了:原尺寸重新编码。
  const steps =
    [d.converted && `converted from ${d.converted}`, resized].filter(Boolean).join(", ") ||
    "re-encoded";
  const head = `${steps.charAt(0).toUpperCase()}${steps.slice(1)} and sent as ${d.mimeType} (${d.sent} bytes)`;
  return d.from
    ? `${head}; multiply coordinates by ${(d.from.width / d.width).toFixed(2)} to map to the original.`
    : `${head}.`;
}

// —— EXIF 方向:照 pi utils/exif-orientation.ts。重新编码会丢掉 EXIF,先把方向落到像素上。——

function tiffOrientation(bytes: Uint8Array, start: number): number {
  if (start + 8 > bytes.length) return 1;
  const le = bytes[start] === 0x49 && bytes[start + 1] === 0x49;
  const at = (i: number) => bytes[i] as number;
  const read16 = (i: number) => (le ? at(i) | (at(i + 1) << 8) : (at(i) << 8) | at(i + 1));
  const read32 = (i: number) =>
    (le
      ? at(i) | (at(i + 1) << 8) | (at(i + 2) << 16) | (at(i + 3) << 24)
      : (at(i) << 24) | (at(i + 1) << 16) | (at(i + 2) << 8) | at(i + 3)) >>> 0;
  const ifd = start + read32(start + 4);
  if (ifd + 2 > bytes.length) return 1;
  const entries = read16(ifd);
  for (let i = 0; i < entries; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > bytes.length) return 1;
    if (read16(entry) === 0x0112) {
      const value = read16(entry + 8);
      return value >= 1 && value <= 8 ? value : 1;
    }
  }
  return 1;
}

const exifHeader = (bytes: Uint8Array, at: number) =>
  Buffer.from(
    bytes.buffer,
    bytes.byteOffset + at,
    Math.min(6, Math.max(0, bytes.length - at)),
  ).equals(Buffer.from("Exif\0\0", "latin1"));

function exifOrientation(bytes: Uint8Array): number {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) {
    // JPEG:逐段找 APP1 里的 Exif。
    for (let at = 2; at < buf.length - 1; ) {
      if (buf[at] !== 0xff) return 1;
      if (buf[at + 1] === 0xff) {
        at++;
        continue;
      }
      if (buf[at + 1] === 0xe1 && at + 10 <= buf.length && exifHeader(buf, at + 4))
        return tiffOrientation(buf, at + 10);
      if (at + 4 > buf.length) return 1;
      at += 2 + buf.readUInt16BE(at + 2);
    }
    return 1;
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    // WebP:找 EXIF 块;有的文件在 TIFF 头前还带 "Exif\0\0"。
    for (let at = 12; at + 8 <= buf.length; ) {
      const size = buf.readUInt32LE(at + 4);
      const data = at + 8;
      if (buf.toString("ascii", at, at + 4) === "EXIF") {
        if (data + size > buf.length) return 1;
        return tiffOrientation(buf, size >= 6 && exifHeader(buf, data) ? data + 6 : data);
      }
      at = data + size + (size % 2);
    }
  }
  return 1;
}

/** 转 90 度:按像素搬,得到宽高互换的新图。 */
function rotate90(
  photon: Photon,
  image: PhotonImage,
  target: (x: number, y: number, w: number, h: number) => number,
): PhotonImage {
  const w = image.get_width();
  const h = image.get_height();
  const src = image.get_raw_pixels();
  const dst = new Uint8Array(src.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const from = (y * w + x) * 4;
      dst.set(src.subarray(from, from + 4), target(x, y, w, h) * 4);
    }
  return new photon.PhotonImage(dst, h, w);
}

/** 翻转原地改;旋转返回新图,调用方释放旧图。 */
function applyExifOrientation(photon: Photon, image: PhotonImage, bytes: Uint8Array): PhotonImage {
  const clockwise = (x: number, y: number, _w: number, h: number) => x * h + (h - 1 - y);
  const counter = (x: number, y: number, w: number, h: number) => (w - 1 - x) * h + y;
  switch (exifOrientation(bytes)) {
    case 2:
      photon.fliph(image);
      return image;
    case 3:
      photon.fliph(image);
      photon.flipv(image);
      return image;
    case 4:
      photon.flipv(image);
      return image;
    case 5: {
      const rotated = rotate90(photon, image, clockwise);
      photon.fliph(rotated);
      return rotated;
    }
    case 6:
      return rotate90(photon, image, clockwise);
    case 7: {
      const rotated = rotate90(photon, image, counter);
      photon.fliph(rotated);
      return rotated;
    }
    case 8:
      return rotate90(photon, image, counter);
    default:
      return image;
  }
}
