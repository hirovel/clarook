// Responses 的 WebSocket 连接:一条可复用的连接,一次一个请求。收到的帧原样作为事件交出,
// 解析与累积仍归适配器,所以两种传输只在"字节怎么来"上不同。
import { errorMessage, ProviderError } from "./errors.js";
import type { HttpRecorder } from "./http.js";

/** 服务端单条连接最长 60 分钟;提前换新,不等它来断。 */
const MAX_AGE_MS = 55 * 60_000;
/** 空闲这么久就关掉,不让一条不用的连接一直挂着。 */
const IDLE_CLOSE_MS = 5 * 60_000;
const TERMINAL = new Set(["response.completed", "response.failed", "response.incomplete", "error"]);

/** 传输层失败。beforeEvents 说明服务端是否已经开始应答:没开始才可以换一种传输重来。 */
export class SocketTransportError extends ProviderError {
  constructor(
    message: string,
    readonly beforeEvents: boolean,
  ) {
    super(message, { retryable: beforeEvents });
    this.name = "SocketTransportError";
  }
}

type SocketLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
};
type SocketConstructor = new (
  url: string,
  options: { headers: Record<string, string> },
) => SocketLike;
type Held = { socket: SocketLike; createdAt: number; idle?: ReturnType<typeof setTimeout> };

const OPEN = 1;
const eventText = (event: unknown, fallback: string): string => {
  const value = event as { message?: unknown; reason?: unknown; code?: unknown; error?: unknown };
  if (typeof value?.message === "string" && value.message) return value.message;
  if (value?.error) return errorMessage(value.error);
  if (typeof value?.reason === "string" && value.reason) return value.reason;
  return typeof value?.code === "number" ? `${fallback} (code ${value.code})` : fallback;
};

export class ResponsesSocket {
  private held: Held | undefined;
  private busy = false;

  constructor(
    private readonly url: string,
    private readonly connectTimeoutMs: number,
  ) {}

  /** 关闭并丢弃当前连接;连接内的服务端缓存随之消失。 */
  drop(): void {
    const held = this.held;
    this.held = undefined;
    if (!held) return;
    if (held.idle) clearTimeout(held.idle);
    try {
      held.socket.close(1000, "done");
    } catch {
      // 已经关掉的连接不需要再处理。
    }
  }

  /** 当前连接还能不能接着用;续接只在同一条连接上有意义。 */
  get reusable(): boolean {
    const held = this.held;
    return !!held && held.socket.readyState === OPEN && Date.now() - held.createdAt < MAX_AGE_MS;
  }

  private connect(headers: Record<string, string>, signal?: AbortSignal): Promise<SocketLike> {
    const Socket = (globalThis as { WebSocket?: unknown }).WebSocket as
      | SocketConstructor
      | undefined;
    if (!Socket)
      throw new SocketTransportError("WebSocket transport is not available in this runtime", true);
    return new Promise<SocketLike>((resolve, reject) => {
      let socket: SocketLike;
      try {
        socket = new Socket(this.url, { headers });
      } catch (error) {
        reject(
          new SocketTransportError(`WebSocket connection failed: ${errorMessage(error)}`, true),
        );
        return;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: string) => {
        if (timer) clearTimeout(timer);
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        socket.removeEventListener("close", onClose);
        signal?.removeEventListener("abort", onAbort);
        if (error === undefined) {
          resolve(socket);
          return;
        }
        try {
          socket.close();
        } catch {
          // 没连上的连接关不关都一样。
        }
        reject(new SocketTransportError(error, true));
      };
      const onOpen = () => finish();
      const onError = (event: unknown) =>
        finish(`WebSocket connection failed: ${eventText(event, "handshake rejected")}`);
      const onClose = (event: unknown) =>
        finish(`WebSocket connection closed: ${eventText(event, "before it opened")}`);
      const onAbort = () => finish("Request was aborted");
      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
      socket.addEventListener("close", onClose);
      signal?.addEventListener("abort", onAbort);
      if (this.connectTimeoutMs > 0)
        timer = setTimeout(
          () => finish(`WebSocket connect timeout after ${this.connectTimeoutMs}ms`),
          this.connectTimeoutMs,
        );
      if (signal?.aborted) onAbort();
    });
  }

  /**
   * 发一个 response.create 并交出它的事件,到终止事件为止。
   * 正常结束后连接留着复用;中途失败、取消或调用者提前停下则关掉连接。
   */
  request(
    headers: Record<string, string>,
    payload: string,
    options: {
      signal?: AbortSignal | undefined;
      stallTimeoutMs?: number | undefined;
      onRaw?: ((line: string) => void) | undefined;
      record?: HttpRecorder | undefined;
    } = {},
  ): { events: AsyncGenerator<unknown>; saved(): Promise<void>; reused: boolean } {
    let saved: Promise<void> = Promise.resolve();
    const reused = this.reusable && !this.busy;
    const self = this;
    async function* events(): AsyncGenerator<unknown> {
      // 同一条连接上的请求先进先出;已经有一个在跑时,这一个用自己的临时连接。
      const shared = !self.busy;
      let held: Held;
      if (shared) {
        self.busy = true;
        if (!self.reusable) self.drop();
        if (self.held?.idle) clearTimeout(self.held.idle);
      }
      const capture = await options.record?.(payload);
      let ended = false;
      const end = (state: "complete" | "interrupted", error?: string) => {
        if (ended || !capture) return;
        ended = true;
        saved = capture.end(state, error);
        // 调用者在解析结束后等待 saved;这里不让未处理的拒绝冒出去。
        void saved.catch(() => {});
      };
      let keep = false;
      let started = false;
      let socket: SocketLike | undefined;
      const queue: ({ data: string } | { failure: string })[] = [];
      let wake: (() => void) | undefined;
      const push = (item: (typeof queue)[number]) => {
        queue.push(item);
        wake?.();
      };
      const onMessage = (event: unknown) => {
        const data = (event as { data?: unknown }).data;
        if (typeof data === "string") push({ data });
      };
      const onClose = (event: unknown) =>
        push({ failure: `WebSocket closed: ${eventText(event, "connection lost")}` });
      const onError = (event: unknown) =>
        push({ failure: `WebSocket error: ${eventText(event, "connection lost")}` });
      const onAbort = () => push({ failure: "Request was aborted" });
      try {
        if (shared && self.held) held = self.held;
        else {
          held = { socket: await self.connect(headers, options.signal), createdAt: Date.now() };
          if (shared) self.held = held;
        }
        socket = held.socket;
        capture?.response(101, "application/x-ndjson");
        socket.addEventListener("message", onMessage);
        socket.addEventListener("close", onClose);
        socket.addEventListener("error", onError);
        options.signal?.addEventListener("abort", onAbort);
        if (options.signal?.aborted) onAbort();
        socket.send(payload);
        const stallMs = options.stallTimeoutMs ?? 90_000;
        for (;;) {
          if (!queue.length) {
            let stall: ReturnType<typeof setTimeout> | undefined;
            await new Promise<void>((resolve) => {
              wake = resolve;
              if (stallMs > 0)
                stall = setTimeout(
                  () => push({ failure: `WebSocket stalled: no event for ${stallMs}ms` }),
                  stallMs,
                );
            });
            wake = undefined;
            if (stall) clearTimeout(stall);
          }
          const item = queue.shift();
          if (!item) continue;
          if ("failure" in item) throw new SocketTransportError(item.failure, !started);
          await capture?.chunk(new TextEncoder().encode(`${item.data}\n`));
          options.onRaw?.(item.data);
          let event: { type?: unknown };
          try {
            event = JSON.parse(item.data);
          } catch {
            throw new ProviderError("Invalid WebSocket frame: expected JSON.", {
              body: item.data,
              retryable: false,
            });
          }
          started = true;
          const terminal = typeof event.type === "string" && TERMINAL.has(event.type);
          // 先记下可以保留,再交出终止事件:调用者读到它就会停,不会再回到这里。
          // 录制也在这里收尾:终止帧到了,这次应答就收全了,即使调用者读到错误后换连接重发。
          if (terminal) {
            keep = shared && event.type !== "error";
            end("complete");
          }
          yield event;
          if (terminal) return;
        }
      } catch (error) {
        end("interrupted", errorMessage(error));
        throw error;
      } finally {
        end(keep ? "complete" : "interrupted");
        if (socket) {
          socket.removeEventListener("message", onMessage);
          socket.removeEventListener("close", onClose);
          socket.removeEventListener("error", onError);
        }
        options.signal?.removeEventListener("abort", onAbort);
        if (shared) {
          self.busy = false;
          if (keep && self.held) {
            const kept = self.held;
            kept.idle = setTimeout(() => {
              if (self.held === kept && !self.busy) self.drop();
            }, IDLE_CLOSE_MS);
            kept.idle.unref?.();
          } else self.drop();
        } else {
          try {
            socket?.close(1000, "done");
          } catch {
            // 临时连接,关不掉也不再使用。
          }
        }
      }
    }
    return { events: events(), saved: () => saved, reused };
  }
}
