// 内置 shell 调用返回之后还活着的后台进程:只记在内存里,给状态行、/tasks 与退出行看,可以停整组。
// 模型不知道这份清单;退出时不停任何进程(B-097)。只支持 Linux 与 macOS:Windows 没有进程组。
// 停错进程比停不掉严重得多:组空了就永久忘掉;发信号之前重新核对,认不出是原来那些进程就不发。
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { stopProcessGroup } from "./process-tree.js";

type Member = { pid: number; group: number; started: string };

type Tracked = {
  /** 组号,也是那次调用的 shell 的 pid;shell 本身已经退出。 */
  group: number;
  command: string;
  startedAt: number;
  /** 上次核对时组里的进程,pid 与启动时刻一起认:pid 会被重用,启动时刻不会。 */
  members: Map<number, string>;
  verified: boolean;
};

export type BackgroundProcess = Pick<Tracked, "group" | "command" | "startedAt" | "verified"> & {
  /** 组里 pid 最小的那个进程。 */
  pid: number;
};

/** 有清单时每隔这么久看一次。平时只发 0 号信号并读几个 stat 文件。 */
const POLL_MS = 2_000;
/** 每隔这么多次完整核对一遍,记下新来的成员。macOS 上完整核对要起一次 ps。 */
const FULL_EVERY = 5;

const tracked = new Map<number, Tracked>();
const listeners = new Set<(changed: boolean) => void>();
/** 有界面订阅过才登记;一次性模式与 RPC 不查进程。 */
let watching = false;
let timer: NodeJS.Timeout | undefined;
let polls = 0;

/** Linux 的 /proc/PID/stat;读不到或已是僵尸时没有。进程名可能含空格与括号,从最后一个 ) 之后数。 */
function statOf(pid: number): Member | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X") return undefined;
    return { pid, group: Number(fields[2]), started: fields[19] ?? "" };
  } catch {
    return undefined;
  }
}

/** 本机全部活着的进程;查不了时是 undefined,不能当成都不在了。 */
function allProcesses(): Member[] | undefined {
  if (process.platform === "linux") {
    try {
      return readdirSync("/proc")
        .filter((name) => /^\d+$/.test(name))
        .flatMap((name) => statOf(Number(name)) ?? []);
    } catch {
      return undefined;
    }
  }
  const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid=,stat=,lstart="], {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, LC_ALL: "C" },
  });
  if (ps.status !== 0) return undefined;
  return ps.stdout.split("\n").flatMap((line) => {
    const [, pid, group, state, started] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line) ?? [];
    return started && !state?.startsWith("Z")
      ? [{ pid: Number(pid), group: Number(group), started }]
      : [];
  });
}

/** 0 号信号只查组在不在;没有权限说明有成员。 */
function groupExists(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** 完整核对一组;组空了,或组号已经被别人拿去用,就忘掉。first:刚登记,此刻的成员就是认识的成员。 */
function check(entry: Tracked, processes: readonly Member[] | undefined, first = false): void {
  if (!processes) {
    entry.verified = false;
    return;
  }
  const members = processes.filter((each) => each.group === entry.group);
  // 那次调用的 shell 已经退出:组里又有活着的同号进程,就是系统把号给了别人。
  if (members.length === 0 || members.some((each) => each.pid === entry.group)) {
    tracked.delete(entry.group);
    return;
  }
  entry.verified = first || members.some((each) => entry.members.get(each.pid) === each.started);
  // 认得出时才更新:一个新来的成员只有与认识的成员同时在场,才算这一组的。
  if (entry.verified) entry.members = new Map(members.map((each) => [each.pid, each.started]));
}

/** full 为假时只在认识的成员少了的情况下才做完整核对。 */
function refresh(full: boolean): void {
  let processes: readonly Member[] | undefined;
  let scanned = false;
  for (const entry of [...tracked.values()]) {
    if (!groupExists(entry.group)) {
      tracked.delete(entry.group);
      continue;
    }
    const same =
      process.platform !== "linux" ||
      [...entry.members].every(([pid, started]) => statOf(pid)?.started === started);
    if (same && !full) continue;
    if (!scanned) processes = allProcesses();
    scanned = true;
    check(entry, processes);
  }
}

function schedule(): void {
  if (tracked.size === 0 || listeners.size === 0) {
    clearInterval(timer);
    timer = undefined;
  } else if (!timer) {
    timer = setInterval(() => {
      polls += 1;
      const before = signature();
      refresh(polls % FULL_EVERY === 0);
      notify(signature() !== before);
    }, POLL_MS);
    timer.unref();
  }
}

const signature = (): string =>
  Array.from(tracked.values(), (entry) => `${entry.group}:${entry.verified}`).join();

function notify(changed: boolean): void {
  schedule();
  for (const listener of listeners) listener(changed);
}

/** 一次 shell 调用刚返回:组里还有进程就登记。只有调用自己结束之后才会到这里,被打断或超时的不会。 */
export function trackProcessGroup(group: number, command: string, startedAt: number): void {
  if (!watching || (process.platform !== "linux" && process.platform !== "darwin")) return;
  if (!groupExists(group)) return;
  const entry: Tracked = { group, command, startedAt, members: new Map(), verified: false };
  tracked.set(group, entry);
  check(entry, allProcesses(), true);
  if (tracked.has(group)) notify(true);
}

/** 有订阅者才定时查看;每次查看之后都通知,changed 说清单变了没有(没变时只有已跑时长在走)。 */
export function watchBackgroundProcesses(listener: (changed: boolean) => void): () => void {
  watching = true;
  listeners.add(listener);
  schedule();
  return () => {
    listeners.delete(listener);
    schedule();
  };
}

/** 上次查看时的清单,不读系统,每帧可用;fresh 时先查一遍,退出行用。 */
export function backgroundProcesses(fresh = false): BackgroundProcess[] {
  if (fresh) refresh(true);
  return Array.from(tracked.values(), ({ group, command, startedAt, verified, members }) => ({
    group,
    command,
    startedAt,
    verified,
    pid: members.size ? Math.min(...members.keys()) : group,
  }));
}

/** 停整组。返回没有停的原因;已经不在了也算停了。 */
export function stopBackgroundProcess(group: number): string | undefined {
  refresh(true);
  notify(true);
  const entry = tracked.get(group);
  if (!entry) return undefined;
  if (!entry.verified)
    return `Not stopped: Clarook cannot confirm that process group ${group} is still what this command started. Check it with ${inspectCommand(group)}`;
  try {
    stopProcessGroup(group);
  } catch (error) {
    return (error as Error).message;
  }
  // 信号送到与进程消失之间隔一会儿:很快再看一次,不等下一轮。
  setTimeout(() => {
    refresh(true);
    notify(true);
  }, 100).unref();
  return undefined;
}

const inspectCommand = (group: number): string => `pgrep -l -g ${group}`;
/** 用户自己在终端里停整组的命令;认不出时给查看的命令。 */
export const byHand = (entry: Pick<BackgroundProcess, "group" | "verified">): string =>
  entry.verified ? `stop: kill -- -${entry.group}` : `check: ${inspectCommand(entry.group)}`;
