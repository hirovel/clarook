import { estimateTokens, messageTokens } from "../src/context.js";
import type { AgentEvent } from "../src/events.js";
import { composeContext, type Message, type Provenance } from "../src/messages.js";
import type { NativeWindow } from "../src/provider.js";
import { settingDef } from "../src/settings.js";
import { setupValue } from "../src/setup.js";
import { contentText } from "../src/tool-result.js";
import {
  clock,
  field,
  fmtMs,
  fmtTok,
  indent,
  messageImageSlots,
  plural,
  roleLabel,
} from "./inspector-format.js";
import { c, G, selectedText } from "./theme.js";
import { visibleSourceText } from "./tui-format.js";

type CompactionEvent = Extract<AgentEvent, { type: "compaction" }>;

export const COMPACTION_SECTIONS = ["compare", "original", "replacement", "cleared"] as const;
export type CompactionSection = 1 | 2 | 3 | 4;

// ---------- 压缩对照:哪一大段变成了什么 ----------

type CompactionSource = Provenance & { message: Message };

type CompactionChanges = {
  covered: CompactionSource[];
  coveredTokens: number;
  cleared: CompactionSource[];
  clearedTokens: number;
  priorNative?: NativeWindow;
};

export type CompactionRecord = {
  n: number;
  /** compaction 事件的下标。 */
  index: number;
  event: CompactionEvent;
  summaryTokens: number;
};

// 内置策略写进事件的标识 → compaction 设置的取值。名字与 /settings、/pipeline 同源(setupValue);
// 自定义模块的标识认不出,原样显示。
const STAGE = String.raw`(?:clearToolResults|llmSummarize)\([^)]*\)`;
const STRATEGY_SETTING: [RegExp, string][] = [
  [/^llmSummarize\(/, "llm"],
  [/^clearToolResults\(/, "clear"],
  [new RegExp(`^pipeline\\(${STAGE}(?: → ${STAGE})*\\)$`), "pipeline"],
  [/^checkpointSummary$/, "summary"],
  [/^nativeCompact$/, "native"],
];

/** 压缩策略给人读的名字;内部标识只在详情的 identifier 行出现。 */
export function strategyLabel(strategy: string | undefined): string {
  if (!strategy) return "unnamed strategy";
  const value = STRATEGY_SETTING.find(([pattern]) => pattern.test(strategy))?.[1];
  const def = settingDef("compaction");
  return value && def ? setupValue(def, value) : strategy;
}

/** 压缩发生前的有效内容;后置编辑不能改写历史对照,原事件另在 Events 阅读。 */
export function compactionChanges(events: readonly AgentEvent[], index: number): CompactionChanges {
  const event = events[index];
  const covered: CompactionSource[] = [];
  const cleared: CompactionSource[] = [];
  if (event?.type === "compaction") {
    const before = composeContext(events, index);
    // 核心可保留覆盖范围内的执行事实;阅读层只列实际被替换的来源,不复制豁免规则。
    const retained =
      event.summary === undefined && !event.native
        ? undefined
        : new Set(composeContext(events, index + 1).provenance.map((source) => source.event));
    const clear = new Set(event.cleared);
    for (const [i, message] of before.messages.entries()) {
      const source = before.provenance[i];
      if (!source) continue;
      const row = { ...source, message };
      if (retained && !retained.has(source.event)) covered.push(row);
      if (message.role === "tool" && clear.has(source.event)) cleared.push(row);
    }
  }
  const tokens = (sources: CompactionSource[]) =>
    sources.reduce((n, source) => n + messageTokens(source.message), 0);
  const priorNative =
    event?.type === "compaction" && event.native ? composeContext(events, index).native : undefined;
  return {
    covered,
    coveredTokens: tokens(covered),
    cleared,
    clearedTokens: tokens(cleared),
    ...(priorNative && { priorNative }),
  };
}

/** 把每次压缩与当时被替换的有效输入配对。 */
export function collectCompactions(events: readonly AgentEvent[]): CompactionRecord[] {
  const out: CompactionRecord[] = [];
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e?.type !== "compaction") continue;
    out.push({
      n: out.length + 1,
      index: i,
      event: e,
      summaryTokens: e.summary ? estimateTokens(e.summary) : 0,
    });
  }
  return out;
}

export function compactionRow(
  events: readonly AgentEvent[],
  record: CompactionRecord,
  selected: boolean,
): string {
  const rec = { ...record, ...compactionChanges(events, record.index) };
  const e = rec.event;
  const parts: string[] = [];
  if (e.native) {
    parts.push(
      `known text ${fmtTok(rec.coveredTokens)} tok → native window ${plural(e.native.output.length, "item")} · size unknown`,
    );
  } else if (rec.covered.length > 0) {
    const ratio =
      rec.coveredTokens > 0 ? Math.round((rec.summaryTokens / rec.coveredTokens) * 100) : 0;
    parts.push(
      `${plural(rec.covered.length, "message")} · ${fmtTok(rec.coveredTokens)} → ${fmtTok(rec.summaryTokens)} tok · ${ratio}%`,
    );
  }
  if (rec.cleared.length > 0) {
    parts.push(
      `cleared ${plural(rec.cleared.length, "tool result")} (${fmtTok(rec.clearedTokens)} tok)`,
    );
  }
  // 数字在前、策略名在后:窄屏截掉的是名字,它在详情页也有。
  const body = [
    `${`#${rec.n}`.padEnd(4)} ${visibleSourceText(clock(e.at))}`,
    ...parts,
    visibleSourceText(strategyLabel(e.strategy)),
  ].join("  ");
  return `${selected ? selectedText(G.cursor) : " "} ${selected ? selectedText(body) : c.muted(body)}`;
}

/** 两处压缩阅读共用有效消息的显示;控制字符可见,不交给终端执行。 */
export function compactionSourceLines(sources: readonly CompactionSource[]): string[] {
  const lines: string[] = [];
  for (const { event, message, stages } of sources) {
    lines.push(
      `${c.text(`#${event}`)} ${c.text(visibleSourceText(roleLabel(message)))}  ${c.muted(`${messageTokens(message)} tok`)}${stages.length ? c.subtle(` · ${stages.join(" → ")}`) : ""}`,
    );
    if (message.role === "assistant" && message.reasoning)
      lines.push(...indent(visibleSourceText(message.reasoning)).map((l) => c.subtle(c.italic(l))));
    lines.push(
      ...indent(visibleSourceText(contentText(message.content, { images: true }))).map((l) =>
        c.text(l),
      ),
      ...messageImageSlots(message),
    );
    if (message.role === "assistant")
      for (const call of message.toolCalls)
        lines.push(
          c.muted(
            `    » ${visibleSourceText(call.name)} ${visibleSourceText(JSON.stringify(call.args))}`,
          ),
        );
    lines.push("");
  }
  return lines;
}

export function compactionLines(
  events: readonly AgentEvent[],
  record: CompactionRecord,
  section: CompactionSection,
  width?: number,
): string[] {
  const rec = { ...record, ...compactionChanges(events, record.index) };
  const e = rec.event;
  switch (section) {
    case 1: {
      const row = (k: string, v: string) => field(k, visibleSourceText(v), width);
      const lines = [
        row("time", e.at),
        row("strategy", strategyLabel(e.strategy)),
        row("identifier", e.strategy ?? "none recorded"),
      ];
      if (e.native) {
        lines.push(
          row(
            "replacement",
            `native window · ${plural(e.native.output.length, "item")} · size unknown`,
          ),
          row("source", `${e.native.protocol} · ${e.native.provider} · ${e.native.model}`),
          row("endpoint", e.native.endpoint),
          row("known text", `${rec.coveredTokens} tok; excludes prior native window`),
        );
      } else if (rec.covered.length > 0) {
        const ratio = rec.coveredTokens > 0 ? rec.summaryTokens / rec.coveredTokens : 0;
        lines.push(
          row(
            "covers",
            `input positions #${e.coversFrom ?? 1} to #${(e.coversUpTo ?? 0) - 1}, ${plural(rec.covered.length, "message")}`,
          ),
          row("replaced", `${rec.coveredTokens} tok · estimated text of the replaced messages`),
          row(
            "stored",
            `${rec.summaryTokens} tok · estimated summary text kept in the log, including any appended file lists`,
          ),
          row("ratio", `${Math.round(ratio * 100)}% (stored / replaced)`),
        );
      }
      if (rec.cleared.length > 0) {
        lines.push(
          row(
            "cleared",
            `${plural(rec.cleared.length, "tool result")}, ${rec.clearedTokens} tok, replaced by placeholders in the projection`,
          ),
        );
      }
      if (e.tokensBefore !== undefined)
        lines.push(
          row("before", `${fmtTok(e.tokensBefore)} tok · whole context when it triggered`),
        );
      if (e.usage)
        lines.push(
          row(
            "summary request",
            `${e.usage.inputTokens} in → ${e.usage.outputTokens} out tok · ${fmtMs(e.latencyMs)} · measured model call that wrote the summary`,
          ),
        );
      lines.push("");
      if (!e.native && rec.covered.length > 0) {
        const max = Math.max(rec.coveredTokens, rec.summaryTokens, 1);
        const bar = (n: number) => "█".repeat(Math.max(1, Math.round((n / max) * 30))).padEnd(30);
        lines.push(
          `  ${c.muted("replaced")} ${c.subtle(bar(rec.coveredTokens))} ${c.subtle(`${rec.coveredTokens} tok`)}`,
        );
        lines.push(
          `  ${c.muted("stored  ")} ${c.subtle(bar(rec.summaryTokens))} ${c.subtle(`${rec.summaryTokens} tok`)}`,
        );
        lines.push("");
      }
      lines.push(
        c.subtle(
          "Section 2 is context before this compaction, 3 replacement, 4 results before clearing. Pipeline stages can change the summary request; inspect that request separately. Raw originals remain in Events.",
        ),
      );
      return lines;
    }
    case 2: {
      if (rec.covered.length === 0 && !rec.priorNative)
        return [
          c.subtle(
            e.summary === undefined && !e.native
              ? "This compaction has no summary (clear only)."
              : "No effective messages in this covered range.",
          ),
        ];
      const lines = [
        c.subtle(
          `Context before this compaction: ${plural(rec.covered.length, "effective message")} replaced, ${rec.coveredTokens} text tok.`,
        ),
        c.subtle(
          "Pipeline stages can change the summary request; inspect that request separately. Raw originals remain in Events.",
        ),
        "",
      ];
      if (rec.priorNative)
        lines.push(
          c.notice("Previous native window (complete input items)"),
          ...JSON.stringify(rec.priorNative, null, 2)
            .split("\n")
            .map((line) => c.text(visibleSourceText(line))),
          "",
        );
      lines.push(...compactionSourceLines(rec.covered));
      return lines;
    }
    case 3: {
      if (e.native)
        return [
          c.notice(
            "Native replacement window · size unknown; complete output is replayed unchanged.",
          ),
          "",
          ...JSON.stringify(e.native, null, 2)
            .split("\n")
            .map((line) => c.text(visibleSourceText(line))),
        ];
      if (e.summary === undefined) return [c.subtle("This compaction has no summary.")];
      return [
        c.subtle(
          `Stored summary, ${rec.summaryTokens} tok including any appended file lists; enters every later request as one user message.`,
        ),
        "",
        ...indent(visibleSourceText(e.summary), "").map((l) => c.text(l)),
      ];
    }
    case 4: {
      if (rec.cleared.length === 0) return [c.subtle("This compaction cleared no tool results.")];
      const lines = [
        c.subtle(
          `The ${plural(rec.cleared.length, "effective tool result")} before clearing, ${rec.clearedTokens} text tok. Raw originals remain in Events.`,
        ),
        "",
      ];
      lines.push(...compactionSourceLines(rec.cleared));
      return lines;
    }
  }
}
