// Responses 的 WebSocket 通道:续接(同一条连接上只发新增的输入项)、换连接重发、回落到 SSE。
// 对适配器只是一串事件,与 HTTP 流相同;一条连接怎么收发在 responses-socket.ts。
import type { CompleteOptions } from "../provider.js";
import { rewrittenRequest } from "./http.js";
import { ResponsesSocket, SocketTransportError } from "./responses-socket.js";
import type { EventStream } from "./stream.js";

/** 连接内续接的依据:上一次发出的完整请求、它的响应 id、该回答再投影成的输入项。 */
type Continuation = { rest: string; input: unknown[]; responseId: string; items: unknown[] };

/** 请求体除输入与续接字段之外的部分;两次请求在这部分相同才可以续接。 */
function requestRest(request: Record<string, unknown>): string {
  const { input: _input, previous_response_id: _previous, ...rest } = request;
  return JSON.stringify(rest);
}

/** 新输入以"上次输入加上次回答"为前缀时,返回新增的那一段;否则 undefined。 */
function continuationDelta(
  request: Record<string, unknown>,
  previous: Continuation,
): unknown[] | undefined {
  if (requestRest(request) !== previous.rest || !Array.isArray(request.input)) return undefined;
  const baseline = [...previous.input, ...previous.items];
  if (request.input.length < baseline.length) return undefined;
  for (let index = 0; index < baseline.length; index++)
    if (JSON.stringify(request.input[index]) !== JSON.stringify(baseline[index])) return undefined;
  return request.input.slice(baseline.length);
}

type ChannelRequest = {
  headers: Record<string, string>;
  body: string;
  stallTimeoutMs: number | undefined;
  /** 会话的下一步才续接;摘要与带原生窗口的请求不参与。 */
  chained: boolean;
};

export class ResponsesChannel {
  private readonly socket: ResponsesSocket;
  /** 回落之后,这个适配器实例不再尝试 WebSocket。 */
  private sseOnly = false;
  private continuation: Continuation | undefined;

  constructor(
    private readonly url: string,
    private readonly mode: "websocket" | "websocket-cached" | "auto",
    connectTimeoutMs: number,
  ) {
    this.socket = new ResponsesSocket(url.replace(/^http/, "ws"), connectTimeoutMs);
  }

  /** 一次尝试。overHttp 在回落之后发同一个请求;untouched 说明这次还没有收到任何输出项。 */
  open(
    request: ChannelRequest,
    options: CompleteOptions,
    overHttp: () => EventStream,
    untouched: () => boolean,
  ) {
    const self = this;
    const chained = request.chained && this.mode !== "websocket";
    let current: EventStream | undefined;
    let sent: Record<string, unknown> | undefined;
    async function* events(): AsyncGenerator<unknown> {
      let allowDelta = true;
      let reconnected = false;
      for (;;) {
        if (self.sseOnly) {
          current = overHttp();
          yield* current.events;
          return;
        }
        const attempt = self.send(request, options, chained && allowDelta, (full) => {
          sent = full;
        });
        current = attempt;
        let again = false;
        try {
          for await (const event of attempt.events) {
            const { type, error } = event as { type?: string; error?: { code?: unknown } };
            const failed = type === "error" && untouched() ? error?.code : undefined;
            // 连接内缓存没有上一次响应:改发完整输入。连接到了时限:换一条重发。各只一次。
            if (failed === "previous_response_not_found" && attempt.continued()) {
              allowDelta = false;
              again = true;
              break;
            }
            if (failed === "websocket_connection_limit_reached" && !reconnected) {
              reconnected = true;
              again = true;
              break;
            }
            yield event;
          }
        } catch (err) {
          // auto 只在服务端开始应答之前回落;开始之后的失败不能悄悄换传输重来。
          if (
            self.mode !== "auto" ||
            !(err instanceof SocketTransportError) ||
            !err.beforeEvents ||
            options.signal?.aborted
          )
            throw err;
          self.sseOnly = true;
          again = true;
        }
        if (!again) return;
        self.continuation = undefined;
        self.socket.drop();
        await attempt.saved();
      }
    }
    return {
      events: events(),
      saved: () => current?.saved() ?? Promise.resolve(),
      /** 交付之后记下续接依据;items 是这次回答转成的输入项,没有可续接的回答时不传。 */
      remember: (responseId: unknown, items?: () => unknown[]) => {
        self.continuation =
          chained &&
          !self.sseOnly &&
          sent &&
          Array.isArray(sent.input) &&
          typeof responseId === "string" &&
          items
            ? { rest: requestRest(sent), input: sent.input, responseId, items: items() }
            : undefined;
      },
    };
  }

  /** 在连接上发一次 response.create;能续接就只发新增的输入项。 */
  private send(
    { headers, body, stallTimeoutMs }: ChannelRequest,
    { signal, rewrite, onRequest, onRaw, record }: CompleteOptions,
    mayContinue: boolean,
    onFull: (full: Record<string, unknown>) => void,
  ) {
    const self = this;
    let inner: EventStream | undefined;
    let continued = false;
    async function* events(): AsyncGenerator<unknown> {
      const sent = await rewrittenRequest(self.url, headers, body, rewrite, signal);
      // stream 在 WebSocket 上是隐含的,background 不受支持;两者都不发。
      const {
        stream: _stream,
        background: _background,
        ...full
      } = JSON.parse(sent.body) as Record<string, unknown>;
      onFull(full);
      // 续接依据只用一次:这次成功后重新记下,失败则下一次发完整输入。
      const previous = self.continuation;
      self.continuation = undefined;
      // 续接只在同一条连接上有效:连接换过,服务端的缓存就没有了。
      const delta =
        mayContinue && previous && self.socket.reusable
          ? continuationDelta(full, previous)
          : undefined;
      continued = delta !== undefined;
      const payload = JSON.stringify({
        type: "response.create",
        ...full,
        ...(delta && previous && { previous_response_id: previous.responseId, input: delta }),
      });
      onRequest?.(payload);
      inner = self.socket.request(sent.headers, payload, {
        signal,
        stallTimeoutMs,
        onRaw,
        record,
      });
      yield* inner.events;
    }
    return {
      events: events(),
      saved: () => inner?.saved() ?? Promise.resolve(),
      continued: () => continued,
    };
  }
}
