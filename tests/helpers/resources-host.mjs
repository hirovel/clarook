// 真实Node宿主覆盖启动资源到首请求的边界,不靠Vite转换后的动态模块模拟。
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseCommonArgs } from "../../cli/args.ts";
import { bootstrap } from "../../cli/bootstrap.ts";
import { SessionInputs } from "../../cli/session-inputs.ts";
import { startTuiSession } from "../../cli/tui-session.ts";
import { changeContext } from "../../src/context-edit.ts";
import { systemAt, systemParts, systemText } from "../../src/system-prompt.ts";
import { contentText } from "../../src/tool-result.ts";
import { testImage } from "./image.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const [mode, directory] = process.argv.slice(2);
assert.ok(mode === "success" || mode === "cancel" || mode === "close");
assert.ok(directory);
const root = resolve(directory);
mkdirSync(root, { recursive: true });
process.chdir(root);
const home = join(root, "home");
mkdirSync(home, { recursive: true });
writeFileSync(join(home, "models.dev.json"), "{}");
const instructions = join(root, "AGENTS.md");
writeFileSync(instructions, "Original project instructions.\n");
const skill = (name, location = root) => {
  const file = join(location, name, "SKILL.md");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    `---\nname: ${name}\ndescription: ${name} instructions\n---\nExact ${name} skill body.\n`,
  );
  return file;
};
skill("base-proof", join(home, "skills"));
const releaseSkill = skill("release-proof");
const laterSkill = skill("later-proof");
const reviewTemplate = join(root, "registered-review.md");
writeFileSync(
  reviewTemplate,
  "---\ndescription: Registered review\n---\nRegistered review: $ARGUMENTS\n",
);
const extension = join(root, "resources.mjs");
const broken = join(root, "broken.mjs");
const key = Symbol.for(`clarook-resources-host:${root}`);
const state = {
  contexts: [],
  starts: [],
  discoveries: [],
  requests: [],
  paths: [pathToFileURL(releaseSkill).href],
  prompts: ["registered-review.md"],
  discover: async () => {},
  start: () => {},
};
globalThis[key] = state;
writeFileSync(
  extension,
  `
  const state = globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})];
  export default (ctx) => {
    state.contexts.push(ctx);
    return {
      async onLifecycle(event) {
        if (event.type !== "session_start") return;
        state.starts.push({reason:event.reason,file:ctx.log.path});
        await state.start(ctx, event);
      },
      async onResourcesDiscover(event) {
        state.discoveries.push({event,file:ctx.log.path});
        await state.discover(event, ctx);
        return {skillPaths:[...state.paths],promptPaths:[...state.prompts]};
      }
    };
  };
`,
);
writeFileSync(
  broken,
  `export default () => ({
  onLifecycle(event) { if (event.type === "session_start") throw new Error("Expected startup notice failure"); },
  onResourcesDiscover() { throw new Error("Expected discovery failure"); }
});`,
);
const config = {
  default: "p/m",
  providers: {
    p: { protocol: "openai", baseUrl: "http://unused", apiKey: "fixture", models: ["m"] },
  },
  sessionsDir: join(root, "sessions"),
  defaults: {
    prompt: { sections: ["instructions", "skills"], skills: { mode: "auto", load: "read" } },
    extensions: mode === "cancel" ? [broken, extension] : [extension],
    extensionDiscovery: "off",
    saveInputs: true,
    approve: "all",
    subagent: true,
    subagents: { maxSteps: 2, depth: 1 },
  },
};
const saveConfig = () => writeFileSync(process.env.CLAROOK_CONFIG, JSON.stringify(config));
saveConfig();
let network = 0;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
  network++;
  throw new Error("Resource preparation must not fetch");
};
let terminal;
let host;
const provider = {
  model: "m",
  async complete({ messages }, tools) {
    state.requests.push({ messages, tools });
    if (messages.at(-1)?.role === "user" && messages.at(-1).content === "childcatalog")
      return {
        text: "",
        toolCalls: [{ id: "child-skill", name: "skill", args: { name: "release-proof" } }],
        stopReason: "tool",
      };
    return { text: "Resource fixture complete.", toolCalls: [], stopReason: "end" };
  },
};
const waitFor = async (condition, label) => {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await sleep(5);
  }
  throw new Error(`Timed out: ${label}`);
};
const start = async (argv = []) => {
  const priorDiscoveries = state.discoveries.length;
  const boot = bootstrap();
  const choose = () => ({
    model: "m",
    providerName: "p",
    contextWindow: 100000,
    provider,
  });
  boot.choose = choose;
  boot.chooseOrNone = choose;
  boot.settings.switchModel = choose;
  host = await startTuiSession({
    boot,
    args: boot.resolve(parseCommonArgs(argv)),
    terminal: () => (terminal = new VirtualTerminal(90, 28)),
    onExit() {},
  });
  // 恢复入口先返回可操作占位view,等实际root发现开始后再读取该代状态。
  if (mode !== "close")
    await waitFor(() => state.discoveries.length > priorDiscoveries, "root discovery entered");
  return host;
};
const resources = async () => {
  await host.app().command("/resources");
  let text = "";
  for (;;) {
    const page = host.app().dialogLines().join("\n");
    text += `${page}\n`;
    host.app().dialogInput("\x1b[6~");
    if (host.app().dialogLines().join("\n") === page) break;
  }
  host.app().dialogInput("\x1b");
  return text;
};
try {
  let release;
  state.discover = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  if (mode === "close") {
    const lifecycleModule = (name) => {
      const file = join(root, `${name}.mjs`);
      writeFileSync(
        file,
        `export default () => ({
        onLifecycle(event) {
          return globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})].observe(${JSON.stringify(name)}, event.type);
        }
      });`,
      );
      return file;
    };
    config.defaults.extensions = ["first", "second"].map(lifecycleModule);
    saveConfig();
    const notices = [];
    const starting = Promise.withResolvers();
    const stopping = Promise.withResolvers();
    state.observe = (name, type) => {
      notices.push([name, type]);
      if (name === "first") return type === "session_start" ? starting.promise : stopping.promise;
    };
    await start();
    await waitFor(() => notices.length, "first extension started");
    let closed = false;
    const closing = host.close().then(() => {
      closed = true;
    });
    try {
      await waitFor(
        () => notices.some(([, type]) => type === "session_shutdown"),
        "shutdown while startup is suspended",
      );
      assert.equal(closed, false);
      stopping.resolve();
      await closing;
    } finally {
      starting.resolve();
      stopping.resolve();
      await closing;
    }
    await sleep(0);
    assert.deepEqual(notices, [
      ["first", "session_start"],
      ["first", "session_shutdown"],
      ["second", "session_shutdown"],
    ]);
    console.log(JSON.stringify({ mode, networkRequests: network }));
  } else if (mode === "success") {
    state.start = () =>
      writeFileSync(instructions, "Changed during startup; must not be reread.\n");
    await start();
    await waitFor(() => Boolean(release), "initial discovery entered");
    assert.equal(host.app().work.preparing, true);
    host.app().setDraft("Draft while resources load");
    await host.app().submit("Draft while resources load");
    assert.equal(state.requests.length, 0);
    assert.equal(
      state.contexts[0].log.events.some((event) => event.type === "user/message"),
      false,
    );
    assert.equal(host.app().draft(), "Draft while resources load");
    release();
    await host.app().work.waitForIdle();
    const log = state.contexts[0].log;
    const before = systemText(systemAt(log.events));
    assert.ok(before.includes("release-proof"));
    assert.ok(before.includes("Original project instructions."));
    assert.ok(!before.includes("Changed during startup"));
    const resourceText = await resources();
    assert.ok(resourceText.includes("release-proof"));
    assert.ok(resourceText.includes("registered-review"));
    // 长路径会按对话框宽度断行(Windows临时目录超过90列),去掉空白再比路径。
    assert.ok(resourceText.replace(/\s+/g, "").includes(extension));
    assert.ok(resourceText.includes("Registered by:"));
    host.app().setDraft("/release-");
    terminal.feed("p");
    await waitFor(
      () => host.app().lines(90).join("\n").includes("release-proof instructions"),
      "registered skill suggestion",
    );
    terminal.feed("\t");
    await waitFor(
      () => host.app().draft().startsWith("/release-proof"),
      "registered skill completion",
    );
    assert.equal(state.requests.length, 0);
    await host.app().submit("First resource-aware request");
    const firstSystem = state.requests[0].messages.find(
      (message) => message.role === "system",
    ).content;
    assert.equal(firstSystem, before);
    await host.app().command("/release-proof Check release");
    assert.ok(
      state.requests
        .at(-1)
        .messages.some(
          (message) =>
            message.role === "user" &&
            String(message.content).includes("Exact release-proof skill body."),
        ),
    );
    await host.app().command("/registered-review staged files");
    assert.ok(
      state.requests
        .at(-1)
        .messages.some(
          (message) =>
            message.role === "user" &&
            String(message.content).includes("Registered review: staged files"),
        ),
    );
    const file = host.file();
    await log.checkpoint();
    await host.close();
    host = undefined;
    state.discover = async () => {};
    state.start = () => {};
    state.paths = [laterSkill];
    state.prompts = [];
    await start(["--resume", file]);
    await host.app().work.waitForIdle();
    assert.equal(systemText(systemAt(state.contexts.at(-1).log.events)), before);
    assert.ok((await resources()).includes("later-proof"));
    state.paths = [];
    state.discover = async () => {
      throw new Error("Expected reload discovery failure");
    };
    const beforeReload = host.app();
    await host.app().command("/reload");
    assert.notEqual(host.app(), beforeReload);
    assert.equal(systemText(systemAt(state.contexts.at(-1).log.events)), before);
    assert.ok(!(await resources()).includes("later-proof"));
    await host.close();
    host = undefined;
    config.defaults.prompt.skills.load = "tool";
    saveConfig();
    state.paths = [];
    state.discover = async () => {};
    await start();
    await host.app().work.waitForIdle();
    await host.app().command("/set toolprompts edit skill");
    host.app().dialogInput(" RESOURCE_DESCRIPTION_EDIT");
    host.app().dialogInput("\t");
    host.app().dialogInput("\r");
    assert.ok(
      host
        .app()
        .agent.tools.find((tool) => tool.name === "skill")
        .description.includes("RESOURCE_DESCRIPTION_EDIT"),
      "description edit must be committed before reload",
    );
    state.paths = [releaseSkill];
    release = undefined;
    state.discover = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const reloading = host.app().command("/reload");
    await waitFor(() => Boolean(release), "tool catalog reload discovery entered");
    release();
    await reloading;
    await host.app().work.waitForIdle();
    // reload从磁盘重建provider;后续child继续使用公开接口装回本机假模型。
    host.app().agent.setProvider(provider);
    const skillTool = host.app().agent.tools.find((tool) => tool.name === "skill");
    assert.ok(skillTool);
    assert.ok(skillTool.description.includes("RESOURCE_DESCRIPTION_EDIT"));
    assert.ok(JSON.stringify(skillTool.parameters).includes("release-proof"));
    assert.ok(
      !systemParts(systemAt(state.contexts.at(-1).log.events)).some((part) => part.id === "skills"),
    );
    assert.ok(
      contentText(
        (
          await skillTool.execute(
            { name: "release-proof" },
            { signal: new AbortController().signal },
          )
        ).content,
      ).includes("Exact release-proof skill body."),
    );
    const discovered = state.discoveries.length;
    state.paths = [laterSkill];
    const task = host.app().agent.tools.find((tool) => tool.name === "task");
    await task.execute({ task: "childcatalog" }, { signal: new AbortController().signal });
    assert.equal(state.discoveries.length, discovered);
    const childSkills = state.requests.at(-1).tools.find((tool) => tool.name === "skill");
    assert.ok(childSkills.description.includes("RESOURCE_DESCRIPTION_EDIT"));
    assert.ok(JSON.stringify(childSkills.parameters).includes("release-proof"));
    assert.ok(!JSON.stringify(childSkills.parameters).includes("later-proof"));
    assert.ok(
      state.requests
        .at(-1)
        .messages.some(
          (message) =>
            message.role === "tool" &&
            message.name === "skill" &&
            contentText(message.content).includes("Exact release-proof skill body."),
        ),
    );
    assert.equal(network, 0);
    console.log(
      JSON.stringify({
        mode,
        firstRequestReady: true,
        otherInstructionsReadOnce: true,
        slashAndSources: true,
        savedSystemPreserved: true,
        reloadRemovesResources: true,
        toolAndChildCatalogFixed: true,
        networkRequests: 0,
      }),
    );
  } else {
    state.start = (ctx) => {
      const target = ctx.log.events.findIndex((event) => event.type === "session/start");
      changeContext(ctx.log, { type: "set-system", target, value: "User edited startup system." });
    };
    await start();
    await waitFor(() => Boolean(release), "discovery after failed earlier extension");
    const log = state.contexts[0].log;
    host.app().agent.enqueue("Paused resource-era input", { images: [testImage] });
    writeFileSync(join(root, "draft.png"), Buffer.from(testImage.data, "base64"));
    terminal.feed('\x1b[200~"draft.png"\x1b[201~');
    await waitFor(
      () => host.app().lines(90).join("\n").includes("1 image(s) attached"),
      "draft image attached",
    );
    host.app().setDraft("Latest draft during discovery");
    await host.app().submit("Latest draft during discovery");
    assert.equal(state.requests.length, 0);
    assert.equal(host.app().draft(), "Latest draft during discovery");
    terminal.feed("\x1b");
    await host.app().work.waitForIdle();
    assert.equal(state.discoveries[0].event.signal.aborted, true);
    release();
    await sleep(0);
    await sleep(0);
    assert.equal(systemText(systemAt(log.events)), "User edited startup system.");
    assert.ok(!(await resources()).includes("release-proof"));
    host.app().flushInputs();
    const saved = new SessionInputs(host.file(), true).read(log.events);
    assert.equal(saved.draft.text, "Latest draft during discovery");
    assert.equal(saved.draft.images[0].data, testImage.data);
    assert.equal(saved.pending[0].text, "Paused resource-era input");
    assert.equal(saved.pending[0].paused, true);
    assert.equal(saved.pending[0].images[0].data, testImage.data);
    await host.app().submit("Continue after canceled discovery");
    assert.equal(state.discoveries.length, 1);
    assert.equal(state.requests.length, 1);
    assert.equal(
      state.requests[0].messages.find((message) => message.role === "system").content,
      "User edited startup system.",
    );
    assert.ok(
      log.events.some(
        (event) =>
          event.type === "ext/event" &&
          JSON.stringify(event.payload).includes("Expected startup notice failure"),
      ),
    );
    assert.ok(
      log.events.some(
        (event) =>
          event.type === "ext/event" &&
          JSON.stringify(event.payload).includes("Expected discovery failure"),
      ),
    );
    await host.close();
    host = undefined;
    state.discover = async () => {};
    await start();
    await host.app().work.waitForIdle();
    assert.ok((await resources()).includes("release-proof"));
    assert.equal(
      systemText(systemAt(state.contexts.at(-1).log.events)),
      "User edited startup system.",
    );
    assert.equal(state.requests.length, 1);
    assert.equal(network, 0);
    console.log(
      JSON.stringify({
        mode,
        priorErrorsContinue: true,
        canceledLateResultsDiscarded: true,
        sameGenerationNotRetried: true,
        editedSystemPreserved: true,
        draftImagesAndPausedInputPreserved: true,
        networkRequests: 0,
      }),
    );
  }
} finally {
  if (host) await host.close();
  globalThis.fetch = originalFetch;
  delete globalThis[key];
}
