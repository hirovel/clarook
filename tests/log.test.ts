import { spawnSync } from "node:child_process";
import {
  existsSync,
  fsync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { describe, expect, it, vi } from "vitest";
import { readRequestRecording } from "../cli/session-records.js";
import { copySession } from "../cli/sessions.js";
import { Agent } from "../src/agent.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { composeContext, deriveMessages } from "../src/messages.js";
import { type ContentRef, Recording, setSessionSync } from "../src/recording.js";
import { recordUnresolvedCalls } from "../src/recovery.js";
import { textResult } from "../src/tool-result.js";
import { expectedSessionIdentity } from "./helpers/session-copy.js";

// 断电模拟:只有 fsync 过的字节算落盘。默认原样转发,只有断电用例接管。
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    fsync: vi.fn(fs.fsync),
    fsyncSync: vi.fn(fs.fsyncSync),
  };
});

const START: AgentEvent = {
  type: "session/start",
  at: "t0",
  model: "m",
  system: "你是测试用 agent。",
};
const ASK: AgentEvent = { type: "user/message", at: "t1", text: "读一下 a.txt" };

const SESSION: AgentEvent[] = [
  START,
  ASK,
  {
    type: "assistant/message",
    at: "t2",
    text: "",
    toolCalls: [{ id: "c1", name: "read", args: { path: "a.txt" } }],
    stopReason: "tool",
  },
  {
    type: "tool/result",
    at: "t3",
    callId: "c1",
    name: "read",
    content: textResult("hello").content,
    isError: false,
  },
  { type: "assistant/message", at: "t4", text: "内容是 hello。", toolCalls: [], stopReason: "end" },
];

describe("EventLog", () => {
  it("独立进程不能同时续写;释放后可恢复编辑,锁被接管后旧写入者不能污染文件", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-owner-"));
    const file = join(dir, "session.jsonl");
    const first = new EventLog(file);
    const run = () =>
      spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `
      import { EventLog } from './src/log.ts';
      const log = EventLog.load(process.argv[1], {attach:true});
      try {
        const target=log.events.length;
        log.append({type:'user/message',at:'t',text:'B'});
        log.append({type:'context/edit',at:'t',target,field:'content',value:'B edited'});
        log.recording.flush();
      } finally { log.recording.dispose(); }
    `,
          file,
        ],
        { encoding: "utf8", timeout: 10000 },
      );
    try {
      first.append(START);
      first.append({ ...ASK, text: "A" });
      first.recording?.flush();
      const originalBody = first.recording?.open("existing output");
      if (!originalBody) throw new Error("missing recording");
      originalBody.write("preserve existing output");
      first.recording?.flush();
      const existingBytes = readFileSync(file, "utf8");
      expect(() => EventLog.create([START], { filePath: file })).toThrow("File is in use");
      const rejected = new Recording(file);
      expect(() => rejected.discard()).toThrow("File is in use");
      expect(readFileSync(file, "utf8")).toBe(existingBytes);
      expect(first.recording?.read(originalBody.ref)).toBe("preserve existing output");
      const blocked = run();
      expect(blocked.status).not.toBe(0);
      expect(blocked.stderr).toContain("File is in use");
      expect(EventLog.load(file).events).toEqual(first.events);
      first.recording?.dispose();
      const resumed = run();
      expect(resumed.status, resumed.stderr).toBe(0);
      expect(deriveMessages(EventLog.load(file).events).map((m) => m.content)).toEqual([
        START.system,
        "A",
        "B edited",
      ]);
      const restoredBytes = readFileSync(file, "utf8");
      expect(() => EventLog.create([START], { filePath: file })).toThrow("already exists");
      expect(readFileSync(file, "utf8")).toBe(restoredBytes);
      expect(new Recording(file).read(originalBody.ref)).toBe("preserve existing output");
      expect(existsSync(`${file}.lock`)).toBe(false);
      const orphan = join(dir, "orphan.jsonl");
      const orphanRecords = join(dir, "orphan.records");
      mkdirSync(orphanRecords);
      writeFileSync(join(orphanRecords, "keep.txt"), "preserve orphan records");
      expect(() => EventLog.create([START], { filePath: orphan })).toThrow("already exists");
      expect(readFileSync(join(orphanRecords, "keep.txt"), "utf8")).toBe("preserve orphan records");
      expect(existsSync(orphan)).toBe(false);
      expect(existsSync(`${orphan}.lock`)).toBe(false);
      const stale = EventLog.load(file, { attach: true });
      try {
        // 模拟崩溃后遗留或进程长期暂停的租约,不让回归真实等待一分钟。
        const expired = new Date(Date.now() - 120000);
        utimesSync(`${file}.lock`, expired, expired);
        const replacement = EventLog.load(file, { attach: true });
        try {
          const before = EventLog.load(file).events;
          stale.append(ASK);
          expect(stale.events.at(-1)).toEqual(ASK);
          expect(stale.recording?.error).toMatch(/ownership changed/);
          expect(EventLog.load(file).events).toEqual(before);
          expect(() => stale.recording?.discard()).toThrow(/ownership changed/);
          expect(EventLog.load(file).events).toEqual(before);
          expect(replacement.recording?.read(originalBody.ref)).toBe("preserve existing output");
          replacement.append({ ...ASK, text: "new owner" });
          replacement.recording?.flush();
          expect(EventLog.load(file).events.at(-1)).toMatchObject({ text: "new owner" });
        } finally {
          replacement.recording?.dispose();
        }
      } finally {
        stale.recording?.dispose();
      }
    } finally {
      first.recording?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("保存失败仍完成任务;修复后自动补写且不重跑工具;整树复制独立保留原始输出", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-record-gate-"));
    const file = join(dir, "s.jsonl");
    const backup = join(dir, "backup");
    const log = new EventLog(file);
    const store = log.recording;
    if (!store) throw new Error("missing store");
    let requests = 0;
    let executions = 0;
    log.append(START);
    store.flush();
    log.subscribe((event) => {
      if (event.type === "request")
        log.append({
          type: "ext/event",
          at: "t",
          source: "fixture",
          kind: "request-observed",
          payload: {},
        });
    });
    writeFileSync(store.directory, "blocked");
    const bodies: string[] = [];
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider: {
        model: "m",
        async complete({ messages }, tools, opts) {
          requests++;
          const body = JSON.stringify({ messages, tools });
          bodies.push(body);
          const record = await opts?.record?.(body);
          record?.response(200, "application/json");
          await record?.chunk(Buffer.from(JSON.stringify({ request: requests })));
          await record?.end("complete");
          return requests === 1
            ? { text: "", toolCalls: [{ id: "one", name: "act", args: {} }], stopReason: "tool" }
            : { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
      tools: [
        {
          name: "act",
          description: "act",
          parameters: Type.Object({}),
          async execute(_args, ctx) {
            executions++;
            ctx.output?.write("original text that the model does not receive");
            renameSync(file, backup);
            mkdirSync(file);
            log.append({
              type: "ext/event",
              at: "t",
              source: "fixture",
              kind: "executed",
              payload: {},
            });
            return textResult("short result");
          },
        },
      ],
    });
    const run = agent.prompt("go");
    try {
      expect(await run).toBe("idle");
      expect(store.error).toBeTruthy();
      expect(requests).toBe(2);
      expect(executions).toBe(1);
      expect(agent.running).toBe(false);
      const bufferedCopy = copySession(log.events, { kind: "tree" }, dir, store);
      const copiedEvents = EventLog.load(bufferedCopy.file).events;
      expect(copiedEvents).toEqual([...log.events, expectedSessionIdentity(file)]);
      const request = copiedEvents.findIndex((event) => event.type === "request");
      expect(
        readRequestRecording(bufferedCopy.file, copiedEvents, request)?.outputs?.[0],
      ).toMatchObject({
        original: "original text that the model does not receive",
      });
      // 原对象中的假引用不能参与复制;新日志只认独立JSON捕获后的引用。
      const capturedFile = join(dir, "captured.jsonl");
      const captured = EventLog.create(
        log.events.map((event) =>
          event.type === "ext/event" && event.source === "recording" && event.kind === "tool/output"
            ? {
                ...event,
                payload: { output: { file: "deadbeef.body", bytes: 1 } },
                toJSON: () => event,
              }
            : event,
        ),
        { filePath: capturedFile, sourceRecording: store },
      );
      try {
        expect(captured.events).toEqual(log.events);
        expect(
          readRequestRecording(capturedFile, captured.events, request)?.outputs?.[0],
        ).toMatchObject({
          original: "original text that the model does not receive",
        });
      } finally {
        captured.recording?.dispose();
      }
      expect(store.error).toBeTruthy();
      rmSync(store.directory);
      rmSync(file, { recursive: true });
      renameSync(backup, file);
      await vi.waitFor(() => expect(store.error).toBeUndefined(), { timeout: 2500 });
      expect(executions).toBe(1);
      expect(requests).toBe(2);
      const loaded = EventLog.load(file);
      const index = loaded.events.findIndex((e) => e.type === "request");
      const saved = readRequestRecording(file, loaded.events, index);
      expect(saved?.bodies).toEqual([bodies[0]]);
      expect(saved?.attempts?.[0]?.response).toBe('{"request":1}');
      expect(saved?.outputs?.[0]).toMatchObject({
        original: "original text that the model does not receive",
      });
      expect(
        deriveMessages(loaded.events).find((message) => message.role === "tool")?.content,
      ).toEqual(textResult("short result").content);
      const copy = copySession(loaded.events, { kind: "tree" }, dir, new Recording(file));
      rmSync(store.directory, { recursive: true });
      expect(
        readRequestRecording(bufferedCopy.file, EventLog.load(bufferedCopy.file).events, index)
          ?.outputs,
      ).toEqual(saved?.outputs);
      expect(
        readRequestRecording(copy.file, EventLog.load(copy.file).events, index)?.outputs,
      ).toEqual(saved?.outputs);
      expect(
        readRequestRecording(capturedFile, EventLog.load(capturedFile).events, index)?.outputs,
      ).toEqual(saved?.outputs);
      expect(readRequestRecording(file, loaded.events, index)?.error).toContain("Missing");
      const outputEvent = loaded.events.find(
        (e) => e.type === "ext/event" && e.source === "recording" && e.kind === "tool/output",
      );
      if (outputEvent?.type !== "ext/event") throw new Error("missing output reference");
      const ref = outputEvent.payload.output as { file: string };
      truncateSync(join(copy.file.replace(/\.jsonl$/, ".records"), ref.file), 2);
      expect(readRequestRecording(copy.file, loaded.events, index)?.error).toContain(
        "size mismatch",
      );
    } finally {
      agent.interrupt();
      // 测试失败也解除人为故障,避免把等待中的 Agent 留给下一用例。
      if (store.error) {
        rmSync(file, { recursive: true, force: true });
        writeFileSync(file, "");
        rmSync(store.directory, { recursive: true, force: true });
        store.flush();
      }
      await run.catch(() => {});
      store.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("断电只留下 fsync 过的字节:发送前请求已落盘,工具开始前调用已落盘,任一同步点之后都能恢复并复制", async () => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "clarook-power-loss-"));
    const file = join(dir, "s.jsonl");
    const paths = new Map<number, string>();
    // 每次 fsync 后的落盘状态:文件路径 → 当时的完整内容。文件所在目录同步过才算有这个文件(Windows 不同步目录)。
    const durable = new Map<string, Buffer>();
    const listed = new Set<string>();
    const points: Map<string, Buffer>[] = [];
    vi.mocked(openSync).mockImplementation((path, flags, mode) => {
      const fd = fs.openSync(path, flags, mode);
      paths.set(fd, String(path));
      return fd;
    });
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      fs.fsyncSync(fd);
      const path = paths.get(fd as number);
      if (!path) throw new Error("fsync of an unknown descriptor");
      if (fs.statSync(path).isDirectory()) {
        for (const name of fs.readdirSync(path)) listed.add(join(path, name));
        return;
      }
      durable.set(path, fs.readFileSync(path));
      points.push(
        new Map([...durable].filter(([at]) => process.platform === "win32" || listed.has(at))),
      );
    });
    const durableEvents = () =>
      (durable.get(file)?.toString("utf8") ?? "")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as AgentEvent);
    const log = new EventLog(file);
    let requests = 0;
    let started = 0;
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider: {
        model: "m",
        async complete({ messages }, _tools, opts) {
          requests++;
          const record = await opts?.record?.(JSON.stringify({ messages }));
          // 此刻请求将要发出:请求事件与之前的工具结果必须已经落盘。
          const saved = durableEvents();
          expect(saved.filter((e) => e.type === "request")).toHaveLength(requests);
          if (requests === 2)
            expect(saved.some((e) => e.type === "tool/result" && e.callId === "one")).toBe(true);
          record?.response(200, "text/event-stream");
          await record?.chunk(Buffer.from(`data: {"request":${requests}}\n\n`));
          await record?.end("complete");
          return requests === 1
            ? { text: "", toolCalls: [{ id: "one", name: "act", args: {} }], stopReason: "tool" }
            : { text: "done", toolCalls: [], stopReason: "end" };
        },
      },
      tools: [
        {
          name: "act",
          description: "act",
          parameters: Type.Object({}),
          async execute(_args, ctx) {
            // 有副作用的工具开始前:调用与开始记录必须已经落盘。工具里的异常会变成工具结果,判据留到外面断言。
            started = durableEvents().filter(
              (e) =>
                (e.type === "assistant/message" && e.toolCalls.length) ||
                (e.type === "ext/event" && e.kind === "tool/start"),
            ).length;
            ctx.output?.write("side effect output");
            return textResult("acted");
          },
        },
      ],
    });
    try {
      log.append(START);
      expect(await agent.prompt("go")).toBe("idle");
      vi.mocked(fsyncSync).mockImplementation(fs.fsyncSync);
      expect([requests, started]).toEqual([2, 2]);
      // 每个同步点之后断电:按当时落盘的字节重建会话,恢复、投影并整树复制(复制读取每份被引用的正文)。
      expect(points.length).toBeGreaterThan(5);
      expect(points.at(-1)?.has(file)).toBe(true);
      for (const [n, point] of points.entries()) {
        const crashed = join(dir, `crash-${n}`);
        for (const [path, bytes] of point) {
          const target = join(crashed, path.slice(dir.length));
          mkdirSync(join(target, ".."), { recursive: true });
          writeFileSync(target, bytes);
        }
        const journal = join(crashed, "s.jsonl");
        if (!existsSync(journal)) continue;
        const restored = EventLog.load(journal, { attach: true });
        try {
          recordUnresolvedCalls(restored);
          deriveMessages(restored.events);
          const copy = copySession(restored.events, { kind: "tree" }, crashed, restored.recording);
          const copied = EventLog.load(copy.file).events;
          for (const [index, event] of copied.entries())
            if (event.type === "request")
              expect(readRequestRecording(copy.file, copied, index)?.error).toBeUndefined();
        } finally {
          restored.recording?.dispose();
        }
      }
    } finally {
      vi.mocked(openSync).mockImplementation(fs.openSync);
      vi.mocked(fsyncSync).mockImplementation(fs.fsyncSync);
      log.recording?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("sessionSync:turn 档回合中途不同步、收尾时在后台同步且正文先于 journal、释放时补齐,off 档从不同步、换回 full 后补齐;两档写给操作系统的内容都完整", async () => {
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "clarook-session-sync-"));
    let syncs = 0;
    // 同步过哪些文件:按打开时的路径记。
    const opened = new Map<number, string>();
    const synced = new Set<string>();
    vi.mocked(openSync).mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      opened.set(fd, String(args[0]));
      return fd;
    });
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      fs.fsyncSync(fd);
      if (fs.fstatSync(fd as number).isDirectory()) return;
      syncs++;
      synced.add(opened.get(fd) as string);
    });
    // 后台同步停在这里,放行后才算落盘。
    const held: (() => void)[] = [];
    vi.mocked(fsync).mockImplementation((fd, done) => {
      syncs++;
      held.push(() => {
        synced.add(opened.get(fd) as string);
        fs.fsync(fd, done);
      });
    });
    try {
      // full 档留下的正文文件(按扩展名)作对照:另两档推迟删除的明文响应最后也要删掉。
      let kept: string[] | undefined;
      for (const mode of ["full", "turn", "off"] as const) {
        setSessionSync(mode);
        syncs = 0;
        synced.clear();
        // 请求发出时与工具开始时各记一次当时的同步次数。
        const during: number[] = [];
        let requests = 0;
        const log = new EventLog(join(dir, `${mode}.jsonl`));
        const agent = new Agent({
          onContinuationError: (error) => {
            throw error;
          },
          log,
          provider: {
            model: "m",
            async complete(_input, _tools, opts) {
              const record = await opts?.record?.("{}");
              during.push(syncs);
              await record?.chunk(Buffer.from("data: {}\n\n"));
              await record?.end("complete");
              return ++requests === 1
                ? {
                    text: "",
                    toolCalls: [{ id: "one", name: "act", args: {} }],
                    stopReason: "tool",
                  }
                : { text: "done", toolCalls: [], stopReason: "end" };
            },
          },
          tools: [
            {
              name: "act",
              description: "act",
              parameters: Type.Object({}),
              async execute() {
                during.push(syncs);
                return textResult("acted");
              },
            },
          ],
        });
        try {
          log.append(START);
          expect(await agent.prompt("go"), mode).toBe("idle");
          if (mode !== "full") expect(during, mode).toEqual([0, 0, 0]);
          if (mode === "off") expect(syncs).toBe(0);
          else expect(syncs, mode).toBeGreaterThan(0);
          if (mode === "turn") {
            // 后台还在同步正文时回合已经结束;这时又记下的正文与事件,落盘次序也不能反。
            const journal = log.path as string;
            expect(synced.has(journal)).toBe(false);
            const late = log.recording?.open("late");
            late?.write("late body");
            log.append({ type: "user/message", at: "t8", text: "late" });
            const body = join(journal.replace(/\.jsonl$/, ".records"), late?.ref.file as string);
            await vi.waitFor(() => {
              for (const release of held.splice(0)) release();
              expect(synced.has(journal)).toBe(true);
            });
            const order = [...synced];
            expect(order.indexOf(journal)).toBe(order.length - 1);
            expect(order).toContain(body);
            fs.rmSync(body);
          }
          // 进程此刻被杀也不丢:文件里已有全部事件。
          expect(EventLog.load(log.path as string).events, mode).toEqual(log.events);
          const records = (log.path as string).replace(/\.jsonl$/, ".records");
          const kinds = readdirSync(records)
            .map((name) => name.replace(/^.*\./, ""))
            .sort();
          kept ??= kinds;
          expect(kinds, mode).toEqual(kept);
          const journal = log.path as string;
          synced.clear();
          log.append({ type: "user/message", at: "t9", text: "tail" });
          if (mode === "turn") {
            // 回合之外追加的尾部没有持久点:释放时补上。
            log.recording?.dispose();
            expect(synced.has(journal)).toBe(true);
          }
          if (mode === "off") {
            // 换回 full:off 期间跳过的正文和 journal 在下一个持久点补齐,盘上的事件不指向没同步的正文。
            setSessionSync("full");
            await log.checkpoint();
            expect([...synced].sort()).toEqual(
              [journal, ...readdirSync(records).map((name) => join(records, name))].sort(),
            );
          }
        } finally {
          log.recording?.dispose();
        }
      }
    } finally {
      setSessionSync("full");
      vi.mocked(fsyncSync).mockImplementation(fs.fsyncSync);
      vi.mocked(fsync).mockImplementation(fs.fsync);
      vi.mocked(openSync).mockImplementation(fs.openSync);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("写入积压达到上限时停止当前工具,保存恢复前拒绝新任务且不重跑未知结果", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-record-full-"));
    const file = join(dir, "s.jsonl");
    const backup = join(dir, "backup");
    const log = new EventLog(file, 8192);
    const store = log.recording;
    if (!store) throw new Error("missing store");
    let requests = 0;
    let executions = 0;
    log.append(START);
    store.flush();
    renameSync(file, backup);
    mkdirSync(file);
    const agent = new Agent({
      onContinuationError: (error) => {
        throw error;
      },
      log,
      provider: {
        model: "m",
        async complete() {
          requests++;
          return requests === 1
            ? {
                text: "",
                toolCalls: [
                  { id: "one", name: "act", args: {} },
                  { id: "two", name: "act", args: {} },
                ],
                stopReason: "tool",
              }
            : { text: "saved again", toolCalls: [], stopReason: "end" };
        },
      },
      tools: [
        {
          name: "act",
          description: "act",
          parameters: Type.Object({}),
          async execute(_args, ctx) {
            executions++;
            ctx.output?.write(Buffer.alloc(4096, 97));
            ctx.output?.write(Buffer.alloc(4096, 98));
            if (ctx.signal.aborted) throw new Error("cancelled; external outcome not confirmed");
            return textResult("unexpected");
          },
        },
      ],
    });
    try {
      expect(await agent.prompt("go")).toBe("aborted");
      expect(store.full).toBe(true);
      expect(requests).toBe(1);
      expect(executions).toBe(1);
      expect(log.events.filter((e) => e.type === "tool/result")).toMatchObject([
        { callId: "one", outcome: "unknown" },
        { callId: "two", isError: true },
      ]);
      expect(log.events).toContainEqual(
        expect.objectContaining({ type: "ext/event", source: "recording", kind: "buffer/full" }),
      );
      const count = log.events.length;
      await expect(agent.prompt("blocked")).rejects.toThrow(/Recording buffer full/);
      expect(log.events).toHaveLength(count);
      expect(store.gaps).toBe(1);
      expect(store.pendingBytes).toBeLessThan(8192);
      rmSync(file, { recursive: true });
      renameSync(backup, file);
      store.flush();
      expect(store.full).toBe(false);
      expect(await agent.prompt("continue explicitly")).toBe("idle");
      expect(requests).toBe(2);
      expect(executions).toBe(1);
      store.flush();
      expect(EventLog.load(file).events).toEqual(log.events);
    } finally {
      store.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("落盘再加载,事件逐字节一致(回放地基)", () => {
    const dir = mkdtempSync(join(tmpdir(), "kernel-"));
    const file = join(dir, "s.jsonl");
    try {
      const empty = EventLog.create([], { filePath: file });
      expect(empty.events).toEqual([]);
      expect(existsSync(file)).toBe(false);
      empty.recording?.dispose();
      const log = EventLog.create(SESSION, { filePath: file });
      const loaded = EventLog.load(file);
      expect(loaded.events).toEqual(SESSION);
      rmSync(file);
      mkdirSync(file);
      log.append(ASK);
      expect(log.recording?.error).toBeTruthy();
      expect(log.events).toEqual([...SESSION, ASK]);
      rmSync(file, { recursive: true });
      writeFileSync(file, `${SESSION.map((e) => JSON.stringify(e)).join("\n")}\n`);
      log.recording?.flush();
      expect(log.recording?.error).toBeUndefined();
      expect(EventLog.load(file).events).toEqual([...SESSION, ASK]);
      // 有限原文缓冲耗尽后保留前缀和缺口;恢复后仅新正文继续捕获。
      const limited = new Recording(join(dir, "limited.jsonl"), 4);
      const gapLog = new EventLog();
      limited.onGap = (ref) =>
        gapLog.append({
          type: "ext/event",
          at: "t",
          source: "recording",
          kind: "body/gap",
          payload: { ref },
        });
      const body = limited.open("large response");
      gapLog.append({
        type: "ext/event",
        at: "t",
        source: "recording",
        kind: "http/start",
        payload: { request: 0, attempt: 1, sent: body.ref, received: body.ref },
      });
      body.write("a");
      const hold = `${limited.directory}-hold`;
      renameSync(limited.directory, hold);
      writeFileSync(limited.directory, "blocked");
      body.write("bcde");
      body.write("fghi");
      expect(body.ref.missingFrom).toBe(5);
      expect(limited.gaps).toBe(1);
      rmSync(limited.directory);
      renameSync(hold, limited.directory);
      limited.flush();
      body.write("later");
      expect(limited.read({ ...body.ref, bytes: body.bytes })).toBe("abcde");
      const unfinished = readRequestRecording(
        limited.journal,
        gapLog.events,
        0,
        "received",
        limited,
      );
      expect(unfinished?.error).toContain("Recording gap");
      expect(unfinished?.attempts?.[0]?.body?.read()).toBe("abcde");
      expect(gapLog.events[0]).toMatchObject({ payload: { received: { file: body.ref.file } } });
      if (gapLog.events[0]?.type !== "ext/event") throw new Error("missing start");
      expect(gapLog.events[0].payload.received).not.toHaveProperty("missingFrom");
      const next = limited.open("next response");
      next.write("ok");
      limited.flush();
      expect(next.ref.missingFrom).toBeUndefined();
      expect(limited.read(next.ref)).toBe("ok");
      const copied = new Recording(join(dir, "copy.jsonl"), 2);
      try {
        limited.copy({ ...body.ref, bytes: body.bytes }, copied);
        copied.flush();
        expect(copied.read(body.ref)).toBe("abcde");
      } finally {
        copied.dispose();
      }
      limited.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("请求类正文压缩保存:跨关键帧逐字节读回、体积随请求数线性增长、分叉副本带上字典链;收完的响应压缩后删明文", () => {
    const dir = mkdtempSync(join(tmpdir(), "kernel-zstd-"));
    try {
      const store = new Recording(join(dir, "s.jsonl"));
      // 40 份同标签正文,每份是上一份的前缀延伸,跨过 32 份一次的关键帧。
      const bodies: string[] = [];
      let context = "";
      for (let i = 0; i < 40; i++) {
        context += `{"role":"tool","content":"result ${i} ${"x".repeat(2000 + i)}"},`;
        bodies.push(`{"messages":[${context}],"tools":["read","bash"]}`);
      }
      const refs = bodies.map((body) => store.put("HTTP request JSON", body));
      store.flush();
      const reopened = new Recording(store.journal);
      expect(refs.map((ref) => reopened.read(ref))).toEqual(bodies);
      const raw = bodies.reduce((n, body) => n + body.length, 0);
      const stored = readdirSync(store.directory).reduce(
        (n, name) => n + statSync(join(store.directory, name)).size,
        0,
      );
      expect(stored).toBeLessThan(raw / 20);
      // 副本只拿到最后一份的引用,字典链要一起复制过去才能独立解压。
      const copy = new Recording(join(dir, "copy.jsonl"));
      store.copy(refs.at(-1) as ContentRef, copy);
      copy.flush();
      expect(new Recording(copy.journal).read(refs.at(-1) as ContentRef)).toBe(bodies.at(-1));

      const response = store.open("HTTP response body");
      const sse = Array.from({ length: 200 }, (_, i) => `data: {"delta":"${i}"}\n\n`).join("");
      response.write(sse);
      const plain = { ...response.ref, bytes: response.bytes };
      const compressed = store.compress(plain);
      if (!compressed) throw new Error("expected a compressed copy");
      store.flush();
      store.removeBody(plain);
      expect(existsSync(join(store.directory, plain.file))).toBe(false);
      expect(new Recording(store.journal).read(compressed)).toBe(sse);
      // 文件改前内容每个文件一条链,字典只在最近使用的少数路径里保留:被挤出的路径下一份是关键帧,
      // 盘上新旧两种正文(带字典引用与关键帧)重新打开后都能读回。
      const files = Array.from({ length: 70 }, (_, i) => `file before /f${i}`);
      const versions = (i: number, n: number) => `${"line\n".repeat(500)}${i}:${n}`;
      const first = files.map((label, i) => store.put(label, versions(i, 0), { bounded: true }));
      const evicted = store.put(files[0] as string, versions(0, 1), { bounded: true });
      const recent = store.put(files[69] as string, versions(69, 1), { bounded: true });
      const dictionaryName = (ref: ContentRef) =>
        readFileSync(join(store.directory, ref.file)).readUInt16LE(4);
      expect(dictionaryName(evicted)).toBe(0);
      expect(dictionaryName(recent)).toBeGreaterThan(0);
      // 以 zstd 字典魔数开头的内容不能当字典用;下一份仍能存进去并读回。
      const magic = Buffer.concat([Buffer.from([0x37, 0xa4, 0x30, 0xec]), Buffer.alloc(200, 7)]);
      const magicRef = store.put("file before /magic", magic, { bounded: true });
      const afterMagic = store.put("file before /magic", "next version", { bounded: true });
      store.flush();
      const again = new Recording(store.journal);
      expect(first.map((ref) => again.read(ref))).toEqual(files.map((_, i) => versions(i, 0)));
      expect([again.read(evicted), again.read(recent), again.read(afterMagic)]).toEqual([
        versions(0, 1),
        versions(69, 1),
        "next version",
      ]);
      expect(Buffer.from(again.readBytes(magicRef)).equals(magic)).toBe(true);
      again.dispose();
      // 整份没写进去的请求正文是缺口,不是损坏:分叉复制不能因此失败。
      const tiny = new Recording(join(dir, "tiny.jsonl"), 4);
      const lost = tiny.put("HTTP request JSON", "x".repeat(4096));
      expect(lost.missingFrom).toBe(0);
      const fork = new Recording(join(dir, "fork.jsonl"));
      tiny.copy(lost, fork);
      fork.flush();
      expect(fork.error).toBeUndefined();
      for (const r of [store, reopened, copy, tiny, fork]) r.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("订阅读取独立快照:外部修改不能改变事实或恢复后的投影;保存观察者追加的事实恢复后顺序一致", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-snapshot-"));
    const file = join(dir, "s.jsonl");
    const event: AgentEvent = {
      type: "ext/event",
      at: "t",
      source: "fixture",
      kind: "snapshot",
      payload: { nested: { value: "original" } },
    };
    const keys: string[] = [];
    const initial: AgentEvent[] = [
      START,
      ASK,
      {
        ...event,
        toJSON(key: string) {
          keys.push(key);
          return event;
        },
      } as AgentEvent,
      event,
    ];
    const log = EventLog.create(initial, { filePath: file });
    try {
      expect(keys).toEqual([""]);
      initial.splice(0);
      (event.payload.nested as { value: string }).value = "changed outside log";
      const before = log.events;
      const captured = before.at(-1);
      expect(captured).toMatchObject({ payload: { nested: { value: "original" } } });
      if (captured?.type !== "ext/event") throw new Error("missing snapshot");
      expect(Reflect.set(captured.payload.nested as object, "value", "changed by reader")).toBe(
        false,
      );
      expect(() => Array.prototype.reverse.call(before)).toThrow(TypeError);
      expect(() => Array.prototype.splice.call(before, 1, 1)).toThrow(TypeError);
      expect(before[2]).not.toBe(captured);
      if (before[2]?.type !== "ext/event") throw new Error("missing independent snapshot");
      expect(before[2].payload).not.toBe(captured.payload);
      const seen: string[] = [];
      const off = log.subscribe((e) => seen.push(e.type));
      log.append({ type: "context/edit", at: "t", target: 1, field: "content", value: "edited" });
      off();
      expect(before).toHaveLength(4);
      expect(deriveMessages(before).map((message) => message.content)).toEqual([
        START.system,
        ASK.text,
      ]);
      expect(log.events[1]).toEqual(ASK);
      expect(deriveMessages(log.events).map((message) => message.content)).toEqual([
        START.system,
        "edited",
      ]);
      log.recording?.flush();
      const loaded = EventLog.load(file);
      expect(loaded.events).toEqual(log.events);
      expect(deriveMessages(loaded.events)).toEqual(deriveMessages(log.events));
      expect(Reflect.set(loaded.events, "1", START)).toBe(false);
      const unallocated = join(dir, "unallocated");
      const bad: AgentEvent & { toJSON(): undefined } = {
        ...ASK,
        toJSON: () => undefined,
      };
      expect(() =>
        EventLog.create([START, bad], { filePath: join(unallocated, "bad.jsonl") }),
      ).toThrow();
      expect(existsSync(unallocated)).toBe(false);
      const sparse = new Array<AgentEvent>(2);
      sparse[0] = START;
      expect(() => EventLog.create(sparse)).toThrow();
      expect(() =>
        EventLog.create(sparse, { filePath: join(unallocated, "sparse.jsonl") }),
      ).toThrow();
      expect(existsSync(unallocated)).toBe(false);

      // 保存状态观察者追加事实时,接纳顺序、事件身份与恢复后的顺序必须一致。
      const store = log.recording;
      if (!store) throw new Error("missing recording");
      const backup = join(dir, "backup");
      const beforeNested = log.events.length;
      let nestedIndex: number | undefined;
      let nested = false;
      const observed: { event: AgentEvent; index: number }[] = [];
      const stopEvents = log.subscribe((event, index) => observed.push({ event, index }));
      const stopSaving = store.subscribe(() => {
        if (!store.error || nested) return;
        nested = true;
        nestedIndex = log.append({ type: "user/message", at: "t", text: "B" });
      });
      renameSync(file, backup);
      mkdirSync(file);
      const outerIndex = log.append({ type: "user/message", at: "t", text: "A" });
      stopSaving();
      stopEvents();
      expect(nested).toBe(true);
      expect(outerIndex).toBe(beforeNested);
      expect(nestedIndex).toBe(beforeNested + 1);
      expect(log.events.slice(beforeNested)).toMatchObject([{ text: "A" }, { text: "B" }]);
      for (const item of observed) expect(log.events[item.index]).toBe(item.event);
      expect(seen).toEqual(["context/edit"]);
      rmSync(file, { recursive: true });
      renameSync(backup, file);
      store.flush();
      expect(EventLog.load(file).events).toEqual(log.events);
      store.dispose();
      const closed = log.events;
      const messages = deriveMessages(closed);
      expect(() => log.append(ASK)).toThrow("Recording is closed");
      expect(log.events).toBe(closed);
      expect(deriveMessages(log.events)).toEqual(messages);
    } finally {
      log.recording?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("deriveMessages", () => {
  it("完整会话投影为模型可见序列", () => {
    expect(deriveMessages(SESSION)).toEqual([
      { role: "system", content: "你是测试用 agent。" },
      { role: "user", content: "读一下 a.txt" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "c1", name: "read", args: { path: "a.txt" } }],
      },
      {
        role: "tool",
        callId: "c1",
        name: "read",
        content: textResult("hello").content,
        isError: false,
      },
      { role: "assistant", content: "内容是 hello。", toolCalls: [] },
    ]);
  });

  it("interrupt 不投影;aborted 半截消息照常投影(真相不丢)", () => {
    const events: AgentEvent[] = [
      START,
      ASK,
      { type: "session/interrupt", at: "t2" },
      { type: "assistant/message", at: "t3", text: "我正要", toolCalls: [], stopReason: "aborted" },
    ];
    const msgs = deriveMessages(events);
    expect(msgs).toHaveLength(3);
    expect(msgs[2]).toEqual({ role: "assistant", content: "我正要", toolCalls: [] });
  });

  it("同一日志投影不受读取者修改影响,原样消息复用同一对象;upTo 与切片前缀等价;显式编辑只换被编辑的那条", () => {
    for (const rich of [false, true]) {
      const log = new EventLog();
      for (const event of SESSION)
        log.append(
          event.type === "tool/result" && rich ? { ...event, ...textResult("hello") } : event,
        );
      const original = JSON.stringify(log.events);
      const message = deriveMessages(log.events).find((item) => item.role === "tool");
      if (message?.role !== "tool") throw new Error("missing projected result");
      expect(() => message.content.push({ type: "text", text: "unrecorded" })).toThrow(TypeError);
      expect(() => Object.assign(message.content[0] ?? {}, { text: "unrecorded" })).toThrow(
        TypeError,
      );
      expect(deriveMessages(log.events).find((item) => item.role === "tool")).toBe(message);
      expect(message.content).toEqual(textResult("hello").content);
      expect(JSON.stringify(log.events)).toBe(original);
    }
    const log = new EventLog();
    for (const event of SESSION) log.append(event);
    const first = deriveMessages(log.events);
    const original = structuredClone(first);
    for (const message of first) Reflect.set(message, "content", "changed by reader");
    const again = deriveMessages(log.events);
    expect(again).toEqual(original);
    for (const [i, message] of again.entries()) expect(message).toBe(first[i]);
    const prefix = composeContext(log.events.slice(0, 3));
    const bounded = composeContext(log.events, 3);
    expect(bounded.messages).toEqual(prefix.messages);
    expect(bounded.provenance).toEqual(prefix.provenance);
    expect(bounded.messages.length).toBeLessThan(first.length);

    log.append({ type: "context/edit", at: "t5", target: 1, field: "content", value: "新问题" });
    const edited = deriveMessages(log.events);
    expect(edited[1]).toEqual({ role: "user", content: "新问题", edited: true });
    expect(edited[1]).not.toBe(first[1]);
    expect(edited[2]).toBe(first[2]);
    expect(first).toEqual(original);
    expect(log.events[1]).toEqual(ASK);
  });
});
