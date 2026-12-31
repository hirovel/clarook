# 通过标准输入输出控制 Clarook

运行 `clarook rpc`，IDE 或其他进程就能控制一个会话。向标准输入逐行写入 UTF-8 JSON，并持续读取标准输出。命令可带字符串 `id` 来关联回执，诊断写到标准错误。

```jsonl
{"id":"a","type":"prompt","message":"Review the current changes"}
{"id":"b","type":"get_state"}
```

成功接纳输入后，回执的 `data.disposition` 为 `started`（已开始）、`queued`（已入队）或 `handled`（扩展已处理）。已启动的活动另发 `agent_settled` 事件，结束状态有 `completed`、`aborted`、`stopped` 或 `error`。排队消息由实际接收它的活动统一结算。回执之间也会收到会话事件和流式更新。运行期间可用带 `message` 的 `steer` 插话或 `follow_up` 追加任务，可发 `abort` 取消，或用 `get_state` 查询。`prompt`、`steer`、`follow_up` 可带 `images`，每项为 `{ mimeType, data }`，`data` 是 base64；这些图片与 `read` 读到的图片走同一道尺寸上限（见[工具调用细节](tools.md#工具调用细节)）。需要等待完整回答时请保持标准输入开启。EOF 会触发停止和日志保存。读取正文里 `@` 的图片要花一点时间。那条消息的回执到来之前，`abort` 会取消它；另一条消息、`new_session` 与 `switch_session` 会被拒绝，后到的不会抢在它前面。

接上已恢复的会话或中途重连的客户端，可以读取订阅之前发生的内容：

| 命令 | 字段 | 回执 data |
|---|---|---|
| `get_state` | | `isStreaming`、`isCompacting`、`sessionFile`、`sessionId`、`sessionName`、`model`、`thinkingLevel`、`steeringMode`、`followUpMode`、`messageCount`、`pendingMessageCount`、`autoCompactionEnabled`、`autoRetryEnabled`、`cacheWarming`（`mode` 与 `status`） |
| `get_messages` | | `messages`：下一次请求将发送的上下文 |
| `get_last_assistant_text` | | `text`；没有带正文的回答时为 `null` |
| `get_session_stats` | | 消息与工具计数、`tokens`、`costStatus`；全部请求都有用量和价格时给出 `cost` |
| `get_entries` | `since`：已持有的条数 | 该条数之后的 `entries`、`total`，以及 `head`（当前路线叶子的下标） |
| `set_session_name` | `name`；空串表示清除 | |

`sessionId`、`sessionName`、`thinkingLevel` 未设置时省略。`userMessages` 只数用户输入，`totalMessages` 数模型上下文中的全部消息。

下列命令会改变运行中的会话。改动记入会话日志，不改写已保存的默认配置。

`clarook rpc --resume FILE` 与 `clarook once --resume FILE` 沿用该会话记录的模型、思考级别和队列模式。命令行给出的值，或命令行指定的预设里的值优先；实际恢复了哪些项会写到标准错误。扩展清单与 `afterEdit` 不从日志恢复，界面里也一样。

| 命令 | 字段 | 说明 |
|---|---|---|
| `get_available_models` | | `models`：`provider` 与 `id`，先是已配置的模型，然后是[目录里的模型](models.md) |
| `set_model` | `provider`、`modelId` | 从下一次请求起生效，一轮进行中也可以换。正在写摘要、模型不在列表内、供应商缺少 key、设了 `maxCost` 而模型没有价格，或压缩过的上下文只有当前模型能读时拒绝 |
| `get_available_thinking_levels` | | 当前模型声明的 `levels`；未声明时给出全部六级 |
| `set_thinking_level` | `level`：`off`、`low`、`medium`、`high`、`xhigh`、`max`，或用 `auto` 表示不再发送 | 下一次请求生效 |
| `set_steering_mode`、`set_follow_up_mode` | `mode`：`all` 或 `one-at-a-time` | |
| `clear_queue` | | 返回被清掉的 `steering` 与 `followUp` 文本。扩展排入的消息保留 |
| `compact` | `customInstructions`（可选） | 运行中拒绝，请先发 `abort`。压缩结束后回执，含 `summary`、`tokensBefore`、`coversFrom`、`coversUpTo`、`strategy`。会话太短无可压缩时 `success` 为 false |
| `cycle_model`、`cycle_thinking_level` | | 切到下一个可选项。`cycle_model` 只在 `modelCycle` 设置的范围里换，跳过没有 key 的供应商；条目带强度后缀时一并设定级别。没有可轮换项时 `model` 或 `level` 为 `null` |
| `set_auto_compaction` | `enabled` | 在自动压缩与仅手动压缩之间切换 |
| `set_auto_retry` | `enabled` | 开关主请求的自动重试（即 `autoRetry` 设置） |
| `abort_retry` | | 取消下一次重试前的等待并结束本轮。没有重试在等待时不做任何事 |
| `bash` | `command`、`excludeFromContext`（可选） | 执行你自己的 shell 命令，等同终端里的 `!command`。运行中拒绝。回执含 `content`、`isError`、`status`、`durationMs` |
| `abort_bash` | | 只停止正在执行的 shell 命令 |
| `get_tree` | | `positions`（含 `event`、`parent`、`current`、`onRoute`）与 `head` |
| `get_fork_messages` | | 当前路线上的用户输入，给出 `position` 与 `text` |
| `export_html` | `outputPath`（可选） | 把会话树写入新的本地 HTML 文件并返回 `path`。已存在的文件不会被覆盖 |
| `new_session` | | 在同一连接上开始新会话，沿用当前模型、思考级别和队列模式。回执给出 `cancelled` |
| `switch_session` | `sessionPath` | 按该会话记录的设置继续一个已有会话文件。文件不存在时当前会话保持不变 |
| `fork` | `position`（取自 `get_fork_messages`） | 打开一个新会话，包含该条输入之前的路线，并返回该输入的 `text` 供重新编辑 |
| `clone` | | 把当前路线复制成新会话并切换过去 |
| `get_commands` | | 可在 `prompt` 里用 `/名称 参数` 调用的扩展命令、模板与技能 |

这四个会话命令要求会话空闲且没有后台任务，请先发 `abort` 并等待结束。`cancelled: true` 表示扩展否决了这次变更。切换后事件来自新会话，更早的历史用 `get_entries` 读取。旧会话已释放而新会话无法准备时，命令失败，RPC 进程以退出码 1 结束。

`once` 与 `rpc` 对 `/模板` 和 `/技能` 的展开方式与终端界面一致。在 `rpc` 下，`prompt` 调用扩展命令时会在空闲状态执行，并以 `disposition: "handled"` 回执。

扩展可以与 RPC 客户端交互。`ctx.hasUI` 为 true，`select`、`confirm`、`input`、`editor` 在标准输出发出请求，并等待标准输入上同 id 的答复：

```jsonl
{"type":"extension_ui_request","id":"…","method":"select","title":"Pick one","options":["first","second"]}
{"type":"extension_ui_response","id":"…","value":"second"}
```

`confirm` 用 `confirmed: true` 或 `false` 答复，任何对话都可用 `cancelled: true` 取消。带 `timeout` 的对话到时、signal 中止或连接关闭都按取消结算，迟到的答复被忽略。`notify`、`setStatus`、`setWidget`（仅字符串行）、`setTitle`、`set_editor_text` 只发送不等待。`custom` 返回 `undefined`，终端专属方法不做任何事。

## 一次性运行

`clarook once "任务"` 跑一轮就退出。标准输出只放结果，形式有三种。说明、警告与错误写到标准错误，所以 `> 文件` 只收到结果。

- 不加选项时，回答文字写到标准输出。标准输出是终端时边收边写。接管道或文件时，每次回复收完整才写出，断流重试的半截不会出现；一次运行有几段回复时各起一行。标准错误最后一行是 `[session: 文件]`，请求失败时也有。
- `--json` 在运行结束时打印一个 JSON 对象。
- `--events` 把每条会话事件按记录顺序写到标准输出，一行一个 JSON。同时加 `--json` 时，最后一行是带 `"type": "summary"` 的汇总。

`--json` 汇总的字段：

| 字段 | 含义 |
|---|---|
| `ok` | 这一轮完成时为 `true`。失败或回答停在输出上限时为 `false` |
| `outcome` | `idle`（完成）、`aborted`，或 `stopped:原因`（输出上限、`--max-steps`、`--max-cost`） |
| `model`、`provider`、`selectedModel` | 最后一次请求的模型；`provider` 与 `selectedModel` 已知时才有 |
| `steps`、`requests`、`toolCalls`、`retries`、`compactions` | 只算本次运行 |
| `usage` | 本次运行的 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens` |
| `estimatedCostUsd`、`knownEstimatedCostUsd`、`estimatedCostStatus` | 只在加了 `--show-cost-estimate` 时出现 |
| `text` | 最后一条回答的文字，被截断时也有 |
| `sessionFile` | 会话文件，可交给 `--resume` |
| `tasks` | 这个会话里启动的子 agent 运行 |
| `error` | 只在失败时出现，写原因。计数与用量照报，因为失败前发出的请求已经计费 |

退出码：

| 退出码 | 含义 |
|---|---|
| 0 | 这一轮完成。停在 `--max-steps` 或 `--max-cost` 也是 0，看 `outcome` |
| 1 | 开始之后失败，或回答停在输出上限。标准输出有已收完整的回复，被截断的也在内（终端上还有半截文字），标准错误写原因 |
| 2 | 没有开始：配置无效、缺 key、未知选项、会话文件不存在。标准错误一行原因 |
| 129、130、143 | 被 SIGHUP、SIGINT 或 SIGTERM 停下。会话记下这次中断 |
