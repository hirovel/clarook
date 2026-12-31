// 屏幕文本的小工具:工具参数的人读形态、edit/write 的改动详情、任务简报、百分比。渲染、审批提示、编辑命令共用。
import { homedir } from "node:os";
import { isAbsolute, sep } from "node:path";
import { plural } from "./inspector-format.js";
import { keyLabel } from "./keybindings.js";
import { fileUrl, osc8 } from "./terminal-extras.js";
import { c, G, selectedText } from "./theme.js";
import { type DiffLine, diffLines, hunks, type NumberedLine, numberedDiff } from "./tools/diff.js";
import { stripTerminalSequences, visibleFormatChars } from "./ui/index.js";

/** 回执的行首记号:说明用 ·,出错用 ✗。正文从第 3 列起,多行时后面的行也缩到这一列。 */
const marked = (mark: string, text: string) => `${mark} ${text.replace(/\n/g, "\n  ")}`;
export const said = (text: string): string => c.muted(marked(G.note, text));
export const failed = (text: string): string => c.danger(marked(G.err, text));

/** 外来的一个值写成一行:换行、制表符、控制字符与改变显示顺序的字符都写成看得见的转义。 */
export const oneLine = (text: string): string =>
  visibleFormatChars(
    visibleSourceText(text.replace(/\r/g, "\\r").replace(/\n/g, "\\n").replace(/\t/g, "\\t")),
  );

/** 单行设置输入保留粘贴正文,过滤终端标记和控制字符。 */
export function printableInput(data: string): string {
  return cleanPasteText(data).replace(/\p{Cc}/gu, "");
}

/** 除换行、回车、制表符以外的控制字符。 */
const REMOVED_CONTROL = /[^\P{Cc}\n\r\t]/u;

/** 多行粘贴保留正文;完整移除终端协议序列,不让它们进入编辑器的按键解析。 */
export function cleanPasteText(text: string): string {
  // 绝大多数文字里没有要去掉的字符;查一遍比照着换三遍便宜得多。
  if (!REMOVED_CONTROL.test(text)) return text;
  // 宽度工具只识别显示协议;编辑前还需移除按键和粘贴边界等 CSI 序列。
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 清除完整 CSI 控制序列。
  const csi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
  return stripTerminalSequences(text.replace(csi, "")).replace(/\p{Cc}/gu, (char) =>
    "\n\r\t".includes(char) ? char : "",
  );
}

/** 外部文本只作正文显示;终端协议不执行,原文仍由事件与实录保存。 */
export function plainDisplayText(text: string): string {
  // CRLF 是换行,单独 CR 的进度片段分行保留,不模拟覆盖或把两段正文粘在一起。
  return cleanPasteText(text).replace(/\r\n?/g, "\n");
}

/** 文件内容的一行:diff 与 write 预览共用。CRLF 文件的行尾不另起一行。 */
export const contentLine = (text: string) =>
  visibleFormatChars(plainDisplayText(text.replace(/\r$/, "")));

/** 原文阅读保留控制字符的可见表示;LF/Tab 留给排版,精确核对仍用 JSON 或原文复制。 */
export function visibleSourceText(text: string): string {
  return text.replace(/\p{Cc}/gu, (char) =>
    "\n\t".includes(char) ? char : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** 任务简报的一句话形态,给会话选择器与标题用。 */
export function brief(task: string): string {
  const first = plainDisplayText(task).split("\n")[0]?.trim() ?? "";
  return first.length > 24 ? `${first.slice(0, 24)}…` : first;
}

/** 参数摘要的单行上限;超过时尾部用省略号,审批提示据此决定是否补全原文。 */
export const ARG_SUMMARY_MAX = 160;

/** 缺省只给摘要文字;路径显示传入当时目录,未知根仅为绝对路径生成链接。 */
export function formatArgs(args: unknown, location?: { cwd: string | undefined }): string {
  const a = (args ?? {}) as Record<string, unknown>;
  let s: string;
  if (typeof a.command === "string") s = a.command;
  else if (typeof a.code === "string") s = `JavaScript · ${a.code.split("\n").length} lines`;
  else if (typeof a.path === "string") {
    const range =
      typeof a.offset === "number" || typeof a.limit === "number"
        ? `  from line ${a.offset ?? 1}${typeof a.limit === "number" ? `, ${a.limit} lines` : ""}`
        : "";
    const path = visibleFormatChars(plainDisplayText(a.path));
    const shown = path.length > 120 ? `${path.slice(0, 120)}…` : path;
    const linked = location && (location.cwd !== undefined || isAbsolute(a.path));
    return `${linked ? osc8(shown, fileUrl(a.path, location.cwd ?? "")) : shown}${range}`;
  } else if (typeof a.task === "string") {
    s = `${a.scope ? `scope=${a.scope}  ` : ""}${brief(a.task)}`;
  } else if (Array.isArray(a.items)) {
    const items = a.items as { status?: string }[];
    const done = items.filter((i) => i.status === "done").length;
    s = `${plural(items.length, "step")} · ${done} done`;
  } else s = JSON.stringify(args) ?? "";
  s = visibleFormatChars(plainDisplayText(s));
  return s.length > ARG_SUMMARY_MAX ? `${s.slice(0, ARG_SUMMARY_MAX)}…` : s;
}

/** 最多展示的改动行数;超出的折成一行计数。 */
const DETAIL_MAX_LINES = 60;

// 增删行只用前景色区分,不铺底色。
const DEL = (s: string) => c.danger(s);
const ADD = (s: string) => c.success(s);

function detailLines(lines: string[], view: "preview" | "full"): string[] {
  if (view === "preview" && lines.length > DETAIL_MAX_LINES) {
    return [
      ...lines.slice(0, DETAIL_MAX_LINES),
      c.subtle(`… ${lines.length - DETAIL_MAX_LINES} more changed lines`),
    ];
  }
  return lines;
}

/** 工具参数和上下文比较共用文本排版,不赋予文件执行语义。 */
export function textDiff(
  oldText: string,
  newText: string,
  view: "preview" | "full" = "preview",
): string[] {
  return detailLines(diffText(diffLines(oldText, newText)), view);
}

/** 只有片段、不知道行号的 diff 按改动段排版。 */
function diffText(lines: DiffLine[]): string[] {
  return hunks(lines).map((line) => {
    const text = contentLine(line.text);
    return line.kind === "-"
      ? DEL(`- ${text}`)
      : line.kind === "+"
        ? ADD(`+ ${text}`)
        : c.subtle(`  ${text}`);
  });
}

/**
 * 带行号的改动段,编辑卡片与 /diff 共用:行号右对齐、最淡色,增行与上下文写新行号,删行写旧行号;段与段之间一行 …。
 */
export function numberedText(parts: NumberedLine[][]): string[] {
  const digits = lineDigits(parts);
  return parts.flatMap((part, i) => [
    ...(i > 0 ? [hunkGap(digits)] : []),
    ...part.map((line) => numberedRow(line, digits)),
  ]);
}

/** 行号那一列要几位。 */
export const lineDigits = (parts: NumberedLine[][]): number =>
  String(parts.flat().reduce((most, { line }) => Math.max(most, line), 0)).length;
export const hunkGap = (digits: number): string => c.subtle(`${" ".repeat(digits)} …`);
/** 改动段里的一行;正文从第 digits + 3 列起。 */
export function numberedRow({ kind, text, line, noNewline }: NumberedLine, digits: number): string {
  const paint = kind === "-" ? DEL : kind === "+" ? ADD : c.subtle;
  return `${c.subtle(String(line).padStart(digits))} ${paint(`${kind} ${contentLine(text)}${noNewline ? "  (no newline at end of file)" : ""}`)}`;
}

/** 已经写进文件的改动:带行号与上下文。 */
export function appliedDiff(diff: string): string {
  return detailLines(numberedText(numberedDiff(diff)), "preview").join("\n");
}

type EditPreviewItem = { oldText: string; newText: string; replaceAll?: unknown };

/** 只识别已记录参数的显示形态;旧顶层字段不流入工具执行。 */
export function editPreviewItems(args: unknown): EditPreviewItem[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const a = args as Record<string, unknown>;
  const isItem = (item: unknown): item is EditPreviewItem =>
    !!item &&
    typeof item === "object" &&
    "oldText" in item &&
    typeof item.oldText === "string" &&
    "newText" in item &&
    typeof item.newText === "string";
  if (Object.hasOwn(a, "edits")) {
    return Array.isArray(a.edits) && a.edits.every(isItem) ? a.edits : [];
  }
  return isItem(a) ? [a] : [];
}

/** edit → 行级 diff(- 朱字深红底 / + 绿字深绿底 / 上下文淡字无底);write → 前几行加总行数。其它工具无详情。 */
export function toolCallDetail(
  name: string,
  args: unknown,
  view: "preview" | "full" = "preview",
): string {
  const a = (args ?? {}) as Record<string, unknown>;
  let lines: string[] = [];
  if (name === "codemode" && typeof a.code === "string") {
    const all = plainDisplayText(a.code).split("\n");
    lines = (view === "full" ? all : all.slice(0, 10)).map((line) => c.text(line));
    if (view === "preview" && all.length > 10)
      lines.push(c.subtle(`… ${all.length - 10} more lines · ${keyLabel("app.tools.expand")}`));
  } else if (name === "edit") {
    const edits = editPreviewItems(args);
    if (edits.length) {
      lines = [
        c.subtle("Parameter preview · not a full-file diff"),
        ...edits.flatMap((edit, i) => {
          const scope =
            edit.replaceAll === true
              ? "all occurrences requested"
              : edit.replaceAll === false || edit.replaceAll === undefined
                ? "unique match required"
                : `replaceAll=${plainDisplayText(JSON.stringify(edit.replaceAll) ?? String(edit.replaceAll))} (raw)`;
          return [
            c.subtle(`Edit ${i + 1}/${edits.length} · ${scope}`),
            ...textDiff(edit.oldText, edit.newText, "full"),
          ];
        }),
      ];
    }
  } else if (name === "write" && typeof a.content === "string") {
    // 结尾的换行属于最后一行,不另算一行。
    const all = a.content.replace(/\n$/, "").split("\n");
    lines = (view === "full" ? all : all.slice(0, 12)).map((l) => ADD(`+ ${contentLine(l)}`));
    if (view === "preview" && all.length > 12) lines.push(c.subtle(`… ${all.length} lines total`));
  } else if (name === "plan" && Array.isArray(a.items)) {
    // 计划整张可见:进行中的是墨色,其余淡色。
    const MARK: Record<string, string> = {
      pending: "[ ]",
      in_progress: "[>]",
      done: "[x]",
      cancelled: "[-]",
    };
    lines = (a.items as { text?: string; status?: string }[]).map((it, i) => {
      const line = `${MARK[it.status ?? "pending"] ?? "[ ]"} ${i + 1}. ${plainDisplayText(it.text ?? "")}`;
      return it.status === "in_progress" ? c.text(line) : c.subtle(line);
    });
  }
  if (lines.length === 0) return "";
  return detailLines(lines, view).join("\n");
}

export function pct(share: number): string {
  return `${Math.round(share * 100)}%`;
}

/** 视图底部的动作栏:左右键在动作间轮换,没选中时按左落到最后一个。返回新选中的动作。 */
export function cycleAction(
  actions: readonly { title: string }[],
  current: string | undefined,
  forward: boolean,
): string | undefined {
  const index = actions.findIndex((a) => a.title === current);
  const next = forward
    ? (index + 1) % actions.length
    : index < 0
      ? actions.length - 1
      : (index + actions.length - 1) % actions.length;
  return actions[next]?.title;
}

/** 动作栏一行:选中的高亮,其余加方括号。 */
export function actionRow(actions: readonly { title: string }[], current: string | undefined) {
  return actions
    .map((a) =>
      a.title === current ? selectedText(`${G.cursor} ${a.title}`) : c.muted(`[${a.title}]`),
    )
    .join("  ");
}

/** 日志里的时刻(UTC)写成本机的“年-月-日 时:分”;读不出就原样。 */
export function localMinute(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** 家目录写成 ~,与 shell 提示符同一种写法。 */
export function homePath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}
