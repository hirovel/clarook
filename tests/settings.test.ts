// 开关登记表:配置模板不钉表里的内置缺省;命令行解析认得表里的每个键(防失步);打字形态与显示;来源判定。

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyPreset, parseCommonArgs, settingsFromArgs, USAGE } from "../cli/args.js";
import { createBuiltinTools } from "../cli/sdk-default.js";
import { restoreSessionSetup } from "../cli/session-setup.js";
import {
  CONFIG_TEMPLATE,
  type KernelConfig,
  loadConfig,
  type Preset,
  unknownConfigKeys,
  unknownKeysNotice,
  unknownSettingKeys,
} from "../src/config.js";
import {
  defaultPreset,
  formatSetting,
  getSetting,
  MCP_SERVER_SETTINGS,
  PRESET_SETTINGS,
  parseSetting,
  SETTINGS,
  setSetting,
  settingDef,
  settingSource,
} from "../src/settings.js";

const config = (defaults: Preset): KernelConfig => ({
  default: "m",
  providers: { p: { protocol: "openai", baseUrl: "http://x", models: ["m"] } },
  defaults,
});

describe("开关登记表", () => {
  it("模板不钉内置缺省;每个键唯一;每组都有开关", () => {
    // 首次写出的配置不写内置缺省:之后改一个内置缺省,由模板生成的配置解析出的值跟着变。
    const def = settingDef("foldLines") as { builtin: unknown };
    const builtin = def.builtin;
    const dir = mkdtempSync(join(tmpdir(), "clarook-template-"));
    try {
      def.builtin = 7;
      const written = loadConfig(join(dir, "config.json")).config;
      const resolved = settingsFromArgs(applyPreset(parseCommonArgs([]), written));
      expect(getSetting(resolved, "foldLines")).toBe(getSetting(defaultPreset(), "foldLines"));
    } finally {
      def.builtin = builtin;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(CONFIG_TEMPLATE.defaults).toEqual({});
    expect(parseCommonArgs(["--extension-discovery", "user"]).extensionDiscovery).toBe("user");
    expect(() => parseCommonArgs(["--extension-discovery", "project"])).toThrow();
    expect(parseCommonArgs(["--lifecycle-error-policy", "stop"]).lifecycleErrorPolicy).toBe("stop");
    expect(() => parseCommonArgs(["--lifecycle-error-policy", "ignore"])).toThrow(
      "lifecycleErrorPolicy takes continue · stop",
    );
    expect(parseCommonArgs(["--input-error-policy", "continue"]).inputErrorPolicy).toBe("continue");
    expect(() => parseCommonArgs(["--input-error-policy", "ignore"])).toThrow(
      "inputErrorPolicy takes stop · continue",
    );
    // 配置文件里的登记键与命令行同一个解析器:值域外的值启动即报错,指明键、值、可选值与文件。
    expect(() => applyPreset(parseCommonArgs([]), config({ screen: "sideways" as "alt" }))).toThrow(
      /^Invalid screen "sideways" in defaults of .+config\.json: screen takes alt · main$/,
    );
    // JSON 形态也要和登记类型一致:列表写成字符串、文本写成数字都报同一种错,不留原值。
    const shape = (defaults: Record<string, unknown>) => () =>
      applyPreset(parseCommonArgs([]), config(defaults as Preset));
    expect(shape({ mcpReconnect: "github" })).toThrow(
      /^Invalid mcpReconnect "github" in defaults of .+: mcpReconnect takes a list of names$/,
    );
    expect(shape({ statusWidgets: "context cache" })).toThrow(
      "statusWidgets takes a list of names",
    );
    expect(shape({ compactionPrompt: 5 })).toThrow(
      /^Invalid compactionPrompt 5 in defaults of .+: compactionPrompt takes a string$/,
    );
    // 写错形态时不能照用:字符串的 extensions 会被拆成一个个字符。
    expect(shape({ extensions: "a.mjs" })).toThrow(
      /^Invalid extensions "a\.mjs" in defaults of .+: extensions takes a list of paths$/,
    );
    expect(shape({ systemPromptFile: 5 })).toThrow("systemPromptFile takes a path");
    expect(shape({ model: 5 })).toThrow(
      /^Invalid model 5 in defaults of .+: model takes a string$/,
    );
    for (const value of [0, 257, 1.5, "8"])
      expect(shape({ shellOutput: value })).toThrow(/shellOutput takes a (whole )?number/);
    expect(parseCommonArgs(["--shell-output", "256"]).shellOutput).toBe(256);
    // SDK 宿主直接给的值走同一个范围检查。
    for (const shellOutput of [0, 257, Number.NaN])
      expect(() => createBuiltinTools(".", { shellOutput })).toThrow("from 1 to 256");
    expect(shape({ compaction: "zip" })).toThrow(
      /^Invalid compaction "zip" in defaults of .+: unknown compaction strategy "zip"; choices: summary llm clear pipeline native, or a module path$/,
    );
    expect(
      applyPreset(parseCommonArgs([]), config({ mcpReconnect: ["github"] })).mcpReconnect,
    ).toEqual(["github"]);
    // prompt 段与 prompt.skills 段同样过登记表:命令行报的那一句(tests/kernel-edges.test.ts),配置里也报。
    expect(shape({ prompt: { instructionsAs: "sideways" } })).toThrow(
      /^Invalid prompt\.instructionsAs "sideways" in defaults of .+: prompt\.instructionsAs takes system · user$/,
    );
    expect(shape({ prompt: { sections: ["role", "bogus"] } })).toThrow(
      "prompt.sections: bogus is not one of",
    );
    expect(shape({ prompt: { memory: "yes" } })).toThrow("prompt.memory takes true or false");
    // 整段是对象的键:段本身和段里的每一项都核对。
    expect(shape({ prompt: "short" })).toThrow(/^Invalid prompt "short" in defaults of .+object$/);
    expect(shape({ tools: ["bash"] })).toThrow(
      /^Invalid tools \["bash"\] in defaults of .+object$/,
    );
    expect(shape({ tools: { disable: { bash: true } } })).toThrow(
      "tools.disable takes a list of names",
    );
    expect(shape({ facts: { repeats: "off" } })).toThrow("facts.repeats takes true or false");
    expect(shape({ prompt: { skills: { mode: "sometimes" } } })).toThrow(
      "prompt.skills.mode takes manual · auto",
    );
    expect(
      applyPreset(parseCommonArgs([]), config({ prompt: { skills: { include: "all" } } }))
        .skillsInclude,
    ).toBe("all");
    // 层里的 null 是“这一层不设”:会话里设成 none 的项恢复成 null,换回这份会话时照常解析,落到内置缺省。
    const at = "2026-12-16T00:00:00Z";
    const cleared = restoreSessionSetup(
      ["compactionPrompt", "compactionMaxTokens", "foldLines"].map((key) => ({
        type: "ext/event" as const,
        at,
        source: "setup",
        kind: "setting",
        payload: { key, scope: "session" },
      })),
      defaultPreset(),
    ).setup.values;
    expect(cleared).toMatchObject({ compactionPrompt: null, compactionMaxTokens: null });
    const back = applyPreset(parseCommonArgs([]), config(cleared));
    expect([back.compactionPrompt, back.compactionMaxTokens, back.foldLines]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
    expect(parseCommonArgs(["--compaction", "llm"]).compaction).toBe("llm");
    const keys = SETTINGS.map((s) => s.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("命令行解析认得表里的每个键:写进 defaults 的非缺省值都到了参数里", () => {
    // 每个键给一个与内置不同的值,经 applyPreset 后必须能在 CommonArgs 里找到。
    const probe: Record<string, unknown> = {
      "codemode.availability": "on",
      "codemode.mode": "only",
      "codemode.store": "ephemeral",
      "codemode.memoryLimitMiB": 128,
      "codemode.timeoutMs": 500,
      "codemode.maxWorkers": 3,
      "codemode.queueTimeoutMs": 400,
      "codemode.maxOutputTokens": 5000,
      "codemode.inlineBudget": 2000,
      screen: "main",
      fold: false,
      foldLines: 7,
      foldSteps: 9,
      externalEditor: "vim -f",
      doubleEscape: "none",
      statusStyle: "tiles",
      theme: "raven",
      inlineImages: "kitty",
      mermaid: "final",
      animation: "steady",
      redraw: "rows",
      imageWidthCells: 80,
      statusWidgets: ["model", "queue"],
      showCostEstimate: true,
      results: { bash: "all" },
      compactionReserve: 12345,
      compactionRatio: 0.8,
      compactionTiming: "before-request",
      compactionPrompt: "minimal",
      compactionMaxTokens: 0,
      compactionAcceptance: "smaller",
      compactionAppendCallPaths: true,
      compactionLogPointer: false,
      "facts.repeats": false,
      "facts.slow": false,
      "facts.date": false,
      plan: true,
      searchTools: true,
      powershell: true,
      fileHistory: false,
      planReminder: 3,
      autoRetry: false,
      "prompt.sections": ["role", "env"],
      "prompt.instructionsAs": "user",
      "prompt.memory": true,
      "prompt.claudeInstructions": false,
      "prompt.claudeCommands": false,
      "prompt.skills.mode": "auto",
      "prompt.skills.include": ["review"],
      "prompt.skills.load": "tool",
      "prompt.skills.sources": { "user-clarook": "off", "./custom skills": "on" },

      "tools.disable": ["bash"],
      mcpReconnect: ["browser"],
      modelCycle: ["p/*", "m:high"],
      extensions: ["./my tools/a, b.mjs"],
      systemPromptFile: "./my prompts/system.md",
      appendSystemPromptFile: "append.md",
      saveInputs: false,
      sessionSync: "full",
      toolPrompts: "rules",
      inputErrorPolicy: "continue",
      lifecycleErrorPolicy: "stop",
      extensionOptions: { [resolve("extension.mjs")]: { enabled: false, label: "review" } },
      extensionDiscovery: "off",
      subagent: true,
      maxSteps: 42,
      maxCost: 0.5,
      review: "changes",
      reviewModel: "p/m",
      "subagents.maxSteps": 12,
      "subagents.depth": 3,
      "subagents.maxConcurrent": 4,
      "subagents.completion": "notify",
      projectTrust: "never",
      compaction: "native",
      compactionTrigger: "manual",
      preservation: "tokens 5000",
      execution: "parallel",
      steering: "turn",
      parts: { approve: "guard.mjs", steering: "builtin" },
      steeringMode: "all",
      followUpMode: "all",
      afterEdit: "true",
      shellOutput: 16,
      notify: "off",
      checkUpdates: false,
      cacheWarming: "idle",
      cacheRetention: "long",
      offline: true,
      effort: "high",
      model: "p/m",
    };
    for (const s of PRESET_SETTINGS)
      expect(probe, `probe value for ${s.key}`).toHaveProperty(s.key);
    let defaults: Preset = {};
    for (const [k, v] of Object.entries(probe)) defaults = setSetting(defaults, k, v);
    // 未知键清单与登记表同步:登记过的每个键写进 defaults、预设或项目设置层都不报。
    expect(unknownSettingKeys(defaults)).toEqual([]);
    expect(unknownConfigKeys({ ...config(defaults), presets: { p: defaults } })).toEqual([]);
    const args = applyPreset(parseCommonArgs([]), config(defaults));
    const seen: Record<string, unknown> = {
      ...Object.fromEntries(
        Object.entries(args.codemode ?? {}).map(([key, value]) => [`codemode.${key}`, value]),
      ),
      screen: args.screen,
      fold: args.fold,
      foldLines: args.foldLines,
      foldSteps: args.foldSteps,
      externalEditor: args.externalEditor,
      doubleEscape: args.doubleEscape,
      statusStyle: args.statusStyle,
      theme: args.theme,
      inlineImages: args.inlineImages,
      mermaid: args.mermaid,
      animation: args.animation,
      redraw: args.redraw,
      imageWidthCells: args.imageWidthCells,
      statusWidgets: args.statusWidgets,
      showCostEstimate: args.showCostEstimate,
      results: args.results,
      compactionReserve: args.compactionReserve,
      compactionRatio: args.compactionRatio,
      compactionTiming: args.compactionTiming,
      compactionPrompt: args.compactionPrompt,
      compactionMaxTokens: args.compactionMaxTokens,
      compactionAcceptance: args.compactionAcceptance,
      compactionAppendCallPaths: args.compactionAppendCallPaths,
      compactionLogPointer: args.compactionLogPointer,
      "facts.repeats": args.facts?.repeats,
      "facts.slow": args.facts?.slow,
      "facts.date": args.facts?.date,
      plan: args.plan,
      searchTools: args.searchTools,
      powershell: args.powershell,
      fileHistory: args.fileHistory,
      planReminder: args.planReminder,
      autoRetry: args.autoRetry,
      "prompt.sections": args.promptSections,
      "prompt.instructionsAs": args.instructionsAs,
      "prompt.memory": args.memory,
      "prompt.claudeInstructions": args.claudeInstructions,
      "prompt.claudeCommands": args.claudeCommands,
      "prompt.skills.mode": args.skillsMode,
      "prompt.skills.include": args.skillsInclude,
      "prompt.skills.load": args.skillsLoad,
      "prompt.skills.sources": args.skillsSources,

      "tools.disable": args.disabledTools,
      mcpReconnect: args.mcpReconnect,
      modelCycle: args.modelCycle,
      extensions: args.extensions,
      systemPromptFile: args.systemPromptFile,
      appendSystemPromptFile: args.appendSystemPromptFile,
      saveInputs: args.saveInputs,
      sessionSync: args.sessionSync,
      toolPrompts: args.toolPrompts,
      inputErrorPolicy: args.inputErrorPolicy,
      lifecycleErrorPolicy: args.lifecycleErrorPolicy,
      extensionOptions: args.extensionOptions,
      extensionDiscovery: args.extensionDiscovery,
      subagent: args.subagent,
      maxSteps: args.maxSteps,
      maxCost: args.maxCost,
      review: args.review,
      reviewModel: args.reviewModel,
      "subagents.maxSteps": args.subagentMaxSteps,
      "subagents.depth": args.subagentDepth,
      "subagents.maxConcurrent": args.subagentMaxConcurrent,
      "subagents.completion": args.subagentCompletion,
      projectTrust: args.projectTrust,
      compaction: args.compaction,
      compactionTrigger: args.compactionTrigger,
      preservation: args.preservation,
      execution: args.execution,
      steering: args.steering,
      parts: args.parts,
      steeringMode: args.steeringMode,
      followUpMode: args.followUpMode,
      afterEdit: args.afterEdit,
      shellOutput: args.shellOutput,
      notify: args.notify,
      checkUpdates: args.checkUpdates,
      cacheWarming: args.cacheWarming,
      cacheRetention: args.cacheRetention,
      offline: args.offline,
      effort: args.effort,
      model: args.model,
    };
    for (const s of PRESET_SETTINGS) expect(seen[s.key], s.key).toEqual(probe[s.key]);
    // 帮助与解析同步:parseCommonArgs 认得的每个旗标都写在 --help 里;报“已移除”的旧名不列。
    const source = readFileSync(resolve("cli/args.ts"), "utf8");
    const parser = source.slice(
      source.indexOf("export function parseCommonArgs"),
      source.indexOf("export const USAGE"),
    );
    const flags = [...parser.matchAll(/case "(--?[a-zA-Z][\w-]*)"/g)].map((m) => m[1] as string);
    const removed = (flag: string) => {
      try {
        parseCommonArgs([flag, "x"]);
        return false;
      } catch (error) {
        return /removed|no longer/.test((error as Error).message);
      }
    };
    const undocumented = flags.filter(
      (flag) => !removed(flag) && !new RegExp(`(?<![\\w-])${flag}(?![\\w-])`).test(USAGE),
    );
    expect(undocumented, "add a line for these flags to USAGE in cli/args.ts").toEqual([]);
    expect(
      applyPreset(
        parseCommonArgs(["--steering-mode", "one-at-a-time", "--follow-up-mode", "all"]),
        config({ steeringMode: "all", followUpMode: "one-at-a-time" }),
      ),
    ).toMatchObject({ steeringMode: "one-at-a-time", followUpMode: "all" });
    // tools.disable 的命令行入口:优先于配置;none 清空配置里的列表。
    for (const [flag, disabled] of [
      ["write,edit", ["write", "edit"]],
      ["none", []],
    ] as const)
      expect(
        applyPreset(parseCommonArgs(["--disable-tools", flag]), config(defaults)).disabledTools,
      ).toEqual(disabled);
    expect(() => parseCommonArgs(["--steering-mode", "batch"])).toThrow("steeringMode takes");
    // 预设里写 null 等于没写:沿用 defaults 里的列表,不解除它。
    expect(
      applyPreset(parseCommonArgs(["--preset", "open"]), {
        ...config({ tools: { disable: ["write"] } }),
        presets: { open: { tools: { disable: null } } as unknown as Preset },
      }).disabledTools,
    ).toEqual(["write"]);
    // --part 可重复,与配置按槽合并:命令行给的槽优先,其余槽沿用配置;未知槽在入口报错。
    expect(
      applyPreset(
        parseCommonArgs(["--part", "approve=b.mjs", "--part", "termination=builtin"]),
        config({ parts: { approve: "a.mjs", steering: "builtin" } }),
      ).parts,
    ).toEqual({ approve: "b.mjs", termination: "builtin", steering: "builtin" });
    expect(() => parseCommonArgs(["--part", "onInput=a.mjs"])).toThrow("not a selectable slot");
    expect(() => parseCommonArgs(["--follow-up-mode", "batch"])).toThrow("followUpMode takes");
    const explicitLimits = applyPreset(
      parseCommonArgs([
        "--max-steps",
        "none",
        "--subagent-max-steps",
        "inherit",
        "--subagent-depth",
        "2",
      ]),
      config({ maxSteps: 20, subagents: { maxSteps: 5, depth: 3 } }),
    );
    expect(explicitLimits.maxSteps).toBeUndefined();
    expect(explicitLimits).toMatchObject({ subagentMaxSteps: null, subagentDepth: 2 });
    expect(() => parseCommonArgs(["--max-steps", "0"])).toThrow("positive whole number");
    expect(
      parseCommonArgs(["--subagent-max-concurrent", "8", "--subagent-completion", "notify"]),
    ).toMatchObject({ subagentMaxConcurrent: 8, subagentCompletion: "notify" });
    expect(() => parseCommonArgs(["--subagent-max-concurrent", "0"])).toThrow(
      "positive whole number",
    );
    expect(() => parseCommonArgs(["--subagent-completion", "auto"])).toThrow();
    expect(parseCommonArgs(["--review", "changes", "--review-model", "p/m"])).toMatchObject({
      review: "changes",
      reviewModel: "p/m",
    });
    expect(() => parseCommonArgs(["--review", "always"])).toThrow();
    expect(
      applyPreset(
        { ...parseCommonArgs([]), preset: "nested" },
        {
          ...config({ subagents: { maxSteps: 5, depth: 1 } }),
          presets: { nested: { subagents: { depth: 3 } } },
        },
      ),
    ).toMatchObject({ subagentMaxSteps: 5, subagentDepth: 3 });
    expect(
      applyPreset(
        { ...parseCommonArgs([]), preset: "inherit" },
        {
          ...config({ subagents: { maxSteps: 5 } }),
          presets: { inherit: { subagents: { maxSteps: null } } },
        },
      ).subagentMaxSteps,
    ).toBeNull();
    expect(
      applyPreset(parseCommonArgs(["--hide-cost-estimate"]), config({ showCostEstimate: true }))
        .showCostEstimate,
    ).toBe(false);
    expect(
      applyPreset(parseCommonArgs(["--no-check-updates"]), config({ checkUpdates: true }))
        .checkUpdates,
    ).toBe(false);
    expect(parseCommonArgs(["--check-updates"]).checkUpdates).toBe(true);
    expect(
      applyPreset(parseCommonArgs(["--compaction-ratio", "0"]), config({ compactionRatio: 0.8 }))
        .compactionRatio,
    ).toBe(0);
    expect(parseCommonArgs(["--compaction-ratio", "0.65"]).compactionRatio).toBe(0.65);
    expect(
      applyPreset(
        parseCommonArgs([
          "--compaction-timing",
          "before-and-after-turn",
          "--compaction-prompt",
          "codex",
          "--compaction-max-tokens",
          "0",
          "--compaction-append-call-paths",
          "false",
          "--compaction-log-pointer",
          "true",
          "--compaction-acceptance",
          "complete",
        ]),
        config({
          compactionTiming: "before-request",
          compactionPrompt: "zcode",
          compactionMaxTokens: 20000,
          compactionAcceptance: "reduced",
          compactionAppendCallPaths: true,
          compactionLogPointer: false,
        }),
      ),
    ).toMatchObject({
      compactionTiming: "before-and-after-turn",
      compactionPrompt: "codex",
      compactionMaxTokens: 0,
      compactionAcceptance: "complete",
      compactionAppendCallPaths: false,
      compactionLogPointer: true,
    });
    expect(() => parseCommonArgs(["--compaction-append-call-paths", "maybe"])).toThrow(
      "compactionAppendCallPaths",
    );
    expect(
      applyPreset(parseCommonArgs(["--preset", "without-paths"]), {
        ...config({ compactionAppendCallPaths: true }),
        presets: { "without-paths": { compactionAppendCallPaths: false } },
      }).compactionAppendCallPaths,
    ).toBe(false);
    expect(() => parseCommonArgs(["--compaction-timing", "after-request"])).toThrow(
      "compactionTiming",
    );
    expect(() =>
      applyPreset(parseCommonArgs([]), config({ compactionTiming: "invalid" as never })),
    ).toThrow("compactionTiming");
    expect(
      applyPreset(parseCommonArgs(["--preset", "before"]), {
        ...config({ compactionTiming: "before-and-after-turn" }),
        presets: { before: { compactionTiming: "before-request" } },
      }).compactionTiming,
    ).toBe("before-request");
    for (const value of [-0.1, 1, Number.NaN])
      expect(() => applyPreset(parseCommonArgs([]), config({ compactionRatio: value }))).toThrow(
        "compactionRatio",
      );
  });

  it("配置里不认的键:模板与示例不报;用户取名的表不查;拼错给一行带建议的警告", () => {
    for (const file of ["config.demo.json", "config.relay.json"])
      expect(
        unknownConfigKeys(
          JSON.parse(readFileSync(new URL(`../examples/${file}`, import.meta.url), "utf8")),
        ),
        file,
      ).toEqual([]);
    expect(unknownConfigKeys(CONFIG_TEMPLATE)).toEqual([]);
    // 供应商名、预设名、模型价格、透传正文、工具名、MCP 服务器条目、按键动作都不当作未知键。
    const open = {
      ...config({ results: { anyTool: "all" }, extensionOptions: { "./x.mjs": { on: true } } }),
      providers: {
        "my relay": {
          protocol: "openai",
          baseUrl: "http://x",
          extraHeaders: { "X-Any": "1" },
          models: [{ name: "m", price: { input: 1, output: 2 }, extraBody: { anything: 1 } }],
        },
      },
      presets: { "any-name": { prompt: { skills: { sources: { "./my skills": "on" } } } } },
      toolPrompts: { descriptions: { anyTool: "text" } },
      subagents: { types: { reviewer: { description: "d", tools: ["read"] } } },
      mcp: { servers: { s: { command: "x", type: "stdio", exposure: "direct" } } },
      keybindings: { "app.exit": "ctrl+q" },
    } as KernelConfig;
    expect(unknownConfigKeys(open)).toEqual([]);
    const typo = {
      ...config({ compactionReserv: 5, facts: { slw: false } } as Preset),
      defualt: "typo",
      providers: {
        p: { protocol: "openai", baseUrl: "http://x", models: [{ name: "m", window: 1 }] },
      },
    } as unknown as KernelConfig;
    expect(unknownKeysNotice("/c.json", unknownConfigKeys(typo))).toBe(
      "Unknown key in /c.json: providers.p.models[0].window, defaults.compactionReserv (did you mean compactionReserve?), defaults.facts.slw (did you mean slow?), defualt (did you mean default?) · ignored",
    );
    expect(unknownSettingKeys({ foldLine: 3, zzzz: 1 })).toEqual([
      { path: "foldLine", suggestion: "foldLines" },
      { path: "zzzz" },
    ]);
    const many = Object.fromEntries(["a1", "a2", "a3", "a4", "a5", "a6", "a7"].map((k) => [k, 1]));
    expect(unknownKeysNotice("/s.json", unknownSettingKeys(many))).toBe(
      "Unknown key in /s.json: a1, a2, a3, a4, a5, and 2 more · ignored",
    );
    expect(unknownKeysNotice("/s.json", [])).toBeUndefined();
    // 键名会打在终端上:控制字符不原样回显,过长的截断且不去猜相近的键。
    expect(
      unknownKeysNotice(
        "/s.json",
        unknownSettingKeys({ "a\x1b]0;t\x07b\n": 1, ["k".repeat(5000)]: 1 }),
      ),
    ).toBe(`Unknown key in /s.json: a?]0;t?b?, ${"k".repeat(79)}… · ignored`);
  });

  it("MCP动态目标经CLI校验原服务器字段,不进入defaults或会话方案", () => {
    expect(PRESET_SETTINGS.length + MCP_SERVER_SETTINGS.length).toBe(SETTINGS.length);
    const args = parseCommonArgs([
      "--mcp-exposure",
      "docs.v2=deferred",
      "--mcp-tool-exposure",
      'docs.v2={"read_*":"direct","delete_*":"hidden"}',
      "--mcp-exposure",
      "__proto__=hidden",
      "--mcp-tool-exposure",
      '__proto__={"__proto__":"direct"}',
      "--mcp-exposure",
      "constructor=direct",
    ]);
    for (const def of MCP_SERVER_SETTINGS) {
      const expected =
        def.field === "exposure" ? "deferred" : { "read_*": "direct", "delete_*": "hidden" };
      expect(args.mcpOverrides?.["docs.v2"]?.[def.field], def.key).toEqual(expected);
    }
    expect(Object.hasOwn(args.mcpOverrides ?? {}, "__proto__")).toBe(true);
    const prototypeServer = Object.getOwnPropertyDescriptor(args.mcpOverrides, "__proto__")?.value;
    expect(prototypeServer).toEqual({
      exposure: "hidden",
      toolExposure: JSON.parse('{"__proto__":"direct"}'),
    });
    expect(args.mcpOverrides?.constructor).toEqual({ exposure: "direct" });
    expect(Object.getPrototypeOf(args.mcpOverrides)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(prototypeServer.toolExposure)).toBe(Object.prototype);
    expect(parseCommonArgs(["--mcp-exposure", "docs=codemode"]).mcpOverrides?.docs?.exposure).toBe(
      "codemode",
    );
    expect(defaultPreset()).not.toHaveProperty("mcp");
    expect(settingsFromArgs(args)).not.toHaveProperty("mcp");
    expect(applyPreset(args, config({})).mcpOverrides).toEqual(args.mcpOverrides);
    for (const [flag, bad] of [
      ["--mcp-exposure", ""],
      ["--mcp-exposure", "=direct"],
      ["--mcp-exposure", "docs="],
      ["--mcp-exposure", "docs=codemode-deferred"],
      ["--mcp-tool-exposure", 'docs={"read":"all"}'],
      ["--mcp-tool-exposure", 'docs={" ":"hidden"}'],
      ["--mcp-tool-exposure", "docs=null"],
      ["--mcp-tool-exposure", "docs=[]"],
      ["--mcp-tool-exposure", "docs={"],
    ])
      expect(() => parseCommonArgs([flag as string, bad as string])).toThrow();
    expect(() => parseCommonArgs(["--mcp-exposure"])).toThrow("requires a value");
    expect(
      parseCommonArgs(["--mcp-tool-exposure", "docs={}"]).mcpOverrides?.docs?.toolExposure,
    ).toEqual({});
  });

  it("代码设置逐字段继承,CLI覆盖且启动快照保留;资源边界在入口拒绝", () => {
    const flags = [
      "--codemode-availability",
      "on",
      "--codemode-mode",
      "only",
      "--codemode-store",
      "ephemeral",
      "--codemode-memory-limit-mib",
      "128",
      "--codemode-timeout-ms",
      "0",
      "--codemode-max-workers",
      "3",
      "--codemode-queue-timeout-ms",
      "400",
      "--codemode-max-output-tokens",
      "5000",
      "--codemode-inline-budget",
      "2000",
    ];
    const cli = parseCommonArgs(flags);
    expect(cli.codemode).toEqual({
      availability: "on",
      mode: "only",
      store: "ephemeral",
      memoryLimitMiB: 128,
      timeoutMs: 0,
      maxWorkers: 3,
      queueTimeoutMs: 400,
      maxOutputTokens: 5000,
      inlineBudget: 2000,
    });
    const layered = applyPreset(
      parseCommonArgs(["--preset", "code", "--codemode-timeout-ms", "0"]),
      {
        ...config({ codemode: { availability: "off", memoryLimitMiB: 128, timeoutMs: 20 } }),
        presets: { code: { codemode: { availability: "on", maxWorkers: 3, timeoutMs: 10 } } },
      },
    );
    expect(layered.codemode).toEqual({
      availability: "on",
      memoryLimitMiB: 128,
      timeoutMs: 0,
      maxWorkers: 3,
    });
    expect(settingsFromArgs(layered).codemode).toMatchObject({
      ...layered.codemode,
      queueTimeoutMs: 60000,
      maxOutputTokens: 10000,
      inlineBudget: 3000,
    });
    for (const [flag, value] of [
      ["availability", "always"],
      ["mode", "off"],
      ["store", "global"],
      ["memory-limit-mib", "0"],
      ["max-workers", "0"],
      ["timeout-ms", "-1"],
      ["queue-timeout-ms", "1.5"],
      ["max-output-tokens", "Infinity"],
      ["inline-budget", ""],
      ["queue-timeout-ms", "2147483648"],
    ])
      expect(() => parseCommonArgs([`--codemode-${flag}`, value as string])).toThrow();
    expect(() => applyPreset(parseCommonArgs([]), config({ codemode: { maxWorkers: 0 } }))).toThrow(
      "positive whole number",
    );
    expect(
      PRESET_SETTINGS.filter((def) => def.key.startsWith("codemode.")).every(
        (def) => def.scope === "next start",
      ),
    ).toBe(true);
  });

  it("按路径读写:写 undefined 删项,空对象一并删;不改原对象", () => {
    const a: Preset = { facts: { repeats: true } };
    const b = setSetting(a, "facts.slow", false);
    expect(b).toEqual({ facts: { repeats: true, slow: false } });
    expect(a).toEqual({ facts: { repeats: true } });
    const c = setSetting(setSetting(b, "facts.repeats", undefined), "facts.slow", undefined);
    expect(c).toEqual({});
    expect(getSetting({ prompt: { skills: { load: "tool" } } }, "prompt.skills.load")).toBe("tool");
    expect(getSetting({}, "prompt.skills.load")).toBeUndefined();
  });

  it("打字形态 → 值,值 → 显示;错值的话是给人看的一句", () => {
    const def = (k: string) => settingDef(k) as NonNullable<ReturnType<typeof settingDef>>;
    expect(parseSetting(def("fold"), "off")).toBe(false);
    expect(parseSetting(def("mcp.servers.*.exposure"), "hidden")).toBe("hidden");
    expect(parseSetting(def("mcp.servers.*.toolExposure"), '{"get_*":"deferred"}')).toEqual({
      "get_*": "deferred",
    });
    expect(formatSetting(def("mcp.servers.*.toolExposure"), { "get_*": "deferred" })).toBe(
      '{"get_*":"deferred"}',
    );
    expect(parseSetting(def("foldSteps"), "12")).toBe(12);
    expect(parseSetting(def("compactionRatio"), "0.8")).toBe(0.8);
    for (const bad of ["-0.1", "1", "many", "none", ""])
      expect(() => parseSetting(def("compactionRatio"), bad)).toThrow("compactionRatio");
    expect(parseSetting(def("maxSteps"), "none")).toBeUndefined();
    expect(parseSetting(def("subagents.maxSteps"), "inherit")).toBeNull();
    for (const key of ["maxSteps", "subagents.maxSteps", "subagents.depth"])
      for (const bad of ["0", "-1", "1.5", "Infinity", ""])
        expect(() => parseSetting(def(key), bad)).toThrow("positive whole number");
    expect(() => parseSetting(def("subagents.depth"), "none")).toThrow("positive whole number");
    expect(formatSetting(def("subagents.maxSteps"), null)).toBe("inherit");
    expect(parseSetting(def("maxCost"), "0.035")).toBe(0.035);
    expect(parseSetting(def("maxCost"), "none")).toBeUndefined();
    for (const bad of ["0", "-1", "Infinity", "five", ""])
      expect(() => parseSetting(def("maxCost"), bad)).toThrow("maxCost takes US dollars");
    expect(parseSetting(def("notify"), "always")).toBe("always");
    expect(parseSetting(def("results"), "read head bash all")).toEqual({
      read: "head",
      bash: "all",
    });
    expect(parseSetting(def("prompt.sections"), "role,env")).toEqual(["role", "env"]);
    expect(parseSetting(def("tools.disable"), "bash fetch")).toEqual(["bash", "fetch"]);
    // 带空格的一个路径不拆;多个路径写成 JSON 列表。
    expect(parseSetting(def("extensions"), "./my tools/a.mjs")).toEqual(["./my tools/a.mjs"]);
    expect(parseSetting(def("extensions"), '["a.mjs","./b, c.mjs"]')).toEqual([
      "a.mjs",
      "./b, c.mjs",
    ]);
    expect(() => parseSetting(def("extensions"), '["a.mjs",1]')).toThrow("list of paths");
    expect(
      parseSetting(def("prompt.skills.sources"), '{"./custom  skills":"on","user-clarook":"off"}'),
    ).toEqual({ "./custom  skills": "on", "user-clarook": "off" });
    for (const bad of ["[]", "null", '{"":"on"}', '{"./skills":true}'])
      expect(() => parseSetting(def("prompt.skills.sources"), bad)).toThrow();
    expect(() => parseSetting(def("foldSteps"), "many")).toThrow("whole number");
    expect(() => parseSetting(def("notify"), "loud")).toThrow("unfocused · always · off");
    expect(() => parseSetting(def("prompt.sections"), "role,nope")).toThrow("nope is not one of");
    expect(() => parseSetting(def("results"), "read")).toThrow("pairs");
    expect(formatSetting(def("fold"), false)).toBe("off");
    expect(formatSetting(def("tools.disable"), undefined)).toBe("none");
    expect(formatSetting(def("results"), { read: "count", bash: "tail", edit: "count" })).toBe(
      "read count · bash tail · 1 more",
    );
    expect(formatSetting(def("prompt.sections"), ["role", "env"])).toBe("role · env");
  });

  it("来源:预设 > 配置 > 内置;都不等就是命令行", () => {
    const def = settingDef("foldSteps") as NonNullable<ReturnType<typeof settingDef>>;
    const layers = { defaults: { foldSteps: 5 }, preset: { foldSteps: 7 }, presetName: "long" };
    expect(settingSource(def, 7, layers)).toBe("preset long");
    expect(settingSource(def, 5, layers)).toBe("config");
    expect(settingSource(def, 6, { ...layers, project: { foldSteps: 6 } })).toBe(
      "project settings",
    );
    expect(settingSource(def, 3, {})).toBe("built-in");
    expect(settingSource(def, 9, layers)).toBe("flag");
    const parts = settingDef("parts") as NonNullable<ReturnType<typeof settingDef>>;
    const partLayers = {
      defaults: { parts: { steering: "builtin" } },
      preset: { parts: { approve: "a.mjs" } },
      presetName: "long",
    };
    expect(settingSource(parts, { approve: "a.mjs", steering: "builtin" }, partLayers)).toBe(
      "preset long + config",
    );
    expect(
      settingSource(parts, { approve: "a.mjs", steering: "builtin", execution: "x" }, partLayers),
    ).toBe("flag");
    // extensionOptions 也从项目层合并,同一扩展的字段可以分属两层。
    const options = settingDef("extensionOptions") as NonNullable<ReturnType<typeof settingDef>>;
    expect(
      settingSource(
        options,
        { "/e1.mjs": { a: "1", b: "2" }, "/e2.mjs": { c: "3" } },
        {
          project: { extensionOptions: { "/e1.mjs": { a: "1" } } },
          defaults: { extensionOptions: { "/e1.mjs": { b: "2" }, "/e2.mjs": { c: "3" } } },
        },
      ),
    ).toBe("project settings + config");
  });
});
