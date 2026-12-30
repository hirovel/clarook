// 呈现:UI 是事件流的订阅者。每条事件到屏幕的映射都在 render 里;历史回放与新事件走同一个函数。
// 对话流直印:用户、回复、调用、结果;记账不进正文,只在上下文发生了别的工具看不见的事时多一行说明。
// 这里还有流式回复与思考的增量绘制、折叠/展开两个显示开关;子 agent 块在 tui-child.ts。

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { estimateTokens } from "../src/context.js";
import { costOf, fmtCost, type Price } from "../src/cost.js";
import { type AgentEvent, isConversationRequest, isSideRequest } from "../src/events.js";
import { history } from "../src/history.js";
import { type ImageInput, imageSummary } from "../src/images.js";
import type { EventLog } from "../src/log.js";
import { compactionState, composeContext, type Message, requestMessages } from "../src/messages.js";
import type { GenerationUpdate } from "../src/provider.js";
import { bodyMessage, classifyError, type ErrorKind, hintFor } from "../src/providers/errors.js";
import { systemText } from "../src/system-prompt.js";
import { sameReplayShape } from "../src/tool-replay.js";
import { contentText } from "../src/tool-result.js";
import { sentAttachments } from "./attachments.js";
import {
  type CacheMiss,
  cacheMissAt,
  fmtIdle,
  LOW_HIT_RATE,
  missCause,
  missCauseText,
  sharpCacheDrop,
} from "./cache-cold.js";
import {
  type CallOutcome,
  cacheNote,
  callLine,
  changeNote,
  compactionDecisionText,
  errorCardLines,
  liveTail,
  predictedCache,
  resultLines,
  resultParts,
  resultView,
  summaryLine,
  thinkingReplayCounts,
  userLine,
} from "./cards.js";
import { renderExtEvent } from "./ext-events.js";
import { GuardedComponent, isExtensionComponent } from "./extension-component.js";
import { extensionView } from "./extension-ui.js";
import type { ExtensionComponent } from "./extension-ui-types.js";
import { GOAL_SOURCE } from "./goal.js";
import { compareInputs, requestSnapshot, unchangedTextPrefix } from "./input-comparison.js";
import { compactionChanges } from "./inspector-compactions.js";
import { fmtMs, fmtTok, modelOperationLabel, plural } from "./inspector-format.js";
import { keyLabel } from "./keybindings.js";
import { isLoopRun } from "./loop.js";
import { renderMermaidBlocks } from "./mermaid.js";
import { inkTail } from "./motion.js";
import { CODE_REVIEW_TYPE, REVIEW_SOURCE, reviewCard, reviewFeedback } from "./review.js";
import { runUsage } from "./task-view.js";
import { PROMPT_MARK } from "./terminal-extras.js";
import { c, G, highlightCode, markdownTheme } from "./theme.js";
import {
  TOOL_DISPLAY_FALLBACK,
  type ToolRenderer,
  type ToolRenderInput,
  ToolRenderRow,
  toolResultInput,
} from "./tool-renderers.js";
import { Block, hangLine } from "./tui-block.js";
import {
  type ChildMode,
  type OpenCall,
  type Prediction,
  PULSE_STEPS,
  type RequestState,
  type ResultRecord,
  type TuiContext,
} from "./tui-context.js";
import { Fold } from "./tui-fold.js";
import {
  appliedDiff,
  formatArgs,
  oneLine,
  plainDisplayText,
  said,
  toolCallDetail,
} from "./tui-format.js";
import { followRoute } from "./tui-route.js";
import { shellScope } from "./tui-shell.js";
import { cacheTtlMs } from "./tui-status.js";
import { autoFold, beginStep, refreshStep } from "./tui-steps.js";
import {
  type Component,
  Container,
  getCapabilities,
  Image,
  Markdown,
  openableLink,
  Spacer,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
} from "./ui/index.js";

/** 散文的最大行宽(列):再宽的屏幕上一行也不超过它,读起来不累;代码与工具输出不受它管。 */
export const PROSE_WIDTH = 96;
/** 正文列:标记列两格。 */
const CONTENT = "  ";

/** 通知可能因同步追加而倒序;视图只按已提交前缀消费,起点决定是否回放历史。 */
export function followHistory(
  log: EventLog,
  from: number,
  observe: (event: AgentEvent, index: number) => void,
): () => void {
  let next = from;
  const draw = (through: number, latest?: AgentEvent) => {
    while (next <= through) {
      // 绘制中也可能追加;先推进位置,重入时不再绘制同一事实。
      const index = next++;
      // 平时只差通知带来的这一条,不为它再借一份事件数组。
      observe(index === through && latest ? latest : (log.events[index] as AgentEvent), index);
    }
  };
  const off = log.subscribe((event, index) => draw(index, event));
  try {
    draw(log.events.length - 1);
  } catch (error) {
    off();
    throw error;
  }
  return off;
}

/** 工具结果按什么折。折叠只是显示状态,内容原封不动留在节点里。 */
const resultOptions = (ctx: TuiContext, fold: Fold, r: ResultRecord, written?: string) => ({
  folded: fold.folded,
  head: ctx.view.foldLines,
  view: resultView(ctx.view.results, r.name),
  ...(written && { written }),
});

/** 展开结果时超宽的行折下来读全;折起时仍截断。卡片节点用截断模式,所以展开态先按宽度折好。 */
function resultBlock(fold: Fold, text: (width: number) => string): Block {
  return new Block(
    (width) => {
      const body = text(width);
      return fold.folded
        ? body
        : body
            .split("\n")
            .flatMap((line) => hangLine(line, width))
            .join("\n");
    },
    { truncate: true },
  );
}

/** write 写下了什么:参数里的行数,新建的文件另说一句。找不到调用时不写,头里照旧数结果行。 */
function writtenSummary(
  events: readonly AgentEvent[],
  owner: number | undefined,
  callId: string,
): string | undefined {
  const message = owner === undefined ? undefined : events[owner];
  const call =
    message?.type === "assistant/message"
      ? message.toolCalls.find((tc) => tc.id === callId)
      : message?.type === "tool/call" && message.call.id === callId
        ? message.call
        : undefined;
  const content = (call?.args as { content?: unknown } | undefined)?.content;
  if (typeof content !== "string") return undefined;
  const body = content.replace(/\r?\n$/, "");
  const lines = body ? body.split("\n").length : 0;
  const created = events.some(
    (e) =>
      e.type === "ext/event" &&
      e.source === "files" &&
      e.kind === "change" &&
      e.payload.callId === callId &&
      e.payload.before === null,
  );
  return `${plural(lines, "line")} written${created ? " · new file" : ""}`;
}

/**
 * 回复里链接的去处:http、https、mailto、file 原样;其余当作文件路径,按会话目录解析,文件在才做成 file:// 链接。
 * 模型常写的行号后缀(a.ts:12、a.ts#L12)终端打不开,去掉后再找。不知道会话目录时不猜。
 */
export function replyLink(href: string, base: string | undefined): string | undefined {
  const direct = openableLink(href);
  if (direct) return direct;
  if (!base) return undefined;
  const path = href.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
  if (!path) return undefined;
  const absolute = resolve(base, path);
  return existsSync(absolute) ? pathToFileURL(absolute).href : undefined;
}

/** 回复的 Markdown:从正文列起,行宽封顶 PROSE_WIDTH。流式回复与回放都用它;setText 换正文。 */
export class ReplyMarkdown implements Component {
  private readonly md: Markdown;
  private source: string;
  /** 上次交给 Markdown 的图是按哪份正文和哪个宽度画的;都没变就不重画。 */
  private drawn: { source: string; width: number } | undefined;
  /** 最近一次到字的时刻:墨迹按它变干。 */
  private arrivedAt = Date.now();
  /** 正文还在到达:代码块着色可以接着上一帧的前缀算。到齐后关掉,最后一次整块重算。 */
  arriving = false;

  constructor(
    text = "",
    private readonly transform: (text: string) => string = (value) => value,
    /** 是否把 Mermaid 代码块画成字符图;流式期间可以关着,结束时再打开。 */
    public diagrams = false,
    /** 正文还在到达:最后一行的末尾几个字符画成未干的墨迹。结束时关掉。 */
    public fresh = false,
    /** 相对路径链接按这个目录解析;流式每帧重画,同一目标只查一次文件。 */
    linkBase?: string,
  ) {
    this.source = plainDisplayText(transform(text));
    const links = new Map<string, string | undefined>();
    const resolveLink = (href: string) => {
      if (!links.has(href)) links.set(href, replyLink(href, linkBase));
      return links.get(href);
    };
    this.md = new Markdown(
      this.source,
      0,
      0,
      {
        ...markdownTheme,
        resolveLink,
        highlightCode: (code, language) => highlightCode(code, language, this.arriving),
      },
      {
        color: c.text,
      },
    );
  }

  setText(text: string): void {
    this.arrivedAt = Date.now();
    this.source = plainDisplayText(this.transform(text));
    this.drawn = undefined;
    // 到齐后整篇重画一次:流式途中接着算的着色不留在定稿的行里。
    if (!this.arriving) this.md.invalidate();
    this.md.setText(this.source);
  }

  invalidate(): void {
    this.md.invalidate();
  }

  render(width: number): string[] {
    const inner = Math.max(10, Math.min(PROSE_WIDTH, width - 4));
    // 图要知道可用宽度,所以在这里换,不在 setText 里。
    if (this.diagrams && (this.drawn?.source !== this.source || this.drawn.width !== inner)) {
      this.drawn = { source: this.source, width: inner };
      this.md.setText(renderMermaidBlocks(this.source, inner));
    }
    const lines = this.md.render(inner);
    if (this.fresh) {
      let last = lines.length - 1;
      while (last >= 0 && stripTerminalSequences(lines[last] ?? "").trim() === "") last--;
      if (last >= 0) lines[last] = inkTail(lines[last] ?? "", Date.now() - this.arrivedAt);
    }
    return lines.map((l) => ` ${CONTENT}${l}`);
  }
}

/** Ctrl+O:父的工具结果折叠/展开;子 agent 块在 尾窗 → 全部 → 仅进度 间轮换。 */
export function toggleFold(ctx: TuiContext): void {
  const v = ctx.view;
  v.foldResults = !v.foldResults;
  for (const fold of v.folds) fold.reset();
  const order: ChildMode[] = ["tail", "all", "progress"];
  v.childMode = order[(order.indexOf(v.childMode) + 1) % order.length] as ChildMode;
  for (const view of ctx.children.views) view.refresh();
  const kids =
    ctx.children.views.length > 0
      ? `; sub-agents: ${v.childMode === "tail" ? "tail" : v.childMode === "all" ? "all" : "progress only"}`
      : "";
  ctx.note(
    c.subtle(
      `· tool results ${v.foldResults ? `folded (${keyLabel("app.tools.expand")} to unfold)` : "unfolded"}${kids}`,
    ),
  );
}

export function toggleReasoning(ctx: TuiContext): void {
  const v = ctx.view;
  v.showReasoning = !v.showReasoning;
  for (const r of v.reasoningNodes) r.node.setText(ctx.renderReasoning(r.text, r.kind));
  if (v.reasoningView) v.reasoningView.setText(ctx.renderReasoning(v.reasoningBuffer));
  ctx.note(
    c.subtle(
      v.showReasoning
        ? "· thinking expanded"
        : `· thinking collapsed to one line (${keyLabel("app.thinking.toggle")})`,
    ),
  );
}

/** 回复与思考共用合帧间隔(毫秒):约 30 帧,不在每个增量到达时处理累计全文。 */
const STREAM_FRAME_MS = 33;

/** 把攒着的增量落到屏幕上。 */
function flushStream(ctx: TuiContext): void {
  const v = ctx.view;
  if (v.streamTimer) clearTimeout(v.streamTimer);
  v.streamTimer = undefined;
  if (v.streaming) v.streaming.setText(v.streamBuffer);
  if (v.reasoningView) v.reasoningView.setText(ctx.renderReasoning(v.reasoningBuffer));
  for (const tool of v.toolStreams.values()) {
    tool.node.setText(
      c.subtle(
        `· generating ${plainDisplayText(tool.name || "tool")} · ${tool.bytes} bytes received`,
      ),
    );
  }
  ctx.tui.requestRender();
}

function clearToolStreams(ctx: TuiContext): void {
  for (const { node } of ctx.view.toolStreams.values()) ctx.transcript.removeChild(node);
  ctx.view.toolStreams.clear();
}

/** 执行中工具的实时尾窗:按调用 id 记住节点和挂载处,结果事实到达时摘掉。只是显示状态,不随会话保存。 */
const toolTails = new WeakMap<TuiContext, Map<string, { node: Block; parent: Container }>>();

function clearToolTail(ctx: TuiContext, callId?: string): void {
  const tails = toolTails.get(ctx);
  if (!tails) return;
  for (const [id, tail] of tails) {
    if (callId !== undefined && id !== callId) continue;
    tail.parent.removeChild(tail.node);
    tails.delete(id);
  }
}

function toolProgress(ctx: TuiContext, callId: string, text: string): void {
  let tails = toolTails.get(ctx);
  if (!tails) {
    tails = new Map();
    toolTails.set(ctx, tails);
  }
  let tail = tails.get(callId);
  if (!tail) {
    // 挂在自己那次调用的下面,正式结果随后落在同一位置;几个调用并行时各归各的。
    const parent = openCallOf(ctx, callId)?.box;
    tail = { node: new Block("", { truncate: true }), parent: parent ?? ctx.transcript };
    tails.set(callId, tail);
    tail.parent.addChild(tail.node);
  }
  tail.node.setText(liveTail(text));
  ctx.tui.requestRender();
}

/** 统一消费临时生成流;正式参数与执行资格仍只来自最终助手事实。 */
export function streamUpdate(ctx: TuiContext, update: GenerationUpdate): void {
  const v = ctx.view;
  switch (update.type) {
    case "attempt/start":
      // 下一次请求开始时不应还有执行中的工具;没等到结果事实的尾窗在这里收掉。
      clearToolTail(ctx);
      finishStream(ctx, { text: "", reasoning: "" });
      ctx.tui.requestRender();
      return;
    case "attempt/end":
      clearToolStreams(ctx);
      flushStream(ctx);
      return;
    case "text/delta":
      streamDelta(ctx, update.delta);
      return;
    case "reasoning/delta":
      streamReasoning(ctx, update.delta);
      return;
    case "tool/start": {
      const node = new Block("");
      v.toolStreams.set(update.index, { node, name: update.name, bytes: 0 });
      ctx.transcript.addChild(node);
      flushStream(ctx);
      return;
    }
    case "tool/delta":
    case "tool/end": {
      const tool = v.toolStreams.get(update.index);
      if (!tool) return;
      tool.name = update.name;
      tool.bytes =
        update.type === "tool/end"
          ? Buffer.byteLength(update.input)
          : tool.bytes + Buffer.byteLength(update.delta);
      if (!v.streamTimer) v.streamTimer = setTimeout(() => flushStream(ctx), STREAM_FRAME_MS);
      return;
    }
    case "tool/progress":
      toolProgress(ctx, update.callId, contentText(update.content, { images: true }));
      return;
  }
}

/** 流式回复正文:直接印,Markdown 照常渲染。增量按帧合并。 */
function streamDelta(ctx: TuiContext, d: string): void {
  const v = ctx.view;
  if (!v.streaming) {
    v.streaming = new ReplyMarkdown(
      "",
      ctx.deps.markdownTransform,
      (ctx.deps.mermaid ?? "streaming") === "streaming",
      (ctx.deps.animation ?? "smooth") === "smooth",
      ctx.cwd,
    );
    v.streaming.arriving = true;
    ctx.transcript.addChild(v.streaming);
    v.streamBuffer = d;
    flushStream(ctx);
    return;
  }
  v.streamBuffer += d;
  if (!v.streamTimer) v.streamTimer = setTimeout(() => flushStream(ctx), STREAM_FRAME_MS);
}

/** 推理内容不隐藏:thinking 模型的思考过程以淡字实时呈现。 */
function streamReasoning(ctx: TuiContext, d: string): void {
  const v = ctx.view;
  if (!v.reasoningView) {
    v.reasoningView = new Block("");
    ctx.transcript.addChild(v.reasoningView);
    v.reasoningBuffer = d;
    flushStream(ctx);
    return;
  }
  v.reasoningBuffer += d;
  if (!v.streamTimer) v.streamTimer = setTimeout(() => flushStream(ctx), STREAM_FRAME_MS);
}

/** 变更准备值才补一行;原模型调用仍保留在前面,不把准备解释成执行。 */
export function preparedLine(
  owner: AgentEvent | undefined,
  e: Extract<AgentEvent, { type: "tool/arguments" }>,
  cwd?: string,
): string | undefined {
  const call =
    owner?.type === "assistant/message"
      ? owner.toolCalls.find((call) => call.id === e.callId && call.name === e.name)
      : owner?.type === "tool/call" && owner.call.id === e.callId && owner.call.name === e.name
        ? owner.call
        : undefined;
  if (!call || JSON.stringify(call.args) === JSON.stringify(e.args)) return undefined;
  return c.subtle(
    `· prepared ${plainDisplayText(e.name)} ${formatArgs(e.args, { cwd })} · execution not implied`,
  );
}

// ---------- 主屏:一条事件一段屏幕 ----------

/** 终端有图片协议时把图片画进正文;没有时不加组件,文字摘要已经说明了图片。 */
function addImages(
  ctx: TuiContext,
  images: readonly ImageInput[] | undefined,
  parent: Container = ctx.transcript,
): void {
  if (!images?.length || !getCapabilities().images) return;
  for (const image of images)
    parent.addChild(
      new Image(
        image.data,
        image.mimeType,
        { fallbackColor: c.subtle },
        {
          maxWidthCells: ctx.deps.imageWidthCells ?? 60,
          ...(image.name && { filename: image.name }),
        },
      ),
    );
}

/** 折起时文件附件各占一行:原话在上,路径与行数在下;展开就是发出去的全文。 */
function foldedUser(text: string, sent: string): ((width: number) => string) | undefined {
  const found = sentAttachments(sent);
  if (!found) return undefined;
  return (width) => {
    // 每个文件占一行:放不下时截短路径,行数与按键留着。
    const files = found.files.map(({ name, content }) => {
      const body = content.replace(/\r?\n$/, "");
      const lines = body ? body.split("\n").length : 0;
      const facts = ` · ${plural(lines, "line")} · ${keyLabel("app.tools.expand")}`;
      const room = Math.max(1, width - 2 - visibleWidth(facts));
      return `  ${c.muted(truncateToWidth(oneLine(name), room))}${c.subtle(facts)}`;
    });
    const after = [found.rest, text.slice(sent.length + 1)].filter(Boolean).join("\n");
    return [
      userLine(found.text),
      ...files,
      ...(after ? [c.bold(c.text(plainDisplayText(after)))] : []),
    ].join("\n");
  };
}

/** sent:用户消息发出去的正文,里面可能有文件附件;text 另带图片摘要。 */
function renderUser(ctx: TuiContext, text: string, sent?: string): void {
  // 用户消息不属于任何一步:挂在根上,折叠永远不碰它。
  ctx.transcript = ctx.root;
  if (ctx.view.firstRun) {
    ctx.root.removeChild(ctx.view.firstRun);
    ctx.view.firstRun = undefined;
  }
  // 提示标记(OSC 133;A)贴在用户消息上:备用屏里 Ctrl+↑ / Ctrl+↓ 在提问之间跳。
  ctx.transcript.addChild(new Spacer(1));
  const folded = sent === undefined ? undefined : foldedUser(text, sent);
  const fold = folded === undefined ? undefined : new Fold(ctx);
  const node = new Block(
    fold && folded !== undefined
      ? (width) => PROMPT_MARK + (fold.folded ? folded(width) : userLine(text))
      : PROMPT_MARK + userLine(text),
  );
  fold?.add(node, 1, true);
  ctx.transcript.addChild(node);
  ctx.view.afterUser = true;
}

/** 成功与失败都结束同一段流式显示;失败只保留收到的文字,不合成会话事实。 */
function finishStream(
  ctx: TuiContext,
  e: Pick<
    Extract<AgentEvent, { type: "assistant/message" }>,
    "text" | "reasoning" | "reasoningKind"
  >,
  cwd?: string,
): void {
  clearToolStreams(ctx);
  const { view: v, transcript } = ctx;
  if (v.streamTimer) clearTimeout(v.streamTimer);
  v.streamTimer = undefined;
  if (v.reasoningView) {
    if (e.reasoning) {
      v.reasoningView.setText(ctx.renderReasoning(e.reasoning, e.reasoningKind));
      v.reasoningNodes.push({
        node: v.reasoningView,
        text: e.reasoning,
        ...(e.reasoningKind && { kind: e.reasoningKind }),
      });
    } else transcript.removeChild(v.reasoningView);
    v.reasoningView = undefined;
    v.reasoningBuffer = "";
  } else if (e.reasoning) {
    const node = new Block(ctx.renderReasoning(e.reasoning, e.reasoningKind));
    v.reasoningNodes.push({
      node,
      text: e.reasoning,
      ...(e.reasoningKind && { kind: e.reasoningKind }),
    });
    transcript.addChild(node);
  }
  if (v.streaming) {
    v.streaming.diagrams = (ctx.deps.mermaid ?? "streaming") !== "off";
    v.streaming.fresh = false;
    v.streaming.arriving = false;
    if (e.text) v.streaming.setText(e.text);
    else transcript.removeChild(v.streaming);
    v.streaming = undefined;
    v.streamBuffer = "";
  } else if (e.text) {
    transcript.addChild(
      new ReplyMarkdown(
        e.text,
        ctx.deps.markdownTransform,
        (ctx.deps.mermaid ?? "streaming") !== "off",
        false,
        cwd,
      ),
    );
  }
}

const toolKey = (event: number, callId: string) => JSON.stringify([event, callId]);

/** 还没有结果的那次调用。没写明是哪条回复的(旧日志、运行中的输出)取最近一条回复里的。 */
function openCallOf(ctx: TuiContext, callId: string, event?: number): OpenCall | undefined {
  const same = ctx.view.openCalls.filter((call) => call.callId === callId);
  const from = event ?? same.at(-1)?.event;
  return same.find((call) => call.event === from);
}

/** 画出一次调用。结果到了写回这一行,几个调用并行时每个结果都在自己的调用上。 */
function openCall(
  ctx: TuiContext,
  parent: Container,
  event: number,
  callId: string,
  line: (outcome?: CallOutcome) => string,
): OpenCall {
  const head = new Block(() => line());
  const fold = new Fold(ctx);
  fold.add(head, Number.POSITIVE_INFINITY);
  const box = new Container();
  box.addChild(head);
  parent.addChild(box);
  const call: OpenCall = {
    event,
    callId,
    box,
    fold,
    settle: (outcome) => head.setText(() => line(outcome())),
  };
  ctx.view.openCalls.push(call);
  return call;
}

function toolRenderRow(ctx: TuiContext, event: number, callId: string): ToolRenderRow {
  const key = toolKey(event, callId);
  let row = ctx.toolRenderRows.get(key);
  if (!row) {
    row = new ToolRenderRow(extensionView(ctx), ctx.cwd);
    ctx.toolRenderRows.set(key, row);
  }
  return row;
}

/** 一次请求所用模型的价格:与用量累计同一个键,当前模型再退回启动时带来的价格。 */
function requestPrice(
  ctx: TuiContext,
  request: Extract<AgentEvent, { type: "request" }>,
): Price | undefined {
  return (
    ctx.priceFor(request.provider ? `${request.provider}/${request.model}` : request.model) ??
    ctx.priceFor(request.model)
  );
}

function cacheMissLine(miss: CacheMiss): string {
  const parts = [
    `re-read ~${fmtTok(miss.tokens)} tokens${miss.cost !== undefined ? ` ≈ ${fmtCost(miss.cost)}` : ""}`,
    // 原因与状态栏同一句;过期的那句自带空闲时长。
    ...(miss.cause.kind === "provider" && miss.idleMs !== undefined
      ? [`idle ${fmtIdle(miss.idleMs)}`]
      : []),
    missCauseText(miss.cause),
  ];
  // 与状态栏同一个命中率;一半以上不叫未命中,只说部分没读到。
  const hit = `hit ${Math.round(miss.rate * 100)}%`;
  const head = miss.rate < LOW_HIT_RATE ? `Cache miss · ${hit}` : `Cache partly reused · ${hit}`;
  return `${c.notice(G.compact)} ${c.notice(`${head} · ${parts.join(" · ")}`)}`;
}

function renderAssistant(
  ctx: TuiContext,
  e: Extract<AgentEvent, { type: "assistant/message" }>,
  cwd: string | undefined,
  index: number,
): void {
  finishStream(ctx, e, cwd);
  const { view: v, transcript, req } = ctx;
  const step = ctx.steps.at(-1);
  // 没有工具调用的回复就是这一轮的答复;被截断或打断的也算,不自动折起。
  if (step && e.toolCalls.length === 0) step.answer = true;
  const previousUsage = v.lastUsage;
  v.lastUsage = e.usage;
  v.cacheCause = undefined;
  if (e.usage) {
    // 缓存命中明显低于预计才说一句;正常命中不出声。前缀没变却漏读了一大段时,换成带金额与空闲时长的那一行。
    const usage = e.usage;
    const index = req.lastTurnIndex;
    // 模型在画这条回复时记下,之后换了模型也不改历史里的原因;寿命要用到才查,绝大多数回复用不上。
    const { info } = ctx.model;
    const ttlMs = () => cacheTtlMs(ctx, info);
    const note = (prediction: Prediction | undefined) => {
      const request = ctx.log.at(index);
      const miss =
        prediction &&
        request?.type === "request" &&
        cacheMissAt(ctx.log.events, index, {
          keptPrefix: prediction.kept,
          price: requestPrice(ctx, request),
          ttlMs: ttlMs(),
        });
      return miss ? cacheMissLine(miss) : cacheNote(usage, prediction?.tokens);
    };
    const deferred = req.predictedAt.has(index) ? undefined : predictions.get(req)?.get(index);
    // 状态栏的原因:命中率掉到上一步一半以下才给,与 Cache miss 行同一个原因函数、同一份前缀比较;读到时才算,只算一次。
    if (sharpCacheDrop(previousUsage, usage)) {
      let text: string | undefined;
      v.cacheCause = () => {
        const prediction = deferred ? deferred() : req.predictedAt.get(index);
        text ??= missCauseText(
          missCause(ctx.log.events, index, {
            prefix: prediction && { kept: prediction.kept },
            ttlMs: ttlMs(),
          }),
        );
        return text;
      };
    }
    if (deferred) transcript.addChild(new Block(() => note(deferred()) ?? ""));
    else {
      const text = note(req.predictedAt.get(index));
      if (text) transcript.addChild(new Block(text));
    }
  }
  for (const tc of e.toolCalls) {
    // 折起的步到看见时才读内容。名字不是文字的记录在这里就报,不留到滚动时才出错。
    if (typeof tc?.name !== "string") throw new Error(`Invalid tool call in event ${index}`);
    const { box, fold } = openCall(ctx, transcript, index, tc.id, (outcome) =>
      callLine(tc.name, formatArgs(tc.args, { cwd }), outcome),
    );
    // edit/write 的改动内容直接可见:diff 从参数算出,不进日志。代码不折行,超宽截断。
    let detail = toolCallDetail(tc.name, tc.args);
    const renderer = ctx.deps.toolRenderers?.[tc.name];
    if (detail || renderer) {
      const input = Object.freeze({ phase: "call" as const, call: tc });
      const row = toolRenderRow(ctx, index, tc.id);
      const node = new Block(
        (width) => {
          const body =
            renderer && ctx.active()
              ? row.render(
                  renderer,
                  input,
                  Math.max(1, width - CONTENT.length),
                  !fold.folded || resultView(v.results, tc.name) === "all",
                  () => {
                    node.invalidate();
                    ctx.tui.requestRender();
                  },
                )
              : {};
          return [
            ...(body.lines ??
              (tc.name === "codemode"
                ? toolCallDetail(tc.name, tc.args, fold.folded ? "preview" : "full").split("\n")
                : detail
                  ? detail.split("\n")
                  : [])),
            ...(body.failed ? [c.subtle(TOOL_DISPLAY_FALLBACK)] : []),
          ]
            .map((line) => CONTENT + line)
            .join("\n");
        },
        { truncate: true },
      );
      fold.add(node);
      box.addChild(node);
      if (tc.name === "edit" && !renderer)
        v.pendingEdits.set(toolKey(index, tc.id), (diff) => {
          detail = appliedDiff(diff);
          node.invalidate();
        });
    }
    // task 调用行下面留一个槽,子 agent 开跑时把它的块挂进来。
    if (tc.name === "task") {
      const slot = new Container();
      ctx.children.slots.set(tc.id, slot);
      box.addChild(slot);
    }
  }
  if (e.stopReason === "aborted") ctx.note(c.subtle("— interrupted —"));
  if (e.stopReason === "length")
    ctx.note(
      c.danger(
        e.toolCalls.length > 0
          ? "· output truncated; tool calls were not executed; the model receives an error for each call"
          : "· response incomplete; output or context limit reached; stopped without automatic continuation",
      ),
    );
}

/** 脚本里的调用与模型操作画在发起它的那次调用下面;那次调用已经不在了就接在末尾。 */
const scriptBox = (ctx: TuiContext, from: { callEvent: number; callId: string }): Container =>
  openCallOf(ctx, from.callId, from.callEvent)?.box ?? ctx.transcript;

/** 写进文件的改动替掉调用下面的参数预览;失败、结果不明或太长没记的,预览留着。 */
function showAppliedEdit(ctx: TuiContext, e: Extract<AgentEvent, { type: "tool/result" }>): void {
  if (e.name !== "edit" || e.callEvent === undefined) return;
  const key = toolKey(e.callEvent, e.callId);
  const show = ctx.view.pendingEdits.get(key);
  ctx.view.pendingEdits.delete(key);
  const execution = ctx.log.at(e.executionEvent);
  if (!show || e.isError || execution?.type !== "tool/executed") return;
  const details = execution.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) return;
  if (typeof details.diff === "string") show(details.diff);
}

function renderToolResult(
  ctx: TuiContext,
  e: Extract<AgentEvent, { type: "tool/result" }>,
  index: number,
): void {
  clearToolTail(ctx, e.callId);
  showAppliedEdit(ctx, e);
  const open = openCallOf(ctx, e.callId, e.callEvent);
  if (open) ctx.view.openCalls = ctx.view.openCalls.filter((call) => call !== open);
  // 可见度按工具定(配置 results);Ctrl+O 切换折叠,内容仍在节点里。工具输出不折行,超宽截断。
  const renderer =
    !e.isError && e.outcome !== "unknown" ? ctx.deps.toolRenderers?.[e.name] : undefined;
  // 只缩短已核对run与原派发位置的后台启动ACK;控制操作和模型原文不改。
  const backgroundAck =
    !renderer &&
    !e.isError &&
    e.name === "task" &&
    e.callEvent !== undefined &&
    ctx.deps.tasks
      ?.runs()
      .some(
        (run) =>
          run.background &&
          ctx.deps.tasks
            ?.logFor(run.run)
            ?.events.some(
              (event) =>
                event.type === "task/start" &&
                event.run === run.run &&
                event.origin === e.callEvent &&
                event.callId === e.callId,
            ),
      );
  addResult(
    ctx,
    e,
    renderer
      ? {
          renderer,
          input: toolResultInput(ctx.log.events, index),
          row: toolRenderRow(
            ctx,
            e.callEvent ?? history(ctx.log.events, index + 1).callOwner(index) ?? index,
            e.callId,
          ),
        }
      : undefined,
    backgroundAck
      ? ["Background task started · /tasks"]
      : e.callEvent !== undefined &&
          ctx.log.at(e.callEvent)?.type === "tool/call" &&
          !e.isError &&
          e.outcome !== "unknown"
        ? []
        : undefined,
    e.name === "write" && !e.isError && e.outcome !== "unknown"
      ? writtenSummary(
          ctx.log.events,
          e.callEvent ?? history(ctx.log.events, index + 1).callOwner(index),
          e.callId,
        )
      : undefined,
    open,
  );
  if (typeof e.content !== "string")
    addImages(
      ctx,
      e.content.filter((block) => block.type === "image"),
      open?.box,
    );
  const child = ctx.children.views.find((v) => v.info.callId === e.callId && v.running);
  if (child && !child.info.background) child.finish();
}

function addResult(
  ctx: TuiContext,
  rec: ResultRecord,
  custom?: { renderer: ToolRenderer; input: ToolRenderInput; row: ToolRenderRow },
  collapsedBody?: readonly string[],
  written?: string,
  /** 这个结果的调用行还在屏幕上:记号与读数写回那一行,这里只画正文。 */
  call?: OpenCall,
): void {
  const fold = call?.fold ?? new Fold(ctx);
  call?.settle(() => resultParts(rec, resultOptions(ctx, fold, rec, written)));
  const node = resultBlock(fold, (width) => {
    const body =
      custom && ctx.active()
        ? custom.row.render(
            custom.renderer,
            custom.input,
            Math.max(1, width - CONTENT.length),
            !fold.folded || resultView(ctx.view.results, rec.name) === "all",
            () => {
              node.invalidate();
              ctx.tui.requestRender();
            },
          )
        : {};
    const options = resultOptions(ctx, fold, rec, written);
    const shown =
      body.lines ??
      (fold.folded && resultView(ctx.view.results, rec.name) !== "all" ? collapsedBody : undefined);
    return [
      ...(call ? resultParts(rec, options, shown).body : resultLines(rec, options, shown)),
      ...(body.failed ? [`${CONTENT}${c.subtle(TOOL_DISPLAY_FALLBACK)}`] : []),
    ].join("\n");
  });
  fold.add(node, call ? 0 : 1);
  (call?.box ?? ctx.transcript).addChild(node);
}

/**
 * 请求:开一步,投影出这次实际发出的消息(正常步 = 之前事件的投影;摘要请求 = 记录的 body),
 * 与上一次正常步比;有别的工具看不见的变化才印一行说明。全文永远在检视器。
 */
function renderRequest(
  ctx: TuiContext,
  e: Extract<AgentEvent, { type: "request" }>,
  index: number,
): void {
  // 说明行推迟到看见时才算;清单坏了在这里就报。
  if (!Array.isArray(e.tools)) throw new Error(`Invalid tool list in event ${index}`);
  const { log, agent, req } = ctx;
  req.count += 1;
  req.lastIndex = index;
  if (!req.providersAt.has(req.lastIndex)) req.providersAt.set(req.lastIndex, agent.provider);
  const actualProvider = req.providersAt.get(req.lastIndex) ?? agent.provider;
  // 账簿:这次请求是新的一步;更早的步按 foldSteps 折起。脉搏记下这次的占用比。
  const step = beginStep(ctx, req.count, req.lastIndex);
  autoFold(ctx);
  const threshold = e.threshold ?? ctx.threshold();
  if (e.estimatedTokens !== null)
    ctx.view.pulse.push(threshold > 0 ? e.estimatedTokens / threshold : 0);
  if (ctx.view.pulse.length > PULSE_STEPS) ctx.view.pulse.shift();
  const transcript = ctx.transcript;
  // 步与步之间一个空行;用户消息前面已经有了。
  if (!ctx.view.afterUser) transcript.addChild(new Spacer(1));
  ctx.view.afterUser = false;
  transcript.addChild(step.summary);
  // 投影与说明只读这次请求时的事件快照和当时的模型信息;推迟计算也得到同一结果。
  const events = log.events;
  const n = req.count;
  const previousIndex = req.lastTurnIndex;
  const previous = sentBefore(req);
  const limitSource = ctx.model.info.capabilitySource;
  const contextWindow = e.contextWindow ?? ctx.model.contextWindow;
  const input = once(() => {
    const comp = composeContext(events, index);
    // 普通请求的正文与来源来自同一次投影,不为两列各重建整段历史。
    const messages = e.body ? requestMessages(events, index) : comp.messages;
    return { comp, messages };
  });
  const note = once(() => {
    const { comp, messages } = input();
    const lastSent = previous();
    // 仅去签名 opaque 的实际输入仍与标准投影逐条同形,可沿用来源。
    const aligned = !e.body || sameReplayShape(messages, comp.messages);
    const provenance = aligned ? comp.provenance : undefined;
    const originalOpaque = provenance?.map(({ event }) => {
      const source = events[event];
      return source?.type === "assistant/message" ? source.opaque : undefined;
    });
    const previousNative = lastSent ? compactionState(events, previousIndex).native : undefined;
    return changeNote({
      n,
      request: e,
      messages,
      ...(lastSent && { previous: lastSent }),
      ...(lastSent && {
        comparison: compareInputs(
          requestSnapshot(events, previousIndex, {
            origin: "history-projection",
            messages: lastSent,
            ...(previousNative && { native: previousNative }),
          }),
          requestSnapshot(events, index, {
            origin: "history-projection",
            messages,
            ...(comp.native && (isConversationRequest(e) || e.operation === "compact")
              ? { native: comp.native }
              : {}),
          }),
        ),
      }),
      ...(provenance && { provenance }),
      ...(actualProvider.fields?.protocol.startsWith("anthropic") && {
        droppedThinking: thinkingReplayCounts(messages, e.model, originalOpaque).dropped,
      }),
      ...(limitSource && { limitSource }),
      contextWindow,
    });
  });
  const predicted = once((): Prediction => {
    const { messages } = input();
    const lastSent = previous();
    const keep = unchangedTextPrefix(lastSent, messages);
    return {
      tokens: predictedCache(lastSent, messages, keep),
      kept: lastSent !== undefined && keep === lastSent.length,
    };
  });
  const conversation = isConversationRequest(e);
  if (e.reason === "compaction") req.lastCompactionIndex = index;
  else if (conversation) req.lastTurnIndex = index;
  if (laterTurn(events, index)) {
    // 回放的旧步:之后还有正常请求,说明只在这一步展开时才算;后一步的比较基线也按需投影。
    transcript.addChild(new Block(() => note() ?? ""));
    deferredPredictions(req).set(index, predicted);
    if (conversation) pendingSent.set(req, () => input().messages);
    return;
  }
  const text = note();
  if (text) transcript.addChild(new Block(text));
  req.predictedAt.set(index, predicted());
  if (conversation) {
    req.lastSent = input().messages;
    pendingSent.delete(req);
  }
}

/** 回放中尚未投影的最近正常步;最后一个正常步总是立即投影并写回 lastSent。 */
const pendingSent = new WeakMap<RequestState, () => Message[]>();
/** 回放中尚未计算的预计相同前缀,回复的缓存说明展开时再取。 */
const predictions = new WeakMap<RequestState, Map<number, () => Prediction>>();

function deferredPredictions(req: RequestState): Map<number, () => Prediction> {
  const known = predictions.get(req);
  if (known) return known;
  const map = new Map<number, () => Prediction>();
  predictions.set(req, map);
  return map;
}

/** 比较基线在发出这次请求时固定;待投影的基线由它自己的快照算出。 */
function sentBefore(req: RequestState): () => Message[] | undefined {
  const pending = pendingSent.get(req);
  if (pending) return pending;
  const sent = req.lastSent;
  return () => sent;
}

/** 之后是否还有正常请求。只扫到下一个,整段回放合计线性。 */
function laterTurn(events: readonly AgentEvent[], index: number): boolean {
  for (let i = index + 1; i < events.length; i++) {
    const next = events[i];
    if (next?.type === "request" && isConversationRequest(next)) return true;
  }
  return false;
}

/** 只算一次;算完放开计算闭包,已展开的旧步不再拖住它的投影输入。 */
function once<T>(compute: () => T): () => T {
  let pending: (() => T) | undefined = compute;
  let value: T;
  return () => {
    if (pending) {
      value = pending();
      pending = undefined;
    }
    return value as T;
  };
}

/** “provider 状态码: 响应体”里取供应商原话,状态码留着;不是这个形状就原样。 */
function retryReason(error: string): string {
  const [, status, body] = /^provider (\d+): ([\s\S]+)$/.exec(error) ?? [];
  return status && body ? `${status} ${bodyMessage(body)}` : error;
}

function renderRequestError(
  ctx: TuiContext,
  e: Extract<AgentEvent, { type: "request/error" }>,
): void {
  clearToolStreams(ctx);
  if (ctx.view.streaming || ctx.view.reasoningView) {
    finishStream(ctx, { text: ctx.view.streamBuffer, reasoning: ctx.view.reasoningBuffer });
    ctx.transcript.addChild(
      new Block(c.notice("· Partial response · not added to model context · /inspect raw")),
    );
  }
  const { req, log } = ctx;
  const info = ctx.model.info;
  const request = log.at(req.lastIndex);
  const kind = (e.kind ?? classifyError(new Error(e.error))) as ErrorKind;
  // 用户按 Esc 停下的不是失败:不画失败卡片。
  if (kind === "aborted") {
    ctx.note(said(`request #${req.count} interrupted by you before it finished`));
    return;
  }
  const lines = errorCardLines(e, {
    n: req.count,
    providerName: info.providerName,
    ...(request?.type === "request" && { model: request.model }),
    hint: hintFor(kind, { providerName: info.providerName, model: info.model }),
  });
  ctx.transcript.addChild(new Block(lines.join("\n")));
}

/** 压缩前后两条比例放得下、不会折行的宽度:缩进 2、条 24、读数。 */
const BARS_WIDTH = 60;

function renderCompaction(
  ctx: TuiContext,
  e: Extract<AgentEvent, { type: "compaction" }>,
  index: number,
): void {
  const parts: string[] = [];
  if (e.native) parts.push(`native window ${e.native.output.length} items; context size unknown`);
  // 卡片说用户关心的三件事:替换了多少、花了多少、去哪里对照。策略名与事件下标在检视器里。
  if (e.summary !== undefined)
    parts.push(`summary replaces ${(e.coversUpTo ?? 1) - (e.coversFrom ?? 1)} earlier events`);
  if (e.cleared?.length) parts.push(`cleared ${e.cleared.length} tool results`);
  if (typeof e.tokensBefore === "number") parts.push(`≈${fmtTok(e.tokensBefore)} tok before`);
  const cost = e.usage
    ? `  summarizing used ${fmtTok(e.usage.inputTokens)}→${fmtTok(e.usage.outputTokens)} tok · ${fmtMs(e.latencyMs)}`
    : "";
  // 两条按同一比例画,都按文字估算;整个上下文的大小要等下一次请求才有实测。
  // 被替换的那段要重建一次上下文才量得出来,露出来时才做;所以行数固定。
  const { summary } = e;
  const bars = (summary: string) => (): string => {
    const before = compactionChanges(ctx.log.events, index).coveredTokens;
    const after = estimateTokens(summary);
    const cells = (n: number) =>
      "█".repeat(Math.max(1, Math.round((n / Math.max(before, after, 1)) * 24)));
    return `  ${c.subtle(cells(before))} ${c.muted(`≈${fmtTok(before)} replaced`)}\n  ${c.notice(cells(after))} ${c.muted(`≈${fmtTok(after)} summary`)}`;
  };
  ctx.note(
    `${c.notice(`≈ compacted: ${parts.join(", ")}`)}${c.subtle(`${cost}  /inspect compactions shows input and replacement`)}`,
  );
  if (summary !== undefined && !e.native)
    ctx.root.addChild(
      new Block(bars(summary), { rows: (width) => (width < BARS_WIDTH ? undefined : 2) }),
    );
}

function renderExtensionBody(
  ctx: TuiContext,
  renderer: (
    view: import("./extension-ui-types.js").MessageRenderContext,
  ) => ExtensionComponent | undefined,
  fallback: () => string[],
): void {
  let current: GuardedComponent | undefined;
  const state: Record<string, unknown> = Object.create(null);
  let alive = true;
  const resource = {
    dispose() {
      alive = false;
      current?.dispose();
      current = undefined;
    },
  };
  ctx.extensionComponents.add(resource);
  const fold = new Fold(ctx);
  const node = new Block((width) => {
    if (!alive || !ctx.active()) return fallback().join("\n");
    try {
      let owner: GuardedComponent | undefined;
      const value = renderer({
        ...extensionView(ctx),
        expanded: !fold.folded,
        state,
        lastComponent: current?.component,
        invalidate() {
          if (alive && owner && current === owner) {
            node.invalidate();
            ctx.tui.requestRender();
          }
        },
      });
      if (value === undefined) {
        current?.dispose();
        current = undefined;
        return fallback().join("\n");
      }
      if (!isExtensionComponent(value)) {
        if (value && typeof value === "object" && "then" in value)
          void Promise.resolve(value).catch(() => {});
        throw new Error("Message renderer must return a Component or undefined");
      }
      if (current?.component !== value) {
        current?.dispose();
        current = new GuardedComponent(value, () => {}, fallback);
      }
      owner = current;
      current.invalidate();
      return current.render(width).join("\n");
    } catch {
      current?.dispose();
      current = undefined;
      return fallback().join("\n");
    }
  });
  fold.add(node);
  ctx.transcript.addChild(node);
}

/** 这一轮里上一次自动压缩的尝试也是同样的“没有改动”。中间压成过、换了原因或来了新消息都不算重复。 */
function repeatedDecision(events: readonly AgentEvent[], index: number): boolean {
  const current = events[index];
  for (let i = index - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "user/message" || e?.type === "compaction") return false;
    if (e?.type !== "decision" || e.slot !== "compaction" || e.manual) continue;
    return (
      current?.type === "decision" &&
      current.slot === "compaction" &&
      e.reason === current.reason &&
      e.nothingOlder === current.nothingOlder &&
      e.error === current.error
    );
  }
  return false;
}

/** 一条事件 → 屏幕。历史回放与实时订阅都走这里。 */
export function render(ctx: TuiContext, e: AgentEvent, index: number, cwd?: string): void {
  switch (e.type) {
    case "usage": {
      // 保活的刷新是花了钱的请求,发生一次说一次。
      const price = ctx.priceFor(e.model);
      const cost = e.usage && price ? ` · ${fmtCost(costOf(e.usage, price))}` : "";
      ctx.transcript.addChild(
        new Block(c.subtle(`· cache warmed${e.note ? ` (${e.note})` : ""}${cost}`)),
      );
      break;
    }
    case "session/name":
      ctx.updateHeader();
      break;
    case "session/directory":
      // 目录一直写在页头;只有中途换了目录,才在对话里留一行说明从哪里开始换的。
      if (ctx.log.events.slice(0, index).some((event) => event.type === "session/directory"))
        ctx.note(said(`Session directory: ${plainDisplayText(e.cwd)}`));
      break;
    case "user/message":
      // 审查的反馈是注入给模型的,不是用户打的:全文已在上面的结论卡片里,这里只留一行说明去向。
      if (ctx.view.reviewFeedback !== undefined && e.text === ctx.view.reviewFeedback) {
        ctx.view.reviewFeedback = undefined;
        ctx.transcript = ctx.root;
        ctx.note(said("sent to the model as a message · the turn continues"));
        break;
      }
      // 循环到点发的消息:模型收到的是用户消息,屏幕上带编号画成一行自动消息,不画成用户输入。
      if (isLoopRun(ctx.log.events, index)) {
        ctx.transcript = ctx.root;
        ctx.note(c.notice(`· automated loop message · ${plainDisplayText(e.text)}`));
        break;
      }
      renderUser(ctx, [e.text, imageSummary(e.images)].filter(Boolean).join("\n"), e.text);
      addImages(ctx, e.images);
      break;
    case "custom/message": {
      if (!e.display) break;
      // 目标的续跑消息是评估之后自动发的,理由已在上面的评估行里:只留一行说明去向,不画成用户输入。
      if (e.source === GOAL_SOURCE) {
        ctx.transcript = ctx.root;
        ctx.note(said("automated goal message sent to the model · the next round starts"));
        break;
      }
      // /review 的发现:全文已在上面的卡片里,这里只留一行说明它进了对话、没有开新的一轮。
      if (e.source === REVIEW_SOURCE && e.customType === CODE_REVIEW_TYPE) {
        ctx.transcript = ctx.root;
        ctx.note(
          said("findings added to the conversation as an automated message · no turn started"),
        );
        break;
      }
      const renderer = ctx.deps.messageRenderers?.[e.customType];
      const fallback = () => [
        c.muted(plainDisplayText(e.customType)),
        ...[e.text, imageSummary(e.images)]
          .filter(Boolean)
          .join("\n")
          .split("\n")
          .map(plainDisplayText),
      ];
      // 它是路线上单独的一条,不属于哪一步:选路时要能单独收起。
      ctx.transcript = ctx.root;
      if (renderer) renderExtensionBody(ctx, (view) => renderer(e, view), fallback);
      else ctx.transcript.addChild(new Block(fallback().join("\n")));
      break;
    }
    case "task/report":
      ctx.transcript = ctx.root;
      ctx.note(said(`Background result · ${plainDisplayText(e.id)} · ${e.status}`));
      addResult(ctx, {
        name: "Background report",
        content: e.text,
        isError: e.status === "failed",
      });
      break;
    case "user/shell":
      ctx.transcript = ctx.root;
      ctx.view.afterUser = false;
      addResult(ctx, {
        name: `User shell · ${shellScope(e.excludeFromContext)}`,
        shell: true,
        content: e.content,
        isError: e.isError,
        ...(e.outcome && { outcome: e.outcome }),
        ...(e.durationMs !== undefined && { durationMs: e.durationMs }),
      });
      break;
    case "assistant/message":
      renderAssistant(ctx, e, cwd, index);
      break;
    case "tool/call":
      openCall(
        ctx,
        scriptBox(ctx, e.parent),
        index,
        e.call.id,
        (outcome) =>
          c.subtle("  ↳ ") +
          callLine(e.call.name, formatArgs(e.call.args, { cwd }), outcome) +
          c.subtle(` · ${keyLabel("app.tools.expand")} output`),
      );
      break;
    case "model/operation":
      scriptBox(ctx, e).addChild(
        new Block(
          c.subtle(
            `  ↳ ${modelOperationLabel(e.operation)} · ${plainDisplayText(`${e.provider}/${e.model}`)}`,
          ),
        ),
      );
      ctx.tui.requestRender();
      break;
    case "model/operation-end": {
      const request = ctx.log.at(e.request);
      if (request?.type !== "model/operation") break;
      const mark =
        e.status === "unknown"
          ? c.notice("?")
          : e.status === "error"
            ? c.danger(G.err)
            : c.muted(G.ok);
      scriptBox(ctx, request).addChild(
        new Block(
          `  ${mark} ${c.muted(`${modelOperationLabel(request.operation)} ${e.status} · ${plainDisplayText(request.model)}`)}${e.durationMs === undefined ? "" : c.subtle(` · ${fmtMs(e.durationMs)}`)}`,
        ),
      );
      ctx.tui.requestRender();
      break;
    }
    case "tool/arguments": {
      const line = preparedLine(ctx.log.at(e.callEvent), e, cwd);
      if (line) scriptBox(ctx, e).addChild(new Block(line));
      break;
    }
    case "tool/result":
      renderToolResult(ctx, e, index);
      break;
    case "request":
      // 旁问不开步,只占编号,与检视器的请求编号保持一致;它在 /btw 浮层与检视器里看。
      if (e.reason === "side") ctx.req.count += 1;
      else renderRequest(ctx, e, index);
      break;
    case "retry":
      // 旁问的重试与失败只在它的浮层与检视器那一行里,不画进主回合。
      if (isSideRequest(ctx.log.at(e.request))) break;
      ctx.transcript.addChild(
        new Block(
          c.subtle(
            `· retry ${e.attempt} in ${fmtMs(e.delayMs)}: ${summaryLine(plainDisplayText(retryReason(e.error)), 120)}`,
          ),
        ),
      );
      ctx.tui.requestRender();
      break;
    case "decision":
      if (e.slot === "termination")
        // 步数上限停下后再发一条就继续;花费上限(cli/parts.ts 的理由以 cost limit 开头)要先调高才发得出去,
        // 查不了用量的那种停止调高也没用,不给下一步。
        ctx.note(
          said(
            `stopped · ${plainDisplayText(e.reason)}${!e.reason.startsWith("cost limit") ? " · send to continue" : e.reason.includes("reached") ? " · raise maxCost to continue" : ""}`,
          ),
        );
      if (e.slot === "steering")
        ctx.note(c.subtle(`· steering: injected ${e.injected} (${e.boundary} boundary)`));
      if (e.slot === "execution")
        ctx.note(
          c.subtle(
            `· parallel: ${e.parallel} calls at once: ${plainDisplayText(e.tools.join(", "))}`,
          ),
        );
      if (e.slot === "plan")
        ctx.note(
          c.subtle(
            `· plan restated ${e.reason === "compacted" ? "after compaction" : `after ${e.steps} steps without an update`}`,
          ),
        );
      if (e.slot === "facts") ctx.note(c.subtle(`· ${e.note} changed; told the model`));
      if (e.slot === "compaction") {
        // 超过阈值而压不动时每一步都会再试一次:同一轮里同样的结果只写一行,每次都在 /inspect events 里。
        if (!e.manual && repeatedDecision(ctx.log.events, index)) break;
        ctx.note(c.notice(`· ${plainDisplayText(compactionDecisionText(e))}`));
      }
      break;
    case "request/error":
      if (isSideRequest(ctx.log.at(e.request))) break;
      renderRequestError(ctx, e);
      break;
    case "compaction":
      renderCompaction(ctx, e, index);
      break;
    case "context/edit":
      ctx.note(
        said(
          `edited event #${e.target}.${e.field}${e.field === "content" && e.block !== undefined ? `[${e.block}]` : ""} (${(e.field === "system" ? systemText(e.value) : e.value).length} chars)`,
        ) + c.subtle(`\n  original kept · ${keyLabel("app.context")} current context`),
      );
      break;
    case "context/drop": {
      const target = ctx.log.at(e.target);
      const results =
        target?.type === "assistant/message" && target.toolCalls.length > 0
          ? ` with its ${target.toolCalls.length} tool results`
          : "";
      ctx.note(
        said(`dropped event #${e.target}${results}`) +
          c.subtle(`\n  original kept · ${keyLabel("app.context")} current context`),
      );
      break;
    }
    case "context/select":
      followRoute(ctx, index);
      break;
    case "context/branch":
      finishStream(ctx, { text: "", reasoning: "" });
      followRoute(ctx, index);
      ctx.note(said("Conversation branch summary · route selected"));
      renderUser(ctx, e.summary);
      break;
    case "session/model":
      ctx.note(said(`model switched to ${e.model}`));
      break;
    case "session/slot":
      // 配置由宿主恢复,切换由命令应用;回放历史不能覆盖当前选定的组合。
      break;
    case "session/recovered":
      ctx.note(
        said(
          `recovered: dropped ${e.droppedBytes} bytes of a half-written line at the end of the log (the process died mid-write)`,
        ),
      );
      break;
    case "ext/event": {
      const renderer = ctx.deps.entryRenderers?.[e.kind];
      if (renderer) {
        renderExtensionBody(
          ctx,
          (view) => renderer(e, view),
          () => [
            plainDisplayText(`${e.source}: ${e.kind}`),
            plainDisplayText(JSON.stringify(e.payload)),
          ],
        );
        break;
      }
      if (e.source === "shell" && e.kind === "start") {
        renderUser(
          ctx,
          `User shell · ${shellScope(e.payload.excludeFromContext === true)}\n${e.payload.excludeFromContext ? "!!" : "!"}${String(e.payload.command)}\nCwd: ${String(e.payload.cwd)}`,
        );
        ctx.view.afterUser = false;
        break;
      }
      // 审查结论是一张卡片:标题一行,清单逐项在下面,与工具结果一样按设置折起。
      const card = e.kind === "verdict" || e.kind === "code-findings" ? reviewCard(e) : undefined;
      // 结论记着审查者是哪个子会话:末行写它这次运行的请求读数,与 /tasks、子卡片同一份。
      const reviewer =
        card && typeof e.payload.child === "string"
          ? ctx.deps.tasks
              ?.runs()
              .filter((run) => run.id === e.payload.child)
              .at(-1)
          : undefined;
      const spent = reviewer ? runUsage(ctx, reviewer) : "";
      // 标记跟着结论走:通过 ✓,有异议 ✗;不算工具错误,不带 error 字样。
      if (card?.rows.length) {
        const rec = {
          name: card.title,
          content: [
            {
              type: "text" as const,
              text: [...card.rows, ...(spent ? [`Reviewer: ${spent}`] : [])].join("\n"),
            },
          ],
          isError: false,
        };
        const fold = new Fold(ctx);
        const node = resultBlock(fold, () =>
          resultLines(rec, resultOptions(ctx, fold, rec))
            .join("\n")
            .replace(c.muted(G.ok), card.ok ? c.muted(G.ok) : c.danger(G.err)),
        );
        fold.add(node, 1);
        // 结论挂在根上,不属于哪一步:那一步折起之后,审查的结果仍然看得见。
        ctx.root.addChild(node);
        if (e.kind === "verdict" && e.payload.status === "objected" && !e.payload.held)
          ctx.view.reviewFeedback = reviewFeedback(String(e.payload.feedback));
        break;
      }
      const r = renderExtEvent(e);
      // 审查的开始行属于这一步,随它折起;其余说明照旧挂在根上。没审完的结论也写审查者花了多少。
      if (r && e.source === REVIEW_SOURCE && e.kind === "start")
        ctx.transcript.addChild(new Block(c[r.tone](plainDisplayText(r.text))));
      else if (r)
        ctx.note(c[r.tone](plainDisplayText(`${r.text}${spent ? ` · reviewer ${spent}` : ""}`)));
      break;
    }
    case "session/interrupt":
      clearToolStreams(ctx);
      break;
    case "session/start":
      break;
    case "session/exit":
      ctx.note(
        c.notice(
          `· force exit requested while ${e.phase === "cleanup" ? "releasing resources" : "stopping work"}. External work may continue.`,
        ),
      );
      break;
    case "tool/unresolved":
      ctx.note(
        c.notice(
          `· ${plainDisplayText(e.name)}: result unknown. Nothing was restarted. /session recovery shows details.`,
        ),
      );
      break;
  }
  const step = ctx.steps.at(-1);
  if (
    step?.folded &&
    (e.type === "assistant/message" ||
      e.type === "request/error" ||
      e.type === "compaction" ||
      e.type === "context/branch" ||
      e.type === "tool/result" ||
      e.type === "request/usage")
  )
    refreshStep(ctx, step);
  ctx.updateStatus();
}
