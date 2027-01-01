// 终端:原始模式、括号粘贴、按键协议协商、尺寸变化,以及把标准输入切成一段一段完整的序列。
import type { ProgramStatus } from "../program-status.js";
import { PASTE_END, PASTE_START, setKittyProtocolActive } from "./keys.js";

const ESC = "\x1b";
/** 终端对状态查询的应答以它开头。 */
const ANSWER = `${ESC}]7501;`;
const ST = `${ESC}\\`;

/** 渲染器与组件对终端的全部要求。测试里用虚拟终端实现同一个接口。 */
export interface Terminal {
  start(onInput: (data: string) => void, onResize: () => void): void;
  stop(): void;
  /** 退出前等输入安静下来,免得终端的应答漏进外层 shell。 */
  drainInput(maxMs?: number, idleMs?: number): Promise<void>;
  write(data: string): void;
  get columns(): number;
  get rows(): number;
  get kittyProtocolActive(): boolean;
  moveBy(lines: number): void;
  hideCursor(): void;
  showCursor(): void;
  clearLine(): void;
  clearFromCursor(): void;
  clearScreen(): void;
  setTitle(title: string): void;
  /** 报给终端的状态与恢复命令;不报的宿主没有。 */
  readonly program?: ProgramStatus | undefined;
}

/** 从 start 处量出一段转义序列的长度;数据还没到齐时返回 0。 */
function escapeLength(data: string, start: number): number {
  const kind = data[start + 1];
  if (kind === undefined) return 0;
  if (kind === "[") {
    // X10 鼠标报告:固定跟三个字节。
    if (data[start + 2] === "M") return data.length - start >= 6 ? 6 : 0;
    for (let i = start + 2; i < data.length; i++) {
      const code = data.charCodeAt(i);
      if (code < 0x40 || code > 0x7e) continue;
      // Linux 控制台的功能键是 ESC [ [ A,第二个 [ 之后还有一个字母。
      if (data[i] === "[" && i === start + 2) return i + 1 < data.length ? i + 2 - start : 0;
      return i + 1 - start;
    }
    return 0;
  }
  if (kind === "]" || kind === "P" || kind === "_") {
    const st = data.indexOf(ST, start + 2);
    const bel = kind === "]" ? data.indexOf("\x07", start + 2) : -1;
    if (bel !== -1 && (st === -1 || bel < st)) return bel + 1 - start;
    return st === -1 ? 0 : st + ST.length - start;
  }
  if (kind === "O") return data.length - start >= 3 ? 3 : 0;
  // 连着两个 ESC:第一个是单独的一次按键。经 SSH 时两下快按常常一次到达。
  if (kind === ESC) return 1;
  return 1 + String.fromCodePoint(data.codePointAt(start + 1) as number).length;
}

const KITTY_PLAIN = new RegExp(`^${ESC}\\[(\\d+)(?::\\d*)?(?::\\d+)?u$`);

/**
 * 把到达的数据切成完整的序列:一次按键一段,一次粘贴一段。
 * 序列被拆成两次到达时等一等;单独一个 ESC 等得更短,超时后按 Esc 键交出去。
 */
export class InputSplitter {
  private buffer = "";
  /** 粘贴中途到达的块。结束标记只在新到的数据加上一段末尾几个字符里找,大粘贴不再每块从头扫一遍。 */
  private paste: string[] | undefined;
  private pasted = 0;
  private pasteTail = "";
  private timer: NodeJS.Timeout | undefined;
  private echoed: number | undefined;

  constructor(
    private readonly emit: (sequence: string) => void,
    private readonly options: { sequenceTimeoutMs?: number; escapeTimeoutMs?: number } = {},
  ) {}

  push(data: string): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.buffer += data;
    while (this.buffer) {
      if (this.paste !== undefined) {
        const data = this.buffer;
        this.buffer = "";
        const seam = this.pasteTail + data;
        const at = seam.indexOf(PASTE_END);
        this.paste.push(data);
        if (at === -1) {
          this.pasted += data.length;
          this.pasteTail = seam.slice(-(PASTE_END.length - 1));
          return;
        }
        const whole = this.paste.join("");
        const end = this.pasted - this.pasteTail.length + at;
        this.buffer = whole.slice(end + PASTE_END.length);
        this.paste = undefined;
        this.pasted = 0;
        this.pasteTail = "";
        this.echoed = undefined;
        this.emit(`${PASTE_START}${whole.slice(0, end)}${PASTE_END}`);
        continue;
      }
      if (this.buffer.startsWith(PASTE_START)) {
        this.paste = [];
        this.buffer = this.buffer.slice(PASTE_START.length);
        continue;
      }
      const length =
        this.buffer[0] === ESC
          ? escapeLength(this.buffer, 0)
          : String.fromCodePoint(this.buffer.codePointAt(0) as number).length;
      if (length === 0) break;
      const sequence = this.buffer.slice(0, length);
      this.buffer = this.buffer.slice(length);
      this.deliver(sequence);
    }
    if (!this.buffer) return;
    // 状态查询的应答拆成两截到达时多等一会:后一截按文字交出去会进输入框。没有按键以它开头。
    const wait =
      this.buffer === ESC
        ? (this.options.escapeTimeoutMs ?? 10)
        : this.partialAnswer()
          ? 1000
          : (this.options.sequenceTimeoutMs ?? 50);
    this.timer = setTimeout(() => this.flush(), wait);
  }

  /** 有的终端在发 Kitty 序列的同时还发一遍原字符;紧跟着的那个重复字符丢掉。 */
  private deliver(sequence: string): void {
    const code = sequence.codePointAt(0);
    if (this.echoed !== undefined && sequence.length <= 2 && code === this.echoed) {
      this.echoed = undefined;
      return;
    }
    const plain = KITTY_PLAIN.exec(sequence);
    const codepoint = plain ? Number.parseInt(plain[1] as string, 10) : 0;
    this.echoed = codepoint >= 32 ? codepoint : undefined;
    this.emit(sequence);
  }

  /** 把没凑齐的部分原样交出去。 */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.buffer) return;
    const rest = this.buffer;
    this.buffer = "";
    this.echoed = undefined;
    this.emit(rest);
  }

  /** 到了一半的状态查询应答;没有就是空。 */
  partialAnswer(): string {
    const { buffer } = this;
    return buffer.startsWith(ANSWER) || (buffer.length > 2 && ANSWER.startsWith(buffer))
      ? buffer
      : "";
  }

  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.buffer = "";
    this.paste = undefined;
    this.pasted = 0;
    this.pasteTail = "";
    this.echoed = undefined;
  }
}

/** 经 SSH 时序列更容易被拆开,单独 ESC 的等待放长。 */
export function escapeTimeoutMs(): number {
  return process.env.SSH_CONNECTION || process.env.SSH_TTY ? 100 : 10;
}

const KITTY_FLAGS = new RegExp(`^${ESC}\\[\\?(\\d+)u$`);
const DEVICE_ATTRIBUTES = new RegExp(`^${ESC}\\[\\?[\\d;]*c$`);
/** 申请 Kitty 协议的 1、2、4 三项(消歧义、事件类型、替代键),查询结果,再用设备属性查询兜底。 */
const KITTY_QUERY = `${ESC}[>7u${ESC}[?u${ESC}[c`;

/** 界面已经失效时直接写出:退出备用屏,关掉鼠标与焦点报告,还原颜色与光标。 */
export const RESTORE_SCREEN =
  "\x1b[?2026l\x1b[?2031l\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?1049l\x1b[0m\x1b[?25h";

/** 真实终端:进程的标准输入与标准输出。 */
export class ProcessTerminal implements Terminal {
  /** 上一次写出的窗口标题。 */
  private title: string | undefined;
  private wasRaw = false;
  private onInput: ((data: string) => void) | undefined;
  private onResize: (() => void) | undefined;
  private kitty = false;
  private modifyOtherKeys = false;
  private protocolPushed = false;
  private splitter: InputSplitter | undefined;
  private readonly onData = (data: string | Buffer) => this.splitter?.push(data.toString());

  constructor(readonly program?: ProgramStatus) {}

  get kittyProtocolActive(): boolean {
    return this.kitty;
  }

  start(onInput: (data: string) => void, onResize: () => void): void {
    this.onInput = onInput;
    this.onResize = onResize;
    this.wasRaw = process.stdin.isRaw || false;
    process.stdin.setRawMode?.(true);
    process.stdin.setEncoding("utf8");
    process.stdin.resume();
    process.stdout.write(`${ESC}[?2004h`);
    process.stdout.on("resize", onResize);
    // 进程在后台期间窗口可能变过,让运行时重新读一次尺寸。
    if (process.platform !== "win32") process.kill(process.pid, "SIGWINCH");
    this.splitter = new InputSplitter((sequence) => this.receive(sequence), {
      escapeTimeoutMs: escapeTimeoutMs(),
    });
    // 上一个界面只收到应答的前一半:后一半会到这里来,接在一起才认得出。
    if (this.program?.partialAnswer) this.splitter.push(this.program.partialAnswer);
    if (this.program) this.program.partialAnswer = "";
    process.stdin.on("data", this.onData);
    this.protocolPushed = true;
    // 状态查询在前,设备属性查询在后:不认它的终端也只答后面这些。
    process.stdout.write(`${this.program?.query() ?? ""}${KITTY_QUERY}`);
  }

  private receive(sequence: string): void {
    const flags = KITTY_FLAGS.exec(sequence);
    if (flags) {
      if (Number.parseInt(flags[1] as string, 10) !== 0) {
        this.setModifyOtherKeys(false);
        this.setKitty(true);
      } else this.setModifyOtherKeys(true);
      return;
    }
    if (DEVICE_ATTRIBUTES.test(sequence)) {
      // 设备属性的应答到了而 Kitty 的没到:终端不支持 Kitty 协议,退到 modifyOtherKeys。
      if (!this.kitty) this.setModifyOtherKeys(true);
      return;
    }
    if (this.program?.answer(sequence)) return;
    this.onInput?.(sequence);
  }

  private setKitty(active: boolean): void {
    if (this.kitty === active) return;
    this.kitty = active;
    setKittyProtocolActive(active);
  }

  private setModifyOtherKeys(active: boolean): void {
    if (this.modifyOtherKeys === active || (active && this.kitty)) return;
    process.stdout.write(`${ESC}[>4;${active ? 2 : 0}m`);
    this.modifyOtherKeys = active;
  }

  private restoreKeyboard(): void {
    if (this.protocolPushed || this.kitty) process.stdout.write(`${ESC}[<u`);
    this.protocolPushed = false;
    this.setKitty(false);
    this.setModifyOtherKeys(false);
  }

  async drainInput(maxMs = 1000, idleMs = 50): Promise<void> {
    this.restoreKeyboard();
    const handler = this.onInput;
    this.onInput = undefined;
    let last = Date.now();
    const touch = () => {
      last = Date.now();
    };
    process.stdin.on("data", touch);
    const end = Date.now() + maxMs;
    try {
      while (Date.now() < end && Date.now() - last < idleMs)
        await new Promise((resolve) => setTimeout(resolve, Math.min(idleMs, end - Date.now())));
    } finally {
      process.stdin.removeListener("data", touch);
      this.onInput = handler;
    }
  }

  stop(): void {
    this.title = undefined;
    process.stdout.write(`${ESC}[?2004l`);
    this.restoreKeyboard();
    if (this.program) this.program.partialAnswer = this.splitter?.partialAnswer() ?? "";
    this.splitter?.clear();
    this.splitter = undefined;
    process.stdin.removeListener("data", this.onData);
    this.onInput = undefined;
    if (this.onResize) process.stdout.removeListener("resize", this.onResize);
    this.onResize = undefined;
    process.stdin.pause();
    process.stdin.setRawMode?.(this.wasRaw);
  }

  write(data: string): void {
    process.stdout.write(data);
  }
  get columns(): number {
    return process.stdout.columns || Number(process.env.COLUMNS) || 80;
  }
  get rows(): number {
    return process.stdout.rows || Number(process.env.LINES) || 24;
  }
  moveBy(lines: number): void {
    if (lines > 0) this.write(`${ESC}[${lines}B`);
    else if (lines < 0) this.write(`${ESC}[${-lines}A`);
  }
  hideCursor(): void {
    this.write(`${ESC}[?25l`);
  }
  showCursor(): void {
    this.write(`${ESC}[?25h`);
  }
  clearLine(): void {
    this.write(`${ESC}[K`);
  }
  clearFromCursor(): void {
    this.write(`${ESC}[J`);
  }
  clearScreen(): void {
    this.write(`${ESC}[2J${ESC}[H`);
  }
  setTitle(title: string): void {
    // 调用方每帧都会来设一次,同一个标题只写一次。
    if (title === this.title) return;
    this.title = title;
    // 标题里的模型名、目录名与扩展给的文字都可能是外来的:控制字符会提前结束这条序列,再开一条别的。
    this.write(`${ESC}]0;${title.replace(/\p{Cc}/gu, "")}\x07`);
  }
}
