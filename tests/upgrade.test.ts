// 从 0.1.4(唯一发布过的版本)升级:用 0.1.4 实际写出的文件看住当前版本的行为。
// 夹具 tests/fixtures/upgrade-0.1.4/ 由 npm 上的 clarook@0.1.4 对着 scripts/fake-model.mjs 生成:
// config.json 是首次运行写下的配置模板(没有 key,只经 biome 重排空白);
// sessions/ 下是一次带两次 read 工具调用的一次性会话,工作目录与系统版本号换成了占位。
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCommonArgs } from "../cli/args.js";
import { prepareSessionDirectory } from "../cli/session-directory.js";
import {
  legacySessionsHint,
  listSessions,
  openSession,
  resolveSessionFile,
} from "../cli/sessions.js";
import { loadSummaryPrompt } from "../cli/strategies.js";
import { loadConfig } from "../src/config.js";
import { EventLog } from "../src/log.js";
import { deriveMessages } from "../src/messages.js";
import { testDirectory } from "./helpers/setup.js";

const fixture = join(import.meta.dirname, "fixtures", "upgrade-0.1.4");
const sessionsDir = join(fixture, "sessions");

/** 拒绝的原因:每行一句可读的话,不带堆栈。 */
function rejection(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    const lines = (error as Error).message.split("\n");
    for (const line of lines) expect(line).not.toMatch(/^\s+at /);
    return lines;
  }
  throw new Error("expected a rejection");
}

describe("upgrade from 0.1.4", () => {
  // 风险:每个 0.1.4 用户都留着首次运行写下的模板;一次启动要把退役的键与改名的值全部列出,
  // 每条一行说清楚怎么改,照改后能启动。不能逐个报(改一处跑一次)、变成堆栈或只说"不认识"。
  it("lists every retired key and renamed value of the 0.1.4 config template at once, then loads", async () => {
    const path = join(testDirectory("upgrade-config-"), "config.json");
    const config = JSON.parse(readFileSync(join(fixture, "config.json"), "utf8"));
    writeFileSync(path, JSON.stringify(config));
    const lines = rejection(() => loadConfig(path));
    const keys = ["subagents.approval", "defaults.approve", "subagents.depth"];
    expect(lines).toHaveLength(4);
    for (const [i, key] of keys.entries()) expect(lines[i]).toContain(key);
    expect(lines[3]).toBe(
      'Change defaults.compactionPrompt from "pi" to "checkpoint"; the summary template was renamed.',
    );

    // 照报错改:删三个键,模板名换成 checkpoint。
    delete config.subagents.approval;
    delete config.defaults.approve;
    delete config.subagents.depth;
    config.defaults.compactionPrompt = "checkpoint";
    writeFileSync(path, JSON.stringify(config));
    expect(loadConfig(path).config.default).toBe("deepseek-flash");

    // 命令行与会话里存的旧名走同一句话,说出新名。
    expect(rejection(() => parseCommonArgs(["--compaction-prompt", "pi"]))).toEqual([
      'Summary template "pi" was renamed to "checkpoint"; use checkpoint.',
    ]);
    await expect(loadSummaryPrompt("pi")).rejects.toThrow(
      'Summary template "pi" was renamed to "checkpoint"; use checkpoint.',
    );
  });

  // 风险:0.1.4 缺省把会话写在项目的 sessions/,现在缺省在用户目录下;升级后列表与 --continue
  // 只说"没有会话",用户以为会话丢了。探测只在会话目录为空、项目 sessions/ 里有会话时多说一行。
  it("points at the sessions/ folder of 0.1.4 when the session directory has none", () => {
    const project = testDirectory("upgrade-project-");
    const empty = join(project, "elsewhere");
    expect(rejection(() => openSession({ continue: true }, empty, project))).toEqual([
      `no session to resume for ${project} in ${empty}/`,
    ]);
    cpSync(sessionsDir, join(project, "sessions"), { recursive: true });
    const [line, hint] = rejection(() => openSession({ continue: true }, empty, project));
    expect(line).toBe(`no session to resume for ${project} in ${empty}/`);
    expect(hint).toContain("clarook sessions --dir sessions");
    expect(hint).toContain("clarook --resume sessions/");
    expect(rejection(() => resolveSessionFile("nope", empty, project))[1]).toBe(hint);
    // 会话目录本身就是 sessions/ 时不提示;按提示给的相对路径能定位到旧会话。
    expect(legacySessionsHint(join(project, "sessions"), project)).toBeUndefined();
    expect(legacySessionsHint("sessions", project)).toBeUndefined();
  });

  // 风险:旧会话的事件形状变了以后列表漏掉它、投影丢消息,或恢复时因缺目录绑定抛出没有出路的错误。
  it("lists and projects a 0.1.4 session; resuming without a directory names the file and the fix", async () => {
    const [summary] = listSessions(sessionsDir);
    expect(summary).toMatchObject({ model: "fake", requests: 3, userMessages: 1, lastUser: "hi" });

    const file = join(sessionsDir, "2026-12-19T01-24-46-561Z-7f6618f0.jsonl");
    const log = EventLog.load(file);
    const messages = deriveMessages(log.events);
    expect(messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);

    // 恢复时打开的是要追加的那份文件(--continue 选中的也一样):报错写出它,命令能直接复制。
    const copy = join(testDirectory("upgrade-resume-"), "old.jsonl");
    cpSync(file, copy);
    const attached = EventLog.load(copy, { attach: true });
    try {
      const reason = await prepareSessionDirectory(attached, { entryCwd: fixture }).then(
        () => "",
        (error: Error) => error.message,
      );
      expect(reason).toBe(
        `This session has no recorded directory: ${copy}. Bind a directory with clarook sessions directory ${copy} <directory>, then resume the session.`,
      );
    } finally {
      attached.recording?.dispose();
    }
  });
});
