// 行级 diff:给屏幕展示"模型改了什么"。edit 把实际改动记进执行记录,不给模型。
// 最长公共子序列的经典算法只用在小片段上;长的先按两侧都只有一处的相同行切成小段。

export type DiffLine = { kind: "+" | "-" | " "; text: string };

const MAX_LINES = 400;

const marked = (kind: DiffLine["kind"], lines: readonly string[]): DiffLine[] =>
  lines.map((text) => ({ kind, text }));

export function diffLines(oldText: string, newText: string): DiffLine[] {
  return compare(oldText.split("\n"), newText.split("\n"));
}

/** 两侧开头与结尾各有几行相同;两段不重叠。 */
export function commonEnds(
  a: readonly string[],
  b: readonly string[],
): [head: number, tail: number] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a.at(-1 - tail) === b.at(-1 - tail))
    tail++;
  return [head, tail];
}

function compare(a: string[], b: string[]): DiffLine[] {
  if (a.length <= MAX_LINES && b.length <= MAX_LINES) return compareShort(a, b);
  const [head, tail] = commonEnds(a, b);
  const was = a.slice(head, a.length - tail);
  const now = b.slice(head, b.length - tail);
  const parts = [marked(" ", a.slice(0, head))];
  const shared = was.length && now.length ? sharedOnce(was, now) : [];
  // 切不开的长片段整段删除再整段新增,不做二次方计算。
  if (!shared.length && Math.max(was.length, now.length) > MAX_LINES)
    parts.push(marked("-", was), marked("+", now));
  else {
    let [i, j] = [0, 0];
    for (const [x, y] of shared) {
      parts.push(compare(was.slice(i, x), now.slice(j, y)), marked(" ", [was[x] as string]));
      [i, j] = [x + 1, y + 1];
    }
    parts.push(compare(was.slice(i), now.slice(j)));
  }
  parts.push(marked(" ", a.slice(a.length - tail)));
  return parts.flat();
}

/** 两侧各只出现一次的相同行在两侧的位置,取次序一致的最长一串。 */
function sharedOnce(a: readonly string[], b: readonly string[]): [number, number][] {
  const once = (lines: readonly string[]) => {
    const at = new Map<string, number>();
    lines.forEach((text, i) => {
      at.set(text, at.has(text) ? -1 : i);
    });
    return at;
  };
  const there = once(b);
  type Link = { x: number; y: number; before: Link | undefined };
  // ends[k]:长度为 k + 1 的串里,末尾在 b 中最靠前的那一串。
  const ends: Link[] = [];
  for (const [text, x] of once(a)) {
    const y = there.get(text) ?? -1;
    if (x < 0 || y < 0) continue;
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if ((ends[middle] as Link).y < y) low = middle + 1;
      else high = middle;
    }
    ends[low] = { x, y, before: ends[low - 1] };
  }
  const found: [number, number][] = [];
  for (let link = ends.at(-1); link; link = link.before) found.push([link.x, link.y]);
  return found.reverse();
}

function compareShort(a: string[], b: string[]): DiffLine[] {
  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const dp: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const row = dp[i] as number[];
      const next = dp[i + 1] as number[];
      row[j] =
        a[i] === b[j]
          ? (next[j + 1] as number) + 1
          : Math.max(next[j] as number, row[j + 1] as number);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const row = dp[i] as number[];
    const next = dp[i + 1] as number[];
    if (a[i] === b[j]) {
      out.push({ kind: " ", text: a[i] as string });
      i++;
      j++;
    } else if ((next[j] as number) >= (row[j + 1] as number)) {
      out.push({ kind: "-", text: a[i] as string });
      i++;
    } else {
      out.push({ kind: "+", text: b[j] as string });
      j++;
    }
  }
  while (i < a.length) out.push({ kind: "-", text: a[i++] as string });
  while (j < b.length) out.push({ kind: "+", text: b[j++] as string });
  return out;
}

/** 只保留改动行及其上下各 context 行,中间以省略行分隔。 */
export function hunks(lines: DiffLine[], context = 2): (DiffLine | { kind: "…"; text: string })[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, idx) => {
    if (l.kind === " ") return;
    for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
      keep[k] = true;
    }
  });
  const out: (DiffLine | { kind: "…"; text: string })[] = [];
  let skipping = 0;
  lines.forEach((l, idx) => {
    if (keep[idx]) {
      // 开头的未变行直接省略,不放标记;中间的才标出略去多少。
      if (skipping > 0 && out.length > 0) {
        out.push({ kind: "…", text: `…${skipping} unchanged lines…` });
      }
      skipping = 0;
      out.push(l);
    } else skipping++;
  });
  return out;
}

/** 跟在缺末尾换行的那一行后面,自成一行;不算进行号。 */
const NO_NEWLINE = "\n\\ No newline at end of file";
/** 改动上下各留几行。 */
const CONTEXT = 3;
/** 超过这么多字符就不记:整份重写之类,看 /diff。 */
const MAX_DIFF_CHARS = 20_000;

/** 把一组替换写成标准的 unified diff。位置是原文里的偏移,已排序、不重叠;太长时返回 undefined。 */
export function replacementsDiff(
  content: string,
  replacements: readonly { start: number; end: number; newText: string }[],
): string | undefined {
  const old = content.split("\n");
  // 末尾的换行不算多出一行。
  if (old.at(-1) === "") old.pop();
  const out: string[] = [];
  let size = 0;
  let line = 0;
  let offset = 0;
  /** 前面的改动让后面的行号移动了多少。 */
  let shift = 0;
  /** 走到含有 position 的那一行。 */
  const lineAt = (position: number) => {
    while (line < old.length - 1 && offset + (old[line] as string).length < position) {
      offset += (old[line] as string).length + 1;
      line++;
    }
    return line;
  };
  for (let i = 0; i < replacements.length; ) {
    // 上下文会相接的几处合成一段。
    let { start, end } = replacements[i] as (typeof replacements)[number];
    const first = lineAt(start);
    start = offset;
    let text = "";
    let from = start;
    let last = first;
    for (; i < replacements.length; i++) {
      const each = replacements[i] as (typeof replacements)[number];
      if (from > start && lineAt(each.start) - last > 2 * CONTEXT) break;
      text += content.slice(from, each.start) + each.newText;
      from = end = each.end;
      last = lineAt(end);
    }
    const lineEnd = content.indexOf("\n", end);
    text += content.slice(end, lineEnd < 0 ? content.length : lineEnd);
    const same = (lines: string[]): DiffLine[] => lines.map((each) => ({ kind: " ", text: each }));
    const removed = old.slice(first, last + 1);
    // 改到文件末尾时,结尾的换行同样不算多出一行;末尾几行整个删掉就只有删除。
    const atEnd = end === content.length;
    const changed =
      atEnd && text === ""
        ? removed.map((each): DiffLine => ({ kind: "-", text: each }))
        : diffLines(removed.join("\n"), atEnd ? text.replace(/\n$/, "") : text);
    // 只加或只去掉了末尾的换行:没有一行的文字变了,照 diff 的惯例写成最后一行换成自己,并标出缺换行的那一侧。
    const tail = changed.at(-1);
    if (atEnd && tail && changed.every(({ kind }) => kind === " ")) {
      const endsNow = text.endsWith("\n");
      if (endsNow !== content.endsWith("\n")) {
        const mark = NO_NEWLINE;
        changed.pop();
        changed.push(
          { kind: "-", text: endsNow ? tail.text + mark : tail.text },
          { kind: "+", text: endsNow ? tail.text : tail.text + mark },
        );
      }
    }
    const head = Math.max(0, first - CONTEXT);
    const all = [
      ...same(old.slice(head, first)),
      ...changed,
      ...same(old.slice(last + 1, last + 1 + CONTEXT)),
    ];
    const was = all.filter(({ kind }) => kind !== "+").length;
    const now = all.filter(({ kind }) => kind !== "-").length;
    out.push(`@@ -${head + 1},${was} +${head + 1 + shift},${now} @@`);
    for (const each of all) out.push(each.kind + each.text);
    shift += now - was;
    size += all.reduce((sum, each) => sum + each.text.length + 1, 0);
    if (size > MAX_DIFF_CHARS) return undefined;
  }
  return out.join("\n");
}

/** noNewline:文件在这一行结束,末尾没有换行。 */
export type NumberedLine = DiffLine & { line: number; noNewline?: true };

/** 从两侧的第 1 行起给整份 diff 标行号,再只留改动段;段的取舍与 hunks 相同。 */
export function numberedHunks(lines: DiffLine[]): NumberedLine[][] {
  let was = 1;
  let now = 1;
  const numbered = lines.map((each): NumberedLine => {
    const line = each.kind === "-" ? was : now;
    if (each.kind !== "+") was++;
    if (each.kind !== "-") now++;
    return { ...each, line };
  });
  const parts: NumberedLine[][] = [[]];
  // hunks 原样交回传入的行对象,行号还在上面;它的省略行就是段与段的分界。
  for (const each of hunks(numbered, CONTEXT))
    if (each.kind === "…") parts.push([]);
    else parts.at(-1)?.push(each as NumberedLine);
  return parts;
}

/** 读回 unified diff,每行带上行号:删掉的行用改前的,其余用改后的。 */
export function numberedDiff(diff: string): NumberedLine[][] {
  const hunks: NumberedLine[][] = [];
  let was = 0;
  let now = 0;
  for (const text of diff.split("\n")) {
    const header = /^@@ -(\d+),\d+ \+(\d+),\d+ @@$/.exec(text);
    if (header) {
      [was, now] = [Number(header[1]), Number(header[2])];
      hunks.push([]);
      continue;
    }
    if (text.startsWith("\\")) {
      const last = hunks.at(-1)?.at(-1);
      if (last) last.noNewline = true;
      continue;
    }
    const kind = text[0] as DiffLine["kind"];
    hunks.at(-1)?.push({ kind, text: text.slice(1), line: kind === "-" ? was : now });
    if (kind !== "+") was++;
    if (kind !== "-") now++;
  }
  return hunks;
}
