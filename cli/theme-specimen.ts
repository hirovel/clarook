// 主题样张:用真实的角色和记号画一屏有代表性的界面,再列出每个角色。
// 终端里看(clarook themes show)和导出成网页(--html)是同一份内容,所以演示与实际一致。
import { ANSI16 } from "./color.js";
import { COLOR_ROLES, c, G, paintRole, type Rgb, type ThemeColors } from "./theme.js";

const USES: Record<(typeof COLOR_ROLES)[number], string> = {
  text: "body text, names",
  muted: "secondary text, results",
  subtle: "hints, metadata",
  accent: "seal, call and prompt marks, selected row",
  accentDim: "seal at the bottom of a breath",
  brand: "product name",
  danger: "errors, removed lines, things that need you",
  notice: "notices, compaction, changes, inline code",
  success: "added lines, success",
};

/** 一屏样张。颜色取当前色板,调用前先 applyTheme。 */
export function themeSpecimen(name: string): string[] {
  const swatch = (role: (typeof COLOR_ROLES)[number]) => paintRole(role, "██████");
  return [
    `${c.accent(G.seal)} ${c.bold(c.brand("clarook"))}  ${c.text("sonnet-5-5")}  ${c.subtle(`anthropic · 200k ctx · theme ${name}`)}`,
    "",
    `${c.accent(G.you)} ${c.bold(c.text("Raise the retry limit to 3 and add a test"))}`,
    "",
    `${c.muted(G.ok)} ${c.bold(c.text("read"))}  ${c.muted("src/retry.ts")}  ${c.subtle("48 lines · 2ms")}`,
    `${c.muted(G.ok)} ${c.bold(c.text("edit"))}  ${c.muted("src/retry.ts")}  ${c.subtle("3ms")}`,
    `  ${c.danger("- const MAX_RETRIES = 2;")}`,
    `  ${c.success("+ const MAX_RETRIES = 3;")}`,
    `${c.danger(G.err)} ${c.bold(c.text("bash"))}  ${c.muted("pnpm test retry")}  ${c.subtle("9 lines · 1.2s · error")}`,
    `${c.accent(G.call)} ${c.bold(c.text("bash"))}  ${c.muted("pnpm test")}`,
    "",
    `  ${c.text("The limit is now 3. The third failure rethrows the last error;")}`,
    `  ${c.text("next I will add a test for")} ${c.notice("retry()")} ${c.text("covering")} ${c.bold(c.text("that path"))}${c.text(".")}`,
    "",
    `${c.notice(`${G.compact} compacted: 41k → 9k tokens`)}${c.subtle("  /inspect compactions to compare")}`,
    `${c.danger(G.ask)} ${c.text("Trust")} ${c.bold(c.text("this folder"))}${c.text("?")}  ${c.subtle("Enter choose · Esc skip")}`,
    "",
    `${c.text(`${G.running} Receiving reply`)}  ${c.subtle("12s · ↑ 4.1k ↓ 320 · $0.02")}`,
    `${c.muted(`${G.idle} Ready`)}`,
    `${c.accent(G.cursor)} ${c.subtle("Ask anything · / for commands")}${c.accent("▏")}`,
    "",
    ...COLOR_ROLES.map(
      (role) => `${swatch(role)} ${c.text(role.padEnd(10))} ${c.subtle(USES[role])}`,
    ),
  ];
}

const hex = ([r, g, b]: Rgb): string =>
  `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;

/** 主题不规定终端底色;样张网页按正文的明暗给一个常见的底,只用于演示。 */
export function assumedBackground(theme: ThemeColors): Rgb {
  return theme.text[0] + theme.text[1] + theme.text[2] < 384 ? [250, 250, 248] : [24, 24, 27];
}

const ESC = String.fromCharCode(27);
const SGR = new RegExp(`(${ESC}\\[[0-9;]*m)`);

/**
 * 把带颜色与粗体的终端行转成网页片段。只认本文件会产生的序列。
 * 终端色板的颜色(30–37)按 ANSI16 取值,变淡按半透明画:网页里没有终端可问。
 */
function ansiToHtml(line: string): string {
  let fg = "";
  let bg = "";
  let bold = false;
  let faint = false;
  let out = "";
  const safe = (text: string) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  for (const part of line.split(SGR)) {
    const code = part.startsWith(ESC) && part.endsWith("m") ? part.slice(2, -1) : undefined;
    if (code === undefined) {
      if (!part) continue;
      const style = [
        fg && `color:${fg}`,
        bg && `background:${bg}`,
        bold && "font-weight:700",
        faint && "opacity:.6",
      ]
        .filter(Boolean)
        .join(";");
      out += style ? `<span style="${style}">${safe(part)}</span>` : safe(part);
      continue;
    }
    const n = code.split(";").map(Number);
    if (n[0] === 38 && n[1] === 2) fg = `rgb(${n[2]},${n[3]},${n[4]})`;
    else if (n[0] === 48 && n[1] === 2) bg = `rgb(${n[2]},${n[3]},${n[4]})`;
    else
      for (const value of n) {
        if (value === 39) fg = "";
        else if (value === 49) bg = "";
        else if (value === 1) bold = true;
        else if (value === 2) faint = true;
        else if (value === 22) {
          bold = false;
          faint = false;
        } else if (value >= 30 && value <= 37) fg = `rgb(${(ANSI16[value - 30] as Rgb).join(",")})`;
      }
  }
  return out;
}

/** 多个主题的样张拼成一个自包含的网页。lines 由调用者在各自的色板下生成。 */
export function specimenHtml(
  specimens: readonly { name: string; theme: ThemeColors; lines: readonly string[] }[],
): string {
  const cards = specimens
    .map(
      ({ name, theme, lines }) =>
        `<figure><figcaption>${name}</figcaption><pre style="background:${hex(assumedBackground(theme))};color:${hex(theme.text)}">${lines.map(ansiToHtml).join("\n")}</pre></figure>`,
    )
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Clarook themes</title>
<style>
body{margin:0;padding:16px;font-family:system-ui,sans-serif;background:#f4f2ee;color:#2d2823}
@media (prefers-color-scheme:dark){body{background:#121214;color:#dcd9d2}}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(520px,1fr));gap:16px}
figure{margin:0;border-radius:8px;overflow:hidden;border:1px solid #8884}
figcaption{padding:8px 12px;font-weight:600}
pre{margin:0;padding:14px 16px;font:13px/1.55 ui-monospace,Menlo,Consolas,monospace;overflow-x:auto}
</style></head><body><main>
${cards}
</main></body></html>
`;
}
