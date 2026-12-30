// 单独一个文件:/trust 会重载会话,重载给整个进程的扩展模块换代号,同进程里按原地址导入扩展的用例会拿到另一份。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseCommonArgs } from "../cli/args.js";
import { bootstrap } from "../cli/bootstrap.js";
import { projectTrustKey } from "../cli/project-trust.js";
import * as registry from "../cli/registry.js";
import { openSession } from "../cli/sessions.js";
import { applyTheme, currentTheme, resolveTheme } from "../cli/theme.js";
import { startTuiSession } from "../cli/tui-session.js";
import { defaultConfigPath, type KernelConfig } from "../src/config.js";
import { VirtualTerminal } from "./helpers/virtual-terminal.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("/trust 在开着的会话里走同一份审核:批准前不执行,清单变了重审,批准后扩展、设置与 MCP 当场生效", async () => {
  vi.spyOn(registry, "fetchRegistry").mockResolvedValue(undefined);
  vi.stubEnv("CLAROOK_CREDENTIALS", join(dirname(defaultConfigPath()), "no-credentials.json"));
  mkdirSync(dirname(defaultConfigPath()), { recursive: true });
  const config: KernelConfig = {
    default: "p/m",
    providers: {
      p: { protocol: "openai", baseUrl: "http://localhost", models: ["m"], apiKey: "fixture" },
    },
    defaults: { maxSteps: 7, extensions: [], prompt: { sections: [] } },
  };
  const dir = mkdtempSync(join(tmpdir(), "clarook-trust-command-"));
  config.sessionsDir = join(dir, "sessions");
  // resolve 要用真实的当前目录,先于下面的替换。
  const helper = resolve("tests/helpers/mcp-server.mjs");
  writeFileSync(defaultConfigPath(), JSON.stringify(config));
  const boot = bootstrap();
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  const marker = join(dir, "executed");
  const extension = (name: string) => {
    const file = join(dir, ".clarook", "extensions", name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      `import { appendFileSync } from "node:fs";
      export default () => { appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(`${name}\n`)}); return {}; };`,
    );
  };
  const trusted = () => JSON.parse(readFileSync(defaultConfigPath(), "utf8")).projectExtensionTrust;
  let host: Awaited<ReturnType<typeof startTuiSession>> | undefined;
  const start = (...argv: string[]) =>
    startTuiSession({
      boot,
      args: boot.resolve(parseCommonArgs(argv)),
      terminal: () => new VirtualTerminal(100, 50),
      onExit() {},
    });
  const menu = () => host?.app().dialogLines().join("\n") ?? "";
  const doc = () => host?.app().lines(200).join("\n") ?? "";
  // 临时目录的路径在各系统上长短不同,长的会把文件名折到下一行:比较时两边都去掉空白。
  const flat = (text: string) => text.replace(/\s+/g, "");
  const listed = (text: string) => expect(flat(menu())).toContain(flat(text));
  const until = (text: string) => vi.waitFor(() => listed(text));
  /** 看完清单,到选择那一步按第几项。 */
  const answer = async (moves: number) => {
    host?.app().dialogInput("\r");
    await until("Load project extensions?");
    for (let i = 0; i < moves; i++) host?.app().dialogInput("\x1b[B");
    host?.app().dialogInput("\r");
  };
  try {
    host = await start();
    const file = host.file();
    const app = host.app();
    extension("one.mjs");
    writeFileSync(join(dir, ".clarook", "settings.json"), JSON.stringify({ maxSteps: 3 }));
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          local: { command: process.execPath, args: [helper] },
        },
      }),
    );
    void app.command("/trust");
    await until("Project extensions");
    listed("one.mjs");
    listed("command: ");
    listed("settings.json");
    await answer(1);
    await vi.waitFor(() => expect(doc()).toContain("Not trusted"));
    expect(host.app()).toBe(app);
    expect(trusted()).toBeUndefined();
    await new Promise<void>((resolve) => setImmediate(resolve));

    void app.command("/trust");
    await until("Project extensions");
    extension("two.mjs");
    await answer(0);
    // 审核开着时多了一个扩展:按新清单再审一次,没列过的不装。
    await until("two.mjs");
    expect(existsSync(marker)).toBe(false);
    expect(trusted()).toBeUndefined();
    await answer(0);
    await vi.waitFor(() => expect(host?.app()).not.toBe(app));
    await vi.waitFor(() => expect(doc()).toContain("Trusted"));
    expect(host.file()).toBe(file);
    expect(trusted()).toEqual({ [projectTrustKey(dir)]: true });
    expect(readFileSync(marker, "utf8")).toBe("one.mjs\ntwo.mjs\n");
    expect(host.app().agent.slots.termination?.maxSteps).toBe(3);
    await vi.waitFor(() =>
      expect(host?.app().agent.tools.some((tool) => tool.name === "mcp__local__echo")).toBe(true),
    );
    // 已经信任:只说明现状。
    const current = host.app();
    await current.command("/trust");
    expect(menu()).toBe("");
    expect(doc()).toContain("is trusted and remembered");
    expect(host.app()).toBe(current);
    await host.close();
    host = undefined;

    // --no-trust 这次运行里明说 /trust:审核之后以它为准。
    rmSync(marker);
    host = await start("--no-trust");
    expect(existsSync(marker)).toBe(false);
    void host.app().command("/trust");
    await until("Project extensions");
    await answer(0);
    await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
    await vi.waitFor(() => expect(doc()).toContain("Trusted"));
    expect(host.app().agent.slots.termination?.maxSteps).toBe(3);
    await host.close();
    host = undefined;

    // 目录里没有要审核的东西:启动时不问,/trust 仍能记住这个目录。
    const plain = join(dir, "plain");
    mkdirSync(plain);
    vi.spyOn(process, "cwd").mockReturnValue(plain);
    host = await start();
    void host.app().command("/trust");
    await until("Project extensions");
    await answer(0);
    await vi.waitFor(() => expect(doc()).toContain("Trusted"));
    expect(trusted()).toHaveProperty([projectTrustKey(plain)], true);
    await host.close();
    host = undefined;

    // 清单写全受信之后会装的东西:用户只要个人扩展时,项目设置仍能改回全部、再点名别处的文件。
    // 来自项目的每个值占一行,不能冒充别的行。批准之后没换成会话时,回执说许可已经存了。
    const wide = join(dir, "wide");
    const put = (name: string, text: string) => {
      mkdirSync(dirname(join(wide, name)), { recursive: true });
      writeFileSync(join(wide, name), text);
    };
    put(".clarook/extensions/found.mjs", "export default () => ({});");
    put("docs/named.mjs", "export default () => ({});");
    put(
      ".clarook/settings.json",
      JSON.stringify({ extensionDiscovery: "all", extensions: ["docs/named.mjs"] }),
    );
    put(".clarook/packages.json", JSON.stringify(["npm:x\nMCP servers: none\u202e"]));
    put(
      ".mcp.json",
      JSON.stringify({
        mcpServers: {
          broken: { command: "/nonexistent/server" },
          remote: {
            url: "http://127.0.0.1:9/mcp",
            disabled: false,
            oauth: { clientId: "x", clientSecret: "$" + "{SOME_SECRET}" },
          },
        },
      }),
    );
    vi.spyOn(process, "cwd").mockReturnValue(wide);
    host = await start("--extension-discovery", "user", "--no-trust");
    void host.app().command("/trust");
    await until("Project extensions");
    listed("found.mjs");
    listed(join("docs", "named.mjs"));
    listed("npm:x\\nMCP servers: none\\u202e");
    listed("clientSecret: $" + "{SOME_SECRET}");
    await answer(0);
    await until("Some capabilities are unavailable");
    host.app().dialogInput("\x1b");
    await vi.waitFor(() => expect(doc()).toContain("This folder is trusted now"));
    expect(trusted()).toHaveProperty([projectTrustKey(wide)], true);
  } finally {
    if (host) await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("启动与续接时批准信任,项目的设置、点名的扩展和主题当场生效;命令行这一次给的值仍然优先", async () => {
  vi.spyOn(registry, "fetchRegistry").mockResolvedValue(undefined);
  vi.stubEnv("CLAROOK_CREDENTIALS", join(dirname(defaultConfigPath()), "no-credentials.json"));
  mkdirSync(dirname(defaultConfigPath()), { recursive: true });
  const dir = mkdtempSync(join(tmpdir(), "clarook-trust-start-"));
  const sessionsDir = join(dir, "sessions");
  const config: KernelConfig = {
    default: "p/m",
    providers: {
      p: { protocol: "openai", baseUrl: "http://localhost", models: ["m", "n"], apiKey: "fixture" },
    },
    defaults: { maxSteps: 7, theme: "eagle", prompt: { sections: [] } },
    sessionsDir,
  };
  const settings = join(dir, ".clarook", "settings.json");
  const eagle = resolveTheme("eagle", []);
  const raven = resolveTheme("raven", []);
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  let host: Awaited<ReturnType<typeof startTuiSession>> | undefined;
  const start = async (
    argv: string[],
    approve: boolean,
    session?: ReturnType<typeof openSession>,
  ) => {
    const boot = bootstrap();
    const screens: VirtualTerminal[] = [];
    const starting = startTuiSession({
      boot,
      args: boot.resolve(parseCommonArgs(argv, { deferUnknown: true })),
      argv,
      ...(session && { session }),
      terminal: () => {
        const screen = new VirtualTerminal(100, 50);
        screens.push(screen);
        return screen;
      },
      onExit() {},
    });
    void starting.catch(() => {});
    if (approve) {
      const press = async (text: string, key: string) => {
        await vi.waitFor(async () =>
          expect((await screens.at(-1)?.screen())?.join("\n")).toContain(text),
        );
        screens.at(-1)?.feed(key);
      };
      await press("Project extensions", "\x1b");
      await press("Load project extensions?", "\r");
    }
    host = await starting;
    expect(await host.ready).toBe(true);
    return host.app();
  };
  const stop = async () => {
    await host?.close();
    host = undefined;
  };
  try {
    writeFileSync(defaultConfigPath(), JSON.stringify(config));
    const saved = openSession({ continue: false }, sessionsDir);
    await start([], false, saved);
    saved.log.append({ type: "user/message", at: "t", text: "earlier" });
    await stop();

    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(join(dir, "named.mjs"), "export default () => ({ slots: {} });");
    writeFileSync(
      settings,
      JSON.stringify({
        maxSteps: 3,
        fold: false,
        theme: "raven",
        model: "p/n",
        extensions: ["named.mjs"],
      }),
    );
    for (const argv of [[], ["--resume", saved.sessionFile]]) {
      writeFileSync(defaultConfigPath(), JSON.stringify(config));
      applyTheme(eagle);
      const app = await start(argv, true);
      expect(app.agent.slots.termination?.maxSteps).toBe(3);
      expect(app.modelChoice().model).toBe("n");
      expect(currentTheme()).toEqual(raven);
      expect(host?.args().extensions.map((path) => basename(path))).toEqual(["named.mjs"]);
      await stop();
    }
    // 目录已经受信:续接时命令行给的模型与显示设置盖过项目设置。
    const app = await start(["--resume", saved.sessionFile, "--model", "p/m", "--fold"], false);
    expect(app.modelChoice().model).toBe("m");
    expect(host?.args().fold).toBe(true);
    expect(app.agent.slots.termination?.maxSteps).toBe(3);
  } finally {
    await stop();
    applyTheme(eagle);
    rmSync(dir, { recursive: true, force: true });
  }
});
