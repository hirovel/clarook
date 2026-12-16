import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

  it("超长片段退化为整删整增,不做二次方计算", () => {
    const big = Array.from({ length: 500 }, (_, i) => `l${i}`).join("\n");
    const d = diffLines(big, `${big}\nmore`);
    expect(d.filter((l) => l.kind === "-")).toHaveLength(500);
    expect(d.filter((l) => l.kind === "+")).toHaveLength(501);
  });
});
