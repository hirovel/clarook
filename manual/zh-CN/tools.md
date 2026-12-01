# 工具与安全

内置五个工具：`read`、`write`、`edit`、`bash`、`fetch`，分别读、写、改文件，执行命令，读取网页。模型用 `bash` 搜索。另有三个工具缺省关闭，在 `/settings` 里打开：`searchTools` 加上 `grep` 与 `glob`（自带 ripgrep，适合没装 `rg` 或关掉了 `bash` 的环境），`plan` 加上一份可见的清单。Agent 持续调用工具，直到模型结束回复。全屏模式中，PgUp/PgDn 翻阅正文；Shift+PgUp/PgDn 选择请求，输入为空时按 Enter 折叠或展开。Esc 先关闭视图或返回实时位置，再中断正在运行的当前轮。`/session` 新建、恢复、浏览路线和复制会话。在恢复列表输入文字，按原始用户及助手正文、名称、模型、目录或路径搜索全部已保存会话。历史、API 正文及原始工具输出保存在本地。

## 安全

Clarook 以你账户的权限执行每个工具调用，事先不询问。`bash` 命令能读、改、删你的用户能碰到的任何东西，也能访问本机能访问的任何网络。Clarook 没有沙箱，也没有危险命令表；提示词不能让模型可靠到足以替代沙箱。要限定 agent 能碰什么，就限定它在哪里运行：

- 放进容器、虚拟机，或只能看到项目的专用用户下运行。把 `CLAROOK_HOME` 指到那个环境里的目录，配置与登录信息留在那里，看不到你真实的主目录。
- 给它只够完成任务的凭据：只能推送一个仓库的令牌，只读不删的云端角色。
- 项目放在版本控制下。`/files` 能恢复 `write` 和 `edit` 改过的文件，撤销不了 `bash` 做的事。

### 项目信任

一个目录可以自带代码与指令：`.clarook` 扩展、`.clarook/packages.json` 声明的包、`.clarook/SYSTEM.md` 与 `APPEND_SYSTEM.md`、`.clarook/settings.json` 和 `.clarook/themes`。目录受信时它们才加载。Clarook 按这个顺序决定：

1. 命令行的 `--trust` 或 `--no-trust` 决定本次运行，不保存。
2. 以前信任过的目录直接加载。在界面里选 **Trust and remember** 会把目录的真实路径存进配置的 `projectExtensionTrust`。
3. 其余由 `projectTrust` 设置决定：`ask`（默认）、`always` 或 `never`。

`ask` 时，界面列出这个目录要加载的东西，问 **Load project extensions?**。一次性、JSON 和 RPC 运行没有人可问，跳过项目资源，并在 stderr 打一行，写明目录和放行的办法。`projectTrust` 在你的配置、预设里设，或用 `--project-trust`；项目自己的 `settings.json` 设不了它。信任只覆盖目录本身，不延及子目录。`.mcp.json` 里的项目 MCP 服务器另有审核（见 [MCP](mcp.md)）。

### 用扩展拦下工具调用

扩展可以提供 `slots.approve`。每个工具调用之前，Clarook 用三个参数调用它：调用本身（`name` 与准备好的 `args`）、来源（子 agent 的名字，或发起嵌套调用的工具）和一个中止信号。返回 `true` 执行，返回 `false` 拒绝，返回 `{ allowed: false, reason }` 带理由拒绝。拒绝以工具错误回给模型：`The user denied this call: <理由>`。子 agent 沿用父会话的这个槽。下面的扩展在 `bash` 命令匹配某个模式时先问你：

```js
// ~/.clarook/extensions/confirm-risky.mjs
const risky = /\b(rm|git\s+push|npm\s+publish)\b/;

export default (ctx) => ({
  slots: {
    async approve(call, origin, signal) {
      if (call.name !== "bash" || !risky.test(call.args.command)) return true;
      const ok = await ctx.ui.confirm("Run this command?", call.args.command, { signal });
      return ok || { allowed: false, reason: "not confirmed" };
    },
  },
});
```

没有界面时 `ctx.ui.confirm` 回答否，所以一次性运行会拒绝这些命令。拦截只决定哪些调用开始执行，不限制命令运行起来以后做什么。

## 每次编辑后的检查

把 `afterEdit` 设成一条每次改动后都应该通过的命令，例如类型检查或 lint：

```json
{ "defaults": { "afterEdit": "pnpm exec tsc --noEmit -p ." } }
```

也可以用 `--after-edit 'ruff check {file}'` 启动。每次 `write` 或 `edit` 成功后，Clarook 在会话目录里运行这条命令；`{file}` 会换成刚改动的文件路径。命令以 0 退出时，工具结果和不设这一项时完全相同。命令失败时，改动仍然保留，输出的前 2,000 个字符附在工具结果后面，模型在下一步就能看到问题，而不是几步之后才发现。检视器里看到的就是模型收到的结果。

这条命令来自你的设置，和你自己敲的命令一样运行。项目只能通过 `.clarook/settings.json` 设置它，而那需要上文说的项目信任。命令要快：每次编辑运行一次，模型会等它。管道的退出码是最后一条命令的，所以 `tsc | head` 永远不会失败；不要自己截断输出，Clarook 会截。

## 工具调用细节

内置 `edit` 接收 `path` 和非空 `edits` 数组，每项包含 `oldText`、`newText` 及可选的 `replaceAll`。每项都匹配同一份原文件；匹配失败、多义或重叠时整组不写。默认要求唯一命中，该项显式设置 `replaceAll: true` 才全量替换。全部检查通过后统一写入。校验前把三种常见形状整理成 `edits` 数组：`edits` 发成 JSON 字符串、用单个对象代替数组、把一项替换平铺在顶层（`oldText`、`newText`，可带 `replaceAll`）。其他形状仍被拒绝。会话保留模型发来的原样参数。工具预览逐项显示请求的替换与范围，历史参数仍可阅读。

内置 `bash` 每次从其配置的工作目录开始。`cd` 只影响本次调用；在其他目录执行时写成 `cd 路径 && 命令`。目录变化不延续到后续调用。 `bash` 或 `powershell` 运行期间，TUI 在调用行下显示输出的最后 5 行，最多每 100 毫秒刷新一次，结果到达后由正式结果替换。交给模型的结果里，同一行或不超过 24 行的同一段连续重复三次以上时只显示一次，后面跟一行 `[previous N lines repeated M more times]`。随会话保存的完整输出不变。

在 TUI 中按 Ctrl+O 完全展开子任务卡片，可查看其自身记录的 scope 名、首次模型和工具、每次运行步数及剩余委派深度。内建 scope 解释仅供参照，自定义 scope 可以复用这些名字。`No numeric limit` 不会覆盖自定义终止规则。缺失或无效身份显示为不可用，不因此允许续聊。Ctrl+R 以只读方式检查子任务的实际请求和上下文。

任务默认前台运行，模型显式设置 `background: true` 才转为后台。后台保留自己的上下文，主会话可以继续。用 `/tasks` 查看真实状态、结果与日志，停止某次运行，或停止当前会话前台工作及全部子任务。主输入可用时，后台仍可能工作。界面区分执行完成与报告是否进入主会话，启动确认不代表完成。

启动确认包含本次 run ID。模型用 `task({ action: "status", run: "run-…" })` 查询，将 action 改为 `"wait"` 导入最终结果，或用 `"cancel"` 取消该次运行。续聊仍使用 `resume` 中的子任务 ID，并创建新的 run。取消等待不会取消子任务。通过 `wait` 导入的结果使用该次正常工具应答，不再自动投递第二份。

Esc 只中断前台活动或当前等待，后台任务继续。后台共享项目目录，沿用原工具权限；按任务分文件属于协作规则，不提供文件隔离。切换会话后，本进程继续持有已接纳的后台任务与启动时的槽。例如从 A 切到 B 后，A 的后台任务继续使用 A 的日志。正常退出会停止各任务树，保存每份日志并释放写锁。重启只恢复结果或未知中断状态，不自动重跑任务。

后台完成后，默认允许自然空闲的父会话继续综合。将 `subagents.completion` 改为 `notify`，则等下一次明确操作。两种模式都不会越过用户停止、步数上限、未激活会话或无关历史路线。报告标明自动子任务来源，不代表用户授权。非交互运行等待后台和允许的后继活动结束，再输出一次最终结果。

续聊保留首次类型、所选供应商/模型、实际工具名、每次运行的步数上限和剩余嵌套深度，重启后也一样。调高当前深度不会扩权，低于原深度则拒绝续聊。原资源缺失或显式改成另一类型时，也在向模型发送新任务前报错。旧子日志没有执行身份时仍可查看，但不能续聊。扩展提供的 `approve` 槽沿用父会话当前的那个；模型别名背后的版本与工具实现本身不冻结。

嵌套任务在工具和 runtime 重准备后继续使用原活日志。保存状态、Ctrl+S、会话切换和退出覆盖整棵任务树；失败写入按现有退出规则保留供重试。内核集成使用 `new TaskSessions(log).tool(options)`；跨轮保留持有者，通过 `logs()` 统一保存和释放。task 工具与 `inProcessRunner` 都接收完整的 `model`，通过 `dist/src/model.js` 的 `prepareModel({ provider, modelLocator, contextWindow, price?, effortLevels? }, compaction?)` 准备。task 可传模型 getter 读取当前选择；显式子模型与恢复使用的 `modelFor(locator)` 也须返回同一完整结果。每次派发得到按实际模型窗口绑定的独立压缩配置。自动保留策略在压缩时读取实际窗口，切换模型与嵌套任务同样适用。`inProcessRunner` 还必须传已准备的 `log`。

内核集成的后台回投需要把同一持有者作为 `tasks` 传给 `new Agent({ log, provider, tools, tasks, onContinuationError })`。用 `tasks.configure({ completion, maxConcurrent })` 调整策略，订阅 `runs()` 快照显示状态。退出时先 `stopAll()`，等待 `waitForIdle()`，再保存和释放 `logs()` 及工具资源。

新子任务的历史逐事件捕获，一次安装，初始化不再反复复制中间数组。内核集成可用 `EventLog.create(events, { filePath, sourceRecording })` 获得同样行为。它在取得 writer 前拒绝非法 JSON，要求目标日志和录制路径未被使用，并在写入历史前复制引用的正文。实时 `append` 沿用原不可变快照规则。
