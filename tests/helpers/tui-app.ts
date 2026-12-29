// tui-cards、tui-commands、tui-panel 共用的界面启动件。
import { Type } from "@sinclair/typebox";
import type { ModelSettings } from "../../cli/model-settings.js";
import { createTuiApp, type TuiApp, type TuiAppDeps } from "../../cli/tui-app.js";
import { EventLog } from "../../src/log.js";
import type { AssistantTurn, Provider } from "../../src/provider.js";
import { textResult } from "../../src/tool-result.js";
import { defineTool } from "../../src/tools.js";
import { scripted } from "./model.js";
import { stripAnsi, VirtualTerminal } from "./virtual-terminal.js";

/** 脚本越界即抛错;有正文时整段作为一次 text/delta 流出,模拟流式。 */
export function scriptedStream(turns: AssistantTurn[]): Provider {
  return scripted(turns, {
    model: "fake-model",
    onCall: (opts, t) => {
      if (t?.text) opts?.onStream?.({ type: "text/delta", delta: t.text });
    },
  });
}

/** 脚本用完回 done;有思考时先流出前两个字。extra 覆盖 Provider 字段。 */
export function scriptedB(turns: AssistantTurn[], extra: Partial<Provider> = {}): Provider {
  return scripted(turns, {
    after: "done",
    model: "m",
    extra,
    onCall: (opts, t) => {
      if (t?.reasoning)
        opts?.onStream?.({ type: "reasoning/delta", delta: t.reasoning.slice(0, 2) });
    },
  });
}

export const echo = defineTool({
  name: "echo",
  description: "回显",
  parameters: Type.Object({ text: Type.String() }),
  async execute(args) {
    return textResult(`echo:${args.text}`);
  },
});

export const echoB = defineTool({
  name: "echo",
  description: "Echo.",
  parameters: Type.Object({ text: Type.String() }),
  async execute(a) {
    return textResult(a.text);
  },
});

/** 100×40 终端,工具只有 echo。 */
export function boot(
  provider: Provider,
  settings?: ModelSettings,
): { app: TuiApp; term: VirtualTerminal; log: EventLog } {
  const term = new VirtualTerminal(100, 40);
  const log = new EventLog();
  const app = createTuiApp({
    terminal: term,
    log,
    provider,
    tools: [echo],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 32000 },
    info: { model: "fake-model", providerName: "fake", sessionFile: "sessions/t.jsonl" },
    ...(settings && { settings }),
    systemPrompt: "sys",
    onExit: () => {},
  });
  return { app, term, log };
}

/** 120×40 终端,工具只有 echoB;over 里给了 VirtualTerminal 就用它并返回它。 */
export function bootB(provider: Provider, over: Partial<TuiAppDeps> = {}, log = new EventLog()) {
  const term =
    over.terminal instanceof VirtualTerminal ? over.terminal : new VirtualTerminal(120, 40);
  const exits: number[] = [];
  const app = createTuiApp({
    terminal: term,
    log,
    provider,
    tools: [echoB],
    compaction: { strategy: async () => null, window: 100000, reserveTokens: 1000 },
    info: { model: "m", providerName: "p", sessionFile: "s" },
    systemPrompt: "s",
    onExit: () => exits.push(1),
    ...over,
  });
  return { app, term, log, exits };
}

/** 100 列下的去色屏幕文本。 */
export const text = (app: TuiApp) => app.lines(100).map(stripAnsi).join("\n");
/** 120 列下的去色屏幕文本。 */
export const doc = (app: TuiApp) => app.lines(120).map(stripAnsi).join("\n");

/** 开着的文字页:从当前位置翻到底取全文,去掉标题与页脚;翻页重叠的行按页脚的行号去重。 */
export function dialogPages(app: TuiApp): string {
  const lines: string[] = [];
  for (;;) {
    const screen = app.dialogLines().map(stripAnsi);
    const position = /^ (\d+)\/(\d+) · /.exec(screen.at(-1) ?? "");
    const body = screen.slice(2, -1);
    const end = position ? Number(position[1]) : body.length;
    lines.splice(end - body.length, Number.POSITIVE_INFINITY, ...body);
    if (!position || position[1] === position[2]) return lines.join("\n");
    app.dialogInput("\x1b[6~");
  }
}

/** /inspect 的一页概览:打开、从头翻到尾取全文、关上。 */
export async function inspectPage(app: TuiApp, name: string, width = 120): Promise<string> {
  await app.command(`/inspect ${name}`);
  const lines: string[] = [];
  let last = "";
  for (;;) {
    const screen = app.inspector.lines(width).map(stripAnsi);
    if (screen.join("\n") === last) break;
    last = screen.join("\n");
    const more = /lines (\d+)-(\d+) of/.exec(last);
    // 页头四行(标题、焦点、页签、横线);每屏从自己的起始行接上,翻页重叠的行不重复。
    const body = screen.slice(screen.findIndex((line) => /^ ─+ $/.test(line)) + 1);
    lines.splice(more ? Number(more[1]) - 1 : 0, Number.POSITIVE_INFINITY, ...body);
    app.inspector.key("\x1b[6~");
  }
  app.inspector.close();
  return lines.join("\n");
}
