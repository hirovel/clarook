// 从内部架构文档生成一页目录:每节一行(行号、id、标题),供 agent 按需跳读,不必读完整份。
// 用法:node scripts/docs-index.mjs [--check]。--check 只比较,不写;过期时退出码 1。
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const source = "docs/architecture.html";
const target = "docs/index.md";
if (!existsSync(source)) process.exit(0);
const lines = readFileSync(source, "utf8").split("\n");
const rows = [];
for (let i = 0; i < lines.length; i++) {
  const id = /<section id="([^"]+)"/.exec(lines[i])?.[1];
  if (!id) continue;
  const title = /<h2[^>]*>(.*?)<\/h2>/.exec(`${lines[i]}${lines[i + 1] ?? ""}`)?.[1] ?? "";
  rows.push(`| ${id} | ${title.replace(/<[^>]+>/g, "").replaceAll("|", "/")} |`);
}
const text = [
  "# 架构文档目录",
  "",
  "由 `node scripts/docs-index.mjs` 生成,不手改。读某一节:`grep -n 'section id=\"<id>\"' docs/architecture.html` 取行号后按范围读。越靠后越新;同一主题以最后一节为准。待办在 `docs/backlog.md`。",
  "",
  "| id | 标题 |",
  "|---|---|",
  ...rows,
  "",
].join("\n");
if (process.argv.includes("--check")) {
  if (!existsSync(target) || readFileSync(target, "utf8") !== text) {
    console.error(`${target} is out of date. Run: node scripts/docs-index.mjs`);
    process.exit(1);
  }
} else writeFileSync(target, text, "utf8");
