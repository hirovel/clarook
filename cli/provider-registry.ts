// 每个宿主代持有自己的注册表。配置底座与凭据写入仍由 bootstrap 管理,不把扩展定义落盘。

import { isDeepStrictEqual } from "node:util";
import type { CodemodeModel } from "../src/codemode-models.js";
import {
  type CacheRetention,
  CONFIG_TEMPLATE,
  createProvider,
  findApiKey,
  type KernelConfig,
  loadCredentials,
  type ModelConfig,
  modelNames,
  type ProviderConfig,
  removeCredential,
  resolveApiKey,
  resolveModel,
  saveCredential,
} from "../src/config.js";
import { DECISIONS_MODEL } from "../src/cost.js";
import { type AgentEvent, isConversationRequest, now } from "../src/events.js";
import { history, isNavigation } from "../src/history.js";
import { freezeJson, losslessJsonSnapshot } from "../src/json-snapshot.js";
import type { EventLog } from "../src/log.js";
import { composeContext, type Message } from "../src/messages.js";
import { assertNativeSource, type ModelResolveRequest, type ResolvedModel } from "../src/model.js";
import {
  clampEffort,
  EFFORT_LEVELS,
  type EffortLevel,
  type NativeWindow,
  type Provider,
} from "../src/provider.js";
import { chatClassifier } from "../src/providers/chat-classify.js";
import { OPENAI_OPERATIONS_BASE } from "../src/providers/model-operation-http.js";
import { openAIDecisions } from "../src/providers/openai-decisions.js";
import { OPENAI_IMAGE_MODEL, openAIImages } from "../src/providers/openai-images.js";
import { systemOneClassifier } from "../src/providers/system-one.js";
import type { JsonValue } from "../src/tool-result.js";
import { type Bootstrap, modelCacheFacts } from "./bootstrap.js";
import { llamaRouters, syncLlamaRouters } from "./llama/catalog.js";
import { type ModelChoice, type ModelSettings, prepareChoice } from "./model-settings.js";
import { ASSUMED_CONTEXT, inferModelConfig, loadRegistrySync } from "./registry.js";

export type NativeProviderRegistration = {
  models: (string | ModelConfig)[];
  create(model: string, key?: string): Provider;
  requiresApiKey?: boolean;
  apiKeyEnv?: string;
};
export type ProviderRegistration = Partial<ProviderConfig> | NativeProviderRegistration;
export type RegisteredProviderSummary = {
  name: string;
  source: string;
  protocol: string;
  models: string[];
  virtualModels?: string[];
};
type Registration = { source: string; definition: ProviderConfig | NativeProviderRegistration };

type ModelIdentity = { modelLocator: string; effort?: EffortLevel };
type Immutable<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends object
    ? { readonly [K in keyof T]: Immutable<T[K]> }
    : T;
export type VirtualModelRouteRequest = {
  messages: readonly Immutable<Message>[];
  selectedModel: string;
  effort?: EffortLevel;
  reason: ModelResolveRequest["reason"];
  previous?: ModelIdentity;
  failed?: ModelResolveRequest["failed"];
  state?: JsonValue;
  nativeSource?: Omit<NativeWindow, "output">;
  signal?: AbortSignal;
};
export type VirtualModelDefinition = {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  effortLevels?: EffortLevel[];
  route(
    request: VirtualModelRouteRequest,
  ):
    | { model: string; effort?: EffortLevel | undefined; state?: JsonValue | undefined }
    | Promise<{ model: string; effort?: EffortLevel | undefined; state?: JsonValue | undefined }>;
};
type VirtualRegistration = { source: string; definition: VirtualModelDefinition };

function previousModel(events: readonly AgentEvent[]): ModelIdentity | undefined {
  const route = history(events);
  for (const [index, event] of route.entries(true)) {
    if (event.type !== "assistant/message" || event.stopReason === "aborted") continue;
    const requestIndex = event.request;
    if (requestIndex === undefined || requestIndex >= index || !route.has(requestIndex)) continue;
    const request = events[requestIndex];
    if (request?.type !== "request" || !isConversationRequest(request)) continue;
    const effort = request.effort as EffortLevel | undefined;
    return {
      modelLocator: request.provider ? `${request.provider}/${request.model}` : request.model,
      ...(effort && { effort }),
    };
  }
  return undefined;
}

/**
 * 用户没定过默认模型,而内置默认的供应商没有 key:换用配置里第一家有 key 的供应商,取它模型列表的第一个。
 * 供应商与模型的先后都照配置文件;没改过的文件就是模板的先后(deepseek、anthropic、openai)。
 * “没定过”按 default 与模板逐字相同判断:/model default 写的是 供应商/模型,手写别的值也不同,都不换。
 * 不写配置:下次启动重新判断,用户补上 deepseek 的 key 后内置默认照常生效。
 */
export function firstRunModel(
  config: KernelConfig,
  providers: Record<string, ProviderConfig> = config.providers,
): { model: string; notice: string } | undefined {
  if (config.default !== CONFIG_TEMPLATE.default) return undefined;
  const credentials = loadCredentials();
  const usable = ([name, p]: [string, ProviderConfig]) =>
    findApiKey(name, p, process.env, credentials) !== undefined;
  const entries = Object.entries(providers);
  const builtin = entries.find(([, p]) => modelNames(p).includes(config.default));
  if (!builtin || builtin[1].requiresApiKey === false || usable(builtin)) return undefined;
  const found = entries.find((entry) => entry[1].models.length > 0 && usable(entry));
  if (!found) return undefined;
  const model = `${found[0]}/${modelNames(found[1])[0]}`;
  return {
    model,
    notice: `Using ${model}: no API key for ${builtin[0]}, the built-in default. Change it with /model or --model.`,
  };
}

function native(definition: ProviderRegistration): definition is NativeProviderRegistration {
  return "create" in definition;
}

function snapshot(definition: ProviderConfig | NativeProviderRegistration) {
  if (native(definition)) {
    const { create, ...data } = definition;
    return { ...structuredClone(data), create };
  }
  return structuredClone(definition);
}

function unavailable(choice: Omit<ModelChoice, "provider">, reason: string): ModelChoice {
  return {
    ...choice,
    unavailable: reason,
    provider: {
      model: choice.model,
      async complete() {
        throw new Error(reason);
      },
    },
  };
}

export class ProviderRegistry {
  private readonly registrations = new Map<string, Registration>();
  private readonly virtuals = new Map<string, VirtualRegistration>();
  private disposed = false;
  readonly settings: ModelSettings;

  constructor(
    private readonly boot: Bootstrap,
    private readonly onChanged?: (name: string) => void,
    /** 本次启动的缓存保留档位:选模型时交给适配器,保活按它取模型的存活期。 */
    private readonly cacheRetention?: CacheRetention,
  ) {
    // 同一套 defaults/preset 写入仅注入作用域模型验证,避免把临时定义混入配置。
    this.settings = {
      ...boot.settingsFor((name) => {
        if (!this.virtualDefinition(name)) this.resolve(name);
      }),
      listModels: () => this.summaries().flatMap((p) => p.models.map((m) => `${p.name}/${m}`)),
      // 扩展登记的供应商由扩展定模型表,目录不往里加;与虚拟模型同名的也不列。
      catalogueModels: () =>
        (boot.settings.catalogueModels?.() ?? []).filter(
          (locator) =>
            !this.registrations.has(locator.slice(0, locator.indexOf("/"))) &&
            !this.virtuals.has(locator),
        ),
      llama: {
        routers: () => llamaRouters(boot.config),
        sync: (only) =>
          syncLlamaRouters(this, boot.config, { ...(only !== undefined && { only }) }),
      },
      switchModel: (name) => this.choose(name),
      priceFor: (name) => {
        try {
          return this.metadata(name).price;
        } catch {
          return undefined;
        }
      },
      cacheFor: (name) => {
        try {
          if (this.virtualDefinition(name)) return undefined;
          const { providerName, model, definition } = this.resolve(name);
          if (native(definition)) return undefined;
          return modelCacheFacts(
            this.resolveConfigured(`${providerName}/${model}`),
            this.cacheRetention,
          );
        } catch {
          return undefined;
        }
      },
      providers: () =>
        this.summaries().map(({ name, protocol, models, virtualModels }) => {
          if (!this.hasProvider(name))
            return {
              name,
              protocol,
              models,
              ...(virtualModels && { virtualModels }),
              requiresApiKey: false,
            };
          const p = this.definition(name);
          const found = findApiKey(name, p);
          return {
            name,
            protocol,
            models,
            ...(virtualModels && { virtualModels }),
            ...(p.requiresApiKey !== undefined && { requiresApiKey: p.requiresApiKey }),
            ...(p.apiKeyEnv && { env: p.apiKeyEnv }),
            ...(found && { keySource: found.source }),
          };
        }),
      setKey: (name, key) => {
        this.definition(name);
        saveCredential(name, key);
      },
      removeKey: (name) => {
        this.definition(name);
        removeCredential(name);
      },
      verifyKey: async (name, key, signal) => {
        const p = this.definition(name);
        const model = modelNames(p)[0] ?? "";
        const provider = native(p)
          ? this.createNative(p, model, key)
          : createProvider(this.resolveConfigured(`${name}/${model}`), key);
        return provider.listModels ? provider.listModels(signal) : [];
      },
      describeModel: async (name, model) => {
        const virtual = this.virtualDefinition(`${name}/${model}`);
        if (virtual) {
          const { contextWindow, effortLevels } = virtual.definition;
          return {
            model: {
              name: model,
              ...(contextWindow && { contextWindow }),
              ...(effortLevels && { effortLevels: [...effortLevels] }),
            },
            caps: {
              contextWindow: contextWindow ?? 0,
              source: "config",
              ...(effortLevels && { effortLevels: [...effortLevels] }),
            },
            source: "virtual",
          };
        }
        const p = this.definition(name);
        if (!native(p)) return inferModelConfig(name, p, model, loadRegistrySync());
        const metadata = this.nativeMetadata(name, model, p);
        return {
          model: structuredClone(
            p.models.find((m) => typeof m !== "string" && m.name === model) ?? { name: model },
          ) as ModelConfig,
          caps: {
            contextWindow: metadata.contextWindow,
            source: metadata.capabilitySource ?? "assumed",
            ...(metadata.effortLevels && { effortLevels: metadata.effortLevels }),
            ...(metadata.price && { price: metadata.price }),
          },
          source: "extension",
        };
      },
      addModel: (name, model) => {
        if (this.virtuals.has(`${name}/${model.name}`))
          throw new Error(`Physical model "${name}/${model.name}" conflicts with a virtual model.`);
        const registration = this.registrations.get(name);
        if (!registration) {
          this.definition(name);
          boot.settings.addModel?.(name, model);
          return;
        }
        this.register(registration.source, name, {
          ...registration.definition,
          models: [
            ...registration.definition.models.filter(
              (m) => (typeof m === "string" ? m : m.name) !== model.name,
            ),
            model,
          ],
        });
      },
      capabilityNote: async (name, model) => {
        const virtual = this.virtualDefinition(`${name}/${model}`);
        if (virtual)
          return virtual.definition.contextWindow
            ? `${virtual.definition.contextWindow.toLocaleString()} context · virtual`
            : "Unknown context · virtual";
        const p = this.definition(name);
        if (native(p) || this.registrations.has(name)) {
          const info = this.metadata(`${name}/${model}`);
          return `${info.contextWindow.toLocaleString()} context · ${info.capabilitySource}`;
        }
        return (await boot.settings.capabilityNote?.(name, model)) ?? "";
      },
    };
  }

  register(source: string, name: string, definition: ProviderRegistration): void {
    this.assertActive();
    if (
      !source.trim() ||
      !name.trim() ||
      /[\s/]/.test(name) ||
      ["__proto__", "constructor", "prototype"].includes(name)
    )
      throw new Error(
        "Provider source and a provider name without spaces or slashes are required.",
      );
    const previous = this.registrations.get(name);
    if (previous && previous.source !== source) {
      throw new Error(
        `Provider "${name}" is registered by "${previous.source}"; "${source}" cannot replace it.`,
      );
    }
    let resolved: ProviderConfig | NativeProviderRegistration;
    if (native(definition)) {
      if (typeof definition.create !== "function")
        throw new Error(`Provider "${name}" requires a create function.`);
      resolved = snapshot(definition);
    } else {
      const base =
        previous && !native(previous.definition)
          ? previous.definition
          : this.boot.config.providers[name];
      resolved = {
        ...base,
        ...Object.fromEntries(
          Object.entries(definition).filter(([, value]) => value !== undefined),
        ),
      } as ProviderConfig;
      if (
        !["openai", "openai-responses", "anthropic"].includes(resolved.protocol) ||
        typeof resolved.baseUrl !== "string" ||
        !resolved.baseUrl.trim()
      ) {
        throw new Error(`Provider "${name}" requires protocol, baseUrl and models.`);
      }
      resolved = snapshot(resolved);
    }
    if (
      !Array.isArray(resolved.models) ||
      resolved.models.some(
        (m) =>
          !m ||
          typeof (typeof m === "string" ? m : m.name) !== "string" ||
          !(typeof m === "string" ? m : m.name).trim(),
      )
    ) {
      throw new Error(`Provider "${name}" requires a models array with valid model names.`);
    }
    for (const model of modelNames(resolved)) {
      if (this.virtuals.has(`${name}/${model}`))
        throw new Error(`Physical model "${name}/${model}" conflicts with a virtual model.`);
    }
    this.commit(name, { source, definition: resolved });
  }

  unregister(source: string, name: string): void {
    this.assertActive();
    const registration = this.registrations.get(name);
    if (!registration || registration.source !== source) {
      throw new Error(
        `Provider "${name}" is not registered by "${source}"${registration ? `; owner is "${registration.source}"` : ""}.`,
      );
    }
    const base = this.boot.config.providers[name];
    if (base)
      for (const model of modelNames(base)) {
        if (this.virtuals.has(`${name}/${model}`))
          throw new Error(`Physical model "${name}/${model}" conflicts with a virtual model.`);
      }
    this.commit(name);
  }

  registerVirtualModel(source: string, definition: VirtualModelDefinition): void {
    this.assertActive();
    const { provider, id, route, ...data } = definition;
    if (
      !source.trim() ||
      !provider.trim() ||
      /[\s/]/.test(provider) ||
      ["__proto__", "constructor", "prototype"].includes(provider) ||
      !id.trim() ||
      /\s/.test(id) ||
      typeof route !== "function"
    )
      throw new Error("Virtual model requires source, provider, id and route function.");
    if (
      data.contextWindow !== undefined &&
      (!Number.isFinite(data.contextWindow) || data.contextWindow <= 0)
    )
      throw new Error("Virtual model contextWindow must be positive.");
    if (
      data.effortLevels &&
      (!Array.isArray(data.effortLevels) ||
        data.effortLevels.some((effort) => !EFFORT_LEVELS.includes(effort)))
    )
      throw new Error("Virtual model effortLevels are invalid.");
    const locator = `${provider}/${id}`;
    const previous = this.virtuals.get(locator);
    if (previous && previous.source !== source)
      throw new Error(
        `Virtual model "${locator}" is registered by "${previous.source}"; "${source}" cannot replace it.`,
      );
    if (this.hasProvider(provider) && modelNames(this.definition(provider)).includes(id))
      throw new Error(`Virtual model "${locator}" conflicts with a physical model.`);
    this.virtuals.set(locator, {
      source,
      definition: { ...structuredClone(data), provider, id, route },
    });
    try {
      this.onChanged?.(provider);
    } catch (error) {
      if (previous) this.virtuals.set(locator, previous);
      else this.virtuals.delete(locator);
      throw error;
    }
  }

  unregisterVirtualModel(source: string, provider: string, id: string): void {
    this.assertActive();
    const locator = `${provider}/${id}`;
    const previous = this.virtuals.get(locator);
    if (!previous || previous.source !== source)
      throw new Error(
        `Virtual model "${locator}" is not registered by "${source}"${previous ? `; owner is "${previous.source}"` : ""}.`,
      );
    this.virtuals.delete(locator);
    try {
      this.onChanged?.(provider);
    } catch (error) {
      this.virtuals.set(locator, previous);
      throw error;
    }
  }

  /** 没定过默认模型时换用的模型;扩展登记的供应商与虚拟模型都算上。 */
  startModel(): ReturnType<typeof firstRunModel> {
    if (this.virtualDefinition(this.boot.config.default)) return undefined;
    return firstRunModel(this.boot.config, this.configProviders());
  }

  choose(name?: string, retained?: ModelChoice): ModelChoice {
    this.assertActive();
    const start = name === undefined ? this.startModel() : undefined;
    if (start) return { ...this.choose(start.model), startNotice: start.notice };
    const requested = name ?? this.boot.config.default;
    const keep =
      retained && requested === `${retained.providerName}/${retained.model}` ? retained : undefined;
    const virtual = this.virtualDefinition(requested);
    if (virtual) return this.virtualChoice(virtual.definition);
    if (keep?.virtual)
      return unavailable(
        keep,
        `Virtual model "${requested}" is no longer registered. Select an available model.`,
      );
    if (keep && !this.hasProvider(keep.providerName)) {
      return unavailable(
        keep,
        `Provider "${keep.providerName}" is no longer registered. Select an available provider.`,
      );
    }
    const retention = this.cacheRetention && { cacheRetention: this.cacheRetention };
    if (!this.registrations.size && !this.virtuals.size && !keep)
      return this.boot.choose(name, undefined, retention);
    const { providerName, model, definition } = this.resolve(requested);
    const choice = native(definition)
      ? {
          ...this.nativeMetadata(providerName, model, definition),
          provider: this.createNative(
            definition,
            model,
            definition.requiresApiKey === false
              ? findApiKey(providerName, definition)?.key
              : resolveApiKey(providerName, definition),
          ),
        }
      : this.boot.choose(`${providerName}/${model}`, this.configProviders(), retention);
    // 被移出目录的旧选择继续使用当前适配器,不偷换窗口/价格等已选元数据。
    if (keep && !modelNames(definition).includes(model)) {
      const { unavailable: _unavailable, ...metadata } = keep;
      return {
        ...metadata,
        provider: choice.provider,
        ...(choice.unavailable && { unavailable: choice.unavailable }),
      };
    }
    return choice;
  }

  /** 定位符是不是扩展登记的虚拟模型;虚拟模型要路由之后才知道价格。 */
  isVirtual(locator: string): boolean {
    return this.virtualDefinition(locator) !== undefined;
  }

  chooseOrNone(name?: string, retained?: ModelChoice): ModelChoice {
    try {
      return this.choose(name, retained);
    } catch (error) {
      if (!(error instanceof Error) || !/no API key/.test(error.message)) throw error;
      const requested = name ?? this.boot.config.default;
      const keep =
        retained && requested === `${retained.providerName}/${retained.model}`
          ? retained
          : undefined;
      return unavailable(keep ?? this.metadata(requested), error.message);
    }
  }

  async resolveModel(
    selectedLocator: string,
    request: ModelResolveRequest,
    log?: EventLog,
    isCurrentSelection?: () => boolean,
  ): Promise<ResolvedModel> {
    this.assertActive();
    const virtual = this.virtualDefinition(selectedLocator);
    // 日志追加必换新的冻结数组:引用没变就没有新事实,投影必然相同,不必重算比较。
    // 基线只在日志确实变了时才算一次,request.events 冻结,晚算与早算结果相同。
    let baseline: ReturnType<typeof composeContext> | undefined;
    const valid = () => {
      request.signal?.throwIfAborted();
      this.assertActive();
      if (isCurrentSelection && !isCurrentSelection())
        throw new Error("Model selection changed during routing.");
      if (log && log.events !== request.events) {
        baseline ??= composeContext(request.events);
        for (let index = request.events.length; index < log.events.length; index++) {
          const event = log.events[index];
          if (event && isNavigation(event))
            throw new Error("Model context changed during routing.");
        }
        const current = composeContext(log.events);
        if (
          !isDeepStrictEqual(
            { messages: baseline.messages, native: baseline.native },
            { messages: current.messages, native: current.native },
          )
        )
          throw new Error("Model context changed during routing.");
      }
    };
    valid();
    const routed = virtual && (await this.route(virtual.definition, request, valid));
    const locator = routed?.model ?? selectedLocator;
    const effort = routed?.effort ?? request.effort;
    // 路由目标只接受目录项;普通显式选择保留既有的远端模型推导。
    const slash = locator.indexOf("/");
    if (virtual && (slash <= 0 || !locator.slice(slash + 1) || this.virtualDefinition(locator)))
      throw new Error(`Route target "${locator}" must be a registered physical model.`);
    const providerName = locator.slice(0, slash);
    const id = locator.slice(slash + 1);
    if (
      virtual &&
      (!this.hasProvider(providerName) || !modelNames(this.definition(providerName)).includes(id))
    )
      throw new Error(`Route target "${locator}" must be a registered physical model.`);
    const choice = this.choose(locator);
    const prepared = prepareChoice(choice, request.compaction);
    assertNativeSource(prepared.provider, request.input);
    valid();
    const effectiveEffort =
      effort === undefined ? undefined : clampEffort(effort, prepared.effortLevels);
    if (routed?.state !== undefined)
      log?.append({
        type: "ext/event",
        at: now(),
        source: "model-router",
        kind: "state",
        payload: {
          model: `${virtual?.definition.provider}/${virtual?.definition.id}`,
          state: routed.state,
        },
      });
    return {
      ...prepared,
      ...(effectiveEffort !== undefined && { effort: effectiveEffort }),
      ...(virtual && { selectedModel: `${virtual.definition.provider}/${virtual.definition.id}` }),
    };
  }

  /** 问虚拟模型这次用哪个实际模型。state 只在路由给了新值时才有。 */
  private async route(
    definition: VirtualModelDefinition,
    request: ModelResolveRequest,
    valid: () => void,
  ): Promise<{ model: string; effort?: EffortLevel; state?: JsonValue }> {
    const { provider, id, route } = definition;
    const locator = `${provider}/${id}`;
    let priorState: JsonValue | undefined;
    if (request.reason !== "direct") {
      for (const [, event] of history(request.events).entries(true)) {
        if (
          event.type === "ext/event" &&
          event.source === "model-router" &&
          event.kind === "state" &&
          event.payload.model === locator &&
          Object.hasOwn(event.payload, "state")
        ) {
          priorState = losslessJsonSnapshot(event.payload.state, "Router state");
          break;
        }
      }
    }
    const native = request.input.native;
    const previous = request.reason === "direct" ? undefined : previousModel(request.events);
    const routeRequest: VirtualModelRouteRequest = {
      messages: freezeJson(structuredClone(request.input.messages)),
      selectedModel: locator,
      reason: request.reason,
      ...(request.effort !== undefined && { effort: request.effort }),
      ...(previous && { previous }),
      ...(request.failed && { failed: freezeJson(structuredClone(request.failed)) }),
      ...(priorState !== undefined && { state: freezeJson(priorState) }),
      ...(native && {
        nativeSource: freezeJson({
          protocol: native.protocol,
          provider: native.provider,
          endpoint: native.endpoint,
          model: native.model,
        }),
      }),
      ...(request.signal && { signal: request.signal }),
    };
    Object.freeze(routeRequest);
    // 路由不必配合signal;取消结束本地等待,迟到结果仍由Promise观察以免未处理拒绝。
    let removeAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      if (!request.signal) return;
      const onAbort = () => reject(request.signal?.reason ?? new Error("Model routing aborted."));
      request.signal.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => request.signal?.removeEventListener("abort", onAbort);
    });
    const result = await Promise.race([
      Promise.resolve().then(() => {
        valid();
        return route(routeRequest);
      }),
      aborted,
    ]).finally(() => removeAbort?.());
    valid();
    if (!result || typeof result !== "object" || typeof result.model !== "string")
      throw new Error("Virtual model route must return a physical model locator.");
    if (result.effort !== undefined && !EFFORT_LEVELS.includes(result.effort))
      throw new Error("Virtual model route returned an invalid effort.");
    const keepsState = request.reason !== "direct" && Object.hasOwn(result, "state");
    const state =
      keepsState && result.state !== undefined
        ? losslessJsonSnapshot(result.state, "Router state")
        : undefined;
    return {
      model: result.model,
      ...(result.effort !== undefined && { effort: result.effort }),
      ...(state !== undefined && !isDeepStrictEqual(priorState, state) && { state }),
    };
  }

  codemodeModels(provider?: string): CodemodeModel[] {
    this.assertActive();
    const operations = Object.entries(this.configProviders()).flatMap(
      ([name, config]): CodemodeModel[] => {
        if (provider !== undefined && name !== provider) return [];
        // 标了 classifier 的聊天模型:读它对各标签的下一个 token 概率。
        const chat =
          config.protocol === "openai"
            ? (config.models ?? []).flatMap((model): CodemodeModel[] => {
                if (typeof model === "string" || !model.classifier) return [];
                const key = findApiKey(name, config)?.key;
                if (!key && config.requiresApiKey !== false) return [];
                return [
                  {
                    type: "classifier",
                    provider: name,
                    id: model.name,
                    api: "chat-classify",
                    prepare: chatClassifier({
                      baseUrl: config.baseUrl,
                      apiKey: key ?? "",
                      model: model.name,
                      ...(config.extraHeaders && { extraHeaders: config.extraHeaders }),
                    }),
                  },
                ];
              })
            : [];
        // 决策模型:原生端点一次答完全部问题。
        const decisions = (config.decisionModels ?? []).map(
          (id): CodemodeModel => ({
            type: "classifier",
            provider: name,
            id,
            api: "system-one",
            prepare: systemOneClassifier({
              baseUrl: config.baseUrl,
              apiKey: findApiKey(name, config)?.key ?? "",
              model: id,
              ...(config.extraHeaders && { extraHeaders: config.extraHeaders }),
            }),
          }),
        );
        // 同名时原生端点在前:精确查找取到的是它。
        const nativeIds = new Set(decisions.map(({ id }) => id));
        return [
          ...decisions,
          ...chat.filter(({ id }) => !nativeIds.has(id)),
          ...this.openAIOperations(name, config),
        ];
      },
    );
    return [...operations, ...this.chatModels(provider)];
  }

  /** 会话能选的聊天模型,只列不跑:配置、扩展注册与虚拟模型同一张表。 */
  private chatModels(provider?: string): CodemodeModel[] {
    return this.summaries().flatMap((summary): CodemodeModel[] => {
      if (provider !== undefined && summary.name !== provider) return [];
      const definition = this.hasProvider(summary.name) ? this.definition(summary.name) : undefined;
      // 虚拟模型的凭据在路由目标上,这里按可用列。
      const available =
        !definition ||
        definition.requiresApiKey === false ||
        findApiKey(summary.name, definition) !== undefined;
      return summary.models.map((id) => {
        let contextWindow: number | undefined;
        try {
          contextWindow = this.metadata(`${summary.name}/${id}`).contextWindow;
        } catch {
          // 元数据解析失败不影响列出。
        }
        return {
          type: "chat",
          provider: summary.name,
          id,
          name: id,
          api: summary.protocol,
          available,
          ...(contextWindow && { contextWindow }),
        };
      });
    });
  }

  /** 直连 OpenAI 时的两个固定非聊天模型。 */
  private openAIOperations(name: string, config: ProviderConfig): CodemodeModel[] {
    if (
      (config.protocol !== "openai" && config.protocol !== "openai-responses") ||
      config.baseUrl.replace(/\/$/, "") !== OPENAI_OPERATIONS_BASE
    )
      return [];
    const key = findApiKey(name, config)?.key;
    return key
      ? [
          {
            type: "classifier",
            provider: name,
            id: DECISIONS_MODEL,
            prepare: openAIDecisions(key),
          },
          { type: "image", provider: name, id: OPENAI_IMAGE_MODEL, prepare: openAIImages(key) },
        ]
      : [];
  }

  summaries(): RegisteredProviderSummary[] {
    this.assertActive();
    const names = new Set([
      ...Object.keys(this.boot.config.providers),
      ...this.registrations.keys(),
      ...[...this.virtuals.values()].map(({ definition }) => definition.provider),
    ]);
    return [...names].map((name) => {
      const p = this.hasProvider(name) ? this.definition(name) : undefined;
      const virtualModels = [...this.virtuals.values()]
        .filter(({ definition }) => definition.provider === name)
        .map(({ definition }) => definition.id);
      return {
        name,
        source:
          this.registrations.get(name)?.source ??
          (p
            ? "config"
            : (this.virtuals.get(`${name}/${virtualModels[0]}`)?.source ?? "extension")),
        protocol: p ? (native(p) ? "custom" : p.protocol) : "virtual",
        models: [...(p ? modelNames(p) : []), ...virtualModels],
        ...(virtualModels.length && { virtualModels }),
      };
    });
  }

  fork(): ProviderRegistry {
    this.assertActive();
    const fork = new ProviderRegistry(this.boot, undefined, this.cacheRetention);
    for (const [name, registration] of this.registrations)
      fork.registrations.set(name, {
        source: registration.source,
        definition: snapshot(registration.definition),
      });
    for (const [name, registration] of this.virtuals) {
      const { route, ...data } = registration.definition;
      fork.virtuals.set(name, {
        source: registration.source,
        definition: { ...structuredClone(data), route },
      });
    }
    return fork;
  }

  dispose(): void {
    this.disposed = true;
    this.registrations.clear();
    this.virtuals.clear();
  }

  // 构造新适配器失败时,选择与目录一起保留旧版本。
  private commit(name: string, next?: Registration): void {
    const previous = this.registrations.get(name);
    if (next) this.registrations.set(name, next);
    else this.registrations.delete(name);
    try {
      this.onChanged?.(name);
    } catch (error) {
      if (previous) this.registrations.set(name, previous);
      else this.registrations.delete(name);
      throw error;
    }
  }

  private assertActive(): void {
    if (this.disposed) throw new Error("Provider registry has been disposed.");
  }

  private hasProvider(name: string): boolean {
    return this.registrations.has(name) || Object.hasOwn(this.boot.config.providers, name);
  }

  private virtualDefinition(name: string): VirtualRegistration | undefined {
    this.assertActive();
    if (name.includes("/")) return this.virtuals.get(name);
    return [...this.virtuals.values()].find(({ definition }) => definition.id === name);
  }

  private virtualChoice(definition: VirtualModelDefinition): ModelChoice {
    return {
      providerName: definition.provider,
      model: definition.id,
      contextWindow: definition.contextWindow ?? 0,
      virtual: true,
      ...(definition.effortLevels && { effortLevels: [...definition.effortLevels] }),
      provider: {
        model: definition.id,
        async complete() {
          throw new Error("Virtual models must be resolved before execution.");
        },
      },
    };
  }

  private definition(name: string): ProviderConfig | NativeProviderRegistration {
    this.assertActive();
    const p = this.registrations.get(name)?.definition ?? this.boot.config.providers[name];
    if (!p) throw new Error(`Unknown provider "${name}".`);
    return p;
  }

  private configProviders(): Record<string, ProviderConfig> {
    const providers = { ...this.boot.config.providers };
    for (const [name, { definition }] of this.registrations) {
      if (native(definition)) delete providers[name];
      else providers[name] = definition;
    }
    return providers;
  }

  /** 按配置与扩展登记合起来的供应商表解析一个模型。 */
  private resolveConfigured(locator: string) {
    return resolveModel({ ...this.boot.config, providers: this.configProviders() }, locator);
  }

  private resolve(name: string) {
    this.assertActive();
    const slash = name.indexOf("/");
    if (slash > 0) {
      const providerName = name.slice(0, slash);
      const model = name.slice(slash + 1);
      if (!model) throw new Error(`Provider "${providerName}" requires a model name.`);
      return { providerName, model, definition: this.definition(providerName) };
    }
    for (const p of this.summaries()) {
      if (p.models.includes(name))
        return { providerName: p.name, model: name, definition: this.definition(p.name) };
    }
    const resolved = this.resolveConfigured(name);
    return {
      providerName: resolved.providerName,
      model: resolved.model,
      definition: resolved.provider,
    };
  }

  private metadata(name: string): Omit<ModelChoice, "provider"> {
    const virtual = this.virtualDefinition(name);
    if (virtual) {
      const { provider: _provider, ...metadata } = this.virtualChoice(virtual.definition);
      return metadata;
    }
    const { providerName, model, definition } = this.resolve(name);
    if (native(definition)) return this.nativeMetadata(providerName, model, definition);
    const resolved = this.resolveConfigured(`${providerName}/${model}`);
    // 配置里没写价格时用模型目录的,与选模型时的来源链一致;否则费用估算会一直报缺价格。
    const price = resolved.price ?? this.boot.settings.priceFor?.(`${providerName}/${model}`);
    return {
      providerName,
      model,
      contextWindow: resolved.contextWindow,
      ...(resolved.effortLevels && { effortLevels: resolved.effortLevels }),
      ...(price && { price }),
    };
  }

  private nativeMetadata(
    name: string,
    model: string,
    definition: NativeProviderRegistration,
  ): Omit<ModelChoice, "provider"> {
    const item = definition.models.find((m) => (typeof m === "string" ? m : m.name) === model);
    const config = typeof item === "object" ? item : undefined;
    return {
      providerName: name,
      model,
      contextWindow: config?.contextWindow ?? ASSUMED_CONTEXT,
      capabilitySource: config?.contextWindow ? "config" : "assumed",
      ...(config?.price && { price: config.price }),
      ...(config?.effortLevels && { effortLevels: config.effortLevels }),
    };
  }

  private createNative(
    definition: NativeProviderRegistration,
    model: string,
    key?: string,
  ): Provider {
    const provider = definition.create(model, key);
    if (!provider || provider.model !== model || typeof provider.complete !== "function")
      throw new Error(`Custom provider must return a Provider for model "${model}".`);
    return provider;
  }
}
