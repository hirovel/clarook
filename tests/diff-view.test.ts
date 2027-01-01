// /diff 选回合与行上批注:别处的改动不算进回合,拿不到的内容说明原因;批注引用的是选中的原行,只在内存里。
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  changesAfter,
  type FileChange,
  fileHistoryHook,
  hash,
  label,
  planRestore,
  restoreFiles,
} from "../cli/file-history.js";
import { BACKGROUND_NOTE } from "../cli/tools/bash.js";
import { createEditTool, createWriteTool, realPath } from "../cli/tools/fs.js";
import { createTuiApp } from "../cli/tui-app.js";
import { changedTurns, turnFiles } from "../cli/turn-changes.js";
import { visibleWidth } from "../cli/ui/index.js";
import type { AgentEvent } from "../src/events.js";
import { EventLog } from "../src/log.js";
import type { Provider } from "../src/provider.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

const provider: Provider = {
  model: "m",
  async complete() {
    return { text: "ok", toolCalls: [], stopReason: "end" };
  },
};

type Step =
  | { write: string; path?: string }
  | { edit: [string, string]; path?: string }
  /** shell 命令运行期间变的文件;content 为 null 是删掉。形状与 shell-changes.ts 记的相同。 */
  | { shell: string | null; path?: string }
  /** 没有改文件的命令。script:由代码模式的脚本调用;refused:没有执行;lost:没有结果。 */
  | {
      run: string;
      tool?: string;
      script?: true;
      output?: string;
      end?: "failed" | "unknown" | "refused" | "lost";
      path?: string;
    };

/** 会话文件与项目分开放;每个回合 20 秒,够长,会有结束行。 */
function scene() {
  const dir = testDirectory("diff-");
  const file = join(testDirectory("diff-session-"), "s.jsonl");
  const log = new EventLog(file);
  let clock = new Date(2026, 0, 2, 9, 0, 0).getTime();
  const add = (event: Record<string, unknown>) =>
    log.append({ at: new Date(clock).toISOString(), ...event } as unknown as AgentEvent);
  const put = (text: string | Buffer, path = "a.txt") => writeFileSync(join(dir, path), text);
  const read = (path = "a.txt") => readFileSync(join(dir, path), "utf8");
  const hook = { beforeWrite: fileHistoryHook(log) };
  const write = createWriteTool(dir, hook);
  const edit = createEditTool(dir, hook);
  const signal = new AbortController().signal;
  let calls = 0;
  const shell = async (path: string, content: string | null, callId: string) => {
    const full = join(dir, path);
    const before = readFileSync(full);
    if (content === null) rmSync(full);
    else writeFileSync(full, content);
    const key = join(realPath(dir), path);
    const change: FileChange = {
      by: "shell",
      tool: "bash",
      callId,
      path: key,
      cwd: realPath(dir),
      before: log.recording?.put(label(key), before) ?? null,
      beforeHash: hash(before),
      afterHash: hash(content === null ? null : Buffer.from(content)),
    };
    add({ type: "ext/event", source: "files", kind: "change", payload: change });
  };
  add({ type: "session/start", model: "m", system: "s" });
  /** 一个回合:发消息,依次做这几步,回答。返回开始那条消息的下标。 */
  const turn = async (text: string, ...steps: Step[]) => {
    clock += 60_000;
    const start = add({ type: "user/message", text });
    const request = () =>
      add({
        type: "request",
        model: "m",
        messages: 1,
        tools: [],
        estimatedTokens: 1,
        reason: "turn",
      });
    for (const step of steps) {
      const path = step.path ?? "a.txt";
      const id = `c${++calls}`;
      const [name, args] =
        "write" in step
          ? ["write", { path, content: step.write }]
          : "edit" in step
            ? ["edit", { path, edits: [{ oldText: step.edit[0], newText: step.edit[1] }] }]
            : "run" in step
              ? [step.tool ?? "bash", { command: step.run }]
              : ["bash", { command: "change" }];
      const call = { id, name, args };
      const ran = "run" in step ? step : undefined;
      const outer = { id: `s${calls}`, name: "codemode", args: {} };
      const message = add({
        type: "assistant/message",
        text: "",
        toolCalls: [ran?.script ? outer : call],
        stopReason: "tool",
        request: request(),
      });
      const callEvent = ran?.script
        ? add({ type: "tool/call", call, parent: { callEvent: message, callId: outer.id } })
        : message;
      add({ type: "tool/arguments", callEvent, callId: id, name, args });
      if (ran?.end === "lost") continue;
      let details: unknown;
      if ("shell" in step) await shell(path, step.shell, id);
      else if (!ran) {
        const tool = name === "write" ? write : edit;
        const done = await tool.execute(args as never, { signal, callId: id });
        details = (done as { details?: unknown }).details;
      }
      const result = {
        callEvent,
        callId: id,
        name,
        content: ran?.output ?? "ok",
        isError: ran?.end !== undefined,
        ...(ran?.end === "unknown" && { outcome: "unknown" }),
      };
      if (ran?.end === "refused") {
        add({ type: "tool/result", ...result });
        continue;
      }
      const executionEvent = add({
        type: "tool/executed",
        ...result,
        durationMs: 1,
        ...(details !== undefined && { details }),
      });
      add({ type: "tool/result", ...result, durationMs: 1, executionEvent });
    }
    const last = request();
    clock += 20_000;
    add({
      type: "assistant/message",
      text: "done",
      toolCalls: [],
      stopReason: "end",
      request: last,
    });
    return start;
  };
  const open = (columns = 100, rows = 60, using = log) => {
    const term = new VirtualTerminal(columns, rows);
    const app = createTuiApp({
      terminal: term,
      log: using,
      provider,
      tools: [],
      cwd: dir,
      compaction: { strategy: async () => null, window: 1e6, reserveTokens: 1000 },
      info: { model: "m", providerName: "p", sessionFile: "s" },
      onExit: () => {},
    });
    const page = () =>
      app
        .dialogLines()
        .map((line) => stripAnsi(line).trimEnd())
        .join("\n");
    const press = (...keys: string[]) => {
      for (const key of keys) app.dialogInput(key);
    };
    /** 光标走到写着 text 的那一行。 */
    const goto = (text: string) => {
      const at = () =>
        page()
          .split("\n")
          .find((line) => line.startsWith(" ›")) ?? "";
      press("\x1b[H");
      for (let i = 0; i < 200 && !at().includes(text); i++) press(DOWN);
      expect(at()).toContain(text);
    };
    return { app, term, page, press, goto };
  };
  /** 每个改过文件的回合:文件名那一行里的说明,与各段的增删行。 */
  const turns = () =>
    changedTurns(log).turns.map((span) =>
      turnFiles(log, span).map(({ around, parts }) => ({
        around,
        parts: parts.map((part) =>
          typeof part === "string"
            ? part
            : part.filter(({ kind }) => kind !== " ").map(({ kind, text }) => kind + text),
        ),
      })),
    );
  return { dir, file, log, put, read, turn, open, turns, add };
}

const DOWN = "\x1b[B";
const lines = (page: string, pattern: RegExp) => page.split("\n").filter((l) => pattern.test(l));

describe("/diff 选回合", () => {
  it("同一个文件由 edit、shell、两者一起改三个回合:各回合只有自己的改动,回合之间手改的不算;[ ] a 在回合间走", async () => {
    const s = scene();
    s.put("one\ntwo\nthree\n");
    await s.turn("first", { edit: ["one", "ONE"] });
    await s.turn("only talk");
    await s.turn("second", { shell: "ONE\ntwo\nthree\nfour\n" });
    await s.turn("third", { shell: "ONE\ntwo\nfour\n" }, { edit: ["four", "FOUR"] });
    // 两个回合之间用户自己改了一行。
    s.put("ONE\ntwo by hand\nFOUR\n");
    await s.turn("fourth", { edit: ["ONE", "1"] });
    const { app, page, press } = s.open();
    expect(s.turns()).toEqual([
      [{ around: [], parts: [["-one", "+ONE"]] }],
      [{ around: [], parts: [["+four"]] }],
      [{ around: ["edited elsewhere since"], parts: [["-three", "-four", "+FOUR"]] }],
      [{ around: ["edited elsewhere before"], parts: [["-ONE", "+1"]] }],
    ]);
    // 整个会话是会话前对现在,手改的在内。
    await app.command("/diff");
    expect(page()).toContain("All turns");
    expect(page()).toMatch(/^ a\.txt {2}\+3 −3 · changed while bash ran$/m);
    // 没改文件的那个回合跳过,序号仍按路线上的回合数。
    const heads: string[] = [];
    for (const key of ["[", "[", "[", "[", "[", "]", "a"]) {
      press(key);
      heads.push(page().split("\n")[1]?.split(" · [")[0]?.trim() ?? "");
    }
    expect(heads).toEqual([
      "Turn 5 of 5 · “fourth”",
      "Turn 4 of 5 · “third”",
      "Turn 3 of 5 · “second”",
      "Turn 1 of 5 · “first”",
      "Turn 1 of 5 · “first”",
      "Turn 3 of 5 · “second”",
      "All turns",
    ]);
    app.stop();
  });

  it("回合写下的内容后来被盖掉:write 与 edit 照记录找回,shell 的说明拿不到;回合中途别处改的分段并说明", async () => {
    const s = scene();
    s.put("one\ntwo\n");
    s.put("x\n", "b.txt");
    s.put("p\nq\n", "c.txt");
    s.put("m\r\nn\r\n", "crlf.txt");
    await s.turn(
      "all",
      { edit: ["two", "TWO\nmore"] },
      { write: "x\ny\n", path: "b.txt" },
      { shell: "p\nQ\n", path: "c.txt" },
      { edit: ["n", "N\no"], path: "crlf.txt" },
    );
    for (const path of ["a.txt", "b.txt", "c.txt", "crlf.txt"]) s.put("someone else\n", path);
    const since = ["edited elsewhere since"];
    const { app } = s.open();
    expect(s.turns()).toEqual([
      [
        { around: since, parts: [["-two", "+TWO", "+more"]] },
        { around: since, parts: [["+y"]] },
        {
          around: since,
          parts: [
            "Content not shown: the file has changed since, and what this turn wrote was not saved.",
          ],
        },
        { around: since, parts: [["-n\r", "+N\r", "+o\r"]] },
      ],
    ]);
    app.stop();

    const t = scene();
    t.put("one\n");
    const start = await t.turn("a", { edit: ["one", "ONE"] });
    // 同一回合的两次改动之间,文件被别处改过。
    t.put("ONE\nhand\n");
    await t.turn("b", { edit: ["ONE", "1"] });
    expect(turnFiles(t.log, { from: start, to: t.log.events.length })[0]?.parts).toMatchObject([
      [{ kind: "-" }, { kind: "+", text: "ONE" }],
      "Something else changed this file here. That change is not included.",
      [{ kind: "-", text: "ONE" }, { kind: "+", text: "1" }, { kind: " " }],
    ]);
  });

  it("恢复过的、切走的路线、没存下改前内容与二进制文件:恢复不算回合的改动,别的路线不列,其余给原因", async () => {
    const s = scene();
    s.put("one\n");
    s.put(Buffer.from([0, 1, 2]), "bin");
    const first = await s.turn("first", { edit: ["one", "ONE"] });
    const left = await s.turn("left", { edit: ["ONE", "LEFT"] });
    const positions = changesAfter(s.log.events, left);
    const plan = planRestore(s.log.events, positions, realPath(s.dir));
    await restoreFiles(s.log, plan.files, new Set(plan.files.map(({ path }) => path)), {
      cwd: realPath(s.dir),
      point: "left",
    });
    expect(s.read()).toBe("ONE\n");
    const before = s.open();
    expect(s.turns()).toEqual([
      [{ around: ["restored since"], parts: [["-one", "+ONE"]] }],
      [{ around: ["restored since"], parts: [["-ONE", "+LEFT"]] }],
    ]);
    before.app.stop();

    // 回到第一回合之后另走一条路线:左边那回合不再列出。
    s.add({ type: "context/select", target: left - 1 });
    await s.turn("right", { shell: "text\n", path: "bin" });
    const missing = await s.turn("gone", { edit: ["ONE", "GONE"] });
    const { app, page, press } = s.open();
    expect(changedTurns(s.log)).toMatchObject({
      total: 3,
      turns: [{ n: 1, from: first }, { n: 2 }, { n: 3, from: missing }],
    });
    await app.command("/diff");
    press("[", "[");
    expect(page()).toContain("lines of 1 not counted");
    expect(page()).toMatch(/^ bin · changed while bash ran$/m);
    press("[");
    expect(page()).toContain("+ ONE");
    expect(page()).not.toContain("LEFT");
    app.stop();

    // 改前内容没存下:说明原因,不拿现在的内容冒充。
    const t = scene();
    t.put("one\n");
    const start = t.add({ type: "user/message", text: "x" });
    t.add({
      type: "ext/event",
      source: "files",
      kind: "change",
      payload: { by: "write", path: "p", cwd: "c", afterHash: null, skipped: "too large" },
    });
    expect(turnFiles(t.log, { from: start, to: 9 })[0]?.parts).toEqual([
      "Earlier contents were not saved (too large).",
    ]);
  });

  it("回合结束行写改了几个文件几行,没有改动不写;单击打开那一回合;重开会话后相同", async () => {
    const s = scene();
    s.put("one\ntwo\n");
    await s.turn("first", { edit: ["one", "ONE"] }, { write: "new\nfile\n", path: "b.txt" });
    await s.turn("talk");
    await s.turn("undo", { edit: ["two", "2"] }, { edit: ["2", "two"] });
    await s.turn("last", { edit: ["two", "TWO"] });
    const { app, term, page } = s.open();
    const ends = (view: { lines(width: number): string[] }) =>
      view
        .lines(100)
        .map((line) => stripAnsi(line).trim())
        .filter((line) => line.startsWith("Done in"));
    const live = ends(app);
    expect(live.map((line) => line.split(/ requests?/)[1])).toEqual([
      " · 2 files +3 −1 · then no commands",
      "",
      "",
      " · 1 file +1 −1 · then no commands",
    ]);
    app.tui.renderNow(true);
    const seen = await term.screen();
    const y = seen.findIndex((line) => line.includes("2 files +3 −1"));
    expect(y).toBeGreaterThanOrEqual(0);
    for (const end of "Mm") term.feed(`\x1b[<0;5;${y + 1}${end}`);
    expect(page()).toContain("Turn 1 of 4 · “first”");
    expect(page()).not.toContain("TWO");
    app.stop();
    await s.log.checkpoint();
    s.log.recording?.dispose();
    const loaded = EventLog.load(s.file, { attach: true });
    const again = s.open(100, 60, loaded);
    expect(ends(again.app)).toEqual(live);
    again.app.stop();
    loaded.recording?.dispose();
  });

  it("结束行写最后一次改动之后跑了几条命令、最后一条的成败:结果不明与留在后台的不写 ✓,命令自己改的不说没跑", async () => {
    const s = scene();
    s.put("0\n");
    let n = 0;
    const edit = (): Step => ({ edit: [`${n}`, `${++n}`] });
    const ok: Step = { run: "pnpm test" };
    const cases: [Step[], string][] = [
      [[edit(), ok], "then 1 command ✓"],
      [[ok, edit(), ok, { ...ok, script: true, end: "failed" }], "then 2 commands, last ✗"],
      [
        [edit(), { ...ok, end: "failed" }, { run: "x", tool: "powershell" }],
        "then 2 commands, last ✓",
      ],
      // 命令之后又改了文件:之后没有跑。没有执行的调用不算跑过。
      [[edit(), ok, edit()], "then no commands"],
      [[edit(), { ...ok, end: "refused" }], "then no commands"],
      [[edit(), ok, { ...ok, end: "unknown" }], "then 2 commands, last ?"],
      [[edit(), { ...ok, end: "lost" }], "then 1 command ?"],
      // 留在后台的进程:没有重定向时结果里有一句说明,重定向了的只有命令本身看得出。
      [
        [edit(), { run: "serve &", output: `up\n${BACKGROUND_NOTE}` }],
        "then 1 command, left running",
      ],
      [
        [edit(), ok, { run: "nohup serve > log 2>&1 &\necho $!" }],
        "then 2 commands, last left running",
      ],
      [[edit(), { run: "(serve > log 2>&1 &)" }], "then 1 command, left running"],
      [[edit(), { run: "serve > log 2>&1 & sleep 1; curl :80 2>&1" }], "then 1 command ✓"],
      [[edit(), ok, { shell: "9\n" }], ""],
      [[{ shell: "0\n" }, ok], "then 1 command ✓"],
      // 没有改文件的回合不写。
      [[ok], ""],
    ];
    for (const [i, [steps]] of cases.entries()) {
      if (i === 12) n = 0;
      await s.turn(`turn ${i}`, ...steps);
    }
    // 用户自己的 ! 命令与恢复不是回合里跑的、改的。
    s.add({ type: "user/shell", command: "ls", content: "", isError: false, status: "exit 0" });
    const { app } = s.open();
    const ends = (width: number) =>
      app
        .lines(width)
        .map((line) => stripAnsi(line).trim())
        .filter((line) => line.startsWith("Done in"));
    expect(ends(120).map((line) => /(?:^|· )(then .*)$/.exec(line)?.[1] ?? "")).toEqual(
      cases.map(([, text]) => text),
    );
    // 放不下时先省请求数,再省时刻,然后才是这一段与文件段,都不折行。
    const [first = ""] = ends(120);
    const [noCount = ""] = ends(first.length - 1);
    expect(noCount).toBe(first.replace(/ · \d+ requests?/, ""));
    const [noClock = ""] = ends(noCount.length - 1);
    expect(noClock).toMatch(/^Done in \d+s · 1 file \+1 −1 · then 1 command ✓$/);
    expect(ends(noClock.length - 1)[0]).not.toMatch(/then/);
    for (const width of [60, 40]) {
      expect(ends(width).every((line) => visibleWidth(line) <= width)).toBe(true);
      const rest = app.lines(width).map((line) => stripAnsi(line).trim());
      expect(rest.filter((line) => /^(then|last|left|commands?)\b/.test(line))).toEqual([]);
    }
    expect(ends(40)[0]).toBe("Done in 20s · 1 file +1 −1");
    app.stop();
  });
});

describe("/diff 行上批注", () => {
  it("一行、几行、删掉、接在草稿后面;引用逐字是那几行;关掉再开还在,换会话看不到,不写事件", async () => {
    const s = scene();
    s.put("alpha\nbeta\n\tgamma > delta\nomega\n");
    await s.turn("change", { edit: ["beta\n\tgamma > delta", "BETA\n\tgamma > DELTA"] });
    const { app, page, press, goto } = s.open(100, 60);
    app.setDraft("Please fix:");
    const events = s.log.events.length;
    await app.command("/diff");
    goto("+ BETA");
    press("c", "keep the case", "\r");
    goto("- beta");
    press("v", DOWN);
    expect(page()).toContain("comment on 2 lines");
    press("c", "why both", "\r");
    goto("omega");
    press("c", "drop this", "\r", "x");
    expect(lines(page(), /┃/)).toHaveLength(2);
    // 没送出就离开:批注与写到一半的那句都还在;另一份会话看不到。
    press("c", "half", "\x1b");
    // 各行写到一半的互不相干。
    goto("+ BETA");
    press("c", "another", "\x1b", "\x1b");
    expect(app.dialogLines()).toEqual([]);
    const other = scene();
    const elsewhere = other.open();
    await elsewhere.app.command("/diff");
    expect(elsewhere.page()).not.toContain("comment");
    elsewhere.app.stop();
    await app.command("/diff");
    expect(page()).toContain("2 comments");
    goto("omega");
    press("c");
    expect(page()).toContain("half");
    press("\x1b", "s");
    expect(app.dialogLines()).toEqual([]);
    expect(app.draft()).toBe(
      [
        "Please fix:",
        "",
        "a.txt:2 (new)",
        "> BETA",
        "keep the case",
        "",
        "a.txt:2-3 (old)",
        "> beta",
        // 输入框里制表符一律成四个空格。
        ">     gamma > delta",
        "why both",
      ].join("\n"),
    );
    expect(s.log.events).toHaveLength(events);
    // 没存的两句没有放进去,要说一声;它们还在原来的行上。
    expect(app.lines(100).map(stripAnsi).join("\n")).toMatch(
      /2 unfinished comments[^\n]*a\.txt:4 \(new\), a\.txt:2 \(new\)/,
    );
    await app.command("/diff");
    expect(page()).not.toContain("┃");
    goto("+ BETA");
    press("c");
    expect(page()).toContain("another");
    app.stop();
  });

  it("写下之后文件又变了标 older version;原行与批注里的控制字符、双向字符不起作用;! 草稿不当命令跑", async () => {
    const s = scene();
    s.put("safe\n");
    const evil = "a\u202eb\x1b[31mred\rrest";
    await s.turn("change", { write: `safe\n${evil}\n` });
    const { app, page, press, goto } = s.open(60, 20);
    app.setDraft("!ls");
    await app.command("/diff");
    goto("+");
    press("c", "\x1b[200~see \u202e\x07this\x1b[201~", "\r");
    const raw = () => app.dialogLines().join("\n");
    const unsafe = (text: string) =>
      ["\u202e", "\x07", "\r", "\x1b[31mred"].filter((bad) => text.includes(bad));
    expect(unsafe(raw())).toEqual([]);
    expect(page()).not.toContain("older version");
    s.put(`safe\n${evil}\nmore\n`);
    press("\x1b");
    await app.command("/diff");
    expect(page()).toContain("older version");
    for (const line of app.dialogLines()) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    press("s");
    expect(unsafe(app.draft())).toEqual([]);
    expect(app.draft().split("\n")).toHaveLength(5);
    expect(app.draft()).toMatch(/^!ls\n\na\.txt:2 \(new\) · older version\n> a/);
    const at = s.log.events.length;
    await app.submit(app.draft());
    expect(s.log.events[at]).toMatchObject({ type: "user/message" });
    app.stop();
  });

  it("n p 跳文件;60×20 下长改动只画一屏,一行比一屏高也走得过去", async () => {
    const s = scene();
    const body = (tag: string) => Array.from({ length: 60 }, (_, i) => `${tag} ${i}\n`).join("");
    await s.turn(
      "files",
      { write: body("a") },
      { write: `${"wide ".repeat(400)}\nend of b\n`, path: "b.txt" },
      { write: body("c"), path: "c.txt" },
      { write: "x\r\ny\r\n", path: "d.txt" },
    );
    const { app, page, press } = s.open(60, 20);
    await app.command("/diff");
    const cursor = () => lines(page(), /^ ›/)[0] ?? "";
    press("n");
    expect(page()).toContain(" b.txt  +2 −0");
    expect(cursor()).toContain("1 + wide");
    expect(app.dialogLines().length).toBeLessThanOrEqual(20);
    for (let i = 0; i < 60 && !cursor().includes("end of b"); i++) press(DOWN);
    expect(cursor()).toContain("end of b");
    press("n");
    expect(cursor()).toContain("+ c 0");
    press("n");
    // CRLF 的行尾不另占一行。
    expect(page()).toMatch(/1 \+ x\n +2 \+ y\n/);
    press("p", "p", "p");
    expect(cursor()).toContain("+ a 0");
    app.stop();
  });
});
