# Extensions

## Load extensions and add commands

Load a JavaScript or TypeScript extension with `--extension ./release.mjs`. To load the same modules at every start, list their paths under `extensions` in `/settings`; an `--extension` flag replaces that list. Extensions can return `commands` as well as tools and slots. Commands appear in `/help`, slash completion and Ctrl+P. A command runs while idle with `handler(args, { cwd, log, hasUI, ui })`; arguments are plain text, without automatic attachment, template or shell expansion. Names must be single tokens without whitespace, slashes or control characters. Conflicts with built-ins, templates, skills or another extension fail with both sources shown.

TypeScript extensions (`.ts`, `.mts`, `.cts`) are compiled when they load, so the whole language works: enums, namespaces, parameter properties, and relative imports without an extension or written as `.js`. JavaScript extensions (`.js`, `.mjs`) are imported by Node as they are. The first TypeScript extension in a run loads the compiler, which takes about 140 ms; each further file adds a few milliseconds. Compiled code is not cached on disk.

A TypeScript extension can import Clarook by its package name and gets the copy that is running: `import { EventLog } from "clarook";` or `import { commandContext } from "clarook/dist/cli/extensions.js";`. The other names are `clarook/dist/src/agent.js`, `clarook/dist/src/log.js`, `clarook/dist/src/model.js` and `clarook/dist/src/subagent.js`. `@sinclair/typebox`, which describes tool parameters, also resolves to the running copy. JavaScript extensions do not get this mapping. Do not list `clarook` in a package's `dependencies`.

Automatic extensions come from `CLAROOK_HOME/extensions` (normally `~/.clarook/extensions`) and `<session-root>/.clarook/extensions`. Discovery reads flat `.ts`, `.js` and `.mjs` files plus one `index.ts`, `index.js` or `index.mjs` per immediate subdirectory, in that priority order. It does not search ancestors, recurse or read package manifests. Sources load in path order: personal, project, then explicit selections. Automatic references to the same physical file load once; explicit selection takes precedence. Existing explicit duplicates and name conflicts remain errors.

`/settings extensionDiscovery` selects `all` (default), `user` or `off`; the CLI equivalent is `--extension-discovery all|user|off`. Changes apply on the next session preparation. Before importing an untrusted automatic project module, the TUI offers **Trust and remember**, **Skip project extensions** or **Cancel**. Remembered approval belongs to that exact canonical session directory, permits later code versions and is not inherited from an ancestor. The same approval covers the project's `.mcp.json` servers. It is stored in `projectExtensionTrust`; remove the root entry to revoke approval for future preparation. Modules run with Clarook process permissions, including when their flag declarations are read. `--trust`, `--no-trust` and the `projectTrust` setting decide without asking; once, JSON and RPC runs skip untrusted project modules and say how to allow them (see [Project trust](tools.md#project-trust)).

Automatic modules are rediscovered during preparation and are not saved as explicit selections. `/resources` shows selected sources and skipped-module diagnostics. Built-in help and explicit-extension help do not discover automatic modules. Each preparation reads module declarations once, then creates separate root and child instances.

Use `/reload` while the current session and its entire task tree are idle to refresh extensions, skills, templates and capability definitions from configuration. It reloads local ESM `.ts`, `.js` and `.mjs` code together with dependencies imported by local paths, with one exception: a `.js` or `.mjs` helper that a TypeScript extension imports keeps its first version until Clarook restarts. Write the helpers of a TypeScript extension as `.ts` files too. CommonJS and package dependency updates require a restart; restarting also releases old ESM records. Other sessions’ background tasks keep their resources.

Reload keeps the same session, route, saved system instructions, loaded skill text, current model/effort, tool switches and selected settings. New saved defaults do not override these choices. New skills become available through slash commands and `/resources`; an index already saved in the system prompt changes only through explicit prompt rebuilding. Text/image drafts remain, pending user input is restored paused and the kernel starts no model call or compaction. Project trust is decided again for the reloaded host and covers `.mcp.json` too, with the existing MCP reuse/reconnect rules. A failed candidate keeps the previous host; trusted extension side effects are not rolled back. After activation, old host message, entry and UI actions become unavailable. Root extension startup is notified after activation, including `session_start.reason === "reload"`; child startup remains tied to its actual binding.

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

## Add a tool

This is a complete extension with one tool. Save it as `find-todos.ts` and run `clarook --extension ./find-todos.ts`. Nothing has to be installed for it.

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

- `name` and `description` are what the model reads when it chooses a tool.
- `parameters` lists the arguments. Clarook sends it to the model as JSON Schema. Write a `description` for each argument, so the model knows what to put there. `Type.Optional` marks an argument that can be left out.
- Clarook checks the arguments before `execute` runs. It converts simple mismatches, such as `"20"` to `20`. If the arguments still do not fit, the tool does not run and the model gets the reason.
- `defineTool` gives the arguments of `execute` the types from `parameters`.
- `execute` returns a string, or an object whose `content` is a list of text and image blocks. `details` is saved in the session for the interface and is not sent to the model. To report a failure, throw an error or return `isError: true`.
- `signal` is aborted when the user interrupts. Pass it to anything that can take long.
- `concurrency: "parallel"` allows the tool to run at the same time as others when the `execution` setting is `parallel`. Use it only for tools that change nothing.

Only the name `@sinclair/typebox` is provided. The separate package `typebox` and subpaths such as `@sinclair/typebox/value` are not. A JavaScript extension writes `parameters` as a plain JSON Schema object and returns the object form. Clarook sends that schema to the model but does not check the arguments against it.

To see the types in your editor or check them with `tsc`, install them next to the extension. Use exactly this TypeBox version, because the types of another version do not match:

```bash
npm install --save-dev clarook @sinclair/typebox@0.34.52 @types/node typescript
npx tsc --noEmit --strict --target es2022 --module preserve --types node find-todos.ts
```

The Clarook package contains this file and a few more examples. For a global install they are in `$(npm root -g)/clarook/examples`.

| File | What it shows |
|---|---|
| [`extensions/find-todos.ts`](../examples/extensions/find-todos.ts) | The tool above |
| [`extensions/note.ts`](../examples/extensions/note.ts) | A command, `/note`, that saves notes in the session file |
| [`extensions/tool-count.ts`](../examples/extensions/tool-count.ts) | A status text that counts tool calls as they finish |
| [`extensions/protect-files.ts`](../examples/extensions/protect-files.ts) | An approval hook that asks before `write` or `edit` changes `.env` or a lock file |
| [`sdk/run-turn.mts`](../examples/sdk/run-turn.mts) | A script that runs one task through the [SDK](sdk.md) |

Copy the SDK script into a project that has `clarook` installed, then run `node run-turn.mts "Summarize the README."`.

## Register providers and virtual models

Extensions can register model services before the first model selection:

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

Configuration registrations use `openai`, `openai-responses` or `anthropic`. Native registrations return the existing `Provider` interface from `create(model, key?)`; prepare asynchronously in the extension factory if needed. API keys use the existing environment, credentials and `/login` flow; `requiresApiKey: false` explicitly permits no key. Registration itself makes no model request. Definitions stay in memory. Saving a default saves the model name, so its extension must also load on future starts.

`ctx.unregisterProvider(name)` removes only that extension's registration, revealing the configured provider when present. Different extensions cannot replace or unregister one another's entries. Repeated configuration registrations merge defined fields and replace `models`; repeated native registrations replace the definition. `/reload` rebuilds registrations from the new extension generation and keeps the previous host if preparation fails. Failed live adapter preparation keeps the previous registration.

Live changes take effect immediately for the next request, including during a turn. An in-flight request and an already-dispatched child keep their captured adapter. The selected model's window, price and supported effort levels refresh without changing the chosen effort. Removing a selected model from the catalogue retains its selected metadata and uses the current provider for that ID. Removing the whole provider retains its name but makes subsequent requests fail explicitly. `/resources` shows provider sources and retained selections without exposing connection or credential definitions.

Extensions can also register a virtual model that selects a registered physical model for each logical request:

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

Register `company/fast` and `company/strong` as physical catalogue models first. The virtual entry needs no credentials of its own. Its `route` may be asynchronous and receives read-only `messages`, `selectedModel`, selected `effort`, `reason` (`user`, `continuation`, `retry`, `direct`), optional `previous`, `failed`, `state`, `nativeSource` and an abort `signal`. Return a physical `provider/model` and optional effort; omitted effort inherits the requested value and physical capabilities clamp it. Virtual-to-virtual and unregistered targets fail. Routes do not introduce automatic fallback or additional HTTP retries. Prompt caches are kept per physical model: a request routed to a different model than the one before it reads the whole history uncached. Keep `previous.modelLocator` unless the change is worth that cost; the example above switches only on a new user message.

The selected virtual model remains selected. The interface shows selection → actual model; request/usage facts and cost estimates use the physical provider, model, effort and window. Routing precedes budget checks. Compaction keeps the ordinary request's chosen target; text summaries select an independent `direct` target once for the whole operation. Native compaction keeps the actual source. Pure tool-result clearing needs no route. A pipeline containing a summary may prepare a direct target even if its earlier clearing stage makes a model call unnecessary.

Return JSON `state`, such as `{ phase: "build" }`, to save routing state on the current branch in the original log. Omit it or return `undefined` to keep it; return `null` to clear it. State survives restart, text compaction and session copies. It is accepted before physical dispatch and remains if that request fails. Direct summaries and child selection neither read nor write it. Cancellation ends the local routing wait; late or invalidated results cannot save state or send a request. Handlers must use `signal` to stop their own work.

Default children inherit the actual model and effort that produced the task call. A type explicitly selecting a virtual model routes once using its own prepared context; its real model and effective effort are then fixed in the existing child identity for continuation and default nested tasks. Custom scopes run once and receive the parent's actual model. Parent routing state is not inherited. Custom native Providers must declare their non-sensitive `nativeSource` to replay a native window; protocol, provider, endpoint fingerprint and model must all match. Mismatches fail before network activity and keep the opaque window. `ctx.unregisterVirtualModel(provider, id)` follows the existing extension ownership and generation rules; removing the selected virtual entry leaves it explicitly unavailable.

## Session context and UI

Each loaded extension has one session context: `cwd`, immutable `log`, `getFlag(name)`, `hasUI`, `ui`, `sendMessage`, `appendEntry`, `registerProvider`, `unregisterProvider`, `registerVirtualModel`, `unregisterVirtualModel`, `registerMcpServer`, `unregisterMcpServer` and `getMcpServers`. The UI facade can be captured in the factory and becomes available when that session's TUI attaches. It stays alive after a command finishes. Each root or child runtime owns its own extension instances. Background and once-mode instances have no UI.

`select`, `input`, multiline `editor` and `custom` return `undefined` on cancellation; `confirm` defaults to No and returns `false`. Single-line input accepts an empty string; its second argument is a hint. Dialogs nest and restore the previous focus. Detaching or stopping the view settles pending UI requests, disposes components and discards late factories or redraw callbacks. With no UI, prompts return their cancellation value, getters return empty/default values and setters do nothing; custom factories do not run. `notify` changes only the local screen and makes no request or event.

`ui.setWidget(key, linesOrFactory, { placement: "aboveEditor" | "belowEditor" })` and `setStatus(key, text)` replace resources owned by that extension; `undefined` removes them. `setHeader`, `setFooter` and `setEditorComponent` accept component factories or `undefined` to restore the default when the caller owns the slot. Factories receive `{ tui, theme, editorTheme, keybindings, requestRender }`; custom editors implement Clarook's `EditorComponent` (`render`, `handleInput`, `getText`, `setText`). Switching editors preserves the draft, images, submission and change callbacks. `setEditorText`, `getEditorText`, `pasteToEditor`, autocomplete wrappers, terminal-input listeners, working text/indicator visibility, hidden-thinking labels, terminal titles and tool expansion use the same live view. UI state is transient. Dynamic theme loading is not provided.

`await ui.custom((view, done) => component, options)` supports synchronous or asynchronous component factories, nested inline UI and overlays (`{ overlay: true, overlayOptions, onHandle }`). Call `done(result)` to finish; Esc cancels. A component implements `render(width)` and `invalidate()`, with optional `handleInput(data)` and `dispose()`. The host catches factory, render, invalidation, input and disposal errors and restores a usable default. Extensions run in the same process and retain their operating-system permissions.

Return `shortcuts: [{ key: "alt+y", description, handler(ctx) }]` to add a local action. Core shortcuts and duplicate extension keys cannot be overridden. Shortcuts appear in help and Ctrl+P and run only while the normal editor has focus; repeated presses do not reenter a pending handler. Declare custom boolean/string CLI flags through the module's named `export const flags = { ... }`, before the default factory. Read their resolved value through `ctx.getFlag`. Configured `extensionOptions`, `/settings extensionOptions` and flag entries in Ctrl+P use the same registered setting; changes apply to the next session.

Commands may provide `getArgumentCompletions(prefix)`, returning `{ value, label, description? }` candidates or `null`, synchronously or through a Promise. The prefix is everything after the first command space up to the cursor; `value` replaces that entire prefix and preserves text after the cursor. Completion changes the draft without running the command. Empty results stay empty, errors leave the draft intact, and a cancelled query stops waiting locally so a slow callback cannot block later Tab requests. The callback has no cancellation signal; its own work can continue. Existing `@file` completion takes priority.

For direct noninteractive calls, `commandContext({ cwd, log })` from `dist/cli/extensions.js` supplies deterministic noUI values. The `once` CLI does not interpret slash commands. Loaded commands use their owning session's context; injecting another context cannot borrow a different session's UI.

## Several extensions for one slot

Extensions return `slots` such as `approve` or `steering`. When more than one loaded extension supplies the same slot, Clarook keeps all of them as parts named by their source: the file name, or the package name for a packaged extension, with the full path when two names collide. Without a choice, the last loaded extension provides the slot. The `steering` and `execution` settings configure the built-in part only: while an extension part holds the slot they do not replace it, and `/set steering` or `/set execution` points you to `/pipeline`. Setting `maxSteps` or `maxCost` selects the built-in termination. Choose another part, or `builtin`, in `/pipeline` or with the `parts` setting (`--part approve=guard.mjs`); see [Pipeline view](settings.md#pipeline-view). `/inspect slots` lists the providers of each slot and the one in use. If a chosen part is not loaded, sending fails before any request instead of falling back. Sub-agents resolve the same choice against their own extension instances. `parts` is read from your own config, a preset or `--part`; a project's `.clarook/settings.json` cannot set it. Project extensions load after yours, so a trusted project that supplies a slot provides it unless you chose a part: to keep your own gate in every project, set `parts` in your config, for example `"parts": { "approve": "guard.mjs" }`.

## Input and request hooks

Extensions can also return `onInput(event, { signal })`, synchronously or through a Promise. `event` contains `text`, read-only `images`, `source` (`interactive`, `once` or `rpc`) and the initial `mode` (`idle`, `steer` or `followUp`). Handlers run in extension load order. Return `undefined` or `{ action: "continue" }` to keep the text, `{ action: "transform", text }` to pass new text to the next handler (add `images` to replace the attached images; each must match its declared MIME type), or `{ action: "handled" }` to end the chain without a user message or model request. Slots follow the rules in [Several extensions for one slot](#several-extensions-for-one-slot).

Return `onUserShell({ command, cwd, excludeFromContext }, { signal })` to take over the user's own shell commands (`!command` in the terminal, `bash` over RPC). `{ action: "handled", result: { content, isError, status } }` records that result and nothing runs locally; `undefined` or `{ action: "continue" }` passes the command on. If a handler throws or returns a malformed result, the command is recorded as failed and is not run locally either. The journal records which extension supplied a result. Cancelling ends the wait even if a handler ignores its signal, and a late result is discarded; the same holds for `onProviderRequest`.

Return `onProviderRequest({ url, headers, body }, signal)` to rewrite every provider request before it is sent: ordinary turns, summaries and native compaction, for all three protocols. Return the `headers` and/or parsed `body` to use; handlers run in load order and each sees the previous result. An extension that returns `slots.providerRequest` directly joins the same chain. Credential headers such as `authorization` and `x-api-key` are not passed to the handler and cannot be replaced; register a provider to use different credentials. The inspector and recordings show the rewritten body, the one actually sent. If a handler throws, the request fails and is not sent or retried. `onProviderResponse({ url, status, headers })` observes each response as its headers arrive.

Return `onStream(update)` to observe generation as it happens: `attempt/start`, `attempt/end`, `text/delta`, `reasoning/delta`, and `tool/start`, `tool/delta`, `tool/end` for tool arguments. These are the same updates the host receives. Committed results still arrive through `onEvent`. To replace a reply as it ends, call `ctx.session.editMessage` from `onEvent`; the original stays in the journal.

Return `transformMarkdown(text, { surface })` to change how an assistant reply is displayed in the terminal before Markdown rendering; `surface` is `"assistant"`. Transforms run in load order. They affect display only: the journal, copied text and model context keep the original. A transform that throws is skipped.

Return `onContext(messages, { events })` to transform the messages of each ordinary request, system message included. Handlers run in load order and each receives the previous result; return a new array to replace it or `undefined` to leave it. The change affects only the request: the journal is untouched and the inspector still reconstructs what was sent. Handlers are synchronous, because request preparation and the compaction budget must see the same input; prepare anything asynchronous in the `agent_start` lifecycle notification, which is awaited before the run. A handler that throws fails that request. A sub-agent session runs its own instance of the extension, so its requests go through that instance's `onContext`, `onProviderRequest`, `onProviderResponse` and `onStream`, not the root's. A handler can run more than once per request, because budget checks read the same result. A handler that throws ends the run; the failure is recorded as an `ext/event` from `extensions` with kind `context-error`, naming the extension.

A tool's `execute(args, ctx)` can call another tool with `ctx.invokeTool(name, args, signal?)`. The nested call goes through the same validation, `approve` slot and recording as a call from the model, and is attributed to the calling tool.

```js
export default () => ({
  async onInput({ text }, { signal }) {
    if (signal.aborted) return;
    if (text === "ping") return { action: "handled" };
    return { action: "transform", text: `Review this request carefully:\n${text}` };
  },
});
```

One input can prepare at a time; another Send keeps its draft and does not queue a second preparation. Esc cancels preparation and interrupts active work. Closing the view discards late results; arbitrary extension work may continue, so use `signal` in asynchronous operations. After sending A, editing the draft to B or changing its images keeps B when A finishes, including after saving and reopening. Successful acceptance or `handled` clears only an unchanged original draft; cancellation and errors do not restore A over B.

Input handlers receive no command UI or host message-injection method. Original shell and built-in/extension commands keep their original dispatch. Templates and skills expand only after a continuing chain; transformed text is literal model text. Only the original source can attach files. A transformed `!command`, `/command` or new `@file` cannot execute, redispatch or read that file. Images keep their original identity. The `once` CLI runs the same input chain without adding TUI shell or slash dispatch.

`inputErrorPolicy` is configurable in `/settings`, saved defaults and `--input-error-policy stop|continue`. The default `stop` fails the submission and keeps its draft. `continue` reports the failed handler, retains earlier successful transforms and runs the remaining handlers. Each preparation keeps its starting policy; cancellation or an inactive session always stops it. If the model naturally finishes while input prepares, valid input can start the next turn. Cancelling or failing the original activity discards older preparation; inputs already governed by stopping, branch-summary or final-save pause rules stay paused for explicit continuation.

## Operation checks and lifecycle

Extensions may return `onBeforeOperation(event, { signal })` for eight explicit TUI actions: `new`, `resume`, `directory`, `reload`, `select`, `summarize`, `copy` and `compact`. Compaction uses the same ordered chain at all four boundaries: manual, before request, after turn and overflow recovery. `event.current` contains `file` and `cwd`; immutable `target` preserves the original selection. Compaction also provides its immutable preparation snapshot, reason, boundary and retry intent. Return `undefined` or `{ action: "continue" }` to proceed, or `{ action: "veto" }` to stop. For `compact`, return `{ action: "replace", compaction }`; for `summarize`, return `{ action: "replace", summary: { text, details? } }` to supply the result without a summary-model request. Candidates are validated against the original snapshot; the last valid replacement wins, a later continue retains it and the first veto stops the chain. Targets cannot be redirected. For `summarize`, a handler may instead return `{ action: "direct", instructions?, replaceInstructions?, label? }`: the model still writes the summary, with the instructions appended to the fixed format (or replacing it), and the label is set on the new summary position.

```js
export default () => ({
  async onBeforeOperation({ action }, { signal }) {
    if (signal.aborted) return;
    return { action: action === "compact" ? "veto" : "continue" };
  },
});
```

`lifecycleErrorPolicy` defaults to `continue`, matching pi's before-operation error behavior: report a failed handler and run the remaining handlers. Set it to `stop` in `/settings`, saved defaults or `--lifecycle-error-policy stop` to fail that action instead. Explicit veto, cancellation and an inactive session always stop the check. Each check keeps its starting policy. This setting is independent of `inputErrorPolicy`, whose default remains `stop`.

Input and explicit operation checks share one preparation reservation. While a hook waits, the draft stays editable; another Send or mutually exclusive action is rejected without a second queue. Esc cancels the check and late results cannot act on an old view. After **Stop and switch** stops work, veto preserves the route without restarting that work or paused input. Automatic compaction reuses the running activity's cancellation signal instead of starting another SessionWork.

Return `onLifecycle(event, ctx)` to observe `session_start`, `session_shutdown`, `operation_end`, `agent_start`, `agent_end`, `compaction_start` and `compaction_end`. Notifications describe actual committed operations and run with the owning instance context; a failed listener is reported and later listeners continue. They cannot veto or roll back a completed action. Session startup distinguishes new, resume and directory replacement. A restored TUI attaches UI before startup notification.

Errors from `onEvent` remain fatal. In once mode, fatal errors cancel active work and run shared cleanup for loaded extensions and session recordings before exiting with code 1. Normal preparation failures retain code 2 and stderr output. If the run finishes but its journal still cannot be saved at shutdown, `once --json` returns `ok: false` and exits with code 1. Already-written JSON cannot be changed by a later asynchronous failure; check the process exit status. Cleanup cannot forcibly stop an uncooperative extension.

Extensions read `log.events` as an immutable snapshot. Read the property again to see later events; copy the array before sorting or reversing it. Append new facts through `log.append`.

## Tool renderers, messages and session control

Extensions can return `toolRenderers`, a tool-name map of synchronous component factories for root-TUI tool details. Built-in, extension and MCP tools share this slot; child transcripts and noninteractive output keep the default display. Later definitions replace earlier ones. Input is `{ phase: "call", call }` or `{ phase: "result", call?, finalResult, execution? }`. Original execution `details` and final model content remain separate, paired only through recorded references.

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

Return a component, `undefined` for the default body, or an empty component to omit it. The former string-array return contract is rejected. `view` includes width, expansion, styles, a mutable `state` shared by the actual call/result pair, slot-specific `lastComponent`, and `invalidate()` for active redraw. These values and components are transient. Tool identity, status, line count and elapsed time remain host-owned; errors and unknown outcomes keep their recorded reasons. Invalid or failed components fall back to recorded content, including failures after the factory returns. Only SGR styles enter body text; other terminal controls are removed. Rendering does not change model input or journal facts.

`ctx.sendMessage({ customType, text, display, images?, details? }, options)` accepts a custom message for the existing session journal; its text/images project as user content, while display details do not enter the model. Sending does **not** start a model turn by default. Pass `{ triggerTurn: true }` explicitly to request a turn, with optional `deliverAs: "steer" | "followUp" | "nextTurn"`. `ctx.appendEntry(kind, payload)` records extension metadata without entering model context. Return `messageRenderers` keyed by `customType` and `entryRenderers` keyed by `kind` to display these facts as components; message renderers also receive state, the prior component and redraw support. Unknown custom messages retain a readable default after restoration, and `display: false` hides only their UI row. UI-only setters add no message facts. While work is running, accepted messages become facts only at complete tool-exchange boundaries. Pending extension deliveries are not user drafts and are not replayed after restart. `nextTurn` waits for the next explicit input even when `triggerTurn` is true. Stop, limits, navigation and disposal of the source instance cancel its undelivered messages.

To keep a run going before it settles, watch for the final reply in `onEvent` (an `assistant/message` with no tool calls) and call `ctx.sendMessage(message, { deliverAs: "followUp", triggerTurn: true })`. The run delivers it at the turn boundary and continues. Guard it with your own flag so it continues only as often as you intend. `sendMessage` throws when the session is stopping or closed, and an error thrown from `onEvent` ends the host, so wrap the call in `try`/`catch`.

`ctx.session` reads and controls the current session. `isIdle()`, `hasPendingMessages()`, `signal()`, `getModel()`, `getThinkingLevel()`, `getSessionName()`, `getActiveTools()`, `getAllTools()`, `getCommands()`, `getSystemPrompt()`, `getContextUsage()` and `getSettings()` (the settings the session was prepared with) read existing state. `waitForIdle()` resolves when work ends, `abort()` interrupts it and `compact(instructions?)` runs a manual compaction while idle. `getToolInfo(name)` returns one tool's `name`, `description`, `exposure` and, when set, `namespace` and `annotations`, or `undefined` when there is no such tool. It also finds tools that are called only from scripts or are not loaded yet, which `getAllTools()` leaves out. `annotations` holds the hints an MCP server declares for its tool: `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`; an extension can set them on its own tools. Missing hints take the MCP defaults: a tool is not read-only, and may be destructive and reach an open world. The hints are not verified; an `approve` handler can use them to decide which calls to confirm. `setModel(provider, id)` (root session; in the middle of a turn it applies from the next request, and it is refused while a summary is being written), `setThinkingLevel(level)`, `setSessionName(name)` and `setLabel(position, label)` leave the same journal records as the corresponding terminal actions, so `onEvent` observes them. `setActiveTools(names)` (root session) keeps only those tools available through the host's own tool switches, and `shutdown()` asks the host to exit normally. `editMessage(position, text)` rewrites a message the way a context edit in the terminal does: the original stays in the journal and the next request uses the new text. Call it from `onEvent` on an `assistant/message` to replace a reply as it ends. `sendUserMessage(text, { deliverAs? })` speaks for the user: while work is running it queues and requires `deliverAs: "steer"` or `"followUp"`; while idle it starts a turn under the same rule as `triggerTurn`. The journal records which extension sent it. The text is sent literally, without template or skill expansion. After the extension's session ends these calls throw. `sendUserMessage(text, { deliverAs?, images? })` accepts images; each must match its declared MIME type, as for `onInput`, and an invalid image rejects the whole message. Images then go through the same size limits as images from `read` (see [Tool calls in detail](tools.md#tool-calls-in-detail)), so `sendUserMessage` returns a Promise of `{ id, paused }`. Wrong arguments still throw at the call. While an image is being scaled, that message and the ones the extension sends after it go out in the order of the calls. If other input started a turn in the meantime, a message sent without `deliverAs` is queued as a follow-up. A failure after scaling rejects the Promise and is also shown as an extension error. Images returned by extension tools, images from `onInput`, and images a result hook adds go through the same limits. `getSystemPromptOptions()` returns the frozen inputs of the system prompt: `cwd` and the ordered `sections` (`id`, `name`, `text`, `enabled`, `source?`), including later context edits. In a command context, `navigateTree(position, { summarize?, instructions?, replaceInstructions?, label? })` passes summary instructions and a label; they apply only with `summarize: true`, and a `direct` result from `onBeforeOperation` overrides them field by field. Session-replacing command entries accept callbacks. `ctx.newSession({ setup, withSession })` runs `setup(seed)` once after the operation is accepted and before the current session is torn down; `seed.appendMessage`, `seed.appendEntry` and `seed.setSessionName` are written to the new session after its initial facts and before any request. If `setup` throws, the current session stays and no session file is created. `withSession(ctx)`, also on `ctx.switchSession(file, { withSession })` and `ctx.fork(position, { withSession })`, runs after the replacement with the same extension's command context in the new session; the old context is inactive by then. An error thrown inside `withSession` reaches the caller and does not undo the switch. The terminal and RPC hosts behave the same. While a tool runs it can report partial results through `ctx.onUpdate({ content })`; extensions receive these as `tool/progress` updates in `onStream` (`callId`, `name`, `content`, and `parentCallId` for a call made by another tool), and RPC clients receive them in the existing `stream` event. Partial results are temporary display data: they are not saved to the session, not sent to the model, and never change the final result; updates sent after the tool returns or is interrupted are dropped, and a sub-agent's updates go to its own extension instance. The SDK host loads extension modules without session actions, so `ctx.session`, `registerTool` and `sendMessage` throw `Extension session is inactive` there.

`ctx.registerTool(tool)` adds or updates one of the extension's own tools after the session is prepared, and `ctx.unregisterTool(name)` withdraws it; the model sees the change on its next request. A name already used by a built-in tool or another source is refused, and an extension's registrations are withdrawn when it is released. Return startup tools from the factory as before. `ctx.events.emit(channel, data)` and `ctx.events.on(channel, handler)` (which returns an unsubscribe function) carry in-process signals between extensions of the same session. They are not written to the journal; a failing subscriber is recorded and does not stop the others.

A command handler receives the extension's own context plus session control: `newSession()`, `switchSession(file)`, `fork(position)` (a user-message position; the new session holds the route before it), `navigateTree(position, { summarize? })` and `reload()`. Each resolves with `{ cancelled }`, except `reload()`. They use the host's own switching, so extension vetoes and busy checks apply. `reload()` is terminal-only. After a successful switch the old session's extension instance is released; stop using the old context.

Interruption sets the run's cancellation signal before notifying pending-input or event observers. Reentrant interruption of that stopping run is ignored, and input queued during cancellation stays paused.

## Resource discovery

Extensions can return resource paths asynchronously after `session_start`:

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

Discovery runs once per root-session generation, after its startup notification, with `event.reason` set to `startup` or `reload` and a cancellation signal in `event.signal`. Relative paths use the session directory; absolute paths and file URLs can identify extension-owned files. Explicit skill directories honor `.gitignore`, `.ignore` and `.fdignore`, skip hidden directories and `node_modules`, and stop descending at a `SKILL.md`. Loose Markdown files discovered at the root of a registered skill directory need a nonempty frontmatter `name` or `description`. Explicit file paths may also identify plain Markdown skills. Prompt directories load only their direct Markdown files. Default discovery locations are unchanged.

Existing resources keep their current precedence. Extensions fill missing names in load order, with source and collision details visible in `/resources`. Handler and file errors are reported while other resources continue. Loading the catalogue does not add skill bodies to model input. During startup the draft remains editable; Send keeps it until preparation ends, and Esc cancels the local wait. Late results are discarded without rolling back an activated session or undoing trusted extension side effects.

A new session may complete its unedited Skills section once, using an ordinary context-edit record and without rereading other instructions. The first model request sees the completed system. Edited systems, restored sessions and `/reload` keep their saved instructions; new resources remain available through slash commands and inspection. Tool-loading mode refreshes the actual skill tool, preserving current description edits. Child tasks keep their dispatch-time catalogue and original permissions instead of running another discovery callback.
