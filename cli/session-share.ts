// 分享会话:把导出的 HTML 传成一个不公开列出的 GitHub gist。上传经用户自己登录的 gh 完成,这里不碰凭据。
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "../src/events.js";
import { type ExportViews, writeSessionHtml } from "./session-export.js";

const run = (
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string; missing: boolean }> =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) =>
      resolve({
        code: null,
        stdout,
        stderr: error.message,
        missing: (error as NodeJS.ErrnoException).code === "ENOENT",
      }),
    );
    child.on("close", (code) => resolve({ code, stdout, stderr, missing: false }));
  });

/** 返回 gist 地址。临时文件在返回前删除;失败时说明下一步该做什么。 */
export async function shareSessionGist(
  events: readonly AgentEvent[],
  views?: ExportViews,
  options: { gh?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const gh = options.gh ?? "gh";
  const auth = await run(gh, ["auth", "status"], options.signal);
  if (auth.missing)
    throw new Error("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
  if (auth.code !== 0) throw new Error("GitHub CLI is not logged in. Run `gh auth login` first.");
  const dir = await mkdtemp(join(tmpdir(), "clarook-share-"));
  try {
    const file = await writeSessionHtml(events, join(dir, "clarook-session.html"), views);
    const created = await run(gh, ["gist", "create", "--public=false", file], options.signal);
    if (options.signal?.aborted) throw new Error("Share cancelled.");
    const url = created.stdout
      .split(/\s+/)
      .reverse()
      .find((word) => /^https:\/\/\S+$/.test(word));
    if (created.code !== 0 || !url)
      throw new Error(`Failed to create gist: ${created.stderr.trim() || "no URL returned"}`);
    return url;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
