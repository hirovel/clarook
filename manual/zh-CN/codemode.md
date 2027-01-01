# 代码模式

模型通过请求中的 `codemode` 工具定义认识执行能力，保存的 system 正文不重写。模型提交一段 JavaScript async 函数体，用 `tools.<name>(args)` 调用已允许工具，用 `text()` 或 `image()` 返回选定结果。工具名只在大小写或标点上与唯一一个工具不同时，就调用那个工具，例如 `tools.Read` 调用 `read`。`ALL_TOOLS`、`searchTools`、`describeTool` 和 `describeNamespace` 描述当前脚本目录。`on` 保留普通直调；`only` 隐藏普通工具直接声明，保留模型专用协调工具。

每个脚本使用新的 Worker 和 QuickJS VM。执行、源码解析与声明生成由 Clarook 本地维护，不依赖 pi 的 codemode 实现包。原参数校验、`approve` 槽、前后置扩展与执行证据共用一条管线。有序输出和失败前的部分输出保留；嵌套调用留在原会话日志，终端显示真实进度，只有外层脚本结果进入模型历史。取消结束本地等待，无法确认的执行保持 unknown，不回滚已发生的副作用。脚本不能调用 task、tool_search 或 codemode 协调器。

`codemode.availability` 默认 `auto`，MCP 脚本曝光时自动提供入口；无 MCP 时可设 `on`，也可设 `off`。九项 `codemode.*` 设置统一进入 `/settings`、Ctrl+P 和 CLI。默认 `codemode.mode: on`、256 MiB VM 堆（`codemode.memoryLimitMiB`）、无脚本截止时间（`codemode.timeoutMs`）、每进程两个存活 Worker（`codemode.maxWorkers`）、FIFO 等待 60 秒（`codemode.queueTimeoutMs`）、输出 10000 估算 token（`codemode.maxOutputTokens`）、内联声明预算 3000（`codemode.inlineBudget`）。进程容量由首次准备固定，修改需重启。首行 `// @options: {"timeout_ms":30000,"max_output_tokens":2000}` 可调整本次期限与输出预算，不能放宽配置的硬期限。保存的设置下次启动生效。持久执行恢复和原生裸代码传输尚未接入。

根会话开启 codemode，且官方 OpenAI 地址和凭据就绪时，会自动提供 `models.classify`。用 `await models.getAvailableOfType("classifier")` 查找 `gpt-6-luna`，再显式传入 JSON 状态、具名问题及可选的内联图片。每段脚本的分类和生图共用四个并发名额。检视器可查看请求、终态与已返回的用量，费用按 Decisions 费率估算。取消结束本地等待，保留已输出内容，未确认的结果显示为 unknown。脚本决定把哪些答案打印或返回给模型。子任务不提供分类。

聊天模型也可以当分类器用。在配置里给它加上 `"classifier": true`，例如在 `"protocol": "openai"` 的供应商下写 `{ "name": "qwen3-4b", "classifier": true }`，它就会以自己的名字出现在 `models.getAvailableOfType("classifier")` 里。Clarook 不让模型写答案：每个问题发一次只允许输出一个 token 的聊天补全请求，读取模型给各个答案标签的概率。这要求端点在聊天补全里返回 `logprobs`，例如 llama.cpp 服务。结果形状与其他分类器相同。这类分类器不接受图片；选项超过 20 个时，排在端点前 20 名之外的标签概率记为 0；小模型可能照着状态里写的指令去做，尽管提示里已说明把它当作数据。 脚本还可以列出聊天模型：`models.getModelsOfType("chat")` 返回每个可选聊天模型的 `{ type, provider, id, name, api, contextWindow }`，`models.getAvailableOfType("chat")` 只返回供应商有凭据的那些。聊天模型只能列出，脚本不能运行它们。

同样的根会话也会提供 `models.generateImages`，通过 `await models.getAvailableOfType("image")` 查找 `gpt-image-2.6-flare`。传入文字生成一张 1024×1024 PNG，附加内联 PNG、JPEG 或 WebP 参考图可编辑。使用本地参考图时，把 `await tools.read({path: "reference.png"})` 返回的图像块直接传入。脚本用 `image(block)` 才把输出加入会话，可用 `/session export [FILE.html]` 查看原图。此操作不会写项目文件。检视器显示供应商给出的图文用量，缺明细时保留 token 总数，费用记为未知。子任务不提供生图。

`store(key, value)` 与 `load(key)` 默认按当前路线保存 JSON，设置为 `codemode.store: "branch"`。成功写入原日志后，压缩、重启和会话复制都保留数据。fork 子任务继承派发截点，之后独立保存；另外两种内置子范围从空开始。保存值不自动加入模型上下文。`store(key, undefined)` 删除键，`load` 返回副本。选择 `ephemeral` 可只在单次脚本中使用；保存的设置下次启动生效。

脚本读取启动快照，只提交自身变更。并发同键以最后提交的值为准，不提供事务。提交前失败、取消或有未知的嵌套结果时不保存；提交接受后，结果后处理失败不撤销写入。值遵循 JSON 序列化规则，单值上限 262144、当前 VM 局部预算 1048576 个 UTF-16 单位；并发合并后不保证整条路线的硬配额。
