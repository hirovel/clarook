// 只读地跟着一份正在写的会话文件:不拿锁、不修复、不写任何文件。
// 每次只读新增的字节;写到一半的末行留到下次,等它的换行到了再解析。

import { closeSync, fstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { AgentEvent } from "../src/events.js";
import { errorMessage } from "../src/providers/errors.js";
import { childDisplayOrder } from "../src/subagent.js";
import { brief } from "./tui-format.js";

/** 一份会话文件与已经读到的位置。events 每次增加都换新数组,检视器的缓存据此失效。 */
export class FollowedLog {
  events: readonly AgentEvent[] = Object.freeze([]);
  private offset = 0;
  private lines = 0;
  /** 上次看到的文件大小:没有变就不重读写到一半的末行。 */
  private seen = 0;

  constructor(readonly file: string) {}

  /** 读新增的整行;有新事件或从头重读过就返回 true。坏行抛错并写明位置。 */
  refresh(): boolean {
    // 管道与设备打开时会一直等。
    if (!statSync(this.file).isFile()) throw new Error(`${this.file} is not a regular file`);
    const fd = openSync(this.file, "r");
    try {
      const { size } = fstatSync(fd);
      let restarted = false;
      // 变短了:写入者恢复时裁掉了写坏的末行。已读的可能不再成立,从头读。
      if (size < this.offset) {
        this.offset = 0;
        this.lines = 0;
        this.events = Object.freeze([]);
        restarted = true;
      }
      if (size === this.offset || size === this.seen) return restarted;
      const bytes = Buffer.alloc(size - this.offset);
      let read = 0;
      while (read < bytes.length) {
        const n = readSync(fd, bytes, read, bytes.length - read, this.offset + read);
        if (n === 0) break;
        read += n;
      }
      const end = bytes.lastIndexOf(10, read - 1) + 1;
      if (end === 0) {
        this.seen = size;
        return restarted;
      }
      const added: AgentEvent[] = [];
      // 位置与行数一起前进:坏行抛错后下次仍从同一处读,报的行号不变。
      let lines = this.lines;
      for (const line of bytes.subarray(0, end).toString("utf8").split("\n").slice(0, -1)) {
        lines += 1;
        if (!line.trim()) continue;
        try {
          added.push(JSON.parse(line) as AgentEvent);
        } catch (error) {
          throw new Error(
            `Cannot read ${this.file}:${lines}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
      this.offset += end;
      this.lines = lines;
      this.seen = this.offset - end + read;
      this.events = Object.freeze([...this.events, ...added]);
      return restarted || added.length > 0;
    } finally {
      closeSync(fd);
    }
  }
}

/** 一场会话与它在磁盘上的子会话(文件名是 <父文件名>-sub-<id>.jsonl),跑到一半新派出的也跟上。 */
export class FollowedSession {
  readonly main: FollowedLog;
  private readonly found = new Map<string, FollowedLog>();
  /** 读不了的子会话与原因;不挡住主会话。 */
  readonly unreadable = new Map<string, string>();
  private readonly prefix: string;

  constructor(file: string) {
    this.main = new FollowedLog(resolve(file));
    this.prefix = `${basename(this.main.file, ".jsonl")}-sub-`;
  }

  refresh(): boolean {
    let changed = this.main.refresh();
    const directory = dirname(this.main.file);
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(this.prefix) || !name.endsWith(".jsonl")) continue;
      if (name.endsWith(".trace.jsonl") || this.found.has(name)) continue;
      if (this.unreadable.has(name)) continue;
      this.found.set(name, new FollowedLog(join(directory, name)));
    }
    for (const [name, log] of this.found)
      try {
        changed = log.refresh() || changed;
      } catch (error) {
        // 子会话文件可以被单独删掉或写坏;主会话照看。
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          this.unreadable.set(name, errorMessage(error));
        this.found.delete(name);
        changed = true;
      }
    return changed;
  }

  /** 直接的子会话;子会话再派出的文件名里还有一段 -sub-。 */
  get children(): FollowedLog[] {
    return [...this.found.entries()]
      .filter(([name]) => !name.slice(this.prefix.length).includes("-sub-"))
      .map(([, log]) => log);
  }

  /** 全部子会话与显示名;直接的按序号写,更深的写 id 前几位。 */
  get named(): { name: string; log: FollowedLog }[] {
    const children = this.children;
    const order = childDisplayOrder(children.map((child) => child.events));
    const number = new Map(children.map((child, index) => [child, order[index]]));
    return [...this.found.entries()].map(([file, log]) => {
      const n = number.get(log);
      const id = file.slice(file.lastIndexOf("-sub-") + "-sub-".length).slice(0, 5);
      const start = log.events.filter((event) => event.type === "task/start").at(-1);
      return {
        name: `sub ${n === undefined ? id : `#${n}`}${start?.type === "task/start" ? ` ${brief(start.task)}` : ""}`,
        log,
      };
    });
  }
}
