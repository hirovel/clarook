// 搜索工具与文件补全共用可取消的 rg 遍历;只在此处决定范围与忽略目录。
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "@sinclair/typebox";
import { rgPath } from "@vscode/ripgrep";
import { textResult } from "../../src/tool-result.js";
import { defineTool, described } from "../../src/tools.js";
import { capLineLength } from "./truncate.js";

const SKIP_DIRS = [".git", "node_modules", "dist", "build", ".preview", "sessions"];
const SEARCH_ARGS = [
  // 用户的 ripgrep 配置可以排除文件、改写匹配内容或指定预处理程序,工具的结果不能随它变。
  "--no-config",
  "--hidden",
  "--no-ignore",
  ...SKIP_DIRS.flatMap((dir) => ["--glob", `!${dir}`]),
];

/** rg 给的路径写成相对起点、用 / 分隔的样子。 */
function shownPath(path: string): string {
  const unified = sep === "/" ? path : path.split(sep).join("/");
  return unified.startsWith("./") ? unified.slice(2) : unified;
}

/** 搜索范围里读不了的路径:总数与前几条原因。 */
type Unread = { count: number; examples: string[] };

/** 单个路径读不了时 rg 照常搜完其余文件,只是以 2 退出;错误的正则与 glob 没有系统错误号。 */
const UNREAD_PATH = /^rg: (.+): (.+) \(os error \d+\)$/;

function unreadNote({ count, examples }: Unread, target: string): string {
  if (!count) return "";
  const more = count > examples.length ? `; ${count - examples.length} more` : "";
  return `\n[not ${target}, unreadable: ${examples.join("; ")}${more}]`;
}

/**
 * 读取 rg 的逐行输出;达到搜索边界或收到 Esc 时停止同一个子进程。root 是相对 cwd 的搜索起点,放在 -- 之后:
 * 名为 --pre=sh 的文件不能被 rg 当成选项。起点本身读不了算失败,起点下面有读不了的路径时返回它们。
 */
async function searchLines(
  args: string[],
  root: string,
  cwd: string,
  signal: AbortSignal,
  onLine: (line: string) => boolean,
  /** 手头这一批交完了,下一批还没到。 */
  onPause?: () => void,
): Promise<Unread> {
  if (signal.aborted) throw new Error("search interrupted before starting");
  const child = spawn(rgPath, [...SEARCH_ARGS, ...args, "--", root], {
    cwd,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let stoppedAtLimit = false;
  let interrupted = false;
  const unread: Unread = { count: 0, examples: [] };
  createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
    const [, path, reason] = UNREAD_PATH.exec(line) ?? [];
    if (!path || path === root) stderr = `${stderr}${line}\n`.slice(-4000);
    else if (unread.count++ < 3) unread.examples.push(`${shownPath(path)} (${reason})`);
  });
  const closed = new Promise<number>((done, fail) => {
    child.once("error", fail);
    child.once("close", (code) => done(code ?? 2));
  });
  // 进程起不来(例如目录进不去)时,拒绝发生在下面等它之前;不先接住会成为未处理的拒绝,整个进程退出。
  closed.catch(() => undefined);
  const onAbort = () => {
    interrupted = true;
    child.kill();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    // rg 只用换行分隔结果。readline 还会在单独的回车和 U+2028 处断开,匹配行里有它们时后半截就成了没有路径的一行。
    child.stdout.setEncoding("utf8");
    let rest = "";
    const take = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    reading: for await (const chunk of child.stdout as AsyncIterable<string>) {
      let from = 0;
      for (let at = chunk.indexOf("\n"); at >= 0; at = chunk.indexOf("\n", from)) {
        const line = rest + chunk.slice(from, at);
        rest = "";
        from = at + 1;
        if (!take(line)) {
          stoppedAtLimit = true;
          child.kill();
          break reading;
        }
      }
      rest += chunk.slice(from);
      onPause?.();
    }
    if (rest && !stoppedAtLimit && !take(rest)) stoppedAtLimit = true;
    const code = await closed;
    if (interrupted) throw new Error("search interrupted");
    if (!stoppedAtLimit && code > 1 && (stderr || !unread.count))
      throw new Error(`search failed: ${stderr.trim() || `rg exited with code ${code}`}`);
    return unread;
  } catch (error) {
    child.kill();
    await closed.catch(() => undefined);
    throw error;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * 模型给的模式改成相对搜索起点、用 / 分隔:去掉开头的 ./,落在起点之内的绝对路径去掉起点那一段。
 * 起点上一级的路径不在范围里,报错;返回“没有匹配”会让模型以为没有这样的文件。
 */
function fromRoot(pattern: string, root: string): string {
  const base = `${shownPath(root).replace(/\/$/, "")}/`;
  const path = shownPath(pattern);
  if (path.startsWith("../")) throw outsidePattern(pattern, root);
  return path.startsWith(base) ? path.slice(base.length) : path;
}

/** rg 的模式里不含 / 的在任意层匹配:去掉过起点的要以 / 开头,仍只看写明的那一层。! 开头的是排除。 */
function rgGlob(pattern: string, root: string): string {
  const not = pattern.startsWith("!") ? "!" : "";
  const given = pattern.slice(not.length);
  const path = fromRoot(given, root);
  return `${not}${path.length < given.length && !path.startsWith("/") ? "/" : ""}${path}`;
}

const outsidePattern = (pattern: string, root: string): Error =>
  new Error(
    `the glob pattern ${pattern} is outside ${root}. Write it relative to that directory, or set path to the directory to search.`,
  );

/** 从 { 开始的一组在哪里收尾;没有收尾或组里没有逗号时返回 -1,这样的花括号就是文件名里的字符。 */
function groupEnd(pattern: string, start: number): number {
  let depth = 0;
  let choice = false;
  for (let i = start; i < pattern.length; i++) {
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "," && depth === 1) choice = true;
    else if (pattern[i] === "}" && --depth === 0) return choice ? i : -1;
  }
  return -1;
}

/** 只匹配整个相对路径:** 跨层级,* 留在单层,? 匹配一个字符,{a,b} 任选其一。 */
function globToRegExp(pattern: string): RegExp {
  let re = "";
  /** 还没收尾的几组各在哪里结束。 */
  const ends: number[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    const end = ch === "{" ? groupEnd(pattern, i) : -1;
    if (end > 0) {
      ends.push(end);
      re += "(?:";
      continue;
    }
    if (i === ends.at(-1)) {
      ends.pop();
      re += ")";
      continue;
    }
    if (ch === "," && ends.length) {
      re += "|";
      continue;
    }
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (/[.+^${}()|[\]\\]/.test(ch)) re += `\\${ch}`;
    else re += ch;
  }
  return new RegExp(`^${re}$`);
}

const capLine = capLineLength(500);

/** 只列文件名,排好序;补全与 glob 共享忽略规则和 20000 个文件的扫描边界。limited 按扫描数算,不按 keep 留下的算。 */
export async function listFiles(
  root: string,
  signal: AbortSignal,
  keep: (path: string) => boolean = () => true,
): Promise<{ paths: string[]; limited: boolean; unread: Unread }> {
  if (!existsSync(root)) return { paths: [], limited: false, unread: { count: 0, examples: [] } };
  const rootIsFile = statSync(root).isFile();
  // rg 边走边给,等下一批的空当里先把手头的排好,全部到齐后只剩合并几段。
  const sorted: string[][] = [];
  let batch: string[] = [];
  let scanned = 0;
  let limited = false;
  const unread = await searchLines(
    ["--files"],
    rootIsFile ? basename(root) : ".",
    rootIsFile ? dirname(root) : root,
    signal,
    (line) => {
      if (scanned >= 20000) {
        limited = true;
        return false;
      }
      scanned++;
      const path = shownPath(line);
      if (keep(path)) batch.push(path);
      return true;
    },
    () => {
      sorted.push(batch.sort());
      batch = [];
    },
  );
  return { paths: sorted.concat(batch).flat().sort(), limited, unread };
}

export function createGrepTool(opts: { maxResults?: number; cwd?: string } = {}) {
  const directory = resolve(opts.cwd ?? process.cwd());
  const maxResults = opts.maxResults ?? 200;
  return defineTool({
    name: "grep",
    ...described({
      core:
        "Search file contents by regular expression; returns path:line:content, at most 200 results, lines cut to 500 characters. " +
        "Skips .git, node_modules and build output.",
      guidance:
        "Use it to locate text, then read for context. For match counts, context lines or advanced searches, use rg in bash.",
    }),
    parameters: Type.Object({
      pattern: Type.String({ description: "regular expression (ripgrep syntax)" }),
      path: Type.Optional(
        Type.String({ description: "directory or file to search, default current directory" }),
      ),
      glob: Type.Optional(
        Type.String({ description: "only search matching file names, e.g. *.ts or src/**/*.ts" }),
      ),
      ignoreCase: Type.Optional(Type.Boolean({ description: "case-insensitive" })),
    }),
    concurrency: "parallel",
    async execute(args, ctx) {
      const root = resolve(directory, args.path ?? ".");
      const rootIsFile = statSync(root).isFile();
      // 用户提供的路径保留在结果中,可直接交给 read。
      const given = (args.path ?? ".").split(sep).join("/").replace(/\/+$/, "");
      const base = rootIsFile || given === "." || given === "" ? "" : given;
      const shown: string[] = [];
      let more = false;
      const unread = await searchLines(
        [
          "--line-number",
          "--with-filename",
          "--null",
          "--no-heading",
          "--color",
          "never",
          ...(args.ignoreCase ? ["--ignore-case"] : []),
          // 模型给的值都不能被 rg 读成选项:值用 = 连在选项上。
          ...(args.glob ? [`--glob=${rgGlob(args.glob, rootIsFile ? dirname(root) : root)}`] : []),
          `--regexp=${args.pattern}`,
        ],
        rootIsFile ? basename(root) : ".",
        rootIsFile ? dirname(root) : root,
        ctx.signal,
        (line) => {
          const boundary = line.indexOf("\0");
          if (boundary < 0) throw new Error("search returned a result without a file path");
          const file = shownPath(line.slice(0, boundary));
          const path = rootIsFile ? given : base ? `${base}/${file}` : file;
          const result = `${path}:${line.slice(boundary + 1)}`;
          ctx.output?.write(`${result}\n`);
          if (shown.length < maxResults) shown.push(capLine(result));
          else {
            more = true;
            return false;
          }
          return true;
        },
      );
      const note = unreadNote(unread, "searched");
      if (shown.length === 0) return textResult(`(no matches)${note}`);
      return textResult(
        shown.join("\n") +
          (more ? `\n[showing first ${maxResults} results; more exist; narrow the search]` : "") +
          note,
      );
    },
  });
}

export function createGlobTool(cwd = process.cwd()) {
  const directory = resolve(cwd);
  return defineTool({
    name: "glob",
    ...described({
      core: "List files matching a glob pattern, e.g. src/**/*.ts; returns relative paths, at most 500 in the preview, with a saved scanned-match list when more match. Skips .git, node_modules and build output.",
      guidance:
        "Use it to find files by name; use grep for contents. For advanced file queries, use rg in bash.",
    }),
    parameters: Type.Object({
      pattern: Type.String({
        description: "glob pattern: ** any depth, * one segment, ? one character",
      }),
      path: Type.Optional(
        Type.String({ description: "starting directory, default current directory" }),
      ),
    }),
    concurrency: "parallel",
    async execute(args, ctx) {
      const root = resolve(directory, args.path ?? ".");
      // 目录不存在时与 grep、read 一样报错,不说成没有匹配。
      const base = statSync(root).isFile() ? dirname(root) : root;
      const pattern = fromRoot(args.pattern, base);
      if (isAbsolute(pattern)) throw outsidePattern(args.pattern, base);
      const re = globToRegExp(pattern);
      const {
        paths: files,
        limited: scanLimited,
        unread,
      } = await listFiles(root, ctx.signal, (path) => re.test(path));
      const note = unreadNote(unread, "listed");
      if (files.length === 0)
        return textResult(
          (scanLimited ? "(no matches in first 20000 files; scan incomplete)" : "(no matches)") +
            note,
        );
      const shown = files.slice(0, 500);
      if (files.length > 500) ctx.output?.write(files.join("\n"));
      const saved = ctx.output?.path
        ? ctx.output.ref.missingFrom === undefined
          ? `; recorded ${files.length} scanned matches: ${ctx.output.path}`
          : `; recording incomplete from byte ${ctx.output.ref.missingFrom}: ${ctx.output.path}`
        : "; narrow the pattern to see more";
      return textResult(
        shown.join("\n") +
          (files.length > 500
            ? `\n[showing first 500 of ${files.length} scanned matches${saved}]`
            : "") +
          (scanLimited ? "\n[scan stopped at 20000 files; results may be incomplete]" : "") +
          note,
      );
    },
  });
}

export const globTool = createGlobTool();
