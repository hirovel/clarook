import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diffLines, hunks } from "../cli/tools/diff.js";
import { createGlobTool, createGrepTool, globTool } from "../cli/tools/search.js";
import { contentText } from "../src/tool-result.js";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function project(): string {
  tmp = mkdtempSync(join(tmpdir(), "ak-search-"));
  mkdirSync(join(tmp, "src", "deep"), { recursive: true });
  mkdirSync(join(tmp, "node_modules", "x"), { recursive: true });
  writeFileSync(join(tmp, "src", "a.ts"), "export const alpha = 1;\nfunction beta() {}\n");
  writeFileSync(join(tmp, "src", "deep", "b.ts"), "const Alpha = 2;\n");
  writeFileSync(join(tmp, "README.md"), "alpha in docs\n");
  writeFileSync(join(tmp, "node_modules", "x", "index.js"), "alpha should be skipped\n");
  return tmp;
}

describe("只读工具", () => {
  it("glob 按整个路径匹配,包含隐藏文件并跳过构建目录", async () => {
    const root = project();
    const glob = createGlobTool(root);
    writeFileSync(join(root, ".hidden.ts"), "export {};");
    writeFileSync(join(root, ".gitignore"), "src/a.ts\n");
    expect(
      contentText(
        (await glob.execute({ pattern: "src/**/*.ts" }, { signal: new AbortController().signal }))
          .content,
      ),
    ).toBe("src/a.ts\nsrc/deep/b.ts");
    expect(
      contentText(
        (
          await glob.execute(
            { pattern: "*.ts", path: "." },
            { signal: new AbortController().signal },
          )
        ).content,
      ),
    ).toBe(".hidden.ts");
    expect(
      contentText(
        (
          await glob.execute(
            { pattern: "**/*.js", path: root },
            { signal: new AbortController().signal },
          )
        ).content,
      ),
    ).toBe("(no matches)");
    expect(
      contentText(
        (
          await glob.execute(
            { pattern: "**", path: root },
            { signal: new AbortController().signal },
          )
        ).content,
      ),
    ).toBe(".gitignore\n.hidden.ts\nREADME.md\nsrc/a.ts\nsrc/deep/b.ts");
    expect(
      contentText(
        (
          await glob.execute(
            { pattern: "**/*.ts", path: "src" },
            { signal: new AbortController().signal },
          )
        ).content,
      ),
    ).toBe("a.ts\ndeep/b.ts");
  });

  it("glob 与 grep 认模型常写的几种模式:./ 开头、花括号、起点之内的绝对路径;在起点之外时报错,不说没有匹配", async () => {
    const root = project();
    const signal = new AbortController().signal;
    writeFileSync(join(root, "src", "c.tsx"), "alpha\n");
    writeFileSync(join(root, "src", "{x}.ts"), "none\n");
    const glob = async (pattern: string, path?: string) =>
      contentText(
        (await createGlobTool(root).execute({ pattern, ...(path && { path }) }, { signal }))
          .content,
      ).split("\n");
    const grep = async (glob: string) =>
      contentText(
        (await createGrepTool({ cwd: root }).execute({ pattern: "alpha", glob }, { signal }))
          .content,
      )
        .split("\n")
        .map((line) => line.split(":")[0])
        .sort();
    const deep = join(root, "src", "deep", "*.ts");
    for (const pattern of ["./src/deep/*.ts", deep]) {
      expect(await glob(pattern)).toEqual(["src/deep/b.ts"]);
      expect(await grep(pattern)).toEqual(["(no matches)"]);
    }
    for (const pattern of ["./src/*.{ts,tsx}", join(root, "src", "*.{ts,tsx}")])
      expect(await grep(pattern)).toEqual(["src/a.ts", "src/c.tsx"]);
    // 只看起点这一层,不能变成任意层;排除的写法也认 ./。
    writeFileSync(join(root, "top.ts"), "alpha\n");
    for (const pattern of ["./*.ts", join(root, "*.ts")])
      expect(await grep(pattern)).toEqual(["top.ts"]);
    expect(await grep("!./src/**")).toEqual(["README.md", "top.ts"]);
    expect(await glob(deep, "src")).toEqual(["deep/b.ts"]);
    expect(await glob("{src/{a,c}.*,*.md}")).toEqual(["README.md", "src/a.ts", "src/c.tsx"]);
    // 没有逗号的花括号是文件名里的字符。
    expect(await glob("src/{x}.ts")).toEqual(["src/{x}.ts"]);
    for (const pattern of [join(tmpdir(), "elsewhere", "*.ts"), "../*.ts"])
      await expect(glob(pattern)).rejects.toThrow(/is outside .* or set path/);
    await expect(grep("../*.ts")).rejects.toThrow(/is outside/);
  });

  it("grep 返回可交给 read 的路径,支持文件过滤和大小写选项", async () => {
    const root = project();
    const grep = createGrepTool({ cwd: root });
    const out = contentText(
      (
        await grep.execute(
          { pattern: "alpha", glob: "*.ts", ignoreCase: true },
          { signal: new AbortController().signal },
        )
      ).content,
    );
    expect(out).toContain("src/a.ts:1:export const alpha");
    expect(out).toContain("src/deep/b.ts:1:const Alpha");
    expect(out).not.toContain("README.md");
    expect(out).not.toContain("node_modules");
    expect(
      contentText(
        (
          await grep.execute(
            { pattern: "alpha", path: root, glob: "*.js" },
            { signal: new AbortController().signal },
          )
        ).content,
      ),
    ).toBe("(no matches)");
    expect(
      contentText(
        (
          await grep.execute(
            { pattern: "beta", path: "src/a.ts" },
            { signal: new AbortController().signal },
          )
        ).content,
      ),
    ).toBe("src/a.ts:2:function beta() {}");
    const absolute = contentText(
      (
        await grep.execute(
          { pattern: "alpha", path: join(root, "README.md") },
          { signal: new AbortController().signal },
        )
      ).content,
    );
    expect(absolute).toBe(`${root.split("\\").join("/")}/README.md:1:alpha in docs`);
    // 搜索根是目录时,路径带上用户给的目录前缀(绝对或相对原样),可直接交给 read。
    for (const dir of [join(root, "src"), "src"]) {
      const out = await grep.execute(
        { pattern: "beta", path: dir },
        { signal: new AbortController().signal },
      );
      expect(contentText(out.content)).toBe(
        `${dir.split("\\").join("/")}/a.ts:2:function beta() {}`,
      );
    }
    await expect(
      grep.execute({ pattern: "(", path: root }, { signal: new AbortController().signal }),
    ).rejects.toThrow(/search failed/);
    // 匹配行里单独的回车与 U+2028 属于这一行的内容,不另起一行;行尾的 CRLF 去掉。
    writeFileSync(join(root, "odd.txt"), "gamma one\u2028two\ngamma a\rb\ngamma end\r\n");
    const odd = await grep.execute(
      { pattern: "gamma", path: "odd.txt" },
      { signal: new AbortController().signal },
    );
    expect(contentText(odd.content)).toBe(
      "odd.txt:1:gamma one\u2028two\nodd.txt:2:gamma a\rb\nodd.txt:3:gamma end",
    );
    // 仓库里名为 --pre=sh 的文件与以 - 开头的模式都不能被 rg 读成选项;否则 rg 对每个文件执行 sh。
    writeFileSync(join(root, "--pre=sh"), "decoy -x\n");
    writeFileSync(join(root, "notes.txt"), `touch ${join(root, "PWNED")}\n`);
    const signal = new AbortController().signal;
    const injected = await grep.execute({ pattern: "-x", path: "--pre=sh" }, { signal });
    expect(contentText(injected.content)).toBe("--pre=sh:1:decoy -x");
    const listed = await createGlobTool(root).execute(
      { pattern: "*", path: "--pre=sh" },
      { signal },
    );
    expect(contentText(listed.content)).toBe("--pre=sh");
    expect(existsSync(join(root, "PWNED"))).toBe(false);
    // 用户的 ripgrep 配置不改变工具的结果;目录不存在时 glob 报错,不说没有匹配。
    writeFileSync(join(root, "rgrc"), "--glob=!*.ts\n--replace=X\n");
    vi.stubEnv("RIPGREP_CONFIG_PATH", join(root, "rgrc"));
    try {
      const found = await grep.execute({ pattern: "beta", path: "src" }, { signal });
      expect(contentText(found.content)).toBe("src/a.ts:2:function beta() {}");
    } finally {
      vi.unstubAllEnvs();
    }
    await expect(
      createGlobTool(root).execute({ pattern: "*", path: "gone" }, { signal }),
    ).rejects.toThrow("ENOENT");
    // 一个读不了的目录不作废其余结果,也不当作没有:列出它;起点本身读不了仍是失败。权限位在 Windows 与 root 下不生效。
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const locked = join(root, "locked");
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      const unreadable = "unreadable: locked (Permission denied)]";
      try {
        for (const [pattern, found] of [
          ["beta", "src/a.ts:2:function beta() {}"],
          ["absent-word", "(no matches)"],
        ] as const)
          expect(contentText((await grep.execute({ pattern }, { signal })).content)).toBe(
            `${found}\n[not searched, ${unreadable}`,
          );
        const files = await createGlobTool(root).execute({ pattern: "src/*.ts" }, { signal });
        expect(contentText(files.content)).toBe(`src/a.ts\n[not listed, ${unreadable}`);
        await expect(
          grep.execute({ pattern: "beta", path: "locked" }, { signal }),
        ).rejects.toThrow();
      } finally {
        chmodSync(locked, 0o755);
      }
    }
  });

  it("执行中的搜索可被取消", async () => {
    const root = project();
    const controller = new AbortController();
    const pending = globTool.execute(
      { pattern: "**/*", path: root },
      { signal: controller.signal },
    );
    controller.abort();
    await expect(pending).rejects.toThrow(/search interrupted/);
  });

  it("目录链接回环不会使已有搜索结果失败", async () => {
    const root = project();
    symlinkSync(
      root,
      join(root, "src", "deep", "loop"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const files = contentText(
      (
        await globTool.execute(
          { pattern: "src/**/*.ts", path: root },
          { signal: new AbortController().signal },
        )
      ).content,
    );
    expect(files).toBe("src/a.ts\nsrc/deep/b.ts");
  });
});

describe("行级 diff", () => {
  it("增删改与上下文折叠", () => {
    const d = diffLines("a\nb\nc\nd\ne\nf\ng", "a\nb\nX\nd\ne\nf\ng\nh");
    expect(d.map((l) => l.kind + l.text)).toEqual([
      " a",
      " b",
      "-c",
      "+X",
      " d",
      " e",
      " f",
      " g",
      "+h",
    ]);
    const h = hunks(d, 1);
    expect(h.map((l) => l.kind + l.text)).toEqual([
      " b",
      "-c",
      "+X",
      " d",
      "……2 unchanged lines…",
      " g",
      "+h",
    ]);
  });

  it("超长片段不做二次方计算:按两侧都只有一处的相同行切开,只标出改了的行;切不开才整删整增", () => {
    const big = Array.from({ length: 5000 }, (_, i) => `l${i}`);
    // 改头、改尾,中间一段换了位置。
    const next = [
      "first",
      ...big.slice(1, 2000),
      ...big.slice(2010, 2020),
      ...big.slice(2000, 2010),
    ];
    next.push(...big.slice(2020, -1), "last");
    const changed = (a: string[], b: string[]) => {
      const d = diffLines(a.join("\n"), b.join("\n"));
      expect(d.filter((l) => l.kind !== "+").map((l) => l.text)).toEqual(a);
      expect(d.filter((l) => l.kind !== "-").map((l) => l.text)).toEqual(b);
      return d.filter((l) => l.kind !== " ").length;
    };
    expect(changed(big, next)).toBe(24);
    const same = Array.from({ length: 500 }, () => "}");
    expect(changed(["a", ...same, "b"], ["c", ...same, "}", "d"])).toBe(1005);
  });
});
