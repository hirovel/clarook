// @文件引用:输入里 @路径 指向存在的文本文件时,把文件内容附在消息后面。
// 附上的内容就是用户消息的一部分:落盘、上屏、检视器里都完整可见,没有隐藏的注入。
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { BEFORE_AT } from "./ui/text.js";

const ATTACH_MAX_BYTES = 50 * 1024;

export type Attachment = {
  ref: string;
  path: string;
  bytes: number;
  skipped?: string;
  /** 调用方已把这个文件作为图片附上;正文里不再放内容。 */
  image?: true;
  /** 附的是名字里就带 #行号 的文件,不是另一个文件的那几行。 */
  named?: true;
};

// 引号明确界定含空格的路径,不从后续自然语言猜测文件名。
// 补全含空格的路径会加上引号,行号接在引号后面。
const FILE_REF = new RegExp(
  `${BEFORE_AT}@(?:"([^"\\r\\n]+)"(#\\d+(?:-\\d+)?)?|'([^'\\r\\n]+)'(#\\d+(?:-\\d+)?)?|([^\\s@"'\`<>]+))`,
  "gu",
);
/** 没有引号的路径后面跟着的句子:从第一个全角标点起,或末尾的半角标点。 */
const AFTER_REF =
  /[\uff0c\u3002\u3001\uff1b\uff1a\uff01\uff1f\u2026\uff08\uff09\u3008-\u3011\u2018\u2019\u201c\u201d].*$|[,.;:!?)\]}]+$/u;

/** 中文、日文、韩文接着写时不留空格,中间也可能隔一个半角标点:文件名可能在这些位置之前就结束了。 */
const MAY_END =
  /(?<=[^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const EXTENSION = /\.[A-Za-z0-9]+$/;
/** 一处引用最多试这么多个更短的写法。 */
const MAX_SHORTER = 8;

/** 只附几行:a.ts#12-20,一行写 a.ts#12。名字本来就这样的文件优先,整份附上。 */
const LINES = /#(\d+)(?:-(\d+))?$/;
/** 编译器、搜索结果与网页链接里的行号写法。不当成只附几行(冒号后面也可能是别的),只说该怎么写。 */
const OTHER_LINES = /(?::|#L)(\d+)(?:-L?(\d+))?(?::\d+)?$/;
/** 只附几行时,整份文件要读进来数行。 */
const RANGE_FILE_MAX_BYTES = 20 * 1024 * 1024;

const BLOCK_OPEN = '<file name="';
const BLOCK_CLOSE = "</file>";
/** 缩放或转码过的图片引用的说明句,发送时接在正文后(见 image-process.ts 的 describe)。 */
const IMAGE_NOTE = /^@.+: .+ and sent as image\/[a-z]+ \(\d+ bytes\)/;
const isImageNotes = (text: string): boolean =>
  text.split("\n").every((line) => IMAGE_NOTE.test(line));

/** lines:附的是哪几行、全文多少行(20-45 of 400);整份时不写。 */
const blockHead = (name: string, lines?: string): string =>
  `${BLOCK_OPEN}${name
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")}"${lines ? ` lines="${lines}"` : ""}>\n`;

/** 块头不会比这更长。 */
const HEAD_MAX = 16_384;

/** 这一块若是引用 ref 的附件,给出它的头。末行可能收到了文件末尾,只核对起始行。 */
function headOf(block: string, ref: string): string | undefined {
  const asked = LINES.exec(ref);
  const found = asked ? /^[^\n]* lines="((\d+)-\d+ of \d+)">\n/.exec(block) : undefined;
  const lines = found && Number(found[2]) === Number(asked?.[1]) ? found[1] : undefined;
  const head = lines ? blockHead(ref.replace(LINES, ""), lines) : blockHead(ref);
  return block.startsWith(head) ? head : undefined;
}

export type SentAttachments = {
  /** 用户的原话。 */
  text: string;
  files: { name: string; content: string }[];
  /** 附件之后的图片说明句,没有就是空串。 */
  rest: string;
};

/**
 * 从发出的消息里认回附件。消息只是一段文字,用户也能打出同样的标记,所以只认与发送时完全对得上的:
 * 从某处到末尾全是附件块,每块按先后对应原话里的一个 @引用,同一引用只有一块。对不上返回 undefined,由调用方原样显示。
 */
export function sentAttachments(sent: string): SentAttachments | undefined {
  let end = sent.length;
  let rest = "";
  const tail = sent.lastIndexOf(`\n${BLOCK_CLOSE}\n\n`);
  if (tail >= 0) {
    const after = tail + BLOCK_CLOSE.length + 3;
    if (isImageNotes(sent.slice(after))) {
      rest = sent.slice(after);
      end = after - 2;
    }
  }
  const message = sent.slice(0, end);
  if (!message.endsWith(`\n${BLOCK_CLOSE}`)) return undefined;
  for (
    let cut = message.indexOf(`\n\n${BLOCK_OPEN}`);
    cut >= 0;
    cut = message.indexOf(`\n\n${BLOCK_OPEN}`, cut + 1)
  ) {
    const text = message.slice(0, cut);
    const files = blocksOf(message.slice(cut + 2), [...new Set(fileRefs(text))]);
    if (files) return { text, files, rest };
  }
  return undefined;
}

/** 把一串附件块逐个对上引用。文件内容里也有同样的标记时切不准,对不上就返回 undefined。 */
function blocksOf(blocks: string, refs: readonly string[]): SentAttachments["files"] | undefined {
  const files: SentAttachments["files"] = [];
  let next = 0;
  for (const block of blocks.slice(0, -BLOCK_CLOSE.length - 1).split(`\n${BLOCK_CLOSE}\n\n`)) {
    const at = refs.findIndex((ref, i) => i >= next && headOf(block, ref) !== undefined);
    const name = refs[at];
    if (name === undefined) return undefined;
    next = at + 1;
    files.push({ name, content: block.slice(headOf(block, name)?.length) });
  }
  return files;
}

/**
 * 一条消息里用户打的那部分:去掉发送时拼在后面的附件块与图片说明句。
 * 附件从第一个对得上引用的块算起,引用只认第一块之前写的:文件内容里仿造的块与 @引用不会算成用户的话。
 * unnamed:附件在正文里没有引用(模板改写过),或那几块是用户自己打的,分不清;重新发送时带不上,要说明。
 */
export function typedPart(sent: string): { text: string; unnamed: boolean } {
  const tail = sent.lastIndexOf("\n\n");
  const body = tail >= 0 && isImageNotes(sent.slice(tail + 2)) ? sent.slice(0, tail) : sent;
  const first = body.indexOf(`\n\n${BLOCK_OPEN}`);
  // 附件总在末尾:后面还有话的,是用户自己写的标记。
  if (first < 0 || !body.endsWith(`\n${BLOCK_CLOSE}`)) return { text: body, unnamed: false };
  const refs = fileRefs(body.slice(0, first));
  for (let cut = first; cut >= 0; cut = body.indexOf(`\n\n${BLOCK_OPEN}`, cut + 1)) {
    const block = body.slice(cut + 2, cut + 2 + HEAD_MAX);
    if (refs.some((ref) => headOf(block, ref) !== undefined))
      return { text: body.slice(0, cut), unnamed: false };
  }
  return { text: body.slice(0, first), unnamed: true };
}

/**
 * source 里的 @引用,按出现顺序。没有引号又连着标点或文字的给几个,从长到短:照原样的、去掉标点的、
 * 到下一段文字之前为止的。文件名里可以有标点和中文,哪一个指着文件由调用方看。
 */
export const fileRefs = (source: string): string[] => refGroups(source).flat();

const refGroups = (source: string): string[][] =>
  [...source.matchAll(FILE_REF)].map(([, double, a, single, b, bare]) => {
    if (bare === undefined) return [`${double ?? single}${a ?? b ?? ""}`];
    const path = bare.replace(AFTER_REF, "").replace(AFTER_REF, "");
    const shorter = [...path.matchAll(MAY_END)]
      .slice(0, MAX_SHORTER)
      .map((end) => path.slice(0, end.index).replace(AFTER_REF, ""))
      // 扩展名只在后半截上:那是另一个文件的名字,不是前半截后面接着写的话。
      .filter((name) => !EXTENSION.test(path) || EXTENSION.test(name.replace(LINES, "")))
      .reverse();
    return [...new Set([bare, path, ...shorter])].filter(Boolean);
  });

const isFile = (path: string): boolean => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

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
  const seen = new Set<string>();
  const names = (ref: string) =>
    isFile(resolve(cwd, ref)) || (LINES.test(ref) && isFile(resolve(cwd, ref.replace(LINES, ""))));
  // 最长的那个指着文件的才算;都不是文件时逐个看,好说明行号该怎么写。
  const refs = refGroups(source).flatMap((group) => {
    const named = group.find(names);
    return named === undefined ? group : [named];
  });
  for (const ref of refs) {
    let path = resolve(cwd, ref);
    const asked = LINES.exec(ref);
    const range = asked && !existsSync(path) ? asked : undefined;
    if (range) path = resolve(cwd, ref.slice(0, range.index));
    const from = Number(range?.[1]);
    const to = Number(range?.[2] ?? from);
    const key = range ? `${path}#${from}-${to}` : path;
    if (seen.has(key)) continue;
    if (images?.has(path)) {
      seen.add(key);
      attachments.push({ ref, path, bytes: 0, image: true });
      continue;
    }
    let size: number | undefined;
    const skip = (why: string) =>
      attachments.push({ ref, path, bytes: size ?? 0, skipped: `${why}, not attached` });
    const limit = range ? RANGE_FILE_MAX_BYTES : ATTACH_MAX_BYTES;
    try {
      const stat = statSync(path);
      if (!stat.isFile()) continue;
      size = stat.size;
      if (size > limit) {
        skip(`exceeds ${limit} bytes`);
        continue;
      }
      // 同一份字节用于检查和正文,避免重复打开文件。
      const bytes = readFileSync(path);
      size = bytes.length;
      if (size > limit) {
        skip(`exceeds ${limit} bytes`);
        continue;
      }
      if (bytes.subarray(0, 8192).includes(0)) {
        skip("binary file");
        continue;
      }
      let content: string;
      try {
        // 不能把损坏或其他编码的字节悄悄替换为 U+FFFD;有效 UTF-8 保留 BOM。
        content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        skip("not valid UTF-8 text");
        continue;
      }
      let head = blockHead(ref);
      if (range) {
        const lines = content ? content.replace(/\n$/, "").split("\n") : [];
        if (from < 1 || to < from) {
          skip("line numbers go from low to high, starting at 1");
          continue;
        }
        if (from > lines.length) {
          skip(`the file has ${lines.length} line${lines.length === 1 ? "" : "s"}`);
          continue;
        }
        const last = Math.min(to, lines.length);
        content = lines.slice(from - 1, last).join("\n");
        size = Buffer.byteLength(content);
        if (size > ATTACH_MAX_BYTES) {
          skip(`these lines exceed ${ATTACH_MAX_BYTES} bytes`);
          continue;
        }
        head = blockHead(ref.slice(0, range.index), `${from}-${last} of ${lines.length}`);
      }
      seen.add(key);
      const named = asked && !range && isFile(resolve(cwd, ref.slice(0, asked.index)));
      attachments.push({ ref, path, bytes: size, ...(named && { named }) });
      blocks.push(`${head}${content}\n${BLOCK_CLOSE}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // 不带空格的长句会整句当成文件名,超过系统的上限。
      if (size === undefined && ["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(code ?? "")) {
        // 去掉行号才找得到文件:用户以为附上了那几行,要说一声。别的找不到多半是人名或包名,不出声。
        const colon = OTHER_LINES.exec(ref);
        const whole = colon ? ref.slice(0, colon.index) : ref;
        if (colon && isFile(resolve(cwd, whole)))
          skip(
            `write @${whole}#${colon[1]}${colon[2] ? `-${colon[2]}` : ""} to attach these lines`,
          );
        continue;
      }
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
