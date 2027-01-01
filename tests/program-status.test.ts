// 报给终端的状态与恢复命令:编码对照协议原文的例子,界面一侧对着会答查询的虚拟终端看收到的序列。
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type ProgramState,
  ProgramStatus,
  resumeReport,
  statusReport,
} from "../cli/program-status.js";
import { InputSplitter, ProcessTerminal } from "../cli/ui/terminal.js";
import { EventLog } from "../src/log.js";
import { sleep, tick } from "./helpers/async.js";
import { bootB, echoB, scriptedB } from "./helpers/tui-app.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

const TOKEN = "dummy-token-replace-me";
const ANSWER = "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question\x1b\\";

/** 收到的某个协议的全部序列,只留正文。 */
const bodies = (raw: readonly string[], code: number): string[] =>
  raw
    .join("")
    .split(`\x1b]${code};`)
    .slice(1)
    .map((part) => part.slice(0, part.indexOf("\x1b\\")));
const decode = (value = "") => Buffer.from(value, "base64").toString("utf8");
const pairsOf = (body: string) =>
  new Map(body.split(":").map((pair) => pair.split(/=(.*)/s).slice(0, 2) as [string, string]));

/** 收到的状态,一条一行;blocked 带 kind,有文字的接在后面。 */
const states = (raw: readonly string[]): string[] =>
  bodies(raw, 7501)
    .filter((body) => body !== "?")
    .map((body) => {
      const pairs = pairsOf(body);
      return [pairs.get("state"), pairs.get("kind"), decode(pairs.get("msg"))]
        .filter(Boolean)
        .join(" ");
    });

/** 收到的恢复报告:命令与目录;撤回写 clear。 */
const resumes = (raw: readonly string[]): string[][] =>
  bodies(raw, 7577).map((body) => {
    const pairs = pairsOf(body);
    const argv = pairs.get("argv");
    return argv
      ? [...argv.split(",").map((part) => decode(part)), decode(pairs.get("cwd"))]
      : ["clear"];
  });

describe("编码", () => {
  it("恢复报告与协议原文的例子逐字相同;放不进协议的命令不报", () => {
    const sender = { token: TOKEN, pid: 74877, seconds: 1795543200 };
    expect(resumeReport({ argv: ["lazygit"], cwd: "/home/user/src/project" }, sender)).toBe(
      "\x1b]7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1\x1b\\",
    );
    expect(resumeReport(undefined, sender)).toBe(
      "\x1b]7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93\x1b\\",
    );
    expect(resumeReport({ argv: ["clarook", "a\nb"], cwd: "/w" }, sender)).toBeUndefined();
    expect(
      resumeReport({ argv: ["clarook", "x".repeat(2000)], cwd: "/w" }, sender),
    ).toBeUndefined();
  });

  it("文字里的终端序列与控制字符不出去,长度不超过协议上限且不切开字符", () => {
    const message = (text: string) =>
      states([statusReport({ state: "working", message: text } as ProgramState)])[0];
    expect(message("a\x1b[31mb\u0007\n\u009bc\u202ed")).toBe("working ab c d");
    const long = message("路".repeat(1000)) as string;
    expect(long).toBe(`working ${"路".repeat(682)}`);
  });
});

describe("报告", () => {
  let root: string | undefined;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = undefined;
  });
  const start = (
    env: NodeJS.ProcessEnv,
    over: Parameters<typeof bootB>[1] = {},
    log?: EventLog,
  ) => {
    const term = new VirtualTerminal(100, 30);
    term.program = new ProgramStatus((data) => term.write(data), env);
    const { app } = bootB(over.provider ?? scriptedB([]), { ...over, terminal: term }, log);
    return { term, app, program: term.program };
  };

  it("一轮依次报 working 与 done,失败报 error,打断报 idle,表单报 blocked;文字不含提问与回答", async () => {
    let release: (() => void) | undefined;
    const provider = scriptedB([{ text: "ANSWER-TEXT", toolCalls: [], stopReason: "end" }]);
    const { complete } = provider;
    let mode: "answer" | "fail" | "wait" = "answer";
    provider.complete = async (...args) => {
      if (mode === "fail") throw new Error("upstream refused\nPROMPT-ECHO");
      const signal = args[2]?.signal;
      // 真模型不会在同一拍里答完。
      await tick();
      if (mode === "wait")
        await new Promise<void>((done, fail) => {
          release = done;
          signal?.addEventListener("abort", () => fail(new Error("aborted")), { once: true });
        });
      return complete(...args);
    };
    const { term, app, program } = start({}, { provider, tools: [echoB] });
    const last = () => states(term.raw).at(-1);
    try {
      expect(bodies(term.raw, 7501)).toEqual(["?"]);
      await app.command("/session name Checkout");
      await sleep(20);
      // 终端没有答:一条报告也没有。答得晚也算数,从当时的状态报起;应答不进输入框。
      expect(states(term.raw)).toEqual([]);
      term.feed(ANSWER);
      expect(states(term.raw)).toEqual(["idle Checkout"]);
      expect(app.draft()).toBe("");

      await app.submit("QUESTION-TEXT");
      await vi.waitFor(() => expect(last()).toBe("done Checkout"));
      expect(states(term.raw)).toEqual(["idle Checkout", "working Checkout", "done Checkout"]);

      mode = "fail";
      await app.submit("QUESTION-TEXT");
      await vi.waitFor(() => expect(last()).toBe("error upstream refused"));

      mode = "wait";
      const waiting = app.submit("QUESTION-TEXT");
      await vi.waitFor(() => expect(release).toBeDefined());
      // 检视器开着时表单还没弹出,也是在等人。
      app.inspector.open();
      const answer = app.askUser(
        { server: "web", tool: "pick", form: { message: "FORM-BODY", fields: [] } } as never,
        new AbortController().signal,
      );
      await vi.waitFor(() => expect(last()).toBe("blocked question web asks for input"));
      app.inspector.close();
      await vi.waitFor(() => expect(app.dialogLines().join("\n")).toContain("FORM-BODY"));
      app.dialogInput("\x1b");
      await answer;
      await vi.waitFor(() => expect(last()).toBe("working Checkout"));
      term.feed("\x1b");
      await waiting;
      await vi.waitFor(() => expect(last()).toBe("idle Checkout"));

      // 信任页一类宿主的提问写明在等什么。
      const chosen = app.choose("Load project extensions?", [{ label: "Trust" }], "permission");
      await vi.waitFor(() => expect(last()).toBe("blocked permission Load project extensions?"));
      app.dialogInput("\r");
      expect(await chosen).toBe("Trust");
      await vi.waitFor(() => expect(last()).toBe("idle Checkout"));
      expect(states(term.raw).join("\n")).not.toMatch(/QUESTION-TEXT|ANSWER-TEXT|FORM-BODY|ECHO/);

      // 同一个状态不重发;终端交出去再拿回来要重发。
      const count = states(term.raw).length;
      program.report({ state: "idle", message: "Checkout" });
      expect(states(term.raw)).toHaveLength(count);
      program.away();
      program.report({ state: "idle", message: "Checkout" });
      expect(states(term.raw).slice(count)).toEqual(["clear", "idle Checkout"]);
      program.leave({ error: "uncaught exception" });
      program.report({ state: "working" });
      expect(last()).toBe("error uncaught exception");
    } finally {
      app.stop();
    }
  });

  it("恢复命令随会话走:存了盘才报,换会话更新,主动退出撤回,终端没了不撤;token 从环境里取走", async () => {
    root = mkdtempSync(join(tmpdir(), "clarook-status-"));
    const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: TOKEN };
    const memory = start(env);
    expect(env).toEqual({});
    await sleep(20);
    expect(resumes(memory.term.raw)).toEqual([]);
    memory.app.stop();

    const file = join(root, "a b.jsonl");
    const log = new EventLog(file);
    const { term, app, program } = start({ OSC7577_TOKEN: TOKEN }, { cwd: root }, log);
    try {
      await vi.waitFor(() =>
        expect(resumes(term.raw)).toEqual([["clarook", "--resume", file, resolve(root as string)]]),
      );
      expect(existsSync(file)).toBe(true);
      // 没有答状态查询:恢复协议以 token 为准,状态一条也不报。
      expect(states(term.raw)).toEqual([]);
      const other = { argv: ["clarook", "--resume", join(root, "c.jsonl")], cwd: root };
      program.resumable(other);
      program.resumable(other);
      expect(resumes(term.raw)).toHaveLength(2);
      program.away();
      program.leave();
      expect(resumes(term.raw).slice(2)).toEqual([["clear"]]);
      expect(term.raw.join("")).not.toContain(TOKEN);

      const lost: string[] = [];
      const hangup = new ProgramStatus((data) => lost.push(data), { OSC7577_TOKEN: TOKEN });
      hangup.resumable(other);
      hangup.leave({ terminalEnding: true });
      expect(resumes(lost)).toHaveLength(1);
    } finally {
      app.stop();
      log.recording?.dispose();
    }
  });

  it("tmux 与 screen 里不问也不报,token 照样取走", () => {
    for (const multiplexer of [
      { TMUX: "/tmp/t,1,0" },
      { STY: "1.pts" },
      { TERM: "tmux-256color" },
    ]) {
      const env: NodeJS.ProcessEnv = { ...multiplexer, OSC7577_TOKEN: TOKEN };
      const out: string[] = [];
      const program = new ProgramStatus((data) => out.push(data), env);
      expect(program.query()).toBe("");
      program.report({ state: "working" });
      program.resumable({ argv: ["clarook"], cwd: "/w" });
      program.leave();
      expect(out).toEqual([]);
      expect(env.OSC7577_TOKEN).toBeUndefined();
    }
  });

  it("应答拆成两截、隔得比按键久才到齐,也是一段序列,不当文字交出去", async () => {
    const seen: string[] = [];
    const splitter = new InputSplitter((sequence) => seen.push(sequence));
    splitter.push(ANSWER.slice(0, 20));
    await sleep(120);
    splitter.push(`${ANSWER.slice(20)}x`);
    expect(seen).toEqual([ANSWER, "x"]);
  });

  it("应答到了一半界面换掉(--resume 从只读视图换到可写视图),后一半接上,不进新界面的输入", () => {
    const out: string[] = [];
    const program = new ProgramStatus((data) => out.push(data), {});
    const written = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const seen: string[] = [];
    try {
      const views = [new ProcessTerminal(program), new ProcessTerminal(program)] as const;
      // 标题里有外来文字(会话文件里的模型名):控制字符不能提前结束这条序列。
      views[0].setTitle("m\x07\x1b]52;c;QQ==\x07\u009d2;x\u009c");
      expect(written).toHaveBeenCalledWith("\x1b]0;m]52;c;QQ==2;x\x07");
      views[0].start(
        (data) => seen.push(data),
        () => {},
      );
      process.stdin.emit("data", ANSWER.slice(0, 20));
      views[0].stop();
      views[1].start(
        (data) => seen.push(data),
        () => {},
      );
      process.stdin.emit("data", `${ANSWER.slice(20)}x`);
      views[1].stop();
    } finally {
      written.mockRestore();
    }
    expect(seen).toEqual(["x"]);
    program.report({ state: "idle" });
    expect(states(out)).toEqual(["idle"]);
  });
});
