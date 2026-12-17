import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { importExtensionModules, loadExtensions } from "../cli/extensions.js";
import { Agent, type AgentOptions } from "../src/agent.js";
import type { CompactionPayload } from "../src/compaction.js";
import { loadPhoton } from "../src/image-process.js";
import { imageDimensions } from "../src/images.js";
import { EventLog } from "../src/log.js";
import type { Provider } from "../src/provider.js";
import { beforeOperation, type InputResult, SessionWork } from "../src/session-work.js";
import { deferred, immediate as tick } from "./helpers/async.js";
import { testDirectory } from "./helpers/setup.js";

function fixture(provider?: Provider, compaction?: AgentOptions["compaction"]) {
  const log = new EventLog();
  log.append({ type: "session/start", at: "", system: "sys", model: "fake" });
  const complete = vi.fn(async () => ({ text: "done", toolCalls: [], stopReason: "end" as const }));
  const agent = new Agent({
    onContinuationError: (error) => {
      throw error;
    },
    log,
    tools: [],
    slots: {},
    ...(compaction && { compaction }),
    provider: provider ?? { model: "fake", complete },
  });
  return { log, agent, complete };
}
const options = { source: "interactive" as const, prepare: (text: string) => text };
const users = (log: EventLog) =>
  log.events.filter((event) => event.type === "user/message").map((event) => event.text);

describe("SessionWork", () => {
  it("RPC 空闲时的插话等下一轮投递，输入写入失败不产生启动回执", async () => {
    const { agent, log, complete } = fixture();
    const work = new SessionWork({ agent });
    const rpc = { source: "rpc", prepare: (text: string) => text } as const;
    await expect(
      work.submit("Next", { ...rpc, queueOnly: true, deliverAs: "followUp" }),
    ).resolves.toMatchObject({ status: "accepted", queued: true, paused: false });
    expect(complete).not.toHaveBeenCalled();
    const append = vi.spyOn(log, "append").mockImplementationOnce(() => {
      throw new Error("Journal unavailable");
    });
    const accepted = vi.fn();
    await expect(work.submit("Not saved", { ...rpc, accepted })).rejects.toThrow(
      "Journal unavailable",
    );
    expect(accepted).not.toHaveBeenCalled();
    append.mockRestore();
    expect(complete).not.toHaveBeenCalled();
    const next = await work.submit("Another", { ...rpc, queueOnly: true });
    expect(next).toMatchObject({ status: "accepted", queued: true });
    const started = await work.submit("Start", rpc);
    if (started.status !== "accepted" || started.queued) throw new Error("Expected a turn");
    await started.completion;
    await agent.waitForIdle();
    expect(users(log)).toContain("Another");
  });
  it("扩展自供压缩沿原手动入口只检查一次,坏候选按错误策略处理且后通知不回滚", async () => {
    const strategy = vi.fn(async () => null);
    const { agent, log, complete } = fixture(undefined, {
      strategy,
      window: 1000,
      trigger: "manual",
      acceptance: "complete",
    });
    log.append({ type: "user/message", at: "", text: "Detailed investigation ".repeat(100) });
    const events = log.events;
    const first: CompactionPayload = { summary: "first", coversUpTo: events.length };
    const last: CompactionPayload = { summary: "confirmed findings", coversUpTo: events.length };
    const report = vi.fn();
    const handlers = [
      {
        source: "first",
        handler: vi.fn(() => ({ action: "replace" as const, compaction: first })),
      },
      {
        source: "invalid",
        handler: vi.fn(() => ({
          action: "replace" as const,
          compaction: { summary: "bad", coversUpTo: 999 },
        })),
      },
      { source: "last", handler: vi.fn(() => ({ action: "replace" as const, compaction: last })) },
      { source: "pass", handler: vi.fn(() => undefined) },
    ];
    const work = new SessionWork({
      agent,
      beforeOperationHandlers: handlers,
      report,
      onOperation() {
        throw new Error("notification failed");
      },
    });
    const event = {
      action: "compact" as const,
      current: { file: "s", cwd: "/work" },
      target: { instructions: "keep findings" },
      preparation: {
        events,
        window: 1000,
        targetTokens: 100,
        reason: "manual" as const,
        boundary: "manual" as const,
        willRetry: false,
      },
    };
    const checked = await work.runOperation(event, {
      validate() {},
      accept(_event, replacement) {
        if (replacement?.kind !== "compaction") throw new Error("Missing replacement");
        return agent.compact("keep findings", {
          events,
          result: {
            action: "replace",
            compaction: replacement.value,
            source: replacement.source,
          },
        });
      },
    });
    if (checked.status !== "accepted") throw new Error("Compaction was not accepted");
    await checked.value;
    await tick();
    expect(handlers.map((loaded) => loaded.handler.mock.calls.length)).toEqual([1, 1, 1, 1]);
    expect(strategy).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(log.events.find((entry) => entry.type === "compaction")).toMatchObject({
      summary: "confirmed findings",
      extensionSource: "last",
    });
    expect(
      log.events.some((entry) => entry.type === "request" || entry.type === "request/usage"),
    ).toBe(false);
    expect(report.mock.calls.flat().join("\n")).toContain("outside its input history");
    expect(report.mock.calls.flat().join("\n")).toContain("notification failed");
    await expect(
      beforeOperation(handlers, event, {
        signal: new AbortController().signal,
        policy: "stop",
      }),
    ).rejects.toThrow("outside its input history");
    // 摘要指令只属于 summarize;其他操作返回它按处理器错误对待。后给出的结果覆盖先给出的。
    const direct = [
      {
        source: "focus",
        handler: () => ({ action: "direct" as const, instructions: "Keep names" }),
      },
      { source: "name", handler: () => ({ action: "direct" as const, label: "checkpoint" }) },
    ];
    const check = { signal: new AbortController().signal, policy: "stop" as const };
    await expect(beforeOperation(direct, event, check)).rejects.toThrow(
      "Summary directions are not available for compact",
    );
    await expect(
      beforeOperation(direct, { action: "summarize", current: {}, target: { position: 0 } }, check),
    ).resolves.toEqual({
      replacement: { kind: "direction", value: { label: "checkpoint" }, source: "name" },
    });
  });
  it("真实扩展按装载顺序变换和短路,错误策略按准备开始快照且取消不进入continue", async () => {
    const cwd = testDirectory("input-chain-");
    const a = join(cwd, "a.mjs");
    const b = join(cwd, "b.mjs");
    writeFileSync(
      a,
      `export default () => ({ onBeforeOperation: async () => ({action:"veto"}), onInput: async ({text}) => text === "ping" ? {action:"handled"} : {action:"transform",text:text+":one"}, slots:{execution:"sequential"} });`,
    );
    writeFileSync(
      b,
      `export default () => ({ onBeforeOperation: async () => ({action:"veto"}), onInput: async ({text}) => ({action:"transform",text:text+":two"}), slots:{execution:"parallel"} });`,
    );
    const { log, agent, complete } = fixture();
    const loaded = await loadExtensions(await importExtensionModules([a, b], cwd), { cwd, log });
    try {
      expect(loaded.slots?.execution).toBe("parallel");
      const input = new SessionWork({
        agent,
        inputHandlers: loaded.inputHandlers,
        beforeOperationHandlers: loaded.beforeOperationHandlers,
      });
      const accepted = await input.submit("raw", options);
      expect(accepted.status).toBe("accepted");
      if (accepted.status === "accepted" && !accepted.queued) await accepted.completion;
      expect(users(log)).toEqual(["raw:one:two"]);
      const operation = await input.runOperation(
        { action: "select", current: { file: "s", cwd }, target: { position: 0 } },
        {
          validate() {},
          accept() {
            throw new Error("Veto was ignored");
          },
        },
      );
      expect(operation).toEqual({ status: "vetoed", source: a });
      const before = JSON.stringify(log.events);
      expect(await input.submit("ping", options)).toEqual({ status: "handled" });
      expect(JSON.stringify(log.events)).toBe(before);
      expect(complete).toHaveBeenCalledTimes(1);

      const report = vi.fn();
      const gate = deferred<InputResult>();
      const failing = new SessionWork({
        agent,
        report,
        inputHandlers: [
          { source: "prefix", handler: () => gate.promise },
          {
            source: "bad",
            handler: () => {
              throw new Error("broken");
            },
          },
          {
            source: "suffix",
            handler: ({ text }) => ({ action: "transform", text: `${text}:last` }),
          },
        ],
      });
      const stopped = failing.submit("stop", options);
      const stoppedCheck = expect(stopped).rejects.toThrow("bad failed: broken");
      failing.inputErrorPolicy = "continue";
      gate.resolve({ action: "transform", text: "before-error" });
      await stoppedCheck;
      expect(users(log)).toEqual(["raw:one:two"]);
      expect(report).not.toHaveBeenCalled();
      const continued = await failing.submit("continue", options);
      if (continued.status === "accepted" && !continued.queued) await continued.completion;
      expect(users(log)).toEqual(["raw:one:two", "before-error:last"]);
      expect(report).toHaveBeenCalledTimes(1);

      const late = deferred<InputResult>();
      let active = true;
      const cancelling = new SessionWork({
        agent,
        active: () => active,
        inputErrorPolicy: "continue",
        report,
        inputHandlers: [
          { source: "late", handler: () => late.promise },
          {
            source: "must-not-run",
            handler: () => {
              throw new Error("later");
            },
          },
        ],
      });
      const cancelled = cancelling.submit("cancel", options);
      await expect(cancelling.submit("second", options)).rejects.toThrow("already preparing");
      cancelling.cancelPreparation();
      expect(await cancelled).toEqual({ status: "cancelled" });
      late.reject(new Error("late failure"));
      await tick();
      expect(report).toHaveBeenCalledTimes(1);
      expect(users(log)).toHaveLength(2);
      active = false;
      await expect(cancelling.submit("inactive", options)).rejects.toThrow("inactive");
      expect(users(log)).toHaveLength(2);

      // 变换可整体替换图片:后续处理器与最终消息只看到新图片;文件头与声明不符按处理器错误对待。
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
      const seen: number[] = [];
      const swap = (mimeType: "image/png" | "image/jpeg") =>
        new SessionWork({
          agent,
          inputHandlers: [
            {
              source: "swap",
              handler: ({ text }) => ({
                action: "transform",
                text,
                images: [{ mimeType, data: png }],
              }),
            },
            {
              source: "see",
              handler: ({ images }) => {
                seen.push(images.length);
                return undefined;
              },
            },
          ],
        });
      const swapped = await swap("image/png").submit("with image", options);
      if (swapped.status === "accepted" && !swapped.queued) await swapped.completion;
      expect(seen).toEqual([1]);
      expect(log.events.filter((event) => event.type === "user/message").at(-1)).toMatchObject({
        text: "with image",
        images: [{ mimeType: "image/png", data: png }],
      });
      await expect(swap("image/jpeg").submit("mislabelled", options)).rejects.toThrow(
        "Invalid image MIME or signature",
      );
      expect(users(log)).toHaveLength(3);

      // 用户消息的图片(终端、RPC、输入变换)在这里过同一道上限:超限的缩小,说明句接在正文后;
      // 文件头声明 2 亿像素的图不解码,去掉并在正文里写明原因。
      const photon = await loadPhoton();
      const strip = new photon.PhotonImage(new Uint8Array(2400 * 10 * 4).fill(200), 2400, 10);
      const wide = Buffer.from(strip.get_bytes()).toString("base64");
      strip.free();
      const bomb = Buffer.alloc(64);
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bomb);
      bomb.writeUInt32BE(20000, 16);
      bomb.writeUInt32BE(20000, 20);
      const fitted = await new SessionWork({
        agent,
        inputHandlers: [
          {
            source: "big",
            handler: ({ text }) => ({
              action: "transform",
              text,
              images: [
                { mimeType: "image/png", data: wide },
                { mimeType: "image/png", data: bomb.toString("base64") },
              ],
            }),
          },
        ],
      }).submit("big image", options);
      if (fitted.status === "accepted" && !fitted.queued) await fitted.completion;
      const last = log.events.filter((event) => event.type === "user/message").at(-1);
      expect(last?.text).toMatch(
        /^big image\n\nResized from 2400x10 to 2000x8 and sent as image\/(png|jpeg) .*\nImage not attached: it is 20000×20000 pixels and images over 50 megapixels are not decoded/,
      );
      expect(last?.images?.map((image) => imageDimensions(image.data, image.mimeType))).toEqual([
        { widthPx: 2000, heightPx: 8 },
      ]);
    } finally {
      await loaded.dispose();
    }
  });

  it("准备绑定原活动身份和起始阶段,自然完成正常发送而收尾和已停止的新Send沿原暂停队列", async () => {
    for (const startPhase of ["working", "finalizing"] as const) {
      const model = deferred<void>();
      const save = deferred<void>();
      let calls = 0;
      const { log, agent } = fixture({
        model: "fake",
        async complete() {
          if (++calls === 1) await model.promise;
          return { text: "done", toolCalls: [], stopReason: "end" };
        },
      });
      const checkpoint = log.checkpoint.bind(log);
      let final = false;
      log.checkpoint = async () => {
        if (final && agent.activityReceipt?.phase === "finalizing") await save.promise;
        else await checkpoint();
      };
      const run = agent.prompt("original");
      await tick();
      const working = agent.activityReceipt;
      expect(working?.purpose).toBe("turn");
      expect(agent.activityReceipt?.completion).toBe(working?.completion);
      if (startPhase === "finalizing") {
        final = true;
        model.resolve();
        await vi.waitFor(() => expect(agent.activityReceipt?.phase).toBe("finalizing"));
      }
      const prepared = deferred<InputResult>();
      const input = new SessionWork({
        agent,
        inputHandlers: [{ source: "wait", handler: () => prepared.promise }],
      });
      const admission = input.submit("late", options);
      if (startPhase === "working") model.resolve();
      save.resolve();
      await run;
      expect(agent.running).toBe(false);
      expect(working?.phase).toBe("working");
      prepared.resolve({ action: "continue" });
      const result = await admission;
      expect(result.status).toBe("accepted");
      if (result.status === "accepted" && !result.queued) await result.completion;
      expect(users(log)).toEqual(startPhase === "working" ? ["original", "late"] : ["original"]);
      expect(agent.pending).toEqual(
        startPhase === "working" ? [] : [expect.objectContaining({ text: "late", paused: true })],
      );
      expect(calls).toBe(startPhase === "working" ? 2 : 1);
    }

    for (const purpose of ["branch-summary", "compact"] as const) {
      const work = deferred<void>();
      let calls = 0;
      const { log, agent } = fixture(
        {
          model: "fake",
          async complete() {
            calls++;
            if (purpose === "branch-summary" && calls === 1) await work.promise;
            return { text: "SUMMARY", toolCalls: [], stopReason: "end" };
          },
        },
        {
          strategy: async () => {
            await work.promise;
            return null;
          },
          trigger: "manual",
          window: 100000,
          reserveTokens: 1000,
        },
      );
      const common = log.append({ type: "user/message", at: "", text: "COMMON" });
      const target = log.append({
        type: "assistant/message",
        at: "",
        text: "TARGET",
        toolCalls: [],
        stopReason: "end",
      });
      log.append({ type: "context/select", at: "", target: common });
      log.append({ type: "user/message", at: "", text: "SOURCE" });
      const run = purpose === "compact" ? agent.compact() : agent.summarizeHistory(target);
      await tick();
      expect(agent.activityReceipt?.purpose).toBe(purpose);
      const ready = deferred<InputResult>();
      const input = new SessionWork({
        agent,
        inputHandlers: [{ source: "wait", handler: () => ready.promise }],
      });
      const submitted = input.submit("after preparation", options);
      work.resolve();
      await run;
      ready.resolve({ action: "continue" });
      const result = await submitted;
      if (result.status === "accepted" && !result.queued) await result.completion;
      expect(users(log).includes("after preparation")).toBe(purpose === "compact");
      expect(agent.pending).toMatchObject(
        purpose === "compact" ? [] : [{ text: "after preparation", paused: true }],
      );
    }

    for (const ending of ["abort", "error", "limit"] as const) {
      const model = deferred<void>();
      const { log, agent } = fixture({
        model: "fake",
        async complete() {
          await model.promise;
          if (ending === "error") throw new Error("model failure");
          return ending === "limit"
            ? { text: "", toolCalls: [{ id: "x", name: "missing", args: {} }], stopReason: "tool" }
            : { text: "done", toolCalls: [], stopReason: "end" };
        },
      });
      if (ending === "limit")
        agent.slots.termination = ({ steps }) => (steps >= 1 ? "limit" : null);
      const run = agent.prompt("original");
      const runSettled = run.catch(() => undefined);
      await tick();
      const ready = deferred<InputResult>();
      const input = new SessionWork({
        agent,
        inputHandlers: [{ source: "wait", handler: () => ready.promise }],
      });
      const old = input.submit("cancelled raw", options);
      if (ending === "abort") agent.interrupt();
      model.resolve();
      await runSettled;
      expect(await old).toEqual({ status: "cancelled" });
      ready.resolve({ action: "continue" });
      await tick();
      expect(users(log)).toEqual(["original"]);
      expect(agent.pending).toEqual([]);
    }

    const model = deferred<void>();
    const { log, agent } = fixture({
      model: "fake",
      async complete() {
        await model.promise;
        return { text: "", toolCalls: [], stopReason: "aborted" };
      },
    });
    const run = agent.prompt("original");
    await tick();
    agent.interrupt();
    const prepared = deferred<InputResult>();
    const input = new SessionWork({
      agent,
      inputHandlers: [{ source: "wait", handler: () => prepared.promise }],
    });
    const freshSend = input.submit("new after stop", options);
    model.resolve();
    await run;
    prepared.resolve({ action: "continue" });
    expect((await freshSend).status).toBe("accepted");
    expect(users(log)).toEqual(["original"]);
    expect(agent.pending).toMatchObject([{ text: "new after stop", paused: true }]);
  });
  it("操作链独立策略按起始快照,同一冻结目标交接Promise后释放唯一预约,取消与非法返回不放行", async () => {
    const { agent, log, complete } = fixture();
    const gate = deferred<void>();
    const trace: string[] = [];
    const report = vi.fn();
    const accept = vi.fn();
    let veto = true;
    const work = new SessionWork({
      agent,
      report,
      beforeOperationHandlers: [
        {
          source: "first",
          async handler() {
            trace.push("first");
            await gate.promise;
            return { action: "continue" };
          },
        },
        {
          source: "broken",
          handler() {
            trace.push("broken");
            throw new Error("optional check failed");
          },
        },
        {
          source: "last",
          handler() {
            trace.push("last");
            return { action: veto ? "veto" : "continue" };
          },
        },
      ],
    });
    const event = {
      action: "select" as const,
      current: { file: "s", cwd: "/before" },
      target: { position: 2 },
    };
    const checked = work.runOperation(event, { validate() {}, accept });
    await tick();
    work.lifecycleErrorPolicy = "stop";
    await expect(work.submit("second", options)).rejects.toThrow("already preparing");
    await expect(work.runOperation(event, { validate() {}, accept })).rejects.toThrow(
      "already preparing",
    );
    event.target.position = 99;
    gate.resolve();
    expect(await checked).toEqual({ status: "vetoed", source: "last" });
    expect(trace).toEqual(["first", "broken", "last"]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
    trace.length = 0;
    await expect(work.runOperation(event, { validate() {}, accept })).rejects.toThrow(
      "optional check failed",
    );
    expect(trace).toEqual(["first", "broken"]);

    work.lifecycleErrorPolicy = "continue";
    veto = false;
    const completion = deferred<void>();
    let first = true;
    const selected = work.runOperation(event, {
      validate(snapshot) {
        if (first) {
          first = false;
          try {
            (snapshot.target as { position: number }).position = 7;
          } catch {}
        }
        expect(snapshot.target.position).toBe(99);
      },
      accept(snapshot) {
        expect(snapshot.target.position).toBe(99);
        return completion.promise;
      },
    });
    event.target.position = 123;
    const admitted = await selected;
    expect(admitted.status).toBe("accepted");
    if (admitted.status === "accepted") expect(admitted.value).toBe(completion.promise);
    expect(work.preparing).toBe(false);
    completion.resolve();

    const malformed = new SessionWork({
      agent,
      lifecycleErrorPolicy: "stop",
      beforeOperationHandlers: [{ source: "null", handler: () => null as never }],
    });
    await expect(malformed.runOperation(event, { validate() {}, accept })).rejects.toThrow(
      "must return continue, veto, replace or direct",
    );
    expect(accept).not.toHaveBeenCalled();
    const late = deferred<{ action: "continue" }>();
    let active = true;
    const cancel = new SessionWork({
      agent,
      active: () => active,
      beforeOperationHandlers: [{ source: "late", handler: () => late.promise }],
    });
    const pending = cancel.runOperation(event, { validate() {}, accept });
    await tick();
    cancel.interrupt();
    expect(await pending).toEqual({ status: "cancelled" });
    late.resolve({ action: "continue" });
    await tick();
    active = false;
    await expect(cancel.runOperation(event, { validate() {}, accept })).rejects.toThrow("inactive");
    expect(accept).not.toHaveBeenCalled();
    expect(users(log)).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
  });
});
