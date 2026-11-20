// OpenAI Decisions GA; 脚本问题与答案沿用固定 pi 分类外观。
import type { Usage } from "../events.js";
import { type ImageInput, imageDataUrl } from "../images.js";

import type { ModelOperationRun } from "../model.js";
import { openAIModelOperation } from "./openai-model-operation.js";
export const DECISIONS_MODEL = "gpt-6-luna";

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringMap(value: unknown, min: number, max: number) {
  const fields = object(value);
  const entries = fields && Object.entries(fields);
  if (
    !entries ||
    entries.length < min ||
    entries.length > max ||
    entries.some(([key, text]) => !key || typeof text !== "string")
  )
    throw new Error(`Expected ${min}–${max} named criteria with string descriptions.`);
  return entries as [string, string][];
}

function prepareDecisions(context: unknown) {
  const value = object(context);
  const state = object(value?.state);
  const questions = object(value?.questions);
  if (!state || !questions)
    throw new Error("Classification requires JSON state and named questions.");
  const entries = Object.entries(questions);
  if (!entries.length || entries.length > 400)
    throw new Error("Classification requires between 1 and 400 questions.");
  const wireQuestions = entries.map(([name, raw]) => {
    const question = object(raw);
    if (!name || typeof question?.instructions !== "string" || !question.instructions.trim())
      throw new Error("Each classification question requires a name and instructions.");
    const { type, instructions, criteria } = question;
    if (type === "bool") {
      const meanings = criteria === undefined ? [] : stringMap(criteria, 1, 2);
      if (meanings.some(([key]) => key !== "true" && key !== "false"))
        throw new Error("Boolean criteria must use true and false keys.");
      const notes = meanings.map(
        ([key, label]) => `${key === "true" ? "True" : "False"} means: ${label}`,
      );
      return {
        name,
        type: "predicate" as const,
        instructions: [instructions, ...notes].join("\n"),
      };
    }
    if (type === "choice")
      return {
        name,
        type,
        instructions,
        choices: stringMap(criteria, 2, 255).map(([value, description]) => ({
          value,
          description,
        })),
      } as const;
    if (
      type === "score" &&
      Array.isArray(criteria) &&
      criteria.length >= 2 &&
      criteria.length <= 10 &&
      criteria.every((label) => typeof label === "string" && label.trim())
    )
      return {
        name,
        type,
        instructions,
        levels: (criteria as string[]).map((label) => ({ label })),
      } as const;
    throw new Error("Expected a bool, choice, or score question. A score needs 2–10 levels.");
  });
  const images = value?.images;
  if (images !== undefined && (!Array.isArray(images) || images.length > 128))
    throw new Error("Classification accepts up to 128 inline images.");
  const parts = (images ?? []).map((raw: unknown) => {
    const img = object(raw);
    if (
      !img ||
      typeof img.mimeType !== "string" ||
      !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(img.mimeType) ||
      typeof img.data !== "string" ||
      !img.data.length ||
      img.data.length % 4 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(img.data)
    )
      throw new Error("Classification images must be inline base64 image blocks.");
    return { type: "input_image", image_url: imageDataUrl(img as ImageInput) };
  });
  const text = JSON.stringify(state);
  return {
    model: DECISIONS_MODEL,
    input: parts.length
      ? [{ role: "user", content: [{ type: "input_text", text }, ...parts] }]
      : text,
    questions: wireQuestions,
  };
}

type Prepared = ReturnType<typeof prepareDecisions>;
function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function decisionsUsage(raw: unknown): Usage | undefined {
  const usage = object(raw);
  const input = object(usage?.input_tokens_details);
  const output = object(usage?.output_tokens_details);
  const inTokens = usage?.input_tokens;
  const outTokens = usage?.output_tokens;
  const read = input?.cached_tokens;
  const write = input?.cache_write_tokens;
  const reasoning = output?.reasoning_tokens;
  if (
    !count(inTokens) ||
    !count(outTokens) ||
    (read !== undefined && !count(read)) ||
    (write !== undefined && !count(write)) ||
    (reasoning !== undefined && (!count(reasoning) || reasoning > outTokens)) ||
    (read ?? 0) + (write ?? 0) > inTokens
  )
    return;
  return {
    inputTokens: inTokens,
    outputTokens: outTokens,
    ...(read !== undefined && { cacheReadTokens: read }),
    ...(write !== undefined && { cacheWriteTokens: write }),
    ...(reasoning !== undefined && { reasoningTokens: reasoning }),
  };
}

function numberIn(value: unknown, max = 1): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max)
    throw new Error("OpenAI Decisions returned a number outside the expected range.");
  return value;
}

function decisionsAnswers(
  body: Record<string, unknown> | undefined,
  questions: Prepared["questions"],
) {
  if (body?.model !== DECISIONS_MODEL || !Array.isArray(body.answers))
    throw new Error("OpenAI Decisions returned an unexpected model or answer list.");
  const byName = new Map<string, Record<string, unknown>>();
  for (const raw of body.answers) {
    const answer = object(raw);
    if (typeof answer?.name !== "string" || byName.has(answer.name))
      throw new Error("OpenAI Decisions returned missing or duplicate answer names.");
    byName.set(answer.name, answer);
  }
  if (byName.size !== questions.length)
    throw new Error("OpenAI Decisions returned a different number of answers.");
  return Object.fromEntries(
    questions.map((q) => {
      const a = byName.get(q.name);
      if (a?.type === "refusal")
        throw new Error(`OpenAI Decisions refused question ${JSON.stringify(q.name)}.`);
      if (!a || a.type !== q.type)
        throw new Error("OpenAI Decisions returned a missing or mismatched answer.");
      if (q.type === "predicate")
        return [q.name, { type: "bool", probability: numberIn(a.probability) }];
      const confidence = numberIn(a.confidence);
      if (q.type === "score")
        return [
          q.name,
          { type: "score", score: numberIn(a.score, q.levels.length - 1), confidence },
        ];
      const choices = new Set(q.choices.map((choice) => choice.value));
      if (typeof a.choice !== "string" || !choices.has(a.choice) || !Array.isArray(a.probabilities))
        throw new Error("OpenAI Decisions returned a choice outside the requested criteria.");
      const probabilities = new Map<string, number>();
      for (const raw of a.probabilities) {
        const entry = object(raw);
        if (
          typeof entry?.value !== "string" ||
          !choices.has(entry.value) ||
          probabilities.has(entry.value)
        )
          throw new Error("OpenAI Decisions returned invalid choice probabilities.");
        probabilities.set(entry.value, numberIn(entry.probability));
      }
      if (probabilities.size !== choices.size)
        throw new Error("OpenAI Decisions omitted choice probabilities.");
      return [
        q.name,
        {
          type: "choice",
          choice: a.choice,
          probabilities: Object.fromEntries(probabilities),
          confidence,
        },
      ];
    }),
  );
}

/** 保留原脚本分类形状；准备阶段校验参数，不接触网络。 */
export function openAIDecisions(apiKey: string): (context: unknown) => ModelOperationRun {
  return (context) => {
    const input = prepareDecisions(context);
    return (signal) =>
      openAIModelOperation({
        key: apiKey,
        endpoint: "decisions",
        input,
        signal,
        usage: decisionsUsage,
        result: (body) => ({ answers: decisionsAnswers(body, input.questions) }),
      });
  };
}
