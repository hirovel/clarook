# Clarook

**看清上下文，决定下一步。**

Clarook 是一个终端 AI agent，让你查看 API 来回内容、编辑上下文，并配置 agent 的工作方式。

- **看清模型看到什么。** 按 Ctrl+R 查看请求正文、响应、返回的思考内容和工具结果。
- **决定下一次发送什么。** 按 Ctrl+E 编辑或排除下一次请求的上下文，保留原始历史。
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

编辑文件、运行 shell 命令等工具调用不经询问，以你账户的权限直接执行；要限定 Clarook 能碰到什么，就限定它在哪里运行（见[安全](manual/zh-CN/tools.md#安全)）。

Ctrl+R 查看每次请求实际发出和收到的内容。Ctrl+E 查看下一次请求的当前上下文，并可编辑或排除其中的部分。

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

## 文档

每个主题一页，在 [`manual/zh-CN/`](manual/zh-CN/) 下：

- [查看与编辑上下文](manual/zh-CN/context.md)：请求检视、上下文编辑与压缩策略。
- [配置组合](manual/zh-CN/settings.md)：`/settings`、已保存的默认值与预设、工具定义与费用估算。
- [系统提示词、技能与模板](manual/zh-CN/prompts.md)：技能的发现与加载、提示词模板、`/resources`、替换或追加系统提示词。
- [执行任务与恢复会话](manual/zh-CN/sessions.md)：会话、命名、恢复与历史树、导出、会话文件、附件、执行自己的命令。
- [工具与安全](manual/zh-CN/tools.md)：内置工具、`edit` 与 `bash` 的行为、安全与项目信任、工具事件与结果钩子。
- [子代理](manual/zh-CN/subagents.md)：`task` 工具、后台任务、子会话范围与上限。
- [模型与供应商](manual/zh-CN/models.md)：供应商协议、Responses 走 WebSocket、提示缓存保活、用 llama.cpp 运行本地模型。
- [MCP 服务器](manual/zh-CN/mcp.md)：工具刷新、资源、暴露方式与搜索、由扩展登记的服务器、OAuth 登录。
- [代码模式](manual/zh-CN/codemode.md)：用脚本调用工具、分类器与图像模型、脚本存储。
- [扩展](manual/zh-CN/extensions.md)：加载与发现、命令、供应商与虚拟模型、界面、输入与生命周期钩子、工具渲染、会话控制、资源发现。
- [安装包](manual/zh-CN/packages.md)：安装、更新与移除扩展、技能和模板的包。
- [终端界面](manual/zh-CN/terminal.md)：主题、动效、重画方式、Mermaid、图片、按键、Windows 上的 PowerShell。
- [通过标准输入输出控制 Clarook](manual/zh-CN/rpc.md)：从 IDE 或其他进程用 JSONL 控制一个会话。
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

在源码目录用真实 API 比较配置：

```sh
pnpm evaluate validate evals/tool-descriptions.json
pnpm evaluate run evals/tool-descriptions.json .preview/evaluations/run-01
```

实验文件设置模型、基线、候选、任务与重复次数。结果包含独立产物验收、会话记录、CSV 和 HTML 报告。`pnpm evaluate report <结果目录>` 不调用 API，只重建报告。每轮使用新输出目录。结论限定于测试的模型和任务，不自动采用配置。

## 许可证

[MIT](LICENSE)

改编的摘要模板保留[第三方许可声明](THIRD_PARTY_NOTICES.md)。

曾用名 Clari。
