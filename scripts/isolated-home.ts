// 检查与预览脚本的用户目录隔离:必须是脚本的第一个 import,后面的模块求值前环境变量已经指到临时目录。
// 与 tests/helpers/setup.ts 同一做法,另外换掉 HOME(~/.claude、~/.agents 的发现走 homedir())与凭据路径;
// 进程退出时删掉临时目录。脚本因此不读、不写真机的配置、凭据、会话与技能。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "clarook-script-home-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.CLAROOK_HOME = join(home, ".clarook");
process.env.CLAROOK_CONFIG = join(home, ".clarook", "config.json");
process.env.CLAROOK_CREDENTIALS = join(home, "missing-credentials.json");
delete process.env.CLAROOK_SESSIONS;
process.on("exit", () => rmSync(home, { recursive: true, force: true }));
