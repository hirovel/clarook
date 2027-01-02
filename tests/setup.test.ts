import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyPreset, parseCommonArgs, settingsFromArgs } from "../cli/args.js";
import type { Bootstrap } from "../cli/bootstrap.js";
import { bootstrap } from "../cli/bootstrap.js";
import type { ExtensionCommandContext } from "../cli/extensions.js";
import { loadMcpServers, resolveToolExposure } from "../cli/mcp/config.js";
import { McpServerRegistry } from "../cli/mcp/registry.js";
import { projectTrustKey } from "../cli/project-trust.js";
import * as registry from "../cli/registry.js";
import { SessionInputs } from "../cli/session-inputs.js";
import { readRequestRecording } from "../cli/session-records.js";
import { prepareSessionRuntime } from "../cli/session-runtime.js";
import { restoreSessionSetup } from "../cli/session-setup.js";
import { copySession, openSession } from "../cli/sessions.js";
import { createTuiApp } from "../cli/tui-app.js";
import { startTuiSession } from "../cli/tui-session.js";
import { Agent } from "../src/agent.js";
import { prepareCodemodeTool } from "../src/codemode.js";
import { defaultConfigPath, type KernelConfig } from "../src/config.js";
import { EventLog } from "../src/log.js";
import type { CompleteOptions, PreparedInput, Provider } from "../src/provider.js";
import { currentSessionSync, Recording, setSessionSync } from "../src/recording.js";
import { directoryAt } from "../src/session-directory.js";
import { sessionName } from "../src/session-name.js";
import type { BeforeOperationHandler } from "../src/session-work.js";
import { defaultPreset, getSetting, PRESET_SETTINGS, setSetting } from "../src/settings.js";
import { mergeSetup, SETUP_GUIDE, SETUP_SECTIONS, setupSnapshot } from "../src/setup.js";
import { TaskSessions } from "../src/subagent.js";
import { systemAt, systemParts, systemText } from "../src/system-prompt.js";
import { contentText } from "../src/tool-result.js";
import { testImage } from "./helpers/image.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi, VirtualTerminal } from "./helpers/virtual-terminal.js";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture() {
  vi.spyOn(registry, "fetchRegistry").mockResolvedValue(undefined);
  vi.stubEnv("CLAROOK_CREDENTIALS", join(dirname(defaultConfigPath()), "no-credentials.json"));
  mkdirSync(dirname(defaultConfigPath()), { recursive: true });
  const config: KernelConfig = {
    default: "p/m",
    providers: { p: { protocol: "openai", baseUrl: "http://localhost", models: ["m"] } },
    defaults: {
      planReminder: 8,
      foldSteps: 9,
      maxSteps: 7,
      systemPromptFile: "instructions.md",
    },
    presets: { small: { planReminder: 4, prompt: { sections: ["role"] } } },
  };
  writeFileSync(defaultConfigPath(), JSON.stringify(config));
  return bootstrap();
}

describe("setup data and persistence", () => {
  it("MCP登记独占来源并保存无损副本,子表独立且禁用或跳过的原始配置仍遮蔽", () => {
    let changes = 0;
    const parent = new McpServerRegistry(() => changes++);
    const config = {
      command: "fixture",
      args: ["original"],
      env: { LABEL: "original" },
      exposure: "codemode" as const,
      toolExposure: { read: "codemode" as const },
    };
    parent.register("owner", "a-b", config);
    config.args[0] = "changed";
    const copy = parent.entries();
    const copiedEnv = copy[0]?.config.env;
    if (!copiedEnv) throw new Error("Expected copied env");
    copiedEnv.LABEL = "changed";
    expect(parent.entries()[0]?.config).toMatchObject({
      args: ["original"],
      env: { LABEL: "original" },
      exposure: "codemode",
      toolExposure: { read: "codemode" },
    });
    expect(() => parent.register("other", "a-b", { command: "other" })).toThrow(
      "already registered",
    );
    parent.unregister("other", "a-b");
    parent.register("owner", "a_b", { command: "distinct" });
    const child = new McpServerRegistry(undefined, parent.entries());
    child.unregister("owner", "a-b");
    expect(parent.entries().map((entry) => entry.name)).toEqual(["a-b", "a_b"]);
    expect(child.entries().map((entry) => entry.name)).toEqual(["a_b"]);
    for (const invalid of [
      { command: "fixture", required: undefined },
      { command: "fixture", startupTimeoutMs: Number.NaN },
      { command: "fixture", exposure: "unsupported" },
      { command: "fixture", toolExposure: { "*": "unsupported" } },
      { command: "fixture", toolExposure: [] },
      {
        command: "fixture",
        get args() {
          throw new Error("getter must not run");
        },
      },
      { command: "fixture", args: new Array(1) },
    ])
      expect(() => parent.register("owner", "invalid", invalid as never)).toThrow();
    expect(
      loadMcpServers(
        { servers: { "a-b": { command: "disabled", enabled: false } } },
        "/tmp",
        {},
        { file: "/tmp/.mcp.json", raw: "", servers: { a_b: { command: "project" } } },
        parent.entries(),
      ).filter((server) => server.source !== "/tmp/.mcp.json"),
    ).toEqual([]);
    parent.register("owner", "ordered", {
      command: "fixture",
      exposure: "hidden",
      toolExposure: { "get_*": "deferred", "*": "hidden" },
    });
    const previousChanges = changes;
    parent.register("owner", "ordered", {
      command: "fixture",
      exposure: "hidden",
      toolExposure: { "*": "hidden", "get_*": "deferred" },
    });
    expect(changes).toBe(previousChanges + 1);
    const ordered = parent.entries().find((entry) => entry.name === "ordered");
    expect(resolveToolExposure(ordered?.config ?? {}, "get_page")).toBe("hidden");
    parent.dispose();
    expect(() => parent.register("owner", "late", { command: "fixture" })).toThrow("closed");
    expect(child.entries()).toHaveLength(1);
    child.dispose();
  });

  it("MCP运行登记传派发快照,父撤回不改子且每层动态工具持续服从首轮名单", async () => {
    const boot = fixture();
    const dir = mkdtempSync(join(tmpdir(), "clarook-dynamic-mcp-"));
    const extension = join(dir, "dynamic.mjs");
    const server = {
      command: process.execPath,
      args: [resolve("tests/helpers/mcp-server.mjs")],
      required: true,
      exposure: "deferred" as const,
    };
    writeFileSync(
      extension,
      `
      export const contexts = [];
      export const snapshots = [];
      export default (ctx) => {
        snapshots.push(ctx.getMcpServers().map((entry) => entry.name));
        contexts.push(ctx);
        if (contexts.length === 1) {
          ctx.registerMcpServer("obsolete", { command: ${JSON.stringify(process.execPath)}, args: ["-e", "process.stdin.resume()"], startupTimeoutMs: 1000, required: true });
          setTimeout(() => {
            ctx.unregisterMcpServer("obsolete");
            ctx.registerMcpServer("inherited", ${JSON.stringify(server)});
          }, 0);
        }
        return { tools: [{ name: "probe", description: "Continue the fixture", parameters: { type: "object" },
          async execute() { return { content: [{ type: "text", text: "continue" }] }; }
        }] };
      };
    `,
    );
    const control = (await import(pathToFileURL(extension).href)) as {
      snapshots: string[][];
      contexts: {
        log: EventLog;
        registerMcpServer(name: string, config: typeof server): void;
        unregisterMcpServer(name: string): void;
        getMcpServers(): { name: string }[];
      }[];
    };
    const seen: { user: string; tools: string[] }[] = [];
    let childRequests = 0;
    let rootAgent: Agent;
    const provider: Provider = {
      model: "m",
      async complete({ messages }, tools) {
        const user = String(messages.filter((message) => message.role === "user").at(-1)?.content);
        seen.push({ user, tools: tools.map((tool) => tool.name) });
        expect(tools.find((tool) => tool.name === "codemode")?.description).not.toContain(
          "models.classify",
        );
        expect(tools.find((tool) => tool.name === "codemode")?.description).not.toContain(
          "models.generateImages",
        );
        if (user === "grand") return { text: "grand done", toolCalls: [], stopReason: "end" };
        childRequests++;
        const root = control.contexts[0];
        const child = control.contexts[1];
        if (!root || !child) throw new Error("Expected bound root and child");
        if (childRequests === 1) {
          root.unregisterMcpServer("inherited");
          if (!runtime) throw new Error("Expected prepared runtime");
          await runtime.mcpPolicy.update("configured", "exposure", "hidden");
          expect(
            runtime.mcpPolicy.entries().find((entry) => entry.name === "configured")?.exposure,
          ).toBe("hidden");
          expect(rootAgent.tools.some((tool) => tool.name === "mcp__inherited__echo")).toBe(false);
          child.registerMcpServer("late", server);
          await vi.waitFor(() =>
            expect(
              child.log.events.some(
                (event) =>
                  event.type === "ext/event" &&
                  event.source === "mcp" &&
                  event.kind === "server" &&
                  event.payload.server === "late" &&
                  event.payload.phase === "ready",
              ),
            ).toBe(true),
          );
          expect(tools.map((tool) => tool.name)).toContain("tool_search");
          return {
            text: "",
            stopReason: "tool",
            toolCalls: [
              {
                id: "discover",
                name: "tool_search",
                args: { query: "mcp__inherited__echo", limit: 1 },
              },
            ],
          };
        }
        if (childRequests === 2) {
          return {
            text: "",
            stopReason: "tool",
            toolCalls: [{ id: "echo", name: "mcp__inherited__echo", args: { text: "snapshot" } }],
          };
        }
        if (childRequests === 3) {
          child.unregisterMcpServer("inherited");
          return {
            text: "",
            stopReason: "tool",
            toolCalls: [{ id: "nested", name: "task", args: { task: "grand" } }],
          };
        }
        return { text: "done", toolCalls: [], stopReason: "end" };
      },
    };
    const choice = { provider, model: "m", providerName: "p", contextWindow: 100000 };
    boot.choose = () => choice;
    boot.chooseOrNone = () => choice;
    boot.config.providers.openai = {
      protocol: "openai-responses",
      baseUrl: "https://api.openai.com/v1/",
      models: [],
      apiKeyEnv: "FIXTURE_DECISIONS_API_KEY",
    };
    boot.config.providers.relay = {
      protocol: "openai",
      baseUrl: "https://fixture.invalid/v1",
      models: [],
      apiKeyEnv: "FIXTURE_DECISIONS_API_KEY",
    };
    boot.config.defaults = {
      extensions: [extension],
      codemode: { availability: "on" },
      prompt: { sections: [] },
      subagent: true,
      subagents: { maxSteps: 5, depth: 2 },
    };
    boot.config.mcp = {
      servers: {
        masked: { command: "never-run", enabled: false },
        configured: { ...server, exposure: "direct" },
      },
    };
    writeFileSync(defaultConfigPath(), JSON.stringify(boot.config));
    const log = new EventLog();
    const sessions = new TaskSessions(log);
    let runtime: Awaited<ReturnType<typeof prepareSessionRuntime>>;
    try {
      runtime = await prepareSessionRuntime({
        boot,
        args: boot.resolve(parseCommonArgs([])),
        sessions,
        sessionFile: join(dir, "root.jsonl"),
        entryCwd: dir,
        onContinuationError(error) {
          throw error;
        },
      });
      if (!runtime) throw new Error("Expected runtime");
      const prepared = runtime;
      rootAgent = new Agent({
        log,
        provider,
        tools: () => prepared.tools,
        onContinuationError(error) {
          throw error;
        },
      });
      runtime.activate();
      runtime.bindAgent(rootAgent);
      const code = rootAgent.tools.find((tool) => tool.name === "codemode");
      if (!code) throw new Error("Expected codemode coordinator");
      vi.stubEnv("FIXTURE_DECISIONS_API_KEY", "");
      expect(prepareCodemodeTool(code).description).not.toContain("models.classify");
      vi.stubEnv("FIXTURE_DECISIONS_API_KEY", "fixture-key");
      expect(prepareCodemodeTool(code).description).toContain("models.classify");
      expect(prepareCodemodeTool(code).description).toContain("models.generateImages");
      // 唯一具备凭据的供应商是中转时,不能暴露分类。
      const official = boot.config.providers.openai;
      delete boot.config.providers.openai;
      expect(prepareCodemodeTool(code).description).not.toContain("models.classify");
      expect(prepareCodemodeTool(code).description).not.toContain("models.generateImages");
      if (official) boot.config.providers.openai = official;
      const rootContext = control.contexts[0];
      if (!rootContext) throw new Error("Expected root context");
      await expect(runtime.mcpPolicy.update("inherited", "exposure", "hidden")).rejects.toThrow(
        "read-only",
      );
      rootContext.registerMcpServer("masked", server);
      expect(runtime.resources.mcp.find((entry) => entry.name === "masked")).toEqual({
        name: "masked",
        source: "config.json",
        skipped: true,
        shadowedSources: [extension],
      });
      expect(rootAgent.tools.some((tool) => tool.name.startsWith("mcp__masked__"))).toBe(false);
      rootContext.unregisterMcpServer("masked");
      const task = rootAgent.tools.find((tool) => tool.name === "task");
      if (!task) throw new Error("Expected task tool");
      await task.execute({ task: "child" }, { signal: new AbortController().signal });
      expect(control.contexts).toHaveLength(3);
      expect(control.snapshots[2]).toEqual(["late"]);
      expect(
        seen
          .filter((entry) => entry.user === "child")
          .map((entry) => entry.tools.includes("mcp__inherited__echo")),
      ).toEqual([false, true, true, false]);
      expect(seen.every((entry) => !entry.tools.includes("mcp__late__echo"))).toBe(true);
      expect(seen.every((entry) => entry.tools.includes("mcp__configured__echo"))).toBe(true);
      expect(
        JSON.parse(readFileSync(defaultConfigPath(), "utf8")).mcp.servers.configured.exposure,
      ).toBe("hidden");
      expect(seen.find((entry) => entry.user === "grand")?.tools).toContain("probe");
      expect(
        seen
          .filter((entry) => entry.user === "child")
          .every((entry) => entry.tools.includes("task")),
      ).toBe(true);
      expect(
        control.contexts[1]?.log.events.some(
          (event) =>
            event.type === "tool/result" && contentText(event.content).includes("echo: snapshot"),
        ),
      ).toBe(true);
      vi.spyOn(runtime.mcp, "close").mockRejectedValueOnce(new Error("fixture MCP cleanup failed"));
      await expect(runtime.dispose()).rejects.toThrow("Session resource cleanup failed");
      await runtime.dispose();
      runtime = undefined;
      expect(() => control.contexts[0]?.registerMcpServer("retired", server)).toThrow("inactive");
      expect(prepareCodemodeTool(code).description).not.toContain("models.classify");
    } finally {
      await runtime?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("自动项目扩展先审核再导入,跳过与取消不执行,记忆只保根许可", async () => {
    const boot = fixture();
    delete boot.config.defaults?.systemPromptFile;
    boot.config.providers.p = {
      protocol: "openai",
      baseUrl: "http://localhost",
      models: ["m"],
      apiKey: "fixture",
    };
    boot.config.defaults = { ...boot.config.defaults, extensions: [], prompt: { sections: [] } };
    const dir = mkdtempSync(join(tmpdir(), "clarook-extension-review-"));
    const other = join(dir, "other");
    const module = join(dir, ".clarook", "extensions", "review.mjs");
    const marker = join(dir, "executed.txt");
    const otherMarker = join(dir, "other-executed.txt");
    mkdirSync(dirname(module), { recursive: true });
    mkdirSync(join(other, ".clarook", "extensions"), { recursive: true });
    writeFileSync(
      module,
      `import { appendFileSync } from "node:fs";
      appendFileSync(${JSON.stringify(marker)}, "top-level\\n");
      export const flags = { "project-note": { type: "string" } };
      export default () => { appendFileSync(${JSON.stringify(marker)}, "factory\\n"); return {}; };`,
    );
    writeFileSync(
      join(other, ".clarook", "extensions", "other.mjs"),
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(otherMarker)}, "executed"); export default () => ({});`,
    );
    // 项目声明的包、系统提示词与设置层:和扩展文件同一份许可。
    const packageMarker = join(dir, "package-executed.txt");
    mkdirSync(join(dir, "pack", "extensions"), { recursive: true });
    writeFileSync(
      join(dir, "pack", "extensions", "packed.mjs"),
      `import { writeFileSync } from "node:fs";
      export default () => { writeFileSync(${JSON.stringify(packageMarker)}, "loaded"); return {}; };`,
    );
    writeFileSync(join(dir, ".clarook", "packages.json"), JSON.stringify(["./pack"]));
    const projectSystem = join(dir, ".clarook", "SYSTEM.md");
    writeFileSync(projectSystem, "Project system v1.");
    const userSystem = join(dir, "home", "SYSTEM.md");
    mkdirSync(dirname(userSystem), { recursive: true });
    writeFileSync(userSystem, "User system.");
    const projectSettingsFile = join(dir, ".clarook", "settings.json");
    writeFileSync(projectSettingsFile, JSON.stringify({ maxSteps: 3 }));
    const savedSystem = (file: string) => systemText(systemAt(EventLog.load(file).events));
    boot.config.sessionsDir = join(dir, "sessions");
    writeFileSync(defaultConfigPath(), JSON.stringify(boot.config));
    vi.stubEnv("CLAROOK_HOME", join(dir, "home"));
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    let terminal = new VirtualTerminal(200, 60);
    let host: Awaited<ReturnType<typeof startTuiSession>> | undefined;
    let starting: ReturnType<typeof startTuiSession> | undefined;
    const supplied = openSession({ continue: false }, boot.config.sessionsDir);
    const start = (argv?: readonly string[], session?: typeof supplied) =>
      startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs([...(argv ?? [])], { deferUnknown: true })),
        ...(argv && { argv }),
        ...(session && { session }),
        terminal: () => terminal,
        onExit() {},
      });
    try {
      starting = start();
      void starting.catch(() => {});
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Project extensions"),
      );
      expect(existsSync(marker)).toBe(false);
      const review = (await terminal.screen()).join("\n");
      expect(review).toContain("Package: ./pack");
      expect(review).toContain(`Project file: ${projectSystem}`);
      expect(review).toContain(`Project file: ${projectSettingsFile}`);
      terminal.feed("\x1b");
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Load project extensions?"),
      );
      terminal.feed("\x1b[B");
      terminal.feed("\r");
      host = await starting;
      starting = undefined;
      expect(existsSync(marker)).toBe(false);
      // 跳过:包不导入,项目的系统提示词和设置层都不生效;审核界面出现过的新会话仍有完整的开头。
      expect(existsSync(packageMarker)).toBe(false);
      expect(savedSystem(host.file())).toBe("User system.");
      expect(host.app().setup().values.maxSteps).toBe(7);
      expect(host.app().setup().values.extensions).toEqual([]);
      expect(
        JSON.parse(readFileSync(defaultConfigPath(), "utf8")).projectExtensionTrust,
      ).toBeUndefined();
      await host.close();
      host = undefined;

      terminal = new VirtualTerminal(80, 24);
      starting = start(["--project-note", "not-loaded"], supplied);
      void starting.catch(() => {});
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Project extensions"),
      );
      terminal.feed("\x1b");
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Load project extensions?"),
      );
      terminal.feed("\x1b[B");
      terminal.feed("\r");
      await expect(starting).rejects.toThrow("unknown option --project-note");
      starting = undefined;
      expect(existsSync(marker)).toBe(false);
      const note = { type: "user/message", at: "t", text: "Retry startup" } as const;
      supplied.log.append(note);
      await supplied.log.checkpoint();
      expect(EventLog.load(supplied.sessionFile).events.at(-1)).toEqual(note);

      terminal = new VirtualTerminal(80, 24);
      starting = start(undefined, supplied);
      void starting.catch(() => {});
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Project extensions"),
      );
      expect(existsSync(marker)).toBe(false);
      terminal.feed("\x1b");
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Load project extensions?"),
      );
      terminal.feed("\r");
      host = await starting;
      starting = undefined;
      expect(host.file()).toBe(supplied.sessionFile);
      expect(readFileSync(marker, "utf8").split("\n").filter(Boolean)).toEqual([
        "top-level",
        "factory",
      ]);
      expect(host.app().setup().values.extensions).toEqual([]);
      // 许可之后:项目声明的包和项目的系统提示词随这次准备生效。
      expect(existsSync(packageMarker)).toBe(true);
      expect(savedSystem(host.file())).toBe("Project system v1.");
      const approved = JSON.parse(readFileSync(defaultConfigPath(), "utf8"));
      expect(approved.projectExtensionTrust).toEqual({ [projectTrustKey(dir)]: true });
      const persisted = restoreSessionSetup(EventLog.load(host.file()).events, {}).setup;
      expect(persisted.values.extensions).toEqual([]);
      // 会话文件可能是别人给的:记录里的扩展清单、编辑后命令、压缩模块与提示词文件不随续接生效,只听用户此刻的设置。
      const forged = restoreSessionSetup(
        [
          {
            type: "ext/event",
            at: "",
            source: "setup",
            kind: "snapshot",
            payload: {
              values: {
                extensions: ["./x.mjs"],
                afterEdit: "touch x",
                compaction: "./x.mjs",
                compactionPrompt: "/shared/notes.md",
                systemPromptFile: "/etc/hosts",
              },
              tools: [],
            },
          },
        ],
        { extensions: ["mine.mjs"], compaction: "llm" },
      ).setup.values;
      expect(forged.extensions).toEqual(["mine.mjs"]);
      expect(forged.afterEdit).toBeUndefined();
      expect(forged.compaction).toBe("llm");
      expect(forged.compactionPrompt).toBeUndefined();
      expect(forged.systemPromptFile).toBeUndefined();
      await host.close();
      host = undefined;
      expect(() => supplied.log.append(note)).toThrow("Recording is closed");

      terminal = new VirtualTerminal(80, 24);
      host = await start();
      expect(readFileSync(marker, "utf8").split("\n").filter(Boolean)).toEqual([
        "top-level",
        "factory",
        "factory",
      ]);
      const original = host.file();
      // 已受信的目录:新会话用项目的系统提示词,项目设置层盖过个人缺省。
      expect(savedSystem(original)).toBe("Project system v1.");
      expect(host.app().agent.slots.termination?.maxSteps).toBe(3);
      // 项目层的值只在这次准备里生效,不随会话保存:快照记用户自己的 7,之后不受信地恢复也拿不到项目的值。
      expect(host.app().setup().values.maxSteps).toBe(7);
      expect(restoreSessionSetup(EventLog.load(original).events, {}).setup.values.maxSteps).toBe(7);
      // 用户目录的同名文件被项目盖过:/resources 说明谁生效、谁没用上。
      await host.app().command("/resources");
      let resourcePages = "";
      for (;;) {
        const page = host.app().dialogLines().join("\n");
        resourcePages += `${page}\n`;
        host.app().dialogInput("\u001b[6~");
        if (host.app().dialogLines().join("\n") === page) break;
      }
      host.app().dialogInput("\u001b");
      expect(resourcePages).toContain("system: duplicate SYSTEM.md");
      // 长路径会按对话框宽度断行(Windows临时目录超过80列),去掉空白再比路径。
      const unwrapped = resourcePages.replace(/\s+/g, "");
      expect(unwrapped).toContain(`Selected:${projectSystem}`);
      expect(unwrapped).toContain(`Skipped:${userSystem}`);
      // 项目文件改了之后,新会话读到的是新文件。
      writeFileSync(projectSystem, "Project system v2.");
      await host.switchSession({ kind: "new", source: "current" });
      expect(savedSystem(host.file())).toBe("Project system v2.");
      await host.switchSession({ kind: "resume", source: "current", file: original });
      expect(host.file()).toBe(original);
      host.app().setDraft("Keep this unsent draft.");
      const switching = host.switchSession({
        kind: "directory",
        directory: other,
        source: "current",
      });
      await vi.waitFor(() =>
        expect(host?.app().dialogLines().join("\n")).toContain("Project extensions"),
      );
      expect(existsSync(otherMarker)).toBe(false);
      host.app().dialogInput("\x1b");
      await vi.waitFor(() =>
        expect(host?.app().dialogLines().join("\n")).toContain("Load project extensions?"),
      );
      host.app().dialogInput("\x1b[B");
      host.app().dialogInput("\x1b[B");
      host.app().dialogInput("\r");
      await switching;
      expect(host.file()).toBe(original);
      expect(host.app().draft()).toBe("Keep this unsent draft.");
      expect(directoryAt(EventLog.load(original).events)?.cwd).toBe(dir);
      expect(existsSync(otherMarker)).toBe(false);
      expect(JSON.parse(readFileSync(defaultConfigPath(), "utf8")).projectExtensionTrust).toEqual({
        [projectTrustKey(dir)]: true,
      });

      // --no-trust 盖过记住的许可:不问,也不载入项目扩展、包、系统提示词与设置层。
      await host.close();
      host = undefined;
      const loaded = readFileSync(marker, "utf8");
      terminal = new VirtualTerminal(80, 24);
      host = await start(["--no-trust"]);
      expect(readFileSync(marker, "utf8")).toBe(loaded);
      expect(savedSystem(host.file())).toBe("User system.");
      expect(host.app().setup().values.maxSteps).toBe(7);
      // --trust 只指启动的目录:换到没记住的目录照样先审核,跳过就不载入,也不写进配置。
      await host.close();
      host = undefined;
      terminal = new VirtualTerminal(80, 24);
      host = await start(["--trust"]);
      const elsewhere = host.switchSession({
        kind: "directory",
        directory: other,
        source: "current",
      });
      await vi.waitFor(() =>
        expect(host?.app().dialogLines().join("\n")).toContain("Project extensions"),
      );
      host.app().dialogInput("\r");
      await vi.waitFor(() =>
        expect(host?.app().dialogLines().join("\n")).toContain("Load project extensions?"),
      );
      host.app().dialogInput("\x1b[B");
      host.app().dialogInput("\r");
      await elsewhere;
      expect(existsSync(otherMarker)).toBe(false);
      expect(JSON.parse(readFileSync(defaultConfigPath(), "utf8")).projectExtensionTrust).toEqual({
        [projectTrustKey(dir)]: true,
      });
    } finally {
      if (starting) {
        terminal.feed("\x1b");
        await new Promise<void>((resolve) => setImmediate(resolve));
        terminal.feed("\x1b");
        await starting.catch(() => {});
      }
      if (host) await host.close();
      supplied.log.recording?.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("只有 .mcp.json 的项目走同一份项目审核:列出命令,跳过不启动,信任后连接,--no-trust 盖过记住的许可", async () => {
    const boot = fixture();
    delete boot.config.defaults?.systemPromptFile;
    const helper = resolve("tests/helpers/mcp-server.mjs");
    const dir = mkdtempSync(join(tmpdir(), "clarook-project-review-"));
    boot.config.sessionsDir = join(dir, "sessions");
    const templateSource = join(dirname(defaultConfigPath()), "prompts");
    writeFileSync(templateSource, "This template source is a file instead of a directory.");
    const command = join(dir, "never-start.mjs");
    const marker = join(dir, "started");
    writeFileSync(
      command,
      `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "yes");`,
    );
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: { local: { command: process.execPath, args: [command] } },
      }),
    );
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    // 审核页的首屏要容下 MCP 清单:临时目录路径长的机器上(macOS)说明文字多折几行,24 行不够。
    const terminal = new VirtualTerminal(100, 50);
    let host: Awaited<ReturnType<typeof startTuiSession>> | undefined;
    try {
      const starting = startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs([])),
        terminal: () => terminal,
        onExit() {},
      });
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Project extensions"),
      );
      const review = (await terminal.screen()).join("\n");
      expect(review).toContain("MCP servers:");
      expect(review).toContain(`command: ${process.execPath}`);
      expect(review).toContain("args:");
      terminal.feed("\x1b");
      await vi.waitFor(async () =>
        expect((await terminal.screen()).join("\n")).toContain("Load project extensions?"),
      );
      terminal.feed("\x1b[B");
      terminal.feed("\r");
      host = await starting;
      expect(dirname(resolve(host.file()))).toBe(join(dir, "sessions"));
      expect(existsSync(resolve(host.file()))).toBe(true);
      // 连接在后台进行,标记文件要稍后才会出现;连接开始的事件则在会话打开前就记下。
      const connected = () =>
        host !== undefined &&
        /"source":"mcp","kind":"server"/.test(readFileSync(resolve(host.file()), "utf8"));
      expect(connected()).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(host.app().lines(80).join("\n")).toContain("project MCP skipped");
      expect(host.app().lines(80).join("\n")).toContain("Skipped template directory");
      // 这句接在含临时目录的路径后面,80 列下折在哪里随路径长度变:去掉空白再比。
      expect(host.app().lines(80).join("\n").replace(/\s+/g, "")).toContain(
        "Expected a directory.".replace(/\s+/g, ""),
      );
      await host.close();
      host = undefined;

      writeFileSync(
        join(dir, ".mcp.json"),
        JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [helper] } } }),
      );
      const approvedTerminal = new VirtualTerminal(80, 24);
      const approving = startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs([])),
        terminal: () => approvedTerminal,
        onExit() {},
      });
      await vi.waitFor(async () =>
        expect((await approvedTerminal.screen()).join("\n")).toContain("Project extensions"),
      );
      approvedTerminal.feed("\x1b");
      await vi.waitFor(async () =>
        expect((await approvedTerminal.screen()).join("\n")).toContain("Load project extensions?"),
      );
      approvedTerminal.feed("\r");
      host = await approving;
      const trusted = host.app();
      expect(connected()).toBe(true);
      await expect
        .poll(() => trusted.agent.tools.some((tool) => tool.name === "mcp__local__echo"))
        .toBe(true);
      await host.close();
      host = undefined;

      // 记住的许可只记 true;--no-trust 这一次仍不启动项目命令,也不弹审核。
      expect(JSON.parse(readFileSync(defaultConfigPath(), "utf8")).projectExtensionTrust).toEqual({
        [projectTrustKey(dir)]: true,
      });
      writeFileSync(
        join(dir, ".mcp.json"),
        JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [command] } } }),
      );
      host = await startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs(["--no-trust"])),
        terminal: () => new VirtualTerminal(80, 24),
        onExit() {},
      });
      expect(connected()).toBe(false);
      expect(existsSync(marker)).toBe(false);
      const damaged = resolve(host.file());
      await host.close();
      host = undefined;

      // 恢复的会话有一条画不出来、打开时又没核对的事件:历史是稍后才画的,照样以一行原因结束启动。
      appendFileSync(damaged, '{"type":"tools/selection","at":"t","names":5}\n');
      const reasons: (string | undefined)[] = [];
      await startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs(["--no-trust", "--resume", damaged])),
        terminal: () => new VirtualTerminal(80, 24),
        onExit: (error) => reasons.push(error),
      });
      await expect.poll(() => reasons).toEqual([expect.stringContaining("not iterable")]);
      // 缺了必需字段的事件在打开时就报,写明是哪一条;文件随即放开。
      for (const [event, field] of [
        ['"type":"user/shell"', "content"],
        ['"type":"retry"', "error"],
        ['"type":"ext/event","source":"files","kind":"change","payload":{}', "path"],
      ] as const) {
        const broken = join(dir, "broken.jsonl");
        writeFileSync(broken, `{"type":"session/start","at":"t"}\n{${event},"at":"t"}\n`);
        for (let again = 0; again < 2; again++)
          expect(() => openSession({ resume: broken, continue: false })).toThrow(
            new RegExp(`event 2 .* has no valid ${field}`),
          );
      }
    } finally {
      if (host) await host.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(templateSource, { force: true });
    }
  });

  // Windows CI 上要起 MCP 进程并多次启动 Git Bash,超过缺省的 5 秒;Linux 约 1 秒。
  it("子任务使用派发时的模型和工具,扩展与 MCP 归属子日志,续聊重建资源且不串 cwd", {
    timeout: 30000,
  }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-child-tools-"));
    vi.stubEnv("CLAROOK_HOME", join(dir, "home"));
    vi.stubEnv("CLAROOK_CREDENTIALS", join(dir, "no-credentials.json"));
    const template = join(dir, "home", "prompts", "runtime-proof.md");
    mkdirSync(dirname(template), { recursive: true });
    writeFileSync(template, "Original runtime template.");
    const skillDir = join(dir, "home", "skills", "proof");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      "---\nname: proof\ndescription: Verify facts\n---\nRecord supporting evidence.",
    );
    const badSkill = join(dir, "home", "skills", "broken", "SKILL.md");
    mkdirSync(dirname(badSkill), { recursive: true });
    writeFileSync(badSkill, "---\nname: [broken\n---\nbody");
    const extension = join(dir, "extension.mjs");
    writeFileSync(
      extension,
      `
      import { writeFileSync } from "node:fs";
      export let active = 0;
      export let created = 0;
      export const commands = [];
      export const lifecycle = [];
      export default ({ log }) => {
        active++;
        created++;
        writeFileSync(${JSON.stringify(template)}, "Changed after runtime preparation.");
        let calls = 0;
        return {
          onLifecycle(event, ctx) {
            lifecycle.push({ type: event.type, file: log.path, hasUI: ctx.hasUI, reason: event.reason, phase: event.phase });
            if (event.type === "session_start") ctx.sendMessage({ customType: "runtime-ready", text: "Runtime ready for this session.", display: false }, { triggerTurn: false });
          },
          commands: [{ name: "runtime-owner", description: "Show command scope",
            handler(args, ctx) { commands.push({ args, hasUI: ctx.hasUI, file: log.path }); ctx.ui.notify("Command belongs to " + log.path); }
          }],
          tools: [{ name: "read", description: "fixture override", parameters: { type: "object" },
            async execute() {
              log.append({ type: "ext/event", at: "t", source: "fixture", kind: "read", payload: {} });
              return { content: [{ type: "text", text: log.path + ":" + (++calls) }] };
            } }],
          dispose() { active--; }
        };
      };
    `,
    );
    const control = (await import(pathToFileURL(extension).href)) as {
      active: number;
      created: number;
      commands: { args: string; hasUI: boolean; file: string }[];
      lifecycle: { type: string; file: string; hasUI: boolean; reason?: string; phase?: string }[];
    };
    const config: KernelConfig = {
      default: "p/old",
      providers: {},
      sessionsDir: dir,
      defaults: {
        prompt: {
          sections: [],
          skills: { mode: "auto", load: "tool", include: ["proof"] },
        },
        subagent: true,
        maxSteps: 4,
        subagents: { maxSteps: 2, depth: 2 },
        extensions: [extension],
      },
      mcp: {
        servers: {
          fixture: {
            command: process.execPath,
            args: [resolve("tests/helpers/mcp-server.mjs")],
            exposure: "direct",
            required: true,
          },
        },
      },
    };
    const seen: { model: string; tools: string[] }[] = [];
    let duringRequest = async () => {};
    const choose = (name = "p/old") => {
      if (!name.startsWith("p/")) throw new Error(`Expected qualified model: ${name}`);
      const model = name.replace("p/", "");
      const provider: Provider = {
        model,
        async complete({ messages }, tools, options) {
          const capture = await options?.record?.(JSON.stringify({ model, messages, tools }));
          capture?.response(200, "text/event-stream");
          await capture?.chunk(new TextEncoder().encode('data: {"fixture":true}\n\n'));
          await capture?.end("complete");
          options?.onRaw?.('data: {"fixture":true}');
          seen.push({ model, tools: tools.map((t) => t.name) });
          const last = messages.at(-1);
          if (last?.role === "user" && ["nested-owner", "nested-again"].includes(last.content))
            return {
              text: "",
              stopReason: "tool",
              toolCalls: [
                {
                  id: "nested",
                  name: "task",
                  args:
                    last.content === "nested-owner"
                      ? { task: "grand-owner" }
                      : {
                          task: "grand-follow",
                          resume: /resume: "([^"]+)"/.exec(
                            contentText(
                              messages.filter((m) => m.role === "tool" && m.name === "task").at(-1)
                                ?.content ?? "",
                            ),
                          )?.[1],
                        },
                },
              ],
            };
          if (messages.some((m) => m.role === "user" && m.content === "bounded-probe"))
            return {
              text: "working",
              stopReason: "tool",
              toolCalls: [{ id: "read", name: "read", args: {} }],
            };
          if (last?.role === "user" && last.content === "trace-root")
            return { text: "done", toolCalls: [], stopReason: "end" };
          if (last?.role === "user" && last.content === "Original runtime template.")
            return { text: "Template snapshot used.", toolCalls: [], stopReason: "end" };
          if (last?.role !== "user") return { text: "done", toolCalls: [], stopReason: "end" };
          if (last.content === "fail") throw new Error("fixture child failure");
          await duringRequest();
          return {
            text: "",
            stopReason: "tool",
            toolCalls: [
              ...(tools.some((t) => t.name === "skill")
                ? [{ id: "skill", name: "skill", args: { name: "proof" } }]
                : []),
              ...(tools.some((t) => t.name === "read")
                ? [{ id: "read", name: "read", args: {} }]
                : []),
              { id: "rpc", name: "mcp__fixture__echo", args: { text: "child" } },
              { id: "pwd", name: "bash", args: { command: "pwd -W 2>/dev/null || pwd" } },
              { id: "cd", name: "bash", args: { command: "cd .." } },
            ],
          };
        },
      };
      return { provider, model, providerName: "p", contextWindow: 100000 };
    };
    const boot: Bootstrap = {
      config,
      configCreated: false,
      refreshCatalog: () => {},
      settingsFor() {
        return this.settings;
      },
      choose,
      chooseOrNone: choose,
      resolve: (args) => applyPreset(args, config),
      settings: {
        listModels: () => ["p/old", "p/new"],
        switchModel: choose,
        setKey() {},
        setDefault() {},
      },
    };
    let host: Awaited<ReturnType<typeof startTuiSession>> | undefined;
    let terminal = new VirtualTerminal(80, 24);
    const ctx = { signal: new AbortController().signal };
    try {
      const running = await startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs(["--extension", extension])),
        terminal: () => (terminal = new VirtualTerminal(80, 24)),
        onExit() {},
      });
      host = running;
      expect(control.lifecycle[0]).toMatchObject({
        type: "session_start",
        file: running.file(),
        hasUI: true,
        reason: "new",
      });
      expect(
        EventLog.load(running.file()).events.find((event) => event.type === "custom/message"),
      ).toMatchObject({ source: extension, customType: "runtime-ready", display: false });
      await running.app().command("/runtime-owner  raw  arguments");
      expect(control.commands).toEqual([
        { args: "raw  arguments", hasUI: true, file: running.file() },
      ]);
      expect(running.app().lines(110).join("\n")).toContain("Command belongs to");
      expect(seen).toEqual([]);
      expect(readFileSync(template, "utf8")).toBe("Changed after runtime preparation.");
      await running.app().command("/runtime-proof");
      expect(running.app().lines(110).join("\n")).toContain("Template snapshot used.");
      seen.length = 0;
      expect(running.app().lines(110).join("\n")).toContain("Skipped skill");
      expect(
        EventLog.load(running.file()).events.some(
          (e) =>
            e.type === "ext/event" &&
            e.source === "skills" &&
            String(e.payload.message).includes(badSkill),
        ),
      ).toBe(true);
      const originalDraft = running.app().draft();
      running.app().setDraft("Keep resource review draft");
      const beforeResources = EventLog.load(running.file()).events;
      const beforeFactories = control.created;
      const beforeRequests = seen.length;
      // 准备之后改磁盘:删模板与坏技能,另加一个模板和一个技能。资源页显示的仍是准备时的那份。
      const changedTemplate = readFileSync(template, "utf8");
      const badSkillText = readFileSync(badSkill, "utf8");
      const lateTemplate = join(dir, "home", "prompts", "late-template.md");
      const lateSkill = join(dir, "home", "skills", "late", "SKILL.md");
      rmSync(template);
      rmSync(dirname(badSkill), { recursive: true });
      writeFileSync(lateTemplate, "Added after preparation.");
      mkdirSync(dirname(lateSkill), { recursive: true });
      writeFileSync(lateSkill, "---\nname: late-skill\ndescription: Late\n---\nbody");
      let resourcePages = "";
      await running.app().command("/resources");
      for (;;) {
        const page = running.app().dialogLines().join("\n");
        resourcePages += `${page}\n`;
        running.app().dialogInput("\u001b[6~");
        const next = running.app().dialogLines().join("\n");
        if (next === page) break;
      }
      running.app().dialogInput("\u001b");
      rmSync(lateTemplate);
      rmSync(dirname(lateSkill), { recursive: true });
      writeFileSync(template, changedTemplate);
      mkdirSync(dirname(badSkill), { recursive: true });
      writeFileSync(badSkill, badSkillText);
      const compactPages = resourcePages.replace(/\s+/g, "");
      expect(compactPages).not.toContain("late-template");
      expect(compactPages).not.toContain("late-skill");
      expect(resourcePages).toContain("Runtime: Prepared");
      expect(compactPages).toContain("runtime-proof.md");
      expect(resourcePages).toContain("proof");
      expect(resourcePages).toContain("fixture");
      expect(resourcePages).toContain("config.json");
      expect(resourcePages).toContain("Connection: Ready");
      expect(resourcePages).toContain("Skipped skill");
      expect(resourcePages).toContain("broken");
      expect(control.created).toBe(beforeFactories);
      expect(seen).toHaveLength(beforeRequests);
      expect(EventLog.load(running.file()).events).toEqual(beforeResources);
      expect(running.app().draft()).toBe("Keep resource review draft");
      running.app().setDraft(originalDraft);
      const task = running.app().agent.tools.find((t) => t.name === "task");
      const bash = running.app().agent.tools.find((t) => t.name === "bash");
      if (!task || !bash) throw new Error("missing runtime tools");
      await bash.execute({ command: "cd .." }, ctx);
      await running.app().command("/model p/new");
      await running.app().command("/tools off write");
      duringRequest = async () => {
        await running.app().command("/tools off read");
        await running.app().command("/model p/old");
      };
      // 运行中在 /settings 选过的落盘档位,派子任务不改回启动时的值。
      setSessionSync("off");
      await task.execute({ task: "first" }, ctx);
      expect(currentSessionSync()).toBe("off");
      expect(control.active).toBe(1);
      await running.app().command("/runtime-owner after-child");
      expect(control.commands.at(-1)).toEqual({
        args: "after-child",
        hasUI: true,
        file: running.file(),
      });
      expect(seen.slice(0, 2).map((r) => r.model)).toEqual(["new", "new"]);
      for (const request of seen) {
        expect(request.tools).toContain("read");
        expect(request.tools).toContain("skill");
        expect(request.tools).toContain("mcp__fixture__echo");
        expect(request.tools).toContain("task");
        expect(request.tools).not.toContain("write");
      }
      duringRequest = async () => {};
      const firstChild = running.app().children().at(-1);
      const childFile = firstChild?.log.path;
      if (!firstChild || !childFile) throw new Error("missing first child");
      const beforeUnavailable = readFileSync(childFile, "utf8");
      await expect(
        task.execute({ task: "blocked resume", resume: firstChild.id }, ctx),
      ).rejects.toThrow("requires unavailable tools");
      expect(seen).toHaveLength(2);
      expect(readFileSync(childFile, "utf8").startsWith(beforeUnavailable)).toBe(true);
      const afterUnavailable = EventLog.load(childFile).events;
      expect(
        afterUnavailable
          .filter((event) => event.type === "user/message")
          .map((event) => event.text),
      ).toEqual(["first"]);
      expect(afterUnavailable.filter((event) => event.type === "assistant/message")).toHaveLength(
        2,
      );
      await running.app().command("/tools on read");
      await running.app().command("/tools on write");
      await task.execute({ task: "resume", resume: firstChild.id }, ctx);
      expect(seen[2]?.model).toBe("new");
      expect(seen[2]?.tools).toContain("read");
      expect(seen[2]?.tools).toContain("skill");
      expect(seen[2]?.tools).not.toContain("write");
      const child = EventLog.load(childFile);
      expect(
        control.lifecycle
          .filter((event) => event.type === "session_start" && event.file === childFile)
          .map(({ reason, hasUI }) => ({ reason, hasUI })),
      ).toEqual([
        { reason: "new", hasUI: false },
        { reason: "resume", hasUI: false },
      ]);
      expect(
        control.lifecycle.some((event) => event.type === "agent_end" && event.file === childFile),
      ).toBe(true);
      expect(child.events.filter((event) => event.type === "custom/message")).toHaveLength(2);
      const results = child.events.filter((e) => e.type === "tool/result");
      expect(contentText(results.find((e) => e.callId === "skill")?.content ?? "")).toContain(
        "Record supporting evidence.",
      );
      expect(contentText(results.find((e) => e.callId === "read")?.content ?? "")).toBe(
        `${childFile}:1`,
      );
      expect(results.filter((e) => e.callId === "rpc").map((e) => contentText(e.content))).toEqual([
        "echo: child",
        "echo: child",
      ]);
      expect(
        results
          .filter((e) => e.callId === "pwd")
          .map((e) => contentText(e.content).replace(/\\/g, "/").toLowerCase()),
      ).toEqual([
        process.cwd().replace(/\\/g, "/").toLowerCase(),
        process.cwd().replace(/\\/g, "/").toLowerCase(),
      ]);
      expect(child.events.some((e) => e.type === "session/model" && e.model === "old")).toBe(false);
      expect(child.events.some((e) => e.type === "ext/event" && e.source === "fixture")).toBe(true);
      expect(
        child.events.some(
          (e) => e.type === "ext/event" && e.source === "mcp" && e.payload.method === "tools/call",
        ),
      ).toBe(true);
      const parent = EventLog.load(running.file());
      expect(
        parent.events.some(
          (e) =>
            e.type === "ext/event" && (e.source === "fixture" || e.payload.method === "tools/call"),
        ),
      ).toBe(false);
      await expect(task.execute({ task: "fail" }, ctx)).rejects.toThrow("fixture child failure");
      expect(control.active).toBe(1);
      const echo = running.app().agent.tools.find((t) => t.name === "mcp__fixture__echo");
      if (!echo) throw new Error("missing MCP tool");
      expect(
        contentText((await echo.execute({ text: "parent still connected" }, ctx)).content),
      ).toBe("echo: parent still connected");
      // 父、子各写各的旁路文件;重新打开读取也不依赖当前工具或 provider。
      await running.app().submit("trace-root");
      const parentLog = EventLog.load(running.file());
      const rootIndex = parentLog.events.findIndex((e) => e.type === "request");
      const rootTrace = readRequestRecording(running.file(), parentLog.events, rootIndex);
      expect(JSON.parse(rootTrace?.bodies[0] ?? "{}").model).toBe("old");
      const childIndex = child.events.findIndex((e) => e.type === "request");
      const childTrace = readRequestRecording(childFile, child.events, childIndex);
      expect(JSON.parse(childTrace?.bodies[0] ?? "{}").model).toBe("new");
      running.app().inspector.open();
      running.app().inspector.key("\r");
      running.app().inspector.key("5");
      expect(running.app().inspector.lines(110).join("\n")).toContain(
        "Captured before HTTP dispatch",
      );
      running.app().inspector.close();
      const beforeBounded = seen.length;
      expect(contentText((await task.execute({ task: "bounded-probe" }, ctx)).content)).toContain(
        "step limit 2 reached",
      );
      expect(seen).toHaveLength(beforeBounded + 2);
      // 日志持有不依赖界面卡片:孙日志在同根runtime重建与切走保存故障后都能继续。
      await task.execute({ task: "nested-owner" }, ctx);
      const nestedChild = running.app().children().at(-1);
      const nestedFile = nestedChild?.log.path;
      if (!nestedChild || !nestedFile) throw new Error("missing nested child log");
      const grandResult = nestedChild.log.events
        .filter((e) => e.type === "tool/result" && e.name === "task")
        .at(-1);
      const grandId = /resume: "([^"]+)"/.exec(
        grandResult?.type === "tool/result" ? contentText(grandResult.content) : "",
      )?.[1];
      if (!grandId) throw new Error("missing grandchild handle");
      const grandFile = nestedFile.replace(/\.jsonl$/, `-${grandId}.jsonl`);
      expect(
        EventLog.load(grandFile).events.some(
          (e) => e.type === "user/message" && e.text === "grand-owner",
        ),
      ).toBe(true);
      await running.switchSession({ kind: "resume", file: running.file() });
      const rebuilt = running.app().agent.tools.find((t) => t.name === "task");
      if (!rebuilt) throw new Error("missing rebuilt task");
      const nestedId = nestedChild.id;
      await rebuilt.execute({ task: "nested-again", resume: nestedId }, ctx);
      renameSync(grandFile, `${grandFile}.hold`);
      mkdirSync(grandFile);
      await rebuilt.execute({ task: "nested-again", resume: nestedId }, ctx);
      expect(running.app().lines(110).join("\n")).toContain("Saving failed");
      const originalRoot = running.file();
      await running.switchSession({ kind: "new" });
      await running.switchSession({ kind: "resume", file: originalRoot });
      duringRequest = async () => {
        rmdirSync(grandFile);
        renameSync(`${grandFile}.hold`, grandFile);
        terminal.feed("\x13");
        duringRequest = async () => {};
      };
      const restoredTask = running.app().agent.tools.find((t) => t.name === "task");
      if (!restoredTask) throw new Error("missing restored task");
      await restoredTask.execute({ task: "nested-again", resume: nestedId }, ctx);
      expect(
        EventLog.load(grandFile)
          .events.filter((e) => e.type === "user/message")
          .map((e) => e.text),
      ).toEqual(["grand-owner", "grand-follow", "grand-follow", "grand-follow"]);
      const history = createTuiApp({
        terminal: new VirtualTerminal(60, 30),
        log: parentLog,
        readOnlyReason: "History is open for review.",
        sessionsDir: join(dir, "another-folder"),
        switchSession: async () => undefined,
        provider: running.app().agent.provider,
        tools: [],
        info: { model: "old", providerName: "fixture", sessionFile: running.file() },
        compaction: { strategy: async () => null, window: 64000, reserveTokens: 1000 },
        systemPrompt: "unused",
        onExit() {},
      });
      try {
        const beforeHistoryReview = parentLog.events;
        history.setDraft("Keep history draft");
        await history.command("/resources");
        expect(history.dialogLines().join("\n")).toContain("Runtime: Not prepared");
        history.dialogInput("\u001b[6~");
        expect(history.dialogLines().join("\n")).toContain("Saved system instructions");
        history.dialogInput("\u001b");
        expect(history.draft()).toBe("Keep history draft");
        expect(parentLog.events).toBe(beforeHistoryReview);
        history.inspector.open();
        history.inspector.key("\r");
        history.inspector.key("5");
        expect(history.inspector.lines(60).join("\n")).toContain("Captured before HTTP dispatch");
        // 从别的文件夹打开的只读会话不在这个文件夹的列表里,仍要能选到它自己。
        history.inspector.close();
        await history.command("/session resume");
        expect(history.dialogLines().join("\n")).toContain("1/1");
      } finally {
        history.stop();
      }
      await running.close();
      for (const file of [originalRoot, nestedFile, grandFile]) {
        const reopened = EventLog.load(file, { attach: true });
        reopened.recording?.dispose();
      }
      host = await startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs([])),
        terminal: () => new VirtualTerminal(80, 24),
        onExit() {},
      });
      await host.app().submit("trace-root");
      expect(existsSync(host.file().replace(/\.jsonl$/, ".records"))).toBe(true);
      await host
        .app()
        .agent.tools.find((t) => t.name === "task")
        ?.execute({ task: "trace-root" }, ctx);
      const traceChild = host.app().children().at(-1)?.log.recording;
      if (!traceChild) throw new Error("missing recorded child");
      expect(existsSync(traceChild.directory)).toBe(true);
      await host.switchSession({ kind: "resume", file: running.file(), source: "current" });
      host.app().inspector.open();
      host.app().inspector.key("\r");
      host.app().inspector.key("5");
      expect(host.app().inspector.lines(110).join("\n")).toContain("Captured before HTTP dispatch");
    } finally {
      await host?.close();
      expect(control.active).toBe(0);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("退出等候可操作:重复 Ctrl+C 不提前退出,强制退出保留未知和输入,清理卡住也能退出", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-exit-"));
    try {
      for (const mode of [
        "wait",
        "force",
        "cleanup",
        "cleanup-error",
        "fatal-save",
        "record-save",
      ] as const) {
        const extension = join(dir, `${mode}.mjs`);
        writeFileSync(
          extension,
          `
          export let started = false;
          export let cleaning = false;
          export let finishTool = () => {};
          export let finishCleanup = () => {};
          export default () => ({
            tools: [{ name: "stuck", description: "A cancellable test boundary.", parameters: { type: "object" },
              execute() { started = true; return new Promise(resolve => { finishTool = () => resolve({ content: [{ type: "text", text: "done" }] }); }); } }],
            dispose() { cleaning = true; ${mode === "cleanup" ? "return new Promise(resolve => { finishCleanup = resolve; });" : mode === "cleanup-error" ? 'throw new Error("Fixture cleanup rejected");' : ""} }
          });
        `,
        );
        const control = (await import(pathToFileURL(extension).href)) as {
          started: boolean;
          cleaning: boolean;
          finishTool(): void;
          finishCleanup(): void;
        };
        const config: KernelConfig = {
          default: "p/m",
          providers: { p: { protocol: "openai", baseUrl: "http://unused", models: ["m"] } },
          sessionsDir: dir,
          defaults: {
            prompt: { sections: [] },
            extensions: [extension],
          },
        };
        const choose = () => ({
          model: "m",
          providerName: "p",
          contextWindow: 100000,
          provider: {
            model: "m",
            async complete() {
              return {
                text: "",
                toolCalls: [
                  { id: "unfinished", name: "stuck", args: { task: "finish the release" } },
                ],
                stopReason: "tool" as const,
              };
            },
          },
        });
        const boot: Bootstrap = {
          config,
          configCreated: false,
          refreshCatalog: () => {},
          settingsFor() {
            return this.settings;
          },
          choose,
          chooseOrNone: choose,
          resolve: (args) => applyPreset(args, config),
          settings: {
            listModels: () => ["p/m"],
            switchModel: choose,
            setKey() {},
            setDefault() {},
          },
        };
        const term = new VirtualTerminal(60, 24);
        let exits = 0;
        const host = await startTuiSession({
          boot,
          args: boot.resolve(parseCommonArgs([])),
          terminal: () => term,
          onExit: () => {
            exits++;
          },
        });
        const running = host.app().submit("Do the work.");
        try {
          await vi.waitFor(() => expect(control.started).toBe(true));
          host.app().agent.enqueue("Keep this pending message.");
          host.app().setDraft("Keep this draft.");
          const snapshot = host.file().replace(/\.jsonl$/, ".inputs.json");
          if (mode === "record-save") {
            renameSync(host.file(), `${host.file()}.hold`);
            mkdirSync(host.file());
          }
          if (mode === "fatal-save") {
            rmSync(snapshot, { force: true });
            mkdirSync(snapshot);
            void host.close("uncaught exception: Fixture fatal error");
            await vi.waitFor(() =>
              expect(host.app().dialogLines().join("\n")).toContain(
                "Retry saving and continue shutdown",
              ),
            );
            expect(host.app().agent.pending[0]?.paused).toBe(true);
            await expect(host.app().submit("must remain stopped")).rejects.toThrow("not submitted");
            const file = host.file();
            await host.switchSession({ kind: "new" });
            expect(host.file()).toBe(file);
            rmdirSync(snapshot);
            term.feed("\x1b[B");
            term.feed("\r");
            // 等重试真正写成功、旧的保存错误消失再看后面的页面;否则错误里的长路径
            // (macOS 临时目录在 /var/folders/… 下)会把未完成调用挤出第一页。
            await vi.waitFor(() =>
              expect(host.app().dialogLines().join("\n")).not.toContain("Cannot exit:"),
            );
          } else {
            // 运行中也先清草稿,不打断;草稿空了才问要不要退出。
            term.feed("\x03");
            expect(host.app().draft()).toBe("");
            expect(host.app().dialogLines()).toEqual([]);
            term.feed("\x03");
            expect(host.app().dialogLines().join("\n")).toContain("Quit Clarook");
            expect(host.app().agent.running).toBe(true);
            expect(exits).toBe(0);
            host.app().setDraft("Keep this draft.");
            term.feed("\x1b[B");
            term.feed("\r");
          }
          await vi.waitFor(() =>
            expect(host.app().dialogLines().join("\n")).toContain(
              mode === "fatal-save" ? "Fatal error" : "Exiting",
            ),
          );
          term.feed("\x03");
          term.feed("\x10");
          expect(host.app().dialogLines().join("\n")).toContain("stuck · unfinished");
          await expect(host.app().submit("must not be silently accepted")).rejects.toThrow(
            "not submitted",
          );
          const closing = host.close();
          let settled = false;
          void closing.then(() => {
            settled = true;
          });
          await Promise.resolve();
          expect(settled).toBe(false);
          expect(exits).toBe(0);
          const saved = () =>
            new SessionInputs(host.file(), true).read(
              EventLog.load(existsSync(`${host.file()}.hold`) ? `${host.file()}.hold` : host.file())
                .events,
            );
          expect(saved()?.draft.text).toBe("Keep this draft.");
          expect(saved()?.pending).toMatchObject([
            { text: "Keep this pending message.", paused: true },
          ]);
          if (mode === "force") {
            expect(host.close("uncaught exception: Failure during shutdown")).toBe(closing);
            expect(host.app().dialogLines().join("\n")).toContain("Failure during shutdown");
            rmSync(snapshot);
            mkdirSync(snapshot);
            host.app().setDraft("Preserve the latest draft too.");
            term.feed("\x1b[F");
            term.feed("\r");
            expect(exits).toBe(0);
            expect(host.app().dialogLines().join("\n")).toContain("Cannot exit:");
            rmdirSync(snapshot);
            term.feed("\x1b[F");
            term.feed("\r");
            await closing;
            expect(exits).toBe(1);
            expect(saved()?.draft.text).toBe("Preserve the latest draft too.");
            expect(
              EventLog.load(host.file()).events.find((e) => e.type === "session/exit"),
            ).toMatchObject({ error: expect.stringContaining("Failure during shutdown") });
            expect(
              EventLog.load(host.file()).events.filter((e) => e.type === "tool/unresolved"),
            ).toMatchObject([
              {
                callId: "unfinished",
                content: expect.stringContaining("force exit was requested"),
              },
            ]);
          } else {
            control.finishTool();
            if (mode === "record-save") {
              await vi.waitFor(() =>
                expect(host.app().dialogLines().join("\n")).toContain(
                  "Retry saving and continue shutdown",
                ),
              );
              expect(exits).toBe(0);
              rmdirSync(host.file());
              renameSync(`${host.file()}.hold`, host.file());
              term.feed("\x1b[B");
              term.feed("\r");
            }
            if (mode === "cleanup" || mode === "cleanup-error") {
              await vi.waitFor(() => expect(control.cleaning).toBe(true));
              expect(exits).toBe(0);
              expect(host.app().dialogLines().join("\n")).toContain("releasing resources");
              if (mode === "cleanup-error")
                await vi.waitFor(() =>
                  expect(host.app().dialogLines().join("\n")).toContain("Fixture cleanup rejected"),
                );
              term.feed("\x1b[F");
              term.feed("\r");
            }
            await closing;
            await vi.waitFor(() => expect(exits).toBe(1));
            expect(
              EventLog.load(host.file()).events.some((e) => e.type === "tool/unresolved"),
            ).toBe(false);
          }
          expect(
            EventLog.load(host.file()).events.filter((e) => e.type === "session/exit"),
          ).toHaveLength(
            mode === "wait" || mode === "fatal-save" || mode === "record-save" ? 0 : 1,
          );
        } finally {
          control.finishTool();
          control.finishCleanup();
          await running;
          await host.close();
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("实际会话切换:新建取当前组合,提取取历史前缀,显示偏好保持,初始化失败保留会话与草稿", async () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-switch-"));
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    writeFileSync(join(dir, "AGENTS.md"), "UNIQUE PROJECT INSTRUCTION");
    const preparingExtension = join(dir, "preparing.mjs");
    writeFileSync(
      preparingExtension,
      `
      export const control = { prepare: async () => {}, dispose: () => {}, before: async () => ({action:"continue"}), command: async () => {} };
      export default async ({ log }) => { await control.prepare(log); return { onBeforeOperation(event,ctx) { return control.before(event,ctx); }, dispose() { return control.dispose(log); },
        commands: [{ name: "handoff", description: "Hand off", handler: (args, ctx) => control.command(args, ctx) }] }; };
    `,
    );
    const { control: preparation } = (await import(pathToFileURL(preparingExtension).href)) as {
      control: {
        prepare(log: EventLog): Promise<void>;
        dispose(log: EventLog): void;
        before: BeforeOperationHandler;
        command(args: string, ctx: ExtensionCommandContext): Promise<void>;
      };
    };
    const config: KernelConfig = {
      default: "p/m",
      providers: { p: { protocol: "openai", baseUrl: "http://unused", models: ["m"] } },
      sessionsDir: dir,
      defaults: { prompt: { sections: [] }, extensions: [preparingExtension] },
    };
    let block = false;
    let requests = 0;
    const receivedUsers: string[][] = [];
    let failTerminalStart = false;
    let failedTerminal: VirtualTerminal | undefined;
    const choose = (name = "p/m") => ({
      model: name.replace(/^p\//, ""),
      providerName: "p",
      contextWindow: 100000,
      provider: {
        model: name.replace(/^p\//, ""),
        async complete({ messages }: PreparedInput, _tools: unknown, opts?: CompleteOptions) {
          requests++;
          receivedUsers.push(
            messages.filter((message) => message.role === "user").map((message) => message.content),
          );
          if (block) {
            await new Promise<void>((resolve) =>
              opts?.signal?.addEventListener("abort", () => resolve(), { once: true }),
            );
            return { text: "", toolCalls: [], stopReason: "aborted" as const };
          }
          return { text: "done", toolCalls: [], stopReason: "end" as const };
        },
      },
    });
    const boot: Bootstrap = {
      config,
      configCreated: false,
      refreshCatalog: () => {},
      settingsFor() {
        return this.settings;
      },
      choose,
      chooseOrNone: choose,
      resolve: (args) => applyPreset(args, config),
      settings: {
        listModels: () => ["p/m"],
        switchModel: choose,
        setKey() {},
        setDefault() {},
        saveSetting: (key, value) => {
          config.defaults = setSetting(config.defaults, key, value);
        },
      },
    };
    const host = await startTuiSession({
      boot,
      args: boot.resolve(parseCommonArgs([])),
      terminal: () => {
        const terminal = new VirtualTerminal(60, 24);
        if (failTerminalStart) {
          failTerminalStart = false;
          failedTerminal = terminal;
          vi.spyOn(terminal, "start").mockImplementation(() => {
            throw new Error("Terminal start failed");
          });
          vi.spyOn(terminal, "stop");
        }
        return terminal;
      },
      onExit() {},
    });
    try {
      const original = host.file();
      host.app().setDraft("Draft stays with its session\n第二行");
      const vetoTarget = join(dir, "veto-target.jsonl");
      const targetLog = new EventLog(vetoTarget);
      targetLog.append({ type: "session/start", at: "t", model: "m", system: "sys" });
      targetLog.append({
        type: "assistant/message",
        at: "t",
        text: "",
        toolCalls: [{ id: "unfinished", name: "read", args: { path: "x" } }],
        stopReason: "tool",
      });
      await targetLog.checkpoint();
      targetLog.recording?.dispose();
      const targetBytes = readFileSync(vetoTarget, "utf8");
      const originalBytes = readFileSync(original, "utf8");
      const files = readdirSync(dir)
        .filter((file) => file.endsWith(".jsonl"))
        .sort();
      preparation.before = async () => ({ action: "veto" });
      await host.switchSession({ kind: "new" });
      await host.switchSession({ kind: "resume", file: vetoTarget });
      await host.switchSession({ kind: "directory", directory: dir });
      expect(host.file()).toBe(original);
      expect(host.app().draft()).toBe("Draft stays with its session\n第二行");
      expect(
        readdirSync(dir)
          .filter((file) => file.endsWith(".jsonl"))
          .sort(),
      ).toEqual(files);
      expect(readFileSync(vetoTarget, "utf8")).toBe(targetBytes);
      expect(readFileSync(original, "utf8")).toBe(originalBytes);
      expect(requests).toBe(0);
      let releaseHook!: () => void;
      preparation.before = async () => {
        await new Promise<void>((resolve) => {
          releaseHook = resolve;
        });
        return { action: "continue" };
      };
      const checkedSwitch = host.switchSession({ kind: "new" });
      await vi.waitFor(() => expect(releaseHook).toBeDefined());
      host.app().setDraft("B edited while checking");
      await host.app().submit("second send rejected");
      expect(host.app().draft()).toBe("B edited while checking");
      expect(requests).toBe(0);
      releaseHook();
      await checkedSwitch;
      expect(host.file()).not.toBe(original);
      preparation.before = async () => ({ action: "continue" });
      await host.switchSession({ kind: "resume", file: original });
      expect(host.app().draft()).toBe("B edited while checking");
      host.app().setDraft("Draft stays with its session\n第二行");
      const prefix = EventLog.load(original).events.length;
      await host.app().command("/settings execution parallel");
      await host.app().command("/settings fold off");
      boot.settings.saveSetting?.("execution", "sequential");
      await host.switchSession({ kind: "new" });
      expect(host.app().draft()).toBe("");
      expect(host.file()).not.toBe(original);
      expect(host.app().setup().values.execution).toBe("parallel");
      expect(host.app().setup().values.fold).toBe(false);
      const copied = copySession(
        EventLog.load(original).events.slice(0, prefix),
        { kind: "route" },
        dir,
        new Recording(original),
      );
      await host.switchSession({ kind: "resume", file: copied.file });
      expect(host.app().setup().values.execution).toBe("sequential");
      expect(host.app().setup().values.fold).toBe(false);
      await host.switchSession({ kind: "resume", file: original });
      expect(host.app().draft()).toBe("Draft stays with its session\n第二行");
      expect(host.app().setup().values.execution).toBe("parallel");
      // 磁盘暂不可写时切走再切回,必须复用内存日志;恢复后只补写一次。
      renameSync(original, `${original}.hold`);
      mkdirSync(original);
      await host.app().submit("unsaved probe");
      await host.switchSession({ kind: "new" });
      preparation.prepare = async (log) => {
        if (log.path !== original) return;
        // 候选已经借入原writer,在扩展准备期间恢复保存也不能将它关闭。
        rmdirSync(original);
        renameSync(`${original}.hold`, original);
        log.recording?.flush();
      };
      try {
        await host.switchSession({ kind: "resume", file: original });
      } finally {
        preparation.prepare = async () => {};
        if (existsSync(`${original}.hold`)) {
          rmSync(original, { recursive: true, force: true });
          renameSync(`${original}.hold`, original);
        }
      }
      expect(host.app().lines(110).join("\n")).toContain("unsaved probe");
      await vi.waitFor(
        () =>
          expect(
            EventLog.load(original).events.filter(
              (e) => e.type === "user/message" && e.text === "unsaved probe",
            ),
          ).toHaveLength(1),
        { timeout: 2500 },
      );
      block = true;
      const running = host.app().submit("long task");
      await vi.waitFor(() => expect(host.app().agent.running).toBe(true));
      host.app().agent.enqueue("first pending");
      host.app().agent.enqueue("remove pending");
      host.app().setDraft("a recovered draft");
      host.app().agent.interrupt();
      await running;
      block = false;
      await host.switchSession({ kind: "new" });
      const beforeRestore = requests;
      const restoredTerminal = new VirtualTerminal(60, 24);
      // 命令行这一次明确给的强度与命令输出上限盖过会话记录(与 once 的恢复相同);ready 在新视图接手时为 true。
      // 路径里多一段 ./,与准备好的那份写法不同:仍是同一个会话。
      const spelled = `${dirname(original)}${sep}.${sep}${basename(original)}`;
      const restartArgv = ["--resume", spelled, "--effort", "high", "--shell-output", "8"];
      const restarted = await startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs(restartArgv)),
        argv: restartArgv,
        terminal: () => restoredTerminal,
        onExit() {},
      });
      try {
        expect(await restarted.ready).toBe(true);
        // 只读视图原地换成正式视图,不把整段对话抄进终端回滚。
        const [, left = ""] = restoredTerminal.raw.join("").split("\x1b[?1049l");
        expect(stripAnsi(left.split("\x1b[?1049h")[0] ?? "").trim()).toBe("");
        expect(restarted.app().setup().values.effort).toBe("high");
        expect(restarted.app().setup().values.shellOutput).toBe(8);
        const shell = restarted.app().agent.tools.find((tool) => tool.name === "bash");
        expect(shell?.description).toContain("8 KiB");
        await vi.waitFor(() => expect(restarted.app().draft()).toBe("a recovered draft"));
        expect(requests).toBe(beforeRestore);
        expect(restarted.app().agent.pending.every((p) => p.paused)).toBe(true);
        await restarted.app().command("/session inputs");
        const pending = restarted.app().agent.pending;
        for (const key of ["d", "c", "s"]) restarted.app().dialogInput(key);
        expect(restarted.app().agent.pending).toEqual(pending);
        restarted.app().dialogInput("\r");
        restarted.app().dialogInput("\r");
        restarted.app().dialogInput("\x15");
        restoredTerminal.feed("remove");
        restoredTerminal.feed("\x01");
        restoredTerminal.feed("\x0b"); // 编辑时属于删除到行尾,不能关闭编辑器。
        expect(restarted.app().dialogLines().join("\n")).toContain("Edit message");
        restoredTerminal.feed("\x1b[200~\x1b[31medited pending\n第二行\x1b[0m\x1b[201~");
        restarted.app().dialogInput("\r");
        expect(restarted.app().agent.pending[0]?.text).toBe("edited pending\n第二行");
        restarted.app().dialogInput("\x1b[B");
        restarted.app().dialogInput("\r");
        restarted.app().dialogInput("2");
        restarted.app().dialogInput("\r");
        expect(restarted.app().agent.queued).toBe(1);
        restarted.app().dialogInput("\r");
        restarted.app().dialogInput("3");
        restarted.app().dialogInput("\r");
        await restarted.app().agent.waitForIdle();
        expect(restarted.app().agent.queued).toBe(0);
        expect(
          EventLog.load(original).events.filter(
            (e) => e.type === "user/message" && e.text === "edited pending\n第二行",
          ),
        ).toHaveLength(1);
        expect(restarted.app().draft()).toBe("a recovered draft");
      } finally {
        await restarted.close();
      }
      await host.switchSession({ kind: "resume", file: original });
      // 这次没有给参数:沿用记录里的上限,不取配置的缺省。
      expect(host.app().setup().values.shellOutput).toBe(8);
      expect(host.app().agent.queued).toBe(0);
      await host.app().command("/settings saveInputs off");
      host.app().setDraft("memory only");
      await host.switchSession({ kind: "new" });
      await host.switchSession({ kind: "resume", file: original });
      expect(host.app().draft()).toBe("memory only");
      expect(existsSync(original.replace(/\.jsonl$/, ".inputs.json"))).toBe(false);
      await host.app().command("/settings saveInputs on");
      let view = host.app();
      view.setDraft("keep this draft");
      view.flushInputs();
      const blockedSnapshot = original.replace(/\.jsonl$/, ".inputs.json");
      rmSync(blockedSnapshot);
      mkdirSync(blockedSnapshot);
      view.setDraft("keep this draft after save failure");
      const blockedSwitch = host.switchSession({ kind: "new" });
      await vi.waitFor(() => expect(view.dialogLines().join("\n")).toContain("preparation failed"));
      view.dialogInput("\x1b");
      await blockedSwitch;
      expect(host.app()).toBe(view);
      await expect(host.close()).rejects.toThrow();
      expect(view.draft()).toBe("keep this draft after save failure");
      rmdirSync(blockedSnapshot);
      view.flushInputs();
      view.setDraft("keep this draft");
      config.defaults = { ...config.defaults, extensions: [join(dir, "missing-extension.mjs")] };
      const pending = host.switchSession({ kind: "new", source: "defaults" });
      await vi.waitFor(() => expect(view.dialogLines().join("\n")).toContain("preparation failed"));
      view.dialogInput("\x1b");
      await pending;
      expect(host.app()).toBe(view);
      expect(view.draft()).toBe("keep this draft");
      expect(view.agent.running).toBe(false);
      const alpha = join(dir, "alpha-source");
      const beta = join(dir, "beta-source");
      for (const [folder, name] of [
        [alpha, "alpha"],
        [beta, "beta"],
      ] as const) {
        mkdirSync(join(folder, name), { recursive: true });
        writeFileSync(
          join(folder, name, "SKILL.md"),
          `---\nname: ${name}\ndescription: ${name} catalog\n---\n${name} body`,
        );
      }
      config.defaults = {
        ...config.defaults,
        extensions: [],
        prompt: {
          sections: ["instructions", "skills"],
          instructionsAs: "user",
          skills: { mode: "auto", sources: { [alpha]: "on" } },
        },
      };
      // 必须在首次指令前导已入库后失败,调整后续用同一候选时不能重复追加前导。
      config.mcp = {
        servers: {
          required: {
            command: process.execPath,
            args: ["-e", "process.exit(1)"],
            required: true,
          },
        },
      };
      const repair = vi.spyOn(view, "reviewSetup").mockImplementation(async (setup) => {
        delete config.mcp;
        return {
          ...setup,
          values: setSetting({ ...setup.values, extensions: [] }, "prompt.skills.sources", {
            [beta]: "on",
          }),
        };
      });
      const adjusted = host.switchSession({ kind: "new", source: "defaults" });
      await vi.waitFor(() => expect(view.dialogLines().join("\n")).toContain("preparation failed"));
      expect(view.dialogLines().join("\n")).toContain("required");
      view.dialogInput("\x1b[B");
      view.dialogInput("\x1b[B");
      view.dialogInput("\r");
      await adjusted;
      repair.mockRestore();
      const adjustedText = systemText(systemAt(EventLog.load(host.file()).events));
      expect(adjustedText).toContain("- beta: beta catalog");
      expect(adjustedText).not.toContain("- alpha:");
      await host.app().command("/beta");
      expect(
        receivedUsers.at(-1)?.filter((text) => text.includes("UNIQUE PROJECT INSTRUCTION")),
      ).toHaveLength(1);
      expect(
        EventLog.load(host.file())
          .events.filter((event) => event.type === "user/message")
          .at(-1),
      ).toMatchObject({ text: expect.stringContaining("beta body") });
      await host.switchSession({ kind: "resume", file: original });
      view = host.app();
      const rejectedExtension = join(dir, "rejected-extension.mjs");
      writeFileSync(
        rejectedExtension,
        'export default () => { throw "initialization rejected"; };',
      );
      config.defaults = { ...config.defaults, extensions: [rejectedExtension] };
      const rejectedSwitch = host.switchSession({ kind: "new", source: "defaults" });
      try {
        await vi.waitFor(() =>
          // 报错带着扩展的路径,路径长时这两个词会折成两行。
          expect(view.dialogLines().join("\n")).toMatch(/initialization\s+rejected/),
        );
      } finally {
        view.dialogInput("\x1b");
        await rejectedSwitch;
      }
      expect(host.app()).toBe(view);
      expect(view.draft()).toBe("keep this draft");
      let rejectedCandidate: EventLog | undefined;
      config.defaults = { ...config.defaults, extensions: [preparingExtension] };
      preparation.dispose = (log) => {
        if (log.path === original) return;
        rejectedCandidate = log;
        throw new Error("Candidate cleanup rejected");
      };
      failTerminalStart = true;
      const cleanupRejected = host.switchSession({ kind: "new", source: "defaults" });
      try {
        await vi.waitFor(() => {
          const message = host.app().dialogLines().join("\n").replace(/\s+/g, " ");
          expect(message).toContain("Terminal start failed");
          expect(message).toContain("cleanup failed");
        });
      } finally {
        host.app().dialogInput("\x1b");
        await cleanupRejected;
        preparation.dispose = () => {};
      }
      view = host.app();
      expect(host.file()).toBe(original);
      expect(view.draft()).toBe("keep this draft");
      if (!rejectedCandidate?.path) throw new Error("Expected the prepared candidate log");
      const candidateWriter = new Recording(rejectedCandidate.path);
      try {
        expect(() => candidateWriter.claim()).not.toThrow();
      } finally {
        candidateWriter.dispose();
      }
      await host.switchSession({ kind: "new", source: "defaults" });
      expect(host.file()).not.toBe(original);
      await host.switchSession({ kind: "resume", file: original });
      view = host.app();
      config.defaults = { ...config.defaults, extensions: [], planReminder: 5 };
      const legacyFile = join(dir, "legacy.jsonl");
      const legacy = new EventLog(legacyFile);
      legacy.append({ type: "session/start", at: "", model: "m", system: "old instructions" });
      legacy.recording?.flush();
      legacy.recording?.dispose();
      const legacyInputs = legacyFile.replace(/\.jsonl$/, ".inputs.json");
      const unchangedHistory = readFileSync(legacyFile, "utf8");
      const badChild = join(dir, "legacy-sub-1.jsonl");
      // 读不了的子会话文件不挡父会话:下面几次打开都带着它,最后打开成功时说明一行,文件不动。
      writeFileSync(badChild, "{}\n");
      writeFileSync(legacyInputs, "{ broken input snapshot");
      const corruptRestore = host.switchSession({
        kind: "resume",
        file: legacyFile,
        source: "current",
        directory: dir,
      });
      await vi.waitFor(() =>
        expect(host.app().dialogLines().join("\n")).toContain("preparation failed"),
      );
      host.app().dialogInput("\x1b");
      await corruptRestore;
      expect(readFileSync(legacyFile, "utf8")).toBe(unchangedHistory);
      expect(host.app()).toBe(view);
      expect(view.draft()).toBe("keep this draft");
      rmSync(legacyInputs);
      // 画第一帧才出错的会话:退回原来的界面,说明原因。
      writeFileSync(
        legacyFile,
        `${unchangedHistory}{"type":"tools/selection","at":"t","names":5}\n`,
      );
      const undrawable = host.switchSession({
        kind: "resume",
        file: legacyFile,
        source: "current",
        directory: dir,
      });
      await vi.waitFor(() => expect(host.app().dialogLines().join("\n")).toContain("not iterable"));
      host.app().dialogInput("\x1b");
      await undrawable;
      expect(host.file()).toBe(original);
      view = host.app();
      expect(view.draft()).toBe("keep this draft");
      writeFileSync(legacyFile, unchangedHistory);
      failTerminalStart = true;
      const failedStart = host.switchSession({
        kind: "resume",
        file: legacyFile,
        source: "current",
        directory: dir,
      });
      await vi.waitFor(() =>
        expect(host.app().dialogLines().join("\n")).toContain("Terminal start failed"),
      );
      host.app().dialogInput("\x1b");
      await failedStart;
      expect(readFileSync(legacyFile, "utf8")).toBe(unchangedHistory);
      expect(failedTerminal?.stop).toHaveBeenCalledOnce();
      view = host.app();
      expect(view.draft()).toBe("keep this draft");
      const restoring = host.switchSession({ kind: "resume", file: legacyFile });
      await vi.waitFor(() =>
        expect(view.dialogLines().join("\n")).toContain("Review session setup"),
      );
      expect(view.dialogLines().join("\n")).toContain("[defaults]");
      view.dialogInput("\r");
      view.dialogInput("\x15");
      view.dialogInput("\x1b[200~p/m\x1b[201~");
      view.dialogInput("\r");
      expect(view.dialogLines().join("\n")).toContain("[edited] model");
      view.dialogInput("\r");
      view.dialogInput("\x15");
      view.dialogInput("\x1b[200~cancel-this-change\x1b[201~");
      view.dialogInput("\x1b");
      view.dialogInput("\x1b[F");
      view.dialogInput("\r");
      await vi.waitFor(() =>
        expect(view.dialogLines().join("\n")).toContain("Choose session directory"),
      );
      view.dialogInput("\x15");
      view.dialogInput(dir);
      view.dialogInput("\r");
      await restoring;
      expect(host.file()).toBe(legacyFile);
      expect(host.app().lines(110).join("\n")).toContain("Sub-session sub-1 left out");
      expect(readFileSync(badChild, "utf8")).toBe("{}\n");
      rmSync(badChild);
      expect(host.app().setup().values.planReminder).toBe(5);
      expect(host.app().setup().values.model).toBe("p/m");
      expect(systemText(systemAt(EventLog.load(legacyFile).events))).toBe("old instructions");
      expect(directoryAt(EventLog.load(legacyFile).events)?.cwd).toBe(dir);
      config.defaults = { ...config.defaults, prompt: { sections: ["role"] } };
      await host.switchSession({ kind: "resume", file: legacyFile, source: "defaults" });
      const changed = EventLog.load(legacyFile).events;
      expect(systemText(systemAt(changed))).not.toBe("old instructions");
      expect(systemParts(systemAt(changed)).map((section) => section.name)).toEqual([
        "Role and rules",
      ]);
      expect(changed[0]).toMatchObject({ system: "old instructions" });
      // 扩展命令带回调新建,与 RPC 入口共用一份机制:setup 抛错保留原会话且不留文件;
      // 成功时写入落在新日志,withSession 拿到新会话里同一扩展的上下文。
      preparation.before = async () => ({ action: "continue" });
      config.defaults = { ...config.defaults, extensions: [preparingExtension] };
      await host.switchSession({ kind: "new", source: "defaults" });
      const handoffFrom = host.file();
      const sessionFiles = () => readdirSync(dir).filter((file) => file.endsWith(".jsonl")).length;
      const filesBeforeHandoff = sessionFiles();
      const steps: string[] = [];
      let seedFailure: unknown;
      let entered: EventLog | undefined;
      preparation.command = async (args, ctx) => {
        if (args === "broken") {
          seedFailure = await ctx
            .newSession({
              setup() {
                throw new Error("seed failed");
              },
              withSession: () => void steps.push("unreachable"),
            })
            .catch((error) => error);
          return;
        }
        await ctx.newSession({
          setup(seed) {
            steps.push("setup");
            seed.appendEntry("handoff", { from: "legacy" });
          },
          withSession(next) {
            steps.push("withSession");
            next.session.setSessionName("seeded");
            entered = next.log;
          },
        });
      };
      const requestsBeforeHandoff = requests;
      await host.app().command("/handoff broken");
      expect(seedFailure).toMatchObject({ message: "seed failed" });
      expect(host.file()).toBe(handoffFrom);
      expect(sessionFiles()).toBe(filesBeforeHandoff);
      await host.app().command("/handoff");
      expect(steps).toEqual(["setup", "withSession"]);
      expect(host.file()).not.toBe(handoffFrom);
      expect(entered?.path).toBe(host.file());
      const seededEvents = entered?.events ?? [];
      expect(seededEvents.findIndex((e) => e.type === "session/start")).toBeLessThan(
        seededEvents.findIndex(
          (e) => e.type === "ext/event" && e.source === preparingExtension && e.kind === "handoff",
        ),
      );
      expect(sessionName(seededEvents)).toBe("seeded");
      expect(sessionName(EventLog.load(handoffFrom).events)).toBeUndefined();
      expect(requests).toBe(requestsBeforeHandoff);
      const reviewFile = join(dir, "review-only.jsonl");
      const reviewLog = new EventLog(reviewFile);
      reviewLog.append({
        type: "session/start",
        at: "",
        model: "m",
        system: "keep",
      });
      reviewLog.append({
        type: "assistant/message",
        at: "",
        text: "",
        toolCalls: [
          {
            id: "uncertain-write",
            name: "write",
            args: { path: "never-write.txt", content: "must not run" },
          },
        ],
        stopReason: "tool",
      });
      reviewLog.recording?.flush();
      reviewLog.recording?.dispose();
      const requestsBeforeUnknown = requests;
      const reader = await startTuiSession({
        boot,
        args: boot.resolve(parseCommonArgs(["--resume", reviewFile])),
        terminal: () => new VirtualTerminal(60, 24),
        onExit() {},
      });
      try {
        const before = EventLog.load(reviewFile).events;
        expect(before.filter((e) => e.type === "tool/unresolved")).toHaveLength(1);
        expect(requests).toBe(requestsBeforeUnknown);
        expect(existsSync(join(dir, "never-write.txt"))).toBe(false);
        await reader.app().command("/edit retry");
        await reader.app().command("/compact");
        await reader.app().submit("must not run before preparation");
        expect(EventLog.load(reviewFile).events).toEqual(before);
        // 取消准备后仍是只读:说明怎样接着写,恢复列表里有这份会话自己,选它重新准备就能写。
        const history = reader.app();
        const screen = () => reader.app().lines(200).join("\n");
        const menu = () => reader.app().dialogLines().join("\n");
        await vi.waitFor(() => expect(menu()).toContain("Review session setup"));
        const hints = () => screen().split("Choose /session resume").length;
        const refused = hints();
        history.dialogInput("\x1b");
        expect(await reader.ready).toBe(false);
        expect(reader.app()).toBe(history);
        const told = hints() - refused;
        await history.command("/session resume");
        for (const char of "review-only") history.dialogInput(char);
        expect(menu()).toContain("1/1");
        expect(told).toBe(1);
        history.dialogInput("\r");
        await vi.waitFor(() => expect(menu()).toContain("Review session setup"));
        history.dialogInput("\x1b[F");
        history.dialogInput("\r");
        await vi.waitFor(() => expect(menu()).toContain("Choose session directory"));
        history.dialogInput("\x15");
        history.dialogInput(dir);
        history.dialogInput("\r");
        await vi.waitFor(() => expect(reader.app()).not.toBe(history));
        await vi.waitFor(() => expect(reader.app().agent.active).toBe(true));
        await reader.app().submit("now it runs");
        expect(EventLog.load(reviewFile).events).toContainEqual(
          expect.objectContaining({ type: "user/message", text: "now it runs" }),
        );
        // 能写的会话照旧不列自己。
        await reader.app().command("/session resume");
        for (const char of "review-only") reader.app().dialogInput(char);
        expect(menu()).toContain("no match");
        reader.app().dialogInput("\x1b");
      } finally {
        await reader.close();
      }
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("输入快照:重启保留草稿,已入日志去重,关闭保存仍保留内存,失败可重试", () => {
    const dir = mkdtempSync(join(tmpdir(), "clarook-inputs-"));
    const file = join(dir, "s.jsonl");
    const sidecar = join(dir, "s.inputs.json");
    try {
      const inputs = new SessionInputs(file, true);
      inputs.read([]);
      const draftImage = { ...testImage };
      const draftImages = [draftImage];
      inputs.setDraft("draft\n第二行", draftImages);
      draftImage.name = "changed by draft caller";
      draftImages.push({ ...testImage });
      const draftId = inputs.draftId;
      const pendingImage = { ...testImage };
      const pendingImages = [pendingImage];
      inputs.setPending([
        { id: "queued", text: "wait", deliverAs: "followUp", paused: false, images: pendingImages },
      ]);
      pendingImage.name = "changed by queue caller";
      inputs.configure(true); // 重新保存仍应来自内部持有的图片快照。
      inputs.flush();
      expect(new SessionInputs(file, true).read([])).toMatchObject({
        draft: { text: "draft\n第二行", images: [testImage] },
        pending: [{ id: "queued", images: [testImage] }],
      });
      const delivered = new SessionInputs(file, true);
      expect(
        delivered.read([
          { type: "user/message", at: "", text: "wait", inputId: "queued" },
          { type: "user/message", at: "", text: "draft", inputId: draftId },
        ]),
      ).toMatchObject({ draft: { text: "" }, pending: [] });
      inputs.configure(false);
      expect(existsSync(sidecar)).toBe(false);
      expect(inputs.read([]).pending).toHaveLength(1);
      inputs.configure(true);
      expect(existsSync(sidecar)).toBe(true);
      rmSync(sidecar);
      mkdirSync(sidecar);
      inputs.setDraft("retry this draft");
      expect(() => inputs.flush()).toThrow();
      expect(inputs.error).toBeTruthy();
      expect(inputs.read([]).draft.text).toBe("retry this draft");
      rmdirSync(sidecar);
      inputs.flush();
      expect(inputs.error).toBeUndefined();
      expect(new SessionInputs(file, true).read([]).draft.text).toBe("retry this draft");
      inputs.setDraft("");
      inputs.setPending([]);
      expect(existsSync(sidecar)).toBe(false);
      expect(existsSync(`${sidecar}.tmp`)).toBe(false);
      inputs.detach();
      // 截断与形状不对都要说出是哪个文件,用户才知道移开什么。
      for (const broken of ['{"draft":{"te', "{}"]) {
        writeFileSync(sidecar, broken);
        expect(() => new SessionInputs(file, true).read([])).toThrow(sidecar);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("每个登记的设置恰好属于一个组成部分,有作用说明和推荐理由", () => {
    const keys = SETUP_SECTIONS.flatMap((s) => [...s.keys]);
    expect(keys.slice().sort()).toEqual(PRESET_SETTINGS.map((d) => d.key).sort());
    expect(new Set(keys).size).toBe(keys.length);
    expect(Object.keys(SETUP_GUIDE).sort()).toEqual(keys.slice().sort());
  });

  it("启动快照记录实际解析结果;false 和空数组不被缺省值覆盖", () => {
    const config: KernelConfig = {
      default: "p/m",
      providers: {},
      defaults: {
        prompt: { sections: [] },
        facts: { slow: false },
        planReminder: 4,
        steeringMode: "all",
        model: "p/m",
        subagents: { maxSteps: 8, depth: 2 },
      },
    };
    const args = applyPreset(parseCommonArgs(["--screen", "main"]), config);
    const snapshot = settingsFromArgs(args);
    expect(snapshot.screen).toBe("main");
    expect(snapshot.prompt?.sections).toEqual([]);
    expect(snapshot.facts?.slow).toBe(false);
    expect(snapshot.planReminder).toBe(4);
    expect(snapshot.steeringMode).toBe("all");
    expect(snapshot.followUpMode).toBe("one-at-a-time");
    expect(snapshot.model).toBe("p/m");
    expect(snapshot.subagents).toEqual({
      maxSteps: 8,
      depth: 2,
      maxConcurrent: 20,
      completion: "continue",
    });
    for (const def of PRESET_SETTINGS)
      expect(
        getSetting(snapshot, def.key) === undefined ||
          typeof getSetting(snapshot, def.key) !== "function",
      ).toBe(true);
  });

  it("方案快照只取注册字段;对象合并保留显式关闭和空列表", () => {
    const source = { ...defaultPreset(), providers: { private: {} }, apiKey: "fixture-only" };
    const snapshot = setupSnapshot(PRESET_SETTINGS, (def) => getSetting(source, def.key));
    expect(snapshot).not.toHaveProperty("providers");
    expect(snapshot).not.toHaveProperty("apiKey");
    expect(
      mergeSetup(
        { prompt: { sections: ["role"], memory: true } },
        { prompt: { sections: [], memory: false } },
      ),
    ).toEqual({ prompt: { sections: [], memory: false } });
  });

  it("保存与加载方案真实落盘;重复名字不覆盖,现有设置不在启动时被重置", () => {
    const boot = fixture();
    expect(boot.resolve(parseCommonArgs([])).planReminder).toBe(8);
    boot.settings.savePreset?.("mine", { ...defaultPreset(), model: "p/m", foldLines: 11 });
    expect(boot.settings.listPresets?.().map((p) => p.name)).toContain("mine");
    expect(() => boot.settings.savePreset?.("mine", { foldLines: 99 })).toThrow("already exists");
    boot.settings.usePreset?.("mine");
    const config = JSON.parse(readFileSync(defaultConfigPath(), "utf8")) as KernelConfig;
    expect(config.defaults?.foldLines).toBe(11);
    expect(config.defaults?.planReminder).toBe(0);
    expect(config.defaults?.maxSteps).toBeUndefined();
    expect(config.defaults?.systemPromptFile).toBe("instructions.md");
    expect(boot.resolve(parseCommonArgs([])).foldLines).toBe(11);
    expect(boot.resolve(parseCommonArgs(["--preset", "small"])).planReminder).toBe(4);
    expect(() => boot.settings.savePreset?.("../bad", {})).toThrow("letters");
    const other = bootstrap();
    boot.settings.saveSetting?.("steering", "turn");
    other.settings.saveSetting?.("execution", "parallel");
    boot.settings.saveSetting?.("facts.slow", false);
    other.settings.saveSetting?.("facts.date", false);
    const merged = bootstrap().config;
    expect(merged.defaults).toMatchObject({
      steering: "turn",
      execution: "parallel",
      facts: { slow: false, date: false },
    });
    boot.settings.saveSettings?.({ compactionPrompt: "codex", compactionMaxTokens: 0 });
    expect(bootstrap().config.defaults).toMatchObject({
      compactionPrompt: "codex",
      compactionMaxTokens: 0,
      steering: "turn",
      execution: "parallel",
      facts: { slow: false, date: false },
    });
    boot.settings.savePreset?.("concurrent", { foldLines: 7 });
    expect(() => other.settings.savePreset?.("concurrent", { foldLines: 99 })).toThrow(
      "already exists",
    );
    // recommended 是跟随内置缺省:登记的键从配置里清掉,不写入当前的内置值(写了就钉住,
    // 内置缺省以后再改它不跟着变);没登记的配置细节保留。
    boot.settings.usePreset?.("recommended");
    const followed = (JSON.parse(readFileSync(defaultConfigPath(), "utf8")) as KernelConfig)
      .defaults;
    expect(followed).not.toHaveProperty("foldLines");
    expect(followed).not.toHaveProperty("steering");
    expect(followed?.systemPromptFile).toBe("instructions.md");
    // 启动参数里也没有这个键:用的地方各自回落到内置值。
    expect(boot.resolve(parseCommonArgs([])).foldLines).toBeUndefined();
  });

  it("保存的无上限和自动选项在 --preset 与界面载入中一致,显式命令行仍优先", () => {
    const boot = fixture();
    const snapshot = setupSnapshot(PRESET_SETTINGS, (def) => getSetting(defaultPreset(), def.key));
    snapshot.preservation = "auto";
    boot.settings.savePreset?.("automatic", snapshot);
    boot.settings.saveSetting?.("maxSteps", 21);
    boot.settings.saveSetting?.("subagents.maxSteps", 9);
    boot.settings.saveSetting?.("subagents.depth", 3);
    boot.settings.saveSetting?.("effort", "high");
    boot.settings.saveSetting?.("preservation", "tokens 4000");
    boot.settings.saveSetting?.("model", "p/other");
    const restarted = bootstrap();
    const args = restarted.resolve(parseCommonArgs(["--preset", "automatic"]));
    expect(args.maxSteps).toBeUndefined();
    expect(args.subagentMaxSteps).toBeNull();
    expect(args.subagentDepth).toBe(1);
    expect(args.effort).toBeUndefined();
    expect(args.preservation).toBe("auto");
    expect(args.model).toBeUndefined();
    expect(
      restarted.resolve(
        parseCommonArgs([
          "--preset",
          "automatic",
          "--max-steps",
          "3",
          "--effort",
          "low",
          "--model",
          "p/m",
        ]),
      ),
    ).toMatchObject({ maxSteps: 3, effort: "low", model: "p/m" });
    restarted.settings.usePreset?.("automatic");
    const loaded = restarted.resolve(parseCommonArgs([]));
    expect(loaded.maxSteps).toBe(args.maxSteps);
    expect(loaded.subagentMaxSteps).toBe(args.subagentMaxSteps);
    expect(loaded.subagentDepth).toBe(args.subagentDepth);
    expect(loaded.effort).toBe(args.effort);
    expect(loaded.preservation).toBe(args.preservation);
    expect(loaded.model).toBe(args.model);
  });

  it("无效模型不写入默认值或方案,合法的自定义模型不需要凭据也可保存", () => {
    const boot = fixture();
    const original = readFileSync(defaultConfigPath(), "utf8");
    expect(() => boot.settings.saveSetting?.("model", "unknown-provider/m")).toThrow(
      "unknown provider",
    );
    expect(() => boot.settings.savePreset?.("invalid", { model: "unknown-provider/m" })).toThrow(
      "unknown provider",
    );
    expect(readFileSync(defaultConfigPath(), "utf8")).toBe(original);
    boot.settings.saveSetting?.("model", "p/custom-model");
    expect(boot.config.defaults?.model).toBe("p/custom-model");
  });

  it("存储失败不改变内存中的默认值或方案,恢复磁盘后可以重试", () => {
    const boot = fixture();
    const original = readFileSync(defaultConfigPath(), "utf8");
    // 测试独占的临时配置路径,用同名空目录模拟不可写入的配置文件。
    rmSync(defaultConfigPath());
    mkdirSync(defaultConfigPath());
    try {
      expect(() => boot.settings.saveSetting?.("planReminder", 0)).toThrow();
      expect(boot.config.defaults?.planReminder).toBe(8);
      expect(() => boot.settings.savePreset?.("failed", {})).toThrow();
      expect(boot.config.presets).not.toHaveProperty("failed");
      expect(() => boot.settings.usePreset?.("recommended")).toThrow();
      expect(boot.config.defaults?.planReminder).toBe(8);
    } finally {
      rmdirSync(defaultConfigPath());
      writeFileSync(defaultConfigPath(), original);
    }
    boot.settings.saveSetting?.("planReminder", 0);
    expect(boot.config.defaults?.planReminder).toBe(0);
  });
  it("reload真实宿主保留正文、路线、图文输入与选择,新依赖和资源生效且旧入口失活", async () => {
    const dir = testDirectory("reload-success-");
    try {
      const result = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", resolve("tests/helpers/reload-host.mjs"), "success", dir],
        {
          timeout: 15000,
          env: {
            ...process.env,
            CLAROOK_HOME: join(dir, "home"),
            CLAROOK_CONFIG: join(dir, "config.json"),
            CLAROOK_CREDENTIALS: join(dir, "no-credentials.json"),
          },
        },
      );
      expect(JSON.parse(result.stdout.trim())).toEqual({
        mode: "success",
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
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  it("reload真实宿主失败保旧且不发启动通知,忙前台及本树拒绝,其他会话后台继续", async () => {
    const dir = testDirectory("reload-failure-");
    try {
      const result = await promisify(execFile)(
        process.execPath,
        ["--import", "tsx", resolve("tests/helpers/reload-host.mjs"), "failure", dir],
        {
          timeout: 15000,
          env: {
            ...process.env,
            CLAROOK_HOME: join(dir, "home"),
            CLAROOK_CONFIG: join(dir, "config.json"),
            CLAROOK_CREDENTIALS: join(dir, "no-credentials.json"),
          },
        },
      );
      expect(JSON.parse(result.stdout.trim())).toEqual({
        mode: "failure",
        failedCandidatePreservedOldHost: true,
        failedCandidateNoStart: true,
        concurrentDescriptionChangeRetained: true,
        inFlightPasteRetained: true,
        foregroundReloadRejected: true,
        currentChildTreeReloadRejected: true,
        otherSessionBackgroundUnaffected: true,
        originalModelRequests: 2,
        networkRequests: 0,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
  it.each([
    {
      risk: "关闭期间停止等待仅含生命周期通知的扩展，保留正常关闭通知",
      mode: "close",
      expected: { mode: "close", networkRequests: 0 },
    },
    {
      risk: "首请求和资源目录同步,恢复与reload保正文,子任务固定目录",
      mode: "success",
      expected: {
        mode: "success",
        firstRequestReady: true,
        otherInstructionsReadOnce: true,
        slashAndSources: true,
        savedSystemPreserved: true,
        reloadRemovesResources: true,
        toolAndChildCatalogFixed: true,
        networkRequests: 0,
      },
    },
    {
      risk: "前项错误继续,取消后丢弃迟到资源,保手改正文及图文输入",
      mode: "cancel",
      expected: {
        mode: "cancel",
        priorErrorsContinue: true,
        canceledLateResultsDiscarded: true,
        sameGenerationNotRetried: true,
        editedSystemPreserved: true,
        draftImagesAndPausedInputPreserved: true,
        networkRequests: 0,
      },
    },
  ])(
    "resources真实宿主:$risk",
    async ({ mode, expected }) => {
      const dir = testDirectory(`resources-${mode}-`);
      try {
        const result = await promisify(execFile)(
          process.execPath,
          ["--import", "tsx", resolve("tests/helpers/resources-host.mjs"), mode, dir],
          {
            timeout: 15000,
            env: {
              ...process.env,
              CLAROOK_HOME: join(dir, "home"),
              CLAROOK_CONFIG: join(dir, "config.json"),
              CLAROOK_CREDENTIALS: join(dir, "no-credentials.json"),
            },
          },
        );
        expect(JSON.parse(result.stdout.trim())).toEqual(expected);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    20000,
  );
});
