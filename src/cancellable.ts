// 与取消信号竞争的等待:供会话层与供应商层共用,不依赖两者中的任何一个。

/** 停止等待不合作的扩展;迟到resolve/reject只结算其原Promise,不再交付。 */
export function cancellable<T>(operation: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(new Error("Input preparation cancelled"));
    };
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        if (signal.aborted) throw new Error("Input preparation cancelled");
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

export const HOOK_CANCELLED = Symbol("hook cancelled");

/** 只取消本地等待,取消时给出 HOOK_CANCELLED;通知仍交给宿主,迟到结果与拒绝均有接收者。 */
export function waitForHook<T>(
  invoke: () => T | Promise<T>,
  signal?: AbortSignal,
): Promise<T | typeof HOOK_CANCELLED> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      signal?.removeEventListener("abort", cancel);
      resolve(HOOK_CANCELLED);
    };
    if (!signal?.aborted) signal?.addEventListener("abort", cancel, { once: true });
    Promise.resolve()
      .then(invoke)
      .then(
        (value) => {
          signal?.removeEventListener("abort", cancel);
          resolve(signal?.aborted ? HOOK_CANCELLED : value);
        },
        (error) => {
          signal?.removeEventListener("abort", cancel);
          if (signal?.aborted) resolve(HOOK_CANCELLED);
          else reject(error);
        },
      );
    if (signal?.aborted) resolve(HOOK_CANCELLED);
  });
}
