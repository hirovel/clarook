// 外部进程接手终端期间，草稿和图像仍归原会话。文件只承载本次要编辑的纯文本。
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitArgs } from "./templates.js";

export async function editDraftExternally(
  configured: string | undefined,
  text: string,
  cwd: string,
  signal: AbortSignal,
): Promise<string> {
  const command =
    configured?.trim() ||
    process.env.VISUAL?.trim() ||
    process.env.EDITOR?.trim() ||
    (process.platform === "win32" ? "notepad" : "nano");
  const [program, ...args] = splitArgs(command);
  if (!program) throw new Error("Missing editor command.");
  const directory = mkdtempSync(join(tmpdir(), "clarook-editor-"));
  const file = join(directory, "prompt.md");
  try {
    writeFileSync(file, text, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      // Windows 的编辑器可能由 .cmd 启动。让 cmd 解析用户配置的命令，临时路径独立传入。
      const child =
        process.platform === "win32"
          ? spawn(`${command} "%CLAROOK_EDITOR_FILE%"`, {
              cwd,
              stdio: "inherit",
              signal,
              shell: true,
              env: { ...process.env, CLAROOK_EDITOR_FILE: file },
            })
          : spawn(program, [...args, file], { cwd, stdio: "inherit", signal });
      child.once("error", reject);
      child.once("close", (code, reason) => {
        if (code === 0) resolve();
        else reject(new Error(`Editor exited with ${reason ?? `code ${code}`}. Draft kept.`));
      });
    });
    return readFileSync(file, "utf8")
      .replace(/^\uFEFF/, "")
      .replace(/\r?\n$/, "");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
