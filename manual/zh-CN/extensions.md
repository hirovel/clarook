# 扩展

## 加载扩展与添加命令

用 `--extension ./release.mjs` 加载 JavaScript 或 TypeScript 扩展。每次启动都要加载的模块，把路径列在 `/settings` 的 `extensions` 里；给了 `--extension` 时以它为准，不用这份列表。除工具与槽外，扩展可以返回 `commands`，在 `/help`、斜杠补全和 Ctrl+P 中显示。命令在空闲时调用 `handler(args, { cwd, log, hasUI, ui })`；参数是普通文字，不自动展开附件、模板或 shell。名称是无空白、斜杠或控制符的单个 token。与内置命令、模板、技能或其他扩展重名会报错，并显示双方来源。

TypeScript 扩展（`.ts`、`.mts`、`.cts`）在加载时编译，完整的语法都能用：enum、namespace、构造参数属性，相对导入可以不写扩展名，也可以写成 `.js`。JavaScript 扩展（`.js`、`.mjs`）由 Node 原样导入。一次运行里第一个 TypeScript 扩展会加载编译器，约需 140 毫秒；之后每个文件多几毫秒。编译结果不缓存到磁盘。

TypeScript 扩展可以按包名导入 Clarook，拿到的是正在运行的那一份：`import { EventLog } from "clarook";` 或 `import { commandContext } from "clarook/dist/cli/extensions.js";`。其余可用的名字是 `clarook/dist/src/agent.js`、`clarook/dist/src/log.js`、`clarook/dist/src/model.js`、`clarook/dist/src/subagent.js`。描述工具参数用的 `@sinclair/typebox` 也指向正在运行的那一份。JavaScript 扩展没有这层映射。包的 `dependencies` 里不要写 `clarook`。

自动扩展来自 `CLAROOK_HOME/extensions`（通常为 `~/.clarook/extensions`）与 `<会话根>/.clarook/extensions`。支持平铺 `.ts`、`.js`、`.mjs` 文件，以及直接子目录中的一个 `index.ts`、`index.js` 或 `index.mjs`，按此优先顺序选择。不向祖先搜索、不递归、不读取包清单。来源按路径排序，依次加载个人、项目、显式选择。同一物理文件的自动引用只加载一次，显式选择优先；已有显式重复与名称冲突仍报错。

`/settings extensionDiscovery` 可选 `all`（默认）、`user`、`off`，命令行对应 `--extension-discovery all|user|off`，下次准备会话时生效。未信任的项目自动模块首次导入前，TUI 提供 **Trust and remember**、**Skip project extensions**、**Cancel**。记忆许可只属于明确选择的精确 canonical 会话根，允许以后版本，不继承祖先许可。同一份许可也管项目 `.mcp.json` 的服务器。许可存入用户配置的 `projectExtensionTrust`，删除对应根条目可撤回未来准备的许可。读取参数声明也会执行模块代码，权限与 Clarook 进程相同。`--trust`、`--no-trust` 与 `projectTrust` 设置不经询问直接决定；once、JSON 与 RPC 运行跳过未信任的项目模块，并说明怎么放行（见[项目信任](tools.md#项目信任)）。

自动模块在准备时重新发现，不保存成显式选择。`/resources` 显示来源与跳过诊断。内置帮助与显式扩展帮助不发现自动模块。每次准备只读取一份模块声明，再为根与子任务分别创建实例。

当前会话及整棵任务树空闲时，使用 `/reload` 刷新扩展、技能、模板和配置中的能力定义。本地 ESM `.ts`、`.js`、`.mjs` 代码与通过本地路径导入的依赖一起刷新，只有一个例外：TypeScript 扩展导入的 `.js` 或 `.mjs` 辅助文件在 Clarook 重启前一直是第一次读到的版本。TypeScript 扩展的辅助文件也写成 `.ts`。CommonJS 和包依赖更新需要重启；重启也会释放旧 ESM 记录。其他会话的后台任务继续使用原资源。

重载保留同一会话、路线、保存的 system、已加载技能正文、当前模型/effort、工具开关和设置选择，不用新 defaults 覆盖。新技能可通过斜杠命令与 `/resources` 使用；system 中已经保存的目录索引仍需显式重建才更新。图文草稿保留，排队用户输入恢复后暂停，内核不因重载调用模型或自动压缩。重载时重新决定项目信任，同样管 `.mcp.json`，MCP 沿原连接复用/重连规则。候选失败保留旧宿主，可信扩展已发生的外部副作用不回滚。成功激活后，旧宿主的消息、entry 和 UI 入口失效；根扩展在激活后收到启动通知，重载时 `session_start.reason === "reload"`，子任务仍在实际绑定运行时启动。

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

## 添加工具

下面是一个完整的扩展，带一个工具。存成 `find-todos.ts`，运行 `clarook --extension ./find-todos.ts`。不需要安装别的东西。

```ts
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Type } from "@sinclair/typebox";
import { defineTool } from "clarook";
import type { Extension, ExtensionContext } from "clarook/dist/cli/extensions.js";

export default ({ cwd }: ExtensionContext): Extension => ({
  tools: [
    defineTool({
      name: "find_todos",
      description: "List the TODO and FIXME comments in one file, with line numbers.",
      parameters: Type.Object({
        path: Type.String({ description: "File to read, relative to the project folder" }),
        limit: Type.Optional(
          Type.Integer({ minimum: 1, description: "Most lines to return. Default: 20" }),
        ),
      }),
      concurrency: "parallel",
      async execute({ path, limit = 20 }, { signal }) {
        const text = await readFile(resolve(cwd, path), { encoding: "utf8", signal });
        const found = text
          .split("\n")
          .map((line, index) => `${index + 1}: ${line.trim()}`)
          .filter((line) => /\b(TODO|FIXME)\b/.test(line));
        if (found.length === 0) return `No TODO or FIXME in ${path}.`;
        return {
          content: [{ type: "text", text: found.slice(0, limit).join("\n") }],
          details: { total: found.length },
        };
      },
    }),
  ],
});
```

- `name` 与 `description` 是模型挑选工具时读到的内容。
- `parameters` 列出参数。Clarook 把它作为 JSON Schema 发给模型。每个参数都写 `description`，模型才知道该填什么。`Type.Optional` 表示这个参数可以不给。
- `execute` 运行之前，Clarook 先校验参数。简单的不符会转换，例如把 `"20"` 转成 `20`。仍然不符时工具不运行，模型收到原因。
- `defineTool` 让 `execute` 的参数带上 `parameters` 里的类型。
- `execute` 返回一段文字，或一个对象，对象的 `content` 是文字块与图片块的列表。`details` 存进会话供界面使用，不发给模型。要报告失败，就抛出错误，或返回 `isError: true`。
- 用户中断时 `signal` 会取消。把它传给可能耗时的操作。
- `concurrency: "parallel"` 表示 `execution` 设置为 `parallel` 时，这个工具可以和别的工具同时运行。只给不改动任何东西的工具用。

只提供 `@sinclair/typebox` 这一个名字。另一个包 `typebox`，以及 `@sinclair/typebox/value` 这样的子路径，都不提供。JavaScript 扩展把 `parameters` 写成普通的 JSON Schema 对象，返回对象形式的结果。Clarook 把这份 schema 发给模型，但不按它校验参数。

要在编辑器里看到类型，或用 `tsc` 检查，就把类型装在扩展旁边。TypeBox 要用下面这个确切版本，别的版本类型对不上：

```bash
npm install --save-dev clarook @sinclair/typebox@0.34.52 @types/node typescript
npx tsc --noEmit --strict --target es2022 --module preserve --types node find-todos.ts
```

Clarook 的安装包里有这个文件和另外几个示例。全局安装时，它们在 `$(npm root -g)/clarook/examples`。

| 文件 | 内容 |
|---|---|
| [`extensions/find-todos.ts`](../../examples/extensions/find-todos.ts) | 上面的工具 |
| [`extensions/note.ts`](../../examples/extensions/note.ts) | 命令 `/note`，把笔记存进会话文件 |
| [`extensions/tool-count.ts`](../../examples/extensions/tool-count.ts) | 状态文字，统计已完成的工具调用 |
| [`extensions/protect-files.ts`](../../examples/extensions/protect-files.ts) | 审批钩子，`write` 或 `edit` 要改 `.env` 或锁文件时先询问 |
| [`sdk/run-turn.mts`](../../examples/sdk/run-turn.mts) | 用 [SDK](sdk.md) 执行一个任务的脚本 |

把 SDK 脚本复制到装有 `clarook` 的项目里，运行 `node run-turn.mts "Summarize the README."`。

## 登记供应商与虚拟模型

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

先把 `company/fast` 和 `company/strong` 登记为真实目录模型。虚拟条目不需要自己的凭据。`route` 可异步，接收只读 `messages`、`selectedModel`、选中 `effort`、`reason`（`user`、`continuation`、`retry`、`direct`），以及可选的 `previous`、`failed`、`state`、`nativeSource` 和取消 `signal`。返回真实 `provider/model` 与可选 effort；未返回时继承本次请求值，再按真实模型能力向下匹配。拒绝虚拟递归和目录外目标，不新增自动换模型或额外 HTTP 重试。提示缓存按真实模型分开：路由到与上一次不同的模型时，整段历史都按未命中读入。除非值得这笔开销，否则沿用 `previous.modelLocator`；上面的例子只在新的用户消息时才可能换模型。

选中的虚拟模型保持不变。界面显示“选择 → 实际模型”；请求、用量与费用估算使用真实 Provider、模型、effort 和窗口。先路由，再检查预算；压缩后普通请求保持本次目标。文字摘要独立选择一次 `direct` 目标，整次双摘要共用；原生压缩固定实际来源。纯工具结果清除不需要路由；包含摘要的 pipeline 可能先准备 direct 目标，即使前置清除已足够而最终不调用模型。

返回 JSON `state`，例如 `{ phase: "build" }`，即可在原日志当前路线保存路由状态。不返回或返回 `undefined` 保持原状态，`null` 清空。重启、文本压缩和会话复制都保留它。状态在真实请求前接纳；请求随后失败也不回滚。direct 摘要和子模型首轮选择不读写它。取消后立即结束本地等待，迟到或过期结果不保存状态、不发送请求；扩展自身的异步工作仍需配合 `signal` 停止。

默认子任务继承发起 task 调用的真实模型和 effort。类型明确选择虚拟模型时，用自身已准备上下文仅路由一次，然后把真实模型及有效 effort 固定在原身份中，续聊与默认孙任务沿用。自定义 scope 只运行一次，收到父实际模型；不继承父路由状态。自定义原生 Provider 若要回传原生窗口，须声明不含敏感信息的 `nativeSource`；协议、Provider、端点指纹与模型全部相符才继续，不符时在网络前报错并保留密文。`ctx.unregisterVirtualModel(provider, id)` 沿用扩展归属与当前代规则；移除已选虚拟项后明确显示不可用。

## 会话上下文与界面

每个已加载扩展持有一个会话 context：`cwd`、只读 `log`、`getFlag(name)`、`hasUI`、`ui`、`sendMessage`、`appendEntry`、`registerProvider`、`unregisterProvider`、`registerVirtualModel`、`unregisterVirtualModel`、`registerMcpServer`、`unregisterMcpServer` 和 `getMcpServers`。工厂可提前保存 UI facade，所属会话 TUI 连接后即可使用，命令结束不会销毁它。根与子运行资源各自拥有扩展实例。后台与 once 实例没有 UI。

取消时 `select`、`input`、多行 `editor` 和 `custom` 返回 `undefined`，`confirm` 默认 No 并返回 `false`。单行输入接受空串，第二参数只是提示。对话框可嵌套，关闭后恢复原焦点。界面断开或停止会结清待决 UI、释放组件，并忽略迟到工厂与重画回调。无 UI 时，提示返回取消值，getter 返回空值或默认值，setter 不执行，custom 工厂也不执行。`notify` 只写本地界面，不请求模型、不记事件。

`ui.setWidget(key, linesOrFactory, { placement: "aboveEditor" | "belowEditor" })` 与 `setStatus(key, text)` 按扩展归属替换，`undefined` 删除。`setHeader`、`setFooter`、`setEditorComponent` 接收组件工厂；只有调用者仍持有该槽时，`undefined` 才恢复默认。工厂接收 `{ tui, theme, editorTheme, keybindings, requestRender }`，自定义编辑器实现 Clarook 的 `EditorComponent`（`render`、`handleInput`、`getText`、`setText`）。切换编辑器保留草稿、附图与宿主提交和变化回调。`setEditorText`、`getEditorText`、`pasteToEditor`、补全包装、终端输入监听、运行文字与指示器、思考折叠标签、标题和工具展开状态都使用同一活动界面。UI 状态不持久化，本批不提供动态主题装载。

`await ui.custom((view, done) => component, options)` 支持同步或异步组件工厂、嵌套行内 UI 和覆盖层（`{ overlay: true, overlayOptions, onHandle }`）。`done(result)` 完成，Esc 取消。组件实现 `render(width)`、`invalidate()`，可选 `handleInput(data)`、`dispose()`。宿主捕获工厂、呈现、失效、输入和释放异常，并恢复可用默认界面。扩展仍与宿主同进程，保有原操作系统权限。

返回 `shortcuts: [{ key: "alt+y", description, handler(ctx) }]` 注册本地动作。内置快捷键和扩展重名不可覆盖。帮助与 Ctrl+P 显示扩展快捷键；只有普通编辑器持焦点时执行，异步 handler 未结束时重复按键不重入。自定义 boolean/string CLI 参数通过模块命名导出 `export const flags = { ... }` 声明，在 default 工厂前收集，`ctx.getFlag` 读取解析后的值。配置 `extensionOptions`、`/settings extensionOptions` 与 Ctrl+P 参数项共用登记项，修改在下一会话生效。

命令可提供 `getArgumentCompletions(prefix)`，同步或异步返回 `{ value, label, description? }` 候选或 `null`。prefix 是命令首个空格之后到光标之前的完整参数；value 替换整段，保留光标后的文字。补全只改草稿，不执行命令。空结果保持为空，异常保留草稿；取消查询后立即结束本地等待，慢回调不会阻塞后续 Tab。回调没有取消信号，其底层工作可能继续。原有 `@文件` 补全优先。

直接非交互调用时，`dist/cli/extensions.js` 的 `commandContext({ cwd, log })` 提供确定的 noUI 值。`once` 不解释斜杠命令。已加载命令使用自己的会话 context，注入另一个 context 不会借到别的会话 UI。

## 多个扩展提供同一个槽

扩展返回的 `slots`（例如 `approve`、`steering`）中，同一个槽由多个已装载扩展提供时，Clarook 把它们都保留为件，以来源命名：文件名，打包的扩展取包名，两个名字相同时用完整路径。不选时，最后装载的扩展提供这个槽。`steering` 与 `execution` 设置只配置内置件：扩展件在位时它们不会换掉它，`/set steering`、`/set execution` 会提示去 `/pipeline`。设了 `maxSteps` 或 `maxCost` 就用内置的终止。在 `/pipeline` 里或用 `parts` 设置（`--part approve=guard.mjs`）选另一个件或 `builtin`，见[管线图](settings.md#管线图)。`/inspect slots` 列出每个槽的提供者和正在用的那个。选中的件没有装载时，发送在任何请求之前失败，不会回落。子任务用自己那份扩展实例解析同一个选择。`parts` 只从你自己的配置、预设或 `--part` 读取；项目的 `.clarook/settings.json` 不能设置它。项目扩展排在你的扩展之后装载，所以受信项目提供了某个槽、而你没有选件时，用的是项目的实现：想让自己的审批在每个项目里都生效，在配置里写明 `parts`，例如 `"parts": { "approve": "guard.mjs" }`。

## 输入与请求钩子

扩展还可返回同步或 Promise 形式的 `onInput(event, { signal })`。`event` 包含 `text`、只读 `images`、`source`（`interactive`、`once` 或 `rpc`）和起始 `mode`（`idle`、`steer` 或 `followUp`）。处理器按扩展加载顺序执行。返回 `undefined` 或 `{ action: "continue" }` 保持文字；`{ action: "transform", text }` 将新文字传给下一处理器（附带 `images` 则整体替换已附图片，每张须与声明的 MIME 类型一致）；`{ action: "handled" }` 立即结束，不增加用户消息或请求模型。槽的规则见[多个扩展提供同一个槽](#多个扩展提供同一个槽)。

返回 `onUserShell({ command, cwd, excludeFromContext }, { signal })` 可接管用户自己的 shell 命令（终端里的 `!command`、RPC 的 `bash`）。返回 `{ action: "handled", result: { content, isError, status } }` 时记录该结果，本机不执行；返回 `undefined` 或 `{ action: "continue" }` 则放行。处理器抛错或结果不成形时，该命令记为失败，同样不在本机执行。日志会记下是哪个扩展给出的结果。 处理器不理会取消信号时，取消仍会结束等待，迟到的结果被丢弃；`onProviderRequest` 同理。

返回 `onProviderRequest({ url, headers, body }, signal)` 可在每次供应商请求发出前改写它：普通回合、摘要和原生压缩，三种协议都经过。返回要使用的 `headers` 和（或）已解析的 `body`；处理器按加载顺序执行，后一个看到前一个的结果。直接返回 `slots.providerRequest` 的扩展也排进同一条链。`authorization`、`x-api-key` 等凭据头不会交给处理器，也不能被替换；要换凭据请注册供应商。检视器与录制显示的是改写后的正文，也就是实际发出的内容。处理器抛错时请求失败，不发出也不重试。`onProviderResponse({ url, status, headers })` 在响应头到达时观察每次响应。

返回 `onStream(update)` 可观察生成过程：`attempt/start`、`attempt/end`、`text/delta`、`reasoning/delta`，以及工具参数的 `tool/start`、`tool/delta`、`tool/end`。这些与宿主收到的更新相同。已提交的结果仍经 `onEvent` 送达。要在回答结束时替换它，请在 `onEvent` 里调用 `ctx.session.editMessage`；原文仍保留在日志里。

返回 `transformMarkdown(text, { surface })` 可改变助手回答在终端里的显示，发生在 Markdown 渲染之前；`surface` 为 `"assistant"`。变换按加载顺序执行，只影响显示：日志、复制的文本和模型上下文保持原文。抛错的变换会被跳过。

返回 `onContext(messages, { events })` 可变换每次普通请求的消息，包括 system 消息。处理器按加载顺序执行，后一个收到前一个的结果；返回新数组即替换，返回 `undefined` 保持不变。变换只影响请求：日志不变，检视器仍能还原实际发出的内容。处理器必须同步，因为请求准备和压缩预算要看到同一份输入；需要异步准备的内容请放在 `agent_start` 生命周期通知里，它会在运行开始前被等待。处理器抛错时该次请求失败。 子会话运行自己的一份扩展实例，它的请求走那份实例的 `onContext`、`onProviderRequest`、`onProviderResponse` 与 `onStream`，不走根实例的。一次请求里处理器可能被调用不止一次，因为预算判断读取同一份结果。 处理器抛错会结束本轮，日志里留下一条来源为 `extensions`、类型为 `context-error` 的 `ext/event`，写明是哪个扩展。

工具的 `execute(args, ctx)` 可以用 `ctx.invokeTool(name, args, signal?)` 调用另一个工具。嵌套调用与模型发起的调用走同一套校验、`approve` 槽和记录，并归属到发起它的工具调用。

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

## 操作检查与生命周期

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

## 工具渲染、消息与会话控制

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

`ctx.session` 读取并控制当前会话。`isIdle()`、`hasPendingMessages()`、`signal()`、`getModel()`、`getThinkingLevel()`、`getSessionName()`、`getActiveTools()`、`getAllTools()`、`getCommands()`、`getSystemPrompt()`、`getContextUsage()`、`getSettings()`（会话准备时生效的设置）读取已有状态。`waitForIdle()` 在工作结束时完成，`abort()` 中断当前工作，`compact(instructions?)` 在空闲时执行一次手动压缩。`getToolInfo(name)` 返回一个工具的 `name`、`description`、`exposure`，有设置时还有 `namespace` 和 `annotations`；没有这个工具时返回 `undefined`。只能从脚本调用的、还没加载的工具它也查得到，`getAllTools()` 不列这些。`annotations` 是 MCP 服务器给工具声明的提示：`readOnlyHint`、`destructiveHint`、`idempotentHint`、`openWorldHint`；扩展也可以给自己的工具设置。没写的提示按 MCP 的缺省理解：工具不是只读，可能有破坏性，会接触外部。提示没有经过核实；`approve` 处理器可以据此决定哪些调用要确认。`setModel(provider, id)`（仅根会话；一轮进行中调用时从下一次请求起生效，正在写摘要时拒绝）、`setThinkingLevel(level)`、`setSessionName(name)`、`setLabel(position, label)` 留下与终端界面相同的日志记录，可用 `onEvent` 观察。`setActiveTools(names)`（仅根会话）通过宿主自己的工具开关只保留这些工具，`shutdown()` 请求宿主正常退出。`editMessage(position, text)` 按终端里上下文编辑的方式改写一条消息：原文留在日志，下一次请求使用新文本。在 `onEvent` 里对 `assistant/message` 调用它，就能在回答结束时替换它。`sendUserMessage(text, { deliverAs? })` 代用户发言：运行中进入队列，必须给出 `deliverAs: "steer"` 或 `"followUp"`；空闲时按 `triggerTurn` 的同一规则开始一轮。日志会记下是哪个扩展发送的。文本按字面发送，不展开模板或技能。扩展所属会话结束后这些调用会抛错。 `sendUserMessage(text, { deliverAs?, images? })` 可带图片，图片的 MIME 必须与文件头一致，否则整条拒绝。之后图片与 `read` 读到的图片走同一道尺寸上限（见[工具调用细节](tools.md#工具调用细节)），所以 `sendUserMessage` 返回 `{ id, paused }` 的 Promise。参数不对仍在调用处抛出。图片正在缩放时，这条消息和扩展之后发的消息按调用顺序发出。期间别的输入已经开了一轮时，没带 `deliverAs` 的消息作为跟进排队。缩放之后才出的失败让这个 Promise 被拒绝，同时显示为一条扩展错误。扩展工具返回的图片、`onInput` 给的图片、结果钩子加入的图片走同一道上限。`getSystemPromptOptions()` 返回冻结的 `cwd` 与各段（`id`、`name`、`text`、`enabled`、`source?`），含之后的上下文编辑。命令上下文里的 `navigateTree(position, { summarize?, instructions?, replaceInstructions?, label? })` 可带摘要指令与标签，只在 `summarize: true` 时有效，并被 `onBeforeOperation` 的 `direct` 结果逐项覆盖。替换会话的命令入口可带回调。`ctx.newSession({ setup, withSession })`：操作被接受后、当前会话拆除前调用一次 `setup(seed)`；`seed.appendMessage`、`seed.appendEntry`、`seed.setSessionName` 的写入落在新会话的初始事实之后、任何请求之前。`setup` 抛错时保留当前会话，不留新文件。`withSession(ctx)`（`ctx.switchSession(file, { withSession })` 与 `ctx.fork(position, { withSession })` 同样支持）在替换完成后运行，拿到新会话里同一扩展的命令上下文，旧上下文此时已失效。`withSession` 里抛出的错误交给调用方，不撤销切换。终端与 RPC 两个宿主行为一致。工具执行期间可以通过 `ctx.onUpdate({ content })` 交出部分结果；扩展在 `onStream` 里以 `tool/progress` 收到（`callId`、`name`、`content`，由其他工具发起的调用另带 `parentCallId`），RPC 客户端在现有 `stream` 事件里收到。部分结果只是临时显示数据：不写入会话、不发给模型、不改变最终结果；工具返回或被打断之后的更新被丢弃，子 agent 的更新只到它自己的扩展实例。SDK 宿主装载扩展时不提供会话动作，`ctx.session`、`registerTool`、`sendMessage` 在那里抛 `Extension session is inactive`。

`ctx.registerTool(tool)` 在会话准备完成后新增或更新该扩展自己的工具，`ctx.unregisterTool(name)` 将其撤回；模型在下一次请求看到变化。与内置工具或其他来源同名的登记会被拒绝，扩展释放时它登记的工具自动撤回。启动时就有的工具仍从工厂返回。`ctx.events.emit(channel, data)` 与 `ctx.events.on(channel, handler)`（返回取消订阅函数）在同一会话的扩展之间传递进程内信号。这些信号不写日志；出错的订阅者会被记录，不影响其他订阅者。

命令处理器拿到的是该扩展自己的 context，另加会话控制：`newSession()`、`switchSession(file)`、`fork(position)`（取用户消息的位置，新会话包含它之前的路线）、`navigateTree(position, { summarize? })` 和 `reload()`。除 `reload()` 外都以 `{ cancelled }` 完成。它们走宿主自己的切换入口，扩展否决与忙闲检查照常生效。`reload()` 仅终端界面可用。切换成功后旧会话的扩展实例已释放，不要再使用旧 context。

中断先设置本轮取消信号，再通知待发送输入或事件的观察者。对同一停止中任务重入中断会直接返回，取消期间加入的输入保持暂停。

## 资源发现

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
