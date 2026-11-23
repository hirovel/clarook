# 嵌入式 TypeScript SDK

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

## Agent 接口迁移（Unreleased）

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
