// 真实扩展装载与TUI连接只覆盖资源归属、组件失败和草稿接线风险。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  type ExtensionContext,
  importExtensionModules,
  loadExtensions,
} from "../cli/extensions.js";
import { createTuiApp, type TuiAppDeps } from "../cli/tui-app.js";
import { Editor, Text } from "../cli/ui/index.js";
import { EventLog } from "../src/log.js";
import type { Message } from "../src/messages.js";
import { tick } from "./helpers/async.js";
import { testImage } from "./helpers/image.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

async function fixture(options: Partial<TuiAppDeps> = {}) {
  const cwd = testDirectory("extension-ui-");
  const file = join(cwd, "review.mjs");
  writeFileSync(
    file,
    `
export const flags = { "review-style": { type: "string", default: "compact" } };
export const state = { starts: 0, releases: 0, ctx: null, ui: null };
export default (ctx) => {
  state.starts++; state.ctx = ctx; state.ui = ctx.ui; state.flag = ctx.getFlag("review-style");
  return { shortcuts: [{key: "alt+y", description: "Review locally", handler() { state.keys = (state.keys ?? 0) + 1; ctx.ui.setStatus("key", "Shortcut reviewed"); }}], commands: [{name: "local-review", description: "Review locally", handler() { ctx.ui.setStatus("review", "Review ready"); }}], dispose() {state.releases++;} };
};`,
  );
  const log = options.log ?? new EventLog();
  const loaded = await loadExtensions(
    await importExtensionModules([file], cwd),
    { cwd, log },
    { extensionOptions: { [file]: { "review-style": "full" } } },
  );
  const { state } = (await import(pathToFileURL(file).href)) as {
    state: {
      starts: number;
      releases: number;
      ctx: ExtensionContext;
      ui: ExtensionContext["ui"];
      flag: string;
      keys?: number;
    };
  };
  const term = new VirtualTerminal(110, 45);
  const app = createTuiApp({
    cwd,
    log,
    terminal: term,
    provider: {
      model: "fake",
      async complete() {
        return { text: "done", toolCalls: [], stopReason: "end" };
      },
    },
    tools: [],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "fake", providerName: "fake", sessionFile: "test.jsonl" },
    onExit() {},
    extensionHost: loaded.host,
    commands: loaded.commands,
    shortcuts: loaded.shortcuts,
    extensionFlags: loaded.extensionFlags,
    ...options,
  });
  return { app, term, loaded, state, log, doc: () => app.lines(110).map(stripAnsi).join("\n") };
}

describe("扩展UI实例与真实TUI接线", () => {
  it("工厂只初始化一次且提前捕获的UI可绑定;关闭结清异步factory并恰一次释放迟到组件", async () => {
    const { app, term, loaded, state, doc } = await fixture();
    let finishFactory:
      | ((component: { render(): string[]; invalidate(): void; dispose(): void }) => void)
      | undefined;
    let released = 0;
    try {
      expect(state.starts).toBe(1);
      expect(state.flag).toBe("full");
      expect(state.ctx.hasUI).toBe(true);
      state.ui.setWidget("review", ["Review widget"]);
      state.ui.setStatus("work", "Review status");
      state.ui.setHeader(() => ({
        render: () => ["Review header"],
        invalidate() {},
        dispose() {
          released++;
        },
      }));
      expect(doc()).toContain("Review widget");
      expect(doc()).toContain("Review status");
      expect(doc()).toContain("Review header");
      await app.command("/local-review");
      expect(doc()).toContain("Review ready");
      term.feed("\x1by");
      await tick();
      expect(state.keys).toBe(1);
      expect(doc()).toContain("Shortcut reviewed");
      const focusedInput = state.ui.input("Shortcut focus guard");
      await tick();
      term.feed("\x1by");
      await tick();
      expect(state.keys).toBe(1);
      term.feed("\x1b");
      await expect(focusedInput).resolves.toBeUndefined();
      const pending = state.ui.custom(
        () =>
          new Promise((resolve) => {
            finishFactory = resolve;
          }),
      );
      await tick();
      app.stop();
      await expect(pending).resolves.toBeUndefined();
      expect(state.ctx.hasUI).toBe(false);
      finishFactory?.({
        render: () => ["LATE UI"],
        invalidate() {},
        dispose() {
          released++;
        },
      });
      await tick();
      expect(released).toBe(2);
      expect(doc()).not.toContain("LATE UI");
      let called = false;
      await expect(
        state.ui.custom(() => {
          called = true;
          return new Text("never");
        }),
      ).resolves.toBeUndefined();
      expect(called).toBe(false);
    } finally {
      app.stop();
      await loaded.dispose();
      await loaded.dispose();
    }
    expect(state.releases).toBe(1);
  });

  it("自定义编辑器保留草稿附件与宿主提交;嵌套UI逐层恢复,失败组件恢复默认编辑器", async () => {
    const requests: Message[][] = [];
    const { app, term, loaded, state, doc } = await fixture({
      readClipboard: async () => ({ image: testImage }),
      provider: {
        model: "fake",
        async complete({ messages }) {
          requests.push(structuredClone(messages));
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
    });
    let editorReleases = 0;
    try {
      app.setDraft("Keep draft");
      term.feed("\x1bv");
      await tick();
      state.ui.setEditorComponent(
        (view) =>
          new (class extends Editor {
            dispose() {
              editorReleases++;
            }
            override render(width: number) {
              return ["Custom editor", ...super.render(width)];
            }
          })(view.tui, view.editorTheme),
      );
      expect(app.draft()).toBe("Keep draft");
      expect(doc()).toContain("Custom editor");
      const keys: string[] = [];
      let outerDone: ((value: string) => void) | undefined;
      const outer = state.ui.custom<string>((_view, done) => {
        outerDone = done;
        return Object.freeze({
          render: () => ["Outer review"],
          invalidate() {},
          wantsKeyRelease: true,
          handleInput: (data: string) => void keys.push(data),
        });
      });
      await tick();
      expect(doc()).toContain("Outer review");
      const inner = state.ui.select("Inner review", ["First", "Second"]);
      const second = state.ui.select("Second review", ["First", "Second"]);
      await tick();
      // Kitty 协议的 Esc:按下关一层,松开不再关下一层。
      term.feed("\x1b[27;1:1u");
      term.feed("\x1b[27;1:3u");
      await expect(second).resolves.toBeUndefined();
      term.feed("\r");
      await expect(inner).resolves.toBe("First");
      expect(doc()).toContain("Outer review");
      // 声明了要松开事件的组件照样收到。
      term.feed("\x1b[97;1:1u");
      term.feed("\x1b[97;1:3u");
      expect(keys).toEqual(["\x1b[97;1:1u", "\x1b[97;1:3u"]);
      outerDone?.("accepted");
      await expect(outer).resolves.toBe("accepted");
      expect(doc()).toContain("Custom editor");
      expect(app.draft()).toBe("Keep draft");
      state.ui.setEditorComponent(() => ({
        getText: () => "Keep draft",
        setText() {},
        handleInput() {},
        invalidate() {},
        render() {
          throw new Error("broken editor render");
        },
        dispose() {
          editorReleases++;
        },
      }));
      app.tui.renderNow(true);
      await tick();
      expect(doc()).toContain("Extension editor error");
      expect(doc()).not.toContain("Custom editor");
      expect(app.draft()).toBe("Keep draft");
      term.feed("\r");
      await tick();
      expect(requests[0]?.find((message) => message.role === "user")).toMatchObject({
        content: "Keep draft",
        images: [testImage],
      });
      expect(editorReleases).toBe(2);
    } finally {
      app.stop();
      await loaded.dispose();
    }
  });

  it("自定义消息renderer恢复原事实,组件后续错误与旧invalidate不改模型内容", async () => {
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "fake", system: "test" });
    log.append({
      type: "custom/message",
      at: "",
      inputId: "custom-1",
      source: "review",
      customType: "review",
      text: "Recorded review",
      display: true,
      details: { count: 2 },
    });
    log.append({
      type: "custom/message",
      at: "",
      inputId: "custom-2",
      source: "review",
      customType: "hidden",
      text: "Hidden from UI",
      display: false,
    });
    let invalidation: (() => void) | undefined;
    let broken = false;
    let released = 0;
    const { app, loaded, doc } = await fixture({
      log,
      messageRenderers: {
        review(message, view) {
          invalidation = view.invalidate;
          const node = view.lastComponent ?? {
            render: () => {
              if (broken) throw new Error("later render failed");
              return [`Review count ${String((message.details as { count: number }).count)}`];
            },
            invalidate() {},
            dispose() {
              released++;
            },
          };
          return node;
        },
      },
    });
    try {
      expect(doc()).toContain("Review count 2");
      expect(doc()).not.toContain("Hidden from UI");
      const before = structuredClone(log.events);
      broken = true;
      invalidation?.();
      expect(doc()).toContain("Recorded review");
      expect(log.events).toEqual(before);
      app.stop();
      invalidation?.();
      expect(released).toBe(1);
    } finally {
      app.stop();
      await loaded.dispose();
    }
  });
});
