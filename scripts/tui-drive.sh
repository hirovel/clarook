# 在独立的 tmux 里驱动打包产物,供发版关卡的实机演练与每代自用。source 后使用,不直接执行。
# 用法:
#   DRIVE_OUT=.preview/gen-8/selfuse source scripts/tui-drive.sh
#   start 110 34 --model deepseek/deepseek-flash --trust   # 列 行 参数…
#   waitfor "Ready" 15; send "the task text" 600; shot 01-done; cost; stop
# 环境变量:
#   DRIVE_OUT   截屏与逐字记录的目录(必填)
#   DRIVE_CWD   Clarook 的工作目录,缺省为仓库根
#   DRIVE_ENV   额外的环境变量串。演练用假模型时在这里换掉 HOME、CLAROOK_HOME、CLAROOK_CREDENTIALS;
#               自用留空,用真实配置。
#   DRIVE_SOCKET  tmux 的套接字名,缺省 clarook-drive。同时跑两份驱动时各给一个名字,否则会杀掉对方的界面。
: "${DRIVE_OUT:?set DRIVE_OUT to the folder for screens and the transcript}"
DRIVE_REPO="$(git rev-parse --show-toplevel)"
DRIVE_CWD="${DRIVE_CWD:-$DRIVE_REPO}"
DRIVE_SOCKET="${DRIVE_SOCKET:-clarook-drive}"
DRIVE_TM="tmux -L $DRIVE_SOCKET -f /dev/null"
mkdir -p "$DRIVE_OUT"
DRIVE_OUT="$(cd "$DRIVE_OUT" && pwd)"

# 屏幕与记录里不留 key。
redact() { sed -E 's/sk-[A-Za-z0-9_-]{6,}/sk-***/g'; }

start() { # start <cols> <rows> <clarook args…>
  local c=$1 r=$2
  shift 2
  $DRIVE_TM kill-server 2>/dev/null
  local run="env TERM=xterm-256color COLORTERM=truecolor ${DRIVE_ENV:-} node $DRIVE_REPO/bin/clarook.js $*; echo EXITED-\$?; sleep 600"
  # 上一个服务器还没退干净时,新会话会连上它并报 server exited unexpectedly:等一下再开一次。
  $DRIVE_TM new-session -d -s s -x "$c" -y "$r" -c "$DRIVE_CWD" "$run" 2>/dev/null || {
    sleep 0.5
    $DRIVE_TM new-session -d -s s -x "$c" -y "$r" -c "$DRIVE_CWD" "$run"
  }
  # 逐字记录:终端收到的全部输出,事后可查,不依赖转述。
  $DRIVE_TM pipe-pane -t s "sed -u -E 's/sk-[A-Za-z0-9_-]{6,}/sk-***/g' >> '$DRIVE_OUT/transcript.raw'"
}
keys() { $DRIVE_TM send-keys -t s "$@"; }
lit() { $DRIVE_TM send-keys -t s -l -- "$1"; }
paste() {
  $DRIVE_TM set-buffer -- "$1"
  $DRIVE_TM paste-buffer -p -t s
}
screen() { $DRIVE_TM capture-pane -p -t s | redact; }
shot() { # shot <name>:存一张文本截屏并打印
  screen > "$DRIVE_OUT/$1.txt"
  cat "$DRIVE_OUT/$1.txt"
}
waitfor() { # waitfor <text> [secs]:等屏幕上出现这段文字
  local t=${2:-10} i=0
  while [ "$i" -lt $((t * 5)) ]; do
    screen | grep -qF -- "$1" && return 0
    sleep 0.2
    i=$((i + 1))
  done
  echo "TIMEOUT waiting for: $1"
  return 1
}
waitany() { # waitany <regex> [secs]:等屏幕匹配正则,例如 '○ Ready|Allow once'
  local t=${2:-10} i=0
  while [ "$i" -lt $((t * 5)) ]; do
    screen | grep -qE -- "$1" && return 0
    sleep 0.2
    i=$((i + 1))
  done
  echo "TIMEOUT waiting for: $1"
  return 1
}
send() { # send <text> [secs]:发一条消息并等这一轮结束或停在审批框。先等状态离开 Ready,再等它回来
  local t=${2:-600} i=0
  lit "$1"
  keys Enter
  # 只看屏幕底部的状态区:正文里可能出现同样的字样(模型搜到的源码、测试输出)。
  while [ "$i" -lt 100 ] && screen | tail -6 | grep -qF -- "○ Ready"; do
    sleep 0.2
    i=$((i + 1))
  done
  i=0
  while [ "$i" -lt $((t * 5)) ]; do
    screen | tail -6 | grep -qE -- '○ Ready|Enter confirm · Esc deny' && return 0
    sleep 0.2
    i=$((i + 1))
  done
  echo "TIMEOUT waiting for the turn to end"
  return 1
}
session_file() { # 屏幕首行或审批框里的会话路径不完整,取本次运行对应的最新会话文件
  local dir="" cfg=""
  # DRIVE_ENV 指定了 CLAROOK_CONFIG 且配置里有 sessionsDir 时,到该目录找会话
  if [ -n "${DRIVE_ENV:-}" ]; then
    cfg=$(env -u CLAROOK_CONFIG ${DRIVE_ENV:-} sh -c 'printf "%s" "${CLAROOK_CONFIG:-}"' 2>/dev/null)
  fi
  if [ -n "$cfg" ]; then
    dir=$(node -e 'const fs = require("fs"), path = require("path"); try { const c = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (typeof c.sessionsDir === "string" && c.sessionsDir.trim()) process.stdout.write(path.resolve(process.argv[2], c.sessionsDir.trim())); } catch {}' "$cfg" "$DRIVE_CWD")
  fi
  # 没有配置时沿用默认位置
  [ -n "$dir" ] || dir="${CLAROOK_HOME:-$HOME/.clarook}/sessions"
  # sessionsDir 下可能按工作目录再分子目录;跳过 trace 记录,按修改时间取最新一份
  find "$dir" -type f -name '*.jsonl' ! -name '*trace*' -printf '%T@\t%p\n' 2>/dev/null |
    sort -n | tail -1 | cut -f2-
}
cost() { # cost [session.jsonl]:请求数、token 与按目录单价算的花费,来自会话日志
  local f="${1:-$(session_file)}"
  (cd "$DRIVE_REPO" && env ${DRIVE_ENV:-} pnpm -s checkup "$f" --json 2>/dev/null) |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=JSON.parse(s).totals;console.log(JSON.stringify({requests:t.requests,input:t.inputTokens,cacheRead:t.cacheReadTokens,output:t.outputTokens,usd:Number((t.cost??0).toFixed(4))}))})' |
    tee -a "$DRIVE_OUT/cost.jsonl"
}
stop() { $DRIVE_TM kill-server 2>/dev/null; }
