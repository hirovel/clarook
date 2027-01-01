// 离线透明度工具:把一份会话日志按"请求"组织打印出来,不打网络、不改文件。
// 用法:clarook replay xxx.jsonl            → 请求时间线 + 上下文构成
//       clarook replay xxx.jsonl --messages → 再打印最终投影(模型眼里的消息序列)
//       clarook replay xxx.jsonl --request 3 → 打印第 3 次请求发出时的完整消息序列
//       clarook replay xxx.jsonl --compaction 1 [--json] → 第 1 次压缩:原文 ↔ 摘要对照(JSON 给评测脚本)
// 源码里同一入口是 pnpm replay。
// 存在的意义:让"模型到底看见了什么、内核中间做了什么"这两个问题永远有一个可执行的答案。

import { contextBreakdown } from "../src/context.js";
import { EventLog } from "../src/log.js";
import { deriveMessages, requestInput } from "../src/messages.js";
import { errorMessage } from "../src/providers/errors.js";
import { systemAt } from "../src/system-prompt.js";
import {
  COMPACTION_SECTIONS,
  collectCompactions,
  compactionChanges,
  compactionLines,
  compactionRow,
} from "./inspector-compactions.js";
import { collectRequests, decisionLines, requestTable, sentLines } from "./inspector-requests.js";
import { readRequestRecording } from "./session-records.js";
import { plainDisplayText } from "./tui-format.js";

const USAGE_LINE =
  "usage: clarook replay <session.jsonl> [--request N] [--compaction N [--json]] [--messages]";
const USAGE_REPLAY = `${USAGE_LINE}
  print the session request by request, then what the model sees; no network, nothing written
  --request N              the decisions and the full input of request N
  --compaction N [--json]  compaction N: covered text next to its summary; --json for scripts
  --messages               the current message projection`;

// 输出接到 head 这类提前关闭的读端:安静结束,不打印 EPIPE 堆栈。
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

const [file, ...flags] = process.argv.slice(2);
if (file === "--help" || file === "-h" || flags.includes("--help") || flags.includes("-h")) {
  console.log(USAGE_REPLAY);
  process.exit(0);
}
if (!file) {
  console.error(USAGE_LINE);
  process.exit(2);
}

let log: EventLog;
try {
  log = EventLog.load(file);
} catch (error) {
  // 文件不存在、读不了或坏行:一行原因,与其他准备阶段错误同为退出 2。
  console.error(plainDisplayText(errorMessage(error)));
  process.exit(2);
}
const records = collectRequests(log.events);
const compactions = collectCompactions(log.events);
// --json 给脚本:标准输出只有那一个 JSON 对象,不先打印列表。
const listing = !(flags.includes("--json") && flags.includes("--compaction"));

if (listing) {
  console.log(
    `\n${log.events.length} events · ${records.length} requests · ${deriveMessages(log.events).length} messages visible to the model`,
  );
  console.log("─".repeat(72));
  // 一行一请求,与 TUI 检视器列表同一份列与渲染。
  const table = requestTable(records);
  console.log(table.header);
  for (const r of records) console.log(table.row(r, false));
}
if (listing && compactions.length > 0 && !flags.includes("--compaction")) {
  console.log(`\n${compactions.length} compactions (--compaction N to compare):`);
  for (const r of compactions) console.log(compactionRow(log.events, r, false));
}

const requestFlag = flags.indexOf("--request");
if (requestFlag >= 0) {
  const n = Number(flags[requestFlag + 1]);
  const rec = records.find((r) => r.n === n);
  if (!rec) {
    console.error(`no request #${n} (${records.length} total)`);
    process.exit(1);
  }
  console.log(`\n${"─".repeat(72)}\nrequest #${n} decisions:`);
  for (const l of decisionLines(rec)) console.log(l);
  const saved = readRequestRecording(file, log.events, rec.index);
  const request = log.events[rec.index];
  if (saved?.error) console.error(saved.error);
  console.log(`\ninput reconstructed from events for request #${n}:`);
  const input = requestInput(log.events, rec.index);
  if (input.native)
    console.log(
      `Native window · ${input.native.output.length} items · token size unknown\n${JSON.stringify(input.native, null, 2)}`,
    );
  for (const l of sentLines(
    input.messages,
    false,
    systemAt(
      log.events,
      request?.type === "request" ? (request.body?.prefixEvents ?? rec.index) : rec.index,
    ),
  )) {
    console.log(l);
  }
}

// 压缩对照:哪一大段原文变成了什么;--json 给评测脚本。
const compactionFlag = flags.indexOf("--compaction");
if (compactionFlag >= 0) {
  const n = Number(flags[compactionFlag + 1]);
  const rec = compactions.find((r) => r.n === n);
  if (!rec) {
    console.error(`no compaction #${n} (${compactions.length} total)`);
    process.exit(1);
  }
  if (flags.includes("--json")) {
    const changes = compactionChanges(log.events, rec.index);
    console.log(
      JSON.stringify(
        {
          n: rec.n,
          strategy: rec.event.strategy ?? null,
          at: rec.event.at,
          coveredIndices: changes.covered.map((source) => source.event),
          coveredTokens: changes.coveredTokens,
          summaryTokens: rec.event.native ? null : rec.summaryTokens,
          ratio:
            !rec.event.native && changes.coveredTokens > 0
              ? rec.summaryTokens / changes.coveredTokens
              : null,
          native: rec.event.native ?? null,
          priorNative: changes.priorNative ?? null,
          covered: changes.covered.map((source) => source.message),
          summary: rec.event.summary ?? null,
          clearedIndices: changes.cleared.map((source) => source.event),
          clearedTokens: changes.clearedTokens,
          cleared: changes.cleared.map((source) => source.message),
          usage: rec.event.usage ?? null,
          latencyMs: rec.event.latencyMs ?? null,
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }
  console.log(`\n${"─".repeat(72)}`);
  for (const section of [1, 2, 3, 4] as const) {
    console.log(`\n[${COMPACTION_SECTIONS[section - 1]}]`);
    for (const l of compactionLines(log.events, rec, section)) console.log(l);
  }
}

if (flags.includes("--messages")) {
  console.log(`\n${"─".repeat(72)}\ncurrent message projection (reconstructed from events):`);
  for (const l of sentLines(deriveMessages(log.events), false, systemAt(log.events)))
    console.log(l);
}

console.log(`\n${"─".repeat(72)}`);
const b = contextBreakdown(log.events, Number(process.env.CLAROOK_CONTEXT_WINDOW ?? 131072));
if (b.size.basis === "unknown") console.log("Native context size unknown");
console.log(
  b.nativeItems !== undefined
    ? `known message text (est. ${b.estimatedTokens} tok; opaque native window excluded):`
    : `known message text (est. ${b.estimatedTokens} tok, ${Math.round(b.usedShare * 100)}% of window):`,
);
console.log(
  "Tool definitions unavailable for the current projection. Images, opaque blocks and provider framing are not estimated.",
);
for (const p of b.parts) {
  console.log(
    `  ${Math.round(p.share * 100)}%`.padStart(5) +
      `  ${p.tokens} tok · ${p.count} items · ${p.label}`,
  );
}
console.log(
  "\nRead from this session's events and recorded bodies. No network requests were made.\n",
);
