# 终端界面

## 选择主题

在 `/settings` 或配置里设置 `theme`。内置两套：`eagle`（金雕，默认），羽金配天青的提示色；`raven`（渡鸦），深羽紫配钢蓝的提示色。Clarook 工作时，印章和状态行的扫光会依次经过羽毛在光下转动时泛出的颜色：渡鸦是靛、钢蓝、孔雀青、梅红，金雕是琥珀与麦秆黄。两套结构相同，只有这两个色相不同；报错是红、成功是绿，两套一致。每套主题各有一组给暗色终端、一组给浅色终端。启动时 Clarook 向终端询问底色，选对应的一组，并把在这个底色上太淡的颜色调到够清楚，只改明度不改色相。终端 100 毫秒内没有回答时看 `COLORFGBG`，它也没有时按暗色处理。改动在下次启动时生效；用 `/reload` 可以立即生效，它会用新颜色重画整段对话。 运行中终端报告深浅切换时（DEC 2031；不支持的终端保持启动时的那组）也会换到另一组，屏幕上已有的文字原地换色。第三个内置主题 `system` 用终端自己的 16 色：强调色品红、报错红、提示黄、成功绿，次要文字变淡，正文用终端缺省前景色；不核对对比度，记号不在两色之间渐变。`clarook themes` 列出每个主题的来源（built-in、user、project、package）并标出被同名主题挡住的条目。内置名字优先于文件；文件之间按用户目录、已受信项目、包的顺序。`system` 的 HTML 导出使用固定的替身色表。

想用自己的配色，把文件存为 `~/.clarook/themes/名称.json`，再把 `theme` 设为该名称。以一个内置色板为底，用六位十六进制值覆盖想改的角色：

```json
{ "base": "raven", "colors": { "accent": "#8fb4ff", "brand": "#8fb4ff" } }
```

角色按用途命名：`text`、`muted`、`subtle` 三档文字；`accent` 用于界面自己的标记（印章、调用与输入记号、光标），`accentDim` 是印章呼吸到最暗时的颜色；`brand` 用于产品名；`danger` 用于报错和需要你处理的事；`notice` 用于提示与变更；`success` 用于增行。所有角色都是前景色：Clarook 不铺任何底色，界面直接落在你终端的底上。内置主题的正文也用终端自己的前景色；自定义主题写了 `text` 才给正文上色。`base` 取 `eagle` 或 `raven`；没写的角色取它在你终端深浅下的那一组。未知角色、格式不对的颜色或未知主题名会在启动时报错。

`clarook themes` 列出主题。`clarook themes show [NAME]` 在终端里打印一屏样张，列出每个角色和用途；`clarook themes --html FILE` 把样张写成网页，调配色板时用它看效果最快。

## 选择动效的多少

Clarook 工作时，头部的印章会呼吸，状态行的文字上有一道光扫过：等模型时慢，收正文时快，跑工具时带副色。状态换字时只显现变了的部分；流式回复最新的几个字较淡，半秒内变干；工作结束时印章回到最亮。`animation` 设置决定保留多少：`smooth`（默认）每秒重画印章和状态行约十五次，`steady` 每秒两拍且没有其余效果，`off` 全部静止，用时仍然更新。连接较慢或觉得动效分散注意力时选 `steady` 或 `off`。设置在下次启动生效。

## 选择屏幕的重画方式

Clarook 只把两帧之间变了的字符格写给终端。一行里若有各终端宽度看法不一的字（例如带肤色的表情），这一行整行重写。如果仍然看到文字错位或残留字符，把 `redraw` 设为 `rows`：变了的行全部整行重写，输出量会大一些。

## 绘制 Mermaid 图

回复里的 Mermaid 代码块会画成由制表符号组成的图。`mermaid` 设置决定时机：`streaming`（默认）边收边画，`final` 在回复结束后画，`off` 保留原代码块。比正文栏更宽的图、渲染器排不出来的图保留为代码块。设置在下次启动生效。

## 在终端里显示图片

终端支持 Kitty 图形协议或 iTerm2 内嵌图片协议时，工具结果和你自己消息里的图片会画在正文里，位于文字摘要下方。`inlineImages` 选择协议：`auto`（默认）按终端报告的能力来，`kitty` 或 `iterm2` 用于复用器遮住协议时强制指定，`off` 只留文字摘要。`imageWidthCells`（默认 60）限制图片宽度，单位是终端列。两项都在下次启动时生效。不支持这两种协议的终端显示与以前相同。子会话视图和检视器里的图片仍是文字。 支持 Kitty 图片协议的终端里，请求检视器（事件、消息、结果视图）和 `/tasks` 的日志视图也会在文字说明下面显示图片；滚动时裁剪，关闭查看器时撤掉。iTerm2 在这两个查看器里保持文字说明。 子 agent 里产生的图片会画进展开后的子会话块；折起与尾窗仍只显示一行说明。

## 挂起到 shell

按 Ctrl+Z 回到 shell，Clarook 在后台停住；运行 `fg` 回来。停住前 Clarook 会先复原终端，回来时整屏重画。从外部发 `SIGTSTP`（例如 `kill -TSTP`）效果相同。Windows 上不可用。按键名是 `app.suspend`。

## 改绑按键

应用按键是具名动作。`/help keys` 列出每个动作和它当前的键。要改某一个，在配置里加 `keybindings`： 检视器、上下文工作台、任务面板、会话选择器、设置和其他对话框内部的按键也是具名动作（`app.inspector.*`、`app.tasks.*`、`app.session.*`、`app.settings.search`、`app.list.*`、`app.view.*`），列表移动跟随 `tui.select.*`。只在某个界面内生效的动作可以和主屏动作共用一个键，但不能占用退出、保存、面板、检视器、上下文这五个键。`/help keys` 列出每个动作当前的键。

```json
{ "keybindings": { "app.inspector": "ctrl+y", "app.clipboard.pasteImage": ["alt+v"], "app.images": [] } }
```

写了的值整体替换该动作的默认键。列表可以绑多个键，空列表停用这个动作。键写成 `修饰键+键`，修饰键有 `ctrl`、`shift`、`alt`、`super`，例如 `ctrl+shift+x`、`alt+enter`、`shift+pageUp`、`f5`。编辑器自己的 `tui.*` 动作（如 `tui.editor.undo`、`tui.input.newLine`）用同一张表。界面上的按键提示跟随你的绑定；设置项说明和 `--help` 文字写的是默认键。

Clarook 在启动时检查这张表，遇到未知动作、写法不对的键、两个应用动作共用一个键，或 `app.quit`、`app.interrupt` 没有键，会给出说明并退出。改动在下次启动时生效，也可以用 `/reload` 立即生效；重载时如果这张表有错，保留当前按键并给出原因。菜单、检视器和上下文工作台内部没有 `app.*` 或 `tui.*` 动作的按键是固定的。

命令面板 `app.palette` 用 Ctrl+P 打开，Ctrl+K 删到行尾（`tui.editor.deleteToLineEnd`）。在主输入框里，应用按键 `app.context`（Ctrl+E）先于编辑器处理，所以编辑器的 `tui.editor.cursorLineEnd`（Ctrl+E）只在消息编辑等文字对话框里生效。在主输入框里用 End 跳到行尾，或者改绑其中一边。

## 在 Windows 上使用 PowerShell

原生 Windows 上，内置的 `bash` 工具运行 Git Bash。在 `defaults` 里设 `"powershell": true`，模型会另外得到一个 `powershell` 工具，用于依赖 PowerShell 模块或 Windows 原生命令的任务。再加 `"tools": { "disable": ["bash"] }`，模型就只有 PowerShell。你自己输入的 `!command` 仍然用 Bash。

Clarook 依次查找 `PATH` 上的 `pwsh.exe`、`%ProgramFiles%\PowerShell\7\pwsh.exe`、`PATH` 上的 `powershell.exe`、`%SystemRoot%` 下的 Windows PowerShell。设置 `CLAROOK_POWERSHELL` 可指定其他可执行文件。每次调用启动一个新进程，带 `-NoProfile -NonInteractive -ExecutionPolicy Bypass`，输出为 UTF-8；管理员强制的执行策略仍然有效。这项设置在其他系统上被忽略，下次启动生效。
