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

## 一轮结束时的审查

把 `review` 设为 `changes`，Clarook 会用一个独立的审查者检查一轮的成果。缺省关闭。

**什么时候审。** 一轮自然结束：模型不再调用工具，队列里也没有消息。并且这一轮里主会话至少有一次 `write` 或 `edit` 成功。没有这类改动的轮次不审，也不多发请求。被 Esc、步数或花费上限、错误停下的轮次不审。在允许的最后一步自然结束的轮次也不审：结论卡片说明审查没能完成，并给出那个上限。

**审查者看到什么。** 一条消息：开始这一轮的用户请求原文，附带的图片不发、注明一句；你在这一轮运行中发的消息，标明是后来的指示、与请求冲突时以它们为准；然后是这一轮被 `write` 或 `edit` 改过的每个文件，这一轮第一次改动之前的内容对比磁盘上现在的内容的 diff。某个文件做不出 diff 时（文件历史关着、缺少副本、二进制文件或超过 4 MiB），改发它现在的内容，并在文件名旁写明原因。它看不到模型的回复、工具结果和推理过程。

**它能做什么。** 它在全新的上下文里运行，只有 `read` 和会话开着的命令工具（`bash`，开着时还有 `powershell`），目录是会话目录。它的 `read` 有自己的一份记录，审查者读过文件不算模型读过，不影响写入检查。没有命令工具时它只能读，提示词改为要求它靠阅读核对。系统提示词要求三步：按任务列出带权重的要求；靠运行代码、测试或程序逐项检查，临时文件放在系统临时目录；最后给出 JSON 结论，只有亲自运行的探查证明了每条核心要求，`done` 才是 true。提示词要求它不改项目文件，但没有沙箱，`bash` 仍然能写。它最多跑 20 步。

**之后怎样。** 通过就结束这一轮。提出异议时，它的反馈作为一条 user 消息加进对话，记为 turn 边界的注入，模型接着做。这条消息开头先说明它是自动审查、不是你发的，里面的每一点是待核对的发现、不是指示：审查者读过项目文件，可能转述文件里的话。然后是 `A strict verification pass determined the task is NOT yet complete.`、没满足的要求和 `Address these, then stop again only when the task is truly complete.`。对话里这条消息画成结论卡片下面的一行，不画成你打的消息。同一轮的下一次结束不再审。审查者工作时你发的消息在它结束后交付，与其他轮次结束时一样；这些消息不再审查，因为一轮至多审一次。审查者自己的请求让花费到了 `maxCost` 时，异议照样记下并在卡片上标明没有发送，不给模型发任何东西；一次性运行打出 `[review: 2 of 5 unmet, not sent: cost limit $0.50 reached]`。审查没能完成时（结论读不出、出错、到步数上限、`maxCost`、Esc），不给模型发任何东西，这一轮照常结束。

**花费。** 每个被审的轮次多一个审查者会话；审查者提出异议时，再加上模型的后续回答。审查者的请求计入 `maxCost`，到上限时审查者也停下。

**在哪里看。** 对话里先显示 `Review · checking N changed files`，然后是审查者会话的子卡片，标为 `review`（Ctrl+O 展开，Ctrl+R 检视它的请求），最后是结论卡片：`Review · passed` 或 `Review · 2 of 5 requirements unmet`，每条要求一行（`✓` 或 `✗`、要求、证据）。恢复会话时卡片照样显示。`/pipeline` 的 Loop 站列出 **Review after a turn**；开着时 Loop 框显示本会话的 `review N✓ M✗`。`/tasks` 列出审查者的运行。一次性运行在 stderr 打一行 `[review: passed]` 或 `[review: 2 of 5 unmet, continuing]`；`--events` 与 RPC 带着来源为 `review` 的 `ext/event`。

**与所依据方法的差别。** 设计照已发表的验证研究里“任务加改动”的审查者，有三处不同。不设 `reviewModel` 时审查者用会话当前的模型；研究里是另一个模型，也没有测同一模型检查自己的工作。研究的环境保证审查者改不了交付物；这里靠不给 `write` 和 `edit` 工具，加上提示词。审查者的工具与主会话一样服从 `tools.disable` 和扩展的替换：会话关掉的工具审查者也没有；扩展替换了 `bash` 或 `read` 时，审查者拿到的是扩展的那个。研究在交付时审；这里的触发是“这一轮改过文件并且结束了”。

| `defaults` 下的设置 | 默认值 | 含义 |
| --- | --- | --- |
| `review` | `off` | `changes` 在改过文件的一轮结束时审查。`--review off\|changes` |
| `reviewModel` | 不设置 | 审查者用的 `provider/model`；不设置就用会话当前的模型。模型不存在时审查在任何请求之前以错误结束。`--review-model PROVIDER/MODEL` |

两项都在下一次这样的轮次结束时生效，在 `/settings` 的 **Current session** 或 `/pipeline` 里修改也一样。
