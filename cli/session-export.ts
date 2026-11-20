// HTML只读原事件快照;不重建模型上下文,不加载扩展、旁车或运行配置。
import { readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join, resolve } from "node:path";
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";

export function defaultSessionHtmlPath(sourceFile: string | undefined, cwd: string): string {
  if (!sourceFile) return resolve(cwd, "clarook-session.html");
  const file = resolve(cwd, sourceFile);
  const extension = extname(file);
  return join(dirname(file), `${basename(file, extension)}.html`);
}

export async function writeSessionHtml(
  events: readonly AgentEvent[],
  outputFile: string,
): Promise<string> {
  const html = sessionHtml(events);
  await writeFile(outputFile, html, { encoding: "utf8", flag: "wx", mode: 0o600 });
  return outputFile;
}

export function sessionHtml(events: readonly AgentEvent[]): string {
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
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>Clarook session</title><style>${viewerStyle}</style></head>
<body><main><header><p class="eyebrow">CLAROOK · OFFLINE SESSION</p><h1 id="title">Session</h1>
<p class="note">Original messages and saved context changes across every branch. This viewing copy is not a restorable session backup.</p>
<div class="navigation"><label for="route">Browse route</label><select id="route"></select><button id="parent" type="button">Parent</button><button id="current" type="button">Saved route</button></div>
<p id="status" class="note" aria-live="polite"></p></header><div id="messages"></div>
<details id="journal"><summary id="journal-title">All saved events</summary><div id="journal-events"></div></details>
<footer>Browsing changes this page only. No network, tools, external attachments, or model requests.</footer></main>
<script id="session-data" type="application/json">${data}</script><script>/*${markedLicense}*/\n${markedScript}\n${viewerScript}</script></body></html>`;
}

const viewerStyle = `
:root{color-scheme:light;--ink:#342e29;--muted:#786e64;--line:#ded5c8;--paper:#fbf8f2;--accent:#906742}
*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.6 system-ui,sans-serif}
main{max-width:960px;margin:auto;padding:40px 28px}header{margin-bottom:32px}h1{font-size:30px;line-height:1.25;margin:8px 0 16px;overflow-wrap:anywhere}
.eyebrow{font-size:11px;letter-spacing:.15em;color:var(--accent)}.note,footer{font-size:13px;color:var(--muted)}
.navigation{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:24px}label{font-size:13px}select{flex:1;min-width:0;max-width:100%}
select,button{font:inherit;font-size:13px;background:#fffdf8;border:1px solid var(--line);border-radius:5px;padding:8px 10px;color:var(--ink)}button{cursor:pointer}button:disabled{opacity:.4;cursor:default}
article{padding:24px 0;border-top:1px solid var(--line);min-width:0}h2{font-size:14px;margin:0 0 12px;font-weight:650}h3{font-size:13px;margin:18px 0 8px;color:var(--muted)}
.tag{font-size:11px;font-weight:400;background:#ede5d8;border-radius:4px;padding:3px 7px;margin-left:8px;overflow-wrap:anywhere}.time{font-size:11px;color:var(--muted);margin-left:10px;font-weight:400}
pre{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;font:14px/1.65 ui-monospace,SFMono-Regular,Consolas,monospace;margin:10px 0}
.markdown{overflow-wrap:anywhere}.markdown p{margin:.55em 0}.markdown h3,.markdown h4,.markdown h5,.markdown h6{font-weight:650;line-height:1.35;color:var(--ink);margin:1em 0 .35em}.markdown h3{font-size:1.35em}.markdown h4{font-size:1.15em}
.markdown blockquote{border-left:3px solid var(--line);margin:1em 0;padding-left:1em}.markdown pre{background:#f1ece3;padding:12px;white-space:pre;overflow:auto;border-radius:4px}.markdown :not(pre)>code{background:#f1ece3;padding:.1em .3em;border-radius:3px}.markdown .table-scroll{overflow:auto}.markdown table{border-collapse:collapse}.markdown td,.markdown th{padding:.3em .65em;border:1px solid var(--line);text-align:start}
figure{margin:16px 0}img{max-width:100%;height:auto;border:1px solid var(--line);border-radius:4px}figcaption{font-size:12px;color:var(--muted);overflow-wrap:anywhere}
details{margin-top:14px}summary{cursor:pointer;font-size:12px;color:var(--muted);overflow-wrap:anywhere}details pre{font-size:12px}#journal{border-top:1px solid var(--line);padding-top:20px}footer{margin-top:40px}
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
          const pre = node("pre"); pre.append(node("code", t.text)); parent.append(pre); break;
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
    const heading = node("h2", titles[event.type] || event.type);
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
