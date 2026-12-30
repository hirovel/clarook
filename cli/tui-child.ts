// 子 agent 块:对话里一张子卡片跟随子会话的日志,事件按主屏同一套记号画成行。从 tui-render.ts 搬出。

import type { AgentEvent } from "../src/events.js";
import { imageSummary } from "../src/images.js";
import { errorMessage } from "../src/providers/errors.js";
import {
  type ChildIdentity,
  type ChildInfo,
  childIdentity,
  isActiveTask,
  isUserNote,
} from "../src/subagent.js";
import { contentText } from "../src/tool-result.js";
import { callLine } from "./cards.js";
import { fmtMs, fmtTok, imageSlots, plural } from "./inspector-format.js";
import { keyLabel } from "./keybindings.js";
import { runUsage, subName } from "./task-view.js";
import { c, G } from "./theme.js";
import { Block } from "./tui-block.js";
import { CHILD_TAIL, guide, type TuiContext } from "./tui-context.js";
import { formatArgs, plainDisplayText } from "./tui-format.js";
import { followHistory, preparedLine } from "./tui-render.js";
import { shellScope } from "./tui-shell.js";
import { Container, expandImageSlots } from "./ui/index.js";

// ---------- 子 agent 视图 ----------

export class ChildView {
  readonly block = new Container();
  private readonly progress = new Block("");
  private readonly body = new Block("");
  private readonly lines: string[] = [];
  /** 最后一行是哪次调用;别的内容接上来就清掉。 */
  private lastCall: { id: string; name: string; args: string } | undefined;
  /** 图片占位行,键是它接在第几行文字之后。单独存:尾窗与行数只算文字,只有展开时才插进正文。 */
  private readonly slots = new Map<number, string[]>();
  private steps = 0;
  private toolsUsed = 0;
  private tokens = 0;
  private readonly startedAt: number;
  private finishedAt: number | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;

  constructor(
    private readonly ctx: TuiContext,
    readonly info: ChildInfo,
  ) {
    const run = info.run ? ctx.deps.tasks?.runs().find((item) => item.run === info.run) : undefined;
    this.startedAt = run ? Date.parse(run.startedAt) : Date.now();
    this.block.addChild(this.progress);
    // 正文是折好行的文字块:占位行在这里知道宽度后换成图片记号,缩进沿用引导线。高度不设上限,由图片自己的宽度封顶。
    this.block.addChild({
      render: (width) =>
        expandImageSlots(
          this.body.render(width),
          width,
          Number.POSITIVE_INFINITY,
          ctx.deps.imageWidthCells,
        ),
      invalidate: () => this.body.invalidate(),
    });
    // 起始事件(继承的父上下文、任务简报)不重画:父屏幕上已经有它们;只画子自己产生的。
    // 结束即退订:续聊在同一日志上再跑,新事件归新的视图,旧视图定格。
    let directory: string | undefined;
    for (const e of info.log.events) if (e.type === "session/directory") directory = e.cwd;
    this.unsubscribe = followHistory(info.log, info.log.events.length, (e) => {
      if (e.type === "session/directory") directory = e.cwd;
      this.absorb(e, directory);
      if (e.type === "task/end" && e.run === info.run) this.finish(Date.parse(e.at));
      this.refresh();
    });
    this.timer = setInterval(() => this.refresh(), 1000);
    this.refresh();
  }

  get running(): boolean {
    const run = this.info.run
      ? this.ctx.deps.tasks?.runs().find((item) => item.run === this.info.run)
      : undefined;
    return this.finishedAt === undefined && isActiveTask(run ?? this.info.state);
  }

  private absorb(e: AgentEvent, cwd: string | undefined): void {
    if (e.type === "assistant/message") {
      this.steps += 1;
      if (e.usage) this.tokens = e.usage.inputTokens;
    }
    if (e.type === "tool/result") this.toolsUsed += 1;
    const lines = childEventLines(e, cwd, this.info.log.events);
    if (e.type === "tool/result" && this.lastCall?.id === e.callId) {
      // 紧跟在自己调用后面的结果写回那一行;几个调用并行时照旧各写各的名字。
      const { mark, meta } = childResult(e);
      this.lines.pop();
      lines[0] = callLine(this.lastCall.name, this.lastCall.args, { mark, meta: c.subtle(meta) });
    }
    if (lines.length > 0) this.lastCall = undefined;
    const call = e.type === "assistant/message" ? e.toolCalls.at(-1) : undefined;
    if (call && e.type === "assistant/message" && e.stopReason === "tool")
      this.lastCall = { id: call.id, name: call.name, args: formatArgs(call.args, { cwd }) };
    this.lines.push(...lines.map((l) => guide() + l));
    // 只有 Kitty 协议时才有占位行;其余终端这里为空,输出与只有文字时相同。
    const slots =
      e.type === "user/message"
        ? imageSlots(e.images, guide())
        : e.type === "tool/result" || e.type === "user/shell"
          ? imageSlots(e.content, guide())
          : [];
    if (slots.length > 0) this.slots.set(this.lines.length, slots);
  }

  finish(at = Date.now()): void {
    this.finishedAt ??= at;
    this.dispose();
    this.refresh();
  }

  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  refresh(): void {
    const run = this.info.run
      ? this.ctx.deps.tasks?.runs().find((item) => item.run === this.info.run)
      : undefined;
    if (run?.endedAt && this.finishedAt === undefined) {
      this.finish(Date.parse(run.endedAt));
      return;
    }
    const mode = this.ctx.view.childMode;
    const elapsed = fmtMs((this.finishedAt ?? Date.now()) - this.startedAt);
    // 审查者在花钱:它的卡片带上这次运行的请求读数,与 /tasks 同一份。
    const usage = run && this.info.type === "review" ? runUsage(this.ctx, run) : "";
    const stats = `${plural(this.steps, "step")} · ${plural(this.toolsUsed, "tool call")} · ${elapsed}${this.tokens ? ` · last input ${fmtTok(this.tokens)}` : ""}${usage ? ` · ${usage}` : ""}`;
    const who = plainDisplayText(
      `${subName(this.info)}${this.info.type !== "default" && this.info.type !== "review" ? ` ${this.info.type}` : ""}${this.info.resumed ? " resumed" : ""}${this.info.background ? " · background" : ""}`,
    );
    const status = run ? run.status : this.info.state.status;
    let original: ChildIdentity | undefined;
    let unavailable = "";
    if (mode === "all" || status === "stopped") {
      try {
        original = childIdentity(this.info.log, this.info.id);
      } catch (error) {
        unavailable = errorMessage(error);
      }
    }
    const head = this.running
      ? `${c.danger("●")} ${c.muted(`${who} · ${status} · ${stats}`)}`
      : status === "completed"
        ? `${c.muted(G.ok)} ${c.muted(`${who} · done · ${stats}`)}`
        : status === "stopped"
          ? `${c.muted(G.note)} ${c.muted(`${who} · stopped (${plainDisplayText(this.info.state.reason ?? "termination policy")})${original ? " · resumable" : ""} · ${stats}`)}`
          : `${c.danger("✗")} ${c.muted(`${who} · ${status} · ${stats}`)}`;
    this.progress.setText(guide() + head);
    let body: string;
    if (mode === "progress" || (!this.running && mode !== "all")) {
      body =
        guide() +
        c.subtle(
          `sub-session ${plural(this.lines.length, "line")} · ${keyLabel("app.tools.expand")} to expand`,
        );
    } else if (mode === "all") {
      const context =
        original?.scope === "taskOnly"
          ? "Built-in meaning: system prompt + brief; no parent conversation."
          : original?.scope === "fork"
            ? "Built-in meaning: parent conversation snapshot at dispatch + brief."
            : original?.scope === "userMessagesOnly"
              ? "Built-in meaning: effective user requirements at dispatch + system prompt + brief."
              : "Custom scope; inspect the child log for its initial context.";
      const details = original
        ? [
            `Task id: ${original.id}`,
            `Initial context: ${original.scope} · ${context}`,
            `Original type: ${original.type}`,
            `Original model: ${original.model}`,
            `Original effort: ${original.effort ?? "Model default"}`,
            `Original tools (${original.tools.length}): ${original.tools.join(", ") || "(none)"}`,
            `Steps per run: ${original.maxSteps === null ? "No numeric limit" : original.maxSteps}`,
            `Delegation depth left: ${original.remainingDepth}`,
          ]
        : [`Original constraints: unrecorded or invalid. ${unavailable}`];
      // 只读首次身份;不从fork祖先或当前父设置推测,终端协议不进入元数据行。
      body = [
        ...details.map(
          (line) => guide() + c.subtle(plainDisplayText(line).replace(/[\n\t]/g, " ")),
        ),
        guide() +
          c.subtle(
            `Scope names can be customized. ${keyLabel("app.inspector")} inspects actual requests; select this sub-session.`,
          ),
        this.lines.length > 0
          ? (this.slots.size > 0
              ? this.lines.flatMap((line, index) => [line, ...(this.slots.get(index + 1) ?? [])])
              : this.lines
            ).join("\n")
          : guide() + c.subtle("(no output yet)"),
      ].join("\n");
      if (this.info.log.path)
        body += `\n${guide()}${c.subtle(`Log: ${plainDisplayText(this.info.log.path)}`)}`;
    } else {
      const tail = this.lines.slice(-CHILD_TAIL);
      const more =
        this.lines.length > CHILD_TAIL
          ? [
              guide() +
                c.subtle(
                  `… ${this.lines.length} lines in the sub-session · ${keyLabel("app.tools.expand")} for all`,
                ),
            ]
          : [];
      body = [...tail, ...more].join("\n") || guide() + c.subtle("(no output yet)");
    }
    // 没送到的话在主对话里也说明:用户多半已经关掉任务面板。
    for (const { text, state } of run?.messages ?? [])
      if (state === "missed")
        body += `\n${guide()}${c.danger("✗ Your message was not delivered:")} ${c.text(plainDisplayText(text).replace(/\s+/g, " "))}`;
    this.body.setText(body);
    this.ctx.tui.requestRender();
  }
}

/** 子 agent 开跑时由 task 工具通知:挂到对应调用行下面的槽,没有槽就接在末尾。 */
export function attachChild(ctx: TuiContext, child: ChildInfo): void {
  const view = new ChildView(ctx, child);
  ctx.children.views.push(view);
  const slot = child.callId ? ctx.children.slots.get(child.callId) : undefined;
  if (slot) slot.addChild(view.block);
  else ctx.transcript.addChild(view.block);
  ctx.updateStatus();
}

function childResult(e: Extract<AgentEvent, { type: "tool/result" }>) {
  const body = plainDisplayText(contentText(e.content, { images: true }))
    .trim()
    .split("\n");
  return {
    mark: e.outcome === "unknown" ? c.notice("?") : e.isError ? c.danger(G.err) : c.muted(G.ok),
    meta: [
      ...(body.length > 1 ? [`${body.length} lines`] : []),
      ...(e.durationMs !== undefined ? [fmtMs(e.durationMs)] : []),
    ].join(" · "),
    body,
  };
}

/** 子 agent 事件的屏幕行(不含引导线),与主屏同一套记号:› » ✓ ✗ ·。 */
export function childEventLines(
  e: AgentEvent,
  cwd?: string,
  events?: readonly AgentEvent[],
): string[] {
  switch (e.type) {
    case "session/directory":
      return [c.muted(`· Session directory: ${plainDisplayText(e.cwd)}`)];
    case "user/message":
      return [
        `${c.accent(G.you)} ${isUserNote(e) ? c.muted("From you: ") : ""}${c.text(plainDisplayText([e.text, imageSummary(e.images)].filter(Boolean).join("\n")))}`,
      ];
    case "assistant/message": {
      const lines: string[] = [];
      if (e.reasoning)
        lines.push(
          ...plainDisplayText(e.reasoning)
            .trim()
            .split("\n")
            .map((l) => c.subtle(c.italic(l))),
        );
      if (e.text)
        lines.push(
          ...plainDisplayText(e.text)
            .trim()
            .split("\n")
            .map((l) => c.text(l)),
        );
      for (const tc of e.toolCalls) {
        lines.push(callLine(tc.name, formatArgs(tc.args, { cwd })));
      }
      if (e.stopReason === "aborted") lines.push(c.subtle("— interrupted —"));
      if (e.stopReason === "length") lines.push(c.subtle("— cut by the output limit —"));
      return lines;
    }
    case "tool/call":
      return [
        c.subtle("  ↳ ") +
          callLine(e.call.name, formatArgs(e.call.args, { cwd })) +
          c.subtle(" · nested"),
      ];
    case "tool/arguments": {
      const line = preparedLine(events?.[e.callEvent], e, cwd);
      return line ? [line] : [];
    }
    case "tool/result": {
      const { mark, meta, body } = childResult(e);
      return [
        `${mark} ${c.muted(plainDisplayText(e.name))}${meta ? c.subtle(`  ${meta}`) : ""}`,
        ...body.map((l) => (e.isError ? c.muted(`  ${l}`) : c.subtle(`  ${l}`))),
      ];
    }
    case "user/shell":
      return [
        c.muted(`User shell · ${shellScope(e.excludeFromContext)} · ${e.status}`),
        c.muted(plainDisplayText(e.command)),
        ...plainDisplayText(contentText(e.content, { images: true }))
          .trim()
          .split("\n")
          .map((line) => c.subtle(`  ${line}`)),
      ];
    case "retry":
      return [
        c.subtle(
          `· retry ${e.attempt}: ${e.status ?? ""} ${plainDisplayText(e.error).split("\n")[0]}`,
        ),
      ];
    case "request/error":
      return [c.danger(`✗ request failed: ${plainDisplayText(e.error).split("\n")[0]}`)];
    case "compaction":
      return [c.notice(`≈ compacted${e.strategy ? ` (${plainDisplayText(e.strategy)})` : ""}`)];
    case "context/branch":
      return [
        c.muted("· Conversation branch summary"),
        ...plainDisplayText(e.summary)
          .split("\n")
          .map((line) => c.muted(line)),
      ];
    default:
      return [];
  }
}
