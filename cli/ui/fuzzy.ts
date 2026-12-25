// 模糊匹配:查询的字符按顺序出现在文本里就算匹配。分数越低越好。

export interface FuzzyMatch {
  matches: boolean;
  score: number;
}

const NO_MATCH: FuzzyMatch = { matches: false, score: 0 };
const BOUNDARY = /[\s\-_./:]/;

/** 只在开头这么多字里换起点:每个起点都要扫一遍,长文本会变成平方级。 */
const STARTS_WITHIN = 256;

/** 从查询首字符的每次出现处各对一遍,取最好的:只从最早一处对起,opus55 的字母会被 anthropic 与 claude 拆走。 */
function scan(query: string, text: string): FuzzyMatch {
  if (!query) return { matches: true, score: 0 };
  let best = NO_MATCH;
  for (
    let at = text.indexOf(query[0] as string);
    at >= 0;
    at = text.indexOf(query[0] as string, at + 1)
  ) {
    const match = scanFrom(query, text, at);
    // 从这里对不上,更靠后的位置也对不上。
    if (!match.matches) break;
    if (!best.matches || match.score < best.score) best = match;
    if (at >= STARTS_WITHIN) break;
  }
  return best;
}

function scanFrom(query: string, text: string, from: number): FuzzyMatch {
  let score = 0;
  let found = 0;
  let last = -1;
  let run = 0;
  for (let i = from; i < text.length && found < query.length; i++) {
    if (text[i] !== query[found]) continue;
    if (last === i - 1) {
      // 连续命中逐个加码奖励。
      run++;
      score -= run * 5;
    } else {
      run = 0;
      if (last >= 0) score += (i - last - 1) * 2;
    }
    // 词的开头命中有奖励;越靠后的位置略扣分。
    if (i === 0 || BOUNDARY.test(text[i - 1] as string)) score -= 10;
    score += i * 0.1;
    last = i;
    found++;
  }
  if (found < query.length) return NO_MATCH;
  return { matches: true, score: query === text ? score - 100 : score };
}

/** 不分大小写。"字母加数字"的查询把两段对调也试一次(opus4 能找到 4-opus),哪个好用哪个。 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const direct = scan(q, t);
  const parts = /^([a-z]+)([0-9]+)$/.exec(q) ?? /^([0-9]+)([a-z]+)$/.exec(q);
  if (!parts) return direct;
  const swapped = scan(`${parts[2]}${parts[1]}`, t);
  return swapped.matches && (!direct.matches || swapped.score + 5 < direct.score)
    ? { matches: true, score: swapped.score + 5 }
    : direct;
}

/** 查询按空白与斜线分成词,每个词都要匹配;结果按总分从好到差排,同分保持原顺序。 */
export function fuzzyFilter<T>(items: T[], query: string, getText: (item: T) => string): T[] {
  const tokens = query
    .trim()
    .split(/[\s/]+/)
    .filter(Boolean);
  if (!tokens.length) return items;
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const text = getText(item);
    let score = 0;
    let all = true;
    for (const token of tokens) {
      const match = fuzzyMatch(token, text);
      if (!match.matches) {
        all = false;
        break;
      }
      score += match.score;
    }
    if (all) scored.push({ item, score });
  }
  return scored.sort((a, b) => a.score - b.score).map(({ item }) => item);
}
