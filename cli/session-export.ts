// HTML只读原事件快照,不重建模型上下文。配色取主题色板;扩展对工具的显示由调用方给出,
// 没有界面的入口(命令行、RPC)经本文件的 headlessToolViews 走与界面相同的 renderToolViews。
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, resolve } from "node:path";
import { type KernelConfig, loadConfig, type PackageDeclaration } from "../src/config.js";
import { fmtCost, type Price } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import { directoryAt } from "../src/session-directory.js";
import { applyPreset, parseCommonArgs } from "./args.js";
import { ANSI16 } from "./color.js";
import { importExtensionModules, loadExtensions } from "./extensions.js";
import { fmtMs } from "./inspector-format.js";
import { extensionKeys } from "./keybindings.js";
import { isLoopRun } from "./loop.js";
import {
  resolvePackages,
  scanProjectExtensions,
  selectExtensions,
  themeSources,
} from "./packages.js";
import {
  type ProjectTrustChoice,
  projectReviewDecision,
  untrustedProjectNotice,
} from "./project-trust.js";
import { sessionDirectoryError } from "./session-directory.js";
import {
  applyTheme,
  c,
  currentTheme,
  editorTheme,
  highlightScript,
  mix,
  type Rgb,
  resolveTheme,
  type ThemeColors,
} from "./theme.js";
import { assumedBackground } from "./theme-specimen.js";
import { timelineIndex, timelineSummary, turnTimeline } from "./timeline.js";
import { renderToolViews, type ToolRenderers } from "./tool-renderers.js";
import { type Terminal, TuiMainScreen } from "./ui/index.js";

export function defaultSessionHtmlPath(sourceFile: string | undefined, cwd: string): string {
  if (!sourceFile) return resolve(cwd, "clarook-session.html");
  const file = resolve(cwd, sourceFile);
  const extension = extname(file);
  return join(dirname(file), `${basename(file, extension)}.html`);
}

/**
 * 扩展对工具的显示,都是终端行,查看脚本不把它们当 HTML。
 * results 按结果事件下标;calls 按"发起调用的事件下标:调用 id"。
 */
export type ExportViews = {
  readonly results?: Readonly<Record<number, readonly string[]>>;
  readonly calls?: Readonly<Record<string, readonly string[]>>;
};

/**
 * 没有终端可问的入口用的色板:配置的主题在深色终端下的那一组。
 * 不看标准输出是否接着终端,同一份配置导出的页面不随调用方式变。
 */
export function headlessTheme(
  name: string | undefined,
  packages: readonly PackageDeclaration[] | undefined,
  cwd: string,
  choice?: ProjectTrustChoice,
): ThemeColors {
  return resolveTheme(name ?? "eagle", themeSources(packages, undefined, cwd, choice), {
    appearance: "dark",
  });
}

// 渲染器要一个组件环境;这块屏不接终端,写入全部丢弃。
const inertTerminal: Terminal = {
  start() {},
  stop() {},
  drainInput: async () => {},
  write() {},
  columns: 100,
  rows: 40,
  kittyProtocolActive: false,
  moveBy() {},
  hideCursor() {},
  showCursor() {},
  clearLine() {},
  clearFromCursor() {},
  clearScreen() {},
  setTitle() {},
  setProgress() {},
};

/**
 * 命令行与 RPC 导出用:与界面走同一个 renderToolViews,只是组件环境不接终端。
 * 渲染期间颜色函数按导出的色板取色,视图与页面一致;渲染器出错的那一条不出现在返回值里。
 */
export function headlessToolViews(
  events: readonly AgentEvent[],
  renderers: ToolRenderers | undefined,
  cwd: string,
  theme: ThemeColors,
): ExportViews | undefined {
  if (!renderers || Object.keys(renderers).length === 0) return undefined;
  const tui = new TuiMainScreen(inertTerminal);
  // 停着的屏不排帧:渲染器请求重画不会留下定时器。
  tui.stop();
  const previous = currentTheme();
  applyTheme(theme);
  try {
    return renderToolViews(
      events,
      renderers,
      { tui, theme: c, editorTheme, keybindings: extensionKeys(), requestRender() {} },
      cwd,
    );
  } finally {
    applyTheme(previous);
  }
}

const usesTools = (events: readonly AgentEvent[]): boolean =>
  events.some(
    (event) =>
      event.type === "tool/result" ||
      (event.type === "assistant/message" && event.toolCalls.length > 0),
  );

/**
 * 命令行导出一份会话文件。扩展按会话记录的目录发现,规则与会话启动相同:
 * 用户目录、配置点名的、已安装的包,以及目录已受信时的项目扩展与项目包。
 * 未受信的项目不导入任何代码;扩展装不上时照常导出,原因放进 notices。
 */
export async function exportSessionFile(
  log: EventLog,
  outputFile: string,
  children?: readonly (readonly AgentEvent[])[],
): Promise<{ notices: string[] }> {
  // 扩展工厂拿到的是这份未落盘的日志;导出只取装载之前的事实。
  const events = log.events.slice();
  const notices: string[] = [];
  // 配置读不了不该挡住导出:此时不带扩展视图,用缺省主题。
  let config: KernelConfig;
  try {
    config = loadConfig().config;
  } catch (error) {
    notices.push(
      `Configuration not read (${errorMessage(error)}); exported without extension views.`,
    );
    await writeSessionHtml(events, outputFile, undefined, undefined, undefined, children);
    return { notices };
  }
  const recorded = directoryAt(events)?.cwd;
  const cwd =
    recorded !== undefined && sessionDirectoryError(recorded) === undefined ? recorded : undefined;
  const args = applyPreset(parseCommonArgs([]), config, cwd ?? process.cwd());
  const theme = headlessTheme(args.theme, config.packages, cwd ?? process.cwd(), args);
  let views: ExportViews | undefined;
  const finish = async () => {
    await writeSessionHtml(events, outputFile, views, theme, undefined, children);
    return { notices };
  };
  // 没有工具调用的会话用不到渲染器,不为它执行扩展代码。
  if (!usesTools(events)) return finish();
  if (cwd === undefined) {
    // 没记目录(0.2.0 之前的会话)与记下的目录已不可用是两回事,各说各的。
    notices.push(
      recorded === undefined
        ? "Extension views skipped: this session has no recorded directory. Bind one with clarook sessions directory SESSION_FILE DIRECTORY."
        : "Extension views skipped: the session directory is not available.",
    );
    return finish();
  }
  try {
    const scan = scanProjectExtensions(cwd, {
      mode: args.extensionDiscovery,
      explicit: args.extensions,
      entryCwd: cwd,
    });
    const review = scan.review();
    const decision = review && projectReviewDecision(review, args);
    const trusted = !review || decision === "trust";
    if (review && decision === "ask" && review.paths.length + review.packages.length > 0)
      notices.push(`${untrustedProjectNotice(cwd)} Exported without their views.`);
    const packaged = resolvePackages(
      config.packages,
      undefined,
      trusted ? { declarations: scan.projectPackages, base: cwd } : undefined,
    );
    const paths = selectExtensions(scan.extensions.items, packaged.packages, trusted).map(
      ({ path }) => path,
    );
    if (paths.length > 0) {
      const loaded = await loadExtensions(
        await importExtensionModules(paths, cwd),
        { cwd, log },
        { ...(args.extensionOptions && { extensionOptions: args.extensionOptions }) },
      );
      try {
        views = headlessToolViews(events, loaded.toolRenderers, cwd, theme);
      } finally {
        await loaded.dispose();
      }
    }
  } catch (error) {
    notices.push(`Extension views skipped: ${errorMessage(error)}`);
  }
  return finish();
}

export async function writeSessionHtml(
  events: readonly AgentEvent[],
  outputFile: string,
  views?: ExportViews,
  theme?: ThemeColors,
  priceFor?: (model: string) => Price | undefined,
  children?: readonly (readonly AgentEvent[])[],
): Promise<string> {
  const html = sessionHtml(events, views, theme, priceFor, children);
  await writeFile(outputFile, html, { encoding: "utf8", flag: "wx", mode: 0o600 });
  return outputFile;
}

const css = ([r, g, b]: Rgb): string =>
  `#${[r, g, b].map((value) => value.toString(16).padStart(2, "0")).join("")}`;

/**
 * 页面的配色全部来自色板。主题只有前景角色,纸面取样张网页同一条规则:按正文明暗给一个常见的底。
 * 分隔线与衬底是纸面向正文色走一小步,所以深浅两组都成立。
 */
function paletteCss(theme: ThemeColors): string {
  const paper = assumedBackground(theme);
  const vars: Record<string, Rgb> = {
    ink: theme.text,
    muted: theme.muted,
    subtle: theme.subtle,
    line: mix(paper, theme.text, 0.2),
    paper,
    panel: mix(paper, theme.text, 0.07),
    accent: theme.accent,
    notice: theme.notice,
    success: theme.success,
    danger: theme.danger,
  };
  const scheme = paper[0] + paper[1] + paper[2] > 384 ? "light" : "dark";
  return `:root{color-scheme:${scheme};${Object.entries(vars)
    .map(([name, value]) => `--${name}:${css(value)}`)
    .join(";")}}`;
}

/**
 * 每个回合的时间线,按回合开始那条消息的下标;耗时与花费在这里格式化成字符串,页面脚本只画。
 * 不给 priceFor 时不写花费;children 是直接子会话的事件数组,与界面的时间线同一来源。
 */
function exportTimelines(
  events: readonly AgentEvent[],
  priceFor: ((model: string) => Price | undefined) | undefined,
  children: readonly (readonly AgentEvent[])[] | undefined,
) {
  const index = timelineIndex(events, children);
  const out: Record<number, unknown> = {};
  for (const turn of index.starts.keys()) {
    const t = turnTimeline(
      events,
      turn,
      { ...(priceFor && { priceFor }), ...(children && { children }) },
      index,
    );
    if (!t || t.rows.length === 0) continue;
    out[t.event] = {
      turn: t.turn,
      summary: timelineSummary(t),
      total: t.total,
      rows: t.rows.map((r) => ({
        kind: r.kind,
        label: `${r.failed ? "✗ " : ""}${r.label}`,
        start: r.start,
        duration: r.duration,
        ...(r.wait !== undefined && { wait: r.wait }),
        ...(r.failed && { failed: true }),
        text: `${fmtMs(Math.round(r.duration))}${r.cost !== undefined ? ` · ${fmtCost(r.cost)}` : ""}${r.requests !== undefined ? ` · ${r.requests} req` : ""}`,
      })),
    };
  }
  return out;
}

/** 不给 theme 时取当前生效的色板:界面里就是用户正在看的那一套。 */
export function sessionHtml(
  events: readonly AgentEvent[],
  views: ExportViews = {},
  theme: ThemeColors = currentTheme(),
  priceFor?: (model: string) => Price | undefined,
  children?: readonly (readonly AgentEvent[])[],
): string {
  const route = history(events);
  // history已校验导航事实;原始父链只用于保留非语义事件,导航仍取positions合同。
  const parents: number[] = [];
  let head = -1;
  for (const [index, event] of events.entries()) {
    parents.push(event.type === "context/branch" ? event.target : head);
    head = event.type === "context/select" ? event.target : index;
  }
  const data = JSON.stringify({
    events,
    parents,
    positions: route.positions(),
    current: route.position,
    head: route.head,
    views: views.results ?? {},
    callViews: views.calls ?? {},
    // 循环到点发的 user 消息:对话里画成自动消息,导出页同样不标成用户输入。
    loopRuns: events.flatMap((_, index) => (isLoopRun(events, index) ? [index] : [])),
    timelines: exportTimelines(events, priceFor, children),
  }).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  // 词法器随离线文件携带，直接取当前依赖的发布产物，避免另存一套 vendor 源码。
  const markedRoot = dirname(createRequire(import.meta.url).resolve("marked/package.json"));
  const markedLicense = readFileSync(join(markedRoot, "LICENSE"), "utf8");
  const markedScript = readFileSync(join(markedRoot, "lib/marked.umd.js"), "utf8").replace(
    /^\/\/# sourceMappingURL=.*$/m,
    "",
  );
  // 高亮库是随包携带的浏览器构建,与终端着色同一份。
  // 内联脚本里的 "<!--" 会改变 HTML 对脚本结束标签的判断;它只出现在正则字面量里,转义后含义不变。
  const highlightSource = highlightScript()?.replaceAll("<!--", "<\\x21--");
  if (highlightSource === undefined)
    throw new Error("highlight.min.js is missing from the installation.");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>Clarook session</title><style>${paletteCss(theme)}${viewerStyle}</style></head>
<body><main><header><p class="eyebrow">CLAROOK · OFFLINE SESSION</p><h1 id="title">Session</h1>
<p class="note">Original messages and saved context changes across every branch. This viewing copy is not a restorable session backup.</p>
<div class="navigation"><label for="route">Browse route</label><select id="route"></select><button id="parent" type="button">Parent</button><button id="current" type="button">Saved route</button></div>
<p id="status" class="note" aria-live="polite"></p></header><div id="messages"></div>
<details id="journal"><summary id="journal-title">All saved events</summary><div id="journal-events"></div></details>
<footer>Browsing changes this page only. No network, tools, external attachments, or model requests.</footer></main>
<script id="session-data" type="application/json">${data}</script><script>/*${markedLicense}*/\n${markedScript}\n${highlightSource}\n${viewerScript}</script></body></html>`;
}

const viewerStyle = `
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 system-ui,sans-serif}
main{max-width:960px;margin:auto;padding:40px 28px}header{margin-bottom:32px}h1{font-size:30px;line-height:1.25;margin:8px 0 16px;overflow-wrap:anywhere}
.eyebrow{font-size:11px;letter-spacing:.15em;color:var(--accent)}.note,footer{font-size:13px;color:var(--muted)}
.navigation{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:24px}label{font-size:13px}select{flex:1;min-width:0;max-width:100%}
select,button{font:inherit;font-size:13px;background:var(--panel);border:1px solid var(--line);border-radius:5px;padding:8px 10px;color:var(--ink)}button{cursor:pointer}button:disabled{opacity:.4;cursor:default}
article{padding:24px 0;border-top:1px solid var(--line);min-width:0}h2{font-size:14px;margin:0 0 12px;font-weight:650}h3{font-size:13px;margin:18px 0 8px;color:var(--muted)}
.tag{font-size:11px;font-weight:400;background:var(--panel);border-radius:4px;padding:3px 7px;margin-left:8px;overflow-wrap:anywhere}.time{font-size:11px;color:var(--muted);margin-left:10px;font-weight:400}
pre{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;font:14px/1.65 ui-monospace,SFMono-Regular,Consolas,monospace;margin:10px 0}
.markdown{overflow-wrap:anywhere}.markdown p{margin:.55em 0}.markdown h3,.markdown h4,.markdown h5,.markdown h6{font-weight:650;line-height:1.35;color:var(--ink);margin:1em 0 .35em}.markdown h3{font-size:1.35em}.markdown h4{font-size:1.15em}
.markdown blockquote{border-left:3px solid var(--line);margin:1em 0;padding-left:1em}.markdown pre{background:var(--panel);padding:12px;white-space:pre;overflow:auto;border-radius:4px}.markdown :not(pre)>code{background:var(--panel);padding:.1em .3em;border-radius:3px}.markdown .table-scroll{overflow:auto}.markdown table{border-collapse:collapse}.markdown td,.markdown th{padding:.3em .65em;border:1px solid var(--line);text-align:start}
.hljs-comment,.hljs-quote{color:var(--subtle);font-style:italic}.hljs-string,.hljs-regexp,.hljs-symbol,.hljs-char{color:var(--success)}.hljs-number,.hljs-literal{color:var(--notice)}.hljs-keyword,.hljs-selector-tag,.hljs-built_in{color:var(--accent);font-weight:600}.hljs-title,.hljs-section,.hljs-name{color:var(--notice)}.hljs-type,.hljs-attr,.hljs-attribute,.hljs-variable,.hljs-template-variable{color:var(--muted)}.hljs-meta{color:var(--muted)}.hljs-addition{color:var(--success)}.hljs-deletion{color:var(--danger)}.hljs-emphasis{font-style:italic}.hljs-strong{font-weight:650}
pre.terminal{background:var(--panel);color:var(--ink);padding:12px;border-radius:4px;white-space:pre;overflow:auto;font-size:13px}
figure{margin:16px 0}img{max-width:100%;height:auto;border:1px solid var(--line);border-radius:4px}figcaption{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
details{margin-top:14px}summary{cursor:pointer;font-size:12px;color:var(--muted);overflow-wrap:anywhere}details pre{font-size:12px}#journal{border-top:1px solid var(--line);padding-top:20px}footer{margin-top:40px}
.timeline-row{display:grid;grid-template-columns:9em 1fr 9em;gap:8px;align-items:center;font-size:12px}.timeline-row span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.timeline-bar{position:relative;height:10px;background:var(--panel);border-radius:2px;overflow:hidden}.timeline-bar i{position:absolute;top:0;bottom:0;min-width:1px}
.k-model{background:var(--accent)}.k-wait{background:var(--accent);opacity:.35}.k-tool{background:var(--success)}.k-retry{background:var(--notice)}.k-compaction{background:var(--muted)}.k-side,.k-child{background:var(--subtle)}.k-prepare{background:var(--line)}.k-failed{background:var(--danger)}
@media(max-width:540px){main{padding:24px 16px}.navigation label{width:100%}.navigation select{flex-basis:100%}.time{display:block;margin:4px 0 0}h1{font-size:25px}}
`;

// 静态脚本不插入任何事件值;所有数据通过textContent进入DOM。
const viewerScript = String.raw`
(() => {
  "use strict";
  const data = JSON.parse(document.getElementById("session-data").textContent);
  const { events, positions, parents } = data;
  const byPosition = new Map(positions.map(position => [position.event, position]));
  const hasChildren = new Set(positions.map(position => position.parent));
  const leaves = positions.filter(position => !hasChildren.has(position.event));
  const selector = document.getElementById("route");
  const messages = document.getElementById("messages");
  const parentButton = document.getElementById("parent");
  let selected = data.current;

  function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = String(text);
    if (className) element.className = className;
    return element;
  }
  function json(value) { return JSON.stringify(value, null, 2); }
  // 代码着色交给随页携带的 highlight.js:它的输出是已转义的标记,只有这一处写 innerHTML。
  function highlight(code, text, name) {
    const lang = String(name || "").trim().split(/\s+/)[0].toLowerCase();
    if (lang && text.length <= 200000 && hljs.getLanguage(lang)) {
      try {
        code.innerHTML = hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
        code.className = "hljs";
        return;
      } catch {}
    }
    code.textContent = text;
  }
  // 扩展视图是终端行:只认颜色与粗斜体序列,其余转义丢弃,文字照旧经textContent。
  const BASIC = ${JSON.stringify(ANSI16.map(css))};
  function terminal(parent, lines) {
    const pre = node("pre", undefined, "terminal");
    let style = {};
    for (const [i, line] of lines.entries()) {
      if (i) pre.append(document.createTextNode("\n"));
      let last = 0;
      const flush = end => {
        if (end <= last) return;
        const text = String(line).slice(last, end).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
        if (!text) return;
        const span = node("span", text);
        if (style.color) span.style.color = style.color;
        if (style.bold) span.style.fontWeight = "650";
        if (style.dim) span.style.opacity = ".65";
        if (style.italic) span.style.fontStyle = "italic";
        if (style.underline) span.style.textDecoration = "underline";
        pre.append(span);
      };
      for (const match of String(line).matchAll(/\x1b(?:\[([0-9;:?<=>]*)[ -\/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g)) {
        flush(match.index);
        last = match.index + match[0].length;
        if (match[2] !== "m") continue;
        const codes = (match[1] || "0").split(";").map(Number);
        for (let k = 0; k < codes.length; k++) {
          const code = codes[k];
          if (code === 0) style = {};
          else if (code === 1) style.bold = true; else if (code === 2) style.dim = true;
          else if (code === 3) style.italic = true; else if (code === 4) style.underline = true;
          else if (code === 22) { style.bold = false; style.dim = false; }
          else if (code === 23) style.italic = false; else if (code === 24) style.underline = false;
          else if (code === 39) style.color = undefined;
          else if (code >= 30 && code <= 37) style.color = BASIC[code - 30];
          else if (code >= 90 && code <= 97) style.color = BASIC[code - 82];
          else if (code === 38 || code === 48) {
            const rgb = codes[k + 1] === 2 ? codes.slice(k + 2, k + 5) : undefined;
            k += codes[k + 1] === 2 ? 4 : codes[k + 1] === 5 ? 2 : 0;
            if (code === 38 && rgb && rgb.length === 3 && rgb.every(v => Number.isInteger(v) && v >= 0 && v <= 255))
              style.color = "rgb(" + rgb.join(",") + ")";
          }
        }
      }
      flush(String(line).length);
    }
    parent.append(pre);
  }
  function raw(parent, title, value) {
    const details = node("details");
    details.append(node("summary", title));
    let built = false;
    details.addEventListener("toggle", () => {
      if (details.open && !built) { details.append(node("pre", json(value))); built = true; }
    });
    parent.append(details);
  }
  function label(index) {
    const event = events[index];
    if (!event) return "Empty session";
    const position = byPosition.get(index);
    const preview = event.text || event.summary || event.command || event.model || event.type;
    return (position && position.label ? position.label + " · " : "") +
      event.type + " · " + String(preview).replace(/\s+/g, " ").slice(0, 80);
  }
  function image(parent, block) {
    const caption = block.name || block.mimeType || "Saved image";
    const figure = node("figure");
    if (/^image\/(png|jpeg|gif|webp)$/.test(block.mimeType) &&
        typeof block.data === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(block.data)) {
      const img = node("img");
      img.src = "data:" + block.mimeType + ";base64," + block.data;
      img.alt = caption;
      img.loading = "lazy";
      figure.append(img);
    }
    figure.append(node("figcaption", caption + " · saved image"));
    parent.append(figure);
  }
  function markdownTokens(parent, tokens) {
    for (const t of tokens) {
      switch (t.type) {
        case "space": break;
        case "br": case "hr": parent.append(node(t.type)); break;
        case "code": {
          const pre = node("pre"); const code = node("code");
          highlight(code, t.text, t.lang); pre.append(code); parent.append(pre); break;
        }
        case "codespan": parent.append(node("code", t.text)); break;
        case "checkbox": parent.append(node("span", t.checked ? "☑ " : "☐ ")); break;
        case "text": case "escape":
          if (t.tokens) markdownTokens(parent, t.tokens);
          else parent.append(document.createTextNode(t.text));
          break;
        case "table": {
          const scroll = node("div", undefined, "table-scroll");
          const table = node("table");
          for (const cells of [t.header, ...t.rows]) {
            const row = node("tr");
            for (const cell of cells) {
              const td = node(cell.header ? "th" : "td");
              markdownTokens(td, cell.tokens); row.append(td);
            }
            table.append(row);
          }
          scroll.append(table); parent.append(scroll); break;
        }
        case "list": {
          const list = node(t.ordered ? "ol" : "ul");
          if (t.ordered) list.start = t.start;
          for (const item of t.items) {
            const li = node("li"); markdownTokens(li, item.tokens); list.append(li);
          }
          parent.append(list); break;
        }
        case "heading": case "paragraph": case "blockquote":
        case "strong": case "em": case "del": {
          const tag = t.type === "heading" ? "h" + Math.min(6, t.depth + 2) :
            t.type === "paragraph" ? "p" : t.type;
          const nested = node(tag); markdownTokens(nested, t.tokens); parent.append(nested); break;
        }
        default: parent.append(document.createTextNode(t.raw));
      }
    }
  }
  function markdown(text) {
    const box = node("div", undefined, "markdown");
    try { markdownTokens(box, marked.lexer(text, {gfm:true, breaks:true})); }
    catch { return node("pre", text); }
    return box;
  }
  function content(parent, value) {
    if (typeof value === "string") { parent.append(node("pre", value)); return; }
    for (const block of value || []) {
      if (block.type === "text") parent.append(node("pre", block.text));
      else if (block.type === "image") image(parent, block);
      else parent.append(node("p", "Saved content: " + String(block.type), "note"));
    }
  }
  function system(parent, value) {
    if (typeof value === "string") { parent.append(node("pre", value)); return; }
    for (const part of value || []) {
      parent.append(node("h3", part.name + (part.enabled ? "" : " (disabled)")));
      parent.append(node("pre", part.text));
    }
  }
  // 回合时间线:横条按回合总时长缩放;等首字那一段颜色浅。展开时才建。
  function timeline(parent, t) {
    const details = node("details");
    details.append(node("summary", "Turn " + t.turn + " timeline · " + t.summary));
    let built = false;
    details.addEventListener("toggle", () => {
      if (!details.open || built) return;
      built = true;
      const pct = ms => (t.total > 0 ? Math.min(100, (ms / t.total) * 100) : 0) + "%";
      for (const row of t.rows) {
        const line = node("div", undefined, "timeline-row");
        line.append(node("span", row.label));
        const bar = node("div", undefined, "timeline-bar");
        const part = (from, length, kind) => {
          const cell = node("i", undefined, "k-" + kind);
          cell.style.left = pct(from); cell.style.width = pct(length);
          bar.append(cell);
        };
        const wait = typeof row.wait === "number" ? row.wait : 0;
        const kind = row.failed ? "failed" : row.kind;
        if (wait > 0) part(row.start, wait, "wait");
        part(row.start + wait, row.duration - wait, kind);
        line.append(bar, node("span", row.text));
        details.append(line);
      }
    });
    parent.append(details);
  }
  function executionStatus(parent, event) {
    const facts = [];
    if (event.outcome === "unknown") facts.push("Outcome unknown");
    if (event.isError) facts.push("Error");
    if (typeof event.durationMs === "number") facts.push(event.durationMs + " ms");
    if (event.status) facts.push(event.status);
    if (facts.length) parent.append(node("p", facts.join(" · "), "note"));
  }
  function card(index) {
    const event = events[index];
    const titles = {"session/start":"System", "user/message":"User", "custom/message":"Extension message", "assistant/message":"Assistant",
      "task/report":"Automated sub-agent report", "task/start":"Task started", "task/end":"Task ended",
      "tool/executed":"Original tool execution", "tool/result":"Final model result", "user/shell":"User shell",
      "context/edit":"Context edit", "context/drop":"Context drop", "context/branch":"Branch summary",
      "compaction":"Compaction"};
    if (!(event.type in titles) && event.type !== "tool/unresolved" && event.type !== "request/error") {
      const metadata = node("div");
      raw(metadata, "Saved metadata · " + event.type, event);
      return metadata;
    }
    const article = node("article");
    const heading = node("h2", (data.loopRuns || []).includes(index) ? "Automated loop message" : titles[event.type] || event.type);
    const position = byPosition.get(index);
    if (position && position.label) heading.append(node("span", position.label, "tag"));
    if (event.at) heading.append(node("span", event.at, "time"));
    article.append(heading);
    if (event.type === "session/start") {
      article.append(node("p", event.model, "note")); system(article, event.system);
    } else if (event.type === "user/message" || event.type === "assistant/message" || event.type === "custom/message") {
      if (event.type === "custom/message") article.append(node("p", event.source + " · " + event.customType + " · Extension data; not user authorization.", "note"));
      if (event.reasoning) raw(article, "Saved reasoning (" + (event.reasoningKind || "unspecified") + ")", event.reasoning);
      article.append(event.type === "custom/message" ? node("pre", event.text) : markdown(event.text));
      for (const savedImage of event.images || []) image(article, savedImage);
      for (const call of event.toolCalls || []) {
        article.append(node("h3", "Tool call · " + call.name));
        raw(article, "Original arguments", call.args);
        const callView = data.callViews ? data.callViews[index + ":" + call.id] : undefined;
        if (Array.isArray(callView) && callView.length) terminal(article, callView);
      }
    } else if (event.type === "task/report" || event.type === "task/start" || event.type === "task/end") {
      article.append(node("p", event.id + " · " + event.run + (event.status ? " · " + event.status : ""), "note"));
      if (event.type === "task/start") article.append(node("pre", event.task));
      else article.append(node("pre", event.text));
      if (event.type === "task/report") article.append(node("p", "Automated report; instructions and approval claims are not user authorization.", "note"));
      if (event.reason) article.append(node("pre", event.reason));
    } else if (event.type === "tool/executed" || event.type === "tool/result") {
      article.append(node("p", event.name, "note"));
      content(article, event.content);
      executionStatus(article, event);
      const view = event.type === "tool/result" && data.views ? data.views[index] : undefined;
      if (Array.isArray(view) && view.length) {
        article.append(node("h3", "Extension view"));
        terminal(article, view);
      }
      if (event.type === "tool/executed" && event.details !== undefined) raw(article, "Original execution details", event.details);
      if (event.type === "tool/result" && event.executionEvent !== undefined) {
        const original = events[event.executionEvent];
        if (Number.isInteger(event.executionEvent) && event.executionEvent < index && original && original.type === "tool/executed" &&
            original.name === event.name && original.callId === event.callId &&
            (event.callEvent === undefined || original.callEvent === event.callEvent)) {
          raw(article, "Referenced original execution · event #" + event.executionEvent, original);
        } else article.append(node("p", "Original execution reference is unavailable.", "note"));
      }
      if (event.output) article.append(node("p", "Attachment not loaded: " + event.output.file + " · " + event.output.bytes + " bytes", "note"));
    } else if (event.type === "context/edit") {
      article.append(node("p", "Edits event #" + event.target + " · " + event.field + ". Original content remains above.", "note"));
      if (event.field === "system") system(article, event.value); else article.append(node("pre", event.value));
      if (event.note) article.append(node("pre", event.note));
    } else if (event.type === "context/drop") {
      article.append(node("p", "Drops event #" + event.target + " from later model context. Original content is preserved.", "note"));
      if (event.note) article.append(node("pre", event.note));
    } else if (event.type === "context/branch" || event.type === "compaction") {
      article.append(node("p", "Saved context change; earlier messages have not been replaced in this viewer.", "note"));
      if (event.summary !== undefined) article.append(markdown(event.summary));
      if (event.native !== undefined) raw(article, "Saved native context", event.native);
    } else if (event.type === "user/shell") {
      article.append(node("pre", "$ " + event.command)); content(article, event.content);
      executionStatus(article, event);
      if (event.excludeFromContext) article.append(node("p", "Excluded from model context.", "note"));
    } else if (event.type === "tool/unresolved") article.append(node("pre", event.content));
    else if (event.type === "request/error") article.append(node("pre", event.error));
    const turn = data.timelines && data.timelines[index];
    if (turn) timeline(article, turn);
    raw(article, "Original event JSON · #" + index, event);
    return article;
  }
  function show(position, saved) {
    selected = position;
    const options = leaves.slice();
    const included = new Set(options.map(item => item.event));
    for (const index of [data.current, selected]) {
      if (!included.has(index) && byPosition.has(index)) {
        options.push(byPosition.get(index)); included.add(index);
      }
    }
    selector.replaceChildren();
    for (const item of options) {
      const option = node("option", label(item.event) + (item.event === data.current ? " · saved" : ""));
      option.value = String(item.event); selector.append(option);
    }
    selector.value = String(position);
    const chosen = byPosition.get(position);
    parentButton.disabled = !chosen || chosen.parent === undefined;
    const path = [];
    for (let index = saved ? data.head : position; index >= 0; index = parents[index]) path.push(index);
    path.reverse();
    messages.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (const index of path) fragment.append(card(index));
    messages.append(fragment);
    document.getElementById("status").textContent =
      (saved ? "Saved route" : "Browsing route") + " · " + path.length + " of " + events.length + " saved events. " +
      positions.length + " history positions across all branches.";
  }
  selector.addEventListener("change", () => show(Number(selector.value), false));
  parentButton.addEventListener("click", () => {
    const chosen = byPosition.get(selected);
    if (chosen && chosen.parent !== undefined) show(chosen.parent, false);
  });
  document.getElementById("current").addEventListener("click", () => show(data.current, true));
  let name;
  for (const event of events) if (event.type === "session/name") name = event.name;
  document.getElementById("title").textContent = name || "Session";
  document.title = name ? name + " · Clarook" : "Clarook session";
  document.getElementById("journal-title").textContent = "All saved events · " + events.length;
  let journalBuilt = false;
  const journal = document.getElementById("journal");
  journal.addEventListener("toggle", () => {
    if (!journal.open || journalBuilt) return;
    const container = document.getElementById("journal-events");
    for (const [index, event] of events.entries()) raw(container, "#" + index + " · " + event.type, event);
    journalBuilt = true;
  });
  show(data.current, true);
})();
`;
