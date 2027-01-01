import { textResult } from "../src/tool-result.js";
// 命令的选单:次级选项不打字,选。每个命令无参数时弹选单,选中即落地;Esc 回去;
// 打字形态仍然认;帮助只列十四个命令;未知命令给去处。/tools 的开关真的改随请求发出的工具集。

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { COMMANDS } from "../cli/command-catalogue.js";
import { configureFileHistory, fileHistoryHook } from "../cli/file-history.js";
import { type InputRequest, parseInputForm } from "../cli/mcp/elicitation.js";
import { projectTrustKey } from "../cli/project-trust.js";
import { listSessions } from "../cli/sessions.js";
import { createShellTracker, trackShell } from "../cli/shell-changes.js";
import { createBashTool } from "../cli/tools/bash.js";
import { diffLines } from "../cli/tools/diff.js";
import { createEditTool, createWriteTool } from "../cli/tools/fs.js";
import { createTuiApp, type TuiApp, type TuiAppDeps } from "../cli/tui-app.js";
import type { SessionTarget } from "../cli/tui-context.js";
import { ListPicker } from "../cli/tui-list-picker.js";
import { visibleWidth } from "../cli/ui/index.js";
import { createCodemode } from "../src/codemode.js";
import { toolDefinitionTokens } from "../src/context.js";
import { history, setHistoryLabel } from "../src/history.js";
import { EventLog } from "../src/log.js";
import { composeContext } from "../src/messages.js";
import type { AssistantTurn, Provider, ToolDef } from "../src/provider.js";
import { sessionName } from "../src/session-name.js";
import { createToolSearch } from "../src/tool-discovery.js";
import { defineTool, type Tool } from "../src/tools.js";
import { tick, until } from "./helpers/async.js";
import { testImage } from "./helpers/image.js";
import { testDirectory } from "./helpers/setup.js";
import { dialogPages, inspectPage } from "./helpers/tui-app.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

const echo = defineTool({
  name: "echo",
  description: "Echo the text back.",
  parameters: Type.Object({ text: Type.String() }),
  async execute(a) {
    return textResult(a.text);
  },
});
const shout = defineTool({
  name: "shout",
  description: "Echo the text in capitals.",
  parameters: Type.Object({ text: Type.String() }),
  async execute(a) {
    return textResult(a.text.toUpperCase());
  },
});

function boot(over: Partial<TuiAppDeps> = {}, seen: ToolDef[][] = []) {
  const provider: Provider = {
    model: "m",
    async complete({ messages: _m }, tools): Promise<AssistantTurn> {
      seen.push(tools);
      return { text: "ok", toolCalls: [], stopReason: "end" };
    },
  };
  const term = new VirtualTerminal(110, 40);
  const app = createTuiApp({
    terminal: term,
    log: new EventLog(),
    provider,
    tools: [echo, shout],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "sys",
    onExit: () => {},
    ...over,
  });
  const doc = () => app.lines(110).map(stripAnsi).join("\n");
  const menu = () => app.dialogLines().map(stripAnsi).join("\n");
  return { app, term, doc, menu };
}

function routeLog(): EventLog {
  return EventLog.create([
    { type: "session/start", at: "t", model: "historical", system: "sys" },
    { type: "user/message", at: "t", text: "Shared question" },
    { type: "assistant/message", at: "t", text: "LEFT_ROUTE", toolCalls: [], stopReason: "end" },
    { type: "context/select", at: "t", target: 1 },
    { type: "assistant/message", at: "t", text: "RIGHT_ROUTE", toolCalls: [], stopReason: "end" },
  ]);
}

/** 用真实搜索框选原事件,再从真实动作菜单按标签选择。 */
async function routeAction(app: TuiApp, query: string, action: string): Promise<void> {
  await app.command("/session tree");
  app.dialogInput(query);
  app.dialogInput("\r");
  await tick();
  const menu = app.dialogLines().map(stripAnsi).join("\n");
  const row = menu
    .split("\n")
    .find((line) => line.includes(action))
    ?.match(/([1-9])\./)?.[1];
  if (!row) throw new Error(`History action missing: ${action}\n${menu}`);
  app.dialogInput(row);
  app.dialogInput("\r");
  await tick();
}

async function filterTree(app: TuiApp, mode: string): Promise<void> {
  await app.command("/session tree");
  app.dialogInput("Filter view");
  app.dialogInput("\r");
  await tick();
  const row = app
    .dialogLines()
    .map(stripAnsi)
    .find((line) => line.includes(mode))
    ?.match(/([1-4])\./)?.[1];
  if (!row) throw new Error(`History filter missing: ${mode}`);
  app.dialogInput(row);
  app.dialogInput("\r");
  await tick();
}

function deferredProvider() {
  let calls = 0;
  let signal: AbortSignal | undefined;
  let finish = (_turn?: AssistantTurn) => {};
  const provider: Provider = {
    model: "current-model",
    async complete(_input, _tools, options) {
      calls++;
      signal = options?.signal;
      return new Promise<AssistantTurn>((resolveTurn) => {
        finish = (turn) => resolveTurn(turn ?? { text: "", toolCalls: [], stopReason: "aborted" });
      });
    },
  };
  return {
    provider,
    calls: () => calls,
    aborted: () => signal?.aborted ?? false,
    finish: (turn?: AssistantTurn) => finish(turn),
  };
}

describe("命令选单", () => {
  it("历史树标签可跨路线搜索、修改和清除;半组可标记、只读禁改,原路线资格和运行资源保持", async () => {
    const log = routeLog();
    const seen: ToolDef[][] = [];
    const { app, doc, menu } = boot({ log, cwd: "/current-root", effort: "high" }, seen);
    const provider = app.agent.provider;
    const setup = app.setup();
    app.setDraft("Keep the draft");
    try {
      const label = `${"Shared label ".repeat(8)}FIND_LABEL_TAIL`;
      await routeAction(app, "Assistant LEFT_ROUTE", "Edit label");
      app.dialogInput(label);
      app.dialogInput("\t");
      app.dialogInput("\r");
      expect(history(log.events).label(2)).toBe(label);
      const labeled = [...log.events];
      await routeAction(app, "FIND_LABEL_TAIL", "Edit label");
      app.dialogInput("cancelled change");
      app.dialogInput("\x1b");
      expect(log.events).toEqual(labeled);
      await routeAction(app, "Assistant RIGHT_ROUTE", "Edit label");
      app.dialogInput(label);
      app.dialogInput("\t");
      app.dialogInput("\r");
      expect(history(log.events).label(4)).toBe(label);
      // 长标签末尾也能查到旁路;两个同名结果仍操作各自原节点。
      await app.command("/session tree");
      app.dialogInput("FIND_LABEL_TAIL");
      expect(menu()).toContain("1/2");
      expect(menu()).toContain("LEFT_ROUTE");
      app.dialogInput("\x1b");
      await routeAction(app, "Assistant LEFT_ROUTE", "Select route");
      await vi.waitFor(() =>
        expect(log.events.at(-1)).toMatchObject({ type: "context/select", target: 2 }),
      );
      expect(history(log.events).has(2)).toBe(true);
      expect(history(log.events).has(4)).toBe(false);
      await routeAction(app, "Assistant RIGHT_ROUTE", "Edit label");
      app.dialogInput("\x01");
      app.dialogInput("\x0b");
      app.dialogInput("\t");
      app.dialogInput("\r");
      expect(history(log.events).label(2)).toBe(label);
      expect(history(log.events).label(4)).toBeUndefined();
      const terminalControl = "\u001b]52;c;dGVzdA==\u0007";
      setHistoryLabel(log, 2, `Safe${terminalControl}`);
      const beforeViewing = [...log.events];
      await app.command("/session tree");
      expect(app.dialogLines().join("\n")).not.toContain(terminalControl);
      app.dialogInput("\x1b");
      await routeAction(app, "Assistant LEFT_ROUTE", "Edit label");
      expect(app.dialogLines().join("\n")).not.toContain(terminalControl);
      app.dialogInput("\t");
      app.dialogInput("\r");
      expect(log.events).toEqual(beforeViewing);
      expect(seen).toEqual([]);
      await routeAction(app, "Assistant RIGHT_ROUTE", "Summarize and switch");
      await vi.waitFor(() =>
        expect(log.events.at(-1)).toMatchObject({
          type: "context/branch",
          target: 4,
          summary: "ok",
        }),
      );
      const branch = log.events.at(-1);
      if (branch?.type !== "context/branch") throw new Error("missing branch summary");
      if (branch.request === undefined) throw new Error("missing branch-summary request");
      expect(log.events[branch.request]).toMatchObject({ reason: "branch-summary", tools: [] });
      expect(composeContext(log.events).messages.at(-1)).toMatchObject({
        role: "user",
        content: expect.stringContaining("ok"),
      });
      expect(seen).toEqual([[]]);
      await app.command("/session tree");
      expect(menu()).toContain("Conversation branch summary");
      app.dialogInput("\x1b");
      provider.wire = () => {
        throw new Error("Target cannot continue with current provider");
      };
      const beforeRejected = [...log.events];
      await routeAction(app, "Assistant LEFT_ROUTE", "Summarize and switch");
      expect(doc()).toContain("Target cannot continue with current provider");
      expect(log.events).toEqual(beforeRejected);
      expect(seen).toEqual([[]]);
      delete provider.wire;
      await routeAction(app, "Assistant LEFT_ROUTE", "Select route");
      const half = log.append({
        type: "assistant/message",
        at: "t",
        text: "HALF_EXCHANGE",
        toolCalls: [{ id: "pending", name: "echo", args: { text: "x" } }],
        stopReason: "tool",
      });
      const before = [...log.events];
      await app.command(`/session select ${half}`);
      expect(log.events).toEqual(before);
      expect(doc()).toContain("incomplete tool exchange");
      expect(log.events.filter((event) => event.type === "context/select").at(-1)).toMatchObject({
        target: 2,
      });
      await app.command("/session tree");
      app.dialogInput("HALF_EXCHANGE");
      app.dialogInput("\r");
      await tick();
      expect(menu()).not.toContain("Summarize and switch");
      app.dialogInput("\x1b");
      await routeAction(app, "HALF_EXCHANGE", "Edit label");
      app.dialogInput("Pending tool work");
      app.dialogInput("\t");
      app.dialogInput("\r");
      expect(history(log.events).label(half)).toBe("Pending tool work");
      const readOnly = boot({ log, readOnlyReason: "Review only" });
      const beforeReadOnly = [...log.events];
      try {
        await readOnly.app.command("/session tree");
        readOnly.app.dialogInput("HALF_EXCHANGE");
        readOnly.app.dialogInput("\r");
        await tick();
        expect(readOnly.menu()).toContain("Preview input");
        expect(readOnly.menu()).not.toContain("Edit label");
        expect(readOnly.menu()).not.toContain("Summarize and switch");
        expect(log.events).toEqual(beforeReadOnly);
      } finally {
        readOnly.app.stop();
      }
      expect(app.agent.provider).toBe(provider);
      expect(app.agent.effort).toBe("high");
      expect(app.agent.tools.map((tool) => tool.name)).toEqual(["echo", "shout"]);
      expect(app.setup()).toEqual(setup);
      expect(app.draft()).toBe("Keep the draft");
      expect(seen).toEqual([[]]);
    } finally {
      app.stop();
    }
    const filteredLog = routeLog();
    filteredLog.append({ type: "user/message", at: "t", text: "BRANCH_USER" });
    filteredLog.append({
      type: "assistant/message",
      at: "t",
      text: "TOOL_PARENT",
      toolCalls: [{ id: "result", name: "echo", args: { text: "x" } }],
      stopReason: "tool",
    });
    const result = filteredLog.append({
      type: "tool/result",
      at: "t",
      callEvent: 6,
      callId: "result",
      name: "echo",
      content: "RESULT_ONLY",
      isError: false,
    });
    const descendant = filteredLog.append({
      type: "user/message",
      at: "t",
      text: "AFTER_TOOL_USER",
    });
    const incomplete = filteredLog.append({
      type: "assistant/message",
      at: "t",
      text: "UNKNOWN_PARENT",
      toolCalls: [{ id: "unknown", name: "echo", args: {} }],
      stopReason: "tool",
    });
    filteredLog.append({
      type: "tool/unresolved",
      at: "t",
      callEvent: incomplete,
      callId: "unknown",
      name: "echo",
      content: "unknown",
    });
    filteredLog.append({ type: "user/message", at: "t", text: "AFTER_UNKNOWN_USER" });
    const shell = {
      type: "user/shell",
      at: "t",
      id: "shell",
      command: "INCLUDED_SHELL",
      cwd: "/tmp",
      content: "ok",
      excludeFromContext: false,
      isError: false,
      status: "done",
    } as const;
    filteredLog.append(shell);
    filteredLog.append({
      ...shell,
      id: "local",
      command: "EXCLUDED_SHELL",
      excludeFromContext: true,
    });
    const request = filteredLog.append({
      type: "request",
      at: "t",
      model: "m",
      reason: "branch-summary",
      tools: [],
      messages: 1,
      estimatedTokens: 1,
    });
    filteredLog.append({
      type: "context/branch",
      at: "t",
      target: 2,
      request,
      summary: "SYNTHETIC_ONLY",
      source: { position: 12 },
    });
    setHistoryLabel(filteredLog, 2, "Pinned left");
    setHistoryLabel(filteredLog, result, "Pinned result");
    setHistoryLabel(filteredLog, incomplete, "Pinned incomplete");
    setHistoryLabel(filteredLog, 6, "Cleared parent");
    setHistoryLabel(filteredLog, 6, "");
    const filteredCalls: ToolDef[][] = [];
    const filtered = boot({ log: filteredLog }, filteredCalls);
    const beforeFilters = [...filteredLog.events];
    try {
      await filterTree(filtered.app, "User messages");
      expect(filtered.menu()).toContain("Session tree · User messages");
      expect(filtered.menu()).toContain("1/6");
      for (const text of ["BRANCH_USER", "AFTER_TOOL_USER", "AFTER_UNKNOWN_USER", "INCLUDED_SHELL"])
        expect(filtered.menu()).toContain(text);
      for (const text of [
        "LEFT_ROUTE",
        "UNKNOWN_PARENT",
        "Conversation branch summary",
        "EXCLUDED_SHELL",
      ])
        expect(filtered.menu()).not.toContain(text);
      filtered.app.dialogInput("\x1b");
      // 空闲且输入为空:连按两次 Esc 打开会话树;输入里有字时不开。
      const escTwice = () => {
        filtered.term.feed("\x1b");
        filtered.term.feed("\x1b");
      };
      filtered.app.setDraft("draft");
      escTwice();
      expect(filtered.menu()).toBe("");
      filtered.app.setDraft("");
      escTwice();
      expect(filtered.menu()).toContain("Session tree · All nodes");
      filtered.app.dialogInput("echo result");
      expect(filtered.menu()).toContain("RESULT_ONLY");
      expect(filtered.menu()).toContain("echo result · unknown");
      filtered.app.dialogInput("\x1b");
      await filterTree(filtered.app, "Without tool results");
      filtered.app.dialogInput("echo result");
      expect(filtered.menu()).not.toContain("RESULT_ONLY");
      expect(filtered.menu()).not.toContain("echo result · unknown");
      filtered.app.dialogInput("\x1b");
      await filterTree(filtered.app, "Without tool results");
      filtered.app.dialogInput("AFTER_TOOL_USER");
      expect(filtered.menu()).toContain(`source event #${descendant}`);
      filtered.app.dialogInput("\r");
      await tick();
      expect(filtered.menu()).toContain("Select route");
      filtered.app.dialogInput("2");
      filtered.app.dialogInput("\r");
      await tick();
      expect(filtered.menu()).toContain(`Source event #${descendant}`);
      filtered.app.dialogInput("\x1b");
      await filterTree(filtered.app, "Labeled nodes");
      expect(filtered.menu()).toContain("1/4");
      expect(filtered.menu()).toContain("Pinned left");
      expect(filtered.menu()).toContain("Pinned result");
      expect(filtered.menu()).toContain("Pinned incomplete");
      expect(filtered.menu()).not.toContain("Cleared parent");
      filtered.app.dialogInput("Pinned incomplete");
      filtered.app.dialogInput("\r");
      await tick();
      expect(filtered.menu()).toContain("incomplete tool exchange");
      expect(filtered.menu()).not.toContain("Select route");
      expect(filtered.menu()).not.toContain("Summarize and switch");
      filtered.app.dialogInput("\x1b");
      await filterTree(filtered.app, "Labeled nodes");
      filtered.app.dialogInput("Filter view");
      filtered.app.dialogInput("\r");
      await tick();
      filtered.app.dialogInput("\x1b");
      await tick();
      expect(filtered.menu()).toContain("Session tree · Labeled nodes");
      expect(filteredLog.events).toEqual(beforeFilters);
      expect(filteredCalls).toEqual([]);
    } finally {
      filtered.app.stop();
    }
  });

  it("选路后对话只剩当前路线,离开的收成一行;续写、换回、重开都一致,折叠与请求选择跟着走", async () => {
    const log = new EventLog();
    const { app, doc, term } = boot({ log });
    const route = (view = doc()) =>
      view
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^(› (one|two|three|four)|· \d+ messages? on )/.test(line));
    /** 重开同一份日志,画面里的路线应当相同。 */
    const reopened = () => {
      const again = boot({ log: EventLog.create([...log.events]) });
      try {
        return route(again.doc());
      } finally {
        again.app.stop();
      }
    };
    const answers = () =>
      log.events.flatMap((event, index) => (event.type === "assistant/message" ? [index] : []));
    try {
      for (const text of ["one", "two", "three"]) await app.submit(text);
      const [first, , third] = answers();
      await app.command("/nosuch");
      expect(doc()).toContain("/nosuch");
      await app.command(`/session select ${first}`);
      const away = "· 4 messages on other routes · /session tree to switch back";
      expect(route()).toEqual(["› one", away]);
      expect(reopened()).toEqual(route());
      // 在离开的那段里敲过的命令,回执也不留下。
      expect(doc()).not.toContain("/nosuch");
      await app.submit("four");
      expect(route()).toEqual(["› one", away, "› four"]);
      expect(reopened()).toEqual(route());
      // 请求选择只走当前路线:两步,编号仍是会话里的编号。
      term.feed("\x1b[5;2~");
      expect(doc()).toContain("request 2/2");
      expect(doc()).toContain("› #4");
      term.feed("\x1b[5;2~");
      expect(doc()).toContain("› #1");
      term.feed("\x1b");
      // 换回去:离开前的内容都在,后来那段收成一行。
      await app.command(`/session select ${third}`);
      const back = "· 2 messages on other routes · /session tree to switch back";
      expect(route()).toEqual(["› one", "› two", "› three", back]);
      expect(doc()).toContain("/nosuch");
      expect(reopened()).toEqual(route());
      // 内核、扩展与 RPC 都只写这一条事实:界面从事实重画,不靠命令。
      log.append({ type: "context/select", at: "t", target: first as number });
      expect(route()).toEqual([
        "› one",
        "· 6 messages on other routes · /session tree to switch back",
      ]);
      // 扩展插进来的消息也是单独的一条,离开它就不再显示。
      await app.command(`/session select ${third}`);
      log.append({
        type: "custom/message",
        at: "t",
        inputId: "i",
        source: "ext",
        customType: "note",
        text: "EXTENSION_NOTE",
        display: true,
      });
      expect(doc()).toContain("EXTENSION_NOTE");
      await app.command(`/session select ${third}`);
      expect(doc()).not.toContain("EXTENSION_NOTE");
      const again = boot({ log: EventLog.create([...log.events]) });
      expect(again.doc()).not.toContain("EXTENSION_NOTE");
      again.app.stop();
      // 带摘要换路线:摘要之前写明离开了几条。
      await app.command(`/session select ${third}`);
      await app.agent.summarizeHistory(first as number);
      expect(doc()).toContain("Conversation branch summary");
      expect(route()).toEqual([
        "› one",
        "· 7 messages on other routes · /session tree to switch back",
      ]);
      expect(reopened()).toEqual(route());
    } finally {
      app.stop();
    }
  });

  it("改旧消息再发:退回到它之前,原话与图片回到输入框,有草稿先问;再发的请求里没有旧消息与它之后的内容", async () => {
    const sent: string[] = [];
    const root = testDirectory("resend-");
    writeFileSync(join(root, "a.txt"), "ATTACHED");
    writeFileSync(join(root, "pic.png"), Buffer.from(testImage.data, "base64"));
    const log = new EventLog();
    const { app, doc, menu, term } = boot({
      log,
      cwd: root,
      readClipboard: async () => ({ image: testImage }),
      provider: {
        model: "m",
        async complete({ messages }) {
          sent.push(JSON.stringify(messages));
          return { text: "ok", toolCalls: [], stopReason: "end" };
        },
      },
    });
    try {
      app.setDraft("FIRST @a.txt @pic.png");
      term.feed("\x16"); // Ctrl+V:粘贴一张图
      await until(() => /1 image|\[image/i.test(doc()));
      term.feed("\r");
      await until(() => sent.length === 1 && !app.agent.running);
      await app.submit("SECOND");
      await app.submit("THIRD");
      app.setDraft("half a thought");
      await routeAction(app, "User SECOND", "Edit and resend");
      expect(menu()).toContain("Replace the current draft?");
      app.dialogInput("\x1b");
      await tick();
      expect(app.draft()).toBe("half a thought");
      expect(log.events.some((event) => event.type === "context/select")).toBe(false);
      app.setDraft("");
      await routeAction(app, "User SECOND", "Edit and resend");
      expect(app.draft()).toBe("SECOND");
      expect(doc()).not.toContain("› THIRD");
      app.setDraft("SECOND, changed");
      term.feed("\r");
      await until(() => sent.length === 4 && !app.agent.running);
      expect(sent[3]).toContain("FIRST");
      expect(sent[3]).toContain("SECOND, changed");
      expect(sent[3]?.match(/SECOND/g)).toHaveLength(1);
      expect(sent[3]).not.toContain("THIRD");
      // 当时按文字发的 ! 消息,再发仍是文字,不执行。
      await app.submit("!touch ran", { asText: true });
      await routeAction(app, "User !touch ran", "Edit and resend");
      expect(app.draft()).toBe("!touch ran");
      term.feed("\r");
      await until(() => sent.length === 6 && !app.agent.running);
      expect(sent[5]).toContain("!touch ran");
      expect(existsSync(join(root, "ran"))).toBe(false);
      // 第一条消息也能改;附件去掉正文只留引用,图片跟着回来;引用的图片文件没了,用消息里的那张。
      rmSync(join(root, "pic.png"));
      await routeAction(app, "User FIRST", "Edit and resend");
      expect(app.draft()).toBe("FIRST @a.txt @pic.png");
      term.feed("\r");
      await until(() => sent.length === 7 && !app.agent.running);
      expect(sent[6]?.match(/ATTACHED/g)).toHaveLength(1);
      expect(sent[6]).not.toContain("SECOND");
      expect(
        log.events.flatMap((e) => (e.type === "user/message" ? [e.images?.length ?? 0] : [])),
      ).toEqual([2, 0, 0, 0, 0, 0, 2]);
    } finally {
      app.stop();
    }
  });

  it("运行中树预览不写事实也不停止;Stop and switch等待延迟收尾,保当前资源和暂停输入", async () => {
    const log = routeLog();
    const deferred = deferredProvider();
    let vetoSelect = true;
    let vetoSummary = true;
    const { app, menu, term } = boot({
      log,
      provider: deferred.provider,
      cwd: "/current-root",
      effort: "high",
      beforeOperationHandlers: [
        {
          source: "route-check",
          handler: (event) => ({
            action:
              (event.action === "select" && vetoSelect) ||
              (event.action === "summarize" && vetoSummary)
                ? "veto"
                : "continue",
          }),
        },
      ],
    });
    const setup = app.setup();
    const running = app.submit("Active request");
    try {
      await vi.waitFor(() => expect(deferred.calls()).toBe(1));
      await app.command("/session tree");
      app.dialogInput("Assistant LEFT_ROUTE");
      app.dialogInput("\r");
      await tick();
      expect(menu()).not.toContain("Summarize and switch");
      app.dialogInput("\x1b");
      const before = [...log.events];
      await routeAction(app, "Assistant LEFT_ROUTE", "Preview input");
      expect(menu()).toContain("Route input preview");
      expect(menu()).toContain("LEFT_ROUTE");
      expect(menu()).not.toContain("RIGHT_ROUTE");
      expect(log.events).toEqual(before);
      expect(deferred.aborted()).toBe(false);
      expect(app.agent.running).toBe(true);
      expect(deferred.calls()).toBe(1);
      app.dialogInput("\x1b");
      await routeAction(app, "Assistant LEFT_ROUTE", "Edit label");
      app.dialogInput("Wait for idle");
      app.dialogInput("\t");
      app.dialogInput("\r");
      expect(menu()).toContain("Cannot apply while running");
      expect(log.events).toEqual(before);
      expect(deferred.aborted()).toBe(false);
      app.dialogInput("\x1b");
      app.agent.enqueue("Pending stays paused", { deliverAs: "followUp" });
      await routeAction(app, "Assistant LEFT_ROUTE", "Stop and switch");
      expect(deferred.aborted()).toBe(true);
      expect(app.agent.running).toBe(true);
      expect(log.events.filter((event) => event.type === "context/select")).toHaveLength(1);
      deferred.finish();
      await running;
      await vi.waitFor(() => expect(app.work.preparing).toBe(false));
      expect(log.events.filter((event) => event.type === "context/select")).toHaveLength(1);
      expect(log.events.some((event) => event.type === "session/interrupt")).toBe(true);
      expect(deferred.calls()).toBe(1);
      vetoSelect = false;
      await app.command("/session select 2");
      await vi.waitFor(() =>
        expect(log.events.at(-1)).toMatchObject({ type: "context/select", target: 2 }),
      );
      expect(app.agent.pending).toMatchObject([{ text: "Pending stays paused", paused: true }]);
      expect(app.agent.provider).toBe(deferred.provider);
      expect(app.agent.effort).toBe("high");
      expect(app.agent.tools.map((tool) => tool.name)).toEqual(["echo", "shout"]);
      expect(app.setup()).toEqual(setup);
      expect(deferred.calls()).toBe(1);
      await routeAction(app, "Assistant RIGHT_ROUTE", "Summarize and switch");
      await vi.waitFor(() => expect(app.work.preparing).toBe(false));
      expect(deferred.calls()).toBe(1);
      expect(log.events.some((event) => event.type === "context/branch")).toBe(false);
      vetoSummary = false;
      await routeAction(app, "Assistant RIGHT_ROUTE", "Summarize and switch");
      await vi.waitFor(() => expect(deferred.calls()).toBe(2));
      expect(app.agent.running).toBe(true);
      expect(app.lines(110).map(stripAnsi).join("\n")).toContain("Summarizing departing route");
      term.feed("\x1b");
      expect(deferred.aborted()).toBe(true);
      deferred.finish();
      await app.agent.waitForIdle();
      await tick();
      expect(log.events.some((event) => event.type === "context/branch")).toBe(false);
      expect(history(log.events).has(2)).toBe(true);
      expect(app.agent.pending).toMatchObject([{ text: "Pending stays paused", paused: true }]);
    } finally {
      deferred.finish();
      await running;
      app.stop();
    }
  });

  it("直接Stop and switch等待时宿主关闭,迟到收尾不能再记录选择", async () => {
    const log = routeLog();
    const deferred = deferredProvider();
    const { app } = boot({ log, provider: deferred.provider });
    const running = app.submit("Active request");
    try {
      await vi.waitFor(() => expect(deferred.calls()).toBe(1));
      const changing = app.command("/session stop-and-switch 2");
      await tick();
      expect(deferred.aborted()).toBe(true);
      expect(log.events.filter((event) => event.type === "context/select")).toHaveLength(1);
      app.stop();
      deferred.finish();
      await Promise.all([running, changing]);
      expect(log.events.filter((event) => event.type === "context/select")).toHaveLength(1);
      expect(deferred.calls()).toBe(1);
    } finally {
      deferred.finish();
      await running;
      app.stop();
    }
    const summaryLog = routeLog();
    const late = deferredProvider();
    const summary = boot({ log: summaryLog, provider: late.provider });
    try {
      await routeAction(summary.app, "Assistant LEFT_ROUTE", "Summarize and switch");
      await vi.waitFor(() => expect(late.calls()).toBe(1));
      summary.app.stop();
      late.finish({ text: "LATE_BRANCH_SUMMARY", toolCalls: [], stopReason: "end" });
      await expect(summary.app.agent.waitForIdle()).rejects.toThrow("The session changed");
      await tick();
      expect(summaryLog.events.some((event) => event.type === "context/branch")).toBe(false);
      expect(history(summaryLog.events).has(4)).toBe(true);
    } finally {
      late.finish();
      await summary.app.agent.waitForIdle();
      summary.app.stop();
    }
  });

  it("/diff 列会话前对现在的改动;/files 与树菜单恢复文件:空输入框预填给模型的说明,有草稿时不覆盖只提示", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-files-"));
    try {
      const log = new EventLog(join(dir, "s.jsonl"));
      const hook = fileHistoryHook(log);
      const signal = new AbortController().signal;
      const reset = () => writeFileSync(join(dir, "a.txt"), "before");
      reset();
      log.append({ type: "session/start", at: "t", model: "m", system: "sys" });
      log.append({ type: "user/message", at: "t", text: "change files" });
      await createEditTool(dir, { beforeWrite: hook }).execute(
        { path: "a.txt", edits: [{ oldText: "before", newText: "after" }] },
        { signal },
      );
      const created = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
      await createWriteTool(dir, { beforeWrite: hook }).execute(
        { path: "b.txt", content: created },
        { signal },
      );
      // 500 行的文件改一行:页面给的是这一行的增删,不是整份替换。
      const big = Array.from({ length: 500 }, (_, i) => `row ${i}\n`).join("");
      writeFileSync(join(dir, "c.txt"), big);
      await createEditTool(dir, { beforeWrite: hook }).execute(
        { path: "c.txt", edits: [{ oldText: "row 250\n", newText: "ROW 250 changed\n" }] },
        { signal },
      );
      log.append({
        type: "assistant/message",
        at: "t",
        text: "done",
        toolCalls: [],
        stopReason: "end",
      });
      const { app, doc, menu, term } = boot({ log, cwd: dir });
      const pick = async (row: string) => {
        app.dialogInput(row);
        app.dialogInput("\r");
        await tick();
      };

      // /diff:会话前对现在,每个文件的计数等于 diffLines;总数是各文件之和。
      const count = (before: string, after: string) => {
        const lines = diffLines(before, after);
        return [
          lines.filter((l) => l.kind === "+").length,
          lines.filter((l) => l.kind === "-").length,
        ];
      };
      const expected = [
        ["a.txt", ...count("before", "after")],
        ["b.txt", ...count("", created)],
        ["c.txt", 1, 1],
      ] as const;
      term.resize(110, 120);
      await app.command("/diff");
      const page = menu().split("\n");
      const heads = page.filter((line) => /^ [abc]\.txt {2}\+/.test(line));
      expect(heads).toEqual(expected.map(([path, plus, minus]) => ` ${path}  +${plus} −${minus}`));
      const sum = (k: 1 | 2) => expected.reduce((total, row) => total + Number(row[k]), 0);
      expect(page[2]).toBe(` 3 files · +${sum(1)} −${sum(2)}`);
      // 删行写旧行号,增行与上下文写新行号;文件之间空一行。
      const change = page.findIndex((line) => /^ +251 - row 250$/.test(line));
      expect(page.slice(change - 1, change + 3).map((line) => line.trim())).toEqual([
        "250   row 249",
        "251 - row 250",
        "251 + ROW 250 changed",
        "252   row 251",
      ]);
      expect(page[page.indexOf(heads[2] ?? "") - 1]?.trim()).toBe("");
      app.dialogInput("\x1b");

      // 改回原样的文件不列;60×20 下不超宽,PgDn 翻到最后一个文件,Esc 回到输入框。
      writeFileSync(join(dir, "c.txt"), big);
      term.resize(60, 20);
      await app.command("/diff");
      expect(menu()).toContain("2 files");
      expect(menu()).not.toContain("c.txt");
      expect(menu()).not.toContain("restores a file.");
      for (let i = 0; i < 3; i++) app.dialogInput("\x1b[6~");
      expect(menu()).toContain("line 29");
      expect(menu().replace(/\s+/g, " ")).toContain("restores a file.");
      for (const line of app.dialogLines()) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
      app.dialogInput("\x1b");
      expect(app.dialogLines()).toEqual([]);
      term.resize(110, 40);

      // 还没有可撤销的恢复:撤销不占编号,说明写在正文里。
      await app.command("/files");
      expect(menu()).toContain("Restore files to here · 3 files: a.txt, b.txt, c.txt");
      expect(menu()).not.toContain("Undo last restore");
      expect(menu().replace(/\s+/g, " ")).toContain("No restore to undo yet.");
      await pick("1");
      // 说明与文件清单是正文:只有两个选项编号、计数。
      expect(menu()).toContain("Only write and edit changes are restored.");
      expect(menu()).toContain("b.txt · created");
      expect(menu()).toContain("1/2 · ↑↓ or 1–2 choose");
      await pick("1");
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("before");
      expect(existsSync(join(dir, "b.txt"))).toBe(false);
      expect(app.draft()).toBe(
        'Files were restored to before "change files": a.txt, b.txt. Re-read them before editing.',
      );
      // 说明没改过时敲 / 是要运行命令:换掉说明,不接在后面当消息发出去;改过的草稿照旧接着写。
      const offered = app.draft();
      term.feed("/");
      expect(app.draft()).toBe("/");
      // 没有 Kitty 协议的终端把 Shift+1 发成转义序列;粘贴的命令也一样。
      for (const [typed, draft] of [
        ["\x1b[27;2;33~", "!"],
        ["\x1b[200~/diff\x1b[201~", "/diff"],
      ] as const) {
        app.setDraft(offered);
        term.feed(typed);
        expect(app.draft()).toBe(draft);
      }
      app.setDraft(`${offered} See a`);
      term.feed("/");
      expect(app.draft()).toBe(`${offered} See a/`);
      app.setDraft("");
      // 进 Shell 时也一样:说明不能变成命令的正文。
      app.setDraft(offered);
      await app.command("/shell");
      expect(app.draft()).toBe("!");
      app.setDraft("");
      expect(doc()).toContain("Restored 2 files. /files → Undo last restore puts them back.");

      // 撤销后从树菜单再恢复一次;草稿不空,说明只显示不覆盖。
      await app.command("/files");
      await pick("1");
      await pick("1");
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("after");
      app.setDraft("my own draft");
      await routeAction(app, "User · change files", "Restore files");
      await pick("1");
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("before");
      expect(app.draft()).toBe("my own draft");
      expect(doc()).toContain(
        'Draft kept. To tell the model, send: Files were restored to before "change files"',
      );
      expect(log.events.filter((e) => e.type === "user/message")).toHaveLength(1);

      // 恢复之后两个文件都被别处改过:撤销确认框的光标在 Cancel 上,直接回车不覆盖。
      writeFileSync(join(dir, "a.txt"), "user");
      writeFileSync(join(dir, "b.txt"), "user");
      await app.command("/files");
      await pick("1");
      expect(menu()).toContain("Overwrite all, including changed files");
      expect(menu()).toContain("a.txt · modified · changed since the restore");
      // 破坏性确认不绕回:光标已在 Cancel 上,再按 Down 仍停在 Cancel。
      app.dialogInput("\x1b[B");
      app.dialogInput("\r");
      await tick();
      expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("user");
      expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("user");
      // 普通选单仍然首尾相接:第一行往上跳到最后一组。
      await app.command("/files");
      app.dialogInput("\x1b[A");
      const lastGroup = menu()
        .split("\n")
        .find((line) => line.includes("User · change files"));
      expect(lastGroup).toContain("›");
      app.dialogInput("\x1b");
      app.stop();
      log.recording?.dispose();

      // 项目外的文件:放不下时先单独列全;确认时排在最前、写明在外面,直接回车不恢复,多按一下照样恢复。
      const away = join(dir, "away");
      const inner = join(dir, "inner");
      mkdirSync(away);
      mkdirSync(inner);
      const outLog = new EventLog(join(dir, "outside.jsonl"));
      const write = createWriteTool(inner, { beforeWrite: fileHistoryHook(outLog) });
      const outside = ["1", "2", "3", "4", "5", "6"].map((n) => join(away, `${n}.txt`));
      for (const path of [join(inner, "in.txt"), ...outside])
        await write.execute({ path, content: "new" }, { signal });
      const out = boot({ log: outLog, cwd: inner });
      const answer = async (key: string) => {
        out.app.dialogInput(key);
        await tick();
      };
      out.term.resize(110, 20);
      await out.app.command("/files");
      await answer("\r");
      expect(out.menu()).toContain("6 files outside the project");
      expect(out.menu()).toContain("6.txt");
      await answer("\r");
      await answer("\r");
      expect(outside.every((path) => existsSync(path))).toBe(true);
      out.term.resize(110, 40);
      await out.app.command("/files");
      await answer("\r");
      const listed = out.menu();
      expect(listed.replace(/\s+/g, " ")).toContain("1.txt · outside the project · created");
      expect(listed.indexOf("6.txt")).toBeLessThan(listed.indexOf("in.txt"));
      await answer("1");
      await answer("\r");
      expect(outside.some((path) => existsSync(path))).toBe(false);
      out.app.stop();
      outLog.recording?.dispose();

      // 原本就有的空文件:写进两行就是两行新增,没有删除。
      const emptyLog = new EventLog(join(dir, "empty.jsonl"));
      writeFileSync(join(dir, "empty.txt"), "");
      await createWriteTool(dir, { beforeWrite: fileHistoryHook(emptyLog) }).execute(
        { path: "empty.txt", content: "one\ntwo\n" },
        { signal },
      );
      const empty = boot({ log: emptyLog, cwd: dir });
      await empty.app.command("/diff");
      expect(empty.menu()).toContain("empty.txt  +2 −0");
      rmSync(join(dir, "empty.txt"));
      await empty.app.command("/diff");
      expect(empty.menu()).toContain("empty.txt  +0 −0");
      empty.app.stop();
      emptyLog.recording?.dispose();

      // 文件历史关着:写入不记,/diff 什么都不列,说怎么打开。
      const offLog = new EventLog(join(dir, "off.jsonl"));
      configureFileHistory(offLog, false);
      await createWriteTool(dir, { beforeWrite: fileHistoryHook(offLog) }).execute(
        { path: "d.txt", content: "x\n" },
        { signal },
      );
      const off = boot({ log: offLog, cwd: dir });
      await off.app.command("/diff");
      expect(off.menu()).toContain(
        "No file changes recorded in this session. File history is off; turn on fileHistory in /settings.",
      );
      expect(off.menu().replace(/\s+/g, " ")).toContain(
        "Changes made by shell commands are not included; Tab shows the working tree",
      );
      off.app.stop();
      offLog.recording?.dispose();

      // shell 命令运行期间变了的文件:在记时不写“不在这里”,行尾说明来源;没在记时写原因。
      const repo = join(dir, "repo");
      execFileSync("git", ["init", "-q", repo]);
      const shellLog = new EventLog(join(dir, "shell.jsonl"));
      const trust = { trust: true, trustRoot: projectTrustKey(repo) };
      const tracker = createShellTracker({ log: shellLog, cwd: repo, trust });
      const bash = trackShell(createBashTool({ cwd: repo }), tracker);
      await bash.execute({ command: "echo one > e.txt" }, { signal });
      const shell = boot({ log: shellLog, cwd: repo, projectTrust: trust });
      await shell.app.command("/diff");
      expect(shell.menu()).toContain("e.txt  +1 −0 · changed while bash ran");
      expect(shell.menu()).not.toContain("not included");
      shell.app.dialogInput("\t");
      await vi.waitFor(() => expect(shell.menu()).toMatch(/e\.txt {2}\+1 −0 · this session/));
      shell.app.dialogInput("\x1b");
      await shell.app.command("/files");
      shell.app.dialogInput("1");
      shell.app.dialogInput("\r");
      await tick();
      expect(shell.menu()).toContain("will be deleted · changed while bash ran");
      shell.app.dialogInput("\r");
      await tick();
      expect(existsSync(join(repo, "e.txt"))).toBe(false);
      shell.app.stop();
      const distrusted = boot({ log: shellLog, cwd: repo, projectTrust: { trust: false } });
      await distrusted.app.command("/diff");
      expect(distrusted.menu().replace(/\s+/g, " ")).toContain(
        "Changes made by shell commands are not included; Tab shows the working tree from git. Git runs only in trusted projects.",
      );
      distrusted.app.stop();
      shellLog.recording?.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("帮助列出内置命令,按组;未知命令说去哪找", async () => {
    const { app, term, doc, menu } = boot();
    term.resize(80, 24);
    const before = doc();
    await app.command("/help");
    // 独立的一页,停在第一屏:常用命令看得见,对话里不多东西。
    expect(menu()).toContain("Esc back");
    for (const name of ["settings", "model", "diff", "compact"])
      expect(menu()).toContain(`/${name} `);
    expect(menu()).not.toMatch(/\/(llama|resources|reload|mcp) /);
    const d = dialogPages(app);
    app.dialogInput("\x1b");
    expect(doc()).toBe(before);
    for (const command of COMMANDS) expect(d).toContain(`/${command.name}`);
    expect(d).toMatch(/\n\s*\n Keys\n/);
    expect(d).toContain("!!command");
    expect(d).not.toContain("/toolprompts");
    expect(d).not.toContain("/approve");
    await app.command("/approve ask");
    expect(doc()).toContain("✗ unknown command /approve");
    for (const name of ["usage", "cost"]) {
      await app.command(`/${name}`);
      expect(doc()).toContain(`unknown command /${name}  here: /inspect usage`);
    }
    app.stop();
  });

  it("/trust 在模型运行时拒绝,停下后才去重载;未受信目录不再叫人退出重开", async () => {
    const targets: SessionTarget[] = [];
    const slow = deferredProvider();
    const { app, doc } = boot({
      provider: slow.provider,
      cwd: testDirectory("trust-"),
      switchSession: (target) => {
        targets.push(target);
      },
    });
    const running = app.submit("work");
    await until(() => slow.calls() === 1);
    await app.command("/trust");
    expect(targets).toEqual([]);
    expect(doc()).toContain("✗ cannot trust this folder while running");
    slow.finish({ text: "ok", toolCalls: [], stopReason: "end" });
    await running;
    await app.command("/trust");
    expect(targets).toEqual([{ kind: "reload", trust: true }]);
    app.stop();
  });

  it("/inspect 弹分区选单,行注带数量;选 usage 开概览页,对话不变;选 requests 开请求页;Esc 回去", async () => {
    const sessionsDir = testDirectory("usage-");
    const at = new Date().toISOString();
    writeFileSync(
      join(sessionsDir, "a.jsonl"),
      [
        { type: "session/start", at, model: "old", system: "s" },
        {
          type: "request",
          at,
          provider: "p",
          model: "old",
          messages: 1,
          tools: [],
          reason: "turn",
        },
        { type: "request/usage", at, request: 1, usage: { inputTokens: 10, outputTokens: 2 } },
      ]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join(""),
    );
    const { app, doc, menu } = boot({ sessionsDir });
    await app.submit("hi");
    await app.command("/inspect");
    const m = menu();
    expect(m).toContain("Inspect");
    expect(m).toContain("requests");
    expect(m).toContain("sent and received · 1");
    expect(m).toContain("Esc back");
    app.dialogInput("\x1b");
    expect(app.dialogLines()).toEqual([]);
    await app.command("/inspect");
    const before = doc();
    app.dialogInput("3"); // usage
    app.dialogInput("\r");
    await tick();
    const page = () => app.inspector.lines(100).map(stripAnsi).join("\n");
    expect(page()).toContain("Context  estimated");
    app.inspector.key("\x1b[C");
    expect(page()).toContain("No edits");
    app.inspector.key("4");
    expect(page()).toContain("definitions");
    // 跨会话用量:后台读,读完自己换上;离开这一页就丢掉,回来重新读。
    app.inspector.key("0");
    expect(page()).toContain("Reading session files");
    app.inspector.key("1");
    expect(page()).toContain("/inspect usage-all");
    app.inspector.key("\x1b[D");
    expect(page()).toContain("Reading session files");
    await vi.waitFor(() => expect(page()).toMatch(/p\/old +1 +12 /));
    app.inspector.key("\x1b");
    expect(app.inspector.isOpen()).toBe(false);
    expect(doc()).toBe(before);
    await app.command("/inspect");
    app.dialogInput("\r"); // requests(第一行)
    await tick();
    expect(app.inspector.isOpen()).toBe(true);
    app.inspector.close();
    app.stop();
  });

  it("/set 弹槽选单(行注是当前值)→ 值选单 → 落地并记 session/slot;打字形态等价", async () => {
    const { app, doc, menu } = boot();
    await app.command("/set");
    let m = menu();
    expect(m).toContain("Set");
    expect(m).toContain("execution");
    expect(m).toContain("sequential · how a batch of tool calls runs");
    app.dialogInput("4"); // execution
    app.dialogInput("\r");
    await tick();
    m = menu();
    expect(m).toContain("now sequential");
    expect(m).toContain("parallel");
    app.dialogInput("2");
    app.dialogInput("\r");
    await tick();
    expect(doc()).toContain("execution → parallel");
    expect(app.agent.slots.execution).toBe("parallel");
    await app.command("/set execution sequential");
    expect(app.agent.slots.execution).toBe("sequential");
    // 使用真正的覆盖层与输入路由:长列表、长值分页不能改写选项或草稿。
    app.stop();
    const narrow = new VirtualTerminal(60, 18);
    const next = boot({ terminal: narrow });
    const rows = Array.from({ length: 40 }, (_, i) => ({
      label: `model-${i + 1}`,
      note: `${"项目路径/".repeat(80)}END-${i + 1}`,
    }));
    next.app.setDraft("未发送的草稿");
    const chosen = next.app.choose("Choose a model", rows);
    let completed = false;
    void chosen.then(() => {
      completed = true;
    });
    narrow.feed("d");
    await tick();
    expect(completed).toBe(false);
    for (let i = 0; i < 30; i++) narrow.feed("\x1bOB");
    const lines = next.app.dialogLines();
    expect(lines.length).toBeLessThanOrEqual(18);
    expect(lines.every((line) => visibleWidth(line) <= 60)).toBe(true);
    next.app.tui.renderNow(true);
    expect((await narrow.screen()).join("\n")).toContain("model-31");
    expect((await narrow.screen()).join("\n")).toContain("Esc back");
    for (let i = 0; i < 40; i++) {
      narrow.feed("\x1b[6~");
      next.app.tui.renderNow(true);
    }
    expect((await narrow.screen()).join("\n")).toContain("END-31");
    narrow.feed("\x1b[A");
    next.app.tui.renderNow(true);
    expect((await narrow.screen()).join("\n")).toContain("model-30");
    narrow.feed("\r");
    expect(await chosen).toBe("model-30");
    expect(next.app.draft()).toBe("未发送的草稿");
    const cancelled = next.app.choose("Choose again", rows);
    narrow.feed("\x1b");
    expect(await cancelled).toBeUndefined();
    narrow.feed("继续输入");
    expect(next.app.draft()).toBe("未发送的草稿继续输入");
    next.app.stop();
  });

  it("/tools 选单里 Enter 翻开关:关掉的不随请求发出,/inspect tools 标 off,记 session/slot;打字 only 一次选集", async () => {
    const seen: ToolDef[][] = [];
    const log = new EventLog();
    const { app, doc, menu } = boot({ log }, seen);
    await app.command("/tools");
    const m = menu();
    expect(m).toContain("2 of 2 sent");
    expect(m).toContain("echo");
    app.dialogInput("2"); // shout
    const selected = menu();
    const eventCount = log.events.length;
    for (const key of ["d", "j", "k", "q", "s", "c", "y", "n"]) app.dialogInput(key);
    await tick();
    expect(menu()).toBe(selected);
    expect(log.events).toHaveLength(eventCount);
    app.dialogInput("\r");
    await tick();
    expect(menu()).toContain("1 of 2 sent"); // 翻完重开
    app.dialogInput("\x1b");
    await tick();
    expect(doc()).toContain("tools off: shout");
    await app.submit("go");
    expect(seen.at(-1)?.map((t) => t.name)).toEqual(["echo"]);
    expect(await inspectPage(app, "tools")).toMatch(/shout.*off/);
    await app.command("/tools only shout");
    await app.submit("go");
    expect(seen.at(-1)?.map((t) => t.name)).toEqual(["shout"]);
    await app.command("/tools on echo");
    await app.submit("go");
    expect(seen.at(-1)?.map((t) => t.name)).toEqual(["echo", "shout"]);
    await app.command("/tools off nope");
    expect(doc()).toContain("no tool named nope");
    app.stop();
    // 登记了却没有声明给模型的:不进个数与 token,行里写原因;个数与管线图的 request 一格相同。
    const catalogue = new EventLog();
    const offered: Tool[] = [echo, { ...shout, exposure: "hidden" }];
    offered.push(
      createCodemode({ log: catalogue, tools: () => offered }),
      createToolSearch({ log: catalogue, tools: () => offered }),
    );
    const wide = boot({ log: catalogue, tools: offered, terminal: new VirtualTerminal(160, 40) });
    await wide.app.command("/tools");
    expect(wide.menu()).toMatch(new RegExp(`1 of 4 sent · ≈${toolDefinitionTokens([echo])} tok`));
    expect(wide.menu()).toMatch(/codemode +not sent · no tool here is set to run from codemode/);
    expect(wide.menu()).toMatch(/tool_search +not sent · no tool here waits to be searched for/);
    expect(wide.menu()).toMatch(/shout +not sent · hidden/);
    wide.app.dialogInput("\x1b");
    await tick();
    await wide.app.command("/pipeline");
    expect(wide.menu()).toMatch(/\b1 tool\b/);
    wide.app.stop();
  });

  it("/session 选单:new 与历史来源正确;搜索能恢复第15项以外的会话,取消保留草稿", async () => {
    const targets: SessionTarget[] = [];
    const log = new EventLog();
    const { app, menu } = boot({
      log,
      switchSession: (target) => {
        targets.push(target);
      },
    });
    await app.command("/session");
    expect(menu()).toContain("fresh log");
    app.dialogInput("\r"); // new
    await tick();
    expect(menu()).toContain("Session setup");
    expect(targets).toEqual([]);
    app.dialogInput("d");
    expect(targets).toEqual([]);
    app.dialogInput("\r");
    await tick();
    expect(targets).toEqual([{ kind: "new", source: "current" }]);
    const modelInput = composeContext(log.events);
    await app.command("/session name 登录重构");
    expect(sessionName(log.events)).toBe("登录重构");
    expect(stripAnsi(app.lines(110)[0] ?? "")).toContain("登录重构");
    app.setDraft("Keep my draft");
    await app.command("/session name");
    expect(menu()).toContain("Display only");
    app.dialogInput("\x01");
    app.dialogInput("\x0b");
    app.dialogInput("cancelled");
    app.dialogInput("\x1b");
    expect(sessionName(log.events)).toBe("登录重构");
    await app.command("/session name");
    app.dialogInput("\x01");
    app.dialogInput("\x0b");
    app.dialogInput("\t");
    app.dialogInput("\r");
    expect(sessionName(log.events)).toBeUndefined();
    expect(composeContext(log.events)).toEqual(modelInput);
    expect(app.draft()).toBe("Keep my draft");
    const terminalControl = "\u001b]52;c;dGVzdA==\u0007";
    await app.command(`/session name Safe${terminalControl}`);
    const beforeViewing = log.events.length;
    await app.command("/session");
    expect(app.dialogLines().join("\n")).not.toContain(terminalControl);
    app.dialogInput("\x1b");
    await app.command("/session name");
    expect(app.dialogLines().join("\n")).not.toContain(terminalControl);
    app.dialogInput("\t");
    app.dialogInput("\r");
    expect(log.events).toHaveLength(beforeViewing);
    expect(sessionName(log.events)).toBe(`Safe${terminalControl}`);
    const readOnlyLog = new EventLog();
    const readOnly = boot({ log: readOnlyLog, readOnlyReason: "Review only" });
    await readOnly.app.command("/session name forbidden");
    expect(sessionName(readOnlyLog.events)).toBeUndefined();
    expect(readOnly.doc()).toContain("Review only");
    readOnly.app.stop();
    const bare = boot();
    await bare.app.command("/session new");
    expect(bare.doc()).toContain("switching sessions is not available here");
    bare.app.stop();
    app.stop();
    const dir = mkdtempSync(join(tmpdir(), "clarook-session-search-"));
    const narrow = new VirtualTerminal(60, 18);
    const restored: SessionTarget[] = [];
    const older = join(dir, "00-旧 session.jsonl");
    for (let i = 0; i < 24; i++) {
      const file = i === 0 ? older : join(dir, `${String(i).padStart(2, "0")}.jsonl`);
      writeFileSync(
        file,
        `${[
          {
            type: "session/start",
            at: `2026-10-${String(i + 1).padStart(2, "0")}T10:00:00Z`,
            model: "p/m",
            system: "sys",
          },
          { type: "session/name", at: "t", name: "Shared name" },
          {
            type: "user/message",
            at: "t",
            text: i < 2 ? "修复 checkout 404 🙂" : `Recent work ${i}`,
          },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n")}\n`,
      );
    }
    const nextLog = new EventLog();
    const seen: ToolDef[][] = [];
    let filesInUse: string[] = [];
    const next = boot(
      {
        log: nextLog,
        terminal: narrow,
        sessionsDir: dir,
        cwd: dir,
        info: {
          model: "m",
          providerName: "p",
          sessionFile: relative(process.cwd(), join(dir, "23.jsonl")),
        },
        switchSession: (target) => {
          restored.push(target);
        },
        sessionFilesInUse: () => filesInUse,
      },
      seen,
    );
    try {
      next.app.setDraft("Keep my draft");
      await next.app.command("/session resume");
      narrow.feed("Shared name");
      expect(next.menu()).toContain("Shared name");
      for (const _char of "Shared name") narrow.feed("\x7f");
      narrow.feed("\x1b[200~checkout 404\x1b[201~");
      const found = next.app.dialogLines();
      expect(found.map(stripAnsi).join("\n")).toContain("修复 checkout 404 🙂");
      expect(found.length).toBeLessThanOrEqual(18);
      expect(found.every((line) => visibleWidth(line) <= 60)).toBe(true);
      expect(restored).toEqual([]);
      // 摘要相同也必须按路径选对文件,数字是搜索文字而非快捷操作。
      for (const _char of "checkout 404") narrow.feed("\x7f");
      narrow.feed("00-旧 session");
      expect(next.menu()).toContain("Filter  00-旧 session");
      // Enter 直接续接,用会话记录里的设置,不多问一步。
      narrow.feed("\r");
      await tick();
      expect(next.menu()).toBe("");
      expect(restored).toEqual([{ kind: "resume", file: older }]);
      // 其余来源由动作键到达:取消不切换,选中的来源原样带上。
      await next.app.command("/session resume");
      narrow.feed("00-旧 session");
      narrow.feed("\x1bs");
      await tick();
      expect(next.menu()).toContain("Session setup");
      narrow.feed("\x1b");
      await tick();
      expect(restored).toHaveLength(1);
      await next.app.command("/session resume");
      narrow.feed("00-旧 session");
      narrow.feed("\x1bs");
      await tick();
      narrow.feed("2");
      narrow.feed("\r");
      await tick();
      expect(restored.at(-1)).toEqual({ kind: "resume", file: older, source: "current" });
      expect(next.app.draft()).toBe("Keep my draft");
      // 同一套真实面板验证视图与选择接线,不另写纯筛选的重复测试。
      writeFileSync(
        older,
        readFileSync(older, "utf8") +
          [
            { type: "session/directory", cwd: dir, at: "2026-11-01T00:00:00Z" },
            {
              type: "assistant/message",
              at: "2026-11-02T00:00:00Z",
              text: "Latest response: earlier finding about cache\n\nTTL",
              reasoning: "THINKING_ONLY",
            },
          ]
            .map((event) => JSON.stringify(event))
            .join("\n") +
          "\n",
      );
      const unnamed = join(dir, "01.jsonl");
      writeFileSync(
        unnamed,
        readFileSync(unnamed, "utf8") +
          [
            { type: "session/directory", cwd: dir, at: "2026-11-01T00:00:00Z" },
            { type: "session/name", at: "2026-11-03T00:00:00Z", name: "" },
          ]
            .map((event) => JSON.stringify(event))
            .join("\n") +
          "\n",
      );
      const unchanged = [...nextLog.events];
      await next.app.command("/session resume");
      expect(next.menu()).toContain("1/23");
      narrow.feed("\r");
      await tick();
      // 老会话的新回答排最前;另一个会话更晚的改名不算对话活动。
      expect(restored.at(-1)).toEqual({ kind: "resume", file: older });
      await next.app.command("/session resume");
      narrow.feed("\x0f"); // Created 不沿用 Recent,选择创建时间最新的非当前会话。
      narrow.feed("\r");
      await tick();
      expect(restored.at(-1)).toEqual({ kind: "resume", file: join(dir, "22.jsonl") });
      await next.app.command("/session resume");
      narrow.feed("checkout 404");
      narrow.feed("\x17"); // Ctrl+W: 只显示已明确绑定当前目录的两个会话。
      expect(next.menu()).toContain("1/2");
      narrow.feed("\x0e"); // Ctrl+N: 排除已清空显示名的会话,保留搜索文字。
      expect(next.menu()).toContain("1/1");
      expect(next.menu()).toContain("Filter  checkout 404");
      narrow.feed("\x0f");
      narrow.feed("\x0f");
      narrow.feed("\r");
      await tick();
      expect(restored.at(-1)).toEqual({ kind: "resume", file: older });
      expect(nextLog.events).toEqual(unchanged);
      expect(seen).toEqual([]);
      expect(next.app.draft()).toBe("Keep my draft");
      const savedBytes = readFileSync(older);
      await next.app.command("/session resume");
      narrow.feed('"CACHE TTL"');
      expect(next.menu()).toContain("1/1");
      narrow.feed("\x1b");
      await next.app.command("/session resume");
      narrow.feed("THINKING_ONLY");
      expect(next.menu()).toContain("no match");
      narrow.feed("\x1b");
      expect(readFileSync(older)).toEqual(savedBytes);
      await next.app.command("/session resume 00-旧");
      expect(restored.at(-1)).toEqual({ kind: "resume", file: older });
      const restoredCount = restored.length;
      await next.app.command("/session resume 0");
      expect(next.doc()).toContain("Ambiguous session file prefix");
      expect(restored).toHaveLength(restoredCount);
      await next.app.command("/session resume");
      expect(next.menu()).toContain("All folders");
      narrow.feed("absent query");
      expect(next.menu()).toContain("no match");
      narrow.feed("\x7f");
      narrow.feed("\x1b");
      expect(next.app.dialogLines()).toEqual([]);
      expect(restored).toHaveLength(restoredCount);
      expect(next.app.draft()).toBe("Keep my draft");
      // 同一恢复列表确认删除,缺省与Esc保留,执行前才读取owner名单。
      await next.app.command("/session resume");
      narrow.feed("00-旧 session");
      narrow.feed("\x04");
      expect(next.menu()).toContain("Delete session permanently?");
      expect(next.menu()).toContain("Keep session");
      narrow.feed("\r");
      expect(next.menu()).toContain("Filter  00-旧 session");
      expect(readFileSync(older)).toEqual(savedBytes);
      narrow.feed("\x04");
      narrow.feed("\x1b");
      expect(next.menu()).toContain("Filter  00-旧 session");
      narrow.feed("\x04");
      filesInUse = [older];
      narrow.feed("\x1b[B");
      narrow.feed("\r");
      expect(next.menu()).toContain("held by this app");
      expect(readFileSync(older)).toEqual(savedBytes);
      narrow.feed("\x1b");
      expect(next.menu()).toContain("Filter  00-旧 session");
      filesInUse = [];
      narrow.feed("\x04");
      narrow.feed("\x1b[B");
      narrow.feed("\r");
      expect(existsSync(older)).toBe(false);
      expect(next.menu()).toContain("Filter  00-旧 session");
      expect(next.menu()).toContain("no match");
      expect(nextLog.events).toEqual(unchanged);
      expect(restored).toHaveLength(restoredCount);
      expect(next.app.draft()).toBe("Keep my draft");
      narrow.feed("\x1b");
      // Alt+R 改选中会话的显示名:Esc 不改;别处正写着的会话拿不到锁,原样报错;保存后列表按新名字显示。
      const target = listSessions(dir).find((s) => s.lastUser?.includes("checkout 404"))?.file;
      expect(target).toBeDefined();
      const before = readFileSync(target as string);
      await next.app.command("/session resume");
      narrow.feed("修复 checkout");
      narrow.feed("\x1br");
      expect(next.menu()).toContain("Rename session");
      narrow.feed("\x1b");
      expect(next.menu()).toContain("› 修复 checkout 404");
      const held = EventLog.load(target as string, { attach: true });
      narrow.feed("\x1br");
      narrow.feed("Renamed by picker");
      narrow.feed("\r");
      expect(next.menu()).toContain("in use");
      expect(readFileSync(target as string)).toEqual(before);
      held.recording?.dispose();
      narrow.feed("\r");
      expect(next.menu()).toContain("Renamed by picker");
      expect(listSessions(dir).find((s) => s.file === target)?.displayName).toBe(
        "Renamed by picker",
      );
      expect(nextLog.events).toEqual(unchanged);
      narrow.feed("\x1b");
    } finally {
      next.app.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("/edit 选单:retry 与 list;/copy 无代码块时直接复制", async () => {
    const { app, doc, menu } = boot();
    await app.submit("hi");
    await app.command("/edit");
    expect(menu()).toContain("retry");
    app.dialogInput("3"); // list
    app.dialogInput("\r");
    await tick();
    expect(doc()).toContain("No edits");
    await app.command("/copy");
    expect(app.dialogLines()).toEqual([]);
    expect(doc()).toContain("copied the last reply");
    app.stop();
  });
});

describe("MCP 服务器要输入的表单", () => {
  const request = (properties: object = {}, required: string[] = []): InputRequest => ({
    server: "desk",
    tool: "file_issue",
    form: parseInputForm({
      message: "Where should the issue go?",
      requestedSchema: { type: "object", properties, required },
    }),
  });
  const project = { project: { type: "string", title: "Project", minLength: 2 } };
  // 刚弹出的表单半秒内不收回车。
  const settled = () => new Promise((resolve) => setTimeout(resolve, 520));

  it("逐项填写、校验不过留在表单里、回车只前进;拒绝与取消分开;60×20 与很小的终端都放得下", async () => {
    const term = new VirtualTerminal(60, 20);
    const { app, menu } = boot({ terminal: term });
    const signal = new AbortController().signal;
    const answer = app.askUser(
      request(
        {
          ...project,
          count: { type: "integer", minimum: 1, maximum: 5, default: 2 },
          urgent: { type: "boolean" },
          area: { type: "string", enum: ["web", "api"], default: "api" },
          tags: { type: "array", items: { type: "string", enum: ["bug", "ui"] }, minItems: 1 },
        },
        ["project", "urgent"],
      ),
      signal,
    );
    expect(menu()).toContain("MCP server desk asks for input");
    expect(menu()).toContain("file_issue");
    expect(menu()).toContain("No passwords");
    await settled();
    const keys = (...list: string[]) => {
      for (const key of list) term.feed(key);
    };
    // 打字、中文与带控制字符的粘贴都进第一个字段;Ctrl+P 与字母键不触发别的。
    keys("x", "\x10", "\x1b[200~项\x1b[31m目\n\x1b[201~");
    expect(menu()).toContain("x项目");
    keys("\x7f", "\x7f", "\r"); // 只剩一个字母,回车到下一项
    expect(menu()).toMatch(/› count\s/);
    keys("\x1b[A", "\x1b[A", "\x1b[A", "\r"); // 上移绕到 Submit
    expect(menu()).toMatch(/› Project\*/);
    expect(menu()).toContain("Enter at least 2 characters");
    keys("y", "\x1b[B", "\x1b[B", "\x1b[C"); // urgent:没选 → yes
    expect(menu()).toContain("‹ yes › 2/3");
    keys("\t", "\t", " ", "\x1b[C", " "); // tags:两项都选
    expect(menu()).toContain("2 chosen");
    for (const [columns, rows] of [
      [60, 20],
      [40, 10],
      [80, 24],
    ] as const) {
      term.resize(columns, rows);
      const lines = app.dialogLines();
      expect(lines.length).toBeLessThan(rows);
      expect(Math.max(...lines.map(visibleWidth))).toBeLessThanOrEqual(columns);
    }
    keys("\r", "\r");
    expect(await answer).toEqual({
      action: "accept",
      content: { project: "xy", count: 2, urgent: true, area: "api", tags: ["bug", "ui"] },
    });
    expect(menu()).toBe("");

    // 没有字段的确认:接着上一张多按的回车不作数,之后误按的回车是拒绝,不是同意。
    const declined = app.askUser(request(), signal);
    keys("\r");
    expect(menu()).toContain("› Decline");
    await settled();
    keys("w", "\r");
    expect(await declined).toEqual({ action: "decline" });
    const cancelled = app.askUser(request(project), signal);
    keys("\x1b");
    expect(await cancelled).toEqual({ action: "cancel" });
    app.stop();
  });

  it("不抢别的界面与正在打的草稿:排队等着,被顶掉的回来时内容还在;打断或界面停下都有答复", async () => {
    const { app, term, menu, doc } = boot();
    const live = new AbortController();
    const form = () => menu().includes("asks for input");
    // 全屏搜索框开着:不弹,写一行说明在等;搜索词不会进表单。
    term.feed("\x1b[102;6u");
    const searched = new AbortController();
    const hidden = app.askUser(request(project), searched.signal);
    term.feed("needle");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(form()).toBe(false);
    expect(doc()).toContain("MCP server desk asks for input");
    searched.abort();
    expect(await hidden).toEqual({ action: "cancel" });
    term.feed("\x1b");
    await app.command("/tools");
    const first = app.askUser(request(project), live.signal);
    const stopped = new AbortController();
    const second = app.askUser(request(project), stopped.signal);
    expect(form()).toBe(false);
    app.dialogInput("\x1b");
    await until(form);
    expect(menu()).toContain("1 more form waiting");
    term.feed("web");
    // 命令打开的界面顶掉表单;关上以后表单带着填了一半的字回来。
    await app.command("/tools");
    expect(form()).toBe(false);
    app.dialogInput("\x1b");
    await until(form);
    expect(menu()).toContain("web");
    await settled();
    term.feed("\r");
    term.feed("\r");
    expect(await first).toEqual({ action: "accept", content: { project: "web" } });
    expect(form()).toBe(true);
    stopped.abort();
    expect(await second).toEqual({ action: "cancel" });
    expect(form()).toBe(false);

    // 草稿不空:停笔以后才弹出,草稿原样留着;打进草稿的字不进表单。
    term.feed("half a sen");
    const third = app.askUser(request(project), live.signal);
    expect(form()).toBe(false);
    term.feed("tence");
    expect(app.draft()).toBe("half a sentence");
    await until(form, 1000);
    expect(menu()).not.toContain("sentence");
    expect(app.draft()).toBe("half a sentence");
    app.stop();
    expect(await third).toEqual({ action: "cancel" });
    expect(await app.askUser(request(project), live.signal)).toEqual({ action: "cancel" });
  });
});

it("菜单只给选得中的行编号,数字键选的就是屏幕上那个号", () => {
  const picked: string[] = [];
  const rows = [{ label: "Send", disabled: true }, { label: "Edit" }, { label: "Remove" }];
  const menu = new ListPicker(
    "Pending",
    rows,
    "",
    (row) => picked.push(row.label),
    () => {},
  );
  const text = menu.render(60).map(stripAnsi).join("\n");
  expect(text).toMatch(/^ +Send *\n.*1\. Edit *\n.*2\. Remove/m);
  menu.handleInput("2");
  menu.handleInput("\r");
  expect(picked).toEqual(["Remove"]);
});
