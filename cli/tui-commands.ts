// 输入:提交用户消息与 / 命令。无参数的内置命令按需要弹选单。
// 打字形态(/set execution parallel)仍然认,给脚本、测试与熟手,帮助里不列。
// COMMANDS保存内置条目;commandCatalogue统一补全、面板、帮助和分发的名称优先级。
// (查看类在下半部分,编辑类在 tui-edit,槽类在 tui-slots,选单在 tui-menu)。

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Marked } from "marked";
import type { DeliverAs } from "../src/agent.js";
import { codemodeSettings } from "../src/codemode.js";
import type { ModelConfig, ProviderConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { toolDefinitionTokens } from "../src/context.js";
import { fmtCost } from "../src/cost.js";
import { type AgentEvent, now } from "../src/events.js";
import { EventLog } from "../src/log.js";
import { errorMessage } from "../src/providers/errors.js";
import { unresolvedCalls } from "../src/recovery.js";
import { sessionName, setSessionName } from "../src/session-name.js";
import {
  getSetting,
  MCP_EXPOSURE_LABELS,
  MCP_SERVER_SETTINGS,
  type McpExposure,
  PRESET_SETTINGS,
  parseSetting,
  SETTING_GROUPS,
  settingDef,
} from "../src/settings.js";
import { setupGuide } from "../src/setup.js";
import { contentText } from "../src/tool-result.js";
import type { Tool } from "../src/tools.js";
import { sessionsDir } from "./bootstrap.js";
import { switchReread } from "./cache-cold.js";
import { summaryLine, thesisLines } from "./cards.js";
import { attachRefs, type RefImages, readRefImages } from "./clipboard-input.js";
import {
  type CommandName,
  commandCatalogue,
  commandParts,
  expandEntry,
  invocationOf,
} from "./command-catalogue.js";
import { commandUI, extensionView } from "./extension-ui.js";
import { commandContext, resolveExtensionOptions } from "./extensions.js";
import { InputHistory, pastInputs, typedInputs } from "./input-history.js";
import { fmtTok, plural } from "./inspector-format.js";
import { bindingGroups, K, keyLabel, keyLabels, pairLabel } from "./keybindings.js";
import { mcpLogin, mcpLogout } from "./mcp/login.js";
import { nextInCycle, selectableModels } from "./model-settings.js";
import { PipelineView } from "./pipeline-view.js";
import { projectTrustStatus } from "./project-trust.js";
import { resourcesText } from "./resources.js";
import { defaultSessionHtmlPath, writeSessionHtml } from "./session-export.js";
import { SessionSelector } from "./session-selector.js";
import { sharePreviewText, shareSessionGist } from "./session-share.js";
import { PendingInputsView, textReview } from "./session-view.js";
import { deleteSession, listSessions, resolveSessionFile } from "./sessions.js";
import { SetupView } from "./setup-view.js";
import { childSessionEvents } from "./task-view.js";
import { copySequence, openUrl } from "./terminal-extras.js";
import { c } from "./theme.js";
import { renderToolViews } from "./tool-renderers.js";
import { clearMemory, forgetMemory, memoryEntries } from "./tools/memory.js";
import { hangLine } from "./tui-block.js";
import { btwCommand } from "./tui-btw.js";
import type { TuiContext } from "./tui-context.js";
import {
  compareCommand,
  dropCommand,
  editCommand,
  editsList,
  restoreCommand,
  retryStep,
  rewindCommand,
} from "./tui-edit.js";
import { diffCommand, filesCommand } from "./tui-files.js";
import { failed, plainDisplayText, said } from "./tui-format.js";
import { goalCommand } from "./tui-goal.js";
import {
  extensionSessionControl,
  openHistoryTree,
  saveSessionCopy,
  selectRoute,
} from "./tui-history.js";
import {
  INSPECT_SECTIONS,
  inspectCommand,
  mcpList,
  openView,
  sessionsList,
} from "./tui-inspect.js";
import type { PickRow } from "./tui-list-picker.js";
import { llamaCommand } from "./tui-llama.js";
import { extraModelRows, LoginDialog, modelUseRows, SAVE_MODEL_DEFAULT } from "./tui-login.js";
import { loopCommand } from "./tui-loop.js";
import { choose, confirm, inputLine, openDialog, title, waitingView } from "./tui-menu.js";
import { Palette, type PaletteItem } from "./tui-palette.js";
import { reviewCommand, stopCodeReview } from "./tui-review.js";
import { changeSetting, parseTyped, switchModel } from "./tui-settings.js";
import { enterShell, runUserShell, shellDraft, shellHelp } from "./tui-shell.js";
import {
  compactionPreview,
  isSlotName,
  SLOTS,
  setCommand,
  setEffort,
  slotCurrent,
  slotNote,
  slotValues,
} from "./tui-slots.js";
import { cacheTtlMs, openShortcutHelp, spendPrice } from "./tui-status.js";
import { TasksView } from "./tui-tasks.js";
import { TextEditor } from "./tui-text-editor.js";
import {
  type AutocompleteItem,
  fuzzyFilter,
  isViewportTUI,
  truncateToWidth,
  visibleWidth,
} from "./ui/index.js";
import { installedVersion, UPDATE_COMMAND } from "./update-check.js";

// ---------- 提交 ----------

/** 现在收不了一条消息时说明原因并返回 true。提交与 /goal 共用:目标只在条件发得出去时才设。 */
function submitRefused(ctx: TuiContext): boolean {
  if (inputBlocked(ctx)) return true;
  if (ctx.agent.localRunning) {
    ctx.note(said("User shell is running. Wait or press Esc first; your draft is kept."));
    return true;
  }
  if (ctx.model.info.providerName === "none") {
    ctx.note(failed("no provider yet: add an API key first"));
    openLogin(ctx, {});
    return true;
  }
  return false;
}

/** 原始输入与生成消息共用接纳条件,读取附件前就拒绝不可接纳的提交。 */
function inputBlocked(ctx: TuiContext): boolean {
  if (ctx.work.preparing) {
    ctx.note(
      said(
        ctx.work.preparingResources
          ? "Extension resources are loading; your draft is kept."
          : ctx.work.preparingOperation
            ? "A session operation is preparing; your draft is kept."
            : "Input is already preparing; your draft is kept.",
      ),
    );
    return true;
  }
  if (ctx.inputReading) {
    ctx.note(said("Still preparing your input; send after it is ready."));
    return true;
  }
  if (ctx.deps.readOnlyReason) {
    ctx.note(failed(ctx.deps.readOnlyReason));
    return true;
  }
  if (ctx.agent.storagePaused) {
    ctx.note(failed("Recording buffer full. Fix saving and retry; your draft is still here."));
    ctx.updateStatus();
    return true;
  }
  return false;
}

/** 其他工具里常用、这里没有的命令名:只提示对应做法,不执行,不是别名。 */
const elsewhere = (cmd: string): string | undefined =>
  (
    ({
      clear: "/session new starts a fresh session",
      new: "/session new",
      resume: "/session resume",
      fork: "/session tree, then pick the point to continue from",
      rewind: `${keyLabel("app.context")} rewinds the context; /files restores files`,
      undo: `/files restores files changed by write and edit; ${keyLabel("app.context")} rewinds the context`,
      cost: "/inspect usage",
      usage: "/inspect usage",
      status: "/inspect usage",
      theme: "/settings theme",
      context: `${keyLabel("app.context")} opens the context workbench`,
      config: "/settings",
      exit: "/quit",
      export: "/session export",
      share: "/session share",
      name: "/session name",
      tree: "/session tree",
      clone: "/session duplicate",
      import: "/session resume <file> opens a session file",
      thinking: `/set effort, or ${keyLabel("app.thinking.cycle")} cycles it`,
      hotkeys: "/help keys",
    }) as Record<string, string>
  )[cmd];

/** 只有原始输入能选择用户 shell;展开后的正文直接进入消息提交。 */
export async function submit(
  ctx: TuiContext,
  raw: string,
  opts: { deliverAs?: DeliverAs; asText?: boolean } = {},
): Promise<void> {
  // asText:命令行上给的第一条消息按文字发出,开头的 ! 不当作 shell 命令(与 clarook once 相同)。
  const shell = opts.asText ? undefined : shellDraft(ctx, raw);
  if (shell) {
    if (inputBlocked(ctx)) return;
    await runUserShell(ctx, shell);
    return;
  }
  const calls = recalledCalls(ctx, raw);
  for (const { entry } of calls) ctx.note(expanding(entry));
  const expand = () => {
    let text = "";
    let at = 0;
    for (const { from, to, entry, arg } of calls) {
      text += raw.slice(at, from) + expandEntry(entry, arg);
      at = to;
    }
    return text + raw.slice(at);
  };
  await submitMessage(ctx, raw, raw, opts, calls.length ? expand : undefined);
}

type Invocation = NonNullable<ReturnType<typeof invocationOf>>;
const expanding = (entry: Invocation["entry"]): string =>
  c.subtle(
    `· ${entry.kind} /${entry.name}  ${entry.kind === "template" ? entry.template.path : entry.skill.path}`,
  );

/**
 * 一起取回的几条拼成的草稿里,模板与技能调用各占哪一段。按取回的次序逐条找,每条只认一处:原文还在就用原文
 * (参数里可以有空行),改过参数的按名字认到这一段末尾。用户自己打在中间的 /名 不占名额,仍是文字。
 */
export function recalledCalls(
  ctx: TuiContext,
  text: string,
): (Invocation & { from: number; to: number })[] {
  const found: (Invocation & { from: number; to: number })[] = [];
  if (ctx.editor.getExpandedText().trim() !== text.trim()) return found;
  // 前后各补一个空行:每一段都夹在空行之间,这里的下标正好是 text 里那一段的开头。
  const padded = `\n\n${text}\n\n`;
  let at = 0;
  /** 从 at 起第一段以同一个 /名 开头的;/pick 不认 /pick2。 */
  const named = (call: string) => {
    const head = `\n\n${call.split(/\s/, 1)[0]}`;
    let from = padded.indexOf(head, at);
    while (from >= 0 && /\S/.test(padded[from + head.length] ?? ""))
      from = padded.indexOf(head, from + 1);
    return from;
  };
  for (const call of ctx.recalled) {
    const exact = padded.indexOf(`\n\n${call}\n\n`, at);
    const from = exact < 0 ? named(call) : exact;
    if (from < 0) continue;
    const to = exact < 0 ? padded.indexOf("\n\n", from + 2) - 2 : from + call.length;
    const invocation = invocationOf(text.slice(from, to), ctx);
    if (!invocation) continue;
    found.push({ ...invocation, from, to });
    at = to;
  }
  return found;
}

/** source 决定附件与草稿身份;延迟展开只负责原命令,变换不重新选路。 */
async function submitMessage(
  ctx: TuiContext,
  text: string,
  source: string,
  opts: { deliverAs?: DeliverAs },
  expand?: () => string,
): Promise<void> {
  if (submitRefused(ctx)) return;
  const { agent } = ctx;
  const draft = ctx.editor.getExpandedText();
  const fromEditor = draft.trim() === source.trim();
  const images = fromEditor ? ctx.draftImages.map((image) => ({ ...image })) : [];
  const calls = fromEditor ? ctx.recalled : [];
  // @引用指向图片文件时作为图片附上;读不了的留给下面按文件报告。
  // 大图要缩放几秒,界面照常收按键:期间不接第二次发送,Esc 停下并留着草稿。没有图片引用时不等,当场提交。
  const reading = new AbortController();
  const pendingRefs = readRefImages(source, ctx.cwd, reading.signal);
  let refs: RefImages;
  if (pendingRefs instanceof Promise) {
    ctx.inputReading = reading;
    ctx.tui.requestRender();
    try {
      refs = await pendingRefs;
    } finally {
      ctx.inputReading = undefined;
    }
  } else refs = pendingRefs;
  if (reading.signal.aborted) {
    const kept = ctx.editor.getExpandedText().trim() !== "";
    ctx.note(said(kept ? "Not sent. Your draft is kept." : "Not sent."));
    return;
  }
  const inputId = ctx.deps.inputs?.draftId;
  const sameImages = () =>
    fromEditor &&
    ctx.draftImages.length === images.length &&
    images.every((image, index) => {
      const current = ctx.draftImages[index];
      return (
        current?.data === image.data &&
        current.mimeType === image.mimeType &&
        current.name === image.name
      );
    });
  // 非空编辑沿用原draftId;晚A只有仍匹配快照时才可消费该身份,避免吞掉保存的B。
  const sameDraft = () => ctx.editor.getExpandedText() === draft && sameImages();
  const send = async () => {
    const admission = await ctx.work.submit(text, {
      source: "interactive",
      ...opts,
      images: [...images, ...refs.images.values()],
      inputId: () => (sameDraft() ? inputId : undefined),
      prepare: (body, transformed) =>
        attachRefs(
          source,
          ctx.cwd,
          transformed ? body : (expand?.() ?? body),
          refs,
          (line, skipped) => ctx.note(skipped ? failed(line) : said(line)),
        ),
      accepted: (result) => {
        if (result.status === "accepted" && result.queued) {
          for (const id of ctx.typed.keys())
            if (!agent.pending.some((item) => item.id === id)) ctx.typed.delete(id);
          ctx.typed.set(result.id, { text: source, images, calls });
          ctx.note(
            c.subtle(
              `· ${
                result.paused || agent.stopping
                  ? "Paused; send it with /session inputs"
                  : opts.deliverAs === "followUp" || ctx.slots.state.steering === "turn"
                    ? "Queued for after this turn"
                    : "Queued for the next step"
              }: ${summaryLine(plainDisplayText(text), 60) || "image"}`,
            ),
          );
          ctx.updateStatus();
        }
        if (
          sameDraft() &&
          (result.status === "handled" ||
            !inputId ||
            agent.pending.some((item) => item.id === inputId) ||
            ctx.log.events.some(
              (event) => event.type === "user/message" && event.inputId === inputId,
            ))
        ) {
          ctx.draftImages = [];
          ctx.recalled = [];
          ctx.editor.setText("");
          ctx.deps.inputs?.setDraft("", []);
        } else if ((draft || images.length) && sameImages()) {
          // 发出之后接着在末尾打的字:去掉已发出的那一段,剩下的是新草稿。改过前文的原样留着。
          const now = ctx.editor.getExpandedText();
          if (now.length > draft.length && now.startsWith(draft)) {
            ctx.draftImages = [];
            ctx.recalled = [];
            ctx.editor.setText("");
            ctx.deps.inputs?.setDraft("", []);
            ctx.editor.setText(now.slice(draft.length));
          }
        }
      },
    });
    if (admission.status !== "accepted") return;
    if (admission.queued) {
      return;
    }
    return admission.completion;
  };
  if (agent.running) {
    try {
      await send();
    } catch (error) {
      ctx.note(failed(`${errorMessage(error)}`));
    }
    ctx.updateStatus();
  } else await runInput(ctx, send, ctx.deps.inputHandlers?.length ? "preparing input" : "thinking");
}

async function runInput(
  ctx: TuiContext,
  start: () => ReturnType<TuiContext["agent"]["continuePending"]>,
  label = "thinking",
): Promise<void> {
  ctx.showLoader(label);
  const startIndex = ctx.log.events.length;
  try {
    // prompt() 同步执行到首个 await 时已把 running 置位;此处刷新状态栏才能显示"运行中"。
    const pending = start();
    ctx.updateStatus();
    await pending;
  } catch (err) {
    // 只去重本次操作新增的请求错误;旧请求失败不能压制当前策略的异常。
    if (ctx.log.events.length === startIndex || ctx.log.events.at(-1)?.type !== "request/error")
      ctx.note(failed(`${errorMessage(err)}`));
  } finally {
    ctx.hideLoader();
    ctx.updateStatus();
  }
}

// ---------- 帮助 ----------

/** 帮助页的一节:标题加粗,前面空一行;没有内容的节不出现。 */
const helpSection = (heading: string, rows: string[], note = ""): string[] =>
  rows.length ? ["", c.bold(c.text(heading)) + c.subtle(note), ...rows] : [];

/** 命令表:续行缩到说明列下面,不顶到命令列,读起来不像又一条命令。 */
function helpText(ctx: TuiContext, width: number): string {
  const entries = commandCatalogue(ctx);
  const of = (kind: (typeof entries)[number]["kind"]) =>
    entries
      .filter((entry) => entry.kind === kind)
      .map((entry) => row(`/${entry.name}`, entry.description || "(no description)"));
  const row = (name: string, what: string) => {
    const head = `  ${name.padEnd(12)} `;
    return hangLine(`${c.text(head)}${c.muted(what)}`, width, visibleWidth(head)).join("\n");
  };
  return [
    ...thesisLines(),
    ...helpSection("Commands", [
      ...of("command"),
      row("/help keys", "every key action, its current keys and how to rebind"),
      row("/help update", "installed version and manual update instructions"),
    ]),
    ...helpSection("Extensions", of("extension")),
    ...helpSection(
      "Extension keys",
      (ctx.deps.shortcuts ?? []).map((shortcut) =>
        row(shortcut.key, `${shortcut.description ?? "Extension action"} · ${shortcut.source}`),
      ),
    ),
    ...helpSection(
      "Extension flags",
      (ctx.deps.extensionFlags ?? []).map((flag) =>
        row(`--${flag.name}`, `${flag.description ?? flag.type} · ${flag.source}`),
      ),
    ),
    ...helpSection(
      "User shell",
      shellHelp().map(([head, what]) => row(head, what)),
    ),
    ...helpSection("Templates", of("template")),
    ...helpSection("Skills", of("skill")),
    ...helpSection("Keys", [
      row(keyLabel("app.palette"), "search everything: commands, models, skills, templates"),
      row(
        keyLabel("app.inspector"),
        `inspector · ${keyLabel("app.context")} context · ${keyLabel("app.tools.expand")} results · ${keyLabel("app.thinking.toggle")} thinking`,
      ),
      row(
        pairLabel("tui.altScreen.pageUp", "tui.altScreen.pageDown", " "),
        `page in fullscreen · ${pairLabel("app.request.previous", "app.request.next")} select request · ${K.submit} fold/unfold · ${keyLabel("app.interrupt")} live`,
      ),
      row(
        keyLabel("app.message.followUp"),
        "queue a follow-up for after the current turn · @path attaches a file, @path#20-45 some lines",
      ),
      row(
        keyLabels("tui.input.newLine"),
        `new line · ${keyLabel("tui.editor.undo")} undo · ${K.submit} send`,
      ),
      row(
        keyLabel("tui.altScreen.search"),
        `find in the conversation; ${keyLabel("app.palette")} and "find" when the terminal does not send it`,
      ),
      row(
        keyLabel("app.history.search"),
        `search what you sent in this folder before · ${pairLabel("tui.editor.cursorUp", "tui.editor.cursorDown", "")} recalls this session's inputs`,
      ),
    ]),
  ].join("\n");
}

// ---------- 编辑(/edit) ----------

async function editDispatch(ctx: TuiContext, arg: string): Promise<void> {
  const [sub, restArg] = commandParts(arg);
  const { note } = ctx;
  if (!sub) {
    const picked = await choose(
      ctx,
      title("Edit", "the context is yours to change; the original stays in the log"),
      [
        {
          label: "context",
          note: `pick a message, then view, edit, compare, restore, drop or rewind · ${keyLabel("app.context")}`,
        },
        {
          label: "retry",
          note: "drop the last reply and its tool results, ask again with no new prompt",
        },
        { label: "list", note: "edits and drops so far" },
      ],
    );
    if (!picked) return;
    await editDispatch(ctx, picked.row.label);
    return;
  }
  if (/^\d+$/.test(sub)) {
    note(editCommand(ctx, arg));
    return;
  }
  switch (sub) {
    case "context":
      openView(ctx, "context");
      break;
    case "retry":
      await retryStep(ctx);
      break;
    case "list":
      note(editsList(ctx));
      break;
    case "drop":
      note(dropCommand(ctx, restArg));
      break;
    case "compare":
      note(compareCommand(ctx, restArg));
      break;
    case "restore":
      note(restoreCommand(ctx, restArg));
      break;
    case "rewind":
      note(rewindCommand(ctx, restArg));
      break;
    default:
      note(
        failed(`unknown edit action ${sub}`) +
          c.subtle("  context · retry · list · N · drop N · compare N · restore N · rewind N"),
      );
  }
}

// ---------- 模型与登录 ----------

/** 返回当前模型是否切换成功;缺省值保存失败不撤回已完成的切换。 */
function useModel(ctx: TuiContext, name: string, setDefault: boolean): boolean {
  try {
    switchModel(ctx, name);
  } catch (err) {
    ctx.note(failed(`${errorMessage(err)}`));
    return false;
  }
  // 会话文件里的切换事实只有裸模型名;供应商在设置快照里,当场写,进程中途没了也恢复得对。
  ctx.persistSetup();
  // 页头立即显示新名字,正在输出的回答仍来自原来的模型,所以运行中要说明从哪里开始用。
  if (ctx.work.busy) {
    const { providerName, model } = ctx.model.info;
    ctx.note(
      said(
        `Model · ${providerName}/${model} from the next request · its first request cannot use the old model's cache`,
      ),
    );
  }
  if (setDefault) saveDefaultModel(ctx);
  return true;
}

/** 缺省写盘与当前模型运行分开,失败时可直接重试。 */
function saveDefaultModel(ctx: TuiContext): void {
  const name = `${ctx.model.info.providerName}/${ctx.model.info.model}`;
  try {
    ctx.deps.settings?.setDefault(name);
    ctx.note(said(`default model set to ${name}`));
  } catch (err) {
    ctx.note(
      `${failed(`default could not be saved: ${errorMessage(err)}`)}\n${c.muted(`  Current model remains ${name}.`)}\n${c.danger("  Default not saved · /model default")}`,
    );
  }
}

const ASK_PROVIDER = "ask the provider";
const FROM_CATALOGUE = "from the catalogue";

async function modelUse(ctx: TuiContext, name: string): Promise<boolean | undefined> {
  const current = name === `${ctx.model.info.providerName}/${ctx.model.info.model}`;
  const reread = current
    ? undefined
    : switchReread({
        events: ctx.log.events,
        now: ctx.deps.clock?.now() ?? Date.now(),
        ttlMs: cacheTtlMs(ctx),
        price: ctx.deps.settings?.priceFor?.(name),
      });
  const cost = reread?.cost === undefined ? "" : ` ≈ ${fmtCost(reread.cost)}`;
  const picked = await choose(
    ctx,
    title("Use model", name),
    modelUseRows(),
    `${K.move} choose · ${K.enter} select · ${K.esc} back`,
    reread && {
      body: [
        `The next request re-reads ~${fmtTok(reread.tokens)} tokens${cost}. The new model cannot use this cache.`,
      ],
    },
  );
  return picked ? picked.row.label === SAVE_MODEL_DEFAULT : undefined;
}

/** /model:无参数弹列表(末行可向供应商要清单);/model 名 直接切;/model default 把当前设为缺省;/model list 问供应商。 */
async function modelCommand(ctx: TuiContext, arg: string): Promise<void> {
  const { deps, model } = ctx;
  if (arg === "list") return listRemoteModels(ctx);
  if (!deps.settings) {
    ctx.note(failed("settings interface not configured"));
    return;
  }
  if (arg === "default") {
    saveDefaultModel(ctx);
    return;
  }
  if (arg) {
    useModel(ctx, arg, false);
    return;
  }
  // 目录里的只列出来,选中也不写进配置。
  const models = selectableModels(deps.settings);
  const items = modelItems(ctx, models, async (name) => {
    const save = await modelUse(ctx, name);
    if (save !== undefined) useModel(ctx, name, save);
  });
  if (!model.info.virtual)
    items.push({
      kind: "command",
      label: ASK_PROVIDER,
      note: `${model.info.providerName} lists what it serves; new ones get added to the config`,
      run: () => void command(ctx, "/model list"),
    });
  const current = `${model.info.providerName}/${model.info.model}`;
  const catalogue = models.some((m) => m.catalogue);
  // 与 Ctrl+P 同一个组件:打字缩小列表。
  ctx.dialog.open(
    new Palette(
      items,
      () => ctx.dialog.close(),
      () => ctx.tui.requestRender(),
      () => deps.terminal.rows,
      {
        heading: catalogue
          ? "Model · configured and catalogue models"
          : "Model · configured models",
        action: "open",
        initialIndex: Math.max(
          0,
          models.findIndex((m) => m.name === current),
        ),
      },
    ),
  );
}

/** 模型行:/model 与 Ctrl+P 共用,当前的与目录里的各有行注。 */
function modelItems(
  ctx: TuiContext,
  models: ReturnType<typeof selectableModels>,
  pick: (name: string) => unknown,
): PaletteItem[] {
  const current = `${ctx.model.info.providerName}/${ctx.model.info.model}`;
  const locked = new Set(
    (ctx.deps.settings?.providers?.() ?? [])
      .filter((p) => !p.keySource && p.requiresApiKey !== false)
      .map((p) => p.name),
  );
  return models.map(({ name, catalogue }) => {
    const note = [
      name === current && "current",
      catalogue && FROM_CATALOGUE,
      locked.has(name.slice(0, name.indexOf("/"))) && "no key · /login",
    ]
      .filter(Boolean)
      .join(" · ");
    return { kind: "model", label: name, ...(note && { note }), run: () => void pick(name) };
  });
}

/** 轮换键:在 modelCycle 的范围里换到下一个或上一个;条目带强度时一并设。 */
export async function cycleModel(ctx: TuiContext, step: 1 | -1): Promise<void> {
  const { settings, modelCycle } = ctx.deps;
  if (!settings) return;
  try {
    const { providerName, model } = ctx.model.info;
    const next = nextInCycle(modelCycle ?? [], settings, `${providerName}/${model}`, step);
    if (!next) ctx.note(c.subtle("· Only one model to cycle through"));
    else if (useModel(ctx, next.name, false) && next.effort) ctx.note(setEffort(ctx, next.effort));
  } catch (error) {
    ctx.note(failed(`${errorMessage(error)}`));
  }
}

/** 向供应商查当前模型列表,配置里有、服务器没有的标出来;然后列表选。 */
async function listRemoteModels(ctx: TuiContext): Promise<void> {
  const p = ctx.agent.provider;
  const { providerName, model: currentModel } = ctx.model.info;
  if (providerName === "none") {
    openLogin(ctx, {});
    return;
  }
  if (ctx.model.info.virtual) {
    await modelCommand(ctx, "");
    return;
  }
  if (!p.listModels) {
    ctx.note(failed("this provider cannot list models"));
    return;
  }
  const controller = new AbortController();
  const active = () => !controller.signal.aborted && ctx.agent.provider === p;
  // 请求和后续元数据查询共同归这个弹窗所有,关闭或替换时取消。
  const waiting = waitingView(ctx, title("Models", providerName), "Listing models");
  ctx.dialog.open(waiting, () => controller.abort());
  const s = ctx.deps.settings;
  const rows: PickRow[] = [];
  let inferred: Map<string, ModelConfig>;
  let remote: string[];
  let configured: string[];
  try {
    remote = await p.listModels(controller.signal);
    if (!active()) return;
    const prefix = `${providerName}/`;
    configured = (s?.listModels() ?? [])
      .filter((m) => m.startsWith(prefix))
      .map((m) => m.slice(prefix.length));
    for (const m of configured) {
      const note = (await s?.capabilityNote?.(providerName, m)) ?? "";
      if (!active()) return;
      rows.push({
        label: m,
        ...(m === currentModel && { current: true }),
        note: s
          ?.providers?.()
          .find((provider) => provider.name === providerName)
          ?.virtualModels?.includes(m)
          ? `virtual${note ? ` · ${note}` : ""}`
          : remote.includes(m)
            ? [m === currentModel ? "current" : "", note].filter(Boolean).join(" · ")
            : `${c.danger("✗")} not on the server; possibly retired${note ? ` · ${note}` : ""}`,
      });
    }
    // 新模型只在选中后写入配置;异步查能力期间保持取消入口。
    const extras = await extraModelRows(
      providerName,
      remote.filter((m) => !configured.includes(m)),
      s ?? {},
    );
    if (!active()) return;
    rows.push(...extras.rows);
    inferred = extras.inferred;
  } catch (err) {
    if (active())
      ctx.note(failed(`listing failed: ${errorMessage(err)}\nModels unavailable · /model list`));
    return;
  } finally {
    // 迟到的结束不能关闭用户随后打开的界面。
    if (ctx.dialog.component === waiting) ctx.dialog.close();
  }
  const picked = await choose(
    ctx,
    `${c.bold(c.text("Models"))}  ${c.muted(providerName)}  ${c.subtle(`server ${remote.length} · configured ${configured.length}`)}`,
    rows,
    `${K.move} choose · ${K.enter} open · ${K.esc} back`,
  );
  if (!picked || ctx.agent.provider !== p) return;
  const name = `${providerName}/${picked.row.label}`;
  const save = await modelUse(ctx, name);
  if (save === undefined || ctx.agent.provider !== p) return;
  const add = inferred.get(picked.row.label);
  if (add && s?.addModel) {
    s.addModel(providerName, add);
    ctx.note(
      said(
        `${providerName}/${picked.row.label} added to the config (${picked.row.note?.replace(/^not in config · /, "") ?? ""})`,
      ),
    );
  }
  useModel(ctx, name, save);
}

/**
 * 存好 key 之后会话马上能用:适配器建好时拿不到这个 key,重新选一次当前模型。
 * 当前模型发不出请求而 key 是另一家的,换到这家列在最前的模型,与启动时的规则相同。
 */
function applyNewKey(ctx: TuiContext, provider: string): void {
  const { providerName, model, virtual } = ctx.model.info;
  const first = ctx.deps.settings?.providers?.().find((p) => p.name === provider)?.models[0];
  const own = !virtual && providerName === provider;
  const next = own ? model : ctx.deps.unavailable && !virtual ? first : undefined;
  if (next === undefined) return;
  try {
    switchModel(ctx, `${provider}/${next}`);
    ctx.persistSetup();
  } catch (error) {
    ctx.note(failed(`${errorMessage(error)}`));
  }
}

export function openLogin(ctx: TuiContext, opts: { intro?: string; provider?: string }): void {
  const s = ctx.deps.settings;
  if (!s?.providers || !s.verifyKey) {
    ctx.note(failed("settings interface not configured"));
    return;
  }
  const settings = s;
  const dialog = new LoginDialog(
    {
      providers: () => settings.providers?.() ?? [],
      verifyKey: (p, k, signal) => settings.verifyKey?.(p, k, signal) ?? Promise.resolve([]),
      ...(settings.describeModel && { describeModel: settings.describeModel }),
      ...(settings.addModel && {
        addModel: (p: string, m: ModelConfig) => {
          settings.addModel?.(p, m);
          ctx.note(said(`${p}/${m.name} added to the config`));
        },
      }),
      ...(settings.catalogProviders && { catalogProviders: settings.catalogProviders }),
      ...(settings.addProvider && {
        addProvider: (n: string, p: ProviderConfig) => {
          settings.addProvider?.(n, p);
          ctx.note(said(`${n} added to the config`));
        },
      }),
      setKey: (p, k, verified) => {
        const source = settings.providers?.().find((provider) => provider.name === p);
        settings.setKey(p, k);
        ctx.note(
          said(`key for ${p} saved to the credentials file${verified ? "" : " · not verified"}`),
        );
        if (source?.keySource === "env")
          ctx.note(
            said(`${source.env ?? "Environment key"} still takes precedence over the saved key.`),
          );
        applyNewKey(ctx, p);
      },
      ...(settings.removeKey && {
        removeKey: (p: string) => {
          settings.removeKey?.(p);
          const left = settings.providers?.().find((provider) => provider.name === p)?.keySource;
          ctx.note(
            said(
              `key for ${p} removed from the credentials file${left ? ` · a key still comes from the ${left === "env" ? "environment" : left}` : ""}`,
            ),
          );
        },
      }),
      useModel: (name, setDefault) => {
        if (!useModel(ctx, name, setDefault))
          throw new Error(
            "Model switch failed. Details are in the conversation; retry or go back.",
          );
      },
      onDone: () => ctx.dialog.close(),
      onChange: () => ctx.tui.requestRender(),
      height: () => ctx.deps.terminal.rows,
    },
    opts,
  );
  ctx.dialog.open(dialog, () => dialog.cancel());
}

// ---------- 工具集(/tools) ----------

/** 把开关落到 agent:关掉的工具不随请求发出。记一条 session/slot。 */
export function applyTools(ctx: TuiContext): void {
  const off = ctx.slots.disabledTools;
  ctx.agent.setTools(() => ctx.tools.filter((t) => !off.has(t.name)));
  if (off.size === 0) ctx.slots.lateTools.forget();
  const value = off.size === 0 ? "all" : `off: ${[...off].join(" ")}`;
  ctx.slots.state.tools = value;
  ctx.log.append({ type: "session/slot", at: now(), slot: "tools", value });
}

/** 开着却没有声明给模型的工具:为什么。规则在 src/tool-discovery.ts 的 declaredTools。 */
function unsentReason(tool: Tool, declared: readonly Tool[]): string {
  const code = codemodeSettings(tool);
  if (code)
    return code.availability === "off"
      ? "codemode.availability is off"
      : "no tool here is set to run from codemode";
  if (tool.exposure === "hidden") return "hidden from the model";
  if (tool.exposure === "deferred" || tool.exposure === "codemode")
    return declared.some((entry) => entry.name === "tool_search")
      ? "the model finds it with tool_search first"
      : "called from codemode scripts";
  if (tool.name === "tool_search") return "no tool here waits to be searched for";
  return "called from codemode scripts (codemode.mode is only)";
}

/** 只留这些工具;点了名还没连上的,连上后照样留着。 */
export function onlyTools(ctx: TuiContext, names: readonly string[]): void {
  const off = ctx.slots.disabledTools;
  off.clear();
  for (const tool of ctx.tools) if (!names.includes(tool.name)) off.add(tool.name);
  applyTools(ctx);
  ctx.slots.lateTools.only(names);
}

async function toolsCommand(ctx: TuiContext, arg: string): Promise<void> {
  const off = ctx.slots.disabledTools;
  const [sub = "", ...names] = arg.split(/\s+/).filter(Boolean);
  const late = ctx.slots.lateTools;
  const known = (n: string) => ctx.tools.some((t) => t.name === n) || late.expects(n);
  if (sub === "on" || sub === "off" || sub === "only") {
    const bad = names.filter((n) => !known(n));
    if (bad.length > 0 || names.length === 0) {
      ctx.note(
        failed(`no tool named ${bad[0] ?? "?"}`) +
          c.subtle(`  tools: ${ctx.tools.map((t) => t.name).join(" ")}`),
      );
      return;
    }
    if (sub === "only") onlyTools(ctx, names);
    else {
      for (const n of names)
        if (sub === "off") off.add(n);
        else {
          off.delete(n);
          late.allow(n);
        }
      applyTools(ctx);
    }
    ctx.note(said(`tools ${ctx.slots.state.tools}; applies from the next request`));
    return;
  }
  if (sub) {
    ctx.note(
      failed(`unknown tools action ${sub}`) + c.subtle("  on <tool> · off <tool> · only <tools>"),
    );
    return;
  }
  let changed = false;
  while (true) {
    // 个数与 token 只算随请求发出的声明,与 /pipeline、请求详情同一份来源。
    const declared = ctx.agent.declaredTools;
    const rows: PickRow[] = ctx.tools.map((t) => {
      const sent = declared.find((tool) => tool.name === t.name);
      const state = off.has(t.name)
        ? c.danger("off")
        : sent
          ? `on · ≈${toolDefinitionTokens([sent])} tok`
          : `not sent · ${unsentReason(t, declared)}`;
      return { label: t.name, note: `${state} · ${summaryLine(t.description, 200)}` };
    });
    const picked = await choose(
      ctx,
      title(
        "Tools",
        `${declared.length} of ${ctx.tools.length} sent · ≈${toolDefinitionTokens(declared)} tok`,
      ),
      rows,
      `${K.move} or 1–9 choose · ${K.enter} change · ${K.esc} back`,
    );
    if (!picked) break;
    const n = picked.row.label;
    if (off.has(n)) {
      off.delete(n);
      late.allow(n);
    } else off.add(n);
    applyTools(ctx);
    changed = true;
  }
  if (changed)
    ctx.note(said(`tools ${ctx.slots.state.tools ?? "all"}; applies from the next request`));
}

// ---------- 会话(/session) ----------

/** /session 的子命令与说明;选单与参数补全共用。 */
function sessionActions(ctx: TuiContext): { label: string; note: string }[] {
  return [
    { label: "new", note: "a fresh log with the same model and config" },
    { label: "tree", note: "browse routes, preview input, select or stop and switch" },
    { label: "extract", note: "save the current route to a new file; stay here" },
    { label: "duplicate", note: "save all routes to a new file; stay here" },
    { label: "export", note: "save all routes as an offline HTML viewer; no upload" },
    { label: "share", note: "upload that viewer as a secret GitHub gist; asks first" },
    { label: "resume", note: "search recorded conversations by text, name, model or path" },
    {
      label: "name",
      note: plainDisplayText(
        sessionName(ctx.log.events) ?? "add a display name; leave empty to clear",
      ),
    },
    { label: "directory", note: `working directory: ${ctx.cwd}` },
    { label: "list", note: "recent session files" },
    { label: "inputs", note: `${ctx.agent.queued} pending · continue, edit or remove` },
    { label: "recovery", note: "tool calls with unknown outcomes" },
  ];
}

/**
 * 内置命令的参数补全:取值固定或能列出的几个命令。与扩展命令走同一个补全接口;
 * /set 两段(槽、值)都补,补全值写成整段参数。
 */
export function argumentCompletions(
  context: () => TuiContext,
): Record<string, (typed: string) => AutocompleteItem[] | null> {
  const pick = (options: { label: string; note?: string }[], typed: string, lead = "") => {
    const items = fuzzyFilter(options, typed, (option) => option.label).map((option) => ({
      value: `${lead}${option.label}`,
      label: option.label,
      ...(option.note && { description: option.note }),
    }));
    return items.length ? items : null;
  };
  // 列表来自配置或运行状态,读不到时不补全,不打断输入。
  const safe =
    (complete: (typed: string, ctx: TuiContext) => AutocompleteItem[] | null) =>
    (typed: string): AutocompleteItem[] | null => {
      try {
        return complete(typed, context());
      } catch {
        return null;
      }
    };
  return {
    model: safe((typed, ctx) =>
      pick(
        [
          ...(ctx.deps.settings ? selectableModels(ctx.deps.settings) : []).map(
            ({ name, catalogue }) => ({ label: name, ...(catalogue && { note: FROM_CATALOGUE }) }),
          ),
          { label: "list", note: "ask the provider what it serves" },
          { label: "default", note: "save the current model as the default" },
        ],
        typed,
      ),
    ),
    login: safe((typed, ctx) =>
      pick(
        (ctx.deps.settings?.providers?.() ?? []).map((p) => ({ label: p.name, note: p.protocol })),
        typed,
      ),
    ),
    session: safe((typed, ctx) => pick(sessionActions(ctx), typed)),
    inspect: safe((typed, ctx) =>
      pick(
        INSPECT_SECTIONS.map((section) => ({ label: section.name, note: section.note(ctx) })),
        typed,
      ),
    ),
    set: safe((typed, ctx) => {
      const [slot, value] = commandParts(typed);
      if (typed.includes(" ") && isSlotName(slot))
        return pick(slotValues(ctx, slot), value, `${slot} `);
      return pick(
        SLOTS.map((label) => ({ label, note: `${slotCurrent(ctx, label)} · ${slotNote(label)}` })),
        typed,
      );
    }),
  };
}

/** 导出与分享的页面里,扩展画的工具结果;没有扩展渲染时不给。 */
const toolViews = (ctx: TuiContext, events: readonly AgentEvent[]) =>
  ctx.deps.toolRenderers &&
  renderToolViews(events, ctx.deps.toolRenderers, extensionView(ctx), ctx.cwd);

/** ask:从选单里进来的,新建会话时问用哪一份设置;打字形态不问。续接只在选择器里按动作键时问。 */
async function sessionCommand(ctx: TuiContext, arg: string, ask = false): Promise<void> {
  const sw = ctx.deps.switchSession;
  const [sub, restArg] = commandParts(arg);
  const chooseSource = async (history: boolean) => {
    const picked = await choose(ctx, title("Session setup", "which settings this session uses"), [
      ...(history
        ? [{ label: "history", note: "the settings recorded in that session; its prompt is kept" }]
        : []),
      { label: "current", note: "the settings in use now; the system prompt is rebuilt" },
      { label: "defaults", note: "your saved defaults; the system prompt is rebuilt" },
    ]);
    return picked?.row.label as "history" | "current" | "defaults" | undefined;
  };
  const need = (): boolean => {
    if (!sw) ctx.note(c.subtle("· switching sessions is not available here"));
    return !!sw;
  };
  const running = (): boolean => {
    if (ctx.work.busy) ctx.note(failed("cannot switch sessions while running; press Esc first"));
    return ctx.work.busy;
  };
  switch (sub) {
    case "": {
      const picked = await choose(
        ctx,
        title(
          "Session",
          plainDisplayText(
            [sessionName(ctx.log.events), ctx.deps.info.sessionFile].filter(Boolean).join(" · "),
          ),
        ),
        sessionActions(ctx),
        `${K.move} choose · ${K.enter} open · ${K.esc} back`,
      );
      if (picked) await sessionCommand(ctx, picked.row.label, true);
      return;
    }
    case "name": {
      if (ctx.deps.readOnlyReason) {
        ctx.note(failed(ctx.deps.readOnlyReason));
        return;
      }
      const apply = (value: string) => {
        if (!ctx.active()) throw new Error("This session is no longer active.");
        setSessionName(ctx.log, value);
        return said(`Session name: ${plainDisplayText(sessionName(ctx.log.events) ?? "Unnamed")}`);
      };
      if (restArg) ctx.note(apply(restArg));
      else
        ctx.dialog.open(
          new TextEditor(
            ctx,
            "Session name",
            "Display only. Leave empty to clear. The session file stays in place.",
            plainDisplayText(sessionName(ctx.log.events) ?? ""),
            apply,
          ),
        );
      return;
    }
    case "recovery": {
      const calls = unresolvedCalls(ctx.log.events).filter((item) => item.recovery || item.result);
      const body = [
        calls.length
          ? `${calls.length} tool ${calls.length === 1 ? "call has an unknown execution outcome" : "calls have unknown execution outcomes"}.`
          : "No tool calls with unknown outcomes are recorded.",
        ...calls.map(
          ({ call, event, recovery, result }) =>
            `\n${call.name} · ${call.id} · event #${event}\n${contentText((result ?? recovery)?.content ?? "", { images: true })}\n\nArguments\n${JSON.stringify(call.args, null, 2)}`,
        ),
      ].join("\n\n");
      ctx.dialog.open(textReview(ctx, "Recovery · results unknown", body));
      return;
    }
    case "inputs": {
      ctx.dialog.open(
        new PendingInputsView(ctx, () => {
          if (!ctx.agent.queued) return;
          if (ctx.work.preparing) {
            ctx.note(failed("Input is preparing; wait or press Esc first."));
            return;
          }
          if (ctx.deps.readOnlyReason || ctx.model.info.providerName === "none") {
            ctx.note(failed(ctx.deps.readOnlyReason ?? "Add a provider key before continuing."));
            return;
          }
          if (ctx.agent.stopping || ctx.agent.activityReceipt?.phase === "finalizing")
            throw new Error("Wait for the current turn to finish before continuing pending input.");
          ctx.dialog.close();
          if (ctx.agent.running)
            void ctx.agent
              .continuePending()
              .catch((error: unknown) => ctx.note(failed(`${errorMessage(error)}`)));
          else void runInput(ctx, () => ctx.agent.continuePending());
        }),
      );
      return;
    }
    case "directory": {
      if (!need() || running()) return;
      sw?.({ kind: "directory", ...(restArg && { directory: restArg }) });
      return;
    }
    case "new": {
      if (!need() || running()) return;
      const selected = ask ? await chooseSource(false) : undefined;
      if (ask && !selected) return;
      sw?.({ kind: "new", ...(selected && { source: selected }) });
      return;
    }
    case "tree":
      openHistoryTree(ctx);
      return;
    case "select":
    case "stop-and-switch": {
      if (!/^\d+$/.test(restArg)) {
        ctx.note(failed(`Usage: /session ${sub} POSITION`));
        return;
      }
      await selectRoute(ctx, Number(restArg), sub === "stop-and-switch");
      return;
    }
    case "extract": {
      if (restArg && !/^\d+$/.test(restArg)) {
        ctx.note(failed("Usage: /session extract [POSITION]"));
        return;
      }
      await saveSessionCopy(ctx, { kind: "route", ...(restArg && { position: Number(restArg) }) });
      return;
    }
    case "duplicate":
      if (restArg) ctx.note(failed("Usage: /session duplicate"));
      else await saveSessionCopy(ctx, { kind: "tree" });
      return;
    case "export": {
      const destination =
        restArg ||
        (await inputLine(
          ctx,
          "Export session HTML",
          "Full recorded tree. Creates a new file; existing files are kept. No upload.",
          defaultSessionHtmlPath(ctx.log.path, ctx.cwd),
        ));
      if (destination === undefined || !ctx.active()) return;
      if (!destination.trim()) throw new Error("Export path is empty.");
      const file = resolve(ctx.cwd, destination);
      // 在实际写入前固定已提交前缀;随后到达的事件属于下一份导出。
      const events = ctx.log.events;
      const views = toolViews(ctx, events);
      await writeSessionHtml(
        events,
        file,
        views,
        undefined,
        spendPrice(ctx),
        childSessionEvents(ctx),
      );
      if (ctx.active())
        ctx.note(said(`Exported HTML: ${plainDisplayText(file)} · full recorded tree · no upload`));
      return;
    }
    case "share": {
      if (restArg) {
        ctx.note(failed("Usage: /session share"));
        return;
      }
      const events = ctx.log.events;
      const views = toolViews(ctx, events);
      // 上传是对外发布:页面先生成,用户看过去向、大小和内容计数再决定。先给全文,Esc 之后再问。
      ctx.showLoader("Preparing share");
      try {
        const url = await shareSessionGist(events, views, {
          children: childSessionEvents(ctx),
          confirm: async (preview) => {
            ctx.hideLoader();
            await openDialog<void>(ctx, (done) =>
              textReview(ctx, "Share session", sharePreviewText(preview), done),
            );
            const picked = await choose(ctx, title("Upload this session?", "secret GitHub gist"), [
              { label: "Do not upload", note: "nothing leaves this machine", current: true },
              { label: "Upload", note: `${preview.bytes} bytes, readable by anyone with the link` },
            ]);
            const agreed = picked?.row.label === "Upload" && ctx.active();
            if (agreed) ctx.showLoader("Creating gist");
            return agreed;
          },
        });
        if (ctx.active())
          ctx.note(
            url
              ? said(`Shared: ${url} · download the HTML file from the gist to view it`)
              : said("Not shared. Nothing was uploaded."),
          );
      } finally {
        ctx.hideLoader();
      }
      return;
    }
    case "resume": {
      if (!need() || running()) return;
      // 不给来源就是 history:沿用会话记录里的设置。
      const resume = async (file: string, chooseSetup = false) => {
        const selected = chooseSetup ? await chooseSource(true) : undefined;
        if (chooseSetup && !selected) return;
        sw?.({ kind: "resume", file, ...(selected && { source: selected }) });
      };
      if (restArg) {
        await resume(resolveSessionFile(restArg, ctx.deps.sessionsDir ?? sessionsDir(), ctx.cwd));
        return;
      }
      const dir = ctx.deps.sessionsDir ?? sessionsDir();
      const currentFile = ctx.log.path ?? ctx.deps.info.sessionFile;
      const isCurrent = (file: string) =>
        currentFile !== undefined && resolve(file) === resolve(currentFile);
      // 只读打开的这份也列出来:选它就是重新准备,准备好才能接着写。
      // 从别的文件夹打开的,不在这个目录的列表里,从它自己的目录取。
      const sessions = () => {
        const listed = listSessions(dir, { includeMessages: true });
        const others = listed.filter((s) => !isCurrent(s.file));
        if (!ctx.deps.readOnlyReason || !currentFile) return others;
        if (others.length < listed.length) return listed;
        const home = listSessions(dirname(currentFile), { includeMessages: true });
        return [...home.filter((s) => isCurrent(s.file)), ...others];
      };
      const list = sessions();
      if (list.length === 0) {
        ctx.note(said(`No other sessions in ${dir}/.`));
        return;
      }
      const selector = new SessionSelector(
        list,
        ctx.cwd,
        (file, chooseSetup) =>
          void resume(file, chooseSetup).catch((error) =>
            ctx.note(failed(`${errorMessage(error)}`)),
          ),
        () => ctx.dialog.close(),
        () => ctx.tui.requestRender(),
        () => ctx.deps.terminal.rows,
        (file) => {
          if (!ctx.active() || ctx.dialog.component !== selector)
            throw new Error("This session list is no longer active.");
          const protectedFiles = [
            ...(currentFile ? [currentFile] : []),
            ...ctx.logs().flatMap((log) => (log.path ? [log.path] : [])),
            ...(ctx.deps.sessionFilesInUse?.() ?? []),
          ];
          try {
            deleteSession(file, protectedFiles);
          } finally {
            // 失败可能已经删掉部分旁车;只展示实际仍在磁盘上的会话。
            selector.setSessions(sessions());
          }
        },
        (file, name) => {
          if (!ctx.active() || ctx.dialog.component !== selector)
            throw new Error("This session list is no longer active.");
          if (isCurrent(file) && ctx.deps.readOnlyReason) throw new Error(ctx.deps.readOnlyReason);
          // 取写锁后追加一条 session/name;别的进程或本界面正在写的会话拿不到锁,原样报错。
          const log = EventLog.load(file, { attach: true });
          try {
            setSessionName(log, name);
            log.recording?.flush();
            if (log.recording?.error) throw new Error(log.recording.error);
          } finally {
            log.recording?.dispose();
          }
          selector.setSessions(sessions());
        },
      );
      ctx.dialog.open(selector);
      return;
    }
    case "list":
      ctx.note(sessionsList(ctx));
      return;
    default:
      ctx.note(
        failed(`unknown session action ${sub}`) +
          c.subtle(
            "  new · name [NAME] · tree · extract [POSITION] · duplicate · export [FILE.html] · share · select POSITION · stop-and-switch POSITION · resume [file] · directory [path] · list · inputs",
          ),
      );
  }
}

// ---------- 记忆(/memory) ----------

function memoryState(ctx: TuiContext) {
  const memory = ctx.deps.memory;
  if (!memory) return undefined;
  const files = [memory.project, memory.user].filter((f): f is string => !!f);
  const all = files.flatMap((file) =>
    (existsSync(file) ? memoryEntries(readFileSync(file, "utf8")) : []).map((text, i) => ({
      file,
      i: i + 1,
      text,
    })),
  );
  return { files, all };
}

function memoryList(ctx: TuiContext): string {
  const m = memoryState(ctx);
  if (!m) return said("memory is off. Start with --memory or set prompt.memory: true");
  if (m.all.length === 0) return said(`no memories. files: ${m.files.join(", ")}`);
  const lines = [
    `${c.muted("Memory")} ${c.text(`${m.all.length} entries`)}  ${c.subtle("injected at the start of the next session")}`,
  ];
  m.all.forEach((x, k) => {
    lines.push(`  ${c.text(String(k + 1).padStart(2))} ${c.text(x.text)}  ${c.subtle(x.file)}`);
  });
  return lines.join("\n");
}

async function memoryCommand(
  ctx: TuiContext,
  arg: string,
  opts: { ask?: boolean } = {},
): Promise<void> {
  const m = memoryState(ctx);
  if (!m) {
    ctx.note(memoryList(ctx));
    return;
  }
  const [sub = "", ...rest] = arg.split(/\s+/).filter(Boolean);
  const { note } = ctx;
  switch (sub) {
    case "": {
      const picked = await choose(
        ctx,
        title("Memory", `${m.all.length} entries · ${m.files.join(", ")}`),
        [
          { label: "show", note: "list every entry" },
          { label: "forget", note: "pick one entry to remove" },
          { label: "clear", note: "remove every entry (asks first)" },
        ],
      );
      if (picked) await memoryCommand(ctx, picked.row.label, { ask: true });
      return;
    }
    case "show":
      note(memoryList(ctx));
      return;
    case "clear": {
      // 选单里来的问一句;打字 /memory clear 是明说的,不问。
      if (
        opts.ask &&
        !(await confirm(ctx, `remove all ${m.all.length} memories?`, "clear the memory files"))
      )
        return;
      const n = m.files.reduce((acc, f) => acc + clearMemory(f), 0);
      note(said(`cleared ${n} memories`));
      return;
    }
    case "forget": {
      let idx = Number(rest[0]);
      if (!rest[0]) {
        if (m.all.length === 0) {
          note(said("no memories"));
          return;
        }
        const picked = await choose(
          ctx,
          title("Forget", "the entry is removed from its file"),
          m.all.map((x, k) => ({ label: String(k + 1), note: `${x.text}  ${x.file}` })),
        );
        if (!picked) return;
        idx = Number(picked.row.label);
      }
      const target = m.all[idx - 1];
      if (!target) {
        note(failed(`no entry ${rest[0] ?? "?"} (${m.all.length} total)`));
        return;
      }
      note(said(`removed: ${forgetMemory(target.file, target.i)}`));
      return;
    }
    default:
      note(failed(`unknown memory action ${sub}`) + c.subtle("  show · forget [N] · clear"));
  }
}

// ---------- 复制与压缩 ----------

/** 按 Markdown 结构取代码正文,不把围栏、列表或引用的外层标记复制进去。 */
export function codeBlocks(text: string): string[] {
  const parser = new Marked();
  const out: string[] = [];
  parser.walkTokens(parser.lexer(text), (token) => {
    if (token.type === "code") out.push(token.text);
  });
  return out;
}

function lastReply(ctx: TuiContext): string | undefined {
  const last = [...ctx.log.events].reverse().find((e) => e.type === "assistant/message" && e.text);
  if (last?.type === "assistant/message") return last.text;
  ctx.note(failed("nothing to copy yet"));
  return undefined;
}

function copyToClipboard(ctx: TuiContext, text: string, what: string): void {
  ctx.deps.terminal.write(copySequence(text));
  ctx.note(c.subtle(`· copied ${what} (${text.length} chars) to the clipboard`));
}

/** app.message.copy:整条上一条回复,不弹代码块选单。 */
export function copyLastReply(ctx: TuiContext): void {
  const text = lastReply(ctx);
  if (text !== undefined) copyToClipboard(ctx, text, "the last reply");
}

/** /copy [N]:上一条回复,或它的第 N 个代码块;没给 N 而有代码块时选。写进系统剪贴板(OSC 52)。 */
async function copyCommand(ctx: TuiContext, arg: string): Promise<void> {
  const reply = lastReply(ctx);
  if (reply === undefined) return;
  const blocks = codeBlocks(reply);
  let n: number | undefined;
  if (arg.trim()) {
    n = Number(arg.trim());
    if (!Number.isInteger(n) || n < 1 || n > blocks.length) {
      ctx.note(
        failed(
          `the last reply has ${plural(blocks.length, "code block")}; /copy N with N in that range`,
        ),
      );
      return;
    }
  } else if (blocks.length > 0) {
    const picked = await choose(ctx, title("Copy", "to the clipboard"), [
      { label: "reply", note: `the whole reply · ${reply.length} chars` },
      ...blocks.map((b, i) => ({
        label: `block ${i + 1}`,
        note: `${summaryLine(b, 50)} · ${b.length} chars`,
      })),
    ]);
    if (!picked) return;
    if (picked.row.label !== "reply") n = Number(picked.row.label.slice(6));
  }
  const text = n === undefined ? reply : (blocks[n - 1] as string);
  copyToClipboard(ctx, text, n === undefined ? "the last reply" : `code block ${n}`);
}

// ---------- 面板 ----------

/** /help keys:每个动作、它当前的键和改法。续行缩到动作名下面。 */
function keyActionsText(width: number): string {
  const groups = bindingGroups();
  // 键多的动作不把整列撑宽:过长的自己占满,后面照常隔两格。
  const column = Math.min(
    26,
    Math.max(...groups.flatMap(({ rows }) => rows.map(({ keys }) => visibleWidth(keys)))),
  );
  return [
    c.bold(c.text("Rebind")),
    ...[
      'Under "keybindings" in the config: { "app.inspector": "ctrl+y" }',
      "A list binds several keys; an empty list disables the action.",
      "Applied by /reload or at the next start.",
    ].flatMap((line) => hangLine(`  ${c.muted(line)}`, width)),
    ...groups.flatMap(({ heading, rows }) =>
      helpSection(
        heading,
        rows.flatMap(({ id, keys, description }) =>
          hangLine(
            `  ${c.text(keys + " ".repeat(Math.max(0, column - visibleWidth(keys))))}  ${c.muted(description)} ${c.subtle(`· ${id}`)}`,
            width,
            column + 4,
          ),
        ),
      ),
    ),
  ].join("\n");
}

/** 全屏才有自己的对话搜索;主屏模式用终端自带的。 */
function findInConversation(ctx: TuiContext): void {
  if (isViewportTUI(ctx.tui)) ctx.tui.openSearch();
  else ctx.note(said("Use your terminal's own search here; Clarook's works in fullscreen mode."));
}

/** 把一段文字放进输入框;有草稿时先问。 */
async function fillDraft(ctx: TuiContext, text: string, chat = false): Promise<void> {
  if (ctx.inputReading) {
    ctx.note(said("Reading clipboard… Draft unchanged; choose again afterward."));
    return;
  }
  const draft = ctx.editor.getExpandedText();
  try {
    const shown = truncateToWidth(plainDisplayText(text).trim().replace(/\s+/g, " "), 60);
    if (draft && !(await confirm(ctx, "Replace the current draft?", `Fill ${shown}`))) return;
    if (ctx.inputReading || ctx.editor.getExpandedText() !== draft) {
      ctx.note(said("Draft changed while choosing. Kept it; choose again."));
      return;
    }
    ctx.editor.setText(text);
    ctx.view.shellAsText = chat;
    ctx.tui.requestRender();
  } catch (error) {
    ctx.note(failed(`${errorMessage(error)}`));
  }
}

/** 搜索以前的输入:先列本会话的,再在后台由新到旧读本目录的会话文件,边读边列。 */
export async function openInputHistory(ctx: TuiContext): Promise<void> {
  let open = true;
  const list = new InputHistory(
    ({ text, chat }) => void fillDraft(ctx, text, chat),
    () => {
      open = false;
      ctx.dialog.close();
    },
    () => ctx.tui.requestRender(),
    () => ctx.deps.terminal.rows,
  );
  list.add(typedInputs(ctx.log.events).reverse());
  ctx.dialog.open(list, () => {
    open = false;
  });
  const { deps } = ctx;
  const dir = deps.sessionsDir ?? sessionsDir(undefined, ctx.cwd);
  try {
    for await (const inputs of pastInputs(dir, ctx.cwd, [deps.info.sessionFile])) {
      if (!open) return;
      list.add(inputs);
      ctx.tui.requestRender();
    }
  } catch (error) {
    ctx.note(failed(`Earlier sessions could not be read: ${errorMessage(error)}`));
  }
  list.done();
  ctx.tui.requestRender();
}

/** Ctrl+P:命令面板。条目来自命令表、配置里的模型、技能、模板、每个供应商的登录。 */
export function openPalette(ctx: TuiContext): void {
  try {
    const commands = commandCatalogue(ctx);
    const items: PaletteItem[] = [
      {
        kind: "command",
        label: "Keyboard shortcuts",
        note: "Read keys without changing your draft",
        run: () => openShortcutHelp(ctx),
      },
      {
        kind: "command",
        label: "Find in conversation",
        note: `Search the text on screen and above · ${keyLabel("tui.altScreen.search")}`,
        run: () => findInConversation(ctx),
      },
      {
        kind: "command",
        label: "Search earlier inputs",
        note: `What you sent in this folder before · ${keyLabel("app.history.search")}`,
        run: () => void openInputHistory(ctx),
      },
    ];
    for (const cmd of commands.filter(
      (entry) => entry.kind === "command" || entry.kind === "extension",
    )) {
      items.push({
        kind: "command",
        label: `/${cmd.name}`,
        note: cmd.kind === "extension" ? `extension · ${cmd.description}` : cmd.description,
        run: () => {
          if (cmd.name === "compact") void fillDraft(ctx, "/compact ");
          else void command(ctx, `/${cmd.name}`);
        },
      });
    }
    for (const shortcut of ctx.deps.shortcuts ?? [])
      items.push({
        kind: "command",
        label: `${shortcut.key} ${shortcut.description ?? "Extension action"}`,
        note: `extension shortcut · ${shortcut.source}`,
        run: () => ctx.runShortcut(shortcut),
      });
    for (const flag of ctx.deps.extensionFlags ?? [])
      items.push({
        kind: "setting",
        label: `extension --${flag.name}`,
        note: `${flag.description ?? flag.type} · ${flag.source} · next session`,
        run: () =>
          void extensionFlagSetting(ctx, flag).catch((error) =>
            ctx.note(failed(errorMessage(error))),
          ),
      });
    for (const def of PRESET_SETTINGS) {
      items.push({
        kind: "setting",
        label: `settings ${def.key}`,
        note: `${setupGuide(def).title} · ${def.note} · ${SETTING_GROUPS.find((group) => group.id === def.group)?.title}`,
        run: () => void command(ctx, `/settings ${def.key}`),
      });
    }
    for (const def of MCP_SERVER_SETTINGS) {
      const servers = ctx.deps.mcpPolicy?.entries() ?? [];
      for (const server of servers)
        items.push({
          kind: "setting",
          label: `MCP ${plainDisplayText(server.name)} · ${def.field}`,
          note: `${def.note} · ${plainDisplayText(server.source)}`,
          run: () =>
            void command(ctx, `/settings mcp ${encodeURIComponent(server.name)} ${def.field}`),
        });
      if (!servers.length)
        items.push({
          kind: "setting",
          label: `settings ${def.key}`,
          note: def.note,
          run: () => void command(ctx, `/settings ${def.key}`),
        });
    }
    const s = ctx.deps.settings;
    if (s)
      items.push(...modelItems(ctx, selectableModels(s), (name) => useModel(ctx, name, false)));
    for (const p of s?.providers?.() ?? []) {
      items.push({
        kind: "login",
        label: `login ${p.name}`,
        note: p.keySource ? `key set (${p.keySource})` : "key missing",
        run: () => openLogin(ctx, { provider: p.name }),
      });
    }
    for (const entry of commands.filter(
      (command) => command.kind === "template" || command.kind === "skill",
    )) {
      items.push({
        kind: entry.kind,
        label: `/${entry.name}`,
        note: entry.description,
        run: () => void fillDraft(ctx, `/${entry.name} `),
      });
    }
    const palette = new Palette(
      items,
      () => ctx.dialog.close(),
      () => ctx.tui.requestRender(),
      () => ctx.deps.terminal.rows,
    );
    ctx.dialog.open(palette);
  } catch (error) {
    ctx.note(failed(`${errorMessage(error)}`));
  }
}

// ---------- 设置(/settings) ----------

async function extensionFlagSetting(
  ctx: TuiContext,
  flag: import("./extensions.js").LoadedExtensionFlag,
): Promise<void> {
  const def = settingDef("extensionOptions");
  if (!def || !ctx.deps.settings) {
    ctx.note(failed("Settings interface is unavailable."));
    return;
  }
  const configured = resolveExtensionOptions(
    [...new Set((ctx.deps.extensionFlags ?? []).map((definition) => definition.source))],
    ctx.cwd,
    ctx.deps.extensionFlags ?? [],
    (getSetting(ctx.deps.settings.settingLayers?.().defaults ?? {}, "extensionOptions") ??
      {}) as import("./extensions.js").ExtensionOptions,
  );
  const source = resolve(ctx.cwd, flag.source);
  const value = configured[source]?.[flag.name] ?? flag.default;
  const selected =
    flag.type === "boolean"
      ? (
          await choose(ctx, `Extension --${flag.name} · next session`, [
            { label: "true", current: value === true },
            { label: "false", current: value === false },
          ])
        )?.row.label
      : await inputLine(
          ctx,
          `Extension --${flag.name}`,
          "Saved for the next session",
          String(value ?? ""),
        );
  if (selected === undefined) return;
  const next = {
    ...configured,
    [source]: {
      ...configured[source],
      [flag.name]: flag.type === "boolean" ? selected === "true" : selected,
    },
  };
  const result = await changeSetting(ctx, def, next, "defaults");
  ctx.note(result.ok ? said(result.message) : failed(result.message));
}

async function mcpSettingsCommand(
  ctx: TuiContext,
  arg: string,
  requestedField?: string,
): Promise<void> {
  const access = ctx.deps.mcpPolicy;
  const entries = access?.entries() ?? [];
  if (!access || !entries.length) {
    ctx.note(said("No prepared MCP servers. Configure a server, then reload resources."));
    return;
  }
  const match = /^(\S+)?\s*(\S+)?\s*([\s\S]*)$/.exec(arg.trim());
  let server = match?.[1] ? decodeURIComponent(match[1]) : undefined;
  let field = requestedField ?? match?.[2];
  const supplied = match?.[3]?.trim();
  if (!server) {
    const rows: PickRow[] = entries.map((entry) => ({
      label: plainDisplayText(entry.name),
      note: `${MCP_EXPOSURE_LABELS[entry.exposure]} · ${plainDisplayText(entry.source)}${entry.editable ? "" : entry.untrusted ? " · untrusted project, not in use" : " · extension-owned, read only"}`,
    }));
    const picked = await choose(ctx, "MCP settings · configuration source", rows);
    server = picked ? entries[rows.indexOf(picked.row)]?.name : undefined;
    if (!server) return;
  }
  const entry = entries.find((item) => item.name === server);
  if (!entry) throw new Error(`No prepared MCP server: ${server}`);
  if (!field) {
    const picked = await choose(
      ctx,
      `MCP ${plainDisplayText(server)} · saved in ${plainDisplayText(entry.source)}`,
      MCP_SERVER_SETTINGS.map((def) => ({
        label: def.field,
        note: `${def.note} · ${def.field === "exposure" ? MCP_EXPOSURE_LABELS[entry.exposure] : JSON.stringify(entry.toolExposure)}`,
      })),
    );
    field = picked?.row.label;
    if (!field) return;
  }
  const def = MCP_SERVER_SETTINGS.find((item) => item.field === field);
  if (!def) throw new Error("MCP settings accept exposure or toolExposure.");
  if (!entry.editable) {
    ctx.note(
      said(
        entry.untrusted
          ? "This server comes from an untrusted project's .mcp.json and is not in use. Trust the folder to use and edit it."
          : "This server is owned by an extension. Update its registration in that extension.",
      ),
    );
    return;
  }
  if (entry.overriddenFields?.includes(def.field)) {
    ctx.note(
      said(
        `A startup flag overrides ${def.field}. Restart without that flag to change this field.`,
      ),
    );
    return;
  }
  let value = supplied;
  if (!value) {
    if (def.type === "enum") {
      const picked = await choose(
        ctx,
        `MCP ${plainDisplayText(server)} · ${def.field}`,
        (def.values ?? []).map((choice) => ({
          label: MCP_EXPOSURE_LABELS[choice.label as McpExposure],
          note: `${choice.note ?? ""}${choice.label === entry.exposure ? " · current" : ""}`,
          current: choice.label === entry.exposure,
        })),
      );
      value = def.values?.find(
        (choice) => MCP_EXPOSURE_LABELS[choice.label as McpExposure] === picked?.row.label,
      )?.label;
    } else {
      value = await inputLine(
        ctx,
        `MCP ${plainDisplayText(server)} · per-tool rules`,
        "JSON object: exact remote names win, then the first matching * pattern. Resource tools follow server exposure.",
        JSON.stringify(entry.toolExposure),
      );
    }
    if (value === undefined) return;
  }
  const parsed = parseSetting(def, value);
  await access.update(server, def.field, parsed);
  if (!ctx.active()) return;
  ctx.note(
    said(
      `MCP ${plainDisplayText(server)} · ${def.field} saved to ${plainDisplayText(entry.source)}. Tool declarations apply from the next request.`,
    ),
  );
  ctx.updateStatus();
}

/** /settings:无参数开全屏设置表;/settings key 定位到那一行;/settings key value 直接落。 */
async function settingsCommand(ctx: TuiContext, arg: string): Promise<void> {
  const [key = "", ...rest] = arg.trim().split(/\s+/);
  if (key === "mcp") {
    await mcpSettingsCommand(ctx, arg.trim().slice(3).trim());
    return;
  }
  const dynamic = settingDef(key);
  if (dynamic?.target === "mcp-server") {
    await mcpSettingsCommand(ctx, "", dynamic.field);
    return;
  }
  if (key === "extensionOptions" && !rest.length && ctx.deps.extensionFlags?.length) {
    const picked = await choose(
      ctx,
      "Extension flags · next session",
      ctx.deps.extensionFlags.map((flag) => ({
        label: `--${flag.name}`,
        note: `${flag.description ?? flag.type} · ${flag.source}`,
      })),
    );
    const selected =
      picked && ctx.deps.extensionFlags.find((flag) => `--${flag.name}` === picked.row.label);
    if (selected) await extensionFlagSetting(ctx, selected);
    return;
  }
  if (key && rest.length > 0) {
    const parsed = parseTyped(arg);
    if (typeof parsed === "string") {
      ctx.note(failed(parsed));
      return;
    }
    // 当场生效,能存就写回配置。改了什么已由设置事实那一行说明,这里只接着说何时生效、存没存。
    const result = await changeSetting(ctx, parsed.def, parsed.value, "both");
    if (!result.ok) ctx.note(failed(result.message));
    else ctx.note(result.detail ? c.muted(`  ${result.detail}`) : said(result.message));
    return;
  }
  const view = settingsView(ctx);
  if (key && !view.focus(key)) {
    ctx.note(failed(`unknown setting ${key}`) + c.subtle("  /settings lists them"));
    return;
  }
  ctx.dialog.open(view);
}

/** Agent setup 与管线图互为入口;Esc 回到打开它的那一个。 */
function settingsView(ctx: TuiContext, onClose = () => ctx.dialog.close()): SetupView {
  const view: SetupView = new SetupView({
    ctx,
    set: (def, value, scope, follow) => changeSetting(ctx, def, value, scope, follow),
    open: (text) => {
      void command(ctx, text);
    },
    pipeline: () => openPipeline(ctx, () => ctx.dialog.open(view)),
    onClose,
    onChange: () => ctx.tui.requestRender(),
  });
  return view;
}

function openPipeline(ctx: TuiContext, back = () => ctx.dialog.close()): void {
  const view: PipelineView = new PipelineView({
    ctx,
    set: (def, value, scope) => changeSetting(ctx, def, value, scope),
    open: (text) => {
      ctx.dialog.close();
      void command(ctx, text);
    },
    parameters: (key) => {
      const setup = settingsView(ctx, () => ctx.dialog.open(view));
      setup.focus(key);
      ctx.dialog.open(setup);
    },
    onClose: back,
    onChange: () => ctx.tui.requestRender(),
  });
  ctx.dialog.open(view);
}

// ---------- 分发 ----------

/** 等待浏览器跳转的 MCP 登录:服务器名到“交回跳转地址”的入口。 */
const pendingMcpLogins = new Map<string, (text: string) => void>();

/**
 * 一条命令。弹了选单就返回(选单里的后续在后台走完),没弹的等做完;调用方与测试都不必等人来选。
 */
export async function command(
  ctx: TuiContext,
  text: string,
  opts: { deliverAs?: DeliverAs } = {},
): Promise<void> {
  // 先挂信号再分发:选单可能在分发的同步段里就打开。
  const opened = new Promise<void>((resolve) => {
    ctx.dialog.onOpen = resolve;
  });
  const flow = dispatch(ctx, text, opts)
    .finally(() => {
      if (ctx.active()) ctx.persistSetup();
    })
    .catch((err: unknown) => ctx.note(failed(`${errorMessage(err)}`)));
  try {
    await Promise.race([flow, opened]);
  } finally {
    ctx.dialog.onOpen = undefined;
  }
}

/**
 * 扩展命令失败时把命令名、扩展来源与错误类型放进同一条消息;消息正文仍由 errorMessage 归一。
 * 外层 command 只拿到一个错误,不带来源时无法判断是哪个扩展出错。
 */
function extensionCommandError(name: string, source: string | undefined, error: unknown): string {
  let label = "";
  try {
    const kind = error instanceof Error ? error.name : "";
    if (kind && kind !== "Error") label = `${kind}: `;
  } catch {
    // 错误对象自己的元数据不可读时只保留消息。
  }
  return `/${name}${source ? ` (${source})` : ""}: ${label}${errorMessage(error)}`;
}

/** 只拆首个名称;正文里的换行、缩进与连续空格属于用户内容。 */
async function dispatch(
  ctx: TuiContext,
  text: string,
  opts: { deliverAs?: DeliverAs },
): Promise<void> {
  const [cmd, arg] = commandParts(text.replace(/^\//, ""));
  // 自定义命令保留原始调用,供消息接纳后清理草稿;内置命令仍立即接管输入。
  const entry = commandCatalogue(ctx).find((entry) => entry.name === cmd);
  // 只读会话只放行命令表上标了 readOnly 的内置命令;未知名、扩展、模板与技能都被拒。
  if (ctx.deps.readOnlyReason && !(entry?.kind === "command" && entry.readOnly)) {
    ctx.note(failed(ctx.deps.readOnlyReason));
    return;
  }
  if (entry?.kind === "extension") {
    if (!ctx.active()) return;
    if (ctx.work.busy) {
      ctx.note(said("Work is running. Wait or press Esc first; your draft is kept."));
      return;
    }
    if (ctx.editor.getExpandedText().trim() === text.trim()) ctx.editor.setText("");
    ctx.agent.allowExtensionWork();
    const host = commandUI(ctx);
    try {
      await entry.extension.handler(
        arg,
        commandContext({ cwd: ctx.cwd, log: ctx.log }, host.ui, extensionSessionControl(ctx)),
      );
    } catch (error) {
      throw new Error(extensionCommandError(cmd, entry.extension.source, error), { cause: error });
    } finally {
      host.dispose();
    }
    return;
  }
  if (entry?.kind === "template" || entry?.kind === "skill") {
    ctx.note(expanding(entry));
    await submitMessage(ctx, text, text, opts, () => expandEntry(entry, arg));
    return;
  }
  if (cmd !== "shell" && ctx.editor.getExpandedText().trim() === text.trim())
    ctx.editor.setText("");
  if (!entry) {
    ctx.note(
      failed(`unknown command /${cmd}`) +
        c.subtle(
          elsewhere(cmd)
            ? `  here: ${elsewhere(cmd)}`
            : `  /help lists the commands · ${keyLabel("app.palette")} searches everything`,
        ),
    );
    return;
  }
  const name: CommandName = entry.name;
  switch (name) {
    case "mcp": {
      const [action, server, ...more] = arg.split(/\s+/).filter(Boolean);
      const usage = "Usage: /mcp · /mcp login SERVER [REDIRECT_ADDRESS] · /mcp logout SERVER";
      if (!action) ctx.note(mcpList(ctx));
      else if (!server || (action !== "login" && action !== "logout")) ctx.note(failed(usage));
      else if (action === "login" && more.length === 1) {
        // 浏览器在另一台机器上:本机回调收不到跳转,用户把跳转到的地址交回给等待中的登录。
        const paste = pendingMcpLogins.get(server);
        if (paste) paste(more[0] as string);
        else ctx.note(failed(`No sign-in to ${plainDisplayText(server)} is waiting.`));
      } else if (more.length) ctx.note(failed(usage));
      else if (action === "logout") ctx.note(said(mcpLogout(server, loadConfig().config, ctx.cwd)));
      else {
        let paste = (_text: string) => {};
        const pasted = new Promise<string>((resolve) => {
          paste = resolve;
        });
        pendingMcpLogins.set(server, paste);
        try {
          // 授权页地址留在正文里:浏览器打不开或在另一台机器上时可以手动复制。
          const message = await mcpLogin(server, loadConfig().config, ctx.cwd, {
            project: ctx.deps.mcpPolicy?.projectInUse() ?? false,
            pasted,
            open: (url) => {
              ctx.note(
                said(
                  `Open this page to sign in to ${plainDisplayText(server)}:\n${url}\nIf the browser runs on another machine, paste the address it ends on: /mcp login ${plainDisplayText(server)} ADDRESS`,
                ),
              );
              openUrl(url);
            },
            // 这台服务器此前因为没有凭据连不上:只重开它,不重载扩展。运行中或会话已换掉时不动连接。
            connect: async () => {
              if (!ctx.active() || ctx.work.busy) return undefined;
              const mcp = ctx.deps.mcp;
              if (mcp?.statuses().find((status) => status.name === server)?.phase === "ready")
                return "Its open connection uses the new credentials.";
              const status = await mcp?.reconnect?.(server);
              if (!status) return undefined;
              return status.phase === "ready"
                ? `Connected · ${status.toolCount} tools.`
                : `Connecting failed: ${plainDisplayText(status.error ?? "unknown error")}`;
            },
          });
          if (ctx.active()) ctx.note(said(message));
        } finally {
          if (pendingMcpLogins.get(server) === paste) pendingMcpLogins.delete(server);
        }
      }
      break;
    }
    case "llama":
      await llamaCommand(ctx, arg);
      break;
    case "reload":
      if (arg) ctx.note(failed("Usage: /reload"));
      else if (!ctx.deps.switchSession)
        ctx.note(said("Resource reload is not available in this host."));
      else await ctx.deps.switchSession({ kind: "reload" });
      break;
    case "resources":
      ctx.dialog.open(
        textReview(
          ctx,
          "Session resources",
          resourcesText({
            events: ctx.log.events,
            skills: ctx.skills,
            templates: ctx.templates,
            commands: ctx.commands,
            ...(ctx.deps.resources && { prepared: ctx.deps.resources }),
            ...(ctx.deps.mcp && { statuses: ctx.deps.mcp.statuses() }),
          }),
        ),
      );
      break;
    case "help":
      if (arg === "update")
        ctx.note(
          said(
            `Clarook ${installedVersion() ?? "(version unavailable)"}\nExit Clarook, then update:\n${UPDATE_COMMAND}\nCheck at startup: /settings checkUpdates (saved defaults, next start).\nUpdates are never installed automatically. Your config and sessions stay outside the installation. For source checkouts, update the checkout instead.`,
          ),
        );
      // 独立的一页,打开停在第一屏;对话里不留东西。按宽度排版:窗口变宽变窄时续行仍缩在说明列下。
      else if (arg === "keys")
        ctx.dialog.open(textReview(ctx, "Help · keys", (width) => keyActionsText(width)));
      else ctx.dialog.open(textReview(ctx, "Help", (width) => helpText(ctx, width)));
      break;
    case "trust": {
      if (arg) {
        ctx.note(failed("Usage: /trust"));
        break;
      }
      if (ctx.work.busy) {
        ctx.note(failed("cannot trust this folder while running; press Esc first"));
        break;
      }
      const status = projectTrustStatus(ctx.cwd, ctx.deps.projectTrust);
      // 别处刚信任过这个目录时,这个会话是按未受信准备的:许可在,资源没有载入。
      if (status)
        ctx.note(
          said(
            ctx.deps.mcpPolicy?.projectInUse() === false
              ? `${status}\nThis session was prepared before that; /reload loads its project resources.`
              : status,
          ),
        );
      else if (!ctx.deps.switchSession)
        ctx.note(said("Trusting a folder is not available in this host."));
      else await ctx.deps.switchSession({ kind: "reload", trust: true });
      break;
    }
    case "quit":
      ctx.exit();
      break;
    case "stop":
      if (!ctx.work.busy && stopCodeReview(ctx, "stopped with /stop")) break;
      ctx.work.interrupt();
      break;
    case "tasks":
      ctx.dialog.open(new TasksView(ctx));
      break;
    case "inspect":
      await inspectCommand(ctx, arg);
      break;
    case "set":
      await setCommand(ctx, arg);
      break;
    case "settings":
      await settingsCommand(ctx, arg);
      break;
    case "pipeline":
      if (arg) ctx.note(failed("Usage: /pipeline"));
      else openPipeline(ctx);
      break;
    case "edit":
      await editDispatch(ctx, arg);
      break;
    case "model":
      await modelCommand(ctx, arg);
      break;
    case "login":
      openLogin(ctx, arg ? { provider: arg } : {});
      break;
    case "tools":
      await toolsCommand(ctx, arg);
      break;
    case "session":
      await sessionCommand(ctx, arg);
      break;
    case "files":
      if (arg) ctx.note(failed("Usage: /files"));
      else await filesCommand(ctx);
      break;
    case "diff":
      if (arg) ctx.note(failed("Usage: /diff"));
      else diffCommand(ctx);
      break;
    case "review":
      await reviewCommand(ctx, arg);
      break;
    case "btw":
      btwCommand(ctx, arg);
      break;
    case "loop":
      loopCommand(ctx, arg);
      break;
    case "goal":
      await goalCommand(
        ctx,
        arg,
        (condition) => submitMessage(ctx, condition, condition, opts),
        () => {
          if (!submitRefused(ctx)) return false;
          // 提示里说草稿留着:这一行已被清掉,放回去。
          if (!ctx.editor.getExpandedText()) ctx.editor.setText(text);
          return true;
        },
      );
      break;
    case "memory":
      await memoryCommand(ctx, arg);
      break;
    case "compact":
      if (ctx.work.busy) {
        ctx.note(failed("cannot compact while running; press Esc first"));
        break;
      }
      await runInput(
        ctx,
        async () => {
          const log = ctx.log;
          const events = log.events;
          const preview = await compactionPreview(ctx);
          const checked = await ctx.work.runOperation(
            {
              action: "compact",
              current: { file: ctx.deps.info.sessionFile, cwd: ctx.cwd },
              target: { instructions: arg },
              preparation: {
                events,
                window: ctx.compaction.window,
                targetTokens: ctx.threshold(),
                reason: "manual",
                boundary: "manual",
                willRetry: false,
                ...(ctx.compaction.preservation && { preservation: ctx.compaction.preservation }),
              },
            },
            {
              validate() {
                if (!ctx.active() || ctx.log !== log || log.events !== events)
                  throw new Error("The session changed; no compaction was started.");
              },
              accept(event, replacement) {
                // 扩展给了替换正文时,当前策略不会跑,它的预告不适用;压不动的原因由压缩后的回执说。
                if (!replacement && !preview.reason)
                  ctx.note(said(`compact: ${plainDisplayText(preview.text)}`));
                return ctx.agent.compact(event.target.instructions, {
                  events,
                  result:
                    replacement?.kind === "compaction"
                      ? {
                          action: "replace",
                          compaction: replacement.value,
                          source: replacement.source,
                        }
                      : undefined,
                });
              },
            },
          );
          if (checked.status === "accepted") return checked.value;
          if (checked.status === "vetoed")
            ctx.note(said(`Session operation vetoed by ${checked.source}.`));
          return undefined;
        },
        "compacting",
      );
      break;
    case "copy":
      await copyCommand(ctx, arg);
      break;
    case "shell":
      await enterShell(ctx, arg);
      break;
    default:
      // 穷尽检查:COMMANDS 里每个名字都要有分支,漏了这里的类型不是 never,编译报错。
      throw new Error(`unhandled command /${name satisfies never}`);
  }
}
