// 工具的来源:一台 MCP 服务器之类,它的工具要等它连上才到齐。
// 来源的名单取自配置,所以 codemode 与 tool_search 声明与否不随连接的快慢和成败变。
import type { Tool, ToolExposure } from "./tools.js";

export type ToolSource = {
  name: string;
  /** 这个来源的工具名都以其中之一开头。 */
  prefixes: readonly string[];
  /** 按配置,它的工具会以哪些方式提供。 */
  exposures: readonly ToolExposure[];
  state: "connecting" | "ready" | "failed";
  error?: string;
  /** 连上、失败或撤掉时兑现,从不拒绝。 */
  settled: Promise<void>;
};

/** 脚本与搜索最多等这么久,与 pi 相同。 */
export const SOURCE_WAIT_MS = 60_000;

const SOURCES = Symbol("tool sources");
type Sourced = Tool & { [SOURCES]?: () => readonly ToolSource[] };

/** 标记随工具描述的浅复制保留。 */
export function withSources<T extends Tool>(
  tool: T,
  sources: (() => readonly ToolSource[]) | undefined,
): T {
  return sources ? Object.assign(tool, { [SOURCES]: sources }) : tool;
}

export function sourcesOf(tools: readonly Tool[]): readonly ToolSource[] {
  for (const tool of tools) {
    const sources = (tool as Sourced)[SOURCES];
    if (sources) return sources();
  }
  return [];
}

export const ownsTool = (source: ToolSource, name: string): boolean =>
  source.prefixes.some((prefix) => name.startsWith(prefix));

/**
 * 等到这些来源都有结果,或到时。取消时也返回,由调用方检查信号。返回是否都有了结果。
 * 名单每次重新读:等待期间换了定义的服务器,接着等新的那台。
 */
export async function waitForSources(
  sources: () => readonly ToolSource[],
  signal: AbortSignal | undefined,
  ms: number,
): Promise<boolean> {
  const connecting = () => sources().filter((source) => source.state === "connecting");
  let waiting = connecting();
  if (!waiting.length) return true;
  if (signal?.aborted) return false;
  let ended = false;
  let stop = () => {};
  const stopped = new Promise<void>((resolve) => {
    stop = () => {
      ended = true;
      resolve();
    };
  });
  const timer = setTimeout(stop, ms);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    while (waiting.length && !ended) {
      await Promise.race([Promise.all(waiting.map((source) => source.settled)), stopped]);
      waiting = connecting();
      // 让出一轮:定时器与取消要有机会触发。
      if (waiting.length && !ended) await new Promise((resolve) => setImmediate(resolve));
    }
    return !waiting.length;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

const letters = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");
const LOOKUP = /\b(?:ALL_TOOLS|searchTools|describeTool|describeNamespace)\b/;

/** 脚本正文用到哪些来源:写了工具名前缀的;查目录时写了名字的,一个都没写就是全部。 */
export function sourcesUsedBy(code: string, sources: readonly ToolSource[]): ToolSource[] {
  const text = letters(code);
  const called = sources.filter((source) =>
    source.prefixes.some((prefix) => text.includes(letters(prefix))),
  );
  if (!LOOKUP.test(code)) return called;
  const named = sources.filter((source) =>
    ['"', "'", "`"].some((quote) => code.includes(`${quote}${source.name}${quote}`)),
  );
  return named.length ? [...new Set([...called, ...named])] : [...sources];
}

/** 给模型的一句话:哪些来源的工具现在不在。都在时是 undefined。 */
export function missingSources(sources: readonly ToolSource[]): string | undefined {
  const connecting = sources.filter(({ state }) => state === "connecting");
  const failed = sources.filter(({ state }) => state === "failed");
  const lines = [
    ...(connecting.length
      ? [`Still connecting: ${connecting.map(({ name }) => name).join(", ")}.`]
      : []),
    ...failed.map(({ name, error }) => {
      const reason = error?.split(/\r?\n/)[0]?.slice(0, 200);
      return `Not connected: ${name}${reason ? ` (${reason})` : ""}.`;
    }),
  ];
  return lines.length ? lines.join(" ") : undefined;
}
