// 一个会话的有序写入与正文附件。失败保留待写数据;重试固定字节位置,不重复追加或执行外部操作。
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { AgentEvent } from "./events.js";
import { lockFile } from "./file-lock.js";

/**
 * 正文引用。bytes 是原始字节数;encoding 为 zstd 时文件存压缩后的字节,读取时还原成原始字节。
 * 工具与命令的原始输出保持明文:截断说明把它的路径交给模型,模型会直接读这个文件。
 */
export type ContentRef = {
  file: string;
  label: string;
  bytes?: number;
  missingFrom?: number;
  encoding?: "zstd";
};

// 压缩正文的文件格式:魔数、字典文件名长度(u16)、字典文件名、一个 zstd 帧。
// 字典是同一标签的上一份正文:相邻请求是前缀延伸关系,字典让压缩只剩新增部分,体积随请求数线性增长。
// 每 KEYFRAME 份不用字典,读取一份正文最多解压 KEYFRAME 份。
const ZSTD_MAGIC = Buffer.from("CRZ1");
const KEYFRAME = 32;
// 文件改前内容每个路径一条链;上一份原文只在最近使用的少数路径里保留,其余下一份写关键帧。
// 300 个 1 MiB 文件不设上限时常驻 300 MiB;上限只影响压缩率,读取与盘上格式不变。
const BOUNDED_CHAIN_BYTES = 16 * 1024 * 1024;
const BOUNDED_CHAINS = 64;
// zstd 把以字典魔数开头的字典当作格式化字典解析,Node 不提供按原文字典压缩的选项;这种上一份不作字典。
const ZSTD_DICT_MAGIC = Buffer.from([0x37, 0xa4, 0x30, 0xec]);
const BODY_FILE = /^[a-f0-9-]+\.(body|zst)$/;

/**
 * 会话文件何时同步到盘上。每条事件追加时都已写给操作系统,三档下进程被杀或崩溃都不丢;区别只在断电或系统崩溃。
 * full:每个持久点都同步(发出的请求、执行前的工具调用、下一次请求前的工具结果断电后都在)。
 * turn:回合收尾与中途每秒一次,在后台同步,不让界面等;最多丢最近约一秒。
 * off:从不同步,交给操作系统回写。
 */
export type SessionSync = "full" | "turn" | "off";
// 进程级:主会话、子会话与之后新开的会话用同一档。内核缺省 full;宿主按设置改。
let sessionSync: SessionSync = "full";
export function setSessionSync(mode: SessionSync): void {
  sessionSync = mode;
}
export function currentSessionSync(): SessionSync {
  return sessionSync;
}
export const RECORDING_FULL = new Error("Recording buffer full; saving must recover");
// Node 的线程池缺省四个线程;留一半给读文件与搜索。
const SYNC_WORKERS = 2;
const syncFile = (file: string): Promise<boolean> =>
  new Promise((done) => {
    let fd: number;
    try {
      fd = openSync(file, "r+");
    } catch {
      done(false);
      return;
    }
    fsync(fd, (error) => {
      closeSync(fd);
      done(!error);
    });
  });
type Write = { file: string; data: Buffer; offset?: number; written: number; truncate?: number };

export class Recording {
  private queue: Write[] = [];
  private dirty = new Set<string>();
  /** 后台正在同步的正文。这期间要当场同步时,它们仍算没落盘。 */
  private inflight = new Set<string>();
  private settling = false;
  /** 里面有新建条目的目录:文件自己落盘不保证目录项也落盘。 */
  private folders = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();
  private queuedBytes = 0;
  private rejectedBody = false;
  private disposed = false;
  private writer: ReturnType<typeof lockFile> | undefined;
  /**
   * 每个标签最近一份压缩正文:下一份用它作字典。depth 是距上一个关键帧的份数。
   * Map 顺序即最近使用顺序;bounded 的项受总字节与条数上限约束。
   */
  private chains = new Map<
    string,
    { file: string; data: Buffer; depth: number; bounded: boolean }
  >();
  private boundedBytes = 0;
  /** 已有压缩副本取代的明文:路径 → 副本路径。副本已同步时明文不再同步,随后删除。 */
  private replaced = new Map<string, string>();
  /** 等 journal 同步后才删除的明文:删除不能早于引用副本的事件落盘。 */
  private removals = new Set<string>();
  /** off 档跳过同步的文件:换回会同步的档位后,下一轮同步补上,不让之后落盘的事件指向没同步的正文。 */
  private skipped = new Set<string>();
  /** 解压结果的小缓存:顺序读取一串请求时,每份只需解压一次。 */
  private decoded = new Map<string, Buffer>();
  revision = 0;
  gaps = 0;
  onGap?: (ref: ContentRef) => void;
  error: string | undefined;
  readonly directory: string;
  constructor(
    readonly journal: string,
    private readonly bufferBytes = 64 * 1024 * 1024,
  ) {
    this.directory = `${journal.replace(/\.jsonl$/, "")}.records`;
  }

  /** 写盘失败后的内存积压达到上限时,调用方须停止产生新的外部工作。 */
  get full(): boolean {
    return this.error !== undefined && (this.queuedBytes >= this.bufferBytes || this.rejectedBody);
  }

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** 恢复可写历史必须先独占文件,再读取事件下标;只读查看不获取写入资格。 */
  claim(): void {
    if (this.disposed) throw new Error(`Recording is closed: ${this.journal}`);
    if (!this.writer) this.makeFolder(dirname(resolve(this.journal)));
    this.writer ??= lockFile(this.journal);
    this.writer.assertHeld();
  }

  /** 新候选须在独占期间确认路径未被使用,不提前创建journal或改变写失败接纳规则。 */
  claimNew(): void {
    try {
      this.claim();
      for (const file of [this.journal, this.directory]) {
        if (lstatSync(file, { throwIfNoEntry: false }))
          throw new Error(`Recording path already exists: ${file}`);
      }
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /** 仅放弃未发布的新候选;删除时仍须持锁,不能清理已被其他writer接管的路径。 */
  discard(): void {
    try {
      this.claim();
      rmSync(this.journal, { force: true });
      rmSync(this.directory, { recursive: true, force: true });
      // 文件已删:没有要收尾的同步。
      this.removals.clear();
      this.dirty.clear();
      this.inflight.clear();
      this.skipped.clear();
    } finally {
      this.dispose();
    }
  }

  dispose(): void {
    // 释放前补一轮同步:释放后不再有后台同步,还没同步的尾部和等着删的明文都在这里收尾。
    if (
      (this.dirty.size || this.inflight.size || this.queue.length || this.removals.size) &&
      !this.error &&
      !this.disposed
    )
      this.flush();
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.listeners.clear();
    try {
      this.writer?.release();
    } catch {
      /* 已失去的锁不能释放别人的写入资格。 */
    }
  }

  // EventLog 交付单个已序列化快照;分隔、修复和字节操作只属于此模块。
  // 同步拒收发生在入队前;接纳后的 I/O 故障由 flush 记状态,不抛给事实提交方。
  appendEvent(json: string): void {
    this.append(this.journal, `${json}\n`);
  }

  loadEvents(repair = false): AgentEvent[] {
    if (repair) this.claim();
    const bytes = readFileSync(this.journal);
    const events: AgentEvent[] = [];
    let line = 0;
    for (let start = 0; start < bytes.length; ) {
      line++;
      const newline = bytes.indexOf(10, start);
      const end = newline < 0 ? bytes.length : newline;
      const text = bytes.subarray(start, end).toString("utf8").trim();
      let value: unknown;
      if (text) {
        try {
          value = JSON.parse(text);
        } catch (error) {
          if (bytes.subarray(end).toString("utf8").trim())
            throw new Error(
              `corrupt event log ${this.journal}:${line}: ${(error as Error).message}`,
            );
          const recovered: AgentEvent = {
            type: "session/recovered",
            at: new Date().toISOString(),
            droppedBytes: end - start,
            preview: text.slice(0, 80),
          };
          if (repair) {
            // 只裁去无法解析的尾部,原历史字节不重写;失败与追加共用同一个有序队列。
            this.append(this.journal, "", start);
            this.appendEvent(JSON.stringify(recovered));
          }
          events.push(recovered);
          return events;
        }
        if (
          !value ||
          typeof value !== "object" ||
          Array.isArray(value) ||
          typeof (value as AgentEvent).type !== "string" ||
          typeof (value as AgentEvent).at !== "string"
        )
          throw new Error(`Invalid event record ${this.journal}:${line}`);
        events.push(value as AgentEvent);
      }
      start = end + 1;
    }
    // 完整末行缺分隔符时只补换行;只读打开从不排入修复。
    if (repair && bytes.length && bytes.at(-1) !== 10) this.append(this.journal, "\n");
    return events;
  }

  private append(file: string, data: string | Uint8Array, truncate?: number): boolean {
    if (this.disposed) throw new Error(`Recording is closed: ${this.journal}`);
    if (!this.writer) this.claim();
    const size = Buffer.byteLength(data);
    // 原文保持硬上限;一次过大的块也会触发停止,不让失败队列骤增。
    if (file !== this.journal && (this.full || this.queuedBytes + size > this.bufferBytes)) {
      const wasFull = this.full;
      if (this.error) this.rejectedBody = true;
      if (wasFull !== this.full) {
        this.revision++;
        this.notify();
      }
      return false;
    }
    const wasFull = this.full;
    this.queue.push({
      file,
      data: Buffer.from(data),
      written: 0,
      ...(truncate !== undefined && { truncate, offset: truncate }),
    });
    this.queuedBytes += size;
    this.revision++;
    if (!this.error) this.flush(false);
    else if (wasFull !== this.full) this.notify();
    this.schedule();
    return true;
  }

  private schedule(): void {
    if (!this.disposed && !this.timer && (this.queue.length || this.dirty.size)) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.sync();
        this.schedule();
      }, 1000);
      this.timer.unref();
    }
  }

  open(label: string): {
    ref: ContentRef;
    readonly bytes: number;
    write: (data: string | Uint8Array) => void;
  } {
    const ref: ContentRef = { file: `${randomUUID()}.body`, label };
    const file = join(this.directory, ref.file);
    this.append(file, "");
    let bytes = 0;
    return {
      ref,
      get bytes() {
        return bytes;
      },
      write: (data) => {
        const start = bytes;
        bytes += Buffer.byteLength(data);
        // 一个正文发生缺口后不拼接后半段,避免把不连续字节伪装成完整 JSON/SSE。
        if (ref.missingFrom !== undefined) return;
        if (!this.append(file, data)) {
          ref.missingFrom = start;
          this.gaps++;
          this.onGap?.({ ...ref });
          this.revision++;
          this.notify();
        }
      },
    };
  }

  /**
   * 一次写入的完整正文,压缩保存。同标签的上一份正文作字典;写不进去时整份记为缺口。
   * 用于发出的请求类正文与文件改前内容:它们一次成形,相邻两份大部分字节相同。
   * bounded 用于标签很多的正文(每个文件一条链):上一份只在有限的最近使用缓存里保留。
   */
  put(label: string, data: string | Uint8Array, opts: { bounded?: boolean } = {}): ContentRef {
    const raw = Buffer.from(data);
    const ref: ContentRef = {
      file: `${randomUUID()}.zst`,
      label,
      bytes: raw.length,
      encoding: "zstd",
    };
    const previous = this.chains.get(label);
    this.forget(label);
    const base =
      previous &&
      previous.depth < KEYFRAME - 1 &&
      !previous.data.subarray(0, 4).equals(ZSTD_DICT_MAGIC)
        ? previous
        : undefined;
    // 编码失败时链已清掉:同一标签之后的写入改从关键帧开始,不反复撞同一个字典。
    if (!this.append(join(this.directory, ref.file), encodeBody(raw, base))) {
      ref.missingFrom = 0;
      this.gaps++;
      this.onGap?.({ ...ref });
      this.revision++;
      this.notify();
      return ref;
    }
    const bounded = opts.bounded === true;
    if (bounded && raw.length > BOUNDED_CHAIN_BYTES) return ref;
    this.chains.set(label, {
      file: ref.file,
      data: raw,
      depth: base ? base.depth + 1 : 0,
      bounded,
    });
    if (bounded) {
      this.boundedBytes += raw.length;
      let count = 0;
      for (const entry of this.chains.values()) if (entry.bounded) count++;
      for (const [key, entry] of this.chains) {
        if (this.boundedBytes <= BOUNDED_CHAIN_BYTES && count <= BOUNDED_CHAINS) break;
        if (!entry.bounded || key === label) continue;
        this.forget(key);
        count--;
      }
    }
    return ref;
  }

  private forget(label: string): void {
    const entry = this.chains.get(label);
    if (entry?.bounded) this.boundedBytes -= entry.data.length;
    this.chains.delete(label);
  }

  /**
   * 把一份已经收完的明文正文压缩另存,返回新引用;原明文在调用方记下新引用后用 removeBody 删除。
   * 有缺口或写盘出错时不压缩,返回 undefined,明文照旧可读。
   */
  compress(ref: ContentRef): ContentRef | undefined {
    if (ref.missingFrom !== undefined || ref.encoding || this.error) return undefined;
    const raw = this.bytesOf(ref);
    const stored: ContentRef = {
      file: `${randomUUID()}.zst`,
      label: ref.label,
      bytes: raw.length,
      encoding: "zstd",
    };
    const target = join(this.directory, stored.file);
    if (!this.append(target, encodeBody(raw))) return undefined;
    this.replaced.set(join(this.directory, ref.file), target);
    return stored;
  }

  /** 压缩副本最终没被事件引用时,明文仍是唯一副本,恢复同步。 */
  keepBody(ref: ContentRef): void {
    const file = join(this.directory, ref.file);
    if (this.replaced.delete(file)) this.dirty.add(file);
  }

  /** 删除已被压缩副本取代的明文正文;还有待写字节或写盘出错时保留。 */
  removeBody(ref: ContentRef): void {
    if (!BODY_FILE.test(ref.file) || ref.encoding || this.error) return;
    const file = join(this.directory, ref.file);
    if (this.queue.some((op) => op.file === file)) return;
    // 引用副本的事件还没同步时推迟到下一次 journal 同步之后。
    if (this.dirty.has(this.journal)) this.removals.add(file);
    else this.remove(file);
  }

  private remove(file: string): void {
    rmSync(file, { force: true });
    this.dirty.delete(file);
    this.inflight.delete(file);
    this.skipped.delete(file);
    this.replaced.delete(file);
    this.removals.delete(file);
  }

  // 保存失败是状态,不能成为模型或工具继续执行的门槛。
  // durable 为 "bodies" 时只同步正文文件:正文须先于引用它的事件落盘,journal 留给随后的完整同步。
  flush(durable: boolean | "bodies" = true): void {
    const before = this.error;
    const wasFull = this.full;
    try {
      if (this.queue.length || this.dirty.size) this.claim();
      while (this.queue.length) {
        const op = this.queue[0] as Write;
        this.makeFolder(dirname(op.file));
        let fd: number | undefined;
        try {
          // O_CREAT 不带 O_TRUNC:已有文件原样打开,没有时创建;不必先查是否存在。
          fd = openSync(op.file, constants.O_RDWR | constants.O_CREAT);
          const stat = fstatSync(fd);
          if (!stat.isFile()) throw new Error(`Recording path is not a file: ${op.file}`);
          if (op.truncate !== undefined) {
            ftruncateSync(fd, op.truncate);
            delete op.truncate;
          }
          if (!stat.size) this.folders.add(dirname(op.file));
          op.offset ??= stat.size;
          while (op.written < op.data.length) {
            const n = writeSync(
              fd,
              op.data,
              op.written,
              op.data.length - op.written,
              op.offset + op.written,
            );
            if (!n) throw new Error("Recording write made no progress");
            op.written += n;
          }
          this.dirty.add(op.file);
          this.queue.shift();
          this.queuedBytes -= op.data.length;
        } finally {
          if (fd !== undefined) closeSync(fd);
        }
      }
      if (durable) {
        for (const file of this.inflight) this.dirty.add(file);
        if (sessionSync !== "off" && this.skipped.size) {
          for (const file of this.skipped) this.dirty.add(file);
          this.skipped.clear();
        }
        // journal 最后同步:同一轮里事件引用的正文先落盘,断电时不会留下指向未落盘正文的事件。
        const bodies = [...this.dirty].filter((file) => file !== this.journal);
        // 被副本取代的明文排在后面:副本同步成功后它不再需要同步。
        const files = [
          ...bodies.filter((file) => !this.replaced.has(file)),
          ...bodies.filter((file) => this.replaced.has(file)),
        ];
        if (durable === true && this.dirty.has(this.journal)) files.push(this.journal);
        for (const file of files) {
          // 指向正文的事件落盘之前,正文的目录项也要落盘。
          if (file === this.journal) this.syncFolders();
          const copy = this.replaced.get(file);
          if (copy !== undefined && !this.dirty.has(copy)) {
            this.dirty.delete(file);
            continue;
          }
          // off 档不同步;其余的收尾(清脏标记、恢复出错状态、删被取代的明文)照走。
          if (sessionSync !== "off") {
            const fd = openSync(file, "r+");
            try {
              fsyncSync(fd);
            } finally {
              closeSync(fd);
            }
          } else this.skipped.add(file);
          this.dirty.delete(file);
        }
      }
      if (durable === true) {
        this.error = undefined;
        this.rejectedBody = false;
        for (const file of this.removals)
          if (!this.queue.some((op) => op.file === file)) this.remove(file);
      }
    } catch (error) {
      this.error = (error as Error).message;
    }
    if (durable === true && !this.error && this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (before !== this.error || wasFull !== this.full) {
      this.revision++;
      this.notify();
    }
    this.schedule();
  }

  /** 建目录,并记下每一级新目录的上级:新目录自己也是上级里的一条。 */
  private makeFolder(folder: string): void {
    const first = mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!first) return;
    for (let made = folder; made.length >= first.length; made = dirname(made))
      this.folders.add(dirname(made));
  }

  /** Windows 打不开目录;有的文件系统不支持同步目录。都不算保存失败。 */
  private syncFolders(): void {
    if (sessionSync === "off" || process.platform === "win32") return;
    for (const folder of this.folders) {
      try {
        const fd = openSync(folder, "r");
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      } catch {
        /* 见上。 */
      }
    }
    this.folders.clear();
  }

  /** turn 档在后台同步;其余两档与出错之后的重试当场做完。 */
  private sync(): void {
    if (sessionSync === "turn" && !this.error) void this.settle();
    else this.flush();
  }

  /**
   * 正文在线程池里同步,全部落盘后当场同步 journal。journal 不放进后台:
   * 它同步期间若又追加了事件,落盘的事件会指向没同步的正文。
   */
  private async settle(): Promise<void> {
    this.flush(false);
    if (this.settling || this.error || this.disposed) return;
    this.settling = true;
    // 被副本取代的明文留给最后一步:那时副本已落盘,明文不用再同步。
    const files = [...this.dirty].filter(
      (file) => file !== this.journal && !this.replaced.has(file),
    );
    const worker = async () => {
      for (let file = files.pop(); file !== undefined; file = files.pop()) {
        // 期间被删掉或已由当场同步处理的不再管。
        if (!this.dirty.delete(file)) continue;
        this.inflight.add(file);
        const synced = await syncFile(file);
        // 没同步成的交给最后一步重试,由它报错。
        if (this.inflight.delete(file) && !synced) this.dirty.add(file);
      }
    };
    await Promise.all(Array.from({ length: SYNC_WORKERS }, worker));
    this.settling = false;
    if (!this.disposed && (this.dirty.size || this.removals.size)) this.flush();
  }

  private notify(): void {
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        /* 状态观察者不能影响保存队列。 */
      }
    }
  }

  /** 持久点。full 档每个持久点都同步完才返回;其余两档只有回合收尾(point 为 "turn")同步,中途只把队列写给操作系统。 */
  async checkpoint(signal?: AbortSignal, point?: "turn"): Promise<void> {
    if (!this.error) {
      if (point === "turn") this.sync();
      else this.flush(sessionSync === "full");
    }
    signal?.throwIfAborted();
  }

  /** 只让已接纳的正文落盘;随后追加引用它们的事件,由下一个 checkpoint 一并同步 journal。 */
  async checkpointBodies(signal?: AbortSignal): Promise<void> {
    if (!this.error) this.flush(sessionSync === "full" ? "bodies" : false);
    signal?.throwIfAborted();
  }

  read(ref: ContentRef): string {
    return this.bytesOf(ref).toString("utf8");
  }

  /** 文件里实际存的字节,含尚未写盘的部分。压缩正文返回压缩后的字节。 */
  private storedBytes(file: string): Buffer {
    if (!BODY_FILE.test(file)) throw new Error("Invalid recording reference");
    const path = join(this.directory, file);
    const pending = this.queue.filter((op) => op.file === path);
    let bytes: Buffer;
    try {
      bytes = readFileSync(path);
    } catch (error) {
      if (!pending.length) throw error;
      bytes = Buffer.alloc(0);
    }
    if (pending.length) {
      let size = bytes.length;
      const offsets = pending.map((op) => {
        const offset = op.offset ?? size;
        size = Math.max(size, offset + op.data.length);
        return offset;
      });
      const merged = Buffer.alloc(size);
      bytes.copy(merged);
      pending.forEach((op, i) => {
        op.data.copy(merged, offsets[i]);
      });
      bytes = merged;
    }
    return bytes;
  }

  /** 压缩正文还原成原始字节;字典链逐级向前解压,结果进小缓存。 */
  private decodedBytes(file: string): Buffer {
    const hit = this.decoded.get(file);
    if (hit) return hit;
    const { base, frame } = decodeHeader(this.storedBytes(file), file);
    const data = zstdDecompressSync(frame, base ? { dictionary: this.decodedBytes(base) } : {});
    if (this.decoded.size >= 8) this.decoded.delete(this.decoded.keys().next().value as string);
    this.decoded.set(file, data);
    return data;
  }

  /** 正文的原始字节;文件改前内容按字节恢复,不经过文本解码。公开类型用 Uint8Array,SDK 使用方不需要 Node 的类型定义。 */
  readBytes(ref: ContentRef): Uint8Array {
    return this.bytesOf(ref);
  }

  private bytesOf(ref: ContentRef): Buffer {
    const bytes =
      ref.encoding === "zstd" ? this.decodedBytes(ref.file) : this.storedBytes(ref.file);
    const expected = ref.missingFrom ?? ref.bytes;
    if (expected !== undefined && bytes.length !== expected)
      throw new Error(
        `Recording size mismatch: ${ref.file}, expected ${expected}, found ${bytes.length}`,
      );
    return bytes;
  }

  /** 新分叉只复制继承事件引用的正文;不读取无关文件,不改事件中的引用或下标。 */
  copyAttachments(events: readonly AgentEvent[], source?: Recording): void {
    const refs = new Map<string, ContentRef>();
    const gaps = new Map<string, number>();
    const remember = (ref: ContentRef | undefined) => {
      if (ref) refs.set(ref.file, { ...refs.get(ref.file), ...ref });
    };
    // 收完的响应已压缩另存、明文已删:复制压缩副本,不再找明文。
    const superseded = new Set<string>();
    for (const event of events)
      if (
        event.type === "ext/event" &&
        event.source === "recording" &&
        event.kind === "http/end" &&
        event.payload.stored
      )
        superseded.add(`${event.payload.request}:${event.payload.attempt}`);
    for (const event of events) {
      if (event.type === "tool/executed" && event.output)
        remember({ label: `${event.name} original output`, ...event.output });
      if (event.type !== "ext/event") continue;
      if (event.source === "recording" && event.kind === "body/gap") {
        const ref = event.payload.ref as ContentRef | undefined;
        if (ref?.missingFrom !== undefined)
          gaps.set(ref.file, Math.min(gaps.get(ref.file) ?? Infinity, ref.missingFrom));
      }
      for (const [key, ref] of bodyRefs(event)) {
        const replaced =
          key === "received" &&
          event.kind === "http/start" &&
          superseded.has(`${event.payload.request}:${event.payload.attempt}`);
        if (!replaced) remember(ref);
      }
    }
    if (refs.size && !source)
      throw new Error("Copying recorded history requires its source recording");
    const copied = new Set<string>();
    for (const ref of refs.values()) {
      const missingFrom = Math.min(ref.missingFrom ?? Infinity, gaps.get(ref.file) ?? Infinity);
      source?.copy(missingFrom === Infinity ? ref : { ...ref, missingFrom }, this, copied);
    }
    this.flush();
    if (this.error) throw new Error(this.error);
  }

  copy(ref: ContentRef, target: Recording, copied = new Set<string>()): void {
    if (copied.has(ref.file)) return;
    copied.add(ref.file);
    // 活跃会话写盘失败时仍可复制已收到的内存字节,不等待原目录恢复。
    // 压缩正文原样复制压缩字节;它的字典链一并复制,副本才能独立解压。
    // 整份没写进去的压缩正文(missingFrom 为 0)没有文件:副本里留一个空文件,缺口照旧由引用标明。
    if (ref.encoding === "zstd" && ref.missingFrom === 0) {
      target.append(join(target.directory, ref.file), "");
      return;
    }
    let data = this.bytesOf(ref);
    if (ref.encoding === "zstd") {
      data = this.storedBytes(ref.file);
      const { base } = decodeHeader(data, ref.file);
      if (base) this.copy({ file: base, label: ref.label, encoding: "zstd" }, target, copied);
    }
    const file = join(target.directory, ref.file);
    if (!data.length) target.append(file, data);
    // 复制健康磁盘上的大正文不应撞上故障缓冲上限;写不进去时明确失败。
    const chunk = Math.max(1, Math.min(64 * 1024, target.bufferBytes));
    for (let offset = 0; offset < data.length; offset += chunk) {
      if (!target.append(file, data.subarray(offset, offset + chunk)))
        throw new Error(`Recording copy buffer full: ${ref.file}`);
      if (target.error) throw new Error(target.error);
    }
  }
}

/** 一条旁路事件引用的正文,连同字段名。复制会话与提取路线都按这一张表找附件。 */
export function bodyRefs(
  event: Extract<AgentEvent, { type: "ext/event" }>,
): [key: string, ref: ContentRef][] {
  const keys =
    event.source === "recording"
      ? ["sent", "received", "stored", "output", "ref"]
      : event.source === "shell" && event.kind === "start"
        ? ["output"]
        : event.source === "mcp" && event.kind === "rpc"
          ? ["bodyRef"]
          : event.source === "files" && event.kind === "change"
            ? ["before"]
            : [];
  return keys.flatMap((key) => {
    const ref = event.payload[key] as ContentRef | null | undefined;
    return ref ? [[key, ref] as [string, ContentRef]] : [];
  });
}

function encodeBody(raw: Buffer, base?: { file: string; data: Buffer }): Buffer {
  const name = Buffer.from(base?.file ?? "", "ascii");
  const length = Buffer.alloc(2);
  length.writeUInt16LE(name.length);
  const frame = zstdCompressSync(raw, base ? { dictionary: base.data } : {});
  return Buffer.concat([ZSTD_MAGIC, length, name, frame]);
}

function decodeHeader(stored: Buffer, file: string): { base?: string; frame: Buffer } {
  if (stored.length < 6 || !stored.subarray(0, 4).equals(ZSTD_MAGIC))
    throw new Error(`Invalid compressed recording: ${file}`);
  const length = stored.readUInt16LE(4);
  const base = stored.subarray(6, 6 + length).toString("ascii");
  if (base && !BODY_FILE.test(base)) throw new Error(`Invalid compressed recording: ${file}`);
  return { ...(base && { base }), frame: stored.subarray(6 + length) };
}
