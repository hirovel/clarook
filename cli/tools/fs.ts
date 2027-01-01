// 文件三工具:read / write / edit。内核对它们一无所知,从 CLI 层注入。
// read 的截断策略可换:默认保头,自定义策略经 createReadTool 注入。
// read 传目录即列举:目录列举工具在各家退场,并进 read 省一个工具名。
// 描述文案的写法:每条说清输出形状、硬限制、失败原因与该换哪个工具;不写行为以外的话。
import {
  closeSync,
  createReadStream,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type } from "@sinclair/typebox";
import { prepareImage } from "../../src/image-process.js";
import { imageMimeType, isBmp } from "../../src/images.js";
import { errorMessage } from "../../src/providers/errors.js";
import { textResult } from "../../src/tool-result.js";
import { defineTool, described } from "../../src/tools.js";
import type { AfterWrite } from "./checks.js";
import { replacementsDiff } from "./diff.js";
import { capLineLength, keepHead, type TruncationPolicy } from "./truncate.js";

/** 整读上限;大文件走按行流式读取,不把整个文件拉进内存。 */
export const MAX_READ_BYTES = 20 * 1024 * 1024;

/** 不存在返回 null;超过读取上限返回 "too large",不把大文件整份读进内存。 */
export function readCurrent(path: string): Buffer | null | "too large" {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) throw new Error(`${path} is not a regular file`);
  if (st.size > MAX_READ_BYTES) return "too large";
  return readFileSync(path);
}

/**
 * 整份改写文件。打开就会截掉旧内容,之后失败(磁盘满、配额、网络盘断开)只剩半份:用改前的字节 before 写回,
 * 原本不存在(null)的删掉。没有改前字节(undefined)或写不回时照实说,并调用 lost。
 * 不用临时文件改名:那样会换掉 inode,硬链接、属主与扩展属性跟着变,只读目录里的文件也改不了。
 */
export function overwrite(
  path: string,
  after: Buffer,
  before: Buffer | null | undefined,
  lost?: () => void,
): void {
  try {
    writeFileSync(path, after);
  } catch (error) {
    // 没能打开:旧内容没动过。
    if ((error as NodeJS.ErrnoException).syscall === "open") throw error;
    let outcome = "The file may now be incomplete.";
    try {
      if (before) {
        writeFileSync(path, before);
        outcome = "The earlier contents were put back.";
      } else if (before === null) {
        // 经悬空的符号链接新建时,删的是链接指到的文件。
        rmSync(realpathSync(path));
        outcome = "No file was created.";
      } else lost?.();
    } catch (failure) {
      if (before)
        outcome = `The file is now incomplete: its earlier contents could not be put back (${errorMessage(failure)}).`;
      lost?.();
    }
    throw new Error(`${errorMessage(error)}. ${outcome}`, { cause: error });
  }
}

/** 判断二进制只看开头这么多字节。 */
const BINARY_SAMPLE_BYTES = 8192;

/** 开头一段里有 NUL 字节就算二进制,与 git 同一判据。 */
export const isBinary = (bytes: Buffer): boolean =>
  bytes.subarray(0, BINARY_SAMPLE_BYTES).includes(0);

/** 同一份头部采样同时判断支持的图片与其他二进制,避免重复打开文件。 */
function readFileHead(path: string): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(BINARY_SAMPLE_BYTES);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** 大文件的原文边读边记录,内存只保留所选行的可显示前缀。 */
async function readLargeRange(
  path: string,
  start: number,
  limit: number,
  maxLineChars: number,
  signal: AbortSignal,
  record?: (text: string) => void,
): Promise<{ lines: string[]; more: boolean; total?: number; clipped: boolean }> {
  const lines: string[] = [];
  let line = 1;
  let prefix = "";
  let clipped = false;
  let anyClipped = false;
  let rawLineStarted = false;
  const end = start + limit - 1;
  const beginRawLine = () => {
    if (rawLineStarted) return;
    if (lines.length > 0) record?.("\n");
    rawLineStarted = true;
  };
  const append = (part: string) => {
    if (line < start || line > end) return;
    beginRawLine();
    if (part) record?.(part);
    const room = Math.max(0, maxLineChars - prefix.length);
    prefix += part.slice(0, room);
    if (part.length > room) clipped = true;
  };
  const finish = () => {
    if (line >= start && line <= end) {
      beginRawLine();
      lines.push(clipped ? `${prefix}…[line truncated to ${maxLineChars} chars]` : prefix);
      anyClipped ||= clipped;
    }
    prefix = "";
    clipped = false;
    rawLineStarted = false;
    line++;
  };
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    signal.throwIfAborted();
    const text = String(chunk);
    let from = 0;
    for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", from)) {
      append(text.slice(from, at));
      finish();
      if (line > end) return { lines, more: true, clipped: anyClipped };
      from = at + 1;
    }
    append(text.slice(from));
  }
  finish(); // 与 split("\n") 一样,末尾换行后仍有一个空行。
  return { lines, more: false, total: line - 1, clipped: anyClipped };
}

/** 模型仍看到原正文;程序取得同一已批准范围的值,不额外读取全文。 */
function readResult(text: string) {
  return { ...textResult(text), structuredContent: text };
}

/** 内置 read 的执行函数;展开复制的工具对象仍带同一个函数,扩展同名替换的不在其中。 */
const builtinReads = new WeakSet<object>();

/** 是不是内置的 read(而不是扩展替换的同名工具)。 */
export const isBuiltinRead = (tool: { execute: object }): boolean => builtinReads.has(tool.execute);

export function createReadTool(
  opts: {
    truncate?: TruncationPolicy;
    maxLineChars?: number;
    cwd?: string;
    views?: FileViews;
  } = {},
) {
  const directory = resolve(opts.cwd ?? process.cwd());
  const truncate = opts.truncate ?? keepHead();
  const tool = defineTool({
    name: "read",
    outputSchema: Type.Union([
      Type.String({
        description: "The selected text or directory listing, including truncation notes.",
      }),
      Type.Object({
        type: Type.Literal("image"),
        data: Type.String(),
        mimeType: Type.String(),
        note: Type.Optional(Type.String()),
      }),
    ]),
    ...described({
      core:
        "Read a text file as numbered lines, or list a directory. Output stops at 2000 lines or 50 KiB; the result says how to continue. " +
        "Also returns PNG, JPEG, GIF, WebP and BMP images.",
      guidance:
        "Read a whole file when it fits; for a large file read one large range, not many small slices. " +
        "No need to read a file again right after editing it; the edit result already confirms the change.",
      rules:
        "ALWAYS read only the text range you need with offset and limit. NEVER re-read a file right after editing it.",
    }),
    parameters: Type.Object({
      path: Type.String({ description: "file or directory path, relative or absolute" }),
      offset: Type.Optional(
        Type.Integer({ minimum: 1, description: "starting line number, 1-based" }),
      ),
      limit: Type.Optional(
        Type.Integer({ minimum: 1, description: "maximum number of lines to return" }),
      ),
      maxOutputBytes: Type.Optional(
        Type.Integer({
          minimum: 51200,
          description: "byte budget above the 50 KiB default; the 2000-line limit still applies",
        }),
      ),
    }),
    concurrency: "parallel",
    async execute(args, ctx) {
      const { path, note: found } = locate(directory, args.path);
      const readText = (text: string) => readResult(found + text);
      const st = statSync(path);
      if (st.isDirectory()) {
        const listing = listDirectory(path);
        ctx.output?.write(listing);
        const shown = truncate(
          listing,
          args.maxOutputBytes ? { maxBytes: args.maxOutputBytes } : undefined,
        );
        return readText(
          shown.truncated
            ? `${shown.text}\n[${shown.note ?? "directory listing truncated"}; read a subdirectory or search by name to narrow the list]`
            : shown.text,
        );
      }
      // 记下这次读到的样子;只读了一部分也算看过当前这一版。
      opts.views?.note(path);
      const head = readFileHead(path);
      const mimeType = imageMimeType(head) ?? (isBmp(head) ? "image/bmp" : undefined);
      if (mimeType) {
        if (args.offset !== undefined || args.limit !== undefined)
          throw new Error("offset and limit are not supported for images.");
        if (st.size > MAX_READ_BYTES)
          throw new Error(
            `image is ${st.size} bytes; maximum is ${MAX_READ_BYTES} bytes (20 MiB).`,
          );
        const bytes = readFileSync(path);
        if (bytes.length > MAX_READ_BYTES)
          throw new Error(`image exceeds the ${MAX_READ_BYTES}-byte limit (20 MiB).`);
        const described = `${args.path} (${mimeType}, ${bytes.length} bytes)`;
        const prepared = await prepareImage(bytes, { signal: ctx.signal });
        if (!prepared.image)
          return readResult(`${found}Image ${described} was not sent: ${prepared.reason}.`);
        const note = `${found}Read image ${described}.${prepared.note ? ` ${prepared.note}` : ""}`;
        const image = { type: "image" as const, ...prepared.image };
        return {
          content: [
            { type: "text", text: note },
            { ...image, name: args.path },
          ],
          structuredContent: { ...image, note },
        };
      }
      const start = args.offset ?? 1;
      const limit = args.limit;
      if (
        !Number.isSafeInteger(start) ||
        start < 1 ||
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
      ) {
        throw new Error("offset and limit must be positive integers.");
      }
      if (st.size > MAX_READ_BYTES && limit === undefined) {
        throw new Error(
          `file is ${Math.round(st.size / 1024 / 1024)} MB; specify offset and limit to read a range without loading the whole file.`,
        );
      }
      if (isBinary(head)) {
        throw new Error(
          `${args.path} is a binary file (${st.size} bytes); supported images are PNG, JPEG, GIF, WebP and BMP.`,
        );
      }
      const maxLineChars = Math.max(
        opts.maxLineChars ?? 2000,
        args.maxOutputBytes ? Math.floor(args.maxOutputBytes / 4) - 100 : 0,
      );
      const capLine = capLineLength(maxLineChars);
      const range =
        st.size > MAX_READ_BYTES
          ? await readLargeRange(path, start, limit as number, maxLineChars, ctx.signal, (text) =>
              ctx.output?.write(text),
            )
          : undefined;
      const picked = range
        ? undefined
        : pickLines(readFileSync(path), start, limit, truncate.maxLines, maxLineChars);
      const total = range?.total ?? picked?.total;
      const count = range?.lines.length ?? picked?.count ?? 0;
      if (count === 0 && total !== undefined && start > total)
        throw new Error(`offset ${start} is beyond the end of the file (${total} lines).`);
      if (picked) ctx.output?.write(picked.body);
      const lineClipped = range?.clipped ?? picked?.clipped ?? false;
      // 只看开头几行的策略用不到后面的:几万行的文件不必逐行编号再丢掉。
      const seen = range ? range.lines.slice(0, truncate.maxLines) : (picked?.lines ?? []);
      const numberedLines = seen.map((l, i) => `${start + i}\t${range ? l : capLine(l)}`);
      const numbered = numberedLines.join("\n");
      const limits = {
        ...(seen.length < count && { totalLines: count }),
        ...(args.maxOutputBytes && { maxBytes: args.maxOutputBytes }),
      };
      // 没有要另说的就不传:自定义策略会把传来的限制当成用户指定的。
      const t = truncate(numbered, Object.keys(limits).length ? limits : undefined);
      const source = ctx.output?.path ? `; original selected text: ${ctx.output.path}` : "";
      const lineNote = lineClipped
        ? `\n[one or more lines shortened; raise maxOutputBytes to see more of each line${source}]`
        : "";
      if (!t.truncated && !range?.more && (!picked || start - 1 + count >= picked.total))
        return readText(t.text + lineNote);
      const shownLines = t.text.split("\n");
      const completeLines =
        !lineClipped && shownLines.every((line, i) => line === numberedLines[i]);
      const next = completeLines
        ? `continue with offset=${start + shownLines.length}`
        : lineClipped
          ? `one or more selected lines are shortened; raise maxOutputBytes or read fewer lines${source}`
          : `current line is incomplete; raise maxOutputBytes or read fewer lines${source}`;
      return readText(
        `${t.text}\n[${t.note ?? "more lines available"}${total === undefined ? "" : `; file has ${total} lines`}; ${next}]`,
      );
    },
  });
  builtinReads.add(tool.execute);
  return tool;
}

/**
 * 一遍扫过全文:按字节数出总行数,只解码要显示的那几行(keep 不给就是选中的全部)。
 * body 是选中范围的原文;clipped 表示范围里有超过 maxChars 的行。
 */
function pickLines(
  bytes: Buffer,
  start: number,
  limit = Number.POSITIVE_INFINITY,
  keep = Number.POSITIVE_INFINITY,
  maxChars: number,
) {
  let total = 0;
  let count = 0;
  let clipped = false;
  let first = 0;
  let shown = 0;
  let last = 0;
  for (let at = 0; at >= 0; ) {
    const newline = bytes.indexOf(10, at);
    const end = newline < 0 ? bytes.length : newline;
    total++;
    if (total >= start && count < limit) {
      if (count++ === 0) first = at;
      last = end;
      if (count <= keep) shown = end;
      // 字数不会超过字节数:只有字节数超了的行才要解码来量。
      else if (!clipped && end - at > maxChars)
        clipped = bytes.toString("utf8", at, end).length > maxChars;
    }
    at = newline < 0 ? -1 : newline + 1;
  }
  const lines = count ? bytes.toString("utf8", first, shown).split("\n") : [];
  clipped ||= lines.some((line) => line.length > maxChars);
  return { lines, total, count, clipped, body: bytes.subarray(first, last) };
}

/** 目录列举:目录在前并以 / 结尾,文件带字节数;空目录说明。 */
function listDirectory(dir: string): string {
  const entries = readdirSync(dir)
    .map((name) => {
      // 悬空的符号链接照样列出:跟随失败时取链接自身,不让一项坏掉整个目录。
      const path = join(dir, name);
      const st = statSync(path, { throwIfNoEntry: false }) ?? lstatSync(path);
      return { name, dir: st.isDirectory(), size: st.size };
    })
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  if (entries.length === 0) return "(empty directory)";
  return entries.map((e) => (e.dir ? `${e.name}/` : `${e.name}  ${e.size} B`)).join("\n");
}

/** 默认实例:保头截断 —— 文件开头是结构所在。 */
export const readTool = createReadTool();

/**
 * 写盘前的回调:write 与 edit 在改动文件之前等它返回,文件历史据此先存改前内容。
 * before 是工具已读到的原字节;文件不存在、太大或读不了时没有,由回调自己判断。回调不得让写入失败。
 * 返回的 commit 在文件真的变了之后调用:写盘成功,或失败后旧内容写不回来。
 */
export type BeforeWrite = (change: {
  tool: "write" | "edit";
  path: string;
  cwd: string;
  after: Buffer;
  before?: Buffer;
  callId?: string;
}) => Promise<(() => void) | undefined>;

/**
 * 模型上次读到或写下某个文件时它在磁盘上的样子(修改时间与大小)。整文件写入前对照:
 * 不一样就是别处改过(多半是用户在编辑器里),拿着旧内容覆盖会丢掉那次改动。
 * 只在本进程里记;恢复会话后是空的,没读过的文件不拦。
 */
export type FileViews = {
  note(path: string): void;
  /** 读过之后别处改了内容,或文件被删了。被删只报一次:记录随即清掉,模型再写一次就是有意新建。 */
  changed(path: string): false | "changed" | "deleted";
};

/** 文件此刻的样子:修改时间与大小;不在或读不了是 missing。 */
const stamp = (path: string): string => {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
};

export function createFileViews(): FileViews {
  const seen = new Map<string, string>();
  // 按真实路径记:经符号链接读、经目标路径写是同一个文件;文件被删后,所在目录的链接仍解析成同一个键。
  return {
    note: (path) => void seen.set(realPath(path), stamp(path)),
    changed: (path) => {
      const key = realPath(path);
      const now = stamp(path);
      if (!seen.has(key) || seen.get(key) === now) return false;
      if (now !== "missing") return "changed";
      // 文件不在了没法重读:拦这一次并说明,之后不再拦,否则这个路径整场会话都写不了。
      seen.delete(key);
      return "deleted";
    },
  };
}

/**
 * path 是否在 root 之内(root 自身也算);只比较路径,不跟随链接。
 * 名为 ..foo 的子目录算在内;Windows 上另一盘符的路径 relative 返回绝对路径,算在外。
 */
export function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * 真实路径:取最近一个存在的上级目录的真实路径,再接上不存在的剩余部分。文件历史、审查与写入检查共用。
 * 悬空链接解到它指的位置:写它会在那里建出文件。成环的链接最多跟 40 次(与 Linux 相同),之后按名字算。
 */
export function realPath(path: string): string {
  const rest: string[] = [];
  let links = 0;
  for (let head = resolve(path); ; ) {
    try {
      return join(realpathSync.native(head), ...rest);
    } catch {
      const parent = dirname(head);
      if (links < 40)
        try {
          // 不是链接时 readlink 抛错。
          head = resolve(realpathSync.native(parent), readlinkSync(head));
          links++;
          continue;
        } catch {}
      if (parent === head) return resolve(path);
      rest.unshift(basename(head));
      head = parent;
    }
  }
}

/** Unicode 空格:模型把文件名里的这类空格打成普通空格,或反过来。 */
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * 照 pi 的 path-utils:macOS 给文件名的写法与模型打出来的常常不同。截图名在 AM/PM 前是窄不换行空格(U+202F),
 * 重音字母按 NFD 分解存放,“Capture d’écran”用弯撇号。按写法找不到时依次试这些写法,
 * 再把 Unicode 空格换成普通空格重试一遍;同一位置只试一次,第一个是原写法。
 */
function spellings(written: string): string[] {
  const variants = (p: string) => {
    const nfd = p.normalize("NFD");
    return [
      p,
      p.replace(/ (AM|PM)\./gi, "\u202F$1."),
      nfd,
      p.replace(/'/g, "\u2019"),
      nfd.replace(/'/g, "\u2019"),
    ];
  };
  return [...new Set([...variants(written), ...variants(written.replace(UNICODE_SPACES, " "))])];
}

/**
 * 工具要找的已有文件:原写法存在就用它(note 为空,结果与原来逐字节相同);不存在时用第一个存在的其他写法,
 * note 写明磁盘上的实际文件名。都不存在、或检查因 ENOENT 以外的原因失败时返回原写法,由调用处照常报错。
 */
function locate(directory: string, written: string): { path: string; note: string } {
  const asWritten = resolve(directory, written);
  const tried = new Set<string>();
  for (const spelling of spellings(written)) {
    const path = resolve(directory, spelling);
    if (tried.has(path)) continue;
    tried.add(path);
    try {
      lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      break;
    }
    return path === asWritten
      ? { path, note: "" }
      : {
          path,
          note: `[${written} does not exist; using ${spelling}, the name on disk.]\n`,
        };
  }
  return { path: asWritten, note: "" };
}

export function createWriteTool(
  cwd = process.cwd(),
  opts: { beforeWrite?: BeforeWrite; afterWrite?: AfterWrite; views?: FileViews } = {},
) {
  const directory = resolve(cwd);
  return defineTool({
    name: "write",
    ...described({
      core: "Write a text file, replacing its contents; creates missing directories.",
      guidance:
        "Use edit to change part of an existing file. Read an existing file before overwriting it.",
      rules:
        "ALWAYS read an existing file before overwriting it. NEVER use write for a partial change to an existing file; use edit. NEVER create documentation files unless asked.",
    }),
    parameters: Type.Object({
      path: Type.String({ description: "file path" }),
      content: Type.String({ description: "complete file content" }),
    }),
    async execute(args, ctx) {
      // 只按原写法写(与 pi 相同):write 不看旧内容,按变体写法找文件会盖掉模型没读过的另一个文件。
      const path = resolve(directory, args.path);
      const stale = opts.views?.changed(path);
      if (stale === "deleted")
        throw new Error(
          `${args.path} was deleted after you last read or wrote it, so it was not recreated: the deletion may be the user's. Write again if the file should exist.`,
        );
      if (stale)
        throw new Error(
          `${args.path} changed on disk after you last read or wrote it, so it was not overwritten: the change may be the user's. Read the file again, then write.`,
        );
      const after = Buffer.from(args.content, "utf8");
      const found = stamp(path);
      let before: Buffer | null | undefined;
      try {
        const current = readCurrent(path);
        if (current !== "too large") before = current;
      } catch {
        // 不是普通文件或读不了:照样写,只是失败时没有内容可写回。
      }
      const commit = await opts.beforeWrite?.({
        tool: "write",
        path,
        cwd: directory,
        after,
        ...(before && { before }),
        ...(ctx.callId && { callId: ctx.callId }),
      });
      mkdirSync(dirname(path), { recursive: true });
      replace(path, after, before, found, commit, opts.views);
      const check = await opts.afterWrite?.(path, ctx);
      // 检查命令(格式化之类)改过的样子也算模型写下的:接着再写不该被当成别处的改动。
      opts.views?.note(path);
      return checked(
        `wrote ${Buffer.byteLength(args.content, "utf8")} bytes to ${args.path}`,
        check,
      );
    },
  });
}

/**
 * write 与 edit 的写盘:成功,或失败又写不回时才记下改动;失败之后留下的样子算这里写的,不当成别处的改动。
 * found 是取改前内容之前文件的样子。保存改前内容要等一会儿,其间别处改过就不写:覆盖和写回都会丢掉那次改动。
 */
function replace(
  path: string,
  after: Buffer,
  before: Buffer | null | undefined,
  found: string,
  commit: (() => void) | undefined,
  views: FileViews | undefined,
): void {
  if (stamp(path) !== found)
    throw new Error(
      `${path} changed on disk while this call was waiting to write, so it was not overwritten: the change may be the user's. Read the file again, then write.`,
    );
  try {
    overwrite(path, after, before, commit);
  } catch (error) {
    if (before !== null && stamp(path) !== found) views?.note(path);
    throw error;
  }
  commit?.();
}

/** 写入已经成功:检查的输出附在结果后面,不把这次调用标成错误。 */
const checked = (done: string, check: string | undefined) =>
  textResult(check ? `${done}\n\n${check}` : done);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isEditItem = (value: unknown): value is Json =>
  isObject(value) && typeof value.oldText === "string" && typeof value.newText === "string";

/**
 * 照 pi 1.6.0 的 prepareEditArguments 整理模型常见的三种偏差:edits 发成 JSON 字符串、
 * edits 发成单个对象、把一项替换平铺在顶层(oldText/newText,可带 replaceAll)。
 * 每种都只有一种解释;其余形状原样交给校验,由校验报错。
 */
function prepareEditArguments(raw: unknown): unknown {
  if (!isObject(raw)) return raw;
  let edits: unknown = raw.edits;
  if (typeof edits === "string") {
    try {
      const parsed: unknown = JSON.parse(edits);
      if (Array.isArray(parsed) || isEditItem(parsed)) edits = parsed;
    } catch {}
  }
  if (isEditItem(edits)) edits = [edits];
  const { oldText, newText, replaceAll, ...rest } = raw;
  if (typeof oldText !== "string" || typeof newText !== "string")
    return edits === raw.edits ? raw : { ...raw, edits };
  const item = { oldText, newText, ...(replaceAll !== undefined && { replaceAll }) };
  return { ...rest, edits: [...(Array.isArray(edits) ? edits : []), item] };
}

export function createEditTool(
  cwd = process.cwd(),
  opts: { beforeWrite?: BeforeWrite; afterWrite?: AfterWrite; views?: FileViews } = {},
) {
  const directory = resolve(cwd);
  return defineTool({
    name: "edit",
    ...described({
      core: "Replace exact text in one file. Each edits[].oldText must match the original file exactly, indentation included, and occur exactly once unless that item's replaceAll is set.",
      guidance:
        "Keep each oldText short but unique, and combine changes to the same region into one item. Read the file in this session before editing it.",
      rules:
        "You MUST read the file in this session before editing it. Each oldText MUST match the original file exactly and MUST occur exactly once unless that item's replaceAll is set. Targets MUST NOT overlap.",
    }),
    parameters: Type.Object(
      {
        path: Type.String({ description: "file path" }),
        edits: Type.Array(
          Type.Object(
            {
              oldText: Type.String({
                description: "exact original text",
              }),
              newText: Type.String({ description: "literal replacement text" }),
              replaceAll: Type.Optional(Type.Boolean({ description: "replace every occurrence" })),
            },
            { additionalProperties: false },
          ),
          { minItems: 1, description: "replacements, all matched against the original file" },
        ),
      },
      { additionalProperties: false },
    ),
    prepareArguments: prepareEditArguments,
    async execute(args, ctx) {
      const { path, note: found } = locate(directory, args.path);
      // 编辑会重写文件;解码失败时拒绝修改,避免把未知字节变成替换字符。
      const stamped = stamp(path);
      const bytes = readFileSync(path);
      if (bytes.includes(0)) {
        throw new Error(`${args.path} contains NUL bytes; edit only handles UTF-8 text.`);
      }
      let decoded: string;
      try {
        decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new Error(`${args.path} is not valid UTF-8 text; edit refused without writing.`);
      }
      // 照 pi 的 edit:BOM 不参与匹配,写回时放回原处。含 CR 的文件(全 CRLF 或混用)在 LF 视图上匹配,
      // 模型看到的 read 结果没有 \r,发来的 oldText 也就没有;替换再按位置拼回原文,未触及的行保留各自的换行。
      const bom = decoded.startsWith("\uFEFF") ? "\uFEFF" : "";
      const raw = decoded.slice(bom.length);
      const hasCr = raw.includes("\r");
      const toLf = (text: string) => (hasCr ? text.replace(/\r\n?/g, "\n") : text);
      const content = toLf(raw);
      const matches: { start: number; end: number; newText: string; editIndex: number }[] = [];
      for (const [editIndex, edit] of args.edits.entries()) {
        const oldText = toLf(edit.oldText);
        const newText = toLf(edit.newText);
        if (!oldText) throw new Error(`edits[${editIndex}].oldText must not be empty.`);
        let count = 0;
        for (
          let start = content.indexOf(oldText);
          start !== -1;
          start = content.indexOf(oldText, start + oldText.length)
        ) {
          count++;
          matches.push({ start, end: start + oldText.length, newText, editIndex });
        }
        if (count === 0) {
          throw new Error(
            `${found}edits[${editIndex}].oldText not found in ${args.path}; read the file first to confirm it. No edits were applied.`,
          );
        }
        if (count > 1 && !edit.replaceAll) {
          throw new Error(
            `${found}edits[${editIndex}].oldText occurs ${count} times in ${args.path}, not unique. Provide more context, or set this item's replaceAll to change every occurrence. No edits were applied.`,
          );
        }
        if (newText === oldText) {
          throw new Error(
            `edits[${editIndex}] replacement is identical to the original; nothing written.`,
          );
        }
      }
      matches.sort((a, b) => a.start - b.start);
      let previous: (typeof matches)[number] | undefined;
      for (const current of matches) {
        if (previous && previous.end > current.start) {
          throw new Error(
            `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${args.path}; combine them into one item or target separate regions. No edits were applied.`,
          );
        }
        previous = current;
      }
      // 只拼接原文间隙与替换字面量,后项不读取前项生成的内容,也不解释 $ 替换语法。
      const parts: string[] = [];
      let from = 0;
      for (const match of matches) {
        parts.push(content.slice(from, match.start), match.newText);
        from = match.end;
      }
      parts.push(content.slice(from));
      const next = parts.join("");
      if (next === content) {
        throw new Error(
          `edits[0] through edits[${args.edits.length - 1}] together produce identical content; nothing written.`,
        );
      }
      const after = Buffer.from(bom + (hasCr ? applyToOriginal(raw, matches) : next), "utf8");
      const commit = await opts.beforeWrite?.({
        tool: "edit",
        path,
        cwd: directory,
        after,
        before: bytes,
        ...(ctx.callId && { callId: ctx.callId }),
      });
      replace(path, after, bytes, stamped, commit, opts.views);
      const check = await opts.afterWrite?.(path, ctx);
      opts.views?.note(path);
      const diff = replacementsDiff(content, matches);
      return {
        ...checked(
          `${found}applied ${args.edits.length} edit${args.edits.length === 1 ? "" : "s"} with ${matches.length} replacement${matches.length === 1 ? "" : "s"} in ${args.path}.`,
          check,
        ),
        ...(diff && { details: { diff } }),
      };
    },
  });
}

/**
 * 照 pi 的 applyReplacementsToOriginal(edit-diff.ts):在 LF 视图上找到的替换拼回含 CR 的原文。
 * 归一化只让 CRLF 变短一个字符,LF 视图里的偏移加上它之前的 CRLF 个数就是原文偏移;覆盖那个 LF 的范围覆盖整个 CRLF。
 * 原文在替换范围以外的字节不变;新文字里的换行取替换起点所在行的换行。
 */
function applyToOriginal(
  original: string,
  replacements: readonly { start: number; end: number; newText: string }[],
): string {
  let crlfBefore = 0;
  let nextCrlf = original.indexOf("\r\n");
  const toOriginal = (offset: number) => {
    while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
      crlfBefore++;
      nextCrlf = original.indexOf("\r\n", nextCrlf + 2);
    }
    return offset + crlfBefore;
  };
  const parts: string[] = [];
  let endsWithCr = false;
  // 接缝前是 CR、接缝后是 LF 时两者会合成一个 CRLF;补一个 LF,让那个 CR 自成一个换行。
  const push = (part: string) => {
    if (!part) return;
    if (endsWithCr && part[0] === "\n") parts.push("\n");
    parts.push(part);
    endsWithCr = part.endsWith("\r");
  };
  let position = 0;
  for (const replacement of replacements) {
    const start = toOriginal(replacement.start);
    push(original.slice(position, start));
    const ending = lineEndingAt(original, start);
    push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending));
    position = toOriginal(replacement.end);
  }
  push(original.slice(position));
  return parts.join("");
}

/** offset 所在行的换行;没有换行的末行取上一行的。孤立的 CR 只在没有 LF 的文件里算换行(旧 Mac 格式)。 */
function lineEndingAt(content: string, offset: number): "\r\n" | "\n" | "\r" {
  let lineFeed = content.indexOf("\n", offset);
  if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset);
  if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n";
  return content[lineFeed - 1] === "\r" ? "\r\n" : "\n";
}

export const editTool = createEditTool();
