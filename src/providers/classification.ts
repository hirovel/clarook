// 三种分类端点共用的输入核对:状态与命名问题的形状、打分题的档位。各端点的数量上限与线路写法留在自己那里。
import { jsonObject } from "./model-operation-http.js";

export function classificationInput(context: unknown): {
  state: Record<string, unknown>;
  questions: Record<string, unknown>;
  images: unknown;
} {
  const value = jsonObject(context);
  const state = jsonObject(value?.state);
  const questions = jsonObject(value?.questions);
  if (!state || !questions)
    throw new Error("Classification requires JSON state and named questions.");
  return { state, questions, images: value?.images };
}

export function rejectImages(images: unknown): void {
  if (Array.isArray(images) && images.length > 0)
    throw new Error("This classifier does not accept images.");
}

/** 一道题;没有名字或说明的拒绝。 */
export function classificationQuestion(
  name: string,
  raw: unknown,
): { type: unknown; instructions: string; criteria: unknown } {
  const question = jsonObject(raw);
  const instructions = question?.instructions;
  if (!name || typeof instructions !== "string" || !instructions.trim())
    throw new Error("Each classification question requires a name and instructions.");
  return { type: question?.type, instructions, criteria: question?.criteria };
}

/** 是非题、选择题都不是时走到这里:只认打分题,2 到 10 个非空档位。 */
export function scoreLevels(type: unknown, criteria: unknown): string[] {
  if (
    type === "score" &&
    Array.isArray(criteria) &&
    criteria.length >= 2 &&
    criteria.length <= 10 &&
    criteria.every((label) => typeof label === "string" && label.trim())
  )
    return criteria;
  throw new Error("Expected a bool, choice, or score question. A score needs 2–10 levels.");
}
