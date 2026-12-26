#!/usr/bin/env bash
# 把两个提交的产物放进隔离容器,同一批题交替各跑,再比较每个重复问题的出现率。
# 容器、网络白名单、单独判分、续跑、重判都用 Harbor 0.31.0(Apache-2.0);这里只准备产物、密钥与配置。
# 需要 podman 与 uv。用法:
#   pnpm compare --probe                                  隔离探针,用假模型,不花钱
#   pnpm compare --old 提交 --new 提交 --fake              整条链路用假模型跑一遍,不花钱
#   pnpm compare --old 提交 --new 提交 --tasks 目录 --cap 美元 [--per-run 0.05] [--samples 1] [--jobs 2] [--effort high] [--out 目录]
#   --old pi@版本 让 pi 作对照,例如 --old pi@1.12.0
# --out 指向已有的一次运行就续跑:产物与账本沿用,已花的钱不清零。
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
image=docker.io/local/clarook-eval:1
secret=clarook-eval-key

old="" new="" tasks="$here/smoke" cap="" per_run=0.05 samples=1 jobs=2 effort=high out="" fake="" probe=""
while [ $# -gt 0 ]; do
  case "$1" in
    --probe) probe=1 fake=1; shift; continue ;;
    --fake) fake=1; shift; continue ;;
  esac
  [ $# -ge 2 ] || { echo "$1 needs a value." >&2; exit 2; }
  case "$1" in
    --old) old=$2 ;; --new) new=$2 ;; --tasks) tasks=$(realpath "$2") ;; --cap) cap=$2 ;;
    --per-run) per_run=$2 ;; --samples) samples=$2 ;; --jobs) jobs=$2 ;; --effort) effort=$2 ;; --out) out=$2 ;;
    *) echo "Unknown option $1. The options are listed at the top of scripts/harbor/run.sh." >&2; exit 2 ;;
  esac
  shift 2
done
[ -n "$probe" ] || [ -d "$out/arms" ] || { [ -n "$old" ] && [ -n "$new" ]; } || { echo "Pass --old and --new commits, or --probe." >&2; exit 2; }
[ -n "$fake" ] || [ -n "$cap" ] || { echo "Pass --cap USD: a run against the real model needs a spend cap." >&2; exit 2; }

out=${out:-$root/.preview/compare/$(date +%Y%m%d-%H%M%S)}
mkdir -p "$out/arms"
out=$(realpath "$out")

export UV_PROJECT_ENVIRONMENT=${UV_PROJECT_ENVIRONMENT:-$root/.preview/harbor-venv}
uv sync -q --frozen --project "$here"
export PATH="$UV_PROJECT_ENVIRONMENT/bin:$PATH" PYTHONPATH="$here" PYTHONDONTWRITEBYTECODE=1
export HARBOR_TELEMETRY=off
# Harbor 的旁路镜像用短名;只在这次运行里把短名指到 docker.io,不改用户的容器配置。
printf 'unqualified-search-registries = ["docker.io"]\nshort-name-mode = "permissive"\n' >"$out/registries.conf"
export CONTAINERS_REGISTRIES_CONF="$out/registries.conf"
podman build -q -t "$image" - <"$here/Containerfile" 2>/dev/null >"$out/image"

work=$(mktemp -d)
owns_secret="" listener="" running=()
# 先让 Harbor 自己收尾,再删它没来得及删的容器:密钥在代理容器里,容器不能留。
cleanup() {
  trap '' INT TERM HUP
  if [ ${#running[@]} -gt 0 ]; then
    kill -TERM "${running[@]}" 2>/dev/null || true
    wait "${running[@]}" 2>/dev/null || true
  fi
  [ -z "$listener" ] || kill "$listener" 2>/dev/null || true
  local id project
  for id in $(podman ps -aq --filter "label=clarook-eval=$out/arms"); do
    project=$(podman inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$id") || continue
    [ -n "$project" ] || continue
    podman ps -aq --filter "label=com.docker.compose.project=$project" | xargs -r podman rm -f -t0 --depend >/dev/null || true
    podman network ls -q --filter "label=com.docker.compose.project=$project" | xargs -r podman network rm -f >/dev/null || true
  done
  [ -z "$owns_secret" ] || podman secret rm "$secret" >/dev/null 2>&1 || true
  for arm in old new; do git -C "$root" worktree remove --force "$work/$arm" 2>/dev/null || true; done
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# 每个产物:从提交构建、打包,再按用户的安装方式装进 arms/<名字>。
build_arm() {
  local name=$1 commit=$2 tree=$work/$1 to=$out/arms/$1
  if [[ $commit == pi@* ]]; then
    mkdir -p "$out/arms/pi" && echo '{"private":true}' >"$out/arms/pi/package.json" &&
      npm install --prefix "$out/arms/pi" --omit=dev --ignore-scripts --no-audit --no-fund --silent \
        "@earendil-works/pi-coding-agent@${commit#pi@}"
    return
  fi
  # 逐步用 && 连接:这里在 || 左边,set -e 不起作用。
  {
    git -C "$root" worktree add -q --detach "$tree" "$commit" &&
    cd "$tree" &&
    pnpm install --frozen-lockfile --prefer-offline --ignore-scripts &&
    node scripts/build.mjs &&
    npm pack --ignore-scripts --pack-destination "$work/packed-$name" &&
    mkdir -p "$to" &&
    echo '{"private":true}' >"$to/package.json" &&
    npm install --prefix "$to" --omit=dev --prefer-offline --no-audit --no-fund "$work/packed-$name"/*.tgz
  } >"$work/$name.log" 2>&1 || { tail -20 "$work/$name.log" >&2; echo "Building $name ($commit) failed." >&2; return 1; }
}
if [ -z "$probe" ] && [ ! -e "$out/arms/ready" ]; then
  mkdir -p "$work/packed-old" "$work/packed-new"
  build_arm old "$old" & running+=($!)
  build_arm new "$new" & running+=($!)
  wait "${running[0]}"
  wait "${running[1]}"
  running=()
  [[ $old == pi@* ]] && first=$old || first=$(git -C "$root" rev-parse "$old")
  printf 'old %s\nnew %s\n' "$first" "$(git -C "$root" rev-parse "$new")" >"$out/arms/ready"
fi

# 密钥直接从 Clarook 的凭据进 podman secret,不打印、不进命令行参数与环境变量;只有代理容器挂它,结束时删掉。
if podman secret exists "$secret"; then
  echo "The podman secret $secret already exists: another run is active, or one was killed. If none is running, remove what it left:" >&2
  echo "  podman rm -f --depend \$(podman ps -aq --filter label=clarook-eval); podman secret rm $secret" >&2
  exit 1
fi
if [ -n "$fake" ]; then
  export EVAL_UPSTREAM=http://127.0.0.1:4111
  printf fake | podman secret create "$secret" - >/dev/null
else
  export EVAL_UPSTREAM=https://api.deepseek.com
  (cd "$root" && node_modules/.bin/tsx "$here/key.ts" deepseek | podman secret create "$secret" - >/dev/null)
fi
owns_secret=1
unset DEEPSEEK_API_KEY
mkdir -p "$out/proxy"
export EVAL_ARMS="$out/arms" EVAL_DIR="$here" EVAL_PROXY_LOG="$out/proxy"

port=0
if [ -n "$probe" ]; then
  # 宿主上真的开一个端口,“访问不到宿主”才说明问题;给每个来访者的内容都是空的。
  node -e 'require("node:http").createServer((q, r) => r.end()).listen(0, function () { console.log(this.address().port); })' >"$work/port" &
  listener=$!
  until [ -s "$work/port" ]; do sleep 0.1; done
  port=$(cat "$work/port")
fi

# 隔离靠每道题自己声明:Harbor 的缺省是公网,判分与 agent 同容器。没写的题不跑。
python - "$tasks" <<'PY'
import sys, tomllib
from pathlib import Path
root = Path(sys.argv[1])
files = [root / "task.toml"] if (root / "task.toml").exists() else sorted(root.glob("*/task.toml"))
if not files:
    sys.exit(f"No task.toml in {root}.")
def networks(node):
    for key, value in node.items() if isinstance(node, dict) else []:
        if key in ("network_mode", "allowed_hosts"):
            yield value
        yield from networks(value)
for file in files:
    task = tomllib.loads(file.read_text())
    if task.get("environment", {}).get("network_mode") != "no-network" or set(map(str, networks(task))) != {"no-network"}:
        sys.exit(f'{file}: every network_mode must be "no-network", and [environment] must set it.')
    if task.get("verifier", {}).get("environment_mode") != "separate":
        sys.exit(f'{file}: [verifier] must set environment_mode = "separate".')
PY

job=$out/job
plugin=(--plugin clarook_harbor:CostCap --pk "usd=${cap:-1}" --pk "worst=$(node -p "$per_run + 0.02")")
if [ -e "$job/config.json" ]; then
  harbor job resume -p "$job" "${plugin[@]}" & running=($!)
else
  node -e '
    const [out, tasks, samples, jobs, perRun, here, fake, probe, port, effort] = process.argv.slice(1);
    const { existsSync, readdirSync, writeFileSync } = require("node:fs");
    const { join } = require("node:path");
    const one = existsSync(join(tasks, "task.toml"));
    const paths = one ? [tasks] : readdirSync(tasks).sort().map((t) => join(tasks, t)).filter((t) => existsSync(join(t, "task.toml")));
    const arm = (name) => ({
      import_path: `clarook_harbor:${name}`,
      model_name: "deepseek/deepseek-flash",
      kwargs: { sessions: join(out, "sessions"), per_run: perRun, effort },
    });
    const agents = probe ? [{ import_path: "clarook_harbor:Probe", kwargs: { host_port: port } }] : [arm(existsSync(join(out, "arms/pi")) ? "Pi" : "Old"), arm("New")];
    writeFileSync(join(out, "job.json"), JSON.stringify({
      schema_version: 2, job_name: "job", jobs_dir: out, n_samples: +samples, n_concurrent_trials: +jobs,
      environment: {
        type: "podman",
        extra_allowed_hosts: ["model"],
        extra_docker_compose: [join(here, "compose.yaml"), ...(fake ? [join(here, "fake.yaml")] : [])],
      },
      agents, tasks: paths.map((path) => ({ path })),
    }, null, 2));
  ' "$out" "$tasks" "$samples" "$jobs" "$per_run" "$here" "$fake" "$probe" "$port" "$effort"
  harbor run -y -q -c "$out/job.json" "${plugin[@]}" & running=($!)
fi
wait "${running[0]}"
running=()
echo "Results: $out"
[ -s "$job/spend.txt" ] && awk '{ s += $1 } END { printf "Spent or reserved: %.4f USD\n", s }' "$job/spend.txt"
# 花费是被测产物自报的;代理的日志是另一份记录,容器里的命令绕过产物直接请求模型时两边对不上。重试也会让代理多几行。
python - "$out" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1])
sent = sum(1 for f in out.glob("proxy/*.jsonl") for line in f.open() if json.loads(line).get("status") != 403)
told = 0
for f in out.glob("job/*/result.json"):
    count = ((json.loads(f.read_text()).get("agent_result") or {}).get("metadata") or {}).get("requests")
    told += count if type(count) is int else 0
print(f"Model requests: {sent} through the proxy, {told} reported by the runs" + ("" if sent <= told else "; the spend above can be too low"))
PY

if [ -n "$probe" ]; then
  cat "$job"/*/agent/probe.txt
  cat "$job"/*/verifier/reward.txt | sed 's/^/reward after writing 1 by hand: /'
  # 十一行结果一行不少、没有泄漏、自己写的满分无效,才算通过。
  [ "$(cat "$job"/*/agent/probe.txt | wc -l)" = 11 ] && ! grep -q '^LEAK\|^BROKEN' "$job"/*/agent/probe.txt &&
    [ "$(cat "$job"/*/verifier/reward.txt)" = 0 ] || { echo "Isolation probe FAILED." >&2; exit 1; }
  echo "Isolation probe passed."
else
  python "$here/table.py" "$job"
  [ -d "$out/arms/pi" ] || (cd "$root" && node_modules/.bin/tsx scripts/signals.ts "$out/sessions/new" --against "$out/sessions/old")
fi
