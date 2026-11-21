// 决策模型的原生端点:一次请求回答全部问题。llama.cpp 在 /v1/systemone 提供它。
// 线路上 bool 题叫 noul,答案里的概率字段也叫 noul;对外仍是 bool。
import type { Usage } from "../events.js";
import type { ModelOperationRun } from "../model.js";
import { modelOperationRequest, jsonObject as object } from "./model-operation-http.js";

const number = (value: unknown, what: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw new Error(`The endpoint returned no ${what}.`);
  return value;
};

function answers(raw: unknown, questions: Record<string, unknown>): Record<string, object> {
  const given = object(raw);
  if (!given) throw new Error("The endpoint returned no answers.");
  return Object.fromEntries(
    Object.entries(questions).map(([name, question]) => {
      const answer = object(given[name]);
      const type = object(question)?.type;
      if (!answer) throw new Error(`The endpoint returned no answer for ${JSON.stringify(name)}.`);
      if (type === "choice") {
        if (typeof answer.choice !== "string" || !object(answer.probabilities))
          throw new Error(`The endpoint returned no choice for ${JSON.stringify(name)}.`);
        return [
          name,
          {
            type: "choice",
            choice: answer.choice,
            probabilities: answer.probabilities,
            confidence: number(answer.confidence, `confidence for ${name}`),
          },
        ];
      }
      if (type === "score")
        return [
          name,
          {
            type: "score",
            score: number(answer.score, `score for ${name}`),
            confidence: number(answer.confidence, `confidence for ${name}`),
          },
        ];
      return [name, { type: "bool", probability: number(answer.noul, `probability for ${name}`) }];
    }),
  );
}

export function systemOneClassifier(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  extraHeaders?: Record<string, string>;
}): (context: unknown) => ModelOperationRun {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/systemone`;
  return (context) => {
    const value = object(context);
    const state = object(value?.state);
    const questions = object(value?.questions);
    if (!state || !questions || !Object.keys(questions).length)
      throw new Error("Classification requires JSON state and named questions.");
    if (Array.isArray(value?.images) && value.images.length > 0)
      throw new Error("This classifier does not accept images.");
    for (const [name, question] of Object.entries(questions)) {
      const type = object(question)?.type;
      if (type !== "bool" && type !== "choice" && type !== "score")
        throw new Error(`Question ${JSON.stringify(name)} needs type bool, choice or score.`);
    }
    const input = {
      model: options.model,
      state,
      questions: Object.fromEntries(
        Object.entries(questions).map(([name, question]) => [
          name,
          object(question)?.type === "bool" ? { ...object(question), type: "noul" } : question,
        ]),
      ),
    };
    return (signal) =>
      modelOperationRequest({
        url,
        label: "The decision endpoint",
        apiKey: options.apiKey,
        extraHeaders: options.extraHeaders,
        errorDetail: true,
        input,
        signal,
        usage: (value): Usage | undefined => {
          const usage = object(value);
          return typeof usage?.input_tokens === "number" && typeof usage.output_tokens === "number"
            ? { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens }
            : undefined;
        },
        result: (body) => ({ answers: answers(body?.answers, questions) }),
      });
  };
}
