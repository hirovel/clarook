// 模型登记簿:能力数据的顺序(模型配置 > models.dev > 供应商配置 > 假设)、三级推导、缓存与超时、内置快照、
// 行注与出处;登录对话框里服务器多出来的模型可选并写进配置。
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseCommonArgs } from "../cli/args.js";
import { bootstrap } from "../cli/bootstrap.js";
import {
  ProviderRegistry,
  type VirtualModelDefinition,
  type VirtualModelRouteRequest,
} from "../cli/provider-registry.js";
import {
  ASSUMED_CONTEXT,
  capabilityNote,
  catalogProtocol,
  catalogProviders,
  closestConfigured,
  describeCapabilities,
  describeInferred,
  fetchRegistry,
  inferModelConfig,
  loadRegistrySync,
  lookupModel,
  type Registry,
  refreshRegistry,
  registryCachePath,
  registryProviderId,
  resolveCapabilities,
  SNAPSHOT,
  slimRegistry,
} from "../cli/registry.js";
import { type LoginDeps, LoginDialog } from "../cli/tui-login.js";
import { checkForUpdate, installedVersion, selfUpdate } from "../cli/update-check.js";
import {
  addModel,
  CONFIG_TEMPLATE,
  defaultConfigPath,
  type KernelConfig,
  type ProviderConfig,
} from "../src/config.js";
import { EventLog } from "../src/log.js";
import { composeContext } from "../src/messages.js";
import type { ModelResolveRequest } from "../src/model.js";
import { openaiCompat } from "../src/providers/openai-chat.js";
import { testDirectory } from "./helpers/setup.js";
import { stripAnsi } from "./helpers/virtual-terminal.js";

const REG: Registry = {
  deepseek: {
    id: "deepseek",
    models: {
      "deepseek-v4-flash-vision-exp": {
        id: "deepseek-v4-flash-vision-exp",
        reasoning: true,
        reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }],
        limit: { context: 1_000_000, output: 384_000 },
        cost: { input: 0.098, output: 0.196, cache_read: 0.028 },
        modalities: { input: ["text", "image"] },
      },
      "deepseek-v4-pro": {
        id: "deepseek-v4-pro",
        limit: { context: 1_000_000, output: 384_000 },
        cost: { input: 1, output: 2 },
        modalities: { input: ["text"] },
      },
    },
  },
  other: { models: { "some-model": { id: "some-model", limit: { context: 32000 } } } },
};

const DS: ProviderConfig = {
  protocol: "openai",
  baseUrl: "https://api.deepseek.com",
  models: [
    { name: "deepseek-v4-pro", contextWindow: 131072, price: { input: 1, output: 2 } },
    { name: "deepseek-v4-flash", effortLevels: ["low", "high"] },
  ],
};

describe("启动版本检查", () => {
  it("读取本机包版本,按语义版本比较;只返回可确认的新稳定版本", async () => {
    expect(installedVersion()).toMatch(/^\d+\.\d+\.\d+$/);
    const check = (data: unknown, currentVersion = "0.1.2") =>
      checkForUpdate({
        currentVersion,
        fetchImpl: async () => Response.json(data),
      });
    expect(await check({ version: "0.1.10" })).toEqual({ current: "0.1.2", latest: "0.1.10" });
    for (const data of [
      { version: "0.1.2" },
      { version: "0.1.1" },
      { version: "0.2.0-beta.1" },
      { version: "not a version" },
      {},
      null,
    ])
      expect(await check(data)).toBeUndefined();
    // 自更新:确有新版本才执行,版本写死为比较过的那个;force 在版本相同时也执行。
    const runs: string[][] = [];
    const update = (version: unknown, extra: Partial<Parameters<typeof selfUpdate>[0]> = {}) =>
      selfUpdate({
        currentVersion: "0.1.2",
        checkout: false,
        fetchImpl: async () => (version === null ? Response.error() : Response.json({ version })),
        run: (command, args) => {
          runs.push([command, ...args]);
          return 0;
        },
        ...extra,
      });
    // 更新命令把新版本写进包目录后,结果带上跨过的各版本说明;没变的目录不带。
    const installed = testDirectory("self-update-");
    const release = (version: string) =>
      writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "clarook", version }));
    release("0.1.2");
    writeFileSync(
      join(installed, "CHANGELOG.md"),
      "## [Unreleased]\n- pending\n\n## [0.1.10] - 2026-11-01\n- newest\n\n## [0.1.3]\n- middle\n\n## [0.1.2]\n- old\n",
    );
    const noted = await update("0.1.10", {
      root: installed,
      run: () => {
        release("0.1.10");
        return 0;
      },
    });
    expect(noted.notes).toContain("newest");
    expect(noted.notes).toContain("middle");
    expect(noted.notes).not.toMatch(/old|pending/);
    expect(
      (await update("0.1.10", { root: testDirectory("self-update-empty-") })).notes,
    ).toBeUndefined();
    runs.length = 0;
    expect(await update("0.1.10")).toMatchObject({ ok: true });
    expect(await update("0.1.2")).toEqual({ ok: true, message: "Clarook 0.1.2 is up to date." });
    expect(
      await update("0.1.2", {
        force: true,
        command: ["mise", "use", "-g", "npm:{packageName}@{version}", "{installSpec}"],
      }),
    ).toMatchObject({ ok: true });
    expect(runs).toEqual([
      ["npm", "install", "-g", "clarook@0.1.10"],
      ["mise", "use", "-g", "npm:clarook@0.1.2", "clarook@0.1.2"],
    ]);
    // 查不到注册表、源码检出、空命令都不执行;命令失败如实报告。
    for (const [version, extra] of [
      [null, {}],
      ["0.2.0-beta.1", {}],
      ["0.1.10", { checkout: true }],
      ["0.1.10", { command: [] }],
    ] as const)
      expect(await update(version, extra)).toMatchObject({ ok: false });
    expect(runs).toHaveLength(2);
    expect(await update("0.1.10", { run: () => 3 })).toEqual({
      ok: false,
      message: "Update command failed (exit 3): npm install -g clarook@0.1.10",
    });
  });

  it("网络失败、非成功响应、超时和主动取消均结束检查;不重试", async () => {
    let calls = 0;
    expect(
      await checkForUpdate({
        currentVersion: "0.1.0",
        fetchImpl: async () => {
          calls++;
          throw new Error("offline");
        },
      }),
    ).toBeUndefined();
    expect(calls).toBe(1);
    expect(
      await checkForUpdate({
        currentVersion: "0.1.0",
        fetchImpl: async () => new Response("rate limited", { status: 429 }),
      }),
    ).toBeUndefined();
    const waiting: typeof fetch = async (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    expect(
      await checkForUpdate({ currentVersion: "0.1.0", timeoutMs: 5, fetchImpl: waiting }),
    ).toBeUndefined();
    const abort = new AbortController();
    const pending = checkForUpdate({
      currentVersion: "0.1.0",
      signal: abort.signal,
      fetchImpl: waiting,
    });
    abort.abort();
    expect(await pending).toBeUndefined();
  });
});

describe("能力数据的顺序", () => {
  it("模型配置明写的压过登记簿;没写的项从登记簿取;登记簿也没有的回落到供应商级,再没有就假设", () => {
    // pro:窗口配置明写 131072(config),价格配置明写;输出上限配置没写 → 登记簿 384k
    const pro = resolveCapabilities("deepseek", DS, "deepseek-v4-pro", REG);
    expect(pro).toMatchObject({
      contextWindow: 131072,
      source: "config",
      maxTokens: 384_000,
      imageInput: false,
    });
    // 图片输入:配置明写的压过目录;两边都没有就不出现(照常发送)
    const override: ProviderConfig = {
      ...DS,
      models: [{ name: "deepseek-v4-pro", imageInput: true }],
    };
    expect(resolveCapabilities("deepseek", override, "deepseek-v4-pro", REG).imageInput).toBe(true);
    // 目录缓存只留用到的字段;输入模态必须留下,否则缓存刷新后又不知道能否收图片
    const full = {
      deepseek: {
        models: {
          "deepseek-v4-pro": {
            id: "deepseek-v4-pro",
            modalities: { input: ["text"], output: ["text"] },
            knowledge: "2026-01",
          },
        },
      },
    } as unknown as Registry;
    expect(slimRegistry(full).deepseek?.models?.["deepseek-v4-pro"]).toEqual({
      id: "deepseek-v4-pro",
      modalities: { input: ["text"] },
    });
    expect(pro.priceSource).toBe("config");
    // flash:登记簿没有这个 id → 供应商级也没有 → 假设;强度档来自配置
    const flash = resolveCapabilities("deepseek", DS, "deepseek-v4-flash", REG);
    expect(flash).toEqual({
      contextWindow: ASSUMED_CONTEXT,
      source: "assumed",
      effortLevels: ["low", "high"],
    });
    // vision-exp:配置里没有 → 全部来自登记簿
    const withIt: ProviderConfig = {
      ...DS,
      models: [...DS.models, "deepseek-v4-flash-vision-exp"],
    };
    const vis = resolveCapabilities("deepseek", withIt, "deepseek-v4-flash-vision-exp", REG);
    expect(vis).toEqual({
      contextWindow: 1_000_000,
      source: "models.dev",
      maxTokens: 384_000,
      effortLevels: ["off", "low", "high", "max"],
      price: { input: 0.098, output: 0.196, cacheRead: 0.028 },
      priceSource: "models.dev",
      imageInput: true,
    });
    const provider = openaiCompat({
      baseUrl: withIt.baseUrl,
      apiKey: "local-fixture",
      model: "deepseek-v4-flash-vision-exp",
      dialect: "deepseek",
      ...(vis.effortLevels && { effortLevels: vis.effortLevels }),
    });
    expect(provider.wire?.({ messages: [] }, [], { effort: "off" })).toMatchObject({
      thinking: { type: "disabled" },
    });
    const model = lookupModel(REG, "deepseek", "deepseek-v4-flash-vision-exp");
    if (!model) throw new Error("Missing registry fixture");
    const noToggle: Registry = {
      deepseek: {
        models: {
          "deepseek-v4-flash-vision-exp": {
            ...model,
            reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
          },
        },
      },
    };
    expect(
      resolveCapabilities("deepseek", withIt, "deepseek-v4-flash-vision-exp", noToggle)
        .effortLevels,
    ).toEqual(["low", "high", "max"]);
    // OpenAI 没有开关项,档位里的 none 就是关:选 off 不能落到 low。
    const none: Registry = {
      deepseek: {
        models: {
          "deepseek-v4-flash-vision-exp": {
            ...model,
            reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }],
          },
        },
      },
    };
    expect(
      resolveCapabilities("deepseek", withIt, "deepseek-v4-flash-vision-exp", none).effortLevels,
    ).toEqual(["off", "low", "high"]);
    const toggleOnly: Registry = {
      deepseek: {
        models: {
          "deepseek-v4-flash-vision-exp": { ...model, reasoning_options: [{ type: "toggle" }] },
        },
      },
    };
    expect(
      resolveCapabilities("deepseek", withIt, "deepseek-v4-flash-vision-exp", toggleOnly)
        .effortLevels,
    ).toBeUndefined();
    const overridden: ProviderConfig = {
      ...DS,
      models: [{ name: "deepseek-v4-flash-vision-exp", effortLevels: ["high"] }],
    };
    expect(
      resolveCapabilities("deepseek", overridden, "deepseek-v4-flash-vision-exp", REG).effortLevels,
    ).toEqual(["high"]);
    // 供应商级窗口:登记簿没有时用它,出处仍是 config
    const withProv: ProviderConfig = { ...DS, contextWindow: 65536 * 2 };
    expect(resolveCapabilities("deepseek", withProv, "deepseek-v4-flash", REG)).toMatchObject({
      contextWindow: 131072,
      source: "config",
    });
    expect(describeCapabilities(vis)).toBe("1.0M ctx · models.dev");
  });

  it("行注:生效值与出处;配置覆盖了登记簿且不同时带上登记簿的值", () => {
    expect(capabilityNote(REG, "deepseek", DS, "deepseek-v4-pro")).toBe(
      "131k ctx · config (models.dev says 1.0M)",
    );
    expect(capabilityNote(REG, "deepseek", DS, "deepseek-v4-flash")).toBe("66k ctx · assumed");
    expect(capabilityNote(undefined, "deepseek", DS, "deepseek-v4-pro")).toBe("131k ctx · config");
  });

  it("内置快照:模板里的三家模型都能从快照拿到窗口与价格,出处 models.dev", () => {
    expect(Object.keys(SNAPSHOT)).toEqual(
      expect.arrayContaining(["deepseek", "openai", "anthropic"]),
    );
    for (const [pn, p] of Object.entries(CONFIG_TEMPLATE.providers)) {
      for (const m of p.models) {
        const name = typeof m === "string" ? m : m.name;
        const caps = resolveCapabilities(pn, p, name, SNAPSHOT);
        expect(caps.source, `${pn}/${name}`).toBe("models.dev");
        expect(caps.contextWindow).toBeGreaterThanOrEqual(128000);
        expect(caps.price?.input).toBeGreaterThan(0);
      }
    }
    // 没有缓存文件时同步取到的就是快照
    expect(loadRegistrySync(join(tmpdir(), "clarook-no-such-cache.json"))).toBe(SNAPSHOT);
  });
});

describe("目录模型与首次运行", () => {
  // 这一处覆盖真实配置、凭据与目录三方的接线:改用手写的 ModelSettings 就看不出中转站被塞进官方模型。
  it("有 key 的官方供应商列出目录里能用的模型,选中即按目录数据工作;中转站不列;没定过默认时用第一家有 key 的", async () => {
    const dir = testDirectory("catalogue-models-");
    vi.stubEnv("CLAROOK_HOME", dir);
    vi.stubEnv("CLAROOK_CONFIG", join(dir, "config.json"));
    vi.stubEnv("CLAROOK_CREDENTIALS", join(dir, "credentials.json"));
    for (const name of ["DEEPSEEK_API_KEY", "OPENAI_API_KEY"]) vi.stubEnv(name, "");
    vi.stubEnv("ANTHROPIC_API_KEY", "fixture-only");
    const opened = (config?: object) => {
      if (config) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
      return new ProviderRegistry(bootstrap());
    };
    try {
      const scope = opened();
      const listed = scope.settings.catalogueModels?.() ?? [];
      expect(listed).toContain("anthropic/claude-opus-5-6");
      // 没有 key 的两家不列;已弃用的、已写在配置里的不列。
      expect(listed.filter((name) => !name.startsWith("anthropic/"))).toEqual([]);
      expect(listed).not.toContain("anthropic/claude-opus-4-5");
      expect(listed).not.toContain("anthropic/claude-opus-5");
      expect(scope.settings.listModels()).toContain("anthropic/claude-opus-5");
      expect(scope.settings.listModels()).not.toContain("anthropic/claude-opus-5-6");
      // --model 的子串先在配置里找:目录每天刷新,不能改掉配置已经答得出的名字;配置里没有才看目录。
      const named = (text: string) => bootstrap().resolve(parseCommonArgs(["--model", text])).model;
      expect(named("opus")).toBe("anthropic/claude-opus-5");
      expect(named("sonnet-5-6")).toBe("anthropic/claude-sonnet-5-6");
      const picked = scope.choose("anthropic/claude-opus-5-6");
      expect(picked).toMatchObject({
        contextWindow: 1_000_000,
        capabilitySource: "models.dev",
        price: { input: 4, output: 20, cacheRead: 0.2 },
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
      });
      expect(picked.provider.wire?.({ messages: [] }, [], { effort: "high" })).toMatchObject({
        thinking: { type: "adaptive" },
        max_tokens: 128_000,
      });
      // 目录只列 budget_tokens 的模型不认 adaptive:按预算写法发。
      expect(
        scope
          .choose("anthropic/claude-haiku-4-5")
          .provider.wire?.({ messages: [] }, [], { effort: "low" }),
      ).toMatchObject({ thinking: { type: "enabled", budget_tokens: 2048 } });

      // 首次运行:内置默认的 deepseek 没有 key,按配置里的先后取第一家有 key 的、它列表里的第一个。
      const first = scope.choose();
      expect(`${first.providerName}/${first.model}`).toBe("anthropic/claude-opus-5");
      expect(first.startNotice).toMatch(/anthropic\/claude-opus-5.*deepseek/);
      expect(readFileSync(join(dir, "config.json"), "utf8")).toContain(
        '"default": "deepseek-flash"',
      );
      // 用户写过的默认(哪怕指向同一个模型)不换。
      expect(() =>
        opened({ ...CONFIG_TEMPLATE, default: "deepseek/deepseek-flash" }).choose(),
      ).toThrow(/no API key for provider deepseek/);
      // 登记供应商的扩展自己定模型表。
      scope.register("plugin", "anthropic", { models: ["only-this"] });
      expect(scope.settings.catalogueModels?.()).toEqual([]);
      scope.dispose();

      const relay = opened({
        default: "relay/claude-opus-5",
        providers: {
          relay: {
            protocol: "anthropic",
            baseUrl: "https://relay.example.com",
            apiKey: "fixture-only",
            models: ["claude-opus-5"],
          },
          // 官方地址配了另一种协议:目录说的是 Responses,不替它列。
          chat: {
            protocol: "openai",
            baseUrl: "https://api.openai.com/v1",
            apiKey: "fixture-only",
            models: ["gpt-5.6"],
          },
          mine: {
            protocol: "openai",
            baseUrl: "https://api.deepseek.com/v1/",
            apiKey: "fixture-only",
            models: ["deepseek-flash"],
          },
        },
      });
      expect(relay.settings.catalogueModels?.()).toEqual(["mine/deepseek-v4-pro"]);
      relay.dispose();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("推导", () => {
  it("models.dev 命中:配置里只写名字,生效数据全来自登记簿;出处 models.dev", () => {
    const inf = inferModelConfig("deepseek", DS, "deepseek-v4-flash-vision-exp", REG);
    expect(inf.source).toBe("models.dev");
    expect(inf.model).toEqual({ name: "deepseek-v4-flash-vision-exp" });
    expect(inf.caps.contextWindow).toBe(1_000_000);
    expect(describeInferred(inf)).toBe("1.0M ctx · models.dev");
  });

  it("登记簿没有:抄最长公共前缀的已配置模型(不带名字)写进配置;没有相似的只写名字按假设", () => {
    const copied = inferModelConfig("deepseek", DS, "deepseek-v4-pro-lite", undefined);
    expect(copied.source).toBe("copied from deepseek-v4-pro");
    expect(copied.model).toEqual({
      name: "deepseek-v4-pro-lite",
      contextWindow: 131072,
      price: { input: 1, output: 2 },
    });
    expect(describeInferred(copied)).toBe("131k ctx · copied from deepseek-v4-pro");
    const assumed = inferModelConfig("deepseek", DS, "totally-new", undefined);
    expect(assumed.source).toBe("assumed 66k context");
    expect(assumed.model).toEqual({ name: "totally-new" });
    expect(assumed.caps.source).toBe("assumed");
    expect(closestConfigured(DS, "deep")).toBeUndefined(); // 少于 6 个字符不算像
  });

  it("供应商 id 按 baseUrl 主机认;找不到直接命中就全库扫", () => {
    expect(registryProviderId("mine", { baseUrl: "https://api.deepseek.com/v1" })).toBe("deepseek");
    expect(registryProviderId("relay", { baseUrl: "https://relay.example.com" })).toBe("relay");
    expect(lookupModel(REG, "relay", "some-model")?.limit?.context).toBe(32000);
  });
});

describe("缓存", () => {
  it("新鲜缓存直接用;过期或缺目录字段的旧格式缓存联网并重写;联网失败退回旧缓存;没有缓存且失败返回 undefined", async () => {
    const dir = testDirectory("clarook-reg-");
    const path = join(dir, "models.dev.json");
    const FRESH = { fresh: { npm: "@ai-sdk/openai-compatible", models: { m: { id: "m" } } } };
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return { ok: true, json: async () => FRESH };
    }) as unknown as typeof fetch;
    expect(await fetchRegistry({ cachePath: path, fetchImpl })).toEqual(FRESH);
    expect(calls).toBe(1);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(FRESH);
    expect(await fetchRegistry({ cachePath: path, fetchImpl })).toEqual(FRESH);
    expect(calls).toBe(1); // 缓存新鲜,不联网
    expect(loadRegistrySync(path)).toEqual(FRESH);
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    utimesSync(path, old, old);
    const failing = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await fetchRegistry({ cachePath: path, fetchImpl: failing })).toEqual(FRESH);
    const none = join(dir, "missing.json");
    expect(await fetchRegistry({ cachePath: none, fetchImpl: failing })).toBeUndefined();
    writeFileSync(none, "{not json");
    expect(await fetchRegistry({ cachePath: none, fetchImpl: failing })).toBeUndefined();
    // 显式刷新不看有效期;取不到时返回空且缓存保持原样。
    utimesSync(path, new Date(), new Date());
    expect(await refreshRegistry({ cachePath: path, fetchImpl })).toEqual(FRESH);
    expect(calls).toBe(2);
    expect(await refreshRegistry({ cachePath: path, fetchImpl: failing })).toBeUndefined();
    // 维护页也是 200 与 JSON 对象:没有带模型的供应商就不覆盖缓存。
    for (const body of [{}, { error: { message: "maintenance" } }, { fresh: { models: {} } }]) {
      const empty = (async () => ({ ok: true, json: async () => body })) as unknown as typeof fetch;
      expect(await refreshRegistry({ cachePath: path, fetchImpl: empty })).toBeUndefined();
    }
    expect(loadRegistrySync(path)).toEqual(FRESH);
    // 0.2.0 之前写的缓存没有 npm:就算刚写过也重取,否则登录目录一家都列不出;取不到时目录明确报缺。
    writeFileSync(path, JSON.stringify({ fresh: { models: {} } }));
    expect(await fetchRegistry({ cachePath: path, fetchImpl })).toEqual(FRESH);
    expect(calls).toBe(3);
    // 内置快照有协议,仍只是直连的三家:没下载到时报缺,不说成都已在配置里。
    for (const partial of [{ fresh: { models: {} } }, SNAPSHOT])
      expect(catalogProviders(partial)).toEqual({ usable: [], unavailable: 0, missing: true });
  });
});

describe("写进配置", () => {
  it("addModel 追加或替换同名模型并落盘;登录对话框里服务器多出来的模型可选,选中先写配置再切换", async () => {
    const dir = testDirectory("clarook-cfg-");
    const path = join(dir, "config.json");
    const config: KernelConfig = {
      default: "deepseek/deepseek-v4-pro",
      providers: { deepseek: DS },
    };
    writeFileSync(path, JSON.stringify(config));
    const next = addModel("deepseek", { name: "deepseek-v4-flash-vision-exp" }, path);
    expect(
      next.providers.deepseek?.models.map((m) => (typeof m === "string" ? m : m.name)),
    ).toEqual(["deepseek-v4-pro", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]);
    const again = addModel("deepseek", { name: "deepseek-v4-pro", contextWindow: 1_000_000 }, path);
    expect(again.providers.deepseek?.models).toHaveLength(3);
    expect(JSON.parse(readFileSync(path, "utf8")).providers.deepseek.models).toHaveLength(3);
    expect(() => addModel("nope", { name: "x" }, path)).toThrow('unknown provider "nope"');

    const calls: string[] = [];
    const deps: LoginDeps = {
      providers: () => [{ name: "deepseek", protocol: "openai", models: ["deepseek-v4-pro"] }],
      verifyKey: async () => ["deepseek-v4-pro", "deepseek-v4-flash-vision-exp"],
      setKey: () => {},
      describeModel: async (p, m) => inferModelConfig(p, DS, m, REG),
      addModel: (p, m) => calls.push(`add:${p}/${m.name}:${m.contextWindow ?? "live"}`),
      useModel: (name) => calls.push(`use:${name}`),
      onDone: () => calls.push("done"),
      onChange: () => {},
    };
    const dlg = new LoginDialog(deps, { provider: "deepseek" });
    dlg.handleInput("sk-x");
    dlg.handleInput("\r");
    for (let i = 0; i < 20 && !stripAnsi(dlg.render().join("\n")).includes("key saved"); i++)
      await new Promise((r) => setTimeout(r, 5));
    const out = stripAnsi(dlg.render().join("\n"));
    expect(out).toContain("deepseek-v4-flash-vision-exp  not in config · 1.0M ctx · models.dev");
    dlg.handleInput("\x1b[B");
    dlg.handleInput("\r");
    expect(calls).toEqual([]);
    dlg.handleInput("\r");
    expect(calls).toEqual([
      "add:deepseek/deepseek-v4-flash-vision-exp:live",
      "use:deepseek/deepseek-v4-flash-vision-exp",
      "done",
    ]);
  });

  it("目录协议按 npm 包推:三种线路可连,其余包、缺地址、占位地址不列;候选模型只留能调工具的", () => {
    expect(catalogProtocol("@ai-sdk/openai-compatible", "https://api.acme.test/v1/")).toEqual({
      protocol: "openai",
      baseUrl: "https://api.acme.test/v1",
    });
    expect(catalogProtocol("@openrouter/ai-sdk-provider", "https://openrouter.ai/api/v1")).toEqual({
      protocol: "openai",
      baseUrl: "https://openrouter.ai/api/v1",
    });
    expect(catalogProtocol("@ai-sdk/openai", "https://api.meta.test/v1")).toEqual({
      protocol: "openai-responses",
      baseUrl: "https://api.meta.test/v1",
    });
    // 适配器自己拼 /v1/messages,目录地址的 /v1 去掉。
    expect(catalogProtocol("@ai-sdk/anthropic", "https://api.mm.test/anthropic/v1")).toEqual({
      protocol: "anthropic",
      baseUrl: "https://api.mm.test/anthropic",
    });
    for (const [npm, api] of [
      ["@ai-sdk/anthropic", "https://api.mm.test/anthropic"],
      ["@ai-sdk/groq", undefined],
      ["@ai-sdk/google-vertex", undefined],
      ["@ai-sdk/openai", undefined],
      ["@ai-sdk/openai-compatible", "https://${HOST}/v1"],
      [undefined, "https://api.old-cache.test/v1"],
    ] as const)
      expect(catalogProtocol(npm, api)).toHaveProperty("reason");
    const { usable, unavailable } = catalogProviders({
      acme: {
        name: "Acme",
        npm: "@ai-sdk/openai-compatible",
        api: "https://api.acme.test/v1",
        env: ["ACME_API_KEY", "ACME_ORG"],
        models: {
          coder: { id: "coder", tool_call: true },
          chat: { id: "chat", tool_call: false },
          old: { id: "old", tool_call: true, status: "deprecated" },
          other: { id: "other", tool_call: true, provider: { npm: "@ai-sdk/anthropic" } },
        },
      },
      groq: { npm: "@ai-sdk/groq", env: ["GROQ_API_KEY"], models: {} },
    });
    expect(unavailable).toBe(1);
    expect(usable).toEqual([
      {
        id: "acme",
        name: "Acme",
        config: {
          protocol: "openai",
          baseUrl: "https://api.acme.test/v1",
          apiKeyEnv: "ACME_API_KEY",
          models: [],
        },
        models: ["coder"],
      },
    ]);
  });

  it("登录 Other provider…:从目录选一家写进配置,进它的 key 输入;key 未验证时目录模型可选", async () => {
    const dir = testDirectory("clarook-catalog-");
    const previous = existsSync(defaultConfigPath())
      ? readFileSync(defaultConfigPath(), "utf8")
      : undefined;
    const cache = registryCachePath();
    mkdirSync(dirname(defaultConfigPath()), { recursive: true });
    writeFileSync(
      defaultConfigPath(),
      JSON.stringify({ default: "base/old", providers: { base: { ...DS, apiKey: "fixture" } } }),
    );
    writeFileSync(
      cache,
      JSON.stringify({
        acme: {
          id: "acme",
          name: "Acme Cloud",
          npm: "@ai-sdk/openai-compatible",
          api: "https://api.acme.test/v1",
          env: ["ACME_API_KEY"],
          models: { coder: { id: "coder", tool_call: true, limit: { context: 200_000 } } },
        },
        base: { npm: "@ai-sdk/openai-compatible", api: "https://base.test/v1", models: {} },
      }),
    );
    vi.stubEnv("CLAROOK_CREDENTIALS", join(dir, "credentials.json"));
    // 验证请求在测试里一律失败,不连任何供应商。
    vi.stubGlobal("fetch", async () => {
      throw new Error("no network in tests");
    });
    const boot = bootstrap();
    const scope = new ProviderRegistry(boot);
    const s = scope.settings;
    const calls: string[] = [];
    try {
      const deps: LoginDeps = {
        providers: () => s.providers?.() ?? [],
        verifyKey: (p, k, signal) => s.verifyKey?.(p, k, signal) ?? Promise.resolve([]),
        setKey: (p, k) => s.setKey(p, k),
        ...(s.describeModel && { describeModel: s.describeModel }),
        ...(s.addModel && { addModel: s.addModel }),
        ...(s.catalogProviders && { catalogProviders: s.catalogProviders }),
        ...(s.addProvider && { addProvider: s.addProvider }),
        useModel: (name) => calls.push(`use:${name}`),
        onDone: () => calls.push("done"),
        onChange: () => {},
      };
      const dlg = new LoginDialog(deps);
      const screen = () => stripAnsi(dlg.render(120).join("\n"));
      expect(screen()).toContain("2. Other provider…");
      dlg.handleInput("2");
      dlg.handleInput("\r");
      for (let i = 0; i < 20 && !screen().includes("models.dev catalogue"); i++)
        await new Promise((r) => setTimeout(r, 5));
      // 配置里已有的 base 不再列出。
      expect(screen()).toContain("Acme Cloud");
      expect(screen()).not.toMatch(/\bbase\.test/);
      for (const ch of "acme") dlg.handleInput(ch);
      dlg.handleInput("\r");
      expect(JSON.parse(readFileSync(defaultConfigPath(), "utf8")).providers.acme).toEqual({
        protocol: "openai",
        baseUrl: "https://api.acme.test/v1",
        apiKeyEnv: "ACME_API_KEY",
        models: [],
      });
      expect(screen()).toContain("acme  paste the API key");
      dlg.handleInput("fixture-key");
      dlg.handleInput("\r");
      for (let i = 0; i < 20 && !screen().includes("save without verification"); i++)
        await new Promise((r) => setTimeout(r, 5));
      dlg.handleInput("\x13");
      for (let i = 0; i < 20 && !screen().includes("key saved"); i++)
        await new Promise((r) => setTimeout(r, 5));
      expect(screen()).toContain("coder  not in config · 200k ctx · models.dev");
      dlg.handleInput("\r");
      dlg.handleInput("\r");
      expect(boot.config.providers.acme?.models).toEqual([{ name: "coder" }]);
      expect(calls).toEqual(["use:acme/coder", "done"]);
      // 目录里能加的都已在配置里:空列表说明这个原因,不说成离线或没下载。
      const again = new LoginDialog(deps);
      again.handleInput("3");
      again.handleInput("\r");
      const said = () => stripAnsi(again.render(120).join("\n"));
      for (let i = 0; i < 20 && !said().includes("already in the config"); i++)
        await new Promise((r) => setTimeout(r, 5));
      expect(said()).toContain("Every provider in the models.dev catalogue");
    } finally {
      scope.dispose();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(cache, { force: true });
      if (previous === undefined) rmSync(defaultConfigPath(), { force: true });
      else writeFileSync(defaultConfigPath(), previous);
    }
  });
});

// 这两类风险放在注册表主层:覆盖归属/生命周期,以及选择与持久设置隔离。
describe("扩展 Provider 作用域", () => {
  async function withScope(
    run: (
      scope: ProviderRegistry,
      boot: ReturnType<typeof bootstrap>,
      dir: string,
    ) => Promise<void>,
  ) {
    const dir = testDirectory("provider-scope-");
    const previous = existsSync(defaultConfigPath())
      ? readFileSync(defaultConfigPath(), "utf8")
      : undefined;
    vi.stubEnv("CLAROOK_HOME", dir);
    vi.stubEnv("CLAROOK_CREDENTIALS", join(dir, "credentials.json"));
    mkdirSync(dirname(defaultConfigPath()), { recursive: true });
    writeFileSync(
      defaultConfigPath(),
      JSON.stringify({
        default: "base/old",
        providers: {
          base: {
            protocol: "openai",
            baseUrl: "http://unused.test",
            apiKey: "fixture-only",
            models: [{ name: "old", contextWindow: 1000, classifier: true }],
          },
        },
      }),
    );
    // 目录给 base/old 一个价格;配置里没写价格。
    writeFileSync(
      join(dir, "models.dev.json"),
      JSON.stringify({ base: { models: { old: { id: "old", cost: { input: 1, output: 2 } } } } }),
    );
    // 目录过期也不自己联网:宿主放行(非 offline)之后才取一次。
    const stale = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    utimesSync(join(dir, "models.dev.json"), stale, stale);
    let catalogFetches = 0;
    vi.stubGlobal("fetch", async () => {
      catalogFetches += 1;
      throw new Error("no network in tests");
    });
    const boot = bootstrap();
    await Promise.resolve();
    expect(catalogFetches).toBe(0);
    boot.refreshCatalog();
    expect(catalogFetches).toBe(1);
    vi.unstubAllGlobals();
    const scope = new ProviderRegistry(boot);
    try {
      await run(scope, boot, dir);
    } finally {
      scope.dispose();
      if (previous === undefined) rmSync(defaultConfigPath(), { force: true });
      else writeFileSync(defaultConfigPath(), previous);
      vi.unstubAllEnvs();
    }
  }

  it("明确字段合并、模型替换、归属冲突与子代注销不污染父表或配置底座", async () => {
    await withScope(async (scope, boot) => {
      // 标了 classifier 的聊天模型另作分类器列给脚本;每个能选的聊天模型按 chat 类型列出,不带地址与凭据。
      expect(scope.codemodeModels().map((model) => ({ ...model, prepare: undefined }))).toEqual([
        { type: "classifier", provider: "base", id: "old", api: "chat-classify" },
        {
          type: "chat",
          provider: "base",
          id: "old",
          name: "old",
          api: "openai",
          contextWindow: 1000,
          available: true,
        },
      ]);
      // 配置没写价格的模型按目录价估算费用,否则会一直报缺价格。
      expect(scope.settings.priceFor?.("base/old")).toEqual({ input: 1, output: 2 });
      scope.register("first", "base", { contextWindow: 8000 });
      scope.register("first", "base", { models: ["new"] });
      expect(scope.choose("base/new").contextWindow).toBe(8000);
      expect(scope.settings.listModels()).toEqual(["base/new"]);
      expect(() => scope.register("second", "base", { models: [] })).toThrow(/first.*second/);
      expect(() => scope.unregister("second", "base")).toThrow(/first/);
      expect(() => scope.register("first", "bad", { models: [] })).toThrow(/protocol/);
      const child = scope.fork();
      child.unregister("first", "base");
      expect(child.settings.listModels()).toEqual(["base/old"]);
      expect(scope.settings.listModels()).toEqual(["base/new"]);
      child.dispose();
      expect(() => child.choose("base/old")).toThrow(/disposed/);
      scope.unregister("first", "base");
      expect(scope.choose("base/old").contextWindow).toBe(1000);
      expect(boot.config.providers.base?.models).toEqual([
        { name: "old", contextWindow: 1000, classifier: true },
      ]);
      const dynamic = new ProviderRegistry(boot, () => {
        dynamic.choose("base/old");
      });
      dynamic.register("first", "base", { models: ["new"] });
      expect(() =>
        dynamic.register("first", "base", {
          models: ["bad"],
          requiresApiKey: false,
          create() {
            throw new Error("broken factory");
          },
        }),
      ).toThrow("broken factory");
      expect(dynamic.settings.listModels()).toEqual(["base/new"]);
      expect(dynamic.choose("base/old").provider.model).toBe("old");
      dynamic.register("first", "base", { models: ["repaired"] });
      expect(dynamic.settings.listModels()).toEqual(["base/repaired"]);
      dynamic.dispose();
    });
  });

  it("原生选择、登录与默认设置共用作用域,移除目录保元数据,移除服务明确不可用", async () => {
    await withScope(async (scope, boot, dir) => {
      let version = "v1";
      const create = (model: string, key?: string) => ({
        model,
        async complete() {
          return {
            text: `${version}:${key ?? "no-key"}`,
            toolCalls: [],
            stopReason: "end" as const,
          };
        },
        async listModels() {
          return ["remote"];
        },
      });
      scope.register("plugin", "native", {
        models: [{ name: "chat", contextWindow: 9000 }],
        create,
        requiresApiKey: false,
      });
      const original = scope.choose("native/chat");
      expect((await original.provider.complete({ messages: [] }, [])).text).toBe("v1:no-key");
      scope.settings.setDefault("native/chat");
      scope.settings.saveSetting?.("model", "native/chat");
      expect(boot.config.default).toBe("native/chat");
      expect(
        JSON.parse(readFileSync(defaultConfigPath(), "utf8")).providers.native,
      ).toBeUndefined();
      expect(await scope.settings.verifyKey?.("native", "fixture-login")).toEqual(["remote"]);
      scope.settings.setKey("native", "fixture-login");
      expect(readFileSync(join(dir, "credentials.json"), "utf8")).toContain("fixture-login");
      scope.register("plugin", "native", { models: [], create, requiresApiKey: false });
      version = "v2";
      const retained = scope.choose("native/chat", original);
      expect(retained.contextWindow).toBe(9000);
      expect((await retained.provider.complete({ messages: [] }, [])).text).toBe(
        "v2:fixture-login",
      );
      expect(scope.summaries().find((p) => p.name === "native")).toEqual({
        name: "native",
        source: "plugin",
        protocol: "custom",
        models: [],
      });
      scope.unregister("plugin", "native");
      expect(() => scope.choose("native/chat")).toThrow(/unknown provider/i);
      const missing = scope.choose("native/chat", retained);
      expect(missing.model).toBe("chat");
      await expect(missing.provider.complete({ messages: [] }, [])).rejects.toThrow(
        /no longer registered/,
      );
      scope.register("plugin", "private", { models: ["chat"], create });
      scope.register("plugin", "local", {
        protocol: "openai",
        baseUrl: "http://localhost.invalid",
        models: ["chat"],
        requiresApiKey: false,
      });
      expect(scope.choose("local/chat").provider.model).toBe("chat");
      expect(
        scope.settings.providers?.().find((provider) => provider.name === "local")?.requiresApiKey,
      ).toBe(false);
      const needsKey = scope.chooseOrNone("private/chat");
      expect(needsKey.providerName).toBe("private");
      expect(needsKey.model).toBe("chat");
      expect(needsKey.unavailable).toMatch(/no API key/);
    });
  });

  it("虚拟目录无凭据与执行适配器,归属、物理冲突及子代撤销保持原子", async () => {
    await withScope(async (scope, boot) => {
      const definition: VirtualModelDefinition = {
        provider: "auto",
        id: "router",
        route: () => ({ model: "base/old" }),
      };
      scope.registerVirtualModel("router-plugin", definition);
      const selected = scope.choose("auto/router");
      expect(selected).toMatchObject({ virtual: true, contextWindow: 0 });
      await expect(selected.provider.complete({ messages: [] }, [])).rejects.toThrow(/resolved/);
      expect(scope.settings.providers?.().find((p) => p.name === "auto")).toEqual({
        name: "auto",
        protocol: "virtual",
        models: ["router"],
        virtualModels: ["router"],
        requiresApiKey: false,
      });
      scope.settings.setDefault("auto/router");
      expect(boot.config.default).toBe("auto/router");
      expect(boot.config.providers.auto).toBeUndefined();
      expect(() => scope.registerVirtualModel("other", definition)).toThrow(/router-plugin.*other/);
      expect(() => scope.unregisterVirtualModel("other", "auto", "router")).toThrow(
        /router-plugin/,
      );
      expect(() =>
        scope.registerVirtualModel("router-plugin", { ...definition, provider: "base", id: "old" }),
      ).toThrow(/conflicts/);
      expect(() =>
        scope.register("physical", "auto", {
          models: ["router"],
          requiresApiKey: false,
          create: (model) => ({
            model,
            complete: async () => ({ text: "", toolCalls: [], stopReason: "end" }),
          }),
        }),
      ).toThrow(/conflicts/);
      expect(scope.settings.listModels()).toEqual(["base/old", "auto/router"]);
      const fork = scope.fork();
      fork.unregisterVirtualModel("router-plugin", "auto", "router");
      expect(fork.choose("auto/router", selected).unavailable).toMatch(/no longer registered/);
      expect(scope.choose("auto/router").virtual).toBe(true);
      fork.dispose();
      scope.unregisterVirtualModel("router-plugin", "auto", "router");
      expect(scope.choose("auto/router", selected).model).toBe("router");
    });
  });

  it("路由状态按当前分支恢复,同值不重复写;direct隔离状态且失败目标不能推进阶段", async () => {
    await withScope(async (scope) => {
      scope.register("physical", "local", {
        models: [{ name: "chat", contextWindow: 7777, effortLevels: ["low", "high"] }],
        requiresApiKey: false,
        create: (model) => ({
          model,
          complete: async () => {
            throw new Error("physical failure");
          },
        }),
      });
      let log = new EventLog();
      log.append({ type: "user/message", at: "now", text: "first" });
      const previousRequest = log.append({
        type: "request",
        at: "now",
        provider: "local",
        model: "chat",
        messages: 1,
        tools: [],
        estimatedTokens: 1,
        reason: "turn",
        effort: "high",
      });
      log.append({
        type: "assistant/message",
        at: "now",
        request: previousRequest,
        text: "planned",
        toolCalls: [],
        stopReason: "end",
      });
      const seen: VirtualModelRouteRequest[] = [];
      let result: Awaited<ReturnType<VirtualModelDefinition["route"]>> = {
        model: "local/chat",
        state: { phase: "plan" },
      };
      scope.registerVirtualModel("router-plugin", {
        provider: "auto",
        id: "router",
        route: (request) => {
          seen.push(request);
          return result;
        },
      });
      const resolve = (reason: ModelResolveRequest["reason"] = "user") =>
        scope.resolveModel(
          "auto/router",
          { events: log.events, input: composeContext(log.events), reason, effort: "max" },
          log,
        );
      const first = await resolve();
      expect(first).toMatchObject({
        modelLocator: "local/chat",
        selectedModel: "auto/router",
        effort: "high",
        contextWindow: 7777,
      });
      expect(Object.isFrozen(seen[0]?.messages)).toBe(true);
      expect(seen[0]?.previous).toEqual({ modelLocator: "local/chat", effort: "high" });
      await expect(first.provider.complete({ messages: [] }, [])).rejects.toThrow(
        "physical failure",
      );
      const afterFirst = log.events.length;
      log = EventLog.create(JSON.parse(JSON.stringify(log.events)));
      await resolve();
      expect(seen.at(-1)?.state).toEqual({ phase: "plan" });
      expect(log.events.length).toBe(afterFirst);
      result = { model: "local/chat", state: undefined };
      await resolve();
      expect(seen.at(-1)?.state).toEqual({ phase: "plan" });
      expect(log.events.length).toBe(afterFirst);
      log.append({ type: "user/message", at: "now", text: "second" });
      const branch = log.events.length - 1;
      result = { model: "local/chat", state: { phase: "build" } };
      await resolve();
      log.append({ type: "context/select", at: "now", target: branch });
      result = { model: "local/chat" };
      await resolve();
      expect(seen.at(-1)?.state).toEqual({ phase: "plan" });
      const beforeDirect = log.events.length;
      result = { model: "local/chat", state: { phase: "direct" } };
      await resolve("direct");
      expect(seen.at(-1)?.state).toBeUndefined();
      expect(log.events.length).toBe(beforeDirect);
      result = { model: "local/not-in-directory", state: null };
      await expect(resolve()).rejects.toThrow(/registered physical/);
      expect(log.events.length).toBe(beforeDirect);
      result = { model: "auto/router", state: null };
      await expect(resolve()).rejects.toThrow(/registered physical/);
      expect(log.events.length).toBe(beforeDirect);
      result = { model: "local/chat", state: { hidden: undefined } as never };
      await expect(resolve()).rejects.toThrow(/lossless JSON/);
      expect(log.events.length).toBe(beforeDirect);
      result = { model: "local/chat", state: null };
      await resolve();
      result = { model: "local/chat" };
      await resolve();
      expect(seen.at(-1)?.state).toBeNull();
    });
  });

  it("异步路由取消立即结束,输入或选择失效及旧代结果不写状态;native目标先核精确来源", async () => {
    await withScope(async (scope) => {
      const log = new EventLog();
      log.append({ type: "user/message", at: "now", text: "input" });
      let release: ((value: { model: string; state: string }) => void) | undefined;
      const started: (() => void)[] = [];
      scope.registerVirtualModel("router-plugin", {
        provider: "auto",
        id: "router",
        route: () =>
          new Promise((resolve) => {
            release = resolve;
            started.shift()?.();
          }),
      });
      const begin = async (signal?: AbortSignal, selection?: () => boolean) => {
        const ready = new Promise<void>((resolve) => started.push(resolve));
        const pending = scope.resolveModel(
          "auto/router",
          {
            events: log.events,
            input: composeContext(log.events),
            reason: "user",
            ...(signal && { signal }),
          },
          log,
          selection,
        );
        await ready;
        return { pending };
      };
      const controller = new AbortController();
      const aborted = await begin(controller.signal);
      controller.abort(new Error("stopped"));
      await expect(aborted.pending).rejects.toThrow("stopped");
      release?.({ model: "base/old", state: "late" });
      expect(log.events).toHaveLength(1);
      const changed = await begin();
      log.append({ type: "user/message", at: "now", text: "new input" });
      release?.({ model: "base/old", state: "late" });
      await expect(changed.pending).rejects.toThrow(/context changed/);
      let current = true;
      const unselected = await begin(undefined, () => current);
      current = false;
      release?.({ model: "base/old", state: "late" });
      await expect(unselected.pending).rejects.toThrow(/selection changed/);
      const native = {
        protocol: "openai-responses" as const,
        provider: "base",
        endpoint: "fingerprint",
        model: "old",
        output: [],
      };
      scope.registerVirtualModel("router-plugin", {
        provider: "auto",
        id: "router",
        route: (request) => {
          expect(request.nativeSource).toEqual({
            protocol: native.protocol,
            provider: native.provider,
            endpoint: native.endpoint,
            model: native.model,
          });
          return { model: "base/old", state: "bad-native" };
        },
      });
      await expect(
        scope.resolveModel(
          "auto/router",
          { events: log.events, input: { messages: [], native }, reason: "user" },
          log,
        ),
      ).rejects.toThrow(/Native context/);
      expect(log.events).toHaveLength(2);
      scope.registerVirtualModel("router-plugin", {
        provider: "auto",
        id: "router",
        route: () =>
          new Promise((resolve) => {
            release = resolve;
            started.shift()?.();
          }),
      });
      const disposed = await begin();
      scope.dispose();
      release?.({ model: "base/old", state: "late" });
      await expect(disposed.pending).rejects.toThrow(/disposed/);
      expect(log.events).toHaveLength(2);
    });
  });
});
