// @文件引用:输入里 @路径 指向存在的文本文件时,把文件内容附在消息后面。
// 附上的内容就是用户消息的一部分:落盘、上屏、检视器里都完整可见,没有隐藏的注入。
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

export const ATTACH_MAX_BYTES = 50 * 1024;

export type Attachment = {
  ref: string;
  path: string;
  bytes: number;
  skipped?: string;
  /** 调用方已把这个文件作为图片附上;正文里不再放内容。 */
  image?: true;
};

// 引号明确界定含空格的路径,不从后续自然语言猜测文件名。
const FILE_REF = /(^|\s)@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s@"'`<>]+))/g;

/** source 里的 @引用,按出现顺序。 */
const BLOCK_OPEN = '<file name="';
const BLOCK_CLOSE = "</file>";
/** 缩放或转码过的图片引用的说明句,发送时接在正文后(见 image-process.ts 的 describe)。 */
const IMAGE_NOTE = /^@.+: .+ and sent as image\/[a-z]+ \(\d+ bytes\)/;

/** 一条消息里用户打的那部分:去掉发送时拼在后面的附件块,以及块后面的图片说明句。 */
export function withoutAttachments(text: string): string {
  const cut = text.indexOf(`\n\n${BLOCK_OPEN}`);
  if (cut >= 0 && text.includes(BLOCK_CLOSE, cut)) return text.slice(0, cut);
  // 只附了图片时没有附件块:末段每一行都是图片说明句(@引用: … and sent as image/…)就去掉这一段。
  const tail = text.lastIndexOf("\n\n");
  return tail >= 0 &&
    text
      .slice(tail + 2)
      .split("\n")
      .every((line) => IMAGE_NOTE.test(line))
    ? text.slice(0, tail)
    : text;
}

export function fileRefs(source: string): string[] {
  return [...source.matchAll(FILE_REF)].map((m) => (m[2] ?? m[3] ?? m[4]) as string);
}

/**
 * 只读取 source 中的 @引用,把附件加到 message 后;生成正文不参与引用解释。
 * images 是调用方已作为图片附上的绝对路径,这些引用只登记,不读成文本。
 */
export function expandFileRefs(
  source: string,
  cwd = process.cwd(),
  message = source,
  images?: ReadonlySet<string>,
): { text: string; attachments: Attachment[] } {
  const attachments: Attachment[] = [];
  const blocks: string[] = [];
  for (const ref of fileRefs(source)) {
    const path = resolve(cwd, ref);
    if (attachments.some((a) => a.path === path && !a.skipped)) continue;
    if (images?.has(path)) {
      attachments.push({ ref, path, bytes: 0, image: true });
      continue;
    }
    let size: number | undefined;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      size = stat.size;
      if (size > ATTACH_MAX_BYTES) {
        attachments.push({
          ref,
          path,
          bytes: size,
          skipped: `exceeds ${ATTACH_MAX_BYTES} bytes, not attached`,
        });
        continue;
      }
      // 同一份字节用于检查和正文,避免重复打开文件。
      const bytes = readFileSync(path);
      size = bytes.length;
      if (size > ATTACH_MAX_BYTES) {
        attachments.push({
          ref,
          path,
          bytes: size,
          skipped: `exceeds ${ATTACH_MAX_BYTES} bytes, not attached`,
        });
        continue;
      }
      if (bytes.subarray(0, 8192).includes(0)) {
        attachments.push({ ref, path, bytes: size, skipped: "binary file, not attached" });
        continue;
      }
      let content: string;
      try {
        // 不能把损坏或其他编码的字节悄悄替换为 U+FFFD;有效 UTF-8 保留 BOM。
        content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        attachments.push({ ref, path, bytes: size, skipped: "not valid UTF-8 text, not attached" });
        continue;
      }
      attachments.push({ ref, path, bytes: size });
      const name = ref
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;");
      blocks.push(`${BLOCK_OPEN}${name}">\n${content}\n${BLOCK_CLOSE}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (size === undefined && (code === "ENOENT" || code === "ENOTDIR")) continue;
      attachments.push({
        ref,
        path,
        bytes: size ?? 0,
        skipped: `${(error as Error).message}; not attached`,
      });
    }
  }
  return {
    text: blocks.length > 0 ? `${message}\n\n${blocks.join("\n\n")}` : message,
    attachments,
  };
}
