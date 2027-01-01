# 系统提示词、技能与模板

## 技能

Skills 分类集中展示发现目录、调用模式、自动范围和加载方式。`/inspect skills` 与技能详情显示准备正文的字符数，以及描述和正文各自的 token 粗估。这些数字不含调用包装、参数和引用文件；当前实际输入在 Alt+E 查看。

技能的发现位置：用户级 `~/.clarook/skills`、`~/.agents/skills`、`~/.claude/skills`，项目根下的 `.clarook/skills` 与 `.claude/skills`。`.agents/skills` 从工作目录起逐级读到项目根，离工作目录近的同名技能优先于上级的；不在仓库里时只读工作目录。这些目录都由 `project-agents` 一个来源开关控制。技能目录里没有 `SKILL.md` 的子目录会继续往下找，每条分支到第一个 `SKILL.md` 为止，所以 `skills/group/review/SKILL.md` 也能找到；隐藏目录与 `node_modules` 不进。技能目录顶层的隐藏目录自己带 `SKILL.md` 时仍算一个技能，但不往里找。技能目录里每一层的 `.gitignore`、`.ignore`、`.fdignore` 都照读；仓库自己的 `.gitignore` 不影响技能发现。缺省情况下，系统提示词里每个技能占一行（名字、说明、路径），任务匹配时模型自己去读该技能的 `SKILL.md`；你也可以用 `/名称 你的要求` 手动调用。把 `prompt.skills.mode` 设为 `manual` 则请求里不带技能目录。技能模式、来源目录、自动范围与加载方式保存给以后准备的会话，当前正文和工具保持不变。新会话或明确的当前/默认组合重建可使用保存的设置，历史恢复沿用已记录组合。初始指令与运行技能共享一次发现结果；重启后可重新发现外部资源，但不会改写保存的指令。技能元数据不授予权限。MCP 工具与 JavaScript/TypeScript 扩展可以添加能力或替换策略。

## 模板与资源

斜杠补全、`/help` 和 Ctrl+P 显示同一组可调用名称。同名时内置命令优先于模板，模板优先于技能；被遮盖的技能仍可查看并按路径加载。

用 `/resources` 检查当前准备好的技能、模板、扩展、MCP 服务器来源、斜杠命令的采用项和已有发现诊断。保存的系统指令来源单独列出，遵循当前路线与上下文编辑；用户级指令文件归在用户标题下；来源标签不证明文件当前内容。缺少来源证据时明确显示未知。页面可滚动，只使用已有准备结果，不扫描文件、加载模块、连接服务器或调用模型，草稿和会话历史保持不变。只读历史仍能查看保存指令，并标明运行资源尚未准备。

发现诊断保留各自来源路径；技能或模板重名时直接显示选中与跳过的文件。项目模板仍优先于个人模板；项目模板无效时，正常个人模板仍可使用。诊断与可用技能、模板来自同一次准备结果。

每个目录里，Clarook 读 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD` 中第一个存在的；文件开头的 BOM 不算内容。`AGENTS.override.md` 只替换同一目录的其他文件；该目录 `AGENTS.md` 里的记忆节照读，所以 `remember` 照常生效。项目的指令文件和项目技能，只有在跟随符号链接后仍位于项目根之内时才读取。指向项目之外的链接会被跳过，被跳过的技能列在诊断里。项目的技能目录本身经这样的链接到达时，整个目录跳过。你自己用户目录里的文件不受这条限制。项目的 `AGENTS.md` 是指向项目之外的链接时，`remember` 工具不往里写。

提示词模板的描述使用 YAML 文件头，支持引号、多行文字和 UTF-8 BOM。文件头不进入展开消息，正文换行与参数替换保持原样。YAML 错误或文件头未闭合会提示并跳过该模板，其他模板仍可使用。

模板正文里，`$1` 到 `$9` 代表单个参数，`$@` 或 `$ARGUMENTS` 代表全部参数。`${1:-默认}` 是第一个参数，没有时用默认；`${@:-默认}` 是全部参数，没有时用默认。`${@:2}` 是从第二个起的全部参数，`${@:2:1}` 是从第二个起取一个。参数按空格分开，引号把一个参数括在一起。参数与默认值按原样插入，不再展开。文件头读 `description` 与 `argument-hint`。斜杠补全把 `argument-hint` 显示在说明前面，模板如此，`SKILL.md` 里声明了它的技能也如此。

Clarook 也读你的 Claude Code 文件。`~/.claude/CLAUDE.md` 排在 `~/.clarook/AGENTS.md` 之前进入指令段；两份都保留，Clarook 那份最后读。`@path` 引用行不展开，按原文保留。用 `prompt.claudeInstructions` 或 `--no-claude-instructions` 关闭。`~/.claude/commands` 与项目 `.claude/commands` 里的命令可作模板使用。子目录里的文件命名为 `目录:名`，`.claude/commands/git/fix.md` 就是 `/git:fix`。参数按 Claude Code 的写法：`$0` 是第一个参数，`$ARGUMENTS[N]` 按位置取，正文没有占位符时参数以 `ARGUMENTS:` 一行附在末尾。文件头只读 `description` 与 `argument-hint`。`` !`命令` `` 不执行，`@文件` 不附加，两者原样留在正文里，`/resources` 逐条列出。同名时 `~/.clarook/prompts` 与 `.clarook/prompts` 的模板优先。项目的 `.claude/commands` 与 `.clarook/prompts` 一样无需信任目录即可读取：命令是纯文本，只在你输入时展开，其中的 shell 行从不执行。用 `prompt.claudeCommands` 或 `--no-claude-commands` 关闭。

模板与命令目录的读取有上限。目录里的目录链接不会进入；真实位置在该目录之外的 `.md` 链接不读；超过 256 KiB 的文件跳过；跳过的项在 `/resources` 里列出。与内置命令或扩展命令同名的模板、命令或技能被它盖过，`/resources` 写明由谁生效。

## 用文件替换或追加系统提示词

把内容存为 `~/.clarook/SYSTEM.md` 可以替换内置的角色与规则，存为 `~/.clarook/APPEND_SYSTEM.md` 则追加到系统提示词。替换之后，你自己的和项目的 `AGENTS.md`、`CLAUDE.md` 指令、记忆与技能照常跟在后面发送。只想发送你的文件时，把 `prompt.sections` 设为 `env`。项目可以带自己的 `.clarook/SYSTEM.md` 和 `.clarook/APPEND_SYSTEM.md`。项目里的文件只在这个项目目录受信时使用，和项目扩展、项目包是同一个决定（见[项目信任](tools.md#项目信任)）。受信项目的文件取代你的同名文件，两者不合并。`--system-prompt` 和 `--append-system-prompt`，或 `/settings` 与配置 `defaults` 里的 `systemPromptFile`、`appendSystemPromptFile`，优先于这两处。使用 `--extension-discovery user` 或 `off` 时，未受信项目的文件直接跳过，不询问。 受信项目的文件盖过 `~/.clarook` 下的同名文件时，`/resources` 会列出生效的和被跳过的文件。

项目还可以带 `.clarook/settings.json`（一个和配置里 `defaults` 同形的对象）和 `.clarook/themes/` 目录，两者同属这一次目录审核。目录受信后，项目的设置盖过你的 `defaults`；预设和命令行参数仍然优先。项目主题可以按名字选用，同名时你自己的主题优先。值来自这个文件时，`/settings` 屏把来源写成 `project settings`。项目层只对启动 Clarook 时所在的目录生效。这个文件和你的配置里的值与命令行参数一样校验：不在可选范围内的值、JSON 类型不对的值（列表写成了字符串、开关写成了字符串）会让启动停下，并写明是哪个文件。`null` 表示这个文件不设置这一项。

## 跨会话记住事情

记忆缺省关闭。用 `--memory` 或 `prompt.memory` 打开，下次启动生效。打开后模型多一个 `remember` 工具，每次往名为 `Memory (written by agent)` 的一节里加一行带日期的记录：写进项目的 `AGENTS.md`；到处都适用的写进 `~/.clarook/AGENTS.md`。文件的其他部分保持你写的样子。新记录从下一个会话起送给模型。

`/memory` 列出和删除记录：`/memory show`、`/memory forget N`、`/memory clear`。每个文件最多 200 条、8 KB；满了之后工具报错，不会丢掉旧的。项目的 `AGENTS.md` 是指向项目之外的链接时，不往里写。
