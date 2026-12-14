// 文件恢复与会话改动的界面:/files 列表、/diff 页、树菜单的两行、确认对话框和恢复后的输入框说明。
// 恢复逻辑在 file-history.ts;这里只决定问什么、显示什么。对话不变时只预填一句说明,发不发由用户决定。
import type { AgentEvent } from "../src/events.js";
import { history } from "../src/history.js";
import { errorMessage } from "../src/providers/errors.js";
import type { Recording } from "../src/recording.js";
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
  readCurrent,
  restoreFiles,
} from "./file-history.js";
import { textReview } from "./session-view.js";
import { c } from "./theme.js";
import { type DiffLine, diffLines } from "./tools/diff.js";
import { DEFAULT_BYTES } from "./tools/truncate.js";
import type { TuiContext } from "./tui-context.js";
import { diffText, plainDisplayText, visibleFormatChars } from "./tui-format.js";
import { choose, title } from "./tui-menu.js";
import { wrapTextWithAnsi } from "./ui/index.js";

const COVERAGE =
  "Only write and edit changes are restored. Changes made by bash, by you, by sub-agents or by other tools stay.";
const BUSY = "Work is running. Stop it before restoring files.";
const OTHER_ROUTES =
  "Changes made on other routes of this conversation stay. Select that route to restore them.";

/** 主 agent、用户命令或后台子代理还在运行时不恢复:它们可能正写着要恢复的文件。 */
function busy(ctx: TuiContext): boolean {
  if (!ctx.work.busy && !ctx.deps.tasks?.busy) return false;
  ctx.note(c.danger(BUSY));
  return true;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const preview = (text: string) => {
  const flat = plainDisplayText(text).replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
};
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

/** Ctrl+E 回退后的一行提示;位置之后没有文件写入时不提示。 */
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
    (file) => `  ${displayPath(file.path, cwd)} · ${plainDisplayText(file.reason ?? "")}`,
  );
  return [c.muted(head), ...details.map((line) => c.subtle(line))].join("\n");
}

/** 对话没变时把说明放进空输入框;草稿不空就只显示说明,不覆盖。 */
export function offerNote(ctx: TuiContext, record: RestoreRecord, lead: string): void {
  const paths = record.files
    .filter((file) => file.action !== "skipped")
    .map((file) => displayPath(file.path, ctx.cwd));
  if (!paths.length) return;
  const note = `${lead}: ${listPaths(paths)}. Re-read them before editing.`;
  if (!ctx.editor.getText().trim()) {
    ctx.editor.setText(note);
    ctx.note(
      c.subtle("  A note for the model is in the input box. Edit or delete it before sending."),
    );
  } else ctx.note(c.subtle(`  Draft kept. To tell the model, send: ${note}`));
}

/** 确认后执行;before 在确认之后、写文件之前运行(切换路线),返回 false 就不恢复。 */
async function confirmRestore(
  ctx: TuiContext,
  plan: RestorePlan,
  opts: { point: string; undoes?: string; before?: () => Promise<boolean> },
): Promise<RestoreRecord | undefined> {
  if (plan.directory) {
    ctx.note(
      c.danger(
        `These file changes were made in ${plan.directory}, but this session now works in ${ctx.cwd}. The saved paths may not be the files you mean, so nothing was restored. Switch back with /session directory to restore them.`,
      ),
    );
    return undefined;
  }
  if (!plan.files.length) {
    ctx.note(c.muted("No files to restore: they already match the saved versions."));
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
    [
      ...actions,
      // 说明与文件行不可选;选单按最长一行截断,窄终端里先按宽度折成多行,保证读得全。
      ...[
        COVERAGE,
        ...(otherRoutes ? [OTHER_ROUTES] : []),
        ...plan.files.map(
          (file) =>
            `${displayPath(file.path, ctx.cwd)} · ${file.change}${file.reason ? ` · ${file.reason}` : ""}`,
        ),
      ]
        .flatMap((line) => wrapTextWithAnsi(line, Math.max(20, ctx.deps.terminal.columns - 8)))
        .map((label) => ({ label, disabled: true })),
    ],
    // 恢复会覆盖文件:上下键到 Cancel 或覆盖项就停,不绕回。
    undefined,
    { wrap: false },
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
        if (!moved) ctx.note(c.muted("Route not switched; files unchanged."));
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
    ctx.note(c.muted("No file restore on this route to undo."));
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

/** /files:本路线的写入按用户消息分组,最新在前;选一组恢复到它之前,或撤销上一次恢复。 */
export async function filesCommand(ctx: TuiContext): Promise<void> {
  if (!ctx.log.recording) {
    ctx.note(c.muted("This session is not saved to disk, so there is no file history."));
    return;
  }
  const events = ctx.log.events;
  const groups = fileGroups(events);
  const last = lastRestore(events);
  if (!groups.length && !last) {
    ctx.note(
      c.muted(
        `No write or edit changes on this route.${fileHistoryEnabled(ctx.log) ? "" : " File history is off; turn on fileHistory in /settings."}`,
      ),
    );
    return;
  }
  const rows = [
    {
      label: "Undo last restore",
      note: last
        ? `put back ${plural(last.changes.length, "file")} as they were before ${undoTarget(last.record)}`
        : "no file restore on this route yet",
      ...(!last && { disabled: true }),
    },
    ...groups.map((group) => ({
      label: group.position < 0 ? "Session start" : `User · ${preview(group.text)}`,
      note: `Restore files to here · ${plural(group.paths.length, "file")}: ${listPaths(group.paths.map((path) => displayPath(path, ctx.cwd)))}`,
    })),
  ];
  const picked = await choose(
    ctx,
    title("Files", "write and edit changes on this route, newest first"),
    rows,
  );
  if (!picked || !ctx.active()) return;
  try {
    const index = rows.indexOf(picked.row as (typeof rows)[number]);
    if (index === 0) return await undoLastRestore(ctx);
    const group = groups[index - 1];
    if (!group) return;
    await restoreAfter(
      ctx,
      group.position,
      group.position < 0 ? "the session start" : restorePoint(events[group.position], group.text),
    );
  } catch (error) {
    ctx.note(c.danger(errorMessage(error)));
  }
}

const NO_HISTORY = "This session is not saved to disk, so there is no file history.";
const HISTORY_OFF = " File history is off; turn on fileHistory in /settings.";

/** 一侧不存在时整段算增或删;末尾换行不另算一行,与两侧都在时 diffLines 的计法一致。 */
const whole = (kind: "+" | "-", text: string): DiffLine[] =>
  text
    ? text
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => ({ kind, text: line }))
    : [];

/**
 * 一个文件会话前(最早一份改前副本)对现在的磁盘内容。内容相同返回 undefined,不列出;
 * 没存、副本不全、读不出、二进制或超过工具输出上限(50 KiB)时只给一句说明。
 */
function sessionDiff(store: Recording, change: FileChange): DiffLine[] | string | undefined {
  if (change.before === undefined)
    return `Earlier contents were not saved (${change.skipped ?? "unknown"}).`;
  if (change.before?.missingFrom !== undefined) return "The saved copy is incomplete.";
  let before: Buffer | null;
  let after: Buffer | null | "too large";
  try {
    before = change.before ? Buffer.from(store.readBytes(change.before)) : null;
    after = readCurrent(change.path);
  } catch (error) {
    return `Cannot read it: ${errorMessage(error)}`;
  }
  if (after !== "too large" && (after === before || (after && before?.equals(after))))
    return undefined;
  const sides = [before, after].filter((side): side is Buffer => Buffer.isBuffer(side));
  if (after === "too large" || sides.some((side) => side.length > DEFAULT_BYTES))
    return `Content not shown: over ${DEFAULT_BYTES / 1024} KiB.`;
  if (sides.some((side) => side.subarray(0, 8192).includes(0)))
    return "Content not shown: binary file.";
  if (!before) return whole("+", (after as Buffer).toString("utf8"));
  if (!after) return whole("-", before.toString("utf8"));
  // 先去掉两侧相同的开头与结尾行,只比较中间:diffLines 超过 400 行就按整份替换,
  // 这个上限应当落在真正改动的部分,而不是整个文件。
  const a = before.toString("utf8").replace(/\n$/, "").split("\n");
  const b = after.toString("utf8").replace(/\n$/, "").split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail) === b.at(-1 - tail))
    tail++;
  const same = (lines: string[]): DiffLine[] => lines.map((text) => ({ kind: " ", text }));
  const [was, now] = [a.slice(head, a.length - tail), b.slice(head, b.length - tail)];
  return [
    ...same(a.slice(0, head)),
    ...(!was.length
      ? whole("+", now.join("\n"))
      : !now.length
        ? whole("-", was.join("\n"))
        : diffLines(was.join("\n"), now.join("\n"))),
    ...same(a.slice(a.length - tail)),
  ];
}

/**
 * /diff:当前路线上 write 与 edit 改过的文件,会话前对现在,一页可翻。只读,不启动 git,不进请求。
 * 范围与 /files 相同:当前路线、只算 write 与 edit;恢复写入不算来源,但恢复后的现状照实比较。
 */
export function diffCommand(ctx: TuiContext): void {
  const store = ctx.log.recording;
  const body: string[] = [];
  if (!store) body.push(c.muted(NO_HISTORY));
  else {
    const earliest = new Map<string, FileChange>();
    for (const index of changesAfter(ctx.log.events, -1)) {
      const change = changeAt(ctx.log.events, index) as FileChange;
      if (change.by !== "restore" && !earliest.has(change.path)) earliest.set(change.path, change);
    }
    let files = 0;
    let added = 0;
    let removed = 0;
    for (const change of earliest.values()) {
      const diff = sessionDiff(store, change);
      if (diff === undefined) continue;
      files++;
      const path = visibleFormatChars(
        plainDisplayText(displayPath(change.path, ctx.cwd)).replace(/\s/g, " "),
      );
      body.push("");
      if (typeof diff === "string") {
        body.push(c.bold(c.text(path)), c.subtle(`  ${diff}`));
        continue;
      }
      const plus = diff.filter((line) => line.kind === "+").length;
      const minus = diff.filter((line) => line.kind === "-").length;
      added += plus;
      removed += minus;
      body.push(
        `${c.bold(c.text(path))}  ${c.success(`+${plus}`)} ${c.danger(`−${minus}`)}`,
        // 项目文件里的双向控制与零宽字符写成 \uXXXX,不改变这一页的显示顺序。
        ...diffText(diff.map((line) => ({ ...line, text: visibleFormatChars(line.text) }))),
      );
    }
    const off = fileHistoryEnabled(ctx.log) ? "" : HISTORY_OFF;
    if (!files) body.push(c.muted(`No file changes recorded in this session.${off}`));
    else {
      body.unshift(c.text(`${plural(files, "file")} · +${added} −${removed}`));
      body.push(
        "",
        c.subtle(`Changes made by shell commands are not included. /files restores a file.${off}`),
      );
    }
  }
  ctx.dialog.open(
    textReview(
      "Changes this session",
      body.join("\n"),
      () => ctx.deps.terminal.rows,
      () => ctx.dialog.close(),
      () => ctx.tui.requestRender(),
    ),
  );
}
