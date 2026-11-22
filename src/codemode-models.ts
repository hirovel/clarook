// 按固定 pi 1.5.0 的 models globals 接作用域模型运行层。
import type { CodemodeTool } from "./codemode-types.js";
import { type ModelOperation, now } from "./events.js";
import type { EventLog } from "./log.js";
import type { ModelOperationResult, ModelOperationRun } from "./model.js";

export type CodemodeOperationModel = {
  type: "classifier" | "image";
  provider: string;
  id: string;
  /** 实际后端的名字;不写则用该操作的缺省后端名。 */
  api?: string;
  prepare(input: unknown): ModelOperationRun;
};
/** 聊天模型只列给脚本看,不能从脚本里运行;条目不带地址、凭据和价格。 */
export type CodemodeChatModel = {
  type: "chat";
  provider: string;
  id: string;
  name: string;
  api: string;
  contextWindow?: number;
  /** 供应商有可用凭据或不需要凭据;getAvailableOfType 只列这些。 */
  available: boolean;
};
export type CodemodeModel = CodemodeOperationModel | CodemodeChatModel;
export type CodemodeModelCatalog = (provider?: string) => readonly CodemodeModel[];

const OPERATIONS = {
  classify: {
    type: "classifier",
    api: "openai-decisions",
    empty: { answers: {} },
    guidance:
      'Use await models.classify(model, {state, questions, images?}). Pass a JSON object for state and optional inline {type:"image",data,mimeType} blocks for images. Each named question requires instructions and a type: "bool" (optional true/false criteria), "choice" (criteria maps labels to descriptions), or "score" (criteria lists labels from lowest to highest). The result has answers, stopReason, and errorMessage on failure.',
  },
  generateImages: {
    type: "image",
    api: "openai-images",
    empty: { output: [] },
    guidance:
      'Only call await models.generateImages(model, {input}) when the user requests a new image or image edit. Input is an array of {type:"text",text} and optional {type:"image",data,mimeType} blocks (PNG, JPEG, or WebP). For a local reference file, use the image block returned by await tools.read({path}) when read is available. On stopReason === "stop", pass an image block from output to image(block) to show it. Otherwise check errorMessage. One PNG is generated per call.',
  },
} as const satisfies Record<
  ModelOperation,
  { type: CodemodeOperationModel["type"]; api: string; empty: object; guidance: string }
>;
const modelOperations = Object.keys(OPERATIONS) as ModelOperation[];

export function modelGuidance(models: readonly CodemodeModel[]): string[] {
  const active = modelOperations.filter((name) =>
    models.some((model) => model.type === OPERATIONS[name].type),
  );
  if (!active.length) return [];
  const types = active.map((name) => `"${OPERATIONS[name].type}"`).join(" or ");
  const chat = models.some((model) => model.type === "chat")
    ? ' Type "chat" lists chat models; scripts cannot run them.'
    : "";
  return [
    `Model operations: await models.getAvailableOfType(type, provider?) or models.getModelsOfType(type, provider?) to list ready models. Available types: ${types}.${chat} Await models.getModelOfType(type, provider, id) for an exact match.`,
    ...active.map((name) => OPERATIONS[name].guidance),
  ];
}

/** 每个脚本私有队列；移交槽位，等待期间取消不派发新请求。 */
function limiter() {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> => {
    if (active < 4) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      signal.throwIfAborted();
      return await run();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

type Origin = { callEvent: number; callId: string };

async function runModelOperation(
  log: EventLog,
  origin: Origin,
  operation: ModelOperation,
  selected: CodemodeOperationModel,
  run: ModelOperationRun,
  signal: AbortSignal,
) {
  const { provider, id: model } = selected;
  const at = now();
  const start = performance.now();
  const request = log.append({
    type: "model/operation",
    at,
    operation,
    provider,
    model,
    ...origin,
  });
  // 取消只结束本地等待。即使供应商迟到，有证据的费用仍落到原请求。
  let onAbort: () => void = () => {};
  const stopped = new Promise<ModelOperationResult>((resolve) => {
    onAbort = () =>
      resolve({
        status: "unknown",
        error: "Local waiting for the model operation was interrupted.",
      });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const response = run(signal).then((value) => {
    if (value.status !== "unknown" || value.usage || value.responseId)
      log.append({
        type: "request/usage",
        at: now(),
        request,
        provider,
        model,
        ...(value.usage && { usage: value.usage }),
      });
    return value;
  });
  const result = await Promise.race([response, stopped]).finally(() =>
    signal.removeEventListener("abort", onAbort),
  );
  log.append({
    type: "model/operation-end",
    at: now(),
    request,
    status: result.status,
    durationMs: Math.round(performance.now() - start),
    ...(result.status !== "success" && { error: result.error }),
    ...(result.responseId && { responseId: result.responseId }),
  });
  return {
    unknown: result.status === "unknown",
    value: {
      api: selected.api ?? OPERATIONS[operation].api,
      provider,
      model,
      timestamp: Date.parse(at),
      ...(result.status === "success" ? result.value : OPERATIONS[operation].empty),
      stopReason: result.status === "success" ? "stop" : signal.aborted ? "aborted" : "error",
      ...(result.status !== "success" && { errorMessage: result.error }),
      ...(result.usage && { usage: result.usage }),
    },
  };
}

/** 目录与执行共用同一解析；脚本输入里的地址、认证和配置不参与派发。 */
export function modelGlobals(options: {
  catalog: CodemodeModelCatalog;
  available: readonly CodemodeModel[];
  log: EventLog;
  origin(): Origin;
  track(run: Promise<unknown>): Promise<unknown>;
  unknown(): void;
}): CodemodeTool[] {
  const { catalog, log, origin, track, unknown } = options;
  const limit = limiter();
  const list = (type: unknown, provider: unknown, availableOnly = false) => {
    if (typeof type !== "string" || !["classifier", "chat", "image"].includes(type))
      throw new Error('Expected a model type: "classifier", "chat", or "image".');
    if (provider !== undefined && provider !== null && typeof provider !== "string")
      throw new Error("Provider name must be a string.");
    return catalog(typeof provider === "string" ? provider : undefined)
      .filter(
        (model) =>
          model.type === type && !(availableOnly && model.type === "chat" && !model.available),
      )
      .map((model) => {
        if (model.type !== "chat") return { provider: model.provider, id: model.id, type };
        const { available: _available, ...info } = model;
        return info;
      });
  };
  return [
    ...["getModelsOfType", "getAvailableOfType"].map(
      (name): CodemodeTool => ({
        name: `models.${name}`,
        spread: true,
        execute(args) {
          const [type, provider] = args as unknown[];
          return list(type, provider, name === "getAvailableOfType");
        },
      }),
    ),
    {
      name: "models.getModelOfType",
      spread: true,
      execute(args) {
        const [type, provider, id] = args as unknown[];
        if (typeof provider !== "string" || typeof id !== "string")
          throw new Error("Model lookup requires a provider name and model ID.");
        return list(type, provider).find((model) => model.id === id);
      },
    },
    ...modelOperations
      .filter((operation) =>
        options.available.some((model) => model.type === OPERATIONS[operation].type),
      )
      .map(
        (operation): CodemodeTool => ({
          name: `models.${operation}`,
          spread: true,
          execute(args, { signal }) {
            const [model, context] = args as [
              { provider?: unknown; id?: unknown } | undefined,
              unknown,
            ];
            const { provider, id } = model ?? {};
            if (typeof provider !== "string" || typeof id !== "string")
              throw new Error(
                "Model operation requires a provider and model ID from the directory.",
              );
            return track(
              limit(signal, async () => {
                const at = origin();
                const type = OPERATIONS[operation].type;
                const selected = catalog(provider).find(
                  (entry): entry is CodemodeOperationModel =>
                    entry.type === type && entry.id === id,
                );
                if (!selected)
                  throw new Error(`The requested ${type} model is not available in this session.`);
                const run = selected.prepare(context);
                signal.throwIfAborted();
                const result = await runModelOperation(log, at, operation, selected, run, signal);
                if (result.unknown) unknown();
                return result.value;
              }),
            );
          },
        }),
      ),
  ];
}
