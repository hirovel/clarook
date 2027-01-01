// 会话列表与清理:概要读首尾事件;清理按时间或条数,旁车同删,不加 apply 只算计划;子进程入口 clarook sessions。
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";
import { changesAfter, fileHistoryHook, planRestore, restoreFiles } from "../cli/file-history.js";
import { type DirectoryIssue, prepareSessionDirectory } from "../cli/session-directory.js";
import {
  FollowedSession,
  openSessionRows,
  openSessions,
  sessionActivity,
} from "../cli/session-follow.js";
import { readRequestRecording } from "../cli/session-records.js";
import {
  localDay,
  scanUsage,
  type UsageReport,
  usageDirectories,
  usageText,
} from "../cli/session-usage.js";
import {
  copySession,
  deleteSession,
  listSessions,
  parseAge,
  pruneSessions,
  sessionRows,
  summarizeSession,
} from "../cli/sessions.js";
import { createEditTool, createReadTool, createWriteTool } from "../cli/tools/fs.js";
import { visibleWidth } from "../cli/ui/index.js";
import { Agent } from "../src/agent.js";
import { codemodeStore, prepareCodemodeStore } from "../src/codemode-store.js";
import {
  type CompactionStrategy,
  checkpointSummary,
  clearToolResults,
  keepRecentTokens,
  llmSummarize,
  pipeline,
} from "../src/compaction.js";
import { summaryPrompt } from "../src/compaction-presets.js";
import { type Price, usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { exchangeRecorder } from "../src/exchange.js";
import { lockFile } from "../src/file-lock.js";
import { history, setHistoryLabel } from "../src/history.js";
import { EventLog } from "../src/log.js";
import { composeContext, type Message, prepareToolReplay, requestInput } from "../src/messages.js";
import type { Provider } from "../src/provider.js";
import { Recording } from "../src/recording.js";
import { recordUnresolvedCalls, unresolvedCalls } from "../src/recovery.js";
import { copyHistory } from "../src/session-copy.js";
import { directoryAt, recordSessionDirectory } from "../src/session-directory.js";
import { sessionName, setSessionName } from "../src/session-name.js";
import { fork, ownEventsStart, taskOnly, userMessagesOnly } from "../src/subagent.js";
import { toolDefinitionsForRequest } from "../src/tool-definitions.js";
import { type JsonValue, textResult } from "../src/tool-result.js";
import { defineTool } from "../src/tools.js";
import { deferred, until } from "./helpers/async.js";
import { testImage } from "./helpers/image.js";
import { expectedSessionIdentity } from "./helpers/session-copy.js";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

function session(
  dir: string,
  name: string,
  at: string,
  opts: { trace?: boolean; mcp?: boolean } = {},
) {
  const file = join(dir, `${name}.jsonl`);
  const lines = [
    { type: "session/start", at, model: "p/m", system: "s" },
    { type: "user/message", at, text: "first ask\nsecond line" },
    { type: "request", at, tools: [] },
    { type: "assistant/message", at, text: "ok", toolCalls: [], stopReason: "end" },
    { type: "user/message", at, text: "second ask" },
    { type: "request", at, tools: [] },
  ];
  writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join("\n")}\nnot json\n`);
  if (opts.trace) writeFileSync(join(dir, `${name}.trace.jsonl`), "{}\n");
  if (opts.mcp) {
    mkdirSync(join(dir, `${name}.mcp`));
    writeFileSync(join(dir, `${name}.mcp`, "a.png"), "x");
  }
  return file;
}

it("只读跟随:只收整行,写坏的末行被裁掉后从头读,子会话中途出现或被删,文件原样", () => {
  tmp = mkdtempSync(join(tmpdir(), "clarook-follow-"));
  const file = join(tmp, "s.jsonl");
  const line = (text: string) =>
    `${JSON.stringify({ type: "user/message", at: "", text } satisfies AgentEvent)}\n`;
  const texts = (events: readonly AgentEvent[]) =>
    events.map((event) => (event.type === "user/message" ? event.text : event.type));
  writeFileSync(file, line("one") + line("二").slice(0, 30));
  const session = new FollowedSession(file);
  expect(session.refresh()).toBe(true);
  expect(texts(session.main.events)).toEqual(["one"]);
  expect(session.refresh()).toBe(false);
  writeFileSync(file, line("one") + line("二"));
  const before = session.main.events;
  expect(session.refresh()).toBe(true);
  expect(session.main.events).not.toBe(before);
  expect(texts(session.main.events)).toEqual(["one", "二"]);

  const child = join(tmp, "s-sub-abcde.jsonl");
  writeFileSync(child, line("child"));
  writeFileSync(join(tmp, "s-sub-abcde-sub-fghij.jsonl"), line("grandchild"));
  writeFileSync(join(tmp, "s-sub-abcde.trace.jsonl"), "not json\n");
  writeFileSync(join(tmp, "other-sub-abcde.jsonl"), "not json\n");
  expect(session.refresh()).toBe(true);
  expect(session.children.map((log) => texts(log.events))).toEqual([["child"]]);
  expect(session.named).toHaveLength(2);
  rmSync(child);
  expect(session.refresh()).toBe(true);
  expect(session.children).toEqual([]);
  // 读不了的子会话只被跳过并写明原因;目录(以及管道、设备)不去打开。
  writeFileSync(join(tmp, "s-sub-bad.jsonl"), "not json\n");
  mkdirSync(join(tmp, "s-sub-folder.jsonl"));
  expect(session.refresh()).toBe(true);
  expect([...session.unreadable.keys()].sort()).toEqual(["s-sub-bad.jsonl", "s-sub-folder.jsonl"]);
  expect(session.refresh()).toBe(false);

  writeFileSync(file, line("one"));
  expect(session.refresh()).toBe(true);
  expect(texts(session.main.events)).toEqual(["one"]);
  writeFileSync(file, `${line("one")}not json\n`);
  for (let i = 0; i < 2; i++) expect(() => session.refresh()).toThrow(`${file}:2`);
  expect(readFileSync(file, "utf8")).toBe(`${line("one")}not json\n`);
});

describe("listSessions / pruneSessions", () => {
  it("脚本数据按路线隔离,摘要与排除不撤销,复制和fork继承各自真实值", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-store-route-"));
    const log = new EventLog(join(tmp, "source.jsonl"));
    try {
      log.append({ type: "session/start", at: "", model: "m", system: "system" });
      log.append({ type: "user/message", at: "", text: "Review the files" });
      let lateClassification: number | undefined;
      const complete = (set: Record<string, JsonValue>) => {
        const callEvent = log.append({
          type: "assistant/message",
          at: "",
          text: "",
          stopReason: "tool",
          toolCalls: [
            { id: "code", name: "codemode", args: { code: `return ${JSON.stringify(set)}` } },
          ],
        });
        const request = log.append({
          type: "model/operation",
          at: "",
          operation: set.right ? "generateImages" : "classify",
          callEvent,
          callId: "code",
          provider: "openai",
          model: set.right ? "gpt-image-2.6-flare" : "gpt-6-luna",
        });
        log.append({
          type: "model/operation-end",
          at: "",
          request,
          status: "success",
          durationMs: 15,
        });
        if (set.left) lateClassification = request;
        else
          log.append({
            type: "request/usage",
            at: "",
            request,
            model: set.right ? "gpt-image-2.6-flare" : "gpt-6-luna",
            provider: "openai",
            usage: set.right
              ? {
                  inputTokens: 10,
                  outputTokens: 50,
                  image: { textInputTokens: 2, imageInputTokens: 8, imageOutputTokens: 50 },
                }
              : { inputTokens: 10, outputTokens: 0 },
          });
        log.append({ type: "codemode/store", at: "", callEvent, callId: "code", set, delete: [] });
        return log.append({
          type: "tool/result",
          at: "",
          callEvent,
          callId: "code",
          name: "codemode",
          content: "Saved",
          isError: false,
        });
      };
      const root = complete({ count: 0 });
      const left = complete({ count: 1, left: true });
      log.append({ type: "context/select", at: "", target: root });
      const right = complete({ count: 2, right: true });
      if (lateClassification === undefined) throw new Error("Expected pending classification");
      log.append({
        type: "request/usage",
        at: "",
        request: lateClassification,
        model: "gpt-6-luna",
        provider: "openai",
        usage: { inputTokens: 25, outputTokens: 0 },
      });
      const leftCopy = copyHistory(
        [...log.events, { type: "context/select", at: "", target: left }],
        { kind: "route" },
      );
      expect(
        leftCopy.filter((e) => e.type === "request/usage").map((e) => e.usage?.inputTokens),
      ).toEqual([10, 25]);
      log.append({ type: "context/drop", at: "", target: right });
      log.append({
        type: "compaction",
        at: "",
        summary: "Review in progress",
        coversFrom: 1,
        coversUpTo: right + 1,
        cleared: [right],
      });
      const expected = { count: 2, right: true };
      expect(codemodeStore(log.events)).toEqual(expected);
      const route = history(log.events);
      expect(prepareCodemodeStore(log.events, route.callOwner(right), "code")).toEqual(expected);
      expect(() => prepareCodemodeStore(log.events, route.callOwner(left), "code")).toThrow(
        "matching original call event",
      );
      expect(JSON.stringify(composeContext(log.events).messages)).not.toContain('"count"');
      const writes = log.events.flatMap((e, i) => (e.type === "codemode/store" ? [i] : []));
      expect(
        history(log.events)
          .positions()
          .some((p) => writes.includes(p.event)),
      ).toBe(false);
      await log.checkpoint();
      for (const kind of ["route", "tree"] as const) {
        const copied = copySession(log.events, { kind }, tmp, log.recording);
        const restored = EventLog.load(copied.file);
        expect(codemodeStore(restored.events)).toEqual(expected);
        const copiedWrite = [...restored.events].reverse().find((e) => e.type === "codemode/store");
        expect(copiedWrite?.type).toBe("codemode/store");
        if (copiedWrite?.type !== "codemode/store") throw new Error("Missing script write");
        expect(restored.events[copiedWrite.callEvent]).toMatchObject({
          type: "assistant/message",
          toolCalls: [
            { id: "code", name: "codemode", args: { code: `return ${JSON.stringify(expected)}` } },
          ],
        });
        if (kind === "route") {
          expect(restored.events.filter((e) => e.type === "codemode/store")).toHaveLength(2);
          const operations = restored.events.flatMap((e, index) =>
            e.type === "model/operation" ? [index] : [],
          );
          expect(operations).toHaveLength(2);
          for (const type of ["model/operation-end", "request/usage"] as const)
            expect(restored.events.flatMap((e) => (e.type === type ? [e.request] : []))).toEqual(
              operations,
            );
          expect(
            restored.events.find((e) => e.type === "request/usage" && e.request === operations[1]),
          ).toMatchObject({
            model: "gpt-image-2.6-flare",
            usage: { image: { textInputTokens: 2, imageInputTokens: 8, imageOutputTokens: 50 } },
          });
          expect(history(restored.events).callOwner(operations[1] as number)).toBe(
            copiedWrite.callEvent,
          );
        } else {
          expect(
            codemodeStore([...restored.events, { type: "context/select", at: "", target: left }]),
          ).toEqual({ count: 1, left: true });
        }
      }
      const parent = {
        events: [
          ...log.events,
          {
            type: "assistant/message",
            at: "",
            text: "",
            stopReason: "tool",
            toolCalls: [{ id: "task", name: "task", args: {} }],
          } as AgentEvent,
        ],
        system: "system",
        model: "m",
      };
      const child = EventLog.create(fork()(parent));
      expect(codemodeStore(child.events)).toEqual(expected);
      const owner = child.append({
        type: "assistant/message",
        at: "",
        text: "",
        stopReason: "tool",
        toolCalls: [{ id: "child", name: "codemode", args: {} }],
      });
      child.append({
        type: "codemode/store",
        at: "",
        callEvent: owner,
        callId: "child",
        set: { count: 9 },
        delete: [],
      });
      expect(codemodeStore(child.events).count).toBe(9);
      expect(codemodeStore(log.events)).toEqual(expected);
      expect(codemodeStore(taskOnly()(parent))).toEqual({});
      expect(codemodeStore(userMessagesOnly()(parent))).toEqual({});
    } finally {
      log.recording?.dispose();
    }
  });

  it("恢复已保存写集但缺最终应答时保值与未知证据,不视作调用完成", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-store-recovery-"));
    const file = join(tmp, "source.jsonl");
    const log = new EventLog(file);
    try {
      log.append({ type: "session/start", at: "", model: "m", system: "system" });
      const callEvent = log.append({
        type: "assistant/message",
        at: "",
        text: "",
        stopReason: "tool",
        toolCalls: [{ id: "save", name: "codemode", args: {} }],
      });
      log.append({
        type: "codemode/store",
        at: "",
        callEvent,
        callId: "save",
        set: { cursor: 7 },
        delete: [],
      });
      const classification = log.append({
        type: "model/operation",
        at: "",
        operation: "classify",
        callEvent,
        callId: "save",
        provider: "openai",
        model: "gpt-6-luna",
      });
      log.append({
        type: "request/usage",
        at: "",
        request: classification,
        provider: "openai",
        model: "gpt-6-luna",
        usage: { inputTokens: 7, outputTokens: 0 },
      });
      await log.checkpoint();
    } finally {
      log.recording?.dispose();
    }
    const restored = EventLog.load(file, { attach: true });
    try {
      expect(codemodeStore(restored.events)).toEqual({ cursor: 7 });
      expect(unresolvedCalls(restored.events)).toHaveLength(1);
      recordUnresolvedCalls(restored);
      recordUnresolvedCalls(restored);
      expect(restored.events.filter((e) => e.type === "model/operation-end")).toMatchObject([
        { status: "unknown", request: 3 },
      ]);
      expect(restored.events.filter((e) => e.type === "request/usage")).toHaveLength(1);
      expect(restored.events.filter((e) => e.type === "tool/unresolved")).toHaveLength(1);
      expect(
        restored.events.some((e) => e.type === "tool/result" || e.type === "tool/executed"),
      ).toBe(false);
      expect(codemodeStore(copyHistory(restored.events, { kind: "route" }))).toEqual({ cursor: 7 });
      expect(
        history(restored.events)
          .positions()
          .some((p) => p.event === 2),
      ).toBe(false);
      await restored.checkpoint();
      expect(codemodeStore(EventLog.load(file).events)).toEqual({ cursor: 7 });
      // 损坏的因果不能补上恢复应答,否则会掩盖真实已保存状态错误。
      for (const reference of [0, undefined]) {
        const broken = EventLog.create(
          restored.events.map((e) => {
            if (e.type !== "codemode/store") return e;
            const fact = { ...e };
            if (reference === undefined) Reflect.deleteProperty(fact, "callEvent");
            else fact.callEvent = reference;
            return fact;
          }),
        );
        const count = broken.events.length;
        expect(() => recordUnresolvedCalls(broken)).toThrow(
          "Invalid codemode store fact at event #2",
        );
        expect(broken.events).toHaveLength(count);
      }
      // 同事件内复用id不能成为新写集身份;旧日志按名称回溯的解释仍保留。
      const ambiguous = restored.events.map((event) =>
        event.type === "assistant/message"
          ? {
              ...event,
              toolCalls: [...event.toolCalls, { id: "save", name: "other", args: {} }],
            }
          : event,
      );
      expect(history(ambiguous).callOwner(2)).toBe(1);
      expect(() => prepareCodemodeStore(ambiguous, 1, "save")).toThrow(
        "matching original call event",
      );
      expect(() => codemodeStore(ambiguous)).toThrow("Invalid codemode store fact at event #2");
    } finally {
      restored.recording?.dispose();
    }
  });

  it("节点标签跨路线共享,复制只携保留目标当前值并重映射,旧请求与源文件不变", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-node-label-"));
    const file = join(tmp, "source.jsonl");
    const log = new EventLog(file);
    try {
      log.append({ type: "session/start", at: "", model: "m", system: "sys" });
      log.append({ type: "user/message", at: "", text: "ABANDONED" });
      log.append({
        type: "assistant/message",
        at: "",
        text: "Old answer",
        toolCalls: [],
        stopReason: "end",
      });
      log.append({ type: "context/select", at: "", target: 0 });
      const shared = log.append({ type: "user/message", at: "", text: "Shared question" });
      const request = log.append({
        type: "request",
        at: "",
        model: "m",
        tools: [],
        messages: 2,
        estimatedTokens: 1,
        reason: "turn",
      });
      const left = log.append({
        type: "assistant/message",
        at: "",
        request,
        text: "LEFT",
        toolCalls: [],
        stopReason: "end",
      });
      const originalInput = requestInput(log.events, request);
      setHistoryLabel(log, left, "  Original\r\nlabel  ");
      expect(history(log.events).label(left)).toBe("Original label");
      log.append({ type: "context/select", at: "", target: shared });
      const right = log.append({
        type: "assistant/message",
        at: "",
        text: "RIGHT_ROUTE",
        toolCalls: [],
        stopReason: "end",
      });
      setHistoryLabel(log, right, "Right only");
      setHistoryLabel(log, left, "Latest label");
      log.append({ type: "context/select", at: "", target: left });
      // 标签事实在当前路线,目标在旁支;复制不能用target把旁支拉回。
      setHistoryLabel(log, right, "Right updated");
      expect(
        history(log.events)
          .positions()
          .find((position) => position.current)?.event,
      ).toBe(left);
      expect(
        history(log.events)
          .positions()
          .find((position) => position.event === left)?.label,
      ).toBe("Latest label");
      const projected = composeContext(log.events);
      const beforeRepeat = log.events.length;
      setHistoryLabel(log, left, "Latest label");
      expect(log.events).toHaveLength(beforeRepeat);
      for (const invalid of [-1, request])
        expect(() => setHistoryLabel(log, invalid, "no")).toThrow("Unknown history position");
      expect(log.events).toHaveLength(beforeRepeat);
      expect(requestInput(log.events, request)).toEqual(originalInput);
      await log.checkpoint();
      expect(history(EventLog.load(file).events).label(left)).toBe("Latest label");
      const originalBytes = readFileSync(file);
      for (const scope of [
        { kind: "route" },
        { kind: "route", position: left },
        { kind: "tree" },
      ] as const) {
        const result = copySession(log.events, scope, tmp, log.recording);
        const copy = EventLog.load(result.file, { attach: true });
        try {
          const target = copy.events.findIndex(
            (event) => event.type === "assistant/message" && event.text === "LEFT",
          );
          expect(history(copy.events).label(target)).toBe("Latest label");
          expect(composeContext(copy.events).messages).toEqual(projected.messages);
          const copiedRequest = copy.events.findIndex((event) => event.type === "request");
          expect(requestInput(copy.events, copiedRequest)).toEqual(originalInput);
          if (scope.kind === "route") {
            expect(target).not.toBe(left);
            expect(JSON.stringify(copy.events)).not.toContain("RIGHT_ROUTE");
            expect(
              [...history(copy.events).labels()].every((event) => event.target === target),
            ).toBe(true);
            expect(copyHistory(copy.events, { kind: "route" })).toEqual(copy.events);
          } else expect(copy.events).toEqual([...log.events, expectedSessionIdentity(file)]);
          setHistoryLabel(copy, target, "Independent");
          await copy.checkpoint();
          expect(history(log.events).label(left)).toBe("Latest label");
        } finally {
          copy.recording?.dispose();
        }
      }
      expect(readFileSync(file)).toEqual(originalBytes);
      setHistoryLabel(log, left, "");
      const clearedRoute = copyHistory(log.events, { kind: "route", position: left });
      const clearedTarget = clearedRoute.findIndex(
        (event) => event.type === "assistant/message" && event.text === "LEFT",
      );
      expect(history(clearedRoute).label(clearedTarget)).toBeUndefined();
      expect(composeContext(log.events)).toEqual(projected);
      await log.checkpoint();
      expect(history(EventLog.load(file).events).label(left)).toBeUndefined();
      const half = log.append({
        type: "assistant/message",
        at: "",
        text: "Incomplete",
        toolCalls: [{ id: "pending", name: "read", args: {} }],
        stopReason: "tool",
      });
      setHistoryLabel(log, half, "Investigate later");
      expect(history(log.events).label(half)).toBe("Investigate later");
      expect(() => history(log.events).assertPosition(half)).toThrow("incomplete tool exchange");
    } finally {
      log.recording?.dispose();
    }

    // 线性快捷路径也要补全旧点之后的标签修改/clear,同时保留原引用坐标。
    const linear = EventLog.create([
      { type: "session/start", at: "", model: "m", system: "sys" },
      { type: "user/message", at: "", text: "Linear task" },
      { type: "assistant/message", at: "", text: "Answer", toolCalls: [], stopReason: "end" },
    ]);
    setHistoryLabel(linear, 2, "Old label");
    const end = linear.append({ type: "user/message", at: "", text: "Continue" });
    const original = composeContext(linear.events);
    setHistoryLabel(linear, 2, "Current label");
    const named = copyHistory(linear.events, { kind: "route", position: end });
    expect(history(named).label(2)).toBe("Current label");
    expect(composeContext(named)).toEqual(original);
    setHistoryLabel(linear, 2, "");
    const cleared = copyHistory(linear.events, { kind: "route", position: end });
    expect(history(cleared).label(2)).toBeUndefined();
    expect(composeContext(cleared)).toEqual(original);
  });

  it("显示名全文件共享且不进模型,重开与旧点复制继承当前值并独立改名", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-session-name-"));
    const file = join(tmp, "original.jsonl");
    const log = new EventLog(file);
    try {
      log.append({ type: "session/start", at: "", model: "m", system: "sys" });
      setSessionName(log, "  Original\r\nname  ");
      expect(sessionName(log.events)).toBe("Original name");
      const user = log.append({ type: "user/message", at: "", text: "Task" });
      const request = log.append({
        type: "request",
        at: "",
        model: "m",
        tools: [],
        messages: 2,
        estimatedTokens: 1,
        reason: "turn",
      });
      const left = log.append({
        type: "assistant/message",
        at: "",
        text: "LEFT",
        toolCalls: [],
        stopReason: "end",
      });
      const originalInput = requestInput(log.events, request);
      log.append({ type: "context/select", at: "", target: user });
      log.append({ type: "user/message", at: "", text: "RIGHT" });
      setSessionName(log, "  登录重构  ");
      log.append({ type: "context/select", at: "", target: left });
      const projected = composeContext(log.events);
      const count = log.events.length;
      setSessionName(log, "登录重构");
      expect(log.events).toHaveLength(count);
      expect(sessionName(log.events)).toBe("登录重构");
      expect(requestInput(log.events, request)).toEqual(originalInput);
      await log.checkpoint();
      const source = readFileSync(file);
      expect(sessionName(EventLog.load(file).events)).toBe("登录重构");
      expect(listSessions(tmp)[0]).toMatchObject({
        file,
        name: "original.jsonl",
        displayName: "登录重构",
      });
      for (const scope of [
        { kind: "tree" },
        { kind: "route" },
        { kind: "route", position: left },
      ] as const) {
        const copy = copySession(log.events, scope, tmp, log.recording);
        const restored = EventLog.load(copy.file, { attach: true });
        try {
          expect(sessionName(restored.events)).toBe("登录重构");
          expect(composeContext(restored.events).messages).toEqual(projected.messages);
          const identity = restored.events.find((event) => event.type === "session/identity");
          expect(identity).toEqual(expectedSessionIdentity(file));
          if (scope.kind === "tree") {
            const next = copySession(restored.events, scope, tmp, restored.recording);
            const identities = EventLog.load(next.file).events.filter(
              (event) => event.type === "session/identity",
            );
            expect(identities).toEqual([expectedSessionIdentity(copy.file)]);
            expect(identities[0]?.sessionId).not.toBe(identity?.sessionId);
          }
          const copiedRequest = restored.events.findIndex((event) => event.type === "request");
          expect(requestInput(restored.events, copiedRequest)).toEqual(originalInput);
          setSessionName(restored, "Independent copy");
          await restored.checkpoint();
          expect(sessionName(log.events)).toBe("登录重构");
        } finally {
          restored.recording?.dispose();
        }
      }
      expect(readFileSync(file)).toEqual(source);
      setSessionName(log, " ");
      expect(sessionName(log.events)).toBeUndefined();
      expect(composeContext(log.events)).toEqual(projected);
      expect(
        sessionName(copyHistory(log.events, { kind: "route", position: left })),
      ).toBeUndefined();
      await log.checkpoint();
      expect(sessionName(EventLog.load(file).events)).toBeUndefined();
      expect(listSessions(tmp).find((entry) => entry.file === file)).not.toHaveProperty(
        "displayName",
      );
    } finally {
      log.recording?.dispose();
    }
  });

  it("双scope保路线请求与工具附件,整树保兄弟及选择,再次提取不改变输入", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-copy-"));
    expect(() => copySession([], { kind: "tree" }, tmp)).toThrow("empty session log");
    expect(readdirSync(tmp)).toEqual([]);
    const file = join(tmp, "source.jsonl");
    const imagePath = join(tmp, "original.png");
    const imageBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=",
      "base64",
    );
    writeFileSync(imagePath, imageBytes);
    const imageResult = await createReadTool({ cwd: tmp }).execute(
      { path: "original.png" },
      { signal: new AbortController().signal },
    );
    rmSync(imagePath);
    const log = new EventLog(file);
    try {
      const store = log.recording as Recording;
      log.append({ type: "session/start", at: "", model: "p/m", system: "system" });
      recordSessionDirectory(log, tmp);
      const tools = [{ name: "read", description: "original", parameters: { type: "object" } }];
      log.append({ type: "tools/snapshot", at: "", tools });
      log.append({ type: "user/message", at: "", text: "ABANDONED PREFIX" });
      log.append({
        type: "assistant/message",
        at: "",
        text: "old answer",
        toolCalls: [],
        stopReason: "end",
      });
      log.append({ type: "context/select", at: "", target: 0 });
      const user = log.append({ type: "user/message", at: "", text: "selected ask" });
      const request = log.append({
        type: "request",
        at: "",
        model: "p/m",
        messages: 3,
        tools: ["read"],
        estimatedTokens: 10,
        reason: "turn",
      });
      const assistant = log.append({
        type: "assistant/message",
        at: "",
        request,
        text: "read selected",
        stopReason: "tool",
        toolCalls: [{ id: "reused", name: "read", args: { target: request, offset: 999 } }],
        opaque: { kind: "anthropic-thinking", payload: "signed original" },
      });
      const args = log.append({
        type: "tool/arguments",
        at: "",
        callEvent: assistant,
        callId: "reused",
        name: "read",
        args: { target: request },
      });
      const output = store.open("original output");
      output.write("captured-prefix");
      const ref = { ...output.ref, bytes: output.bytes + 10, missingFrom: output.bytes };
      log.append({
        type: "ext/event",
        at: "",
        source: "recording",
        kind: "tool/output",
        payload: { callId: "reused", output: { ...output.ref, bytes: ref.bytes } },
      });
      log.append({
        type: "ext/event",
        at: "",
        source: "recording",
        kind: "tool/start",
        payload: { callId: "reused", name: "read", argumentsEvent: args },
      });
      const execution = log.append({
        type: "tool/executed",
        at: "",
        callEvent: assistant,
        callId: "reused",
        name: "read",
        content: imageResult.content,
        details: { source: "original.png" },
        isError: false,
        durationMs: 1,
        output: { file: ref.file, bytes: ref.bytes },
      });
      const result = log.append({
        type: "tool/result",
        at: "",
        callEvent: assistant,
        executionEvent: execution,
        callId: "reused",
        name: "read",
        content: [...imageResult.content, { type: "text", text: "tail original" }],
        isError: false,
        outcome: "unknown",
      });
      log.append({
        type: "context/edit",
        at: "",
        target: result,
        field: "content",
        block: 2,
        value: "tail revised",
      });
      const richRequest = log.append({
        type: "request",
        at: "",
        model: "p/m",
        messages: 5,
        tools: ["read"],
        estimatedTokens: 10,
        reason: "turn",
      });
      const richAnswer = log.append({
        type: "assistant/message",
        at: "",
        request: richRequest,
        text: "reviewed image",
        toolCalls: [],
        stopReason: "end",
      });
      log.append({ type: "context/select", at: "", target: user });
      log.append({
        type: "tools/snapshot",
        at: "",
        tools: [{ ...tools[0], description: "sibling" }] as typeof tools,
      });
      log.append({ type: "user/message", at: "", text: "SIBLING BODY MUST STAY OUT" });
      const siblingRequest = log.append({
        type: "request",
        at: "",
        model: "p/m",
        messages: 4,
        tools: ["read"],
        estimatedTokens: 20,
        reason: "turn",
      });
      const sibling = log.append({
        type: "assistant/message",
        at: "",
        request: siblingRequest,
        text: "sibling answer",
        toolCalls: [],
        stopReason: "end",
        opaque: { kind: "anthropic-thinking", payload: "sibling signed" },
      });
      log.append({
        type: "request/usage",
        at: "",
        request,
        model: "p/m",
        usage: { inputTokens: 33, outputTokens: 7 },
      });
      log.append({
        type: "ext/event",
        at: "",
        source: "recording",
        kind: "body/gap",
        payload: { ref },
      });
      log.append({ type: "context/select", at: "", target: richAnswer });
      log.append({ type: "tools/snapshot", at: "", tools });
      log.append({
        type: "tools/replay",
        at: "",
        invalid: [assistant, sibling],
        omitted: [assistant],
      });
      log.append({
        type: "context/edit",
        at: "",
        target: user,
        field: "content",
        value: "revised ask",
      });
      log.append({
        type: "compaction",
        at: "",
        summary: "selected summary",
        coversFrom: user,
        coversUpTo: result + 1,
        cleared: [result],
      });
      log.append({ type: "user/message", at: "", text: "continue selected" });
      const finalRequest = log.append({
        type: "request",
        at: "",
        model: "p/m",
        messages: 4,
        tools: ["read"],
        estimatedTokens: 20,
        reason: "turn",
      });
      log.append({
        type: "assistant/message",
        at: "",
        request: finalRequest,
        text: "selected final",
        toolCalls: [],
        stopReason: "end",
      });
      log.append({
        type: "ext/event",
        at: "",
        source: "unknown",
        kind: "numbers",
        payload: { target: sibling, request: siblingRequest, opaque: { callEvent: 999 } },
      });
      log.append({ type: "session/model", at: "", model: "p/current" });
      log.append({ type: "session/slot", at: "", slot: "preservation", value: "keep" });
      store.flush();
      const originalBytes = readFileSync(file);
      const source = log.events;
      const copied = copyHistory(source, { kind: "route" });
      const copiedRequest = copied.findIndex((event) => event.type === "request");
      const copiedAssistant = copied.findIndex((event) => event.type === "assistant/message");
      expect(JSON.stringify(copied)).not.toContain("SIBLING BODY MUST STAY OUT");
      expect(JSON.stringify(copied)).not.toContain("ABANDONED PREFIX");
      expect(copied.some((event) => event.type === "context/select")).toBe(false);
      expect(composeContext(copied).messages).toEqual(composeContext(source).messages);
      expect(prepareToolReplay(copied).messages).toEqual(prepareToolReplay(source).messages);
      expect(copied.find((event) => event.type === "request/usage")).toMatchObject({
        request: copiedRequest,
        usage: { inputTokens: 33, outputTokens: 7 },
      });
      expect(copied.find((event) => event.type === "tools/replay")).toMatchObject({
        invalid: [copiedAssistant],
        omitted: [copiedAssistant],
      });
      expect(copied.find((event) => event.type === "tool/arguments")).toMatchObject({
        callEvent: copiedAssistant,
        args: { target: request },
      });
      expect(copied.at(-3)).toEqual(source.at(-3));
      const originalRequests = source.filter(
        (event) => event.type === "request" && event !== source[siblingRequest],
      );
      const requests = copied.flatMap((event, index) => (event.type === "request" ? [index] : []));
      for (const [n, index] of requests.entries()) {
        const original = source.indexOf(originalRequests[n] as AgentEvent);
        expect(requestInput(copied, index)).toEqual(requestInput(source, original));
        expect(toolDefinitionsForRequest(copied, index)).toEqual(
          toolDefinitionsForRequest(source, original),
        );
      }
      expect(copyHistory(copied, { kind: "route" })).toEqual(copied);
      const routeCopy = copySession(source, { kind: "route" }, tmp, store);
      const treeCopy = copySession(source, { kind: "tree" }, tmp, store);
      expect(EventLog.load(treeCopy.file).events).toEqual([
        ...source,
        expectedSessionIdentity(file),
      ]);
      expect(EventLog.load(routeCopy.file).events).toEqual([
        ...copied,
        expectedSessionIdentity(file),
      ]);
      const copiedExecution = copied.findIndex((event) => event.type === "tool/executed");
      const copiedResult = copied.find((event) => event.type === "tool/result");
      expect(copiedResult?.executionEvent).toBe(copiedExecution);
      expect(copied[copiedExecution]).toMatchObject({
        content: imageResult.content,
        details: { source: "original.png" },
      });
      expect(
        copied.find(
          (event) =>
            event.type === "context/edit" && event.field === "content" && event.block === 2,
        ),
      ).toMatchObject({
        target: copied.indexOf(copiedResult as AgentEvent),
        block: 2,
        value: "tail revised",
      });
      expect(readFileSync(file)).toEqual(originalBytes);
      store.dispose();
      rmSync(file);
      rmSync(store.directory, { recursive: true, force: true });
      const recording = readRequestRecording(routeCopy.file, copied, copiedRequest);
      expect(recording?.outputs?.[0]?.original).toBe("captured-prefix");
      expect(recording?.error).toContain("Recording gap");
      expect(new Recording(treeCopy.file).read(ref)).toBe("captured-prefix");
      const copiedRichRequest = requests[1];
      if (copiedRichRequest === undefined)
        throw new Error("Rich request missing from copied route");
      const richTool = requestInput(copied, copiedRichRequest).messages.find(
        (message) => message.role === "tool",
      );
      expect(richTool?.content).toEqual([
        ...imageResult.content,
        { type: "text", text: "tail revised" },
      ]);
      expect(existsSync(imagePath)).toBe(false);
    } finally {
      log.recording?.dispose();
    }
  });

  it("分支摘要复制保独立请求与录制,来源坐标不拉回旁支,旧点和原生目标均可再次提取", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-branch-copy-"));
    const file = join(tmp, "source.jsonl");
    const log = new EventLog(file);
    try {
      const store = log.recording as Recording;
      log.append({ type: "session/start", at: "", model: "p/m", system: "system" });
      const summarize = (position: number, target: number, summary: string) => {
        const source = log.events[position];
        if (source?.type !== "user/message") throw new Error("Source message missing");
        const request = log.append({
          type: "request",
          at: "",
          model: "p/m",
          messages: 1,
          tools: [],
          estimatedTokens: 10,
          reason: "branch-summary",
          body: {
            prefixEvents: 0,
            tail: [{ role: "user", content: `Summarize this branch:\n${source.text}` }],
          },
        });
        log.append({
          type: "request/usage",
          at: "",
          request,
          model: "p/m",
          usage: { inputTokens: 10, outputTokens: 3 },
        });
        const branch = log.append({
          type: "context/branch",
          at: "",
          target,
          request,
          summary,
          source: { session: file, position },
        });
        return { request, branch };
      };
      const abandoned = log.append({ type: "user/message", at: "", text: "FIRST SIDE BODY" });
      const first = summarize(abandoned, 0, "First findings");
      const firstInput = requestInput(log.events, first.request);
      const firstContext = composeContext(log.events);
      setHistoryLabel(log, first.branch, "Carried findings");
      const native = log.append({
        type: "compaction",
        at: "",
        coversUpTo: first.branch + 1,
        native: {
          protocol: "openai-responses",
          provider: "p",
          model: "p/m",
          endpoint: "test-endpoint",
          output: [{ type: "compaction", encrypted_content: "cipher" }],
        },
      });
      log.append({ type: "context/select", at: "", target: 0 });
      const leaving = log.append({ type: "user/message", at: "", text: "SECOND SIDE BODY" });
      const second = summarize(leaving, native, "Second findings");
      const secondInput = requestInput(log.events, second.request);
      log.append({ type: "user/message", at: "", text: "Continue target" });
      await log.checkpoint();
      store.flush();
      const sourceBytes = readFileSync(file);
      const old = copyHistory(log.events, { kind: "route", position: first.branch });
      const copied = copyHistory(log.events, { kind: "route" });
      const branches = copied.filter((event) => event.type === "context/branch");
      expect(branches).toHaveLength(2);
      expect(
        [...copied, ...old].some(
          (event) => event.type === "user/message" && event.text.includes("SIDE BODY"),
        ),
      ).toBe(false);
      expect(composeContext(old).messages).toEqual(firstContext.messages);
      expect(composeContext(copied).messages).toEqual(composeContext(log.events).messages);
      expect(composeContext(copied).native).toEqual(composeContext(log.events).native);
      expect(old.filter((event) => event.type === "context/branch")).toHaveLength(1);
      for (const [index, branch] of branches.entries()) {
        if (branch.request === undefined)
          throw new Error("Expected a model-generated branch summary");
        const original = index === 0 ? first : second;
        expect(branch.request).not.toBe(original.request);
        expect(branch.source).toEqual({
          session: file,
          position: index === 0 ? abandoned : leaving,
        });
        expect(requestInput(copied, branch.request)).toEqual(
          index === 0 ? firstInput : secondInput,
        );
        expect(toolDefinitionsForRequest(copied, branch.request)).toEqual([]);
        expect(
          copied.find(
            (event) => event.type === "request/usage" && event.request === branch.request,
          ),
        ).toMatchObject({ usage: { inputTokens: 10, outputTokens: 3 } });
      }
      const copiedFirst = copied.indexOf(branches[0] as AgentEvent);
      expect(history(copied).label(copiedFirst)).toBe("Carried findings");
      expect(branches[1]?.target).toBe(copied.findIndex((event) => event.type === "compaction"));
      expect(copyHistory(old, { kind: "route" })).toEqual(old);
      expect(copyHistory(copied, { kind: "route" })).toEqual(copied);
      const extracted = copySession(log.events, { kind: "route" }, tmp, store);
      const tree = copySession(log.events, { kind: "tree" }, tmp, store);
      expect(EventLog.load(extracted.file).events).toEqual([
        ...copied,
        expectedSessionIdentity(file),
      ]);
      expect(EventLog.load(tree.file).events).toEqual([
        ...log.events,
        expectedSessionIdentity(file),
      ]);
      expect(readFileSync(file)).toEqual(sourceBytes);
      store.dispose();
      rmSync(file);
      rmSync(store.directory, { recursive: true, force: true });
    } finally {
      log.recording?.dispose();
    }
  });

  it("路线拒绝半组与跨兄弟历史输入,显式旧点有界且native和未知数字完整保留", () => {
    const source: AgentEvent[] = [
      { type: "session/start", at: "", model: "p/m", system: "s" },
      { type: "user/message", at: "", text: "root ask" },
      { type: "assistant/message", at: "", text: "sibling", toolCalls: [], stopReason: "end" },
      { type: "context/select", at: "", target: 1 },
      { type: "user/message", at: "", text: "selected" },
      {
        type: "request",
        at: "",
        model: "p/m",
        messages: 3,
        tools: [],
        estimatedTokens: 1,
        reason: "turn",
        body: { prefixEvents: 3, tail: [] },
      },
      {
        type: "assistant/message",
        at: "",
        request: 5,
        text: "answer",
        toolCalls: [],
        stopReason: "end",
      },
    ];
    expect(() => copyHistory(source, { kind: "route" })).toThrow("request #5");
    const tail = [...source];
    tail[5] = {
      ...(source[5] as Extract<AgentEvent, { type: "request" }>),
      body: { prefixEvents: 2, tail: [{ role: "user", content: "sibling" }] },
    };
    expect(() => copyHistory(tail, { kind: "route" })).toThrow("nonstandard input");
    // 因总量超限换成说明的图片不算异形输入:正文在标准投影上少带同样几张。
    const pictured = source.map((event) =>
      event.type === "user/message" ? { ...event, images: [testImage] } : event,
    );
    pictured[5] = {
      ...(source[5] as Extract<AgentEvent, { type: "request" }>),
      body: { prefixEvents: 5, tail: [] },
      images: { sent: 1, bytes: testImage.data.length, omitted: 1 },
    };
    const sent = requestInput(pictured, 5);
    expect(JSON.stringify(sent).split("Image removed")).toHaveLength(2);
    const omitted = copyHistory(pictured, { kind: "route" });
    const copiedTurn = omitted.findIndex((event) => event.type === "request");
    expect(requestInput(omitted, copiedTurn)).toEqual(sent);
    expect(copyHistory(source, { kind: "tree" })).toEqual(source);
    expect(copyHistory(source, { kind: "route", position: 1 })).toEqual(source.slice(0, 2));
    expect(() => copyHistory(source, { kind: "route", position: 100 })).toThrow(
      "Unknown history position",
    );
    const partial: AgentEvent[] = [
      ...source.slice(0, 2),
      {
        type: "assistant/message",
        at: "",
        text: "call",
        toolCalls: [{ id: "c", name: "read", args: { request: 42 } }],
        stopReason: "tool",
      },
    ];
    partial.push({
      type: "tool/executed",
      at: "",
      callEvent: 2,
      callId: "c",
      name: "read",
      content: "executed without final model result",
      isError: false,
      durationMs: 1,
    });
    expect(() => copyHistory(partial, { kind: "route" })).toThrow("incomplete tool exchange");
    expect(copyHistory(partial, { kind: "tree" })).toEqual(partial);
    const native: AgentEvent[] = [
      ...source.slice(0, 2),
      {
        type: "compaction",
        at: "",
        coversUpTo: 2,
        native: {
          protocol: "openai-responses",
          provider: "p",
          model: "p/m",
          endpoint: "test-endpoint",
          output: [{ type: "compaction", encrypted_content: "cipher", target: 999 }],
        },
      },
      {
        type: "ext/event",
        at: "",
        source: "unknown",
        kind: "numbers",
        payload: { request: 99, target: 88 },
      },
    ];
    const copy = copyHistory(native, { kind: "route" });
    expect(copy).toEqual(native);
    expect(copy).not.toBe(native);
    expect(composeContext(copy).native).toEqual(composeContext(native).native);

    // 旧省略曾由被丢弃请求的真实输入证明;副本必须把限制放在该见证之后。
    const tools = (description: string) => [{ name: "read", description, parameters: {} }];
    const request: Extract<AgentEvent, { type: "request" }> = {
      type: "request",
      at: "",
      model: "p/m",
      messages: 3,
      tools: ["read"],
      estimatedTokens: 1,
      reason: "turn",
    };
    const signed = (text: string, request: number): AgentEvent => ({
      type: "assistant/message",
      at: "",
      request,
      text,
      toolCalls: [],
      stopReason: "end",
      opaque: { kind: "anthropic-thinking", blocks: [{ signature: text }] },
    });
    const legacy: AgentEvent[] = [
      ...source.slice(0, 2),
      { type: "tools/snapshot", at: "", tools: tools("A") },
      request,
      signed("retained signature", 3),
      { type: "tools/snapshot", at: "", tools: tools("B") },
      { type: "user/message", at: "", text: "excluded brother" },
    ];
    const cleaned = prepareToolReplay(legacy).messages;
    legacy.push(
      { ...request, body: { prefixEvents: 0, tail: cleaned } },
      signed("excluded signed", 7),
      { type: "context/select", at: "", target: 4 },
      { type: "tools/snapshot", at: "", tools: tools("A") },
      request,
      signed("clean descendant", 11),
    );
    const portable = copyHistory(legacy, { kind: "route" });
    expect(JSON.stringify(portable)).not.toContain("excluded brother");
    expect(composeContext(portable).messages).toEqual(composeContext(legacy).messages);
    const lastRequest = portable.map((event) => event.type).lastIndexOf("request");
    expect(requestInput(portable, lastRequest)).toEqual(requestInput(legacy, 11));
    expect(copyHistory(portable, { kind: "route" })).toEqual(portable);
    expect(portable.find((event) => event.type === "tools/replay")).toMatchObject({
      invalid: [4],
      omitted: [4],
    });
  });

  it("回退后旁问与内置压缩都能提取,副本重建的请求不变;带着离开路线文字的自定义请求照旧拒绝", async () => {
    const exchanged = (log: EventLog, request: number, question: string) =>
      log.append({
        type: "ext/event",
        at: "",
        source: "btw",
        kind: "exchange",
        payload: { request, question },
      });
    /** 两次回退之后,在当前路线上旁问或压缩;工具途中也问一句。provider 可以换掉策略发出的消息。 */
    const rewound = async (
      strategy: CompactionStrategy,
      act: (agent: Agent, log: EventLog) => Promise<unknown>,
      options: Partial<ConstructorParameters<typeof Agent>[0]> = {},
      window = 100000,
    ) => {
      const log = new EventLog();
      log.append({ type: "session/start", at: "", model: "m", system: "s" });
      let called = 0;
      const wentBack = deferred();
      const provider: Provider = {
        model: "m",
        async complete(input, tools) {
          const last = input.messages.at(-1);
          if (last?.role === "user" && last.content === "btw before going back?")
            await wentBack.promise;
          const read = tools.length > 0 && last?.role === "user" && last.content.startsWith("read");
          return {
            text: "word ".repeat(200),
            toolCalls: read ? [{ id: `c${++called}`, name: "look", args: { path: "a.ts" } }] : [],
            stopReason: read ? "tool" : "end",
            usage: { inputTokens: 5, outputTokens: 1 },
          };
        },
      };
      const look = defineTool({
        name: "look",
        description: "Look",
        parameters: Type.Object({ path: Type.String() }),
        async execute() {
          await agent.ask("btw during the tool?");
          return textResult("result ".repeat(1200));
        },
      });
      const agent: Agent = new Agent({
        log,
        provider,
        tools: [look],
        compaction: { strategy, window, preservation: keepRecentTokens(300), trigger: "manual" },
        onContinuationError() {},
        ...options,
      });
      await agent.prompt("one", { images: [testImage] });
      const kept = history(log.events).position;
      await agent.prompt("abandoned codename Zanzibar");
      // 旁问还没答完就回退:它的用量落在新路线上,不能把离开路线的请求带进来。
      const late = agent.ask("btw before going back?");
      await until(() => log.events.some((e) => e.type === "request" && e.reason === "side"));
      agent.selectHistory(kept);
      wentBack.resolve();
      // 界面在答完之后才记下问答,同样落在新路线上。
      exchanged(log, (await late).request, "btw before going back?");
      await agent.prompt("two");
      agent.selectHistory(kept);
      for (let turn = 0; turn < 5; turn++) await agent.prompt(`read ${turn}`);
      await act(agent, log);
      await agent.prompt("last");
      return log.events;
    };
    const compact = (agent: Agent) => agent.compact();
    const builtin = summaryPrompt("codex");
    const cases: [
      CompactionStrategy,
      (agent: Agent, log: EventLog) => Promise<unknown>,
      number?,
    ][] = [
      [llmSummarize(), (agent) => agent.compact("keep the numbers")],
      [llmSummarize({ callStyle: "standalone", prompt: builtin }), compact],
      [checkpointSummary({ prompt: builtin }), (agent) => agent.compact("keep the numbers")],
      // 窗口小到清除之后还不够,才会接着摘要。
      [pipeline(clearToolResults(), llmSummarize()), compact, 4000],
      [
        // 压缩、旁问、再回退到压缩之前、旁问、再压缩;切在一轮中间时分两次请求。
        checkpointSummary(),
        async (agent, log) => {
          const before = history(log.events).position;
          await agent.compact();
          const question = "btw after compaction?";
          exchanged(log, (await agent.ask(question)).request, question);
          await agent.prompt("read more");
          await agent.compact();
          const after = history(log.events).position;
          agent.selectHistory(before);
          await agent.ask("btw again?");
          agent.selectHistory(after);
        },
      ],
    ];
    for (const [strategy, act, window] of cases) {
      const events = await rewound(strategy, act, {}, window);
      const copied = copyHistory(events, { kind: "route" });
      const requests = (log: readonly AgentEvent[]) =>
        history(log)
          .only("request")
          .map(([at]) => [requestInput(log, at), toolDefinitionsForRequest(log, at)]);
      expect(requests(copied)).toEqual(requests(events));
      const reasons = copied.flatMap((event) => (event.type === "request" ? [event.reason] : []));
      expect(reasons).toContain("side");
      expect(reasons).toContain("compaction");
      expect(JSON.stringify(copied)).not.toMatch(/Zanzibar|before going back/);
      // 问答记着的请求下标跟着换成副本的。
      for (const event of copied)
        if (event.type === "ext/event" && event.source === "btw")
          expect(requestInput(copied, event.payload.request as number).messages.at(-1)).toEqual({
            role: "user",
            content: event.payload.question,
          });
      expect(copyHistory(copied, { kind: "route" })).toEqual(copied);
    }

    // 自定义策略照内置的样子发请求,只在一处夹带离开路线的文字;组装函数给旁问夹带也一样。
    const smuggled =
      (change: (messages: Message[]) => void): CompactionStrategy =>
      (input) =>
        llmSummarize({ callStyle: "standalone" })({
          ...input,
          provider: {
            model: "m",
            complete(sent, tools, options) {
              const messages = structuredClone(sent.messages) as Message[];
              change(messages);
              return (input.provider as Provider).complete({ messages }, tools, options);
            },
          },
        });
    const append = (text: string) => (messages: Message[]) => {
      const last = messages.at(-1);
      if (last?.role === "user") last.content += text;
    };
    for (const change of [
      append("Zanzibar"),
      (messages: Message[]) => void messages.splice(1, 0, { role: "user", content: "Zanzibar" }),
    ]) {
      const events = await rewound(smuggled(change), compact);
      expect(() => copyHistory(events, { kind: "route" })).toThrow("nonstandard input");
    }
    let quoting = false;
    const assembled = await rewound(
      llmSummarize(),
      async (agent) => {
        quoting = true;
        await agent.ask("btw?");
        quoting = false;
      },
      {
        slots: {
          assemble: (events) => [
            ...composeContext(events).messages,
            ...(quoting ? [{ role: "user" as const, content: "codename Zanzibar" }] : []),
          ],
        },
      },
    );
    expect(() => copyHistory(assembled, { kind: "route" })).toThrow("nonstandard input");
  });

  it("旧日志与搬迁共用目录选择,取消不写,提交后恢复记住新根且保留历史", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-sessions-"));
    const entryCwd = tmp;
    const first = join(tmp, "first");
    const moved = join(tmp, "moved");
    const blocked = join(tmp, "file");
    mkdirSync(first);
    mkdirSync(moved);
    writeFileSync(blocked, "not a directory");
    const file = join(tmp, "legacy.jsonl");
    let log = new EventLog(file);
    try {
      log.append({ type: "session/start", at: "2026-09-01", model: "p/m", system: "old root" });
      log.append({ type: "user/message", at: "2026-09-01", text: "keep this history" });
      log.append({
        type: "request",
        at: "2026-09-01",
        model: "p/m",
        messages: 2,
        tools: [],
        estimatedTokens: 10,
        reason: "turn",
      });
      const history = [...log.events];
      expect(
        await prepareSessionDirectory(log, { entryCwd, chooseDirectory: async () => undefined }),
      ).toBeUndefined();
      expect(log.events).toEqual(history);
      await expect(prepareSessionDirectory(log, { entryCwd })).rejects.toThrow(
        `clarook sessions directory ${file} <directory>`,
      );

      const issues: DirectoryIssue[] = [];
      const answers = ["   ", "file", "first"];
      const chooseDirectory = async (issue: DirectoryIssue) => {
        issues.push(issue);
        return answers.shift();
      };
      const prepared = await prepareSessionDirectory(log, { entryCwd, chooseDirectory });
      expect(issues.map((issue) => issue.kind)).toEqual([
        "unrecorded",
        "unavailable",
        "unavailable",
      ]);
      expect(issues[1]?.detail).toContain("Enter a directory path");
      expect(issues[2]?.detail).toContain("Not a directory");
      expect(prepared?.cwd).toBe(first);
      expect(log.events).toEqual(history);
      prepared?.commit();
      prepared?.commit();
      const same = await prepareSessionDirectory(log, { entryCwd, directory: "first" });
      same?.commit();
      expect(log.events.filter((event) => event.type === "session/directory")).toHaveLength(1);
      expect(log.events.slice(0, history.length)).toEqual(history);
      await log.checkpoint();
      log.recording?.dispose();
      log = EventLog.load(file, { attach: true });
      expect((await prepareSessionDirectory(log, { entryCwd }))?.cwd).toBe(first);

      rmSync(first, { recursive: true });
      const beforeMove = [...log.events];
      expect(await prepareSessionDirectory(log, { entryCwd, chooseDirectory })).toBeUndefined();
      expect(issues.at(-1)).toMatchObject({ kind: "unavailable", recorded: first });
      expect(log.events).toEqual(beforeMove);
      await expect(prepareSessionDirectory(log, { entryCwd })).rejects.toThrow(
        `clarook sessions directory ${file} <directory>`,
      );
      answers.push("moved");
      const migration = await prepareSessionDirectory(log, { entryCwd, chooseDirectory });
      expect(migration?.cwd).toBe(moved);
      expect(log.events).toEqual(beforeMove);
      migration?.commit();
      expect(log.events.slice(0, beforeMove.length)).toEqual(beforeMove);
      await log.checkpoint();
      log.recording?.dispose();
      log = EventLog.load(file, { attach: true });
      const restored = await prepareSessionDirectory(log, { entryCwd });
      expect(restored?.cwd).toBe(moved);
      restored?.commit();
      expect(log.events.filter((event) => event.type === "session/directory")).toHaveLength(2);

      const stale = await prepareSessionDirectory(log, { entryCwd, directory: "moved" });
      recordSessionDirectory(log, entryCwd);
      expect(() => stale?.commit()).toThrow("Session directory changed during preparation");
      expect(directoryAt(log.events)?.cwd).toBe(entryCwd);
    } finally {
      log.recording?.flush();
      log.recording?.dispose();
    }
  });

  it("复制与提取的会话带着文件改前内容,原会话旁路删掉后仍能恢复", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-file-copy-"));
    const work = join(tmp, "work");
    mkdirSync(work);
    writeFileSync(join(work, "a.txt"), "before");
    const log = new EventLog(join(tmp, "source.jsonl"));
    const hook = fileHistoryHook(log);
    const signal = new AbortController().signal;
    log.append({ type: "session/start", at: "t", model: "p/m", system: "s" });
    const ask = log.append({ type: "user/message", at: "t", text: "change files" });
    await createEditTool(work, { beforeWrite: hook }).execute(
      { path: "a.txt", edits: [{ oldText: "before", newText: "after" }] },
      { signal },
    );
    await createWriteTool(work, { beforeWrite: hook }).execute(
      { path: "b.txt", content: "new" },
      { signal },
    );
    // 旁问比主回答晚结束:主回答处的提取点落在旁问的响应中途,响应的明文在收完后已经删了。
    const side = log.append({
      type: "request",
      at: "t",
      model: "p/m",
      messages: 1,
      tools: [],
      estimatedTokens: 1,
      reason: "side",
    });
    const received = await exchangeRecorder(log, side)?.("{}");
    if (!received) throw new Error("recorder missing");
    received.response(200, "text/event-stream");
    await received.chunk(Buffer.from("side reply "));
    const done = log.append({
      type: "assistant/message",
      at: "t",
      text: "done",
      toolCalls: [],
      stopReason: "end",
    });
    await received.chunk(Buffer.from("finished late"));
    await received.end("complete");
    await log.checkpoint(undefined, "turn");
    const midResponse = { kind: "route", position: done } as const;
    const cut = [copySession(log.events, midResponse, tmp, log.recording).file];
    // 选择让提取走路线保留规则,而不是整份照抄。
    log.append({ type: "context/select", at: "t", target: done });
    await log.checkpoint();
    const copies = [
      copySession(log.events, { kind: "tree" }, tmp, log.recording).file,
      copySession(log.events, { kind: "route" }, tmp, log.recording).file,
    ];
    // 走过别的路线以后事件号要重排,收尾仍要指回同一个请求。
    log.append({ type: "user/message", at: "t", text: "other route" });
    log.append({ type: "context/select", at: "t", target: ask });
    const again = log.append({ type: "user/message", at: "t", text: "again" });
    const retried = await exchangeRecorder(
      log,
      log.append({ ...(log.events[side] as Extract<AgentEvent, { type: "request" }>) }),
    )?.("{}");
    const later = log.append({
      type: "assistant/message",
      at: "t",
      text: "later",
      toolCalls: [],
      stopReason: "end",
    });
    await retried?.chunk(Buffer.from("side reply finished late"));
    await retried?.end("complete");
    await log.checkpoint(undefined, "turn");
    expect(again).toBeLessThan(later);
    cut.push(copySession(log.events, { kind: "route", position: later }, tmp, log.recording).file);
    // fork 子 agent 的日志截在同一处(最后一条回答之前),同样要带上收尾。
    const forked = join(tmp, "forked.jsonl");
    EventLog.create(fork()({ events: log.events, system: "s", model: "m" }), {
      filePath: forked,
      sourceRecording: log.recording as Recording,
    }).recording?.dispose();
    cut.push(forked);
    log.recording?.dispose();
    rmSync(join(tmp, "source.records"), { recursive: true, force: true });
    for (const file of cut) {
      const copy = EventLog.load(file, { attach: true });
      const requests = copy.events.flatMap((event, index) =>
        event.type === "request" ? [index] : [],
      );
      expect(readRequestRecording(file, copy.events, requests.at(-1) as number)).toMatchObject({
        attempts: [{ state: "complete", response: "side reply finished late" }],
      });
      copy.recording?.dispose();
    }
    for (const file of copies) {
      writeFileSync(join(work, "a.txt"), "after");
      writeFileSync(join(work, "b.txt"), "new");
      const copy = EventLog.load(file, { attach: true });
      const plan = planRestore(copy.events, changesAfter(copy.events, ask), work);
      expect(plan.files.map((f) => [f.change, f.state])).toEqual([
        ["modified", "ready"],
        ["created", "ready"],
      ]);
      await restoreFiles(copy, plan.files, new Set(plan.files.map((f) => f.path)), {
        cwd: work,
        point: "copy",
      });
      expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("before");
      expect(existsSync(join(work, "b.txt"))).toBe(false);
      copy.recording?.dispose();
    }
  });

  it("列表新的在前,概要含模型、请求数、最后一条用户消息、旁车;坏行跳过", () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-sessions-"));
    const older = session(tmp, "2026-09-01T10-00-00-000Z", "2026-09-01T10:00:00.000Z", {
      trace: true,
    });
    const original = readFileSync(older, "utf8");
    writeFileSync(
      older,
      original +
        'null\n[]\ntrue\n42\n"str"\n{}\n' +
        [
          { type: "session/directory", cwd: join(tmp, "old"), at: "2026-09-01T10:00:00Z" },
          { type: "session/directory", cwd: join(tmp, "moved"), at: "2026-09-01T10:01:00Z" },
          {
            type: "assistant/message",
            at: "2026-09-04T10:00:00Z",
            text: "Resumed DEEP_ASSISTANT\n\ncache TTL",
            reasoning: "REASONING_ONLY",
          },
          { type: "user/message", at: "invalid", text: "   \n" },
          { type: "assistant/message", at: "2026-09-02T10:00:00Z", text: "Clock moved backwards" },
          {
            type: "context/edit",
            at: "invalid",
            target: 1,
            field: "text",
            value: "REPLACEMENT_ONLY",
          },
          { type: "context/drop", at: "invalid", target: 1 },
          { type: "context/select", at: "invalid", target: 0 },
          { type: "tool/result", at: "invalid", content: "TOOL_ONLY" },
          {
            type: "user/shell",
            at: "invalid",
            id: "shell",
            command: "SHELL_COMMAND_ONLY",
            cwd: tmp,
            content: "SHELL_OUTPUT_ONLY",
            excludeFromContext: false,
            isError: false,
            status: "completed",
          },
          { type: "user/message", at: "invalid", text: "Untimed input" },
          { type: "session/name", at: "2026-09-05T10:00:00Z", name: "Renamed" },
        ]
          .map((event) => JSON.stringify(event))
          .join("\n") +
        "\n",
    );
    session(tmp, "2026-09-03T10-00-00-000Z-fork", "2026-09-03T10:00:00.000Z", { mcp: true });
    const list = listSessions(tmp);
    expect(list.map((s) => s.name)).toEqual([
      "2026-09-03T10-00-00-000Z-fork.jsonl",
      "2026-09-01T10-00-00-000Z.jsonl",
    ]);
    expect(list[0]).toMatchObject({
      model: "p/m",
      events: 6,
      userMessages: 2,
      requests: 2,
      firstUser: "first ask",
      lastUser: "second ask",
      fork: true,
    });
    expect(list[0]?.sidecars.some((p) => p.endsWith(".mcp"))).toBe(true);
    expect(list[1]?.sidecars.some((p) => p.endsWith(".trace.jsonl"))).toBe(true);
    expect(list[1]).toMatchObject({
      cwd: join(tmp, "moved"),
      modifiedAt: "2026-09-04T10:00:00Z",
      displayName: "Renamed",
    });
    expect(list[0]).not.toHaveProperty("cwd");
    expect(list[0]?.modifiedAt).toBe("2026-09-03T10:00:00.000Z");
    expect(list[1]).not.toHaveProperty("conversationText");
    const originalBytes = readFileSync(older);
    const searchable = listSessions(tmp, { includeMessages: true })[1];
    expect(searchable?.messageTexts).toContain("Resumed DEEP_ASSISTANT\n\ncache TTL");
    expect(list[1]).not.toHaveProperty("messageTexts");
    expect(searchable?.conversationText).toContain("first ask second line");
    expect(searchable?.conversationText).toContain(
      "deep_assistant cache ttl clock moved backwards",
    );
    for (const excluded of [
      "reasoning_only",
      "replacement_only",
      "tool_only",
      "renamed",
      "shell_command_only",
      "shell_output_only",
    ])
      expect(searchable?.conversationText).not.toContain(excluded);
    expect(readFileSync(older)).toEqual(originalBytes);
    const rows = sessionRows(list);
    // 行首是不带 .jsonl 的文件名,可原样作 --resume 的前缀;文件名已以开始时间开头时不再重复一列时间。
    expect(rows[0]?.startsWith("2026-09-03T10-00-00-000Z-fork  p/m")).toBe(true);
    expect(rows[1]?.startsWith("2026-09-01T10-00-00-000Z  ")).toBe(true);
    expect(rows[0]).toContain("[copy mcp]");
    // 父会话不在的子会话:名字只写到 id 前八位,最后一条消息仍在 100 列以内;截短的名字是原名的前缀。
    const orphan = "2026-09-03T10-00-00-000Z-sub-7d1c0d52-9d5e-4a4b-8a41-0c3b7f9e2d11.jsonl";
    const [row = ""] = sessionRows(list.slice(0, 1).map((s) => ({ ...s, name: orphan })));
    expect(row).toMatch(/^2026-09-03T10-00-00-000Z-sub-7d1c0d52 {2}p\/m .* fir/);
    // 标题是第一条用户消息,最后一条不同时接在后面;只问过一次的不写两遍。
    expect(sessionRows(list, 200)[0]).toMatch(/ {2}first ask · second ask$/);
    expect(
      sessionRows([{ ...(list[0] as (typeof list)[number]), lastUser: "first ask" }], 200)[0],
    ).toMatch(/ {2}first ask$/);
    // 用户消息形式的指令前言不是第一个问题:取第一次请求之前的最后一条。
    const preamble = join(tmp, "preamble.jsonl");
    writeFileSync(
      preamble,
      ["Project instructions", "\nreal question", "later"]
        .flatMap((text, index) => [
          { type: "user/message", at: "2026-09-05T10:00:00Z", text },
          // 旁问(/btw)不是主对话的请求:第一条消息还没来。
          { type: "request", reason: index ? "turn" : "side", tools: [] },
        ])
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
    expect(summarizeSession(preamble)).toMatchObject({
      firstUser: "real question",
      lastUser: "later",
    });
    // `!` 命令也是一条输入,标题写成打的样子,不当成图片。
    const shell = { type: "user/shell", at: "2026-09-05T10:00:00Z", command: "git status" };
    writeFileSync(preamble, JSON.stringify(shell));
    expect(summarizeSession(preamble)).toMatchObject({
      firstUser: "!git status",
      lastUser: "!git status",
    });
    const controlled = sessionRows(
      list.slice(0, 1).map((summary) => ({
        ...summary,
        // 开始时间与文件名不同(复制件):时间列照常显示。
        startedAt: "\u001b[2J2026-09-02T10:00:00Z",
        model: "p/\u001b[2Jm",
        displayName: "\u001b[2JNamed\nnext",
        lastUser: "hello\u001b[2Jinjected\nnext",
      })),
      200,
    );
    expect(controlled[0]).toContain("2026-09-03T10-00-00-000Z-fork  2026-09-02 10:00");
    expect(controlled[0]).toContain("p/m");
    expect(controlled[0]).toContain("Named next · helloinjected next");
    expect(controlled[0]).not.toMatch(/\p{Cc}/u);
    expect(readFileSync(older)).toEqual(originalBytes);
    expect(listSessions(join(tmp, "nope"))).toEqual([]);
  });

  it("按时间或条数选出要删的;不 apply 不动文件;apply 连旁车删", () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-sessions-"));
    const old = session(tmp, "a-old", "2026-07-01T00:00:00.000Z", { trace: true, mcp: true });
    writeFileSync(join(tmp, "a-old.inputs.json"), "{}");
    writeFileSync(join(tmp, "a-old.inputs.json.tmp"), "{}");
    mkdirSync(join(tmp, "a-old.records"));
    writeFileSync(join(tmp, "a-old.records", "fixture.body"), "x".repeat(8192));
    // 子 agent 的会话文件属于父会话:不单独占名额,随父会话一起删。
    const child = session(tmp, "a-old-sub-1", "2026-07-01T00:00:01.000Z");
    const mid = session(tmp, "b-mid", "2026-08-20T00:00:00.000Z");
    const fresh = session(tmp, "c-new", "2026-09-03T00:00:00.000Z");
    const now = new Date("2026-09-04T00:00:00.000Z");
    const plan = pruneSessions(tmp, { olderThanDays: 30, apply: false, now });
    expect(plan.removed.map((s) => s.file)).toEqual([old]);
    expect(plan.kept).toBe(2);
    expect(existsSync(old)).toBe(true);
    expect(plan.bytes).toBeGreaterThan(8192);
    // 无效计数不得把删除范围扩大成全表,CLI和程序入口共用这条规则。
    const beforeInvalid = readdirSync(tmp).sort();
    for (const keep of [Number.NaN, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => pruneSessions(tmp as string, { keep, apply: true, now })).toThrow("keep");
      expect(readdirSync(tmp).sort()).toEqual(beforeInvalid);
      expect(existsSync(join(tmp, "a-old.records", "fixture.body"))).toBe(true);
    }
    expect(pruneSessions(tmp, { keep: 0, apply: false, now }).removed).toHaveLength(3);
    const byCount = pruneSessions(tmp, { keep: 1, apply: false, now });
    expect(byCount.removed.map((s) => s.file).sort()).toEqual([old, mid].sort());
    const active = EventLog.load(old, { attach: true });
    try {
      expect(() => pruneSessions(tmp as string, { olderThanDays: 30, apply: true, now })).toThrow(
        "File is in use",
      );
      expect(existsSync(old)).toBe(true);
      expect(existsSync(join(tmp, "a-old.records", "fixture.body"))).toBe(true);
    } finally {
      active.recording?.flush();
      active.recording?.dispose();
    }
    const done = pruneSessions(tmp, { olderThanDays: 30, apply: true, now });
    expect(done.removed).toHaveLength(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(tmp, "a-old.trace.jsonl"))).toBe(false);
    expect(existsSync(join(tmp, "a-old.mcp"))).toBe(false);
    expect(existsSync(join(tmp, "a-old.inputs.json"))).toBe(false);
    expect(existsSync(join(tmp, "a-old.inputs.json.tmp"))).toBe(false);
    expect(existsSync(join(tmp, "a-old.records"))).toBe(false);
    expect(existsSync(child)).toBe(false);
    expect(existsSync(mid)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    const independentTask = session(tmp, "b-mid-task-independent", now.toISOString());
    const projectFile = join(tmp, "project.txt");
    writeFileSync(projectFile, "Independent project content");
    const retained = readFileSync(mid);
    expect(() => deleteSession(mid, [relative(process.cwd(), mid)])).toThrow("held by this app");
    expect(readFileSync(mid)).toEqual(retained);
    deleteSession(mid);
    expect(existsSync(mid)).toBe(false);
    expect(readFileSync(projectFile, "utf8")).toBe("Independent project content");
    expect(existsSync(independentTask)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
    expect(parseAge("30d")).toBe(30);
    expect(parseAge("12h")).toBe(0.5);
    expect(parseAge("7")).toBe(7);
    expect(() => parseAge("soon")).toThrow("--older-than");
  });

  it("跨会话用量:每次请求只算一次,合计等于各会话单页之和;按本地日、模型、项目分", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-usage-"));
    const dir = join(tmp, "sessions");
    mkdirSync(dir);
    const priceFor = (model: string): Price | undefined =>
      model === "p/paid" || model === "p/silent"
        ? { input: 1, output: 2, cacheRead: 0.1 }
        : undefined;
    // 时刻按本地时区构造:用例在任何 TZ 下都跨过同一个午夜。
    const at = (day: number, hour: number, minute: number) =>
      new Date(2026, 10, day, hour, minute).toISOString();
    const request = (when: string, model: string): AgentEvent => ({
      type: "request",
      at: when,
      provider: "p",
      model,
      messages: 1,
      tools: [],
      estimatedTokens: 10,
      reason: "turn",
    });
    const answer = (when: string, target: number, stopReason: "end" | "aborted" = "end") =>
      ({
        type: "assistant/message",
        at: when,
        request: target,
        text: "ok",
        toolCalls: [],
        stopReason,
      }) as AgentEvent;
    /** 发一次请求并结算;usage 缺省表示正常返回却没报用量。 */
    const settled = (
      log: EventLog,
      when: string,
      model: string,
      usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number },
      returned = when,
    ) => {
      const index = log.append(request(when, model));
      log.append({
        type: "request/usage",
        at: returned,
        request: index,
        provider: "p",
        model,
        ...(usage && { usage }),
      });
      log.append(answer(returned, index));
    };
    const identity = (id: string, when: string, inherited = false): AgentEvent => ({
      type: "ext/event",
      at: when,
      source: "subagent",
      kind: "identity",
      payload: { id, type: "general", ...(inherited && { inherited: true }) },
    });

    const app = join(tmp, "work", "app");
    const root = EventLog.create(
      [
        { type: "session/start", at: at(29, 23, 50), model: "paid", system: "s" },
        { type: "session/identity", at: at(29, 23, 50), sessionId: "root" },
        { type: "session/directory", at: at(29, 23, 50), cwd: app, environment: "" },
        { type: "user/message", at: at(29, 23, 51), text: "go" },
      ],
      { filePath: join(dir, "root.jsonl") },
    );
    // 午夜前发出、午夜后返回:算在发出的那天。
    settled(
      root,
      at(29, 23, 58),
      "paid",
      { inputTokens: 100_000, outputTokens: 1000, cacheReadTokens: 50_000 },
      at(30, 0, 1),
    );
    settled(root, at(30, 0, 5), "unlisted", { inputTokens: 7000, outputTokens: 70 });
    // 比一次读取的块大、正文里有像事件的字样:只跳过,不影响后面的下标。
    root.append({
      type: "ext/event",
      at: at(30, 0, 5),
      source: "x",
      kind: "big",
      payload: { text: '\n{"type":"request"}界'.repeat(150_000) },
    });
    // 脚本并行发出的两次分类在同一毫秒,字段都一样:是两次。
    const calls = [0, 1].map(() =>
      root.append({
        type: "model/operation",
        at: at(30, 0, 5),
        operation: "classify",
        provider: "p",
        model: "paid",
        callEvent: 6,
        callId: "script",
      }),
    );
    for (const call of calls)
      root.append({
        type: "request/usage",
        at: at(30, 0, 5),
        request: call,
        provider: "p",
        model: "paid",
        usage: { inputTokens: 30, outputTokens: 1 },
      });
    const failed = root.append(request(at(30, 0, 6), "paid"));
    root.append({ type: "request/error", at: at(30, 0, 6), request: failed, error: "down" });
    const stopped = root.append(request(at(30, 0, 7), "paid"));
    root.append(answer(at(30, 0, 7), stopped, "aborted"));
    root.append({
      type: "usage",
      at: at(30, 0, 8),
      kind: "cache-warm",
      provider: "p",
      model: "paid",
      usage: { inputTokens: 500, outputTokens: 1, cacheReadTokens: 500 },
    });
    root.append({ type: "user/message", at: at(30, 0, 9), text: "delegate" });
    settled(root, at(30, 0, 9), "silent");

    // 子会话:一份带着复制来的父历史;两份同一毫秒派出、请求也在同一毫秒,是两次真实请求。
    const childLogs = [
      EventLog.create(
        [
          ...fork()({ events: root.events, system: "s", model: "paid" }),
          identity("c1", at(30, 1, 0)),
        ],
        { filePath: join(dir, "root-sub-c1.jsonl") },
      ),
      ...["c2", "c3"].map((id) =>
        EventLog.create(
          [
            { type: "session/start", at: at(30, 1, 0), model: "paid", system: "s" },
            { type: "session/directory", at: at(30, 1, 0), cwd: app, environment: "" },
            identity(id, at(30, 1, 0)),
          ],
          { filePath: join(dir, `root-sub-${id}.jsonl`) },
        ),
      ),
    ];
    for (const log of childLogs)
      settled(log, at(30, 1, 1), "paid", { inputTokens: 2000, outputTokens: 20 });
    // 孙会话复制了子会话自己的请求;身份标成继承来的。
    const grandchild = EventLog.create(
      [
        ...(childLogs[1] as EventLog).events.map((event) =>
          event.type === "ext/event"
            ? { ...event, payload: { ...event.payload, inherited: true } }
            : event,
        ),
        identity("g", at(30, 1, 2)),
      ],
      { filePath: join(dir, "root-sub-c2-sub-g.jsonl") },
    );
    settled(grandchild, at(30, 1, 3), "paid", { inputTokens: 300, outputTokens: 3 });

    // 整树副本、路线副本与手工复制的文件都不带来新请求;整树副本里又发了一次,在另一个项目里。
    const source = root.recording as Recording;
    root.recording?.flush();
    const copy = copySession(root.events, { kind: "tree" }, dir, source);
    copySession(root.events, { kind: "route", position: 9 }, dir, source);
    writeFileSync(join(dir, "same.jsonl"), readFileSync(join(dir, "root.jsonl")));
    const forked = EventLog.load(copy.file, { attach: true });
    const copied = forked.events.length;
    forked.append({
      type: "session/directory",
      at: at(30, 2, 0),
      cwd: join(tmp, "other", "app"),
      environment: "",
    });
    settled(forked, at(30, 2, 1), "paid", { inputTokens: 40, outputTokens: 4 });
    const logs = [root, ...childLogs, grandchild, forked];
    for (const log of logs) log.recording?.flush();
    // 正在写的最后一行、不是会话的文件与旧版 trace 都不算。
    writeFileSync(join(dir, "root.trace.jsonl"), `${JSON.stringify(request(at(30, 3, 0), "x"))}\n`);
    writeFileSync(
      join(dir, "partial.jsonl"),
      `${JSON.stringify(request(at(30, 3, 0), "paid"))}\n{"type":"request","at":"20`,
    );

    const report = (await scanUsage([dir], { priceFor })) as UsageReport;
    // 单页的数:主会话整份,子会话从自己的身份起,分叉只看复制之后。
    const pages = logs.map((log) => {
      const from = log === root ? 0 : log === forked ? copied : ownEventsStart(log);
      return {
        requests: log.events
          .slice(from)
          .filter((event) => event.type === "request" || event.type === "usage").length,
        totals: usageTotals(log.events.slice(from), priceFor, from),
      };
    });
    const sum = (pick: (page: (typeof pages)[number]) => number) =>
      pages.reduce((total, page) => total + pick(page), 0);
    // partial.jsonl 里那次请求没有返回:多一次请求,没有 token。
    expect(report.total.requests).toBe(sum((page) => page.requests) + 1);
    expect(report.total.inputTokens).toBe(sum((page) => page.totals.inputTokens));
    expect(report.total.outputTokens).toBe(sum((page) => page.totals.outputTokens));
    expect(report.total.cost).toBeCloseTo(
      sum((page) => page.totals.knownCost ?? 0),
      12,
    );
    for (const rows of [report.models, report.projects]) {
      expect(rows.reduce((n, row) => n + row.requests, 0)).toBe(report.total.requests);
      expect(rows.reduce((n, row) => n + row.inputTokens, 0)).toBe(report.total.inputTokens);
      expect(rows.reduce((n, row) => n + row.cost, 0)).toBeCloseTo(report.total.cost, 12);
    }
    expect(report.days).toEqual(
      new Map([
        ["2026-11-29", 101_000],
        ["2026-11-30", report.total.inputTokens + report.total.outputTokens - 101_000],
      ]),
    );
    expect(report.models.find((row) => row.name === "p/unlisted")).toMatchObject({
      requests: 1,
      cost: 0,
      unpriced: 7070,
    });
    expect(report.models.find((row) => row.name === "p/silent")?.unreported).toBe(1);
    // 同名的两个目录分两行;没记录目录的会话不猜。
    expect(report.projects.map((row) => [row.name.slice(0, 4), row.requests])).toEqual([
      ["app-", report.total.requests - 2],
      ["app-", 1],
      ["not ", 1],
    ]);
    expect(report).toMatchObject({ sessions: 5, children: 4 });

    for (const width of [58, 78]) {
      const shown = usageText(report, width, new Date(2026, 10, 30, 12)).split("\n");
      expect(shown.join("\n")).toMatch(/p\/unlisted +1 .*price unknown/);
      expect(shown.join("\n")).not.toContain(tmp);
      const monday = shown.findIndex((line) => line.startsWith("Mon "));
      const grid = shown.slice(monday, monday + 7);
      expect(Math.max(...shown.slice(0, 11).map((line) => line.length))).toBeLessThanOrEqual(width);
      // 11 月 30 日 2026 是周一:它在最后一列第一行,前一天在倒数第二列最后一行。
      expect(grid[0]?.trimEnd()).toMatch(/[░▒▓█]$/);
      expect(grid[6]?.trimEnd()).toMatch(/█$/);
      expect((grid[1]?.trimEnd().length as number) - 3).toBeGreaterThanOrEqual(12 * 2);
    }

    // 读的过程中离开:停下,不给结果。
    const leaving = new AbortController();
    expect(
      await scanUsage([dir], {
        priceFor,
        signal: leaving.signal,
        onProgress: () => leaving.abort(),
      }),
    ).toBeUndefined();
    for (const log of logs) log.recording?.dispose();
  });

  it("跨会话用量:0.2.0 以前没有单独用量事实的记录照旧结算;缺省目录下读全部项目", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-usage-"));
    const at = new Date(2026, 10, 30, 12).toISOString();
    const lines = [
      { type: "session/start", at, model: "old", system: "s" },
      { type: "request", at, model: "old", messages: 1, tools: [], reason: "turn" },
      {
        type: "assistant/message",
        at,
        text: "ok",
        toolCalls: [],
        stopReason: "end",
        usage: { inputTokens: 10, outputTokens: 1 },
      },
      { type: "compaction", at, summary: "s", usage: { inputTokens: 5, outputTokens: 1 } },
    ];
    const sessions = join(process.env.CLAROOK_HOME as string, "sessions");
    const folders = ["one-1", "two-2"].map((name) => join(sessions, name));
    try {
      folders.forEach((folder, index) => {
        mkdirSync(folder, { recursive: true });
        writeFileSync(
          join(folder, "s.jsonl"),
          lines
            .map((line) => JSON.stringify({ ...line, at: line.at.replace("000Z", `00${index}Z`) }))
            .join("\r\n"),
        );
      });
      expect((await usageDirectories(folders[0] as string)).sort()).toEqual(folders);
      expect(await usageDirectories(tmp)).toEqual([tmp]);
      const report = await scanUsage(folders, { priceFor: () => ({ input: 1, output: 1 }) });
      expect(report?.models).toMatchObject([
        { name: "old", requests: 2, inputTokens: 30, outputTokens: 4 },
      ]);
      expect(report?.total.cost).toBeCloseTo(34 / 1e6, 12);
      expect(localDay(new Date(at))).toBe("2026-11-30");

      // 会话文件里的坏字段只影响那一条;名字里的终端序列与改变显示顺序的字符不进表格,也不写出全路径。
      const osc = "\x1b]52;c;cHduZWQ=\x07";
      const damaged = [
        { cwd: `/home/u/secret/${osc}`, model: "m\u202e\nx" },
        { cwd: "C:\\Users\\u\\secret\\acme", model: "m" },
        { cwd: 5, model: "m" },
        { cwd: "/w/app", model: { name: "m" } },
        { cwd: "/w/app", model: "m", usage: { inputTokens: "7", outputTokens: -1 } },
      ].map(({ cwd, model, usage = { inputTokens: 10, outputTokens: 1 } }, index) =>
        [
          { type: "session/start", at: `${at}${index}`, model: "m", system: "s" },
          { type: "session/directory", at, cwd },
          { type: "request", at, model, messages: 1, tools: [], reason: "turn" },
          { type: "request/usage", at, request: 2, model, usage },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
      );
      damaged.forEach((text, index) => {
        writeFileSync(join(tmp as string, `${index}.jsonl`), text);
      });
      const read = (await scanUsage([tmp], { priceFor: () => undefined })) as UsageReport;
      expect(read).toMatchObject({ unreadable: 0, total: { inputTokens: 30, requests: 4 } });
      const table = usageText(read, 78);
      expect(table).toContain("acme");
      expect(table).toContain("m\\u202e x");
      expect(table).not.toMatch(/secret\/|secret\\|52;c|NaN|Infinity/);
    } finally {
      rmSync(sessions, { recursive: true, force: true });
    }
  });

  it("开着的会话:从日志推出在做什么,只列拿着锁的,不改任何文件;窄屏留住状态与时间", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-open-"));
    const start = Date.now();
    const at = (second: number) => new Date(start + second * 1000).toISOString();
    const request = (second: number, reason = "turn") => ({
      type: "request",
      at: at(second),
      model: "m",
      messages: 1,
      tools: [],
      estimatedTokens: 1,
      reason,
    });
    const answer = (second: number, calls: string[] = [], stopReason = "end") => ({
      type: "assistant/message",
      at: at(second),
      text: "",
      stopReason,
      toolCalls: calls.map((id) => ({ id, name: "bash", args: { command: `pnpm ${id}` } })),
    });
    const result = (second: number, callId: string) => ({
      type: "tool/result",
      at: at(second),
      callId,
      name: "bash",
      content: "",
      isError: false,
    });
    const activity = (...events: object[]) => {
      const { state, tool, detail, at: since } = sessionActivity(events as AgentEvent[]);
      return [state, tool, detail, (Date.parse(since) - start) / 1000].filter(
        (part) => part !== undefined,
      );
    };
    const calls = [request(1), answer(2, ["one", "two"], "tool")];
    expect(activity(request(1))).toEqual(["waiting", 1]);
    expect(activity(...calls)).toEqual(["running", "bash", "pnpm one", 2]);
    expect(activity(...calls, result(5, "two"))).toEqual(["running", "bash", "pnpm one", 2]);
    expect(activity(...calls, result(5, "one"))).toEqual(["running", "bash", "pnpm two", 5]);
    expect(activity(...calls, result(5, "one"), result(6, "two"))).toEqual(["waiting", 6]);
    expect(activity(request(1), answer(3))).toEqual(["idle", 3]);
    expect(activity(request(1), answer(3), request(4, "compaction"))).toEqual(["compacting", 4]);
    // 旁问在主对话空闲时发出、失败,主对话仍是空闲。
    const side = { type: "request/error", at: at(9), request: 2, error: "side failed" };
    expect(activity(request(1), answer(3), request(8, "side"), side)).toEqual(["idle", 3]);
    // 打断先落盘,迟到的结果不算又开工。
    const stop = { type: "session/interrupt", at: at(4) };
    expect(activity(...calls, stop, result(5, "one"))).toEqual(["interrupted", 4]);
    const error = { type: "request/error", at: at(4), request: 0, error: "503 busy\nbody" };
    expect(activity(request(1), error)).toEqual(["failed", "503 busy", 4]);

    const file = (name: string) => join(tmp as string, `${name}.jsonl`);
    const write = (name: string, title: string, ...events: object[]) =>
      writeFileSync(
        file(name),
        [
          { type: "session/start", at: at(0), model: "m", system: "" },
          {
            type: "session/directory",
            at: at(0),
            cwd: join(tmp as string, "work"),
            environment: "",
          },
          { type: "session/name", at: at(0), name: title },
          ...events,
        ]
          .map((event) => `${JSON.stringify(event)}\n`)
          .join(""),
      );
    write("a", "Busy \u001b[31mbuild", ...calls);
    const shell = { type: "user/shell", at: at(0), id: "s", command: "git status", content: "" };
    write("b", "", shell, request(1), answer(3));
    write("c", "Closed", request(1));
    write("a-sub-1", "Child", request(1));
    // 上一个进程在等模型时被杀,现在又被打开:没有人在等。
    write("d", "Reopened", request(-3600));
    const bytes = () =>
      readdirSync(tmp as string).map((name) => [name, statSync(join(tmp as string, name)).mtimeMs]);
    const held = ["a", "b", "d", "a-sub-1"].map((name) => lockFile(file(name)));
    const before = bytes();
    try {
      const list = openSessions([tmp, join(tmp, "missing")], { now: start + 62_000 });
      expect(bytes()).toEqual(before);
      expect(list.map(({ name, state, seconds }) => [name, state, seconds])).toEqual([
        ["Busy build", "running", 60],
        ["!git status", "idle", 59],
        ["Reopened", "interrupted", 3662],
      ]);
      const busy = {
        file: file("a"),
        name: "Busy build",
        state: "running" as const,
        tool: "bash",
        detail: `pnpm ${"long ".repeat(30)}`,
        seconds: 60,
        cost: 0.12,
        directory: "/home/me/work",
      };
      const wide = openSessionRows([busy], 120).join("\n");
      expect(wide).toMatch(
        /Busy build .*running bash · pnpm long.*1m .*≈\$0\.12 .*\/home\/me\/work/,
      );
      const [narrow = ""] = openSessionRows([busy], 40);
      const { tool: _tool, ...quiet } = busy;
      const long = { ...quiet, state: "waiting" as const, seconds: 7_500 };
      for (const line of openSessionRows([busy, long], 40))
        expect(visibleWidth(line)).toBeLessThanOrEqual(40);
      expect(narrow).toMatch(/running bash.* 1m/);
      expect(narrow.length).toBeLessThanOrEqual(40);
    } finally {
      for (const lock of held) lock.release();
    }
    expect(openSessions([tmp])).toEqual([]);
  });

  it("子进程入口:clarook sessions 列表;prune 不带 --yes 只打印计划", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-sessions-"));
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    session(tmp, "s1", new Date(now - 60 * day).toISOString());
    session(tmp, "s2", new Date(now - day).toISOString());
    const run = (args: string[], env: Record<string, string> = {}) =>
      new Promise<{ code: number | null; out: string }>((done) => {
        const child = spawn(
          process.execPath,
          [resolve("node_modules/tsx/dist/cli.mjs"), resolve("cli/sessions-cli.ts"), ...args],
          {
            cwd: tmp,
            env: {
              ...process.env,
              NO_COLOR: "1",
              CLAROOK_CREDENTIALS: join(tmp as string, "missing-credentials.json"),
              ...env,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let out = "";
        child.stdout.on("data", (d) => {
          out += d;
        });
        child.stderr.on("data", (d) => {
          out += d;
        });
        child.on("close", (code) => done({ code, out }));
      });
    const list = await run(["--dir", tmp as string]);
    expect(list.code, list.out).toBe(0);
    expect(list.out).toContain("2 sessions in");
    expect(list.out).toContain("clarook --resume");
    expect((await run(["--open", "--dir", tmp])).out.trim()).toBe("No session is open.");
    expect(JSON.parse((await run(["--open", "--json", "--dir", tmp])).out)).toEqual([]);
    expect((await run(["--json", "--dir", tmp])).code).toBe(2);
    // 用量:同一份统计打印出来;没有价格的模型写明,多出来的词与选项照旧报错。
    const usage = await run(["usage", "--dir", tmp]);
    expect(usage.code, usage.out).toBe(0);
    expect(usage.out).toMatch(/By model/);
    expect(usage.out).toMatch(/2 saved sessions/);
    expect((await run(["usage", "--json"])).code).toBe(2);
    const namedFile = join(tmp, "s1.jsonl");
    const oldInput = composeContext(EventLog.load(namedFile).events);
    const named = await run(["name", namedFile, "登录重构"]);
    expect(named.code, named.out).toBe(0);
    expect(named.out).toContain("登录重构");
    expect((await run(["name", namedFile])).out).toContain("登录重构");
    expect((await run(["--dir", tmp])).out).toContain("登录重构");
    expect(composeContext(EventLog.load(namedFile).events)).toEqual(oldInput);
    expect((await run(["name", namedFile, ""])).code).toBe(0);
    expect(sessionName(EventLog.load(namedFile).events)).toBeUndefined();
    const sourceBytes = readFileSync(namedFile);
    const exportedFile = join(tmp, "export with spaces.html");
    const exported = await run(["export", namedFile, exportedFile]);
    expect(exported.code, exported.out).toBe(0);
    expect(exported.out).toContain(exportedFile);
    const html = readFileSync(exportedFile);
    expect(html.toString()).toContain("first ask");
    const refused = await run(["export", namedFile, exportedFile]);
    expect(refused.code, refused.out).toBe(2);
    expect(readFileSync(exportedFile)).toEqual(html);
    expect((await run(["export", namedFile])).code).toBe(0);
    expect(readFileSync(join(tmp, "s1.html"))).toEqual(html);
    expect(readFileSync(namedFile)).toEqual(sourceBytes);
    const plan = await run(["prune", "--older-than", "30d", "--dir", tmp as string]);
    expect(plan.code, plan.out).toBe(0);
    expect(plan.out).toContain("would delete 1 sessions");
    expect(existsSync(join(tmp as string, "s1.jsonl"))).toBe(true);
    const beforeInvalid = readdirSync(tmp).sort();
    for (const keep of ["invalid", " "]) {
      const rejected = await run(["prune", "--keep", keep, "--yes", "--dir", tmp as string]);
      expect(rejected.code, rejected.out).toBe(2);
      expect(rejected.out).toContain("keep");
      expect(readdirSync(tmp).sort()).toEqual(beforeInvalid);
    }
    const bad = await run(["prune", "--dir", tmp as string]);
    expect(bad.code).toBe(2);
    expect(bad.out).toContain("prune needs");
    // 拼错的选项退出 2;--dir 拼成 --dri 时不能落到默认目录上删会话。
    const other = join(tmp, "other");
    const typo = await run(["prune", "--dri", other, "--older-than", "30d", "--yes"], {
      CLAROOK_SESSIONS: tmp,
    });
    expect(typo.code, typo.out).toBe(2);
    expect(typo.out).toContain("unknown option --dri");
    expect(existsSync(join(tmp, "s1.jsonl"))).toBe(true);
    const listTypo = await run(["--bogus-flag"], { CLAROOK_SESSIONS: tmp });
    expect(listTypo.code, listTypo.out).toBe(2);
  }, 60000);
});
