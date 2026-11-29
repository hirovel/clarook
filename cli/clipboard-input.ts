// 只在用户请求粘贴时访问系统剪贴板,没有后台轮询或自动发送。
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { type ImageInput, imageMimeType } from "../src/images.js";

export type ClipboardInput = { text?: string; image?: ImageInput };
const run = promisify(execFile);
const IMAGE_LIMIT = 48 * 1024 * 1024;

export async function imageFromPath(
  text: string,
  cwd = process.cwd(),
): Promise<ImageInput | undefined> {
  const file = text
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/^'(.*)'$/, "$1");
  if (!/\.(png|jpe?g|gif|webp)$/i.test(file) || /[\r\n]/.test(file)) return;
  const path = resolve(cwd, file);
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) return;
  if (info.size > IMAGE_LIMIT) throw new Error("Image exceeds the 48 MiB attachment read limit");
  const bytes = await readFile(path);
  const mimeType = imageMimeType(bytes);
  if (!mimeType) throw new Error("Unsupported or invalid image signature");
  return { mimeType, data: bytes.toString("base64"), name: basename(file) };
}

export async function readClipboardInput(): Promise<ClipboardInput> {
  if (process.platform === "win32") {
    const script = `
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$img = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -ne $img) {
  $stream = New-Object System.IO.MemoryStream
  try {
    $img.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
    @{ image = @{ mimeType = 'image/png'; data = [Convert]::ToBase64String($stream.ToArray()); name = 'Clipboard image' } } | ConvertTo-Json -Compress
  } finally { $stream.Dispose(); $img.Dispose() }
} else { @{ text = [System.Windows.Forms.Clipboard]::GetText() } | ConvertTo-Json -Compress }
`;
    const result = await run("powershell.exe", ["-NoProfile", "-STA", "-Command", script], {
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: "utf8",
    });
    return JSON.parse(result.stdout.replace(/^\uFEFF/, "").trim()) as ClipboardInput;
  }
  if (process.platform === "linux") {
    const wayland = Boolean(process.env.WAYLAND_DISPLAY);
    const command = wayland ? "wl-paste" : "xclip";
    const args = (type: string) =>
      wayland ? ["--no-newline", "--type", type] : ["-selection", "clipboard", "-t", type, "-o"];
    const listing = await run(command, wayland ? ["--list-types"] : args("TARGETS"), {
      timeout: 5000,
      encoding: "utf8",
    });
    const offered = listing.stdout.trim().split(/\r?\n/);
    const priorities = [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "utf8_string",
      "text/plain;charset=utf-8",
      "text/plain",
      "string",
    ];
    const normalized = offered.map((type) => type.toLowerCase().replace(/\s/g, ""));
    const selected = priorities.find((type) => normalized.includes(type));
    if (!selected) return {};
    const result = await run(command, args(offered[normalized.indexOf(selected)] as string), {
      encoding: "buffer",
      timeout: 5000,
      maxBuffer: IMAGE_LIMIT,
    });
    if (!selected.startsWith("image/"))
      return { text: result.stdout.toString(selected === "string" ? "latin1" : "utf8") };
    const mimeType = imageMimeType(result.stdout);
    if (mimeType !== selected || !mimeType) throw new Error("Invalid clipboard image signature");
    return { image: { mimeType, data: result.stdout.toString("base64"), name: "Clipboard image" } };
  }
  if (process.platform === "darwin") return readMacClipboard();
  throw new Error(
    "Clipboard paste is supported on Windows, macOS and Linux. Paste an image file path instead.",
  );
}

/** AppleScript 字符串字面量:反斜杠与双引号要转义。 */
const appleScriptString = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;

/**
 * macOS:系统自带的 osascript 把剪贴板的 PNG 表示写进临时文件,没有图片再用 pbpaste 取文本。
 * 截图与多数应用复制的图片都带 PNG 表示;只有 TIFF 或 JPEG 的剪贴板按没有图片处理。
 */
async function readMacClipboard(): Promise<ClipboardInput> {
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
      const bytes = await readFile(file);
      if (imageMimeType(bytes) !== "image/png")
        throw new Error("Invalid clipboard image signature");
      return {
        image: { mimeType: "image/png", data: bytes.toString("base64"), name: "Clipboard image" },
      };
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
