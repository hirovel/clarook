// 文件三工具:read / write / edit。内核对它们一无所知,从 CLI 层注入。
// read 的截断策略可换:默认保头,自定义策略经 createReadTool 注入。
// read 传目录即列举:目录列举工具在各家退场,并进 read 省一个工具名。
// 描述文案的写法:每条说清输出形状、硬限制、失败原因与该换哪个工具;不写行为以外的话。
import {
  closeSync,
  createReadStream,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type } from "@sinclair/typebox";
import { imageMimeType } from "../../src/images.js";
import { textResult } from "../../src/tool-result.js";
import { defineTool, described } from "../../src/tools.js";
import type { AfterWrite } from "./checks.js";
import { capLineLength, keepHead, type TruncationPolicy } from "./truncate.js";

/** 整读上限;大文件走按行流式读取,不把整个文件拉进内存。 */
export const MAX_READ_BYTES = 20 * 1024 * 1024;

/** 同一份头部采样同时判断支持的图片与其他二进制,避免重复打开文件。 */
function readFileHead(path: string): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(8192);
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
function readText(text: string) {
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
        "Also returns PNG, JPEG, GIF and WebP images.",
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
      const path = resolve(directory, args.path);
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
      const mimeType = imageMimeType(head);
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
        const note = `Read image ${args.path} (${mimeType}, ${bytes.length} bytes).`;
        const image = { type: "image" as const, mimeType, data: bytes.toString("base64") };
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
      if (head.includes(0)) {
        throw new Error(
          `${args.path} is a binary file (${st.size} bytes); supported images are PNG, JPEG, GIF and WebP.`,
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
      const allLines = range ? undefined : readFileSync(path, "utf8").split("\n");
      const slice =
        range?.lines ??
        allLines?.slice(start - 1, limit === undefined ? undefined : start - 1 + limit) ??
        [];
      if (slice.length === 0 && allLines && start > allLines.length) {
        throw new Error(
          `offset ${start} is beyond the end of the file (${allLines.length} lines).`,
        );
      }
      if (slice.length === 0 && range?.total !== undefined && start > range.total) {
        throw new Error(`offset ${start} is beyond the end of the file (${range.total} lines).`);
      }
      if (!range) ctx.output?.write(slice.join("\n"));
      const lineClipped = range?.clipped ?? slice.some((line) => line.length > maxLineChars);
      const numberedLines = slice.map((l, i) => `${start + i}\t${range ? l : capLine(l)}`);
      const numbered = numberedLines.join("\n");
      const t = truncate(
        numbered,
        args.maxOutputBytes ? { maxBytes: args.maxOutputBytes } : undefined,
      );
      const source = ctx.output?.path ? `; original selected text: ${ctx.output.path}` : "";
      const lineNote = lineClipped
        ? `\n[one or more lines shortened; raise maxOutputBytes to see more of each line${source}]`
        : "";
      if (
        !t.truncated &&
        !range?.more &&
        (allLines === undefined || start - 1 + slice.length >= allLines.length)
      )
        return readText(t.text + lineNote);
      const shownLines = t.text.split("\n");
      const completeLines =
        !lineClipped && shownLines.every((line, i) => line === numberedLines[i]);
      const total = range?.total ?? allLines?.length;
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

/** 目录列举:目录在前并以 / 结尾,文件带字节数;空目录说明。 */
export function listDirectory(dir: string): string {
  const entries = readdirSync(dir)
    .map((name) => {
      const st = statSync(join(dir, name));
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
 * before 是 edit 已读到的原字节;write 不读旧内容,由回调自己读。回调不得让写入失败。
 * 返回的 commit 只在写盘成功后调用:写入失败不留下改动记录。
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
export type FileViews = { note(path: string): void; changed(path: string): boolean };

export function createFileViews(): FileViews {
  const seen = new Map<string, string>();
  const stamp = (path: string) => {
    try {
      const st = statSync(path);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "missing";
    }
  };
  // 按真实路径记:经符号链接读、经目标路径写是同一个文件;文件被删后,所在目录的链接仍解析成同一个键。
  return {
    note: (path) => void seen.set(realPath(path), stamp(path)),
    changed: (path) => {
      const key = realPath(path);
      return seen.has(key) && seen.get(key) !== stamp(path);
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

/** 真实路径:取最近一个存在的上级目录的真实路径,再接上不存在的剩余部分。文件历史、审查与写入检查共用。 */
export function realPath(path: string): string {
  const rest: string[] = [];
  for (let head = resolve(path); ; ) {
    try {
      return join(realpathSync.native(head), ...rest);
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      rest.unshift(basename(head));
      head = parent;
    }
  }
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
      const path = resolve(directory, args.path);
      if (opts.views?.changed(path))
        throw new Error(
          `${args.path} changed on disk after you last read or wrote it, so it was not overwritten: the change may be the user's. Read the file again, then write.`,
        );
      const after = Buffer.from(args.content, "utf8");
      const commit = await opts.beforeWrite?.({
        tool: "write",
        path,
        cwd: directory,
        after,
        ...(ctx.callId && { callId: ctx.callId }),
      });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, after);
      commit?.();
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
export function prepareEditArguments(raw: unknown): unknown {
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
      const path = resolve(directory, args.path);
      // 编辑会重写文件;解码失败时拒绝修改,避免把未知字节变成替换字符。
      const bytes = readFileSync(path);
      if (bytes.includes(0)) {
        throw new Error(`${args.path} contains NUL bytes; edit only handles UTF-8 text.`);
      }
      let raw: string;
      try {
        raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new Error(`${args.path} is not valid UTF-8 text; edit refused without writing.`);
      }
      // 仅对统一 CRLF 文件归一化。混合换行按原文匹配,保留未触及的行。
      const crlf = raw.includes("\r\n") && !raw.replaceAll("\r\n", "").includes("\n");
      const content = crlf ? raw.replaceAll("\r\n", "\n") : raw;
      const matches: { start: number; end: number; newText: string; editIndex: number }[] = [];
      for (const [editIndex, edit] of args.edits.entries()) {
        const oldText = crlf ? edit.oldText.replaceAll("\r\n", "\n") : edit.oldText;
        const newText = crlf ? edit.newText.replaceAll("\r\n", "\n") : edit.newText;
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
            `edits[${editIndex}].oldText not found in ${args.path}; read the file first to confirm it. No edits were applied.`,
          );
        }
        if (count > 1 && !edit.replaceAll) {
          throw new Error(
            `edits[${editIndex}].oldText occurs ${count} times in ${args.path}, not unique. Provide more context, or set this item's replaceAll to change every occurrence. No edits were applied.`,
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
      const after = Buffer.from(crlf ? next.replaceAll("\n", "\r\n") : next, "utf8");
      const commit = await opts.beforeWrite?.({
        tool: "edit",
        path,
        cwd: directory,
        after,
        before: bytes,
        ...(ctx.callId && { callId: ctx.callId }),
      });
      writeFileSync(path, after);
      commit?.();
      const check = await opts.afterWrite?.(path, ctx);
      opts.views?.note(path);
      return checked(
        `applied ${args.edits.length} edit${args.edits.length === 1 ? "" : "s"} with ${matches.length} replacement${matches.length === 1 ? "" : "s"} in ${args.path}.`,
        check,
      );
    },
  });
}

export const editTool = createEditTool();
