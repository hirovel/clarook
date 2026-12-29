import { setTimeout as delay } from "node:timers/promises";
import type { CompleteOptions } from "../provider.js";
import { isContextOverflow, isRetryable, ProviderError } from "./errors.js";

export type RetryOptions = {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
  /** 触发后不再重试:用户已换模型,剩下的次数没有意义。不打断已发出的尝试。 */
  superseded?: AbortSignal;
  /** 测试注入;缺省真实等待。 */
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; error: Error }) => void;
};

/** 缺省预算照 pi:3 次,2 秒起 ×2 退避,单次等待最多 60 秒。 */
const DEFAULT_MAX_RETRIES = 3;

/**
 * 指数退避重试:默认 3 次,2 秒起 ×2 退避,加抖动,单次等待不超过上限;服务端 retry-after 优先。
 * 溢出不重试(交给压缩恢复),打断不重试,服务端要求的等待超过上限直接失败。
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
  const base = opts.baseDelayMs ?? 2000;
  const cap = opts.maxDelayMs ?? 60_000;
  const wake = [opts.signal, opts.superseded].filter((signal) => signal !== undefined);
  const sleep =
    opts.sleep ?? ((ms: number) => delay(ms, undefined, { signal: AbortSignal.any(wake) }));

  for (let attempt = 0; ; attempt++) {
    opts.signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (attempt >= maxRetries || isContextOverflow(err) || !isRetryable(err)) throw err;
      if (opts.superseded?.aborted) throw err;
      const serverWait = err instanceof ProviderError ? err.retryAfterMs : undefined;
      if (serverWait !== undefined && serverWait > cap) throw err;
      const backoff = Math.min(base * 2 ** attempt * (0.8 + Math.random() * 0.4), cap);
      const delayMs = Math.round(serverWait ?? backoff);
      opts.onRetry?.({ attempt: attempt + 1, delayMs, error: err as Error });
      try {
        await sleep(delayMs);
      } catch (interrupted) {
        // 换模型结束的等待交出请求本身的失败;用户打断照旧交出打断。
        if (!opts.signal?.aborted && opts.superseded?.aborted) throw err;
        throw interrupted;
      }
    }
  }
}

/** 把 CompleteOptions 里的 onRetry 并进适配器自己的重试配置,两边都收到通知。 */
export function mergeRetry(
  base: RetryOptions | undefined,
  opts: {
    signal?: CompleteOptions["signal"] | undefined;
    onRetry?: CompleteOptions["onRetry"] | undefined;
    maxRetries?: number | undefined;
    superseded?: AbortSignal | undefined;
  },
): RetryOptions {
  const onRetry: RetryOptions["onRetry"] = (info) => {
    base?.onRetry?.(info);
    opts.onRetry?.(info);
  };
  return {
    ...base,
    onRetry,
    ...(opts.signal && { signal: opts.signal }),
    ...(opts.superseded && { superseded: opts.superseded }),
    ...(opts.maxRetries !== undefined && {
      maxRetries: Math.min(base?.maxRetries ?? DEFAULT_MAX_RETRIES, opts.maxRetries),
    }),
  };
}
