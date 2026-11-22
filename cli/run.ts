import { fstatSync } from "node:fs";
import { runHeadless } from "./headless.js";

/**
 * 管道或重定向进来的标准输入(git diff | clarook once "review")。
 * 只认管道与文件:别的程序留着没关的输入端永远读不到结尾,不能等它。
 */
async function pipedInput(): Promise<string> {
  if (process.stdin.isTTY) return "";
  try {
    const stat = fstatSync(0);
    if (!stat.isFIFO() && !stat.isFile()) return "";
  } catch {
    return "";
  }
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

// 管道内容放在任务文字之前,作为同一条用户消息。
const piped = await pipedInput();
if (piped) process.argv.splice(2, 0, "--prompt", `${piped}\n\n`);
await runHeadless("once");
