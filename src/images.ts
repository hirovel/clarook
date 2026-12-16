// 用户与工具共用同一图片值,不经 OCR 或路径占位替代。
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

export type ImageSize = { widthPx: number; heightPx: number };

/** 读图片头得到像素尺寸;认不出返回 undefined。 */
export function imageDimensions(base64: string, mimeType: string): ImageSize | undefined {
  try {
    const data = Buffer.from(base64, "base64");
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
      // 逐段跳过,直到帧头(SOF0 到 SOF2)。
      for (let at = 2; at + 9 < data.length; ) {
        if (data[at] !== 0xff) {
          at++;
          continue;
        }
        const marker = data[at + 1] as number;
        if (marker >= 0xc0 && marker <= 0xc2)
          return { widthPx: data.readUInt16BE(at + 7), heightPx: data.readUInt16BE(at + 5) };
        const length = data.readUInt16BE(at + 2);
        if (length < 2) return undefined;
        at += 2 + length;
      }
      return undefined;
    }
    if (mimeType === "image/webp") {
      if (data.length < 30 || data.toString("ascii", 0, 4) !== "RIFF") return undefined;
      if (data.toString("ascii", 8, 12) !== "WEBP") return undefined;
      const chunk = data.toString("ascii", 12, 16);
      if (chunk === "VP8 ")
        return {
          widthPx: data.readUInt16LE(26) & 0x3fff,
          heightPx: data.readUInt16LE(28) & 0x3fff,
        };
      if (chunk === "VP8L") {
        const bits = data.readUInt32LE(21);
        return { widthPx: (bits & 0x3fff) + 1, heightPx: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (chunk === "VP8X")
        return { widthPx: data.readUIntLE(24, 3) + 1, heightPx: data.readUIntLE(27, 3) + 1 };
    }
  } catch {
    // 数据不完整:当作认不出。
  }
  return undefined;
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
