# 配置组合

`/settings` 分开当前会话与已保存默认值。勾选工具和自动技能范围，配置技能目录、模型思考强度和上下文策略。状态栏提供布局预览与组件开关，组合可保存为命名预设，随时加载。

首次启动时 Clarook 写出 `config.json`：缺省模型、内置供应商和空的 `defaults`。`defaults` 里没写的设置用内置缺省值，以后的版本改了缺省值，你这里跟着变。在 `/settings` 里保存一项设置，只把这一个键写进 `defaults`。写进去的值一直有效，直到你改掉或删掉。在 `/settings` 里把一项恢复成推荐值，或载入 `recommended` 方案，会把这个键从 `defaults` 里删掉，它就重新跟随内置缺省值。早先版本生成的配置文件在 `defaults` 下列着全部内置缺省值，这些值保持原样；删掉某个键，它就重新跟随内置缺省值。

会话中尽量保持工具定义稳定。单次任务的偏好写进消息；需要改变工具的一般使用建议时，再编辑描述。定义变化可能减少提示词缓存复用。MCP 刷新会保留已有工具的相对顺序，同时应用新的定义和执行器。

配置文件或已受信项目的 `.clarook/settings.json` 里有 Clarook 不认识的键时，启动时报一次，然后忽略，照常启动。每个文件一行，写文件的完整路径，例如 `Unknown key in /home/you/.clarook/config.json: defaults.compactionReserv (did you mean compactionReserve?) · ignored`。列出前五个键，其余只报个数。界面里显示在对话流中；`clarook once` 和 RPC 模式打到 stderr。由你自己取名的部分不检查：供应商、预设、模型价格、`extraBody` 与 `extraHeaders`、工具名、技能来源、扩展选项、`mcp` 与 `packages` 的条目、按键。已从 Clarook 移除的键仍然让启动报错，并说明换成什么。

状态栏显示粗略金额，例如 `≈$0.012`；只有每次返回的请求都带用量、模型也有价格时才显示，否则不显示。失败或被打断、没有返回用量的请求不计入，读数照常显示已知部分。从 `statusWidgets` 里去掉 `cost` 即可隐藏。离开界面时，Clarook 打印一行请求数、输入与输出 token 和同一份估算，再为每个仍在运行的后台进程打印一行。`showCostEstimate` 把细节加进 `/inspect usage` 和一次性模式的 JSON 摘要：完整估算，或已知小计与缺失原因。子会话花过钱之后，状态栏读数分两段，例如 `≈$0.006 + sub $0.081`：主会话，以及本进程打开会话以来跑过或续过的子会话。两段相加就是 `maxCost` 比较的那个数。其中有子会话缺价格或缺用量时，不显示 `sub` 一段。金额依据返回的 token 用量和配置或目录价格计算，不是账单。 模型调用返回时独立记录用量，失败携带的已知用量也保留。费用按发出请求的模型计价，每次请求只计算一次。会话自己的累计包含随历史复制来的用量事实。会话树里的子会话只算它自己的请求，不算派发时复制进去的历史。 一次性模式的 JSON 与事件流摘要只统计本次运行，恢复会话时也不累加旧轮开销。

`/inspect usage` 有一节 **By session**：主对话一行；有过旁问（`/btw`）、目标评估、缓存保活刷新时各一行；每个发过请求的子会话一行。列是请求数、输入、缓存读、输出和估算花费。缺价格或缺用量的格写 `unknown`。末行是合计，就是 `maxCost` 比较的那个数，每一行都计入。只在磁盘上、属于之前进程的子会话不在内。要看全部已存会话，用 `/inspect usage-all`，见[跨会话用量](sessions.md#跨会话用量)。退出时那一行和 `tokens` 读数仍只算主会话。

`statusWidgets` 选择状态栏上的读数。`branch` 在仓库里显示当前 git 分支：读 `.git/HEAD`，链接工作树读它自己的 `HEAD`，从不运行 git；游离 `HEAD` 显示为 `detached`。它缺省显示。从 `statusWidgets` 里去掉 `branch` 即可隐藏。

`/inspect usage` 还有一节 **Where the input went**：供应商报告的对话请求输入 token、其中工具结果占多少、其余多少。工具结果按约四个字符一个 token 估算，图片不计，所以其余部分也含估算的误差。估算超过报告的总量时，写出超了多少，不写占比。旁问、目标评估、缓存保活刷新和摘要请求两边都不算。**Most expensive results** 列出累计输入最多的五条结果。每行给出首次带上它的请求在检视器里的编号、大小、带着它的请求数、累计 token 和那次调用。还没有随请求发出的大结果最多列三条，标 `next`。结果被压缩、清除、丢弃或留在别的路线上之后不再累计。编辑过的结果按当时发出的大小算。已经离开的路线上的请求照样计入，与会话合计一致。打开 `showCostEstimate` 且知道价格时，每行再给金额：首次按输入价，之后按每次请求报告的缓存比例。没有返回用量的请求计入请求数，不计入占比和金额。命令输出短一些能省下 1% 以上的输入时，最后一行按 16 和 8 KiB 估算能省多少，前提是模型走的步骤不变；见[限制命令输出](tools.md#限制命令输出)。

`/inspect usage` 末尾一节是 **Declared, never called**：主会话里至少随一次请求发出、却从没被调用或载入过的工具定义和技能目录行。每行给出种类（内置、扩展、MCP 或技能）、在携带它的各次请求里的估算 token 之和、携带它的请求数，以及缓存读与新读的拆分。拆分按每次请求报告的缓存读取除以它的输入；没有用量的请求记为 unreported。知道价格时再给金额：缓存读部分按缓存读取价，新读部分按输入价。每行最后写去掉它的设置：多数工具是 `tools.disable`（只对这一次运行用 `--disable-tools a,b`）；`plan`、`searchTools`、`subagent`、`powershell`、`prompt.memory` 各管自己加的工具；MCP 工具是 `mcp.servers.<服务器>.toolExposure`（`hidden` 去掉，`deferred` 改成用工具搜索载入）；技能是 `prompt.skills.include`。工具搜索载入的工具只算载入之后的请求。token 是约四个字符一个 token 的估算。缓存保活的刷新和子会话不计入。声明过的都用过时，只写一行说明。本会话没调用不等于没用；这一节只给数字和开关。它只读会话日志，不向模型发送任何内容。

`maxCost` 给整个会话的估算花费设上限，单位美元，例如 `--max-cost 0.50`；不设置就没有上限。它包含恢复之前花掉的部分，以及打开会话后跑过的子任务，子任务各只算自己的请求。状态栏的 `cost` 读数与 **By session** 的合计是同一个数。失败或被打断的请求按零计。有请求返回了却没带用量时，按已知小计计算，运行继续。有请求返回了却没带用量、并且同一个会话里没有一个请求报过用量（主会话与每个子会话各自判断，子会话可以用别的供应商），或有请求发给了没有价格的模型，就估算不出花费：这一轮在那一步之后停下，理由是 `cost limit … cannot be checked`，下一轮在任何请求之前被拒绝；对这样的供应商不要设 `maxCost`，或者给模型填上价格。上限在每一步结束后检查，所以越过上限的那一步会花完，会话可能超出这一步的花费。随后这一轮停下，理由是 `cost limit $0.50 reached (estimated $0.52)`，和步数上限一样记录。已经到达或超过上限时，新一轮在任何请求之前被拒绝；用 `--max-cost` 调高，或在 `/settings` 保存更高的值后重启。被拒的那条消息留在对话里，随你的下一条一起发出。上限需要模型有价格：设了 `maxCost` 而模型没有价格时，拒绝发送；虚拟模型按它路由到的模型查价。到达上限后，空闲时的缓存保活也停止。它和 `maxSteps` 一样在启动时读取。

## 其他设置

这些键写在 `defaults` 里，`/settings` 里也能改。其余的设置见各页。

| 键 | 缺省 | 作用 |
|---|---|---|
| `compactionTrigger` | `threshold` | 什么时候压缩：`threshold` 到阈值自动压缩；`manual` 只在 `/compact` 时压缩；`remind` 不自动压缩，只在状态栏提醒。超出窗口时仍会压缩一次。 |
| `compactionPrompt` | `checkpoint` | 摘要的写法：`checkpoint`、`codex`、`zcode`、`opencode`、`clarook-detailed`、`minimal`，或一个 Markdown 文件。 |
| `compactionMaxTokens` | `0` | 摘要请求的输出上限。`0` 沿用供应商的设置。 |
| `compactionAcceptance` | `complete` | 写完的摘要什么时候替换旧上下文：`complete` 总是替换；`smaller` 只在上下文变小时；`reduced` 还要求摘要比被替换的部分小 10% 以上。 |
| `planReminder` | `0` | 计划多少步没有更新就向模型重述一遍。`0` 关闭。 |
| `facts.repeats` | 开 | 工具结果里注明同样的调用先前失败过。 |
| `facts.slow` | 开 | 工具结果里注明这次调用比会话的中位数慢很多。 |
| `facts.date` | 开 | 日期变了时用一行告诉模型。 |
| `toolPrompts` | `explain` | 模型看到多少工具说明：`brief`、`explain` 或 `rules`。 |
| `mcpReconnect` | 无 | 切换会话时要重连的 MCP 服务器。其他正常的连接保留。 |
| `prompt.instructionsAs` | `system` | 项目指令放在哪里：`system` 是系统提示词，`user` 是第一条用户消息。 |
| `prompt.skills.load` | `read` | 模型怎样载入技能：`read` 用读文件的工具，`tool` 用单独的 `skill` 工具。 |
| `prompt.skills.sources` | 全开 | 搜索哪些技能目录：`user-clarook`、`user-agents`、`user-claude`、`project-clarook`、`project-agents`、`project-claude`，各自 `on` 或 `off`。 |
| `results` | 按工具 | 对话里显示多少工具结果：`count`、`head`、`tail` 或 `all`，例如 `{ "bash": "tail" }`。 |
| `foldLines` | `5` | 折起的结果保留几行。 |
| `statusStyle` | `rail` | 状态栏的样式：`rail`、`capsules`、`tiles` 或 `classic`。 |
| `saveInputs` | 开 | 把草稿和排队的输入存在本机。恢复后等你处理，不自动发送。 |
| `checkUpdates` | 开 | 启动时查有没有新版本。不会自动安装。 |

## 管线图

`/pipeline` 按一条消息实际经过的顺序画出会话的八站：输入、指令（每个会话准备一次），然后是循环的上下文、压缩、请求、模型、工具、循环；模型不再调用工具之前，循环站回到上下文。Agent setup 首页的 **Pipeline view** 打开同一个视图。每个框显示当前选择和一项实时读数，例如上下文大小、上一轮的步数。压缩框还写出现在压缩会换掉多少，例如 `≈38k tok compactable`，没有可压的就写 `nothing to compact`；数字的含义见[上下文](context.md)。方向键在站间移动，Enter 列出这一站的可选项，Tab 在本会话与已保存默认值之间切换，Esc 返回。

可选项里 `●` 是正在用的，`○` 是其他项。`✎` 表示这一站或这一组与缺省不同。`◇` 表示由扩展提供的件，后跟件名：文件名，打包的扩展取包名。Enter 经过与 `/settings` 相同的设置生效，生效时点和运行中的拒绝也相同。数字与文字参数仍在 `/settings` 修改：**[Parameters…]** 打开它并定位到这一站的第一个参数，在那里按 Esc 回到管线图。

多个扩展提供同一个槽（`approve`、`termination`、`steering`、`execution`、`assemble`、`beforeToolCall`、`afterToolCall`）时，这一站列出全部提供者。选择一个即写入 `parts` 设置：每个槽填 `builtin` 或件名，也可用 `--part slot=name`（可重复）。没选的槽由最后装载的扩展提供。站里列出的 `steering`、`execution` 选项属于内置件：扩展件在位时选其中一项，会先把这个槽换成 `builtin`。设了 `maxSteps` 或 `maxCost` 就用内置的终止，除非你选了件。选了件时，`maxCost` 到达后仍会拒绝下一个请求。**Clear this choice** 清掉这个槽的选择。每次选择都记入会话，恢复时还原。项目的 `.clarook/settings.json` 不能设置 `parts`。始终按装载顺序全部执行的钩子，例如 `onInput`、`onContext`、`onProviderRequest`，只列出来源，不能挑选。

Loop 站还列出 **Review after a turn**（`Off` 或 `Changes`），即[子代理](subagents.md)里说明的 `review` 设置。开着时 Loop 框显示 `review N✓ M✗`：本会话通过与提出异议的审查次数。关着时图与原来一样。

选中的件没有装载时（例如恢复会话时扩展换了），它的框显示 `missing <件名>`，发送会在任何请求之前失败，错误点名槽和件。和花费上限一样，你的那条消息留在对话里，随下一条一起发出。重新装载那个扩展，或在 `/pipeline` 里换一个件。Clarook 不会自行换成别的件。

## 环境变量

| 变量 | 作用 | 缺省 |
|---|---|---|
| `CLAROOK_HOME` | 你的 Clarook 目录：配置、凭据、会话，以及你自己的技能、模板、扩展和主题。 | `~/.clarook` |
| `CLAROOK_CONFIG` | 配置文件路径。 | `CLAROOK_HOME` 下的 `config.json` |
| `CLAROOK_CREDENTIALS` | `/login` 保存 key 的文件路径。 | `CLAROOK_HOME` 下的 `credentials.json` |
| `CLAROOK_SESSIONS` | 会话文件目录，优先于配置里的 `sessionsDir`。 | `CLAROOK_HOME` 下的 `sessions/<项目>/` |
| `CLAROOK_SHELL` | `bash` 工具和你的 `!` 命令所用的 bash 可执行文件。 | `PATH` 上的 `bash`；Windows 上是 Git Bash（见[终端](terminal.md)） |
| `CLAROOK_POWERSHELL` | `powershell` 工具所用的 PowerShell 可执行文件。设了它，`powershell` 设置在 Windows 以外也有效。 | 在 `PATH` 或标准目录里找 |
| `CLAROOK_CONTEXT_WINDOW` | `clarook replay` 统计上下文构成时用的窗口大小。 | `131072` |
| 供应商 `apiKeyEnv` 指定的变量 | 这家供应商的 key，优先于凭据文件。内置供应商用 `DEEPSEEK_API_KEY`、`ANTHROPIC_API_KEY` 和 `OPENAI_API_KEY`。 | 无 |
| `HTTPS_PROXY`、`HTTP_PROXY`（或小写） | Clarook 自己发出的请求走这个代理：模型供应商、模型目录、版本检查、`fetch` 和 MCP 服务器，覆盖界面、`once`、`rpc` 以及 `update`、`packages`、`mcp`、`llama`、`themes` 命令。Clarook 启动的程序（如 npm、git）按它们自己的代理规则。代理地址里的账号口令会使用，但不会打印；地址解析不了时停止启动，一行说明，不带地址。 | 直连 |
| `NO_PROXY`（或小写） | 设了代理时直连的主机。 | 无 |
| `NO_COLOR` | 设成任何非空值都关掉颜色。 | 输出是终端时有颜色 |
| `FORCE_COLOR` | 设成任何非空值都打开颜色，输出不是终端时也一样；优先于 `NO_COLOR`。 | 输出是终端时有颜色 |
| `COLORTERM`、`TERM` | `COLORTERM=truecolor` 或 `24bit`，或以 `-direct` 结尾的 `TERM`，表示终端画得出 24 位色；都没有时，认不出的终端取 256 色里最近的颜色（见[终端](terminal.md#设置终端)）。 | 认得的终端用 24 位色，其余用 256 色 |
| `COLORFGBG` | 终端不回答背景色查询时，据此判断深色还是浅色。 | 深色 |
| `VISUAL`、`EDITOR` | 没设 `externalEditor` 时 Ctrl+G 打开的编辑器，按这个顺序取。 | `nano`；Windows 上是 `notepad` |
| `SSH_CONNECTION`、`SSH_TTY` | 经 SSH 时，Clarook 等 100 毫秒而不是 10 毫秒来区分 Esc 和按键序列的开头。 | 10 毫秒 |
| `WSL_DISTRO_NAME`、`WSL_INTEROP`、`WSLENV` | 任何一个设了就用 WSL 的缺省按键（见[终端](terminal.md)）。 | 由内核版本判断 |
| `GIT_SSH_COMMAND` | 取 git 包时照用。没设、并且 `GIT_SSH` 与 git 的 `core.sshCommand` 也没有指定 ssh 程序时，ssh 以批处理模式运行，不会要口令。 | `ssh -o BatchMode=yes` |
| `HF_TOKEN`、`HF_TOKEN_PATH`、`HF_HOME`、`HF_ENDPOINT` | `clarook llama search`、`quants` 和 `/llama` 下载用的 Hugging Face 令牌、令牌文件、缓存目录和地址。 | `~/.cache/huggingface/token`、`https://huggingface.co` |
| `LLAMA_API_KEY`、`LLAMA_BASE_URL` | `clarook llama connect` 用的 key 和地址。 | 无 key，`http://127.0.0.1:8080` |
| `NODE_DISABLE_COMPILE_CACHE`、`NODE_COMPILE_CACHE` | 前者设 `1` 关掉 Node 的编译缓存，后者指定缓存目录。 | 缓存开，放在 Node 的缺省目录 |

MCP 服务器的 `args`、`env`、`headers`、`url` 或 `oauth.clientSecret` 里的 `${NAME}` 或 `${NAME:-默认}` 在服务器启动时换成变量的值。Clarook 还读 `TERM`、`TERM_PROGRAM`、`TMUX` 等变量来判断终端支持什么；它们不是设置项。
