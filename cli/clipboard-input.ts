// 只在用户请求粘贴时访问系统剪贴板,没有后台轮询或自动发送。
import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { promisify } from "node:util";
import { type ImageInput, imageMimeType } from "../src/images.js";

export type ClipboardInput = { text?: string; image?: ImageInput };
const run = promisify(execFile);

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
  if (info.size > 48 * 1024 * 1024)
    throw new Error("Image exceeds the 48 MiB attachment read limit");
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
      maxBuffer: 48 * 1024 * 1024,
    });
    if (!selected.startsWith("image/"))
      return { text: result.stdout.toString(selected === "string" ? "latin1" : "utf8") };
    const mimeType = imageMimeType(result.stdout);
    if (mimeType !== selected || !mimeType) throw new Error("Invalid clipboard image signature");
    return { image: { mimeType, data: result.stdout.toString("base64"), name: "Clipboard image" } };
  }
  throw new Error(
    "Image clipboard is supported on Windows and Linux. Paste an image file path instead.",
  );
}
