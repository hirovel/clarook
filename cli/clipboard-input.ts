// 只在用户请求粘贴时访问系统剪贴板,没有后台轮询或自动发送。
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { prepareImage } from "../src/image-process.js";
import type { ImageInput } from "../src/images.js";
import { expandFileRefs, fileRefs } from "./attachments.js";
import { keyPlatform } from "./ui/keybindings.js";

/** note:图片被缩放或转码时的一句说明,与 read 工具结果里的同一句。 */
export type ClipboardInput = { text?: string; image?: ImageInput; note?: string };
export type FittedImage = { image: ImageInput; note?: string };
const run = promisify(execFile);
const IMAGE_LIMIT = 48 * 1024 * 1024;

const unquoted = (text: string) =>
  text
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/^'(.*)'$/, "$1");

/** 一行以图片扩展名结尾的文字,可带一对引号。 */
export const isImagePath = (text: string) =>
  /\.(png|jpe?g|gif|webp|bmp)$/i.test(unquoted(text)) && !/[\r\n]/.test(text.trim());

export async function imageFromPath(
  text: string,
  cwd = process.cwd(),
  signal?: AbortSignal,
): Promise<FittedImage | undefined> {
  if (!isImagePath(text)) return;
  const file = unquoted(text);
  const path = resolve(cwd, file);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return;
  if (info.size > IMAGE_LIMIT)
    throw new Error("Image not attached: it exceeds the 48 MiB attachment read limit");
  const fitted = await fitImage(await readFile(path), signal);
  return { ...fitted, image: { ...fitted.image, name: basename(file) } };
}

export type RefImages = {
  /** 绝对路径 → 图片。 */
  images: Map<string, ImageInput>;
  /** 缩放或转码过的图片的说明句:界面提示与消息正文各带一份,模型才知道坐标怎么换算。 */
  notes: Map<string, string>;
  /** 图片读不了的原因(超过 48 MiB、不是图片、解不开):按文件报告时说这个,而不是文本附件的 50 KiB 上限。 */
  errors: Map<string, string>;
};

/** source 里 @引用指向的图片文件,与粘贴图片路径同一条读取路径;各入口(界面、once、RPC)共用。没有图片引用时直接返回。 */
export function readRefImages(
  source: string,
  cwd: string,
  signal?: AbortSignal,
): RefImages | Promise<RefImages> {
  const read: RefImages = { images: new Map(), notes: new Map(), errors: new Map() };
  const refs = fileRefs(source).filter(isImagePath);
  if (!refs.length) return read;
  return (async () => {
    for (const ref of refs) {
      const path = resolve(cwd, ref);
      if (read.images.has(path)) continue;
      const fitted = await imageFromPath(ref, cwd, signal).catch((error: unknown) => {
        read.errors.set(path, (error as Error).message);
        return undefined;
      });
      if (fitted) read.images.set(path, fitted.image);
      if (fitted?.note) read.notes.set(path, fitted.note);
    }
    return read;
  })();
}

/** 正文接上附件与图片说明句;report 逐个收到附上了什么、没附上的为什么。 */
export function attachRefs(
  source: string,
  cwd: string,
  message: string,
  read: RefImages,
  report: (line: string, skipped: boolean) => void,
): string {
  const expanded = expandFileRefs(source, cwd, message, new Set(read.images.keys()));
  const notes: string[] = [];
  for (const a of expanded.attachments) {
    const note = a.image ? read.notes.get(a.path) : undefined;
    if (note) notes.push(`@${a.ref}: ${note}`);
    if (a.skipped) report(`@${a.ref}: ${read.errors.get(a.path) ?? a.skipped}`, true);
    else if (a.image) report(`attached @${a.ref} as an image${note ? `. ${note}` : ""}`, false);
    else
      report(
        `attached ${a.named ? `the file named ${a.ref}` : `@${a.ref}`} (${a.bytes} bytes)`,
        false,
      );
  }
  return notes.length ? `${expanded.text}\n\n${notes.join("\n")}` : expanded.text;
}

/** 无界面入口提交一条消息要的两步:准备阶段里读图片,接纳时把附件接到正文后。 */
export function refAttachments(
  source: string,
  cwd: string,
  report: (line: string, skipped: boolean) => void,
): {
  loadImages(signal: AbortSignal): Promise<readonly ImageInput[]> | undefined;
  attach(message: string): string;
} {
  let read: RefImages = { images: new Map(), notes: new Map(), errors: new Map() };
  return {
    loadImages(signal) {
      const reading = readRefImages(source, cwd, signal);
      if (!(reading instanceof Promise)) return undefined;
      return reading.then((done) => {
        read = done;
        return [...done.images.values()];
      });
    },
    attach: (message) => attachRefs(source, cwd, message, read, report),
  };
}

/** 附件与 read 工具同一个函数:超限的缩小、BMP 转 PNG;做不到时报原因,不附上。 */
async function fitImage(bytes: Buffer, signal?: AbortSignal): Promise<FittedImage> {
  const prepared = await prepareImage(bytes, { ...(signal && { signal }) });
  if (!prepared.image) throw new Error(`Image not attached: ${prepared.reason}`);
  return { image: prepared.image, ...(prepared.note && { note: prepared.note }) };
}

/** 从剪贴板读到的原样内容:图片字节或文字,都没有就是空的。 */
type Clipboard = { text?: string; bytes?: Buffer };

/** 剪贴板里的图片与图片文件一样先调到上限以内;不是图片的字节由它报原因。 */
export async function readClipboardInput(signal?: AbortSignal): Promise<ClipboardInput> {
  const { text, bytes } = await readClipboard();
  if (!bytes) return text === undefined ? {} : { text };
  const fitted = await fitImage(bytes, signal);
  return { ...fitted, image: { ...fitted.image, name: "Clipboard image" } };
}

function readClipboard(): Promise<Clipboard> {
  if (process.platform === "win32") return readWindowsClipboard();
  if (process.platform === "darwin") return readMacClipboard();
  if (process.platform === "linux")
    return keyPlatform() === "wsl" ? readWslClipboard() : readLinuxClipboard();
  throw new Error(
    "Clipboard paste is supported on Windows, macOS and Linux. Paste an image file path instead.",
  );
}

/**
 * WSL 有两个剪贴板:Windows 截图不一定同步到 Linux 一侧,也可能根本没装 xclip。
 * Linux 一侧没有内容或读不了时问 Windows;两边都读不了时报 Linux 一侧的原因。
 */
async function readWslClipboard(): Promise<Clipboard> {
  const local = await readLinuxClipboard().catch((error: unknown) => ({ error }));
  if (!("error" in local) && (local.bytes?.length || local.text)) return local;
  try {
    return await readWindowsClipboard();
  } catch {
    if ("error" in local) throw local.error;
    return {};
  }
}

async function readWindowsClipboard(): Promise<Clipboard> {
  const script = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -ne $img) {
  $stream = New-Object System.IO.MemoryStream
  try {
    $img.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    @{ png = [Convert]::ToBase64String($stream.ToArray()) } | ConvertTo-Json -Compress
  } finally { $stream.Dispose(); $img.Dispose() }
} else { @{ text = [System.Windows.Forms.Clipboard]::GetText() } | ConvertTo-Json -Compress }
`;
  const result = await run("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
    windowsHide: true,
    timeout: 5000,
    maxBuffer: 64 * 1024 * 1024,
    encoding: "utf8",
  });
  const { png, text } = JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()) as {
    png?: string;
    text?: string;
  };
  if (png) return { bytes: Buffer.from(png, "base64") };
  return text ? { text } : {};
}

/** 按这个顺序取第一种有的格式。BMP 排在别的图片之后:它要转码,WSLg 有时只给它。 */
const CLIPBOARD_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "utf8_string",
  "text/plain;charset=utf-8",
  "text/plain",
  "string",
];

/** 剪贴板为空时 wl-paste 与 xclip 都以 1 退出,只能按说明文字与别的失败分开。 */
const EMPTY_CLIPBOARD = /nothing is copied|no selection|target \S+ not available/i;

async function readLinuxClipboard(): Promise<Clipboard> {
  const wayland = Boolean(process.env.WAYLAND_DISPLAY);
  const command = wayland ? "wl-paste" : "xclip";
  const args = (type: string) =>
    wayland ? ["--no-newline", "--type", type] : ["-selection", "clipboard", "-t", type, "-o"];
  const listing = await run(command, wayland ? ["--list-types"] : args("TARGETS"), {
    timeout: 5000,
    encoding: "utf8",
  }).catch((error: { stderr?: string }) => {
    if (EMPTY_CLIPBOARD.test(error.stderr ?? "")) return { stdout: "" };
    throw error;
  });
  const offered = listing.stdout.trim().split(/\r?\n/);
  const normalized = offered.map((type) => type.toLowerCase().replace(/\s/g, ""));
  const selected = CLIPBOARD_TYPES.find((type) => normalized.includes(type));
  if (!selected) return {};
  const { stdout } = await run(command, args(offered[normalized.indexOf(selected)] as string), {
    encoding: "buffer",
    timeout: 5000,
    maxBuffer: IMAGE_LIMIT,
  });
  if (selected.startsWith("image/")) return { bytes: stdout };
  return { text: stdout.toString(selected === "string" ? "latin1" : "utf8") };
}

/** AppleScript 字符串字面量:反斜杠与双引号要转义。 */
const appleScriptString = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;

/**
 * macOS:系统自带的 osascript 把剪贴板的 PNG 表示写进临时文件,没有图片再用 pbpaste 取文本。
 * 截图与多数应用复制的图片都带 PNG 表示;只有 TIFF 或 JPEG 的剪贴板按没有图片处理。
 */
async function readMacClipboard(): Promise<Clipboard> {
  const dir = await mkdtemp(join(tmpdir(), "clarook-clipboard-"));
  try {
    const file = join(dir, "clipboard.png");
    const script = [
      "try",
      "set png to the clipboard as «class PNGf»",
      "on error",
      'return "none"',
      "end try",
      `set out to open for access POSIX file ${appleScriptString(file)} with write permission`,
      "write png to out",
      "close access out",
      'return "image"',
    ];
    const result = await run(
      "osascript",
      script.flatMap((line) => ["-e", line]),
      {
        timeout: 5000,
        encoding: "utf8",
      },
    );
    if (result.stdout.trim() === "image") {
      if ((await stat(file)).size > IMAGE_LIMIT)
        throw new Error("Clipboard image exceeds the 48 MiB attachment read limit");
      return { bytes: await readFile(file) };
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  // pbpaste 按 LANG 选编码;未设成 UTF-8 时非 ASCII 字符会变成问号。
  const text = await run("pbpaste", [], {
    timeout: 5000,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LANG: "en_US.UTF-8" },
  });
  return text.stdout ? { text: text.stdout } : {};
}
