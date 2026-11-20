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
