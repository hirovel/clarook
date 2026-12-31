# 模型与供应商

## 供应商协议

支持 OpenAI Chat Completions、OpenAI Responses 和 Anthropic Messages。兼容端点可参考[中转配置示例](../../examples/config.relay.json)。

瞬时失败自动重试，最多三次，退避从 2 秒起，每次等待不超过 60 秒（`autoRetry`，缺省开）：限流、服务端错误、连接断开、回复还没结束就断开的流，以及还没开始工具调用就以 `finish_reason: "error"` 结束的 Chat Completions 流。服务端要求等待（`Retry-After`）时最多等 60 秒，要求更久的直接失败。供应商的 `retry` 字段可以改这些数字。断开的流不论已经流出什么都会重试：半截的文字、思考和没收完的工具调用一并作废，其中的内容不会被执行，对话里显示一行重试记录。服务端已经标明回复结束之后，连接再停住或断开不会重试，回复照常保留；在 Chat Completions 上，这时可能没有用量数字。

有些本地服务器与代理从不发 `finish_reason`。这样的流以 `[DONE]` 结束时按正常结束处理：收到了工具调用就执行，没有就结束回答。没有 `[DONE]` 就断开的流照旧重试。以 `finish_reason: "tool_calls"` 结束却既没有工具调用也没有文字的回复，同样重试。在 Chat Completions 上，思考从供应商配置的 `reasoningField` 读取，也认 `reasoning_content`、`reasoning`、`reasoning_text`，取第一个非空的。换模型之后，别的模型写的思考不再发给新模型；新协议不收的工具调用 id 在请求里换成短的，会话文件保留原样。要经代理访问供应商，设 `HTTPS_PROXY` 或 `HTTP_PROXY`（见[环境变量](settings.md#环境变量)）。

`assemble` 在每个准备边界生成一次可读 system 和后续消息，包括已开启的回合后检查。等待压缩后会再次准备，因此该函数只应生成消息，不应执行有副作用的操作。原生窗口独立携带。

Provider 集成传入 `PreparedInput` 对象：`provider.complete({ messages }, tools, options)`。自定义 Provider 的 `complete`、`wire`、`wireMap` 都接收该对象，从 `messages` 字段读取消息。原消息数组签名已删除。普通消息的 HTTP 正文和录制 JSON 保持不变。

Responses 适配器提供可选的 `provider.compact(input, options)` 和 `compactWire(input)`，用于独立原生接口。下一次调用将返回的 `window` 放进 `input.native`，`input.messages` 只放当前 system 和新消息。完整窗口原样回传，包含保留项与未知字段，并绑定供应商配置、接口指纹和精确模型。本次 compact 不发送当前 system，后续普通请求仍通过 instructions 携带它；原生请求不发送普通生成参数或文字摘要模板。成功 HTTP 返回无效窗口时，已知用量保留在 `ProviderError.usage`。会话压缩通过同一 PreparedInput 和原日志使用该传输，不自动切换压缩算法或重建历史。预算函数已集中在 `src/context.ts`，原生总占用未知时 `contextSize().tokens` 和 `contextTokens()` 返回 `null`。自定义 Provider 须携带 `input.native` 或明确拒绝，不能只发送可读消息。

## 添加其他供应商

运行 `/login`，选 **Other provider…**。Clarook 列出 models.dev 目录里它能直连的供应商，也就是走 OpenAI chat completions、OpenAI Responses 或 Anthropic Messages 的那些。输入文字过滤，按 Enter 选定。Clarook 把这家写进 `config.json`，带上协议、地址和 key 的环境变量名，然后打开 key 输入框。key 验证通过后，从供应商的模型清单里选一个，只有选中的模型写进配置。需要账户专属地址的供应商不在列表里，请带上那个地址在 `providers` 下手写（见[供应商字段](#供应商字段)）。走其他协议的供应商，如 Bedrock、Vertex、Gemini 或 Mistral 自己的接口，也不在列表里，因为 Clarook 只会上面三种协议。这类供应商另外提供 OpenAI 兼容端点时，在 `providers` 下写 `"protocol": "openai"` 和那个端点的 `baseUrl` 即可；它们的原生接口不支持。目录不可用时（离线或尚未下载），这个入口会说明原因，并给出配置文件的位置。`dialect`、`reasoningField` 这类设置保持默认值；供应商需要时请手动填写。

要删掉 `/login` 保存的 key，运行 `/login`，选 **Remove a saved key…**。这一行只列出 key 当前取自凭据文件的供应商。选一家并确认，它在该文件里的条目就被删掉。环境变量或配置里的 key 不受影响，仍然生效。

## 供应商字段

`config.json` 里 `providers` 下的每一项描述一个端点。启动时检查 `protocol`、`baseUrl`、`models`、`dialect` 和 `chatTemplateArgs`；值不对就停止启动，说明是哪家供应商。其余字段按原样读取。

| 字段 | 含义 | 缺省 | 示例 |
|---|---|---|---|
| `protocol` | 线路协议：`openai`（Chat Completions）、`openai-responses` 或 `anthropic`（Messages）。必填。 | 无 | `"openai"` |
| `baseUrl` | 端点地址。Chat Completions 请求发到 `baseUrl` + `/chat/completions`。必填。 | 无 | `"https://api.deepseek.com/v1"` |
| `models` | 模型名，或模型对象（见下文）。必填。 | 无 | `["deepseek-chat"]` |
| `apiKeyEnv` | 存放 key 的环境变量名。它优先于凭据文件。 | 无 | `"RELAY_API_KEY"` |
| `apiKey` | 直接写在配置里的 key，供演示与脚本用。只有环境变量和凭据文件都没有 key 时才用。 | 无 | `"sk-…"` |
| `requiresApiKey` | 本地或匿名端点不需要 key 时设 `false`。 | `true` | `false` |
| `contextWindow` | 这家所有模型的上下文窗口。模型项和 models.dev 目录优先于它。 | 目录里的值，没有就是 65,536，并有一条说明写明是假设的 | `200000` |
| `maxTokens` | 每次请求带的输出上限。模型项和目录优先于它。 | 目录里的值；没有时 `openai` 不发，`anthropic` 发 8192 | `16384` |
| `effortLevels` | 模型接受的强度级别；没列出的级别降到下一个列出的级别。模型项和目录优先于它。 | 目录里的列表，没有就不校验 | `["off", "low", "high"]` |
| `dialect` | 仅 `openai`：强度参数的写法，`openai`、`deepseek`、`openrouter`、`qwen`、`zai`、`together`、`string-thinking`、`enable-thinking`、`chat-template` 或 `baseten`。 | `openai` | `"deepseek"` |
| `chatTemplateArgs` | 仅 `chat-template` 与 `baseten` 两种写法：给服务器对话模板的参数（见下文）。模型项的 `chatTemplateArgs` 再合并在上面。 | 无 | `{ "enable_thinking": { "$var": "thinking.enabled" } }` |
| `reasoningField` | 仅 `openai`：承载思考的字段。Clarook 在每条助手消息里把它发回去，DeepSeek 在工具调用期间要求这样做。 | 不发回 | `"reasoning_content"` |
| `thinkingMode` | 仅 `anthropic`：`adaptive` 或 `budget`（按预算 token，用于较早的 Claude 模型）。 | `adaptive` | `"budget"` |
| `promptCache` | 仅 `anthropic`：是否设缓存断点。中转站拒绝时关掉。 | `true` | `false` |
| `reasoningSummary` | 仅 `openai-responses`：`auto`、`concise`、`detailed` 或 `none`。 | `auto` | `"concise"` |
| `transport` | 仅 `openai-responses`：`sse`、`websocket`、`websocket-cached` 或 `auto`（见下文）。 | `sse` | `"auto"` |
| `websocketConnectTimeoutMs` | 仅 `openai-responses`：WebSocket 握手时限；`0` 表示不限。 | `15000` | `30000` |
| `extraBody` | 合并进每个请求正文的字段。模型项的 `extraBody` 再合并在上面。 | 无 | `{ "top_p": 0.9 }` |
| `extraHeaders` | 加到每个请求上的请求头。 | 无 | `{ "X-Team": "docs" }` |
| `stallTimeoutMs` | 流这么久没有任何数据就判失败并重试；`0` 表示不限。 | `90000` | `120000` |
| `retry` | 上文重试用的 `maxRetries`、`baseDelayMs`、`maxDelayMs`。 | `3`、`2000`、`60000` | `{ "maxRetries": 5 }` |
| `router` | `llama.cpp` 表示这是 llama.cpp 路由器；`clarook llama connect` 会写上。 | 无 | `"llama.cpp"` |
| `decisionModels` | 只经 `/v1/systemone` 回答分类问题的决策模型名（见下文 llama.cpp 一节）。 | 无 | `["triage-1"]` |

`dialect` 决定 OpenAI 兼容端点用哪些字段收强度级别：

- `openai` 发 `reasoning_effort`，值为级别；`off` 发 `none`。
- `deepseek` 发 `thinking: { "type": "enabled" }`，并把 `reasoning_effort` 设为 `low`、`high` 或 `max`（`medium` 与 `xhigh` 按 `high` 发）；`off` 发 `thinking: { "type": "disabled" }`。
- `openrouter` 发 `reasoning: { "effort": 级别 }`；`off` 发 `none`。
- `qwen` 用于 vLLM 或 SGLang 提供的 Qwen 对话模板：任一级别发 `chat_template_kwargs: { "enable_thinking": true, "preserve_thinking": true }`，`off` 发同一个对象，只是 `enable_thinking` 为 `false`。
- `zai` 任一级别发 `thinking: { "type": "enabled", "clear_thinking": false }`，`off` 发 `thinking: { "type": "disabled" }`。
- `together` 用于 Together AI：任一级别发 `reasoning: { "enabled": true }`，`off` 发 `reasoning: { "enabled": false }`。
- `string-thinking` 发 `thinking`，值为级别字符串；`off` 发 `"none"`。
- `enable-thinking` 用于 DashScope 上的 Qwen：任一级别发 `enable_thinking: true`，`off` 发 `enable_thinking: false`。
- `chat-template` 发 `chat_template_kwargs`，内容是 `chatTemplateArgs` 里的各项。
- `baseten` 用于 Baseten：同样的各项写在 `chat_template_args` 里。知道模型的 `effortLevels` 时，另发 `reasoning_effort`，值为级别；`off` 发 `none`。

`chatTemplateArgs` 里的值可以是字符串、数字、布尔或 `null`，原样发出；也可以是引用，由 Clarook 按每次请求填写。`{ "$var": "thinking.enabled" }` 在任一级别为 `true`，`off` 为 `false`。`{ "$var": "thinking.effort" }` 填级别，`off` 时不发这一项。引用里加 `"omitWhenOff": true`，级别是 `off` 时就不发这一项。写别的引用会停止启动。模板同时收开关和级别时这样写：

```json
{
  "dialect": "chat-template",
  "chatTemplateArgs": {
    "enable_thinking": { "$var": "thinking.enabled" },
    "reasoning_effort": { "$var": "thinking.effort" },
    "preserve_thinking": true
  }
}
```

pi 把 `enable-thinking` 这种写法叫 `qwen`，把 Clarook 的 `qwen` 叫 `qwen-chat-template`。从 pi 的配置搬过来时按写法对照，不按名字。

没有设强度级别时，这些字段都不发，只有 `chatTemplateArgs` 里的固定值照发。它们写在 `extraBody` 之后，会替换那里的同名字段。`openai` 方言的输出上限以 `max_completion_tokens` 发出，其他方言用 `max_tokens`。`dialect` 写别的值会停止启动。

模型项是一个名字，或一个带 `name` 的对象，可再写这些字段：`contextWindow`、`maxTokens`、`effortLevels`、`thinkingMode`、`chatTemplateArgs`、`extraBody`（各自覆盖供应商级的值），`price`（每百万 token 的美元价格：`input`、`output`、`cacheRead`、`cacheWrite`），`promptCache`（缓存存活时间，见下文），`imageInput`（见下文）和 `classifier`（见[代码模式](codemode.md)）。

费用是按每个模型一个价格估算的。DeepSeek 在周一到周五 01:00–04:00 与 06:00–10:00（UTC，中国法定节假日除外）按两倍价格收费。Clarook 用的是低的那个价格，所以这些时段的实际费用约是状态栏与 `maxCost` 所计的两倍。如果你多在这些时段工作，在模型上把 `price` 设成高的那组。

`default` 写会话启动时用的模型，形如 `供应商/模型`。启动时 `--model 供应商/模型` 可换一个。末尾加一个强度级别会同时设定强度：`--model deepseek/deepseek-chat:high`。后缀必须是 `off`、`low`、`medium`、`high`、`xhigh` 或 `max`；别的后缀仍算模型名的一部分，所以 `qwen3:8b` 照旧可用。同时给了 `--effort` 时以它为准。

首次启动的默认模型是 `deepseek-flash`。DeepSeek 没有 API key、你又没选过别的默认模型时，Clarook 用配置里第一家有 key 的供应商，取它列出的第一个模型：配置文件没改过时是 `anthropic/claude-opus-5` 或 `openai/gpt-5.5`。界面里用一条提示说明，`clarook once` 在 stderr 打一行。这个选择不写进配置，所以 DeepSeek 有了 key 之后，内置默认照常生效。`default` 是别的值时从不替换；`/model default` 会写入一个。`"default": "deepseek-flash"` 算作没选过，因为自动生成的配置文件里就有这一行；要固定用这个模型，写 `deepseek/deepseek-flash`。

`--model` 也认名字的一部分。名字既不和任何已配置的模型完全相同，也不符合前缀规则（`claude-*` 归 `anthropic` 协议那家，`deepseek-*` 归 DeepSeek，`gpt-*` 归 OpenAI）时，按不分大小写的子串在已配置的模型名里找：`--model sonnet` 选中 `relay/claude-sonnet-5`。不带 `-20261101` 这类日期后缀的名字优先，其次取排序最大的名字，并在 stderr 打一行 `Using relay/claude-sonnet-5 for "sonnet".`。这段文字在几家供应商里都有命中时，启动停止并列出每家最合适的一个，改写成 `供应商/模型`。已配置的模型都不匹配时，再按同样的办法在下文说的目录模型里找，所以目录更新不会改变配置里已有答案的名字。只有命令行这样找；`default`、预设和 `/model 名字` 只认完整的名字。

`/model` 先列配置里的模型，打字可以缩小列表。DeepSeek、Anthropic、OpenAI 有 API key 时，下面再列出 models.dev 目录里这一家的模型，标着 `from the catalogue`。只列支持工具调用、没有弃用的模型。供应商项必须用官方地址和自动生成的配置里的协议；中转站和其他供应商不会多出模型。Ctrl+P、`/settings` 的模型选项和 RPC 的 `get_available_models` 里是同一批模型，扩展也可以用 `setModel` 选中它们。目录里的模型用全名可以写在 `/model`、`--model`、预设和 `default` 里，恢复会话时也照用。价格、上下文窗口和思考参数的写法取自目录。选中它不会写进配置；要改它的设置，把它加进供应商的 `models`。

一轮进行中也可以换模型。已经发出的请求由原来的模型答完，同一轮的下一次请求起用新模型。失败的请求正在等重试时，换模型会结束等待，这次请求改发给新模型。供应商的缓存只属于一个模型，所以换过之后的第一次请求按全价读整份上下文。四种情况会拒绝：正在写摘要；新模型没有 key；设了 `maxCost` 而新模型没有价格；上下文由供应商压缩过，结果只有原来的模型能读。

有两个按键动作不打开列表就换到下一个或上一个模型：`app.model.cycleForward` 与 `app.model.cycleBackward`。它们没有缺省按键，在 `keybindings` 里绑定（见[终端](terminal.md)）。轮换范围是全部已配置的模型；`modelCycle` 设置里列了内容时，只在列出的范围里换：

```json
{
  "defaults": { "modelCycle": ["anthropic/*", "openai/gpt-5.5:high"] },
  "keybindings": { "app.model.cycleForward": "alt+m", "app.model.cycleBackward": "alt+shift+m" }
}
```

每一项写 `供应商/模型` 或单独的模型名，都可以用 `*` 和 `?` 作通配符，不分大小写。目录里的模型也能匹配。末尾加 `:high` 这样的后缀，换到那个模型时一并设定强度。顺序就是列表的顺序。供应商没有 API key 的模型会跳过。当前模型不在范围里时，下一个是范围里的第一个，上一个是最后一个。RPC 的 `cycle_model` 用同一个范围。切换只作用于当前会话，不存为缺省。

## 运行本地的 OpenAI 兼容服务器

Ollama、LM Studio、llama.cpp server 和 vLLM 都提供 Chat Completions。为这个服务器加一家供应商：

```json
{
  "default": "local/qwen3:8b",
  "providers": {
    "local": {
      "protocol": "openai",
      "baseUrl": "http://127.0.0.1:11434/v1",
      "requiresApiKey": false,
      "contextWindow": 32768,
      "models": ["qwen3:8b"]
    }
  }
}
```

不同服务器之间只有 `baseUrl` 和模型名不同。常见地址：Ollama 是 `http://127.0.0.1:11434/v1`，LM Studio 是 `http://127.0.0.1:1234/v1`，llama.cpp server 是 `http://127.0.0.1:8080/v1`，vLLM 是 `http://127.0.0.1:8000/v1`；模型名用服务器列出的名字。把 `contextWindow` 设成服务器启动时的上下文长度：Clarook 不去问服务器，模型目录里没有这个模型时按 65,536 假设。请求仍超出服务器的上下文时，Clarook 认得 Ollama、LM Studio 和 llama.cpp server 的溢出报错，压缩一次后重发。早先版本生成的配置文件在 `defaults` 下写着 `"preservation": "tokens 20000"`；上下文不到约 36,000 token 时这就是整段对话，压缩没有可以摘要的部分，把它改成 `"auto"`（在文件里或 `/settings` 里）。服务器启动时设了 API key 的，把 `requiresApiKey` 换成 `apiKeyEnv`，写存放 key 的环境变量名。路由模式的 llama.cpp 服务器可以用 `clarook llama connect` 自动写好这一项（见下文）。

## 不接受图片的模型

模型不接受图片时，每次请求把你消息里和工具结果里的图片换成一句占位文字 `(image omitted: model does not support images)`，连续几张只留一句；工具结果里是 `(tool image omitted: model does not support images)`。会话里保留原图：换成接受图片的模型后照常发送。是否接受图片取自模型目录（models.dev 的输入模态）；在模型条目里写 `imageInput` 可以覆盖，例如 `{ "name": "my-model", "imageInput": false }`。配置和目录都没有写时照常发送图片。请求检视器的 HTTP JSON 里能看到实际发出的内容。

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
- 运行中自真实请求起最多保 1 小时，空闲时最多 30 分钟；定时器来得太晚、已不可能命中缓存时放弃；你编辑或压缩上下文、切换路线、换模型后立即停止；下一次请求的工具声明与上一次发出的不同（更换工具集、工具搜索加载了工具、MCP 服务器增删工具或改了工具描述）时也立即停止。新的请求会重新开始计时。
- 由虚拟模型路由出去的请求、使用供应商侧上下文窗口的请求，以及 Anthropic 预算式思考的请求不刷新，因为重发它们命中不了同一个缓存条目。

刷新成功后正文里会多一行 `cache warmed` 和它的费用，用量计入会话总账，但不会进入模型上下文。`/inspect usage` 显示下一次决定，没有安排时说明原因。扩展可以用 `onCacheWarmingDecision({ warmCost, missCost, continuationProbability, action })` 改写每次决定，返回 `{ action: "warm" }` 或 `{ action: "stop" }`；`stop` 一直停到下一次真实请求。

### 看出缓存已经凉了

同一个事实有两行，一行在请求之前，一行在请求之后。两行都不向模型发送任何内容，也不往会话里加东西。

- 请求之前：模型用 `promptCache` 声明了寿命，距上一次请求发出（或上一次刷新）已经超过这个时长，缓存保活没有在保，而且下一次请求要重读至少 20,000 token 或 $0.10 时，输入框上方出现一行：`Cache likely expired · next request re-reads ~48k tokens ≈ $0.180`。token 数是上一次请求的输入加输出；金额是这些 token 按缓存写入价算，模型没有写入价时按输入价。发出请求后这一行消失。它不倒计时，只在寿命过了之后出现。没有声明寿命时什么都不显示，因为供应商没有给出可比较的时长。DeepSeek 和 Gemini 的隐式缓存就是这样：文档写的是尽力缓存，不是寿命，所以不要给它们声明寿命。压缩、编辑上下文、换模型或换工具之后，下一次请求本来就要重读，这一行不出现。
- 请求之后：一次请求保留了上一次请求的消息作为前缀，供应商报告的缓存读取却远少于上一次的输入时，那次请求下面出现一行：`Cache miss · hit 0% · re-read ~30k tokens ≈ $0.110 · idle 2m · provider miss, prefix kept`。命中率与状态栏的 `cache` 是同一个数；到一半或以上时，开头写 `Cache partly reused`，不写 `Cache miss`。模型声明了寿命、空闲已经超过它时，结尾改为 `cache expired, idle 12m`。漏读量是两次输入中较小的那个减去本次的缓存读取，同样要到 20,000 token 或 $0.10。空闲时长从上一次返回（或上一次刷新）算到本次发出。只要供应商报告缓存读取就适用，声不声明寿命都可以。这一行每次画对话时从会话日志算出，重新打开会话看到的是同样的行。压缩、编辑上下文、换模型或换工具之后的请求，以及没有用量的请求，没有这一行。

换模型之前，询问怎样使用新模型的那一页会写下一次请求要重读多少：`The next request re-reads ~30k tokens ≈ $0.120.`。金额按新模型的价格算，价格未知时不写。同样要到 20,000 token 或 $0.10 才出现。供应商没有报告缓存用量，或已经超过声明的寿命时，不出现。

一次请求的命中率掉到上一次的一半以下时，状态栏的 `cache` 读数写出原因，例如 `cache 3% · tools changed`。原因从会话日志推出，用检视器的词：两次请求之间的改动（`compaction`、`context edit`、`context drop`、`route selected`、`branch summary`、`model changed`、`tools changed`、`replay state changed`，消息正文开头不再相同时是 `prefix changed`）；超过声明的寿命时是 `cache expired, idle 12m`；什么都没变、供应商仍少读时是 `provider miss, prefix kept`；没有可比的上一次时是 `cause unknown`。供应商一侧的未命中不会算到 Clarook 的改动上。下一次没有掉的请求之后，原因消失。`/inspect usage` 的 **Large cache misses** 列出整个会话里这样的下降，带检视器里的请求编号和同一个原因。`Cache miss` 行、状态栏与这份清单对同一次请求总给出同一个原因。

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

`connect` 在配置里加一个名为 `llama.cpp`、带 `"router": "llama.cpp"` 的供应商。在 TUI 里，`/llama` 显示路由器当前的模型：选未加载的模型就加载，选已加载的就卸载，选 **Download model…** 搜索 Hugging Face。等路由器回应时有一行说明，按 Esc 不再等。加载或下载进行中按 Enter 或 Esc 会询问是否停止。停下或中断的下载留在列表里，标为 `incomplete`；再选它一次就接着下载。已有其他模型加载着时，Clarook 会问是否先卸载它们；它不会悄悄卸载，也从不删除模型文件。

已加载和休眠的模型以 `llama.cpp/名称` 出现在 `/model` 里。路由器开着自动加载时，未加载的模型也会出现，首次使用时加载。这份列表在会话启动、`/reload` 和每次 `/llama` 操作之后按路由器的状态重建。每个聊天模型同时作为分类器提供给脚本；路由器标明输出为 `decisions` 的决策模型只作为分类器，经 `/v1/systemone` 作答。想在别的服务上使用这个端点，把模型名列在供应商的 `decisionModels` 下。

下载由服务端自己执行，所以受限仓库需要服务端进程的环境里有 `HF_TOKEN`。搜索会使用 `HF_TOKEN` 或 Hugging Face 的令牌文件（如果有）。服务端以 `--api-key` 启动时，设置 `LLAMA_API_KEY`。
