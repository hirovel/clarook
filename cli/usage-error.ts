import { plainDisplayText } from "./tui-format.js";

/** 子命令写错时的 stderr 文字:先说哪里不对,再给用法。认识哪些子命令以用法里写的为准。 */
export function wrongUsage(group: string, command: string | undefined, usage: string): string {
  const known = command === undefined || usage.includes(`clarook ${group} ${command} `);
  return `${
    known
      ? `wrong arguments for clarook ${[group, command].filter(Boolean).join(" ")}`
      : `unknown ${group} command "${plainDisplayText(command)}"`
  }\n${usage}`;
}
