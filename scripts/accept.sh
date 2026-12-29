#!/usr/bin/env bash
# 归档前的验收(不花钱)。通过后记下被验收的树,publish-public.sh 只推送验收过的树。
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

# 子 agent 留下的工作树自带 biome.json,会让检查以“嵌套根配置”失败。
if [ -d .claude/worktrees ] && [ -n "$(ls -A .claude/worktrees 2>/dev/null)" ]; then
  echo "accept: leftover agent worktrees in .claude/worktrees. Save their patches, then: git worktree remove --force <path>" >&2
  exit 1
fi
# 给副本建 node_modules 链接时 ln -s 少了 -n,链接会落进这个目录里面;npm 打包随即漏掉随包依赖。
if [ -L node_modules/node_modules ]; then
  echo "accept: node_modules/node_modules is a stray link that breaks npm pack. Run: unlink node_modules/node_modules" >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "accept: the working tree has uncommitted changes. Commit first; the stamp names a committed tree." >&2
  exit 1
fi
node scripts/docs-index.mjs --check

# macOS 与 Windows 的临时目录路径有五十来个字符,界面会把它后面的文件名折到下一行。
# 测试在同样长的路径下跑:断言跨了折行的,在这里就失败,不等到 CI。
long_tmp="$(mktemp -d "${TMPDIR:-/tmp}/clarook-accept-XXXXXX")/as-long-as-the-macos-temp-folder"
mkdir -p "$long_tmp"
trap 'rm -rf "$(dirname "$long_tmp")"' EXIT
TMPDIR="$long_tmp" pnpm check
pnpm rehearsal
npm run check:package

if [ -n "$(git status --porcelain)" ]; then
  echo "accept: the checks changed tracked files. Inspect git status." >&2
  exit 1
fi
mkdir -p .preview
git rev-parse 'HEAD^{tree}' > .preview/accepted
echo "accept: passed for tree $(cat .preview/accepted)"
