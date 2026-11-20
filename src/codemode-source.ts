// 改编自 pi-codemode 1.5.0 (7d073328), packages/codemode/src/source.ts。
// Copyright (c) 2025 Mario Zechner. MIT; 见 licenses/pi-MIT.txt。

const OPTIONS_PREFIX = "// @options:";
const FIELDS = ["max_output_tokens", "timeout_ms"];
const FIELDS_TEXT = "`max_output_tokens` and `timeout_ms`";
// Node 定时器超过此值会回绕，不能将更长的期限静默变成 1 ms。
const MAX_TIMEOUT_MS = 2_147_483_647;

interface SourceOptions {
  maxOutputTokens?: number;
  timeoutMs?: number;
}

class CodemodeSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CodemodeSourceError";
  }
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseOptions(directive: string): SourceOptions {
  if (!directive)
    throw new CodemodeSourceError(
      `@options must be a JSON object with supported fields ${FIELDS_TEXT}`,
    );
  let value: unknown;
  try {
    value = JSON.parse(directive);
  } catch (error) {
    throw new CodemodeSourceError(
      `@options must be valid JSON with supported fields ${FIELDS_TEXT}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new CodemodeSourceError(
      `@options must be a JSON object with supported fields ${FIELDS_TEXT}`,
    );
  const fields = value as Record<string, unknown>;
  for (const key of Object.keys(fields)) {
    if (!FIELDS.includes(key))
      throw new CodemodeSourceError(`@options only supports ${FIELDS_TEXT}; got \`${key}\``);
  }
  const options: SourceOptions = {};
  const { max_output_tokens, timeout_ms } = fields;
  if (max_output_tokens !== undefined) {
    if (!nonnegativeInteger(max_output_tokens))
      throw new CodemodeSourceError(
        "@options field `max_output_tokens` must be a non-negative safe integer",
      );
    options.maxOutputTokens = max_output_tokens;
  }
  if (timeout_ms !== undefined) {
    if (!nonnegativeInteger(timeout_ms) || timeout_ms === 0 || timeout_ms > MAX_TIMEOUT_MS)
      throw new CodemodeSourceError(
        `@options field \`timeout_ms\` must be a positive integer up to ${MAX_TIMEOUT_MS}`,
      );
    options.timeoutMs = timeout_ms;
  }
  return options;
}

/** 选项仅允许在首行。保留换行，确保 VM 报错行号仍指向输入源码。 */
export function parseCodemodeSource(input: string): { code: string; options: SourceOptions } {
  if (!input.trim())
    throw new CodemodeSourceError(
      'Expected JavaScript source text (non-empty). Provide JS only, optionally with a first line `// @options: {"max_output_tokens": 1000}`.',
    );
  const lines = input.split("\n");
  const misplaced = lines.findIndex(
    (line, index) => index > 0 && line.trimStart().startsWith(OPTIONS_PREFIX),
  );
  if (misplaced !== -1)
    throw new CodemodeSourceError(
      `The ${OPTIONS_PREFIX} line must be the first line of the input; found one on line ${misplaced + 1}`,
    );
  const firstLine = (lines[0] ?? "").replace(/\r$/, "").trimStart();
  if (!firstLine.startsWith(OPTIONS_PREFIX)) return { code: input, options: {} };
  const newline = input.indexOf("\n");
  const code = newline === -1 ? "" : input.slice(newline);
  if (!code.trim())
    throw new CodemodeSourceError(
      "The @options line must be followed by JavaScript source on subsequent lines",
    );
  return { code, options: parseOptions(firstLine.slice(OPTIONS_PREFIX.length).trim()) };
}
