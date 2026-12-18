#!/usr/bin/env bash
# 发版关卡的实机演练:在伪终端里驱动打包产物,对着本机假模型走一遍主要对话框,80×24 与 60×20 各一次。
# 不花钱、不读用户配置:用户目录、配置与凭据都指到临时目录,工作目录是一个新建的 git 仓库。
# 用法:bash scripts/walkthrough.sh [输出目录]   缺省 .preview/walkthrough;任何一步失败时退出码非零。
# 新功能进发版前在 steps() 里加一步:做一个动作,等一段屏幕上应当出现的文字。
set -u
# 会话目录只由临时的 CLAROOK_HOME 决定;外面设的 CLAROOK_SESSIONS 会让演练把会话写进真机目录。
unset CLAROOK_SESSIONS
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
  # 启动时的两行提示:配置里放一个拼错的键,用户目录里放一条上次终端丢失的记录。
  node -e '
    const fs = require("fs"), [config, crashes] = process.argv.slice(1);
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), defualt: "x" }, null, 2));
    fs.writeFileSync(crashes, JSON.stringify([{ timestamp: new Date().toISOString(), version: null, kind: "terminal_lost", reason: "SIGHUP", sessionFile: null }]));
  ' "$home/.clarook/config.json" "$home/.clarook/crashes.json"
  export DRIVE_OUT="$OUT/${cols}x${rows}" DRIVE_CWD="$repo"
  export DRIVE_ENV="HOME=$home CLAROOK_HOME=$home/.clarook CLAROOK_CONFIG=$home/.clarook/config.json CLAROOK_CREDENTIALS=$home/none.json"
  rm -rf "$DRIVE_OUT"
  # shellcheck source=scripts/tui-drive.sh
  source "$REPO/scripts/tui-drive.sh"
  echo "== ${cols}x${rows}"

  start "$cols" "$rows"
  step "starts without a trust question" waitfor "○ Ready" 20
  step "start says why the last run ended" waitfor "Clarook exited on" 5
  step "start reports the unknown config key" waitfor "Unknown key in" 5
  shot 01-start-notices >/dev/null

  lit "look around"
  keys Enter
  step "tool calls run without a dialog" waitany "○ Ready" 30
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

  lit "/pipeline"
  keys Enter
  step "/pipeline draws the stages" waitfor "Compaction" 10
  shot 05b-pipeline >/dev/null
  keys Right
  keys Enter
  step "a stage lists its alternatives" waitfor "Enter apply" 5
  shot 05c-pipeline-stage >/dev/null
  keys Escape
  step "Esc returns to the diagram" waitfor "Enter parts" 5
  # 网格与列表里连按 ↓ 都停在 Loop 站。
  for _ in 1 2 3 4 5 6 7 8; do keys Down; done
  keys Enter
  step "the Loop stage lists Review after a turn" waitfor "Review after a turn" 5
  shot 05c2-pipeline-loop >/dev/null
  keys Escape
  step "Esc leaves the pipeline" back

  # 假模型只读不写:/diff 应当说没有改动。
  lit "/diff"
  keys Enter
  step "/diff shows the session's file changes" waitany "No file changes recorded|files? ·" 10
  shot 05d-diff >/dev/null
  # 这个仓库没有受信:工作树页只说原因,不启动 git。
  keys Tab
  step "/diff working tree refuses git in an untrusted project" waitfor "Git runs only in trusted projects" 10
  shot 05d2-diff-untrusted >/dev/null
  step "Esc leaves /diff" back
  # /review 走同一道门槛:未受信时一行原因,不启动 git、不派审查者。
  lit "/review"
  keys Enter
  step "/review refuses git in an untrusted project" waitfor "Git runs only in trusted projects" 10

  # 旁问:假模型看到前面两个工具结果,给出结论;答案在浮层里,不进对话。
  lit "/btw what did you read?"
  keys Enter
  step "/btw opens the side question overlay" waitfor "Side question" 10
  step "/btw shows the answer and its cost line" waitfor "Not added to the conversation" 15
  shot 05e-btw >/dev/null
  step "Esc leaves /btw" back

  # 目标:一轮之后评估;假模型的评估回答已达成,目标结束。/goal 浮层给出条件、结果与评估花费。
  lit "/goal Summarize the README"
  keys Enter
  step "/goal runs a turn and then a check" waitfor "Goal check · round 1 · met" 30
  step "/goal ends when the check says met" waitfor "Goal met after 1 round" 10
  shot 05f-goal >/dev/null
  lit "/goal"
  keys Enter
  step "/goal shows the condition and the result" waitfor "ended · met" 10
  shot 05g-goal-overlay >/dev/null
  step "Esc leaves /goal" back

  # 循环:建好就先跑一次,对话里一行自动消息;状态栏倒计时;/loop 列出;/loop stop 停下并说明。
  lit "/loop 10m summarize the README"
  keys Enter
  step "the status bar counts down to the next run" waitany "Loop #1 · next in (9|10)m" 30
  # 窄屏上回答会把那一行顶出可见区:当前屏没有就往上翻一页再找,之后 Esc 回到底部。
  step "/loop ran once at once as an automated message" bash -c "for i in 1 2 3; do tmux -L clarook-drive capture-pane -p -t s | grep -q 'automated loop message' && exit 0; tmux -L clarook-drive send-keys -t s PageUp; sleep 0.4; done; exit 1"
  shot 05h-loop >/dev/null
  step "Esc returns to the live view" back
  lit "/loop"
  keys Enter
  step "/loop lists the loop" waitfor "fired 1×" 10
  shot 05i-loop-overlay >/dev/null
  step "Esc leaves /loop" back
  lit "/loop stop"
  keys Enter
  step "/loop stop stops it and says so" waitfor "Loop #1 stopped" 10

  lit "/inspect usage"
  keys Enter
  step "/inspect usage shows token counts" waitany "tok ·|requests" 10
  step "/inspect usage lists definitions never called" waitany "remove: /settings|was called or loaded" 10
  shot 06-usage >/dev/null
  back

  lit "/inspect timeline"
  keys Enter
  step "/inspect timeline draws the newest turn" waitany "turn [0-9]+ of [0-9]+" 10
  step "the timeline sums up model and tool time" waitany "model [0-9]+% · tools [0-9]+%" 5
  shot 06b-timeline >/dev/null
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

  # 项目带 .clarook 扩展和 .mcp.json:界面在同一页列出扩展和服务器命令再问;跳过不加载,也不启动服务器。
  # --trust 本次直接加载,不问,也不记住。
  mkdir -p "$repo/.clarook/extensions"
  echo 'export default () => ({});' > "$repo/.clarook/extensions/x.mjs"
  printf '{"mcpServers":{"probe":{"command":"touch","args":["%s"]}}}\n' "$WORK/mcp-started-$cols" > "$repo/.mcp.json"
  start "$cols" "$rows"
  step "project extension review appears" waitfor "Project extensions" 20
  step "review lists the .mcp.json server command" bash -c "for i in 1 2 3 4; do tmux -L clarook-drive capture-pane -p -t s | grep -q 'command: touch' && exit 0; tmux -L clarook-drive send-keys -t s PageDown; sleep 0.3; done; exit 1"
  shot 08-project-review >/dev/null
  keys Escape
  step "review asks whether to load" waitfor "Load project extensions?" 10
  keys Down
  keys Enter
  step "skipping continues to Ready" waitfor "○ Ready" 15
  step "skipping starts no MCP server" test ! -e "$WORK/mcp-started-$cols"
  stop
  rm "$repo/.mcp.json"
  start "$cols" "$rows" --trust
  step "--trust starts without the review" waitfor "○ Ready" 20
  step "no review on screen with --trust" bash -c "! tmux -L clarook-drive capture-pane -p -t s | grep -q 'Project extensions'"
  # 受信的仓库:/diff 的工作树页由 git 读出,README.md 与扩展文件都还没跟踪。
  lit "/diff"
  keys Enter
  step "/diff opens on the session page" waitfor "This session" 10
  keys Tab
  step "/diff working tree lists untracked files from git" waitfor "Untracked · 2 files" 15
  shot 09-diff-working-tree >/dev/null
  step "Esc leaves the working tree page" back
  # 受信仓库里 /review:假模型的审查者回一条发现;卡片列出它,发现作为一条自动消息进对话。
  lit "/review"
  keys Enter
  step "/review shows the reviewer's finding on a card" waitfor "Code review · 1 finding" 30
  step "/review adds the findings as one automated message" waitfor "findings added to the conversation" 10
  shot 10-review >/dev/null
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
