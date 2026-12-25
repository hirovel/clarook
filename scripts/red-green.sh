#!/usr/bin/env bash
# 核对一个提交的测试真的测到了改动:旧代码配上新测试,应当有失败。新代码上的通过由 pnpm check 负责。
# 顺带列出会让检查变松的改动(删测试、改检查与发布脚本、改测试环境),这些要人逐行看。
# 用法:pnpm redgreen [提交,缺省 HEAD]。只读仓库,在临时目录里跑;旧代码上全过时退出码为 1。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
commit=$(git rev-parse --verify "${1:-HEAD}^{commit}")
parent=$(git rev-parse --verify "$commit^")

guards=$(git diff --name-status "$parent" "$commit" -- .github tests/helpers vitest.config.ts biome.json tsconfig.json \
  scripts/accept.sh scripts/publish-public.sh scripts/tag-release.sh scripts/check-package.mjs scripts/red-green.sh scripts/signals.ts scripts/evaluation.ts scripts/harbor)
deleted=$(git diff --name-status --diff-filter=D "$parent" "$commit" -- tests)
if [ -n "$guards$deleted" ]; then
  echo "Read these line by line; they decide what counts as passing:"
  printf '%s\n' "$guards" "$deleted" | sed '/^$/d; s/^/  /'
fi

mapfile -t tests < <(git diff --name-only --diff-filter=AMR "$parent" "$commit" -- 'tests/*.test.ts')
if [ ${#tests[@]} -eq 0 ]; then
  echo "redgreen: this commit changes no test files."
  exit 0
fi
work=$(mktemp -d)
# 先摘掉链接再删目录,不碰仓库的 node_modules。
trap 'rm -f "$work/node_modules"; rm -rf "$work"' EXIT
git archive "$commit" | tar x -C "$work"
rm -rf "$work/src" "$work/cli" "$work/scripts"
git archive "$parent" src cli scripts | tar x -C "$work"
ln -s "$PWD/node_modules" "$work/node_modules"
(cd "$work" && env -u CLAROOK_HOME -u CLAROOK_CONFIG -u CLAROOK_CREDENTIALS -u CLAROOK_SESSIONS \
  node node_modules/vitest/vitest.mjs run --reporter=json --outputFile="$work/result.json" "${tests[@]}" >"$work/log" 2>&1) || true
[ -s "$work/result.json" ] || { tail -20 "$work/log" >&2; echo "redgreen: vitest did not produce a result." >&2; exit 2; }
node -e '
  const { readFileSync } = require("node:fs");
  const [file, root] = process.argv.slice(1);
  const result = JSON.parse(readFileSync(file, "utf8"));
  let red = 0;
  for (const suite of result.testResults) {
    const failed = suite.assertionResults.filter((t) => t.status === "failed");
    // 新模块在旧代码里不存在时整个文件加载失败,也算测到了改动。
    const unloaded = suite.status === "failed" && !suite.assertionResults.length;
    if (failed.length || unloaded) red++;
    console.log(`${failed.length || unloaded ? "red  " : "green"} ${suite.name.replace(`${root}/`, "")}${unloaded ? " (does not load)" : ""}`);
    for (const t of failed) console.log(`        ${t.title.slice(0, 110)}`);
  }
  if (!red) {
    console.log("redgreen: every changed test also passes on the old code. The tests do not show the change; add one that does, or write down why none can (for example a pure speed-up).");
    process.exitCode = 1;
  }
' "$work/result.json" "$work"
