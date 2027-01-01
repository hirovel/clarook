import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, parse, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { buildTools } from "../cli/bootstrap.js";
import { imageFromPath, isImagePath, readClipboardInput } from "../cli/clipboard-input.js";
import {
  changesAfter,
  chooseFileHistory,
  configureFileHistory,
  type FileChange,
  fileHistoryHook,
  lastRestore,
  planRestore,
  restoreFiles,
} from "../cli/file-history.js";
import {
  createEditTool,
  createReadTool,
  createWriteTool,
  editTool,
  MAX_READ_BYTES,
  realPath,
} from "../cli/tools/fs.js";
import { decodeImage, loadPhoton } from "../src/image-decode.js";
import { fitToolImages, fitUserMessage, prepareImage } from "../src/image-process.js";
import { imageDimensions, imageTokens } from "../src/images.js";
import { EventLog } from "../src/log.js";
import { runTurn } from "../src/loop.js";
import type { AssistantTurn } from "../src/provider.js";
import { contentText } from "../src/tool-result.js";
import { prepareArgs, type Tool, validateArgs } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { testDirectory } from "./helpers/setup.js";

const SCHEMA = Type.Object({
  path: Type.String(),
  limit: Type.Optional(Type.Number()),
});

const ctx = { signal: new AbortController().signal };

describe("validateArgs", () => {
  it("JSON 参数保留标量转换,准备后的 JSON 值仍须满足 schema", () => {
    const r = validateArgs(SCHEMA, { path: "a.txt", limit: "5" });
    expect(r).toEqual({ ok: true, value: { path: "a.txt", limit: 5 } });
    expect(prepareArgs(Type.Object({ value: Type.String() }), { value: 123 })).toEqual({
      ok: true,
      value: { value: "123" },
    });
    expect(prepareArgs(Type.Date(), "2026-11-10T00:00:00Z").ok).toBe(false);
    const union = Type.Object({
      value: Type.Union([Type.Object({ n: Type.Number() }), Type.String()]),
    });
    const input = JSON.parse('{"value":{"n":"5","__proto__":{"keep":true}}}');
    expect(prepareArgs(union, input)).toEqual({
      ok: true,
      value: JSON.parse('{"value":{"n":5,"__proto__":{"keep":true}}}'),
    });
    expect(input.value.n).toBe("5");
    expect(
      prepareArgs(Type.Object({ value: Type.Union([Type.Array(Type.Number()), Type.Boolean()]) }), {
        value: "1",
      }),
    ).toEqual({ ok: true, value: { value: [1] } });
  });

  it("缺字段→错误含路径与收到的参数原文", () => {
    const r = validateArgs(SCHEMA, { limit: 3 });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain("path");
      expect(r.error).toContain('"limit": 3');
    }
  });

  it("__unparsed(烂 JSON)→专门的错误文本", () => {
    const r = validateArgs(SCHEMA, { __unparsed: '{"broken' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("not valid JSON");
  });

  it("校验不改动原始参数对象(历史不可变)", () => {
    const raw = { path: "a.txt", limit: "5" };
    validateArgs(SCHEMA, raw);
    expect(raw.limit).toBe("5");
  });

  it("edit 的 schema 只接受非空 edits 数组,拒绝平铺、单对象、字符串和两级额外字段", () => {
    const edit = { oldText: "before", newText: "after" };
    const valid = { path: "a.txt", edits: [edit] };
    expect(validateArgs(editTool.parameters, valid)).toEqual({ ok: true, value: valid });
    expect(
      validateArgs(editTool.parameters, {
        path: "a.txt",
        edits: [{ oldText: 5, newText: 6, replaceAll: "true" }],
      }),
    ).toEqual({
      ok: true,
      value: { path: "a.txt", edits: [{ oldText: "5", newText: "6", replaceAll: true }] },
    });
    for (const raw of [
      { path: "a.txt", ...edit },
      { path: "a.txt", edits: [] },
      { path: "a.txt", edits: edit },
      { path: "a.txt", edits: JSON.stringify([edit]) },
      { ...valid, replaceAll: true },
      { path: "a.txt", edits: [{ ...edit, extra: true }] },
    ]) {
      expect(validateArgs(editTool.parameters, raw).ok).toBe(false);
    }
  });
});

describe("文件工具", () => {
  it("edit 执行前照 pi 整理三种形状偏差,其余形状仍报错;助手事件保留模型发来的原样", async () => {
    const root = testDirectory("kernel-edit-shapes-");
    const path = join(root, "f.txt");
    writeFileSync(path, "a b c c\n", "utf8");
    const calls = [
      {
        id: "string",
        name: "edit",
        args: { path: "f.txt", edits: JSON.stringify([{ oldText: "a", newText: "A" }]) },
      },
      {
        id: "single",
        name: "edit",
        args: { path: "f.txt", edits: { oldText: "b", newText: "B" } },
      },
      {
        id: "flat",
        name: "edit",
        args: { path: "f.txt", oldText: "c", newText: "C", replaceAll: true },
      },
      { id: "bad", name: "edit", args: { path: "f.txt", edits: [], extra: 1 } },
    ];
    const turns: AssistantTurn[] = [
      { text: "", toolCalls: calls, stopReason: "tool" },
      { text: "done", toolCalls: [], stopReason: "end" },
    ];
    const log = new EventLog();
    log.append({ type: "session/start", at: "t", model: "fake", system: "sys" });
    log.append({ type: "user/message", at: "t", text: "edit" });
    await runTurn({
      log,
      provider: { model: "fake", complete: async () => turns.shift() as AssistantTurn },
      tools: [createEditTool(root)],
      slots: { approve: () => true },
    });
    expect(readFileSync(path, "utf8")).toBe("A B C C\n");
    const results = log.events.filter((event) => event.type === "tool/result");
    expect(results.map((event) => event.isError)).toEqual([false, false, false, true]);
    const flat = log.events.find((e) => e.type === "tool/arguments" && e.callId === "flat");
    expect(flat?.type === "tool/arguments" && flat.args).toEqual({
      path: "f.txt",
      edits: [{ oldText: "c", newText: "C", replaceAll: true }],
    });
    const assistant = log.events.find((event) => event.type === "assistant/message");
    expect(
      assistant?.type === "assistant/message" && assistant.toolCalls.map((c) => c.args),
    ).toEqual(calls.map((c) => c.args));
    // 实际改动写进执行记录,不给模型:相近的几处合成一段,行号按改前与改后各自计。
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    writeFileSync(path, `${lines.join("\n")}\n`, "utf8");
    const edited = await createEditTool(root).execute(
      {
        path: "f.txt",
        edits: [
          { oldText: "line 28\nline 29", newText: "line 28\nLINE" },
          { oldText: "ne 5\n", newText: "ne 5\nadded\n" },
          { oldText: "line 7", newText: "seven" },
        ],
      },
      { signal: new AbortController().signal } as never,
    );
    expect(edited).toMatchObject({
      details: {
        diff: [
          "@@ -2,9 +2,10 @@",
          " line 2",
          " line 3",
          " line 4",
          " line 5",
          "+added",
          " line 6",
          "-line 7",
          "+seven",
          " line 8",
          " line 9",
          " line 10",
          "@@ -25,6 +26,6 @@",
          " line 25",
          " line 26",
          " line 27",
          " line 28",
          "-line 29",
          "+LINE",
          " line 30",
        ].join("\n"),
      },
    });
    expect(JSON.stringify((edited as { content: unknown }).content)).not.toContain("@@");
    // 只补上文件末尾的换行也是改动。
    writeFileSync(path, "one\ntwo", "utf8");
    expect(
      await createEditTool(root).execute(
        { path: "f.txt", edits: [{ oldText: "two", newText: "two\n" }] },
        { signal: new AbortController().signal } as never,
      ),
    ).toMatchObject({
      details: { diff: "@@ -1,2 +1,2 @@\n one\n-two\n\\ No newline at end of file\n+two" },
    });
  });

  function tempFile(content: string): string {
    const path = join(testDirectory("kernel-edit-"), "f.txt");
    writeFileSync(path, content, "utf8");
    return path;
  }

  it("图片:上限内按文件头保留原字节,超限缩放、BMP 转 PNG、解不开只给一行;拒绝行范围和超整读预算", async () => {
    const root = testDirectory("kernel-images-");
    const read = createReadTool({ cwd: root });
    // 1×1 的图片没超限就原样发送,不解码(后三种只有文件头,也解不开)。
    const formats = [
      ["image/png", Buffer.from(testImage.data, "base64")],
      ["image/jpeg", Buffer.from([255, 216, 255, 192, 0, 17, 8, 0, 1, 0, 1, 3, 0, 255])],
      ["image/gif", Buffer.from("GIF89a\x01\0\x01\0original", "latin1")],
      [
        "image/webp",
        Buffer.concat([
          Buffer.from("RIFF"),
          Buffer.alloc(4),
          Buffer.from("WEBPVP8X"),
          Buffer.alloc(14),
          Buffer.from("original"),
        ]),
      ],
    ] as const;
    for (const [mimeType, bytes] of formats) {
      const path = `${mimeType.split("/")[1]}.bin`;
      writeFileSync(join(root, path), bytes);
      const result = await read.execute({ path }, ctx);
      expect(result.content).toEqual([
        { type: "text", text: `Read image ${path} (${mimeType}, ${bytes.length} bytes).` },
        { type: "image", mimeType, data: bytes.toString("base64"), name: path },
      ]);
    }
    // 损坏的 PNG 不原样发:中途截断、像素数据改坏一个字节。
    const broken = Buffer.from(testImage.data, "base64");
    broken[45] = (broken[45] ?? 0) ^ 255;
    for (const bytes of [broken, broken.subarray(0, 50)]) {
      const damaged = await prepareImage(bytes);
      expect(damaged.image?.data).not.toBe(bytes.toString("base64"));
      expect(damaged.image ?? damaged.reason).toBeTruthy();
      // 用户消息与工具结果的入口同样不把原字节带进历史。
      const image = { mimeType: "image/png" as const, data: bytes.toString("base64") };
      expect(JSON.stringify(await fitUserMessage("look", [image]))).toMatch(/^\{"text":"look/);
      expect(JSON.stringify(await fitUserMessage("look", [image]))).not.toContain(image.data);
      expect(JSON.stringify(await fitToolImages([{ type: "image", ...image }]))).not.toContain(
        image.data,
      );
    }
    // 超过 2000 像素:按比例缩小,结果写明原尺寸与现尺寸;token 估算按新尺寸。
    const photon = await loadPhoton();
    const noise = (width: number, height: number) => {
      const pixels = new Uint8Array(width * height * 4).map((_, i) => (i * 2654435761) >>> 24);
      return new photon.PhotonImage(pixels, width, height);
    };
    const wide = noise(4000, 300);
    writeFileSync(join(root, "wide.png"), wide.get_bytes());
    // EXIF 方向 6(顺时针 90 度):缩放前先转正,宽高互换。
    const tall = noise(2400, 100);
    const jpeg = Buffer.from(tall.get_bytes_jpeg(90));
    tall.free();
    const exif = Buffer.from(
      "ffe10022457869660000" +
        "4d4d002a00000008" +
        "0001" +
        "011200030000000100060000" +
        "00000000",
      "hex",
    );
    const turnedBy6 = (jpeg: Buffer) =>
      Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
    writeFileSync(join(root, "turned.jpg"), turnedBy6(jpeg));
    wide.free();
    const resized = await read.execute({ path: "wide.png" }, ctx);
    expect(contentText(resized.content)).toMatch(
      /^Read image wide\.png \(image\/png, \d+ bytes\)\. Resized from 4000x300 to 2000x150 and sent as image\/(png|jpeg) \(\d+ bytes\); multiply coordinates by 2\.00 to map to the original\.$/,
    );
    const sent = resized.content[1];
    if (sent?.type !== "image") throw new Error("no image sent");
    expect(imageDimensions(sent.data, sent.mimeType)).toEqual({ widthPx: 2000, heightPx: 150 });
    expect(imageTokens(sent)).toBe(Math.ceil(63 * 5 * 1.2));
    const turned = (await read.execute({ path: "turned.jpg" }, ctx)).content[1];
    expect(turned?.type === "image" && imageDimensions(turned.data, turned.mimeType)).toEqual({
      widthPx: 83,
      heightPx: 2000,
    });
    // 没超限但方向不正的也转正:模型收不到 EXIF。解不开时照原样发。
    const sideways = noise(60, 20);
    const upright = turnedBy6(Buffer.from(sideways.get_bytes_jpeg(90)));
    sideways.free();
    const stood = await prepareImage(upright);
    expect(stood.note).toMatch(/^Turned upright as its EXIF orientation says and sent as image\//);
    expect(stood.image && imageDimensions(stood.image.data, stood.image.mimeType)).toEqual({
      widthPx: 20,
      heightPx: 60,
    });
    expect(await prepareImage(upright, { decode: async () => ({ reason: "no" }) })).toEqual({
      image: { mimeType: "image/jpeg", data: upright.toString("base64") },
    });
    // BMP 转成 PNG;粘贴路径与 @ 引用走同一个函数。
    const bmp = Buffer.alloc(54 + 12 * 2);
    bmp.write("BM");
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(3, 18);
    bmp.writeInt32LE(2, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    writeFileSync(join(root, "pic.bmp"), bmp);
    const converted = await read.execute({ path: "pic.bmp" }, ctx);
    expect(contentText(converted.content)).toMatch(
      /^Read image pic\.bmp \(image\/bmp, 78 bytes\)\. Converted from image\/bmp and sent as image\/png \(\d+ bytes\)\.$/,
    );
    expect(converted.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(await imageFromPath("pic.bmp", root)).toMatchObject({
      image: { mimeType: "image/png", name: "pic.bmp" },
      note: expect.stringMatching(/^Converted from image\/bmp/),
    });
    expect([" 'a b.BMP' ", "a.bmp\nb", "a.txt"].map(isImagePath)).toEqual([true, false, false]);
    // 剪贴板命令用假的顶替(shell 脚本,只在 Linux 上跑):只有 BMP 时照样转码;空剪贴板不是错误;
    // WSL 里 Linux 一侧没有内容或没有命令时问 Windows,两边都不行时报 Linux 一侧的原因。
    if (process.platform === "linux") {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const fake = (name: string, body: string) =>
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      vi.stubEnv("PATH", bin);
      vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
      for (const name of ["WSL_DISTRO_NAME", "WSL_INTEROP", "WSLENV"]) vi.stubEnv(name, "");
      try {
        fake("wl-paste", `[ "$1" = --list-types ] && echo image/bmp || /bin/cat "${root}/pic.bmp"`);
        expect(await readClipboardInput()).toMatchObject({
          image: { mimeType: "image/png", name: "Clipboard image" },
          note: expect.stringMatching(/^Converted from image\/bmp/),
        });
        const png = readFileSync(join(root, "wide.png")).toString("base64");
        fake("wl-paste", "echo 'Nothing is copied' >&2; exit 1");
        expect(await readClipboardInput()).toEqual({});
        vi.stubEnv("WSL_DISTRO_NAME", "test");
        expect(await readClipboardInput()).toEqual({});
        fake("powershell.exe", `echo '{"png":"${png}"}'`);
        expect((await readClipboardInput()).note).toMatch(/^Resized from 4000x300/);
        rmSync(join(bin, "wl-paste"));
        expect((await readClipboardInput()).note).toMatch(/^Resized from 4000x300/);
        rmSync(join(bin, "powershell.exe"));
        await expect(readClipboardInput()).rejects.toThrow("wl-paste ENOENT");
      } finally {
        vi.unstubAllEnvs();
      }
    }
    // 超过字节上限:同尺寸重新编码。图像库加载失败:一句原因,不发图片。
    const small = { maxWidth: 2000, maxHeight: 2000, maxBase64Bytes: 2000 };
    const noisy = noise(40, 40);
    const big = Buffer.from(noisy.get_bytes());
    noisy.free();
    const shrunk = await prepareImage(big, { limits: small });
    expect(shrunk.note).toMatch(/^(Re-encoded|Resized from 40x40 to \d+x\d+) and sent as /);
    expect(Buffer.byteLength(shrunk.image?.data ?? "x".repeat(4000))).toBeLessThan(2000);
    // 极细长的图:按比例缩放后另一边不会取整成 0。
    const thin = noise(4001, 1);
    const line = await prepareImage(Buffer.from(thin.get_bytes()));
    thin.free();
    expect(line.note).toMatch(/^Resized from 4001x1 to 2000x1 /);
    // 取消后立刻返回,后一张照常处理。
    const stop = new AbortController();
    const waiting = prepareImage(big, { limits: small, signal: stop.signal });
    stop.abort();
    expect(await waiting).toEqual({ reason: "scaling it was interrupted" });
    expect((await prepareImage(big, { limits: small })).note).toBe(shrunk.note);
    expect(
      await decodeImage({ bytes: big, mimeType: "image/png", limits: small }, () =>
        Promise.reject(new Error("missing")),
      ),
    ).toEqual({ reason: "the image library could not be loaded (missing)" });
    // 文件头声明的尺寸过大:不解码(解码要占的内存由声明的尺寸决定),不起 Worker。
    const bomb = Buffer.alloc(64);
    Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bomb);
    bomb.writeUInt32BE(20000, 16);
    bomb.writeUInt32BE(20000, 20);
    expect(
      await prepareImage(bomb, { decode: () => Promise.reject(new Error("must not decode")) }),
    ).toEqual({
      reason: expect.stringContaining("20000×20000 pixels and images over 50 megapixels"),
    });
    // JPEG 的标记前可以有 0xFF 填充字节。读头时不跳它,段长度就读错位,落到注释段里伪造的 16×16 上。
    const padded = Buffer.alloc(0x10010);
    Buffer.from("ffd8fffffefff0", "hex").copy(padded);
    Buffer.from("ffc000110800100010", "hex").copy(padded, 0xff03);
    Buffer.from("ffc00011082ee02ee0", "hex").copy(padded, 0xfff5);
    expect(
      await prepareImage(padded, { decode: () => Promise.reject(new Error("must not decode")) }),
    ).toEqual({
      reason: expect.stringContaining("12000×12000 pixels and images over 50 megapixels"),
    });
    // WebP 的画布写 2001×1,帧写 16000×16000:解码器按帧分配内存。前面的假动画帧它会跳过。
    const canvas = Buffer.alloc(200);
    canvas.write("RIFF\0\0\0\0WEBPVP8X\x0a", 0, "latin1");
    canvas.writeUIntLE(2000, 24, 3);
    canvas.write("ANMF\x28\0\0\0", 30, "latin1");
    canvas.write("VP8 ", 54, "latin1");
    canvas.writeUInt16LE(1, 68);
    canvas.writeUInt16LE(1, 70);
    canvas.write("VP8 ", 78, "latin1");
    canvas.writeUInt16LE(16000, 92);
    canvas.writeUInt16LE(16000, 94);
    expect(
      await prepareImage(canvas, { decode: () => Promise.reject(new Error("must not decode")) }),
    ).toEqual({
      reason: expect.stringContaining("16000×16000 pixels and images over 50 megapixels"),
    });
    for (const range of [{ offset: 1 }, { limit: 1 }])
      await expect(read.execute({ path: "png.bin", ...range }, ctx)).rejects.toThrow(
        "not supported for images",
      );
    writeFileSync(join(root, "png.bin"), broken);
    const fd = openSync(join(root, "png.bin"), "r+");
    try {
      ftruncateSync(fd, MAX_READ_BYTES);
      // 20 MiB 的坏 PNG:读得进来,但超过发送上限又解不开,只给一行原因。
      const boundary = await read.execute({ path: "png.bin" }, ctx);
      expect(boundary.content).toEqual([
        {
          type: "text",
          text: `Image png.bin (image/png, ${MAX_READ_BYTES} bytes) was not sent: the file could not be decoded as an image.`,
        },
      ]);
      ftruncateSync(fd, MAX_READ_BYTES + 1);
      await expect(read.execute({ path: "png.bin" }, ctx)).rejects.toThrow("maximum is");
    } finally {
      closeSync(fd);
    }
    writeFileSync(join(root, "pretend.png"), Buffer.from([0, 1, 2]));
    await expect(read.execute({ path: "pretend.png" }, ctx)).rejects.toThrow("binary file");
  });

  it("编辑后检查:通过时结果不变,失败时输出附在结果后而写入保留", async () => {
    const root = testDirectory("kernel-check-");
    const check = 'if grep -q BAD {file}; then echo "bad word in $(basename {file})"; exit 3; fi';
    const pick = (tools: Tool[], name: string) => tools.find((t) => t.name === name) as Tool;
    const plain = buildTools({ cwd: root });
    const checked = buildTools({ cwd: root, afterEdit: check });
    const run = async (tools: Tool[], name: string, args: unknown) => {
      const result = await pick(tools, name).execute(args as never, ctx);
      return { text: contentText(result.content), isError: result.isError === true };
    };
    const good = { path: "a.txt", content: "fine" };
    expect(await run(checked, "write", good)).toEqual(await run(plain, "write", good));
    const failed = await run(checked, "write", { path: "it's b.txt", content: "one BAD line" });
    expect(failed.isError).toBe(false);
    expect(failed.text).toMatch(/^wrote 12 bytes to it's b\.txt\n\nCheck failed after this change/);
    expect(failed.text).toContain("bad word in it's b.txt");
    expect(failed.text).toContain("[Exit code: 3]");
    expect(readFileSync(join(root, "it's b.txt"), "utf8")).toBe("one BAD line");
    const edited = await run(checked, "edit", {
      path: "a.txt",
      edits: [{ oldText: "fine", newText: "BAD" }],
    });
    expect(edited.text).toContain("applied 1 edit with 1 replacement in a.txt.\n\nCheck failed");
    // 模板里自己加了引号也一样:路径不落到引号外,文件名里的 $() 不执行。
    for (const template of ["'{file}'", '"{file}"']) {
      const quoted = buildTools({ cwd: root, afterEdit: `printf %s ${template}; exit 1` });
      const name = "$(touch PWNED) c.txt";
      expect((await run(quoted, "write", { path: name, content: "x" })).text).toContain(
        join(root, name),
      );
      expect(existsSync(join(root, "PWNED"))).toBe(false);
    }
    // 输出很长时给的是开头:第一条错误在,并说明后面还有多少没显示。
    const long = buildTools({
      cwd: root,
      afterEdit: 'for i in $(seq 1 3000); do echo "error $i"; done; exit 1',
    });
    const head = (await run(long, "write", good)).text;
    expect(head).toContain("\nerror 1\n");
    expect(head).toMatch(/more characters not shown/);
    // 没有会话记录时全文写在系统的临时目录里,用完删掉。
    const kept = /(\S*kernel-bash-[^\s\]]+)output\.txt/.exec(head)?.[1];
    expect(kept).toBeDefined();
    rmSync(kept as string, { recursive: true, force: true });
  });

  it("整文件写入前核对文件自上次读过后有没有被别处改动:改过就不覆盖,重读之后才写", async () => {
    const root = testDirectory("kernel-stale-");
    const tools = buildTools({ cwd: root });
    const run = async (name: string, args: unknown) => {
      const tool = tools.find((t) => t.name === name) as Tool;
      return contentText((await tool.execute(args as never, ctx)).content);
    };
    const file = join(root, "notes.md");
    writeFileSync(file, "v1\n");
    await run("read", { path: "notes.md" });
    // 用户在编辑器里改了这个文件;模型拿着旧内容整份覆盖会丢掉用户的改动。
    writeFileSync(file, "v1\nthe user's own line\n");
    await expect(run("write", { path: "notes.md", content: "model\n" })).rejects.toThrow(
      "notes.md changed on disk after you last read or wrote it, so it was not overwritten",
    );
    expect(readFileSync(file, "utf8")).toBe("v1\nthe user's own line\n");
    // 重读之后可以写;模型自己刚写过的文件接着写不受影响;没读过的文件照旧直接写。
    await run("read", { path: "notes.md" });
    expect(await run("write", { path: "notes.md", content: "model\n" })).toContain("wrote 6 bytes");
    expect(await run("write", { path: "notes.md", content: "model 2\n" })).toContain("wrote 8");
    writeFileSync(join(root, "unread.md"), "x");
    expect(await run("write", { path: "unread.md", content: "y" })).toContain("wrote 1 bytes");
    // 经符号链接目录读过、随后被用户删掉的文件:键仍是同一个真实路径,写入被拦一次并说明;再写一次是有意新建。
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"), "junction");
    writeFileSync(join(root, "real", "x.txt"), "keep\n");
    await run("read", { path: "link/x.txt" });
    rmSync(join(root, "real", "x.txt"));
    await expect(run("write", { path: "link/x.txt", content: "model\n" })).rejects.toThrow(
      "was deleted after you last read",
    );
    expect(await run("write", { path: "link/x.txt", content: "model\n" })).toContain("wrote 6");
    // edit 靠 oldText 与当前内容匹配,不另设这道检查:别处改过但片段仍唯一时照改。
    writeFileSync(file, "model 2\nappended by the user\n");
    expect(
      await run("edit", { path: "notes.md", edits: [{ oldText: "model 2", newText: "model 3" }] }),
    ).toContain("applied 1 edit");
    expect(readFileSync(file, "utf8")).toBe("model 3\nappended by the user\n");
  });

  it("读写和唯一替换使用显式根,绝对路径仍可访问根外文件", async () => {
    const root = testDirectory("kernel-files-");
    const relative = `${basename(root)}.txt`;
    const absolute = join(testDirectory("kernel-files-absolute-"), "f.txt");
    const read = createReadTool({ cwd: root });
    const write = createWriteTool(root);
    const edit = createEditTool(root);
    try {
      for (const [path, actual] of [
        [relative, join(root, relative)],
        [absolute, absolute],
      ] as const) {
        const edits = [
          { oldText: "ccc", newText: "CCC" },
          { oldText: "bbb", newText: "ccc" },
        ];
        for (const items of [edits, [...edits].reverse()]) {
          await write.execute({ path, content: "aaa bbb ccc" }, ctx);
          expect(contentText((await read.execute({ path }, ctx)).content)).toBe("1\taaa bbb ccc");
          const result = contentText((await edit.execute({ path, edits: items }, ctx)).content);
          expect(result).toBe(`applied 2 edits with 2 replacements in ${path}.`);
          expect(readFileSync(actual, "utf8")).toBe("aaa ccc CCC");
        }
      }
    } finally {
      // 根绑定回归时,也清理测试可能误写到启动目录的唯一临时文件。
      rmSync(resolve(relative), { force: true });
    }
  });

  it("后项不存在或依赖前项生成的文字时整组不写,错误标出下标并提示先 read", async () => {
    const path = tempFile("aaa");
    for (const oldText of ["missing", "zzz"]) {
      await expect(
        editTool.execute(
          {
            path,
            edits: [
              { oldText: "aaa", newText: "zzz" },
              { oldText, newText: "x" },
            ],
          },
          ctx,
        ),
      ).rejects.toThrow(/edits\[1\].*not found/);
      expect(readFileSync(path, "utf8")).toBe("aaa");
    }
  });

  it("标点或空白不同时拒绝写入,让模型按文件原文重试", async () => {
    const original = "cost—benefit  \n";
    const path = tempFile(original);
    await expect(
      editTool.execute({ path, edits: [{ oldText: "cost-benefit", newText: "gain" }] }, ctx),
    ).rejects.toThrow("not found");
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("前项 replaceAll 不放宽后项唯一性,后项多处匹配时整组不写", async () => {
    const original = "aa aa bb bb";
    const path = tempFile(original);
    await expect(
      editTool.execute(
        {
          path,
          edits: [
            { oldText: "aa", newText: "x", replaceAll: true },
            { oldText: "bb", newText: "y" },
          ],
        },
        ctx,
      ),
    ).rejects.toThrow(/edits\[1\].*occurs 2 times.*replaceAll/);
    expect(readFileSync(path, "utf8")).toBe(original);
  });

  it("原文区间交叉、包含或全量重复目标时整组不写;相邻区间可改", async () => {
    const original = "abcde abcde";
    const path = tempFile(original);
    for (const oldText of ["cde", "bc", "abc"]) {
      await expect(
        editTool.execute(
          {
            path,
            edits: [
              { oldText: "abc", newText: "X", replaceAll: true },
              { oldText, newText: "Y", replaceAll: true },
            ],
          },
          ctx,
        ),
      ).rejects.toThrow(/edits\[0\] and edits\[1\].*overlap/);
      expect(readFileSync(path, "utf8")).toBe(original);
    }
    await editTool.execute(
      {
        path,
        edits: [
          { oldText: "abc", newText: "X", replaceAll: true },
          { oldText: "de", newText: "Y", replaceAll: true },
        ],
      },
      ctx,
    );
    expect(readFileSync(path, "utf8")).toBe("XY XY");
  });

  it("replaceAll 只替换原文非重叠命中并保留替换字面量;没有命中仍失败", async () => {
    const path = tempFile("foo(a); foo(b);\nbar();");
    const out = contentText(
      (
        await editTool.execute(
          {
            path,
            edits: [
              { oldText: "foo(", newText: "$&$`$'$$foo(", replaceAll: true },
              { oldText: "bar();", newText: "" },
            ],
          },
          ctx,
        )
      ).content,
    );
    expect(out).toBe(`applied 2 edits with 3 replacements in ${path}.`);
    expect(readFileSync(path, "utf8")).toBe("$&$`$'$$foo(a); $&$`$'$$foo(b);\n");
    await expect(
      editTool.execute({ path, edits: [{ oldText: "nope", newText: "x", replaceAll: true }] }, ctx),
    ).rejects.toThrow(/edits\[0\].*not found/);
    const overlapping = tempFile("aaaaa");
    await editTool.execute(
      { path: overlapping, edits: [{ oldText: "aa", newText: "x", replaceAll: true }] },
      ctx,
    );
    expect(readFileSync(overlapping, "utf8")).toBe("xxa");
  });

  // 用文件大小上限代替磁盘满;Windows 没有 ulimit。
  it.skipIf(process.platform === "win32")(
    "写到一半失败:改前内容写回,新文件不留半份,写不回时照实说并留下改动记录",
    () => {
      const root = realpathSync.native(testDirectory("write-fails-"));
      const [small, large] = ["line\n".repeat(100_000), "line\n".repeat(300_000)];
      for (const tool of ["write", "edit"]) writeFileSync(join(root, `${tool}.txt`), small);
      writeFileSync(join(root, "large.txt"), large);
      writeFileSync(join(root, "huge.txt"), "");
      truncateSync(join(root, "huge.txt"), 21 * 1024 * 1024);
      const code = `
        import { fileHistoryHook } from ${JSON.stringify(pathToFileURL(resolve("cli/file-history.ts")).href)};
        import * as fs from ${JSON.stringify(pathToFileURL(resolve("cli/tools/fs.ts")).href)};
        import { EventLog } from ${JSON.stringify(pathToFileURL(resolve("src/log.ts")).href)};
        const [root] = process.argv.slice(1);
        const log = new EventLog(root + "/s.jsonl");
        const views = fs.createFileViews();
        const options = { beforeWrite: fileHistoryHook(log), views };
        const ctx = { signal: new AbortController().signal };
        const content = "n".repeat(3_000_000);
        const said = {};
        const attempt = async (path, work) => {
          said[path] = await work.then(() => "ok", (error) => error.message);
          said[path + " blocked"] = views.changed(root + "/" + path);
        };
        const write = (path) => attempt(path, fs.createWriteTool(root, options).execute({ path, content }, ctx));
        await write("write.txt");
        await write("fresh.txt");
        await write("large.txt");
        // 超过读取上限、没有改前内容可写回的:剩下的半份是这里写的,不当成别处的改动。
        views.note(root + "/huge.txt");
        await write("huge.txt");
        const edits = [{ oldText: "line", newText: "n".repeat(100), replaceAll: true }];
        await attempt("edit.txt", fs.createEditTool(root, options).execute({ path: "edit.txt", edits }, ctx));
        said.recorded = log.events.filter((e) => e.kind === "change").map((e) => e.payload.path);
        console.log(JSON.stringify(said));`;
      const child = spawnSync(
        "bash",
        [
          "-c",
          "trap '' XFSZ; ulimit -f 1000; exec \"$@\"",
          "bash",
          process.execPath,
          "--import",
          "tsx",
          "--input-type=module",
          "--eval",
          code,
          root,
        ],
        { encoding: "utf8", env: { ...process.env, TSX_DISABLE_CACHE: "1" } },
      );
      expect(child.stderr).toBe("");
      const said = JSON.parse(child.stdout) as Record<string, unknown>;
      for (const path of ["write.txt", "edit.txt"]) {
        expect(said[path]).toMatch(/^EFBIG.* The earlier contents were put back\.$/);
        // 是这里自己写回的,不当成别处的改动拦住下一次写入。
        expect(said[`${path} blocked`]).toBe(false);
        expect(readFileSync(join(root, path), "utf8") === small).toBe(true);
      }
      expect(said["huge.txt"]).toMatch(/^EFBIG.* The file may now be incomplete\.$/);
      expect(said["huge.txt blocked"]).toBe(false);
      expect(said["fresh.txt"]).toMatch(/^EFBIG.* No file was created\.$/);
      expect(existsSync(join(root, "fresh.txt"))).toBe(false);
      expect(said["large.txt"]).toMatch(
        /^EFBIG.* The file is now incomplete: its earlier contents could not be put back \(EFBIG/,
      );
      expect(said.recorded).toEqual([join(root, "large.txt"), join(root, "huge.txt")]);
    },
  );

  it("文件历史:改前字节先入库;恢复取最早版本、删新建文件、默认跳过外部改动,恢复可撤销,关闭后不记", async () => {
    // 记录里是真实路径;临时目录可能经过符号链接或 Windows 短文件名。
    const root = realpathSync.native(testDirectory("file-history-"));
    const log = new EventLog(join(root, "s.jsonl"));
    const hook = fileHistoryHook(log);
    const write = createWriteTool(root, { beforeWrite: hook });
    const edit = createEditTool(root, { beforeWrite: hook });
    const file = (name: string) => join(root, name);
    const original = "\uFEFFa\r\nb\r\n";
    // 保存改前内容的那一会儿里别处改了文件:不写,那次改动留着,也不记成模型的改动。
    writeFileSync(file("raced.txt"), "old text");
    const racing = createEditTool(root, {
      beforeWrite: async (change) => {
        const commit = await hook(change);
        writeFileSync(file("raced.txt"), "saved by the user");
        return commit;
      },
    });
    await expect(
      racing.execute({ path: "raced.txt", edits: [{ oldText: "old", newText: "new" }] }, ctx),
    ).rejects.toThrow(/changed on disk while this call was waiting to write/);
    expect(readFileSync(file("raced.txt"), "utf8")).toBe("saved by the user");
    writeFileSync(file("crlf.txt"), original);
    writeFileSync(file("kept.txt"), "one");
    const changes = () =>
      log.events.flatMap((e) =>
        e.type === "ext/event" && e.source === "files" && e.kind === "change"
          ? [e.payload as FileChange]
          : [],
      );
    const first = log.append({ type: "user/message", at: "t", text: "first" });
    await edit.execute({ path: "crlf.txt", edits: [{ oldText: "b", newText: "B" }] }, ctx);
    await write.execute({ path: "new/created.txt", content: "fresh" }, ctx);
    await write.execute({ path: "kept.txt", content: "two" }, ctx);
    log.append({ type: "user/message", at: "t", text: "second" });
    await edit.execute({ path: "crlf.txt", edits: [{ oldText: "a", newText: "A" }] }, ctx);
    expect(
      changes().map((c) => [
        c.by,
        c.path.slice(root.length + 1).replaceAll("\\", "/"),
        c.before === null,
      ]),
    ).toEqual([
      ["edit", "crlf.txt", false],
      ["write", "new/created.txt", true],
      ["write", "kept.txt", false],
      ["edit", "crlf.txt", false],
    ]);
    // 外部改动:当前内容不是 Clarook 最后写下的,默认不覆盖。
    writeFileSync(file("kept.txt"), "user edit");
    if (process.platform !== "win32") chmodSync(file("new/created.txt"), 0o755);
    const plan = planRestore(log.events, changesAfter(log.events, first), root);
    expect(
      plan.files.map((f) => [
        f.path.slice(root.length + 1).replaceAll("\\", "/"),
        f.change,
        f.state,
      ]),
    ).toEqual([
      ["crlf.txt", "modified", "ready"],
      ["new/created.txt", "created", "ready"],
      ["kept.txt", "modified", "changed"],
    ]);
    const ready = new Set(plan.files.filter((f) => f.state === "ready").map((f) => f.path));
    const record = await restoreFiles(log, plan.files, ready, { cwd: root, point: "p" });
    expect(readFileSync(file("crlf.txt"))).toEqual(Buffer.from(original));
    expect(existsSync(file("new/created.txt"))).toBe(false);
    expect(readFileSync(file("kept.txt"), "utf8")).toBe("user edit");
    expect(record.files.find((f) => f.path === file("kept.txt"))).toMatchObject({
      action: "skipped",
      reason: "changed since Clarook wrote it",
    });

    // 撤销:被覆盖的内容和被删的文件都回来;撤销过的不再是"上一次恢复"。
    const last = lastRestore(log.events);
    if (!last) throw new Error("restore missing");
    const undo = planRestore(log.events, last.changes, root);
    expect(undo.files.map((f) => f.state)).toEqual(["ready", "ready"]);
    await restoreFiles(log, undo.files, new Set(undo.files.map((f) => f.path)), {
      cwd: root,
      point: "undo",
      undoes: last.record.id,
    });
    expect(readFileSync(file("crlf.txt"), "utf8")).toBe("\uFEFFA\r\nB\r\n");
    expect(readFileSync(file("new/created.txt"), "utf8")).toBe("fresh");
    if (process.platform !== "win32")
      expect(statSync(file("new/created.txt")).mode & 0o111).not.toBe(0);
    expect(lastRestore(log.events)).toBeUndefined();

    // 用户明确包含时覆盖外部改动。
    const again = planRestore(log.events, changesAfter(log.events, first), root);
    const againRecord = await restoreFiles(log, again.files, new Set([file("kept.txt")]), {
      cwd: root,
      point: "p",
    });
    expect(readFileSync(file("kept.txt"), "utf8")).toBe("one");

    // 什么都没写的恢复不成为"上一次恢复"。
    await restoreFiles(log, again.files, new Set(), { cwd: root, point: "none" });
    expect(lastRestore(log.events)?.record.id).toBe(againRecord.id);

    // 恢复之后 Clarook 又改了文件:撤销默认跳过它;选择覆盖时新内容先存下,这次撤销本身可以再撤销。
    log.append({ type: "user/message", at: "t", text: "third" });
    await write.execute({ path: "kept.txt", content: "newer" }, ctx);
    const undoAgain = () => {
      const latest = lastRestore(log.events);
      if (!latest) throw new Error("restore missing");
      return { latest, plan: planRestore(log.events, latest.changes, root, { undo: true }) };
    };
    const blocked = undoAgain();
    expect(blocked.latest.record.id).toBe(againRecord.id);
    expect(blocked.plan.files.map((f) => [f.state, f.reason])).toEqual([
      ["changed", "changed since the restore"],
    ]);
    await restoreFiles(log, blocked.plan.files, new Set(), {
      cwd: root,
      point: "undo",
      undoes: againRecord.id,
    });
    expect(readFileSync(file("kept.txt"), "utf8")).toBe("newer");
    await restoreFiles(log, blocked.plan.files, new Set([file("kept.txt")]), {
      cwd: root,
      point: "undo",
      undoes: againRecord.id,
    });
    expect(readFileSync(file("kept.txt"), "utf8")).toBe("user edit");
    const redo = undoAgain();
    expect(redo.latest.record.undoes).toBe(againRecord.id);
    expect(redo.plan.files.map((f) => f.state)).toEqual(["ready"]);
    await restoreFiles(log, redo.plan.files, new Set([file("kept.txt")]), {
      cwd: root,
      point: "redo",
      undoes: redo.latest.record.id,
    });
    expect(readFileSync(file("kept.txt"), "utf8")).toBe("newer");

    // 写入失败(目标是目录)不留改动记录,恢复计划里也没有这一行。
    const fourth = log.append({ type: "user/message", at: "t", text: "fourth" });
    mkdirSync(file("folder"));
    const before = changes().length;
    await expect(write.execute({ path: "folder", content: "x" }, ctx)).rejects.toThrow();
    expect(changes().length).toBe(before);

    // 同一文件经目录链接与真实路径各改一次:记在同一个真实路径下,恢复回到最初内容。
    mkdirSync(file("real"));
    writeFileSync(file("real/t.txt"), "A");
    symlinkSync(file("real"), file("link"), "junction");
    await write.execute({ path: "real/t.txt", content: "B" }, ctx);
    await write.execute({ path: "link/t.txt", content: "C" }, ctx);
    const linked = planRestore(log.events, changesAfter(log.events, fourth), root);
    expect(
      linked.files.map((f) => [f.path.slice(root.length + 1).replaceAll("\\", "/"), f.state]),
    ).toEqual([["real/t.txt", "ready"]]);
    await restoreFiles(log, linked.files, new Set([file("real/t.txt")]), { cwd: root, point: "p" });
    expect(readFileSync(file("real/t.txt"), "utf8")).toBe("A");

    // 经悬空链接新建的文件记在链接指的位置:恢复删掉建出的文件,链接留着。Windows 上建文件链接要额外权限。
    const alias = log.append({ type: "user/message", at: "t", text: "alias" });
    if (process.platform !== "win32") {
      symlinkSync("made.txt", file("dangling.txt"));
      await write.execute({ path: "dangling.txt", content: "1" }, ctx);
      await write.execute({ path: "dangling.txt", content: "2" }, ctx);
    }
    // 删掉后换大小写重建:不分大小写的卷(macOS、Windows)上是同一个文件,恢复回最初内容而不是删掉它。
    writeFileSync(file("Case.txt"), "original");
    await write.execute({ path: "Case.txt", content: "1" }, ctx);
    const foldsCase = existsSync(file("case.TXT"));
    rmSync(file("Case.txt"));
    if (foldsCase) await write.execute({ path: "case.txt", content: "2" }, ctx);
    const aliased = planRestore(log.events, changesAfter(log.events, alias), root);
    await restoreFiles(log, aliased.files, new Set(aliased.files.map((f) => f.path)), {
      cwd: root,
      point: "p",
    });
    expect(existsSync(file("made.txt"))).toBe(false);
    if (process.platform !== "win32")
      expect(lstatSync(file("dangling.txt")).isSymbolicLink()).toBe(true);
    expect(readFileSync(file("Case.txt"), "utf8")).toBe("original");

    // 改过的两个文件后来换成了硬链接:仍是两个文件,各自按自己的原文恢复,不拿一个的原文写另一个。
    const joined = log.append({ type: "user/message", at: "t", text: "joined" });
    writeFileSync(file("a.md"), "a original");
    writeFileSync(file("b.md"), "b original");
    await write.execute({ path: "a.md", content: "a new" }, ctx);
    await write.execute({ path: "b.md", content: "b new" }, ctx);
    rmSync(file("a.md"));
    linkSync(file("b.md"), file("a.md"));
    expect(
      planRestore(log.events, changesAfter(log.events, joined), root).files.map((f) => [
        f.path === file("b.md"),
        f.state,
      ]),
    ).toEqual([
      [false, "changed"],
      [true, "ready"],
    ]);
    rmSync(file("a.md"));
    // 两项都能恢复而内容不同:写后一项会盖掉前一项,都不写。做完计划才连上的在写入前拦下。
    writeFileSync(file("a.md"), "a original");
    writeFileSync(file("b.md"), "b original");
    const merged = log.append({ type: "user/message", at: "t", text: "merged" });
    await write.execute({ path: "a.md", content: "shared" }, ctx);
    await write.execute({ path: "b.md", content: "shared" }, ctx);
    const relink = async (link: () => void) => {
      const early = planRestore(log.events, changesAfter(log.events, merged), root).files;
      rmSync(file("a.md"));
      link();
      const late = planRestore(log.events, changesAfter(log.events, merged), root).files;
      const result = await restoreFiles(log, early, new Set(early.map((f) => f.path)), {
        cwd: root,
        point: "p",
      });
      return [early, late, result.files.map((f) => ({ state: f.action }))].map((files) =>
        files.map((f) => f.state),
      );
    };
    expect(await relink(() => linkSync(file("b.md"), file("a.md")))).toEqual([
      ["ready", "ready"],
      ["changed", "changed"],
      ["skipped", "skipped"],
    ]);
    expect(readFileSync(file("b.md"), "utf8")).toBe("shared");
    // 换成符号链接的那一项不写,它指到的文件照常恢复成自己的原文。Windows 上建文件链接要额外权限。
    if (process.platform !== "win32") {
      rmSync(file("a.md"));
      writeFileSync(file("a.md"), "shared");
      expect(await relink(() => symlinkSync("b.md", file("a.md")))).toEqual([
        ["ready", "ready"],
        ["changed", "ready"],
        ["skipped", "wrote"],
      ]);
      expect(readFileSync(file("b.md"), "utf8")).toBe("b original");
    }
    rmSync(file("a.md"));

    // 换过会话目录:当前目录里的改动照常恢复,别处的列为 elsewhere 并写明目录;全在别处才整体拒绝。
    const other = file("other");
    mkdirSync(other);
    const fifth = log.append({ type: "user/message", at: "t", text: "fifth" });
    await write.execute({ path: "here.txt", content: "h" }, ctx);
    await createWriteTool(other, { beforeWrite: hook }).execute(
      { path: "there.txt", content: "t" },
      ctx,
    );
    const split = planRestore(log.events, changesAfter(log.events, fifth), root);
    expect(split.files.map((f) => [f.state, f.reason])).toEqual([
      ["ready", undefined],
      ["elsewhere", `made in ${other}`],
    ]);
    expect(
      planRestore(log.events, changesAfter(log.events, fifth), other).files.map((f) => f.state),
    ).toEqual(["elsewhere", "ready"]);
    expect(planRestore(log.events, changesAfter(log.events, first), "/elsewhere")).toEqual({
      files: [],
      directory: root,
    });

    // 别人的会话文件里按进程解析的路径:目录在这里对得上,也不能恢复。别处在项目外的写明在外面。
    const forged = (path: string, cwd: string, session = process.cwd(), startedIn = session) => {
      const index = log.append({
        type: "ext/event",
        at: "t",
        source: "files",
        kind: "change",
        payload: { by: "write", path, cwd, before: null, beforeHash: null, afterHash: "x" },
      });
      return planRestore(log.events, [index], session, { startedIn }).files.map((f) => [
        f.state,
        f.outside,
      ]);
    };
    const here = realPath(process.cwd());
    const unfixed = [["unfixed", undefined]];
    expect(forged("package.json", ".")).toEqual(unfixed);
    expect(forged(join(here, "package.json"), ".")).toEqual(unfixed);
    expect(forged("package.json", here)).toEqual(unfixed);
    expect(forged(`${here}/src/../package.json`, here)).toEqual(unfixed);
    if (process.platform === "linux")
      expect(forged("/proc/self/cwd/package.json", "/proc/self/cwd")).toEqual(unfixed);
    expect(forged(join(here, "package.json"), here)).toEqual([["changed", undefined]]);
    expect(forged(file("kept.txt"), here)).toEqual([["changed", true]]);
    // 会话目录也是文件里写的:不在启动目录里,或包着用户目录,就没有哪个文件算项目内。
    expect(forged(file("kept.txt"), root, root)).toEqual([["changed", undefined]]);
    expect(forged(file("kept.txt"), root, root, here)).toEqual([["changed", true]]);
    const top = parse(realPath(homedir())).root;
    expect(forged(file("kept.txt"), top, top)).toEqual([["changed", true]]);

    const count = changes().length;
    // /settings 为本会话关掉后,重新准备会话资源不会按启动参数打开。
    chooseFileHistory(log, false);
    configureFileHistory(log, true);
    await write.execute({ path: "kept.txt", content: "off" }, ctx);
    expect(changes().length).toBe(count);
    expect(readFileSync(file("kept.txt"), "utf8")).toBe("off");
    // 内存会话没有 Recording,什么都不记。
    const memory = new EventLog();
    await createWriteTool(root, { beforeWrite: fileHistoryHook(memory) }).execute(
      { path: "kept.txt", content: "memory" },
      ctx,
    );
    expect(memory.events).toEqual([]);
    log.recording?.dispose();
  });
});
