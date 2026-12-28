import { eventTokens, messageTokens as tokensOf } from "../src/context.js";
import type { ModelOperation, Usage } from "../src/events.js";
import type { ImageInput } from "../src/images.js";
import type { Message } from "../src/messages.js";
import { SESSION_DIRECTORY_PREFIX } from "../src/session-directory.js";
import type { RecordedToolContent } from "../src/tool-result.js";
import { getCapabilities } from "./ui/capabilities.js";
import { imageSlot } from "./ui/image.js";
import { sliceByColumn, visibleWidth } from "./ui/text.js";

// ---------- 纯格式化 ----------

export function modelOperationLabel(operation?: ModelOperation): string {
  return operation === "classify"
    ? "Classification"
    : operation === "generateImages"
      ? "Image generation"
      : "Model operation";
}

export function fmtTok(n: number | null | undefined): string {
  if (n === null) return "unknown";
  if (n === undefined) return "—";
  // 999500 起按 k 四舍五入会写成 1000k,归到 M。
  if (n >= 999500) return `${(n / 1000000).toFixed(n < 9950000 ? 1 : 0)}M`;
  if (n < 1000) return String(n);
  return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
}

export function fmtMs(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  // 一万秒以上写小时:秒数会到 8 个字符,时间线的耗时栏只有 7 列。
  return ms < 9_999_950 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 3_600_000).toFixed(1)}h`;
}

/** 给人看的用时:整秒起,不写小数。 */
export function fmtDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes}m ${seconds % 60}s`
    : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function clock(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return at;
  return d.toTimeString().slice(0, 8);
}

/** 检视器口径:消息大小含思考文本。 */
export function messageTokens(m: Message): number {
  return tokensOf(m, { withReasoning: true });
}

export { eventTokens };

/** 会话目录与环境事实那条消息。 */
export function isEnvironmentMessage(m: Message): boolean {
  return (
    m.role === "user" &&
    typeof m.content === "string" &&
    m.content.startsWith(SESSION_DIRECTORY_PREFIX)
  );
}

export function roleLabel(m: Message): string {
  switch (m.role) {
    case "system":
      return "system";
    case "user":
      // 目录与环境事实是 Clarook 加的,不是用户输入;线路上的角色仍是 user。
      return isEnvironmentMessage(m) ? "environment · added by Clarook, sent as user" : "user";
    case "assistant":
      return "assistant";
    case "tool":
      return `tool:${m.name}${m.isError ? " ✗" : ""}`;
  }
}

export function pctOf(part: number, total: number): string {
  const pct = total > 0 ? (part / total) * 100 : 0;
  return pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

/** API 只报告总量,比例尺不代表具体消息或文本位置。缺失不是零命中。 */
export function cacheUsageLines(usage: Usage | undefined, width = 60): string[] {
  const hit = usage?.cacheReadTokens;
  if (hit === undefined) return ["Cache hit: not reported"];
  const total = usage?.inputTokens ?? 0;
  if (!Number.isFinite(hit) || !Number.isFinite(total) || hit < 0 || total <= 0 || hit > total)
    return ["Cache hit: unavailable (inconsistent or empty usage)"];
  const cells = Math.max(4, Math.min(24, width - 12));
  const filled = Math.round((hit / total) * cells);
  return [
    `Cache hit: ${((hit / total) * 100).toFixed(1)}% · ${hit}/${total} input tok`,
    `hit ${"━".repeat(filled)}${"┄".repeat(cells - filled)} other`,
    "API token share; exact text spans not reported.",
  ];
}

/**
 * 图片说明文字下面的占位行,由检视器的视口换成图片。只有 Kitty 协议时才有;
 * 其他情况返回空,输出与只有文字时相同。
 */
export function imageSlots(
  source: RecordedToolContent | readonly ImageInput[] | undefined,
  pad = "    ",
): string[] {
  if (!source || typeof source === "string" || getCapabilities().images !== "kitty") return [];
  return source.flatMap((item) =>
    "type" in item && item.type !== "image" ? [] : [pad + imageSlot(item as ImageInput)],
  );
}

/** 一条消息带的图片:用户消息在 images 里,工具结果在内容块里。 */
export const messageImageSlots = (message: Message): string[] =>
  imageSlots(message.role === "user" ? message.images : message.content);

export function indent(s: string, pad = "    "): string[] {
  return s.split("\n").map((l) => pad + l);
}

export function firstLine(s: string): string {
  return s.split("\n")[0] ?? "";
}

/** 计数加名词,1 用单数。 */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** 按显示宽度截到词边界,尾部加 …;放得下就原样。词边界太靠前(不到一半)时按字截。 */
export function cutAtWord(text: string, width: number): string {
  if (visibleWidth(text) <= width) return text;
  const head = sliceByColumn(text, 0, Math.max(1, width - 1), true);
  const space = head.lastIndexOf(" ");
  const cut = space > head.length / 2 ? head.slice(0, space) : head;
  return `${cut.replace(/[\s,;:·]+$/, "")}…`;
}
