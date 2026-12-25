// 跨会话找重复问题(scripts/signals.ts):它报错了会让人去修不存在的问题,漏报则问题一直没人知道。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectSignals, compareSignals, worthReporting } from "../scripts/signals.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clarook-signals-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Call = { command: string; output: string; isError?: boolean };
/** 一份会话文件:每次调用一条助手消息加一条结果。 */
function session(name: string, at: string, calls: Call[], extra = "", version?: string) {
  const lines: unknown[] = [
    { type: "session/start", at, model: "m", system: "s" },
    ...(version ? [{ type: "request", at, version }] : []),
  ];
  for (const [i, call] of calls.entries()) {
    const callEvent = lines.length;
    const id = `c${i}`;
    lines.push({
      type: "assistant/message",
      at,
      text: "",
      toolCalls: [{ id, name: "bash", args: { command: call.command } }],
    });
    lines.push({
      type: "tool/result",
      at,
      callEvent,
      callId: id,
      name: "bash",
      content: [{ type: "text", text: call.output }],
      isError: call.isError ?? true,
    });
  }
  const path = join(dir, name);
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n${extra}`);
  return { path, name };
}
const reported = (files: { path: string; name: string }[], backlog = "") =>
  collectSignals(files, backlog).signals.filter((s) => worthReporting(s, 2));

describe("跨会话的重复问题", () => {
  it("同一原因归成一条:系统语言不同、退出码被盖住、模块名不同都不拆开;正常试错不报;坏行不挡后面的事件", () => {
    const missingModule = (name: string) =>
      `Traceback (most recent call last):\nModuleNotFoundError: No module named '${name}'\nCommand exited with code 1`;
    const trial = {
      command: "python3 check.py",
      output:
        "Traceback (most recent call last):\nAssertionError: 1 != 2\nCommand exited with code 1",
    };
    const probe = {
      command: "cat a.md; cat b.md 2>/dev/null",
      output: "text\nCommand exited with code 1",
    };
    const files = [
      session(
        "a.jsonl",
        "2026-01-01T00:00:00Z",
        [
          { command: "python x.py", output: "bash: line 3: python: command not found" },
          { command: "cd /tmp && python3 t.py", output: missingModule("poker") },
          trial,
          probe,
        ],
        '{"type":"tool/res',
      ),
      session("b.jsonl", "2026-01-02T00:00:00Z", [
        { command: "python x.py | tail", output: "bash: 行 9: python: 未找到命令", isError: false },
        { command: "python3 /tmp/t.py", output: missingModule("zipper") },
        trial,
        probe,
      ]),
    ];
    const report = collectSignals(files);
    expect(report.unreadable).toBe(1);
    expect(reported(files).map((s) => [s.signature, s.sessions, s.masked])).toEqual([
      ["bash · environment · command not found: python", 2, 1],
      ["bash · environment · script in a temporary directory cannot import a module", 2, 0],
    ]);
  });

  it("待办里记着的按修好的日期判断:当天的不算,之后再出现就重开,哪怕只有一份会话;写错的日期报错", () => {
    const missing = [{ command: "python x.py", output: "bash: line 1: python: command not found" }];
    const before = [
      session("a.jsonl", "2026-01-01T00:00:00Z", missing),
      session("b.jsonl", "2026-01-05T20:00:00Z", missing),
    ];
    const id = reported(before)[0]?.id;
    const row = (mark: string) => `| B-900 | 低 | 待办 | python | 自用 | signal:${id}${mark} |`;
    expect(reported(before)[0]).toMatchObject({ state: "new" });
    expect(reported(before, row(""))[0]).toMatchObject({ state: "open", item: "B-900" });
    expect(reported(before, row("@2026-01-05"))).toEqual([]);
    const after = [...before, session("c.jsonl", "2026-01-06T00:00:01Z", missing)];
    expect(reported(after, row("@2026-01-05"))[0]).toMatchObject({
      state: "reopened",
      evidence: ["c.jsonl:3"],
    });
    expect(() => reported(before, row("@2026-99-99"))).toThrow("B-900");
    // 有构建戳时看代码的时间:修好之后再跑旧产物不算复发,含修复的产物再出现才算。
    const build = (name: string, version: string) =>
      session(name, "2026-02-01T00:00:00Z", missing, "", version);
    const old = [before[0], build("old.jsonl", "0.2.0+20260105115959.aaaaaaa")].flatMap(
      (file) => file ?? [],
    );
    const fix = row("@2026-01-05T12:00:00Z");
    expect(reported(old, fix)).toEqual([]);
    const fresh = build("new.jsonl", "0.2.0+20260105120000.bbbbbbb.dirty");
    expect(reported([...old, fresh], fix)[0]).toMatchObject({
      state: "reopened",
      evidence: ["new.jsonl:4"],
    });
    // 编号对不上任何记录时要说出来:归一规则改过之后,旧编号会静默失效。
    expect(collectSignals(before, "| B-901 | signal:00000000 |").unseen).toMatchObject([
      { id: "00000000", item: "B-901" },
    ]);
  });

  it("新旧对比:6/6 对 0/6 判为变少,2/6 对 0/6 证据不够;正常试错不进比较", () => {
    const run = (arm: string, hits: number) =>
      collectSignals(
        Array.from({ length: 6 }, (_, i) =>
          session(`${arm}${i}.jsonl`, "2026-01-01T00:00:00Z", [
            i < hits
              ? { command: "python x.py", output: "bash: line 1: python: command not found" }
              : { command: "false", output: "Command exited with code 1" },
          ]),
        ),
      );
    const clean = run("new", 0);
    const [clear, ...rest] = compareSignals(run("old", 6), clean);
    expect(rest).toEqual([]);
    expect(clear?.less).toBeCloseTo(1 / 924, 6);
    expect(compareSignals(run("weak", 2), clean)[0]?.less).toBeCloseTo(15 / 66, 6);
  });
});
