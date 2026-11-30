// 界面:按键、提交与每条命令。/model、检视器入口、/set effort、/model list、--approve ask、
// 附件与排队、命令的用法与错误分支、槽命令、审批理由输入、编辑器驱动的工具描述编辑。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClipboardInput } from "../cli/clipboard-input.js";
import {
  type ExtensionCommand,
  importExtensionModules,
  loadExtensions,
} from "../cli/extensions.js";
import { applyKeybindings, resolveKeybindings } from "../cli/keybindings.js";
import { LlamaClient } from "../cli/llama/client.js";
import type { ModelSettings } from "../cli/model-settings.js";
import { projectTrustKey } from "../cli/project-trust.js";
import { discoverSkills } from "../cli/prompt.js";
import { SessionInputs } from "../cli/session-inputs.js";
import { copySession } from "../cli/sessions.js";
import { appendMemory } from "../cli/tools/memory.js";
import { createTuiApp, type TuiApp, type TuiAppDeps } from "../cli/tui-app.js";
import type { SessionTarget } from "../cli/tui-context.js";
import { ApprovalPrompt } from "../cli/tui-slots.js";
import { DEFAULT_APPROVAL } from "../src/approval.js";
import { llmSummarize } from "../src/compaction.js";
import { DEFAULT_CONFIG_PATH } from "../src/config.js";
import { EventLog } from "../src/log.js";
import type { Message } from "../src/messages.js";
import { deriveMessages } from "../src/messages.js";
import type { AssistantTurn, Provider } from "../src/provider.js";
import { openaiCompat } from "../src/providers/openai-chat.js";
import { Recording } from "../src/recording.js";
import type { InputResult } from "../src/session-work.js";
import { contentText, textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { testImage } from "./helpers/image.js";
import { expectedSessionIdentity } from "./helpers/session-copy.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

function scripted(turns: AssistantTurn[]): Provider {
  let i = 0;
  return {
    model: "fake-model",
    async complete({ messages: _m }, _t, opts) {
      const t = turns[i++];
      if (!t) throw new Error("脚本越界");
      if (t.text) opts?.onStream?.({ type: "text/delta", delta: t.text }); // 模拟流式:整段作为一次增量
      return t;
    },
  };
}

const echo = defineTool({
  name: "echo",
  description: "回显",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});

function boot(
  provider: Provider,
  settings?: ModelSettings,
): { app: TuiApp; term: VirtualTerminal; log: EventLog } {
  const term = new VirtualTerminal(100, 40);
  const log = new EventLog();
  const app = createTuiApp({
    terminal: term,
    log,
    provider,
    tools: [echo],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 32000 },
    reserveTokens: 32000,
    info: { model: "fake-model", providerName: "fake", sessionFile: "sessions/t.jsonl" },
    ...(settings && { settings }),
    systemPrompt: "sys",
    onExit: () => {},
  });
  return { app, term, log };
}

const text = (app: TuiApp) => app.lines(100).map(stripAnsi).join("\n");

const plain = (s: string) => stripAnsi(s);
const doc = (app: TuiApp) => app.lines(120).map(plain).join("\n");
const tick = () => new Promise((r) => setTimeout(r, 5));

function scriptedB(turns: AssistantTurn[], extra: Partial<Provider> = {}): Provider {
  let i = 0;
  return {
    model: "m",
    async complete({ messages: _m }, _t, opts) {
      const t = turns[i++] ?? { text: "done", toolCalls: [], stopReason: "end" };
      if (t.reasoning)
        opts?.onStream?.({ type: "reasoning/delta", delta: t.reasoning.slice(0, 2) });
      return t;
    },
    ...extra,
  };
}

const echoB = defineTool({
  name: "echo",
  description: "Echo.",
  parameters: Type.Object({ text: Type.String() }),
  async execute(a) {
    return textResult(a.text);
  },
});

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function bootB(provider: Provider, over: Partial<TuiAppDeps> = {}, log = new EventLog()) {
  const term =
    over.terminal instanceof VirtualTerminal ? over.terminal : new VirtualTerminal(120, 40);
  const exits: number[] = [];
  const app = createTuiApp({
    terminal: term,
    log,
    provider,
    tools: [echoB],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    reserveTokens: 1000,
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "s",
    onExit: () => exits.push(1),
    ...over,
  });
  return { app, term, log, exits };
}

describe("命令:帮助、设置、检视器入口、强度、模型、审批", () => {
  it("Ctrl+G 外编后保留图片，失败保留草稿，终端恢复输入", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-draft-edit-"));
    const program = join(tmp, "edit draft.mjs");
    const record = join(tmp, "observed.json");
    writeFileSync(
      program,
      String.raw`
      import { readFileSync, writeFileSync } from "node:fs";
      const file = process.argv.at(-1);
      const text = readFileSync(file, "utf8");
      writeFileSync("observed.json", JSON.stringify({file,text}));
      if (text === "Keep this") process.exit(3);
      writeFileSync(file, "\uFEFFFirst\nSecond\n");
    `,
    );
    const { app, term, log } = bootB(scripted([]), {
      cwd: tmp,
      readClipboard: async () => ({ image: testImage }),
      externalEditor: `"${process.execPath}" "${program}"`,
    });
    try {
      term.feed("\x16");
      await vi.waitFor(() => expect(doc(app)).toContain("1 image(s) attached"));
      const initial = log.events;
      app.setDraft("Original\nDraft");
      term.feed("\x07");
      await vi.waitFor(() => expect(app.draft()).toBe("First\nSecond"));
      const observed = JSON.parse(readFileSync(record, "utf8"));
      expect(observed.text).toBe("Original\nDraft");
      expect(existsSync(observed.file)).toBe(false);
      expect(doc(app)).toContain("1 image(s) attached");
      app.setDraft("Keep this");
      term.feed("\x07");
      await vi.waitFor(() => expect(doc(app)).toContain("code 3"));
      term.feed("!");
      expect(app.draft()).toBe("Keep this!");
      expect(log.events).toBe(initial);
    } finally {
      app.stop();
    }
  });

  it("真实扩展参数补全由Tab只改草稿,失败与迟到结果不覆盖当前输入", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-command-completion-"));
    const extension = join(tmp, "completion.mjs");
    writeFileSync(
      extension,
      `export const state = { prefixes: [], handlers: 0, release: undefined, rejectSlow: undefined };
export default () => ({ commands: [{
  name: "deploy", description: "Deploy locally",
  getArgumentCompletions(prefix) {
    state.prefixes.push(prefix);
    if (prefix === "sync-error") throw new Error("Completion failed");
    if (prefix === "reject-error") return Promise.reject(new Error("Completion rejected"));
    if (prefix === "invalid") return [{ value: "bad", label: null }];
    if (prefix === "slow") return new Promise((_, reject) => {
      state.rejectSlow = () => reject(new Error("Late completion rejected"));
    });
    if (prefix.startsWith("late")) return new Promise(resolve => {
      state.release = () => resolve([{ value: "LATE_RESULT", label: "LATE_RESULT" }]);
    });
    return Object.freeze([{ value: "region staging", label: "Staging", description: "Deploy target" }]);
  },
  handler() { state.handlers++; }
}] });`,
    );
    const { state } = (await import(pathToFileURL(extension).href)) as {
      state: {
        prefixes: string[];
        handlers: number;
        release: (() => void) | undefined;
        rejectSlow: (() => void) | undefined;
      };
    };
    const log = new EventLog();
    const loaded = await loadExtensions(await importExtensionModules([extension], tmp), {
      cwd: tmp,
      log,
    });
    const complete = vi.fn();
    const { app, term } = bootB(scriptedB([], { complete }), { commands: loaded.commands }, log);
    try {
      const before = [...log.events];
      app.setDraft("/deploy region st");
      term.feed("\t");
      await vi.waitFor(() => expect(app.draft()).toBe("/deploy region staging"));
      expect(state.prefixes).toEqual(["region st"]);

      for (const prefix of ["sync-error", "reject-error", "invalid"]) {
        app.setDraft(`/deploy ${prefix}`);
        term.feed("\t");
        await vi.waitFor(() => expect(state.prefixes).toContain(prefix));
        await tick();
        expect(app.draft()).toBe(`/deploy ${prefix}`);
      }

      app.setDraft("/deploy slow");
      term.feed("\t");
      await vi.waitFor(() => expect(state.rejectSlow).toBeDefined());
      app.setDraft("/deploy fast");
      term.feed("\t");
      await vi.waitFor(() => expect(app.draft()).toBe("/deploy region staging"));
      expect(state.prefixes).toContain("fast");
      state.rejectSlow?.();
      await tick();
      expect(app.draft()).toBe("/deploy region staging");

      app.setDraft("/deploy late");
      term.feed("\t");
      await vi.waitFor(() => expect(state.release).toBeDefined());
      app.setDraft("New user draft");
      state.release?.();
      await tick();
      expect(app.draft()).toBe("New user draft");
      expect(doc(app)).not.toContain("LATE_RESULT");

      app.setDraft("/deploy late-stop");
      term.feed("\t");
      await vi.waitFor(() => expect(state.prefixes).toContain("late-stop"));
      app.stop();
      state.release?.();
      await tick();
      expect(app.draft()).toBe("/deploy late-stop");
      expect(doc(app)).not.toContain("LATE_RESULT");
      expect(state.handlers).toBe(0);
      expect(complete).not.toHaveBeenCalled();
      expect(log.events).toEqual(before);
    } finally {
      state.rejectSlow?.();
      state.release?.();
      app.stop();
      await loaded.dispose();
    }
  });

  it("扩展命令用真实按键串起选择、默认No、空串输入与通知,不发请求或写会话", async () => {
    const complete = vi.fn(async () => ({
      text: "unused",
      toolCalls: [],
      stopReason: "end" as const,
    }));
    const results: unknown[][] = [];
    let finishedUI: Parameters<ExtensionCommand["handler"]>[1]["ui"] | undefined;
    const { app, log } = bootB(scriptedB([], { complete }), {
      commands: [
        {
          name: "dialog-flow",
          description: "Extension dialog flow",
          async handler(args, ctx) {
            const picked = await ctx.ui.select("Choose a target", ["First", "Second"]);
            const accepted = await ctx.ui.confirm("Keep target?", "Choose whether to continue.");
            const value = await ctx.ui.input("Optional label", "Leave empty to keep the default.");
            ctx.ui.notify("Extension finished locally", "warning");
            finishedUI = ctx.ui;
            results.push([args, picked, accepted, value]);
          },
        },
      ],
    });
    try {
      const before = [...log.events];
      const args = "@missing.txt  keep  spaces\n!printf DO_NOT_EXECUTE";
      const invocation = `/dialog-flow ${args}`;
      app.setDraft(invocation);
      await app.command(invocation);
      expect(app.draft()).toBe("");
      app.setDraft("Next user draft");
      expect(plain(app.dialogLines().join("\n"))).toContain("Choose a target");
      app.dialogInput("\x1b[B");
      app.dialogInput("\r");
      await vi.waitFor(() => expect(plain(app.dialogLines().join("\n"))).toContain("Keep target?"));
      app.dialogInput("\r");
      await vi.waitFor(() =>
        expect(plain(app.dialogLines().join("\n"))).toContain("Optional label"),
      );
      app.dialogInput("\r");
      await vi.waitFor(() => expect(results).toEqual([[args, "Second", false, ""]]));
      expect(app.dialogLines()).toEqual([]);
      expect(app.draft()).toBe("Next user draft");
      expect(doc(app)).toContain("Extension finished locally");
      expect(complete).not.toHaveBeenCalled();
      expect(log.events).toEqual(before);
      expect(finishedUI).toBeDefined();
      await expect(finishedUI?.select("After completion", ["Forbidden"])).resolves.toBeUndefined();
      await expect(finishedUI?.input("After completion")).resolves.toBeUndefined();
      await expect(finishedUI?.confirm("After completion", "Forbidden")).resolves.toBe(false);
      finishedUI?.notify("AFTER_COMPLETION_MUST_NOT_APPEAR");
      expect(app.dialogLines()).toEqual([]);
      expect(doc(app)).not.toContain("AFTER_COMPLETION_MUST_NOT_APPEAR");
    } finally {
      app.stop();
    }
  });

  it("扩展命令抛错时显示错误类型、消息与来源", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-command-error-"));
    const extension = join(tmp, "explode.mjs");
    writeFileSync(
      extension,
      `export default () => ({ commands: [{ name: "explode", description: "Throwing extension command", handler() { throw new RangeError("DEPLOY_TARGET_MISSING"); } }] });`,
    );
    const log = new EventLog();
    const loaded = await loadExtensions(await importExtensionModules([extension], tmp), {
      cwd: tmp,
      log,
    });
    const { app } = bootB(scriptedB([]), { commands: loaded.commands }, log);
    try {
      const before = [...log.events];
      await app.command("/explode");
      // 临时目录的路径在 macOS 与 Windows 上更长,整行会折行;去掉空白后再比。
      const shown = doc(app).replace(/\s+/g, "");
      expect(shown).toContain("RangeError:DEPLOY_TARGET_MISSING");
      expect(shown).toContain("/explode(");
      expect(shown).toContain("explode.mjs)");
      expect(log.events).toEqual(before);
    } finally {
      app.stop();
      await loaded.dispose();
    }
  });

  it("扩展UI在Esc、替换、忙时与旧宿主关闭后失活,迟到续体不覆盖新输入框", async () => {
    const results: unknown[][] = [];
    let releaseCommand = () => {};
    let releaseModel: (() => void) | undefined;
    let calls = 0;
    let modelCalls = 0;
    const commands: ExtensionCommand[] = [
      {
        name: "delayed-dialog",
        description: "Delayed extension dialog",
        async handler(args, ctx) {
          calls++;
          if (args === "delayed")
            await new Promise<void>((resolve) => {
              releaseCommand = resolve;
            });
          const first =
            args === "input"
              ? await ctx.ui.input("Extension input")
              : args === "confirm"
                ? await ctx.ui.confirm("Extension confirmation", "Cancel this confirmation")
                : await ctx.ui.select("Extension choice", ["First"]);
          const next = await ctx.ui.input("Late extension input");
          const confirmed = await ctx.ui.confirm("Late confirmation", "Must stay cancelled");
          ctx.ui.notify("CANCELLED_EXTENSION_MUST_NOT_APPEAR");
          results.push([first, next, confirmed]);
        },
      },
    ];
    const { app, log } = bootB(
      scriptedB([], {
        async complete() {
          modelCalls++;
          if (modelCalls === 1)
            await new Promise<void>((resolve) => {
              releaseModel = resolve;
            });
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      }),
      { commands },
    );
    try {
      const before = [...log.events];
      app.setDraft("Keep the draft");
      for (const kind of ["select", "confirm", "input"]) {
        const count = results.length;
        await app.command(`/delayed-dialog ${kind}`);
        app.dialogInput("\x1b");
        await vi.waitFor(() => expect(results).toHaveLength(count + 1));
        expect(results.at(-1)).toEqual([kind === "confirm" ? false : undefined, undefined, false]);
        expect(app.dialogLines()).toEqual([]);
      }

      await app.command("/delayed-dialog");
      const replacement = app.input("Current session input", "Still owned by the user", "");
      await vi.waitFor(() => expect(results).toHaveLength(4));
      expect(plain(app.dialogLines().join("\n"))).toContain("Current session input");
      app.dialogInput("retained input");
      app.dialogInput("\r");
      await expect(replacement).resolves.toBe("retained input");
      expect(app.draft()).toBe("Keep the draft");
      expect(log.events).toEqual(before);

      await app.command("/delayed-dialog");
      app.dialogInput("\r");
      const newOwner = app.input("New owner after selection", "Keep the newer input", "new value");
      await vi.waitFor(() => expect(results).toHaveLength(5));
      expect(results.at(-1)).toEqual([undefined, undefined, false]);
      expect(plain(app.dialogLines().join("\n"))).toContain("New owner after selection");
      app.dialogInput("\r");
      await expect(newOwner).resolves.toBe("new value");
      expect(app.draft()).toBe("Keep the draft");

      const delayed = app.command("/delayed-dialog delayed");
      const model = app.submit("Start the model");
      await vi.waitFor(() => expect(releaseModel).toBeDefined());
      expect(app.agent.running).toBe(true);
      app.setDraft("/delayed-dialog");
      await app.command("/delayed-dialog");
      expect(calls).toBe(6);
      expect(app.draft()).toBe("/delayed-dialog");
      releaseCommand();
      await delayed;
      expect(results).toHaveLength(6);
      expect(app.dialogLines()).toEqual([]);
      releaseModel?.();
      await model;

      const stopped = app.command("/delayed-dialog delayed");
      app.stop();
      releaseCommand();
      await stopped;
      expect(results).toHaveLength(7);
      expect(
        results.every(
          (result) =>
            (result[0] === undefined || result[0] === false) &&
            result[1] === undefined &&
            result[2] === false,
        ),
      ).toBe(true);
      expect(app.dialogLines()).toEqual([]);
      expect(doc(app)).not.toContain("CANCELLED_EXTENSION_MUST_NOT_APPEAR");
      const stoppedEvents = [...log.events];
      const stoppedDraft = app.draft();
      await expect(app.submit("Stopped view must not send this")).rejects.toThrow("inactive");
      await expect(app.command("/session name Stopped view must not rename")).rejects.toThrow(
        "inactive",
      );
      await expect(app.command("/quit")).rejects.toThrow("inactive");
      expect(log.events).toEqual(stoppedEvents);
      expect(app.draft()).toBe(stoppedDraft);
      expect(modelCalls).toBe(1);
      expect(calls).toBe(7);
    } finally {
      releaseModel?.();
      releaseCommand();
      app.stop();
    }
    const readOnly = bootB(scriptedB([]), { commands, readOnlyReason: "Read-only fixture" });
    try {
      const before = [...readOnly.log.events];
      readOnly.app.setDraft("/delayed-dialog");
      await readOnly.app.command("/delayed-dialog");
      expect(calls).toBe(7);
      expect(readOnly.app.draft()).toBe("/delayed-dialog");
      expect(readOnly.app.dialogLines()).toEqual([]);
      expect(doc(readOnly.app)).toContain("Read-only fixture");
      expect(readOnly.log.events).toEqual(before);
    } finally {
      readOnly.app.stop();
    }
  });

  it("用户终端入口:真实命令无 API,范围进入实际请求,忙时保留输入,取消与恢复不重跑", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-user-shell-"));
    mkdirSync(join(tmp, "child"));
    const file = join(tmp, "shell.jsonl");
    const log = new EventLog(file);
    const sent: string[] = [];
    let release: (() => void) | undefined;
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      sent.push(String(init?.body));
      if (sent.length === 1)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return new Response(
        'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200 },
      );
    });
    const provider = openaiCompat({
      model: "m",
      baseUrl: "http://fixture",
      apiKey: "fixture-auth",
    });
    const { app, term } = bootB(
      provider,
      { cwd: tmp, readClipboard: async () => ({ image: testImage }) },
      log,
    );
    try {
      app.setDraft("!");
      await app.submit("!");
      expect(app.draft()).toBe("!");
      expect(log.events.some((e) => e.type === "user/shell")).toBe(false);
      app.setDraft("!!printf 'LOCAL_ONLY'");
      expect(doc(app)).toContain("[Exclude context]");
      term.feed("\x1b[Z");
      expect(app.draft()).toBe("!printf 'LOCAL_ONLY'");
      term.feed("\x1b[Z");
      expect(app.draft()).toBe("!!printf 'LOCAL_ONLY'");
      term.resize(36, 12);
      await vi.waitFor(async () => {
        const screen = (await term.screen()).join("\n");
        expect(screen).toContain("[Exclude context]");
        expect(screen).toContain("Enter run");
        expect(screen).toContain("Esc chat");
      });
      term.resize(120, 40);
      await app.submit(app.draft());
      expect(sent).toHaveLength(0);
      expect(
        deriveMessages(log.events)
          .map((m) => m.content)
          .join("\n"),
      ).not.toContain("LOCAL_ONLY");
      app.setDraft("");
      term.feed("\x1b[200~！！printf 'WIDE_LOCAL'\x1b[201~");
      expect(doc(app)).toContain("[Exclude context]");
      term.feed("\r");
      await vi.waitFor(() => {
        const result = [...log.events].reverse().find((e) => e.type === "user/shell");
        expect(result).toMatchObject({ excludeFromContext: true });
        expect(result?.content).toContain("WIDE_LOCAL");
      });
      expect(
        deriveMessages(log.events).some((m) => contentText(m.content).includes("WIDE_LOCAL")),
      ).toBe(false);
      await app.command("/shell");
      expect(app.draft()).toBe("!");
      expect(doc(app)).toContain("[Include context]");
      app.setDraft("/shell printf 'SLASH_ENTRY'");
      term.feed("\r");
      await vi.waitFor(() => expect(app.draft()).toBe("!printf 'SLASH_ENTRY'"));
      expect(log.events.filter((e) => e.type === "user/shell")).toHaveLength(2);
      term.feed("\r");
      await vi.waitFor(() =>
        expect(log.events.filter((e) => e.type === "user/shell")).toHaveLength(3),
      );
      expect(deriveMessages(log.events).at(-1)?.content).toContain("SLASH_ENTRY");
      expect(sent).toHaveLength(0);
      await app.submit("!!cd child && pwd");
      await app.submit("!!pwd -W 2>/dev/null || pwd");
      const directory = [...log.events].reverse().find((e) => e.type === "user/shell");
      expect(directory?.content).toContain(tmp.replace(/\\/g, "/"));
      // 控制协议进入原始结果,仅显示处理;@引用不能被附件展开。
      await app.submit(
        "!printf '\\033[32mINCLUDED @missing\\033[0m\\n'; printf 'ERROR' >&2; exit 3",
      );
      const shell = [...log.events].reverse().find((e) => e.type === "user/shell");
      expect(shell).toMatchObject({
        isError: true,
        status: "Exit code: 3",
        excludeFromContext: false,
      });
      expect(shell?.content).toContain("\x1b[32mINCLUDED @missing\x1b[0m");
      expect(doc(app)).toContain("Shell failed");
      expect(sent).toHaveLength(0);
      const target = log.events.length - 1;
      app.inspector.openComposition();
      expect(app.inspector.lines(100).map(stripAnsi).join("\n")).toContain("INCLUDED @missing");
      app.inspector.close();
      await app.command(`/edit ${target} EDITED_SHELL_CONTEXT`);
      expect(deriveMessages(log.events).at(-1)?.content).toBe("EDITED_SHELL_CONTEXT");
      await app.command(`/edit restore ${target}`);
      const projected = deriveMessages(log.events).at(-1)?.content;
      expect(projected).toContain("The user ran a shell command");
      expect(projected).toContain("\x1b[32mINCLUDED @missing\x1b[0m");
      const running = app.submit("continue");
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      app.setDraft("!printf 'MUST_NOT_RUN'");
      await app.submit(app.draft());
      expect(app.draft()).toContain("MUST_NOT_RUN");
      expect(doc(app)).toContain("not queued");
      release?.();
      await running;
      const input = JSON.parse(sent[0] ?? "{}").messages;
      expect(input.some((m: { content: string }) => m.content === projected)).toBe(true);
      expect(sent[0]).not.toContain("LOCAL_ONLY");
      expect(sent[0]).not.toContain("MUST_NOT_RUN");
      // 显式返回聊天后,保留前缀文字;编辑器提交时清空草稿不能让它再次变成命令。
      app.setDraft("!!这是普通文字");
      term.feed("\x1b");
      expect(app.draft()).toBe("!!这是普通文字");
      expect(doc(app)).toContain("Chat text");
      const commands = log.events.filter((e) => e.type === "user/shell").length;
      term.feed("\r");
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      await app.agent.waitForIdle();
      expect(log.events.filter((e) => e.type === "user/shell")).toHaveLength(commands);
      expect(JSON.parse(sent[1] ?? "{}").messages.at(-1)?.content).toBe("!!这是普通文字");
      app.setDraft("!printf 'STREAM_READY'; sleep 2; printf 'LATE_SHELL_OUTPUT'");
      const command = app.submit(app.draft());
      await vi.waitFor(() =>
        expect(
          doc(app)
            .split("\n")
            .some((line) => line.trim() === "STREAM_READY"),
        ).toBe(true),
      );
      expect(app.agent.localRunning).toBe(true);
      app.setDraft("keep this draft");
      await app.submit(app.draft());
      expect(app.draft()).toBe("keep this draft");
      await expect(app.agent.continuePending()).rejects.toThrow("User shell is running");
      term.feed("\x1b");
      await command;
      expect(app.agent.running).toBe(false);
      expect(app.agent.localRunning).toBe(false);
      expect(log.events.at(-1)).toMatchObject({
        type: "user/shell",
        status: "Result unknown",
        outcome: "unknown",
      });
      const completedCount = log.events.length;
      const outputStart = [...log.events]
        .reverse()
        .find((e) => e.type === "ext/event" && e.source === "shell");
      if (outputStart?.type !== "ext/event") throw new Error("Shell recording missing");
      const ref = outputStart.payload.output as { file: string; label: string };
      const received = log.recording?.read(ref);
      expect(received).toContain("STREAM_READY");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(log.events).toHaveLength(completedCount);
      expect(log.recording?.read(ref)).toBe(received);
      expect(received).not.toContain("LATE_SHELL_OUTPUT");
      expect(sent).toHaveLength(2);
      term.feed("\x1bv");
      await vi.waitFor(() => expect(doc(app)).toContain("1 image(s) attached"));
      app.setDraft("!!printf 'WITH_IMAGE'");
      expect(doc(app)).toContain("not sent to shell");
      await app.submit(app.draft());
      expect(app.draft()).toBe("");
      expect(doc(app)).toContain("1 image(s) attached");
      expect(sent).toHaveLength(2);
      await app.command(`/edit drop ${target}`);
      expect(
        deriveMessages(log.events).some((m) =>
          contentText(m.content).includes("INCLUDED @missing"),
        ),
      ).toBe(false);
      const copy = copySession(log.events, { kind: "tree" }, tmp, log.recording);
      const source = new Recording(file);
      const copied = new Recording(copy.file);
      for (const event of log.events) {
        if (event.type === "ext/event" && event.source === "shell" && event.payload.output) {
          const ref = event.payload.output as { file: string; label: string };
          expect(copied.read(ref)).toBe(source.read(ref));
        }
      }
      const restored = EventLog.load(file);
      expect(deriveMessages(restored.events)).toEqual(deriveMessages(log.events));
      const replay = bootB(provider, {}, restored);
      expect(doc(replay.app)).toContain("Excluded from model context");
      expect(doc(replay.app)).toContain("Included in next context");
      expect(doc(replay.app)).toContain("result unknown");
      replay.app.stop();
    } finally {
      release?.();
      app.agent.interrupt();
      await app.agent.waitForIdle();
      app.stop();
      log.recording?.dispose();
      fetch.mockRestore();
    }
  });

  it("/compact 在运行状态显示进度,Esc 通过普通任务入口取消", async () => {
    const instructions = "Keep this structure:\n  first  item\n\n\tsecond item";
    let received = "";
    let vetoCompact = true;
    const switchSession = vi.fn();
    const { app, term, log } = bootB(scriptedB([]), {
      switchSession,
      beforeOperationHandlers: [
        { source: "compact-check", handler: () => ({ action: vetoCompact ? "veto" : "continue" }) },
      ],
      compaction: {
        strategy: async ({ signal, instructions }) => {
          received = instructions ?? "";
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          return null;
        },
        trigger: "manual",
        window: 100000,
        reserveTokens: 1000,
      },
    });
    await app.command(`/compact ${instructions}`);
    expect(received).toBe("");
    expect(app.agent.running).toBe(false);
    expect(
      log.events.some((event) => event.type === "request" || event.type === "compaction"),
    ).toBe(false);
    vetoCompact = false;
    const running = app.command(`/compact ${instructions}`);
    await tick();
    expect(received).toBe(instructions);
    expect(app.agent.running).toBe(true);
    await app.command("/session directory ../other project");
    expect(switchSession).not.toHaveBeenCalled();
    expect(doc(app)).toContain("cannot switch sessions while running; press Esc first");
    expect(doc(app)).toContain("compacting");
    await app.command("/compact again");
    expect(doc(app)).toContain("cannot compact while running; press Esc first");
    expect(app.agent.running).toBe(true);
    term.feed("\x1b");
    await running;
    expect(app.agent.running).toBe(false);
    expect(log.events.some((e) => e.type === "session/interrupt")).toBe(true);
    expect(log.events.some((e) => e.type === "request" || e.type === "compaction")).toBe(false);
    app.stop();
  });

  it("/model:列表、切换与默认落盘;阈值和默认保留量跟随当前组合", async () => {
    const calls: string[] = [];
    const settings: ModelSettings = {
      listModels: () => ["fake/fake-model", "other/big-model"],
      switchModel: (name) => {
        calls.push(`switch:${name}`);
        const model = name.endsWith("small-model") ? "small-model" : "big-model";
        return {
          provider: {
            model,
            async complete() {
              return { text: "Short summary.", toolCalls: [], stopReason: "end" };
            },
          },
          model,
          providerName: "other",
          contextWindow: model === "small-model" ? 8000 : 200000,
        };
      },
      setKey: (p, k) => calls.push(`key:${p}:${k}`),
      setDefault: (m) => calls.push(`default:${m}`),
    };
    const { app, term, log } = boot(scripted([]), settings);

    await app.command("/model");
    // 无参数:弹列表选择器,当前模型带 ›;Esc 关闭
    expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("› 1. fake/fake-model");
    app.dialogInput("\x1b");
    expect(app.dialogLines()).toEqual([]);

    await app.command("/model other/big-model");
    expect(calls).toContain("switch:other/big-model");
    expect(text(app)).toContain("big-model");
    expect(text(app)).toContain("model switched to big-model");
    expect(app.agent.provider.model).toBe("big-model");

    await app.command("/model default");
    expect(calls).toContain("default:other/big-model");
    settings.listModels = () => {
      throw new Error("Fixture model list unavailable");
    };
    await expect(app.command("/model")).resolves.toBeUndefined();
    expect(text(app)).toContain("Fixture model list unavailable");
    app.setDraft("keep despite picker failure");
    expect(() => term.feed("\x10")).not.toThrow();
    expect(app.draft()).toBe("keep despite picker failure");
    expect(app.dialogLines()).toEqual([]);

    await app.submit("warm up");
    expect(text(app)).toContain("auto-compact ~168k");
    await app.command("/settings compactionReserve 64000");
    expect(text(app)).toContain("auto-compact ~136k");
    await app.submit("continue");
    expect(log.events.filter((e) => e.type === "request").at(-1)).toMatchObject({
      threshold: 136000,
    });
    await app.command("/settings compactionRatio 0.5");
    expect(text(app)).toContain("auto-compact ~100k");
    expect(app.setup().values.compactionRatio).toBe(0.5);
    await app.submit("use the earlier threshold");
    expect(log.events.filter((e) => e.type === "request").at(-1)).toMatchObject({
      threshold: 100000,
    });
    await app.command("/settings compactionRatio 0");
    expect(text(app)).toContain("auto-compact ~136k");

    await app.command("/set preservation tokens 500");
    await app.command("/settings preservation");
    app.dialogInput("\x1b[D");
    app.dialogInput("\r");
    expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("Restore recommended");
    app.dialogInput("\r");
    await tick();
    expect(app.setup().values.preservation).toBe("tokens 20000");
    app.dialogInput("\x1b");
    app.dialogInput("\x1b");
    await app.command("/set preservation auto");
    await app.command("/model other/small-model");
    const older = log.events.length;
    log.append({
      type: "assistant/message",
      at: "",
      text: "Older findings. ".repeat(1000),
      toolCalls: [],
      stopReason: "end",
    });
    const recent = "Recent request. ".repeat(250);
    log.append({ type: "user/message", at: "", text: recent });
    await app.command("/set compaction llm");
    await app.command("/compact");
    expect(log.events.filter((e) => e.type === "compaction").at(-1)).toMatchObject({
      coversUpTo: older + 1,
    });
    expect(deriveMessages(log.events).some((m) => m.content === recent)).toBe(true);
    expect(
      deriveMessages(log.events).some((m) => contentText(m.content).includes("Older findings.")),
    ).toBe(false);
    app.stop();
  });

  it("Ctrl+R 打开请求检视器,检视器接管按键,Esc 关闭后回到编辑器", async () => {
    const { app, term, log } = boot(
      scripted([
        {
          text: "ok",
          toolCalls: [],
          stopReason: "end",
          usage: { inputTokens: 100, outputTokens: 2 },
        },
      ]),
    );
    await app.submit("x");
    expect(app.inspector.isOpen()).toBe(false);
    term.feed("\x12"); // Ctrl+R
    expect(app.inspector.isOpen()).toBe(true);
    let doc = app.inspector.lines(100).map(stripAnsi).join("\n");
    expect(doc).toContain("Requests");
    expect(doc).toContain("› #1");
    app.inspector.key("\r");
    doc = app.inspector.lines(100).map(stripAnsi).join("\n");
    expect(doc).toContain("Request #1");
    expect(doc).toContain("[1 summary]");
    app.inspector.key("\x1b");
    app.inspector.key("\x1b");
    expect(app.inspector.isOpen()).toBe(false);
    expect(app.inspector.lines(100)).toEqual([]);
    // 命令入口同样可用;检视与粘贴不改草稿,关闭后输入恢复。
    app.setDraft("f? draft");
    await app.command("/inspect requests");
    expect(app.inspector.isOpen()).toBe(true);
    const draft = app.draft();
    const before = log.events.length;
    term.feed("\x1b[200~f?123\r\n/quit\x1b[201~");
    expect(app.draft()).toBe(draft);
    expect(log.events).toHaveLength(before);
    term.feed("\x12");
    expect(app.inspector.isOpen()).toBe(false);
    term.feed("f");
    expect(app.draft()).toBe("f? draftf");
    // /events 直接进事件视图,/compactions 直接进压缩对照
    await app.command("/inspect events");
    expect(app.inspector.isOpen()).toBe(true);
    expect(app.inspector.lines(100).map(stripAnsi).join("\n")).toContain("Events");
    app.inspector.close();
    // 改绑后新键生效、原键回到编辑器,提示跟着显示新键;有错的配置在进入界面前被拒。
    try {
      applyKeybindings(
        resolveKeybindings({ "app.inspector": "ctrl+y", "app.images": [], "app.view.cycle": "v" }),
      );
      term.feed("\x12");
      expect(app.inspector.isOpen()).toBe(false);
      term.feed("\x19"); // Ctrl+Y
      expect(app.inspector.isOpen()).toBe(true);
      // 检视器内部的换视图键也跟着绑定:原来的 Tab 不再换,新键换到事件视图,提示写新键。
      const view = () => app.inspector.lines(100).map(stripAnsi).join("\n");
      term.feed("\t");
      expect(view()).toContain("v views");
      expect(view()).not.toContain("1–5 filter");
      term.feed("v");
      expect(view()).toContain("1–5 filter");
      term.feed("\x19");
      expect(app.inspector.isOpen()).toBe(false);
      await app.command("/help keys");
      const keys = app.lines(140).map(stripAnsi).join("\n");
      expect(keys).toMatch(/Ctrl\+Y\s+app\.inspector/);
      expect(keys).toMatch(/unbound\s+app\.images/);
    } finally {
      applyKeybindings(resolveKeybindings());
    }
    for (const [config, message] of [
      [{ "app.unknown": "ctrl+y" }, "Unknown keybinding action app.unknown"],
      [{ "app.inspector": "ctrl+ctrl+y" }, "Invalid key"],
      [{ "app.inspector": "hyper+y" }, "Invalid key"],
      [{ "app.inspector": "ctrl+e" }, "bound to both app.inspector and app.context"],
      [{ "app.tasks.log": "ctrl+p" }, "bound to both app.palette and app.tasks.log"],
      [{ "app.inspector.edit": "tab" }, "bound to both app.view.cycle and app.inspector.edit"],
      [{ "app.quit": [] }, "app.quit needs at least one key"],
    ] as const)
      expect(() => resolveKeybindings(config)).toThrow(message);
    expect(
      // 只在各自界面生效的动作可以和主屏动作、和别的界面共用一个键。
      resolveKeybindings({
        "tui.editor.undo": "ctrl+shift+z",
        "app.save": "ctrl++",
        "app.tasks.log": ["ctrl+o", "e"],
      }),
    ).toBeDefined();
    await app.command("/inspect compactions");
    expect(app.inspector.lines(100).map(stripAnsi).join("\n")).toContain("Compactions");
    app.inspector.close();
    app.stop();
  });

  it("/effort 设置强度:状态栏显示、request 事件带级别、不支持的级别提示回退、auto 恢复", async () => {
    const seen: (string | undefined)[] = [];
    const provider: Provider = {
      model: "fake-model",
      async complete({ messages: _m }, _t, opts) {
        seen.push(opts?.effort);
        return { text: "ok", toolCalls: [], stopReason: "end" };
      },
    };
    const term = new VirtualTerminal(100, 40);
    const log = new EventLog();
    const app = createTuiApp({
      terminal: term,
      log,
      provider,
      tools: [],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 32000 },
      reserveTokens: 32000,
      info: { model: "fake-model", providerName: "fake", sessionFile: "s" },
      systemPrompt: "sys",
      onExit: () => {},
      effortLevels: ["low", "high"],
    });
    await app.command("/set effort");
    // 无参数:弹值选单,当前值标 current;Esc 关闭
    expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("auto");
    expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("current");
    app.dialogInput("\x1b");
    expect(app.dialogLines()).toEqual([]);
    await app.command("/set effort xhigh");
    let doc = text(app);
    expect(doc).toContain("· effort xhigh from the next request");
    expect(doc).toContain("clamped down when sending");
    expect(doc).toContain("· effort xhigh");
    await app.submit("x");
    expect(seen).toEqual(["xhigh"]);
    const req = log.events.find((e) => e.type === "request");
    expect(req).toMatchObject({ type: "request", effort: "xhigh" });
    await app.command("/set effort auto");
    doc = text(app);
    expect(doc).toContain("· effort omitted again");
    await app.submit("y");
    expect(seen).toEqual(["xhigh", undefined]);
    await app.command("/set effort ultra");
    expect(text(app)).toContain('unknown level "ultra"');
    app.stop();
  });

  it("/model list 对照服务器与配置,可取消并丢弃迟到结果", async () => {
    const provider: Provider = {
      model: "fake-model",
      async complete() {
        throw new Error("x");
      },
      listModels: async () => ["fake-model", "fresh-model"],
    };
    const settings: ModelSettings = {
      listModels: () => ["fake/fake-model", "fake/retired-model", "other/big-model"],
      switchModel: () => {
        throw new Error("n/a");
      },
      setKey: () => {},
      setDefault: () => {},
    };
    const { app, term } = boot(provider, settings);
    await app.command("/model list");
    await tick();
    // 结果是一个列表选择器:配置里的标 ✓/✗,服务器上多出来的不可选
    const dlg = app.dialogLines().map(stripAnsi).join("\n");
    expect(dlg).toContain("server 2 · configured 2");
    expect(dlg).toContain("fake-model");
    expect(dlg).toContain("retired-model");
    expect(dlg).toContain("possibly retired");
    expect(dlg).toContain("fresh-model");
    expect(dlg).toContain("not in config");
    expect(dlg).not.toContain("big-model");
    app.dialogInput("\x1b");
    expect(app.dialogLines()).toEqual([]);

    let finish = (_models: string[]) => {};
    let signal: AbortSignal | undefined;
    provider.listModels = (cancel) => {
      signal = cancel;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    app.setDraft("keep this draft");
    // 即使供应商忽略取消,迟到的结果也不能重新打开选单。
    const pending = app.command("/model list");
    await tick();
    term.feed("\x1b");
    expect(signal?.aborted).toBe(true);
    finish(["fake-model"]);
    await pending;
    await tick();
    expect(app.dialogLines()).toEqual([]);
    expect(app.draft()).toBe("keep this draft");

    await app.command("/model list");
    await app.command("/model");
    expect(signal?.aborted).toBe(true);
    finish(["fake-model"]);
    await tick();
    expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("configured models");
    app.dialogInput("\x1b");

    // 元数据查询也属于同一弹窗,关闭后不能被它的结果覆盖。
    let metadata = (_note: string) => {};
    provider.listModels = async () => ["fake-model"];
    settings.capabilityNote = () =>
      new Promise((resolve) => {
        metadata = resolve;
      });
    await app.command("/model list");
    await tick();
    term.feed("\x10");
    metadata("late metadata");
    await tick();
    expect(app.dialogLines()).toEqual([]);

    // 查询失败必须可见,并可立即重试;新模型的保存失败也不能被取消边界吞掉。
    settings.capabilityNote = async () => {
      throw new Error("Fixture metadata unavailable", {
        cause: Object.assign(new Error("Private diagnostic content"), { code: "ECONNREFUSED" }),
      });
    };
    await app.command("/model list");
    await tick();
    expect(text(app)).toContain("Fixture metadata unavailable [ECONNREFUSED]");
    expect(text(app)).not.toContain("Private diagnostic content");
    expect(app.dialogLines()).toEqual([]);
    delete settings.capabilityNote;
    settings.describeModel = async () => ({
      model: { name: "fresh-model" },
      caps: { contextWindow: 100000, source: "assumed" },
      source: "assumed",
    });
    settings.addModel = () => {
      throw new Error("Fixture config unavailable");
    };
    provider.listModels = async () => ["fresh-model"];
    await app.command("/model list");
    await tick();
    term.feed("\x1b[B");
    term.feed("\x1b[B");
    term.feed("\r");
    await tick();
    term.feed("\r");
    await tick();
    expect(text(app)).toContain("Fixture config unavailable");

    provider.listModels = (cancel) => {
      signal = cancel;
      return new Promise((resolve) => {
        finish = resolve;
      });
    };
    await app.command("/model list");
    app.stop();
    expect(signal?.aborted).toBe(true);
    finish(["fake-model"]);
    await tick();
    expect(app.dialogLines()).toEqual([]);
  });

  it("--approve ask:每个调用选择后确认,允许与拒绝回喂模型,本会话记住同名工具", async () => {
    const term = new VirtualTerminal(100, 40);
    const log = new EventLog();
    const app = createTuiApp({
      terminal: term,
      log,
      provider: scripted([
        {
          text: "",
          toolCalls: [{ id: "c1", name: "echo", args: { text: "one" } }],
          stopReason: "tool",
        },
        {
          text: "",
          toolCalls: [{ id: "c2", name: "echo", args: { text: "two" } }],
          stopReason: "tool",
        },
        {
          text: "",
          toolCalls: [{ id: "c3", name: "echo", args: { text: "three" } }],
          stopReason: "tool",
        },
        {
          text: "",
          toolCalls: [{ id: "c4", name: "echo", args: { text: "four" } }],
          stopReason: "tool",
        },
        {
          text: "",
          toolCalls: [{ id: "c5", name: "other", args: { text: "five" } }],
          stopReason: "tool",
        },
        { text: "完事", toolCalls: [], stopReason: "end" },
      ]),
      tools: [echo, { ...echo, name: "other" }],
      compaction: { strategy: async () => null, window: 100000, reserveTokens: 32000 },
      reserveTokens: 32000,
      info: { model: "fake-model", providerName: "fake", sessionFile: "s" },
      systemPrompt: "sys",
      onExit: () => {},
      approve: "ask",
    });
    const tick = () => new Promise((r) => setImmediate(r));
    const running = app.submit("跑");
    term.feed("\x03"); // 模型稍后申请工具审批,不能盖住退出确认。
    await tick();
    const prompt = app.approvalLines().map(stripAnsi).join("\n");
    expect(prompt).toContain("? echo");
    expect(prompt).toContain("› 1. Allow once");
    expect(prompt).toContain("2. Allow this tool for this session");
    expect(prompt).toContain("4. Deny");
    app.tui.renderNow(true);
    expect((await term.screen()).join("\n")).toContain("Quit Clarook");
    term.feed("y");
    expect(app.approvalLines().length).toBeGreaterThan(0);
    expect(app.agent.running).toBe(true);
    term.feed("\x1b");
    expect(app.dialogLines()).toEqual([]);
    term.feed("1");
    term.feed("\r");
    await tick();
    await tick();
    term.feed("4");
    term.feed("\r");
    await tick();
    await tick();
    term.feed("2");
    term.feed("\r");
    await vi.waitFor(() =>
      expect(app.approvalLines().map(stripAnsi).join("\n")).toContain("? other"),
    );
    term.feed("\x1b"); // 本会话许可不跨工具;Esc 拒绝当前调用,模型仍可继续。
    await running;
    const doc = text(app);
    expect(app.approvalLines()).toEqual([]);
    expect(doc).toContain("· approve: allowed echo");
    expect(doc).toContain("· approve: denied echo");
    expect(doc).toContain("· approve: allowed echo (not asked again this session)");
    const results = log.events.filter((e) => e.type === "tool/result");
    expect(results.map((r) => r.type === "tool/result" && contentText(r.content))).toEqual([
      "echo:one",
      "The user denied this call.",
      "echo:three",
      "echo:four", // 允许本会话后同名工具直接放行
      "The user denied this call.",
    ]);
    expect(doc).toContain("完事");
    app.stop();
  });
});

describe("按键", () => {
  it("面板列快捷键,普通字符归草稿;检视器入口;Ctrl+T 切思考;Ctrl+C 确认退出并保留草稿", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-paste-"));
    let clipboard: ClipboardInput = { image: testImage };
    const { app, term, exits, log } = bootB(scriptedB([]), {
      cwd: tmp,
      terminal: new VirtualTerminal(60, 24),
      readClipboard: async () => clipboard,
    });
    const before = log.events.length;
    // 粘贴的是正文,终端颜色和粘贴结束标记不能变成编辑指令或吞掉后半段。
    term.feed("\x1b[200~alpha\x1b[31m中文\x1b[0m\r\nbeta\x1b[201~");
    expect(app.draft()).toBe("alpha中文\nbeta");
    expect(log.events).toHaveLength(before);
    app.setDraft("");
    clipboard = { text: "alpha\x1b[201~\r\nbeta" };
    term.feed("\x1bv");
    await vi.waitFor(() => expect(app.draft()).toBe("alpha\nbeta"));
    expect(log.events).toHaveLength(before);
    app.setDraft("");
    clipboard = { image: testImage };
    term.feed("?");
    expect(app.draft()).toBe("?");
    term.feed("\x10");
    term.feed("Keyboard shortcuts");
    term.feed("\r");
    expect(plain(app.dialogLines().join("\n"))).toContain("Shortcuts");
    app.tui.renderNow(true);
    expect((await term.screen()).join("\n")).toContain("Esc close");
    term.feed("\x1b[6~");
    expect(plain(app.dialogLines().join("\n"))).toContain("/help");
    // 帮助持有焦点,全局检视快捷键不能盖住它;查看帮助不改变会话记录。
    term.feed("\x12");
    term.feed("\x05");
    expect(app.inspector.isOpen()).toBe(false);
    expect(log.events).toHaveLength(before);
    term.feed("\x1b");
    term.feed("\x15");
    term.feed("draft");
    term.feed("?");
    expect(app.dialogLines()).toEqual([]);
    expect(doc(app)).toContain("draft?");
    term.feed("\x1bv");
    await vi.waitFor(() => expect(doc(app)).toContain("1 image(s) attached"));
    expect(app.draft()).toBe("draft?");
    expect(log.events).toHaveLength(before);
    term.feed("\x1bi");
    expect(plain(app.dialogLines().join("\n"))).toContain("pixel.png");
    term.feed("\x1b[3~");
    expect(plain(app.dialogLines().join("\n"))).toContain("No images attached");
    term.feed("\x1b");
    expect(app.draft()).toBe("draft?");
    const imageDir = join(tmp, "images");
    mkdirSync(imageDir);
    try {
      const imageFile = join(imageDir, "pasted image.png");
      writeFileSync(imageFile, Buffer.from(testImage.data, "base64"));
      term.feed('\x1b[200~"images/pasted image.png"\x1b[201~');
      await vi.waitFor(() => expect(doc(app)).toContain("1 image(s) attached"));
      expect(app.draft()).toBe("draft?");
      expect(log.events).toHaveLength(before);
      term.feed("\x1bi");
      expect(plain(app.dialogLines().join("\n"))).toContain("pasted image.png");
      term.feed("\x1b[3~");
      term.feed("\x1b");
    } finally {
      rmSync(imageDir, { recursive: true, force: true });
    }
    term.feed("\x15");
    term.feed("\x12");
    expect(app.inspector.isOpen()).toBe(true);
    term.feed("\x12");
    expect(app.inspector.isOpen()).toBe(false);
    term.feed("\x05");
    expect(app.inspector.isOpen()).toBe(true);
    // 检视器打开时,其余按键归它;? 不再打快捷键
    term.feed("?");
    app.inspector.close();
    term.feed("\x14");
    expect(doc(app)).toContain("thinking expanded");
    term.feed("\x14");
    expect(doc(app)).toContain("thinking collapsed");
    for (const open of [
      app.inspector.openEvents,
      app.inspector.openCompactions,
      app.inspector.openComposition,
    ]) {
      open();
      expect(app.inspector.isOpen()).toBe(true);
      expect(app.inspector.lines(120).length).toBeGreaterThan(0);
      app.inspector.close();
    }
    expect(app.inspector.lines(120)).toEqual([]);
    app.setDraft("keep this draft");
    term.feed("\x03");
    try {
      expect(exits).toEqual([]);
      expect(plain(app.dialogLines().join("\n"))).toContain("Quit Clarook");
      term.feed("\x03");
      term.feed("\x16");
      expect(exits).toEqual([]);
      expect(app.draft()).toBe("keep this draft");
      term.feed("\r"); // 默认继续,不退出。
      expect(app.dialogLines()).toEqual([]);
      expect(exits).toEqual([]);
      term.feed("\x03");
      term.feed("\x1b[B");
      term.feed("\x1b"); // 即使选中了退出,Esc 仍回到原界面。
      expect(exits).toEqual([]);
      expect(app.draft()).toBe("keep this draft");
      term.feed("\x03");
      term.feed("\x1b[B");
      term.feed("\r");
      expect(exits).toEqual([1]);
    } finally {
      app.stop();
    }
    let finishPaste = (_value: ClipboardInput) => {};
    const pendingPaste = bootB(scriptedB([]), {
      readClipboard: () =>
        new Promise((resolve) => {
          finishPaste = resolve;
        }),
    });
    try {
      pendingPaste.app.setDraft("/help");
      pendingPaste.term.feed("\x16");
      pendingPaste.term.feed("\x1b\r");
      expect(pendingPaste.log.events.some((e) => e.type === "user/message")).toBe(false);
      expect(pendingPaste.app.draft()).toBe("/help");
      finishPaste({ text: " complete" });
      await vi.waitFor(() => expect(pendingPaste.app.draft()).toBe("/help complete"));
    } finally {
      pendingPaste.app.stop();
    }
  });
});

describe("提交", () => {
  it("长粘贴的占位符只用于显示，保存恢复和 Alt+Enter 提交均使用完整正文", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-paste-draft-"));
    const file = join(tmp, "s.jsonl");
    const content = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行：保留完整粘贴正文。`).join(
      "\n",
    );
    const first = bootB(scriptedB([]), { inputs: new SessionInputs(file, true) });
    try {
      first.term.feed(`\x1b[200~${content}\x1b[201~`);
      first.app.flushInputs();
      expect(new SessionInputs(file, true).read([]).draft.text).toBe(content);
      expect(first.app.draft()).toBe(content);
    } finally {
      first.app.stop();
    }
    const restored = bootB(scriptedB([]), { inputs: new SessionInputs(file, true) });
    try {
      expect(restored.app.draft()).toBe(content);
      restored.app.setDraft("");
      restored.term.feed(`\x1b[200~${content}\x1b[201~`);
      restored.term.feed("\x1b\r");
      await vi.waitFor(() =>
        expect(restored.log.events.find((e) => e.type === "user/message")).toMatchObject({
          text: content,
        }),
      );
      await vi.waitFor(() => expect(restored.app.agent.running).toBe(false));
      expect(restored.app.draft()).toBe("");
    } finally {
      restored.app.stop();
    }
  });
  it("异步准备期间编辑文字或图片及第二Send保留草稿,晚输入的队列和事实不吞保存的B", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-async-draft-"));
    for (const edit of ["text", "images", "unchanged"] as const) {
      const file = join(tmp, `${edit}.jsonl`);
      const inputs = new SessionInputs(file, true);
      let releaseModel!: () => void;
      const model = new Promise<void>((resolve) => {
        releaseModel = resolve;
      });
      let calls = 0;
      let preparing: Promise<InputResult> | undefined;
      let releasePreparation!: (result: InputResult) => void;
      let image = testImage;
      const { app, term, log } = bootB(
        {
          model: "m",
          async complete() {
            if (++calls === 1) await model;
            return { text: "done", toolCalls: [], stopReason: "end" };
          },
        },
        {
          inputs,
          readClipboard: async () => ({ image }),
          inputHandlers: [{ source: "fixture", handler: () => preparing }],
        },
      );
      try {
        const background = app.submit("background");
        await vi.waitFor(() => expect(app.agent.running).toBe(true));
        app.setDraft("A");
        term.feed("\x1bv");
        await vi.waitFor(() => expect(doc(app)).toContain("1 image(s) attached"));
        const id = inputs.draftId;
        preparing = new Promise((resolve) => {
          releasePreparation = resolve;
        });
        const sendA = app.submit("A");
        await vi.waitFor(() => expect(app.work.preparing).toBe(true));
        if (edit === "text") app.setDraft("B");
        if (edit === "images") {
          image = { ...testImage, name: "second.png" };
          term.feed("\x1bv");
          await vi.waitFor(() => expect(doc(app)).toContain("2 image(s) attached"));
        }
        const draft = app.draft();
        if (edit !== "unchanged") {
          await app.submit(draft);
          expect(app.draft()).toBe(draft);
          expect(app.agent.pending).toEqual([]);
        }
        releasePreparation({ action: "transform", text: "prepared A" });
        await sendA;
        expect(app.agent.pending).toMatchObject([{ text: "prepared A", images: [testImage] }]);
        expect(app.agent.pending[0]?.id === id).toBe(edit === "unchanged");
        app.flushInputs();
        const saved = new SessionInputs(file, true).read(log.events);
        expect(saved.draft.text).toBe(edit === "unchanged" ? "" : draft);
        expect(saved.draft.images ?? []).toHaveLength(
          edit === "images" ? 2 : edit === "text" ? 1 : 0,
        );
        expect(app.draft()).toBe(edit === "unchanged" ? "" : draft);
        releaseModel();
        await background;
        app.flushInputs();
        const reopened = new SessionInputs(file, true).read(log.events);
        if (edit === "unchanged") {
          expect(reopened.draft.text).toBe("");
          expect(reopened.draft.images ?? []).toEqual([]);
        } else expect(reopened.draft).toEqual(saved.draft);
        expect(reopened.pending).toEqual([]);
        expect(log.events.filter((event) => event.type === "user/message").at(-1)).toMatchObject({
          text: "prepared A",
          images: [testImage],
        });
        expect(calls).toBe(2);
      } finally {
        releaseModel();
        app.stop();
      }
    }
  });

  it("命令目录按内置、模板、技能去重;模板与技能只生成消息,附件由本次用户输入决定", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-input-source-"));
    writeFileSync(join(tmp, "used.txt"), "USER_FILE @nested.txt");
    writeFileSync(join(tmp, "unused.txt"), "UNUSED_ARGUMENT_FILE");
    writeFileSync(join(tmp, "template.txt"), "TEMPLATE_FILE");
    writeFileSync(join(tmp, "nested.txt"), "NESTED_FILE");
    writeFileSync(join(tmp, "report notes.txt"), "QUOTED_PATH_FILE");
    const inputs = new SessionInputs(join(tmp, "input.jsonl"), true);
    const submitted: Message[][] = [];
    const extensionHandler = vi.fn();
    let inputResult: InputResult = { action: "continue" };
    const { app, log, term } = bootB(
      scriptedB([], {
        async complete({ messages }) {
          submitted.push(structuredClone(messages));
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      }),
      {
        cwd: tmp,
        inputs,
        inputHandlers: [{ source: "routing", handler: async () => inputResult }],
        facts: { date: false },
        readClipboard: async () => ({ image: testImage }),
        commands: [
          { name: "local-info", description: "Local extension info", handler: extensionHandler },
        ],
        templates: [
          {
            name: "help",
            description: "HIDDEN_HELP_TEMPLATE",
            body: "Hidden help template",
            path: "help.md",
          },
          {
            name: "literal",
            description: "Literal text",
            body: "!printf TEMPLATE_TEXT",
            path: "literal.md",
          },
          {
            name: "first",
            description: "First argument",
            body: "Review $1\nLiteral @template.txt",
            path: "first.md",
          },
          {
            name: "generated",
            description: "Generated reference",
            body: "Review @$1",
            path: "generated.md",
          },
        ],
        skills: [
          {
            name: "help",
            description: "HIDDEN_HELP_SKILL",
            body: "Hidden help skill",
            path: "help/SKILL.md",
            dir: "help",
            disableModelInvocation: false,
          },
          {
            name: "first",
            description: "HIDDEN_FIRST_SKILL",
            body: "Hidden first skill",
            path: "first/SKILL.md",
            dir: "first",
            disableModelInvocation: false,
          },
          {
            name: "audit",
            description: "Audit",
            body: "Read @template.txt; keep $1 literal.",
            path: "audit/SKILL.md",
            dir: "audit",
            disableModelInvocation: false,
          },
        ],
      },
    );
    try {
      await app.command("/help");
      const help = doc(app);
      expect(help).toContain("Commands and keys on one screen");
      expect(help.match(/\/first\b/g)).toHaveLength(1);
      expect(help).toContain("First argument");
      expect(help).toContain("Audit");
      expect(help.match(/\/local-info\b/g)).toHaveLength(1);
      expect(help).toContain("Local extension info");
      for (const hidden of ["HIDDEN_HELP_TEMPLATE", "HIDDEN_HELP_SKILL", "HIDDEN_FIRST_SKILL"])
        expect(help).not.toContain(hidden);
      expect(submitted).toEqual([]);

      term.feed("\x10");
      term.feed("/first");
      const palette = plain(app.dialogLines().join("\n"));
      expect(palette.match(/\/first\s+(?:tmpl|skill)\b/g)).toHaveLength(1);
      expect(palette).toContain("First argument");
      expect(palette).not.toContain("HIDDEN_FIRST_SKILL");
      term.feed("\r");
      expect(app.draft()).toBe("/first ");
      expect(submitted).toEqual([]);

      term.feed("\x10");
      term.feed("/local-info");
      expect(plain(app.dialogLines().join("\n"))).toContain("Local extension info");
      term.feed("\r");
      expect(extensionHandler).toHaveBeenCalledOnce();
      expect(app.draft()).toBe("/first ");
      expect(submitted).toEqual([]);

      app.setDraft("@nest");
      term.feed("\t");
      await vi.waitFor(() => expect(app.draft()).toBe("@nested.txt "));
      app.setDraft("");
      await app.command("/literal");
      expect(submitted).toHaveLength(1);
      expect(submitted[0]).toContainEqual(
        expect.objectContaining({ role: "user", content: "!printf TEMPLATE_TEXT" }),
      );
      expect(log.events.some((event) => event.type === "user/shell")).toBe(false);

      await app.command("/first @used.txt @unused.txt");
      const first =
        submitted
          .at(-1)
          ?.filter((message) => message.role === "user")
          .at(-1)?.content ?? "";
      expect(first).toContain("Review @used.txt\nLiteral @template.txt");
      expect(first).toContain('<file name="used.txt">\nUSER_FILE @nested.txt\n</file>');
      expect(first).toContain('<file name="unused.txt">\nUNUSED_ARGUMENT_FILE\n</file>');
      expect(first).not.toContain("TEMPLATE_FILE");
      expect(first).not.toContain("NESTED_FILE");

      await app.command("/generated used.txt");
      expect(submitted.at(-1)?.at(-1)).toMatchObject({ content: "Review @used.txt" });

      await app.command("/audit @used.txt @used.txt");
      const skill = contentText(submitted.at(-1)?.at(-1)?.content ?? "");
      expect(skill).toContain("Read @template.txt; keep $1 literal.");
      expect(skill.match(/<file name="used.txt">/g)).toHaveLength(1);
      expect(skill).not.toContain("TEMPLATE_FILE");
      expect(skill).not.toContain("NESTED_FILE");

      app.setDraft('/first @"report notes.txt"');
      const inputId = inputs.draftId;
      term.feed("\x1bv");
      await vi.waitFor(() => expect(doc(app)).toContain("1 image(s) attached"));
      term.feed("\r");
      await vi.waitFor(() => expect(submitted).toHaveLength(5));
      const quoted = submitted.at(-1)?.at(-1)?.content ?? "";
      expect(quoted).toContain("Review @report notes.txt");
      expect(quoted).toContain('<file name="report notes.txt">\nQUOTED_PATH_FILE\n</file>');
      expect(submitted.at(-1)?.at(-1)).toMatchObject({ images: [testImage] });
      expect(log.events.filter((event) => event.type === "user/message").at(-1)).toMatchObject({
        inputId,
      });
      expect(app.draft()).toBe("");
      await vi.waitFor(() => expect(app.agent.running).toBe(false));
      inputResult = { action: "transform", text: "/local-info !printf TRANSFORM @template.txt" };
      await app.command("/first @used.txt");
      const transformed = contentText(submitted.at(-1)?.at(-1)?.content ?? "");
      expect(transformed).toContain("/local-info !printf TRANSFORM @template.txt");
      expect(transformed).toContain("USER_FILE @nested.txt");
      expect(transformed).not.toContain("Review");
      expect(transformed).not.toContain("TEMPLATE_FILE");
      expect(extensionHandler).toHaveBeenCalledOnce();
      expect(log.events.some((event) => event.type === "user/shell")).toBe(false);
      const beforeHandled = JSON.stringify(log.events);
      inputResult = { action: "handled" };
      app.setDraft("/audit @used.txt");
      await app.command(app.draft());
      expect(app.draft()).toBe("");
      expect(JSON.stringify(log.events)).toBe(beforeHandled);
    } finally {
      app.stop();
    }
  });

  it("@路径附件:完整附入带空格路径;二进制与非法 UTF-8 提示跳过", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-tui-"));
    writeFileSync(join(tmp, "a.txt"), "hello");
    writeFileSync(join(tmp, "a.bin"), Buffer.from([0, 1, 2, 3]));
    const content = "\uFEFF中文 🙂\r\n  保留缩进\n";
    writeFileSync(join(tmp, "report notes.txt"), content, "utf8");
    writeFileSync(join(tmp, "invalid.txt"), Buffer.from([0xc3, 0x28]));
    const cwd = process.cwd();
    process.chdir(tmp);
    try {
      let sent: Message[] | undefined;
      const { app, log } = bootB({
        ...scriptedB([]),
        async complete({ messages }) {
          sent = messages;
          return { text: "ok", toolCalls: [], stopReason: "end" };
        },
      });
      try {
        await app.submit('look at @a.txt and @a.bin @"report notes.txt" @invalid.txt');
        const d = doc(app);
        expect(d).toContain("attached @a.txt (5 bytes)");
        expect(d).toContain("@a.bin: binary file, not attached");
        expect(d).toContain("attached @report notes.txt");
        expect(d).toContain("@invalid.txt: not valid UTF-8 text, not attached");
        const user = log.events.find((e) => e.type === "user/message");
        if (user?.type !== "user/message") throw new Error("Missing user message");
        expect(user.text).toContain(`<file name="report notes.txt">\n${content}\n</file>`);
        expect(sent?.find((message) => message.role === "user")?.content).toBe(user.text);
        // 图片文件按图片附上,不当二进制跳过,正文里不放内容。
        const png = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
          "base64",
        );
        writeFileSync(join(tmp, "shot.png"), png);
        await app.submit("what is in @shot.png");
        expect(doc(app)).toContain("attached @shot.png as an image");
        const withImage = log.events.filter((e) => e.type === "user/message").at(-1);
        if (withImage?.type !== "user/message") throw new Error("Missing user message");
        expect(withImage.text).toBe("what is in @shot.png");
        expect(withImage.images).toEqual([
          { mimeType: "image/png", data: png.toString("base64"), name: "shot.png" },
        ]);
      } finally {
        app.stop();
      }
    } finally {
      process.chdir(cwd);
    }
  });

  it("运行中提交:缺省排成插话,Alt+Enter 排成后续留言;状态栏计数", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    const provider: Provider = {
      model: "m",
      async complete() {
        calls += 1;
        if (calls === 1) await new Promise<void>((r) => (release = r));
        return { text: `r${calls}`, toolCalls: [], stopReason: "end" };
      },
    };
    const { app, term } = bootB(provider, {
      terminal: new VirtualTerminal(60, 24),
      readClipboard: async () => ({ image: testImage }),
      templates: [
        { name: "follow", description: "Follow up", body: "Follow $ARGUMENTS", path: "follow.md" },
      ],
      info: {
        model: "m",
        providerName: "p",
        sessionFile: `sessions/${"long-directory/".repeat(12)}session.jsonl`,
      },
    });
    const first = app.submit("first");
    await tick();
    expect(doc(app)).toContain("Waiting for model");
    await app.submit("second");
    expect(doc(app)).toContain("queued as steering");
    app.setDraft("/follow third");
    term.feed("\x1b\r");
    expect(app.agent.pending).toContainEqual(
      expect.objectContaining({ text: "Follow third", deliverAs: "followUp" }),
    );
    expect(app.draft()).toBe("");
    expect(doc(app)).toContain("delivered after the current turn");
    app.tui.renderNow(true);
    const screen = await term.screen();
    expect(screen.length).toBeLessThanOrEqual(24);
    expect(screen.join("\n")).toContain("2 queued");
    expect(screen.at(-1)).toContain("Esc interrupt");
    expect(screen.at(-1)).toContain("Enter add to this turn");
    // 文字与图片都为空才不提交;纯图必须走同一个后续留言通道。
    term.feed("\x1b\r");
    term.feed("\x1bv");
    await vi.waitFor(() => expect(doc(app)).toContain("1 image(s) attached"));
    term.feed("\x1b\r");
    expect(app.agent.pending).toContainEqual(
      expect.objectContaining({ text: "", deliverAs: "followUp", images: [testImage] }),
    );
    app.setDraft("keep the main draft");
    await app.command("/session inputs");
    expect(plain(app.dialogLines().join("\n"))).toContain("[queued]");
    term.feed("\r");
    term.feed("\r");
    expect(plain(app.dialogLines().join("\n"))).toContain("Edit message");
    term.feed("\x01");
    term.feed("\x0b");
    const unfinishedEdit = "keep my unfinished edit\n    with indentation";
    term.feed(`\x1b[200~${unfinishedEdit}\x1b[201~`);
    release?.();
    await first;
    for (let i = 0; i < 20 && calls < 3; i++) await tick();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(app.agent.queued).toBe(0);
    term.feed("\r"); // 原消息在编辑期间已投递;保存失败不能清空尚未应用的文字。
    const dialog = plain(app.dialogLines().join("\n"));
    expect(dialog).toContain("already been delivered");
    expect(dialog).toContain("keep my unfinished edit");
    expect(dialog).toContain("with indentation");
    expect(app.draft()).toBe("keep the main draft");
    term.feed("\x1b");
    term.feed("\x1b");
    expect(app.dialogLines()).toEqual([]);
    expect(app.draft()).toBe("keep the main draft");
    app.stop();
  });
});

describe("命令的分支", () => {
  it("/raw 用法与越界;/sessions 空目录与有会话;/mcp 无与有;/fields 无表与有表", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-tui-"));
    const withFields: Provider = {
      ...scriptedB([{ text: "ok", toolCalls: [], stopReason: "end" }]),
      fields: {
        protocol: "openai",
        sends: ["messages"],
        reads: ["choices"],
        ignores: ["logprobs"],
      },
    };
    const { app } = bootB(withFields, {
      sessionsDir: tmp,

      mcp: {
        statuses: () => [
          { name: "s1", phase: "ready", transport: "stdio", toolCount: 2, ms: 5, missingVars: [] },
          {
            name: "s2",
            phase: "failed",
            transport: "http",
            toolCount: 0,
            ms: 9,
            error: "boom",
            missingVars: ["TOKEN"],
          },
        ],
      },
    });
    await app.command("/inspect raw");
    expect(doc(app)).toContain("no requests yet");
    await app.command("/inspect raw 3");
    expect(doc(app)).toContain("No request #3 (0 so far)");
    await app.command("/inspect sessions");
    expect(doc(app).replace(/\s+/g, "")).toContain(`No sessions in ${tmp}/`.replace(/\s+/g, ""));
    writeFileSync(
      join(tmp, "2026-09-01T00-00-00-000Z.jsonl"),
      `${JSON.stringify({ type: "session/start", at: "2026-09-01T00:00:00.000Z", model: "p/m", system: "" })}\n`,
    );
    await app.command("/inspect sessions");
    expect(doc(app)).toContain("1 most recent in");
    expect(doc(app)).toContain("2026-09-01 00:00");
    await app.command("/mcp");
    const d = doc(app);
    expect(d).toContain("MCP 2 servers");
    expect(d).toContain("✓ s1");
    expect(d).toContain("✗ s2");
    expect(d).toContain("boom");
    await app.command("/inspect fields");
    expect(doc(app)).toContain("known but ignored");
    expect(doc(app)).toContain("logprobs");
    await app.submit("go");
    await app.command("/inspect raw 1");
    expect(app.inspector.isOpen()).toBe(true);
    app.inspector.close();
    app.stop();
  });

  it("/llama 选单对着路由器加载与卸载,每次操作后的列表是路由器报告的状态", async () => {
    const models = [
      { id: "alpha", status: { value: "unloaded" } },
      { id: "beta", status: { value: "loaded" } },
    ];
    const router = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        const target = models.find(({ id }) => id === (raw ? JSON.parse(raw).model : ""));
        const known = ["/models", "/models/load", "/models/unload"].includes(path);
        res.writeHead(known ? 200 : 404, { "content-type": "application/json" });
        if (path === "/models" && req.method === "GET") {
          // 加载在下一次查询时完成,选单必须靠轮询看到结果。
          const snapshot = structuredClone(models);
          for (const model of models)
            if (model.status.value === "loading") model.status = { value: "loaded" };
          return res.end(JSON.stringify({ data: snapshot }));
        }
        if (target) target.status = { value: path === "/models/load" ? "loading" : "unloaded" };
        res.end(JSON.stringify({ success: true }));
      });
    });
    await new Promise<void>((done) => router.listen(0, "127.0.0.1", done));
    const origin = `http://127.0.0.1:${(router.address() as AddressInfo).port}`;
    let synced = 0;
    const { app } = bootB(scriptedB([]), {
      settings: {
        listModels: () => [],
        switchModel: () => {
          throw new Error("n/a");
        },
        setKey: () => {},
        setDefault: () => {},
        llama: {
          routers: () => [{ name: "local", client: new LlamaClient(origin, undefined, 5) }],
          sync: async () => {
            synced += 1;
            return [];
          },
        },
      },
    });
    /** 选单里这个模型那一行;等到它满足条件为止。 */
    const row = async (id: string, wanted: RegExp) => {
      let line = "";
      await vi.waitFor(() => {
        const lines = app.dialogLines().map(stripAnsi);
        expect(lines.join("\n")).toContain("pick a model");
        line = lines.find((text) => text.includes(id)) ?? "";
        expect(line).toMatch(wanted);
      });
      return line;
    };
    const pick = (digit: string) => {
      app.dialogInput(digit);
      app.dialogInput("\r");
    };
    try {
      const closed = app.command("/llama");
      await row("alpha", /unloaded/);
      expect(await row("beta", /loaded/)).not.toContain("unloaded");

      // 加载 alpha:beta 占着内存,先问;选择保留后加载,完成后列表里 alpha 是已加载。
      pick("1");
      await vi.waitFor(() =>
        expect(app.dialogLines().map(stripAnsi).join("\n")).toContain("Other models are loaded"),
      );
      pick("2");
      expect(await row("alpha", /\bloaded/)).not.toContain("unloaded");
      expect(doc(app)).toContain("alpha loaded");
      expect(models.map(({ status }) => status.value)).toEqual(["loaded", "loaded"]);

      // 卸载 beta:路由器收到请求,列表跟着变。
      pick("2");
      await row("beta", /unloaded/);
      expect(doc(app)).toContain("beta unloaded");
      expect(models.map(({ status }) => status.value)).toEqual(["loaded", "unloaded"]);

      app.dialogInput("\x1b");
      await closed;
      expect(app.dialogLines()).toEqual([]);
      // 会话的模型目录在每次列出和关闭时按路由器状态重建。
      expect(synced).toBeGreaterThan(1);
    } finally {
      router.closeAllConnections();
      await new Promise<void>((done) => router.close(() => done()));
    }
  });

  it("没有 settings 时 /model 与 /model default 说明;/model list 供应商不支持;/mcp 与 /inspect mcp 无服务器;/inspect fields 无表", async () => {
    const { app } = bootB(scriptedB([]));
    await app.command("/model");
    await app.command("/model default");
    await app.command("/model list");
    await app.command("/mcp");
    await app.command("/inspect mcp");
    await app.command("/inspect fields");
    const d = doc(app);
    expect(d.match(/settings interface not configured/g)?.length).toBe(2);
    expect(d).toContain("this provider cannot list models");
    // 键入的 /inspect mcp 与 /mcp 走同一份列表,不报 unknown section
    expect(d.match(/No MCP servers/g)?.length).toBe(2);
    expect(d).toContain("this provider has no field table");
    app.stop();
  });

  it("/prompt 段构成与 instructions-as user 的提示;/compact 失败;路线提取、整树复制与HTML导出不切换;未知命令与模板", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-tui-"));
    const sources = { "project-agents": "on" } as const;
    const skill = join(tmp, ".agents", "skills", "directory-review");
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "Review from the selected directory.");
    const saveSetting = vi.fn();
    const resumed: string[] = [];
    const switches: SessionTarget[] = [];
    let vetoCopy = false;
    const log = new EventLog();
    log.append({
      type: "session/start",
      at: "",
      model: "m",
      system: [
        { id: "role", name: "role", text: "ROLE", enabled: true },
        { id: "env", name: "env", source: "cwd", text: "ENV", enabled: true },
      ],
    });
    log.append({ type: "user/message", at: "", text: "<instructions>x</instructions>" });
    const { app, term } = bootB(
      scriptedB([]),
      {
        cwd: tmp,
        beforeOperationHandlers: [
          {
            source: "copy-check",
            handler: (event) => ({
              action: event.action === "copy" && vetoCopy ? "veto" : "continue",
            }),
          },
        ],
        sessionsDir: tmp,
        startupSettings: { prompt: { skills: { sources } } },
        settings: {
          listModels: () => [],
          switchModel: () => {
            throw new Error("n/a");
          },
          setKey: () => {},
          setDefault: () => {},
          saveSetting,
        },
        switchSession: (target) => {
          switches.push(target);
          if (target.kind === "resume") resumed.push(target.file);
        },
        compaction: {
          strategy: async () => {
            throw new Error("no summary today");
          },
          window: 100000,
          reserveTokens: 1000,
        },
        templates: [{ name: "greet", description: "say hi", body: "Hi $ARGUMENTS", path: "t.md" }],
        skills: [
          ...discoverSkills(tmp, { sources }).items,
          {
            name: "review",
            description: "review text",
            body: "Read the request exactly.",
            path: "review/SKILL.md",
            dir: "review",
            disableModelInvocation: false,
          },
        ],
      },
      log,
    );
    await app.command("/inspect prompt");
    let d = doc(app);
    expect(d).toContain("2 sections");
    expect(d).toContain("role");
    expect(d).toContain("cwd");
    expect(d).toContain("first user message (--instructions-as user)");
    expect(d).toContain("memory: off");
    await app.command("/compact");
    expect(doc(app)).toContain("✗ no summary today");
    const sourceEvents = [...log.events];
    const directory = tmp;
    const savedFiles = () => readdirSync(directory).filter((file) => file.endsWith(".jsonl"));
    await app.command("/session extract -1");
    expect(doc(app)).toContain("Usage: /session extract [POSITION]");
    expect(savedFiles()).toEqual([]);
    vetoCopy = true;
    await app.command("/session extract");
    await app.command("/session duplicate");
    expect(savedFiles()).toEqual([]);
    expect(log.events).toEqual(sourceEvents);
    vetoCopy = false;
    await app.command("/session extract");
    const currentRoute = savedFiles();
    expect(currentRoute).toHaveLength(1);
    expect(EventLog.load(join(directory, currentRoute[0] ?? "")).events).toEqual([
      ...sourceEvents,
      expectedSessionIdentity(),
    ]);
    await app.command("/session extract 1");
    const selectedRoute = savedFiles().filter((file) => !currentRoute.includes(file));
    expect(selectedRoute).toHaveLength(1);
    expect(EventLog.load(join(directory, selectedRoute[0] ?? "")).events).toEqual([
      ...sourceEvents.slice(0, 2),
      expectedSessionIdentity(),
    ]);
    await app.command("/session duplicate");
    const wholeTree = savedFiles().filter(
      (file) => !currentRoute.includes(file) && !selectedRoute.includes(file),
    );
    expect(wholeTree).toHaveLength(1);
    expect(EventLog.load(join(directory, wholeTree[0] ?? "")).events).toEqual([
      ...sourceEvents,
      expectedSessionIdentity(),
    ]);
    expect(log.events).toEqual(sourceEvents);
    expect(switches).toEqual([]);
    app.setDraft("unsent draft");
    const output = join(directory, "report with spaces.html");
    await app.command(`/session export ${output}`);
    const exported = readFileSync(output, "utf8");
    expect(exported).toContain("ROLE");
    expect(doc(app)).toContain("Exported HTML:");
    await app.command(`/session export ${output}`);
    expect(doc(app)).toContain("EEXIST");
    expect(readFileSync(output, "utf8")).toBe(exported);
    const cancelledExport = app.command("/session export");
    // 单行输入框超宽时横向滚动,只按宽度去掉空白仍会丢掉路径前缀;放宽终端让完整默认路径进入渲染。
    const dialogPath = join(directory, "clarook-session.html");
    const { columns, rows } = term;
    term.resize(dialogPath.length + 10, rows);
    expect(plain(app.dialogLines().join("\n")).replace(/\s+/g, "")).toContain(
      dialogPath.replace(/\s+/g, ""),
    );
    term.resize(columns, rows);
    term.feed("\x1b");
    await cancelledExport;
    expect(readdirSync(directory).filter((file) => file.endsWith(".html"))).toEqual([
      "report with spaces.html",
    ]);
    expect(app.draft()).toBe("unsent draft");
    expect(log.events).toEqual(sourceEvents);
    expect(switches).toEqual([]);
    await app.command("/session fork");
    expect(doc(app)).toContain("unknown session action fork");
    await app.command("/fork");
    expect(doc(app)).toContain("unknown command /fork");
    expect(savedFiles()).toHaveLength(3);
    await app.command("/nothing");
    expect(doc(app)).toContain("unknown command /nothing");
    await app.command("/greet world");
    d = doc(app);
    expect(d).toContain("template /greet");
    expect(d).toContain("› Hi world");
    const structured =
      "Read this:\n```python\ndef f():\n    return 'a  b'\n```\n\n| A | B |\n|---|---|";
    await app.command(`/review ${structured}`);
    expect([...log.events].reverse().find((e) => e.type === "user/message")).toMatchObject({
      text: expect.stringContaining(`User request:\n${structured}`),
    });
    await app.command(`/greet ${structured}`);
    expect([...log.events].reverse().find((e) => e.type === "user/message")).toMatchObject({
      text: `Hi ${structured}`,
    });
    const target = log.events.findIndex((e) => e.type === "user/message");
    await app.command(`/edit ${target} content ${structured}`);
    expect(deriveMessages(log.events).find((m) => m.role === "user")).toMatchObject({
      content: structured,
    });
    await app.command("/session resume C:/project with  spaces/session.jsonl");
    expect(resumed.at(-1)).toBe("C:/project with  spaces/session.jsonl");
    await app.command("/session directory ../project with  spaces");
    expect(switches.at(-1)).toEqual({
      kind: "directory",
      directory: "../project with  spaces",
    });
    await app.command("/session directory");
    expect(switches.at(-1)).toEqual({ kind: "directory" });
    await app.command("/session");
    // 选择列表按终端宽度截断路径;放宽终端后再去空白比较,保留完整路径检查。
    const sessionWidth = term.columns;
    const sessionRows = term.rows;
    term.resize(tmp.length + 60, sessionRows);
    expect(app.dialogLines().map(plain).join("\n").replace(/\s+/g, "")).toContain(tmp);
    term.resize(sessionWidth, sessionRows);
    const directoryKey = app
      .dialogLines()
      .map(plain)
      .join("\n")
      .match(/([1-9])\. directory\b/)?.[1];
    if (!directoryKey) throw new Error("Directory menu item missing");
    term.feed(directoryKey);
    term.feed("\r");
    await tick();
    expect(switches.at(-1)).toEqual({ kind: "directory" });
    app.setDraft("keep this draft");
    const confirmed = app.input("Working directory", "Choose a directory", tmp);
    term.feed("\r");
    await expect(confirmed).resolves.toBe(tmp);
    const cancelled = app.input("Working directory", "Choose a directory", tmp);
    term.feed("\x15");
    term.feed("discarded directory");
    term.feed("\x1b");
    await expect(cancelled).resolves.toBeUndefined();
    expect(app.dialogLines()).toEqual([]);
    expect(app.draft()).toBe("keep this draft");
    await app.command("/set approve allow read:folder with  spaces/**");
    const approval = [...log.events]
      .reverse()
      .find((e) => e.type === "session/slot" && e.slot === "approve");
    expect(approval).toMatchObject({
      value: expect.stringContaining("read:folder with  spaces/**"),
    });
    const futureSkill = join(tmp, ".claude", "skills", "future-review");
    mkdirSync(futureSkill, { recursive: true });
    writeFileSync(join(futureSkill, "SKILL.md"), "Only a future prepared session sees this skill.");
    const beforeSources = log.events.length;
    await app.command(
      '/settings prompt.skills.sources {"project-agents":"on","project-claude":"on"}',
    );
    expect(saveSetting).toHaveBeenCalledWith("prompt.skills.sources", {
      "project-agents": "on",
      "project-claude": "on",
    });
    expect(app.setup().values.prompt?.skills?.sources).toEqual(sources);
    await app.command("/future-review");
    expect(doc(app)).toContain("unknown command /future-review");
    expect(log.events).toHaveLength(beforeSources);
    await app.command("/directory-review");
    expect(log.events.filter((event) => event.type === "user/message").at(-1)).toMatchObject({
      text: expect.stringContaining("Review from the selected directory."),
    });
    const prompt = "Summarize with the selected directory template.";
    writeFileSync(join(tmp, "summary.md"), prompt);
    await app.command("/settings compactionPrompt summary.md");
    await app.command("/set preservation tokens 1");
    const summary = vi.spyOn(app.agent.provider, "complete");
    await app.command("/compact");
    expect(
      summary.mock.calls
        .at(-1)?.[0]
        .messages.some((message) => contentText(message.content).includes(prompt)),
    ).toBe(true);
    summary.mockRestore();
    app.stop();
  });

  it("/memory:关着时说明;开着时列出、forget N、越界、clear", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-tui-"));
    const project = join(tmp, "AGENTS.md");
    const user = join(tmp, "home", "AGENTS.md");
    mkdirSync(join(tmp, "home"));
    appendMemory(project, "preference", "likes short answers");
    appendMemory(user, "project-fact", "uses pnpm");
    const off = bootB(scriptedB([]));
    await off.app.command("/memory");
    expect(doc(off.app)).toContain("memory is off");
    off.app.stop();
    const { app } = bootB(scriptedB([]), { memory: { project, user } });
    // 无参数弹选单:show · forget · clear;打字 show 直接列
    await app.command("/memory");
    expect(app.dialogLines().map(plain).join("\n")).toContain("forget");
    app.dialogInput("\x1b");
    await app.command("/memory show");
    let d = doc(app);
    expect(d).toContain("Memory 2 entries");
    expect(d).toContain("likes short answers");
    await app.command("/memory forget 9");
    expect(doc(app)).toContain("no entry 9 (2 total)");
    await app.command("/memory forget 1");
    expect(doc(app)).toContain("removed:");
    expect(doc(app)).toContain("likes short answers");
    await app.command("/memory clear");
    d = doc(app);
    expect(d).toContain("cleared 1 memories");
    await app.command("/memory show");
    expect(doc(app)).toContain("no memories");
    app.stop();
  });
});

describe("槽命令的分支", () => {
  it("/preservation 三种输入;/approve 的 allow/deny/forget/outside 与用法;运行中拒绝", async () => {
    const { app, log } = bootB(
      scriptedB([
        { text: "Incomplete summary", toolCalls: [], stopReason: "length" },
        { text: "Earlier findings summarized.", toolCalls: [], stopReason: "end" },
      ]),
      {
        compactionName: "llm",
        compaction: { strategy: llmSummarize(), window: 100000, reserveTokens: 1000 },
      },
    );
    await app.command("/set preservation tokens 500");
    expect(doc(app)).toContain("preservation → tokens 500");
    expect(log.events.at(-1)).toMatchObject({
      slot: "preservation",
      value: "tokens 500",
    });
    log.append({ type: "user/message", at: "", text: "Keep the original task." });
    log.append({
      type: "assistant/message",
      at: "",
      text: "Older findings. ".repeat(500),
      toolCalls: [],
      stopReason: "end",
    });
    log.append({ type: "user/message", at: "", text: "Continue investigating." });
    log.append({
      type: "assistant/message",
      at: "",
      text: "More old findings. ".repeat(500),
      toolCalls: [],
      stopReason: "end",
    });
    log.append({ type: "user/message", at: "", text: "Keep this recent request verbatim." });
    const before = deriveMessages(log.events);
    await app.command("/compact");
    expect(doc(app)).toContain("Summary did not finish (length)");
    expect(deriveMessages(log.events)).toEqual(before);
    expect(log.events.some((e) => e.type === "compaction")).toBe(false);
    expect(log.events.filter((e) => e.type === "request")).toHaveLength(1);
    await app.command("/compact");
    const messages = deriveMessages(log.events);
    expect(
      messages.some((m) => contentText(m.content).includes("Earlier findings summarized.")),
    ).toBe(true);
    expect(messages.some((m) => m.content === "Keep this recent request verbatim.")).toBe(true);
    expect(messages.some((m) => contentText(m.content).includes("More old findings."))).toBe(false);
    expect(
      log.events.some(
        (e) => e.type === "assistant/message" && e.text.includes("More old findings."),
      ),
    ).toBe(true);
    await app.command("/set preservation ratio 0.3");
    expect(log.events.at(-1)).toMatchObject({ value: "ratio 0.3" });
    await app.command("/set preservation ratio 3");
    expect(doc(app)).toContain("ratio must be between 0 and 1");
    await app.command("/set preservation lots");
    expect(doc(app)).toContain("Usage: /set preservation tokens 20000 | ratio 0.3");
    await app.command("/set approve");
    // 无值:审批选单,模式、规则、cwd 之外
    const menu = app.dialogLines().map(plain).join("\n");
    expect(menu).toContain("policy");
    expect(menu).toContain("allow a rule");
    app.dialogInput("\x1b");
    await app.command("/set approve allow");
    expect(doc(app)).toContain("Usage: /set approve allow <rule>");
    await app.command("/set approve allow bash:git *");
    expect(doc(app)).toContain("approve → allow bash:git *");
    await app.command("/set approve deny bash:rm *");
    await app.command("/set approve outside allow");
    expect(doc(app)).toContain("approve → outside cwd allow");
    await app.command("/set approve outside sideways");
    expect(doc(app)).toContain("Usage: /set approve outside ask|allow|deny");
    await app.command("/set approve forget");
    expect(doc(app)).toContain("Usage: /set approve forget <rule>");
    await app.command("/set approve forget bash:git *");
    expect(doc(app)).toContain("approve → forget bash:git *");
    await app.command("/set approve bogus");
    await app.command("/inspect slots");
    const d = doc(app);
    expect(d).toContain("policy:");
    expect(d).toContain("bash:rm *");
    expect(d).not.toContain("allow bash:git *,");
    app.stop();
  });

  it("/toolprompts 内部编辑应用、取消与清空;reset;save 写回配置", async () => {
    const read = defineTool({
      name: "read",
      description: "guided read",
      parameters: Type.Object({ path: Type.String() }),
      async execute() {
        return textResult("");
      },
    });
    const { app, log } = bootB(scriptedB([]), { tools: [read], toolPrompts: { style: "brief" } });
    await app.command("/set toolprompts edit read");
    const before = log.events.length;
    app.dialogInput(" EDITED");
    expect(read.description).toBe("guided read");
    expect(log.events).toHaveLength(before);
    app.dialogInput("\t");
    app.dialogInput("\r");
    expect(read.description.endsWith("EDITED")).toBe(true);
    expect(doc(app)).toContain("toolPrompts → edit read");
    expect(log.events.at(-1)).toMatchObject({ slot: "toolPrompts", value: "brief, edited: read" });
    await app.command("/set toolprompts");
    expect(app.dialogLines().map(plain).join("\n")).toContain("edit");
    app.dialogInput("\x1b");
    await app.command("/inspect slots");
    expect(doc(app)).toContain("edited: read");
    await app.command("/set toolprompts save");
    const saved = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8")) as {
      toolPrompts?: { style: string; descriptions?: Record<string, string> };
    };
    expect(saved.toolPrompts?.style).toBe("brief");
    expect(saved.toolPrompts?.descriptions?.read?.endsWith("EDITED")).toBe(true);
    await app.command("/set toolprompts reset read");
    expect(read.description).not.toContain("EDITED");
    expect(doc(app)).toContain("toolPrompts → reset read");
    await app.command("/set toolprompts edit read");
    const afterReset = log.events.length;
    app.dialogInput("discard");
    app.dialogInput("\t");
    app.dialogInput("\t");
    app.dialogInput("\r");
    expect(log.events).toHaveLength(afterReset);
    await app.command("/set toolprompts edit read");
    app.dialogInput("\x15");
    app.dialogInput("\t");
    app.dialogInput("\r");
    expect(read.description).toBe("");
    await app.command("/set toolprompts edit");
    expect(doc(app)).toContain("no tool named ?");
    app.stop();
  });

  it("审批提示:选第三项进理由,退格与 Esc 返回;第二项放行后不再问;Esc 视为拒绝", async () => {
    const narrow = new ApprovalPrompt(
      { id: "narrow", name: "read", args: { path: "README.md" } },
      "Tool approval is enabled",
      () => {},
      () => {},
      () => 12,
    );
    const narrowLines = narrow.render(36).map(plain);
    expect(narrowLines.length).toBeLessThanOrEqual(12);
    expect(narrowLines.every((line) => line.length <= 36)).toBe(true);
    const options = narrowLines.join(" ").replace(/\s+/g, " ");
    expect(options).toContain("Allow once");
    expect(options).toContain("Allow this tool for this session");
    expect(options).toContain("Deny and tell the model why");
    expect(options).toContain("Esc");
    expect(options).toContain("Enter confirm");
    const { app } = bootB(
      scriptedB([
        {
          text: "",
          toolCalls: [
            { id: "c1", name: "echo", args: { text: "one" } },
            { id: "c2", name: "echo", args: { text: "two" } },
          ],
          stopReason: "tool",
        },
        { text: "done", toolCalls: [], stopReason: "end" },
      ]),
      { approve: "ask" },
    );
    const run = app.submit("go");
    for (let i = 0; i < 20 && app.approvalLines().length === 0; i++) await tick();
    expect(plain(app.approvalLines().join("\n"))).toContain("asked for every call");
    app.approvalInput("3");
    app.approvalInput("\r");
    app.approvalInput("a");
    app.approvalInput("b");
    app.approvalInput("\x7f");
    expect(plain(app.approvalLines().join("\n"))).toContain("reason: a");
    app.approvalInput("\x1b[200~\x1b[31m中文🙂\x1b[0m\x1b[201~");
    app.approvalInput("\x7f");
    expect(plain(app.approvalLines().join("\n"))).toContain("reason: a中文");
    app.approvalInput("\x1b");
    expect(plain(app.approvalLines().join("\n"))).toContain("Allow once");
    // 数字只选择,Enter 才执行;普通字母在审批选择阶段不生效。
    app.approvalInput("2");
    expect(plain(app.approvalLines().join("\n"))).toContain(
      "› 2. Allow this tool for this session",
    );
    app.approvalInput("\r");
    await run;
    const d = doc(app);
    expect(d).toContain("allowed echo (not asked again this session)");
    expect(d).toContain("done");
    app.stop();

    // 策略模式下“本次会话允许此工具”不覆盖工作目录之外的路径:第二个越界调用仍要问。
    const outsideRead = defineTool({
      name: "read",
      description: "read",
      parameters: Type.Object({ path: Type.String() }),
      async execute(args) {
        return textResult(`read:${args.path}`);
      },
    });
    const policy = bootB(
      scriptedB([
        {
          text: "",
          toolCalls: [{ id: "o1", name: "read", args: { path: "../one.txt" } }],
          stopReason: "tool",
        },
        {
          text: "",
          toolCalls: [{ id: "o2", name: "read", args: { path: "../two.txt" } }],
          stopReason: "tool",
        },
        { text: "finished", toolCalls: [], stopReason: "end" },
      ]),
      { approve: DEFAULT_APPROVAL, tools: [outsideRead] },
    );
    const outsideRun = policy.app.submit("go");
    const prompted = async () => {
      for (let i = 0; i < 40 && policy.app.approvalLines().length === 0; i++) await tick();
      return plain(policy.app.approvalLines().join("\n"));
    };
    expect(await prompted()).toContain("../one.txt");
    policy.app.approvalInput("2");
    policy.app.approvalInput("\r");
    expect(await prompted()).toContain("../two.txt");
    policy.app.approvalInput("\r");
    await outsideRun;
    expect(doc(policy.app)).toContain("finished");
    policy.app.stop();

    // 按命令前缀放行:同前缀不再问;别的命令和复合命令照样问;不写进 cfg 规则,/set approve 单列。
    const ran: string[] = [];
    const bashTool = defineTool({
      name: "bash",
      description: "run",
      parameters: Type.Object({ command: Type.String() }),
      async execute(args) {
        ran.push(args.command);
        return textResult("ran");
      },
    });
    const bashTurn = (id: string, command: string): AssistantTurn => ({
      text: "",
      toolCalls: [{ id, name: "bash", args: { command } }],
      stopReason: "tool",
    });
    const prefix = bootB(
      scriptedB([
        bashTurn("b1", "git status --short"),
        bashTurn("b2", "git status"),
        bashTurn("b3", "git status; rm -rf x"),
        // 改变显示顺序的格式字符在审批框里写成转义。
        bashTurn("b4", "git push \u202eorigin"),
        { text: "prefix done", toolCalls: [], stopReason: "end" },
        {
          text: "",
          toolCalls: [
            { id: "r1", name: "read", args: { path: "a.txt" } },
            { id: "r2", name: "bash", args: { command: "git status" } },
          ],
          stopReason: "tool",
        },
        { text: "readonly done", toolCalls: [], stopReason: "end" },
      ]),
      { approve: DEFAULT_APPROVAL, tools: [bashTool, outsideRead] },
    );
    const prefixRun = prefix.app.submit("go");
    const asked = async () => {
      for (let i = 0; i < 40 && prefix.app.approvalLines().length === 0; i++) await tick();
      return plain(prefix.app.approvalLines().join("\n"));
    };
    expect(await asked()).toContain("2. Allow `git status *` for this session");
    prefix.app.approvalInput("2");
    prefix.app.approvalInput("\r");
    expect(await asked()).toContain("git status; rm -rf x");
    prefix.app.approvalInput("\x1b");
    expect(await asked()).toContain("git push \\u202eorigin");
    prefix.app.approvalInput("\x1b");
    await prefixRun;
    expect(ran).toEqual(["git status --short", "git status"]);
    expect(doc(prefix.app)).toContain(
      "allowed bash (bash:git status * not asked again this session)",
    );
    await prefix.app.command("/set approve");
    prefix.app.dialogInput("7");
    prefix.app.dialogInput("\r");
    await vi.waitFor(() =>
      expect(plain(prefix.app.dialogLines().join("\n"))).toContain("session bash:git status *"),
    );
    prefix.app.dialogInput("\x1b");

    // readonly:读照常执行,改与命令不问直接拒,理由回喂模型。
    await prefix.app.command("/set approve readonly");
    await prefix.app.submit("look");
    expect(prefix.app.approvalLines()).toEqual([]);
    const results = prefix.log.events.filter((e) => e.type === "tool/result").slice(-2);
    expect(results.map((e) => e.type === "tool/result" && e.isError)).toEqual([false, true]);
    expect(contentText(results[1]?.type === "tool/result" ? results[1].content : "")).toContain(
      "read-only mode: bash runs only read-only commands",
    );
    expect(ran).toEqual(["git status --short", "git status"]);
    // 只读下加规则不悄悄换成 policy:模式不变,回显说明 allow 规则要切到 policy 才用。
    await prefix.app.command("/set approve allow bash:git log *");
    expect(doc(prefix.app)).toContain("rule added; still read-only, /set approve policy to use it");
    await prefix.app.command("/set approve");
    expect(plain(prefix.app.dialogLines().join("\n"))).toContain("now readonly");
    prefix.app.dialogInput("\x1b");
    prefix.app.stop();

    // 以 readonly 启动:配置里的 deny 规则照样生效,不退回内置缺省。
    const strict = bootB(
      scriptedB([
        {
          text: "",
          toolCalls: [{ id: "s1", name: "read", args: { path: "a.txt" } }],
          stopReason: "tool",
        },
        { text: "strict done", toolCalls: [], stopReason: "end" },
      ]),
      {
        approve: "readonly",
        approvalRules: { ...DEFAULT_APPROVAL, deny: ["read:a.txt"] },
        tools: [bashTool, outsideRead],
      },
    );
    await strict.app.submit("look");
    const denied = strict.log.events.filter((e) => e.type === "tool/result").at(-1);
    expect(denied?.type === "tool/result" && denied.isError).toBe(true);
    strict.app.stop();

    // 本项目总是放行:写进用户配置、按会话目录记;同目录的新会话不再问,别的目录与复合命令照样问;forget 删掉配置里的那条。
    const projectDir = testDirectory("clarook-project-approval-");
    const otherDir = testDirectory("clarook-project-approval-other-");
    const savedRules = () =>
      (
        JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8")) as {
          projectApproval?: Record<string, { allowPrefix: string[] }>;
        }
      ).projectApproval?.[projectTrustKey(projectDir)]?.allowPrefix;
    const session = (cwd: string, turns: AssistantTurn[]) => {
      const booted = bootB(
        scriptedB([...turns, { text: "end", toolCalls: [], stopReason: "end" }]),
        {
          approve: DEFAULT_APPROVAL,
          tools: [bashTool],
          cwd,
        },
      );
      const prompt = async () => {
        for (let i = 0; i < 40 && booted.app.approvalLines().length === 0; i++) await tick();
        return plain(booted.app.approvalLines().join("\n"));
      };
      return { ...booted, prompt };
    };
    ran.length = 0;
    const first = session(projectDir, [
      bashTurn("p1", "npm test -- a"),
      bashTurn("p2", "npm test"),
    ]);
    const firstRun = first.app.submit("go");
    expect(await first.prompt()).toContain("3. Always allow `npm test *` in this project");
    first.app.approvalInput("3");
    first.app.approvalInput("\r");
    await firstRun;
    expect(doc(first.app)).toContain("bash:npm test * saved for this project");
    expect(savedRules()).toEqual(["bash:npm test *"]);
    first.app.stop();
    // 旧版本存过、现在不再提供的前缀:配置照常读,放行时忽略,/set approve 列出并可删。
    const stored = JSON.parse(readFileSync(DEFAULT_CONFIG_PATH, "utf8"));
    stored.projectApproval[projectTrustKey(projectDir)].allowPrefix.push("bash:find *");
    writeFileSync(DEFAULT_CONFIG_PATH, JSON.stringify(stored));
    const again = session(projectDir, [
      bashTurn("n1", "npm test --watch"),
      bashTurn("n2", "npm test; rm -rf x"),
      bashTurn("n3", "find . -delete"),
    ]);
    const againRun = again.app.submit("go");
    expect(await again.prompt()).toContain("npm test; rm -rf x");
    again.app.approvalInput("\x1b");
    expect(await again.prompt()).toContain("find . -delete");
    again.app.approvalInput("\x1b");
    await againRun;
    await again.app.command("/set approve bogus");
    expect(doc(again.app)).toContain("ignored project rules bash:find *");
    await again.app.command("/set approve forget bash:find *");
    expect(savedRules()).toEqual(["bash:npm test *"]);
    await again.app.command("/set approve");
    again.app.dialogInput("7");
    again.app.dialogInput("\r");
    await vi.waitFor(() =>
      expect(plain(again.app.dialogLines().join("\n"))).toContain("project bash:npm test *"),
    );
    again.app.dialogInput("\x1b");
    await again.app.command("/set approve forget bash:npm test *");
    expect(savedRules()).toBeUndefined();
    again.app.stop();
    const elsewhere = session(otherDir, [bashTurn("o1", "npm test")]);
    const elsewhereRun = elsewhere.app.submit("go");
    expect(await elsewhere.prompt()).toContain("npm test");
    elsewhere.app.approvalInput("\x1b");
    await elsewhereRun;
    elsewhere.app.stop();
    expect(ran).toEqual(["npm test -- a", "npm test", "npm test --watch"]);
  });
});
