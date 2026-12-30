import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { BranchSummaryDirection } from "../src/branch-summary.js";
import type { AgentEvent } from "../src/events.js";
import { forkPoint, history, setHistoryLabel } from "../src/history.js";
import { errorMessage } from "../src/providers/errors.js";
import type { SessionCopy } from "../src/session-copy.js";
import { contentText } from "../src/tool-result.js";
import { fileRefs, typedPart } from "./attachments.js";
import { type HostSessionControl, navigationRequest, replacementCallbacks } from "./extensions.js";
import { isTyped } from "./input-history.js";
import { isLoopRun } from "./loop.js";
import { textReview } from "./session-view.js";
import { copySession, sessionsDir } from "./sessions.js";
import { c } from "./theme.js";
import type { SessionTarget, TuiContext } from "./tui-context.js";
import { canRestoreAfter, restoreAfter, restorePoint } from "./tui-files.js";
import { cleanPasteText, failed, plainDisplayText, said } from "./tui-format.js";
import { choose, confirm, title } from "./tui-menu.js";
import { Palette, type PaletteItem } from "./tui-palette.js";
import { shellInput } from "./tui-shell.js";
import { TextEditor } from "./tui-text-editor.js";

/** 前置扩展运行前检查宿主及目标；提交时内核再验证实际路线输入。 */
function routeValidator(ctx: TuiContext): () => void {
  if (ctx.deps.readOnlyReason) throw new Error(ctx.deps.readOnlyReason);
  if (!ctx.active()) throw new Error("This session view is no longer active.");
  const agent = ctx.agent;
  const log = ctx.log;
  return () => {
    if (!ctx.active() || ctx.agent !== agent || ctx.log !== log)
      throw new Error("The session changed; no history selection was applied.");
  };
}

/** 同会话选择复用当前运行资源;只有显式stop动作才中断,等待后重新核对宿主与目标。 */
export async function selectRoute(
  ctx: TuiContext,
  position: number,
  stop = false,
): Promise<"accepted" | "vetoed" | "cancelled"> {
  const validate = routeValidator(ctx);
  if (ctx.work.busy) {
    if (!stop) throw new Error("Work is running. Choose Stop and switch to change routes.");
    ctx.work.interrupt();
    try {
      await ctx.work.waitForIdle();
    } catch (error) {
      // 回合可能因模型错误收尾;停止已发生,空闲后仍按同一规则核对目标。
      ctx.note(failed(`Previous turn ended: ${errorMessage(error)}`));
    }
  }
  validate();
  return navigateRoute(ctx, "select", position, validate);
}

/** 改一条发过的消息再发:先回到它之前,再把原话放回输入框。原来的路线留在会话树里。 */
async function editAndResend(ctx: TuiContext, position: number, stop: boolean): Promise<void> {
  if (ctx.inputReading) {
    ctx.note(said("Reading an image… Draft unchanged; choose again afterward."));
    return;
  }
  const { before, text } = forkPoint(ctx.log.events, position);
  const event = ctx.log.events[position];
  const typed = typedPart(text);
  const draft = ctx.editor.getExpandedText();
  if (
    (draft.trim() || ctx.draftImages.length) &&
    !(await confirm(ctx, "Replace the current draft?", "The message you picked takes its place"))
  )
    return;
  if (!ctx.active()) return;
  if ((await selectRoute(ctx, before, stop)) !== "accepted" || !ctx.active()) return;
  const images = event?.type === "user/message" ? [...(event.images ?? [])] : [];
  // 文字里用 @ 引用的图片排在最后,发送时会重新读,从末尾去掉;文件已经不在的留下消息里的那张。
  for (const ref of [...new Set(fileRefs(typed.text))].reverse())
    if (images.at(-1)?.name === basename(ref) && existsSync(resolve(ctx.cwd, ref))) images.pop();
  ctx.draftImages = images;
  ctx.editor.setText(cleanPasteText(typed.text));
  // 当时是按文字发的,再发仍是文字,不变成命令。
  ctx.view.shellAsText = shellInput(typed.text) !== undefined;
  ctx.deps.inputs?.setDraft(ctx.editor.getExpandedText(), ctx.draftImages);
  if (typed.unnamed)
    ctx.note(
      c.notice(
        "· The files attached to this message are not named in its text and were not put back. Attach them again with @path.",
      ),
    );
  ctx.note(
    said(
      "Edit the message and send it to continue from here. Files are not changed back; the earlier route stays in /session tree.",
    ),
  );
  ctx.updateStatus();
}

async function navigateRoute(
  ctx: TuiContext,
  action: "select" | "summarize",
  position: number,
  validate = routeValidator(ctx),
  direction?: BranchSummaryDirection,
): Promise<"accepted" | "vetoed" | "cancelled"> {
  const log = ctx.log;
  const result = await ctx.work.navigate(
    action,
    position,
    log,
    { file: ctx.deps.info.sessionFile, cwd: ctx.cwd },
    validate,
    direction,
  );
  if (result.status === "vetoed") {
    ctx.note(said(`Session operation vetoed by ${result.source}.`));
  } else if (result.status === "cancelled") {
    if (action === "summarize") ctx.note(said("Branch summary cancelled; current route kept."));
  } else {
    if (action === "select") await log.checkpoint();
    if (log.recording?.error)
      ctx.note(failed(`History selected; saving failed: ${log.recording.error}`));
  }
  return result.status;
}

/** 扩展命令的会话控制:全部接到界面自己的切换、导航与提取入口。 */
export function extensionSessionControl(ctx: TuiContext): HostSessionControl {
  // 切换成功后原视图失活;仍然活动说明被否决、取消或准备失败后保留了原会话。
  const replaced = async (
    target: SessionTarget,
    options?: Parameters<typeof replacementCallbacks>[0],
    source?: string,
  ) => {
    if (!ctx.deps.switchSession)
      throw new Error("Session switching is not available in this host.");
    if (!options?.setup && !options?.withSession) {
      await ctx.deps.switchSession(target);
      return { cancelled: ctx.active() };
    }
    const callbacks = replacementCallbacks(options, source);
    // setup 的错误交给命令,不走入口的准备失败提示。
    const failures: unknown[] = [];
    const next = await ctx.deps.switchSession(target, {
      async accepted() {
        try {
          await callbacks.prepare();
          return true;
        } catch (error) {
          failures.push(error);
          return false;
        }
      },
      seed: callbacks.seed,
    });
    if (failures.length) throw failures[0];
    if (next && !ctx.active()) await callbacks.enter(next);
    return { cancelled: ctx.active() };
  };
  return {
    newSession: (options, source) => replaced({ kind: "new", source: "current" }, options, source),
    switchSession: (file, options, source) =>
      replaced({ kind: "resume", file, source: "history" }, options, source),
    async fork(position, options, source) {
      const file = await saveSessionCopy(ctx, {
        kind: "route",
        position: forkPoint(ctx.log.events, position).before,
      });
      return file
        ? replaced({ kind: "resume", file, source: "history" }, options, source)
        : { cancelled: true };
    },
    async navigateTree(position, options) {
      const { action, direction } = navigationRequest(options);
      return {
        cancelled:
          (await navigateRoute(ctx, action, position, undefined, direction)) !== "accepted",
      };
    },
    async reload() {
      await replaced({ kind: "reload" });
    },
  };
}

/** 复制只发布一个新文件;当前会话、草稿与运行资源不切换。 */
export async function saveSessionCopy(
  ctx: TuiContext,
  scope: SessionCopy,
): Promise<string | undefined> {
  if (!ctx.active()) throw new Error("This session view is no longer active.");
  if (ctx.work.busy) throw new Error("Cannot copy active work; wait or press Esc first.");
  const log = ctx.log;
  const events = log.events;
  const checked = await ctx.work.runOperation(
    {
      action: "copy",
      current: { file: ctx.deps.info.sessionFile, cwd: ctx.cwd },
      target: scope,
    },
    {
      validate(event) {
        if (!ctx.active() || ctx.log !== log || log.events !== events)
          throw new Error("The session changed; no copy was created.");
        if (event.target.kind === "route" && event.target.position !== undefined)
          history(log.events).assertPosition(event.target.position);
      },
      accept(event) {
        return copySession(
          log.events,
          event.target,
          ctx.deps.sessionsDir ?? sessionsDir(),
          log.recording,
        );
      },
    },
  );
  if (checked.status !== "accepted") {
    if (checked.status === "vetoed")
      ctx.note(said(`Session operation vetoed by ${checked.source}.`));
    return undefined;
  }
  const copied = await checked.value;
  ctx.note(
    said(
      `${scope.kind === "tree" ? "duplicated" : "extracted"}: ${copied.events} events → ${copied.file}`,
    ),
  );
  ctx.note(c.subtle(`  Current session unchanged. Resume with: clarook --resume ${copied.file}`));
  return copied.file;
}

/** loop:这条 user 消息是循环开的一轮,不写成用户发的。 */
function positionText(event: AgentEvent, loop = false): string {
  switch (event.type) {
    case "session/start":
      return "System instructions";
    case "user/message":
      return `${loop ? "Loop" : "User"} · ${event.text}`;
    case "task/report":
      return `Background report · ${event.id} · ${event.text}`;
    case "user/shell":
      return `User command · ${event.command}`;
    case "assistant/message":
      return `Assistant · ${event.text || event.toolCalls.map((call) => call.name).join(", ")}`;
    case "tool/result":
      return `${event.name} result · ${contentText(event.content, { images: true })}`;
    case "tool/unresolved":
      return `${event.name} result · unknown`;
    case "context/edit":
      return `Edited ${event.field}`;
    case "context/drop":
      return "Excluded message";
    case "context/branch":
      return "Conversation branch summary";
    case "compaction":
      return event.native
        ? "Native checkpoint"
        : event.summary
          ? "Conversation summary"
          : "Cleared tool output";
    default:
      return event.type;
  }
}

async function positionActions(ctx: TuiContext, position: number): Promise<void> {
  if (!ctx.active()) return;
  const source = ctx.log.events[position];
  if (!source) throw new Error("This history position is unavailable.");
  const route = history(ctx.log.events);
  let summaryAllowed = !ctx.work.busy;
  if (summaryAllowed) {
    try {
      route.assertPosition(route.position);
    } catch {
      summaryAllowed = false;
    }
  }
  let restriction: string | undefined;
  try {
    route.assertPosition(position);
  } catch (error) {
    restriction = errorMessage(error);
  }
  let resend = false;
  if (
    source.type === "user/message" &&
    !ctx.deps.readOnlyReason &&
    isTyped(ctx.log.events, position)
  ) {
    try {
      route.assertPosition(forkPoint(ctx.log.events, position).before);
      resend = true;
    } catch {
      // 这条消息之前没有能续接的位置:不给这一项。
    }
  }
  // 菜单开着时可能有一轮自己开始:只有说明里写了会停的才停。
  const stops = ctx.work.busy;
  const rows = [
    ...(resend
      ? [
          {
            label: "Edit and resend",
            note: `go back to before this message and put its text in the input${stops ? "; stops current work" : ""}`,
          },
        ]
      : []),
    { label: "Preview input", note: "read only; no work is stopped and no request is sent" },
    ...(!ctx.deps.readOnlyReason
      ? [{ label: "Edit label", note: "shared across routes; display only; leave empty to clear" }]
      : []),
    ...(!restriction && !ctx.deps.readOnlyReason
      ? [
          {
            label: ctx.work.busy ? "Stop and switch" : "Select route",
            note: "keep current model, effort, tools and directory; pending input stays paused",
          },
          ...(summaryAllowed
            ? [
                {
                  label: "Summarize and switch",
                  note: "request a summary of the departing route; switch only on success",
                },
              ]
            : []),
        ]
      : []),
    ...(canRestoreAfter(ctx, position)
      ? [
          {
            label: "Restore files",
            note: "undo write and edit changes made after this point; keep the conversation",
          },
          ...(!restriction
            ? [
                {
                  label: "Select route and restore files",
                  note: "switch the conversation here and undo write and edit changes made after it",
                },
              ]
            : []),
        ]
      : []),
    ...(!restriction && !ctx.work.busy
      ? [
          {
            label: "Extract route here",
            note: "save this route to a new file; stay in the current session",
          },
        ]
      : []),
  ];
  const picked = await choose(
    ctx,
    title(
      "History position",
      `${plainDisplayText(positionText(source, isLoopRun(ctx.log.events, position)))
        .replace(/\s+/g, " ")
        .slice(0, 90)}${restriction ? ` · ${restriction}` : ""}`,
    ),
    rows,
  );
  if (!picked || !ctx.active()) return;
  if (picked.row.label === "Preview input") {
    const { input, tools } = ctx.agent.previewHistory(position);
    const body = `Preview only. Sending may append context or compact history.\nCurrent runtime resources stay selected.\nSource event #${position}\n\n${JSON.stringify({ ...input, tools }, null, 2)}`;
    ctx.dialog.open(textReview(ctx, "Route input preview", body));
  } else if (picked.row.label === "Edit and resend") await editAndResend(ctx, position, stops);
  else if (picked.row.label === "Edit label") {
    ctx.dialog.open(
      new TextEditor(
        ctx,
        "Edit label",
        "Shared across routes. Display only. Leave empty to clear.",
        plainDisplayText(history(ctx.log.events).label(position) ?? ""),
        (value) => {
          if (!ctx.active()) throw new Error("This session view is no longer active.");
          setHistoryLabel(ctx.log, position, value);
          const label = history(ctx.log.events).label(position);
          return c.muted(label ? `Label: ${plainDisplayText(label)}` : "Label cleared.");
        },
      ),
    );
  } else if (picked.row.label === "Extract route here")
    await saveSessionCopy(ctx, { kind: "route", position });
  else if (picked.row.label === "Summarize and switch")
    await navigateRoute(ctx, "summarize", position);
  else if (
    picked.row.label === "Restore files" ||
    picked.row.label === "Select route and restore files"
  )
    await restoreAfter(
      ctx,
      position,
      restorePoint(source, positionText(source, isLoopRun(ctx.log.events, position))),
      picked.row.label === "Restore files"
        ? undefined
        : async () => {
            await selectRoute(ctx, position);
          },
    );
  else await selectRoute(ctx, position, picked.row.label === "Stop and switch");
}

const HISTORY_FILTERS = [
  "All nodes",
  "Without tool results",
  "User messages",
  "Labeled nodes",
] as const;
type HistoryFilter = (typeof HISTORY_FILTERS)[number];

/** 树只是一份查询结果;筛选仅属于当前视图,节点闭包始终持有原事件位置。 */
export function openHistoryTree(ctx: TuiContext, filter: HistoryFilter = "All nodes"): void {
  if (!ctx.active()) return;
  const positions = history(ctx.log.events).positions();
  const children = new Map<number, typeof positions>();
  for (const position of positions) {
    const parent = position.parent ?? -1;
    const rows = children.get(parent) ?? [];
    rows.push(position);
    children.set(parent, rows);
  }
  const items: PaletteItem[] = [];
  let currentItem = 0;
  const stack = [...(children.get(-1) ?? [])].reverse().map((position) => ({ position, depth: 0 }));
  while (stack.length) {
    const item = stack.pop();
    if (!item) break;
    const { position, depth } = item;
    const event = ctx.log.events[position.event];
    if (!event) continue;
    const visible =
      filter === "All nodes" ||
      (filter === "Without tool results" &&
        event.type !== "tool/result" &&
        event.type !== "tool/unresolved") ||
      (filter === "User messages" &&
        (event.type === "user/message" ||
          (event.type === "user/shell" && !event.excludeFromContext))) ||
      (filter === "Labeled nodes" && Boolean(position.label));
    if (visible) {
      const text = plainDisplayText(positionText(event, isLoopRun(ctx.log.events, position.event)))
        .replace(/\s+/g, " ")
        .trim();
      const label = position.label
        ? plainDisplayText(position.label).replace(/\s+/g, " ").trim()
        : "";
      if (position.current) currentItem = items.length;
      items.push({
        kind: "session",
        label: `${"  ".repeat(Math.min(depth, 8))}${position.current ? "● " : "└ "}${label ? `[${label.slice(0, 60)}] ` : ""}${text.slice(0, 100)}`,
        note: `${position.current ? "Current position" : position.onRoute ? "Current route" : "Other route"} · source event #${position.event}${label ? ` · Label: ${label}` : ""}`,
        run: () =>
          void positionActions(ctx, position.event).catch((error) =>
            ctx.note(failed(errorMessage(error))),
          ),
      });
    }
    // 隐藏节点仍遍历后代;缩进只累计可见祖先。
    for (const child of [...(children.get(position.event) ?? [])].reverse())
      stack.push({ position: child, depth: depth + Number(visible) });
  }
  items.push({
    kind: "session",
    label: "Filter view",
    note: `Current: ${filter}; changes this view only`,
    run: () => {
      void choose(
        ctx,
        title("Filter view", "display only; no request is sent"),
        HISTORY_FILTERS.map((label) => ({ label })),
      ).then((picked) => {
        if (!ctx.active()) return;
        openHistoryTree(ctx, HISTORY_FILTERS.find((mode) => mode === picked?.row.label) ?? filter);
      });
    },
  });
  ctx.dialog.open(
    new Palette(
      items,
      () => ctx.dialog.close(),
      () => ctx.tui.requestRender(),
      () => ctx.deps.terminal.rows,
      {
        heading: `Session tree · ${filter} · type to filter`,
        action: "preview or choose action",
        initialIndex: currentItem,
      },
    ),
  );
}
