#!/usr/bin/env bash
# 打发版标签前的机械检查。只在本地打标签,不推送;推送标签由人执行。
# 用法:bash scripts/tag-release.sh vX.Y.Z <架构文档里发版关卡那一节的 id>
set -euo pipefail
tag="${1:?usage: tag-release.sh vX.Y.Z <gate-section-id>}"
gate="${2:?usage: tag-release.sh vX.Y.Z <gate-section-id>}"
version="${tag#v}"
cd "$(git rev-parse --show-toplevel)"

fail() { echo "tag: $1" >&2; exit 1; }
[ "$(node -p 'require("./package.json").version')" = "$version" ] || fail "package.json is not at $version"
grep -q "^## \[$version\]" CHANGELOG.md || fail "CHANGELOG.md has no section for $version"
grep -q "<section id=\"$gate\"" docs/architecture.html || fail "no section $gate in docs/architecture.html; the release gate (review, terminal walk, security review, observation generation) must be recorded first"
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && fail "$tag already exists"
sha="$(git rev-parse public)"
[ "$(git rev-parse "public^{tree}:package.json")" = "$(git rev-parse "HEAD:package.json")" ] || fail "the public branch is not the published form of HEAD; publish first"
runs="$(gh run list --commit "$sha" --json conclusion -q '.[].conclusion')"
[ -n "$runs" ] || fail "no CI run for $sha"
[ -z "$(printf '%s\n' "$runs" | grep -v '^success$')" ] || fail "CI is not green for $sha"
git tag "$tag" public
echo "tag: $tag -> $sha. Push it yourself: git push origin $tag"
