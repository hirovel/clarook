# Clarook

**看清 agent 做了什么，决定下一步。**

Clarook 是一个围绕“看得见”来做的终端 AI agent。每一次请求、每一段上下文、循环的每一站、每一处文件改动、每一分钱，都有一个地方可以看；合适的地方还可以改。

| 想看什么 | 打开 | 能看到什么 |
|---|---|---|
| 发出了什么、收到了什么 | Ctrl+R | 每次请求的正文、响应、返回的思考内容、工具结果，以及缓存前缀是否保持 |
| 下一次请求会带什么 | Alt+E | 即将发送的上下文。可以编辑或排除其中的部分，原始历史保留 |
| 这个会话是怎么组装的 | `/pipeline` | 按执行顺序画出各站与当前读数。每一站可以选内置选项或扩展提供的件 |
| 这个会话改了什么 | `/diff` | 会话改过的每个文件（在受信的 git 仓库里也含 shell 命令改的），会话前对现在的 diff；`[` 与 `]` 逐个回合看。在受信项目里按 Tab 看 git 读出的工作树与整个分支，每个文件标出是不是本会话改的。`c` 在行上写批注，`s` 把批注放进输入框。`/files` 可恢复 |
| token 和钱花在哪里 | `/inspect usage`、`/inspect usage-all`、状态栏 | 上下文各部分的 token 与估算花费，以及每次都随请求发出却从没调用过的定义和去掉它的设置。`usage-all` 按日、模型和项目合计全部已存会话。`maxCost` 给会话设上限 |
| 提示缓存是不是凉了 | 输入框上方一行、对话里 | 请求之前：缓存可能已过期，下一次要重读多少。请求之后：一次未命中重读了多少、之前空闲了多久 |
| 做出来的东西站不站得住 | 审查卡片 | 打开 `review` 后，独立的审查者把改动跑一遍，逐条列出要求是否满足并给出证据 |
| 审查者在未提交的改动里找到什么 | `/review` | 独立的审查者读工作树的补丁和仓库的 `REVIEW.md`，读代码或跑命令确认每个缺陷，把发现列在卡片上。发现作为一条自动消息进入对话，之后可以直接让模型修 |
| 不打断工作地问一句 | `/btw` | 旁问只凭当前对话作答，答案在浮层里，不进入历史 |
| 按时间重复的工作 | `/loop` | 一段提示每隔几分钟或几小时作为完整的一轮运行；状态栏显示离下次运行还有多久，列表里有每个循环的花费。从不插进正在跑的一轮 |
| 工作是否达到了目标 | `/goal` | 每轮结束后，同一模型按对话判断你给的条件是否成立并写明理由；没成立就开下一轮。每次判断多一个请求 |

```
  Pipeline  /pipeline   [This session]  Saved defaults  Tab to switch
  ┌›Input ────────────┐   ┌ Instructions ─────┐
  │ 0 handlers        │   │ 1/1 sections      │   prepared once per session
  │ queue 0           │   │ system ~223       │
  └─────────┬─────────┘   └─────────┬─────────┘
            ↓←──────────────────────┘
  ┌ Context ──────────┐   ┌ Compaction ───────┐   ┌ Request ──────────┐   ┌ Model ────────────┐
  │ ~1.3k / 8.0k      │ → │ Structured        │ → │ 5 tools · with    │ → │ fake-agent        │
  │ built-in          │   │ summary           │   │ guidance          │   │ cache 0%          │
  │ projection        │   │ auto ~4.0k · 0x   │   │ cache short       │   │                   │
  └─────────┬─────────┘   └───────────────────┘   └───────────────────┘   └─────────┬─────────┘
            ↑                                                                       ↓
  ┌ Loop ─────────────┐ ←──────────────────────────────────────────────── ┌ Tools ────────────┐
  │ After each step · │                                                   │ One at a time     │
  │ no cap            │ → idle: the turn ends                             │ every call runs   │
  │ last turn 1 step  │                                                   │                   │
  └───────────────────┘                                                   └───────────────────┘
```

100 列终端里的 `/pipeline`。每个框显示这一站在当前会话里的状态；按 Enter 打开它的选项。终端窄于约 84 列，或高度放不下这些框时，同样的各站画成列表。

**组装自己的 agent。** 在 `/settings` 里选择模型、工具、技能和策略，应用于当前会话或保存为默认值，再把组合保存为预设。

![Clarook 组合设置：独立配置各个组件](assets/clarook-setup.png)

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

编辑文件、运行 shell 命令等工具调用不经询问，以你账户的权限直接执行；要限定 Clarook 能碰到什么，就限定它在哪里运行（见[安全](manual/zh-CN/tools.md#安全)）。

进入 Clarook 后，输入 `/help` 查看命令与快捷键，`/settings` 修改配置。

菜单用方向键选择、Enter 确认、Esc 返回。设置页的操作显示在列表下方，用 ←→ 选择。

运行 `clarook --help` 查看启动参数，`clarook --version` 打印已安装的版本。在第二个终端里运行 `clarook inspect`，跟着看正在运行的会话（见[执行任务与恢复会话](manual/zh-CN/sessions.md)）。

输入或输出不是终端时，`clarook` 跑一轮就退出，与 `clarook once` 相同：`git diff | clarook "Review this change"`，或 `clarook "Summarize this repository" > summary.txt`。管道进来的内容排在任务文字之前，属于同一条消息；没有任务文字时，管道内容就是任务。只读管道和重定向的文件。Node 程序拉起 Clarook 时（`spawnSync` 带 `input`、execa、zx）给的是套接字，Clarook 不读它，因为调用方不关的套接字会一直等下去。从 Node 调用时用 `--prompt` 传文字，或先写进文件再重定向。`clarook tui` 强制打开终端界面。

Clarook 让 Node 把编译结果存进它的编译缓存，之后启动更快。设 `NODE_DISABLE_COMPILE_CACHE=1` 可关掉，设 `NODE_COMPILE_CACHE` 可指定目录。

更新到最新发布版本，先退出 Clarook，再运行：

```sh
clarook update
```

它向 npm 查询最新稳定版，确有新版本时运行 `npm install -g clarook@版本号`，版本号就是查到的那个。`--force` 重装当前版本。`clarook update --packages` 更新全部已声明的包，`clarook update SOURCE` 更新其中一个，`clarook update --models` 立即从 models.dev 刷新模型目录，`--all` 三样都做。如果 Clarook 是用别的包管理器装的，在配置里把 `selfUpdateCommand` 设成一个 argv 数组，例如 `["mise", "use", "-g", "npm:{packageName}@{version}"]`；`{packageName}`、`{version}`、`{installSpec}` 会被替换。源码检出不能这样更新，请用 git。连不上 npm 时不做任何改动。更新成功后，`clarook update` 会打印跨过的各版本的更新日志。

Clarook 自己会发起的联网只有两处：启动时的新版本检查，和每天一次的模型目录后台刷新。新版本检查会显示手动更新命令；可在 `/settings checkUpdates` 的已保存默认值中关闭，或启动时加 `--no-check-updates`。设置 `offline`（或加 `--offline`）两处都停，改用已缓存或内置的目录。模型请求、工具以及你自己执行的命令仍会联网。`/help update` 查看更新说明。

无需全局安装时，可用 `npx clarook@latest`。

[GitHub Releases](https://github.com/hirovel/clarook/releases) 也提供预构建包：`npm install -g https://github.com/hirovel/clarook/releases/latest/download/clarook.tgz`。

从 npm 注册表安装时依赖是固定的：包里带有 `npm-shrinkwrap.json`，每个依赖（直接的和传递的）都按 Clarook 测试时的确切版本与校验值安装。`clarook update` 的安装方式相同。npm 只对注册表安装执行这个文件；按地址或从文件安装发行包时，只有直接依赖是固定的。

## 文档

每个主题一页，在 [`manual/zh-CN/`](manual/zh-CN/) 下：

- [查看与编辑上下文](manual/zh-CN/context.md)：请求检视、上下文编辑与压缩策略。
- [配置组合](manual/zh-CN/settings.md)：`/settings`、已保存的默认值与预设、工具定义与费用估算、环境变量。
- [系统提示词、技能与模板](manual/zh-CN/prompts.md)：技能的发现与加载、提示词模板、`/resources`、替换或追加系统提示词。
- [执行任务与恢复会话](manual/zh-CN/sessions.md)：会话、命名、`--continue` 与恢复、历史树、导出、会话文件、附件、执行自己的命令。
- [工具与安全](manual/zh-CN/tools.md)：内置工具、`edit` 与 `bash` 的行为、`read` 读图片、安全与项目信任、工具事件与结果钩子。
- [子代理](manual/zh-CN/subagents.md)：`task` 工具、后台任务、子会话范围与上限。
- [模型与供应商](manual/zh-CN/models.md)：供应商协议、供应商字段、本地的 OpenAI 兼容服务器、Responses 走 WebSocket、提示缓存保活、用 llama.cpp 运行本地模型。
- [MCP 服务器](manual/zh-CN/mcp.md)：工具刷新、资源、暴露方式与搜索、由扩展登记的服务器、OAuth 登录。
- [代码模式](manual/zh-CN/codemode.md)：用脚本调用工具、分类器与图像模型、脚本存储。
- [扩展](manual/zh-CN/extensions.md)：加载与发现、命令、供应商与虚拟模型、界面、输入与生命周期钩子、工具渲染、会话控制、资源发现。
- [安装包](manual/zh-CN/packages.md)：安装、更新与移除扩展、技能和模板的包。
- [终端界面](manual/zh-CN/terminal.md)：主题、动效、重画方式、Mermaid、代码高亮与链接、图片、按键、tmux 与 Windows Terminal 的终端设置、颜色深度、Windows 上的 PowerShell。
- [通过标准输入输出控制 Clarook](manual/zh-CN/rpc.md)：一次性运行的输出、JSON 汇总与退出码；从 IDE 或其他进程用 JSONL 控制一个会话。
- [嵌入式 TypeScript SDK](manual/zh-CN/sdk.md)：在应用里运行 Clarook，以及 Agent 接口迁移。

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

## 许可证

[MIT](LICENSE)

改编的摘要模板保留[第三方许可声明](THIRD_PARTY_NOTICES.md)。

曾用名 Clari。
