// 启动与模型配置的宿主契约;不依赖终端组件或应用组装。

import type { ModelConfig, Preset, ProviderConfig } from "../src/config.js";
import type { Price } from "../src/cost.js";
import type { CompactionConfig } from "../src/loop.js";
import { type PreparedModel, prepareModel } from "../src/model.js";
import type { ThinkingMode } from "../src/providers/anthropic.js";
import type { McpSettingField, SettingLayers } from "../src/settings.js";
import type { LlamaClient } from "./llama/client.js";
import type { CapabilitySource, CatalogListing, Inferred } from "./registry.js";

export type ModelChoice = Pick<
  PreparedModel,
  "provider" | "contextWindow" | "effortLevels" | "price"
> & {
  model: string;
  providerName: string;
  /** 虚拟目录项只提供选择身份;实际执行由路由解析。 */
  virtual?: boolean;
  /** 窗口数据的出处:config / models.dev / assumed。 */
  capabilitySource?: CapabilitySource;
  /** 没定过默认模型、换用了有 key 的供应商时的一行说明;入口打一次。 */
  startNotice?: string;
  /** 拿不到 provider 的原因(缺 key);界面据此打开登录对话框,发消息时提示。 */
  unavailable?: string;
};

/** 选择元数据只在这里转成实际执行值;压缩模板已加载,此处不读文件。 */
export function prepareChoice(choice: ModelChoice, compaction?: CompactionConfig): PreparedModel {
  return prepareModel(
    {
      provider: choice.provider,
      modelLocator: `${choice.providerName}/${choice.model}`,
      contextWindow: choice.contextWindow,
      ...(choice.virtual && { virtual: true }),
      ...(choice.effortLevels && { effortLevels: choice.effortLevels }),
      ...(choice.price && { price: choice.price }),
    },
    compaction,
  );
}

export type ModelSettings = {
  /** llama.cpp 路由器供应商;sync 按路由器当前状态重建该供应商的模型目录,返回连不上的说明。 */
  llama?: {
    routers(): { name: string; client: LlamaClient }[];
    sync(only?: string): Promise<string[]>;
  };
  /** "供应商/模型" 列表,供 /model 与补全使用。 */
  listModels(): string[];
  /** 有 key 的官方供应商在模型目录里、没写进配置的模型,同样写作 "供应商/模型"。 */
  catalogueModels?(): string[];
  /** 顶层配置的默认模型;defaults.model 是可移除的覆盖。 */
  defaultModel?(): string;
  /** 某模型的价格;没配置返回 undefined。会话里换过模型时按各自价格累计。 */
  priceFor?(model: string): Price | undefined;
  /** 某模型的缓存存活期与思考方式;缓存保活据此判断资格与可重放性。 */
  cacheFor?(model: string): { ttlSeconds?: number; thinkingMode?: ThinkingMode } | undefined;
  /** 按名切换模型(可能需要读 key),返回新 provider。 */
  switchModel(name: string): ModelChoice;
  /** 写入某供应商的 key 并落盘。 */
  setKey(providerName: string, key: string): void;
  /** 从凭据文件删掉某供应商的 key;只按名字,不读 key 的值。 */
  removeKey?(providerName: string): void;
  /** 把某模型设为缺省并落盘。 */
  setDefault(model: string): void;
  /** 供应商清单(名、协议、key 来源、环境变量名、配置里的模型),登录对话框用。 */
  providers?(): ProviderSummary[];
  /** 用一把 key 向供应商查模型清单;失败可能来自凭据、接口或网络。登录验证可取消。 */
  verifyKey?(providerName: string, key: string, signal?: AbortSignal): Promise<string[]>;
  /** 给配置里没有的模型推出配置(models.dev → 抄最像的 → 假设),带出处;选择器用来写行注与落盘。 */
  describeModel?(providerName: string, modelId: string): Promise<Inferred>;
  /** 把一个模型写进配置并落盘。 */
  addModel?(providerName: string, model: ModelConfig): void;
  /** models.dev 目录里 Clarook 能直连的供应商;登录对话框的 Other provider… 用。 */
  catalogProviders?(): Promise<CatalogListing>;
  /** 把一个新供应商写进配置并落盘;同名已存在时报错。 */
  addProvider?(name: string, provider: ProviderConfig): void;
  /** 已配置模型生效的能力数据一行注(窗口、价格、出处;配置覆盖了登记簿时带登记簿的值)。 */
  capabilityNote?(providerName: string, modelId: string): Promise<string>;
  /** 配置的 defaults 与当前预设:/settings 据此写来源列。 */
  settingLayers?(): SettingLayers;
  /** 写一个开关进配置 defaults 并落盘;undefined 删掉那一项。 */
  saveSetting?(key: string, value: unknown): void;
  /** 一次保存组合中的多个设置，避免部分写入。 */
  saveSettings?(values: Partial<Preset>): void;
  /** 修改用户配置中已有服务器的字段；不创建遮蔽项目或扩展的新声明。 */
  saveMcpSetting?(server: string, field: McpSettingField, value: unknown): void;
  /** 只包含方案,不暴露供应商连接或凭据。 */
  listPresets?(): { name: string; values: Preset }[];
  savePreset?(name: string, values: Preset): void;
  /** 把方案写为后续启动的 defaults,不伪装成当前会话已切换。 */
  usePreset?(name: string): void;
};

export type ProviderSummary = {
  name: string;
  protocol: string;
  /** false 表示明确无需凭据,登录直接选择目录模型。 */
  requiresApiKey?: boolean;
  /** 存放 key 的环境变量名(配置里给了才有)。 */
  env?: string;
  /** key 现在从哪来;没有就是缺。 */
  keySource?: "env" | "credentials" | "config";
  /** 配置里列出的模型名。 */
  models: string[];
  /** 同一供应商下无需独立凭据的虚拟目录项。 */
  virtualModels?: string[];
};
