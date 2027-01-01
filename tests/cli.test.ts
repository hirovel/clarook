// 真实入口:用子进程跑 cli/run.ts,配置从临时文件读(CLAROOK_CONFIG),模型是本机假服务器。
// 覆盖 bootstrap → 配置 → 供应商 → 会话文件 → 输出的整条链路;没有 key、要帮助、正常一跑三种情形。
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import * as http from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCommonArgs } from "../cli/args.js";
import { readCrashLog } from "../cli/crash-log.js";
import { projectTrustKey } from "../cli/project-trust.js";
import { restoreSessionSetup, withCurrentDisplay, withResumedSetup } from "../cli/session-setup.js";
import { projectSessionsKey } from "../cli/sessions.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { deriveMessages } from "../src/messages.js";
import { directoryAt } from "../src/session-directory.js";
import { sessionName } from "../src/session-name.js";
import { testImage } from "./helpers/image.js";
import { expectedSessionIdentity } from "./helpers/session-copy.js";

const TSX = resolve("node_modules/tsx/dist/cli.mjs");
const RUN = resolve("cli/run.ts");
const TUI = resolve("cli/tui.ts");
const MAIN = resolve("cli/main.ts");

function run(
  entry: string,
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    input?: (
      output: { stdout: string; stderr: string },
      send: (text: string) => void,
      end: () => void,
    ) => void;
    /** 起动后立刻写进标准输入;有些入口收到第一行之前不输出。 */
    start?: string;
  },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [TSX, entry, ...args], {
      cwd: opts.cwd,
      env: { ...process.env, NO_COLOR: "1", ...opts.env },
      stdio: [opts.input ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const timeout = opts.input ? setTimeout(() => child.kill(), 15000) : undefined;
    child.stdin?.on("error", () => {});
    if (opts.start) child.stdin?.write(opts.start);
    let stdout = "";
    let stderr = "";
    const interact = () =>
      opts.input?.(
        { stdout, stderr },
        (text) => child.stdin?.write(text),
        () => child.stdin?.end(),
      );
    child.stdout?.on("data", (d) => {
      stdout += d;
      interact();
    });
    child.stderr?.on("data", (d) => {
      stderr += d;
      interact();
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolveRun({ code, stdout, stderr });
    });
  });
}

async function fakeModel(): Promise<{
  url: string;
  calls: number;
  bodies: readonly string[];
  close(): Promise<void>;
}> {
  const state = { calls: 0, bodies: [] as string[], broken: false };
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      state.calls += 1;
      state.bodies.push(raw);
      if (raw.includes("REJECT PROBE")) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end('{"error":{"message":"rejected"}}');
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const body = JSON.parse(raw) as { messages: { role: string; content: string }[] };
      const user = [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      const results = body.messages.filter((m) => m.role === "tool");
      // 审批探针:先要一次读和一次改,拿到结果后把工具结果原样说出来。
      // 工具跑完之后的那次请求被拒。
      if (String(user).includes("REJECTED") && results.length) return res.end("data: broken\n\n");
      const probe = String(user).includes("APPROVAL PROBE")
        ? [
            ["read", { path: "AGENTS.md" }],
            ["edit", { path: "AGENTS.md", edits: [{ oldText: "UNIQUE", newText: "EDITED" }] }],
          ]
        : String(user).includes("BACKGROUND PROBE")
          ? // 后台进程换到根目录:Windows 上活着的进程占着它的工作目录,临时目录会删不掉。
            [["bash", { command: "(cd / && sleep 30) & echo started" }]]
          : String(user).includes("EXAMPLES PROBE")
            ? // limit 发成字符串:按 schema 转成整数,说明扩展里的 Type 与内核认得的是同一套。
              [
                ["find_todos", { path: "app.ts", limit: "1" }],
                ["find_todos", { path: "AGENTS.md" }],
                ["write", { path: ".env", content: "KEY=1" }],
              ]
            : String(user).includes("NARRATED PROBE")
              ? [["read", { path: "AGENTS.md" }]]
              : undefined;
      if (probe && results.length === 0) {
        const calls = probe.map(([name, args], index) => ({
          index,
          id: `probe_${index}`,
          function: { name, arguments: JSON.stringify(args) },
        }));
        const content = String(user).includes("NARRATED PROBE") ? "Reading first." : null;
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content, tool_calls: calls }, finish_reason: null }] })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 42, completion_tokens: 7 } })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
        return;
      }
      // 断流探针:第一次说到一半就断开,重试时给出完整回答。
      if (String(user).includes("BROKEN PROBE") && !state.broken) {
        state.broken = true;
        const half = { choices: [{ delta: { content: "HALF" }, finish_reason: null }] };
        res.end(`data: ${JSON.stringify(half)}\n\n`);
        return;
      }
      const text = results.length
        ? results.map((m) => JSON.stringify(m.content)).join("\n")
        : `收到:${user}`;
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
      );
      // 截断探针:回答停在输出上限。
      const finish = String(user).includes("LENGTH PROBE") ? "length" : "stop";
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finish }], usage: { prompt_tokens: 42, completion_tokens: 7 } })}\n\n`,
      );
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    get calls() {
      return state.calls;
    },
    bodies: state.bodies,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe("真实入口(子进程)", () => {
  it("RPC 的接纳回执、最终事件、运行中控制与 EOF 经真实双向管道交付", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-rpc-cli-"));
    const config = join(tmp, "config.json");
    const extension = join(tmp, "local.mjs");
    writeFileSync(
      extension,
      `console.log("RPC extension diagnostic"); let deltas = 0; export default (host) => ({
      onInput(event) {
        if (event.source === "rpc" && event.text === "local\u2028处理") return {action:"handled"};
      },
      onStream(update) { if (update.type === "text/delta") deltas++; },
      onContext(messages) { return [...messages, { role: "user", content: "FIXTURE REMINDER" }]; },
      onProviderRequest({ headers, body }) {
        return { headers: { ...headers, "x-fixture-extension": "seen" }, body: { ...body, fixture_note: "rewritten" } };
      },
      onUserShell({ command }) {
        if (command === "never returns") { host.ui.notify("shell hook waiting"); return new Promise(() => {}); }
        if (command === "deploy now") return { action: "handled", result: { content: "sent to the remote runner", isError: false, status: "Remote" } };
      },
      commands: [{ name: "ask", description: "Ask the client", async handler(args, ctx) {
        ctx.ui.notify("asking " + args, "warning");
        const pick = await ctx.ui.select("Pick one", ["first", "second"]);
        const sure = await ctx.ui.confirm("Sure?", "Use " + pick);
        const late = await ctx.ui.input("Unanswered", undefined, { timeout: 20 });
        const session = host.session;
        session.setSessionName("named by extension");
        session.setThinkingLevel("low");
        const tool = (name) => ({ name, description: "Fixture tool", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "ok" }] }; } });
        host.registerTool({ ...tool("stamp"), annotations: { readOnlyHint: true } });
        const stamp = session.getAllTools().includes("stamp") && session.getToolInfo("stamp");
        let refused = ""; try { host.registerTool(tool("read")); } catch (error) { refused = error.message; }
        host.unregisterTool("stamp");
        session.setActiveTools(session.getAllTools().filter((name) => name !== "write"));
        const narrowed = !session.getActiveTools().includes("write") && session.getActiveTools().includes("read");
        ctx.ui.setStatus("ask", JSON.stringify({ pick, sure, late: late ?? null, hasUI: ctx.hasUI, stamp, refused, narrowed, gone: !session.getAllTools().includes("stamp") && !session.getToolInfo("stamp"),
          prompt: (({ cwd, sections }) => cwd === host.cwd && Object.isFrozen(sections) && sections.filter((part) => part.enabled && part.text).map((part) => part.text).join("\\n\\n") === session.getSystemPrompt())(session.getSystemPromptOptions()),
          model: session.getModel(), idle: session.isIdle(), read: session.getAllTools().includes("read"),
          commands: session.getCommands().map((command) => command.name) }));
      } }, { name: "say", description: "Speak for the user", handler(args) {
        host.session.sendUserMessage(args, { images: [${JSON.stringify(testImage)}] });
      } }, { name: "heard", description: "Report stream deltas", handler(args, ctx) {
        if (args) return host.session.setModel("official", args);
        ctx.ui.setStatus("heard", String(deltas));
      } }, { name: "fresh", description: "Start over", async handler(args, ctx) {
        if (args === "broken") return void (await ctx.newSession({ setup() { throw new Error("seed failed"); }, withSession() { throw new Error("must not run"); } }));
        const steps = [];
        await ctx.newSession({
          async setup(seed) {
            steps.push("setup");
            seed.appendEntry("handoff", { from: host.session.getSessionName() });
            seed.appendMessage({ customType: "handoff", text: "Carried over", display: true });
          },
          async withSession(next) {
            steps.push("withSession");
            next.session.setSessionName("seeded");
            let stale = ""; try { host.appendEntry("late", {}); } catch (error) { stale = error.message; }
            next.appendEntry("entered", { steps, stale, moved: next.log !== ctx.log });
          },
        });
      } }],
    });`,
    );
    // CLAROOK_HOME 下的用户级模板:无界面入口也按斜杠调用展开。
    mkdirSync(join(tmp, "prompts"));
    writeFileSync(join(tmp, "prompts", "wait.md"), "Wait until $ARGUMENTS\n");
    let calls = 0;
    let rewritten = 0;
    let reminded = 0;
    let pictured = 0;
    const server = http.createServer((req, res) => {
      let body = "";
      req.setEncoding("utf8").on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        if (
          req.headers["x-fixture-extension"] === "seen" &&
          body.includes('"fixture_note":"rewritten"')
        )
          rewritten++;
        if (body.includes("FIXTURE REMINDER")) reminded++;
        if (body.includes(testImage.data)) pictured++;
        if (body.includes("context summarization assistant")) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            'data: {"choices":[{"delta":{"content":"## Goal\\nSaved summary"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          );
        } else if (++calls === 1) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "rejected by test provider" } }));
        } else {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('data: {"choices":[{"delta":{"content":"holding"},"finish_reason":null}]}\n\n');
        }
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const addr = server.address() as { port: number };
    writeFileSync(
      config,
      JSON.stringify({
        default: "local",
        defaults: {
          extensions: [extension],
          extensionDiscovery: "off",
          preservation: "tokens 1",
          modelCycle: ["local:low"],
          effort: "medium",
          // 模型目录只用随包的那份,不随线上刷新变。
          offline: true,
        },
        providers: {
          test: {
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${addr.port}`,
            apiKey: "fixture",
            models: ["local"],
          },
          // 只有目录里的模型;不发请求。
          official: {
            protocol: "anthropic",
            baseUrl: "https://api.anthropic.com",
            apiKey: "fixture",
            models: [],
          },
        },
      }),
    );
    const child = spawn(process.execPath, [TSX, MAIN, "rpc"], {
      cwd: tmp,
      env: {
        ...process.env,
        CLAROOK_HOME: tmp,
        CLAROOK_CONFIG: config,
        CLAROOK_CREDENTIALS: join(tmp, "absent"),
        OSC7577_TOKEN: "dummy-token",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    const timer = setTimeout(() => child.kill("SIGKILL"), 12000);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    type RecordLine = {
      type: string;
      id?: string;
      command?: string;
      status?: string;
      method?: string;
      message?: string;
      statusText?: string;
      success?: boolean;
      data?: Record<string, unknown>;
      update?: { type?: string };
    };
    const records: RecordLine[] = [];
    const readUntil = async (match: (r: RecordLine) => boolean) => {
      for (;;) {
        const next = await lines.next();
        if (next.done) throw new Error(`RPC closed before the expected record: ${stderr}`);
        const record = JSON.parse(next.value) as RecordLine;
        records.push(record);
        if (match(record)) return record;
      }
    };
    const send = (id: string, type: string, fields = {}) =>
      child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\r\n`);
    const response = (id: string) => readUntil((r) => r.type === "response" && r.id === id);
    try {
      child.stdin.write("bad JSON\n");
      await expect(readUntil((r) => r.command === "parse")).resolves.toMatchObject({
        success: false,
      });
      send("h", "prompt", { message: "local\u2028处理" });
      await expect(response("h")).resolves.toMatchObject({
        success: true,
        data: { disposition: "handled" },
      });
      // 扩展命令经 prompt 调用;对话请求到客户端,答复回到扩展,超时的那一问按取消结算。
      send("ask", "prompt", { message: "/ask now" });
      const request = (method: string) =>
        readUntil((r) => r.type === "extension_ui_request" && r.method === method);
      await expect(request("notify")).resolves.toMatchObject({ message: "asking now" });
      const answer = (id: string | undefined, fields: object) =>
        child.stdin.write(`${JSON.stringify({ type: "extension_ui_response", id, ...fields })}\n`);
      answer((await request("select")).id, { value: "second" });
      answer((await request("confirm")).id, { confirmed: true });
      const unanswered = await request("input");
      expect(JSON.parse((await request("setStatus")).statusText ?? "")).toEqual({
        pick: "second",
        sure: true,
        late: null,
        hasUI: true,
        stamp: {
          name: "stamp",
          description: "Fixture tool",
          exposure: "direct",
          annotations: { readOnlyHint: true },
        },
        refused: "Tool read is already provided by another source.",
        narrowed: true,
        gone: true,
        prompt: true,
        model: { provider: "test", id: "local" },
        idle: true,
        read: true,
        commands: ["ask", "say", "heard", "fresh", "wait"],
      });
      answer(unanswered.id, { value: "too late" });
      await expect(response("ask")).resolves.toMatchObject({ data: { disposition: "handled" } });
      send("by-extension", "get_state");
      expect((await response("by-extension")).data).toMatchObject({
        sessionName: "named by extension",
        thinkingLevel: "low",
      });
      send("f", "prompt", { message: "Reject this request" });
      await expect(response("f")).resolves.toMatchObject({
        success: true,
        data: { disposition: "started" },
      });
      await expect(readUntil((r) => r.type === "agent_settled")).resolves.toMatchObject({
        status: "error",
      });

      send("p", "prompt", { message: "/wait cancelled" });
      await expect(response("p")).resolves.toMatchObject({ data: { disposition: "started" } });
      await readUntil((r) => r.type === "stream" && r.update?.type === "text/delta");
      send("s", "steer", { message: "Check the config" });
      await expect(response("s")).resolves.toMatchObject({ data: { disposition: "queued" } });
      send("q", "follow_up", { message: "Then add tests" });
      await expect(response("q")).resolves.toMatchObject({ data: { disposition: "queued" } });
      send("state", "get_state");
      const state = await response("state");
      expect(state.data).toMatchObject({ isStreaming: true, pendingMessageCount: 2 });
      // 会打断或改写运行中工作的命令在忙时被拒,连接继续;清队列只交回用户输入。
      // 换模型不打断:正在输出的请求照旧,从下一次请求起用新的。
      send("busy-model", "set_model", { provider: "test", modelId: "local" });
      await expect(response("busy-model")).resolves.toMatchObject({
        success: true,
        data: { provider: "test", id: "local" },
      });
      send("busy-compact", "compact");
      await expect(response("busy-compact")).resolves.toMatchObject({ success: false });
      send("busy-shell", "bash", { command: "echo not-run" });
      await expect(response("busy-shell")).resolves.toMatchObject({ success: false });
      send("busy-new", "new_session");
      await expect(response("busy-new")).resolves.toMatchObject({ success: false });
      send("clear", "clear_queue");
      expect((await response("clear")).data).toEqual({
        steering: ["Check the config"],
        followUp: ["Then add tests"],
      });
      send("stop", "abort");
      await readUntil(
        () =>
          records.some((r) => r.id === "stop" && r.success) &&
          records.some((r) => r.type === "agent_settled" && r.status === "aborted"),
      );

      // 正文里 @ 的图片还在读时,后到的命令看得到这一条:不许换会话,中断取消它,消息不会随后发出。
      writeFileSync(join(tmp, "shot.png"), Buffer.from(testImage.data, "base64"));
      child.stdin.write(
        [
          { id: "pictured", type: "prompt", message: "Look at @shot.png" },
          { id: "early-new", type: "new_session" },
          { id: "early-stop", type: "abort" },
        ]
          .map((line) => `${JSON.stringify(line)}\n`)
          .join(""),
      );
      const cancelled = await response("pictured");
      expect(cancelled.success, JSON.stringify(cancelled)).toBe(false);
      expect(records.find((r) => r.id === "early-new")?.success).toBe(false);

      // 查询读的是同一份日志与投影:重连或恢复的客户端靠它补齐连接前的历史。
      send("all", "get_entries");
      const all = (await response("all")).data as { entries: unknown[]; total: number };
      expect(all.entries).toHaveLength(all.total);
      send("tail", "get_entries", { since: all.total - 1 });
      expect((await response("tail")).data).toMatchObject({ entries: all.entries.slice(-1) });
      send("beyond", "get_entries", { since: all.total + 1 });
      await expect(response("beyond")).resolves.toMatchObject({ success: false });
      send("messages", "get_messages");
      const messages = (await response("messages")).data?.messages as { role: string }[];
      expect(messages).toContainEqual({ role: "user", content: "Wait until cancelled" });
      send("text", "get_last_assistant_text");
      expect((await response("text")).data).toEqual({ text: "holding" });
      send("name", "set_session_name", { name: "rpc run" });
      await expect(response("name")).resolves.toMatchObject({ success: true });
      send("named", "get_state");
      expect((await response("named")).data).toMatchObject({
        isStreaming: false,
        sessionName: "rpc run",
        messageCount: messages.length,
        steeringMode: "one-at-a-time",
      });
      send("stats", "get_session_stats");
      expect((await response("stats")).data).toMatchObject({
        userMessages: 2,
        totalMessages: messages.length,
        costStatus: expect.any(String),
      });

      // 扩展代用户发言:空闲时开始一轮,消息与手打同形,另有一条该扩展来源的事实指向它。
      send("say", "prompt", { message: "/say Wait again" });
      await expect(response("say")).resolves.toMatchObject({ data: { disposition: "handled" } });
      await readUntil((r) => r.type === "stream" && r.update?.type === "text/delta");
      send("stop-said", "abort");
      await response("stop-said");
      // 代发消息带的图片进了这次请求。
      expect(pictured).toBe(1);
      // 扩展收到的生成增量与宿主相同。
      send("heard", "prompt", { message: "/heard" });
      expect(
        Number(
          (await readUntil((r) => r.type === "extension_ui_request" && r.method === "setStatus"))
            .statusText,
        ),
      ).toBeGreaterThan(0);
      await response("heard");

      // 位置就是日志下标;用户 shell 的回执与 user/shell 事实是同一份结果。
      send("fork", "get_fork_messages");
      const forks = (await response("fork")).data?.messages as { position: number; text: string }[];
      expect(forks.map((m) => m.text)).toEqual([
        "Reject this request",
        "Wait until cancelled",
        "Wait again",
      ]);
      expect(forks.slice(0, 2).map((m) => (all.entries[m.position] as AgentEvent).type)).toEqual([
        "user/message",
        "user/message",
      ]);
      send("tree", "get_tree");
      const tree = (await response("tree")).data as { positions: { event: number }[] };
      expect(tree.positions.map((p) => p.event)).toEqual(
        expect.arrayContaining(forks.map((m) => m.position)),
      );
      send("commands", "get_commands");
      expect((await response("commands")).data).toMatchObject({
        commands: [
          { name: "ask", source: "extension" },
          { name: "say", source: "extension" },
          { name: "heard", source: "extension" },
          { name: "fresh", source: "extension" },
          { name: "wait", source: "prompt" },
        ],
      });
      send("shell", "bash", {
        command: 'echo "rpc-shell[$OSC7577_TOKEN]"',
        excludeFromContext: true,
      });
      const shell = (await response("shell")).data as { content: string; isError: boolean };
      expect(shell).toMatchObject({
        // 终端给界面登记恢复命令的 token,命令读不到。
        content: expect.stringContaining("rpc-shell[]"),
        isError: false,
      });
      // 扩展接管的命令不在本机执行,回执就是扩展给的结果,日志记下是谁给的。
      send("remote", "bash", { command: "deploy now", excludeFromContext: true });
      expect((await response("remote")).data).toMatchObject({
        content: "sent to the remote runner",
        status: "Remote",
      });
      // 处理器不理会信号也不返回:取消仍结束这次活动,命令记为失败且不在本机执行。
      send("stuck", "bash", { command: "never returns", excludeFromContext: true });
      await readUntil((r) => r.method === "notify" && r.message === "shell hook waiting");
      send("unstick", "abort_bash");
      expect((await response("stuck")).data).toMatchObject({ isError: true });
      send("html", "export_html", { outputPath: "rpc-export.html" });
      const exported = (await response("html")).data as { path: string };
      expect(readFileSync(exported.path, "utf8")).toContain("Wait until cancelled");
      send("again", "export_html", { outputPath: "rpc-export.html" });
      await expect(response("again")).resolves.toMatchObject({ success: false });
      send("one-model", "cycle_model");
      expect((await response("one-model")).data).toEqual({ model: null });
      // 目录里的模型与 /model 列的是同一批:客户端列得出,也选得中;扩展的 setModel 同样认。
      send("models", "get_available_models");
      expect((await response("models")).data?.models).toEqual(
        expect.arrayContaining([
          { provider: "test", id: "local" },
          { provider: "official", id: "claude-opus-5-6" },
        ]),
      );
      send("catalogue", "set_model", { provider: "official", modelId: "claude-opus-5-6" });
      await expect(response("catalogue")).resolves.toMatchObject({
        data: { id: "claude-opus-5-6" },
      });
      send("use", "prompt", { message: "/heard claude-sonnet-5-6" });
      await response("use");
      send("used", "get_state");
      expect((await response("used")).data).toMatchObject({ model: { id: "claude-sonnet-5-6" } });
      // 轮换只走 modelCycle 的范围:当前模型不在范围里就回到第一个,带上它的强度。
      send("local-again", "cycle_model");
      expect((await response("local-again")).data).toMatchObject({
        model: { id: "local" },
        thinkingLevel: "low",
      });
      send("cycle", "cycle_thinking_level");
      expect((await response("cycle")).data).toEqual({ level: "medium" });
      send("auto", "set_auto_compaction", { enabled: false });
      await expect(response("auto")).resolves.toMatchObject({ success: true });
      send("no-retry", "set_auto_retry", { enabled: false });
      await expect(response("no-retry")).resolves.toMatchObject({ success: true });
      send("idle-retry", "abort_retry");
      await expect(response("idle-retry")).resolves.toMatchObject({ success: true });

      // 设置只改本会话,并留下与界面相同的事实;压缩回执取自日志里新增的那条 compaction。
      send("level", "set_thinking_level", { level: "high" });
      await expect(response("level")).resolves.toMatchObject({ success: true });
      send("mode", "set_steering_mode", { mode: "all" });
      await expect(response("mode")).resolves.toMatchObject({ success: true });
      send("typo", "set_model", { provider: "test", modelId: "missing" });
      await expect(response("typo")).resolves.toMatchObject({ success: false });
      send("model", "set_model", { provider: "test", modelId: "local" });
      await expect(response("model")).resolves.toMatchObject({ data: { id: "local" } });
      send("compact", "compact", { customInstructions: "Keep file names" });
      const compacted = await response("compact");
      expect(compacted.data?.summary).toContain("Saved summary");
      send("changed", "get_state");
      expect((await response("changed")).data).toMatchObject({
        thinkingLevel: "high",
        steeringMode: "all",
        autoCompactionEnabled: false,
        autoRetryEnabled: false,
        pendingMessageCount: 0,
      });

      // 同一连接换会话:新建沿用当前模型与思考级别,切回读到原历史,分叉只含分叉点之前并交回文本。
      const original = String(state.data?.sessionFile);
      const where = async (id: string) => {
        send(id, "get_state");
        return (await response(id)).data as {
          sessionFile: string;
          thinkingLevel?: string;
          sessionName?: string;
        };
      };
      send("new", "new_session");
      expect((await response("new")).data).toEqual({ cancelled: false });
      const fresh = await where("fresh");
      expect(fresh.sessionFile).not.toBe(original);
      expect(fresh.thinkingLevel).toBe("high");
      send("back", "switch_session", { sessionPath: original });
      expect((await response("back")).data).toEqual({ cancelled: false });
      expect((await where("returned")).sessionFile).toBe(original);
      // 扩展命令也能换会话,走的是同一条替换。
      send("by-command", "prompt", { message: "/fresh" });
      await expect(response("by-command")).resolves.toMatchObject({
        data: { disposition: "handled" },
      });
      const commanded = await where("commanded");
      expect(commanded.sessionFile).not.toBe(original);
      // setup 的写入是新日志里请求之前的事实;withSession 拿到的是新会话里同一扩展的上下文。
      expect(commanded).toMatchObject({ sessionName: "seeded" });
      send("seeded", "get_entries");
      const seeded = ((await response("seeded")).data?.entries ?? []) as AgentEvent[];
      const at = (match: (event: AgentEvent) => boolean) => seeded.findIndex(match);
      const handoff = at((e) => e.type === "ext/event" && e.kind === "handoff");
      expect(seeded[handoff]).toMatchObject({ source: extension, payload: { from: "rpc run" } });
      expect(at((e) => e.type === "session/start")).toBeLessThan(handoff);
      expect(seeded[handoff + 1]).toMatchObject({ type: "custom/message", text: "Carried over" });
      expect(seeded.find((e) => e.type === "ext/event" && e.kind === "entered")).toMatchObject({
        payload: {
          steps: ["setup", "withSession"],
          stale: expect.stringContaining("inactive"),
          moved: true,
        },
      });
      expect(seeded.some((e) => e.type === "assistant/message")).toBe(false);
      // setup 抛错:命令收到错误,原会话仍是当前会话,没有留下新的会话文件。
      const files = readdirSync(dirname(commanded.sessionFile)).length;
      send("broken", "prompt", { message: "/fresh broken" });
      await expect(response("broken")).resolves.toMatchObject({
        success: false,
        error: expect.stringContaining("seed failed"),
      });
      expect((await where("kept-current")).sessionFile).toBe(commanded.sessionFile);
      expect(readdirSync(dirname(commanded.sessionFile))).toHaveLength(files);
      send("back-again", "switch_session", { sessionPath: original });
      await expect(response("back-again")).resolves.toMatchObject({ data: { cancelled: false } });
      send("branch", "fork", { position: forks[1]?.position });
      expect((await response("branch")).data).toEqual({
        text: "Wait until cancelled",
        cancelled: false,
      });
      const branch = await where("branched");
      send("branch-users", "get_fork_messages");
      expect((await response("branch-users")).data).toEqual({
        messages: [expect.objectContaining({ text: "Reject this request" })],
      });
      send("missing", "switch_session", { sessionPath: join(tmp, "missing.jsonl") });
      await expect(response("missing")).resolves.toMatchObject({ success: false });
      expect((await where("kept")).sessionFile).toBe(branch.sessionFile);
      // 设成 auto 就是不发:复制与新建都不回到配置里的缺省强度。
      send("auto-level", "set_thinking_level", { level: "auto" });
      await expect(response("auto-level")).resolves.toMatchObject({ success: true });
      for (const type of ["clone", "new_session"]) {
        send(type, type);
        await expect(response(type)).resolves.toMatchObject({ data: { cancelled: false } });
        expect(await where(`${type}-level`)).not.toHaveProperty("thinkingLevel");
      }
      send("home", "switch_session", { sessionPath: original });
      await expect(response("home")).resolves.toMatchObject({ data: { cancelled: false } });

      send("end", "prompt", { message: "Close at EOF" });
      await expect(response("end")).resolves.toMatchObject({ data: { disposition: "started" } });
      await readUntil((r) => r.type === "stream" && r.update?.type === "text/delta");
      child.stdin.end();
      await readUntil((r) => r.type === "agent_settled" && r.status === "aborted");
      expect((await closed)[0], stderr).toBe(0);
      // 扩展的请求改写对主请求与摘要请求都生效。
      expect(rewritten).toBeGreaterThanOrEqual(calls + 2);
      // 上下文变换进入每次主请求,日志与投影不变。
      expect(reminded).toBe(calls);
      expect(JSON.stringify(messages)).not.toContain("FIXTURE REMINDER");
      expect(stderr).toContain("RPC extension diagnostic");
      expect(records.filter((r) => r.id === "f")).toHaveLength(1);
      expect(records.filter((r) => r.type === "agent_settled")).toHaveLength(3);
      const log = EventLog.load(String(state.data?.sessionFile));
      expect(log.events.slice(0, all.total)).toEqual(all.entries);
      expect(sessionName(log.events)).toBe("rpc run");
      expect(
        log.events.flatMap((e) =>
          e.type === "ext/event" && e.source === "setup" && e.kind === "setting" ? [e.payload] : [],
        ),
      ).toEqual([
        { key: "effort", value: "low", scope: "session" },
        { key: "model", value: "test/local", scope: "session" },
        { key: "model", value: "official/claude-opus-5-6", scope: "session" },
        { key: "model", value: "official/claude-sonnet-5-6", scope: "session" },
        { key: "model", value: "test/local", scope: "session" },
        { key: "effort", value: "low", scope: "session" },
        { key: "effort", value: "medium", scope: "session" },
        { key: "compactionTrigger", value: "manual", scope: "session" },
        { key: "autoRetry", value: false, scope: "session" },
        { key: "effort", value: "high", scope: "session" },
        { key: "steeringMode", value: "all", scope: "session" },
        { key: "model", value: "test/local", scope: "session" },
      ]);
      const said = log.events.find((e) => e.type === "user/message" && e.text === "Wait again");
      expect(log.events).toContainEqual(
        expect.objectContaining({
          type: "ext/event",
          source: extension,
          kind: "user-message",
          payload: { inputId: said?.type === "user/message" ? said.inputId : undefined },
        }),
      );
      expect(log.events).toContainEqual(
        expect.objectContaining({
          type: "ext/event",
          source: "shell",
          kind: "handled",
          payload: expect.objectContaining({ by: extension }),
        }),
      );
      expect(log.events.find((e) => e.type === "user/shell")).toMatchObject({
        ...shell,
        excludeFromContext: true,
      });
      expect(log.events.find((e) => e.type === "compaction")).toMatchObject({
        summary: compacted.data?.summary,
      });
      expect(log.events.some((e) => e.type === "user/message" && e.text === "Close at EOF")).toBe(
        true,
      );
    } finally {
      clearTimeout(timer);
      child.kill("SIGKILL");
      await closed;
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 20000);
  it("缓存保活真实入口:配置的存活期到点后按原请求重发,输出上限 1,用量进总账,扩展能否决", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-warm-cli-"));
    const config = join(tmp, "config.json");
    const extension = join(tmp, "veto.mjs");
    // 第二次刷新由扩展否决:保活停到下一次真实请求。
    writeFileSync(
      extension,
      "let asked = 0; export default () => ({ onCacheWarmingDecision() { if (++asked > 1) return { action: 'stop' }; } });",
    );
    const bodies: {
      max_completion_tokens?: number;
      prompt_cache_retention?: string;
      messages: unknown;
    }[] = [];
    const server = http.createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8").on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "text/event-stream" });
        // 40 万 token 的提示:按下面的价格,空闲时刷新仍然划算。
        res.end(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 400000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 400000 } } })}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const addr = server.address() as { port: number };
    writeFileSync(
      config,
      JSON.stringify({
        default: "local",
        // 存活期 11 秒是能安排刷新的最小值:刷新落在 1 秒处。只有 long 档是 11 秒,按 short 档计时就等不到刷新。
        defaults: {
          extensions: [extension],
          extensionDiscovery: "off",
          cacheWarming: "idle",
          cacheRetention: "long",
        },
        providers: {
          test: {
            protocol: "openai",
            baseUrl: `http://127.0.0.1:${addr.port}`,
            apiKey: "fixture",
            models: [
              {
                name: "local",
                promptCache: { short: 600, long: 11 },
                price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              },
            ],
          },
        },
      }),
    );
    const child = spawn(process.execPath, [TSX, MAIN, "rpc"], {
      cwd: tmp,
      env: {
        ...process.env,
        CLAROOK_HOME: tmp,
        CLAROOK_CONFIG: config,
        CLAROOK_CREDENTIALS: join(tmp, "absent"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = once(child, "close");
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    type Line = { type: string; id?: string; data?: Record<string, unknown> };
    const readUntil = async (match: (r: Line) => boolean) => {
      for (;;) {
        const next = await lines.next();
        if (next.done) throw new Error("RPC closed before the expected record");
        const record = JSON.parse(next.value) as Line;
        if (match(record)) return record;
      }
    };
    const ask = async (id: string, type: string, fields = {}) => {
      child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
      return (await readUntil((r) => r.type === "response" && r.id === id)).data;
    };
    try {
      await ask("p", "prompt", { message: "hello" });
      await readUntil((r) => r.type === "agent_settled");
      const state = await ask("s1", "get_state");
      expect(state?.cacheWarming).toMatchObject({
        mode: "idle",
        status: expect.stringMatching(
          /^Decision in 1s \(15% continuation probability, expected savings \$0\.087/,
        ),
      });
      await vi.waitFor(() => expect(bodies).toHaveLength(2), { timeout: 5000, interval: 50 });
      expect(bodies[1]?.max_completion_tokens).toBe(1);
      expect(bodies[1]?.messages).toEqual(bodies[0]?.messages);
      // long 档的线路字段随真实请求与刷新一起发出。
      expect(bodies.map((body) => body.prompt_cache_retention)).toEqual(["24h", "24h"]);
      // 两次请求的用量都在总账里;第二次决定被扩展否决,不再有第三次请求。
      await vi.waitFor(
        async () =>
          expect((await ask(`w${bodies.length}${Date.now()}`, "get_state"))?.cacheWarming).toEqual({
            mode: "idle",
            status:
              "Stopped (extension override, 15% continuation probability, expected savings $0.087 >= $0.050)",
          }),
        { timeout: 5000, interval: 200 },
      );
      expect(bodies).toHaveLength(2);
      const stats = await ask("stats", "get_session_stats");
      expect(JSON.stringify(stats)).toContain("800000");
      child.stdin.end();
      await closed;
    } finally {
      clearTimeout(timer);
      child.kill("SIGKILL");
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 20000);

  it("自动扩展真实入口:未信任不导入,help不发现,恢复用保存根,flag与off生效且改版沿许可", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-auto-extension-cli-"));
    const root = join(tmp, "saved-root");
    const entry = join(tmp, "entry-root");
    const home = join(tmp, "home");
    const module = join(root, ".clarook", "extensions", "auto.mjs");
    const marker = join(tmp, "root-execution.json");
    const wrongMarker = join(tmp, "wrong-root-executed");
    const userMarker = join(tmp, "user-executed");
    const explicitMarker = join(tmp, "help-explicit-executed");
    mkdirSync(join(root, ".clarook", "extensions"), { recursive: true });
    mkdirSync(join(entry, ".clarook", "extensions"), { recursive: true });
    mkdirSync(join(home, "extensions"), { recursive: true });
    const writeVersion = (version: number) =>
      writeFileSync(
        module,
        `import { writeFileSync } from "node:fs";
        export const flags = { "auto-mode": { type: "string", default: "normal" } };
        export default (ctx) => { writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ version: ${version}, cwd: ctx.cwd, flag: ctx.getFlag("auto-mode") })); return {}; };`,
      );
    writeVersion(1);
    writeFileSync(
      join(entry, ".clarook", "extensions", "wrong.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(wrongMarker)}, "executed"); export default () => ({});`,
    );
    writeFileSync(
      join(home, "extensions", "user.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(userMarker)}, "executed"); export default () => ({});`,
    );
    const explicit = join(tmp, "explicit-help.mjs");
    writeFileSync(
      explicit,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(explicitMarker)}, "executed"); export const flags = { "explicit-help": { type: "boolean" } }; export default () => { throw new Error("Help must not run a factory"); };`,
    );
    const session = join(tmp, "saved.jsonl");
    const log = new EventLog(session);
    log.append({ type: "session/start", at: "t", model: "m", system: "Saved instructions" });
    log.append({ type: "session/directory", at: "t", cwd: root, environment: "Saved environment" });
    await log.checkpoint();
    log.recording?.dispose();
    const model = await fakeModel();
    const configFile = join(tmp, "config.json");
    const config = {
      default: "p/m",
      providers: {
        p: { protocol: "openai", baseUrl: model.url, apiKey: "fixture", models: ["m"] },
      },
      sessionsDir: join(tmp, "sessions"),
      defaults: { checkUpdates: false, prompt: { sections: [] } },
      projectExtensionTrust: {} as Record<string, true>,
    };
    writeFileSync(configFile, JSON.stringify(config));
    const env = {
      CLAROOK_CONFIG: configFile,
      CLAROOK_HOME: home,
      CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json"),
    };
    try {
      for (const command of [RUN, TUI]) {
        const help = await run(command, ["--help"], { cwd: root, env });
        expect(help.code, help.stderr).toBe(0);
        expect(help.stdout).toContain("Usage");
        expect(help.stdout).toContain("--compaction");
        expect(help.stdout).toContain(configFile);
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(userMarker)).toBe(false);
        const selectedHelp = await run(command, ["--help", "--extension", explicit], {
          cwd: root,
          env,
        });
        expect(selectedHelp.code, selectedHelp.stderr).toBe(0);
        expect(selectedHelp.stdout).toContain("--explicit-help");
        expect(existsSync(explicitMarker)).toBe(true);
        expect(existsSync(marker)).toBe(false);
        expect(existsSync(userMarker)).toBe(false);
      }
      const denied = await run(
        RUN,
        ["--resume", session, "--auto-mode", "verified", "finish task"],
        { cwd: entry, env },
      );
      // 无界面时未受信的项目资源跳过并说明怎么放行;项目扩展的 flag 因此不认得。
      expect(denied.code).toBe(2);
      expect(denied.stderr).toContain(`Project resources skipped: ${root} is not trusted.`);
      expect(denied.stderr).toContain("--trust");
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(wrongMarker)).toBe(false);
      expect(model.calls).toBe(0);
      config.projectExtensionTrust[projectTrustKey(root)] = true;
      writeFileSync(configFile, JSON.stringify(config));
      for (const option of ["--system-prompt", "--model"]) {
        const malformed = await run(
          RUN,
          ["--auto-mode", option, "missing-source", "invalid task"],
          { cwd: root, env },
        );
        expect(malformed.code).toBe(2);
        expect(malformed.stderr).toContain("requires a value");
        expect(malformed.stderr).not.toContain("ENOENT");
        expect(existsSync(marker)).toBe(false);
        expect(model.calls).toBe(0);
      }
      const hyphenModule = join(tmp, "hyphen-label.mjs");
      const hyphenMarker = join(tmp, "hyphen-label.json");
      writeFileSync(
        hyphenModule,
        `import { writeFileSync } from "node:fs";
        export const flags = { "explicit-label": { type: "string" } };
        export default (ctx) => { writeFileSync(${JSON.stringify(hyphenMarker)}, JSON.stringify({ label: ctx.getFlag("explicit-label"), cwd: ctx.cwd })); return {}; };`,
      );
      const hyphen = await run(
        RUN,
        ["--extension", hyphenModule, "--explicit-label", "-h", "finish with hyphen label"],
        { cwd: root, env },
      );
      expect(hyphen.code, hyphen.stderr).toBe(0);
      expect(hyphen.stdout).toContain("收到:finish with hyphen label");
      // 没有恢复会话时 ctx.cwd 取子进程的 process.cwd(),操作系统给的是物理路径
      // (macOS 的 /var 是 /private/var 的链接),所以和 realpath 比。
      expect(JSON.parse(readFileSync(hyphenMarker, "utf8"))).toEqual({
        label: "-h",
        cwd: realpathSync(root),
      });
      const accepted = await run(
        RUN,
        ["--resume", session, "--auto-mode", "verified", "finish task"],
        { cwd: entry, env },
      );
      expect(accepted.code, accepted.stderr).toBe(0);
      expect(accepted.stdout).toContain("收到:finish task");
      expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
        version: 1,
        cwd: root,
        flag: "verified",
      });
      expect(existsSync(wrongMarker)).toBe(false);
      expect(
        restoreSessionSetup(EventLog.load(session).events, {}).setup.values.extensions,
      ).toEqual([]);
      const beforeOff = readFileSync(marker, "utf8");
      const off = await run(
        RUN,
        ["--resume", session, "--extension-discovery", "off", "continue without automatic modules"],
        { cwd: entry, env },
      );
      expect(off.code, off.stderr).toBe(0);
      expect(readFileSync(marker, "utf8")).toBe(beforeOff);
      expect(existsSync(wrongMarker)).toBe(false);
      writeVersion(2);
      const updated = await run(
        RUN,
        ["--resume", session, "--auto-mode", "updated", "use updated code"],
        { cwd: entry, env },
      );
      expect(updated.code, updated.stderr).toBe(0);
      expect(JSON.parse(readFileSync(marker, "utf8"))).toEqual({
        version: 2,
        cwd: root,
        flag: "updated",
      });
      expect(existsSync(wrongMarker)).toBe(false);
      expect(model.calls).toBe(4);
    } finally {
      await model.close();
    }
  }, 60000);

  it("sessions真实分发:省略位置提取当前路线,指定原位置提取旧路线,整树复制保兄弟且源文件不变", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-copy-cli-"));
    const source = join(tmp, "source with spaces.jsonl");
    const destination = join(tmp, "copies with spaces");
    const events: AgentEvent[] = [
      { type: "session/start", at: "t", model: "m", system: "sys" },
      { type: "user/message", at: "t", text: "Shared question" },
      { type: "assistant/message", at: "t", text: "OLD_ROUTE", toolCalls: [], stopReason: "end" },
      { type: "context/select", at: "t", target: 1 },
      {
        type: "assistant/message",
        at: "t",
        text: "CURRENT_ROUTE",
        toolCalls: [],
        stopReason: "end",
      },
    ];
    const original = `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
    writeFileSync(source, original);
    const env = {
      CLAROOK_CONFIG: join(tmp, "unused-config.json"),
      CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json"),
    };
    for (const [action, position, expected] of [
      ["extract", undefined, "CURRENT_ROUTE"],
      ["extract", "2", "OLD_ROUTE"],
      ["duplicate", undefined, "CURRENT_ROUTE"],
    ] as const) {
      const result = await run(
        MAIN,
        ["sessions", action, source, ...(position ? [position] : []), "--dir", destination],
        { cwd: tmp, env },
      );
      expect(result.code, result.stderr).toBe(0);
      const file = result.stdout.match(/^Session file: (.+)$/m)?.[1];
      if (!file) throw new Error(`Missing copied session path: ${result.stdout}`);
      const copied = EventLog.load(file);
      expect(deriveMessages(copied.events).at(-1)?.content).toBe(expected);
      if (action === "duplicate")
        expect(copied.events).toEqual([...events, expectedSessionIdentity(source)]);
      else expect(copied.events.some((event) => event.type === "context/select")).toBe(false);
      expect(readFileSync(source, "utf8")).toBe(original);
    }
    expect(readdirSync(destination).filter((file) => file.endsWith(".jsonl"))).toHaveLength(3);
    expect(existsSync(env.CLAROOK_CONFIG)).toBe(false);
    const removed = await run(MAIN, ["sessions", "fork", source, "--dir", destination], {
      cwd: tmp,
      env,
    });
    expect(removed.code).toBe(2);
    expect(removed.stderr).toContain('unknown sessions command "fork"');
    // 各子命令写错时一样:原因在 stderr,标准输出留空,脚本不会把用法当结果。
    const unknown = await run(MAIN, ["packages", "frobnicate"], { cwd: tmp, env });
    expect(unknown).toMatchObject({ code: 2, stdout: "" });
    expect(unknown.stderr).toContain('"frobnicate"');
    expect(readdirSync(destination).filter((file) => file.endsWith(".jsonl"))).toHaveLength(3);
    // replay:--help 打印用法退出 0;读不到的文件一行原因退出 2,不打印堆栈。
    const help = await run(MAIN, ["replay", "--help"], { cwd: tmp, env });
    expect(help.code, help.stderr).toBe(0);
    expect(help.stdout).toContain("clarook replay <session.jsonl>");
    expect(help.stdout).toContain("--compaction N [--json]");
    // 文件名与会话文件里的文字都可能是外来的:控制字符不写给终端。
    const control = /(?!\n)\p{Cc}/u;
    for (const argv of [[], [join(tmp, "missing\u009d.jsonl")]]) {
      const failed = await run(MAIN, ["replay", ...argv], { cwd: tmp, env });
      expect(failed.code).toBe(2);
      expect(failed.stderr.trim().split("\n")).toHaveLength(1);
      expect(failed.stderr).not.toMatch(control);
    }
    const planted = "\x1b]52;c;QQ==\x07\u009d2;x";
    const foreign = join(tmp, "foreign.jsonl");
    const call = { id: "c", name: `read${planted}`, args: {} };
    // 晚于下面建锁的时刻:Windows 总记建立时间,锁比事件新就算上一个进程留下的,不写在跑的工具。
    const at = new Date(Date.now() + 3_600_000).toISOString();
    writeFileSync(
      foreign,
      `${[
        { type: "session/start", at, model: "m", system: "sys" },
        { type: "session/directory", at, cwd: `/work${planted}`, environment: "" },
        { type: "user/message", at, text: "go" },
        { type: "request", at, model: "m", tools: [], messages: planted, estimatedTokens: 1 },
        { type: "assistant/message", at, text: "", toolCalls: [call], stopReason: "tool" },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n")}\n`,
    );
    const replayed = await run(MAIN, ["replay", foreign], { cwd: tmp, env });
    expect(replayed.code, replayed.stderr).toBe(0);
    expect(replayed.stdout).toContain("5 events");
    expect(replayed.stdout).not.toMatch(control);
    // 正被别的进程打开的会话也列出来:工具名与目录同样来自文件。
    mkdirSync(`${foreign}.lock`);
    const open = await run(MAIN, ["sessions", "--open", "--dir", tmp], { cwd: tmp, env });
    expect(open.stdout).toContain("read");
    expect(open.stdout).not.toMatch(control);
  }, 60000);

  it("致命异常的真实入口:TUI退出70并恢复终端;once退出1并清理已拥有与正在准备的资源", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-fatal-"));
    // 几次界面运行共用一个用户目录:每次崩溃记一条,下一次启动提示上一条。
    const crashHome = join(tmp, "home");
    const crashLog = join(crashHome, "crashes.json");
    const shown: boolean[] = [];
    for (const mode of ["graceful", "force", "render-error", "stop-error"] as const) {
      const extension = join(tmp, `${mode}.mjs`);
      writeFileSync(
        extension,
        `
        import { mkdirSync } from "node:fs";
        export default ({ log }) => {
          process.stdin.once("data", () => setImmediate(() => {
            ${
              mode === "render-error"
                ? `
              mkdirSync(log.path.replace(/\\.jsonl$/, ".inputs.json"));
              const write = process.stdout.write;
              process.stdout.write = function(chunk, ...args) {
                if (String(chunk).includes("Fatal error")) {
                  process.stdout.write = write;
                  throw new Error("Fixture rendering failed");
                }
                return write.call(this, chunk, ...args);
              };
            `
                : ""
            }
            ${
              // 界面已经收回终端才失败:没有人能再按键,只能由宿主退出。
              mode === "stop-error"
                ? `
              const write = process.stdout.write;
              process.stdout.write = function(chunk, ...args) {
                if (String(chunk).includes("\\x1b[?1049l")) {
                  process.stdout.write = write;
                  throw new Error("Fixture stop failed");
                }
                return write.call(this, chunk, ...args);
              };
            `
                : ""
            }
            void Promise.reject(new Error("Fixture fatal error"));
          }));
          return { dispose() { ${mode === "force" ? "return new Promise(() => {});" : ""} } };
        };
        `,
      );
      const cfg = join(tmp, `${mode}.json`);
      const sessionsDir = join(tmp, mode);
      writeFileSync(
        cfg,
        JSON.stringify({
          default: "m",
          providers: {
            fake: { protocol: "openai", baseUrl: "http://unused", apiKey: "k", models: ["m"] },
          },
          sessionsDir,
          defaults: { checkUpdates: false, extensions: [extension], prompt: { sections: [] } },
        }),
      );
      let typed = false;
      let forced = false;
      const result = await run(TUI, [], {
        cwd: tmp,
        env: {
          CLAROOK_CONFIG: cfg,
          CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json"),
          CLAROOK_HOME: crashHome,
        },
        input: ({ stdout }, send) => {
          if (!typed && stdout.includes("clarook")) {
            typed = true;
            send("Keep this unsent draft.");
          }
          if (mode === "force" && !forced && stdout.includes("releasing resources")) {
            forced = true;
            send("\x1b[F");
            send("\r");
          }
        },
      });
      expect(result.code, result.stderr).toBe(70);
      expect(result.stderr).toContain("Fixture fatal error");
      expect(result.stderr).not.toContain("session saved");
      const session = readdirSync(sessionsDir).find((file) => file.endsWith(".jsonl"));
      expect(session).toBeDefined();
      shown.push(result.stdout.includes("Clarook crashed on"));
      expect(readCrashLog(crashLog).at(-1)).toMatchObject({
        kind: "crash",
        reason: "Fixture fatal error",
        sessionFile: join(sessionsDir, session as string),
      });
      const snapshot = join(sessionsDir, session as string).replace(/\.jsonl$/, ".inputs.json");
      if (mode === "render-error") {
        expect(result.stderr).toContain("Fixture rendering failed");
        expect(result.stderr).toContain("Input saving failed");
        expect(result.stderr).toContain("External work may continue");
        expect(result.stdout).toContain("\x1b[?1049l");
        expect(result.stdout).toContain("\x1b[?25h");
      } else {
        expect(JSON.parse(readFileSync(snapshot, "utf8")).draft.text).toBe(
          "Keep this unsent draft.",
        );
        expect(forced).toBe(mode === "force");
        if (mode === "stop-error") expect(result.stderr).toContain("Fixture stop failed");
      }
    }
    // 第一次之前没有记录;之后每次启动提示上一次的崩溃,并标为已提示。
    expect(shown).toEqual([false, true, true, true]);
    expect(readCrashLog(crashLog).map((record) => record.notified ?? false)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    for (const stage of ["input", "preparing"] as const) {
      const directory = join(tmp, `once-${stage}`);
      mkdirSync(directory);
      const disposed = join(directory, "disposed.txt");
      const neighbor = join(directory, "neighbor.json");
      const preparationDisposed = join(directory, "preparation-disposed.txt");
      const observer = join(directory, "observer.mjs");
      const next = join(directory, "neighbor.mjs");
      const preparing = join(directory, "preparing.mjs");
      const trigger = '{type:"ext/event",at:"t",source:"fatal-fixture",kind:"trigger",payload:{}}';
      writeFileSync(
        observer,
        `import {appendFileSync,writeFileSync} from "node:fs";
export default ({log})=>({
  onInput(){writeFileSync(${JSON.stringify(join(directory, "input-started.txt"))},"true");log.append(${trigger});return {action:"handled"}},
  onEvent(event){if(event.type==="ext/event"&&event.source==="fatal-fixture")throw new Error("Once observer fatal");},
  dispose(){appendFileSync(${JSON.stringify(disposed)},"disposed\\n");}
});`,
      );
      writeFileSync(
        next,
        `import {writeFileSync} from "node:fs";export default ({log})=>({onEvent(event,index){if(event.type==="ext/event"&&event.source==="fatal-fixture")writeFileSync(${JSON.stringify(neighbor)},JSON.stringify({committed:log.events[index]===event}));}});`,
      );
      writeFileSync(
        preparing,
        `import {appendFileSync,writeFileSync} from "node:fs";
export default async ({log})=>{log.append(${trigger});await new Promise(resolve=>setImmediate(resolve));writeFileSync(${JSON.stringify(join(directory, "prepared.txt"))},"true");return {dispose(){appendFileSync(${JSON.stringify(preparationDisposed)},"disposed\\n");}};};`,
      );
      const config = join(directory, "config.json");
      const sessions = join(directory, "sessions");
      writeFileSync(
        config,
        JSON.stringify({
          default: "m",
          sessionsDir: sessions,
          providers: {
            fake: {
              protocol: "openai",
              baseUrl: "http://127.0.0.1:9",
              apiKey: "fixture",
              models: ["m"],
            },
          },
          defaults: {
            extensions: [observer, next, ...(stage === "preparing" ? [preparing] : [])],
            prompt: { sections: [] },
          },
        }),
      );
      const result = await run(RUN, ["handled without model", "--json"], {
        cwd: directory,
        env: {
          CLAROOK_CONFIG: config,
          CLAROOK_CREDENTIALS: join(directory, "no-credentials.json"),
          CLAROOK_HOME: crashHome,
        },
        input: () => {},
      });
      expect(result.code, result.stderr).toBe(1);
      // 照 pi:一次性模式的退出码与 stderr 交给调用方,不记崩溃。
      expect(readCrashLog(crashLog)).toHaveLength(4);
      expect(result.stderr).toContain("Once observer fatal");
      expect(result.stdout).not.toContain('"ok": true');
      expect(readFileSync(disposed, "utf8")).toBe("disposed\n");
      expect(JSON.parse(readFileSync(neighbor, "utf8"))).toEqual({ committed: true });
      const file = readdirSync(sessions).find((file) => file.endsWith(".jsonl"));
      expect(file).toBeDefined();
      const events = readFileSync(join(sessions, file as string), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as AgentEvent);
      expect(
        events.filter((event) => event.type === "ext/event" && event.source === "fatal-fixture"),
      ).toHaveLength(1);
      expect(
        events.filter((event) => event.type === "request" || event.type === "user/message"),
      ).toEqual([]);
      if (stage === "preparing") {
        expect(readFileSync(join(directory, "prepared.txt"), "utf8")).toBe("true");
        expect(readFileSync(preparationDisposed, "utf8")).toBe("disposed\n");
        expect(existsSync(join(directory, "input-started.txt"))).toBe(false);
        expect(events.some((event) => event.type === "ext/event" && event.source === "setup")).toBe(
          false,
        );
      }
    }
  }, 60000);
  it("没有 key 与配置不是合法 JSON:准备阶段错误,一行原因,退出码 2;首次运行生成配置模板", async () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-cli-"));
    const cfg = join(tmp, "config.json");
    expect(existsSync(cfg)).toBe(false);
    const env = {
      CLAROOK_CONFIG: cfg,
      DEEPSEEK_API_KEY: "",
      ANTHROPIC_API_KEY: "",
      OPENAI_API_KEY: "",
    };
    const r = await run(RUN, ["你好"], { cwd: tmp, env });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("DEEPSEEK_API_KEY");
    expect(existsSync(cfg)).toBe(true);
    const created = JSON.parse(readFileSync(cfg, "utf8")) as { default: string };
    expect(created.default).toBe("deepseek-flash");
    // 没定过默认、另一家有 key:换用那一家,stderr 说一行,stdout 只有答案,配置不动;续接时沿用记下的模型。
    const model = await fakeModel();
    const sessions = join(tmp, "first-run-sessions");
    const keyed = JSON.stringify({
      ...created,
      providers: {
        ...(created as { providers?: object }).providers,
        other: { protocol: "openai", baseUrl: model.url, apiKey: "k", models: ["m1", "m2"] },
      },
      sessionsDir: sessions,
      defaults: { offline: true },
    });
    writeFileSync(cfg, keyed);
    const started = await run(RUN, ["你好"], { cwd: tmp, env });
    expect(started.code, started.stderr).toBe(0);
    expect(started.stderr.match(/^Using other\/m1: .*deepseek.*$/gm)).toHaveLength(1);
    expect(started.stdout).not.toContain("Using other/m1");
    expect(readFileSync(cfg, "utf8")).toBe(keyed);
    const resumed = await run(RUN, ["--continue", "再来"], { cwd: tmp, env });
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(resumed.stderr).not.toContain("Using other/m1");
    expect(model.bodies.map((body) => (JSON.parse(body) as { model: string }).model)).toEqual([
      "m1",
      "m1",
    ]);
    await model.close();
    // 别家的子命令只说写法,不当任务发出去。
    const sent = model.bodies.length;
    const word = await run(MAIN, ["install", "npm:x"], { cwd: tmp, env });
    expect([word.code, word.stdout]).toEqual([2, ""]);
    expect(word.stderr).toContain("Use: clarook packages install npm:x");
    expect(model.bodies).toHaveLength(sent);
    writeFileSync(cfg, "{ not json");
    const broken = await run(RUN, ["你好"], { cwd: tmp, env });
    expect(broken.code).toBe(2);
    expect(broken.stderr.trim()).toBe(
      `failed to parse config ${cfg}: invalid JSON (line 1 column 3)`,
    );
  }, 60000);

  // SIGHUP 在 Windows 上发不出去(child.kill 会直接结束进程),只在 POSIX 上跑。
  it.skipIf(process.platform === "win32")(
    "界面入口:命令行文字成为第一条消息,--name 起名;SIGHUP 走优雅关闭,扩展收到 shutdown,退出 129",
    async () => {
      tmp = mkdtempSync(join(tmpdir(), "clarook-hup-"));
      const model = await fakeModel();
      const lifecycle = join(tmp, "lifecycle.txt");
      const extension = join(tmp, "lifecycle.mjs");
      writeFileSync(
        extension,
        `import { appendFileSync } from "node:fs";
export const flags = { label: { type: "string" } };
export default () => ({ onLifecycle(event) { appendFileSync(${JSON.stringify(lifecycle)}, event.type + "\\n"); } });`,
      );
      const cfg = join(tmp, "config.json");
      writeFileSync(
        cfg,
        JSON.stringify({
          default: "m",
          providers: {
            fake: { protocol: "openai", baseUrl: model.url, apiKey: "k", models: ["m"] },
          },
          sessionsDir: join(tmp, "sessions"),
          defaults: { offline: true, extensions: [extension], prompt: { sections: [] } },
        }),
      );
      // tsx 的命令行不转发 SIGHUP:直接用 node 加载 tsx。
      const child = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href,
          TUI,
          "--name",
          "hup task",
          // 扩展旗标的值不是命令行文字:不进第一条消息。
          "--label",
          "flag-value",
          "first task from argv",
        ],
        {
          cwd: tmp,
          env: {
            ...process.env,
            NO_COLOR: "1",
            CLAROOK_CONFIG: cfg,
            CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json"),
            CLAROOK_HOME: join(tmp, "home"),
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
      let stdout = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        if (stdout.includes("收到:first task from argv")) child.kill("SIGHUP");
      });
      const [code] = (await once(child, "close")) as [number | null];
      clearTimeout(timer);
      await model.close();
      expect(code).toBe(129);
      expect(model.calls).toBe(1);
      expect(readFileSync(lifecycle, "utf8")).toContain("session_shutdown");
      const session = readdirSync(join(tmp, "sessions")).find((f) => f.endsWith(".jsonl"));
      const events = EventLog.load(join(tmp, "sessions", session as string)).events;
      expect(sessionName(events)).toBe("hup task");
      // 终端丢失记进用户目录,下次启动界面时提示(提示本身由致命异常那条用例覆盖)。
      const crashLog = join(tmp, "home", "crashes.json");
      expect(readCrashLog(crashLog)).toMatchObject([
        {
          kind: "terminal_lost",
          reason: "SIGHUP",
          sessionFile: join(tmp, "sessions", session as string),
        },
      ]);

      // 伪终端的主端关掉时输入先读到 EOF,信号常常来不及:同样按终端丢失收尾并记一条。
      // 这次启动先提示上一条,再关输入。
      const closed = spawn(
        process.execPath,
        ["--import", pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href, TUI],
        {
          cwd: tmp,
          env: {
            ...process.env,
            NO_COLOR: "1",
            CLAROOK_CONFIG: cfg,
            CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json"),
            CLAROOK_HOME: join(tmp, "home"),
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const closedTimer = setTimeout(() => closed.kill("SIGKILL"), 15000);
      let closedOut = "";
      closed.stdout.on("data", (chunk) => {
        closedOut += chunk;
        // 只等行首的几个词:时间的写法随区域设置变长,后面的词会折到下一行。
        if (closedOut.includes("Clarook exited on")) closed.stdin.end();
      });
      const [closedCode] = (await once(closed, "close")) as [number | null];
      clearTimeout(closedTimer);
      expect(closedCode, closedOut).toBe(129);
      expect(readCrashLog(crashLog)).toMatchObject([
        { reason: "SIGHUP", notified: true },
        { kind: "terminal_lost", reason: "terminal input closed" },
      ]);

      // 一次性模式同样:请求到达假模型时送 SIGHUP,中断记进会话,扩展收到 shutdown,退出 129。
      writeFileSync(lifecycle, "");
      let onceChild: ReturnType<typeof spawn> | undefined;
      const hanging = http.createServer(() => onceChild?.kill("SIGHUP"));
      await new Promise<void>((done) => hanging.listen(0, "127.0.0.1", done));
      const onceCfg = join(tmp, "once-config.json");
      writeFileSync(
        onceCfg,
        JSON.stringify({
          default: "m",
          providers: {
            fake: {
              protocol: "openai",
              baseUrl: `http://127.0.0.1:${(hanging.address() as { port: number }).port}`,
              apiKey: "k",
              models: ["m"],
            },
          },
          sessionsDir: join(tmp, "once-sessions"),
          defaults: { offline: true, extensions: [extension], prompt: { sections: [] } },
        }),
      );
      onceChild = spawn(
        process.execPath,
        [
          "--import",
          pathToFileURL(resolve("node_modules/tsx/dist/loader.mjs")).href,
          RUN,
          "hang up",
        ],
        {
          cwd: tmp,
          env: {
            ...process.env,
            NO_COLOR: "1",
            CLAROOK_CONFIG: onceCfg,
            CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json"),
            CLAROOK_HOME: join(tmp, "home"),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const onceTimer = setTimeout(() => onceChild?.kill("SIGKILL"), 15000);
      let onceErr = "";
      onceChild.stderr?.on("data", (chunk) => {
        onceErr += chunk;
      });
      const [onceCode] = (await once(onceChild, "close")) as [number | null];
      clearTimeout(onceTimer);
      hanging.closeAllConnections();
      hanging.close();
      expect(onceCode, onceErr).toBe(129);
      expect(onceErr).toContain("Run interrupted by SIGHUP");
      expect(readFileSync(lifecycle, "utf8")).toContain("session_shutdown");
      const onceSession = readdirSync(join(tmp, "once-sessions")).find((f) => f.endsWith(".jsonl"));
      const onceEvents = EventLog.load(join(tmp, "once-sessions", onceSession as string)).events;
      expect(onceEvents.at(-1)).toMatchObject({ type: "assistant/message", stopReason: "aborted" });
      // 一次性模式不记也不取:记录仍是界面那两条,后一条没有标为已提示。
      expect(readCrashLog(crashLog)).toHaveLength(2);
      expect(readCrashLog(crashLog)[1]?.notified).toBeUndefined();
    },
    30000,
  );

  it("offline 真实入口:界面与一次性模式都不查新版本、不刷新模型目录;关掉 offline 两者照常发出", async () => {
    tmp = mkdtempSync(join(tmpdir(), "clarook-offline-"));
    const model = await fakeModel();
    // 子进程里替换 fetch:本机假模型照常放行,其余地址只记下来并答 503,不碰真实网络。
    const preload = join(tmp, "count-fetch.mjs");
    writeFileSync(
      preload,
      `import { appendFileSync } from "node:fs";
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("http://127.0.0.1")) return real(input, init);
  appendFileSync(process.env.FETCH_LOG, url + "\\n");
  return Promise.resolve(new Response("unavailable", { status: 503 }));
};`,
    );
    // 界面入口没有可等的结束点:用扩展在第一次按键后让进程退出。
    const quit = join(tmp, "quit.mjs");
    writeFileSync(
      quit,
      'export default () => { process.stdin.once("data", () => setImmediate(() => void Promise.reject(new Error("Fixture exit")))); return {}; };',
    );
    try {
      for (const offline of [false, true]) {
        for (const host of ["tui", "once"] as const) {
          const home = join(tmp, `${host}-${offline}`);
          mkdirSync(home);
          const cfg = join(home, "config.json");
          const fetched = join(home, "fetched.txt");
          writeFileSync(
            cfg,
            JSON.stringify({
              default: "m",
              providers: {
                fake: { protocol: "openai", baseUrl: model.url, apiKey: "k", models: ["m"] },
              },
              sessionsDir: join(home, "sessions"),
              defaults: {
                offline,
                prompt: { sections: [] },
                ...(host === "tui" && { extensions: [quit] }),
              },
            }),
          );
          let typed = false;
          const result = await run(host === "tui" ? TUI : RUN, host === "tui" ? [] : ["hi"], {
            cwd: home,
            env: {
              CLAROOK_HOME: home,
              CLAROOK_CONFIG: cfg,
              CLAROOK_CREDENTIALS: join(home, "no-credentials.json"),
              NODE_OPTIONS: `--import ${pathToFileURL(preload).href}`,
              FETCH_LOG: fetched,
            },
            ...(host === "tui" && {
              input: ({ stdout }, send) => {
                if (typed || !stdout.includes("clarook")) return;
                typed = true;
                send("x");
              },
            }),
          });
          expect(result.code, result.stderr).toBe(host === "tui" ? 70 : 0);
          const urls = existsSync(fetched)
            ? [...new Set(readFileSync(fetched, "utf8").trim().split("\n"))].sort()
            : [];
          // 新版本检查只属于界面启动;模型目录刷新两个宿主都有。
          expect(urls, `${host} offline=${offline}`).toEqual(
            offline
              ? []
              : [
                  "https://models.dev/api.json",
                  ...(host === "tui" ? ["https://registry.npmjs.org/clarook/latest"] : []),
                ],
          );
        }
      }
      // 一次性模式两次都真的跑到了模型请求。
      expect(model.calls).toBe(2);
    } finally {
      await model.close();
    }
  }, 60000);

  it("一次性模式对着假模型跑通:JSON 输出、会话文件落在用户目录而不在工作目录、参数错误有提示", async () => {
    tmp = mkdtempSync(join(tmpdir(), "ak-cli-"));
    const project = join(tmp, "A");
    mkdirSync(project);
    writeFileSync(join(project, "AGENTS.md"), "UNIQUE CLI PROJECT INSTRUCTION");
    // 目录名里的控制字符(C1,三种系统都建得出来)不写给终端。
    const badSkill = join(project, ".agents", "skills", "bro\u009dken", "SKILL.md");
    mkdirSync(dirname(badSkill), { recursive: true });
    writeFileSync(badSkill, "---\nname: [broken\n---\nbody");
    const model = await fakeModel();
    const cfg = join(tmp, "config.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        default: "m",
        defaults: { prompt: { instructionsAs: "user" } },
        providers: {
          fake: {
            protocol: "openai",
            baseUrl: model.url,
            apiKey: "k",
            retry: { baseDelayMs: 1 },
            models: [{ name: "m", price: { input: 2, output: 4 } }],
          },
        },
      }),
    );
    const ok = await run(RUN, ["你好", "--json", "--effort", "low", "--show-cost-estimate"], {
      cwd: project,
      env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
    });
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stderr).toContain(badSkill.replace("\u009d", ""));
    expect(ok.stderr.match(/Skipped skill /g)).toHaveLength(1);
    const out = JSON.parse(ok.stdout) as Record<string, unknown>;
    expect(out).toMatchObject({ ok: true, model: "m", text: "收到:你好", steps: 1, requests: 1 });
    const expectedUsage = {
      inputTokens: 42,
      outputTokens: 7,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    expect(out).toMatchObject({
      usage: expectedUsage,
      estimatedCostUsd: 0.000112,
      estimatedCostStatus: "estimated",
    });
    expect(model.calls).toBe(1);
    // 会话文件缺省放在用户目录下按项目分开的子目录,工作目录里不出现任何会话文件。
    const sessionsHome = join(
      process.env.CLAROOK_HOME as string,
      "sessions",
      projectSessionsKey(realpathSync(project)),
    );
    const sessions = readdirSync(sessionsHome).filter((f) => f.endsWith(".jsonl"));
    expect(sessions).toHaveLength(1);
    expect(readdirSync(project).sort()).toEqual([".agents", "AGENTS.md"]);
    const sessionFile = join(sessionsHome, sessions[0] as string);
    const lines = readFileSync(sessionFile, "utf8").trim().split("\n");
    const first = JSON.parse(lines[0] as string) as { type: string; system?: unknown[] };
    expect(first.type).toBe("session/start");
    expect(Array.isArray(first.system)).toBe(true);
    expect(lines.some((l) => l.includes('"effort":"low"'))).toBe(true);
    const events = lines.map((line) => JSON.parse(line) as AgentEvent);
    expect(
      events.filter(
        (event) =>
          event.type === "user/message" && event.text.includes("UNIQUE CLI PROJECT INSTRUCTION"),
      ),
    ).toHaveLength(1);
    const snapshotIndex = events.findIndex(
      (event) =>
        event.type === "ext/event" && event.source === "setup" && event.kind === "snapshot",
    );
    expect(snapshotIndex).toBeGreaterThan(0);
    expect(snapshotIndex).toBeLessThan(events.findIndex((event) => event.type === "request"));
    const restored = restoreSessionSetup(events, {});
    expect(restored.missing).toEqual([]);
    expect(restored.setup.values).toMatchObject({ model: "fake/m", effort: "low" });
    expect(restored.setup.values.checkUpdates).toBeUndefined();
    expect(withCurrentDisplay(restored.setup.values, { checkUpdates: false }).checkUpdates).toBe(
      false,
    );
    expect(restored.setup.tools).toContain("read");

    // 不带子命令且输入来自管道:不开界面,走一次性模式,管道内容排在任务文字之前。
    if (process.platform !== "win32") {
      const elsewhere = join(project, "..", "B");
      mkdirSync(elsewhere);
      const piped = await new Promise<string>((done) => {
        const child = spawn(
          "sh",
          ["-c", `printf 'PIPED DIFF' | "${process.execPath}" "${TSX}" "${MAIN}" "review it"`],
          {
            cwd: elsewhere,
            env: {
              ...process.env,
              NO_COLOR: "1",
              CLAROOK_CONFIG: cfg,
              CLAROOK_CREDENTIALS: join(elsewhere, "no-credentials.json"),
            },
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
        let out = "";
        child.stdout?.on("data", (chunk) => {
          out += chunk;
        });
        child.on("close", () => done(out));
      });
      expect(piped).toContain("PIPED DIFF\n\nreview it");
      expect(piped).not.toContain("\x1b[");
      // 两个不同目录的会话:系统提示词与工具定义逐字节相同,按前缀缓存的供应商才能跨会话命中;
      // 目录、日期这些会变的事实排在它们之后的目录消息里。
      const wire = model.bodies.map(
        (body) =>
          JSON.parse(body) as { messages: { role: string; content: string }[]; tools?: unknown },
      );
      const here = wire[0];
      const there = wire.find((body) =>
        body.messages.some((message) => message.content.includes("PIPED DIFF")),
      );
      expect(there?.messages[0]).toEqual(here?.messages[0]);
      expect(there?.messages[0]?.role).toBe("system");
      expect(JSON.stringify(there?.tools)).toBe(JSON.stringify(here?.tools));
      const directory = there?.messages[1]?.content ?? "";
      expect(directory).toContain(`Current session directory: ${realpathSync(elsewhere)}`);
      expect(directory).toMatch(/# Environment\nos: .+\nhost shell: .+\ndate: \d{4}-\d\d-\d\d/);
    }

    // 恢复:未指定的思考级别取会话记录,命令行给出的仍然优先;审批等带权限含义的设置不从日志取。
    const lastEffort = () =>
      EventLog.load(sessionFile)
        .events.filter((event) => event.type === "request")
        .at(-1)?.effort;
    // -c 等于 --continue;--model 末尾的 :强度 设强度;--name 给会话起名。
    for (const [flags, effort] of [
      [["--resume", sessionFile], "low"],
      [["--resume", sessionFile, "--effort", "high"], "high"],
      [["-c", "--model", "fake/m:max", "--name", "cli named"], "max"],
    ] as const) {
      const resumed = await run(RUN, ["继续", "--json", ...flags], {
        cwd: project,
        env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
      });
      expect(resumed.code, resumed.stderr).toBe(0);
      expect(resumed.stderr.includes("effort low")).toBe(effort === "low");
      expect(lastEffort()).toBe(effort);
    }
    expect(sessionName(EventLog.load(sessionFile).events)).toBe("cli named");
    // 别人给的会话文件:记录的设置值里带终端序列,恢复说明里不能原样写出去。
    const forged = join(tmp, "forged.jsonl");
    writeFileSync(
      forged,
      readFileSync(sessionFile, "utf8").replaceAll(
        '"effort":"max"',
        '"effort":"max\\u001b]52;c;QQ==\\u0007"',
      ),
    );
    const theirs = await run(RUN, ["继续", "--json", "--resume", forged], {
      cwd: project,
      env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
    });
    expect(theirs.stderr).toContain("effort max");
    expect(theirs.stderr).not.toContain("\x1b");
    // 未知短选项与不带文件的 --resume 在界面之外报错,不发请求;-- 之后以 - 开头的是任务文字。
    // 准备阶段才发现的参数错误(模板文件不存在)同样退出 2,且不留下一份 0 请求的新会话。
    const calls = model.calls;
    for (const [argv, message] of [
      [["-x", "hi"], "unknown option -x"],
      [["--resume"], "--resume needs a session file outside the interface"],
      [["hi", "--compaction-prompt", "missing.md"], "missing.md"],
    ] as const) {
      const refused = await run(RUN, [...argv], {
        cwd: project,
        env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
      });
      expect(refused.code).toBe(2);
      expect(refused.stderr).toContain(message);
    }
    expect(model.calls).toBe(calls);
    expect(readdirSync(sessionsHome).filter((f) => f.endsWith(".jsonl"))).toEqual(sessions);
    // HTTP_PROXY、HTTPS_PROXY 生效:请求经代理的 CONNECT 隧道到达假模型;NO_PROXY 列出的主机直连。
    const tunnels: string[] = [];
    const proxy = http.createServer((_req, res) => res.writeHead(405).end());
    proxy.on("connect", (req, socket, head) => {
      tunnels.push(String(req.url));
      const [host, port] = String(req.url).split(":");
      // 只放行到本机的隧道;别的目标记下后拒绝,测试不出网。
      if (host !== "127.0.0.1") return socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      const upstream = connect(Number(port), host as string, () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        upstream.write(head);
        upstream.pipe(socket).pipe(upstream);
      });
    });
    await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
    const proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
      for (const noProxy of ["", "127.0.0.1"]) {
        const viaProxy = await run(RUN, ["代理"], {
          cwd: project,
          env: {
            CLAROOK_CONFIG: cfg,
            CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json"),
            HTTP_PROXY: proxyUrl,
            HTTPS_PROXY: proxyUrl,
            NO_PROXY: noProxy,
          },
        });
        expect(viaProxy.code, viaProxy.stderr).toBe(0);
        expect(tunnels).toHaveLength(1);
      }
      // 联网的子命令同样走代理:update --models 取模型目录时经隧道请求 models.dev。
      await run(MAIN, ["update", "--models"], {
        cwd: project,
        env: { HTTPS_PROXY: proxyUrl, NO_PROXY: "" },
      });
      expect(tunnels[1]).toBe("models.dev:443");
    } finally {
      proxy.close();
    }
    expect(tunnels[0]).toBe(new URL(model.url).host);
    expect(parseCommonArgs(["--model", "local/qwen3:8b", "--", "-x"])).toMatchObject({
      model: "local/qwen3:8b",
      rest: ["-x"],
    });
    expect(parseCommonArgs(["--model", "m:high", "--effort", "low", "-r"])).toMatchObject({
      model: "m",
      effort: "low",
      resumePicker: true,
    });
    expect(
      withResumedSetup({ preset: "careful" }, { careful: { effort: "max" } }, [
        ...events,
        {
          type: "ext/event",
          at: "t",
          source: "setup",
          kind: "setting",
          payload: { key: "approve", value: "all", scope: "session" },
        },
      ]).args,
    ).toEqual({
      preset: "careful",
      model: "fake/m",
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
    });

    // 随包的示例扩展一起装载:工具两种返回写法、命令、状态、写保护;SDK 示例对着同一个假模型跑一轮。
    writeFileSync(join(project, "app.ts"), "// TODO: first\nlet a = 1;\n// FIXME second\n");
    const examples = readdirSync("examples/extensions").map((name) =>
      resolve("examples/extensions", name),
    );
    const env = { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") };
    const pending = [
      // 命令回执到了再开始一轮;写保护的确认回答"否"。
      [/"id":"list"/, () => '{"id":"go","type":"prompt","message":"EXAMPLES PROBE"}'],
      [
        /"id":"([^"]+)","method":"confirm"/,
        (id: string) => `{"type":"extension_ui_response","id":"${id}","confirmed":false}`,
      ],
    ] as [RegExp, (id: string) => string][];
    const shown = await run(
      MAIN,
      ["rpc", "--offline", ...examples.flatMap((path) => ["--extension", path])],
      {
        cwd: project,
        env,
        input: ({ stdout }, send, end) => {
          const [seen, reply] = pending[0] ?? [];
          const match = seen?.exec(stdout);
          if (match && reply) {
            pending.shift();
            send(`${reply(match[1] ?? "")}\n`);
          }
          if (stdout.includes('"agent_settled"')) end();
        },
        start:
          '{"id":"save","type":"prompt","message":"/note buy milk"}\n{"id":"list","type":"prompt","message":"/note"}\n',
      },
    );
    expect(shown.code, shown.stderr).toBe(0);
    const requests = shown.stdout
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { method?: string; message?: string; statusText?: string },
      );
    expect(requests.flatMap((r) => (r.method === "notify" ? [r.message] : []))).toEqual([
      "Note saved.",
      "- buy milk",
    ]);
    expect(requests.filter((r) => r.method === "setStatus").at(-1)?.statusText).toBe("tools 2");
    const answers = (JSON.parse(model.bodies.at(-1) as string).messages as { content: string }[])
      .slice(-3)
      .map((message) => message.content);
    expect(answers[0]).toBe("1: // TODO: first");
    expect(answers[1]).toBe("No TODO or FIXME in AGENTS.md.");
    expect(answers[2]).toContain(".env is protected");
    expect(existsSync(join(project, ".env"))).toBe(false);
    const embedded = await run(resolve("examples/sdk/run-turn.mts"), ["你好"], {
      cwd: project,
      // tsx 只在当前目录找 tsconfig;示例按包名导入,映射写在仓库的那一份里。
      env: { ...env, TSX_TSCONFIG_PATH: resolve("tsconfig.json") },
    });
    expect(embedded.code, embedded.stderr).toBe(0);
    expect(embedded.stdout).toBe("收到:你好\n");
    // 手册里的完整示例就是示例文件;类型检查命令里的 TypeBox 版本就是所依赖的版本,差一个补丁号类型就对不上。
    const { dependencies } = JSON.parse(readFileSync("package.json", "utf8"));
    for (const page of ["manual/extensions.md", "manual/zh-CN/extensions.md"]) {
      const text = readFileSync(page, "utf8").replaceAll("\r\n", "\n");
      const example = readFileSync("examples/extensions/find-todos.ts", "utf8");
      expect(text).toContain(`\`\`\`ts\n${example.replaceAll("\r\n", "\n")}\`\`\``);
      expect(text).toContain(`@sinclair/typebox@${dependencies["@sinclair/typebox"]} `);
    }

    // 一次性入口同样展开模板的斜杠调用。
    mkdirSync(join(project, ".clarook", "prompts"), { recursive: true });
    writeFileSync(join(project, ".clarook", "prompts", "greet.md"), "Say hello to $ARGUMENTS\n");
    // 顺带:配置里有一台起不来的 MCP 服务器时照常回答,原因在 stderr 上说一声。
    const withBroken = join(tmp, "broken-mcp.json");
    const failing = {
      command: process.execPath,
      args: ["-e", "console.error('no API token'); process.exit(3)"],
      // 声明给模型的服务器让第一次请求等,失败一定早于回答。
      exposure: "direct",
    };
    const stuck = { command: process.execPath, args: ["-e", "setTimeout(() => {}, 9000)"] };
    writeFileSync(
      withBroken,
      JSON.stringify({
        ...JSON.parse(readFileSync(cfg, "utf8")),
        mcp: { servers: { failing, stuck } },
      }),
    );
    const invoked = await run(RUN, ["/greet 世界", "--json"], {
      cwd: project,
      env: { CLAROOK_CONFIG: withBroken, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
    });
    expect(JSON.parse(invoked.stdout)).toMatchObject({ text: "收到:Say hello to 世界" });
    expect(invoked.stderr).toMatch(/mcp failing: failed.*no API token/);
    expect(invoked.stderr).toContain("mcp stuck: still connecting when the run ended");

    // 内核不审批;扩展给的 approve 槽逐个裁决:读放行,改被拒,理由回喂模型,文件不变。
    const gate = join(tmp, "gate.mjs");
    writeFileSync(
      gate,
      `export default () => ({ slots: { approve: (call) => call.name === "edit" ? { allowed: false, reason: "edits need review" } : true } });`,
    );
    const gated = await run(RUN, ["APPROVAL PROBE", "--json", "--extension", gate], {
      cwd: project,
      env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
    });
    expect(gated.code, gated.stderr).toBe(0);
    const probe = (JSON.parse(gated.stdout) as { text: string }).text;
    expect(probe).toContain("UNIQUE CLI PROJECT INSTRUCTION");
    expect(probe).toContain("The user denied this call: edits need review");
    expect(readFileSync(join(project, "AGENTS.md"), "utf8")).toBe("UNIQUE CLI PROJECT INSTRUCTION");
    const ungated = await run(RUN, ["APPROVAL PROBE", "--json"], {
      cwd: project,
      env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
    });
    expect(ungated.code, ungated.stderr).toBe(0);
    expect(readFileSync(join(project, "AGENTS.md"), "utf8")).toBe("EDITED CLI PROJECT INSTRUCTION");
    writeFileSync(join(project, "AGENTS.md"), "UNIQUE CLI PROJECT INSTRUCTION");

    const firstInput = join(tmp, "first-input.mjs");
    const secondInput = join(tmp, "second-input.mjs");
    writeFileSync(
      firstInput,
      `export default () => ({ onInput: async ({text}) => text === "ping" ? {action:"handled"} : {action:"transform",text:text+" FIRST"} });`,
    );
    writeFileSync(
      secondInput,
      `export default () => ({ onInput: async ({text}) => ({action:"transform",text:text+" SECOND"}) });`,
    );
    const transformed = await run(
      RUN,
      ["input", "--json", "--extension", firstInput, "--extension", secondInput],
      {
        cwd: project,
        env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
      },
    );
    expect(transformed.code, transformed.stderr).toBe(0);
    expect(JSON.parse(transformed.stdout)).toMatchObject({
      text: "收到:input FIRST SECOND",
      requests: 1,
    });
    // 收尾前续跑:扩展看到不带工具调用的回答时排入一条要求继续的跟进消息,同一轮在回合边界接着处理它。
    const settle = join(tmp, "before-settle.mjs");
    writeFileSync(
      settle,
      `export default (ctx) => { let asked = false; return { onEvent(event, index) {
        if (event.type !== "assistant/message" || event.toolCalls.length || asked) return;
        asked = true;
        ctx.sendMessage({ customType: "verify", text: "verify the result", display: true }, { deliverAs: "followUp", triggerTurn: true });
        ctx.session.editMessage(index, "REDACTED BY EXTENSION");
      } }; };`,
    );
    const settled = await run(RUN, ["finish", "--json", "--extension", settle], {
      cwd: project,
      env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
    });
    expect(settled.code, settled.stderr).toBe(0);
    expect(JSON.parse(settled.stdout)).toMatchObject({
      text: expect.stringMatching(/Extension message: "verify"[\s\S]*verify the result$/),
      requests: 2,
      steps: 2,
    });
    // 扩展改写了第一条回答:原文留在日志,投影与下一次请求用改后的正文。
    const settledLog = EventLog.load(String(JSON.parse(settled.stdout).sessionFile));
    expect(settledLog.events.find((event) => event.type === "assistant/message")).toMatchObject({
      text: "收到:finish",
    });
    expect(
      deriveMessages(settledLog.events).find((message) => message.role === "assistant")?.content,
    ).toBe("REDACTED BY EXTENSION");
    expect(model.bodies.at(-1)).toContain("REDACTED BY EXTENSION");
    const beforeHandled = model.calls;
    const handled = await run(
      RUN,
      ["ping", "--json", "--extension", firstInput, "--extension", secondInput],
      {
        cwd: project,
        env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
      },
    );
    expect(handled.code, handled.stderr).toBe(0);
    expect(JSON.parse(handled.stdout)).toMatchObject({ ok: true, text: "", requests: 0, steps: 0 });
    expect(model.calls).toBe(beforeHandled);

    const blockedSave = join(tmp, "blocked-save.mjs");
    writeFileSync(
      blockedSave,
      `import { mkdirSync, renameSync } from "node:fs";
      export default ({log}) => ({ dispose() {
        renameSync(log.path, log.path + ".original");
        mkdirSync(log.path);
        log.append({type:"ext/event",at:"t",source:"fixture",kind:"close",payload:{}});
      } });`,
    );
    const unsaved = await run(
      RUN,
      ["ping", "--events", "--json", "--extension", firstInput, "--extension", blockedSave],
      {
        cwd: project,
        env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
      },
    );
    const failure = unsaved.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line))
      .at(-1);
    expect(unsaved.code, unsaved.stderr).toBe(1);
    expect(failure).toMatchObject({
      type: "summary",
      ok: false,
      error: expect.stringContaining(failure.sessionFile),
      // 失败的摘要也带本次调用的计数与用量:失败前完成的请求已经计费。
      requests: 0,
      usage: expect.objectContaining({ inputTokens: 0, outputTokens: 0 }),
    });
    expect(model.calls).toBe(beforeHandled);

    // 纯文本模式:回复到 stdout,会话路径到 stderr
    const plain = await run(RUN, ["再来"], { cwd: project, env: { CLAROOK_CONFIG: cfg } });
    expect(plain.code, plain.stderr).toBe(0);
    expect(plain.stdout.trim()).toBe("收到:再来");
    expect(plain.stderr).toContain("[session:");
    // 只在结束时给出整段回答的供应商也要有输出;@图片 作为图片附上,没附上的文件在 stderr 说明。
    const quiet = join(tmp, "quiet.mjs");
    writeFileSync(
      quiet,
      `export default (ctx) => { ctx.registerProvider("quiet", { models: ["whole"], requiresApiKey: false,
        create(model) { return { model, async complete({ messages }) {
          const user = messages.filter((m) => m.role === "user").at(-1);
          return { text: "images " + JSON.stringify(user).split(${JSON.stringify(testImage.data)}).length, toolCalls: [], stopReason: "end" };
        } }; } }); return {}; };`,
    );
    writeFileSync(join(project, "shot.png"), Buffer.from(testImage.data, "base64"));
    writeFileSync(join(project, "big.txt"), "x".repeat(60 * 1024));
    const attached = await run(
      RUN,
      ["Compare @shot.png @big.txt", "--extension", quiet, "--model", "quiet/whole"],
      { cwd: project, env: { CLAROOK_CONFIG: cfg } },
    );
    expect(attached.stdout, attached.stderr).toBe("images 2\n");
    expect(attached.stderr).toContain("@big.txt: exceeds");
    // 请求失败时会话已经在盘上:最后一行照样写出它,可以接着重试。
    const rejected = await run(RUN, ["REJECT PROBE"], {
      cwd: project,
      env: { CLAROOK_CONFIG: cfg },
    });
    expect(rejected.code, rejected.stderr).toBe(1);
    const saved = /\[session: (.+)\]$/.exec(rejected.stderr.trimEnd())?.[1];
    expect(existsSync(resolve(project, saved ?? "missing"))).toBe(true);
    // 回答停在输出上限:已收到的文字照常输出,stderr 说明原因,退出 1,--json 的 ok 为假。
    const cut = await run(RUN, ["LENGTH PROBE"], { cwd: project, env: { CLAROOK_CONFIG: cfg } });
    expect(cut.code, cut.stderr).toBe(1);
    expect(cut.stdout.trim()).toBe("收到:LENGTH PROBE");
    expect(cut.stderr).toContain("Response incomplete");
    const cutJson = await run(RUN, ["LENGTH PROBE", "--json"], {
      cwd: project,
      env: { CLAROOK_CONFIG: cfg },
    });
    expect(cutJson.code, cutJson.stderr).toBe(1);
    expect(cutJson.stderr).toContain("Response incomplete");
    expect(JSON.parse(cutJson.stdout)).toMatchObject({
      ok: false,
      outcome: expect.stringContaining("Response incomplete"),
      text: "收到:LENGTH PROBE",
    });
    const launch = join(tmp, "C");
    const moved = join(tmp, "D");
    mkdirSync(launch);
    for (const name of ["a.txt", "b.txt"]) {
      writeFileSync(join(project, name), `original-${name}`);
      writeFileSync(join(launch, name), `wrong-${name}`);
    }
    const resumed = await run(
      RUN,
      ["--resume", sessionFile, "Compare @a.txt @b.txt", "--json", "--show-cost-estimate"],
      {
        cwd: launch,
        env: { CLAROOK_CONFIG: cfg },
      },
    );
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({
      usage: expectedUsage,
      estimatedCostUsd: 0.000112,
      estimatedCostStatus: "estimated",
    });
    expect(JSON.parse(resumed.stdout).text).toContain("original-a.txt");
    expect(JSON.parse(resumed.stdout).text).toContain("original-b.txt");
    expect(JSON.parse(resumed.stdout).text).not.toContain("wrong-");
    renameSync(project, moved);
    // 项目搬走了,会话文件留在用户目录原处;它记着的工作目录已经不存在。
    const movedFile = sessionFile;
    const beforeBinding = readFileSync(movedFile, "utf8");
    const beforeCalls = model.calls;
    const unavailable = await run(RUN, ["--resume", movedFile, "Continue"], {
      cwd: launch,
      env: { CLAROOK_CONFIG: cfg },
    });
    expect(unavailable.code).toBe(2);
    expect(unavailable.stderr).toContain("clarook sessions directory");
    expect(model.calls).toBe(beforeCalls);
    const rebound = await run(resolve("cli/sessions-cli.ts"), ["directory", movedFile, moved], {
      cwd: launch,
      env: { CLAROOK_CONFIG: cfg },
    });
    expect(rebound.code, rebound.stderr).toBe(0);
    expect(readFileSync(movedFile, "utf8").startsWith(beforeBinding)).toBe(true);
    for (const name of ["a.txt", "b.txt"]) writeFileSync(join(moved, name), `moved-${name}`);
    const continued = await run(RUN, ["--resume", movedFile, "Compare @a.txt @b.txt", "--json"], {
      cwd: launch,
      env: { CLAROOK_CONFIG: cfg },
    });
    expect(continued.code, continued.stderr).toBe(0);
    expect(JSON.parse(continued.stdout).usage).toEqual(expectedUsage);
    expect(JSON.parse(continued.stdout).text).toContain("moved-a.txt");
    expect(JSON.parse(continued.stdout).text).toContain("moved-b.txt");
    const reboundEvents = readFileSync(movedFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as AgentEvent);
    expect(directoryAt(reboundEvents)?.cwd).toBe(moved);
    expect(reboundEvents[0]).toEqual(events[0]);

    // 命令留下的后台进程占着输出管道(30 秒):一次性模式照常自然退出,不等它结束。
    // 三个平台都跑:Windows 的命名管道同样要放手。上限只要明显小于 30 秒,不靠起进程的快慢。
    const backgroundStart = Date.now();
    const background = await run(RUN, ["BACKGROUND PROBE", "--json"], {
      cwd: launch,
      env: { CLAROOK_CONFIG: cfg, CLAROOK_CREDENTIALS: join(tmp, "no-credentials.json") },
    });
    expect(background.code, background.stderr).toBe(0);
    expect(JSON.parse(background.stdout).text).toContain("started");
    expect(Date.now() - backgroundStart).toBeLessThan(20000);
    // 调用工具之前说过话:下一段回答另起一行。
    const narrated = await run(RUN, ["NARRATED PROBE"], {
      cwd: launch,
      env: { CLAROOK_CONFIG: cfg },
    });
    expect(narrated.stdout.split("\n")[0], narrated.stderr).toBe("Reading first.");
    // 标准输出是管道:断流那次的半截不写出去,只有重试后的完整回答。
    const broken = await run(RUN, ["BROKEN PROBE"], { cwd: launch, env: { CLAROOK_CONFIG: cfg } });
    expect(broken.stdout, broken.stderr).toBe("收到:BROKEN PROBE\n");
    // 说过一段话之后失败:已写出的那段以换行收尾,后面的报错不接在它后面。
    const failed = await run(RUN, ["NARRATED PROBE REJECTED"], {
      cwd: launch,
      env: { CLAROOK_CONFIG: cfg },
    });
    expect(failed.code).toBe(1);
    expect(failed.stdout, failed.stderr).toBe("Reading first.\n");
    await model.close();
  }, 120000);
});
