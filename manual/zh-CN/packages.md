# 安装包

包把扩展、技能和提示词模板打成一个单元，可以整体安装、更新和移除。

```bash
clarook packages install npm:@example/tools@1.0.0
clarook packages install git:github.com/example/tools@v1
clarook packages install ./local-package
clarook packages list
clarook packages update
clarook packages remove npm:@example/tools
```

已安装的包记在配置的 `packages` 里，下次会话启动时加载。包就是普通目录或 npm 包。没有清单时，Clarook 加载 `extensions/`（代码文件与 `名称/index.*`）、`skills/` 和 `prompts/`。要指定别的路径，在 `package.json` 里加 `clarook` 键；条目相对包根，支持 `*`、`**`、`?` 和 `!排除`；`./a`、`a/`、`a//b` 按 `a`、`a/b` 算：

```json
{ "name": "my-tools", "clarook": { "extensions": ["./src/extension.mjs"], "prompts": ["./docs/prompts/*.md"] } }
```

扩展条目可以是 `.ts` 文件，从 npm 安装的包也一样；它在加载时编译（见[扩展](extensions.md)）。

只想加载包的一部分时，在配置里用对象形式。省略某类表示全部加载，`[]` 表示不加载，模式表示只保留匹配项，`!模式` 排除，`+路径` 与 `-路径` 精确增减。不带通配符的名字也匹配它下面的一切，`skills/review` 就是那个技能。包声明的是整个目录时，筛选同样按里面的单个文件和单个技能算；它只能收窄包自己声明的内容。

```json
{ "packages": [{ "source": "npm:@example/tools", "skills": [], "prompts": ["prompts/checklist.md"] }] }
```

包的身份取 npm 包名、去掉 ref 的 git 地址或本地绝对路径，同一个包不会加载两次。精确的 npm 版本以及 git 标签或提交是固定的：`update` 不动它们，只推进分支和版本范围。本地包原地使用，不复制。取 git 包时不会在终端上要用户名或口令：git 带 `GIT_TERMINAL_PROMPT=0` 运行，ssh 用批处理模式，除非你自己设了 `GIT_SSH_COMMAND`。私有仓库请用 git 凭据助手或 ssh agent。

包可以运行扩展代码，安装前请先审阅。npm 安装带 `--ignore-scripts`，包里的代码只在作为扩展被加载时运行。Clarook 启动时从不下载：已声明但未安装的包会被跳过，并给出安装命令。

想让同一个项目里的人共用一组包，加 `--local`（`-l`）：`clarook packages install --local SOURCE` 把声明写进 `./.clarook/packages.json`，本地路径存成相对项目的写法。项目包只在项目目录受信之后加载，和 `.clarook/extensions` 是同一个决定（见[工具](tools.md)的 Safety 一节）：界面里的审核、`--trust`，或把 `projectTrust` 设为 `always`。无界面运行遇到未受信的项目会跳过它们并说明。你的配置和项目声明了同一个包时，用项目那条。目录受信之前，`clarook packages update` 不处理项目包。移除一处声明时，只要另一处还声明着，已安装的文件就保留。包也可以带主题：放在包的 `themes/` 目录里、或在 `package.json` 的 `clarook.themes` 下列出的 JSON 色板，可以像你自己的主题一样按名字选用。`~/.clarook/themes` 里同名的主题优先。项目声明的包带来的主题不提供，因为选主题发生在项目审核之前。

想先试用一个包而不声明它，把来源交给 `--extension`：`clarook --extension npm:NAME` 或 `clarook --extension git:HOST/OWNER/REPO@REF`。包放在 `~/.clarook/tmp` 下，不写进你的配置。每次启动和 `/reload` 都会对照来源；写了确切版本的 npm 包、已经停在所写提交上的 git 包不再检查。加了 `--offline` 或检查失败时，使用缓存的那份。这样试用的包优先于同一身份的已声明包。

`clarook packages update` 把一个包升到更高的 `version` 之后，会打印它 `CHANGELOG.md` 里新旧版本之间的各节。标题写成 `## [1.2.0]` 或 `## 1.2.0 - 2026-01-01`。在包的 `package.json` 里设 `clarook.changelogPath` 可以改读别的文件，设为 `""` 则不打印。
