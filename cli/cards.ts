import { contentText } from "../src/tool-result.js";
import { actionKeys, joinPair, K, keyLabel, pairLabel } from "./keybindings.js";
// 主屏的文字:直印的对话流。原则是"安静的流,响的变化":用户消息、回复、调用、结果直接印,记账不进正文;
// 只有上下文发生了别的工具看不见的事(前缀被重算、压缩、消息被编辑、缓存命中率掉、窗口是假设值)才多出一行说明。
// 版式:两列标记列(› 用户,» 正在跑的调用,✓ ✗ 跑完的调用,· 思考与说明,≈ 上下文变化,✎ 编辑,≡ 折起的步),
// 正文从第 2 列起,续行缩到标记之后。不画框,不用竖线,没有标签词。
// 全部是纯函数,输入就是事件与投影。

import type { ResultView } from "../src/config.js";
import { messageTokens as estimateMessageTokens } from "../src/context.js";
import type { AgentEvent } from "../src/events.js";
import type { Message } from "../src/messages.js";
import { isAnthropicOpaque, toAnthropicWire } from "../src/providers/anthropic.js";
import { LOW_HIT_RATE } from "./cache-cold.js";
import {
  compareInputs,
  type InputComparison,
  textDifferenceLabel,
  unchangedTextPrefix,
} from "./input-comparison.js";
import { fmtMs, fmtTok, plural } from "./inspector-format.js";
import { c, G } from "./theme.js";
import { hangLine } from "./tui-block.js";
import { plainDisplayText } from "./tui-format.js";
import { sliceByColumn, visibleFormatChars, visibleWidth } from "./ui/index.js";

type RequestEvent = Extract<AgentEvent, { type: "request" }>;
type Usage = NonNullable<Extract<AgentEvent, { type: "assistant/message" }>["usage"]>;

/** 数量加名词,1 用单数。界面里的计数都走它。 */

export function compactionDecisionText(
  e: Extract<AgentEvent, { type: "decision"; slot: "compaction" }>,
): string {
  const reason = {
    "no-result": e.nothingOlder
      ? "nothing is older than the recent history kept · /settings preservation"
      : "strategy returned no change",
    "no-gain": "candidate did not reduce text",
    "input-changed": "summary input changed while waiting",
    "still-over":
      "the last summary freed too little: the system prompt, tools and recent history nearly fill the threshold. The next one waits for more history · /settings preservation",
    failed: `post-turn summary failed${e.error ? `: ${e.error}` : ""}`,
  }[e.reason];
  return `compact unchanged: ${reason} · ${e.images ? `images kept, visual tokens unknown · ${keyLabel("app.context")} edit` : "context kept"}`;
}

/** 旧图不再发送的说明:为什么、几张、原图在哪。 */
export function imagesDecisionText(
  e: Extract<AgentEvent, { type: "decision"; slot: "images" }>,
): string {
  const count = e.omitted === 1 ? "the oldest image is" : `the ${e.omitted} oldest images are`;
  return `${e.rejected ? "the provider rejected the request as too large" : "images take too much of the request"}: ${count} no longer sent · the session keeps the original${e.omitted === 1 ? "" : "s"}`;
}

/** 运行中输出的实时尾窗:只留最后几行,淡色缩进。用户命令与执行中的工具共用,结束后由正式结果替换。 */
export function liveTail(text: string): string {
  return c.muted(
    plainDisplayText(text)
      .split("\n")
      .slice(-5)
      .map((line) => `  ${line}`)
      .join("\n"),
  );
}

/**
 * 一行摘要:首个非空行去掉首尾空白,超过 max 列时截到 max 列再加省略号。
 * 按字素与显示宽度截:不切开表情的代理对,中文一字两列。原样取首行用 inspector-format 的 firstLine。
 * 来源是模型、工具或 MCP 的文字,先去掉终端控制序列:摘要只是纯文本,不带链接与样式。
 */
export function summaryLine(s: string, max = 60): string {
  const l =
    plainDisplayText(s)
      .split("\n")
      .find((x) => x.trim())
      ?.trim() ?? "";
  return visibleWidth(l) <= max ? l : `${sliceByColumn(l, 0, max, true)}…`;
}

// 消息对象在一次投影里是固定的,复用原有的 token 估算。
const tokenMemo = new WeakMap<Message, number>();

function messageTokens(m: Message): number {
  const hit = tokenMemo.get(m);
  if (hit !== undefined) return hit;
  const n = estimateMessageTokens(m);
  tokenMemo.set(m, n);
  return n;
}

function tokensOf(messages: Message[], upTo = messages.length): number {
  let s = 0;
  for (let i = 0; i < upTo && i < messages.length; i++) s += messageTokens(messages[i] as Message);
  return s;
}

/** 相同消息前缀的粗估 token;可与缓存实测并列查看,不能作为命中上限。 */
export function predictedCache(
  previous: Message[] | undefined,
  messages: Message[],
  keep = unchangedTextPrefix(previous, messages),
): number {
  return tokensOf(messages, keep);
}

type MessageState = "same" | "new" | "edited" | "summary" | "cleared";

/** 每条消息相对上一次请求的状态与编号(有来历时是事件号,否则是投影序号)。 */
export type MessageMark = { idx: number; state: MessageState };

/** 前缀相同就是 same;之后按来历判摘要、清除、编辑,其余是新增。 */
export function messageMarks(
  messages: Message[],
  previous: Message[] | undefined,
  provenance?: { event: number; stages: string[] }[],
  keep = unchangedTextPrefix(previous, messages),
): MessageMark[] {
  return messages.map((m, i) => {
    const stages = provenance?.[i]?.stages ?? [];
    let state: MessageState = "new";
    if (i < keep) state = "same";
    else if (stages.some((s) => s.startsWith("summary"))) state = "summary";
    else if (stages.includes("cleared")) state = "cleared";
    else if (stages.some((s) => s.startsWith("edited")) || m.edited) state = "edited";
    return { idx: provenance?.[i]?.event ?? i + 1, state };
  });
}

/** 用户消息:› 起头,正文加粗;续行缩到 › 之后。 */
export function userLine(text: string): string {
  return `${c.accent(G.you)} ${c.bold(c.text(plainDisplayText(text)))}`;
}

export type ChangeInput = {
  n: number;
  request: RequestEvent;
  /** 这次实际发出的消息。 */
  messages: Message[];
  /** 每条消息的来历(来源事件号与阶段);摘要请求的正文没有。 */
  provenance?: { event: number; stages: string[] }[];
  /** 上一次正常步发出的消息;没有就是第一次。 */
  previous?: Message[];
  /** 调用方已有的文档、工具与请求边界证据;不为显示准备下一次请求。 */
  comparison?: InputComparison;
  /** 实际输入省略的 thinking/redacted 块数,由来源与适配器结果派生。 */
  droppedThinking?: number;
  /** 窗口数据的出处(config / models.dev / assumed)。 */
  limitSource?: string;
  contextWindow?: number;
};

/** 展示只数实际回传块;签名资格由适配器决定,不在界面复制边界规则。 */
export function thinkingReplayCounts(
  messages: Message[],
  model: string,
  originalOpaque?: readonly unknown[],
): { kept: number; dropped: number } {
  const source = messages.reduce((total, message, i) => {
    const opaque =
      originalOpaque?.[i] ?? (message.role === "assistant" ? message.opaque : undefined);
    return (
      total +
      (message.role === "assistant" && isAnthropicOpaque(opaque) && opaque.model === model
        ? opaque.blocks.filter((b) => b.type === "thinking" || b.type === "redacted_thinking")
            .length
        : 0)
    );
  }, 0);
  const kept = toAnthropicWire(messages, { model }).messages.reduce(
    (total, message) =>
      total +
      message.content.filter(
        (block) => block.type === "thinking" || block.type === "redacted_thinking",
      ).length,
    0,
  );
  return { kept, dropped: Math.max(0, source - kept) };
}

/**
 * 变化说明:一次请求相对上一次,有没有别的工具看不见的事。有就是一行(或两行),没有就不印。
 * 印的情形:摘要请求、溢出重试、消息被编辑、上下文被压缩、前缀被重算、思考块被丢弃、第一次请求时窗口是假设值。
 * 每次都印的东西不是信息,是噪声;正常追加一条用户消息不算变化。
 */
export function changeNote(input: ChangeInput): string | undefined {
  const { request: r, messages } = input;
  const note = (sign: string, head: string, tail?: string) =>
    `${sign} ${head}${tail ? `  ${c.subtle(tail)}` : ""}`;
  if (r.reason === "branch-summary")
    return note(
      c.muted(G.note),
      c.subtle(
        `branch summary request · ${plural(messages.length, "message")} · ≈${fmtTok(tokensOf(messages))} tok`,
      ),
      "departing route only; target changes after success",
    );
  if (r.reason === "compaction")
    return note(
      c.notice(G.compact),
      c.subtle(
        r.operation === "compact"
          ? `native compaction request · ${plural(messages.length, "readable message")} · ${r.estimatedTokens === null ? "context size unknown" : `≈${fmtTok(r.estimatedTokens)} tok`}`
          : `summary request · ${plural(messages.length, "message")} · ≈${fmtTok(tokensOf(messages))} tok`,
      ),
    );
  if (r.reason === "overflow-retry")
    return note(
      c.notice(G.compact),
      c.subtle("overflow retry · the context was trimmed and sent again"),
    );
  const lines: string[] = [];
  if (input.n === 1 && input.limitSource === "assumed")
    lines.push(
      note(
        c.danger(G.ask),
        c.subtle(
          `context window assumed ${fmtTok(input.contextWindow ?? 0)} · set contextWindow in the config to be sure`,
        ),
      ),
    );
  if (!input.previous) return lines[0];
  const comparison =
    input.comparison ??
    compareInputs(
      { origin: "history-projection", messages: input.previous },
      { origin: "history-projection", messages },
    );
  const keep = comparison.text.sameMessages;
  const marks = messageMarks(messages, input.previous, input.provenance, keep);
  const count = (s: MessageState) => marks.filter((m) => m.state === s);
  const edited = count("edited");
  const summary = count("summary");
  const cleared = count("cleared");
  const parts: string[] = [];
  if (edited.length > 0)
    parts.push(`${edited.length} edited (${edited.map((m) => `#${m.idx}`).join(", ")})`);
  if (summary.length > 0 || cleared.length > 0)
    parts.push(
      `compacted · ${summary.length} summary${cleared.length > 0 ? ` · ${cleared.length} cleared` : ""}`,
    );
  // 前缀断了:上次发过的某条消息变了或没了,而上面两种来历都解释不了。
  if (keep < input.previous.length && parts.length === 0)
    parts.push(`prefix recomputed from #${marks[keep]?.idx ?? keep + 1}`);
  if (comparison.document.status === "changed")
    parts.push(`document: ${comparison.document.sections.join(", ") || "structure"} changed`);
  if (comparison.text.first)
    parts.push(
      `${messages[keep]?.role ?? "message"} text: ${textDifferenceLabel(comparison.text.first)}`,
    );
  if (comparison.tools === "changed") parts.push("tool definitions changed");
  if (comparison.model === "changed") parts.push("model changed");
  if (comparison.providerState === "changed")
    parts.push("replay state changed · wire impact is provider-dependent");
  // 已省略的旧块会留在来源记录里;稳定追加时不重复报告同一变化。
  const thinking =
    keep < input.previous.length || comparison.providerState === "changed"
      ? (input.droppedThinking ?? 0)
      : 0;
  if (thinking > 0) parts.push(`${plural(thinking, "thinking block")} dropped`);
  if (parts.length === 0) return lines[0];
  const recomputed = messages.length - keep;
  lines.push(
    note(
      edited.length > 0 ? c.notice(G.edited) : c.notice(G.compact),
      c.notice(parts.join(" · ")),
      `→ ${recomputed} after prefix · unchanged ≈${fmtTok(tokensOf(messages, keep))} tok · ${keyLabel("app.context")}`,
    ),
  );
  return lines.join("\n");
}

/** 供应商通常不缓存太短的前缀;预计命中不到这个数就不评判命中率。 */
const CACHE_MIN_TOKENS = 1024;

/**
 * 缓存说明:实测命中率明显低于预计时印一行;正常时不印。
 * 相同正文也不能证明命中;配置、协议、断点、缓存寿命和供应商条件均可能影响结果。
 */
export function cacheNote(u: Usage, predicted: number | undefined): string | undefined {
  if (u.cacheReadTokens === undefined || u.inputTokens <= 0) return undefined;
  if (predicted === undefined || predicted < CACHE_MIN_TOKENS) return undefined;
  const ratio = u.cacheReadTokens / u.inputTokens;
  if (ratio >= LOW_HIT_RATE) return undefined;
  return `${c.notice(G.compact)} ${c.subtle(
    `cache hit ${Math.round(ratio * 100)}% · ${fmtTok(u.cacheReadTokens)} of ${fmtTok(u.inputTokens)} tok · unchanged text ≈${fmtTok(predicted)} tok · text estimates do not predict cache hits`,
  )}`;
}

/** 思考块的种类说明:全文与摘要必须让人一眼分清,这决定了它能不能被编辑来引导模型。 */
function thinkingKind(kind: "full" | "summary" | undefined): string {
  if (kind === "summary")
    return "summary · the model reads the opaque block, editing this has no effect";
  if (kind === "full") return "full · echoed back next turn · editable with /edit N reasoning";
  return "kind unknown";
}

/** 思考:缺省一行淡斜体首句,多于一行或被截断时带 (N lines · 展开键);按 app.thinking.toggle 展开成全文。 */
export function thinkingLines(
  text: string,
  kind: "full" | "summary" | undefined,
  expanded: boolean,
  width = 80,
): string[] {
  const body = plainDisplayText(text).trim();
  const all = body ? body.split("\n") : [];
  const sign = c.subtle(G.note);
  if (!expanded) {
    const first = summaryLine(body, width);
    const more =
      all.length > 1 || first.endsWith("…")
        ? `  ${c.subtle(`(${plural(all.length, "line")} · ${keyLabel("app.thinking.toggle")})`)}`
        : "";
    return [`${sign} ${c.subtle(c.italic(first))}${more}`];
  }
  return [
    `${sign} ${c.subtle(`(${thinkingKind(kind)})`)}`,
    ...all.map((l) => `  ${c.subtle(c.italic(l))}`),
  ];
}

/** 一次调用的结果写在调用行上的部分:换掉 » 的记号,与接在参数后面的行数、耗时。 */
export type CallOutcome = { mark: string; meta: string };

/** 调用行:» 是主色,名字加粗,参数次要色;有了结果,同一行换记号、行尾写行数与耗时。参数里的换行缩到正文列,不能冒充另一次调用。 */
export function callLine(name: string, args: string, done?: CallOutcome): string {
  return `${done?.mark ?? c.accent(G.call)} ${c.bold(c.text(visibleFormatChars(plainDisplayText(name))))}  ${c.muted(args.replace(/\n/g, "\n  "))}${done ? `  ${done.meta}` : ""}`;
}

/** 缺省的结果可见度:模型读过的原文不必再看(read/edit/write/glob/grep 只报行数),命令看尾部,其余看头部。 */
export const DEFAULT_RESULT_VIEWS: Record<string, ResultView> = {
  read: "count",
  edit: "count",
  write: "count",
  glob: "count",
  grep: "count",
  bash: "tail",
};

export function resultView(views: Record<string, ResultView>, name: string): ResultView {
  return views[name] ?? "head";
}

/** 出错的结果至少给这么多行:错误必须看得见。 */
const ERROR_LINES = 20;

/** shell:这是一条命令的结果。用户自己敲的命令没有工具名,由调用方写明。 */
type ResultFacts = Pick<
  Extract<AgentEvent, { type: "tool/result" }>,
  "name" | "content" | "isError" | "durationMs" | "outcome"
> & { shell?: true };

const SHELL_TOOLS = new Set(["bash", "powershell"]);
/** 命令正文末尾的退出码:工具与用户命令各一种写法(cli/tools/bash.ts)。命令自己也可能打出同样的字,取最后一处。 */
const EXIT_CODE = /^(?:command exited with code|\[Exit code:) (-?\d+(?: \(\w+\))?)/gm;

/** 没有调用行可以接的结果(审查结论、后台报告、用户 shell、任务日志):自己写一行记号与名字。 */
export function resultLines(
  r: ResultFacts,
  opts: { folded: boolean; head: number; view: ResultView; written?: string },
  customBody?: readonly string[],
): string[] {
  const { mark, meta, body } = resultParts(r, opts, customBody);
  return [`${mark} ${c.muted(plainDisplayText(r.name))}  ${meta}`, ...body];
}

/**
 * 工具结果:状态、行数与耗时独立于正文折叠,未知结果也能展开完整原因。
 * 折叠按可见度:count 没有正文;head 前 N 行;tail 后 N 行;all 全部。异常结果不按 count 折:
 * 命令的错误写在末尾,取尾;别的工具把错误写在开头,取头。
 */
export function resultParts(
  r: ResultFacts,
  opts: { folded: boolean; head: number; view: ResultView; written?: string },
  customBody?: readonly string[],
): CallOutcome & { body: string[] } {
  const unknown = r.outcome === "unknown";
  const abnormal = r.isError || unknown;
  // 静成功、响失败:✓ 是次要色,只有 ✗ 用朱。
  const mark = unknown ? c.notice("?") : r.isError ? c.danger(G.err) : c.muted(G.ok);
  const trimmed = plainDisplayText(contentText(r.content, { images: true })).trim();
  const recorded = trimmed ? trimmed.split("\n") : [];
  const all = customBody ?? recorded;
  const shell = r.shell || SHELL_TOOLS.has(r.name);
  const exit = r.isError && shell ? [...trimmed.matchAll(EXIT_CODE)].at(-1)?.[1] : undefined;
  const facts = [
    ...(unknown ? ["result unknown"] : []),
    // 写文件的结果正文是一句回执;头里写写下了什么,与 /diff 同一种量。
    opts.written ?? (recorded.length > 0 ? plural(recorded.length, "line") : "no output"),
    ...(r.durationMs !== undefined ? [fmtMs(r.durationMs)] : []),
    ...(r.isError && !unknown ? [exit ? `exit ${exit}` : "error"] : []),
  ];
  const meta = (unknown ? c.notice : c.subtle)(facts.join(" · "));
  const lines = unknown
    ? [`  ${c.notice("/session recovery")} ${c.muted("· reason and original arguments")}`]
    : [];
  const done = { mark, meta, body: lines };
  if (all.length === 0) return done;
  const tone = abnormal ? c.muted : c.subtle;
  const body = (l: string) => `  ${customBody ? l : tone(l)}`;
  const more = (n: number, where: string) =>
    `  ${c.muted(`… +${plural(n, "line")}${where} · ${keyLabel("app.tools.expand")}`)}`;
  const view = abnormal ? (shell ? "tail" : "head") : opts.view;
  const head = abnormal ? Math.max(opts.head, ERROR_LINES) : opts.head;
  const limit = view === "count" ? 0 : head;
  if (!opts.folded || view === "all" || all.length <= limit) {
    lines.push(...all.map(body));
    return done;
  }
  if (view === "count") return done;
  if (view === "tail") {
    // 结果不明的命令,第一行写的是原因(超时、被中断),后面才是输出:只取尾会丢掉原因。
    const reason = unknown ? 1 : 0;
    lines.push(...all.slice(0, reason).map(body));
    lines.push(more(all.length - head, reason ? "" : " above"));
    lines.push(...all.slice(reason - head).map(body));
  } else {
    lines.push(...all.slice(0, head).map(body));
    lines.push(more(all.length - head, ""));
  }
  return done;
}

type RequestErrorEvent = Extract<AgentEvent, { type: "request/error" }>;

/**
 * 请求失败:四行。分类与状态码、错误原文、下一步、原始响应查看入口。
 */
export function errorCardLines(
  e: RequestErrorEvent,
  ctx: { n: number; providerName?: string; model?: string; hint: string },
): string[] {
  const kind = e.kind ?? "unknown";
  const status = e.status !== undefined ? ` · HTTP ${e.status}` : "";
  return [
    `${c.danger(G.err)} ${c.bold(c.danger(`request #${ctx.n} failed`))}  ${c.muted(`${kind}${status}`)}`,
    `  ${c.text(plainDisplayText(e.provider ?? summaryLine(e.error, 120)))}`,
    `  ${c.muted("next")}  ${c.text(ctx.hint)}`,
    `  ${c.subtle(
      e.body
        ? `${e.body.length} chars of response body saved · /inspect raw ${ctx.n}`
        : `response details · /inspect raw ${ctx.n}`,
    )}`,
  ];
}

/**
 * 首屏:新用户输入任何东西之前看到的。两行,像输入框的占位符;第二行是看请求与改上下文的两个键,
 * 其余说明都在 ? 与 /help 后面。每行在 80 列内。
 */
export function firstRunLines(): string[] {
  return [
    c.subtle("Ask anything · @path attaches a file · /settings sets up the agent · /help"),
    c.subtle(
      `${keyLabel("app.inspector")} shows what was sent · ${keyLabel("app.context")} edits what goes next · ${keyLabel("app.palette")} palette`,
    ),
  ];
}

/** 论点两句:/help 的开头。 */
export function thesisLines(): string[] {
  return [
    c.muted("Messages, tool results and edits go into one log; edits keep the original."),
    c.muted("Each request is built from that log. Not every interface action is saved."),
  ];
}

/**
 * 在用户消息间跳转的键。缺省第一个键 Ctrl+Shift+↑ 常被终端自己用掉,动作有两个键时写第二个,
 * 与粘贴图片的提示同一规则;只有一个键时写它。
 */
function promptJumpLabel(): string {
  const label = (action: "tui.altScreen.previousPrompt" | "tui.altScreen.nextPrompt") =>
    keyLabel(action, actionKeys(action).length > 1 ? 1 : 0);
  return joinPair(label("tui.altScreen.previousPrompt"), label("tui.altScreen.nextPrompt"), " ");
}

/** 命令面板的快捷键说明。 */
export function shortcutLines(width = Number.POSITIVE_INFINITY): string[] {
  const k = (key: string, what: string) => ({ key, what });
  const rows = [
    k(K.submit, "send; while running, add to the current turn"),
    k(keyLabel("app.message.followUp"), "follow-up after the current turn"),
    k(keyLabel("tui.input.newLine"), "new line"),
    k(
      actionKeys("app.clipboard.pasteImage").length > 1
        ? keyLabel("app.clipboard.pasteImage", 1)
        : keyLabel("app.clipboard.pasteImage"),
      actionKeys("app.clipboard.pasteImage").length > 1
        ? `paste clipboard image; ${keyLabel("app.clipboard.pasteImage")} if terminal forwards it`
        : "paste clipboard image",
    ),
    k(keyLabel("app.images"), "inspect or remove draft images"),
    k(keyLabel("app.interrupt"), "close view / return live / interrupt"),
    k(`${K.move} / ${K.enter}`, "select and confirm menu actions; numbers select only"),
    k(K.sides, "select settings actions or inspector sessions and sections"),
    k(keyLabel("app.palette"), "search commands, models, skills and templates"),
    k(
      pairLabel("tui.altScreen.pageUp", "tui.altScreen.pageDown", " "),
      "page through transcript in fullscreen mode",
    ),
    k(
      pairLabel("app.request.previous", "app.request.next", " "),
      `select request · ${K.submit} folds or unfolds`,
    ),
    k(promptJumpLabel(), "jump between user prompts"),
    k(keyLabel("app.editor.external"), "edit draft in external editor"),
    k(keyLabel("app.context"), "context workbench · inspect or edit messages"),
    k(
      keyLabel("app.inspector"),
      `selected request's received content, or request list · ${K.tab} switches views`,
    ),
    k(keyLabel("app.tools.expand"), "fold results · cycle sub-agent views"),
    k(keyLabel("app.thinking.toggle"), "expand or collapse thinking"),
    ...(process.platform === "win32"
      ? []
      : [k(keyLabel("app.suspend"), "suspend to the shell · fg resumes")]),
    k(
      keyLabel("app.quit"),
      `clear the draft (${keyLabel("tui.editor.undo")} brings it back) · confirm exit when empty`,
    ),
    k("@path", "attach a file to the message"),
    k("/help", "all commands"),
  ];
  // 说明自成一列,折行回到这一列。
  const column = Math.max(...rows.map(({ key }) => visibleWidth(key))) + 2;
  return rows.flatMap(({ key, what }) =>
    hangLine(
      `${c.text(key)}${" ".repeat(column - visibleWidth(key))}${c.muted(what)}`,
      width,
      column,
    ),
  );
}
