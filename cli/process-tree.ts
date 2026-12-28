import { type ChildProcess, spawnSync } from "node:child_process";
import { join } from "node:path";

const stopFailure = (pid: number, error: unknown): Error =>
  new Error(
    `could not stop process tree ${pid}: ${(error as Error).message}. Child processes may still be running`,
    { cause: error },
  );

/** 停止整个进程组(POSIX)。调用方须先确认组号仍属于自己启动的进程。 */
export function stopProcessGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (error) {
    throw stopFailure(pgid, error);
  }
}

/** 请求停止进程树;成功返回不代表已验证全部后代退出。失败必须向调用方暴露。 */
export function stopProcessTree(child: ChildProcess, group = false): void {
  const pid = child.pid;
  if (pid === undefined) throw new Error("process has no PID; its children may still be running");
  if (process.platform === "win32") {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const result = spawnSync(taskkill, ["/F", "/T", "/PID", String(pid)], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (result.status === 0 && !result.error) return;
    let fallback = "";
    try {
      if (!child.kill("SIGKILL")) fallback = "; direct child did not accept SIGKILL";
    } catch (error) {
      fallback = `; direct child stop failed: ${(error as Error).message}`;
    }
    const detail = result.error?.message || result.stderr?.trim() || `exit code ${result.status}`;
    throw new Error(
      `could not stop process tree ${pid}: ${detail}${fallback}. Child processes may still be running`,
    );
  }
  if (group) {
    try {
      stopProcessGroup(pid);
    } catch (error) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* 原进程组失败在下面报告,直杀也只是尽力补救。 */
      }
      throw error;
    }
    return;
  }
  try {
    if (!child.kill("SIGKILL")) throw new Error("process did not accept SIGKILL");
  } catch (error) {
    throw stopFailure(pid, error);
  }
}
