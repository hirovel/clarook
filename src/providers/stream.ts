import type { Usage } from "../events.js";
import type { AssistantTurn, CompleteOptions } from "../provider.js";
import { postEvents } from "./http.js";
import { mergeRetry, type RetryOptions, withRetry } from "./retry.js";
import { streamError } from "./sse.js";

type Emit = CompleteOptions["onStream"];

/** 一次应答的事件,不论走 HTTP 还是 WebSocket。saved 等录制落盘。 */
export type EventStream = { events: AsyncGenerator<unknown>; saved(): Promise<void> };

/** 一次尝试里随协议变的部分:怎么解释事件,怎么把累积的内容变成回答。 */
export type StreamAttempt = {
  stream: EventStream;
  feed(event: unknown): void;
  /** aborted 为假时,流内报错与没有读完的回答从这里抛出。 */
  finish(aborted: boolean): AssistantTurn;
  /** 失败时已经收到的用量。 */
  usage(): Usage | undefined;
  calls(): Iterable<{ index: number; id: string; name: string; input: string }>;
  /** 回答即将交付;Responses 据此记下续接的依据。 */
  delivered?(turn: AssistantTurn): void;
};

/** 读完一次应答并收尾。打断:已流出的部分作为 aborted turn 返回,由循环记入日志,不丢真相。 */
async function settle(
  attempt: StreamAttempt,
  signal: AbortSignal | undefined,
  headers: Record<string, string>,
  emit: Emit,
): Promise<AssistantTurn> {
  let turn: AssistantTurn;
  try {
    for await (const event of attempt.stream.events) attempt.feed(event);
    turn = attempt.finish(Boolean(signal?.aborted));
  } catch (err) {
    if (signal?.aborted) turn = attempt.finish(true);
    else throw streamError(err, attempt.usage(), headers);
  } finally {
    await attempt.stream.saved();
  }
  if (turn.stopReason !== "aborted")
    for (const call of attempt.calls()) emit?.({ type: "tool/end", ...call });
  // 录制和最后一次展示回调都可能取消;交付前再判定,正常完成不重复解析。
  if (signal?.aborted && turn.stopReason !== "aborted") turn = attempt.finish(true);
  attempt.delivered?.(turn);
  return turn;
}

/**
 * 三种协议共用的一次流式回答:发请求、重试、尝试的起止事件、打断与收尾。
 * begin 每次尝试调用一次;post 发出这次请求,complete 说明已读到的事件够不够一次完整回答。
 */
export function streamTurn(
  request: {
    url: string;
    headers: Record<string, string>;
    body: string;
    retry: RetryOptions | undefined;
    stallTimeoutMs: number | undefined;
  },
  options: CompleteOptions,
  begin: (
    post: (complete: () => boolean) => ReturnType<typeof postEvents>,
    emit: Emit,
  ) => StreamAttempt,
): Promise<AssistantTurn> {
  const { url, retry, ...sent } = request;
  const { onStream, signal, record, onRequest, onRaw, rewrite, onResponse } = options;
  const post = (complete: () => boolean) =>
    postEvents(url, { ...sent, signal, record, onRequest, onRaw, rewrite, onResponse, complete });
  // 取消后仍可能读到同一字节块中已解码的 SSE 帧;生成预览不能在清理后重新出现。
  const emit: Emit = onStream
    ? (update) => {
        if (!signal?.aborted) onStream(update);
      }
    : undefined;
  return withRetry(
    async () => {
      onStream?.({ type: "attempt/start" });
      let turn: AssistantTurn;
      try {
        turn = await settle(begin(post, emit), signal, request.headers, emit);
      } catch (error) {
        onStream?.({ type: "attempt/end", state: "error" });
        throw error;
      }
      // 收尾包含录制;展示回调的异常不吞掉,也不再发一次成功终态。
      onStream?.({
        type: "attempt/end",
        state: turn.stopReason === "aborted" ? "aborted" : "complete",
      });
      return turn;
    },
    mergeRetry(retry, options),
  );
}
