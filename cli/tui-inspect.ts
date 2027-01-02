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
import { errorMessage } from "../src/providers/errors.js";
import { type SettingDef, settingDef } from "../src/settings.js";
import { ownEventsStart } from "../src/subagent.js";
import { systemAt, systemParts, systemText } from "../src/system-prompt.js";
import { sessionsDir } from "./bootstrap.js";
import { hitRate, missCause, missCauseText, sharpCacheDrop } from "./cache-cold.js";
import { summaryLine } from "./cards.js";
import { commandCatalogue } from "./command-catalogue.js";
import { isGoalCheck } from "./goal.js";
import type { InspectorPage } from "./inspector.js";
import { cutAtWord, field, fmtTok, heading, plural, shareLines } from "./inspector-format.js";
import {
  collectRequests,
  type RequestRecord,
  requestPrefix,
  requestUsage,
} from "./inspector-requests.js";
import { keyLabel } from "./keybindings.js";
import { describeStatus } from "./mcp/bridge.js";
import { skillSizeHint, skillSources } from "./prompt.js";
import { resultCosts, shellCapSaving } from "./result-costs.js";
import { scanUsage, type UsageReport, usageDirectories, usageText } from "./session-usage.js";
import { listSessions, sessionRows } from "./sessions.js";
import { childName } from "./task-view.js";
import { c } from "./theme.js";
import { DEFAULT_BYTES } from "./tools/truncate.js";
import { hangLine } from "./tui-block.js";
import type { TuiContext } from "./tui-context.js";
import { editsList } from "./tui-edit.js";
import { failed, formatArgs, pct, plainDisplayText, said } from "./tui-format.js";
import type { PickRow } from "./tui-list-picker.js";
import { choose, title } from "./tui-menu.js";
import { effectiveSetting } from "./tui-settings.js";
import { slotsList } from "./tui-slots.js";
import { cacheTtlMs, mainUsage, spendPrice, treeSpend } from "./tui-status.js";
import { visibleWidth } from "./ui/index.js";
import { unusedDefinitions } from "./unused-definitions.js";

// ---------- 查看(/inspect) ----------

/** 页内的一段说明:最淡色,缩到正文列。 */
const aside = (text: string): string => `  ${c.subtle(text)}`;

function toolsList(ctx: TuiContext, width: number): string {
  const off = ctx.slots.disabledTools;
  const declared = new Set(ctx.agent.declaredTools.map((tool) => tool.name));
  const total = toolDefinitionTokens(ctx.agent.declaredTools);
  const names = Math.max(4, ...ctx.tools.map((tool) => tool.name.length));
  const rows = ctx.tools.flatMap((t) => {
    const params = Object.keys(
      (t.parameters as { properties?: Record<string, unknown> }).properties ?? {},
    );
    const state = off.has(t.name)
      ? c.subtle("off     ")
      : t.exposure === "hidden"
        ? c.subtle("hidden  ")
        : declared.has(t.name)
          ? c.muted("declared")
          : c.subtle("discover");
    const line = `  ${c.text(t.name.padEnd(names))}  ${c.muted(`${String(toolDefinitionTokens([t])).padStart(5)} tok`)}  ${state}  ${c.subtle((t.concurrency === "parallel" ? "parallel" : "sequential").padEnd(10))}`;
    const what = t.description.split("\n")[0] ?? "";
    // 说明放得下就写在行尾,窄屏另起一行。
    const room = width - names - 37;
    return [
      ...(room >= 30
        ? [`${line}  ${c.text(cutAtWord(what, Math.min(60, room)))}`]
        : [line, `    ${c.text(cutAtWord(what, width - 4))}`]),
      `    ${c.subtle(`params: ${params.join(", ") || "(none)"}`)}`,
    ];
  });
  return [
    `${heading("Tools")} ${c.text(`${declared.size} declared / ${ctx.tools.length} registered`)} ${c.subtle(`· ≈${total} tok of current definitions`)}`,
    ...rows,
    "",
    aside(
      `Definition level ${ctx.slots.state.toolPrompts} (/set) · /tools switches · full JSON in ${keyLabel("app.inspector")} → tool definitions`,
    ),
  ].join("\n");
}

function skillsList(ctx: TuiContext, width: number): string {
  const { skills } = ctx;
  const commands = commandCatalogue(ctx);
  const mode = effectiveSetting(ctx, settingDef("prompt.skills.mode") as SettingDef);
  const include = effectiveSetting(ctx, settingDef("prompt.skills.include") as SettingDef);
  const sources = [
    heading("Discovery order"),
    ...skillSources(ctx.cwd, {
      sources: effectiveSetting(ctx, settingDef("prompt.skills.sources") as SettingDef) as Record<
        string,
        "on" | "off"
      >,
    }).flatMap((source, i) =>
      hangLine(
        c.muted(`  ${i + 1}. ${source.enabled ? "[x]" : "[ ]"} ${source.name}: ${source.path}`),
        width,
        5,
      ),
    ),
    aside("The first name wins; each branch stops at its first SKILL.md."),
  ];
  if (skills.length === 0) {
    return [
      c.subtle(
        "No skills found. Use /settings prompt.skills.sources to enable or add directories.",
      ),
      "",
      ...sources,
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
    return [
      field(`/${s.name}`, s.description || "(no description)", width),
      field("", skillSizeHint(s), width, c.muted),
      field("", `${s.path} · ${flags}`, width, c.subtle),
    ].join("\n");
  });
  return [
    `${heading("Skills")} ${c.text(`${skills.length}`)}  ${c.subtle(`mode: ${mode}`)}`,
    ...rows,
    aside(
      `/<name> args runs one now; /settings changes the automatic range. Sizes are prepared text, ~tok is a rough estimate; they exclude invocation text, arguments and referenced files. Current input is shown in ${keyLabel("app.context")}.`,
    ),
    "",
    ...sources,
  ].join("\n");
}

export function sessionsList(ctx: TuiContext, width = 100): string {
  const dir = ctx.deps.sessionsDir ?? sessionsDir();
  const list = listSessions(dir).slice(0, 15);
  if (list.length === 0) return c.subtle(`No sessions in ${dir}/.`);
  return [
    `${heading("Sessions")} ${c.text(`${list.length} most recent in ${dir}/`)}`,
    // 宽屏一行一个会话;窄屏照 100 列写再折行,不丢请求数与大小。
    ...sessionRows(list, width >= 90 ? width - 2 : 100).map((l) => `  ${c.text(l)}`),
    aside(
      "/session opens history and saved sessions; prune: clarook sessions prune --older-than 30d --yes",
    ),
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
    return said(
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
    "",
    heading(head),
    ...rows.map((r) => `  ${c.text(r)}`),
  ];
  return [
    `${heading("Protocol")} ${c.text(f.protocol)}  ${c.subtle(`model ${ctx.model.info.model}`)}`,
    aside(`Byte-exact body in ${keyLabel("app.inspector")} → wire JSON`),
    ...block("Sends", f.sends),
    ...block("Reads", f.reads),
    ...block("Known but ignored", f.ignores),
  ].join("\n");
}

/** 当前系统提示词的明确段身份,与模型投影使用同一份事实。 */
function renderPrompt(ctx: TuiContext, width: number): string {
  const { log } = ctx;
  const start = log.events.find((e) => e.type === "session/start");
  if (start?.type !== "session/start") return c.subtle("No session yet.");
  const prompt = systemAt(log.events);
  const sections = systemParts(prompt);
  const preamble = log.events[1];
  return [
    `${heading("System prompt")}  ${c.text(`${plural(sections.length, "section")} · ≈${estimateTokens(systemText(prompt))} tok`)}`,
    ...sectionLines(sections, width, true),
    ...(preamble?.type === "user/message" &&
    sections.every((section) => section.id !== "instructions")
      ? [
          aside(
            "Project instructions and memory are in the first user message (--instructions-as user).",
          ),
        ]
      : []),
    aside(
      `memory: ${ctx.deps.memory ? "on (remember tool available)" : "off (--memory enables it; the memory section of AGENTS.md is not injected)"} · full text in ${keyLabel("app.inspector")} → sent`,
    ),
  ].join("\n");
}

/** 系统提示词各段的占比;关掉的段不占比例。用量页与提示词页共用。 */
function sectionLines(
  sections: ReturnType<typeof systemParts>,
  width: number,
  ids = false,
): string[] {
  const total = sections.reduce((n, s) => n + (s.enabled ? s.text.length : 0), 0);
  return shareLines(
    sections.map((s) => ({
      name: ids ? `${s.name} [${s.id}]` : s.name,
      tokens: estimateTokens(s.text),
      share: total > 0 && s.enabled ? s.text.length / total : 0,
      note: [...(s.enabled ? [] : ["off"]), ...(s.source ? [s.source] : [])].join(" · "),
    })),
    width,
  );
}

/** 累计不到这么多 token 的结果不值得列;还没发出的按大小比。 */
const LARGE_RESULT = 1000;
/** 列几条发出过的,几条还没发出的:两类分开,新结果不会被旧的挤掉。 */
const RESULT_ROWS = 5;
const WAITING_ROWS = 3;
/** 估算哪几档较小的命令输出上限,KiB;省不到 1% 的不写。 */
const SMALLER_CAPS = [16, 8];
const WORTH_SAVING = 0.01;

/** /inspect usage 的两节:对话输入里工具结果占多少,以及累计最贵的几条结果。数字来自 resultCosts。 */
function resultCostLines(
  ctx: TuiContext,
  records: readonly RequestRecord[],
  width: number,
): string[] {
  const report = resultCosts(ctx.log.events, records, spendPrice(ctx));
  const lines: string[] = [];
  const left = "Side questions, goal checks, cache warming and summary requests are left out.";
  if (report.input > 0) {
    lines.push(
      "",
      `${heading("Where the input went")}  ${c.text(`${fmtTok(report.input)} tok`)} ${c.muted(`reported · ${plural(report.requests, "request")}`)}`,
    );
    if (report.over > 0)
      lines.push(
        field(
          "tool results",
          `≈${fmtTok(report.results)} tok estimated, ${fmtTok(report.over)} more than reported; no share shown`,
          width,
        ),
        aside(`Estimated at about 4 characters per token; images are not counted. ${left}`),
      );
    else
      lines.push(
        ...shareLines(
          [
            { name: "tool results", tokens: report.results, share: report.results / report.input },
            { name: "everything else", tokens: report.rest, share: report.rest / report.input },
          ],
          width,
        ),
        aside(
          `Tool results are estimated at about 4 characters per token, images not counted; the rest is what remains of the reported input. ${left}`,
        ),
      );
  }
  const shown = [
    ...report.rows
      .filter((row) => row.requests > 0 && row.tokens >= LARGE_RESULT)
      .slice(0, RESULT_ROWS),
    ...report.rows
      .filter((row) => row.requests === 0 && row.size >= LARGE_RESULT)
      .slice(0, WAITING_ROWS),
  ];
  if (!shown.length) return lines;
  const sent = shown.filter((row) => row.requests > 0);
  const counts = Math.max(0, ...sent.map((row) => String(row.requests).length));
  const totals = Math.max(0, ...sent.map((row) => fmtTok(row.tokens).length));
  const numbers = shown.map((row) => {
    const head = `${(row.first ? `#${row.first}` : "next").padEnd(5)} ${`≈${fmtTok(row.size)}`.padStart(5)}`;
    if (row.requests === 0) return `${head} not sent yet`;
    const times = `× ${String(row.requests).padStart(counts)} ${row.requests === 1 ? "request " : "requests"}`;
    const cost =
      ctx.deps.showCostEstimate && row.cost !== undefined ? `  ${fmtCostApprox(row.cost)}` : "";
    return `${head} ${times}  ${`≈${fmtTok(row.tokens)}`.padStart(totals + 1)} tok${cost}`;
  });
  const column = Math.max(...numbers.map((text) => visibleWidth(text)));
  // 调用放得下就写在行尾,窄屏另起一行。
  const room = width - column - 5;
  lines.push("", heading("Most expensive results"));
  shown.forEach((row, i) => {
    const what = row.call ? `${row.call.name}  ${formatArgs(row.call.args)}` : row.name;
    const text = numbers[i] as string;
    if (room >= 24)
      lines.push(
        `  ${c.muted(text.padEnd(column))}  ${c.text(summaryLine(what, Math.min(60, room)))}`,
      );
    else lines.push(`  ${c.muted(text)}`, `        ${c.text(summaryLine(what, width - 10))}`);
  });
  lines.push(
    aside(
      `Size × the requests that carried it, on every route; counting stops when it is compacted, cleared, dropped or left behind.${
        ctx.deps.showCostEstimate && sent.some((row) => row.cost !== undefined)
          ? " Cost: first time at the input rate, then by each request's cached share."
          : ""
      }${report.unreported ? ` ${plural(report.unreported, "request")} without reported usage counted here, but not in the share or the cost.` : ""}`,
    ),
  );
  // 估算超出报告的总量时占比没有意义,与上一节一样不写。
  const caps =
    report.input > 0 && report.over === 0
      ? SMALLER_CAPS.filter((kib) => kib < (ctx.deps.shellOutput ?? DEFAULT_BYTES / 1024)).flatMap(
          (kib) => {
            const share = shellCapSaving(ctx.log.events, report.rows, kib) / report.input;
            return share >= WORTH_SAVING ? [`≈${Math.round(share * 100)}% at ${kib} KiB`] : [];
          },
        )
      : [];
  if (caps.length)
    lines.push(
      aside(
        `With a smaller command output limit, the same steps would have used less input: ${caps.join(", ")}. Set shellOutput for new sessions, or resume with --shell-output.`,
      ),
    );
  return lines;
}

/** /inspect usage:上下文、会话合计、各会话、未命中、输入的构成与最贵的结果、提示词分段、没调用过的定义;说明在每节的数字之后。 */
function renderContext(ctx: TuiContext, width: number): string {
  const { log } = ctx;
  const b = contextBreakdown(log.events, ctx.model.contextWindow, ctx.agent.declaredTools);
  const lines = [
    b.size.basis === "unknown"
      ? `${heading("Context")}  ${c.notice("Native context size unknown")}`
      : b.nativeItems !== undefined
        ? `${heading("Context")}  ${c.text(`~${b.size.tokens} tok`)} ${c.muted(`of ${b.window} · usage-calibrated`)}`
        : `${heading("Context")}  ${c.text(`estimated ${b.estimatedTokens} tok`)} ${c.muted(`of ${b.window} · ${pct(b.usedShare)}`)}`,
    ...shareLines(
      b.parts.map((p) => ({
        name: plainDisplayText(p.label),
        tokens: p.tokens,
        share: p.share,
        note: plural(p.count, "item"),
      })),
      width,
    ),
    ...(b.measuredTokens !== undefined
      ? [field("last request", `${b.measuredTokens} tok in, measured`, width)]
      : []),
    ...(b.nativeItems !== undefined
      ? [
          aside(
            `Native window: ${plural(b.nativeItems, "item")}; the known text above excludes the opaque window.`,
          ),
        ]
      : []),
    aside(
      "Estimated from message text and tool definitions at about 4 characters per token; the provider reports the real total after each request. Images, opaque blocks and provider framing are not counted.",
    ),
  ];
  const records = collectRequests(log.events);
  if (ctx.req.count > 0) {
    const totals = mainUsage(ctx);
    const individual =
      totals.requests === ctx.req.count ? "" : ` · ${totals.requests} with individual usage`;
    lines.push(
      "",
      heading("Main session"),
      field("requests", `${ctx.req.count}${individual}`, width),
      field("input", `${totals.inputTokens} tok`, width),
      field("cache", `${totals.cacheReadTokens} read · ${totals.cacheWriteTokens} written`, width),
      field("output", `${totals.outputTokens} tok`, width),
    );
    if (ctx.deps.showCostEstimate)
      lines.push(
        field(
          "cost",
          totals.cost !== undefined
            ? `estimate ${fmtCost(totals.cost)}`
            : totals.knownCost !== undefined
              ? `known cost subtotal ${fmtCost(totals.knownCost)} (${totals.costStatus})`
              : `estimate unavailable (${totals.costStatus})`,
          width,
        ),
        aside(
          totals.cost !== undefined
            ? "Reported tokens × configured or catalog rates, not a bill."
            : totals.knownCost !== undefined
              ? "Missing amounts are not estimated."
              : `See ${keyLabel("app.inspector")} for per-request usage.`,
        ),
      );
    if (ctx.agent.cacheWarming !== "off")
      lines.push(
        field(
          "cache warming",
          `${ctx.agent.cacheWarming} · ${formatCacheWarmingStatus(ctx.agent.cacheWarmingStatus)}`,
          width,
        ),
      );
    lines.push(...bySessionLines(ctx), ...cacheMissLines(ctx, records));
  }
  lines.push(...resultCostLines(ctx, records, width));
  const sections = systemParts(systemAt(log.events));
  if (sections.length > 0)
    lines.push("", heading("System prompt sections"), ...sectionLines(sections, width));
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
    "",
    heading("By session"),
    c.subtle(line("", ["req", "input", "cached", "output"], "cost")),
    ...rows.map((row) =>
      c.muted(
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
    aside(
      "Every row counts toward maxCost; the total is the number it compares. Child sessions are the ones run or resumed since this process opened the session, counting their own requests only: history copied in at dispatch is not counted again. All saved sessions, by day, model and project: /inspect usage-all",
    ),
  ];
}

/** 一页最多列出的大未命中;更早的合成一行。 */
const MISS_ROWS = 8;

/** /inspect usage 的一节:命中率掉到上一次正常请求一半以下的请求与原因;门槛与原因函数和状态栏、Cache miss 行同一份。 */
function cacheMissLines(ctx: TuiContext, records: readonly RequestRecord[]): string[] {
  const events = ctx.log.events;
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
    "",
    heading("Large cache misses"),
    ...(more > 0 ? [c.subtle(`  +${more} earlier`)] : []),
    ...rows.slice(-MISS_ROWS).map((row) => c.muted(row)),
    aside(
      `Hit rate below half of the previous request's. ${keyLabel("app.inspector")} shows each request.`,
    ),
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
  const head = heading("Declared, never called");
  if (report.rows.length === 0)
    return [
      "",
      `${head} ${c.subtle(`· every one of the ${report.declared} declared definitions was called or loaded at least once`)}`,
    ];
  const largest = report.rows[0]?.tokens ?? 1;
  const tok = (n: number) => fmtTok(Math.round(n));
  const names = Math.max(...report.rows.slice(0, UNUSED_ROWS).map((row) => row.name.length));
  const rows = report.rows.slice(0, UNUSED_ROWS).flatMap((row) => {
    const bar = "█".repeat(Math.max(1, Math.round((row.tokens / largest) * 12))).padEnd(12);
    const split = [
      `${tok(row.cached)} cached`,
      `${tok(row.fresh)} fresh`,
      ...(row.unreported > 0 ? [`${tok(row.unreported)} unreported`] : []),
    ].join(", ");
    return [
      `  ${c.text(row.name.padEnd(names))}  ${c.subtle(bar)}  ${c.muted(`≈${tok(row.tokens)} tok over ${plural(row.requests, "request")} (${split})`)}`,
      `    ${c.subtle(`${row.kind}${row.cost !== undefined ? ` · ${fmtCostApprox(row.cost)}` : ""} · remove: /settings ${row.setting}`)}`,
    ];
  });
  const more = report.rows.length - UNUSED_ROWS;
  return [
    "",
    `${head} ${c.muted(`· ${report.rows.length} of ${report.declared} declared definitions · ${report.requests} requests`)}`,
    ...rows,
    ...(more > 0 ? [c.subtle(`  +${more} more`)] : []),
    aside(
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
    ctx.note(failed(`No request #${n} (${ctx.req.count} so far)`));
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
    ctx.note(said("There are no requests yet."));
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
    title("Raw stream", "choose a request; session recording is always enabled"),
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
  | { text: (ctx: TuiContext, width: number) => string }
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
      `definitions and token cost · ${ctx.agent.declaredTools.length} of ${ctx.tools.length} sent`,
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
      ? [{ name: s.name, text: (width) => s.text(ctx(), width) }]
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
        failed(`unknown section ${section}`) +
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
