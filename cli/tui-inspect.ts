// /inspect 的文字分区与入口:工具、技能、会话、MCP、字段、提示词、用量、原始流,以及打开检视器各视图的分区表。
// 从 tui-commands.ts 搬出;这一段不回调命令分发。

import { formatCacheWarmingStatus } from "../src/cache-warming.js";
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
import { type AgentEvent, isConversationRequest } from "../src/events.js";
import { history } from "../src/history.js";
import { errorMessage } from "../src/providers/errors.js";
import { type SettingDef, settingDef } from "../src/settings.js";
import { ownEventsStart } from "../src/subagent.js";
import { systemAt, systemParts, systemText } from "../src/system-prompt.js";
import { contentText } from "../src/tool-result.js";
import { sessionsDir } from "./bootstrap.js";
import { hitRate, missCause, missCauseText, sharpCacheDrop } from "./cache-cold.js";
import { summaryLine } from "./cards.js";
import { commandCatalogue } from "./command-catalogue.js";
import { isGoalCheck } from "./goal.js";
import type { InspectorPage } from "./inspector.js";
import { cutAtWord, fmtTok, plural } from "./inspector-format.js";
import {
  collectRequests,
  type RequestRecord,
  requestPrefix,
  requestUsage,
} from "./inspector-requests.js";
import { keyLabel } from "./keybindings.js";
import { describeStatus } from "./mcp/bridge.js";
import { skillSizeHint, skillSources } from "./prompt.js";
import { scanUsage, type UsageReport, usageDirectories, usageText } from "./session-usage.js";
import { listSessions, sessionRows } from "./sessions.js";
import { childName } from "./task-view.js";
import { c } from "./theme.js";
import type { TuiContext } from "./tui-context.js";
import { editsList } from "./tui-edit.js";
import { formatArgs, pct, plainDisplayText } from "./tui-format.js";
import type { PickRow } from "./tui-list-picker.js";
import { choose, title } from "./tui-menu.js";
import { effectiveSetting } from "./tui-settings.js";
import { slotsList } from "./tui-slots.js";
import { cacheTtlMs, mainUsage, spendPrice, treeSpend } from "./tui-status.js";
import { unusedDefinitions } from "./unused-definitions.js";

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
    `${c.muted("Tools")} ${c.text(`${declared.size} declared / ${ctx.tools.length} registered`)}  ${c.subtle(`≈${total} tok of current definitions · level ${ctx.slots.state.toolPrompts} (/set) · /tools switches · full JSON in ${keyLabel("app.inspector")} → tool definitions`)}`,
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

export function sessionsList(ctx: TuiContext): string {
  const dir = ctx.deps.sessionsDir ?? sessionsDir();
  const list = listSessions(dir).slice(0, 15);
  if (list.length === 0) return c.subtle(`No sessions in ${dir}/.`);
  return [
    `${c.muted("Sessions")} ${c.text(`${list.length} most recent in ${dir}/`)}  ${c.subtle("/session opens history and saved sessions; prune: clarook sessions prune --older-than 30d --yes")}`,
    ...sessionRows(list).map((l) => `  ${c.text(l)}`),
  ].join("\n");
}

export function mcpList(ctx: TuiContext): string {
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
    `${c.muted("protocol")} ${c.text(f.protocol)}  ${c.subtle(`model ${ctx.model.info.model} · byte-exact body in ${keyLabel("app.inspector")} → wire JSON`)}`,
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

/** 小于它的工具结果不值得列。 */
const LARGE_ADDITION = 1000;

/**
 * 当前路线上把上下文撑大的几步:工具结果按文字估算,记到带上它的第一次请求。
 * 只扫一遍日志,不逐请求投影;后来被压缩掉的照列,它说明的是上下文怎样长大的。
 */
function largestAdditions(events: readonly AgentEvent[]): string[] {
  const calls = new Map<string, string>();
  const added: { request?: number; tokens: number; what: string }[] = [];
  const route = history(events);
  let n = 0;
  let waiting: (typeof added)[number][] = [];
  for (const [index, e] of events.entries()) {
    // 编号与检视器一致:别的路线上的请求也占号。
    if (e.type === "request") n += 1;
    if (!route.has(index)) continue;
    if (e.type === "request" && isConversationRequest(e)) {
      for (const each of waiting) each.request = n;
      waiting = [];
    } else if (e.type === "assistant/message")
      for (const call of e.toolCalls)
        calls.set(call.id, `${call.name}  ${plainDisplayText(formatArgs(call.args))}`);
    else if (e.type === "tool/result") {
      const tokens = estimateTokens(contentText(e.content));
      if (tokens < LARGE_ADDITION) continue;
      const each = { tokens, what: calls.get(e.callId) ?? e.name };
      added.push(each);
      waiting.push(each);
    }
  }
  if (!added.length) return [];
  return [
    c.muted("Largest additions") +
      c.subtle("  tool results by estimated text, and the request that first carried them"),
    ...added
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 5)
      .map(
        (each) =>
          `  ${c.muted(`≈${fmtTok(each.tokens)}`.padStart(7))}  ${c.subtle((each.request ? `#${each.request}` : "next").padEnd(5))} ${c.text(summaryLine(each.what, 60))}`,
      ),
  ];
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
  lines.push(c.subtle("All saved sessions, by day, model and project: /inspect usage-all"));
  if (ctx.agent.cacheWarming !== "off")
    lines.push(
      c.subtle(
        `cache warming (${ctx.agent.cacheWarming}): ${formatCacheWarmingStatus(ctx.agent.cacheWarmingStatus)}`,
      ),
    );
  for (const p of b.parts) {
    const bar = "█".repeat(Math.round(p.share * 24)).padEnd(24);
    lines.push(
      `${c.subtle(bar)} ${pct(p.share).padStart(4)}  ${c.muted(`${p.tokens} tok · ${p.count} · ${p.label}`)}`,
    );
  }
  lines.push(...largestAdditions(log.events));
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
      `${c.subtle(bar)} ${c.text(row.name)} ${c.subtle(`${row.kind} · ≈${tok(row.tokens)} tok over ${plural(row.requests, "request")} (${split})`)}`,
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
      `Estimate: definition text at about 4 characters per token, summed over the requests that carried it. Cached part = each request's reported cache reads ÷ its input; cost = cached × cache-read rate + fresh × input rate.${report.unreportedRequests ? ` ${plural(report.unreportedRequests, "request")} without usage counted as unreported.` : ""}${report.unknownCatalog ? ` ${report.unknownCatalog} without a recorded tool list are not counted.` : ""} Cache-warming refreshes and child sessions are not included.`,
    ),
  ];
}

/**
 * 跨会话用量页:第一次画时开始在后台读会话文件,块与块之间让出事件循环,按键照常;读完换上结果。
 * 结果只在停在这一页时留着,离开就停读、丢掉,回来重新读。
 */
function usageAllPage(ctx: () => TuiContext): Omit<InspectorPage, "name"> {
  let reading: AbortController | undefined;
  let progress = "";
  let report: UsageReport | undefined;
  let failure = "";
  const start = () => {
    const work = new AbortController();
    reading = work;
    const { inspector, deps } = ctx();
    let shownAt = 0;
    const refresh = () => {
      shownAt = performance.now();
      inspector.view.refreshPage();
    };
    void (async () => {
      try {
        const result = await scanUsage(await usageDirectories(deps.sessionsDir ?? sessionsDir()), {
          priceFor: spendPrice(ctx()),
          signal: work.signal,
          onProgress: (done, total) => {
            if (performance.now() - shownAt < 100) return;
            const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
            progress = ` ${pct(total ? Math.min(1, done / total) : 1)} · ${mb(done)} of ${mb(total)} MB`;
            refresh();
          },
        });
        if (work.signal.aborted) return;
        report = result;
      } catch (error) {
        if (work.signal.aborted) return;
        failure = errorMessage(error);
      }
      refresh();
    })();
  };
  return {
    text: (width) => {
      if (!reading) start();
      if (failure) return c.danger(`Session files could not be read: ${plainDisplayText(failure)}`);
      return report ? usageText(report, width) : c.muted(`Reading session files…${progress}`);
    },
    leave: () => {
      reading?.abort();
      reading = undefined;
      report = undefined;
      progress = "";
      failure = "";
    },
  };
}

/** 打开检视器并切到某个视图。 */
export function openView(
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
        ? `${reply.stopReason} · ${summaryLine(reply.text || reply.toolCalls.map((t) => `» ${t.name}`).join(" "), 40)}`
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

/**
 * /inspect 的分区:选单行注写它是什么、现在有多少;顺序就是选单顺序。
 * 有 text 或 page 的是检视器“概览”视图的一页,页的顺序也照这张表;其余自己打开对应的视图。
 * page 用于在后台读数据的页:每个界面各建一份。
 */
export const INSPECT_SECTIONS: ({
  name: string;
  note: (ctx: TuiContext) => string;
} & (
  | { text: (ctx: TuiContext) => string }
  | { page: (ctx: () => TuiContext) => Omit<InspectorPage, "name"> }
  | { run: (ctx: TuiContext, arg: string) => void | Promise<void> }
))[] = [
  {
    name: "requests",
    note: (ctx) => `sent and received · ${ctx.req.count} · ${keyLabel("app.inspector")}`,
    run: (ctx) => openView(ctx, "requests"),
  },
  {
    name: "context",
    note: () => `what the model sees next · ${keyLabel("app.context")}`,
    run: (ctx) => openView(ctx, "context"),
  },
  {
    name: "usage",
    note: () => "tokens per part, totals, unused tools",
    text: renderContext,
  },
  {
    name: "events",
    note: (ctx) => `the whole event log as JSON · ${ctx.log.events.length}`,
    run: (ctx) => openView(ctx, "events"),
  },
  {
    name: "compactions",
    note: (ctx) => `which span became which summary · ${eventCount(ctx, "compaction")}`,
    run: (ctx) => openView(ctx, "compactions"),
  },
  {
    name: "timeline",
    note: () => "one turn on a time axis, with cost",
    run: (ctx) => openView(ctx, "timeline"),
  },
  {
    name: "edits",
    note: (ctx) =>
      `edits and drops in this session · ${eventCount(ctx, "context/edit") + eventCount(ctx, "context/drop")}`,
    text: editsList,
  },
  {
    name: "prompt",
    note: () => "system prompt sections and sources",
    text: renderPrompt,
  },
  {
    name: "tools",
    note: (ctx) =>
      `definitions and token cost · ${ctx.tools.length - ctx.slots.disabledTools.size} on`,
    text: toolsList,
  },
  {
    name: "slots",
    note: () => "the part in each slot, hook sources",
    text: slotsList,
  },
  {
    name: "skills",
    note: (ctx) => `skills found · ${ctx.skills.length}`,
    text: skillsList,
  },
  {
    name: "mcp",
    note: (ctx) => `MCP servers · ${ctx.deps.mcp?.statuses().length ?? 0}`,
    text: mcpList,
  },
  {
    name: "fields",
    note: () => "what the protocol sends and ignores",
    text: renderFields,
  },
  {
    name: "sessions",
    note: () => "recent session files",
    text: sessionsList,
  },
  {
    // 排在概览的最后一页:从第一页(usage)按 ← 就到,原有各页的数字键不变。
    name: "usage-all",
    note: () => "all sessions by day, model, project",
    page: usageAllPage,
  },
  { name: "raw", note: () => "one request's raw stream as received", run: pickRaw },
];

/** 检视器“概览”视图的各页。 */
export const inspectorPages = (ctx: () => TuiContext): InspectorPage[] =>
  INSPECT_SECTIONS.flatMap((s) =>
    "text" in s
      ? [{ name: s.name, text: () => s.text(ctx()) }]
      : "page" in s
        ? [{ name: s.name, ...s.page(ctx) }]
        : [],
  );

async function openSection(
  ctx: TuiContext,
  section: (typeof INSPECT_SECTIONS)[number],
  arg: string,
): Promise<void> {
  if ("run" in section) {
    await section.run(ctx, arg);
    return;
  }
  ctx.inspector.open();
  ctx.inspector.view.showPage(section.name);
  ctx.tui.requestRender();
}

/** /inspect:选一个分区。 */
export async function inspectCommand(ctx: TuiContext, arg: string): Promise<void> {
  const [section = "", rest = ""] = arg.split(/\s+/, 2);
  if (section) {
    const named = INSPECT_SECTIONS.find((s) => s.name === section);
    if (named) await openSection(ctx, named, rest);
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
  if (named) await openSection(ctx, named, "");
}
