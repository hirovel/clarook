// 把回复里的 Mermaid 代码块画成终端里的字符图。画不出、有警告或比可用宽度宽时保留原代码块。
import { createRequire } from "node:module";
import { marked } from "marked";

// 画图库只在回复里真有 mermaid 块时加载,省掉每次启动的约 20 ms。同步加载,渲染路径保持同步。
let renderer: typeof import("lovely-mermaid").render | undefined;
const render: typeof import("lovely-mermaid").render = (source) => {
  renderer ??= (createRequire(import.meta.url)("lovely-mermaid") as typeof import("lovely-mermaid"))
    .render;
  return renderer(source);
};

const isMermaid = (token: { type: string; lang?: string }): boolean =>
  token.type === "code" && token.lang?.trim().split(/\s+/, 1)[0]?.toLowerCase() === "mermaid";

/** 每行包成行内代码:Markdown 才会保留空格与制表符号。反引号定界符比内容里最长的一串多一个。 */
function codeSpan(line: string): string {
  const content = line || " ";
  const longest = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  const pad = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${fence}${pad}${content}${pad}${fence}`;
}

export function renderMermaidBlocks(markdown: string, width: number): string {
  if (!/```\s*mermaid|~~~\s*mermaid/i.test(markdown)) return markdown;
  try {
    return marked
      .lexer(markdown)
      .map((token) => {
        if (!isMermaid(token)) return token.raw;
        const art = render((token as { text: string }).text);
        if (!art || art.width > width) return token.raw;
        if (art.warnings.length > 0)
          return `${token.raw}\n${codeSpan(`Mermaid diagram not rendered: ${art.warnings[0]}`)}  \n`;
        // 行尾两个空格是 Markdown 的硬换行,每行图各占一行。
        return `${art.plain.map(codeSpan).join("  \n")}\n`;
      })
      .join("");
  } catch {
    return markdown;
  }
}
