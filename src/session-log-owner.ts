import { resolve } from "node:path";
import type { EventLog } from "./log.js";

interface OwnedLog {
  log: EventLog;
  waiting?: () => void;
}

/** 宿主持有已接纳的写入者。后台任务与界面各自的生命周期不决定文件锁何时释放。 */
export class SessionLogOwner {
  private readonly held = new Map<string | EventLog, OwnedLog>();

  constructor(private readonly onRelease?: (log: EventLog) => void) {}

  private key(log: EventLog) {
    return log.path ? resolve(log.path) : log;
  }

  adopt(log: EventLog): void {
    const key = this.key(log);
    this.held.get(key)?.waiting?.();
    this.held.set(key, { log });
  }

  // 整棵候选树可能构造失败，查找不能提前取消退休写入者的保存监听。
  findRetired(path: string): EventLog | undefined {
    const entry = this.held.get(resolve(path));
    return entry?.waiting ? entry.log : undefined;
  }

  logs(): EventLog[] {
    return Array.from(this.held.values(), ({ log }) => log);
  }

  release(log: EventLog): void {
    const key = this.key(log);
    const entry = this.held.get(key);
    if (entry?.log !== log || entry.waiting) return;
    const store = log.recording;
    store?.flush();
    if (store?.error) {
      entry.waiting = store.subscribe(() => {
        if (!store.error) this.dispose(key, entry);
      });
    } else {
      this.dispose(key, entry);
    }
  }

  flush(): void {
    const errors: string[] = [];
    for (const { log } of this.held.values()) {
      log.recording?.flush();
      if (log.recording?.error) errors.push(`${log.path}: ${log.recording.error}`);
    }
    if (errors.length) throw new Error(`Unsaved session records: ${errors.join("\n")}`);
  }

  close(): void {
    this.flush();
    for (const [key, entry] of this.held) this.dispose(key, entry);
  }

  private dispose(key: string | EventLog, entry: OwnedLog): void {
    entry.waiting?.();
    this.held.delete(key);
    entry.log.recording?.dispose();
    this.onRelease?.(entry.log);
  }
}
