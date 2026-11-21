// 把路由器当前的模型状态登记成该供应商的模型目录。
// 路由器可能被别的客户端共用,所以目录每次都按它报告的状态重建,不在本地记状态。
import { findApiKey, type KernelConfig, type ModelConfig } from "../../src/config.js";
import { errorMessage } from "../../src/providers/errors.js";
import type { ProviderRegistry } from "../provider-registry.js";
import { LlamaClient, type LlamaModel } from "./client.js";

export const LLAMA_ROUTER = "llama.cpp";
const SOURCE = "llama.cpp router";

/** 配置里标了 router 的供应商。 */
export function llamaRouters(config: KernelConfig): { name: string; client: LlamaClient }[] {
  return Object.entries(config.providers).flatMap(([name, provider]) =>
    provider.router === LLAMA_ROUTER
      ? [{ name, client: new LlamaClient(provider.baseUrl, findApiKey(name, provider)?.key) }]
      : [],
  );
}

const isDecision = (model: LlamaModel): boolean =>
  model.architecture?.output_modalities?.includes("decisions") === true;
const isChat = (model: LlamaModel): boolean =>
  !isDecision(model) || model.architecture?.output_modalities?.includes("text") === true;

/** 上下文长度:运行中的实际值,其次启动参数,最后训练长度。 */
function contextWindow(model: LlamaModel): number {
  if (model.meta?.n_ctx && model.meta.n_ctx > 0) return model.meta.n_ctx;
  const args = model.status.args ?? [];
  for (let index = 0; index < args.length - 1; index++) {
    if (!["--ctx-size", "-c", "-ctx"].includes(args[index] ?? "")) continue;
    const value = Number(args[index + 1]);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  return model.meta?.n_ctx_train && model.meta.n_ctx_train > 0 ? model.meta.n_ctx_train : 128000;
}

/**
 * 能直接收请求的模型:已加载的和休眠的(请求会唤醒);路由器开着自动加载时,未加载的也算。
 * 聊天模型同时作分类器;决策模型不能生成文字,只进 decisionModels。
 */
export function llamaCatalog(
  models: readonly LlamaModel[],
  autoload: boolean,
): { models: ModelConfig[]; decisionModels: string[] } {
  const routable = models.filter(
    ({ status }) =>
      status.value === "loaded" ||
      status.value === "sleeping" ||
      (autoload && status.value === "unloaded"),
  );
  return {
    models: routable.filter(isChat).map((model) => ({
      name: model.id,
      contextWindow: contextWindow(model),
      classifier: true,
    })),
    decisionModels: models.filter(isDecision).map(({ id }) => id),
  };
}

/** 重建各路由器供应商的目录。连不上的保留原目录,返回说明;不抛错,不挡住会话。 */
export async function syncLlamaRouters(
  registry: ProviderRegistry,
  config: KernelConfig,
  options: { timeoutMs?: number; only?: string } = {},
): Promise<string[]> {
  const problems: string[] = [];
  await Promise.all(
    llamaRouters(config).map(async ({ name, client }) => {
      if (options.only !== undefined && options.only !== name) return;
      const signal = AbortSignal.timeout(options.timeoutMs ?? 2000);
      try {
        const [models, autoload] = await Promise.all([
          client.list({ signal }),
          client.autoload(signal).catch(() => false),
        ]);
        registry.register(SOURCE, name, llamaCatalog(models, autoload));
      } catch (error) {
        problems.push(
          `${name}: ${signal.aborted ? `no answer from ${client.serverUrl}` : errorMessage(error)}`,
        );
      }
    }),
  );
  return problems;
}
