# Embedded TypeScript SDK

The package root exports a headless host. Supply the model provider, tools and event log from your application. To start from your Clarook configuration and the built-in tools instead, see [Default session](#default-session).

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

## Default session

`createDefaultSessionHost` assembles a host the way `clarook once` does: your configuration, your stored credentials and the built-in tools for one folder. It returns the host from `createSessionHost` and what it chose.

```ts
import { createDefaultSessionHost } from "clarook";

const { host, model, sessionFile } = await createDefaultSessionHost({ cwd: "/path/to/project" });
host.subscribe((event) => {
  if (event.type === "assistant/message") console.log(event.text);
});
try {
  await host.prompt("Summarize the README.");
} finally {
  await host.close();
}
console.log(`${model}, saved to ${sessionFile}`);
```

The default session gives the model `bash`, `write` and `edit` on `cwd` and runs every call without asking. Decide where it runs as described in [Safety](tools.md#safety). `cwd` must be an existing directory; otherwise the call throws.

It loads:

- The config file named by `CLAROOK_CONFIG`, or `~/.clarook/config.json`. The environment variables are read at each call, so your program can set them after importing Clarook. Like the command line, it creates the file from the template when it is missing. Presets do not apply; `defaults` do.
- The API key in the same order as the command line: the variable named by `apiKeyEnv`, the credentials file (`CLAROOK_CREDENTIALS` or `~/.clarook/credentials.json`), then `apiKey` in the config. The key goes to the provider only. The returned object, the session file and error messages do not contain it.
- The model: `model` (a `provider/model` name from your config) or the config's default.
- The system prompt of a new session, built like `clarook once`: your instructions, the project's `AGENTS.md` or `CLAUDE.md`, and the skill catalog.
- The compaction strategy and effort from your settings.
- The built-in tools for `cwd`: `read`, `write`, `edit`, `bash` and `fetch`, plus `grep`, `glob`, `plan`, `remember` and `skill` when your settings turn them on, minus `tools.disable`.
- A new session file in the sessions directory, the one `clarook --resume` lists. Pass `log: new EventLog()` to keep the session in memory, or a loaded log to continue it.

It does not load extensions, packages, MCP servers, codemode, tool search or the sub-agent tool. Pass trusted extension modules through `extensions` as with `createSessionHost`. It does not read `HTTP_PROXY`: your process owns its network setup.

Project resources follow `trust`. `true` loads this folder's `.clarook/settings.json`, `SYSTEM.md` and `APPEND_SYSTEM.md`; `false` skips them. Without `trust`, the result matches `clarook once` without `--trust`: a folder you trusted before, or `projectTrust: "always"`, loads; otherwise they are skipped without a prompt. The result's `projectResources` says `loaded` or `skipped`. See [Project trust](tools.md#project-trust).

The result also has `model`, `configFile`, `sessionFile` (undefined for a memory-only log), `cwd` and `tools` (the tool names). Every option of `createSessionHost` except `log`, `provider` and `tools` passes through, such as `onStream`, `onRun`, `extensions` and `tasks`. `tools`, `compaction` and `effort` replace what the settings give. Without `onContinuationError`, a failed follow-up activity goes to `report`, or stderr. To use your own provider, call `createSessionHost` with the built-in tools below.

### Built-in tools

`createBuiltinTools(cwd, options)` returns the built-in tools for one folder: `read`, `write`, `edit`, `bash` and `fetch`. Options add `search` (`grep` and `glob`), `plan`, `powershell` on Windows, `afterEdit` (a command run after each edit), `shellOutput` (KiB kept from the end of command output, 1 to 256, default 50) and `fetch` (the `fetch` section of the config). `read`, `write` and `edit` from one call share what the model last saw of each file, so a whole-file write notices changes made elsewhere. Select tools by name:

```ts
import { createBuiltinTools, createSessionHost, EventLog } from "clarook";

const tools = createBuiltinTools(projectRoot).filter((tool) => ["read", "bash"].includes(tool.name));
const host = await createSessionHost({ log: new EventLog(), provider, tools, onContinuationError: console.error });
```

## Agent API migration from 0.1.4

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
