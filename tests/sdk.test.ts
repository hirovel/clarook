import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { Type } from "@sinclair/typebox";
import { expect, it } from "vitest";
import { changeContext } from "../src/context-edit.js";
import { usageTotals } from "../src/cost.js";
import {
  createDefaultSessionHost,
  createSessionHost,
  EventLog,
  type Provider,
  TaskSessions,
} from "../src/sdk.js";
import { systemAt, systemText } from "../src/system-prompt.js";
import { textResult } from "../src/tool-result.js";
import { testModel } from "./helpers/model.js";
import { testDirectory } from "./helpers/setup.js";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function blockJournal(file: string): () => void {
  const backup = `${file}.backup`;
  renameSync(file, backup);
  mkdirSync(file);
  return () => {
    if (existsSync(backup)) {
      rmdirSync(file);
      renameSync(backup, file);
    }
  };
}

function projectExtension(cwd: string) {
  const source = join(cwd, "release.mjs");
  const trace = join(cwd, "extension.txt");
  writeFileSync(
    source,
    String.raw`
    import { appendFileSync } from "node:fs";
    const note = text => appendFileSync(${JSON.stringify(trace)}, text + "\n");
    export default () => ({
      onLifecycle(event) {
        if (event.type === "session_start") note(event.reason);
        if (event.type === "session_shutdown") note("shutdown");
      },
      onResourcesDiscover() {
        return { skillPaths: ["SKILL.md"], promptPaths: ["review.md"] };
      },
      dispose() { note("dispose"); }
    });
  `,
  );
  writeFileSync(
    join(cwd, "SKILL.md"),
    "---\nname: release\ndescription: Release checks\n---\nCheck release.",
  );
  writeFileSync(join(cwd, "review.md"), "Review $ARGUMENTS");
  return {
    extensions: { cwd, paths: [source] },
    notices: () => readFileSync(trace, "utf8").trim().split("\n"),
  };
}

it("关闭时中断当前请求，磁盘故障交回调用方，修复后仅补写且可重新取锁", async () => {
  const cwd = testDirectory("sdk-close-");
  const file = join(cwd, "session.jsonl");
  const { extensions, notices } = projectExtension(cwd);
  const log = EventLog.create(
    [{ type: "session/start", at: "t", model: "local", system: "Test session" }],
    { filePath: file },
  );
  let requests = 0;
  let executions = 0;
  const inSecondRequest = latch();
  const provider: Provider = {
    model: "local",
    async complete(_input, _tools, options) {
      requests++;
      if (requests === 1)
        return {
          text: "",
          toolCalls: [{ name: "increment", id: "count", args: {} }],
          usage: { inputTokens: 10, outputTokens: 2 },
          stopReason: "tool",
        };
      const signal = options?.signal;
      if (!signal) throw new Error("Expected an abort signal");
      inSecondRequest.resolve();
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return { text: "Partial reply", toolCalls: [], stopReason: "aborted" };
    },
  };
  const host = await createSessionHost({
    log,
    provider,
    extensions,
    tools: [
      {
        name: "increment",
        description: "Increment the counter",
        parameters: Type.Object({}),
        async execute() {
          executions++;
          return textResult("Incremented");
        },
      },
    ],
    onContinuationError(error) {
      throw error;
    },
  });
  let repair: (() => void) | undefined;
  try {
    const work = host.prompt("Increment once");
    await inSecondRequest.promise;
    host.enqueue("Later");
    repair = blockJournal(file);
    const attempt = host.close();
    expect(host.close()).toBe(attempt);
    await expect(attempt).rejects.toThrow(file);
    await expect(work).resolves.toBe("aborted");
    expect(() => host.enqueue("Another task")).toThrow();
    await expect(async () => host.prompt("Restart")).rejects.toThrow();
    expect(() => EventLog.load(file, { attach: true })).toThrow(/in use/i);

    expect(notices()).toEqual(["new", "shutdown", "dispose"]);
    const expected = host.events;
    expect(expected.filter((e) => e.type === "user/message").map((e) => e.text)).toEqual([
      "Increment once",
    ]);
    repair();
    await host.close();
    expect(notices()).toEqual(["new", "shutdown", "dispose"]);
    const restored = EventLog.load(file, { attach: true });
    try {
      expect(restored.events).toEqual(expected);
      expect(usageTotals(restored.events)).toMatchObject({
        requests: 1,
        inputTokens: 10,
        outputTokens: 2,
      });
      expect(requests).toBe(2);
      expect(executions).toBe(1);
      changeContext(restored, { type: "set-system", target: 0, value: "User-edited system" });
      const resumed = await createSessionHost({
        log: restored,
        provider,
        extensions,
        tools: [],
        onContinuationError(error) {
          throw error;
        },
      });
      try {
        expect(notices().at(-1)).toBe("resume");
        expect(resumed.resources.skills.map((item) => item.name)).toContain("release");
        expect(resumed.resources.templates.map((item) => item.name)).toContain("review");
        expect(systemText(systemAt(resumed.events))).toBe("User-edited system");
      } finally {
        await resumed.close();
      }
    } finally {
      restored.recording?.dispose();
    }
  } finally {
    repair?.();
    await host.close();
  }
});

it("工厂失败与发现中止时释放各自已创建的实例，日志仍归应用", async () => {
  const cwd = testDirectory("sdk-extension-failure-");
  const { extensions, notices } = projectExtension(cwd);
  const broken = join(cwd, "broken.mjs");
  writeFileSync(
    broken,
    'export default () => { throw new Error("Release configuration missing"); };',
  );
  const file = join(cwd, "session.jsonl");
  const log = new EventLog(file);
  const options = {
    log,
    tools: [],
    provider: {
      model: "local",
      async complete() {
        throw new Error("Unexpected request");
      },
    },
    onContinuationError(error: unknown) {
      throw error;
    },
  };
  try {
    await expect(
      createSessionHost({
        ...options,
        extensions: { cwd, paths: [...extensions.paths, broken] },
      }),
    ).rejects.toThrow("Release configuration missing");
    expect(notices()).toEqual(["dispose"]);

    const waiting = join(cwd, "waiting.mjs");
    writeFileSync(
      waiting,
      `export default ({log}) => ({
      onResourcesDiscover() {
        log.append({type:"ext/event", at:"t", source:"release", kind:"waiting", payload:{}});
        return new Promise(() => {});
      }
    });`,
    );
    const controller = new AbortController();
    const off = log.subscribe((event) => {
      if (event.type === "ext/event" && event.kind === "waiting") controller.abort();
    });
    try {
      await expect(
        createSessionHost({
          ...options,
          extensions: {
            cwd,
            paths: [...extensions.paths, waiting],
            startupSignal: controller.signal,
          },
        }),
      ).rejects.toThrow(/abort|cancel/i);
      expect(notices()).toEqual(["dispose", "new", "shutdown", "dispose"]);
    } finally {
      off();
    }
    expect(() => EventLog.load(file, { attach: true })).toThrow(/in use/i);
    log.append({ type: "user/message", at: "t", text: "Still writable" });
    await log.checkpoint();
    expect(EventLog.load(file).events).toEqual(log.events);
  } finally {
    log.recording?.dispose();
  }
});

it("跨文件恢复只在候选成功后切换订阅和工具，否决、失败与取消仍可在原会话工作", async () => {
  const cwd = testDirectory("sdk-switch-");
  const source = new EventLog(join(cwd, "a.jsonl"));
  const file = join(cwd, "b.jsonl");
  const target = EventLog.create(
    [{ type: "session/start", at: "t", model: "B", system: "Review B" }],
    { filePath: file },
  );
  await target.checkpoint();
  target.recording?.dispose();
  const seen: string[] = [];
  const provider = (name: string): Provider => ({
    model: name,
    async complete(input) {
      return {
        text: `${name}: ${input.messages.at(-1)?.content}`,
        stopReason: "end",
        toolCalls: [],
      };
    },
  });
  let veto = true;
  const host = await createSessionHost({
    log: source,
    tools: [],
    provider: provider("A"),
    onContinuationError(error) {
      throw error;
    },
    beforeOperationHandlers: [
      {
        source: "review",
        handler(event) {
          if (event.action === "resume" && veto) return { action: "veto" };
        },
      },
    ],
  });
  const off = host.subscribe((event) => {
    if (event.type === "assistant/message") seen.push(event.text);
  });
  try {
    await expect(
      host.switchSession(file, () => {
        throw new Error("Veto ignored");
      }),
    ).resolves.toEqual({ status: "vetoed", source: "review" });
    veto = false;
    await expect(
      host.switchSession(file, () => {
        throw new Error("Project B unavailable");
      }),
    ).rejects.toThrow("Project B unavailable");
    const entered = latch();
    const interrupted = host.switchSession(file, async (_log, signal) => {
      entered.resolve();
      await new Promise<void>((done) =>
        signal.addEventListener("abort", () => done(), { once: true }),
      );
      throw new Error("Cancelled preparation");
    });
    await entered.promise;
    await expect(host.prompt("Too early")).rejects.toThrow();
    host.interrupt();
    await expect(interrupted).resolves.toEqual({ status: "cancelled" });
    await host.prompt("Still in A");
    await expect(
      host.switchSession(file, (log) => {
        expect(log.path).toBe(file);
        return {
          tools: [],
          provider: provider("B"),
          onContinuationError(error) {
            throw error;
          },
        };
      }),
    ).resolves.toEqual({ status: "accepted" });
    await host.prompt("Now in B");
    expect(seen).toEqual(["A: Still in A", "B: Now in B"]);
    expect(host.events).not.toContainEqual(
      expect.objectContaining({ type: "user/message", text: "Still in A" }),
    );
  } finally {
    off();
    await host.close();
  }
  expect(EventLog.load(file).events).toContainEqual(
    expect.objectContaining({ text: "B: Now in B" }),
  );
  expect(EventLog.load(join(cwd, "a.jsonl")).events).not.toContainEqual(
    expect.objectContaining({ text: "B: Now in B" }),
  );
});

it("创建时保留未接管的日志；关闭成功创建的宿主时等待后台子树并报告子日志路径", async () => {
  const file = join(testDirectory("sdk-child-"), "parent.jsonl");
  const log = new EventLog(file);
  const tasks = new TaskSessions(log);
  let runs = 0;
  let requests = 0;
  const provider: Provider = {
    model: "local",
    async complete() {
      return ++requests === 1
        ? {
            text: "",
            stopReason: "tool",
            toolCalls: [
              { name: "task", id: "delegate", args: { task: "Child", background: true } },
            ],
          }
        : { text: "Parent done", stopReason: "end", toolCalls: [] };
    },
  };
  const onContinuationError = (error: unknown) => {
    throw error;
  };
  const task = tasks.tool({
    model: testModel(provider),
    tools: [],
    onContinuationError,
    async runner({ signal }) {
      runs++;
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return { text: "Closing child", status: "partial" };
    },
  });
  const options = { log, provider, tools: [task], onContinuationError };
  let repair: (() => void) | undefined;
  let host: Awaited<ReturnType<typeof createSessionHost>> | undefined;
  try {
    await expect(
      createSessionHost({ ...options, tasks: new TaskSessions(new EventLog()) }),
    ).rejects.toThrow();
    const start = {
      type: "session/start",
      at: "t",
      model: "local",
      system: "Test session",
    } as const;
    log.append(start);
    await log.checkpoint();
    expect(EventLog.load(file).events).toEqual([start]);

    host = await createSessionHost({ ...options, tasks });
    await host.prompt("Delegate");
    const run = tasks.runs()[0];
    if (!run?.sessionPath) throw new Error("Expected a running child with a journal");
    expect(run.status).toBe("running");
    const childFile = run.sessionPath;
    const otherPath = join(testDirectory("sdk-background-switch-"), "b.jsonl");
    const other = EventLog.create([start], { filePath: otherPath });
    await other.checkpoint();
    other.recording?.dispose();
    await expect(
      host.switchSession(otherPath, () => ({ provider, tools: [], onContinuationError })),
    ).resolves.toEqual({ status: "accepted" });
    expect(tasks.runs()[0]?.status).toBe("running");
    await expect(
      host.switchSession(file, () => {
        throw new Error("Retained task tree was reopened");
      }),
    ).resolves.toEqual({ status: "accepted" });
    await host.switchSession(otherPath, () => ({ provider, tools: [], onContinuationError }));
    repair = blockJournal(childFile);
    await expect(host.close()).rejects.toThrow(run.sessionPath);
    expect(() => EventLog.load(childFile, { attach: true })).toThrow(/in use/i);
    repair();
    await host.close();
    for (const path of [file, run.sessionPath]) {
      const reopened = EventLog.load(path, { attach: true });
      try {
        if (path === run.sessionPath)
          expect(reopened.events.filter((e) => e.type === "task/end")).toMatchObject([
            { run: run.run, status: "partial" },
          ]);
      } finally {
        reopened.recording?.dispose();
      }
    }
    expect(requests).toBe(2);
    expect(runs).toBe(1);
  } finally {
    tasks.stopAll();
    repair?.();
    await host?.close();
    log.recording?.dispose();
  }
});

it("SDK 预览与切换同一日志的路线，重开后按选中路线继续", async () => {
  const file = join(testDirectory("sdk-history-"), "routes.jsonl");
  const log = new EventLog(file);
  log.append({ type: "session/start", at: "t", model: "local", system: "Review" });
  const common = log.append({ type: "user/message", at: "t", text: "Common task" });
  log.append({ type: "tools/selection", at: "t", names: ["release_notes"], reason: "search" });
  const original = log.append({ type: "user/message", at: "t", text: "Original route" });
  const encrypted = log.append({
    type: "compaction",
    at: "t",
    coversUpTo: original + 1,
    native: {
      protocol: "openai-responses",
      provider: "other",
      endpoint: "foreign",
      model: "other",
      output: [{ type: "compaction", encrypted_content: "opaque" }],
    },
  });
  log.append({ type: "context/select", at: "t", target: original });
  const requests: string[][] = [];
  const declarations: string[][] = [];
  const provider: Provider = {
    model: "local",
    async complete(input, tools) {
      declarations.push(tools.map((tool) => tool.name));
      requests.push(
        input.messages
          .filter((message) => message.role === "user")
          .map((message) => message.content),
      );
      return { text: "Reviewed", stopReason: "end", toolCalls: [] };
    },
  };
  let decide!: (decision: { action: "veto" }) => void;
  const review = new Promise<{ action: "veto" }>((resolve) => {
    decide = resolve;
  });
  let reviewing = true;
  const open = (log: EventLog) =>
    createSessionHost({
      log,
      provider,
      beforeOperationHandlers: [
        {
          source: "release-review",
          handler(event) {
            if (reviewing && event.action === "select" && event.target.position === common)
              return review;
          },
        },
      ],
      tools: [
        {
          name: "release_notes",
          description: "Read release notes",
          exposure: "deferred",
          parameters: Type.Object({}),
          async execute() {
            throw new Error("Unexpected tool execution");
          },
        },
      ],
      onContinuationError(error) {
        throw error;
      },
    });
  let host = await open(log);
  try {
    const before = host.events;
    expect(host.previewHistory(encrypted).input.native?.endpoint).toBe("foreign");
    await expect(host.selectHistory(encrypted)).rejects.toThrow(/native|provider/i);
    expect(host.events).toBe(before);
    host.setHistoryLabel(original, "Original");
    const beforeReview = host.events;
    const pending = host.selectHistory(common);
    expect(host.running).toBe(true);
    await expect(host.prompt("This must not land in either route")).rejects.toThrow();
    expect(() => host.enqueue("This must not be delivered later")).toThrow();
    decide({ action: "veto" });
    await expect(pending).resolves.toEqual({ status: "vetoed", source: "release-review" });
    expect(host.events).toBe(beforeReview);
    expect(host.historyPositions().find((position) => position.current)?.event).toBe(original);
    reviewing = false;
    await expect(host.selectHistory(common)).resolves.toEqual({ status: "accepted" });
    await host.prompt("Alternative route");
    const alternative = host.historyPositions().find((position) => position.current)?.event;
    expect(alternative).toBeDefined();
    expect(host.previewHistory(original).tools.map((tool) => tool.name)).toEqual(["release_notes"]);
    await expect(host.selectHistory(original)).resolves.toEqual({ status: "accepted" });
    expect(requests).toEqual([["Common task", "Alternative route"]]);
    await host.close();

    host = await open(EventLog.load(file, { attach: true }));
    const positions = host.historyPositions();
    expect(positions.find((position) => position.current)).toMatchObject({
      event: original,
      parent: common,
      label: "Original",
    });
    expect(positions.find((position) => position.event === alternative)?.onRoute).toBe(false);
    await host.prompt("Continue here");
    expect(declarations).toEqual([[], ["release_notes"]]);
    expect(requests).toEqual([
      ["Common task", "Alternative route"],
      ["Common task", "Original route", "Continue here"],
    ]);
  } finally {
    await host.close();
  }
});

it("摘要中断和关闭审核都返回取消，迟到的批准不改变已保存的路线", async () => {
  const file = join(testDirectory("sdk-cancel-route-"), "routes.jsonl");
  const log = new EventLog(file);
  const target = log.append({ type: "session/start", at: "t", model: "local", system: "Review" });
  const original = log.append({ type: "user/message", at: "t", text: "Original route" });
  const modelStarted = latch();
  const reviewStarted = latch();
  const approve = latch();
  const host = await createSessionHost({
    log,
    tools: [],
    provider: {
      model: "local",
      async complete(_input, _tools, options) {
        const signal = options?.signal;
        if (!signal) throw new Error("Missing summary cancellation signal");
        modelStarted.resolve();
        if (!signal.aborted)
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
        return { text: "", toolCalls: [], stopReason: "aborted" };
      },
    },
    onContinuationError(error) {
      throw error;
    },
    beforeOperationHandlers: [
      {
        source: "release-review",
        async handler(event) {
          if (event.action === "select") {
            reviewStarted.resolve();
            await approve.promise;
          }
          return { action: "continue" };
        },
      },
    ],
  });
  try {
    const summary = host.summarizeHistory(target);
    await modelStarted.promise;
    host.interrupt();
    await expect(summary).resolves.toEqual({ status: "cancelled" });
    expect(host.historyPositions().find((position) => position.current)?.event).toBe(original);

    const before = host.events;
    const selection = host.selectHistory(target);
    await reviewStarted.promise;
    await host.close();
    await expect(selection).resolves.toEqual({ status: "cancelled" });
    approve.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(host.events).toBe(before);
    expect(EventLog.load(file).events).toEqual(before);
  } finally {
    approve.resolve();
    await host.close();
  }
});

it("缺省宿主按配置与凭据选模型并带内置工具;未受信项目的设置不生效,key 不进返回值与日志", async () => {
  const key = "sk-fake-default-host-0000";
  const project = testDirectory("sdk-default-");
  writeFileSync(join(project, "a.txt"), "DEFAULT_HOST_MARKER\n");
  mkdirSync(join(project, ".clarook"));
  writeFileSync(
    join(project, ".clarook", "settings.json"),
    JSON.stringify({ tools: { disable: ["fetch"] } }),
  );
  const credentials = join(project, "credentials.json");
  writeFileSync(credentials, JSON.stringify({ local: { apiKey: key } }));
  const bodies: { messages: { role: string; content: string }[] }[] = [];
  const authorization: (string | undefined)[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    bodies.push(JSON.parse(body));
    authorization.push(request.headers.authorization);
    const delta =
      bodies.length === 1
        ? {
            tool_calls: [
              {
                index: 0,
                id: "r1",
                type: "function",
                function: { name: "read", arguments: '{"path":"a.txt"}' },
              },
            ],
          }
        : { content: "done" };
    const frames = [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      {
        choices: [
          { index: 0, delta: {}, finish_reason: bodies.length === 1 ? "tool_calls" : "stop" },
        ],
      },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`${frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  mkdirSync(dirname(process.env.CLAROOK_CONFIG as string), { recursive: true });
  writeFileSync(
    process.env.CLAROOK_CONFIG as string,
    JSON.stringify({
      default: "local/m",
      providers: {
        local: {
          protocol: "openai",
          baseUrl: `http://127.0.0.1:${port}`,
          models: [{ name: "m", contextWindow: 100000 }],
          retry: { maxRetries: 0 },
        },
      },
      defaults: { checkUpdates: false },
    }),
  );
  const saved = process.env.CLAROOK_CREDENTIALS;
  const config = process.env.CLAROOK_CONFIG;
  process.env.CLAROOK_CREDENTIALS = credentials;
  try {
    const opened = await createDefaultSessionHost({ cwd: project });
    try {
      expect(opened).toMatchObject({ model: "local/m", projectResources: "skipped" });
      expect(opened.tools).toEqual(["read", "write", "edit", "bash", "fetch"]);
      await opened.host.prompt("Read a.txt");
      expect(authorization).toEqual([`Bearer ${key}`, `Bearer ${key}`]);
      const result = bodies[1]?.messages.find((m) => m.role === "tool");
      expect(result?.content).toContain("DEFAULT_HOST_MARKER");
    } finally {
      await opened.host.close();
    }
    expect(JSON.stringify(opened)).not.toContain(key);
    expect(readFileSync(opened.sessionFile as string, "utf8")).not.toContain(key);
    // 明确受信时项目的 settings.json 生效:关掉 fetch。
    const trusted = await createDefaultSessionHost({
      cwd: project,
      trust: true,
      log: new EventLog(),
    });
    await trusted.host.close();
    expect(trusted).toMatchObject({ projectResources: "loaded", sessionFile: undefined });
    expect(trusted.tools).not.toContain("fetch");
    await expect(createDefaultSessionHost({ cwd: join(project, "missing") })).rejects.toThrow(
      "cwd is not a directory",
    );
    // 配置路径在调用时取(嵌入方的 import 先于它自己的代码执行);创建中途失败不留会话文件。
    const sessions = join(project, "broken-sessions");
    process.env.CLAROOK_CONFIG = join(project, "broken.json");
    writeFileSync(
      process.env.CLAROOK_CONFIG,
      JSON.stringify({
        ...JSON.parse(readFileSync(config as string, "utf8")),
        sessionsDir: sessions,
        defaults: { checkUpdates: false, compactionPrompt: join(project, "missing.md") },
      }),
    );
    await expect(createDefaultSessionHost({ cwd: project })).rejects.toThrow("missing.md");
    expect(
      readdirSync(sessions, { recursive: true }).filter((file) => String(file).endsWith(".jsonl")),
    ).toEqual([]);
  } finally {
    process.env.CLAROOK_CONFIG = config;
    if (saved === undefined) delete process.env.CLAROOK_CREDENTIALS;
    else process.env.CLAROOK_CREDENTIALS = saved;
    await new Promise((done) => server.close(done));
  }
});
