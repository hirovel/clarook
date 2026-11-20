import { type AgentEvent, now } from "./events.js";
import { compactionState, prepareToolReplay } from "./messages.js";
import { assertNativeSource } from "./model.js";
import type { EffortLevel, PreparedInput, Provider, ToolDef } from "./provider.js";
import { modelToolDefinitions } from "./tool-definitions.js";
import { declaredTools } from "./tool-discovery.js";
import type { Tool } from "./tools.js";

export type HistoryPreview = { input: PreparedInput; tools: ToolDef[] };

// 导航指向原坐标。预览与实际提交使用同一条选择事实，预览只在临时数组中投影。
export function selectedHistory(events: readonly AgentEvent[], target: number): AgentEvent[] {
  return [...events, { type: "context/select", at: now(), target }];
}

export function previewHistory(
  events: readonly AgentEvent[],
  tools: readonly Tool[],
): HistoryPreview {
  const { messages, native } = prepareToolReplay(events);
  return {
    input: { messages, ...(native && { native }) },
    tools: modelToolDefinitions(declaredTools(tools, events)),
  };
}

export function validateHistoryInput(
  events: readonly AgentEvent[],
  provider: Provider,
  tools: readonly Tool[],
  effort?: EffortLevel,
): void {
  // 没有线路预览的适配器只需核对密文归属，免去重建正文、图片和工具声明。
  if (!provider.wire) {
    const { native } = compactionState(events);
    if (native) assertNativeSource(provider, { messages: [], native });
    return;
  }
  const { input, tools: definitions } = previewHistory(events, tools);
  assertNativeSource(provider, input);
  provider.wire(input, definitions, effort === undefined ? undefined : { effort });
}
