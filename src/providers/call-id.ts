// 换模型之后,历史里是别家给的工具调用 id,目标协议不一定收。只在线路上改写,事件日志里的原 id 不动。
import { createHash } from "node:crypto";
import type { Message } from "../messages.js";

/**
 * 各协议收的 id。
 * Anthropic:字符集不合报 400,错误里写着 ^[a-zA-Z0-9_-]+$;64 是 pi 与 opencode 给它用的长度上限。
 * Responses:call_id 超过 64 字符报 400(opencode #76710 的实测)。
 * Chat Completions:tool_calls[].id 超过 40 字符报 400(OpenAI 没有写进文档,报错里有;pi 与 opencode 用同一数字)。
 */
export const ANTHROPIC_CALL_ID = /^[a-zA-Z0-9_-]{1,64}$/;
export const RESPONSES_CALL_ID = /^.{1,64}$/s;
export const CHAT_CALL_ID = /^.{0,40}$/s;

/**
 * 线路上用的调用 id。产生它的模型(同一家供应商)收回原样的 id:有的 Gemini 网关把思考签名放在 id 里,改了就验不过。
 * 别的模型的 id 合规就不动,不合规换成它的散列:同一 id 每次结果相同,调用与结果各算各的也对得上。
 */
export function wireCallId(id: string, fits: RegExp, own: boolean): string {
  if (own || fits.test(id)) return id;
  return `call_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}

/**
 * 一次请求里第 repeat 次重复的 id(从 1 起)换成什么:只取决于原 id 与它前面已有几个,历史变长时前面的不变。
 * 有的端点每轮都从 call_0 编起,换到不许重复的协议时用。
 */
export function repeatedCallId(id: string, repeat: number): string {
  return `call_${createHash("sha256").update(`${repeat}:${id}`).digest("hex").slice(0, 32)}`;
}

/** 这条回答是不是现在这个模型给的。同名模型可能配在两家供应商下;有一边不知道供应商时只看模型名。 */
export function madeBy(
  message: Extract<Message, { role: "assistant" }>,
  model: string | undefined,
  provider: string | undefined,
): boolean {
  return (
    message.model !== undefined &&
    message.model === model &&
    (!message.provider || !provider || message.provider === provider)
  );
}
