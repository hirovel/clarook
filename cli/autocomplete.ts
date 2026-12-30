import { statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { listFiles } from "./tools/search.js";
import {
  type AutocompleteProvider,
  CombinedAutocompleteProvider,
  type SlashCommand,
} from "./ui/index.js";
import { BEFORE_AT } from "./ui/text.js";

/** 名字与输入有多近:整名(可不写扩展名)、名字开头、名字中间,最后才是只有上级目录里有。 */
function closeness(path: string, query: string): number | undefined {
  if (!path.includes(query)) return undefined;
  const name = path.replace(/\/$/, "").split("/").at(-1) ?? "";
  if (name === query || name.startsWith(`${query}.`)) return 0;
  return name.startsWith(query) ? 1 : name.includes(query) ? 2 : 3;
}

const FILE_PREFIX = new RegExp(`${BEFORE_AT}(@(?:"[^"]*|'[^']*|[^\\s@"'\`<>]*))$`, "u");

/** @ 只查文件名;命令和普通路径仍使用编辑器的公开补全接口。 */
export function createAutocompleteProvider(
  commands: SlashCommand[],
  cwd: string,
): AutocompleteProvider {
  const ordinary = new CombinedAutocompleteProvider(commands, cwd);
  return {
    async getSuggestions(lines, cursorLine, cursorCol, options) {
      const beforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
      const prefix = FILE_PREFIX.exec(beforeCursor)?.[1];
      if (!prefix) {
        const commandName = /^\/([^ ]+) /.exec(beforeCursor)?.[1];
        // 编辑器把参数Tab当作强制文件补全;提供回调的命令仍须遵守参数回调的空结果。
        const commandArguments =
          commandName !== undefined &&
          commands.some(
            (command) =>
              command.name === commandName && command.getArgumentCompletions !== undefined,
          );
        if (!commandArguments)
          return ordinary.getSuggestions(lines, cursorLine, cursorCol, options);
        if (options.signal.aborted) return null;
        // 参数回调没有signal合同;停止本地等待,让编辑器可继续处理后续查询。
        let cancel = () => {};
        const cancelled = new Promise<null>((resolve) => {
          cancel = () => resolve(null);
        });
        options.signal.addEventListener("abort", cancel, { once: true });
        try {
          return await Promise.race([
            ordinary.getSuggestions(lines, cursorLine, cursorCol, { ...options, force: false }),
            cancelled,
          ]);
        } finally {
          options.signal.removeEventListener("abort", cancel);
        }
      }
      try {
        const quote = prefix[1] === '"' || prefix[1] === "'" ? prefix[1] : "";
        const raw = prefix.slice(quote ? 2 : 1);
        const slash = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf(sep));
        const base = raw.slice(0, slash + 1);
        const query = raw.slice(slash + 1).toLowerCase();
        const root = resolve(cwd, base);
        if (!statSync(root).isDirectory()) return null;
        const { paths } = await listFiles(root, options.signal);
        if (options.signal.aborted) return null;
        const entries = new Set(paths);
        for (const path of paths) {
          for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) {
            entries.add(path.slice(0, i + 1));
          }
        }
        const folder = (path: string) => Number(path.endsWith("/"));
        const items = [...entries]
          .flatMap((path) => {
            const rank = closeness(path.toLowerCase(), query);
            return rank === undefined ? [] : [{ path, rank, depth: path.split("/").length }];
          })
          .sort(
            query
              ? (a, b) =>
                  a.rank - b.rank ||
                  a.depth - folder(a.path) - (b.depth - folder(b.path)) ||
                  a.path.length - b.path.length ||
                  a.path.localeCompare(b.path)
              : (a, b) => folder(b.path) - folder(a.path) || a.path.localeCompare(b.path),
          )
          .slice(0, 100)
          .flatMap(({ path }) => {
            const shown = base + path;
            let delimiter = quote || (/[\s@"'`<>]/.test(shown) ? '"' : "");
            if (delimiter && shown.includes(delimiter)) delimiter = delimiter === '"' ? "'" : '"';
            // 现有附件语法不支持转义;无法用一对引号表达的名字不提供错误候选。
            if ((delimiter && shown.includes(delimiter)) || /[\r\n]/.test(shown)) return [];
            return [{ value: `@${delimiter}${shown}${delimiter}`, label: path }];
          });
        return items.length ? { items, prefix } : null;
      } catch {
        return null;
      }
    },
    applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
      if (!prefix.startsWith("@")) {
        return ordinary.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
      }
      const line = lines[cursorLine] ?? "";
      const before = line.slice(0, cursorCol - prefix.length);
      const after = line.slice(cursorCol);
      const quote = prefix[1] === '"' || prefix[1] === "'" ? prefix[1] : "";
      const rest = quote && after.startsWith(quote) ? after.slice(1) : after;
      const directory = item.label.endsWith("/");
      const suffix = directory ? "" : " ";
      const completed = [...lines];
      completed[cursorLine] = before + item.value + suffix + rest;
      const quotedDirectory = directory && /["']$/.test(item.value);
      return {
        lines: completed,
        cursorLine,
        cursorCol: before.length + item.value.length + suffix.length - (quotedDirectory ? 1 : 0),
      };
    },
    shouldTriggerFileCompletion: ordinary.shouldTriggerFileCompletion.bind(ordinary),
  };
}
