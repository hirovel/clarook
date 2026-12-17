// 测试隔离:用户目录指向一个临时目录,任何没显式给 home 的发现(AGENTS.md、skills、prompts、config)都碰不到真机。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { pinKeyPlatform } from "../../cli/ui/keybindings.js";

// 缺省键随平台变(Windows 与 WSL 的跟进键、撤销键不同)。用例里的按键脚本按通用的那张表写,
// 所以在哪个平台上跑都定成它;各平台自己的表由按平台传参的用例核对。
pinKeyPlatform("other");

const home = mkdtempSync(join(tmpdir(), "clarook-test-home-"));
process.env.CLAROOK_HOME = join(home, ".clarook");
process.env.CLAROOK_CONFIG = join(home, ".clarook", "config.json");
/** 临时产物放在已有隔离根下,由同一个 afterAll 回收。 */
export function testDirectory(prefix: string): string {
  return mkdtempSync(join(home, prefix));
}
afterAll(() => rmSync(home, { recursive: true, force: true }));
