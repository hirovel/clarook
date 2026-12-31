// 把正在做什么、怎样接回会话告诉终端。终端自己决定怎么画、要不要接回。
// 按协议原文实现:Program Status Protocol(OSC 7501)0.4,2026-10-10;Program Resume Protocol(OSC 7577)0.6,2026-12-01。
// 每个进程一份:换会话会换界面,终端记着的那条记录不换。
import { createHash } from "node:crypto";
import { stripTerminalSequences } from "./ui/text.js";

/** message 只放会话名、对话框标题或错误的首行;用户的提问与模型的回答不交给终端。 */
export type ProgramState =
  | { state: "idle" | "working" | "done" | "error"; message?: string | undefined }
  | { state: "blocked"; kind: BlockedKind; message?: string | undefined };
export type BlockedKind = "permission" | "question" | "auth";

const APP = "clarook";
const ST = "\x1b\\";
const STATUS = "\x1b]7501;";
const RESUME = "\x1b]7577;";
/** msg 解码后的上限;超过的报告会被整条丢掉。 */
const MAX_MESSAGE_BYTES = 2048;
/** 终端至少要收下这么长的恢复报告;更长的可能被忽略,旧命令就留在那里。 */
const MAX_RESUME_BYTES = 2048;

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
// biome-ignore lint/suspicious/noControlCharactersInRegex: 协议不收 C0、DEL 与 C1。
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: 同上;再加改变显示方向的字符,标签上看不出它们。
const UNSHOWN = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g;

/** 一行文字:去掉终端序列与控制字符,按字节截断,不切开字符。 */
function messageText(text: string): string {
  const line = stripTerminalSequences(text).replace(UNSHOWN, " ").trim();
  let bytes = 0;
  let end = 0;
  for (const char of line) {
    bytes += Buffer.byteLength(char);
    if (bytes > MAX_MESSAGE_BYTES) break;
    end += char.length;
  }
  return line.slice(0, end);
}

/** 一条状态报告。每条都整个取代上一条,所以每次都带 app。 */
export function statusReport(status: ProgramState): string {
  const message = messageText(status.message ?? "");
  const pairs = [
    `state=${status.state}`,
    ...(status.state === "blocked" ? [`kind=${status.kind}`] : []),
    `app=${APP}`,
    ...(message ? [`msg=${base64(message)}`] : []),
  ];
  return `${STATUS}${pairs.join(":")}${ST}`;
}

export type ResumeCommand = { argv: readonly string[]; cwd: string };

/** 一条恢复报告;没有 command 就是撤回。token 只进散列,不写出去。放不进协议的命令返回 undefined。 */
export function resumeReport(
  command: ResumeCommand | undefined,
  sender: { token: string; pid: number; seconds: number },
): string | undefined {
  if (command && [...command.argv, command.cwd].some((text) => CONTROL.test(text)))
    return undefined;
  const body = [
    `pid=${sender.pid}`,
    `time=${sender.seconds}`,
    ...(command
      ? [`argv=${command.argv.map(base64).join(",")}`, `cwd=${base64(command.cwd)}`]
      : ["clear=1"]),
  ].join(":");
  const mac = createHash("sha256").update(`${body}:${sender.token}`).digest("hex");
  const report = `${RESUME}${body}:mac=${mac}${ST}`;
  return report.length > MAX_RESUME_BYTES ? undefined : report;
}

/** 复用器里几个窗格共用外层终端的同一条记录,会互相盖掉;继承来的 token 也是外层的。 */
function multiplexed(env: NodeJS.ProcessEnv): boolean {
  const term = env.TERM?.toLowerCase() ?? "";
  return Boolean(env.TMUX || env.STY || term.startsWith("tmux") || term.startsWith("screen"));
}

export class ProgramStatus {
  private readonly token: string | undefined;
  private readonly direct: boolean;
  private asked = false;
  private supported = false;
  private closed = false;
  /** 该报的状态;终端可能晚些才答。 */
  private status: string | undefined;
  private sentStatus: string | undefined;
  private sentCommand: string | undefined;
  /** 终端交出去过:别的程序可能已经换掉那条记录,同一条命令也要再报。 */
  private resend = false;
  /** 换界面时只收到一半的应答,留给下一个界面接上。 */
  partialAnswer = "";

  /** token 读出后从 env 删掉:之后起的命令、MCP 服务器与扩展的进程都拿不到,不能替 Clarook 登记命令。 */
  constructor(
    private readonly write: (data: string) => void,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    const token = env.OSC7577_TOKEN;
    delete env.OSC7577_TOKEN;
    this.direct = !multiplexed(env);
    if (this.direct && token) this.token = token;
  }

  /** 问终端认不认状态报告;整个进程只问一次。 */
  query(): string {
    if (!this.direct || this.asked) return "";
    this.asked = true;
    return `${STATUS}?${ST}`;
  }

  /** 是这个协议的序列就收下,不当按键往下传。终端何时答都算数。 */
  answer(sequence: string): boolean {
    if (!sequence.startsWith(STATUS)) return false;
    if (this.asked && /^\s*\?/.test(sequence.slice(STATUS.length))) {
      this.supported = true;
      this.sendStatus();
    }
    return true;
  }

  report(status: ProgramState): void {
    this.status = statusReport(status);
    this.sendStatus();
  }

  private sendStatus(): void {
    if (!this.supported || this.closed || !this.status || this.status === this.sentStatus) return;
    this.sentStatus = this.status;
    this.write(this.status);
  }

  private resume(command: ResumeCommand | undefined): string | undefined {
    return this.token === undefined
      ? undefined
      : resumeReport(command, {
          token: this.token,
          pid: process.pid,
          seconds: Math.floor(Date.now() / 1000),
        });
  }

  /** 终端重启后用来接回的命令;undefined 是现在没有可接回的。报不了的命令撤回旧的那条。 */
  resumable(command: ResumeCommand | undefined): void {
    const key = command && JSON.stringify(command);
    if (this.closed || (key === this.sentCommand && !this.resend)) return;
    this.resend = false;
    const report = command && this.resume(command);
    const withdrawn =
      this.sentCommand !== undefined && !report ? this.resume(undefined) : undefined;
    this.sentCommand = key;
    const data = report ?? withdrawn;
    if (data) this.write(data);
  }

  private clearStatus(): void {
    if (this.sentStatus !== undefined) this.write(`${STATUS}state=clear${ST}`);
    this.sentStatus = undefined;
  }

  /** 把终端暂时交出去(挂起、外部编辑器):撤下状态。回来后的下一次报告整个重发。 */
  away(): void {
    if (this.closed) return;
    this.clearStatus();
    this.status = undefined;
    this.resend = true;
  }

  /**
   * 进程要退出了,此后不再报。崩溃留下 error,别的退出撤下状态。
   * terminalEnding:SIGHUP、SIGTERM 与终端没了时不撤恢复命令,那正是要用到它的时候。
   */
  leave(options: { error?: string | undefined; terminalEnding?: boolean } = {}): void {
    if (this.closed) return;
    if (options.error !== undefined && this.sentStatus !== undefined)
      this.report({ state: "error", message: options.error });
    else this.clearStatus();
    if (!options.terminalEnding) this.resumable(undefined);
    this.closed = true;
  }
}
