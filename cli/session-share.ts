// 分享会话:把导出的 HTML 传成一个不公开列出的 GitHub gist。上传经用户自己登录的 gh 完成,这里不碰凭据。
import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import { contentBlocks } from "../src/tool-result.js";
import { type ExportViews, writeSessionHtml } from "./session-export.js";

/** 上传前给用户看的内容:去向、可见范围、生成的文件和页面里有什么。 */
export type SharePreview = {
  /** 已生成的页面;确认之前留在磁盘上,可以先打开看。 */
  file: string;
  bytes: number;
  messages: number;
  toolResults: number;
  images: number;
  /** 记录树的路线数:页面带的是整棵树,不只是当前路线。 */
  branches: number;
};

/** 页面里的内容计数。页面带整棵记录树,所以数的是全部事件,不是当前路线。 */
function shareContents(
  events: readonly AgentEvent[],
): Pick<SharePreview, "messages" | "toolResults" | "images" | "branches"> {
  let messages = 0;
  let toolResults = 0;
  let images = 0;
  for (const event of events) {
    if (event.type === "user/message" || event.type === "custom/message") {
      messages += 1;
      images += event.images?.length ?? 0;
    } else if (event.type === "assistant/message") messages += 1;
    else if (event.type === "tool/result") {
      toolResults += 1;
      images += contentBlocks(event.content).filter((block) => block.type === "image").length;
    }
  }
  const positions = history(events).positions();
  const parents = new Set(positions.map(({ parent }) => parent));
  const branches = positions.filter(({ event }) => !parents.has(event)).length;
  return { messages, toolResults, images, branches };
}

const count = (value: number, noun: string, plural = `${noun}s`): string =>
  `${value} ${value === 1 ? noun : plural}`;

/** 确认框的正文。大小用字节原值:用户要判断的是会不会传出去一大份内容。 */
export function sharePreviewText(preview: SharePreview): string {
  return [
    "Destination: GitHub gist, created through gh with your GitHub account",
    "Visibility: secret. Not listed, but anyone with the link can read it.",
    `File: ${basename(preview.file)} · ${preview.bytes} bytes`,
    `Contains: ${[
      count(preview.messages, "message"),
      count(preview.toolResults, "tool result"),
      count(preview.images, "image"),
      count(preview.branches, "branch", "branches"),
    ].join(" · ")}`,
    "The page holds the full recorded tree, not only the current route: prompts, replies, tool arguments, tool outputs, command output and file contents read or written in this session. Nothing is redacted.",
    `Inspect it first: ${preview.file}`,
    "This file is removed after you answer. /session export writes a copy you keep.",
  ].join("\n");
}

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

/**
 * 返回 gist 地址;用户在确认时拒绝则返回 undefined,不调用上传。
 * 页面先生成再确认:给用户看的大小和计数来自真正要传的那个文件。临时文件在返回前删除;失败时说明下一步该做什么。
 */
export async function shareSessionGist(
  events: readonly AgentEvent[],
  views?: ExportViews,
  options: {
    gh?: string;
    signal?: AbortSignal;
    /** 上传前的确认;不给就直接上传(调用方已自行确认)。 */
    confirm?: (preview: SharePreview) => Promise<boolean>;
    /** 直接子会话的事件数组:时间线的子会话行只带名字、时间与请求数,不带子会话内容。 */
    children?: readonly (readonly AgentEvent[])[];
  } = {},
): Promise<string | undefined> {
  const gh = options.gh ?? "gh";
  const auth = await run(gh, ["auth", "status"], options.signal);
  if (auth.missing)
    throw new Error("GitHub CLI (gh) is not installed. Install it from https://cli.github.com/");
  if (auth.code !== 0) throw new Error("GitHub CLI is not logged in. Run `gh auth login` first.");
  const dir = await mkdtemp(join(tmpdir(), "clarook-share-"));
  try {
    const file = await writeSessionHtml(
      events,
      join(dir, "clarook-session.html"),
      views,
      undefined,
      undefined,
      options.children,
    );
    if (options.confirm) {
      const preview = { file, bytes: (await stat(file)).size, ...shareContents(events) };
      if (!(await options.confirm(preview))) return undefined;
    }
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
