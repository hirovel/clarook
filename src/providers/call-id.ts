// 换模型之后,历史里是别家给的工具调用 id,目标协议不一定收。只在线路上改写,事件日志里的原 id 不动。
import { createHash } from "node:crypto";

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
 * 线路上用的调用 id。产生它的模型收回原样的 id:有的 Gemini 网关把思考签名放在 id 里,改了就验不过。
 * 别的模型的 id 合规就不动,不合规换成它的散列:同一 id 每次结果相同,调用与结果各算各的也对得上。
 */
export function wireCallId(id: string, fits: RegExp, own: boolean): string {
  if (own || fits.test(id)) return id;
  return `call_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
}
