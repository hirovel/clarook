// /review:派一个独立的审查者看工作树的改动(对 HEAD,或 base REF 时对 merge base;-- PATH 时只看这些路径下的)。
// 只在会话空闲、仓库根受信、.git 是真实目录时运行;git 只经 git-run.ts。审查者是 review 类型的子会话,
// 与完成时审查同一套派发(工具、模型、步数、花费上限)。结果记成卡片,发现再作为一条不开新一轮的自动消息进主对话。
// 审查者被步数上限停下时,review.ts 对它旁问一次,交出已确认的发现,卡片与消息标明不完整。
import { randomUUID } from "node:crypto";
import { now } from "../src/events.js";
import type { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import { gitAccess, reviewChanges } from "./git-run.js";
import {
  CODE_REVIEW_TYPE,
  codeReviewInput,
  findingsMessage,
  REVIEW_SOURCE,
  reviewBase,
} from "./review.js";
import { splitArgs } from "./templates.js";
import { c } from "./theme.js";
import type { TuiContext } from "./tui-context.js";

/** 每个会话日志同一时间至多一次 /review;phase 给状态栏用。 */
const running = new WeakMap<EventLog, { abort: AbortController; phase: "git" | "review" }>();

export const REVIEW_USAGE = "Usage: /review [base REF] [what to focus on] [-- PATH…]";

/**
 * base REF 只认第一个词;其余文字是给审查者的关注点。第一个单独的 -- 之后都是路径,
 * 按 splitArgs 切(引号里的空格属于同一个路径)。-- 后面没有路径时按用法错误处理。
 */
export function reviewArgs(
  arg: string,
): { base?: string; focus: string; paths?: string[] } | undefined {
  const split = /(?:^|\s)--(?:\s|$)/.exec(arg);
  const paths = split ? splitArgs(arg.slice(split.index + split[0].length)) : undefined;
  if (paths && !paths.length) return undefined;
  const words = (split ? arg.slice(0, split.index) : arg).trim();
  const scope = paths ? { paths } : {};
  if (!/^base(\s|$)/.test(words)) return { focus: words, ...scope };
  const rest = words.slice(4).trim();
  if (!rest) return undefined;
  const space = rest.search(/\s/);
  return space < 0
    ? { base: rest, focus: "", ...scope }
    : { base: rest.slice(0, space), focus: rest.slice(space).trim(), ...scope };
}

export function codeReviewStatusLine(ctx: TuiContext): string | undefined {
  const entry = running.get(ctx.log);
  if (!entry) return undefined;
  return entry.phase === "git"
    ? "Code review · reading git · Esc stops"
    : "Code review · the reviewer is working · /tasks shows it · Esc stops";
}

/** 空闲时的 Esc 或 /stop:停下进行中的 /review,原因写进卡片。没有时返回 false,让按键落到别处。 */
export function stopCodeReview(ctx: TuiContext, reason = "stopped with Esc"): boolean {
  const entry = running.get(ctx.log);
  if (!entry || entry.abort.signal.aborted) return false;
  entry.abort.abort(reason);
  return true;
}

/** 界面停止(换会话、重载、退出)时取消。 */
export function cancelCodeReviews(ctx: TuiContext): void {
  for (const log of ctx.logs()) running.get(log)?.abort.abort("stopped: the session view closed");
}

export async function reviewCommand(ctx: TuiContext, arg: string): Promise<void> {
  const control = ctx.deps.review;
  const log = ctx.log;
  if (!control) {
    ctx.note(c.muted("Code review is not available in this view."));
    return;
  }
  if (running.has(log)) {
    ctx.note(c.muted("A code review is already running; Esc stops it."));
    return;
  }
  if (ctx.work.busy) {
    ctx.note(
      c.danger(
        "/review runs only while the session is idle; wait for the turn or press Esc first.",
      ),
    );
    return;
  }
  const args = reviewArgs(arg);
  if (!args) {
    ctx.note(c.danger(REVIEW_USAGE));
    return;
  }
  // 门槛:不启动任何进程;不过时说原因。
  const access = gitAccess(ctx.cwd, ctx.deps.projectTrust);
  if (!access.ok) {
    ctx.note(c.notice(access.message));
    return;
  }
  const refused = control.refusal();
  if (refused) {
    ctx.note(c.danger(`Code review not started: ${refused}.`));
    return;
  }
  const entry = { abort: new AbortController(), phase: "git" as "git" | "review" };
  running.set(log, entry);
  ctx.updateStatus();
  try {
    // Esc、/stop 与界面停止中止这个信号:正在跑的 git 进程组随之被杀,后面的命令不再启动。
    const read = await reviewChanges(
      access,
      {
        ...(args.base !== undefined && { base: args.base }),
        ...(args.paths && { paths: args.paths, cwd: ctx.cwd }),
      },
      { ...ctx.deps.git, signal: entry.abort.signal },
    );
    if (entry.abort.signal.aborted) {
      if (ctx.active()) ctx.note(c.muted("Code review stopped before the reviewer started."));
      return;
    }
    if (!read.ok) {
      ctx.note(c.danger(read.message));
      return;
    }
    const changes = read.changes;
    const files = changes.tracked.length + changes.untracked.length;
    const base = reviewBase(changes);
    if (!files) {
      // 关注点里写了单独的 -- 时后面的词会被当成路径;说出来,用户才看得出范围是怎么来的。
      const within = changes.paths
        ? ` in the paths given after -- (${changes.paths.join(", ")})`
        : "";
      ctx.note(
        c.muted(`Nothing to review: no changes${within} against ${base}. Nothing was sent.`),
      );
      return;
    }
    entry.phase = "review";
    ctx.updateStatus();
    const outcome = await control.code(
      {
        brief: codeReviewInput(changes, {
          root: access.root,
          ...(args.focus && { focus: args.focus }),
        }),
        files,
        base,
        ...(args.focus && { focus: args.focus }),
        ...(changes.paths && { paths: changes.paths }),
      },
      entry.abort.signal,
    );
    if (!outcome.ok) {
      // 花费上限在 git 之后才到:没有开始,不留卡片,只说一行。其余失败已记成卡片。
      if (!outcome.started) ctx.note(c.danger(`Code review not started: ${outcome.reason}.`));
      return;
    }
    const message = {
      source: REVIEW_SOURCE,
      customType: CODE_REVIEW_TYPE,
      display: true,
      text: findingsMessage(outcome.findings, base, {
        ...(changes.paths && { paths: changes.paths }),
        ...(outcome.handover && { handover: outcome.handover }),
      }),
      details: { findings: outcome.findings.findings.length },
    };
    const append = () => {
      try {
        log.append({ type: "custom/message", at: now(), inputId: randomUUID(), ...message });
      } catch (error) {
        if (ctx.active())
          ctx.note(
            c.danger(`The findings were not added to the conversation: ${errorMessage(error)}`),
          );
      }
    };
    // 空闲:直接成为对话里的一条消息,不开新的一轮。
    if (!ctx.agent.running) append();
    else {
      // 审查期间用户开了一轮:交给 Agent 的队列,在下一步的边界送进那一轮,不打断正在跑的工具调用。
      // 那一轮被停下时,队列里的自动消息会被丢掉(正在停的一轮也不收):等它结束,没送到的直接补进对话。
      let queued: string | undefined;
      try {
        queued = ctx.agent.sendMessage(message, { triggerTurn: false }).id;
      } catch {}
      void ctx.agent
        .waitForIdle()
        .catch(() => {})
        .then(() => {
          const delivered =
            queued !== undefined &&
            log.events.some((e) => e.type === "custom/message" && e.inputId === queued);
          if (!delivered && ctx.active()) append();
        });
    }
  } finally {
    if (running.get(log) === entry) running.delete(log);
    if (ctx.active()) ctx.updateStatus();
  }
}
