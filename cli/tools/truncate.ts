// 截断策略:开放接口,工具在输出超限时按策略选择保留哪部分。
// 内置保头与保尾;自定义策略从外部传入工具工厂即可,不改任何现有代码。

export type Truncation = {
  /** 展示给模型的部分。 */
  text: string;
  truncated: boolean;
  /** 保留范围的说明,如"显示第 100-2099 行,共 2099 行"。 */
  note?: string;
};

export type TruncationPolicy = ((output: string, override?: TruncationLimits) => Truncation) & {
  /** 保头的策略标出来:采集方只在内存里留一个窗口,要知道该留开头还是结尾。 */
  readonly side?: "head";
  /** 只看开头这么多行:调用方可以只备好这一段,用 totalLines 说明全文有几行,结果与给全文相同。 */
  readonly maxLines?: number;
  /** 最多留这么多字节:采集方据此定内存窗口,工具描述据此写数字。 */
  readonly maxBytes?: number;
};

export type TruncationLimits = { maxLines?: number; maxBytes?: number; totalLines?: number };

const DEFAULT_LINES = 2000;
export const DEFAULT_BYTES = 50 * 1024;

/** 命令输出的上限(设置 shellOutput,单位 KiB);不设用缺省。行数上限不变。 */
export const shellTail = (kib?: number): TruncationPolicy =>
  keepTail(kib === undefined ? {} : { maxBytes: kib * 1024 });

/** 字节上限内最多能留几行,至少一行;fromEnd 时从末尾数起。逐行累计,不反复拼接整段文本。 */
function linesWithin(lines: readonly string[], byteLimit: number, fromEnd: boolean): number {
  let used = 0;
  let count = 0;
  while (count < lines.length) {
    const line = lines[fromEnd ? lines.length - 1 - count : count] as string;
    used += bytes(line) + (count > 0 ? 1 : 0);
    if (used > byteLimit && count > 0) break;
    count++;
  }
  return count;
}

/** 保尾:适合命令输出 —— 错误与结论通常在末尾。bash 工具的默认。 */
export function keepTail(limits: TruncationLimits = {}): TruncationPolicy {
  const { maxLines = DEFAULT_LINES, maxBytes = DEFAULT_BYTES } = limits;
  return Object.assign(keepTailOf(maxLines, maxBytes), { maxBytes });
}

function keepTailOf(maxLines: number, maxBytes: number): TruncationPolicy {
  return (output, override) => {
    const byteLimit = override?.maxBytes ?? maxBytes;
    const lines = output.split("\n");
    if (fits(output, lines.length, maxLines, byteLimit)) return { text: output, truncated: false };
    const within = lines.slice(-maxLines);
    const kept = within.slice(-linesWithin(within, byteLimit, true));
    if (kept.length === 1 && bytes(kept[0] ?? "") > byteLimit) {
      const line = kept[0] as string;
      const text = clipUtf8(line, byteLimit, "tail");
      return {
        text,
        truncated: true,
        note: `showing last ${bytes(text)} of ${bytes(line)} bytes of line ${lines.length}`,
      };
    }
    const from = lines.length - kept.length + 1;
    return {
      text: kept.join("\n"),
      truncated: true,
      note: `showing lines ${from}-${lines.length} of ${lines.length}`,
    };
  };
}

/** 保头:适合文件内容与列表 —— 开头是结构所在。read 工具的默认。 */
export function keepHead(limits: TruncationLimits = {}): TruncationPolicy {
  const { maxLines = DEFAULT_LINES, maxBytes = DEFAULT_BYTES } = limits;
  return Object.assign(keepHeadOf(maxLines, maxBytes), {
    side: "head" as const,
    maxLines,
    maxBytes,
  });
}

function keepHeadOf(maxLines: number, maxBytes: number): TruncationPolicy {
  return (output, override) => {
    const byteLimit = override?.maxBytes ?? maxBytes;
    const lines = output.split("\n");
    const total = override?.totalLines ?? lines.length;
    if (fits(output, total, maxLines, byteLimit)) return { text: output, truncated: false };
    const within = lines.slice(0, maxLines);
    const kept = within.slice(0, linesWithin(within, byteLimit, false));
    if (kept.length === 1 && bytes(kept[0] ?? "") > byteLimit) {
      const line = kept[0] as string;
      const text = clipUtf8(line, byteLimit, "head");
      return {
        text,
        truncated: true,
        note: `showing first ${bytes(text)} of ${bytes(line)} bytes of line 1`,
      };
    }
    return {
      text: kept.join("\n"),
      truncated: true,
      note: `showing lines 1-${kept.length} of ${total}`,
    };
  };
}

/**
 * 单行长度上限:压扁超长行(压缩产物/单行 JSON),防止一行吃穿字节预算。
 * 与头尾策略正交,在策略之前应用。
 */
export function capLineLength(maxChars: number): (text: string) => string {
  return (text) =>
    text
      .split("\n")
      .map((l) =>
        // 切点落在代理对中间时少取一个码元,不留半个 emoji。
        l.length > maxChars
          ? `${l.slice(0, maxChars).replace(/[\ud800-\udbff]$/, "")}…[line truncated to ${maxChars} chars]`
          : l,
      )
      .join("\n");
}

/** 折叠时最长的重复块:Python 互递归两帧约 6 到 8 行,Java/JS 的递归环每帧一行,24 行留足余量。 */
const MAX_REPEAT_PERIOD = 24;
/** 至少出现三次才折叠,与 CPython 回溯的阈值相同;两次重复多半是有意的输出。 */
const MIN_OCCURRENCES = 3;

const repeatMarker = (period: number, more: number) =>
  `[${period === 1 ? "previous line" : `previous ${period} lines`} repeated ${more} more times]`;

/**
 * 折叠连续重复:一行或一个不超过 MAX_REPEAT_PERIOD 行的块紧接着重复,保留第一份,后面换成一行计数标记。
 * 从前往后贪心,同一位置取最短周期;只在省下的文字比标记长时折叠。没有可折叠的重复时原样返回同一字符串。
 * 每行先换成编号;对每个周期 p 从后往前算 run[p][i](从 i 起有多少行与 p 行之后相同),
 * 时间与内存都是 O(行数 × MAX_REPEAT_PERIOD),之后每个位置的判断是 O(MAX_REPEAT_PERIOD)。
 */
export function foldRepeats(text: string): string {
  const lines = text.split("\n");
  const n = lines.length;
  if (n < MIN_OCCURRENCES) return text;
  const ids = new Int32Array(n);
  const seen = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const line = lines[i] as string;
    const id = seen.get(line) ?? seen.size;
    if (id === seen.size) seen.set(line, id);
    ids[i] = id;
  }
  // 没有任何一行出现两次时不可能有重复块,省掉后面的数组。
  if (seen.size === n) return text;
  const maxPeriod = Math.min(MAX_REPEAT_PERIOD, Math.floor(n / MIN_OCCURRENCES));
  const runs: Int32Array[] = [];
  for (let p = 1; p <= maxPeriod; p++) {
    const run = new Int32Array(n);
    for (let i = n - p - 1; i >= 0; i--)
      run[i] = ids[i] === ids[i + p] ? (run[i + 1] as number) + 1 : 0;
    runs.push(run);
  }
  // 前缀和:第 i 行之前的字符数(每行含换行),用来算折掉的文字量。
  const before = new Float64Array(n + 1);
  for (let i = 0; i < n; i++)
    before[i + 1] = (before[i] as number) + (lines[i] as string).length + 1;
  const out: string[] = [];
  let folded = false;
  let i = 0;
  while (i < n) {
    let step = 0;
    for (let p = 1; p <= maxPeriod; p++) {
      const occurrences = Math.floor((runs[p - 1]?.[i] as number) / p) + 1;
      if (occurrences < MIN_OCCURRENCES) continue;
      const end = i + occurrences * p;
      const marker = repeatMarker(p, occurrences - 1);
      if ((before[end] as number) - (before[i + p] as number) <= marker.length + 1) continue;
      for (let j = i; j < i + p; j++) out.push(lines[j] as string);
      out.push(marker);
      step = occurrences * p;
      break;
    }
    if (step === 0) {
      out.push(lines[i] as string);
      step = 1;
    } else folded = true;
    i += step;
  }
  return folded ? out.join("\n") : text;
}

function fits(output: string, lineCount: number, maxLines: number, maxBytes: number): boolean {
  return lineCount <= maxLines && bytes(output) <= maxBytes;
}

function bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** 按完整 UTF-8 字符裁切,使单行也遵守字节预算。 */
function clipUtf8(text: string, limit: number, side: "head" | "tail"): string {
  const raw = Buffer.from(text, "utf8");
  if (side === "head") {
    let end = Math.min(raw.length, Math.max(0, limit));
    while (end < raw.length && end > 0 && ((raw[end] as number) & 0xc0) === 0x80) end--;
    return raw.subarray(0, end).toString("utf8");
  }
  let start = Math.max(0, raw.length - Math.max(0, limit));
  while (start < raw.length && ((raw[start] as number) & 0xc0) === 0x80) start++;
  return raw.subarray(start).toString("utf8");
}
