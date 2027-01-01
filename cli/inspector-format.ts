import { estimateTokens, eventTokens, messageTokens as tokensOf } from "../src/context.js";
import type { AgentEvent, ModelOperation, Usage } from "../src/events.js";
import type { ImageInput } from "../src/images.js";
import type { Message } from "../src/messages.js";
import { SESSION_DIRECTORY_PREFIX } from "../src/session-directory.js";
import { contentBlocks, type RecordedToolContent } from "../src/tool-result.js";
import { c } from "./theme.js";
import { hangLine } from "./tui-block.js";
import { getCapabilities } from "./ui/capabilities.js";
import { imageSlot } from "./ui/image.js";
import { sliceByColumn, visibleWidth, wrapTextWithAnsi } from "./ui/text.js";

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

/** 一次上下文编辑所改字段的原文大小;block 指工具结果里的第几块。 */
export function originalTokens(target: AgentEvent, field: string, block?: number): number {
  switch (target.type) {
    case "assistant/message":
      return estimateTokens(field === "reasoning" ? (target.reasoning ?? "") : target.text);
    case "custom/message":
    case "task/report":
      return estimateTokens(target.text);
    case "tool/result": {
      const part = block === undefined ? undefined : contentBlocks(target.content)[block];
      return part?.type === "text" ? estimateTokens(part.text) : eventTokens(target);
    }
    default:
      return eventTokens(target);
  }
}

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

// ---------- 页面排版:节标题、标签列、折行、页脚 ----------

/** 节标题:粗体正文色;节与节之间由调用方空一行。 */
export const heading = (text: string): string => c.bold(c.text(text));

/** 标签列的宽度;详情页的各节共用,值都从同一列开始。 */
const LABEL_WIDTH = 16;

/** 详情页的一行:标签在第 2 列,值折行后回到值的列。不给宽度就不折(replay 直接打到终端)。 */
export function field(
  label: string,
  value: string,
  width = Number.POSITIVE_INFINITY,
  paint: (text: string) => string = c.text,
): string {
  const head = `  ${label.padEnd(LABEL_WIDTH)} `;
  const lines = Number.isFinite(width)
    ? wrapTextWithAnsi(paint(value), Math.max(10, width - visibleWidth(head)))
    : paint(value).split("\n");
  return `${c.muted(head)}${lines.join(`\n${" ".repeat(LABEL_WIDTH + 3)}`)}`;
}

/** 详情正文折行:续行回到这一行自己的缩进。 */
export function wrapLines(lines: readonly string[], width: number): string[] {
  return lines.flatMap((line) =>
    line.includes("\n") ? wrapTextWithAnsi(line, width) : hangLine(line, width),
  );
}

/** 几项依次排进一行,放不下就另起一行;一项不从中间拆开。 */
export function packLines(items: readonly string[], separator: string, width: number): string[] {
  const lines: string[] = [];
  for (const item of items) {
    const joined = lines.length ? `${lines.at(-1)}${separator}${item}` : item;
    if (lines.length && visibleWidth(joined) <= width) lines[lines.length - 1] = joined;
    else lines.push(item);
  }
  return lines.flatMap((line) => wrapTextWithAnsi(line, width));
}

/** 页脚提示:一项的键与动词不拆开。 */
export const hintLines = (hint: string, width: number): string[] =>
  packLines(hint.split(" · "), " · ", width);

/** 左右两段放在同一行,右段靠右;放不下时返回 undefined,由调用方各占一行。 */
export function spread(left: string, right: string, width: number): string | undefined {
  const gap = width - visibleWidth(left) - visibleWidth(right);
  return gap >= 2 ? left + " ".repeat(gap) + right : undefined;
}

const SHARE_CELLS = 24;

/** 占比表的一行:名字、条、百分比、token 数,后面可带一段说明。数字右对齐;不到半格的条留空。 */
export function shareLines(
  rows: readonly { name: string; tokens: number; share: number; note?: string }[],
  width: number,
): string[] {
  const digits = Math.max(3, ...rows.map((row) => String(row.tokens).length));
  // 名字最多占到只剩百分比、token 数和 8 格的条。
  const names = Math.min(
    // 至少与标签列同宽:条与同一节里的值从同一列开始。
    Math.max(LABEL_WIDTH - 1, ...rows.map((row) => visibleWidth(row.name))),
    Math.max(10, width - 2 - 2 - 8 - 2 - 4 - 2 - digits - 4),
  );
  // 条先让出行尾说明的位置;让完不足 8 格就不让,说明另起一行。
  const room = width - names - digits - 16;
  const notes = Math.max(0, ...rows.map((row) => (row.note ? visibleWidth(row.note) + 2 : 0)));
  const cells = Math.max(4, Math.min(SHARE_CELLS, room - notes >= 8 ? room - notes : room));
  return rows.flatMap(({ name, tokens, share, note }) => {
    const label = cutAtWord(name, names);
    const bar = "█".repeat(Math.round(share * cells)).padEnd(cells);
    const percent = pctOf(share, 1).padStart(4);
    const line = `  ${c.text(label + " ".repeat(Math.max(0, names - visibleWidth(label))))}  ${c.subtle(bar)}  ${c.muted(percent)}  ${c.muted(`${String(tokens).padStart(digits)} tok`)}`;
    if (!note) return [line];
    // 说明放不下就另起一行,不把数字列挤断。
    return visibleWidth(line) + 2 + visibleWidth(note) <= width
      ? [`${line}  ${c.subtle(note)}`]
      : [line, `    ${c.subtle(note)}`];
  });
}
