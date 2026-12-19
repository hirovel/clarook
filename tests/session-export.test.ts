import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { sessionCommands } from "../cli/rpc-session.js";
import {
  defaultSessionHtmlPath,
  exportSessionFile,
  sessionHtml,
  writeSessionHtml,
} from "../cli/session-export.js";
import { type SharePreview, sharePreviewText, shareSessionGist } from "../cli/session-share.js";
import { builtinTheme } from "../cli/theme.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { testDirectory } from "./helpers/setup.js";

const htmlSinks: string[] = [];
// 只模拟查看器使用的DOM合同;禁止HTML注入入口,实际布局交给浏览器验收。
class Element {
  children: Element[] = [];
  listeners = new Map<string, () => void>();
  value = "";
  open = false;
  className = "";
  style: Record<string, string> = {};
  private text = "";
  constructor(readonly tag: string) {}
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }
  html: string | undefined;
  // 只有高亮库的输出可以走这里;用例逐条核对它除了着色标签之外没有任何标记。
  set innerHTML(value: string) {
    this.html = value;
    htmlSinks.push(value);
  }
  append(...children: Element[]) {
    for (const child of children)
      if (child.tag === "fragment") this.children.push(...child.children);
      else this.children.push(child);
  }
  replaceChildren() {
    this.children = [];
    this.text = "";
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, listener);
  }
  dispatch(type: string) {
    this.listeners.get(type)?.();
  }
  expand() {
    this.open = true;
    this.dispatch("toggle");
  }
}

/** 在 Node 里执行导出页的查看脚本;返回按 id 取元素的函数与脚本的全局。 */
function openViewer(html: string) {
  const dataText = html.match(
    /<script id="session-data" type="application\/json">([^<]*)<\/script>/,
  )?.[1];
  expect(dataText).toBeDefined();
  const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
  expect(script).toBeDefined();
  const elements = new Map<string, Element>();
  const get = (id: string): Element => {
    let element = elements.get(id);
    if (!element) {
      element = new Element(id);
      elements.set(id, element);
    }
    return element;
  };
  get("session-data").textContent = dataText ?? "";
  const context = {
    document: {
      getElementById: get,
      createElement: (tag: string) => new Element(tag),
      createTextNode: (value: string) => {
        const text = new Element("text");
        text.textContent = value;
        return text;
      },
      createDocumentFragment: () => new Element("fragment"),
    },
    compromised: false,
  };
  runInNewContext(script ?? "", context, { timeout: 1000 });
  return { get, context, data: JSON.parse(dataText ?? "{}") };
}

it("离线全树保留原坐标、分支和修订事实,安全呈现顺序内容并按执行引用区分结果", () => {
  const attack =
    '</script><img src="https://invalid.test/x" onerror="globalThis.compromised=true">';
  const events: AgentEvent[] = [
    { type: "session/start", at: "", model: "m", system: "ORIGINAL SYSTEM" },
    { type: "user/message", at: "", text: "SHARED" },
    {
      type: "assistant/message",
      at: "",
      text: "BRANCH A",
      toolCalls: [{ id: "reused", name: "tool", args: {} }],
      stopReason: "tool",
    },
    {
      type: "tool/executed",
      at: "",
      callEvent: 2,
      callId: "reused",
      name: "tool",
      content: "OTHER BRANCH EXECUTION",
      durationMs: 1,
      isError: false,
    },
    {
      type: "tool/result",
      at: "",
      callEvent: 2,
      executionEvent: 3,
      callId: "reused",
      name: "tool",
      content: "OTHER BRANCH RESULT",
      isError: false,
    },
    { type: "context/select", at: "", target: 1 },
    {
      type: "assistant/message",
      at: "",
      text: `# BRANCH B\n\n1. Review **code**\n\n| Input | Result |\n|---|---|\n| a | b |\n\n\`\`\`html\n${attack}\n\`\`\`\n\n![external](https://invalid.test/img)\n\n${attack}`,
      toolCalls: [{ id: "reused", name: "tool", args: { input: attack } }],
      stopReason: "tool",
    },
    {
      type: "tool/executed",
      at: "",
      callEvent: 6,
      callId: "reused",
      name: "tool",
      content: "ORIGINAL EXECUTION",
      details: { original: attack },
      durationMs: 2,
      outcome: "unknown",
      isError: false,
    },
    {
      type: "tool/result",
      at: "",
      callEvent: 6,
      executionEvent: 7,
      callId: "reused",
      name: "tool",
      content: [
        { type: "text", text: "FINAL BEFORE" },
        { type: "image", mimeType: "image/png", data: "aGVsbG8=", name: attack },
        { type: "text", text: "FINAL AFTER" },
      ],
      isError: false,
      durationMs: 3,
      outcome: "unknown",
    },
    {
      type: "tool/result",
      at: "",
      callEvent: 6,
      executionEvent: 3,
      callId: "reused",
      name: "tool",
      content: "INVALID CROSS-CALL REFERENCE",
      isError: true,
      outcome: "unknown",
      durationMs: 5,
    },
    { type: "context/edit", at: "", target: 1, field: "text", value: "EDITED SHARED" },
    {
      type: "compaction",
      at: "",
      summary: 'SUMMARY\n\n```ts\nconst label = "a // b"; // note 42\nreturn 7;\n```',
      coversFrom: 1,
      coversUpTo: 9,
    },
    {
      type: "user/shell",
      at: "",
      id: "shell",
      command: "check",
      cwd: "/tmp",
      content: "SHELL OUTPUT",
      excludeFromContext: true,
      isError: false,
      status: "stopped",
      outcome: "unknown",
      durationMs: 7,
    },
    { type: "ext/event", at: "", source: "loop", kind: "fire", payload: { text: "LOOP RUN" } },
    { type: "user/message", at: "", text: "LOOP RUN" },
    { type: "request/error", at: "", error: "REQUEST FAILED" },
    { type: "context/label", at: "", target: 2, label: `A LABEL ${attack}` },
    { type: "session/name", at: "", name: "Old name" },
    { type: "session/name", at: "", name: `Final name ${attack}` },
  ];
  const original = JSON.stringify(events);
  // 扩展视图是终端行:颜色序列成为样式,链接序列与夹带的标签不成为页面结构。
  const html = sessionHtml(events, {
    calls: { "6:reused": ["\x1b[1mCALL VIEW\x1b[0m"] },
    results: {
      8: [
        `\x1b[38;2;200;100;50mVIEW ${attack}\x1b[0m plain \x1b]8;;https://invalid.test/x\x07link`,
      ],
    },
  });
  expect(html).not.toContain(attack);
  expect(html).toContain("connect-src 'none'");
  const { get, context, data } = openViewer(html);
  expect(data.events).toEqual(events);
  expect(get("title").textContent).toBe(`Final name ${attack}`);
  const route = get("messages");
  expect(route.textContent).toContain("SHARED");
  expect(route.textContent).toContain("EDITED SHARED");
  expect(route.textContent).toContain("SUMMARY");
  expect(route.textContent).not.toContain("BRANCH A");
  const rendered = route.children.find((a) => a.children[0]?.textContent === "Assistant")
    ?.children[1];
  expect(rendered?.children.map((child) => child.tag)).toEqual([
    "h3",
    "ol",
    "div",
    "pre",
    "p",
    "p",
  ]);
  expect(rendered?.children[1]?.children[0]?.children.at(-1)?.tag).toBe("strong");
  expect(rendered?.children[2]?.children[0]?.tag).toBe("table");
  // 代码块交给高亮库:攻击串在它的输出里是转义后的文字。
  const attacked = rendered?.children[3]?.children[0]?.html ?? "";
  expect(attacked).toContain("&lt;");
  expect(attacked).not.toContain("<img");
  expect(attacked).not.toContain("</script");
  expect(rendered?.children[4]?.children[0]?.tag).toBe("text");
  const final = route.children.find(
    (article) => article.children[0]?.textContent === "Final model result",
  );
  expect(final).toBeDefined();
  expect(
    final?.children
      .filter((child) => child.tag === "pre" || child.tag === "figure")
      .map((child) => child.tag),
  ).toEqual(["pre", "figure", "pre", "pre"]);
  expect(final?.textContent).toContain("Outcome unknown · 3 ms");
  const view = final?.children.find((child) => child.className === "terminal");
  expect(view?.children.map((child) => [child.textContent, child.style.color])).toEqual([
    [`VIEW ${attack}`, "rgb(200,100,50)"],
    [" plain ", undefined],
    ["link", undefined],
  ]);
  const code = route.children
    .find((article) => article.children[0]?.textContent === "Compaction")
    ?.children.find((child) => child.className === "markdown")?.children[1]?.children[0];
  expect(code?.html).toContain('<span class="hljs-keyword">const</span>');
  expect(code?.html).toContain('<span class="hljs-comment">// note 42</span>');
  // 写入 innerHTML 的内容除了着色标签之外不含任何标记。
  expect(htmlSinks.length).toBeGreaterThan(1);
  for (const sink of htmlSinks)
    expect(sink.replace(/<span class="[\w -]+">|<\/span>/g, "")).not.toContain("<");
  const assistant = route.children.find((a) => a.children[0]?.textContent === "Assistant");
  expect(assistant?.children.find((child) => child.className === "terminal")?.textContent).toBe(
    "CALL VIEW",
  );
  const reference = final?.children.find((child) =>
    child.textContent.startsWith("Referenced original execution"),
  );
  reference?.expand();
  expect(reference?.textContent).toContain("ORIGINAL EXECUTION");
  expect(reference?.textContent).toContain('"original"');
  expect(reference?.textContent).not.toContain("FINAL BEFORE");
  expect(reference?.textContent).not.toContain("OTHER BRANCH EXECUTION");
  const badReference = route.children.find((article) =>
    article.textContent.includes("INVALID CROSS-CALL REFERENCE"),
  );
  expect(badReference?.textContent).toContain("Original execution reference is unavailable.");
  expect(badReference?.textContent).toContain("Outcome unknown · Error · 5 ms");
  const execution = route.children.find(
    (article) => article.children[0]?.textContent === "Original tool execution",
  );
  expect(execution?.textContent).toContain("Outcome unknown · 2 ms");
  const shell = route.children.find((article) => article.children[0]?.textContent === "User shell");
  expect(shell?.textContent).toContain("Outcome unknown · 7 ms · stopped");
  expect(route.textContent).toContain("REQUEST FAILED");
  // 循环到点发的消息不标成用户输入。
  expect(
    route.children.find((article) => article.textContent.includes("LOOP RUN"))?.children[0]
      ?.textContent,
  ).toBe("Automated loop message");
  const select = get("route");
  expect(select.children.map((option) => option.value)).toEqual(["4", "14"]);
  select.value = "4";
  select.dispatch("change");
  expect(route.textContent).toContain("BRANCH A");
  expect(route.textContent).toContain(`A LABEL ${attack}`);
  expect(route.textContent).not.toContain("BRANCH B");
  get("parent").dispatch("click");
  expect(select.value).toBe("2");
  get("parent").dispatch("click");
  expect(select.value).toBe("1");
  expect(select.children.map((option) => option.value)).toEqual(["4", "14", "1"]);
  get("current").dispatch("click");
  expect(route.textContent).toContain("BRANCH B");
  get("journal").expand();
  expect(get("journal-events").children).toHaveLength(events.length);
  expect(get("journal-events").children[5]?.textContent).toContain("context/select");
  expect(context.compromised).toBe(false);
  expect(JSON.stringify(events)).toBe(original);
});

it("每个回合的消息下有一块折叠的时间线:展开才建行,横条按回合总时长缩放,带花费", () => {
  const at = (ms: number) => new Date(Date.parse("2026-12-17T00:00:00.000Z") + ms).toISOString();
  const events: AgentEvent[] = [
    { type: "user/message", at: at(0), text: "go" },
    {
      type: "request",
      at: at(0),
      model: "m",
      messages: 1,
      tools: [],
      estimatedTokens: 1,
      reason: "turn",
    },
    {
      type: "request/usage",
      at: at(1000),
      request: 1,
      model: "m",
      usage: { inputTokens: 1000, outputTokens: 0 },
    },
    {
      type: "assistant/message",
      at: at(1000),
      request: 1,
      text: "done",
      toolCalls: [],
      stopReason: "end",
      latencyMs: 1000,
      firstMs: 250,
    },
  ];
  const { get } = openViewer(
    sessionHtml(events, {}, builtinTheme("eagle", "dark"), () => ({ input: 1, output: 1 })),
  );
  const user = get("messages").children.find((a) => a.children[0]?.textContent.startsWith("User"));
  const details = user?.children.find((child) => child.textContent.startsWith("Turn 1 timeline"));
  expect(details?.textContent).toBe("Turn 1 timeline · 1.0s · model 100% · tools 0% · ≈$0.001");
  details?.expand();
  const row = details?.children[1];
  expect(row?.textContent).toBe("model 11.0s · $0.0010");
  const [wait, output] = row?.children[1]?.children ?? [];
  expect([wait?.className, wait?.style.width, output?.className, output?.style.left]).toEqual([
    "k-wait",
    "25%",
    "k-model",
    "25%",
  ]);
});

it("排他私有写入,目标失败不改源事件或已有文件,默认路径不创建目录", async () => {
  const dir = await mkdtemp(join(tmpdir(), "clarook-html-export-"));
  try {
    const source = join(dir, "source.jsonl");
    const events: AgentEvent[] = [{ type: "user/message", at: "", text: "Saved text" }];
    const original = JSON.stringify(events);
    await writeFile(source, original);
    const output = defaultSessionHtmlPath(source, dir);
    expect(output).toBe(join(dir, "source.html"));
    expect(defaultSessionHtmlPath(undefined, dir)).toBe(join(dir, "clarook-session.html"));
    expect(await writeSessionHtml(events, output)).toBe(output);
    const html = await readFile(output, "utf8");
    expect(html).toContain("Saved text");
    if (process.platform !== "win32") expect((await stat(output)).mode & 0o777).toBe(0o600);
    await expect(writeSessionHtml(events, output)).rejects.toMatchObject({ code: "EEXIST" });
    await expect(writeSessionHtml(events, source)).rejects.toMatchObject({ code: "EEXIST" });
    await expect(writeSessionHtml(events, join(dir, "missing", "out.html"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    // 假 gh 是 /bin/sh 脚本,Windows 不能直接执行;真 gh 在 Windows 是 gh.exe,产品按普通程序启动。
    if (process.platform !== "win32") {
      // 分享:经 gh 传成不公开列出的 gist;未登录时不上传;临时文件不留下。
      const gh = join(dir, "gh");
      const seen = join(dir, "seen.txt");
      await writeFile(
        gh,
        `#!/bin/sh\nif [ "$1" = auth ]; then exit \${GH_AUTH:-0}; fi\necho "$@" > ${seen}\ngrep -c "Saved text" "$4" >> ${seen}\necho "- Creating gist" >&2\necho https://gist.example/abc\n`,
        { mode: 0o755 },
      );
      expect(await shareSessionGist(events, undefined, { gh })).toBe("https://gist.example/abc");
      const [command = "", count] = (await readFile(seen, "utf8")).trim().split("\n");
      expect(command.startsWith("gist create --public=false ")).toBe(true);
      expect(count).toBe("1");
      await expect(stat(command.split(" ").at(-1) ?? "")).rejects.toMatchObject({ code: "ENOENT" });
      // 上传前的确认:看到的是真正要传的文件的大小和内容计数;拒绝时不调用上传,临时文件也不留下。
      await rm(seen);
      const shared: AgentEvent[] = [
        ...events,
        { type: "assistant/message", at: "", text: "Reply", toolCalls: [], stopReason: "end" },
        {
          type: "tool/result",
          at: "",
          callId: "c1",
          name: "read",
          content: [
            { type: "text", text: "file body" },
            { type: "image", mimeType: "image/png", data: "AAAA" },
          ],
          isError: false,
        },
      ];
      let preview: SharePreview | undefined;
      let previewBytes = 0;
      expect(
        await shareSessionGist(shared, undefined, {
          gh,
          confirm: async (shown) => {
            preview = shown;
            previewBytes = (await stat(shown.file)).size;
            return false;
          },
        }),
      ).toBeUndefined();
      expect(preview).toMatchObject({ messages: 2, toolResults: 1, images: 1, branches: 1 });
      expect(preview?.bytes).toBe(previewBytes);
      expect(previewBytes).toBeGreaterThan(0);
      const text = sharePreviewText(preview as SharePreview);
      expect(text).toContain(`clarook-session.html · ${previewBytes} bytes`);
      expect(text).toContain("2 messages · 1 tool result · 1 image · 1 branch");
      expect(text).toContain("tool outputs");
      expect(text).toContain("secret");
      expect(existsSync(seen)).toBe(false);
      expect(existsSync(preview?.file ?? "")).toBe(false);
      process.env.GH_AUTH = "1";
      try {
        await expect(shareSessionGist(events, undefined, { gh })).rejects.toThrow("gh auth login");
      } finally {
        delete process.env.GH_AUTH;
      }
    }
    await expect(
      shareSessionGist(events, undefined, { gh: join(dir, "absent-gh") }),
    ).rejects.toThrow("not installed");
    expect(await readFile(output, "utf8")).toBe(html);
    expect(await readFile(source, "utf8")).toBe(original);
    expect(JSON.stringify(events)).toBe(original);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("命令行与 RPC 导出带扩展工具视图:未受信项目的扩展不执行,渲染器出错的调用保留原始显示,配色取主题", async () => {
  const dir = testDirectory("export-headless-");
  const project = join(dir, "project");
  const marker = join(dir, "project-extension-ran");
  mkdirSync(join(project, ".clarook", "extensions"), { recursive: true });
  // 项目扩展未获许可:导入它就会留下标记文件。
  writeFileSync(
    join(project, ".clarook", "extensions", "project.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\nexport default () => ({});\n`,
  );
  const userExtensions = join(process.env.CLAROOK_HOME ?? "", "extensions");
  mkdirSync(userExtensions, { recursive: true });
  const userExtension = join(userExtensions, "export-views.mjs");
  writeFileSync(
    userExtension,
    `const lines = (text) => ({ render: () => [text], invalidate() {} });
export default () => ({ toolRenderers: {
  probe: (input) => lines(input.phase === "call" ? "CLI CALL " + input.call.args.text : "CLI RESULT " + input.finalResult.content),
  broken: () => { throw new Error("renderer failed"); },
} });
`,
  );
  const events: AgentEvent[] = [
    { type: "session/directory", at: "", cwd: project, environment: "" },
    { type: "user/message", at: "", text: "run" },
    {
      type: "assistant/message",
      at: "",
      text: "",
      toolCalls: [
        { id: "a", name: "probe", args: { text: "one" } },
        { id: "b", name: "broken", args: {} },
      ],
      stopReason: "tool",
    },
    {
      type: "tool/result",
      at: "",
      callEvent: 2,
      callId: "a",
      name: "probe",
      content: "raw-a",
      isError: false,
    },
    {
      type: "tool/result",
      at: "",
      callEvent: 2,
      callId: "b",
      name: "broken",
      content: "raw-b",
      isError: false,
    },
  ];
  try {
    const output = join(dir, "cli.html");
    const { notices } = await exportSessionFile(EventLog.create(events), output);
    expect(notices).toEqual([expect.stringContaining("Project resources skipped:")]);
    expect(existsSync(marker)).toBe(false);
    const cli = openViewer(await readFile(output, "utf8"));
    expect(cli.data.callViews).toEqual({ "2:a": ["CLI CALL one"] });
    expect(cli.data.views).toEqual({ 3: ["CLI RESULT raw-a"] });
    const shown = cli.get("messages").textContent;
    expect(shown).toContain("CLI RESULT raw-a");
    expect(shown).toContain("raw-b");

    // RPC 用会话已装载的渲染器,不重新发现扩展;色板由宿主给。
    const loaded = (await import(userExtension)) as {
      default(): { toolRenderers: Parameters<typeof sessionCommands>[0]["toolRenderers"] };
    };
    const theme = builtinTheme("raven", "light");
    const commands = sessionCommands({
      log: EventLog.create(events),
      sessionFile: join(dir, "session.jsonl"),
      cwd: () => project,
      toolRenderers: () => loaded.default().toolRenderers,
      exportTheme: () => theme,
      childLogs: () => [],
    } as unknown as Parameters<typeof sessionCommands>[0]);
    const exported = await commands.export_html?.({ outputPath: join(dir, "rpc.html") });
    const { path } = exported as { path: string };
    const rpcHtml = await readFile(path, "utf8");
    expect(openViewer(rpcHtml).data.views).toEqual({ 3: ["CLI RESULT raw-a"] });
    // 换主题就换色板:变量值取自主题对象;纸面随正文明暗换成浅底。
    const hex = (rgb: readonly number[]) =>
      `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;
    expect(rpcHtml).toContain(`--accent:${hex(theme.accent)}`);
    expect(rpcHtml).toContain("color-scheme:light");
    const defaultHtml = await readFile(output, "utf8");
    expect(defaultHtml).toContain(`--accent:${hex(builtinTheme("eagle", "dark").accent)}`);
    expect(defaultHtml).not.toContain(`--accent:${hex(theme.accent)}`);
  } finally {
    await rm(userExtension, { force: true });
  }
});
