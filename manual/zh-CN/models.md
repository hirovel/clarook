# 模型与供应商

## 供应商协议

支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。兼容端点可参考[中转配置示例](../../examples/config.relay.json)。

瞬时失败会按退避自动重试两次（`autoRetry`，缺省开）：限流、服务端错误、连接断开，以及回复还没结束就断开的流。断开的流不论已经流出什么都会重试：半截的文字、思考和没收完的工具调用一并作废，其中的内容不会被执行，对话里显示一行重试记录。

`assemble` 在每个准备边界生成一次可读 system 和后续消息，包括已开启的回合后检查。等待压缩后会再次准备，因此该函数只应生成消息，不应执行有副作用的操作。原生窗口独立携带。

Provider 集成传入 `PreparedInput` 对象：`provider.complete({ messages }, tools, options)`。自定义 Provider 的 `complete`、`wire`、`wireMap` 都接收该对象，从 `messages` 字段读取消息。原消息数组签名已删除。普通消息的 HTTP 正文和录制 JSON 保持不变。

Responses 适配器提供可选的 `provider.compact(input, options)` 和 `compactWire(input)`，用于独立原生接口。下一次调用将返回的 `window` 放进 `input.native`，`input.messages` 只放当前 system 和新消息。完整窗口原样回传，包含保留项与未知字段，并绑定供应商配置、接口指纹和精确模型。本次 compact 不发送当前 system，后续普通请求仍通过 instructions 携带它；原生请求不发送普通生成参数或文字摘要模板。成功 HTTP 返回无效窗口时，已知用量保留在 `ProviderError.usage`。会话压缩通过同一 PreparedInput 和原日志使用该传输，不自动切换压缩算法或重建历史。预算函数已集中在 `src/context.ts`，原生总占用未知时 `contextSize().tokens` 和 `contextTokens()` 返回 `null`。自定义 Provider 须携带 `input.native` 或明确拒绝，不能只发送可读消息。

## 添加其他供应商

运行 `/login`，选 **Other provider…**。Clarook 列出 models.dev 目录里它能直连的供应商，也就是走 OpenAI chat completions、OpenAI Responses 或 Anthropic Messages 的那些。输入文字过滤，按 Enter 选定。Clarook 把这家写进 `config.json`，带上协议、地址和 key 的环境变量名，然后打开 key 输入框。key 验证通过后，从供应商的模型清单里选一个，只有选中的模型写进配置。需要专用 SDK（如 Bedrock、Vertex、Gemini）或账户专属地址的供应商不在列表里，请在 `providers` 下手写。目录不可用时（离线或尚未下载），这个入口会说明原因，并给出配置文件的位置。`dialect`、`reasoningField` 这类设置保持默认值；供应商需要时请手动填写。

## 不接受图片的模型

模型不接受图片时，每次请求把你消息里和工具结果里的图片换成一句占位文字 `(image omitted: model does not support images)`，连续几张只留一句。会话里保留原图：换成接受图片的模型后照常发送。是否接受图片取自模型目录（models.dev 的输入模态）；在模型条目里写 `imageInput` 可以覆盖，例如 `{ "name": "my-model", "imageInput": false }`。配置和目录都没有写时照常发送图片。请求检视器的 HTTP JSON 里能看到实际发出的内容。

## Responses 走 WebSocket 连接

`"protocol": "openai-responses"` 的供应商默认每次请求新建一条 HTTP 连接。在供应商上设置 `transport` 可以改为保持一条 WebSocket 连接：

- `websocket`：复用连接，每次仍发送完整历史。
- `websocket-cached`：另外在这条连接上接着上一次响应继续，请求里只带新增的输入项。只有当历史恰好是"上次请求加上次回答"时才这样做；你编辑、排除或压缩过上下文后，会重新发送完整历史。服务端已经没有上一次响应时，用完整历史重发一次。
- `auto`：行为同 `websocket-cached`；连接打不开，或在第一个事件之前失败时，本次会话余下的请求改走 HTTP 流式。

连接用满 55 分钟会更换，空闲 5 分钟会关闭。`websocketConnectTimeoutMs`（默认 15000）限制握手时间。流式输出、用量、扩展对请求的改写和线路记录在两种传输上相同。连接地址是供应商 `baseUrl` 换成 `ws` 协议再加 `/responses`；这一点只对本机测试服务端验证过，所以默认仍是 `sse`。

## 提示缓存保活

供应商的提示缓存几分钟就过期。一次工具调用跑得比这更久，或者你停下来看了一会儿，下一次请求就要重新按全价付输入费。打开 `cacheWarming` 后，Clarook 会在缓存条目过期前按原样重发上一次请求，输出上限 1 token，让条目继续有效。

每次刷新都是一次付费请求，所以默认关闭，并且有界：

- 把 `cacheWarming` 设为 `streaming` 只在运行中刷新，设为 `idle` 则在你两条消息之间也刷新。`/settings cacheWarming` 对当前会话立即生效。
- 只有在配置里用 `promptCache` 为模型声明了当前保留档位的存活秒数才有资格，例如 `{ "name": "claude-sonnet-5", "promptCache": { "short": 300, "long": 3600 } }`。公布的是范围时取保守的一端。`cacheRetention` 选择档位：`short`（缺省）用供应商的默认存活期；`long` 请求长保留，Anthropic 的缓存断点带 `ttl: "1h"`，OpenAI Responses 与 Chat Completions 请求带 `prompt_cache_retention: "24h"`。Anthropic 对一小时档的缓存写入按输入单价的两倍计费，会话费用按这个价格累计。`cacheTtlSeconds` 已由 `promptCache` 取代，启动时遇到旧名会报错。`cacheRetention` 下次启动生效。
- 每次刷新前，Clarook 用模型价格和上一次的提示大小估算能省多少，预期节省不到 0.05 美元就不发。运行中下一次请求必然到来；空闲时按 15% 的概率估计你会及时继续。
- 运行中自真实请求起最多保 1 小时，空闲时最多 30 分钟；定时器来得太晚、已不可能命中缓存时放弃；你编辑或压缩上下文、切换路线或换模型后立即停止。新的请求会重新开始计时。
- 由虚拟模型路由出去的请求、使用供应商侧上下文窗口的请求，以及 Anthropic 预算式思考的请求不刷新，因为重发它们命中不了同一个缓存条目。

刷新成功后正文里会多一行 `cache warmed` 和它的费用，用量计入会话总账，但不会进入模型上下文。`/inspect usage` 显示下一次决定，没有安排时说明原因。扩展可以用 `onCacheWarmingDecision({ warmCost, missCost, continuationProbability, action })` 改写每次决定，返回 `{ action: "warm" }` 或 `{ action: "stop" }`；`stop` 一直停到下一次真实请求。

### 看出缓存已经凉了

同一个事实有两行，一行在请求之前，一行在请求之后。两行都不向模型发送任何内容，也不往会话里加东西。

- 请求之前：模型用 `promptCache` 声明了寿命，距上一次请求发出（或上一次刷新）已经超过这个时长，缓存保活没有在保，而且下一次请求要重读至少 20,000 token 或 $0.10 时，输入框上方出现一行：`Cache likely expired · next request re-reads ~48k tokens ≈ $0.180`。token 数是上一次请求的输入加输出；金额是这些 token 按缓存写入价算，模型没有写入价时按输入价。发出请求后这一行消失。它不倒计时，只在寿命过了之后出现。没有声明寿命时什么都不显示，因为供应商没有给出可比较的时长。DeepSeek 和 Gemini 的隐式缓存就是这样：文档写的是尽力缓存，不是寿命，所以不要给它们声明寿命。压缩、编辑上下文、换模型或换工具之后，下一次请求本来就要重读，这一行不出现。
- 请求之后：一次请求保留了上一次请求的消息作为前缀，供应商报告的缓存读取却远少于上一次的输入时，那次请求下面出现一行：`Cache miss · re-read ~30k tokens ≈ $0.110 · idle 12m`。漏读量是两次输入中较小的那个减去本次的缓存读取，同样要到 20,000 token 或 $0.10。空闲时长从上一次返回（或上一次刷新）算到本次发出。只要供应商报告缓存读取就适用，声不声明寿命都可以。这一行每次画对话时从会话日志算出，重新打开会话看到的是同样的行。压缩、编辑上下文、换模型或换工具之后的请求，以及没有用量的请求，没有这一行。

## 用 llama.cpp 路由器运行本地模型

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
