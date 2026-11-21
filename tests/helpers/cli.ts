// 真实入口的子进程:走 cli/main.ts,与用户敲命令是同一条路径。假模型在测试进程里,所以必须异步等它退出。
import { spawn } from "node:child_process";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..", "..");
const TSX = join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
const MAIN = join(ROOT, "cli", "main.ts");

/** 固定工作目录与环境,返回一个按参数运行命令的函数;input 给了就写进标准输入后关闭。 */
export function clarookCli(options: { cwd: string; env: Record<string, string> }) {
  return (args: readonly string[], input?: string) =>
    new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, [TSX, MAIN, ...args], {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      child.stdin?.end(input);
      let out = "";
      child.stdout?.on("data", (chunk) => {
        out += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        out += chunk;
      });
      child.on("close", (code) => done({ code, out }));
    });
}
