// 脚本源码的第一行可以带运行选项。写错的选项必须报错,静默忽略会让脚本按别的期限和预算运行。

type SourceOptions = { maxOutputTokens?: number; timeoutMs?: number };

const DIRECTIVE = /^\s*\/\/\s*@options:(.*?)\s*$/;
const EXAMPLE = '// @options: {"timeout_ms":30000,"max_output_tokens":2000}';

/** max 是 Node 定时器的上限,超过它会变成 1 ms。 */
const FIELDS: Record<string, { option: keyof SourceOptions; min: number; max: number }> = {
  max_output_tokens: { option: "maxOutputTokens", min: 0, max: Number.MAX_SAFE_INTEGER },
  timeout_ms: { option: "timeoutMs", min: 1, max: 2_147_483_647 },
};

function parseOptions(json: string): SourceOptions {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new Error(
      `@options is not valid JSON (${(error as Error).message}). Write it like ${EXAMPLE}`,
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`@options must be a JSON object. Write it like ${EXAMPLE}`);
  const options: SourceOptions = {};
  for (const [name, setting] of Object.entries(value)) {
    const field = Object.hasOwn(FIELDS, name) ? FIELDS[name] : undefined;
    if (!field)
      throw new Error(
        `@options only supports ${Object.keys(FIELDS).join(" and ")}; remove ${JSON.stringify(name)}.`,
      );
    if (!Number.isSafeInteger(setting) || setting < field.min || setting > field.max)
      throw new Error(`@options ${name} must be an integer from ${field.min} to ${field.max}.`);
    options[field.option] = setting;
  }
  return options;
}

export function parseCodemodeSource(input: string): { code: string; options: SourceOptions } {
  if (!input.trim()) throw new Error("The script source is empty. Pass JavaScript code.");
  const lines = input.split("\n");
  const misplaced = lines.findIndex((line, index) => index > 0 && DIRECTIVE.test(line));
  if (misplaced > 0)
    throw new Error(
      `@options must be the first line of the script; it is on line ${misplaced + 1}. Move it to the top and use it once.`,
    );
  const directive = DIRECTIVE.exec(lines[0] as string);
  if (!directive) return { code: input, options: {} };
  const options = parseOptions(directive[1] as string);
  // 留下首行的换行符,报错的行号仍对应输入。
  const code = ["", ...lines.slice(1)].join("\n");
  if (!code.trim())
    throw new Error("The script source has only an @options line. Add JavaScript code below it.");
  return { code, options };
}
