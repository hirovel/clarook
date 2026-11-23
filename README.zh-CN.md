# Clarook

**看清上下文，决定下一步。**

Clarook 是一个终端 AI agent，让你查看 API 来回内容、编辑上下文，并配置 agent 的工作方式。

- **看清模型看到什么。** 查看请求正文、响应、返回的思考内容和工具结果。
- **决定下一次发送什么。** 在终端里编辑或排除上下文，保留原始历史。
- **组装自己的 agent。** 选择模型、工具、技能和策略，将组合保存为预设。

![Clarook 组合设置：独立配置各个组件](assets/clarook-setup.png)

在 `/settings` 独立调整各个组件，应用于当前会话或保存为默认值。

[English](README.md) · [更新记录](CHANGELOG.md)

## 开始使用

安装 Clarook：

```sh
npm install -g clarook@latest
```

需要 Node.js 22.19+。

在项目目录启动：

```sh
clarook
```

首次启动时，选择供应商，输入 API key，再选择模型及其作用域。

输入任务，按 Enter 发送。Esc 中断当前轮，`/quit` 退出。

进入 Clarook 后，输入 `/help` 查看命令与快捷键，`/settings` 修改配置。

菜单用方向键选择、Enter 确认、Esc 返回。设置页的操作显示在列表下方，用 ←→ 选择。

运行 `clarook --help` 查看启动参数，`clarook --version` 打印已安装的版本。

输入或输出不是终端时，`clarook` 跑一轮就退出，与 `clarook once` 相同：`git diff | clarook "Review this change"`，或 `clarook "Summarize this repository" > summary.txt`。管道进来的内容排在任务文字之前，属于同一条消息；没有任务文字时，管道内容就是任务。`clarook tui` 强制打开终端界面。

Clarook 让 Node 把编译结果存进它的编译缓存，之后启动更快。设 `NODE_DISABLE_COMPILE_CACHE=1` 可关掉，设 `NODE_COMPILE_CACHE` 可指定目录。

更新到最新发布版本，先退出 Clarook，再运行：

```sh
clarook update
```

它向 npm 查询最新稳定版，确有新版本时运行 `npm install -g clarook@版本号`，版本号就是查到的那个。`--force` 重装当前版本。`clarook update --packages` 更新全部已声明的包，`clarook update SOURCE` 更新其中一个，`clarook update --models` 立即从 models.dev 刷新模型目录，`--all` 三样都做。如果 Clarook 是用别的包管理器装的，在配置里把 `selfUpdateCommand` 设成一个 argv 数组，例如 `["mise", "use", "-g", "npm:{packageName}@{version}"]`；`{packageName}`、`{version}`、`{installSpec}` 会被替换。源码检出不能这样更新，请用 git。连不上 npm 时不做任何改动。

更新成功后，`clarook update` 会打印跨过的各版本的更新日志。

Clarook 自己会发起的联网只有两处：启动时的新版本检查，和每天一次的模型目录后台刷新。设置 `offline`（或加 `--offline`）两处都停，改用已缓存或内置的目录。模型请求、工具以及你自己执行的命令仍会联网。

无需全局安装时，可用 `npx clarook@latest`。

[GitHub Releases](https://github.com/hirovel/clarook/releases) 也提供预构建包：`npm install -g https://github.com/hirovel/clarook/releases/latest/download/clarook.tgz`。

从 npm 注册表安装时依赖是固定的：包里带有 `npm-shrinkwrap.json`，每个依赖（直接的和传递的）都按 Clarook 测试时的确切版本与校验值安装。`clarook update` 的安装方式相同。npm 只对注册表安装执行这个文件；按地址或从文件安装发行包时，只有直接依赖是固定的。

Clarook 启动后检查新版，显示手动更新命令。可在 `/settings checkUpdates` 的已保存默认值中关闭检查，或启动时加 `--no-check-updates`。`/help update` 查看更新说明。

## 使用 Clarook

### 查看 API 来回内容

Ctrl+R 按顺序列出每次请求。在主屏用 Shift+PgUp/PgDn 选中请求后，Ctrl+R 直接打开该请求的接收内容。查看发送的消息、工具定义、捕获的 HTTP JSON、回复、返回的思考内容和原始工具输出。在发送与接收视图中，↑↓ 选择内容块，Enter 逐块展开，PgUp/PgDn 翻页。保存的正文、重建视图和缺失记录分别标注。捕获的 HTTP JSON 开头有一份请求布局：请求里的每个字段按发送顺序各占一行，写明大小和里面是什么，可以直接看出系统提示词、工具定义和每条消息各在哪个字段。会话目录与环境事实由 Clarook 以 user 角色加在工具定义之后，各个视图里都标明是 Clarook 加的。

事件历史在首次普通请求、工具定义变化及完整观测重新补足当前目录证据时保存完整声明；目录已知且未变化时沿用前一快照。补写的快照只证明后续请求，不追认此前缺口。重启后即使缺少可选录制附件，仍可检查当时的定义；旧请求缺少证据时明确标为不可用。快照保留在本地历史，不增加发给模型的消息。

接收视图提供 `edit` 替换预览和 `write` 提交正文，并标注工具结果状态。完整参数仍可查看；预览展示提交的文字，不是完整文件快照。

### 编辑上下文

在主输入框按 Ctrl+G，可以用外部编辑器修改未发送的草稿。可设置 `defaults.externalEditor` 或传入 `--external-editor "code --wait"`。未指定时依次查找 `VISUAL`、`EDITOR`，最后使用 nano（Windows 使用记事本）。编辑器成功退出后，文字回到草稿，原附图仍在；编辑器报错时保留原稿。

在 Ctrl+E 中选中消息，按 `e` 直接编辑。工具结果有多段文字和图片时，可只改其中一段。保存或取消后回到原列表，可以继续编辑。

Ctrl+R 查看历史请求，Ctrl+E 检查当前投影出的上下文。该视图不含草稿，发送时还可能压缩历史或追加上下文。在内部编辑器修改当前有效的系统指令、消息和工具结果，可以排除消息、恢复编辑前的原文，也可以将上下文回退到之前的步骤。原文与修改记录保留，可查看对照。已被摘要覆盖或清除的内容不能直接修改，也不能跨过摘要回退，程序会说明操作无法兑现的原因。重试只选择当前有效上下文中的助手回复。

上下文列表按角色和内容辨认消息，显示占用粗估与状态。来源事件号留在消息详情和 Events 中供追溯，编辑与导航不需要记住这些编号。

用 `/session tree` 按角色和内容浏览路线。可以预览某个位置的输入，不停止工作、不发送请求；空闲时选择路线，运行中明确选择 **Stop and switch**。原日志同时保留两条路线，成功选择后即使不再发消息，重启也会记住。系统与消息修订、排除、摘要、计划和继承上下文按所选路线读取；当前模型、思考强度、工具和会话目录保持。只允许选择完整工具交换的位置。明确的 unknown 应答算完成交换，但不表示执行已确认。内核集成在空闲时调用 `Agent.selectHistory(eventIndex)`。 在树中选择 **Summarize and switch**，可把离开路线的发现整理后带到目标路线。它使用当前模型和思考强度，已知用量计一次，完整摘要成功后才切换；取消或失败保持来源路线。普通选择不请求模型，原路线全文保留。摘要正文可用 Ctrl+E 编辑或排除。 **Filter view** 可选择全部节点、隐藏工具结果、只看用户消息或只看带标签节点。筛选只影响当前打开的视图。原生密文窗口不能整理成文字摘要，仍可普通选择。内核集成用 `Agent.summarizeHistory(eventIndex)` 调用这一显式动作。

系统指令将每段的身份、正文、来源和启用状态保存到事件历史。在 Ctrl+E 选中 system 行，Enter 打开分段列表，按 `e` 编辑某段，Enter 开关该段。`a` 添加或编辑 Custom 个人正文，空 system 也可使用。`/edit N system` 打开同一列表；`/edit N system SECTION_ID [text]` 修改指定段。关闭的段在重启后仍保留正文。初始指令只生成一次。普通续聊、历史恢复和技能发现沿用保存的正文，包括你对 Skills 段的编辑。比较包含身份、来源、开关和已删除或关闭的正文。纯文本系统指令作为可编辑的 Custom 段显示。当前/默认设置来源操作会按所选设置明确重建整个组合。

输入比较分开显示文档变化、未变消息正文、完整工具定义和依赖供应商的回传状态。系统编辑在来源身份对应时指出段内首次文本差异。捕获的 HTTP 字节和 JSON 结构分别比较，缺少实录时保持未知。这些差异不证明缓存命中，供应商报告的缓存用量单独显示。

排除历史也会把前缀变化传给 Anthropic 的既有保守回传策略：边界前的思考块保持可回传，后续历史思考块不再进入请求。日志原文仍可检查。Chat 可读思考沿用所配置的回传规则。

已知工具定义变化时，发送前省略变更前的 Anthropic 签名思考。清理后的输入产生的新块，在定义稳定且通过原有模型与上下文编辑检查时可以回传；切回旧定义也不恢复已省略块。原始记录保留。

回传限制以独立事件保存，区分“不能再发送”和“已从当前上下文省略”。在 Events 的 Kernel 或 Changes 中查看。请求失败、会话复制后仍保留这些限制，原始回答和更早请求的输入不变。

旧请求缺少完整工具定义证据时，沿用现有模型与上下文编辑检查，保留原始签名块。缺证据本身不判为失效。当前声明不能证明历史定义，回传资格不依赖可选录制附件；客户端不保证服务端接受。

Model summary 和 Pipeline 默认只保存模型生成的摘要，不额外追加文件调用清单。用 `/settings compactionAppendCallPaths on` 或 `--compaction-append-call-paths true` 开启，追加原调用参数中的 read 和 write/edit 路径。Structured summary 始终保留其累计清单。设置只影响后续压缩，不追改已有摘要。完整调用历史仍在原日志中；路径清单不表示执行成功。

压缩对照展示整次压缩开始前的生效上下文，计入编辑、排除、之前的摘要和已清除结果。压缩后仍保留的消息，例如受保护的会话目录，不计入已替换清单、条数和 token。Ctrl+E 使用同一份内容。混合工具结果按块选择，只编辑选中的文字，其他文字与图片位置保留；图片显示格式、字节数和名称。复合策略可能在调用摘要前再次改变输入，该调用的正文需单独查看摘要请求。原始记录仍在 Events 查看；正文中的终端控制字符显示为可见转义。在 `replay --compaction N --json` 中，`covered` 和 `cleared` 保存生效消息，对应的 `*Indices` 指明来源事件。

每项操作说明是影响下一次输入、立即发送请求，还是创建会话文件。发送后，在 Ctrl+R 查看捕获的请求，核对实际发出的内容。消息之间的其他运行记录折叠为日志行，选中后按 Enter 查看记录。

运行中 Enter 排入插话，Alt+Enter 排入当前 turn 结束后的留言。主模型调用发生符合续跑条件的失败时，原错误仍可见，尚未投递且未暂停的输入可作为新活动继续。取消、步数上限及不具接续资格的活动终止失败仍暂停未投递输入。原本暂停的消息保持暂停，新问题不会发送它们；用 `/session inputs` 编辑、移除或手动继续。 `steeringMode` 与 `followUpMode` 分别控制每个有效边界投递一条（`one-at-a-time`，两者缺省）或全部（`all`）。可在 `/settings`、默认配置或 `--steering-mode`、`--follow-up-mode` 设置。它们只控制数量，原 `steering: step|turn` 控制时点；符合条件的 steer 优先于 followUp。逐条投递可能增加模型往返，不是提速算法。

没有有效 API 实测时，上下文粗估包含当前工具定义。有效实测已包含工具，只补算后续新增消息；模型切换、已记录的工具变化和新增图片会使旧基准失效。本地估算不包含图片 token、私有回传物和供应商协议封装，历史 API usage 仍保留供对照。

完整声明历史可证时，上下文估算和自动压缩会直接核对活动工具的名称、描述和参数；MCP 同名更新在保存新快照前也能识别。当前声明产生新的有效测量后，由它接替，不重复计算工具占用。

中断回复的 usage 保留供检查，但不作为完整上下文基准。fork 子任务从自己的测量范围开始。自定义组装请求估算它实际持有的消息正文，其测量不延用到标准投影；自动压缩仍在自定义组装前检查标准投影。

`pnpm checkup <session.jsonl>` 对照存储的预测与同一请求返回的输入用量，汇总绝对和相对差额。漂移判据检查稳定性，不证明准确；缺少输入测量或被中断的请求不进入差额汇总。

### 配置组合

`/settings` 分开当前会话与已保存默认值。勾选工具和自动技能范围，配置技能目录、模型思考强度和上下文策略。状态栏提供布局预览与组件开关，组合可保存为命名预设，随时加载。

Skills 分类集中展示发现目录、调用模式、自动范围和加载方式。`/inspect skills` 与技能详情显示准备正文的字符数，以及描述和正文各自的 token 粗估。这些数字不含调用包装、参数和引用文件；当前实际输入在 Ctrl+E 查看。

会话中尽量保持工具定义稳定。单次任务的偏好写进消息；需要改变工具的一般使用建议时，再编辑描述。定义变化可能减少提示词缓存复用。MCP 刷新会保留已有工具的相对顺序，同时应用新的定义和执行器。

可选费用估算只统计主会话，不含子任务。金额依据返回的 token 用量和配置或目录价格计算，不是账单。 模型调用返回时独立记录用量，失败携带的已知用量也保留。费用按发出请求的模型计价，每次请求只计算一次。随历史复制的用量事实也参与新会话累计；父子统计不能直接相加作为整个任务的账单。 一次性模式的 JSON 与事件流摘要只统计本次运行，恢复会话时也不累加旧轮开销。

技能的发现位置：用户级 `~/.clarook/skills`、`~/.agents/skills`、`~/.claude/skills`，项目根下的 `.agents/skills` 与 `.claude/skills`。缺省情况下，系统提示词里每个技能占一行（名字、说明、路径），任务匹配时模型自己去读该技能的 `SKILL.md`；你也可以用 `/名称 你的要求` 手动调用。把 `prompt.skills.mode` 设为 `manual` 则请求里不带技能目录。技能模式、来源目录、自动范围与加载方式保存给以后准备的会话，当前正文和工具保持不变。新会话或明确的当前/默认组合重建可使用保存的设置，历史恢复沿用已记录组合。初始指令与运行技能共享一次发现结果；重启后可重新发现外部资源，但不会改写保存的指令。工具统一遵循会话审批规则，技能元数据不授予权限。MCP 工具与 JavaScript/TypeScript 扩展可以添加能力或替换策略。

MCP 只用完整分页结果刷新工具表。重复 cursor 或超过 100 页会使刷新失败，旧工具表保留。 共享连接的会话分别发布工具目录：本地名称冲突只保留该会话的旧目录，并在其日志记诊断，其他会话仍正常更新。关闭 stdio 连接时，即使直接服务进程已经退出，也会清理本地管道和剩余的 POSIX 进程组。

MCP 工具调用返回的图片作为有序图像块返回，字节随会话日志保存。音频与不支持的图片格式仍保存为产物文件；复用工具调用 ID 不会替换以前保存的文件。

声明资源能力的服务器还会注册 `mcp_resource__<server>__list`、`mcp_resource__<server>__templates` 和 `mcp_resource__<server>__read`。列表每次返回一页，继续时原样传入 `nextCursor`，包括空字符串。模板描述 URI 格式，read 把具体 URI 交给该服务器读取。仅提供资源的服务器无需实现 `tools/list` 也能连接。连接时不列资源库存、不读取正文。

资源工具使用独立审批命名空间，例如 `mcp_resource:docs:read`。已有 `mcp:docs:*` 放行或拒绝规则均不匹配它；全局规则和所选审批模式照常。`enabledTools` 和 `disabledTools` 仍只筛远程工具原名，资源工具可用 `/tools` 或 `tools.disable` 控制。过长或特殊服务器名使用稳定编码段，三个资源操作共用该段；以 `/tools` 显示的实际名称为准。所有生成的 MCP 工具名最多 64 字符。合法短远程名称保持不变，超长名称使用原有稳定 hash 后缀。使用旧 65–128 字符生成名的完整审批或工具禁用规则，需要改成 `/tools` 显示的当前名称；`enabledTools`/`disabledTools` 仍按远端原始工具名筛选。历史日志不重写，子任务身份保留首次允许名称；固定旧长名的子任务会明确报告缺失工具，不静默改变约束。

资源读取按原顺序返回文字和 PNG、JPEG、WebP、GIF 图像。其他二进制只给出 URI、MIME 与字节数描述，不声称已读取文件正文。可用的原 RPC/输出录制保留原响应，不另创建二进制产物文件。OAuth 与资源订阅仍未支持。

MCP 服务器支持 `exposure: "direct" | "deferred" | "codemode" | "hidden"`。默认 `codemode`，已允许工具不直接声明，由脚本入口调用。`direct` 直接声明；`deferred` 由本地 `tool_search({ query, limit? })` 搜索加载，从下一次模型请求起声明，缺省最多命中 8 项。`hidden` 不声明、不发现，也不能从脚本调用。在已有服务器声明中加入这些字段即可：

```json
{
  "exposure": "deferred",
  "toolExposure": { "health": "direct", "delete_*": "hidden" }
}
```

`toolExposure` 匹配远端原始工具名。精确项优先，其次按对象顺序取首个匹配的 `*` 模式，最后使用服务器模式；这里 `?` 是普通字符。已有远端白黑名单和用户工具开关仍先限制目录。资源三工具继承所属服务器模式，继续独立审批。hidden 服务器可单独开放业务工具，但不会因此开放资源。脚本调用仍遵循原工具/资源审批和子任务首轮工具白名单。

搜索用本地 BM25 匹配名称、描述、schema 字段和命名空间说明，不执行命中工具、不调用模型、不抓取远端 schema 引用。同一回答里同时搜索并猜名调用尚未声明的工具，调用会被拒绝，下一请求才可使用。`/mcp` 与 `/inspect tools` 区分当前声明、待发现和隐藏项；上下文估算只计当前声明。按需发现可能多一次模型往返，已加载定义也会继续占用上下文，不保证所有任务更快。

选择作为当前路线事实保存到原日志。重启、会话复制、文字或原生压缩均按所选路线恢复，不靠摘要或可编辑的搜索结果重建。运行中隐藏、撤下或替换服务器会移除当前选择，同名 deferred 返回后需要重新发现。恢复时到首次请求仍未出现的名称会被丢弃，迟到登记不会让它复活；reload 对及时恢复的定义保留选择。子任务取得派发时已允许目录，包含已知但尚未加载的 deferred 名称，仍固定首次白名单，后续未知名称不能扩权。

模型通过请求中的 `codemode` 工具定义认识执行能力，保存的 system 正文不重写。模型提交一段 JavaScript async 函数体，用 `tools.<name>(args)` 调用已允许工具，用 `text()` 或 `image()` 返回选定结果。`ALL_TOOLS`、`searchTools`、`describeTool` 和 `describeNamespace` 描述当前脚本目录。`on` 保留普通直调；`only` 隐藏普通工具直接声明，保留模型专用协调工具。

每个脚本使用新的 Worker 和 QuickJS VM。执行、源码解析与声明生成由 Clarook 本地维护，不依赖 pi 的 codemode 实现包。原参数校验、审批、前后置扩展与执行证据共用一条管线。有序输出和失败前的部分输出保留；嵌套调用留在原会话日志，终端显示真实进度，只有外层脚本结果进入模型历史。取消结束本地等待，无法确认的执行保持 unknown，不回滚已发生的副作用。脚本不能调用 task、tool_search 或 codemode 协调器。

`codemode.availability` 默认 `auto`，MCP 脚本曝光时自动提供入口；无 MCP 时可设 `on`，也可设 `off`。九项 `codemode.*` 设置统一进入 `/settings`、Ctrl+K 和 CLI。默认 `mode: on`、256 MiB VM 堆、无脚本截止时间、每进程两个存活 Worker、FIFO 等待 60 秒、输出 10000 估算 token、内联声明预算 3000。进程容量由首次准备固定，修改需重启。首行 `// @options: {"timeout_ms":30000,"max_output_tokens":2000}` 可调整本次期限与输出预算，不能放宽配置的硬期限。保存的设置下次启动生效。持久执行恢复和原生裸代码传输尚未接入。

根会话开启 codemode，且官方 OpenAI 地址和凭据就绪时，会自动提供 `models.classify`。用 `await models.getAvailableOfType("classifier")` 查找 `gpt-6-luna`，再显式传入 JSON 状态、具名问题及可选的内联图片。每段脚本的分类和生图共用四个并发名额。检视器可查看请求、终态与已返回的用量，费用按 Decisions 费率估算。取消结束本地等待，保留已输出内容，未确认的结果显示为 unknown。脚本决定把哪些答案打印或返回给模型。子任务不提供分类。

聊天模型也可以当分类器用。在配置里给它加上 `"classifier": true`，例如在 `"protocol": "openai"` 的供应商下写 `{ "name": "qwen3-4b", "classifier": true }`，它就会以自己的名字出现在 `models.getAvailableOfType("classifier")` 里。Clarook 不让模型写答案：每个问题发一次只允许输出一个 token 的聊天补全请求，读取模型给各个答案标签的概率。这要求端点在聊天补全里返回 `logprobs`，例如 llama.cpp 服务。结果形状与其他分类器相同。这类分类器不接受图片；选项超过 20 个时，排在端点前 20 名之外的标签概率记为 0；小模型可能照着状态里写的指令去做，尽管提示里已说明把它当作数据。 脚本还可以列出聊天模型：`models.getModelsOfType("chat")` 返回每个可选聊天模型的 `{ type, provider, id, name, api, contextWindow }`，`models.getAvailableOfType("chat")` 只返回供应商有凭据的那些。聊天模型只能列出，脚本不能运行它们。

同样的根会话也会提供 `models.generateImages`，通过 `await models.getAvailableOfType("image")` 查找 `gpt-image-2.6-flare`。传入文字生成一张 1024×1024 PNG，附加内联 PNG、JPEG 或 WebP 参考图可编辑。使用本地参考图时，把 `await tools.read({path: "reference.png"})` 返回的图像块直接传入。脚本用 `image(block)` 才把输出加入会话，可用 `/session export [FILE.html]` 查看原图。此操作不会写项目文件。检视器显示供应商给出的图文用量，缺明细时保留 token 总数，费用记为未知。子任务不提供生图。

`store(key, value)` 与 `load(key)` 默认按当前路线保存 JSON，设置为 `codemode.store: "branch"`。成功写入原日志后，压缩、重启和会话复制都保留数据。fork 子任务继承派发截点，之后独立保存；另外两种内置子范围从空开始。保存值不自动加入模型上下文。`store(key, undefined)` 删除键，`load` 返回副本。选择 `ephemeral` 可只在单次脚本中使用；保存的设置下次启动生效。

脚本读取启动快照，只提交自身变更。并发同键以最后提交的值为准，不提供事务。提交前失败、取消或有未知的嵌套结果时不保存；提交接受后，结果后处理失败不撤销写入。值遵循 JSON 序列化规则，单值上限 262144、当前 VM 局部预算 1048576 个 UTF-16 单位；并发合并后不保证整条路线的硬配额。

用 `/settings mcp`、设置页中的 MCP 行或 Ctrl+K 修改服务器模式与 JSON `toolExposure`。修改写回原用户或项目声明，保留其他字段，从后续请求起生效。项目文件变更需沿原摘要审核；拒绝后保留当前连接，文件中的修改仍保留。扩展声明只读。`--mcp-exposure 'docs=deferred'` 与 `--mcp-tool-exposure 'docs={"delete_*":"hidden"}'` 在来源优先级决出服务器后覆盖字段，也适用于后来登记的服务器；运行中设置页把被参数覆盖的字段标为只读。这些字段统一登记，不额外复制进 `defaults`。

扩展可在启动准备或运行中登记临时 MCP 服务器：

```js
export default (ctx) => {
  ctx.registerMcpServer("docs", {
    command: "node",
    args: ["/absolute/path/to/docs-mcp.mjs"],
    cwd: ctx.cwd,
  });
  return {};
};
```

`ctx.unregisterMcpServer("docs")` 撤回登记，`ctx.getMcpServers()` 返回扩展登记及来源的独立副本。同扩展可替换自己的名称，其他扩展不能抢占。配置文件声明优先，包括禁用或本次跳过的项目项。登记同步校验、保存当前配置形状的快照，不承诺连接已经就绪。`/mcp` 显示 Connecting、Ready、Failed、Closed 和来源，`/resources` 也显示被遮蔽的登记。登记和浏览均不调用模型；旧的文字入口 `/inspect mcp` 已移除。

已获准运行的扩展可以派生 MCP 进程或网络连接，不再逐份审核动态配置。项目扩展许可、`.mcp.json` 独立审核和工具/资源执行审批仍各管原范围。登记只属于本 runtime，重启或 reload 由扩展重新登记，不把连接定义或凭据写入会话日志。文件与扩展登记使用相同的曝光规则。MCP OAuth 仍未支持。

替换或撤回服务器会立即停用旧入口。捕获了旧工具但尚未发出的调用明确失败；已发送的调用保留原连接，仍有持有者时可以完成。最后一个引用关闭时，工具结果可能为 unknown，不改投新地址或自动重跑。打开中的准备会取消，迟到结果丢弃。运行期新连接失败显示 Failed，不恢复旧地址；准备阶段 required 或首次工具安装失败仍拒绝候选。

子任务先取得直接父 scope 的登记快照，再执行自身扩展工厂，之后各自修改。每次动态工具视图都与首次允许名称取交集，续聊和嵌套同样有效。reload 保持整棵当前任务树空闲，先准备候选；失败保旧，成功后旧登记入口失活，其他存活会话保自己的资源。清理失败会保留连接 owner，允许明确重试。


用 `--extension ./release.mjs` 加载 JavaScript 或 TypeScript 扩展。除工具与槽外，扩展可以返回 `commands`，在 `/help`、斜杠补全和 Ctrl+K 中显示。命令在空闲时调用 `handler(args, { cwd, log, hasUI, ui })`；参数是普通文字，不自动展开附件、模板或 shell。名称是无空白、斜杠或控制符的单个 token。与内置命令、模板、技能或其他扩展重名会报错，并显示双方来源。

自动扩展来自 `CLAROOK_HOME/extensions`（通常为 `~/.clarook/extensions`）与 `<会话根>/.clarook/extensions`。支持平铺 `.ts`、`.js`、`.mjs` 文件，以及直接子目录中的一个 `index.ts`、`index.js` 或 `index.mjs`，按此优先顺序选择。不向祖先搜索、不递归、不读取包清单。来源按路径排序，依次加载个人、项目、显式选择。同一物理文件的自动引用只加载一次，显式选择优先；已有显式重复与名称冲突仍报错。

`/settings extensionDiscovery` 可选 `all`（默认）、`user`、`off`，命令行对应 `--extension-discovery all|user|off`，下次准备会话时生效。未信任的项目自动模块首次导入前，TUI 提供 **Trust and remember**、**Skip project extensions**、**Cancel**。记忆许可只属于明确选择的精确 canonical 会话根，允许以后版本，不继承祖先许可。许可存入用户配置的 `projectExtensionTrust`，删除对应根条目可撤回未来准备的许可；它与 MCP 配置审核独立。读取参数声明也会执行模块代码，权限与 Clarook 进程相同。非交互 once 遇到未信任的项目自动模块会拒绝，并提示先在 TUI 审核。

自动模块在准备时重新发现，不保存成显式选择。`/resources` 显示来源与跳过诊断。内置帮助与显式扩展帮助不发现自动模块。每次准备只读取一份模块声明，再为根与子任务分别创建实例。

当前会话及整棵任务树空闲时，使用 `/reload` 刷新扩展、技能、模板和配置中的能力定义。本地 ESM `.ts`、`.js`、`.mjs` 代码与通过本地路径导入的依赖一起刷新。CommonJS 和包依赖更新需要重启；重启也会释放旧 ESM 记录。其他会话的后台任务继续使用原资源。

重载保留同一会话、路线、保存的 system、已加载技能正文、当前模型/effort、工具开关和设置选择，不用新 defaults 覆盖。新技能可通过斜杠命令与 `/resources` 使用；system 中已经保存的目录索引仍需显式重建才更新。图文草稿保留，排队用户输入恢复后暂停，内核不因重载调用模型或自动压缩。项目扩展许可与 MCP 摘要审核继续独立，MCP 沿原连接复用/重连规则。候选失败保留旧宿主，可信扩展已发生的外部副作用不回滚。成功激活后，旧宿主的消息、entry 和 UI 入口失效；根扩展在激活后收到启动通知，重载时 `session_start.reason === "reload"`，子任务仍在实际绑定运行时启动。

```js
export default () => ({
  commands: [{
    name: "release",
    description: "Prepare a release",
    getArgumentCompletions(prefix) {
      return ["staging", "production"].filter(value => value.startsWith(prefix))
        .map(value => ({ value, label: value }));
    },
    async handler(args, { ui }) {
      const environment = ["staging", "production"].includes(args)
        ? args : await ui.select("Environment", ["staging", "production"]);
      if (environment === undefined || !(await ui.confirm("Release", environment))) return;
      const version = await ui.input("Version", "For example, 1.2.3");
      if (version !== undefined) ui.notify(`Ready: ${environment} ${version}`);
    },
  }],
});
```

扩展可在首次选择模型前登记模型服务：

```js
export default (ctx) => {
  ctx.registerProvider("local", {
    protocol: "openai",
    baseUrl: "http://127.0.0.1:8080/v1",
    requiresApiKey: false,
    models: [{ name: "chat", contextWindow: 32768 }],
  });
  ctx.registerProvider("company", {
    models: [{ name: "chat", contextWindow: 128000 }],
    requiresApiKey: false,
    create(model) {
      return {
        model,
        async complete(input, tools, options) {
          // 在这里请求自有服务并返回 AssistantTurn。
          return { text: "Ready.", toolCalls: [], stopReason: "end" };
        },
      };
    },
  });
  return {};
};
```

配置式登记使用现有 `openai`、`openai-responses`、`anthropic` 协议。自定义登记的 `create(model, key?)` 返回现有 `Provider`；异步准备可在扩展工厂内完成。凭据沿用环境变量、原凭据文件与 `/login`，`requiresApiKey: false` 明确允许无 key。登记本身不请求模型，定义只在内存。保存默认只保存模型名称，后续启动仍需加载对应扩展。

`ctx.unregisterProvider(name)` 只能撤销自己的登记，存在配置底座时恢复底座。不同扩展不能覆盖或撤销彼此的项。配置式重复登记合并明确字段，`models` 整份替换；自定义工厂重复登记整份替换。`/reload` 按新一代扩展重新登记，准备失败保留原宿主。运行期新适配器准备失败时保留原登记。

运行期改动立即影响下一次请求，包括正在进行的回合。已经发出的请求与已经派发的子任务保留原适配器。当前模型的窗口、价格与可用 effort 级别刷新，已选 effort 不变。当前模型移出目录时保留所选元数据，仍通过当前 Provider 请求该 ID；整个 Provider 移除后保留名称，后续请求明确报不可用。`/resources` 显示 Provider 来源和保留的旧选择，不展示连接定义或凭据。

扩展还可注册虚拟模型，为每次逻辑请求选择已登记的真实模型：

```js
export default (ctx) => {
  ctx.registerVirtualModel({
    provider: "routing",
    id: "auto",
    effortLevels: ["low", "high"],
    route(request) {
      const previous = request.reason !== "user" ? request.previous : undefined;
      return {
        model: previous?.modelLocator ?? (request.effort === "high" ? "company/strong" : "company/fast"),
        effort: previous?.effort ?? request.effort,
      };
    },
  });
  return {};
};
```

先把 `company/fast` 和 `company/strong` 登记为真实目录模型。虚拟条目不需要自己的凭据。`route` 可异步，接收只读 `messages`、`selectedModel`、选中 `effort`、`reason`（`user`、`continuation`、`retry`、`direct`），以及可选的 `previous`、`failed`、`state`、`nativeSource` 和取消 `signal`。返回真实 `provider/model` 与可选 effort；未返回时继承本次请求值，再按真实模型能力向下匹配。拒绝虚拟递归和目录外目标，不新增自动换模型或额外 HTTP 重试。

选中的虚拟模型保持不变。界面显示“选择 → 实际模型”；请求、用量与费用估算使用真实 Provider、模型、effort 和窗口。先路由，再检查预算；压缩后普通请求保持本次目标。文字摘要独立选择一次 `direct` 目标，整次双摘要共用；原生压缩固定实际来源。纯工具结果清除不需要路由；包含摘要的 pipeline 可能先准备 direct 目标，即使前置清除已足够而最终不调用模型。

返回 JSON `state`，例如 `{ phase: "build" }`，即可在原日志当前路线保存路由状态。不返回或返回 `undefined` 保持原状态，`null` 清空。重启、文本压缩和会话复制都保留它。状态在真实请求前接纳；请求随后失败也不回滚。direct 摘要和子模型首轮选择不读写它。取消后立即结束本地等待，迟到或过期结果不保存状态、不发送请求；扩展自身的异步工作仍需配合 `signal` 停止。

默认子任务继承发起 task 调用的真实模型和 effort。类型明确选择虚拟模型时，用自身已准备上下文仅路由一次，然后把真实模型及有效 effort 固定在原身份中，续聊与默认孙任务沿用。自定义 scope 只运行一次，收到父实际模型；不继承父路由状态。自定义原生 Provider 若要回传原生窗口，须声明不含敏感信息的 `nativeSource`；协议、Provider、端点指纹与模型全部相符才继续，不符时在网络前报错并保留密文。`ctx.unregisterVirtualModel(provider, id)` 沿用扩展归属与当前代规则；移除已选虚拟项后明确显示不可用。

每个已加载扩展持有一个会话 context：`cwd`、只读 `log`、`getFlag(name)`、`hasUI`、`ui`、`sendMessage`、`appendEntry`、`registerProvider`、`unregisterProvider`、`registerVirtualModel`、`unregisterVirtualModel`、`registerMcpServer`、`unregisterMcpServer` 和 `getMcpServers`。工厂可提前保存 UI facade，所属会话 TUI 连接后即可使用，命令结束不会销毁它。根与子运行资源各自拥有扩展实例。后台与 once 实例没有 UI。

取消时 `select`、`input`、多行 `editor` 和 `custom` 返回 `undefined`，`confirm` 默认 No 并返回 `false`。单行输入接受空串，第二参数只是提示。对话框可嵌套，关闭后恢复原焦点。界面断开或停止会结清待决 UI、释放组件，并忽略迟到工厂与重画回调。无 UI 时，提示返回取消值，getter 返回空值或默认值，setter 不执行，custom 工厂也不执行。`notify` 只写本地界面，不请求模型、不记事件。

`ui.setWidget(key, linesOrFactory, { placement: "aboveEditor" | "belowEditor" })` 与 `setStatus(key, text)` 按扩展归属替换，`undefined` 删除。`setHeader`、`setFooter`、`setEditorComponent` 接收组件工厂；只有调用者仍持有该槽时，`undefined` 才恢复默认。工厂接收 `{ tui, theme, editorTheme, keybindings, requestRender }`，自定义编辑器实现 Clarook 的 `EditorComponent`（`render`、`handleInput`、`getText`、`setText`）。切换编辑器保留草稿、附图与宿主提交和变化回调。`setEditorText`、`getEditorText`、`pasteToEditor`、补全包装、终端输入监听、运行文字与指示器、思考折叠标签、标题和工具展开状态都使用同一活动界面。UI 状态不持久化，本批不提供动态主题装载。

`await ui.custom((view, done) => component, options)` 支持同步或异步组件工厂、嵌套行内 UI 和覆盖层（`{ overlay: true, overlayOptions, onHandle }`）。`done(result)` 完成，Esc 取消。组件实现 `render(width)`、`invalidate()`，可选 `handleInput(data)`、`dispose()`。宿主捕获工厂、呈现、失效、输入和释放异常，并恢复可用默认界面。扩展仍与宿主同进程，保有原操作系统权限。

返回 `shortcuts: [{ key: "alt+y", description, handler(ctx) }]` 注册本地动作。内置快捷键和扩展重名不可覆盖。帮助与 Ctrl+K 显示扩展快捷键；只有普通编辑器持焦点时执行，异步 handler 未结束时重复按键不重入。自定义 boolean/string CLI 参数通过模块命名导出 `export const flags = { ... }` 声明，在 default 工厂前收集，`ctx.getFlag` 读取解析后的值。配置 `extensionOptions`、`/settings extensionOptions` 与 Ctrl+K 参数项共用登记项，修改在下一会话生效。

命令可提供 `getArgumentCompletions(prefix)`，同步或异步返回 `{ value, label, description? }` 候选或 `null`。prefix 是命令首个空格之后到光标之前的完整参数；value 替换整段，保留光标后的文字。补全只改草稿，不执行命令。空结果保持为空，异常保留草稿；取消查询后立即结束本地等待，慢回调不会阻塞后续 Tab。回调没有取消信号，其底层工作可能继续。原有 `@文件` 补全优先。

直接非交互调用时，`dist/cli/extensions.js` 的 `commandContext({ cwd, log })` 提供确定的 noUI 值。`once` 不解释斜杠命令。已加载命令使用自己的会话 context，注入另一个 context 不会借到别的会话 UI。

扩展还可返回同步或 Promise 形式的 `onInput(event, { signal })`。`event` 包含 `text`、只读 `images`、`source`（`interactive`、`once` 或 `rpc`）和起始 `mode`（`idle`、`steer` 或 `followUp`）。处理器按扩展加载顺序执行。返回 `undefined` 或 `{ action: "continue" }` 保持文字；`{ action: "transform", text }` 将新文字传给下一处理器（附带 `images` 则整体替换已附图片，每张须与声明的 MIME 类型一致）；`{ action: "handled" }` 立即结束，不增加用户消息或请求模型。原工具槽仍沿用覆盖规则。

返回 `onUserShell({ command, cwd, excludeFromContext }, { signal })` 可接管用户自己的 shell 命令（终端里的 `!command`、RPC 的 `bash`）。返回 `{ action: "handled", result: { content, isError, status } }` 时记录该结果，本机不执行；返回 `undefined` 或 `{ action: "continue" }` 则放行。处理器抛错或结果不成形时，该命令记为失败，同样不在本机执行。日志会记下是哪个扩展给出的结果。 处理器不理会取消信号时，取消仍会结束等待，迟到的结果被丢弃；`onProviderRequest` 同理。

返回 `onProviderRequest({ url, headers, body }, signal)` 可在每次供应商请求发出前改写它：普通回合、摘要和原生压缩，三种协议都经过。返回要使用的 `headers` 和（或）已解析的 `body`；处理器按加载顺序执行，后一个看到前一个的结果。`authorization`、`x-api-key` 等凭据头不会交给处理器，也不能被替换；要换凭据请注册供应商。检视器与录制显示的是改写后的正文，也就是实际发出的内容。处理器抛错时请求失败，不发出也不重试。`onProviderResponse({ url, status, headers })` 在响应头到达时观察每次响应。

返回 `onStream(update)` 可观察生成过程：`attempt/start`、`attempt/end`、`text/delta`、`reasoning/delta`，以及工具参数的 `tool/start`、`tool/delta`、`tool/end`。这些与宿主收到的更新相同。已提交的结果仍经 `onEvent` 送达。要在回答结束时替换它，请在 `onEvent` 里调用 `ctx.session.editMessage`；原文仍保留在日志里。

返回 `transformMarkdown(text, { surface })` 可改变助手回答在终端里的显示，发生在 Markdown 渲染之前；`surface` 为 `"assistant"`。变换按加载顺序执行，只影响显示：日志、复制的文本和模型上下文保持原文。抛错的变换会被跳过。

返回 `onContext(messages, { events })` 可变换每次普通请求的消息，包括 system 消息。处理器按加载顺序执行，后一个收到前一个的结果；返回新数组即替换，返回 `undefined` 保持不变。变换只影响请求：日志不变，检视器仍能还原实际发出的内容。处理器必须同步，因为请求准备和压缩预算要看到同一份输入；需要异步准备的内容请放在 `agent_start` 生命周期通知里，它会在运行开始前被等待。处理器抛错时该次请求失败。 子会话运行自己的一份扩展实例，它的请求走那份实例的 `onContext`、`onProviderRequest`、`onProviderResponse` 与 `onStream`，不走根实例的。一次请求里处理器可能被调用不止一次，因为预算判断读取同一份结果。 处理器抛错会结束本轮，日志里留下一条来源为 `extensions`、类型为 `context-error` 的 `ext/event`，写明是哪个扩展。

工具的 `execute(args, ctx)` 可以用 `ctx.invokeTool(name, args, signal?)` 调用另一个工具。嵌套调用与模型发起的调用走同一套校验、审批和记录，并归属到发起它的工具调用。

```js
export default () => ({
  async onInput({ text }, { signal }) {
    if (signal.aborted) return;
    if (text === "ping") return { action: "handled" };
    return { action: "transform", text: `Review this request carefully:\n${text}` };
  },
});
```

每次只准备一条输入；第二次 Send 保留草稿，不建立第二条准备队列。Esc 取消准备并中断正在运行的工作。关闭界面会丢弃晚结果；扩展自己的工作仍可能继续，异步操作应使用 `signal`。发送 A 后改成 B 或改变图片，A 完成也保留 B，保存重开后同样保留。成功接纳或 `handled` 只清仍未改变的原稿；取消和失败不会把 A 写回并覆盖 B。

输入处理器没有命令 UI 或宿主消息注入方法。原 shell、内置和扩展命令保持原分派。模板与技能只在链继续后展开；变换结果是字面模型正文。附件只由原始 source 选择，变换新增的 `!command`、`/command` 或 `@file` 不会执行、重新分派或读取该文件。图片保持原身份。`once` 使用同一输入链，不增加 TUI shell 或斜杠命令分派。

`inputErrorPolicy` 可在 `/settings`、保存默认值或 `--input-error-policy stop|continue` 配置。默认 `stop` 使本次不提交并保留草稿；`continue` 报告失败处理器，保留前面成功变换，再执行后续处理器。每次准备固定起始策略，取消或会话失活始终停止。模型在准备期间自然完成后，有效输入可启动下一轮；原活动被取消或失败时，旧准备失效。原停止中、分支摘要或最终保存窗口的暂停规则保持，须显式继续的输入不会自动开跑。

扩展可返回 `onBeforeOperation(event, { signal })`，用于 8 类显式 TUI 动作：`new`、`resume`、`directory`、`reload`、`select`、`summarize`、`copy`、`compact`。压缩的 4 个边界共用同一有序链：手动、请求前、自然回合后、溢出恢复。`event.current` 包含 `file`、`cwd`，不可变 `target` 保留原选择；压缩还提供不可变准备快照、reason、boundary 和重试意图。返回 `undefined` 或 `{ action: "continue" }` 继续，`{ action: "veto" }` 否决。`compact` 可返回 `{ action: "replace", compaction }`；`summarize` 可返回 `{ action: "replace", summary: { text, details? } }`，直接提供结果而不请求摘要模型。候选按原快照校验，最后有效替换获胜，后续 continue 保留候选，首次 veto 停链。不能重定向目标。 对 `summarize`，处理器也可返回 `{ action: "direct", instructions?, replaceInstructions?, label? }`：摘要仍由模型生成，指令追加在固定格式之后（或整体替换），标签打在新的摘要位置上。

```js
export default () => ({
  async onBeforeOperation({ action }, { signal }) {
    if (signal.aborted) return;
    return { action: action === "compact" ? "veto" : "continue" };
  },
});
```

`lifecycleErrorPolicy` 默认 `continue`，与 pi 的前置操作错误行为一致：报告失败处理器，再执行后续处理器。可在 `/settings`、保存默认值或 `--lifecycle-error-policy stop` 改成 `stop`，使该动作失败。显式 veto、取消和会话失活始终停止检查；每次检查固定起始策略。这与 `inputErrorPolicy` 独立，输入错误默认仍是 `stop`。

输入与显式操作检查共用一个准备预约。hook 等待时草稿可编辑，第二次 Send 或互斥操作拒收，不建立第二队列。Esc 取消检查，晚结果不能作用于旧界面。**Stop and switch** 已停止工作后，否决保留原路线，不复活工作或暂停输入。自动压缩沿用当前活动的取消信号，不创建另一份 SessionWork。

返回 `onLifecycle(event, ctx)` 可观察 `session_start`、`session_shutdown`、`operation_end`、`agent_start`、`agent_end`、`compaction_start`、`compaction_end`。通知描述实际提交的动作，使用所属实例 context。监听器异常会报告，后续监听器继续，不能否决或回滚已完成动作。启动区分新建、恢复和目录替换；恢复 TUI 会先连接 UI，再发送启动通知。

`onEvent` 错误仍按致命异常处理。once 会取消正在进行的工作，共用清理入口释放已加载扩展和会话录制，再以 1 退出。普通准备失败仍走 stderr 并退出 2。任务已结束、退出时日志仍无法保存，`once --json` 会返回 `ok: false` 并以 1 退出。未来异步失败不能改写已输出的 JSON，须检查进程退出状态；清理无法强行终止不合作的扩展。

扩展读取的 `log.events` 是不可变快照。重新读取该属性可获得后续事件；排序或倒序展示前先复制数组。新增事实使用 `log.append`。

扩展可返回 `toolRenderers`，按工具名提供同步组件工厂，定制根 TUI 的工具正文。内置、扩展与 MCP 工具共用该槽；子任务和非交互输出保持默认。同名定义由后加载者覆盖。输入为 `{ phase: "call", call }` 或 `{ phase: "result", call?, finalResult, execution? }`。原执行 `details` 与最终模型结果保持独立，只按已记引用配对。

```js
export default () => ({
  toolRenderers: {
    run_tests(input, view) {
      if (input.phase === "call" || view.expanded) return;
      const passed = input.execution?.details?.passed;
      if (typeof passed !== "number") return;
      return {
        render: () => [view.style("body", `${passed} passed · execution result`)],
        invalidate() {},
      };
    },
  },
});
```

返回组件，`undefined` 使用默认正文，空组件省略正文。旧字符串数组返回合同报错回退，不保留兼容层。`view` 提供宽度、展开状态、样式、真实调用与结果共享的可变 `state`、每槽 `lastComponent` 和主动重画 `invalidate()`。这些值与组件只在内存。工具身份、状态、原行数和耗时归宿主，错误和未知结果始终保留原原因。无效组件与工厂返回后的呈现异常也会回退原记录。正文只保留 SGR 样式，其他终端控制被清理。呈现不改模型输入或事件事实。

`ctx.sendMessage({ customType, text, display, images?, details? }, options)` 接纳发往现有事件日志的自定义消息；文字和图片投影为 user 内容，显示详情不进入模型。缺省发送**不启动模型回合**，只有显式 `{ triggerTurn: true }` 才请求运行，可配 `deliverAs: "steer" | "followUp" | "nextTurn"`。`ctx.appendEntry(kind, payload)` 只记录扩展元数据，不进入模型。返回按 `customType` 索引的 `messageRenderers`、按 `kind` 索引的 `entryRenderers` 可把这些事实画成组件；消息 renderer 同样有 state、原组件与主动重画。恢复后未知自定义消息仍显示默认正文，`display: false` 只隐藏界面行。纯 UI setter 不增加消息事实。 工作运行中，消息只在完整工具交换的安全边界写成事实。待投递扩展消息不属于用户草稿，重启不会补投。`nextTurn` 即使带 `triggerTurn: true` 也等待下一次明确输入。停止、限制、导航和来源实例释放会取消其未投递消息。

想在一轮结束前让它继续，可在 `onEvent` 里等最终回答（不带工具调用的 `assistant/message`），然后调用 `ctx.sendMessage(message, { deliverAs: "followUp", triggerTurn: true })`。这一轮会在回合边界交付它并继续运行。请用自己的标记控制续跑次数。 会话正在停止或已关闭时 `sendMessage` 会抛错，而 `onEvent` 里抛出的错误会结束宿主，所以要用 `try`/`catch` 包住这次调用。

`ctx.session` 读取并控制当前会话。`isIdle()`、`hasPendingMessages()`、`signal()`、`getModel()`、`getThinkingLevel()`、`getSessionName()`、`getActiveTools()`、`getAllTools()`、`getCommands()`、`getSystemPrompt()`、`getContextUsage()`、`getSettings()`（会话准备时生效的设置）读取已有状态。`waitForIdle()` 在工作结束时完成，`abort()` 中断当前工作，`compact(instructions?)` 在空闲时执行一次手动压缩。`setModel(provider, id)`（仅根会话，且需空闲）、`setThinkingLevel(level)`、`setSessionName(name)`、`setLabel(position, label)` 留下与终端界面相同的日志记录，可用 `onEvent` 观察。`setActiveTools(names)`（仅根会话）通过宿主自己的工具开关只保留这些工具，`shutdown()` 请求宿主正常退出。`editMessage(position, text)` 按终端里上下文编辑的方式改写一条消息：原文留在日志，下一次请求使用新文本。在 `onEvent` 里对 `assistant/message` 调用它，就能在回答结束时替换它。`sendUserMessage(text, { deliverAs? })` 代用户发言：运行中进入队列，必须给出 `deliverAs: "steer"` 或 `"followUp"`；空闲时按 `triggerTurn` 的同一规则开始一轮。日志会记下是哪个扩展发送的。文本按字面发送，不展开模板或技能。扩展所属会话结束后这些调用会抛错。 `sendUserMessage(text, { deliverAs?, images? })` 可带图片，图片的 MIME 必须与文件头一致，否则整条拒绝。`getSystemPromptOptions()` 返回冻结的 `cwd` 与各段（`id`、`name`、`text`、`enabled`、`source?`），含之后的上下文编辑。命令上下文里的 `navigateTree(position, { summarize?, instructions?, replaceInstructions?, label? })` 可带摘要指令与标签，只在 `summarize: true` 时有效，并被 `onBeforeOperation` 的 `direct` 结果逐项覆盖。替换会话的命令入口可带回调。`ctx.newSession({ setup, withSession })`：操作被接受后、当前会话拆除前调用一次 `setup(seed)`；`seed.appendMessage`、`seed.appendEntry`、`seed.setSessionName` 的写入落在新会话的初始事实之后、任何请求之前。`setup` 抛错时保留当前会话，不留新文件。`withSession(ctx)`（`ctx.switchSession(file, { withSession })` 与 `ctx.fork(position, { withSession })` 同样支持）在替换完成后运行，拿到新会话里同一扩展的命令上下文，旧上下文此时已失效。`withSession` 里抛出的错误交给调用方，不撤销切换。终端与 RPC 两个宿主行为一致。工具执行期间可以通过 `ctx.onUpdate({ content })` 交出部分结果；扩展在 `onStream` 里以 `tool/progress` 收到（`callId`、`name`、`content`，由其他工具发起的调用另带 `parentCallId`），RPC 客户端在现有 `stream` 事件里收到。部分结果只是临时显示数据：不写入会话、不发给模型、不改变最终结果；工具返回或被打断之后的更新被丢弃，子 agent 的更新只到它自己的扩展实例。SDK 宿主装载扩展时不提供会话动作，`ctx.session`、`registerTool`、`sendMessage` 在那里抛 `Extension session is inactive`。

`ctx.registerTool(tool)` 在会话准备完成后新增或更新该扩展自己的工具，`ctx.unregisterTool(name)` 将其撤回；模型在下一次请求看到变化。与内置工具或其他来源同名的登记会被拒绝，扩展释放时它登记的工具自动撤回。启动时就有的工具仍从工厂返回。`ctx.events.emit(channel, data)` 与 `ctx.events.on(channel, handler)`（返回取消订阅函数）在同一会话的扩展之间传递进程内信号。这些信号不写日志；出错的订阅者会被记录，不影响其他订阅者。

命令处理器拿到的是该扩展自己的 context，另加会话控制：`newSession()`、`switchSession(file)`、`fork(position)`（取用户消息的位置，新会话包含它之前的路线）、`navigateTree(position, { summarize? })` 和 `reload()`。除 `reload()` 外都以 `{ cancelled }` 完成。它们走宿主自己的切换入口，扩展否决与忙闲检查照常生效。`reload()` 仅终端界面可用。切换成功后旧会话的扩展实例已释放，不要再使用旧 context。

中断先设置本轮取消信号，再通知待发送输入或事件的观察者。对同一停止中任务重入中断会直接返回，取消期间加入的输入保持暂停。

上下文管理提供两条文字摘要流程。**Structured summary**（`summary`，内置默认）移植 pi `7d073328` 的摘要核心：按合法消息边界保留近期内容，区分首次与更新提示；长任务中途切分时最多请求两次，首次用户消息也可被摘要。默认保留约 20,000 个近期 token、预留 16,384 个上下文 token，并沿用供应商输出上限。**Model summary**（`llm`）继续可选，使用一次请求并保留首次用户消息。在 `/settings` 选择 **Structured summary** 组合，可一起应用全部设置。显式参数、已保存设置和恢复会话的选择仍优先于内置默认。内置协议使用 `checkpoint` 模板，旧 `pi` 模板标识直接报错；自定义 `.md` 模板会替换历史与任务前半段的摘要指令。

普通摘要将可覆盖的旧工具正文交给模型，不额外限制头部长度。结构化摘要每条旧工具结果只发送前 2,000 个字符，后面的规则或诊断细节可能在模型看到前就丢失；近期保留的完整交换不受这道裁剪影响。清除旧输出时，详细正文可以移除，执行结果未知及可能已产生副作用的警告仍会保留。原事件继续可查。

组合详情展示实际提示词、固定来源及未移植行为。Codex、ZCode 与 OpenCode 文字组合仍是通用流程中的改编，不是完整运行时。原事件保留用于 debug 和恢复。这些策略不特殊保留已加载技能正文，摘要可能丢失其中的细节。缓存路由与超限恢复仍使用 Clarook 自身流程。

在 `/settings compaction` 选择 `native`，或使用 `--compaction native`，可调用供应商独立的 `/responses/compact`。供应商须提供该能力，失败不自动改跑文字摘要。完整返回窗口、覆盖位置和精确来源绑定保存到原事件日志。压缩后总占用暂时未知，先携带窗口继续请求；普通响应提供可用 usage 后再恢复阈值判断，不估算密文、不立即重复压缩。仍只允许现有一次溢出恢复。当前 system 独立保留，完整窗口可在上下文和请求检视器查看。文字摘要模板、保留预算和生成 effort 不控制原生接口。已覆盖历史继续只读；切供应商、模型或改回文字摘要不会静默重建。内置默认仍为结构化文字摘要；原生压缩需显式选择。

压缩策略等待期间，若原有上下文发生变化，Clarook 会丢弃过时的候选，保留当前修订。新追加的消息保持在候选覆盖范围之外；请求和录制元数据不会使候选失效。

自动检查采用实际组装后的消息和当前工具声明。额外正文可以触发一次压缩尝试；自定义输入更短时，不会只因隐藏的原历史很大而误压。真正等待压缩策略后会重新准备，即使候选未应用，也会读取新消息和工具变更。临时组装正文不会被写进摘要或原生窗口。

内置摘要继承当前会话的推理强度。未选择时使用供应商配置，不自动切到 low 或 off。显式的单次 effort 优先于冲突的透传设置。

自动压缩默认在请求前和自然完成回合后检查阈值。可在 `/settings` 将 `compactionTiming` 设为 `before-request`，或使用 `--compaction-timing before-request`，改为仅请求前检查。Manual 和 Remind 模式不增加自动调用。收尾整理失败会保留已完成回答并报告原因，不重跑任务或工具；整理期间收到的新输入仍按原插话规则投递。

内建适配器的摘要用途会固定所选模型和输入，去掉工具及远端上下文入口，取消主动缓存写入配置。这不等于关闭供应商管理的自动缓存。官方明确必须搜索的 Chat 专用模型无法提供无工具摘要，会在该用途下报错。

摘要请求使用相同的独立返回记录，即使候选后来被拒绝、中断或新修订取代。操作合计单独标注，不重复计费。缺失用量仍是未知；界面区分完整费用估算与已知、已定价部分的小计。

比例压缩可在 `/settings compactionRatio` 调整：`0` 关闭，开启建议从 `0.8` 开始。上下文长度会影响信息利用，提早摘要可能改善关注度，也可能丢失细节并增加请求。现有预留量可能更早触发。仍可用 `/compact` 手动控制。

扩展可在 `session_start` 后异步返回资源路径：

```js
export default () => ({
  async onResourcesDiscover(event, ctx) {
    return {
      skillPaths: [new URL("./skills", import.meta.url).href],
      promptPaths: [".clarook/prompts/release.md"],
    };
  },
});
```

每代根会话在启动通知后发现一次；`event.reason` 为 `startup` 或 `reload`，`event.signal` 提供取消信号。相对路径按会话目录解析，扩展自带文件可用绝对路径或 file URL。明确注册的技能目录遵循 `.gitignore`、`.ignore`、`.fdignore`，跳过隐藏目录和 `node_modules`，遇到 `SKILL.md` 停止下探；登记的技能目录下，散放的 Markdown 文件要在文件头声明非空的 `name` 或 `description` 才会作为技能载入。扩展也可直接指定一份普通 Markdown 文件用作技能。模板目录只加载直接包含的 Markdown 文件。原默认发现位置不变。

原资源保持现有优先级，扩展按加载顺序只补缺，`/resources` 显示注册来源和冲突双方。回调或文件报错会报告并继续其他项。准备目录不等于把技能正文放入模型。启动等待时草稿仍可编辑，Send 保留草稿直到准备结束；Esc 可取消本地等待。迟到结果丢弃，不回滚已激活会话，也不撤销可信扩展已经产生的外部副作用。

新会话仅在首次准备、system 尚未修改时补全 Skills 段，沿用普通上下文编辑记录，不重读其他指令。首个模型请求使用补全后的正文。手改 system、恢复与 `/reload` 保留保存指令，新资源仍可从斜杠命令和检视页使用。工具加载模式会刷新实际 skill 工具，并保留当前工具描述编辑。子任务沿用派发时的目录和原权限，不另运行资源发现回调。

### 用 OAuth 登录 MCP 服务器

使用 OAuth 的远端 MCP 服务器不需要在配置里写凭据，只声明地址即可，例如 `"mcp": { "servers": { "docs": { "url": "https://mcp.example.com/mcp" } } }`。这类服务器拒绝请求时，报错里会给出要执行的命令：TUI 里的 `/mcp login docs`，或 shell 里的 `clarook mcp login docs`。Clarook 会显示授权页地址并尝试打开，然后在 `http://127.0.0.1:<端口>/callback` 等待批准。浏览器在另一台机器上时，把跳转后的地址交回来：用 `clarook mcp login` 时粘贴回终端，在 TUI 里执行 `/mcp login docs 地址`。`/mcp logout docs` 或 `clarook mcp logout docs` 删除已保存的凭据。 `/mcp login` 登录成功后，会直接重开此前因缺少凭据而连接失败的那一台服务器，它的工具无需 `/reload` 即可使用，其他服务器与扩展不受影响。运行进行中时不动连接。已连接的服务器保留原连接，下一次请求起使用新凭据。 等待登录的服务器，在别处完成 `clarook mcp login NAME` 后，下一次运行开始时也会自动重连。

Clarook 通过 MCP 服务器的受保护资源元数据找到授权服务器；授权服务器允许注册时，把自己注册为公开客户端；使用带 PKCE 的授权码流程。访问令牌在快到期时刷新，被服务器拒绝时也刷新一次；刷新不了，或服务器要求额外权限时，工具会提示需要登录。令牌保存在 `~/.clarook/mcp-auth.json`，只有你本人可读，按服务器名和地址归属，不写入会话日志。配置里为服务器写了 `Authorization` 头时不使用 OAuth。

服务器条目上可选的 `oauth` 字段：`clientId` 与 `clientSecret` 用于你自己登记的客户端（`clientSecret` 可以写 `${环境变量}`），`clientName` 用另一个名字注册（默认 `clarook`），`callbackPort` 固定回调端口，`scope` 用于服务器没有公布范围的情况，`authServerMetadataUrl` 在发现到错误的授权服务器时直接指定元数据文档。授权与令牌端点必须使用 HTTPS，本机地址除外。

### Responses 走 WebSocket 连接

`"protocol": "openai-responses"` 的供应商默认每次请求新建一条 HTTP 连接。在供应商上设置 `transport` 可以改为保持一条 WebSocket 连接：

- `websocket`：复用连接，每次仍发送完整历史。
- `websocket-cached`：另外在这条连接上接着上一次响应继续，请求里只带新增的输入项。只有当历史恰好是"上次请求加上次回答"时才这样做；你编辑、排除或压缩过上下文后，会重新发送完整历史。服务端已经没有上一次响应时，用完整历史重发一次。
- `auto`：行为同 `websocket-cached`；连接打不开，或在第一个事件之前失败时，本次会话余下的请求改走 HTTP 流式。

连接用满 55 分钟会更换，空闲 5 分钟会关闭。`websocketConnectTimeoutMs`（默认 15000）限制握手时间。流式输出、用量、扩展对请求的改写和线路记录在两种传输上相同。连接地址是供应商 `baseUrl` 换成 `ws` 协议再加 `/responses`；这一点只对本机测试服务端验证过，所以默认仍是 `sse`。

### 提示缓存保活

供应商的提示缓存几分钟就过期。一次工具调用跑得比这更久，或者你停下来看了一会儿，下一次请求就要重新按全价付输入费。打开 `cacheWarming` 后，Clarook 会在缓存条目过期前按原样重发上一次请求，输出上限 1 token，让条目继续有效。

每次刷新都是一次付费请求，所以默认关闭，并且有界：

- 把 `cacheWarming` 设为 `streaming` 只在运行中刷新，设为 `idle` 则在你两条消息之间也刷新。`/settings cacheWarming` 对当前会话立即生效。
- 只有在配置里用 `promptCache` 为模型声明了当前保留档位的存活秒数才有资格，例如 `{ "name": "claude-sonnet-5", "promptCache": { "short": 300, "long": 3600 } }`。公布的是范围时取保守的一端。`cacheRetention` 选择档位：`short`（缺省）用供应商的默认存活期；`long` 请求长保留，Anthropic 的缓存断点带 `ttl: "1h"`，OpenAI Responses 与 Chat Completions 请求带 `prompt_cache_retention: "24h"`。Anthropic 对一小时档的缓存写入按输入单价的两倍计费，会话费用按这个价格累计。`cacheTtlSeconds` 已由 `promptCache` 取代，启动时遇到旧名会报错。`cacheRetention` 下次启动生效。
- 每次刷新前，Clarook 用模型价格和上一次的提示大小估算能省多少，预期节省不到 0.05 美元就不发。运行中下一次请求必然到来；空闲时按 15% 的概率估计你会及时继续。
- 运行中自真实请求起最多保 1 小时，空闲时最多 30 分钟；定时器来得太晚、已不可能命中缓存时放弃；你编辑或压缩上下文、切换路线或换模型后立即停止。新的请求会重新开始计时。
- 由虚拟模型路由出去的请求、使用供应商侧上下文窗口的请求，以及 Anthropic 预算式思考的请求不刷新，因为重发它们命中不了同一个缓存条目。

刷新成功后正文里会多一行 `cache warmed` 和它的费用，用量计入会话总账，但不会进入模型上下文。`/context` 显示下一次决定，没有安排时说明原因。扩展可以用 `onCacheWarmingDecision({ warmCost, missCost, continuationProbability, action })` 改写每次决定，返回 `{ action: "warm" }` 或 `{ action: "stop" }`；`stop` 一直停到下一次真实请求。

### 选择主题

在 `/settings` 或配置里设置 `theme`。内置两套：`eagle`（金雕，默认），羽金配天青的提示色；`raven`（渡鸦），深羽紫配钢蓝的提示色。Clarook 工作时，印章和状态行的扫光会依次经过羽毛在光下转动时泛出的颜色：渡鸦是靛、钢蓝、孔雀青、梅红，金雕是琥珀与麦秆黄。两套结构相同，只有这两个色相不同；报错是红、成功是绿，两套一致。每套主题各有一组给暗色终端、一组给浅色终端。启动时 Clarook 向终端询问底色，选对应的一组，并把在这个底色上太淡的颜色调到够清楚，只改明度不改色相。终端 100 毫秒内没有回答时看 `COLORFGBG`，它也没有时按暗色处理。改动在下次启动时生效；用 `/reload` 可以立即生效，它会用新颜色重画整段对话。 运行中终端报告深浅切换时（DEC 2031；不支持的终端保持启动时的那组）也会换到另一组，屏幕上已有的文字原地换色。第三个内置主题 `system` 用终端自己的 16 色：强调色品红、报错红、提示黄、成功绿，次要文字变淡，正文用终端缺省前景色；不核对对比度，记号不在两色之间渐变。`clarook themes` 列出每个主题的来源（built-in、user、project、package）并标出被同名主题挡住的条目。内置名字优先于文件；文件之间按用户目录、已受信项目、包的顺序。`system` 的 HTML 导出使用固定的替身色表。

想用自己的配色，把文件存为 `~/.clarook/themes/名称.json`，再把 `theme` 设为该名称。以一个内置色板为底，用六位十六进制值覆盖想改的角色：

```json
{ "base": "raven", "colors": { "accent": "#8fb4ff", "brand": "#8fb4ff" } }
```

角色按用途命名：`text`、`muted`、`subtle` 三档文字；`accent` 用于界面自己的标记（印章、调用与输入记号、光标），`accentDim` 是印章呼吸到最暗时的颜色；`brand` 用于产品名；`danger` 用于报错和需要你处理的事；`notice` 用于提示与变更；`success` 用于增行。所有角色都是前景色：Clarook 不铺任何底色，界面直接落在你终端的底上。内置主题的正文也用终端自己的前景色；自定义主题写了 `text` 才给正文上色。`base` 取 `eagle` 或 `raven`；没写的角色取它在你终端深浅下的那一组。未知角色、格式不对的颜色或未知主题名会在启动时报错。

`clarook themes` 列出主题。`clarook themes show [NAME]` 在终端里打印一屏样张，列出每个角色和用途；`clarook themes --html FILE` 把样张写成网页，调配色板时用它看效果最快。

### 选择动效的多少

Clarook 工作时，头部的印章会呼吸，状态行的文字上有一道光扫过：等模型时慢，收正文时快，跑工具时带副色。状态换字时只显现变了的部分；流式回复最新的几个字较淡，半秒内变干；工作结束时印章回到最亮。`animation` 设置决定保留多少：`smooth`（默认）每秒重画印章和状态行约十五次，`steady` 每秒两拍且没有其余效果，`off` 全部静止，用时仍然更新。连接较慢或觉得动效分散注意力时选 `steady` 或 `off`。设置在下次启动生效。

### 选择屏幕的重画方式

Clarook 只把两帧之间变了的字符格写给终端。一行里若有各终端宽度看法不一的字（例如带肤色的表情），这一行整行重写。如果仍然看到文字错位或残留字符，把 `redraw` 设为 `rows`：变了的行全部整行重写，输出量会大一些。

### 绘制 Mermaid 图

回复里的 Mermaid 代码块会画成由制表符号组成的图。`mermaid` 设置决定时机：`streaming`（默认）边收边画，`final` 在回复结束后画，`off` 保留原代码块。比正文栏更宽的图、渲染器排不出来的图保留为代码块。设置在下次启动生效。

### 在终端里显示图片

终端支持 Kitty 图形协议或 iTerm2 内嵌图片协议时，工具结果和你自己消息里的图片会画在正文里，位于文字摘要下方。`inlineImages` 选择协议：`auto`（默认）按终端报告的能力来，`kitty` 或 `iterm2` 用于复用器遮住协议时强制指定，`off` 只留文字摘要。`imageWidthCells`（默认 60）限制图片宽度，单位是终端列。两项都在下次启动时生效。不支持这两种协议的终端显示与以前相同。子会话视图和检视器里的图片仍是文字。 支持 Kitty 图片协议的终端里，请求检视器（事件、消息、结果视图）和 `/tasks` 的日志视图也会在文字说明下面显示图片；滚动时裁剪，关闭查看器时撤掉。iTerm2 在这两个查看器里保持文字说明。 子 agent 里产生的图片会画进展开后的子会话块；折起与尾窗仍只显示一行说明。

### 改绑按键

应用按键是具名动作。`/help keys` 列出每个动作和它当前的键。要改某一个，在配置里加 `keybindings`： 检视器、上下文工作台、任务面板、会话选择器、设置和其他对话框内部的按键也是具名动作（`app.inspector.*`、`app.tasks.*`、`app.session.*`、`app.settings.search`、`app.list.*`、`app.view.*`），列表移动跟随 `tui.select.*`。只在某个界面内生效的动作可以和主屏动作共用一个键，但不能占用退出、保存、面板、检视器、上下文这五个键。`/help keys` 列出每个动作当前的键。

```json
{ "keybindings": { "app.inspector": "ctrl+y", "app.clipboard.pasteImage": ["alt+v"], "app.images": [] } }
```

写了的值整体替换该动作的默认键。列表可以绑多个键，空列表停用这个动作。键写成 `修饰键+键`，修饰键有 `ctrl`、`shift`、`alt`、`super`，例如 `ctrl+shift+x`、`alt+enter`、`shift+pageUp`、`f5`。编辑器自己的 `tui.*` 动作（如 `tui.editor.undo`、`tui.input.newLine`）用同一张表。界面上的按键提示跟随你的绑定；设置项说明和 `--help` 文字写的是默认键。

Clarook 在启动时检查这张表，遇到未知动作、写法不对的键、两个应用动作共用一个键，或 `app.quit`、`app.interrupt` 没有键，会给出说明并退出。改动在下次启动时生效，也可以用 `/reload` 立即生效；重载时如果这张表有错，保留当前按键并给出原因。菜单、检视器和上下文工作台内部的按键是固定的。

### 用 llama.cpp 路由器运行本地模型

Clarook 可以管理以路由器模式运行的 [llama.cpp](https://github.com/ggml-org/llama.cpp) 服务，也就是启动时不指定模型、按需加载和卸载 GGUF 模型的服务。

```bash
clarook llama connect                 # 默认 http://127.0.0.1:8080；也可以给出地址
clarook llama list
clarook llama load MODEL              # 加 --unload-others 先腾出内存
clarook llama unload MODEL
clarook llama search qwen             # Hugging Face 上的 GGUF 仓库
clarook llama quants OWNER/REPO
clarook llama download OWNER/REPO:Q4_K_M
```

`connect` 在配置里加一个名为 `llama.cpp`、带 `"router": "llama.cpp"` 的供应商。在 TUI 里，`/llama` 显示路由器当前的模型：选未加载的模型就加载，选已加载的就卸载，选 **Download model…** 搜索 Hugging Face。加载或下载进行中按 Enter 或 Esc 会询问是否停止。已有其他模型加载着时，Clarook 会问是否先卸载它们；它不会悄悄卸载，也从不删除模型文件。

已加载和休眠的模型以 `llama.cpp/名称` 出现在 `/model` 里。路由器开着自动加载时，未加载的模型也会出现，首次使用时加载。这份列表在会话启动、`/reload` 和每次 `/llama` 操作之后按路由器的状态重建。每个聊天模型同时作为分类器提供给脚本；路由器标明输出为 `decisions` 的决策模型只作为分类器，经 `/v1/systemone` 作答。想在别的服务上使用这个端点，把模型名列在供应商的 `decisionModels` 下。

下载由服务端自己执行，所以受限仓库需要服务端进程的环境里有 `HF_TOKEN`。搜索会使用 `HF_TOKEN` 或 Hugging Face 的令牌文件（如果有）。服务端以 `--api-key` 启动时，设置 `LLAMA_API_KEY`。

### 在 Windows 上使用 PowerShell

原生 Windows 上，内置的 `bash` 工具运行 Git Bash。在 `defaults` 里设 `"powershell": true`，模型会另外得到一个 `powershell` 工具，用于依赖 PowerShell 模块或 Windows 原生命令的任务。再加 `"tools": { "disable": ["bash"] }`，模型就只有 PowerShell。你自己输入的 `!command` 仍然用 Bash。

Clarook 依次查找 `PATH` 上的 `pwsh.exe`、`%ProgramFiles%\PowerShell\7\pwsh.exe`、`PATH` 上的 `powershell.exe`、`%SystemRoot%` 下的 Windows PowerShell。设置 `CLAROOK_POWERSHELL` 可指定其他可执行文件。每次调用启动一个新进程，带 `-NoProfile -NonInteractive -ExecutionPolicy Bypass`，输出为 UTF-8；管理员强制的执行策略仍然有效。这项设置在其他系统上被忽略，下次启动生效。

### 用文件替换或追加系统提示词

把内容存为 `~/.clarook/SYSTEM.md` 可以替换内置的系统提示词，存为 `~/.clarook/APPEND_SYSTEM.md` 则追加在后面。项目可以带自己的 `.clarook/SYSTEM.md` 和 `.clarook/APPEND_SYSTEM.md`。项目里的文件只在你于 TUI 里信任这个项目目录之后使用，和项目扩展、项目包是同一次审核。受信项目的文件取代你的同名文件，两者不合并。`--system-prompt` 和 `--append-system-prompt`，或配置里对应的默认值，优先于这两处。使用 `--extension-discovery user` 或 `off` 时，未受信项目的文件直接跳过，不询问。 受信项目的文件盖过 `~/.clarook` 下的同名文件时，`/resources` 会列出生效的和被跳过的文件。

项目还可以带 `.clarook/settings.json`（一个和配置里 `defaults` 同形的对象）和 `.clarook/themes/` 目录，两者同属这一次目录审核。目录受信后，项目的设置盖过你的 `defaults`；预设和命令行参数仍然优先。项目主题可以按名字选用，同名时你自己的主题优先。值来自这个文件时，`/settings` 屏把来源写成 `project settings`。项目层只对启动 Clarook 时所在的目录生效。

### 安装包

包把扩展、技能和提示词模板打成一个单元，可以整体安装、更新和移除。

```bash
clarook packages install npm:@example/tools@1.0.0
clarook packages install git:github.com/example/tools@v1
clarook packages install ./local-package
clarook packages list
clarook packages update
clarook packages remove npm:@example/tools
```

已安装的包记在配置的 `packages` 里，下次会话启动时加载。包就是普通目录或 npm 包。没有清单时，Clarook 加载 `extensions/`（代码文件与 `名称/index.*`）、`skills/` 和 `prompts/`。要指定别的路径，在 `package.json` 里加 `clarook` 键；条目相对包根，支持 `*`、`**`、`?` 和 `!排除`：

```json
{ "name": "my-tools", "clarook": { "extensions": ["./src/extension.mjs"], "prompts": ["./docs/prompts/*.md"] } }
```

只想加载包的一部分时，在配置里用对象形式。省略某类表示全部加载，`[]` 表示不加载，模式表示只保留匹配项，`!模式` 排除，`+路径` 与 `-路径` 精确增减。筛选只能收窄包自己声明的内容。

```json
{ "packages": [{ "source": "npm:@example/tools", "skills": [], "prompts": ["prompts/review.md"] }] }
```

包的身份取 npm 包名、去掉 ref 的 git 地址或本地绝对路径，同一个包不会加载两次。精确的 npm 版本以及 git 标签或提交是固定的：`update` 不动它们，只推进分支和版本范围。本地包原地使用，不复制。

包可以运行扩展代码，安装前请先审阅。npm 安装带 `--ignore-scripts`，包里的代码只在作为扩展被加载时运行。Clarook 启动时从不下载：已声明但未安装的包会被跳过，并给出安装命令。

想让同一个项目里的人共用一组包，加 `--local`（`-l`）：`clarook packages install --local SOURCE` 把声明写进 `./.clarook/packages.json`，本地路径存成相对项目的写法。项目包只在你于 TUI 里信任这个项目目录之后加载，和 `.clarook/extensions` 是同一次审核；无界面运行遇到未受信的项目会拒绝。你的配置和项目声明了同一个包时，用项目那条。目录受信之前，`clarook packages update` 不处理项目包。移除一处声明时，只要另一处还声明着，已安装的文件就保留。包也可以带主题：放在包的 `themes/` 目录里、或在 `package.json` 的 `clarook.themes` 下列出的 JSON 色板，可以像你自己的主题一样按名字选用。`~/.clarook/themes` 里同名的主题优先。项目声明的包带来的主题不提供，因为选主题发生在项目审核之前。

想先试用一个包而不声明它，把来源交给 `--extension`：`clarook --extension npm:NAME` 或 `clarook --extension git:HOST/OWNER/REPO@REF`。包放在 `~/.clarook/tmp` 下，不写进你的配置。每次启动和 `/reload` 都会对照来源；写了确切版本的 npm 包、已经停在所写提交上的 git 包不再检查。加了 `--offline` 或检查失败时，使用缓存的那份。这样试用的包优先于同一身份的已声明包。

`clarook packages update` 把一个包升到更高的 `version` 之后，会打印它 `CHANGELOG.md` 里新旧版本之间的各节。标题写成 `## [1.2.0]` 或 `## 1.2.0 - 2026-01-01`。在包的 `package.json` 里设 `clarook.changelogPath` 可以改读别的文件，设为 `""` 则不打印。

### 执行任务与恢复会话

内置五个工具：`read`、`write`、`edit`、`bash`、`fetch`，分别读、写、改文件，执行命令，读取网页。模型用 `bash` 搜索。另有三个工具缺省关闭，在 `/settings` 里打开：`searchTools` 加上 `grep` 与 `glob`（自带 ripgrep，适合没装 `rg` 或关掉了 `bash` 的环境），`plan` 加上一份可见的清单。Agent 持续调用工具，直到模型结束回复。全屏模式中，PgUp/PgDn 翻阅正文；Shift+PgUp/PgDn 选择请求，输入为空时按 Enter 折叠或展开。Esc 先关闭视图或返回实时位置，再中断正在运行的当前轮。`/session` 新建、恢复、浏览路线和复制会话。在恢复列表输入文字，按原始用户及助手正文、名称、模型、目录或路径搜索全部已保存会话。历史、API 正文及原始工具输出保存在本地。

斜杠补全、`/help` 和 Ctrl+K 显示同一组可调用名称。同名时内置命令优先于模板，模板优先于技能；被遮盖的技能仍可查看并按路径加载。

用 `/resources` 检查当前准备好的技能、模板、扩展、MCP 服务器来源、斜杠命令的采用项和已有发现诊断。保存的系统指令来源单独列出，遵循当前路线与上下文编辑；来源标签不证明文件当前内容。缺少来源证据时明确显示未知。页面可滚动，只使用已有准备结果，不扫描文件、加载模块、连接服务器或调用模型，草稿和会话历史保持不变。只读历史仍能查看保存指令，并标明运行资源尚未准备。

发现诊断保留各自来源路径；技能或模板重名时直接显示选中与跳过的文件。项目模板仍优先于个人模板；项目模板无效时，正常个人模板仍可使用。诊断与可用技能、模板来自同一次准备结果。

提示词模板的描述使用 YAML 文件头，支持引号、多行文字和 UTF-8 BOM。文件头不进入展开消息，正文换行与参数替换保持原样。YAML 错误或文件头未闭合会提示并跳过该模板，其他模板仍可使用。

使用 `/session name` 编辑显示名，也可用 `/session name 登录重构` 直接设置。在编辑器中清空名称并应用即可移除。名称显示在标题、会话列表和恢复搜索中，全树共享，重启保留，不进入模型输入。改名保持文件路径不变。副本继承当前名称，包括从旧位置提取的路线；之后可以独立改名。文本编辑器在空闲时应用，内联命令可在运行中改名。

脚本使用 `clarook sessions name FILE` 查看，`clarook sessions name FILE "登录重构"` 设置，`clarook sessions name FILE ""` 清除。

恢复搜索覆盖每个会话全部原始用户及助手正文，包括旧路线，以及后来被编辑、排除或压缩的原文。它搜索保存的历史，不是当前有效上下文；替换文字、思考、工具、本机命令输出、图片和摘要不在此范围内。多个词必须全部命中，可分别出现在不同字段；`"cache TTL"` 要求连续短语，忽略大小写及空白差异。未闭合的引号按字面搜索。Relevance 对每个词依次按名称连续、其他字段连续、名称或目录模糊匹配计分；Recent 和 Created 保持时间顺序。输入 `re:build.*failed` 可运行忽略大小写的 JavaScript 正则。它可匹配名称、文件、模型、会话 ID、目录及单条原始消息，正文保留换行和空白。表达式无效时可在列表里查看原因并继续修改。匹配同步执行，耗时表达式会延迟按键响应。

恢复列表默认按最近对话活动排序。Ctrl+W 切换全部目录和当前会话目录，Ctrl+N 只看已命名会话，Ctrl+O 依次切换 Recent、Created、Relevance 和 Threaded。Threaded 按记录的父文件路径将副本归在来源之下，各分支按最近活动排序。输入查询后平铺显示匹配项。切换时保留搜索文字，只影响当前打开的列表。目录未知的旧会话仍可在 All folders 中找到。全部目录指已配置的会话存储目录，不扫描其他项目。`--resume` 和 `/session resume` 接受明确路径、完整文件名或唯一文件名前缀。前缀有歧义时列出候选，不打开文件。新会话、路线副本和整树副本各有自己的 UUID。副本记录直接来源文件的绝对路径。修改显示名后关系照常显示。移动或删除父文件后，副本保留原路径，仍可独立选择。旧日志可以浏览、续聊或复制。

在恢复列表按 Ctrl+D 打开永久删除确认，默认选中 Keep session。只删除所选日志及 trace、MCP、录制与输入旁车，独立子任务和项目文件保留。当前程序或其他写入者持有的会话禁止删除。取消保留搜索和草稿，删除后继续留在列表，不切换会话。没有回收站或撤销。

在 `/session tree` 选择历史节点，再选 **Edit label** 编辑标签，清空并应用即可移除。标签全树共享，可在树中搜索，不进入模型，也不会让未闭合的工具交换变得可以续聊。路线副本只继承保留节点的当前标签，并映射到副本中的节点位置；整树副本保留全部标签事实。之后各副本可独立修改标签。

`/session extract` 将当前路线保存为独立文件；`/session duplicate` 复制整棵树，包含其他路线和已保存的选择。两项操作都不切换当前会话、不发送请求。Ctrl+E 和树的位置菜单也提供 **Extract route here**。副本保留引用的录制正文及已知请求用量，不复制工作区或子任务文件。某条路线的自定义请求缺少足够输入来源证据时，可能拒绝提取；可用整树复制完整保存。

脚本使用 `clarook sessions extract FILE [POSITION] [--dir D]` 或 `clarook sessions duplicate FILE [--dir D]`。POSITION 是详情中从零起的原事件号，表示该事件之后；省略时提取完整当前路线，包含晚到的用量和录制事实。默认输出到源文件所在目录。源文件保持不变，按输出路径明确恢复新文件。`/session select POSITION` 和 `/session stop-and-switch POSITION` 提供对应导航动作。旧 fork 命令已移除。

使用 `/session export [FILE.html]` 或 `clarook sessions export FILE [OUTPUT.html]`，把整棵已记录会话树导出为本地独立 HTML 查看器。TUI 未指定目标时先显示路径输入；CLI 默认在源文件旁生成 `.html`。内存会话也能导出。已有文件不会被覆盖，父目录须存在。无需供应商 key，可在工作运行时截取一个已提交前缀，不停止当前任务。页面默认打开已选路线，可浏览其他分支、标签、原始消息、上下文修订与顺序图文；原执行详情和最终模型结果分开，错误及未知状态保持可见。其他元数据和原事件按需展开。用户、助手消息和摘要按 Markdown 显示列表、表格和代码块；标明了 highlight.js 认识的语言的代码块，由随页面内嵌的 highlight.js 着色。工具输出、内嵌 HTML 及外部图片引用保留字面内容。页面不请求外部资源，不上传内容。产物可能包含已保存指令、文件正文和命令输出；它是查看副本，不是可恢复备份或供应商请求重建。不会读取录制正文旁车。从 TUI 导出时，带扩展 renderer 的工具会在已记录内容下显示 renderer 对调用和结果的输出：按 100 列渲染出的终端行，保留颜色，作为文字写入。CLI 与 RPC 导出不运行 renderer。要保留可恢复 JSONL 及其录制正文，使用 `duplicate`。 三种方式（含 RPC 的 `export_html`）都带上扩展的工具显示（调用与结果）。命令行导出按会话目录装载用户级、配置点名和包里的扩展；项目扩展只在项目已受信时装载，否则照常导出并在 stderr 提示一行。导出页的配色取自主题：界面导出用屏幕上正在用的色板，命令行与 RPC 用配置主题的深色组。

`/session share` 经你已登录的 `gh` 命令把同一份查看器上传成不公开列出的 GitHub gist，并打印 gist 地址。每次上传前都会询问，因为文件里有提示词、回复、工具参数、命令输出和文件内容，拿到链接的人都能读。从 gist 下载 HTML 文件即可查看。Clarook 没有托管的查看器。 上传前先展示将要发出的内容：去向与可见范围、生成的文件及其大小、消息、工具结果、图片和分支的数量，以及页面的路径，可以先打开查看。拒绝则不上传任何内容。

内置 `edit` 接收 `path` 和非空 `edits` 数组，每项包含 `oldText`、`newText` 及可选的 `replaceAll`。每项都匹配同一份原文件；匹配失败、多义或重叠时整组不写。默认要求唯一命中，该项显式设置 `replaceAll: true` 才全量替换。全部检查通过后统一写入。旧顶层 `oldText`/`newText`/`replaceAll` 参数被拒绝。工具预览逐项显示请求的替换与范围，历史参数仍可阅读。

`userMessagesOnly` 子任务继承早期用户消息，并应用当前编辑和排除；压缩覆盖的早期要求仍保留，工具结果与助手步骤不带入。这些早期消息可能增加子任务输入。

内置 `bash` 每次从其配置的工作目录开始。`cd` 只影响本次调用；在其他目录执行时写成 `cd 路径 && 命令`。目录变化不延续到后续调用。 `bash` 或 `powershell` 运行期间，TUI 在调用行下显示输出的最后 5 行，最多每 100 毫秒刷新一次，结果到达后由正式结果替换。

会话文件放在项目之外：`~/.clarook/sessions/<项目>/`，每个工作目录一个文件夹。日志和记录下来的 API 往来不会出现在工作区里，模型也不会在项目里看到它们。要放到别处，在配置里设 `sessionsDir`（相对路径相对工作目录）或设环境变量 `CLAROOK_SESSIONS`。会话会记住目录。从其他目录恢复时，工具、附件、补全和项目资源仍使用保存的根。用 `/session directory` 选择新根，也可直接输入 `/session directory /路径`。旧会话缺少目录或原目录已经搬走，都使用同一选择流程；确认的目录保存在原历史中。非交互使用时，先运行 `clarook sessions directory 会话文件 目录`，再恢复。

更换目录保留保存的指令和手改 system，不自动重读新目录的 `AGENTS.md` 或改写旧路径。选择已有的当前/默认组合来源，会重建对应提示词和工作配置。当前执行目录单独记录，压缩后仍可见；通过会话操作修改，不能用上下文编辑改变执行根。历史请求保留当时的目录事实。

用 `@路径` 附入 UTF-8 文本，含空格的路径写成 `@"path with spaces.txt"`。输入 `@` 可以选择文件路径，补全只查文件名，提交时才读取正文。`比较 @a.txt 和 @b.txt` 会附入两份文件。超过 50 KiB、二进制或非法 UTF-8 文件会提示跳过。在 Windows 和 Linux，Ctrl+V 粘贴剪贴板中的文字或图片，Alt+I 查看附件列表并移除图片。

附件由原始输入决定，独立于提示词模板替换。如果已安装名为 `review` 的模板，`/review @a.txt @b.txt` 会附入两份文件，即使模板只用 `$1`。模板与技能只生成消息文字：正文里的 `@路径`、拼出的 `@$1` 或开头的 `!` 都保留为文字，不触发自动附件或用户 shell 执行。模型后续调用工具仍遵循会话审批规则。

`task` 工具把工作交给独立上下文的子任务。续聊时，将结果中的完整 ID 原样传给 `resume`。新任务使用 `sub-` 加完整 UUID，复制父历史不会把旧句柄重新分配给新任务。终端显示简短的 `sub #N`，仅供辨认，不能作为续聊 ID。已有 `sub-N` 只对应原子日志。复制父历史不会复制子日志。

在 TUI 中按 Ctrl+O 完全展开子任务卡片，可查看其自身记录的 scope 名、首次模型和工具、每次运行步数及剩余委派深度。内建 scope 解释仅供参照，自定义 scope 可以复用这些名字。`No numeric limit` 不会覆盖自定义终止规则。缺失或无效身份显示为不可用，不因此允许续聊。Ctrl+R 以只读方式检查子任务的实际请求和上下文。

任务默认前台运行，模型显式设置 `background: true` 才转为后台。后台保留自己的上下文，主会话可以继续。用 `/tasks` 查看真实状态、结果与日志，停止某次运行，或停止当前会话前台工作及全部子任务。主输入可用时，后台仍可能工作。界面区分执行完成与报告是否进入主会话，启动确认不代表完成。

启动确认包含本次 run ID。模型用 `task({ action: "status", run: "run-…" })` 查询，将 action 改为 `"wait"` 导入最终结果，或用 `"cancel"` 取消该次运行。续聊仍使用 `resume` 中的子任务 ID，并创建新的 run。取消等待不会取消子任务。通过 `wait` 导入的结果使用该次正常工具应答，不再自动投递第二份。

Esc 只中断前台活动或当前等待，后台任务继续。后台共享项目目录，沿用原工具权限；按任务分文件属于协作规则，不提供文件隔离。切换会话后，本进程继续持有已接纳的后台任务与原审批规则。例如从 A 切到 B 后，A 的后台任务继续使用 A 的日志。正常退出会停止各任务树，保存每份日志并释放写锁。重启只恢复结果或未知中断状态，不自动重跑任务。

后台完成后，默认允许自然空闲的父会话继续综合。将 `subagents.completion` 改为 `notify`，则等下一次明确操作。两种模式都不会越过用户停止、步数上限、未激活会话或无关历史路线。报告标明自动子任务来源，不代表用户授权。非交互运行等待后台和允许的后继活动结束，再输出一次最终结果。

续聊保留首次类型、所选供应商/模型、实际工具名、每次运行的步数上限和剩余嵌套深度，重启后也一样。调高当前深度不会扩权，低于原深度则拒绝续聊。原资源缺失或显式改成另一类型时，也在向模型发送新任务前报错。旧子日志没有执行身份时仍可查看，但不能续聊。审批沿用父会话当前规则；模型别名背后的版本与工具实现本身不冻结。

嵌套任务在工具和 runtime 重准备后继续使用原活日志。保存状态、Ctrl+S、会话切换和退出覆盖整棵任务树；失败写入按现有退出规则保留供重试。内核集成使用 `new TaskSessions(log).tool(options)`；跨轮保留持有者，通过 `logs()` 统一保存和释放。task 工具与 `inProcessRunner` 都接收完整的 `model`，通过 `dist/src/model.js` 的 `prepareModel({ provider, modelLocator, contextWindow, price?, effortLevels? }, compaction?)` 准备。task 可传模型 getter 读取当前选择；显式子模型与恢复使用的 `modelFor(locator)` 也须返回同一完整结果。每次派发得到按实际模型窗口绑定的独立压缩配置。自动保留策略在压缩时读取实际窗口，切换模型与嵌套任务同样适用。`inProcessRunner` 还必须传已准备的 `log`。

内核集成的后台回投需要把同一持有者作为 `tasks` 传给 `new Agent({ log, provider, tools, tasks, onContinuationError })`。用 `tasks.configure({ completion, maxConcurrent })` 调整策略，订阅 `runs()` 快照显示状态。退出时先 `stopAll()`，等待 `waitForIdle()`，再保存和释放 `logs()` 及工具资源。

新子任务的历史逐事件捕获，一次安装，初始化不再反复复制中间数组。内核集成可用 `EventLog.create(events, { filePath, sourceRecording })` 获得同样行为。它在取得 writer 前拒绝非法 JSON，要求目标日志和录制路径未被使用，并在写入历史前复制引用的正文。实时 `append` 沿用原不可变快照规则。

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

### 执行自己的命令

输入 `!git status`，按 Enter 执行，命令和结果进入下一次模型上下文。`!!git status` 显示与保存两者，不加入上下文。`/shell` 准备同一个输入模式。两种范围都不会发送 API 请求。

底部显示 **Shell** 和选中的上下文范围。Shift+Tab 切换范围；空闲时 Esc 保留文字并返回聊天。键入与粘贴采用相同规则，也支持全角 `！` 和 `！！`。

命令在空闲时从项目目录运行，超时 120 秒。每条命令重新开始，`cd` 只影响该条命令。忙时命令保留在输入框。图片保留给聊天，`@路径` 原样传给 shell。不支持需要终端输入的交互程序。长输出完整保存，提供可读取路径和有限预览。

Esc 或超时会请求取消，随后结束本地等待，不再等后代持有的输出管道。已收到的输出保留，之后到达的输出不再收集。由于后代退出与外部副作用未获核实，结果标为 unknown。Windows 使用 `taskkill`。正常完成的命令仍收集到输出通道关闭。

支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。兼容端点可参考[中转配置示例](examples/config.relay.json)。

`assemble` 在每个准备边界生成一次可读 system 和后续消息，包括已开启的回合后检查。等待压缩后会再次准备，因此该函数只应生成消息，不应执行有副作用的操作。原生窗口独立携带。

Provider 集成传入 `PreparedInput` 对象：`provider.complete({ messages }, tools, options)`。自定义 Provider 的 `complete`、`wire`、`wireMap` 都接收该对象，从 `messages` 字段读取消息。原消息数组签名已删除。普通消息的 HTTP 正文和录制 JSON 保持不变。

Responses 适配器提供可选的 `provider.compact(input, options)` 和 `compactWire(input)`，用于独立原生接口。下一次调用将返回的 `window` 放进 `input.native`，`input.messages` 只放当前 system 和新消息。完整窗口原样回传，包含保留项与未知字段，并绑定供应商配置、接口指纹和精确模型。本次 compact 不发送当前 system，后续普通请求仍通过 instructions 携带它；原生请求不发送普通生成参数或文字摘要模板。成功 HTTP 返回无效窗口时，已知用量保留在 `ProviderError.usage`。会话压缩通过同一 PreparedInput 和原日志使用该传输，不自动切换压缩算法或重建历史。预算函数已集中在 `src/context.ts`，原生总占用未知时 `contextSize().tokens` 和 `contextTokens()` 返回 `null`。自定义 Provider 须携带 `input.native` 或明确拒绝，不能只发送可读消息。

## 通过标准输入输出控制 Clarook

运行 `clarook rpc`，IDE 或其他进程就能控制一个会话。向标准输入逐行写入 UTF-8 JSON，并持续读取标准输出。命令可带字符串 `id` 来关联回执，诊断写到标准错误。

```jsonl
{"id":"a","type":"prompt","message":"Review the current changes"}
{"id":"b","type":"get_state"}
```

成功接纳输入后，回执的 `data.disposition` 为 `started`（已开始）、`queued`（已入队）或 `handled`（扩展已处理）。已启动的活动另发 `agent_settled` 事件，结束状态有 `completed`、`aborted`、`stopped` 或 `error`。排队消息由实际接收它的活动统一结算。回执之间也会收到会话事件和流式更新。运行期间可用带 `message` 的 `steer` 插话或 `follow_up` 追加任务，可发 `abort` 取消，或用 `get_state` 查询。需要等待完整回答时请保持标准输入开启。EOF 会触发停止和日志保存。

接上已恢复的会话或中途重连的客户端，可以读取订阅之前发生的内容：

| 命令 | 字段 | 回执 data |
|---|---|---|
| `get_state` | | `isStreaming`、`isCompacting`、`sessionFile`、`sessionId`、`sessionName`、`model`、`thinkingLevel`、`steeringMode`、`followUpMode`、`messageCount`、`pendingMessageCount` |
| `get_messages` | | `messages`：下一次请求将发送的上下文 |
| `get_last_assistant_text` | | `text`；没有带正文的回答时为 `null` |
| `get_session_stats` | | 消息与工具计数、`tokens`、`costStatus`；全部请求都有用量和价格时给出 `cost` |
| `get_entries` | `since`：已持有的条数 | 该条数之后的 `entries`、`total`，以及 `head`（当前路线叶子的下标） |
| `set_session_name` | `name`；空串表示清除 | |

`sessionId`、`sessionName`、`thinkingLevel` 未设置时省略。`userMessages` 只数用户输入，`totalMessages` 数模型上下文中的全部消息。

下列命令会改变运行中的会话。改动记入会话日志，不改写已保存的默认配置。

`clarook rpc --resume FILE` 与 `clarook once --resume FILE` 沿用该会话记录的模型、思考级别和队列模式。命令行给出的值，或命令行指定的预设里的值优先；实际恢复了哪些项会写到标准错误。审批设置和扩展清单不从日志恢复。

| 命令 | 字段 | 说明 |
|---|---|---|
| `get_available_models` | | `models`：`provider` 与 `id` |
| `set_model` | `provider`、`modelId` | 运行中、模型不在列表内或供应商缺少 key 时拒绝 |
| `get_available_thinking_levels` | | 当前模型声明的 `levels`；未声明时给出全部六级 |
| `set_thinking_level` | `level`：`off`、`low`、`medium`、`high`、`xhigh`、`max`，或用 `auto` 表示不再发送 | 下一次请求生效 |
| `set_steering_mode`、`set_follow_up_mode` | `mode`：`all` 或 `one-at-a-time` | |
| `clear_queue` | | 返回被清掉的 `steering` 与 `followUp` 文本。扩展排入的消息保留 |
| `compact` | `customInstructions`（可选） | 运行中拒绝，请先发 `abort`。压缩结束后回执，含 `summary`、`tokensBefore`、`coversFrom`、`coversUpTo`、`strategy`。会话太短无可压缩时 `success` 为 false |
| `cycle_model`、`cycle_thinking_level` | | 切到下一个可选项。没有可轮换项时 `model` 或 `level` 为 `null` |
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

这四个会话命令要求会话空闲且没有后台任务，请先发 `abort` 并等待结束。`cancelled: true` 表示扩展否决了这次变更。切换后事件来自新会话，更早的历史用 `get_entries` 读取。旧会话已释放而新会话无法准备时，命令失败，RPC 进程以退出码 1 结束。
| `get_commands` | | 可在 `prompt` 里用 `/名称 参数` 调用的扩展命令、模板与技能 |

`once` 与 `rpc` 对 `/模板` 和 `/技能` 的展开方式与终端界面一致。在 `rpc` 下，`prompt` 调用扩展命令时会在空闲状态执行，并以 `disposition: "handled"` 回执。

扩展可以与 RPC 客户端交互。`ctx.hasUI` 为 true，`select`、`confirm`、`input`、`editor` 在标准输出发出请求，并等待标准输入上同 id 的答复：

```jsonl
{"type":"extension_ui_request","id":"…","method":"select","title":"Pick one","options":["first","second"]}
{"type":"extension_ui_response","id":"…","value":"second"}
```

`confirm` 用 `confirmed: true` 或 `false` 答复，任何对话都可用 `cancelled: true` 取消。带 `timeout` 的对话到时、signal 中止或连接关闭都按取消结算，迟到的答复被忽略。`notify`、`setStatus`、`setWidget`（仅字符串行）、`setTitle`、`set_editor_text` 只发送不等待。`custom` 返回 `undefined`，终端专属方法不做任何事。`--approve ask` 的工具审批在 RPC 下仍被拒绝。

## 嵌入式 TypeScript SDK

从包根导入无界面宿主，由应用提供模型、工具与事件日志。

```ts
import { createSessionHost, EventLog, type Provider } from "clarook";

export function openReview(log: EventLog, provider: Provider) {
  return createSessionHost({
    log,
    provider,
    tools: [],
    onContinuationError(error) { console.error(error); },
  });
}
```

恢复旧日志用 `EventLog.load(file, { attach: true })`。新建用 `EventLog.create(initialEvents, { filePath: file })`，初始事件可包含带 system 指令的 `session/start`。创建宿主成功后，日志由宿主保存和关闭。创建失败，日志仍归应用。

空闲时用 `await host.prompt(text)` 执行一轮；运行中用 `host.enqueue(text)` 排队。需要观察事件时，在提交前订阅。结束时调用 `await host.close()`。从这一刻起，宿主停止接收新工作并等待当前活动收尾。如果保存失败，这次调用会报出日志路径，宿主继续持有写锁。保留同一个宿主，腾出空间后再次调用 `close()`，即可补写剩余数据。已执行的工具和请求都只执行一次。

应用可把已准备的 `TaskSessions` 通过 `tasks` 交给宿主，与宿主共用同一份根 `EventLog`。若要让模型调用它，还需把任务工具加入 `tools`。`interrupt()` 停前台；`close()` 还会停止并等待传入的任务树，随后保存根日志与子日志。`continuePending()` 可继续已暂停的队列输入。

用 `host.historyPositions()` 列出节点、父节点、标签和当前路线标记。每个节点的 `event` 都指向 `host.events` 中的原事件。例如，先用 `host.setHistoryLabel(answer.event, "Verified")` 标记已验证的回答，再用 `host.previewHistory(other.event)` 查看另一条路线的模型输入与工具声明。预览不发请求。只有工具交换完整的位置可以继续。

普通切换用 `await host.selectHistory(position)`。需要把离开路线的调查结果带过去时，用 `await host.summarizeHistory(position)`，这一步可能调用模型。两者返回相同的回执。扩展否决时返回 `vetoed`，`source` 标明哪个扩展否决了操作。中断时返回 `cancelled`。这两种情况都停留在原路线。目标无效或模型请求失败时，Promise 会抛出错误。创建宿主时，可通过 `beforeOperationHandlers` 传入已加载的扩展，审核普通切换和摘要切换。纯内存日志会省略文件路径，有会话根目录记录时才提供目录。审核期间，宿主会拒绝新消息和入队请求。

```ts
const result = await host.selectHistory(release.event);
if (result.status === "accepted") {
  await host.prompt("Review the release checklist.");
}
```

嵌入应用可以把项目目录和它信任的扩展文件交给 SDK。工厂会等待启动通知和资源发现完成，然后返回宿主。

```ts
const host = await createSessionHost({
  log, provider, tools: [], onContinuationError: console.error,
  extensions: { cwd: projectRoot, paths: ["./.clarook/extensions/release.mjs"] },
});
try {
  const release = host.resources.skills.find(skill => skill.name === "release");
  if (release) console.log(release.path);
} finally {
  await host.close();
}
```

`host.resources.skills` 和 `host.resources.templates` 提供这些模块登记的资源，含正文和来源路径。应用决定发送哪一份内容，已有 system 与传给 `prompt` 的正文保持原样。SDK 可使用模块的工具、槽、导航审核、日志监听和生命周期通知。终端的斜杠命令、输入变换和 Provider/MCP 注册有各自的宿主接口。日志已有项目根目录时，`cwd` 使用该目录。通过 `extensions.startupSignal` 可以取消等待启动通知或资源发现。`close()` 发出关闭通知并释放每个实例一次，磁盘保存失败后可在同一宿主重试保存。

用 `await host.switchSession(file, prepare)` 可以在同一宿主恢复另一份日志。先由当前会话审核。首次打开目标时，Clarook 取得目标日志，再调用 `prepare(log, signal)` 取得该项目的模型、工具和可选扩展或任务树。文件工具应绑定目标目录。准备失败或被取消时，仍可在原会话继续。

```ts
const result = await host.switchSession(file, (log, signal) => prepareProject(log, signal));
if (result.status === "accepted") await host.prompt("Review the open changes.");
```

原订阅会跟随当前日志，成功切换后可读 `host.events` 获取目标已有的历史。有后台任务、待交付报告或排队输入的会话会保留原实例，切回时直接使用，不重复调用准备函数。后台任务结果归派发它的会话。切换前需等待前台回合结束或显式中断。

配置压缩策略后，可以调用 `await host.compact("Keep the release decision")` 主动整理。用 `beforeCompaction` 允许、否决或替换摘要，用 `onCompaction` 取得最终状态。`onRun` 用来显示活动何时开始和结束；`onStream` 接收供应商的实时输出。日志订阅仍提供已记录的事件。

原有直接集成可从 `clarook/dist/cli/extensions.js` 导入 `commandContext`。`Agent`、`EventLog`、`prepareModel` 和 `inProcessRunner` 的模块路径分别为 `clarook/dist/src/agent.js`、`clarook/dist/src/log.js`、`clarook/dist/src/model.js` 和 `clarook/dist/src/subagent.js`。

## 开发

克隆仓库，安装依赖，从源码运行 Clarook：

```sh
git clone https://github.com/hirovel/clarook.git
cd clarook
pnpm install
pnpm tui
```

提交修改前运行：

```sh
pnpm check
```

`npm run check:package` 构建并打包 Clarook，在临时项目安装，再用本机假模型验证安装后的命令、原生搜索和会话恢复。它从 npm 下载生产依赖，不调用付费模型。CI 在 Linux、macOS、Windows 运行这项检查，并在 Linux 核对最低 Node 版本。

改动依赖或包版本后，运行 `pnpm shrinkwrap` 按已安装的版本重新生成 `npm-shrinkwrap.json`；文件过期时打包检查会失败。

在源码目录用真实 API 比较配置：

```sh
pnpm evaluate validate evals/tool-descriptions.json
pnpm evaluate run evals/tool-descriptions.json .preview/evaluations/run-01
```

实验文件设置模型、基线、候选、任务与重复次数。结果包含独立产物验收、会话记录、CSV 和 HTML 报告。`pnpm evaluate report <结果目录>` 不调用 API，只重建报告。每轮使用新输出目录。结论限定于测试的模型和任务，不自动采用配置。

### Agent 接口迁移（Unreleased）

源码集成将入队接纳与活动完成分开。`agent.prompt(text, { inputId?, images? })` 只在空闲时启动工作，返回该活动的 `Promise<TurnOutcome>`，保留原拒绝值；忙时拒绝。原来用 `prompt` 插话的调用须迁到 `agent.enqueue(text, { deliverAs?, inputId?, images?, paused? })`。旧 `prompt` 的 `deliverAs`、`paused` 参数明确报错，不留别名。

`enqueue` 同步向原队列接纳输入，返回 `{ id, paused }`，不表示已执行，也不启动空闲工作。空闲、停止中、收尾中或显式暂停的输入保持 paused，等待 `continuePending()`；工作中的输入继续按原插话/留言边界投递。它不返回执行完成 Promise。`continuePending()` 在工作中仍可继续；进入收尾后会明确拒绝，TUI 保留待输入面板，须等收尾结束后重按。

每个 `Agent` 构造都必须提供同步 `onContinuationError(error)` 接收器：

```js
const agent = new Agent({
  log,
  provider,
  tools,
  onContinuationError(error) {
    console.error("Continuation failed:", error);
  },
});
```

主 `Provider.complete` 调用的最终失败，包括调用内部的准备失败，可以让 A 按原拒绝值结束，并让符合条件的队列 B 作为新活动开始。B 不重试 A。宿主回调、录制、压缩策略、工具和最终 checkpoint 失败不授予该交接资格。取消、步数上限、保存暂停和原本 paused 输入仍保留原停止规则。

A 的调用者仍收到 A 的拒绝。`onContinuationError` 只接自动后继活动的最终错误，包括尚未形成用户消息或请求的初始化失败。TUI 接诊断 note，once 接 stderr，子宿主转交父级诊断接收器，SDK 应用提供自己的接收函数。接收器必须同步且无返回值；抛错或返回 thenable 会阻止后续接续，并沿宿主既有未处理错误政策处理。不提供默认接收器。

`activityReceipt.completion` 始终属于原活动。释放资源前用 `waitForIdle()` 等待后继活动直到真正空闲；它会重抛观察到的首个失败，不查询过去的错误。子 runner 保留取消监听和资源直到该等待结束；后续工作成功也不覆盖原任务失败。once 失败继续保留原 JSON、退出状态和清理行为。

## 许可证

[MIT](LICENSE)

改编的摘要模板保留[第三方许可声明](THIRD_PARTY_NOTICES.md)。

曾用名 Clari。
