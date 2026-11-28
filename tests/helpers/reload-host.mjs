// 独立Node进程跑真实宿主;Vite的import转换不能验证Node模块代号。

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseCommonArgs } from "../../cli/args.ts";
import { bootstrap } from "../../cli/bootstrap.ts";
import { projectTrustKey } from "../../cli/project-trust.ts";
import { SessionInputs } from "../../cli/session-inputs.ts";
import { builtinTheme, currentTheme } from "../../cli/theme.ts";
import { startTuiSession } from "../../cli/tui-session.ts";
import { changeContext } from "../../src/context-edit.ts";
import { history } from "../../src/history.ts";
import { EventLog } from "../../src/log.ts";
import { deriveMessages } from "../../src/messages.ts";
import { systemAt, systemText } from "../../src/system-prompt.ts";
import { contentText } from "../../src/tool-result.ts";
import { ansiToHtmlDocument } from "./ansi-html.ts";
import { testImage } from "./image.ts";
import { stripAnsi, VirtualTerminal } from "./virtual-terminal.ts";

const [mode, directory, previewDirectory] = process.argv.slice(2);
assert.ok(mode === "success" || mode === "failure");
assert.ok(directory);
const root = resolve(directory);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
mkdirSync(root, { recursive: true });
process.chdir(root);
const home = join(root, "home");
mkdirSync(home, { recursive: true });
// 新鲜的合成登记簿关闭后台目录下载,只观察reload是否发模型请求。
writeFileSync(join(home, "models.dev.json"), "{}");
const key = Symbol.for(`clarook-reload-host:${root}`);
const state = {
  contexts: [],
  events: [],
  disposed: [],
  fail: false,
  prepare: async () => {},
  reloadStart: async () => {},
  requests: 0,
  network: 0,
};
globalThis[key] = state;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  state.network++;
  throw new Error("Reload must not make a model request");
};
const extension = join(root, "release.mjs");
const helper = join(root, "helper.mjs");
writeFileSync(helper, 'export const version = "v1";\n');
writeFileSync(
  extension,
  `
  import { version } from "./helper.mjs";
  const state = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];
  export default async (ctx) => {
    state.contexts.push({ ctx, version });
    await state.prepare(ctx);
    if (state.fail) throw new Error("Candidate factory failed");
    return {
      commands: [{ name: "release-version", description: "Show release version", handler(args, command) { command.ui.notify("Version " + version); } }],
      async onLifecycle(event, context) {
        state.events.push({ type: event.type, reason: event.reason, version, file: ctx.log.path, hasUI: context.hasUI });
        if (event.type === "session_start" && event.reason === "reload") await state.reloadStart();
      },
      dispose() { state.disposed.push({ version, file: ctx.log.path }); }
    };
  };
`,
);
const oldSkill = join(home, "skills", "old-proof", "SKILL.md");
mkdirSync(dirname(oldSkill), { recursive: true });
writeFileSync(
  oldSkill,
  "---\nname: old-proof\ndescription: Original proof\n---\nOriginal skill instructions.\n",
);
const config = {
  default: "p/m",
  providers: {
    p: { protocol: "openai", baseUrl: "http://unused", apiKey: "fixture", models: ["m", "other"] },
  },
  sessionsDir: join(root, "sessions"),
  // 目录已受信:项目设置层参与解析。
  projectExtensionTrust: { [projectTrustKey(root)]: true },
  defaults: {
    prompt: { sections: ["skills"], skills: { mode: "auto", load: "read" } },
    extensions: [extension],
    extensionDiscovery: "off",
    saveInputs: true,
    effort: "high",
    maxSteps: 7,
    execution: "parallel",
    approve: "all",
    subagent: mode === "failure",
    subagents: { completion: "notify", maxSteps: 1, depth: 1 },
  },
  ...(mode === "success"
    ? {
        mcp: {
          servers: {
            fixture: {
              command: process.execPath,
              args: [join(repo, "tests/helpers/mcp-server.mjs")],
              required: true,
            },
          },
        },
      }
    : {}),
};
const projectSettingsFile = join(root, ".clarook", "settings.json");
mkdirSync(dirname(projectSettingsFile), { recursive: true });
writeFileSync(projectSettingsFile, JSON.stringify({ planReminder: 5 }));
const configFile = process.env.CLAROOK_CONFIG;
assert.ok(configFile);
mkdirSync(dirname(configFile), { recursive: true });
writeFileSync(configFile, JSON.stringify(config));
let terminal = new VirtualTerminal(80, 26);
let host;
let front;
let releaseFront;
let task;
let child;
const signal = new AbortController().signal;
const waitFor = async (condition, label) => {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await sleep(5);
  }
  throw new Error(`Timed out: ${typeof label === "function" ? label() : label}`);
};
const capture = async (name) => {
  if (!previewDirectory) return;
  mkdirSync(previewDirectory, { recursive: true });
  for (const [width, height] of [
    [110, 36],
    [60, 26],
  ]) {
    terminal.resize(width, height);
    host.app().tui.renderNow(true);
    const visible = await terminal.screen();
    const candidates = [...host.app().lines(width), ...host.app().dialogLines()];
    const lines = visible.map(
      (line) => candidates.find((candidate) => stripAnsi(candidate).trimEnd() === line) ?? line,
    );
    assert.ok(lines.length <= height);
    assert.ok(lines.every((line) => stripAnsi(line).length <= width));
    writeFileSync(join(previewDirectory, `${width}-${name}.txt`), visible.join("\n"));
    writeFileSync(
      join(previewDirectory, `${width}-${name}.html`),
      ansiToHtmlDocument(lines, `Actual reload host ${name} ${width}x${height}`),
    );
  }
};
try {
  const boot = bootstrap();
  if (mode === "failure") {
    const choose = (name = "p/m") => ({
      model: name.split("/").at(-1),
      providerName: "p",
      contextWindow: 100000,
      provider: {
        model: name.split("/").at(-1),
        async complete(_input, _tools, options) {
          state.requests++;
          await new Promise((resolve) => {
            releaseFront = resolve;
            if (options?.signal?.aborted) resolve();
            else options?.signal?.addEventListener("abort", resolve, { once: true });
          });
          return { text: "", toolCalls: [], stopReason: "aborted" };
        },
      },
    });
    boot.choose = choose;
    boot.chooseOrNone = choose;
    boot.settings.switchModel = choose;
  }
  host = await startTuiSession({
    boot,
    args: boot.resolve(parseCommonArgs([])),
    terminal: () => (terminal = new VirtualTerminal(80, 26)),
    onExit() {},
  });
  const originalFile = host.file();
  const originalView = host.app();
  const original = state.contexts[0];
  assert.equal(original.version, "v1");
  await host.app().command("/release-version");
  assert.ok(host.app().lines(110).join("\n").includes("Version v1"));

  if (mode === "success") {
    const log = original.ctx.log;
    const start = log.events.findIndex((event) => event.type === "session/start");
    changeContext(log, {
      type: "set-system",
      target: start,
      value: "User edited system. Saved skill index: old-proof.",
    });
    log.append({
      type: "user/message",
      at: "t",
      text: "Loaded skill instructions must remain exact.",
    });
    const edited = log.append({ type: "user/message", at: "t", text: "Use API v1" });
    changeContext(log, { type: "edit", target: edited, value: "Use API v2" });
    const excluded = log.append({
      type: "user/message",
      at: "t",
      text: "Do not carry this old note",
    });
    changeContext(log, { type: "drop", target: excluded });
    const common = log.append({
      type: "assistant/message",
      at: "t",
      text: "Common route",
      toolCalls: [],
      stopReason: "end",
    });
    const chosen = log.append({ type: "user/message", at: "t", text: "Chosen route" });
    log.append({ type: "context/select", at: "t", target: common });
    log.append({ type: "user/message", at: "t", text: "Sibling route" });
    log.append({ type: "context/select", at: "t", target: chosen });
    await host.app().command("/tools off write");
    host.app().agent.enqueue("Queued user request", { images: [testImage] });
    host.app().setDraft("Draft before preparation");
    writeFileSync(join(root, "draft.png"), Buffer.from(testImage.data, "base64"));
    terminal.feed('\x1b[200~"draft.png"\x1b[201~');
    await waitFor(
      () => host.app().lines(110).join("\n").includes("1 image(s) attached"),
      "draft image",
    );
    host.app().flushInputs();
    await log.checkpoint();
    const beforeMessages = deriveMessages(log.events);
    const beforeSystem = systemText(systemAt(log.events));
    const beforePosition = history(log.events).position;
    const mcpStarts = log.events.filter(
      (event) =>
        event.type === "ext/event" && event.source === "mcp" && event.payload.phase === "starting",
    ).length;
    assert.equal(mcpStarts, 1);
    const newSkill = join(home, "skills", "new-proof", "SKILL.md");
    mkdirSync(dirname(newSkill), { recursive: true });
    writeFileSync(
      newSkill,
      "---\nname: new-proof\ndescription: New proof\n---\nNew skill instructions.\n",
    );
    writeFileSync(helper, 'export const version = "v2";\n');
    assert.equal(host.app().setup().values.planReminder, 5);
    writeFileSync(projectSettingsFile, JSON.stringify({ planReminder: 6 }));
    config.default = "p/other";
    config.defaults.effort = "low";
    config.defaults.maxSteps = 1;
    config.defaults.extensions = [];
    config.defaults.execution = "sequential";
    config.toolPrompts = { descriptions: { read: "Reloaded config read definition" } };
    writeFileSync(configFile, JSON.stringify(config));
    let release;
    state.prepare = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    let releaseStart;
    let entryAcceptedDuringStart;
    state.reloadStart = () => {
      // 新代启动期间也不能借旧入口写入;只在reload完成后检查会漏掉异步窗口。
      try {
        original.ctx.appendEntry("stale-during-reload-start", {});
        entryAcceptedDuringStart = true;
      } catch (error) {
        assert.match(String(error), /inactive|closed/i);
        entryAcceptedDuringStart = false;
      }
      return new Promise((resolve) => {
        releaseStart = resolve;
      });
    };
    // 配置里的按键在 reload 时重读:原键失效,新键打开检视器。
    writeFileSync(
      configFile,
      JSON.stringify({
        ...config,
        defaults: { ...config.defaults, theme: "raven" },
        keybindings: { "app.inspector": "ctrl+y" },
      }),
    );
    const reloading = host.app().command("/reload");
    await waitFor(() => Boolean(release), "candidate prepared");
    host.app().setDraft("Latest draft edited during preparation");
    release();
    await waitFor(() => Boolean(releaseStart), "new startup handler entered");
    releaseStart();
    await reloading;
    assert.equal(entryAcceptedDuringStart, false, "old entry must be stale during new startup");
    state.prepare = async () => {};
    assert.notEqual(host.app(), originalView);
    assert.equal(host.file(), originalFile);
    const current = state.contexts.at(-1);
    assert.equal(current.version, "v2");
    assert.equal(host.app().draft(), "Latest draft edited during preparation");
    assert.equal(host.app().modelLocator(), "p/m");
    assert.equal(host.app().setup().values.effort, "high");
    assert.equal(host.app().setup().values.maxSteps, 7);
    assert.equal(host.app().setup().values.execution, "parallel");
    // 项目设置层在 reload 时重读:文件里的新值生效。
    assert.equal(host.app().setup().values.planReminder, 6);
    assert.ok(host.app().agent.tools.some((tool) => tool.name === "read"));
    assert.ok(!host.app().agent.tools.some((tool) => tool.name === "write"));
    assert.ok(
      host
        .app()
        .agent.tools.find((tool) => tool.name === "read")
        .description.includes("Reloaded config read definition"),
    );
    assert.deepEqual(deriveMessages(log.events), beforeMessages);
    assert.equal(systemText(systemAt(log.events)), beforeSystem);
    assert.equal(history(log.events).position, beforePosition);
    assert.deepEqual(
      host.app().agent.pending.map(({ text, images, paused }) => ({ text, images, paused })),
      [{ text: "Queued user request", images: [testImage], paused: true }],
    );
    host.app().flushInputs();
    const inputs = new SessionInputs(originalFile, true).read(log.events);
    assert.equal(inputs.draft.text, "Latest draft edited during preparation");
    assert.equal(inputs.draft.images[0].data, testImage.data);
    assert.equal(inputs.pending[0].paused, true);
    assert.throws(
      () => original.ctx.sendMessage({ customType: "stale", text: "Old message", display: false }),
      /inactive|closed/i,
    );
    assert.throws(() => original.ctx.appendEntry("stale", {}), /inactive|closed/i);
    original.ctx.ui.notify("STALE UI must not reach new view");
    assert.equal(original.ctx.hasUI, false);
    assert.ok(!host.app().lines(110).join("\n").includes("STALE UI"));
    assert.equal(current.ctx.hasUI, true);
    assert.deepEqual(
      state.events
        .filter((event) => event.type === "session_start")
        .map(({ reason, version }) => ({ reason, version })),
      [
        { reason: "new", version: "v1" },
        { reason: "reload", version: "v2" },
      ],
    );
    assert.equal(state.disposed.filter((entry) => entry.version === "v1").length, 1);
    await host.app().command("/release-version");
    assert.ok(host.app().lines(110).join("\n").includes("Version v2"));
    assert.ok(host.app().lines(110).join("\n").includes("CommonJS"));
    await capture("success");
    await host.app().command("/resources");
    let resources = "";
    for (;;) {
      const page = host.app().dialogLines().join("\n");
      resources += page;
      host.app().dialogInput("\x1b[6~");
      if (host.app().dialogLines().join("\n") === page) break;
    }
    host.app().dialogInput("\x1b");
    assert.ok(resources.includes("new-proof"));
    assert.ok(!systemText(systemAt(log.events)).includes("new-proof"));
    const echo = host.app().agent.tools.find((tool) => tool.name === "mcp__fixture__echo");
    assert.equal(
      contentText((await echo.execute({ text: "connected after reload" }, { signal })).content),
      "echo: connected after reload",
    );
    assert.equal(
      log.events.filter(
        (event) =>
          event.type === "ext/event" &&
          event.source === "mcp" &&
          event.payload.phase === "starting",
      ).length,
      mcpStarts,
    );
    assert.ok(
      log.events.some(
        (event) =>
          event.type === "ext/event" &&
          event.source === "mcp" &&
          event.payload.connection === "reused",
      ),
    );
    terminal.feed("\x12");
    assert.equal(host.app().inspector.isOpen(), false, "old inspector key must be unbound");
    terminal.feed("\x19");
    assert.equal(host.app().inspector.isOpen(), true, "reloaded inspector key must work");
    terminal.feed("\x19");
    // 重载整段重画,色板随配置换成浅色。
    assert.deepEqual(
      currentTheme(),
      builtinTheme("raven", "dark"),
      "reload must apply the configured theme",
    );
    // 写坏的项目设置:reload 报出文件与原因,上一代的界面和取值继续生效。
    const reloadedView = host.app();
    writeFileSync(projectSettingsFile, "{ broken");
    await host.app().command("/reload");
    assert.equal(host.app(), reloadedView);
    assert.ok(host.app().lines(200).join("\n").includes("settings.json is not valid JSON"));
    assert.equal(host.app().setup().values.planReminder, 6);
    assert.equal(state.requests, 0);
    assert.equal(state.network, 0);
    await log.checkpoint();
    assert.equal(systemText(systemAt(EventLog.load(originalFile).events)), beforeSystem);
    console.log(
      JSON.stringify({
        mode,
        localHelperRefreshed: true,
        sameSession: true,
        savedContextPreserved: true,
        currentChoicesPreserved: true,
        latestDraftImagesPreserved: true,
        pendingImagesPaused: true,
        oldHostEntriesStale: true,
        startupAfterActivation: true,
        newSkillAvailableWithoutSystemRewrite: true,
        mcpReused: true,
        keybindingsReloaded: true,
        projectSettingsReloaded: true,
        brokenProjectSettingsKeepPrevious: true,
        modelRequests: 0,
        networkRequests: 0,
      }),
    );
  } else {
    host.app().setDraft("Keep draft on failure");
    writeFileSync(helper, 'export const version = "v2";\n');
    state.fail = true;
    const starts = state.events.filter((event) => event.type === "session_start").length;
    await host.app().command("/reload");
    assert.equal(host.app(), originalView);
    assert.equal(host.file(), originalFile);
    assert.equal(host.app().draft(), "Keep draft on failure");
    assert.ok(host.app().lines(110).join("\n").includes("Reload failed"));
    assert.equal(state.events.filter((event) => event.type === "session_start").length, starts);
    assert.equal(original.ctx.hasUI, true);
    original.ctx.appendEntry("still-active", {});
    await host.app().command("/release-version");
    assert.ok(host.app().lines(110).join("\n").includes("Version v1"));
    await capture("failure");
    state.fail = false;
    let releasePaste;
    state.prepare = () =>
      new Promise((resolve) => {
        releasePaste = resolve;
      });
    const oldPasteView = host.app();
    const pasteReload = host.app().command("/reload");
    await waitFor(() => Boolean(releasePaste), "paste candidate waiting");
    writeFileSync(join(root, "late.png"), Buffer.from(testImage.data, "base64"));
    terminal.feed('\x1b[200~"late.png"\x1b[201~');
    releasePaste();
    await pasteReload;
    state.prepare = async () => {};
    assert.equal(host.app(), oldPasteView);
    await waitFor(
      () => host.app().lines(110).join("\n").includes("1 image(s) attached"),
      "paste preserved after cancelled reload",
    );
    host.app().flushInputs();
    const latePaste = new SessionInputs(host.file(), true).read(original.ctx.log.events);
    assert.equal(latePaste.draft.images[0].data, testImage.data);
    assert.equal(state.events.filter((event) => event.type === "session_start").length, starts);
    let releaseChanged;
    state.prepare = () =>
      new Promise((resolve) => {
        releaseChanged = resolve;
      });
    const changed = host.app().command("/reload");
    await waitFor(() => Boolean(releaseChanged), "candidate waiting before settings edit");
    await host.app().command("/set toolprompts edit read");
    host.app().dialogInput(" MODIFIED DURING RELOAD");
    host.app().dialogInput("\t");
    host.app().dialogInput("\r");
    assert.ok(host.app().setup().descriptions.read.endsWith("MODIFIED DURING RELOAD"));
    releaseChanged();
    await changed;
    state.prepare = async () => {};
    assert.equal(host.app(), originalView);
    assert.ok(
      host
        .app()
        .agent.tools.find((tool) => tool.name === "read")
        .description.endsWith("MODIFIED DURING RELOAD"),
    );
    assert.equal(state.events.filter((event) => event.type === "session_start").length, starts);
    front = host.app().submit("hold foreground");
    await waitFor(
      () => host.app().agent.running && state.requests === 1,
      "foreground model request running",
    );
    const contextCount = state.contexts.length;
    await host.switchSession({ kind: "reload" });
    assert.equal(host.app(), originalView);
    assert.equal(state.contexts.length, contextCount);
    assert.equal(host.app().agent.running, true);
    await capture("busy");
    host.app().agent.interrupt();
    await front;
    front = undefined;
    task = host.app().agent.tools.find((tool) => tool.name === "task");
    assert.ok(task);
    await task.execute({ task: "hold child", background: true }, { signal });
    await waitFor(
      () =>
        host
          .app()
          .children()
          .some((entry) => entry.state.status === "running"),
      "background child running",
    );
    child = host
      .app()
      .children()
      .find((entry) => entry.state.status === "running");
    await waitFor(() => state.requests === 2, "child provider running");
    const childCount = state.contexts.length;
    await host.switchSession({ kind: "reload" });
    assert.equal(host.app(), originalView);
    assert.equal(state.contexts.length, childCount);
    assert.equal(child.state.status, "running");
    await host.switchSession({ kind: "new", source: "current" });
    assert.notEqual(host.file(), originalFile);
    const second = host.file();
    const secondView = host.app();
    await host.app().command("/reload");
    assert.equal(host.file(), second);
    assert.notEqual(host.app(), secondView);
    assert.equal(child.state.status, "running");
    assert.equal(state.contexts.at(-1).version, "v2");
    await task.execute({ action: "cancel", run: child.run }, { signal });
    await task.execute({ action: "wait", run: child.run }, { signal });
    assert.notEqual(child.state.status, "running");
    assert.equal(state.network, 0);
    await host.close();
    for (const file of [originalFile, second, child.log.path]) {
      const reopened = EventLog.load(file, { attach: true });
      try {
        const lateResult = reopened.events.some(
          (e) => e.type === "task/end" && e.run === child.run,
        );
        assert.equal(lateResult, file === child.log.path);
      } finally {
        reopened.recording.dispose();
      }
    }
    console.log(
      JSON.stringify({
        mode,
        failedCandidatePreservedOldHost: true,
        failedCandidateNoStart: true,
        concurrentDescriptionChangeRetained: true,
        inFlightPasteRetained: true,
        foregroundReloadRejected: true,
        currentChildTreeReloadRejected: true,
        otherSessionBackgroundUnaffected: true,
        originalModelRequests: state.requests,
        networkRequests: 0,
      }),
    );
  }
} finally {
  state.prepare = async () => {};
  releaseFront?.();
  if (front) await front.catch(() => {});
  if (child?.state.status === "running" && task) {
    await task.execute({ action: "cancel", run: child.run }, { signal }).catch(() => {});
    await task.execute({ action: "wait", run: child.run }, { signal }).catch(() => {});
  }
  if (host) await host.close();
  globalThis.fetch = originalFetch;
  delete globalThis[key];
}
