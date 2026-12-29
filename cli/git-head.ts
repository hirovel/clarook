// 当前 git 分支:只读 .git 下的普通文件,不启动 git,所以不需要项目信任。
// 内容由仓库决定:只读小文件的开头,分支名只认常见字符;设备文件、超长内容、伪造的控制字符一律不报。
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** .git 下的链接文件、HEAD、commondir 只读这么多;再大就不是 git 写的。 */
const SMALL_BYTES = 64 * 1024;

/** 读一个小的普通文件(不跟随链接);不是普通文件、超过上限或读不到时返回 undefined。 */
export function readSmall(file: string): string | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > SMALL_BYTES) return undefined;
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** 链接工作树的 .git 文件内容 → 它指向的 git 目录(原样,可能是相对路径)。 */
export const gitdirLink = (text: string | undefined): string | undefined =>
  /^gitdir: (.+?)\r?\n?$/.exec(text ?? "")?.[1];

/** 每次重画都会来取分支:文件最多两秒读一次,别处切换分支后两秒内跟上。 */
export function branchReader(): (cwd: string) => string | undefined {
  let last: { cwd: string; at: number; name: string | undefined } | undefined;
  return (cwd) => {
    const now = Date.now();
    if (last?.cwd !== cwd || now - last.at > 2000) last = { cwd, at: now, name: headBranch(cwd) };
    return last.name;
  };
}

/**
 * 从 cwd 向上找 .git:目录就读它的 HEAD;文件(链接工作树)就按 gitdir: 指向的目录读 HEAD。
 * 指向分支时返回分支名,游离 HEAD 返回 "detached",不在仓库里或认不出返回 undefined。
 */
export function headBranch(cwd: string): string | undefined {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    let gitDir: string | undefined;
    try {
      const stat = lstatSync(dotGit);
      if (stat.isDirectory()) gitDir = dotGit;
      else if (stat.isFile()) {
        const link = gitdirLink(readSmall(dotGit));
        if (!link) return undefined;
        gitDir = resolve(dir, link);
      } else return undefined;
    } catch {
      if (dirname(dir) === dir) return undefined;
      continue;
    }
    const head = readSmall(join(gitDir, "HEAD"));
    if (head === undefined) return undefined;
    const branch = /^ref: refs\/heads\/([\w./-]{1,200})\r?\n?$/.exec(head)?.[1];
    if (branch) return branch;
    return /^[0-9a-f]{40,64}\r?\n?$/.test(head) ? "detached" : undefined;
  }
}
