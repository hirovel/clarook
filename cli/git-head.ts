// 当前 git 分支:只读 .git 下的普通文件,不启动 git,所以不需要项目信任。
// 内容由仓库决定:只读小文件的开头,分支名只认常见字符;设备文件、超长内容、伪造的控制字符一律不报。
import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** 普通文件的前 limit 字节;不是普通文件或读不了返回 undefined。 */
function readHead(file: string, limit: number): string | undefined {
  try {
    if (!lstatSync(file).isFile()) return undefined;
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(limit);
      return buffer.toString("utf8", 0, readSync(fd, buffer, 0, limit, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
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
        const link = /^gitdir: (.+?)\r?\n?$/.exec(readHead(dotGit, 1024) ?? "")?.[1];
        if (!link) return undefined;
        gitDir = resolve(dir, link);
      } else return undefined;
    } catch {
      if (dirname(dir) === dir) return undefined;
      continue;
    }
    const head = readHead(join(gitDir, "HEAD"), 256);
    if (head === undefined) return undefined;
    const branch = /^ref: refs\/heads\/([\w./-]{1,200})\r?\n?$/.exec(head)?.[1];
    if (branch) return branch;
    return /^[0-9a-f]{40,64}\r?\n?$/.test(head) ? "detached" : undefined;
  }
}
