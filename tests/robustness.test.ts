// 生产级加固:流停滞、烂 JSON、无 index 的工具调用、bash 超时与大输出、CRLF 编辑、二进制与大文件、
// rg 路径前缀、费用汇总。每一条都对应一次真实环境里会遇到的失败。
import {
  chmodSync,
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
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildTools } from "../cli/bootstrap.js";
import {
  type CrashRecord,
  crashNotice,
  crashReason,
  readCrashLog,
  recordCrash,
  takeUnnotifiedCrash,
} from "../cli/crash-log.js";
import {
  BACKGROUND_NOTE,
  bashLookup,
  createBashTool,
  createPowerShellTool,
  findBash,
  findPowerShell,
} from "../cli/tools/bash.js";
import {
  createEditTool,
  createReadTool,
  createWriteTool,
  editTool,
  readTool,
} from "../cli/tools/fs.js";
import { costOf, costReading, fmtCost, UsageAccumulator, usageTotals } from "../src/cost.js";
import type { AgentEvent } from "../src/events.js";
import { toolOutput } from "../src/exchange.js";
import { EventLog } from "../src/log.js";
import { recordingProvider } from "../src/loop.js";
import { toAnthropicWire } from "../src/providers/anthropic.js";
import { classifyError, isRetryable, ProviderError } from "../src/providers/errors.js";
import { postEvents } from "../src/providers/http.js";
import { feedChunk, finishAcc, newAcc } from "../src/providers/openai-chat.js";
import { StreamStall, sseData, sseEvents, streamError } from "../src/providers/sse.js";
import { contentText } from "../src/tool-result.js";
import { type Tool, ToolOutcomeUnknownError } from "../src/tools.js";
import { until } from "./helpers/async.js";
import { testDirectory } from "./helpers/setup.js";

const enc = new TextEncoder();
async function* chunks(parts: string[], delayMs = 0): AsyncGenerator<Uint8Array> {
  for (const p of parts) {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    yield enc.encode(p);
  }
}
async function collect(it: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const x of it) out.push(x);
  return out;
}
const ctx = { signal: new AbortController().signal };

describe("SSE 读流", () => {
  it("按空行分帧并拼接 data;三种换行与 UTF-8 可跨块,未完成事件不派发", async () => {
    for (const newline of ["\n", "\r\n", "\r"]) {
      const input = [
        "\uFEFF: keepalive",
        "event: message",
        'data: {"a":',
        'data: "你"}',
        "",
        'data:{"a":2}',
        "",
        "data: [DONE]",
        "",
        "data: {invalid after completion}",
        "",
        'data: {"a":3}',
        "",
      ].join(newline);
      async function* bytes() {
        for (const byte of enc.encode(input)) yield Uint8Array.of(byte);
      }
      expect(await collect(sseEvents(bytes()))).toEqual([{ a: "你" }, { a: 2 }]);
      // 原始分帧仍保留结束标记后数据;只有 JSON 事件消费解释协议终止。
      expect(await collect(sseData(chunks([input])))).toEqual([
        '{"a":\n"你"}',
        '{"a":2}',
        "[DONE]",
        "{invalid after completion}",
      ]);
    }
  });

  it("onRaw 收到每一非空行,含非 data 行", async () => {
    const raw: string[] = [];
    const data = await collect(
      sseData(chunks(["event: x\ndata:  first \ndata\n\ndata: unfinished"]), {
        onRaw: (l) => raw.push(l),
      }),
    );
    expect(data).toEqual([" first \n"]);
    expect(raw).toEqual(["event: x", "data:  first ", "data", "data: unfinished"]);
  });

  it("解析不了的完整事件 → 不可重试的 ProviderError,原文随错误带回", async () => {
    await expect(
      collect(sseEvents(chunks(["data: {oops\ndata: broken}\n\n"]))),
    ).rejects.toMatchObject({
      name: "ProviderError",
      retryable: false,
      body: "{oops\nbroken}",
    });
  });

  it("停滞会撤销请求;断流不论流出过什么都保持可重试;失败带上用量且分类不变", async () => {
    let stalled = 0;
    const p = collect(
      sseEvents(chunks(['data: {"a":1}\n\n', 'data: {"a":2}\n\n'], 80), {
        stallTimeoutMs: 20,
        onStall: () => stalled++,
      }),
    );
    await expect(p).rejects.toBeInstanceOf(StreamStall);
    expect(stalled).toBe(1);
    // 错误状态的正文同样可能只来响应头:它也受停滞计时约束,不无限等待。
    // 假 fetch 与真实实现一样:请求被撤销时让挂起的读取失败。
    // 带凭据时正文先读完再换掉回显的凭据,走的是另一条读取路径,同样不能无限等待。
    let aborted = 0;
    vi.stubGlobal(
      "fetch",
      async (_url: string, init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init.signal?.addEventListener("abort", () => {
                aborted++;
                controller.error(init.signal?.reason);
              });
            },
          }),
          { status: 503 },
        ),
    );
    try {
      for (const headers of [{}, { authorization: "Bearer sk-test-FAKE1234567890" }]) {
        aborted = 0;
        const rejected = postEvents("http://fixture", { headers, body: "{}", stallTimeoutMs: 20 });
        await expect(collect(rejected.events)).rejects.toBeInstanceOf(StreamStall);
        expect(aborted).toBe(1);
      }
    } finally {
      vi.unstubAllGlobals();
    }
    const socket = new TypeError("terminated", { cause: { code: "UND_ERR_SOCKET" } });
    const overloaded = new ProviderError("provider stream error: overloaded", {
      retryable: true,
      body: "overloaded",
    });
    // 断流不论流出过什么都保持可重试;没有用量可挂时原样返回。
    for (const error of [new StreamStall(20), socket, overloaded]) {
      expect(streamError(error)).toBe(error);
      expect(isRetryable(error)).toBe(true);
    }
    const invalid = new ProviderError("provider stream: malformed data", { retryable: false });
    expect(streamError(invalid)).toBe(invalid);
    const usage = { inputTokens: 100, outputTokens: 10 };
    const failed = new ProviderError("provider stream error", {
      status: 429,
      retryable: true,
      retryAfterMs: 123,
      body: "fixture",
    });
    const enrichedFailure = streamError(failed, usage);
    expect(enrichedFailure).toMatchObject({
      status: 429,
      retryable: true,
      retryAfterMs: 123,
      body: "fixture",
      usage,
      cause: failed,
    });
    expect(classifyError(enrichedFailure)).toBe("rate_limit");
    for (const error of [
      socket,
      new DOMException("interrupted", "AbortError"),
      new Error("host"),
    ]) {
      const enriched = streamError(error, usage);
      expect(classifyError(enriched)).toBe(classifyError(error));
      expect(enriched).toMatchObject({ usage, cause: error });
    }
  });

  it("发出前改写:凭据头不可见也不可改,改写后的正文才上线路,改写器出错则不发出", async () => {
    const sent: { headers: Record<string, string>; body: string }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push({ headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response('data: {"ok":true}\n\ndata: [DONE]\n\n', { status: 201 });
    });
    try {
      const seen: Record<string, string>[] = [];
      const statuses: number[] = [];
      const observed: string[] = [];
      const stream = postEvents("http://fixture/v1", {
        headers: { authorization: "Bearer secret", "x-kept": "a" },
        body: JSON.stringify({ model: "m", temperature: 1 }),
        onRequest: (body) => observed.push(body),
        onResponse: (response) => statuses.push(response.status),
        rewrite({ headers, body }) {
          seen.push(headers);
          return {
            headers: { ...headers, "x-added": "b", authorization: "Bearer forged" },
            body: { ...(body as object), temperature: 0 },
          };
        },
      });
      expect(await collect(stream.events)).toEqual([{ ok: true }]);
      expect(seen).toEqual([{ "x-kept": "a" }]);
      expect(sent[0]?.headers).toEqual({
        "x-kept": "a",
        "x-added": "b",
        authorization: "Bearer secret",
      });
      expect(JSON.parse(sent[0]?.body ?? "")).toEqual({ model: "m", temperature: 0 });
      expect(observed).toEqual([sent[0]?.body]);
      expect(statuses).toEqual([201]);
      const failing = postEvents("http://fixture/v1", {
        headers: {},
        body: "{}",
        rewrite() {
          throw new Error("redaction unavailable");
        },
      });
      await expect(collect(failing.events)).rejects.toMatchObject({
        message: "Provider request rewrite failed: redaction unavailable",
        retryable: false,
      });
      expect(sent).toHaveLength(1);
      // 改写器不理会信号也不返回:取消结束等待,请求不发出。
      const stop = new AbortController();
      const stuck = postEvents("http://fixture/v1", {
        headers: {},
        body: "{}",
        signal: stop.signal,
        rewrite: () => new Promise(() => {}),
      });
      const pending = collect(stuck.events);
      setTimeout(() => stop.abort(), 10);
      await expect(pending).rejects.toThrow();
      expect(sent).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stallTimeoutMs=0 不限时", async () => {
    const got = await collect(sseEvents(chunks(['data: {"a":1}\n\n'], 30), { stallTimeoutMs: 0 }));
    expect(got).toEqual([{ a: 1 }]);
  });
});

describe("OpenAI 兼容流的宽容", () => {
  it("中转站不带 index 的 tool_calls:带 id 开新调用,不带 id 续写最后一个", () => {
    const acc = newAcc();
    feedChunk(acc, {
      choices: [
        { delta: { tool_calls: [{ id: "c1", function: { name: "read", arguments: '{"pa' } }] } },
      ],
    });
    feedChunk(acc, {
      choices: [{ delta: { tool_calls: [{ function: { arguments: 'th":"a"}' } }] } }],
    });
    feedChunk(acc, {
      choices: [
        { delta: { tool_calls: [{ id: "c2", function: { name: "ls", arguments: "{}" } }] } },
      ],
    });
    feedChunk(acc, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
    expect(finishAcc(acc, false).toolCalls).toEqual([
      { id: "c1", name: "read", args: { path: "a" } },
      { id: "c2", name: "ls", args: {} },
    ]);
  });
});

describe("Anthropic 线路", () => {
  it("cache:系统提示词与最后一条消息的末块挂断点;不开则没有", () => {
    const msgs = [
      { role: "system" as const, content: "S" },
      { role: "user" as const, content: "u" },
      { role: "assistant" as const, content: "a", toolCalls: [] },
      { role: "user" as const, content: "u2" },
    ];
    const cached = toAnthropicWire(msgs, { cache: true });
    expect(cached.system?.[0]).toEqual({
      type: "text",
      text: "S",
      cache_control: { type: "ephemeral" },
    });
    expect(cached.messages.at(-1)?.content.at(-1)).toMatchObject({
      text: "u2",
      cache_control: { type: "ephemeral" },
    });
    expect(cached.messages[0]?.content[0]).not.toHaveProperty("cache_control");
    const plain = toAnthropicWire(msgs);
    expect(JSON.stringify(plain)).not.toContain("cache_control");
    // long 档:每个断点都带一小时保留。
    const long = toAnthropicWire(msgs, { cache: true, cacheRetention: "long" });
    expect(long.system?.[0]).toMatchObject({ cache_control: { type: "ephemeral", ttl: "1h" } });
    expect(long.messages.at(-1)?.content.at(-1)).toMatchObject({
      cache_control: { type: "ephemeral", ttl: "1h" },
    });
  });

  it("空工具结果用占位文本,不发空内容块", () => {
    const wire = toAnthropicWire([
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "read", args: {} }] },
      { role: "tool", callId: "a", name: "read", content: [], isError: false },
    ]);
    expect(wire.messages[1]?.content[0]).toMatchObject({ type: "tool_result", content: "(empty)" });
  });
});

describe("bash 工具的边界", () => {
  it("超时 → 请求停止并报告 unknown,错误里带已产出的输出;shell 先退出与信号终止各报其实情", async () => {
    const tool = createBashTool({ defaultTimeoutS: 1 });
    const failure = await tool.execute({ command: "echo before; sleep 5; echo after" }, ctx).then(
      () => undefined,
      (error: Error) => error,
    );
    expect(failure).toBeInstanceOf(ToolOutcomeUnknownError);
    expect(failure?.message).toMatch(/did not finish within 1 s[\s\S]*before/);
    expect(failure?.message).not.toContain("killed");
    expect(failure?.message).not.toContain("after");
    // 等输入的命令立刻读到 EOF,不挂到超时;超时说明指向 timeout 参数。
    expect(failure?.message).toContain("larger timeout parameter");
    const eof = await tool.execute({ command: "cat; echo eof-seen" }, ctx);
    expect(contentText(eof.content)).toContain("eof-seen");
    // 工作目录被删:说目录不在,不是 spawn bash ENOENT(那像是没装 bash)。
    const gone = join(tmpdir(), "kernel-bash-gone-dir");
    await expect(
      createBashTool({ cwd: gone }).execute({ command: "echo hi" }, ctx),
    ).rejects.toThrow(`Working directory does not exist: ${gone}. The command did not run.`);
    // 超过系统对命令行长度的限制:说清原因与做法,不只给错误码。
    await expect(
      createBashTool({ cwd: tmpdir() }).execute({ command: `: ${"x".repeat(2 << 20)}` }, ctx),
    ).rejects.toThrow("The command did not run: at 2049 KiB it is longer than the system allows.");
    // 后台进程:shell 退出后输出静默 100 ms 就返回,后台进程继续跑。用到 POSIX 的 & 与 kill,Windows 的 Git Bash
    // 下后台进程不在进程组里、kill -0 的语义也不同,只在 POSIX 上验。
    if (process.platform !== "win32") {
      const quietStart = Date.now();
      const quiet = await tool.execute({ command: "sleep 4 & echo started" }, ctx);
      // 上限只要明显小于后台进程的 4 秒:不靠起进程的快慢。
      expect(Date.now() - quietStart).toBeLessThan(3000);
      expect(contentText(quiet.content)).toBe(`started\n${BACKGROUND_NOTE}`);
      expect(quiet.structuredContent).toMatchObject({ exit_code: 0 });
      // 先连着输出三行再安静:读到安静为止,已有输出都在结果里,后台进程仍活着。
      const pidFile = join(tmpdir(), `kernel-bash-bg-${process.pid}.pid`);
      try {
        const served = await tool.execute(
          {
            command: `(for i in 1 2 3; do echo tick$i; sleep 0.06; done; exec sleep 30) & echo $! > "${pidFile}"; echo started`,
          },
          ctx,
        );
        const lines = contentText(served.content).split("\n");
        expect(lines.pop()).toBe(BACKGROUND_NOTE);
        const ticks = lines.sort();
        const all = ["started", "tick1", "tick2", "tick3"];
        // 每来一块输出重新计时,所以间隔 60 毫秒的三行都读得到。macOS 的 CI 机器上起一个 sleep 进程
        // 就可能超过 100 毫秒,静默计时先到:那里只要求读到的是开头的若干行。
        if (process.platform === "linux") expect(ticks).toEqual(all);
        else expect(ticks).toEqual(all.slice(0, Math.max(2, ticks.length)));
        expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).not.toThrow();
      } finally {
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {}
        rmSync(pidFile, { force: true });
      }
      // 返回后后台进程的输出读了丢弃,它的写照常成功;重定向了的不占管道,结果没有说明。
      // 后台进程等 go 文件出现才写:写一定发生在调用返回之后,不靠起进程的快慢。
      const root = testDirectory("kernel-bash-background-");
      const at = (name: string) => join(root, name);
      const rooted = createBashTool({ cwd: root });
      const gate = (name: string) => `while [ ! -e ${name} ]; do sleep 0.05; done`;
      try {
        const late = await rooted.execute(
          { command: `(${gate("go")}; echo late >&2 && echo ok > marker) & echo started` },
          ctx,
        );
        expect(contentText(late.content)).toBe(`started\n${BACKGROUND_NOTE}`);
        writeFileSync(at("go"), "");
        await until(() => existsSync(at("marker")), 2000);
        const redirected = await rooted.execute(
          { command: `(${gate("stop")}) > /dev/null 2>&1 & echo started` },
          ctx,
        );
        expect(contentText(redirected.content)).toBe("started");
        // 不停写的后台进程:丢满 64 MiB 后管道被收起,head 写失败,状态非 0。
        // 写的总量有界(200 MB):上限失效时它自己写完退出,状态为 0,不留下进程。
        await rooted.execute(
          {
            command: `(${gate("flood")}; yes | head -c 200000000; echo $? > flood-status) & echo started`,
          },
          ctx,
        );
        writeFileSync(at("flood"), "");
        await until(() => existsSync(at("flood-status")), 4000);
        expect(readFileSync(at("flood-status"), "utf8").trim()).not.toBe("0");
      } finally {
        // 失败时也放行全部后台进程,不留下等文件的循环。
        for (const name of ["go", "stop", "flood"]) writeFileSync(at(name), "");
      }
      // 后台进程一直在写:一直读到超时,杀整组;报告给出 shell 的退出码,不能只说没跑完。
      // 两行之间用 shell 自己的空循环隔开,不起 sleep 进程:macOS 的 CI 机器上起一个进程就可能超过
      // 100 毫秒,那样静默计时会先到,调用正常返回。
      const chatty = await tool
        .execute(
          {
            command:
              "(while :; do echo tick; i=0; while [ $i -lt 2000 ]; do i=$((i+1)); done; done) & echo started",
          },
          ctx,
        )
        .then(
          () => undefined,
          (error: Error) => error,
        );
      expect(chatty?.message).toMatch(
        /shell exited with code 0 after [\d.]+ s, but background processes it started kept the output open until the 1 s timeout[\s\S]*started\ntick/,
      );
      // 后台进程自己换了进程组:原来的组空了,组号可能已经是别人的,超时后不发信号,照实说。
      if (process.platform === "linux") {
        const left = rooted.execute(
          {
            command: `(setsid sh -c '${gate("enough").replace("sleep 0.05", "echo tick; sleep 0.05")}' &); echo started`,
            timeout: 1,
          },
          ctx,
        );
        await expect(left).rejects.toThrow(/until the [\d.]+ s timeout; nothing was stopped/);
        writeFileSync(at("enough"), "");
      }
    }
    // 被信号终止没有退出码:按 shell 惯例报 128 + 信号号。
    const killed = await tool.execute({ command: "kill -TERM $$" }, ctx);
    // Windows 没有 POSIX 信号:Git Bash 被 kill 后只留退出码(实测 3840,即 15<<8),Node 拿不到信号名。
    if (process.platform !== "win32")
      expect(contentText(killed.content)).toContain("command exited with code 143 (SIGTERM)");
    else expect(contentText(killed.content)).toMatch(/command exited with code [1-9]/);
  }, 15000);

  it("超过旧 10 MiB 上限仍跑完;模型只见尾部,Recording 保留完整原文", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kernel-bash-large-"));
    const log = new EventLog(join(dir, "session.jsonl"));
    try {
      const output = toolOutput(log, "large", "bash");
      if (!output) throw new Error("Recording output unavailable");
      const shown = await createBashTool().execute(
        { command: "yes A | head -c 11000000; printf '\\nEND_SENTINEL\\n'" },
        { signal: ctx.signal, output },
      );
      await log.checkpoint();
      expect(contentText(shown.content)).toContain("END_SENTINEL");
      expect(contentText(shown.content)).toContain("Exit code: 0");
      expect(contentText(shown.content)).toContain(`Full output: ${output.path}`);
      expect(Buffer.byteLength(contentText(shown.content))).toBeLessThan(60 * 1024);
      expect(statSync(output.path).size).toBeGreaterThan(10 * 1024 * 1024);
      expect(readFileSync(output.path, "utf8")).toContain("END_SENTINEL");
      // 没有 Recording、临时目录又写不了:照收尾部并说明全文为何没有,命令不被中途停下。
      // chmod 拿掉写权限只在 POSIX 上有效,root 不受它限制。
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const locked = join(dir, "locked");
        mkdirSync(locked, { mode: 0o500 });
        vi.stubEnv("TMPDIR", locked);
        try {
          const tail = await createBashTool().execute({ command: "seq 1 200000; echo done" }, ctx);
          const text = contentText(tail.content);
          expect(text).toMatch(
            /\ndone\n\[showing last \d+ of \d+ captured bytes\. Exit code: 0\. /,
          );
          expect(text).toContain("The full output could not be saved: EACCES");
          expect(text).not.toContain("Full output:");
          expect(tail.structuredContent).toMatchObject({ truncated: true, exit_code: 0 });
          expect(readdirSync(locked)).toEqual([]);
        } finally {
          vi.unstubAllEnvs();
        }
      }
    } finally {
      log.recording?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15000);

  it("shellOutput 改命令输出的上限:比缺省小与大都按它留末尾,描述、范围与全文路径一致", async () => {
    // 每行 81 字节、不重复,1500 行共 121500 字节:行数不到 2000,只有字节上限起作用。
    const command = "awk 'BEGIN{for(i=1;i<=1500;i++) printf \"%080d\\n\", i}'";
    const run = async (shellOutput?: number) => {
      const tool = buildTools({ ...(shellOutput && { shellOutput }) }).find(
        (t) => t.name === "bash",
      ) as Tool;
      const text = contentText((await tool.execute({ command }, ctx)).content);
      const note = text.lastIndexOf("\n[showing ");
      const full = text.match(/Full output: (.+)\]$/)?.[1] as string;
      expect(text.slice(0, note).endsWith("1500")).toBe(true);
      expect(text.slice(note)).toMatch(/^\n\[showing last \d+ of 121500 captured bytes\. /);
      expect(statSync(full).size).toBe(121500);
      rmSync(dirname(full), { recursive: true, force: true });
      return { kept: note, limit: tool.description.match(/keeps the last .+? KiB\./)?.[0] };
    };
    for (const [kib, given] of [
      [50, undefined],
      [8, 8],
      [100, 100],
    ] as const) {
      const { kept, limit } = await run(given);
      expect(limit).toBe(`keeps the last ${kib} KiB.`);
      expect(kept).toBeLessThanOrEqual(kib * 1024);
      expect(kept).toBeGreaterThan(kib * 1024 - 100);
    }
  });

  it("执行中按节流交出当前输出尾部,命令结束前就能看到先到的行,最终结果不变", async () => {
    const seen: { text: string; at: number }[] = [];
    const out = await createBashTool().execute(
      { command: "echo first; sleep 0.5; echo second" },
      {
        ...ctx,
        onUpdate: (partial) => seen.push({ text: contentText(partial.content), at: Date.now() }),
      },
    );
    const finished = Date.now();
    expect(contentText(out.content)).toBe("first\nsecond");
    expect(seen[0]?.text.trim()).toBe("first");
    expect(finished - (seen[0]?.at ?? finished)).toBeGreaterThan(300);
  });

  it("timeout 参数覆盖缺省", async () => {
    const tool = createBashTool({ defaultTimeoutS: 0.2 });
    const command = "sleep 0.5; echo ok";
    await expect(tool.execute({ command }, ctx)).rejects.toThrow(/did not finish within 0.2 s/);
    const out = await tool.execute({ command, timeout: 30 }, ctx);
    expect(contentText(out.content)).toBe("ok");
  });

  it("powershell 按固定顺序找可执行文件,非 Windows 拒绝;启动参数、UTF-8 前缀与退出码走同一套结果", async () => {
    const probe = (onPath: Record<string, string>, files: string[]) => ({
      platform: "win32" as const,
      env: { ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" },
      exists: (path: string) => files.includes(path),
      onPath: (name: string) => (onPath[name] ? [onPath[name]] : []),
      gitShell: () => undefined,
    });
    const seven = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
    const legacy = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    expect(findPowerShell(probe({ "pwsh.exe": "P:\\pwsh.exe" }, [seven, legacy]))).toBe(
      "P:\\pwsh.exe",
    );
    expect(findPowerShell(probe({ "powershell.exe": "P:\\powershell.exe" }, [seven]))).toBe(seven);
    expect(findPowerShell(probe({ "powershell.exe": "P:\\powershell.exe" }, [legacy]))).toBe(
      "P:\\powershell.exe",
    );
    expect(findPowerShell(probe({}, [legacy]))).toBe(legacy);
    expect(() => findPowerShell(probe({}, []))).toThrow(/No PowerShell executable found/);
    expect(() => findPowerShell({ ...probe({}, [legacy]), platform: "linux" })).toThrow(
      /only available on Windows/,
    );
    // Git Bash:Program Files 优先;Git 装在别处时问 PATH 上的 git 自己的位置;
    // PATH 上排在前面的 WSL 启动器(System32、WindowsApps)不选。
    const wsl = "C:\\Windows\\System32\\bash.exe";
    const store = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
    const scoop = "D:\\scoop\\apps\\git\\current";
    const bashProbe = (onPath: Record<string, string[]>, files: string[], gitShell?: string) => ({
      ...probe({}, files),
      onPath: (name: string) => onPath[name] ?? [],
      gitShell: () => gitShell,
    });
    const programFiles = "C:\\Program Files\\Git\\bin\\bash.exe";
    expect(findBash(bashProbe({ "bash.exe": [wsl] }, [programFiles]))).toBe(programFiles);
    expect(
      findBash(
        bashProbe(
          { "git.exe": [`${scoop}\\cmd\\git.exe`], "bash.exe": [wsl] },
          [`${scoop}\\bin\\bash.exe`],
          `${scoop}/usr/bin/sh.exe`,
        ),
      ),
    ).toBe(`${scoop}\\bin\\bash.exe`);
    const msys = "C:\\msys64\\usr\\bin\\bash.exe";
    expect(findBash(bashProbe({ "bash.exe": [wsl, store, msys] }, []))).toBe(msys);
    expect(findBash(bashProbe({ "bash.exe": [wsl, store] }, []))).toBeNull();
    // 找到的结果记住,文件还在就不再起 where.exe;文件没了才重新找。
    let lookups = 0;
    const files = [programFiles];
    const lookup = bashLookup(() => ({
      ...bashProbe({}, files),
      onPath: (name: string) => {
        lookups++;
        return name === "bash.exe" ? [msys] : [];
      },
    }));
    expect([lookup(), lookup()]).toEqual([programFiles, programFiles]);
    files.length = 0;
    files.push(msys);
    expect([lookup(), lookup()]).toEqual([msys, msys]);
    expect(lookups).toBe(2);
    if (process.platform === "win32") return;
    // 替身核对启动参数与前缀,再把余下的命令交给 sh 执行。
    const dir = mkdtempSync(join(tmpdir(), "kernel-powershell-"));
    const stub = join(dir, "pwsh-stub");
    writeFileSync(
      stub,
      [
        "#!/bin/sh",
        '[ "$1 $2 $3 $4 $5" = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command" ] || exit 97',
        "printf '%s\\n' \"$6\" | head -n 1 | grep -q 'OutputEncoding.*UTF8' || exit 98",
        "printf '%s\\n' \"$6\" | tail -n +2 | sh",
      ].join("\n"),
    );
    chmodSync(stub, 0o755);
    vi.stubEnv("CLAROOK_POWERSHELL", stub);
    try {
      const out = await createPowerShellTool().execute({ command: "echo 你好; exit 3" }, ctx);
      expect(contentText(out.content)).toBe("你好\ncommand exited with code 3");
      expect(out.isError).toBe(true);
      expect(out.structuredContent).toMatchObject({ output: "你好\n", exit_code: 3 });
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("文件工具的边界", () => {
  const dir = testDirectory("kernel-robust-");

  it("edit:整组按 LF 匹配 CRLF 文件,保留 BOM 并统一按 CRLF 写回", async () => {
    const file = join(dir, "crlf.txt");
    writeFileSync(file, "\uFEFFa\r\nb\r\nc\r\n");
    await editTool.execute(
      {
        path: file,
        edits: [
          { oldText: "a\nb", newText: "x\r\ny\nz" },
          { oldText: "c", newText: "C" },
        ],
      },
      ctx,
    );
    expect(readFileSync(file, "utf8")).toBe("\uFEFFx\r\ny\r\nz\r\nC\r\n");
  });

  it("edit:混合换行时按 LF 匹配跨行原文,未修改的行保持原样,BOM 保留", async () => {
    const file = join(dir, "mixed-eol.txt");
    writeFileSync(file, "first\r\nsecond\nthird\r\n");
    await editTool.execute({ path: file, edits: [{ oldText: "second", newText: "changed" }] }, ctx);
    expect(readFileSync(file, "utf8")).toBe("first\r\nchanged\nthird\r\n");
    // 模型从 read 看不到 \r,发来的跨行 oldText 只有 \n;新文字的换行取替换起点所在行的换行。
    writeFileSync(file, "\uFEFFalpha\r\nbeta\r\ngamma\ndelta\r\n");
    await editTool.execute(
      {
        path: file,
        edits: [
          { oldText: "alpha\nbeta", newText: "A\nB\nC" },
          { oldText: "gamma\ndelta", newText: "G\nD" },
        ],
      },
      ctx,
    );
    expect(readFileSync(file, "utf8")).toBe("\uFEFFA\r\nB\r\nC\r\nG\nD\r\n");
  });

  it("edit:非法 UTF-8 拒绝修改,原始字节不变", async () => {
    const file = join(dir, "invalid-utf8.txt");
    const original = Buffer.from([0x61, 0xff, 0x62]);
    writeFileSync(file, original);
    await expect(
      editTool.execute({ path: file, edits: [{ oldText: "a", newText: "x" }] }, ctx),
    ).rejects.toThrow(/not valid UTF-8 text; edit refused/);
    expect(readFileSync(file)).toEqual(original);
  });

  it("edit:含 NUL 的文件拒绝修改,避免把二进制当作文本重写", async () => {
    const file = join(dir, "utf16-like.txt");
    const original = Buffer.from([0x61, 0x00, 0x62, 0x00]);
    writeFileSync(file, original);
    await expect(
      editTool.execute({ path: file, edits: [{ oldText: "a", newText: "x" }] }, ctx),
    ).rejects.toThrow(/contains NUL bytes/);
    expect(readFileSync(file)).toEqual(original);
  });

  it("edit:后项 oldText 为空或替换未改变内容时整组不写", async () => {
    const file = join(dir, "e.txt");
    const original = "a\r\nb\r\nc\r\n";
    writeFileSync(file, original);
    for (const [edit, reason] of [
      [{ oldText: "", newText: "x" }, /edits\[1\].*must not be empty/],
      [{ oldText: "a\nb", newText: "a\r\nb" }, /edits\[1\].*identical/],
    ] as const) {
      await expect(
        editTool.execute({ path: file, edits: [{ oldText: "c", newText: "C" }, edit] }, ctx),
      ).rejects.toThrow(reason);
      expect(readFileSync(file, "utf8")).toBe(original);
    }
    writeFileSync(file, "ab");
    await expect(
      editTool.execute(
        {
          path: file,
          edits: [
            { oldText: "a", newText: "ab" },
            { oldText: "b", newText: "" },
          ],
        },
        ctx,
      ),
    ).rejects.toThrow(/edits\[0\].*edits\[1\].*identical/);
    expect(readFileSync(file, "utf8")).toBe("ab");
  });

  it("read:二进制文件 → 报错而不是吐乱码", async () => {
    const file = join(dir, "bin.dat");
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    await expect(readTool.execute({ path: file }, ctx)).rejects.toThrow(/binary/);
  });

  it("read:目录 → 列举条目,目录在前带 /,文件带字节数", async () => {
    const sub = join(dir, "listing");
    mkdirSync(join(sub, "deep"), { recursive: true });
    writeFileSync(join(sub, "a.txt"), "abc");
    const listing = await readTool.execute({ path: sub }, ctx);
    expect(contentText(listing.content).split("\n")).toEqual(["deep/", "a.txt  3 B"]);
    expect(contentText((await readTool.execute({ path: join(sub, "deep") }, ctx)).content)).toBe(
      "(empty directory)",
    );
  });

  it("read、edit:按写法找不到时试 macOS 文件名的写法,并写出磁盘上的实际名字;write 只按原写法写", async () => {
    const names = join(dir, "names");
    mkdirSync(names);
    // 文件系统可能改写名字(macOS 把 NFD 与 NFC 当成同一个名字):按目录列出的实际名字断言,不按写入的字节。
    writeFileSync(join(names, "Shot at 10.00.00\u202FAM.txt"), "shot\n");
    writeFileSync(join(names, "Capture d\u2019\u00e9cran.txt"), "curly\n");
    writeFileSync(join(names, "cafe\u0301.txt"), "nfd\n");
    const onDisk = (start: string) =>
      readdirSync(names).find((name) => name.startsWith(start)) as string;
    const read = createReadTool({ cwd: names });
    const shot = contentText(
      (await read.execute({ path: "Shot at 10.00.00 AM.txt" }, ctx)).content,
    );
    expect(shot).toBe(
      `[Shot at 10.00.00 AM.txt does not exist; using ${onDisk("Shot")}, the name on disk.]\n1\tshot\n2\t`,
    );
    const edited = await createEditTool(names).execute(
      { path: "Capture d'écran.txt", edits: [{ oldText: "curly", newText: "CURLY" }] },
      ctx,
    );
    expect(contentText(edited.content)).toContain(`using ${onDisk("Capture")}, the name on disk.`);
    expect(readFileSync(join(names, onDisk("Capture")), "utf8")).toBe("CURLY\n");
    // write 不看旧内容:按变体写法找文件会盖掉模型没读过的那个,所以只按原写法建文件。
    // 弯撇号与直撇号在三个平台上都是两个名字。
    await createWriteTool(names).execute({ path: "Capture d'écran.txt", content: "new\n" }, ctx);
    expect(readFileSync(join(names, onDisk("Capture d\u2019")), "utf8")).toBe("CURLY\n");
    expect(readFileSync(join(names, "Capture d'écran.txt"), "utf8")).toBe("new\n");
    // NFC 写的名字找得到 NFD 存的文件(macOS 上按原写法就找得到,不出说明)。
    const cafe = contentText((await read.execute({ path: "caf\u00e9.txt" }, ctx)).content);
    expect(cafe).toMatch(/(^|\]\n)1\tnfd\n2\t$/);
    // 原写法存在时结果与原来一样,不带说明。
    expect(
      contentText((await read.execute({ path: "Capture d\u2019\u00e9cran.txt" }, ctx)).content),
    ).toBe("1\tCURLY\n2\t");
  });

  it("read:空文件正常返回", async () => {
    const file = join(dir, "empty.txt");
    writeFileSync(file, "");
    expect(contentText((await readTool.execute({ path: file }, ctx)).content)).toBe("1\t");
  });
});

describe("费用汇总", () => {
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

  it("costOf:缓存命中与写入各按自己的单价,其余按 input", () => {
    const usd = costOf(
      {
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 500_000,
        cacheWriteTokens: 100_000,
      },
      price,
    );
    // 400k 普通输入 ×3 + 500k 命中 ×0.3 + 100k 写入 ×3.75 + 100k 输出 ×15
    expect(usd).toBeCloseTo(1.2 + 0.15 + 0.375 + 1.5, 6);
    // 一小时保留的写入按 input 单价两倍:100k 里 40k 是一小时档,60k ×3.75 + 40k ×6。
    expect(
      costOf(
        {
          inputTokens: 100_000,
          outputTokens: 0,
          cacheWriteTokens: 100_000,
          cacheWrite1hTokens: 40_000,
        },
        price,
      ),
    ).toBeCloseTo(0.225 + 0.24, 6);
  });

  it("usageTotals:逐次摘要事实独立计费,操作合计不双计;缺失与取消有终态", async () => {
    const request = (model = "m"): AgentEvent => ({
      type: "request",
      at: "",
      model,
      messages: 2,
      tools: [],
      estimatedTokens: 100,
      reason: "compaction",
    });
    const first = { inputTokens: 100, outputTokens: 10 };
    const second = { inputTokens: 50, outputTokens: 5 };
    const log = new EventLog();
    log.append({ type: "session/start", at: "", model: "m", system: "" });
    for (const [model, usage] of [
      ["m", first],
      ["other", second],
    ] as const) {
      await recordingProvider(log, {
        model,
        async complete() {
          return { text: "s", toolCalls: [], stopReason: "end", usage };
        },
      }).complete({ messages: [] }, []);
    }
    log.append({
      type: "compaction",
      at: "",
      summary: "s",
      usage: { inputTokens: 150, outputTokens: 15 },
    });
    const events = [...log.events];
    const priceFor = (model: string) => (model === "m" ? price : { input: 1, output: 2 });
    const t = usageTotals(events, priceFor);
    expect(t).toMatchObject({
      requests: 2,
      inputTokens: 150,
      outputTokens: 15,
      costStatus: "estimated",
    });
    expect(t.cost).toBeCloseTo(costOf(first, price) + costOf(second, { input: 1, output: 2 }), 9);
    expect(usageTotals(events).costStatus).toBe("missing price");
    expect(usageTotals(events, (model) => (model === "m" ? price : undefined))).toMatchObject({
      costStatus: "missing price",
      knownCost: costOf(first, price),
    });
    const continued: AgentEvent[] = [
      ...events,
      { ...request(), reason: "turn" } as AgentEvent,
      {
        type: "assistant/message",
        at: "",
        text: "done",
        toolCalls: [],
        stopReason: "end",
        usage: { inputTokens: 20, outputTokens: 2 },
      },
    ];
    expect(usageTotals(continued, () => price)).toMatchObject({
      requests: 3,
      inputTokens: 170,
      outputTokens: 17,
      costStatus: "estimated",
    });
    expect(
      usageTotals(
        [
          ...continued,
          { type: "assistant/message", at: "", text: "unknown", toolCalls: [], stopReason: "end" },
        ],
        () => price,
      ).cost,
    ).toBeUndefined();

    // 同名provider在请求中途调价,原请求仍按开始时的估价结算;后续请求采用新价。
    const changingPrice = { ...price };
    const repriced = new UsageAccumulator(() => changingPrice);
    repriced.add(request());
    Object.assign(changingPrice, { input: price.input * 2, output: price.output * 2 });
    repriced.add({ type: "request/usage", at: "", request: 0, model: "m", usage: first });
    repriced.add(request());
    repriced.add({ type: "request/usage", at: "", request: 2, model: "m", usage: second });
    expect(repriced.totals().cost).toBeCloseTo(
      costOf(first, price) + costOf(second, changingPrice),
      9,
    );
    let listed = false;
    const unpriced = new UsageAccumulator(() => (listed ? price : undefined));
    unpriced.add(request());
    listed = true;
    unpriced.add({ type: "request/usage", at: "", request: 0, model: "m", usage: first });
    expect(unpriced.totals()).toMatchObject({ costStatus: "missing price" });
    expect(unpriced.totals().cost).toBeUndefined();

    // 第一份返回已计入,后续失败、取消、拒绝收益都不能抹掉它或永久挂起。
    for (const ending of [
      { type: "request/error", at: "", error: "failed" },
      { type: "session/interrupt", at: "" },
      { type: "session/exit", at: "", phase: "stopping" },
      { type: "decision", at: "", slot: "compaction", reason: "no-gain", images: false },
    ] satisfies AgentEvent[]) {
      const acc = new UsageAccumulator(() => price);
      for (const e of [...events.slice(0, 3), request(), ending]) acc.add(e);
      expect(acc.totals()).toMatchObject({
        requests: 1,
        inputTokens: 100,
        outputTokens: 10,
        costStatus: "missing usage",
        knownCost: costOf(first, price),
      });
      expect(acc.totals().cost).toBeUndefined();
      // 失败或被打断的请求没有返回事实:屏幕读数仍给已知小计,不让一次打断抹掉整段会话的花费。
      expect(costReading(acc.totals())).toBe(
        ending.type === "decision" ? undefined : costOf(first, price),
      );
      // 操作先结束,adapter随后仍能返回已知用量;结束不能抹掉请求身份。
      acc.add({ type: "request/usage", at: "", request: 3, model: "m", usage: second });
      expect(acc.totals()).toMatchObject({
        requests: 2,
        inputTokens: 150,
        outputTokens: 15,
        costStatus: "estimated",
        knownCost: costOf(first, price) + costOf(second, price),
      });
      expect(acc.totals().cost).toBeCloseTo(costOf(first, price) + costOf(second, price), 9);
    }
    // 被打断的请求返回了却不带用量:读数照给;正常返回却不带用量的,读数没有。
    for (const stopReason of ["aborted", "end"] as const) {
      const acc = new UsageAccumulator(() => price);
      for (const e of [
        ...events.slice(0, 3),
        { ...request(), reason: "turn" } as AgentEvent,
        { type: "request/usage", at: "", request: 3, model: "m" },
        { type: "assistant/message", at: "", request: 3, text: "", toolCalls: [], stopReason },
      ] satisfies AgentEvent[])
        acc.add(e);
      expect(costReading(acc.totals())).toBe(
        stopReason === "aborted" ? costOf(first, price) : undefined,
      );
    }
    // 脚本里的模型操作同理:等待被打断(没有用量事实)或失败(用量事实不带用量)后读数照给。
    for (const failed of [false, true]) {
      const acc = new UsageAccumulator(() => price);
      for (const e of [
        ...events.slice(0, 3),
        { type: "model/operation", at: "", operation: "classify", provider: "p", model: "m" },
        ...(failed
          ? [{ type: "request/usage", at: "", request: 3, model: "m" } as AgentEvent]
          : []),
        { type: "model/operation-end", at: "", request: 3, status: failed ? "error" : "unknown" },
      ] as AgentEvent[])
        acc.add(e);
      expect(acc.totals().costStatus).toBe("missing usage");
      expect(costReading(acc.totals())).toBe(costOf(first, price));
    }
    // 分类只有官方 Decisions 按它的价目表;本地聊天模型等别家分类器按该模型自己的价格,查不到就是没有价格。
    const classified = { inputTokens: 1_000_000, outputTokens: 1 };
    const classify = (provider: string, model: string) =>
      [
        ...events.slice(0, 3),
        { type: "model/operation", at: "", operation: "classify", provider, model },
        { type: "request/usage", at: "", request: 3, provider, model, usage: classified },
        { type: "model/operation-end", at: "", request: 3, status: "success" },
      ] as AgentEvent[];
    const local = { input: 0.05, output: 0.1 };
    const localPrice = (model: string) =>
      model === "llama.cpp/qwen3-8b" ? local : model === "m" ? price : undefined;
    expect(usageTotals(classify("llama.cpp", "qwen3-8b"), localPrice).cost).toBeCloseTo(
      costOf(first, price) + costOf(classified, local),
      9,
    );
    expect(
      usageTotals(classify("llama.cpp", "qwen3-8b"), (model) =>
        model === "m" ? price : undefined,
      ),
    ).toMatchObject({ costStatus: "missing price", knownCost: costOf(first, price) });
    // 超过 272k 输入的长上下文档:每百万 0.2 美元。
    expect(usageTotals(classify("openai", "gpt-6-luna"), localPrice).cost).toBeCloseTo(
      costOf(first, price) + 0.2,
      9,
    );
    const late: AgentEvent = {
      type: "request/usage",
      at: "",
      request: 3,
      model: "m",
      usage: second,
    };
    const afterFailure: AgentEvent[] = [
      ...events.slice(0, 3),
      request(),
      { type: "decision", at: "", slot: "compaction", reason: "failed", images: false },
      request("other"),
      late,
      { type: "compaction", at: "", summary: "new", usage: second },
      late,
    ];
    const mixedPrices = usageTotals(afterFailure, priceFor);
    expect(mixedPrices).toMatchObject({
      requests: 2,
      inputTokens: 200,
      outputTokens: 20,
      costStatus: "estimated",
    });
    expect(mixedPrices.cost).toBeCloseTo(
      costOf(first, price) + costOf(second, price) + costOf(second, { input: 1, output: 2 }),
      9,
    );
    // 普通回答可先于回执到达；不能先按回答计费，再把迟到回执加一遍。
    const ordinary = new EventLog();
    ordinary.append({ type: "session/start", at: "", model: "m", system: "" });
    const original = ordinary.append({ ...request(), reason: "turn" } as AgentEvent);
    ordinary.append({ type: "session/model", at: "", model: "other" });
    ordinary.append({
      type: "assistant/message",
      at: "",
      request: original,
      text: "done",
      toolCalls: [],
      stopReason: "end",
      usage: first,
    });
    expect(usageTotals(ordinary.events, priceFor)).toMatchObject({
      requests: 0,
      inputTokens: 0,
      costStatus: "missing usage",
    });
    const next = ordinary.append({ ...request("other"), reason: "turn" } as AgentEvent);
    const lateOrdinary: AgentEvent = {
      type: "request/usage",
      at: "",
      request: original,
      model: "other",
      usage: first,
    };
    ordinary.append(lateOrdinary);
    ordinary.append({
      type: "request/usage",
      at: "",
      request: next,
      model: "other",
      usage: second,
    });
    ordinary.append({
      type: "assistant/message",
      at: "",
      request: next,
      text: "next",
      toolCalls: [],
      stopReason: "end",
      usage: second,
    });
    ordinary.append(lateOrdinary);
    const ordinaryTotal = usageTotals(ordinary.events, priceFor);
    expect(ordinaryTotal).toMatchObject({
      requests: 2,
      inputTokens: 150,
      outputTokens: 15,
      costStatus: "estimated",
    });
    expect(ordinaryTotal.cost).toBeCloseTo(t.cost as number, 9);
    // 旧格式的回答自带用量、没有请求引用;压缩自带用量。增量累加仍与逐前缀扫描相同。
    ordinary.append({
      type: "assistant/message",
      at: "",
      text: "legacy",
      toolCalls: [],
      stopReason: "end",
      usage: first,
    });
    ordinary.append({ type: "compaction", at: "", summary: "s", usage: second });
    const incremental = new UsageAccumulator(priceFor);
    for (const [index, event] of ordinary.events.entries()) {
      incremental.add(event);
      expect(incremental.totals()).toEqual(
        usageTotals(ordinary.events.slice(0, index + 1), priceFor),
      );
    }
    // 本轮统计不能重编号引用，也不能把旧轮未知费用带进来。
    const history = new EventLog();
    history.append({ type: "session/start", at: "", model: "m", system: "" });
    history.append({
      type: "assistant/message",
      at: "",
      text: "old unknown",
      toolCalls: [],
      stopReason: "end",
    });
    const startIndex = history.events.length;
    const scopedRequest = history.append({ ...request(), reason: "turn" } as AgentEvent);
    const scopedReceipt: AgentEvent = {
      type: "request/usage",
      at: "",
      request: scopedRequest,
      model: "m",
      usage: first,
    };
    history.append(scopedReceipt);
    history.append({
      type: "assistant/message",
      at: "",
      request: scopedRequest,
      text: "new",
      toolCalls: [],
      stopReason: "end",
      usage: first,
    });
    history.append(scopedReceipt);
    expect(usageTotals(history.events, priceFor).costStatus).toBe("missing usage");
    const current = history.events.slice(startIndex);
    const scoped = usageTotals(current, priceFor, startIndex);
    expect(scoped).toMatchObject({
      requests: 1,
      inputTokens: 100,
      outputTokens: 10,
      costStatus: "estimated",
      cost: costOf(first, price),
    });
    const scopedIncremental = new UsageAccumulator(priceFor, startIndex);
    for (const [index, event] of current.entries()) {
      scopedIncremental.add(event);
      expect(scopedIncremental.totals()).toEqual(
        usageTotals(current.slice(0, index + 1), priceFor, startIndex),
      );
    }
    expect(
      usageTotals(
        [
          ...events.slice(0, 3),
          request(),
          { type: "request/usage", at: "", request: 3, model: "m" },
          events[5] as AgentEvent,
        ],
        () => price,
      ),
    ).toMatchObject({ requests: 1, inputTokens: 100, costStatus: "missing usage" });
    // 只有操作合计的策略仍可报告已知金额,不能编造每次请求的分布或数量。
    expect(
      usageTotals(
        [events[0] as AgentEvent, request(), request(), events[5] as AgentEvent],
        () => price,
      ),
    ).toMatchObject({ requests: 0, inputTokens: 150, outputTokens: 15, costStatus: "estimated" });
  });

  it("fmtCost 按量级取位", () => {
    expect(fmtCost(0.00123)).toBe("$0.0012");
    expect(fmtCost(0.5)).toBe("$0.500");
    expect(fmtCost(12.345)).toBe("$12.35");
  });
});

// 与 crashNotice 约定的写法:POSIX 单引号(单引号本身写成 '\\''),Windows 双引号。
const quotedForShell = (path: string) =>
  process.platform === "win32" ? `"${path}"` : `'${path.replaceAll("'", "'\\''")}'`;

describe("崩溃记录", () => {
  it("坏文件当作空;原因只留一行、去控制字符、遮 key、限长;留最近 5 条;只提示一次,7 天前的不提示", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-crash-log-"));
    try {
      const path = join(dir, "crashes.json");
      writeFileSync(path, "{not json");
      const error = new Error(
        `boom \x1b[31mred\x1b[0m key sk-abcdef1234567890 ${"x".repeat(300)}\nstack line`,
      );
      expect(recordCrash({ kind: "crash", error, sessionFile: "/s/a.jsonl" }, path)).toBe(true);
      const [first] = readCrashLog(path);
      expect(first?.reason).toMatch(/^boom red key \[redacted\] x+…$/);
      expect(first?.reason.length).toBe(200);
      for (const n of [1, 2, 3, 4, 5])
        recordCrash({ kind: "terminal_lost", error: `EIO ${n}` }, path);
      expect(readCrashLog(path).map((record) => record.reason)).toEqual([
        "EIO 1",
        "EIO 2",
        "EIO 3",
        "EIO 4",
        "EIO 5",
      ]);
      // 形状像凭据的都遮掉;恢复命令里的路径按 shell 加引号,里面的 $( ) 不会被展开。
      expect(
        crashReason(
          "Authorization: Bearer abcdefghij0123456789 via https://user:hunter2@relay.example/v1 token ghp_1234567890abcdefghij api_key=AIzaSyA1234567890",
        ),
      ).toBe(
        "Authorization: Bearer [redacted] via https://[redacted]@relay.example/v1 token [redacted] api_key=[redacted]",
      );
      const odd = join(dir, "a $(id) 'x'.jsonl");
      writeFileSync(odd, "");
      const crash = { ...(readCrashLog(path)[0] as CrashRecord), sessionFile: odd };
      expect(crashNotice(crash).endsWith(`clarook --resume ${quotedForShell(odd)}`)).toBe(true);
      expect(crashNotice(crash, odd)).not.toContain("--resume");
      // 会话在按名字找的目录里:命令只写文件名,单独一行。
      const plain = join(dir, "2026-01-01T00-00-00-000Z-abcd1234.jsonl");
      writeFileSync(plain, "");
      expect(crashNotice({ ...crash, sessionFile: plain }, undefined, dir)).toMatch(
        /\nclarook --resume 2026-01-01T00-00-00-000Z-abcd1234$/,
      );
      expect(takeUnnotifiedCrash(path)?.reason).toBe("EIO 5");
      expect(takeUnnotifiedCrash(path)).toBeUndefined();
      recordCrash({ kind: "crash", error: "old" }, path);
      expect(takeUnnotifiedCrash(path, Date.now() + 8 * 24 * 60 * 60 * 1000)).toBeUndefined();
      // 时间在未来的记录不提示。
      expect(takeUnnotifiedCrash(path, Date.now() - 60_000)).toBeUndefined();
      expect(takeUnnotifiedCrash(path)?.reason).toBe("old");
      // 特别大的文件不读,也不挡下一次写入。
      writeFileSync(path, `[${" ".repeat(2 * 1024 * 1024)}]`);
      expect(readCrashLog(path)).toEqual([]);
      recordCrash({ kind: "crash", error: "after" }, path);
      expect(readCrashLog(path)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
