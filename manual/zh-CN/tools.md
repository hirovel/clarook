# 工具与审批

内置五个工具：`read`、`write`、`edit`、`bash`、`fetch`，分别读、写、改文件，执行命令，读取网页。模型用 `bash` 搜索。另有三个工具缺省关闭，在 `/settings` 里打开：`searchTools` 加上 `grep` 与 `glob`（自带 ripgrep，适合没装 `rg` 或关掉了 `bash` 的环境），`plan` 加上一份可见的清单。Agent 持续调用工具，直到模型结束回复。全屏模式中，PgUp/PgDn 翻阅正文；Shift+PgUp/PgDn 选择请求，输入为空时按 Enter 折叠或展开。Esc 先关闭视图或返回实时位置，再中断正在运行的当前轮。`/session` 新建、恢复、浏览路线和复制会话。在恢复列表输入文字，按原始用户及助手正文、名称、模型、目录或路径搜索全部已保存会话。历史、API 正文及原始工具输出保存在本地。

## 审批

Clarook 默认不询问，直接执行每个工具调用（`approve` 为 `all`）。用 `/set approve`、`/settings approve` 或 `--approve` 换模式：

- `all`（默认）：执行每个调用，不询问。
- `ask`：每个调用之前都询问。
- `policy`：按规则裁决，规则要求时才询问。内置规则放行 `read`、`grep`、`glob`、`skill`、`tool_search`、`task`、`remember`，其余工具询问，工作目录之外的路径也询问。
- `readonly`：只读工具（`read`、`grep`、`glob`、`skill`、`tool_search`）与只读 `bash` 命令（见下文）照常执行；其余调用，包括其他 `bash` 命令、`edit`、`write`、`fetch`、`task`、`remember` 和 MCP 工具，不询问直接拒绝，并告诉模型改为描述修改。适合先让 Clarook 调查并给出方案，再动手修改。拒绝规则仍然生效；工作目录之外的路径一律拒绝，除非 `outsideCwd` 为 `allow`。

`policy` 下每个调用按这个顺序检查：拒绝规则，工作目录之外的路径，只读 `bash` 命令，放行规则。没有规则命中时询问，除非规则把 `default` 设为 `allow`。规则写成工具名或 `工具:模式`。`bash` 的模式匹配整条命令（`bash:git *`），`fetch` 匹配网址，路径类工具匹配解析后的路径（`edit:src/**`）。`*` 匹配任意文字，包括空格和 `/`；`?` 匹配一个字符。MCP 工具按 `mcp:<服务器>:<工具>` 匹配。

会话中用 `/set approve allow <规则>`、`/set approve deny <规则>`、`/set approve forget <规则>` 修改规则，用 `/set approve outside ask|allow|deny` 设定工作目录之外怎么处理。添加规则或修改目录外设定会把会话切到 `policy`。要一开始就用自己的规则，把规则写进配置的 `approval`，例如 `{ "default": "ask", "allow": ["read", "bash:git *"], "deny": ["bash:rm *"], "outsideCwd": "ask" }`，并以 `policy` 启动。以其他模式启动的会话中途切到 `policy`，用的是内置规则。

审批提示有四项：Allow once、Allow this tool for this session、Deny and tell the model why、Deny。`bash` 调用多一项，排在第二，例如 Allow `git status *` for this session：前缀取命令首词，`git`、`npm`、`pnpm`、`yarn`、`bun`、`cargo`、`go`、`docker`、`kubectl`、`gh` 取前两个词。它放行同一命令和以该前缀开头的更长命令，不放行含 `;`、`&`、`|`、`<`、`>`、反引号、`$(` 或换行的命令，这类命令也不提供这一项。在提示里做的选择只在本会话有效，`/set approve` 在 "this session" 下列出，`/set approve forget <规则>` 删除其中一条。用 `/set approve allow` 或配置写的规则按普通模式匹配，没有这层防护。拒绝以工具错误回给模型。`once` 和 `rpc` 没有人可问，需要询问的调用一律拒绝。

“Always allow `git status *` in this project”把前缀规则存进用户配置（`~/.clarook/config.json` 的 `projectApproval`，按会话目录的真实路径记），不写进仓库里的任何文件，克隆来的项目不能给自己授权。保存的规则在同一目录的后续会话里生效，包括 `--approve policy` 的一次性与 RPC 运行；`--approve readonly` 下从不生效。与会话规则一样，命令含 `;`、`&`、`|`、`<`、`>`、反引号、`$(` 或换行时不匹配；拒绝规则与工作目录之外的检查仍在它前面。`/set approve` 在 "this project (saved)" 下列出；`/set approve forget bash:git status *` 从会话和配置里同时删掉。配置写不进去时，规则只在本会话生效，并有一行提示。

审批提示只对普通命令给出命令前缀。shell、解释器、包装器，以及参数能执行或写任意东西的命令（`find`、`sed`、`env`、`sudo`、`xargs`、`npx`、`make`、`curl`、`rm` 等）不给前缀；`npm exec`、`docker run`、`gh api`、`git config`、`git push` 这类子命令也不给。`npm run` 记到脚本名：`npm run build *`。记住的前缀不放行带 `$`、括号、`;`、`|`、`&`、重定向或换行的命令，也不放行带写文件或执行程序选项的命令（`--output`、`--exec`、`--ext-diff`、`--pre`、`git -c`）。参数落在工作目录之外时也不放行（记住 `cat *` 后，`cat /etc/passwd` 仍询问）；路径要等 shell 展开后才知道的命令同样不放行（花括号、词首的 `~` 或反斜杠）。引号外的 `*`、`?` 与只读命令过同一道检查：只能在路径最后一段，所在目录在工作目录之内，目录里没有符号链接、没有以 `-` 开头的名字，最后一段也不以 `.` 开头；否则询问。所以记住 `cat *` 后，`src` 里有指向别处的链接时 `cat src/*` 仍询问。引号外的 `[` 询问。记住的 `git` 前缀不放行任何引号外的通配（`git diff src/*` 询问）。旧版本保存、新版本不再提供的项目前缀会被忽略，并在 `/set approve` 里列出，用 `/set approve forget <规则>` 删除。路径按 shell 的方式解析符号链接后判断：`link/..` 是链接目标的上一级，项目里指向别处的链接算在工作目录之外。只读模式下 `/set approve allow|deny|outside` 只改规则，不离开只读模式；deny 规则与 `outside` 立即生效，allow 规则在 `/set approve policy` 之后生效。记住的前缀只是省去询问，不是边界：仓库自己的 git 配置或包脚本仍然可以在被放行的 `git`、`npm` 命令下运行代码。

在 `policy` 下，“Allow this tool for this session”不覆盖工作目录之外的路径：那里按路径逐次询问。

审批决定哪些调用可以执行，不限制一条正在运行的命令能碰到什么。`bash` 命令以你的用户权限运行，Clarook 没有内置沙箱。需要隔离时，把整个程序放进容器或虚拟机：只挂载项目目录，并把 `CLAROOK_HOME` 指到容器内保存配置与登录信息的目录，这样它看不到你真实的主目录和其他凭据。

### 只读 bash 命令

`policy` 与 `readonly` 下，只在工作目录内读取的 `bash` 命令不询问直接执行，理由为 "read-only command"。`ask` 仍然每个调用都询问，`all` 不变。拒绝规则在最前：`deny` 里的 `bash:*head*` 照样拦下 `grep x src | head`。没有开关；要让其中某个命令询问，加一条拒绝规则。

满足下面全部条件的命令算只读：

- 只由裸词、单引号串和不含 `$`、反引号的双引号串组成（反斜杠可以出现，只要不在这两者之前），用 `|`、`&&`、`||` 或 `;` 连接。唯一接受的重定向是 `2>/dev/null`。引号外出现其他记号，例如 `<`、`>`、`&`、`$`、反引号、括号、花括号、`*`、`?`、`[`、词首的 `~` 或 `#`、换行或 `NAME=value` 前缀，都询问。唯一的例外是以 `--include=`、`--exclude=`、`--exclude-dir=` 或 `--glob=` 开头的词里的 `*` 和 `?`，例如 `grep -rn x --include=*.ts src`：它只能展开成同一个选项。第二个例外是路径最后一段里的通配，例如 `wc -l src/*.ts`：所在目录在工作目录之内，且目录里没有符号链接、没有以 `-` 开头的名字时接受。最后一段以 `.` 开头的通配、交给 `uniq` 或 `diff` 的通配、`--` 之后选项形状的词仍然询问。
- 每一段的首词是 `cat`、`head`、`tail`、`wc`、`grep`、`rg`、`ls`、`pwd`、`echo`、`stat`、`nl`、`cut`、`tr`、`sort`、`which`、`find`、`sed` 之一，并且写成裸名（`./grep`、`/tmp/grep` 询问）。受信项目里，`git` 加下文列出的只读子命令也算。
- 其中一段也可以是 `cd .`，或 `cd` 加工作目录自己的绝对路径，例如 `cd /path/to/project && grep -rn x src`：它什么都不改变。其他的 `cd` 都询问，因为后面的相对路径会解析到别处。
- `sed` 只接受 `sed -n 5p [文件]` 或 `sed -n 1,50p [文件]`。`find` 带 `-exec`、`-execdir`、`-ok`、`-okdir`、`-delete`、`-fls`、`-fprint`、`-fprint0`、`-fprintf`、`-files0-from`、`-L` 或 `-follow` 时询问。`rg` 带 `--pre`、`--hostname-bin`、`-z`/`--search-zip` 或 `-L`/`--follow` 时询问。`grep` 带 `-R` 时询问；`grep` 与 `rg` 的 `-f` 合并在别的选项后面（`grep -nf list`）时询问。环境里设了 `RIPGREP_CONFIG_PATH` 时 `rg` 一律询问，因为那个文件能加上 `--pre`。`ls` 带 `-L`、`-H` 或 `--dereference` 时询问。`tail` 带 `-f`、`-F`、`--follow` 或 `--retry` 时询问，它们会一直等新内容，直到工具超时。`sort` 带 `-o`、`-T`、`--output`、`--compress-program` 或 `--temporary-directory` 时询问。合并写的短选项同样算数（`rg -zn`、`grep -nR`），缩写的长选项也算（`sort --out=x`）。写文件或执行程序的选项（`--output`、`--exec`、`--pre`）对所有命令都询问。
- 每个参数，包括 `--name=value` 的值、粘在短选项后的值和 `--` 之后的每个词，跟随符号链接解析后都在工作目录之内。`/etc` 这样的搜索模式也按路径检查，会询问。
- 每个程序按 `bash` 的方式查找：依次查 `PATH` 的条目，取第一个可执行的同名文件。这个文件必须经由绝对路径条目找到，跟随符号链接后落在工作目录之外，命令才算只读。经由相对或空条目找到的程序、落在项目里的程序（例如 `npm run` 加上的 `<项目>/node_modules/.bin/cat`）询问，找不到的程序也询问。没有同名文件的条目不影响结果：`PATH` 最前面是 `./node_modules/.bin`、里面没有 `grep` 时，`grep -rn x src | head` 不询问。`echo` 与 `pwd` 是 shell 内置命令，不查找。Windows 上规则保持严格：`PATH` 的每一项都必须是绝对路径、落在工作目录之外，因为 Git Bash 会改写 `PATH` 并补上 `.exe`，Clarook 不模拟这一过程。

`git` 只在受信项目里算：你对这个会话目录选过 **Trust and remember**。界面以 `--approve policy` 或 `--approve readonly` 在一个还没决定过的 git 仓库根目录启动时，会问 **Trust this folder?**；项目带 `.clarook` 扩展、包、`SYSTEM.md`、`settings.json` 或主题时，任何模式下都会问是否加载它们（见[扩展](extensions.md)）。两处记住的是同一份许可。选 **Not now** 则不受信继续，下次启动再问。一次性模式和 RPC 模式不会问。会话开始时 Clarook 自己从不启动 `git`：环境说明里的分支名读自 `.git/HEAD`。仓库必须就是会话目录本身：上级目录里的 `.git`，或环境里有 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_COMMON_DIR` 时，`git` 询问。其他情况 `git` 照旧询问，因为仓库自己的配置能让 `git status` 也运行程序：clean 过滤器、签名校验、部分克隆的补抓、`blame` 的文本转换都会运行仓库里指定的程序，没有哪个命令行选项能把它们全部关掉。只有在你已经允许项目运行代码的地方，运行 `git` 才可接受。

受信项目里算只读的子命令各有固定的选项表：`status`、`diff`、`log`、`show`、`grep`、`blame`、`ls-files`、`rev-parse` 和 `branch`（只认列出：带名字时必须有 `--list` 或 `-l`）。表外的选项都询问，缩写的也算。子命令之前的选项（`-c`、`-C`、`--git-dir`、`--work-tree`、`--exec-path`、`-p`）询问；`--output`、`--ext-diff`、`--textconv`、`--no-index`、`-O`/`--open-files-in-pager`、`--show-signature`、值里有 `%G` 或不是内置格式名的 `--format`/`--pretty`、引号外的通配、工作目录之外的路径同样询问。`--` 之后的词都是路径，以 `-` 开头也一样。git 段与其他命令一样可以接进管道：`git diff -- a.ts | head -50`。`git status` 仍可能刷新 `.git` 里的索引文件。

`awk`、`less`、`xargs`、`tee`、shell 和解释器不在表里，因为它们的参数能执行命令或写文件。`grep -R`、`rg -L`、`find -L`、`ls -L`、`diff -r` 跟随符号链接，可能读到工作目录之外。这张表只是省去询问，不是安全边界：它看命令文字，不看程序实际做什么。它只用于 `bash`，不用于 `powershell`。

## 每次编辑后的检查

把 `afterEdit` 设成一条每次改动后都应该通过的命令，例如类型检查或 lint：

```json
{ "defaults": { "afterEdit": "pnpm exec tsc --noEmit -p ." } }
```

也可以用 `--after-edit 'ruff check {file}'` 启动。每次 `write` 或 `edit` 成功后，Clarook 在会话目录里运行这条命令；`{file}` 会换成刚改动的文件路径。命令以 0 退出时，工具结果和不设这一项时完全相同。命令失败时，改动仍然保留，输出的前 2,000 个字符附在工具结果后面，模型在下一步就能看到问题，而不是几步之后才发现。检视器里看到的就是模型收到的结果。

这条命令来自你的设置，不经审批，和你自己敲的命令一样。项目只能通过 `.clarook/settings.json` 设置它，而那需要上文说的项目信任。命令要快：每次编辑运行一次，模型会等它。管道的退出码是最后一条命令的，所以 `tsc | head` 永远不会失败；不要自己截断输出，Clarook 会截。

## 工具调用细节

内置 `edit` 接收 `path` 和非空 `edits` 数组，每项包含 `oldText`、`newText` 及可选的 `replaceAll`。每项都匹配同一份原文件；匹配失败、多义或重叠时整组不写。默认要求唯一命中，该项显式设置 `replaceAll: true` 才全量替换。全部检查通过后统一写入。校验前把三种常见形状整理成 `edits` 数组：`edits` 发成 JSON 字符串、用单个对象代替数组、把一项替换平铺在顶层（`oldText`、`newText`，可带 `replaceAll`）。其他形状仍被拒绝。会话保留模型发来的原样参数。工具预览逐项显示请求的替换与范围，历史参数仍可阅读。

内置 `bash` 每次从其配置的工作目录开始。`cd` 只影响本次调用；在其他目录执行时写成 `cd 路径 && 命令`。目录变化不延续到后续调用。 `bash` 或 `powershell` 运行期间，TUI 在调用行下显示输出的最后 5 行，最多每 100 毫秒刷新一次，结果到达后由正式结果替换。交给模型的结果里，同一行或不超过 24 行的同一段连续重复三次以上时只显示一次，后面跟一行 `[previous N lines repeated M more times]`。随会话保存的完整输出不变。

在 TUI 中按 Ctrl+O 完全展开子任务卡片，可查看其自身记录的 scope 名、首次模型和工具、每次运行步数及剩余委派深度。内建 scope 解释仅供参照，自定义 scope 可以复用这些名字。`No numeric limit` 不会覆盖自定义终止规则。缺失或无效身份显示为不可用，不因此允许续聊。Ctrl+R 以只读方式检查子任务的实际请求和上下文。

任务默认前台运行，模型显式设置 `background: true` 才转为后台。后台保留自己的上下文，主会话可以继续。用 `/tasks` 查看真实状态、结果与日志，停止某次运行，或停止当前会话前台工作及全部子任务。主输入可用时，后台仍可能工作。界面区分执行完成与报告是否进入主会话，启动确认不代表完成。

启动确认包含本次 run ID。模型用 `task({ action: "status", run: "run-…" })` 查询，将 action 改为 `"wait"` 导入最终结果，或用 `"cancel"` 取消该次运行。续聊仍使用 `resume` 中的子任务 ID，并创建新的 run。取消等待不会取消子任务。通过 `wait` 导入的结果使用该次正常工具应答，不再自动投递第二份。

Esc 只中断前台活动或当前等待，后台任务继续。后台共享项目目录，沿用原工具权限；按任务分文件属于协作规则，不提供文件隔离。切换会话后，本进程继续持有已接纳的后台任务与原审批规则。例如从 A 切到 B 后，A 的后台任务继续使用 A 的日志。正常退出会停止各任务树，保存每份日志并释放写锁。重启只恢复结果或未知中断状态，不自动重跑任务。

后台完成后，默认允许自然空闲的父会话继续综合。将 `subagents.completion` 改为 `notify`，则等下一次明确操作。两种模式都不会越过用户停止、步数上限、未激活会话或无关历史路线。报告标明自动子任务来源，不代表用户授权。非交互运行等待后台和允许的后继活动结束，再输出一次最终结果。

续聊保留首次类型、所选供应商/模型、实际工具名、每次运行的步数上限和剩余嵌套深度，重启后也一样。调高当前深度不会扩权，低于原深度则拒绝续聊。原资源缺失或显式改成另一类型时，也在向模型发送新任务前报错。旧子日志没有执行身份时仍可查看，但不能续聊。审批沿用父会话当前规则；模型别名背后的版本与工具实现本身不冻结。

嵌套任务在工具和 runtime 重准备后继续使用原活日志。保存状态、Ctrl+S、会话切换和退出覆盖整棵任务树；失败写入按现有退出规则保留供重试。内核集成使用 `new TaskSessions(log).tool(options)`；跨轮保留持有者，通过 `logs()` 统一保存和释放。task 工具与 `inProcessRunner` 都接收完整的 `model`，通过 `dist/src/model.js` 的 `prepareModel({ provider, modelLocator, contextWindow, price?, effortLevels? }, compaction?)` 准备。task 可传模型 getter 读取当前选择；显式子模型与恢复使用的 `modelFor(locator)` 也须返回同一完整结果。每次派发得到按实际模型窗口绑定的独立压缩配置。自动保留策略在压缩时读取实际窗口，切换模型与嵌套任务同样适用。`inProcessRunner` 还必须传已准备的 `log`。

内核集成的后台回投需要把同一持有者作为 `tasks` 传给 `new Agent({ log, provider, tools, tasks, onContinuationError })`。用 `tasks.configure({ completion, maxConcurrent })` 调整策略，订阅 `runs()` 快照显示状态。退出时先 `stopAll()`，等待 `waitForIdle()`，再保存和释放 `logs()` 及工具资源。

新子任务的历史逐事件捕获，一次安装，初始化不再反复复制中间数组。内核集成可用 `EventLog.create(events, { filePath, sourceRecording })` 获得同样行为。它在取得 writer 前拒绝非法 JSON，要求目标日志和录制路径未被使用，并在写入历史前复制引用的正文。实时 `append` 沿用原不可变快照规则。
