# 子代理

`userMessagesOnly` 子任务继承早期用户消息，并应用当前编辑和排除；压缩覆盖的早期要求仍保留，工具结果与助手步骤不带入。这些早期消息可能增加子任务输入。

`task` 工具把工作交给独立上下文的子任务。续聊时，将结果中的完整 ID 原样传给 `resume`。新任务使用 `sub-` 加完整 UUID，复制父历史不会把旧句柄重新分配给新任务。终端显示简短的 `sub #N`，仅供辨认，不能作为续聊 ID。已有 `sub-N` 只对应原子日志。复制父历史不会复制子日志。

在 TUI 中按 Ctrl+O 完全展开子任务卡片，可查看其自身记录的 scope 名、首次模型和工具、每次运行步数及剩余委派深度。内建 scope 解释仅供参照，自定义 scope 可以复用这些名字。`No numeric limit` 不会覆盖自定义终止规则。缺失或无效身份显示为不可用，不因此允许续聊。Ctrl+R 以只读方式检查子任务的实际请求和上下文。

任务默认前台运行，模型显式设置 `background: true` 才转为后台。后台保留自己的上下文，主会话可以继续。用 `/tasks` 查看真实状态、结果与日志，停止某次运行，或停止当前会话前台工作及全部子任务。主输入可用时，后台仍可能工作。界面区分执行完成与报告是否进入主会话，启动确认不代表完成。

启动确认包含本次 run ID。模型用 `task({ action: "status", run: "run-…" })` 查询，将 action 改为 `"wait"` 导入最终结果，或用 `"cancel"` 取消该次运行。续聊仍使用 `resume` 中的子任务 ID，并创建新的 run。取消等待不会取消子任务。通过 `wait` 导入的结果使用该次正常工具应答，不再自动投递第二份。

Esc 只中断前台活动或当前等待，后台任务继续。后台共享项目目录，沿用原工具权限；按任务分文件属于协作规则，不提供文件隔离。切换会话后，本进程继续持有已接纳的后台任务与启动时的槽。例如从 A 切到 B 后，A 的后台任务继续使用 A 的日志。正常退出会停止各任务树，保存每份日志并释放写锁。重启只恢复结果或未知中断状态，不自动重跑任务。

后台完成后，默认允许自然空闲的父会话继续综合。将 `subagents.completion` 改为 `notify`，则等下一次明确操作。两种模式都不会越过用户停止、步数上限、未激活会话或无关历史路线。报告标明自动子任务来源，不代表用户授权。非交互运行等待后台和允许的后继活动结束，再输出一次最终结果。

续聊保留首次类型、所选供应商/模型、实际工具名、每次运行的步数上限和剩余嵌套深度，重启后也一样。调高当前深度不会扩权，低于原深度则拒绝续聊。原资源缺失或显式改成另一类型时，也在向模型发送新任务前报错。旧子日志没有执行身份时仍可查看，但不能续聊。扩展提供的 `approve` 槽沿用父会话当前的那个；模型别名背后的版本与工具实现本身不冻结。

嵌套任务在工具和 runtime 重准备后继续使用原活日志。保存状态、Ctrl+S、会话切换和退出覆盖整棵任务树；失败写入按现有退出规则保留供重试。内核集成使用 `new TaskSessions(log).tool(options)`；跨轮保留持有者，通过 `logs()` 统一保存和释放。task 工具与 `inProcessRunner` 都接收完整的 `model`，通过 `dist/src/model.js` 的 `prepareModel({ provider, modelLocator, contextWindow, price?, effortLevels? }, compaction?)` 准备。task 可传模型 getter 读取当前选择；显式子模型与恢复使用的 `modelFor(locator)` 也须返回同一完整结果。每次派发得到按实际模型窗口绑定的独立压缩配置。自动保留策略在压缩时读取实际窗口，切换模型与嵌套任务同样适用。`inProcessRunner` 还必须传已准备的 `log`。

内核集成的后台回投需要把同一持有者作为 `tasks` 传给 `new Agent({ log, provider, tools, tasks, onContinuationError })`。用 `tasks.configure({ completion, maxConcurrent })` 调整策略，订阅 `runs()` 快照显示状态。退出时先 `stopAll()`，等待 `waitForIdle()`，再保存和释放 `logs()` 及工具资源。

新子任务的历史逐事件捕获，一次安装，初始化不再反复复制中间数组。内核集成可用 `EventLog.create(events, { filePath, sourceRecording })` 获得同样行为。它在取得 writer 前拒绝非法 JSON，要求目标日志和录制路径未被使用，并在写入历史前复制引用的正文。实时 `append` 沿用原不可变快照规则。

在 `/settings` 打开以下设置，切到 **Saved defaults** 保存，下次启动生效。也可写入命名预设或命令行参数：

| `defaults` 下的设置 | 默认值 | 含义 |
| --- | --- | --- |
| `maxSteps` | 不设置 / `null` | 主任务每轮模型步数，默认无上限。`--max-steps N\|none` |
| `maxCost` | 不设置 / `null` | 会话估算花费上限（美元），包含打开会话后跑过的子任务。状态栏只显示主会话，所以上限可能先于状态栏停下这一轮。见[配置组合](settings.md)。`--max-cost USD\|none` |
| `subagents.maxSteps` | `null` / `inherit` | 子任务每次运行步数。类型自身设置优先，其次本项，再继承父上限。`--subagent-max-steps N\|inherit` |
| `subagents.depth` | `1` | 从主任务向下的代数。`1` 表示子任务不能再派活，`2` 允许孙任务。`--subagent-depth N` |
| `subagents.maxConcurrent` | `20` | 整棵会话树的活动子运行，包含准备、收尾和续聊。满额拒绝新任务。`--subagent-max-concurrent N` |
| `subagents.completion` | `continue` | 自动综合后台结果，或选 `notify` 等下一次明确操作。`--subagent-completion continue\|notify` |

这两项后台设置也可在 `/settings` 的 **Current session** 当场修改。调低并发上限不停止已有任务，只限制新派发。

一次模型回复及其后的一批工具调用算一步，一批有多个调用也只算一步。摘要请求和网络重试不计入这个计数。上限太小会让工作提前停止，不调整推理强度、单次输出 token 或并发。三项数字只接受正整数；主任务 `none` 取消上限，子任务 `inherit` 继承父上限，父不限时才不限。保存新默认值不覆盖已有子任务的首轮约束。旧顶层 `subagents.maxSteps` 和 `subagents.depth` 应移入 `defaults.subagents`，旧位置启动时报错。
