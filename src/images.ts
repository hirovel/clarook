// 用户与工具共用同一图片值,不经 OCR 或路径占位替代。
import { crc32 } from "node:zlib";

export type ImageInput = {
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
  name?: string;
};

export function imageDataUrl(image: ImageInput): string {
  return `data:${image.mimeType};base64,${image.data}`;
}

export function imageBytes(image: ImageInput): number {
  return Buffer.byteLength(image.data, "base64");
}

export function imageDescription(image: ImageInput, index = 0): string {
  return `[Image ${index + 1}: ${image.name ?? image.mimeType}, ${imageBytes(image)} bytes; visual tokens unknown before response]`;
}

export function imageSummary(images?: readonly ImageInput[]): string {
  return images?.length ? images.map(imageDescription).join("\n") : "";
}

/** 按文件头识别,文件扩展名不决定模型收到的 MIME。 */
export function imageMimeType(bytes: Uint8Array): ImageInput["mimeType"] | undefined {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    head.length >= 8 &&
    head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (head.length >= 3 && head[0] === 255 && head[1] === 216 && head[2] === 255)
    return "image/jpeg";
  if (head.length >= 6 && ["GIF87a", "GIF89a"].includes(head.toString("ascii", 0, 6)))
    return "image/gif";
  if (
    head.length >= 12 &&
    head.toString("ascii", 0, 4) === "RIFF" &&
    head.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return undefined;
}

/**
 * 认 BMP 文件头:只靠 "BM" 两字节会把普通文本当成图片,再核对头部字段。照 pi utils/mime.ts 的 isBmp。
 * 模型不收 BMP;读到时转成 PNG(image-process.ts)。
 */
export function isBmp(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (head.length < 26 || head.toString("ascii", 0, 2) !== "BM") return false;
  const fileSize = head.readUInt32LE(2);
  const pixelOffset = head.readUInt32LE(10);
  const dibSize = head.readUInt32LE(14);
  if (fileSize !== 0 && fileSize < 26) return false;
  if (pixelOffset < 14 + dibSize) return false;
  if (fileSize !== 0 && pixelOffset >= fileSize) return false;
  const [planes, bits] =
    dibSize === 12
      ? [head.readUInt16LE(22), head.readUInt16LE(24)]
      : dibSize >= 40 && dibSize <= 124 && head.length >= 30
        ? [head.readUInt16LE(26), head.readUInt16LE(28)]
        : [0, 0];
  return planes === 1 && [1, 4, 8, 16, 24, 32].includes(bits);
}

/** 外部给出的图片:MIME 必须与文件头一致,不信任声明值。 */
export function checkedImages(value: unknown): ImageInput[] {
  if (!Array.isArray(value)) throw new Error("images must be an array.");
  return value.map((image) => {
    if (typeof image?.data !== "string")
      throw new Error("Expected an image with base64 data and a mimeType.");
    const mimeType = imageMimeType(Buffer.from(image.data.slice(0, 24), "base64"));
    if (!mimeType || mimeType !== image.mimeType)
      throw new Error("Invalid image MIME or signature.");
    return {
      mimeType,
      data: image.data,
      ...(typeof image.name === "string" && { name: image.name }),
    };
  });
}

/** PNG 的分块校验和都对,并且以 IEND 结尾:下载中断或损坏的文件在这里就能认出,不用解码。 */
export function isIntactPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 8; at + 12 <= bytes.length; ) {
    const end = at + 8 + view.getUint32(at);
    if (end + 4 > bytes.length || crc32(bytes.subarray(at + 4, end)) !== view.getUint32(end))
      return false;
    if (view.getUint32(at + 4) === 0x49454e44) return true;
    at = end + 4;
  }
  return false;
}

export type ImageSize = { widthPx: number; heightPx: number };

/** 读图片头得到像素尺寸;认不出返回 undefined。 */
export function imageDimensions(base64: string, mimeType: string): ImageSize | undefined {
  return imageSize(Buffer.from(base64, "base64"), mimeType);
}

/** 同 imageDimensions,直接读字节。参数写成 Uint8Array:这份声明随包发布,使用方不一定装了 Node 的类型。 */
export function imageSize(bytes: Uint8Array, mimeType: string): ImageSize | undefined {
  try {
    const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (mimeType === "image/png") {
      // 签名 8 字节,随后是 IHDR 块:宽高各 4 字节大端。
      if (data.length < 24 || data.readUInt32BE(0) !== 0x89504e47) return undefined;
      return { widthPx: data.readUInt32BE(16), heightPx: data.readUInt32BE(20) };
    }
    if (mimeType === "image/gif") {
      const signature = data.subarray(0, 6).toString("ascii");
      if (data.length < 10 || (signature !== "GIF87a" && signature !== "GIF89a")) return undefined;
      return { widthPx: data.readUInt16LE(6), heightPx: data.readUInt16LE(8) };
    }
    if (mimeType === "image/jpeg") {
      if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) return undefined;
      // 逐段跳过,直到帧头。标记前可以有任意个 0xFF 填充字节,解码器会跳过它们,这里也要跳:
      // 否则一个填充字节就能让段长度读错位,落到注释段里伪造的小尺寸上,绕过像素上限。
      for (let at = 2; at + 9 < data.length; ) {
        if (data[at] !== 0xff) {
          at++;
          continue;
        }
        while (data[at + 1] === 0xff) at++;
        if (at + 9 >= data.length) return undefined;
        const marker = data[at + 1] as number;
        // SOF0 到 SOF15 都是帧头,除了 C4(哈夫曼表)、C8(保留)、CC(算术编码条件)。
        if (
          marker >= 0xc0 &&
          marker <= 0xcf &&
          marker !== 0xc4 &&
          marker !== 0xc8 &&
          marker !== 0xcc
        )
          return { widthPx: data.readUInt16BE(at + 7), heightPx: data.readUInt16BE(at + 5) };
        // 扫描数据开始了还没有帧头:不是能按头部判断大小的文件。
        if (marker === 0xda) return undefined;
        const length = data.readUInt16BE(at + 2);
        if (length < 2) return undefined;
        at += 2 + length;
      }
      return undefined;
    }
    if (mimeType === "image/bmp") {
      // OS/2 的 12 字节头里宽高是 16 位,其余是 32 位;高度为负表示自上而下。
      if (!isBmp(data)) return undefined;
      return data.readUInt32LE(14) === 12
        ? { widthPx: data.readUInt16LE(18), heightPx: data.readUInt16LE(20) }
        : { widthPx: Math.abs(data.readInt32LE(18)), heightPx: Math.abs(data.readInt32LE(22)) };
    }
    if (mimeType === "image/webp") {
      if (data.length < 30 || data.toString("ascii", 0, 4) !== "RIFF") return undefined;
      if (data.toString("ascii", 8, 12) !== "WEBP") return undefined;
      const chunk = data.toString("ascii", 12, 16);
      if (chunk === "VP8 " || chunk === "VP8L") return webpFrameSize(data, 12);
      if (chunk === "VP8X") return extendedWebpSize(data);
    }
  } catch {
    // 数据不完整:当作认不出。
  }
  return undefined;
}

/** 一个 VP8 或 VP8L 块里写的帧尺寸;at 指向块名。 */
function webpFrameSize(data: Buffer, at: number): ImageSize {
  if (data.toString("ascii", at, at + 4) === "VP8 ")
    return {
      widthPx: data.readUInt16LE(at + 14) & 0x3fff,
      heightPx: data.readUInt16LE(at + 16) & 0x3fff,
    };
  const bits = data.readUInt32LE(at + 9);
  return { widthPx: (bits & 0x3fff) + 1, heightPx: ((bits >> 14) & 0x3fff) + 1 };
}

/**
 * 带扩展头的 WebP:画布与各帧取大的。规范要求单帧图的两者相等,但解码器按帧的尺寸分配内存,
 * 没有动画标志时还会跳过动画帧去解后面的:
 * 54 字节的文件写着 2001×1 的画布、16000×16000 的帧,能占 2 GB、跑 6 秒。
 */
function extendedWebpSize(data: Buffer): ImageSize {
  const canvas = { widthPx: data.readUIntLE(24, 3) + 1, heightPx: data.readUIntLE(27, 3) + 1 };
  const scan = (from: number, end: number) => {
    for (let at = from; at + 18 <= end; ) {
      const chunk = data.toString("ascii", at, at + 4);
      const size = data.readUInt32LE(at + 4);
      const next = at + 8 + size + (size % 2);
      if (chunk === "VP8 " || chunk === "VP8L") {
        const frame = webpFrameSize(data, at);
        canvas.widthPx = Math.max(canvas.widthPx, frame.widthPx);
        canvas.heightPx = Math.max(canvas.heightPx, frame.heightPx);
      } else if (chunk === "ANMF") scan(at + 24, Math.min(end, next)); // 16 字节参数之后是它自己的图像块。
      at = next;
    }
  };
  scan(12, data.length);
  return canvas;
}

/** 认不出尺寸时每张图的估算(token)。 */
const IMAGE_TOKENS_UNKNOWN = 1200;
/** 32px 方块数的上限与每块的 token 倍率。 */
const PATCH_BUDGET = 2500;
const PATCH_TOKENS = 1.2;

/**
 * 一张图的输入 token 估算:覆盖它要几个 32px 方块,超过预算按预算算(大图先缩小),乘倍率。
 * 规则取自 OpenAI 视觉文档的 patch 计法(高细节档 2500 块、1.2 倍);别家算法不同,这里只要量级随尺寸变化。
 */
export function imageTokens(image: Pick<ImageInput, "data" | "mimeType">): number {
  const size = imageDimensions(image.data, image.mimeType);
  if (!size?.widthPx || !size.heightPx) return IMAGE_TOKENS_UNKNOWN;
  const patches = Math.ceil(size.widthPx / 32) * Math.ceil(size.heightPx / 32);
  return Math.ceil(Math.min(patches, PATCH_BUDGET) * PATCH_TOKENS);
}
