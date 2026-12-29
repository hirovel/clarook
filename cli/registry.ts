// 模型登记簿:models.dev 的公开清单(opencode 与 pi 都用它)是能力数据的缺省来源,配置只写覆盖。
// 顺序:模型对象里明写的 > models.dev(内置快照 + 每天刷新的缓存)> 供应商级配置 > 假设;每一级都有出处,上屏可见。
// 服务器上有、配置里没有的模型:models.dev 命中就只把名字写进配置(数据保持活的);
// 没命中抄最像的已配置模型(最长公共前缀)写进去;再不行只写名字,运行时按假设值并标红。
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  CONFIG_TEMPLATE,
  clarookHome,
  type ModelConfig,
  type ModelPrice,
  modelConfig,
  modelNames,
  type ProviderConfig,
  writeFileAtomic,
} from "../src/config.js";
import type { EffortLevel } from "../src/provider.js";
import type { ThinkingMode } from "../src/providers/anthropic.js";
import { fmtTok } from "./inspector-format.js";
import { SNAPSHOT, SNAPSHOT_DATE } from "./models.snapshot.js";

export const REGISTRY_URL = "https://models.dev/api.json";
/** 缓存有效期:一天。过期后后台重取,取不到就继续用旧的。 */
export const REGISTRY_TTL_MS = 24 * 60 * 60 * 1000;

export type RegistryModel = {
  id: string;
  name?: string;
  reasoning?: boolean;
  reasoning_options?: { type: string; values?: string[]; [k: string]: unknown }[];
  tool_call?: boolean;
  limit?: { context?: number; input?: number; output?: number };
  /** models.dev 的输入输出模态;只保留 input,用来判断能否收图片。 */
  modalities?: { input?: string[] };
  /** 每百万 token 的美元。 */
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  /** models.dev 的生命周期标记;deprecated 不进登录候选。 */
  status?: string;
  /** 个别模型走与供应商不同的 SDK 包或地址;这类模型不能沿用供应商级协议。 */
  provider?: { npm?: string; api?: string };
};

export type Registry = Record<
  string,
  {
    id?: string;
    name?: string;
    api?: string;
    /** 该家在 AI SDK 里的包名;协议由它推出(catalogProtocol)。 */
    npm?: string;
    env?: string[];
    models?: Record<string, RegistryModel>;
  }
>;

export function registryCachePath(env = process.env): string {
  return join(clarookHome(env), "models.dev.json");
}

/**
 * 取登记簿:缓存新鲜就直接用;否则联网取并写缓存;联网失败退回旧缓存;都没有返回 undefined。
 * 4 秒超时,不阻塞登录对话框太久。
 */
export async function fetchRegistry(
  opts: {
    cachePath?: string;
    ttlMs?: number;
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
    /** 调用方启动时已经读过的缓存(null 是“读过,没有”):不再整份重读、重解析一遍。 */
    cached?: RegistryCache | null;
  } = {},
): Promise<Registry | undefined> {
  const path = opts.cachePath ?? registryCachePath();
  const ttl = opts.ttlMs ?? REGISTRY_TTL_MS;
  const cached = opts.cached === undefined ? readRegistryCache(path) : (opts.cached ?? undefined);
  // 0.2.0 之前的缓存不存 npm,登录目录推不出任何供应商的协议;这种缓存不论新旧都当场重取一次。
  if (cached && Date.now() - cached.mtime < ttl && hasCatalogue(cached.data)) return cached.data;
  return (await refreshRegistry(opts)) ?? cached?.data;
}

/**
 * 登记簿带不带登录目录要用的 npm 包名;内置快照与旧缓存列了供应商却一个 npm 都没有。
 * 空登记簿不算缺:测试与安装检查用新鲜的 {} 缓存表示"不联网"。
 */
export function hasCatalogue(registry: Registry | undefined): boolean {
  const providers = Object.values(registry ?? {});
  return providers.length === 0 || providers.some((p) => typeof p?.npm === "string");
}

/** 立即联网取一次并写缓存,不看有效期;取不到返回 undefined,缓存保持原样。 */
export async function refreshRegistry(
  opts: { cachePath?: string; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<Registry | undefined> {
  const path = opts.cachePath ?? registryCachePath();
  try {
    const f = opts.fetchImpl ?? fetch;
    const res = await f(REGISTRY_URL, { signal: AbortSignal.timeout(opts.timeoutMs ?? 4000) });
    if (!res.ok) throw new Error(`models.dev ${res.status}`);
    const full = (await res.json()) as Registry;
    if (!full || typeof full !== "object" || Array.isArray(full))
      throw new Error("models.dev returned an unexpected body");
    // 原文近七兆字节,每次启动都要整份解析;缓存只留用到的字段。
    const data = slimRegistry(full);
    // 维护页与出错正文也是 JSON 对象:没有一个带模型的供应商就不算目录,不覆盖好的缓存。
    if (!Object.values(data).some((p) => Object.keys(p?.models ?? {}).length > 0))
      throw new Error("models.dev returned no models");
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // 原子替换:两个进程同时刷新时,另一个读不到半份缓存。
    writeFileAtomic(path, JSON.stringify(data), 0o666);
    return data;
  } catch {
    return undefined;
  }
}

const MODEL_FIELDS: (keyof RegistryModel)[] = [
  "id",
  "name",
  "reasoning",
  "reasoning_options",
  "tool_call",
  "limit",
  "cost",
  "status",
];

/** 只留用到的字段。价格只留四项:分档与超长上下文加价不保留,费用显示按基础档。 */
export function slimRegistry(full: Registry, only?: readonly string[]): Registry {
  const out: Registry = {};
  for (const [id, provider] of Object.entries(full)) {
    if (only && !only.includes(id)) continue;
    if (!provider || typeof provider !== "object") continue;
    const models: Record<string, RegistryModel> = {};
    for (const [modelId, model] of Object.entries(provider.models ?? {})) {
      const slim = {} as Record<string, unknown>;
      for (const field of MODEL_FIELDS) if (model[field] !== undefined) slim[field] = model[field];
      if (Array.isArray(model.modalities?.input))
        slim.modalities = { input: model.modalities.input };
      if (model.provider?.npm || model.provider?.api)
        slim.provider = {
          ...(model.provider.npm && { npm: model.provider.npm }),
          ...(model.provider.api && { api: model.provider.api }),
        };
      if (model.cost) {
        const { input, output, cache_read, cache_write } = model.cost;
        slim.cost = {
          ...(input !== undefined && { input }),
          ...(output !== undefined && { output }),
          ...(cache_read !== undefined && { cache_read }),
          ...(cache_write !== undefined && { cache_write }),
        };
      }
      models[modelId] = slim as RegistryModel;
    }
    out[id] = {
      ...(provider.id && { id: provider.id }),
      ...(provider.name && { name: provider.name }),
      ...(provider.api && { api: provider.api }),
      ...(provider.npm && { npm: provider.npm }),
      ...(provider.env && { env: provider.env }),
      models,
    };
  }
  return out;
}

/** 同步取登记簿:缓存文件能读就用它(新旧不论),否则内置快照。启动时用,不等网络。 */
export function loadRegistrySync(cachePath = registryCachePath()): Registry {
  return readRegistryCache(cachePath)?.data ?? SNAPSHOT;
}

export { SNAPSHOT, SNAPSHOT_DATE };

export type RegistryCache = { data: Registry; mtime: number };

/** 读缓存文件与它的修改时间;不在或读不了是 undefined。 */
export function readRegistryCache(path = registryCachePath()): RegistryCache | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return {
      data: JSON.parse(readFileSync(path, "utf8")) as Registry,
      mtime: statSync(path).mtimeMs,
    };
  } catch {
    return undefined;
  }
}

/** 我们的供应商名是用户起的;按 baseUrl 的主机认 models.dev 里的 id,认不出就按名字。 */
export function registryProviderId(
  providerName: string,
  p: Pick<ProviderConfig, "baseUrl">,
): string {
  const host = (() => {
    try {
      return new URL(p.baseUrl).hostname;
    } catch {
      return "";
    }
  })();
  if (/deepseek\.com$/.test(host)) return "deepseek";
  if (/openai\.com$/.test(host)) return "openai";
  if (/anthropic\.com$/.test(host)) return "anthropic";
  if (/openrouter\.ai$/.test(host)) return "openrouter";
  return providerName;
}

/** 在登记簿里找一个模型:先按供应商 id,再全库按模型 id 扫。 */
export function lookupModel(
  registry: Registry,
  providerId: string,
  modelId: string,
): RegistryModel | undefined {
  const direct = registry[providerId]?.models?.[modelId];
  if (direct) return direct;
  for (const p of Object.values(registry)) {
    const m = p.models?.[modelId];
    if (m) return m;
  }
  return undefined;
}

const EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

/** 登记簿条目 → 配置里的模型对象。价格单位一致(每百万 token,美元)。 */
export function modelConfigFromRegistry(modelId: string, m: RegistryModel): ModelConfig {
  const effort = m.reasoning_options
    ?.find((o) => o.type === "effort")
    ?.values?.filter((v): v is EffortLevel => EFFORTS.has(v));
  // 开关与档位是两项能力;仅有开关时不猜测可用档位。档位里的 none 就是关(OpenAI 的写法)。
  if (
    effort?.length &&
    m.reasoning_options?.some((o) => o.type === "toggle" || o.values?.includes("none"))
  ) {
    effort.unshift("off");
  }
  // 只列思考预算、没有强度档的模型(Haiku 4.5)不认 adaptive,按那种写法发会被拒。
  const budgetOnly =
    !effort?.length && m.reasoning_options?.some((o) => o.type === "budget_tokens");
  return {
    name: modelId,
    ...(budgetOnly && { thinkingMode: "budget" as const }),
    ...(m.limit?.context && { contextWindow: m.limit.context }),
    ...(m.limit?.output && { maxTokens: m.limit.output }),
    ...(effort && effort.length > 0 && { effortLevels: effort }),
    ...(m.cost?.input !== undefined &&
      m.cost.output !== undefined && {
        price: {
          input: m.cost.input,
          output: m.cost.output,
          ...(m.cost.cache_read !== undefined && { cacheRead: m.cost.cache_read }),
        },
      }),
    ...(Array.isArray(m.modalities?.input) && { imageInput: m.modalities.input.includes("image") }),
  };
}

/** 假设值:没有任何依据时的保守窗口。宁可早压缩,不要撞 400。 */
export const ASSUMED_CONTEXT = 65536;

export type CapabilitySource = "config" | "models.dev" | "assumed";

/** 一个模型生效的能力数据与每项的出处。 */
export type Capabilities = {
  contextWindow: number;
  maxTokens?: number;
  effortLevels?: EffortLevel[];
  price?: ModelPrice;
  /** 是否接受图片输入;未知(配置与目录都没写)时不出现,照常发送图片。 */
  imageInput?: boolean;
  /** 目录给出的思考写法;只用于没写进配置的模型,写进配置的照配置原样发。 */
  thinkingMode?: ThinkingMode;
  /** 窗口的出处;上屏显示的就是它。 */
  source: CapabilitySource;
  priceSource?: CapabilitySource;
};

/**
 * 生效的能力数据:模型对象里明写的 > models.dev > 供应商级配置 > 假设。
 * 每项独立回退(窗口可能来自登记簿而强度档来自配置)。
 */
export function resolveCapabilities(
  providerName: string,
  p: ProviderConfig,
  modelId: string,
  registry: Registry | undefined,
): Capabilities {
  const m = modelConfig(p, modelId);
  const hit = registry
    ? lookupModel(registry, registryProviderId(providerName, p), modelId)
    : undefined;
  const reg = hit ? modelConfigFromRegistry(modelId, hit) : undefined;
  const contextWindow = m.contextWindow ?? reg?.contextWindow ?? p.contextWindow ?? ASSUMED_CONTEXT;
  const source: CapabilitySource =
    m.contextWindow !== undefined
      ? "config"
      : reg?.contextWindow !== undefined
        ? "models.dev"
        : p.contextWindow !== undefined
          ? "config"
          : "assumed";
  const maxTokens = m.maxTokens ?? reg?.maxTokens ?? p.maxTokens;
  const effortLevels = m.effortLevels ?? reg?.effortLevels ?? p.effortLevels;
  const price = m.price ?? reg?.price;
  const imageInput = m.imageInput ?? reg?.imageInput;
  const thinkingMode =
    p.thinkingMode ?? (modelNames(p).includes(modelId) ? undefined : reg?.thinkingMode);
  return {
    contextWindow,
    source,
    ...(thinkingMode && { thinkingMode }),
    ...(imageInput !== undefined && { imageInput }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...(effortLevels && { effortLevels }),
    ...(price && { price, priceSource: m.price ? "config" : "models.dev" }),
  };
}

/** 模型选择器只显示可核对的窗口与出处;静态价目不在默认界面出现。 */
export function describeCapabilities(caps: Capabilities): string {
  return [`${fmtTok(caps.contextWindow)} ctx`, caps.source].join(" · ");
}

export type Inferred = {
  /** 写进配置的对象:登记簿命中只写名字(数据保持活的),抄来的带数据。 */
  model: ModelConfig;
  /** 写进去之后生效的能力数据。 */
  caps: Capabilities;
  /** 数据从哪来,原样显示在行上。 */
  source: string;
};

/** 最像的已配置模型:最长公共前缀,至少 6 个字符才算像。 */
export function closestConfigured(p: ProviderConfig, modelId: string): ModelConfig | undefined {
  let best: { m: string | ModelConfig; len: number } | undefined;
  for (const m of p.models) {
    const name = typeof m === "string" ? m : m.name;
    let i = 0;
    while (i < name.length && i < modelId.length && name[i] === modelId[i]) i++;
    if (i >= 6 && (!best || i > best.len)) best = { m, len: i };
  }
  if (!best) return undefined;
  return typeof best.m === "string" ? { name: best.m } : best.m;
}

/** 给一个配置里没有的模型推出配置:三级回退,标出处。 */
export function inferModelConfig(
  providerName: string,
  p: ProviderConfig,
  modelId: string,
  registry: Registry | undefined,
): Inferred {
  const hit = registry && lookupModel(registry, registryProviderId(providerName, p), modelId);
  const withIt = (model: ModelConfig): ProviderConfig => ({ ...p, models: [...p.models, model] });
  if (hit?.limit?.context) {
    // 登记簿命中:配置里只留名字,窗口与价格每天跟着登记簿走。
    const model: ModelConfig = { name: modelId };
    return {
      model,
      caps: resolveCapabilities(providerName, withIt(model), modelId, registry),
      source: "models.dev",
    };
  }
  const sibling = closestConfigured(p, modelId);
  if (sibling) {
    const { name: _name, ...rest } = sibling;
    const model: ModelConfig = { ...rest, name: modelId };
    return {
      model,
      caps: resolveCapabilities(providerName, withIt(model), modelId, registry),
      source: `copied from ${sibling.name}`,
    };
  }
  const model: ModelConfig = { name: modelId };
  const caps = resolveCapabilities(providerName, withIt(model), modelId, registry);
  return { model, caps, source: `assumed ${fmtTok(caps.contextWindow)} context` };
}

/** 一行说明:窗口与出处,给选择器的行注。 */
export function describeInferred(inf: Inferred): string {
  const k = inf.caps;
  return [`${fmtTok(k.contextWindow)} ctx`, inf.source].join(" · ");
}

/** 已配置模型的一行注:生效的窗口、价格、出处;配置覆盖了登记簿且两者不同时,把登记簿的值也带上。 */
export function capabilityNote(
  registry: Registry | undefined,
  providerName: string,
  p: ProviderConfig,
  modelId: string,
): string {
  const caps = resolveCapabilities(providerName, p, modelId, registry);
  const hit = registry
    ? lookupModel(registry, registryProviderId(providerName, p), modelId)
    : undefined;
  const reg = hit?.limit?.context;
  const note = describeCapabilities(caps);
  return caps.source === "config" && reg !== undefined && reg !== caps.contextWindow
    ? `${note} (models.dev says ${fmtTok(reg)})`
    : note;
}

// ---------- /model 里的目录模型 ----------

/** 这一家在目录里、能用供应商级线路调工具、没有弃用的模型;换了包或地址的模型不走供应商级线路。 */
function usableModels(provider: Registry[string]): string[] {
  return Object.entries(provider.models ?? {})
    .filter(
      ([, m]) =>
        m.tool_call === true &&
        m.status !== "deprecated" &&
        (m.provider?.npm ?? provider.npm) === provider.npm &&
        (m.provider?.api ?? provider.api) === provider.api,
    )
    .map(([modelId]) => modelId);
}

/** 末尾的斜杠与 /v1 不算差别:DeepSeek 两种写法都公布。 */
const endpoint = (url: string) => url.trim().toLowerCase().replace(/\/+$/, "").replace(/\/v1$/, "");

/**
 * 一家供应商在目录里、但没写进配置的可用模型,按名字排。只认内置目录带的三家,并且协议与地址都是那一家自己的:
 * 中转站卖哪些模型目录不知道,替它列就是编造。官方地址以配置模板为准,这里不另抄一份。
 */
export function catalogueModels(registry: Registry, p: ProviderConfig): string[] {
  const id = Object.keys(SNAPSHOT).find((name) => {
    const own = CONFIG_TEMPLATE.providers[name];
    return own?.protocol === p.protocol && endpoint(own.baseUrl) === endpoint(p.baseUrl);
  });
  const entry = id === undefined ? undefined : registry[id];
  if (!entry) return [];
  const configured = new Set(modelNames(p));
  return usableModels(entry)
    .filter((name) => !configured.has(name))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

// ---------- 登录目录:models.dev 里 Clarook 能直连的供应商 ----------
// 协议按 models.dev 的 npm 字段推:它写的是 opencode 用哪个 AI SDK 包连这一家,包决定线路格式。
// 只认三种包对应的线路;其余包(Bedrock、Vertex、Gemini 等各家 SDK)是 Clarook 不说的协议。

const NPM_PROTOCOL: Record<string, ProviderConfig["protocol"]> = {
  "@ai-sdk/openai-compatible": "openai",
  // OpenRouter 自带的 SDK 包,线路是 OpenAI chat completions(POST /api/v1/chat/completions)。
  "@openrouter/ai-sdk-provider": "openai",
  // AI SDK 的 openai 包缺省走 Responses 接口。
  "@ai-sdk/openai": "openai-responses",
  "@ai-sdk/anthropic": "anthropic",
};

/** 一家目录供应商的协议与地址;推不出时给出原因。 */
export function catalogProtocol(
  npm: string | undefined,
  api: string | undefined,
): { protocol: ProviderConfig["protocol"]; baseUrl: string } | { reason: string } {
  const protocol = npm ? NPM_PROTOCOL[npm] : undefined;
  if (!protocol) return { reason: `uses ${npm ?? "an unnamed SDK"}, which Clarook does not speak` };
  if (!api) return { reason: `has no public base URL (${npm} supplies it)` };
  if (api.includes("${")) return { reason: "needs an account-specific base URL" };
  const trimmed = api.replace(/\/+$/, "");
  if (protocol !== "anthropic") return { protocol, baseUrl: trimmed };
  // AI SDK 的 Anthropic 地址带 /v1;Clarook 的适配器自己拼 /v1/messages。
  if (!trimmed.endsWith("/v1")) return { reason: "has an Anthropic base URL without /v1" };
  return { protocol, baseUrl: trimmed.slice(0, -3) };
}

export type CatalogProvider = {
  /** models.dev 的 id,同时用作配置里的供应商名;registryProviderId 按名回认,能力数据保持活的。 */
  id: string;
  name: string;
  /** 写进配置的条目:模型留空,验证 key 后从服务器清单选,选中的才写进去。 */
  config: ProviderConfig;
  /** 目录里能用这条协议调工具的模型;key 未验证时作为候选。 */
  models: string[];
};

/**
 * 登录目录的内容。missing:手上的登记簿根本没有目录数据(只有快照或旧缓存);
 * offline:宿主按 offline 设置没有联网刷新,由宿主填。
 */
export type CatalogListing = {
  usable: CatalogProvider[];
  unavailable: number;
  missing: boolean;
  offline?: boolean;
};

/** 目录里能直连的供应商,按显示名排序;unavailable 是推不出协议或地址的家数。 */
export function catalogProviders(registry: Registry | undefined): CatalogListing {
  // 内置快照只含直连的三家,不是目录:没下载到时不能说“都已在配置里”。
  if (registry === SNAPSHOT || !hasCatalogue(registry))
    return { usable: [], unavailable: 0, missing: true };
  const usable: CatalogProvider[] = [];
  let unavailable = 0;
  for (const [id, p] of Object.entries(registry ?? {})) {
    const wire = catalogProtocol(p.npm, p.api);
    if ("reason" in wire) {
      unavailable += 1;
      continue;
    }
    usable.push({
      id,
      name: p.name ?? id,
      config: {
        ...wire,
        ...(p.env?.[0] && { apiKeyEnv: p.env[0] }),
        models: [],
      },
      models: usableModels(p),
    });
  }
  usable.sort((a, b) => a.name.localeCompare(b.name));
  return { usable, unavailable, missing: false };
}
