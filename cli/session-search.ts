import type { SessionSummary } from "./sessions.js";
import { fuzzyMatch } from "./ui/index.js";

type SearchTerm = { value: string; phrase: boolean };

/** 普通搜索沿用相同的空白与大小写归一化。 */
export function normalizeSessionSearch(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

type SessionQuery = { terms: SearchTerm[] } | { regex: RegExp };

export function parseSessionSearch(query: string): SessionQuery | { error: string } {
  if (query.startsWith("re:")) {
    const pattern = query.slice(3).trim();
    if (!pattern) return { error: "Enter a regular expression after re:" };
    try {
      return { regex: new RegExp(pattern, "i") };
    } catch (error) {
      return { error: error instanceof Error ? error.message : "Invalid regular expression" };
    }
  }
  const parts = query.split('"');
  const words = (text: string): SearchTerm[] =>
    text
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((value) => ({ value: value.toLowerCase(), phrase: false }));
  // 输入尚未闭合引号时按字面搜索,不猜测用户想补到哪里。
  if (parts.length % 2 === 0) return { terms: words(query) };
  const terms = parts.flatMap((text, index) => {
    if (index % 2 === 0) return words(text);
    const value = normalizeSessionSearch(text);
    return value ? [{ value, phrase: true }] : [];
  });
  return { terms };
}

/** 每个词独立选最佳字段;正文和文件不做散字符匹配,避免长文本噪声。 */
export function scoreSessionSearch(
  session: SessionSummary,
  query: SessionQuery,
): number | undefined {
  if ("regex" in query) {
    const { regex } = query;
    if (session.displayName && regex.test(session.displayName)) return 0;
    const fields = [session.name, session.file, session.model, session.cwd, session.sessionId];
    if (fields.some((field) => field !== undefined && regex.test(field))) return 1_000_000;
    const messages =
      session.messageTexts ??
      [session.firstUser, session.lastUser].filter((text) => text !== undefined);
    return messages.some((message) => regex.test(message)) ? 1_000_000 : undefined;
  }
  const { terms } = query;
  if (!terms.length) return 0;
  const name = normalizeSessionSearch(session.displayName ?? "");
  const cwd = normalizeSessionSearch(session.cwd ?? "");
  const literals = [session.name, session.file, session.model ?? ""];
  if (session.sessionId) literals.push(session.sessionId);
  // 已有完整正文时不为可能很长的提问重复创建查找副本。
  if (session.conversationText === undefined)
    literals.push(session.firstUser ?? "", session.lastUser ?? "");
  const fields = literals.map(normalizeSessionSearch);
  let score = 0;
  for (const term of terms) {
    if (name.includes(term.value)) {
      score += fuzzyMatch(term.value, name).score;
      continue;
    }
    if (
      cwd.includes(term.value) ||
      session.conversationText?.includes(term.value) ||
      fields.some((field) => field.includes(term.value))
    ) {
      score += 1_000_000;
      continue;
    }
    if (term.phrase) return undefined;
    const fuzzy = [name, cwd]
      .map((field) => fuzzyMatch(term.value, field))
      .filter((match) => match.matches);
    if (!fuzzy.length) return undefined;
    score += 2_000_000 + Math.min(...fuzzy.map((match) => match.score));
  }
  return score;
}
