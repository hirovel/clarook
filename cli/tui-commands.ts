// 输入:提交用户消息与 / 命令。无参数的内置命令按需要弹选单。
// 打字形态(/set approve ask)仍然认,给脚本、测试与熟手,帮助里不列。
// COMMANDS保存内置条目;commandCatalogue统一补全、面板、帮助和分发的名称优先级。
// (查看类在下半部分,编辑类在 tui-edit,槽类在 tui-slots,选单在 tui-menu)。

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Key, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import { Marked } from "marked";
import type { DeliverAs } from "../src/agent.js";
import { formatCacheWarmingStatus } from "../src/cache-warming.js";
import { DEFAULT_COMPACTION_SETTINGS } from "../src/compaction-presets.js";
import type { ModelConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { contextBreakdown, estimateTokens, toolDefinitionTokens } from "../src/context.js";
import { fmtCost } from "../src/cost.js";
import { now } from "../src/events.js";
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
import { systemAt, systemParts, systemText } from "../src/system-prompt.js";
import { contentText } from "../src/tool-result.js";
import { expandFileRefs } from "./attachments.js";
import { SESSIONS_DIR } from "./bootstrap.js";
import { firstLine, thesisLines } from "./cards.js";
import { commandCatalogue, commandParts, expandEntry } from "./command-catalogue.js";
import { commandUI, extensionView } from "./extension-ui.js";
import { commandContext, resolveExtensionOptions } from "./extensions.js";
import { appBindingRows, keyLabel, pairLabel } from "./keybindings.js";
import { formatBytes, type LlamaClient } from "./llama/client.js";
import { HubClient } from "./llama/huggingface.js";
import { hubReference, modelLine, othersLoaded, runLlama } from "./llama/manage.js";
import { describeStatus } from "./mcp/bridge.js";
import { mcpLogin, mcpLogout } from "./mcp/login.js";
import { skillSizeHint, skillSources } from "./prompt.js";
import { describeInferred } from "./registry.js";
import { resourcesText } from "./resources.js";
import { defaultSessionHtmlPath, writeSessionHtml } from "./session-export.js";
import { SessionSelector } from "./session-selector.js";
import { shareSessionGist } from "./session-share.js";
import { PendingInputsView, textReview } from "./session-view.js";
import { deleteSession, listSessions, resolveSessionFile, sessionRows } from "./sessions.js";
import { SetupView } from "./setup-view.js";
import { TasksView } from "./task-view.js";
import { copySequence, openUrl } from "./terminal-extras.js";
import { c } from "./theme.js";
import { renderToolViews } from "./tool-renderers.js";
import { clearMemory, forgetMemory, memoryEntries } from "./tools/memory.js";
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
import { pct, plainDisplayText } from "./tui-format.js";
import {
  extensionSessionControl,
  openHistoryTree,
  saveSessionCopy,
  selectRoute,
} from "./tui-history.js";
import { LoginDialog, modelUseRows, type PickRow, SAVE_MODEL_DEFAULT } from "./tui-login.js";
import { choose, confirm, HINT, inputLine, title, valueRows } from "./tui-menu.js";
import { Palette, type PaletteItem } from "./tui-palette.js";
import {
  applySettingNow,
  changeSetting,
  effectiveSetting,
  parseTyped,
  switchModel,
} from "./tui-settings.js";
import { enterShell, runUserShell, shellDraft, shellHelp } from "./tui-shell.js";
import { slotCommand, slotsList } from "./tui-slots.js";
import { openShortcutHelp } from "./tui-status.js";
import { TextEditor } from "./tui-text-editor.js";
import { installedVersion, UPDATE_COMMAND } from "./update-check.js";

// ---------- 提交 ----------

/** 原始输入与生成消息共用接纳条件,读取附件前就拒绝不可接纳的提交。 */
function inputBlocked(ctx: TuiContext): boolean {
  if (ctx.work.preparing) {
    ctx.note(
      c.soft(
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
    ctx.note(c.soft("Preparing paste; send after it appears."));
    return true;
  }
  if (ctx.deps.readOnlyReason) {
    ctx.note(c.zhu(ctx.deps.readOnlyReason));
    return true;
  }
  if (ctx.agent.storagePaused) {
    ctx.note(c.zhu("Recording buffer full. Fix saving and retry; your draft is still here."));
    ctx.updateStatus();
    return true;
  }
  return false;
}

/** 只有原始输入能选择用户 shell;展开后的正文直接进入消息提交。 */
export async function submit(
  ctx: TuiContext,
  raw: string,
  opts: { deliverAs?: DeliverAs } = {},
): Promise<void> {
  const shell = shellDraft(ctx, raw);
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
    ctx.note(c.soft("User shell is running. Wait or press Esc first; your draft is kept."));
    return;
  }
  if (ctx.model.info.providerName === "none") {
    ctx.note(c.zhu("no provider yet: add an API key first"));
    openLogin(ctx, {});
    return;
  }
  const draft = ctx.editor.getExpandedText();
  const fromEditor = draft.trim() === source.trim();
  const images = fromEditor ? ctx.draftImages.map((image) => ({ ...image })) : [];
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
      images,
      inputId: () => (sameDraft() ? inputId : undefined),
      prepare: (body, transformed) => {
        const expanded = expandFileRefs(source, ctx.cwd, transformed ? body : (expand?.() ?? body));
        for (const a of expanded.attachments) {
          ctx.note(
            a.skipped
              ? c.zhu(`· @${a.ref}: ${a.skipped}`)
              : c.faint(`· attached @${a.ref} (${a.bytes} bytes)`),
          );
        }
        return expanded.text;
      },
      accepted: (result) => {
        if (result.status === "accepted" && result.queued) {
          ctx.note(
            c.faint(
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
      ctx.note(c.zhu(`✗ ${errorMessage(error)}`));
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
      ctx.note(c.zhu(`✗ ${errorMessage(err)}`));
  } finally {
    ctx.hideLoader();
    ctx.updateStatus();
  }
}

// ---------- 帮助 ----------

function helpText(ctx: TuiContext): string {
  const entries = commandCatalogue(ctx);
  const extensions = entries.filter((entry) => entry.kind === "extension");
  const templates = entries.filter((entry) => entry.kind === "template");
  const skills = entries.filter((entry) => entry.kind === "skill");
  const row = (name: string, what: string) => `  ${c.ink(name.padEnd(10))} ${c.soft(what)}`;
  return [
    ...thesisLines(),
    "",
    c.soft("Commands") + c.faint("  a command with choices opens a list; ↑↓ Enter Esc"),
    ...entries
      .filter((entry) => entry.kind === "command")
      .map((x) => row(`/${x.name}`, x.description)),
    row("/help update", "installed version and manual update instructions"),
    row("/help keys", "every key action, its current keys and how to rebind"),
    ...(extensions.length > 0 ? [c.soft("Extensions")] : []),
    ...extensions.map((entry) => row(`/${entry.name}`, entry.description)),
    ...(ctx.deps.shortcuts?.length ? [c.soft("Extension keys")] : []),
    ...(ctx.deps.shortcuts ?? []).map((shortcut) =>
      row(shortcut.key, `${shortcut.description ?? "Extension action"} · ${shortcut.source}`),
    ),
    ...(ctx.deps.extensionFlags?.length ? [c.soft("Extension flags")] : []),
    ...(ctx.deps.extensionFlags ?? []).map((flag) =>
      row(`--${flag.name}`, `${flag.description ?? flag.type} · ${flag.source}`),
    ),
    c.soft("User shell"),
    c.soft(shellHelp()),
    ...(templates.length > 0 ? [c.soft("Templates")] : []),
    ...templates.map((t) => row(`/${t.name}`, t.description)),
    ...(skills.length > 0 ? [c.soft("Skills")] : []),
    ...skills.map((s) => row(`/${s.name}`, s.description || "(no description)")),
    c.soft("Keys"),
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
      ? c.zhu("off       ")
      : t.exposure === "hidden"
        ? c.faint("hidden    ")
        : declared.has(t.name)
          ? c.soft("declared  ")
          : c.faint("discover  ");
    return `  ${c.ink(t.name.padEnd(10))} ${c.soft(String(toolDefinitionTokens([t])).padStart(5))} ${c.faint("tok")}  ${state} ${c.faint((t.concurrency === "parallel" ? "parallel" : "sequential").padEnd(10))} ${c.ink(t.description.split("\n")[0]?.slice(0, 60) ?? "")}\n${" ".repeat(13)}${c.faint(`params: ${params.join(", ") || "(none)"}`)}`;
  });
  return [
    `${c.soft("Tools")} ${c.ink(`${declared.size} declared / ${ctx.tools.length} registered`)}  ${c.faint(`≈${total} tok of current definitions · level ${ctx.slots.state.toolPrompts} (/set) · /tools switches · full JSON in Ctrl+R → tool definitions`)}`,
    ...rows,
  ].join("\n");
}

function skillsList(ctx: TuiContext): string {
  const { skills } = ctx;
  const commands = commandCatalogue(ctx);
  const mode = effectiveSetting(ctx, settingDef("prompt.skills.mode") as SettingDef);
  const include = effectiveSetting(ctx, settingDef("prompt.skills.include") as SettingDef);
  const sources = [
    c.faint("Discovery order · first name wins · direct <name>/SKILL.md only"),
    ...skillSources(ctx.cwd, {
      sources: effectiveSetting(ctx, settingDef("prompt.skills.sources") as SettingDef) as Record<
        string,
        "on" | "off"
      >,
    }).map((source, i) =>
      c.faint(`  ${i + 1}. ${source.enabled ? "[x]" : "[ ]"} ${source.name}: ${source.path}`),
    ),
  ];
  if (skills.length === 0) {
    return [
      ...sources,
      c.faint("No skills found. Use /settings prompt.skills.sources to enable or add directories."),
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
    return `  ${c.ink(`/${s.name}`.padEnd(16))} ${c.ink(s.description || "(no description)")}\n${" ".repeat(19)}${c.soft(skillSizeHint(s))}\n${" ".repeat(19)}${c.faint(`${s.path} · ${flags}`)}`;
  });
  return [
    `${c.soft("Skills")} ${c.ink(`${skills.length}`)}  ${c.faint(`Mode: ${mode} · /<name> args to run one now; /settings to change the automatic range`)}`,
    c.faint(
      `Prepared text sizes; ~tok is a rough estimate. Current input is shown in ${keyLabel("app.context")}.`,
    ),
    c.faint("Body sizes exclude invocation text, arguments and referenced files."),
    c.faint("Tool permissions follow the current session's approval rules."),
    ...sources,
    "",
    ...rows,
  ].join("\n");
}

function sessionsList(ctx: TuiContext): string {
  const dir = ctx.deps.sessionsDir ?? SESSIONS_DIR;
  const list = listSessions(dir).slice(0, 15);
  if (list.length === 0) return c.faint(`No sessions in ${dir}/.`);
  return [
    `${c.soft("Sessions")} ${c.ink(`${list.length} most recent in ${dir}/`)}  ${c.faint("/session opens history and saved sessions; prune: clarook sessions prune --older-than 30d --yes")}`,
    ...sessionRows(list).map((l) => `  ${c.ink(l)}`),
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
    return c.faint(
      "No MCP servers. Configure mcp.servers in ~/.clarook/config.json, mcpServers in ./.mcp.json, or register a server from an extension.",
    );
  return [
    `${c.soft("MCP")} ${c.ink(`${list.length + skipped.length} servers`)}  ${c.faint("tools are named mcp__<server>__<tool>; approval rules mcp:<server>:<tool>; every RPC is an ext/event with source mcp")}`,
    ...list.flatMap((s) => {
      const mark =
        s.phase === "ready"
          ? c.soft("✓")
          : s.phase === "starting"
            ? c.faint("◌")
            : s.phase === "closed"
              ? c.faint("·")
              : c.zhu("✗");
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
        `  ${mark} ${c.ink(plainDisplayText(describeStatus(s)))}`,
        `    ${c.soft(`${shown} declared`)} · ${c.faint(`${deferred} discoverable · ${hidden} hidden · ${tools.length} catalog tools`)}`,
        ...(source ? [`    ${c.faint(`Source: ${plainDisplayText(source)}`)}`] : []),
      ];
    }),
    ...skipped.flatMap((server) => [
      `  ${c.faint("·")} ${c.soft(plainDisplayText(server.name))} ${c.faint(policies.find((entry) => entry.name === server.name)?.enabled === false ? "Disabled" : "Skipped")}`,
      `    ${c.faint(`Source: ${plainDisplayText(server.source)} · 0 declared`)}`,
    ]),
    c.faint(
      "/settings mcp manages exposure and per-tool rules. Loading tools never authorizes their execution.",
    ),
  ].join("\n");
}

/** 当前适配器的三张字段表。数据是适配器自己维护的静态清单,与代码同步。 */
function renderFields(ctx: TuiContext): string {
  const f = ctx.agent.provider.fields;
  if (!f) return c.faint("this provider has no field table");
  const block = (head: string, rows: string[]) => [
    c.bold(c.ink(head)),
    ...rows.map((r) => `  ${c.soft("·")} ${c.ink(r)}`),
  ];
  return [
    `${c.soft("protocol")} ${c.ink(f.protocol)}  ${c.faint(`model ${ctx.model.info.model} · byte-exact body in Ctrl+R → wire JSON`)}`,
    ...block("sends", f.sends),
    ...block("reads", f.reads),
    ...block("known but ignored", f.ignores),
  ].join("\n");
}

/** 当前系统提示词的明确段身份,与模型投影使用同一份事实。 */
function renderPrompt(ctx: TuiContext): string {
  const { log } = ctx;
  const start = log.events.find((e) => e.type === "session/start");
  if (start?.type !== "session/start") return c.faint("no session yet");
  const prompt = systemAt(log.events);
  const sections = systemParts(prompt);
  const total = sections
    .filter((section) => section.enabled)
    .reduce((n, section) => n + section.text.length, 0);
  const lines = [
    `${c.soft("System prompt")}  ${c.ink(`${sections.length} sections · ≈${estimateTokens(systemText(prompt))} tok`)}`,
  ];
  for (const s of sections) {
    lines.push(
      `  ${c.ink(`${s.name} [${s.id}]`.padEnd(16))} ${c.soft(`${s.enabled ? "on" : "off"} · ${String(estimateTokens(s.text)).padStart(6)} tok · ${pct(total > 0 && s.enabled ? s.text.length / total : 0).padStart(4)}`)}${s.source ? c.faint(`  ${s.source}`) : ""}`,
    );
  }
  const preamble = log.events[1];
  if (
    preamble?.type === "user/message" &&
    sections.every((section) => section.id !== "instructions")
  ) {
    lines.push(
      c.faint(
        "  project instructions and memory are in the first user message (--instructions-as user); see the first › line above",
      ),
    );
  }
  lines.push(
    c.faint(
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
      ? c.jin("Native context size unknown")
      : b.nativeItems !== undefined
        ? `${c.soft("Context")} ${c.ink(`~${b.size.tokens} tok`)} ${c.faint(`/ window ${b.window}; usage-calibrated`)}`
        : `${c.soft("Context")}  ${c.ink(`estimated ${b.estimatedTokens} tok`)} ${c.faint(`/ window ${b.window} · ${pct(b.usedShare)}`)}`,
    c.faint(
      "Known message text + current tool definitions (chars/4); total unmeasured. Images, opaque blocks and provider framing are not estimated.",
    ),
  ];
  if (b.nativeItems !== undefined)
    lines.push(
      c.faint(
        `Native window: ${b.nativeItems} items; known text below excludes the opaque window.`,
      ),
    );
  if (b.measuredTokens !== undefined)
    lines.push(c.faint(`last request measured ${b.measuredTokens} tok in`));
  const totals = ctx.usage.totals();
  if (ctx.req.count > 0) {
    lines.push(
      c.faint(
        `main session total: ${ctx.req.count} requests (${totals.requests} with individual usage) · in ${totals.inputTokens} · out ${totals.outputTokens} · cache read ${totals.cacheReadTokens} · cache write ${totals.cacheWriteTokens}`,
      ),
    );
    if (ctx.deps.showCostEstimate)
      lines.push(
        c.faint(
          totals.cost !== undefined
            ? `main session cost estimate ${fmtCost(totals.cost)} · excludes child sessions · reported tokens × configured/catalog rates, not a bill`
            : totals.knownCost !== undefined
              ? `main session known cost subtotal ${fmtCost(totals.knownCost)} (${totals.costStatus}) · excludes child sessions · missing amounts are not estimated`
              : `main session cost estimate unavailable (${totals.costStatus}) · excludes child sessions · see ${keyLabel("app.inspector")} for per-request usage`,
        ),
      );
  }
  if (ctx.agent.cacheWarming !== "off")
    lines.push(
      c.faint(
        `cache warming (${ctx.agent.cacheWarming}): ${formatCacheWarmingStatus(ctx.agent.cacheWarmingStatus)}`,
      ),
    );
  for (const p of b.parts) {
    const bar = "█".repeat(Math.max(1, Math.round(p.share * 24))).padEnd(24);
    lines.push(
      `${c.faint(bar)} ${pct(p.share).padStart(4)}  ${c.soft(`${p.tokens} tok · ${p.count} · ${p.label}`)}`,
    );
  }
  const sections = systemParts(systemAt(log.events));
  if (sections.length > 0) {
    const total = sections
      .filter((section) => section.enabled)
      .reduce((n, section) => n + section.text.length, 0);
    lines.push(c.soft("System prompt sections"));
    for (const s of sections) {
      const tok = estimateTokens(s.text);
      lines.push(
        c.faint(
          `  ├ ${s.name.padEnd(8)} ${s.enabled ? "on" : "off"} · ${String(tok).padStart(6)} tok · ${pct(total > 0 && s.enabled ? s.text.length / total : 0).padStart(4)}${s.source ? `  ${s.source}` : ""}`,
        ),
      );
    }
  }
  return lines.join("\n");
}

/** 打开检视器并切到某个视图。 */
function openView(ctx: TuiContext, view: "requests" | "events" | "compactions" | "context"): void {
  ctx.inspector.open();
  const insp = ctx.inspector.view;
  if (view === "events") insp.showEvents();
  else if (view === "compactions") insp.showCompactions();
  else if (view === "context") insp.showComposition();
  ctx.tui.requestRender();
}

/** 第 N 次请求的原始流,直接落到检视器接收分区。 */
function showRaw(ctx: TuiContext, n: number): void {
  if (!ctx.inspector.view.showRequest(n, 6)) {
    ctx.note(c.zhu(`No request #${n} (${ctx.req.count} so far)`));
    return;
  }
  ctx.inspector.open({ keep: true });
  ctx.tui.requestRender();
}

const INSPECT_SECTIONS = [
  "requests",
  "events",
  "context",
  "usage",
  "compactions",
  "prompt",
  "tools",
  "slots",
  "skills",
  "fields",
  "edits",
  "sessions",
  "raw",
] as const;
type InspectSection = (typeof INSPECT_SECTIONS)[number];

function isInspectSection(s: string): s is InspectSection {
  return (INSPECT_SECTIONS as readonly string[]).includes(s);
}

async function inspectSection(ctx: TuiContext, section: InspectSection, arg = ""): Promise<void> {
  const { note, log } = ctx;
  switch (section) {
    case "requests":
      openView(ctx, "requests");
      break;
    case "events":
    case "compactions":
    case "context":
      openView(ctx, section);
      break;
    case "usage":
      note(renderContext(ctx));
      break;
    case "prompt":
      note(renderPrompt(ctx));
      break;
    case "tools":
      note(toolsList(ctx));
      break;
    case "slots":
      note(slotsList(ctx));
      break;
    case "skills":
      note(skillsList(ctx));
      break;
    case "fields":
      note(renderFields(ctx));
      break;
    case "edits":
      note(editsList(ctx));
      break;
    case "sessions":
      note(sessionsList(ctx));
      break;
    case "raw": {
      const n = Number(arg);
      if (Number.isInteger(n) && n >= 1) {
        showRaw(ctx, n);
        break;
      }
      if (ctx.req.count === 0) {
        note(c.faint("no requests yet"));
        break;
      }
      // 选一次请求:编号、模型、停止原因。
      const rows: PickRow[] = [];
      let k = 0;
      for (let i = 0; i < log.events.length; i++) {
        const e = log.events[i];
        if (e?.type !== "request") continue;
        k += 1;
        const reply = log.events
          .slice(i + 1)
          .find((x) => x.type === "assistant/message" || x.type === "request/error");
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
      break;
    }
  }
}

/** /inspect:选一个分区。行注写它是什么、现在有多少。 */
async function inspectCommand(ctx: TuiContext, arg: string): Promise<void> {
  const [section = "", rest = ""] = arg.split(/\s+/, 2);
  if (section) {
    if (isInspectSection(section)) await inspectSection(ctx, section, rest);
    else ctx.note(c.zhu(`unknown section ${section}`) + c.faint(`  ${INSPECT_SECTIONS.join(" ")}`));
    return;
  }
  const { log } = ctx;
  const count = (t: string) => log.events.filter((e) => e.type === t).length;
  const edits = count("context/edit") + count("context/drop");
  const rows: PickRow[] = [
    {
      label: "requests",
      note: `every request as sent and received · ${ctx.req.count} · ${keyLabel("app.inspector")}`,
    },
    {
      label: "context",
      note: `every message the model sees next, with actions · ${keyLabel("app.context")}`,
    },
    { label: "usage", note: "tokens per part, the session total, the window" },
    { label: "events", note: `the whole event array, one JSON per event · ${log.events.length}` },
    { label: "compactions", note: `which span became which summary · ${count("compaction")}` },
    { label: "edits", note: `edits and drops in this session · ${edits}` },
    { label: "prompt", note: "system prompt sections and where they come from" },
    {
      label: "tools",
      note: `tool definitions and their token cost · ${ctx.tools.length - ctx.slots.disabledTools.size} on`,
    },
    { label: "slots", note: "every strategy slot and its current value" },
    { label: "skills", note: `skills found · ${ctx.skills.length}` },
    { label: "mcp", note: `MCP servers · ${ctx.deps.mcp?.statuses().length ?? 0}` },
    { label: "fields", note: "what this protocol sends, reads and knowingly ignores" },
    { label: "sessions", note: "recent session files" },
    { label: "raw", note: "the raw stream of one request, as received" },
  ];
  const picked = await choose(ctx, title("Inspect", "what do you want to see"), rows);
  if (picked?.row.label === "mcp") ctx.note(mcpList(ctx));
  else if (picked && isInspectSection(picked.row.label))
    await inspectSection(ctx, picked.row.label);
}

// ---------- 槽(/set) ----------

const SLOTS = [
  "approve",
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

/** 一个槽的可选值与说明。 */
function slotValues(ctx: TuiContext, slot: SlotName): { label: string; note?: string }[] {
  switch (slot) {
    case "approve":
      return [
        { label: "all", note: "never ask; run every tool call" },
        { label: "ask", note: "ask before every tool call" },
        { label: "policy", note: "rules decide; ask only where the rules say so" },
      ];
    case "compaction":
      return settingDef("compaction")?.values?.map((choice) => ({ ...choice })) ?? [];
    case "trigger":
      return [
        { label: "threshold", note: "compact automatically past the threshold" },
        { label: "manual", note: "only on /compact; overflow still compacts once" },
        { label: "remind", note: "never automatically; the status line says when you are past it" },
      ];
    case "preservation":
      return [
        { label: "tokens 20000", note: "keep the most recent 20k tokens verbatim" },
        { label: "tokens 50000", note: "keep the most recent 50k tokens verbatim" },
        { label: "ratio 0.3", note: "keep the most recent 30% of the window" },
        { label: "ratio 0.5", note: "keep the most recent 50% of the window" },
      ];
    case "execution":
      return [
        { label: "sequential", note: "one tool call at a time" },
        { label: "parallel", note: "adjacent read-only calls run together" },
      ];
    case "steering":
      return [
        { label: "step", note: "a queued message is injected at the next step" },
        { label: "turn", note: "only once the model stops calling tools" },
      ];
    case "effort": {
      const levels = ctx.model.effortLevels;
      return [
        { label: "auto", note: "omit the parameter; the provider decides" },
        ...EFFORT_LEVELS.map((l) => ({
          label: l,
          ...(levels &&
            !levels.includes(l) && { note: "not declared by this model; clamped down" }),
        })),
      ];
    }
    case "toolprompts":
      return [
        { label: "brief", note: "core only: what the tool does and its limits" },
        { label: "explain", note: "core plus guidance on when to use which" },
        { label: "rules", note: "explain plus ALWAYS / NEVER rules" },
        { label: "save", note: "write the level and your edits to the config" },
        { label: "edit", note: "edit one tool's description here" },
        { label: "reset", note: "drop your edit of one tool's description" },
      ];
  }
}

function slotCurrent(ctx: TuiContext, slot: SlotName): string {
  const st = ctx.slots.state;
  switch (slot) {
    case "approve":
      return ctx.approval.mode;
    case "compaction":
      return st.compaction ?? DEFAULT_COMPACTION_SETTINGS.compaction;
    case "trigger":
      return ctx.compaction.trigger ?? "threshold";
    case "preservation":
      return st.preservation || "auto";
    case "execution":
      return st.execution ?? "sequential";
    case "steering":
      return st.steering ?? "step";
    case "effort":
      return ctx.agent.effort ?? "auto";
    case "toolprompts":
      return ctx.slots.toolPrompts.style ?? "explain";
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

/** /set:选槽 → 选值。审批的规则与工具描述编辑各多一层。 */
async function setCommand(ctx: TuiContext, arg: string): Promise<void> {
  const [slot, value] = commandParts(arg);
  if (slot) {
    if (!isSlotName(slot)) {
      ctx.note(c.zhu(`unknown slot ${slot}`) + c.faint(`  ${SLOTS.join(" ")}`));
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
      note: `${slotCurrent(ctx, s)} · ${SLOT_NOTES[s]}`,
    }));
    const picked = await choose(
      ctx,
      title("Set", "pick a slot; the value in each row is the current one"),
      rows,
    );
    if (!picked || !isSlotName(picked.row.label)) return;
    chosen = picked.row.label;
  }
  if (chosen === "approve") return approveMenu(ctx);
  const values = slotValues(ctx, chosen);
  const picked = await choose(
    ctx,
    title(chosen, `now ${slotCurrent(ctx, chosen)} · ${SLOT_NOTES[chosen]}`),
    valueRows(values, slotCurrent(ctx, chosen)),
    chosen === "toolprompts"
      ? `Put task-specific preferences in messages. Definition changes may reduce prompt cache reuse.\n${HINT}`
      : undefined,
  );
  if (!picked) return;
  const v = picked.row.label;
  if (chosen === "toolprompts" && (v === "edit" || v === "reset")) {
    const edited = new Set(Object.keys(ctx.slots.toolPrompts.descriptions ?? {}));
    const tools = ctx.tools.filter((t) => v === "edit" || edited.has(t.name));
    if (tools.length === 0) {
      ctx.note(c.faint("· no edited descriptions"));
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

const SLOT_NOTES: Record<SlotName, string> = {
  approve: "whether tool calls ask you first",
  compaction: "how the older context is shrunk",
  trigger: "when compaction runs",
  preservation: "how much recent context compaction keeps",
  execution: "one tool call at a time or read-only ones together",
  steering: "when a queued message reaches the model",
  effort: "reasoning effort sent with each request",
  toolprompts: "how much of each tool description the model sees",
};

/** 审批槽的选单:模式、规则(增删)、cwd 之外。规则本身要打字,选中后填进输入框。 */
async function approveMenu(ctx: TuiContext): Promise<void> {
  const a = ctx.approval;
  const rules = [
    ...(a.cfg.allow ?? []).map((r) => `allow ${r}`),
    ...(a.cfg.deny ?? []).map((r) => `deny ${r}`),
  ];
  const rows: PickRow[] = [
    ...valueRows(slotValues(ctx, "approve"), a.mode),
    { label: "allow a rule", note: "type it: tool or tool:pattern, e.g. bash:git *" },
    { label: "deny a rule", note: "type it: tool or tool:pattern, e.g. edit:src/**" },
    ...(rules.length > 0 ? [{ label: "forget a rule", note: `${rules.length} rules` }] : []),
    {
      label: "outside cwd",
      note: `now ${a.cfg.outsideCwd ?? "ask"} · paths outside the working directory`,
    },
  ];
  const picked = await choose(ctx, title("approve", `now ${a.mode} · ${SLOT_NOTES.approve}`), rows);
  if (!picked) return;
  const v = picked.row.label;
  if (v === "allow a rule" || v === "deny a rule") {
    ctx.editor.setText(`/set approve ${v.split(" ")[0]} `);
    ctx.note(c.faint("· type the rule after the command and press Enter"));
    ctx.tui.requestRender();
    return;
  }
  if (v === "forget a rule") {
    const r = await choose(
      ctx,
      title("forget", "the rule stops applying"),
      rules.map((x) => ({ label: x })),
    );
    if (r)
      ctx.note(
        await applySlot(ctx, "approve", `forget ${r.row.label.replace(/^(allow|deny) /, "")}`),
      );
    return;
  }
  if (v === "outside cwd") {
    const o = await choose(
      ctx,
      title("outside cwd", "tool calls that touch paths outside the working directory"),
      valueRows(
        [
          { label: "ask", note: "ask you" },
          { label: "allow", note: "run" },
          { label: "deny", note: "refuse" },
        ],
        a.cfg.outsideCwd ?? "ask",
      ),
    );
    if (o) ctx.note(await applySlot(ctx, "approve", `outside ${o.row.label}`));
    return;
  }
  ctx.note(await applySlot(ctx, "approve", v));
}

/** 强度级别:缺省不传;设了就记进每条 request 事件,下一请求生效。 */
async function setEffort(ctx: TuiContext, arg: string): Promise<string> {
  const levels = ctx.model.effortLevels;
  if (arg === "auto") {
    await applySettingNow(ctx, settingDef("effort") as SettingDef, undefined);
    return c.soft("· effort omitted again");
  }
  const level = parseEffort(arg);
  if (!level)
    return c.zhu(`unknown level "${arg}"`) + c.faint(`  options: ${EFFORT_LEVELS.join(" ")} auto`);
  await applySettingNow(ctx, settingDef("effort") as SettingDef, level);
  const clamped =
    levels && !levels.includes(level)
      ? c.faint(` · this model declares ${levels.join("/")}; clamped down when sending`)
      : "";
  return c.soft(`· effort ${level} from the next request`) + clamped;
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
        c.zhu(`unknown edit action ${sub}`) +
          c.faint("  context · retry · list · N · drop N · compare N · restore N · rewind N"),
      );
  }
}

// ---------- 模型与登录 ----------

/** 返回当前模型是否切换成功;缺省值保存失败不撤回已完成的切换。 */
function useModel(ctx: TuiContext, name: string, setDefault: boolean): boolean {
  try {
    switchModel(ctx, name);
  } catch (err) {
    ctx.note(c.zhu(`✗ ${errorMessage(err)}`));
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
    ctx.note(c.soft(`· default model set to ${name}`));
  } catch (err) {
    ctx.note(
      c.zhu(`✗ default could not be saved: ${errorMessage(err)}`) +
        c.soft(`\nCurrent model remains ${name}.\n`) +
        c.zhu("Default not saved · /model default"),
    );
  }
}

const ASK_PROVIDER = "ask the provider";

async function modelUse(ctx: TuiContext, name: string): Promise<boolean | undefined> {
  const picked = await choose(
    ctx,
    title("Use model", name),
    modelUseRows(),
    "↑↓ choose · Enter apply · Esc cancel",
  );
  return picked ? picked.row.label === SAVE_MODEL_DEFAULT : undefined;
}

/** /model:无参数弹列表(末行可向供应商要清单);/model 名 直接切;/model default 把当前设为缺省;/model list 问供应商。 */
async function modelCommand(ctx: TuiContext, arg: string): Promise<void> {
  const { deps, model } = ctx;
  if (arg === "list") return listRemoteModels(ctx);
  if (!deps.settings) {
    ctx.note(c.zhu("settings interface not configured"));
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
    "↑↓ choose · Enter actions · Esc back",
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
    ctx.note(c.zhu("this provider cannot list models"));
    return;
  }
  const controller = new AbortController();
  const active = () => !controller.signal.aborted && ctx.agent.provider === p;
  // 请求和后续元数据查询共同归这个弹窗所有,关闭或替换时取消。
  const waiting = {
    invalidate() {},
    render(width: number) {
      return [title("Models", providerName), c.soft("Listing models · Esc cancel")].map((line) =>
        truncateToWidth(line, width),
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
            : `${c.zhu("✗")} not on the server; possibly retired${note ? ` · ${note}` : ""}`,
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
      ctx.note(c.zhu(`✗ listing failed: ${errorMessage(err)}\nModels unavailable · /model list`));
    return;
  } finally {
    // 迟到的结束不能关闭用户随后打开的界面。
    if (ctx.dialog.component === waiting) ctx.dialog.close();
  }
  const picked = await choose(
    ctx,
    `${c.bold(c.ink("Models"))}  ${c.soft(providerName)}  ${c.faint(`server ${remote.length} · configured ${configured.length}`)}`,
    rows,
    "↑↓ choose · Enter actions · Esc back",
  );
  if (!picked || ctx.agent.provider !== p) return;
  const name = `${providerName}/${picked.row.label}`;
  const save = await modelUse(ctx, name);
  if (save === undefined || ctx.agent.provider !== p) return;
  const add = inferred.get(picked.row.label);
  if (add && s?.addModel) {
    s.addModel(providerName, add);
    ctx.note(
      c.soft(
        `· ${providerName}/${picked.row.label} added to the config (${picked.row.note?.replace(/^not in config · /, "") ?? ""})`,
      ),
    );
  }
  useModel(ctx, name, save);
}

export function openLogin(ctx: TuiContext, opts: { intro?: string; provider?: string }): void {
  const s = ctx.deps.settings;
  if (!s?.providers || !s.verifyKey) {
    ctx.note(c.zhu("settings interface not configured"));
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
          ctx.note(c.soft(`· ${p}/${m.name} added to the config`));
        },
      }),
      setKey: (p, k, verified) => {
        const source = settings.providers?.().find((provider) => provider.name === p);
        settings.setKey(p, k);
        ctx.note(
          c.soft(
            `· key for ${p} saved to the credentials file${verified ? "" : " · not verified"}`,
          ),
        );
        if (source?.keySource === "env")
          ctx.note(
            c.soft(
              `· ${source.env ?? "Environment key"} still takes precedence over the saved key.`,
            ),
          );
      },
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

// ---------- llama.cpp 路由器(/llama) ----------

/** 跑一次加载或下载。进行中留一个只有"停止"的选单;Esc 或 Enter 先确认再取消。 */
async function llamaRun(
  ctx: TuiContext,
  client: LlamaClient,
  action: "load" | "download",
  model: string,
  unloadFirst: readonly string[],
): Promise<boolean> {
  const verb = action === "load" ? "loading" : "download";
  const abort = new AbortController();
  let finished = false;
  let last = "";
  ctx.showLoader(action === "load" ? "Loading model" : "Downloading model");
  const run = runLlama(client, action, model, {
    unloadFirst,
    signal: abort.signal,
    onProgress: (line) => {
      if (line === last || !ctx.active()) return;
      last = line;
      ctx.showLoader(line);
    },
  }).finally(() => {
    finished = true;
    ctx.hideLoader();
    if (ctx.active()) ctx.dialog.close();
  });
  // 先接住拒绝,下面的选单循环结束后再统一处理结果。
  run.catch(() => {});
  while (!finished && ctx.active()) {
    await choose(
      ctx,
      title(
        "llama.cpp",
        `${action === "load" ? "loading" : "downloading"} ${plainDisplayText(model)}`,
      ),
      [{ label: `Stop ${verb}`, note: "the router keeps files it already has" }],
      "Enter or Esc stop",
    );
    if (finished) break;
    if (await confirm(ctx, `Stop ${verb} ${plainDisplayText(model)}?`, `Stop ${verb}`)) {
      abort.abort();
      break;
    }
  }
  try {
    const done = await run;
    ctx.note(
      c.soft(
        done
          ? `· ${plainDisplayText(model)} ${action === "load" ? "loaded · choose it with /model" : "downloaded · load it from /llama"}`
          : `· ${verb} of ${plainDisplayText(model)} cancelled`,
      ),
    );
    return done;
  } catch (error) {
    ctx.note(c.zhu(`✗ ${errorMessage(error)}`));
    return false;
  }
}

/** 搜索 Hugging Face,选仓库与量化档位;返回路由器下载接口用的写法。 */
async function llamaPickDownload(ctx: TuiContext, query: string): Promise<string | undefined> {
  if (hubReference(query)) return query.trim();
  const hub = new HubClient();
  const found = await hub.search(query);
  if (!found.length) {
    ctx.note(c.faint("No GGUF repositories found."));
    return undefined;
  }
  const repo = await choose(
    ctx,
    title("Download model", "GGUF repositories, most downloaded first"),
    found.map((model) => ({ label: model.id, note: `${model.downloads} downloads` })),
  );
  if (!repo) return undefined;
  const details = await hub.details(repo.row.label);
  if (details.gated)
    ctx.note(
      c.zhu(
        `${plainDisplayText(details.id)} is gated: request access at https://huggingface.co/${plainDisplayText(details.id)}; the llama.cpp server needs HF_TOKEN in its own environment.`,
      ),
    );
  if (!details.quantizations.length) return details.id;
  const quant = await choose(
    ctx,
    title("Download model", plainDisplayText(details.id)),
    details.quantizations.map((entry) => ({
      label: entry.name,
      ...(entry.size !== undefined && { note: formatBytes(entry.size) }),
    })),
  );
  return quant ? `${details.id}:${quant.row.label}` : undefined;
}

async function llamaCommand(ctx: TuiContext, arg: string): Promise<void> {
  const llama = ctx.deps.settings?.llama;
  const routers = llama?.routers() ?? [];
  if (!llama || !routers.length) {
    ctx.note(
      c.faint(
        "No llama.cpp router configured. Run `clarook llama connect [URL]` in a shell, then /reload.",
      ),
    );
    return;
  }
  if (ctx.work.busy) {
    ctx.note(c.zhu("cannot manage models while running; press Esc first"));
    return;
  }
  let router = routers[0] as (typeof routers)[number];
  if (routers.length > 1) {
    const picked = await choose(
      ctx,
      title("llama.cpp", "which router"),
      routers.map(({ name, client }) => ({ label: name, note: client.serverUrl })),
    );
    const found = routers.find(({ name }) => name === picked?.row.label);
    if (!found) return;
    router = found;
  }
  const { client } = router;
  const DOWNLOAD = "Download model…";
  const [sub, ...rest] = arg.split(/\s+/).filter(Boolean);
  let pendingDownload = sub === "download" || sub === "search" ? rest.join(" ") : undefined;
  if (sub && pendingDownload === undefined) {
    ctx.note(c.zhu("Usage: /llama · /llama search QUERY · /llama download OWNER/REPO[:QUANT]"));
    return;
  }
  while (ctx.active()) {
    try {
      if (pendingDownload !== undefined) {
        const query = pendingDownload;
        pendingDownload = undefined;
        const reference = query ? await llamaPickDownload(ctx, query) : undefined;
        if (reference) await llamaRun(ctx, client, "download", reference, []);
        continue;
      }
      // 路由器可能被别的客户端共用:每次都显示它当前报告的状态。
      const models = await client.list();
      const problems = await llama.sync(router.name);
      for (const problem of problems) ctx.note(c.zhu(problem));
      const picked = await choose(
        ctx,
        title("llama.cpp", `${router.name} · ${client.serverUrl} · pick a model to load or unload`),
        [
          ...models.map((model) => ({
            label: model.id,
            note: modelLine(model),
            current: model.status.value === "loaded",
          })),
          { label: DOWNLOAD, note: "search Hugging Face, or enter owner/repository[:quant]" },
        ],
      );
      if (!picked) return;
      if (picked.row.label === DOWNLOAD) {
        pendingDownload =
          (await inputLine(
            ctx,
            "Download model",
            "Search words, or an exact owner/repository[:quant]",
          )) ?? undefined;
        if (pendingDownload === undefined) continue;
        continue;
      }
      const model = models.find(({ id }) => id === picked.row.label);
      if (!model) continue;
      if (model.status.value !== "unloaded") {
        await client.unload(model.id);
        ctx.note(c.soft(`· ${plainDisplayText(model.id)} unloaded`));
        continue;
      }
      const others = othersLoaded(models, model.id);
      let unloadFirst: string[] = [];
      if (others.length) {
        const KEEP = "Keep them loaded";
        const decision = await choose(
          ctx,
          title("Other models are loaded", others.map(plainDisplayText).join(", ")),
          [
            { label: "Unload them first", note: "frees their memory before loading" },
            { label: KEEP, note: "load alongside" },
          ],
        );
        if (!decision) continue;
        if (decision.row.label !== KEEP) unloadFirst = others;
      }
      await llamaRun(ctx, client, "load", model.id, unloadFirst);
    } catch (error) {
      // 断开后不重放被打断的操作:重试只是重新连接并刷新状态。
      ctx.note(c.zhu(`✗ ${errorMessage(error)}`));
      const retry = await choose(ctx, title("llama.cpp", "the router did not answer"), [
        { label: "Retry", note: "reconnect and refresh the model state" },
        { label: "Close" },
      ]);
      if (retry?.row.label !== "Retry") return;
    }
  }
  await llama.sync(router.name);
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
        c.zhu(`no tool named ${bad[0] ?? "?"}`) +
          c.faint(`  tools: ${ctx.tools.map((t) => t.name).join(" ")}`),
      );
      return;
    }
    if (sub === "only") {
      off.clear();
      for (const t of ctx.tools) if (!names.includes(t.name)) off.add(t.name);
    } else for (const n of names) sub === "on" ? off.delete(n) : off.add(n);
    applyTools(ctx);
    ctx.note(c.soft(`· tools ${ctx.slots.state.tools}; applies from the next request`));
    return;
  }
  if (sub) {
    ctx.note(
      c.zhu(`unknown tools action ${sub}`) + c.faint("  on <tool> · off <tool> · only <tools>"),
    );
    return;
  }
  while (true) {
    const rows: PickRow[] = ctx.tools.map((t) => ({
      label: t.name,
      note: `${off.has(t.name) ? c.zhu("off") : "on "} · ≈${toolDefinitionTokens([t])} tok · ${firstLine(t.description, 50)}`,
    }));
    const picked = await choose(
      ctx,
      title("Tools", `${ctx.tools.length - off.size} of ${ctx.tools.length} on · Enter flips one`),
      rows,
      "↑↓ or 1–9 choose · Enter on/off · Esc done",
    );
    if (!picked) break;
    const n = picked.row.label;
    if (off.has(n)) off.delete(n);
    else off.add(n);
    applyTools(ctx);
  }
  ctx.note(c.soft(`· tools ${ctx.slots.state.tools ?? "all"}; applies from the next request`));
}

// ---------- 会话(/session) ----------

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
    if (!sw) ctx.note(c.faint("· switching sessions is not available here"));
    return !!sw;
  };
  const running = (): boolean => {
    if (ctx.work.busy) ctx.note(c.zhu("cannot switch sessions while running; press Esc first"));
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
        [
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
        ],
        "↑↓ choose · Enter continue · Esc back",
      );
      if (picked) await sessionCommand(ctx, picked.row.label, true);
      return;
    }
    case "name": {
      if (ctx.deps.readOnlyReason) {
        ctx.note(c.zhu(ctx.deps.readOnlyReason));
        return;
      }
      const apply = (value: string) => {
        if (!ctx.active()) throw new Error("This session is no longer active.");
        setSessionName(ctx.log, value);
        return c.soft(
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
            ctx.note(c.zhu("Input is preparing; wait or press Esc first."));
            return;
          }
          if (ctx.deps.readOnlyReason || ctx.model.info.providerName === "none") {
            ctx.note(c.zhu(ctx.deps.readOnlyReason ?? "Add a provider key before continuing."));
            return;
          }
          if (ctx.agent.stopping || ctx.agent.activityReceipt?.phase === "finalizing")
            throw new Error("Wait for the current turn to finish before continuing pending input.");
          ctx.dialog.close();
          if (ctx.agent.running)
            void ctx.agent
              .continuePending()
              .catch((error: unknown) => ctx.note(c.zhu(`✗ ${errorMessage(error)}`)));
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
        ctx.note(c.zhu(`Usage: /session ${sub} POSITION`));
        return;
      }
      await selectRoute(ctx, Number(restArg), sub === "stop-and-switch");
      return;
    }
    case "extract": {
      if (restArg && !/^\d+$/.test(restArg)) {
        ctx.note(c.zhu("Usage: /session extract [POSITION]"));
        return;
      }
      await saveSessionCopy(ctx, { kind: "route", ...(restArg && { position: Number(restArg) }) });
      return;
    }
    case "duplicate":
      if (restArg) ctx.note(c.zhu("Usage: /session duplicate"));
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
      await writeSessionHtml(events, file, views);
      if (ctx.active())
        ctx.note(
          c.soft(`Exported HTML: ${plainDisplayText(file)} · full recorded tree · no upload`),
        );
      return;
    }
    case "share": {
      if (restArg) {
        ctx.note(c.zhu("Usage: /session share"));
        return;
      }
      // 上传是对外发布:每次都先问,并说清会带出什么。
      const agreed = await confirm(
        ctx,
        "Upload this session to a secret GitHub gist through gh? It holds the full recorded tree: prompts, replies, tool arguments, command output and file contents. Anyone with the link can read it.",
        "upload",
      );
      if (!agreed || !ctx.active()) return;
      const events = ctx.log.events;
      const views = ctx.deps.toolRenderers
        ? renderToolViews(events, ctx.deps.toolRenderers, extensionView(ctx), ctx.cwd)
        : undefined;
      ctx.showLoader("Creating gist");
      try {
        const url = await shareSessionGist(events, views);
        if (ctx.active())
          ctx.note(c.soft(`Shared: ${url} · download the HTML file from the gist to view it`));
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
        await resume(resolveSessionFile(restArg, ctx.deps.sessionsDir ?? SESSIONS_DIR, ctx.cwd));
        return;
      }
      const dir = ctx.deps.sessionsDir ?? SESSIONS_DIR;
      const currentFile = ctx.log.path ?? ctx.deps.info.sessionFile;
      const sessions = () =>
        listSessions(dir, { includeMessages: true }).filter(
          (s) => !currentFile || resolve(s.file) !== resolve(currentFile),
        );
      const list = sessions();
      if (list.length === 0) {
        ctx.note(c.faint(`No other sessions in ${dir}/.`));
        return;
      }
      selectSource = true;
      const selector = new SessionSelector(
        list,
        ctx.cwd,
        (file) => void resume(file).catch((error) => ctx.note(c.zhu(`✗ ${errorMessage(error)}`))),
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
      );
      ctx.dialog.open(selector);
      return;
    }
    case "list":
      ctx.note(sessionsList(ctx));
      return;
    default:
      ctx.note(
        c.zhu(`unknown session action ${sub}`) +
          c.faint(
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
  if (!m) return c.faint("memory is off. Start with --memory or set prompt.memory: true");
  if (m.all.length === 0) return c.faint(`no memories. files: ${m.files.join(", ")}`);
  const lines = [
    `${c.soft("Memory")} ${c.ink(`${m.all.length} entries`)}  ${c.faint("injected at the start of the next session")}`,
  ];
  m.all.forEach((x, k) => {
    lines.push(`  ${c.ink(String(k + 1).padStart(2))} ${c.ink(x.text)}  ${c.faint(x.file)}`);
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
      note(c.soft(`· cleared ${n} memories`));
      return;
    }
    case "forget": {
      let idx = Number(rest[0]);
      if (!rest[0]) {
        if (m.all.length === 0) {
          note(c.faint("no memories"));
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
        note(c.zhu(`no entry ${rest[0] ?? "?"} (${m.all.length} total)`));
        return;
      }
      note(c.soft(`· removed: ${forgetMemory(target.file, target.i)}`));
      return;
    }
    default:
      note(c.zhu(`unknown memory action ${sub}`) + c.faint("  show · forget [N] · clear"));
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
async function copyCommand(ctx: TuiContext, arg: string): Promise<void> {
  const last = [...ctx.log.events].reverse().find((e) => e.type === "assistant/message" && e.text);
  if (last?.type !== "assistant/message") {
    ctx.note(c.zhu("nothing to copy yet"));
    return;
  }
  const blocks = codeBlocks(last.text);
  let n: number | undefined;
  if (arg.trim()) {
    n = Number(arg.trim());
    if (!Number.isInteger(n) || n < 1 || n > blocks.length) {
      ctx.note(
        c.zhu(
          `the last reply has ${blocks.length} code block${blocks.length === 1 ? "" : "s"}; /copy N with N in that range`,
        ),
      );
      return;
    }
  } else if (blocks.length > 0) {
    const picked = await choose(ctx, title("Copy", "to the clipboard"), [
      { label: "reply", note: `the whole reply · ${last.text.length} chars` },
      ...blocks.map((b, i) => ({
        label: `block ${i + 1}`,
        note: `${firstLine(b, 50)} · ${b.length} chars`,
      })),
    ]);
    if (!picked) return;
    if (picked.row.label !== "reply") n = Number(picked.row.label.slice(6));
  }
  const text = n === undefined ? last.text : (blocks[n - 1] as string);
  ctx.deps.terminal.write(copySequence(text));
  ctx.note(
    c.faint(
      `· copied ${n === undefined ? "the last reply" : `code block ${n}`} (${text.length} chars) to the clipboard`,
    ),
  );
}

// ---------- 面板 ----------

/** /help keys:每个应用动作、它当前的键和改法。 */
function keyActionsText(): string {
  const rows = appBindingRows();
  const width = Math.max(...rows.map(({ keys }) => keys.length));
  return [
    c.soft("Key actions"),
    ...rows.map(
      ({ id, keys, description }) =>
        `  ${c.ink(keys.padEnd(width))}  ${c.soft(id)} ${c.faint(`· ${description}`)}`,
    ),
    c.faint(
      'Rebind under "keybindings" in the config: { "app.inspector": "ctrl+y" }. A list binds several keys; an empty list disables the action. tui.* editor actions use the same map. Applied by /reload or at the next start.',
    ),
  ].join("\n");
}

/** Ctrl+K:命令面板。条目来自命令表、配置里的模型、技能、模板、每个供应商的登录。 */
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
        ctx.note(c.soft("Reading clipboard… Draft unchanged; choose the command again afterward."));
        return;
      }
      const draft = ctx.editor.getExpandedText();
      try {
        if (draft && !(await confirm(ctx, "Replace the current draft?", `Fill ${text.trim()}`)))
          return;
        if (ctx.inputReading || ctx.editor.getExpandedText() !== draft) {
          ctx.note(c.soft("Draft changed while choosing. Kept it; choose the command again."));
          return;
        }
        ctx.editor.setText(text);
        ctx.tui.requestRender();
      } catch (error) {
        ctx.note(c.zhu(`✗ ${errorMessage(error)}`));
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
            ctx.note(c.zhu(errorMessage(error))),
          ),
      });
    for (const def of PRESET_SETTINGS) {
      items.push({
        kind: "setting",
        label: `settings ${def.key}`,
        note: `${SETTING_GROUPS.find((group) => group.id === def.group)?.title} · ${setupGuide(def).title} · ${def.note}`,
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
    ctx.note(c.zhu(`✗ ${errorMessage(error)}`));
  }
}

// ---------- 设置(/settings) ----------

/** 落一个开关:当场生效(能的话),写回配置,回一句说明。 */
async function setSetting(ctx: TuiContext, def: SettingDef, value: unknown): Promise<string> {
  const result = await changeSetting(ctx, def, value, "both");
  return result.ok ? result.message : c.zhu(result.message);
}

/** /settings:无参数开全屏设置表;/settings key 定位到那一行;/settings key value 直接落。 */
async function extensionFlagSetting(
  ctx: TuiContext,
  flag: import("./extensions.js").LoadedExtensionFlag,
): Promise<void> {
  const def = settingDef("extensionOptions");
  if (!def || !ctx.deps.settings) {
    ctx.note(c.zhu("Settings interface is unavailable."));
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
  ctx.note(result.ok ? c.soft(result.message) : c.zhu(result.message));
}

async function mcpSettingsCommand(
  ctx: TuiContext,
  arg: string,
  requestedField?: string,
): Promise<void> {
  const access = ctx.deps.mcpPolicy;
  const entries = access?.entries() ?? [];
  if (!access || !entries.length) {
    ctx.note(c.faint("No prepared MCP servers. Configure a server, then reload resources."));
    return;
  }
  const match = /^(\S+)?\s*(\S+)?\s*([\s\S]*)$/.exec(arg.trim());
  let server = match?.[1] ? decodeURIComponent(match[1]) : undefined;
  let field = requestedField ?? match?.[2];
  const supplied = match?.[3]?.trim();
  if (!server) {
    const rows: PickRow[] = entries.map((entry) => ({
      label: plainDisplayText(entry.name),
      note: `${MCP_EXPOSURE_LABELS[entry.exposure]} · ${plainDisplayText(entry.source)}${entry.editable ? "" : " · extension-owned, read only"}`,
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
      c.faint("This server is owned by an extension. Update its registration in that extension."),
    );
    return;
  }
  if (entry.overriddenFields?.includes(def.field)) {
    ctx.note(
      c.faint(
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
    c.soft(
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
      ctx.note(c.zhu(parsed));
      return;
    }
    ctx.note(c.soft(`· ${await setSetting(ctx, parsed.def, parsed.value)}`));
    return;
  }
  const view = new SetupView({
    ctx,
    set: (def, value, scope) => changeSetting(ctx, def, value, scope),
    open: (text) => {
      void command(ctx, text);
    },
    onClose: () => ctx.dialog.close(),
    onChange: () => ctx.tui.requestRender(),
  });
  if (key && !view.focus(key)) {
    ctx.note(c.zhu(`unknown setting ${key}`) + c.faint("  /settings lists them"));
    return;
  }
  ctx.dialog.open(view);
}

// ---------- 分发 ----------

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
    .catch((err: unknown) => ctx.note(c.zhu(`✗ ${errorMessage(err)}`)));
  try {
    await Promise.race([flow, opened]);
  } finally {
    ctx.dialog.onOpen = undefined;
  }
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
    ctx.note(c.zhu(ctx.deps.readOnlyReason));
    return;
  }
  // 自定义命令保留原始调用,供消息接纳后清理草稿;内置命令仍立即接管输入。
  const entry = commandCatalogue(ctx).find((entry) => entry.name === cmd);
  if (entry?.kind === "extension") {
    if (!ctx.active()) return;
    if (ctx.work.busy) {
      ctx.note(c.soft("Work is running. Wait or press Esc first; your draft is kept."));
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
    } finally {
      host.dispose();
    }
    return;
  }
  if (entry?.kind === "template" || entry?.kind === "skill") {
    const path = entry.kind === "template" ? entry.template.path : entry.skill.path;
    ctx.note(c.faint(`· ${entry.kind} /${cmd}  ${path}`));
    await submitMessage(ctx, text, text, opts, () => expandEntry(entry, arg));
    return;
  }
  if (cmd !== "shell" && ctx.editor.getExpandedText().trim() === text.trim())
    ctx.editor.setText("");
  switch (cmd) {
    case "mcp": {
      const [action, server, ...more] = arg.split(/\s+/).filter(Boolean);
      if (!action) ctx.note(mcpList(ctx));
      else if (more.length || !server || (action !== "login" && action !== "logout"))
        ctx.note(c.zhu("Usage: /mcp · /mcp login SERVER · /mcp logout SERVER"));
      else if (action === "logout")
        ctx.note(c.soft(mcpLogout(server, loadConfig().config, ctx.cwd)));
      else {
        // 授权页地址留在正文里:浏览器打不开或在另一台机器上时可以手动复制。
        const message = await mcpLogin(server, loadConfig().config, ctx.cwd, {
          open: (url) => {
            ctx.note(c.soft(`Open this page to sign in to ${plainDisplayText(server)}:\n${url}`));
            openUrl(url);
          },
        });
        if (ctx.active()) ctx.note(c.soft(message));
      }
      break;
    }
    case "llama":
      await llamaCommand(ctx, arg);
      break;
    case "reload":
      if (arg) ctx.note(c.zhu("Usage: /reload"));
      else if (!ctx.deps.switchSession)
        ctx.note(c.faint("Resource reload is not available in this host."));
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
      ctx.note(
        arg === "keys"
          ? keyActionsText()
          : arg === "update"
            ? `Clarook ${installedVersion() ?? "(version unavailable)"}\nExit Clarook, then update:\n${UPDATE_COMMAND}\nCheck at startup: /settings checkUpdates (saved defaults, next start).\nUpdates are never installed automatically. Your config and sessions stay outside the installation. For source checkouts, update the checkout instead.`
            : helpText(ctx),
      );
      break;
    case "quit":
      ctx.exit();
      break;
    case "stop":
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
    case "memory":
      await memoryCommand(ctx, arg);
      break;
    case "compact":
      if (ctx.work.busy) {
        ctx.note(c.zhu("cannot compact while running; press Esc first"));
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
            ctx.note(c.soft(`Session operation vetoed by ${checked.source}.`));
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
        c.zhu(`unknown command /${cmd}`) +
          c.faint(`  /help lists the commands · ${keyLabel("app.palette")} searches everything`),
      );
  }
}
