# 子代理

`userMessagesOnly` 子任务继承早期用户消息，并应用当前编辑和排除；压缩覆盖的早期要求仍保留，工具结果与助手步骤不带入。这些早期消息可能增加子任务输入。

在 `/settings` 打开以下设置，切到 **Saved defaults** 保存，下次启动生效。也可写入命名预设或命令行参数：

| `defaults` 下的设置 | 默认值 | 含义 |
| --- | --- | --- |
| `maxSteps` | 不设置 / `null` | 主任务每轮模型步数，默认无上限。`--max-steps N\|none` |
| `subagents.maxSteps` | `null` / `inherit` | 子任务每次运行步数。类型自身设置优先，其次本项，再继承父上限。`--subagent-max-steps N\|inherit` |
| `subagents.depth` | `1` | 从主任务向下的代数。`1` 表示子任务不能再派活，`2` 允许孙任务。`--subagent-depth N` |
| `subagents.maxConcurrent` | `20` | 整棵会话树的活动子运行，包含准备、收尾和续聊。满额拒绝新任务。`--subagent-max-concurrent N` |
| `subagents.completion` | `continue` | 自动综合后台结果，或选 `notify` 等下一次明确操作。`--subagent-completion continue\|notify` |

这两项后台设置也可在 `/settings` 的 **Current session** 当场修改。调低并发上限不停止已有任务，只限制新派发。

一次模型回复及其后的一批工具调用算一步，一批有多个调用也只算一步。摘要请求和网络重试不计入这个计数。上限太小会让工作提前停止，不调整推理强度、单次输出 token 或并发。三项数字只接受正整数；主任务 `none` 取消上限，子任务 `inherit` 继承父上限，父不限时才不限。保存新默认值不覆盖已有子任务的首轮约束。旧顶层 `subagents.maxSteps` 和 `subagents.depth` 应移入 `defaults.subagents`，旧位置启动时报错。

纯文本回复达到输出或上下文上限时保留为不完整回答，停止自动继续。被截断回复中的工具调用不会执行。

工具审批检查实际执行参数，先完成适用的本地校验与标量类型转换。本地校验判定无效的参数直接返回工具错误，不弹审批；模型原始参数仍保存在历史中。OpenAI 兼容流在 `[DONE]` 结束读取，无需等待 HTTP 连接关闭，并保留此前收到的用量信息。适配器仍须确认有效的结束原因，才能执行工具调用。

路径审批按解析后的实际目标匹配，规则使用规范化的项目相对路径或绝对路径，以 `/` 分隔。例如 `src/../private.txt` 按 `private.txt` 检查，`..cache/file.txt` 仍属于项目内部。使用 `edit:src/**`，规则里不保留 `./` 或未解析的父目录段；原始输入拼写不提供额外放行或拒绝条件。

扩展通过 `slots.beforeToolCall` 在审批前显式返回 `{ args: replacement }` 替换参数，不返回则保留准备值。替换值按现有 JSON 参数规则重新校验和转换；无效替换或准备错误作为工具错误返回，不执行。审批读取固定的最终快照，执行器拿独立副本。历史和后续模型输入中的原始调用保持不变。

每个进入审批的调用都把最终参数记为 `tool/arguments` 事件，绑定原助手事件和调用 ID。检视器并列显示 **Model arguments** 与 **Prepared arguments**，拒绝的调用和缺少正文附件的恢复会话也可查看。准备记录不证明批准或执行。录制开始事件引用参数事实，不重复整份参数。前置函数沿用现有槽替换规则；工厂创建的子任务使用自身实例，静态 SDK 工具数组保留父槽继承。

执行器返回或抛错后，`tool/executed` 立即记录执行结果，未开启 Recording 的 SDK 会话也一样；它替代原录制完成事件。检视器分别显示 **Execution result**、原始输出字节 **Original output** 和 **Result for model**。最终 `tool/result` 引用执行事实，只有最终结果进入模型输入。执行前被拒绝的调用没有执行事实。已保存执行结果但缺少最终模型结果时仍保持未完成，恢复不重跑工具、不自动回填原结果。纯内存 SDK 须由宿主保存事件日志，才能在退出后恢复。

工具 `execute` 统一返回 `ToolResult`：有序 `content` 文字/图片块、可选运行期 `structuredContent`、原执行界面 `details` 和 `isError`。文字工具使用 `src/tool-result.ts` 的 `textResult(text)`，旧字符串返回接口已移除。`read` 在原有 20 MiB 整读预算内直接返回 PNG、JPEG、GIF、WebP 图片字节，图片不接受按行参数。原执行与最终模型结果都可保存内嵌图片；`details` 随原执行保存供检查，`structuredContent` 不另存原生事件。原始实录沿用现有采集规则。

扩展通过 `slots.afterToolCall` 为已知执行结果返回 `{ content?, structuredContent?, isError? }`，不返回则保持原值。回调观察不可变的原始模型调用、已审批参数和执行结果，可替换给模型的全部有序图文、配套程序 JSON 与错误标记。替换正文却未提供新 `structuredContent` 时，丢弃旧程序值。耗时、outcome 和历史引用保持不变。unknown 与没有实际执行的调用跳过回调。后处理报错时，模型收到明确的后处理错误，原执行状态仍保留。取消会结束本地等待、记录后处理已中断应答并丢弃迟到替换值；扩展代码仍须响应 signal 才能停止。前后置函数采用相同的子实例归属规则，后处理按调用顺序运行，再追加既有结果附注。

模型生成工具调用时，界面显示各工具名和已收到的参数字节数。重试、取消或失败会撤下未完成的工具预览。执行采用完整响应，仍须通过校验与审批。Provider 与 Agent 集成统一使用 `onStream` 接收文本、思考、工具参数增量和尝试生命周期；原 `onDelta`、`onReasoning` 回调已删除。增量仅供临时展示，不保存为会话事实。

扩展可以记录旁支事件，原请求捕获的输入与 HTTP 正文仍关联原请求。主会话与子任务的实时对话均按已提交事件顺序显示，包括同步观察者追加的内容；重新打开主会话也使用同一顺序。
