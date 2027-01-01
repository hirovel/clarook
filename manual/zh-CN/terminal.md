# 终端界面

## 选择主题

在 `/settings` 或配置里设置 `theme`。内置三套：`system`（见下文）、`eagle`（金雕，默认），羽金配天青的提示色；`raven`（渡鸦），深羽紫配钢蓝的提示色。Clarook 工作时，印章和状态行的扫光会依次经过羽毛在光下转动时泛出的颜色：渡鸦是靛、钢蓝、孔雀青、梅红，金雕是琥珀与麦秆黄。后两套结构相同，只有这两个色相不同；报错是红、成功是绿，两套一致。每套主题各有一组给暗色终端、一组给浅色终端。启动时 Clarook 向终端询问底色，选对应的一组，并把在这个底色上太淡的颜色调到够清楚，只改明度不改色相。终端 100 毫秒内没有回答时看 `COLORFGBG`，它也没有时按暗色处理。改动在下次启动时生效；用 `/reload` 可以立即生效，它会用新颜色重画整段对话。 运行中终端报告深浅切换时（DEC 2031；不支持的终端保持启动时的那组）也会换到另一组，屏幕上已有的文字原地换色。第三个内置主题 `system` 用终端自己的 16 色：强调色品红、报错红、提示黄、成功绿，次要文字变淡，正文用终端缺省前景色；不核对对比度，记号不在两色之间渐变。`clarook themes` 列出每个主题的来源（built-in、user、project、package）并标出被同名主题挡住的条目。内置名字优先于文件；文件之间按用户目录、已受信项目、包的顺序。`system` 的 HTML 导出使用固定的替身色表。

想用自己的配色，把文件存为 `~/.clarook/themes/名称.json`，再把 `theme` 设为该名称。Clarook 正用着这个主题时，保存文件就会给屏幕换色，已有的文字也换；写错的文件不生效，并用一行说明原因。项目和包里的主题要用 `/reload`。以一个内置色板为底，用六位十六进制值覆盖想改的角色：

```json
{ "base": "raven", "colors": { "accent": "#8fb4ff", "brand": "#8fb4ff" } }
```

角色按用途命名：`text`、`muted`、`subtle` 三档文字；`accent` 用于界面自己的标记（印章、调用与输入记号、光标），`accentDim` 是印章呼吸到最暗时的颜色；`brand` 用于产品名；`danger` 用于报错和需要你处理的事；`notice` 用于提示与变更；`success` 用于增行。所有角色都是前景色：Clarook 不铺任何底色，界面直接落在你终端的底上。内置主题的正文也用终端自己的前景色；自定义主题写了 `text` 才给正文上色。`base` 取 `eagle` 或 `raven`；没写的角色取它在你终端深浅下的那一组。未知角色、格式不对的颜色或未知主题名会在启动时报错。

`clarook themes` 列出主题。`clarook themes show [NAME]` 在终端里打印一屏样张，列出每个角色和用途；`clarook themes --html FILE` 把样张写成网页，调配色板时用它看效果最快。

## 选择动效的多少

Clarook 工作时，头部的印章会呼吸，状态行的文字上有一道光扫过：等模型时慢，收正文时快，跑工具时带副色。状态换字时只显现变了的部分；流式回复最新的几个字较淡，半秒内变干；工作结束时印章回到最亮。`animation` 设置决定保留多少：`smooth`（默认）每秒重画印章和状态行约十五次，`steady` 每秒两拍且没有其余效果，`off` 全部静止，用时仍然更新。连接较慢或觉得动效分散注意力时选 `steady` 或 `off`。设置在下次启动生效。

## 看每件事用了多久

工具运行时，状态行末尾写它已经运行多久，例如 `Tools · bash (1 pending) · 18s`。同时运行几个工具时写最久的那个。

用时 10 秒及以上的回合结束后留一行淡字：`Done in 42s · 14:05 · 6 requests · ≈$0.031 · 2 files +3 −1 · then 5 commands, last ✓`。时刻是回合结束的时间，不是当天就带上日期。被你打断的写 `Interrupted after`，请求失败的写 `Failed after`，到上限或进程中途退出而停下的写 `Stopped after`。接着是这个回合改了几个文件、增删几行；单击这一行在 `/diff` 里打开那个回合。最后一段是模型最后一次改文件之后跑了几条 shell 命令，以及最后一条的结果：`✓` 退出码是 0，`✗` 失败，`?` 被打断、超时或没有结果，`left running` 最后一步是起了一个留在后台的进程。`then no commands` 表示模型在那次改动之后没有跑命令。它只说跑了什么，不说明改对了。最后一次改动由命令自己做出、之后又没有别的命令时，不写这一段。你用 `!` 跑的命令和 `afterEdit` 的检查不算。没有改文件的回合两段都不写。更短的回合没有这一行。回合运行中排队的消息算在同一行里；之后唤醒 agent 的后台报告另有一行。

请求数是主会话的，包含自动压缩。花费与状态栏同一种估算，这一回合里派出的子 agent 另写一段，例如 `≈$0.031 + sub $0.081`，后台的那些晚些才结束也算。`/btw`、目标评估、缓存保活和手动 `/compact` 不属于回合。没有价格或用量不全时不写花费。放不下时先省请求数，再省时刻，然后是命令这一段。这一行由会话文件算出，重开会话时相同。

## 看懂主界面

顶上一行写模型、工作目录，以及 git 分支或工作树。窄终端里目录从左边缩短。

`── #3` 标出第三次请求从哪里开始。只有这次请求用的模型和上一次不同时，后面才写模型名。一次工具调用占一行：`»` 表示正在运行；跑完后同一行换成 `✓` 或 `✗`，末尾加上输出行数和用时，输出在它下面。同时运行的几个调用各有自己的一行和输出。

较早的步骤折成一行，例如 `≡ #2  bash  grep -rn retry src   1 call · in 762 · out 30 · cache 86%`。最近三步保持展开；`foldSteps` 改这个数，`0` 表示从不折起。每轮最后的答复不会自动折起。Shift+PgUp 选择请求，Enter 展开或折起。

输入框下面一行，左边是 Clarook 正在做什么，右边是读数：上下文、上一次请求的缓存比例、费用。放不下的读数不显示，先省掉不急的。用 `statusWidgets` 自己选了读数时一项都不省，在下面接着排。

## 看上下文短条

终端够宽时，状态栏的上下文数字后面有一根短条：`context ~48k/128k ███▊░░░╎░░`。填满的部分是已用的上下文，条里的 `╎` 是自动压缩开始的位置。供应商报告过用量之后才画。`/pipeline` 用数字写出压缩门槛。压缩完成后，它的卡片用同一比例画两根条：被替换的历史，和换上的摘要。

## 选择屏幕的重画方式

Clarook 只把两帧之间变了的字符格写给终端。一行里若有各终端宽度看法不一的字（例如带肤色的表情），这一行整行重写。如果仍然看到文字错位或残留字符，把 `redraw` 设为 `rows`：变了的行全部整行重写，输出量会大一些。

## 绘制 Mermaid 图

回复里的 Mermaid 代码块会画成由制表符号组成的图。`mermaid` 设置决定时机：`streaming`（默认）边收边画，`final` 在回复结束后画，`off` 保留原代码块。比正文栏更宽的图、渲染器排不出来的图保留为代码块。设置在下次启动生效。

## 回复里的代码块与链接

围栏标了 Clarook 认得的语言时，代码块按主题角色着色：关键字用 `accent`，字符串用 `success`，数字用 `notice`，注释用 `subtle`。没写语言或语言不认得的代码块保持一种颜色。设了 `NO_COLOR` 时一律不着色。代码块里看不见的字符和改变显示顺序的字符写成编号，例如 `\u202e`，因为代码会被复制去执行。回复的其他文字照原样显示。

`/copy` 把上一条回复或其中一个代码块复制到剪贴板。回复里有代码块时会问复制哪一个；`/copy 2` 直接复制第二个。

终端支持超链接时，回复里目标是网址、邮件地址、`file:` 地址或会话目录下真实存在的文件的链接可以点。找文件时忽略 `:12`、`#L12` 这类行号后缀。其他目标写在链接文字后面。

## 在终端里显示图片

终端支持 Kitty 图形协议或 iTerm2 内嵌图片协议时，工具结果和你自己消息里的图片会画在正文里，位于文字摘要下方。`inlineImages` 选择协议：`auto`（默认）按终端报告的能力来，`kitty` 或 `iterm2` 用于复用器遮住协议时强制指定，`off` 只留文字摘要。`imageWidthCells`（默认 60）限制图片宽度，单位是终端列。两项都在下次启动时生效。不支持这两种协议的终端显示与以前相同。子会话视图和检视器里的图片仍是文字。 支持 Kitty 图片协议的终端里，请求检视器（事件、消息、结果视图）和 `/tasks` 的日志视图也会在文字说明下面显示图片；滚动时裁剪，关闭查看器时撤掉。iTerm2 在这两个查看器里保持文字说明。 子 agent 里产生的图片会画进展开后的子会话块；折起与尾窗仍只显示一行说明。

## 找以前的文字

**在对话里找。** 全屏模式下 Ctrl+Shift+F 打开搜索框。终端不传这个键时，用 Ctrl+P 打开面板，选 **Find in conversation**。

**找以前的输入。** Alt+R（`app.history.search`），或面板里的 **Search earlier inputs**，列出你在这个目录里输入过的话：先是本会话，再是以前的会话，新的在前，相同的只列一次。输入的每个词都要出现。按 Enter 把选中的文字放进输入框，可以改完再发。列表在打开时从保存的会话文件读出，没有另外存一份。↑ 键只翻本会话的输入。

## 使用鼠标

全屏模式下滚轮滚动，拖动选中并复制，双击选词，三击选行。单击有四种作用：

- 点折起的步（`≡ #3 …`）把它展开；点展开的步的标题（`── #3`）把它折起。
- 点 `… +42 lines · Ctrl+O` 这样的行，只展开这一个结果或附件；点那次调用的一行，或点你那条消息的第一行，再折起。Ctrl+O 仍然折起或展开全部。
- 点输入框里的文字，光标移到那里。
- 点链接，包括调用那一行里的路径，打开链接。

在多数终端里，按住 Shift 拖动用的是终端自己的选择。

## 通知

一轮结束时，以及等你回答时，Clarook 发桌面通知。文字写明结果：`finished · 2m 10s`、`failed · 12s` 或 `interrupted`，标题写项目目录名。终端窗口标题也写这个目录名，运行中带已用时间。

缺省只在终端没有焦点时通知（`notify` 为 `unfocused`）。有的终端，以及没有写 `set -g focus-events on` 的 tmux，从不报告焦点；这时 Clarook 只在一轮超过 30 秒时通知。`always` 每轮都通知，`off` 不通知。

在 tmux 里，要让通知到达外层终端，在 `~/.tmux.conf` 里加 `set -g allow-passthrough on`。没有这一行时仍然有终端响铃。

## 挂起到 shell

按 Ctrl+Z 回到 shell，Clarook 在后台停住；运行 `fg` 回来。停住前 Clarook 会先复原终端，回来时整屏重画。从外部发 `SIGTSTP`（例如 `kill -TSTP`）效果相同。Windows 上不可用，这个动作在那里没有按键。按键名是 `app.suspend`。

退出时，整段对话会打印到普通屏幕上，之后仍可在终端里往上翻看。

关掉终端窗口会发 `SIGHUP`。Clarook 这时与收到 `SIGTERM` 一样收尾：会话保存，扩展收到 `session_shutdown`，退出码 129。终端没发信号就消失，表现为输入结束或读写终端出错时，Clarook 也这样处理。

终端丢失或崩溃（退出码 70）之后，下次启动界面会显示一行：时间、原因，以及恢复那份会话的 `clarook --resume` 命令。只显示一次。记录在 Clarook 用户目录的 `crashes.json`：七天内最近五次，每次记时间、类型、错误信息第一行、会话文件路径和版本，不含提示词、回答或文件内容；原因里形状像 key、令牌或网址中口令的部分会被遮掉。`clarook once` 与 RPC 模式不记也不显示，它们的退出码和 stderr 已经交给调用方。

## 把状态报给终端

支持 Program Status Protocol（OSC 7501）的终端能在标签上显示每个窗口在做什么。Clarook 启动时问一次，终端回答了才报：

| 状态 | 什么时候 | 文字 |
|---|---|---|
| `idle` | 没有东西在跑，或你停下了这一轮 | 会话名 |
| `working` | 一轮、一条 `!` 命令或一次压缩正在进行 | 会话名 |
| `blocked` | 有页面或表单在等你：项目信任是 `permission`，登录是 `auth`，其余是 `question` | 页面标题 |
| `done` | 一轮结束 | 会话名 |
| `error` | 一轮失败，或 Clarook 崩溃 | 错误的第一行 |

你的提问和模型的回答不会报出去。没有命名的会话不带文字。挂起、打开外部编辑器和退出时撤下状态；崩溃之后留着 `error`。

支持 Program Resume Protocol（OSC 7577）的终端会设 `OSC7577_TOKEN`。Clarook 这时把重新打开会话的命令交给它：`clarook --resume` 加会话文件的绝对路径，以及工作目录。终端重启后可以运行这条命令。切换会话时命令跟着换，你退出时撤回；关掉终端窗口或收到 `SIGTERM` 时保留。只在内存里的会话不报。其他启动参数不在这条命令里。界面启动时把 token 从自己的环境里删掉，命令、MCP 服务器和扩展在那里读不到。

在 tmux 和 screen 里两样都不发，因为几个窗格共用同一个外层终端。

## 改绑按键

应用按键是具名动作。`/help keys` 列出每个动作和它当前的键。要改某一个，在配置里加 `keybindings`：

```json
{ "keybindings": { "app.inspector": "ctrl+y", "app.clipboard.pasteImage": ["alt+v"], "app.images": [] } }
```

检视器、上下文工作台、任务面板、会话选择器、设置和其他对话框内部的按键也是具名动作（`app.inspector.*`、`app.tasks.*`、`app.session.*`、`app.settings.search`、`app.list.*`、`app.view.*`、`app.diff.*`），列表移动跟随 `tui.select.*`。只在某个界面内生效的动作可以和主屏动作共用一个键，但不能占用退出、保存、面板、检视器、上下文这五个键。

写了的值整体替换该动作的默认键。列表可以绑多个键，空列表停用这个动作。键写成 `修饰键+键`，修饰键有 `ctrl`、`shift`、`alt`、`super`，例如 `ctrl+shift+x`、`alt+enter`、`shift+pageUp`、`f5`。编辑器自己的 `tui.*` 动作（如 `tui.editor.undo`、`tui.input.newLine`）用同一张表。界面上的按键提示跟随你的绑定；设置项说明和 `--help` 文字写的是默认键。

Clarook 在启动时检查这张表，遇到未知动作、写法不对的键、两个应用动作共用一个键，或 `app.quit`、`app.interrupt` 没有键，会给出说明并退出。改动在下次启动时生效，也可以用 `/reload` 立即生效；重载时如果这张表有错，保留当前按键并给出原因。菜单、检视器和上下文工作台内部没有 `app.*` 或 `tui.*` 动作的按键是固定的。

命令面板 `app.palette` 用 Ctrl+P 打开。主输入框里 Ctrl+K 删到行尾、Ctrl+E 移到行尾，与常见编辑器相同；上下文工作台 `app.context` 用 Alt+E 打开。全屏模式下，输入框里有文字时 Home 与 End 在行内移动光标，输入框为空时把对话滚到顶或底。你自己绑到 `tui.altScreen.top`、`tui.altScreen.bottom` 的键始终滚动。Ctrl+L 打开模型选择（`app.model.select`）。`app.model.cycleForward` 与 `app.model.cycleBackward` 不开列表直接换模型，没有缺省按键（见[模型](models.md)）。Alt+T 轮换思考强度：auto、模型声明的各级、再回到 auto（`app.thinking.cycle`）。Ctrl+X 把上一条回复复制到剪贴板（`app.message.copy`）。Alt+↑ 把排队与暂停的消息拉回输入框，放在草稿前面（`app.message.dequeue`）。

输入框里有文字或图片时，Ctrl+C（`app.quit`）清空它；一轮正在运行时也一样，那一轮继续跑。撤销会把文字、粘贴块和图片都找回来。对话搜索框开着时，Ctrl+C 关掉搜索框，不动草稿。输入框为空时，Ctrl+C 询问是否退出，再按一次或选 **Exit** 就退出。想退出并留下没发送的草稿，用 Ctrl+P 打开面板，选 `/quit`；之后用 `clarook -c` 打开这个会话，草稿还在。

粘贴文字里的制表符会变成四个空格。要连同制表符一起发送，用 `@路径` 附上文件。

Windows 与 WSL 上有几个缺省键不同，因为 Windows Terminal 把 Alt+Enter 留给全屏：后续留言用 Ctrl+Q 排队，Alt+Q 拉回排队消息，撤销在 Windows 是 Ctrl+Z、在 WSL 是 Alt+Z。其他系统上撤销是 Ctrl+-。Clarook 根据 `WSL_DISTRO_NAME`、`WSL_INTEROP` 或 `WSLENV`，或者写着 Microsoft 或 WSL 的内核版本判断 WSL。`/help keys` 显示实际生效的键。

内置命令的参数在输入时可以补全：`/model`、`/login`、`/session`、`/inspect`，以及 `/set` 先补设置名、再补取值。

## 设置终端

有些键要终端报告带修饰键的按键才能送到 Clarook。启动时 Clarook 请求 Kitty 键盘协议；终端不提供时改为打开 xterm 的 `modifyOtherKeys`。两者都没有时，Shift+Enter 到达时与 Enter 相同，Ctrl+Shift+F（全屏模式下搜索对话）这类 Ctrl+Shift 组合要么变成普通的 Ctrl 键，要么根本收不到。

下面这些键在任何终端都能用：Ctrl+J 插入换行，End 或 Ctrl+E 移到行尾，Alt 组合以 Esc 加该键的形式到达。macOS 上要把终端的 Option 键设为 Meta（终端.app）或 Esc+（iTerm2），否则 Alt+E、Alt+T、Alt+R、Alt+Enter 到不了 Clarook。

在 tmux 里，只有 tmux 转发带修饰键的按键，Clarook 才收得到。tmux 3.2 及以上在 `~/.tmux.conf` 里加这两行即可：

```tmux
set -s extended-keys on
set -as terminal-features 'xterm*:extkeys'
```

加完重启 tmux 服务器。Clarook 既认 `modifyOtherKeys` 格式也认 CSI u 格式，所以 tmux 3.5 的 `extended-keys-format csi-u` 同样可用。

在 Windows Terminal 里，如果 Shift+Enter 仍然发出消息，在它的 `settings.json` 的 `actions` 列表里加下面这一项；Clarook 把 `ESC [13;2u` 读作 Shift+Enter：

```json
{ "command": { "action": "sendInput", "input": "\u001b[13;2u" }, "keys": "shift+enter" }
```

终端表明支持 24 位色时，Clarook 画 24 位色：`COLORTERM` 为 `truecolor` 或 `24bit`，`TERM` 以 `-direct` 结尾，或者是 Clarook 认得的终端（kitty、Ghostty、WezTerm、Warp、iTerm2、Windows Terminal、VS Code、Alacritty、JetBrains 的终端，以及 Windows 上的所有终端）。否则每种颜色取 256 种标准终端色里最近的一种，主题看起来略粗糙。在 tmux 里只看 `COLORTERM` 和以 `-direct` 结尾的 `TERM`。在 GNU screen 里只认以 `-direct` 结尾的 `TERM`，因为 screen 的 truecolor 选项不开时会丢掉 24 位色。终端支持 24 位色却没有表明时，在启动 Clarook 之前设 `COLORTERM=truecolor`。`system` 主题用终端自己的 16 色，不受影响。`clarook themes show` 与界面用同样的颜色深度。

## 在 Windows 上使用 PowerShell

原生 Windows 上，内置的 `bash` 工具运行 Git Bash。Clarook 先在 `%ProgramFiles%` 和 `%ProgramFiles(x86)%` 里找，再问 `PATH` 上的 `git` 自己装在哪里，最后取 `PATH` 上第一个不是 WSL 启动器（`System32` 或 `WindowsApps` 下的 bash.exe）的 `bash.exe`。要自己指定，把 `CLAROOK_SHELL` 设为一个 bash 可执行文件。找到的结果一直沿用，直到那个文件不在了。在 `defaults` 里设 `"powershell": true`，模型会另外得到一个 `powershell` 工具，用于依赖 PowerShell 模块或 Windows 原生命令的任务。再加 `"tools": { "disable": ["bash"] }`，模型就只有 PowerShell。你自己输入的 `!command` 仍然用 Bash。

Clarook 依次查找 `PATH` 上的 `pwsh.exe`、`%ProgramFiles%\PowerShell\7\pwsh.exe`、`PATH` 上的 `powershell.exe`、`%SystemRoot%` 下的 Windows PowerShell。设置 `CLAROOK_POWERSHELL` 可指定其他可执行文件。每次调用启动一个新进程，带 `-NoProfile -NonInteractive -ExecutionPolicy Bypass`，输出为 UTF-8；管理员强制的执行策略仍然有效。在其他系统上，只有 `CLAROOK_POWERSHELL` 指向一个可执行文件（例如装在那里的 `pwsh`）时这项设置才提供工具，否则不起作用。改动在下次启动生效。
