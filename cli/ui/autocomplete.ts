// 补全:编辑器向提供者要建议,选中后由提供者把建议写回文本。
// 这里的提供者管两类:行首的斜线命令(名字与参数),以及文件路径(逐级读目录)。
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fuzzyFilter } from "./fuzzy.js";

export interface AutocompleteItem {
  value: string;
  label: string;
  description?: string;
}
export interface SlashCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  getArgumentCompletions?(
    argumentPrefix: string,
  ): AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
}
export interface AutocompleteSuggestions {
  items: AutocompleteItem[];
  /** 光标前要被建议替换掉的那一段。 */
  prefix: string;
}
export interface Completion {
  lines: string[];
  cursorLine: number;
  cursorCol: number;
}
export interface AutocompleteProvider {
  /** 除 @ 与 # 外,还有哪些字符一键入就触发补全。 */
  triggerCharacters?: string[];
  getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null>;
  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): Completion;
  /** 按 Tab 时要不要强制做文件补全。 */
  shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;
}

const DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
const forward = (path: string): string => path.replace(/\\/g, "/");

/** 光标前最后一个记号的起点。 */
function tokenStart(text: string): number {
  for (let i = text.length - 1; i >= 0; i--) if (DELIMITERS.has(text[i] as string)) return i + 1;
  return 0;
}

/** 光标落在一段没闭合的双引号里时,返回从引号(或它前面的 @)起的那一段。 */
function quotedPrefix(text: string): string | undefined {
  let open = -1;
  for (let i = 0; i < text.length; i++) if (text[i] === '"') open = open === -1 ? i : -1;
  if (open === -1) return undefined;
  const start = open > 0 && text[open - 1] === "@" ? open - 1 : open;
  return start === 0 || DELIMITERS.has(text[start - 1] as string) ? text.slice(start) : undefined;
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (!path.startsWith("~/")) return path;
  const expanded = join(homedir(), path.slice(2));
  return path.endsWith("/") && !expanded.endsWith("/") ? `${expanded}/` : expanded;
}

export class CombinedAutocompleteProvider implements AutocompleteProvider {
  constructor(
    private readonly commands: (AutocompleteItem | SlashCommand)[],
    private readonly basePath: string,
  ) {}

  async getSuggestions(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    options: { signal: AbortSignal; force?: boolean },
  ): Promise<AutocompleteSuggestions | null> {
    const before = (lines[cursorLine] ?? "").slice(0, cursorCol);
    // @ 开头的记号由调用方自己的文件查找处理。
    if (quotedPrefix(before)?.startsWith('@"') || before[tokenStart(before)] === "@") return null;
    if (!options.force && before.startsWith("/")) {
      const space = before.indexOf(" ");
      return space === -1
        ? this.commandNames(before)
        : this.commandArguments(before.slice(1, space), before.slice(space + 1));
    }
    const prefix = quotedPrefix(before) ?? this.pathPrefix(before, options.force === true);
    if (prefix === undefined) return null;
    const items = this.paths(prefix);
    return items.length ? { items, prefix } : null;
  }

  private commandNames(before: string): AutocompleteSuggestions | null {
    const named = this.commands.map((command) => {
      const name = "name" in command ? command.name : command.value;
      const hint = "argumentHint" in command ? command.argumentHint : undefined;
      const description = [hint, command.description].filter(Boolean).join(" — ");
      return { value: name, label: name, ...(description && { description }) };
    });
    const items = fuzzyFilter(named, before.slice(1), (item) => item.value);
    return items.length ? { items, prefix: before } : null;
  }

  private async commandArguments(
    name: string,
    typed: string,
  ): Promise<AutocompleteSuggestions | null> {
    const command = this.commands.find(
      (each) => ("name" in each ? each.name : each.value) === name,
    );
    if (!command || !("getArgumentCompletions" in command) || !command.getArgumentCompletions)
      return null;
    const items = await command.getArgumentCompletions(typed);
    return Array.isArray(items) && items.length ? { items, prefix: typed } : null;
  }

  /** 最后一个记号看起来像路径才补全;强制(按 Tab)时什么记号都当路径。 */
  private pathPrefix(before: string, force: boolean): string | undefined {
    const token = before.slice(tokenStart(before));
    if (force || token.includes("/") || token.startsWith(".") || token.startsWith("~/"))
      return token;
    return token === "" && before.endsWith(" ") ? token : undefined;
  }

  private paths(prefix: string): AutocompleteItem[] {
    const quoted = prefix.startsWith('"');
    const raw = quoted ? prefix.slice(1) : prefix;
    const expanded = raw.startsWith("~") ? expandHome(raw) : raw;
    // 绝对路径按平台判断:Windows 的 C:\ 与 \\server 也不拼到基准目录下。
    const absolute = raw.startsWith("~") || isAbsolute(expanded);
    const whole = raw === "" || raw === "~" || raw.endsWith("/");
    const directory = whole ? expanded : dirname(expanded);
    const wanted = whole ? "" : basename(expanded).toLowerCase();
    const searchIn = absolute ? directory : join(this.basePath, directory);
    // 建议里显示的路径沿用用户已经敲出来的写法(~/、./、绝对路径)。
    const shown = (name: string): string => {
      if (raw.endsWith("/")) return raw + name;
      if (!raw.includes("/") && !raw.includes("\\"))
        return raw.startsWith("~") ? `~/${name}` : name;
      if (raw.startsWith("~/")) {
        const parent = dirname(raw.slice(2));
        return `~/${parent === "." ? name : join(parent, name)}`;
      }
      if (raw.startsWith("/")) return dirname(raw) === "/" ? `/${name}` : `${dirname(raw)}/${name}`;
      const joined = join(dirname(raw), name);
      return raw.startsWith("./") && !joined.startsWith("./") ? `./${joined}` : joined;
    };
    try {
      const items: AutocompleteItem[] = [];
      for (const entry of readdirSync(searchIn, { withFileTypes: true })) {
        if (!entry.name.toLowerCase().startsWith(wanted)) continue;
        let isDirectory = entry.isDirectory();
        if (!isDirectory && entry.isSymbolicLink()) {
          try {
            isDirectory = statSync(join(searchIn, entry.name)).isDirectory();
          } catch {
            // 断掉的链接当普通文件。
          }
        }
        const path = forward(shown(entry.name)) + (isDirectory ? "/" : "");
        items.push({
          value: quoted || path.includes(" ") ? `"${path}"` : path,
          label: entry.name + (isDirectory ? "/" : ""),
        });
      }
      const isDir = (item: AutocompleteItem) => item.value.endsWith("/");
      return items.sort(
        (a, b) => Number(isDir(b)) - Number(isDir(a)) || a.label.localeCompare(b.label),
      );
    } catch {
      return [];
    }
  }

  applyCompletion(
    lines: string[],
    cursorLine: number,
    cursorCol: number,
    item: AutocompleteItem,
    prefix: string,
  ): Completion {
    const line = lines[cursorLine] ?? "";
    const head = line.slice(0, cursorCol - prefix.length);
    let tail = line.slice(cursorCol);
    // 建议自带结束引号,光标后又已有一个:只留一个。
    const quoted = prefix.startsWith('"') || prefix.startsWith('@"');
    if (quoted && item.value.endsWith('"') && tail.startsWith('"')) tail = tail.slice(1);
    const next = [...lines];
    const done = (text: string, cursor: number): Completion => {
      next[cursorLine] = text;
      return { lines: next, cursorLine, cursorCol: cursor };
    };
    if (prefix.startsWith("/") && head.trim() === "" && !prefix.slice(1).includes("/"))
      return done(`${head}/${item.value} ${tail}`, head.length + item.value.length + 2);
    const directory = item.label.endsWith("/");
    // 补出的是目录时光标留在结束引号之内,方便接着往下补。
    const inside =
      directory && item.value.endsWith('"') ? item.value.length - 1 : item.value.length;
    if (prefix.startsWith("@")) {
      const space = directory ? "" : " ";
      return done(`${head}${item.value}${space}${tail}`, head.length + inside + space.length);
    }
    return done(head + item.value + tail, head.length + inside);
  }

  /** 行首还在敲命令名时,Tab 补命令,不补文件。 */
  shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
    const before = (lines[cursorLine] ?? "").slice(0, cursorCol).trim();
    return !(before.startsWith("/") && !before.includes(" "));
  }
}
