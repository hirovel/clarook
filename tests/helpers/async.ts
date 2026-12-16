import { expect } from "vitest";

/** 等 5 ms 定时器:让计时器、子进程回调和渲染节流有机会跑一轮。 */
export const tick = () => new Promise<void>((r) => setTimeout(r, 5));

/** 只让出到下一个 setImmediate:微任务和已就绪的 I/O 跑完,不等定时器。 */
export const immediate = () => new Promise<void>((r) => setImmediate(r));

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** 每 5 ms 查一次,最多 limit 次;到上限仍不成立就用断言失败报出来。 */
export async function until(check: () => boolean, limit = 400): Promise<void> {
  for (let i = 0; i < limit && !check(); i++) await tick();
  expect(check()).toBe(true);
}

/** 手动兑现的 Promise。 */
export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
