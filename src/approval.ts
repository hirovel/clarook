// 审批策略:每个工具调用执行前,先由规则给出 allow / ask / deny 三种裁决;ask 才轮到人。
// 规则是纯数据(配置或会话中 /approve 加的),裁决是纯函数,理由随裁决一起给出,界面照抄,不另起解释。
// 内核不认识"危险命令":它只按规则匹配。哪些命令危险是用户的知识,写进 deny 规则。
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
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

/** 审批模式:all 不问;ask 每个调用都问;policy 按规则;readonly 只放行只读工具,其余直接拒。 */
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
 * 路径的真实位置:最近的已存在祖先取 realpath,其余部分照原样接上,还没建的新文件也能判断。
 * 已存在的符号链接即使指向不存在的目标(写入会顺着它建出目标),也按链接目标继续解析。
 */
export function realPath(path: string): string {
  let head = resolve(path);
  const rest: string[] = [];
  // 链接跳数上限与常见系统的 ELOOP 上限同量级;超出按字面路径,打开时同样会失败。
  for (let hops = 0; hops < 40; ) {
    try {
      const real = realpathSync(head);
      return rest.length > 0 ? join(real, ...rest) : real;
    } catch {
      let link: string | undefined;
      try {
        if (lstatSync(head).isSymbolicLink()) link = readlinkSync(head);
      } catch {}
      if (link !== undefined) {
        head = resolve(dirname(head), link);
        hops++;
        continue;
      }
      const parent = dirname(head);
      if (parent === head) break;
      rest.unshift(basename(head));
      head = parent;
    }
  }
  return resolve(path);
}

/**
 * 路径类工具目标相对 cwd 的真实位置,两边都取真实路径再比较。落在 cwd 之内时 abs 仍按用户写的 cwd 拼出,
 * cwd 本身经过链接(如 macOS 的 /tmp)时绝对路径规则的含义不变。
 */
function pathTarget(cwd: string, subject: string): { rel: string; abs: string; outside: boolean } {
  const real = realPath(resolve(cwd, subject));
  const rel = relative(realPath(cwd), real);
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return { rel: rel || ".", abs: outside ? real : resolve(cwd, rel), outside };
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
  const command = words.join(" ");
  const pattern = rule.slice("bash:".length);
  return (
    wildcard(pattern).test(command) || (pattern.endsWith(" *") && command === pattern.slice(0, -2))
  );
}

/** 路径类工具的目标是否落在 cwd 之外;按真实路径判断,仓库里指向 ~/.ssh 的链接也算在 cwd 之外。 */
export function outsideCwd(call: ToolCall, cwd: string): boolean {
  if (!PATH_TOOLS.has(call.name)) return false;
  const subject = subjectOf(call);
  if (subject === undefined) return false;
  return pathTarget(cwd, subject).outside;
}

/** 裁决顺序:deny 规则 → cwd 之外 → allow 规则 → 缺省。理由说的是命中了哪条。 */
export function decide(call: ToolCall, cfg: ApprovalConfig, cwd: string): Verdict {
  for (const r of cfg.deny ?? []) {
    if (ruleMatches(r, call, cwd, true)) return { verdict: "deny", reason: `deny rule ${r}` };
  }
  if (outsideCwd(call, cwd)) {
    const mode = cfg.outsideCwd ?? "ask";
    if (mode === "deny") return { verdict: "deny", reason: "path outside the working directory" };
    if (mode === "ask") return { verdict: "ask", reason: "path outside the working directory" };
  }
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
 * 只读模式的审批槽:只读工具放行,其余直接拒,不问人。deny 规则照旧优先;cwd 之外没人可问,
 * 除非 outsideCwd = allow,一律拒。会话放行与 allow 规则不参与,只读不能被它们放宽。
 */
export function readOnlyApprove(cfg: ApprovalConfig, cwd = process.cwd()): ApprovePolicy {
  const rules: ApprovalConfig = {
    allow: [...READ_ONLY_TOOLS],
    deny: cfg.deny ?? [],
    outsideCwd: cfg.outsideCwd === "allow" ? "allow" : "deny",
  };
  return (call) => {
    const v = decide(call, rules, cwd);
    if (v.verdict === "allow") return true;
    return {
      allowed: false,
      reason:
        v.verdict === "deny"
          ? `read-only mode: ${v.reason}`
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
): ApprovePolicy {
  return async (call, origin, signal) => {
    const v = decide(call, cfg, cwd);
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
