// 文件恢复与会话改动的界面:/files 列表、/diff 页、树菜单的两行、确认对话框和恢复后的输入框说明。
// 恢复逻辑在 file-history.ts;这里只决定问什么、显示什么。对话不变时只预填一句说明,发不发由用户决定。
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import { errorMessage } from "../src/providers/errors.js";
import {
  changeAt,
  changesAfter,
  displayPath,
  type FileChange,
  fileGroups,
  fileHistoryEnabled,
  lastRestore,
  planRestore,
  type RestorePlan,
  type RestoreRecord,
  restoreFiles,
  sessionDiff,
  shellOverflows,
} from "./file-history.js";
import { gitAccess, type WorkingTree, workingTree } from "./git-run.js";
import { plural } from "./inspector-format.js";
import { keyLabel, pressed } from "./keybindings.js";
import { oneLine } from "./review.js";
import { textReview } from "./session-view.js";
import { SHELL_MAX_FILES, shellTrackingOff } from "./shell-changes.js";
import { c, selectedText } from "./theme.js";
import { type NumberedLine, numberedHunks } from "./tools/diff.js";
import { realPath } from "./tools/fs.js";
import { hangLine } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { failed, numberedText, plainDisplayText, said } from "./tui-format.js";
import { choose, title } from "./tui-menu.js";
import { type Component, visibleFormatChars } from "./ui/index.js";

const COVERAGE =
  "Only write and edit changes are restored. Changes made by bash, by you, by sub-agents or by other tools stay.";
const COVERAGE_SHELL =
  "Only recorded changes are restored: by write and edit, and files that changed while a shell command ran, including edits you saved during it. Other changes by you, by sub-agents or by other tools stay.";
const BUSY = "Work is running. Stop it before restoring files.";
const OTHER_ROUTES =
  "Changes made on other routes of this conversation stay. Select that route in /session tree to restore them.";

/** 主 agent、用户命令或后台子代理还在运行时不恢复:它们可能正写着要恢复的文件。 */
function busy(ctx: TuiContext): boolean {
  if (!ctx.work.busy && !ctx.deps.tasks?.busy) return false;
  ctx.note(failed(BUSY));
  return true;
}

/** shell 命令的改动没有在记的原因;在记时返回 undefined。 */
const shellOff = (ctx: TuiContext) => shellTrackingOff(ctx.log, ctx.cwd, ctx.deps.projectTrust);
const whileRan = (tool: string | undefined) => `changed while ${tool ?? "a command"} ran`;

/** 改动太多而没有逐个记的 shell 调用,每次一句。 */
const overflowNotes = (ctx: TuiContext): string[] =>
  shellOverflows(ctx.log.events).map(
    (event) =>
      `${plural(event.files, "file")} ${whileRan(event.tool)}, more than the ${SHELL_MAX_FILES} recorded for one command; they are not listed and cannot be restored.`,
  );

const preview = (text: string) => oneLine(plainDisplayText(text), 60);
const listPaths = (paths: string[]) =>
  paths.length > 10
    ? `${paths.slice(0, 10).join(", ")} and ${paths.length - 10} more`
    : paths.join(", ");

/** 说明里的恢复点:用户消息说"之前",其他节点说"之后"。 */
export function restorePoint(event: AgentEvent | undefined, text: string): string {
  return event?.type === "user/message"
    ? `before "${preview(event.text)}"`
    : `the point after "${preview(text)}"`;
}

/** Alt+E 回退后的一行提示;位置之后没有文件写入时不提示。 */
export function rewindFilesHint(ctx: TuiContext, target: number): string | undefined {
  return changesAfter(ctx.log.events, target).length
    ? "  · files are unchanged · /files to restore them"
    : undefined;
}

/** 树菜单是否给出两行恢复动作:位置在当前路线上且之后有写入。 */
export function canRestoreAfter(ctx: TuiContext, position: number): boolean {
  return (
    !ctx.deps.readOnlyReason &&
    history(ctx.log.events).has(position) &&
    changesAfter(ctx.log.events, position).length > 0
  );
}

function summary(record: RestoreRecord, cwd: string, undo: boolean): string {
  const done = record.files.filter((file) => file.action !== "skipped").length;
  const skipped = record.files.filter((file) => file.action === "skipped");
  const short = (reason = "") =>
    reason.startsWith("changed since")
      ? "changed since"
      : reason.startsWith("not saved")
        ? "not saved"
        : reason === "saved copy incomplete"
          ? "copy incomplete"
          : reason.startsWith("made in")
            ? "other directory"
            : "failed";
  const reasons = [...new Set(skipped.map((file) => short(file.reason)))];
  const head = `Restored ${plural(done, "file")}${skipped.length ? `, skipped ${skipped.length} (${reasons.join(", ")})` : ""}.${!undo && done ? " /files → Undo last restore puts them back." : ""}`;
  const details = skipped.map(
    (file) => `  ${shownPath(file.path, cwd)} · ${plainDisplayText(file.reason ?? "")}`,
  );
  return [said(head), ...details.map((line) => c.subtle(line))].join("\n");
}

/** 对话没变时把说明放进空输入框;草稿不空就只显示说明,不覆盖。 */
export function offerNote(ctx: TuiContext, record: RestoreRecord, lead: string): void {
  const paths = record.files
    .filter((file) => file.action !== "skipped")
    .map((file) => shownPath(file.path, ctx.cwd));
  if (!paths.length) return;
  const note = `${lead}: ${listPaths(paths)}. Re-read them before editing.`;
  if (!ctx.editor.getText().trim()) {
    ctx.editor.setText(note);
    ctx.view.offeredNote = note;
    ctx.note(
      said("A note for the model is in the input box. Edit and send it, or type / for a command."),
    );
  } else ctx.note(said(`Draft kept. To tell the model, send: ${note}`));
}

/** 确认后执行;before 在确认之后、写文件之前运行(切换路线),返回 false 就不恢复。 */
async function confirmRestore(
  ctx: TuiContext,
  plan: RestorePlan,
  opts: { point: string; undoes?: string; before?: () => Promise<boolean> },
): Promise<RestoreRecord | undefined> {
  if (plan.directory) {
    ctx.note(
      failed(
        `These file changes were made in ${plan.directory}, but this session now works in ${ctx.cwd}. The saved paths may not be the files you mean, so nothing was restored. Switch back with /session directory to restore them.`,
      ),
    );
    return undefined;
  }
  if (!plan.files.length) {
    ctx.note(said("No files to restore: they already match the saved versions."));
    return undefined;
  }
  const changed = plan.files.some((file) => file.state === "changed");
  const ready = plan.files.some((file) => file.state === "ready");
  const route = history(ctx.log.events);
  const otherRoutes = ctx.log.events.some(
    (_, index) => !route.has(index) && changeAt(ctx.log.events, index),
  );
  const actions =
    !changed && !ready
      ? [{ label: "Cancel", note: "nothing listed here can be restored" }]
      : changed
        ? [
            ...(ready
              ? [
                  {
                    label: "Restore unchanged files only",
                    note: "skip changed files",
                    current: true,
                  },
                ]
              : []),
            {
              label: "Overwrite all, including changed files",
              note: "their current contents are saved first",
            },
            // 没有可直接恢复的文件时,光标不落在会覆盖改动的选项上。
            { label: "Cancel", ...(!ready && { current: true }) },
          ]
        : [{ label: "Restore", current: true }, { label: "Cancel" }];
  const picked = await choose(
    ctx,
    title(`Restore ${plural(plan.files.length, "file")}`, `to ${opts.point}`),
    actions,
    // 恢复会覆盖文件:上下键到 Cancel 或覆盖项就停,不绕回。
    undefined,
    {
      wrap: false,
      // 说明与文件清单是正文,不是选项:不编号、不计数、按宽度折行。
      body: [
        ...plan.files.map(
          (file) =>
            `${shownPath(file.path, ctx.cwd)} · ${file.change === "created" ? "created since · will be deleted" : file.change}${file.shell ? ` · ${whileRan(file.shell)}` : ""}${file.reason ? ` · ${plainDisplayText(file.reason)}` : ""}`,
        ),
        c.subtle(
          plan.files.some((file) => file.shell) || !shellOff(ctx) ? COVERAGE_SHELL : COVERAGE,
        ),
        ...(otherRoutes ? [c.subtle(OTHER_ROUTES)] : []),
      ],
    },
  );
  if (!picked || picked.row.label === "Cancel" || !ctx.active()) return undefined;
  if (busy(ctx)) return undefined;
  const overwrite = picked.row.label.startsWith("Overwrite");
  const include = new Set(
    plan.files
      .filter((file) => file.state === "ready" || (overwrite && file.state === "changed"))
      .map((file) => file.path),
  );
  if (opts.before && !(await opts.before())) return undefined;
  const record = await restoreFiles(ctx.log, plan.files, include, {
    cwd: ctx.cwd,
    point: opts.point,
    ...(opts.undoes && { undoes: opts.undoes }),
  });
  ctx.note(summary(record, ctx.cwd, Boolean(opts.undoes)));
  return record;
}

/**
 * 恢复到某个位置之后的改动之前。select 给出时先切换路线,恢复事实落在新路线上,对话与文件一致,不再预填说明。
 */
export async function restoreAfter(
  ctx: TuiContext,
  position: number,
  point: string,
  select?: () => Promise<void>,
): Promise<void> {
  if (busy(ctx)) return;
  const plan = planRestore(ctx.log.events, changesAfter(ctx.log.events, position), ctx.cwd);
  const record = await confirmRestore(ctx, plan, {
    point,
    ...(select && {
      before: async () => {
        await select();
        const moved = ctx.active() && history(ctx.log.events).position === position;
        if (!moved) ctx.note(said("Route not switched; files unchanged."));
        return moved;
      },
    }),
  });
  if (record && !select) offerNote(ctx, record, `Files were restored to ${point}`);
}

/** 撤销对象的说法:撤销本身也可能被撤销(它覆盖过恢复之后的内容时)。 */
const undoTarget = (record: RestoreRecord) =>
  record.undoes ? "the last undo" : `restoring to ${record.point}`;

async function undoLastRestore(ctx: TuiContext): Promise<void> {
  if (busy(ctx)) return;
  const last = lastRestore(ctx.log.events);
  if (!last) {
    ctx.note(said("No file restore on this route to undo."));
    return;
  }
  const plan = planRestore(ctx.log.events, last.changes, ctx.cwd, { undo: true });
  const record = await confirmRestore(ctx, plan, {
    point: `how they were before ${undoTarget(last.record)}`,
    undoes: last.record.id,
  });
  if (record)
    offerNote(ctx, record, "Files were put back as they were before the last file restore");
}

const NOT_LISTED = "Changes made by shell commands are not listed";

/** /files:本路线的写入按用户消息分组,最新在前;选一组恢复到它之前,或撤销上一次恢复。 */
export async function filesCommand(ctx: TuiContext): Promise<void> {
  if (!ctx.log.recording) {
    ctx.note(said("This session is not saved to disk, so there is no file history."));
    return;
  }
  const events = ctx.log.events;
  const groups = fileGroups(events);
  const last = lastRestore(events);
  const off = shellOff(ctx);
  const recording = fileHistoryEnabled(ctx.log);
  const overflows = overflowNotes(ctx);
  if (!groups.length && !last) {
    ctx.note(
      said(
        [
          `No ${off ? "write or edit" : "file"} changes on this route.${recording ? "" : HISTORY_OFF}`,
          ...(off
            ? [
                `${NOT_LISTED}; /diff, then Tab, shows the working tree from git.${recording ? ` ${off}` : ""}`,
              ]
            : []),
          ...overflows,
        ].join(" "),
      ),
    );
    return;
  }
  // 没有可撤销的恢复时不列这一项:不编号、不能选的行只会让数字键落空。说明放进正文。
  const undo = last
    ? [
        {
          label: "Undo last restore",
          note: `put back ${plural(last.changes.length, "file")} as they were before ${undoTarget(last.record)}`,
        },
      ]
    : [];
  const rows = [
    ...undo,
    ...groups.map((group) => ({
      label: group.position < 0 ? "Session start" : `User · ${preview(group.text)}`,
      note: `Restore files to here · ${plural(group.paths.length, "file")}: ${listPaths(group.paths.map((path) => shownPath(path, ctx.cwd)))}`,
    })),
  ];
  const picked = await choose(ctx, title("Files", "file changes, newest first"), rows, undefined, {
    body: [
      c.subtle(
        `Only changes on the current route of this conversation; /session tree shows its routes.${off ? ` ${NOT_LISTED}. ${off}` : ""}${last ? "" : " No restore to undo yet."}`,
      ),
      ...overflows.map((line) => c.subtle(line)),
    ],
  });
  if (!picked || !ctx.active()) return;
  try {
    const index = rows.indexOf(picked.row as (typeof rows)[number]);
    if (undo.length && index === 0) return await undoLastRestore(ctx);
    const group = groups[index - undo.length];
    if (!group) return;
    await restoreAfter(
      ctx,
      group.position,
      group.position < 0 ? "the session start" : restorePoint(events[group.position], group.text),
    );
  } catch (error) {
    ctx.note(failed(errorMessage(error)));
  }
}

const NO_HISTORY = "This session is not saved to disk, so there is no file history.";
const HISTORY_OFF = " File history is off; turn on fileHistory in /settings.";

/** /diff 一页的正文:文字行,或一个文件的改动段。改动段要按当时的宽度折行,画的时候才排版。 */
type PagePart = string | NumberedLine[][];

/** 改动段缩两格,与文件名错开;长行折到正文的列。 */
const pageText = (parts: readonly PagePart[], width: number): string =>
  parts
    .flatMap((part) =>
      typeof part === "string"
        ? hangLine(part, width)
        : numberedText(part, width - 2).map((line) => `  ${line}`),
    )
    .join("\n");

/**
 * /diff 的第一页:当前路线上 write 与 edit 改过的、和 shell 命令运行期间变了的文件,会话前对现在。
 * 只读,不启动 git,不进请求。范围与 /files 相同;恢复写入不算来源,但恢复后的现状照实比较。
 */
function sessionPage(ctx: TuiContext): PagePart[] {
  const store = ctx.log.recording;
  if (!store) return [c.muted(NO_HISTORY)];
  const body: PagePart[] = [];
  const earliest = new Map<string, FileChange>();
  const shells = new Map<string, string>();
  for (const index of changesAfter(ctx.log.events, -1)) {
    const change = changeAt(ctx.log.events, index) as FileChange;
    if (change.by === "shell")
      shells.set(change.path, ` ${c.subtle("·")} ${c.muted(whileRan(change.tool))}`);
    if (change.by !== "restore" && !earliest.has(change.path)) earliest.set(change.path, change);
  }
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const change of earliest.values()) {
    const diff = sessionDiff(store, change);
    if (diff === undefined) continue;
    files++;
    body.push("");
    const name = c.bold(c.text(shownPath(change.path, ctx.cwd)));
    const shell = shells.get(change.path) ?? "";
    if (typeof diff === "string") {
      body.push(`${name}${shell}`, c.subtle(`  ${diff}`));
      continue;
    }
    const plus = diff.filter((line) => line.kind === "+").length;
    const minus = diff.filter((line) => line.kind === "-").length;
    added += plus;
    removed += minus;
    body.push(
      `${name}  ${c.success(`+${plus}`)} ${c.danger(`−${minus}`)}${shell}`,
      numberedHunks(diff),
    );
  }
  const off = fileHistoryEnabled(ctx.log) ? "" : HISTORY_OFF;
  // 模型常用 shell 改文件:空白页不说明,会被当成“什么都没改”。
  const reason = shellOff(ctx);
  const shell = reason
    ? `Changes made by shell commands are not included; Tab shows the working tree from git.${off ? "" : ` ${reason}`}`
    : "";
  const notes = overflowNotes(ctx).map((line) => c.subtle(line));
  if (!files)
    return [
      c.muted(`No file changes recorded in this session.${off}`),
      ...(shell || notes.length ? ["", ...(shell ? [c.subtle(shell)] : []), ...notes] : []),
    ];
  return [
    c.text(`${plural(files, "file")} · +${added} −${removed}`),
    ...body,
    "",
    ...notes,
    c.subtle(`${shell} /files restores a file.${off}`.trim()),
  ];
}

const shownPath = (path: string, cwd: string) =>
  visibleFormatChars(plainDisplayText(displayPath(path, cwd)).replace(/\s/g, " "));

/** 本会话改过的文件:文件历史的记录(含 shell 命令运行期间变了的),加上成功返回的 write/edit 调用(文件历史关着时也认得)。 */
function sessionPaths(ctx: TuiContext): Set<string> {
  const events = ctx.log.events;
  const paths = new Set<string>();
  for (const index of changesAfter(events, -1)) {
    const change = changeAt(events, index) as FileChange;
    if (change.by !== "restore") paths.add(change.path);
  }
  const failed = new Map<string, boolean>();
  for (const e of events) if (e.type === "tool/result") failed.set(e.callId, e.isError);
  for (const e of events) {
    if (e.type !== "assistant/message") continue;
    for (const call of e.toolCalls) {
      const path = (call.args as { path?: unknown } | null)?.path;
      if ((call.name === "write" || call.name === "edit") && typeof path === "string")
        if (failed.get(call.id) === false) paths.add(realPath(resolve(ctx.cwd, path)));
    }
  }
  return paths;
}

const SECTION_NAMES = { staged: "Staged", unstaged: "Unstaged", untracked: "Untracked" } as const;

/**
 * 没有改动段的文件(二进制、过大、空文件)不写 +0 −0:写它现在的大小,前 8 KiB 有 NUL 字节时说是二进制,
 * 与 git 和未跟踪文件的读取同一判据。不是普通文件或读不到时返回 undefined,照旧写行数。
 */
function fileSize(full: string): string | undefined {
  try {
    const st = lstatSync(full);
    if (!st.isFile()) return undefined;
    const head = Buffer.alloc(Math.min(st.size, 8192));
    const fd = openSync(full, "r");
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    const size =
      st.size < 1024
        ? `${st.size} B`
        : st.size < 1024 * 1024
          ? `${(st.size / 1024).toFixed(1)} KB`
          : `${(st.size / 1024 / 1024).toFixed(1)} MB`;
    return head.includes(0) ? `binary · ${size}` : size;
  } catch {
    return undefined;
  }
}

/** 工作树页的正文:三组文件,每个文件标出是不是本会话改的。 */
function treeText(ctx: TuiContext, root: string, tree: WorkingTree): PagePart[] {
  const mine = sessionPaths(ctx);
  const body: PagePart[] = [];
  let files = 0;
  let added = 0;
  let removed = 0;
  for (const key of ["staged", "unstaged", "untracked"] as const) {
    const list = tree[key];
    if (!list.length) continue;
    body.push("", c.bold(c.text(`${SECTION_NAMES[key]} · ${plural(list.length, "file")}`)));
    for (const [i, file] of list.entries()) {
      if (i > 0) body.push("");
      files++;
      added += file.added;
      removed += file.removed;
      const full = join(root, file.path);
      const marker = mine.has(realPath(full))
        ? c.notice("this session")
        : c.subtle("outside this session");
      const status = key === "untracked" ? "" : `${file.status} `;
      const size = file.hunks || file.added || file.removed ? undefined : fileSize(full);
      body.push(
        `${c.text(`${status}${shownPath(full, ctx.cwd)}`)}  ${size ? c.muted(size) : `${c.success(`+${file.added}`)} ${c.danger(`−${file.removed}`)}`} ${c.subtle("·")} ${marker}`,
      );
      if (file.note) body.push(c.subtle(`  ${visibleFormatChars(plainDisplayText(file.note))}`));
      if (file.hunks) body.push(file.hunks);
    }
  }
  if (!files) return [c.muted("Working tree clean: nothing staged, unstaged or untracked.")];
  return [
    c.text(`${plural(files, "file")} · +${added} −${removed} · git in ${root}`),
    ...body,
    "",
    c.subtle(
      "Read with git diff --cached, git diff and git ls-files when you opened this page. Nothing is sent to the model.",
    ),
  ];
}

/**
 * 工作树页:切到它时才过门槛并运行 git;门槛不过时一个进程都不启动,只说原因。
 * 读完之前离开这一页或关掉对话框,git 被中止,下次切回来重读。
 */
function workingTreePage(ctx: TuiContext): {
  parts: () => readonly PagePart[];
  open: () => void;
  leave: () => void;
} {
  let parts: PagePart[] = [c.muted("Reading git…")];
  let opened = false;
  let reading: AbortController | undefined;
  return {
    parts: () => parts,
    open() {
      if (opened) return;
      opened = true;
      const access = gitAccess(ctx.cwd, ctx.deps.projectTrust);
      if (!access.ok) {
        parts = [c.notice(access.message)];
        return;
      }
      const control = new AbortController();
      reading = control;
      void workingTree(access, { ...ctx.deps.git, signal: control.signal }).then((result) => {
        if (control.signal.aborted) return;
        reading = undefined;
        parts = result.ok ? treeText(ctx, access.root, result.tree) : [c.danger(result.message)];
        if (ctx.active()) ctx.tui.requestRender();
      });
    },
    leave() {
      if (!reading) return;
      reading.abort();
      reading = undefined;
      opened = false;
    },
  };
}

/** 两页并列,Tab 切换;每页各自滚动。 */
function pagedReview(
  ctx: TuiContext,
  pages: {
    name: string;
    parts: () => readonly PagePart[];
    open?: () => void;
    leave?: () => void;
  }[],
): Component {
  let current = 0;
  // 每次重画都会来取正文:内容与宽度没变就用上次排好的,长 diff 滚动时不重排。
  const laidOut = (page: (typeof pages)[number]) => {
    let last: { parts: readonly PagePart[]; width: number; text: string } | undefined;
    return (width: number) => {
      const parts = page.parts();
      if (last?.parts !== parts || last.width !== width)
        last = { parts, width, text: pageText(parts, width) };
      return last.text;
    };
  };
  const views = pages.map((page, index) =>
    textReview(
      ctx,
      [
        ...pages.map((p, i) =>
          i === index ? selectedText(`[${p.name}]`) : c.muted(` ${p.name} `),
        ),
        c.subtle(` ${keyLabel("tui.input.tab")} switches`),
      ].join(" "),
      laidOut(page),
    ),
  );
  return {
    invalidate() {},
    render: (width) => (views[current] as Component).render(width),
    handleInput(data) {
      if (pressed(data, "tui.input.tab")) {
        pages[current]?.leave?.();
        current = (current + 1) % views.length;
        pages[current]?.open?.();
        ctx.tui.requestRender();
        return;
      }
      (views[current] as Component).handleInput?.(data);
    },
  };
}

/** /diff:第一页是本会话的改动(不启动 git);Tab 切到工作树页,受信项目里才运行 git。 */
export function diffCommand(ctx: TuiContext): void {
  const session = sessionPage(ctx);
  const tree = workingTreePage(ctx);
  // 对话框关闭(含界面停止时的关闭)中止还在跑的 git。
  ctx.dialog.open(
    pagedReview(ctx, [
      { name: "This session", parts: () => session },
      { name: "Working tree", ...tree },
    ]),
    tree.leave,
  );
}
