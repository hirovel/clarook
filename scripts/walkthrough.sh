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
# 每次演练、每种尺寸用自己的 tmux 套接字:同时跑不会互相杀掉界面。
SOCKET="clarook-walk-$$"
WORK="$(mktemp -d)"
FAILED=0

cleanup() {
  [ -n "${SERVER:-}" ] && kill "$SERVER" 2>/dev/null
  for cols in 80 60; do tmux -L "$SOCKET-$cols" kill-server 2>/dev/null; done
  rm -rf "$WORK"
}
trap cleanup EXIT

command -v tmux >/dev/null || { echo "walkthrough: tmux is required"; exit 2; }
(cd "$REPO" && pnpm -s build) || { echo "walkthrough: build failed; fix it and rerun"; exit 2; }
port_open() { node -e 'const s = require("net").connect(+process.argv[1], "127.0.0.1", () => { s.end(); process.exit(0); }); s.on("error", () => process.exit(1));' "$PORT"; }
# 端口先前就有人听着,演练会对着别的进程跑:先查,占用就停。
port_open && { echo "walkthrough: port $PORT is already in use; stop the process listening there and rerun"; exit 2; }
node "$REPO/scripts/fake-model.mjs" "$PORT" >/dev/null 2>&1 &
SERVER=$!
# 等假模型的端口能连上再开界面:进程提前退出或 10 秒还连不上都报错退出。
for i in $(seq 50); do
  kill -0 "$SERVER" 2>/dev/null || { echo "walkthrough: the fake model exited at start; run node scripts/fake-model.mjs $PORT to see why"; exit 2; }
  port_open && break
  [ "$i" -eq 50 ] && { echo "walkthrough: the fake model is not listening on port $PORT after 10 s"; exit 2; }
  sleep 0.2
done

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

clickon() { # clickon <文字>:左键点屏幕上最后一处写着它的地方
  local at
  at=$(screen | grep -nF -- "$1" | tail -1 | cut -d: -f1)
  [ -n "$at" ] || return 1
  lit "$(printf '\033[<0;4;%dM\033[<0;4;%dm' "$at" "$at")"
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
  export DRIVE_OUT="$OUT/${cols}x${rows}" DRIVE_CWD="$repo" DRIVE_SOCKET="$SOCKET-$cols"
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
  step "status bar shows the estimated cost" waitfor "≈$" 5
  step "a finished call shares one line with its result" waitany "✓ [a-z]+  .*[0-9]+ lines?" 5
  shot 03-done >/dev/null
  step "a step heading can be clicked" clickon "── #"
  step "the clicked step folds to one line" waitfor "≡ #" 5
  step "the folded step can be clicked" clickon "≡ #"
  step "the clicked step opens again and stays in view" waitfor "Esc return live" 5
  step "Esc returns to the newest lines" back

  lit "a draft to keep"
  step "the draft is in the input" waitfor "a draft to keep" 5
  keys C-c
  step "Ctrl+C clears the draft without asking to quit" bash -c "sleep 0.5; tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -qF 'Enter send' && ! tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -qF 'a draft to keep'"
  keys C-_
  step "undo brings the draft back" waitfor "a draft to keep" 5
  keys C-c

  keys C-p
  step "Ctrl+P opens the palette" waitany "1/" 10
  shot 04-palette >/dev/null
  step "Esc closes the palette" back

  lit "/settings"
  keys Enter
  step "/settings opens" waitany "1/|settings" 10
  shot 05-settings >/dev/null
  step "Esc leaves settings" back

  lit "/settings shellOutput"
  keys Enter
  step "/settings shellOutput opens the output limit" waitfor "Command output limit" 10
  step "Esc leaves the output limit" back

  lit "/settings sessionSync"
  keys Enter
  step "/settings sessionSync opens the sync level" waitfor "Sync the session" 10
  shot 05b-session-sync >/dev/null
  step "Esc leaves the sync level" back

  lit "/pipeline"
  keys Enter
  step "/pipeline draws the stages" waitfor "Compaction" 10
  # 窄屏的列表直接写原因;这时历史还短,没有可压的。
  step "/pipeline says why nothing can be compacted" waitfor "nothing older" 5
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

  # 没有可压的:说原因,不发摘要请求。
  lit "/compact"
  keys Enter
  step "/compact without older history sends nothing" waitfor "compact unchanged" 5
  shot 05c3-compact >/dev/null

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
  step "/loop ran once at once as an automated message" bash -c "for i in 1 2 3; do tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -q 'automated loop message' && exit 0; tmux -L $DRIVE_SOCKET send-keys -t s PageUp; sleep 0.4; done; exit 1"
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
  shot 06-usage >/dev/null
  keys End
  step "/inspect usage lists definitions never called" waitany "remove: /settings|was called or loaded" 10
  keys Right Right
  step "the next overview pages open with the arrow keys" waitfor "Overview  prompt" 5
  back
  lit "/inspect usage-all"
  keys Enter
  step "/inspect usage-all draws the calendar of all sessions" waitfor "tokens/day" 10
  shot 06a-usage-all >/dev/null
  back

  lit "/inspect timeline"
  keys Enter
  step "/inspect timeline draws the newest turn" waitany "turn [0-9]+ of [0-9]+" 10
  step "the timeline sums up model and tool time" waitany "model [0-9]+% · tools [0-9]+%" 5
  shot 06b-timeline >/dev/null
  keys Home Enter
  step "Enter on a timeline row opens its request" waitany "Request #[0-9]+" 5
  keys t
  step "t on a request returns to its timeline row" waitany "› model [0-9]+" 5
  back

  # 检视器:Ctrl+R 打开请求列表,页头一行写着怎么回去。
  keys C-r
  step "Ctrl+R opens the inspector on the request list" waitfor "Inspector · Ctrl+R" 10
  step "each request row draws its input" waitany "#[0-9]+ .*[█░]" 5
  shot 06c-inspector >/dev/null
  step "Esc closes the inspector" back

  # 上下文编辑工作台:只看不改,Esc 直接退出。
  keys M-e
  step "Alt+E opens the context workbench" waitfor "Context · Next request" 10
  shot 06d-context >/dev/null
  step "Esc leaves the workbench without edits" back

  lit "/session tree"
  keys Enter
  step "/session tree opens" waitfor "Session tree ·" 10
  step "the tree shows the current position" waitfor "Current position" 5
  shot 06e-session-tree >/dev/null
  step "Esc leaves the tree" back
  sleep 0.6
  keys Escape
  sleep 0.1
  keys Escape
  step "double Esc on the empty input opens the tree" waitfor "Session tree ·" 10
  step "Esc leaves the tree again" back

  lit "one line of @README.md#1 please"
  keys Enter
  step "a line range of a file is attached" waitfor "README.md#1 · 1 line" 15
  step "the turn with the attachment ends" waitany "○ Ready" 30
  keys M-r
  step "Alt+R lists earlier inputs" waitfor "look around" 10
  lit "look ARO"
  step "every typed word must occur" waitfor "1/1" 5
  shot 06f-earlier-inputs >/dev/null
  keys Enter
  step "the chosen input is back in the editor" bash -c "sleep 0.5; tmux -L $DRIVE_SOCKET capture-pane -p -t s | tail -6 | grep -qF 'look around'"
  keys C-c

  # 这一段没有开 --subagent:列表是空的;有任务的列表、详情与日志在受信那一段看。
  lit "/tasks"
  keys Enter
  step "/tasks shows the empty state" waitfor "No tasks in this session yet" 10
  step "Esc leaves /tasks" back

  lit "/model"
  keys Enter
  step "/model lists the fake model" waitfor "› local-fake/fake-agent" 10
  shot 06f-model >/dev/null
  step "Esc leaves /model" back

  # 只打开看供应商列表,不输入任何 key。
  lit "/login"
  keys Enter
  step "/login lists the providers" waitfor "Set up a provider" 10
  step "/login shows the configured provider" waitfor "1. local-fake" 5
  shot 06g-login >/dev/null
  step "Esc leaves /login" back

  # 见到 "(久)" 先写一个文件,再起一个后台进程再等 11 秒:状态行写工具已跑多久,够长的回合结束时留一行。
  lit "(久) start a server"
  keys Enter
  step "the status line counts how long the tool has run" waitany "Tools · bash \(1 pending\) · [0-9]+s" 10
  # 这一轮没结束就换模型:这次请求照旧,下一次用新的;再换回来,后面的步骤不受影响。
  lit "/model local-fake/fake-agent-mini"
  keys Enter
  step "a running turn can switch models" waitfor "from the next request" 5
  # 两种宽度都要看得到改完之后跑了什么:放不下时先省请求数与时刻。
  step "a long turn ends with its duration and what ran after the change" waitany "Done in 1[0-9]s · .*1 file \+1 −0 · then 1 command ✓" 30
  shot 06h-turn-line >/dev/null
  lit "/model local-fake/fake-agent"
  keys Enter
  # 命令返回后还活着的进程:状态行计数,/tasks 列出,x 停掉;退出时仍在跑的写一行。
  step "the status line counts the background process" waitfor "Background: 1 process" 5
  lit "/tasks"
  keys Enter
  step "/tasks lists the background process" waitfor "Process · running" 10
  shot 06i-process >/dev/null
  keys x
  step "x stops the background process" waitfor "No tasks in this session yet" 10
  step "Esc leaves /tasks again" back
  lit "!sleep 20 > /dev/null 2>&1 &"
  keys Enter
  step "a user command leaves a process too" waitfor "Background: 1 process" 10

  lit "/help"
  keys Enter
  step "/help opens at its first line" waitfor "Messages, tool results and edits" 10
  shot 06c-help >/dev/null
  back

  lit "/session tree"
  keys Enter
  waitfor "Session tree ·" 10
  lit "User one line of"
  sleep 0.3
  keys Enter
  step "a sent message offers to be edited" waitfor "Edit and resend" 10
  keys Enter
  step "its text is back in the input" bash -c "sleep 0.8; tmux -L $DRIVE_SOCKET capture-pane -p -t s | tail -6 | grep -qF 'one line of @README.md#1'"
  step "the screen says where the later messages went" waitany "[0-9]+ messages? on other" 5
  shot 06j-edit-resend >/dev/null
  keys C-c

  lit "/quit"
  keys Enter
  sleep 0.5
  screen | grep -qF "1/" && keys Enter
  step "leaving prints the session line" waitany "Session: [0-9]+ requests" 15
  step "leaving names the process still running" waitfor "Still running: sleep 20" 5
  shot 07-exit >/dev/null
  stop

  # 恢复刚才的会话,命令行给的输出上限盖过它记录的 50 KiB:600 行里只留末尾 1 KiB。
  start "$cols" "$rows" -c --shell-output 1
  step "-c resumes the session" waitfor "○ Ready" 20
  lit "!seq 1 600"
  keys Enter
  step "a resumed session takes --shell-output" waitany "^ *345 *$" 10
  shot 07b-resume-limit >/dev/null
  stop

  # 项目带 .clarook 扩展和 .mcp.json:界面在同一页列出扩展和服务器命令再问;跳过不加载,也不启动服务器。
  # --trust 本次直接加载,不问,也不记住。
  mkdir -p "$repo/.clarook/extensions"
  echo 'export default () => ({});' > "$repo/.clarook/extensions/x.mjs"
  printf '{"mcpServers":{"probe":{"command":"touch","args":["%s"]}}}\n' "$WORK/mcp-started-$cols" > "$repo/.mcp.json"
  start "$cols" "$rows"
  step "project extension review appears" waitfor "Project extensions" 20
  step "review lists the .mcp.json server command" bash -c "for i in 1 2 3 4; do tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -q 'command: touch' && exit 0; tmux -L $DRIVE_SOCKET send-keys -t s PageDown; sleep 0.3; done; exit 1"
  shot 08-project-review >/dev/null
  keys Escape
  step "review asks whether to load" waitfor "Load project extensions?" 10
  keys Down
  keys Enter
  step "skipping continues to Ready" waitfor "○ Ready" 15
  sleep 1 # 服务器在后台连接,命令要稍后才会留下痕迹
  step "skipping starts no MCP server" test ! -e "$WORK/mcp-started-$cols"
  # 会话里的 /trust 走同一页审核;受信之后服务器才启动,对话不用重开。
  lit "/trust"
  keys Enter
  step "/trust opens the same review" waitfor "Project extensions" 15
  shot 08b-trust-review >/dev/null
  keys Escape
  step "/trust asks before it loads anything" waitfor "Load project extensions?" 10
  step "nothing started before the answer" test ! -e "$WORK/mcp-started-$cols"
  keys Enter
  step "after /trust the project's server starts" bash -c "for i in \$(seq 40); do test -e '$WORK/mcp-started-$cols' && exit 0; sleep 0.25; done; exit 1"
  step "the session is ready again" waitfor "○ Ready" 15
  # 后面的 --trust 要在没记住的目录里才说明问题。
  node -e 'const fs = require("fs"), f = process.argv[1], c = JSON.parse(fs.readFileSync(f, "utf8")); delete c.projectExtensionTrust; fs.writeFileSync(f, JSON.stringify(c, null, 2));' "$home/.clarook/config.json"
  stop
  rm "$repo/.mcp.json"
  # --subagent 给模型 task 工具,后面 /tasks 才有一条子 agent 记录。
  start "$cols" "$rows" --trust --subagent
  step "--trust starts without the review" waitfor "○ Ready" 20
  step "no review on screen with --trust" bash -c "! tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -q 'Project extensions'"
  # 受信的仓库:/diff 的工作树页由 git 读出,README.md、long-turn.md 与扩展文件都还没跟踪。
  lit "/diff"
  keys Enter
  step "/diff opens on the session page" waitfor "This session" 10
  keys Tab
  step "/diff working tree lists untracked files from git" waitfor "Untracked · 3 files" 15
  shot 09-diff-working-tree >/dev/null
  step "Esc leaves the working tree page" back
  # 受信仓库里 /review:假模型的审查者回一条发现;卡片列出它,发现作为一条自动消息进对话。
  lit "/review"
  keys Enter
  step "/review shows the reviewer's finding on a card" waitfor "Code review · 1 finding" 30
  step "/review adds the findings as one automated message" waitfor "findings added to the conversation" 10
  shot 10-review >/dev/null
  # 假模型见到 "(写)" 先 write 再 edit 一个文件:/files 按用户消息列出这次改动。
  lit "(写) make notes"
  keys Enter
  step "a turn writes and edits a file" waitfor "改好了" 30
  lit "/files"
  keys Enter
  step "/files opens" waitfor "Files  file changes" 10
  step "/files offers to restore before the message" waitfor "Restore files to here" 5
  shot 11-files >/dev/null
  step "Esc leaves /files" back
  # 见到 "(改)" 用 bash 改 README.md:受信的 git 仓库里,/diff 第一页也列出它。
  lit "(改) change it with a command"
  keys Enter
  step "a turn changes a file with bash" waitfor "用命令改好了" 30
  lit "/diff"
  keys Enter
  step "/diff lists the file the command changed" waitfor "README.md  +1 −0 · changed while bash ran" 10
  shot 11b-diff-shell >/dev/null
  # 逐个回合看,在行上写批注,分支页,再把批注放进输入框。
  keys "["
  step "[ shows only the last turn that changed files" waitfor "Turn " 5
  shot 11c-diff-turn >/dev/null
  keys a
  step "a shows all turns again" waitfor "All turns" 5
  keys c
  lit "check this"
  keys Enter
  step "c comments on the selected line" waitfor "1 comment" 5
  keys Tab
  sleep 0.3
  keys Tab
  step "the third page of /diff is the branch" waitfor "[Branch]" 5
  step "the branch page ends reading" waitfor "This repository has no commits yet" 10
  shot 11d-diff-branch >/dev/null
  keys s
  step "s puts the comment in the input" waitfor "check this" 5
  shot 11e-diff-comment >/dev/null
  keys C-c
  step "Ctrl+C clears the comment" bash -c "sleep 0.5; ! tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -qF 'check this'"
  # 见到 "(派)" 调一次 task:/tasks 列出这个子 agent,Enter 看结果,l 看日志。
  lit "(派) delegate"
  keys Enter
  step "a turn runs a sub-agent" waitfor "子任务已经交出去了" 30
  lit "/tasks"
  keys Enter
  # 前面 /review 的审查者是 sub #1,列在最后;这次派的是 sub #2,打开时就选中它。
  step "/tasks lists the review run" waitfor "review · sub #1 · Completed" 10
  step "/tasks lists the finished sub-agent" waitfor "✓ sub #2 · Completed" 5
  shot 12-tasks >/dev/null
  step "the sub-agent is selected first" waitfor "› ✓ sub #2" 5
  keys Enter
  step "Enter shows the task's result" waitfor "l log · Esc back" 5
  step "the result is on the first screen" waitfor "结论" 5
  shot 12a-task-result >/dev/null
  keys l
  step "l shows the task's log" waitfor "l result · Esc back" 5
  step "the log starts with the sub-agent's session" waitfor "session/start ·" 5
  shot 12b-task-log >/dev/null
  # 60×20 上第一段请求在下一屏。
  step "the log is divided by request" bash -c "for i in 1 2 3; do tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -q -- '── Request #1' && exit 0; tmux -L $DRIVE_SOCKET send-keys -t s PageDown; sleep 0.4; done; exit 1"
  shot 12b2-task-log-cards >/dev/null
  step "Esc leaves /tasks" back
  # 运行中的子 agent:详情页有输入行,x、l、S 都是普通字母;话在它下一次请求前送到,父结果引用原文。
  lit "(派慢) delegate"
  keys Enter
  step "the slow sub-agent starts" waitfor "sub #3" 10
  lit "/tasks"
  keys Enter
  step "/tasks selects the running sub-agent" waitfor "› ● sub #3" 10
  keys Enter
  step "a running sub-agent has an input row" waitfor "Message to sub #3" 5
  lit "fix x l S"
  step "letters go to the row and stop nothing" waitfor "fix x l S" 5
  keys Enter
  step "the message waits for the next request" waitfor "Waiting to be read" 5
  shot 12b3-task-message >/dev/null
  step "the sub-agent reads the message" waitfor "Read by the sub-agent" 20
  # 详情页底部也写着 Enter send,back 会误以为已回到主输入:先回列表。
  keys Escape
  step "Esc returns to the list" waitfor "Selected" 5
  step "Esc leaves /tasks after writing" back
  step "the slow sub-agent returns" waitfor "慢的子任务回来了" 20
  stop

  # 读不了的子会话文件不挡父会话:往一个子 agent 的会话文件中间插一行坏内容,续接照常打开,对话里和 /tasks 里各有一行说明。
  local child
  child="$(find "$home/.clarook/sessions" -name '*-sub-*.jsonl' | sort | tail -1)"
  { head -n 1 "$child"; echo "not json"; tail -n +2 "$child"; } > "$child.tmp" && mv "$child.tmp" "$child"
  start "$cols" "$rows" --trust --subagent --continue
  step "resuming with an unreadable sub-session file still opens" waitfor "○ Ready" 20
  step "the resume says which sub-session was left out" waitfor "Sub-session sub-" 5
  lit "/tasks"
  keys Enter
  step "/tasks names the unreadable sub-session" waitfor "✗ Sub-session" 10
  shot 12c-tasks-unreadable >/dev/null
  step "Esc leaves /tasks" back
  stop

  # --worktree:受信仓库里从 HEAD 新建工作树和分支,会话在里面跑;没有改动就在退出时删掉。需要至少一个提交。
  local wt="$WORK/wt-$cols"
  mkdir -p "$wt"
  git init -q -b main "$wt"
  echo "hello" > "$wt/README.md"
  git -C "$wt" add README.md
  git -C "$wt" -c user.name=walkthrough -c user.email=walkthrough@example.invalid -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -q -m init
  DRIVE_CWD="$wt"
  start "$cols" "$rows" --trust --worktree wt-walk
  step "--worktree starts in a new worktree" waitfor "○ Ready" 20
  # 工作树说明之后还有上次退出与配置键两条提示,窄屏上把它顶出可见区:当前屏没有就往上翻一页再找,之后 Esc 回到底部。
  step "the header shows the worktree and its branch" waitfor "worktree wt-walk · worktree-wt-walk" 5
  step "the start note says when the worktree is removed" bash -c "for i in 1 2 3; do tmux -L $DRIVE_SOCKET capture-pane -p -t s | grep -q 'On exit it is removed' && exit 0; tmux -L $DRIVE_SOCKET send-keys -t s PageUp; sleep 0.4; done; exit 1"
  shot 13-worktree >/dev/null
  step "Esc returns to the live view" back
  step "git lists the worktree" bash -c "git -C '$wt' worktree list | grep -q '\[worktree-wt-walk\]'"
  lit "/quit"
  keys Enter
  sleep 0.5
  screen | grep -qF "1/" && keys Enter
  step "leaving removes the unchanged worktree" waitfor "Worktree wt-walk removed" 15
  step "the worktree and its branch are gone" bash -c "test ! -e '$wt/.clarook/worktrees/wt-walk' && test -z \"\$(git -C '$wt' branch --list worktree-wt-walk)\""
  shot 14-worktree-exit >/dev/null
  stop

  # MCP 服务器在后台连接:界面立刻可用,第一次请求等声明给模型的那台,状态栏写着在等谁。
  printf '{"mcpServers":{"slow":{"command":"sh","args":["-c","sleep 5; exec node \\"$0\\" --era modern --tools 1 --interactive","%s"],"exposure":"direct"}}}\n' "$REPO/tests/helpers/mcp-server.mjs" > "$wt/.mcp.json"
  start "$cols" "$rows" --trust
  step "the session opens while an MCP server connects" waitfor "○ Ready" 4
  lit "look around"
  keys Enter
  step "the first request says which server it waits for" waitfor "Connecting MCP server slow" 3
  shot 15-mcp-connecting >/dev/null
  # 不看“ready”那一行:屏幕矮时它很快滚走;/mcp 那一步核对服务器已就绪。
  step "the turn runs after the server is ready" waitfor "≈$" 30
  # 花费在第一次请求返回时就有了;等回合结束,后面的输出才不会把 /mcp 的列表顶出矮屏幕。
  step "the turn ends" waitfor "○ Ready" 20
  lit "/mcp"
  keys Enter
  step "/mcp shows the server's declared tools" waitfor "declared ·" 5
  shot 16-mcp >/dev/null
  step "Esc leaves /mcp" back
  # 服务器向用户要输入:弹出表单并写明是谁在问;太短的留在表单里,补全后交给服务器。
  lit "(问) ask the server"
  keys Enter
  step "a form names the server that asks" waitfor "MCP server slow asks for input" 15
  shot 17-mcp-form >/dev/null
  sleep 0.6 # 表单弹出后半秒内不收回车
  lit "w"
  keys Enter Enter
  step "a value that is too short stays in the form" waitfor "Enter at least 2" 5
  lit "eb"
  keys Enter Enter
  step "the answer reaches the server" waitfor "服务器拿到了回答" 15
  step "the turn ends after the form" waitfor "○ Ready" 20
  # 界面开着时从另一个终端看:列出这个会话;再打开同一个文件会被拒绝,并给出只读查看的命令。
  local live
  # shellcheck disable=SC2086
  live="$(env $DRIVE_ENV node "$REPO/bin/clarook.js" sessions --open --json | node -pe 'JSON.parse(require("fs").readFileSync(0, "utf8"))[0].file')"
  # shellcheck disable=SC2086
  step "sessions --open lists the open session" bash -c "env $DRIVE_ENV node '$REPO/bin/clarook.js' sessions --open | grep -q '1 open session'"
  # shellcheck disable=SC2086
  step "opening it twice names clarook inspect" bash -c "cd '$repo' && env $DRIVE_ENV node '$REPO/bin/clarook.js' --trust --resume '$live' -p hi 2>&1 | grep -q 'clarook inspect'"
  # 空输入时第二次 Ctrl+C 直接退出,并给出接着做的命令。
  keys C-c
  step "Ctrl+C on an empty input asks first" waitfor "Ctrl+C" 5
  shot 18-exit-question >/dev/null
  keys C-c
  step "Ctrl+C again exits and says how to continue" waitfor "clarook -c" 10
  step "that exit is a normal one" waitfor "EXITED-0" 10
  step "no session is open after the exit" bash -c "env $DRIVE_ENV node '$REPO/bin/clarook.js' sessions --open | grep -q 'No session is open'"
  stop

  # 第二个终端里的检视器:打开这个目录最新的会话,只读,Ctrl+C 退出。
  start "$cols" "$rows" inspect
  step "clarook inspect opens the newest session read-only" waitfor "read-only" 15
  step "it lists the requests of that session" waitany "#1 .*[█░]" 5
  shot 19-inspect >/dev/null
  keys C-c
  step "Ctrl+C leaves clarook inspect" waitfor "EXITED-0" 10
  stop
}

# 两种尺寸同时跑,各自的目录、界面与失败数互不相干;输出先存下,跑完按顺序打印。
(steps 80 24; exit "$FAILED") > "$WORK/80.log" 2>&1 &
wide=$!
(steps 60 20; exit "$FAILED") > "$WORK/60.log" 2>&1 &
narrow=$!
wait "$wide"; FAILED=$?
wait "$narrow"; FAILED=$((FAILED + $?))
cat "$WORK/80.log" "$WORK/60.log"

echo
if [ "$FAILED" -eq 0 ]; then
  echo "walkthrough: all steps passed · screens in $OUT"
else
  echo "walkthrough: $FAILED step(s) failed · open the FAIL-*.txt screens above, fix, rerun"
  exit 1
fi
