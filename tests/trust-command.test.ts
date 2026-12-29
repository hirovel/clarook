// 单独一个文件:/trust 会重载会话,重载给整个进程的扩展模块换代号,同进程里按原地址导入扩展的用例会拿到另一份。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parseCommonArgs } from "../cli/args.js";
import { bootstrap } from "../cli/bootstrap.js";
import { projectTrustKey } from "../cli/project-trust.js";
import * as registry from "../cli/registry.js";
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
  const until = (text: string) => vi.waitFor(() => expect(menu()).toContain(text));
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
    expect(menu()).toContain("one.mjs");
    expect(menu()).toContain("command: ");
    expect(menu()).toContain("settings.json");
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
  } finally {
    if (host) await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
