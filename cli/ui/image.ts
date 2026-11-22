// 图片:组件只在行里放一个记号(哪张图、占几列几行),由渲染器在知道它实际露出多少行之后再发协议序列。
// 这样滚动时裁剪、重复摆放时不重传数据,都在渲染器一处决定,组件不关心协议。
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { getCapabilities, hyperlink, IMAGE_MARK as MARK } from "./capabilities.js";
import type { Component } from "./component.js";
import { truncateToWidth } from "./text.js";

export interface ImageSize {
  widthPx: number;
  heightPx: number;
}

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

let cellSize: ImageSize = { widthPx: 9, heightPx: 18 };
/** 一个字符格的像素尺寸。渲染器启动时向终端查询,查不到用常见值。 */
export const getCellSize = (): ImageSize => cellSize;
export function setCellSize(size: ImageSize): void {
  cellSize = size;
}

/** 图片按比例缩进给定的格数里,占多少列多少行。 */
export function fitImage(
  image: ImageSize,
  maxColumns: number,
  maxRows: number | undefined,
  cell: ImageSize = cellSize,
): { columns: number; rows: number } {
  const columns = Math.max(1, Math.floor(maxColumns));
  const rows = maxRows === undefined ? undefined : Math.max(1, Math.floor(maxRows));
  const width = Math.max(1, image.widthPx);
  const height = Math.max(1, image.heightPx);
  const byWidth = (columns * cell.widthPx) / width;
  const scale = rows === undefined ? byWidth : Math.min(byWidth, (rows * cell.heightPx) / height);
  const fitted = Math.ceil((height * scale) / cell.heightPx);
  return {
    columns: Math.max(1, Math.min(columns, Math.ceil((width * scale) / cell.widthPx))),
    rows: Math.max(1, rows === undefined ? fitted : Math.min(rows, fitted)),
  };
}

/** 渲染器按编号取图。组件被回收后条目自动消失。 */
const registry = new Map<number, WeakRef<Image>>();
const reclaim = new FinalizationRegistry<number>((id) => registry.delete(id));
let nextId = 1;

const MARK_END = "\x07";

export interface ImageMark {
  image: Image;
  id: number;
  columns: number;
  rows: number;
  /** 记号在行里的位置之前的文字(缩进)。 */
  before: string;
}

/** 行里的图片记号;没有或图片已被回收时返回 undefined。 */
export function imageMark(line: string): ImageMark | undefined {
  const at = line.indexOf(MARK);
  if (at === -1) return undefined;
  const end = line.indexOf(MARK_END, at);
  const [id, columns, rows] = line
    .slice(at + MARK.length, end)
    .split(";")
    .map(Number);
  const image = id === undefined ? undefined : registry.get(id)?.deref();
  if (!image || !columns || !rows) return undefined;
  return { image, id: id as number, columns, rows, before: line.slice(0, at) };
}

const chunked = (control: string, data: string): string => {
  // Kitty 协议要求每段数据不超过 4096 字节,除最后一段外都带 m=1。
  const SIZE = 4096;
  if (data.length <= SIZE) return `\x1b_G${control};${data}\x1b\\`;
  let out = "";
  for (let at = 0; at < data.length; at += SIZE) {
    const more = at + SIZE < data.length ? 1 : 0;
    out += `\x1b_G${at === 0 ? `${control},` : ""}m=${more};${data.slice(at, at + SIZE)}\x1b\\`;
  }
  return out;
};

/** 图片只露出一部分时的裁剪:从上面藏起 hiddenRows 行,露出 visibleRows 行。 */
function cropControl(mark: ImageMark, hiddenRows: number, visibleRows: number): string {
  if (hiddenRows === 0 && visibleRows >= mark.rows) return `c=${mark.columns},r=${mark.rows}`;
  const height = mark.image.size.heightPx;
  const top = Math.floor((height * hiddenRows) / mark.rows);
  const bottom = Math.min(height, Math.ceil((height * (hiddenRows + visibleRows)) / mark.rows));
  return `c=${mark.columns},r=${visibleRows},y=${top},h=${Math.max(1, bottom - top)}`;
}

/** Kitty:传输并摆放。C=1 让光标留在原地,q=2 不要终端应答。 */
export function kittyTransmit(mark: ImageMark, hiddenRows = 0, visibleRows = mark.rows): string {
  return chunked(
    `a=T,f=100,q=2,C=1,i=${mark.id},${cropControl(mark, hiddenRows, visibleRows)}`,
    mark.image.data,
  );
}
/** Kitty:数据已经传过,只再摆放一次。 */
export function kittyPlace(mark: ImageMark, hiddenRows = 0, visibleRows = mark.rows): string {
  return `\x1b_Ga=p,q=2,C=1,i=${mark.id},${cropControl(mark, hiddenRows, visibleRows)}\x1b\\`;
}
export const kittyDeleteImage = (id: number): string => `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`;
export const kittyDeleteAllImages = (): string => "\x1b_Ga=d,d=A,q=2\x1b\\";
/** 只撤掉摆放,终端里的图片数据留着,之后可以直接再摆。 */
export const kittyDeleteAllPlacements = (): string => "\x1b_Ga=d,d=a,q=2\x1b\\";

function iterm2(data: string, columns: number): string {
  const size = Buffer.byteLength(data, "base64");
  return `\x1b]1337;File=inline=1;size=${size};width=${columns};height=auto;preserveAspectRatio=1:${data}\x07`;
}

export interface ImageTheme {
  fallbackColor: (text: string) => string;
}
export interface ImageOptions {
  maxWidthCells?: number;
  maxHeightCells?: number;
  filename?: string;
}

/** 终端显示不了图片时的一行文字说明。 */
export function imageFallback(
  mimeType: string,
  size: ImageSize | undefined,
  filename?: string,
): string {
  const parts: string[] = [];
  if (filename) {
    const home = homedir();
    const shown =
      home && filename.startsWith(`${home}/`) ? `~${filename.slice(home.length)}` : filename;
    parts.push(
      getCapabilities().hyperlinks && isAbsolute(filename)
        ? hyperlink(shown, pathToFileURL(filename).href)
        : shown,
    );
  }
  parts.push(`[${mimeType}]`);
  if (size) parts.push(`${size.widthPx}x${size.heightPx}`);
  return `[Image: ${parts.join(" ")}]`;
}

export class Image implements Component {
  readonly id = nextId++;
  readonly size: ImageSize;

  constructor(
    readonly data: string,
    private readonly mimeType: string,
    private readonly theme: ImageTheme,
    private readonly options: ImageOptions = {},
  ) {
    this.size = imageDimensions(data, mimeType) ?? { widthPx: 800, heightPx: 600 };
    registry.set(this.id, new WeakRef(this));
    reclaim.register(this, this.id);
  }

  invalidate(): void {}

  render(width: number): string[] {
    const protocol = getCapabilities().images;
    if (!protocol)
      return [
        truncateToWidth(
          this.theme.fallbackColor(imageFallback(this.mimeType, this.size, this.options.filename)),
          width,
        ),
      ];
    const maxColumns = Math.max(1, Math.min(width - 2, this.options.maxWidthCells ?? 60));
    // 没给高度上限时,不让图片比它的宽度占的像素还高。
    const maxRows =
      this.options.maxHeightCells ??
      Math.max(1, Math.ceil((maxColumns * cellSize.widthPx) / cellSize.heightPx));
    const { columns, rows } = fitImage(this.size, maxColumns, maxRows);
    const blank = Array.from({ length: rows - 1 }, () => "");
    if (protocol === "kitty") return [`${MARK}${this.id};${columns};${rows}${MARK_END}`, ...blank];
    // iTerm2 画完后光标停在图片下方:先空出各行,在最后一行回到顶上再画。
    return [...blank, `${rows > 1 ? `\x1b[${rows - 1}A` : ""}${iterm2(this.data, columns)}`];
  }
}
