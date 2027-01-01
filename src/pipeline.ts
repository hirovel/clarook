// 管线图的阶段表:一次输入实际经过的八站,按执行顺序排列。只是数据,界面与 /inspect 读同一张表。
// 每站列出三类东西:有具名可选值的设置(choices)、可换件的槽(slots)、只读参数(params),
// 以及全部执行、按装载顺序组合的扩展钩子(hooks)。站内不保存任何运行状态。

import type { PartSlot } from "./settings.js";

export type PipelineStageId =
  | "input"
  | "instructions"
  | "context"
  | "compaction"
  | "request"
  | "model"
  | "tools"
  | "loop";

/** chain:逐个改写,后者看到前者结果;gate:可拦下或替换这次操作;observe:只观察。 */
export type HookComposition = "chain" | "gate" | "observe";

export type PipelineStage = {
  id: PipelineStageId;
  /** 界面标题(英文)。 */
  title: string;
  /** 一句英文说明。 */
  description: string;
  /** 每会话只准备一次(其余各站每次请求或每个 turn 都经过)。 */
  once?: true;
  /** 有具名可选值的设置键;第一个是这一站的主件。与 slots 同名的键合成一组显示。 */
  choices: readonly string[];
  /** 可由 parts 选件的槽。 */
  slots: readonly PartSlot[];
  /** 参数类设置,只显示;编辑交给 /settings。 */
  params: readonly string[];
  /** 扩展钩子;slot 是与之对应、同样只列来源的扩展槽。 */
  hooks: readonly { name: string; composition: HookComposition; slot?: string }[];
};

export const PIPELINE_STAGES: readonly PipelineStage[] = [
  {
    id: "input",
    title: "Input",
    description: "Your message, attachments and queued messages before they join the session.",
    choices: [],
    slots: [],
    params: ["inputErrorPolicy", "steeringMode", "followUpMode"],
    hooks: [
      { name: "onInput", composition: "chain" },
      { name: "onUserShell", composition: "gate" },
    ],
  },
  {
    id: "instructions",
    title: "Instructions",
    description: "System prompt, project instructions and skills, prepared once per session.",
    once: true,
    choices: ["prompt.instructionsAs", "prompt.skills.mode", "prompt.skills.load"],
    slots: [],
    params: ["prompt.sections", "prompt.memory", "prompt.skills.sources"],
    hooks: [{ name: "onResourcesDiscover", composition: "chain" }],
  },
  {
    id: "context",
    title: "Context",
    description: "The session events projected into the messages of the next request.",
    choices: [],
    slots: ["assemble"],
    params: ["facts.date", "planReminder"],
    hooks: [{ name: "onContext", composition: "chain" }],
  },
  {
    id: "compaction",
    title: "Compaction",
    description: "When history is shortened and what is preserved.",
    choices: ["compaction", "compactionTrigger", "compactionTiming"],
    slots: [],
    params: [
      "compactionReserve",
      "compactionRatio",
      "preservation",
      "compactionPrompt",
      "compactionAcceptance",
      "compactionMaxTokens",
    ],
    hooks: [{ name: "onBeforeOperation", composition: "gate" }],
  },
  {
    id: "request",
    title: "Request",
    description: "Tool definitions, descriptions and cache options added to the request.",
    choices: ["toolPrompts", "cacheRetention", "cacheWarming"],
    slots: [],
    params: ["tools.disable", "plan", "searchTools"],
    hooks: [{ name: "onProviderRequest", composition: "chain", slot: "providerRequest" }],
  },
  {
    id: "model",
    title: "Model",
    description: "The provider call that returns text and tool calls.",
    choices: ["model"],
    slots: [],
    params: ["effort", "autoRetry"],
    hooks: [
      { name: "onProviderResponse", composition: "observe", slot: "providerResponse" },
      { name: "onStream", composition: "observe", slot: "stream" },
    ],
  },
  {
    id: "tools",
    title: "Tools",
    description: "Each tool call is checked, run and its result returned to the model.",
    choices: ["execution"],
    slots: ["execution", "approve", "beforeToolCall", "afterToolCall"],
    params: ["afterEdit", "shellOutput", "fileHistory", "facts.repeats", "facts.slow"],
    hooks: [],
  },
  {
    id: "loop",
    title: "Loop",
    description:
      "After each step: deliver queued messages, then continue or end the turn when the model stops calling tools.",
    choices: ["steering", "review"],
    slots: ["steering", "termination"],
    params: ["maxSteps", "maxCost", "subagents.completion"],
    hooks: [],
  },
];
