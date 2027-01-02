# 工具与安全

内置五个工具：`read`、`write`、`edit`、`bash`、`fetch`，分别读、写、改文件，执行命令，读取网页。模型用 `bash` 搜索。还有几个工具缺省关闭，在 `/settings` 里打开：`searchTools` 加上 `grep` 与 `glob`（自带 ripgrep，适合没装 `rg` 或关掉了 `bash` 的环境），`plan` 加上一份可见的清单，`subagent` 加上 `task`（见[子 agent](subagents.md)），`prompt.memory` 加上 `remember`，`powershell` 在 Windows 上加上同名工具。Agent 持续调用工具，直到模型结束回复。全屏模式中，PgUp/PgDn 翻阅正文；Shift+PgUp/PgDn 选择请求，输入为空时按 Enter 折叠或展开。Esc 先关闭视图或返回实时位置，再中断正在运行的当前轮。`/session` 新建、恢复、浏览路线和复制会话。在恢复列表输入文字，按原始用户及助手正文、名称、模型、目录或路径搜索全部已保存会话。历史、API 正文及原始工具输出保存在本地。

## 安全

Clarook 以你账户的权限执行每个工具调用，事先不询问。`bash` 命令能读、改、删你的用户能碰到的任何东西，也能访问本机能访问的任何网络。Clarook 没有沙箱，也没有危险命令表；提示词不能让模型可靠到足以替代沙箱。要限定 agent 能碰什么，就限定它在哪里运行：

- 放进[容器](#在容器里运行)、虚拟机，或只能看到项目的专用用户下运行。把 `CLAROOK_HOME` 指到那个环境里的目录，配置与登录信息留在那里，看不到你真实的主目录。
- 给它只够完成任务的凭据：只能推送一个仓库的令牌，只读不删的云端角色。
- 项目放在版本控制下。`/files` 能恢复 `write` 和 `edit` 改过的文件；在受信的 git 仓库里，shell 命令改过的文件大多也能恢复（见[会话](sessions.md)）。命令做的其他事撤销不了。

### 在容器里运行

这个做法用不需要 root 的 Podman。agent 看得到项目目录和它自己的数据，看不到你主目录里的其他内容。把下面的内容存成 `Containerfile`，项目需要的工具加在 `apt-get install` 那一行：

```dockerfile
FROM docker.io/library/node:22-trixie-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g clarook
ENV CLAROOK_HOME=/clarook
ENTRYPOINT ["clarook"]
```

镜像构建一次即可。要换成更新的 Clarook，加上 `--no-cache` 再构建一次：

```bash
podman build -t clarook - < Containerfile
```

然后在项目目录里启动。不要在主目录里启动，因为容器拿到的就是当前目录。第一行读入 key，不显示出来：

```bash
read -rs DEEPSEEK_API_KEY && export DEEPSEEK_API_KEY
podman run --rm -it --init \
  -v "$PWD:$PWD:Z" -w "$PWD" \
  -v "clarook-$(basename "$PWD"):/clarook" \
  -e DEEPSEEK_API_KEY \
  clarook
```

- **项目。** 目录在容器里的路径不变。agent 在里面的改动就是对你真实文件的改动。其中有些文件之后会在你的机器上运行：git 钩子与 `.git/config`、包脚本、构建文件。在容器外运行 git 或脚本之前，先看一遍改动。`:Z` 让容器在开启 SELinux 的系统（例如 Fedora）上也能使用这个目录。
- **key。** `-e` 后面只写名字，值取自你的 shell。key 不在镜像里，也不在进程列表里。换别的供应商就用它的变量，例如 `ANTHROPIC_API_KEY`。也可以去掉与 key 有关的两行，改用 `/login`，key 会存在卷里。两种方式下，agent 运行的命令都读得到 key，所以用一个有额度上限的 key。
- **会话。** 配置、登录信息、会话和个人扩展都在一个卷里，不在你的主目录里。卷以项目目录命名。每个项目用自己的卷，因为 agent 能写这个卷：共用一个卷时，一个项目里留下的扩展会在下一个项目里运行。两个目录同名时会共用一个卷，需要分开就改名字。会话在 `/clarook/sessions` 下。容器删除后它们还在。目录名为 `app` 时，`podman volume export clarook-app -o clarook-app.tar` 把它们复制出来，`podman volume rm clarook-app` 删除它们。
- **`--init`。** 先起一个小进程，转发停止信号，并清理已结束的后台命令。
- **网络。** 容器需要网络才能连到供应商。agent 的命令也能使用同一个网络，包括你局域网里的其他机器。

参数写在末尾，例如把最后一行换成 `clarook once "Run the tests"`。rootless 模式的 Docker 接受同样的选项。如果 Docker 守护进程以 root 运行，agent 写的文件归 root 所有，git 也会拒绝这个目录，所以那种情况不要原样照用。

### 项目信任

一个目录可以自带代码与指令：`.clarook` 扩展、`.clarook/packages.json` 声明的包、`.clarook/SYSTEM.md` 与 `APPEND_SYSTEM.md`、`.clarook/settings.json`、`.clarook/themes`，以及项目 `.mcp.json` 里的 MCP 服务器。目录受信时它们才加载。Clarook 按这个顺序决定：

1. 命令行的 `--trust` 或 `--no-trust` 决定本次运行，不保存。`--trust` 指的是启动时所在的目录：会话中换到别的目录，那个目录按第 2、3 步决定。`--no-trust` 对本次运行里的每个目录都生效。
2. 以前信任过的目录直接加载。在界面里选 **Trust and remember** 会把目录的真实路径存进配置的 `projectExtensionTrust`。
3. 其余由 `projectTrust` 设置决定：`ask`（默认）、`always` 或 `never`。

`ask` 时，界面列出这个目录要加载的东西，问 **Load project extensions?**。批准后项目的扩展、设置、主题和 MCP 服务器立即生效，新会话和续接的会话都一样。之后要信任这个目录，用 `/trust`：不退出会话就打开同一份审核，效果相同。你查看期间清单变了，会按新清单再审一次。模型运行时不能用。一次性、JSON 和 RPC 运行没有人可问，跳过项目资源，并在 stderr 打一行，写明目录和放行的办法。`projectTrust` 在你的配置、预设里设，或用 `--project-trust`；项目自己的 `settings.json` 设不了它。信任只覆盖目录本身，不延及子目录。受信项目 `settings.json` 里的值只在加载这个项目时生效，不随会话保存：用 `--no-trust` 恢复会话，或撤销信任之后再恢复，用的是你自己的设置。`.mcp.json` 由同一个决定管：审核列出每个服务器的命令和参数，跳过或不受信的目录一个也不启动。记住的信任按目录保存，不按文件版本，之后改 `.mcp.json` 或扩展不会再问（见 [MCP](mcp.md)）。仓库根受信时，`/diff` 的 **Working tree** 页、`/review` 和 `--worktree` 可以在那里运行 git（见[在工作树里开会话](sessions.md#在工作树里开会话)）。除了这几处，Clarook 自己不在项目里运行 git；模型通过 shell 工具运行的 git 命令是模型自己的（见[会话](sessions.md)）。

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

也可以用 `--after-edit 'ruff check {file}'` 启动。每次 `write` 或 `edit` 成功后，Clarook 在会话目录里运行这条命令；`{file}` 会换成刚改动的文件路径，已经按 shell 的规则加好引号，写的时候不要再自己加引号。命令以 0 退出时，工具结果和不设这一项时完全相同。命令失败时，改动仍然保留，输出的前 2,000 个字符附在工具结果后面，模型在下一步就能看到问题，而不是几步之后才发现。检视器里看到的就是模型收到的结果。

这条命令来自你的设置，和你自己敲的命令一样运行。项目只能通过 `.clarook/settings.json` 设置它，而那需要上文说的项目信任。命令要快：每次编辑运行一次，模型会等它。管道的退出码是最后一条命令的，所以 `tsc | head` 永远不会失败；不要自己截断输出，Clarook 会截。

## 限制命令输出

`bash`、`powershell` 和 `!` 命令输出很长时，模型拿到的是末尾部分：最多 2,000 行、50 KiB。结果里写明显示了哪一段，并给出保存全文的文件路径，模型可以去里面查其余内容。用 `shellOutput` 改这个 50 KiB，范围 1 到 256：

```json
{ "defaults": { "shellOutput": 16 } }
```

也可以用 `--shell-output 16` 启动。模型读到的工具描述写的是你设的上限。配置里的新值用于之后新开的会话；在界面里恢复的会话沿用它自己的上限。要改它，恢复时写上参数：`clarook -c --shell-output 8`。会话之后一直用新上限，恢复后的第一次请求用不上之前的提示词缓存。

输出留在对话里，每次请求都会再发一遍，所以上限调低能减少长会话的输入 token。代价是模型可能要多走一步去文件里查。`/inspect usage` 会估算当前会话在 16 和 8 KiB 下能少用多少输入。这个上限不管 `read`、`afterEdit` 检查，也不管代码模式的脚本拿到的输出。

## 工具调用细节

内置 `edit` 接收 `path` 和非空 `edits` 数组，每项包含 `oldText`、`newText` 及可选的 `replaceAll`。每项都匹配同一份原文件；匹配失败、多义或重叠时整组不写。默认要求唯一命中，该项显式设置 `replaceAll: true` 才全量替换。全部检查通过后统一写入。校验前把三种常见形状整理成 `edits` 数组：`edits` 发成 JSON 字符串、用单个对象代替数组、把一项替换平铺在顶层（`oldText`、`newText`，可带 `replaceAll`）。其他形状仍被拒绝。会话保留模型发来的原样参数。工具预览逐项显示请求的替换与范围，历史参数仍可阅读。`edit` 把文件里的换行都当作 LF 来匹配，所以从 `read` 结果抄来的 `oldText` 在 CRLF 与 LF 混用的文件里也能匹配。替换范围以外的行保留各自的换行，新文字用替换起点所在行的换行，开头的 BOM 保持不动。

路径按原写法不存在时，`read` 与 `edit` 会试 macOS 给文件名的写法：截图名里 AM、PM 前的窄不换行空格，分解形式的重音字母，以及弯撇号。其中一个存在时，工具就用那个文件，结果开头一行写出磁盘上的文件名。`write` 只按原写法写：它不看旧内容就整份替换，所以不去找名字相近的另一个文件。

内置 `write` 整份替换文件，所以写之前先核对文件是否还是模型上次看到的样子。模型在本会话里读过或写过这个文件、之后它在磁盘上变了（你在编辑器里保存过，或某条 shell 命令改写了它），`write` 就不覆盖：结果是一条错误，说明文件变了、请重读。重新 `read` 之后再写就能成功。文件是被删掉的话，第一次 `write` 被拦一次并说明，再写一次就新建。本会话里没读过的文件照旧直接写；恢复会话后这份记录从空开始。`edit` 没有这道检查，它本来就要求 `oldText` 与当前文件匹配。被覆盖的文件仍可以用 `/files` 找回。

写到一半失败时（例如磁盘满），`write`、`edit` 和 `/files` 会把改前的内容写回；原本不存在的文件，删掉写了一半的那份。超过 20 MiB 的文件写不回来。`write` 或 `edit` 正在为 `/files` 保存改前内容时，文件在磁盘上又被改了，就不写，那次改动留着。写不回时，报错会说明文件已不完整，这次改动会列在 `/files` 里。

内置 `bash` 每次从其配置的工作目录开始。`cd` 只影响本次调用；在其他目录执行时写成 `cd 路径 && 命令`。目录变化不延续到后续调用。工作目录已经不存在时，`bash` 直接说明，不运行命令。启动后台进程的命令（例如 `npm run dev &`）在 shell 退出、输出静默 100 毫秒后返回。后台进程一直在输出时，调用一直读到输出静默，或到超时连同整个进程组一起停掉。调用返回时 Clarook 不停掉后台进程，退出时也不停。在 Linux 与 macOS 的 TUI 里，`/tasks` 列出它并可以停掉，退出时仍在跑的各写一行；见[后台进程](subagents.md#后台进程)。其他情况用 `kill PID` 或 `pkill -f 'npm run dev'` 停。调用返回时它还占着这次调用的输出，结果末尾有一行说明。之后 Clarook 继续读这份输出并丢弃，所以会话期间它照常工作。丢满 64 MiB 后或 Clarook 退出后没人再读，它下一次往这里写时，多数程序会就此结束。输出重定向到文件的后台进程不受影响，Clarook 退出后继续运行：`npm run dev > dev.log 2>&1 &`。Esc 和超时只在调用还在运行时停掉进程组。 `bash` 或 `powershell` 运行期间，TUI 在调用行下显示输出的最后 5 行，最多每 100 毫秒刷新一次，结果到达后由正式结果替换。交给模型的结果里，同一行或不超过 24 行的同一段连续重复三次以上时只显示一次，后面跟一行 `[previous N lines repeated M more times]`。随会话保存的完整输出不变。长命令的全文因为临时目录不可写或已满而存不下时，命令照常跑完，结果保留输出的最后一段，并说明全文为什么没有。

`approve` 槽看到的是实际执行参数，先完成适用的本地校验与标量类型转换。本地校验判定无效的参数直接返回工具错误，不经过这个槽；模型原始参数仍保存在历史中。OpenAI 兼容流在 `[DONE]` 结束读取，无需等待 HTTP 连接关闭，并保留此前收到的用量信息。读到 `[DONE]` 却没有结束原因的流按正常结束处理，完整的工具调用照常执行；没到 `[DONE]` 就断开的流会重试，其中的工具调用都不执行。

模型生成工具调用时，界面显示各工具名和已收到的参数字节数。重试、取消或失败会撤下未完成的工具预览。执行采用完整响应，仍须通过校验与 `approve` 槽（如有）。Provider 与 Agent 集成统一使用 `onStream` 接收文本、思考、工具参数增量和尝试生命周期；原 `onDelta`、`onReasoning` 回调已删除。增量仅供临时展示，不保存为会话事实。

扩展可以记录旁支事件，原请求捕获的输入与 HTTP 正文仍关联原请求。主会话与子任务的实时对话均按已提交事件顺序显示，包括同步观察者追加的内容；重新打开主会话也使用同一顺序。

扩展通过 `slots.beforeToolCall` 在 `approve` 槽之前显式返回 `{ args: replacement }` 替换参数，不返回则保留准备值。替换值按现有 JSON 参数规则重新校验和转换；无效替换或准备错误作为工具错误返回，不执行。`approve` 槽读取固定的最终快照，执行器拿独立副本。历史和后续模型输入中的原始调用保持不变。

每个通过校验的调用都把最终参数记为 `tool/arguments` 事件，绑定原助手事件和调用 ID。检视器并列显示 **Model arguments** 与 **Prepared arguments**，拒绝的调用和缺少正文附件的恢复会话也可查看。准备记录不证明执行。录制开始事件引用参数事实，不重复整份参数。前置函数沿用现有槽替换规则；工厂创建的子任务使用自身实例，静态 SDK 工具数组保留父槽继承。

执行器返回或抛错后，`tool/executed` 立即记录执行结果，未开启 Recording 的 SDK 会话也一样；它替代原录制完成事件。检视器分别显示 **Execution result**、原始输出字节 **Original output** 和 **Result for model**。最终 `tool/result` 引用执行事实，只有最终结果进入模型输入。执行前被拒绝的调用没有执行事实。已保存执行结果但缺少最终模型结果时仍保持未完成，恢复不重跑工具、不自动回填原结果。纯内存 SDK 须由宿主保存事件日志，才能在退出后恢复。

工具 `execute` 统一返回 `ToolResult`：有序 `content` 文字/图片块、可选运行期 `structuredContent`、原执行界面 `details` 和 `isError`。文字工具使用 `src/tool-result.ts` 的 `textResult(text)`，旧字符串返回接口已移除。`read` 在原有 20 MiB 整读预算内把 PNG、JPEG、GIF、WebP、BMP 文件作为图片块返回，图片不接受按行参数。不超过 2000×2000 像素、base64 不超过 4.5 MB 的图片原样发送；EXIF 写明像素是转着存的除外：模型收不到 EXIF，所以先转正再重新编码。更大的按比例缩到上限以内，重新编码成 PNG 或 JPEG；BMP 转成 PNG。这时结果多一行，写明原尺寸与新尺寸、发送的格式与字节数，以及把坐标换算回原图的倍数。需要这一步的图片解不开时，结果用一行说明，不发送图片。文件头声明超过 5000 万像素的图片同样处理：解码要占几百兆内存，所以不解码。缩放很大的图片（例如 8000×6000 像素）要几秒钟。它在单独的线程里做，一次一张，界面照常响应；按 Esc 停下：工具结果会写明图片没有发送，正在发送的消息留在输入框里。用 `@文件`、粘贴路径或剪贴板附上的图片走同一步。`@文件` 的图片把同一行加进你的消息；粘贴的图片只在对话里显示这一行。其他工具返回的图片（例如 MCP 与扩展工具）在结果定稿时、扩展结果钩子之后也走这一步；缩放过的图片后面跟同一行。这类图片处理不了时原样保留，除非供应商一定会拒收（字节不是图片、超过 5000 万像素或超过字节上限），这时换成一行原因。通过 RPC 或由扩展发出的用户消息里的图片在输入处理器之后走这一步：这一行或图片被去掉的原因加进消息。原执行与最终模型结果都可保存内嵌图片；`details` 随原执行保存供检查，`structuredContent` 不另存原生事件。原始实录沿用现有采集规则。

扩展通过 `slots.afterToolCall` 为已知执行结果返回 `{ content?, structuredContent?, isError? }`，不返回则保持原值。回调观察不可变的原始模型调用、准备好的参数和执行结果，可替换给模型的全部有序图文、配套程序 JSON 与错误标记。替换正文却未提供新 `structuredContent` 时，丢弃旧程序值。耗时、outcome 和历史引用保持不变。unknown 与没有实际执行的调用跳过回调。后处理报错时，模型收到明确的后处理错误，原执行状态仍保留。取消会结束本地等待、记录后处理已中断应答并丢弃迟到替换值；扩展代码仍须响应 signal 才能停止。前后置函数采用相同的子实例归属规则，后处理按调用顺序运行，再追加既有结果附注。
