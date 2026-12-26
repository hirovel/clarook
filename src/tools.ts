import { Kind, type Static, type TSchema } from "@sinclair/typebox";
import { ValueErrorType } from "@sinclair/typebox/errors";
import { Value } from "@sinclair/typebox/value";
import type { ToolOutput } from "./exchange.js";
import { jsonSnapshot } from "./json-snapshot.js";
import type { ResolvedModel } from "./model.js";
import type { ToolExecutionResult } from "./tool-execution.js";
import { type ToolContent, type ToolResult, textResult } from "./tool-result.js";
import { cloneToolValue, convertToolValue } from "./tool-values.js";

/**
 * 可执行工具:ToolDef(wire 层纯描述)加 execute。
 * 契约:返回一个有序富结果;可明确返回isError,抛错也由执行器转为错误结果。
 * ctx.signal 必须被长任务工具响应,否则即时打断到不了子进程。
 */
export type ToolContext = {
  signal: AbortSignal;
  /** 产出本批工具调用的实际模型与强度,不读取宿主当前选择。 */
  model?: ResolvedModel;
  /** 本次调用在模型响应里的 id;工具据此把自己派生的东西(如子 agent 会话)关联回调用行。 */
  callId?: string;
  /** 原助手事件的精确坐标;同一会话可能复用callId。 */
  callEvent?: number;
  /** 宿主绑定的间接调用入口;离开本次execute后失效,可选signal只能收紧父取消。 */
  invokeTool?: (name: string, args: unknown, signal?: AbortSignal) => Promise<ToolExecutionResult>;
  /** 在截断、转义、格式转换之前写入实际输出;不改变工具的读取与执行范围。 */
  output?: ToolOutput;
  /**
   * 交出执行中的部分结果,后一条替换前一条;只在有人观察时提供,没有就不必准备。
   * 只送给本轮的生成流观察者:不进事件日志、不发给模型、不改变最终结果;返回或取消之后的调用被丢弃。
   */
  onUpdate?: (partial: { content: ToolContent[] }) => void;
};

/** 本地等待结束不等于外部执行失败。适配器仅在缺少结果证据时抛出。 */
export class ToolOutcomeUnknownError extends Error {
  readonly partial: ToolContent[] | undefined;
  constructor(reason: string, options?: ErrorOptions & { partial?: ToolContent[] }) {
    super(
      `Execution outcome unknown: ${reason}\nThe tool may have produced side effects or may still be running. No automatic retry was performed. Check the actual state before deciding whether to retry or continue, using the existing tool permissions.`,
      options,
    );
    this.partial = options?.partial;
  }
}

/**
 * 描述的分段:core 说做什么、参数含义与硬限制;guidance 说什么时候该换别的工具、失败原因、省 token 的用法;
 * rules 是 ALWAYS / NEVER 的工具选择禁令;suffix 任何档都附在末尾(如 task 的类型与范围列表)。
 * 一份来源,风格槽只决定拼到第几段;内核只发 description 字符串。
 */
export type DescriptionParts = { core: string; guidance?: string; rules?: string; suffix?: string };

/** 拼接层级:brief 只有 core;explain 加 guidance;rules 三段都要。 */
export type DescriptionLevel = "brief" | "explain" | "rules";
export const DESCRIPTION_LEVELS: DescriptionLevel[] = ["brief", "explain", "rules"];

export function composeDescription(parts: DescriptionParts, level: DescriptionLevel): string {
  const body = [
    parts.core,
    level !== "brief" ? parts.guidance : undefined,
    level === "rules" ? parts.rules : undefined,
  ]
    .filter((p): p is string => Boolean(p))
    .join(" ");
  return parts.suffix ? `${body}\n\n${parts.suffix}` : body;
}

/** 工具文件里用:给出分段,同时得到缺省档(explain)的 description。 */
export function described(parts: DescriptionParts): {
  describe: DescriptionParts;
  description: string;
} {
  return { describe: parts, description: composeDescription(parts, "explain") };
}

export type ToolExposure = "direct" | "deferred" | "codemode" | "hidden";
/**
 * MCP 工具注解里的四个提示。来自工具作者,未经核实:只给扩展参考,不进模型请求,内核不按它改变执行。
 * 缺了的按 MCP 的缺省理解:不是只读,可能破坏,不幂等,会接触外部。
 */
export type ToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};
export type ToolNamespace = { name: string; description?: string; instructions?: string };

export type Tool<S extends TSchema = TSchema> = {
  name: string;
  description: string;
  /** 缺省 direct;只影响模型声明,不扩大宿主已有工具许可。 */
  exposure?: ToolExposure;
  /** 检索元数据,不作为额外模型提示段。 */
  namespace?: ToolNamespace;
  annotations?: ToolAnnotations;
  /** 分段的描述;给了它,风格槽按层拼接,description 只是缺省档(explain)的拼接结果。 */
  describe?: DescriptionParts;
  /** TypeBox schema,本身就是 JSON Schema 对象,原样进 wire 请求。 */
  parameters: S;
  /**
   * 校验前把模型常见的形状偏差整理成 schema 的形状(收到冻结的 JSON 副本,返回新值,不改原值)。
   * 只整理有唯一解释的偏差;整理后照常校验与审批,助手事件里保留模型发来的原样参数。
   */
  prepareArguments?(raw: unknown): unknown;
  /** 程序返回值的描述,不增加执行期强制输出校验。 */
  outputSchema?: TSchema;
  /** 只允许模型直接调用,脚本目录和间接gateway均不可调用。 */
  modelOnly?: boolean;
  /** 协调器等待子调用时不占宿主工具执行锁。 */
  coordinator?: boolean;
  execute(args: Static<S>, ctx: ToolContext): Promise<ToolResult>;
  /**
   * 并行安全声明:parallel = 与同批其它并行安全的调用可同时跑(只读工具);
   * 缺省 sequential = 必须独占(写文件、跑命令)。只在执行槽选了并行策略时有意义。
   */
  concurrency?: "parallel" | "sequential";
};

/**
 * 定义处获得 Static<S> 的参数类型推导。execute 可以直接返回一段文字,在这里变成一个文字块:
 * Tool 的执行合同仍只有 ToolResult 一种,执行器不认字符串。
 */
export function defineTool<S extends TSchema>(
  tool: Omit<Tool<S>, "execute"> & {
    execute(args: Static<S>, ctx: ToolContext): Promise<ToolResult | string>;
  },
): Tool<S> {
  return {
    ...tool,
    async execute(args, ctx) {
      const result = await tool.execute(args, ctx);
      return typeof result === "string" ? textResult(result) : result;
    },
  };
}

export type ValidationResult = { ok: true; value: unknown } | { ok: false; error: string };

/** 准备值必须同时满足工具 schema 和实际记录的 JSON 表示,审批只观察该快照。 */
export function prepareArgs(
  schema: TSchema,
  raw: unknown,
  normalize?: (raw: unknown) => unknown,
): ValidationResult {
  const snapshot = jsonSnapshot(raw).value;
  const checked = validateArgs(schema, normalize ? normalize(snapshot) : snapshot);
  if (!checked.ok) return checked;
  const value = jsonSnapshot(checked.value).value;
  // Date 等非 JSON schema 即使 Convert 成功,也不能悄悄变成另一种输入交给执行器。
  if (Kind in schema && !Value.Check(schema, value))
    return { ok: false, error: "Tool arguments must satisfy the schema as JSON values." };
  return { ok: true, value };
}

/** 三家适配器解析工具参数串:空串当无参 {},残缺 JSON 包成 __unparsed,交给 validateArgs 回喂模型。 */
export function parseToolArgs(s: string): unknown {
  if (!s.trim()) return {};
  try {
    return JSON.parse(s);
  } catch {
    return { __unparsed: s };
  }
}

/**
 * 参数校验(循环在执行前统一调用):
 * Value.Convert 先做类型强转(模型爱把数字发成字符串),再 Check。
 * 错误文本仿 pi:逐路径列错误,末尾附收到的参数原文,让模型看见自己发了什么。
 */
export function validateArgs(schema: TSchema, raw: unknown): ValidationResult {
  if (typeof raw === "object" && raw !== null && "__unparsed" in raw) {
    return {
      ok: false,
      error: `Tool arguments are not valid JSON. Received text:\n${String((raw as { __unparsed: unknown }).__unparsed)}`,
    };
  }
  // 外来的 JSON Schema(MCP 服务器给的,没有 TypeBox 的 Kind 标记)不在这里校验:服务器自己校验,协议错误会回来。
  if (!(Kind in schema)) return { ok: true, value: raw };
  // 数组是调用结构,不能把误传的单对象包成数组;标量仍沿用已有转换。
  const rawErrors = [...Value.Errors(schema, raw)];
  const arrayMismatch = rawErrors.some((error) => error.type === ValueErrorType.Array);
  // Clone:raw 已作为事件入日志,Convert 不许碰历史。
  const converted = arrayMismatch ? raw : convertToolValue(schema, cloneToolValue(raw));
  if (Value.Check(schema, converted)) return { ok: true, value: converted };

  const lines = (arrayMismatch ? rawErrors : [...Value.Errors(schema, converted)]).map(
    (e) => `  - ${e.path || "/"}: ${e.message}`,
  );
  return {
    ok: false,
    error: `Tool argument validation failed:\n${lines.join("\n")}\nReceived arguments:\n${JSON.stringify(raw, null, 2)}`,
  };
}
