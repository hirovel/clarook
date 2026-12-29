// 命令面板:Ctrl+P 打开,模糊过滤,Enter 跑命令或填输入框,模型条目切模型,Esc 关。

import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelSettings } from "../cli/model-settings.js";
import { SessionSelector } from "../cli/session-selector.js";
import type { SessionSummary } from "../cli/sessions.js";
import { createTuiApp } from "../cli/tui-app.js";
import { Palette, type PaletteItem } from "../cli/tui-palette.js";
import { visibleWidth } from "../cli/ui/index.js";
import { EventLog } from "../src/log.js";
import type { Provider } from "../src/provider.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

const plain = (lines: string[]) => lines.map(stripAnsi).join("\n");

describe("Palette 组件", () => {
  it("会话搜索逐词跨字段AND,短语保词序,长正文不散字符匹配,相关性不覆盖时间排序", () => {
    const make = (
      file: string,
      displayName: string,
      conversationText: string,
      day: number,
    ): SessionSummary => ({
      file: `/sessions/${file}.jsonl`,
      name: `${file}.jsonl`,
      displayName,
      conversationText,
      messageTexts: [conversationText],
      bytes: 0,
      startedAt: `2026-01-0${5 - day}T00:00:00Z`,
      modifiedAt: `2026-01-0${day}T00:00:00Z`,
      cwd: "/projects/work",
      model: "provider/model",
      events: 1,
      userMessages: 1,
      requests: 0,
      sidecars: [],
      fork: false,
    });
    const selected: string[] = [];
    const close = vi.fn();
    const selector = new SessionSelector(
      [
        make("older", "Cache investigation", "node cve and finished migration", 1),
        {
          ...make("body", "Fuzzy", "cache near the start; node cve deep conclusion", 3),
          messageTexts: ["Cache near the start;", "Node cve\nDeep conclusion"],
          sessionId: "b39c45ca-e38f-4ac9-abea-101ac2897c7b",
        },
        make("scattered", "c a c h e", "unrelated text", 4),
        make("noise", "Elsewhere", "c a c h e and n o d e c v e", 2),
      ],
      "/projects/work",
      (file, chooseSetup) => selected.push(chooseSetup ? `setup ${file}` : file),
      close,
      () => {},
      () => 30,
    );
    let query = "";
    const search = (value: string) => {
      for (const _character of query) selector.handleInput("\x7f");
      selector.handleInput(value);
      query = value;
      return selector.matches().map((item) => item.label);
    };
    expect(search("cache")).toEqual(["c a c h e", "Fuzzy", "Cache investigation"]);
    selector.handleInput("\x0f"); // Created: 创建顺序与活动顺序相反。
    expect(selector.matches().map((item) => item.label)).toEqual([
      "Cache investigation",
      "Fuzzy",
      "c a c h e",
    ]);
    selector.handleInput("\x0f"); // Relevance: 名称连续、正文连续、名称模糊。
    expect(selector.matches().map((item) => item.label)).toEqual([
      "Cache investigation",
      "Fuzzy",
      "c a c h e",
    ]);
    expect(search("Fuzzy conclusion")).toEqual(["Fuzzy"]);
    expect(search("conclusion Fuzzy")).toEqual(["Fuzzy"]);
    expect(search("Fuzzy absent")).toEqual([]);
    selector.handleInput("\r");
    expect(close).not.toHaveBeenCalled();
    expect(search("zzycache")).toEqual([]);
    expect(search('"Fuzzy cache"')).toEqual([]);
    expect(search('"NODE   CVE"')).toEqual(["Fuzzy", "Cache investigation"]);
    expect(search('"cve node"')).toEqual([]);
    expect(search('"node cve')).toEqual([]);
    expect(search("ncv")).toEqual([]);
    expect(search("odr")).toEqual([]); // 文件older不能仅靠分散字母匹配。
    expect(search("provider/model")).toHaveLength(4);
    expect(search("re:\\bcache\\b")).toEqual(["Cache investigation", "Fuzzy"]);
    expect(search("re:^node cve\\ndeep conclusion$")).toEqual(["Fuzzy"]);
    expect(search("re:start;\\s+node")).toEqual([]);
    expect(search("re:101ac2897c7b$")).toEqual(["Fuzzy"]);
    expect(search("101ac2897c7b")).toEqual(["Fuzzy"]);
    expect(search("re:")).toEqual([]);
    expect(search("re:(")).toEqual([]);
    selector.handleInput("\r");
    expect(close).not.toHaveBeenCalled();
    expect(search("cache")).toHaveLength(3);
    selector.handleInput("\r");
    expect(selected).toEqual(["/sessions/older.jsonl"]);
    expect(close).toHaveBeenCalledOnce();
    // 别的设置来源走动作键:同一行、同一条路,只多带一个标记;没有匹配时不动。
    expect(plain(selector.render(110))).toContain("Alt+S setup");
    selector.handleInput("\x1bs");
    expect(selected.at(-1)).toBe("setup /sessions/older.jsonl");
    search("zzycache");
    selector.handleInput("\x1bs");
    expect(selected).toHaveLength(2);
  });

  it("跨文件排序按后代的最近活动排列，父文件移走后仍可选择原副本", () => {
    const file = (name: string) => `sessions/${name}.jsonl`;
    const row = (name: string, day: number, parent?: string): SessionSummary => ({
      name,
      file: file(name),
      displayName: name,
      startedAt: "2026-11-01",
      modifiedAt: `2026-11-0${day}`,
      ...(parent && { parentSession: resolve(file(parent)) }),
      bytes: 0,
      events: 0,
      requests: 0,
      userMessages: 0,
      sidecars: [],
      fork: Boolean(parent),
    });
    // 没有显示名:标题是第一条用户消息,不同的最后一条进说明;有名字的仍写名字。两条都搜得到。
    const titled = new SessionSelector(
      [
        { ...row("asked", 1), displayName: "", firstUser: "fix the parser", lastUser: "thanks" },
        { ...row("named", 2), firstUser: "add a flag", lastUser: "add a flag" },
      ].map(({ displayName, ...rest }) => ({ ...rest, ...(displayName && { displayName }) })),
      ".",
      () => {},
      () => {},
      () => {},
      () => 32,
    );
    expect(titled.matches().map(({ label }) => label)).toEqual(["named", "fix the parser"]);
    expect(titled.matches()[1]?.note).toContain("Last message: thanks");
    expect(titled.matches()[0]?.note?.match(/add a flag/g)).toHaveLength(1);
    for (const text of ["parser", "thanks"]) {
      titled.handleInput(text);
      expect(titled.matches()).toHaveLength(1);
      titled.handleInput("\x15");
    }
    const sessions = [
      row("root", 1),
      row("other", 7),
      row("child", 2, "root"),
      row("sibling", 5, "root"),
      row("grandchild", 8, "child"),
      row("orphan", 4, "moved"),
    ];
    const select = vi.fn();
    const selector = new SessionSelector(
      sessions,
      ".",
      select,
      () => {},
      () => {},
      () => 32,
    );
    for (let i = 0; i < 3; i++) selector.handleInput("\x0f");
    expect(selector.matches().map(({ label }) => label)).toEqual([
      "root",
      "↳ child",
      "  ↳ grandchild",
      "↳ sibling",
      "other",
      "orphan",
    ]);
    selector.handleInput("orphan");
    expect(plain(selector.render(110))).toContain("Parent (not in list)");
    selector.handleInput("\r");
    expect(select).toHaveBeenCalledWith(file("orphan"));
  });

  it("模糊过滤、光标环绕、Enter 跑选中项并关闭、Esc 只关闭", () => {
    const ran: string[] = [];
    let closed = 0;
    const items: PaletteItem[] = [
      { kind: "command", label: "/model", note: "switch", run: () => ran.push("model") },
      { kind: "command", label: "/memory", note: "memory", run: () => ran.push("memory") },
      { kind: "model", label: "deepseek/deepseek-v4-pro", run: () => ran.push("ds") },
    ];
    const p = new Palette(items, () => closed++);
    let out = plain(p.render());
    expect(out).toContain("Command palette");
    expect(out).toContain("› /model");
    expect(out).toContain("cmd");
    p.handleInput("d");
    p.handleInput("s");
    out = plain(p.render());
    expect(out).toContain("Filter  ds");
    expect(out).toContain("deepseek/deepseek-v4-pro");
    expect(out).not.toContain("/memory");
    p.handleInput("\x7f");
    p.handleInput("\x7f");
    p.handleInput("\x1b[200~ds\x1b[201~");
    expect(plain(p.render())).toContain("Filter  ds");
    p.handleInput("\x7f");
    p.handleInput("\x7f");
    p.handleInput("🙂");
    p.handleInput("\x1b[127u");
    expect(plain(p.render())).not.toContain("no match");
    p.handleInput("\x1bOA"); // 应用光标模式的方向键也要从第 0 项上翻到末项。
    expect(plain(p.render())).toContain("› deepseek/deepseek-v4-pro");
    p.handleInput("\r");
    expect(ran).toEqual(["ds"]);
    expect(closed).toBe(1);
    p.handleInput("\x1b");
    expect(closed).toBe(2);
    p.handleInput("z");
    p.handleInput("z");
    expect(plain(p.render())).toContain("no match");
    // Ctrl+U 与输入框一样清掉整段搜索文字。
    p.handleInput("\x15");
    expect(plain(p.render())).toContain("› /model");
    let chosen = -1;
    let height = 18;
    const many = new Palette(
      Array.from({ length: 35 }, (_, index) => ({
        kind: "skill" as const,
        label: `/skill-${index + 1}-中文`,
        note: `${"Long description 中文. ".repeat(45)}END-${index + 1}`,
        run: () => {
          chosen = index;
        },
      })),
      () => {},
      () => {},
      () => height,
    );
    for (let i = 0; i < 30; i++) many.handleInput("\x1bOB");
    const screen = many.render(40);
    expect(plain(screen)).toContain("31/35");
    expect(screen.length).toBeLessThanOrEqual(16);
    expect(screen.every((line) => visibleWidth(line) <= 40)).toBe(true);
    expect(plain(screen)).toContain("Esc back");
    for (let i = 0; i < 60; i++) {
      many.handleInput("\x1b[6~");
      many.render(40);
    }
    expect(plain(many.render(40))).toContain("END-31");
    height = 10;
    const resized = many.render(24);
    expect(resized.length).toBeLessThanOrEqual(8);
    expect(resized.every((line) => visibleWidth(line) <= 24)).toBe(true);
    expect(plain(resized)).toContain("Esc back");
    many.handleInput("\r");
    expect(chosen).toBe(30);
    // 完整文件名优先于较短字段的零散模糊命中,不能恢复错误会话。
    const paths = new Palette(
      [
        { kind: "session", label: "a b", run: () => ran.push("scattered") },
        { kind: "session", label: "Long prefix ab", run: () => ran.push("exact") },
      ],
      () => {},
    );
    paths.handleInput("ab");
    paths.handleInput("\r");
    expect(ran.at(-1)).toBe("exact");
  });
});

describe("Ctrl+P", () => {
  it("打开面板;选模型切换;要参数的命令填进输入框;不要参数的直接跑", async () => {
    const term = new VirtualTerminal(110, 30);
    const real: Provider = {
      model: "big-model",
      async complete() {
        return { text: "ok", toolCalls: [], stopReason: "end" };
      },
    };
    const switched: string[] = [];
    const settings: ModelSettings = {
      listModels: () => ["fake/fake-model"],
      catalogueModels: () => ["other/big-model"],
      switchModel: (name) => {
        switched.push(name);
        return { provider: real, model: "big-model", providerName: "other", contextWindow: 1000 };
      },
      setKey: () => {},
      setDefault: () => {},
      providers: () => [{ name: "other", protocol: "openai", models: ["big-model"] }],
      verifyKey: async () => [],
    };
    const app = createTuiApp({
      terminal: term,
      log: new EventLog(),
      provider: real,
      tools: [],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
      info: { model: "fake-model", providerName: "fake", sessionFile: "s" },
      systemPrompt: "sys",
      settings,
      skills: [],
      onExit: () => {},
    });
    // 主输入框里 Ctrl+K 归编辑器删到行尾,不打开面板。
    term.feed("keep remove");
    term.feed("\x01");
    for (let i = 0; i < 5; i++) term.feed("\x1b[C");
    term.feed("\x0b");
    expect(app.draft()).toBe("keep ");
    expect(app.dialogLines()).toEqual([]);
    app.setDraft("");
    term.feed("\x10"); // Ctrl+P
    let out = plain(app.dialogLines());
    expect(out).toContain("Command palette");
    expect(out).toContain("/inspect");
    for (const ch of "other") app.dialogInput(ch);
    out = plain(app.dialogLines());
    expect(out).toContain("other/big-model");
    expect(out).toContain("login other");
    expect(out).toContain("key missing");
    for (const ch of " big") app.dialogInput(ch);
    expect(plain(app.dialogLines())).not.toContain("login other");
    app.dialogInput("\r");
    expect(switched).toEqual(["other/big-model"]);
    expect(app.dialogLines()).toEqual([]);

    term.feed("\x10");
    for (const ch of "/edit") app.dialogInput(ch);
    app.dialogInput("\r");
    // 有次级选项的命令直接弹它的选单
    expect(plain(app.dialogLines())).toContain("retry");
    app.dialogInput("\x1b");
    term.feed("\x10");
    for (const ch of "/help") app.dialogInput(ch);
    app.dialogInput("\r");
    expect(plain(app.dialogLines())).toContain("/inspect");
    app.dialogInput("\x1b");
    term.feed("\x10");
    expect(app.dialogLines().length).toBeGreaterThan(0);
    term.feed("\x10"); // 再按一次关闭
    expect(app.dialogLines()).toEqual([]);
    const compact = () => {
      term.feed("\x10");
      app.dialogInput("/compact");
      app.dialogInput("\r");
    };
    app.setDraft("unfinished request");
    compact();
    expect(plain(app.dialogLines())).toContain("Replace the current draft");
    app.dialogInput("\r"); // 默认保留。
    await Promise.resolve();
    expect(app.draft()).toBe("unfinished request");
    compact();
    term.feed("\x10"); // 从别处关闭也要取消,不能留下迟到替换。
    await Promise.resolve();
    expect(app.draft()).toBe("unfinished request");
    compact();
    app.dialogInput("\x1b[B");
    app.dialogInput("\r");
    await vi.waitFor(() => expect(app.draft()).toBe("/compact "));
    app.setDraft("");
    compact();
    expect(app.dialogLines()).toEqual([]);
    expect(app.draft()).toBe("/compact ");
    app.stop();
  });
});
