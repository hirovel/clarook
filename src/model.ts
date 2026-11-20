import type { Price } from "./cost.js";
import type { AgentEvent, Usage } from "./events.js";
import type { CompactionConfig } from "./loop.js";
import type { EffortLevel, PreparedInput, Provider } from "./provider.js";

type ModelOperationReceipt = { usage?: Usage; responseId?: string };
export type ModelOperationResult = ModelOperationReceipt &
  ({ status: "success"; value: object } | { status: "error" | "unknown"; error: string });

/** 数值与能力描述在目录，prepare 只校验并准备一次实际请求。 */
export type ModelOperationRun = (signal: AbortSignal) => Promise<ModelOperationResult>;

/** 一次实际执行的模型与预算;传输对象继续由组装者持有。 */
export type PreparedModel = {
  provider: Provider;
  modelLocator: string;
  contextWindow: number;
  effortLevels?: EffortLevel[];
  price?: Price;
  compaction?: CompactionConfig;
  virtual?: true;
};

/** 路由只决定本次实际执行;选中项与路由状态继续归原会话事实。 */
export type ModelResolveRequest = {
  events: readonly AgentEvent[];
  input: PreparedInput;
  reason: "user" | "continuation" | "retry" | "direct";
  effort?: EffortLevel;
  signal?: AbortSignal;
  compaction?: CompactionConfig;
  failed?: { modelLocator: string; effort?: EffortLevel; error: unknown };
};

export type ResolvedModel = PreparedModel & {
  effort?: EffortLevel;
  selectedModel?: string;
};

export type ModelResolver = (
  request: ModelResolveRequest,
) => ResolvedModel | Promise<ResolvedModel>;

/** 密文只允许回到已证明的精确来源;不能靠裸模型名猜供应商或endpoint。 */
export function assertNativeSource(provider: Provider, input: PreparedInput): void {
  const native = input.native;
  if (!native) return;
  const source = provider.nativeSource;
  if (
    !source ||
    source.protocol !== native.protocol ||
    source.provider !== native.provider ||
    source.endpoint !== native.endpoint ||
    source.model !== native.model
  )
    throw new Error("Native context belongs to a different provider, endpoint or model.");
}

/** 请求保留裸模型名供展示,完整定位符通过独立provider事实计费。 */
export function modelRequestFacts(model: ResolvedModel) {
  const separator = model.modelLocator.indexOf("/");
  return {
    ...(separator > 0 && { provider: model.modelLocator.slice(0, separator) }),
    contextWindow: model.contextWindow,
    ...(model.selectedModel && { selectedModel: model.selectedModel }),
  };
}

/** 模板已由宿主加载;这里只绑定实际窗口,避免子任务共享可变配置。 */
export function prepareModel(
  selection: Omit<PreparedModel, "compaction">,
  compaction?: CompactionConfig,
): PreparedModel {
  return {
    provider: selection.provider,
    modelLocator: selection.modelLocator,
    contextWindow: selection.contextWindow,
    ...(selection.effortLevels && { effortLevels: [...selection.effortLevels] }),
    ...(selection.price && { price: { ...selection.price } }),
    ...(selection.virtual && { virtual: true }),
    ...(compaction && { compaction: { ...compaction, window: selection.contextWindow } }),
  };
}
