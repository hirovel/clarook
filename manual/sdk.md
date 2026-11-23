# Embedded TypeScript SDK

The package root exports a headless host. Supply the model provider, tools and event log from your application.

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

For an existing journal, pass `EventLog.load(file, { attach: true })`. For a new one, use `EventLog.create(initialEvents, { filePath: file })`. The initial events can include a `session/start` with your system instructions. A successful factory call transfers responsibility for saving and closing the log to the host. If creation fails, the application keeps the log.

Use `await host.prompt(text)` for an idle host and `host.enqueue(text)` to queue input during a turn. Subscribe before submitting to observe events. Call `await host.close()` when finished. Closing stops new work and waits for the current activity to settle. If saving fails, the promise rejects with the journal path and the host retains the writer. Keep the same host, repair storage and call `close()` again. Retrying saves the pending data without sending the prompt or executing its tools again.

Pass an existing `TaskSessions` as `tasks` when the host should own its background work. The tree must share the same root `EventLog`. Supply its task tool in `tools` to make it available to the model. `interrupt()` stops foreground work; `close()` also stops and waits for the supplied tree, then saves its root and child journals. `continuePending()` resumes paused queue entries.

Use `host.historyPositions()` to list history nodes with their parent, label and current-route membership. Each node’s `event` is an index into `host.events`. For example, label a known-good answer with `host.setHistoryLabel(answer.event, "Verified")`, then inspect an alternative with `host.previewHistory(other.event)`. The preview contains the projected model input and tool declarations. It sends no request. Selection requires a complete tool exchange.

To switch routes, await `host.selectHistory(position)`. To carry findings from the departing route, await `host.summarizeHistory(position)`, which may call the model. Both methods return the same result. A `vetoed` result names the extension in `source`. A `cancelled` result means the operation was interrupted. In both cases the original route stays selected. An invalid target or a failed model request rejects the promise. Applications can pass their loaded checks as `beforeOperationHandlers` when creating the host. These handlers review route selection and branch summaries. For a memory-only log, the event omits the file path. A directory is available when the journal records a session root. While a check is pending, the host rejects new prompts and queue submissions.

```ts
const result = await host.selectHistory(release.event);
if (result.status === "accepted") {
  await host.prompt("Review the release checklist.");
}
```

To load project extensions in an embedded application, pass the project directory and the module paths you trust. The host waits for `session_start` and resource discovery before it returns.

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

`host.resources.skills` and `host.resources.templates` contain the resources registered by those modules, including their bodies and source paths. The application decides which content to send. The supplied system and the text passed to `prompt` are preserved. Module tools, slots, navigation checks, journal listeners and lifecycle observers are available. The terminal's slash commands, input transformations and provider/MCP registration are separate from this SDK interface. If the journal already records a project directory, use that directory as `cwd`. Pass an optional `extensions.startupSignal` to cancel the startup notification or discovery wait. Closing sends the shutdown notification and releases each instance once, including when a journal save needs a retry.

Use `await host.switchSession(file, prepare)` to resume another journal through the same host. The current session can veto the switch. On a cold resume, Clarook opens the destination journal and calls `prepare(log, signal)` for its provider, tools and optional extensions or task tree. Set up file tools for the destination project. A failed or cancelled preparation leaves the original session active.

```ts
const result = await host.switchSession(file, (log, signal) => prepareProject(log, signal));
if (result.status === "accepted") await host.prompt("Review the open changes.");
```

Subscriptions follow the active journal. Read `host.events` after switching for the destination's existing history. A session with background tasks, pending reports or queued input retains its binding. Switching back to it resumes that binding and skips the preparation callback. Background results stay with the session that dispatched the task. A foreground turn must finish or be interrupted before switching.

When a compaction strategy is configured, call `await host.compact("Keep the release decision")` to request a summary. Supply `beforeCompaction` to allow, veto or replace the summary and `onCompaction` to observe its outcome. Use `onRun` for activity start/end and `onStream` for live provider output. Journal subscribers receive the recorded events.

Existing direct integrations can import `commandContext` from `clarook/dist/cli/extensions.js`. The core modules for `Agent`, `EventLog`, `prepareModel` and `inProcessRunner` remain available at `clarook/dist/src/agent.js`, `clarook/dist/src/log.js`, `clarook/dist/src/model.js` and `clarook/dist/src/subagent.js`.

## Agent API migration (Unreleased)

Source integrations separate queue admission from activity completion. `agent.prompt(text, { inputId?, images? })` starts work only while idle and returns that activity's `Promise<TurnOutcome>`, preserving its original rejection. It rejects while busy. Move former busy `prompt` calls to `agent.enqueue(text, { deliverAs?, inputId?, images?, paused? })`; the old `prompt` options `deliverAs` and `paused` are rejected without aliases.

`enqueue` is synchronous and returns `{ id, paused }` for the original queue. This confirms admission, not execution. It does not start idle work: idle, stopping, finalizing or explicitly paused input stays paused until `continuePending()`. Working input keeps the existing steering/follow-up boundaries. `enqueue` does not return an execution-completion Promise. `continuePending()` still supports working activities, but rejects during finalization; the TUI keeps the pending-input panel open, and you must retry after finalization finishes.

Every `Agent` construction must provide a synchronous `onContinuationError(error)` receiver:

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

A terminal failure of the main `Provider.complete` call, including preparation inside that call, can finish activity A with its original rejection and start eligible queued B as a new activity. B does not retry A. Host callbacks, recording, compaction strategies, tools and final-checkpoint failures do not authorize that handoff. Cancellation, limits, storage pauses and already paused input retain their stopping rules.

A's caller still receives A's rejection. `onContinuationError` reports only automatic successor activities' final errors, including initialization failures before any user message or request exists. TUI hosts use their diagnostic note, once hosts use stderr, child hosts forward to the parent diagnostic receiver, and SDK applications provide their own sink. The receiver must return nothing synchronously; throwing or returning a thenable stops further continuation and uses the host's existing unhandled-error policy. No default receiver is supplied.

`activityReceipt.completion` belongs to its original activity. Before releasing resources, use `waitForIdle()` to wait through successor activities until truly idle; it rethrows the first failure it observes. It is not a query for past failures. Child runners keep their cancellation listener and resources until that wait finishes, preserving the original task failure even if later work succeeds. One-shot failures keep their existing JSON, exit status and cleanup behavior.
