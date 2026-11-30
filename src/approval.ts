// 审批策略:每个工具调用执行前,先由规则给出 allow / ask / deny 三种裁决;ask 才轮到人。
// 规则是纯数据(配置或会话中 /approve 加的),裁决是纯函数,理由随裁决一起给出,界面照抄,不另起解释。
// 内核不认识"危险命令":它只按规则匹配。哪些命令危险是用户的知识,写进 deny 规则。
// 唯一的内置判断是一张窄的只读命令表(readOnlyShell),只用来省去询问,deny 规则仍在它前面。
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { ToolCall } from "./events.js";
import type { ApproveOrigin, ApprovePolicy } from "./loop.js";

export type ApprovalConfig = {
  /** 没有规则命中时:ask(缺省)= 问人;allow = 放行。 */
  default?: "allow" | "ask";
  /** 放行规则:`工具名` 或 `工具名:模式`。模式对 bash 匹配整条命令,对路径类工具匹配相对 cwd 的路径。 */
  allow?: string[];
  /** 拒绝规则,优先于一切:命中即以"策略拒绝"回喂模型,不问人。 */
  deny?: string[];
  /** 路径类工具指向 cwd 之外时:ask(缺省)= 就算 allow 规则命中也问;allow = 照规则;deny = 直接拒。 */
  outsideCwd?: "ask" | "allow" | "deny";
};

/** 审批模式:all 不问;ask 每个调用都问;policy 按规则;readonly 只放行只读工具与只读命令,其余直接拒。 */
export const APPROVE_MODES = ["all", "ask", "policy", "readonly"] as const;
export type ApproveMode = (typeof APPROVE_MODES)[number];

export function isApproveMode(value: string): value is ApproveMode {
  return (APPROVE_MODES as readonly string[]).includes(value);
}

/**
 * 只读工具:执行后磁盘、网络与外部进程都不变。skill 只返回技能正文;tool_search 只在会话日志里登记要加载的工具。
 * task 不在内:子的审批可由 subagents.approval = allow 绕开父的审批;remember 写跨会话记忆文件。
 */
export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "glob", "skill", "tool_search"];

/** 内置缺省:只读工具、子 agent 与记忆放行,其余问人,cwd 之外必问。 */
export const DEFAULT_APPROVAL: ApprovalConfig = {
  default: "ask",
  allow: [...READ_ONLY_TOOLS, "task", "remember"],
  deny: [],
  outsideCwd: "ask",
};

export type Verdict = { verdict: "allow" | "ask" | "deny"; reason: string };

/** 审批的返回:true / false 保持兼容;对象形态可带理由,理由原样进工具结果。 */
export type ApproveDecision = boolean | { allowed: boolean; reason?: string };

/** 路径类工具的路径参数名。 */
const PATH_TOOLS = new Set(["read", "write", "edit", "glob", "grep"]);

/** 规则模式匹配的对象:bash 是整条命令;路径类工具是路径;其它工具没有模式,只按名匹配。 */
export function subjectOf(call: ToolCall): string | undefined {
  const a = (call.args ?? {}) as Record<string, unknown>;
  if (call.name === "bash") return typeof a.command === "string" ? a.command : undefined;
  if (call.name === "fetch") return typeof a.url === "string" ? a.url : undefined;
  // 带命名空间的工具:prefix__group__name → "group:name",规则写 prefix:group:name*,如 mcp:github:get_*。
  const ns = namespaceOf(call.name);
  if (ns) {
    const rest = call.name.slice(ns.length + 2);
    const i = rest.indexOf("__");
    return i < 0 ? rest : `${rest.slice(0, i)}:${rest.slice(i + 2)}`;
  }
  if (PATH_TOOLS.has(call.name)) return typeof a.path === "string" ? a.path : ".";
  return undefined;
}

/** 工具名的命名空间:双下划线之前的第一段(mcp__github__get_issue → mcp);没有双下划线就没有。 */
function namespaceOf(toolName: string): string | undefined {
  const i = toolName.indexOf("__");
  return i > 0 ? toolName.slice(0, i) : undefined;
}

/** 通配符 → 正则:`*` 任意长度(含空格与斜杠),`?` 单字符。命令与路径共用,路径不做分段语义,够用且好解释。 */
function wildcard(pattern: string): RegExp {
  let re = "";
  for (const ch of pattern) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else if (/[.+^${}()|[\]\\/]/.test(ch)) re += `\\${ch}`;
    else re += ch;
  }
  return new RegExp(`^${re}$`, "s");
}

/**
 * 规则匹配。路径类工具按实际落到的文件匹配:符号链接解析到真实路径,src/link → ../.git 不能借 src/** 获准。
 * deny 规则(deny = true)另外认字面路径:规则写的 .env 本身是链接时照样拦下。
 */
export function ruleMatches(rule: string, call: ToolCall, cwd: string, deny = false): boolean {
  const i = rule.indexOf(":");
  const name = i < 0 ? rule : rule.slice(0, i);
  const byNamespace = namespaceOf(call.name) === name;
  if (name !== call.name && name !== "*" && !byNamespace) return false;
  if (i < 0) return true;
  const pattern = rule.slice(i + 1);
  const subject = subjectOf(call);
  if (subject === undefined) return false;
  const matches = wildcard(pattern);
  // 只授权实际解析后的目标;原始 src/../x 不能借 src/** 的文字前缀获准。
  if (PATH_TOOLS.has(call.name)) {
    const real = pathTarget(cwd, subject);
    const candidates = [real.rel, real.abs];
    if (deny) {
      const lexical = resolve(cwd, subject);
      candidates.push(relative(cwd, lexical) || ".", lexical);
    }
    return candidates.some((path) => matches.test(path.split(sep).join("/")));
  }
  return matches.test(subject);
}

/**
 * 路径的真实位置,按内核的方式逐个组件解析:先跟随符号链接,再应用 `..`,`link/..` 是链接目标的上一级。
 * 不存在的尾部从最近的已存在祖先照原样接上,还没建的新文件也能判断;断链(写入会顺着它建出目标)按链接目标继续解析。
 */
export function realPath(path: string): string {
  const full = isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`;
  const split = (p: string) => p.split(sep === "\\" ? /[\\/]+/ : /\/+/);
  let head = parse(full).root;
  const queue = split(full.slice(head.length));
  const rest: string[] = [];
  // 链接跳数上限与常见系统的 ELOOP 上限同量级;超出按字面路径,打开时同样会失败。
  for (let hops = 0; queue.length > 0; ) {
    const part = queue.shift() as string;
    if (part === "" || part === ".") continue;
    if (rest.length > 0) {
      rest.push(part);
      continue;
    }
    // head 已是不含链接的真实路径,它的上一级就是内核看到的 `..`。
    if (part === "..") {
      head = dirname(head);
      continue;
    }
    const next = join(head, part);
    try {
      head = realpathSync(next);
      continue;
    } catch {}
    let link: string | undefined;
    try {
      if (lstatSync(next).isSymbolicLink()) link = readlinkSync(next);
    } catch {}
    if (link === undefined) rest.push(part);
    else if (++hops > 40) return resolve(path);
    else {
      if (isAbsolute(link)) head = parse(link).root;
      queue.unshift(...split(link.slice(isAbsolute(link) ? head.length : 0)));
    }
  }
  return join(head, ...rest);
}

/** 真实路径 path 是否落在真实目录 root 之外。 */
function outsideOf(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * 路径参数相对 cwd 的真实位置,两边都取真实路径再比较。落在 cwd 之内时 abs 仍按用户写的 cwd 拼出,
 * cwd 本身经过链接(如 macOS 的 /tmp)时绝对路径规则的含义不变。路径类工具打开前先按字面折叠 `..`,
 * bash 交给内核先跟随链接;两种解析有一种落在 cwd 之外就算之外。
 */
function pathTarget(cwd: string, subject: string): { rel: string; abs: string; outside: boolean } {
  const root = realPath(resolve(cwd));
  const real = realPath(resolve(cwd, subject));
  const kernel = /(^|[\\/])\.\.([\\/]|$)/.test(subject)
    ? realPath(isAbsolute(subject) ? subject : `${resolve(cwd)}${sep}${subject}`)
    : real;
  const outside = outsideOf(root, real) || outsideOf(root, kernel);
  const rel = relative(root, real);
  return { rel: rel || ".", abs: outsideOf(root, real) ? real : resolve(cwd, rel), outside };
}

/**
 * 改变命令结构或在运行时拼出新命令的 shell 记号:分隔、管道、后台、重定向、命令与进程替换、换行(含反斜杠续行)、
 * 一切 `$`(参数展开的 ${x@P}、下标与 $[…] 算术都能在运行时执行命令替换)、括号(子 shell 与 zsh 的 glob 限定符)。
 * 引号里的也算,宁可多问。~user、花括号展开不执行代码,不拦;历史展开 ! 在非交互 shell 里不生效。
 */
const SHELL_CONTROL = /[;&|<>`\n\r$()]/;

/**
 * 不给前缀的首词:包装器、shell、解释器,以及参数本身就能执行或写任意东西的命令。
 * 对它们说"按前缀放行"等于放行任意命令,标签上的 `find *` 看起来却像只读。比较时去掉路径、.exe 与版本号。
 */
const UNSAFE_FIRST_WORDS = new Set([
  ...["env", "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "busybox"],
  ...["python", "node", "nodejs", "deno", "perl", "ruby", "php", "lua", "luajit", "osascript"],
  ...["sudo", "doas", "su", "pkexec", "runuser", "xargs", "timeout", "time", "nice", "nohup"],
  ...["ionice", "stdbuf", "setsid", "flock", "taskset", "chrt", "strace", "unshare", "chroot"],
  ...["eval", "exec", "command", "builtin", "source", ".", "trap", "enable", "mapfile"],
  ...["readarray", "coproc", "fc", "find", "sed", "awk", "gawk", "mawk", "nawk", "tee", "dd"],
  ...["ssh", "scp", "rsync", "watch", "parallel", "npx", "pnpx", "bunx", "uvx", "pipx"],
  ...["make", "just", "curl", "wget", "rm", "mv", "cp", "chmod", "chown", "ln", "kill", "tar"],
  ...["unzip", "git-shell", "powershell", "pwsh", "cmd", "vi", "vim", "nvim", "ex", "emacs"],
  ...["open", "xdg-open"],
]);

/** 首词只是入口、第二个词才是动作的命令;前缀取到子命令,git status 不等于放行全部 git。 */
const SUBCOMMAND_TOOLS = new Set([
  "git",
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "cargo",
  "go",
  "docker",
  "kubectl",
  "gh",
]);

const PACKAGE_RUNNER_REFUSED = [
  ...["exec", "x", "dlx", "create", "init", "publish", "login", "config", "pkg"],
  ...["explore", "node"],
];
const CONTAINER_REFUSED = ["run", "exec", "cp", "apply", "delete", "rm", "build", "push", "login"];

/** 这些子命令能执行、改写或外发任意东西,不给前缀。 */
const UNSAFE_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  npm: new Set(PACKAGE_RUNNER_REFUSED),
  pnpm: new Set(PACKAGE_RUNNER_REFUSED),
  yarn: new Set(PACKAGE_RUNNER_REFUSED),
  bun: new Set(PACKAGE_RUNNER_REFUSED),
  docker: new Set(CONTAINER_REFUSED),
  kubectl: new Set(CONTAINER_REFUSED),
  gh: new Set(["api", "auth", "secret"]),
  go: new Set(["run", "generate"]),
  cargo: new Set(["install"]),
  git: new Set([
    ...["config", "push", "reset", "clean", "checkout", "restore", "rebase", "filter-branch"],
    ...["gc", "prune", "submodule", "worktree", "bisect", "difftool", "mergetool", "remote"],
    ...["credential", "daemon", "upload-pack", "receive-pack", "archive", "bundle", "am"],
    ...["apply", "fetch", "pull", "clone"],
  ]),
};

/** 第二个词只是分组、第三个词才是动作的子命令:npm run build *,gh repo view *。 */
const SCRIPT_RUN = new Set(["run", "run-script", "rum", "urn"]);
const GROUP_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  npm: SCRIPT_RUN,
  pnpm: SCRIPT_RUN,
  yarn: SCRIPT_RUN,
  bun: SCRIPT_RUN,
  gh: new Set(["repo"]),
};
const UNSAFE_GROUP_ACTIONS: Record<string, ReadonlySet<string>> = {
  "gh repo": new Set(["delete"]),
};

/** 子命令、脚本名一类的普通词:字母开头,不含路径与 shell 记号。 */
const PLAIN_WORD = /^[a-z][\w:.-]*$/i;

/** 首词去掉目录、.exe 与结尾版本号后的名字:/usr/bin/python3.12 → python。 */
function commandName(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word;
  const name = base.toLowerCase().replace(/\.exe$/, "");
  return name === "." ? name : name.replace(/[\d.]+$/, "") || name;
}

/**
 * 审批提示"按前缀放行"用的会话规则:`bash:git status *`。命令带 shell 控制记号、首词不是普通命令名
 * (环境变量赋值、引号、变量)、首词是包装器或解释器、多用途命令后面不是安全的子命令时不给,返回 undefined。
 */
export function bashPrefixRule(command: string): string | undefined {
  const text = command.trim();
  if (!text || SHELL_CONTROL.test(text)) return undefined;
  const [first, second, third] = text.split(/\s+/);
  if (!first || !/^[\w./+-]+$/.test(first)) return undefined;
  const name = commandName(first);
  if (UNSAFE_FIRST_WORDS.has(name)) return undefined;
  // /usr/bin/git 与 git 同等对待,查表用去掉目录后的名字,规则文字照写原词。
  if (!SUBCOMMAND_TOOLS.has(name)) return `bash:${first} *`;
  // git -C . push 之类先写选项的形式没有可靠的子命令,不给前缀,免得退化成放行全部 git。
  if (!second || !PLAIN_WORD.test(second) || UNSAFE_SUBCOMMANDS[name]?.has(second))
    return undefined;
  // bun foo.ts 直接执行文件,不算子命令。
  if (name === "bun" && /[./]/.test(second)) return undefined;
  if (!GROUP_SUBCOMMANDS[name]?.has(second)) return `bash:${first} ${second} *`;
  if (!third || !PLAIN_WORD.test(third) || UNSAFE_GROUP_ACTIONS[`${name} ${second}`]?.has(third))
    return undefined;
  return `bash:${first} ${second} ${third} *`;
}

/** 规则是否正是审批提示会给的前缀形态;按项目保存的规则只用这一种,手写的宽规则归 approval.allow。 */
export function isBashPrefixRule(rule: string): boolean {
  if (!rule.startsWith("bash:") || !rule.endsWith(" *")) return false;
  return bashPrefixRule(`${rule.slice("bash:".length, -2)} x`) === rule;
}

/** 能写文件或执行程序的选项(git 接受长选项的无歧义缩写,所以也认前缀,如 --outp=)。 */
const WRITING_LONG_OPTIONS = ["output", "exec", "ext-diff", "upload-pack", "receive-pack"];
const GIT_WRITING_LONG_OPTIONS = [...WRITING_LONG_OPTIONS, "open-files-in-pager"];

/** 这条命令带不带写文件或执行程序的选项;记住的前缀规则遇到它们照常询问。 */
function writingOption(words: readonly string[]): boolean {
  const git = commandName(words[0] ?? "") === "git";
  const longs = git ? GIT_WRITING_LONG_OPTIONS : WRITING_LONG_OPTIONS;
  return words.slice(1).some((raw) => {
    // shell 会去掉引号与反斜杠:"--output"=x 与 --out\put=x 都是 --output=x。
    const word = raw.replace(/["'\\]/g, "");
    if (git && (word === "-o" || word === "-c" || word.startsWith("-O"))) return true;
    if (word === "--pre" || word.startsWith("--pre=")) return true;
    if (!word.startsWith("--")) return false;
    const option = word.slice(2).split("=")[0] ?? "";
    // 以 output 开头、只改输出格式的选项(cut --output-delimiter、git --output-indicator-new)不写文件。
    if (/^output-(delimiter|indicator-(new|old|context))$/.test(option)) return false;
    return longs.some(
      (name) => option.startsWith(name) || (option.length >= 3 && name.startsWith(option)),
    );
  });
}

/**
 * 会话放行规则的匹配(审批提示里选"本会话放行"或"本项目总是放行"得到的规则)。bash 模式额外拒绝带 shell 控制记号
 * 与写文件、执行程序选项的命令,前缀规则因此放不过 `git status; rm -rf x` 与 `git diff --output=x`;
 * 词间的连续空格与制表符按一个空格比较;行尾 " *" 也认裸命令。配置与 /set approve allow 写的规则走 ruleMatches,含义不变。
 */
export function sessionRuleMatches(rule: string, call: ToolCall, cwd: string): boolean {
  if (call.name !== "bash" || !rule.startsWith("bash:")) return ruleMatches(rule, call, cwd);
  const raw = subjectOf(call)?.trim();
  if (raw === undefined || SHELL_CONTROL.test(raw)) return false;
  const words = raw.split(/[ \t]+/);
  if (writingOption(words)) return false;
  // 参数按路径解析,落在 cwd 之外就问;~、花括号与反斜杠会展开成看不见的路径,解析不了也问。
  // 通配与只读命令过同一道检查(globsSafe),展开结果看不见,不能借通配绕过路径检查。
  const globbed: string[] = [];
  const lexed = lexShell(raw, globbed);
  if (lexed?.length !== 1 || !globsSafe(lexed, globbed, cwd)) return false;
  if (!argumentsInside(lexed[0] ?? [], cwd)) return false;
  if (!optionsReadOnly(lexed[0]?.[0] ?? "", (lexed[0] ?? []).slice(1))) return false;
  const command = words.join(" ");
  const pattern = rule.slice("bash:".length);
  return (
    wildcard(pattern).test(command) || (pattern.endsWith(" *") && command === pattern.slice(0, -2))
  );
}

/** 引号外的 `*`、`?` 只在这些选项词里放过:展开结果只能是同一个选项形式,变不成路径或别的选项。 */
const GLOB_OPTION = /^--(include|exclude|exclude-dir|glob)=/;

/**
 * 只读管道的词法:只认裸词、单引号串、不含 `$` 反引号反斜杠的双引号串;引号外只认 `| && || ;` 分隔与单独的 2>/dev/null。
 * 其余引号外的 shell 记号(重定向、后台、替换、花括号、词首的 ~ 与 #、换行)一律不可分析,返回 undefined。
 * 引号外的路径通配 `*` `?` 收进 globbed,由 globsSafe 核对;`[` `]` 不收。
 */
function lexShell(text: string, globbed: string[]): string[][] | undefined {
  const segments: string[][] = [[]];
  let word: string | undefined;
  let wild = false;
  const flush = () => {
    if (word !== undefined) segments[segments.length - 1]?.push(word);
    if (word !== undefined && wild) globbed.push(word);
    word = undefined;
    wild = false;
  };
  for (let i = 0; i < text.length; ) {
    const ch = text[i] as string;
    const rest = text.slice(i);
    if (ch === " " || ch === "\t") {
      flush();
      i++;
    } else if (ch === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) return undefined;
      word = (word ?? "") + text.slice(i + 1, close);
      i = close + 1;
    } else if (ch === '"') {
      // 双引号里反斜杠只在 $ ` " \ 与换行之前有转义作用:\" 与 \\ 取后一个字符,
      // 其余(如正则的 \|)是字面的两个字符。任何 $ 与反引号(转义与否)都不分析。
      let body = "";
      let k = i + 1;
      for (; k < text.length && text[k] !== '"'; k++) {
        const c = text[k] as string;
        const next = text[k + 1];
        if (c === "$" || c === "`") return undefined;
        if (c !== "\\") body += c;
        else if (next === '"' || next === "\\") body += text[++k];
        else if (next === undefined || /[$`\n]/.test(next)) return undefined;
        else body += c;
      }
      if (k >= text.length) return undefined;
      word = (word ?? "") + body;
      i = k + 1;
    } else if (/^(\|\||&&|\||;)/.test(rest)) {
      flush();
      if (segments[segments.length - 1]?.length === 0) return undefined;
      segments.push([]);
      i += rest[1] === ch && ch !== ";" ? 2 : 1;
    } else if (word === undefined && /^2>\/dev\/null(?=[ \t|;&]|$)/.test(rest)) {
      i += "2>/dev/null".length;
    } else if (/[*?]/.test(ch) && GLOB_OPTION.test(word ?? "")) {
      word = (word ?? "") + ch;
      i++;
    } else if (/[*?]/.test(ch) && !word?.startsWith("-")) {
      // 路径通配:先收下,由 globInside 核对它展开不出链接或以 - 开头的名字。
      word = (word ?? "") + ch;
      wild = true;
      i++;
    } else if (
      /[<>&()$`\\{}*?[\]\n\r]/.test(ch) ||
      (ch === "#" && word === undefined) ||
      (ch === "~" && (word === undefined || /[=:]$/.test(word)))
    ) {
      return undefined;
    } else {
      word = (word ?? "") + ch;
      i++;
    }
  }
  flush();
  return segments[segments.length - 1]?.length ? segments : undefined;
}

/**
 * 参数是否都落在 cwd 之内(按真实路径)。每个词先整体当路径解析(`--` 之后的词、名为 -ab 的链接都是文件名);
 * 选项词再检查值:`--x=值` 的值,合并短选项里任何一个字母之后的部分(-nf/etc/x 的值从 f 之后开始)。
 * grep 的模式串因此也被检查,写成 /etc 会多问一次,误差偏向安全一侧。首词是程序名,不算。
 */
function argumentsInside(words: readonly string[], cwd: string): boolean {
  const outside = (path: string) => path !== "" && pathTarget(cwd, path).outside;
  const end = words.indexOf("--", 1);
  return words.slice(1).every((w, i) => {
    if (outside(w)) return false;
    if (!w.startsWith("-") || (end > 0 && i + 1 > end)) return true;
    if (w.startsWith("--")) return !w.includes("=") || !outside(w.slice(w.indexOf("=") + 1));
    for (let k = 2; k < w.length; k++) if (outside(w.slice(k))) return false;
    return true;
  });
}

/**
 * 内置只读命令与各自不能带的选项:short 是单字母选项(合并写法里出现就算),long 是长选项(认缩写);
 * file 是取文件作值的字母,合并在别的字母后面(-nf…)时值的边界靠猜,直接问。
 * git 不在表里,只在受信项目里按 GIT_READ 另判;awk、less、xargs、tee 等能执行或写文件的命令不收。
 * grep -R、rg -L、find -L、ls -L/-H 跟随链接,diff -r 递归时也跟随链接,会读到 cwd 之外;--files0-from 从文件里读出要打开的路径,
 * 那些路径不经检查;file -C 写编译后的魔数文件;tail -f 一直等新内容,挂到工具超时。
 */
const READ_ONLY_COMMANDS: Record<string, { short?: string; long?: string[]; file?: string }> = {
  ...Object.fromEntries(
    "cat head pwd echo stat nl cut tr which uniq find sed".split(" ").map((n) => [n, {}]),
  ),
  tail: { short: "fF", long: ["follow", "retry"] },
  ls: { short: "LH", long: ["dereference-command-line-symlink-to-dir"] },
  grep: { short: "R", long: ["dereference-recursive"], file: "f" },
  rg: { short: "zL", long: ["pre", "hostname-bin", "search-zip", "follow"], file: "f" },
  sort: { short: "oT", long: ["output", "compress-program", "temporary-directory", "files0-from"] },
  wc: { long: ["files0-from"] },
  diff: { short: "r", long: ["recursive", "from-file", "to-file"], file: "X" },
  file: { short: "mfC", long: ["magic-file", "files-from", "compile"] },
};
const FIND_REFUSED = new Set(
  "-exec -execdir -ok -okdir -delete -fls -fprint -fprint0 -fprintf -files0-from -L -follow".split(
    " ",
  ),
);

/** 操作数:`--` 之前不以 - 开头的词(单独的 - 也算),加上 `--` 之后的全部词。 */
function operands(args: readonly string[]): string[] {
  const end = args.indexOf("--");
  const before = end < 0 ? args : args.slice(0, end);
  const after = end < 0 ? [] : args.slice(end + 1);
  return [...before.filter((w) => w === "-" || !w.startsWith("-")), ...after];
}

function isDirectory(cwd: string, path: string): boolean {
  try {
    return statSync(isAbsolute(path) ? path : `${cwd}${sep}${path}`).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 一段命令是否只读:首词是表里的裸名,选项不在黑名单。sed 只认 `sed -n <N|M,N>p [file]`;uniq 第二个操作数是输出文件;
 * diff 比较目录时会打开目录里的文件(含指向外面的链接);环境里的 RIPGREP_CONFIG_PATH 能给 rg 加上 --pre。
 */
function readOnlySegment(words: readonly string[], cwd: string): boolean {
  const name = words[0] ?? "";
  const rules = Object.hasOwn(READ_ONLY_COMMANDS, name) ? READ_ONLY_COMMANDS[name] : undefined;
  if (!rules || writingOption(words)) return false;
  const args = words.slice(1);
  if (name === "sed")
    return (
      args[0] === "-n" &&
      /^(\d+,)?\d+p$/.test(args[1] ?? "") &&
      args.length <= 3 &&
      !args[2]?.startsWith("-")
    );
  if (name === "uniq" && operands(args).length > 1) return false;
  if (name === "diff" && operands(args).some((w) => isDirectory(cwd, w))) return false;
  if (name === "rg" && process.env.RIPGREP_CONFIG_PATH !== undefined) return false;
  return optionsReadOnly(name, args);
}

/** 表里的命令是否没有带黑名单选项;记住的前缀规则也过这一道,`grep *` 放不过跟随链接的 `grep -R`。 */
function optionsReadOnly(name: string, args: readonly string[]): boolean {
  const rules = Object.hasOwn(READ_ONLY_COMMANDS, name) ? READ_ONLY_COMMANDS[name] : undefined;
  if (!rules) return true;
  if (name === "find") return !args.some((w) => FIND_REFUSED.has(w) || /^-[HLP]*L/.test(w));
  return args.every((w) => {
    if (w.startsWith("--")) {
      const option = w.slice(2).split("=")[0] ?? "";
      return !option || !rules.long?.some((long) => long.startsWith(option));
    }
    if (!w.startsWith("-")) return true;
    if ([...w.slice(2)].some((ch) => rules.file?.includes(ch))) return false;
    return ![...w.slice(1)].some((ch) => rules.short?.includes(ch));
  });
}

/** bash 的内置命令,不经 PATH 查找。 */
const SHELL_BUILTINS = new Set(["echo", "pwd"]);

/**
 * 程序是否来自仓库之外:按 bash 的查找顺序走 PATH,第一个可执行的普通文件决定结果。经由相对或空条目
 * (空条目即当前目录)命中、真实路径落在 cwd 之内、找不到,都不算。命中之前没有同名文件的条目不影响结果:
 * bash -c 不读登录配置,只读管道不认 cd,查找时的当前目录就是 cwd,每次调用起新 bash,没有过期的 hash 表。
 * Windows 上的 bash(Git Bash、MSYS)会改写 PATH 并自动补 .exe,这里模拟不可靠,沿用整体规则:
 * PATH 里有相对、空或落在 cwd 之内的条目就不认任何只读命令。
 */
function programOutside(name: string, root: string): boolean {
  const entries = (process.env.PATH ?? "").split(delimiter);
  const trusted = (entry: string, path: string) =>
    entry !== "" && isAbsolute(entry) && outsideOf(root, realPath(path));
  if (process.platform === "win32") return entries.every((entry) => trusted(entry, entry));
  if (SHELL_BUILTINS.has(name)) return true;
  for (const entry of entries) {
    // bash 会展开条目开头的 ~;带 .. 的条目先跟随链接再回上一级,按文本折叠会看错位置。两种都不猜,直接问。
    if (entry.startsWith("~") || entry.split(/[\\/]/).includes("..")) return false;
    const file = resolve(root, entry || ".", name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
    } catch {
      continue;
    }
    return trusted(entry, file);
  }
  return false;
}

/**
 * 未加引号的路径通配(如 tests/*.ts)是否安全:通配只在最后一段,所在目录在 cwd 之内,
 * 目录里没有符号链接,也没有以 - 开头的名字。这样展开结果既不会指到 cwd 之外,也不会变成选项。
 * 目录读不到、有任何一个链接都按不安全处理;不去模拟 bash 的匹配。
 */
function globInside(word: string, cwd: string): boolean {
  const cut = word.lastIndexOf("/");
  const dir = cut < 0 ? "." : word.slice(0, cut) || "/";
  // 5.2 之前的 bash 让 .* 与 .? 匹配到 ..,展开后就是上一级目录。
  if (word.slice(cut + 1).startsWith(".")) return false;
  if (/[*?]/.test(dir) || pathTarget(cwd, dir).outside) return false;
  try {
    return readdirSync(resolve(cwd, dir), { withFileTypes: true }).every(
      (entry) => !entry.isSymbolicLink() && !entry.name.startsWith("-"),
    );
  } catch {
    return false;
  }
}

/**
 * 词法分析收下的通配是否可以放过;只读命令与记住的前缀规则共用。每个通配词过 globInside。
 * 一个通配词可以展开成零个、一个或多个参数:按操作数个数或类型判断的 uniq、diff 不接受它;
 * git 带未加引号的通配一律询问(--include=* 这种选项形状也算)。`--` 之后选项形状的通配词会展开成同名文件。
 */
function globsSafe(
  segments: readonly string[][],
  globbed: readonly string[],
  cwd: string,
): boolean {
  if (!globbed.every((word) => globInside(word, cwd))) return false;
  const optionGlob = (word: string) => GLOB_OPTION.test(word) && /[*?]/.test(word);
  return segments.every((words) => {
    const name = commandName(words[0] ?? "");
    if (/^(uniq|diff)$/.test(name) && words.some((word) => globbed.includes(word))) return false;
    if (name === "git" && words.some((word) => globbed.includes(word) || optionGlob(word)))
      return false;
    const end = words.indexOf("--");
    return end < 0 || !words.slice(end + 1).some(optionGlob);
  });
}

/**
 * 受信项目里免询问的 git 子命令与各自认的选项(其余选项一律询问)。来源是 Claude Code 2.1.325 的只读 git 表,
 * 去掉 --no-index、-O、--ignore-revs-file、--exclude-from、--recurse-submodules 这些读写 cwd 外或开分页器的项,
 * 加上 --no-textconv 与 -U/--unified。名字末尾带 = 的选项取值:长选项只认 --x=值,短选项只认紧跟的值,
 * 分开写的值当作操作数检查(以 - 开头就问)。
 * 只在受信项目里才放行,是因为实测命令行加固挡不住仓库配置里的程序:clean 过滤器、签名校验、
 * 部分克隆的懒抓取、blame 的 textconv 都会执行。用户已经允许项目运行代码的地方,运行 git 才可接受。
 */
const flagTable = (...groups: string[]) =>
  Object.fromEntries(
    groups.flatMap((group) => group.split(" ").map((f) => [f.replace(/=$/, ""), f.endsWith("=")])),
  ) as Record<string, boolean>;
const STAT = "--stat --numstat --shortstat --name-only --name-status";
const COLOR = "--color --no-color";
const PRETTY = "--oneline --graph --decorate --no-decorate --date= --relative-date";
const PATCH = "--patch -p --no-patch --no-ext-diff --no-textconv -s -U= --unified=";
const GIT_READ: Record<string, Record<string, boolean>> = {
  status: flagTable(
    "--short -s --branch -b --porcelain --long --verbose -v --untracked-files= -u= --ignored",
    "--ignore-submodules= --column --no-column --ahead-behind --no-ahead-behind --renames",
    "--no-renames --find-renames= -M=",
  ),
  diff: flagTable(
    STAT,
    COLOR,
    PATCH,
    "--dirstat --summary --patch-with-stat --word-diff --word-diff-regex= --color-words",
    "--no-renames --check --ws-error-highlight= --full-index --binary --abbrev= --break-rewrites",
    "--find-renames --find-copies --find-copies-harder --irreversible-delete --diff-algorithm=",
    "--histogram --patience --minimal --ignore-space-at-eol --ignore-space-change",
    "--ignore-all-space --ignore-blank-lines --inter-hunk-context= --function-context",
    "--exit-code --quiet --cached --staged --pickaxe-regex --pickaxe-all --relative=",
    "--diff-filter= -u -M -C -B -D -l -S= -G= -R",
  ),
  log: flagTable(
    STAT,
    COLOR,
    PATCH,
    PRETTY,
    "--all --branches --tags --remotes --since= --after= --until= --before= --max-count= -n=",
    "--author= --committer= --grep= --abbrev-commit --full-history --dense --sparse",
    "--simplify-merges --ancestry-path --source --first-parent --merges --no-merges --reverse",
    "--walk-reflogs --skip= --max-age= --min-age= --no-min-parents --no-max-parents --follow",
    "--no-walk --left-right --cherry-mark --cherry-pick --boundary --topo-order --date-order",
    "--author-date-order --pretty= --format= --diff-filter= -S= -G= --pickaxe-regex --pickaxe-all",
  ),
  show: flagTable(
    STAT,
    COLOR,
    PATCH,
    PRETTY,
    "--abbrev-commit --word-diff --word-diff-regex= --color-words --pretty= --format=",
    "--first-parent --raw --diff-filter= -m --quiet",
  ),
  grep: flagTable(
    COLOR,
    "-e= -E --extended-regexp -G --basic-regexp -F --fixed-strings -P --perl-regexp -i",
    "--ignore-case -v --invert-match -w --word-regexp -n --line-number -c --count -l",
    "--files-with-matches -L --files-without-match -h -H --heading --break --full-name -o",
    "--only-matching -A= --after-context= -B= --before-context= -C= --context= --and --or --not",
    "--max-depth= --untracked --cached --threads= -q --quiet --no-textconv",
  ),
  blame: flagTable(
    COLOR,
    "-L= --porcelain -p --line-porcelain --incremental --root --show-stats --show-name",
    "--show-number -n --show-email -e -f --date= -w --ignore-rev= -M -C --score-debug --abbrev=",
    "-s -l -t --no-textconv",
  ),
  "ls-files": flagTable(
    "--cached -c --deleted -d --modified -m --others -o --ignored -i --stage -s --killed -k",
    "--unmerged -u --directory --no-empty-directory --eol --full-name --abbrev= --debug -z -t",
    "-v -f --exclude= -x= --exclude-standard --error-unmatch",
  ),
  "rev-parse": flagTable(
    "--verify --short= --abbrev-ref --symbolic --symbolic-full-name --show-toplevel --show-cdup",
    "--show-prefix --git-dir --git-common-dir --absolute-git-dir --is-inside-work-tree",
    "--is-inside-git-dir --is-bare-repository --is-shallow-repository --is-shallow-update",
  ),
  branch: flagTable(
    COLOR,
    "-l --list -a --all -r --remotes -v --verbose --column --no-column --abbrev= --no-abbrev",
    "--contains= --no-contains= --merged --no-merged --points-at= --sort= --show-current -i",
    "--ignore-case",
  ),
};
/** --pretty / --format 认的值:内置格式名,或不含签名占位符(%G…)的格式串;仓库配置里的 pretty.<名字> 别名不认。 */
const BUILTIN_PRETTY = new Set(
  "oneline short medium full fuller reference email raw mboxrd".split(" "),
);

function gitOption(flags: Record<string, boolean>, word: string, log: boolean): boolean {
  if (word === "-") return false;
  if (log && /^-\d+$/.test(word)) return true;
  if (word.startsWith("--")) {
    const eq = word.indexOf("=");
    const name = eq < 0 ? word : word.slice(0, eq);
    if (!Object.hasOwn(flags, name)) return false;
    if (eq < 0 || !/^--(format|pretty)$/.test(name)) return true;
    const value = word.slice(eq + 1);
    return value.includes("%") || /^t?format:/.test(value)
      ? !/%[-+ ]?G|%\(\*?signature/.test(value)
      : BUILTIN_PRETTY.has(value);
  }
  for (let k = 1; k < word.length; k++) {
    const flag = `-${word[k]}`;
    if (!Object.hasOwn(flags, flag)) return false;
    if (flags[flag]) return true;
  }
  return true;
}

/**
 * git 会用的仓库是否不在 cwd 本身:GIT_DIR 一类环境变量指向别处,或者从 cwd 往上找到的第一个仓库在上级目录
 * (上级目录的 .git,或 HEAD 加 objects 的裸仓库)。上级目录的许可不继承,它的配置不算受信。
 */
function repositoryElsewhere(cwd: string): boolean {
  if (["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"].some((key) => process.env[key] !== undefined))
    return true;
  const root = realPath(resolve(cwd));
  for (let dir = root; ; ) {
    if (existsSync(join(dir, ".git"))) {
      // .git 是文件(子模块、链接的工作树)或空壳时,git 实际用的仓库在别处。
      const real =
        lstatSync(join(dir, ".git")).isDirectory() && existsSync(join(dir, ".git", "HEAD"));
      return dir !== root || !real;
    }
    if (dir !== root && existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")))
      return true;
    const up = dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

/**
 * 一段 git 命令是否只读:第二个词就是表里的子命令(前面不能有 -c、-C、--git-dir、-p 之类的全局选项),
 * `--` 之前以 - 开头的词都在该子命令的选项表里;`--` 之后的词是路径。branch 只认列表形式:
 * 带名字时必须有 --list 或 -l,否则那是建分支。
 */
function readOnlyGit(words: readonly string[], cwd: string): boolean {
  const sub = words[1] ?? "";
  const flags = Object.hasOwn(GIT_READ, sub) ? GIT_READ[sub] : undefined;
  if (!flags) return false;
  const args = words.slice(2);
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  if (sub === "branch" && operands(args).length > 0 && !options.some((w) => /^-(l|-list)$/.test(w)))
    return false;
  if (!options.every((w) => !w.startsWith("-") || gitOption(flags, w, sub === "log"))) return false;
  return !repositoryElsewhere(cwd);
}

/**
 * bash 命令是否是内置只读管道:能完整词法分析,每段都是只读命令,参数都在 cwd 之内,程序按 PATH 找到的是仓库之外的文件。
 * trustedProject(会话目录已受信)时 git 的只读形式也算。这是免询问的便利,不是安全边界:判断只看命令文字,不看程序实际做什么。
 */
export function readOnlyShell(command: string, cwd: string, trustedProject = false): boolean {
  const globbed: string[] = [];
  const segments = lexShell(command, globbed);
  if (!segments || !globsSafe(segments, globbed, cwd)) return false;
  const root = realPath(resolve(cwd));
  const found = new Map<string, boolean>();
  return segments.every((words) => {
    const name = words[0] ?? "";
    const known =
      name === "git" ? trustedProject && readOnlyGit(words, cwd) : readOnlySegment(words, cwd);
    if (!known || !argumentsInside(words, cwd)) return false;
    if (!found.has(name)) found.set(name, programOutside(name, root));
    return found.get(name) === true;
  });
}

/** 路径类工具的目标是否落在 cwd 之外;按真实路径判断,仓库里指向 ~/.ssh 的链接也算在 cwd 之外。 */
export function outsideCwd(call: ToolCall, cwd: string): boolean {
  if (!PATH_TOOLS.has(call.name)) return false;
  const subject = subjectOf(call);
  if (subject === undefined) return false;
  return pathTarget(cwd, subject).outside;
}

/**
 * 裁决顺序:deny 规则 → cwd 之外 → 内置只读命令 → allow 规则 → 缺省。理由说的是命中了哪条。
 * trustedProject 是会话目录的项目许可,由界面按启动时的许可状态给出,不是配置项;它只让只读 git 免询问。
 */
export function decide(
  call: ToolCall,
  cfg: ApprovalConfig,
  cwd: string,
  trustedProject = false,
): Verdict {
  for (const r of cfg.deny ?? []) {
    if (ruleMatches(r, call, cwd, true)) return { verdict: "deny", reason: `deny rule ${r}` };
  }
  if (outsideCwd(call, cwd)) {
    const mode = cfg.outsideCwd ?? "ask";
    if (mode === "deny") return { verdict: "deny", reason: "path outside the working directory" };
    if (mode === "ask") return { verdict: "ask", reason: "path outside the working directory" };
  }
  const subject = call.name === "bash" ? subjectOf(call) : undefined;
  if (subject !== undefined && readOnlyShell(subject, cwd, trustedProject))
    return { verdict: "allow", reason: "read-only command" };
  for (const r of cfg.allow ?? []) {
    if (ruleMatches(r, call, cwd)) return { verdict: "allow", reason: `allow rule ${r}` };
  }
  return cfg.default === "allow"
    ? { verdict: "allow", reason: "default allow" }
    : { verdict: "ask", reason: `no rule for ${call.name}` };
}

/** 一行说清当前策略,给 /approve 与 /slots 用。 */
export function describeApproval(cfg: ApprovalConfig): string {
  const parts = [
    `default ${cfg.default ?? "ask"}`,
    `allow [${(cfg.allow ?? []).join(", ")}]`,
    ...((cfg.deny ?? []).length > 0 ? [`deny [${(cfg.deny ?? []).join(", ")}]`] : []),
    `outside cwd ${cfg.outsideCwd ?? "ask"}`,
  ];
  return parts.join(" · ");
}

/**
 * 只读模式的审批槽:只读工具与内置只读命令放行,其余直接拒,不问人。deny 规则照旧优先;cwd 之外没人可问,
 * 除非 outsideCwd = allow,一律拒。会话放行与 allow 规则不参与,只读不能被它们放宽。
 */
export function readOnlyApprove(
  cfg: ApprovalConfig,
  cwd = process.cwd(),
  trustedProject = false,
): ApprovePolicy {
  const rules: ApprovalConfig = {
    allow: [...READ_ONLY_TOOLS],
    deny: cfg.deny ?? [],
    outsideCwd: cfg.outsideCwd === "allow" ? "allow" : "deny",
  };
  return (call) => {
    const v = decide(call, rules, cwd, trustedProject);
    if (v.verdict === "allow") return true;
    return {
      allowed: false,
      reason:
        v.verdict === "deny"
          ? `read-only mode: ${v.reason}`
          : call.name === "bash"
            ? "read-only mode: bash runs only read-only commands such as grep, sed -n or ls inside the working directory; investigate with those and describe the change instead"
            : `read-only mode: ${call.name} is not available; investigate with read-only tools and describe the change instead`,
    };
  };
}

/**
 * 把策略装成审批槽:allow 直接过,deny 直接拒(带理由),ask 交给 asker。
 * 没有人可问的场合(一次性模式)传 asker = undefined,ask 一律按拒绝处理,理由说明原因。
 * remembered 给出用户已说过"总是放行"的前缀规则(按项目保存的那份):只在 ask 时查,
 * 经 sessionRuleMatches 的复合命令检查;deny 规则与 cwd 之外的那一问都在它前面,不被放宽。
 */
export function policyApprove(
  cfg: ApprovalConfig,
  asker:
    | ((
        call: ToolCall,
        why: string,
        origin?: ApproveOrigin,
        signal?: AbortSignal,
      ) => Promise<ApproveDecision>)
    | undefined,
  cwd = process.cwd(),
  remembered?: () => readonly string[],
  trustedProject = false,
): ApprovePolicy {
  return async (call, origin, signal) => {
    const v = decide(call, cfg, cwd, trustedProject);
    if (v.verdict === "allow") return true;
    if (v.verdict === "deny") return { allowed: false, reason: `approval policy: ${v.reason}` };
    if (
      remembered &&
      !outsideCwd(call, cwd) &&
      remembered().some((rule) => sessionRuleMatches(rule, call, cwd))
    )
      return true;
    if (!asker) {
      return {
        allowed: false,
        reason: `approval policy: ${v.reason}; no one to ask in one-shot mode, add an allow rule or run with --approve all`,
      };
    }
    return asker(call, v.reason, origin, signal);
  };
}
