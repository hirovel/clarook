// 资源发现共用的两件事:不存在的路径不算错;目录里的忽略文件逐层生效。
import { readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ignore from "ignore";

export type IgnoreRules = {
  directory: string;
  matcher: ReturnType<typeof ignore>;
  /** 这一层没有忽略文件:判断时跳过。深目录链上每层都算一次相对路径,总代价按深度的三次方长。 */
  empty: boolean;
};

/** 目录或文件不存在:发现资源时这不算错,跳过。 */
export function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * 读一个目录里的 .gitignore、.ignore、.fdignore(照 pi 的 core/skills.ts),规则相对这个目录。
 * 文件不存在不算错;别的读取错误交给 report,规则照常返回。
 */
export function readIgnoreRules(
  directory: string,
  report: (path: string, error: unknown) => void,
): IgnoreRules {
  const matcher = ignore();
  let empty = true;
  for (const name of [".gitignore", ".ignore", ".fdignore"]) {
    const path = join(directory, name);
    try {
      matcher.add(readFileSync(path, "utf8"));
      empty = false;
    } catch (error) {
      if (!absent(error)) report(path, error);
    }
  }
  return { directory, matcher, empty };
}

/** 逐层规则按从外到内的顺序判断,内层的 ! 规则可以取消外层的忽略。 */
export function ignored(path: string, directory: boolean, rules: readonly IgnoreRules[]): boolean {
  let result = false;
  for (const rule of rules) {
    if (rule.empty) continue;
    // 路径在这一层目录之下时直接截掉前缀;relative 每次都要解析两条路径,深目录里是主要开销。
    const local = (
      path.startsWith(rule.directory + sep)
        ? path.slice(rule.directory.length + 1)
        : relative(rule.directory, path)
    )
      .split(sep)
      .join("/");
    const matched = rule.matcher.test(directory ? `${local}/` : local);
    if (matched.ignored) result = true;
    else if (matched.unignored) result = false;
  }
  return result;
}
