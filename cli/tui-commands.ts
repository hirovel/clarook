// 输入:提交用户消息与 / 命令。无参数的内置命令按需要弹选单。
// 打字形态(/set execution parallel)仍然认,给脚本、测试与熟手,帮助里不列。
// COMMANDS保存内置条目;commandCatalogue统一补全、面板、帮助和分发的名称优先级。
// (查看类在下半部分,编辑类在 tui-edit,槽类在 tui-slots,选单在 tui-menu)。

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Marked } from "marked";
import type { DeliverAs } from "../src/agent.js";
import { formatCacheWarmingStatus } from "../src/cache-warming.js";
import type { ModelConfig, ProviderConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { contextBreakdown, estimateTokens, toolDefinitionTokens } from "../src/context.js";
import {
  costReading,
  fmtCost,
  fmtCostApprox,
  PLACEHOLDER_EVENT,
  type Price,
  UsageAccumulator,
  type UsageTotals,
} from "../src/cost.js";
import { type AgentEvent, isConversationRequest, now } from "../src/events.js";
import type { ImageInput } from "../src/images.js";
import { EventLog } from "../src/log.js";
import { EFFORT_LEVELS, parseEffort } from "../src/provider.js";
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
  type SettingDef,
  settingDef,
} from "../src/settings.js";
import { setupGuide } from "../src/setup.js";
import { ownEventsStart } from "../src/subagent.js";
import { systemAt, systemParts, systemText } from "../src/system-prompt.js";
import { contentText } from "../src/tool-result.js";
import { expandFileRefs, fileRefs } from "./attachments.js";
import { sessionsDir } from "./bootstrap.js";
import { hitRate, missCause, missCauseText, sharpCacheDrop } from "./cache-cold.js";
import { firstLine, thesisLines } from "./cards.js";
import { imageFromPath } from "./clipboard-input.js";
import { commandCatalogue, commandParts, expandEntry } from "./command-catalogue.js";
import { commandUI, extensionView } from "./extension-ui.js";
import { commandContext, resolveExtensionOptions } from "./extensions.js";
import { isGoalCheck } from "./goal.js";
import { cutAtWord, fmtTok } from "./inspector-format.js";
import {
  collectRequests,
  type RequestRecord,
  requestPrefix,
  requestUsage,
} from "./inspector-requests.js";
import { appBindingRows, K, keyLabel, pairLabel } from "./keybindings.js";
import { describeStatus } from "./mcp/bridge.js";
import { mcpLogin, mcpLogout } from "./mcp/login.js";
import { PipelineView } from "./pipeline-view.js";
import { skillSizeHint, skillSources } from "./prompt.js";
import { describeInferred } from "./registry.js";
import { resourcesText } from "./resources.js";
import { defaultSessionHtmlPath, writeSessionHtml } from "./session-export.js";
import { SessionSelector } from "./session-selector.js";
import { sharePreviewText, shareSessionGist } from "./session-share.js";
import { PendingInputsView, textReview } from "./session-view.js";
import { deleteSession, listSessions, resolveSessionFile, sessionRows } from "./sessions.js";
import { SetupView } from "./setup-view.js";
import { childName, TasksView } from "./task-view.js";
import { copySequence, openUrl } from "./terminal-extras.js";
import { c } from "./theme.js";
import { renderToolViews } from "./tool-renderers.js";
import { clearMemory, forgetMemory, memoryEntries } from "./tools/memory.js";
import { Block, hangLine } from "./tui-block.js";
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
import { pct, plainDisplayText } from "./tui-format.js";
import { goalCommand } from "./tui-goal.js";
import {
  extensionSessionControl,
  openHistoryTree,
  saveSessionCopy,
  selectRoute,
} from "./tui-history.js";
import { llamaCommand } from "./tui-llama.js";
import { LoginDialog, modelUseRows, type PickRow, SAVE_MODEL_DEFAULT } from "./tui-login.js";
import { loopCommand } from "./tui-loop.js";
import { choose, confirm, inputLine, menuHint, openDialog, title, valueRows } from "./tui-menu.js";
import { Palette, type PaletteItem } from "./tui-palette.js";
import { reviewCommand, stopCodeReview } from "./tui-review.js";
import {
  applySettingNow,
  changeSetting,
  effectiveSetting,
  parseTyped,
  switchModel,
} from "./tui-settings.js";
import { enterShell, runUserShell, shellDraft, shellHelp } from "./tui-shell.js";
import { slotCommand, slotsList } from "./tui-slots.js";
import { cacheTtlMs, mainUsage, openShortcutHelp, spendPrice, treeSpend } from "./tui-status.js";
import { TextEditor } from "./tui-text-editor.js";
import {
  type AutocompleteItem,
  fuzzyFilter,
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
} from "./ui/index.js";
import { unusedDefinitions } from "./unused-definitions.js";
import { installedVersion, UPDATE_COMMAND } from "./update-check.js";

// ---------- 提交 ----------

/** 原始输入与生成消息共用接纳条件,读取附件前就拒绝不可接纳的提交。 */
function inputBlocked(ctx: TuiContext): boolean {
  if (ctx.work.preparing) {
    ctx.note(
      c.muted(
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
    ctx.note(c.muted("Preparing paste; send after it appears."));
    return true;
  }
  if (ctx.deps.readOnlyReason) {
    ctx.note(c.danger(ctx.deps.readOnlyReason));
    return true;
  }
  if (ctx.agent.storagePaused) {
    ctx.note(c.danger("Recording buffer full. Fix saving and retry; your draft is still here."));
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
  await submitMessage(ctx, raw, raw, opts);
}

/** source 决定附件与草稿身份;延迟展开只负责原命令,变换不重新选路。 */
async function submitMessage(
  ctx: TuiContext,
  text: string,
  source: string,
  opts: { deliverAs?: DeliverAs },
  expand?: () => string,
): Promise<void> {
  if (inputBlocked(ctx)) return;
  const { agent } = ctx;
  if (agent.localRunning) {
    ctx.note(c.muted("User shell is running. Wait or press Esc first; your draft is kept."));
    return;
  }
  if (ctx.model.info.providerName === "none") {
    ctx.note(c.danger("no provider yet: add an API key first"));
    openLogin(ctx, {});
    return;
  }
  const draft = ctx.editor.getExpandedText();
  const fromEditor = draft.trim() === source.trim();
  const images = fromEditor ? ctx.draftImages.map((image) => ({ ...image })) : [];
  // @引用指向图片文件时作为图片附上,与粘贴图片路径同一条读取路径;读不了的留给下面按文件报告。
  const refImages = new Map<string, ImageInput>();
  // 缩放或转码过的图片的说明句:界面提示与消息正文各带一份,模型才知道坐标怎么换算。
  const refNotes = new Map<string, string>();
  // 图片读不了的原因(超过 48 MiB、不是图片、解不开)留着:按文件报告时说这个,而不是按文本附件的 50 KiB 上限。
  const imageErrors = new Map<string, string>();
  for (const ref of fileRefs(source)) {
    const path = resolve(ctx.cwd, ref);
    if (refImages.has(path)) continue;
    const fitted = await imageFromPath(ref, ctx.cwd).catch((error: unknown) => {
      imageErrors.set(path, (error as Error).message);
      return undefined;
    });
    if (fitted) refImages.set(path, fitted.image);
    if (fitted?.note) refNotes.set(path, fitted.note);
  }
  const inputId = ctx.deps.inputs?.draftId;
  // 非空编辑沿用原draftId;晚A只有仍匹配快照时才可消费该身份,避免吞掉保存的B。
  const sameDraft = () =>
    fromEditor &&
    ctx.editor.getExpandedText() === draft &&
    ctx.draftImages.length === images.length &&
    images.every((image, index) => {
      const current = ctx.draftImages[index];
      return (
        current?.data === image.data &&
        current.mimeType === image.mimeType &&
        current.name === image.name
      );
    });
  const send = async () => {
    const admission = await ctx.work.submit(text, {
      source: "interactive",
      ...opts,
      images: [...images, ...refImages.values()],
      inputId: () => (sameDraft() ? inputId : undefined),
      prepare: (body, transformed) => {
        const expanded = expandFileRefs(
          source,
          ctx.cwd,
          transformed ? body : (expand?.() ?? body),
          new Set(refImages.keys()),
        );
        const notes: string[] = [];
        for (const a of expanded.attachments) {
          const note = a.image ? refNotes.get(a.path) : undefined;
          if (note) notes.push(`@${a.ref}: ${note}`);
          ctx.note(
            a.skipped
              ? c.danger(`· @${a.ref}: ${imageErrors.get(a.path) ?? a.skipped}`)
              : c.subtle(
                  a.image
                    ? `· attached @${a.ref} as an image${note ? `. ${note}` : ""}`
                    : `· attached @${a.ref} (${a.bytes} bytes)`,
                ),
          );
        }
        return notes.length ? `${expanded.text}\n\n${notes.join("\n")}` : expanded.text;
      },
      accepted: (result) => {
        if (result.status === "accepted" && result.queued) {
          ctx.note(
            c.subtle(
              result.paused || agent.stopping
                ? "· paused: continue manually after the turn ends"
                : opts.deliverAs === "followUp"
                  ? "· queued as follow-up: delivered after the current turn"
                  : `· queued as steering: delivered ${ctx.slots.state.steering === "turn" ? "after the current turn" : "at the next step boundary"}`,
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
          ctx.editor.setText("");
          ctx.deps.inputs?.setDraft("", []);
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
      ctx.note(c.danger(`✗ ${errorMessage(error)}`));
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
      ctx.note(c.danger(`✗ ${errorMessage(err)}`));
  } finally {
    ctx.hideLoader();
    ctx.updateStatus();
  }
}

// ---------- 帮助 ----------

/** 命令表:续行缩到说明列下面,不顶到命令列,读起来不像又一条命令。 */
function helpText(ctx: TuiContext, width: number): string {
  const entries = commandCatalogue(ctx);
  const extensions = entries.filter((entry) => entry.kind === "extension");
  const templates = entries.filter((entry) => entry.kind === "template");
  const skills = entries.filter((entry) => entry.kind === "skill");
  const row = (name: string, what: string) => {
    const head = `  ${name.padEnd(10)} `;
    return hangLine(`${c.text(head)}${c.muted(what)}`, width, visibleWidth(head)).join("\n");
  };
  return [
    ...thesisLines(),
    "",
    c.muted("Commands") +
      c.subtle(`  a command with choices opens a list; ${K.move} ${K.enter} ${K.esc}`),
    ...entries
      .filter((entry) => entry.kind === "command")
      .map((x) => row(`/${x.name}`, x.description)),
    row("/help update", "installed version and manual update instructions"),
    row("/help keys", "every key action, its current keys and how to rebind"),
    ...(extensions.length > 0 ? [c.muted("Extensions")] : []),
    ...extensions.map((entry) => row(`/${entry.name}`, entry.description)),
    ...(ctx.deps.shortcuts?.length ? [c.muted("Extension keys")] : []),
    ...(ctx.deps.shortcuts ?? []).map((shortcut) =>
      row(shortcut.key, `${shortcut.description ?? "Extension action"} · ${shortcut.source}`),
    ),
    ...(ctx.deps.extensionFlags?.length ? [c.muted("Extension flags")] : []),
    ...(ctx.deps.extensionFlags ?? []).map((flag) =>
      row(`--${flag.name}`, `${flag.description ?? flag.type} · ${flag.source}`),
    ),
    c.muted("User shell"),
    c.muted(shellHelp()),
    ...(templates.length > 0 ? [c.muted("Templates")] : []),
    ...templates.map((t) => row(`/${t.name}`, t.description)),
    ...(skills.length > 0 ? [c.muted("Skills")] : []),
    ...skills.map((s) => row(`/${s.name}`, s.description || "(no description)")),
    c.muted("Keys"),
    row(keyLabel("app.palette"), "search everything: commands, models, skills, templates"),
    row(
      keyLabel("app.inspector"),
      `inspector · ${keyLabel("app.context")} context · ${keyLabel("app.tools.expand")} results · ${keyLabel("app.thinking.toggle")} thinking`,
    ),
    row(
      "PgUp PgDn",
      `page in fullscreen · ${pairLabel("app.request.previous", "app.request.next")} select request · Enter fold/unfold · ${keyLabel("app.interrupt")} live`,
    ),
    row(
      keyLabel("app.message.followUp"),
      "queue a follow-up for after the current turn · @path attaches a file",
    ),
    row("?", "every key"),
  ].join("\n");
}

// ---------- 查看(/inspect) ----------

function toolsList(ctx: TuiContext): string {
  const off = ctx.slots.disabledTools;
  const declared = new Set(ctx.agent.declaredTools.map((tool) => tool.name));
  const total = toolDefinitionTokens(ctx.agent.declaredTools);
  const rows = ctx.tools.map((t) => {
    const params = Object.keys(
      (t.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    const state = off.has(t.name)
      ? c.danger("off       ")
      : t.exposure === "hidden"
        ? c.subtle("hidden    ")
        : declared.has(t.name)
          ? c.muted("declared  ")
          : c.subtle("discover  ");
    return `  ${c.text(t.name.padEnd(10))} ${c.muted(String(toolDefinitionTokens([t])).padStart(5))} ${c.subtle("tok")}  ${state} ${c.subtle((t.concurrency === "parallel" ? "parallel" : "sequential").padEnd(10))} ${c.text(cutAtWord(t.description.split("\n")[0] ?? "", 60))}\n${" ".repeat(13)}${c.subtle(`params: ${params.join(", ") || "(none)"}`)}`;
  });
  return [
    `${c.muted("Tools")} ${c.text(`${declared.size} declared / ${ctx.tools.length} registered`)}  ${c.subtle(`≈${total} tok of current definitions · level ${ctx.slots.state.toolPrompts} (/set) · /tools switches · full JSON in Ctrl+R → tool definitions`)}`,
    ...rows,
  ].join("\n");
}

function skillsList(ctx: TuiContext): string {
  const { skills } = ctx;
  const commands = commandCatalogue(ctx);
  const mode = effectiveSetting(ctx, settingDef("prompt.skills.mode") as SettingDef);
  const include = effectiveSetting(ctx, settingDef("prompt.skills.include") as SettingDef);
  const sources = [
    c.subtle("Discovery order · first name wins · each branch stops at its first SKILL.md"),
    ...skillSources(ctx.cwd, {
      sources: effectiveSetting(ctx, settingDef("prompt.skills.sources") as SettingDef) as Record<
        string,
        "on" | "off"
      >,
    }).map((source, i) =>
      c.subtle(`  ${i + 1}. ${source.enabled ? "[x]" : "[ ]"} ${source.name}: ${source.path}`),
    ),
  ];
  if (skills.length === 0) {
    return [
      ...sources,
      c.subtle(
        "No skills found. Use /settings prompt.skills.sources to enable or add directories.",
      ),
    ].join("\n");
  }
  const rows = skills.map((s) => {
    const winner = commands.find((command) => command.name === s.name);
    const flags = [
      s.disableModelInvocation
        ? "user-only"
        : mode === "auto" &&
            (include === "all" || (Array.isArray(include) && include.includes(s.name)))
          ? "in automatic range + manual"
          : "manual invocation",
      ...(s.argumentHint ? [`args: ${s.argumentHint}`] : []),
      ...(winner?.kind !== "skill"
        ? [
            `manual /name unavailable: ${winner?.kind === "command" ? "reserved built-in command" : "a template has priority"}; read the skill path instead`,
          ]
        : []),
    ].join(" · ");
    return `  ${c.text(`/${s.name}`.padEnd(16))} ${c.text(s.description || "(no description)")}\n${" ".repeat(19)}${c.muted(skillSizeHint(s))}\n${" ".repeat(19)}${c.subtle(`${s.path} · ${flags}`)}`;
  });
  return [
    `${c.muted("Skills")} ${c.text(`${skills.length}`)}  ${c.subtle(`Mode: ${mode} · /<name> args to run one now; /settings to change the automatic range`)}`,
    c.subtle(
      `Prepared text sizes; ~tok is a rough estimate. Current input is shown in ${keyLabel("app.context")}.`,
    ),
    c.subtle("Body sizes exclude invocation text, arguments and referenced files."),
    ...sources,
    "",
    ...rows,
  ].join("\n");
}

function sessionsList(ctx: TuiContext): string {
  const dir = ctx.deps.sessionsDir ?? sessionsDir();
  const list = listSessions(dir).slice(0, 15);
  if (list.length === 0) return c.subtle(`No sessions in ${dir}/.`);
  return [
    `${c.muted("Sessions")} ${c.text(`${list.length} most recent in ${dir}/`)}  ${c.subtle("/session opens history and saved sessions; prune: clarook sessions prune --older-than 30d --yes")}`,
    ...sessionRows(list).map((l) => `  ${c.text(l)}`),
  ].join("\n");
}

function mcpList(ctx: TuiContext): string {
  const skipped = ctx.deps.resources?.mcp.filter((server) => server.skipped) ?? [];
  const list = (ctx.deps.mcp?.statuses() ?? []).filter(
    (server) => !skipped.some((entry) => entry.name === server.name),
  );
  const policies = ctx.deps.mcpPolicy?.entries() ?? [];
  const declared = new Set(ctx.agent.declaredTools.map((tool) => tool.name));
  if (list.length + skipped.length === 0)
    return c.subtle(
      "No MCP servers. Configure mcp.servers in ~/.clarook/config.json, mcpServers in ./.mcp.json, or register a server from an extension.",
    );
  return [
    `${c.muted("MCP")} ${c.text(`${list.length + skipped.length} servers`)}  ${c.subtle("tools are named mcp__<server>__<tool>; every RPC is an ext/event with source mcp")}`,
    ...list.flatMap((s) => {
      const mark =
        s.phase === "ready"
          ? c.muted("✓")
          : s.phase === "starting"
            ? c.subtle("◌")
            : s.phase === "closed"
              ? c.subtle("·")
              : c.danger("✗");
      const source =
        ctx.deps.resources?.mcp.find((server) => server.name === s.name)?.source ?? s.source;
      const tools = ctx.agent.tools.filter(
        (tool) =>
          tool.namespace?.name === s.name &&
          (tool.name.startsWith("mcp__") || tool.name.startsWith("mcp_resource__")),
      );
      const shown = tools.filter((tool) => declared.has(tool.name)).length;
      const hidden = tools.filter((tool) => tool.exposure === "hidden").length;
      const deferred = tools.filter(
        (tool) =>
          (tool.exposure === "deferred" || tool.exposure === "codemode") &&
          !declared.has(tool.name),
      ).length;
      return [
        `  ${mark} ${c.text(plainDisplayText(describeStatus(s)))}`,
        `    ${c.muted(`${shown} declared`)} · ${c.subtle(`${deferred} discoverable · ${hidden} hidden · ${tools.length} catalog tools`)}`,
        ...(source ? [`    ${c.subtle(`Source: ${plainDisplayText(source)}`)}`] : []),
      ];
    }),
    ...skipped.flatMap((server) => [
      `  ${c.subtle("·")} ${c.muted(plainDisplayText(server.name))} ${c.subtle(policies.find((entry) => entry.name === server.name)?.enabled === false ? "Disabled" : "Skipped")}`,
      `    ${c.subtle(`Source: ${plainDisplayText(server.source)} · 0 declared`)}`,
    ]),
    c.subtle(
      "/settings mcp manages exposure and per-tool rules. Loading tools never authorizes their execution.",
    ),
  ].join("\n");
}

/** 当前适配器的三张字段表。数据是适配器自己维护的静态清单,与代码同步。 */
function renderFields(ctx: TuiContext): string {
  const f = ctx.agent.provider.fields;
  if (!f) return c.subtle("this provider has no field table");
  const block = (head: string, rows: string[]) => [
    c.bold(c.text(head)),
    ...rows.map((r) => `  ${c.muted("·")} ${c.text(r)}`),
  ];
  return [
    `${c.muted("protocol")} ${c.text(f.protocol)}  ${c.subtle(`model ${ctx.model.info.model} · byte-exact body in Ctrl+R → wire JSON`)}`,
    ...block("sends", f.sends),
    ...block("reads", f.reads),
    ...block("known but ignored", f.ignores),
  ].join("\n");
}

/** 当前系统提示词的明确段身份,与模型投影使用同一份事实。 */
function renderPrompt(ctx: TuiContext): string {
  const { log } = ctx;
  const start = log.events.find((e) => e.type === "session/start");
  if (start?.type !== "session/start") return c.subtle("no session yet");
  const prompt = systemAt(log.events);
  const sections = systemParts(prompt);
  const total = sections
    .filter((section) => section.enabled)
    .reduce((n, section) => n + section.text.length, 0);
  const lines = [
    `${c.muted("System prompt")}  ${c.text(`${sections.length} sections · ≈${estimateTokens(systemText(prompt))} tok`)}`,
  ];
  for (const s of sections) {
    lines.push(
      `  ${c.text(`${s.name} [${s.id}]`.padEnd(16))} ${c.muted(`${s.enabled ? "on" : "off"} · ${String(estimateTokens(s.text)).padStart(6)} tok · ${pct(total > 0 && s.enabled ? s.text.length / total : 0).padStart(4)}`)}${s.source ? c.subtle(`  ${s.source}`) : ""}`,
    );
  }
  const preamble = log.events[1];
  if (
    preamble?.type === "user/message" &&
    sections.every((section) => section.id !== "instructions")
  ) {
    lines.push(
      c.subtle(
        "  project instructions and memory are in the first user message (--instructions-as user); see the first › line above",
      ),
    );
  }
  lines.push(
    c.subtle(
      `  memory: ${ctx.deps.memory ? "on (remember tool available)" : "off (--memory enables it; the memory section of AGENTS.md is not injected)"}  · full text in ${keyLabel("app.inspector")} → sent`,
    ),
  );
  return lines.join("\n");
}

export function renderContext(ctx: TuiContext): string {
  const { log } = ctx;
  const b = contextBreakdown(log.events, ctx.model.contextWindow, ctx.agent.declaredTools);
  const lines = [
    b.size.basis === "unknown"
      ? c.notice("Native context size unknown")
      : b.nativeItems !== undefined
        ? `${c.muted("Context")} ${c.text(`~${b.size.tokens} tok`)} ${c.subtle(`/ window ${b.window}; usage-calibrated`)}`
        : `${c.muted("Context")}  ${c.text(`estimated ${b.estimatedTokens} tok`)} ${c.subtle(`/ window ${b.window} · ${pct(b.usedShare)}`)}`,
    c.subtle(
      "Estimated from message text and tool definitions at about 4 characters per token; the provider reports the real total after each request. Images, opaque blocks and provider framing are not counted.",
    ),
  ];
  if (b.nativeItems !== undefined)
    lines.push(
      c.subtle(
        `Native window: ${b.nativeItems} items; known text below excludes the opaque window.`,
      ),
    );
  if (b.measuredTokens !== undefined)
    lines.push(c.subtle(`last request measured ${b.measuredTokens} tok in`));
  const totals = mainUsage(ctx);
  if (ctx.req.count > 0) {
    lines.push(
      c.subtle(
        `main session total: ${ctx.req.count} requests (${totals.requests} with individual usage) · in ${totals.inputTokens} · out ${totals.outputTokens} · cache read ${totals.cacheReadTokens} · cache write ${totals.cacheWriteTokens}`,
      ),
    );
    if (ctx.deps.showCostEstimate)
      lines.push(
        c.subtle(
          totals.cost !== undefined
            ? `main session cost estimate ${fmtCost(totals.cost)} · child sessions in By session below · reported tokens × configured/catalog rates, not a bill`
            : totals.knownCost !== undefined
              ? `main session known cost subtotal ${fmtCost(totals.knownCost)} (${totals.costStatus}) · child sessions in By session below · missing amounts are not estimated`
              : `main session cost estimate unavailable (${totals.costStatus}) · child sessions in By session below · see ${keyLabel("app.inspector")} for per-request usage`,
        ),
      );
    lines.push(...bySessionLines(ctx), ...cacheMissLines(ctx));
  }
  if (ctx.agent.cacheWarming !== "off")
    lines.push(
      c.subtle(
        `cache warming (${ctx.agent.cacheWarming}): ${formatCacheWarmingStatus(ctx.agent.cacheWarmingStatus)}`,
      ),
    );
  for (const p of b.parts) {
    const bar = "█".repeat(Math.max(1, Math.round(p.share * 24))).padEnd(24);
    lines.push(
      `${c.subtle(bar)} ${pct(p.share).padStart(4)}  ${c.muted(`${p.tokens} tok · ${p.count} · ${p.label}`)}`,
    );
  }
  const sections = systemParts(systemAt(log.events));
  if (sections.length > 0) {
    const total = sections
      .filter((section) => section.enabled)
      .reduce((n, section) => n + section.text.length, 0);
    lines.push(c.muted("System prompt sections"));
    for (const s of sections) {
      const tok = estimateTokens(s.text);
      lines.push(
        c.subtle(
          `  ├ ${s.name.padEnd(8)} ${s.enabled ? "on" : "off"} · ${String(tok).padStart(6)} tok · ${pct(total > 0 && s.enabled ? s.text.length / total : 0).padStart(4)}${s.source ? `  ${s.source}` : ""}`,
        ),
      );
    }
  }
  lines.push(...unusedLines(ctx));
  return lines.join("\n");
}

/** 主日志里的四类请求:对话本身、旁问、目标评估、保活刷新。 */
type MainPart = "main" | "side" | "goal" | "warm";
const MAIN_PARTS: Record<MainPart, string> = {
  main: "main conversation",
  side: "side questions",
  goal: "goal checks",
  warm: "cache warming",
};

/**
 * 把主日志按请求归类再各自累计:每类一个累计器,别类的事件换成顶位事件,计价规则与会话合计同一个 UsageAccumulator。
 * 旁问与目标评估是 side 请求(isGoalCheck 区分),保活是 cache-warm 用量,其余(含压缩摘要)归对话本身。
 */
function mainParts(
  events: readonly AgentEvent[],
  priceFor: (model: string) => Price | undefined,
): { part: MainPart; requests: number; totals: UsageTotals }[] {
  const parts = (Object.keys(MAIN_PARTS) as MainPart[]).map((part) => ({
    part,
    requests: 0,
    acc: new UsageAccumulator(priceFor),
  }));
  const owner = new Map<number, MainPart>();
  events.forEach((e, index) => {
    let part: MainPart = "main";
    if (e.type === "request" && e.reason === "side") {
      part = isGoalCheck(e) ? "goal" : "side";
      owner.set(index, part);
    } else if (e.type === "usage") part = "warm";
    else if ("request" in e && typeof e.request === "number") part = owner.get(e.request) ?? "main";
    for (const entry of parts) {
      const own = entry.part === part;
      if (own && (e.type === "request" || e.type === "usage")) entry.requests++;
      entry.acc.add(own ? e : PLACEHOLDER_EVENT);
    }
  });
  return parts.map(({ part, requests, acc }) => ({ part, requests, totals: acc.totals() }));
}

/**
 * /inspect usage 的 By session 一节:主日志的四类与本进程开着的每个子会话各一行,末行合计。
 * 合计花费就是花费上限比较的那个数(sessionSpend);缺价格或用量的格写 unknown,不猜。
 */
function bySessionLines(ctx: TuiContext): string[] {
  const spend = treeSpend(ctx);
  const price = spendPrice(ctx);
  const rows = [
    ...mainParts(ctx.log.events, price)
      .filter((row) => row.part === "main" || row.requests > 0)
      .map((row) => ({ label: MAIN_PARTS[row.part], requests: row.requests, totals: row.totals })),
    ...spend.rows.flatMap((row) => {
      const requests = row.log.events
        .slice(ownEventsStart(row.log))
        .filter((e) => e.type === "request").length;
      // 还没发过请求的子会话没有可列的数。
      return row.child && requests
        ? [{ label: childName(ctx, row.child), requests, totals: row.totals }]
        : [];
    }),
  ];
  const usd = (cost: number | undefined) =>
    cost === undefined || Number.isNaN(cost) ? "unknown" : fmtCost(cost);
  // 60 列也放得下:标签 18,请求 4,三列 token 各 7,花费 9。
  const line = (label: string, cells: (string | number)[], cost: string) =>
    `  ${label.slice(0, 18).padEnd(18)}${cells.map((cell, i) => String(cell).padStart(i ? 7 : 4)).join("")}${cost.padStart(9)}`;
  const sum = (pick: (t: UsageTotals) => number) =>
    rows.reduce((n, row) => n + pick(row.totals), 0);
  return [
    c.muted("By session"),
    c.subtle(line("", ["req", "input", "cached", "output"], "cost")),
    ...rows.map((row) =>
      c.subtle(
        line(
          row.label,
          [
            row.requests,
            fmtTok(row.totals.inputTokens),
            fmtTok(row.totals.cacheReadTokens),
            fmtTok(row.totals.outputTokens),
          ],
          usd(costReading(row.totals)),
        ),
      ),
    ),
    c.text(
      line(
        "total",
        [
          rows.reduce((n, row) => n + row.requests, 0),
          fmtTok(sum((t) => t.inputTokens)),
          fmtTok(sum((t) => t.cacheReadTokens)),
          fmtTok(sum((t) => t.outputTokens)),
        ],
        usd(spend.estimate),
      ),
    ),
    c.subtle(
      "Every row counts toward maxCost; the total is the number it compares. Child sessions are the ones run or resumed since this process opened the session, counting their own requests only: history copied in at dispatch is not counted again.",
    ),
  ];
}

/** 一页最多列出的大未命中;更早的合成一行。 */
const MISS_ROWS = 8;

/** /inspect usage 的一节:命中率掉到上一次正常请求一半以下的请求与原因;门槛与原因函数和状态栏、Cache miss 行同一份。 */
function cacheMissLines(ctx: TuiContext): string[] {
  const events = ctx.log.events;
  const records = collectRequests(events);
  const ttlMs = cacheTtlMs(ctx);
  const rate = (u: ReturnType<typeof requestUsage>) => pct(hitRate(u) ?? 0);
  const rows: string[] = [];
  let previous: RequestRecord | undefined;
  records.forEach((rec, position) => {
    if (!isConversationRequest(rec.request)) return;
    const usage = requestUsage(rec);
    const before = previous && requestUsage(previous);
    previous = rec;
    if (!sharpCacheDrop(before, usage)) return;
    // 只为大的未命中投影两次正文,比较前缀;其余请求不算。
    const prefix = requestPrefix(events, records, position);
    const cause = missCause(events, rec.index, {
      prefix:
        prefix.kind === "first"
          ? undefined
          : { kept: prefix.kind === "kept", ...(prefix.kind === "changed" && { at: prefix.at }) },
      ttlMs,
    });
    rows.push(`  #${rec.n} cache ${rate(usage)} after ${rate(before)} · ${missCauseText(cause)}`);
  });
  if (!rows.length) return [];
  const more = rows.length - MISS_ROWS;
  return [
    `${c.muted("Large cache misses")} ${c.subtle(`· hit rate below half of the previous request's · ${keyLabel("app.inspector")} shows each request`)}`,
    ...(more > 0 ? [c.subtle(`  +${more} earlier`)] : []),
    ...rows.slice(-MISS_ROWS).map((row) => c.subtle(row)),
  ];
}

/** 一页最多列出的未调用定义;其余合成一行。 */
const UNUSED_ROWS = 8;

/** /inspect usage 末尾一节:随请求发出、本会话却从没调用或载入的定义,按累计 token 排序。 */
function unusedLines(ctx: TuiContext): string[] {
  const report = unusedDefinitions(ctx.log.events, {
    priceFor: (model) => ctx.priceFor(model),
    tools: ctx.tools,
  });
  if (report.requests === 0) return [];
  const head = c.muted("Declared, never called");
  if (report.rows.length === 0)
    return [
      `${head} ${c.subtle(`· every one of the ${report.declared} declared definitions was called or loaded at least once`)}`,
    ];
  const largest = report.rows[0]?.tokens ?? 1;
  const tok = (n: number) => fmtTok(Math.round(n));
  const rows = report.rows.slice(0, UNUSED_ROWS).flatMap((row) => {
    const bar = "█".repeat(Math.max(1, Math.round((row.tokens / largest) * 12))).padEnd(12);
    const split = [
      `${tok(row.cached)} cached`,
      `${tok(row.fresh)} fresh`,
      ...(row.unreported > 0 ? [`${tok(row.unreported)} unreported`] : []),
    ].join(", ");
    return [
      `${c.subtle(bar)} ${c.text(row.name)} ${c.subtle(`${row.kind} · ≈${tok(row.tokens)} tok over ${row.requests} request${row.requests === 1 ? "" : "s"} (${split})`)}`,
      c.subtle(
        `${" ".repeat(13)}${row.cost !== undefined ? `${fmtCostApprox(row.cost)} · ` : ""}remove: /settings ${row.setting}`,
      ),
    ];
  });
  const more = report.rows.length - UNUSED_ROWS;
  return [
    `${head} ${c.subtle(`· ${report.rows.length} of ${report.declared} declared definitions · ${report.requests} requests`)}`,
    ...rows,
    ...(more > 0 ? [c.subtle(`+${more} more`)] : []),
    c.subtle(
      `Estimate: definition text at about 4 characters per token, summed over the requests that carried it. Cached part = each request's reported cache reads ÷ its input; cost = cached × cache-read rate + fresh × input rate.${report.unreportedRequests ? ` ${report.unreportedRequests} request${report.unreportedRequests === 1 ? "" : "s"} without usage counted as unreported.` : ""}${report.unknownCatalog ? ` ${report.unknownCatalog} without a recorded tool list are not counted.` : ""} Cache-warming refreshes and child sessions are not included.`,
    ),
  ];
}

/** 打开检视器并切到某个视图。 */
function openView(
  ctx: TuiContext,
  view: "requests" | "events" | "compactions" | "timeline" | "context",
): void {
  ctx.inspector.open();
  const insp = ctx.inspector.view;
  if (view === "events") insp.showEvents();
  else if (view === "compactions") insp.showCompactions();
  else if (view === "timeline") insp.showTimeline();
  else if (view === "context") insp.showComposition();
  ctx.tui.requestRender();
}

/** 第 N 次请求的原始流,直接落到检视器接收分区。 */
function showRaw(ctx: TuiContext, n: number): void {
  if (!ctx.inspector.view.showRequest(n, 6)) {
    ctx.note(c.danger(`No request #${n} (${ctx.req.count} so far)`));
    return;
  }
  ctx.inspector.open({ keep: true });
  ctx.tui.requestRender();
}

/** 选一次请求看原始流:编号、模型、停止原因。 */
async function pickRaw(ctx: TuiContext, arg: string): Promise<void> {
  const { log } = ctx;
  const n = Number(arg);
  if (Number.isInteger(n) && n >= 1) {
    showRaw(ctx, n);
    return;
  }
  if (ctx.req.count === 0) {
    ctx.note(c.subtle("no requests yet"));
    return;
  }
  const rows: PickRow[] = [];
  let k = 0;
  for (let i = 0; i < log.events.length; i++) {
    const e = log.events[i];
    if (e?.type !== "request") continue;
    k += 1;
    const reply = log.events
      .slice(i + 1)
      .find(
        (x) =>
          x.type === "assistant/message" || (x.type === "request/error" && (x.request ?? i) === i),
      );
    const what =
      reply?.type === "assistant/message"
        ? `${reply.stopReason} · ${firstLine(reply.text || reply.toolCalls.map((t) => `» ${t.name}`).join(" "), 40)}`
        : reply?.type === "request/error"
          ? `✗ ${reply.kind ?? "error"}`
          : "…";
    rows.push({ label: `#${k}`, note: `${e.reason} · ${e.model} · ${what}` });
  }
  const picked = await choose(
    ctx,
    title("Raw stream", "pick a request; session recording is always enabled"),
    rows.reverse(),
  );
  if (picked) showRaw(ctx, Number(picked.row.label.slice(1)));
}

const eventCount = (ctx: TuiContext, type: string) =>
  ctx.log.events.filter((e) => e.type === type).length;

/** /inspect 的分区:选单行注写它是什么、现在有多少;顺序就是选单顺序。 */
const INSPECT_SECTIONS: {
  name: string;
  note: (ctx: TuiContext) => string;
  run: (ctx: TuiContext, arg: string) => void | Promise<void>;
}[] = [
  {
    name: "requests",
    note: (ctx) =>
      `every request as sent and received · ${ctx.req.count} · ${keyLabel("app.inspector")}`,
    run: (ctx) => openView(ctx, "requests"),
  },
  {
    name: "context",
    note: () => `every message the model sees next, with actions · ${keyLabel("app.context")}`,
    run: (ctx) => openView(ctx, "context"),
  },
  {
    name: "usage",
    note: () => "tokens per part, session total, window, unused definitions",
    run: (ctx) => ctx.note(renderContext(ctx)),
  },
  {
    name: "events",
    note: (ctx) => `the whole event array, one JSON per event · ${ctx.log.events.length}`,
    run: (ctx) => openView(ctx, "events"),
  },
  {
    name: "compactions",
    note: (ctx) => `which span became which summary · ${eventCount(ctx, "compaction")}`,
    run: (ctx) => openView(ctx, "compactions"),
  },
  {
    name: "timeline",
    note: () => "one turn on a time axis: model, tools, retries, gaps, cost",
    run: (ctx) => openView(ctx, "timeline"),
  },
  {
    name: "edits",
    note: (ctx) =>
      `edits and drops in this session · ${eventCount(ctx, "context/edit") + eventCount(ctx, "context/drop")}`,
    run: (ctx) => ctx.note(editsList(ctx)),
  },
  {
    name: "prompt",
    note: () => "system prompt sections and where they come from",
    run: (ctx) => ctx.note(renderPrompt(ctx)),
  },
  {
    name: "tools",
    note: (ctx) =>
      `tool definitions and their token cost · ${ctx.tools.length - ctx.slots.disabledTools.size} on`,
    run: (ctx) => ctx.note(toolsList(ctx)),
  },
  {
    name: "slots",
    note: () => "quick switches, the part in each slot, and hook sources",
    run: (ctx) => ctx.note(slotsList(ctx)),
  },
  {
    name: "skills",
    note: (ctx) => `skills found · ${ctx.skills.length}`,
    run: (ctx) => ctx.note(skillsList(ctx)),
  },
  {
    name: "mcp",
    note: (ctx) => `MCP servers · ${ctx.deps.mcp?.statuses().length ?? 0}`,
    run: (ctx) => ctx.note(mcpList(ctx)),
  },
  {
    name: "fields",
    note: () => "what this protocol sends, reads and knowingly ignores",
    run: (ctx) => ctx.note(renderFields(ctx)),
  },
  {
    name: "sessions",
    note: () => "recent session files",
    run: (ctx) => ctx.note(sessionsList(ctx)),
  },
  { name: "raw", note: () => "the raw stream of one request, as received", run: pickRaw },
];

/** /inspect:选一个分区。 */
async function inspectCommand(ctx: TuiContext, arg: string): Promise<void> {
  const [section = "", rest = ""] = arg.split(/\s+/, 2);
  if (section) {
    const named = INSPECT_SECTIONS.find((s) => s.name === section);
    if (named) await named.run(ctx, rest);
    else
      ctx.note(
        c.danger(`unknown section ${section}`) +
          c.subtle(`  ${INSPECT_SECTIONS.map((s) => s.name).join(" ")}`),
      );
    return;
  }
  // 行注按打开时的终端宽度在词边界截短:没有被截断的行,选单就不分出详情区,15 项全用上屏幕。
  // 只截说明那一段," · " 后面的数目与按键照留。前缀宽度照 ListPicker 的行格式:"  › " + 编号 + 空格 + 名称 + 两个空格。
  const labelWidth = Math.max(...INSPECT_SECTIONS.map((s) => s.name.length));
  const noteWidth =
    ctx.deps.terminal.columns - (8 + String(INSPECT_SECTIONS.length).length + labelWidth);
  const rows: PickRow[] = INSPECT_SECTIONS.map((s) => {
    const [what = "", ...facts] = s.note(ctx).split(" · ");
    const tail = facts.map((fact) => ` · ${fact}`).join("");
    return { label: s.name, note: cutAtWord(what, Math.max(8, noteWidth - tail.length)) + tail };
  });
  const picked = await choose(ctx, title("Inspect", "what do you want to see"), rows);
  const named = INSPECT_SECTIONS.find((s) => s.name === picked?.row.label);
  if (named) await named.run(ctx, "");
}

// ---------- 槽(/set) ----------

const SLOTS = [
  "compaction",
  "trigger",
  "preservation",
  "execution",
  "steering",
  "effort",
  "toolprompts",
] as const;
type SlotName = (typeof SLOTS)[number];

function isSlotName(s: string): s is SlotName {
  return (SLOTS as readonly string[]).includes(s);
}

/** 槽对应的登记键:值、说明与缺省从登记表取。 */
const SLOT_SETTING = {
  compaction: "compaction",
  trigger: "compactionTrigger",
  preservation: "preservation",
  execution: "execution",
  steering: "steering",
  effort: "effort",
  toolprompts: "toolPrompts",
} as const satisfies Record<SlotName, string>;
/** 登记表的说明写的是启动值;这两个槽在 /set 里是当场切换,说明留在本地。 */
const SLOT_NOTES: Partial<Record<SlotName, string>> = {
  compaction: "how the older context is shrunk",
  effort: "reasoning effort sent with each request",
};
const slotNote = (slot: SlotName): string =>
  SLOT_NOTES[slot] ?? settingDef(SLOT_SETTING[slot])?.note ?? "";
const slotBuiltin = (slot: SlotName): string => String(settingDef(SLOT_SETTING[slot])?.builtin);

/** 一个槽的可选值与说明。effort 随模型声明;preservation 的登记值没有逐项说明,留在本地。 */
function slotValues(ctx: TuiContext, slot: SlotName): { label: string; note?: string }[] {
  if (slot === "effort") {
    const levels = ctx.model.effortLevels;
    return [
      { label: "auto", note: "omit the parameter; the provider decides" },
      ...EFFORT_LEVELS.map((l) => ({
        label: l,
        ...(levels && !levels.includes(l) && { note: "not declared by this model; clamped down" }),
      })),
    ];
  }
  if (slot === "preservation")
    return [
      { label: "tokens 20000", note: "keep the most recent 20k tokens verbatim" },
      { label: "tokens 50000", note: "keep the most recent 50k tokens verbatim" },
      { label: "ratio 0.3", note: "keep the most recent 30% of the window" },
      { label: "ratio 0.5", note: "keep the most recent 50% of the window" },
    ];
  const values = settingDef(SLOT_SETTING[slot])?.values?.map((choice) => ({ ...choice })) ?? [];
  if (slot !== "toolprompts") return values;
  return [
    ...values,
    { label: "save", note: "write the level and your edits to the config" },
    { label: "edit", note: "edit one tool's description here" },
    { label: "reset", note: "drop your edit of one tool's description" },
  ];
}

function slotCurrent(ctx: TuiContext, slot: SlotName): string {
  const st = ctx.slots.state;
  switch (slot) {
    case "compaction":
      return st.compaction ?? slotBuiltin(slot);
    case "trigger":
      return ctx.compaction.trigger ?? slotBuiltin(slot);
    case "preservation":
      // 未设时按 auto 显示,不是登记表的启动缺省。
      return st.preservation || "auto";
    case "execution":
      return st.execution ?? slotBuiltin(slot);
    case "steering":
      return st.steering ?? slotBuiltin(slot);
    case "effort":
      return ctx.agent.effort ?? "auto";
    case "toolprompts":
      return ctx.slots.toolPrompts.style ?? slotBuiltin(slot);
  }
}

/** 把一个槽设成一个值;打字形态与选单都走这里。返回要打到屏幕上的文本。 */
async function applySlot(ctx: TuiContext, slot: SlotName, value: string): Promise<string> {
  switch (slot) {
    case "effort":
      return setEffort(ctx, value);
    case "trigger":
      return slotCommand(ctx, "compaction", value);
    case "toolprompts":
      return slotCommand(ctx, "toolPrompts", value);
    default:
      return slotCommand(ctx, slot, value);
  }
}

/** /set:选槽 → 选值。工具描述编辑多一层。 */
async function setCommand(ctx: TuiContext, arg: string): Promise<void> {
  const [slot, value] = commandParts(arg);
  if (slot) {
    if (!isSlotName(slot)) {
      ctx.note(c.danger(`unknown setting ${slot}`) + c.subtle(`  ${SLOTS.join(" ")}`));
      return;
    }
    if (value) {
      ctx.note(await applySlot(ctx, slot, value));
      return;
    }
  }
  let chosen: SlotName | undefined = isSlotName(slot) ? slot : undefined;
  if (!chosen) {
    const rows: PickRow[] = SLOTS.map((s) => ({
      label: s,
      note: `${slotCurrent(ctx, s)} · ${slotNote(s)}`,
    }));
    const picked = await choose(
      ctx,
      title("Set", "quick switches for this session; each row shows the current value"),
      rows,
    );
    if (!picked || !isSlotName(picked.row.label)) return;
    chosen = picked.row.label;
  }
  const values = slotValues(ctx, chosen);
  const picked = await choose(
    ctx,
    title(chosen, `now ${slotCurrent(ctx, chosen)} · ${slotNote(chosen)}`),
    valueRows(values, slotCurrent(ctx, chosen)),
    chosen === "toolprompts"
      ? `Put task-specific preferences in messages. Definition changes may reduce prompt cache reuse.\n${menuHint()}`
      : undefined,
  );
  if (!picked) return;
  const v = picked.row.label;
  if (chosen === "toolprompts" && (v === "edit" || v === "reset")) {
    const edited = new Set(Object.keys(ctx.slots.toolPrompts.descriptions ?? {}));
    const tools = ctx.tools.filter((t) => v === "edit" || edited.has(t.name));
    if (tools.length === 0) {
      ctx.note(c.subtle("· no edited descriptions"));
      return;
    }
    const t = await choose(
      ctx,
      title(`${v} description`, v === "edit" ? "edit here" : "drops your edit"),
      tools.map((x) => ({
        label: x.name,
        note: `${edited.has(x.name) ? "edited · " : ""}${firstLine(x.description, 50)}`,
      })),
    );
    if (t) ctx.note(await applySlot(ctx, chosen, `${v} ${t.row.label}`));
    return;
  }
  ctx.note(await applySlot(ctx, chosen, v));
}

/** app.thinking.cycle:auto → 模型声明的各级(没声明就全部)→ auto。 */
export async function cycleEffort(ctx: TuiContext): Promise<void> {
  const order = ["auto", ...(ctx.model.effortLevels ?? EFFORT_LEVELS)];
  const next = order[(order.indexOf(ctx.agent.effort ?? "auto") + 1) % order.length] as string;
  ctx.note(await setEffort(ctx, next));
}

/** 强度级别:缺省不传;设了就记进每条 request 事件,下一请求生效。 */
async function setEffort(ctx: TuiContext, arg: string): Promise<string> {
  const levels = ctx.model.effortLevels;
  if (arg === "auto") {
    await applySettingNow(ctx, settingDef("effort") as SettingDef, undefined);
    return c.muted("· effort omitted again");
  }
  const level = parseEffort(arg);
  if (!level)
    return (
      c.danger(`unknown level "${arg}"`) + c.subtle(`  options: ${EFFORT_LEVELS.join(" ")} auto`)
    );
  await applySettingNow(ctx, settingDef("effort") as SettingDef, level);
  const clamped =
    levels && !levels.includes(level)
      ? c.subtle(` · this model declares ${levels.join("/")}; clamped down when sending`)
      : "";
  return c.muted(`· effort ${level} from the next request`) + clamped;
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
        c.danger(`unknown edit action ${sub}`) +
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
    ctx.note(c.danger(`✗ ${errorMessage(err)}`));
    return false;
  }
  if (setDefault) saveDefaultModel(ctx);
  return true;
}

/** 缺省写盘与当前模型运行分开,失败时可直接重试。 */
function saveDefaultModel(ctx: TuiContext): void {
  const name = `${ctx.model.info.providerName}/${ctx.model.info.model}`;
  try {
    ctx.deps.settings?.setDefault(name);
    ctx.note(c.muted(`· default model set to ${name}`));
  } catch (err) {
    ctx.note(
      c.danger(`✗ default could not be saved: ${errorMessage(err)}`) +
        c.muted(`\nCurrent model remains ${name}.\n`) +
        c.danger("Default not saved · /model default"),
    );
  }
}

const ASK_PROVIDER = "ask the provider";

async function modelUse(ctx: TuiContext, name: string): Promise<boolean | undefined> {
  const picked = await choose(
    ctx,
    title("Use model", name),
    modelUseRows(),
    `${K.move} choose · ${K.enter} apply · ${K.esc} cancel`,
  );
  return picked ? picked.row.label === SAVE_MODEL_DEFAULT : undefined;
}

/** /model:无参数弹列表(末行可向供应商要清单);/model 名 直接切;/model default 把当前设为缺省;/model list 问供应商。 */
async function modelCommand(ctx: TuiContext, arg: string): Promise<void> {
  const { deps, model } = ctx;
  if (arg === "list") return listRemoteModels(ctx);
  if (!deps.settings) {
    ctx.note(c.danger("settings interface not configured"));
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
  const current = `${model.info.providerName}/${model.info.model}`;
  const rows: PickRow[] = deps.settings.listModels().map((m) => ({
    label: m,
    ...(m === current && { current: true, note: "current" }),
  }));
  if (!model.info.virtual)
    rows.push({
      label: ASK_PROVIDER,
      note: `${model.info.providerName} lists what it serves; new ones get added to the config`,
    });
  const picked = await choose(
    ctx,
    title("Model", "configured models"),
    rows,
    `${K.move} choose · ${K.enter} actions · ${K.esc} back`,
  );
  if (!picked) return;
  if (picked.row.label === ASK_PROVIDER) return listRemoteModels(ctx);
  const save = await modelUse(ctx, picked.row.label);
  if (save !== undefined) useModel(ctx, picked.row.label, save);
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
    ctx.note(c.danger("this provider cannot list models"));
    return;
  }
  const controller = new AbortController();
  const active = () => !controller.signal.aborted && ctx.agent.provider === p;
  // 请求和后续元数据查询共同归这个弹窗所有,关闭或替换时取消。
  const waiting = {
    invalidate() {},
    render(width: number) {
      return [title("Models", providerName), c.muted(`Listing models · ${K.esc} cancel`)].map(
        (line) => truncateToWidth(line, width),
      );
    },
    handleInput(data: string) {
      if (matchesKey(data, Key.escape)) ctx.dialog.close();
    },
  };
  ctx.dialog.open(waiting, () => controller.abort());
  const s = ctx.deps.settings;
  const rows: PickRow[] = [];
  const inferred = new Map<string, ModelConfig>();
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
    for (const m of remote) {
      if (configured.includes(m)) continue;
      if (s?.describeModel && s.addModel) {
        const d = await s.describeModel(providerName, m);
        if (!active()) return;
        inferred.set(m, d.model);
        rows.push({ label: m, note: `not in config · ${describeInferred(d)}` });
      } else rows.push({ label: m, note: "not in config", disabled: true });
    }
  } catch (err) {
    if (active())
      ctx.note(
        c.danger(`✗ listing failed: ${errorMessage(err)}\nModels unavailable · /model list`),
      );
    return;
  } finally {
    // 迟到的结束不能关闭用户随后打开的界面。
    if (ctx.dialog.component === waiting) ctx.dialog.close();
  }
  const picked = await choose(
    ctx,
    `${c.bold(c.text("Models"))}  ${c.muted(providerName)}  ${c.subtle(`server ${remote.length} · configured ${configured.length}`)}`,
    rows,
    `${K.move} choose · ${K.enter} actions · ${K.esc} back`,
  );
  if (!picked || ctx.agent.provider !== p) return;
  const name = `${providerName}/${picked.row.label}`;
  const save = await modelUse(ctx, name);
  if (save === undefined || ctx.agent.provider !== p) return;
  const add = inferred.get(picked.row.label);
  if (add && s?.addModel) {
    s.addModel(providerName, add);
    ctx.note(
      c.muted(
        `· ${providerName}/${picked.row.label} added to the config (${picked.row.note?.replace(/^not in config · /, "") ?? ""})`,
      ),
    );
  }
  useModel(ctx, name, save);
}

export function openLogin(ctx: TuiContext, opts: { intro?: string; provider?: string }): void {
  const s = ctx.deps.settings;
  if (!s?.providers || !s.verifyKey) {
    ctx.note(c.danger("settings interface not configured"));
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
          ctx.note(c.muted(`· ${p}/${m.name} added to the config`));
        },
      }),
      ...(settings.catalogProviders && { catalogProviders: settings.catalogProviders }),
      ...(settings.addProvider && {
        addProvider: (n: string, p: ProviderConfig) => {
          settings.addProvider?.(n, p);
          ctx.note(c.muted(`· ${n} added to the config`));
        },
      }),
      setKey: (p, k, verified) => {
        const source = settings.providers?.().find((provider) => provider.name === p);
        settings.setKey(p, k);
        ctx.note(
          c.muted(
            `· key for ${p} saved to the credentials file${verified ? "" : " · not verified"}`,
          ),
        );
        if (source?.keySource === "env")
          ctx.note(
            c.muted(
              `· ${source.env ?? "Environment key"} still takes precedence over the saved key.`,
            ),
          );
      },
      ...(settings.removeKey && {
        removeKey: (p: string) => {
          settings.removeKey?.(p);
          const left = settings.providers?.().find((provider) => provider.name === p)?.keySource;
          ctx.note(
            c.muted(
              `· key for ${p} removed from the credentials file${left ? ` · a key still comes from the ${left === "env" ? "environment" : left}` : ""}`,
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
  const value = off.size === 0 ? "all" : `off: ${[...off].join(" ")}`;
  ctx.slots.state.tools = value;
  ctx.log.append({ type: "session/slot", at: now(), slot: "tools", value });
}

async function toolsCommand(ctx: TuiContext, arg: string): Promise<void> {
  const off = ctx.slots.disabledTools;
  const [sub = "", ...names] = arg.split(/\s+/).filter(Boolean);
  const known = (n: string) => ctx.tools.some((t) => t.name === n);
  if (sub === "on" || sub === "off" || sub === "only") {
    const bad = names.filter((n) => !known(n));
    if (bad.length > 0 || names.length === 0) {
      ctx.note(
        c.danger(`no tool named ${bad[0] ?? "?"}`) +
          c.subtle(`  tools: ${ctx.tools.map((t) => t.name).join(" ")}`),
      );
      return;
    }
    if (sub === "only") {
      off.clear();
      for (const t of ctx.tools) if (!names.includes(t.name)) off.add(t.name);
    } else for (const n of names) sub === "on" ? off.delete(n) : off.add(n);
    applyTools(ctx);
    ctx.note(c.muted(`· tools ${ctx.slots.state.tools}; applies from the next request`));
    return;
  }
  if (sub) {
    ctx.note(
      c.danger(`unknown tools action ${sub}`) + c.subtle("  on <tool> · off <tool> · only <tools>"),
    );
    return;
  }
  while (true) {
    const rows: PickRow[] = ctx.tools.map((t) => ({
      label: t.name,
      note: `${off.has(t.name) ? c.danger("off") : "on "} · ≈${toolDefinitionTokens([t])} tok · ${firstLine(t.description, 50)}`,
    }));
    const picked = await choose(
      ctx,
      title(
        "Tools",
        `${ctx.tools.length - off.size} of ${ctx.tools.length} on · ${K.enter} flips one`,
      ),
      rows,
      `${K.move} or 1–9 choose · ${K.enter} on/off · ${K.esc} done`,
    );
    if (!picked) break;
    const n = picked.row.label;
    if (off.has(n)) off.delete(n);
    else off.add(n);
    applyTools(ctx);
  }
  ctx.note(c.muted(`· tools ${ctx.slots.state.tools ?? "all"}; applies from the next request`));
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
          ...(ctx.deps.settings?.listModels() ?? []).map((label) => ({ label })),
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

async function sessionCommand(ctx: TuiContext, arg: string, selectSource = false): Promise<void> {
  const sw = ctx.deps.switchSession;
  const [sub, restArg] = commandParts(arg);
  const source = async (history: boolean) => {
    if (!selectSource) return undefined;
    const picked = await choose(ctx, title("Session setup", "choose the configuration source"), [
      ...(history ? [{ label: "history", note: "the combination recorded at this point" }] : []),
      { label: "current", note: "the combination currently in use" },
      { label: "defaults", note: "saved defaults" },
    ]);
    return picked?.row.label as "history" | "current" | "defaults" | undefined;
  };
  const need = (): boolean => {
    if (!sw) ctx.note(c.subtle("· switching sessions is not available here"));
    return !!sw;
  };
  const running = (): boolean => {
    if (ctx.work.busy) ctx.note(c.danger("cannot switch sessions while running; press Esc first"));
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
        `${K.move} choose · ${K.enter} continue · ${K.esc} back`,
      );
      if (picked) await sessionCommand(ctx, picked.row.label, true);
      return;
    }
    case "name": {
      if (ctx.deps.readOnlyReason) {
        ctx.note(c.danger(ctx.deps.readOnlyReason));
        return;
      }
      const apply = (value: string) => {
        if (!ctx.active()) throw new Error("This session is no longer active.");
        setSessionName(ctx.log, value);
        return c.muted(
          `Session name: ${plainDisplayText(sessionName(ctx.log.events) ?? "Unnamed")}`,
        );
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
      ctx.dialog.open(
        textReview(
          "Recovery · results unknown",
          body,
          () => ctx.deps.terminal.rows,
          () => ctx.dialog.close(),
          () => ctx.tui.requestRender(),
        ),
      );
      return;
    }
    case "inputs": {
      ctx.dialog.open(
        new PendingInputsView(ctx, () => {
          if (!ctx.agent.queued) return;
          if (ctx.work.preparing) {
            ctx.note(c.danger("Input is preparing; wait or press Esc first."));
            return;
          }
          if (ctx.deps.readOnlyReason || ctx.model.info.providerName === "none") {
            ctx.note(c.danger(ctx.deps.readOnlyReason ?? "Add a provider key before continuing."));
            return;
          }
          if (ctx.agent.stopping || ctx.agent.activityReceipt?.phase === "finalizing")
            throw new Error("Wait for the current turn to finish before continuing pending input.");
          ctx.dialog.close();
          if (ctx.agent.running)
            void ctx.agent
              .continuePending()
              .catch((error: unknown) => ctx.note(c.danger(`✗ ${errorMessage(error)}`)));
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
      const selected = await source(false);
      if (selectSource && !selected) return;
      sw?.({ kind: "new", ...(selected && { source: selected }) });
      return;
    }
    case "tree":
      openHistoryTree(ctx);
      return;
    case "select":
    case "stop-and-switch": {
      if (!/^\d+$/.test(restArg)) {
        ctx.note(c.danger(`Usage: /session ${sub} POSITION`));
        return;
      }
      await selectRoute(ctx, Number(restArg), sub === "stop-and-switch");
      return;
    }
    case "extract": {
      if (restArg && !/^\d+$/.test(restArg)) {
        ctx.note(c.danger("Usage: /session extract [POSITION]"));
        return;
      }
      await saveSessionCopy(ctx, { kind: "route", ...(restArg && { position: Number(restArg) }) });
      return;
    }
    case "duplicate":
      if (restArg) ctx.note(c.danger("Usage: /session duplicate"));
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
      const views = ctx.deps.toolRenderers
        ? renderToolViews(events, ctx.deps.toolRenderers, extensionView(ctx), ctx.cwd)
        : undefined;
      await writeSessionHtml(events, file, views, undefined, spendPrice(ctx));
      if (ctx.active())
        ctx.note(
          c.muted(`Exported HTML: ${plainDisplayText(file)} · full recorded tree · no upload`),
        );
      return;
    }
    case "share": {
      if (restArg) {
        ctx.note(c.danger("Usage: /session share"));
        return;
      }
      const events = ctx.log.events;
      const views = ctx.deps.toolRenderers
        ? renderToolViews(events, ctx.deps.toolRenderers, extensionView(ctx), ctx.cwd)
        : undefined;
      // 上传是对外发布:页面先生成,用户看过去向、大小和内容计数再决定。先给全文,Esc 之后再问。
      ctx.showLoader("Preparing share");
      try {
        const url = await shareSessionGist(events, views, {
          confirm: async (preview) => {
            ctx.hideLoader();
            await openDialog<void>(ctx, (done) =>
              textReview(
                "Share session",
                sharePreviewText(preview),
                () => ctx.deps.terminal.rows,
                done,
                () => ctx.tui.requestRender(),
              ),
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
              ? c.muted(`Shared: ${url} · download the HTML file from the gist to view it`)
              : c.subtle("Not shared. Nothing was uploaded."),
          );
      } finally {
        ctx.hideLoader();
      }
      return;
    }
    case "resume": {
      if (!need() || running()) return;
      const resume = async (file: string) => {
        const selected = await source(true);
        if (selectSource && !selected) return;
        sw?.({ kind: "resume", file, ...(selected && { source: selected }) });
      };
      if (restArg) {
        await resume(resolveSessionFile(restArg, ctx.deps.sessionsDir ?? sessionsDir(), ctx.cwd));
        return;
      }
      const dir = ctx.deps.sessionsDir ?? sessionsDir();
      const currentFile = ctx.log.path ?? ctx.deps.info.sessionFile;
      const sessions = () =>
        listSessions(dir, { includeMessages: true }).filter(
          (s) => !currentFile || resolve(s.file) !== resolve(currentFile),
        );
      const list = sessions();
      if (list.length === 0) {
        ctx.note(c.subtle(`No other sessions in ${dir}/.`));
        return;
      }
      selectSource = true;
      const selector = new SessionSelector(
        list,
        ctx.cwd,
        (file) =>
          void resume(file).catch((error) => ctx.note(c.danger(`✗ ${errorMessage(error)}`))),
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
        c.danger(`unknown session action ${sub}`) +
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
  if (!m) return c.subtle("memory is off. Start with --memory or set prompt.memory: true");
  if (m.all.length === 0) return c.subtle(`no memories. files: ${m.files.join(", ")}`);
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
      note(c.muted(`· cleared ${n} memories`));
      return;
    }
    case "forget": {
      let idx = Number(rest[0]);
      if (!rest[0]) {
        if (m.all.length === 0) {
          note(c.subtle("no memories"));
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
        note(c.danger(`no entry ${rest[0] ?? "?"} (${m.all.length} total)`));
        return;
      }
      note(c.muted(`· removed: ${forgetMemory(target.file, target.i)}`));
      return;
    }
    default:
      note(c.danger(`unknown memory action ${sub}`) + c.subtle("  show · forget [N] · clear"));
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

/** /copy [N]:上一条回复,或它的第 N 个代码块;没给 N 而有代码块时选。写进系统剪贴板(OSC 52)。 */
function lastReply(ctx: TuiContext): string | undefined {
  const last = [...ctx.log.events].reverse().find((e) => e.type === "assistant/message" && e.text);
  if (last?.type === "assistant/message") return last.text;
  ctx.note(c.danger("nothing to copy yet"));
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

async function copyCommand(ctx: TuiContext, arg: string): Promise<void> {
  const reply = lastReply(ctx);
  if (reply === undefined) return;
  const blocks = codeBlocks(reply);
  let n: number | undefined;
  if (arg.trim()) {
    n = Number(arg.trim());
    if (!Number.isInteger(n) || n < 1 || n > blocks.length) {
      ctx.note(
        c.danger(
          `the last reply has ${blocks.length} code block${blocks.length === 1 ? "" : "s"}; /copy N with N in that range`,
        ),
      );
      return;
    }
  } else if (blocks.length > 0) {
    const picked = await choose(ctx, title("Copy", "to the clipboard"), [
      { label: "reply", note: `the whole reply · ${reply.length} chars` },
      ...blocks.map((b, i) => ({
        label: `block ${i + 1}`,
        note: `${firstLine(b, 50)} · ${b.length} chars`,
      })),
    ]);
    if (!picked) return;
    if (picked.row.label !== "reply") n = Number(picked.row.label.slice(6));
  }
  const text = n === undefined ? reply : (blocks[n - 1] as string);
  copyToClipboard(ctx, text, n === undefined ? "the last reply" : `code block ${n}`);
}

// ---------- 面板 ----------

/** /help keys:每个应用动作、它当前的键和改法。 */
function keyActionsText(): string {
  const rows = appBindingRows();
  const width = Math.max(...rows.map(({ keys }) => keys.length));
  return [
    c.muted("Key actions"),
    ...rows.map(
      ({ id, keys, description }) =>
        `  ${c.text(keys.padEnd(width))}  ${c.muted(id)} ${c.subtle(`· ${description}`)}`,
    ),
    c.subtle(
      'Rebind under "keybindings" in the config: { "app.inspector": "ctrl+y" }. A list binds several keys; an empty list disables the action. tui.* editor actions use the same map. Applied by /reload or at the next start.',
    ),
  ].join("\n");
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
    ];
    const fill = async (text: string) => {
      if (ctx.inputReading) {
        ctx.note(
          c.muted("Reading clipboard… Draft unchanged; choose the command again afterward."),
        );
        return;
      }
      const draft = ctx.editor.getExpandedText();
      try {
        if (draft && !(await confirm(ctx, "Replace the current draft?", `Fill ${text.trim()}`)))
          return;
        if (ctx.inputReading || ctx.editor.getExpandedText() !== draft) {
          ctx.note(c.muted("Draft changed while choosing. Kept it; choose the command again."));
          return;
        }
        ctx.editor.setText(text);
        ctx.tui.requestRender();
      } catch (error) {
        ctx.note(c.danger(`✗ ${errorMessage(error)}`));
      }
    };
    for (const cmd of commands.filter(
      (entry) => entry.kind === "command" || entry.kind === "extension",
    )) {
      items.push({
        kind: "command",
        label: `/${cmd.name}`,
        note: cmd.kind === "extension" ? `extension · ${cmd.description}` : cmd.description,
        run: () => {
          if (cmd.name === "compact") void fill("/compact ");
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
            ctx.note(c.danger(errorMessage(error))),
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
    for (const name of s?.listModels() ?? []) {
      const current = name === `${ctx.model.info.providerName}/${ctx.model.info.model}`;
      items.push({
        kind: "model",
        label: name,
        ...(current && { note: "current" }),
        run: () => {
          useModel(ctx, name, false);
        },
      });
    }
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
        run: () => void fill(`/${entry.name} `),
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
    ctx.note(c.danger(`✗ ${errorMessage(error)}`));
  }
}

// ---------- 设置(/settings) ----------

/** 落一个开关:当场生效(能的话),写回配置,回一句说明。 */
async function setSetting(ctx: TuiContext, def: SettingDef, value: unknown): Promise<string> {
  const result = await changeSetting(ctx, def, value, "both");
  return result.ok ? result.message : c.danger(result.message);
}

/** /settings:无参数开全屏设置表;/settings key 定位到那一行;/settings key value 直接落。 */
async function extensionFlagSetting(
  ctx: TuiContext,
  flag: import("./extensions.js").LoadedExtensionFlag,
): Promise<void> {
  const def = settingDef("extensionOptions");
  if (!def || !ctx.deps.settings) {
    ctx.note(c.danger("Settings interface is unavailable."));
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
  ctx.note(result.ok ? c.muted(result.message) : c.danger(result.message));
}

async function mcpSettingsCommand(
  ctx: TuiContext,
  arg: string,
  requestedField?: string,
): Promise<void> {
  const access = ctx.deps.mcpPolicy;
  const entries = access?.entries() ?? [];
  if (!access || !entries.length) {
    ctx.note(c.subtle("No prepared MCP servers. Configure a server, then reload resources."));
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
      c.subtle(
        entry.untrusted
          ? "This server comes from an untrusted project's .mcp.json and is not in use. Trust the folder to use and edit it."
          : "This server is owned by an extension. Update its registration in that extension.",
      ),
    );
    return;
  }
  if (entry.overriddenFields?.includes(def.field)) {
    ctx.note(
      c.subtle(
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
    c.muted(
      `MCP ${plainDisplayText(server)} · ${def.field} saved to ${plainDisplayText(entry.source)}. Tool declarations apply from the next request.`,
    ),
  );
  ctx.updateStatus();
}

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
      ctx.note(c.danger(parsed));
      return;
    }
    ctx.note(c.muted(`· ${await setSetting(ctx, parsed.def, parsed.value)}`));
    return;
  }
  const view = settingsView(ctx);
  if (key && !view.focus(key)) {
    ctx.note(c.danger(`unknown setting ${key}`) + c.subtle("  /settings lists them"));
    return;
  }
  ctx.dialog.open(view);
}

/** Agent setup 与管线图互为入口;Esc 回到打开它的那一个。 */
function settingsView(ctx: TuiContext, onClose = () => ctx.dialog.close()): SetupView {
  const view: SetupView = new SetupView({
    ctx,
    set: (def, value, scope) => changeSetting(ctx, def, value, scope),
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
    .catch((err: unknown) => ctx.note(c.danger(`✗ ${errorMessage(err)}`)));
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
  if (
    ctx.deps.readOnlyReason &&
    !["help", "resources", "quit", "stop", "inspect", "session", "tasks", "copy", "login"].includes(
      cmd,
    )
  ) {
    ctx.note(c.danger(ctx.deps.readOnlyReason));
    return;
  }
  // 自定义命令保留原始调用,供消息接纳后清理草稿;内置命令仍立即接管输入。
  const entry = commandCatalogue(ctx).find((entry) => entry.name === cmd);
  if (entry?.kind === "extension") {
    if (!ctx.active()) return;
    if (ctx.work.busy) {
      ctx.note(c.muted("Work is running. Wait or press Esc first; your draft is kept."));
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
    const path = entry.kind === "template" ? entry.template.path : entry.skill.path;
    ctx.note(c.subtle(`· ${entry.kind} /${cmd}  ${path}`));
    await submitMessage(ctx, text, text, opts, () => expandEntry(entry, arg));
    return;
  }
  if (cmd !== "shell" && ctx.editor.getExpandedText().trim() === text.trim())
    ctx.editor.setText("");
  switch (cmd) {
    case "mcp": {
      const [action, server, ...more] = arg.split(/\s+/).filter(Boolean);
      const usage = "Usage: /mcp · /mcp login SERVER [REDIRECT_ADDRESS] · /mcp logout SERVER";
      if (!action) ctx.note(mcpList(ctx));
      else if (!server || (action !== "login" && action !== "logout")) ctx.note(c.danger(usage));
      else if (action === "login" && more.length === 1) {
        // 浏览器在另一台机器上:本机回调收不到跳转,用户把跳转到的地址交回给等待中的登录。
        const paste = pendingMcpLogins.get(server);
        if (paste) paste(more[0] as string);
        else ctx.note(c.danger(`No sign-in to ${plainDisplayText(server)} is waiting.`));
      } else if (more.length) ctx.note(c.danger(usage));
      else if (action === "logout")
        ctx.note(c.muted(mcpLogout(server, loadConfig().config, ctx.cwd)));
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
                c.muted(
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
          if (ctx.active()) ctx.note(c.muted(message));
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
      if (arg) ctx.note(c.danger("Usage: /reload"));
      else if (!ctx.deps.switchSession)
        ctx.note(c.subtle("Resource reload is not available in this host."));
      else await ctx.deps.switchSession({ kind: "reload" });
      break;
    case "resources":
      ctx.dialog.open(
        textReview(
          "Session resources",
          resourcesText({
            events: ctx.log.events,
            skills: ctx.skills,
            templates: ctx.templates,
            commands: ctx.commands,
            ...(ctx.deps.resources && { prepared: ctx.deps.resources }),
            ...(ctx.deps.mcp && { statuses: ctx.deps.mcp.statuses() }),
          }),
          () => ctx.deps.terminal.rows,
          () => ctx.dialog.close(),
          () => ctx.tui.requestRender(),
        ),
      );
      break;
    case "help":
      if (arg === "keys" || arg === "update")
        ctx.note(
          arg === "keys"
            ? keyActionsText()
            : `Clarook ${installedVersion() ?? "(version unavailable)"}\nExit Clarook, then update:\n${UPDATE_COMMAND}\nCheck at startup: /settings checkUpdates (saved defaults, next start).\nUpdates are never installed automatically. Your config and sessions stay outside the installation. For source checkouts, update the checkout instead.`,
        );
      else {
        // 命令表按宽度排版:窗口变宽变窄时续行仍缩在说明列下。
        ctx.transcript.addChild(new Block((width) => helpText(ctx, width)));
        ctx.tui.requestRender();
      }
      break;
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
      if (arg) ctx.note(c.danger("Usage: /pipeline"));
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
      if (arg) ctx.note(c.danger("Usage: /files"));
      else await filesCommand(ctx);
      break;
    case "diff":
      if (arg) ctx.note(c.danger("Usage: /diff"));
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
      await goalCommand(ctx, arg, (condition) => submitMessage(ctx, condition, condition, opts));
      break;
    case "memory":
      await memoryCommand(ctx, arg);
      break;
    case "compact":
      if (ctx.work.busy) {
        ctx.note(c.danger("cannot compact while running; press Esc first"));
        break;
      }
      await runInput(
        ctx,
        async () => {
          const log = ctx.log;
          const events = log.events;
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
            ctx.note(c.muted(`Session operation vetoed by ${checked.source}.`));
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
      ctx.note(
        c.danger(`unknown command /${cmd}`) +
          c.subtle(
            elsewhere(cmd)
              ? `  here: ${elsewhere(cmd)}`
              : `  /help lists the commands · ${keyLabel("app.palette")} searches everything`,
          ),
      );
  }
}
