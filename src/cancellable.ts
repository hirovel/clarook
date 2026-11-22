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
