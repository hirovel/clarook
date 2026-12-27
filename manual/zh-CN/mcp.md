# MCP 服务器

MCP 只用完整分页结果刷新工具表。重复 cursor 或超过 100 页会使刷新失败，旧工具表保留。 共享连接的会话分别发布工具目录：本地名称冲突只保留该会话的旧目录，并在其日志记诊断，其他会话仍正常更新。关闭 stdio 连接时，即使直接服务进程已经退出，也会清理本地管道和剩余的 POSIX 进程组。

MCP 工具调用返回的图片作为有序图像块返回，字节随会话日志保存。这些图片与 `read` 读到的图片走同一道尺寸上限（见[工具调用细节](tools.md#工具调用细节)）。音频与不支持的图片格式仍保存为产物文件；复用工具调用 ID 不会替换以前保存的文件。

声明资源能力的服务器还会注册 `mcp_resource__<server>__list`、`mcp_resource__<server>__templates` 和 `mcp_resource__<server>__read`。列表每次返回一页，继续时原样传入 `nextCursor`，包括空字符串。模板描述 URI 格式，read 把具体 URI 交给该服务器读取。仅提供资源的服务器无需实现 `tools/list` 也能连接。连接时不列资源库存、不读取正文。

资源工具单独命名，例如 `mcp_resource__docs__read`。`enabledTools` 和 `disabledTools` 仍只筛远程工具原名，资源工具可用 `/tools` 或 `tools.disable` 控制。过长或特殊服务器名使用稳定编码段，三个资源操作共用该段；以 `/tools` 显示的实际名称为准。所有生成的 MCP 工具名最多 64 字符。合法短远程名称保持不变，超长名称使用原有稳定 hash 后缀。使用旧 65–128 字符生成名的工具禁用规则，需要改成 `/tools` 显示的当前名称；`enabledTools`/`disabledTools` 仍按远端原始工具名筛选。历史日志不重写，子任务身份保留首次允许名称；固定旧长名的子任务会明确报告缺失工具，不静默改变约束。

资源读取按原顺序返回文字和 PNG、JPEG、WebP、GIF 图像。其他二进制只给出 URI、MIME 与字节数描述，不声称已读取文件正文。可用的原 RPC/输出录制保留原响应，不另创建二进制产物文件。资源订阅不支持。需要 OAuth 的服务器按[用 OAuth 登录 MCP 服务器](#用-oauth-登录-mcp-服务器)登录。

MCP 服务器支持 `exposure: "direct" | "deferred" | "codemode" | "hidden"`。默认 `codemode`，已允许工具不直接声明，由脚本入口调用。`direct` 直接声明；`deferred` 由本地 `tool_search({ query, limit? })` 搜索加载，从下一次模型请求起声明，缺省最多命中 8 项。`hidden` 不声明、不发现，也不能从脚本调用。输入 schema 里有供应商不接受的参数名（字母、数字、`_`、`.`、`-` 以外的字符，或超过 64 个字符，例如 `$vectorSearch`）的工具一律不声明，因为这样一个定义会让每个请求都失败。设为 `direct` 时它退回 `codemode`，`tool_search` 也不加载它，`/mcp` 在服务器那一行后面列出它。在已有服务器声明中加入这些字段即可：

```json
{
  "exposure": "deferred",
  "toolExposure": { "health": "direct", "delete_*": "hidden" }
}
```

`toolExposure` 匹配远端原始工具名。精确项优先，其次按对象顺序取首个匹配的 `*` 模式，最后使用服务器模式；这里 `?` 是普通字符。已有远端白黑名单和用户工具开关仍先限制目录。资源三工具继承所属服务器模式。hidden 服务器可单独开放业务工具，但不会因此开放资源。脚本调用同样经过扩展提供的 `approve` 槽（如有）和子任务首轮工具白名单。

搜索用本地 BM25 匹配名称、描述、schema 字段和命名空间说明，不执行命中工具、不调用模型、不抓取远端 schema 引用。同一回答里同时搜索并猜名调用尚未声明的工具，调用会被拒绝，下一请求才可使用。`/mcp` 与 `/inspect tools` 区分当前声明、待发现和隐藏项；上下文估算只计当前声明。按需发现可能多一次模型往返，已加载定义也会继续占用上下文，不保证所有任务更快。

选择作为当前路线事实保存到原日志。重启、会话复制、文字或原生压缩均按所选路线恢复，不靠摘要或可编辑的搜索结果重建。运行中隐藏、撤下或替换服务器会移除当前选择，同名 deferred 返回后需要重新发现。恢复时到首次请求仍未出现的名称会被丢弃，迟到登记不会让它复活；仍在连接的服务器的名称保留到它就绪或失败；reload 对及时恢复的定义保留选择。子任务取得派发时已允许目录，包含已知但尚未加载的 deferred 名称，仍固定首次白名单，后续未知名称不能扩权。

用 `/settings mcp`、设置页中的 MCP 行或 Ctrl+P 修改服务器模式与 JSON `toolExposure`。修改写回原用户或项目声明，保留其他字段，从后续请求起生效。项目服务器只在目录受信时可改；不受信的目录里它们没有启用，修改会被拒绝。登录也一样：`/mcp login` 与 `clarook mcp login` 只在目录受信时才向项目服务器的地址发请求。扩展声明只读。`--mcp-exposure 'docs=deferred'` 与 `--mcp-tool-exposure 'docs={"delete_*":"hidden"}'` 在来源优先级决出服务器后覆盖字段，也适用于后来登记的服务器；运行中设置页把被参数覆盖的字段标为只读。这些字段统一登记，不额外复制进 `defaults`。

## 在 shell 里管理服务器

```sh
clarook mcp add files -- npx -y @modelcontextprotocol/server-filesystem .
clarook mcp add search --env 'BRAVE_API_KEY=${BRAVE_API_KEY}' -- npx -y @brave/brave-search-mcp-server
clarook mcp add docs --header 'Authorization: Bearer ${DOCS_TOKEN}' https://mcp.example.com/mcp
clarook mcp list
clarook mcp remove docs
```

`add` 把服务器写进配置的 `mcp.servers`。加 `--local`（`-l`）时，`add` 与 `remove` 改的是 `./.mcp.json` 的 `mcpServers`。`--` 之后全部是命令和它的参数。`--env` 用于命令，`--header` 用于 URL，多个值就重复写。单引号让 shell 不替换 `${NAME}`，文件里存的是引用，不是 key。那个文件里已有同名服务器时拒绝添加，先删掉再加。`exposure` 等其他字段在文件里写，或用 `/settings mcp` 改。`remove` 保留登录时存下的凭据，并打印删除它们的办法。

`list` 同时连接所有已配置的服务器，每个打一行：`ready` 带工具数，`failed` 带原因，或 `disabled`。它会启动服务器的命令，看完就关掉。`./.mcp.json` 里的服务器只在目录受信时才算进来，否则 stderr 有一行说明已跳过。目录没受信时，你配置里的服务器在你的主目录里启动：`npx NAME` 会优先用当前目录 `node_modules` 里的同名程序。会话在会话目录里启动它们，所以在不了解的目录里，给写成 `npx` 的服务器设 `cwd`。没有服务器失败时退出码是 0，有失败是 1，用法不对是 2。

## 接入网页搜索

Clarook 有 `fetch` 读取已知地址，没有内置搜索。要让模型搜索网页，声明一个搜索 MCP 服务器。Brave 发布了一个走 stdio 的服务器：到 Brave Search 申请 key，在环境里设好 `BRAVE_API_KEY`，再把下面这段加进 `config.json`：

```json
{
  "mcp": {
    "servers": {
      "search": {
        "command": "npx",
        "args": ["-y", "@brave/brave-search-mcp-server", "--transport", "stdio"],
        "env": { "BRAVE_API_KEY": "${BRAVE_API_KEY}" },
        "enabledTools": ["brave_web_search"]
      }
    }
  }
}
```

`${BRAVE_API_KEY}` 在服务器启动时从环境读取，key 不写进文件。`enabledTools` 只保留网页搜索这一个工具。默认的 `codemode` 暴露方式下，工具通过脚本工具调用，不增加工具定义；设 `"exposure": "direct"` 则直接声明给模型。其他搜索服务器同理：stdio 服务器写 `command`、`args`、`env`；托管的写 `url`，需要 key 时加 `headers`。重定向只在同一地址内跟随，或同一主机从 `http` 换到 `https`；重定向到别的地址时连接失败，原因里写明那个地址，不向它发送任何内容。`/mcp` 显示服务器是否连上以及它提供哪些工具。

## 启动服务器

所有启用的服务器同时在后台连接，会话立即开始。谁等谁：

- 第一次请求最多等 10 秒，只等有 `direct` 工具的服务器，以及恢复的会话里先前已加载过工具的服务器。状态行显示 `Connecting MCP server NAME`，Esc 可中断。更慢的服务器，工具从它就绪后的下一次请求起可用。
- codemode 脚本只等它用到的服务器，最多一分钟：正文里出现其工具名的；查找工具时（`searchTools`、`ALL_TOOLS`、`describeTool`、`describeNamespace`），等引号里写了名字的，一个都没写就等全部。运行时才拼出工具名的脚本识别不到，报错里会列出仍在连接和连接失败的服务器。
- `tool_search` 等全部服务器，最多一分钟，并列出缺少的。
- 写了 `"required": true` 的服务器总会等，它失败时会话不能开始。

是否声明 `codemode` 与 `tool_search` 由配置决定，不看哪些服务器已连上；因此没有 `direct` 工具的服务器就绪时，提示词开头不变。`clarook once` 在 stderr 上列出连接失败的、以及运行结束时仍在连接的服务器。子代理的工具表在启动时定下，所以它先等自己的服务器。`/tools only NAME...` 对还在连接的服务器也有效：它们的其他工具到了就关掉，这些服务器的工具现在就能点名。

服务器一时不可用时不需要 `/reload`。用地址的服务器启动时连不上，或回 408、429、5xx，Clarook 在下一次运行开始时再试；用命令的服务器中途退出，也在下一次运行开始时重启。再试失败，或重启后又退出，之后依次隔 30 秒、1、2、4 分钟，最长 5 分钟；只在运行开始时尝试。运行最多为此等 3 秒，更慢的服务器，工具从它就绪后的下一次请求起可用。用地址的服务器不再认得会话时（例如它重启过），Clarook 新开会话，把被拒的请求重发一次，并更新工具表。对这次请求本身的错误答复照实报出，提到会话也不重发。答案没到连接就断开的调用立刻失败，标为结果未知，不会重发；服务器前面的网关用自己的错误页结束的调用也一样。

服务器失败时，原因是一行，最多 300 个字符。它会显示出来、存进会话；脚本或 `tool_search` 用到这台服务器时，也会发给模型。其中的配置值换成 `[redacted]`：`env` 与 `headers`、登录令牌、地址里的用户名、口令和查询值，以及参数里的凭据：`--api-key`、`TOKEN=` 这类选项或名字后面的值，带口令的地址，没有分隔符的字母数字长串。三个字符以内的值不换；`env`、`headers` 与查询串里的小写普通单词和本机上存在的文件路径，名字不像密钥时也不换。工具调用或资源读取失败时，报错里的这些值同样换掉，其余原文保留。服务器自己写的 stderr 与原始 RPC 记录按原文存在会话文件里。

项目 `.mcp.json` 随[项目信任](tools.md#项目信任)加载，与 `.clarook` 扩展是同一个决定：`--trust`、`--no-trust`、记住的目录或 `projectTrust` 设置。`ask` 时，**Project extensions** 审核页按文件原文列出每个服务器的 `command`、`args`、`cwd`、`url`、`env` 和 `headers`，所以 `${AWS_SECRET_ACCESS_KEY}` 这样的引用在你批准之前就看得到：连接时它会被换成你环境里的值，交给命令或发给远端服务器。文件里的控制字符显示为转义。会话按审核时显示的那份文件连接。一次性、JSON 和 RPC 运行跳过不受信目录的服务器，继续运行。信任按目录记住，不按文件版本：信任一个目录之后，再改它的 `.mcp.json` 不会重新审核，直接按新内容连接。

## 由扩展登记服务器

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

已获准运行的扩展可以派生 MCP 进程或网络连接，不再逐份审核动态配置。登记只属于本 runtime，重启或 reload 由扩展重新登记，不把连接定义或凭据写入会话日志。文件与扩展登记使用相同的曝光规则。`/mcp login` 登录不了扩展登记的服务器；它只找你的配置或受信项目的 `.mcp.json` 里声明的服务器。

替换或撤回服务器会立即停用旧入口。捕获了旧工具但尚未发出的调用明确失败；已发送的调用保留原连接，仍有持有者时可以完成。最后一个引用关闭时，工具结果可能为 unknown，不改投新地址或自动重跑。打开中的准备会取消，迟到结果丢弃。运行期新连接失败显示 Failed，不恢复旧地址；准备阶段 `required` 服务器失败（包括工具名冲突）仍拒绝候选；其他服务器显示 Failed。

子任务先取得直接父 scope 的登记快照，再执行自身扩展工厂，之后各自修改。每次动态工具视图都与首次允许名称取交集，续聊和嵌套同样有效。reload 保持整棵当前任务树空闲，先准备候选；失败保旧，成功后旧登记入口失活，其他存活会话保自己的资源。清理失败会保留连接 owner，允许明确重试。

## 用 OAuth 登录 MCP 服务器

使用 OAuth 的远端 MCP 服务器不需要在配置里写凭据，只声明地址即可，例如 `"mcp": { "servers": { "docs": { "url": "https://mcp.example.com/mcp" } } }`。这类服务器拒绝请求时，报错里会给出要执行的命令：TUI 里的 `/mcp login docs`，或 shell 里的 `clarook mcp login docs`。Clarook 会显示授权页地址并尝试打开，然后在 `http://127.0.0.1:<端口>/callback` 等待批准。浏览器在另一台机器上时，把跳转后的地址交回来：用 `clarook mcp login` 时粘贴回终端，在 TUI 里执行 `/mcp login docs 地址`。`/mcp logout docs` 或 `clarook mcp logout docs` 删除已保存的凭据。 `/mcp login` 登录成功后，会直接重开此前因缺少凭据而连接失败的那一台服务器，它的工具无需 `/reload` 即可使用，其他服务器与扩展不受影响。运行进行中时不动连接。已连接的服务器保留原连接，下一次请求起使用新凭据。 等待登录的服务器，在别处完成 `clarook mcp login NAME` 后，下一次运行开始时也会自动重连。

Clarook 通过 MCP 服务器的受保护资源元数据找到授权服务器。元数据里的 `resource` 必须说的是配置的这台服务器：协议、主机和端口相同，路径与配置的相同或是它的上级。不符时拒绝登录，因为那个令牌属于别的服务。授权服务器允许注册时，把自己注册为公开客户端；使用带 PKCE 的授权码流程。授权服务器元数据里的签发者必须是要找的那个；只有写成 `{tenantid}` 的租户一段可以不同，Microsoft Entra 的多租户登录是这样写的。访问令牌在快到期时刷新，被服务器拒绝时也刷新一次。多个 Clarook 进程轮流刷新，每个刷新令牌只用一次。授权服务器明确说登录已失效（`invalid_grant`），或服务器要求额外权限时，工具会提示需要登录。因为别的原因刷新失败时（例如对方故障），这次调用报出原因，保存的登录留着。配置里的 `headers` 也随登录请求发给协议、主机和端口都相同的地址，供网关后面的服务器使用；不发给别的地址。令牌保存在 `~/.clarook/mcp-auth.json`，只有你本人可读，按服务器名和地址归属，不写入会话日志。配置里为服务器写了 `Authorization` 头时不使用 OAuth。

服务器条目上可选的 `oauth` 字段：`clientId` 与 `clientSecret` 用于你自己登记的客户端（`clientSecret` 可以写 `${环境变量}`），`clientName` 用另一个名字注册（默认 `clarook`），`callbackPort` 固定回调端口，`scope` 用于服务器没有公布范围的情况，`authServerMetadataUrl` 在发现到错误的授权服务器时直接指定元数据文档。授权与令牌端点必须使用 HTTPS，本机地址除外。
