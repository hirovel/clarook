#!/usr/bin/env bash
# 发版关卡的实机演练:在伪终端里驱动打包产物,对着本机假模型走一遍主要对话框,80×24 与 60×20 各一次。
# 不花钱、不读用户配置:用户目录、配置与凭据都指到临时目录,工作目录是一个新建的 git 仓库。
# 用法:bash scripts/walkthrough.sh [输出目录]   缺省 .preview/walkthrough;任何一步失败时退出码非零。
# 新功能进发版前在 steps() 里加一步:做一个动作,等一段屏幕上应当出现的文字。
set -u
REPO="$(git rev-parse --show-toplevel)"
OUT="${1:-$REPO/.preview/walkthrough}"
PORT=4117
WORK="$(mktemp -d)"
FAILED=0

cleanup() {
  [ -n "${SERVER:-}" ] && kill "$SERVER" 2>/dev/null
  tmux -L clarook-drive kill-server 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

command -v tmux >/dev/null || { echo "walkthrough: tmux is required"; exit 2; }
(cd "$REPO" && pnpm -s build) || { echo "walkthrough: build failed; fix it and rerun"; exit 2; }
node "$REPO/scripts/fake-model.mjs" "$PORT" >/dev/null 2>&1 &
SERVER=$!

step() { # step <名字> <命令…>:命令成功记 PASS,失败记 FAIL 并存当时的屏幕
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then
    echo "  PASS  $name"
  else
    local file="$DRIVE_OUT/FAIL-$(printf '%s' "$name" | tr -c 'A-Za-z0-9' '-').txt"
    echo "  FAIL  $name   screen: $file"
    screen > "$file"
    FAILED=$((FAILED + 1))
  fi
}

back() { # 连按 Esc 直到回到主输入(底部出现发送提示)
  local i=0
  while [ "$i" -lt 6 ] && ! screen | tail -3 | grep -qF "Enter send"; do
    keys Escape
    sleep 0.4
    i=$((i + 1))
  done
  screen | tail -3 | grep -qF "Enter send"
}

steps() { # steps <列> <行>
  local cols=$1 rows=$2 home="$WORK/home-$1" repo="$WORK/repo-$1"
  mkdir -p "$home/.clarook" "$repo"
  git init -q -b main "$repo"
  echo "hello" > "$repo/README.md"
  sed "s/4111/$PORT/" "$REPO/examples/config.demo.json" > "$home/.clarook/config.json"
  export DRIVE_OUT="$OUT/${cols}x${rows}" DRIVE_CWD="$repo"
  export DRIVE_ENV="HOME=$home CLAROOK_HOME=$home/.clarook CLAROOK_CONFIG=$home/.clarook/config.json CLAROOK_CREDENTIALS=$home/none.json"
  rm -rf "$DRIVE_OUT"
  # shellcheck source=scripts/tui-drive.sh
  source "$REPO/scripts/tui-drive.sh"
  echo "== ${cols}x${rows}"

  start "$cols" "$rows" --approve ask
  step "no trust question outside policy and readonly" waitfor "○ Ready" 20
  step "status bar shows the approval mode" waitfor "approve ask" 5

  lit "look around"
  keys Enter
  step "tool call opens the approval dialog" waitfor "Enter confirm · Esc deny" 20
  shot 02-approval >/dev/null
  keys 2
  keys Enter
  step "turn finishes after allowing the tool" waitany "○ Ready" 30
  step "status bar shows the estimated cost" waitfor "cost ≈" 5
  shot 03-done >/dev/null

  keys C-p
  step "Ctrl+P opens the palette" waitany "Selected 1/" 10
  shot 04-palette >/dev/null
  step "Esc closes the palette" back

  lit "/settings"
  keys Enter
  step "/settings opens" waitany "Selected 1/|settings" 10
  shot 05-settings >/dev/null
  step "Esc leaves settings" back

  lit "/inspect usage"
  keys Enter
  step "/inspect usage shows token counts" waitany "tok ·|requests" 10
  shot 06-usage >/dev/null
  back

  lit "/help"
  keys Enter
  step "/help opens" waitany "Esc back|/help" 10
  back

  lit "/quit"
  keys Enter
  sleep 0.5
  screen | grep -qF "Selected 1/" && keys Enter
  step "leaving prints the session line" waitany "Session: [0-9]+ requests" 15
  shot 07-exit >/dev/null
  stop

  # policy 模式在仓库根目录问一次;Esc 不记住,下次还问;选信任后不再问。
  start "$cols" "$rows" --approve policy
  step "trust dialog appears under policy" waitfor "Folder trust" 20
  keys Escape
  step "trust question offers two choices" waitfor "Not now" 10
  shot 08-trust >/dev/null
  keys Escape
  step "Esc continues without trust" waitfor "○ Ready" 15
  stop
  start "$cols" "$rows" --approve policy
  step "an undecided folder is asked again" waitfor "Folder trust" 20
  keys Escape
  waitfor "Trust this folder?" 10 >/dev/null
  keys Enter
  step "trusting continues to Ready" waitfor "○ Ready" 15
  stop
  start "$cols" "$rows" --approve policy
  step "a trusted folder is not asked" waitfor "○ Ready" 20
  step "no trust dialog on screen" bash -c "! tmux -L clarook-drive capture-pane -p -t s | grep -q 'Folder trust'"
  stop
}

steps 80 24
steps 60 20

echo
if [ "$FAILED" -eq 0 ]; then
  echo "walkthrough: all steps passed · screens in $OUT"
else
  echo "walkthrough: $FAILED step(s) failed · open the FAIL-*.txt screens above, fix, rerun"
  exit 1
fi
